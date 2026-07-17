/*
 * Faithful-Markdown, character-level BPE tokenizer — matches the reference
 * solution's methodology rather than our original byte-level approach:
 *
 *   - Corpus: full rendered Wikipedia HTML (Parsoid, via the REST API),
 *     converted to Markdown that keeps links, tables, citations, images,
 *     and category tags (see htmlToFaithfulMarkdown below).
 *   - Normalizer: NFKC (Unicode canonical/compatibility normalization).
 *   - Pretokenizer: Metaspace — each literal space becomes a visible '▁'
 *     marker prefixed onto the following piece; every other character,
 *     including newlines, stays literal. This preserves paragraph breaks
 *     and repeated spaces exactly, unlike collapsing all whitespace.
 *   - Base vocabulary: NOT a fixed byte range. It's whatever distinct
 *     characters actually appear in the (weighted) training corpus, plus
 *     one reserved [UNK] id.
 *   - Encoding a character that was never seen during training maps to
 *     [UNK] and is UNRECOVERABLE on decode (shown as U+FFFD). This is a
 *     real, load-bearing difference from byte-level BPE: this tokenizer's
 *     losslessness is conditional on the training corpus's coverage, not
 *     unconditional like our original design.
 */

const METASPACE = '▁'; // ▁
const UNK_ID = 0;

function nfkcNormalize(text) {
  return text.normalize('NFKC');
}

// Faithful-unit counter, matching the reference's regex: one contiguous
// letter/mark/number run counts as one unit; every other non-space
// character (each punctuation/symbol mark) counts as its own separate
// unit. This is intentionally NOT the same population as our old
// pretoken-based word count — it undercounts "words" relative to raw
// punctuation density, which is why ratios computed this way land below
// 1.0 on markup-heavy text instead of above it.
const FAITHFUL_UNIT_RE = /[\p{L}\p{M}\p{N}]+|[^\s\p{L}\p{M}\p{N}]/gu;
function faithfulUnitCount(text) {
  return (text.match(FAITHFUL_UNIT_RE) || []).length;
}

/**
 * Metaspace pretokenizer (prepend_scheme="never"): scans character by
 * character (proper code-point iteration via for..of); each literal space
 * starts a new piece carrying the METASPACE marker. Every other character —
 * including \n, \t — stays literal within whatever piece it falls in, so
 * paragraph breaks and non-space whitespace are preserved exactly. The very
 * first piece gets no artificial leading marker unless the text itself
 * starts with a space.
 */
function metaspacePretokenize(text) {
  const pieces = [];
  let current = '';
  let started = false;
  for (const ch of text) {
    if (ch === ' ') {
      pieces.push(current);
      current = METASPACE;
    } else {
      current += ch;
    }
    started = true;
  }
  if (started) pieces.push(current);
  if (pieces.length && pieces[0] === '') pieces.shift();
  return pieces;
}

function decodeMetaspace(s) {
  return s.split(METASPACE).join(' ');
}

function pairKey(a, b) {
  return a * 100000 + b; // ids stay well under 100000 (vocab size 10000)
}

/**
 * Discover the base character alphabet across one or more weighted training
 * texts, and build the frequency table of pretoken pieces (already mapped
 * to that alphabet) with each language's oversampling weight folded
 * directly into the frequency count — mathematically identical to
 * duplicating a language's file `weight` times in the trainer's input,
 * without actually copying megabytes of text in memory.
 *
 * languageTexts: [{ text, weight }, ...]
 */
function buildCharCorpus(languageTexts) {
  const charSet = new Set();
  const normalized = languageTexts.map(({ text, weight }) => {
    const norm = nfkcNormalize(text);
    for (const ch of norm) charSet.add(ch);
    return { norm, weight };
  });
  charSet.delete(' '); // space never appears literally after Metaspace substitution
  charSet.add(METASPACE);

  const sortedChars = Array.from(charSet).sort((a, b) => a.codePointAt(0) - b.codePointAt(0));
  const charToId = new Map();
  const idToChar = new Map();
  sortedChars.forEach((ch, i) => {
    const id = i + 1; // 0 reserved for [UNK]
    charToId.set(ch, id);
    idToChar.set(id, ch);
  });

  const freqByKey = new Map();
  for (const { norm, weight } of normalized) {
    const pieces = metaspacePretokenize(norm);
    for (const piece of pieces) {
      const ids = Array.from(piece).map((ch) => charToId.get(ch));
      const key = ids.join(',');
      let entry = freqByKey.get(key);
      if (!entry) { entry = { symbols: ids, freq: 0 }; freqByKey.set(key, entry); }
      entry.freq += weight;
    }
  }

  return {
    charToId,
    idToChar,
    baseVocabSize: sortedChars.length + 1, // +1 for [UNK]
    words: Array.from(freqByKey.values()),
  };
}

