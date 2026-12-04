import { createHash } from "node:crypto";
import { assertCandidateSources, readReviewedCorrections, stageDictionaryWordCorrections, type DictionaryProgress } from "./staged-dictionary-word-corrections";
const row = { wordId: "00000000-0000-4000-8000-000000000001", language: "en" as const, lemma: "went", gloss: "gitti", sentences: ["She went home."] };
it("sözlük biçimini eski değerler ve aynı kimlikle incelemeye hazırlar", async () => {
  const result = await stageDictionaryWordCorrections([row], async () => ({ lemma: "go", gloss: "gitmek" }));
  expect(result.corrections[0]).toMatchObject({ wordId: row.wordId, expectedLemma: "went", expectedGloss: "gitti", lemma: "go", gloss: "gitmek" });
});
it("bağlam yoksa üretim yapmaz", async () => {
  const resolve = jest.fn();
  expect((await stageDictionaryWordCorrections([{ ...row, sentences: [] }], resolve)).skipped[0]?.reason).toBe("missing-context");
  expect(resolve).not.toHaveBeenCalled();
});
it("çok anlamlı kaydın çelişen bağlamlarını atlar", async () => {
  const resolve = jest.fn().mockResolvedValueOnce({ lemma: "bank", gloss: "banka" }).mockResolvedValueOnce({ lemma: "bank", gloss: "kıyı" });
  const result = await stageDictionaryWordCorrections([{ ...row, sentences: ["At the bank.", "The river bank."] }], resolve);
  expect(result.corrections).toEqual([]); expect(result.skipped[0]?.reason).toBe("ambiguous-contexts");
});
it("bozuk üretimi kayda dönüştürmez", async () => {
  expect((await stageDictionaryWordCorrections([row], async () => ({ lemma: "" }))).corrections).toEqual([]);
});
it("kalıp ifadeyi korur", async () => {
  const result = await stageDictionaryWordCorrections([{ ...row, lemma: "gave up" }], async () => ({ lemma: "give up", gloss: "vazgeçmek" }));
  expect(result.corrections[0]?.lemma).toBe("give up");
});
it("video veya eski kayıt bağlamı çözülemiyorsa ortak wordId'yi değiştirmez", async () => {
  const resolve = jest.fn();
  const result = await stageDictionaryWordCorrections([
    { ...row, unmatchedVideoCount: 1 },
    { ...row, wordId: "00000000-0000-4000-8000-000000000002", savedWithoutSourceCount: 1 },
  ], resolve);
  expect(result.corrections).toEqual([]);
  expect(result.skipped.map((item) => item.reason)).toEqual(["unresolved-contexts", "unresolved-contexts"]);
  expect(resolve).not.toHaveBeenCalled();
});
it("incelemeden sonra yeni video veya kayıt bağlamı eklenirse uygulamayı reddeder", async () => {
  const staged = await stageDictionaryWordCorrections([row], async () => ({ lemma: "go", gloss: "gitmek" }));
  const text = JSON.stringify(staged);
  const reviewed = readReviewedCorrections(text, createHash("sha256").update(text).digest("hex"));
  expect(() => assertCandidateSources(reviewed, [row])).not.toThrow();
  expect(() => assertCandidateSources(reviewed, [{ ...row, sentences: [...row.sentences, "He went away."] }])).toThrow("Kaynak bağlamları");
  expect(() => assertCandidateSources(reviewed, [{ ...row, savedWithoutSourceCount: 1 }])).toThrow("Kaynak bağlamları");
});
it("kesilen üretim aynı kaynakta tamamlanır; işlenen aday tekrar Gemini'ye gönderilmez", async () => {
  const second = { ...row, wordId: "00000000-0000-4000-8000-000000000002", lemma: "children", gloss: "çocuklar", sentences: ["The children played."] };
  let saved: DictionaryProgress | undefined;
  await expect(stageDictionaryWordCorrections([row, second], async () => ({ lemma: "go", gloss: "gitmek" }), {
    onProgress: progress => { saved = progress; throw new Error("kesinti"); },
  })).rejects.toThrow("kesinti");
  expect(saved?.processed).toBe(1);
  const resolve = jest.fn().mockResolvedValue({ lemma: "child", gloss: "çocuk" });
  const resumed = await stageDictionaryWordCorrections([row, second], resolve, { previous: saved });
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(resumed.corrections.map(item => item.lemma)).toEqual(["go", "child"]);
});
it("devam dosyasını farklı kaynak adaylarında kullanmayı reddeder", async () => {
  let saved: DictionaryProgress | undefined;
  await stageDictionaryWordCorrections([row], async () => ({ lemma: "go", gloss: "gitmek" }), { onProgress: progress => { saved = progress; } });
  await expect(stageDictionaryWordCorrections([{ ...row, sentences: ["He went away."] }], jest.fn(), { previous: saved }))
    .rejects.toThrow("kaynak kapsamı değişti");
});
it("geçici Gemini hatasından sonra ilk başarısız adaydan geri sarar ve düzeltme sırasını korur", async () => {
  const second = { ...row, wordId: "00000000-0000-4000-8000-000000000002", lemma: "children", gloss: "çocuklar", sentences: ["The children played."] };
  let saved: DictionaryProgress | undefined;
  const initial = await stageDictionaryWordCorrections([row, second], async word => {
    if (word === "went") throw new Error("429");
    return { lemma: "child", gloss: "çocuk" };
  }, { onProgress: progress => { saved = progress; } });
  expect(initial.skipped[0]?.reason).toBe("generation-or-validation-failed");
  expect(initial.corrections.map(item => item.lemma)).toEqual(["child"]);
  const resolve = jest.fn(async word => word === "went" ? { lemma: "go", gloss: "gitmek" } : { lemma: "child", gloss: "çocuk" });
  const resumed = await stageDictionaryWordCorrections([row, second], resolve, { previous: saved });
  expect(resolve).toHaveBeenCalledTimes(2);
  expect(resumed.skipped).toEqual([]);
  expect(resumed.corrections.map(item => item.lemma)).toEqual(["go", "child"]);
  expect(resumed.sourceChecks.map(item => item.wordId)).toEqual([row.wordId, second.wordId]);
});
