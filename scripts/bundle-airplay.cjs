'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const repoRoot = path.resolve(__dirname, '..');

function parseArgs(args) {
  const values = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!args[i].startsWith('--') || !args[i + 1]) throw new Error('Expected --name value arguments');
    values[args[i].slice(2)] = path.resolve(args[i + 1]);
  }
  return values;
}

// Reading the import tables directly avoids trusting a global PATH or losing
// delay-loaded dependencies when copying DLLs into the application bundle.
function readPeImports(file) {
  const data = fs.readFileSync(file);
  const requireBytes = (offset, size) => {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset + size > data.length) {
      throw new Error(`Invalid PE offset in ${file}`);
    }
  };
  requireBytes(0, 64);
  if (data.toString('ascii', 0, 2) !== 'MZ') throw new Error(`Not a PE binary: ${file}`);
  const pe = data.readUInt32LE(0x3c);
  requireBytes(pe, 24);
  if (data.readUInt32LE(pe) !== 0x00004550) throw new Error(`Invalid PE signature: ${file}`);
  const sectionCount = data.readUInt16LE(pe + 6);
  const optionalSize = data.readUInt16LE(pe + 20);
  const optional = pe + 24;
  requireBytes(optional, optionalSize);
  const magic = data.readUInt16LE(optional);
  if (magic !== 0x20b && magic !== 0x10b) throw new Error(`Unsupported PE format in ${file}`);
  const is64 = magic === 0x20b;
  const directories = optional + (is64 ? 112 : 96);
  const numberOfDirectories = data.readUInt32LE(optional + (is64 ? 108 : 92));
  const imageBase = is64 ? data.readBigUInt64LE(optional + 24) : BigInt(data.readUInt32LE(optional + 28));
  const sizeOfHeaders = data.readUInt32LE(optional + 60);
  const sections = [];
  for (let i = 0; i < sectionCount; i++) {
    const offset = optional + optionalSize + i * 40;
    requireBytes(offset, 40);
    sections.push({
      rva: data.readUInt32LE(offset + 12),
      size: Math.max(data.readUInt32LE(offset + 8), data.readUInt32LE(offset + 16)),
      raw: data.readUInt32LE(offset + 20),
    });
  }
  const rvaOffset = (rva) => {
    if (rva < sizeOfHeaders) return rva;
    const section = sections.find(item => rva >= item.rva && rva < item.rva + item.size);
    if (!section) throw new Error(`Unmapped PE RVA in ${file}: ${rva}`);
    return section.raw + rva - section.rva;
  };
  const stringAt = (rva) => {
    const offset = rvaOffset(rva);
    requireBytes(offset, 1);
    const end = data.indexOf(0, offset);
    if (end < 0 || end - offset > 260) throw new Error(`Invalid DLL import in ${file}`);
    const name = data.toString('ascii', offset, end);
    if (!/^[A-Za-z0-9_.+-]+\.dll$/i.test(name)) throw new Error(`Invalid DLL name in ${file}`);
    return name;
  };
  const imports = new Set();
  for (const [directoryIndex, descriptorSize, nameOffset, delay] of [[1, 20, 12, false], [13, 32, 4, true]]) {
    if (numberOfDirectories <= directoryIndex) continue;
    const entry = directories + directoryIndex * 8;
    requireBytes(entry, 8);
    const rva = data.readUInt32LE(entry);
    if (!rva) continue;
    let offset = rvaOffset(rva);
    for (let i = 0; i < 4096; i++, offset += descriptorSize) {
      requireBytes(offset, descriptorSize);
      if (data.subarray(offset, offset + descriptorSize).every(value => value === 0)) break;
      let nameRva = data.readUInt32LE(offset + nameOffset);
      if (delay && !(data.readUInt32LE(offset) & 1)) nameRva = Number(BigInt(nameRva) - imageBase);
      imports.add(stringAt(nameRva));
      if (i === 4095) throw new Error(`Unterminated import table in ${file}`);
    }
  }
  return [...imports].sort();
}

