import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runReview } from "./run-gloss-review";

const segmentId = "11111111-1111-4111-8111-111111111111";
const query = jest.fn(async (sql: string) => {
  if (sql.includes("SELECT s.id, s.text")) return { rows: [{ id: segmentId, text: "Hello" }] };
  if (sql.includes("SELECT g.segment_id")) return { rows: [] };
  return { rows: [] };
});
jest.mock("pg", () => ({ Pool: jest.fn().mockImplementation(() => ({ connect: async () => ({ query, release: jest.fn() }), end: async () => undefined })) }));

describe("runReview quota checkpoint", () => {
  const priorUrl = process.env.DATABASE_URL;
  let directory: string;
  beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "gloss-review-")); process.env.DATABASE_URL = "postgres://test/test"; query.mockClear(); });
  afterEach(() => { rmSync(directory, { recursive: true, force: true });
    if (priorUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = priorUrl; });

  it("reuses generated candidates after judge quota and exports only completed review", async () => {
    const checkpointPath = join(directory, "checkpoint.json");
    const verifiedOut = join(directory, "verified.json");
    const heldOut = join(directory, "held.json");
    const generate = jest.fn(async () => ({ glosses: [{ segmentId, word: "hello", lemma: "hello", gloss: "merhaba" }], missingCount: 0 }));
    const judge = jest.fn().mockRejectedValueOnce(new Error("429 quota per day")).mockResolvedValueOnce([{ status: "ok" }]);
    await runReview({ checkpointPath, maxSegments: 1, maxBatches: 1, verifiedOut, heldOut }, { generate, judge });
    expect(JSON.parse(readFileSync(checkpointPath, "utf8")).pending.candidates).toHaveLength(1);
    await expect(runReview({ checkpointPath, maxSegments: 2, maxBatches: 1 }, { generate, judge })).rejects.toThrow("batch boyutu");
    await runReview({ checkpointPath, maxSegments: 1, maxBatches: 1, verifiedOut, heldOut }, { generate, judge });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(verifiedOut, "utf8"))).toMatchObject([{ word: "hello", action: "insert" }]);
    expect(JSON.parse(readFileSync(heldOut, "utf8"))).toEqual([]);
  });

  it("keeps rejected generator words in held output without repeating the batch", async () => {
    const checkpointPath = join(directory, "checkpoint.json");
    const heldOut = join(directory, "held.json");
    const generate = jest.fn(async () => ({ glosses: [], missingCount: 1 }));
    const judge = jest.fn(async () => []);
    await runReview({ checkpointPath, maxSegments: 1, maxBatches: 1, heldOut }, { generate, judge });
    expect(JSON.parse(readFileSync(heldOut, "utf8"))).toMatchObject([{ word: "hello", state: "held" }]);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(judge).toHaveBeenCalledTimes(1);
  });

  it("resumes a partial output export without repeating completed work or overwriting a changed file", async () => {
    const checkpointPath = join(directory, "checkpoint.json");
    const verifiedOut = join(directory, "verified.json");
    const heldOut = join(directory, "held.json");
    const generate = jest.fn(async () => ({ glosses: [{ segmentId, word: "hello", lemma: "hello", gloss: "merhaba" }], missingCount: 0 }));
    const judge = jest.fn(async () => [{ status: "ok" as const }]);
    await runReview({ checkpointPath, maxSegments: 1, maxBatches: 1, verifiedOut }, { generate, judge });
    await runReview({ checkpointPath, maxSegments: 1, maxBatches: 1, verifiedOut, heldOut }, { generate, judge });
    expect(JSON.parse(readFileSync(heldOut, "utf8"))).toEqual([]);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(judge).toHaveBeenCalledTimes(1);
    writeFileSync(verifiedOut, "changed\n");
    await expect(runReview({ checkpointPath, maxSegments: 1, maxBatches: 1, verifiedOut, heldOut }, { generate, judge }))
      .rejects.toMatchObject({ code: "EEXIST" });
    expect(readFileSync(verifiedOut, "utf8")).toBe("changed\n");
  });
});
