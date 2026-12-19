import { playbackAccessResponseSchema, type FeedScope, type PlaybackAccessResponse } from "@linguascroll/shared-types";
import { API_BASE_URL } from "../../../shared/api-base-url";
import { authHeaders } from "../../identity/auth-headers";

/**
 * 2026-10-27 — feed'in `playbackUrl: null` taşıdığı (henüz açılmamış) bir video için oynatma
 * erişimi ister. Ücretsiz hak BACKEND'de, bu istekte atomik olarak tüketilir; aynı video için
 * tekrar istek hak tüketmez. Yanıt `granted` (kısa ömürlü imzalı URL) ya da `paywall`.
 */
async function fetchPlaybackAccess(videoId: string, scope: FeedScope): Promise<PlaybackAccessResponse> {
  // Gövdesiz: kimlik doğrulanmış Firebase token'ından (Authorization header).
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      controller.abort();
      reject(new Error("Oynatma erişimi zaman aşımına uğradı."));
    }, 8000);
  });
  async function load(): Promise<PlaybackAccessResponse> {
    const headers = await authHeaders();
    if (controller.signal.aborted) throw new Error("Oynatma erişimi zaman aşımına uğradı.");
    const response = await fetch(`${API_BASE_URL}/videos/${videoId}/playback-access?scope=${encodeURIComponent(scope)}`, {
      method: "POST",
      signal: controller.signal,
      headers,
    });
    if (!response.ok) {
      throw new Error(`Oynatma erişimi alınamadı: ${response.status} ${response.statusText}`);
    }
    const json: unknown = await response.json();
    return playbackAccessResponseSchema.parse(json);
  }
  try {
    return await Promise.race([load(), deadline]);
  } finally {
    clearTimeout(timeout);
  }
}

const pending = new Map<string, Promise<PlaybackAccessResponse>>();

export function requestPlaybackAccess(videoId: string, scope: FeedScope = "all", userId?: string): Promise<PlaybackAccessResponse> {
  if (!userId) return fetchPlaybackAccess(videoId, scope);
  const key = JSON.stringify([userId, scope, videoId]);
  const existing = pending.get(key);
  if (existing) return existing;
  const request = fetchPlaybackAccess(videoId, scope).finally(() => pending.delete(key));
  pending.set(key, request);
  return request;
}
