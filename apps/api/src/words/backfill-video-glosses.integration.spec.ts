import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import { createTestDatabaseConnection, truncateTestTables } from "../videos/test-database";
import { videoTranscriptSegmentsTable } from "../videos/transcript-segments.schema";
import { videosTable } from "../videos/videos.schema";
import { segmentWordGlossesTable } from "./segment-word-glosses.schema";
import { applyVideoGlosses, glossPlanHash, planVideoGlosses } from "./backfill-video-glosses";
import { sourceHash, validateCompleteVideo, type DictionaryRun } from "./staged-video-dictionary-model";
import { readVideoSource } from "./staged-video-dictionary";

describe("Video gloss backfill (gerçek Postgres)", () => {
  let db: NodePgDatabase;
  let pool: Pool;
  const temporary: { folder: string; backup: string }[] = [];
  beforeAll(() => { const connection = createTestDatabaseConnection(); db = connection.db; pool = connection.pool; });
  beforeEach(async () => { await truncateTestTables(db); });
  afterAll(async () => {
    for (const { folder, backup } of temporary) { if (existsSync(backup)) unlinkSync(backup); rmdirSync(folder); }
    await pool.end();
  });

  async function fixture(): Promise<{ run: DictionaryRun; segmentId: string; planHash: string; review: string; reviewHash: string }> {
    const [video] = await db.insert(videosTable).values({
      learningLanguage: "en", cefrLevel: "A1", muxAssetId: "gloss-backfill-integration", topic: "travel", durationMs: 60000,
    }).returning();
    if (!video) throw new Error("Video oluşturulamadı");
    const [segment] = await db.insert(videoTranscriptSegmentsTable).values({
      videoId: video.id, ordinal: 1, startMs: 0, endMs: 1000, text: "She went home.",
      englishExplanation: "e", turkishExplanation: "t",
    }).returning();
    if (!segment) throw new Error("Segment oluşturulamadı");
    await db.insert(segmentWordGlossesTable).values([
      { segmentId: segment.id, word: "went", lemma: "go", gloss: "gitti" },
      { segmentId: segment.id, word: "home", lemma: "home", gloss: "ev" },
    ]);
    const client = await pool.connect();
    const current = await readVideoSource(client, video.id).finally(() => client.release());
    const before = current.before.map(row => ({ ...row, lemma: null }));
    const artifact = validateCompleteVideo({ ...current, before, schemaVersion: 1, status: "complete",
      sourceHash: sourceHash({ ...current, before }), requestedCount: 3,
      after: [
        { segmentId: segment.id, word: "she", lemma: "she", gloss: "o" },
        { segmentId: segment.id, word: "went", lemma: "go", gloss: "gitmek" },
        { segmentId: segment.id, word: "home", lemma: "home", gloss: "yuva" },
      ],
    });
    const run: DictionaryRun = { schemaVersion: 1, createdAt: new Date().toISOString(), videos: [artifact] };
    const plan = planVideoGlosses(run, [current]);
    const review = JSON.stringify(plan.updates.map(row => ({ ...row, reviewNote: "Bağlam ve sözlük biçimi doğrulandı" })));
    return { run, segmentId: segment.id, planHash: glossPlanHash(plan), review,
      reviewHash: createHash("sha256").update(review).digest("hex") };
  }
  function backupPath(): string {
    const folder = mkdtempSync(join(tmpdir(), "gloss-backfill-"));
    const backup = join(folder, "before.json");
    temporary.push({ folder, backup });
    return backup;
  }
  it("yalnız gloss alanını günceller, lemma ve satır sayısını korur", async () => {
    const { run, segmentId, planHash, review, reviewHash } = await fixture();
    const backup = backupPath();
    const client = await pool.connect();
    const applied = await applyVideoGlosses(client, run, planHash, review, reviewHash, backup).finally(() => client.release());
    expect(applied.updates).toHaveLength(2);
    const rows = await pool.query("SELECT word, lemma, gloss FROM segment_word_glosses WHERE segment_id = $1 ORDER BY word", [segmentId]);
    expect(rows.rows).toEqual([{ word: "home", lemma: "home", gloss: "yuva" }, { word: "went", lemma: "go", gloss: "gitmek" }]);
    expect(JSON.parse(readFileSync(backup, "utf8")).before[0].before).toEqual(expect.arrayContaining([
      expect.objectContaining({ word: "went", lemma: "go", gloss: "gitti" }),
    ]));
  });
  it("UPDATE hatasında önceki satır değişimini geri alır", async () => {
    const { run, segmentId, planHash, review, reviewHash } = await fixture();
    const backup = backupPath();
    await pool.query(`CREATE FUNCTION test_block_gloss_backfill() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.word = 'home' THEN RAISE EXCEPTION 'forced gloss failure'; END IF; RETURN NEW; END; $$`);
    await pool.query(`CREATE TRIGGER test_block_gloss_backfill BEFORE UPDATE ON segment_word_glosses
      FOR EACH ROW EXECUTE FUNCTION test_block_gloss_backfill()`);
    try {
      const client = await pool.connect();
      await expect(applyVideoGlosses(client, run, planHash, review, reviewHash, backup).finally(() => client.release()))
        .rejects.toThrow("forced gloss failure");
      const rows = await pool.query("SELECT word, lemma, gloss FROM segment_word_glosses WHERE segment_id = $1 ORDER BY word", [segmentId]);
      expect(rows.rows).toEqual([{ word: "home", lemma: "home", gloss: "ev" }, { word: "went", lemma: "go", gloss: "gitti" }]);
      expect(existsSync(backup)).toBe(true);
    } finally {
      await pool.query("DROP TRIGGER IF EXISTS test_block_gloss_backfill ON segment_word_glosses");
      await pool.query("DROP FUNCTION IF EXISTS test_block_gloss_backfill()");
    }
  });
});
