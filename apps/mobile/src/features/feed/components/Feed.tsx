import { useRef, useState } from "react";
import {
  FlatList,
  Image,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
  type ViewToken,
} from "react-native";
import type {
  FeedItem,
  FeedPreferences,
  FeedScope,
} from "@linguascroll/shared-types";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { AccountLinkControl } from "../../identity/auth-state";
import { useFeed } from "../hooks/use-feed";
import { useSavedWordIds } from "../hooks/use-saved-word-ids";
import { PaywallFeedItem } from "../../subscription/PaywallFeedItem";
import { FeedListFooter } from "./FeedListFooter";
import { getFeedOccurrenceKey } from "./get-feed-item-key";
import { GatedVideoFeedItem } from "./GatedVideoFeedItem";
import { QuizFeedItem } from "./QuizFeedItem";
import { GuideTip, useFirstVideoGuide } from '../../onboarding/FirstVideoGuide';

// looplish.app'in favicon.svg'siyle AYNI logo (L harfi + oynat üçgeni). react-native-svg
// bağımlılığı eklememek için PNG olarak üretilmiş (bkz. assets/brand-mark.png).
const brandMarkImage = require("../../../../assets/brand-mark.png") as number;

// %90'ı ekranda olan öğe "aktif" kabul edilir. FlatList, bu prop'un render'lar
// arasında referans olarak sabit kalmasını bekler — bu yüzden useRef içinde tutuluyor.
const VIEWABILITY_CONFIG = { itemVisiblePercentThreshold: 90 };

/**
 * Root cause #1 (hızlı repeated scroll'da donma) — item'lar TAM EKRAN
 * (`getItemLayout`: length = height, pagingEnabled) olduğu için VirtualizedList'in
 * "windowSize ekran-yüksekliği birimi" tanımı burada ≈ "item sayısı" ile
 * örtüşüyor. RN'in varsayılanı (windowSize=21) bu yüzden aktif item'ın 10
 * "ekranı" üstü + 10 altı, yani teorik olarak aynı anda 21'e kadar VideoFeedItem
 * (her biri kendi native video player/decoder'ını KOŞULSUZ yaratıyor, bkz.
 * VideoFeedItem.tsx'teki useVideoPlayer çağrısı) mount kalmasına izin veriyordu.
 * Bu üç sabit, "aktif + yakın birkaç komşu" hedefiyle bilinçli olarak dar:
 *  - WINDOW_SIZE=5 → aktif item + ~2 üst + ~2 alt komşu (21'in ~1/4'ü).
 *  - INITIAL_NUM_TO_RENDER=2 → ilk mount'ta boş/beyaz ilk frame olmasın diye
 *    SADECE aktif + bir sonraki item.
 *  - MAX_TO_RENDER_PER_BATCH=2 → hızlı fling sırasında bir batch'te en fazla
 *    2 YENİ item mount olur — çok sayıda player'ın aynı anda/art arda
 *    allocate edilmesini (Candidate #1'in asıl mekanizması) engeller, ama
 *    fling'in kendi hızını YAVAŞLATMAZ (bu sadece kaç item'ın ÖNCEDEN mount
 *    edildiğini sınırlar, scroll'un kendisi native tarafta zaten akıcı).
 * `removeClippedSubviews` BİLİNÇLİ OLARAK eklenmedi: her VideoFeedItem
 * mutlak-konumlu overlay'ler (SubtitleOverlay, vocabularySheet) ve Modal'lar
 * (ExplanationSheet, VocabularyWordSheet) barındırıyor — RN'in kendi
 * dokümantasyonu bu prop'u "bazı durumlarda içerik kaybı bug'ları olabilir"
 * diye işaretliyor; windowSize zaten 21'den 5'e indiği için ek kazancı
 * marjinal, riski ("boş/beyaz frame" hedefiyle DOĞRUDAN çelişen bir bug
 * sınıfı) buna değmiyor.
 */
const WINDOW_SIZE = 5;
const INITIAL_NUM_TO_RENDER = 2;
const MAX_TO_RENDER_PER_BATCH = 2;

