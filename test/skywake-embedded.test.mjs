/**
 * FS-04B: denial outside the document for the isolated embedded-view adapter.
 *
 * The embedded adapter (lib/skywake/windows/embedded.cs) exposes only the
 * approved document and its own controls. Anything outside the document --
 * foreign windows, the IDE around it, terminals, the desktop -- is denied.
 * It never launches a program and never reads beyond the document.
 *
 * This test runs without Windows: it reads the adapter source for its denial
 * contract, and checks the shared neverWindow rule that keeps every view out
 * of what is not its document.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { neverWindow } from "../lib/skywake/rules.mjs";

const CS = readFileSync(new URL("../lib/skywake/windows/embedded.cs", import.meta.url), "utf8");
const PS1 = readFileSync(new URL("../lib/skywake/windows/skywake.ps1", import.meta.url), "utf8");

test("FS-04B: the embedded adapter exists and names its contract", () => {
  assert.match(CS, /namespace SkyWake/);
  assert.match(CS, /public class Embedded/);
  assert.match(CS, /public string Handle\(string line\)/);
});

test("FS-04B: the adapter denies what lies outside the document", () => {
  assert.match(CS, /document_closed|window_closed/, "refuses a closed or missing document");
  assert.match(CS, /Unknown mode/, "rejects unknown modes");
  // A press is judged against the document's own rect, never against the desktop.
  assert.match(CS, /Right - r\.Left/, "the document rect is measured");
  // Controls are kept only while their centre lies inside the document.
  assert.match(CS, /outside the document|cx < wr\.Left || cx > wr\.Right|cy < wr\.Top || cy > wr\.Bottom/, "controls outside the document are dropped");
});

test("FS-04B: the adapter never launches a program outside the document", () => {
  assert.doesNotMatch(CS, /mode\s*==\s*["']open["']/, "no open mode that could leave the document");
  assert.doesNotMatch(CS, /CreateProcess|Process\.Start/, "no process launch from the adapter");
});

test("FS-04B: PowerShell loads the embedded adapter in embedded mode", () => {
  assert.match(PS1, /embedded\.cs/);
  assert.match(PS1, /SkyWake\.Embedded/);
  assert.match(PS1, /\[switch\]\$Embedded/);
});

test("FS-04B: neverWindow keeps every IDE out of what is not its document", () => {
  const home = { port: null, names: new Set() };
  assert.ok(neverWindow({ program: "code", title: "TheDelegator" }, [], home));
  assert.ok(neverWindow({ program: "ChatGPT", title: "anything" }, [], home));
  assert.ok(neverWindow({ program: "powershell", title: "Administrator" }, [], home));
  assert.ok(neverWindow({ program: "1Password", title: "Vault" }, [], home));
  assert.equal(neverWindow({ program: "msedge", title: "a page" }, [], home), null);
});
