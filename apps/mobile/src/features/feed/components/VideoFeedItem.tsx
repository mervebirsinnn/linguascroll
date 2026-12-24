import { useEffect, useMemo, useRef, useState } from "react";
import { AppState, Platform, Pressable, ScrollView, StyleSheet, Text, View, type GestureResponderEvent } from "react-native";
import { useEventListener } from "expo";
import { useVideoPlayer, VideoView } from "expo-video";
import type {
  FeedPlayableVideo,
  FeedScope,
  TranscriptSegment,
  VideoVocabularyItem,
} from "@linguascroll/shared-types";
import { recordVideoWatchEvent } from "../api/record-video-watch-event";
import { endWatchExposure, flushWatchExposure } from "../watch-exposure";
import { ExplanationSheet } from "../../subtitles/ExplanationSheet";
import { SubtitleOverlay } from "../../subtitles/SubtitleOverlay";
import { useActiveSubtitle } from "../../subtitles/use-active-subtitle";
import { VocabularyWordSheet } from "../../subtitles/VocabularyWordSheet";
import { useWordGlosses } from "../../subtitles/use-word-glosses";
import { WordGlossSheet, type OpenWordGloss } from "../../subtitles/WordGlossSheet";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { VideoFeedbackSheet } from "./VideoFeedbackSheet";
import { VideoAttributionSheet } from "./VideoAttributionSheet";
import { formatVideoTime, seekTimeFromTap } from "../video-progress";
import { GuideTip, useFirstVideoGuide } from '../../onboarding/FirstVideoGuide';
import { buildSubtitleSpans } from '../../subtitles/find-vocabulary-matches';
import { PlaybackRecovery } from "../hooks/playback-recovery";
import { requestPlaybackAccess } from "../api/request-playback-access";

/** timeUpdate event'inin native aralığı (saniye) — okunabilirlik için yeterli, gereksiz re-render yaratmayacak kadar seyrek. */
const SUBTITLE_TIME_UPDATE_INTERVAL_SECONDS = 0.25;

type VideoFeedItemProps = {
  guideEligible?: boolean;
  // Chunk 9 review düzeltmesi: base PlayableVideo DEĞİL — bir feed item'daki
  // video her zaman FeedService'in enrichment'ından geçmiş (vocabulary dahil).
  // 2026-10-27 — `playbackUrl` burada KESİN string: feed null taşıyabilir (erişim henüz
  // alınmadı), ama bu component yalnızca GatedVideoFeedItem erişimi aldıktan sonra mount
  // edilir — native player hiçbir zaman URL'siz yaratılmaz.
  video: FeedPlayableVideo & { playbackUrl: string };
  /** true ise bu video ekranda aktif/görünür olan videodur ve oynatılmalıdır. */
  isActive: boolean;
  /** Item boyutu — tek ölçüm kaynağı olarak Feed'den gelir (bkz. Feed.tsx). */
  height: number;
  width: number;
  userId: string;
  scope?: FeedScope;
  /**
   * Chunk 9 — vocabulary chip'lerinin saved/pending durumu. Bu component KENDİ
   * local state'ini tutmuyor: aynı wordId birden fazla videoda görünebildiği
   * için (video_words many-to-many) tek mantıksal gerçek Feed.tsx seviyesindeki
   * useSavedWordIds'te yaşıyor, buraya salt okunur fonksiyonlar olarak akıyor.
   */
  isWordSaved: (wordId: string) => boolean;
  isWordPending: (wordId: string) => boolean;
  /** Chunk 16 — sourceSegmentId opsiyonel: word-tap akışı geçirir, panel-chip akışı geçirmez (bkz. çağrı yerleri). */
  onToggleSaveWord: (wordId: string, sourceSegmentId?: string | null) => void;
};

export function VideoFeedItem(props: VideoFeedItemProps) {
  const [session, setSession] = useState({ generation: 0, position: 0 });
  return <VideoFeedSession key={session.generation} {...props} initialPosition={session.position} onRemount={(position) => setSession((previous) => ({ generation: previous.generation + 1, position }))} />;
}

