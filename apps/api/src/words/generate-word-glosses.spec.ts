import { GoogleGenAI } from "@google/genai";
import {
  buildGlossPrompt,
  collectSegmentWords,
  generateGlossesForVideo,
  parseArgs,
  parseGlossOutput,
  WordGlossError,
  type GlossSegment,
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
      { word: "to", lemma: "to", gloss: "-e/-i" },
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
