import "dotenv/config";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { Pool, type PoolClient } from "pg";
import { z } from "zod";
import { generateGlossesForVideo, WordGlossError } from "./generate-word-glosses";
import { applyDisposition, digest, readReviewedRun, requestedKeys, sourceHash, validateCompleteVideo, validateRun,
  type DictionaryRun, type DictionarySource, type VideoDictionaryArtifact } from "./staged-video-dictionary-model";

const idRow = z.object({ id: z.string().uuid() });
const sourceRow = z.object({ language: z.string() });
const segmentRow = z.object({ id: z.string().uuid(), ordinal: z.number().int(), text: z.string() });
const glossRow = z.object({ segmentId: z.string().uuid(), word: z.string(), lemma: z.string().nullable(), gloss: z.string() });

export async function readVideoSource(client: PoolClient, videoId: string): Promise<DictionarySource> {
  const video = await client.query("SELECT learning_language AS language FROM videos WHERE id = $1", [videoId]);
  if (video.rows.length !== 1) throw new Error(`Video bulunamadı: ${videoId}`);
  const segments = await client.query("SELECT id, ordinal, text FROM video_transcript_segments WHERE video_id = $1 ORDER BY ordinal, id", [videoId]);
  const before = await client.query(`SELECT g.segment_id AS "segmentId", g.word, g.lemma, g.gloss FROM segment_word_glosses g
    JOIN video_transcript_segments s ON s.id = g.segment_id WHERE s.video_id = $1 ORDER BY g.segment_id, g.word`, [videoId]);
  return { videoId, language: sourceRow.parse(video.rows[0]).language,
    segments: z.array(segmentRow).parse(segments.rows), before: z.array(glossRow).parse(before.rows) };
}

const RETRY_DELAYS_MS = [1500, 4000, 9000] as const;

function transientGeminiFailure(error: unknown): boolean {
  return error instanceof WordGlossError && error.message.startsWith("Gemini API çağrısı başarısız oldu:") &&
    /\b(?:429|502|503|504)\b|high demand|fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|network error/iu.test(error.message);
}

/** Yalnız geçici servis/ağ hatasını birkaç kez deneriz; anlamsal ve kapsam
 * hatasını tekrarlamak aynı yanlış çıktıyı üretir ve maliyeti artırır. */
async function generateWithTransientRetry(source: DictionarySource, sleep: (ms: number) => Promise<void>) {
  for (let attempt = 0; ; attempt++) {
    try { return await generateGlossesForVideo(source.segments, { priorGlosses: source.before }); }
    catch (error) {
      if (!transientGeminiFailure(error) || attempt >= RETRY_DELAYS_MS.length) throw error;
      await sleep(RETRY_DELAYS_MS[attempt]!);
    }
  }
}

export async function stageVideo(source: DictionarySource,
  options: { sleep?: (ms: number) => Promise<void> } = {}): Promise<VideoDictionaryArtifact> {
  const base = { schemaVersion: 1 as const, ...source, sourceHash: sourceHash(source), requestedCount: requestedKeys(source).size };
  try {
    if (source.language !== "en") throw new Error("English dışı video");
    const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const generated = await generateWithTransientRetry(source, sleep);
    if (generated.missingCount > 0) throw new Error(`İncelenecek eksik sözlük biçimleri: ${generated.missingWords?.join(", ") ?? generated.missingCount}`);
    return validateCompleteVideo({ ...base, status: "complete", after: generated.glosses });
  } catch (error) {
    return { ...base, status: "failed", generatedCount: 0, missingCount: base.requestedCount,
      error: error instanceof Error ? error.message : String(error) };
  }
}

export async function stageAllVideos(pool: Pool, previous?: DictionaryRun,
  onProgress?: (run: DictionaryRun) => void, generate = stageVideo): Promise<DictionaryRun> {
  const ids = await pool.query("SELECT id FROM videos ORDER BY id");
  const cached = new Map(previous?.videos.map(video => [video.videoId, video]));
  const videos: VideoDictionaryArtifact[] = [];
  const createdAt = new Date().toISOString();
  for (const raw of ids.rows) {
    const id = idRow.parse(raw).id;
    // Gemini çağrısı dakikalar sürebilir. Neon bağlantısını çağrı boyunca elde tutmak
    // idle timeout ile kopma ve tüm koşunun kaybı demekti; her kaynak okuması kısa sürer.
    const client = await pool.connect();
    let source: DictionarySource;
    try { source = await readVideoSource(client, id); } finally { client.release(); }
    const prior = cached.get(id);
    videos.push(prior?.status === "complete" && prior.sourceHash === sourceHash(source) ? validateCompleteVideo(prior) : await generate(source));
    onProgress?.({ schemaVersion: 1, createdAt, videos: [...videos] });
  }
  return { schemaVersion: 1, createdAt, videos };
}

