import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { Pool, type PoolClient } from "pg";
import { z } from "zod";
import { dictionaryCorrectionsSchema } from "./backfill-dictionary-words";
import { readReviewedRun, type DictionaryRun } from "./staged-video-dictionary-model";

const reviewedSourceSchema = z.object({ segmentId: z.string().uuid(), word: z.string().min(1) }).strict();
const reviewedVideoSourceSchema = z.object({ videoId: z.string().uuid(), segmentId: z.string().uuid(),
  word: z.string().min(1) }).strict();
export const reconciliationCorrectionsSchema = z.array(dictionaryCorrectionsSchema.innerType().element.extend({
  savedSources: z.array(reviewedSourceSchema),
  videoSources: z.array(reviewedVideoSourceSchema),
}).strict()).superRefine((rows, ctx) => {
  if (new Set(rows.map((row) => row.wordId)).size !== rows.length)
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Tekrarlı wordId" });
});
export type ReconciliationCorrection = z.infer<typeof reconciliationCorrectionsSchema>[number];

const wordSchema = z.object({ id: z.string().uuid(), language: z.string(), lemma: z.string(), gloss: z.string() });
const savedSchema = z.object({ wordId: z.string().uuid(), sourceSegmentId: z.string().uuid().nullable(),
  sourcePassageId: z.string().uuid().nullable(), sourcePassageSpanId: z.string().uuid().nullable() });
const videoSchema = z.object({ wordId: z.string().uuid(), videoId: z.string().uuid() });
const glossSchema = z.object({ segmentId: z.string().uuid(), videoId: z.string().uuid(), word: z.string(),
  lemma: z.string().nullable(), gloss: z.string() });
type Word = z.infer<typeof wordSchema>;
type Saved = z.infer<typeof savedSchema>;
type Video = z.infer<typeof videoSchema>;
type Gloss = z.infer<typeof glossSchema>;
export type ReconcileSources = { words: Word[]; saved: Saved[]; videos: Video[];
  passageWordIds: string[]; glosses: Gloss[]; oldGlosses: { videoId: string; segmentId: string; word: string; gloss: string }[] };
export type ReconcilePlan = { updates: ReconciliationCorrection[]; skipped: { wordId: string; reason: string }[] };
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
export const reconcilePlanHash = (plan: ReconcilePlan) => digest(JSON.stringify(plan));
const transcriptSchema = z.object({ videoId: z.string().uuid(), language: z.string(),
  segmentId: z.string().uuid().nullable(), ordinal: z.number().int().nullable(), text: z.string().nullable() });
type Transcript = z.infer<typeof transcriptSchema>;

/** Eski anlam kanıtı yalnız aynı altyazı metninde geçerlidir. */
export function assertTranscriptSnapshot(run: DictionaryRun, current: readonly Transcript[]): void {
  const byVideo = new Map<string, Transcript[]>();
  for (const row of current) byVideo.set(row.videoId, [...(byVideo.get(row.videoId) ?? []), row]);
  if (byVideo.size !== run.videos.length) throw new Error("Video kapsamı değişti");
  for (const video of run.videos) {
    const rows = byVideo.get(video.videoId);
    if (!rows?.length || rows.some((row) => row.language !== video.language)) throw new Error("Video dili değişti");
    const segments = rows.filter((row) => row.segmentId !== null)
      .map((row) => ({ id: row.segmentId, ordinal: row.ordinal, text: row.text }));
    if (JSON.stringify(segments) !== JSON.stringify(video.segments)) throw new Error("Transcript değişti");
  }
}

async function checkTranscripts(client: PoolClient, run: DictionaryRun): Promise<void> {
  const rows = z.array(transcriptSchema).parse((await client.query(`SELECT v.id AS "videoId",
    v.learning_language AS language, s.id AS "segmentId", s.ordinal, s.text
    FROM videos v LEFT JOIN video_transcript_segments s ON s.video_id = v.id
    ORDER BY v.id, s.ordinal, s.id`)).rows);
  assertTranscriptSnapshot(run, rows);
}

/** Aynı wordId'nin bütün kayıt bağlamları yeni sözlük anlamını desteklemelidir.
 * Belirsiz veya passage'e bağlı kayıtlar yerinde kalır; review geçmişi asla taşınmaz. */
