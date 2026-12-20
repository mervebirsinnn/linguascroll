import "dotenv/config";
import type { GoogleGenAI } from "@google/genai";
import { findWordTokens, normalizeGlossWord } from "@linguascroll/shared-types";
import { asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { z } from "zod";
import { createDefaultClient, DEFAULT_MODEL } from "../content-enrichment/enrichment-llm-client";
import { videoTranscriptSegmentsTable } from "../videos/transcript-segments.schema";
import { videosTable } from "../videos/videos.schema";
import { SegmentWordGlossesRepository, type SegmentWordGlossInput } from "./segment-word-glosses-repository";

/**
 * Altyazı kelime anlamlarını OFFLINE üreten CLI (enrich-transcript.ts ile aynı
 * "Nest DI dışında, kendi Pool'unu açan bağımsız script" deseni). Runtime'da
 * (kullanıcı tıklarken) Gemini ÇAĞRILMAZ — kota ve gecikme riski yok.
 *
 * Kelime kümesini Gemini değil BİZ belirliyoruz (`findWordTokens`, mobile'ın
 * kullandığı AYNI tokenizer): Gemini sadece verilen kelimelere anlam yazıyor,
 * kendi kelime icat edemiyor — dönen her kelime istenen kümeyle doğrulanıyor.
 * Çağrı VİDEO başına bir tane (tüm segment'ler birlikte). Idempotent: anlamı
 * zaten üretilmiş videolar atlanır, yarım kalan bir koşu tekrar çalıştırılınca
 * kaldığı yerden devam eder.
 */

export class WordGlossError extends Error {}

export type GlossSegment = { id: string; ordinal: number; text: string };
export type SegmentWords = GlossSegment & { words: string[] };

export function parseArgs(argv: readonly string[]): { videoId: string | undefined; regenerate: boolean } {
  let videoId: string | undefined;
  let regenerate = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--video-id") {
      videoId = argv[++i];
      if (!videoId || videoId.startsWith("--")) throw new WordGlossError("--video-id değeri gerekli");
    } else if (argv[i] === "--regenerate") {
      regenerate = true;
    } else {
      throw new WordGlossError(`Bilinmeyen argüman: "${argv[i]}". Kullanım: [--video-id <uuid>] (verilmezse anlamı olmayan TÜM videolar işlenir).`);
    }
  }
  if (regenerate && !videoId) throw new WordGlossError("--regenerate yalnız --video-id ile kullanılabilir");
  return { videoId, regenerate };
}

export function collectSegmentWords(segments: readonly GlossSegment[]): SegmentWords[] {
  return segments.map((segment) => ({
    ...segment,
    words: [...new Set(findWordTokens(segment.text).map((token) => token.normalized))],
  }));
}

const glossOutputSchema = z.object({
  segments: z.array(
    z.object({
      ordinal: z.number().int(),
      glosses: z.array(z.object({ word: z.string(), lemma: z.string().trim().min(1).max(80), gloss: z.string() })),
    }),
  ),
});

const OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    segments: {
      type: "array",
      items: {
        type: "object",
        properties: {
          ordinal: { type: "integer" },
          glosses: {
            type: "array",
            items: {
              type: "object",
              properties: { word: { type: "string" }, lemma: { type: "string" }, gloss: { type: "string" } },
              required: ["word", "lemma", "gloss"],
              additionalProperties: false,
            },
          },
        },
        required: ["ordinal", "glosses"],
        additionalProperties: false,
      },
    },
  },
  required: ["segments"],
  additionalProperties: false,
};

