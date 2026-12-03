import { dictionaryWordGlossesSchema, videoWordGlossesSchema, type DictionaryWordGlosses, type VideoWordGlosses } from "@linguascroll/shared-types";
import { API_BASE_URL } from "../../../shared/api-base-url";

/** Eski API'de lemma uydurulmaz; yalnız yüzey biçimi/anlam gösterilir. */
export type LoadedWordGlosses = DictionaryWordGlosses | VideoWordGlosses;
export async function fetchWordGlosses(videoId: string): Promise<LoadedWordGlosses> {
  const query = `videoId=${encodeURIComponent(videoId)}`;
  const response = await fetch(`${API_BASE_URL}/words/glosses-v2?${query}`);
  if (response.status === 404) {
    const legacy = await fetch(`${API_BASE_URL}/words/glosses?${query}`);
    if (!legacy.ok) throw new Error(`Kelime anlamları alınamadı: ${legacy.status} ${legacy.statusText}`);
    return videoWordGlossesSchema.parse(await legacy.json());
  }
  if (!response.ok) throw new Error(`Kelime anlamları alınamadı: ${response.status} ${response.statusText}`);
  return dictionaryWordGlossesSchema.parse(await response.json());
}