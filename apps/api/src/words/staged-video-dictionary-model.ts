import { createHash } from "node:crypto";
import { findWordTokens, normalizeGlossWord } from "@linguascroll/shared-types";
import { z } from "zod";

const segmentSchema = z.object({ id: z.string().uuid(), ordinal: z.number().int(), text: z.string() }).strict();
const rowSchema = z.object({ segmentId: z.string().uuid(), word: z.string().min(1), lemma: z.string().nullable(), gloss: z.string() }).strict();
const dictionaryRowSchema = rowSchema.extend({
  lemma: z.string().min(1).max(80).refine((s) => s === normalizeGlossWord(s.trim()), "Sözlük başlığı normalize edilmeli"),
  gloss: z.string().trim().min(1).max(160),
});
export const dictionarySourceSchema = z.object({
  videoId: z.string().uuid(), language: z.string().min(1),
  segments: z.array(segmentSchema), before: z.array(rowSchema),
}).strict();
export type DictionarySource = z.infer<typeof dictionarySourceSchema>;
export type DictionaryRow = z.infer<typeof dictionaryRowSchema>;

const common = dictionarySourceSchema.extend({
  schemaVersion: z.literal(1), sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
  requestedCount: z.number().int().min(0),
});
export const completeVideoDictionarySchema = common.extend({
  status: z.literal("complete"), after: z.array(dictionaryRowSchema),
}).strict();
export type CompleteVideoDictionaryArtifact = z.infer<typeof completeVideoDictionarySchema>;
const failedVideoDictionarySchema = common.extend({
  status: z.literal("failed"), error: z.string(), generatedCount: z.number().int().min(0), missingCount: z.number().int().min(0),
}).strict();
export const videoDictionaryArtifactSchema = z.discriminatedUnion("status", [completeVideoDictionarySchema, failedVideoDictionarySchema]);
export type VideoDictionaryArtifact = z.infer<typeof videoDictionaryArtifactSchema>;
export const dictionaryRunSchema = z.object({
  schemaVersion: z.literal(1), createdAt: z.string().datetime(),
  videos: z.array(videoDictionaryArtifactSchema),
}).strict();
export type DictionaryRun = z.infer<typeof dictionaryRunSchema>;

export function digest(text: string): string { return createHash("sha256").update(text).digest("hex"); }
export function sortedRows<T extends { segmentId: string; word: string }>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => a.segmentId.localeCompare(b.segmentId) || a.word.localeCompare(b.word));
}
export function sourceHash(source: DictionarySource): string {
  return digest(JSON.stringify({
    videoId: source.videoId, language: source.language,
    segments: [...source.segments].sort((a, b) => a.ordinal - b.ordinal || a.id.localeCompare(b.id)).map(({ id, ordinal, text }) => ({ id, ordinal, text })),
    before: sortedRows(source.before).map(({ segmentId, word, lemma, gloss }) => ({ segmentId, word, lemma, gloss })),
  }));
}
export function dictionaryRowsHash(rows: readonly z.infer<typeof rowSchema>[]): string {
  return digest(JSON.stringify(sortedRows(rows).map(({ segmentId, word, lemma, gloss }) => ({ segmentId, word, lemma, gloss }))));
}
export function requestedKeys(source: DictionarySource): Set<string> {
  return new Set(source.segments.flatMap((segment) => findWordTokens(segment.text).map((token) => segment.id + "\0" + token.normalized)));
}
/** Şekil kontrolü dilbilimsel onay değildir; bütün kaynak anahtarlarının birebir kapsanmasını denetler. */
export function validateCompleteVideo(raw: unknown): CompleteVideoDictionaryArtifact {
  const artifact = completeVideoDictionarySchema.parse(raw);
  if (artifact.language !== "en") throw new Error("Yalnız English sözlük üretimi destekleniyor");
  if (new Set(artifact.segments.map((s) => s.id)).size !== artifact.segments.length ||
      new Set(artifact.segments.map((s) => s.ordinal)).size !== artifact.segments.length) throw new Error("Tekrarlı kaynak segment");
  const segments = new Set(artifact.segments.map((s) => s.id));
  if (artifact.before.some((row) => !segments.has(row.segmentId)) ||
      new Set(artifact.before.map((row) => row.segmentId + "\0" + row.word)).size !== artifact.before.length) throw new Error("Geçersiz eski sözlük satırları");
  if (sourceHash(artifact) !== artifact.sourceHash) throw new Error("Kaynak özeti uyuşmuyor");
  const requested = requestedKeys(artifact);
  const provided = artifact.after.map((row) => row.segmentId + "\0" + row.word);
  if (artifact.requestedCount !== requested.size || provided.length !== requested.size ||
      new Set(provided).size !== provided.length || provided.some((key) => !requested.has(key))) throw new Error("Eksik, fazla veya tekrarlı sözlük kapsamı");
  return artifact;
}
export function validateRun(raw: unknown, requireComplete = false): DictionaryRun {
  const run = dictionaryRunSchema.parse(raw);
  if (new Set(run.videos.map((video) => video.videoId)).size !== run.videos.length) throw new Error("Tekrarlı video");
  for (const video of run.videos) {
    if (video.status === "complete") validateCompleteVideo(video);
    else if (requireComplete) throw new Error("Başarısız videolar var; yeniden üretip inceleyin");
  }
  if (requireComplete && run.videos.length === 0) throw new Error("Boş yayın paketi");
  return run;
}
/** Uygulama, yalnız incelenmiş dosyanın tam byte özetiyle açılır. */
export function readReviewedRun(text: string, reviewedHash: string): DictionaryRun {
  if (!/^[a-f0-9]{64}$/.test(reviewedHash) || digest(text) !== reviewedHash) throw new Error("İncelenen dosya SHA256 özeti uyuşmuyor");
  return validateRun(JSON.parse(text), true);
}
export function applyDisposition(artifact: CompleteVideoDictionaryArtifact, current: DictionarySource): "apply" | "unchanged" {
  validateCompleteVideo(artifact);
  // Eski anlamlar farklı olabilir; transcript metni, ordinal'i, segment ID'leri ve dil değişemez.
  if (sourceHash({ ...current, before: artifact.before }) !== artifact.sourceHash) throw new Error("Kaynak transcript değişti; yeniden üretim gerekli");
  if (dictionaryRowsHash(current.before) === dictionaryRowsHash(artifact.after)) return "unchanged";
  if (dictionaryRowsHash(current.before) !== dictionaryRowsHash(artifact.before)) throw new Error("Sözlük satırları incelemeden sonra değişti");
  return "apply";
}
