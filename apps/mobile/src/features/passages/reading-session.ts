import AsyncStorage from "@react-native-async-storage/async-storage";

export const READING_RESET_DELAY_MS = 10 * 60 * 1000;

type ReadingStorage = Pick<typeof AsyncStorage, "getItem" | "setItem" | "removeItem">;
type Departure = { leftAt: number; before?: number };
type ResetApi = { getCutoff: () => Promise<number>; reset: (before: number) => Promise<void> };

function validTime(time: number): boolean {
  return Number.isSafeInteger(time) && time > 0;
}

function decodeDeparture(raw: string | null): Departure | null {
  if (raw === null) return null;
  const [left, cutoff, ...extra] = raw.split(":");
  const leftAt = Number(left);
  if (!validTime(leftAt) || extra.length > 0) return null;
  if (cutoff === undefined) return { leftAt }; // Önceden saklanmış tek sayılık çıkış kaydı.
  const before = Number(cutoff);
  return validTime(before) ? { leftAt, before } : null;
}

/** Hesap başına giriş/çıkış sıralanır: hızlı dönüşte henüz diske yazılmamış çıkışı kaçırmayız. */
export class ReadingSession {
  private readonly lastDeparture = new Map<string, Departure | null>();
  private readonly operations = new Map<string, Promise<void>>();

  constructor(private readonly storage: ReadingStorage) {}

  private key(userId: string): string {
    return `passages:last-departure:${userId}`;
  }

  private enqueue(userId: string, operation: () => Promise<void>): Promise<void> {
    const next = (this.operations.get(userId) ?? Promise.resolve()).then(operation, operation);
    this.operations.set(userId, next);
    const retire = () => {
      if (this.operations.get(userId) === next) this.operations.delete(userId);
    };
    void next.then(retire, retire);
    return next;
  }

  leave(userId: string, leftAt: number, entry?: Promise<void>): Promise<void> {
    return this.enqueue(userId, async () => {
      // Hazırlık devam ederken çıkılırsa yeni çıkış yalnız giriş başarılı olduğunda yazılır.
      // Başarısız resetin bekleyen sınırı, sonraki girişte yeniden denenecek şekilde kalır.
      try { await entry; } catch { return; }
      // Yazma başarısız olsa bile aynı süreçte sonraki giriş doğru zamanı bilir.
      this.lastDeparture.set(userId, { leftAt });
      await this.storage.setItem(this.key(userId), String(leftAt));
    });
  }

  enter(userId: string, enteredAt: number, api: ResetApi): Promise<void> {
    return this.enqueue(userId, async () => {
      if (!this.lastDeparture.has(userId)) {
        this.lastDeparture.set(userId, decodeDeparture(await this.storage.getItem(this.key(userId))));
      }
      const departure = this.lastDeparture.get(userId);
      if (departure == null) return;

      // 10 dakika cihazın çıkış/giriş saatine göre; silmenin sabit sınırı SUNUCU saatinden gelir.
      if (departure.before !== undefined || enteredAt - departure.leftAt >= READING_RESET_DELAY_MS) {
        const before = departure.before ?? await api.getCutoff();
        if (!validTime(before)) throw new Error("Sıfırlama zamanı geçersiz.");
        this.lastDeparture.set(userId, { ...departure, before });
        // API'ye DELETE göndermeden önce sınır diske kaydedilir. Timeout veya uygulama yeniden açılışı sınırı değiştirmez.
        await this.storage.setItem(this.key(userId), `${departure.leftAt}:${before}`);
        await api.reset(before);
      }
      // Başarılı girişten sonra eski çıkış artık geçersiz. Hata halinde silmeyiz; tekrar giriş/reset aynı sınırı kullanır.
      await this.storage.removeItem(this.key(userId));
      this.lastDeparture.set(userId, null);
    });
  }
}

export const readingSession = new ReadingSession(AsyncStorage);
