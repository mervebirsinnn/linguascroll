/**
 * İzleme "exposure"ının (bir videonun aktif olduğu aralık) saf ölçüm mantığı — VideoFeedItem'ın ref'leri bu
 * fonksiyonları çağırır, hook/React gerektirmeden test edilir (bkz. watch-exposure.test.ts).
 *
 * 2026-12-09 — neden var: izleme olayı yalnızca video aktif olmaktan çıkınca (kaydırma) veya bileşen
 * kaldırılınca gönderiliyordu. Kullanıcı videoyu izleyip uygulamayı O VİDEODAYKEN kapatırsa (arka plana atıp
 * sonlandırırsa) olay hiç gitmiyor, sunucu o videoyu "izlenmedi" sayıp yeni oturumda yeniden öne alıyordu.
 * Arka plana geçerken o ana kadarki süre de gönderilir (`flushWatchExposure`).
 */
export type WatchExposure = {
  /** Kapanmış play segment'lerinin toplamı (ms). */
  accumulatedMs: number;
  /** Şu an açık (henüz kapanmamış) play segment'inin başlangıcı; segment yoksa null. */
  playingSince: number | null;
};

/**
 * Exposure'ı SONLANDIRIR: açık segment varsa `now` ile kapatır, toplam süreyi döner ve sıfırlar.
 * (Kaydırma / unmount — bu exposure bitti.)
 */
export function endWatchExposure(exposure: WatchExposure, now: number): { watchedMs: number; next: WatchExposure } {
  const open = exposure.playingSince !== null ? Math.max(0, now - exposure.playingSince) : 0;
  return { watchedMs: Math.max(0, exposure.accumulatedMs + open), next: { accumulatedMs: 0, playingSince: null } };
}

/**
 * Exposure'ı SÜRDÜRÜRKEN o ana kadarki süreyi boşaltır (arka plana geçiş): toplamı döner, birikimi sıfırlar ve
 * açık segment varsa başlangıcını `now`'a kaydırır — oynatma arka planda da sürerse sayım kaybolmaz, OS videoyu
 * durdurursa native pause olayı kısa süre sonra segmenti kapatır. Aynı süre iki kez sayılmaz.
 */
export function flushWatchExposure(exposure: WatchExposure, now: number): { watchedMs: number; next: WatchExposure } {
  const open = exposure.playingSince !== null ? Math.max(0, now - exposure.playingSince) : 0;
  return {
    watchedMs: Math.max(0, exposure.accumulatedMs + open),
    next: { accumulatedMs: 0, playingSince: exposure.playingSince !== null ? now : null },
  };
}
