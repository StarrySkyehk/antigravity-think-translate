'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SUPPORTED_LANGS = Object.freeze([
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

const SUPPORTED_PROVIDERS = Object.freeze(['bing', 'google', 'llm']);

const SUPPORTED_VIEW_MODES = Object.freeze([
  'translated',
  'original',
  'bilingual',
]);

const TEXT_COLOR_HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  autoTranslate: true,
  sourceLang: 'auto',
  targetLang: 'zh-CN',
  defaultViewMode: 'translated',
  textColor: 'auto',
  provider: 'bing',
  fallbackOrder: ['bing', 'google'],
  llm: Object.freeze({
    baseUrl: 'https://api.deepseek.com/chat/completions',
    apiKey: '',
    model: 'deepseek-chat',
    temperature: 0.1,
  }),
  protectCode: true,
  protectCli: true,
  cacheMaxEntries: 2000,
  maxTextChars: 3500,
  timeoutMs: 12000,
});

function getDefaultDataDir() {
  if (process.env.THINK_TRANSLATE_DATA_DIR) {
    return path.resolve(process.env.THINK_TRANSLATE_DATA_DIR);
  }
  return path.join(os.homedir(), '.gemini', 'config', 'plugins', 'think-translate');
}

function getConfigPath(dataDir) {
  const dir = dataDir ? path.resolve(dataDir) : getDefaultDataDir();
  return path.join(dir, 'config.json');
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isRedactedPlaceholder(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (trimmed === '__KEEP__' || trimmed === '[REDACTED]') return true;
  if (/^\*{3,}/.test(trimmed) || trimmed.includes('••••')) return true;
  return false;
}

function maskApiKey(apiKey) {
  if (typeof apiKey !== 'string' || !apiKey) return '';
  if (apiKey.length <= 8) return '••••••••';
  return `${apiKey.slice(0, 3)}••••${apiKey.slice(-4)}`;
}

function clampInt(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function clampFloat(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

function normalizeTextColor(value) {
  if (typeof value !== 'string') return DEFAULT_CONFIG.textColor;
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === 'auto') return 'auto';
  if (TEXT_COLOR_HEX_RE.test(trimmed)) return trimmed.toLowerCase();
  return DEFAULT_CONFIG.textColor;
}

function normalizeLang(value, fallback, allowAuto = false) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  const lower = trimmed.toLowerCase().replace(/_/g, '-');
  if (allowAuto && lower === 'auto') return 'auto';
  if (lower === 'zh' || lower === 'zh-cn' || lower === 'zh-hans' || lower === 'zh-sg') {
    return 'zh-CN';
  }
  if (lower === 'zh-tw' || lower === 'zh-hk' || lower === 'zh-hant' || lower === 'zh-mo') {
    return 'zh-TW';
  }
  const exact = SUPPORTED_LANGS.find((lang) => lang.toLowerCase() === lower);
  if (exact) return exact;
  const base = lower.split('-')[0];
  const baseMatch = SUPPORTED_LANGS.find((lang) => lang.toLowerCase() === base);
  return baseMatch || fallback;
}

function normalizeFallbackOrder(list, primaryProvider) {
  const result = [];
  const rawList = Array.isArray(list) ? list : DEFAULT_CONFIG.fallbackOrder;
  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    const p = item.trim().toLowerCase();
    if (SUPPORTED_PROVIDERS.includes(p) && !result.includes(p)) {
      result.push(p);
    }
  }
  if (result.length === 0) {
    result.push('bing', 'google');
  }
  if (primaryProvider && SUPPORTED_PROVIDERS.includes(primaryProvider) && !result.includes(primaryProvider)) {
    result.unshift(primaryProvider);
  }
  return result;
}

