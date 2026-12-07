import { GoogleGenAI } from "@google/genai";
import {
  buildGlossPrompt,
  collectSegmentWords,
  generateGlossesForSegmentWords,
  generateGlossesForVideo,
  knownGlossError,
  parseArgs,
  parseGlossOutput,
  repairGloss,
  WordGlossError,
  type GlossSegment,
  type SegmentWords,
} from "./generate-word-glosses";

const segments: GlossSegment[] = [
  { id: "00000000-0000-4000-8000-000000000001", ordinal: 1, text: "I didn't go, I went home." },
  { id: "00000000-0000-4000-8000-000000000002", ordinal: 2, text: "42!" },
];

describe("parseArgs", () => {
  it("--video-id yoksa undefined, varsa değeri döner", () => {
    expect(parseArgs([])).toEqual({ videoId: undefined, regenerate: false });
    expect(parseArgs(["--video-id", "abc"])).toEqual({ videoId: "abc", regenerate: false });
  });

  it("bilinmeyen argümanda WordGlossError fırlatır", () => {
    expect(() => parseArgs(["--x"])).toThrow(WordGlossError);
  });
});

describe("collectSegmentWords", () => {
  it("normalize edilmiş, tekilleştirilmiş kelimeleri çıkarır; kelime olmayan segment boş kalır", () => {
    const result = collectSegmentWords(segments);
    expect(result[0]!.words).toEqual(["i", "didn't", "go", "went", "home"]);
    expect(result[1]!.words).toEqual([]);
  });
});

describe("buildGlossPrompt", () => {
  it("kelimesi olmayan segment'i prompt'a koymaz", () => {
    const prompt = buildGlossPrompt(collectSegmentWords(segments));
    expect(prompt).toContain("1. I didn't go, I went home.");
    expect(prompt).not.toContain("42!");
  });
  it("eski Türkçe anlamı yalnız aynı segment ve kelime için bağlam ipucu olarak verir", () => {
    const prompt = buildGlossPrompt(collectSegmentWords(segments), [
      { segmentId: segments[0]!.id, word: "went", gloss: "gitti" },
      { segmentId: segments[1]!.id, word: "went", gloss: "yanlış video" },
    ]);
    expect(prompt).toContain('old Turkish glosses (sense hints only): "went": "gitti"');
    expect(prompt).not.toContain("yanlış video");
  });
});

