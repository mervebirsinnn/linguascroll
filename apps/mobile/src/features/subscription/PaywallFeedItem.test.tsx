import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import type { AccountLinkControl } from "../identity/auth-state";
import { resetAccessEventsForTests, subscribeToAccessVerified } from "./access-events";
import { PaywallFeedItem } from "./PaywallFeedItem";
import type { PaywallPackage } from "./paywall-model";

/* SDK adaptörü ve Sentry mock'lanıyor — burada doğrulanan: ekranın durumlara göre doğru metinleri
   gösterdiği, seçimin/CTA'nın doğru paketle çalıştığı ve başarılı satın almada feed'in yenilendiği.
   Gerçek ödeme akışı sadece gerçek cihazda/Play test kanalında doğrulanabilir. */

jest.mock("@sentry/react-native", () => ({ captureException: jest.fn(), addBreadcrumb: jest.fn() }));

const USER_ID = "00000000-0000-4000-8000-000000000001";

// 2026-10-27 — backend doğrulaması (POST /subscriptions/refresh) mock'lanıyor: erişim SDK sonucuyla
// değil, backend'in `active: true` yanıtıyla açılmalı.
const mockRefreshSubscription = jest.fn();
jest.mock("./api/refresh-subscription", () => ({
  refreshSubscription: (...args: unknown[]) => mockRefreshSubscription(...args),
}));

const mockFetchPackages = jest.fn();
const mockCurrentSubscription = jest.fn();
const mockPurchase = jest.fn();
let mockPurchaseUpdate: (() => void) | null = null;
const mockRestore = jest.fn();
jest.mock("./purchases-gateway", () => ({
  hasCurrentSubscription: (...args: unknown[]) => mockCurrentSubscription(...args),
  subscribeToPurchaseUpdates: (callback: () => void) => { mockPurchaseUpdate = callback; return () => {}; },
  initializePurchases: jest.fn().mockResolvedValue(true),
  fetchPaywallPackages: (...args: unknown[]) => mockFetchPackages(...args),
  purchasePackageById: (...args: unknown[]) => mockPurchase(...args),
  restoreAndCheck: (...args: unknown[]) => mockRestore(...args),
}));

// 2026-11-20 — iOS yayını: mağaza adı testte değiştirilebilir (jest-expo varsayılan platformu iOS; mevcut testler
// Google Play metnini doğruluyor, iOS testleri "App Store"a geçiriyor). Sign in with Apple native görünümü Jest'te
// yok — aynı props sözleşmesini (onPress, disabled) taşıyan bir test dublörüyle değiştiriliyor.
let mockStoreName: "App Store" | "Google Play" = "Google Play";
jest.mock("./store-name", () => ({
  get STORE_NAME() {
    return mockStoreName;
  },
}));
jest.mock("../identity/AppleSignInButton", () => {
  const { Pressable, Text } = jest.requireActual<typeof import("react-native")>("react-native");
  return {
    AppleSignInButton: ({ onPress, disabled, busy }: { onPress: () => void; disabled: boolean; busy?: boolean }) => (
      <Pressable onPress={onPress} disabled={disabled} accessibilityRole="button" accessibilityState={{ disabled, busy: busy === true }}><Text>Apple ile devam et</Text>{busy ? <Text>apple-busy</Text> : null}</Pressable>
    ),
  };
});
jest.mock("../../shared/app-links", () => ({
  APP_LINKS: { privacy: "https://looplish.app/privacy", terms: "https://looplish.app/terms", support: null },
  openAppLink: jest.fn(),
}));

const annual: PaywallPackage = { id: "annual", kind: "annual", title: "Yıllık", priceString: "₺600", periodLabel: "yıl", trialLabel: "7 gün ücretsiz", trialPeriod: "7 gün", savingsPercent: 50 };
const monthly: PaywallPackage = { id: "monthly", kind: "monthly", title: "Aylık", priceString: "₺100", periodLabel: "ay", trialLabel: null, trialPeriod: null, savingsPercent: null };

// Google hesabı bağlı kullanıcı (mevcut satın alma testleri) ve 2026-10-28 misafir kullanıcı.
const LINKED: AccountLinkControl = { isAnonymous: false, linking: false, notice: null, onLinkAccount: () => {} };
function guestAccount(overrides: Partial<AccountLinkControl> = {}): AccountLinkControl {
  return { isAnonymous: true, linking: false, notice: null, onLinkAccount: jest.fn(), ...overrides };
}

