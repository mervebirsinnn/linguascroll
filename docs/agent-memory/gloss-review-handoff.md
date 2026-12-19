# Glow sözlük düzeltmesi — devir notu (2026-12-13)

## Çalışma yeri

- Kod ve kalıcı ilerleme: `C:\Users\merve\OneDrive\Masaüstü\LinguaScroll\.gloss-work` (ayrı yerel klon, `codex/dictionary-gloss-completion` temelinde). Eski kök checkout'ta bu sözlük hattı yok.
- Çalıştırıcı: `.gloss-work/apps/api/src/words/run-gloss-review.ts`; test: aynı dizindeki `.spec.ts`. Kod `7f94d37` commit'i ve PR #36 ile `master` dalına merge edildi (`2a96544`).
- Kontrol noktası: `.gloss-work/apps/api/content/words/gloss-review.checkpoint.json` (commit edilmemiş yerel dosya). Silme veya sıfırlama. İçinde kaynak özeti, tamamlanan batch'ler ve hakem bekleyen adaylar var.
- Kök `apps/api/.env` Gemini anahtarını içeriyor. İçeriğini ekrana dökme; çalıştırıcı `DOTENV_CONFIG_PATH` ile yükler.

## Mevcut durum

- 2026-12-15 11:17 İstanbul — 412/427'de kota nedeniyle durduktan sonra son 15 parti Codex ile tamamlandı. Checkpoint 427/427, bekleyen grup yok. `.gloss-work/apps/api/content/words/` içinde `gloss-review.verified.json` (8.055 satır) ve `gloss-review.held.json` (2.587 satır) checkpoint ile birebir eşleşiyor. Son günlük `gloss-review.codex.20261215-110702.log`.
- Yerel salt okunur dry-run: 8.020 insert, 35 update, 0 skip. Plan SHA-256 `557ad74ead5e681f5f254739e7522623d49c7dded5f2cb0e785a2cc239bb57ef`. Verified dosyası SHA-256 `bc3c64640fbfb4dbaf9f7cc9f827887d9d4659ff1f7050a7e30c5ce5c7d168f4`. Yerel veritabanına uygulama yapılmadı.
- 2026-12-15 13:58 İstanbul — Kullanıcının isteğiyle doğrulanmış Glow değişiklikleri canlı Neon'a uygulandı. Toplam 900 insert, 2.859 update, 4.285 zaten aynı. Son salt okunur denetim: 8.044 eşleşme, 0 fark. Metni değişmiş 72 satır güncel canlı cümleyle yeniden denetlendi; 61 onay ve 11 inceleme. İlk 2.587 held satır da yazılmadı. Canlı `/words/glosses-v2` 123 örnekte yeni başlığı ve anlamı döndürdü. Üç eski kayıtlı kelime aynı kimlikleri ve kullanıcı bağlantıları korunarak güncellendi. Güvenli eşleşme kurulamayan dokuz eski kayıtlı kelime yazılmadı.
- Aktarım araçları: `.gloss-work/apps/api/rollout-gloss-production.cjs` ve `reconcile-gloss-production.cjs`. Üretim planları, ek denetim ve dört geri alma dosyası `content/words/gloss-review.production-20261215-verified.*` önekli. Tam `content/words/neon-pre-gloss-2026-12-15-verified.dump` yedeği baştan sona okundu. SHA-256 `1d90577343c53434e9debf9dd8f9557973870b2487fdbaf60f0f4614dd1a744d`.
- Codex koşusu `--batches-per-request 6` ile eski checkpoint planını değiştirmeden istek başına en fazla 6 batch işler. Gruplu hakem adayları checkpoint v2 kullanır. Grup tamamlandığında dosya v1'e döner. `--max-batches` bekleyen grup boyutunu karşılamalıdır. Hakem isteği her cümleyi bir kez gönderir ve onaylanan adayları indeksleriyle alır.
- `codex-gloss-client.ts` geçici klasör temizlenemezse uyarı verir. Beş dakikalık zaman aşımında süreç kapandıktan sonra yalnız o çağrıyı en çok iki kez daha dener. Kota hatalarını yeniden denemez.
- Codex ile devam ederken aşağıdaki komuta `--provider codex` ekle. Gemini anahtarını yüklemek gerekmez. İnceleme yerel DB'yi yalnızca okur.

- Yerel Docker `api-postgres-1` başlatıldı. Yerel veritabanına `0025_dictionary_lemmas` migration'ı uygulandı. Başlangıç sayımı: 157 İngilizce video, 1.279 segment, 47 mevcut gloss satırı.
- 2026-12-13: Üretim Neon kaynağı checkpoint ile eşleşmedi (1.745 segment, 11.825 gloss). 368 doğrulanmış satırdan 253 segment üretimde yoktu, 86 satır zaten aynı değerdeydi, aynı metindeki 29 satır farklı mevcut gloss taşıyordu. Bu 29 satır mevcut üretim değerleri beklenen eski değer alınarak `gloss-review.production-matched.json` dosyasına ayrıldı. Tam `neon-pre-gloss-2026-12-13.dump` yedeği (SHA-256 `AA07AF733E966C6817A259470B38AAA7D1C38DED5893DC39D049A7A534713069`) alındı; dry-run 29 update/0 skip gösterdi; korumalı apply 29 update yaptı. Sonraki dry-run 29 unchanged/0 skip gösterdi. Plan ve rollback dosyaları `.gloss-work/apps/api/content/words/` içindedir. 253 uyumsuz satır üretime yazılmadı.
- Üç odaklı test, API ve mobil TypeScript, 26 iOS release ayar testi geçti; bağımsız reviewer son kodda engelleyici bulgu görmedi. iOS 1.0.0 (16) build ve TestFlight gönderimi EAS'te tamamlandı.

## Gemini ile sürdürme (eski yöntem)

PowerShell'de `.gloss-work/apps/api` dizininden çalıştır:

```powershell
$env:DOTENV_CONFIG_PATH='C:\Users\merve\OneDrive\Masaüstü\LinguaScroll\apps\api\.env'
$env:DATABASE_URL='postgres://linguascroll:linguascroll@localhost:5432/linguascroll'
node dist/words/run-gloss-review.js --checkpoint content/words/gloss-review.checkpoint.json --verified-out content/words/gloss-review.verified.json --held-out content/words/gloss-review.held.json --max-segments 3 --max-batches 8
```

Önce Docker Postgres'in çalıştığını doğrula. `max-segments` değerini 3'ten değiştirme: checkpoint bu değeri korur ve farklı planı reddeder. `max-batches` bir koşuda en fazla kaç yeni batch işleneceğidir; kota dolunca betik durur. `pending` adaylar yeniden üretici çağrısı yapmadan hakeme gider. Aynı komutla sonraki günlerde devam edilebilir. Gemini üretici ve hakem ayrı istek tüketir. Gerçek API bekleme süresini esas al.

## Tamamlanma ve uygulama

Tüm batch'ler bitince `gloss-review.verified.json` ve `gloss-review.held.json` oluşur. `held` satırlarını insan incelemesine ayır. `docs/dictionary-gloss-fix.md` içindeki yedek, dosya SHA-256, dry-run plan özeti ve apply sırasını izle. Yerel DB'ye bile doğrulanmamış satır yazma. Üretim kaynak özeti farklıdır; sonraki batch sonuçlarını da aynı segment metni ve mevcut değer koşullarıyla karşılaştırmadan üretime uygulama.