describe("parseGlossOutput", () => {
  const segmentWords = collectSegmentWords(segments);

  it("sadece istenen (segment, kelime) çiftlerini kabul eder; uydurma kelime ve boş anlamı atar", () => {
    const result = parseGlossOutput(
      { segments: [{ ordinal: 1, glosses: [{ word: "Went", lemma: "go", gloss: " gitmek " }, { word: "invented", lemma: "invent", gloss: "uydurma" }, { word: "go", lemma: "go", gloss: "  " }] }, { ordinal: 99, glosses: [{ word: "go", lemma: "go", gloss: "x" }] }] },
      segmentWords,
    );
    expect(result.glosses).toEqual([{ segmentId: segments[0]!.id, word: "went", lemma: "go", gloss: "gitmek" }]);
    expect(result.missingCount).toBe(4);
  });

  it("şekil bozuksa WordGlossError fırlatır", () => {
    expect(() => parseGlossOutput({ nope: true }, segmentWords)).toThrow(WordGlossError);
  });

  it("çoklu anlamları ve yardımcı fiil çekimlerini atar; yalnız ses uyumlu ekleri korur", () => {
    const input = collectSegmentWords([{ id: segments[0]!.id, ordinal: 1, text: "I took a flight from here to there; it was and is. I had it, she has it in the room." }]);
    const result = parseGlossOutput({ segments: [{ ordinal: 1, glosses: [
      { word: "took", lemma: "take", gloss: "yapmak, binmek" },
      { word: "flight", lemma: "flight", gloss: "uçuş/seyahat" },
      { word: "is", lemma: "be", gloss: "-dir" },
      { word: "had", lemma: "have", gloss: "-di" },
      { word: "has", lemma: "have", gloss: "-miş" },
      { word: "was", lemma: "be", gloss: "olmak" },
      { word: "from", lemma: "from", gloss: "-den/-dan" },
      { word: "to", lemma: "to", gloss: "-e/-mek için" },
      { word: "in", lemma: "in", gloss: "-de/-di" },
    ] }] }, input);
    expect(result.glosses.map(({ word, gloss }) => ({ word, gloss }))).toEqual([
      { word: "was", gloss: "olmak" }, { word: "from", gloss: "-den/-dan" },
    ]);
    expect(result.missingCount).toBe(input[0]!.words.length - 2);
  });

  it("yalnız doğrulanmış karşılaştırma, modal ve yardımcı fiil açıklamalarını kabul eder", () => {
    const input = collectSegmentWords([
      { id: segments[0]!.id, ordinal: 1, text: "She has done more than I can do." },
      { id: segments[1]!.id, ordinal: 2, text: "Do they know?" },
    ]);
    const result = parseGlossOutput({ segments: [{ ordinal: 1, glosses: [
      { word: "has", lemma: "have", gloss: "yardımcı fiil" },
      { word: "than", lemma: "than", gloss: "-den" },
      { word: "can", lemma: "can", gloss: "-ebilmek" },
      { word: "do", lemma: "do", gloss: "yapmak" },
      { word: "done", lemma: "do", gloss: "-miş" },
    ] }, { ordinal: 2, glosses: [{ word: "do", lemma: "do", gloss: "yardımcı fiil" }] }] }, input);
    expect(result.glosses.map(({ word, gloss }) => ({ word, gloss }))).toEqual([
      { word: "has", gloss: "yardımcı fiil" }, { word: "than", gloss: "-den" },
      { word: "can", gloss: "-ebilmek" }, { word: "do", gloss: "yapmak" },
      { word: "do", gloss: "yardımcı fiil" },
    ]);
    expect(result.missingCount).toBe(input[0]!.words.length + input[1]!.words.length - 5);
  });
});

describe("generateGlossesForVideo", () => {
  function completed(outputText: string): Awaited<ReturnType<GoogleGenAI["interactions"]["create"]>> {
    return { id: "t", status: "completed", output_text: outputText } as unknown as Awaited<ReturnType<GoogleGenAI["interactions"]["create"]>>;
  }

  it("TEK Gemini çağrısı yapar ve doğrulanmış anlamları döner", async () => {
    const client = new GoogleGenAI({ apiKey: "test" });
    const create = jest
      .spyOn(client.interactions, "create")
      .mockResolvedValue(completed(JSON.stringify({ segments: [{ ordinal: 1, glosses: [{ word: "home", lemma: "home", gloss: "ev" }] }] })));

    const result = await generateGlossesForVideo(segments, { client });

    expect(create).toHaveBeenCalledTimes(1);
    const instruction = create.mock.calls[0]?.[0].system_instruction;
    expect(instruction).toContain('do not write "yapmak, binmek"');
    expect(instruction).toContain('gloss="olmak"');
    expect(instruction).toContain('never use conjugated Turkish fragments');
    expect(result.glosses).toEqual([{ segmentId: segments[0]!.id, word: "home", lemma: "home", gloss: "ev" }]);
  });

  it("hiç kelime yoksa Gemini'yi ÇAĞIRMAZ", async () => {
    const client = new GoogleGenAI({ apiKey: "test" });
    const create = jest.spyOn(client.interactions, "create");
    await generateGlossesForVideo([segments[1]!], { client });
    expect(create).not.toHaveBeenCalled();
  });

  it("Gemini hatasını WordGlossError'a çevirir", async () => {
    const client = new GoogleGenAI({ apiKey: "test" });
    jest.spyOn(client.interactions, "create").mockRejectedValue(new Error("429 quota"));
    await expect(generateGlossesForVideo(segments, { client })).rejects.toThrow(WordGlossError);
  });
});

