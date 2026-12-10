import { createHash } from "node:crypto";
import { planVideoGlosses, glossPlanHash, reviewedUpdates } from "./backfill-video-glosses";
import { sourceHash, type DictionaryRun, type DictionarySource } from "./staged-video-dictionary-model";

const videoId = "00000000-0000-4000-8000-000000000001";
const segmentId = "00000000-0000-4000-8000-000000000002";
const source: DictionarySource = { videoId, language: "en", segments: [{ id: segmentId, ordinal: 0, text: "I went." }],
  before: [{ segmentId, word: "went", lemma: null, gloss: "gitti" }] };
function run(gloss: string): DictionaryRun {
  return { schemaVersion: 1, createdAt: new Date().toISOString(), videos: [{ schemaVersion: 1, ...source,
    sourceHash: sourceHash(source), requestedCount: 2, status: "complete",
    after: [{ segmentId, word: "went", lemma: "go", gloss }] }] };
}
const current: DictionarySource = { ...source, before: [{ segmentId, word: "went", lemma: "go", gloss: "gitti" }] };

describe("video anlamını korumalı düzeltme", () => {
  it("yalnız mevcut satırın Türkçe anlamını değiştirir", () => {
    expect(planVideoGlosses(run("gitmek"), [current]).updates).toEqual([
      { segmentId, word: "went", lemma: "go", expectedGloss: "gitti", gloss: "gitmek" },
    ]);
  });
  it("çoklu öneriyi atlar ve plan değişince özet değişir", () => {
    const ambiguous = planVideoGlosses(run("gitmek, ayrılmak"), [current]);
    expect(ambiguous.updates).toHaveLength(0);
    expect(ambiguous.skipped).toEqual([{ reason: "ambiguous-or-nondictionary", count: 1 }]);
    expect(glossPlanHash(ambiguous)).not.toBe(glossPlanHash(planVideoGlosses(run("gitmek"), [current])));
  });
  it("değişmiş eski anlamı reddeder", () => {
    expect(() => planVideoGlosses(run("gitmek"), [{ ...current, before: [{ segmentId, word: "went", lemma: "go", gloss: "başka" }] }]))
      .toThrow("Sözlük kaynağı değişti");
  });
  it("yalnız açıklamalı ve dosya özeti doğrulanan satırları uygular", () => {
    const plan = planVideoGlosses(run("gitmek"), [current]);
    const text = JSON.stringify([{ ...plan.updates[0], reviewNote: "Bağlamda gitmek fiili kullanılıyor" }]);
    const digest = createHash("sha256").update(text).digest("hex");
    expect(reviewedUpdates(plan, text, digest)).toEqual(plan.updates);
    expect(() => reviewedUpdates(plan, text, "0".repeat(64))).toThrow();
  });
});
