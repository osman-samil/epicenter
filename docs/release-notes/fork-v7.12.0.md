Whispering System Audio, [Whispering](https://github.com/EpicenterHQ/epicenter) uygulamasının 64 bit Windows için hazırlanmış bir çeşidi. Kısayola basıp konuşuyorsunuz, bir daha basınca konuşmanız yazıya çevrilip imlecin olduğu yere yapıştırılıyor. Farkı şu: mikrofonunuzla birlikte bilgisayarınızın sesini de kaydediyor. Çevrimiçi bir toplantıda karşı tarafın söyledikleri de yazıya dökülüyor.

## Kurulum

Bu sayfanın altındaki Assets bölümünden adı `-setup.exe` ile biten dosyayı indirip çalıştırın. Windows mavi bir uyarı penceresi açarsa önce "Ek bilgi"ye, sonra "Yine de çalıştır"a basın. Bu uyarı, kurulum dosyasında ücretli bir Windows yayıncı sertifikası olmadığı için çıkıyor. Yalnızca bu sayfadan indirdiğiniz dosyada devam edin; başka bir yerden gelen dosyada uyarıyı geçmeyin.

FFmpeg paketin içinde geliyor, ayrıca kurmanız gerekmiyor. Bilgisayarınızda Whispering zaten kuruluysa ikisi yan yana durur, ayarları ve kayıtları karışmaz. İkisi aynı anda açıkken aynı kısayolu kullanamaz.

## İlk açılış

Uygulama sizden bir ElevenLabs API anahtarı ister. Anahtarı kendi ElevenLabs hesabınızdan alırsınız, ücret de o hesaptan düşer. Kayıtlarınız yazıya çevrilmek üzere ElevenLabs'e gönderilir. Ayarlardan başka bir servis veya kendi bilgisayarınızda çalışan bir model de seçebilirsiniz.

Kayıt kısayolu `Ctrl + Shift + ;`. Türkçe Q klavyede bu, `Ctrl + Shift + Ş` demek. Settings → Shortcuts → Global Shortcuts sayfasından değiştirebilirsiniz.

Mikrofon ve bilgisayar sesi siz bir şey seçmeden birlikte kaydedilir. Yalnızca mikrofonu istiyorsanız ana ekrandaki küçük mikrofon simgesine basıp listeden seçin. Bir toplantıyı kaydedecekseniz karşı tarafa da haber verin.

## Güncellemeler

Yeni bir sürüm çıkınca uygulama açılışta haber verir. Siz onaylamadan kurmaz, kayıt veya yazıya çevirme sürerken de kurulumu bekletir.