/**
 * Resumable BPE trainer using an incremental pair-count algorithm (avoids
 * O(vocabSize * corpusLength) full rescans). Operates purely on numeric
 * symbol ids, agnostic to whether they represent bytes or characters —
 * `baseVocabSize` sets where merge ids start counting from.
 */
class BPETrainer {
  constructor(baseVocabSize) {
    this.BASE = baseVocabSize;
    this.nextId = this.BASE;
    this.mergeList = []; // [a, b, newId]
    this.mergeMap = new Map(); // "a,b" -> {rank, newId}
    this.words = []; // { symbols: number[], freq: number }
    this.pairCount = new Map(); // pairKey -> freq-weighted count
    this.pairWords = new Map(); // pairKey -> Set(wordIndex), lazy/may contain stale entries
  }

  vocabSize() {
    return this.nextId;
  }

  _addPairAt(wIdx, a, b, delta) {
    const k = pairKey(a, b);
    this.pairCount.set(k, (this.pairCount.get(k) || 0) + delta);
    if (delta > 0) {
      let s = this.pairWords.get(k);
      if (!s) { s = new Set(); this.pairWords.set(k, s); }
      s.add(wIdx);
    }
  }

  /** wordFreqList: [{symbols: number[], freq: number}, ...] */
  addWords(wordFreqList) {
    for (const w of wordFreqList) {
      const wIdx = this.words.length;
      this.words.push(w);
      for (let j = 0; j < w.symbols.length - 1; j++) {
        this._addPairAt(wIdx, w.symbols[j], w.symbols[j + 1], w.freq);
      }
    }
  }

  _findBestPair() {
    let bestKey = -1, bestCount = 0;
    for (const [k, c] of this.pairCount) {
      if (c > bestCount) { bestCount = c; bestKey = k; }
    }
    if (bestKey === -1 || bestCount <= 0) return null;
    const a = Math.floor(bestKey / 100000);
    const b = bestKey % 100000;
    return [a, b, bestCount];
  }

  /** Merge until nextId reaches vocabSize or no mergeable pairs remain. */
  trainUntil(vocabSize, onProgress) {
    const startMerges = this.mergeList.length;
    while (this.nextId < vocabSize) {
      const best = this._findBestPair();
      if (!best) break;
      const [a, b] = best;
      const newId = this.nextId++;
      const k = pairKey(a, b);
      const rank = this.mergeList.length;
      this.mergeMap.set(a + ',' + b, { rank, newId });
      this.mergeList.push([a, b, newId]);

      const candidateWords = this.pairWords.get(k) || new Set();
      this.pairWords.delete(k);
      this.pairCount.delete(k);

      for (const wIdx of candidateWords) {
        const word = this.words[wIdx];
        const symbols = word.symbols;
        const freq = word.freq;
        if (symbols.length < 2) continue;

        const merged = [];
        let i = 0;
        let changed = false;
        while (i < symbols.length) {
          if (i < symbols.length - 1 && symbols[i] === a && symbols[i + 1] === b) {
            if (merged.length > 0) {
              this._addPairAt(wIdx, merged[merged.length - 1], symbols[i], -freq);
            }
            this._addPairAt(wIdx, symbols[i], symbols[i + 1], -freq);
            if (i + 2 < symbols.length) {
              this._addPairAt(wIdx, symbols[i + 1], symbols[i + 2], -freq);
            }
            merged.push(newId);
            i += 2;
            changed = true;
          } else {
            merged.push(symbols[i]);
            i += 1;
          }
        }

        if (!changed) continue;
        word.symbols = merged;

        for (let j = 0; j < merged.length - 1; j++) {
          if (merged[j] === newId || merged[j + 1] === newId) {
            this._addPairAt(wIdx, merged[j], merged[j + 1], freq);
          }
        }
      }

      if (onProgress && this.mergeList.length % 200 === 0) onProgress(this.mergeList.length, vocabSize - this.BASE);
    }
    if (onProgress) onProgress(this.mergeList.length, vocabSize - this.BASE);
    return this.mergeList.length - startMerges; // merges done this call
  }
}

