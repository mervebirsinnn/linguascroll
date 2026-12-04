import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { normalizeGlossWord } from "@linguascroll/shared-types";
import { Pool, type PoolClient } from "pg";
import { z } from "zod";
import { readReviewedRun, type CompleteVideoDictionaryArtifact, type DictionaryRun } from "./staged-video-dictionary-model";
import { readVideoSource } from "./staged-video-dictionary";

const wordSchema = z.object({ id: z.string().uuid(), language: z.string(), lemma: z.string(), gloss: z.string() });
const videoLinkSchema = z.object({ wordId: z.string().uuid(), videoId: z.string().uuid() });
const savedLinkSchema = z.object({ wordId: z.string().uuid(), sourceSegmentId: z.string().uuid().nullable(),
  sourcePassageId: z.string().uuid().nullable(), sourcePassageSpanId: z.string().uuid().nullable() });
const passageLinkSchema = z.object({ wordId: z.string().uuid() });
type Word = z.infer<typeof wordSchema>;
type VideoLink = z.infer<typeof videoLinkSchema>;
type SavedLink = z.infer<typeof savedLinkSchema>;
export type SavedLemmaSources = { words: Word[]; videoLinks: VideoLink[]; savedLinks: SavedLink[]; passageLinks: { wordId: string }[] };
export type SavedLemmaUpdate = { wordId: string; expectedLemma: string; expectedGloss: string; lemma: string };
export type SavedLemmaSkip = { wordId: string; reason: string };
export type SavedLemmaPlan = { updates: SavedLemmaUpdate[]; unchanged: number; skipped: SavedLemmaSkip[] };

function comparableGloss(gloss: string): string { return gloss.trim().replace(/\s+/g, " ").toLocaleLowerCase("tr"); }
export function savedLemmaPlanHash(plan: SavedLemmaPlan): string {
  return createHash("sha256").update(JSON.stringify(plan)).digest("hex");
}
export function assertReviewedPlan(plan: SavedLemmaPlan, reviewedHash: string): void {
  if (!/^[a-f0-9]{64}$/.test(reviewedHash) || savedLemmaPlanHash(plan) !== reviewedHash)
    throw new Error("İncelenen kaydedilmiş kelime planı değişti");
}

/** Tek bir wordId tüm kayıtlarda aynı başlığı taşır. Yüzey biçimi tam eşleşmiyorsa
 * otomatik kök tahmini yapmayız; başka video, pasaj ve kaynaksız kayıtlar da güvenlik kapsamındadır. */
