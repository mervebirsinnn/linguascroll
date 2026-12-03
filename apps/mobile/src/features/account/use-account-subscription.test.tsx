import { AppState, Platform } from "react-native";
import { act, renderHook, waitFor } from "@testing-library/react-native";
import { resetAccessEventsForTests, subscribeToAccessVerified } from "../subscription/access-events";
import { useAccountSubscription } from "./use-account-subscription";
const mockRefresh = jest.fn();
const mockRestore = jest.fn();
const mockInitialize = jest.fn();
const mockManage = jest.fn();
jest.mock("@sentry/react-native", () => ({ captureException: jest.fn() }));
jest.mock("../subscription/api/fetch-subscription-overview", () => ({ fetchSubscriptionOverview: () => mockRefresh() }));
jest.mock("../subscription/purchases-gateway", () => ({ initializePurchases: (...args: unknown[]) => mockInitialize(...args), restoreAndCheck: () => mockRestore(), openSubscriptionManagement: () => mockManage() }));
beforeEach(() => {
  jest.clearAllMocks();
  jest.replaceProperty(Platform, "OS", "android");
  mockRefresh.mockResolvedValue({ verification: "verified", subscription: { active: false } });
  mockInitialize.mockResolvedValue(true);
  mockRestore.mockResolvedValue(true);
  mockManage.mockResolvedValue(undefined);
});
it("SDK aktif dese bile backend reddedince Premium göstermez", async () => {
  const { result } = await renderHook(() => useAccountSubscription("one", false));
  await waitFor(() => expect(result.current.status).toBe("inactive"));
  await act(async () => { await result.current.restore(); });
  expect(mockInitialize).toHaveBeenCalledWith("one");
  expect(mockRestore).toHaveBeenCalledTimes(1);
  expect(result.current.status).toBe("inactive");
});
it("eski hesabın geciken yanıtı yeni hesabın durumunu değiştirmez", async () => {
  let finish!: (value: { verification: string; subscription: { active: boolean } }) => void;
  mockRefresh.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  const { result, rerender } = await renderHook<ReturnType<typeof useAccountSubscription>, { userId: string }>(({ userId }) => useAccountSubscription(userId, false), { initialProps: { userId: "one" } });
  await rerender({ userId: "two" });
  await waitFor(() => expect(result.current.status).toBe("inactive"));
  await act(async () => { finish({ verification: "verified", subscription: { active: true } }); });
  expect(result.current.status).toBe("inactive");
});
it("geri yükleme sürerken ikinci istek başlatılmaz", async () => {
  let finish!: (value: boolean) => void;
  mockRestore.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  const { result } = await renderHook(() => useAccountSubscription("one", false));
  await waitFor(() => expect(result.current.status).toBe("inactive"));
  let pending!: Promise<void>;
  await act(async () => { pending = result.current.restore(); await result.current.restore(); });
  expect(mockRestore).toHaveBeenCalledTimes(1);
  await act(async () => { finish(true); await pending; });
});
it("başlangıç kontrolü sürerken mağazayı açmak durum yanıtını kaybettirmez", async () => {
  let finish!: (value: { verification: string; subscription: { active: boolean } }) => void;
  mockRefresh.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  const { result } = await renderHook(() => useAccountSubscription("one", false));
  await act(async () => { await result.current.manage(); });
  await act(async () => { finish({ verification: "verified", subscription: { active: true } }); });
  expect(result.current.status).toBe("active");
});
it("sunucunun doğruladığı abonelik sonucu okuma pratiğine erişim olayı olur; doğrulanamayan (unknown) sonuç olay olmaz", async () => {
  resetAccessEventsForTests();
  const seen: boolean[] = [];
  subscribeToAccessVerified("one", (active) => seen.push(active));
  mockRefresh.mockResolvedValueOnce({ verification: "unavailable", subscription: null });
  const { result } = await renderHook(() => useAccountSubscription("one", false));
  await waitFor(() => expect(result.current.status).toBe("unknown"));
  expect(seen).toEqual([]);

  mockRefresh.mockResolvedValueOnce({ verification: "verified", subscription: { active: true } });
  await act(async () => { await result.current.refresh(); });
  mockRefresh.mockResolvedValueOnce({ verification: "verified", subscription: { active: true } });
  await act(async () => { await result.current.refresh(); }); // her doğrulanmış sonuç iletilir; gerekliliği tüketici karar verir
  mockRefresh.mockResolvedValueOnce({ verification: "verified", subscription: { active: false } });
  await act(async () => { await result.current.refresh(); });

  expect(seen).toEqual([true, true, false]);
});
it("A hesabında başlayan abonelik doğrulaması B'ye geçildikten sonra tamamlanırsa ne A'ya ne B'ye erişim olayı olur", async () => {
  resetAccessEventsForTests();
  const seenA: boolean[] = [];
  const seenB: boolean[] = [];
  subscribeToAccessVerified("A", (active) => seenA.push(active));
  subscribeToAccessVerified("B", (active) => seenB.push(active));
  let finishA!: (value: { verification: string; subscription: { active: boolean } }) => void;
  mockRefresh.mockReturnValueOnce(new Promise((resolve) => { finishA = resolve; }));
  mockRefresh.mockResolvedValueOnce({ verification: "verified", subscription: { active: false } });
  const { result, rerender } = await renderHook<ReturnType<typeof useAccountSubscription>, { userId: string }>(({ userId }) => useAccountSubscription(userId, false), { initialProps: { userId: "A" } });

  await rerender({ userId: "B" });
  await waitFor(() => expect(result.current.status).toBe("inactive"));
  await act(async () => { finishA({ verification: "verified", subscription: { active: true } }); });

  expect(seenA).toEqual([]); // geç gelen A sonucu hiçbir yere yayınlanmadı
  expect(seenB).toEqual([false]); // yalnız B'nin KENDİ doğrulanmış sonucu, B'ye
});