function VideoFeedSession({
  video,
  isActive,
  height,
  width,
  userId,
  scope = "all",
  isWordSaved,
  isWordPending,
  onToggleSaveWord,
  guideEligible = false,
  initialPosition,
  onRemount,
}: VideoFeedItemProps & { initialPosition: number; onRemount: (position: number) => void }) {
  const guide = useFirstVideoGuide();
  const guiding = guide.videoId === video.id && isActive;
  const insets = useSafeAreaInsets();
  const [sourceOpen, setSourceOpen] = useState(false);
  const resumeAfterSource = useRef(false);

  // useVideoPlayer, component unmount olduğunda player'ı otomatik temizler.
  // Burada sadece başlangıç ayarlarını yapıyoruz (döngü + subtitle sync için
  // timeUpdate aralığı); play/pause kararı isActive'e bağlı olduğu için
  // aşağıdaki useEffect'te veriliyor.
  const player = useVideoPlayer(video.playbackUrl, (playerInstance) => {
    // Akışta komşu videolar da önceden yüklenir. Android'de her oynatıcı için
    // ileri tampon hedefi 10 sn. Expo, ilk oynatma ve yeniden başlama için
    // aynı eşiği kullanır. Zayıf ağda tekrar takılmayı önlemek için 2 sn bekle.
    if (Platform.OS === "android") {
      playerInstance.bufferOptions = { preferredForwardBufferDuration: 10, minBufferForPlayback: 2 };
    }
    playerInstance.loop = true;
    playerInstance.timeUpdateEventInterval =
      SUBTITLE_TIME_UPDATE_INTERVAL_SECONDS;
  });

  // Chunk 10 — video → subtitle → tap → explanation akışı. `activeSegment`
  // player'ın native timeUpdate'ine göre CANLI değişir (bkz. useActiveSubtitle).
  // `openSegment` ise tıklandığı anda SNAPSHOT'lanan, sheet kapanana kadar
  // asla değişmeyen dondurulmuş kopya — ikisi BİLİNÇLİ OLARAK ayrı state:
  // sheet açıkken activeSegment değişse bile (video zaten pause'da, ama seek/
  // stall gibi bir tetikleyici teorik olarak yine de bir timeUpdate üretebilir)
  // gösterilen açıklama ASLA değişmemeli.
  const { activeSegment, syncToTime: syncActiveSubtitleToTime } = useActiveSubtitle(player, video.segments);
  const durationSeconds = video.durationMs / 1000;
  const [currentTimeSeconds, setCurrentTimeSeconds] = useState(0);
  const [progressWidth, setProgressWidth] = useState(0);
  const [openSegment, setOpenSegment] = useState<TranscriptSegment | null>(
    null,
  );
  // Chunk 14 — word-tap: subtitle içindeki bilinen bir vocabulary kelimesine
  // dokunulunca açılan AYRI bir sheet. `openSegment`'le AYNI snapshot deseni
  // (bkz. yukarısı) — ikisi ASLA aynı anda açık olamaz (biri açıkken Modal tüm
  // ekranı kapladığı için diğerine dokunmak mümkün değil), bu yüzden AYNI
  // `wasPlayingBeforeOpenRef`'i güvenle paylaşıyorlar.
  const [openVocabularyWord, setOpenVocabularyWord] =
    useState<VideoVocabularyItem | null>(null);
  // Chunk 16 — kelimenin tıklandığı ANDAKİ segment'in id'si, `openVocabularyWord`
  // ile AYNI snapshot ömrüne sahip (birlikte set/reset edilir). save() bu segment
  // id'sini "gerçek kaynak context" olarak backend'e gönderir — TAHMİNİ bir
  // context ASLA üretilmiyor.
  // 2026-11-17 — id yerine segment'in kendisi tutuluyor: kelime penceresi artık altyazı kelimesi penceresiyle
  // (WordGlossSheet) aynı görünümde ve o da cümleyi gösteriyor. Kaynak context kuralı değişmedi (id aynı yerden).
  const [openVocabularySegment, setOpenVocabularySegment] = useState<TranscriptSegment | null>(null);
  // Ortak kelime penceresinin görüntü girdisi: kararlı nesne (her render'da yenisi oluşmasın; pencere bu kimliğe bağlı efekt çalıştırır).
  const vocabularyEntry = useMemo(
    () => (openVocabularyWord ? { title: openVocabularyWord.word.lemma, gloss: openVocabularyWord.word.gloss } : null),
    [openVocabularyWord],
  );
  const wasPlayingBeforeOpenRef = useRef(false);
  // Altyazıdaki (kürate olmayan) her kelime için offline üretilmiş anlamlar —
  // sadece video aktifken yüklenir, oturum boyunca bellekte kalır (bkz.
  // use-word-glosses.ts). `openGloss`, `openVocabularyWord` ile AYNI snapshot
  // deseni: tıklandığı andaki kelime+anlam, sheet kapanana kadar değişmez.
  const wordGlosses = useWordGlosses(video.id, isActive);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [openGloss, setOpenGloss] = useState<OpenWordGloss | null>(null);

  useEffect(() => {
    if (guideEligible && isActive && activeSegment && guide.step === 'waiting' &&
        buildSubtitleSpans(activeSegment.text, video.vocabulary, wordGlosses?.[activeSegment.id]).some(span => span.word || span.gloss)) {
      guide.begin(video.id);
    }
  }, [guideEligible, isActive, activeSegment, guide.step, guide.begin, video.id, video.vocabulary, wordGlosses]);
  useEffect(() => {
    if (guiding && openVocabularyWord && isWordSaved(openVocabularyWord.word.id)) guide.act('saved');
  }, [guiding, openVocabularyWord, isWordSaved, guide.act]);
  useEffect(() => {
    if (guide.videoId === video.id && !isActive && !['memory', 'account', 'done'].includes(guide.step)) guide.act('skip');
  }, [guide.videoId, guide.step, guide.act, video.id, isActive]);

  function handleSubtitleTap(segment: TranscriptSegment): void {
    if (guiding) guide.act('sentence');
    wasPlayingBeforeOpenRef.current = wantsPlayback.current;
    pauseVideo();
    setOpenSegment(segment);
  }

  function handleCloseSheet(): void {
    if (guiding) guide.act('closeSentence');
    setOpenSegment(null);
    // Sadece açılmadan ÖNCE gerçekten oynatılıyorduysa VE bu item hâlâ aktifse
    // resume et — isActive false'a düşmüşse (kullanıcı scroll etmiş) isActive
    // effect'i zaten paused tutuyor, burada onunla çakışmamalıyız.
    if (wasPlayingBeforeOpenRef.current && isActive) {
      playVideo();
    }
  }

  function handleVocabularyWordTap(
    word: VideoVocabularyItem,
    segment: TranscriptSegment,
  ): void {
    if (guiding) { guide.act('word'); if (isWordSaved(word.word.id)) guide.act('saved'); }
    wasPlayingBeforeOpenRef.current = wantsPlayback.current;
    pauseVideo();
    setOpenVocabularyWord(word);
    setOpenVocabularySegment(segment);
  }

  function handleCloseVocabularySheet(): void {
    if (guiding) guide.act('closeWord');
    setOpenVocabularyWord(null);
    setOpenVocabularySegment(null);
    if (wasPlayingBeforeOpenRef.current && isActive) {
      playVideo();
    }
  }

  function handleGlossTap(word: string, gloss: string, lemma?: string): void {
    if (guiding) guide.act('word');
    wasPlayingBeforeOpenRef.current = wantsPlayback.current;
    pauseVideo();
    setOpenGloss({ word, gloss, lemma, segmentId: activeSegment?.id, sentence: activeSegment?.text });
  }

  function handleCloseGlossSheet(): void {
    if (guiding) guide.act('closeWord');
    setOpenGloss(null);
    if (wasPlayingBeforeOpenRef.current && isActive) {
      playVideo();
    }
  }

  // watchedMs'i "isActive olduğu wall-clock süre" ile ölçmüyoruz — bu, buffering/
  // loading sırasında player henüz hiçbir kare oynatmıyorken bile süreyi şişirir.
  // Bunun yerine player'ın kendi `playingChange` event'ini dinliyoruz: bu event
  // native player'ın GERÇEKTEN oynatma durumuna göre tetiklenir (buffer/stall
  // sırasında isPlaying false'a düşer). accumulatedMsRef önceki kapanmış play
  // segment'lerinin toplamı; playingSinceRef şu an açık olan (henüz kapanmamış)
  // segment'in başlangıç zamanı, segment yoksa null.
  const accumulatedMsRef = useRef(0);
  const playingSinceRef = useRef<number | null>(null);

  useEventListener(player, "playingChange", ({ isPlaying }) => {
    if (isPlaying) {
      playingSinceRef.current = Date.now();
      return;
    }
    if (playingSinceRef.current !== null) {
      accumulatedMsRef.current += Date.now() - playingSinceRef.current;
      playingSinceRef.current = null;
    }
  });

  useEventListener(player, "timeUpdate", ({ currentTime }) => {
    setCurrentTimeSeconds(currentTime);
  });

  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [userPaused, setUserPaused] = useState(false);
  const wantsPlayback = useRef(false);
  const foreground = useRef(AppState.currentState !== "background" && AppState.currentState !== "inactive");
  const activeRef = useRef(isActive);
  activeRef.current = isActive;
  const recovery = useMemo(() => new PlaybackRecovery(
    player, video.playbackUrl,
    async () => {
      const result = await requestPlaybackAccess(video.id, scope, userId);
      return result.status === "granted" ? result.playbackUrl : null;
    },
    () => {
      wantsPlayback.current = false;
      setPlaybackError("Bu video oynatılamadı.");
    },
    Date.now,
    () => activeRef.current && foreground.current && wantsPlayback.current,
  ), [player, video.id, video.playbackUrl, scope, userId]);

  function pauseVideo(): void {
    wantsPlayback.current = false;
    recovery.cancel();
    player.pause();
  }

  function playVideo(): void {
    wantsPlayback.current = true;
    if (!foreground.current || !activeRef.current) return;
    if (recovery.start()) player.play();
  }

  useEffect(() => {
    const timer = setInterval(() => {
      if (activeRef.current && foreground.current && wantsPlayback.current) void recovery.tick();
    }, 1000);
    const subscription = AppState.addEventListener("change", (state) => {
      foreground.current = state === "active";
      if (!foreground.current) {
        recovery.cancel();
        player.pause();
      } else if (activeRef.current && wantsPlayback.current) {
        if (recovery.start()) player.play();
      }
    });
    return () => {
      clearInterval(timer);
      subscription.remove();
      recovery.cancel();
    };
  }, [player, recovery]);

  function retryPlayback(): void {
    if (!isActive || !foreground.current) return;
    setPlaybackError(null);
    setUserPaused(false);
    wantsPlayback.current = true;
    if (!recovery.retry()) {
      onRemount(recovery.resumePosition);
      return;
    }
    void recovery.tick();
  }

  const pendingInitialPosition = useRef(initialPosition);

  // Aktiflik değiştiğinde player'ı buna göre başlat/durdur. FlatList kaydırma
  // akıcılığı için ekran dışındaki komşu öğeleri de mount edilmiş tutabilir —
  // bu yüzden "oynatma" isActive === true olduğunda play() çağırmaya değil,
  // isActive === false olduğunda AÇIKÇA pause() çağırmaya dayanıyor.
  useEffect(() => {
    if (isActive) {
      // Yeni bir exposure başlıyor — normalde önceki exposure'ın cleanup'ı zaten
      // sıfırlamış olur, yine de açıkça sıfırlıyoruz.
      accumulatedMsRef.current = 0;
      playingSinceRef.current = null;
      // Kullanıcı geri bildirimi — video yarıda kaydırılıp geri dönüldüğünde
      // kaldığı yerden DEĞİL, baştan başlamalı (her video için, tutarlı bir
      // kural): bu bir TikTok/Reels-tarzı feed, altyazı-senkron bir öğrenme
      // videosuna cümlenin ortasından dönmek, baştan izlemekten daha kafa
      // karıştırıcı. `pause()` currentTime'ı hiç sıfırlamıyordu (bkz. aşağıdaki
      // else dalı) — bu yüzden reset burada, YENİDEN aktif olma anında yapılıyor
      // (pasife geçerken değil — geçiş sırasında görünür bir "başa sıçrama"
      // titremesi yaratmamak için).
      const canReplay = recovery.reset();
      setUserPaused(false);
      setPlaybackError(null);
      const position = pendingInitialPosition.current;
      pendingInitialPosition.current = 0;
      if (canReplay && position > 0) player.currentTime = position;
      else if (canReplay && foreground.current) player.replay();
      setCurrentTimeSeconds(position);
      syncActiveSubtitleToTime(position);
      playVideo();
    } else {
      pauseVideo();
    }

    // Bu cleanup, isActive === true İKEN kurulan bir effect run'ının kapanışında
    // çalışır — yani ya isActive false'a dönüyor ya da component isActive:true
    // durumdayken unmount ediliyor. Her iki durum da bu exposure'ın sonu: henüz
    // açık bir play segment'i varsa (native pause event'i asenkron geldiği için
    // henüz kapanmamış olabilir) burada wall-clock ile kapatılıyor, ardından
    // toplam watchedMs tek bir event olarak raporlanıyor. isActive === false iken
    // kurulan run'ların cleanup'ı hiçbir şey yapmaz (o exposure zaten yok).
    // 2026-12-09 — arka plana geçiş: kullanıcı videoyu izleyip uygulamayı O VİDEODAYKEN kapatırsa cleanup
    // (kaydırma/unmount) hiç çalışmaz ve olay kaybolurdu; sunucu videoyu "izlenmedi" sayıp yeni açılışta yine
    // öne alırdı. Bu yüzden `background`'a geçerken o ana kadarki süre de gönderilir (flush: birikim sıfırlanır,
    // açık segment 'şimdi'ye kayar; sonradan gelen kaydırma olayı aynı süreyi iki kez saymaz). Yalnız
    // `background` (iOS `inactive` bildirim/kontrol merkezi gibi geçici durumlarda da tetiklenir: olayı gereksiz bölerdi).
    const appStateSubscription = isActive
      ? AppState.addEventListener("change", (next) => {
          if (next !== "background") return;
          const flushed = flushWatchExposure({ accumulatedMs: accumulatedMsRef.current, playingSince: playingSinceRef.current }, Date.now());
          accumulatedMsRef.current = flushed.next.accumulatedMs;
          playingSinceRef.current = flushed.next.playingSince;
          if (flushed.watchedMs > 0) recordVideoWatchEvent(video.id, flushed.watchedMs).catch(() => {});
        })
      : null;

    return () => {
      appStateSubscription?.remove();
      if (!isActive) {
        return;
      }
      const ended = endWatchExposure({ accumulatedMs: accumulatedMsRef.current, playingSince: playingSinceRef.current }, Date.now());
      accumulatedMsRef.current = ended.next.accumulatedMs;
      playingSinceRef.current = ended.next.playingSince;
      if (ended.watchedMs > 0) {
        recordVideoWatchEvent(video.id, ended.watchedMs).catch(() => {
          // Chunk 5'teki quiz-answer hata davranışıyla aynı minimalist tutum:
          // ayrı bir retry/hata UI'ı yok, sessizce yutuluyor.
        });
      }
    };
  }, [isActive, player, video.id, userId]);

  const panelOpen = openSegment !== null || openVocabularyWord !== null || openGloss !== null || feedbackOpen || sourceOpen;

  function handleProgressPress(event: GestureResponderEvent): void {
    if (!isActive || panelOpen) return;
    const targetSeconds = seekTimeFromTap(event.nativeEvent.locationX, progressWidth, durationSeconds);
    player.currentTime = targetSeconds;
    setCurrentTimeSeconds(targetSeconds);
    // Native timeUpdate, duraklatılmış player'da platforma göre gecikebilir.
    // Altyazıyı aynı zaman eşleştirmesiyle hemen güncellemek bu yarışı kaldırır.
    syncActiveSubtitleToTime(targetSeconds);
  }

  return (
    // 2026-09-30 — animasyon içeriği "contain" ile (kırpmadan) gösteriliyor, bu
    // yüzden geniş ekran kaynak letterbox/pillarbox boşluk bırakıyor. O boşluk,
    // sabit siyah yerine içerik hazırlığında (ffmpeg kare ortalaması, TEK
    // SEFERLİK) hesaplanmış `video.backgroundColor` ile dolduruluyor — ikinci
    // bir video/görsel katmanı YOK (performans kararı), sadece container'ın
    // arka plan rengi. "cover" ile gösterilen genel içerikte backgroundColor
    // hep null'dır (video zaten ekranı dolduruyor), bu yüzden davranış değişmez.
    <View style={[styles.container, { height, width, backgroundColor: video.backgroundColor ?? "#000" }]}>
      <VideoView
        player={player}
        style={styles.video}
        contentFit={video.category === "animation" ? "contain" : "cover"}
        nativeControls={false}
      />
      <Pressable onPress={() => { wasPlayingBeforeOpenRef.current = wantsPlayback.current; pauseVideo(); setFeedbackOpen(true); }} accessibilityRole="button" accessibilityLabel="Video hakkında geri bildirim gönder" style={{ position: "absolute", top: 12, right: 12, minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center", backgroundColor: "#211b2cdd", borderRadius: 12 }}><Text style={{ color: "#eee", fontSize: 22 }}>⋯</Text></Pressable>
      <VideoFeedbackSheet videoId={video.id} open={feedbackOpen} onClose={() => { setFeedbackOpen(false); if (wasPlayingBeforeOpenRef.current && isActive) playVideo(); }} />
      {video.attribution && (
        <>
          <Pressable
            style={{
              position: "absolute",
              top: 16,
              left: 16,
              backgroundColor: "#211b2cdd",
              borderRadius: 8,
              padding: 10,
            }}
            accessibilityRole="button"
            accessibilityLabel="Sahnenin kaynak ve lisans bilgisi"
            onPress={() => {
              resumeAfterSource.current = wantsPlayback.current;
              pauseVideo();
              setSourceOpen(true);
            }}
          >
            <Text style={{ color: "#d7c5ff", fontSize: 12 }}>
              {video.attribution.title} · {video.attribution.license}
            </Text>
          </Pressable>
          <VideoAttributionSheet
            attribution={video.attribution}
            open={sourceOpen}
            onClose={() => {
              setSourceOpen(false);
              if (resumeAfterSource.current && isActive) playVideo();
            }}
          />
        </>
      )}
      {playbackError && (
        <View style={styles.playbackErrorOverlay}>
          <Text style={styles.playbackErrorText}>{playbackError}</Text>
          <Pressable accessibilityRole="button" onPress={retryPlayback} style={{ padding: 14 }}>
            <Text style={styles.playbackErrorText}>Tekrar dene</Text>
          </Pressable>
        </View>
      )}
      <View
        style={[
          styles.learningDock,
          { paddingBottom: Math.max(insets.bottom, 12) + 8 },
        ]}
      >
        <GuideTip steps={['word', 'sentence']} visible={guiding && !openSegment && !openVocabularyWord && !openGloss && !!activeSegment} />
        <ScrollView
          key={activeSegment?.id ?? "gap"}
          style={{ maxHeight: height * 0.3 }}
          showsVerticalScrollIndicator={false}
          bounces={false}
        >
          <SubtitleOverlay
            segment={activeSegment}
            onPress={handleSubtitleTap}
            vocabulary={video.vocabulary}
            onPressWord={handleVocabularyWordTap}
            glosses={activeSegment ? wordGlosses?.[activeSegment.id] : undefined}
            onPressGloss={handleGlossTap}
          />
        </ScrollView>
        {activeSegment && <Pressable accessibilityRole="button" onPress={() => { if (isActive) { const targetSeconds = activeSegment.startMs / 1000; player.currentTime = targetSeconds; setCurrentTimeSeconds(targetSeconds); syncActiveSubtitleToTime(targetSeconds); setUserPaused(false); playVideo(); } }} style={{ alignSelf: "flex-end", minHeight: 44, paddingHorizontal: 14, justifyContent: "center", borderRadius: 12, backgroundColor: "#211b2cdd" }}><Text style={{ color: "#d7c5ff", fontSize: 13 }}>↺ Cümleyi tekrar dinle</Text></Pressable>}
        <View style={styles.progressRow}>
          <Text style={styles.progressTime}>{formatVideoTime(currentTimeSeconds)}</Text>
          <Text style={styles.progressTime}>{formatVideoTime(durationSeconds)}</Text>
        </View>
        <View style={styles.progressControlsRow}>
          {isActive && !playbackError && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={userPaused ? "Videoyu oynat" : "Videoyu duraklat"}
              onPress={() => {
                if (userPaused) playVideo(); else pauseVideo();
                setUserPaused(!userPaused);
              }}
              style={styles.playPauseControl}
            >
              <Text style={{ color: "#fff" }}>{userPaused ? "\u25b6" : "\u2161"}</Text>
            </Pressable>
          )}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Videoda ileri veya geri sar, ${formatVideoTime(currentTimeSeconds)} / ${formatVideoTime(durationSeconds)}`}
            accessibilityState={{ disabled: panelOpen || !isActive }}
            disabled={panelOpen || !isActive}
            onLayout={({ nativeEvent: { layout } }) => setProgressWidth(layout.width)}
            onPress={handleProgressPress}
            style={[styles.progressTouchTarget, styles.progressTouchTargetFlex, panelOpen && styles.progressDisabled]}
          >
            <View style={styles.progressTrack}>
              <View style={[styles.progressFill, { width: `${Math.min(100, Math.max(0, (currentTimeSeconds / durationSeconds) * 100 || 0))}%` }]} />
            </View>
          </Pressable>
        </View>
        <ExplanationSheet
          guideVisible={guiding}
          segment={openSegment}
          vocabulary={video.vocabulary}
          onClose={handleCloseSheet}
        />
        <VocabularyWordSheet
          guideVisible={guiding}
          entry={vocabularyEntry}
          sentence={openVocabularySegment?.text}
          onClose={handleCloseVocabularySheet}
          isSaved={
            openVocabularyWord ? isWordSaved(openVocabularyWord.word.id) : false
          }
          isPending={
            openVocabularyWord
              ? isWordPending(openVocabularyWord.word.id)
              : false
          }
          // İki AYRI niyet (bkz. VocabularyWordSheet): toggle yalnız kelimenin GERÇEK durumu niyetle uyuşuyorsa çağrılır —
          // "kaydet" zaten kayıtlıyken ya da "çıkar" kayıtlı değilken (durum/prop kayması) yanlış yönde işlem yapmaz.
          // Kaynak segment id'si değişmedi: dokunulan segmentin kendisi, TAHMİNİ bir segment asla üretilmez.
          onSave={() => {
            if (openVocabularyWord && !isWordSaved(openVocabularyWord.word.id)) {
              onToggleSaveWord(openVocabularyWord.word.id, openVocabularySegment?.id ?? null);
            }
          }}
          onRemove={() => {
            if (openVocabularyWord && isWordSaved(openVocabularyWord.word.id)) {
              onToggleSaveWord(openVocabularyWord.word.id, openVocabularySegment?.id ?? null);
            }
          }}
        />
        <WordGlossSheet entry={openGloss} onClose={handleCloseGlossSheet} guideVisible={guiding} onSaved={() => { if (guiding) guide.act('saved'); }} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    backgroundColor: "#000",
  },
  video: {
    flex: 1,
  },
  playbackErrorOverlay: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#000",
  },
  playbackErrorText: {
    color: "#fff",
    fontSize: 15,
    paddingHorizontal: 32,
    textAlign: "center",
  },
  learningDock: {
    position: "absolute",
    bottom: 0,
    left: 0,
    right: 0,
    paddingHorizontal: 16,
    gap: 10,
  },
  progressRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    marginBottom: -10,
  },
  progressTime: {
    color: "#eee",
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  progressControlsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  playPauseControl: {
    width: 38,
    height: 38,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 19,
    backgroundColor: "#211b2cdd",
  },
  progressTouchTarget: {
    minHeight: 44,
    justifyContent: "center",
  },
  progressTouchTargetFlex: {
    flex: 1,
  },
  progressDisabled: {
    opacity: 0.45,
  },
  progressTrack: {
    height: 3,
    borderRadius: 2,
    overflow: "hidden",
    backgroundColor: "#ffffff55",
  },
  progressFill: {
    height: "100%",
    backgroundColor: "#d7c5ff",
  },
});