/**
 * Encode a single Metaspace piece (string) into a list of token ids using
 * trained merges. Any character not in charToId (never seen during
 * training) maps to UNK_ID — this is where information can be lost.
 */
function encodeCharToken(pieceStr, mergeMap, charToId, cache) {
  if (cache && cache.has(pieceStr)) return cache.get(pieceStr);

  let symbols = Array.from(pieceStr).map((ch) => (charToId.has(ch) ? charToId.get(ch) : UNK_ID));
  if (symbols.length === 0) return symbols;

  while (symbols.length > 1) {
    let bestRank = Infinity, bestPos = -1, bestNewId = -1;
    for (let i = 0; i < symbols.length - 1; i++) {
      const m = mergeMap.get(symbols[i] + ',' + symbols[i + 1]);
      if (m && m.rank < bestRank) {
        bestRank = m.rank;
        bestPos = i;
        bestNewId = m.newId;
      }
    }
    if (bestPos === -1) break;
    symbols = symbols.slice(0, bestPos).concat([bestNewId], symbols.slice(bestPos + 2));
  }

  if (cache) cache.set(pieceStr, symbols);
  return symbols;
}

/** Encode a full text (NFKC-normalize, Metaspace-pretokenize, BPE-merge). */
function encodeText(text, mergeMap, charToId) {
  const norm = nfkcNormalize(text);
  const pieces = metaspacePretokenize(norm);
  const cache = new Map();
  const ids = [];
  for (const piece of pieces) {
    const encoded = encodeCharToken(piece, mergeMap, charToId, cache);
    for (const id of encoded) ids.push(id);
  }
  return ids;
}

/** Count total BPE tokens produced when encoding a full text. */
function countTokens(text, mergeMap, charToId) {
  return encodeText(text, mergeMap, charToId).length;
}

/**
 * Reconstruct the character sequence each vocabulary id decodes to: base
 * ids are the single characters themselves; each merge id is the
 * concatenation of its two parents' character sequences, in training
 * order. Index 0 ([UNK]) has no real character sequence.
 */
function buildVocabChars(mergeList, idToChar) {
  const vocabChars = [];
  vocabChars[UNK_ID] = null;
  for (const [id, ch] of idToChar) vocabChars[id] = [ch];
  for (const [a, b, newId] of mergeList) {
    vocabChars[newId] = vocabChars[a].concat(vocabChars[b]);
  }
  return vocabChars;
}

/**
 * Decode a list of token ids back into text. [UNK] decodes as U+FFFD
 * (replacement character) — the visible signal that a character seen at
 * encode time had no representation in this tokenizer's vocabulary.
 */
function decodeTokens(ids, vocabChars) {
  const parts = [];
  for (const id of ids) {
    parts.push(id === UNK_ID ? '�' : vocabChars[id].join(''));
  }
  return decodeMetaspace(parts.join(''));
}

/**
 * Render a token's characters as a readable line: the Metaspace marker
 * becomes a visible middle dot, and control characters get named escapes.
 * Unlike the old byte-level version, every character-level token is always
 * individually valid text — there's no "partial multi-byte sequence" case,
 * so no hex fallback is needed.
 */
function charsToDisplayString(str) {
  return str
    .split(METASPACE).join('·')
    .replace(/\n/g, '⏎')
    .replace(/\r/g, '␍')
    .replace(/\t/g, '⇥');
}

/**
 * Build a plain-text dump of the full learned vocabulary: one line per
 * token id (0..vocabSize-1) with its decoded string, followed by the merge
 * list in the order they were learned.
 */
