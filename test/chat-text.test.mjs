/**
 * What an IDE wrote, taken apart for the page, and who a text is for.
 * Both run in the browser and need nothing from it to be tested.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mentionsIn, partName, whoGets } from "../lib/mentions.mjs";
import { draw, read, readLine, shorten, wakeSaid } from "../templates/ui/chat-text.js";
import { WAKE_HELP, WAKE_MARK_SRC, WAKE_TIER_SAY, lastFlightLine, lastWakeLine } from "../templates/ui/chat-screens.js";

const kinds = (text) => read(text).map((b) => b.kind);

test("code, bold and links inside a line", () => {
  assert.deepEqual(readLine("Use `npm test` and **wait**."), [{ text: "Use " }, { code: "npm test" }, { text: " and " }, { bold: [{ text: "wait" }] }, { text: "." }]);
  assert.deepEqual(readLine("my_file_name.mjs and src/**/*.js stay"), [{ text: "my_file_name.mjs and src/**/*.js stay" }]);
  assert.deepEqual(readLine("2 * 3 * 4"), [{ text: "2 * 3 * 4" }]);
  assert.deepEqual(readLine("``a ` b``"), [{ code: "a ` b" }]);
});

test("the stars of file patterns stay, wherever they are", () => {
  const same = ["Codex has server/**. I withdrew T1, and web/** is Claude's: server/**.", "lib/*.mjs and test/*.mjs", "**/*.js, **/*.ts", "*.md and *.txt", "a ** b ** c", "2**3**4", "src/_old_/x and src/_new_/y"];
  for (const text of same) assert.deepEqual(readLine(text), [{ text }], text);
  assert.deepEqual(readLine("server/** and **web/** too"), [{ text: "server/** and " }, { bold: [{ text: "web/" }] }, { text: " too" }]);
  assert.deepEqual(readLine("**Note:** *soon*, _now_"), [{ bold: [{ text: "Note:" }] }, { text: " " }, { slant: [{ text: "soon" }] }, { text: ", " }, { slant: [{ text: "now" }] }]);
});

test("a link keeps its address, without the sentence around it", () => {
  assert.deepEqual(readLine("See https://example.test/a_(b), please."), [{ text: "See " }, { link: "https://example.test/a_(b)", words: "https://example.test/a_(b)" }, { text: ", please." }]);
  assert.deepEqual(readLine("[the guide](https://example.test/guide)"), [{ link: "https://example.test/guide", words: "the guide" }]);
  for (const text of ["[click](javascript:alert(1))", "[x](data:text/html,hi)", "[file](file:///etc/passwd)"]) assert.equal(readLine(text).some((p) => p.link), false, text);
});

test("tags are characters like any other", () => {
  assert.deepEqual(read("<img src=x onerror=alert(1)> **hi**"), [{ kind: "text", line: "<img src=x onerror=alert(1)> **hi**" }]);
  assert.deepEqual(readLine("<b>no</b>"), [{ text: "<b>no</b>" }]);
});

test("paragraphs, lists, code, quotes and tables", () => {
  assert.deepEqual(kinds("# Plan\n\nOne line\nand its end\n\n- a\n- b\n\n```js\nlet x;\n\n# not a heading\n```\n\n> said\n\n---\n\n| a | b |\n|---|---|\n| 1 | 2 |"), ["head", "text", "list", "code", "quote", "rule", "table"]);
  assert.deepEqual(read("```\nopen to the end"), [{ kind: "code", text: "open to the end" }]);
  assert.deepEqual(read("| a | b |\n|---|---|\n| 1 |")[0].rows, [["1", ""]], "a missing cell is empty");
  assert.deepEqual(read("a | b\nno table"), [{ kind: "text", line: "a | b\nno table" }]);
  assert.equal(read("## Two")[0].level, 2);
  assert.deepEqual(read(null), []);
});

