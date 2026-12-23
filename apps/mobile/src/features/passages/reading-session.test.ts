jest.mock("@react-native-async-storage/async-storage", () => ({}));

import { ReadingSession, READING_RESET_DELAY_MS } from "./reading-session";

const LEFT = 1_700_000_000_000;
const CUTOFF = LEFT + READING_RESET_DELAY_MS;
const SERVER_CUTOFF = CUTOFF - 120_000; // Cihaz saati sunucudan iki dakika ileride.

function setup() {
  const values = new Map<string, string>();
  const storage = {
    getItem: jest.fn(async (key: string) => values.get(key) ?? null),
    setItem: jest.fn(async (key: string, value: string) => { values.set(key, value); }),
    removeItem: jest.fn(async (key: string) => { values.delete(key); }),
  };
  const reset = jest.fn(async (_before: number) => {});
  const getCutoff = jest.fn(async () => SERVER_CUTOFF);
  return { storage, session: new ReadingSession(storage), reset, getCutoff, api: { getCutoff, reset } };
}

describe("ReadingSession", () => {
  it("ilk girişte ve 9:59 sonra dönüşte cevapları korur", async () => {
    const { session, reset, getCutoff, api } = setup();
    await session.enter("user", LEFT, api);
    await session.leave("user", LEFT);
    await session.enter("user", CUTOFF - 1000, api);
    expect(getCutoff).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
  });

  it("uygulama yeniden açılsa bile 10:00 sonrasında aynı kesim zamanıyla reset yapar", async () => {
    const { session, storage, reset, getCutoff, api } = setup();
    await session.leave("user", LEFT);
    await new ReadingSession(storage).enter("user", CUTOFF, api);
    expect(getCutoff).toHaveBeenCalledTimes(1);
    expect(reset).toHaveBeenCalledTimes(1);
    expect(reset).toHaveBeenCalledWith(SERVER_CUTOFF);
  });

  it("erken giriş eski çıkışı tüketir, sonraki çıkış yeni süre başlatır", async () => {
    const { session, reset, api } = setup();
    await session.leave("user", LEFT);
    await session.enter("user", LEFT + 1000, api);
    const nextDeparture = LEFT + 60_000;
    await session.leave("user", nextDeparture);
    await session.enter("user", CUTOFF, api);
    expect(reset).not.toHaveBeenCalled();
    await session.leave("user", CUTOFF);
    await session.enter("user", CUTOFF + READING_RESET_DELAY_MS, api);
    expect(reset).toHaveBeenCalledWith(SERVER_CUTOFF);
  });

  it("hesapların çıkışları birbirinden bağımsızdır", async () => {
    const { session, reset, api } = setup();
    await session.leave("a", LEFT);
    await session.enter("b", CUTOFF, api);
    expect(reset).not.toHaveBeenCalled();
    await session.enter("a", CUTOFF, api);
    expect(reset).toHaveBeenCalledWith(SERVER_CUTOFF);
  });

  it("reset başarısızsa sonraki girişte aynı kesim zamanını yeniden kullanır", async () => {
    const { session, storage, reset, getCutoff, api } = setup();
    await session.leave("user", LEFT);
    reset.mockRejectedValueOnce(new Error("timeout"));
    await expect(session.enter("user", CUTOFF, api)).rejects.toThrow("timeout");
    await new ReadingSession(storage).enter("user", CUTOFF + 120_000, api);
    expect(getCutoff).toHaveBeenCalledTimes(1);
    expect(reset.mock.calls).toEqual([[SERVER_CUTOFF], [SERVER_CUTOFF]]);
  });

  it("çıkış yazımı ile hemen sonraki giriş sıralı yürür", async () => {
    const { session, reset, api } = setup();
    const write = session.leave("user", LEFT);
    const enter = session.enter("user", CUTOFF, api);
    await Promise.all([write, enter]);
    expect(reset).toHaveBeenCalledWith(SERVER_CUTOFF);
  });

  it("hazırlık sürerken çıkışta yeni çıkışı yazar ve hızlı yeniden giriş onu görür", async () => {
    const { session, reset, api } = setup();
    await session.leave("user", LEFT);
    const entry = session.enter("user", LEFT + 1000, api);
    const leftAgain = LEFT + 2000;
    const exit = session.leave("user", leftAgain, entry);
    const reentry = session.enter("user", leftAgain + READING_RESET_DELAY_MS, api);
    await Promise.all([entry, exit, reentry]);
    expect(reset).toHaveBeenCalledWith(SERVER_CUTOFF);
  });

  it("hazırlıkta reset başarısızsa çıkış bekleyen kesim zamanını yenilemez", async () => {
    const { session, reset, getCutoff, api } = setup();
    await session.leave("user", LEFT);
    reset.mockRejectedValueOnce(new Error("timeout"));
    const entry = session.enter("user", CUTOFF, api);
    const exit = session.leave("user", CUTOFF + 1000, entry);
    await expect(entry).rejects.toThrow("timeout");
    await exit;
    await session.enter("user", CUTOFF + 2000, api);
    expect(getCutoff).toHaveBeenCalledTimes(1);
    expect(reset.mock.calls).toEqual([[SERVER_CUTOFF], [SERVER_CUTOFF]]);
  });

  it("sunucu sınırı kalıcı yazılmadıysa DELETE göndermez, tekrar denemede sabit sınırı kullanır", async () => {
    const { session, storage, reset, getCutoff, api } = setup();
    await session.leave("user", LEFT);
    storage.setItem.mockRejectedValueOnce(new Error("disk"));
    await expect(session.enter("user", CUTOFF, api)).rejects.toThrow("disk");
    expect(reset).not.toHaveBeenCalled();
    reset.mockImplementationOnce(async () => {
      expect(await storage.getItem("passages:last-departure:user")).toBe(`${LEFT}:${SERVER_CUTOFF}`);
    });
    await session.enter("user", CUTOFF + 1000, api);
    expect(getCutoff).toHaveBeenCalledTimes(1);
    expect(reset).toHaveBeenCalledWith(SERVER_CUTOFF);
  });
});