const SYSTEM_PROMPT = `You are a bilingual English-Turkish dictionary for LinguaScroll, an English-learning short-video app whose learners are native Turkish speakers.

You will be given numbered English subtitle lines. Under each line is the exact list of words to define. For EVERY listed word of EVERY line, choose ONE short TURKISH dictionary meaning AS USED IN THAT SPECIFIC LINE (1-4 words). Rules:
- The gloss is the meaning in context, not the most common dictionary sense. "bank" in "river bank" is "kıyı", not "banka".
- Choose the single sense supported by the sentence. Do not list alternatives, comma-separated synonyms, or slash-separated meanings. In "I took a flight", word="took", lemma="take a flight", gloss="uçağa binmek"; do not write "yapmak, binmek".
- For EVERY listed word that belongs to a phrasal verb or fixed expression, use the SAME complete dictionary phrase as lemma and its contextual dictionary meaning as gloss. In "gave up" or "gave it up", BOTH "gave" and "up" have lemma="give up", gloss="vazgeçmek". Never pair a fragment headword with the meaning of the full phrase.
- Function words (the, a, to, is...) get a short, plain dictionary explanation as well (e.g. "the" -> "belirli tanımlık", "to" -> "yönelme edatı"). For auxiliary/copular forms of be (is, was, were), lemma="be" and gloss="olmak"; never use conjugated Turkish fragments such as "-dir", "idi", or "-di" as a dictionary gloss.
- Return lemma as the English dictionary headword, resolved from the full sentence; retain word EXACTLY as the supplied lookup key.
- Give the TURKISH dictionary form of the contextual meaning: verbs in infinitive (-mek/-mak), ordinary nouns singular. Do not translate the tense or person of the surface form. Example word="went", lemma="go", gloss="gitmek"; word="children", lemma="child", gloss="çocuk".
- Resolve ambiguity from context: "saw" may be see (görmek) or saw (testere); do not mechanically strip suffixes or translate a different sense.
- If an OLD TURKISH GLOSS is supplied, use it only to disambiguate the sense in this sentence. It may be inflected or inaccurate. Produce a new dictionary-form gloss; never copy an inflected old translation such as "gitti" for go.
- Preserve genuine fixed phrases and lexical forms. Function words and contractions need a meaningful contextual dictionary explanation, not invented stems.
- NEVER write an English definition or leave a word out. Return the word EXACTLY as listed (same lowercase spelling).
- Write the gloss as plain words only: no parentheses, notes or grammar labels (never "kip", "ek", "(yazılım)").
- Pronouns use the nominative dictionary form (you -> "sen", not "seni"). Auxiliary "have"/"do" is "yardımcı fiil"; never "olmak" for have. Negative contractions (didn't, isn't) keep the positive dictionary verb of their lemma; do not write a negated infinitive such as "yapmamak".
- A "-ing" word that belongs to a verb gets the verb's infinitive (skipping -> "atlamak"), not a verbal noun ("atlama").
- Pick the sense of the whole sentence: "followed my dreams" is "hayal", not "rüya"; "anyway" is "yine de".
- Natural Turkish only, no word-for-word calques.`;

export type PriorGloss = { segmentId: string; word: string; gloss: string };

export function buildGlossPrompt(segments: readonly SegmentWords[], priorGlosses: readonly PriorGloss[] = []): string {
  const old = new Map(priorGlosses.map((row) => [`${row.segmentId}\u0000${row.word}`, row.gloss]));
  return segments
    .filter((segment) => segment.words.length > 0)
    .map((segment) => `${segment.ordinal}. ${segment.text}\n   words: ${segment.words.join(", ")}` +
      (segment.words.some((word) => old.has(`${segment.id}\u0000${word}`))
        ? `\n   old Turkish glosses (sense hints only): ${segment.words.filter((word) => old.has(`${segment.id}\u0000${word}`))
          .map((word) => `${JSON.stringify(word)}: ${JSON.stringify(old.get(`${segment.id}\u0000${word}`))}`).join(", ")}` : ""))
    .join("\n\n");
}

export type ParsedGlosses = { glosses: SegmentWordGlossInput[]; missingCount: number; missingWords?: string[] };

