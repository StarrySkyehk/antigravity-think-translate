'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const setup = require('../patch/setup.cjs');

const PATCH_DIR = path.resolve(__dirname, '..', 'patch');
const MAIN_BRIDGE_PATH = path.join(PATCH_DIR, 'main_bridge.js');
const INJECT_RENDERER_PATH = path.join(PATCH_DIR, 'inject_renderer.js');

function buildSyntheticAsar(asarPath, filesMap, extraEntries = {}) {
  const header = { files: {} };
  const payloadChunks = [];
  let offset = 0;

  for (const [relPath, content] of Object.entries(filesMap)) {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const parts = relPath.split('/');
    let node = header;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const dir = parts[i];
      if (!node.files[dir]) node.files[dir] = { files: {} };
      node = node.files[dir];
    }
    const name = parts[parts.length - 1];
    node.files[name] = {
      size: buf.length,
      offset: String(offset),
      integrity: setup.computeIntegrity(buf, setup.ASAR_BLOCK_SIZE),
    };
    payloadChunks.push(buf);
    offset += buf.length;
  }

  for (const [relPath, entryMeta] of Object.entries(extraEntries)) {
    const parts = relPath.split('/');
    let node = header;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const dir = parts[i];
      if (!node.files[dir]) node.files[dir] = { files: {} };
      node = node.files[dir];
    }
    node.files[parts[parts.length - 1]] = entryMeta;
  }

  const headerBuf = setup.buildAsarHeaderBuffer(header);
  const full = Buffer.concat([headerBuf, ...payloadChunks]);
  fs.mkdirSync(path.dirname(asarPath), { recursive: true });
  fs.writeFileSync(asarPath, full);
}

const SAMPLE_AG_ZH_MAIN = [
  'const { app } = require("electron");',
  '// ===== AG_ZH_BEGIN =====',
  'console.log("ag-zh main");',
  '// ===== AG_ZH_END =====',
  '// End of Antigravity Chinese startup dialogs',
  '// ===== GEMINI_NEKO_HUD_BEGIN =====',
  '(function () { globalThis.__GEMINI_NEKO_MAIN_BRIDGE__ = true; })();',
  '// ===== GEMINI_NEKO_HUD_END =====',
  '',
].join('\n');

const SAMPLE_AG_ZH_PRELOAD = [
  'const { contextBridge } = require("electron");',
  '// Antigravity 2.0 Chinese Localization Engine Enhanced',
  '// ===== AG_ZH_BEGIN =====',
  'const __agZhTag = "zh";',
  '// ===== AG_ZH_END =====',
  '// Antigravity 2.0 Chinese Localization Engine End',
  '// ===== GEMINI_NEKO_HUD_BEGIN =====',
  '(function () { globalThis.__GEMINI_NEKO_PRELOAD_HUD__ = true; })();',
  '// ===== GEMINI_NEKO_HUD_END =====',
  '',
].join('\n');

test('patch sources pass vm.Script syntax validation and carry required markers', () => {
  const mainBlock = fs.readFileSync(MAIN_BRIDGE_PATH, 'utf8');
  const rendererBlock = fs.readFileSync(INJECT_RENDERER_PATH, 'utf8');

  assert.ok(mainBlock.includes(setup.MAIN_BEGIN));
  assert.ok(mainBlock.includes(setup.MAIN_END));
  assert.ok(rendererBlock.includes(setup.RENDERER_BEGIN));
  assert.ok(rendererBlock.includes(setup.RENDERER_END));

  assert.equal(setup.validateJsSyntax(mainBlock, 'main_bridge.js').ok, true);
  assert.equal(setup.validateJsSyntax(rendererBlock, 'inject_renderer.js').ok, true);
});

