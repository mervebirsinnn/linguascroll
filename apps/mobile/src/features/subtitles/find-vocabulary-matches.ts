import type { DictionaryWordGlosses } from "@linguascroll/shared-types";
import { findWordTokens, normalizeGlossWord, type VideoVocabularyItem } from "@linguascroll/shared-types";

/**
 * Chunk 14 — word-tap. React/expo'dan BAĞIMSIZ, saf fonksiyon — `find-active-segment.ts`'in
 * AYNI gerekçesiyle kendi dosyasında (bkz. o dosyanın yorumu): bu projenin
 * mobile jest kurulumu "expo"/"react-native" importu içeren dosyaları transform
 * ETMİYOR, bu yüzden asıl render mantığı (`SubtitleOverlay.tsx`) test edilemiyor —
 * BÜTÜN gerçek eşleştirme/bölme mantığı burada, testlenebilir halde yaşıyor.
 *
 * KULLANICI KARARI — inflection/çekim farkını ÇÖZMEYE ÇALIŞMIYORUZ: `lemma`,
 * segment metninde SADECE tam kelime/phrase sınırıyla (case-insensitive) birebir
 * geçiyorsa tıklanabilir olur. "go" lemma'sı "went" metninde EŞLEŞMEZ — bu
 * BİLİNÇLİ bir sınırlama (stemming/NLP dependency YOK, bkz. content-quality-gate.ts'teki
 * AYNI karar). Güvenilir eşleşmeyen vocabulary, o segment'te sessizce
 * tıklanamaz kalır (kullanıcı video'nun vocabulary panelinden yine de kaydedebilir).
 */

export type VocabularyMatch = {
  start: number;
  end: number;
  word: VideoVocabularyItem;
};

/**
 * `gloss` SADECE kürate vocabulary dışında kalan, anlamı offline üretilmiş
 * (bkz. api words/generate-word-glosses.ts) tıklanabilir kelimelerde dolu.
 */
export type SubtitleSpan = { text: string; word: VideoVocabularyItem | null; gloss?: string; lemma?: string; sourceWord?: string };

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function glossDetails(value: string | DictionaryWordGlosses[string][string]): { gloss: string; lemma?: string } {
  if (typeof value === "string") return { gloss: value };
  return value.lemma === null ? { gloss: value.gloss } : { lemma: value.lemma, gloss: value.gloss };
}

/**
 * `\b` kelime sınırı kontrolü — tek kelimeli lemma'lar İÇİN doğru çalışır.
 * Çok kelimeli phrase'ler ("end up staying" gibi) için `\b` sadece İLK/SON
 * karakterde kontrol edildiği için (aradaki boşluklar zaten `\b` gerektirmiyor)
 * yine doğru sonuç verir — regex `\b<phrase>\b` deseni fiilen "phrase'in
 * başı/sonu bir kelime sınırında" anlamına gelir, aradaki boşlukları OLDUĞU
 * GİBİ eşleştirir.
 */
export function findVocabularyMatches(text: string, vocabulary: readonly VideoVocabularyItem[]): VocabularyMatch[] {
  const candidates: VocabularyMatch[] = [];

  for (const item of vocabulary) {
    const lemma = item.word.lemma.trim();
    if (!lemma) {
      continue;
    }
    const pattern = new RegExp(`\\b${escapeRegExp(lemma)}\\b`, "gi");
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      candidates.push({ start: match.index, end: match.index + match[0].length, word: item });
      if (match[0].length === 0) {
        // Teorik olarak imkansız (lemma boş string'ler continue ile elendi),
        // yine de sonsuz döngüye karşı defense-in-depth.
        pattern.lastIndex++;
      }
    }
  }

  // Daha UZUN (phrase) eşleşmeler önce seçilir — örn. "end up staying" hem
  // kendi başına hem "end up" gibi daha kısa bir alt-dize olarak ayrı bir
  // vocabulary item'ında eşleşiyorsa, en uzun/en spesifik olan kazanır.
  candidates.sort((a, b) => b.end - b.start - (a.end - a.start) || a.start - b.start);

  const accepted: VocabularyMatch[] = [];
  for (const candidate of candidates) {
    const overlaps = accepted.some((existing) => candidate.start < existing.end && candidate.end > existing.start);
    if (!overlaps) {
      accepted.push(candidate);
    }
  }

  return accepted.sort((a, b) => a.start - b.start);
}

/**
 * Düz (vocabulary eşleşmesi olmayan) bir metin parçasını, anlamı bilinen
 * kelimeler tıklanabilir `gloss` span'ları olacak şekilde böler. Anlamı OLMAYAN
 * kelime ve noktalama düz kalır (tıklanamaz) — kullanıcıyı boş bir sheet'ten korur.
 */
function splitPlainSegment(text: string, glosses: Readonly<Record<string, string | DictionaryWordGlosses[string][string]>>): SubtitleSpan[] {
  const spans: SubtitleSpan[] = [];
  let cursor = 0;
  for (const token of findWordTokens(text)) {
    const gloss = glosses[token.normalized];
    if (!gloss) {
      continue;
    }
    if (token.start > cursor) {
      spans.push({ text: text.slice(cursor, token.start), word: null });
    }
    spans.push({ text: token.text, word: null, ...glossDetails(gloss) });
    cursor = token.end;
  }
  if (cursor < text.length) {
    spans.push({ text: text.slice(cursor), word: null });
  }
  return spans;
}

