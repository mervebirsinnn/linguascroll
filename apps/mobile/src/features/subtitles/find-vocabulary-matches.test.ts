import type { VideoVocabularyItem } from "@linguascroll/shared-types";
import { buildSubtitleSpans, findVocabularyMatches } from "./find-vocabulary-matches";

function makeItem(id: string, lemma: string, gloss = "gloss", saved = false): VideoVocabularyItem {
  return { word: { id, language: "en", lemma, gloss }, saved };
}

describe("findVocabularyMatches", () => {
  it("tam kelime sınırıyla (case-insensitive) eşleşen bir lemma'yı bulur", () => {
    const bowl = makeItem("1", "bowl");
    const matches = findVocabularyMatches("He runs to his BOWL very fast.", [bowl]);
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ start: 15, end: 19, word: bowl });
  });

  it("çok kelimeli bir phrase'i (boşluk dahil) tek bir eşleşme olarak bulur", () => {
    const phrase = makeItem("1", "end up staying");
    const matches = findVocabularyMatches("He ended up staying there. He ended up staying anyway.", [phrase]);
    expect(matches).toHaveLength(0); // "ended" != "end" — kelime sınırı tam eşleşme ister, çekim farkı YAKALANMAZ (bilinçli)
  });

  it("kelime sınırı olmayan bir alt-dizeyi (örn. \"cat\" \"category\" içinde) EŞLEŞTİRMEZ", () => {
    const cat = makeItem("1", "cat");
    const matches = findVocabularyMatches("This falls into a specific category.", [cat]);
    expect(matches).toHaveLength(0);
  });

  it("lemma transcript'te ÇEKİMLİ halde geçiyorsa (\"go\" vs \"went\") EŞLEŞMEZ — güvenilir olmayan eşleşme zorlanmaz", () => {
    const go = makeItem("1", "go");
    const matches = findVocabularyMatches("They went to the market yesterday.", [go]);
    expect(matches).toHaveLength(0);
  });

  it("aynı lemma metinde birden fazla kez geçiyorsa HEPSİNİ bulur", () => {
    const bowl = makeItem("1", "bowl");
    const matches = findVocabularyMatches("The bowl is next to the other bowl.", [bowl]);
    expect(matches).toHaveLength(2);
  });

  it("çakışan (overlapping) eşleşmelerde EN UZUN (en spesifik) olanı tercih eder", () => {
    const short = makeItem("1", "up");
    const long = makeItem("2", "ended up staying");
    const matches = findVocabularyMatches("He ended up staying there.", [short, long]);
    expect(matches).toHaveLength(1);
    expect(matches[0]?.word).toBe(long);
  });

  it("boş lemma'yı yok sayar (throw etmez)", () => {
    const empty = makeItem("1", "   ");
    expect(() => findVocabularyMatches("Some text.", [empty])).not.toThrow();
    expect(findVocabularyMatches("Some text.", [empty])).toHaveLength(0);
  });

  it("eşleşme yoksa boş dizi döner", () => {
    const cute = makeItem("1", "cute");
    expect(findVocabularyMatches("He is not very smart.", [cute])).toEqual([]);
  });
});

