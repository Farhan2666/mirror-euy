# Mirror Euy

Aplikasi Windows untuk menampilkan layar Android dan iPhone/iPad, mendengarkan audio, mengambil screenshot, dan merekam tampilan ke file.

## Android

1. Pasang dan buka aplikasi Android Mirror Euy, lalu pilih **Mulai Mirroring** dan izinkan perekaman layar.
2. Di PC, pilih **Android**.
3. Gunakan WiFi/LAN yang sama dan pilih perangkat atau masukkan IP yang tampil di HP. Untuk USB, aktifkan USB Debugging dan pilih perangkat USB yang sudah diizinkan.

Koneksi USB membutuhkan ADB di PATH atau di `%USERPROFILE%\platform-tools\adb.exe`. Kontrol klik, geser, dan keyboard memakai ADB dan hanya diarahkan ke identitas perangkat Android yang dipilih. Koneksi WiFi tanpa identitas ADB tidak mengaktifkan kontrol perangkat lain.

### Perbaikan latency 1.2.1

Versi 1.2.0 memperkenalkan aturan antrean yang terlalu agresif: satu keyframe besar dapat membuat delta berikutnya dibuang, kemudian pengirim menunggu keyframe lagi meskipun antrean sudah kosong. Regresi ini direproduksi pada koneksi TCP dengan penerima yang berhenti membaca sebentar.

- Frame lanjutan sekarang tetap dikirim selama muat dalam batas antrean 2 MiB. Ambang lunak dipakai untuk mendeteksi tekanan yang bertahan, bukan langsung memutus rangkaian video pada lonjakan singkat.
- Bitrate baru diturunkan setelah tekanan antrean bertahan setidaknya satu detik. Burst keyframe singkat juga tidak otomatis membuang audio dan heartbeat.
- PC memakai kembali canvas sumber Android sebagai gambar terakhir, menghilangkan satu salinan gambar penuh setiap frame. Sumber iPhone/JPEG tetap disalin sebelum ditutup.
- PC tidak lagi meminta reset gambar tambahan saat metadata/decoder baru siap. Pemulihan tetap diminta bila antrean startup benar-benar meluap atau gambar pertama belum muncul setelah tiga detik.

Perbaikan ini mengatasi kasus yang direproduksi, tetapi belum merupakan pengukuran latency dari layar HP ke layar PC pada perangkat fisik.

### Fitur Android

- **Game** menggunakan target bitrate lebih rendah, keyframe lebih sering, dan ambang deteksi tekanan antrean lebih kecil daripada preset **Layar HP**. Resolusi dan FPS tetap dapat dipilih sebelum memulai sesi.
- Bitrate menurun saat antrean terus tertekan dan pulih bertahap saat lancar, apabila encoder HP mendukung perubahan bitrate saat berjalan. Jika batas antrean benar-benar tercapai dan video harus dilewati, pengiriman berikutnya menunggu keyframe lengkap agar gambar dapat pulih.
- Izin audio diselesaikan sebelum dialog berbagi layar. Penolakan izin audio atau notifikasi tidak membatalkan mirroring video. Status server, video, audio, dan jumlah PC ditampilkan terpisah.
- PC menampilkan target bitrate, FPS pengirim, serta jumlah frame/paket yang dilewati. FPS pada header PC menghitung gambar yang benar-benar ditampilkan. Status audio aktif berarti tangkapan telah dimulai; aplikasi sumber tetap dapat membatasi suara.
- Koneksi yang terputus mencoba tersambung kembali hingga tiga kali dengan jeda 1, 2, dan 4 detik. USB memperbarui forwarding untuk perangkat yang dipilih. Berhenti dari HP atau kegagalan capture meminta pengguna memulai sesi kembali.
- Pemindaian WiFi memeriksa metadata pengirim Mirror Euy. Kegagalan pemindaian USB tidak menghapus hasil WiFi, dan sebaliknya. Pemeriksaan metadata ini bukan autentikasi atau pairing Android.

Pasang APK dan PC **1.2.1** bersama untuk memperoleh perbaikan pengiriman dan penggambaran video terbaru. Format video/audio sebelumnya tetap didukung; pengirim lama tidak dianggap putus hanya karena layarnya sedang diam. Rincian implementasi dan skenario pengujian tersedia di [streaming Android](docs/android-streaming.md).

## iPhone / iPad — AirPlay

Gunakan installer Windows x64 yang dibangun dengan dukungan iPhone. Penerima AirPlay dan komponen media ikut disertakan; tidak perlu memasang aplikasi tambahan di iPhone atau Apple Bonjour.

1. Hubungkan iPhone/iPad dan PC ke jaringan lokal yang sama.
2. Di Mirror Euy PC, pilih **iPhone · AirPlay**, lalu tekan **Aktifkan AirPlay**.
3. Buka **Control Center → Screen Mirroring / Pencerminan Layar** di iPhone.
4. Pilih nama **Mirror Euy** yang ditampilkan aplikasi PC dan masukkan kode koneksinya jika diminta.
5. Layar iPhone tampil di halaman mirroring Mirror Euy. Untuk berhenti, putuskan koneksi di PC atau pilih **Stop Mirroring** di iPhone.

