/**
 * A pretend desktop for the tests of SkyWake's core: windows with controls that
 * behave like real programs. No test with it moves or opens a real window.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageBus } from "../lib/bus.mjs";

const folder = mkdtempSync(join(tmpdir(), "skywake-core-"));
/** Call it when a test file ends. */
export const cleanUp = () => rmSync(folder, { recursive: true, force: true });
export { folder };

let field = 0;
export const control = (role, name, more = {}) => ({ n: ++field, id: `c${field}`, role, name, hint: "", key: "", value: "", place: [40, 600, 700, 40], on: true, focused: false, secret: false, can: role === "field" ? ["press", "fill"] : ["press"], ...more });

/**
 * A pretend desktop. `ways` of a window says what its program does with each way:
 * "sends" (Enter sends it), "stays" (only the Send button does), "deaf" (nothing
 * sends it), "blind" (Enter sends it, but the hands don't see that), "late" (the
 * text is there, but the hands give up before they see it) or "no" (it takes
 * nothing). `says` of a window comes with each answer about a step in it.
 * `limits` says how long the core would have waited for each kind of job.
 */
export function desktop(windows, { answer = () => null } = {}) {
  const jobs = [];
  const limits = {};
  const sent = [];
  const bad = (reason, detail = reason) => ({ ok: false, reason, detail });
  function step(job, win) {
    const c = job.control && win.controls.find((x) => x.id === job.control.id && x.name === job.control.name);
    if (job.control && !c) return bad("changed");
    const at = [win.place[0] + 9, win.place[1] + 9];
    if (job.do === "fly") return { ok: true, flew: true, at };
    const way = job.ways.find((w) => (win.ways?.[w] ?? "sends") !== "no");
    if (!way) return bad("no_way");
    const did = { ok: true, did: true, flew: true, way, at, frontStayed: way !== "front", value: null, left: null, ...win.says };
    if (job.do === "type") {
      c.value = (job.clear ? "" : c.value) + job.text;
      if (job.enter && win.ways?.[way] === "late") return bad("no_way");
      if (job.enter && win.ways?.[way] === "blind") {
        win.controls.push(control("text", c.value, { place: [40, 300, 700, 40] }));
        sent.push(c.value);
        c.value = "";
        return bad("no_way");
      }
      if (job.enter && (win.ways?.[way] ?? "sends") === "sends") (sent.push(c.value), (c.value = ""), (did.left = true));
      else if (job.enter) did.left = false;
      did.value = c.value;
    }
    if (job.do === "click" && c.name === "Send" && !Object.values(win.ways ?? {}).includes("deaf")) {
      const box = win.controls.find((x) => x.role === "field" && x.value);
      if (box) (sent.push(box.value), (box.value = ""));
    }
    if (job.do === "click" && c.clicked) c.clicked();
    return did;
  }
  const helper = {
    closed: 0,
    alive: () => true,
    close: async () => void helper.closed++,
    async ask(job, { timeoutMs } = {}) {
      jobs.push(job);
      limits[job.mode] = timeoutMs;
      const own = await answer(job, jobs);
      if (own) return own;
      const win = windows.find((w) => w.window === job.window);
      if (job.mode === "windows") return { ok: true, windows: windows.map(({ controls, ways, ...w }) => w) };
      if (job.mode === "open") return { ok: true, window: windows.at(-1).window, started: true, frontStayed: true };
      if (!win) return bad("window_closed");
      if (job.picture) writeFileSync(job.picture, "a pretend PNG");
      if (job.mode === "look") return { ok: true, window: win, more: 0, picture: job.picture ? { path: job.picture, width: 9, height: 9 } : null, controls: win.controls.map((c) => ({ ...c, value: c.secret ? null : c.value })) };
      return step(job, win);
    },
  };
  return { helper, jobs, limits, sent, windows, steps: (kind) => jobs.filter((j) => j.mode === "step" && (!kind || j.do === kind)) };
}
let project = 0;
/** A project folder of its own for each test. */
export function team(world) {
  const root = join(folder, `project-${++project}`);
  mkdirSync(root, { recursive: true });
  const agents = Object.fromEntries(["opencode", "zcode", "vsc", "grok", "claude"].map((name) => [name, { role: "builder", branch: "main", owns: [] }]));
  return { repoRoot: root, storageDir: join(root, ".delegator", "messages"), manifest: { version: 1, project: "x", agents }, bus: () => new MessageBus({ storageDir: join(root, ".delegator", "messages"), persist: true, watch: false }), helper: world?.helper };
}
let handle = 100;
export const windowWith = (program, title, controls, more = {}) => ({ window: `w:${++handle}:1`, program, title, place: [100, 80, 1200, 800], inFront: false, minimised: false, admin: false, controls, ...more });
export const chat = (more = {}, value = "") => windowWith("OpenCode", "OpenCode", [control("field", "Ask anything...", { value }), control("button", "Send", { place: [745, 605, 30, 30] })], more);
