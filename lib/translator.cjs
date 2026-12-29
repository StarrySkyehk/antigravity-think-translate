'use strict';

const {
  SUPPORTED_PROVIDERS,
  loadConfig,
  updateConfig: persistUpdateConfig,
  normalizeConfig,
  redactConfig,
} = require('./config.cjs');
const { protectText, restoreWithStats } = require('./protect.cjs');
const { splitIntoChunkParts, shouldSkipTranslation } = require('./chunker.cjs');
const { TranslationCache, makeCacheKey } = require('./cache.cjs');
const {
  normalizeTargetLang,
  normalizeSourceLang,
  translateWithProvider,
} = require('./providers.cjs');

const TEST_SAMPLE_TEXT = 'Let me inspect `config.json` and check C:\\app\\server.cjs before running the build.';

function resolveProviderChain(preferredProvider, fallbackOrder) {
  const chain = [];
  if (typeof preferredProvider === 'string') {
    const p = preferredProvider.trim().toLowerCase();
    if (SUPPORTED_PROVIDERS.includes(p)) chain.push(p);
  }
  if (Array.isArray(fallbackOrder)) {
    for (const item of fallbackOrder) {
      if (typeof item !== 'string') continue;
      const p = item.trim().toLowerCase();
      if (SUPPORTED_PROVIDERS.includes(p) && !chain.includes(p)) {
        chain.push(p);
      }
    }
  }
  if (chain.length === 0) {
    chain.push('bing', 'google');
  }
  return chain;
}

class Translator {
  constructor(options = {}) {
    this.dataDir = options.dataDir || undefined;
    this._configOverride = options.config ? normalizeConfig(options.config) : null;
    this._fetchImpl = options.fetchImpl || undefined;
    this._customProviders = options.providers || null;

    const initialConfig = this.getConfig();
    if (options.cache) {
      this.cache = options.cache;
    } else {
      this.cache = new TranslationCache({
        dataDir: this.dataDir,
        persist: options.persistCache !== undefined ? options.persistCache : Boolean(this.dataDir),
        maxEntries: initialConfig.cacheMaxEntries,
      });
    }
  }

  getConfig() {
    if (this._configOverride) {
      return normalizeConfig(this._configOverride);
    }
    return loadConfig(this.dataDir);
  }

  getRedactedConfig() {
    return redactConfig(this.getConfig());
  }

  updateConfig(patch) {
    const updated = this._configOverride
      ? normalizeConfig({
          ...this._configOverride,
          ...patch,
          llm: { ...this._configOverride.llm, ...(patch?.llm || {}) },
        })
      : persistUpdateConfig(patch, this.dataDir);

    if (this._configOverride) {
      this._configOverride = updated;
    }
    this.cache.setMaxEntries(updated.cacheMaxEntries);
    return redactConfig(updated);
  }

  getCacheStats() {
    return this.cache.getStats();
  }

  clearCache() {
    this.cache.clear();
    return this.cache.getStats();
  }

  async _callProvider(provider, chunkText, opts) {
    if (this._customProviders && typeof this._customProviders[provider] === 'function') {
      return this._customProviders[provider](chunkText, opts);
    }
    return translateWithProvider(provider, chunkText, {
      ...opts,
      fetchImpl: this._fetchImpl,
    });
  }