function parsePacmanFields(text) {
  const fields = {};
  let key = null;
  for (const line of text.replace(/\r/g, '').split('\n')) {
    if (/^%[A-Z0-9_]+%$/.test(line)) {
      key = line.slice(1, -1);
      fields[key] = [];
    } else if (key && line) fields[key].push(line);
  }
  return fields;
}

function readPackageIndex(pacmanRoot) {
  const local = path.join(pacmanRoot, 'var/lib/pacman/local');
  const fileOwners = new Map();
  const packages = new Map();
  for (const entry of fs.readdirSync(local, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const directory = path.join(local, entry.name);
    const info = parsePacmanFields(fs.readFileSync(path.join(directory, 'desc'), 'utf8'));
    const files = parsePacmanFields(fs.readFileSync(path.join(directory, 'files'), 'utf8')).FILES || [];
    const name = info.NAME?.[0];
    if (!name) throw new Error(`Missing package metadata: ${directory}`);
    packages.set(name, { info, files });
    for (const file of files) {
      if (!file.endsWith('/')) fileOwners.set(path.resolve(pacmanRoot, file).toLowerCase(), name);
    }
  }
  return { fileOwners, packages };
}

function bundle(options) {
  if (process.platform !== 'win32') throw new Error('Native Windows bundle must be assembled on Windows');
  for (const key of ['prefix', 'pacman-root', 'upstream', 'executable', 'ffmpeg-root']) {
    if (!options[key]) throw new Error(`Missing --${key}`);
  }
  const pin = JSON.parse(fs.readFileSync(path.join(repoRoot, 'resources/airplay/source.json'), 'utf8'));
  const output = path.join(repoRoot, 'resources/airplay/win32-x64');
  fs.rmSync(output, { recursive: true, force: true });
  fs.mkdirSync(output, { recursive: true });
  const { fileOwners, packages } = readPackageIndex(options['pacman-root']);
  const usedPackages = new Set();
  const copied = new Map();
  const binaryOwners = new Map();
  const queue = [];
  const sourceBin = path.join(options.prefix, 'bin');
  const dlls = new Map(fs.readdirSync(sourceBin).filter(name => /\.dll$/i.test(name)).map(name => [name.toLowerCase(), path.join(sourceBin, name)]));
  const ffmpegBin = path.join(options['ffmpeg-root'], 'install/bin');
  const ffmpegDlls = new Map();
  for (const [library, major] of Object.entries(pin.customFFmpeg.libraries)) {
    const name = `${library}-${major}.dll`;
    const source = path.join(ffmpegBin, name);
    if (!fs.existsSync(source)) throw new Error(`Pinned FFmpeg library was not built: ${name}`);
    ffmpegDlls.set(name.toLowerCase(), source);
  }
  const windowsRoot = process.env.SystemRoot || process.env.WINDIR;
  if (!windowsRoot) throw new Error('SystemRoot is unavailable');
  const systemDlls = new Set(fs.readdirSync(path.join(windowsRoot, 'System32')).map(name => name.toLowerCase()));

  function copyFile(source, relative, binary = true) {
    const destination = path.join(output, relative);
    if (copied.has(relative.toLowerCase())) return;
    if (!fs.existsSync(source)) throw new Error(`Required AirPlay runtime file is missing: ${source}`);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination);
    copied.set(relative.toLowerCase(), relative);
    const customFFmpeg = path.dirname(source).toLowerCase() === ffmpegBin.toLowerCase();
    const owner = customFFmpeg ? 'customFFmpeg' : fileOwners.get(path.resolve(source).toLowerCase());
    if (owner && !customFFmpeg) usedPackages.add(owner);
    else if (!customFFmpeg && source !== options.executable && binary) throw new Error(`No package metadata for runtime file: ${source}`);
    if (binary) binaryOwners.set(relative, owner || 'UxPlay');
    if (binary) queue.push(source);
  }

  copyFile(options.executable, pin.executable);
  for (const executable of ['gst-inspect-1.0.exe', 'gst-launch-1.0.exe']) {
    copyFile(path.join(sourceBin, executable), `bin/${executable}`);
  }
  copyFile(path.join(options.prefix, pin.gstreamer.pluginScanner), pin.gstreamer.pluginScanner);

  // Runtime elements plus headless diagnostic sources. No graphics driver,
  // desktop capture or unrelated network plugins are needed for RTP output.
  const pluginNames = [
    'coreelements', 'app', 'audioconvert', 'audioresample', 'audiotestsrc',
    'autodetect', 'isomp4', 'libav', 'playback', 'rtp', 'typefindfunctions', 'udp',
    'videoparsersbad', 'volume',
  ];
  for (const plugin of pluginNames) {
    const relative = `${pin.gstreamer.pluginPath}/libgst${plugin}.dll`;
    copyFile(path.join(options.prefix, relative), relative);
  }
  for (let index = 0; index < queue.length; index++) {
    const file = queue[index];
    for (const imported of readPeImports(file)) {
      const lower = imported.toLowerCase();
      if (ffmpegDlls.has(lower)) {
        const source = ffmpegDlls.get(lower);
        copyFile(source, `bin/${path.basename(source)}`);
      } else if (/^(avcodec|avformat|avfilter|avutil|swresample|swscale|avdevice)-\d+\.dll$/i.test(imported)) {
        throw new Error(`GStreamer requires ${imported}; update the pinned minimal FFmpeg ABI before bundling`);
      } else if (dlls.has(lower)) {
        const source = dlls.get(lower);
        copyFile(source, `bin/${path.basename(source)}`);
      } else if (!/^(api-ms-|ext-ms-)/i.test(imported) && !systemDlls.has(lower)) {
        throw new Error(`Missing dependency ${imported}, imported by ${file}`);
      }
    }
  }

  const packageManifest = [];
  for (const name of [...usedPackages].sort()) {
    const { info, files } = packages.get(name);
    const base = info.BASE?.[0];
    const version = info.VERSION?.[0];
    if (!base || !version) throw new Error(`Package ${name} lacks exact source/version metadata`);
    const sourceArchive = `${base}-${version.replace(/^\d+:/, '')}.src.tar.zst`;
    const packageNoticeDir = `licenses/packages/${name}`;
    fs.mkdirSync(path.join(output, packageNoticeDir), { recursive: true });
    fs.writeFileSync(path.join(output, packageNoticeDir, 'package.json'), JSON.stringify({
      name, base, version, licenses: info.LICENSE || [], upstreamUrl: info.URL?.[0] || '',
    }, null, 2) + '\n');
    const licenseFiles = files.filter(file => /(?:^|\/)share\/licenses\//.test(file) && !file.endsWith('/'));
    for (const file of licenseFiles) {
      const relative = file.replace(/^.*?share\/licenses\//, '');
      copyFile(path.join(options['pacman-root'], file), `licenses/package-files/${relative}`, false);
    }
    packageManifest.push({
      name, base, version, licenses: info.LICENSE || [],
      sourceArchive: `sources/dependencies/${sourceArchive}`,
      sourceUrl: `https://repo.msys2.org/mingw/sources/${sourceArchive}`,
    });
  }
  // Common GPL/LGPL texts are in MSYS2's shared licenses package when a
  // package refers to an SPDX license instead of shipping its own text.
  const commonLicenses = path.join(options['pacman-root'], 'usr/share/licenses/common');
  if (fs.existsSync(commonLicenses)) fs.cpSync(commonLicenses, path.join(output, 'licenses/common'), { recursive: true });
  fs.mkdirSync(path.join(output, 'licenses/UxPlay'), { recursive: true });
  fs.copyFileSync(path.join(options.upstream, 'LICENSE'), path.join(output, 'licenses/UxPlay/COPYING'));
  fs.copyFileSync(path.join(options.upstream, 'lib/llhttp/LICENSE-MIT'), path.join(output, 'licenses/UxPlay/llhttp-MIT.txt'));
  const ffmpegSource = path.join(options['ffmpeg-root'], `ffmpeg-${pin.customFFmpeg.version}`);
  fs.mkdirSync(path.join(output, 'licenses/FFmpeg'), { recursive: true });
  for (const file of ['COPYING.LGPLv2.1', 'LICENSE.md']) {
    fs.copyFileSync(path.join(ffmpegSource, file), path.join(output, 'licenses/FFmpeg', file));
  }
  fs.mkdirSync(path.join(output, 'sources/FFmpeg-build'), { recursive: true });
  for (const file of ['config.h', 'config_components.h', 'config.mak']) {
    fs.copyFileSync(path.join(options['ffmpeg-root'], file), path.join(output, 'sources/FFmpeg-build', file));
  }
  fs.writeFileSync(path.join(output, 'sources/FFmpeg-build/configure.json'), JSON.stringify(pin.customFFmpeg, null, 2) + '\n');
  fs.copyFileSync(path.join(options['ffmpeg-root'], `ffmpeg-${pin.customFFmpeg.version}.tar.xz`), path.join(output, pin.customFFmpeg.sourceArchive));
  fs.mkdirSync(path.join(output, 'sources/build-project/scripts'), { recursive: true });
  fs.mkdirSync(path.join(output, 'sources/build-project/resources/airplay'), { recursive: true });
  fs.mkdirSync(path.join(output, 'sources/build-project/.github/workflows'), { recursive: true });
  for (const script of ['build-airplay-windows.sh', 'build-airplay-ffmpeg.sh', 'bundle-airplay.cjs', 'collect-airplay-sources.cjs', 'smoke-airplay-windows.cjs', 'airplay-audio-fixtures.json']) {
    fs.copyFileSync(path.join(__dirname, script), path.join(output, 'sources/build-project/scripts', script));
  }
  fs.copyFileSync(path.join(repoRoot, 'resources/airplay/source.json'), path.join(output, 'sources/build-project/resources/airplay/source.json'));
  fs.copyFileSync(path.join(repoRoot, 'resources/airplay/README.md'), path.join(output, 'sources/build-project/resources/airplay/README.md'));
  fs.copyFileSync(path.join(repoRoot, '.github/workflows/build-windows-exe.yml'), path.join(output, 'sources/build-project/.github/workflows/build-windows-exe.yml'));
  fs.writeFileSync(path.join(output, 'THIRD-PARTY-NOTICES.txt'), [
    'Mirror Euy AirPlay engine',
    `UxPlay ${pin.upstreamVersion}, commit ${pin.upstreamSha}`,
    'Copyright: the UxPlay, RPiPlay, ShairPlay and other authors listed in the source.',
    'UxPlay is a separate unmodified GPL-3.0-or-later executable. See licenses/UxPlay/COPYING.',
    'The Electron application communicates with this separate program using command-line arguments and RTP.',
    'This notice does not change the license of Mirror Euy application code.',
    'Exact UxPlay source, dependency source packages, and build scripts are included in sources/.',
    'Runtime dependency versions and licenses are recorded in manifest.json and licenses/.',
    `FFmpeg ${pin.customFFmpeg.version} is built from unmodified upstream source with only AAC/ALAC/H.264 decoding enabled.`,
    'This custom LGPL-2.1-or-later FFmpeg build is not the MSYS2 FFmpeg binary package.',
    'Its exact source archive, configure options and generated configuration are included in sources/.',
    'The matching sources are also provided as mirror-euy-airplay-sources.tar.gz beside the installer.',
    'No Apple Bonjour SDK or Bonjour runtime is included or required.',
    'AirPlay is a trademark of Apple Inc. This software is not affiliated with or endorsed by Apple.',
    '',
  ].join('\n'));
  const binaries = [...copied.values()].filter(file => /\.(dll|exe)$/i.test(file)).sort().map(file => {
    const bytes = fs.readFileSync(path.join(output, file));
    return { path: file, owner: binaryOwners.get(file), bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  });
  const manifest = {
    ...pin, builtAt: new Date().toISOString(),
    sourceArchive: `sources/UxPlay-${pin.upstreamSha}.tar.gz`,
    runtimePackages: packageManifest, binaries,
  };
  fs.writeFileSync(path.join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(`AirPlay bundle: ${binaries.length} native files from ${packageManifest.length} runtime packages`);
}

if (require.main === module) {
  try { bundle(parseArgs(process.argv.slice(2))); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { readPeImports, parsePacmanFields };
