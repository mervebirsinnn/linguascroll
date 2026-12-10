import { existsSync, mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import { usersTable } from "../users/users.schema";
import { createTestDatabaseConnection, truncateTestTables } from "../videos/test-database";
import { videoTranscriptSegmentsTable } from "../videos/transcript-segments.schema";
import { videosTable } from "../videos/videos.schema";
import { segmentWordGlossesTable } from "./segment-word-glosses.schema";
import { userSavedWordsTable } from "./user-saved-words.schema";
import { videoWordsTable } from "./video-words.schema";
import { wordReviewEventsTable } from "./word-review-events.schema";
import { wordsTable } from "./words.schema";
import { reconcilePlanHash, reconcileSavedDictionary, type ReconciliationCorrection } from "./reconcile-saved-dictionary";
import type { DictionaryRun } from "./staged-video-dictionary-model";

describe("Kaydedilmiş sözlük uzlaştırması (gerçek Postgres)", () => {
  let db: NodePgDatabase;
  let pool: Pool;
  const temporary: { folder: string; backup: string }[] = [];
  beforeAll(() => { const connection = createTestDatabaseConnection(); db = connection.db; pool = connection.pool; });
  beforeEach(async () => { await truncateTestTables(db); });
  afterAll(async () => {
    for (const { folder, backup } of temporary) { if (existsSync(backup)) unlinkSync(backup); rmdirSync(folder); }
    await pool.end();
  });

  async function fixture(): Promise<{ run: DictionaryRun; correction: ReconciliationCorrection; wordId: string; userId: string }> {
    const [video] = await db.insert(videosTable).values({
      learningLanguage: "en", cefrLevel: "A1", muxAssetId: "saved-dictionary-reconcile", topic: "travel", durationMs: 60000,
    }).returning();
    const [segment] = await db.insert(videoTranscriptSegmentsTable).values({
      videoId: video!.id, ordinal: 1, startMs: 0, endMs: 1000, text: "She went home.",
      englishExplanation: "e", turkishExplanation: "t",
    }).returning();
    const [word] = await db.insert(wordsTable).values({ language: "en", lemma: "go", gloss: "gitti" }).returning();
    const [user] = await db.insert(usersTable).values({}).returning();
    if (!video || !segment || !word || !user) throw new Error("Test kaynağı oluşturulamadı");
    await db.insert(segmentWordGlossesTable).values({ segmentId: segment.id, word: "went", lemma: "go", gloss: "gitmek" });
    await db.insert(videoWordsTable).values({ videoId: video.id, wordId: word.id });
    await db.insert(userSavedWordsTable).values({ userId: user.id, wordId: word.id, sourceSegmentId: segment.id });
    await db.insert(wordReviewEventsTable).values({ userId: user.id, wordId: word.id, isCorrect: true });
    const run: DictionaryRun = { schemaVersion: 1, createdAt: new Date().toISOString(), videos: [{
      schemaVersion: 1, videoId: video.id, language: "en", status: "complete", sourceHash: "0".repeat(64),
      requestedCount: 0, segments: [{ id: segment.id, ordinal: 1, text: "She went home." }],
      before: [{ segmentId: segment.id, word: "went", lemma: null, gloss: "gitti" }],
      after: [],
    }] };
    const correction: ReconciliationCorrection = { wordId: word.id, language: "en",
      expectedLemma: "go", expectedGloss: "gitti", lemma: "go", gloss: "gitmek",
      reviewNote: "Eski went/gitti bağlamı doğrulandı",
      savedSources: [{ segmentId: segment.id, word: "went" }],
      videoSources: [{ videoId: video.id, segmentId: segment.id, word: "went" }] };
    return { run, correction, wordId: word.id, userId: user.id };
  }
  function backupPath(): string {
    const folder = mkdtempSync(join(tmpdir(), "saved-dictionary-"));
    const backup = join(folder, "before.json");
    temporary.push({ folder, backup });
    return backup;
  }
  it("aynı wordId ve tekrar olayını koruyarak anlamı günceller", async () => {
    const { run, correction, wordId, userId } = await fixture();
    const client = await pool.connect();
    try {
      const dry = await reconcileSavedDictionary(client, [correction], run);
      expect(dry.updates).toHaveLength(1);
      await reconcileSavedDictionary(client, [correction], run,
        { apply: true, reviewedPlanSha256: reconcilePlanHash(dry), backup: backupPath() });
    } finally { client.release(); }
    const words = await pool.query("SELECT id, lemma, gloss FROM words WHERE id = $1", [wordId]);
    expect(words.rows).toEqual([{ id: wordId, lemma: "go", gloss: "gitmek" }]);
    const history = await pool.query("SELECT word_id FROM word_review_events WHERE user_id = $1", [userId]);
    expect(history.rows).toEqual([{ word_id: wordId }]);
  });
  it("UPDATE tetikleyicisi hata verirse kelime ve tekrar geçmişi değişmez", async () => {
    const { run, correction, wordId, userId } = await fixture();
    const client = await pool.connect();
    const dry = await reconcileSavedDictionary(client, [correction], run).finally(() => client.release());
    await pool.query(`CREATE FUNCTION test_block_saved_dictionary() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'forced saved failure'; END; $$`);
    await pool.query(`CREATE TRIGGER test_block_saved_dictionary BEFORE UPDATE ON words
      FOR EACH ROW EXECUTE FUNCTION test_block_saved_dictionary()`);
    try {
      const writer = await pool.connect();
      await expect(reconcileSavedDictionary(writer, [correction], run,
        { apply: true, reviewedPlanSha256: reconcilePlanHash(dry), backup: backupPath() })
        .finally(() => writer.release())).rejects.toThrow("forced saved failure");
      const word = await pool.query("SELECT lemma, gloss FROM words WHERE id = $1", [wordId]);
      expect(word.rows).toEqual([{ lemma: "go", gloss: "gitti" }]);
      const history = await pool.query("SELECT word_id FROM word_review_events WHERE user_id = $1", [userId]);
      expect(history.rows).toEqual([{ word_id: wordId }]);
    } finally {
      await pool.query("DROP TRIGGER IF EXISTS test_block_saved_dictionary ON words");
      await pool.query("DROP FUNCTION IF EXISTS test_block_saved_dictionary()");
    }
  });
});
