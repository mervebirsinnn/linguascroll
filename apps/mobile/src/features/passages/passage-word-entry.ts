import type { Passage } from "@linguascroll/shared-types";

type OpenPassage = Extract<Passage, { access: "open" }>;
export type PassageRun = OpenPassage["paragraphs"][number][number];

/** Sözlük başlığı sunucudan gelir; metindeki yüzey ve kaynak span kayıt bağlamını korur.
 * Eski yanıt lemma taşımıyorsa mevcut yüzey metni yedek olarak kullanılır. */
export type PassageWordSheetEntry = {
  wordId: string;
  spanId: string;
  passageId: string;
  /** Sözlük biçimi; eski yanıtlarda dokunulan ifade. */
  displayText: string;
  gloss: string;
  /** Bu GEÇİŞİN cümlesi (kaydedilen kaynak cümle ile aynı). */
  sentence: string;
  /** `sentence`'ın Türkçe anlamı; çevirisi olmayan metinlerde yok (pencere o zaman İngilizce cümleyi gösterir). */
  sentenceTr?: string;
  saved: boolean;
};

export function toWordSheetEntry(passageId: string, run: PassageRun): PassageWordSheetEntry | null {
  if (!run.word) return null;
  return {
    wordId: run.word.wordId,
    spanId: run.word.spanId,
    passageId,
    displayText: run.word.lemma ?? run.text,
    gloss: run.word.gloss,
    sentence: run.word.contextSentence,
    ...(run.word.contextSentenceTr ? { sentenceTr: run.word.contextSentenceTr } : {}),
    saved: run.word.saved,
  };
}
