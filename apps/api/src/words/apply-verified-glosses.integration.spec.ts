import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool, PoolClient } from "pg";
import { createTestDatabaseConnection, truncateTestTables } from "../videos/test-database";
import { videoTranscriptSegmentsTable } from "../videos/transcript-segments.schema";
import { videosTable } from "../videos/videos.schema";
import { applyVerified, dryRunVerified, verifiedPlanHash, type VerifiedRow } from "./apply-verified-glosses";
import { segmentWordGlossesTable } from "./segment-word-glosses.schema";

describe("Doğrulanmış sözlük satırlarını yazma (gerçek Postgres)", () => {
  let db: NodePgDatabase;
  let pool: Pool;
  const folders: string[] = [];
  beforeAll(() => { const connection = createTestDatabaseConnection(); db = connection.db; pool = connection.pool; });
  beforeEach(async () => { await truncateTestTables(db); });
  afterAll(async () => { for (const folder of folders) rmSync(folder, { recursive: true, force: true }); await pool.end(); });

  async function fixture(): Promise<{ segmentId: string; rows: VerifiedRow[] }> {
    const [video] = await db.insert(videosTable).values({
      learningLanguage: "en", cefrLevel: "A1", muxAssetId: "apply-verified-integration", topic: "travel", durationMs: 60000,
    }).returning();
    const [segment] = await db.insert(videoTranscriptSegmentsTable).values({
      videoId: video!.id, ordinal: 1, startMs: 0, endMs: 1000, text: "She went home.",
      englishExplanation: "e", turkishExplanation: "t",
    }).returning();
    const segmentId = segment!.id;
    await db.insert(segmentWordGlossesTable).values([
      { segmentId, word: "went", lemma: "go", gloss: "gitti" },
      { segmentId, word: "home", lemma: "home", gloss: "ev" },
    ]);
    return { segmentId, rows: [
      { segmentId, word: "went", lemma: "go", gloss: "gitmek", action: "update", expectedLemma: "go", expectedGloss: "gitti" },
      { segmentId, word: "she", lemma: "she", gloss: "o", action: "insert", expectedLemma: null, expectedGloss: null },
    ] };
  }
  function backupPath(): string { const folder = mkdtempSync(join(tmpdir(), "apply-verified-")); folders.push(folder); return join(folder, "before.json"); }
  const withClient = async <T>(run: (client: PoolClient) => Promise<T>): Promise<T> => {
    const client = await pool.connect();
    try { return await run(client); } finally { client.release(); }
  };

  it("dry-run hiçbir şey yazmaz; apply yedek alır, günceller, ekler ve hiçbir satırı silmez", async () => {
    const { segmentId, rows } = await fixture();
    const plan = await withClient((client) => dryRunVerified(client, rows));
    expect(plan.updates).toHaveLength(1);
    expect(plan.inserts).toHaveLength(1);
    expect(await db.select().from(segmentWordGlossesTable).where(eq(segmentWordGlossesTable.segmentId, segmentId))).toHaveLength(2);

    const backup = backupPath();
    const result = await withClient((client) => applyVerified(client, rows, { reviewedPlanSha256: verifiedPlanHash(plan), backup }));
    expect(result).toEqual({ inserted: 1, updated: 1, unchanged: 0 });
    const after = await db.select().from(segmentWordGlossesTable).where(eq(segmentWordGlossesTable.segmentId, segmentId));
    expect(after.map((r) => `${r.word}:${r.gloss}`).sort()).toEqual(["home:ev", "she:o", "went:gitmek"]);
    const saved = JSON.parse(readFileSync(backup, "utf8")) as { beforeUpdated: { word: string; gloss: string }[] };
    expect(saved.beforeUpdated).toEqual([{ segmentId, word: "went", lemma: "go", gloss: "gitti" }]);
  });

  it("canlı satır incelemeden sonra değiştiyse hiçbir şey yazılmaz ve yedek oluşmaz", async () => {
    const { segmentId, rows } = await fixture();
    const plan = await withClient((client) => dryRunVerified(client, rows));
    await db.update(segmentWordGlossesTable).set({ gloss: "değişti" })
      .where(eq(segmentWordGlossesTable.segmentId, segmentId));
    const backup = backupPath();
    await expect(withClient((client) => applyVerified(client, rows, { reviewedPlanSha256: verifiedPlanHash(plan), backup })))
      .rejects.toThrow();
    expect(existsSync(backup)).toBe(false);
    const current = await db.select().from(segmentWordGlossesTable).where(eq(segmentWordGlossesTable.segmentId, segmentId));
    expect(current.map((r) => r.word).sort()).toEqual(["home", "went"]);
  });

  it("var olan bir yedek dosyasını ezmez, silmez ve veritabanına dokunmaz", async () => {
    const { segmentId, rows } = await fixture();
    const plan = await withClient((client) => dryRunVerified(client, rows));
    const backup = backupPath();
    writeFileSync(backup, "eski yedek");
    await expect(withClient((client) => applyVerified(client, rows, { reviewedPlanSha256: verifiedPlanHash(plan), backup })))
      .rejects.toThrow();
    expect(readFileSync(backup, "utf8")).toBe("eski yedek");
    const current = await db.select().from(segmentWordGlossesTable).where(eq(segmentWordGlossesTable.segmentId, segmentId));
    expect(current.map((r) => `${r.word}:${r.gloss}`).sort()).toEqual(["home:ev", "went:gitti"]);
  });

  it("incelenen satırlardan biri uygulanamazsa (bilinmeyen segment) hiçbir şey yazılmaz", async () => {
    const { segmentId, rows } = await fixture();
    const bad: VerifiedRow[] = [...rows, { segmentId: "00000000-0000-4000-8000-00000000dead", word: "she", lemma: "she", gloss: "o",
      action: "insert", expectedLemma: null, expectedGloss: null }];
    const plan = await withClient((client) => dryRunVerified(client, bad));
    const backup = backupPath();
    await expect(withClient((client) => applyVerified(client, bad, { reviewedPlanSha256: verifiedPlanHash(plan), backup })))
      .rejects.toThrow("uygulanamaz");
    expect(existsSync(backup)).toBe(false);
    expect(await db.select().from(segmentWordGlossesTable).where(eq(segmentWordGlossesTable.segmentId, segmentId))).toHaveLength(2);
  });

  it("yanlış plan özetiyle yazmayı reddeder", async () => {
    const { rows } = await fixture();
    await expect(withClient((client) => applyVerified(client, rows, { reviewedPlanSha256: "a".repeat(64), backup: backupPath() })))
      .rejects.toThrow("İncelenen plan değişti");
  });
});