test("lists keep their numbers, their depth and their boxes to tick", () => {
  assert.deepEqual(read("3. three\n4. four")[0].items.map((i) => i.number), [3, 4]);
  assert.deepEqual(read("- a\n  - b\n    - c")[0].items.map((i) => i.deep), [0, 1, 2]);
  assert.deepEqual(read("- [x] done\n- [ ] open\n- [link] no box")[0].items.map((i) => [i.done, i.line]), [[true, "done"], [false, "open"], [undefined, "[link] no box"]]);
  assert.equal(read("- a\n\n- b").length, 1, "one empty line doesn't end a list");
  assert.deepEqual(read("- a\n  goes on")[0].items.map((i) => i.line), ["a\ngoes on"]);
});

test("a long text is folded, a short one never", () => {
  assert.equal(shorten(read("Short.\n\n- a\n- b")), null);
  const long = read(Array.from({ length: 60 }, (_, n) => `Paragraph ${n} says something about the work.`).join("\n\n"));
  const start = shorten(long);
  assert.ok(start.length > 3 && start.length < long.length / 2);
  const code = shorten(read(`\`\`\`\n${"line\n".repeat(200)}\`\`\``));
  assert.ok(code[0].text.split("\n").length < 40, "long code is cut by lines");
  const words = shorten(read("word ".repeat(600)))[0].line;
  assert.match(words, /word…$/, "never in the middle of a word");
});

test("no text takes long to read", () => {
  const began = Date.now();
  for (const text of ["`".repeat(20_000), "**".repeat(20_000), "[".repeat(20_000), "_a".repeat(20_000), "https://".repeat(5_000), "|".repeat(20_000), "- ".repeat(20_000), " ".repeat(50_000), "* * ".repeat(10_000), "(".repeat(10_000) + "https://a.b/" + ")".repeat(10_000)]) read(text).forEach((b) => readLine(b.line ?? b.text ?? ""));
  assert.ok(Date.now() - began < 3000, `${Date.now() - began} ms`);
});

// ── names ────────────────────────────────────────────────────────────────────

const people = [{ name: "claude", show: "Claude Code" }, { name: "claude-2", show: "Claude Code 2" }, { name: "ada", show: "Ada" }];

test("who a text names: the longest name wins, and code or addresses name nobody", () => {
  const names = (text) => mentionsIn(text, people).names;
  assert.deepEqual(names("@Claude Code 2 and @ada."), ["claude-2", "ada"]);
  assert.deepEqual(names("@claude-2, @Claude Code: hi"), ["claude-2", "claude"]);
  assert.deepEqual(names("`@ada` ann@ada.test @ada/tools\n```\n@ada\n```"), []);
  assert.deepEqual(mentionsIn("@adam @all", people), { names: [], all: true, unknown: ["adam"], spots: [{ start: 6, end: 10, name: "all" }] });
  assert.deepEqual(names("¿Puedes mirar, @Ada?"), ["ada"]);
});

test("the name you are typing", () => {
  const hits = (before) => partName(before, people)?.hits.map((p) => p.name) ?? null;
  assert.deepEqual(hits("Hi @cl"), ["claude", "claude-2"]);
  assert.deepEqual(hits("@Claude Code "), ["claude-2"]);
  assert.deepEqual(hits("@"), ["claude", "claude-2", "ada", "all"]);
  assert.equal(hits("@ada"), null, "it is whole");
  assert.equal(hits("mail ann@a"), null);
  assert.equal(hits("@ada and then"), null);
});

test("who gets it is what the box says", () => {
  const to = (what) => whoGets({ people, ...what });
  assert.deepEqual(to({ text: "Hi", lead: "ada" }), { names: ["ada"], all: false, room: true, answers: false });
  assert.deepEqual(to({ text: "Hi" }), { names: ["claude", "claude-2", "ada"], all: true, answers: false }, "nobody leads: each one gets it");
  assert.deepEqual(to({ text: "Yes", asker: "claude", lead: "ada" }), { names: ["ada"], all: false, room: true, answers: false }, "an open asker does not hijack a plain Everyone line");
  assert.deepEqual(to({ text: "Yes", asker: "claude", lead: "ada", chat: "claude" }), { names: ["claude"], all: false, answers: true }, "a private IDE chat still answers the asker");
  assert.deepEqual(to({ text: "@ada look", asker: "claude" }), { names: ["ada"], all: false, answers: false }, "another name is another message");
  assert.deepEqual(to({ text: "@all look", asker: "claude" }).answers, false);
  assert.deepEqual(to({ text: "@ada look", chat: "claude" }).names, ["claude"], "in a chat with one IDE, that one");
});

