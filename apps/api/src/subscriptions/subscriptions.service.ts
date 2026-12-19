import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { ClientPlatform, PlaybackAccessResponse, SubscriptionStatus, SubscriptionOverview, SubscriptionDetails, FeedScope } from "@linguascroll/shared-types";
import { MAIN_FEED_CATALOG_FILTER } from "../feed/feed-scope";
import { UsersService } from "../users/users.service";
import { VideosService } from "../videos/videos.service";
import { FreeVideoGrantsRepository } from "./free-video-grants-repository";
import { RevenueCatClient, RevenueCatTransientError } from "./revenue-cat-client";
import { gatePolicyFromEnv, isGateActive, type GatePolicy } from "./gate-policy";

/** Her hesap için, feed scope'larının tamamında ortak 10 kalıcı ücretsiz video. */
export const FREE_VIDEO_CAP = 10;
/** "Abone" sonucu için azami önbellek süresi; erişim bitişi daha erkense o tarih kullanılır. */
const SUBSCRIBED_CACHE_TTL_MS = 60 * 1000;
/**
 * "Abone DEĞİL" sonucu ÇOK daha kısa önbelleklenir. RevenueCat hatasında dönen fail-closed
 * `false` de bu kısa süreyle önbelleğe girer — geçici bir kesinti kullanıcıyı uzun süre
 * kilitlemez. Satın alma sonrası bu süre BEKLENMİYOR: mobile `POST /subscriptions/refresh`
 * ile önbelleği atlatıp yeniden doğrulatıyor (bkz. refreshSubscription).
 */
const NOT_SUBSCRIBED_CACHE_TTL_MS = 15 * 1000;

type CacheEntry = { isSubscribed: boolean; expiresAt: number; verifiedPremiumUntil: number | null };

/**
 * Feed'in sayfa kesme hesabı (kullanıcı deneyimi için — kesin yetki playback-access'te).
 * `newVideoBudget`: bu sayfada gösterilebilecek, henüz açılmamış video sayısı.
 */
export type FeedAllowance = { unlimited: true } | { unlimited: false; grantedVideoIds: ReadonlySet<string>; newVideoBudget: number };

/**
 * Ücretsiz hak + RevenueCat entitlement'ın TEK karar noktası ("policy tek bir service'te
 * yaşar" deseni — FeedService ne sayacı ne entitlement'ı bilir, sadece `getFeedAllowance`'ın
 * sonucunu uygular).
 *
 * Yetkinin ASIL kontrolü feed'de DEĞİL, oynatma erişiminde (`requestPlaybackAccess`):
 * feed'in kesmesi prefetch, kategori değiştirme, eski cursor gibi yollarla aşılabilir;
 * hak orada, kullanıcı satırı kilitlenerek atomik olarak tüketiliyor (bkz.
 * FreeVideoGrantsRepository.tryGrant). Medya URL'leri kısa ömürlü imza taşıdığı için
 * (VideosService) erişimi olmayan bir videonun kalıcı URL'i de yok.
 *
 * Webhook YOK: entitlement RevenueCat REST'ten sorgulanıyor; her istekte gitmemek için
 * in-memory Map + TTL (PersonalizationService cold-start cache'iyle aynı desen). Tek
 * Render instance'ı varsayımı — çoklu instance'ta önbellek instance başına olur, bu
 * yalnızca refresh sonrası en fazla bir TTL'lik tutarsızlık demek (fail-closed yönde).
 */
@Injectable()
export class SubscriptionsService {
  private readonly subscriptionCache = new Map<string, CacheEntry>();
  private readonly verificationInFlight = new Map<string, Promise<SubscriptionDetails>>();

  // 2026-11-22 — kapının hangi isteklere uygulanacağı (global şalter + platform listesi). Karar: gate-policy.ts isGateActive.
  private readonly gatePolicy: GatePolicy;