export function planReconciliation(corrections: readonly ReconciliationCorrection[], source: ReconcileSources): ReconcilePlan {
  const rows = reconciliationCorrectionsSchema.parse(corrections);
  const byId = new Map(source.words.map((word) => [word.id, word]));
  const passageIds = new Set(source.passageWordIds);
  const targetCounts = new Map<string, number>();
  for (const row of rows) {
    const target = JSON.stringify([row.language, row.lemma, row.gloss]);
    targetCounts.set(target, (targetCounts.get(target) ?? 0) + 1);
  }
  const plan: ReconcilePlan = { updates: [], skipped: [] };
  for (const row of rows) {
    const skip = (reason: string) => plan.skipped.push({ wordId: row.wordId, reason });
    const existing = byId.get(row.wordId);
    if (!existing || existing.language !== row.language || existing.lemma !== row.expectedLemma ||
      existing.gloss !== row.expectedGloss) { skip("source-changed"); continue; }
    if (passageIds.has(row.wordId)) { skip("passage-linked"); continue; }
    if ((targetCounts.get(JSON.stringify([row.language, row.lemma, row.gloss])) ?? 0) > 1 ||
      source.words.some((word) => word.id !== row.wordId && word.language === row.language &&
      word.lemma === row.lemma && word.gloss === row.gloss)) { skip("target-duplicate"); continue; }
    const saves = source.saved.filter((saved) => saved.wordId === row.wordId);
    const videos = source.videos.filter((video) => video.wordId === row.wordId);
    if (!saves.length && !videos.length) { skip("unlinked"); continue; }
    if (saves.some((saved) => !saved.sourceSegmentId || saved.sourcePassageId || saved.sourcePassageSpanId)) {
      skip("unverifiable-save"); continue;
    }
    const matches = (gloss: Gloss) => gloss.lemma === row.lemma && gloss.gloss === row.gloss;
    const savedEvidence = new Map(row.savedSources.map((item) => [item.segmentId, item.word]));
    const videoEvidence = new Map(row.videoSources.map((item) => [item.videoId, item]));
    const oldMatches = (videoId: string, segmentId: string, word: string) =>
      source.oldGlosses.some((gloss) => gloss.videoId === videoId &&
        gloss.segmentId === segmentId && gloss.word === word && gloss.gloss === row.expectedGloss);
    const savedSegmentIds = new Set(saves.map((saved) => saved.sourceSegmentId));
    if (savedEvidence.size !== row.savedSources.length || videoEvidence.size !== row.videoSources.length ||
      row.savedSources.length !== savedSegmentIds.size || row.videoSources.length !== videos.length ||
      saves.some((saved) => !saved.sourceSegmentId || !savedEvidence.has(saved.sourceSegmentId) ||
        !source.glosses.some((gloss) => gloss.segmentId === saved.sourceSegmentId &&
          gloss.word === savedEvidence.get(saved.sourceSegmentId) && matches(gloss) &&
          oldMatches(gloss.videoId, gloss.segmentId, gloss.word))) ||
      videos.some((video) => {
        const proof = videoEvidence.get(video.videoId);
        const occurrences = source.glosses.filter((gloss) => gloss.videoId === video.videoId &&
          gloss.word === proof?.word);
        return !proof || !occurrences.some((gloss) => gloss.segmentId === proof.segmentId) ||
          occurrences.some((gloss) => !matches(gloss) ||
            !oldMatches(gloss.videoId, gloss.segmentId, gloss.word));
      })) {
      skip("context-mismatch"); continue;
    }
    plan.updates.push(row);
  }
  return plan;
}

async function readSources(client: PoolClient, corrections: readonly ReconciliationCorrection[],
  run: DictionaryRun): Promise<ReconcileSources> {
  const ids = corrections.map((row) => row.wordId);
  const oldGlosses = run.videos.flatMap((video) => video.before.map((row) =>
    ({ videoId: video.videoId, segmentId: row.segmentId, word: row.word, gloss: row.gloss })));
  const words = z.array(wordSchema).parse((await client.query(
    "SELECT id, language, lemma, gloss FROM words WHERE language = 'en' ORDER BY id")).rows);
  if (!ids.length) return { words, saved: [], videos: [], passageWordIds: [], glosses: [], oldGlosses };
  const saved = z.array(savedSchema).parse((await client.query(`SELECT word_id AS "wordId",
    source_segment_id AS "sourceSegmentId", source_passage_id AS "sourcePassageId",
    source_passage_span_id AS "sourcePassageSpanId" FROM user_saved_words
    WHERE word_id = ANY($1::uuid[]) ORDER BY word_id, user_id`, [ids])).rows);
  const videos = z.array(videoSchema).parse((await client.query(`SELECT word_id AS "wordId",
    video_id AS "videoId" FROM video_words WHERE word_id = ANY($1::uuid[]) ORDER BY word_id, video_id`, [ids])).rows);
  const passageWordIds = z.array(z.string().uuid()).parse((await client.query(
    "SELECT DISTINCT word_id FROM passage_words WHERE word_id = ANY($1::uuid[]) ORDER BY word_id", [ids])).rows.map((row) => row.word_id));
  const segmentIds = [...new Set(saved.flatMap((row) => row.sourceSegmentId ? [row.sourceSegmentId] : []))];
  const videoIds = [...new Set(videos.map((row) => row.videoId))];
  const glosses = z.array(glossSchema).parse((await client.query(`SELECT g.segment_id AS "segmentId",
    s.video_id AS "videoId", g.word, g.lemma, g.gloss FROM segment_word_glosses g
    JOIN video_transcript_segments s ON s.id = g.segment_id
    WHERE s.id = ANY($1::uuid[]) OR s.video_id = ANY($2::uuid[])
    ORDER BY g.segment_id, g.word`, [segmentIds, videoIds])).rows);
  return { words, saved, videos, passageWordIds, glosses, oldGlosses };
}

