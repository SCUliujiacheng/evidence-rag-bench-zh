// Isolated, ephemeral index. Never send files or questions to a server.
"use strict";
const fileTypes = /\.(txt|md|markdown|log|csv|tsv|jsonl|ndjson)$/i;
const maxFiles = 100;
const maxBytes = 32 * 1024 * 1024;
const maxFileBytes = 24 * 1024 * 1024;
const maxPlainBytes = 8 * 1024 * 1024;
const maxPassages = 50000;
const maxEntries = 2000000;
// Older libraries allowed 750,000 term/window pairs, including all-unique input.
const maxTerms = 750000;
const maxQuery = 256;
const windowSize = 768;

const segments = /\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu;

function tokens(text) {
  const terms = [];
  for (const segment of text.toLowerCase().match(segments) || []) {
    if (/^\p{Script=Han}/u.test(segment)) {
      const characters = Array.from(segment);
      for (let i = 1; i < characters.length; i++) terms.push(characters[i - 1] + characters[i]);
    } else {
      terms.push(segment);
    }
  }
  return terms;
}

// Keep mixed IDs whole in keyword searches. Han text often has no spaces
// around IDs, so ASCII token boundaries are intentional.
function identifiers(text) {
  const words = text.toLowerCase().match(/[a-z0-9]+(?:[-_][a-z0-9]+)*/g) || [];
  return [...new Set(words.filter((s) => /[a-z]/.test(s) && /\d/.test(s) && (/[-_]/.test(s) || /\d{3}/.test(s))))];
}

function fail(code, file) {
  throw Object.assign(new Error(code), { code, file });
}

// Keep one vocabulary per worker instead of retaining a Map for each window.
// Ten bits hold a local frequency (at most 768 characters in a window).
function addTerms(index, text, file) {
  const terms = tokens(text);
  const frequencies = new Map();
  for (const term of terms) frequencies.set(term, (frequencies.get(term) || 0) + 1);
  const start = index.entries;
  if (start + frequencies.size > maxEntries) fail("largeIndex", file);
  for (const [term, count] of frequencies) {
    let id = index.vocab.get(term);
    if (id === undefined) {
      id = index.vocab.size;
      if (id >= maxTerms) fail("largeIndex", file);
      index.vocab.set(term, id);
    }
    index.df[id]++;
    index.bag[index.entries++] = (id << 10) | count;
  }
  index.totalLength += terms.length;
  return { start, end: index.entries, length: terms.length };
}

function indexLine(index, file, line, source, unit="line") {
  if (!source.trim()) return;
  // Walk code points in bounded windows. Array.from(wholeLine) can otherwise
  // allocate millions of strings for a single-line JSON or log file.
  let start = 0;
  let column = 1;
  while (start < source.length) {
    if (index.passages.length >= maxPassages) fail("largeIndex", file);
    let end = start;
    let next = start;
    let size = 0;
    while (size < windowSize && end < source.length) {
      end += source.codePointAt(end) > 0xffff ? 2 : 1;
      if (++size === windowSize - maxQuery) next = end;
    }
    const text = source.slice(start, end);
    const bag = addTerms(index, text, file);
    const before = source.slice(Math.max(0, start - 2), start);
    const after = source.slice(end, end + 2);
    index.passages.push({ file, unit, line, column, text, size, ...bag, before, after });
    if (end === source.length) break;
    start = next;
    column += windowSize - maxQuery;
  }
}

async function buildIndex(files, encoding, documents = new Map()) {
  if (!files.length || files.length > maxFiles || files.reduce((n, f) => n + f.size, 0) > maxBytes) {
    fail("size");
  }
  if (files.some((f) => f.size > maxFileBytes)
    || files.reduce((n, f) => n + (documents.has(f.name) ? 0 : f.size), 0) > maxPlainBytes) fail("size");
  const index = {
    files: [], encoding, passages: [], vocab: new Map(), df: new Uint32Array(maxTerms),
    bag: new Uint32Array(maxEntries), totalLength: 0, entries: 0,
  };
  for (const file of files) {
    const document = documents.get(file.name);
    if (!document && !fileTypes.test(file.name)) fail("format", file.name);
    if (index.files.some((item) => item.name === file.name)) fail("duplicate", file.name);
    let bytes;
    try {
      bytes = await file.arrayBuffer();
    } catch {
      fail("unreadable", file.name);
    }
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    const sha256 = Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, "0")).join("");
    if (document) {
      document.parts.forEach((text, i) => indexLine(index, file.name, i+1, text, document.unit));
      index.files.push({ name: file.name, sha256, bytes: bytes.byteLength, unit: document.unit, count: document.parts.length });
      continue;
    }
    let source;
    try {
      source = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    } catch {
      fail("encoding", file.name);
    }
    if (!source.trim() || source.includes("\x00")) fail("invalid", file.name);
    let line = 1;
    // Stream physical lines rather than allocating an array of millions of empty rows.
    const breaks = /\r\n?|\n/g;
    let start = 0;
    for (const match of source.matchAll(breaks)) {
      indexLine(index, file.name, line++, source.slice(start, match.index));
      start = match.index + match[0].length;
    }
    indexLine(index, file.name, line, source.slice(start));
    index.files.push({ name: file.name, sha256, bytes: bytes.byteLength });
  }
  return index;
}

