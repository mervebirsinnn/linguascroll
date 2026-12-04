import { sourceHash, validateCompleteVideo, type DictionarySource } from "./staged-video-dictionary-model";
import { planAllVideoLemmas, planVideoLemmas } from "./backfill-video-lemmas";

const videoId = "00000000-0000-4000-8000-000000000001";
const segmentId = "00000000-0000-4000-8000-000000000002";
function artifact() {
  const source: DictionarySource = {
    videoId, language: "en", segments: [{ id: segmentId, ordinal: 1, text: "Went home." }],
    before: [
      { segmentId, word: "went", lemma: null, gloss: "gitti" },
      { segmentId, word: "home", lemma: "home", gloss: "ev" },
    ],
  };
  return validateCompleteVideo({
    ...source, schemaVersion: 1, sourceHash: sourceHash(source), requestedCount: 2, status: "complete",
    after: [
      { segmentId, word: "went", lemma: "go", gloss: "gitmek" },
      { segmentId, word: "home", lemma: "home", gloss: "yuva" },
    ],
  });
}

describe("video lemma backfill planı", () => {
  it("yalnız boş lemma'yı doldurur; eski gloss'u ve anahtarı korur", () => {
    expect(planVideoLemmas(artifact())).toEqual({
      updates: [{ segmentId, word: "went", lemma: "go", gloss: "gitti" }],
      unchanged: 1, conflicts: 0, missing: 0,
    });
  });

  it("mevcut farklı lemma'yı ezmez ve çatışma olarak sayar", () => {
    const row = artifact();
    const altered = { ...row, before: row.before.map((before) => before.word === "went" ? { ...before, lemma: "travel" } : before) };
    expect(planVideoLemmas(altered)).toMatchObject({ updates: [], unchanged: 1, conflicts: 1 });
  });

  it("tam koşudaki toplamı sayar", () => {
    const one = artifact();
    expect(planAllVideoLemmas({ schemaVersion: 1, createdAt: new Date().toISOString(), videos: [one] })).toMatchObject({
      updates: [{ word: "went", lemma: "go", gloss: "gitti" }], unchanged: 1, conflicts: 0, missing: 0,
    });
  });
});