const GRAMMATICAL_SUFFIX_WORDS = new Set(["to", "from", "by", "in", "on", "at", "of", "for", "with", "as"]);
const AUXILIARY_VERB_LEMMAS = new Set(["be", "have", "do"]);
const TWO_WAY_HARMONY = new Set(["a", "e"]);
const FOUR_WAY_HARMONY = new Set(["ı", "i", "u", "ü"]);
const SEPARABLE_OBJECT_PRONOUNS = new Set(["it", "him", "her", "them", "me", "us", "you"]);
const OBJECT_DETERMINERS = new Set(["the", "a", "an", "this", "that", "my", "your", "his", "her", "its", "our", "their"]);
const IRREGULAR_PHRASE_HEADS: Readonly<Record<string, readonly string[]>> = {
  be: ["am", "is", "are", "was", "were", "been", "being", "i'm", "you're", "he's", "she's", "it's", "we're", "they're", "isn't", "aren't", "wasn't", "weren't"],
  break: ["broke", "broken"], bring: ["brought"], buy: ["bought"],
  come: ["came"], do: ["does", "did", "done", "don't", "doesn't", "didn't"], eat: ["ate", "eaten"],
  fall: ["fell", "fallen"], feel: ["felt"], find: ["found"],
  get: ["got", "gotten"], give: ["gave", "given"], go: ["went", "gone"],
  have: ["has", "had", "haven't", "hasn't", "hadn't", "i've", "you've", "he's", "she's", "it's", "we've", "they've"], hear: ["heard"], hold: ["held"], keep: ["kept"],
  know: ["knew", "known"], leave: ["left"], make: ["made"],
  meet: ["met"], pay: ["paid"], put: ["put"], read: ["read"],
  run: ["ran"], say: ["said"], see: ["saw", "seen"],
  send: ["sent"], sit: ["sat"], speak: ["spoke", "spoken"],
  stand: ["stood"], take: ["took", "taken"], tell: ["told"],
  think: ["thought"], throw: ["threw", "thrown"], wake: ["woke", "woken"], write: ["wrote", "written"],
  child: ["children"], foot: ["feet"], goose: ["geese"], man: ["men"],
  mouse: ["mice"], ox: ["oxen"], person: ["people"], tooth: ["teeth"], woman: ["women"],
  arise: ["arose", "arisen"], become: ["became"], begin: ["began", "begun"],
  bend: ["bent"], bet: ["bet"], bite: ["bit", "bitten"], bleed: ["bled"],
  blow: ["blew", "blown"], build: ["built"], burn: ["burnt"], catch: ["caught"],
  choose: ["chose", "chosen"], cling: ["clung"], cost: ["cost"],
  creep: ["crept"], cut: ["cut"], deal: ["dealt"], dig: ["dug"],
  draw: ["drew", "drawn"], dream: ["dreamt"], drink: ["drank", "drunk"],
  drive: ["drove", "driven"], feed: ["fed"], fight: ["fought"],
  flee: ["fled"], fling: ["flung"], fly: ["flew", "flown"], forbid: ["forbade", "forbidden"],
  forget: ["forgot", "forgotten"], forgive: ["forgave", "forgiven"], freeze: ["froze", "frozen"],
  grow: ["grew", "grown"], hang: ["hung"], hide: ["hid", "hidden"], hit: ["hit"],
  hurt: ["hurt"], lay: ["laid"], lead: ["led"], lend: ["lent"], let: ["let"],
  lie: ["lay", "lain"], light: ["lit"], lose: ["lost"], mean: ["meant"],
  ride: ["rode", "ridden"], ring: ["rang", "rung"], rise: ["rose", "risen"],
  seek: ["sought"], sell: ["sold"], set: ["set"], shake: ["shook", "shaken"],
  shine: ["shone"], shoot: ["shot"], show: ["shown"], shut: ["shut"],
  sing: ["sang", "sung"], sink: ["sank", "sunk"], sleep: ["slept"],
  slide: ["slid"], smell: ["smelt"], spend: ["spent"], spill: ["spilt"],
  spin: ["spun"], split: ["split"], spread: ["spread"], spring: ["sprang", "sprung"],
  steal: ["stole", "stolen"], stick: ["stuck"], sting: ["stung"], strike: ["struck"],
  swear: ["swore", "sworn"], sweep: ["swept"], swim: ["swam", "swum"],
  swing: ["swung"], teach: ["taught"], tear: ["tore", "torn"],
  understand: ["understood"], wear: ["wore", "worn"], win: ["won"], withdraw: ["withdrew", "withdrawn"],
  can: ["could", "can't", "cannot"], may: ["might"], must: ["must"], will: ["would", "won't", "i'll", "you'll", "he'll", "she'll", "we'll", "they'll"],
  good: ["better", "best"], bad: ["worse", "worst"], far: ["farther", "farthest", "further", "furthest"],
};

