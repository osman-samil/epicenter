# Divit

Divit konuşmanızı yazıya çevirip imlecin olduğu yere yapıştıran Türkçe bir masaüstü uygulaması. İndirme, kurulum ve kullanım [ana sayfada](../../.github/README.md) anlatılıyor. Burası kodla ilgilenenler için.

## Whispering'den farkı

Divit, Braden Wong'un [Whispering](https://github.com/EpicenterHQ/epicenter/tree/main/apps/whispering) uygulamasının bir çeşidi. Kodun yapısını, servis ekleme yolunu ve tasarım kararlarını [özgün README](https://github.com/EpicenterHQ/epicenter/blob/main/apps/whispering/README.md) anlatıyor. Divit'te başka olanlar:

- Windows'ta mikrofonla birlikte bilgisayarın sesi de kaydedilir (`src-tauri/src/recorder`).
- Sessizlikler gönderilmeden önce kırpılır. Bunun için gereken FFmpeg kurulum paketinin içindedir.
- Uzun olup az konuşulan kayıtlar gönderilmeden önce ekranın sağ altındaki küçük bir kartla sorulur.
- Arayüz Türkçedir, varsayılan servis ElevenLabs'tir. Deepgram, Mistral ve Speaches kaldırılmıştır.
- Ayrı bir uygulama olarak kurulur ve güncellemelerini bu deponun yayınlarından alır.

## Kendiniz derlemek

[Bun](https://bun.sh), Rust 1.95 ve [Tauri'nin istedikleri](https://v2.tauri.app/start/prerequisites/) kurulu olmalı. Rust'ın daha yeni sürümlerinde ses modelini çalıştıran kitaplık derlenmiyor. Windows'ta PowerShell ile:

```powershell
bun install
cd apps/whispering
./scripts/fetch-ffmpeg.ps1
bun tauri build --no-sign
```

Yayınlar `fork-v7.12.0` gibi bir etiketle, `.github/workflows/release-fork-windows.yml` tarafından hazırlanır.

## Lisans ve teşekkür

Uygulama [MIT lisansıyla](LICENSE) dağıtılıyor, özgün kodun telif hakkı Braden Wong'a ait. Windows kurulum paketindeki FFmpeg ayrı bir programdır ve LGPL 2.1 ya da sonrasıyla lisanslıdır. Onun ve içindeki kitaplıkların lisansları [LICENSES.txt](src-tauri/resources/ffmpeg/LICENSES.txt) dosyasında.

Bilgisayarda çalışan modeller CJ Pais'in [transcribe-rs](https://github.com/cjpais/transcribe-rs) ve Georgi Gerganov'un [whisper.cpp](https://github.com/ggerganov/whisper.cpp) projelerine dayanıyor.
