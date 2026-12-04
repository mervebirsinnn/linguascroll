import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { Pool, type PoolClient } from "pg";
import { z } from "zod";
import { createDefaultClient, DEFAULT_MODEL } from "../content-enrichment/enrichment-llm-client";
import { dictionaryCorrectionsSchema, type DictionaryCorrection } from "./backfill-dictionary-words";

export const dictionaryCandidateSchema = z.object({
  wordId: z.string().uuid(), language: z.literal("en"), lemma: z.string().min(1), gloss: z.string().min(1),
  sentences: z.array(z.string().trim().min(1)),
  unmatchedVideoCount: z.number().int().min(0).optional(),
  savedWithoutSourceCount: z.number().int().min(0).optional(),
});
export type DictionaryCandidate = z.infer<typeof dictionaryCandidateSchema>;
const proposalSchema = z.object({ lemma: z.string().trim().min(1).max(80), gloss: z.string().trim().min(1).max(160) }).strict();
export type DictionaryProposal = z.infer<typeof proposalSchema>;
export type DictionaryResolver = (word: string, gloss: string, sentence: string) => Promise<unknown>;
const sourceCheckSchema = z.object({ wordId: z.string().uuid(), hash: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const skippedSchema = z.object({ wordId: z.string().uuid(), reason: z.string() }).strict();
const progressSchema = z.object({ schemaVersion: z.literal(1), sourceHash: z.string().regex(/^[a-f0-9]{64}$/), processed: z.number().int().min(0),
  corrections: dictionaryCorrectionsSchema, sourceChecks: z.array(sourceCheckSchema), skipped: z.array(skippedSchema) }).strict();
export type DictionaryProgress = z.infer<typeof progressSchema>;
function candidateHash(row: DictionaryCandidate): string {
  return createHash("sha256").update(JSON.stringify({
    wordId: row.wordId, lemma: row.lemma, gloss: row.gloss,
    sentences: [...new Set(row.sentences)].sort(),
    unmatchedVideoCount: row.unmatchedVideoCount ?? 0,
    savedWithoutSourceCount: row.savedWithoutSourceCount ?? 0,
  })).digest("hex");
}

/** Üretim yalnız gözden geçirilecek aday çıkarır. Farklı bağlamlar aynı sözlük karşılığında birleşmezse satır atlanır;
 * tek wordId'nin bütün geçmişini bir cümlenin anlamına sessizce taşımayız. ID ve eski değerler CAS uygulaması için korunur. */
export async function stageDictionaryWordCorrections(candidates: readonly DictionaryCandidate[], resolve: DictionaryResolver,
  options: { previous?: DictionaryProgress; onProgress?: (progress: DictionaryProgress) => void } = {}) {
  const rows = z.array(dictionaryCandidateSchema).parse(candidates);
  const sourceHash = createHash("sha256").update(JSON.stringify(rows.map(candidateHash))).digest("hex");
  const prior = options.previous ? progressSchema.parse(options.previous) : undefined;
  if (prior && (prior.sourceHash !== sourceHash || prior.processed > rows.length)) throw new Error("Devam dosyasının kaynak kapsamı değişti");
  if (prior) {
    const processed = new Map(rows.slice(0, prior.processed).map(row => [row.wordId, row]));
    if (prior.corrections.length !== prior.sourceChecks.length ||
        prior.corrections.some((item, i) => { const original = processed.get(item.wordId); return !original ||
          original.lemma !== item.expectedLemma || original.gloss !== item.expectedGloss ||
          prior.sourceChecks[i]?.wordId !== item.wordId || prior.sourceChecks[i]?.hash !== candidateHash(original); }) ||
        prior.skipped.some(item => !processed.has(item.wordId))) throw new Error("Devam dosyasının işlenmiş kayıtları geçersiz");
  }
  // Geçici kota/ağ/şema hataları kalıcı karar değildir. İlk başarısız adaydan geri sararak
  // sonraki sonuçların ve sourceChecks sırasının da aynı kaynak sırasıyla yeniden kurulmasını sağla.
  const failedIds = new Set(prior?.skipped.filter(item => item.reason === "generation-or-validation-failed").map(item => item.wordId));
  const firstFailed = rows.findIndex(row => failedIds.has(row.wordId));
  const resumeAt = firstFailed >= 0 ? firstFailed : (prior?.processed ?? 0);
  const retainedIds = new Set(rows.slice(0, resumeAt).map(row => row.wordId));
  const corrections: DictionaryCorrection[] = (prior?.corrections ?? []).filter(item => retainedIds.has(item.wordId));
  const sourceChecks: z.infer<typeof sourceCheckSchema>[] = (prior?.sourceChecks ?? []).filter(item => retainedIds.has(item.wordId));
  const skipped: { wordId: string; reason: string }[] = (prior?.skipped ?? []).filter(item => retainedIds.has(item.wordId));
  const seen = new Set<string>();
  for (const [index, row] of rows.entries()) {
    if (seen.has(row.wordId)) throw new Error("Tekrarlı wordId");
    seen.add(row.wordId);
    if (index < resumeAt) continue;
    const saveProgress = () => options.onProgress?.({ schemaVersion: 1, sourceHash, processed: index + 1,
      corrections: dictionaryCorrectionsSchema.parse(corrections), sourceChecks: [...sourceChecks], skipped: [...skipped] });
    // Bir wordId başka video veya kayıtta kullanılıyorsa eksik bağlamı tahminle doldurmayız.
    if (row.unmatchedVideoCount || row.savedWithoutSourceCount) {
      skipped.push({ wordId: row.wordId, reason: "unresolved-contexts" }); saveProgress(); continue;
    }
    const sentences = [...new Set(row.sentences)];
    if (!sentences.length) { skipped.push({ wordId: row.wordId, reason: "missing-context" }); saveProgress(); continue; }
    try {
      const proposals: DictionaryProposal[] = [];
      for (const sentence of sentences) proposals.push(proposalSchema.parse(await resolve(row.lemma, row.gloss, sentence)));
      const first = proposals[0]!;
      if (proposals.some(p => p.lemma !== first.lemma || p.gloss !== first.gloss)) {
        skipped.push({ wordId: row.wordId, reason: "ambiguous-contexts" }); continue;
      }
      if (first.lemma === row.lemma && first.gloss === row.gloss) continue;
      corrections.push({ wordId: row.wordId, language: row.language, expectedLemma: row.lemma, expectedGloss: row.gloss,
        ...first, reviewNote: `${sentences.length} bağlamdan üretilmiş aday; insan incelemesi gerekli.` });
      sourceChecks.push({ wordId: row.wordId, hash: candidateHash(row) });
    } catch { skipped.push({ wordId: row.wordId, reason: "generation-or-validation-failed" }); }
    finally { saveProgress(); }
  }
  return { corrections: dictionaryCorrectionsSchema.parse(corrections), sourceChecks, skipped };
}

/** Var olan Gemini altyapısı; yalnız açıkça çağrılır. Import etmek ağ veya veritabanı işlemi başlatmaz. */
export function createDictionaryResolver(): DictionaryResolver {
  const client = createDefaultClient();
  return async (word, gloss, sentence) => {
    const result = await client.interactions.create({
      model: process.env.CONTENT_ENRICHMENT_MODEL ?? DEFAULT_MODEL,
      system_instruction: "Return the English dictionary headword and a short Turkish dictionary-form gloss for its contextual sense. Verbs must be infinitives (went -> go / gitmek), nouns singular unless lexicalized. Preserve phrasal verbs and idioms as dictionary expressions. No sentence translation, tense or person suffixes. Return JSON with lemma and gloss only.",
      input: JSON.stringify({ word, gloss, sentence }),
      response_format: { type: "text", mime_type: "application/json", schema: { type: "object", properties: { lemma: { type: "string" }, gloss: { type: "string" } }, required: ["lemma", "gloss"], additionalProperties: false } },
    });
    if (result.status !== "completed" || !result.output_text) throw new Error("Sözlük adayı üretilemedi");
    return JSON.parse(result.output_text);
  };
}

/** Kaynak yalnız yayınlanmış video ilişkileri ve kayıt geçmişidir; passage kayıtları sabit yayın hash'ine bağlıdır. */
export async function readDictionaryCandidates(pool: Pool | PoolClient): Promise<DictionaryCandidate[]> {
  const result = await pool.query(`
    SELECT w.id AS "wordId", w.language, w.lemma, w.gloss,
      COALESCE(array_agg(DISTINCT sources.sentence) FILTER (WHERE sources.sentence IS NOT NULL AND length(trim(sources.sentence)) > 0), '{}') AS sentences,
      (SELECT count(*)::int FROM video_words vw WHERE vw.word_id = w.id AND NOT EXISTS (
        SELECT 1 FROM video_transcript_segments s WHERE s.video_id = vw.video_id
          AND position(' ' || lower(w.lemma) || ' ' in
            ' ' || regexp_replace(lower(s.text), '[^[:alnum:]]+', ' ', 'g') || ' ') > 0
      )) AS "unmatchedVideoCount",
      (SELECT count(*)::int FROM user_saved_words sw WHERE sw.word_id = w.id
        AND sw.source_segment_id IS NULL AND sw.source_passage_id IS NULL) AS "savedWithoutSourceCount"
    FROM words w
    LEFT JOIN (
      SELECT vw.word_id, s.text AS sentence FROM video_words vw
      JOIN video_transcript_segments s ON s.video_id = vw.video_id
      WHERE position(' ' || lower((SELECT lemma FROM words WHERE id = vw.word_id)) || ' ' in
        ' ' || regexp_replace(lower(s.text), '[^[:alnum:]]+', ' ', 'g') || ' ') > 0
      UNION
      SELECT saved.word_id, s.text FROM user_saved_words saved
      JOIN video_transcript_segments s ON s.id = saved.source_segment_id
    ) sources ON sources.word_id = w.id
    WHERE w.language = 'en'
      AND (EXISTS (SELECT 1 FROM video_words vw WHERE vw.word_id = w.id)
        OR EXISTS (SELECT 1 FROM user_saved_words sw WHERE sw.word_id = w.id))
      AND NOT EXISTS (SELECT 1 FROM passage_words pw WHERE pw.word_id = w.id)
    GROUP BY w.id ORDER BY w.id
  `);
  return z.array(dictionaryCandidateSchema).parse(result.rows);
}

export function readReviewedCorrections(text: string, hash: string) {
  if (!/^[a-f0-9]{64}$/.test(hash) || createHash("sha256").update(text).digest("hex") !== hash) throw new Error("İncelenen dosya özeti uyuşmuyor");
  const parsed = z.object({ corrections: dictionaryCorrectionsSchema, sourceChecks: z.array(sourceCheckSchema), skipped: z.array(z.object({ wordId: z.string().uuid(), reason: z.string() })) }).strict().parse(JSON.parse(text));
  if (parsed.sourceChecks.length !== parsed.corrections.length ||
      parsed.corrections.some((row, i) => parsed.sourceChecks[i]?.wordId !== row.wordId)) throw new Error("Kaynak kontrolü eksik veya sırası farklı");
  return parsed;
}
export function assertCandidateSources(reviewed: ReturnType<typeof readReviewedCorrections>, candidates: readonly DictionaryCandidate[]): void {
  const current = new Map(candidates.map(row => [row.wordId, row]));
  if (reviewed.corrections.some((row, i) => { const existing = current.get(row.wordId); return !existing || candidateHash(existing) !== reviewed.sourceChecks[i]?.hash; }))
    throw new Error("Kaynak bağlamları incelemeden sonra değişti veya kapsam dışında");
}

/** Kaynak kontrolü ile UPDATE aynı kilitli işlemde kalır; yeni kayıtlar kontrol ile yazma arasına giremez. */
export async function applyReviewedCorrections(pool: Pool, reviewed: ReturnType<typeof readReviewedCorrections>, backup: string) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Yayıncı kilidi ve kaynak tablo kilitleri tüm bağlamı ve passage hariç tutmasını sabitler.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('passages-publish'))");
    await client.query("LOCK TABLE video_words, user_saved_words, video_transcript_segments, passage_words, words IN SHARE ROW EXCLUSIVE MODE");
    const candidates = await readDictionaryCandidates(client);
    assertCandidateSources(reviewed, candidates);
    const current = new Map(candidates.map(row => [row.wordId, row]));
    writeFileSync(backup, JSON.stringify({ createdAt: new Date().toISOString(), before: reviewed.corrections.map(row => current.get(row.wordId)), corrections: reviewed.corrections }, null, 2) + "\n", { flag: "wx" });
    const results: { wordId: string; status: "updated" }[] = [];
    for (const row of reviewed.corrections) {
      const changed = await client.query(`UPDATE words w SET lemma = $1, gloss = $2
        WHERE w.id = $3 AND w.language = $4 AND w.lemma = $5 AND w.gloss = $6
          AND NOT EXISTS (SELECT 1 FROM passage_words pw WHERE pw.word_id = w.id)
        RETURNING w.id`, [row.lemma, row.gloss, row.wordId, row.language, row.expectedLemma, row.expectedGloss]);
      if (changed.rowCount !== 1) throw new Error(`Kelime değişti veya passage bağlantısı oluştu: ${row.wordId}`);
      results.push({ wordId: row.wordId, status: "updated" });
    }
    await client.query("COMMIT");
    return results;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const mode = args.shift();
  const value = (flag: string) => { const i = args.indexOf(flag); return i < 0 ? undefined : args[i + 1]; };
  if (mode !== "generate" && mode !== "apply") throw new Error("Kullanım: generate --out file | apply --file file --reviewed-sha256 hash --backup file");
  const file = value(mode === "generate" ? "--out" : "--file");
  if (!file) throw new Error("Dosya yolu gerekli");
  // JSON ve inceleme özeti DB bağlantısından önce doğrulanır.
  const corrections = mode === "apply" ? readReviewedCorrections(readFileSync(file, "utf8"), value("--reviewed-sha256") ?? "") : null;
  const backup = value("--backup");
  if (mode === "apply" && !backup) throw new Error("--backup gerekli");
  await import("dotenv/config");
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL gerekli");
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  let poolClosed = false;
  try {
    if (mode === "generate") {
      const candidates = await readDictionaryCandidates(pool);
      // Uzun Gemini üretimi sırasında Neon bağlantısı boşta kalıp kopabilir; sorgudan sonra havuzu kapat.
      await pool.end();
      poolClosed = true;
      const partial = `${file}.partial`;
      const previous = existsSync(partial) ? progressSchema.parse(JSON.parse(readFileSync(partial, "utf8"))) : undefined;
      const result = await stageDictionaryWordCorrections(candidates, createDictionaryResolver(), { previous, onProgress: progress => {
        const temp = `${partial}.tmp`;
        writeFileSync(temp, JSON.stringify(progress) + "\n");
        renameSync(temp, partial);
      } });
      writeFileSync(file, JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
      console.log(`İncelenen kelime: ${candidates.length}; düzeltme adayı: ${result.corrections.length}; atlanan: ${result.skipped.length}; değişiklik gerekmeyen: ${candidates.length - result.corrections.length - result.skipped.length}. Uygulanmadı; dosyayı inceleyin.`);
    } else if (corrections && backup) {
      console.log(JSON.stringify(await applyReviewedCorrections(pool, corrections, backup)));
    }
  } finally { if (!poolClosed) await pool.end(); }
}
if (require.main === module) void main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : "Düzeltme başarısız"); process.exitCode = 1; });