// Dosyadaki İLK render RN modüllerinin soğuk yüklenmesini ödüyor (Feed.test.tsx ile aynı bulgu):
// tam suite yük altında ilk test 5 sn varsayılanı aştı, tek başına 8 sn'de 13/13 geçti.
jest.setTimeout(60_000);

beforeEach(() => {
  jest.clearAllMocks();
  mockStoreName = "Google Play";
  mockRefreshSubscription.mockResolvedValue({ active: true });
  mockCurrentSubscription.mockResolvedValue(false);
});

describe("PaywallFeedItem", () => {
  it("Gramer Pratiği için aboneliği açıklar ve ilgisiz ücretsiz video butonunu göstermez", async () => {
    mockFetchPackages.mockResolvedValueOnce([annual]);
    await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={LINKED} onUnlocked={jest.fn()} reason="grammar" />);
    expect(screen.getByText("GRAMER PRATİĞİ · PREMIUM")).toBeTruthy();
    expect(screen.getByText(/Gramer Pratiği abonelikle açılır/)).toBeTruthy();
    expect(screen.queryByText("Ücretsiz videoları tekrar izle")).toBeNull();
    expect(await screen.findByText("7 gün ücretsiz dene")).toBeTruthy();
  });

  it("ücretsiz seçkiyi yeniden açmak satın alma başlatmaz", async () => {
    const replay = jest.fn();
    await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={LINKED} onUnlocked={jest.fn()} onReplayFreeVideos={replay} />);
    await fireEvent.press(screen.getByText("Ücretsiz videoları tekrar izle"));
    expect(replay).toHaveBeenCalledTimes(1);
    expect(mockPurchase).not.toHaveBeenCalled();
  });

  it("paketler yüklenene kadar 'Yükleniyor…', hata olursa anlaşılır bir mesaj gösterir", async () => {
    mockFetchPackages.mockRejectedValueOnce(new Error("anahtar yok"));
    await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={LINKED} onUnlocked={jest.fn()} />);

    expect(await screen.findByText(/Abonelik seçenekleri şu an yüklenemedi/)).toBeTruthy();
    // Limit bilgisi ve başlık, paketler olmasa da görünür — kullanıcı kırık bir ekran görmez.
    expect(screen.getByText(/10 ücretsiz videoyu tekrar izleyebilirsin/)).toBeTruthy();
  });

  it("yükleme başarısız olursa kullanıcı seçenekleri yeniden yükleyebilir", async () => {
    mockFetchPackages.mockRejectedValueOnce(new Error("ağ")).mockResolvedValueOnce([annual]);
    await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={LINKED} onUnlocked={jest.fn()} />);
    await fireEvent.press(await screen.findByText("Seçenekleri yeniden yükle"));
    expect(await screen.findByText("7 gün ücretsiz dene")).toBeTruthy();
    expect(mockFetchPackages).toHaveBeenCalledTimes(2);
  });

  it("yıllık paket varsayılan seçili: 7 günlük deneme CTA'sı, gerçek tasarruf rozeti ve yasal metin görünür", async () => {
    mockFetchPackages.mockResolvedValueOnce([annual, monthly]);
    await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={LINKED} onUnlocked={jest.fn()} />);

    expect(await screen.findByText("7 gün ücretsiz dene")).toBeTruthy();
    expect(screen.getByText("%50 tasarruf")).toBeTruthy();
    expect(screen.getByText("Premium’u 7 gün ücretsiz dene")).toBeTruthy();
    expect(screen.getByText(/Deneme boyunca.*Ardından ₺600 \/ yıl/)).toBeTruthy();
    expect(screen.getByText(/^İlk 7 gün ücretsiz\. 7 gün içinde iptal edersen hiçbir ücret ödemezsin\. İptal etmezsen deneme bitince ₺600 \/ yıl/)).toBeTruthy();
    expect(screen.getByText("Satın alımları geri yükle")).toBeTruthy();
  });

  describe("misafir (girişsiz) kullanıcı — 2026-10-28", () => {
    it("fiyat ve 7 gün iptal metni girişten ÖNCE görünür; ana buton 'Google ile devam et', satın alma başlatılamaz", async () => {
      const account = guestAccount();
      mockFetchPackages.mockResolvedValueOnce([annual, monthly]);
      await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={account} onUnlocked={jest.fn()} />);

      expect(await screen.findByText("₺600 / yıl")).toBeTruthy();
      expect(screen.getByText(/7 gün içinde iptal edersen hiçbir ücret ödemezsin/)).toBeTruthy();
      expect(screen.queryByText("7 gün ücretsiz dene")).toBeNull();
      expect(screen.queryByText("Satın alımları geri yükle")).toBeNull();

      await fireEvent.press(screen.getByText("Google ile devam et"));
      expect(account.onLinkAccount).toHaveBeenCalledTimes(1);
      expect(mockPurchase).not.toHaveBeenCalled();
    });

    it("bağlama sürerken buton pasif; bağlama hatası bildirimi gösterilir", async () => {
      mockFetchPackages.mockResolvedValue([annual]);
      await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={guestAccount({ linking: true })} onUnlocked={jest.fn()} />);
      expect(await screen.findByText("₺600 / yıl")).toBeTruthy();
      expect(screen.queryByText("Google ile devam et")).toBeNull(); // yerinde bekleme göstergesi (ActivityIndicator)

      await render(
        <PaywallFeedItem height={800} width={400} userId={USER_ID} account={guestAccount({ notice: "Google ile giriş yapılamadı." })} onUnlocked={jest.fn()} />,
      );
      expect(await screen.findByText("Google ile giriş yapılamadı.")).toBeTruthy();
    });

    it("hesap bağlanınca (account değişir) aynı ekranda buton satın almaya döner", async () => {
      mockFetchPackages.mockResolvedValueOnce([annual]);
      mockPurchase.mockResolvedValueOnce("cancelled");
      const view = await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={guestAccount()} onUnlocked={jest.fn()} />);
      expect(await screen.findByText("Google ile devam et")).toBeTruthy();

      await view.rerender(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={LINKED} onUnlocked={jest.fn()} />);
      await fireEvent.press(await screen.findByText("7 gün ücretsiz dene"));
      await waitFor(() => expect(mockPurchase).toHaveBeenCalledWith("annual", USER_ID));
    });
  });

  it("aylık pakete geçince CTA 'Abone ol' olur ve satın alma SEÇİLİ paketle başlar", async () => {
    mockFetchPackages.mockResolvedValueOnce([annual, monthly]);
    mockPurchase.mockResolvedValueOnce("cancelled");
    await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={LINKED} onUnlocked={jest.fn()} />);

    await fireEvent.press(await screen.findByText("Aylık"));
    expect(screen.queryByText("Premium’u 7 gün ücretsiz dene")).toBeNull();
    await fireEvent.press(await screen.findByText("Abone ol"));

    await waitFor(() => expect(mockPurchase).toHaveBeenCalledWith("monthly", USER_ID));
  });

  it("satın alma başarılı ama backend aboneliği doğrulayamazsa erişim açılmaz; 'Tekrar dene' doğrulayınca açılır", async () => {
    const onUnlocked = jest.fn();
    mockFetchPackages.mockResolvedValueOnce([annual]);
    mockPurchase.mockResolvedValueOnce("purchased");
    mockRefreshSubscription.mockResolvedValueOnce({ active: false }).mockResolvedValueOnce({ active: false }).mockResolvedValueOnce({ active: false }).mockResolvedValueOnce({ active: true });
    await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={LINKED} onUnlocked={onUnlocked} />);

    await fireEvent.press(await screen.findByText("7 gün ücretsiz dene"));
    expect(await screen.findByText(/aboneliğin henüz doğrulanamadı/, {}, { timeout: 6000 })).toBeTruthy();
    expect(onUnlocked).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByText("Tekrar dene"));
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledTimes(1));
    expect(mockRefreshSubscription).toHaveBeenCalledTimes(4); // kimlik token'da — userId gönderilmez
  });

  it("doğrulama isteği ağ hatası verirse de erişim açılmaz ve yeniden deneme sunulur", async () => {
    const onUnlocked = jest.fn();
    mockFetchPackages.mockResolvedValueOnce([annual]);
    mockPurchase.mockResolvedValueOnce("purchased");
    mockRefreshSubscription.mockRejectedValue(new Error("ağ"));
    await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={LINKED} onUnlocked={onUnlocked} />);

    await fireEvent.press(await screen.findByText("7 gün ücretsiz dene"));
    expect(await screen.findByText("Tekrar dene", {}, { timeout: 6000 })).toBeTruthy();
    expect(onUnlocked).not.toHaveBeenCalled();
  });

  it("başarılı satın alma backend'de doğrulanınca onUnlocked (feed yenileme) çağrılır", async () => {
    const onUnlocked = jest.fn();
    mockFetchPackages.mockResolvedValueOnce([annual]);
    mockPurchase.mockResolvedValueOnce("purchased");
    await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={LINKED} onUnlocked={onUnlocked} />);

    await fireEvent.press(await screen.findByText("7 gün ücretsiz dene"));

    await waitFor(() => expect(onUnlocked).toHaveBeenCalledTimes(1));
  });

  it("kullanıcı iptal ederse onUnlocked çağrılmaz ve hata mesajı gösterilmez", async () => {
    const onUnlocked = jest.fn();
    mockFetchPackages.mockResolvedValueOnce([annual]);
    mockPurchase.mockResolvedValueOnce("cancelled");
    await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={LINKED} onUnlocked={onUnlocked} />);

    await fireEvent.press(await screen.findByText("7 gün ücretsiz dene"));

    await waitFor(() => expect(mockPurchase).toHaveBeenCalled());
    expect(onUnlocked).not.toHaveBeenCalled();
    expect(mockRefreshSubscription).not.toHaveBeenCalled();
    expect(screen.queryByText(/tamamlanamadı/)).toBeNull();
  });

  it("satın alma hatasında anlaşılır bir mesaj gösterir ve onUnlocked çağrılmaz", async () => {
    const onUnlocked = jest.fn();
    mockFetchPackages.mockResolvedValueOnce([annual]);
    mockPurchase.mockRejectedValueOnce(new Error("ağ hatası"));
    await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={LINKED} onUnlocked={onUnlocked} />);

    await fireEvent.press(await screen.findByText("7 gün ücretsiz dene"));

    expect(await screen.findByText("Satın alma tamamlanamadı. Tekrar dene.")).toBeTruthy();
    expect(onUnlocked).not.toHaveBeenCalled();
  });

  it("geri yüklemede aktif abonelik yoksa bilgi mesajı, varsa onUnlocked", async () => {
    const onUnlocked = jest.fn();
    mockFetchPackages.mockResolvedValue([annual]);
    mockRestore.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    mockRefreshSubscription.mockResolvedValueOnce({ active: false }).mockResolvedValueOnce({ active: true });
    await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={LINKED} onUnlocked={onUnlocked} />);

    await fireEvent.press(await screen.findByText("Satın alımları geri yükle"));
    expect(await screen.findByText("Bu hesapta geri yüklenecek aktif bir abonelik bulunamadı.")).toBeTruthy();
    expect(onUnlocked).not.toHaveBeenCalled();

    await fireEvent.press(await screen.findByText("Satın alımları geri yükle"));
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledTimes(1));
  });

  it("dikey ScrollView içermez (FlatList'in dikey sayfa kaydırmasıyla çakışmasın)", async () => {
    mockFetchPackages.mockResolvedValueOnce([annual, monthly]);
    await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={LINKED} onUnlocked={jest.fn()} />);
    await screen.findByText("7 gün ücretsiz dene");

    expect(JSON.stringify(screen.toJSON())).not.toContain("RCTScrollView");
  });
});

