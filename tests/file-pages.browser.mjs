// Optional real-browser regression. Use a fresh local server and a scratch Chromium profile.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

const { chromium } = createRequire(import.meta.url)("playwright");
const url = new URL(process.argv[2] || "http://127.0.0.1:8000/");
assert.ok(["127.0.0.1", "localhost"].includes(url.hostname) && url.protocol === "http:");
const width = Number(process.argv[3]) || 1280;
const file = (name, value) => ({ name, mimeType: "text/plain", buffer: Buffer.from(value) });
const table = (name, n) => file(name, Array.from({ length: n }, (_, i) => "Stock," + (i + 1)).join("\n"));
const first = table("first.csv", 13);
const target = table("盘点.csv", 203);
const other = table("outside.txt", 50);
const sha256 = value => createHash("sha256").update(value).digest("hex");
const errors = [];
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width, height: 920 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(9000);
  page.on("pageerror", error => errors.push(String(error)));
  page.on("request", req => {
    if (!req.url().startsWith(url.origin + "/") || req.method() !== "GET") errors.push(req.url());
  });
  page.on("dialog", dialog => dialog.accept());
  const l = selector => page.locator(selector);
  const field = l(".page-jump input");
  const pick = async (selector, value) => {
    const chooser = page.waitForEvent("filechooser");
    await l(selector).click();
    await (await chooser).setFiles(value);
  };
  const download = async selector => {
    const event = page.waitForEvent("download");
    await l(selector).click();
    return JSON.parse(await readFile(await (await event).path(), "utf8"));
  };
  const expectPage = async (index, total, marker = null) => {
    const offset = (index - 1) * 10;
    const status = (offset + 1) + "–" + Math.min(total, offset + 10) + " / " + total + " ";
    await l("#status").filter({ hasText: status }).waitFor();
    assert.equal(await l(".evidence-card").count(), Math.min(10, total - offset));
    assert.equal(await field.inputValue(), String(index));
    assert.equal(await l(".page-jump span").innerText(), "/ " + Math.ceil(total / 10));
    assert.equal(await l(".resume-marker").count(), marker ? 1 : 0);
    if (marker) {
      assert.equal(await l(".resumed .evidence-number").innerText(), String(marker));
      assert.equal(await l(".resumed .excerpt-source .passage").innerText(), "Stock,58");
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  };
  const jump = async n => {
    await field.fill(String(n));
    await field.press("Enter");
  };

  await page.goto(url.href);
  await l(".open-files").click();
  await l("input[type=file]").setInputFiles([first, target, other]);
  await l(".file-scope summary").click();
  await l(".file-scope input[type=search]").fill(".csv");
  await l(".scope-filtered").click();
  await l(".file-match input").check();
  await l("#question").fill("Stock");
  await l(".submit-button").click();
  await expectPage(1, 216);
  for (const invalid of ["0", "1.5", "-1", "", "23", "2e1"]) {
    await jump(invalid);
    assert.ok(await field.evaluate(input => !input.validity.valid && input.validationMessage.includes("22")));
    assert.equal(await l(".evidence-number").first().innerText(), "1");
  }
  await field.fill("22");
  await l(".page-jump button").click();
  await expectPage(22, 216);
  assert.equal(await l(".next-files").count(), 0);
  await l(".previous-files").click();
  await expectPage(21, 216);
  await jump(8);
  await expectPage(8, 216);
  const archive = await download(".save-library");
  const position = { file: target.name, sha256: sha256(target.buffer), unit: "line", line: 58, column: 1 };
  assert.deepEqual(archive.data.position, position);
  assert.deepEqual(archive.data.scope, [first.name, target.name]);
  await l(".file-recovery summary").click();
  await l(".pin-files:enabled").click();
  await l(".restore-latest:enabled").waitFor();
  await page.reload();
  await l(".open-files").click();
  await l(".file-recovery summary").click();
  await l(".restore-latest:enabled").click();
  await expectPage(8, 216, 71);
  assert.ok(await l(".file-match input").isChecked());

  // A change before the bookmarked row moves it to a different rank and page.
  await pick(".sync-files", [table(first.name, 28), target]);
  await l(".apply-updates").click();
  await expectPage(9, 231, 86);
  await l("button.resume-note").click();
  assert.equal(await l(".resumed:focus").count(), 1);
  const card = await l(".resumed").boundingBox();
  assert.ok(card.y >= 0 && card.y < 60);
  const report = await download(".save-page");
  assert.equal(report.offset, 80);
  assert.equal(report.total, 231);
  assert.equal(report.rows[5].line, position.line);
  assert.equal(report.rows[5].file, target.name);
  assert.deepEqual(report.fileHits, { [first.name]: 28, [target.name]: 203 });
  assert.deepEqual((await download(".save-library")).data.position, position);
  await l("#result").scrollIntoViewIfNeeded();
  if (process.argv[4]) await page.screenshot({ fullPage: true, path: process.argv[4] });

  // Identical row numbers in a different revision are unsafe to resume.
  await pick(".sync-files", table(target.name, 204));
  await l(".apply-updates").click();
  await expectPage(1, 232);
  assert.match(await l(".resume-note").innerText(), /changed|已变/);
  await l(".undo-files").click();
  await expectPage(9, 231, 86);
  // Rejected archives must leave both the old scope and its original anchor intact.
  const invalid = structuredClone(archive);
  invalid.data.position.file = other.name;
  invalid.sha256 = sha256(JSON.stringify(invalid.data));
  await pick(".open-library", file("bad.evidence.json", JSON.stringify(invalid)));
  await l(".file-panel > .error").waitFor();
  await expectPage(9, 231, 86);
  await pick(".open-library", file("ok.evidence.json", JSON.stringify(archive)));
  await expectPage(8, 216, 71);
  await l("#result .scope-shortcut").first().click();
  await expectPage(1, 266);
  await jump(23);
  await expectPage(23, 266);
  await l("#question").fill("Stock,1");
  await l(".submit-button").click();
  await expectPage(1, 127);
  assert.equal("position" in (await download(".save-library")).data, false);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ width, initial: 71, reranked: 86, changed: 1, undo: 86, reopened: 71, errors }));
} finally {
  await browser.close();
}
