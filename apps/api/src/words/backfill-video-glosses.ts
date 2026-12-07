import "dotenv/config";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { Pool, type PoolClient } from "pg";
import { z } from "zod";
import { readReviewedRun, type DictionaryRun, type DictionarySource } from "./staged-video-dictionary-model";
import { readVideoSource } from "./staged-video-dictionary";

export type GlossUpdate = { segmentId: string; word: string; lemma: string; expectedGloss: string; gloss: string };
export type GlossPlan = { updates: GlossUpdate[]; skipped: { reason: string; count: number }[] };
const key = (segmentId: string, word: string) => `${segmentId}\0${word}`;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Çok anlamlı veya cümle çevirisi gibi üretilmiş değerleri otomatik yayınlamayız.
 * İnceleme özeti, kabul edilen her tekil satırın eski ve yeni anlamını kapsar. */
export function planVideoGlosses(run: DictionaryRun, current: DictionarySource[]): GlossPlan {
  if (run.videos.length !== current.length) throw new Error("Video kapsamı değişti");
  const updates: GlossUpdate[] = [];
  const skipped = new Map<string, number>();
  const skip = (reason: string) => skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
  for (const [index, artifact] of run.videos.entries()) {
    if (artifact.status !== "complete") throw new Error("Eksik video artifact'i");
    const source = current[index];
    if (!source || source.videoId !== artifact.videoId || source.language !== artifact.language ||
      JSON.stringify(source.segments) !== JSON.stringify(artifact.segments)) throw new Error("Transcript değişti");
    const old = new Map(artifact.before.map(row => [key(row.segmentId, row.word), row]));
    const proposed = new Map(artifact.after.map(row => [key(row.segmentId, row.word), row]));
    if (source.before.length !== artifact.before.length) throw new Error("Mevcut sözlük kapsamı değişti");
    for (const row of source.before) {
      const prior = old.get(key(row.segmentId, row.word));
      const next = proposed.get(key(row.segmentId, row.word));
      if (!prior || !next || row.lemma !== next.lemma || (row.gloss !== prior.gloss && row.gloss !== next.gloss))
        throw new Error("Sözlük kaynağı değişti");
      if (row.gloss === next.gloss) { skip("unchanged"); continue; }
      if (!next.gloss.trim() || /[,;\/]|^[-–]|\.$/.test(next.gloss) || next.gloss.length > 60) {
        skip("ambiguous-or-nondictionary"); continue;
      }
      // Kalıp yalnız tek token olarak tutuluyorsa bağlamı kaybetme riski vardır.
      if (next.lemma.includes(" ") || next.gloss.split(/\s+/).length > 3) { skip("phrase-review"); continue; }
      updates.push({ segmentId: row.segmentId, word: row.word, lemma: row.lemma ?? "", expectedGloss: row.gloss, gloss: next.gloss });
    }
  }
  return { updates, skipped: [...skipped].map(([reason, count]) => ({ reason, count })).sort((a, b) => a.reason.localeCompare(b.reason)) };
}
export const glossPlanHash = (plan: GlossPlan) => hash(plan);
const reviewedRowSchema = z.object({ segmentId: z.string().uuid(), word: z.string().min(1), lemma: z.string().min(1),
  expectedGloss: z.string().min(1), gloss: z.string().min(1), reviewNote: z.string().trim().min(12) }).strict();
export function reviewedUpdates(plan: GlossPlan, text: string, reviewedHash: string): GlossUpdate[] {
  if (!/^[a-f0-9]{64}$/.test(reviewedHash) || createHash("sha256").update(text).digest("hex") !== reviewedHash)
    throw new Error("Satır inceleme dosyası özeti uyuşmuyor");
  const rows = z.array(reviewedRowSchema).parse(JSON.parse(text));
  const candidates = new Map(plan.updates.map(row => [key(row.segmentId, row.word), row]));
  const seen = new Set<string>();
  return rows.map(({ reviewNote: _reviewNote, ...row }) => {
    const id = key(row.segmentId, row.word);
    if (seen.has(id) || JSON.stringify(candidates.get(id)) !== JSON.stringify(row)) throw new Error("İncelenen satır adayla uyuşmuyor");
    seen.add(id);
    return row;
  });
}

