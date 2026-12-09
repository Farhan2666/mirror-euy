#!/usr/bin/env bash
# Build the small FFmpeg runtime used by UxPlay's GStreamer audio decoder.
# This is separate from ffmpeg-static, which the Electron app uses for recording.
set -euo pipefail

if [[ "${MSYSTEM:-}" != "UCRT64" ]]; then
  echo "Build AirPlay FFmpeg in an MSYS2 UCRT64 shell." >&2
  exit 1
fi
if [[ $# -ne 1 ]]; then
  echo "Usage: build-airplay-ffmpeg.sh WORK_DIRECTORY" >&2
  exit 1
fi

airplay_repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$airplay_repo_root"
mkdir -p "$1"
airplay_ffmpeg_root="$(cd "$1" && pwd)"
airplay_ffmpeg_version="$(node -p 'require("./resources/airplay/source.json").customFFmpeg.version')"
airplay_ffmpeg_archive="$airplay_ffmpeg_root/ffmpeg-$airplay_ffmpeg_version.tar.xz"

node - "$(cygpath -w "$airplay_ffmpeg_archive")" <<'NODE'
const fs = require('node:fs');
const crypto = require('node:crypto');
const pin = require('./resources/airplay/source.json').customFFmpeg;
(async () => {
  const response = await fetch(pin.sourceUrl, { signal: AbortSignal.timeout(180000) });
  if (!response.ok) throw new Error(`FFmpeg source download failed: HTTP ${response.status}`);
  const data = Buffer.from(await response.arrayBuffer());
  const hash = crypto.createHash('sha256').update(data).digest('hex');
  if (hash !== pin.sourceSha256) throw new Error('Pinned FFmpeg source checksum mismatch');
  fs.writeFileSync(process.argv[2], data);
  console.log(`Verified FFmpeg ${pin.version} source SHA256 ${hash}`);
})().catch(error => { console.error(error.message); process.exitCode = 1; });
NODE

tar -xJf "$airplay_ffmpeg_archive" -C "$airplay_ffmpeg_root"
mapfile -t airplay_ffmpeg_options < <(node -e 'console.log(require("./resources/airplay/source.json").customFFmpeg.configure.join("\n"))')
mkdir -p "$airplay_ffmpeg_root/build" "$airplay_ffmpeg_root/install"
cd "$airplay_ffmpeg_root/build"

# Keep the same public library ABI as gst-libav, but do not bundle external
# encoder/filter libraries or network clients that screen mirroring never uses.
"$airplay_ffmpeg_root/ffmpeg-$airplay_ffmpeg_version/configure" \
  --prefix="$airplay_ffmpeg_root/install" "${airplay_ffmpeg_options[@]}"
make -r -j2
make -r install

# These are supplied alongside the exact source and build script in the bundle.
cp config.h config_components.h "$airplay_ffmpeg_root/"
cp ffbuild/config.mak "$airplay_ffmpeg_root/config.mak"
