/**
 * The look stays one look. Colours, text sizes and corners have their names in
 * theme.css, and every other file of the page uses the names.
 *
 * What used to be there and doesn't come back: emoji as icons, gradients,
 * labels in capitals, and dozens of one-off sizes and colours.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const UI = join(dirname(fileURLToPath(import.meta.url)), "..", "templates", "ui");
const text = (name) => readFileSync(join(UI, name), "utf8");
const PAGES = ["chat.html", "index.html", "tokens.html"];
const SCRIPTS = ["chat.js", "chat-dom.js", "chat-screens.js", "chat-text.js", "common.js", "details.js", "home.js", "theme.js", "tokens.js", "tokens-words.js"];
const SHEETS = ["chat.css", "details.css", "tokens.css"];
const ALL = [...PAGES, ...SCRIPTS, ...SHEETS, "theme.css", "mark.svg", "icons.svg"];

const css = (name) => text(name).replace(/\/\*[\s\S]*?\*\//g, "");
/** Every `name: value` of a sheet, with its line for the message. */
function* rules(name) {
  let line = 0;
  for (const row of css(name).split("\n")) {
    line++;
    const m = /^\s*([a-z-]+|--[\w-]+):\s*(.+?);?\s*$/.exec(row);
    if (m && !/[{]\s*$/.test(row)) yield { prop: m[1], value: m[2], where: `${name}, near line ${line}: ${row.trim()}` };
  }
}

test("no emoji: icons are drawn, and words say what they mean", () => {
  for (const name of ALL) assert.deepEqual(text(name).match(/(?![©®™])(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\uFE0F)/gu) ?? [], [], name);
});

test("no gradients, no blur, no capitals made by the style sheet", () => {
  for (const name of [...SHEETS, "theme.css"]) assert.doesNotMatch(css(name), /gradient\(|backdrop-filter|text-shadow|text-transform|font-variant:\s*small-caps|@import|url\((?!"fonts\/)/, name);
  for (const name of ["mark.svg", "icons.svg", "logos/skywake.svg"]) assert.doesNotMatch(text(name), /gradient|filter/i, name);
});

test("colours, text sizes and corners only by their names", () => {
  const plain = "none|inherit|transparent|currentColor|0";
  const named = new RegExp(`^(?:${plain}|var\\(--[\\w-]+\\))$`);
  const allowed = {
    color: named,
    background: named,
    "background-color": named,
    "border-color": named,
    "outline-color": named,
    fill: named,
    stroke: named,
    font: named,
    "font-size": /^$/,
    "font-family": /^var\(--(?:sans|mono)\)$/,
    "font-weight": /^var\(--(?:normal|medium|bold)\)$/,
    "line-height": /^$/,
    "border-radius": /^(?:(?:var\(--r-[\w-]+\)|0|inherit)\s*)+$/,
    "box-shadow": /^(?:none|(?:(?:inset|-?\d+(?:px)?|var\(--[\w-]+\)),?\s*)+)$/,
  };
  for (const name of SHEETS) {
    for (const { prop, value, where } of rules(name)) {
      if (allowed[prop]) assert.match(value, allowed[prop], where);
      assert.doesNotMatch(value, /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|lch|lab|hwb|color|color-mix|light-dark)\(/i, where);
      if (/^(?:border|outline)/.test(prop)) assert.doesNotMatch(value, /\b(?:white|black|gr[ae]y|red|green|blue|orange|yellow|purple|pink|silver)\b/, where);
    }
  }
  for (const name of [...PAGES, ...SCRIPTS]) assert.doesNotMatch(text(name), /\.style\.(?:color|background|font|border)|style:\s*["'{]|setProperty\("--/, name);
});

test("every name that is used exists, and every name in the theme is used", () => {
  const names = new Set([...css("theme.css").matchAll(/^\s*(--[\w-]+):/gm)].map((m) => m[1]));
  const used = new Set([...SHEETS, "theme.css"].flatMap((name) => [...css(name).matchAll(/var\((--[\w-]+)/g)].map((m) => m[1])));
  assert.deepEqual([...used].filter((n) => !names.has(n)), [], "used without being there: the browser drops the whole line");
  assert.deepEqual([...names].filter((n) => !used.has(n)), [], "there without being used");
});

test("every icon and logo that is used is there", () => {
  const there = new Set([...text("icons.svg").matchAll(/id="([\w-]+)"/g)].map((m) => m[1]));
  const lib = readFileSync(join(UI, "..", "..", "lib", "chat-view.mjs"), "utf8");
  const used = [
    ...[...SCRIPTS, ...PAGES].flatMap((name) => [...text(name).matchAll(/\bicon\("([\w-]+)"/g), ...text(name).matchAll(/icons\.svg#([\w-]+)/g)]),
    ...[.../const VIEWS = (.+);/.exec(text("chat-screens.js"))[1].matchAll(/"([\w-]+)"\]/g)],
    ...[.../const STATE = \{([^}]+)\}/.exec(text("chat-screens.js"))[1].matchAll(/: "([\w-]+)"/g)],
    ...[...lib.matchAll(/: \["([\w-]+)", "(?:stopped|plain|needs-you|done)"\]/g)],
  ].map((m) => m[1]);
  assert.ok(used.length > 30);
  assert.deepEqual([...new Set(used)].filter((n) => !there.has(n)), []);
  for (const ide of ["claude_code", "codex", "antigravity", "cursor", "zcode", "workbuddy", "dsh"]) assert.ok(existsSync(join(UI, "logos", `${ide}.svg`)), ide);
  // Every bundled logo the page points at is there, including the original SkyWake mark.
  const localLogos = [...SCRIPTS, ...PAGES].flatMap((name) => [...text(name).matchAll(/\/ui\/logos\/([\w-]+)\.svg/g)].map((m) => m[1]));
  assert.ok(localLogos.includes("skywake"), "the SkyWake mark is referenced from the page scripts");
  for (const id of new Set(localLogos)) assert.ok(existsSync(join(UI, "logos", `${id}.svg`)), `/ui/logos/${id}.svg`);
});

test("what an IDE or a web page wrote never becomes part of the page", () => {
  for (const name of SCRIPTS) assert.doesNotMatch(text(name), /innerHTML|outerHTML|insertAdjacentHTML|document\.write|DOMParser|createContextualFragment|\beval\(|new Function|srcdoc/, name);
});

test("no words of programs on the page", () => {
  for (const name of [...PAGES, ...SCRIPTS]) assert.doesNotMatch(text(name), /task_assign|task_claim|review_request|review_decision|system_event|human_input/, name);
});

// ── can you read it ──────────────────────────────────────────────────────────

/** How much light a colour gives, 0 to 1. Knows what theme.css uses: #fff and oklch(). */
function light(colour) {
  if (colour === "#fff") return 1;
  const [, l, c, h] = /^oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)$/.exec(colour) ?? assert.fail(`${colour} has to be #fff or oklch(l c h)`);
  const [a, b] = [Math.cos((h * Math.PI) / 180) * c, Math.sin((h * Math.PI) / 180) * c];
  const [L, M, S] = [[0.3963377774, 0.2158037573], [-0.1055613458, -0.0638541728], [-0.0894841775, -1.291485548]].map(([x, y]) => (Number(l) + x * a + y * b) ** 3);
  const rgb = [4.0767416621 * L - 3.3077115913 * M + 0.2309699292 * S, -1.2684380046 * L + 2.6097574011 * M - 0.3413193965 * S, -0.0041960863 * L - 0.7034186147 * M + 1.707614701 * S].map((v) => Math.min(1, Math.max(0, v)));
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

test("every text can be read on every surface, in light and in dark", () => {
  const theme = css("theme.css");
  const token = (name, dark) => {
    const value = new RegExp(`^\\s*--${name}: (.+);$`, "m").exec(theme)[1];
    if (value.startsWith("var(")) return token(/--([\w-]+)/.exec(value)[1], dark);
    const pair = /^light-dark\((#fff|oklch\([^)]*\)), (#fff|oklch\([^)]*\))\)$/.exec(value);
    return pair ? pair[dark ? 2 : 1] : value;
  };
  const contrast = (a, b, dark) => {
    const [x, y] = [light(token(a, dark)), light(token(b, dark))].sort((m, n) => n - m);
    return (x + 0.05) / (y + 0.05);
  };
  for (const dark of [false, true]) {
    for (const surface of ["frame", "panel", "card", "soft"]) {
      for (const words of ["text", "muted", "done", "working", "needs-you", "stopped"]) {
        const found = contrast(words, surface, dark);
        assert.ok(found >= 4.5, `--${words} on --${surface} in ${dark ? "dark" : "light"}: ${found.toFixed(2)}`);
      }
      const ring = contrast("focus", surface, dark);
      assert.ok(ring >= 3, `the focus ring on --${surface} in ${dark ? "dark" : "light"}: ${ring.toFixed(2)}`);
    }
    assert.ok(contrast("on-strong", "strong", dark) >= 4.5);
  }
});

test("the Wake-up copy stays plain words and lists the three choices", () => {
  const src = text("chat-screens.js");
  const help = /export const WAKE_HELP = "([^"]+)"/.exec(src)?.[1];
  assert.ok(help, "WAKE_HELP is there");
  assert.equal(help, "SkyWake writes one line into its chat. Code only never touches a window. Manual only: nobody wakes it.");
  assert.doesNotMatch(help, /<|`|\*|#|https?:/, "helper copy is plain text, not markup or a link");
  assert.match(src, /pick\("wakeMode", m\.wakeMode \?\? "skywake"/, "the Wake-up selector defaults to skywake");
  for (const [value, label] of [["skywake", "SkyWake"], ["pure-code", "Code only"], ["off", "Manual only"]]) {
    assert.match(src, new RegExp(`\\["${value}", "${label}"\\]`), `${value} is named ${label}`);
  }
  assert.doesNotMatch(src, /Pure code \+ SkyWake window fallback|Auto-wake is on by default/);
});

test("SkyWake 2.0 card and IDE controls show the original SkyWake mark and keep the alert icon", () => {
  const src = text("chat-screens.js");
  for (const words of [
    "SkyWake 2.0",
    "Every IDE has its own pointer for jobs outside its window. Your mouse and keyboard stay yours.",
    "Can't fly yet",
    "This page runs older code than the project folder. Restart it to use the new SkyWake.",
    "In the air now",
    "Own SkyWake",
    "May work in other programs on its own. Risky steps ask you first.",
    "Stays inside its own window.",
    "What it sees goes to this IDE's AI provider.",
    "Wake now",
    "Show me",
    "Flying...",
    "Stop all",
  ]) assert.ok(src.includes(words), words);
  assert.match(src, /`Ready on \$\{engine\.systemLabel\}`/, "ready names the system");
  assert.match(src, /chat --port=\$\{port\} --replace/, "the old hub restart names this page's port");
  assert.match(src, /WAKE_MARK_SRC = "\/ui\/logos\/skywake\.svg"/, "the SkyWake card points at the bundled original mark");
  assert.match(src, /wakeMark\("skywake-mark"\)/, "the SkyWake card shows the mark in place of the monitor icon");
  assert.match(src, /!ok && icon\("alert-circle", "is-needs-you"\)/, "something missing still shows the alert icon");
  assert.ok(text("icons.svg").includes('id="alert-circle"'), "alert-circle");
  assert.doesNotMatch(src, /icon\("device-desktop"/, "the generic desktop monitor icon is replaced");
  assert.match(src, /m\.lastWake\?\.pointerFlown === true && wakeMark\("wake-last-mark"\)/, "the SkyWake mark stands beside a last wake only when the pointer flew");
  assert.doesNotMatch(src, /skywake-mouse|mouse-fly/i, "no mouse art on the Team screen");
});

test("the word Opensky is gone from every text the page shows", () => {
  for (const name of [...PAGES, ...SCRIPTS, ...SHEETS]) assert.doesNotMatch(text(name), /Opensky/, name);
});

test("the page sends the SkyWake requests the agreement names", () => {
  const src = text("chat.js");
  assert.match(src, /"stop-flight": \(\{ flight \}\) => act\("\/api\/chat\/skywake", \{ stop: flight \}/);
  assert.match(src, /"stop-all-flights": \(\) => act\("\/api\/chat\/skywake", \{ stop: "all" \}/);
  assert.match(src, /"skywake-own": \(el\) => act\("\/api\/chat\/skywake", \{ agent: el\.dataset\.agent, on: el\.checked \}/);
  assert.match(src, /wake: \(\{ agent \}\) => flyWake\(agent, \{ agent \}\)/);
  assert.match(src, /demo: \(\{ agent \}\) => flyWake\(agent, \{ agent, demo: true \}\)/);
  assert.match(src, /await act\("\/api\/chat\/wake", body, \{/);
  assert.doesNotMatch(src, /via Opensky/, "the toast never names Opensky");
});

test("the SkyWake card and flight lines do not move on their own", () => {
  const sheet = css("chat.css");
  for (const selector of [".skywake-flights {", ".flight {", ".flight-arrow {", ".wake-last,", ".wake-flight {"]) {
    const at = sheet.indexOf(selector);
    assert.ok(at >= 0, selector);
    const block = sheet.slice(at, sheet.indexOf("}", at));
    assert.doesNotMatch(block, /animation|transition/, selector);
  }
});

test("the SkyWake logo is an original mark, not borrowed brand art", () => {
  const logo = text("logos/skywake.svg");
  assert.match(logo, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 24 24"/, "a square 24 viewBox mark");
  assert.match(logo, /<title>SkyWake<\/title>/);
  assert.match(logo, /fill="#F7B844"/, "the sun is drawn in the mark's own amber");
  assert.doesNotMatch(logo, /gradient|filter|script|onload|href="http|url\(/i, "no gradients, filters, scripts or outside links");
  assert.ok(Buffer.byteLength(logo) < 1200, "small enough to ship with the page");
  assert.doesNotMatch(logo, /chatgpt|openai|grok|xai|opensky|nimwing|anthropic|claude/i, "does not copy another product's logo");
});

test("ticking a phase on a parallel track sends its track id", () => {
  const src = text("chat.js");
  assert.match(src, /"toggle-phase": \(\{ plan, phase, done, track \}\) => act\("\/api\/chat\/phase", \{ plan, phase, done: done === "true", \.\.\.\(track \? \{ track \} : \{\}\) \}\)/);
  const screens = text("chat-screens.js");
  assert.match(screens, /const onTrack = track && track !== "main" \? \{ track \} : \{\};/);
  assert.match(screens, /trackPlans\(ui, v\)/);
});

test("the wake line wraps in a narrow window, while the job line stays as it is", () => {
  const src = css("chat.css");
  const block = (selector) => new RegExp(`${selector.replaceAll(".", "\\.")} \\{([^}]*)\\}`).exec(src)?.[1] ?? "";
  for (const selector of [".member-name .wake-answer", ".member-name .wake-answer-help"]) {
    const rule = block(selector);
    assert.match(rule, /white-space: normal;/, `${selector} wraps onto a second line`);
    assert.match(rule, /overflow: visible;/, `${selector} is not clipped`);
    assert.match(rule, /text-overflow: clip;/, `${selector} has no ellipsis`);
  }
  assert.doesNotMatch(src, /^\.wake-answer(?:-help)? \{/m, "the selectors beat .member-name small");
  const job = /\.member-name small,\s*\.member-state \{([^}]*)\}/.exec(src)?.[1] ?? "";
  assert.match(job, /white-space: nowrap;/, "the job line above stays as it is");
});

test("Make it a task in the human room requires picking an IDE, and an empty role still shows You", () => {
  const src = text("chat.js");
  assert.match(src, /ui\.chat !== "everyone" && ui\.chat !== "human" && ui\.section === "chats"/, "the human room never auto-assigns a task to human");
  assert.match(src, /v\.human\?\.role \|\| "You"/, "an empty role falls back to You in the name list");
  assert.match(src, /problem: who \? null : "Pick who gets the task"/, "without a chosen IDE the task cannot be sent");
});

test("UE-02: one Everyone room, #chat/human alias, no card hijack, and explicit Reply", () => {
  const chat = text("chat.js");
  const draw = chat.match(/function drawBox\(\) \{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.match(draw, /const privateChat = isPrivateChat\(\);/, "drawBox resolves its own chat scope");
  assert.match(draw, /privateChat \? ask\?\.hint \?\?/, "only private chats show the pending question hint");
  assert.match(chat, /if \(a\.kind === "case"\) \{\s*ui\.mode = \{ how: "case", ask: a,/);
  assert.match(chat, /case: \(\) => \["\/api\/chat\/case", \{ case: plan\.ask\.case, text: words \}\]/);
  assert.match(chat, /what === "human" \? "everyone"/, "#chat/human redirects to Everyone");
  assert.match(chat, /ui\.chat !== "everyone" && ui\.chat !== "human" && ui\.section === "chats"/, "auto-assigned tasks never pick the human room");
  assert.match(chat, /"reply-ask": \(\{ ask: id \}\)/, "the explicit Reply button on an ask card is wired");
  assert.match(chat, /ask\?\.kind === "case" && ask\.about\.length && !named\.length && !said\.all && privateChat/, "open case cards do not hijack plain Everyone lines");
  assert.match(chat, /includes\(ask\?\.kind\) && privateChat \? ask\.from : null/, "open question cards do not hijack plain Everyone lines");

  const screens = text("chat-screens.js");
  assert.match(screens, /const \[everyone, \.\.\.ides\] = v\.chats;/, "the chat list has one Everyone room and no second You room");
  assert.match(screens, /if \(plan\.room\) return \[face\(\{ ide: "all" \}, "small"\), h\("span", null, "Everyone"\), missing\]/, "plan.room footer says Everyone only");
  assert.doesNotMatch(screens, /chat\.id === "human"/, "no leftover human room header");
});

test("the human has the Tabler user icon and a named face in the chat", () => {
  assert.match(text("icons.svg"), /<symbol id="user" viewBox="0 0 24 24">/, "the user icon is shipped");
  assert.match(text("chat-dom.js"), /icon\("user"\)/, "the human face uses it");
  assert.match(text("chat-screens.js"), /class: "you-head"/, "your own words show your face and name");
  assert.match(text("chat-screens.js"), /data-submit": "save-human"/, "Team has a page-only Human profile form");
  assert.match(text("home.js"), /face\(\{ ide: "human"/, "Home flow shows the human face");
});

test("on a narrow window the role badge and the availability badge do not overlap", () => {
  const src = css("chat.css");
  const media = /@media \(max-width: 560px\) \{([\s\S]*?)\n\}/.exec(src)?.[1] ?? "";
  assert.match(media, /\.member \.badge:has\(\+ \.availability-badge\) \{\s*align-self: start;/);
  assert.match(media, /\.member \.badge \+ \.availability-badge \{\s*align-self: end;/);
});

test("CM-03: the + menu guards on v.can, sends paths only, and never previews SVG or large images", () => {
  const src = text("chat.js");
  assert.match(src, /v\?\.can\?\.includes\("attachments"\)/, "the 5-item menu needs the hub's attachments capability");
  assert.match(src, /v\?\.can\?\.includes\("askFirst"\)/, "the 5-item menu needs the hub's askFirst capability");
  for (const label of ["Make it a task", "Ask me first", "Files & folders", "Project images", "Plugins & tools"]) {
    assert.ok(src.includes(label), `the + menu has ${label}`);
  }
  assert.match(src, /\/api\/chat\/files\?kind=\$\{kind\}&q=/, "file search passes the kind to the hub");
  assert.match(src, /lookForFiles\("", "all"\)/, "folder and file search asks for all kinds");
  assert.match(src, /lookForFiles\("", "image"\)/, "image search asks for images");
  assert.match(src, /const files = ui\.attachments\.map\(\(a\) => a\.path\)/, "the page sends only paths, never built attachment metadata");
  assert.match(src, /const askFirst = Boolean\(ui\.askFirst\)/, "askFirst is sent on chat and task posts");
  assert.match(src, /answer: \(\) => \["\/api\/chat", \{ text: words, chat, files, \.\.\.\(askFirst \? \{ askFirst: true \} : \{\}\)[\s\S]*?\}\]/, "Ask me first survives an open question card");
  assert.match(src, /"approve-ask-first":/, "approve-ask-first is wired");
  assert.match(src, /"withdraw-ask-first":/, "withdraw-ask-first is wired");
  assert.match(src, /"cancel-ask-first":/, "cancel-ask-first is wired");
  assert.match(src, /\/api\/chat\/allow/, "yes goes to /api/chat/allow");
  assert.match(src, /\/api\/chat\/withdraw/, "stop on a task withdraws");
  assert.match(src, /\/api\/chat\/cancel/, "stop on a message cancels");
  assert.match(src, /previewUrl/, "safe previews come from the hub's own previewUrl");
  assert.doesNotMatch(src, /blob:|data:image/, "no blob or data URLs");
});

test("CM-10: project image thumbnails are fixed 40x40 and the + menu speaks plain words", () => {
  const rule = /\.over-box \.row > \.thumb \{([^}]*)\}/.exec(css("chat.css"))?.[1];
  assert.ok(rule, "the dropdown image thumbnail has its own rule");
  assert.match(rule, /width:\s*40px;/);
  assert.match(rule, /height:\s*40px;/);
  assert.match(rule, /flex:\s*none;/);
  assert.match(rule, /object-fit:\s*cover;/);
  assert.match(rule, /border-radius:\s*var\(--r-chip\);/);
  const src = text("chat.js");
  assert.ok(src.includes("Pick files or folders from this project"), "Files & folders subtitle is plain words");
  assert.ok(src.includes("What your IDEs can use here. You can only look at this list."), "Plugins subtitle is plain words");
});

test("IM-03: second-track plan links, Plugins list focus, file picker states, and Tier 1 ship buttons", () => {
  const src = text("chat.js");
  const screens = text("chat-screens.js");
  const view = readFileSync(join(UI, "..", "..", "lib", "chat-view.mjs"), "utf8");

  assert.match(screens, /#tasks\/plan\/\$\{track\}\/\$\{id\}/, "track-aware plan hrefs");
  assert.match(view, /reviewTier === "tier1" && meta\.tier0\?\.passed === true/, "Tier 1 is recognized from delivery proof");
  assert.match(view, /"Ship as-is"/);
  assert.match(view, /"Ask for a code review"/);
  assert.match(view, /"Ask for changes"/);
  assert.match(src, /"code-review"/, "Ask for a code review has an action");
  assert.match(src, /over\.kind === "plugins" \? "list"/, "plugins panel is a list, not a listbox");
  assert.match(src, /role: "listitem", tabindex: "0"/, "plugin rows are focusable list items");
  assert.match(src, /querySelector\("\.plugin-row"\)\?\.focus\(\)/, "opening plugins moves focus into the panel");
  assert.match(src, /over\.loading/, "file picker tracks loading");
  assert.match(src, /over\.error/, "file picker tracks API errors");
  assert.match(src, /Looking for project/, "loading hint is shown");
  assert.match(src, /could not be read/, "API error is honest, not 'no match'");
});