/** Bütün video kapsamı ve kaynak guard'ları aynı transaction içinde doğrulanır. */
export async function applyReviewedVideos(client: PoolClient, run: DictionaryRun, backup?: string): Promise<{ videos: number; rows: number }> {
  await client.query("BEGIN");
  try {
    // Kaynak guard'ları ve son yazma arasında yeni video, segment veya gloss eklenemez.
    // SHARE ROW EXCLUSIVE, kendi DELETE/INSERT işlemlerine izin verir; rakip yazıcıları bekletir.
    await client.query("LOCK TABLE videos, video_transcript_segments, segment_word_glosses IN SHARE ROW EXCLUSIVE MODE");
    const ids = (await client.query("SELECT id FROM videos ORDER BY id FOR SHARE")).rows.map(row => idRow.parse(row).id);
    if (ids.length !== run.videos.length || ids.some((id, i) => id !== run.videos[i]?.videoId)) throw new Error("Video kapsamı değişti");
    // Yedek, doğrulanan kaynakla aynı kilitli görünümden alınır; işlem başlamadan alınan
    // snapshot araya giren yazmaları kaçırabilir ve geri dönüşte yanlış veriyi kurar.
    const snapshots: DictionarySource[] = [];
    const dispositions: ("apply" | "unchanged")[] = [];
    for (const artifact of run.videos) {
      if (artifact.status !== "complete") throw new Error("Eksik video artifact'i");
      const current = await readVideoSource(client, artifact.videoId);
      snapshots.push(current);
      dispositions.push(applyDisposition(artifact, current));
    }
    if (backup) writeFileSync(backup, JSON.stringify({ createdAt: new Date().toISOString(), before: snapshots }, null, 2) + "\n", { flag: "wx" });
    let videos = 0; let rows = 0;
    for (const [index, artifact] of run.videos.entries()) {
      if (artifact.status !== "complete") throw new Error("Eksik video artifact'i");
      if (dispositions[index] === "unchanged") continue;
      await client.query(`DELETE FROM segment_word_glosses g USING video_transcript_segments s
        WHERE g.segment_id = s.id AND s.video_id = $1`, [artifact.videoId]);
      for (const row of artifact.after) {
        await client.query(`INSERT INTO segment_word_glosses (segment_id, word, lemma, gloss) VALUES ($1,$2,$3,$4)
          ON CONFLICT (segment_id, word) DO UPDATE SET lemma = excluded.lemma, gloss = excluded.gloss`,
          [row.segmentId, row.word, row.lemma, row.gloss]);
        rows++;
      }
      videos++;
    }
    await client.query("COMMIT");
    return { videos, rows };
  } catch (error) { await client.query("ROLLBACK"); throw error; }
}

async function main(): Promise<void> {
  const [mode, ...args] = process.argv.slice(2);
  const flag = (name: string) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
  if (mode !== "generate" && mode !== "apply") throw new Error("Kullanım: generate --out file [--resume file] | apply --file file --reviewed-sha256 hash --backup file");
  const file = flag(mode === "generate" ? "--out" : "--file");
  if (!file) throw new Error("Dosya gerekli");
  const run = mode === "apply" ? readReviewedRun(readFileSync(file, "utf8"), flag("--reviewed-sha256") ?? "") : undefined;
  const backup = flag("--backup");
  if (mode === "apply" && !backup) throw new Error("--backup gerekli");
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL gerekli");
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, idleTimeoutMillis: 1_000 });
  // Boşta bekleyen bağlantı Neon tarafından kapanırsa Pool bu olayı dışarı verir.
  // Sonraki sorgu yeni bağlantı açar; yalnız sözlük üretimi etkilenmez.
  pool.on("error", (error) => console.warn(`Boştaki DB bağlantısı kapandı: ${error.message}`));
  try {
    if (mode === "generate") {
      const prior = flag("--resume");
      if (existsSync(file)) throw new Error("Çıktı dosyası zaten var");
      const checkpoint = `${file}.partial`;
      const previous = prior || existsSync(checkpoint) ? validateRun(JSON.parse(readFileSync(prior ?? checkpoint, "utf8"))) : undefined;
      const staged = await stageAllVideos(pool, previous, (progress) => {
        // Aynı dosyayı her video sonrası atomik değiştiririz; yarım JSON incelemeye açılmaz.
        writeFileSync(`${checkpoint}.tmp`, JSON.stringify(progress, null, 2) + "\n");
        renameSync(`${checkpoint}.tmp`, checkpoint);
      });
      writeFileSync(file, JSON.stringify(staged, null, 2) + "\n", { flag: "wx" });
      console.log(`Video: ${staged.videos.length}; başarısız: ${staged.videos.filter(v => v.status === "failed").length}; SHA256: ${digest(readFileSync(file, "utf8"))}. DB değiştirilmedi.`);
    } else if (run && backup) {
      const client = await pool.connect();
      try {
        console.log(JSON.stringify(await applyReviewedVideos(client, run, backup)));
      } finally { client.release(); }
    }
  } finally { await pool.end(); }
}
if (require.main === module) void main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : "İşlem başarısız"); process.exitCode = 1; });