  constructor(
    private readonly videosService: VideosService,
    private readonly usersService: UsersService,
    private readonly freeVideoGrantsRepository: FreeVideoGrantsRepository,
    private readonly revenueCatClient: RevenueCatClient,
    configService: ConfigService,
  ) {
    // Kapı kapalıyken kimse kilitlenmez ve deftere yazılmaz (gerçek ürünler hazır olmadan
    // canlı kullanıcıları kilitlememek için). Açıkken RevenueCat secret'ı + medya imza
    // secret'ı boot'ta zorunlu (app.module.ts envSchema) — eksik yapılandırma sessizce
    // sınırsız erişim açamaz.
    this.gatePolicy = gatePolicyFromEnv(configService.get<string>("SUBSCRIPTION_GATE_ENABLED"), configService.get<string>("SUBSCRIPTION_GATE_PLATFORMS"));
  }

  /** Tek-akış ürün kararı: ücretsiz seçki scope'tan bağımsız, kullanıcı başına
   * atomik olarak sabitlenir. Legacy animation/ielts istekleri ayrı 10'luk hak açamaz. */
  async getFeedAllowance(userId: string, platform: ClientPlatform | null, _pageVideoIds: readonly string[], _scope: FeedScope = "all"): Promise<FeedAllowance> {
    if (!isGateActive(this.gatePolicy, platform) || (await this.isSubscribed(userId))) {
      return { unlimited: true };
    }

    // Ücretsiz 10'luk seçki ana akıştan seçilir: izole kategoriler (Cabin Crew) ücretsiz hak tüketmez/hak almaz.
    const catalog = await this.videosService.getVideoFeed(MAIN_FEED_CATALOG_FILTER);
    const selected = await this.freeVideoGrantsRepository.getOrCreatePreview(userId, catalog.map((v) => v.id).sort(), FREE_VIDEO_CAP);
    return { unlimited: false, grantedVideoIds: selected, newVideoBudget: 0 };
  }

  /**
   * Okuma Pratiği gibi video-dışı içeriğin TEK erişim kararı: kapı kapalıysa veya doğrulanmış aktif abonelik
   * varsa tam erişim. Ücretsiz örnekler içeriğin kendi işaretiyle (passages.is_free_sample) açılır; BU metot ücretsiz
   * hak defterine (free_video_grants) hiçbir şey yazmaz ve hak tüketmez. Abonelik önbelleği/RevenueCat
   * fail-closed davranışı `isSubscribed` ile aynı.
   */
  async hasFullAccess(userId: string, platform: ClientPlatform | null): Promise<boolean> {
    return !isGateActive(this.gatePolicy, platform) || (await this.isSubscribed(userId));
  }

  /** İmzalı URL yalnızca seçkideki video veya doğrulanmış abonelik için verilir.
   * scope istemciden gelse bile kategorisi backend'de doğrulanır. */
  async requestPlaybackAccess(userId: string, platform: ClientPlatform | null, videoId: string, scope: FeedScope = "all"): Promise<PlaybackAccessResponse> {
    const video = await this.videosService.getPlayableVideoById(videoId);
    if (!video) {
      throw new NotFoundException(`Video bulunamadı: "${videoId}"`);
    }
    await this.assertUserExists(userId);

    if (!isGateActive(this.gatePolicy, platform) || (await this.isSubscribed(userId))) {
      return { status: "granted", playbackUrl: video.playbackUrl };
    }

    if (scope !== "all" && video.category !== scope) throw new BadRequestException("Video bu akışa ait değil");
    const allowance = await this.getFeedAllowance(userId, platform, [videoId], scope);
    return allowance.unlimited || allowance.grantedVideoIds.has(videoId)
      ? { status: "granted", playbackUrl: video.playbackUrl }
      : { status: "paywall" };
  }

  /**
   * Satın alma/geri yükleme sonrası mobile çağırır: önbellek ATLANIR, RevenueCat yeniden
   * sorgulanır ve sonuç önbelleğe yazılır — sonraki feed/erişim istekleri doğrulanmış
   * durumu hemen görür. Mobildeki "purchased" sonucu tek başına yetki sayılmaz.
   */
  async refreshSubscription(userId: string): Promise<SubscriptionStatus> {
    await this.assertUserExists(userId);
    // Wait for an in-flight check before forcing a fresh post-purchase verification.
    await this.verificationInFlight.get(userId)?.catch(() => undefined);
    try {
      return { active: (await this.verifySubscription(userId)).active };
    } catch (error) {
      if (error instanceof RevenueCatTransientError && this.hasVerifiedPremium(userId)) return { active: true };
      throw error;
    }
  }

