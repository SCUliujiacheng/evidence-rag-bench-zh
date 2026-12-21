// Keep immutable snapshots in memory. Only an explicit save may download them
// or write a recovery point to this browser.
const fileEncodings = ["UTF-8", "GB18030", "UTF-16LE"];

function fileKey(name) {
  return name.normalize("NFC").toLowerCase();
}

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
    const key = fileKey(name);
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

async function snapshot(file) {
  try {
    return new File([await file.arrayBuffer()], file.name);
  } catch {
    throw Object.assign(new Error("unreadable"), { file: file.name });
  }
}

// Match only by filename, never by position or timestamp. Compare the bytes
// that will actually be applied, even if a disk file changes during review.
async function planUpdates(originals, metadata, incoming, signal) {
  checkFiles(incoming);
  const positions = new Map(originals.map((file, i) => [fileKey(file.name), i]));
  const merged = [...originals];
  const changed = [], added = [];
  let identical = 0;
  for (const file of incoming) {
    const index = positions.get(fileKey(file.name));
    if (index === undefined) {
      merged.push(file);
      added.push(file.name);
    } else {
      merged[index] = file;
    }
  }
  checkFiles(merged);
  for (const [i, file] of merged.entries()) {
    if (file === originals[i]) continue;
    signal?.throwIfAborted();
    const copy = await snapshot(file);
    if (originals[i] && metadata[i].sha256 === await digest(await copy.arrayBuffer())) {
      identical++;
      merged[i] = originals[i];
    } else {
      merged[i] = copy;
      if (originals[i]) changed.push({ old: originals[i].name, name: copy.name });
    }
  }
  return { merged, changed, added, identical, retained: originals.length - changed.length - identical };
}

// null follows the whole library (also the default for old archives).
// [] means no files selected. Never broaden a saved or edited selection.
function checkedScope(files, scope) {
  if (!Array.isArray(scope) || scope.length > files.length) throw new Error("library");
  const selected = new Set(scope);
  const names = files.map(file => file.name).filter(name => selected.has(name));
  if (names.length !== scope.length) throw new Error("library");
  return names;
}

function updatedScope(before, files, operation) {
  if (!before || before.scope === null || operation === "replace") return null;
  const selected = new Set(before.scope);
  // Replacement, sync and append keep existing slots. Removal shifts them,
  // so follow the surviving filenames instead. New slots start unselected.
  return files.filter((file, i) => selected.has(operation === "remove" ? file.name : before.files[i]?.name))
    .map(file => file.name);
}

function checkedPosition(position, files, scope, query) {
  if (!position || !query.trim() || !files.some(item => item.name === position.file)
      || (scope !== null && !scope.includes(position.file))
      || typeof position.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(position.sha256)
      || !["line", "paragraph", "page"].includes(position.unit)
      || !Number.isSafeInteger(position.line) || position.line < 1
      || !Number.isSafeInteger(position.column) || position.column < 1) throw new Error("library");
  const { file, sha256, unit, line, column } = position;
  return { file, sha256, unit, line, column };
}

async function packLibrary(files, encoding, query, literal, metadata, scope = null, position = null) {
  checkFiles(files);
  if (Array.from(query).length > 256 || /[\r\n]/.test(query)) throw new Error("query");
  const binaryFormat = files.reduce((sum, file) => sum + file.size, 0) > 4 * 1024 * 1024;
  const format = binaryFormat ? "evidence-library-v2" : "evidence-library-v1";
  const data = { format, encoding, query, literal, files: [] };
  if (scope !== null) data.scope = checkedScope(files, scope);
  if (position !== null) data.position = checkedPosition(position, files, scope, query);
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
    const scope = Object.hasOwn(data, "scope") ? checkedScope(files, data.scope) : null;
    const position = Object.hasOwn(data, "position") ? checkedPosition(data.position, files, scope, data.query) : null;
    return { files, encoding: data.encoding, query: data.query, literal: data.literal, scope, position };
  } catch {
    throw new Error("library");
  }
}

