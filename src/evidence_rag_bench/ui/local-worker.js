// Isolated, ephemeral index. Never send files or questions to a server.
"use strict";
const fileTypes = /\.(txt|md|markdown|log|csv|tsv|jsonl|ndjson)$/i;
const maxFiles = 100;
const maxBytes = 4 * 1024 * 1024;
const maxPassages = 50000;
const maxEntries = 750000;
const maxQuery = 256;
const windowSize = 768;

function tokens(text) {
  const terms = [];
  for (const segment of text.toLowerCase().match(/\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu) || []) {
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

function indexLine(index, file, line, source, unit="line") {
  if (!source.trim()) return;
  // Keep the full phrase searchable even across windows and surrogate pairs.
  const chars = Array.from(source);
  for (let start = 0; start < chars.length; start += windowSize - maxQuery) {
    const text = chars.slice(start, start + windowSize).join("");
    const frequency = new Map();
    const terms = tokens(text);
    for (const term of terms) frequency.set(term, (frequency.get(term) || 0) + 1);
    index.entries += frequency.size;
    if (index.passages.length >= maxPassages || index.entries > maxEntries) fail("largeIndex", file);
    for (const term of frequency.keys()) index.df.set(term, (index.df.get(term) || 0) + 1);
    index.totalLength += terms.length;
    // Keep a little context to distinguish a whole ID from a clipped prefix
    // at either edge of this overlapping window.
    const before = chars.slice(Math.max(0, start - 2), start).join("");
    const after = chars.slice(start + windowSize, start + windowSize + 2).join("");
    index.passages.push({ file, unit, line, column: start + 1, text, frequency, length: terms.length, before, after });
    if (start + windowSize >= chars.length) break;
  }
}

async function buildIndex(files, encoding, documents = new Map()) {
  if (!files.length || files.length > maxFiles || files.reduce((n, f) => n + f.size, 0) > maxBytes) {
    fail("size");
  }
  const index = { files: [], encoding, passages: [], df: new Map(), totalLength: 0, entries: 0 };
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

function search(index, query, literal) {
  query = query.trim();
  if (!query || Array.from(query).length > maxQuery || /[\r\n]/.test(query)) fail("query");
  const terms = Array.from(new Set(tokens(query)));
  const phraseOnly = literal || !terms.length;
  const lowerQuery = query.toLowerCase();
  const requiredIds = phraseOnly ? [] : identifiers(query);
  const count = index.passages.length;
  const average = index.totalLength / count || 1;
  const weights = terms.map((term) => [term, Math.log((count + 1) / ((index.df.get(term) || 0) + 0.5))]);
  const matches = [];
  for (const item of index.passages) {
    const { file, unit, line, column, text, frequency, length } = item;
    const lower = text.toLowerCase();
    if (requiredIds.length) {
      if (requiredIds.some((id) => !lower.includes(id))) continue;
      const available = identifiers(item.before + text + item.after);
      if (requiredIds.some((id) => !available.includes(id))) continue;
    }
    const exact = lower.includes(lowerQuery);
    if (phraseOnly && !exact) continue;
    let score = 0;
    if (!phraseOnly) {
      for (const [term, weight] of weights) {
        const tf = frequency.get(term);
        if (tf) score += weight * tf * 2.5 / (tf + 1.5 * (0.25 + 0.75 * length / average));
      }
      if (!score) continue;
    }
    // Multiple overlapping windows of one line should not crowd out other sources.
    const previous = matches.at(-1);
    if (previous && previous.file === file && previous.line === line) {
      if (previous.exact > exact || (previous.exact === exact && previous.score >= score)) continue;
      matches.pop();
    }
    matches.push({ file, unit, line, column, text, exact, score });
  }
  matches.sort((a, b) => Number(b.exact) - Number(a.exact) || b.score - a.score);
  return { matches, requiredIds, mode: phraseOnly ? "literal" : "bm25", query };
}

let index;
let result;
self.onmessage = async ({ data }) => {
  const { type, id, offset = 0 } = data;
  try {
    if (type === "import") {
      index = await buildIndex(data.files, data.encoding, data.documents);
      result = null;
      self.postMessage({ type, files: index.files, encoding: index.encoding, passages: index.passages.length });
      return;
    }
    if (type === "search") result = search(index, data.query, data.literal);
    const { matches, query, mode, requiredIds } = result;
    self.postMessage({
      type, id, query, mode, requiredIds, offset, total: matches.length, rows: matches.slice(offset, offset + 10),
    });
  } catch (error) {
    self.postMessage({ type, id, error: error.code || "failed", file: error.file });
  }
};
