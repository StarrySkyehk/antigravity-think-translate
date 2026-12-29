'use strict';

const { normalizeLang } = require('./config.cjs');

const EDGE_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36 Edg/134.0.0.0';

const BING_AUTH_URL = 'https://edge.microsoft.com/translate/auth';
const BING_COGNITIVE_URL = 'https://api-edge.cognitive.microsofttranslator.com/translate';
const BING_FALLBACK_URL = 'https://edge.microsoft.com/translate/translatetext';
const GOOGLE_TRANSLATE_URL = 'https://translate.googleapis.com/translate_a/single';

const LANG_DISPLAY_NAMES = Object.freeze({
  auto: 'the detected source language',
  'zh-CN': 'Simplified Chinese (zh-CN)',
  'zh-TW': 'Traditional Chinese (zh-TW)',
  ja: 'Japanese (ja)',
  ko: 'Korean (ko)',
  en: 'English (en)',
  fr: 'French (fr)',
  de: 'German (de)',
  es: 'Spanish (es)',
  ru: 'Russian (ru)',
});

const BING_LANG_MAP = Object.freeze({
  auto: '',
  'zh-CN': 'zh-Hans',
  'zh-TW': 'zh-Hant',
  ja: 'ja',
  ko: 'ko',
  en: 'en',
  fr: 'fr',
  de: 'de',
  es: 'es',
  ru: 'ru',
});

const GOOGLE_LANG_MAP = Object.freeze({
  auto: 'auto',
  'zh-CN': 'zh-CN',
  'zh-TW': 'zh-TW',
  ja: 'ja',
  ko: 'ko',
  en: 'en',
  fr: 'fr',
  de: 'de',
  es: 'es',
  ru: 'ru',
});

// Cached Bing Edge JWT token state
let bingTokenState = {
  token: null,
  expiresAt: 0,
  inflight: null,
};

function clearBingTokenCache() {
  bingTokenState = {
    token: null,
    expiresAt: 0,
    inflight: null,
  };
}

function normalizeTargetLang(lang) {
  return normalizeLang(lang, 'zh-CN', false);
}

function normalizeSourceLang(lang) {
  return normalizeLang(lang, 'auto', true);
}

function toBingLang(lang) {
  const normalized = normalizeSourceLang(lang);
  return BING_LANG_MAP[normalized] !== undefined ? BING_LANG_MAP[normalized] : normalized;
}

function toGoogleLang(lang) {
  const normalized = normalizeSourceLang(lang);
  return GOOGLE_LANG_MAP[normalized] !== undefined ? GOOGLE_LANG_MAP[normalized] : normalized;
}

function getLangDisplayName(lang) {
  const normalized = normalizeSourceLang(lang);
  return LANG_DISPLAY_NAMES[normalized] || normalized;
}

function parseJwtExpMs(token) {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return Date.now() + 8 * 60 * 1000;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (payload && typeof payload.exp === 'number' && Number.isFinite(payload.exp)) {
      return payload.exp * 1000;
    }
  } catch {
    // ignore malformed JWT payload
  }
  return Date.now() + 8 * 60 * 1000;
}

