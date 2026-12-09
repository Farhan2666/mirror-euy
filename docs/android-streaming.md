# Streaming Android 1.2.1

Pembaruan ini mempertahankan mirroring Android melalui WiFi/USB dan penerima iPhone AirPlay di aplikasi PC yang sama. Fokusnya adalah membatasi penumpukan media, membuat preset memengaruhi encoder, dan memberikan status koneksi yang dapat ditindaklanjuti.

## Regresi yang diperbaiki pada 1.2.1

Pada 1.2.0, sebuah IDR besar diizinkan masuk saat antrean kosong, tetapi delta sesudahnya dapat ditolak ketika kapasitas buffer IDR masih melewati ambang lunak. Penolakan itu mengaktifkan kembali `waitingForKeyframe`, sehingga delta tetap ditahan setelah antrean kosong sampai ada IDR berikutnya. Menghitung kapasitas buffer memperparah kasus ini karena sebagian byte dari buffer tersebut mungkin sudah terkirim. Jeda baca singkat pada TCP cukup untuk mereproduksi putusnya rangkaian frame; versi sebelumnya yang langsung mengirim tidak membuang delta pada kondisi pembanding tersebut.

1.2.1 memisahkan batas memori dari sinyal adaptasi. Burst singkat tidak lagi memutus rangkaian video; sinyal tekanan harus bertahan sebelum menurunkan bitrate. Test regresi memakai Java-WebSocket/TCP asli dengan pembaca yang sempat berhenti dan memeriksa kelengkapan serta urutan keyframe, delta, audio, dan status sesudahnya. Pengujian ini tidak mengukur latency layar pada HP pengguna.

## Preset dan adaptasi

Target awal pada 60 FPS:

| Sisi pendek video | Game | Layar HP / balanced |
| --- | --- | --- |
| 480 | 3 Mbps | 5 Mbps |
| 720 | 5 Mbps | 8 Mbps |
| 1080 | 8 Mbps | 12 Mbps |

Target diskalakan untuk FPS yang lebih rendah. Game meminta keyframe setiap satu detik; balanced setiap dua detik. Ini adalah target encoder, bukan jaminan FPS, bitrate aktual, atau latensi perangkat.

Setelah tekanan antrean bertahan setidaknya satu detik, target bitrate dapat turun 20% dengan jarak perubahan minimal satu detik. Batas bawah adalah seperempat target preset, paling sedikit 500 kbps. Setelah lima detik sehat, target naik 10% dengan jarak minimal tiga detik sampai batas preset. Tidak ada pemulihan bitrate tanpa viewer. Jika perangkat menolak perubahan bitrate saat capture berjalan, target terakhir dipertahankan dan penyesuaian dinonaktifkan untuk sesi tersebut.

Seluruh operasi codec, termasuk dequeue output, rotasi, permintaan keyframe, perubahan bitrate, dan penghentian, dijalankan pada satu HandlerThread. Encoder pengganti tetap diminta menghasilkan H.264 Baseline; SPS diperiksa sebelum media diteruskan supaya decoder Android yang ada tidak menerima profil yang tidak didukung.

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

Untuk Android, canvas WebGL sumber sudah mempertahankan gambar terakhir. Cache PC sekarang meminjam canvas itu dan tidak membuat salinan 2D tambahan setiap frame. Penggambaran ke canvas tampilan tetap dilakukan, sehingga ini menghapus satu salinan penuh per frame, bukan mengklaim seluruh jalur menjadi tanpa salinan. Frame iPhone dan JPEG mempunyai masa hidup terbatas, sehingga tetap disalin sebelum `close()`.

## Pengujian

```bash
npm test
npm run build
cd android
gradle testDebugUnitTest assembleDebug --no-daemon
```

Node menguji controller dengan clock yang dikendalikan serta discovery melalui server WebSocket lokal. JVM menguji keputusan antrean dan bitrate, susunan H.264, serta transport Java-WebSocket asli. Android CI mengompilasi seluruh aplikasi dan membuat APK debug. Windows CI memeriksa codec Electron dan runtime AirPlay yang sudah dipaketkan sebelum menyediakan EXE.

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
