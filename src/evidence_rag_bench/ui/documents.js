// Office files stay inside the browser. No HTML rendering or external links.
const maxText = 2 * 1024 * 1024;
const word = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

function check(ok, code) {
  if (!ok) throw new Error(code);
}

function paragraphs(xml) {
  check(!/<!DOCTYPE|<!ENTITY|<\?xml-stylesheet/i.test(xml), "docx");
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  const root = doc.documentElement;
  check(root.namespaceURI === word && root.localName === "document", "docx");
  const bodies = root.getElementsByTagNameNS(word, "body");
  check(bodies.length === 1 && bodies[0].parentNode === root, "docx");
  const body = bodies[0];
  const parts = [];
  // Accept plain text and formatting only. Never hide content we cannot locate.
  const nodes = root.getElementsByTagName("*");
  check(nodes.length <= 100000, "largeIndex");
  for (const node of nodes) {
    const tag = node.localName;
    if (/Change$/.test(tag) || [
      "ins", "del", "moveFrom", "moveTo", "fldSimple", "fldChar", "instrText",
      "drawing", "object", "pict", "tbl", "txbxContent", "altChunk", "sdt",
      "AlternateContent", "sym", "hyperlink", "vanish", "numPr", "sectPrChange",
      "headerReference", "footerReference", "commentReference", "oMath", "oMathPara",
    ].includes(tag)) throw new Error("complex");
    if (tag === "t") check(node.parentNode.localName === "r" && node.parentNode.parentNode?.localName === "p" && node.parentNode.parentNode?.parentNode === body, "complex");
    if (node.namespaceURI !== word && node.textContent.trim()) throw new Error("complex");
  }
  for (const p of body.children) {
    if (p.namespaceURI === word && p.localName === "sectPr") continue;
    check(p.namespaceURI === word && p.localName === "p", "complex");
    let text = "";
    for (const run of p.children) {
      check(run.namespaceURI === word, "complex");
      if (["pPr", "bookmarkStart", "bookmarkEnd", "proofErr"].includes(run.localName)) continue;
      check(run.localName === "r", "complex");
      for (const node of run.children) {
        check(node.namespaceURI === word, "complex");
        switch (node.localName) {
          case "t": text += node.textContent; break;
          case "tab": text += "\t"; break;
          case "br":
          case "cr": text += "\n"; break;
          case "noBreakHyphen": text += "\u2011"; break;
          case "softHyphen": text += "\u00ad"; break;
          case "rPr":
          case "lastRenderedPageBreak": break;
          default: throw new Error("complex");
        }
      }
    }
    parts.push(text);
    check(parts.length <= 50000, "largeIndex");
  }
  check(parts.some((part) => part.trim()), "docx");
  return parts;
}

async function readWord(file, signal) {
  await import("/readers/zip-core.min.js");
  const { ZipReader, BlobReader } = globalThis.zip;
  const reader = new ZipReader(new BlobReader(file), { useWebWorkers: false });
  try {
    const names = new Set();
    let document;
    for await (const entry of reader.getEntriesGenerator({ signal })) {
      signal.throwIfAborted();
      const name = entry.filename;
      check(!names.has(name) && names.size < 512 && !entry.encrypted, "docx");
      names.add(name);
      if (/^word\/(header|footer|comments|footnotes|endnotes|embeddings|vbaProject)/i.test(name)) {
        throw new Error("complex");
      }
      if (name === "word/document.xml") document = entry;
    }
    check(document && names.has("[Content_Types].xml") && document.uncompressedSize <= maxText, "docx");
    const output = new Uint8Array(document.uncompressedSize);
    let position = 0;
    const sink = new WritableStream({
      write(chunk) {
        check(position + chunk.length <= output.length, "docx");
        output.set(chunk, position);
        position += chunk.length;
      },
    });
    await document.getData(sink, { signal, checkSignature: true, useWebWorkers: false });
    check(position === output.length, "docx");
    return paragraphs(new TextDecoder("utf-8", { fatal: true }).decode(output));
  } finally {
    await reader.close();
  }
}

async function readPdf(file, signal) {
  const pdf = await import("/readers/pdf.min.mjs");
  pdf.GlobalWorkerOptions.workerSrc = "/readers/pdf.worker.min.mjs";
  signal.throwIfAborted();
  const task = pdf.getDocument({
    data: new Uint8Array(await file.arrayBuffer()),
    disableFontFace: true, useSystemFonts: false, useWasm: false,
    enableXfa: false, stopAtErrors: true, isEvalSupported: false,
    standardFontDataUrl: new URL("/readers/standard_fonts/", location.origin).href,
    cMapUrl: new URL("/readers/cmaps/", location.origin).href, cMapPacked: true,
  });
  const stop = () => { void task.destroy(); };
  signal.addEventListener("abort", stop, { once: true });
  try {
    const doc = await task.promise;
    check(doc.numPages > 0 && doc.numPages <= 150, "pdf");
    let length = 0;
    const pages = [];
    for (let i = 1; i <= doc.numPages; i++) {
      signal.throwIfAborted();
      const page = await doc.getPage(i);
      const reader = page.streamTextContent({ disableNormalization: true }).getReader();
      let text = "";
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          for (const item of value.items) {
            if (typeof item.str !== "string") continue;
            length += item.str.length + 1;
            check(length <= maxText, "officeText");
            text += item.str + (item.hasEOL ? "\n" : "");
          }
        }
      } finally {
        reader.releaseLock();
        page.cleanup();
      }
      check(text.trim() && !/[\u0000\ufffd]/.test(text), "pdf");
      pages.push(text);
    }
    return pages;
  } finally {
    signal.removeEventListener("abort", stop);
    if (!signal.aborted) await task.destroy();
  }
}

export async function extractDocuments(files, signal, cached = new Map()) {
  check(files.length <= 100 && files.reduce((n, f) => n + f.size, 0) <= 32 * 1024 * 1024, "size");
  const ready = await fetch("/readers/ready", { signal, cache: "no-store" });
  check(ready.ok && (await ready.json()).installed, "setup");
  const documents = new Map();
  let total = 0;
  for (const file of files) {
    if (!/\.(docx|pdf)$/i.test(file.name)) continue;
    const pdf = /\.pdf$/i.test(file.name);
    signal.throwIfAborted();
    try {
      const parts = cached.get(file)?.parts ?? await (pdf ? readPdf : readWord)(file, signal);
      total += parts.reduce((n, part) => n + part.length + 1, 0);
      check(total <= 2 * maxText, "officeText");
      documents.set(file.name, { parts, unit: pdf ? "page" : "paragraph" });
    } catch (error) {
      const code = ["complex", "largeIndex", "officeText"].includes(error.message) ? error.message : (pdf ? "pdf" : "docx");
      throw Object.assign(new Error(code), { file: file.name });
    }
  }
  return documents;
}