test("the Wake-up helper copy is one plain line and says what each choice does", () => {
  assert.equal(WAKE_HELP, "SkyWake writes one line into its chat. Code only never touches a window. Manual only: nobody wakes it.");
  for (const word of ["SkyWake", "Code only", "Manual only"]) assert.ok(WAKE_HELP.includes(word), word);
  assert.doesNotMatch(WAKE_HELP, /Opensky/i);
  const blocks = read(WAKE_HELP);
  assert.equal(blocks.length, 1, "one paragraph");
  assert.equal(blocks[0].kind, "text");
  assert.equal(blocks[0].line, WAKE_HELP, "no markdown, links or code change the copy");
  assert.equal(shorten(blocks), null, "short enough to never be folded");
});

test("last-wake and last-flight labels stay plain text, without the word Opensky", () => {
  assert.deepEqual(Object.keys(WAKE_TIER_SAY), ["pure-code", "skywake", "dry-run"]);
  assert.deepEqual(Object.values(WAKE_TIER_SAY), ["Code only", "SkyWake", "Dry run"]);
  for (const [tier, say] of Object.entries(WAKE_TIER_SAY)) {
    assert.equal(typeof say, "string", tier);
    const blocks = read(say);
    assert.equal(blocks.length, 1, tier);
    assert.equal(blocks[0].kind, "text", tier);
    assert.equal(blocks[0].line, say, tier);
    assert.equal(shorten(blocks), null, tier);
  }
  const at = "2026-01-01T14:32:00Z";
  const hhmm = (iso) => new Intl.DateTimeFormat([], { hour: "2-digit", minute: "2-digit" }).format(new Date(iso));
  const lines = [
    lastWakeLine({ state: "verified_awake", at, pointerFlown: true }, { pc: "PC-1" }),
    lastWakeLine({ state: "sent", at }, { pc: "PC-1" }),
    lastWakeLine({ state: "failed", reasonSay: "Its chat box wasn't found", at, nextTryAt: "2026-01-01T14:37:00Z" }, { pc: "PC-1" }),
    lastWakeLine({ state: "deferred", reasonSay: "You are in that window" }, { pc: "PC-1" }),
    lastFlightLine({ program: "Edge", why: "filled in the test form", ok: true, steps: 3, at }),
    lastFlightLine({ program: "Edge", why: "filled in the test form", ok: false, reason: "stopped", at }),
  ];
  assert.deepEqual(lines, [
    `Woken at ${hhmm(at)}`,
    `Called at ${hhmm(at)}, no answer yet`,
    `Not reached at ${hhmm(at)}: its chat box wasn't found. Next try ${hhmm("2026-01-01T14:37:00Z")}`,
    "Waiting: you are in that window",
    `Edge, ${hhmm(at)}: filled in the test form, 3 steps`,
    `Edge, ${hhmm(at)}: stopped by you`,
  ]);
  for (const line of lines) {
    assert.doesNotMatch(line, /Opensky/i, line);
    assert.equal(read(line)[0].line, line, "no markdown changes the line");
  }
});

test("the SkyWake mark points at the bundled logo", () => {
  assert.equal(WAKE_MARK_SRC, "/ui/logos/skywake.svg");
});

// ── what the page says about a wake ──────────────────────────────────────────

/** The toast text for one wake answer; help comes from the hub, never from a second copy on the page. */
const wakeSaidTo = (answer, options = {}) => wakeSaid("Ada", answer, options);

