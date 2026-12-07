import { dictionaryWordGlossesSchema, videoWordGlossesSchema, type DictionaryWordGlosses, type VideoWordGlosses } from "@linguascroll/shared-types";
import { API_BASE_URL } from "../../../shared/api-base-url";

/** Eski API'de lemma uydurulmaz; yalnız yüzey biçimi/anlam gösterilir. */
export type LoadedWordGlosses = Record<string, Record<string, string | DictionaryWordGlosses[string][string]>>;
export async function fetchWordGlosses(videoId: string): Promise<LoadedWordGlosses> {
  const query = `videoId=${encodeURIComponent(videoId)}`;
  async function fetchLegacy(): Promise<VideoWordGlosses> {
    const legacy = await fetch(`${API_BASE_URL}/words/glosses?${query}`);
    if (!legacy.ok) throw new Error(`Kelime anlamları alınamadı: ${legacy.status} ${legacy.statusText}`);
    return videoWordGlossesSchema.parse(await legacy.json());
  }
  let dictionary: DictionaryWordGlosses;
  try {
    const response = await fetch(`${API_BASE_URL}/words/glosses-v2?${query}`);
    if (!response.ok) throw new Error(`Kelime anlamları alınamadı: ${response.status} ${response.statusText}`);
    dictionary = dictionaryWordGlossesSchema.parse(await response.json());
  } catch {
    // v2 geçici hata, ağ kesintisi veya bozuk yanıt verdiğinde eski altyazı
    // anlamlarını tıklanabilir tutar; doğrulanmamış sözlük başlığı üretmez.
    return fetchLegacy();
  }
  // v2 ilk yayınında eski lemma:null satırları dışlanmıştı. v1'deki bütün eski
  // anlamları taşır, doğrulanmış v2 başlıkları varsa yalnız onlar üstüne yazılır.
  try {
    const legacy = await fetchLegacy();
    const merged: LoadedWordGlosses = { ...legacy };
    for (const [segmentId, words] of Object.entries(dictionary)) {
      merged[segmentId] = { ...merged[segmentId], ...words };
    }
    return merged;
  } catch {
    return dictionary;
  }
}
