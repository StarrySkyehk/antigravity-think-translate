'use strict';

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { URL } = require('node:url');

const ROOT_DIR = path.resolve(__dirname, '..', '..');
const LIB_DIR = path.join(ROOT_DIR, 'lib');
const UI_HTML_PATH = path.join(__dirname, 'ui.html');

const {
  SUPPORTED_LANGS,
  SUPPORTED_PROVIDERS,
  SUPPORTED_VIEW_MODES,
  getDefaultDataDir,
  atomicWriteJsonSync,
} = require(path.join(LIB_DIR, 'config.cjs'));
const { createTranslator } = require(path.join(LIB_DIR, 'translator.cjs'));

const VERSION = '0.1.0';
const BIND_HOST = '127.0.0.1';
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_BATCH_ITEMS = 100;
const LS_TIMEOUT_MS = 8000;
const UUID_SAFE_RE = /^[0-9a-zA-Z_-]{8,128}$/;

function parseAllowedOrigin(origin) {
  if (!origin || typeof origin !== 'string' || origin === 'null') {
    return { allowed: true, value: origin === 'null' ? 'null' : '' };
  }
  try {
    const parsed = new URL(origin);
    const host = (parsed.hostname || '').toLowerCase();
    const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
    const isHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:';
    if (isLoopback && isHttp) {
      return { allowed: true, value: origin };
    }
  } catch {
    // malformed origin -> reject
  }
  return { allowed: false, value: '' };
}

function setSecurityHeaders(res, originCheck) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  if (originCheck && originCheck.allowed && originCheck.value) {
    res.setHeader('Access-Control-Allow-Origin', originCheck.value);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Sidecar-Token, X-Codeium-Sidecar-Token');
  }
}

function sendJson(res, statusCode, payload, originCheck) {
  setSecurityHeaders(res, originCheck);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, { 'Content-Length': Buffer.byteLength(body, 'utf8') });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        settled = true;
        const err = new Error('Request body too large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (total === 0) {
        resolve({});
        return;
      }
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('JSON body must be an object');
          err.statusCode = 400;
          reject(err);
          return;
        }
        resolve(parsed);
      } catch {
        const err = new Error('Invalid JSON body');
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function getRuntimeServerPath(dataDir) {
  return path.join(dataDir, 'runtime_server.json');
}

function writeRuntimeServerFile(dataDir, port) {
  const filePath = getRuntimeServerPath(dataDir);
  const payload = {
    port,
    pid: process.pid,
    updatedAt: new Date().toISOString(),
    url: `http://${BIND_HOST}:${port}`,
  };
  atomicWriteJsonSync(filePath, payload);
  return filePath;
}

function cleanupRuntimeServerFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (raw && raw.pid === process.pid) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // ignore cleanup error
  }
}

function discoverAsarPath() {
  if (process.env.THINK_TRANSLATE_ASAR_PATH) {
    return path.resolve(process.env.THINK_TRANSLATE_ASAR_PATH);
  }
  const candidates = [];
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Antigravity', 'resources', 'app.asar'));
  }
  if (process.env.ProgramFiles) {
    candidates.push(path.join(process.env.ProgramFiles, 'Antigravity', 'resources', 'app.asar'));
  }
  if (process.env['ProgramFiles(x86)']) {
    candidates.push(path.join(process.env['ProgramFiles(x86)'], 'Antigravity', 'resources', 'app.asar'));
  }
  candidates.push(path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Antigravity', 'resources', 'app.asar'));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0] || '';
}

function readAsarEntryText(fd, header, baseOffset, entryPath) {
  const parts = entryPath.split('/').filter(Boolean);
  let node = header;
  for (const part of parts) {
    if (!node || !node.files || !Object.prototype.hasOwnProperty.call(node.files, part)) {
      return null;
    }
    node = node.files[part];
  }
  if (!node || node.files || node.unpacked) return null;
  const size = Number(node.size);
  const offset = Number(node.offset);
  if (!Number.isFinite(size) || !Number.isFinite(offset) || size < 0 || offset < 0) {
    return null;
  }
  const buf = Buffer.alloc(size);
  const bytesRead = fs.readSync(fd, buf, 0, size, baseOffset + offset);
  return buf.subarray(0, bytesRead).toString('utf8');
}

