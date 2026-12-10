import { assertTranscriptSnapshot, planReconciliation, reconcilePlanHash, type ReconcileSources } from "./reconcile-saved-dictionary";
import type { DictionaryRun } from "./staged-video-dictionary-model";

const wordId = "00000000-0000-4000-8000-000000000001";
const otherId = "00000000-0000-4000-8000-000000000002";
const segmentId = "00000000-0000-4000-8000-000000000003";
const videoId = "00000000-0000-4000-8000-000000000004";
const correction = { wordId, language: "en" as const, expectedLemma: "go", expectedGloss: "gitti",
  lemma: "go", gloss: "gitmek", reviewNote: "Kaynak cümlede hareket fiili doğrulandı.",
  savedSources: [{ segmentId, word: "went" }], videoSources: [{ videoId, segmentId, word: "went" }] };
const sources = (): ReconcileSources => ({
  words: [{ id: wordId, language: "en", lemma: "go", gloss: "gitti" }],
  saved: [{ wordId, sourceSegmentId: segmentId, sourcePassageId: null, sourcePassageSpanId: null }],
  videos: [{ wordId, videoId }], passageWordIds: [],
  glosses: [{ segmentId, videoId, word: "went", lemma: "go", gloss: "gitmek" }],
  oldGlosses: [{ segmentId, videoId, word: "went", gloss: "gitti" }],
});

describe("kaydedilmiş sözlük kaydını aynı kimlikle uzlaştırma", () => {
  it("bütün kaynaklar yeni anlamı doğrularsa ID'yi koruyacak düzeltmeyi planlar", () => {
    expect(planReconciliation([correction], sources())).toEqual({ updates: [correction], skipped: [] });
  });
  it("başka kimlikte hedef kart varsa yeni ikiz oluşturmaz", () => {
    const source = sources();
    source.words.push({ id: otherId, language: "en", lemma: "go", gloss: "gitmek" });
    expect(planReconciliation([correction], source).skipped).toEqual([{ wordId, reason: "target-duplicate" }]);
  });
  it("kaynaksız veya passage bağlantılı kaydı değiştirmez", () => {
    const source = sources();
    source.saved[0]!.sourceSegmentId = null;
    expect(planReconciliation([correction], source).skipped[0]?.reason).toBe("unverifiable-save");
    source.saved[0]!.sourceSegmentId = segmentId;
    source.passageWordIds.push(wordId);
    expect(planReconciliation([correction], source).skipped[0]?.reason).toBe("passage-linked");
  });
  it("video veya kayıt bağlamında yeni anlam yoksa atlar", () => {
    const source = sources();
    source.glosses = [];
    expect(planReconciliation([correction], source).skipped[0]?.reason).toBe("context-mismatch");
  });
  it("aynı segmentte başka sözcüğün anlamıyla yanlış kartı düzeltmez", () => {
    const source = sources();
    source.glosses[0]!.word = "go";
    expect(planReconciliation([correction], source).skipped[0]?.reason).toBe("context-mismatch");
  });
  it("eski anlam kanıtı yoksa kaydedilmiş yüzeyin anlamını tahmin etmez", () => {
    const source = sources();
    source.oldGlosses[0]!.word = "go";
    expect(planReconciliation([correction], source).skipped[0]?.reason).toBe("context-mismatch");
  });
  it("aynı yüzey videoda başka anlamla yinelenirse ortak kimliği değiştirmez", () => {
    const source = sources();
    const anotherSegment = "00000000-0000-4000-8000-000000000005";
    source.glosses.push({ segmentId: anotherSegment, videoId, word: "went", lemma: "go", gloss: "ilerlemek" });
    source.oldGlosses.push({ segmentId: anotherSegment, videoId, word: "went", gloss: "ilerledi" });
    expect(planReconciliation([correction], source).skipped[0]?.reason).toBe("context-mismatch");
  });
  it("iki düzeltme aynı hedef karta yakınsarsa ikisini de atlar", () => {
    const other = { ...correction, wordId: otherId, expectedLemma: "went", expectedGloss: "gittim" };
    const source = sources();
    source.words.push({ id: otherId, language: "en", lemma: "went", gloss: "gittim" });
    source.saved.push({ wordId: otherId, sourceSegmentId: segmentId, sourcePassageId: null, sourcePassageSpanId: null });
    source.videos.push({ wordId: otherId, videoId });
    expect(planReconciliation([correction, other], source).skipped.map((item) => item.reason))
      .toEqual(["target-duplicate", "target-duplicate"]);
  });
  it("plan özeti satırdaki anlam değişince değişir", () => {
    const plan = planReconciliation([correction], sources());
    expect(reconcilePlanHash(plan)).not.toBe(reconcilePlanHash({ ...plan, updates: [{ ...correction, gloss: "ayrılmak" }] }));
  });
  it("segment kimliği aynı kalsa bile transcript değişirse eski bağlam kanıtını reddeder", () => {
    const run: DictionaryRun = { schemaVersion: 1, createdAt: "2026-12-07T00:00:00.000Z",
      videos: [{ schemaVersion: 1, videoId, language: "en", sourceHash: "0".repeat(64),
        status: "complete", requestedCount: 0, segments: [{ id: segmentId, ordinal: 0, text: "She went home." }],
        before: [], after: [] }] };
    expect(() => assertTranscriptSnapshot(run, [{ videoId, language: "en",
      segmentId, ordinal: 0, text: "She went home." }])).not.toThrow();
    expect(() => assertTranscriptSnapshot(run, [{ videoId, language: "en",
      segmentId, ordinal: 0, text: "She saw a saw." }])).toThrow("Transcript değişti");
  });
});
