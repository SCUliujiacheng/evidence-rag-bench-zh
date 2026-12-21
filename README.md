# Evidence RAG Bench

一个中英文检索实验，记录命中的原文、排序和拒答结果。

[下载应用](https://github.com/SCUliujiacheng/evidence-rag-bench-zh/releases) · [安装说明](docs/downloads.md)

[English](https://github.com/SCUliujiacheng/evidence-rag-bench) · [实验记录](docs/benchmark-results.md) · [设计笔记](docs/decision-log.md) · [CI](https://github.com/SCUliujiacheng/evidence-rag-bench-zh/actions/workflows/ci.yml)

检索到一段相关文档以后，还有一个问题：它有没有给出问题所要的细节？例如，飞桨的文档提到自动并行会搜索高效策略，却没有写明具体的搜索算法。这样的片段可以有很高的检索分数，但仍不足以回答算法名称。

这个仓库用固定的中英文技术文档比较 BM25、TF-IDF 和 RRF Hybrid，再检查引用和拒答。页面可以直接查看命中的片段，CLI 则记录逐题结果。当前实现返回原文摘录，不调用生成模型；默认运行不需要 API key 或 GPU。

![中文检索界面](docs/screenshots/evidence-viewer-zh.png)

## 查找自己的文件

在桌面或本机网页中点 **检索我的文件**，选好编码后选择一个或多个文件。可输入“备货记录”或订单号。想查找部分编号或保留标点时，勾选 **只找完全相同的字串**。结果标明文件名、原文行号和摘录起始字符。**导出本页 JSON** 保存当前页最多 10 行、查询词、模式、编码和各文件的摘要。导出文件含有原文，请妥善保管。

**每天更新资料库**。点 **批量更新**，可同时选取改过的文件、未改动的文件和新文件。先核对替换和新增清单，再点 **确认更新**。同名按 Unicode NFC 规范化和小写匹配，内容完全相同的文件沿用原名。没选中的文件仍然保留。不同文件夹有重名文件时请仔细核对。预览使用选择时读到的内容，磁盘上的原件再次修改后需要重新更新。整批都能建好索引才生效，任一份失败时仍可检索之前的资料库。

**误操作后撤销**。展开文件数量，可替换或移除单份文件。**追加文件** 仍然要求没有重名。这些操作和批量更新都沿用原资料库的文本编码，完成后自动重查。导入过程中可点 **停止导入** 保留原资料库。点 **撤销上次更改** 可恢复之前的文件、检索词和匹配方式，包括误删最后一份文件或打开另一份资料库的情况。只保留一步，清空本页、切换语料或刷新后失效。所有操作都不会修改磁盘原件。

**刷新后接着查**。在个人电脑使用固定本机地址时，可以展开 **本浏览器恢复点**，点击 **保存恢复点** 并确认。浏览器会将 **全部原件、文件元数据、检索词和匹配方式以未加密形式** 存入 IndexedDB，仅保留最近两次手动保存的版本。之后的改动不会自动保存。再次进入可选 **打开最新** 或 **打开上一版**。如果其他标签页已改动恢复点，旧页面的保存或删除会停止，核对后再试。**删除恢复点** 会一起移除两个版本，本页文件和已下载的资料库保留。

请勿在共用电脑上保存恢复点。共用浏览器配置的其他人，或以后占用同一地址的其他程序，都可能读取这些文件。浏览器配置、协议、主机名和端口都要相同才能重新打开。下载的桌面程序每次启动可能换端口，跨次使用或切换中英文版请用 **保存资料库**。隐私浏览、空间不足和清除网站数据都可能使恢复点丢失，请另行备份。

**核对出处**。长段落优先显示高亮命中附近的内容。点 **展开上下文** 查看完整检索片段，以及同一文件中前后各最多 320 个字符。相邻行、段或页分别标注出处。**复制引用** 会复制当前显示的主摘录、位置和原件 SHA-256。浅色背景的邻近文字不会写入引用或 JSON 报告。浏览器不允许写入剪贴板时，可以手动复制选中的文本。

字符序号按 Unicode 码点从 1 开始，包含首尾。即使页面缩短了摘录，JSON 仍保留完整检索片段。`column` 和 `endColumn` 表示摘录范围。能准确定位时，`hit.start` 和 `hit.end` 表示完整字串、第一个指定编号或一个匹配词的位置。部分词命中可能只有一个词或两个相邻汉字符合，请核对原文再引用。PDF 字符位置对应物理页提取出的文字。

**保存资料库** 会下载未加密的文件，其中含有**全部原件**、文件内的元数据、文本编码、当前查询和匹配模式，请妥善保管。原件合计不超过 4 MiB 时沿用旧版 `.evidence.json`，超过时保存为 `.evidence`，以小型清单加原始字节减少内存占用。中英文版都能通过 **打开资料库** 从原件重建索引并重新检索。SHA-256 校验可发现意外改动，不能证明文件来源。只打开自己信任的资料库。清空本页不会删除下载的文件。

默认检索 `REV-8032` 会跳过 `REV-80320`、`REV-8032-X` 和其他订单。界面会列出本次要求的编号，必须在同一片段完整出现。识别条件为同时含英文字母和数字，且有分隔符（短横线或下划线）连接各段，或至少有三位连续数字。查找编号的一部分时可勾选 **只找完全相同的字串**。

- 一次最多选 100 份不同名的文件，单份不超过 24 MiB，原件总计不超过 32 MiB。其中纯文本文件（TXT、Markdown、CSV、TSV、JSONL、NDJSON 和 LOG）合计最多 8 MiB。默认 UTF-8，旧版中文表格可试 GB18030，也支持 UTF-16LE。批量替换失败时仍可检索原来的文件。
- 查询和建索引都在本机浏览器的后台线程完成，不会上传文件或检索词。只有明确保存恢复点时，才会将资料写入浏览器数据库。清空本页、切换语料或刷新时，内存中的索引和撤销记录会清除。Android 版仍然使用内置语料。
- 按原文行检索，每次输入一行，最多 256 个字符。BM25 按英文词、数字和中文相邻双字评分，连续字串优先。精确匹配忽略大小写，可查标点和单字。CSV 和 JSONL 按文本处理，多行字段不会合并，转义符保留原样。长行按 768 个字符重叠切分，每行展示最佳片段。每批最多 5 万个片段、75 万个不同词项、200 万个片段与词的组合。内置评测题集和拒答阈值不套用到个人文件。
- 可用 Node.js 22 执行 `node --test tests/file-search.test.mjs` 验证文件检索。启动本机测试服务并准备好 Playwright 和 Chromium 后，执行 `node tests/file-workflow.browser.mjs http://127.0.0.1:8000/ 390` 验证整套流程。脚本使用全新的测试环境和合成文件。Python 测试覆盖评测报告和 API。

### 同时查 Word 和 PDF

首次运行 `uv run python -m distribution.prepare_readers` 安装浏览器组件，存放在 `build/readers/`。准备时从 npm 下载固定版本的 zip.js 和 PDF.js，校验两个压缩包的 SHA-512。之后检索只读取本机资源。离线安装可把 `zip.js-zip.js-2.28.0.tgz` 和 `pdfjs-dist-6.5.438.tgz` 放在同一目录，命令后加 `--archives <目录>` 。桌面构建命令加 `--reader-archives <目录>` 会连同许可文件一起打包。

选一份纯文字 DOCX 和一份带文字层的 PDF，搜索两份文档中相同的编号，可分别核对 Word 正文段落和 PDF 页。导出的 JSON 中，`unit` 标记来源类型，`line` 表示从 1 开始的行号、正文段号（含空段）或 PDF 物理页码，`column` 是摘录在对应段落或页面内的起始字符。每份文件的 SHA-256 来自原始字节。解析在浏览器本页完成，批量读取失败时保留上次的索引。

- DOCX 支持普通段落及文字格式。表格、批注、修订、文本框、编号列表等结构可能阻止导入，请核对全文后另存为纯文本。正文 XML 解压上限为 2 MiB。
- PDF 仅检索可提取的文字。图片文字、分栏顺序、表单和字体映射须对照原文。空白页、无文字层的页面、加密文件或超过 150 页都可能阻止导入。扫描件请先自行识别文字。本工具不运行 OCR 和 PDF 脚本。
- Word 和 PDF 合计提取文字上限为 4,194,304 个 UTF-16 单元，含分隔符。单份 PDF 提取上限为 2,097,152 个 UTF-16 单元，含文字项分隔符。载入超时为 45 秒。文档过密或整批过大时，请拆分检索。建议使用本机新版 Chromium 浏览器。

## 语料与实验

| 配置 | 语料 | 分块方式 | dev / test |
| --- | --- | --- | ---: |
| `zh-v1` | Milvus、PaddlePaddle、FlagEmbedding 的 3 份中文 README | 220 个可见 Unicode 单元，重叠 40 | 9 / 9 |
| `en-v1` | FAISS、scikit-learn、LangChain 的 15 份英文文档 | 80 词，重叠 20 | 25 / 25 |

两套配置独立建索引、标注和选择阈值。中文使用 CJK 双字片段与英文/数字词元；`BGE-M3` 会拆为 `bge` 和 `m3`。分块保留原文中的标点和换行。

语料随仓库保存并校验 SHA-256，中文文件还固定了上游 commit。Milvus README 的贡献者头像区不参与索引，完整原文件仍保留；中文索引共 54 个片段。来源、许可证和索引范围见[语料说明](docs/data-attribution.md)。

下面是中文固定测试集的结果，`k=3`。检索指标只计算其中 6 道有标准证据的问题：

| 检索器 | Recall@3 | MRR@3 | nDCG@3 |
| --- | ---: | ---: | ---: |
| BM25 | 0.917 | 1.000 | 0.936 |
| TF-IDF | 1.000 | 1.000 | 0.987 |
| RRF Hybrid | 1.000 | 1.000 | 0.987 |

拒答检查暴露了另一个问题：Hybrid 在 3 道不应回答的题目中放行了 2 道，包括开头的飞桨问题；同时误拒绝了 1 道可回答的问题。阈值来自 dev 集，为 `0.175402`。这组结果说明，在当前语料上，词法分数可以找对主题，却不足以判断细节是否齐全。[完整实验记录](docs/benchmark-results.md)保留了每类指标和失败案例。

## 本地运行

[桌面版与 Android 版说明](docs/download-editions.md)介绍离线下载版的使用方式、
报告存放位置，以及手机端支持的范围。

需要 Python 3.12 和 [uv](https://docs.astral.sh/uv/)。以下命令在 PowerShell 和 Bash 中均可直接运行：

```text
uv sync --python 3.12
uv run uvicorn evidence_rag_bench.api.app:create_app --factory --port 8000
```

打开 `http://127.0.0.1:8000/`。默认使用中文语料，也可以在页面切换为英文。可以先问：`Milvus 为什么同时支持流处理和批处理？`

另开一个终端运行评测：

```text
uv run python -m evidence_rag_bench.evaluation.runner --profile zh-v1 --split test --retriever hybrid --k 3
uv run python -m evidence_rag_bench.evaluation.runner --profile zh-v1 --split test --retriever hybrid --k 3 --mode grounded
uv run pytest -v
```

第一条评测检索排序，第二条同时检查拒答和引用。将 `zh-v1` 改为 `en-v1` 可复现英文实验；将 `hybrid` 改为 `bm25` 或 `tfidf` 可比较检索器。报告保存在 `artifacts/reports/`，包含配置、语料哈希、Git revision 和逐题记录。

API 文档位于 `http://127.0.0.1:8000/docs`。一次中文查询的请求体为：

```json
{
  "profile": "zh-v1",
  "question": "Milvus 为什么同时支持流处理和批处理？",
  "top_k": 3
}
```

发送到 `POST /v1/ask`。返回的 `answer` 是排名第一的原文摘录，`status=answer` 表示通过相关性阈值和引用 ID 检查。引用 ID 有效不代表原文已经支持问题中的每个结论。

## 定位逐题变化

在仓库根目录依次运行以下命令。要比较拒答和引用，可在前两条命令末尾加 `--mode grounded`，对比时改用对应的 `-grounded.json` 文件。

```text
uv run python -m evidence_rag_bench.evaluation.runner --profile zh-v1 --split test --retriever bm25 --k 3
uv run python -m evidence_rag_bench.evaluation.runner --profile zh-v1 --split test --retriever hybrid --k 3
uv run python -m evidence_rag_bench.evaluation.compare artifacts/reports/zh-v1-bm25-test.json artifacts/reports/zh-v1-hybrid-test.json --output artifacts/reports/ranking-diff.json
```

终端列出变化的题号及指标差值（候选减基线）。可选的 JSON 保存每道题的题干、标准证据、两次记录和得分。本仓库中文测试集中，从 BM25 换成 Hybrid 后，`zh-test-002` 的 Recall@3 从 0.5 升到 1，另外 5 道有标注的题得分持平。再看拒答，`zh-test-009` 的错误回答得到纠正，`zh-test-001` 却从正确引用变成了误拒。

- 检索逐题比较 Recall、首条命中倒数排名和 nDCG。无标准证据的题计入 `unscored`。排序不同但得分相同计入 `unchanged`。
- 拒答模式检查是否正确选择回答或拒答、引用命中标准证据的数量，并分别统计未命中标准证据和未出现在检索结果中的引用。后两项越低越好，耗时不影响判定。
- 一题有升有降计入 `mixed`。在命令末尾加 `--fail-on-regression`，任一题出现 `mixed` 或 `regressed` 就返回退出码 1。输入不兼容或输出文件已存在时返回 2。每次导出请选择新文件名。
- 两份报告须使用相同的语料、配置、数据划分、检索深度、分块方式、分词方式和题集。旧报告缺少题目与标注指纹 `cases_sha256`，需要重新生成。在生成报告的命令中加 `--output artifacts/reports/baseline.json` 可保留基线，指定路径已存在会拒绝写入。未指定时会在写完后原子替换默认报告。检索证据中不存在的引用不计入正确引用。

## 几个取舍

- **保留词法基线。** 三种检索器使用相同片段，差异容易检查。Hybrid 合并两路排序，并保留 TF-IDF 分数供拒答使用；RRF 的名次分数本身不当作置信度。
- **中英文分开评测。** 分块、词元和阈值随语料配置选择，避免把英文阈值直接套到中文。
- **重排作为单独实验。** 可选 MiniLM CrossEncoder 只用于 `en-v1`。它改善了当前英文集上的 MRR 和 nDCG，但 Recall 降低，CPU 延迟也增加。运行方法和结果见[重排实验](docs/semantic-reranking.md)。

[架构图](docs/architecture/evidence-rag-bench-architecture.html)与 [JSON 源文件](docs/architecture/evidence-rag-bench.architecture.json)记录了检索、阈值和评测之间的关系。

## 局限与后续问题

语料规模很小，中文只有 3 份 README。两套 test 都在开发中查看过，现在用于回归检查，不能据此判断跨领域效果。中文 Recall 较高，也与题目使用了文档中的术语有关。

下一步值得测试的是同义改写和“主题相关、细节缺失”的问题。前者可以检查词法检索的覆盖范围，后者需要额外的语义支持度标注。新模型或阈值先在 dev 上比较；若要讨论泛化，还需要另建未参与开发的测试集。

更多细节：[设计笔记](docs/decision-log.md)、[人工评测量表](docs/evaluation-rubric.md)、[语料与许可证](docs/data-attribution.md)。代码使用 [MIT License](LICENSE)，语料保留上游许可证。
