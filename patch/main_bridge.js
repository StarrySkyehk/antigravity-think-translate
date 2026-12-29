// ===== THINK_TRANSLATE_MAIN_BEGIN =====
(function () {
  try {
    const electron = require('electron');
    const ipcMain = electron && electron.ipcMain;
    if (!ipcMain || globalThis.__THINK_TRANSLATE_MAIN_BRIDGE__) return;
    globalThis.__THINK_TRANSLATE_MAIN_BRIDGE__ = true;

    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const http = require('http');

    const PLUGIN_ID = 'think-translate';
    const PLUGIN_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins', PLUGIN_ID);
    const RUNTIME_PTR_PATH = path.join(PLUGIN_DIR, 'runtime_server.json');
    const MAX_TEXT_CHARS = 64000;
    const MAX_BATCH_ITEMS = 50;
    const DEFAULT_HTTP_TIMEOUT_MS = 18000;
    const HEALTH_TIMEOUT_MS = 1500;
    const ALLOWED_PREF_KEYS = new Set([
      'enabled',
      'autoTranslate',
      'sourceLang',
      'targetLang',
      'defaultViewMode',
      'textColor',
      'provider',
      'protectCode',
      'protectCli',
    ]);
    const TEXT_COLOR_HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
    const ALLOWED_PROVIDERS = new Set(['bing', 'google', 'llm']);
    const ALLOWED_VIEW_MODES = new Set(['translated', 'original', 'bilingual']);
    const ALLOWED_LANGS = new Set([
      'auto',
      'zh-CN',
      'zh-TW',
      'ja',
      'ko',
      'en',
      'fr',
      'de',
      'es',
      'ru',
    ]);
    const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

    let localLibCache = null;

    function isTrustedSender(event) {
      try {
        const frameUrl =
          event && event.senderFrame && typeof event.senderFrame.url === 'string'
            ? event.senderFrame.url
            : event && event.sender && typeof event.sender.getURL === 'function'
              ? event.sender.getURL()
              : '';
        if (!frameUrl) return true;
        const parsed = new URL(frameUrl);
        if (
          parsed.protocol === 'file:' ||
          parsed.protocol === 'app:' ||
          parsed.protocol === 'vscode-file:' ||
          parsed.protocol === 'about:' ||
          parsed.protocol === 'devtools:'
        ) {
          return true;
        }
        if (
          (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
          LOOPBACK_HOSTS.has(parsed.hostname)
        ) {
          return true;
        }
        return false;
      } catch {
        return false;
      }
    }

    function readRuntimePointer() {
      try {
        if (!fs.existsSync(RUNTIME_PTR_PATH)) return null;
        const raw = fs.readFileSync(RUNTIME_PTR_PATH, 'utf8');
        const info = JSON.parse(raw);
        if (!info || typeof info !== 'object') return null;

        let host = '127.0.0.1';
        let port = Number(info.port);
        if (typeof info.url === 'string' && info.url.trim()) {
          try {
            const parsed = new URL(info.url.trim());
            if (parsed.protocol !== 'http:') return null;
            host = parsed.hostname;
            if (!port && parsed.port) port = Number(parsed.port);
          } catch {
            return null;
          }
        } else if (typeof info.host === 'string' && info.host.trim()) {
          host = info.host.trim();
        }

        if (!LOOPBACK_HOSTS.has(host)) return null;
        if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

        return {
          host: host === '[::1]' ? '::1' : host,
          port,
          pid: Number(info.pid) || 0,
          token: typeof info.token === 'string' ? info.token : '',
        };
      } catch {
        return null;
      }
    }

    function requestLocalSidecar(method, apiPath, body, timeoutMs) {
      return new Promise((resolve) => {
        const ptr = readRuntimePointer();
        if (!ptr) {
          resolve({ ok: false, error: 'sidecar_not_running' });
          return;
        }

        let payload = null;
        const headers = {
          Accept: 'application/json',
        };
        if (ptr.token) {
          headers['x-tt-token'] = ptr.token;
        }
        if (body !== undefined && body !== null) {
          try {
            payload = Buffer.from(JSON.stringify(body), 'utf8');
          } catch {
            resolve({ ok: false, error: 'invalid_payload' });
            return;
          }
          headers['Content-Type'] = 'application/json; charset=utf-8';
          headers['Content-Length'] = String(payload.length);
        }

        let settled = false;
        const finish = (res) => {
          if (settled) return;
          settled = true;
          resolve(res);
        };

        let req;
        try {
          req = http.request(
            {
              protocol: 'http:',
              hostname: ptr.host,
              port: ptr.port,
              method,
              path: apiPath,
              headers,
              timeout: timeoutMs || DEFAULT_HTTP_TIMEOUT_MS,
            },
            (res) => {
              const chunks = [];
              let total = 0;
              const MAX_RESP_BYTES = 4 * 1024 * 1024;
              res.on('data', (chunk) => {
                total += chunk.length;
                if (total <= MAX_RESP_BYTES) chunks.push(chunk);
              });
              res.on('end', () => {
                const rawText = Buffer.concat(chunks).toString('utf8');
                let data = null;
                try {
                  data = rawText ? JSON.parse(rawText) : null;
                } catch {
                  data = null;
                }
                const status = Number(res.statusCode) || 0;
                if (status >= 200 && status < 300 && data && typeof data === 'object') {
                  finish({ ok: true, status, data, port: ptr.port });
                } else {
                  finish({
                    ok: false,
                    status,
                    error: (data && data.error) || `http_${status || 'error'}`,
                    data,
                    port: ptr.port,
                  });
                }
              });
            }
          );
          req.on('timeout', () => {
            try { req.destroy(new Error('timeout')); } catch {}
            finish({ ok: false, error: 'sidecar_timeout', port: ptr.port });
          });
          req.on('error', () => {
            finish({ ok: false, error: 'sidecar_unreachable', port: ptr.port });
          });
          if (payload) req.write(payload);
          req.end();
        } catch {
          finish({ ok: false, error: 'sidecar_request_failed' });
        }
      });
    }

    function loadLocalTranslator() {
      if (localLibCache && localLibCache.translator) return localLibCache;
      const candidates = [PLUGIN_DIR];
      if (process.env.THINK_TRANSLATE_HOME) {
        candidates.unshift(path.resolve(process.env.THINK_TRANSLATE_HOME));
      }
      for (const base of candidates) {
        try {
          const translatorPath = path.join(base, 'lib', 'translator.cjs');
          const configPath = path.join(base, 'lib', 'config.cjs');
          if (!fs.existsSync(translatorPath)) continue;
          const translatorMod = require(translatorPath);
          const configMod = fs.existsSync(configPath) ? require(configPath) : null;
          const instance =
            typeof translatorMod.getDefaultTranslator === 'function'
              ? translatorMod.getDefaultTranslator()
              : typeof translatorMod.createTranslator === 'function'
                ? translatorMod.createTranslator({ dataDir: PLUGIN_DIR })
                : null;
          if (!instance) continue;
          localLibCache = {
            translator: instance,
            configMod,
            baseDir: base,
          };
          return localLibCache;
        } catch {
          // try next candidate
        }
      }
      return null;
    }

    function sanitizeConfigForRenderer(raw) {
      const cfg =
        raw && typeof raw === 'object'
          ? raw.config && typeof raw.config === 'object'
            ? raw.config
            : raw
          : {};
      const llm = cfg.llm && typeof cfg.llm === 'object' ? cfg.llm : {};
      const hasKey =
        typeof llm.hasApiKey === 'boolean'
          ? llm.hasApiKey
          : typeof llm.apiKey === 'string' && llm.apiKey.length > 0;
      return {
        enabled: cfg.enabled !== false,
        autoTranslate: cfg.autoTranslate !== false,
        sourceLang: typeof cfg.sourceLang === 'string' ? cfg.sourceLang : 'auto',
        targetLang: typeof cfg.targetLang === 'string' ? cfg.targetLang : 'zh-CN',
        defaultViewMode: ALLOWED_VIEW_MODES.has(cfg.defaultViewMode)
          ? cfg.defaultViewMode
          : 'translated',
        textColor:
          typeof cfg.textColor === 'string' &&
          (cfg.textColor.trim().toLowerCase() === 'auto' || TEXT_COLOR_HEX_RE.test(cfg.textColor.trim()))
            ? cfg.textColor.trim().toLowerCase()
            : 'auto',
        provider: ALLOWED_PROVIDERS.has(cfg.provider) ? cfg.provider : 'bing',
        fallbackOrder: Array.isArray(cfg.fallbackOrder)
          ? cfg.fallbackOrder.filter((p) => ALLOWED_PROVIDERS.has(p))
          : ['bing', 'google'],
        protectCode: cfg.protectCode !== false,
        protectCli: cfg.protectCli !== false,
        maxTextChars: Number(cfg.maxTextChars) || 3500,
        timeoutMs: Number(cfg.timeoutMs) || 12000,
        llm: {
          baseUrl: typeof llm.baseUrl === 'string' ? llm.baseUrl : '',
          model: typeof llm.model === 'string' ? llm.model : '',
          hasApiKey: hasKey,
        },
      };
    }

    function sanitizePrefPatch(raw) {
      const patch = {};
      if (!raw || typeof raw !== 'object') return patch;
      for (const key of Object.keys(raw)) {
        if (!ALLOWED_PREF_KEYS.has(key)) continue;
        const val = raw[key];
        if (key === 'enabled' || key === 'autoTranslate' || key === 'protectCode' || key === 'protectCli') {
          if (typeof val === 'boolean') patch[key] = val;
        } else if (key === 'defaultViewMode') {
          if (typeof val === 'string' && ALLOWED_VIEW_MODES.has(val)) patch[key] = val;
        } else if (key === 'textColor') {
          if (typeof val === 'string') {
            const t = val.trim();
            if (!t || t.toLowerCase() === 'auto') patch[key] = 'auto';
            else if (TEXT_COLOR_HEX_RE.test(t)) patch[key] = t.toLowerCase();
          }
        } else if (key === 'provider') {
          if (typeof val === 'string' && ALLOWED_PROVIDERS.has(val)) patch[key] = val;
        } else if (key === 'targetLang') {
          if (typeof val === 'string' && ALLOWED_LANGS.has(val) && val !== 'auto') {
            patch[key] = val;
          }
        } else if (key === 'sourceLang') {
          if (typeof val === 'string' && ALLOWED_LANGS.has(val)) patch[key] = val;
        }
      }
      return patch;
    }

    function sanitizeTranslateOptions(raw) {
      const opts = {};
      if (!raw || typeof raw !== 'object') return opts;
      if (typeof raw.targetLang === 'string' && ALLOWED_LANGS.has(raw.targetLang) && raw.targetLang !== 'auto') {
        opts.targetLang = raw.targetLang;
      }
      if (typeof raw.sourceLang === 'string' && ALLOWED_LANGS.has(raw.sourceLang)) {
        opts.sourceLang = raw.sourceLang;
      }
      if (typeof raw.provider === 'string' && ALLOWED_PROVIDERS.has(raw.provider)) {
        opts.provider = raw.provider;
      }
      if (raw.force === true) opts.force = true;
      return opts;
    }

    function safeHandle(channel, handler) {
      try {
        ipcMain.handle(channel, async (event, arg) => {
          try {
            if (!isTrustedSender(event)) {
              return { ok: false, error: 'untrusted_sender' };
            }
            return await handler(arg);
          } catch (err) {
            return {
              ok: false,
              error: err && err.message ? String(err.message) : 'ipc_error',
            };
          }
        });
      } catch {
        // Ignore duplicate handler registration errors cleanly.
      }
    }

    safeHandle('think-translate:get-config', async () => {
      const remote = await requestLocalSidecar('GET', '/api/config', null, 3000);
      if (remote.ok && remote.data) {
        return {
          ok: true,
          source: 'sidecar',
          config: sanitizeConfigForRenderer(remote.data),
        };
      }
      const local = loadLocalTranslator();
      if (local && typeof local.translator.getRedactedConfig === 'function') {
        return {
          ok: true,
          source: 'local',
          config: sanitizeConfigForRenderer(local.translator.getRedactedConfig()),
        };
      }
      return {
        ok: false,
        error: 'sidecar_unavailable',
        config: sanitizeConfigForRenderer(null),
      };
    });

    safeHandle('think-translate:set-pref', async (rawPatch) => {
      const patch = sanitizePrefPatch(rawPatch);
      if (Object.keys(patch).length === 0) {
        return { ok: false, error: 'no_valid_fields' };
      }
      const remote = await requestLocalSidecar('POST', '/api/config', patch, 4000);
      if (remote.ok && remote.data) {
        return {
          ok: true,
          source: 'sidecar',
          config: sanitizeConfigForRenderer(remote.data),
        };
      }
      const local = loadLocalTranslator();
      if (local && typeof local.translator.updateConfig === 'function') {
        local.translator.updateConfig(patch);
        const cfg =
          typeof local.translator.getRedactedConfig === 'function'
            ? local.translator.getRedactedConfig()
            : null;
        return {
          ok: true,
          source: 'local',
          config: sanitizeConfigForRenderer(cfg),
        };
      }
      return { ok: false, error: 'sidecar_unavailable' };
    });

    safeHandle('think-translate:translate', async (payload) => {
      const input = payload && typeof payload === 'object' ? payload : {};
      const text = typeof input.text === 'string' ? input.text : '';
      if (!text.trim()) {
        return { ok: true, text, provider: null, cached: false, skipped: true, elapsedMs: 0 };
      }
      if (text.length > MAX_TEXT_CHARS) {
        return { ok: false, error: 'text_too_large' };
      }
      const opts = sanitizeTranslateOptions(input);
      const reqBody = { text, ...opts };

      const remote = await requestLocalSidecar('POST', '/api/translate', reqBody, DEFAULT_HTTP_TIMEOUT_MS);
      if (remote.ok && remote.data && typeof remote.data === 'object') {
        return { ...remote.data, via: 'sidecar' };
      }

      const local = loadLocalTranslator();
      if (local && typeof local.translator.translate === 'function') {
        const res = await local.translator.translate(text, opts);
        return { ...res, via: 'local' };
      }
      return { ok: false, error: 'sidecar_unavailable', text };
    });

    safeHandle('think-translate:translate-batch', async (payload) => {
      const input = payload && typeof payload === 'object' ? payload : {};
      const rawItems = Array.isArray(input.items) ? input.items : [];
      if (rawItems.length === 0) {
        return { ok: true, results: [], total: 0, succeeded: 0, failed: 0, elapsedMs: 0 };
      }
      if (rawItems.length > MAX_BATCH_ITEMS) {
        return { ok: false, error: 'batch_too_large' };
      }
      const opts = sanitizeTranslateOptions(input);
      const items = [];
      for (let i = 0; i < rawItems.length; i += 1) {
        const entry = rawItems[i];
        const isObj = Boolean(entry) && typeof entry === 'object';
        const text = isObj ? (typeof entry.text === 'string' ? entry.text : '') : typeof entry === 'string' ? entry : '';
        if (text.length > MAX_TEXT_CHARS) {
          return { ok: false, error: 'text_too_large' };
        }
        if (isObj) {
          const item = { text, ...sanitizeTranslateOptions(entry) };
          if (entry.id !== undefined) item.id = entry.id;
          items.push(item);
        } else {
          items.push({ id: i, text });
        }
      }

      const remote = await requestLocalSidecar(
        'POST',
        '/api/translate/batch',
        { items, ...opts },
        DEFAULT_HTTP_TIMEOUT_MS
      );
      if (remote.ok && remote.data && typeof remote.data === 'object') {
        return { ...remote.data, via: 'sidecar' };
      }

      const local = loadLocalTranslator();
      if (local && typeof local.translator.translateBatch === 'function') {
        const res = await local.translator.translateBatch(items, opts);
        return { ...res, via: 'local' };
      }
      return { ok: false, error: 'sidecar_unavailable', results: [] };
    });

    safeHandle('think-translate:status', async () => {
      const health = await requestLocalSidecar('GET', '/healthz', null, HEALTH_TIMEOUT_MS);
      const local = loadLocalTranslator();
      let config = null;
      if (health.ok) {
        const cfgRes = await requestLocalSidecar('GET', '/api/config', null, HEALTH_TIMEOUT_MS);
        if (cfgRes.ok && cfgRes.data) config = sanitizeConfigForRenderer(cfgRes.data);
      }
      if (!config && local && typeof local.translator.getRedactedConfig === 'function') {
        config = sanitizeConfigForRenderer(local.translator.getRedactedConfig());
      }
      return {
        ok: true,
        sidecarOnline: Boolean(health.ok),
        sidecarPort: health.port || null,
        fallbackAvailable: Boolean(local),
        pluginDir: PLUGIN_DIR,
        config,
      };
    });
  } catch (err) {
    try { console.error('[ThinkTranslate] main bridge error:', err); } catch {}
  }
})();
// ===== THINK_TRANSLATE_MAIN_END =====