// Ürün kararı (2026-11-10): Akış | Animasyon | IELTS sekmeleri kaldırıldı; uygulama doğrudan tek akışla
// açılır ve bütün videolar oradan oynar. Alternatif (sekmeleri gizleyip kategori bazlı akışı silmek) reddedildi:
// useFeed/API zaten `scope` taşıyor, sabit "all" vermek en küçük ve geri alınabilir değişiklik.
// "all" bir ContentCategory/DB değeri değildir, bütün kategoriler anlamına gelen FeedScope'tur.
const FEED_SCOPE: FeedScope = "all";

const EMPTY_FEED_MESSAGE = "Henüz video yok.";
// Görünen ad kararı: bu akış video + gramer sorusu çiftlerinden oluşuyor (tense dışında passive, relative clause, gerund vb. de var);
// "Cabin Crew" yerine "Gramer Pratiği" gösterilir. scope değeri "cabincrew" ve backend kategorisi aynı kalır — yalnızca kullanıcıya görünen metin.
const CABINCREW_TITLE = "Gramer Pratiği";
const EMPTY_CABINCREW_MESSAGE = "Gramer Pratiği videoları henüz yok ya da abonelik gerektiriyor.";

type FeedProps = {
  userId: string;
  /** Chunk 15 — onboarding'in level/topics'i, SADECE ilk session'ı etkiler (bkz. use-feed.ts). */
  preference?: FeedPreferences;
  /**
   * Chunk 16 — Memory ekranına (Saved/Review/Progress) giden TEK giriş noktası.
   * Feed birincil ürün olarak kalıyor (madde 11): bu sadece küçük, isteğe bağlı
   * bir buton — hiçbir şekilde feed akışına zorla bir kesinti olarak enjekte
   * edilmiyor.
   */
  onOpenMemory: () => void;
  /**
   * Okuma / Paragraf Pratiği ekranına giden giriş (Memory ile AYNI desen: küçük, isteğe bağlı bir buton; feed akışına kesinti
   * olarak enjekte edilmez). Verilmezse buton çizilmez (eski çağıranlar/testler etkilenmez).
   */
  onOpenPassages?: () => void;
  /** Cabin Crew akışına giriş (ana akıştan izole kategori). Verilmezse buton çizilmez. */
  onOpenCabinCrew?: () => void;
  /** Hangi içerik kümesi (varsayılan "all" = ana akış). "cabincrew" ayrı bir akıştır ve ana akıştan geri dönüş düğmesi gösterir. */
  scope?: FeedScope;
  /** Ana akıştan farklı bir scope'ta (Cabin Crew) ana akışa dönüş. */
  onBack?: () => void;
  /** 2026-10-28 — misafir/hesaplı durum ve paywall'daki "Google ile devam et" (bkz. PaywallFeedItem). */
  account: AccountLinkControl;
};

