# Mirror Euy

Aplikasi Windows untuk menampilkan layar Android dan iPhone/iPad, mendengarkan audio, mengambil screenshot, dan merekam tampilan ke file.

## Android

1. Pasang dan buka aplikasi Android Mirror Euy, lalu pilih **Mulai Mirroring** dan izinkan perekaman layar.
2. Di PC, pilih **Android**.
3. Gunakan WiFi/LAN yang sama dan pilih perangkat atau masukkan IP yang tampil di HP. Untuk USB, aktifkan USB Debugging dan pilih perangkat USB yang sudah diizinkan.

Koneksi USB membutuhkan ADB di PATH atau di `%USERPROFILE%\platform-tools\adb.exe`. Kontrol klik, geser, dan keyboard memakai ADB dan hanya diarahkan ke identitas perangkat Android yang dipilih. Koneksi WiFi tanpa identitas ADB tidak mengaktifkan kontrol perangkat lain.

### Pemulihan jalur Android 1.2.2

Pengujian pengguna menunjukkan bahwa perbaikan antrean pada 1.2.1 belum memulihkan kelancaran versi lama. Versi 1.2.2 mengembalikan bagian jalur Android yang berubah sejak `de13423`, sambil mempertahankan dukungan iPhone di aplikasi PC.

- Android kembali digambar langsung ke canvas WebGL yang terlihat, tanpa menyalin setiap frame video ke canvas 2D. Rotasi dilakukan di GPU; tekstur coretan hanya diperbarui saat coretan berubah. Screenshot dan perekaman tetap memakai canvas tampilan yang sama.
- HP kembali mencoba encoder pilihan Android terlebih dahulu, dengan profil Baseline dan level yang didukung seperti versi lama. Pengambilan output encoder kembali menunggu frame pada thread tersendiri, tanpa polling empat milidetik di antrean status/rotasi. Akses codec dan penghentian tetap disinkronkan.
- Target bitrate kembali menjadi **5/8/12 Mbps untuk 480p/720p/1080p**, baik pada 30 maupun 60 FPS. Kedua preset memakai target kualitas tersebut dan interval keyframe satu detik. Penurunan bitrate otomatis dinonaktifkan pada versi pemulihan ini.
- Audio Android tetap PCM16 stereo 48 kHz, dan konteks pemutaran PC kembali meminta sample rate sumber. Dukungan sumber iPhone 44,1 kHz tetap tersedia.
- Perbaikan transport 1.2.1 tetap dipakai: burst keyframe tidak langsung memutus rangkaian delta, batas antrean 2 MiB tetap berlaku, dan reset gambar tidak diminta berulang saat startup normal.

Ini adalah pemulihan jalur dan pengaturan versi lama, bukan hasil pengukuran latency pada HP pengguna. Target 60 FPS tetap diteruskan ke encoder; FPS aktual dihitung dari frame yang benar-benar diproses.

### Fitur Android

- **Game** dan **Layar HP** mempertahankan target bitrate versi lama. Resolusi dan FPS dapat dipilih sebelum memulai sesi; Game memakai ambang deteksi antrean dan ambang pemulihan yang lebih kecil.
- Jika batas antrean benar-benar tercapai dan video harus dilewati, pengiriman berikutnya menunggu keyframe lengkap agar gambar dapat pulih. Koneksi yang tetap macet ditutup tanpa menurunkan target kualitas secara otomatis.
- Izin audio diselesaikan sebelum dialog berbagi layar. Penolakan izin audio atau notifikasi tidak membatalkan mirroring video. Status server, video, audio, dan jumlah PC ditampilkan terpisah.
- PC menampilkan target bitrate, FPS pengirim, serta jumlah frame/paket yang dilewati. FPS pada header PC menghitung gambar yang benar-benar ditampilkan. Status audio aktif berarti tangkapan telah dimulai; aplikasi sumber tetap dapat membatasi suara.
- Koneksi yang terputus mencoba tersambung kembali hingga tiga kali dengan jeda 1, 2, dan 4 detik. USB memperbarui forwarding untuk perangkat yang dipilih. Berhenti dari HP atau kegagalan capture meminta pengguna memulai sesi kembali.
- Pemindaian WiFi memeriksa metadata pengirim Mirror Euy. Kegagalan pemindaian USB tidak menghapus hasil WiFi, dan sebaliknya. Pemeriksaan metadata ini bukan autentikasi atau pairing Android.

Pasang APK dan PC **1.2.2** bersama untuk memperoleh pemulihan jalur encoder dan penggambaran video. Format video/audio sebelumnya tetap didukung; pengirim lama tidak dianggap putus hanya karena layarnya sedang diam. Rincian implementasi dan skenario pengujian tersedia di [streaming Android](docs/android-streaming.md).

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

Workflow Android menjalankan unit test lalu menghasilkan APK debug untuk pengujian. Versi Android dan PC pada pembaruan ini adalah **1.2.2**. Unduh artifact sesuai kebutuhan:

| Artifact Actions | Isi |
| --- | --- |
| `mirror-euy-android-apk` | APK debug pengirim Android |
| `mirror-euy-windows-installer` | Installer Windows x64 |
| `mirror-euy-windows-portable` | Aplikasi PC portable Windows x64 |
| `mirror-euy-airplay-sources` | Source komponen AirPlay beserta manifest |
| `mirror-euy-android-render-check` | Hasil uji WebGL dan perbandingan waktu render pada runner CI |

Installer dan portable dipisahkan agar tidak perlu mengunduh keduanya sekaligus. Source/lisensi AirPlay tetap disertakan dalam masing-masing paket PC.

## Pengujian

Tes otomatis mencakup parser RTP, penggabungan H.264, pemulihan setelah kehilangan paket, konversi audio L16, relay UDP/WebSocket lokal, pairing endpoint, start/stop penerima, dan pembatasan kontrol ADB ke perangkat yang dipilih. Windows CI juga menjalankan decoder H.264 Electron dengan sampel Baseline/Main/High serta memeriksa runtime native yang sudah dipaketkan.

Untuk Android, tes JVM memeriksa target kualitas asli, kebijakan antrean, parameter H.264, serta transport Java-WebSocket lokal. Regresi transport memastikan keyframe besar dan delta berikutnya tetap utuh setelah pembaca berhenti sebentar. Tes PC memeriksa penemuan perangkat, timeout gambar pertama, heartbeat, batas percobaan ulang, dan pembatalan koneksi.

Windows CI juga menjalankan WebGL Electron asli untuk membandingkan warna dengan renderer versi lama, menguji rotasi, coretan, JPEG, screenshot, dan `captureStream`/MediaRecorder. Waktu render 720p/1080p dicatat untuk jalur asli, salinan canvas 1.2.1, dan jalur langsung yang dipulihkan. Angka CI hanya mencakup pekerjaan render pada adapter runner, tidak mencakup decoder, HP, USB/WiFi, atau monitor. Tes otomatis belum menggantikan pengujian MediaProjection, encoder, izin, rotasi, audio, dan latency pada perangkat fisik.

Lihat [rancangan dan verifikasi iPhone](docs/iphone-airplay.md) untuk batas pengujian dan skenario uji perangkat.