  async translate(text, options = {}) {
    const startedAt = Date.now();
    const input = typeof text === 'string' ? text : '';
    const config = this.getConfig();

    const enabled = options.enabled !== undefined ? options.enabled : config.enabled;
    const force = Boolean(options.force);
    const sourceLang = normalizeSourceLang(options.sourceLang ?? config.sourceLang);
    const targetLang = normalizeTargetLang(options.targetLang ?? config.targetLang);
    const protectCode = options.protectCode !== undefined ? options.protectCode : config.protectCode;
    const protectCli = options.protectCli !== undefined ? options.protectCli : config.protectCli;
    const maxTextChars = options.maxTextChars ?? config.maxTextChars;
    const timeoutMs = options.timeoutMs ?? config.timeoutMs;
    const skipHeuristic = options.skipHeuristic !== undefined ? options.skipHeuristic : true;
    const allowFallback = options.allowFallback !== undefined ? options.allowFallback : true;

    if (!enabled && !force) {
      return {
        ok: true,
        text: input,
        provider: 'disabled',
        cached: false,
        skipped: true,
        elapsedMs: Date.now() - startedAt,
      };
    }

    if (!input.trim()) {
      return {
        ok: true,
        text: input,
        provider: 'none',
        cached: false,
        skipped: true,
        elapsedMs: Date.now() - startedAt,
      };
    }

    if (sourceLang !== 'auto' && sourceLang === targetLang && !force) {
      return {
        ok: true,
        text: input,
        provider: 'skip',
        cached: false,
        skipped: true,
        elapsedMs: Date.now() - startedAt,
      };
    }

    if (skipHeuristic && !force && shouldSkipTranslation(input, targetLang)) {
      return {
        ok: true,
        text: input,
        provider: 'skip',
        cached: false,
        skipped: true,
        elapsedMs: Date.now() - startedAt,
      };
    }

    const preferredProvider = options.provider || config.provider;
    const fallbackOrder = allowFallback ? (options.fallbackOrder || config.fallbackOrder) : [];
    const chain = allowFallback
      ? resolveProviderChain(preferredProvider, fallbackOrder)
      : [String(preferredProvider || 'bing').trim().toLowerCase()];

    // Protect code/URLs/paths/CLI flags before chunking so boundaries never break tokens
    const protectedResult = protectCode
      ? protectText(input, { protectCli })
      : { text: input, tokens: [], count: 0 };

    const chunkParts = splitIntoChunkParts(protectedResult.text, maxTextChars);
    const errors = [];

    for (const provider of chain) {
      if (options.signal && options.signal.aborted) {
        errors.push({ provider, error: 'aborted' });
        break;
      }

      const cacheKey = makeCacheKey(provider, sourceLang, targetLang, input);
      if (!force) {
        const cached = this.cache.get(cacheKey);
        if (cached) {
          return {
            ok: true,
            text: cached.text,
            provider: cached.provider || provider,
            cached: true,
            skipped: false,
            elapsedMs: Date.now() - startedAt,
            chunks: chunkParts.length,
            protectedCount: protectedResult.count,
            detectedSourceLang: cached.detectedSourceLang,
          };
        }
      }

      try {
        let translatedProtected = '';
        let detectedSourceLang;

        for (const part of chunkParts) {
          if (!part.text.trim()) {
            translatedProtected += part.text + part.separator;
            continue;
          }
          const res = await this._callProvider(provider, part.text, {
            sourceLang,
            targetLang,
            timeoutMs,
            signal: options.signal,
            llm: options.llm ? { ...config.llm, ...options.llm } : config.llm,
          });
          if (res?.detectedSourceLang && !detectedSourceLang) {
            detectedSourceLang = res.detectedSourceLang;
          }
          translatedProtected += (typeof res?.text === 'string' ? res.text : '') + part.separator;
        }

        const restored = protectCode
          ? restoreWithStats(translatedProtected, protectedResult.tokens)
          : { text: translatedProtected, restoredCount: 0, missingCount: 0, missing: [] };

        this.cache.set(cacheKey, {
          text: restored.text,
          provider,
          sourceLang,
          targetLang,
          detectedSourceLang,
        });

        const result = {
          ok: true,
          text: restored.text,
          provider,
          cached: false,
          skipped: false,
          elapsedMs: Date.now() - startedAt,
          chunks: chunkParts.length,
          protectedCount: protectedResult.count,
          missingPlaceholders: restored.missingCount,
        };
        if (detectedSourceLang) result.detectedSourceLang = detectedSourceLang;
        if (errors.length > 0) result.errors = errors;
        return result;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        errors.push({ provider, error: message });
        if (options.signal && options.signal.aborted) {
          break;
        }
      }
    }

    const summary = errors.map((e) => `${e.provider}: ${e.error}`).join(' | ') || 'translation_failed';
    return {
      ok: false,
      text: input,
      provider: null,
      cached: false,
      skipped: false,
      elapsedMs: Date.now() - startedAt,
      error: summary,
      errors,
    };
  }

  async translateBatch(items, options = {}) {
    const startedAt = Date.now();
    const list = Array.isArray(items) ? items : [];
    const concurrency = Math.max(1, Math.min(8, Number(options.concurrency) || 3));
    const results = new Array(list.length);
    let nextIndex = 0;

    const worker = async () => {
      while (nextIndex < list.length) {
        const currentIndex = nextIndex++;
        const item = list[currentIndex];
        const isObj = Boolean(item) && typeof item === 'object';
        const text = isObj ? item.text : item;
        const itemOptions = isObj
          ? {
              ...options,
              targetLang: item.targetLang ?? options.targetLang,
              sourceLang: item.sourceLang ?? options.sourceLang,
              provider: item.provider ?? options.provider,
              force: item.force ?? options.force,
            }
          : options;

        const res = await this.translate(text, itemOptions);
        results[currentIndex] = isObj && item.id !== undefined ? { id: item.id, ...res } : res;
      }
    };

    const workers = [];
    const workerCount = Math.min(concurrency, list.length);
    for (let i = 0; i < workerCount; i++) {
      workers.push(worker());
    }
    await Promise.all(workers);

    let succeeded = 0;
    let failed = 0;
    for (const res of results) {
      if (res && res.ok) succeeded += 1;
      else failed += 1;
    }

    return {
      ok: failed === 0,
      results,
      total: list.length,
      succeeded,
      failed,
      elapsedMs: Date.now() - startedAt,
    };
  }

  async testProvider(provider, options = {}) {
    const config = this.getConfig();
    const targetProvider = provider || config.provider || 'bing';
    const sampleText = options.sampleText || TEST_SAMPLE_TEXT;
    const res = await this.translate(sampleText, {
      ...options,
      provider: targetProvider,
      targetLang: options.targetLang || config.targetLang || 'zh-CN',
      sourceLang: options.sourceLang || 'en',
      force: true,
      allowFallback: false,
      skipHeuristic: false,
    });

    return {
      ok: res.ok,
      provider: targetProvider,
      sampleText,
      translatedText: res.ok ? res.text : '',
      elapsedMs: res.elapsedMs,
      protectedCount: res.protectedCount || 0,
      missingPlaceholders: res.missingPlaceholders || 0,
      error: res.ok ? undefined : res.error,
    };
  }

  dispose() {
    this.cache.dispose();
  }
}

let defaultInstance = null;

function createTranslator(options) {
  return new Translator(options);
}

function getDefaultTranslator() {
  if (!defaultInstance) {
    defaultInstance = new Translator();
  }
  return defaultInstance;
}

async function translate(text, options) {
  return getDefaultTranslator().translate(text, options);
}

async function translateBatch(items, options) {
  return getDefaultTranslator().translateBatch(items, options);
}

module.exports = {
  Translator,
  TEST_SAMPLE_TEXT,
  resolveProviderChain,
  createTranslator,
  getDefaultTranslator,
  translate,
  translateBatch,
};
