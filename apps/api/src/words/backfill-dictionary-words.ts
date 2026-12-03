import { readFileSync } from "node:fs";
import { and, eq, notExists, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { z } from "zod";
import type { Database } from "../database/database.module";
import { passageWordsTable } from "../passages/passages.schema";
import { wordsTable } from "./words.schema";

/** Gözden geçirilmiş, bağlamı doğrulanmış düzeltmeler. Otomatik kök kesme veya ID birleştirme yok. */
export const dictionaryCorrectionsSchema = z.array(z.object({
  wordId: z.string().uuid(),
  language: z.literal("en"),
  expectedLemma: z.string().min(1),
  expectedGloss: z.string().min(1),
  lemma: z.string().trim().min(1).max(80),
  gloss: z.string().trim().min(1).max(160),
  reviewNote: z.string().trim().min(1),
}).strict()).superRefine((rows, ctx) => {
  if (new Set(rows.map((row) => row.wordId)).size !== rows.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Aynı wordId iki kez düzeltilemez" });
  }
});
export type DictionaryCorrection = z.infer<typeof dictionaryCorrectionsSchema>[number];

export function parseCorrectionArgs(argv: readonly string[]): { file: string; apply: boolean } {
  let file: string | undefined;
  let apply = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--file") {
      file = argv[++i];
      if (!file || file.startsWith("--")) throw new Error("--file dosya yolu gerekli");
    } else if (argv[i] === "--apply") apply = true;
    else throw new Error("Kullanım: --file reviewed-corrections.json [--apply]");
  }
  if (!file) throw new Error("--file gerekli");
  return { file, apply };
}

/** Varsayılan salt okunur. ID sabit kaldığı için saved/review ilişkileri ve zamanları korunur. */
export async function correctDictionaryWords(db: Database, rows: readonly DictionaryCorrection[], apply = false) {
  return db.transaction(async (tx) => {
    // Passage yayıncısıyla aynı kilit: sabit yayın paketine bağlı satırı yarışla değiştirmeyiz.
    if (apply) await tx.execute(sql`select pg_advisory_xact_lock(hashtext('passages-publish'))`);
    const results: { wordId: string; status: "eligible" | "updated" | "skipped" }[] = [];
    for (const row of rows) {
      const condition = and(eq(wordsTable.id, row.wordId), eq(wordsTable.language, row.language),
        eq(wordsTable.lemma, row.expectedLemma), eq(wordsTable.gloss, row.expectedGloss),
        notExists(tx.select({ wordId: passageWordsTable.wordId }).from(passageWordsTable).where(eq(passageWordsTable.wordId, wordsTable.id))));
      if (apply) {
        const changed = await tx.update(wordsTable).set({ lemma: row.lemma, gloss: row.gloss }).where(condition).returning({ id: wordsTable.id });
        results.push({ wordId: row.wordId, status: changed.length ? "updated" : "skipped" });
      } else {
        const eligible = await tx.select({ id: wordsTable.id }).from(wordsTable).where(condition);
        results.push({ wordId: row.wordId, status: eligible.length ? "eligible" : "skipped" });
      }
    }
    return results;
  });
}

async function main() {
  const { file, apply } = parseCorrectionArgs(process.argv.slice(2));
  const rows = dictionaryCorrectionsSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  // CLI çağrılmadan env dosyası yüklenmez; import eden unit testler gerçek ortama dokunmaz.
  await import("dotenv/config");
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL gerekli");
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    console.log(JSON.stringify({ apply, results: await correctDictionaryWords(drizzle(pool), rows, apply) }, null, 2));
  } finally { await pool.end(); }
}
if (require.main === module) void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Düzeltme başarısız");
  process.exitCode = 1;
});