it("yeniden üretim açık ve tek videoya sınırlı olmalı", () => {
  expect(parseArgs(["--video-id", "abc", "--regenerate"])).toEqual({ videoId: "abc", regenerate: true });
  expect(() => parseArgs(["--regenerate"])).toThrow(WordGlossError);
  expect(() => parseArgs(["--video-id"])).toThrow(WordGlossError);
  expect(() => parseArgs(["--video-id", "--regenerate"])).toThrow(WordGlossError);
});
it("eksik sözlük başlığını eski çekimli biçim gibi kabul etmez", () => {
  expect(() => parseGlossOutput({ segments: [{ ordinal: 1, glosses: [{ word: "went", gloss: "gitti" }] }] }, collectSegmentWords(segments))).toThrow(WordGlossError);
});
it("bağlama özgü eşsesliler farklı sözlük anlamlarını korur", () => {
  const input = collectSegmentWords([
    { id: segments[0]!.id, ordinal: 1, text: "I saw a bird." },
    { id: segments[1]!.id, ordinal: 2, text: "Use the saw." },
  ]);
  const result = parseGlossOutput({ segments: [
    { ordinal: 1, glosses: [{ word: "saw", lemma: "see", gloss: "görmek" }] },
    { ordinal: 2, glosses: [{ word: "saw", lemma: "saw", gloss: "testere" }] },
  ] }, input);
  expect(result.glosses.map(({ word, lemma, gloss }) => ({ word, lemma, gloss }))).toEqual([
    { word: "saw", lemma: "see", gloss: "görmek" }, { word: "saw", lemma: "saw", gloss: "testere" },
  ]);
});

it("çekimli fiilde kalıbı bütün başlıkla her parçaya bağlar; satır dışı kalıbı atar", () => {
  const input = collectSegmentWords([{ id: segments[0]!.id, ordinal: 1,
    text: "She gave up and took a flight." }]);
  const result = parseGlossOutput({ segments: [{ ordinal: 1, glosses: [
    { word: "gave", lemma: "give up", gloss: "vazgeçmek" },
    { word: "up", lemma: "give up", gloss: "vazgeçmek" },
    { word: "took", lemma: "take a flight", gloss: "uçağa binmek" },
    { word: "flight", lemma: "take a train", gloss: "trene binmek" },
  ] }] }, input);
  expect(result.glosses.map(({ word, lemma, gloss }) => ({ word, lemma, gloss }))).toEqual([
    { word: "gave", lemma: "give up", gloss: "vazgeçmek" },
    { word: "up", lemma: "give up", gloss: "vazgeçmek" },
    { word: "took", lemma: "take a flight", gloss: "uçağa binmek" },
  ]);
  expect(result.missingCount).toBe(input[0]!.words.length - 3);
  const invented = parseGlossOutput({ segments: [{ ordinal: 1, glosses: [
    { word: "up", lemma: "walk up", gloss: "yukarı yürümek" },
  ] }] }, input);
  expect(invented.glosses).toEqual([]);
});

it("araya nesne giren kalıpta çekimli başı ve edatı birlikte doğrular", () => {
  const input = collectSegmentWords([{ id: segments[0]!.id, ordinal: 1,
    text: "She gave it up." }]);
  const result = parseGlossOutput({ segments: [{ ordinal: 1, glosses: [
    { word: "gave", lemma: "give up", gloss: "vazgeçmek" },
    { word: "up", lemma: "give up", gloss: "vazgeçmek" },
    { word: "it", lemma: "give up", gloss: "vazgeçmek" },
  ] }] }, input);
  expect(result.glosses.map(({ word }) => word)).toEqual(["gave", "up"]);
});

