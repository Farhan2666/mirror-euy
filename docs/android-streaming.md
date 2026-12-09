# Streaming Android 1.2.2

Pembaruan ini memulihkan jalur capture Android dan target kualitas dari versi sebelum 1.2, sambil mempertahankan koneksi USB/WiFi, status koneksi, batas antrean, serta penerima iPhone AirPlay di aplikasi PC. Tujuannya menghapus perubahan yang mengganggu streaming game; hasil FPS dan latensi pada perangkat tetap harus dibandingkan dengan versi lama pada pengaturan yang sama.

## Regresi yang diperbaiki pada 1.2.1

Pada 1.2.0, sebuah IDR besar diizinkan masuk saat antrean kosong, tetapi delta sesudahnya dapat ditolak ketika kapasitas buffer IDR masih melewati ambang lunak. Penolakan itu mengaktifkan kembali `waitingForKeyframe`, sehingga delta tetap ditahan setelah antrean kosong sampai ada IDR berikutnya. Menghitung kapasitas buffer memperparah kasus ini karena sebagian byte dari buffer tersebut mungkin sudah terkirim. Jeda baca singkat pada TCP cukup untuk mereproduksi putusnya rangkaian frame; versi sebelumnya yang langsung mengirim tidak membuang delta pada kondisi pembanding tersebut.

1.2.1 memisahkan batas memori dari sinyal adaptasi. Burst singkat tidak lagi memutus rangkaian video; sinyal tekanan harus bertahan sebelum menurunkan bitrate. Test regresi memakai Java-WebSocket/TCP asli dengan pembaca yang sempat berhenti dan memeriksa kelengkapan serta urutan keyframe, delta, audio, dan status sesudahnya. Pengujian ini tidak mengukur latency layar pada HP pengguna.

## Pemulihan jalur encoder pada 1.2.2

Versi 1.2 mengubah pemilihan encoder, menghilangkan hint level Baseline, dan memindahkan drain video ke polling Handler setiap 4 ms. Pada 1.2.2, `MediaCodec.createEncoderByType` kembali dicoba lebih dahulu, dengan level Baseline tertinggi yang diumumkan encoder seperti versi lama. Jika level ditolak, encoder dicoba lagi tanpa hint level; profil Baseline tetap dipertahankan. Encoder alternatif hanya dicoba jika encoder pilihan sistem gagal.

Output diambil terus-menerus oleh thread `MirrorEuyH264` dengan `dequeueOutputBuffer(..., 10_000)`, seperti jalur lama. Tidak ada lagi jeda polling 4 ms atau penantian di belakang pekerjaan status pada Handler. Buffer output dikembalikan ke codec sebelum parsing dan pengiriman. Fair lock memisahkan akses codec dari operasi stop, resize, dan permintaan keyframe. Penghentian menonaktifkan drain sebelum mengambil lock dan melakukan join setelah lock dilepas. Pembaruan status dari drain memeriksa identitas codec dan sesi agar hasil sesi lama tidak mengubah sesi baru.

Pemilihan 60 FPS tetap diteruskan sebagai target 60 ke encoder; kode tidak menurunkannya menjadi 30. Angka FPS di HP mengukur frame lengkap yang dikeluarkan encoder pada interval waktu nyata. Target 60 bukan jaminan frame sumber atau kemampuan encoder, dan angka ini belum merupakan pengukuran waktu HP-ke-monitor. Pemulihan konfigurasi lama menghilangkan perubahan konfigurasi sebagai penyebab tambahan; belum membuktikan masalah perangkat pengguna selesai.

## Kualitas video

Target tetap dari versi lama, sama untuk Game dan Layar HP pada pilihan 30 maupun 60 FPS:

| Sisi pendek video | Game | Layar HP / balanced |
| --- | --- | --- |
| 480 | 5 Mbps | 5 Mbps |
| 720 | 8 Mbps | 8 Mbps |
| 1080 | 12 Mbps | 12 Mbps |

Kedua preset kembali meminta keyframe setiap satu detik. VBR tetap dipakai jika encoder mendukungnya, sehingga bitrate keluaran tidak harus sama persis dengan target. Resolusi dan FPS pilihan pengguna tidak diturunkan otomatis.