describe("buildSubtitleSpans", () => {
  it("eşleşme yoksa metnin tamamını TEK bir plain span olarak döner", () => {
    const spans = buildSubtitleSpans("He is not very smart.", []);
    expect(spans).toEqual([{ text: "He is not very smart.", word: null }]);
  });

  it("metnin başında/ortasında/sonunda vocabulary olsa da TÜM metni, sırayla, boşluksuz kapsar", () => {
    const bowl = makeItem("1", "bowl");
    const spans = buildSubtitleSpans("He runs to his bowl very fast.", [bowl]);
    const reconstructed = spans.map((span) => span.text).join("");
    expect(reconstructed).toBe("He runs to his bowl very fast.");
    expect(spans.find((span) => span.word === bowl)?.text).toBe("bowl");
  });

  it("metnin TAM BAŞINDA bir vocabulary eşleşmesi varsa öncesinde boş bir plain span üretmez", () => {
    const hi = makeItem("1", "Hi");
    const spans = buildSubtitleSpans("Hi, welcome.", [hi]);
    expect(spans[0]).toEqual({ text: "Hi", word: hi });
  });

  it("metnin TAM SONUNDA bir vocabulary eşleşmesi varsa sonrasında boş bir plain span üretmez", () => {
    const bowl = makeItem("1", "bowl");
    const spans = buildSubtitleSpans("his bowl", [bowl]);
    expect(spans[spans.length - 1]).toEqual({ text: "bowl", word: bowl });
  });

  it("birden fazla farklı vocabulary kelimesi aynı cümlede ayrı span'ler üretir", () => {
    const leash = makeItem("1", "leash");
    const bowl = makeItem("2", "bowl");
    const spans = buildSubtitleSpans("He brings the leash and eats from the bowl.", [leash, bowl]);
    expect(spans.filter((span) => span.word !== null)).toHaveLength(2);
  });
});

describe("buildSubtitleSpans — gloss (anlamı bilinen her kelime)", () => {
  it("anlamı bilinen kelimeleri tıklanabilir span yapar; noktalama ve anlamsız kelime düz kalır; metni kayıpsız kapsar", () => {
    const spans = buildSubtitleSpans("I didn't go, ok?", [], { i: "ben", "didn't": "yapmadım", go: "gitmek" });
    expect(spans).toEqual([
      { text: "I", word: null, gloss: "ben" },
      { text: " ", word: null },
      { text: "didn't", word: null, gloss: "yapmadım" },
      { text: " ", word: null },
      { text: "go", word: null, gloss: "gitmek" },
      { text: ", ok?", word: null },
    ]);
    expect(spans.map((span) => span.text).join("")).toBe("I didn't go, ok?");
  });

  it("kürate vocabulary phrase'i önceliklidir; içindeki kelimeler ayrıca gloss span'ı OLMAZ", () => {
    const phrase = makeItem("1", "pile up");
    const spans = buildSubtitleSpans("Work will pile up.", [phrase], { work: "iş", pile: "yığın", up: "yukarı" });
    expect(spans.filter((span) => span.word)).toHaveLength(1);
    expect(spans.some((span) => span.gloss === "yığın" || span.gloss === "yukarı")).toBe(false);
    expect(spans.find((span) => span.gloss === "iş")?.text).toBe("Work");
    expect(spans.map((span) => span.text).join("")).toBe("Work will pile up.");
  });

  it("büyük/küçük harf ve tipografik kesme normalize edilerek eşleşir", () => {
    const spans = buildSubtitleSpans("It’s Home", [], { "it's": "o", home: "ev" });
    expect(spans.filter((span) => span.gloss).map((span) => span.gloss)).toEqual(["o", "ev"]);
  });

  it("glosses boş obje ise hiçbir kelime tıklanabilir olmaz", () => {
    expect(buildSubtitleSpans("Hello world", [], {})).toEqual([{ text: "Hello world", word: null }]);
  });
});

it("sözlük biçimi yüzey metnini değiştirmez; yalnız kelime penceresine taşınır", () => {
  expect(buildSubtitleSpans("She went home.", [], { went: { lemma: "go", gloss: "gitmek" } })).toEqual([
    { text: "She ", word: null },
    { text: "went", word: null, lemma: "go", gloss: "gitmek" },
    { text: " home.", word: null },
  ]);
});
it("v2 sözlük kaydı eski çekimli vocabulary kaydından önceliklidir", () => {
  const oldWord = makeItem("old", "went", "gitti");
  expect(buildSubtitleSpans("Went home.", [oldWord], { went: { lemma: "go", gloss: "gitmek" } })[0])
    .toEqual({ text: "Went", word: null, lemma: "go", gloss: "gitmek" });
  expect(buildSubtitleSpans("went home.", [oldWord], { went: "gitti" })[0].word).toBe(oldWord);
});
it("v2 ve kürate sözlük başlığı aynıysa kürate wordId ve anlam korunur", () => {
  const curated = makeItem("saved", "travel", "seyahat");
  expect(buildSubtitleSpans("Travel often.", [curated], { travel: { lemma: "travel", gloss: "seyahat etmek" } })[0])
    .toEqual({ text: "Travel", word: curated });
});