// A clipped window or a longer order number cannot supply a whole ID.
// Keep the position of the valid occurrence, even after a similar prefix.
function findText(item, lower, needle, guardStart, guardEnd) {
  for (let at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, at + 1)) {
    if (guardStart && /[a-z0-9][_-]?$/i.test((item.before + lower.slice(0, at)).slice(-2))) continue;
    if (guardEnd && /^[_-]?[a-z0-9]/i.test((lower.slice(at + needle.length) + item.after).slice(0, 2))) continue;
    return at;
  }
  return -1;
}

// Pick the passages before ranking. A result page and its neighbors use this
// exact view, even if a high-scoring file outside the selection has many hits.
function searchView(index, scope, literal) {
  if (scope == null) return index;
  if (!Array.isArray(scope) || !scope.length || scope.length > index.files.length) fail("scope");
  const names = new Set(scope);
  const files = index.files.filter(file => names.has(file.name));
  if (files.length !== scope.length) fail("scope");
  const passages = index.passages.filter(item => names.has(item.file));
  const view = { ...index, files, passages, scope: files.map(file => file.name) };
  if (literal) return view;
  // Reuse the packed term counts. Recomputing the frequency and length
  // statistics makes BM25 equivalent to indexing only the selected files.
  view.df = new Uint32Array(index.vocab.size);
  view.totalLength = 0;
  for (const item of passages) {
    view.totalLength += item.length;
    for (let i = item.start; i < item.end; i++) view.df[index.bag[i] >>> 10]++;
  }
  return view;
}

function search(index, query, literal) {
  query = query.trim();
  if (!query || Array.from(query).length > maxQuery || /[\r\n]/.test(query)) fail("query");
  const terms = Array.from(new Set(tokens(query)));
  const phraseOnly = literal || !terms.length;
  const lowerQuery = query.toLowerCase();
  const requiredIds = phraseOnly ? [] : identifiers(query);
  const guardStart = requiredIds.some((id) => lowerQuery.startsWith(id));
  const guardEnd = requiredIds.some((id) => lowerQuery.endsWith(id));
  const count = index.passages.length;
  const average = index.totalLength / count || 1;
  const weights = new Float64Array(index.vocab.size);
  for (const term of terms) {
    const id = index.vocab.get(term);
    if (id !== undefined) weights[id] = Math.log((count + 1) / (index.df[id] + 0.5));
  }
  const matches = [];
  for (let pos = 0; pos < count; pos++) {
    const item = index.passages[pos];
    const lower = item.text.toLowerCase();
    if (requiredIds.some((id) => findText(item, lower, id, true, true) < 0)) continue;
    const at = findText(item, lower, lowerQuery, guardStart, guardEnd);
    const exact = at >= 0;
    if (phraseOnly && !exact) continue;
    let score = 0;
    if (!phraseOnly) {
      const factor = 1.5 * (0.25 + 0.75 * item.length / average);
      for (let i = item.start; i < item.end; i++) {
        const entry = index.bag[i];
        const weight = weights[entry >>> 10];
        const tf = entry & 1023;
        if (weight) score += weight * tf * 2.5 / (tf + factor);
      }
      if (!score) continue;
    }
    // Multiple overlapping windows of one line should not crowd out other sources.
    const previous = matches.at(-1);
    if (previous && index.passages[previous.pos].file === item.file && index.passages[previous.pos].line === item.line) {
      if (previous.exact > exact || (previous.exact === exact && previous.score >= score)) continue;
      matches.pop();
    }
    matches.push({ pos, at, exact, score });
  }
  matches.sort((a, b) => Number(b.exact) - Number(a.exact) || b.score - a.score);
  // Count each matching line, paragraph or page once, after window deduplication.
  const fileHits = new Map(index.files.map(file => [file.name, 0]));
  for (const match of matches) {
    const file = index.passages[match.pos].file;
    fileHits.set(file, fileHits.get(file) + 1);
  }
  return { matches, fileHits, requiredIds, mode: phraseOnly ? "literal" : "bm25", query };
}