/** Kalıp başının çekimi doğrulanamıyorsa ilgisiz fiile anlam yazmayız. */
function isPhraseHeadForm(surface: string, head: string): boolean {
  if (surface === head || (Object.hasOwn(IRREGULAR_PHRASE_HEADS, head) && IRREGULAR_PHRASE_HEADS[head]!.includes(surface))) return true;
  // Possessive forms are valid surface forms of their dictionary headword:
  // "crocodile's" should be glossed from the lemma "crocodile".
  const normalizedSurface = surface.replace(/[’]/gu, "'");
  const normalizedHead = head.replace(/[’]/gu, "'");
  if (normalizedSurface === `${normalizedHead}'s` || normalizedSurface === `${normalizedHead}s'`) return true;
  if (!/^[a-z]+$/.test(head)) return false;
  const dropE = head.endsWith("e") ? head.slice(0, -1) : head;
  const consonantY = /[^aeiou]y$/.test(head);
  const doubled = /[^aeiou][aeiou][^aeiou]$/.test(head) && !/[wxy]$/.test(head)
    ? head + head.at(-1) : head;
  return [head + "s", head + "es", head + "ed", head + "ing", dropE + "ing",
    head.endsWith("e") ? head + "d" : "", doubled + "ed", doubled + "ing",
    head + "er", head + "est", dropE + "er", dropE + "est", doubled + "er", doubled + "est",
    consonantY ? head.slice(0, -1) + "ier" : "", consonantY ? head.slice(0, -1) + "iest" : "",
    consonantY ? head.slice(0, -1) + "ies" : "",
    consonantY ? head.slice(0, -1) + "ied" : ""].includes(surface);
}

/** Çekim parçaları (-di, -miş, -dir...) işlev sözcüğünde bile tek başına sözlük anlamı sayılmaz. */
const INFLECTION_FRAGMENTS = new Set([
  "-di", "-dı", "-du", "-dü", "-ti", "-tı", "-tu", "-tü",
  "-miş", "-mış", "-muş", "-müş", "-dir", "-dır", "-dur", "-dür",
  "-idi", "-ydi", "-ydı", "-ydu", "-ydü", "idi",
]);
const OBLIQUE_PRONOUN_GLOSSES = new Set(["seni", "sana", "onu", "ona", "beni", "bana", "bizi", "bize",
  "sizi", "size", "onları", "onlara"]);
const SUBJECT_PRONOUN_LEMMAS = new Set(["i", "you", "he", "she", "it", "we", "they", "me", "him", "us", "them"]);
/** Sözlük biçimi Türkçede doğal olarak -mamak/-memek ile biten fiiller (olumsuzluk değil). */
const NATURALLY_NEGATIVE_LEMMAS = new Set(["dislike", "disagree", "disapprove", "fail"]);
/** Gözden geçirmede yanlış bulunan, bağlamdan bağımsız olarak hatalı belirli eşleşmeler. */
const KNOWN_WRONG_SENSES: Readonly<Record<string, readonly string[]>> = { anyway: ["nasıl olsa"] };

/** Anlamın sonundaki "(yazılım)", "(tamlayan)" gibi açıklama notu kartta ve kayıtlarda
 * sözlük anlamı değildir; yalnız son parantezli notu atarız, anlamın kendisine dokunmayız. */
