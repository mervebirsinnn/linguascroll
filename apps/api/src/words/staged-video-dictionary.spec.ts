import * as fs from "node:fs";
import { applyReviewedVideos, stageAllVideos, stageVideo } from "./staged-video-dictionary";
import * as glossGenerator from "./generate-word-glosses";
import { sourceHash } from "./staged-video-dictionary-model";

jest.mock("node:fs", () => ({ ...jest.requireActual("node:fs"), writeFileSync: jest.fn() }));

describe("staged video dictionary", () => {
  const retrySource = { videoId: "00000000-0000-4000-8000-000000000001", language: "en",
    segments: [{ id: "00000000-0000-4000-8000-000000000021", ordinal: 1, text: "Go." }], before: [] };

  it("geçici 503 sonrasında sınırlı gecikmeyle yeniden dener", async () => {
    const generator = jest.spyOn(glossGenerator, "generateGlossesForVideo")
      .mockRejectedValueOnce(new glossGenerator.WordGlossError("Gemini API çağrısı başarısız oldu: 503 high demand"))
      .mockResolvedValueOnce({ glosses: [{ segmentId: retrySource.segments[0]!.id, word: "go", lemma: "go", gloss: "gitmek" }], missingCount: 0 });
    const sleep = jest.fn(async (_ms: number) => {});
    try {
      const result = await stageVideo(retrySource, { sleep });
      expect(result.status).toBe("complete");
      expect(generator).toHaveBeenCalledTimes(2);
      expect(sleep).toHaveBeenCalledWith(1500);
    } finally { generator.mockRestore(); }
  });

  it("tekrarlanan 429 hatasını üç bekleme sonrası başarısız artifact yapar", async () => {
    const generator = jest.spyOn(glossGenerator, "generateGlossesForVideo")
      .mockRejectedValue(new glossGenerator.WordGlossError("Gemini API çağrısı başarısız oldu: 429"));
    const sleep = jest.fn(async (_ms: number) => {});
    try {
      const result = await stageVideo(retrySource, { sleep });
      expect(result.status).toBe("failed");
      expect(generator).toHaveBeenCalledTimes(4);
      expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([1500, 4000, 9000]);
    } finally { generator.mockRestore(); }
  });

  it("anlamsal ve şema hatasını yeniden denemez", async () => {
    const generator = jest.spyOn(glossGenerator, "generateGlossesForVideo")
      .mockRejectedValue(new glossGenerator.WordGlossError("Çelişkili model anlamı: 1:go"));
    const sleep = jest.fn(async (_ms: number) => {});
    try {
      const result = await stageVideo(retrySource, { sleep });
      expect(result.status).toBe("failed");
      expect(generator).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    } finally { generator.mockRestore(); }
  });

  it("yeniden üretimde eski anlamı bağlam ipucu olarak iletir", async () => {
    const segmentId = "00000000-0000-4000-8000-000000000011";
    const before = [{ segmentId, word: "went", lemma: null, gloss: "gitti" }];
    const generator = jest.spyOn(glossGenerator, "generateGlossesForVideo").mockResolvedValue({
      glosses: [{ segmentId, word: "i", lemma: "i", gloss: "ben" },
        { segmentId, word: "went", lemma: "go", gloss: "gitmek" }], missingCount: 0,
    });
    try {
      const result = await stageVideo({ videoId: "00000000-0000-4000-8000-000000000001", language: "en",
        segments: [{ id: segmentId, ordinal: 1, text: "I went." }], before });
      expect(generator).toHaveBeenCalledWith([{ id: segmentId, ordinal: 1, text: "I went." }], { priorGlosses: before });
      expect(result.status).toBe("complete");
    } finally { generator.mockRestore(); }
  });
  it("doğrulanamayan sözlük biçimini inceleme listesiyle başarısız artifact yapar", async () => {
    const segmentId = "00000000-0000-4000-8000-000000000012";
    const generator = jest.spyOn(glossGenerator, "generateGlossesForVideo").mockResolvedValue({
      glosses: [], missingCount: 1, missingWords: ["1:up"],
    });
    try {
      const result = await stageVideo({ videoId: "00000000-0000-4000-8000-000000000001", language: "en",
        segments: [{ id: segmentId, ordinal: 1, text: "She gave up." }], before: [] });
      expect(result.status).toBe("failed");
      if (result.status === "failed") expect(result.error).toContain("1:up");
    } finally { generator.mockRestore(); }
  });
  it("boş transkripti eksiksiz artifact olarak üretir", async () => {
    const result = await stageVideo({
      videoId: "00000000-0000-4000-8000-000000000001", language: "en", segments: [], before: [],
    });
    expect(result.status).toBe("complete");
    expect(result.requestedCount).toBe(0);
  });

  it("desteklenmeyen dili uygulanamaz hata artifact'i olarak tutar", async () => {
    const result = await stageVideo({
      videoId: "00000000-0000-4000-8000-000000000001", language: "tr", segments: [], before: [],
    });
    expect(result.status).toBe("failed");
  });

  it("bağlantıyı üretimden önce bırakır ve her video sonrası geri alınabilir ara çıktı verir", async () => {
    const ids = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
    const events: string[] = [];
    let current = "";
    const client = { query: jest.fn(async (sql: string, params?: string[]) => {
      if (sql.includes("SELECT learning_language")) return { rows: [{ language: "en" }] };
      if (sql.includes("FROM video_transcript_segments")) return { rows: [] };
      if (sql.includes("SELECT g.segment_id")) return { rows: [] };
      throw new Error(`Beklenmeyen sorgu: ${sql} ${params?.join()}`);
    }), release: jest.fn(() => { events.push(`release:${current}`); }) };
    const pool = { query: jest.fn(async () => ({ rows: ids.map(id => ({ id })) })),
      connect: jest.fn(async () => { current = ids[events.filter(event => event.startsWith("release:")).length]!; return client; }) };
    const progress: number[] = [];
    const run = await Reflect.apply(stageAllVideos, undefined, [pool, undefined,
      (partial: { videos: unknown[] }) => { progress.push(partial.videos.length); events.push(`checkpoint:${partial.videos.length}`); },
      async (source: { videoId: string }) => { events.push(`generate:${source.videoId}`); return {
        schemaVersion: 1, videoId: source.videoId, language: "en", segments: [], before: [],
        sourceHash: sourceHash({ videoId: source.videoId, language: "en", segments: [], before: [] }),
        requestedCount: 0, status: "complete", after: [],
      }; }]);
    expect(run.videos).toHaveLength(2);
    expect(progress).toEqual([1, 2]);
    expect(events).toEqual([`release:${ids[0]}`, `generate:${ids[0]}`, "checkpoint:1",
      `release:${ids[1]}`, `generate:${ids[1]}`, "checkpoint:2"]);
  });

  it("yedek dosyasını kaynak guard'larından sonra kilitli işlem içinde yazar", async () => {
    const source = { videoId: "00000000-0000-4000-8000-000000000001", language: "en", segments: [], before: [] };
    const run = { schemaVersion: 1, createdAt: new Date().toISOString(), videos: [{
      schemaVersion: 1, ...source, sourceHash: sourceHash(source), requestedCount: 0, status: "complete", after: [],
    }] };
    const calls: string[] = [];
    const client = { query: jest.fn(async (sql: string) => {
      calls.push(sql);
      if (sql.includes("SELECT id FROM videos")) return { rows: [{ id: source.videoId }] };
      if (sql.includes("SELECT learning_language")) return { rows: [{ language: "en" }] };
      return { rows: [] };
    }) };
    const backup = jest.mocked(fs.writeFileSync).mockImplementation(() => { calls.push("BACKUP"); });
    await Reflect.apply(applyReviewedVideos, undefined, [client, run, "backup.json"]);
    expect(calls.indexOf("BACKUP")).toBeGreaterThan(calls.findIndex(sql => sql.includes("SELECT g.segment_id")));
    expect(calls.indexOf("BACKUP")).toBeLessThan(calls.indexOf("COMMIT"));
    expect(backup).toHaveBeenCalledTimes(1);
  });
});
