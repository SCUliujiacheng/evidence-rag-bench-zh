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
  await send(load([input("daily.jsonl", "item abc 123\n".repeat(20) + "item abc-123")]));
  const first = await send(query("abc-123"));
  assert.equal(first.total, 21);
  assert.equal(first.rows[0].line, 21);
  assert.equal(first.rows.length, 10);
  const last = await send({ type: "page", offset: 20 });
  assert.equal(last.rows.length, 1);
  assert.equal(last.rows[0].line, 20);
  assert.equal((await send(query("abc-123", true))).total, 1);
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