  async getOverview(userId: string, platform: ClientPlatform | null): Promise<SubscriptionOverview> {
    await this.assertUserExists(userId);
    const base = { gateEnabled: isGateActive(this.gatePolicy, platform), freeVideoLimit: FREE_VIDEO_CAP, consumedFreeVideos: 0, remainingFreeVideos: FREE_VIDEO_CAP };
    try {
      const subscription = await this.verifySubscription(userId);
      return { ...base, verification: "verified", subscription };
    } catch {
      return { ...base, verification: "unavailable", subscription: null };
    }
  }

  private setCache(userId: string, entry: CacheEntry): void {
    const now = Date.now();
    if (this.subscriptionCache.size >= 5000) {
      for (const [id, cached] of this.subscriptionCache) {
        if (cached.expiresAt <= now && (cached.verifiedPremiumUntil ?? 0) <= now) this.subscriptionCache.delete(id);
      }
      if (this.subscriptionCache.size >= 5000 && !this.subscriptionCache.has(userId)) {
        this.subscriptionCache.delete(this.subscriptionCache.keys().next().value!);
      }
    }
    this.subscriptionCache.set(userId, entry);
  }

  private cacheSubscription(userId: string, active: boolean, expiresAt: string | null): boolean {
    const now = Date.now();
    const subscriptionExpiry = expiresAt === null ? Infinity : Date.parse(expiresAt);
    const isSubscribed = active && subscriptionExpiry > now;
    const cacheExpiry = isSubscribed
      ? Math.min(now + SUBSCRIBED_CACHE_TTL_MS, subscriptionExpiry)
      : now + NOT_SUBSCRIBED_CACHE_TTL_MS;
    this.setCache(userId, {
      isSubscribed,
      expiresAt: cacheExpiry,
      verifiedPremiumUntil: isSubscribed && Number.isFinite(subscriptionExpiry) ? subscriptionExpiry : null,
    });
    return isSubscribed;
  }

  private hasVerifiedPremium(userId: string): boolean {
    return (this.subscriptionCache.get(userId)?.verifiedPremiumUntil ?? 0) > Date.now();
  }

  private verifySubscription(userId: string): Promise<SubscriptionDetails> {
    const existing = this.verificationInFlight.get(userId);
    if (existing) return existing;

    const verification = this.revenueCatClient.readSubscription(userId)
      .then((subscription) => ({
        ...subscription,
        active: this.cacheSubscription(userId, subscription.active, subscription.expiresAt),
      }))
      .catch((error: unknown) => {
        const now = Date.now();
        const verifiedUntil = error instanceof RevenueCatTransientError
          ? this.subscriptionCache.get(userId)?.verifiedPremiumUntil ?? 0
          : 0;
        const active = verifiedUntil > now;
        this.setCache(userId, {
          isSubscribed: active,
          expiresAt: active ? Math.min(now + NOT_SUBSCRIBED_CACHE_TTL_MS, verifiedUntil) : now + NOT_SUBSCRIBED_CACHE_TTL_MS,
          verifiedPremiumUntil: active ? verifiedUntil : null,
        });
        throw error;
      })
      .finally(() => { this.verificationInFlight.delete(userId); });
    this.verificationInFlight.set(userId, verification);
    return verification;
  }

  private async assertUserExists(userId: string): Promise<void> {
    if (!(await this.usersService.userExists(userId))) {
      throw new BadRequestException(`"${userId}", var olan bir kullanıcıya ait değil`);
    }
  }

  private async isSubscribed(userId: string, options: { forceRefresh?: boolean } = {}): Promise<boolean> {
    const now = Date.now();
    const cached = this.subscriptionCache.get(userId);
    if (!options.forceRefresh && cached && cached.expiresAt > now) return cached.isSubscribed;

    try {
      return (await this.verifySubscription(userId)).active;
    } catch (error) {
      return error instanceof RevenueCatTransientError && this.hasVerifiedPremium(userId);
    }
  }
}
