'use strict';

const { protectText, stripPlaceholders } = require('./protect.cjs');
const { normalizeLang } = require('./config.cjs');

const DEFAULT_MAX_TEXT_CHARS = 3500;
const PLACEHOLDER_TOKEN_RE = /\[\[TT_\d+\]\]/gi;

/**
 * Splits a string near `maxChars` without cutting inside a [[TT_n]] placeholder.
 */
function findSafeCutIndex(str, maxChars) {
  let cut = Math.min(str.length, maxChars);
  if (cut >= str.length) return str.length;

  // Ensure cut does not fall inside a [[TT_n]] token
  PLACEHOLDER_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = PLACEHOLDER_TOKEN_RE.exec(str)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    if (start < cut && cut < end) {
      cut = start > 0 ? start : end;
      break;
    }
    if (start >= cut) break;
  }
  return cut > 0 ? cut : Math.min(str.length, maxChars);
}

function hardSplitPiece(text, maxChars) {
  const parts = [];
  let remaining = text;
  while (remaining.length > maxChars) {
    // Prefer splitting at last whitespace before maxChars
    let cut = findSafeCutIndex(remaining, maxChars);
    const spaceIdx = remaining.lastIndexOf(' ', cut);
    if (spaceIdx > Math.floor(maxChars * 0.4)) {
      cut = spaceIdx + 1;
    }
    parts.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut);
  }
  if (remaining) parts.push(remaining);
  return parts;
}

function splitLineBySentences(line, maxChars) {
  if (line.length <= maxChars) return [line];

  // Split after sentence-ending punctuation while preserving delimiters
  const segments = line.match(/[^.!?。！？;；\n]+[.!?。！？;；]*\s*/g) || [line];
  const chunks = [];
  let buffer = '';

  for (const seg of segments) {
    if (buffer && buffer.length + seg.length > maxChars) {
      chunks.push(buffer);
      buffer = '';
    }
    if (seg.length > maxChars) {
      const subParts = hardSplitPiece(seg, maxChars);
      for (let i = 0; i < subParts.length - 1; i++) {
        chunks.push(subParts[i]);
      }
      buffer = subParts[subParts.length - 1];
    } else {
      buffer += seg;
    }
  }

  if (buffer) chunks.push(buffer);
  return chunks;
}

function splitOversizedParagraph(paragraph, maxChars) {
  if (paragraph.length <= maxChars) return [paragraph];

  // Preserve exact newline separators by capturing them
  const lines = paragraph.split(/(\r?\n)/);
  const chunks = [];
  let buffer = '';

  for (const part of lines) {
    if (buffer && buffer.length + part.length > maxChars) {
      chunks.push(buffer);
      buffer = '';
    }
    if (part.length > maxChars) {
      if (buffer) {
        chunks.push(buffer);
        buffer = '';
      }
      const sentenceParts = splitLineBySentences(part, maxChars);
      for (let i = 0; i < sentenceParts.length - 1; i++) {
        chunks.push(sentenceParts[i]);
      }
      buffer = sentenceParts[sentenceParts.length - 1];
    } else {
      buffer += part;
    }
  }

  if (buffer) chunks.push(buffer);
  return chunks;
}

/**
 * Splits text into paragraphs separated by blank lines.
 */
function splitParagraphs(text) {
  if (typeof text !== 'string' || !text) return [];
  return text.split(/\r?\n[ \t]*\r?\n+/).filter((p) => p.length > 0);
}

/**
 * Splits text into translation chunks, each targeting <= maxTextChars,
 * returning [{ text, separator }] so callers can rejoin preserving exact spacing.
 */
