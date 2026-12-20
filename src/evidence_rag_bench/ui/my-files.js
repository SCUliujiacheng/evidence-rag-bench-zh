// The library is an explicit download. Keep the original bytes in memory so
// edits to files on disk cannot silently change a saved or extended collection.
const fileEncodings = ["UTF-8", "GB18030", "UTF-16LE"];

function checkFiles(files) {
  const mib = 1024 * 1024;
  if (!files.length || files.length > 100
    || files.some((file) => !Number.isSafeInteger(file.size) || file.size < 0 || file.size > 24 * mib)
    || files.reduce((n, file) => n + file.size, 0) > 32 * mib
    || files.reduce((n, file) => n + (/\.(pdf|docx)$/i.test(file.name) ? 0 : file.size), 0) > 8 * mib) {
    throw new Error("size");
  }
  const names = new Set();
  for (const { name } of files) {
    if (typeof name !== "string" || !name || name.length > 255 || /[\\/\x00-\x1f\u202a-\u202e]/u.test(name)) throw new Error("format");
    const key = name.normalize("NFC").toLowerCase();
    if (names.has(key)) throw new Error("duplicate");
    names.add(key);
  }
}

// Large archives keep the manifest separate from the original bytes. Saving
// builds a Blob from immutable files without Base64 or a giant JSON string.
const libraryHeader = "EVLIB02\n";
const maxManifest = 256 * 1024;

async function digest(buffer) {
  const hash = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, "0")).join("");
}

function libraryChecksum(data) {
  return digest(new TextEncoder().encode(JSON.stringify(data)));
}

async function packLibrary(files, encoding, query, literal, metadata) {
  checkFiles(files);
  if (Array.from(query).length > 256 || /[\r\n]/.test(query)) throw new Error("query");
  const binaryFormat = files.reduce((sum, file) => sum + file.size, 0) > 4 * 1024 * 1024;
  const format = binaryFormat ? "evidence-library-v2" : "evidence-library-v1";
  const data = { format, encoding, query, literal, files: [] };
  for (const file of files) {
    if (binaryFormat) {
      const known = metadata?.find((item) => item.name === file.name && item.bytes === file.size);
      const sha256 = known?.sha256 ?? await digest(await file.arrayBuffer());
      data.files.push({ name: file.name, bytes: file.size, sha256 });
      continue;
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i += 16384) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
    }
    data.files.push({ name: file.name, base64: btoa(binary) });
  }
  const json = JSON.stringify({ data, sha256: await libraryChecksum(data) });
  if (!binaryFormat) return json;
  const manifest = new TextEncoder().encode(json);
  if (manifest.length > maxManifest) throw new Error("library");
  const size = new DataView(new ArrayBuffer(4));
  size.setUint32(0, manifest.length, true);
  return new Blob([libraryHeader, size, manifest, ...files], { type: "application/octet-stream" });
}

