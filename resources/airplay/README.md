# Native AirPlay receiver for Mirror Euy

The Windows distribution includes an **unmodified UxPlay executable** and its
GStreamer runtime. The iPhone uses its built-in **Screen Mirroring** control;
no companion iOS application, Apple SDK, Bonjour installation, MSYS2 shell, or
separately installed GStreamer is required on the user's PC.

## Source and compatibility boundary

`source.json` is the build input and pins upstream commit
`3af5c2367ee966968195a76e4494d4a540ec00ed` from
<https://github.com/FDH2/UxPlay>. Upstream calls this development series
**1.74 experimental**. This revision is used because its internal mDNS
implementation removes the external Bonjour dependency. Its experimental
status must remain visible in developer/release notes; do not describe a
successful compile or synthetic RTP test as physical iPhone validation.

UxPlay supports AirPlay screen mirroring and audio. Mirror Euy requests H.264
and receives decoded stereo audio; it does not request H.265, HLS playback,
DRM bypass, or remote touch/keyboard control of an iPhone. The iPhone and PC
must be on a network that permits local discovery and connections. Windows
firewall permission can be required when the receiver starts for the first
time.

Primary implementation references:

- [UxPlay Windows build instructions and RTP options](https://github.com/FDH2/UxPlay/blob/3af5c2367ee966968195a76e4494d4a540ec00ed/README.md)
- [UxPlay's Windows CI](https://github.com/FDH2/UxPlay/blob/3af5c2367ee966968195a76e4494d4a540ec00ed/.github/workflows/build.yml)
- [GStreamer Windows runtime deployment](https://gstreamer.freedesktop.org/documentation/deploying/windows.html)
- [MSYS2 package sources](https://repo.msys2.org/mingw/sources/)
- [FFmpeg 9.1 source and library versions](https://ffmpeg.org/download.html#releases)
- [FFmpeg native MinGW build instructions](https://ffmpeg.org/platform.html#Native-Windows-compilation-using-MinGW-or-MinGW_002dw64)

## Build

The Windows workflow installs the UCRT64 build packages and runs:

```sh
bash scripts/build-airplay-windows.sh
```

The script fetches the pinned commit, checks its identity, builds with
`NO_MARCH_NATIVE=ON` and internal mDNS, and creates `win32-x64/`. The bundler
reads PE normal and delay import tables recursively and copies the required
UCRT64 DLLs. Missing imports or GStreamer plugins fail the build. Windows
system DLLs remain system dependencies. No system-wide PATH change is needed.

The GStreamer libav plugin uses a separate minimal build of **FFmpeg 9.1**.
Its upstream tarball SHA256 is pinned in `source.json` and checked before
building. Only the AAC, ALAC and H.264 decoders and AAC/H.264 parsers are
enabled. External library autodetection, networking, programs, encoders and
unneeded components are disabled. The public library ABI remains available
for GStreamer's plugin. The bundler fails if a future MSYS2 plugin requires
a different FFmpeg library major version; it cannot silently fall back to
the larger MSYS2 FFmpeg runtime.

This avoids bundling unrelated encoders, inference libraries and their large
source archives. FFmpeg DLLs are marked `customFFmpeg` in the manifest rather
than attributed to the MSYS2 FFmpeg binary package. The tarball, original
LGPL license, exact configure options and generated build configuration are
included. This native decoder is separate from the app's `ffmpeg-static`
executable used for recording exports.

GStreamer plugins included for this transport are `coreelements`, `app`,
`audioconvert`, `audioresample`, `autodetect`, `libav`, `playback`, `rtp`,
`typefindfunctions`, `udp`, `videoparsersbad`, and `volume`. `audiotestsrc` and
`isomp4` and the `gst-inspect-1.0`/`gst-launch-1.0` tools are retained for diagnostics and
the native packaging smoke test. Exact runtime package versions, licenses,
and native binary hashes are recorded in the generated manifest.

The existing Electron packager must copy this directory outside ASAR:
`resources/airplay/win32-x64` -> `resources/airplay/win32-x64` in the installed application.
Only `win32-x64/` contains binaries. The source input remains tracked; generated
runtime files are ignored by Git.

## Runtime contract

The generated `win32-x64/manifest.json` contains:

- `schemaVersion: 1`, `upstreamSha`, `upstreamVersion`, `platform`, `arch`.
- `executable: bin/uxplay.exe`.
- `gstreamer.pluginPath: lib/gstreamer-1.0`.
- `gstreamer.pluginScanner: libexec/gstreamer-1.0/gst-plugin-scanner.exe`.
- `video: { codec: h264, rtpClockRate: 90000, payloadType: 96 }`.
- `audio: { format: S16BE, sampleRate: 44100, channels: 2, payloadType: 97 }`.

Spawn the binary directly with an argument array. Prepend the bundle's `bin`
directory to its child-process PATH and set `GST_PLUGIN_PATH_1_0`,
`GST_PLUGIN_SYSTEM_PATH_1_0`, and `GST_PLUGIN_SCANNER_1_0` to the paths above.
Use a writable per-user `GST_REGISTRY_1_0` file, and avoid inheriting unrelated
GStreamer plugin overrides. Pass `-rc` with an app-owned empty config file so
external UxPlay configuration cannot override the selected pipelines.

The video option is:

```text
-vrtp "config-interval=1 aggregate-mode=none pt=96 ! udpsink host=127.0.0.1 port=VIDEO_PORT sync=false"
```

The audio option is:

```text
-artp "pt=97 ! udpsink host=127.0.0.1 port=AUDIO_PORT sync=false"
```

Do not pass `-vs 0`: that requests audio-only operation and reduces the video
rate. The RTP output already avoids creating a native video window. Audio
samples are big endian, stereo, **44100 Hz**; they must not be played as the
Android stream's little endian 48000 Hz format without conversion.

`-p N` uses TCP port `N` for mirroring and **TCP port `N+1` for the initial RTSP
server**. Probe `N+1` for startup, not `N`. Dynamic local UDP output sockets
are separate from these advertised AirPlay ports. Keep the sidecar alive
while waiting for an iPhone and close it when the receiver is stopped or the
application exits.

## Validation

`node scripts/smoke-airplay-windows.cjs [BUNDLE_DIRECTORY]` runs with MSYS2 and
global GStreamer paths removed from the child environment. It checks the
native executable, required plugins/codecs, decoding of original tiny
H.264, AAC and ALAC fixtures, actual H.264 and L16 RTP datagrams over loopback, UxPlay startup
with those pipelines, an RTSP OPTIONS response, and port release after stop.
The same check is run again against the packaged Electron resources.

These checks verify build/runtime packaging and local transport. A real
iPhone is still required to validate discovery, password entry, rotation,
video, audio, reconnect, Windows firewall behavior, and long sessions.

## Redistribution and corresponding source

UxPlay is a separate GPL-3.0-or-later program; its source and original license
are included with the native bundle. The Mirror Euy application is not
relicensed by this integration. No upstream native source is patched.

The bundle contains `sources/UxPlay-COMMIT.tar.gz`, the build scripts and
workflow, `licenses/`, and **exact-version MSYS2 source archives for every
bundled runtime package** under `sources/dependencies/`. Collection is a
required build step: a missing source archive fails the distributable build.
Native dependencies retain their own licenses. The source archives include
the dependency recipes and patches supplied by MSYS2; package versions and
source hashes are recorded in `manifest.json`. Split packages share one
source archive. Older MSYS2 xz/gzip source archives are accepted at the same
exact version. The manifest's `bundleSizes` and the build log report the
actual native binary and source archive byte totals.

`release/mirror-euy-airplay-sources.tar.gz` provides these same sources as a
separate download alongside the installer. Keep it with every published
binary release and retain the corresponding source for that release. The
installer also includes the sources, so source availability does not depend
on an expiring CI artifact or future availability of an upstream URL.

The tiny H.264 smoke fixture is three original 64x64 red frames, generated by:

```sh
ffmpeg -f lavfi -i color=c=red:s=64x64:r=5 -frames:v 3 \
  -c:v libx264 -profile:v baseline -pix_fmt yuv420p -tune zerolatency \
  -bsf:v filter_units=remove_types=6 -f h264 fixture.h264
```

The original 40 ms stereo 440 Hz audio fixtures in
`scripts/airplay-audio-fixtures.json` were generated separately with AAC and
ALAC using:

```sh
ffmpeg -f lavfi -i sine=frequency=440:sample_rate=44100:duration=0.04 \
  -ac 2 -c:a aac -movflags +faststart original-sine-aac.m4a
ffmpeg -f lavfi -i sine=frequency=440:sample_rate=44100:duration=0.04 \
  -ac 2 -c:a alac -movflags +faststart original-sine-alac.m4a
```
