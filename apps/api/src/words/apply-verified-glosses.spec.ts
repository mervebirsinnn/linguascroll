import { planVerifiedRows, verifiedPlanHash, verifiedRowsSchema, type VerifiedRow } from "./apply-verified-glosses";

const A = "00000000-0000-4000-8000-0000000000a1";
const B = "00000000-0000-4000-8000-0000000000b2";
const row = (over: Partial<VerifiedRow>): VerifiedRow => ({ segmentId: A, word: "went", lemma: "go", gloss: "gitmek",
  action: "update", expectedLemma: "go", expectedGloss: "gitti", ...over });

describe("verifiedRowsSchema", () => {
  it("elle düzenlenmiş dosyada bilinen hatayı ve normalize olmayan kelimeyi reddeder", () => {
    expect(() => verifiedRowsSchema.parse([row({ gloss: "yapmak, binmek" })])).toThrow("Tek sözlük anlamı değil");
    expect(() => verifiedRowsSchema.parse([row({ lemma: "be", word: "was", gloss: "-di" })])).toThrow("Bilinen sözlük hatası");
    expect(() => verifiedRowsSchema.parse([row({ word: "Went" })])).toThrow("word normalize değil");
  });

  it("tekrarlı anahtarı ve tutarsız insert/update alanlarını reddeder", () => {
    expect(() => verifiedRowsSchema.parse([row({}), row({})])).toThrow("Tekrarlı satır");
    expect(() => verifiedRowsSchema.parse([row({ expectedGloss: null })])).toThrow("update için expectedGloss gerekli");
    expect(() => verifiedRowsSchema.parse([row({ action: "insert" })])).toThrow("insert beklenen değer taşıyamaz");
    expect(verifiedRowsSchema.parse([row({ action: "insert", expectedLemma: null, expectedGloss: null })])).toHaveLength(1);
  });
});

describe("planVerifiedRows", () => {
  const segments = new Set([A]);

  it("beklenen eski değeri taşıyan satırı günceller, olmayan satırı ekler", () => {
    const plan = planVerifiedRows(
      [row({}), row({ word: "home", lemma: "home", gloss: "ev", action: "insert", expectedLemma: null, expectedGloss: null })],
      [{ segmentId: A, word: "went", lemma: "go", gloss: "gitti" }], segments);
    expect(plan.updates.map((r) => r.word)).toEqual(["went"]);
    expect(plan.inserts.map((r) => r.word)).toEqual(["home"]);
    expect(plan.skipped).toEqual([]);
  });

  it("canlı değer beklenenden farklıysa satırı atlar; zaten yeni değerdeyse değişmemiş sayar", () => {
    const changed = planVerifiedRows([row({})], [{ segmentId: A, word: "went", lemma: "go", gloss: "başka" }], segments);
    expect(changed.skipped).toEqual([{ segmentId: A, word: "went", reason: "live-changed" }]);
    const same = planVerifiedRows([row({})], [{ segmentId: A, word: "went", lemma: "go", gloss: "gitmek" }], segments);
    expect(same.unchanged).toHaveLength(1);
    expect(same.skipped).toEqual([]);
  });

  it("insert edilecek satır canlıda aynı değerle varsa değişmemiş sayılır, farklıysa atlanır", () => {
    const insert = row({ action: "insert", expectedLemma: null, expectedGloss: null });
    expect(planVerifiedRows([insert], [{ segmentId: A, word: "went", lemma: "go", gloss: "gitmek" }], segments).unchanged).toHaveLength(1);
    expect(planVerifiedRows([insert], [{ segmentId: A, word: "went", lemma: "go", gloss: "x" }], segments).skipped[0]!.reason).toBe("already-exists");
  });

  it("var olan satıra insert, olmayan satıra update ve bilinmeyen segment atlanır", () => {
    const plan = planVerifiedRows([
      row({ action: "insert", expectedLemma: null, expectedGloss: null }),
      row({ word: "gone" }),
      row({ segmentId: B }),
    ], [{ segmentId: A, word: "went", lemma: "go", gloss: "gitti" }], segments);
    expect(plan.skipped.map((s) => s.reason)).toEqual(["already-exists", "live-missing", "unknown-segment"]);
  });

  it("lemma'sı null olan eski satırı beklenen null ile eşleştirir; plan özeti içerikle değişir", () => {
    const rows = [row({ expectedLemma: null })];
    const plan = planVerifiedRows(rows, [{ segmentId: A, word: "went", lemma: null, gloss: "gitti" }], segments);
    expect(plan.updates).toHaveLength(1);
    const other = planVerifiedRows([row({ gloss: "gitmek " })], [{ segmentId: A, word: "went", lemma: "go", gloss: "gitti" }], segments);
    expect(verifiedPlanHash(plan)).not.toBe(verifiedPlanHash(other));
  });
});
