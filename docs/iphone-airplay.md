# Dukungan iPhone/iPad melalui AirPlay

## Alur pengguna

Pengguna memulai penerima di tab iPhone/iPad pada aplikasi Windows, lalu memilih nama penerima melalui menu Screen Mirroring bawaan iPhone. Kode akses dibuat baru setiap kali penerima dimulai. iPhone dan PC harus dapat saling berkomunikasi pada jaringan lokal yang sama.

Layar dan audio masuk ke halaman mirroring yang sama dengan Android. iPhone tidak pernah memicu pemeriksaan atau input ADB, bahkan ketika sebuah HP Android terhubung ke PC. Kontrol ADB Android membutuhkan serial perangkat yang dipilih secara eksplisit.

## Jalur media

1. UxPlay yang dipaketkan sebagai executable terpisah menangani AirPlay, kode akses, dan penemuan mDNS.
2. UxPlay mengirim H.264 melalui RTP payload type 96 pada UDP loopback. Audio yang sudah didekode dikirim sebagai L16 stereo 44.1 kHz, payload type 97, juga hanya ke loopback.
3. `electron/airplay-rtp.cjs` memvalidasi paket, menyusun access unit H.264 Annex-B, dan mengubah sampel audio dari big endian ke little endian.
4. `electron/airplay-receiver.cjs` meneruskan media ke WebSocket lokal dengan URL acak per sesi. Endpoint hanya mendengarkan di `127.0.0.1` dan bukan endpoint AirPlay jaringan.
5. Renderer menggunakan WebCodecs untuk H.264 iPhone, termasuk profil Main/High yang tidak didukung decoder TinyH264 lama. Jalur Android tetap menggunakan decoder lamanya.

Format pesan lokal:

| Pesan | Isi |
| --- | --- |
| JSON `info` | Platform, nama perangkat, codec, dan konfigurasi audio |
| Biner `0x03` | Satu access unit H.264 Annex-B lengkap |
| Biner `0x02` | PCM16 little endian, stereo, 44.1 kHz untuk iPhone |
| JSON `reset` | Decoder perlu menunggu keyframe lengkap |
| JSON `status` | Perubahan status pengirim, misalnya mirroring berhenti |
| JSON `resync` dari viewer | Meminta sinkronisasi ulang dari GOP valid atau keyframe berikutnya |

Port jaringan UxPlay menggunakan basis 7100; listener RTSP awal berada pada TCP 7101. Penemuan memakai mDNS/UDP 5353. Port relay dan RTP internal dipilih dinamis dan diikat ke loopback. Proses native dimulai dengan argumen terpisah tanpa shell, konfigurasi startup yang dikelola aplikasi, dan direktori plugin GStreamer milik paket.

## Batas antrean dan pemulihan

Parser membatasi ukuran access unit, jumlah NAL, jumlah fragmen, serta ukuran parameter set. Paket rusak atau hilang tidak diteruskan sebagai frame parsial. Delta frame ditahan sampai IDR lengkap berikutnya. Cache SPS/PPS dibersihkan ketika sumber RTP berubah.

Relay hanya menyimpan GOP lengkap terbaru dengan batas ukuran, jumlah frame, dan umur. Viewer yang baru tersambung dapat menerima ulang GOP tersebut. Viewer yang tertinggal tidak mendapat antrean tanpa batas; jalurnya disinkronkan ulang. RTP dari UxPlay hanya melewati loopback, sehingga parser sengaja tidak menyediakan jitter buffer untuk mengurutkan ulang paket jaringan luas.

Audio menerima metadata laju sampel yang sesuai. Ini belum merupakan bukti sinkronisasi audio/video yang presisi; penilaian tersebut membutuhkan pengukuran pada perangkat nyata.

## Runtime dan distribusi

Konfigurasi sumber dipatok di `resources/airplay/source.json`. Build native menggunakan implementasi mDNS internal pada revisi UxPlay yang dipilih; tidak membutuhkan Apple Bonjour SDK atau layanan Bonjour terpisah. Upstream menandai seri 1.74 sebagai eksperimental. Karena itu revisi tidak diperbarui otomatis tanpa pemeriksaan dan pengujian.

Bundle menyertakan executable, DLL yang diimpor, plugin GStreamer yang diperlukan, scanner plugin, manifest hash, lisensi, dan corresponding source. Komponen native tidak ditautkan ke kode Electron. Pemberitahuan lisensi komponen tidak mengubah lisensi kode aplikasi Mirror Euy.

## Apa yang diuji otomatis

- RTP v2, CSRC, extension, padding, single NAL, STAP-A, FU-A, rollover nomor urut dan timestamp, kehilangan paket, serta batas penggunaan memori.
- Pengiriman UDP lokal ke WebSocket, metadata, urutan keyframe, konversi PCM, penolakan URL/origin yang tidak sesuai, start/stop, kegagalan proses native, serta pergantian sesi.
- Pemilihan serial ADB dan pemetaan ukuran layar per perangkat.
- Build TypeScript/Vite dan tes decoder renderer.
- Windows: decoder Electron dengan H.264 Baseline/Main/High yang benar-benar dienkode; pemeriksaan plugin, pipeline RTP, dan proses native dengan PATH bersih; pemeriksaan ulang komponen di hasil packaging.

Tes otomatis media tidak menggantikan koneksi iPhone. Tidak ada klaim bahwa iPhone fisik sudah diuji hanya karena workflow berhasil.

## Uji perangkat sebelum rilis stabil

Pada Windows 10/11 x64 dan iPhone/iPad target, periksa penemuan nama penerima, kode yang benar/salah, awal video, audio, rotasi, berhenti dari Control Center, menyambung ulang, sleep/lock, serta jaringan melambat. Rekam selama beberapa menit, berganti fullscreen/mode OBS, lalu putuskan koneksi dan periksa file hasilnya. Sambungkan Android bersamaan untuk memastikan layar iPhone tidak pernah mengirim input ke Android.

Versi awal ini tidak menyediakan koneksi iPhone melalui USB atau kontrol sentuh/keyboard iPhone dari PC. Konten DRM dan aplikasi yang membatasi mirroring tidak dijanjikan dapat ditangkap. Belum ada tolok ukur latensi ujung ke ujung.

## Sumber protokol dan platform

- UxPlay: https://github.com/FDH2/UxPlay
- Apple, penggunaan Screen Mirroring: https://support.apple.com/en-us/102661
- RTP: https://www.rfc-editor.org/rfc/rfc3550.html
- H.264 RTP: https://www.rfc-editor.org/rfc/rfc6184.html
- L16: https://www.rfc-editor.org/rfc/rfc3551.html
- WebCodecs AVC registration: https://www.w3.org/TR/webcodecs-avc-codec-registration/