async function unpackLibrary(blob, signal) {
  try {
    if (blob.size > 32 * 1024 * 1024 + maxManifest + 12) throw new Error();
    const binaryFormat = await blob.slice(0, 8).text() === libraryHeader;
    let offset = 0;
    let json;
    if (binaryFormat) {
      const length = new DataView(await blob.slice(8, 12).arrayBuffer()).getUint32(0, true);
      offset = 12 + length;
      if (!length || length > maxManifest || offset >= blob.size) throw new Error();
      json = await blob.slice(12, offset).text();
    } else {
      if (blob.size > 6 * 1024 * 1024) throw new Error();
      json = await blob.text();
    }
    const { data, sha256 } = JSON.parse(json);
    const format = binaryFormat ? "evidence-library-v2" : "evidence-library-v1";
    if (data?.format !== format || !fileEncodings.includes(data.encoding)
      || typeof data.query !== "string" || data.query.length > 512 || Array.from(data.query).length > 256
      || /[\r\n]/.test(data.query) || typeof data.literal !== "boolean" || !Array.isArray(data.files)
      || !data.files.length || data.files.length > 100 || sha256 !== await libraryChecksum(data)) throw new Error();
    const files = [];
    if (binaryFormat) checkFiles(data.files.map(({ name, bytes }) => ({ name, size: bytes })));
    for (const item of data.files) {
      signal?.throwIfAborted();
      if (typeof item.name !== "string") throw new Error();
      if (binaryFormat) {
        const end = offset + item.bytes;
        if (end > blob.size) throw new Error();
        const bytes = await blob.slice(offset, end).arrayBuffer();
        if (await digest(bytes) !== item.sha256) throw new Error();
        files.push(new File([bytes], item.name));
        offset = end;
      } else {
        if (typeof item.base64 !== "string") throw new Error();
        const binary = atob(item.base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        files.push(new File([bytes], item.name));
      }
    }
    if (binaryFormat && offset !== blob.size) throw new Error();
    checkFiles(files);
    return { files, encoding: data.encoding, query: data.query, literal: data.literal };
  } catch {
    throw new Error("library");
  }
}

// Loaded on desktop only. All indexing and searching happen inside this tab.
function createFileSearch() {
  const strings = isChinese ? {
    entry: "检索我的文件", title: "我的文件", hint: "只在本页内存中检索，切换语料或刷新会清空文件。",
    accepted: "TXT、Markdown、CSV、TSV、JSONL、日志、纯文字 DOCX 或文本 PDF。最多 100 份，共 32 MiB，单份最多 24 MiB，纯文本合计最多 8 MiB。",
    pick: "选择文件", replace: "全部替换", clear: "清空", encoding: "选择或整批替换时的编码",
    literal: "只找完全相同的字串（忽略大小写）", loading: "正在建立本地索引…",
    placeholder: "在文件中查找关键词、短语或编号", ready: "份文件，已建立索引", prompt: "先选择文件，再输入关键词。",
    empty: "未找到匹配的原文。请更换关键词，或取消精确匹配。",
    note: "每行、段或页展示最佳匹配片段。结果仅代表词语命中，请核对上下文。",
    hits: "处匹配", save: "导出本页 JSON", previous: "上一页", next: "下一页",
    where: (line, start, end, unit) => "第 " + line + ({paragraph:" 段",page:" 页",line:" 行"})[unit] + " · 摘录第 " + start + "–" + end + " 字符",
    range: ({start, end, kind}) => ({phrase:"命中 ", identifier:"编号 ", term:"部分词命中 "})[kind] + start + "–" + end,
    context: "展开上下文", hide: "收起上下文", copyCitation: "复制引用", copied: "已复制摘录和出处", manual: "请手动复制下方引用",
    office: "Word 按正文段落、PDF 按页提取可读文字。图片、扫描内容、版式和阅读顺序请核对原文。",
    retained: "保留原来选择的文件，未替换。",
    append: "追加文件", update: "换一份", remove: "移除", removePrompt: "从本页移除文件？磁盘上的原件会保留。\n",
    open: "打开资料库", archive: "保存资料库", privacy: "保存未加密的资料库？文件包含全部原件（含元数据）和当前检索词。请保存在私人位置。",
    ids: "本次要求片段中同时包含完整编号", noIds: "没有同时包含这些完整编号的片段。请核对编号或分别查找。",
    errors: {
      library: "无法打开资料库。请选择本工具保存的完整 .evidence 或 .evidence.json 文件。",
      single: "替换一份文件时，请只选择一份新文件。",
      officeText: "Word 和 PDF 文字量过大。请按文件或页码拆分后检索。",
      setup: "未安装本机文件读取组件，请按 README 准备组件或将文档导出纯文本。",
      docx: "无法读取 DOCX，请用文字处理软件另存为纯文本后再试。",
      complex: "Word 含复杂结构或批注、修订等内容。请先核对全文并另存为纯文本。",
      pdf: "PDF 含无可读文字的页面、超过 150 页或无法解析。请先识别文字，核对后导出纯文本。",
      timeout: "读取超时，请拆分文件或将文档导出纯文本。",
      size: "请选择 1 至 100 份文件，单份最多 24 MiB，合计 32 MiB，纯文本合计最多 8 MiB。",
      largeIndex: "索引过大，请分批检索（最多 5 万个片段、75 万个不同词项、200 万个词项记录）。",
      format: "不支持这种文件，请先导出纯文本。",
      duplicate: "文件重名，请改名后重新选择。",
      unreadable: "文件读取失败，请重新选择。",
      invalid: "文件为空或包含二进制内容，请检查格式。",
      encoding: "无法按所选编码读取文件。可切换编码，或另存为 UTF-8 再试。",
      query: "请输入一行关键词，最多 256 个字符。",
      failed: "本地检索未能完成，请在 localhost 或 127.0.0.1 使用最新浏览器重试。",
    },
  } : {
    entry: "Search my files", title: "My files", hint: "Files stay in this tab and clear on corpus change or reload.",
    accepted: "TXT, Markdown, CSV, TSV, JSONL, logs, plain DOCX or text PDF. Up to 100 files, 24 MiB each and 32 MiB total. Plain text up to 8 MiB combined.",
    pick: "Choose files", replace: "Replace all", clear: "Clear", encoding: "Text encoding for new file sets",
    literal: "Exact substring only (case insensitive)", loading: "Indexing in this tab…",
    placeholder: "Find keywords, phrases or IDs", ready: "files indexed", prompt: "Choose files, then enter your search.",
    empty: "No matching lines. Try other keywords or turn off exact matching.",
    note: "Results show the best excerpt for each matching line, paragraph or page. Check the surrounding text before relying on a match.",
    hits: "matches", save: "Export page as JSON", previous: "Previous", next: "Next",
    where: (line, start, end, unit) => ({paragraph:"Paragraph ",page:"Page ",line:"Line "})[unit] + line + " · characters " + start + "–" + end,
    range: ({start, end, kind}) => ({phrase:"match ", identifier:"ID ", term:"partial match "})[kind] + start + "–" + end,
    context: "Show context", hide: "Hide context", copyCitation: "Copy citation", copied: "Copied excerpt and source", manual: "Copy the selected citation below",
    office: "Word body paragraphs and PDF page text only. Verify images, scans, formatting and reading order in the source.",
    retained: "The previous file set is still active.",
    append: "Add files", update: "Replace", remove: "Remove", removePrompt: "Remove this file from the tab? The original stays on disk.\n",
    open: "Open library", archive: "Save library", privacy: "Save an unencrypted library containing all original files (including metadata) and your current query? Choose a private location.",
    ids: "Each excerpt must contain all of these full IDs", noIds: "No excerpt contains all the full IDs. Check the IDs or search separately.",
    errors: {
      library: "Cannot open library. Choose an intact .evidence or .evidence.json file saved here.",
      single: "Choose one file to replace this document.",
      officeText: "Too much extracted text. Split the Word or PDF files into smaller batches.",
      setup: "Local readers are missing. See the README to install them, or export as plain text.",
      docx: "Cannot read this DOCX. Please export as plain text.",
      complex: "This Word document contains unsupported content such as tables or revisions. Verify and export as plain text.",
      pdf: "PDF contains pages without readable text, exceeds 150 pages or could not be decoded. Check the original and export text or use OCR.",
      timeout: "Reading timed out. Split your files or export as plain text.",
      size: "Choose 1–100 files up to 24 MiB each, 32 MiB total, with up to 8 MiB of plain text.",
      largeIndex: "Split your files into smaller batches (maximum 50,000 passages, 750,000 unique terms and 2 million term entries).",
      format: "Unsupported file type. Save as plain text first.",
      duplicate: "Duplicate filename. Rename one of the files and try again.",
      unreadable: "Could not read the file. Select it again.",
      invalid: "Empty file or binary content. Check the file format.",
      encoding: "Could not decode this file. Change the encoding or save as UTF-8.",
      query: "Enter one line with up to 256 characters.",
      failed: "Search failed. Try a current browser on localhost or 127.0.0.1.",
    },
  };
  const panel = element("section", "", "file-panel");
  const entry = button(strings.entry, () => {
    profile.value = "local";
    showProfile();
    pick.focus();
  }, "open-files");
  document.querySelector(".page-heading").append(entry);
  const option = element("option", strings.title);
  option.value = "local";
  profile.append(option);
  profile.after(panel);
  const input = document.createElement("input");
  input.type = "file";
  input.multiple = true;
  input.accept = ".txt,.md,.markdown,.log,.csv,.tsv,.jsonl,.ndjson,.docx,.pdf";
  input.hidden = true;
  const encodingLabel = element("label", strings.encoding);
  const encoding = document.createElement("select");
  for (const name of fileEncodings) encoding.append(element("option", name));
  encodingLabel.append(encoding);
  const actions = element("div", "", "file-actions");
  const pick = button(strings.pick, () => pickFiles("replace"));
  const append = button(strings.append, () => pickFiles("append"), "add-files");
  const library = document.createElement("input");
  library.type = "file";
  library.accept = ".json,.evidence";
  library.addEventListener("change", () => {
    const files = [...library.files];
    library.value = "";
    if (files.length) loadFiles(files, "open");
  });
  const openLibrary = button(strings.open, () => library.click(), "open-library");
  const saveLibrary = button(strings.archive, saveCollection, "save-library");
  const clear = button(strings.clear, reset);
  actions.append(pick, append, openLibrary, saveLibrary, clear);
  const feedback = element("p", "");
  feedback.setAttribute("role", "status");
  const summary = document.createElement("details");
  const officeNote = element("p", strings.office);
  const literalLabel = element("label", strings.literal, "file-match");
  const literal = document.createElement("input");
  literal.type = "checkbox";
  literalLabel.prepend(literal);
  literal.addEventListener("change", clearResult);
  panel.append(element("p", strings.hint), element("p", strings.accepted), encodingLabel, input, summary, actions, feedback, officeNote, literalLabel);
  const pageTools = element("div", "", "file-actions");
  evidence.before(pageTools);
  const emptyHint = emptyState.lastElementChild;
  const originalHint = emptyHint.textContent;
  const note = document.querySelector(".result-note");
  const originalNote = note.textContent;
  let worker;
  let loading;
  let controller;
  let timer;
  let corpus;
  let originals = [];
  let extracted = new Map();
  let action = "replace";
  let lastResult;

  function button(text, action, className = "") {
    const node = element("button", text, className);
    node.type = "button";
    node.addEventListener("click", action);
    return node;
  }

  function reset() {
    input.multiple = true;
    worker?.terminate();
    clearTimeout(timer);
    controller?.abort();
    loading?.terminate();
    officeNote.hidden = true;
    worker = loading = corpus = null;
    input.value = questionInput.value = "";
    summary.replaceChildren();
    summary.hidden = true;
    summary.open = false;
    feedback.textContent = "";
    pick.textContent = strings.pick;
    originals = [];
    extracted.clear();
    action = "replace";
    manageFiles(false);
    literal.checked = false;
    clearResult();
  }

  function busy(active) {
    if (profile.value === "local") submitButton.disabled = active || !corpus || Boolean(loading);
  }

  function update() {
    const active = profile.value === "local";
    reset();
    entry.hidden = active;
    panel.hidden = !active;
    examples.parentElement.hidden = corpusList.parentElement.hidden = active;
    note.textContent = active ? strings.note : originalNote;
    emptyHint.textContent = active ? strings.prompt : originalHint;
    if (active) questionInput.placeholder = strings.placeholder;
    return active;
  }

  function pickFiles(operation) {
    input.multiple = typeof operation !== "number";
    action = operation;
    input.click();
  }

  function manageFiles(active) {
    pick.disabled = openLibrary.disabled = encoding.disabled = active;
    clear.disabled = !active && !corpus;
    append.hidden = saveLibrary.hidden = !corpus;
    append.disabled = saveLibrary.disabled = active;
    summary.querySelectorAll("button").forEach((item) => { item.disabled = active; });
  }

  function renderFiles() {
    const { files, encoding: codec } = corpus;
    summary.hidden = false;
    const label = files.length + " " + strings.ready + (files.some((item) => !item.unit) ? " · " + codec : "");
    const list = document.createElement("ul");
    files.forEach((item, index) => {
      const row = element("li", "");
      const name = element("span", item.name);
      const actions = element("div", "", "file-actions");
      const replace = button(strings.update, () => pickFiles(index));
      const remove = button(strings.remove, () => {
        if (!window.confirm(strings.removePrompt + item.name)) return;
        if (files.length === 1) reset();
        else loadFiles(originals.filter((_, i) => i !== index), "remove");
      });
      for (const control of [replace, remove]) {
        control.setAttribute("aria-label", control.textContent + " " + item.name);
        actions.append(control);
      }
      row.append(name, actions);
      list.append(row);
    });
    summary.replaceChildren(element("summary", label), list);
  }

  input.addEventListener("change", () => {
    const files = [...input.files];
    input.value = "";
    input.multiple = true;
    if (files.length) loadFiles(files, action);
    action = "replace";
  });

  async function loadFiles(selected, operation) {
    if (loading || profile.value !== "local") return;
    clearResult();
    feedback.textContent = strings.loading;
    feedback.classList.remove("error");
    manageFiles(true);
    submitButton.disabled = true;
    const task = new AbortController();
    controller = task;
    timer = setTimeout(() => failed("timeout"), 45000);
    function failed(code, file) {
      if (controller !== task || task.signal.aborted) return;
      clearTimeout(timer);
      task.abort();
      loading?.terminate();
      loading = null;
      feedback.classList.add("error");
      feedback.textContent = (file ? file + " · " : "") + (strings.errors[code] || strings.errors.failed) + (corpus ? " " + strings.retained : "");
      manageFiles(false);
      busy(false);
    }
    try {
      const candidate = new Worker("/local-worker.js");
      loading = candidate;
      let restored;
      let files = selected;
      let selectedEncoding = encoding.value;
      if (operation === "open") {
        restored = await unpackLibrary(selected[0], task.signal);
        files = restored.files;
        selectedEncoding = restored.encoding;
      } else if (operation !== "replace") {
        selectedEncoding = corpus.encoding;
        if (operation === "append") files = [...originals, ...selected];
        if (typeof operation === "number") {
          if (selected.length !== 1) throw new Error("single");
          files = originals.map((f, i) => i === operation ? selected[0] : f);
        }
      }
      checkFiles(files);
      if (!restored) {
        // Snapshot one file at a time. Reuse only the same immutable File
        // objects, never a name that may now point to an edited document.
        const snapshots = [];
        for (const file of files) {
          task.signal.throwIfAborted();
          try {
            snapshots.push(originals.includes(file) ? file : new File([await file.arrayBuffer()], file.name));
          } catch {
            throw Object.assign(new Error("unreadable"), { file: file.name });
          }
        }
        files = snapshots;
      }
      if (task.signal.aborted) return;
      candidate.onerror = () => {
        if (worker === candidate) {
          reset();
          feedback.classList.add("error");
          feedback.textContent = strings.errors.failed;
        } else if (loading === candidate) failed("failed");
      };
      candidate.onmessage = ({ data }) => {
        if (data.type === "import" && loading === candidate) {
          if (data.error) {
            failed(data.error, data.file);
            return;
          }
          worker?.terminate();
          clearTimeout(timer);
          worker = candidate;
          corpus = data;
          originals = files;
          extracted = new Map(files.filter((file) => documents.has(file.name)).map((file) => [file, documents.get(file.name)]));
          encoding.value = selectedEncoding;
          if (restored) {
            literal.checked = restored.literal;
            questionInput.value = restored.query;
          }
          officeNote.hidden = !data.files.some((item) => item.unit);
          loading = null;
          pick.textContent = strings.replace;
          feedback.textContent = "";
          renderFiles();
          manageFiles(false);
          clearResult();
          questionInput.focus();
          if (questionInput.value.trim()) ask(questionInput.value.trim());
        } else if (worker === candidate && data.id === requestNumber) {
          setBusy(false);
          if (data.error) showError(strings.errors[data.error] || strings.errors.failed);
          else render(data);
        }
      };
      const documents = files.some((file) => /\.(pdf|docx)$/i.test(file.name))
        ? await (await import("/documents.js")).extractDocuments(files, task.signal, extracted)
        : new Map();
      if (!task.signal.aborted) candidate.postMessage({ type: "import", files, encoding: selectedEncoding, documents });
    } catch (error) {
      failed(Object.hasOwn(strings.errors, error.message) ? error.message : "failed", error.file);
    }
  }

  async function saveCollection() {
    if (!corpus || loading || !window.confirm(strings.privacy)) return;
    const active = corpus;
    saveLibrary.disabled = true;
    try {
      const archive = await packLibrary(originals, active.encoding, questionInput.value.trim(), literal.checked, active.files);
      if (active === corpus && !loading) {
        if (typeof archive === "string") saveJson(archive, "my-files.evidence.json");
        else saveBlob(archive, "my-files.evidence");
      }
    } catch (error) {
      if (active === corpus && !loading) {
        feedback.classList.add("error");
        feedback.textContent = error.message === "query" ? strings.errors.query : strings.errors.failed;
      }
    } finally {
      if (active === corpus && !loading) saveLibrary.disabled = false;
    }
  }

  function ask(query, offset = 0) {
    if (!worker || loading) return;
    clearResult();
    setBusy(true);
    responseView.hidden = false;
    emptyState.hidden = true;
    status.textContent = copy.searching;
    submittedQuestion.textContent = copy.query + query;
    submittedQuestion.hidden = false;
    worker.postMessage({ type: offset === 0 ? "search" : "page", offset, id: requestNumber, query, literal: literal.checked });
  }

  function download() {
    if (!lastResult || !corpus) return;
    const { query, mode, total, offset, requiredIds } = lastResult;
    // Adjacent source text is for local review, never part of the exported page.
    const rows = lastResult.rows.map(({ previous, next, ...row }) => row);
    const report = { version: 2, query, mode, total, offset, rows, requiredIds, files: corpus.files, plainTextEncoding: corpus.encoding };
    saveJson(JSON.stringify(report, null, 2), "evidence-lines-" + (offset + 1) + "-" + (offset + rows.length) + ".json");
  }

  function saveJson(json, name) {
    saveBlob(new Blob([json], { type: "application/json" }), name);
  }

  function saveBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.download = name;
    link.href = url;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  function excerpt(row) {
    const node = element("p", row.text, "passage");
    if (row.hit) {
      const chars = Array.from(row.text);
      const start = row.hit.start - row.column;
      const end = row.hit.end - row.column + 1;
      node.replaceChildren(chars.slice(0, start).join(""), element("mark", chars.slice(start, end).join("")), chars.slice(end).join(""));
    }
    return node;
  }

  function locator(row) {
    const { unit, line, column, endColumn, hit } = row;
    const place = strings.where(line, column, endColumn, unit);
    return hit ? place + " · " + strings.range(hit) : place;
  }

  function contextRow(row) {
    const node = element("div", "", "context-row");
    node.append(element("p", locator(row), "evidence-meta"), element("p", row.text, "passage"));
    return node;
  }

  function compact(row) {
    if (!row.hit || row.endColumn - row.column < 260 || lastResult.requiredIds.length > 1) return row;
    let begin = Math.max(row.column, row.hit.start - 100);
    let end = Math.min(row.endColumn, row.hit.end + 100);
    const chars = Array.from(row.text);
    // Avoid starting or ending in the middle of a PDF line where possible.
    const firstBreak = chars.indexOf("\n", begin - row.column);
    const lastBreak = chars.lastIndexOf("\n", end - row.column);
    if (firstBreak >= 0 && firstBreak + row.column < row.hit.start) begin = row.column + firstBreak + 1;
    if (lastBreak >= 0 && lastBreak + row.column > row.hit.end) end = row.column + lastBreak - 1;
    if (begin === row.column && end === row.endColumn) return row;
    const text = chars.slice(begin - row.column, end - row.column + 1).join("");
    return { ...row, column: begin, endColumn: end, text };
  }

  function addSource(content, row) {
    const { file, previous, next } = row;
    const preview = compact(row);
    let shown = preview;
    const above = previous && contextRow(previous);
    const below = next && contextRow(next);
    if (above) {
      above.hidden = true;
      content.append(above);
    }
    const source = element("div", "", "excerpt-source");
    source.append(element("p", locator(shown), "evidence-meta"), excerpt(shown));
    content.append(source);
    if (below) {
      below.hidden = true;
      content.append(below);
    }
    const controls = element("div", "", "citation-tools");
    if (above || below || preview !== row) {
      const toggle = button(strings.context, () => {
        const show = toggle.getAttribute("aria-expanded") !== "true";
        toggle.setAttribute("aria-expanded", String(show));
        toggle.textContent = show ? strings.hide : strings.context;
        for (const node of [above, below]) if (node) node.hidden = !show;
        shown = show ? row : preview;
        source.replaceChildren(element("p", locator(shown), "evidence-meta"), excerpt(shown));
        manual.hidden = true;
        message.textContent = "";
        const mark = source.querySelector("mark");
        if (mark && (mark.getBoundingClientRect().top < 0 || mark.getBoundingClientRect().bottom > window.innerHeight)) {
          mark.scrollIntoView({ block: "center" });
        }
      }, "toggle-context");
      toggle.setAttribute("aria-expanded", "false");
      controls.append(toggle);
    }
    const sha = corpus.files.find((item) => item.name === file).sha256;
    const message = element("span", "");
    message.setAttribute("role", "status");
    const manual = document.createElement("textarea");
    manual.readOnly = true;
    manual.hidden = true;
    manual.setAttribute("aria-label", strings.manual);
    const copy = button(strings.copyCitation, async () => {
      const citation = [file + " · " + locator(shown), shown.text, "SHA-256 " + sha].join("\n");
      try {
        await navigator.clipboard.writeText(citation);
        manual.hidden = true;
        message.textContent = strings.copied;
      } catch {
        if (!content.isConnected) return;
        manual.value = citation;
        manual.hidden = false;
        manual.focus();
        manual.select();
        message.textContent = strings.manual;
      }
    }, "copy-citation");
    controls.append(copy, message);
    content.append(controls, manual);
  }

  function render(data) {
    lastResult = data;
    const { query, offset, rows, total } = data;
    resultMeta.textContent = strings.title + " · " + (data.mode === "bm25" ? "BM25" : strings.literal);
    status.textContent = total ? (offset + 1) + "–" + (offset + rows.length) + " / " + total + " " + strings.hits : strings.empty;
    if (data.requiredIds.length) {
      reason.textContent = strings.ids + " · " + data.requiredIds.join(", ");
      reason.hidden = false;
      if (!total) status.textContent = strings.noIds;
    }
    if (offset) pageTools.append(button(strings.previous, () => ask(query, offset - 10)));
    if (offset + rows.length < total) pageTools.append(button(strings.next, () => ask(query, offset + 10)));
    if (total) pageTools.append(button(strings.save, download));
    rows.forEach((row, index) => {
      const card = element("article", "", "evidence-card");
      const content = element("div", "", "evidence-content");
      content.append(element("h3", row.file));
      addSource(content, row);
      card.append(element("span", String(offset + index + 1), "evidence-number"), content);
      evidence.append(card);
    });
    revealResultOnMobile();
  }

  return {
    update, ask, busy,
    clearPage() {
      lastResult = null;
      pageTools.replaceChildren();
      if (profile.value === "local") resultMeta.textContent = strings.title;
    },
  };
}
