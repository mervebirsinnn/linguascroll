# AGENTS.md

Bu proje üzerinde çalışan ajanlar için kalıcı çalışma kuralları.

## Düşük maliyetli bağlam akışı

- Oturuma yalnız bu kurallar, ilgili alt dizinin kuralları ve görevin kısa tanımıyla başla. `CLAUDE.md` ve `docs/agent-memory/README.md` içinden yalnız ilgili başlıkları oku; bütün bellek belgelerini veya kaynak ağacını başlangıçta yükleme.
- Kaynak dosya açmadan önce yerel `python tools/code-index.py build` komutuyla indeksi artımlı olarak güncelle; ardından `search`, `symbol` ve `deps` sorgularıyla ilgili sembol ve bağımlılıkları bul. `show` ile sınırlı kaynak bölümünü, yakındaki gerekçe yorumlarını ve gereken testleri oku. İndeks yetersiz veya eksikse olağan, kapsamı dar `rg` ve dosya aramasını kullan; indeks bulunmazsa ilk oluşturma ve kurtarma için daha geniş tarama yapılabilir.
- Aynı oturumda değişmemiş dosyayı yeniden okuma; önce eldeki notlara ve önceki araç sonucuna bak. Görev büyüdükçe yalnız etkilenen çağıranları, şemaları ve testleri ekle. Doğruluk, güvenlik veya hata ayıklama gerektiriyorsa tam kaynak incelemesine izin verilir.
- Terminal, test ve Git diff çıktısını yol, aralık ve satır sayısıyla sınırla; hata durumunda gerekli ayrıntıyı ayrıca aç. Değişikliklerden sonra indeksi artımlı güncelle ve `docs/agent-memory/` içinde yalnız etkilenen bilgiyi düzelt. Oturum devrine yalnız yeni kararları, değişiklikleri ve çözülmemiş konuları kısa biçimde yaz.

## Çoklu ajan çalışma düzeni

- Bağımsız görevleri mutlaka `worker` alt ajanlarına aynı dağıtım turunda paralel olarak ver; bir worker'ın bitmesini bekleyip sıradakini başlatma. Eşzamanlı ajan sınırına uy; kapasiteyi aşan işleri sonraki gruba al. Birbirinin çıktısına bağlı görevleri bağımlılık sırasıyla yürüt.
- Paralel çalışan ajanlara asla aynı dosyayı düzenletme. Görev dağıtımında her worker'a açık ve ayrı hedef dosyalar ata; ana ajan da worker'ın sahip olduğu dosyaları iş bitene kadar düzenlemesin. Ortak dosyaya ihtiyaç doğarsa düzenlemeleri sırala ve dosya sahipliğini açıkça devret.
- Tek dosyalık basit düzeltmelerde `reviewer` ajanını çağırma. Bu istisna, paralel worker çalıştırılmayan işler içindir.
- Görev kapsamında 3 veya daha fazla dosya değiştiğinde **veya** paralel worker'lar işlerini bitirdiğinde mutlaka bağımsız bir `reviewer` ajanı çağır. Reviewer yalnızca salt okunur inceleme yapar; dosya değiştirmez.
- Reviewer'ın bulduğu geçerli mimari, mantık ve kalite sorunlarını ana ajan veya ilgili worker düzeltmeden görevi bitmiş sayma. Bir bulgu uygulanmayacaksa kanıtla gerekçelendir; çözümlenmemiş bulguyu sessizce atlama. Düzeltmeleri ilgili kontrollerle doğrula; önemli düzeltmelerin etkilenen kısmını tekrar incelet.

## Rol kapsamları

- `worker`: Atanan dosyalarda odaklı kodlama ve üretim yapar; yalnız görev için gerekli komutları ve hedefli kontrolleri çalıştırır.
- `reviewer`: Mimari tutarlılığı, mantık hatalarını ve kaliteyi denetler. Bulguları dosya/satır, etkisi ve en küçük güvenli düzeltme önerisiyle raporlar.