it("bekleyen ödeme ikinci satın almayı engeller, SDK güncellemesi backend üzerinden açar", async () => {
  const onUnlocked = jest.fn();
  mockFetchPackages.mockResolvedValueOnce([annual]); mockPurchase.mockResolvedValueOnce("pending");
  await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={LINKED} onUnlocked={onUnlocked} />);
  await fireEvent.press(await screen.findByText("7 gün ücretsiz dene"));
  expect(await screen.findByText(/Ödemen onay bekliyor/)).toBeTruthy();
  expect(screen.getByText("Aboneliği doğrula")).toBeTruthy();
  expect(mockPurchase).toHaveBeenCalledTimes(1); expect(onUnlocked).not.toHaveBeenCalled();
  await act(async () => { mockPurchaseUpdate?.(); });
  await waitFor(() => expect(onUnlocked).toHaveBeenCalledTimes(1));
});
it("satın alma devam ederken çift dokunuş yalnızca bir mağaza işlemi başlatır", async () => {
  let finish!: (outcome: string) => void;
  mockFetchPackages.mockResolvedValueOnce([annual]); mockPurchase.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={LINKED} onUnlocked={jest.fn()} />);
  await fireEvent.press(await screen.findByText("7 gün ücretsiz dene"));
  await fireEvent.press(screen.getByText("Google Play açılıyor…"));
  expect(mockPurchase).toHaveBeenCalledTimes(1);
  await act(async () => { finish("cancelled"); }); await waitFor(() => expect(screen.getByText("7 gün ücretsiz dene")).toBeTruthy());
});