test('block injection is idempotent and coexists byte-for-byte with AG_ZH and GEMINI_NEKO_HUD', () => {
  const mainBlock = fs.readFileSync(MAIN_BRIDGE_PATH, 'utf8');
  const rendererBlock = fs.readFileSync(INJECT_RENDERER_PATH, 'utf8');

  const mainOnce = setup.upsertMarkedBlock(SAMPLE_AG_ZH_MAIN, mainBlock, setup.MAIN_BEGIN, setup.MAIN_END);
  const mainTwice = setup.upsertMarkedBlock(mainOnce, mainBlock, setup.MAIN_BEGIN, setup.MAIN_END);
  assert.equal(mainOnce, mainTwice);
  assert.equal(mainTwice.split(setup.MAIN_BEGIN).length - 1, 1);
  assert.equal(mainTwice.split(setup.MAIN_END).length - 1, 1);
  assert.equal(setup.validateJsSyntax(mainTwice, 'dist/main.js').ok, true);

  const preOnce = setup.upsertMarkedBlock(SAMPLE_AG_ZH_PRELOAD, rendererBlock, setup.RENDERER_BEGIN, setup.RENDERER_END);
  const preTwice = setup.upsertMarkedBlock(preOnce, rendererBlock, setup.RENDERER_BEGIN, setup.RENDERER_END);
  assert.equal(preOnce, preTwice);
  assert.equal(preTwice.split(setup.RENDERER_BEGIN).length - 1, 1);
  assert.equal(preTwice.split(setup.RENDERER_END).length - 1, 1);
  assert.equal(setup.validateJsSyntax(preTwice, 'dist/preload.js').ok, true);

  const markers = setup.detectMarkers(mainTwice, preTwice);
  assert.equal(markers.thinkTranslateInstalled, true);
  assert.equal(markers.agZhLiteral, true);
  assert.equal(markers.zhStartup, true);
  assert.equal(markers.zhEngine, true);
  assert.equal(markers.nekoHudDetected, true);

  const mainRemoved = setup.removeMarkedBlock(mainTwice, setup.MAIN_BEGIN, setup.MAIN_END);
  const preRemoved = setup.removeMarkedBlock(preTwice, setup.RENDERER_BEGIN, setup.RENDERER_END);
  assert.equal(mainRemoved.removed, true);
  assert.equal(preRemoved.removed, true);
  assert.equal(mainRemoved.text, SAMPLE_AG_ZH_MAIN);
  assert.equal(preRemoved.text, SAMPLE_AG_ZH_PRELOAD);
});