it("tek sözcükte yanlış kalıp parçasını atar, doğrulanmış düzensiz biçimleri kabul eder", () => {
  const input = collectSegmentWords([{ id: segments[0]!.id, ordinal: 1,
    text: "The children went up while she woke up." }]);
  const result = parseGlossOutput({ segments: [{ ordinal: 1, glosses: [
    { word: "children", lemma: "child", gloss: "çocuk" },
    { word: "went", lemma: "go", gloss: "gitmek" },
    { word: "woke", lemma: "wake up", gloss: "uyanmak" },
    { word: "up", lemma: "give", gloss: "vazgeçmek" },
  ] }] }, input);
  expect(result.glosses.map(({ word, lemma }) => ({ word, lemma }))).toEqual([
    { word: "children", lemma: "child" }, { word: "went", lemma: "go" },
    { word: "woke", lemma: "wake up" },
  ]);
  expect(result.missingWords).toContain("1:up");
});

it("yaygın düzensiz fiilleri, modalı ve have kısaltmasını çözer", () => {
  const input = collectSegmentWords([{ id: segments[0]!.id, ordinal: 1,
    text: "She's driven, sang, flew, and could go." }]);
  const result = parseGlossOutput({ segments: [{ ordinal: 1, glosses: [
    { word: "she's", lemma: "have", gloss: "yardımcı fiil" },
    { word: "driven", lemma: "drive", gloss: "sürmek" },
    { word: "sang", lemma: "sing", gloss: "şarkı söylemek" },
    { word: "flew", lemma: "fly", gloss: "uçmak" },
    { word: "could", lemma: "can", gloss: "yapabilmek" },
  ] }] }, input);
  expect(result.glosses.map(({ word, lemma }) => ({ word, lemma }))).toEqual([
    { word: "she's", lemma: "have" }, { word: "driven", lemma: "drive" },
    { word: "sang", lemma: "sing" }, { word: "flew", lemma: "fly" },
    { word: "could", lemma: "can" },
  ]);
});

it("virgülle ayrılan iki sözcüğü tek phrasal verb saymaz", () => {
  const input = collectSegmentWords([{ id: segments[0]!.id, ordinal: 1,
    text: "She gave, up." }]);
  const result = parseGlossOutput({ segments: [{ ordinal: 1, glosses: [
    { word: "gave", lemma: "give up", gloss: "vazgeçmek" },
    { word: "up", lemma: "give up", gloss: "vazgeçmek" },
  ] }] }, input);
  expect(result.glosses).toEqual([]);
  expect(result.missingWords).toEqual(["1:she", "1:gave", "1:up"]);
});

it("başka fiilin edatını uzak başa bağlamaz; tek nesne zamirini kabul eder", () => {
  const far = collectSegmentWords([{ id: segments[0]!.id, ordinal: 1,
    text: "She gave her lunch then ran up." }]);
  const farResult = parseGlossOutput({ segments: [{ ordinal: 1, glosses: [
    { word: "gave", lemma: "give up", gloss: "vazgeçmek" },
    { word: "up", lemma: "give up", gloss: "vazgeçmek" },
  ] }] }, far);
  expect(farResult.glosses).toEqual([]);

  const separable = collectSegmentWords([{ id: segments[0]!.id, ordinal: 1,
    text: "She gave it up." }]);
  const nearResult = parseGlossOutput({ segments: [{ ordinal: 1, glosses: [
    { word: "gave", lemma: "give up", gloss: "vazgeçmek" },
    { word: "up", lemma: "give up", gloss: "vazgeçmek" },
  ] }] }, separable);
  expect(nearResult.glosses.map(({ word }) => word)).toEqual(["gave", "up"]);
});

