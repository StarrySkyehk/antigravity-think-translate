'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteJsonSync } = require('./config.cjs');

const CACHE_VERSION = 1;

function makeCacheKey(provider, sourceLang, targetLang, text) {
  const payload = `${provider}|${sourceLang}|${targetLang}|${text}`;
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

class TranslationCache {
  constructor(options = {}) {
    this.dataDir = options.dataDir ? path.resolve(options.dataDir) : null;
    this.persist = options.persist !== undefined ? Boolean(options.persist) : Boolean(this.dataDir);
    this.filePath = options.filePath
      ? path.resolve(options.filePath)
      : this.dataDir
        ? path.join(this.dataDir, 'cache.json')
        : null;
    this.maxEntries = Math.max(10, Number(options.maxEntries) || 2000);
    this.flushDelayMs = Math.max(50, Number(options.flushDelayMs) || 500);

    this._map = new Map();
    this._hits = 0;
    this._misses = 0;
    this._evictions = 0;
    this._dirty = false;
    this._flushTimer = null;

    if (this.persist && this.filePath) {
      this.load();
    }
  }

  setMaxEntries(maxEntries) {
    const next = Math.max(10, Number(maxEntries) || this.maxEntries);
    this.maxEntries = next;
    if (this._evictIfNeeded()) {
      this._markDirty();
    }
  }

  _evictIfNeeded() {
    let evicted = false;
    while (this._map.size > this.maxEntries) {
      const oldestKey = this._map.keys().next().value;
      if (oldestKey === undefined) break;
      this._map.delete(oldestKey);
      this._evictions += 1;
      evicted = true;
    }
    return evicted;
  }

  _markDirty() {
    this._dirty = true;
    if (!this.persist || !this.filePath) return;
    if (this._flushTimer) return;
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null;
      this.flush();
    }, this.flushDelayMs);
    if (typeof this._flushTimer.unref === 'function') {
      this._flushTimer.unref();
    }
  }

  get(key) {
    if (!key || !this._map.has(key)) {
      this._misses += 1;
      return null;
    }
    const entry = this._map.get(key);
    // Refresh insertion order for LRU behavior
    this._map.delete(key);
    this._map.set(key, entry);
    this._hits += 1;
    return entry;
  }

  set(key, entry) {
    if (!key || !entry || typeof entry.text !== 'string') return;
    if (this._map.has(key)) {
      this._map.delete(key);
    }
    this._map.set(key, {
      text: entry.text,
      provider: entry.provider || 'unknown',
      sourceLang: entry.sourceLang || 'auto',
      targetLang: entry.targetLang || 'zh-CN',
      detectedSourceLang: entry.detectedSourceLang || undefined,
      updatedAt: entry.updatedAt || Date.now(),
    });
    this._evictIfNeeded();
    this._markDirty();
  }

  delete(key) {
    const deleted = this._map.delete(key);
    if (deleted) this._markDirty();
    return deleted;
  }

  clear() {
    this._map.clear();
    this._hits = 0;
    this._misses = 0;
    this._evictions = 0;
    this._dirty = false;
    if (this._flushTimer) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
    if (this.persist && this.filePath) {
      try {
        if (fs.existsSync(this.filePath)) {
          fs.unlinkSync(this.filePath);
        }
      } catch {
        // Fallback: overwrite with empty entries if unlink fails
        try {
          atomicWriteJsonSync(this.filePath, { version: CACHE_VERSION, entries: [] });
        } catch {
          // ignore
        }
      }
    }
  }

  load() {
    if (!this.filePath) return;
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.entries)) return;
      this._map.clear();
      for (const pair of parsed.entries) {
        if (!Array.isArray(pair) || pair.length !== 2) continue;
        const [key, entry] = pair;
        if (typeof key === 'string' && entry && typeof entry.text === 'string') {
          this._map.set(key, entry);
        }
      }
      this._evictIfNeeded();
      this._dirty = false;
    } catch {
      this._map.clear();
    }
  }

  flush() {
    if (!this.persist || !this.filePath || !this._dirty) return false;
    try {
      const entries = Array.from(this._map.entries());
      atomicWriteJsonSync(this.filePath, {
        version: CACHE_VERSION,
        updatedAt: Date.now(),
        entries,
      });
      this._dirty = false;
      return true;
    } catch {
      return false;
    }
  }

  getStats() {
    const totalLookups = this._hits + this._misses;
    return {
      entries: this._map.size,
      maxEntries: this.maxEntries,
      hits: this._hits,
      misses: this._misses,
      hitRate: totalLookups > 0 ? Number((this._hits / totalLookups).toFixed(4)) : 0,
      evictions: this._evictions,
      filePath: this.persist ? this.filePath : null,
      persisted: Boolean(this.persist && this.filePath),
    };
  }

  dispose() {
    if (this._flushTimer) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
    this.flush();
  }
}

function createCache(options) {
  return new TranslationCache(options);
}

module.exports = {
  TranslationCache,
  createCache,
  makeCacheKey,
};
