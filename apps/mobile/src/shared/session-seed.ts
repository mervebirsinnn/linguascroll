import { getRandomValues } from "expo-crypto";
import { sessionSeedSchema } from "@linguascroll/shared-types";

/**
 * Feed session shuffle seed'i: RAM'de tutulan 128-bit değer (32 küçük harf hex).
 *
 *  - Bellekte (modül düzeyi) tutulur, ASLA AsyncStorage'a yazılmaz. Soğuk açılışta veya kullanıcının
 *    manuel feed yenilemesinde yeni seed üretilir.
 *  - Rerender, component remount, retry, pagination ve scope geçişleri seed'i değiştirmez.
 *  - İlk seed lazy üretilir; manual refresh rotateSessionSeed() ile yenilenir.
 *  - Rastgelelik kaynağı resmî `expo-crypto` (`getRandomValues`, native CSPRNG). Hermes'te `globalThis.crypto`
 *    garantisi yoktur, bu yüzden ona GÜVENİLMEZ. Math.random fallback'i YOKTUR: üretim başarısız olursa sessizce
 *    zayıf bir seed'e düşmek yerine `SessionSeedError` fırlatılır.
 */

export class SessionSeedError extends Error {
  constructor(cause: unknown) {
    super("Session seed üretilemedi (expo-crypto getRandomValues başarısız)", { cause });
    this.name = "SessionSeedError";
  }
}

export function generateSessionSeed(): string {
  try {
    const bytes = getRandomValues(new Uint8Array(16));
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    return sessionSeedSchema.parse(hex);
  } catch (error) {
    throw new SessionSeedError(error);
  }
}

let processSeed: string | undefined;

/** Bu JS process'inin aktif seed'i; ilk çağrıda üretilir ve açıkça rotate edilene kadar sabit kalır. */
export function getSessionSeed(): string {
  processSeed ??= generateSessionSeed();
  return processSeed;
}

/** User-requested feed refresh starts a newly shuffled session in this process. */
export function rotateSessionSeed(): string {
  processSeed = generateSessionSeed();
  return processSeed;
}
