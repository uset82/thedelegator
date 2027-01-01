/**
 * Approved views, and the steps hold and drag in them: lib/skywake/surfaces.mjs
 * and its part of rules.mjs and tools.mjs (docs/skywake-flying.md).
 * All of it flies on a pretend desktop. No test here moves or opens a real window.
 */

import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { MessageBus } from "../lib/bus.mjs";
import { postMessage } from "../lib/chat.mjs";
import { setOwnSkywake } from "../lib/consent.mjs";
import { skywakeFlights } from "../lib/skywake/engine.mjs";
import { beginFlight, endFlight, lookFile } from "../lib/skywake/flights.mjs";
import { neverWindow } from "../lib/skywake/rules.mjs";
import { allowView, readViews, viewsFile } from "../lib/skywake/surfaces.mjs";
import { SKYWAKE_TOOLS, closeSkywake, skywakeCommand, skywakeTool } from "../lib/skywake/tools.mjs";
import { cleanUp, control, desktop, team, windowWith } from "./skywake-desktop.mjs";

after(async () => {
  await closeSkywake();
  cleanUp();
});

const LOOK = "delegator_skywake_look";
const ACT = "delegator_skywake_act";
const PAGE = "http://127.0.0.1:4181/balloons.html";
/** What stands around the page in the IDE's window. Not a word of it may come out. */
const PRIVATE = "Holiday plans with Ana";
/** The page's place in that window. */
const AREA = [300, 100, 800, 600];
/** Another page of this computer, for what the user puts under the same name. */
const OTHER = "http://127.0.0.1:4182/scene.html";

const cards = (ctx) => new MessageBus({ storageDir: ctx.storageDir, persist: true, watch: false }).messages.filter((m) => m.metadata?.permission);
const look = async (ctx, window, more = {}, agent = "opencode") => (await skywakeTool(ctx, { name: LOOK, args: { agent, window, ...more } })).result;
const act = async (ctx, steps, more = {}, agent = "opencode") => (await skywakeTool(ctx, { name: ACT, args: { agent, why: "practise", steps, ...more } })).result;
/** The user's own command, in a terminal of their own. */
const user = (ctx, words, flags = {}, more = {}) => skywakeCommand(ctx, { agent: null, words: words.split(" "), flags, yours: true, ...more });

const button = (name, place, more = {}) => control("button", name, { place, ...more });
/** Three balloons, and free space everywhere else. */
const balloons = () => [button("Yellow", [350, 300, 100, 100]), button("Red", [550, 300, 100, 100]), button("Blue", [750, 300, 100, 100])];
const pageWith = (controls = balloons(), more = {}) => ({ document: PAGE, place: AREA, dpi: 96, controls, ...more });
/** The window of an IDE with that page in it. */
const ide = (page = pageWith(), more = {}) => windowWith("ChatGPT", PRIVATE, [control("field", "Work with Codex"), control("item", PRIVATE), button("Allow", [10, 10, 80, 30])], { page, ...more });
const blender = (more = {}) => windowWith("blender", "cube.blend - Blender", [button("Close", [1150, 0, 40, 30])], { client: { document: null, place: [0, 30, 1200, 770], dpi: 96 }, ...more });

/** Hands that know views. Without `page` and `client` in a window they are the hands from before. */
function hands(job, windows) {
  const win = windows.find((w) => w.window === job.window);
  if (!win || !job.surface) return null;
  const view = job.surface.document === null ? win.client : win.page;
  if (job.mode === "look") {
    if (!view) return job.surface.document === null ? null : { ok: false, reason: "no_way", detail: "That page isn't in this window." };
    const { controls = win.controls, more = 0, ...surface } = view;
    return { ok: true, window: win, more, picture: null, surface, controls: controls.map((c) => ({ ...c })) };
  }
  win.before?.(job);
  return { ok: true, did: true, flew: true, dispatched: true, released: true, way: "direct", at: [win.place[0] + 9, win.place[1] + 9], frontStayed: true, ...win.says };
}
function world(windows, { answer = () => null } = {}) {
  const w = desktop(windows, { answer: async (job, jobs) => (await answer(job, jobs)) ?? hands(job, windows) });
  return { ...w, looks: () => w.jobs.filter((j) => j.mode === "look"), ctx: team(w) };
}
const approve = (ctx, more = {}) => allowView(ctx, { name: "balloons", program: "ChatGPT", page: PAGE, ...more });
/** A world with an approved page in an IDE's window, looked at. */
async function inPage(window = ide(), options = {}) {
  const w = world([window], options);
  approve(w.ctx);
  return { ...w, window, first: await look(w.ctx, "view:balloons") };
}
const hold = (more = {}) => ({ do: "hold", on: 1, button: "left", from: [0.5, 0.9], durationMs: 200, ...more });
const drag = (more = {}) => ({ do: "drag", on: 1, button: "left", from: [0.1, 0.9], to: [0.9, 0.9], durationMs: 600, ...more });

// ── the list ─────────────────────────────────────────────────────────────────

