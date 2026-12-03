import * as fs from "node:fs";
import { applyReviewedVideos, stageVideo } from "./staged-video-dictionary";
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