// A partial BM25 result can match only one term. Mark that actual term,
// not a shorter substring of another word.
function firstTerm(lower, query) {
  const wanted = new Set(tokens(query));
  for (const part of lower.matchAll(segments)) {
    const word = part[0];
    if (wanted.has(word)) return { at: part.index, needle: word, kind: "term" };
    if (!/^\p{Script=Han}/u.test(word)) continue;
    const chars = Array.from(word);
    let at = part.index;
    for (let i = 1; i < chars.length; i++) {
      const needle = chars[i - 1] + chars[i];
      if (wanted.has(needle)) return { at, needle, kind: "term" };
      at += chars[i - 1].length;
    }
  }
  return null;
}

// Positions in the lowercased string may not line up with the original text.
// Report only complete original code points. All citation ranges are inclusive.
function location(item, match, query, ids) {
  const lower = item.text.toLowerCase();
  const anchor = match.exact ? { at: match.at, needle: query.toLowerCase(), kind: "phrase" }
    : ids.length ? { at: findText(item, lower, ids[0], true, true), needle: ids[0], kind: "identifier" }
    : firstTerm(lower, query);
  if (!anchor) return null;
  const { at, needle, kind } = anchor;
  let offset = 0;
  let column = item.column;
  let start;
  for (const char of item.text) {
    if (offset === at) start = column;
    offset += char.toLowerCase().length;
    if (offset === at + needle.length && start !== undefined) {
      return { start, end: column, kind };
    }
    if (offset > at + needle.length) break;
    column++;
  }
  return null;
}

function neighbor(index, pos, delta) {
  const current = index.passages[pos];
  const other = index.passages[pos + delta];
  if (!other || other.file !== current.file) return null;
  const same = other.line === current.line;
  const limit = 320;
  const left = same && delta > 0 ? current.column + current.size - other.column : 0;
  const right = same && delta < 0 ? current.column - other.column : other.size;
  const from = delta < 0 ? Math.max(left, right - limit) : left;
  const to = Math.min(right, from + limit);
  if (to <= from) return null;
  return {
    line: other.line, unit: other.unit, column: other.column + from, endColumn: other.column + to - 1,
    text: Array.from(other.text).slice(from, to).join(""),
  };
}

function resultRow(index, match, query, ids) {
  const { pos, score, exact } = match;
  const item = index.passages[pos];
  const { file, unit, line, column, text, size } = item;
  return {
    file, unit, line, column, endColumn: column + size - 1, text, exact, score,
    hit: location(item, match, query, ids),
    previous: neighbor(index, pos, -1), next: neighbor(index, pos, 1),
  };
}

// Rankings can change when other files are updated. Resume at the original
// excerpt only if that file is still in scope and its bytes are unchanged.
function findPosition({ view, matches }, position) {
  const { file, sha256, unit, line, column } = position;
  if (!view.files.some(item => item.name === file && item.sha256 === sha256)) return -1;
  return matches.findIndex(({ pos }) => {
    const item = view.passages[pos];
    return item.file === file && item.unit === unit && item.line === line && item.column === column;
  });
}

let index;
let result;
self.onmessage = async ({ data }) => {
  const { type, id } = data;
  let offset = data.offset ?? 0;
  let resumeAt = null;
  try {
    if (type === "import") {
      index = await buildIndex(data.files, data.encoding, data.documents);
      result = null;
      self.postMessage({ type, files: index.files, encoding: index.encoding, passages: index.passages.length });
      return;
    }
    if (type === "search") {
      result = null;
      const view = searchView(index, data.scope, data.literal);
      result = { ...search(view, data.query, data.literal), view };
      if (data.position) {
        resumeAt = findPosition(result, data.position);
        offset = resumeAt < 0 ? 0 : Math.floor(resumeAt / 10) * 10;
      }
    }
    if (!result || !Number.isSafeInteger(offset) || offset < 0 || offset % 10 !== 0 ||
        (offset && offset >= result.matches.length)) fail("query");
    const { matches, query, mode, requiredIds, view } = result;
    self.postMessage({
      type, id, query, mode, requiredIds, offset, resumeAt, total: matches.length, scope: view.scope ?? null, fileHits: result.fileHits,
      rows: matches.slice(offset, offset + 10).map((match) => resultRow(view, match, query, requiredIds)),
    });
  } catch (error) {
    self.postMessage({ type, id, error: error.code || "failed", file: error.file });
  }
};