function createRequestSignal(timeoutMs, externalSignal) {
  const controller = new AbortController();
  let timedOut = false;
  let timer = null;

  const onExternalAbort = () => {
    controller.abort(externalSignal.reason || new Error('aborted'));
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason || new Error('aborted'));
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const ms = Math.max(500, Number(timeoutMs) || 12000);
  if (!controller.signal.aborted) {
    timer = setTimeout(() => {
      timedOut = true;
      const err = new Error(`Request timed out after ${ms}ms`);
      err.name = 'TimeoutError';
      controller.abort(err);
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
  }

  return {
    signal: controller.signal,
    wasTimedOut: () => timedOut,
    cleanup() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}

function getFetch(options) {
  const fn = (options && options.fetchImpl) || globalThis.fetch;
  if (typeof fn !== 'function') {
    throw new Error('Global fetch is not available in this Node.js runtime');
  }
  return fn;
}

async function getBingToken(options = {}, forceRefresh = false) {
  const now = Date.now();
  // Keep 60s safety margin before expiry
  if (!forceRefresh && bingTokenState.token && bingTokenState.expiresAt - 60_000 > now) {
    return bingTokenState.token;
  }

  if (!forceRefresh && bingTokenState.inflight) {
    return bingTokenState.inflight;
  }

  const fetchImpl = getFetch(options);
  const req = createRequestSignal(options.timeoutMs || 12000, options.signal);

  const promise = (async () => {
    try {
      const res = await fetchImpl(BING_AUTH_URL, {
        method: 'GET',
        headers: {
          'User-Agent': EDGE_USER_AGENT,
        },
        signal: req.signal,
      });
      if (!res.ok) {
        throw new Error(`Bing auth failed with HTTP ${res.status}`);
      }
      const token = (await res.text()).trim();
      if (!token) {
        throw new Error('Bing auth returned empty token');
      }
      bingTokenState.token = token;
      bingTokenState.expiresAt = parseJwtExpMs(token);
      return token;
    } finally {
      req.cleanup();
      bingTokenState.inflight = null;
    }
  })();

  bingTokenState.inflight = promise;
  return promise;
}

async function callBingCognitive(text, fromLang, toLang, options, retriedAuth = false) {
  const fetchImpl = getFetch(options);
  const token = await getBingToken(options, retriedAuth);
  const params = new URLSearchParams({
    'api-version': '3.0',
    to: toLang,
  });
  if (fromLang) params.set('from', fromLang);

  const req = createRequestSignal(options.timeoutMs || 12000, options.signal);
  try {
    const res = await fetchImpl(`${BING_COGNITIVE_URL}?${params.toString()}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': EDGE_USER_AGENT,
      },
      body: JSON.stringify([{ Text: text }]),
      signal: req.signal,
    });

    if ((res.status === 401 || res.status === 403) && !retriedAuth) {
      clearBingTokenCache();
      req.cleanup();
      return callBingCognitive(text, fromLang, toLang, options, true);
    }

    if (!res.ok) {
      throw new Error(`Bing Cognitive API returned HTTP ${res.status}`);
    }

    const data = await res.json();
    const first = Array.isArray(data) ? data[0] : null;
    const translated = first?.translations?.[0]?.text;
    if (typeof translated !== 'string') {
      throw new Error('Bing Cognitive API returned unexpected response shape');
    }

    return {
      text: translated,
      provider: 'bing',
      detectedSourceLang: first?.detectedLanguage?.language || undefined,
    };
  } finally {
    req.cleanup();
  }
}

async function callBingFallback(text, fromLang, toLang, options) {
  const fetchImpl = getFetch(options);
  const params = new URLSearchParams({
    from: fromLang || '',
    to: toLang,
  });

  const req = createRequestSignal(options.timeoutMs || 12000, options.signal);
  try {
    const res = await fetchImpl(`${BING_FALLBACK_URL}?${params.toString()}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': EDGE_USER_AGENT,
      },
      body: JSON.stringify([text]),
      signal: req.signal,
    });

    if (!res.ok) {
      throw new Error(`Bing fallback endpoint returned HTTP ${res.status}`);
    }

    const data = await res.json();
    const first = Array.isArray(data) ? data[0] : null;
    const translated = first?.translations?.[0]?.text;
    if (typeof translated !== 'string') {
      throw new Error('Bing fallback endpoint returned unexpected response shape');
    }

    return {
      text: translated,
      provider: 'bing',
      detectedSourceLang: first?.detectedLanguage?.language || undefined,
    };
  } finally {
    req.cleanup();
  }
}

async function translateWithBing(text, options = {}) {
  const toLang = toBingLang(normalizeTargetLang(options.targetLang));
  const fromLang = toBingLang(normalizeSourceLang(options.sourceLang));

  try {
    return await callBingCognitive(text, fromLang, toLang, options, false);
  } catch (primaryErr) {
    if (options.signal && options.signal.aborted) {
      throw primaryErr;
    }
    try {
      return await callBingFallback(text, fromLang, toLang, options);
    } catch (fallbackErr) {
      const err = new Error(`Bing failed: ${primaryErr.message}; fallback: ${fallbackErr.message}`);
      err.cause = fallbackErr;
      throw err;
    }
  }
}

async function translateWithGoogle(text, options = {}) {
  const fetchImpl = getFetch(options);
  const sl = toGoogleLang(normalizeSourceLang(options.sourceLang));
  const tl = toGoogleLang(normalizeTargetLang(options.targetLang));

  const query = new URLSearchParams({
    client: 'gtx',
    sl,
    tl,
    dt: 't',
  });

  const usePost = text.length > 1200;
  let url = `${GOOGLE_TRANSLATE_URL}?${query.toString()}`;
  const fetchOptions = {
    method: usePost ? 'POST' : 'GET',
    headers: {
      'User-Agent': EDGE_USER_AGENT,
    },
  };

  if (usePost) {
    fetchOptions.headers['Content-Type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
    fetchOptions.body = new URLSearchParams({ q: text }).toString();
  } else {
    query.set('q', text);
    url = `${GOOGLE_TRANSLATE_URL}?${query.toString()}`;
  }

  const req = createRequestSignal(options.timeoutMs || 12000, options.signal);
  try {
    fetchOptions.signal = req.signal;
    const res = await fetchImpl(url, fetchOptions);
    if (!res.ok) {
      throw new Error(`Google Translate returned HTTP ${res.status}`);
    }

    const data = await res.json();
    if (!Array.isArray(data) || !Array.isArray(data[0])) {
      throw new Error('Google Translate returned unexpected response shape');
    }

    let translated = '';
    for (const seg of data[0]) {
      if (Array.isArray(seg) && typeof seg[0] === 'string') {
        translated += seg[0];
      }
    }

    return {
      text: translated,
      provider: 'google',
      detectedSourceLang: typeof data[2] === 'string' ? data[2] : undefined,
    };
  } finally {
    req.cleanup();
  }
}

function normalizeLlmUrl(baseUrl) {
  const raw = (baseUrl || 'https://api.deepseek.com/chat/completions').trim().replace(/\/+$/, '');
  if (!raw) return 'https://api.deepseek.com/chat/completions';
  if (/\/chat\/completions$/i.test(raw)) return raw;
  if (/\/v1$/i.test(raw)) return `${raw}/chat/completions`;
  if (/^https?:\/\/api\.deepseek\.com$/i.test(raw)) return `${raw}/chat/completions`;
  return `${raw}/chat/completions`;
}

function isLocalUrl(urlStr) {
  try {
    const parsed = new URL(urlStr);
    return (
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '::1'
    );
  } catch {
    return false;
  }
}

async function translateWithLlm(text, options = {}) {
  const fetchImpl = getFetch(options);
  const llm = options.llm || {};
  const url = normalizeLlmUrl(llm.baseUrl);
  const apiKey = typeof llm.apiKey === 'string' ? llm.apiKey.trim() : '';
  const model = typeof llm.model === 'string' && llm.model.trim() ? llm.model.trim() : 'deepseek-chat';
  const temperature = typeof llm.temperature === 'number' && Number.isFinite(llm.temperature)
    ? llm.temperature
    : 0.1;

  if (!apiKey && !isLocalUrl(url)) {
    throw new Error('llm_api_key_missing: Configure an API key for the custom LLM provider');
  }

  const targetLang = normalizeTargetLang(options.targetLang);
  const sourceLang = normalizeSourceLang(options.sourceLang);
  const targetName = getLangDisplayName(targetLang);
  const sourceClause =
    sourceLang === 'auto' ? 'the source language' : getLangDisplayName(sourceLang);

  const systemPrompt = [
    `You are a precise technical translator. Translate the user's text from ${sourceClause} into ${targetName}.`,
    'Rules:',
    '1. Output ONLY the translated text. Do not include explanations, notes, preambles, or surrounding quotes.',
    '2. Preserve EVERY placeholder token matching [[TT_0]], [[TT_1]], etc. EXACTLY as written — do not translate, remove, alter, or add spaces inside them.',
    '3. Preserve original paragraph breaks, line breaks, and Markdown structure.',
    '4. Translate natural reasoning prose fluently and concisely while keeping technical accuracy.',
  ].join('\n');

  const headers = {
    'Content-Type': 'application/json',
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const req = createRequestSignal(options.timeoutMs || 25000, options.signal);
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        temperature,
        stream: false,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: text },
        ],
      }),
      signal: req.signal,
    });

    if (!res.ok) {
      let detail = '';
      try {
        const errBody = await res.text();
        if (errBody) detail = `: ${errBody.slice(0, 200)}`;
      } catch {
        // ignore body read failure
      }
      throw new Error(`LLM API returned HTTP ${res.status}${detail}`);
    }

    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') {
      throw new Error('LLM API returned unexpected response shape');
    }

    return {
      text: content.trim(),
      provider: 'llm',
      detectedSourceLang: undefined,
    };
  } finally {
    req.cleanup();
  }
}

async function translateWithProvider(provider, text, options = {}) {
  const name = typeof provider === 'string' ? provider.trim().toLowerCase() : '';
  if (name === 'bing') return translateWithBing(text, options);
  if (name === 'google') return translateWithGoogle(text, options);
  if (name === 'llm') return translateWithLlm(text, options);
  throw new Error(`Unsupported translation provider: ${provider}`);
}

module.exports = {
  EDGE_USER_AGENT,
  BING_AUTH_URL,
  BING_COGNITIVE_URL,
  BING_FALLBACK_URL,
  GOOGLE_TRANSLATE_URL,
  clearBingTokenCache,
  normalizeTargetLang,
  normalizeSourceLang,
  normalizeLlmUrl,
  toBingLang,
  toGoogleLang,
  getLangDisplayName,
  translateWithBing,
  translateWithGoogle,
  translateWithLlm,
  translateWithProvider,
};