it("iki sözcüklü nesnede kalıbı yalnız iki uç aynı anlamı doğrularsa kabul eder", () => {
  const input = collectSegmentWords([{ id: segments[0]!.id, ordinal: 1,
    text: "She gave the job up." }]);
  const both = parseGlossOutput({ segments: [{ ordinal: 1, glosses: [
    { word: "gave", lemma: "give up", gloss: "vazgeçmek" },
    { word: "up", lemma: "give up", gloss: "vazgeçmek" },
  ] }] }, input);
  expect(both.glosses.map(({ word }) => word)).toEqual(["gave", "up"]);
  const one = parseGlossOutput({ segments: [{ ordinal: 1, glosses: [
    { word: "gave", lemma: "give up", gloss: "vazgeçmek" },
  ] }] }, input);
  expect(one.glosses).toEqual([]);
  expect(() => parseGlossOutput({ segments: [{ ordinal: 1, glosses: [
    { word: "gave", lemma: "give up", gloss: "vazgeçmek" },
    { word: "up", lemma: "give up", gloss: "vazgeçmek" },
    { word: "up", lemma: "up", gloss: "yukarı" },
  ] }] }, input)).toThrow("Çelişkili model anlamı");
});

describe("bilinen sözlük hataları", () => {
  it("gözden geçirmede görülen hata sınıflarını açık kodla reddeder", () => {
    expect(knownGlossError("was", "be", "-di")).toBe("inflection-fragment");
    expect(knownGlossError("would", "would", "-ecekli kip")).toBe("grammar-description");
    expect(knownGlossError("had", "have", "olmak")).toBe("auxiliary-have-as-olmak");
    expect(knownGlossError("didn't", "do", "yapmamak")).toBe("negated-infinitive");
    expect(knownGlossError("you", "you", "seni")).toBe("case-inflected-pronoun");
    expect(knownGlossError("skipping", "skip", "atlama")).toBe("verbal-noun-for-verb");
    expect(knownGlossError("anyway", "anyway", "nasıl olsa")).toBe("known-wrong-sense");
  });

  it("doğru sözlük biçimlerini ve olumsuz lemmayı reddetmez", () => {
    expect(knownGlossError("went", "go", "gitmek")).toBeUndefined();
    expect(knownGlossError("children", "child", "çocuk")).toBeUndefined();
    expect(knownGlossError("gave", "give up", "vazgeçmek")).toBeUndefined();
    expect(knownGlossError("skipping", "skip", "atlamak")).toBeUndefined();
    expect(knownGlossError("living", "living", "geçim")).toBeUndefined();
    expect(knownGlossError("has", "have", "yardımcı fiil")).toBeUndefined();
    expect(knownGlossError("anyway", "anyway", "yine de")).toBeUndefined();
    expect(knownGlossError("never", "never not", "hiç olmamak")).toBeUndefined();
  });

  it("yalnız sondaki parantezli notu atar, anlamı korur", () => {
    expect(repairGloss("kütüphane (yazılım)")).toBe("kütüphane");
    expect(repairGloss("-in (tamlayan)")).toBe("-in");
    expect(repairGloss("(not)")).toBe("(not)");
    expect(repairGloss("gitmek")).toBe("gitmek");
  });

  it("parseGlossOutput parantezi onarır, çekim parçası ve hatalı anlamı eler", () => {
    const input = collectSegmentWords([{ id: segments[0]!.id, ordinal: 1, text: "I was skipping the library anyway." }]);
    const result = parseGlossOutput({ segments: [{ ordinal: 1, glosses: [
      { word: "library", lemma: "library", gloss: "kütüphane (yazılım)" },
      { word: "was", lemma: "be", gloss: "-di" },
      { word: "skipping", lemma: "skip", gloss: "atlama" },
      { word: "anyway", lemma: "anyway", gloss: "nasıl olsa" },
      { word: "the", lemma: "the", gloss: "belirli tanımlık" },
    ] }] }, input);
    expect(result.glosses.map(({ word, gloss }) => ({ word, gloss }))).toEqual([
      { word: "library", gloss: "kütüphane" }, { word: "the", gloss: "belirli tanımlık" },
    ]);
    expect(result.missingWords).toEqual(expect.arrayContaining(["1:was", "1:skipping", "1:anyway"]));
  });
});