afterEach(() => jest.restoreAllMocks());

it("iOS yönetim sayfası AppState olmadan kapanınca sunucudan doğrular; iptal varsaymaz", async () => {
  jest.replaceProperty(Platform, "OS", "ios");
  let dismiss!: () => void;
  mockManage.mockReturnValueOnce(new Promise<void>((resolve) => { dismiss = resolve; }));
  mockRefresh.mockResolvedValue({ verification: "verified", subscription: { active: true } });
  const { result } = await renderHook(() => useAccountSubscription("one", false));
  await waitFor(() => expect(result.current.status).toBe("active"));
  let pending!: Promise<void>;
  await act(async () => { pending = result.current.manage(); });
  expect(result.current.action).toBe("managing");
  expect(mockRefresh).toHaveBeenCalledTimes(1);
  await act(async () => { dismiss(); await pending; });
  await waitFor(() => expect(mockRefresh).toHaveBeenCalledTimes(2));
  expect(result.current.status).toBe("active");
  expect(result.current.notice).toBeNull();
});

it("iOS yönetimi kapanmadan hesap değişirse eski işlem yeni hesabı yenilemez", async () => {
  jest.replaceProperty(Platform, "OS", "ios");
  let dismiss!: () => void;
  mockManage.mockReturnValueOnce(new Promise<void>((resolve) => { dismiss = resolve; }));
  const { result, rerender } = await renderHook<ReturnType<typeof useAccountSubscription>, { userId: string }>(
    ({ userId }) => useAccountSubscription(userId, false), { initialProps: { userId: "one" } },
  );
  await waitFor(() => expect(result.current.status).toBe("inactive"));
  let pending!: Promise<void>;
  await act(async () => { pending = result.current.manage(); });
  await rerender({ userId: "two" });
  await waitFor(() => expect(mockRefresh).toHaveBeenCalledTimes(2));
  await act(async () => { dismiss(); await pending; });
  expect(mockRefresh).toHaveBeenCalledTimes(2);
  expect(result.current.status).toBe("inactive");
});

it("Android harici mağaza açılması değil uygulamaya dönüş sunucu yenilemesini tetikler", async () => {
  const listenerSpy = jest.spyOn(AppState, "addEventListener");
  const { result } = await renderHook(() => useAccountSubscription("one", false));
  await waitFor(() => expect(result.current.status).toBe("inactive"));
  await act(async () => { await result.current.manage(); });
  expect(mockRefresh).toHaveBeenCalledTimes(1);
  mockRefresh.mockResolvedValueOnce({ verification: "verified", subscription: { active: true } });
  const listener = listenerSpy.mock.calls[listenerSpy.mock.calls.length - 1]?.[1];
  await act(async () => { listener?.("active"); });
  await waitFor(() => expect(result.current.status).toBe("active"));
  expect(mockRefresh).toHaveBeenCalledTimes(2);
});

it("iOS yönetiminden sonraki doğrulama hatası iptal başarısı göstermez", async () => {
  jest.replaceProperty(Platform, "OS", "ios");
  const { result } = await renderHook(() => useAccountSubscription("one", false));
  await waitFor(() => expect(result.current.status).toBe("inactive"));
  mockRefresh.mockRejectedValueOnce(new Error("offline"));
  await act(async () => { await result.current.manage(); });
  await waitFor(() => expect(result.current.status).toBe("unknown"));
  expect(result.current.notice).toBe("Abonelik doğrulanamadı. Bağlantını kontrol edip tekrar dene.");
});
it("iOS yerel yönetim hatasında normal Apple hesabı ayarlarına yönlendirmez", async () => {
  jest.replaceProperty(Platform, "OS", "ios");
  const { result } = await renderHook(() => useAccountSubscription("one", false));
  await waitFor(() => expect(result.current.status).toBe("inactive"));
  mockManage.mockRejectedValueOnce(new Error("native management unavailable"));
  await act(async () => { await result.current.manage(); });
  expect(result.current.notice).toBe("Abonelik yönetimi açılamadı. Lütfen tekrar dene.");
  expect(result.current.status).toBe("inactive");
  expect(mockRefresh).toHaveBeenCalledTimes(1);
});

it("iOS AppState dönüşü ve yerel sayfa kapanışı tek doğrulamaya birleşir", async () => {
  jest.replaceProperty(Platform, "OS", "ios");
  const listenerSpy = jest.spyOn(AppState, "addEventListener");
  let dismiss!: () => void;
  mockManage.mockReturnValueOnce(new Promise<void>((resolve) => { dismiss = resolve; }));
  const { result } = await renderHook(() => useAccountSubscription("one", false));
  await waitFor(() => expect(result.current.status).toBe("inactive"));
  let pending!: Promise<void>;
  await act(async () => { pending = result.current.manage(); });
  const listener = listenerSpy.mock.calls[listenerSpy.mock.calls.length - 1]?.[1];
  await act(async () => { listener?.("active"); });
  expect(mockRefresh).toHaveBeenCalledTimes(1);
  await act(async () => { dismiss(); await pending; });
  await waitFor(() => expect(mockRefresh).toHaveBeenCalledTimes(2));
  await act(async () => { listener?.("active"); });
  expect(mockRefresh).toHaveBeenCalledTimes(2);
});