// Two slots in a single transaction: a failed save leaves both versions
// intact. Compare metadata within the same transaction to reject stale tabs.
function recoveryStore(action, expected, record) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("evidence-rag-recovery", 1);
    let cancelled = false;
    request.onblocked = () => {
      cancelled = true;
      reject(new Error("storage"));
    };
    request.onerror = () => reject(new Error("storage"));
    request.onupgradeneeded = () => {
      if (cancelled || action !== "store") {
        request.transaction.abort();
        if (!cancelled && action === "list") resolve([]);
      } else request.result.createObjectStore("copies");
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      try {
        if (cancelled) return;
        const writing = action === "store" || action === "forget";
        const tx = db.transaction("copies", writing ? "readwrite" : "readonly");
        const copies = tx.objectStore("copies");
        const head = copies.get("head");
        let result, reason = "storage";
        tx.onabort = () => reject(new Error(reason));
        tx.oncomplete = () => resolve(result);
        head.onsuccess = () => {
          const versions = head.result ?? [];
          if (!Array.isArray(versions) || versions.length > 2 ||
              versions.some(v => !v || !["one", "two"].includes(v.slot) ||
                typeof v.id !== "string" || v.id.length !== 36 ||
                !Number.isSafeInteger(v.count) || v.count < 1 || v.count > 100 ||
                !Number.isSafeInteger(v.time)) ||
              (versions.length === 2 && versions[0].slot === versions[1].slot)) {
            tx.abort();
            return;
          }
          if (action === "list") {
            result = versions;
            return;
          }
          if (expected !== versions[0]?.id) {
            reason = "stale";
            tx.abort();
            return;
          }
          if (action === "forget") {
            copies.clear();
            result = [];
          } else if (action === "store") {
            const slot = versions[0]?.slot === "one" ? "two" : "one";
            const { archive, ...info } = record;
            result = [{ ...info, slot }, ...versions.slice(0, 1)];
            copies.put(archive, slot);
            copies.put(result, "head");
          } else {
            const read = copies.get(versions[action].slot);
            read.onsuccess = () => { result = read.result; };
          }
        };
      } catch {
        reject(new Error("storage"));
      } finally {
        // Existing transactions finish normally after close().
        db.close();
      }
    };
  });
}

