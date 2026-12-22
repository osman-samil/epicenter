<p align="center">
  <img width="120" src="divit.svg" alt="">
</p>
<h1 align="center">Divit</h1>
<p align="center">Kısayola basın, konuşun, yazıya dökülsün.</p>
<p align="center">
  <a href="https://github.com/osman-samil/epicenter/releases/latest"><b>Windows için indir</b></a>
</p>

Divit konuşmanızı yazıya çevirip imlecin olduğu yere yapıştıran Türkçe bir masaüstü uygulaması. Windows'ta mikrofonunuzla birlikte bilgisayarınızın sesini de kaydeder, böylece çevrimiçi bir toplantıda karşı tarafın söyledikleri de yazıya geçer.

![Divit'in ana ekranı](divit-ekran.png)

## Hangi sistemlerde çalışıyor?

| Sistem | Durum |
|---|---|
| Windows (64 bit) | [İndirilebilir](https://github.com/osman-samil/epicenter/releases/latest) |
| macOS | [Deneme sürümü](https://github.com/osman-samil/epicenter/releases/tag/mac-deneme-1), yalnız mikrofonu kaydeder |
| Linux | Hazırlanıyor, henüz indirilemiyor |

## Windows'ta kurulum

1. [İndirme sayfasını](https://github.com/osman-samil/epicenter/releases/latest) açın, en alttaki Assets bölümünden adı `-setup.exe` ile biten dosyayı indirin ve çalıştırın.
2. Windows mavi bir uyarı gösterirse "Ek bilgi"ye, sonra "Yine de çalıştır"a basın. Uyarı, kurulum dosyasında ücretli bir yayıncı sertifikası olmadığı için çıkıyor. Yalnızca bu sayfadan indirdiğiniz dosyada devam edin.
3. Divit açılınca "Anahtarı gir"e basıp ElevenLabs anahtarınızı yapıştırın.

Yeni bir sürüm çıkınca Divit açılışta haber verir, siz onaylamadan kurmaz.

## ElevenLabs anahtarı

Divit yazıya çevirme işini ElevenLabs'e yaptırır, bunun için kendi hesabınızdan bir API anahtarı gerekir.

1. [elevenlabs.io](https://elevenlabs.io) adresinde hesap açın.
2. [API anahtarları sayfasında](https://elevenlabs.io/app/settings/api-keys) bir anahtar oluşturup kopyalayın. Yetkilerini kısıtlarsanız Speech to Text yetkisini açık bırakın.

Ücret kendi hesabınızdan düşer. Aralık 2026'da ücretsiz hesapta 4,5 saatlik kayıt hakkı vardı, sonrasında bir saatlik kayıt 0,20 dolardı. Güncel fiyatlar [ElevenLabs'in sayfasında](https://elevenlabs.io/pricing/api). Anahtarınızı kimseyle paylaşmayın.

## Kullanım

- **Kayıt:** `Ctrl + Shift + ;` ile başlar, aynı kısayolla biter. Türkçe Q klavyede bu `Ctrl + Shift + Ş` demek. Ayarlar → Kısayollar'dan değiştirebilirsiniz.
- **Dil:** Türkçe olarak gelir. Ayarlar → Yazıya çevirme sayfasından değiştirebilirsiniz.
- **Dönüşümler:** Yazıya çevrilen metni bir yapay zekâ modeline düzelttirebilir, özetletebilir ya da çevirtebilirsiniz.
- **Yalnız mikrofon:** Ana ekrandaki küçük mikrofon simgesine basıp adı "+ sistem sesi" ile bitmeyen mikrofonu seçin.
- **Kapatmak:** Pencereyi kapatınca Divit saatin yanındaki simgesinde beklemeyi sürdürür. Simgeye sağ tıklayıp "Divit'ten çık"ı seçin.

## Kayıtlarınız nereye gidiyor?

Kayıtlar ve metinler bilgisayarınızda durur. Ses, yazıya çevrilmek üzere seçtiğiniz servise, siz değiştirmedikçe ElevenLabs'e gönderilir. Dönüşüm kullanırsanız metin de seçtiğiniz yapay zekâ servisine gider. Bir toplantıyı kaydedecekseniz karşı tarafa haber verin.

Windows'ta internetsiz çalışan tek model Parakeet, o da Türkçeyi desteklemiyor.

## Kaynak kod ve teşekkür

Divit, Braden Wong'un geliştirdiği [Whispering](https://github.com/EpicenterHQ/epicenter/tree/main/apps/whispering) uygulamasının bir çeşidi. Temeli ona ve katkıda bulunanlara ait, teşekkürler. Divit, Whispering ekibinin resmî bir ürünü değildir; Divit'le ilgili sorunları onlara iletmeyin.

Divit'in kodu bu deponun [`build/share`](https://github.com/osman-samil/epicenter/tree/build/share/apps/whispering) dalında. Öteki dosyalar özgün Epicenter projesinden geliyor. Uygulama [MIT lisansıyla](https://github.com/osman-samil/epicenter/blob/build/share/apps/whispering/LICENSE) dağıtılıyor. İçindeki FFmpeg LGPL lisanslı, kaynakları [burada](https://github.com/osman-samil/epicenter/releases/tag/ffmpeg-8.1.4-1).
