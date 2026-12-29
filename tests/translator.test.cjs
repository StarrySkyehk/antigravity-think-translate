'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  DEFAULT_CONFIG,
  SUPPORTED_LANGS,
  loadConfig,
  saveConfig,
  updateConfig,
  redactConfig,
} = require('../lib/config.cjs');
const { protectText, restoreText, restoreWithStats } = require('../lib/protect.cjs');
const {
  splitIntoChunks,
  splitIntoChunkParts,
  shouldSkipTranslation,
} = require('../lib/chunker.cjs');
const { TranslationCache, makeCacheKey } = require('../lib/cache.cjs');
const {
  clearBingTokenCache,
  normalizeLlmUrl,
  translateWithBing,
  translateWithGoogle,
  translateWithLlm,
} = require('../lib/providers.cjs');
const { Translator, resolveProviderChain } = require('../lib/translator.cjs');

function makeTempDir(prefix = 'tt-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeJwt(expSecondsFromNow) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const exp = Math.floor(Date.now() / 1000) + expSecondsFromNow;
  const payload = Buffer.from(JSON.stringify({ exp })).toString('base64url');
  return `${header}.${payload}.sig`;
}

// ---------------------------------------------------------------------------
// protect.cjs
// ---------------------------------------------------------------------------

test('protect/restore handles code blocks, inline code, URLs, Windows/POSIX paths, CLI flags and env vars', () => {
  const input = [
    'First read `config.json` and check https://example.com/docs/api?a=1.',
    'Open C:\\Users\\demo\\app.js, e:/src/index.ts, and /usr/bin/node (or and/or stay untouched).',
    'Run with --sync-plugin --api-version=3.0 using %USERPROFILE% and $HOME.',
    '```js',
    'const url = "https://keep.me";',
    'console.log("C:\\\\keep\\\\path", "$&");',
    '```',
  ].join('\n');

  const { text: protectedStr, tokens, count } = protectText(input);
  assert.ok(count >= 9, `expected >= 9 protected tokens, got ${count}`);
  assert.ok(!protectedStr.includes('config.json'));
  assert.ok(!protectedStr.includes('https://example.com/docs/api?a=1'));
  assert.ok(!protectedStr.includes('C:\\Users\\demo\\app.js'));
  assert.ok(!protectedStr.includes('e:/src/index.ts'));
  assert.ok(!protectedStr.includes('/usr/bin/node'));
  assert.ok(!protectedStr.includes('--sync-plugin'));
  assert.ok(!protectedStr.includes('--api-version=3.0'));
  assert.ok(!protectedStr.includes('%USERPROFILE%'));
  assert.ok(!protectedStr.includes('$HOME'));
  assert.ok(!protectedStr.includes('const url ='));
  assert.ok(protectedStr.includes('and/or'), 'normal ratio and/or must not be protected as a path');
  assert.ok(protectedStr.includes('.'), 'trailing sentence punctuation must remain outside placeholder');

  const restored = restoreText(protectedStr, tokens);
  assert.equal(restored, input);
});

test('protect/restore tolerates engine-mangled placeholders and avoids collision with literal [[TT_0]]', () => {
  const input = 'Literal [[TT_0]] stays literal, while `foo()` is protected.';
  const { text: protectedStr, tokens } = protectText(input);
  assert.equal(tokens.length, 1);
  assert.equal(tokens[0].placeholder, '[[TT_1]]');

  // Simulate translator adding spaces, changing case, and using full-width brackets
  const mangled = protectedStr.replace('[[TT_1]]', '［［ tt _ 1 ］］');
  const res = restoreWithStats(mangled, tokens);
  assert.equal(res.missingCount, 0);
  assert.equal(res.restoredCount, 1);
  assert.ok(res.text.includes('Literal [[TT_0]]'));
  assert.ok(res.text.includes('`foo()`'));
});

