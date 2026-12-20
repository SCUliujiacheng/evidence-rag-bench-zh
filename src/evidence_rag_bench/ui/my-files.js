// Loaded on desktop only. All indexing and searching happen inside this tab.
function createFileSearch() {
  const strings = isChinese ? {
    entry: "检索我的文件", title: "我的文件", hint: "只在本页内存中检索，切换语料或刷新会清空文件。",
    accepted: "TXT、Markdown、CSV、TSV、JSONL、日志、纯文字 DOCX 或文本 PDF。最多 100 份，共 4 MiB。",
    pick: "选择文件", replace: "替换文件", clear: "清空", encoding: "纯文本文件编码",
    literal: "只找完全相同的字串（忽略大小写）", loading: "正在建立本地索引…",
    placeholder: "在文件中查找关键词、短语或编号", ready: "份文件，已建立索引", prompt: "先选择文件，再输入关键词。",
    empty: "未找到匹配的原文。请更换关键词，或取消精确匹配。",
    note: "每行、段或页展示最佳匹配片段。结果仅代表词语命中，请核对上下文。",
    hits: "处匹配", save: "导出本页 JSON", previous: "上一页", next: "下一页",
    where: (line, column, unit) => "第 " + line + ({paragraph:" 段",page:" 页",line:" 行"})[unit] + " · 从第 " + column + " 个字符展示",
    office: "Word 按正文段落、PDF 按页提取可读文字。图片、扫描内容、版式和阅读顺序请核对原文。",
    retained: "保留原来选择的文件，未替换。",
    errors: {
      setup: "未安装本机文件读取组件，请按 README 准备组件或将文档导出纯文本。",
      docx: "无法读取 DOCX，请用文字处理软件另存为纯文本后再试。",
      complex: "Word 含复杂结构或批注、修订等内容。请先核对全文并另存为纯文本。",
      pdf: "PDF 含无可读文字的页面、超过 150 页或无法解析。请先识别文字，核对后导出纯文本。",
      timeout: "读取超时，请拆分文件或将文档导出纯文本。",
      size: "请选择 1 至 100 份文件，总大小不超过 4 MiB。",
      largeIndex: "索引过大，请分批检索（最多 5 万个片段、75 万个词项记录）。",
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
    accepted: "TXT, Markdown, CSV, TSV, JSONL, logs, plain DOCX or text PDF. Up to 100 files and 4 MiB total.",
    pick: "Choose files", replace: "Replace files", clear: "Clear", encoding: "Plain text encoding",
    literal: "Exact substring only (case insensitive)", loading: "Indexing in this tab…",
    placeholder: "Find keywords, phrases or IDs", ready: "files indexed", prompt: "Choose files, then enter your search.",
    empty: "No matching lines. Try other keywords or turn off exact matching.",
    note: "Results show the best excerpt for each matching line, paragraph or page. Check the surrounding text before relying on a match.",
    hits: "matches", save: "Export page as JSON", previous: "Previous", next: "Next",
    where: (line, column, unit) => ({paragraph:"Paragraph ",page:"Page ",line:"Line "})[unit] + line + " · excerpt starts at character " + column,
    office: "Word body paragraphs and PDF page text only. Verify images, scans, formatting and reading order in the source.",
    retained: "The previous file set is still active.",
    errors: {
      setup: "Local readers are missing. See the README to install them, or export as plain text.",
      docx: "Cannot read this DOCX. Please export as plain text.",
      complex: "This Word document contains unsupported content such as tables or revisions. Verify and export as plain text.",
      pdf: "PDF contains pages without readable text, exceeds 150 pages or could not be decoded. Check the original and export text or use OCR.",
      timeout: "Reading timed out. Split your files or export as plain text.",
      size: "Choose 1 to 100 files, up to 4 MiB in total.",
      largeIndex: "Split your files into smaller batches (50,000 passages and 750,000 term entries maximum).",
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
  for (const name of ["UTF-8", "GB18030", "UTF-16LE"]) encoding.append(element("option", name));
  encodingLabel.append(encoding);
  const actions = element("div", "", "file-actions");
  const pick = button(strings.pick, () => input.click());
  const clear = button(strings.clear, reset);
  actions.append(pick, clear);
  const feedback = element("p", "");
  feedback.setAttribute("role", "status");
  const summary = document.createElement("details");
  const officeNote = element("p", strings.office);
  const literalLabel = element("label", strings.literal, "file-match");
  const literal = document.createElement("input");
  literal.type = "checkbox";
  literalLabel.prepend(literal);
  literal.addEventListener("change", clearResult);
  panel.append(element("p", strings.hint), element("p", strings.accepted), encodingLabel, input, actions, feedback, summary, officeNote, literalLabel);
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
  let lastResult;

  function button(text, action, className = "") {
    const node = element("button", text, className);
    node.type = "button";
    node.addEventListener("click", action);
    return node;
  }

  function reset() {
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
    pick.disabled = false;
    clear.disabled = true;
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

  input.addEventListener("change", async () => {
    if (!input.files.length) return;
    const files = [...input.files];
    input.value = "";
    clearResult();
    feedback.textContent = strings.loading;
    feedback.classList.remove("error");
    pick.disabled = true;
    clear.disabled = false;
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
      pick.disabled = false;
      busy(false);
    }
    try {
      const candidate = new Worker("/local-worker.js");
      loading = candidate;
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
          officeNote.hidden = !data.files.some((item) => item.unit);
          loading = null;
          pick.disabled = false;
          pick.textContent = strings.replace;
          feedback.textContent = "";
          summary.hidden = false;
          const label = data.files.length + " " + strings.ready + (data.files.some((item) => !item.unit) ? " · " + data.encoding : "");
          const names = data.files.map((item) => element("li", item.name));
          const list = document.createElement("ul");
          list.append(...names);
          summary.replaceChildren(element("summary", label), list);
          clearResult();
          questionInput.focus();
        } else if (worker === candidate && data.id === requestNumber) {
          setBusy(false);
          if (data.error) showError(strings.errors[data.error] || strings.errors.failed);
          else render(data);
        }
      };
      const selectedEncoding = encoding.value;
      const documents = files.some((file) => /\.(pdf|docx)$/i.test(file.name))
        ? await (await import("/documents.js")).extractDocuments(files, task.signal)
        : new Map();
      if (!task.signal.aborted) candidate.postMessage({ type: "import", files, encoding: selectedEncoding, documents });
    } catch (error) {
      failed(Object.hasOwn(strings.errors, error.message) ? error.message : "failed", error.file);
    }
  });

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
    const { query, mode, total, offset, rows } = lastResult;
    const report = { version: 2, query, mode, total, offset, rows, files: corpus.files, plainTextEncoding: corpus.encoding };
    const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.download = "evidence-lines-" + (offset + 1) + "-" + (offset + rows.length) + ".json";
    link.href = url;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  function excerpt(text, query) {
    const node = element("p", text, "passage");
    const normalized = text.toLowerCase();
    const needle = query.toLowerCase();
    const at = normalized.indexOf(needle);
    // Case conversion may expand some Unicode characters. Keep offsets honest.
    if (at >= 0 && normalized.length === text.length && needle.length === query.length) {
      node.replaceChildren(text.slice(0, at), element("mark", text.slice(at, at + needle.length)), text.slice(at + needle.length));
    }
    return node;
  }

  function render(data) {
    lastResult = data;
    const { query, offset, rows, total } = data;
    resultMeta.textContent = strings.title + " · " + (data.mode === "bm25" ? "BM25" : strings.literal);
    status.textContent = total ? (offset + 1) + "–" + (offset + rows.length) + " / " + total + " " + strings.hits : strings.empty;
    if (offset) pageTools.append(button(strings.previous, () => ask(query, offset - 10)));
    if (offset + rows.length < total) pageTools.append(button(strings.next, () => ask(query, offset + 10)));
    if (total) pageTools.append(button(strings.save, download));
    rows.forEach(({ file, unit, line, column, text }, index) => {
      const card = element("article", "", "evidence-card");
      const content = element("div", "", "evidence-content");
      content.append(element("h3", file), element("p", strings.where(line, column, unit), "evidence-meta"), excerpt(text, query));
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