it("zaten aboneliği olan kullanıcının satın alması geri yüklenir ve backend onayıyla akış açılır", async () => {
  const onUnlocked = jest.fn();
  mockFetchPackages.mockResolvedValueOnce([annual]);
  mockPurchase.mockResolvedValueOnce("already-owned"); mockRestore.mockResolvedValueOnce(true);
  await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={LINKED} onUnlocked={onUnlocked} />);
  await fireEvent.press(await screen.findByText("7 gün ücretsiz dene"));
  await waitFor(() => expect(onUnlocked).toHaveBeenCalledTimes(1));
  expect(mockRestore).toHaveBeenCalledWith(USER_ID);
  expect(mockPurchase).toHaveBeenCalledTimes(1);
});
it("paywall yeniden açılınca mevcut Premium yeni ödeme istenmeden doğrulanır", async () => {
  const onUnlocked = jest.fn(); mockCurrentSubscription.mockResolvedValueOnce(true);
  mockFetchPackages.mockResolvedValueOnce([annual]);
  await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={LINKED} onUnlocked={onUnlocked} />);
  await waitFor(() => expect(onUnlocked).toHaveBeenCalledTimes(1));
  expect(mockPurchase).not.toHaveBeenCalled(); expect(mockRestore).not.toHaveBeenCalled();
});
it("mağaza kaydı backend'e gecikmeli ulaşınca kısa yeniden deneme akışı açar", async () => {
  const onUnlocked = jest.fn(); mockFetchPackages.mockResolvedValueOnce([annual]);
  mockPurchase.mockResolvedValueOnce("purchased");
  mockRefreshSubscription.mockResolvedValueOnce({ active: false }).mockResolvedValueOnce({ active: true });
  await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={LINKED} onUnlocked={onUnlocked} />);
  await fireEvent.press(await screen.findByText("7 gün ücretsiz dene"));
  await waitFor(() => expect(onUnlocked).toHaveBeenCalledTimes(1), { timeout: 4000 });
  expect(mockRefreshSubscription).toHaveBeenCalledTimes(2);
});

