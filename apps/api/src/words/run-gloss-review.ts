import "dotenv/config";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, linkSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { Pool } from "pg";
import { z } from "zod";
import { findWordTokens } from "@linguascroll/shared-types";
import { generateGlossesForSegmentWords } from "./generate-word-glosses";
import { decideRow, detectQuotaExhaustion, judgeGlossRows, planGenerationBatches, type JudgeRow, type MissingRow, type SourceSegment } from "./gloss-review-pipeline";
import { verifiedRowsSchema } from "./apply-verified-glosses";

const sourceSchema = z.array(z.object({ id: z.string().uuid(), text: z.string() }));
const oldSchema = z.array(z.object({ segmentId: z.string().uuid(), word: z.string(), lemma: z.string().nullable(), gloss: z.string() }));
const rowSchema = z.object({ segmentId: z.string().uuid(), word: z.string(), lemma: z.string(), gloss: z.string(),
  expectedLemma: z.string().nullable(), expectedGloss: z.string().nullable(), state: z.enum(["verified", "held"]), reason: z.string() });
const candidateSchema = z.object({ segmentId: z.string().uuid(), word: z.string(), lemma: z.string(), gloss: z.string() });
const checkpointSchema = z.object({ version: z.literal(1), sourceSha256: z.string(), maxSegments: z.number().int().positive(),
  completedBatches: z.array(z.string()), rows: z.array(rowSchema),
  pending: z.object({ batchId: z.string(), candidates: z.array(candidateSchema), missing: z.array(rowSchema) }).optional() });
type Checkpoint = z.infer<typeof checkpointSchema>;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function saveCheckpoint(path: string, checkpoint: Checkpoint): void {
  writeFileSync(`${path}.tmp`, JSON.stringify(checkpoint, null, 2) + "\n");
  renameSync(`${path}.tmp`, path);
}

function writeReviewOutput(path: string, content: string): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, content, { flag: "wx" });
    linkSync(temporary, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || readFileSync(path, "utf8") !== content) throw error;
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