export function repairGloss(gloss: string): string {
  const stripped = gloss.replace(/\s*\([^()]*\)\s*$/u, "").trim();
  return stripped || gloss;
}

/**
 * Şekil doğrulamasından geçse bile sözlük ilkesini bozduğu bilinen çıktılar. Bu kurallar
 * anlamsal onay DEĞİLDİR; yalnız gözden geçirmede gerçekten görülen hata sınıflarını
 * eler. Kural bir satırı yanlışlıkla atarsa maliyeti yeniden üretimdir, yanlış veri yazmak değil.
 */
export function knownGlossError(word: string, lemma: string, rawGloss: string): string | undefined {
  // Büyük/küçük harf ve Türkçe I/İ farkı kuralları atlatmamalı ("Seni", "-DİR").
  const gloss = rawGloss.toLocaleLowerCase("tr");
  if (INFLECTION_FRAGMENTS.has(gloss)) return "inflection-fragment";
  // JS \b ASCII'dir; Türkçe harfler sözcük sınırı sayılmaz, bu yüzden boşluk/noktalama sınırı kullanılır.
  if (/(?:^|[\s,;/(])kip(?:$|[\s,;/)])/u.test(gloss)) return "grammar-description";
  if (/\(|\)/u.test(gloss)) return "parenthetical-note";
  if (lemma === "have" && gloss === "olmak") return "auxiliary-have-as-olmak";
  // Olumsuz mastar yalnız lemma da olumsuzsa doğrudur; "didn't" → do → "yapmamak" değildir.
  if (/(?:ma|me)(?:mak|mek)$/u.test(gloss) && !/\b(?:not|never|no)\b/u.test(lemma) &&
    !NATURALLY_NEGATIVE_LEMMAS.has(lemma)) return "negated-infinitive";
  if (SUBJECT_PRONOUN_LEMMAS.has(lemma) && OBLIQUE_PRONOUN_GLOSSES.has(gloss)) return "case-inflected-pronoun";
  // -ing biçimi fiil kökünün sözlük başlığına bağlıyken anlam isim-fiil (-ma/-me) olamaz.
  if (word.endsWith("ing") && word !== lemma && /^[a-z]+$/u.test(lemma) && isPhraseHeadForm(word, lemma) &&
    /(?:ma|me)$/u.test(gloss)) return "verbal-noun-for-verb";
  // "constructor" gibi prototip adları sözlükte yoksa Object.prototype'a düşmesin diye hasOwn.
  if (Object.hasOwn(KNOWN_WRONG_SENSES, word) && KNOWN_WRONG_SENSES[word]!.includes(gloss)) return "known-wrong-sense";
  return undefined;
}

type GlossClaim = { word: string; lemma: string; gloss: string };

