import "dotenv/config";
import { readFileSync, writeFileSync } from "node:fs";
import { Pool, type PoolClient } from "pg";
import { z } from "zod";
import { readReviewedRun, sourceHash, type CompleteVideoDictionaryArtifact, type DictionaryRun, type DictionarySource } from "./staged-video-dictionary-model";
import { readVideoSource } from "./staged-video-dictionary";

const idRow = z.object({ id: z.string().uuid() });
type LemmaUpdate = { segmentId: string; word: string; lemma: string; gloss: string };
export type LemmaPlan = { updates: LemmaUpdate[]; unchanged: number; conflicts: number; missing: number };

/** Eski Türkçe anlamı ve kaydın kimliğini koruruz; yalnız boş sözlük başlığını doldururuz.
 * Aynı satırda daha önce doğrulanmış, farklı bir başlık varsa onu tahminle ezmeyiz. */
export function planVideoLemmas(artifact: CompleteVideoDictionaryArtifact): LemmaPlan {
  const proposals = new Map(artifact.after.map((row) => [row.segmentId + "\0" + row.word, row]));
  const plan: LemmaPlan = { updates: [], unchanged: 0, conflicts: 0, missing: 0 };
  for (const before of artifact.before) {
    const proposal = proposals.get(before.segmentId + "\0" + before.word);
    if (!proposal) { plan.missing++; continue; }
    if (before.lemma?.trim()) {
      if (before.lemma === proposal.lemma) plan.unchanged++;
      else plan.conflicts++;
      continue;
    }
    plan.updates.push({ segmentId: before.segmentId, word: before.word, lemma: proposal.lemma, gloss: before.gloss });
  }
  return plan;
}

export function planAllVideoLemmas(run: DictionaryRun): LemmaPlan {
  const plan: LemmaPlan = { updates: [], unchanged: 0, conflicts: 0, missing: 0 };
  for (const artifact of run.videos) {
    if (artifact.status !== "complete") throw new Error("Eksik video artifact'i");
    const one = planVideoLemmas(artifact);
    plan.updates.push(...one.updates);
    plan.unchanged += one.unchanged;
    plan.conflicts += one.conflicts;
    plan.missing += one.missing;
  }
  return plan;
}

async function guardedSnapshot(client: PoolClient, run: DictionaryRun): Promise<DictionarySource[]> {
  const ids = z.array(idRow).parse((await client.query("SELECT id FROM videos ORDER BY id")).rows).map((row) => row.id);
  if (ids.length !== run.videos.length || ids.some((id, index) => id !== run.videos[index]?.videoId)) throw new Error("Video kapsamı değişti");
  const snapshots: DictionarySource[] = [];
  for (const artifact of run.videos) {
    const current = await readVideoSource(client, artifact.videoId);
    if (sourceHash(current) !== artifact.sourceHash) throw new Error(`Kaynak değişti: ${artifact.videoId}`);
    snapshots.push(current);
  }
  return snapshots;
}

/** Reviewed SHA ve tam kaynak guard'ı olmadan üretim yazımı yoktur. Yedek aynı kilitli
 * transaction'daki görünümden alınır; segment ve eski anlamlar hiç güncellenmez. */
export async function applyVideoLemmas(client: PoolClient, run: DictionaryRun, backup: string): Promise<LemmaPlan> {
  await client.query("BEGIN");
  try {
    await client.query("LOCK TABLE videos, video_transcript_segments, segment_word_glosses IN SHARE ROW EXCLUSIVE MODE");
    const snapshots = await guardedSnapshot(client, run);
    const plan = planAllVideoLemmas(run);
    if (plan.missing) throw new Error("Mevcut gloss için sözlük başlığı eksik");
    writeFileSync(backup, JSON.stringify({ createdAt: new Date().toISOString(), before: snapshots }, null, 2) + "\n", { flag: "wx" });
    for (let offset = 0; offset < plan.updates.length; offset += 500) {
      const chunk = plan.updates.slice(offset, offset + 500);
      const result = await client.query(`UPDATE segment_word_glosses AS g SET lemma = x.lemma
        FROM jsonb_to_recordset($1::jsonb) AS x("segmentId" uuid, word text, lemma text, gloss text)
        WHERE g.segment_id = x."segmentId" AND g.word = x.word AND g.gloss = x.gloss
          AND (g.lemma IS NULL OR btrim(g.lemma) = '')`, [JSON.stringify(chunk)]);
      if (result.rowCount !== chunk.length) throw new Error("Gloss satırı değişti; işlem geri alındı");
    }
    await client.query("COMMIT");
    return plan;
  } catch (error) { await client.query("ROLLBACK"); throw error; }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const value = (flag: string) => { const index = args.indexOf(flag); return index < 0 ? undefined : args[index + 1]; };
  const file = value("--file");
  if (!file) throw new Error("Kullanım: --file JSON --reviewed-sha256 HASH [--apply --backup FILE]");
  const run = readReviewedRun(readFileSync(file, "utf8"), value("--reviewed-sha256") ?? "");
  const apply = args.includes("--apply");
  const backup = value("--backup");
  if (apply && !backup) throw new Error("--apply için --backup gerekli");
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL gerekli");
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const client = await pool.connect();
    try {
      if (apply && backup) {
        const plan = await applyVideoLemmas(client, run, backup);
        console.log(JSON.stringify({ mode: "applied", updates: plan.updates.length, unchanged: plan.unchanged, conflicts: plan.conflicts }));
      } else {
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        try {
          await guardedSnapshot(client, run);
          const plan = planAllVideoLemmas(run);
          console.log(JSON.stringify({ mode: "dry-run", updates: plan.updates.length, unchanged: plan.unchanged, conflicts: plan.conflicts, missing: plan.missing }));
        } finally { await client.query("ROLLBACK"); }
      }
    } finally { client.release(); }
  } finally { await pool.end(); }
}
if (require.main === module) void main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : "Backfill başarısız"); process.exitCode = 1; });