function normalizeConfig(raw = {}) {
  const input = isPlainObject(raw) ? raw : {};
  const rawProvider = typeof input.provider === 'string' ? input.provider.trim().toLowerCase() : '';
  const provider = SUPPORTED_PROVIDERS.includes(rawProvider) ? rawProvider : DEFAULT_CONFIG.provider;

  const rawViewMode = typeof input.defaultViewMode === 'string' ? input.defaultViewMode.trim().toLowerCase() : '';
  const defaultViewMode = SUPPORTED_VIEW_MODES.includes(rawViewMode)
    ? rawViewMode
    : DEFAULT_CONFIG.defaultViewMode;

  const rawLlm = isPlainObject(input.llm) ? input.llm : {};
  const llm = {
    baseUrl:
      typeof rawLlm.baseUrl === 'string' && rawLlm.baseUrl.trim()
        ? rawLlm.baseUrl.trim()
        : DEFAULT_CONFIG.llm.baseUrl,
    apiKey: typeof rawLlm.apiKey === 'string' ? rawLlm.apiKey.trim() : '',
    model:
      typeof rawLlm.model === 'string' && rawLlm.model.trim()
        ? rawLlm.model.trim()
        : DEFAULT_CONFIG.llm.model,
    temperature: clampFloat(rawLlm.temperature, DEFAULT_CONFIG.llm.temperature, 0, 2),
  };

  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : DEFAULT_CONFIG.enabled,
    autoTranslate:
      typeof input.autoTranslate === 'boolean' ? input.autoTranslate : DEFAULT_CONFIG.autoTranslate,
    sourceLang: normalizeLang(input.sourceLang, DEFAULT_CONFIG.sourceLang, true),
    targetLang: normalizeLang(input.targetLang, DEFAULT_CONFIG.targetLang, false),
    defaultViewMode,
    textColor: normalizeTextColor(input.textColor),
    provider,
    fallbackOrder: normalizeFallbackOrder(input.fallbackOrder, provider),
    llm,
    protectCode:
      typeof input.protectCode === 'boolean' ? input.protectCode : DEFAULT_CONFIG.protectCode,
    protectCli: typeof input.protectCli === 'boolean' ? input.protectCli : DEFAULT_CONFIG.protectCli,
    cacheMaxEntries: clampInt(input.cacheMaxEntries, DEFAULT_CONFIG.cacheMaxEntries, 50, 50000),
    maxTextChars: clampInt(input.maxTextChars, DEFAULT_CONFIG.maxTextChars, 200, 10000),
    timeoutMs: clampInt(input.timeoutMs, DEFAULT_CONFIG.timeoutMs, 1000, 120000),
  };
}

function redactConfig(config) {
  const normalized = normalizeConfig(config);
  const apiKey = normalized.llm.apiKey || '';
  return {
    enabled: normalized.enabled,
    autoTranslate: normalized.autoTranslate,
    sourceLang: normalized.sourceLang,
    targetLang: normalized.targetLang,
    defaultViewMode: normalized.defaultViewMode,
    textColor: normalized.textColor,
    provider: normalized.provider,
    fallbackOrder: [...normalized.fallbackOrder],
    llm: {
      baseUrl: normalized.llm.baseUrl,
      model: normalized.llm.model,
      temperature: normalized.llm.temperature,
      hasApiKey: Boolean(apiKey),
      apiKeyMasked: maskApiKey(apiKey),
    },
    protectCode: normalized.protectCode,
    protectCli: normalized.protectCli,
    cacheMaxEntries: normalized.cacheMaxEntries,
    maxTextChars: normalized.maxTextChars,
    timeoutMs: normalized.timeoutMs,
  };
}

function atomicWriteJsonSync(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const content = `${JSON.stringify(data, null, 2)}\n`;
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

function loadConfig(dataDir) {
  const filePath = getConfigPath(dataDir);
  try {
    if (!fs.existsSync(filePath)) {
      return normalizeConfig(DEFAULT_CONFIG);
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return normalizeConfig(parsed);
  } catch {
    return normalizeConfig(DEFAULT_CONFIG);
  }
}

function saveConfig(config, dataDir) {
  const filePath = getConfigPath(dataDir);
  const normalized = normalizeConfig(config);
  atomicWriteJsonSync(filePath, normalized);
  return normalized;
}

function updateConfig(patch, dataDir) {
  const current = loadConfig(dataDir);
  const input = isPlainObject(patch) ? patch : {};
  const merged = {
    ...current,
    ...input,
    llm: {
      ...current.llm,
    },
  };

  if (isPlainObject(input.llm)) {
    const patchLlm = input.llm;
    if (typeof patchLlm.baseUrl === 'string') merged.llm.baseUrl = patchLlm.baseUrl;
    if (typeof patchLlm.model === 'string') merged.llm.model = patchLlm.model;
    if (patchLlm.temperature !== undefined) merged.llm.temperature = patchLlm.temperature;
    if (patchLlm.clearApiKey === true) {
      merged.llm.apiKey = '';
    } else if (typeof patchLlm.apiKey === 'string' && !isRedactedPlaceholder(patchLlm.apiKey)) {
      merged.llm.apiKey = patchLlm.apiKey.trim();
    }
  } else if (input.clearApiKey === true) {
    merged.llm.apiKey = '';
  }

  // If provider changes and fallbackOrder wasn't explicitly updated, keep valid order.
  if (input.fallbackOrder !== undefined) {
    merged.fallbackOrder = input.fallbackOrder;
  } else {
    merged.fallbackOrder = current.fallbackOrder;
  }

  return saveConfig(merged, dataDir);
}

module.exports = {
  DEFAULT_CONFIG,
  SUPPORTED_LANGS,
  SUPPORTED_PROVIDERS,
  SUPPORTED_VIEW_MODES,
  getDefaultDataDir,
  getConfigPath,
  normalizeConfig,
  normalizeLang,
  normalizeTextColor,
  redactConfig,
  maskApiKey,
  atomicWriteJsonSync,
  loadConfig,
  saveConfig,
  updateConfig,
};