function splitIntoChunkParts(text, maxTextChars = DEFAULT_MAX_TEXT_CHARS) {
  if (typeof text !== 'string' || !text) return [];
  const limit = Math.max(100, Number(maxTextChars) || DEFAULT_MAX_TEXT_CHARS);

  if (text.length <= limit) {
    return [{ text, separator: '' }];
  }

  // Split by blank lines while capturing exact separators
  const tokens = text.split(/(\r?\n[ \t]*\r?\n+)/);
  const rawUnits = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const para = tokens[i];
    const sep = i + 1 < tokens.length ? tokens[i + 1] : '';
    if (para.length === 0 && sep.length === 0) continue;
    rawUnits.push({ text: para, separator: sep });
  }

  const chunks = [];
  let bufText = '';
  let bufSep = '';

  const flushBuffer = () => {
    if (bufText || bufSep) {
      chunks.push({ text: bufText, separator: bufSep });
      bufText = '';
      bufSep = '';
    }
  };

  for (const unit of rawUnits) {
    const candidateLen = bufText.length + bufSep.length + unit.text.length;
    if (bufText && candidateLen <= limit) {
      bufText = bufText + bufSep + unit.text;
      bufSep = unit.separator;
      continue;
    }

    flushBuffer();

    if (unit.text.length <= limit) {
      bufText = unit.text;
      bufSep = unit.separator;
    } else {
      const subChunks = splitOversizedParagraph(unit.text, limit);
      for (let i = 0; i < subChunks.length; i++) {
        chunks.push({
          text: subChunks[i],
          separator: i === subChunks.length - 1 ? unit.separator : '',
        });
      }
    }
  }

  flushBuffer();
  return chunks;
}

/**
 * Convenience wrapper returning string[] chunks.
 */
function splitIntoChunks(text, maxTextChars = DEFAULT_MAX_TEXT_CHARS) {
  return splitIntoChunkParts(text, maxTextChars).map((part) => part.text);
}

/**
 * Heuristic check to skip translation when text has nothing meaningful to translate
 * or is already predominantly in the target language.
 */
function shouldSkipTranslation(text, targetLang = 'zh-CN', options = {}) {
  if (typeof text !== 'string') return true;
  if (!text.trim()) return true;

  const lang = normalizeLang(targetLang, 'zh-CN', false);
  const cjkSkipRatio = typeof options.cjkSkipRatio === 'number' ? options.cjkSkipRatio : 0.75;

  // Strip protected technical tokens so code/URLs/paths/flags don't skew ratios
  const { text: protectedText } = protectText(text, { protectCli: true });
  const cleaned = stripPlaceholders(protectedText);

  const hanMatches = cleaned.match(/[\u4E00-\u9FFF\u3400-\u4DBF]/g) || [];
  const kanaMatches = cleaned.match(/[\u3040-\u309F\u30A0-\u30FF]/g) || [];
  const hangulMatches = cleaned.match(/[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]/g) || [];
  const cyrillicMatches = cleaned.match(/[\u0400-\u04FF]/g) || [];
  const latinMatches = cleaned.match(/[A-Za-z]/g) || [];

  const han = hanMatches.length;
  const kana = kanaMatches.length;
  const hangul = hangulMatches.length;
  const cyrillic = cyrillicMatches.length;
  const latin = latinMatches.length;
  const totalLetters = han + kana + hangul + cyrillic + latin;

  if (totalLetters === 0) return true;

  if (lang === 'zh-CN' || lang === 'zh-TW') {
    if (han > 0 && kana === 0 && hangul === 0 && han / totalLetters >= cjkSkipRatio) {
      return true;
    }
    return false;
  }

  if (lang === 'ja') {
    if ((kana > 0 || han > 0) && (kana + han) / totalLetters >= cjkSkipRatio && kana > 0) {
      return true;
    }
    return false;
  }

  if (lang === 'ko') {
    if (hangul > 0 && hangul / totalLetters >= cjkSkipRatio) {
      return true;
    }
    return false;
  }

  if (lang === 'ru') {
    if (cyrillic > 0 && cyrillic / totalLetters >= cjkSkipRatio) {
      return true;
    }
    return false;
  }

  if (lang === 'en') {
    if (latin > 0 && han === 0 && kana === 0 && hangul === 0 && cyrillic === 0) {
      return true;
    }
    return false;
  }

  return false;
}

module.exports = {
  DEFAULT_MAX_TEXT_CHARS,
  splitParagraphs,
  splitIntoChunkParts,
  splitIntoChunks,
  shouldSkipTranslation,
};