export function Feed(props: FeedProps) {
  const guide = useFirstVideoGuide();
  const scope = props.scope ?? FEED_SCOPE;
  const insets = useSafeAreaInsets();
  const [viewport, setViewport] = useState({ height: 0, width: 0 });
  return (
    <View style={styles.root}>
      <View style={[styles.header, { paddingTop: insets.top + 12 }]}>
        <View style={styles.headerRow}>
          <View style={styles.brandGroup}>
            <Image source={brandMarkImage} style={styles.brandMark} accessibilityLabel="Looplish" />
            <Text style={styles.brand}>{scope === "cabincrew" ? CABINCREW_TITLE : "Looplish"}</Text>
          </View>
          <View style={styles.headerActions}>
            {scope === "cabincrew" ? (
              <Pressable style={styles.memoryButton} onPress={props.onBack} accessibilityRole="button">
                <Text style={styles.memoryButtonText}>‹ Akış</Text>
              </Pressable>
            ) : null}
            {scope !== "cabincrew" && props.onOpenCabinCrew ? (
              <Pressable style={styles.memoryButton} onPress={props.onOpenCabinCrew} accessibilityRole="button">
                <Text style={styles.memoryButtonText}>{CABINCREW_TITLE}</Text>
              </Pressable>
            ) : null}
            {scope !== "cabincrew" && props.onOpenPassages ? (
              <Pressable
                style={styles.memoryButton}
                onPress={props.onOpenPassages}
                accessibilityRole="button"
              >
                <Text style={styles.memoryButtonText}>Okuma</Text>
              </Pressable>
            ) : null}
            {scope !== "cabincrew" ? (
              <Pressable
                style={styles.memoryButton}
                onPress={() => { if (guide.step === 'memory') guide.act('memory'); else if (!['waiting', 'done', 'account'].includes(guide.step)) guide.act('skip'); props.onOpenMemory(); }}
                accessibilityRole="button"
              >
                <Text style={styles.memoryButtonText}>Kelimelerim</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
        {scope === 'all' && <GuideTip steps={['memory']} />}
      </View>
      {/* Bölüm değişince bütün oyuncular/istek state'i unmount olur; eski response yeni akışa eklenemez. */}
      {/* Gerçek layout ölçülür: Android sistem çubukları ve büyük yazı ayarı sabit ekran hesabını bozmaz. */}
      <View
        style={styles.root}
        onLayout={({ nativeEvent: { layout } }) =>
          setViewport({ height: layout.height, width: layout.width })
        }
      >
        {viewport.height > 0 && viewport.width > 0 && (
          <FeedContent
            key={`${props.userId}:${scope}:${viewport.height}:${viewport.width}`}
            {...props}
            scope={scope}
            height={viewport.height}
            width={viewport.width}
          />
        )}
      </View>
    </View>
  );
}

function FeedContent({
  userId,
  preference,
  account,
  scope,
  height,
  width,
}: FeedProps & { scope: FeedScope; height: number; width: number }) {
  const {
    state: feedState,
    loadMore,
    refresh,
  } = useFeed(userId, preference, scope);

  // Tek ölçüm kaynağı: hem FlatList'in paging hesabı (getItemLayout) hem de her
  // item'ın gerçek render boyutu buradan, tek yerden besleniyor.
  // height/width, parent View onLayout ölçümünden gelir; tahmini header çıkarımı yapılmaz.

  // Kullanıcının kaydırarak seçtiği item'ın key'i (bkz. getFeedItemKey — FeedItem
  // nested olduğu için düz bir "id" alanı yok). Kaydırma henüz başlamadıysa null
  // kalır — bu durumda ilk item, render sırasında varsayılan olarak aktif sayılır.
  const [activeItemKey, setActiveItemKey] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);

  // "Feed'i yenile" footer'dan veya ilk item'da pull-to-refresh ile
  // tetikleniyor. Yeni session items'a yazılsa bile FlatList kendi scroll pozisyonunu
  // otomatik SIFIRLAMIYOR. Bu yüzden refresh GERÇEKTEN başarılı olduğunda listeyi
  // elle başa (offset 0) kaydırıyoruz — aksi halde kullanıcı hâlâ footer'da kalır
  // ve "yenile hiçbir şey yapmadı" izlenimi oluşur (gerçek kullanıcı raporu).
  // `activeItemKey`'i de sıfırlıyoruz ki "aktif" (oynatılan) video da yeni
  // session'ın ilk item'ıyla tutarlı olsun — FlatList'in kendi
  // onViewableItemsChanged'i scroll bitene kadar henüz tetiklenmemiş olabilir.
  const flatListRef = useRef<FlatList>(null);

  function handleRefresh(): void {
    if (feedState.status === "success" && feedState.isLoadingMore) return;
    setIsRefreshing(true);
    refresh()
      .then(() => {
        setActiveItemKey(null);
        flatListRef.current?.scrollToOffset({ offset: 0, animated: false });
      })
      .catch(() => {
        // Hata zaten FeedListFooter'da loadMoreError olarak gösteriliyor —
        // scroll pozisyonu BİLEREK değiştirilmiyor, kullanıcı retry edebilsin.
      })
      .finally(() => setIsRefreshing(false));
  }

  const onViewableItemsChanged = useRef(
    ({ viewableItems }: { viewableItems: ViewToken[] }) => {
      const activeItem = viewableItems[0]?.item as FeedItem | undefined;
      if (activeItem) {
        setActiveItemKey(getFeedOccurrenceKey(activeItem, viewableItems[0]?.index ?? 0));
      }
    },
  ).current;

  // Chunk 9: aynı wordId aynı anda birden fazla yüklü videoda görünebildiği
  // (video_words many-to-many) için tek mantıksal saved-state BURADA, tüm
  // VideoFeedItem'ların ortak atasında yaşıyor — useFeed'e hiç dokunulmuyor
  // (ayrı, kardeş bir hook). Hook'lar koşulsuz çağrılmalı (Rules of Hooks),
  // bu yüzden "success" durumundan önceki early return'lardan ÖNCE çağrılıyor;
  // henüz veri yokken boş dizi ile besleniyor.
  const items = feedState.status === "success" ? feedState.items : [];
  const {
    isSaved: isWordSaved,
    isPending: isWordPending,
    toggleSave: onToggleSaveWord,
  } = useSavedWordIds(userId, items);

  if (feedState.status === "loading") {
    return (
      <View style={styles.centered}>
        <Text style={styles.message}>Yükleniyor…</Text>
      </View>
    );
  }

  if (feedState.status === "error") {
    // Chunk 15 — kullanıcı-dostu, teknik olmayan mesaj (madde 7). 2026-09-30:
    // `feedState.message` artık zaten kullanıcı-dostu (bkz. use-feed.ts'teki
    // errorMessage()) — ham teknik metin ASLA buraya kadar gelmiyor, bu yüzden
    // burada sabit bir string yerine doğrudan gösterilebiliyor (sunucu-yoğun
    // ile bağlantı-sorunu mesajları artık burada da doğru ayrışıyor).
    // 2026-10-01 — gerçek bulgu: bu ekranda retry YOKTU, kullanıcı uygulamayı
    // kapatıp açmak zorunda kalıyordu (footer'daki loadMore/refresh hatasında
    // zaten vardı, sadece İLK yükleme burada eksikti). `handleRefresh` zaten
    // var olan, aşağıdaki boş-liste durumuyla AYNI fonksiyon — cursor'sız yeni
    // bir session dener.
    return (
      <View style={styles.centered}>
        <Text style={styles.message}>{feedState.message}</Text>
        <Pressable onPress={handleRefresh} accessibilityRole="button" style={styles.retryButton}>
          <Text style={styles.retryButtonText}>Tekrar dene</Text>
        </Pressable>
      </View>
    );
  }

  const { nextCursor, isLoadingMore, loadMoreError } = feedState;
  if (items.length === 0) {
    return (
      <View style={styles.centered}>
        <Text style={styles.message}>
          {scope === "cabincrew" ? EMPTY_CABINCREW_MESSAGE : EMPTY_FEED_MESSAGE}
        </Text>
        <Pressable
          onPress={handleRefresh}
          accessibilityRole="button"
          style={styles.retryButton}
        >
          <Text style={styles.retryButtonText}>Tekrar dene</Text>
        </Pressable>
      </View>
    );
  }
  const firstItem = items[0];
  const resolvedActiveItemKey =
    activeItemKey ?? (firstItem ? getFeedOccurrenceKey(firstItem, 0) : null);

  // FeedListFooter'ın tek eylem butonu iki farklı şeyi tetikleyebilir: bir
  // continuation hatasından sonra retry (loadMore) veya session bitince yeni
  // bir session (refresh). Ayrım burada, nextCursor'a göre: loadMore zaten
  // nextCursor null'ken hiç çalışmıyor (bkz. canLoadMore) — yani loadMoreError
  // ANCAK nextCursor non-null'ken loadMore'dan, nextCursor null'ken SADECE
  // refresh'ten gelmiş olabilir.
  const footerAction = nextCursor === null ? handleRefresh : loadMore;

  return (
    <View style={styles.root}>
      <FlatList
        ref={flatListRef}
        data={items}
        keyExtractor={getFeedOccurrenceKey}
        renderItem={({ item, index }) => {
          const isActive = getFeedOccurrenceKey(item, index) === resolvedActiveItemKey;
          if (item.type === "video") {
            // 2026-10-27 — erişim katmanı: feed URL taşımıyorsa (henüz açılmamış video)
            // oynatma erişimi backend'den istenir; ücretsiz hak orada tüketilir.
            return (
              <GatedVideoFeedItem
                scope={scope}
                guideEligible={scope === 'all' && index === items.findIndex(entry => entry.type === 'video')}
                video={item.video}
                isActive={isActive}
                height={height}
                width={width}
                userId={userId}
                isWordSaved={isWordSaved}
                isWordPending={isWordPending}
                onToggleSaveWord={onToggleSaveWord}
                account={account}
                onUnlocked={handleRefresh}
              />
            );
          }
          if (item.type === "quiz") {
            // Quiz item'lar isActive'e tepki vermiyor — video gibi play/pause'a
            // ihtiyaçları yok, statik render Chunk 5 kapsamında yeterli.
            return (
              <QuizFeedItem
                quiz={item.quiz}
                height={height}
                width={width}
                userId={userId}
              />
            );
          }
          // Ücretsiz hak (hesap başına toplam 10 video) dolunca backend'in döndürdüğü TERMİNAL
          // item (bkz. feed.service.ts, nextCursor hep null). Abonelik backend'de doğrulanınca
          // (bkz. use-paywall.ts) feed yenilenir: backend o kullanıcı için artık sınırsız.
          return <PaywallFeedItem height={height} width={width} userId={userId} account={account} onUnlocked={handleRefresh} reason={scope === "cabincrew" ? "grammar" : "quota"} onReplayFreeVideos={scope === "cabincrew" ? undefined : handleRefresh} />;
        }}
        // 2026-10-28 — misafir Google hesabını bağlayınca (account değişir) görünür paywall'ın
        // butonu yeniden çizilmeli; FlatList PureComponent olduğu için bunu extraData'dan anlar.
        extraData={account}
        // Native pull-to-refresh only becomes available at offset 0 (first feed item).
        // A successful refresh starts a fresh server-ranked session with a new seed.
        refreshControl={<RefreshControl refreshing={isRefreshing} onRefresh={handleRefresh} tintColor="#c8b5ff" />}
        pagingEnabled
        showsVerticalScrollIndicator={false}
        getItemLayout={(_, index) => ({
          length: height,
          offset: height * index,
          index,
        })}
        windowSize={WINDOW_SIZE}
        initialNumToRender={INITIAL_NUM_TO_RENDER}
        maxToRenderPerBatch={MAX_TO_RENDER_PER_BATCH}
        viewabilityConfig={VIEWABILITY_CONFIG}
        onViewableItemsChanged={onViewableItemsChanged}
        // Chunk 8: bounded frozen session'ın bir sonraki sayfasını çeker. useFeed
        // kendi concurrency guard'ını tutuyor (bkz. use-feed.ts) — burada ekstra
        // bir "zaten yükleniyor mu" kontrolüne gerek yok.
        onEndReached={loadMore}
        onEndReachedThreshold={0.5}
        ListFooterComponent={
          <FeedListFooter
            height={height}
            width={width}
            nextCursor={nextCursor}
            isLoadingMore={isLoadingMore}
            loadMoreError={loadMoreError}
            onAction={footerAction}
          />
        }
        style={styles.list}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: "#000",
  },
  memoryButton: {
    backgroundColor: "#24212f",
    borderWidth: 1,
    borderColor: "#3b344c",
    borderRadius: 24,
    paddingVertical: 12,
    paddingHorizontal: 16,
    minHeight: 44,
    flexShrink: 1,
  },
  header: {
    paddingHorizontal: 18,
    paddingBottom: 12,
    backgroundColor: "#111116",
    gap: 16,
  },
  headerRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  brandGroup: { flexDirection: "row", alignItems: "center", gap: 8 },
  headerActions: { flexDirection: "row", alignItems: "center", gap: 8 },
  brandMark: {
    width: 34,
    height: 34,
    borderRadius: 9,
  },
  brand: {
    color: "#f5f4f9",
    fontSize: 23,
    fontWeight: "800",
    letterSpacing: -0.8,
  },
  retryButton: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 20,
    minHeight: 44,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  retryButtonText: { color: "#aba8b9", fontSize: 14, fontWeight: "600" },
  memoryButtonText: {
    color: "#ddf9a8",
    fontSize: 13,
    fontWeight: "700",
    textAlign: "center",
    flexShrink: 1,
  },
  list: {
    flex: 1,
    backgroundColor: "#000",
  },
  centered: {
    flex: 1,
    backgroundColor: "#000",
    alignItems: "center",
    justifyContent: "center",
  },
  message: {
    color: "#fff",
  },
});