describe("generateGlossesForSegmentWords", () => {
  it("yalnız istenen kelime kümesini ister; kümenin dışındaki cevabı kabul etmez", async () => {
    const client = new GoogleGenAI({ apiKey: "test" });
    const create = jest.spyOn(client.interactions, "create").mockResolvedValue({
      id: "t", status: "completed",
      output_text: JSON.stringify({ segments: [{ ordinal: 1, glosses: [
        { word: "went", lemma: "go", gloss: "gitmek" }, { word: "home", lemma: "home", gloss: "ev" }] }] }),
    } as unknown as Awaited<ReturnType<GoogleGenAI["interactions"]["create"]>>);
    const only: SegmentWords[] = [{ ...segments[0]!, words: ["went"] }];

    const result = await generateGlossesForSegmentWords(only, { client });

    expect(create).toHaveBeenCalledTimes(1);
    expect(String(create.mock.calls[0]?.[0].input)).toMatch(/^ {3}words: went$/m);
    expect(result.glosses).toEqual([{ segmentId: segments[0]!.id, word: "went", lemma: "go", gloss: "gitmek" }]);
    expect(result.missingCount).toBe(0);
  });

  it("istenen kelime yoksa Gemini'yi çağırmaz", async () => {
    const client = new GoogleGenAI({ apiKey: "test" });
    const create = jest.spyOn(client.interactions, "create");
    await generateGlossesForSegmentWords([{ ...segments[0]!, words: [] }], { client });
    expect(create).not.toHaveBeenCalled();
  });
});

describe("gözden geçirme düzeltmeleri", () => {
  it("prototip adlı kelime (constructor, toString) doğrulayıcıyı çökertmez", () => {
    expect(knownGlossError("constructor", "constructor", "yapıcı")).toBeUndefined();
    expect(knownGlossError("tostring", "toString", "metin")).toBeUndefined();
    const input = collectSegmentWords([{ id: segments[0]!.id, ordinal: 1, text: "The constructor was built." }]);
    const result = parseGlossOutput({ segments: [{ ordinal: 1, glosses: [
      { word: "constructor", lemma: "constructor", gloss: "yapıcı" },
      { word: "built", lemma: "constructor", gloss: "yapıcı" },
    ] }] }, input);
    expect(result.glosses.map((g) => g.word)).toEqual(["constructor"]);
  });

  it("büyük harf ve Türkçe İ farkı kuralları atlatmaz", () => {
    expect(knownGlossError("you", "you", "Seni")).toBe("case-inflected-pronoun");
    expect(knownGlossError("was", "be", "-DİR")).toBe("inflection-fragment");
    expect(knownGlossError("would", "would", "-ecekli Kip")).toBe("grammar-description");
  });

  it("sözlük biçimi doğal olarak -memek/-mamak ile biten fiilleri reddetmez", () => {
    expect(knownGlossError("dislike", "dislike", "sevmemek")).toBeUndefined();
    expect(knownGlossError("failed", "fail", "başaramamak")).toBeUndefined();
    expect(knownGlossError("didn't", "do", "yapmamak")).toBe("negated-infinitive");
  });

  it("aynı kelimeye gelen iki yanıt onarılmış anlamda eşitse çelişki sayılmaz", () => {
    const input = collectSegmentWords([{ id: segments[0]!.id, ordinal: 1, text: "A library." }]);
    const result = parseGlossOutput({ segments: [{ ordinal: 1, glosses: [
      { word: "library", lemma: "library", gloss: "kütüphane (yazılım)" },
      { word: "library", lemma: "library", gloss: "kütüphane (kod)" },
    ] }] }, input);
    expect(result.glosses.map((g) => g.gloss)).toEqual(["kütüphane"]);
  });
});
