// ===== THINK_TRANSLATE_RENDERER_BEGIN =====
(function () {
  try {
    if (window.top !== window || globalThis.__THINK_TRANSLATE_RENDERER__) return;
    globalThis.__THINK_TRANSLATE_RENDERER__ = true;

    const { ipcRenderer } = require('electron');

    const STYLE_ID = 'think-translate-style';
    const ROOT_ATTR = 'data-tt-root';
    const TOOLBAR_ATTR = 'data-tt-toolbar';
    const OVERLAY_ATTR = 'data-tt-overlay';
    const ORIG_HIDDEN_ATTR = 'data-tt-orig-hidden';
    const BOUND_ATTR = 'data-tt-bound';

    const SCAN_DEBOUNCE_MS = 180;
    const STREAM_TAIL_DEBOUNCE_MS = 950;
    const CONFIG_POLL_MS = 4000;
    const MAX_PARAGRAPH_CACHE = 400;
    const TEXT_COLOR_HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

    const EXCLUDED_SELECTOR = [
      `[${ROOT_ATTR}]`,
      `[${TOOLBAR_ATTR}]`,
      `[${OVERLAY_ATTR}]`,
      '.gn-thought-wrap',
      '#gemini-neko-pet-root',
      '#gemini-neko-stats-bar',
      '#gemini-neko-observer-modal',
      '#gemini-neko-daily-modal',
      '[data-testid="planner-response-text"]',
      '[data-testid="user-input-step"]',
      '[data-testid="user-message-content"]',
      '[data-testid="conversation-row-sidebar"]',
      'textarea',
      'input',
      '[contenteditable="true"]',
    ].join(', ');

    const THINK_LABEL_RE =
      /^(thought|thinking|reasoning|思考|思考过程|深度思考|思考中)(?:\s+for\s+[\d.]+(?:ms|s|m)|\s*[:：·•(（]|\.{0,3}$|…$)/i;
    const STREAMING_LABEL_RE = /^(thinking|reasoning|思考中)(?:\.{0,3}|…)?$/i;
    const DONE_LABEL_RE = /^(thought\s+for|思考过程|深度思考|已思考)/i;
    const BLOCK_TAGS = new Set([
      'P',
      'DIV',
      'LI',
      'H1',
      'H2',
      'H3',
      'H4',
      'H5',
      'H6',
      'BLOCKQUOTE',
      'TR',
      'SECTION',
      'ARTICLE',
    ]);

    const PROVIDER_LABELS = {
      bing: 'Bing',
      google: 'Google',
      llm: 'LLM',
    };

    const state = {
      config: {
        enabled: true,
        autoTranslate: true,
        sourceLang: 'auto',
        targetLang: 'zh-CN',
        defaultViewMode: 'translated',
        textColor: 'auto',
        provider: 'bing',
        protectCode: true,
        protectCli: true,
      },
      blocksByBody: new WeakMap(),
      activeBlocks: new Set(),
      paraCache: new Map(),
      scanTimer: null,
      configTimer: null,
      observer: null,
      disposed: false,
    };

    function injectStyles() {
      if (document.getElementById(STYLE_ID)) return;
      const head = document.head || document.documentElement;
      if (!head) return;
      const style = document.createElement('style');
      style.id = STYLE_ID;
      style.textContent = `
        [${ORIG_HIDDEN_ATTR}="1"] {
          display: none !important;
        }
        [${ROOT_ATTR}="1"] {
          --tt-bg: rgba(255, 255, 255, 0.04);
          --tt-border: rgba(255, 255, 255, 0.16);
          --tt-fg: rgba(255, 255, 255, 0.88);
          --tt-text-fg: rgba(255, 255, 255, 0.78);
          --tt-muted: rgba(255, 255, 255, 0.56);
          --tt-accent: #7ab7ff;
          --tt-active-bg: rgba(122, 183, 255, 0.18);
          --tt-code-bg: rgba(255, 255, 255, 0.08);
          --tt-danger: #f28b82;
          box-sizing: border-box;
          display: block;
          width: 100%;
          max-width: 100%;
          margin: 4px 0 6px 0;
          padding: 0;
          font-size: inherit;
          line-height: 1.55;
          color: var(--tt-text-fg);
          position: relative;
        }
        [${ROOT_ATTR}="1"][data-tt-theme="light"] {
          --tt-bg: rgba(0, 0, 0, 0.03);
          --tt-border: rgba(0, 0, 0, 0.14);
          --tt-fg: rgba(0, 0, 0, 0.84);
          --tt-text-fg: rgba(0, 0, 0, 0.72);
          --tt-muted: rgba(0, 0, 0, 0.52);
          --tt-accent: #1a73e8;
          --tt-active-bg: rgba(26, 115, 232, 0.12);
          --tt-code-bg: rgba(0, 0, 0, 0.05);
          --tt-danger: #c5221f;
        }
        [${TOOLBAR_ATTR}="1"] {
          display: flex;
          align-items: center;
          gap: 10px;
          margin: 2px 0 6px 0;
          padding: 0;
          border: none;
          background: transparent;
          font-size: 12px;
          line-height: 1.4;
          color: var(--tt-muted);
          user-select: none;
        }
        [${TOOLBAR_ATTR}="1"] .tt-seg {
          display: inline-flex;
          align-items: center;
          gap: 8px;
        }
        [${TOOLBAR_ATTR}="1"] button.tt-btn {
          appearance: none;
          border: none;
          background: transparent;
          color: var(--tt-muted);
          font-size: 12px;
          line-height: 1.4;
          padding: 0;
          cursor: pointer;
          font-family: inherit;
          text-decoration: none;
          opacity: 0.78;
          transition: opacity 120ms ease, color 120ms ease;
        }
        [${TOOLBAR_ATTR}="1"] button.tt-btn:hover {
          opacity: 1;
          color: var(--tt-fg);
          text-decoration: underline;
          text-underline-offset: 2px;
        }
        [${TOOLBAR_ATTR}="1"] button.tt-btn.tt-secondary {
          opacity: 0;
          pointer-events: none;
          font-size: 11px;
        }
        [${ROOT_ATTR}="1"]:hover [${TOOLBAR_ATTR}="1"] button.tt-btn.tt-secondary,
        [${TOOLBAR_ATTR}="1"] button.tt-btn.tt-secondary:focus-visible,
        [${TOOLBAR_ATTR}="1"] button.tt-btn.tt-secondary[aria-pressed="true"] {
          opacity: 0.7;
          pointer-events: auto;
        }
        [${TOOLBAR_ATTR}="1"] button.tt-btn.tt-secondary:hover {
          opacity: 1;
        }
        [${TOOLBAR_ATTR}="1"] button.tt-btn[aria-pressed="true"] {
          color: var(--tt-fg);
          opacity: 0.92;
        }
        [${TOOLBAR_ATTR}="1"] .tt-status {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          font-size: 11px;
          color: var(--tt-muted);
          opacity: 0.78;
        }
        [${TOOLBAR_ATTR}="1"] .tt-status[data-tone="error"] {
          color: var(--tt-danger);
          opacity: 1;
        }
        [${TOOLBAR_ATTR}="1"] button.tt-retry {
          appearance: none;
          border: none;
          background: transparent;
          color: var(--tt-fg);
          font-size: 11px;
          padding: 0;
          cursor: pointer;
          font-family: inherit;
          text-decoration: underline;
          text-underline-offset: 2px;
          opacity: 0.85;
        }
        [${TOOLBAR_ATTR}="1"] button.tt-retry:hover {
          opacity: 1;
        }
        [${OVERLAY_ATTR}="1"] {
          display: block;
          width: 100%;
          max-width: 100%;
          box-sizing: border-box;
          overflow-wrap: anywhere;
          word-break: break-word;
          color: var(--tt-text-fg);
          font-size: inherit;
          line-height: 1.6;
        }
        [${OVERLAY_ATTR}="1"][hidden] {
          display: none !important;
        }
        [${OVERLAY_ATTR}="1"] .tt-para {
          margin: 0 0 10px 0;
        }
        [${OVERLAY_ATTR}="1"] .tt-para:last-child {
          margin-bottom: 0;
        }
        [${OVERLAY_ATTR}="1"] .tt-para-text {
          white-space: pre-wrap;
        }
        [${OVERLAY_ATTR}="1"] .tt-para-orig {
          margin-top: 4px;
          padding-left: 8px;
          border-left: 2px solid var(--tt-border);
          color: var(--tt-muted);
          opacity: 0.8;
          font-size: 0.94em;
          white-space: pre-wrap;
        }
        [${OVERLAY_ATTR}="1"] .tt-code {
          margin: 0;
          padding: 6px 8px;
          border-radius: 6px;
          background: var(--tt-code-bg);
          overflow-x: auto;
          font-family: var(--vscode-editor-font-family, ui-monospace, SFMono-Regular, Consolas, monospace);
          font-size: 0.92em;
          white-space: pre;
        }
      `;
      head.appendChild(style);
    }

    function isExcludedNode(el) {
      if (!el || el.nodeType !== 1) return true;
      try {
        if (el.closest(EXCLUDED_SELECTOR)) return true;
      } catch {
        return true;
      }
      return false;
    }

    function isElementVisible(el) {
      if (!el || el.nodeType !== 1 || !el.isConnected) return false;
      if (el.hidden) return false;
      try {
        const cs = window.getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') return false;
      } catch {
        return false;
      }
      return true;
    }

    function isOwnOverlay(el) {
      return Boolean(el && el.nodeType === 1 && el.getAttribute(ROOT_ATTR) === '1');
    }

    function nextNonOverlaySibling(el) {
      let cur = el ? el.nextElementSibling : null;
      while (cur && isOwnOverlay(cur)) {
        cur = cur.nextElementSibling;
      }
      return cur;
    }

    function resolveTriggerBody(trigger) {
      if (!trigger || !trigger.isConnected) return null;
      const expandedAttr = trigger.getAttribute('aria-expanded');
      if (expandedAttr === 'false') return null;

      const controlsId = trigger.getAttribute('aria-controls');
      if (controlsId) {
        const controlled = document.getElementById(controlsId);
        if (controlled && !isExcludedNode(controlled)) return controlled;
      }

      const directNext = nextNonOverlaySibling(trigger);
      if (directNext && !isExcludedNode(directNext)) return directNext;

      const parent = trigger.parentElement;
      if (parent && parent.parentElement) {
        const parentNext = nextNonOverlaySibling(parent);
        if (parentNext && !isExcludedNode(parentNext)) return parentNext;
      }
      return null;
    }

    function isLikelyStreaming(trigger, bodyEl, lastChangedAt) {
      const label = ((trigger && trigger.textContent) || '').trim();
      if (STREAMING_LABEL_RE.test(label)) return true;
      if (DONE_LABEL_RE.test(label)) return false;
      const bodyText = bodyEl ? bodyEl.textContent || '' : '';
      if (/\n{2,}$/.test(bodyText)) return false;
      return Date.now() - lastChangedAt < STREAM_TAIL_DEBOUNCE_MS;
    }

    function collectThinkingCandidates() {
      const found = [];
      const seenBodies = new Set();

      // Primary selector verified on Antigravity 2.43.1
      const triggers = document.querySelectorAll('button[data-testid="thinking-collapsible-trigger"]');
      for (const trigger of triggers) {
        if (isExcludedNode(trigger)) continue;
        const bodyEl = resolveTriggerBody(trigger);
        if (!bodyEl || seenBodies.has(bodyEl)) continue;
        if (isExcludedNode(bodyEl)) continue;
        const hasHiddenByUs = bodyEl.getAttribute(ORIG_HIDDEN_ATTR) === '1';
        if (!hasHiddenByUs && !isElementVisible(bodyEl)) continue;
        const text = (bodyEl.textContent || '').trim();
        if (text.length < 8) continue;
        seenBodies.add(bodyEl);
        found.push({ trigger, bodyEl });
      }

      // Secondary fallback heuristic scoped strictly inside conversation-view
      const convViews = document.querySelectorAll('[data-testid="conversation-view"]');
      for (const view of convViews) {
        const candidates = view.querySelectorAll('details[open] > summary, button[aria-expanded="true"]');
        for (const el of candidates) {
          if (isExcludedNode(el)) continue;
          if (el.getAttribute('data-testid') === 'thinking-collapsible-trigger') continue;
          const label = (el.textContent || '').trim();
          if (!label || label.length > 48 || !THINK_LABEL_RE.test(label)) continue;

          const bodyEl =
            el.tagName === 'SUMMARY'
              ? nextNonOverlaySibling(el)
              : resolveTriggerBody(el);
          if (!bodyEl || seenBodies.has(bodyEl) || isExcludedNode(bodyEl)) continue;
          const hasHiddenByUs = bodyEl.getAttribute(ORIG_HIDDEN_ATTR) === '1';
          if (!hasHiddenByUs && !isElementVisible(bodyEl)) continue;
          const text = (bodyEl.textContent || '').trim();
          if (text.length < 8) continue;
          seenBodies.add(bodyEl);
          found.push({ trigger: el, bodyEl });
        }
      }

      return found;
    }

    function extractTextFromElement(rootEl) {
      if (!rootEl) return '';
      const chunks = [];

      function walk(node) {
        if (!node) return;
        if (node.nodeType === 3) {
          chunks.push(node.nodeValue || '');
          return;
        }
        if (node.nodeType !== 1) return;
        const el = node;
        if (
          el.getAttribute(ROOT_ATTR) === '1' ||
          el.getAttribute(TOOLBAR_ATTR) === '1' ||
          el.getAttribute(OVERLAY_ATTR) === '1'
        ) {
          return;
        }
        const tag = el.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'SVG') return;
        if (tag === 'BR') {
          chunks.push('\n');
          return;
        }
        if (tag === 'PRE') {
          const code = el.textContent || '';
          chunks.push('\n\n```\n' + code.replace(/\n$/, '') + '\n```\n\n');
          return;
        }
        const isBlock = BLOCK_TAGS.has(tag);
        if (isBlock && chunks.length > 0 && !/\n$/.test(chunks[chunks.length - 1])) {
          chunks.push('\n\n');
        }
        for (let child = el.firstChild; child; child = child.nextSibling) {
          walk(child);
        }
        if (isBlock && chunks.length > 0 && !/\n\n$/.test(chunks[chunks.length - 1])) {
          chunks.push('\n\n');
        }
      }

      walk(rootEl);
      return chunks
        .join('')
        .replace(/\r\n/g, '\n')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    }

    function splitIntoParagraphs(text) {
      if (!text) return [];
      const parts = [];
      const lines = text.split('\n');
      let buf = [];
      let inFence = false;

      function flush() {
        const joined = buf.join('\n').trim();
        if (joined) parts.push({ text: joined, isCodeFence: /^```/.test(joined) });
        buf = [];
      }

      for (const line of lines) {
        if (/^```/.test(line.trim())) {
          if (!inFence) {
            flush();
            inFence = true;
            buf.push(line);
          } else {
            buf.push(line);
            inFence = false;
            flush();
          }
          continue;
        }
        if (!inFence && line.trim() === '') {
          flush();
          continue;
        }
        buf.push(line);
      }
      flush();
      return parts;
    }

    function makeParaCacheKey(text) {
      return `${state.config.targetLang}|${state.config.provider}|${text}`;
    }

    function getCachedPara(text) {
      const key = makeParaCacheKey(text);
      if (!state.paraCache.has(key)) return null;
      const val = state.paraCache.get(key);
      // LRU refresh
      state.paraCache.delete(key);
      state.paraCache.set(key, val);
      return val;
    }

    function setCachedPara(text, entry) {
      const key = makeParaCacheKey(text);
      if (state.paraCache.has(key)) state.paraCache.delete(key);
      state.paraCache.set(key, entry);
      while (state.paraCache.size > MAX_PARAGRAPH_CACHE) {
        const oldest = state.paraCache.keys().next().value;
        state.paraCache.delete(oldest);
      }
    }

    function buildBlockUI(block) {
      const root = document.createElement('div');
      root.setAttribute(ROOT_ATTR, '1');

      const toolbar = document.createElement('div');
      toolbar.setAttribute(TOOLBAR_ATTR, '1');

      const seg = document.createElement('div');
      seg.className = 'tt-seg';

      // Minimalist DeepSeek Harness style toggle link ("查看原文" / "查看译文")
      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'tt-btn';
      toggleBtn.textContent = block.mode === 'original' ? '查看译文' : '查看原文';
      toggleBtn.setAttribute('aria-pressed', block.mode === 'original' ? 'true' : 'false');
      toggleBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        block.userOverrodeMode = true;
        if (block.mode === 'original') {
          block.mode = state.config.defaultViewMode === 'bilingual' ? 'bilingual' : 'translated';
          scheduleBlockTranslation(block, true);
        } else {
          block.mode = 'original';
        }
        renderBlock(block);
      });
      seg.appendChild(toggleBtn);

      // Subtle hover-only secondary toggle for bilingual view
      const bilingualBtn = document.createElement('button');
      bilingualBtn.type = 'button';
      bilingualBtn.className = 'tt-btn tt-secondary';
      bilingualBtn.textContent = block.mode === 'bilingual' ? '仅译文' : '双语';
      bilingualBtn.setAttribute('aria-pressed', block.mode === 'bilingual' ? 'true' : 'false');
      bilingualBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        block.userOverrodeMode = true;
        block.mode = block.mode === 'bilingual' ? 'translated' : 'bilingual';
        renderBlock(block);
        scheduleBlockTranslation(block, true);
      });
      seg.appendChild(bilingualBtn);

      const buttons = {
        translated: toggleBtn,
        original: toggleBtn,
        bilingual: bilingualBtn,
      };

      const statusWrap = document.createElement('span');
      statusWrap.className = 'tt-status';
      const statusText = document.createElement('span');
      statusText.textContent = '';
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'tt-retry';
      retryBtn.textContent = '重试';
      retryBtn.hidden = true;
      retryBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        block.failedTexts.clear();
        scheduleBlockTranslation(block, true, true);
      });
      statusWrap.appendChild(statusText);
      statusWrap.appendChild(retryBtn);

      toolbar.appendChild(seg);
      toolbar.appendChild(statusWrap);

      const overlay = document.createElement('div');
      overlay.setAttribute(OVERLAY_ATTR, '1');

      root.appendChild(toolbar);
      root.appendChild(overlay);

      block.root = root;
      block.toolbar = toolbar;
      block.overlay = overlay;
      block.buttons = buttons;
      block.toggleBtn = toggleBtn;
      block.bilingualBtn = bilingualBtn;
      block.statusWrap = statusWrap;
      block.statusText = statusText;
      block.retryBtn = retryBtn;

      if (block.bodyEl.parentNode) {
        try {
          block.bodyEl.parentNode.insertBefore(root, block.bodyEl);
        } catch {
          // React container rejected insertBefore; bail safely without crashing
          return false;
        }
      }
      return true;
    }

    function setOrigHidden(bodyEl, hidden) {
      if (!bodyEl) return;
      if (hidden) {
        if (bodyEl.getAttribute(ORIG_HIDDEN_ATTR) !== '1') {
          bodyEl.setAttribute(ORIG_HIDDEN_ATTR, '1');
        }
      } else {
        if (bodyEl.hasAttribute(ORIG_HIDDEN_ATTR)) {
          bodyEl.removeAttribute(ORIG_HIDDEN_ATTR);
        }
      }
    }

    function renderParagraphNodes(container, text, isCodeFence) {
      if (isCodeFence) {
        const pre = document.createElement('pre');
        pre.className = 'tt-code';
        pre.textContent = text;
        container.appendChild(pre);
        return;
      }
      const div = document.createElement('div');
      div.className = 'tt-para-text';
      div.textContent = text;
      container.appendChild(div);
    }

    function isBlockCollapsed(block) {
      if (!block || !block.bodyEl || !block.bodyEl.isConnected) return true;
      const trigger = block.trigger;
      if (trigger && trigger.isConnected) {
        if (trigger.getAttribute('aria-expanded') === 'false') return true;
        if (
          trigger.tagName === 'SUMMARY' &&
          trigger.parentElement &&
          trigger.parentElement.tagName === 'DETAILS' &&
          !trigger.parentElement.open
        ) {
          return true;
        }
      }
      if (block.bodyEl.hidden) return true;
      if (block.bodyEl.getAttribute(ORIG_HIDDEN_ATTR) !== '1' && !isElementVisible(block.bodyEl)) {
        return true;
      }
      return false;
    }

    function parseCssRgb(colorStr) {
      if (typeof colorStr !== 'string') return null;
      const m = colorStr.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
      if (!m) return null;
      const a = m[4] === undefined ? 1 : Number(m[4]);
      if (!Number.isFinite(a) || a <= 0.05) return null;
      return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a };
    }

    function detectEffectiveTheme(anchorEl) {
      // 1. Sample real effective background color walking up from anchor
      let cur = anchorEl;
      let steps = 0;
      while (cur && cur.nodeType === 1 && steps < 18) {
        try {
          const cs = window.getComputedStyle(cur);
          const rgb = parseCssRgb(cs && cs.backgroundColor);
          if (rgb) {
            const lum = 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b;
            return lum < 140 ? 'dark' : 'light';
          }
        } catch {
          // ignore
        }
        cur = cur.parentElement;
        steps += 1;
      }

      // 2. Fallback to root theme attributes / classes (NOT blind OS prefers-color-scheme)
      try {
        const html = document.documentElement;
        const body = document.body;
        const marker =
          (html && (html.getAttribute('data-theme') || html.getAttribute('data-color-mode'))) ||
          (body && (body.getAttribute('data-theme') || body.getAttribute('data-color-mode'))) ||
          '';
        if (/light/i.test(marker)) return 'light';
        if (/dark/i.test(marker)) return 'dark';
        const cls = `${html && html.className ? html.className : ''} ${body && body.className ? body.className : ''}`;
        if (/\b(light|vs-light|theme-light)\b/i.test(cls)) return 'light';
        if (/\b(dark|vs-dark|theme-dark)\b/i.test(cls)) return 'dark';
      } catch {
        // ignore
      }

      // 3. Last resort: check OS media query, defaulting to dark (Antigravity default)
      try {
        if (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) {
          return 'light';
        }
      } catch {
        // ignore
      }
      return 'dark';
    }

    function applyBlockThemeAndColor(block) {
      if (!block || !block.root) return;
      const anchor = (block.root.parentElement) || block.bodyEl || document.body;
      const theme = detectEffectiveTheme(anchor);
      block.root.setAttribute('data-tt-theme', theme);

      const rawColor = typeof state.config.textColor === 'string' ? state.config.textColor.trim() : 'auto';
      const customColor = rawColor && rawColor.toLowerCase() !== 'auto' && TEXT_COLOR_HEX_RE.test(rawColor)
        ? rawColor
        : '';
      if (block.root.style && typeof block.root.style.setProperty === 'function') {
        if (customColor) {
          block.root.style.setProperty('--tt-text-fg', customColor);
          block.root.style.setProperty('--tt-fg', customColor);
          block.root.style.setProperty('--tt-muted', `color-mix(in srgb, ${customColor} 78%, transparent)`);
        } else if (typeof block.root.style.removeProperty === 'function') {
          block.root.style.removeProperty('--tt-text-fg');
          block.root.style.removeProperty('--tt-fg');
          block.root.style.removeProperty('--tt-muted');
        }
      }
    }

    function renderBlock(block) {
      if (!block || !block.root || !block.bodyEl || !block.bodyEl.isConnected) return;

      applyBlockThemeAndColor(block);

      if (!state.config.enabled || isBlockCollapsed(block)) {
        block.root.hidden = true;
        setOrigHidden(block.bodyEl, false);
        return;
      }
      block.root.hidden = false;

      if (block.toggleBtn) {
        block.toggleBtn.textContent = block.mode === 'original' ? '查看译文' : '查看原文';
        block.toggleBtn.setAttribute('aria-pressed', block.mode === 'original' ? 'true' : 'false');
        const engineLabel = block.lastProvider ? PROVIDER_LABELS[block.lastProvider] || block.lastProvider : '';
        block.toggleBtn.title = engineLabel ? `由 ${engineLabel} 自动翻译（点击切换）` : '点击切换原文 / 译文';
      }
      if (block.bilingualBtn) {
        block.bilingualBtn.textContent = block.mode === 'bilingual' ? '仅译文' : '双语';
        block.bilingualBtn.setAttribute('aria-pressed', block.mode === 'bilingual' ? 'true' : 'false');
      }

      if (block.translating) {
        block.statusWrap.setAttribute('data-tone', 'busy');
        block.statusText.textContent = '翻译中…';
        block.retryBtn.hidden = true;
      } else if (block.lastError) {
        block.statusWrap.setAttribute('data-tone', 'error');
        block.statusText.textContent =
          block.lastError === 'sidecar_unavailable' ? '服务未就绪' : '翻译失败';
        block.retryBtn.hidden = false;
      } else {
        block.statusWrap.setAttribute('data-tone', 'idle');
        block.statusText.textContent = '';
        block.retryBtn.hidden = true;
      }

      if (block.mode === 'original') {
        setOrigHidden(block.bodyEl, false);
        block.overlay.hidden = true;
        return;
      }

      const paras = block.paragraphs;
      if (!paras || paras.length === 0) {
        setOrigHidden(block.bodyEl, false);
        block.overlay.hidden = true;
        return;
      }

      let hasAnyTranslation = false;
      for (const p of paras) {
        if (p.isCodeFence) continue;
        const cached = block.translations.get(p.text) || getCachedPara(p.text);
        if (cached && cached.text && !cached.skipped) {
          hasAnyTranslation = true;
          break;
        }
      }

      if (!hasAnyTranslation) {
        // Keep original visible while waiting for first translated paragraph
        setOrigHidden(block.bodyEl, false);
        block.overlay.hidden = true;
        return;
      }

      const frag = document.createDocumentFragment();
      for (const p of paras) {
        const wrap = document.createElement('div');
        wrap.className = 'tt-para';
        if (p.isCodeFence) {
          renderParagraphNodes(wrap, p.text, true);
        } else {
          const cached = block.translations.get(p.text) || getCachedPara(p.text);
          const translatedText = cached && cached.text ? cached.text : p.text;
          renderParagraphNodes(wrap, translatedText, false);
          if (block.mode === 'bilingual' && cached && cached.text && cached.text !== p.text) {
            const orig = document.createElement('div');
            orig.className = 'tt-para-orig';
            orig.textContent = p.text;
            wrap.appendChild(orig);
          }
        }
        frag.appendChild(wrap);
      }

      block.overlay.replaceChildren(frag);
      block.overlay.hidden = false;
      setOrigHidden(block.bodyEl, true);
    }

    async function runBlockTranslation(block, force) {
      if (state.disposed || !state.config.enabled) return;
      if (!block.bodyEl || !block.bodyEl.isConnected) return;
      if (block.translating) {
        block.pendingRetranslate = true;
        return;
      }

      const streaming = isLikelyStreaming(block.trigger, block.bodyEl, block.lastChangedAt);
      const paras = block.paragraphs;
      const toTranslate = [];

      for (let i = 0; i < paras.length; i += 1) {
        const p = paras[i];
        if (p.isCodeFence) continue;
        if (!force && (block.translations.has(p.text) || getCachedPara(p.text))) {
          const hit = block.translations.get(p.text) || getCachedPara(p.text);
          if (hit) {
            block.translations.set(p.text, hit);
            if (hit.provider && !block.lastProvider) block.lastProvider = hit.provider;
          }
          continue;
        }
        if (!force && block.failedTexts.has(p.text)) continue;

        const isLast = i === paras.length - 1;
        // During active streaming, hold back the unclosed tail paragraph until debounce settles
        if (streaming && isLast && Date.now() - block.lastChangedAt < STREAM_TAIL_DEBOUNCE_MS - 40) {
          continue;
        }
        toTranslate.push(p.text);
      }

      if (toTranslate.length === 0) {
        renderBlock(block);
        return;
      }

      block.translating = true;
      block.lastError = null;
      renderBlock(block);

      const reqConfigKey = `${state.config.targetLang}|${state.config.provider}`;
      try {
        const items = toTranslate.map((text, idx) => ({ id: idx, text }));
        const res = await ipcRenderer.invoke('think-translate:translate-batch', {
          items,
          targetLang: state.config.targetLang,
          sourceLang: state.config.sourceLang,
          provider: state.config.provider,
          force: Boolean(force),
        });

        if (state.disposed) return;
        if (res && Array.isArray(res.results) && res.results.length > 0) {
          let anyError = null;
          for (let i = 0; i < toTranslate.length; i += 1) {
            const srcText = toTranslate[i];
            const itemRes = res.results[i];
            if (itemRes && itemRes.ok && typeof itemRes.text === 'string') {
              const entry = {
                text: itemRes.text,
                provider: itemRes.provider || state.config.provider,
                skipped: Boolean(itemRes.skipped),
              };
              block.translations.set(srcText, entry);
              if (reqConfigKey === `${state.config.targetLang}|${state.config.provider}`) {
                setCachedPara(srcText, entry);
              }
              if (entry.provider) block.lastProvider = entry.provider;
              block.failedTexts.delete(srcText);
            } else {
              anyError = (itemRes && itemRes.error) || (res && res.error) || 'translate_failed';
              block.failedTexts.add(srcText);
            }
          }
          block.lastError = anyError;
        } else {
          block.lastError = (res && res.error) || 'sidecar_unavailable';
        }
      } catch (err) {
        block.lastError = err && err.message ? String(err.message) : 'ipc_error';
      } finally {
        block.translating = false;
        renderBlock(block);
        if (block.pendingRetranslate) {
          block.pendingRetranslate = false;
          scheduleBlockTranslation(block, false);
        }
      }
    }

    function scheduleBlockTranslation(block, immediate, force) {
      if (!block) return;
      if (!state.config.enabled) return;
      if (!force && !immediate && !state.config.autoTranslate) return;
      if (!force && !immediate && block.mode === 'original') return;

      if (block.timer) {
        clearTimeout(block.timer);
        block.timer = null;
      }

      const streaming = isLikelyStreaming(block.trigger, block.bodyEl, block.lastChangedAt);
      const delay = immediate || force ? 0 : streaming ? STREAM_TAIL_DEBOUNCE_MS : 120;
      block.timer = setTimeout(() => {
        block.timer = null;
        runBlockTranslation(block, Boolean(force));
      }, delay);
    }

    function attachOrUpdateBlock(trigger, bodyEl) {
      let block = state.blocksByBody.get(bodyEl);
      const rawText = extractTextFromElement(bodyEl);
      if (!rawText || rawText.length < 8) return;

      if (!block) {
        block = {
          trigger,
          bodyEl,
          root: null,
          toolbar: null,
          overlay: null,
          buttons: {},
          statusWrap: null,
          statusText: null,
          retryBtn: null,
          mode: state.config.defaultViewMode || 'translated',
          userOverrodeMode: false,
          rawText: '',
          paragraphs: [],
          translations: new Map(),
          failedTexts: new Set(),
          lastChangedAt: Date.now(),
          translating: false,
          pendingRetranslate: false,
          lastProvider: null,
          lastError: null,
          timer: null,
        };
        if (!buildBlockUI(block)) return;
        bodyEl.setAttribute(BOUND_ATTR, '1');
        state.blocksByBody.set(bodyEl, block);
        state.activeBlocks.add(block);
      } else {
        block.trigger = trigger;
      }

      if (rawText !== block.rawText) {
        block.rawText = rawText;
        block.lastChangedAt = Date.now();
        block.paragraphs = splitIntoParagraphs(rawText);
        renderBlock(block);
        scheduleBlockTranslation(block, false);
      } else {
        renderBlock(block);
      }
    }

    function cleanupDisconnectedBlocks() {
      for (const block of state.activeBlocks) {
        if (!block.bodyEl || !block.bodyEl.isConnected) {
          if (block.timer) clearTimeout(block.timer);
          if (block.root && block.root.parentNode) {
            try { block.root.parentNode.removeChild(block.root); } catch {}
          }
          state.activeBlocks.delete(block);
          continue;
        }
        if (isBlockCollapsed(block)) {
          if (block.root) block.root.hidden = true;
          setOrigHidden(block.bodyEl, false);
        }
      }
    }

    function scanOnce() {
      if (state.disposed) return;
      cleanupDisconnectedBlocks();
      if (!state.config.enabled) {
        for (const block of state.activeBlocks) renderBlock(block);
        return;
      }
      const candidates = collectThinkingCandidates();
      for (const item of candidates) {
        attachOrUpdateBlock(item.trigger, item.bodyEl);
      }
    }

    function scheduleScan(delayMs) {
      if (state.disposed) return;
      if (state.scanTimer) clearTimeout(state.scanTimer);
      state.scanTimer = setTimeout(() => {
        state.scanTimer = null;
        scanOnce();
      }, delayMs === undefined ? SCAN_DEBOUNCE_MS : delayMs);
    }

    async function refreshConfig() {
      try {
        const res = await ipcRenderer.invoke('think-translate:get-config');
        if (!res || !res.ok || !res.config) return;
        const prev = state.config;
        const next = { ...prev, ...res.config };
        const langOrProviderChanged =
          prev.targetLang !== next.targetLang || prev.provider !== next.provider;
        const modeChanged = prev.defaultViewMode !== next.defaultViewMode;
        const colorChanged = prev.textColor !== next.textColor;
        const enabledChanged = prev.enabled !== next.enabled;
        state.config = next;

        if (langOrProviderChanged) {
          state.paraCache.clear();
        }

        for (const block of state.activeBlocks) {
          if (langOrProviderChanged) {
            block.translations.clear();
            block.failedTexts.clear();
            block.lastProvider = null;
            block.lastError = null;
          }
          if (modeChanged && !block.userOverrodeMode) {
            block.mode = next.defaultViewMode || 'translated';
          }
          if (colorChanged) {
            applyBlockThemeAndColor(block);
          }
          renderBlock(block);
          if ((langOrProviderChanged || (enabledChanged && next.enabled)) && next.enabled) {
            scheduleBlockTranslation(block, true);
          }
        }

        if (enabledChanged && next.enabled) {
          scheduleScan(80);
        }
      } catch {
        // Silent degrade if main bridge unavailable
      }
    }

    function startObserver() {
      if (state.observer || typeof MutationObserver === 'undefined') return;
      const target = document.body || document.documentElement;
      if (!target) return;
      state.observer = new MutationObserver((mutations) => {
        let relevant = false;
        for (const m of mutations) {
          const tgt = m.target;
          const el = tgt && (tgt.nodeType === 1 ? tgt : tgt.parentElement);
          if (el && el.closest && el.closest(`[${ROOT_ATTR}]`)) {
            continue;
          }
          relevant = true;
          break;
        }
        if (relevant) scheduleScan(SCAN_DEBOUNCE_MS);
      });
      state.observer.observe(target, {
        childList: true,
        subtree: true,
        characterData: true,
      });

      document.addEventListener(
        'click',
        (ev) => {
          const tgt = ev.target;
          if (tgt && tgt.closest && tgt.closest('button[data-testid="thinking-collapsible-trigger"]')) {
            scheduleScan(120);
          }
        },
        true
      );
    }

    function boot() {
      injectStyles();
      refreshConfig().finally(() => {
        scanOnce();
      });
      startObserver();
      state.configTimer = setInterval(refreshConfig, CONFIG_POLL_MS);
    }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', boot, { once: true });
    } else {
      boot();
    }
  } catch (err) {
    try { console.error('[ThinkTranslate] renderer error:', err); } catch {}
  }
})();
// ===== THINK_TRANSLATE_RENDERER_END =====
