import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { webcrypto } from "node:crypto";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../src/evidence_rag_bench/ui/local-worker.js", import.meta.url), "utf8");
function worker() {
  let response;
  const self = { postMessage: (data) => { response = structuredClone(data); } };
  runInNewContext(source, { self, crypto: webcrypto, TextDecoder });
  return async (data) => {
    response = undefined;
    await self.onmessage({ data });
    return response;
  };
}
const input = (name, content) => Object.assign(new Blob([content]), { name });
const load = (files, encoding = "utf-8") => ({ type: "import", files, encoding });
const query = (query, literal = false) => ({ type: "search", query, literal });

test("a saved source survives reordering, failed lookups never resume at a coincidental rank", async () => {
  const send = worker();
  const file = input("索引.csv", "记录\n".repeat(41));
  const front = input("prior.txt", "记录\n".repeat(13));
  const { files } = await send(load([file]));
  const position = { file: file.name, sha256: files[0].sha256, unit: "line", line: 31, column: 1 };
  const q = { ...query("记录", true), position };
  const old = await send(q);
  assert.equal(old.resumeAt, 30);
  assert.equal(old.offset, 30);
  assert.equal(old.rows[0].line, 31);
  await send(load([front, file]));
  const moved = await send(q);
  assert.equal(moved.resumeAt, 43);
  assert.equal(moved.offset, 40);
  assert.equal(moved.total, 54);
  assert.deepEqual(moved.rows[3], old.rows[0]);
  const limited = await send({ ...q, scope: [file.name] });
  assert.equal(limited.resumeAt, old.resumeAt);
  for (const params of [{ scope: [front.name] }, { query: "缺失" }, { position: { ...position, line: 42 } },
    { position: { ...position, unit: "page" } }, { position: { ...position, column: 2 } }]) {
    const missed = await send({ ...q, ...params });
    assert.equal(missed.resumeAt, -1);
    assert.equal(missed.offset, 0);
    if (params.scope) assert.equal(missed.total, 13);
  }
  await send(load([input(file.name, "记录\n".repeat(42))]));
  const changed = await send(q);
  assert.equal(changed.resumeAt, -1);
  assert.equal(changed.offset, 0);
  assert.equal(changed.total, 42);
  for (const offset of [-10, 3, 1.5, 50, "10", NaN, Infinity]) {
    assert.equal((await send({ type: "page", offset })).error, "query");
  }
  const last = await send({ type: "page", offset: 40 });
  assert.equal(last.rows.length, 2);
  assert.equal(last.resumeAt, null);
});

test("BM25 resume uses the actual best window within a PDF page or a Word paragraph", async () => {
  for (const [name, unit] of [["report.pdf", "page"], ["report.docx", "paragraph"]]) {
    const send = worker();
    const parts = Array(11).fill("abc ".repeat(750) + "stock");
    const documents = new Map([[name, { unit, parts }]]);
    const { files } = await send({ ...load([input(name, "sample")]), documents });
    await send(query("stock"));
    const { rows: [target] } = await send({ type: "page", offset: 10 });
    assert.ok(target.column > 1);
    const position = { file: name, unit, line: 11, column: target.column, sha256: files[0].sha256 };
    const resumed = await send({ ...query("stock"), position });
    assert.equal(resumed.resumeAt, 10);
    assert.deepEqual(resumed.rows[0], target);
  }
});

test("restricted BM25 scores, ordinals, context and pages equal a separately indexed subset", async () => {
  const send = worker(), subset = worker();
  const a = input("Q1.txt", "rare order\n".repeat(13) + "rare\norder");
  const b = input("Q2.txt", "other rare\n🦆 order");
  const extra = input("excluded.txt", "rare order\n".repeat(200) + "rare other");
  await send(load([extra, a, input("excluded2.txt", "order"), b]));
  await subset(load([a, b]));
  for (const literal of [false, true]) {
    const q = query(literal ? "order" : "rare order", literal);
    const first = await send({ ...q, scope: ["Q2.txt", "Q1.txt"] });
    const expected = await subset(q);
    assert.equal(first.total, expected.total);
    assert.deepEqual(first.fileHits, expected.fileHits);
    assert.equal(first.fileHits.get("Q1.txt") + first.fileHits.get("Q2.txt"), first.total);
    assert.equal(first.fileHits.has("excluded.txt"), false);
    assert.deepEqual(first.rows, expected.rows);
    assert.deepEqual(first.scope, ["Q1.txt", "Q2.txt"]);
    const page = { type: "page", offset: 10 };
    const next = await send(page);
    assert.deepEqual(next.rows, (await subset(page)).rows);
    assert.deepEqual(next.scope, first.scope);
    assert.deepEqual(next.fileHits, first.fileHits);
  }
  const none = await send({ ...query("other"), scope: ["Q1.txt"] });
  assert.equal(none.total, 0);
  assert.equal(none.fileHits.get("Q1.txt"), 0);
  assert.equal((await send(query("other"))).total, 2);
});

