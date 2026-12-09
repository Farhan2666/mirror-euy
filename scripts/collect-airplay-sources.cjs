'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const runtimeRoot = path.resolve(__dirname, '../resources/airplay/win32-x64');
const manifestPath = path.join(runtimeRoot, 'manifest.json');

async function hashFile(file) {
  const hash = crypto.createHash('sha256');
  for await (const data of fs.createReadStream(file)) hash.update(data);
  return hash.digest('hex');
}

async function download(sourceUrl, destination) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.partial`;
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(sourceUrl, { signal: AbortSignal.timeout(180000) });
      if (!response.ok || !response.body) {
        const error = new Error(`HTTP ${response.status}: ${sourceUrl}`);
        error.status = response.status;
        throw error;
      }
      await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(temporary));
      if (fs.statSync(temporary).size < 100) throw new Error(`Empty source archive: ${sourceUrl}`);
      fs.renameSync(temporary, destination);
      return;
    } catch (error) {
      lastError = error;
      fs.rmSync(temporary, { force: true });
      if (error.status === 404) throw error;
    }
  }
  throw lastError;
}

async function main() {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const uniqueSources = new Map();
  for (const packageInfo of manifest.runtimePackages) uniqueSources.set(packageInfo.sourceArchive, packageInfo.sourceUrl);
  const items = [...uniqueSources.entries()];
  let next = 0;
  const sourceFiles = [];
  async function worker() {
    while (next < items.length) {
      const [relative, url] = items[next++];
      console.log(`Collecting corresponding source: ${path.basename(relative)}`);
      // Older MSYS2 source packages can retain xz/gzip compression. Only the
      // compression suffix may vary; the exact package version must match.
      let downloaded = false;
      for (const extension of ['zst', 'xz', 'gz']) {
        const actualRelative = relative.replace(/\.src\.tar\.zst$/, `.src.tar.${extension}`);
        const actualUrl = url.replace(/\.src\.tar\.zst$/, `.src.tar.${extension}`);
        const destination = path.join(runtimeRoot, actualRelative);
        try {
          await download(actualUrl, destination);
        } catch (error) {
          if (error.status === 404) continue;
          throw error;
        }
        for (const packageInfo of manifest.runtimePackages) {
          if (packageInfo.sourceArchive === relative) {
            packageInfo.sourceArchive = actualRelative;
            packageInfo.sourceUrl = actualUrl;
          }
        }
        sourceFiles.push({ path: actualRelative, url: actualUrl, bytes: fs.statSync(destination).size, sha256: await hashFile(destination) });
        downloaded = true;
        break;
      }
      if (!downloaded) throw new Error(`Corresponding source archive unavailable for ${relative}`);
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  const upstreamArchive = path.join(runtimeRoot, manifest.sourceArchive);
  sourceFiles.push({
    path: manifest.sourceArchive,
    url: `${manifest.upstreamRepository.replace(/\.git$/, '')}/tree/${manifest.upstreamSha}`,
    bytes: fs.statSync(upstreamArchive).size,
    sha256: await hashFile(upstreamArchive),
  });
  const ffmpegArchive = path.join(runtimeRoot, manifest.customFFmpeg.sourceArchive);
  const ffmpegHash = await hashFile(ffmpegArchive);
  if (ffmpegHash !== manifest.customFFmpeg.sourceSha256) throw new Error('Bundled FFmpeg source checksum mismatch');
  sourceFiles.push({
    path: manifest.customFFmpeg.sourceArchive,
    url: manifest.customFFmpeg.sourceUrl,
    bytes: fs.statSync(ffmpegArchive).size,
    sha256: ffmpegHash,
  });
  manifest.sourceFiles = sourceFiles.sort((a, b) => a.path.localeCompare(b.path));
  manifest.bundleSizes = {
    binaryBytes: manifest.binaries.reduce((total, binary) => total + binary.bytes, 0),
    sourceBytes: sourceFiles.reduce((total, source) => total + source.bytes, 0),
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  console.log(`Included ${sourceFiles.length} exact source archives with the runtime.`);
  console.log(`Native binaries: ${(manifest.bundleSizes.binaryBytes / 1024 / 1024).toFixed(1)} MiB; source archives: ${(manifest.bundleSizes.sourceBytes / 1024 / 1024).toFixed(1)} MiB.`);
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
