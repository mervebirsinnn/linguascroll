# Claude ↔ Codex iş paylaşımı ve karşılıklı inceleme (2026-11-23)

Bu not, açık işleri iki ajan arasında bölmek ve birbirinin çıktısını incelemek için yazıldı. Commit edilmedi; yerel dosyadır.
Ortak kurallar: Merve'nin onayı olmadan commit/push/merge/deploy/migration/Neon/R2/build yok. `.env` okunmaz/yazılmaz.
Aynı dosyayı iki ajan aynı anda düzenlemez; her işin sahibi aşağıda. Sahibi olmayan ajan o dosyaya yalnızca inceleme notu yazar.

## 1) Açık işler ve sahipleri

| # | İş | Sahip | İnceleyen |
|---|----|-------|-----------|
| A | **Üretimdeki 48 metin hangi sürüm?** Neon'daki `b1/b2/c1/c2` paketlerinin (claude-02 + diğer 12 hariç) hash'ini `docs/content/passages-original/packs/*.json` final dosyalarıyla karşılaştır. Farklıysa slug/sortOrder değiştirmeden yeniden yayın planı çıkar (uygulama onaya bağlı). | **Codex** (Neon erişimi var) | Claude: karşılaştırma çıktısını ve plan diff'ini okur |
| B | **Yayınlanan içerik repoda yok.** `docs/content/passages-original/` (claude-02 modülleri, build/lint betikleri, 48 JSON) için `origin/master`'dan yeni branch + PR. Public repo kuralı geçerli (NYT/FT/NewScientist yok). | **Claude** hazırlar, Merve onaylayınca push/PR | Codex: PR'ı özgünlük/kaynak kuralına göre inceler |
| C | **Cevap silme düzeltmesi** (`DELETE /passages/answers` + mobil çağrı) yayında değil. Yerelde: worktree `LinguaScroll-fix2`, branch `fix/passages-reset-answers`, commit `2722273` (itilmedi). Sıra: API deploy → yeni mobil build. | **Claude** (kod hazır; push/PR onay bekler) | Codex: API+mobil diff incelemesi, e2e/CI |
| D | **Gramer Pratiği videoları (25 video)** R2'ye ve Neon'a yayınlandı mı? Yayınlanmadıysa tek oturumda yayınla (önce `--check`). `approved/` dosyaları master'da (d40 + C1/C2 dahil). | **Codex** doğrular/yayınlar (Merve onayıyla) | Claude: yayın öncesi `--check` çıktısını ve yayın sonrası feed doğrulamasını inceler |
| E | **Kaynak doğrulaması (satır satır):** NIST NISTIR 8312 "knowledge limits" cümlesi (AND), Imperial 2010 panel sayfası, AMNH (Watanabe) transkripti, NSF `moment-changed-earth`, Cell DOI `10.1016/j.cell.2020.01.012`, Hobbes *De Corpore* II.11.7, Turing ve Searle DOI'leri. | **Codex** | Claude: bulguları kaynak modüllerde düzeltir |
| F | **Soru kalitesi:** C1/C2 detail ve vocabulary soruları hâlâ kolay; B1/B2 bazı çeldiriciler kolay elenir. Düzeltmeden SONRA Codex'in bağımsız çözümünü yinele (anahtarsız, son JSON'lardan). | **Claude** düzeltir | **Codex** anahtarsız çözer (192 soru) |
| G | **Cihaz doğrulaması:** ilk video hayalet rehberi temiz kurulumda; Android build 7; iOS giriş/mağaza metni güncel mi. | **Merve + Codex** | Claude: checklist'i gözden geçirir |

## 2) İnceleme protokolü

1. İşi yapan ajan, değişen dosyaları ve çalıştırdığı komutların çıktısını (ör. "N paket doğrulandı") not olarak bırakır.
2. İnceleyen ajan **salt okunur** çalışır; bulguları dosya/satır + etki + en küçük güvenli düzeltme olarak yazar.
3. Çözümlenmemiş bulgu varken iş bitmiş sayılmaz; uygulanmayacak bulgu kanıtla gerekçelendirilir.
4. İçerik incelemesi **anahtarsız**: soru metni ve şıklar verilir, doğru şık, trapType ve gerekçe verilmez; her yanlış şık için metinsel eleme gerekçesi istenir.
5. Önemli düzeltmeler (olgu, doğru şık, slug/sortOrder) ikinci kez incelenir.

## 3) Bilinen durum (Claude'un son raporundan)

- Final paketler: `docs/content/passages-original/packs/` (60 dosya; benim 48'im + önceki 12). Önceki 12'nin hash'i değişmedi.
- Resmi doğrulayıcı: `node dist/passages/publish-passages.js --dir <klasör>` → "48 paket doğrulandı" / "60 paket doğrulandı" (DB'ye yazmaz).
- Bağımsız çözüm: 192 soruda anahtarla uyuşmayan 0; düzeltme sonrası 37 değişen soruda 0.
- Hash'ler: `packs/*.json` içeriği son durumdur; üretim sürümü bilinmiyor (iş A).
- Yerel branch durumu: ana klasör `feat/passages-contract` (eski kopya, PUSH EDİLMEZ); claude-02 dosyaları orada **takipsiz**.

## 4) Çakışma önleme

- `docs/content/passages-original/claude-02/` ve `build-claude-02.mjs`, `lint-claude-02.mjs`: **Claude**.
- `docs/content/passages-original/` içindeki diğer 12 paket ve `codex-01/`, `build-codex-01.mjs`, `build-site-c1c2.mjs`: **Codex**.
- API/mobil kod: değişiklik yapan açık PR'ın sahibi; diğer ajan yalnızca inceler.