test('protect respects protectCli=false', () => {
  const input = 'Use --verbose with $HOME and `cmd`.';
  const { text: protectedStr, tokens } = protectText(input, { protectCli: false });
  assert.equal(tokens.length, 1);
  assert.ok(protectedStr.includes('--verbose'));
  assert.ok(protectedStr.includes('$HOME'));
  assert.ok(!protectedStr.includes('`cmd`'));
});

test('restore handles single-bracket collapse and preserves $& replacement sequences verbatim', () => {
  const input = 'Replace using `a.replace(/x/g, "$&$1")` here.';
  const { text: protectedStr, tokens } = protectText(input);
  const collapsed = protectedStr.replace('[[TT_0]]', '[TT_0]');
  const restored = restoreText(collapsed, tokens);
  assert.equal(restored, input);
});

// ---------------------------------------------------------------------------
// chunker.cjs
// ---------------------------------------------------------------------------

test('splitIntoChunks packs paragraphs and preserves exact separators when rejoined', () => {
  const p1 = 'Paragraph one. '.repeat(20); // ~300 chars
  const p2 = 'Paragraph two. '.repeat(20);
  const p3 = 'Paragraph three. '.repeat(20);
  const text = `${p1}\n\n${p2}\n\n${p3}`;

  const parts = splitIntoChunkParts(text, 450);
  assert.equal(parts.length, 3);
  for (const part of parts) {
    assert.ok(part.text.length <= 450, `chunk too large: ${part.text.length}`);
  }
  const rejoined = parts.map((p) => p.text + p.separator).join('');
  assert.equal(rejoined, text);
});

test('splitIntoChunks splits oversized single paragraph safely without breaking placeholders', () => {
  const sentence = 'This is a long sentence referencing [[TT_12345]] and checking state. ';
  const big = sentence.repeat(12);
  const chunks = splitIntoChunks(big, 220);
  assert.ok(chunks.length >= 3);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 260);
    // Every [[TT_12345]] occurrence inside a chunk must be intact
    const opens = (chunk.match(/\[\[TT_/g) || []).length;
    const full = (chunk.match(/\[\[TT_12345\]\]/g) || []).length;
    assert.equal(opens, full, `placeholder split across chunk boundary: ${chunk}`);
  }
});

test('shouldSkipTranslation applies heuristics correctly after stripping code/paths/URLs', () => {
  assert.equal(shouldSkipTranslation('', 'zh-CN'), true);
  assert.equal(shouldSkipTranslation('   \n  ', 'zh-CN'), true);
  assert.equal(shouldSkipTranslation('```js\nconst a = 1;\n```\nhttps://example.com C:\\foo\\bar.js', 'zh-CN'), true);
  assert.equal(shouldSkipTranslation('我先检查一下 `config.json` 和 C:\\app\\server.cjs 的内容。', 'zh-CN'), true);
  assert.equal(shouldSkipTranslation('Let me inspect `config.json` and fix the race condition.', 'zh-CN'), false);
  assert.equal(shouldSkipTranslation('This is already written in English only.', 'en'), true);
  assert.equal(shouldSkipTranslation('这是一段需要翻译成英文的思考过程。', 'en'), false);
});

// ---------------------------------------------------------------------------
// cache.cjs
// ---------------------------------------------------------------------------

test('makeCacheKey uses exact sha256(provider|sourceLang|targetLang|text)', () => {
  const key = makeCacheKey('bing', 'auto', 'zh-CN', 'Hello world');
  const expected = crypto.createHash('sha256').update('bing|auto|zh-CN|Hello world', 'utf8').digest('hex');
  assert.equal(key, expected);
});

