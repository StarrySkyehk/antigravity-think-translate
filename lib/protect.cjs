'use strict';

// Regex helpers for code/technical token protection.
// Placeholders use ASCII double-bracket tags like [[TT_0]] which survive most
// machine translation engines and can be reliably matched even with spacing or casing changes.

const PLACEHOLDER_SCAN_RE = /\[\[TT_(\d+)\]\]/gi;

// Match fenced code blocks (triple backticks, including unclosed trailing fence at EOF)
const FENCED_CODE_RE = /```[^\r\n]*\r?\n[\s\S]*?(?:```|$)/g;
const INLINE_DOUBLE_CODE_RE = /``[^`\r\n]+``/g;
const INLINE_CODE_RE = /`[^`\r\n]+`/g;

// Match HTTP/HTTPS URLs
const URL_RE = /https?:\/\/[^\s<>"'`)\]]+/gi;

// Match UNC paths (\\server\share\path), Windows drive paths (C:\a\b or e:/a/b),
// and POSIX absolute paths (/usr/bin/node) or explicit relative paths (./a/b, ../a/b).
const UNC_PATH_RE = /\\\\[A-Za-z0-9._-]+\\[A-Za-z0-9._$-]+(?:\\[^\s<>:"|?*\\\/`'()[\]]+)*/g;
const WIN_PATH_RE = /(?<![A-Za-z0-9_])[A-Za-z]:[\\/](?:[^\s<>:"|?*\\\/`'()[\]]+[\\/])*[^\s<>:"|?*\\\/`'()[\]]*/g;
const POSIX_PATH_RE = /(?<![A-Za-z0-9_/:])(?:\.\.?\/|\/(?:[A-Za-z0-9._-]+\/)+)[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\/?/g;

// Match environment variables (%USERPROFILE%, ${VAR}, $VAR) and CLI flags (--flag, --opt=val)
const WIN_ENV_RE = /%[A-Za-z_][A-Za-z0-9_]*%/g;
const POSIX_ENV_RE = /\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Z_][A-Z0-9_]*\b/g;
const CLI_FLAG_RE = /(?<![A-Za-z0-9_-])--[A-Za-z][A-Za-z0-9-]*(?:=[^\s,;:)"'<>]+)?/g;

// Trailing sentence punctuation to keep outside URL/path placeholders
const TRAILING_PUNCT_RE = /[.,;:!?]+$/;

function trimTrailingPunctuation(match) {
  let core = match;
  let suffix = '';

  const punctMatch = core.match(TRAILING_PUNCT_RE);
  if (punctMatch) {
    suffix = punctMatch[0] + suffix;
    core = core.slice(0, -punctMatch[0].length);
  }

  // Balance trailing closing parens if unmatched (e.g. "(see https://example.com)")
  while (core.endsWith(')')) {
    const opens = (core.match(/\(/g) || []).length;
    const closes = (core.match(/\)/g) || []).length;
    if (closes > opens) {
      core = core.slice(0, -1);
      suffix = ')' + suffix;
    } else {
      break;
    }
  }

  return { core, suffix };
}

function getStartingIndex(text) {
  let maxIndex = -1;
  PLACEHOLDER_SCAN_RE.lastIndex = 0;
  let m;
  while ((m = PLACEHOLDER_SCAN_RE.exec(text)) !== null) {
    const idx = Number.parseInt(m[1], 10);
    if (Number.isInteger(idx) && idx > maxIndex) {
      maxIndex = idx;
    }
  }
  return maxIndex + 1;
}

/**
 * Split text into segments marking existing [[TT_n]] placeholders as locked
 * so subsequent protection regexes never touch previously inserted tokens.
 */
function replaceOutsidePlaceholders(text, regex, onMatch) {
  const existingRe = new RegExp(PLACEHOLDER_SCAN_RE.source, 'gi');
  let out = '';
  let last = 0;
  let m;

  while ((m = existingRe.exec(text)) !== null) {
    if (m.index > last) {
      const slice = text.slice(last, m.index);
      regex.lastIndex = 0;
      out += slice.replace(regex, onMatch);
    }
    out += m[0];
    last = m.index + m[0].length;
  }

  if (last < text.length) {
    const slice = text.slice(last);
    regex.lastIndex = 0;
    out += slice.replace(regex, onMatch);
  }

  return out;
}

function protectText(text, options = {}) {
  const input = typeof text === 'string' ? text : '';
  if (!input) {
    return { text: '', tokens: [], count: 0 };
  }

  const protectCli = options.protectCli !== false;
  const tokens = [];
  let nextIndex = getStartingIndex(input);

  const register = (value, kind) => {
    const index = nextIndex++;
    const placeholder = `[[TT_${index}]]`;
    tokens.push({ index, placeholder, value, kind });
    return placeholder;
  };

  let current = input;

  // 1. Fenced code blocks
  current = replaceOutsidePlaceholders(current, FENCED_CODE_RE, (match) => {
    // Only treat unclosed fence as fenced block if it starts at beginning of line or text
    return register(match, 'code_block');
  });

  // 2. Inline code (double backticks first, then single)
  current = replaceOutsidePlaceholders(current, INLINE_DOUBLE_CODE_RE, (match) =>
    register(match, 'inline_code')
  );
  current = replaceOutsidePlaceholders(current, INLINE_CODE_RE, (match) =>
    register(match, 'inline_code')
  );

  // 3. URLs
  current = replaceOutsidePlaceholders(current, URL_RE, (match) => {
    const { core, suffix } = trimTrailingPunctuation(match);
    if (!core) return match;
    return register(core, 'url') + suffix;
  });

  // 4. Paths (UNC, Windows, POSIX)
  const protectPathMatch = (match) => {
    const { core, suffix } = trimTrailingPunctuation(match);
    if (!core || core.length < 3) return match;
    return register(core, 'path') + suffix;
  };

  current = replaceOutsidePlaceholders(current, UNC_PATH_RE, protectPathMatch);
  current = replaceOutsidePlaceholders(current, WIN_PATH_RE, protectPathMatch);
  current = replaceOutsidePlaceholders(current, POSIX_PATH_RE, protectPathMatch);

  // 5. Optional CLI flags and environment variables
  if (protectCli) {
    current = replaceOutsidePlaceholders(current, WIN_ENV_RE, (match) =>
      register(match, 'env')
    );
    current = replaceOutsidePlaceholders(current, POSIX_ENV_RE, (match) =>
      register(match, 'env')
    );
    current = replaceOutsidePlaceholders(current, CLI_FLAG_RE, (match) => {
      const { core, suffix } = trimTrailingPunctuation(match);
      if (!core) return match;
      return register(core, 'cli_flag') + suffix;
    });
  }

  return {
    text: current,
    tokens,
    count: tokens.length,
  };
}

function restoreWithStats(text, tokens) {
  const input = typeof text === 'string' ? text : '';
  if (!Array.isArray(tokens) || tokens.length === 0) {
    return {
      text: input,
      restoredCount: 0,
      missingCount: 0,
      missing: [],
    };
  }

  const byIndex = new Map();
  for (const token of tokens) {
    byIndex.set(token.index, token);
  }
  const restored = new Set();

  // Pass 1: double-bracket forms (with tolerated whitespace, casing, hyphen/underscore, full-width brackets)
  const doubleRe =
    /[\[\uFF3B\u3010]\s*[\[\uFF3B\u3010]\s*T\s*T\s*[_＿\-–]?\s*(\d+)\s*[\]\uFF3D\u3011]\s*[\]\uFF3D\u3011]/gi;

  let out = input.replace(doubleRe, (full, numStr) => {
    const idx = Number.parseInt(numStr, 10);
    const token = byIndex.get(idx);
    if (!token) return full;
    restored.add(idx);
    return token.value;
  });

  // Pass 2: collapsed single-bracket forms like [TT_0] only for tokens not yet restored
  if (restored.size < byIndex.size) {
    const singleRe = /[\[\uFF3B\u3010]\s*T\s*T\s*[_＿\-–]?\s*(\d+)\s*[\]\uFF3D\u3011]/gi;
    out = out.replace(singleRe, (full, numStr) => {
      const idx = Number.parseInt(numStr, 10);
      if (restored.has(idx)) return full;
      const token = byIndex.get(idx);
      if (!token) return full;
      restored.add(idx);
      return token.value;
    });
  }

  const missing = [];
  for (const token of tokens) {
    if (!restored.has(token.index)) {
      missing.push(token.placeholder);
    }
  }

  return {
    text: out,
    restoredCount: restored.size,
    missingCount: missing.length,
    missing,
  };
}

function restoreText(text, tokens) {
  return restoreWithStats(text, tokens).text;
}

function stripPlaceholders(text) {
  if (typeof text !== 'string') return '';
  return text.replace(PLACEHOLDER_SCAN_RE, ' ');
}

module.exports = {
  protectText,
  restoreText,
  restoreWithStats,
  stripPlaceholders,
};