Pengurangan target bitrate otomatis dinonaktifkan pada rilis pemulihan ini. Status mengirim `adaptiveBitrateEnabled: false`, dan `minBitrateBps`/`maxBitrateBps` sama dengan target aktif. Keputusan transport untuk viewer yang benar-benar macet tetap berjalan; batas antrean tidak bergantung pada adaptasi kualitas. Kode kebijakan adaptasi masih diuji terpisah tetapi tidak dijalankan oleh sesi capture saat ini.

Audio tetap PCM16LE, 48 kHz, stereo dengan ukuran pembacaan 4096 byte; format dan target kualitas audio tidak diubah.

## Antrean dan pemulihan gambar

Setiap viewer mempunyai satu lock pengiriman untuk video, audio, dan metadata. Java-WebSocket 1.5.7 tidak menyediakan `bufferedAmount`; implementasi membaca kapasitas buffer pada `WebSocketImpl.outQueue` tanpa mengubah atau mengosongkannya. Menghapus buffer yang sedang dikirim akan merusak framing WebSocket.

- Ambang lunak: 128 KiB untuk Game, 256 KiB untuk balanced. Melampauinya sebentar tidak langsung membuang delta atau meminta keyframe baru.
- Video, audio, dan metadata berbagi batas antrean 2 MiB termasuk framing. Pesan yang masih muat dapat melanjutkan rangkaian media selama burst keyframe.
- Writer dapat memegang satu frame tambahan di luar antrean yang diamati; buffer sistem operasi juga terpisah. Angka 2 MiB bukan batas total RAM aplikasi, batas total byte di jaringan, atau jaminan latency tertentu.
- Metadata tetap dibatasi 4 KiB per pesan. Batas laju perintah dari viewer tetap berlaku.
- Jika video benar-benar dilewati karena batas keras, delta ditahan sampai antrean pulih ke 16/32 KiB dan IDR lengkap tersedia. IDR menyertakan SPS/PPS; permintaan keyframe dibatasi satu kali per detik.
- Kemacetan berkelanjutan selama lima detik memutus viewer agar antrean lama tidak terus menumpuk. Maksimal empat koneksi viewer diterima per sesi.

Penghentian normal mengirim status akhir lalu close 1000; kegagalan capture menggunakan close 1011. Penutupan menunggu maksimal 300 ms sebelum server dihentikan. Koneksi yang benar-benar macet ditutup langsung, sehingga pesan akhir tidak dijamin sampai pada jaringan yang gagal.

## Protokol dan kompatibilitas

Pesan biner tetap memakai prefix `0x03` untuk H.264 Annex-B dan `0x02` untuk PCM16LE, 48 kHz, stereo. PC tetap menerima format pengirim lama.

Pesan `info` mempertahankan `codec`, `width`, `height`, dan `device`, dengan tambahan `app: "mirror-euy"`, `platform: "android"`, `protocolVersion: 2`, format audio, preset, target FPS, dan target bitrate. Pesan `status` dikirim sekitar sekali per detik serta ketika keadaan berubah. Isinya memisahkan server, video, audio, jumlah viewer, FPS, target bitrate, jumlah media yang dilewati, dan waktu sejak frame encoder terakhir.

Jumlah media yang dilewati adalah total keputusan pengirim untuk semua viewer selama sesi, termasuk saat menunggu keyframe. Ini bukan pengukuran kehilangan paket WiFi. Audio `active` menyatakan AudioRecord berhasil dimulai; tidak menyatakan setiap aplikasi mengizinkan suaranya direkam.

PC memvalidasi metadata saat penemuan WiFi. Ini membantu membedakan layanan pada port 8888; belum ada autentikasi atau pairing Android pada pembaruan ini.

## Pemulihan PC

PC menunggu koneksi paling lama 10 detik dan gambar pertama paling lama 12 detik setelah socket terbuka. Status `streaming` dari HP belum membuat preview berstatus live; gambar harus berhasil didekode dan ditampilkan.

Pengirim sudah meminta IDR ketika viewer terhubung. PC tidak mengulang permintaan itu hanya karena metadata diterima atau decoder selesai disiapkan: reset tambahan dapat menahan delta dari IDR yang sudah terkirim. Permintaan pemulihan baru dilakukan setelah tiga detik tanpa gambar pertama, atau ketika antrean sementara startup memang meluap.