/** A completed batch is checkpointed only after every generated row receives its own judge verdict. */
export async function runReview(options: { checkpointPath: string; maxSegments: number; maxBatches: number; verifiedOut?: string; heldOut?: string },
  dependencies = { generate: generateGlossesForSegmentWords, judge: judgeGlossRows }): Promise<Checkpoint> {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL gerekli");
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const client = await pool.connect();
    let sources: z.infer<typeof sourceSchema>; let old: z.infer<typeof oldSchema>;
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      sources = sourceSchema.parse((await client.query(`SELECT s.id, s.text FROM video_transcript_segments s
        JOIN videos v ON v.id = s.video_id WHERE v.learning_language = 'en' ORDER BY s.id`)).rows);
      old = oldSchema.parse((await client.query(`SELECT g.segment_id AS "segmentId", g.word, g.lemma, g.gloss
        FROM segment_word_glosses g JOIN video_transcript_segments s ON s.id = g.segment_id
        JOIN videos v ON v.id = s.video_id WHERE v.learning_language = 'en' ORDER BY g.segment_id, g.word`)).rows);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
    const sourceSha256 = hash({ sources, old });
    const previous = existsSync(options.checkpointPath) ? checkpointSchema.parse(JSON.parse(readFileSync(options.checkpointPath, "utf8"))) : undefined;
    if (previous && (previous.sourceSha256 !== sourceSha256 || previous.maxSegments !== options.maxSegments))
      throw new Error("Kaynak veya batch boyutu değişti; eski checkpoint güvenle sürdürülemez");
    const checkpoint: Checkpoint = previous ?? { version: 1, sourceSha256, maxSegments: options.maxSegments, completedBatches: [], rows: [] };
    const byId = new Map<string, SourceSegment>(sources.map((source) => [source.id, source]));
    const oldByKey = new Map(old.map((row) => [`${row.segmentId}\0${row.word}`, row]));
    const missing: MissingRow[] = sources.flatMap((source) => [...new Set(findWordTokens(source.text).map((word) => word.normalized))]
      .map((word) => ({ segmentId: source.id, word })));
    const batches = planGenerationBatches(missing, byId, options.maxSegments);
    let completed = 0;
    for (const batch of batches) {
      if (checkpoint.completedBatches.includes(batch.batchId)) continue;
      if (completed >= options.maxBatches) break;
      try {
        if (checkpoint.pending && checkpoint.pending.batchId !== batch.batchId) throw new Error("Bekleyen hakem batch'i planla uyuşmuyor");
        if (!checkpoint.pending) {
          const priorGlosses = batch.segments.flatMap((segment) => segment.words.flatMap((word) => {
            const oldRow = oldByKey.get(`${segment.id}\0${word}`);
            return oldRow ? [{ segmentId: segment.id, word, gloss: oldRow.gloss }] : [];
          }));
          const generated = await dependencies.generate(batch.segments, { priorGlosses });
          const candidates = candidateSchema.array().parse(generated.glosses);
          const accepted = new Set(candidates.map((row) => `${row.segmentId}\0${row.word}`));
          const missing = batch.segments.flatMap((segment) => segment.words.filter((word) => !accepted.has(`${segment.id}\0${word}`)).map((word) => {
            const prior = oldByKey.get(`${segment.id}\0${word}`);
            return { segmentId: segment.id, word, lemma: prior?.lemma ?? "", gloss: prior?.gloss ?? "",
              expectedLemma: prior?.lemma ?? null, expectedGloss: prior?.gloss ?? null,
              state: "held" as const, reason: "üretici geçerli anlam döndürmedi" };
          }));
          checkpoint.pending = { batchId: batch.batchId, candidates, missing };
          saveCheckpoint(options.checkpointPath, checkpoint);
        }
        const candidates = checkpoint.pending.candidates;
        const judgeRows: JudgeRow[] = candidates.map((row) => ({ segmentText: byId.get(row.segmentId)!.text,
          word: row.word, lemma: row.lemma, gloss: row.gloss }));
        const verdicts = await dependencies.judge(judgeRows);
        if (verdicts.length !== candidates.length) throw new Error("Hakem karar sayısı uyuşmuyor");
        for (const [index, row] of candidates.entries()) {
          const oldRow = oldByKey.get(`${row.segmentId}\0${row.word}`);
          const decision = decideRow({ word: row.word, lemma: row.lemma ?? "", gloss: row.gloss }, verdicts[index]!);
          checkpoint.rows.push({ segmentId: row.segmentId, word: row.word, lemma: row.lemma ?? "", gloss: row.gloss,
            expectedLemma: oldRow?.lemma ?? null, expectedGloss: oldRow?.gloss ?? null, ...decision });
        }
        checkpoint.rows.push(...checkpoint.pending.missing);
        checkpoint.completedBatches.push(batch.batchId);
        delete checkpoint.pending;
        saveCheckpoint(options.checkpointPath, checkpoint);
        completed++;
        console.log(`batch ${checkpoint.completedBatches.length}/${batches.length}: verified=${checkpoint.rows.filter((row) => row.state === "verified").length}, held=${checkpoint.rows.filter((row) => row.state === "held").length}`);
      } catch (error) {
        const quota = detectQuotaExhaustion(error);
        if (quota) { console.error(`Gemini kotası doldu; checkpoint korundu. retryAfterSeconds=${quota.retryAfterSeconds ?? "unknown"}`); break; }
        throw error;
      }
    }
    if (batches.every((batch) => checkpoint.completedBatches.includes(batch.batchId))) {
      if (options.verifiedOut) {
        const verified = verifiedRowsSchema.parse(checkpoint.rows.filter((row) => row.state === "verified").map((row) => ({
          segmentId: row.segmentId, word: row.word, lemma: row.lemma, gloss: row.gloss,
          action: row.expectedGloss === null ? "insert" : "update", expectedLemma: row.expectedLemma, expectedGloss: row.expectedGloss,
        })));
        writeReviewOutput(options.verifiedOut, JSON.stringify(verified, null, 2) + "\n");
      }
      if (options.heldOut) writeReviewOutput(options.heldOut, JSON.stringify(checkpoint.rows.filter((row) => row.state === "held"), null, 2) + "\n");
    }
    return checkpoint;
  } finally { await pool.end(); }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const value = (name: string) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
  const checkpointPath = value("--checkpoint");
  if (!checkpointPath) throw new Error("--checkpoint gerekli");
  const maxSegments = Number(value("--max-segments") ?? "3");
  const maxBatches = Number(value("--max-batches") ?? "1");
  if (!Number.isInteger(maxSegments) || maxSegments < 1 || !Number.isInteger(maxBatches) || maxBatches < 1) throw new Error("Batch sınırları pozitif tam sayı olmalı");
  void runReview({ checkpointPath, maxSegments, maxBatches, verifiedOut: value("--verified-out"), heldOut: value("--held-out") })
    .catch((error: unknown) => { console.error(error); process.exitCode = 1; });
}