// Loaded on desktop only. All indexing and searching happen inside this tab.
function createFileSearch() {
  const strings = isChinese ? {
    entry: "检索我的文件", title: "我的文件", hint: "默认只在本页检索。刷新前请保存资料库或创建恢复点。",
    accepted: "TXT、Markdown、CSV、TSV、JSONL、日志、纯文字 DOCX 或文本 PDF。最多 100 份，共 32 MiB，单份最多 24 MiB，纯文本合计最多 8 MiB。",
    pick: "选择文件", replace: "全部替换", clear: "清空", encoding: "选择或整批替换时的编码",
    literal: "只找完全相同的字串（忽略大小写）", loading: "正在建立本地索引…",
    placeholder: "在文件中查找关键词、短语或编号", ready: "份文件，已建立索引", prompt: "先选择文件，再输入关键词。",
    empty: "未找到匹配的原文。请更换关键词，或取消精确匹配。",
    note: "每行、段或页展示最佳匹配片段。结果仅代表词语命中，请核对上下文。",
    hits: "处匹配", save: "导出本页 JSON", previousPage: "上一页", next: "下一页",
    page: "结果页码", jump: "跳转", pageError: n => "请输入 1 到 " + n + " 之间的整数页码。",
    resumed: n => "回到上次查看的位置（当前第 " + n + " 条）", marker: "上次查看",
    lost: "原文件或命中位置已变，已从头检索。",
    scope: "检索范围", whole: "全库", allFiles: n => "全部 " + n + " 份", selected: (n, total) => "已选 " + n + " / " + total + " 份",
    filter: "按文件名筛选", only: "只查这份", useVisible: n => "只查筛出的 " + n + " 份", all: "恢复全库",
    scopeHelp: "勾选后自动重查，数字是各文件的命中数。输入文件名只筛选列表。", noNames: "文件名没有匹配项。",
    chooseScope: "当前未选文件。请勾选文件或恢复全库后检索。",
    where: (line, start, end, unit) => "第 " + line + ({paragraph:" 段",page:" 页",line:" 行"})[unit] + " · 摘录第 " + start + "–" + end + " 字符",
    range: ({start, end, kind}) => ({phrase:"命中 ", identifier:"编号 ", term:"部分词命中 "})[kind] + start + "–" + end,
    context: "展开上下文", hide: "收起上下文", copyCitation: "复制引用", copied: "已复制摘录和出处", manual: "请手动复制下方引用",
    office: "Word 按正文段落、PDF 按页提取可读文字。图片、扫描内容、版式和阅读顺序请核对原文。",
    retained: "保留原来选择的文件，未替换。",
    append: "追加文件", update: "换一份", remove: "移除", removePrompt: "从本页移除文件？磁盘上的原件会保留。\n",
    undo: "撤销上次更改", sync: "批量更新", comparing: "正在核对文件内容…", stop: "停止导入",
    plan: (n, m, same, kept) => "替换 " + n + " 份，新增 " + m + " 份。内容相同 " + same + " 份，未选中的 " + kept + " 份保留。",
    replaceOne: "替换", addOne: "新增", apply: "确认更新", cancel: "取消", unchanged: "内容相同，无需更新。",
    shelf: "本浏览器恢复点", pin: "保存恢复点", forget: "删除恢复点",
    current: "打开最新", previous: "打开上一版", none: "暂无恢复点。", storing: "正在保存恢复点…",
    localNote: "手动保留最近两版。仅限同一浏览器和地址，清除网站数据可能丢失。长期保存请下载资料库。",
    consent: "将全部原件（含未选文件）、元数据、检索词、范围、模式和阅读位置以未加密形式保存在当前浏览器？共用电脑或同地址的其他程序可能读到。只保留最近两版。\n",
    forgetConfirm: "删除此地址在本浏览器中的所有恢复点？本页文件和已下载的资料库会保留。",
    snapshot: (date, n) => date + " · " + n + " 份",
    saved: "已保存本次快照。后续修改需重新保存。", forgotten: "本浏览器的恢复点已删除。",
    open: "打开资料库", archive: "保存资料库", privacy: "保存未加密的资料库？文件包含全部原件（含未选文件）、元数据、当前检索词、范围、模式和阅读位置。请保存在私人位置。",
    ids: "本次要求片段中同时包含完整编号", noIds: "没有同时包含这些完整编号的片段。请核对编号或分别查找。",
    errors: {
      storage: "无法使用浏览器存储。请检查可用空间和网站权限，或直接下载资料库。",
      cancelled: "已停止导入。",
      stale: "其他标签页已修改恢复点，本次操作已取消。请核对最新版本后再试。",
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
    entry: "Search my files", title: "My files", hint: "Files stay in this tab by default. Save a library or checkpoint before reloading.",
    accepted: "TXT, Markdown, CSV, TSV, JSONL, logs, plain DOCX or text PDF. Up to 100 files, 24 MiB each and 32 MiB total. Plain text up to 8 MiB combined.",
    pick: "Choose files", replace: "Replace all", clear: "Clear", encoding: "Text encoding for new file sets",
    literal: "Exact substring only (case insensitive)", loading: "Indexing in this tab…",
    placeholder: "Find keywords, phrases or IDs", ready: "files indexed", prompt: "Choose files, then enter your search.",
    empty: "No matching lines. Try other keywords or turn off exact matching.",
    note: "Results show the best excerpt for each matching line, paragraph or page. Check the surrounding text before relying on a match.",
    hits: "matches", save: "Export page as JSON", previousPage: "Previous", next: "Next",
    page: "Result page", jump: "Go", pageError: n => "Enter a whole page number from 1 to " + n + ".",
    resumed: n => "Return to last viewed result (" + n + ")", marker: "Last viewed",
    lost: "The original file or match changed. Search restarted from the beginning.",
    scope: "Search scope", whole: "All files", allFiles: n => "All files (" + n + ")", selected: (n, total) => n + " of " + total + " selected",
    filter: "Filter by filename", only: "Only this file", useVisible: n => "Use filtered (" + n + ")", all: "Search all files",
    scopeHelp: "Check files to rerun the query and see matches per file. Typing a name only filters the list.", noNames: "No filenames match.",
    chooseScope: "No files selected. Choose files or search the whole library.",
    where: (line, start, end, unit) => ({paragraph:"Paragraph ",page:"Page ",line:"Line "})[unit] + line + " · characters " + start + "–" + end,
    range: ({start, end, kind}) => ({phrase:"match ", identifier:"ID ", term:"partial match "})[kind] + start + "–" + end,
    context: "Show context", hide: "Hide context", copyCitation: "Copy citation", copied: "Copied excerpt and source", manual: "Copy the selected citation below",
    office: "Word body paragraphs and PDF page text only. Verify images, scans, formatting and reading order in the source.",
    retained: "The previous file set is still active.",
    append: "Add files", update: "Replace", remove: "Remove", removePrompt: "Remove this file from the tab? The original stays on disk.\n",
    undo: "Undo last change", sync: "Batch update", comparing: "Comparing files…", stop: "Stop import",
    plan: (n, m, same, kept) => "Replace " + n + " · Add " + m + " · Identical " + same + " · Unselected files kept " + kept,
    replaceOne: "Replace", addOne: "Add", apply: "Apply update", cancel: "Cancel", unchanged: "Identical content. No updates needed.",
    shelf: "Browser checkpoints", pin: "Save checkpoint", forget: "Delete checkpoints",
    current: "Open latest", previous: "Open previous", none: "No saved copies.", storing: "Saving checkpoint…",
    localNote: "Manually save up to two versions for this browser and address. Clearing site data may remove both. Download a library for long-term use.",
    consent: "Keep all originals (even unselected files), metadata, query, scope, mode and reading position unencrypted in this browser? Other people on this computer or apps at the same address could read them. Only the last two versions are kept.\n",
    forgetConfirm: "Delete all checkpoints for this address in this browser? The open files and downloads will remain.",
    snapshot: (date, n) => date + " · " + n + " files",
    saved: "Checkpoint saved. Save again after editing.", forgotten: "Browser checkpoints deleted.",
    open: "Open library", archive: "Save library", privacy: "Save an unencrypted library containing all originals (even unselected files), metadata, query, scope, mode and reading position? Choose a private location.",
    ids: "Each excerpt must contain all of these full IDs", noIds: "No excerpt contains all the full IDs. Check the IDs or search separately.",
    errors: {
      storage: "Browser storage unavailable. Check free space and site permissions, or download a library.",
      cancelled: "Import stopped.",
      stale: "Another tab changed the checkpoints. This action was cancelled. Check the latest version and try again.",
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
  const sync = button(strings.sync, () => pickFiles("sync"), "sync-files");
  const undo = button(strings.undo, () => loadFiles(previous.files, "undo"), "undo-files");
  const comparison = element("section", "", "file-comparison");
  const shelf = element("details", "", "file-recovery");
  const shelfList = element("div", "");
  const shelfStatus = element("p", "");
  shelfStatus.setAttribute("role", "status");
  const pin = button(strings.pin, () => useRecovery("store"), "pin-files");
  const forget = button(strings.forget, () => useRecovery("forget"), "forget-files");
  const shelfActions = element("div", "", "file-actions");
  shelfActions.append(pin, forget);
  shelf.append(element("summary", strings.shelf), element("p", strings.localNote), shelfList, shelfActions, shelfStatus);
  shelf.addEventListener("toggle", () => {
    if (shelf.open && !shelfBusy) useRecovery("list");
  });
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
  const clear = button(strings.clear, () => reset(), "clear-files");
  const stop = button(strings.stop, () => cancelImport?.(), "stop-files");
  actions.append(pick, append, sync, openLibrary, saveLibrary, undo, stop, clear);
  const feedback = element("p", "");
  feedback.setAttribute("role", "status");
  const summary = document.createElement("details");
  const range = element("div", "", "file-scope");
  const scopePanel = element("details", "");
  const scopeTitle = element("summary", "");
  const scopeControls = element("fieldset", "");
  scopeControls.setAttribute("aria-label", strings.scope);
  const nameFilter = document.createElement("input");
  nameFilter.type = "search";
  nameFilter.autocomplete = "off";
  nameFilter.placeholder = strings.filter;
  nameFilter.setAttribute("aria-label", strings.filter);
  nameFilter.addEventListener("input", filterNames);
  nameFilter.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing) event.preventDefault();
  });
  const scopeList = element("div", "", "scope-list");
  const scopeActions = element("div", "", "file-actions");
  const useFiltered = button("", () => selectScope(visibleFiles()), "scope-filtered");
  const searchAll = button(strings.all, () => selectScope(null), "scope-all");
  const noNames = element("p", strings.noNames);
  const scopeWarning = element("p", strings.chooseScope, "scope-warning");
  scopeWarning.setAttribute("role", "status");
  scopeActions.append(useFiltered, searchAll);
  scopeControls.append(element("p", strings.scopeHelp), nameFilter, scopeActions, noNames, scopeList);
  scopePanel.append(scopeTitle, scopeControls);
  range.append(scopePanel, scopeWarning);
  const officeNote = element("p", strings.office);
  const literalLabel = element("label", strings.literal, "file-match");
  const literal = document.createElement("input");
  literal.type = "checkbox";
  literalLabel.prepend(literal);
  literal.addEventListener("change", clearResult);
  panel.append(element("p", strings.hint), element("p", strings.accepted), encodingLabel, input, summary, range, shelf, comparison, actions, feedback, officeNote, literalLabel);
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
  let scope = null;
  let scrollToResults = true;
  let extracted = new Map();
  let action = "replace";
  let lastResult;
  let previous;
  let pending;
  let cancelImport;
  let session = 0;
  let versions = [];
  let shelfBusy = false;
  let shelfReady = false;

  function button(text, action, className = "") {
    const node = element("button", text, className);
    node.type = "button";
    node.addEventListener("click", action);
    return node;
  }

  function readingPosition() {
    if (!lastResult || questionInput.value.trim() !== lastResult.query) return null;
    const { offset, resumeAt, rows } = lastResult;
    // Follow the same row across repeated updates, even after it moves
    // into the middle of another page. A fresh first page needs no marker.
    const resumed = resumeAt !== null && resumeAt >= offset;
    if (!offset && !resumed) return null;
    const { file, unit, line, column } = rows[resumed ? resumeAt - offset : 0];
    const { sha256 } = corpus.files.find(item => item.name === file);
    return { file, sha256, unit, line, column };
  }

  function capture() {
    if (!corpus) return;
    return { files: originals, encoding: corpus.encoding, query: questionInput.value, literal: literal.checked, scope,
      position: readingPosition() };
  }

  function reset(restore) {
    session++;
    cancelImport = null;
    previous = restore;
    pending?.abort();
    pending = null;
    comparison.replaceChildren();
    shelf.open = false;
    shelfStatus.textContent = "";
    shelfList.replaceChildren();
    shelfReady = false;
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
    scope = null;
    range.hidden = true;
    scopePanel.open = false;
    scopeTitle.textContent = nameFilter.value = "";
    scopeList.replaceChildren();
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
    if (profile.value === "local") submitButton.disabled = active || !corpus || Boolean(loading) || scope?.length === 0;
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
    active = active || Boolean(pending) || Boolean(loading) || shelfBusy;
    pick.disabled = openLibrary.disabled = encoding.disabled = active;
    clear.disabled = active || (!corpus && !previous);
    stop.hidden = !cancelImport;
    append.hidden = saveLibrary.hidden = sync.hidden = pin.hidden = !corpus;
    append.disabled = saveLibrary.disabled = sync.disabled = undo.disabled = active;
    undo.hidden = !previous;
    forget.hidden = !shelfReady || !versions.length;
    shelf.querySelectorAll("button").forEach((item) => { item.disabled = active || !shelfReady; });
    summary.querySelectorAll("button").forEach((item) => { item.disabled = active; });
    scopeControls.disabled = active;
    result.querySelectorAll(".scope-shortcut").forEach(item => { item.disabled = active; });
  }

  function visibleFiles() {
    const filter = fileKey(nameFilter.value.trim());
    return corpus.files.map(item => item.name).filter(name => fileKey(name).includes(filter));
  }

  function filterNames() {
    const shown = new Set(visibleFiles());
    for (const row of scopeList.children) row.hidden = !shown.has(row.dataset.file);
    noNames.hidden = shown.size > 0;
    useFiltered.textContent = strings.useVisible(shown.size);
    useFiltered.hidden = !nameFilter.value.trim();
    useFiltered.disabled = !shown.size;
  }

  function scopeLabel() {
    return scope === null ? strings.allFiles(corpus.files.length) : strings.selected(scope.length, corpus.files.length);
  }

  function refreshScope() {
    scopeTitle.textContent = strings.scope + " · " + (scope === null ? strings.whole : scopeLabel());
    range.classList.toggle("limited", scope !== null);
    scopeWarning.hidden = scope?.length !== 0;
    searchAll.disabled = scope === null;
    for (const box of scopeList.querySelectorAll("input")) box.checked = scope === null || scope.includes(box.value);
  }

  function selectScope(next, reveal = false) {
    if (!corpus || scopeControls.disabled) return;
    scope = next;
    if (scope === null || !scope.length || reveal) {
      nameFilter.value = "";
      filterNames();
    }
    refreshScope();
    const query = questionInput.value.trim();
    if (query && scope?.length !== 0) ask(query, null, reveal);
    else clearResult();
  }

  function renderScope() {
    range.hidden = false;
    nameFilter.value = "";
    scopeList.replaceChildren();
    for (const { name } of corpus.files) {
      const row = element("div", "", "scope-file");
      row.dataset.file = name;
      const label = element("label", "");
      const box = document.createElement("input");
      box.type = "checkbox";
      box.value = name;
      box.addEventListener("change", () => {
        selectScope(Array.from(scopeList.querySelectorAll("input:checked"), item => item.value));
      });
      label.append(box, element("span", name));
      const only = button(strings.only, () => selectScope([name]), "scope-only");
      only.setAttribute("aria-label", strings.only + " · " + name);
      const hits = element("span", "", "scope-hits");
      hits.hidden = true;
      row.append(label, hits, only);
      scopeList.append(row);
    }
    if (scope?.length === 0) scopePanel.open = true;
    filterNames();
    refreshScope();
  }

  function showFileHits(counts) {
    for (const row of scopeList.children) {
      const badge = row.querySelector(".scope-hits");
      const count = counts?.get(row.dataset.file);
      badge.hidden = count === undefined;
      badge.textContent = badge.hidden ? "" : String(count);
      badge.title = badge.hidden ? "" : count + " " + strings.hits;
    }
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
        if (files.length === 1) reset(capture());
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
    if (files.length && action === "sync") reviewUpdates(files);
    else if (files.length) loadFiles(files, action);
    action = "replace";
  });

  async function reviewUpdates(selected) {
    if (!corpus || pending || loading || shelfBusy) return;
    const task = new AbortController();
    pending = task;
    cancelImport = () => {
      task.abort();
      finish();
      feedback.textContent = strings.errors.cancelled;
    };
    manageFiles(true);
    feedback.classList.remove("error");
    feedback.textContent = strings.comparing;
    function finish() {
      cancelImport = null;
      pending = null;
      comparison.replaceChildren();
      manageFiles(false);
    }
    try {
      const plan = await planUpdates(originals, corpus.files, selected, task.signal);
      if (task.signal.aborted) return;
      cancelImport = null;
      stop.hidden = true;
      if (!plan.changed.length && !plan.added.length) {
        feedback.textContent = strings.unchanged;
        finish();
        return;
      }
      feedback.textContent = "";
      const label = strings.plan(plan.changed.length, plan.added.length, plan.identical, plan.retained);
      const list = element("ul", "");
      for (const { name, old } of plan.changed) {
        list.append(element("li", strings.replaceOne + " · " + (old === name ? name : old + " → " + name)));
      }
      for (const name of plan.added) list.append(element("li", strings.addOne + " · " + name));
      const buttons = element("div", "", "file-actions");
      const apply = button(strings.apply, () => {
        finish();
        loadFiles(plan.merged, "sync");
      }, "apply-updates");
      buttons.append(apply, button(strings.cancel, finish, "cancel-updates"));
      comparison.replaceChildren(element("p", label), list, buttons);
      apply.focus();
    } catch (error) {
      if (task.signal.aborted) return;
      finish();
      feedback.classList.add("error");
      feedback.textContent = (error.file ? error.file + " · " : "") + (strings.errors[error.message] || strings.errors.failed);
    }
  }

  function renderRecovery() {
    shelfList.replaceChildren();
    if (!versions.length) shelfList.append(element("p", strings.none));
    versions.forEach(({ time, count }, i) => {
      const row = element("div", "", "file-actions");
      const date = new Date(time).toLocaleString(isChinese ? "zh-CN" : "en");
      row.append(button(i ? strings.previous : strings.current, () => useRecovery(i), i ? "restore-previous" : "restore-latest"),
        element("span", strings.snapshot(date, count)));
      shelfList.append(row);
    });
  }

  async function useRecovery(operation) {
    if (shelfBusy || (operation !== "list" && (!shelfReady || pending || loading))) return;
    if (operation === "store" && (!corpus || !window.confirm(strings.consent + location.origin))) return;
    if (operation === "forget" && !window.confirm(strings.forgetConfirm)) return;
    const expected = versions[0]?.id;
    const active = corpus;
    const owner = session;
    let restore;
    shelfBusy = true;
    shelfStatus.classList.remove("error");
    shelfStatus.textContent = operation === "store" ? strings.storing : "";
    manageFiles(true);
    try {
      if (operation === "store") {
        const copy = capture();
        const packed = await packLibrary(copy.files, copy.encoding, copy.query.trim(), copy.literal, active.files, copy.scope, copy.position);
        if (owner !== session || active !== corpus) return;
        versions = await recoveryStore("store", expected, {
          id: crypto.randomUUID(), time: Date.now(), count: active.files.length,
          archive: typeof packed === "string" ? new Blob([packed]) : packed,
        });
        shelfStatus.textContent = strings.saved;
      } else if (typeof operation === "number") {
        restore = await recoveryStore(operation, expected);
        if (!(restore instanceof Blob)) throw new Error("library");
      } else {
        versions = await recoveryStore(operation, expected);
        if (operation === "forget") shelfStatus.textContent = strings.forgotten;
      }
      shelfReady = true;
      renderRecovery();
    } catch (error) {
      shelfStatus.classList.add("error");
      shelfStatus.textContent = strings.errors[error.message] || strings.errors.storage;
      if (error.message === "stale" || operation === "list") {
        shelfReady = false;
        shelfList.replaceChildren();
        if (error.message === "stale") {
          try {
            versions = await recoveryStore("list");
            renderRecovery();
            shelfReady = true;
          } catch { shelfStatus.textContent = strings.errors.storage; }
        }
      }
    } finally {
      shelfBusy = false;
      manageFiles(false);
    }
    if (restore && owner === session && active === corpus) loadFiles([restore], "open");
  }

  async function loadFiles(selected, operation) {
    if (loading || profile.value !== "local") return;
    const before = capture();
    const resultBefore = lastResult;
    clearResult();
    feedback.textContent = strings.loading;
    feedback.classList.remove("error");
    cancelImport = () => failed("cancelled");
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
      cancelImport = null;
      feedback.classList.toggle("error", code !== "cancelled");
      feedback.textContent = (file ? file + " · " : "") + (strings.errors[code] || strings.errors.failed) + (corpus ? " " + strings.retained : "");
      manageFiles(false);
      busy(false);
      if (resultBefore && !lastResult && questionInput.value.trim() === resultBefore.query &&
          literal.checked === before.literal) ask(resultBefore.query, null, true, before.position);
    }
    try {
      const candidate = new Worker("/local-worker.js");
      loading = candidate;
      let restored;
      let files = selected;
      let selectedEncoding = encoding.value;
      if (operation === "undo") {
        restored = previous;
        selectedEncoding = restored.encoding;
      } else if (operation === "open") {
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
      if (!restored && operation !== "sync") {
        // Snapshot one file at a time. Reuse only the same immutable File
        // objects, never a name that may now point to an edited document.
        const snapshots = [];
        for (const file of files) {
          task.signal.throwIfAborted();
          snapshots.push(originals.includes(file) ? file : await snapshot(file));
        }
        files = snapshots;
      }
      if (task.signal.aborted) return;
      candidate.onerror = () => {
        if (worker === candidate) {
          reset(capture());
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
          previous = operation === "undo" ? null : before;
          corpus = data;
          originals = files;
          scope = restored ? restored.scope : updatedScope(before, files, operation);
          extracted = new Map(files.filter((file) => documents.has(file.name)).map((file) => [file, documents.get(file.name)]));
          encoding.value = selectedEncoding;
          if (restored) {
            literal.checked = restored.literal;
            questionInput.value = restored.query;
          }
          officeNote.hidden = !data.files.some((item) => item.unit);
          loading = null;
          cancelImport = null;
          pick.textContent = strings.replace;
          feedback.textContent = "";
          renderFiles();
          renderScope();
          manageFiles(false);
          clearResult();
          if (scope?.length === 0) {
            scopeTitle.focus();
            return;
          }
          questionInput.focus();
          const query = questionInput.value.trim();
          const resume = restored || (operation !== "replace" && before);
          const sameQuery = resume && query === resume.query.trim() && literal.checked === resume.literal;
          if (query) ask(query, null, true, sameQuery ? resume.position : null);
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
      const archive = await packLibrary(originals, active.encoding, questionInput.value.trim(), literal.checked, active.files, scope, readingPosition());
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

  function ask(query, offset = null, reveal = true, position = null) {
    if (!worker || loading || scope?.length === 0) return;
    clearResult();
    scrollToResults = reveal;
    setBusy(true);
    responseView.hidden = false;
    emptyState.hidden = true;
    status.textContent = copy.searching;
    submittedQuestion.textContent = copy.query + query;
    submittedQuestion.hidden = false;
    worker.postMessage({ type: offset === null ? "search" : "page", offset, position,
      id: requestNumber, query, literal: literal.checked, scope });
  }

  function download() {
    if (!lastResult || !corpus) return;
    const { query, mode, total, offset, requiredIds } = lastResult;
    // Adjacent source text is for local review, never part of the exported page.
    const rows = lastResult.rows.map(({ previous, next, ...row }) => row);
    const selected = lastResult.scope;
    const files = selected === null ? corpus.files : corpus.files.filter(file => selected.includes(file.name));
    const report = { version: 2, query, mode, total, offset, rows, requiredIds, files, fileHits: Object.fromEntries(lastResult.fileHits),
      scope: selected === null ? "all" : "selection", plainTextEncoding: corpus.encoding };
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
    if (corpus.files.length > 1 && scope?.length !== 1) {
      const only = button(strings.only, () => selectScope([file], true), "scope-shortcut");
      only.disabled = scopeControls.disabled;
      only.setAttribute("aria-label", strings.only + " · " + file);
      controls.append(only);
    }
    content.append(controls, manual);
  }

  function pageJump({ offset, total, query }) {
    const count = Math.ceil(total / 10);
    const form = element("form", "", "page-jump");
    const page = document.createElement("input");
    page.inputMode = "numeric";
    page.autocomplete = "off";
    page.value = String(1 + offset / 10);
    page.setAttribute("aria-label", strings.page);
    page.addEventListener("focus", () => page.select());
    page.addEventListener("input", () => page.setCustomValidity(""));
    const go = element("button", strings.jump);
    go.type = "submit";
    form.append(page, element("span", "/ " + count), go);
    form.addEventListener("submit", event => {
      event.preventDefault();
      const n = Number(page.value);
      if (!/^\d+$/.test(page.value) || n < 1 || n > count) {
        page.setCustomValidity(strings.pageError(count));
        page.reportValidity();
      } else if ((n - 1) * 10 !== offset) {
        ask(query, (n - 1) * 10);
      }
    });
    return form;
  }

  function render(data) {
    lastResult = data;
    showFileHits(data.fileHits);
    const { query, offset, rows, total, resumeAt } = data;
    const label = scope?.length === 1 ? scope[0] : scopeLabel();
    resultMeta.textContent = strings.title + " · " + label + " · " + (data.mode === "bm25" ? "BM25" : strings.literal);
    status.textContent = total ? (offset + 1) + "–" + (offset + rows.length) + " / " + total + " " + strings.hits : strings.empty;
    if (data.requiredIds.length) {
      reason.textContent = strings.ids + " · " + data.requiredIds.join(", ");
      reason.hidden = false;
      if (!total) status.textContent = strings.noIds;
    }
    if (resumeAt === -1) status.append(element("span", strings.lost, "resume-note"));
    if (scope !== null) {
      const all = button(strings.all, () => selectScope(null, true), "scope-shortcut");
      all.disabled = scopeControls.disabled;
      pageTools.append(all);
    }
    if (offset) pageTools.append(button(strings.previousPage, () => ask(query, offset - 10), "previous-files"));
    if (offset + rows.length < total) pageTools.append(button(strings.next, () => ask(query, offset + 10), "next-files"));
    if (total > 10) pageTools.append(pageJump(data));
    if (total) pageTools.append(button(strings.save, download, "save-page"));
    rows.forEach((row, index) => {
      const card = element("article", "", "evidence-card");
      if (offset >= 90) card.classList.add("large-number");
      const content = element("div", "", "evidence-content");
      if (resumeAt === offset + index) {
        card.classList.add("resumed");
        card.tabIndex = -1;
        content.append(element("span", strings.marker, "resume-marker"));
        status.append(button(strings.resumed(resumeAt + 1), () => {
          card.focus({ preventScroll: true });
          card.scrollIntoView({ block: "start" });
        }, "resume-note"));
      }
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
      showFileHits();
      lastResult = null;
      pageTools.replaceChildren();
      if (profile.value === "local") resultMeta.textContent = strings.title;
    },
  };
}