Untuk pengirim protokol 2, tidak adanya media atau heartbeat selama 12 detik memulai pemulihan koneksi. Pengirim lama tidak dikenai pemeriksaan heartbeat karena layar statis bukan bukti koneksi putus.

Pemulihan dibatasi tiga percobaan dengan jeda 1, 2, dan 4 detik. Membuka socket saja tidak mereset batas tersebut. Stream yang sudah menampilkan gambar selama 10 detik, dengan aktivitas baru untuk protokol 2, mengembalikan jatah percobaan. Setiap koneksi USB menyiapkan ulang forwarding hanya untuk serial perangkat yang dipilih.

Saat koneksi diganti, worker decoder dan audio tertunda dibersihkan. Hasil JPEG asinkron dari koneksi lama tidak boleh membuat koneksi baru dianggap live. Canvas yang digunakan screenshot/recording/fullscreen/OBS tetap sama sepanjang sesi.

Pada 1.2.1, Android masih melewati salinan penuh ke canvas tampilan 2D. Pada 1.2.2, hasil I420 dari TinyH264 kembali langsung diunggah ke canvas WebGL yang ditampilkan, seperti sebelum integrasi iPhone. Tidak ada canvas video perantara atau `drawImage` 2D setiap frame Android. Rotasi seperempat putaran dilakukan GPU; anotasi memakai tekstur terpisah yang diperbarui saat coretan berubah. Canvas tampilan yang sama tetap dipakai screenshot, `captureStream`/recording, fullscreen, dan OBS. Ini menghilangkan salinan tambahan yang diperkenalkan pembaruan, bukan menjanjikan jalur codec tanpa salinan memori sama sekali.

Jalur iPhone tetap menggunakan canvas 2D dan cache frame miliknya sendiri. Frame sementara iPhone/JPEG tetap ditangani sebelum sumbernya ditutup. AudioContext Android kembali diminta pada 48 kHz agar sesuai dengan PCM dari HP.

## Pengujian

```bash
npm test
npm run build
cd android
gradle testDebugUnitTest assembleDebug --no-daemon
```

Node menguji controller dengan clock yang dikendalikan serta discovery melalui server WebSocket lokal. JVM menguji target kualitas asli, keputusan antrean dan kebijakan bitrate yang saat ini tidak aktif, susunan H.264, serta transport Java-WebSocket asli. Android CI mengompilasi seluruh aplikasi dan membuat APK debug. Windows CI memeriksa codec Electron dan runtime AirPlay yang sudah dipaketkan sebelum menyediakan EXE.

Skenario penerimaan pada perangkat fisik yang masih perlu dijalankan:

1. Android 8/9: video berjalan dan audio menjelaskan kebutuhan Android 10. Android 10+: izinkan dan tolak audio pada sesi terpisah.
2. Android 13+: tolak notifikasi, izinkan screen capture, lalu periksa video. Android 14+: ulangi dengan seluruh layar dan satu aplikasi.
3. Uji Game dan Layar HP pada 480/720/1080 serta 30/60 FPS sesuai kemampuan HP; pantau target bitrate dan FPS sebenarnya.
4. Perlambat jaringan dan pulihkan. Periksa antrean/dropped counter, pemulihan gambar dari keyframe, serta audio yang tidak terus tertinggal.
5. Putus WiFi atau kabel sebentar; uji batas tiga percobaan dan tombol Hubungkan Lagi. Dengan dua HP USB, pastikan kontrol tetap diarahkan ke HP yang dipilih.
6. Putar layar berulang, hentikan dari notifikasi/izin Android, lalu mulai sesi baru. Penutupan normal tidak boleh memicu loop sambung ulang.
7. Lakukan sesi panjang sambil screenshot, fullscreen, OBS, dan recording; ukur CPU, panas, penggunaan memori, serta sinkronisasi suara/gambar.
8. Jalankan regresi iPhone AirPlay untuk video, audio, disconnect, dan recording pada build PC yang sama.

Pengujian otomatis belum mengukur latensi ujung ke ujung, suhu, atau kompatibilitas seluruh encoder HP. Perekaman panjang dengan penyimpanan bertahap, sinkronisasi AV berdasarkan timestamp sumber, pairing Android, serta updater/signing rilis merupakan pekerjaan terpisah.
