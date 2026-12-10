import { createHash } from "node:crypto";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { normalizeGlossWord } from "@linguascroll/shared-types";
import { Pool, type PoolClient } from "pg";
import { z } from "zod";
import { isSingleDictionaryGloss, knownGlossError } from "./generate-word-glosses";

/**
 * Yalnız DOĞRULANMIŞ satırları yazan araç: `gloss-review-pipeline`ın `verified` kararı verdiği
 * satırlar. Mevcut `applyReviewedVideos` her videonun TÜM satırını silip yeniden yazar ve
 * tam kapsam ister; doğrulanmamış satır bırakılacaksa o yol kullanılamaz. Burada hiçbir
 * satır silinmez: yeni satır eklenir (`insert`) veya beklenen eski değeri hâlâ taşıyan
 * satır güncellenir (`update`). Beklenen değer değişmişse satır atlanır ve apply reddedilir.
 */
export const verifiedRowSchema = z.object({
  videoId: z.string().uuid().optional(),
  segmentId: z.string().uuid(),
  word: z.string().min(1),
  lemma: z.string().trim().min(1).max(80),
  gloss: z.string().trim().min(1).max(160),
  source: z.string().optional(),
  action: z.enum(["insert", "update"]),
  expectedLemma: z.string().nullable(),
  expectedGloss: z.string().nullable(),
}).strict();
export type VerifiedRow = z.infer<typeof verifiedRowSchema>;
export const verifiedRowsSchema = z.array(verifiedRowSchema).superRefine((rows, ctx) => {
  const keys = new Set<string>();
  for (const row of rows) {
    const key = `${row.segmentId}\0${row.word}`;
    // Apply yalnız dosya özetine güvenmesin: elle düzenlenip yeniden özetlenmiş dosya da aynı kuralları geçmeli.
    if (normalizeGlossWord(row.word) !== row.word) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `word normalize değil: ${row.word}` });
    }
    if (!isSingleDictionaryGloss(row.word, row.lemma, row.gloss)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Tek sözlük anlamı değil: ${row.word} → ${row.gloss}` });
    }
    const lint = knownGlossError(row.word, row.lemma, row.gloss);
    if (lint) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Bilinen sözlük hatası (${lint}): ${row.word}` });
    if (keys.has(key)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Tekrarlı satır: ${row.segmentId}/${row.word}` });
    keys.add(key);
    if (row.action === "update" && (row.expectedGloss === null)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `update için expectedGloss gerekli: ${row.segmentId}/${row.word}` });
    }
    if (row.action === "insert" && (row.expectedGloss !== null || row.expectedLemma !== null)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `insert beklenen değer taşıyamaz: ${row.segmentId}/${row.word}` });
    }
  }
});

export type LiveRow = { segmentId: string; word: string; lemma: string | null; gloss: string };
export type VerifiedPlan = {
  inserts: VerifiedRow[]; updates: VerifiedRow[]; unchanged: VerifiedRow[];
  skipped: { segmentId: string; word: string; reason: "already-exists" | "live-changed" | "live-missing" | "unknown-segment" }[];
};

/** Saf planlayıcı: dry-run ve apply aynı fonksiyonu kullanır, apply kilit altında yeniden hesaplar. */
export function planVerifiedRows(rows: readonly VerifiedRow[], live: readonly LiveRow[], knownSegments: ReadonlySet<string>): VerifiedPlan {
  const liveByKey = new Map(live.map((row) => [`${row.segmentId}\0${row.word}`, row]));
  const plan: VerifiedPlan = { inserts: [], updates: [], unchanged: [], skipped: [] };
  for (const row of rows) {
    const skip = (reason: VerifiedPlan["skipped"][number]["reason"]) => plan.skipped.push({ segmentId: row.segmentId, word: row.word, reason });
    if (!knownSegments.has(row.segmentId)) { skip("unknown-segment"); continue; }
    const current = liveByKey.get(`${row.segmentId}\0${row.word}`);
    if (row.action === "insert") {
      if (current) {
        // Aynı değer zaten yazılmışsa (kısmi tekrar çalıştırma) hata değil, değişmemiş satırdır.
        if (current.lemma === row.lemma && current.gloss === row.gloss) plan.unchanged.push(row); else skip("already-exists");
        continue;
      }
      plan.inserts.push(row);
    } else {
      if (!current) { skip("live-missing"); continue; }
      if (current.lemma === row.expectedLemma && current.gloss === row.expectedGloss) plan.updates.push(row);
      else if (current.lemma === row.lemma && current.gloss === row.gloss) plan.unchanged.push(row);
      else skip("live-changed");
    }
  }
  return plan;
}
export const verifiedPlanHash = (plan: VerifiedPlan): string => createHash("sha256").update(JSON.stringify(plan)).digest("hex");
const digest = (text: string): string => createHash("sha256").update(text).digest("hex");

const liveSchema = z.array(z.object({ segmentId: z.string().uuid(), word: z.string(), lemma: z.string().nullable(), gloss: z.string() }));

async function readLive(client: PoolClient, rows: readonly VerifiedRow[]): Promise<{ live: LiveRow[]; segments: Set<string> }> {
  const ids = [...new Set(rows.map((row) => row.segmentId))];
  const live = liveSchema.parse((await client.query(`SELECT segment_id AS "segmentId", word, lemma, gloss
    FROM segment_word_glosses WHERE segment_id = ANY($1::uuid[]) ORDER BY segment_id, word`, [ids])).rows);
  const segments = new Set(z.array(z.object({ id: z.string().uuid() })).parse(
    (await client.query("SELECT id FROM video_transcript_segments WHERE id = ANY($1::uuid[])", [ids])).rows).map((row) => row.id));
  return { live, segments };
}

/** Dry-run: tek, salt okunur, tutarlı görünüm. Hiçbir şey yazmaz. */
export async function dryRunVerified(client: PoolClient, rows: readonly VerifiedRow[]): Promise<VerifiedPlan> {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    const { live, segments } = await readLive(client, rows);
    return planVerifiedRows(rows, live, segments);
  } finally { await client.query("ROLLBACK"); }
}

export async function applyVerified(client: PoolClient, rows: readonly VerifiedRow[],
  options: { reviewedPlanSha256: string; backup: string }): Promise<{ inserted: number; updated: number; unchanged: number }> {
  if (!/^[a-f0-9]{64}$/.test(options.reviewedPlanSha256)) throw new Error("İncelenen plan SHA256 değeri geçersiz");
  await client.query("BEGIN");
  let backupWritten = false;
  try {
    // Uzun bir işlemin arkasında sonsuza dek beklemek, ardındaki yazıcıları da bloklar.
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("LOCK TABLE video_transcript_segments, segment_word_glosses IN SHARE ROW EXCLUSIVE MODE");
    const { live, segments } = await readLive(client, rows);
    const plan = planVerifiedRows(rows, live, segments);
    if (verifiedPlanHash(plan) !== options.reviewedPlanSha256) throw new Error("İncelenen plan değişti");
    if (plan.skipped.length) throw new Error("İncelenen satırlardan bazıları uygulanamaz");
    const touched = new Set(plan.updates.map((row) => `${row.segmentId}\0${row.word}`));
    // Yedek, kilitli aynı görünümden alınır ve yalnız değişecek mevcut satırları içerir; eklenenler geri almada silinir.
    writeFileSync(options.backup, JSON.stringify({ createdAt: new Date().toISOString(),
      beforeUpdated: live.filter((row) => touched.has(`${row.segmentId}\0${row.word}`)),
      insertedKeys: plan.inserts.map((row) => ({ segmentId: row.segmentId, word: row.word })), plan }, null, 2) + "\n", { flag: "wx" });
    backupWritten = true;
    for (const row of plan.inserts) {
      await client.query("INSERT INTO segment_word_glosses (segment_id, word, lemma, gloss) VALUES ($1,$2,$3,$4)",
        [row.segmentId, row.word, row.lemma, row.gloss]);
    }
    for (const row of plan.updates) {
      const changed = await client.query(`UPDATE segment_word_glosses SET lemma = $1, gloss = $2
        WHERE segment_id = $3 AND word = $4 AND lemma IS NOT DISTINCT FROM $5 AND gloss = $6`,
      [row.lemma, row.gloss, row.segmentId, row.word, row.expectedLemma, row.expectedGloss]);
      if (changed.rowCount !== 1) throw new Error("Sözlük satırı değişti; işlem geri alındı");
    }
    await client.query("COMMIT");
    return { inserted: plan.inserts.length, updated: plan.updates.length, unchanged: plan.unchanged.length };
  } catch (error) {
    // ROLLBACK da başarısız olabilir (kopan bağlantı); asıl hatayı maskelememeli.
    try { await client.query("ROLLBACK"); } catch { /* bağlantı zaten kopmuş */ }
    // Hiçbir şey commit edilmedi: gerçekleşmemiş plana ait yedek bir sonraki denemeyi EEXIST ile engellemesin.
    if (backupWritten) { try { unlinkSync(options.backup); } catch { /* dosya zaten yok */ } }
    throw error;
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flag = (name: string) => {
    const index = args.indexOf(name);
    if (index < 0) return undefined;
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${name} değeri gerekli`);
    return value;
  };
  const file = flag("--file");
  if (!file) throw new Error("--file gerekli");
  const text = readFileSync(file, "utf8");
  if (digest(text) !== flag("--reviewed-rows-sha256")) throw new Error("İncelenen satır dosyası değişti veya SHA256 eksik");
  const rows = verifiedRowsSchema.parse(JSON.parse(text));
  await import("dotenv/config");
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL gerekli");
  const pool = new Pool({ connectionString: url });
  try {
    const client = await pool.connect();
    try {
      if (args.includes("--apply")) {
        const backup = flag("--backup"); const reviewed = flag("--reviewed-plan-sha256");
        if (!backup || !reviewed) throw new Error("--backup ve --reviewed-plan-sha256 gerekli");
        console.log(JSON.stringify({ mode: "applied", ...(await applyVerified(client, rows, { reviewedPlanSha256: reviewed, backup })) }));
      } else {
        const plan = await dryRunVerified(client, rows);
        console.log(JSON.stringify({ mode: "dry-run", planSha256: verifiedPlanHash(plan), inserts: plan.inserts.length,
          updates: plan.updates.length, unchanged: plan.unchanged.length, skipped: plan.skipped,
          // Özet yalnız sayıyı değil, eski → yeni değerleri de onaylamalı: incelenebilir ayrıntı.
          updateDetails: plan.updates.map(({ segmentId, word, expectedLemma, expectedGloss, lemma, gloss }) =>
            ({ segmentId, word, from: [expectedLemma, expectedGloss], to: [lemma, gloss] })),
          insertDetails: plan.inserts.map(({ segmentId, word, lemma, gloss }) => ({ segmentId, word, lemma, gloss })) }, null, 2));
      }
    } finally { client.release(); }
  } finally { await pool.end(); }
}
if (require.main === module) void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Uygulama başarısız");
  process.exitCode = 1;
});