function vocabToText(mergeList, vocabSize, idToChar) {
  const vocabChars = buildVocabChars(mergeList, idToChar);
  const lines = [];
  const baseVocabSize = idToChar.size + 1;
  lines.push(`# Character-level BPE vocabulary: ${vocabSize} tokens (${baseVocabSize} base chars incl. [UNK] + ${mergeList.length} merges)`);
  lines.push('# Legend: ·=space (Metaspace marker)  ⏎=newline  ␍=carriage return  ⇥=tab  id 0 = [UNK] (unrepresentable character)');
  lines.push('#');
  lines.push('# --- Vocabulary (id, then token) ---');
  lines.push(`0\t[UNK]`);
  for (let id = 1; id < vocabSize; id++) {
    lines.push(`${id}\t${charsToDisplayString(vocabChars[id].join(''))}`);
  }
  lines.push('#');
  lines.push('# --- Merges, in the order they were learned (rank, parent ids -> new id, parent tokens -> merged token) ---');
  for (let rank = 0; rank < mergeList.length; rank++) {
    const [a, b, newId] = mergeList[rank];
    const disp = (id) => (id === UNK_ID ? '[UNK]' : charsToDisplayString(vocabChars[id].join('')));
    lines.push(`${rank}\t${a}+${b} -> ${newId}\t"${disp(a)}" + "${disp(b)}" = "${disp(newId)}"`);
  }
  return lines.join('\n');
}

/**
 * Build the full learned tokenizer as a JSON-serializable object: every
 * token id's decoded text (null for [UNK], which has no fixed character
 * sequence), plus the merge list in the order they were learned.
 */
function vocabToJSON(mergeList, vocabSize, idToChar) {
  const vocabChars = buildVocabChars(mergeList, idToChar);
  const tokens = [{ id: UNK_ID, text: null, isUnk: true }];
  for (let id = 1; id < vocabSize; id++) {
    tokens.push({ id, text: vocabChars[id].join('') });
  }
  const merges = mergeList.map(([a, b, newId], rank) => ({ rank, a, b, id: newId }));
  return {
    vocab_size: vocabSize,
    base_vocab_size: idToChar.size + 1,
    merge_count: mergeList.length,
    metaspace_marker: METASPACE,
    tokens,
    merges,
  };
}

/* -------------------------------------------------------------------- */
/* HTML -> "faithful Markdown" conversion                                 */
/* -------------------------------------------------------------------- */

/**
 * Convert full rendered Wikipedia HTML (Parsoid, from the REST API) into a
 * "faithful" Markdown representation: keeps links, images, tables,
 * citations, and category tags (converted to visible "Category: ..."
 * lines), stripping only script/style/meta machinery. This mirrors the
 * reference solution's philosophy (preserve visible content rather than
 * clip it to bare prose) using the browser's native DOMParser instead of
 * BeautifulSoup + markdownify — the output won't be byte-identical to
 * their Python library's formatting choices, but follows the same rule:
 * nothing visible gets silently dropped.
 */
function htmlToFaithfulMarkdown(html, domain) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const body = doc.body || doc.documentElement;

  body.querySelectorAll('script, style, meta').forEach((el) => el.remove());
  body.querySelectorAll('link').forEach((el) => {
    const rel = el.getAttribute('rel') || '';
    const href = el.getAttribute('href') || '';
    if (rel.includes('mw:PageProp/Category') && href) {
      el.replaceWith(doc.createTextNode(`\nCategory: ${href}\n`));
    } else {
      el.remove();
    }
  });

  // Plain string concatenation, NOT the URL API: `new URL(...).href` always
  // percent-encodes non-ASCII path segments, which would turn every internal
  // link to a Devanagari/Telugu/Kannada-titled page into a ~9x-longer ASCII
  // blob (each UTF-8 byte -> "%XX"). The reference solution's Python
  // urljoin() does simple path-joining without re-encoding already-literal
  // Unicode text, so we match that here to keep links human-readable and
  // avoid inflating the faithful-unit count with encoding artifacts.
  const base = `https://${domain}/wiki/`;
  body.querySelectorAll('a[href], img[src], source[src]').forEach((el) => {
    const attr = el.tagName === 'A' ? 'href' : 'src';
    let value = el.getAttribute(attr);
    if (!value) return;
    if (value.startsWith('//')) value = 'https:' + value;
    else if (value.startsWith('./')) value = base + value.slice(2);
    else if (value.startsWith('/')) value = `https://${domain}` + value;
    el.setAttribute(attr, value);
  });

  const markdown = nodeToMarkdown(body);
  return normalizeMarkdown(markdown);
}