test("unknown, duplicated or empty selections never run an unrestricted query or reuse stale pages", async () => {
  const send = worker();
  await send(load([input("one.txt", "yes\n".repeat(30)), input("two.txt", "yes")]));
  for (const scope of [[], ["missing.txt"], ["one.txt", "one.txt"], "two.txt", [1], ["ONE.txt"]]) {
    assert.equal((await send(query("yes"))).total, 31);
    assert.equal((await send({ ...query("yes"), scope })).error, "scope");
    assert.ok((await send({ type: "page", offset: 10 })).error);
  }
  const one = await send({ ...query("yes"), scope: ["two.txt"] });
  assert.equal(one.total, 1);
  assert.equal(one.rows[0].file, "two.txt");
  assert.equal(one.rows[0].previous, null);
});

test("source locators preserve CRLF, Unicode characters, empty lines and markup", async () => {
  const send = worker();
  const content = "\ufeff标题\r\n\r\n计划，Stock-009<img src=local>\n新库存 0800\r车次调整";
  const { files } = await send(load([input("日报.csv", content)]));
  assert.match(files[0].sha256, /^[a-f0-9]{64}$/);
  const { rows } = await send(query("stock-009"));
  assert.equal(rows[0].line, 3);
  assert.equal(rows[0].text, "计划，Stock-009<img src=local>");
  assert.equal((await send(query("库存"))).rows[0].line, 4);
  assert.equal((await send(query("车"))).rows[0].line, 5);
  assert.equal((await send(query("unrelated"))).total, 0);
  assert.equal((await send(query("<img", true))).total, 1);
});

test("long lines keep phrases across windows, return a single excerpt per line and count Unicode characters", async () => {
  const send = worker();
  const prefix = "🦆".repeat(760);
  const needle = "计划确认".repeat(64);
  await send(load([input("long.md", prefix + needle + " repeat ".repeat(500))]));
  const { rows, total } = await send(query(needle, true));
  assert.equal(total, 1);
  assert.equal(rows[0].column, 513);
  assert.ok(rows[0].text.includes(needle));
  assert.equal((await send(query("repeat"))).total, 1);
  assert.equal((await send(query(needle + "a"))).error, "query");
  assert.equal((await send(query("a\nb"))).error, "query");
});

test("file set replacement is all-or-nothing", async () => {
  const send = worker();
  const a = input("a.md", "retained");
  await send(load([a]));
  for (const [files, message] of [
    [[a, a], "duplicate"],
    [[input("a.bin", "data")], "format"],
    [[input("a.txt", " ")], "invalid"],
    [[input("a.txt", "\x00")], "invalid"],
    [[input("a.tsv", new Uint8Array([255]))], "encoding"],
    [[{ size: 8388609 }], "size"],
    [Array(101).fill(a), "size"],
    [[input("x.log", "a\n".repeat(50001))], "largeIndex"],
  ]) {
    assert.equal((await send(load(files))).error, message);
    assert.equal((await send(query("retained"))).total, 1);
  }
  await send(load([input("new.txt", new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]))], "gb18030"));
  assert.equal((await send(query("中文"))).total, 1);
  assert.equal((await send(query("retained"))).total, 0);
});

test("exact phrases rank first and pagination is stable", async () => {
  const send = worker();
  await send(load([input("daily.jsonl", "item abc xyz\n".repeat(20) + "item abc-xyz")]));
  const first = await send(query("abc-xyz"));
  assert.equal(first.total, 21);
  assert.equal(first.rows[0].line, 21);
  assert.equal(first.rows.length, 10);
  const last = await send({ type: "page", offset: 20 });
  assert.equal(last.rows.length, 1);
  assert.equal(last.rows[0].line, 20);
  assert.equal((await send(query("abc-xyz", true))).total, 1);
});

