#!/usr/bin/env bash
# Run in an MSYS2 UCRT64 shell. The generated bundle is self-contained at runtime.
set -euo pipefail

if [[ "${MSYSTEM:-}" != "UCRT64" ]]; then
  echo "Build AirPlay in an MSYS2 UCRT64 shell." >&2
  exit 1
fi

airplay_repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$airplay_repo_root"
airplay_sha="$(node -p 'require("./resources/airplay/source.json").upstreamSha')"
airplay_upstream="$(node -p 'require("./resources/airplay/source.json").upstreamRepository')"
airplay_work_root="$(mktemp -d "${TMPDIR:-/tmp}/mirror-euy-airplay.XXXXXXXX")"
trap 'rm -rf "$airplay_work_root"' EXIT

git init -q "$airplay_work_root/upstream"
git -C "$airplay_work_root/upstream" remote add origin "$airplay_upstream"
git -C "$airplay_work_root/upstream" fetch --depth=1 origin "$airplay_sha"
git -C "$airplay_work_root/upstream" checkout --detach FETCH_HEAD
test "$(git -C "$airplay_work_root/upstream" rev-parse HEAD)" = "$airplay_sha"

# Disable CPU-specific optimizations: the runner's CPU is not the user's CPU.
# Internal mDNS is selected by default at this exact upstream revision.
cmake -S "$airplay_work_root/upstream" -B "$airplay_work_root/build" -G Ninja \
  -DCMAKE_BUILD_TYPE=Release -DNO_MARCH_NATIVE=ON -DNO_X11_DEPS=ON \
  -DUSE_DNS_SD=OFF
cmake --build "$airplay_work_root/build" --parallel 2

bash scripts/build-airplay-ffmpeg.sh "$airplay_work_root/ffmpeg"

node scripts/bundle-airplay.cjs \
  --prefix "$(cygpath -w /ucrt64)" \
  --pacman-root "$(cygpath -w /)" \
  --upstream "$(cygpath -w "$airplay_work_root/upstream")" \
  --executable "$(cygpath -w "$airplay_work_root/build/uxplay.exe")" \
  --ffmpeg-root "$(cygpath -w "$airplay_work_root/ffmpeg")"

# Keep the exact unmodified corresponding source with the installed engine.
git -C "$airplay_work_root/upstream" archive --format=tar.gz \
  --prefix="UxPlay-$airplay_sha/" \
  --output="$(cygpath -w "$airplay_repo_root/resources/airplay/win32-x64/sources/UxPlay-$airplay_sha.tar.gz")" \
  "$airplay_sha"

# Download exact-version dependency source packages before shipping binaries.
# This also creates a source manifest with hashes and a separately downloadable
# complete source bundle, so recipients do not depend on upstream retention.
node scripts/collect-airplay-sources.cjs
node scripts/smoke-airplay-windows.cjs

mkdir -p release
tar -czf release/mirror-euy-airplay-sources.tar.gz \
  -C resources/airplay/win32-x64 sources licenses manifest.json