function readAsarStatus() {
  const asarPath = discoverAsarPath();
  const patchBatPath = path.join(ROOT_DIR, 'patch', '双击安装翻译补丁.bat');
  const uninstallBatPath = path.join(ROOT_DIR, 'patch', '卸载还原.bat');
  const result = {
    ok: true,
    found: false,
    asarPath,
    sizeBytes: 0,
    modifiedAt: null,
    backupExists: false,
    ttBackupExists: false,
    patchBatExists: fs.existsSync(patchBatPath),
    patchBatPath,
    uninstallBatPath,
    markers: {
      thinkTranslateMain: false,
      thinkTranslateRenderer: false,
      agZhLiteral: false,
      agZhMainStartup: false,
      agZhPreloadEngine: false,
      agZhDetected: false,
      geminiNekoHudMain: false,
      geminiNekoHudRenderer: false,
      geminiNekoHudDetected: false,
    },
    summary: {
      thinkTranslateInstalled: false,
      coexistsWithAgZh: false,
      coexistsWithNekoHud: false,
    },
    error: null,
  };

  if (!asarPath || !fs.existsSync(asarPath)) {
    result.error = '未在本机默认路径找到 Antigravity app.asar';
    return result;
  }

  let fd = null;
  try {
    const stat = fs.statSync(asarPath);
    result.found = true;
    result.sizeBytes = stat.size;
    result.modifiedAt = stat.mtime.toISOString();
    result.backupExists = fs.existsSync(`${asarPath}.bak`);
    result.ttBackupExists = fs.existsSync(`${asarPath}.tt.bak`);

    fd = fs.openSync(asarPath, 'r');
    const prefix = Buffer.alloc(16);
    fs.readSync(fd, prefix, 0, 16, 0);
    const headerPayloadSize = prefix.readUInt32LE(4);
    const jsonSize = prefix.readUInt32LE(12);
    const baseOffset = 8 + headerPayloadSize;

    if (jsonSize <= 0 || jsonSize > 32 * 1024 * 1024 || baseOffset >= stat.size) {
      result.error = 'app.asar 头部格式异常';
      return result;
    }

    const headerBuf = Buffer.alloc(jsonSize);
    fs.readSync(fd, headerBuf, 0, jsonSize, 16);
    const header = JSON.parse(headerBuf.toString('utf8'));

    const mainText = readAsarEntryText(fd, header, baseOffset, 'dist/main.js') || '';
    const preloadText = readAsarEntryText(fd, header, baseOffset, 'dist/preload.js') || '';

    const m = result.markers;
    m.thinkTranslateMain = mainText.includes('THINK_TRANSLATE_MAIN_BEGIN');
    m.thinkTranslateRenderer = preloadText.includes('THINK_TRANSLATE_RENDERER_BEGIN');
    m.agZhLiteral = mainText.includes('AG_ZH') || preloadText.includes('AG_ZH');
    m.agZhMainStartup = mainText.includes('Antigravity Chinese startup dialogs');
    m.agZhPreloadEngine = preloadText.includes('Antigravity 2.0 Chinese Localization Engine');
    m.agZhDetected = m.agZhLiteral || m.agZhMainStartup || m.agZhPreloadEngine;
    m.geminiNekoHudMain = mainText.includes('GEMINI_NEKO_HUD_BEGIN');
    m.geminiNekoHudRenderer = preloadText.includes('GEMINI_NEKO_HUD_BEGIN');
    m.geminiNekoHudDetected = m.geminiNekoHudMain || m.geminiNekoHudRenderer;

    result.summary.thinkTranslateInstalled = m.thinkTranslateMain && m.thinkTranslateRenderer;
    result.summary.coexistsWithAgZh = m.agZhDetected;
    result.summary.coexistsWithNekoHud = m.geminiNekoHudDetected;
  } catch (err) {
    result.error = err && err.message ? err.message : '读取 app.asar 失败';
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }

  return result;
}