// Okuma pratiği entegrasyonu: sunucunun doğruladığı erişim, passages'a access-events ile iletilir (satın alma ve restore yolları).
describe("PaywallFeedItem → okuma pratiği erişim olayı", () => {
  beforeEach(() => resetAccessEventsForTests());

  it("satın alma backend'de doğrulanınca (active:true) kullanıcı için erişim olayı yayınlanır", async () => {
    const seen: boolean[] = [];
    subscribeToAccessVerified(USER_ID, (active) => seen.push(active));
    mockFetchPackages.mockResolvedValueOnce([annual]);
    mockPurchase.mockResolvedValueOnce("purchased");
    await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={LINKED} onUnlocked={jest.fn()} />);

    await fireEvent.press(await screen.findByText("7 gün ücretsiz dene"));

    await waitFor(() => expect(seen).toEqual([true]));
  });

  it("doğrulama başarısız (ağ hatası) olursa olay YAYINLANMAZ: belirsizlik içeriği açmak/silmek için gerekçe değil", async () => {
    const seen: boolean[] = [];
    subscribeToAccessVerified(USER_ID, (active) => seen.push(active));
    mockFetchPackages.mockResolvedValueOnce([annual]);
    mockPurchase.mockResolvedValueOnce("purchased");
    mockRefreshSubscription.mockRejectedValue(new Error("network"));
    await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={LINKED} onUnlocked={jest.fn()} />);

    await fireEvent.press(await screen.findByText("7 gün ücretsiz dene"));
    await waitFor(() => expect(mockRefreshSubscription).toHaveBeenCalled());

    expect(seen).toEqual([]);
  });

  it("restore: doğrulanmış 'aktif değil' ve ardından 'aktif' sonuçları sırayla olay olur", async () => {
    const seen: boolean[] = [];
    subscribeToAccessVerified(USER_ID, (active) => seen.push(active));
    mockFetchPackages.mockResolvedValue([annual]);
    mockRestore.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    mockRefreshSubscription.mockResolvedValueOnce({ active: false }).mockResolvedValueOnce({ active: true });
    await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={LINKED} onUnlocked={jest.fn()} />);

    await fireEvent.press(await screen.findByText("Satın alımları geri yükle"));
    await screen.findByText("Bu hesapta geri yüklenecek aktif bir abonelik bulunamadı.");
    await fireEvent.press(await screen.findByText("Satın alımları geri yükle"));

    await waitFor(() => expect(seen).toEqual([false, true]));
  });

  describe("hesap değişimi: olaylar doğrulamayı BAŞLATAN hesaba bağlıdır", () => {
    const USER_B = "00000000-0000-4000-8000-000000000002";

    it("A hesabında başlayan doğrulama B'ye geçildikten SONRA tamamlanırsa ne A'ya ne B'ye olay olur; B'nin kendi doğrulaması yalnız B'ye gider", async () => {
      const seenA: boolean[] = [];
      const seenB: boolean[] = [];
      subscribeToAccessVerified(USER_ID, (active) => seenA.push(active));
      subscribeToAccessVerified(USER_B, (active) => seenB.push(active));

      let finishA!: (value: { active: boolean }) => void;
      mockFetchPackages.mockResolvedValue([annual]);
      mockPurchase.mockResolvedValue("purchased");
      mockRefreshSubscription.mockReturnValueOnce(new Promise((resolve) => { finishA = resolve; }));

      const view = await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={LINKED} onUnlocked={jest.fn()} />);
      await fireEvent.press(await screen.findByText("7 gün ücretsiz dene"));
      await waitFor(() => expect(mockRefreshSubscription).toHaveBeenCalledTimes(1));

      // Hesap B'ye geçildi; A'nın doğrulaması hâlâ bekliyor.
      mockRefreshSubscription.mockResolvedValue({ active: true });
      await view.rerender(<PaywallFeedItem height={800} width={400} userId={USER_B} account={LINKED} onUnlocked={jest.fn()} />);
      await act(async () => { finishA({ active: true }); });
      expect(seenA).toEqual([]);
      expect(seenB).toEqual([]);

      // B kendi akışını yürütürse olay B'nindir (bayat kapanıştaki A kimliğiyle yayınlanmaz).
      await fireEvent.press(await screen.findByText("7 gün ücretsiz dene"));
      await waitFor(() => expect(seenB).toEqual([true]));
      expect(seenA).toEqual([]);
    });
  });
});