test('synthetic ASAR temp copy: install -> install -> check -> doctor -> uninstall preserves unrelated files and integrity', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-asar-test-'));
  const asarPath = path.join(tmpRoot, 'app.asar');
  const pluginDir = path.join(tmpRoot, 'plugin');
  const untouchedJson = JSON.stringify({ name: 'synthetic-app', version: '2.43.1' }, null, 2);
  const untouchedBin = Buffer.from([0x00, 0x01, 0x02, 0xfe, 0xff, 0x42]);

  try {
    buildSyntheticAsar(
      asarPath,
      {
        'package.json': untouchedJson,
        'dist/main.js': SAMPLE_AG_ZH_MAIN,
        'dist/preload.js': SAMPLE_AG_ZH_PRELOAD,
        'assets/blob.bin': untouchedBin,
      },
      {
        'native/addon.node': { size: 123, unpacked: true },
      }
    );

    // Dry-run does not modify ASAR
    const dryRes = setup.installPatch(asarPath, { dryRun: true });
    assert.equal(dryRes.mainChanged, true);
    assert.equal(dryRes.preloadChanged, true);
    assert.equal(setup.readAsarFile(asarPath, 'dist/main.js').toString('utf8'), SAMPLE_AG_ZH_MAIN);
    assert.equal(fs.existsSync(`${asarPath}.tt.bak`), false);

    // First install
    const inst1 = setup.installPatch(asarPath);
    assert.equal(inst1.mainChanged, true);
    assert.equal(inst1.preloadChanged, true);
    assert.equal(inst1.backupCreated, true);
    assert.equal(fs.existsSync(`${asarPath}.tt.bak`), true);

    // Second install is idempotent
    const inst2 = setup.installPatch(asarPath);
    assert.equal(inst2.mainChanged, false);
    assert.equal(inst2.preloadChanged, false);
    assert.equal(inst2.backupCreated, false);

    // Check & doctor confirm integrity + coexistence
    const status = setup.checkStatus(asarPath, pluginDir);
    assert.equal(status.markers.thinkTranslateInstalled, true);
    assert.equal(status.markers.agZhLiteral, true);
    assert.equal(status.markers.zhStartup, true);
    assert.equal(status.markers.zhEngine, true);
    assert.equal(status.markers.nekoHudDetected, true);
    assert.equal(status.integrity.mainOk, true);
    assert.equal(status.integrity.preloadOk, true);

    const doc = setup.doctor(asarPath, pluginDir);
    assert.equal(doc.ok, true);

    // Unrelated files & unpacked metadata remain untouched
    assert.equal(setup.readAsarFile(asarPath, 'package.json').toString('utf8'), untouchedJson);
    assert.ok(setup.readAsarFile(asarPath, 'assets/blob.bin').equals(untouchedBin));
    const { header } = setup.readAsarHeader(asarPath);
    assert.equal(header.files.native.files['addon.node'].unpacked, true);

    // Simulate user updating AG_ZH/NEKO after installing TT, ensure uninstall keeps it!
    const updatedMain = setup.readAsarFile(asarPath, 'dist/main.js').toString('utf8').replace('ag-zh main', 'ag-zh main v2');
    setup.patchAsarFiles(asarPath, { 'dist/main.js': Buffer.from(updatedMain, 'utf8') });

    const uninst = setup.uninstallPatch(asarPath);
    assert.equal(uninst.mainRemoved, true);
    assert.equal(uninst.preloadRemoved, true);
    assert.equal(uninst.markersAfter.thinkTranslateInstalled, false);
    assert.equal(uninst.markersAfter.agZhLiteral, true);
    assert.equal(uninst.markersAfter.nekoHudDetected, true);

    const finalMain = setup.readAsarFile(asarPath, 'dist/main.js').toString('utf8');
    const finalPreload = setup.readAsarFile(asarPath, 'dist/preload.js').toString('utf8');
    assert.equal(finalMain, SAMPLE_AG_ZH_MAIN.replace('ag-zh main', 'ag-zh main v2'));
    assert.equal(finalPreload, SAMPLE_AG_ZH_PRELOAD);
    assert.equal(setup.validateJsSyntax(finalMain, 'dist/main.js').ok, true);
    assert.equal(setup.validateJsSyntax(finalPreload, 'dist/preload.js').ok, true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('syncPlugin preserves user config/cache and excludes tests, node_modules, .git', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-sync-test-'));
  const srcDir = path.join(tmpRoot, 'src');
  const dstDir = path.join(tmpRoot, 'dst');

  try {
    fs.mkdirSync(path.join(srcDir, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(srcDir, 'patch', 'tests'), { recursive: true });
    fs.mkdirSync(path.join(srcDir, 'patch', 'node_modules', 'pkg'), { recursive: true });
    fs.mkdirSync(path.join(srcDir, 'patch', '.git'), { recursive: true });
    fs.mkdirSync(path.join(srcDir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'plugin.json'), '{"name":"think-translate"}\n');
    fs.writeFileSync(path.join(srcDir, 'lib', 'config.cjs'), 'module.exports = {};\n');
    fs.writeFileSync(path.join(srcDir, 'lib', 'config.json'), '{"should":"not overwrite"}\n');
    fs.writeFileSync(path.join(srcDir, 'patch', 'setup.cjs'), '// setup\n');
    fs.writeFileSync(path.join(srcDir, 'patch', 'tests', 'skip.js'), '// skip\n');
    fs.writeFileSync(path.join(srcDir, 'patch', 'node_modules', 'pkg', 'index.js'), '// skip\n');
    fs.writeFileSync(path.join(srcDir, 'patch', '.git', 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(srcDir, 'tests', 'unit.test.cjs'), '// skip\n');

    fs.mkdirSync(path.join(dstDir, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(dstDir, 'config.json'), '{"user":"kept"}\n');
    fs.writeFileSync(path.join(dstDir, 'cache.json'), '{"cached":true}\n');
    fs.writeFileSync(path.join(dstDir, 'lib', 'config.json'), '{"nestedUser":"kept"}\n');

    const res = setup.syncPlugin({ sourceDir: srcDir, targetDir: dstDir });
    assert.ok(fs.existsSync(path.join(dstDir, 'plugin.json')));
    assert.ok(fs.existsSync(path.join(dstDir, 'lib', 'config.cjs')));
    assert.ok(fs.existsSync(path.join(dstDir, 'patch', 'setup.cjs')));
    assert.equal(fs.existsSync(path.join(dstDir, 'tests')), false);
    assert.equal(fs.existsSync(path.join(dstDir, 'patch', 'tests')), false);
    assert.equal(fs.existsSync(path.join(dstDir, 'patch', 'node_modules')), false);
    assert.equal(fs.existsSync(path.join(dstDir, 'patch', '.git')), false);
    assert.equal(fs.readFileSync(path.join(dstDir, 'config.json'), 'utf8'), '{"user":"kept"}\n');
    assert.equal(fs.readFileSync(path.join(dstDir, 'cache.json'), 'utf8'), '{"cached":true}\n');
    assert.equal(fs.readFileSync(path.join(dstDir, 'lib', 'config.json'), 'utf8'), '{"nestedUser":"kept"}\n');
    assert.ok(res.preserved.length >= 1);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('inject_renderer.js enforces React-safe overlay, collapse sync, characterData filter, and exclusion guards', () => {
  const src = fs.readFileSync(INJECT_RENDERER_PATH, 'utf8');
  assert.ok(src.includes('thinking-collapsible-trigger'));
  assert.ok(src.includes('data-tt-orig-hidden'));
  assert.ok(src.includes('data-tt-overlay'));
  assert.ok(src.includes('planner-response-text'));
  assert.ok(src.includes('user-input-step'));
  assert.ok(src.includes('user-message-content'));
  assert.ok(src.includes('.gn-thought-wrap'));
  assert.ok(src.includes('#gemini-neko-pet-root'));
  assert.equal(/\.innerHTML\s*=/.test(src), false, 'must not assign innerHTML');
  assert.equal(/\.nodeValue\s*=/.test(src), false, 'must not mutate React TextNode values');
  assert.ok(src.includes('function isBlockCollapsed(block)'), 'must define collapse sync helper');
  assert.ok(src.includes("trigger.getAttribute('aria-expanded') === 'false'"), 'must hide overlay when aria-expanded is false');
  assert.ok(src.includes('tgt.parentElement'), 'MutationObserver must handle characterData TextNode targets');

  // Behavioral check: simulate collapse -> expand cycle in a lightweight DOM sandbox
  let observerCb = null;
  const makeEl = (tag) => {
    const attrs = new Map();
    const listeners = new Map();
    const children = [];
    const el = {
      nodeType: 1,
      tagName: String(tag).toUpperCase(),
      isConnected: true,
      hidden: false,
      parentNode: null,
      parentElement: null,
      children,
      className: '',
      textContent: '',
      get firstChild() { return children[0] || null; },
      get nextElementSibling() {
        if (!this.parentNode) return null;
        const idx = this.parentNode.children.indexOf(this);
        return idx >= 0 ? this.parentNode.children[idx + 1] || null : null;
      },
      get nextSibling() { return this.nextElementSibling; },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      hasAttribute(k) { return attrs.has(k); },
      removeAttribute(k) { attrs.delete(k); },
      appendChild(child) {
        if (!child) return child;
        if (child._isFrag) {
          for (const c of child.children.splice(0)) this.appendChild(c);
          return child;
        }
        child.parentNode = this;
        child.parentElement = this;
        child.isConnected = true;
        children.push(child);
        return child;
      },
      insertBefore(newNode, refNode) {
        const idx = children.indexOf(refNode);
        newNode.parentNode = this;
        newNode.parentElement = this;
        newNode.isConnected = true;
        if (idx >= 0) children.splice(idx, 0, newNode);
        else children.push(newNode);
        return newNode;
      },
      removeChild(child) {
        const idx = children.indexOf(child);
        if (idx >= 0) children.splice(idx, 1);
        child.parentNode = null;
        child.parentElement = null;
        child.isConnected = false;
        return child;
      },
      replaceChildren(node) {
        children.length = 0;
        if (node) this.appendChild(node);
      },
      closest(sel) {
        let cur = this;
        while (cur && cur.nodeType === 1) {
          if (sel.includes(`[${cur.hasAttribute('data-tt-root') ? 'data-tt-root' : '__none__'}]`)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      querySelectorAll() { return []; },
    };
    return el;
  };

  const wrapper = makeEl('div');
  const trigger = makeEl('button');
  trigger.setAttribute('data-testid', 'thinking-collapsible-trigger');
  trigger.setAttribute('aria-expanded', 'true');
  trigger.textContent = 'Thought for 2s';
  const bodyEl = makeEl('div');
  bodyEl.children.push({ nodeType: 3, nodeValue: 'Let us inspect the configuration file carefully.', parentElement: bodyEl, nextSibling: null });
  Object.defineProperty(bodyEl, 'textContent', {
    get() { return 'Let us inspect the configuration file carefully.'; },
  });
  wrapper.appendChild(trigger);
  wrapper.appendChild(bodyEl);

  const head = makeEl('head');
  const docBody = makeEl('body');
  docBody.appendChild(wrapper);
  const scheduled = [];
  const doc = {
    readyState: 'complete',
    head,
    body: docBody,
    documentElement: docBody,
    getElementById: () => null,
    createElement: (tag) => makeEl(tag),
    createDocumentFragment: () => ({ _isFrag: true, children: [], appendChild(c) { this.children.push(c); return c; } }),
    querySelectorAll(sel) {
      if (sel.includes('thinking-collapsible-trigger')) return [trigger];
      return [];
    },
    addEventListener() {},
  };

  const win = {
    top: null,
    getComputedStyle: (el) => ({ display: el.hidden ? 'none' : 'block', visibility: 'visible' }),
  };
  win.top = win;

  const sandbox = {
    window: win,
    document: doc,
    globalThis: {},
    require: (id) => {
      if (id === 'electron') {
        return {
          ipcRenderer: {
            invoke: async (ch, payload) => {
              if (ch === 'think-translate:get-config') {
                return { ok: true, config: { enabled: true, autoTranslate: true, targetLang: 'zh-CN', defaultViewMode: 'translated', provider: 'bing' } };
              }
              if (ch === 'think-translate:translate-batch') {
                return { ok: true, results: payload.items.map((it) => ({ id: it.id, ok: true, text: `译文:${it.text}`, provider: 'bing' })) };
              }
              return { ok: false };
            },
          },
        };
      }
      throw new Error(`unexpected require: ${id}`);
    },
    MutationObserver: class {
      constructor(cb) { observerCb = cb; }
      observe() {}
    },
    setTimeout: (fn) => { scheduled.push(fn); return scheduled.length; },
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    Date,
    console,
  };

  vm.runInNewContext(src, sandbox, { filename: 'inject_renderer.js' });

  return (async () => {
    // Wait for initial refreshConfig().finally(scanOnce) microtasks
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    const root = wrapper.children.find((c) => c.getAttribute('data-tt-root') === '1');
    assert.ok(root, 'should inject data-tt-root before bodyEl');
    assert.equal(root.hidden, false);

    // Run queued translation timer
    while (scheduled.length > 0) {
      const fn = scheduled.shift();
      fn();
    }
    await new Promise((r) => setImmediate(r));
    assert.equal(bodyEl.getAttribute('data-tt-orig-hidden'), '1', 'original body hidden after translation');

    // MutationObserver ignores characterData inside data-tt-root
    const textNodeInsideRoot = { nodeType: 3, parentElement: root };
    observerCb([{ type: 'characterData', target: textNodeInsideRoot }]);
    assert.equal(scheduled.length, 0, 'characterData inside data-tt-root must not schedule a scan');

    // Simulate collapse via aria-expanded="false" without unmounting bodyEl
    trigger.setAttribute('aria-expanded', 'false');
    observerCb([{ type: 'childList', target: trigger }]);
    while (scheduled.length > 0) {
      scheduled.shift()();
    }
    assert.equal(root.hidden, true, 'root overlay must hide when trigger collapses');
    assert.equal(bodyEl.hasAttribute('data-tt-orig-hidden'), false, 'orig-hidden flag must clear on collapse');

    // Simulate re-expand
    trigger.setAttribute('aria-expanded', 'true');
    observerCb([{ type: 'childList', target: trigger }]);
    while (scheduled.length > 0) {
      scheduled.shift()();
    }
    assert.equal(root.hidden, false, 'root overlay must reappear on re-expand');
    assert.equal(bodyEl.getAttribute('data-tt-orig-hidden'), '1', 'cached translation hides original immediately on re-expand');
  })();
});

test('main_bridge.js forwards IPC to sidecar, enforces allowlist, and degrades gracefully', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-home-test-'));
  const pluginDir = path.join(tmpHome, '.gemini', 'config', 'plugins', 'think-translate');
  fs.mkdirSync(pluginDir, { recursive: true });

  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = body ? JSON.parse(body) : null;
      received.push({ method: req.method, url: req.url, body: parsed });
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/healthz') {
        res.end(JSON.stringify({ ok: true }));
      } else if (req.url === '/api/config' && req.method === 'GET') {
        res.end(JSON.stringify({
          ok: true,
          config: {
            enabled: true,
            targetLang: 'zh-CN',
            provider: 'bing',
            llm: { baseUrl: 'https://api.deepseek.com/chat/completions', model: 'deepseek-chat', apiKey: 'sk-SECRET-12345' },
          },
        }));
      } else if (req.url === '/api/config' && req.method === 'POST') {
        res.end(JSON.stringify({ ok: true, config: { enabled: true, targetLang: parsed.targetLang || 'zh-CN', provider: 'bing' } }));
      } else if (req.url === '/api/translate' && req.method === 'POST') {
        res.end(JSON.stringify({ ok: true, text: `译:${parsed.text}`, provider: 'bing', cached: false, elapsedMs: 5 }));
      } else if (req.url === '/api/translate/batch' && req.method === 'POST') {
        res.end(JSON.stringify({
          ok: true,
          results: parsed.items.map((it) => ({ id: it.id, ok: true, text: `译:${it.text}`, provider: 'bing' })),
          total: parsed.items.length,
          succeeded: parsed.items.length,
          failed: 0,
        }));
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ ok: false, error: 'not_found' }));
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  fs.writeFileSync(
    path.join(pluginDir, 'runtime_server.json'),
    JSON.stringify({ port, pid: process.pid, url: `http://127.0.0.1:${port}` })
  );

  const handlers = new Map();
  const mockElectron = {
    ipcMain: {
      handle(channel, fn) {
        handlers.set(channel, fn);
      },
    },
  };
  const mockOs = {
    ...os,
    homedir: () => tmpHome,
  };
  const mockRequire = (id) => {
    if (id === 'electron') return mockElectron;
    if (id === 'os') return mockOs;
    return require(id);
  };

  try {
    const code = fs.readFileSync(MAIN_BRIDGE_PATH, 'utf8');
    const sandbox = {
      require: mockRequire,
      console,
      process: { ...process, env: { ...process.env, THINK_TRANSLATE_HOME: '' } },
      URL,
      Buffer,
      setTimeout,
      clearTimeout,
      globalThis: {},
    };
    vm.runInNewContext(code, sandbox, { filename: 'main_bridge.js' });

    const trustedEvent = { senderFrame: { url: 'file:///app/index.html' } };
    const untrustedEvent = { senderFrame: { url: 'https://evil.example.com/' } };

    // Untrusted sender rejected
    const blocked = await handlers.get('think-translate:get-config')(untrustedEvent);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error, 'untrusted_sender');

    // Config strips secret apiKey and exposes hasApiKey
    const cfgRes = await handlers.get('think-translate:get-config')(trustedEvent);
    assert.equal(cfgRes.ok, true);
    assert.equal(cfgRes.source, 'sidecar');
    assert.equal(cfgRes.config.llm.hasApiKey, true);
    assert.equal('apiKey' in cfgRes.config.llm, false);

    // set-pref strips disallowed llm/apiKey fields
    const prefRes = await handlers.get('think-translate:set-pref')(trustedEvent, {
      targetLang: 'ja',
      llm: { apiKey: 'hacked' },
      evilKey: 123,
    });
    assert.equal(prefRes.ok, true);
    const postCfg = received.find((r) => r.method === 'POST' && r.url === '/api/config');
    assert.deepEqual(postCfg.body, { targetLang: 'ja' });

    // Translate and batch
    const trRes = await handlers.get('think-translate:translate')(trustedEvent, { text: 'Hello' });
    assert.equal(trRes.ok, true);
    assert.equal(trRes.text, '译:Hello');
    assert.equal(trRes.via, 'sidecar');

    const batchRes = await handlers.get('think-translate:translate-batch')(trustedEvent, {
      items: [{ id: 0, text: 'One' }, { id: 1, text: 'Two' }],
    });
    assert.equal(batchRes.ok, true);
    assert.equal(batchRes.results.length, 2);

    // Status
    const statusRes = await handlers.get('think-translate:status')(trustedEvent);
    assert.equal(statusRes.sidecarOnline, true);
    assert.equal(statusRes.sidecarPort, port);

    // Graceful degradation when sidecar goes down & no local lib
    await new Promise((resolve) => server.close(resolve));
    const downRes = await handlers.get('think-translate:translate')(trustedEvent, { text: 'Offline' });
    assert.equal(downRes.ok, false);
    assert.equal(downRes.error, 'sidecar_unavailable');
  } finally {
    try { server.close(); } catch {}
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('Windows .bat scripts use CRLF line endings, chcp 65001, and invoke setup.cjs', () => {
  const bats = ['双击安装翻译补丁.bat', '卸载还原.bat', '检查状态.bat'];
  for (const name of bats) {
    const raw = fs.readFileSync(path.join(PATCH_DIR, name), 'utf8');
    assert.ok(raw.includes('chcp 65001'), `${name} missing chcp 65001`);
    assert.ok(raw.includes('setup.cjs'), `${name} missing setup.cjs`);
    assert.ok(raw.includes('pause'), `${name} missing pause`);
    assert.equal(raw.includes('\r\n'), true, `${name} must contain CRLF`);
    const withoutCrlf = raw.replace(/\r\n/g, '');
    assert.equal(withoutCrlf.includes('\n'), false, `${name} must not contain bare LF`);
  }
});
