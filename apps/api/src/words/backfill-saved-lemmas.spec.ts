import { sourceHash, validateCompleteVideo, type DictionaryRun, type DictionarySource } from "./staged-video-dictionary-model";
import { assertReviewedPlan, planSavedLemmas, savedLemmaPlanHash, type SavedLemmaSources } from "./backfill-saved-lemmas";

const videoId = "00000000-0000-4000-8000-000000000001";
const otherVideoId = "00000000-0000-4000-8000-000000000002";
const segmentId = "00000000-0000-4000-8000-000000000003";
const otherSegmentId = "00000000-0000-4000-8000-000000000004";
const wordId = "00000000-0000-4000-8000-000000000005";

function video(id: string, segment: string, lemma: string) {
  const source: DictionarySource = {
    videoId: id, language: "en", segments: [{ id: segment, ordinal: 1, text: "She went home." }],
    before: [{ segmentId: segment, word: "went", lemma: null, gloss: "gitti" }],
  };
  return validateCompleteVideo({ ...source, schemaVersion: 1, status: "complete", sourceHash: sourceHash(source),
    requestedCount: 3, after: [
      { segmentId: segment, word: "she", lemma: "she", gloss: "o" },
      { segmentId: segment, word: "went", lemma, gloss: "gitmek" },
      { segmentId: segment, word: "home", lemma: "home", gloss: "ev" },
    ] });
}
function run(secondLemma?: string): DictionaryRun {
  return { schemaVersion: 1, createdAt: new Date().toISOString(), videos: [video(videoId, segmentId, "go"),
    ...(secondLemma ? [video(otherVideoId, otherSegmentId, secondLemma)] : [])] };
}
function sources(): SavedLemmaSources {
  return { words: [{ id: wordId, language: "en", lemma: "went", gloss: "gitti" }],
    videoLinks: [{ wordId, videoId }], savedLinks: [{ wordId, sourceSegmentId: segmentId, sourcePassageId: null, sourcePassageSpanId: null }],
    passageLinks: [] };
}

describe("kaydedilmiş video kelimesi sözlük başlığı planı", () => {
  it("ID ve Türkçe anlamı koruyarak yalnız bütün bağlamlar aynıysa lemma düzeltir", () => {
    expect(planSavedLemmas(run(), sources())).toEqual({ updates: [{ wordId, expectedLemma: "went", expectedGloss: "gitti", lemma: "go" }],
      unchanged: 0, skipped: [] });
  });

  it("farklı videolardaki çelişkili sözlük başlıklarını atlar", () => {
    const input = sources();
    input.videoLinks.push({ wordId, videoId: otherVideoId });
    expect(planSavedLemmas(run("travel"), input)).toMatchObject({ updates: [], skipped: [{ wordId, reason: "ambiguous-contexts" }] });
  });

  it("kaynaksız veya pasaj bağlantılı kaydı değiştirmez", () => {
    const withoutSource = sources();
    withoutSource.savedLinks[0]!.sourceSegmentId = null;
    expect(planSavedLemmas(run(), withoutSource)).toMatchObject({ updates: [], skipped: [{ wordId, reason: "saved-without-video-source" }] });
    const passage = sources();
    passage.passageLinks.push({ wordId });
    expect(planSavedLemmas(run(), passage)).toMatchObject({ updates: [], skipped: [{ wordId, reason: "passage-or-language" }] });
  });

  it("eşleşmeyen yüzey biçimini ve eksik video geçişini tahminle doldurmaz", () => {
    const input = sources();
    input.words[0]!.lemma = "gone";
    expect(planSavedLemmas(run(), input)).toMatchObject({ updates: [], skipped: [{ wordId, reason: "missing-or-conflicting-source" }] });
    input.words[0]!.lemma = "went home";
    expect(planSavedLemmas(run(), input)).toMatchObject({ updates: [], skipped: [{ wordId, reason: "unsupported-surface" }] });
  });

  it("eski doğrulanmış lemma ile üretim önerisi çelişirse değiştirmez", () => {
    const artifact = video(videoId, segmentId, "go");
    const conflict = { ...artifact, before: artifact.before.map((row) => row.word === "went" ? { ...row, lemma: "travel" } : row) };
    expect(planSavedLemmas({ ...run(), videos: [conflict] }, sources())).toMatchObject({ updates: [],
      skipped: [{ wordId, reason: "missing-or-conflicting-source" }] });
  });

  it("saw/testere satırını saw/gördü bağlamındaki see önerisine dönüştürmez", () => {
    const source: DictionarySource = { videoId, language: "en",
      segments: [{ id: segmentId, ordinal: 1, text: "She saw home." }],
      before: [{ segmentId, word: "saw", lemma: null, gloss: "gördü" }] };
    const artifact = validateCompleteVideo({ ...source, schemaVersion: 1, status: "complete", sourceHash: sourceHash(source),
      requestedCount: 3, after: [
        { segmentId, word: "she", lemma: "she", gloss: "o" },
        { segmentId, word: "saw", lemma: "see", gloss: "görmek" },
        { segmentId, word: "home", lemma: "home", gloss: "ev" },
      ] });
    const input = sources();
    input.words[0]!.lemma = "saw";
    input.words[0]!.gloss = "testere";
    expect(planSavedLemmas({ ...run(), videos: [artifact] }, input)).toMatchObject({ updates: [],
      skipped: [{ wordId, reason: "gloss-mismatch-or-unreviewed" }] });
  });

  it("inceleme planı özeti yeni aday veya farklı anlamla değişirse uygulamayı reddeder", () => {
    const reviewed = planSavedLemmas(run(), sources());
    const hash = savedLemmaPlanHash(reviewed);
    expect(() => assertReviewedPlan(reviewed, hash)).not.toThrow();
    expect(() => assertReviewedPlan(reviewed, "0".repeat(64))).toThrow("planı değişti");
    const added = { ...reviewed, skipped: [...reviewed.skipped, { wordId: otherSegmentId, reason: "new-word" }] };
    expect(() => assertReviewedPlan(added, hash)).toThrow("planı değişti");
  });
});