function getLsConfig() {
  const rawAddr = (process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const token = (process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!rawAddr || !token) {
    return { configured: false, baseUrl: '', token: '' };
  }
  const normalized = /^https?:\/\//i.test(rawAddr) ? rawAddr : `http://${rawAddr}`;
  return {
    configured: true,
    baseUrl: normalized.replace(/\/+$/, ''),
    token,
  };
}

function isLoopbackHost(hostname) {
  const h = (hostname || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

function callLsRpcOnce(baseUrl, token, method, payload) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(`/exa.language_server_pb.LanguageServerService/${method}`, `${baseUrl}/`);
    } catch {
      reject(new Error('Invalid ANTIGRAVITY_LS_ADDRESS'));
      return;
    }
    if (!isLoopbackHost(target.hostname)) {
      reject(new Error('Refusing non-loopback LS address'));
      return;
    }

    const body = JSON.stringify(payload || {});
    const isHttps = target.protocol === 'https:';
    const mod = isHttps ? https : http;
    const req = mod.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (isHttps ? 443 : 80),
        path: target.pathname + target.search,
        method: 'POST',
        timeout: LS_TIMEOUT_MS,
        rejectUnauthorized: false,
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': token,
          'Content-Length': Buffer.byteLength(body, 'utf8'),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              resolve(text ? JSON.parse(text) : {});
            } catch {
              reject(new Error(`LS RPC ${method} returned invalid JSON`));
            }
            return;
          }
          const err = new Error(`LS RPC ${method} HTTP ${res.statusCode}`);
          err.statusCode = res.statusCode;
          reject(err);
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`LS RPC ${method} timed out`));
    });
    req.on('error', (err) => reject(err));
    req.write(body);
    req.end();
  });
}