test("Show me claims a flight only when the hub says the pointer flew", () => {
  const demo = { ok: true, demo: true, state: "demo" };
  assert.equal(wakeSaidTo({ ...demo, flew: true, pointerFlown: true }), "Ada is flying its pointer");
  assert.equal(wakeSaidTo({ ...demo, flew: true }), "Ada is flying its pointer");
  assert.equal(wakeSaidTo({ ...demo, pointerFlown: true }), "Ada is flying its pointer", "one true flag is enough");
  assert.equal(wakeSaidTo({ ...demo, flew: false, pointerFlown: true }), "Ada is flying its pointer");
  assert.equal(wakeSaid("Ada", { result: { ...demo, pointerFlown: true } }), "Ada is flying its pointer", "a nested result is read");
  assert.equal(wakeSaidTo({ ...demo, flew: true, pointerFlown: true, detail: "It got there without a pointer." }), "Ada is flying its pointer", "a detail is not shown over a real flight");
});

test("Show me without a pointer shows the hub's detail, or says plainly that none was drawn", () => {
  const demo = { ok: true, demo: true, state: "demo" };
  const off = "It got there without a pointer, because animations are switched off on this PC: to its chat box. Nothing was touched.";
  // VSC's case: the demo answer is ok, but the pointer did not fly.
  assert.equal(wakeSaidTo({ ...demo, flew: false, pointerFlown: false, detail: off }), off);
  assert.equal(wakeSaidTo({ ...demo, detail: off }), off, "neither flag, with a detail");
  assert.equal(wakeSaidTo({ ...demo, flew: false, pointerFlown: false, detail: off }, { demo: true }), off);
  assert.equal(wakeSaidTo({ ...demo, flew: false, pointerFlown: false, detail: `  ${off}  ` }), off, "the detail is trimmed");
  const none = [
    { ...demo, flew: false, pointerFlown: false },
    { ...demo, flew: false },
    { ...demo, pointerFlown: false },
    { ...demo },
    { ok: true, state: "demo", flew: false, pointerFlown: false },
    { ...demo, flew: false, pointerFlown: false, detail: "" },
    { ...demo, flew: false, pointerFlown: false, detail: "   " },
    { ...demo, flew: false, pointerFlown: false, detail: 42 },
  ];
  for (const answer of none) {
    assert.equal(wakeSaidTo(answer), "Ada got there, but no pointer was drawn", JSON.stringify(answer));
    assert.doesNotMatch(wakeSaidTo(answer), /flying/i, JSON.stringify(answer));
  }
});

test("Show me that did not finish says what went wrong and the hub's help", () => {
  const help = "Open its chat once.";
  const failed = wakeSaidTo({ ok: false, demo: true, state: "failed", reason: "no_chat_box", reasonSay: "Its chat box wasn't found", help });
  assert.equal(failed, `Show me didn't finish for Ada: its chat box wasn't found. ${help}`);
  assert.doesNotMatch(failed, /flying/i);
  const deferred = wakeSaidTo({ ok: false, demo: true, state: "deferred", reason: "user_active", reasonSay: "You are in that window" });
  assert.equal(deferred, "Show me didn't finish for Ada: you are in that window", "no help when the hub sends none");
  assert.doesNotMatch(deferred, /flying/i);
  assert.equal(wakeSaidTo({ ok: false, demo: true, state: "failed", reason: "no_chat_box", help: `  ${help}  ` }), `Show me didn't finish for Ada. ${help}`);
  assert.equal(wakeSaidTo({ ok: false, demo: true, state: "failed" }), "Show me didn't finish for Ada");
});