Jika Windows meminta izin jaringan untuk penerima, izinkan pada jaringan privat yang digunakan. Jaringan tamu, isolasi antarperangkat, atau pemblokiran multicast dapat mencegah penemuan perangkat. PC boleh memakai Ethernet selama dapat berkomunikasi dengan iPhone pada jaringan lokal yang sama.

Dukungan iPhone ini mencakup tampilan layar dan audio melalui AirPlay/WiFi. Kontrol sentuh/keyboard PC dan USB ADB berlaku untuk Android. Konten yang dilindungi aplikasi/DRM tidak dijamin dapat ditampilkan. Kompatibilitas dan latensi harus diuji dengan iPhone, versi iOS, serta jaringan yang digunakan; build berhasil bukan bukti pengujian perangkat fisik.

Penerima memakai executable UxPlay terpisah yang dipatok ke commit tertentu. Source, lisensi, dan instruksi build komponennya disertakan dalam paket; lihat [komponen AirPlay](resources/airplay/README.md).

## Fitur halaman mirroring

- Video dan audio, dengan tombol mute serta izin pemutaran audio dari klik pengguna.
- Screenshot PNG dan perekaman tampilan beserta audio.
- Fullscreen (**F11**) dan tampilan bersih untuk Window Capture di OBS/TikTok Studio (**F10**).
- Kontrol perangkat Android melalui ADB yang dipilih.
- Mode demo untuk mencoba tampilan tanpa perangkat.

Mode OBS/TikTok menyediakan tampilan untuk Window Capture. Penggantian scene OBS otomatis, overlay chat layanan streaming, kolaborasi multi-pengguna, dan perpindahan USB/WiFi otomatis belum diimplementasikan pada alur aplikasi aktif. Nilai FPS menunjukkan jumlah frame yang ditampilkan, bukan pengukuran latensi ujung ke ujung.

## Development

```bash
npm ci
npm run dev
```

Frontend memakai React/TypeScript/Vite; aplikasi PC memakai Electron. Aplikasi pengirim Android berada di `android/`.

```bash
npm test
npm run build
```

Pada checkout developer, penerima iPhone hanya tersedia setelah runtime native dibuat. Dukungan tidak disimulasikan apabila komponen itu belum ada.

## Build Windows dengan dukungan iPhone

GitHub Actions **Build Mirror Euy Windows EXE** membangun runtime AirPlay melalui MSYS2 UCRT64, menguji RTP/media serta runtime native, lalu membuat installer dan aplikasi portable. Workflow berjalan pada PR dan branch `codex/**`, `feat/**`, `feature/**`, `main`, serta `master`.

Untuk build manual, ikuti [instruksi komponen AirPlay](resources/airplay/README.md), lalu:

```bash
npm run dist
```

Hasil berada di `release/`. Runtime native beserta source/lisensinya diletakkan di `resources/airplay/win32-x64/` saat build, dan tidak disimpan sebagai binary dalam Git.

Workflow Android menjalankan unit test lalu menghasilkan APK debug untuk pengujian. Versi Android dan PC pada pembaruan ini adalah **1.2.1**. Unduh artifact sesuai kebutuhan:

| Artifact Actions | Isi |
| --- | --- |
| `mirror-euy-android-apk` | APK debug pengirim Android |
| `mirror-euy-windows-installer` | Installer Windows x64 |
| `mirror-euy-windows-portable` | Aplikasi PC portable Windows x64 |
| `mirror-euy-airplay-sources` | Source komponen AirPlay beserta manifest |

Installer dan portable dipisahkan agar tidak perlu mengunduh keduanya sekaligus. Source/lisensi AirPlay tetap disertakan dalam masing-masing paket PC.

## Pengujian

Tes otomatis mencakup parser RTP, penggabungan H.264, pemulihan setelah kehilangan paket, konversi audio L16, relay UDP/WebSocket lokal, pairing endpoint, start/stop penerima, dan pembatasan kontrol ADB ke perangkat yang dipilih. Windows CI juga menjalankan decoder H.264 Electron dengan sampel Baseline/Main/High serta memeriksa runtime native yang sudah dipaketkan.

Untuk Android, tes JVM memeriksa preset, kebijakan antrean, bitrate adaptif, parameter H.264, serta transport Java-WebSocket lokal. Regresi tambahan memastikan keyframe besar dan delta berikutnya tetap utuh setelah pembaca berhenti sebentar. Tes PC memeriksa kepemilikan cache gambar, penemuan perangkat, timeout gambar pertama, heartbeat, batas percobaan ulang, pembatalan koneksi, dan kegagalan pemindaian secara terpisah. Tes otomatis belum menggantikan pengujian MediaProjection, encoder, izin, rotasi, dan audio pada HP fisik.

Lihat [rancangan dan verifikasi iPhone](docs/iphone-airplay.md) untuk batas pengujian dan skenario uji perangkat.