async function callLsRpc(method, payload) {
  const cfg = getLsConfig();
  if (!cfg.configured) {
    const err = new Error('未检测到 ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN 环境变量');
    err.code = 'LS_NOT_CONFIGURED';
    throw err;
  }
  try {
    return await callLsRpcOnce(cfg.baseUrl, cfg.token, method, payload);
  } catch (err) {
    // If raw address defaulted to http:// and failed before HTTP response, retry https:// once.
    if (!/^https?:\/\//i.test((process.env.ANTIGRAVITY_LS_ADDRESS || '').trim()) && !err.statusCode) {
      const httpsBase = cfg.baseUrl.replace(/^http:\/\//i, 'https://');
      return callLsRpcOnce(httpsBase, cfg.token, method, payload);
    }
    throw err;
  }
}

function formatWorkspaceName(workspaces) {
  if (!Array.isArray(workspaces) || workspaces.length === 0) return '';
  const first = workspaces[0];
  const raw =
    typeof first === 'string'
      ? first
      : first?.workspaceFolderAbsoluteUri || first?.uri || first?.path || '';
  if (!raw) return '';
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw.replace(/^file:\/\/\//i, ''));
  } catch {
    decoded = raw.replace(/^file:\/\/\//i, '');
  }
  const clean = decoded.replace(/[\\/]+$/, '');
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || clean;
}

function toTimestampMs(val) {
  if (!val) return 0;
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  const ms = Date.parse(String(val));
  return Number.isFinite(ms) ? ms : 0;
}

function normalizeTrajectories(rpcResponse) {
  const summaries =
    rpcResponse && rpcResponse.trajectorySummaries && typeof rpcResponse.trajectorySummaries === 'object'
      ? rpcResponse.trajectorySummaries
      : {};
  const list = [];
  for (const [cascadeId, summary] of Object.entries(summaries)) {
    if (!summary || typeof summary !== 'object') continue;
    const meta = summary.trajectoryMetadata || {};
    list.push({
      cascadeId,
      stepCount: Number(summary.stepCount) || 0,
      status: summary.status || '',
      createdTime: summary.createdTime || null,
      lastModifiedTime: summary.lastModifiedTime || null,
      workspaceName: formatWorkspaceName(summary.workspaces),
      notFullyIdle: Boolean(summary.notFullyIdle),
      hasActivity: Boolean(summary.hasActivity),
      backgroundTaskCount: Number(summary.backgroundTaskCount) || 0,
      killed: Boolean(summary.killed),
      trajectoryType: summary.trajectoryType || '',
      isSubagent: Boolean(meta.parentConversationId && meta.parentConversationId !== cascadeId),
      parentConversationId: meta.parentConversationId || null,
    });
  }
  list.sort((a, b) => {
    const dt = toTimestampMs(b.lastModifiedTime) - toTimestampMs(a.lastModifiedTime);
    if (dt !== 0) return dt;
    return b.stepCount - a.stepCount;
  });
  return list;
}

function extractThinkingItems(rpcResponse) {
  const steps = Array.isArray(rpcResponse?.trajectory?.steps) ? rpcResponse.trajectory.steps : [];
  const items = [];
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (!step || step.type !== 'CORTEX_STEP_TYPE_PLANNER_RESPONSE') continue;
    const pr = step.plannerResponse;
    const thinking = typeof pr?.thinking === 'string' ? pr.thinking : '';
    if (!thinking.trim()) continue;
    const status = String(step.status || '');
    const isStreaming =
      /RUNNING|STREAMING|IN_PROGRESS|GENERATING/i.test(status) ||
      (!pr?.thinkingDuration && i === steps.length - 1 && /RUNNING|ACTIVE/i.test(String(rpcResponse?.status || '')));
    items.push({
      index: items.length,
      stepIndex: i,
      thinking,
      thinkingDuration: pr?.thinkingDuration || null,
      thinkingOutputTokens: Number(step?.metadata?.modelUsage?.thinkingOutputTokens) || 0,
      createdAt: step?.metadata?.createdAt || step?.metadata?.startedAt || step?.createdAt || null,
      status,
      isStreaming,
    });
  }
  return items;
}

function createServer(options = {}) {
  const dataDir = options.dataDir ? path.resolve(options.dataDir) : getDefaultDataDir();
  const translator =
    options.translator ||
    createTranslator({
      dataDir,
      persistCache: options.persistCache !== undefined ? options.persistCache : true,
    });
  const startedAt = Date.now();
  let runtimeServerFile = null;
  let boundPort = 0;

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${BIND_HOST}:${boundPort || 80}`);
    const pathname = reqUrl.pathname;
    const method = (req.method || 'GET').toUpperCase();
    const originHeader = req.headers.origin;
    const originCheck = parseAllowedOrigin(originHeader);

    if (!originCheck.allowed) {
      sendJson(res, 403, { ok: false, error: 'Origin not allowed' }, { allowed: false, value: '' });
      return;
    }

    if (method === 'OPTIONS') {
      setSecurityHeaders(res, originCheck);
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      // Static UI
      if ((pathname === '/' || pathname === '/ui.html') && method === 'GET') {
        if (!fs.existsSync(UI_HTML_PATH)) {
          sendJson(res, 404, { ok: false, error: 'ui.html not found' }, originCheck);
          return;
        }
        const html = fs.readFileSync(UI_HTML_PATH, 'utf8');
        setSecurityHeaders(res, originCheck);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.writeHead(200, { 'Content-Length': Buffer.byteLength(html, 'utf8') });
        res.end(html);
        return;
      }

      // Health
      if (pathname === '/healthz' && method === 'GET') {
        const lsCfg = getLsConfig();
        sendJson(
          res,
          200,
          {
            ok: true,
            service: 'think-translate',
            version: VERSION,
            port: boundPort,
            pid: process.pid,
            uptimeMs: Date.now() - startedAt,
            lsConfigured: lsCfg.configured,
            timestamp: new Date().toISOString(),
          },
          originCheck
        );
        return;
      }

      // Config
      if (pathname === '/api/config' && method === 'GET') {
        sendJson(
          res,
          200,
          {
            ok: true,
            config: translator.getRedactedConfig(),
            supportedLangs: SUPPORTED_LANGS,
            supportedProviders: SUPPORTED_PROVIDERS,
            supportedViewModes: SUPPORTED_VIEW_MODES,
          },
          originCheck
        );
        return;
      }

      if (pathname === '/api/config' && method === 'POST') {
        const body = await readJsonBody(req);
        const updated = translator.updateConfig(body);
        sendJson(
          res,
          200,
          {
            ok: true,
            config: updated,
          },
          originCheck
        );
        return;
      }

      // Translate single
      if (pathname === '/api/translate' && method === 'POST') {
        const body = await readJsonBody(req);
        if (typeof body.text !== 'string') {
          sendJson(res, 400, { ok: false, error: 'text must be a string' }, originCheck);
          return;
        }
        const result = await translator.translate(body.text, {
          targetLang: body.targetLang,
          sourceLang: body.sourceLang,
          provider: body.provider,
          force: Boolean(body.force),
          protectCode: body.protectCode,
          protectCli: body.protectCli,
          timeoutMs: body.timeoutMs,
          allowFallback: body.allowFallback,
          enabled: body.force ? true : body.enabled,
        });
        sendJson(res, 200, result, originCheck);
        return;
      }

      // Translate batch
      if (pathname === '/api/translate/batch' && method === 'POST') {
        const body = await readJsonBody(req);
        if (!Array.isArray(body.items)) {
          sendJson(res, 400, { ok: false, error: 'items must be an array' }, originCheck);
          return;
        }
        if (body.items.length > MAX_BATCH_ITEMS) {
          sendJson(res, 400, { ok: false, error: `items exceeds limit (${MAX_BATCH_ITEMS})` }, originCheck);
          return;
        }
        const result = await translator.translateBatch(body.items, {
          concurrency: body.concurrency,
          targetLang: body.targetLang,
          sourceLang: body.sourceLang,
          provider: body.provider,
          force: Boolean(body.force),
          protectCode: body.protectCode,
          protectCli: body.protectCli,
          timeoutMs: body.timeoutMs,
          allowFallback: body.allowFallback,
          enabled: body.force ? true : body.enabled,
        });
        sendJson(res, 200, result, originCheck);
        return;
      }

      // Provider test (does not mutate saved config; reuses saved apiKey if omitted/masked)
      if (pathname === '/api/providers/test' && method === 'POST') {
        const body = await readJsonBody(req);
        const saved = translator.getConfig();
        const provider = typeof body.provider === 'string' ? body.provider.trim().toLowerCase() : saved.provider;
        if (!SUPPORTED_PROVIDERS.includes(provider)) {
          sendJson(res, 400, { ok: false, error: `Unsupported provider: ${provider}` }, originCheck);
          return;
        }

        let tempTranslator = null;
        try {
          let activeTranslator = translator;
          if (body.llm && typeof body.llm === 'object') {
            const incomingKey = typeof body.llm.apiKey === 'string' ? body.llm.apiKey.trim() : '';
            const isPlaceholder =
              !incomingKey ||
              incomingKey === '__KEEP__' ||
              incomingKey === '[REDACTED]' ||
              /^\*{3,}/.test(incomingKey) ||
              incomingKey.includes('••••');
            tempTranslator = createTranslator({
              persistCache: false,
              config: {
                ...saved,
                llm: {
                  baseUrl: body.llm.baseUrl || saved.llm.baseUrl,
                  model: body.llm.model || saved.llm.model,
                  temperature: body.llm.temperature !== undefined ? body.llm.temperature : saved.llm.temperature,
                  apiKey: isPlaceholder ? saved.llm.apiKey : incomingKey,
                },
              },
            });
            activeTranslator = tempTranslator;
          }

          const testResult = await activeTranslator.testProvider(provider, {
            targetLang: body.targetLang || saved.targetLang,
            sourceLang: body.sourceLang || saved.sourceLang,
            timeoutMs: body.timeoutMs || saved.timeoutMs,
          });
          sendJson(res, 200, testResult, originCheck);
        } finally {
          if (tempTranslator) tempTranslator.dispose();
        }
        return;
      }

      // Cache stats / clear
      if (pathname === '/api/cache/stats' && method === 'GET') {
        sendJson(res, 200, { ok: true, stats: translator.getCacheStats() }, originCheck);
        return;
      }

      if (pathname === '/api/cache/clear' && method === 'POST') {
        sendJson(res, 200, { ok: true, stats: translator.clearCache() }, originCheck);
        return;
      }

      // Patch status (read-only)
      if (pathname === '/api/patch/status' && method === 'GET') {
        sendJson(res, 200, readAsarStatus(), originCheck);
        return;
      }

      // LS read-only trajectories
      if (pathname === '/api/ls/trajectories' && method === 'GET') {
        const lsCfg = getLsConfig();
        if (!lsCfg.configured) {
          sendJson(
            res,
            200,
            {
              ok: false,
              configured: false,
              error: '当前进程未注入 Antigravity LS 环境（独立运行模式），可使用下方手动试译。',
              trajectories: [],
            },
            originCheck
          );
          return;
        }
        try {
          const data = await callLsRpc('GetAllCascadeTrajectories', {});
          const trajectories = normalizeTrajectories(data);
          sendJson(
            res,
            200,
            {
              ok: true,
              configured: true,
              trajectories,
            },
            originCheck
          );
        } catch (err) {
          sendJson(
            res,
            200,
            {
              ok: false,
              configured: true,
              error: err && err.message ? err.message : '连接 Antigravity LS 失败',
              trajectories: [],
            },
            originCheck
          );
        }
        return;
      }

      // LS read-only thinking steps
      if (pathname === '/api/ls/thinking' && method === 'GET') {
        const cascadeId = (reqUrl.searchParams.get('cascadeId') || '').trim();
        if (!cascadeId || !UUID_SAFE_RE.test(cascadeId)) {
          sendJson(res, 400, { ok: false, error: 'Missing or invalid cascadeId' }, originCheck);
          return;
        }
        const lsCfg = getLsConfig();
        if (!lsCfg.configured) {
          sendJson(
            res,
            200,
            {
              ok: false,
              configured: false,
              cascadeId,
              error: '当前进程未注入 Antigravity LS 环境',
              items: [],
            },
            originCheck
          );
          return;
        }
        try {
          const data = await callLsRpc('GetCascadeTrajectory', { cascadeId });
          const items = extractThinkingItems(data);
          sendJson(
            res,
            200,
            {
              ok: true,
              configured: true,
              cascadeId,
              status: data?.status || '',
              numTotalSteps: Number(data?.numTotalSteps) || 0,
              items,
            },
            originCheck
          );
        } catch (err) {
          sendJson(
            res,
            200,
            {
              ok: false,
              configured: true,
              cascadeId,
              error: err && err.message ? err.message : '读取会话思考步骤失败',
              items: [],
            },
            originCheck
          );
        }
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found' }, originCheck);
    } catch (err) {
      const code = Number(err?.statusCode) || 500;
      sendJson(
        res,
        code,
        { ok: false, error: code < 500 ? err.message : 'Internal server error' },
        originCheck
      );
    }
  });

  function close() {
    if (runtimeServerFile) {
      cleanupRuntimeServerFile(runtimeServerFile);
      runtimeServerFile = null;
    }
    try {
      translator.dispose();
    } catch {
      // ignore
    }
    return new Promise((resolve) => {
      server.close(() => resolve());
    });
  }

  return {
    server,
    translator,
    dataDir,
    listen(port) {
      const envPortRaw =
        process.env.ANTIGRAVITY_SIDECAR_WEB_PORT ??
        process.env.SIDECAR_PORT ??
        process.env.PORT ??
        '0';
      const requestedPort =
        port !== undefined
          ? Number(port)
          : Number.parseInt(String(envPortRaw), 10);
      const listenPort = Number.isFinite(requestedPort) && requestedPort >= 0 ? requestedPort : 0;

      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(listenPort, BIND_HOST, () => {
          server.removeListener('error', reject);
          const addr = server.address();
          boundPort = addr && typeof addr === 'object' ? addr.port : listenPort;
          if (options.writeRuntimeFile !== false) {
            try {
              runtimeServerFile = writeRuntimeServerFile(dataDir, boundPort);
            } catch (err) {
              process.stderr.write(`[think-translate] failed to write runtime_server.json: ${err.message}\n`);
            }
          }
          resolve({ port: boundPort, host: BIND_HOST, url: `http://${BIND_HOST}:${boundPort}` });
        });
      });
    },
    close,
  };
}

async function main() {
  const app = createServer();
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await app.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('exit', () => {
    cleanupRuntimeServerFile(getRuntimeServerPath(app.dataDir));
  });

  const info = await app.listen();
  process.stdout.write(`[think-translate] Sidecar server listening at ${info.url}\n`);
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`[think-translate] fatal: ${err && err.stack ? err.stack : err}\n`);
    process.exit(1);
  });
}

module.exports = {
  createServer,
  readAsarStatus,
  normalizeTrajectories,
  extractThinkingItems,
  parseAllowedOrigin,
};