describe("the user's list of views", { concurrency: true }, () => {
  test("only the user puts a view on it, in a terminal of their own", async () => {
    const { ctx } = world([ide()]);
    const flags = { program: "ChatGPT", page: PAGE };
    for (const who of [{ agent: "opencode" }, { agent: "opencode", yours: false }, { yours: false }, { yours: undefined }]) {
      for (const words of ["allow balloons", "forbid balloons"]) {
        const r = await user(ctx, words, flags, who);
        assert.deepEqual([r.result.ok, r.result.reason], [false, "forbidden"], JSON.stringify([who, words]));
        assert.match(r.lines.join("\n"), /Only the user/);
      }
    }
    assert.deepEqual(readViews(ctx), []);
    const r = await user(ctx, "allow balloons", flags);
    assert.equal(r.result.ok, true);
    assert.match(r.lines.join("\n"), /only that page/i, "it says what the yes opens");
    assert.deepEqual(readViews(ctx).map((v) => [v.name, v.program, v.page, v.by]), [["balloons", "ChatGPT", PAGE, "human"]]);
    // Everybody may read it.
    assert.match((await user(ctx, "views", {}, { agent: "opencode", yours: false })).lines.join("\n"), /view:balloons {2}ChatGPT {2}http:\/\/127\.0\.0\.1:4181\/balloons\.html/);
    assert.equal((await user(ctx, "forbid balloons")).result.ok, true);
    assert.deepEqual(readViews(ctx), []);
    assert.equal((await user(ctx, "forbid balloons")).result.ok, false, "there is nothing any more");
    assert.match((await user(ctx, "views")).lines.join("\n"), /no approved view/i);
  });

  test("no IDE, terminal, password manager or prompt gets on it as a whole window", () => {
    const { ctx } = world([]);
    for (const program of ["ChatGPT", "Cursor", "Code", "VSCodium", "ZCode", "WindowsTerminal", "powershell", "1Password", "consent"]) {
      assert.throws(() => allowView(ctx, { name: "all", program }), /window|typed|kept|prompt/, program);
    }
    for (const program of ["powershell", "1Password", "consent"]) assert.throws(() => allowView(ctx, { name: "all", program, page: PAGE }), Error, program);
    for (const program of ["msedge", "chrome", "firefox"]) assert.throws(() => allowView(ctx, { name: "all", program }), /any page/, program);
    for (const program of ["", "C:\\Blender\\blender.exe", "a/b", null]) assert.throws(() => allowView(ctx, { name: "all", program }), /program/);
    for (const name of ["", "Two words", "../x", "a".repeat(31), null]) assert.throws(() => allowView(ctx, { name, program: "blender" }), /name/);
    assert.deepEqual(readViews(ctx), []);
    allowView(ctx, { name: "blender", program: "blender" });
    assert.deepEqual(readViews(ctx).map((v) => [v.name, v.page]), [["blender", null]]);
  });

  test("a page has to be on this computer, and TheDelegator's own never counts", () => {
    const { ctx } = world([]);
    // Also in a browser: a wrong address must not become a yes for its whole window.
    const no = (page) => ["ChatGPT", "msedge", "blender"].forEach((program) => assert.throws(() => approve(ctx, { program, page, home: { port: 5000, names: new Set() } }), Error, `${program} ${page}`));
    ["https://example.com/", "http://192.168.1.5:4181/", "http://127.0.0.1.example.com/", "file:///C:/a.html", "javascript:alert(1)", "http://me:pw@127.0.0.1:4181/", "balloons.html", "", true].forEach(no);
    ["http://127.0.0.1:4151/", "http://localhost:4160/x", "http://127.0.0.1:5000/"].forEach(no);
    assert.deepEqual(readViews(ctx), []);
    approve(ctx, { page: `${PAGE}?round=3#top` });
    assert.equal(readViews(ctx)[0].page, PAGE, "what may change in an address isn't part of the yes");
  });

  test("what somebody wrote into the file by hand opens no closed door", async () => {
    const { ctx, looks } = world([ide()]);
    approve(ctx);
    const good = JSON.parse(readFileSync(viewsFile(ctx), "utf8"));
    const write = (text) => writeFileSync(viewsFile(ctx), text);
    const entry = (more) => write(JSON.stringify({ ...good, views: [{ ...good.views[0], ...more }] }));
    for (const more of [{ page: null }, { page: "https://example.com/" }, { page: undefined }, { program: "powershell" }, { project: join(ctx.repoRoot, "..", "another") }, { project: undefined }, { name: "../x" }]) {
      entry(more);
      assert.deepEqual(readViews(ctx), [], JSON.stringify(more));
    }
    write("{ not json");
    assert.deepEqual(readViews(ctx), []);
    assert.throws(() => approve(ctx), /can't be read/, "and it isn't written over");
    assert.equal((await look(ctx, "view:balloons")).ok, false);
    assert.equal(looks().length, 0);
  });
});

// ── a page inside the window of an IDE ───────────────────────────────────────

describe("a page inside the window of an IDE", { concurrency: true }, () => {
  test("without the user's yes nobody even looks", async () => {
    const { ctx, looks } = world([ide()]);
    const r = await look(ctx, "view:balloons");
    assert.deepEqual([r.ok, r.reason], [false, "forbidden"]);
    assert.match(r.detail, /approve/);
    assert.equal(looks().length, 0);
    assert.equal((await look(ctx)).views, undefined, "and the list promises nothing");
  });

  test("with it the IDE sees that page and nothing around it", async () => {
    const { ctx, first, looks, window } = await inPage();
    assert.equal(first.ok, true, first.detail);
    assert.deepEqual(looks()[0].surface, { id: "balloons", document: PAGE });
    assert.deepEqual([looks()[0].window, looks()[0].picture], [window.window, null]);
    assert.deepEqual([first.window, first.title], ["view:balloons", "balloons"]);
    assert.match(first.controls[0], /^1 view “balloons”, 800 x 600$/);
    assert.deepEqual(first.controls.slice(1).map((l) => l.replace(/, middle.*/, "")), ["2 button “Yellow”", "3 button “Red”", "4 button “Blue”"]);
    assert.match(first.controls[2], /middle 0\.375,0\.417/, "a gesture can be aimed at it");
    const listed = await look(ctx);
    assert.deepEqual(listed.views, [{ window: "view:balloons", program: "ChatGPT", page: PAGE }]);
    assert.ok(listed.windows[0].never, "the window itself stays closed");
    await act(ctx, [{ do: "click", on: 2 }]);
    const { now, last } = skywakeFlights(ctx);
    assert.deepEqual([now[0].title, now[0].label], ["balloons", "OpenCode → Balloons"]);
    for (const [what, kept] of [["the answer", first], ["the look", readFileSync(lookFile(ctx, "opencode"), "utf8")], ["the flight", { now, last }]]) {
      assert.ok(!JSON.stringify(kept).includes(PRIVATE), what);
      assert.ok(!/Work with Codex|Allow/.test(JSON.stringify(kept)), what);
    }
  });

  test("the window of an IDE stays closed, also with an approved page in it", async () => {
    const { ctx, looks, window } = await inPage();
    const before = looks().length;
    const r = await look(ctx, window.window);
    assert.deepEqual([r.ok, r.reason], [false, "forbidden"]);
    assert.equal(looks().length, before, "nobody looked");
    assert.ok(neverWindow({ program: "ChatGPT", title: "SkyWake · Flying" }), "and no title opens it");
  });

  test("no proof where the page ends: everything is thrown away unread", async () => {
    const around = () => ide().controls;
    const wrong = {
      "hands that know no views give the whole window": { ok: true, more: 0, picture: null, controls: around() },
      "another page": { ok: true, surface: { document: "http://127.0.0.1:4181/other.html", place: AREA, dpi: 96 }, controls: balloons() },
      "a page of somebody else": { ok: true, surface: { document: "https://example.com/balloons.html", place: AREA, dpi: 96 }, controls: balloons() },
      "only its title": { ok: true, surface: { document: null, place: AREA, dpi: 96 }, controls: balloons() },
      "no size": { ok: true, surface: { document: PAGE, dpi: 96 }, controls: balloons() },
      "an empty size": { ok: true, surface: { document: PAGE, place: [300, 100, 0, 600], dpi: 96 }, controls: balloons() },
      "no zoom": { ok: true, surface: { document: PAGE, place: AREA }, controls: balloons() },
      "something outside the page": { ok: true, surface: { document: PAGE, place: AREA, dpi: 96 }, controls: [...balloons(), control("item", PRIVATE, { place: [10, 200, 200, 30] })] },
      // A button beside the page that reaches into it by one pixel is still none of the page.
      ...Object.fromEntries(
        Object.entries({ left: [200, 200, 101, 30], right: [1099, 200, 100, 30], top: [400, 0, 100, 101], bottom: [400, 699, 100, 30], corner: [200, 0, 101, 101], "all around": [200, 50, 1000, 700], "one pixel too long": [350, 670, 100, 31] }).map(([edge, place]) => [
          `across the edge: ${edge}`,
          { ok: true, surface: { document: PAGE, place: AREA, dpi: 96 }, controls: [...balloons(), button(PRIVATE, place)] },
        ]),
      ),
      "something without a place": { ok: true, surface: { document: PAGE, place: AREA, dpi: 96 }, controls: [...balloons(), control("item", PRIVATE, { place: null })] },
      "the hands say no": { ok: false, reason: "no_way", detail: "That page isn't in this window." },
    };
    for (const [what, answer] of Object.entries(wrong)) {
      const { ctx, steps } = world([ide()], { answer: (job) => (job.mode === "look" ? structuredClone(answer) : null) });
      approve(ctx);
      const r = await look(ctx, "view:balloons");
      assert.deepEqual([r.ok, r.reason, r.controls], [false, "no_way", undefined], what);
      const kept = JSON.stringify(r) + (existsSync(lookFile(ctx, "opencode")) ? readFileSync(lookFile(ctx, "opencode"), "utf8") : "");
      assert.ok(!kept.includes(PRIVATE) && !/Yellow|Work with Codex/.test(kept), what);
      for (const on of [1, 5]) assert.deepEqual([(await act(ctx, [{ do: "click", on }])).ok, steps().length], [false, 0], what);
    }
  });

  test("a page that is open twice, in a closed window or in a minimised one isn't guessed", async () => {
    const twice = world([ide(), ide()]);
    approve(twice.ctx);
    const r = await look(twice.ctx, "view:balloons");
    assert.deepEqual([r.ok, r.reason], [false, "no_way"]);
    assert.match(r.detail, /more than one window/);
    assert.equal((await act(twice.ctx, [{ do: "click", on: 2 }])).ok, false, "and its numbers lead nowhere");
    for (const windows of [[], [ide(pageWith(), { minimised: true })], [windowWith("msedge", "Balloons", balloons(), { page: pageWith() })]]) {
      const w = world(windows);
      approve(w.ctx);
      assert.deepEqual([(await look(w.ctx, "view:balloons")).reason, w.looks().length], ["window_closed", 0]);
    }
    const one = world([ide(null), ide()]);
    approve(one.ctx);
    assert.equal((await look(one.ctx, "view:balloons")).ok, true, "a second window without the page is no doubt");
  });

  test("there is no picture, and nothing is typed in there", async () => {
    const { ctx, steps, looks } = await inPage(ide(pageWith([control("field", "Name", { place: [350, 300, 200, 30] }), ...balloons()])));
    const r = await look(ctx, "view:balloons", { picture: true });
    assert.match(r.picture, /^none/);
    assert.equal(looks().at(-1).picture, null);
    for (const step of [{ do: "type", on: 2, text: "hello" }, { do: "press", key: "enter" }, { do: "press", key: "tab", on: 2 }]) {
      const no = await act(ctx, [step]);
      assert.deepEqual([no.ok, no.reason], [false, "forbidden"], JSON.stringify(step));
      assert.match(no.detail, /Nothing is typed/);
    }
    assert.equal(steps().length, 0);
  });

  test("a scroll without a number moves the page, never the chat around it", async () => {
    const { ctx, steps } = await inPage();
    assert.equal((await act(ctx, [{ do: "scroll", amount: 3 }])).ok, true);
    assert.deepEqual([steps()[0].control?.id, steps()[0].surface?.document], ["view", PAGE]);
  });

  test("the rules for buttons hold in there, too", async () => {
    const { ctx, first, steps } = await inPage(ide(pageWith([...balloons(), button("Allow", [350, 600, 90, 30]), button("Delete", [450, 600, 90, 30])])));
    assert.match(first.controls[4], /“Allow”.*, never$/);
    assert.match(first.controls[5], /“Delete”.*, asks the user$/);
    assert.equal((await act(ctx, [{ do: "click", on: 5 }])).reason, "forbidden");
    assert.equal((await act(ctx, [{ do: "click", on: 6 }])).reason, "asks");
    assert.equal(cards(ctx).length, 1);
    assert.ok(!JSON.stringify(cards(ctx)).includes(PRIVATE));
    assert.equal(steps().length, 0);
    const own = await inPage(ide(pageWith([control("document", "TheDelegator", { place: AREA }), ...balloons()])));
    assert.deepEqual([own.first.ok, own.first.reason], [false, "forbidden"], "TheDelegator's own page stays closed, whatever its address is");
  });
});

// ── hold and drag ────────────────────────────────────────────────────────────

describe("hold and drag", { concurrency: true }, () => {
  test("the hands get exactly this step, and the pointer's start stays apart from it", async () => {
    const { ctx, steps, window } = await inPage();
    let r = await act(ctx, [{ ...drag(), on: "1", window: "w:9:9", surface: { id: "x" }, mustSee: false, visible: false, ways: ["front"], quietMs: 0, times: 2 }]);
    assert.equal(r.ok, true, r.detail);
    let [job] = steps();
    assert.deepEqual(job.gesture, { button: "left", from: [0.1, 0.9], to: [0.9, 0.9], durationMs: 600 });
    assert.deepEqual(job.surface, { id: "balloons", document: PAGE, place: AREA, dpi: 96 });
    assert.deepEqual([job.do, job.window, job.control.id, job.control.role, job.control.place, job.from, job.ways, job.quietMs], ["drag", window.window, "view", "view", AREA, null, ["direct", "own"], 2000]);
    for (const field of ["button", "to", "durationMs", "times", "visible"]) assert.ok(!(field in job), field);
    assert.notEqual(job.mustSee, false, "nobody switches the check for the pointer off");
    r = await act(ctx, [hold({ on: 3, button: "right", from: [0, 1], durationMs: 5000 })]);
    assert.equal(r.ok, true, r.detail);
    job = steps().at(-1);
    assert.deepEqual([job.do, job.gesture, job.control.name], ["hold", { button: "right", from: [0, 1], durationMs: 5000 }, "Red"]);
    assert.deepEqual(job.from, [window.place[0] + 9, window.place[1] + 9], "where the pointer stood");
  });

  test("an order with something missing or wrong presses nothing", async () => {
    const { ctx, steps, looks } = await inPage();
    const before = looks().length;
    const without = (step, field) => (({ [field]: _, ...rest }) => rest)(step);
    const wrong = [
      [without(drag(), "on"), /needs `on`/],
      [without(drag(), "button"), /`button`/],
      [without(drag(), "from"), /`from`/],
      [without(drag(), "to"), /`to`/],
      [without(drag(), "durationMs"), /`durationMs`/],
      [without(hold(), "from"), /`from`/],
      [without(hold(), "durationMs"), /`durationMs`/],
      [hold({ to: [0.5, 0.5] }), /drag/],
      ...["", "Left ", "back", 1, null, ["left"]].map((b) => [drag({ button: b }), /`button`/]),
      ...[[0.1], [0.1, 0.2, 0.3], [-0.01, 0.5], [0.5, 1.01], [NaN, 0.5], [0.5, Infinity], ["0.1", "0.2"], [null, 0.5], "0.1,0.2", { x: 0.1, y: 0.2 }, [[0.1], 0.2], [120, 300], null].flatMap((p) => [[drag({ from: p }), /`from`/], [drag({ to: p }), /`to`/], [hold({ from: p }), /`from`/]]),
      ...[0, -1, 5001, 600.5, NaN, Infinity, "600", null, [600]].flatMap((ms) => [[drag({ durationMs: ms }), /`durationMs`/], [hold({ durationMs: ms }), /`durationMs`/]]),
    ];
    for (const [step, why] of wrong) {
      // Also behind a step that is fine: all of them are read before the first one is done.
      for (const steps of [[step], [{ do: "click", on: 2 }, step]]) {
        const r = await act(ctx, steps);
        assert.deepEqual([r.ok, r.reason], [false, "failed"], JSON.stringify(step));
        assert.match(r.detail, why, JSON.stringify(step));
      }
    }
    assert.deepEqual([steps().length, looks().length], [0, before]);
    for (const [from, durationMs] of [[[0, 0], 1], [[1, 1], 5000]]) assert.equal((await act(ctx, [hold({ from, durationMs })])).ok, true, "the edges belong to it");
  });

  test("outside an approved view there is neither", async () => {
    const canvas = control("picture", "Scene", { place: [10, 10, 400, 300] });
    const { ctx, steps } = world([windowWith("msedge", "Scene - Edge", [canvas, ...balloons()])]);
    const win = (await look(ctx)).windows[0].window;
    await look(ctx, win);
    for (const step of [hold(), drag()]) {
      const r = await act(ctx, [step]);
      assert.deepEqual([r.ok, r.reason], [false, "forbidden"]);
      assert.match(r.detail, /approved/);
    }
    assert.deepEqual([steps().length, cards(ctx).length], [0, 0]);
  });

  test("what lies under the point decides, not the name of the view", async () => {
    const at = (x, y) => [(x - AREA[0]) / AREA[2], (y - AREA[1]) / AREA[3]];
    const controls = () => [...balloons(), button("Allow", [350, 600, 90, 30]), button("Delete", [450, 600, 90, 30]), control("field", "Code", { secret: true, place: [550, 600, 90, 30] }), button("", [650, 600, 90, 30])];
    const { ctx, steps } = await inPage(ide(pageWith(controls())));
    for (const [step, reason] of [
      [hold({ from: at(360, 610) }), "forbidden"],
      [drag({ from: at(360, 610) }), "forbidden"],
      [drag({ to: at(360, 610) }), "forbidden"],
      [drag({ from: at(460, 610), to: at(360, 610) }), "forbidden"],
      [hold({ from: at(560, 610) }), "forbidden"],
      [hold({ from: at(460, 610) }), "asks"],
      [hold({ from: at(660, 610) }), "asks"],
    ]) assert.equal((await act(ctx, [step])).reason, reason, JSON.stringify(step));
    assert.equal(steps().length, 0);
    assert.equal((await act(ctx, [hold({ from: at(400, 350) })])).ok, true, "a balloon");
    assert.equal((await act(ctx, [hold({ from: at(345, 590) })])).ok, true, "right beside that button");

    const turned = await inPage(ide(pageWith(controls().reverse())));
    assert.equal((await act(turned.ctx, [drag({ from: at(360, 610), to: at(460, 610) })])).reason, "forbidden", "a no weighs more than a question, whichever comes first in the page");

    const middle = await inPage(ide(pageWith([button("Delete", [650, 380, 100, 40])])));
    assert.equal((await act(middle.ctx, [{ do: "click", on: 1 }])).reason, "asks", "a click on the view lands in its middle");
    const cut = world([windowWith("blender", "cube.blend - Blender", [control("picture", "Scene", { place: [0, -740, 1200, 1540] }), button("Delete", [550, 400, 100, 40])], { client: { document: null, place: [0, 30, 1200, 770], dpi: 96 } })]);
    approve(cut.ctx, { name: "cube", program: "blender", page: null });
    await look(cut.ctx, "view:cube");
    assert.equal((await act(cut.ctx, [hold({ on: 2, from: [0.5, 0.5] })])).reason, "asks", "the part of a control that can be seen counts");
    const rest = await inPage(ide(pageWith(balloons(), { more: 3 })));
    assert.equal((await act(rest.ctx, [hold()])).reason, "asks", "nobody knows what the rest is");
  });

  test("a view that isn't the same any more gets no press", async () => {
    const turns = {
      "another size": (page) => (page.place = [300, 100, 700, 600]),
      "another zoom": (page) => (page.dpi = 144),
      "another address behind the ?": (page) => (page.document = `${PAGE}?round=2`),
      "another page": (page) => (page.document = "http://127.0.0.1:4181/other.html"),
    };
    for (const [what, turn] of Object.entries(turns)) {
      const { ctx, first, steps, window } = await inPage();
      turn(window.page);
      const r = await act(ctx, [drag()], { look: first.look });
      assert.equal(r.ok, false, what);
      assert.notEqual(r.look, first.look, `${what}: the old numbers mean other places, so their name is gone`);
      assert.ok(["changed", "no_way"].includes(r.reason), `${what}: ${r.reason}`);
      assert.equal(steps().length, 0, what);
      // And between two steps of one call.
      const next = await inPage();
      next.window.before = (job) => job.do === "click" && turn(next.window.page);
      const two = await act(next.ctx, [{ do: "click", on: 2 }, drag()]);
      assert.deepEqual([two.ok, next.steps().length], [false, 1], what);
    }
    const moved = await inPage();
    moved.window.page.place = [320, 140, 800, 600];
    moved.window.page.controls = moved.window.page.controls.map((c) => ({ ...c, place: [c.place[0] + 20, c.place[1] + 40, 100, 100] }));
    assert.equal((await act(moved.ctx, [drag()])).ok, true, "only moved: the fractions still mean the same");
    assert.deepEqual(moved.steps()[0].surface.place, [320, 140, 800, 600], "and the hands get the place of now");
    const later = await inPage();
    later.window.before = (job) => job.do === "click" && (later.window.page.place = [310, 120, 800, 600]);
    assert.equal((await act(later.ctx, [{ do: "click", on: 1 }, drag()])).ok, true);
    assert.deepEqual(later.steps().map((j) => [j.surface.place, j.control.place]), [[AREA, AREA], [[310, 120, 800, 600], [310, 120, 800, 600]]], "also between two steps");
  });

  test("the user's no counts at once: before a step, between two, and while one runs", async () => {
    for (const no of [
      (ctx) => user(ctx, "forbid balloons"),
      (ctx) => setOwnSkywake({ ...ctx, agent: "opencode", on: false }),
      // The same name isn't the same yes.
      (ctx) => user(ctx, "allow balloons", { program: "ChatGPT", page: OTHER }),
      (ctx) => user(ctx, "allow balloons", { program: "msedge", page: PAGE }),
      (ctx) => user(ctx, "allow balloons", { program: "blender" }),
    ]) {
      const before = await inPage();
      await no(before.ctx);
      let r = await act(before.ctx, [drag()]);
      assert.deepEqual([r.reason, before.steps().length], ["denied", 0]);

      const between = await inPage();
      let looked = 0;
      between.window.before = () => {
        no(between.ctx);
        looked = between.looks().length;
      };
      r = await act(between.ctx, [{ do: "click", on: 2 }, drag()]);
      assert.deepEqual([r.ok, r.reason, between.steps().length], [false, "denied", 1]);
      assert.deepEqual([between.looks().length, r.controls], [looked, undefined], "and nobody looks any more");

      // The hands let go when they see the stop file.
      const during = await inPage(ide(), {
        answer: async (job) => {
          if (job.do !== "drag") return null;
          no(during.ctx);
          for (let i = 0; i < 100 && !existsSync(job.stop); i++) await pause(50);
          return { ok: false, reason: "stopped", detail: "It was stopped.", dispatched: true, released: true, flew: true, stopped: existsSync(job.stop) };
        },
      });
      r = await act(during.ctx, [drag(), { do: "click", on: 2 }]);
      assert.deepEqual([r.ok, r.reason, during.steps().length], [false, "denied", 1], "the gesture ended, and nothing came after it");
      assert.equal(skywakeFlights(during.ctx).now.length, 0, "and the flight is over");
    }
  });

  test("the answer says apart what was pressed, let go and seen", async () => {
    const { ctx } = await inPage();
    const r = await act(ctx, [drag()]);
    assert.deepEqual([r.steps[0].ok, r.steps[0].dispatched, r.steps[0].released, r.steps[0].changed, r.steps[0].flew], [true, true, true, true, true]);
    assert.match(r.steps[0].did, /drag .*left.*“balloons”/);
  });

  test("nobody knows whether the button was let go: that is said, and nothing comes after it", async () => {
    for (const says of [{ released: null }, { released: false }, { dispatched: undefined, released: undefined }, { ok: false, reason: "failed", released: null }, { ok: false, reason: "user_active", dispatched: true, released: null }, { ok: false, reason: "user_active", dispatched: undefined, released: undefined }]) {
      const { ctx, steps } = await inPage(ide(pageWith(), { says }));
      const r = await act(ctx, [drag(), { do: "click", on: 2 }]);
      assert.deepEqual([r.ok, r.reason, steps().length], [false, says.reason ?? "failed", 1], JSON.stringify(says));
      assert.match(r.detail, /let go.*Tell the user.*delegator skywake stop/);
      assert.equal(r.steps[0].ok, false);
      assert.equal(skywakeFlights(ctx).now.length, 0, "the flight is over");
      assert.match((await act(ctx, [drag()])).detail, /Look at the window first/, "and the old numbers are gone");
      assert.equal(steps().length, 1);
    }
    for (const says of [{ ok: false, reason: "changed", dispatched: false }, { ok: false, reason: "failed", detail: "Pointer not visible.", dispatched: false }, { ok: false, reason: "user_active", dispatched: false }]) {
      const { ctx } = await inPage(ide(pageWith(), { says: { released: undefined, ...says } }));
      const r = await act(ctx, [drag()]);
      assert.equal(r.reason, says.reason);
      assert.doesNotMatch(r.detail, /let go/, "nothing went down, so nothing can hang");
      assert.ok(r.look, "and there are numbers for the next try");
    }
  });

  test("after that the window is closed to everybody, and only the user opens it again", async () => {
    const { ctx, steps, window } = await inPage(ide(pageWith(), { says: { released: null } }));
    assert.equal((await act(ctx, [drag()])).ok, false);
    window.says = {};
    const click = async (agent) => {
      const run = (words) => skywakeCommand(ctx, { agent, words: words.split(" "), flags: { why: "practise" } });
      await run("look view:balloons");
      return (await run("act click 2")).result;
    };
    for (const [who, stop] of [
      ["nobody pressed Stop", null],
      ["the IDE itself", { agent: "opencode", yours: false }],
      ["a shell without a name", { agent: null, yours: false }],
    ]) {
      if (stop) await skywakeCommand(ctx, { words: ["stop"], ...stop });
      for (const agent of ["opencode", "zcode"]) {
        const r = await click(agent);
        assert.deepEqual([r.ok, r.reason, steps().length], [false, "failed", 1], `${who}: ${agent}`);
        assert.match(r.detail, /may still hold its buttons/);
      }
    }
    assert.equal((await user(ctx, "stop")).result.ok, true);
    assert.deepEqual([(await click("zcode")).ok, steps().length], [true, 2]);
  });

  test("an IDE that is being woken waits, and is told so once", async () => {
    const { ctx, steps } = await inPage();
    const wake = beginFlight(ctx, { key: "wake-opencode", agent: "opencode", label: "OpenCode", colour: "#123456", window: "w9", program: "OpenCode", title: "", why: "a message", system: "windows" });
    const r = await act(ctx, [drag()]);
    assert.deepEqual([r.reason, steps().length], ["busy", 0]);
    assert.equal(r.detail.match(/Try again/g).length, 1, r.detail);
    endFlight(ctx, wake, { record: false });
    assert.equal((await act(ctx, [drag()])).ok, true);
  });

  test("a yes for what lies under one point is none for what lies under another", async () => {
    const at = (x, y) => [(x - AREA[0]) / AREA[2], (y - AREA[1]) / AREA[3]];
    const { ctx, steps } = await inPage(ide(pageWith([button("Delete", [350, 600, 90, 30]), button("Send", [450, 600, 90, 30])])));
    const first = await act(ctx, [hold({ from: at(360, 610) })]);
    assert.equal(first.reason, "asks");
    assert.match(first.detail, /“Delete” lies there/);
    postMessage({ ...ctx, bus: ctx.bus() }, { from: "human", text: "Allow for an hour", replyTo: cards(ctx)[0].id });
    assert.equal((await act(ctx, [hold({ from: at(360, 610) })])).ok, true);
    assert.equal((await act(ctx, [hold({ from: at(370, 615) })])).ok, true, "the same button, another spot");
    assert.equal((await act(ctx, [hold({ from: at(460, 610) })])).reason, "asks", "Send is another question");
    assert.equal(steps().length, 2);
  });

  test("a yes for one page is none for another page under the same name", async () => {
    const at = (x, y) => [(x - AREA[0]) / AREA[2], (y - AREA[1]) / AREA[3]];
    const withDelete = (document) => pageWith([button("Delete", [350, 600, 90, 30])], { document });
    const { ctx, steps, window } = await inPage(ide(withDelete(PAGE)));
    const press = async () => (await act(ctx, [hold({ from: at(360, 610) })])).reason;
    assert.equal(await press(), "asks");
    // The question waits. Meanwhile the user puts another page under that name, and then says yes.
    await user(ctx, "allow balloons", { program: "ChatGPT", page: OTHER });
    window.page = withDelete(OTHER);
    postMessage({ ...ctx, bus: ctx.bus() }, { from: "human", text: "Allow for an hour", replyTo: cards(ctx)[0].id });
    assert.deepEqual([await press(), steps().length], ["denied", 0], "the numbers are from the old page");
    await look(ctx, "view:balloons");
    assert.deepEqual([await press(), steps().length, cards(ctx).length], ["asks", 0, 2], "the other page has a question of its own");
    await user(ctx, "allow balloons", { program: "ChatGPT", page: PAGE });
    window.page = withDelete(PAGE);
    await look(ctx, "view:balloons");
    assert.deepEqual([await press(), steps().length], [null, 1], "for the first page the yes still counts");
  });

  test("the numbers of one IDE are worth nothing to another", async () => {
    const { ctx, first, steps } = await inPage();
    const r = await act(ctx, [drag()], { look: first.look }, "zcode");
    assert.deepEqual([r.ok, steps().length], [false, 0]);
    const nobody = (await skywakeTool(ctx, { name: ACT, args: { agent: "stranger", why: "x", steps: [drag()] } })).result;
    assert.deepEqual([nobody.ok, steps().length], [false, 0]);
  });
});

// ── a whole window ───────────────────────────────────────────────────────────

describe("a whole window of a program", { concurrency: true }, () => {
  const approveAll = (ctx) => allowView(ctx, { name: "blender", program: "blender" });

  test("its client area is number 1, by its own number or by the name of the view", async () => {
    for (const handle of ["view:blender", null]) {
      const window = blender();
      const { ctx, steps, looks } = world([window]);
      approveAll(ctx);
      const r = await look(ctx, handle ?? window.window);
      assert.equal(r.ok, true, r.detail);
      assert.deepEqual(looks().map((j) => j.surface), [{ id: "blender", document: null }], "one look is enough");
      assert.match(r.controls[0], /^1 view “blender”, 1200 x 770$/);
      assert.equal((await act(ctx, [drag({ button: "middle" }), { do: "scroll", on: 1, amount: -3 }])).ok, true);
      assert.deepEqual(steps().map((j) => [j.do, j.surface.document, j.surface.place]), [["drag", null, [0, 30, 1200, 770]], ["scroll", null, [0, 30, 1200, 770]]]);
      const frame = await act(ctx, [hold({ on: 2 })]);
      assert.deepEqual([frame.reason, steps().length], ["forbidden", 2], "the buttons of its frame aren't part of the view");
    }
  });

  test("hands that can't measure it leave an ordinary window, without hold and drag", async () => {
    const window = blender({ client: undefined });
    const { ctx, steps } = world([window]);
    approveAll(ctx);
    const r = await look(ctx, window.window);
    assert.equal(r.ok, true);
    assert.ok(!r.controls.some((l) => l.includes(" view ")));
    assert.equal((await act(ctx, [drag()])).reason, "forbidden");
    assert.equal(steps().length, 0);
  });

  test("another program with a name like it isn't meant, and with two windows the IDE has to say which", async () => {
    const other = world([windowWith("blender-tools", "x", [])]);
    approveAll(other.ctx);
    assert.equal((await look(other.ctx, "view:blender")).reason, "window_closed");
    const [a, b] = [blender(), blender()];
    const { ctx } = world([a, b]);
    approveAll(ctx);
    const r = await look(ctx, "view:blender");
    assert.equal(r.ok, false);
    assert.ok(r.detail.includes(a.window) && r.detail.includes(b.window));
    assert.equal((await look(ctx, b.window)).ok, true);
  });
});

// ── the command and the tools ────────────────────────────────────────────────

describe("the same on the command line", { concurrency: true }, () => {
  test("act hold and act drag, also as PowerShell hands the points over", async () => {
    const { ctx, steps } = world([ide()]);
    approve(ctx);
    const run = (words, flags = {}) => skywakeCommand(ctx, { agent: "opencode", words: words.split(" "), flags: { why: "practise", ...flags } });
    const r = await run("look view:balloons");
    assert.ok(r.lines.includes(`look ${r.result.look}: view:balloons  ChatGPT  “balloons”`));
    for (const [words, flags, gesture] of [
      ["act drag 1 0.1,0.9 0.9,0.9", { button: "left", ms: "600" }, { button: "left", from: [0.1, 0.9], to: [0.9, 0.9], durationMs: 600 }],
      ["act drag 1 0.1 0.9 0.9 0.9", { button: "middle", ms: "600" }, { button: "middle", from: [0.1, 0.9], to: [0.9, 0.9], durationMs: 600 }],
      ["act hold 1 0.5,0.9", { button: "right", ms: "50" }, { button: "right", from: [0.5, 0.9], durationMs: 50 }],
    ]) {
      const done = await run(words, flags);
      assert.equal(done.result.ok, true, done.lines.join("\n"));
      assert.deepEqual(steps().at(-1).gesture, gesture, words);
    }
    const before = steps().length;
    for (const [words, flags] of [["act drag 1 0.1,0.9 0.9", {}], ["act drag 1 0.1,0.9 0.9,0.9 0.5", {}], ["act hold 1 0.5", {}], ["act hold 1 0.5,0.9 0.1,0.1", {}], ["act hold 1 a,b", {}], ["act hold 1 0.5,", {}], ["act hold 1 0.5,0.9", { ms: undefined }], ["act hold 1 0.5,0.9", { ms: true }], ["act hold 1 0.5,0.9", { button: undefined }], ["act drag", {}]]) {
      const wrong = await run(words, { button: "left", ms: "600", ...flags });
      assert.deepEqual([wrong.result.ok, steps().length], [false, before], `${words} ${JSON.stringify(flags)}`);
    }
  });

  test("the tool names both steps and the limits of their fields", () => {
    const step = SKYWAKE_TOOLS[1].inputSchema.properties.steps.items.properties;
    assert.deepEqual(step.do.enum, ["click", "type", "press", "scroll", "hold", "drag", "open"]);
    assert.deepEqual(step.button.enum, ["left", "middle", "right"]);
    for (const point of [step.from, step.to]) assert.deepEqual([point.minItems, point.maxItems, point.items.minimum, point.items.maximum], [2, 2, 0, 1]);
    assert.deepEqual([step.durationMs.type, step.durationMs.minimum, step.durationMs.maximum], ["integer", 1, 5000]);
    for (const field of Object.keys(step)) assert.ok(!/see|visib|cover/i.test(field), `${field}: nobody switches the check for the pointer off`);
  });

  test("the list is a file of this project, beside the other permissions", () => {
    const { ctx } = world([]);
    approve(ctx);
    assert.equal(dirname(viewsFile(ctx)), join(ctx.repoRoot, ".delegator"));
    mkdirSync(join(ctx.repoRoot, "x"), { recursive: true });
    assert.deepEqual(readViews({ ...ctx, repoRoot: join(ctx.repoRoot, "x") }), [], "the same file in another project approves nothing");
  });
});