test("Word and PDF hits preserve their own source units, offsets and file hashes", async () => {
  const send = worker();
  const docs = new Map([
    ["notes.docx", { unit:"paragraph", parts:["标题", "", "发票 REV-8032"] }],
    ["report.pdf", { unit:"page", parts:["Summary", "Approved invoice REV-8032"] }],
  ]);
  const files = [input("notes.docx","a"), input("report.pdf","b"), input("log.txt","log REV-8032")];
  const result = await send({...load(files), documents: docs});
  assert.equal(result.files[0].count,3);
  assert.equal(result.files[0].sha256, "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb");
  const {rows}=await send(query("REV-8032",true));
  assert.deepEqual(rows.map(({unit,line})=>[unit,line]),[["paragraph",3],["page",2],["line",1]]);
  assert.equal((await send(query("发票"))).rows[0].file,"notes.docx");
  assert.equal((await send(query("invoice"))).rows[0].file,"report.pdf");
});

test("complete IDs are required together, even across clipped windows", async () => {
  const send = worker();
  const lines = ["客户REV-8032下单", "REV-80320", "REV-8032-X", "REV 8032", "SKU101 rev-8032",
    " ".repeat(760) + "REV-8032X", " ".repeat(510) + "X-REV-8032", " ".repeat(766) + "REV-8032"];
  await send(load([input("订单.csv", lines.join("\n"))]));
  const result = await send(query("客户的REV-8032何时下单"));
  assert.deepEqual(result.requiredIds, ["rev-8032"]);
  assert.deepEqual(result.rows.map((r) => r.line).sort(), [1, 5, 8]);
  assert.equal((await send(query("客户 REV-8033"))).total, 0);
  assert.equal((await send(query("SKU101 REV-8032"))).total, 1);
  assert.equal((await send(query("SKU101 REV-80320"))).total, 0);
  assert.equal((await send(query("rev-8032", true))).total, 7);
});

const librarySource = readFileSync(new URL("../src/evidence_rag_bench/ui/my-files.js", import.meta.url), "utf8");
const { planUpdates } = runInNewContext(librarySource + "\n({planUpdates})", { crypto: webcrypto, File });

test("batch updates freeze same-size edits and retain unselected and identical originals", async () => {
  const current = [input("É.txt", "before"), input("code.csv", "same"), input("stay.log", "stay")];
  const meta = (await worker()(load(current))).files;
  const update = input("e\u0301.TXT", "edited");
  const plan = await planUpdates(current, meta, [input("CODE.csv", "same"), input("plus.md", "extra"), update]);
  update.arrayBuffer = () => { throw new Error("disk changed"); };
  assert.equal(plan.changed[0].old, "É.txt");
  assert.equal(plan.changed[0].name, "e\u0301.TXT");
  assert.equal(plan.added[0], "plus.md");
  assert.equal(plan.identical, 1);
  assert.equal(plan.retained, 1);
  assert.equal(await plan.merged[0].text(), "edited");
  assert.equal(plan.merged[1], current[1]);
  assert.equal(plan.merged[2], current[2]);
  assert.equal(await plan.merged[3].text(), "extra");
  assert.equal(await current[0].text(), "before");
});

test("a cancelled, ambiguous, unreadable or oversized batch cannot mutate the previous set", async () => {
  const current = [input("old.txt", "keep")];
  const meta = (await worker()(load(current))).files;
  const signal = AbortSignal.abort();
  await assert.rejects(planUpdates(current, meta, [input("old.txt", "new")], signal), /abort/i);
  await assert.rejects(planUpdates(current, meta, [input("old.txt", "a"), input("Old.TXT", "b")]), /duplicate/);
  await assert.rejects(planUpdates(current, meta, [{ name: "old.txt", size: 4 }]), /unreadable/);
  await assert.rejects(planUpdates(current, meta, [{ name: "extra.txt", size: 8 * 1024 * 1024 }]), /size/);
  assert.equal(await current[0].text(), "keep");
  assert.equal(current.length, 1);
});
const {packLibrary, unpackLibrary, libraryChecksum} = runInNewContext(
  librarySource + "\n({packLibrary, unpackLibrary, libraryChecksum})",
  { crypto: webcrypto, File, Blob, TextEncoder, atob, btoa }
);