async function snapshot(client: PoolClient, run: DictionaryRun): Promise<DictionarySource[]> {
  const ids = (await client.query("SELECT id FROM videos ORDER BY id")).rows.map(row => row.id as string);
  if (ids.length !== run.videos.length || ids.some((id, index) => id !== run.videos[index]?.videoId)) throw new Error("Video kapsamı değişti");
  const result: DictionarySource[] = [];
  for (const video of run.videos) result.push(await readVideoSource(client, video.videoId));
  return result;
}

export async function applyVideoGlosses(client: PoolClient, run: DictionaryRun, reviewedPlanHash: string,
  reviewedText: string, reviewedRowsHash: string, backup: string): Promise<GlossPlan> {
  await client.query("BEGIN");
  try {
    await client.query("LOCK TABLE videos, video_transcript_segments, segment_word_glosses IN SHARE ROW EXCLUSIVE MODE");
    const sources = await snapshot(client, run);
    const plan = planVideoGlosses(run, sources);
    if (!/^[a-f0-9]{64}$/.test(reviewedPlanHash) || glossPlanHash(plan) !== reviewedPlanHash) throw new Error("İncelenen plan değişti");
    const updates = reviewedUpdates(plan, reviewedText, reviewedRowsHash);
    writeFileSync(backup, JSON.stringify({ createdAt: new Date().toISOString(), before: sources, plan, reviewedUpdates: updates }, null, 2), { flag: "wx" });
    for (let offset = 0; offset < updates.length; offset += 500) {
      const chunk = updates.slice(offset, offset + 500);
      const changed = await client.query(`UPDATE segment_word_glosses g SET gloss = x.gloss
        FROM jsonb_to_recordset($1::jsonb) x("segmentId" uuid, word text, lemma text, "expectedGloss" text, gloss text)
        WHERE g.segment_id = x."segmentId" AND g.word = x.word AND g.lemma = x.lemma AND g.gloss = x."expectedGloss"`, [JSON.stringify(chunk)]);
      if (changed.rowCount !== chunk.length) throw new Error("Sözlük satırı değişti; işlem geri alındı");
    }
    await client.query("COMMIT");
    return { ...plan, updates };
  } catch (error) { await client.query("ROLLBACK"); throw error; }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flag = (name: string) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
  const file = flag("--file");
  if (!file) throw new Error("--file gerekli");
  const run = readReviewedRun(readFileSync(file, "utf8"), flag("--reviewed-sha256") ?? "");
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL gerekli");
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const client = await pool.connect();
    try {
      if (args.includes("--apply")) {
        const backup = flag("--backup"), reviewed = flag("--reviewed-plan-sha256");
        const reviewedFile = flag("--reviewed-rows"), rowsHash = flag("--reviewed-rows-sha256");
        if (!backup || !reviewed || !reviewedFile || !rowsHash) throw new Error("--backup, plan SHA ve incelenmiş satır dosyası/SHA gerekli");
        const plan = await applyVideoGlosses(client, run, reviewed, readFileSync(reviewedFile, "utf8"), rowsHash, backup);
        console.log(JSON.stringify({ mode: "applied", updates: plan.updates.length, skipped: plan.skipped }));
      } else {
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        try {
          const plan = planVideoGlosses(run, await snapshot(client, run));
          console.log(JSON.stringify({ mode: "dry-run", planSha256: glossPlanHash(plan), ...plan }, null, 2));
        } finally { await client.query("ROLLBACK"); }
      }
    } finally { client.release(); }
  } finally { await pool.end(); }
}
if (require.main === module) void main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : "Backfill başarısız"); process.exitCode = 1; });
