import { BadRequestException, Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { feedPageSchema, type ClientPlatform, type ContentCategory, type FeedItem, type FeedPage, type FeedPreferences, type FeedQuiz, type FeedScope, type PlayableVideo } from "@linguascroll/shared-types";
import {
  decodeFeedCursor,
  encodeFeedCursor,
  FEED_CURSOR_VERSION,
  LEGACY_FEED_CURSOR_VERSION,
  InvalidFeedCursorError,
  MAX_SESSION_FEED_ITEMS,
  type FeedCursorPayload,
  type FeedPlanItemRef,
} from "./feed-cursor";
import { generateServerSessionSeed } from "./feed-session-seed";
import { PersonalizationService } from "../personalization/personalization.service";
import { QuizzesService } from "../quizzes/quizzes.service";
import { SubscriptionsService } from "../subscriptions/subscriptions.service";
import { UsersService } from "../users/users.service";
import { VideosService } from "../videos/videos.service";
import { WordsService } from "../words/words.service";
import { isIsolatedScope, MAIN_FEED_CATALOG_FILTER, scopeToVideoFilter } from "./feed-scope";

// Chunk 14: 2:1 → 4:1. Kullanıcı kararı: Chunk 10'un "pekiştirme az önce
// izlenen içerikle olabildiğince yakın olsun" gerekçesi hâlâ geçerli (quiz
// yine SADECE son izlenen gerçek video grubunun kaynağı olan bir segment'ten
// geliyor, bkz. findUnusedQuizForGroup) — ama 2 videoda bir quiz, feed'i bir
// video-feed olarak akıcı hissettirmek yerine sık sık kesiyordu. 4 videoda
// bir quiz, ürünün "önce eğlenceli/akıcı video-feed, quiz PEKİŞTİRME içindir,
// feed'in kendisi değildir" önceliğiyle daha tutarlı.
const VIDEOS_PER_QUIZ = 4;

/**
 * Cabin Crew grammar-practice videos whose quiz must immediately follow its
 * source video. Other feed content keeps the normal four-video cadence.
 */
const IMMEDIATE_QUIZ_VIDEO_IDS = new Set([
  "e09db6a8-b9a1-47d7-badd-f697908b0946", // crocodile senses
  "7d0c600f-193a-44fb-a6c1-f585892d0953", // Antikythera mechanism
  "fbe0c975-288b-4c51-a9c8-f860299e352a", // Rawls' veil of ignorance
]);

/** Final `FeedItem` sayısı, sayfa başına (video+quiz karışık). */
const PAGE_SIZE = 12;

/**
 * Bir feed session'ının rank edeceği MAKSİMUM video sayısı — `rankVideos`'un
 * candidate GİRDİSİNİ değil, ÇIKTISINI bound'luyor (bkz. startSession).
 *
 * Bilinçli scalability limitation (Chunk 8): `rankVideos` hâlâ TÜM candidate
 * havuzunu ranklıyor, sadece sonucun ilk 27'si kullanılıyor. Katalog binlerce
 * videoya çıkarsa bu bir top-K/ön-filtre optimizasyonuyla revize edilmeli —
 * şimdi değil.
 *
 * MAX_SESSION_FEED_ITEMS (feed-cursor.ts) ile KARIŞTIRILMAMALI: o, cursor'ın
 * kendi başına uyguladığı ayrı bir invariant. Bugün 27 video + 4:1 quiz cadence
 * (Chunk 14 — eskiden 2:1, bkz. VIDEOS_PER_QUIZ yorumu) teorik olarak EN FAZLA
 * 27 + floor(27/4) = 33 item'a denk düşüyor (assertFitsSessionBound bunu
 * runtime'da doğruluyor) ama bu iki sabit BİLİNÇLİ OLARAK ayrı tutuluyor
 * (Chunk 8 review kararı) — feed-cursor.ts'teki MAX_SESSION_FEED_ITEMS bu üst
 * sınırı YANSITMALI, otomatik türetilmiyor. Cadence her değiştiğinde bu iki
 * yorum VE feed-cursor.ts'teki sabit BİRLİKTE elle güncellenmeli.
 */
const MAX_SESSION_VIDEOS = 27;
// Kesintisiz ana akışta plan sınırı da dört videoluk quiz grubunun sonuna
// denk gelmeli. Aksi halde 27'lik planın son üç videosu sonraki quiz'i geciktirir.
const MAX_CONTINUOUS_MAIN_FEED_VIDEOS = MAX_SESSION_VIDEOS - (MAX_SESSION_VIDEOS % VIDEOS_PER_QUIZ);
/** `watchedAsOf`: oturumun başladığı an (ms). Cursor'da taşınır; her parti izleme geçmişini bu ana sabitlenmiş
 * okur, böylece oturum içinde izlenen bir video sonraki partinin sırasını kaydırıp tekrar/atlama üretmez. */
type ContinuousContext = { continuous?: boolean; preferences?: FeedPreferences; scopedCount?: number; watchedAsOf?: number };

/**
 * FeedController
 * → FeedService (userId var mı kontrolü, session start/continue orchestration)
 * → PersonalizationService (video sırası) + QuizzesService/VideosService (composition + batch resolve)
 *
 * Chunk 8: `GET /feed` artık paginated. Akış iki koldan birine ayrılıyor:
 *
 *  - cursor YOK  → startSession: rankVideos + interleaveFeed TEK SEFER çalışır,
 *    sonuç bounded bir "frozen plan"a ({type,id} referansları) indirgenir.
 *  - cursor VAR  → continueSession: cursor decode+verify edilir, frozen plan'dan
 *    devam edilir — rankVideos/interleaveFeed BİR DAHA ÇALIŞMAZ.
 *
 * Her iki kolun da bittiği ortak nokta buildPage: plan'ı PAGE_SIZE'lık ham
 * dilimlere bölüp resolve eder, resolve edilemeyen (silinmiş) slotları atlayarak
 * server-side bounded bridging yapar (bkz. buildPage yorumu).
 */
@Injectable()
export class FeedService {
  private readonly cursorSecret: string;

  constructor(
    private readonly videosService: VideosService,
    private readonly quizzesService: QuizzesService,
    private readonly personalizationService: PersonalizationService,
    private readonly usersService: UsersService,
    private readonly wordsService: WordsService,
    private readonly subscriptionsService: SubscriptionsService,
    configService: ConfigService,
  ) {
    this.cursorSecret = configService.getOrThrow<string>("FEED_CURSOR_SECRET");
  }

  /**
   * Chunk 15 — `preference` (onboarding'in level/topics'i) SADECE yeni bir
   * session başlatırken (`cursor` YOK) anlamlı — `continueSession` frozen
   * plan'dan devam ettiği için ranking'i bir daha hiç çalıştırmıyor, bu
   * yüzden `preference` continuation isteklerinde SESSİZCE yok sayılıyor
   * (mobile zaten sadece cursor'sız isteklerde gönderiyor, bkz. fetch-feed.ts).
   */
  // 2026-11-22 — `platform`: abonelik kapısı platforma göre (bkz. subscriptions/gate-policy.ts). Tek çağıran FeedController;
  // sonda ve varsayılanlı (null = bilinmeyen platform) çünkü servis testleri bu metodu sıralı argümanla çağırıyor. İçeride
  // her kapı kararına ZORUNLU parametre olarak taşınır; cursor'a YAZILMAZ (istek başına değerlendirilir).
  async getFeed(userId: string, cursor?: string, preference?: FeedPreferences, scope: FeedScope = "all", sessionSeed?: string, continuous = false, platform: ClientPlatform | null = null): Promise<FeedPage> {
    const userExists = await this.usersService.userExists(userId);
    if (!userExists) {
      throw new BadRequestException(`"${userId}", var olan bir kullanıcıya ait değil`);
    }

    // 2026-10-27 — eski "günlük limit dolduysa en başta tek paywall dön" kapısı KALDIRILDI.
    // Ücretsiz hak artık sayfa kurulurken kesiliyor (bkz. buildPage → applyFreeVideoAllowance):
    // önceden açılmış videolar yeniden izlenebilsin ve paywall tam olarak son ücretsiz
    // videodan SONRA gelsin diye. Kesin yetki feed'de değil, playback-access'te.

    // Boş string de "cursor yok" sayılır — query param'ın yanlışlıkla `?cursor=`
    // olarak boş gönderilmesi bir 400 değil, yeni bir session başlatır.
    if (cursor) {
      return this.continueSession(userId, platform, cursor, scope, sessionSeed);
    }
    // LEGACY-COMPAT(seedless-feed): kaldırma koşulu — seed gönderen mobile build'in %100'e yakın yayılması; kaldırınca
    // `?? generateServerSessionSeed()` silinir ve seed'siz istek 400 olur (feed-session-seed.ts + feed-scope.e2e-spec.ts'teki ilgili test de gider).
    // Eski mobile build'ler seed göndermez (geçici uyumluluk): sunucu üretir ve v3 cursor'a yazar. Seed VARSA
    // (yeni client) biçimi controller'da doğrulanmıştır ve aynen kullanılır.
    return this.startSession(userId, platform, preference, scope, sessionSeed ?? generateServerSessionSeed(), continuous);
  }

  private async startSession(userId: string, platform: ClientPlatform | null, preference: FeedPreferences | undefined, scope: FeedScope, sessionSeed: string, continuous = false): Promise<FeedPage> {
    // Kapsam filtresi DB'de (repository predicate'i): kapsam dışı satırlar application katmanına HİÇ taşınmaz.
    // "all" için predicate yoktur. Personalization, kapsamdaki TÜM adayları sıralamak zorunda (bkz. rankVideos).
    let videos = await this.videosService.getVideoFeed(scopeToVideoFilter(scope));
    const allowance = await this.subscriptionsService.getFeedAllowance(userId, platform, videos.map((v) => v.id), scope);
    // Kategori boşsa bütün (ana) katalogdan beslenir; izole kategori (Cabin Crew) ana akış içeriğiyle DOLDURULMAZ.
    if (continuous && allowance.unlimited && videos.length === 0 && scope !== "all" && !isIsolatedScope(scope)) videos = await this.videosService.getVideoFeed(MAIN_FEED_CATALOG_FILTER);
    const candidates = allowance.unlimited ? videos : videos.filter((v) => allowance.grantedVideoIds.has(v.id));
    // Gramer Pratiği ücretsiz seçkinin dışında: katalog doluyken erişim yoksa boş akış
    // yerine Premium göster. Gerçekten hiç video yoksa boş durum korunur.
    if (isIsolatedScope(scope) && videos.length > 0 && candidates.length === 0 && !allowance.unlimited) {
      return feedPageSchema.parse({ items: [{ type: "paywall" }], nextCursor: null });
    }
    // Oturum başı anlık görüntü: bu an cursor'a yazılır, sonraki partiler aynı geçmişle aynı sırayı yeniden üretir.
    const watchedAsOf = Date.now();
    const personalizedVideos = await this.personalizationService.getPersonalizedVideos(userId, candidates, scope, preference, sessionSeed, new Date(watchedAsOf));
    const maxVideos = continuous && allowance.unlimited && scope === "all" ? MAX_CONTINUOUS_MAIN_FEED_VIDEOS : MAX_SESSION_VIDEOS;
    const boundedVideos = personalizedVideos.slice(0, maxVideos);

    const plan = await this.composePlan(boundedVideos);
    return this.buildPage(userId, platform, plan, 0, scope, sessionSeed, { continuous, preferences: preference, scopedCount: scope === "all" ? undefined : boundedVideos.length, watchedAsOf });
  }

  private async composePlan(videos: PlayableVideo[]): Promise<FeedPlanItemRef[]> {
    const quizzes = await this.quizzesService.getQuizzesGroupedByVideoId(videos.map((v) => v.id));
    const plan = interleaveFeed(videos, quizzes).map(toFeedPlanItemRef);
    assertFitsSessionBound(plan);
    return plan;
  }

  /** Son parti dışındaki içerikler önce gelir; katalog tükendiğinde tekrar oynatım yapılır.
   * Cursor planı daima bounded kalır. Kategori bitince bütün katalogdan beslenir. */
  private async nextContinuousPlan(userId: string, previous: FeedPlanItemRef[], scope: FeedScope, seed: string, preferences?: FeedPreferences, scopedCount = 0, watchedAsOf?: number): Promise<{plan: FeedPlanItemRef[]; scopedCount: number}> {
    // İzole kategori yalnızca kendi içeriğinden, diğer her scope izole kategoriler HARİÇ katalogdan beslenir.
    const catalog = await this.videosService.getVideoFeed(isIsolatedScope(scope) ? { category: scope as ContentCategory } : MAIN_FEED_CATALOG_FILTER);
    const recent = new Set(previous.filter((i) => i.type === "video").map((i) => i.id));
    const scoped = scope === "all" ? [] : catalog.filter((v) => v.category === scope);
    const remaining = Math.max(0, scoped.length - scopedCount);
    const pool = remaining > 0 ? scoped : catalog;
    const ranked = await this.personalizationService.getPersonalizedVideos(userId, pool, scope, preferences, seed, watchedAsOf === undefined ? undefined : new Date(watchedAsOf));
    // Son videonun ardından döndürmek küçük katalogda anlık tekrarı, büyük
    // katalogda yalnızca ilk yüksek skorlu partiler arasında dönüp kalmayı önler.
    const lastVideo = previous.filter((i) => i.type === "video").at(-1)?.id;
    const offset = Math.max(0, ranked.findIndex((v) => v.id === lastVideo) + 1);
    const rotated = [...ranked.slice(offset), ...ranked.slice(0, offset)];
    const unseen = rotated.filter((v) => !recent.has(v.id));
    const maxVideos = scope === "all" ? MAX_CONTINUOUS_MAIN_FEED_VIDEOS : MAX_SESSION_VIDEOS;
    const selected = (unseen.length ? unseen : rotated).slice(0, remaining > 0 ? Math.min(maxVideos, remaining) : maxVideos);
    return {plan: await this.composePlan(selected), scopedCount: scopedCount + (remaining > 0 ? selected.length : 0)};
  }

  private continueSession(userId: string, platform: ClientPlatform | null, cursor: string, scope: FeedScope, sessionSeed?: string): Promise<FeedPage> {
    let payload: FeedCursorPayload;
    try {
      payload = decodeFeedCursor(cursor, this.cursorSecret);
    } catch (error) {
      if (error instanceof InvalidFeedCursorError) {
        throw new BadRequestException("Geçersiz veya bozulmuş feed cursor'ı");
      }
      throw error;
    }

    // Cursor'ın temsil ettiği personalization session'ı ile request'in userId'si
    // eşleşmeli. Bu authentication DEĞİL (auth henüz yok) — bir consistency
    // invariant'ı: bir userId'nin cursor'ını farklı bir userId ile devam
    // ettirmeye çalışmak iki farklı personalization session'ını karıştırır.
    if (payload.userId !== userId) {
      throw new BadRequestException("Cursor, bu userId'ye ait değil");
    }

    if (payload.scope !== scope) {
      throw new BadRequestException("Cursor, bu feed kapsamına ait değil");
    }
    // @deprecated v2 (seed'siz): yalnızca İÇİNDEKİ frozen plan devam ettirilir; ranking/shuffle hiç çalışmaz ve
    // sonraki cursor da v2 olarak yeniden imzalanır (sahte bir seed uydurulmaz). İmza/userId/scope kontrolleri yukarıda aynen uygulandı.
    if (payload.v === LEGACY_FEED_CURSOR_VERSION) {
      return this.buildPage(userId, platform, payload.plan, payload.position, scope);
    }
    // v3: query'de seed verilmişse imzalı cursor'daki seed'le AYNI olmalı; verilmediyse cursor'daki değer geçerlidir.
    if (sessionSeed !== undefined && sessionSeed !== payload.sessionSeed) {
      throw new BadRequestException("Cursor, bu sessionSeed'e ait değil");
    }
    return this.buildPage(userId, platform, payload.plan, payload.position, scope, payload.sessionSeed, { continuous: payload.continuous, preferences: payload.preferences, scopedCount: payload.scopedCount, watchedAsOf: payload.watchedAsOf });
  }

  /**
   * Frozen plan'ı `startPosition`'dan itibaren dilimleyip resolve eder. Bir ham
   * dilimdeki TÜM ref'ler unavailable ise (silinmiş video/quiz), o dilimi atlayıp
   * bir sonraki ham dilime geçer — server-side bounded bridging (Chunk 8 §5
   * kararı, mobile'a taşınmadı).
   *
   * KRİTİK: `position` HER ZAMAN ham PAGE_SIZE kadar ilerler, resolve edilen
   * item SAYISINA GÖRE DEĞİL (Chunk 8 review düzeltmesi #2) — örn. slot 0-11 tamamen
   * unavailable, slot 12-23 geçerliyse, response 12-23'ten üretilir ve bir
   * sonraki cursor'ın position'ı 24 olur, 12 değil. Aksi halde bir sonraki
   * request aynı (zaten boş olduğu bilinen) dilimi tekrar döndürürdü.
   *
   * Bounded: plan sabit uzunlukta (≤ MAX_SESSION_FEED_ITEMS) olduğu için bu
   * döngü en fazla ceil(plan.length / PAGE_SIZE) kez çalışır — sonsuz döngü
   * riski yok, plan zaten sonlu ve donmuş.
   */
  private async buildPage(userId: string, platform: ClientPlatform | null, plan: FeedPlanItemRef[], startPosition: number, scope: FeedScope, sessionSeed?: string, context: ContinuousContext = {}): Promise<FeedPage> {
    let position = startPosition;
    let items: FeedItem[] = [];

    while (position < plan.length) {
      const rawSlice = plan.slice(position, position + PAGE_SIZE);
      const resolved = await this.resolvePlanRefs(rawSlice, userId);
      position += PAGE_SIZE;
      if (resolved.length > 0) {
        items = resolved;
        break;
      }
      // resolved boş: bu dilimin TÜMÜ unavailable — döngü bir sonraki dilime geçer.
    }

    if (items.length > 0) {
      const allowed = await this.applyFreeVideoAllowance(userId, platform, items, scope);
      if (allowed.cutOff) {
        // Hak bitti: paywall son item, session burada biter (devam cursor'ı yok).
        return feedPageSchema.parse({ items: allowed.items, nextCursor: null });
      }
      items = allowed.items;
    }

    let nextCursor =
      position >= plan.length
        ? null
        : encodeFeedCursor(
            // sessionSeed yok = v2 continuation (bkz. continueSession); yeni session'lar daima seed'li v3.
            sessionSeed === undefined
              ? { v: LEGACY_FEED_CURSOR_VERSION, userId, scope, plan, position }
              : { v: FEED_CURSOR_VERSION, userId, scope, sessionSeed, plan, position, ...context },
            this.cursorSecret,
          );

    if (nextCursor === null && context.continuous && sessionSeed !== undefined) {
      // İstemcinin continuous isteği abonelik kanıtı değildir. Her parti sonunda
      // backend yeniden yetki kontrolü yapar; biten abonelik yeni katalog açamaz.
      const allowance = await this.subscriptionsService.getFeedAllowance(userId, platform, [], scope);
      if (allowance.unlimited) {
        const nextSeed = sessionSeed;
        const nextPlan = await this.nextContinuousPlan(userId, plan, scope, nextSeed, context.preferences, context.scopedCount, context.watchedAsOf);
        if (nextPlan.plan.length) nextCursor = encodeFeedCursor({ v: FEED_CURSOR_VERSION, userId, scope, sessionSeed: nextSeed, plan: nextPlan.plan, position: 0, ...context, scopedCount: nextPlan.scopedCount }, this.cursorSecret);
      }
    }
    // Ücretsiz seçki bitince Premium gelir; yenilemede aynı videolar yeniden erişilebilir.
    if (nextCursor === null && items.length > 0) {
      const allowance = await this.subscriptionsService.getFeedAllowance(userId, platform, [], scope);
      if (!allowance.unlimited) items.push({ type: "paywall" });
    }
    return feedPageSchema.parse({ items, nextCursor });
  }

  /** Eski cursor'lar dahil, ücretsiz seçki dışındaki videolara URL sızmasını engeller.
   * Yeni oturumun planı zaten seçkiden kurulur; tekrar izlemeler listeyi azaltmaz. */
  private async applyFreeVideoAllowance(userId: string, platform: ClientPlatform | null, items: FeedItem[], scope: FeedScope): Promise<{ items: FeedItem[]; cutOff: boolean }> {
    const pageVideoIds = items.flatMap((item) => (item.type === "video" ? [item.video.id] : []));
    const allowance = await this.subscriptionsService.getFeedAllowance(userId, platform, pageVideoIds, scope);
    if (allowance.unlimited) {
      return { items, cutOff: false };
    }

    let budget = allowance.newVideoBudget;
    const allowed: FeedItem[] = [];
    for (const item of items) {
      if (item.type !== "video" || allowance.grantedVideoIds.has(item.video.id)) {
        allowed.push(item);
        continue;
      }
      if (budget === 0) {
        allowed.push({ type: "paywall" });
        return { items: allowed, cutOff: true };
      }
      budget -= 1;
      allowed.push({ type: "video", video: { ...item.video, playbackUrl: null } });
    }
    return { items: allowed, cutOff: false };
  }

  /**
   * Video ve quiz id'lerini ayrıştırıp EN FAZLA 3 batch query ile çözer
   * (`findVideosByIds`/`findQuizzesByIds`/`getVocabularyForVideos`, hepsi
   * `WHERE id IN (...)` temelli) — id başına ayrı bir `findVideoById`/`findQuizById`
   * loop'u DEĞİL (N+1 önlemi, Chunk 8 review düzeltmesi). Sonuç, `refs`'in
   * (frozen) sırasına göre TEK bir geçişte yeniden dizilir — `IN` sorgusu dönüş
   * sırası garantisi vermediği için bu adım atlanamaz. Resolve edilemeyen
   * (silinmiş) bir ref sessizce atlanır; plan hiç mutate edilmez, diğer
   * ref'lerin relative sırası bozulmaz.
   *
   * Chunk 9: vocabulary/saved-state zenginleştirmesi BİLİNÇLİ OLARAK burada,
   * VideosService'in DIŞINDA yapılıyor (bkz. playable-video.ts/feed-playable-video.ts'teki
   * cohesion kararı) — `VideosService` vocabulary kavramından tamamen habersiz,
   * base `PlayableVideo` üretir (hiç `vocabulary` alanı yok). FeedService bunun
   * üzerine gerçek (userId-aware) vocabulary'yi bindirip public `FeedPlayableVideo`
   * şeklini inşa ediyor. Bu enrichment SADECE bu sayfanın video id'leri için
   * (session'ın tamamı için değil) — Chunk 8'in "sadece bu sayfa için gereken
   * kadar resolve et" disipliniyle tutarlı.
   *
   * Chunk 10: aynı disiplinle, transcript segment'leri de burada, aynı
   * Promise.all içinde batch resolve ediliyor (VideosService.getSegmentsForVideos
   * — id başına sorgu yok). Segment'i olmayan video için `segments: []` (madde
   * 1'deki "transcript'siz video" davranışı).
   */
  private async resolvePlanRefs(refs: readonly FeedPlanItemRef[], userId: string): Promise<FeedItem[]> {
    const videoIds = refs.filter((ref) => ref.type === "video").map((ref) => ref.id);
    const quizIds = refs.filter((ref) => ref.type === "quiz").map((ref) => ref.id);

    const [videos, quizzes, vocabularyByVideoId, segmentsByVideoId] = await Promise.all([
      this.videosService.getPlayableVideosByIds(videoIds),
      this.quizzesService.getFeedQuizzesByIds(quizIds),
      this.wordsService.getVocabularyForVideos(videoIds, userId),
      this.videosService.getSegmentsForVideos(videoIds),
    ]);

    const videoById = new Map(
      videos.map((video) => [
        video.id,
        { ...video, vocabulary: vocabularyByVideoId.get(video.id) ?? [], segments: segmentsByVideoId.get(video.id) ?? [] },
      ]),
    );
    const quizById = new Map(quizzes.map((quiz) => [quiz.id, quiz]));

    const items: FeedItem[] = [];
    for (const ref of refs) {
      if (ref.type === "video") {
        const video = videoById.get(ref.id);
        if (video) {
          items.push({ type: "video", video });
        }
      } else {
        const quiz = quizById.get(ref.id);
        if (quiz) {
          items.push({ type: "quiz", quiz });
        }
      }
    }
    return items;
  }
}

/**
 * `startSession`'ın interleave/plan-üretme adımı için INTERNAL bir temsil —
 * PUBLIC `FeedItem` DEĞİL. Buradaki `video: PlayableVideo` (base, `FeedPlayableVideo`
 * DEĞİL) çünkü bu aşamada henüz vocabulary-enrichment yapılmadı (o, gerçek
 * response'un inşa edildiği `resolvePlanRefs`'te olur). `toFeedPlanItemRef` zaten
 * sadece `.id`'yi okuduğu için bu ayrım plan üretimini hiç etkilemiyor.
 */
type ComposedItem = { type: "video"; video: PlayableVideo } | { type: "quiz"; quiz: FeedQuiz };

function toFeedPlanItemRef(item: ComposedItem): FeedPlanItemRef {
  return item.type === "video" ? { type: "video", id: item.video.id } : { type: "quiz", id: item.quiz.id };
}

/**
 * MAX_SESSION_VIDEOS + 2:1 quiz cadence'in matematiksel olarak
 * MAX_SESSION_FEED_ITEMS'ı aşmadığını runtime'da doğrular. İki sabit bilinçli
 * olarak ayrı dosyalarda/ayrı invariant olarak tutulduğu için (Chunk 8 kararı),
 * biri ileride değişirse diğerinin sessizce ihlal edilmesini önlüyor.
 */
function assertFitsSessionBound(plan: FeedPlanItemRef[]): void {
  if (plan.length > MAX_SESSION_FEED_ITEMS) {
    throw new Error(
      `Feed plan boyutu (${plan.length}) MAX_SESSION_FEED_ITEMS'ı (${MAX_SESSION_FEED_ITEMS}) aşıyor — ` +
        "MAX_SESSION_VIDEOS/VIDEOS_PER_QUIZ sabitleri gözden geçirilmeli.",
    );
  }
}

/**
 * VIDEOS_PER_QUIZ video → 1 quiz (şu an 4:1 — Chunk 14'te 2:1'den değişti, bkz.
 * dosyanın başındaki VIDEOS_PER_QUIZ yorumu; bu yorum ESKİDEN "2 video → 1 quiz
 * (Chunk 10: 3:1'den değişti)" diyordu — sabit chunk 14'te güncellenmiş ama bu
 * docblock güncellenmemiş kalmıştı, gerçek davranışı YANLIŞ yansıtıyordu).
 * Bu bir feed composition policy'si — ne bir DB constraint ne bir domain
 * invariant, sadece burada, tek bir sabit + saf bir fonksiyon.
 *
 * Chunk 10: quiz seçimi artık "havuzdaki sıradaki quiz" DEĞİL — az önce
 * tamamlanan video grubunun GERÇEK kaynağı olan bir quiz aranıyor
 * (`findUnusedQuizForGroup`, en yeni videodan en eskiye). Eşleşen yoksa quiz
 * hiç gösterilmiyor (alakasız bir quiz göstermekten daha doğru — language-
 * learning UX kararı) — bu, "quiz havuzu tükenirse video-only devam" invariant'ının
 * kaynak-bağımlı hali. Aynı feed üretiminde bir quiz asla tekrar kullanılmıyor.
 *
 * Chunk 8: pagination'ı HİÇ bilmiyor — session başında (startSession) bounded
 * video listesi üzerinde TEK SEFER çalışıp tam frozen plan'ı üretiyor; sayfalama
 * bu ÇIKTININ üzerine sonradan bindiriliyor (bkz. buildPage).
 */
function interleaveFeed(videos: PlayableVideo[], quizzesByVideoId: Map<string, FeedQuiz[]>): ComposedItem[] {
  const feed: ComposedItem[] = [];
  const usedQuizIds = new Set<string>();
  let currentGroupVideoIds: string[] = [];

  videos.forEach((video) => {
    feed.push({ type: "video", video });
    currentGroupVideoIds.push(video.id);

    if (IMMEDIATE_QUIZ_VIDEO_IDS.has(video.id)) {
      const quiz = findUnusedQuizForGroup([video.id], quizzesByVideoId, usedQuizIds);
      if (quiz) {
        feed.push({ type: "quiz", quiz });
        usedQuizIds.add(quiz.id);
      }
      // This video already got its own quiz. Keep it out of the regular
      // four-video cadence so it cannot pull an unrelated quiz earlier.
      currentGroupVideoIds = currentGroupVideoIds.filter((id) => id !== video.id);
      return;
    }

    const completedVideoGroup = currentGroupVideoIds.length >= VIDEOS_PER_QUIZ;
    if (!completedVideoGroup) {
      return;
    }

    const quiz = findUnusedQuizForGroup(currentGroupVideoIds, quizzesByVideoId, usedQuizIds);
    currentGroupVideoIds = [];
    if (!quiz) {
      return;
    }

    feed.push({ type: "quiz", quiz });
    usedQuizIds.add(quiz.id);
  });

  return feed;
}

/**
 * Bir video grubu (en son tamamlanan `VIDEOS_PER_QUIZ` video) için, kaynağı bu
 * gruptaki bir video olan, henüz kullanılmamış bir quiz arar — en YENİ videodan
 * en eskiye doğru (quiz mümkün olduğunca "az önce izlenen"e bağlı olsun diye).
 */
function findUnusedQuizForGroup(
  groupVideoIds: readonly string[],
  quizzesByVideoId: Map<string, FeedQuiz[]>,
  usedQuizIds: ReadonlySet<string>,
): FeedQuiz | undefined {
  for (let i = groupVideoIds.length - 1; i >= 0; i--) {
    const videoId = groupVideoIds[i];
    if (!videoId) {
      continue;
    }
    const candidates = quizzesByVideoId.get(videoId) ?? [];
    const unused = candidates.find((quiz) => !usedQuizIds.has(quiz.id));
    if (unused) {
      return unused;
    }
  }
  return undefined;
}