test('TranslationCache supports hit rate, LRU eviction, persistence, reload, clear, and corrupt recovery', () => {
  const dir = makeTempDir('tt-cache-');
  try {
    const cache = new TranslationCache({ dataDir: dir, maxEntries: 10, flushDelayMs: 60 });
    assert.equal(cache.get('missing'), null);

    for (let i = 0; i < 12; i++) {
      if (i === 10) cache.get('k0'); // Touch k0 right before eviction so k1 & k2 become oldest
      cache.set(`k${i}`, { text: `v${i}`, provider: 'bing', sourceLang: 'auto', targetLang: 'zh-CN' });
    }

    const stats = cache.getStats();
    assert.equal(stats.entries, 10);
    assert.equal(stats.evictions, 2);
    assert.ok(cache.get('k0') !== null, 'touched LRU entry k0 should remain');
    assert.equal(cache.get('k1'), null, 'oldest untouched entry k1 should be evicted');
    assert.equal(cache.get('k2'), null, 'second oldest untouched entry k2 should be evicted');

    cache.flush();
    assert.ok(fs.existsSync(path.join(dir, 'cache.json')));

    const reloaded = new TranslationCache({ dataDir: dir, maxEntries: 10 });
    assert.equal(reloaded.get('k11').text, 'v11');
    assert.equal(reloaded.getStats().entries, 10);

    reloaded.clear();
    assert.equal(reloaded.getStats().entries, 0);
    assert.equal(fs.existsSync(path.join(dir, 'cache.json')), false);

    // Corrupt file recovery
    fs.writeFileSync(path.join(dir, 'cache.json'), '{broken json', 'utf8');
    const recovered = new TranslationCache({ dataDir: dir, maxEntries: 10 });
    assert.equal(recovered.getStats().entries, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// config.cjs
// ---------------------------------------------------------------------------

test('config atomic save/load, normalization, apiKey preservation, and redaction', () => {
  const dir = makeTempDir('tt-cfg-');
  try {
    const initial = loadConfig(dir);
    assert.equal(initial.provider, DEFAULT_CONFIG.provider);
    assert.equal(initial.targetLang, 'zh-CN');
    assert.ok(SUPPORTED_LANGS.includes('ja'));

    const saved = saveConfig(
      {
        enabled: true,
        targetLang: 'zh_hans',
        provider: 'llm',
        fallbackOrder: ['llm', 'bing', 'invalid', 'google'],
        llm: {
          baseUrl: 'https://api.deepseek.com/chat/completions',
          apiKey: 'sk-1234567890abcdef',
          model: 'deepseek-chat',
        },
        timeoutMs: 9999999,
      },
      dir
    );
    assert.equal(saved.targetLang, 'zh-CN');
    assert.deepEqual(saved.fallbackOrder, ['llm', 'bing', 'google']);
    assert.equal(saved.timeoutMs, 120000);

    const redacted = redactConfig(saved);
    assert.equal(redacted.llm.hasApiKey, true);
    assert.equal('apiKey' in redacted.llm, false, 'redacted config must not include raw apiKey field');
    assert.ok(!JSON.stringify(redacted).includes('sk-1234567890abcdef'));

    // Empty / masked apiKey must preserve existing key
    const updated1 = updateConfig({ targetLang: 'ja', llm: { apiKey: '' } }, dir);
    assert.equal(updated1.targetLang, 'ja');
    assert.equal(updated1.llm.apiKey, 'sk-1234567890abcdef');

    const updated2 = updateConfig({ llm: { apiKey: redacted.llm.apiKeyMasked } }, dir);
    assert.equal(updated2.llm.apiKey, 'sk-1234567890abcdef');

    // Explicit clearApiKey clears it
    const updated3 = updateConfig({ llm: { clearApiKey: true } }, dir);
    assert.equal(updated3.llm.apiKey, '');
    assert.equal(redactConfig(updated3).llm.hasApiKey, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// providers.cjs
// ---------------------------------------------------------------------------

test('translateWithBing caches JWT token, retries on 401, and falls back to translatetext endpoint', async () => {
  clearBingTokenCache();
  let authCalls = 0;
  let cogCalls = 0;
  let fallbackCalls = 0;
  const jwt1 = makeFakeJwt(600);
  const jwt2 = makeFakeJwt(600);

  const mockFetch = async (url, init) => {
    if (url.includes('edge.microsoft.com/translate/auth')) {
      authCalls += 1;
      return { ok: true, status: 200, text: async () => (authCalls === 1 ? jwt1 : jwt2) };
    }
    if (url.includes('api-edge.cognitive.microsofttranslator.com/translate')) {
      cogCalls += 1;
      if (cogCalls === 2) {
        return { ok: false, status: 401, json: async () => ({}) };
      }
      if (cogCalls >= 4) {
        return { ok: false, status: 503, json: async () => ({}) };
      }
      assert.equal(init.method, 'POST');
      return {
        ok: true,
        status: 200,
        json: async () => [{ detectedLanguage: { language: 'en' }, translations: [{ text: '你好世界' }] }],
      };
    }
    if (url.includes('edge.microsoft.com/translate/translatetext')) {
      fallbackCalls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => [{ translations: [{ text: '来自备用端点' }] }],
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  // Call 1: fetches auth token + cognitive API
  const r1 = await translateWithBing('Hello world', { targetLang: 'zh-CN', fetchImpl: mockFetch });
  assert.equal(r1.text, '你好世界');
  assert.equal(r1.detectedSourceLang, 'en');
  assert.equal(authCalls, 1);

  // Call 2: hits 401 -> refreshes token -> retries cognitive API
  const r2 = await translateWithBing('Hello again', { targetLang: 'zh-CN', fetchImpl: mockFetch });
  assert.equal(r2.text, '你好世界');
  assert.equal(authCalls, 2);

  // Call 3: cognitive API 503 -> falls back to edge translatetext endpoint
  const r3 = await translateWithBing('Hello fallback', { targetLang: 'zh-CN', fetchImpl: mockFetch });
  assert.equal(r3.text, '来自备用端点');
  assert.equal(fallbackCalls, 1);
  clearBingTokenCache();
});

test('translateWithGoogle parses multi-segment responses and uses POST for long texts', async () => {
  const seen = [];
  const mockFetch = async (url, init) => {
    seen.push({ url, method: init.method, body: init.body });
    return {
      ok: true,
      status: 200,
      json: async () => [
        [['你好', 'Hello'], ['，世界', ', world']],
        null,
        'en',
      ],
    };
  };

  const shortRes = await translateWithGoogle('Hello, world', { targetLang: 'zh-CN', fetchImpl: mockFetch });
  assert.equal(shortRes.text, '你好，世界');
  assert.equal(shortRes.detectedSourceLang, 'en');
  assert.equal(seen[0].method, 'GET');

  const longText = 'A'.repeat(1500);
  await translateWithGoogle(longText, { targetLang: 'zh-CN', fetchImpl: mockFetch });
  assert.equal(seen[1].method, 'POST');
  assert.ok(seen[1].body.includes('q='));
});

test('translateWithLlm normalizes URL, sends strict system prompt, and rejects missing key on remote URL', async () => {
  assert.equal(normalizeLlmUrl('https://api.deepseek.com'), 'https://api.deepseek.com/chat/completions');
  assert.equal(normalizeLlmUrl('https://api.openai.com/v1'), 'https://api.openai.com/v1/chat/completions');
  assert.equal(
    normalizeLlmUrl('https://api.deepseek.com/chat/completions'),
    'https://api.deepseek.com/chat/completions'
  );

  await assert.rejects(
    () =>
      translateWithLlm('Hello', {
        targetLang: 'zh-CN',
        llm: { baseUrl: 'https://api.deepseek.com', apiKey: '', model: 'deepseek-chat' },
        fetchImpl: async () => {
          throw new Error('should not fetch');
        },
      }),
    /llm_api_key_missing/
  );

  let capturedBody = null;
  const res = await translateWithLlm('Check [[TT_0]] carefully.', {
    targetLang: 'zh-CN',
    llm: {
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'sk-test-key',
      model: 'deepseek-chat',
      temperature: 0.1,
    },
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://api.deepseek.com/chat/completions');
      assert.equal(init.headers.Authorization, 'Bearer sk-test-key');
      capturedBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: '仔细检查 [[TT_0]]。' } }],
        }),
      };
    },
  });

  assert.equal(res.text, '仔细检查 [[TT_0]]。');
  assert.equal(capturedBody.model, 'deepseek-chat');
  assert.ok(capturedBody.messages[0].content.includes('[[TT_0]]'));
  assert.ok(capturedBody.messages[0].content.includes('ONLY the translated text'));
});

// ---------------------------------------------------------------------------
// translator.cjs
// ---------------------------------------------------------------------------

test('Translator caches results, falls back bing->google, supports force, disabled, and AbortSignal', async () => {
  const dir = makeTempDir('tt-orch-');
  try {
    let bingCalls = 0;
    let googleCalls = 0;

    const translator = new Translator({
      dataDir: dir,
      config: {
        enabled: true,
        provider: 'bing',
        fallbackOrder: ['bing', 'google'],
        targetLang: 'zh-CN',
      },
      providers: {
        bing: async (text) => {
          bingCalls += 1;
          if (text.includes('FAIL_BING')) {
            throw new Error('bing down');
          }
          return { text: `ZH:${text}`, provider: 'bing', detectedSourceLang: 'en' };
        },
        google: async (text) => {
          googleCalls += 1;
          return { text: `GZH:${text}`, provider: 'google', detectedSourceLang: 'en' };
        },
      },
    });

    const sample = 'Let me check `config.json` and C:\\foo\\bar.js now.';
    const r1 = await translator.translate(sample);
    assert.equal(r1.ok, true);
    assert.equal(r1.provider, 'bing');
    assert.equal(r1.cached, false);
    assert.ok(r1.text.includes('`config.json`'));
    assert.ok(r1.text.includes('C:\\foo\\bar.js'));
    assert.equal(bingCalls, 1);

    // Second call hits cache
    const r2 = await translator.translate(sample);
    assert.equal(r2.ok, true);
    assert.equal(r2.cached, true);
    assert.equal(r2.text, r1.text);
    assert.equal(bingCalls, 1);

    // force=true bypasses cache
    const r3 = await translator.translate(sample, { force: true });
    assert.equal(r3.cached, false);
    assert.equal(bingCalls, 2);

    // Fallback bing -> google
    const r4 = await translator.translate('Please handle FAIL_BING gracefully.');
    assert.equal(r4.ok, true);
    assert.equal(r4.provider, 'google');
    assert.equal(googleCalls, 1);
    assert.ok(Array.isArray(r4.errors) && r4.errors.length === 1);

    // Disabled returns skipped without calling providers
    const r5 = await translator.translate('Another sentence.', { enabled: false });
    assert.equal(r5.ok, true);
    assert.equal(r5.skipped, true);
    assert.equal(r5.provider, 'disabled');

    // AbortSignal stops before fallback
    const ac = new AbortController();
    ac.abort(new Error('user_cancel'));
    const r6 = await translator.translate('Abort me now.', { signal: ac.signal });
    assert.equal(r6.ok, false);
    assert.equal(r6.errors[0].error, 'aborted');

    // Batch preserves ordering and ids
    const batch = await translator.translateBatch(
      [
        { id: 'a', text: 'First thought paragraph.' },
        { id: 'b', text: 'Second thought paragraph.' },
      ],
      { concurrency: 2 }
    );
    assert.equal(batch.ok, true);
    assert.equal(batch.total, 2);
    assert.equal(batch.results[0].id, 'a');
    assert.equal(batch.results[1].id, 'b');

    // testProvider does not fall back
    const probe = await translator.testProvider('bing', { sampleText: 'FAIL_BING test sentence' });
    assert.equal(probe.ok, false);
    assert.equal(probe.provider, 'bing');

    assert.deepEqual(resolveProviderChain('llm', ['bing', 'google']), ['llm', 'bing', 'google']);
    translator.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
