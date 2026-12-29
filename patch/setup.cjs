#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');

const MAIN_BEGIN = '// ===== THINK_TRANSLATE_MAIN_BEGIN =====';
const MAIN_END = '// ===== THINK_TRANSLATE_MAIN_END =====';
const RENDERER_BEGIN = '// ===== THINK_TRANSLATE_RENDERER_BEGIN =====';
const RENDERER_END = '// ===== THINK_TRANSLATE_RENDERER_END =====';

const ASAR_BLOCK_SIZE = 4 * 1024 * 1024;
const TARGET_MAIN = 'dist/main.js';
const TARGET_PRELOAD = 'dist/preload.js';

const PATCH_DIR = __dirname;
const REPO_ROOT = path.resolve(PATCH_DIR, '..');
const DEFAULT_PLUGIN_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'think-translate');

const SYNC_ENTRIES = ['plugin.json', 'assets', 'skills', 'lib', 'sidecars', 'patch', 'README.md'];
const SYNC_EXCLUDE_NAMES = new Set(['tests', 'node_modules', '.git', '.DS_Store', 'Thumbs.db']);
const PRESERVE_USER_FILES = new Set([
  'config.json',
  'cache.json',
  'runtime_server.json',
  'hud_prefs.json',
]);

function align4(n) {
  return (n + 3) & ~3;
}

function computeIntegrity(buffer, blockSize = ASAR_BLOCK_SIZE) {
  const hash = crypto.createHash('sha256').update(buffer).digest('hex');
  const blocks = [];
  if (buffer.length === 0) {
    blocks.push(crypto.createHash('sha256').update(buffer).digest('hex'));
  } else {
    for (let offset = 0; offset < buffer.length; offset += blockSize) {
      const slice = buffer.subarray(offset, Math.min(offset + blockSize, buffer.length));
      blocks.push(crypto.createHash('sha256').update(slice).digest('hex'));
    }
  }
  return {
    algorithm: 'SHA256',
    hash,
    blockSize,
    blocks,
  };
}

function buildAsarHeaderBuffer(headerObj) {
  const jsonBuf = Buffer.from(JSON.stringify(headerObj), 'utf8');
  const alignedJsonLen = align4(jsonBuf.length);
  const headerPayloadLen = 4 + alignedJsonLen;
  const headerDataSize = 4 + headerPayloadLen;
  const headerBuf = Buffer.alloc(16 + alignedJsonLen, 0);
  headerBuf.writeUInt32LE(4, 0);
  headerBuf.writeUInt32LE(headerDataSize, 4);
  headerBuf.writeUInt32LE(headerPayloadLen, 8);
  headerBuf.writeUInt32LE(jsonBuf.length, 12);
  jsonBuf.copy(headerBuf, 16);
  return headerBuf;
}

function readAsarHeader(asarPath) {
  const fd = fs.openSync(asarPath, 'r');
  try {
    const prefix = Buffer.alloc(16);
    const readPrefix = fs.readSync(fd, prefix, 0, 16, 0);
    if (readPrefix < 16) {
      throw new Error(`Invalid ASAR file (too small): ${asarPath}`);
    }
    const sizePickle = prefix.readUInt32LE(0);
    const headerDataSize = prefix.readUInt32LE(4);
    const headerPayloadLen = prefix.readUInt32LE(8);
    const headerJsonSize = prefix.readUInt32LE(12);
    if (sizePickle !== 4 || headerDataSize < 8 || headerJsonSize === 0 || headerPayloadLen < headerJsonSize) {
      throw new Error(`Invalid ASAR header pickle in ${asarPath}`);
    }
    const baseOffset = 8 + headerDataSize;
    const hBuf = Buffer.alloc(headerJsonSize);
    const readHeader = fs.readSync(fd, hBuf, 0, headerJsonSize, 16);
    if (readHeader < headerJsonSize) {
      throw new Error(`Truncated ASAR header in ${asarPath}`);
    }
    const header = JSON.parse(hBuf.toString('utf8'));
    if (!header || typeof header !== 'object' || !header.files) {
      throw new Error(`Malformed ASAR JSON header in ${asarPath}`);
    }
    return { header, baseOffset, headerDataSize, headerJsonSize };
  } finally {
    fs.closeSync(fd);
  }
}