function normalizeMarkdown(markdown) {
  return markdown
    .replace(/ /g, ' ')
    .replace(/\n{4,}/g, '\n\n\n')
    .replace(/[ \t]+\n/g, '\n')
    .trim() + '\n';
}

function nodeToMarkdown(node) {
  let out = '';
  for (const child of node.childNodes) out += singleNodeToMarkdown(child);
  return out;
}

function singleNodeToMarkdown(node) {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent;
  if (node.nodeType !== Node.ELEMENT_NODE) return '';
  const tag = node.tagName.toLowerCase();
  const inner = () => nodeToMarkdown(node);

  switch (tag) {
    case 'script': case 'style': case 'meta': return '';
    case 'br': return '  \n';
    case 'hr': return '\n\n---\n\n';
    case 'h1': return `\n\n# ${inner().trim()}\n\n`;
    case 'h2': return `\n\n## ${inner().trim()}\n\n`;
    case 'h3': return `\n\n### ${inner().trim()}\n\n`;
    case 'h4': return `\n\n#### ${inner().trim()}\n\n`;
    case 'h5': return `\n\n##### ${inner().trim()}\n\n`;
    case 'h6': return `\n\n###### ${inner().trim()}\n\n`;
    case 'p': case 'div': case 'section': return `${inner()}\n\n`;
    case 'strong': case 'b': return `**${inner()}**`;
    case 'em': case 'i': return `*${inner()}*`;
    case 'span': return inner(); // stripped: keep children, drop the wrapper tag
    case 'sup': return `[${inner()}]`;
    case 'a': {
      const href = node.getAttribute('href') || '';
      const title = node.getAttribute('title');
      const text = inner().trim() || href;
      return title ? `[${text}](${href} "${title}")` : `[${text}](${href})`;
    }
    case 'img': {
      const src = node.getAttribute('src') || node.getAttribute('resource') || '';
      const alt = node.getAttribute('alt') || 'image';
      return `![${alt}](${src})`;
    }
    case 'li': {
      const parentTag = node.parentElement ? node.parentElement.tagName.toLowerCase() : 'ul';
      const marker = parentTag === 'ol' ? '1.' : '-';
      return `${marker} ${inner().trim()}\n`;
    }
    case 'ul': case 'ol': return `\n${inner()}\n`;
    case 'blockquote': return `\n> ${inner().trim().replace(/\n/g, '\n> ')}\n\n`;
    case 'code': return `\`${inner()}\``;
    case 'pre': return `\n\`\`\`\n${inner()}\n\`\`\`\n`;
    case 'table': return `\n${tableToMarkdown(node)}\n`;
    default: return inner();
  }
}

/**
 * Direct <tr> rows belonging to this table only — NOT `table.querySelectorAll('tr')`,
 * which matches every descendant <tr>, including rows of a nested <table>
 * sitting inside one of this table's cells. Wikipedia infoboxes nest tables
 * heavily (flag+emblem side by side, multi-script names, etc.); counting
 * those nested rows twice (once as part of the cell's own recursive
 * rendering, once again as top-level rows here) was silently duplicating a
 * large fraction of infobox content.
 */
function directRows(table) {
  const rows = [];
  for (const child of table.children) {
    const tag = child.tagName.toLowerCase();
    if (tag === 'tr') {
      rows.push(child);
    } else if (tag === 'tbody' || tag === 'thead' || tag === 'tfoot') {
      for (const grandchild of child.children) {
        if (grandchild.tagName.toLowerCase() === 'tr') rows.push(grandchild);
      }
    }
  }
  return rows;
}

function tableToMarkdown(table) {
  const rows = directRows(table);
  if (!rows.length) return '';
  let out = '';
  rows.forEach((row, i) => {
    const cells = Array.from(row.children).map((c) => nodeToMarkdown(c).trim().replace(/\n+/g, ' '));
    out += `| ${cells.join(' | ')} |\n`;
    if (i === 0) out += `| ${cells.map(() => '---').join(' | ')} |\n`;
  });
  return out;
}

