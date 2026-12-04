import { existsSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import { z } from "zod";
import { createTestDatabaseConnection, truncateTestTables } from "../videos/test-database";
import { videoTranscriptSegmentsTable } from "../videos/transcript-segments.schema";
import { videosTable } from "../videos/videos.schema";
import { segmentWordGlossesTable } from "./segment-word-glosses.schema";
import { applyVideoLemmas } from "./backfill-video-lemmas";
import { sourceHash, validateCompleteVideo, type DictionaryRun } from "./staged-video-dictionary-model";
import { readVideoSource } from "./staged-video-dictionary";

describe("Video lemma backfill (gerçek Postgres)", () => {
  let db: NodePgDatabase;
  let pool: Pool;
  const temporary: { folder: string; backup: string }[] = [];

  beforeAll(() => {
    const connection = createTestDatabaseConnection();
    db = connection.db;
    pool = connection.pool;
  });
  beforeEach(async () => { await truncateTestTables(db); });
  afterAll(async () => {
    for (const { folder, backup } of temporary) {
      if (existsSync(backup)) unlinkSync(backup);
      rmdirSync(folder);
    }
    await pool.end();
  });

  async function fixture(): Promise<{ run: DictionaryRun; segmentId: string }> {
    const [video] = await db.insert(videosTable).values({
      learningLanguage: "en", cefrLevel: "A1", muxAssetId: "lemma-backfill-integration", topic: "travel", durationMs: 60000,
    }).returning();
    if (!video) throw new Error("Video oluşturulamadı");
    const [segment] = await db.insert(videoTranscriptSegmentsTable).values({
      videoId: video.id, ordinal: 1, startMs: 0, endMs: 1000, text: "She went home.",
      englishExplanation: "e", turkishExplanation: "t",
    }).returning();
    if (!segment) throw new Error("Segment oluşturulamadı");
    await db.insert(segmentWordGlossesTable).values([
      { segmentId: segment.id, word: "went", gloss: "gitti" },
      { segmentId: segment.id, word: "home", gloss: "ev" },
    ]);
    const client = await pool.connect();
    const source = await readVideoSource(client, video.id).finally(() => client.release());
    const artifact = validateCompleteVideo({
      ...source, schemaVersion: 1, status: "complete", sourceHash: sourceHash(source), requestedCount: 3,
      after: [
        { segmentId: segment.id, word: "she", lemma: "she", gloss: "o" },
        { segmentId: segment.id, word: "went", lemma: "go", gloss: "gitmek" },
        { segmentId: segment.id, word: "home", lemma: "home", gloss: "yuva" },
      ],
    });
    return { run: { schemaVersion: 1, createdAt: new Date().toISOString(), videos: [artifact] }, segmentId: segment.id };
  }

  function backupPath(): string {
    const folder = mkdtempSync(join(tmpdir(), "lemma-backfill-"));
    const backup = join(folder, "before.json");
    temporary.push({ folder, backup });
    return backup;
  }

  it("yalnız eski gloss satırlarının lemma alanını günceller; eski anlamı ve satır sayısını korur", async () => {
    const { run, segmentId } = await fixture();
    const backup = backupPath();
    const client = await pool.connect();
    const plan = await applyVideoLemmas(client, run, backup).finally(() => client.release());
    expect(plan.updates).toHaveLength(2);
    const result = await pool.query<{ word: string; lemma: string | null; gloss: string }>(
      "SELECT word, lemma, gloss FROM segment_word_glosses WHERE segment_id = $1 ORDER BY word", [segmentId],
    );
    expect(result.rows).toEqual([
      { word: "home", lemma: "home", gloss: "ev" },
      { word: "went", lemma: "go", gloss: "gitti" },
    ]);
    const saved = z.object({ before: z.array(z.object({ before: z.array(z.object({ lemma: z.string().nullable(), gloss: z.string() })) })) })
      .parse(JSON.parse(readFileSync(backup, "utf8")));
    expect(saved.before[0]?.before).toEqual(expect.arrayContaining([
      expect.objectContaining({ lemma: null, gloss: "gitti" }),
      expect.objectContaining({ lemma: null, gloss: "ev" }),
    ]));
  });

  it("DB update sırasında hata olursa bütün lemma güncellemelerini geri alır", async () => {
    const { run, segmentId } = await fixture();
    const backup = backupPath();
    await pool.query(`CREATE FUNCTION test_block_lemma_backfill() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.word = 'home' THEN RAISE EXCEPTION 'forced backfill failure'; END IF; RETURN NEW; END; $$`);
    await pool.query(`CREATE TRIGGER test_block_lemma_backfill BEFORE UPDATE ON segment_word_glosses
      FOR EACH ROW EXECUTE FUNCTION test_block_lemma_backfill()`);
    try {
      const client = await pool.connect();
      await expect(applyVideoLemmas(client, run, backup).finally(() => client.release())).rejects.toThrow("forced backfill failure");
      const result = await pool.query<{ word: string; lemma: string | null; gloss: string }>(
        "SELECT word, lemma, gloss FROM segment_word_glosses WHERE segment_id = $1 ORDER BY word", [segmentId],
      );
      expect(result.rows).toEqual([
        { word: "home", lemma: null, gloss: "ev" },
        { word: "went", lemma: null, gloss: "gitti" },
      ]);
      expect(existsSync(backup)).toBe(true);
    } finally {
      await pool.query("DROP TRIGGER IF EXISTS test_block_lemma_backfill ON segment_word_glosses");
      await pool.query("DROP FUNCTION IF EXISTS test_block_lemma_backfill()");
    }
  });
});
