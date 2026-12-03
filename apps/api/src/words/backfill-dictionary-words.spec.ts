import { dictionaryCorrectionsSchema, parseCorrectionArgs } from "./backfill-dictionary-words";
const row = { wordId: "00000000-0000-4000-8000-000000000001", language: "en", expectedLemma: "went", expectedGloss: "gitti", lemma: "go", gloss: "gitmek", reviewNote: "Kaynak cümlede hareket fiili doğrulandı." };
it("düzeltme varsayılan salt okunur ve apply açık olmalı", () => {
  expect(parseCorrectionArgs(["--file", "reviewed.json"])).toEqual({ file: "reviewed.json", apply: false });
  expect(parseCorrectionArgs(["--file", "reviewed.json", "--apply"])).toEqual({ file: "reviewed.json", apply: true });
  expect(() => parseCorrectionArgs(["--apply"])).toThrow();
  expect(() => parseCorrectionArgs(["--file", "--apply"])).toThrow();
});
it("eşleşme önkoşulu, bağlam incelemesi ve benzersiz ID gerektirir", () => {
  expect(dictionaryCorrectionsSchema.parse([row])).toEqual([row]);
  expect(dictionaryCorrectionsSchema.safeParse([{ ...row, expectedGloss: "" }]).success).toBe(false);
  expect(dictionaryCorrectionsSchema.safeParse([{ ...row, reviewNote: "" }]).success).toBe(false);
  expect(dictionaryCorrectionsSchema.safeParse([row, row]).success).toBe(false);
});
