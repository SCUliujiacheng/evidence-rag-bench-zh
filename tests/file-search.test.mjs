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
    [[{ size: 4194305 }], "size"],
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
const {packLibrary, unpackLibrary, libraryChecksum} = runInNewContext(
  librarySource + "\n({packLibrary, unpackLibrary, libraryChecksum})",
  { crypto: webcrypto, File, TextEncoder, atob, btoa }
);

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
