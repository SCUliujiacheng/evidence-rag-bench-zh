// Optional Chromium integration test. Use a fresh context and a local test server.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";

const { chromium } = createRequire(import.meta.url)("playwright");
const url = new URL(process.argv[2] || "http://127.0.0.1:8000/");
assert.ok(["127.0.0.1", "localhost"].includes(url.hostname) && url.protocol === "http:");
const browser = await chromium.launch();
const file = (name, value) => ({ name, mimeType: "text/plain", buffer: Buffer.from(value) });
const files = [file("A.csv", "REV-731"), file("B.md", "unchanged"), file("C.txt", "retained")];
const updates = [file("a.CSV", "REV-732"), files[1], file("new.txt", "extra")];
const width = Number(process.argv[3]) || 1280;
const errors = [];
let allow = true;
try {
  const context = await browser.newContext({ viewport: { width, height: 950 } });
  context.setDefaultTimeout(9000);
  context.on("request", req => {
    if (!req.url().startsWith(url.origin + "/") || req.method() !== "GET") errors.push(req.method() + " " + req.url());
  });
  context.on("page", page => {
    page.on("pageerror", error => errors.push(String(error)));
    page.on("dialog", dialog => allow ? dialog.accept() : dialog.dismiss());
  });
  const open = async () => {
    const p = await context.newPage();
    await p.goto(url.href);
    await p.locator(".open-files").click();
    return p;
  };
  const page = await open();
  const l = selector => page.locator(selector);
  const sync = async inputs => {
    const picker = page.waitForEvent("filechooser");
    await l(".sync-files").click();
    await (await picker).setFiles(inputs);
    await l(".apply-updates").waitFor();
  };
  const find = async q => {
    await l("#question").fill(q);
    await l(".submit-button").click();
    await l("#result[aria-busy=false]").waitFor();
  };
  const has = async q => {
    await l(".evidence-card mark").filter({ hasText: q }).first().waitFor();
    assert.equal(await l(".evidence-card").count(), 1);
  };
  const count = async n => l(".file-panel > details:not(.file-recovery) summary").filter({ hasText: String(n) }).waitFor();
  const shelf = ".file-recovery";
  const expand = async p => {
    await p.locator(shelf + " summary").click();
    await p.locator(shelf + " .file-actions button:enabled").first().waitFor();
  };
  const toggle = l(".file-match input");
  await l("input[type=file]").setInputFiles(files);
  await count(3);
  await toggle.check();
  await find("REV-731");
  await has("REV-731");
  await sync(updates);
  assert.equal(await l(".file-comparison li").count(), 2);
  await has("REV-731");
  await l(".cancel-updates").click();
  await has("REV-731");
  await expand(page);
  allow = false;
  await l(".pin-files").click();
  allow = true;
  assert.deepEqual(await page.evaluate(() => indexedDB.databases()), []);
  await l(".pin-files").click();
  await l(".restore-latest:enabled").waitFor();
  const other = await open();
  await expand(other);
  await sync(updates);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  if (process.argv[4]) await page.screenshot({ fullPage: true, path: process.argv[4] });
  await l(".apply-updates").click();
  await count(4);
  await l("#result[aria-busy=false]").waitFor();
  assert.equal(await l(".evidence-card").count(), 0);
  await find("REV-732");
  await has("REV-732");
  const exporting = page.waitForEvent("download");
  await l("#result .file-actions button").last().click();
  const report = JSON.parse(await readFile(await (await exporting).path(), "utf8"));
  assert.equal(report.files.length, 4);
  assert.equal(report.rows[0].file, "a.CSV");
  assert.equal(report.rows[0].line, 1);
  assert.equal(report.rows[0].text, "REV-732");
  for (const f of [updates[0], files[1], files[2], updates[2]]) {
    assert.equal(report.files.find(item => item.name === f.name).sha256, createHash("sha256").update(f.buffer).digest("hex"));
  }
  await l(".pin-files").click();
  await l(".restore-previous:enabled").waitFor();
  await other.locator(".forget-files").click();
  await other.locator(shelf + " .error").waitFor();
  await other.locator(".restore-previous").waitFor();
  await other.close();
  await sync([files[0], file("bad.txt", [0, 0, 1])]);
  await l(".apply-updates").click();
  await l(".file-panel > .error").waitFor();
  await count(4);
  await find("REV-732");
  await has("REV-732");
  await l(".undo-files").click();
  await count(3);
  await has("REV-731");
  assert.ok(await l(".undo-files").isHidden());
  // Interrupt the third checkpoint between its archive and metadata writes.
  // The first two must both remain intact after reload.
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function(value, key) {
      if (key === "head") {
        IDBObjectStore.prototype.put = put;
        this.transaction.abort();
        return;
      }
      return put.call(this, value, key);
    };
  });
  await l(".pin-files").click();
  await l(shelf + " .error").waitFor();
  await page.reload();
  await l(".open-files").click();
  assert.equal(await l("#question").inputValue(), "");
  assert.ok(await l(".submit-button").isDisabled());
  await expand(page);
  await l(".restore-latest").click();
  await count(4);
  await has("REV-732");
  assert.ok(await toggle.isChecked());
  await l(".restore-previous").click();
  await count(3);
  await has("REV-731");
  // Corrupt only the newest checkpoint in this fresh test profile.
  await page.evaluate(() => new Promise((resolve, reject) => {
    const open = indexedDB.open("evidence-rag-recovery", 1);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction("copies", "readwrite");
      const store = tx.objectStore("copies");
      const read = store.get("head");
      read.onsuccess = () => store.put(new Blob(["truncated"]), read.result[0].slot);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      open.result.close();
    };
  }));
  await l(".restore-latest").click();
  await l(".file-panel > .error").waitFor();
  await count(3);
  await has("REV-731");
  await l(".forget-files").click();
  await l(".restore-latest").waitFor({ state: "hidden" });
  await has("REV-731");
  await l(".clear-files").click();
  assert.ok(await l(".undo-files").isHidden());
  await l("input[type=file]").setInputFiles(files[0]);
  await count(1);
  await find("REV-731");
  await l(".file-panel > details:not(.file-recovery) summary").click();
  await l(".file-panel li button").last().click();
  assert.ok(await l(".submit-button").isDisabled());
  await l(".undo-files").click();
  await has("REV-731");
  // Hold one read open so cancellation always wins. Late read completion
  // must not replace the old results or resurrect a cancelled import.
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = function() {
      if (this.name !== "slow.txt") return read.call(this);
      return new Promise(resolve => {
        window.finishReading = () => {
          File.prototype.arrayBuffer = read;
          resolve(read.call(this));
        };
      });
    };
  });
  await l("input[type=file]").setInputFiles(file("slow.txt", "changed"));
  await page.waitForFunction(() => typeof window.finishReading === "function");
  await l(".stop-files").click();
  await page.evaluate(() => window.finishReading());
  await has("REV-731");
  assert.ok(await l(".sync-files").isEnabled());
  assert.deepEqual(errors, []);
  console.log("PASS batch review, rollback, source hashes, undo, consent, stale tab, interrupted save, damaged copy, reload, deletion and cancellation", {width});
} finally {
  await browser.close();
}