test("Wake now keeps its words, and never claims a flight", () => {
  // A real wake can move the pointer too; the toast still reports the wake, not a flight.
  const sent = wakeSaidTo({ ok: true, state: "sent", tier: "skywake", flew: true, pointerFlown: true });
  assert.equal(sent, "Wake sent to Ada via SkyWake (awaiting reply)");
  assert.doesNotMatch(sent, /flying/i);
  assert.equal(wakeSaidTo({ ok: true, state: "sending", tier: "pure-code" }), "Wake sent to Ada via code (awaiting reply)");
  assert.equal(wakeSaidTo({ ok: true, state: "sent", tier: "codex-app-server" }), "Wake sent to Ada via Codex app-server (awaiting reply)");
  assert.equal(wakeSaidTo({ ok: true, state: "sent", tier: "skywake-win32" }), "Wake sent to Ada via SkyWake (awaiting reply)");
  assert.equal(wakeSaidTo({ ok: true, state: "verified_awake", pointerFlown: true }), "Ada is awake");
  assert.equal(wakeSaidTo({ ok: true, state: "verified" }), "Ada is awake");
  assert.equal(wakeSaidTo({ ok: true, state: "something-else" }), "Ada is reading its messages");
  assert.equal(wakeSaidTo({}), "Ada is reading its messages");
  assert.equal(wakeSaidTo({ ok: true, dryRun: true, state: "look", tier: "skywake" }), "Test only: Ada would be woken via SkyWake");
  assert.equal(wakeSaidTo({ ok: true, state: "look", tier: "skywake" }, { dryRun: true }), "Test only: Ada would be woken via SkyWake");
  assert.equal(
    wakeSaidTo({ ok: false, state: "failed", reason: "no_chat_box", reasonSay: "Its chat box wasn't found", flew: false, pointerFlown: false, help: "Open its chat once." }),
    "Couldn't wake Ada: its chat box wasn't found. Open its chat once.",
  );
  assert.equal(
    wakeSaidTo({ ok: false, state: "deferred", reason: "user_active", reasonSay: "You are in that window" }),
    "Wake for Ada is waiting: you are in that window",
    "no help sentence is invented on the page",
  );
  assert.equal(
    wakeSaid("Ada", { result: { ok: false, state: "failed", reason: "no_chat_box", reasonSay: "Its chat box wasn't found", help: "Open its chat once." } }),
    "Couldn't wake Ada: its chat box wasn't found. Open its chat once.",
    "a nested result carries the hub's help",
  );
});

test("the wake toast words live in chat-text.js, not in the page script", () => {
  const chat = readFileSync(new URL("../templates/ui/chat.js", import.meta.url), "utf8");
  assert.match(chat, /import \{[^}]*\bwakeSaid\b[^}]*\} from "\.\/chat-text\.js"/, "chat.js imports wakeSaid");
  assert.match(chat, /wakeSaid\(wakeShow\(agent\), said, \{ dryRun: Boolean\(body\.dryRun\), demo: Boolean\(body\.demo\) \}\)/, "Show me and Wake now both ask the pure function");
  assert.doesNotMatch(chat, /\bwakeHelp\b/, "the page keeps no second copy of the help sentences");
  assert.doesNotMatch(chat, /function wakeSaid|function wakeVia|\bis flying its pointer\b|Show me didn't finish|got there, but no pointer was drawn/);
});

test("@<HumanName> and @human are named and highlighted in the conversation", () => {
  const human = { show: "Alex", name: "Alex" };
  const line = "Ask @Alex or @human, then @ada.";
  const spots = mentionsIn(line, people, human).spots;
  assert.deepEqual(spots.map((s) => line.slice(s.start, s.end)), ["@Alex", "@human", "@ada"]);
  assert.deepEqual(spots.map((s) => s.name), ["human", "human", "ada"]);
  assert.equal(partName("@Ale", people, human)?.hits.some((h) => h.name === "human" && h.show === "Alex"), true);

  const node = (tag) => ({
    nodeType: 1, nodeName: String(tag).toUpperCase(), attributes: {}, children: [],
    setAttribute(k, v) { this.attributes[k] = v; },
    append(...items) { this.children.push(...items); },
    get textContent() { return this.children.map((c) => (typeof c === "string" ? c : c.textContent ?? "")).join(""); },
  });
  globalThis.document = { createElement: node, createElementNS: (_ns, tag) => node(tag) };
  const walk = (n, out = []) => {
    if (Array.isArray(n)) for (const c of n) walk(c, out);
    else if (n && typeof n === "object" && n.nodeType === 1) {
      out.push(n);
      for (const c of n.children) walk(c, out);
    }
    return out;
  };
  const drawn = walk(draw(read(line), (words) => mentionsIn(words, people, human).spots));
  assert.deepEqual(drawn.filter((n) => n.attributes?.class === "named").map((n) => n.textContent), ["@Alex", "@human", "@ada"]);
});