// 2026-11-20 — iOS yayını: Apple Kuralı 4.8 (Google'ın yanında eşit önemde Apple girişi) ve 3.1.2 (mağaza adı,
// otomatik yenileme ve yasal bağlantılar satın alma akışında görünür).
describe("iOS yayını", () => {
  it("onLinkAppleAccount tanımsızsa (Android) Apple butonu hiç görünmez", async () => {
    mockFetchPackages.mockResolvedValueOnce([annual]);
    await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={guestAccount()} onUnlocked={jest.fn()} />);
    expect(await screen.findByText("Google ile devam et")).toBeTruthy();
    expect(screen.queryByText("Apple ile devam et")).toBeNull();
  });

  it("onLinkAppleAccount tanımlıysa Apple butonu Google'ın hemen üstünde görünür ve Apple bağlamayı başlatır", async () => {
    const onLinkAppleAccount = jest.fn();
    const account = guestAccount({ onLinkAppleAccount });
    mockFetchPackages.mockResolvedValueOnce([annual]);
    await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={account} onUnlocked={jest.fn()} />);
    expect(await screen.findByText("Google ile devam et")).toBeTruthy();
    const tree = JSON.stringify(screen.toJSON());
    expect(tree.indexOf("Apple ile devam et")).toBeGreaterThan(-1);
    expect(tree.indexOf("Apple ile devam et")).toBeLessThan(tree.indexOf("Google ile devam et"));

    await fireEvent.press(screen.getByText("Apple ile devam et"));
    expect(onLinkAppleAccount).toHaveBeenCalledTimes(1);
    expect(account.onLinkAccount).not.toHaveBeenCalled();
    expect(mockPurchase).not.toHaveBeenCalled();
  });

  it("bağlama sürerken Apple butonu da Google ile aynı koşulda pasif", async () => {
    const onLinkAppleAccount = jest.fn();
    mockFetchPackages.mockResolvedValueOnce([annual]);
    await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={guestAccount({ linking: true, onLinkAppleAccount })} onUnlocked={jest.fn()} />);
    expect(await screen.findByText("₺600 / yıl")).toBeTruthy();
    await fireEvent.press(screen.getByText("Apple ile devam et"));
    expect(onLinkAppleAccount).not.toHaveBeenCalled();
  });

  it("yükleniyor göstergesi yalnız basılan sağlayıcıda: Apple'da Google etiketi kalır, Google'da Apple göstergesi yok", async () => {
    mockFetchPackages.mockResolvedValue([annual]);
    const view = await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={guestAccount({ linking: true, linkingProvider: "apple", onLinkAppleAccount: jest.fn() })} onUnlocked={jest.fn()} />);
    expect(await screen.findByText("₺600 / yıl")).toBeTruthy();
    expect(screen.getByText("Google ile devam et")).toBeTruthy();
    expect(screen.getByText("apple-busy")).toBeTruthy();
    await view.rerender(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={guestAccount({ linking: true, linkingProvider: "google", onLinkAppleAccount: jest.fn() })} onUnlocked={jest.fn()} />);
    expect(screen.queryByText("Google ile devam et")).toBeNull();
    expect(screen.queryByText("apple-busy")).toBeNull();
  });

  it("hesap bağlıyken Apple butonu gösterilmez (satın alma CTA'sı görünür)", async () => {
    mockFetchPackages.mockResolvedValueOnce([annual]);
    await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={{ ...LINKED, onLinkAppleAccount: jest.fn() }} onUnlocked={jest.fn()} />);
    expect(await screen.findByText("7 gün ücretsiz dene")).toBeTruthy();
    expect(screen.queryByText("Apple ile devam et")).toBeNull();
  });

  it("App Store'da satın alma metinleri mağazayı App Store olarak adlandırır, 24 saat yenileme kuralını yazar; Google Play geçmez", async () => {
    mockStoreName = "App Store";
    let finish!: (outcome: string) => void;
    mockFetchPackages.mockResolvedValueOnce([annual]);
    mockPurchase.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={LINKED} onUnlocked={jest.fn()} />);
    expect(await screen.findByText(/Deneme bitiminden en az 24 saat önce iptal edersen hiçbir ücret ödemezsin/)).toBeTruthy();
    expect(screen.getByText(/otomatik yenilenir\. İptal: Ayarlar › Apple Hesabı › Abonelikler/)).toBeTruthy();
    await fireEvent.press(screen.getByText("7 gün ücretsiz dene"));
    expect(screen.getByText("App Store açılıyor…")).toBeTruthy();
    expect(JSON.stringify(screen.toJSON())).not.toContain("Google Play");
    await act(async () => { finish("cancelled"); });
  });

  it("satın alma ekranında Gizlilik Politikası ve Kullanım Koşulları bağlantıları açıkça adlandırılmış olarak görünür", async () => {
    mockFetchPackages.mockResolvedValueOnce([annual]);
    await render(<PaywallFeedItem height={800} width={400} userId={USER_ID} account={guestAccount()} onUnlocked={jest.fn()} />);
    expect(await screen.findByText("Gizlilik Politikası")).toBeTruthy();
    expect(screen.getByText("Kullanım Koşulları")).toBeTruthy();
  });
});