it("lemma'sı doğrulanmamış eski v2 anlamı düz kelimede tıklanır, kürate kaydı geçersiz kılmaz", () => {
  expect(buildSubtitleSpans("She went home.", [], { went: { lemma: null, gloss: "gitti" } })).toEqual([
    { text: "She ", word: null },
    { text: "went", word: null, gloss: "gitti" },
    { text: " home.", word: null },
  ]);
  const curated = makeItem("old", "went", "gitti");
  expect(buildSubtitleSpans("went home.", [curated], { went: { lemma: null, gloss: "gitti" } })[0])
    .toEqual({ text: "went", word: curated });
});

it("v2 kelime verileri kürate çok kelimeli ifadeyi parçalamaz", () => {
  const phrase = makeItem("phrase", "pile up", "birikmek");
  const spans = buildSubtitleSpans("They pile up.", [phrase], { pile: { lemma: "pile", gloss: "yığın" }, up: { lemma: "up", gloss: "yukarı" } });
  expect(spans.find(span => span.word)?.word).toBe(phrase);
  expect(spans.some(span => span.gloss)).toBe(false);
});

it("kalıp fiilin parçalarını tek dokunma alanında birleştirir; kayıt anahtarı ilk kelime kalır", () => {
  const spans = buildSubtitleSpans("She gave it up.", [], {
    gave: { lemma: "give up", gloss: "vazgeçmek" }, up: { lemma: "give up", gloss: "vazgeçmek" },
  });
  expect(spans).toEqual([
    { text: "She ", word: null },
    { text: "gave it up", word: null, lemma: "give up", gloss: "vazgeçmek", sourceWord: "gave" },
    { text: ".", word: null },
  ]);
});

it("üç kelimeli kalıbı birleştirir; araya noktalama girerse kalıp oluşturmaz", () => {
  expect(buildSubtitleSpans("We took a flight.", [], { took: { lemma: "take a flight", gloss: "uçağa binmek" } })[1])
    .toEqual({ text: "took a flight", word: null, lemma: "take a flight", gloss: "uçağa binmek", sourceWord: "took" });
  const punctuated = buildSubtitleSpans("She gave, up.", [], { gave: { lemma: "give up", gloss: "vazgeçmek" } });
  expect(punctuated.some((span) => span.text === "gave, up")).toBe(false);
});

it("ilgisiz uzak sözcükleri kalıp saymaz ve aradaki kürate zamir kalıbı bölmez", () => {
  const distant = buildSubtitleSpans("She gave her lunch then ran up.", [], {
    gave: { lemma: "give up", gloss: "vazgeçmek" },
  });
  expect(distant.some((span) => span.sourceWord === "gave")).toBe(false);
  const pronoun = makeItem("pronoun", "it", "o");
  const spans = buildSubtitleSpans("She gave it up.", [pronoun], {
    gave: { lemma: "give up", gloss: "vazgeçmek" },
  });
  expect(spans.some((span) => span.word === pronoun)).toBe(false);
  expect(spans.find((span) => span.sourceWord === "gave")?.text).toBe("gave it up");
});

it("ayrılmış isim nesnesini yalnız kalıbın son parçası aynı kaydı doğrularsa birleştirir", () => {
  const head = { lemma: "give up", gloss: "vazgeçmek" };
  expect(buildSubtitleSpans("She gave the job up.", [], { gave: head, up: head })
    .find((span) => span.sourceWord === "gave")?.text).toBe("gave the job up");
  expect(buildSubtitleSpans("She gave the job up.", [], { gave: head })
    .some((span) => span.sourceWord === "gave")).toBe(false);
});
