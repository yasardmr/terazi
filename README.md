# Terazi Tanıma

CAS CL5200 terazinin tepsisindeki ürünü tabletin ya da telefonun kamerasıyla tanır, en çok benzeyen ürünleri ekranda gösterir. Müşteri doğru ürüne dokununca PLU numarası Bluetooth ile Arduino UNO R4 WiFi'a gider; R4 de numarayı teraziye PS/2 klavyesi gibi yazar ve etiket çıkar.

Tanıma tamamen cihazın içinde yapılır. Fotoğraflar ve öğretilen ürünler hiçbir yere gönderilmez. İnternet yalnızca ilk açılışta modeli indirmek için gerekir.

## Açmak

1. Android tablette ya da telefonda **Chrome** ile uygulamanın adresini açın.
2. Kamera iznini verin.
3. Chrome menüsünden **Ana ekrana ekle** (ya da **Uygulamayı yükle**) seçin. Böylece uygulama internetsiz de açılır ve veriler silinmez.

İlk açılışta seçili model indirilir (DINOv2 Base için yaklaşık 90–175 MB). Bunu Wi-Fi'de yapın.

## İlk ayarlar

1. **Yönetim → Ürünler:** Ürünleri adı ve terazideki PLU numarasıyla ekleyin. Çok ürün varsa **Toplu ekle**'ye her satıra bir ürün yazın: `12 Domates`.
2. **Ürüne dokunun ve fotoğraf çekin:** Ürünü tepsiye koyup 15–20 fotoğraf çekin. Farklı açılardan, az ve çok miktarda, poşetli ve poşetsiz. **Basılı tut: seri çek** düğmesini basılı tutup ürünü çevirebilirsiniz.
3. **Yönetim → Ayarlar:** Sarı çerçeveyi tepsiye oturtun. Tepsi boşken **Boş tepsiyi kaydet**'e basın.
4. **Üstteki R4 düğmesi:** Teraziye bağlanın.
5. **Yönetim → Terazi (R4) → Tuş testi:** Terazide PLU numarasından sonra ürünü hangi tuşun çağırdığını bulun ve **PLU'dan sonra basılacak tuşlar** kutusuna yazın (ör. `KRIGHT`). Terazinin 586 numaralı ayarını açtıysanız `W1200` yazın.
6. **Yönetim → Ayarlar → PIN belirle:** Müşteriler yönetime giremesin.

## Model karşılaştırma

**Yönetim → Model → Modelleri karşılaştır** seçilen modelleri sizin çektiğiniz fotoğraflarla sınar. Her fotoğraf diğerleriyle karşılaştırılır; tabloda modelin ilk tahmininin ve ilk 3 tahmininin kaç kez doğru çıktığı ve fotoğraf başına süre görünür. En iyi sonucu veren modeli **Kullan** ile seçebilirsiniz.

| Model | Kaynak | Not |
| --- | --- | --- |
| DINOv2 Base (varsayılan) | `Xenova/dinov2-base` | Apache 2.0 |
| MobileNet-V3 Large | Google MediaPipe Image Embedder | En küçük ve en hızlı |
| DINOv3 Base | `onnx-community/dinov3-vitb16-pretrain-lvd1689m-ONNX` | Meta'nın DINOv3 lisansı: ticari kullanıma izin verir, şartlarını okuyun |
| SigLIP 2 Base | `onnx-community/siglip2-base-patch16-256-ONNX` | Google |
| DINOv2 Large | `Xenova/dinov2-large` | Çok büyük ve yavaş, isteğe bağlı |

## Poşetli (buğulu) ürünler

Poşet görüntüyü gri bir örtüyle kaplar. Önlem olarak:

1. Ürünleri öğretirken gerçek poşetle, gerçek ışıkta çekin; ıslak/buğulu ve buruşuk poşet hallerini de ekleyin.
2. Tepsinin üstüne sabit, yaygın (gölgesiz) ışık koyun.
3. Yönetim > Model > "Buğu düzeltme"yi açın: kontrastı ve rengi geri getirir (öğretme ve tanıma görüntüsüne aynı işlem uygulanır).
4. Karşılaştırma, her modeli düzeltmeli ve düzeltmesiz sınar; kendi poşetli ürünlerinizde hangisi iyiyse onu seçin.

## Yedek

**Yönetim → Yedek → Yedeği indir** ürünleri ve fotoğrafları tek bir dosyaya kaydeder. Telefon değişirse ya da tarayıcı verileri silinirse **Yedekten geri yükle** ile her şey geri gelir.

## R4 programı

`r4/terazi_r4/terazi_r4.ino` dosyası Arduino UNO R4 WiFi içindir.

1. Bilgisayara Arduino IDE'yi kurun.
2. **Araçlar → Kart → Kart Yöneticisi**'nden **Arduino UNO R4 Boards** paketini kurun.
3. **Araçlar → Kütüphaneleri Yönet**'ten **ArduinoBLE** kütüphanesini kurun.
4. `terazi_r4.ino` dosyasını açın, kartı **Arduino UNO R4 WiFi** olarak seçin ve **Yükle**'ye basın.

Bağlantı: PS/2 tel 1 (Veri) → D2, tel 5 (Saat) → D3, tel 3 (Toprak) → GND. Tel 4 (+5 V) boş kalır; kart gücünü USB-C'den alır.

### Komutlar

Uygulama R4'e Bluetooth üzerinden satır satır komut gönderir (Nordic UART servisi, cihaz adı `Terazi-R4`):

- `D0012` klavyenin üst sırasındaki rakamlarla 0012 yazar
- `N0012` sağdaki tuş takımının rakamlarıyla yazar
- `KRIGHT` adı verilen tuşa basar: RIGHT, LEFT, UP, DOWN, ENTER, KPENTER, ESC, BKSP, TAB, SPACE, NUMLOCK, HOME, END, PGUP, PGDN, INSERT, DELETE, F1–F12, KPPLUS, KPMINUS, KPSTAR, KPSLASH, KPDOT ya da tek harf A–Z
- `W500` 500 ms bekler

Örnek: `D0012 KRIGHT`. R4 `OK` ya da `ERR …` ile yanıt verir.
