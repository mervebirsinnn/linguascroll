import { Inject, Injectable } from "@nestjs/common";
import { dictionaryWordGlossesSchema, videoWordGlossesSchema, type DictionaryWordGlosses, type VideoWordGlosses } from "@linguascroll/shared-types";
import { eq, sql } from "drizzle-orm";
import { DRIZZLE_DB, type Database } from "../database/database.module";
import { videoTranscriptSegmentsTable } from "../videos/transcript-segments.schema";
import { segmentWordGlossesTable } from "./segment-word-glosses.schema";

export type SegmentWordGlossInput = { segmentId: string; word: string; gloss: string; lemma?: string | null };

@Injectable()
export class SegmentWordGlossesRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: Database) {}

  /** Tek JOIN sorgusu: videonun tüm segment'lerinin anlamları, `segmentId -> word -> gloss`. */
  async findForVideo(videoId: string): Promise<VideoWordGlosses> {
    const rows = await this.db
      .select({
        segmentId: segmentWordGlossesTable.segmentId,
        word: segmentWordGlossesTable.word,
        gloss: segmentWordGlossesTable.gloss,
      })
      .from(segmentWordGlossesTable)
      .innerJoin(videoTranscriptSegmentsTable, eq(videoTranscriptSegmentsTable.id, segmentWordGlossesTable.segmentId))
      .where(eq(videoTranscriptSegmentsTable.videoId, videoId));

    const bySegment: Record<string, Record<string, string>> = {};
    for (const row of rows) {
      (bySegment[row.segmentId] ??= {})[row.word] = row.gloss;
    }
    return videoWordGlossesSchema.parse(bySegment);
  }

  async findDictionaryForVideo(videoId: string): Promise<DictionaryWordGlosses> {
    const rows = await this.db.select({
      segmentId: segmentWordGlossesTable.segmentId,
      word: segmentWordGlossesTable.word,
      lemma: segmentWordGlossesTable.lemma,
      gloss: segmentWordGlossesTable.gloss,
    }).from(segmentWordGlossesTable)
      .innerJoin(videoTranscriptSegmentsTable, eq(videoTranscriptSegmentsTable.id, segmentWordGlossesTable.segmentId))
      .where(eq(videoTranscriptSegmentsTable.videoId, videoId));
    const bySegment: DictionaryWordGlosses = {};
    for (const row of rows) {
      // Eski satırların yüzey/gloss çifti doğrulanmış sözlük verisi değildir; v2'ye taşınırsa kürate kelimeyi geçersiz kılabilir.
      const lemma = row.lemma?.trim();
      if (!lemma) continue;
      (bySegment[row.segmentId] ??= {})[row.word] = { lemma, gloss: row.gloss };
    }
    return dictionaryWordGlossesSchema.parse(bySegment);
  }

  /** Üretim CLI'ı için: videonun herhangi bir kelime anlamı var mı (idempotency kontrolü). */
  async hasAnyForVideo(videoId: string): Promise<boolean> {
    const rows = await this.db
      .select({ segmentId: segmentWordGlossesTable.segmentId })
      .from(segmentWordGlossesTable)
      .innerJoin(videoTranscriptSegmentsTable, eq(videoTranscriptSegmentsTable.id, segmentWordGlossesTable.segmentId))
      .where(eq(videoTranscriptSegmentsTable.videoId, videoId))
      .limit(1);
    return rows.length > 0;
  }

  /** Tek INSERT (batch) — aynı (segment, kelime) tekrar gelirse sessizce atlanır. */
  async insertMany(glosses: readonly SegmentWordGlossInput[], regenerate = false): Promise<void> {
    if (glosses.length === 0) {
      return;
    }
    const insert = this.db.insert(segmentWordGlossesTable).values([...glosses]);
    // Yalnız açık yeniden üretim isteği mevcut anlamları değiştirir; tek batch atomiktir.
    if (regenerate) {
      await insert.onConflictDoUpdate({
        target: [segmentWordGlossesTable.segmentId, segmentWordGlossesTable.word],
        set: { lemma: sql`excluded.lemma`, gloss: sql`excluded.gloss` },
      });
    } else {
      await insert.onConflictDoNothing();
    }
  }
}