test("reading positions are optional, validated and covered by both archive formats", async () => {
  const position = { file: "A.txt", sha256: "a".repeat(64), unit: "line", line: 11, column: 1 };
  const files = [input("A.txt", "yes\n".repeat(12)), input("B.pdf", "b")];
  for (const docs of [files, [...files, input("C.pdf", new Uint8Array(5 * 1024 * 1024))]]) {
    const packed = await packLibrary(docs, "UTF-8", "yes", true, undefined, ["A.txt"], position);
    const saved = await unpackLibrary(new Blob([packed]));
    assert.deepEqual(structuredClone(saved.position), position);
    const legacy = await packLibrary(docs, "UTF-8", "yes", true);
    assert.equal((await unpackLibrary(new Blob([legacy]))).position, null);
  }
  const { data, sha256 } = JSON.parse(await packLibrary(files, "UTF-8", "yes", true, undefined, ["A.txt"]));
  const altered = { ...data, position };
  await assert.rejects(unpackLibrary(new Blob([JSON.stringify({ data: altered, sha256 })])), /library/);
  for (const invalid of [null, 0, "oops", { file: "B.pdf" }, { file: "missing" }, { sha256: "0" },
    { unit: "spreadsheet" }, { line: -1 }, { line: 1.6 }, { column: 0 }, { column: "23" }]) {
    const modified = { ...data, position: invalid && typeof invalid === "object" ? { ...position, ...invalid } : invalid };
    const body = JSON.stringify({ data: modified, sha256: await libraryChecksum(modified) });
    await assert.rejects(unpackLibrary(new Blob([body])), /library/);
  }
});

test("JSON and binary libraries keep the whole collection and validated search scope, including a paused selection", async () => {
  for (const size of [12, 5 * 1024 * 1024]) {
    const files = [input("未选.pdf", new Uint8Array(size)), input("查.txt", "原文")];
    for (const scope of [null, ["查.txt"], []]) {
      const packed = await packLibrary(files, "UTF-8", "原文", true, undefined, scope);
      const saved = await unpackLibrary(new Blob([packed]));
      assert.equal(saved.files.length, 2);
      assert.deepEqual(structuredClone(saved.scope), scope);
    }
  }
  const json = await packLibrary([input("a.txt", "x")], "UTF-8", "x", false);
  const { data } = JSON.parse(json);
  assert.equal("scope" in data, false);
  assert.equal((await unpackLibrary(new Blob([json]))).scope, null);
  for (const scope of [null, ["A.txt"], ["a.txt", "a.txt"], "a.txt", 0, [false]]) {
    const modified = { ...data, scope };
    const body = JSON.stringify({ data: modified, sha256: await libraryChecksum(modified) });
    await assert.rejects(unpackLibrary(new Blob([body])), /library/);
  }
});

test("portable library restores exact bytes, mixed alphabets, encoding, query and mode", async () => {
  const binary = new Uint8Array(40000).map((_, i) => i % 256);
  const files = [input("订单.csv", new Uint8Array([0xd6, 0xd0, 0xce, 0xc4])), input("invoice.pdf", binary)];
  const json = await packLibrary(files, "GB18030", "中文", true);
  const saved = await unpackLibrary(new Blob([json]));
  assert.equal(saved.query,"中文");
  assert.equal(saved.literal, true);
  assert.equal(saved.encoding, "GB18030");
  assert.equal(saved.files[0].name, "订单.csv");
  assert.deepEqual(new Uint8Array(await saved.files[1].arrayBuffer()), binary);
  const send = worker();
  await send(load([saved.files[0]], saved.encoding));
  assert.equal((await send(query(saved.query, saved.literal))).total, 1);
});

test("reject truncated, tampered, oversized and malformed libraries", async () => {
  const json = await packLibrary([input("源.txt", "x")], "UTF-8", "test", false);
  for (const body of [json.slice(0,-1), json.replace("test","other"), "{}", "null"]) {
    await assert.rejects(unpackLibrary(new Blob([body])), /library/);
  }
  await assert.rejects(unpackLibrary({size: 6 * 1024 * 1024 + 1}), /library/);
  const {data} = JSON.parse(json);
  for (const invalid of [
    {files:[]}, {files:Array(101).fill(data.files[0])}, {files:[data.files[0], data.files[0]]},
    {files:[{name:"../escape.txt", base64:"AA=="}]}, {files:[{name:"ok.txt", base64:"!"}]},
    {query:"x".repeat(257)}, {query:"a\nb"}, {encoding:"fake"}, {literal:0}, {format:"unknown"},
  ]) {
    const changed = {...data,...invalid};
    const body = JSON.stringify({data:changed, sha256: await libraryChecksum(changed)});
    await assert.rejects(unpackLibrary(new Blob([body])), /library/);
  }
  await assert.rejects(packLibrary([input("report.csv","a"), input("REPORT.csv","b")], "UTF-8", "", false), /duplicate/);
});