/* -------------------------------------------------------------------- */
/* Minimal dependency-free ZIP writer (store method, no compression)      */
/* -------------------------------------------------------------------- */

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function writeUint32LE(arr, offset, value) {
  arr[offset] = value & 0xff;
  arr[offset + 1] = (value >>> 8) & 0xff;
  arr[offset + 2] = (value >>> 16) & 0xff;
  arr[offset + 3] = (value >>> 24) & 0xff;
}

function writeUint16LE(arr, offset, value) {
  arr[offset] = value & 0xff;
  arr[offset + 1] = (value >>> 8) & 0xff;
}

/**
 * Build a standard, uncompressed ("store" method) ZIP archive from a list of
 * {name, content} entries (content is a UTF-8 string or a Uint8Array), with
 * no external dependency. Implements just the pieces of the ZIP spec any
 * unzip tool needs: a local file header + raw data per entry, a central
 * directory, and the end-of-central-directory record.
 */
function buildZip(files) {
  const encoder = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, content } of files) {
    const nameBytes = encoder.encode(name);
    const dataBytes = typeof content === 'string' ? encoder.encode(content) : content;
    const crc = crc32(dataBytes);
    const size = dataBytes.length;

    const localHeader = new Uint8Array(30 + nameBytes.length);
    writeUint32LE(localHeader, 0, 0x04034b50);
    writeUint16LE(localHeader, 4, 20); // version needed to extract
    writeUint16LE(localHeader, 6, 0x0800); // general purpose flag: UTF-8 names
    writeUint16LE(localHeader, 8, 0); // compression method: stored
    writeUint16LE(localHeader, 10, 0); // last mod time
    writeUint16LE(localHeader, 12, 0x21); // last mod date (arbitrary valid value)
    writeUint32LE(localHeader, 14, crc);
    writeUint32LE(localHeader, 18, size); // compressed size == uncompressed (stored)
    writeUint32LE(localHeader, 22, size);
    writeUint16LE(localHeader, 26, nameBytes.length);
    writeUint16LE(localHeader, 28, 0); // extra field length
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, dataBytes);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    writeUint32LE(centralHeader, 0, 0x02014b50);
    writeUint16LE(centralHeader, 4, 20); // version made by
    writeUint16LE(centralHeader, 6, 20); // version needed to extract
    writeUint16LE(centralHeader, 8, 0x0800);
    writeUint16LE(centralHeader, 10, 0);
    writeUint16LE(centralHeader, 12, 0);
    writeUint16LE(centralHeader, 14, 0x21);
    writeUint32LE(centralHeader, 16, crc);
    writeUint32LE(centralHeader, 20, size);
    writeUint32LE(centralHeader, 24, size);
    writeUint16LE(centralHeader, 28, nameBytes.length);
    writeUint16LE(centralHeader, 30, 0); // extra field length
    writeUint16LE(centralHeader, 32, 0); // file comment length
    writeUint16LE(centralHeader, 34, 0); // disk number start
    writeUint16LE(centralHeader, 36, 0); // internal file attributes
    writeUint32LE(centralHeader, 38, 0); // external file attributes
    writeUint32LE(centralHeader, 42, offset); // relative offset of local header
    centralHeader.set(nameBytes, 46);
    centralParts.push(centralHeader);

    offset += localHeader.length + dataBytes.length;
  }

  const centralDirStart = offset;
  const centralDirSize = centralParts.reduce((sum, c) => sum + c.length, 0);

  const eocd = new Uint8Array(22);
  writeUint32LE(eocd, 0, 0x06054b50);
  writeUint16LE(eocd, 4, 0); // disk number
  writeUint16LE(eocd, 6, 0); // disk where central directory starts
  writeUint16LE(eocd, 8, files.length); // central directory records on this disk
  writeUint16LE(eocd, 10, files.length); // total central directory records
  writeUint32LE(eocd, 12, centralDirSize);
  writeUint32LE(eocd, 16, centralDirStart);
  writeUint16LE(eocd, 20, 0); // comment length

  return new Blob([...localParts, ...centralParts, eocd], { type: 'application/zip' });
}