export function planSavedLemmas(run: DictionaryRun, sources: SavedLemmaSources): SavedLemmaPlan {
  const bySegment = new Map<string, Map<string, { lemma: string | null; oldGloss: string | null }>>();
  const byVideo = new Map<string, Map<string, Set<string>>>();
  for (const video of run.videos) {
    if (video.status !== "complete") throw new Error("Eksik video artifact'i");
    const old = new Map(video.before.map((row) => [row.segmentId + "\0" + row.word, row]));
    const occurrences = new Map<string, Set<string>>();
    for (const segment of video.segments) bySegment.set(segment.id, new Map());
    for (const row of video.after) {
      const prior = old.get(row.segmentId + "\0" + row.word);
      // Daha önce doğrulanmış farklı bir sözlük başlığı varsa üretim önerisiyle değiştirmeyiz.
      const lemma = prior?.lemma?.trim() && prior.lemma !== row.lemma ? null : row.lemma;
      // Yeni üretilmiş satırın eski Türkçe anlamı yoksa global words anlamıyla aynı
      // sense olduğunu kanıtlayamayız; eşsesli sözcüklerde yanlış lemma yazmayız.
      bySegment.get(row.segmentId)?.set(row.word, { lemma, oldGloss: prior?.gloss ?? null });
      const segments = occurrences.get(row.word) ?? new Set<string>();
      segments.add(row.segmentId);
      occurrences.set(row.word, segments);
    }
    byVideo.set(video.videoId, occurrences);
  }
  const videoLinks = new Map<string, VideoLink[]>();
  const savedLinks = new Map<string, SavedLink[]>();
  for (const row of sources.videoLinks) videoLinks.set(row.wordId, [...(videoLinks.get(row.wordId) ?? []), row]);
  for (const row of sources.savedLinks) savedLinks.set(row.wordId, [...(savedLinks.get(row.wordId) ?? []), row]);
  const passageIds = new Set(sources.passageLinks.map((row) => row.wordId));
  const plan: SavedLemmaPlan = { updates: [], unchanged: 0, skipped: [] };
  for (const word of sources.words) {
    const skip = (reason: string) => plan.skipped.push({ wordId: word.id, reason });
    const videosForWord = videoLinks.get(word.id) ?? [];
    const savedForWord = savedLinks.get(word.id) ?? [];
    if (word.language !== "en" || passageIds.has(word.id) || savedForWord.some((row) => row.sourcePassageId || row.sourcePassageSpanId)) {
      skip("passage-or-language"); continue;
    }
    if (savedForWord.some((row) => !row.sourceSegmentId)) { skip("saved-without-video-source"); continue; }
    const surface = normalizeGlossWord(word.lemma);
    // Altyazı anahtarı tek token'dır; çok sözcüklü kürate ifadeyi sessizce parçalamayız.
    if (!/^[a-z]+(?:'[a-z]+)*$/.test(surface)) { skip("unsupported-surface"); continue; }
    const lemmas: string[] = [];
    let missing = false;
    let glossMismatch = false;
    for (const link of videosForWord) {
      const segments = byVideo.get(link.videoId)?.get(surface);
      if (!segments?.size) { missing = true; break; }
      for (const segmentId of segments) {
        const context = bySegment.get(segmentId)?.get(surface);
        if (context && (!context.oldGloss || comparableGloss(context.oldGloss) !== comparableGloss(word.gloss))) glossMismatch = true;
        if (!context?.lemma) missing = true;
        else lemmas.push(context.lemma);
      }
    }
    for (const link of savedForWord) {
      if (!link.sourceSegmentId) continue;
      const context = bySegment.get(link.sourceSegmentId)?.get(surface);
      if (context && (!context.oldGloss || comparableGloss(context.oldGloss) !== comparableGloss(word.gloss))) glossMismatch = true;
      if (!context?.lemma) missing = true;
      else lemmas.push(context.lemma);
    }
    if (glossMismatch) { skip("gloss-mismatch-or-unreviewed"); continue; }
    if (missing || !lemmas.length) { skip("missing-or-conflicting-source"); continue; }
    if (new Set(lemmas).size !== 1) { skip("ambiguous-contexts"); continue; }
    const lemma = lemmas[0]!;
    if (lemma === word.lemma) plan.unchanged++;
    else plan.updates.push({ wordId: word.id, expectedLemma: word.lemma, expectedGloss: word.gloss, lemma });
  }
  return plan;
}

/** İlişki ve mevcut değerler aynı işlemde okunur. Kaynaksız save bile bir wordId'nin
 * anlamını etkileyebileceğinden bütün kayıt ilişkileri plana dahildir. */
export async function readSavedLemmaSources(client: PoolClient): Promise<SavedLemmaSources> {
  const words = z.array(wordSchema).parse((await client.query(`SELECT w.id, w.language, w.lemma, w.gloss FROM words w
    WHERE w.language = 'en' AND (EXISTS (SELECT 1 FROM video_words v WHERE v.word_id = w.id)
      OR EXISTS (SELECT 1 FROM user_saved_words s WHERE s.word_id = w.id)) ORDER BY w.id`)).rows);
  if (!words.length) return { words, videoLinks: [], savedLinks: [], passageLinks: [] };
  const ids = words.map((row) => row.id);
  const videoLinks = z.array(videoLinkSchema).parse((await client.query(`SELECT word_id AS "wordId", video_id AS "videoId"
    FROM video_words WHERE word_id = ANY($1::uuid[]) ORDER BY word_id, video_id`, [ids])).rows);
  const savedLinks = z.array(savedLinkSchema).parse((await client.query(`SELECT word_id AS "wordId", source_segment_id AS "sourceSegmentId",
    source_passage_id AS "sourcePassageId", source_passage_span_id AS "sourcePassageSpanId"
    FROM user_saved_words WHERE word_id = ANY($1::uuid[]) ORDER BY word_id, user_id`, [ids])).rows);
  const passageLinks = z.array(passageLinkSchema).parse((await client.query(`SELECT DISTINCT word_id AS "wordId"
    FROM passage_words WHERE word_id = ANY($1::uuid[]) ORDER BY word_id`, [ids])).rows);
  return { words, videoLinks, savedLinks, passageLinks };
}

/** Video kaynakları önceki gloss yedeğiyle veya yalnız lemma doldurulmuş haliyle
 * birebir aynı olmalı; transcript ve Türkçe anlam değişirse işlemi durdururuz. */
export async function assertVideoSources(client: PoolClient, run: DictionaryRun, plan: SavedLemmaPlan, sources: SavedLemmaSources): Promise<void> {
  const updateIds = new Set(plan.updates.map((row) => row.wordId));
  const videoIds = new Set(sources.videoLinks.filter((row) => updateIds.has(row.wordId)).map((row) => row.videoId));
  const segmentIds = new Set(sources.savedLinks.filter((row) => updateIds.has(row.wordId)).map((row) => row.sourceSegmentId));
  for (const video of run.videos) {
    if (video.status !== "complete") throw new Error("Eksik video artifact'i");
    if (video.segments.some((segment) => segmentIds.has(segment.id))) videoIds.add(video.videoId);
  }
  const artifacts = new Map(run.videos.filter((video): video is CompleteVideoDictionaryArtifact => video.status === "complete")
    .map((video) => [video.videoId, video]));
  for (const videoId of videoIds) {
    const artifact = artifacts.get(videoId);
    if (!artifact) throw new Error(`Video kapsamı eksik: ${videoId}`);
    const current = await readVideoSource(client, videoId);
    if (current.language !== artifact.language || JSON.stringify(current.segments) !== JSON.stringify(artifact.segments))
      throw new Error(`Transcript değişti: ${videoId}`);
    const proposed = new Map(artifact.after.map((row) => [row.segmentId + "\0" + row.word, row.lemma]));
    const before = new Map(artifact.before.map((row) => [row.segmentId + "\0" + row.word, row]));
    if (current.before.length !== before.size || current.before.some((row) => {
      const key = row.segmentId + "\0" + row.word;
      const old = before.get(key);
      return !old || row.gloss !== old.gloss ||
        (row.lemma !== old.lemma && row.lemma !== proposed.get(key));
    })) throw new Error(`Video gloss kaynağı değişti: ${videoId}`);
  }
}

/** Kilitler passage yayıncısı, video sözlüğü ve kaydetme akışıyla yarışmayı önler.
 * Backup yazımı ve CAS herhangi bir satır değişirse bütün DB yazımını geri alır. */
export async function applySavedLemmas(client: PoolClient, run: DictionaryRun, backup: string, reviewedPlanHash: string): Promise<SavedLemmaPlan> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('passages-publish'))");
    await client.query("LOCK TABLE videos, video_transcript_segments, segment_word_glosses, video_words, user_saved_words, passage_words, words IN SHARE ROW EXCLUSIVE MODE");
    const sources = await readSavedLemmaSources(client);
    const plan = planSavedLemmas(run, sources);
    await assertVideoSources(client, run, plan, sources);
    assertReviewedPlan(plan, reviewedPlanHash);
    writeFileSync(backup, JSON.stringify({ createdAt: new Date().toISOString(), before: sources.words.filter((word) =>
      plan.updates.some((row) => row.wordId === word.id)), plan }, null, 2) + "\n", { flag: "wx" });
    for (const row of plan.updates) {
      const changed = await client.query(`UPDATE words w SET lemma = $1 WHERE w.id = $2 AND w.language = 'en'
        AND w.lemma = $3 AND w.gloss = $4 AND NOT EXISTS (SELECT 1 FROM passage_words p WHERE p.word_id = w.id)`,
      [row.lemma, row.wordId, row.expectedLemma, row.expectedGloss]);
      if (changed.rowCount !== 1) throw new Error(`Kelime CAS değişti: ${row.wordId}`);
    }
    await client.query("COMMIT");
    return plan;
  } catch (error) { await client.query("ROLLBACK"); throw error; }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const value = (flag: string) => { const index = args.indexOf(flag); return index < 0 ? undefined : args[index + 1]; };
  const file = value("--file");
  if (!file) throw new Error("Kullanım: --file JSON --reviewed-sha256 HASH [--apply --backup FILE --reviewed-plan-sha256 HASH]");
  const run = readReviewedRun(readFileSync(file, "utf8"), value("--reviewed-sha256") ?? "");
  const apply = args.includes("--apply");
  const backup = value("--backup");
  const reviewedPlanHash = value("--reviewed-plan-sha256");
  if (apply && (!backup || !reviewedPlanHash)) throw new Error("--apply için --backup ve --reviewed-plan-sha256 gerekli");
  await import("dotenv/config");
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL gerekli");
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const client = await pool.connect();
    try {
      if (apply && backup && reviewedPlanHash) {
        const plan = await applySavedLemmas(client, run, backup, reviewedPlanHash);
        console.log(JSON.stringify({ mode: "applied", updates: plan.updates.length, unchanged: plan.unchanged, skipped: plan.skipped }));
      } else {
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        try {
          const sources = await readSavedLemmaSources(client);
          const plan = planSavedLemmas(run, sources);
          await assertVideoSources(client, run, plan, sources);
          console.log(JSON.stringify({ mode: "dry-run", planSha256: savedLemmaPlanHash(plan),
            updates: plan.updates, unchanged: plan.unchanged, skipped: plan.skipped }, null, 2));
        } finally { await client.query("ROLLBACK"); }
      }
    } finally { client.release(); }
  } finally { await pool.end(); }
}
if (require.main === module) void main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : "Backfill başarısız"); process.exitCode = 1; });
