Divit, [Whispering](https://github.com/EpicenterHQ/epicenter) uygulamasının 64 bit Windows için hazırlanmış Türkçe bir çeşidi. Kısayola basıp konuşuyorsunuz, bir daha basınca konuşmanız yazıya çevrilip imlecin olduğu yere yapıştırılıyor. Mikrofonunuzla birlikte bilgisayarınızın sesini de kaydettiği için çevrimiçi bir toplantıda karşı tarafın söyledikleri de yazıya dökülüyor.

## Kurulum

Bu sayfanın altındaki Assets bölümünden adı `-setup.exe` ile biten dosyayı indirip çalıştırın. Windows mavi bir uyarı penceresi açarsa önce "Ek bilgi"ye, sonra "Yine de çalıştır"a basın. Bu uyarı, kurulum dosyasında ücretli bir Windows yayıncı sertifikası olmadığı için çıkıyor. Yalnızca bu sayfadan indirdiğiniz dosyada devam edin; başka bir yerden gelen dosyada uyarıyı geçmeyin.

Kurulum sırasında Divit'in bilgisayar açılınca başlamasını seçebilirsiniz. FFmpeg paketin içinde geliyor, ayrıca kurmanız gerekmiyor. Bilgisayarınızda Whispering zaten kuruluysa ikisi yan yana durur, ayarları ve kayıtları karışmaz. İkisi aynı anda açıkken aynı kısayolu kullanamaz.

## ElevenLabs anahtarı

Divit yazıya çevirme işini ElevenLabs'e yaptırır. Bunun için kendi hesabınızdan bir API anahtarı almanız gerekir:

1. [elevenlabs.io](https://elevenlabs.io) adresinde bir hesap açın.
2. [API anahtarları sayfasında](https://elevenlabs.io/app/settings/api-keys) yeni bir anahtar oluşturup kopyalayın. Anahtarın yetkilerini kısıtlarsanız Speech to Text yetkisini açık bırakın.
3. Divit'i açın, karşılama mesajındaki "Anahtarı gir" düğmesine basın ve anahtarı yapıştırın.

Ücret kendi ElevenLabs hesabınızdan düşer. Aralık 2026'da ücretsiz hesapta 4,5 saatlik kayıt hakkı vardı, bir saatlik kaydın fiyatı da 0,20 dolardı. Güncel fiyatlar [ElevenLabs'in sayfasında](https://elevenlabs.io/pricing/api). Anahtarınızı kimseyle paylaşmayın.

## Kullanım

Kayıt kısayolu `Ctrl + Shift + ;`. Türkçe Q klavyede bu, `Ctrl + Shift + Ş` demek. Ayarlar → Kısayollar → Genel kısayollar sayfasından değiştirebilirsiniz.

Konuşma dili Türkçe olarak gelir. Başka bir dilde konuşacaksanız Ayarlar → Yazıya çevirme sayfasından değiştirin.

Uzun olup sizin az konuştuğunuz ya da içinde çok az konuşma bulunan kayıtlar kendiliğinden gönderilmez. Ekranın sağ altında küçük bir kart çıkar: ✓ kaydı gönderir, ✗ göndermez.

Pencereyi kapatınca Divit kapanmaz, saatin yanındaki simgesinde beklemeyi sürdürür. Kapatmak için simgeye sağ tıklayıp "Divit'ten çık"ı seçin.

## Kayıtlarınız

Mikrofon ve bilgisayar sesi siz bir şey seçmeden birlikte kaydedilir. Yalnızca mikrofonu istiyorsanız ana ekrandaki küçük mikrofon simgesine basıp adı "+ sistem sesi" ile bitmeyen mikrofonu seçin. Bir toplantıyı kaydedecekseniz karşı tarafa da haber verin.

Kayıtlar bilgisayarınızda durur, yazıya çevrilmek üzere ElevenLabs'e gönderilir. Ayarlardan başka bir servis veya internetsiz, kendi bilgisayarınızda çalışan Parakeet modelini de seçebilirsiniz. Bu model Türkçeyi desteklemez.

## Güncellemeler

Yeni bir sürüm çıkınca uygulama açılışta haber verir. Siz onaylamadan kurmaz, kayıt veya yazıya çevirme sürerken de kurulumu bekletir.
