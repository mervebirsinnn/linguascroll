import * as fs from "node:fs";
import { applyReviewedVideos, stageAllVideos, stageVideo } from "./staged-video-dictionary";
import { sourceHash } from "./staged-video-dictionary-model";

jest.mock("node:fs", () => ({ ...jest.requireActual("node:fs"), writeFileSync: jest.fn() }));

describe("staged video dictionary", () => {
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