/** Dry-run ve apply aynı planı hesaplar; apply kilit altında tekrar hesaplayıp
 * kaynak, review SHA ve hedef çakışmasını yazmadan önce doğrular. */
export async function reconcileSavedDictionary(client: PoolClient, corrections: readonly ReconciliationCorrection[],
  run: DictionaryRun,
  options: { apply?: boolean; reviewedPlanSha256?: string; backup?: string } = {}): Promise<ReconcilePlan> {
  await client.query(options.apply ? "BEGIN" : "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    if (options.apply) {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('passages-publish'))");
      await client.query("LOCK TABLE videos, words, user_saved_words, video_words, passage_words, video_transcript_segments, segment_word_glosses IN SHARE ROW EXCLUSIVE MODE");
    }
    await checkTranscripts(client, run);
    const source = await readSources(client, corrections, run);
    const plan = planReconciliation(corrections, source);
    if (options.apply) {
      if (!options.backup || !options.reviewedPlanSha256 ||
        reconcilePlanHash(plan) !== options.reviewedPlanSha256) throw new Error("İncelenen plan veya yedek yolu eksik/değişmiş");
      if (plan.skipped.length) throw new Error("İncelenen düzeltmelerden bazıları uygulanamaz");
      writeFileSync(options.backup, JSON.stringify({ createdAt: new Date().toISOString(),
        before: source.words.filter((word) => plan.updates.some((row) => row.wordId === word.id)), plan }, null, 2) + "\n", { flag: "wx" });
      for (const row of plan.updates) {
        const changed = await client.query(`UPDATE words w SET lemma = $1, gloss = $2
          WHERE w.id = $3 AND w.language = 'en' AND w.lemma = $4 AND w.gloss = $5
            AND NOT EXISTS (SELECT 1 FROM passage_words p WHERE p.word_id = w.id)`,
        [row.lemma, row.gloss, row.wordId, row.expectedLemma, row.expectedGloss]);
        if (changed.rowCount !== 1) throw new Error("Kelime kaydı değişti");
      }
      await client.query("COMMIT");
    } else await client.query("ROLLBACK");
    return plan;
  } catch (error) { await client.query("ROLLBACK"); throw error; }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flag = (name: string) => { const index = args.indexOf(name); return index < 0 ? undefined : args[index + 1]; };
  const file = flag("--file");
  if (!file) throw new Error("--file gerekli");
  const text = readFileSync(file, "utf8");
  const reviewedFileSha = flag("--reviewed-file-sha256");
  if (!reviewedFileSha || digest(text) !== reviewedFileSha) throw new Error("İncelenen düzeltme dosyası değişti");
  const corrections = reconciliationCorrectionsSchema.parse(JSON.parse(text));
  const beforeFile = flag("--before-file");
  if (!beforeFile) throw new Error("--before-file gerekli");
  const run = readReviewedRun(readFileSync(beforeFile, "utf8"), flag("--reviewed-before-sha256") ?? "");
  await import("dotenv/config");
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL gerekli");
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const client = await pool.connect();
    try {
      const plan = await reconcileSavedDictionary(client, corrections, run, { apply: args.includes("--apply"),
        reviewedPlanSha256: flag("--reviewed-plan-sha256"), backup: flag("--backup") });
      console.log(JSON.stringify({ mode: args.includes("--apply") ? "applied" : "dry-run",
        planSha256: reconcilePlanHash(plan), updates: plan.updates, skipped: plan.skipped }, null, 2));
    } finally { client.release(); }
  } finally { await pool.end(); }
}
if (require.main === module) void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Kaydedilmiş kelime uzlaştırması başarısız");
  process.exitCode = 1;
});