function lookupAsarEntry(header, relPath) {
  const parts = String(relPath).replace(/\\/g, '/').split('/').filter(Boolean);
  let node = header;
  for (const part of parts) {
    if (!node || !node.files || !Object.prototype.hasOwnProperty.call(node.files, part)) {
      return null;
    }
    node = node.files[part];
  }
  return node;
}

function readAsarFile(asarPath, relPath) {
  const { header, baseOffset } = readAsarHeader(asarPath);
  const entry = lookupAsarEntry(header, relPath);
  if (!entry || entry.files) {
    throw new Error(`File not found in ASAR: ${relPath}`);
  }
  if (entry.unpacked) {
    const unpackedPath = path.join(`${asarPath}.unpacked`, ...relPath.split('/'));
    return fs.readFileSync(unpackedPath);
  }
  const offset = Number(entry.offset);
  const size = Number(entry.size);
  const fd = fs.openSync(asarPath, 'r');
  try {
    const buf = Buffer.alloc(size);
    const bytesRead = fs.readSync(fd, buf, 0, size, baseOffset + offset);
    if (bytesRead !== size) {
      throw new Error(`Short read for ${relPath}: got ${bytesRead}/${size}`);
    }
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

function collectPackedEntries(node, prefix, out) {
  if (!node || !node.files) return;
  for (const name of Object.keys(node.files)) {
    const entry = node.files[name];
    const rel = prefix ? `${prefix}/${name}` : name;
    if (entry.files) {
      collectPackedEntries(entry, rel, out);
    } else if (!entry.unpacked && !entry.link && entry.offset !== undefined && entry.size !== undefined) {
      out.push({ rel, entry, oldOffset: Number(entry.offset), oldSize: Number(entry.size) });
    }
  }
}

function patchAsarFiles(asarPath, replacements, outputPath) {
  const targetOut = outputPath || asarPath;
  const { header, baseOffset } = readAsarHeader(asarPath);
  const normalizedReplacements = new Map();
  for (const [k, v] of Object.entries(replacements || {})) {
    const rel = k.replace(/\\/g, '/');
    const buf = Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'utf8');
    const entry = lookupAsarEntry(header, rel);
    if (!entry || entry.files || entry.unpacked) {
      throw new Error(`Cannot patch missing or unpacked ASAR entry: ${rel}`);
    }
    normalizedReplacements.set(rel, buf);
  }

  const packedEntries = [];
  collectPackedEntries(header, '', packedEntries);
  packedEntries.sort((a, b) => a.oldOffset - b.oldOffset);

  const srcFd = fs.openSync(asarPath, 'r');
  const tmpOut = `${targetOut}.tt.tmp.${process.pid}.${Date.now()}`;
  const outChunksDir = path.dirname(targetOut);
  fs.mkdirSync(outChunksDir, { recursive: true });
  const copyBuf = Buffer.alloc(1024 * 1024);

  const offsetMap = new Map();
  const payloadFd = fs.openSync(`${tmpOut}.payload`, 'w+');
  let cursor = 0;

  try {
    for (const item of packedEntries) {
      if (normalizedReplacements.has(item.rel)) {
        const repBuf = normalizedReplacements.get(item.rel);
        item.entry.offset = String(cursor);
        item.entry.size = repBuf.length;
        item.entry.integrity = computeIntegrity(repBuf, (item.entry.integrity && item.entry.integrity.blockSize) || ASAR_BLOCK_SIZE);
        if (repBuf.length > 0) {
          fs.writeSync(payloadFd, repBuf, 0, repBuf.length, cursor);
        }
        cursor += repBuf.length;
        continue;
      }

      const dedupKey = `${item.oldOffset}:${item.oldSize}`;
      if (offsetMap.has(dedupKey)) {
        item.entry.offset = String(offsetMap.get(dedupKey));
        continue;
      }

      const newOffset = cursor;
      offsetMap.set(dedupKey, newOffset);
      item.entry.offset = String(newOffset);

      let remaining = item.oldSize;
      let readPos = baseOffset + item.oldOffset;
      while (remaining > 0) {
        const toRead = Math.min(remaining, copyBuf.length);
        const bytesRead = fs.readSync(srcFd, copyBuf, 0, toRead, readPos);
        if (bytesRead <= 0) {
          throw new Error(`Unexpected EOF copying ${item.rel} from ASAR`);
        }
        fs.writeSync(payloadFd, copyBuf, 0, bytesRead, cursor);
        readPos += bytesRead;
        cursor += bytesRead;
        remaining -= bytesRead;
      }
    }

    const headerBuf = buildAsarHeaderBuffer(header);
    const finalFd = fs.openSync(tmpOut, 'w');
    try {
      fs.writeSync(finalFd, headerBuf, 0, headerBuf.length, 0);
      let writePos = headerBuf.length;
      let readPos = 0;
      let remaining = cursor;
      while (remaining > 0) {
        const toRead = Math.min(remaining, copyBuf.length);
        const bytesRead = fs.readSync(payloadFd, copyBuf, 0, toRead, readPos);
        if (bytesRead <= 0) {
          throw new Error('Unexpected EOF assembling ASAR payload');
        }
        fs.writeSync(finalFd, copyBuf, 0, bytesRead, writePos);
        readPos += bytesRead;
        writePos += bytesRead;
        remaining -= bytesRead;
      }
    } finally {
      fs.closeSync(finalFd);
    }
  } finally {
    fs.closeSync(srcFd);
    fs.closeSync(payloadFd);
    try { fs.unlinkSync(`${tmpOut}.payload`); } catch {}
  }

  // Verify the temp ASAR before replacing the target
  const verify = readAsarHeader(tmpOut);
  for (const [rel, expectedBuf] of normalizedReplacements.entries()) {
    const actualBuf = readAsarFile(tmpOut, rel);
    if (!actualBuf.equals(expectedBuf)) {
      try { fs.unlinkSync(tmpOut); } catch {}
      throw new Error(`ASAR integrity verification failed for ${rel}`);
    }
    const entry = lookupAsarEntry(verify.header, rel);
    if (!entry || !entry.integrity || entry.integrity.hash !== computeIntegrity(actualBuf, entry.integrity.blockSize).hash) {
      try { fs.unlinkSync(tmpOut); } catch {}
      throw new Error(`ASAR SHA256 verification failed for ${rel}`);
    }
  }

  fs.renameSync(tmpOut, targetOut);
  return {
    outputPath: targetOut,
    modified: Array.from(normalizedReplacements.keys()),
    totalFiles: packedEntries.length,
  };
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function upsertMarkedBlock(source, blockContent, beginMarker, endMarker) {
  const src = String(source || '');
  const trimmedBlock = String(blockContent || '').trim();
  const wrapped =
    trimmedBlock.startsWith(beginMarker) && trimmedBlock.endsWith(endMarker)
      ? trimmedBlock
      : `${beginMarker}\n${trimmedBlock}\n${endMarker}`;

  const re = new RegExp(`\\r?\\n?${escapeRegExp(beginMarker)}[\\s\\S]*?${escapeRegExp(endMarker)}\\r?\\n?`, 'g');
  if (re.test(src)) {
    const replaced = src.replace(re, () => `\n${wrapped}\n`);
    // Collapse accidental duplicate blocks if a corrupted file had more than one
    const allMatches = replaced.match(new RegExp(escapeRegExp(beginMarker), 'g')) || [];
    if (allMatches.length <= 1) return replaced;
    let kept = false;
    return replaced.replace(
      new RegExp(`\\r?\\n?${escapeRegExp(beginMarker)}[\\s\\S]*?${escapeRegExp(endMarker)}\\r?\\n?`, 'g'),
      (m) => {
        if (!kept) {
          kept = true;
          return m;
        }
        return '';
      }
    );
  }
  const sep = src.length === 0 ? '' : src.endsWith('\n') ? '\n' : '\n\n';
  return `${src}${sep}${wrapped}\n`;
}

function removeMarkedBlock(source, beginMarker, endMarker) {
  const src = String(source || '');
  const re = new RegExp(`(?:\\r?\\n){0,2}${escapeRegExp(beginMarker)}[\\s\\S]*?${escapeRegExp(endMarker)}(?:\\r?\\n)?`, 'g');
  const hadMatch = re.test(src);
  if (!hadMatch) return { text: src, removed: false };
  const cleaned = src.replace(
    new RegExp(`(?:\\r?\\n){0,2}${escapeRegExp(beginMarker)}[\\s\\S]*?${escapeRegExp(endMarker)}(?:\\r?\\n)?`, 'g'),
    (match, offset, whole) => {
      // Preserve single trailing newline if there was content before the block and nothing after
      const after = whole.slice(offset + match.length);
      if (offset > 0 && after.length === 0) return '\n';
      return '';
    }
  );
  return { text: cleaned, removed: true };
}

function detectMarkers(mainSource, preloadSource) {
  const main = String(mainSource || '');
  const preload = String(preloadSource || '');
  const thinkTranslateMain = main.includes(MAIN_BEGIN) && main.includes(MAIN_END);
  const thinkTranslateRenderer = preload.includes(RENDERER_BEGIN) && preload.includes(RENDERER_END);
  const agZhLiteral = main.includes('AG_ZH') || preload.includes('AG_ZH');
  const zhStartup = main.includes('Antigravity Chinese startup dialogs');
  const zhEngine = preload.includes('Antigravity 2.0 Chinese Localization Engine');
  const nekoHudMain = main.includes('GEMINI_NEKO_HUD_BEGIN') && main.includes('GEMINI_NEKO_HUD_END');
  const nekoHudRenderer = preload.includes('GEMINI_NEKO_HUD_BEGIN') && preload.includes('GEMINI_NEKO_HUD_END');

  return {
    thinkTranslateMain,
    thinkTranslateRenderer,
    thinkTranslateInstalled: thinkTranslateMain && thinkTranslateRenderer,
    thinkTranslatePartial: thinkTranslateMain !== thinkTranslateRenderer,
    agZhLiteral,
    zhStartup,
    zhEngine,
    chinesePatchDetected: agZhLiteral || zhStartup || zhEngine,
    nekoHudMain,
    nekoHudRenderer,
    nekoHudDetected: nekoHudMain || nekoHudRenderer,
  };
}

function validateJsSyntax(code, filename) {
  try {
    new vm.Script(code, { filename });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

function findAntigravityAsar(customPath) {
  if (customPath) return path.resolve(customPath);
  if (process.env.ANTIGRAVITY_ASAR) return path.resolve(process.env.ANTIGRAVITY_ASAR);

  const candidates = [];
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(
      path.join(localAppData, 'Programs', 'Antigravity', 'resources', 'app.asar'),
      path.join('C:\\Program Files', 'Antigravity', 'resources', 'app.asar'),
      path.join('C:\\Program Files (x86)', 'Antigravity', 'resources', 'app.asar')
    );
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Antigravity.app/Contents/Resources/app.asar');
  } else {
    candidates.push('/opt/Antigravity/resources/app.asar', '/usr/lib/antigravity/resources/app.asar');
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

function isSamePath(a, b) {
  if (!a || !b) return false;
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function isAntigravityRunning() {
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq Antigravity.exe', '/NH'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
      return /Antigravity\.exe/i.test(out);
    } catch {
      return false;
    }
  }
  try {
    const out = execFileSync('pgrep', ['-i', 'antigravity'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.trim().length > 0;
  } catch {
    return false;
  }
}

function loadPatchSources() {
  const mainBlock = fs.readFileSync(path.join(PATCH_DIR, 'main_bridge.js'), 'utf8');
  const rendererBlock = fs.readFileSync(path.join(PATCH_DIR, 'inject_renderer.js'), 'utf8');
  return { mainBlock, rendererBlock };
}

function isSafePathToMutate(asarPath, realAsarPath) {
  if (!isSamePath(asarPath, realAsarPath)) return true;
  return !isAntigravityRunning();
}

function copyTreeFiltered(src, dest, isRoot, stats) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const name of fs.readdirSync(src)) {
      if (SYNC_EXCLUDE_NAMES.has(name)) {
        stats.skipped.push(name);
        continue;
      }
      if (name.endsWith('.bak') || name.endsWith('.tmp')) {
        stats.skipped.push(name);
        continue;
      }
      copyTreeFiltered(path.join(src, name), path.join(dest, name), false, stats);
    }
    return;
  }

  const baseName = path.basename(src);
  if (isRoot === false && PRESERVE_USER_FILES.has(baseName) && fs.existsSync(dest)) {
    stats.preserved.push(dest);
    return;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  stats.copied.push(dest);
}

function syncPlugin(options = {}) {
  const sourceDir = path.resolve(options.sourceDir || REPO_ROOT);
  const targetDir = path.resolve(options.targetDir || DEFAULT_PLUGIN_DIR);
  const dryRun = Boolean(options.dryRun);
  const stats = {
    sourceDir,
    targetDir,
    dryRun,
    copied: [],
    preserved: [],
    skipped: [],
    missing: [],
  };

  if (!dryRun) {
    fs.mkdirSync(targetDir, { recursive: true });
  }

  for (const rel of SYNC_ENTRIES) {
    const src = path.join(sourceDir, rel);
    const dst = path.join(targetDir, rel);
    if (!fs.existsSync(src)) {
      stats.missing.push(rel);
      continue;
    }
    if (dryRun) {
      stats.copied.push(dst);
      continue;
    }
    if (PRESERVE_USER_FILES.has(path.basename(dst)) && fs.existsSync(dst)) {
      stats.preserved.push(dst);
      continue;
    }
    copyTreeFiltered(src, dst, rel === 'plugin.json', stats);
  }

  return stats;
}

function checkStatus(asarPath, pluginDir = DEFAULT_PLUGIN_DIR) {
  const running = isAntigravityRunning();
  const exists = fs.existsSync(asarPath);
  const pluginExists = fs.existsSync(path.join(pluginDir, 'plugin.json'));
  const configExists = fs.existsSync(path.join(pluginDir, 'config.json'));
  const runtimePtrExists = fs.existsSync(path.join(pluginDir, 'runtime_server.json'));
  const bakExists = fs.existsSync(`${asarPath}.tt.bak`);
  const origBakExists = fs.existsSync(`${asarPath}.bak`);

  const report = {
    nodeVersion: process.version,
    platform: process.platform,
    asarPath,
    asarExists: exists,
    asarSize: exists ? fs.statSync(asarPath).size : 0,
    antigravityRunning: running,
    pluginDir,
    pluginSynced: pluginExists,
    configExists,
    runtimeServerJsonExists: runtimePtrExists,
    ttBackupExists: bakExists,
    origBackupExists: origBakExists,
    markers: null,
    integrity: null,
  };

  if (exists) {
    const { header } = readAsarHeader(asarPath);
    const mainBuf = readAsarFile(asarPath, TARGET_MAIN);
    const preloadBuf = readAsarFile(asarPath, TARGET_PRELOAD);
    const mainEntry = lookupAsarEntry(header, TARGET_MAIN);
    const preloadEntry = lookupAsarEntry(header, TARGET_PRELOAD);
    report.markers = detectMarkers(mainBuf.toString('utf8'), preloadBuf.toString('utf8'));
    report.integrity = {
      mainOk:
        Boolean(mainEntry && mainEntry.integrity) &&
        computeIntegrity(mainBuf, mainEntry.integrity.blockSize).hash === mainEntry.integrity.hash,
      preloadOk:
        Boolean(preloadEntry && preloadEntry.integrity) &&
        computeIntegrity(preloadBuf, preloadEntry.integrity.blockSize).hash === preloadEntry.integrity.hash,
    };
  }

  return report;
}

function doctor(asarPath, pluginDir = DEFAULT_PLUGIN_DIR) {
  const status = checkStatus(asarPath, pluginDir);
  const checks = [];

  checks.push({
    name: 'node',
    ok: Number(process.versions.node.split('.')[0]) >= 18,
    detail: process.version,
  });
  checks.push({
    name: 'asar_exists',
    ok: status.asarExists,
    detail: status.asarPath,
  });
  checks.push({
    name: 'asar_integrity',
    ok: Boolean(status.integrity && status.integrity.mainOk && status.integrity.preloadOk),
    detail: status.integrity
      ? `main=${status.integrity.mainOk ? 'OK' : 'MISMATCH'}, preload=${status.integrity.preloadOk ? 'OK' : 'MISMATCH'}`
      : 'unavailable',
  });

  if (status.asarExists) {
    const mainSrc = readAsarFile(asarPath, TARGET_MAIN).toString('utf8');
    const preloadSrc = readAsarFile(asarPath, TARGET_PRELOAD).toString('utf8');
    const mainSyn = validateJsSyntax(mainSrc, TARGET_MAIN);
    const preloadSyn = validateJsSyntax(preloadSrc, TARGET_PRELOAD);
    checks.push({ name: 'syntax_main', ok: mainSyn.ok, detail: mainSyn.ok ? 'OK' : mainSyn.error });
    checks.push({ name: 'syntax_preload', ok: preloadSyn.ok, detail: preloadSyn.ok ? 'OK' : preloadSyn.error });
  }

  const { mainBlock, rendererBlock } = loadPatchSources();
  const patchMainSyn = validateJsSyntax(mainBlock, 'patch/main_bridge.js');
  const patchRendererSyn = validateJsSyntax(rendererBlock, 'patch/inject_renderer.js');
  checks.push({ name: 'patch_main_syntax', ok: patchMainSyn.ok, detail: patchMainSyn.ok ? 'OK' : patchMainSyn.error });
  checks.push({ name: 'patch_renderer_syntax', ok: patchRendererSyn.ok, detail: patchRendererSyn.ok ? 'OK' : patchRendererSyn.error });

  checks.push({
    name: 'plugin_synced',
    ok: status.pluginSynced,
    detail: status.pluginSynced ? status.pluginDir : `未同步（可运行 --sync-plugin）：${status.pluginDir}`,
  });

  if (status.configExists) {
    try {
      JSON.parse(fs.readFileSync(path.join(pluginDir, 'config.json'), 'utf8'));
      checks.push({ name: 'config_json', ok: true, detail: 'valid JSON' });
    } catch (err) {
      checks.push({ name: 'config_json', ok: false, detail: String(err.message || err) });
    }
  } else {
    checks.push({ name: 'config_json', ok: true, detail: '未创建（将使用默认配置）' });
  }

  return { status, checks, ok: checks.every((c) => c.ok || c.name === 'plugin_synced') };
}

function installPatch(asarPath, options = {}) {
  const dryRun = Boolean(options.dryRun);
  const realAsar = findAntigravityAsar();
  if (!dryRun && !isSafePathToMutate(asarPath, realAsar)) {
    const err = new Error('检测到 Antigravity 正在运行，请先关闭 Antigravity 后再运行本脚本（绝不强杀进程）。');
    err.code = 'ANTIGRAVITY_RUNNING';
    throw err;
  }
  if (!fs.existsSync(asarPath)) {
    throw new Error(`未找到 app.asar：${asarPath}`);
  }

  const { mainBlock, rendererBlock } = loadPatchSources();
  const mainOrig = readAsarFile(asarPath, TARGET_MAIN).toString('utf8');
  const preloadOrig = readAsarFile(asarPath, TARGET_PRELOAD).toString('utf8');

  const mainPatched = upsertMarkedBlock(mainOrig, mainBlock, MAIN_BEGIN, MAIN_END);
  const preloadPatched = upsertMarkedBlock(preloadOrig, rendererBlock, RENDERER_BEGIN, RENDERER_END);

  const mainSyn = validateJsSyntax(mainPatched, TARGET_MAIN);
  if (!mainSyn.ok) throw new Error(`Patched ${TARGET_MAIN} syntax error: ${mainSyn.error}`);
  const preloadSyn = validateJsSyntax(preloadPatched, TARGET_PRELOAD);
  if (!preloadSyn.ok) throw new Error(`Patched ${TARGET_PRELOAD} syntax error: ${preloadSyn.error}`);

  const mainChanged = mainPatched !== mainOrig;
  const preloadChanged = preloadPatched !== preloadOrig;

  const backupPath = `${asarPath}.tt.bak`;
  let backupCreated = false;
  if (!dryRun && (mainChanged || preloadChanged)) {
    if (!fs.existsSync(backupPath)) {
      fs.copyFileSync(asarPath, backupPath);
      backupCreated = true;
    }
    patchAsarFiles(asarPath, {
      [TARGET_MAIN]: Buffer.from(mainPatched, 'utf8'),
      [TARGET_PRELOAD]: Buffer.from(preloadPatched, 'utf8'),
    });
  }

  return {
    asarPath,
    dryRun,
    mainChanged,
    preloadChanged,
    backupPath,
    backupCreated,
    markersAfter: detectMarkers(mainPatched, preloadPatched),
  };
}

function uninstallPatch(asarPath, options = {}) {
  const dryRun = Boolean(options.dryRun);
  const realAsar = findAntigravityAsar();
  if (!dryRun && !isSafePathToMutate(asarPath, realAsar)) {
    const err = new Error('检测到 Antigravity 正在运行，请先关闭 Antigravity 后再运行本脚本（绝不强杀进程）。');
    err.code = 'ANTIGRAVITY_RUNNING';
    throw err;
  }
  if (!fs.existsSync(asarPath)) {
    throw new Error(`未找到 app.asar：${asarPath}`);
  }

  const mainOrig = readAsarFile(asarPath, TARGET_MAIN).toString('utf8');
  const preloadOrig = readAsarFile(asarPath, TARGET_PRELOAD).toString('utf8');

  const mainRes = removeMarkedBlock(mainOrig, MAIN_BEGIN, MAIN_END);
  const preloadRes = removeMarkedBlock(preloadOrig, RENDERER_BEGIN, RENDERER_END);

  if (mainRes.removed || preloadRes.removed) {
    const mainSyn = validateJsSyntax(mainRes.text, TARGET_MAIN);
    if (!mainSyn.ok) throw new Error(`Uninstalled ${TARGET_MAIN} syntax error: ${mainSyn.error}`);
    const preloadSyn = validateJsSyntax(preloadRes.text, TARGET_PRELOAD);
    if (!preloadSyn.ok) throw new Error(`Uninstalled ${TARGET_PRELOAD} syntax error: ${preloadSyn.error}`);

    if (!dryRun) {
      patchAsarFiles(asarPath, {
        [TARGET_MAIN]: Buffer.from(mainRes.text, 'utf8'),
        [TARGET_PRELOAD]: Buffer.from(preloadRes.text, 'utf8'),
      });
    }
  }

  return {
    asarPath,
    dryRun,
    mainRemoved: mainRes.removed,
    preloadRemoved: preloadRes.removed,
    markersAfter: detectMarkers(mainRes.text, preloadRes.text),
  };
}

function parseArgs(argv) {
  const opts = {
    check: false,
    doctor: false,
    install: false,
    uninstall: false,
    syncPlugin: false,
    dryRun: false,
    json: false,
    asar: null,
    pluginDir: DEFAULT_PLUGIN_DIR,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--check') opts.check = true;
    else if (a === '--doctor') opts.doctor = true;
    else if (a === '--install') opts.install = true;
    else if (a === '--uninstall') opts.uninstall = true;
    else if (a === '--sync-plugin') opts.syncPlugin = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--asar' && argv[i + 1]) opts.asar = argv[++i];
    else if (a === '--plugin-dir' && argv[i + 1]) opts.pluginDir = path.resolve(argv[++i]);
    else if (a === '--help' || a === '-h') opts.help = true;
  }
  if (!opts.check && !opts.doctor && !opts.install && !opts.uninstall && !opts.syncPlugin && !opts.help) {
    opts.check = true;
  }
  return opts;
}

function formatStatus(status) {
  const lines = [
    '=== 思译 · ThinkTranslate 补丁状态 ===',
    `Node 版本: ${status.nodeVersion}`,
    `app.asar: ${status.asarPath} (${status.asarExists ? `${status.asarSize} B` : '未找到'})`,
    `Antigravity 运行中: ${status.antigravityRunning ? '是（修改真实 app.asar 前请先关闭）' : '否'}`,
    `插件目录同步: ${status.pluginSynced ? '已同步' : '未同步'} -> ${status.pluginDir}`,
    `用户配置 config.json: ${status.configExists ? '存在' : '尚未创建（默认配置）'}`,
    `Sidecar runtime_server.json: ${status.runtimeServerJsonExists ? '存在' : '未运行或未生成'}`,
    `思译备份 (.tt.bak): ${status.ttBackupExists ? '存在' : '无'} | 原版备份 (.bak): ${status.origBackupExists ? '存在' : '无'}`,
  ];
  if (status.markers) {
    const m = status.markers;
    lines.push(
      `THINK_TRANSLATE 注入: ${m.thinkTranslateInstalled ? '已安装 (main + renderer)' : m.thinkTranslatePartial ? '部分注入 (需修复)' : '未安装'}`,
      `中文汉化共存 (AG_ZH / 中文引擎): ${m.chinesePatchDetected ? `已检测到 (${[m.agZhLiteral && 'AG_ZH', m.zhStartup && '启动汉化', m.zhEngine && '2.0汉化引擎'].filter(Boolean).join(', ')})` : '未检测到'}`,
      `猫娘挂件共存 (GEMINI_NEKO_HUD): ${m.nekoHudDetected ? `已检测到 (${[m.nekoHudMain && 'main', m.nekoHudRenderer && 'renderer'].filter(Boolean).join(' + ')})` : '未检测到'}`
    );
  }
  if (status.integrity) {
    lines.push(
      `ASAR 完整性校验: main=${status.integrity.mainOk ? 'OK' : '不匹配'}, preload=${status.integrity.preloadOk ? 'OK' : '不匹配'}`
    );
  }
  return lines.join('\n');
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      '用法: node setup.cjs [--check|--doctor|--install|--uninstall|--sync-plugin] [--asar <path>] [--plugin-dir <dir>] [--dry-run] [--json]'
    );
    return;
  }

  const asarPath = findAntigravityAsar(opts.asar);
  const out = {};

  try {
    if (opts.syncPlugin) {
      const res = syncPlugin({ targetDir: opts.pluginDir, dryRun: opts.dryRun });
      out.syncPlugin = res;
      if (!opts.json) {
        console.log(
          `${res.dryRun ? '[DRY-RUN] ' : ''}插件同步完成 -> ${res.targetDir} (复制 ${res.copied.length} 项，保留用户文件 ${res.preserved.length} 项)`
        );
      }
    }

    if (opts.install) {
      const res = installPatch(asarPath, { dryRun: opts.dryRun });
      out.install = res;
      if (!opts.json) {
        console.log(
          `${res.dryRun ? '[DRY-RUN] ' : ''}补丁安装完成：mainChanged=${res.mainChanged}, preloadChanged=${res.preloadChanged}${res.backupCreated ? `, 已备份至 ${res.backupPath}` : ''}`
        );
        console.log(
          `共存确认：中文汉化=${res.markersAfter.chinesePatchDetected ? '完好保留' : '无'}, GEMINI_NEKO_HUD=${res.markersAfter.nekoHudDetected ? '完好保留' : '无'}`
        );
      }
    }

    if (opts.uninstall) {
      const res = uninstallPatch(asarPath, { dryRun: opts.dryRun });
      out.uninstall = res;
      if (!opts.json) {
        console.log(
          `${res.dryRun ? '[DRY-RUN] ' : ''}已剥离思译补丁区块：mainRemoved=${res.mainRemoved}, preloadRemoved=${res.preloadRemoved}（保留其他所有补丁与备份）`
        );
        console.log(
          `共存确认：中文汉化=${res.markersAfter.chinesePatchDetected ? '完好保留' : '无'}, GEMINI_NEKO_HUD=${res.markersAfter.nekoHudDetected ? '完好保留' : '无'}`
        );
      }
    }

    if (opts.doctor) {
      const res = doctor(asarPath, opts.pluginDir);
      out.doctor = res;
      if (!opts.json) {
        console.log(formatStatus(res.status));
        console.log('\n--- 诊断项 ---');
        for (const c of res.checks) {
          console.log(`[${c.ok ? 'OK' : 'WARN'}] ${c.name}: ${c.detail}`);
        }
      }
    } else if (opts.check) {
      const status = checkStatus(asarPath, opts.pluginDir);
      out.check = status;
      if (!opts.json) console.log(formatStatus(status));
    }

    if (opts.json) {
      console.log(JSON.stringify({ ok: true, ...out }, null, 2));
    }
  } catch (err) {
    if (opts.json) {
      console.log(JSON.stringify({ ok: false, error: err.message, code: err.code || 'ERROR' }, null, 2));
    } else {
      console.error(`[ThinkTranslate] 错误：${err.message}`);
    }
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  MAIN_BEGIN,
  MAIN_END,
  RENDERER_BEGIN,
  RENDERER_END,
  TARGET_MAIN,
  TARGET_PRELOAD,
  ASAR_BLOCK_SIZE,
  computeIntegrity,
  buildAsarHeaderBuffer,
  readAsarHeader,
  readAsarFile,
  patchAsarFiles,
  upsertMarkedBlock,
  removeMarkedBlock,
  detectMarkers,
  validateJsSyntax,
  findAntigravityAsar,
  isAntigravityRunning,
  syncPlugin,
  checkStatus,
  doctor,
  installPatch,
  uninstallPatch,
};
