import { endWatchExposure, flushWatchExposure } from "./watch-exposure";

describe("endWatchExposure", () => {
  it("kapanmış segmentlerle açık segmenti toplar ve sıfırlar", () => {
    expect(endWatchExposure({ accumulatedMs: 2000, playingSince: 10_000 }, 13_000)).toEqual({
      watchedMs: 5000,
      next: { accumulatedMs: 0, playingSince: null },
    });
  });
  it("açık segment yoksa yalnız birikimi döner", () => {
    expect(endWatchExposure({ accumulatedMs: 1500, playingSince: null }, 99_999).watchedMs).toBe(1500);
  });
  it("saat geriye giderse negatif süre üretmez", () => {
    expect(endWatchExposure({ accumulatedMs: 0, playingSince: 5000 }, 4000).watchedMs).toBe(0);
  });
});

describe("flushWatchExposure (arka plana geçiş)", () => {
  it("o ana kadarki süreyi verir ve açık segmenti 'şimdi'ye kaydırır", () => {
    const flushed = flushWatchExposure({ accumulatedMs: 1000, playingSince: 10_000 }, 14_000);
    expect(flushed.watchedMs).toBe(5000);
    expect(flushed.next).toEqual({ accumulatedMs: 0, playingSince: 14_000 });
  });
  it("duraklatılmış video için birikimi gönderir, açık segment açmaz", () => {
    const flushed = flushWatchExposure({ accumulatedMs: 3000, playingSince: null }, 20_000);
    expect(flushed).toEqual({ watchedMs: 3000, next: { accumulatedMs: 0, playingSince: null } });
  });
  it("flush sonrası exposure bitişi aynı süreyi İKİ KEZ saymaz", () => {
    const first = flushWatchExposure({ accumulatedMs: 0, playingSince: 0 }, 6000);
    const end = endWatchExposure(first.next, 9000);
    expect(first.watchedMs + end.watchedMs).toBe(9000);
  });
});