function phraseMatchesLine(phrase: readonly string[], text: string, word: string,
  gloss: string, claims: readonly GlossClaim[]): boolean {
  if (phrase.length === 1) return isPhraseHeadForm(word, phrase[0]!);
  const tokens = findWordTokens(text);
  const line = tokens.map((token) => token.normalized);
  const tail = phrase.slice(1);
  for (let headIndex = 0; headIndex < line.length; headIndex++) {
    if (!isPhraseHeadForm(line[headIndex]!, phrase[0]!)) continue;
    // Araya tek isim/zamir nesnesi veya belirteç+isim girebilir. Uzun serbest
    // aralık başka fiilin edatını yanlış kalıba bağlayabilir.
    const maxGap = phrase.length === 2 ? 3 : 1;
    for (let tailIndex = headIndex + 1; tailIndex <= Math.min(headIndex + maxGap, line.length - tail.length); tailIndex++) {
      // A transitive phrasal verb can have a noun object between its two parts
      // ("keep water out") as well as a pronoun object ("keep it out").
      if (tailIndex === headIndex + 2 && !SEPARABLE_OBJECT_PRONOUNS.has(line[headIndex + 1]!) &&
        !/^[\p{L}'’]+$/u.test(line[headIndex + 1]!)) continue;
      if (tailIndex === headIndex + 3) {
        if (!OBJECT_DETERMINERS.has(line[headIndex + 1]!) || !/^[a-z]+$/.test(line[headIndex + 2]!)) continue;
        // İki parçanın aynı bağlamsal anlamda olduğuna dair modelin iki ayrı
        // satırda da eşleşen başlık/anlam vermesi gerekir.
        const confirms = (surface: string) => claims.some((claim) =>
          normalizeGlossWord(claim.word.trim()) === surface &&
          normalizeGlossWord(claim.lemma.trim()) === phrase.join(" ") && repairGloss(claim.gloss.trim()) === gloss);
        if (!confirms(line[headIndex]!) || !confirms(line[tailIndex]!)) continue;
      }
      // Noktalama, aynı kalıp içinde olmayan iki cümle parçasını birleştiremez.
      const between = text.slice(tokens[headIndex]!.end, tokens[tailIndex + tail.length - 1]!.start);
      if (/^[\p{L}'’\s]*$/u.test(between) && tail.every((part, offset) => line[tailIndex + offset] === part) &&
        (word === line[headIndex] || tail.includes(word))) return true;
    }
  }
  return false;
}

function sameHarmonyClass(left: string, right: string): boolean {
  return (TWO_WAY_HARMONY.has(left) && TWO_WAY_HARMONY.has(right)) ||
    (FOUR_WAY_HARMONY.has(left) && FOUR_WAY_HARMONY.has(right));
}

function isSuffixAllomorphs(gloss: string): boolean {
  if (!/^-[\p{L}]+(?:\/-[\p{L}]+)+$/u.test(gloss)) return false;
  const [first, ...rest] = gloss.split("/").map((part) => part.slice(1));
  return rest.every((variant) => variant.length === first!.length && [...variant].every((letter, index) =>
    letter === first![index] || sameHarmonyClass(letter, first![index]!)));
}

/** Virgül ve eğik çizgi çoğu girdide birden fazla anlamı gizler. Yalnız edatlarda
 * aynı Türkçe ekin ses uyumlu biçimlerini ("-den/-dan") tek gramer açıklaması sayarız. */
export function isSingleDictionaryGloss(word: string, lemma: string, gloss: string): boolean {
  if (gloss.includes(",") || /\s+veya\s+/iu.test(gloss)) return false;
  if (gloss.includes("/") && !(GRAMMATICAL_SUFFIX_WORDS.has(word) && isSuffixAllomorphs(gloss))) return false;
  // Karşılaştırma eki ve modal mastar tek sözlük anlamıdır; genel '-di/-miş' izni vermez.
  const narrowGrammarGloss = (word === "than" && lemma === "than" && gloss === "-den") ||
    ((word === "can" || word === "could") && lemma === "can" && gloss === "-ebilmek");
  // Perfect/do-support yardımcı kullanımında 'sahip olmak/yapmak' yanlış anlam olur.
  const auxiliaryExplanation = (lemma === "have" || lemma === "do") && gloss === "yardımcı fiil";
  // Yardımcı fiilin çekimi kartta yine Türkçe mastar biçimiyle görünür; '-di'/'idi' anlam değildir.
  if (AUXILIARY_VERB_LEMMAS.has(lemma) && !/(?:mak|mek)$/u.test(gloss) && !auxiliaryExplanation) return false;
  if (/^-[\p{L}]+$/u.test(gloss) && !GRAMMATICAL_SUFFIX_WORDS.has(word) && !narrowGrammarGloss) return false;
  return true;
}

/**
 * LLM çıktısı güvenilmez: sadece İSTENEN (segment, kelime) çiftleri kabul edilir,
 * fazlalık/uydurma kelime ve sözlük biçimine uymayan anlam atılır. Eksik kalanlar sayılır
 * (o kelime mobile'da tıklanamaz kalır — hata değil, ama raporlanır).
 */
export function parseGlossOutput(rawJson: unknown, segments: readonly SegmentWords[]): ParsedGlosses {
  const parsed = glossOutputSchema.safeParse(rawJson);
  if (!parsed.success) {
    throw new WordGlossError(`LLM çıktısı beklenen şekilde değil:\n${parsed.error.issues.map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`).join("\n")}`);
  }

  // Aynı altyazı anahtarına iki farklı model yanıtı gelirse sonuncusunu seçmek
  // kalıbın bir parçasını sessizce başka anlama çevirebilir; tüm yanıt incelenir.
  const claimsByKey = new Map<string, string>();
  for (const outputSegment of parsed.data.segments) for (const claim of outputSegment.glosses) {
    const key = `${outputSegment.ordinal}\u0000${normalizeGlossWord(claim.word.trim())}`;
    const value = `${normalizeGlossWord(claim.lemma.trim())}\u0000${repairGloss(claim.gloss.trim())}`;
    const previous = claimsByKey.get(key);
    if (previous !== undefined && previous !== value) throw new WordGlossError(`Çelişkili model anlamı: ${outputSegment.ordinal}:${claim.word}`);
    claimsByKey.set(key, value);
  }

  const segmentByOrdinal = new Map(segments.map((segment) => [segment.ordinal, segment]));
  const accepted = new Map<string, SegmentWordGlossInput>();
  for (const outputSegment of parsed.data.segments) {
    const segment = segmentByOrdinal.get(outputSegment.ordinal);
    if (!segment) {
      continue;
    }
    const allowedWords = new Set(segment.words);
    for (const { word, lemma, gloss } of outputSegment.glosses) {
      const normalizedWord = normalizeGlossWord(word.trim());
      const trimmedGloss = repairGloss(gloss.trim());
      const normalizedLemma = normalizeGlossWord(lemma.trim());
      const phraseWords = findWordTokens(normalizedLemma).map((token) => token.normalized);
      // İngilizce kök ve çekimli yüzey eşleşmeli; ayrılabilen kalıplarda nesne araya girebilir.
      const phraseInLine = phraseMatchesLine(phraseWords, segment.text, normalizedWord, trimmedGloss, outputSegment.glosses);
      if (allowedWords.has(normalizedWord) && trimmedGloss && phraseInLine &&
        isSingleDictionaryGloss(normalizedWord, normalizedLemma, trimmedGloss) &&
        !knownGlossError(normalizedWord, normalizedLemma, trimmedGloss)) {
        accepted.set(`${segment.id}\u0000${normalizedWord}`, { segmentId: segment.id, word: normalizedWord, lemma: normalizedLemma, gloss: trimmedGloss });
      }
    }
  }

  const missingWords = segments.flatMap((segment) => segment.words.filter((word) => !accepted.has(`${segment.id}\u0000${word}`))
    .map((word) => `${segment.ordinal}:${word}`));
  return { glosses: [...accepted.values()], missingCount: missingWords.length,
    ...(missingWords.length ? { missingWords } : {}) };
}

export async function generateGlossesForVideo(
  segments: readonly GlossSegment[],
  options: { client?: GoogleGenAI; model?: string; priorGlosses?: readonly PriorGloss[] } = {},
): Promise<ParsedGlosses> {
  return generateGlossesForSegmentWords(collectSegmentWords(segments), options);
}

/**
 * Tek Gemini çağrısı: yalnız verilen (segment, kelime) kümesi istenir ve yalnız o küme
 * kabul edilir. Toplu üretimde ordinal'ler çağrı içinde benzersiz olmalıdır (çağıran atar);
 * bu sayede zaten doğrulanmış kelimeler yeniden üretilmez ve çağrı başına maliyet sabit kalır.
 */
export async function generateGlossesForSegmentWords(
  segmentWords: readonly SegmentWords[],
  options: { client?: GoogleGenAI; model?: string; priorGlosses?: readonly PriorGloss[] } = {},
): Promise<ParsedGlosses> {
  if (segmentWords.every((segment) => segment.words.length === 0)) {
    return { glosses: [], missingCount: 0 };
  }

  const model = options.model ?? process.env.CONTENT_ENRICHMENT_MODEL ?? DEFAULT_MODEL;
  const client = options.client ?? createDefaultClient();

  let rawText: string;
  try {
    const interaction = await client.interactions.create({
      model,
      input: buildGlossPrompt(segmentWords, options.priorGlosses),
      system_instruction: SYSTEM_PROMPT,
      response_format: { type: "text", mime_type: "application/json", schema: OUTPUT_JSON_SCHEMA },
    });
    if (interaction.status !== "completed" || !interaction.output_text) {
      throw new WordGlossError(`Gemini interaction tamamlanmadı (status: "${interaction.status}").`);
    }
    rawText = interaction.output_text;
  } catch (error) {
    if (error instanceof WordGlossError) {
      throw error;
    }
    throw new WordGlossError(`Gemini API çağrısı başarısız oldu: ${error instanceof Error ? error.message : String(error)}`);
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawText);
  } catch {
    throw new WordGlossError(`LLM yanıtı geçerli JSON değil:\n${rawText}`);
  }
  return parseGlossOutput(rawJson, segmentWords);
}

function requireEnv(key: string): string {
  const value = process.env[key];
  if (!value) {
    throw new WordGlossError(`"${key}" tanımlı değil (.env dosyasını kontrol edin).`);
  }
  return value;
}

async function main(): Promise<void> {
  const { videoId, regenerate } = parseArgs(process.argv.slice(2));
  const pool = new Pool({ connectionString: requireEnv("DATABASE_URL") });
  const db = drizzle(pool);
  const repository = new SegmentWordGlossesRepository(db);

  try {
    const videos = videoId
      ? await db.select({ id: videosTable.id, muxAssetId: videosTable.muxAssetId }).from(videosTable).where(eq(videosTable.id, videoId))
      : await db.select({ id: videosTable.id, muxAssetId: videosTable.muxAssetId }).from(videosTable);
    if (videos.length === 0) {
      console.error(videoId ? `"${videoId}" ile eşleşen video bulunamadı.` : "Hiç video yok.");
      return;
    }

    let generated = 0;
    let skipped = 0;
    const failed: string[] = [];
    for (const video of videos) {
      if (!regenerate && await repository.hasAnyForVideo(video.id)) {
        skipped++;
        continue;
      }
      try {
        const segments = await db
          .select({ id: videoTranscriptSegmentsTable.id, ordinal: videoTranscriptSegmentsTable.ordinal, text: videoTranscriptSegmentsTable.text })
          .from(videoTranscriptSegmentsTable)
          .where(eq(videoTranscriptSegmentsTable.videoId, video.id))
          .orderBy(asc(videoTranscriptSegmentsTable.ordinal));
        const response = await generateGlossesForVideo(segments);
        const { glosses, missingCount } = response;
        // İlk üretimde de kısmi sözlük yazılırsa sonraki koşu videoyu tamamlanmış
        // sayar. Eksik yanıtı tümüyle reddedip güvenli yeniden denemeye bırakırız.
        if (missingCount > 0) throw new WordGlossError(`Eksik kelime anlamları var; video sözlüğü yazılmadı. İncelenecekler: ${response.missingWords?.join(", ") ?? missingCount}`);
        await repository.insertMany(glosses, regenerate);
        generated++;
        console.error(`[ok] ${video.muxAssetId}: ${glosses.length} anlam${missingCount > 0 ? `, ${missingCount} kelime eksik kaldı` : ""}`);
      } catch (error) {
        failed.push(video.muxAssetId);
        console.error(`[failed] ${video.muxAssetId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    console.error(`\n=== ÖZET === Üretilen: ${generated}, Atlanan (zaten var): ${skipped}, Başarısız: ${failed.length}`);
    if (failed.length > 0) {
      console.error("Başarısızlar tekrar çalıştırılınca kaldığı yerden devam eder.");
      process.exitCode = 1;
    }
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(error instanceof WordGlossError ? `\nHATA: ${error.message}` : error);
    process.exit(1);
  });
}