type SpanMatch = ({ kind: "vocabulary" } & VocabularyMatch) | {
  kind: "phrase"; start: number; end: number; lemma: string; gloss: string; sourceWord: string;
};
const OBJECT_PRONOUNS = new Set(["me", "you", "him", "her", "it", "us", "them"]);

/** Kalıp, altyazının TAMAMINDA bulunur; aradaki kürate bir kelime onu bölmemeli.
 * Ayrılabilen iki parçalı fiilde yalnız tek nesne zamiri araya girebilir. */
function findGlossPhraseMatches(text: string, glosses: Readonly<Record<string, string | DictionaryWordGlosses[string][string]>>): SpanMatch[] {
  const tokens = findWordTokens(text);
  const matches: SpanMatch[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const head = tokens[index];
    const value = glosses[head.normalized];
    if (!value || typeof value === "string" || !value.lemma?.includes(" ")) continue;
    const tail = findWordTokens(value.lemma).slice(1).map((token) => token.normalized);
    if (!tail.length) continue;
    const starts = tail.length === 1 ? [index + 1, index + 2, index + 3, index + 4, index + 5] : [index + 1];
    for (const tailStart of starts) {
      const endIndex = tailStart + tail.length - 1;
      if (endIndex >= tokens.length || !tail.every((part, offset) => tokens[tailStart + offset].normalized === part)) continue;
      if (tailStart > index + 1) {
        const tailValue = glosses[tokens[tailStart].normalized];
        const samePhrase = tailValue && typeof tailValue !== "string" &&
          tailValue.lemma === value.lemma && tailValue.gloss === value.gloss;
        // Tek zamirli ayrılmada baş kelimenin doğrulanmış kaydı yeterli.
        // İsim öbeği uzadıkça sondaki parçadan aynı sözlük kaydını da isteriz.
        if (!samePhrase && !(tailStart === index + 2 && OBJECT_PRONOUNS.has(tokens[index + 1].normalized))) continue;
      }
      if (tokens.slice(index + 1, endIndex + 1).some((token, offset) =>
        !/^\s+$/.test(text.slice(tokens[index + offset].end, token.start)))) continue;
      matches.push({ kind: "phrase", start: head.start, end: tokens[endIndex].end,
        lemma: value.lemma, gloss: value.gloss, sourceWord: head.normalized });
      break;
    }
  }
  return matches;
}

/**
 * `SubtitleOverlay`'in render edeceği düz/vocabulary/gloss parçalarının sırası —
 * metnin TAMAMINI, sırayla, boşluksuz kapsar. `glosses` (bu segment'in
 * `kelime -> anlam` haritası) verilmezse davranış Chunk 14'teki ile BİREBİR aynı.
 * Kürate phrase eşleşmeleri korunur; tek kelimede v2 sözlük verisi önceliklidir. Phrase içindeki kelimeler
 * ayrıca gloss span'ı OLMAZ.
 */
export function buildSubtitleSpans(
  text: string,
  vocabulary: readonly VideoVocabularyItem[],
  glosses?: Readonly<Record<string, string | DictionaryWordGlosses[string][string]>>,
): SubtitleSpan[] {
  const candidates: SpanMatch[] = [
    ...findVocabularyMatches(text, vocabulary).map((match): SpanMatch => ({ ...match, kind: "vocabulary" })),
    ...(glosses ? findGlossPhraseMatches(text, glosses) : []),
  ];
  // Aynı alanı kaplayan kürate kaydın wordId'si korunur; daha uzun doğrulanmış
  // kalıp ise içindeki tekil kürate kelimelerin önüne geçer.
  candidates.sort((a, b) => (b.end - b.start) - (a.end - a.start) ||
    (a.kind === "vocabulary" ? -1 : 1) - (b.kind === "vocabulary" ? -1 : 1) || a.start - b.start);
  const accepted: SpanMatch[] = [];
  for (const candidate of candidates) {
    if (!accepted.some((existing) => candidate.start < existing.end && candidate.end > existing.start)) accepted.push(candidate);
  }
  const matches = accepted.sort((a, b) => a.start - b.start);
  const spans: SubtitleSpan[] = [];
  let cursor = 0;

  function pushPlain(plain: string): void {
    if (glosses) {
      spans.push(...splitPlainSegment(plain, glosses));
    } else {
      spans.push({ text: plain, word: null });
    }
  }

  for (const match of matches) {
    if (match.start > cursor) {
      pushPlain(text.slice(cursor, match.start));
    }
    const surface = text.slice(match.start, match.end);
    if (match.kind === "phrase") {
      spans.push({ text: surface, word: null, lemma: match.lemma, gloss: match.gloss, sourceWord: match.sourceWord });
      cursor = match.end;
      continue;
    }
    const tokens = findWordTokens(surface);
    const token = tokens.length === 1 && tokens[0].start === 0 && tokens[0].end === surface.length ? tokens[0] : undefined;
    const dictionary = token ? glosses?.[token.normalized] : undefined;
    // Kürate başlık zaten sözlük biçimindeyse mevcut wordId/anlam korunur.
    // Yalnız eski çekimli başlık farklıysa doğrulanmış v2 bilgisi gloss yoluna gider.
    spans.push(dictionary && typeof dictionary !== "string" && dictionary.lemma !== null &&
      normalizeGlossWord(dictionary.lemma) !== normalizeGlossWord(match.word.word.lemma.trim())
      ? { text: surface, word: null, lemma: dictionary.lemma, gloss: dictionary.gloss }
      : { text: surface, word: match.word });
    cursor = match.end;
  }
  if (cursor < text.length) {
    pushPlain(text.slice(cursor));
  }

  return spans;
}