test("full identifier positions ignore earlier prefixes and use original Unicode offsets", async () => {
  const send = worker();
  const prefix = "İ🦆订单ORD-72710 之后新编号";
  const text = prefix + "ORD-7271可供复核";
  await send(load([input("订单.md", text)]));
  const start = Array.from(prefix).length + 1;
  for (const [q, kind] of [["ord-7271","phrase"], ["order ORD-7271","identifier"]]) {
    const { rows } = await send(query(q));
    assert.deepEqual(rows[0].hit, {start, end:start + 7, kind});
    assert.equal(rows[0].endColumn, Array.from(text).length);
  }
  const result = await send(query("核对复核流程"));
  assert.equal(result.rows[0].hit.kind, "term");
  const {start: a, end:b} = result.rows[0].hit;
  assert.equal(Array.from(text).slice(a-1,b).join(""), "复核");
  await send(load([input("orders.txt", "prereview 🎯 review before dispatch")]));
  const { rows } = await send(query("review pending"));
  assert.deepEqual(rows[0].hit, { start:13, end:18, kind:"term" });
});

test("context is bounded and never leaks across files or duplicates overlapping windows", async () => {
  const send = worker();
  const body = "🦆".repeat(1100) + "MATCH" + "🐝".repeat(1650);
  const files = [input("one.csv", "private"),input("two.csv", "first\n\n" + body + "\n\nlast"),input("three.csv", "private")];
  await send(load(files));
  const hit = (await send(query("MATCH",true))).rows[0];
  assert.equal(hit.line,3);
  assert.equal(hit.hit.start,1101);
  assert.equal(hit.previous.endColumn + 1, hit.column);
  assert.equal(hit.next.column, hit.endColumn + 1);
  for (const neighbor of [hit.previous,hit.next]) {
    assert.equal(neighbor.line,3);
    assert.equal(Array.from(neighbor.text).length,320);
    assert.equal(neighbor.text,Array.from(body).slice(neighbor.column - 1,neighbor.endColumn).join(""));
  }
  const first = (await send(query("first"))).rows[0];
  assert.equal(first.previous,null);
  assert.equal(first.next.line,3);
  const last = (await send(query("last"))).rows[0];
  assert.equal(last.next,null);
  assert.equal(last.previous.endColumn,Array.from(body).length);
  const docs = new Map([["合同.docx",{unit:"paragraph", parts:["甲方", "", "签署日期", "乙方"]}]]);
  await send({...load([input("合同.docx", "x")]), documents:docs});
  const [item] = (await send(query("签署日期"))).rows;
  assert.equal(item.line,3);
  assert.equal(item.previous.line,1);
  assert.equal(item.previous.unit,"paragraph");
  assert.equal(item.next.line,4);
});

test("packed term counts preserve BM25 scores, including high repeated term counts", async () => {
  const send = worker();
  const file = input("test.txt", "same same other\nsame\nother");
  await send(load([file]));
  const { rows } = await send(query("same"));
  assert.equal(rows.length,2);
  for (const row of rows) {
    const tf=row.line===1?2:1;
    const length=row.line===1?3:1;
    const expected=Math.log(4/2.5) * tf * 2.5 / (tf + 1.5*(0.25+0.75*length/(5/3)));
    assert.ok(Math.abs(row.score-expected)<1e-12);
  }
  await send(load([input("repeat.log", "测".repeat(768))]));
  const [result]=(await send(query("测测"))).rows;
  assert.ok(Math.abs(result.score-Math.log(2/1.5)*767*2.5/(767+1.5))<1e-12);
});

test("large libraries use a bounded binary manifest with verified per-file bytes", async () => {
  const files=[input("大.pdf",new Uint8Array(5*1024*1024)),input("note.txt","细节")];
  const packed=await packLibrary(files,"UTF-8","细节",false);
  assert.ok(packed instanceof Blob && packed.size < files[0].size+1024);
  const saved=await unpackLibrary(packed);
  assert.equal(saved.files[0].name,"大.pdf");
  assert.equal(saved.files[0].size,files[0].size);
  assert.equal(await saved.files[1].text(),"细节");
  for(const bad of [packed.slice(0,-1),new Blob([packed,"extra"]),new Blob([packed.slice(0,-1),"!"]),
    new Blob(["EVLIB02\n",new Uint8Array([255,255,255,255])]),
    new Blob([packed.slice(0,17),"x",packed.slice(18)])]) {
    await assert.rejects(unpackLibrary(bad), /library/);
  }
  for (const invalid of [[{name:"big.pdf",size:24*1024*1024+1}],
    [{name:"a.pdf",size:20*1024*1024},{name:"b.pdf",size:13*1024*1024}],
    [{name:"big.txt",size:8*1024*1024+1}]]) {
    await assert.rejects(packLibrary(invalid,"UTF-8","",false), /size/);
  }
});
