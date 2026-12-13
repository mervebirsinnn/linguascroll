# Sözlük anlamı düzeltme hattı

Altyazı kelime kartı, kaydetme ve tekrar ekranlarında aynı sözlük biçimi ve bağlamsal Türkçe
anlamın görünmesi için kullanılan, **üretime yazmadan önce her adımı doğrulayan** hat.

## Neden bu yapı

- Gemini ücretsiz katmanı günde 20 istekle sınırlı (`429 ... 20 requests per day`). İş, kalıcı
  ilerleme kaydıyla ve toplu isteklerle bölünür; kota bitince çalıştırıcı durur, ertesi gün devam eder.
- "Doğrulayıcıdan geçti" ≠ "doğru". Yapısal kurallar (`parseGlossOutput`, `knownGlossError`) çekim
  parçalarını, çok anlamlı çevirileri, yardımcı `have → olmak`, olumsuz mastarı vb. eler; ama
  `anyway → "nasıl olsa"` veya `dreams → "rüya"` gibi anlam kaymalarını yakalayamaz. Bu yüzden
  yazılacak **her** satır ayrı bir hakem isteğinde (bağlam + lemma + anlam) tek tek yargılanır.
- Örneklem kontrolü hiçbir zaman toplu doğruluk kanıtı sayılmaz.

## Parçalar (`apps/api/src/words`)

| Dosya | Görev |
|---|---|
| `generate-word-glosses.ts` | Üretici ve doğrulayıcı. `generateGlossesForSegmentWords` yalnız verilen kelimeleri ister; `knownGlossError` bilinen hata sınıflarını eler. |
| `gloss-review-pipeline.ts` | Toplu plan (`planGenerationBatches`), hakem (`judgeGlossRows`), karar (`decideRow`), kota tespiti (`detectQuotaExhaustion`). |
| `run-gloss-review.ts` | Salt okunur DB taraması, toplu Gemini üretimi ve hakemi, atomik checkpoint, kota sonunda durma; tamamlandığında verified ve held dosyaları. |
| `apply-verified-glosses.ts` | Yalnız `verified` satırları yazar: ekler veya beklenen eski değeri taşıyan satırı günceller, **silmez**. |
| `reconcile-saved-dictionary.ts` | Kayıtlı kelimeleri (`words`) yerinde günceller; `word_id` korunduğu için tekrar geçmişi bozulmaz. |

## Karar kuralı

Bir satır yalnız (1) `knownGlossError` boşsa **ve** (2) hakem `ok` dediyse `verified` olur.
Hakem `fix` veya `unsure` derse, ya da kural hatası varsa satır `held` olur ve **otomatik
uygulanmaz**; insan incelemesine kalır.

## Yazma adımları (her biri geri alınabilir)

İnceleme üretimi: `pnpm words:review-glosses --checkpoint <kalıcı-yol> --verified-out <yeni-verified.json> --held-out <yeni-held.json> --max-batches 1`.
Her çalıştırma en fazla bir batch işler; aynı checkpoint ile sürdürülür. Üretim ve hakem Gemini kotasından ayrı ayrı istek kullanır. Verified/held dosyaları yalnız bütün batch'ler tamamlanınca oluşturulur; held satırlar insan tarafından incelenmeden uygulanmaz.

1. Yedek: `pg_dump --format=custom` (SHA-256 kaydedilir).
2. Dry-run (salt okunur, `REPEATABLE READ`): `node dist/words/apply-verified-glosses.js --file verified-rows.json --reviewed-rows-sha256 <sha>`
   plan özetini (`planSha256`) ve eklenecek/güncellenecek sayıları yazar.
3. Apply: aynı komut + `--apply --backup <yeni dosya> --reviewed-plan-sha256 <planSha256>`.
   Tablo kilidi altında plan yeniden hesaplanır; özet uyuşmazsa veya herhangi bir satır
   uygulanamazsa hiçbir şey yazılmaz. Yedek (`wx`) yalnız değişecek mevcut satırları ve eklenen anahtarları içerir.
4. Kayıtlı kelimeler: doğrulanmış video anlamları kanıt alınarak `reconcile-saved-dictionary` ile uzlaştırılır
   (passage'e bağlı ve kaynağı doğrulanamayan kayıtlar atlanır).

`DATABASE_URL` ortam değişkeniyle verilir; bağlantı bilgisi hiçbir çıktıya yazılmaz.
