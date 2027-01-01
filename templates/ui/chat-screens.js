/**
 * What is on the page, from what the hub says (`v`) and where you are (`ui`).
 *
 * Every function here only returns elements. The words come from the hub, see
 * lib/chat-view.mjs; what a button does is in chat.js.
 */

import { face, h, icon, keep } from "./chat-dom.js";
import { draw, read, shorten } from "./chat-text.js";

const HUMAN = "human";
const STATE = { waiting: "circle-dashed", working: "progress", done: "circle-check", "needs-you": "alert-circle", stopped: "ban" };
export const state = (name, cls = "") => icon(STATE[name] ?? STATE.waiting, `is-${name} ${cls}`);

export const quiet = (act, say, data = {}, extra = {}) => h("button", { type: "button", class: "quiet", act, data, ...extra }, say);
const button = (act, say, data = {}, extra = {}) => h("button", { type: "button", class: "button", act, data, ...extra }, say);
/** The one thing to do here. */
const strong = (act, say, data = {}) => button(act, say, data, { class: "button strong" });
const badge = (say) => h("span", { class: "badge" }, say);
export const many = (n, word) => `${n.toLocaleString("en")} ${n === 1 ? word : `${word}s`}`;

// ── time ─────────────────────────────────────────────────────────────────────

const hour = new Intl.DateTimeFormat([], { hour: "2-digit", minute: "2-digit" });
const weekday = new Intl.DateTimeFormat("en", { weekday: "long", day: "numeric", month: "long" });
const date = new Intl.DateTimeFormat("en", { day: "numeric", month: "short" });
const full = new Intl.DateTimeFormat([], { dateStyle: "full", timeStyle: "short" });
const dayOf = (at) => new Date(at).toDateString();

export function daySay(at, now = Date.now()) {
  const day = dayOf(at);
  if (day === dayOf(now)) return "Today";
  if (day === dayOf(now - 24 * 3600_000)) return "Yesterday";
  return weekday.format(new Date(at));
}

export const clock = (at) => h("time", { datetime: at, title: full.format(new Date(at)) }, hour.format(new Date(at)));
const whenSay = (at) => (dayOf(at) === dayOf(Date.now()) ? hour : date).format(new Date(at));

// ── the strip and the list ───────────────────────────────────────────────────

export function strip(ui, v) {
  // Details is a page of its own, so from there the others are a way back.
  const homeHref = ui.section === "details" ? "/#home" : "#home";
  const nav = (id, say, pic, dot, href = `${ui.section === "details" ? "/" : ""}#${id}`) => h("a", { class: "nav", href, "aria-current": ui.section === id ? "page" : null }, h("span", null, icon(pic), dot && h("i", { class: "dot" })), say, dot && h("b", { class: "unseen" }, ", something needs you"));
  return [
    h(
      "a",
      {
        class: "mark",
        href: homeHref,
        "aria-current": ui.section === "home" ? "page" : null,
        "aria-label": "TheDelegator overview",
        title: v?.project ? `TheDelegator, ${v.project}` : "TheDelegator",
      },
      icon("arrows-split-2"),
    ),
    nav("chats", "Chats", "message-circle", v?.asks.length > 0 && ui.section !== "chats", ui.section === "details" ? "/#chat/everyone" : "#chat/everyone"),
    nav("tasks", "Tasks", "checklist"),
    nav("team", "Team", "users", Boolean(v?.team.notice) && ui.section !== "team"),
    nav("details", "Details", "activity", false, "/index.html"),
    h("span", { class: "gap" }),
    nav("settings", "Settings", "settings"),
  ];
}

const AWAKE = { working: "Working", listening: "Listening" };

/** How each wake mode is said in plain words. */
const WAKE_MODE_SAY = Object.freeze({ skywake: "SkyWake", "pure-code": "Code only", off: "Manual only" });

/** True when a member can be woken from the page: legacy wake, or any wake-up choice but Manual only. */
const canWakeMember = (m) => Boolean(m && (m.wakeMode ? m.wakeMode !== "off" : m.wake));

/** What the connection to one member looks like right now: listening, working, or how it is woken. */
function memberConnection(m) {
  if (m.state === "working") return { tier: "awake", say: "Working" };
  if (m.state === "listening") return { tier: "awake", say: "Listening" };
  const mode = m.wakeMode && WAKE_MODE_SAY[m.wakeMode];
  if (mode) return { tier: "polls", say: mode };
  return m.wake ? { tier: "polls", say: "Turn-end wake" } : { tier: "polls", say: "Poll-only" };
}

function memberMeta(m) {
  const parts = [];
  if (m.hookIde) parts.push(h("span", { class: "chip" }, h("span", null, m.hookIde)));
  if (m.model || m.running) {
    const both = m.model && m.running && m.model !== m.running;
    parts.push(h("span", { class: "member-model" }, both ? `asked ${m.model} · runs ${m.running}` : `runs ${m.running || m.model}`));
  }
  return parts.length ? h("span", { class: "member-meta" }, parts) : null;
}

/** Assigned folders, swarm workers, and REA connection on one member row. */
function memberTags(m) {
  const parts = [];
  for (const folder of m.assignedFolders) parts.push(h("span", { class: "chip" }, icon("folder"), h("span", null, folder)));
  for (const worker of m.swarmWorkers) parts.push(h("span", { class: "chip" }, icon("users"), h("span", null, worker)));
  parts.push(h("span", { class: `badge ${REA_MODE[m.reaMode] ?? ""}` }, m.reaMode));
  return parts.length ? h("span", { class: "member-tags" }, parts) : null;
}

const REA_MODE = { "Direct + engine": "is-done", "Engine gateway": "is-waiting", "Not installed": "is-stopped" };

function chatRow(ui, v, c) {
  const member = v.team.members.find((m) => m.name === c.id);
  const awake = AWAKE[member?.state] ? member.state : null;
  return h(
    "a",
    { class: c.unread > 0 ? "row fresh" : "row", key: c.id, href: `#chat/${c.id}`, "aria-current": ui.section === "chats" && ui.chat === c.id ? "true" : null, title: member ? `${c.show}: ${member.say}` : null },
    h("span", { class: `who ${awake ? `is-${awake}` : ""}`.trim() }, face(c.id === "everyone" ? { ide: "all" } : c)),
    h("span", { class: "row-name" }, c.show, c.needs && h("small", { class: "waits" }, c.needs.say), awake && h("b", { class: "unseen" }, `, ${AWAKE[awake].toLowerCase()}`)),
    c.role && h("small", null, c.role),
    c.needs ? h("i", { class: "dot" }) : c.unread > 0 && h("i", { class: "dot unread", title: `${c.unread} new` }, h("b", { class: "unseen" }, `${c.unread} new`)),
  );
}

export function chatList(ui, v) {
  if (ui.found) return found(ui, v);
  const waiting = v.chats.filter((c) => c.needs);
  const [everyone, ...ides] = v.chats;
  const rest = ides.filter((c) => !c.needs);
  return [
    waiting.length > 0 && h("p", { class: "group", key: "g-you" }, "Needs you"),
    waiting.map((c) => chatRow(ui, v, c)),
    !everyone.needs && chatRow(ui, v, everyone),
    rest.length > 0 && h("p", { class: "group", key: "g-ides" }, "IDEs"),
    rest.map((c) => chatRow(ui, v, c)),
  ];
}

function found(ui, v) {
  const { words, items } = ui.found;
  if (!items) return h("p", { class: "hint" }, "Looking…");
  if (!items.length) return h("p", { class: "hint" }, `Nothing says “${words}”.`);
  return items.map((m) =>
    h("a", { class: "row tall", key: m.id, href: `#chat/${m.chat}/${m.id}` }, h("span", { class: "who" }, face(v.people[m.by] ?? { show: m.show })), h("span", { class: "row-name" }, h("span", { class: "row-top" }, m.show, h("small", null, whenSay(m.at))), h("small", { class: "two" }, m.text))),
  );
}

const GROUPS = [["you", "Needs you"], ["open", "Open"], ["done", "Done"]];

const planHref = (id, track = "main") => (track && track !== "main" ? `#tasks/plan/${track}/${id}` : `#tasks/plan/${id}`);
const planKey = (id, track = "main") => (track && track !== "main" ? `plan:${track}/${id}` : `plan:${id}`);
const matches = (words, text) => words.every((w) => text.toLowerCase().includes(w));
const folderOpen = (ui, id) => !ui.shut?.has(id);

/** Resolve `#tasks/plan/<ide>` on the main track, or `#tasks/plan/<track>/<ide>` on a parallel track. */
export function planOf(task, v) {
  const id = String(task ?? "").startsWith("plan:") ? String(task).slice(5) : "";
  if (!id) return null;
  const plans = v?.plans ?? {};
  const [head, ...rest] = id.split("/");
  if (rest.length) {
    const track = head;
    const wanted = rest.join("/");
    const row = (plans.tracks ?? []).find((t) => (t.id ?? t.track) === track);
    if (!row) return null;
    if (wanted === "main" || wanted === "plan") return { plan: row.main, heading: "Track main plan", track, id: wanted };
    const member = (row.members ?? []).find((m) => (m.id ?? m.who) === wanted);
    return member ? { plan: member, heading: member.show ?? wanted, track, id: wanted } : null;
  }
  if (head === "main") return plans.main ? { plan: plans.main, heading: "Main Task", track: "main", id: "main" } : null;
  const member = (plans.members ?? []).find((m) => (m.id ?? m.who) === head);
  return member ? { plan: member, heading: member.show ?? head, track: "main", id: head } : null;
}

function planRow(ui, v, plan, hrefId) {
  const who = plan.who ? v.people[plan.who] : { show: "Main Task" };
  const member = plan.who ? v.team.members.find((m) => m.name === plan.who) : null;
  const model = member?.running || member?.model;
  const progress = plan.total ? `${plan.done} of ${plan.total} phases` : "No phases yet";
  return h("a", { class: "row tall", key: planKey(hrefId), href: planHref(hrefId), "aria-current": ui.task === planKey(hrefId) ? "true" : null }, h("span", { class: "who" }, plan.who ? face(who) : h("span", { class: "face plain" }, icon("checklist"))), h("span", { class: "row-name" }, h("span", { class: "two" }, plan.title || plan.show), h("small", null, progress, model && [" · ", h("span", { class: "badge" }, model)])));
}

function folderHead(ui, id, say) {
  const open = folderOpen(ui, id);
  return h("button", { type: "button", class: "folder", key: id, act: "toggle-folder", data: { folder: id }, "aria-expanded": String(open) }, icon(open ? "folder-open" : "folder"), h("span", null, say), icon("chevron-down", "turns"));
}

/** One SETTINGUP document: its title, an expandable preview, and a Copy button. */
function blueprintDoc(ui, doc) {
  const what = `blueprint:${doc.name}`;
  const open = opened(ui, what);
  return h(
    "section",
    { class: "blueprint-doc", key: doc.name },
    h(
      "button",
      {
        type: "button",
        class: "blueprint-head",
        act: "toggle",
        data: { what },
        "aria-expanded": String(open),
      },
      icon("file"),
      h("span", null, doc.title),
      h("small", null, doc.name),
      icon("chevron-down", "turns"),
    ),
    open && h("pre", { class: "blueprint-preview" }, doc.content),
    h("button", { type: "button", class: "button", act: "copy", data: { text: doc.content } }, icon("copy"), "Copy"),
  );
}

function blueprintDocs(ui, v) {
  return (v.blueprint.files ?? []).map((doc) => blueprintDoc(ui, doc));
}

/** In a live wave, show only working IDEs until the user asks for standby ones. */
function workingPlans(ui, plans, words = []) {
  const all = plans.members ?? [];
  const working = all.filter((p) => p.working);
  const standby = all.length - working.length;
  if (!working.length || words.length || !standby) return { members: all, toggle: null };
  const show = opened(ui, "plans:standby");
  return {
    members: show ? all : working,
    toggle: h("button", { type: "button", class: "quiet", act: "toggle", data: { what: "plans:standby" }, "aria-expanded": String(show) }, show ? "Hide standby IDEs" : `Show standby IDEs (${standby})`),
  };
}

export function taskList(ui, v) {
  const wanted = (ui.found?.words ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const plans = v.plans ?? { main: { id: "main", show: "Main Task", title: "", phases: [], done: 0, total: 0 }, members: [] };
  const main = matches(wanted, `${plans.main.show} ${plans.main.title} ${plans.main.detail} ${plans.main.prompt ?? ""}`) ? plans.main : null;
  const members = (plans.members ?? []).filter((p) => matches(wanted, `${p.show} ${p.title} ${p.detail} ${p.prompt ?? ""}`));
  const tasks = v.tasks.filter((t) => matches(wanted, `${t.id} ${t.title} ${t.show} ${t.text}`));
  if ((v.tasks.length || plans.main.total || members.some((p) => p.total)) && !main && !members.length && !tasks.length) return h("p", { class: "hint" }, `No task says “${ui.found.words}”.`);
  const shown = workingPlans(ui, { members }, wanted);
  const mainOpen = folderOpen(ui, "folder:main-task");
  const ideOpen = folderOpen(ui, "folder:ide-tasks");
  const blueprintOpen = folderOpen(ui, "folder:blueprint");
  return [
    v.blueprint?.exists && folderHead(ui, "folder:blueprint", "Project Blueprint"),
    v.blueprint?.exists && blueprintOpen && blueprintDocs(ui, v),
    folderHead(ui, "folder:main-task", "Main Task"),
    mainOpen && main && planRow(ui, v, main, "main"),
    folderHead(ui, "folder:ide-tasks", "IDE / Model Tasks"),
    ideOpen && shown.toggle,
    ideOpen && shown.members.map((p) => planRow(ui, v, p, p.id)),
    ...GROUPS.map(([id, say]) => {
      const mine = tasks.filter((t) => t.group === id);
      if (!mine.length) return null;
      return [
        h("p", { class: "group", key: `g-${id}` }, say),
        mine.map((t) => {
          const reviewer = t.reviewer && v.people[t.reviewer];
          const actor = t.nextActor && v.people[t.nextActor];
          return h("a", { class: "row tall", key: t.assignmentId, href: `#tasks/${t.id}`, "aria-current": ui.task === t.id ? "true" : null }, h("span", { class: "who" }, face(v.people[t.who])), h("span", { class: "row-name" }, h("span", { class: "two" }, t.title), h("small", null, t.id, " ", h("span", { class: `is-${t.state}` }, t.text), reviewer && h("span", null, ` · review ${reviewer.show}`), actor && h("span", null, ` · Next: ${actor.show}`))), t.caveats && h("p", { class: "hint" }, t.caveats.join(" · ")), t.isPreview && h("span", { class: "badge" }, "WIP preview · not approved"), t.commit && h("small", null, t.branch ? `into ${t.branch} @ ${t.commit}` : `commit ${t.commit}`));
        }),
      ];
    }),
  ];
}

function whenDone(p, v) {
  if (!p.done) return "Open";
  const who = p.doneBy ? (v.people[p.doneBy]?.show ?? p.doneBy) : null;
  return ["Done", who && `by ${who}`, p.doneModel, p.doneAt && clock(p.doneAt)].filter(Boolean).flatMap((part, i) => (i ? [" · ", part] : [part]));
}

function phaseList(plan, v, track = null) {
  if (!plan.total) return h("p", { class: "hint" }, "The delegator hasn't written this plan yet.");
  const which = plan.id === "main" || !plan.who ? "main" : plan.id;
  const onTrack = track && track !== "main" ? { track } : {};
  return h(
    "ol",
    { class: "phases" },
    plan.phases.map((p) =>
      h(
        "li",
        { key: p.id, class: p.done ? "done" : null },
        h("button", { type: "button", class: "phase-toggle", act: "toggle-phase", data: { plan: which, phase: p.id, done: String(!p.done), ...onTrack }, role: "checkbox", "aria-checked": String(Boolean(p.done)), "aria-label": p.done ? `Mark ${p.text} as open` : `Mark ${p.text} as done` }, icon(p.done ? "circle-check" : "circle-dashed", p.done ? "is-done" : "is-waiting")),
        h("span", null, p.text),
        h("small", null, whenDone(p, v)),
      ),
    ),
  );
}

function promptCard(ui, plan, track = null) {
  const text = String(plan.prompt || plan.detail || "").trim();
  if (!text) return null;
  const what = track && track !== "main" ? `prompt:${track}:${plan.id}` : `prompt:${plan.id}`;
  const open = ui.open.has(what);
  return h(
    "div",
    { class: "prompt-card" },
    h(
      "div",
      { class: "prompt-head" },
      h("button", { type: "button", class: "quiet", act: "toggle", data: { what }, "aria-expanded": String(open) }, "Personal Prompt", icon("chevron-down", "turns")),
      h("button", { type: "button", class: "button", act: "copy", data: { text } }, icon("copy"), "Copy prompt"),
    ),
    open && h("pre", { class: "prompt-text" }, text),
  );
}

/** Per-IDE plan completion from the forecast, with plan counts as a fallback. */
export function planDone(v, row = {}, forecast = null) {
  const perIde = Array.isArray((forecast ?? v?.plans?.forecast)?.perIde) ? (forecast ?? v.plans.forecast).perIde : [];
  const who = String(row.who ?? row.id ?? "").trim().toLowerCase();
  const found = who ? perIde.find((p) => String(p?.who ?? p?.id ?? "").trim().toLowerCase() === who) : null;
  if (found && typeof found.complete === "boolean") return found.complete;
  const done = Number(found?.done ?? row.done ?? 0);
  const total = Number(found?.total ?? row.total ?? 0);
  return total > 0 && done === total;
}

/** The green Done badge for a finished personal plan; empty and standby plans stay hidden. */
export function doneBadge(v, row, forecast = null) {
  return planDone(v, row, forecast) ? h("span", { class: "badge done-badge" }, "Done") : null;
}

function onePlan(ui, v, plan, heading, { track = null, forecast = null } = {}) {
  const member = plan.who ? v.team.members.find((m) => m.name === plan.who) : null;
  const model = member?.running || member?.model;
  const prompt = String(plan.prompt || "").trim();
  const detail = String(plan.detail || "").trim();
  const onTrack = track && track !== "main" ? track : null;
  const done = plan.id !== "main" ? doneBadge(v, { who: plan.who, id: plan.id, done: plan.done, total: plan.total }, forecast) : null;
  const who = plan.id !== "main" ? String(plan.who ?? plan.id ?? "").trim().toLowerCase() : "";
  const data = { ...(done && who ? { doneFor: who } : {}), ...(onTrack ? { track: onTrack } : {}) };
  return h(
    "section",
    { class: "plan-card", key: plan.id, ...(Object.keys(data).length ? { data } : {}) },
    h("h2", null, heading, model && h("span", { class: "badge" }, model), done),
    onTrack && h("a", { class: "plan-open", href: planHref(plan.id ?? plan.who ?? "main", onTrack), "aria-label": `Open ${heading}` }, "Open"),
    plan.title && h("p", { class: "plan-title" }, plan.title),
    detail && prompt && detail !== prompt && h("p", { class: "plan-detail" }, plan.detail),
    plan.id === "main" && !onTrack && v.plans?.forecast && thermometerCard(ui, v),
    phaseList(plan, v, onTrack),
    promptCard(ui, plan, onTrack),
  );
}

/** Tracks other than the primary one, with their plans and prompts: the open active track first, finished ones last. */
function trackPlans(ui, v) {
  const tracks = (Array.isArray(v?.plans?.tracks) ? v.plans.tracks : []).filter((t) => t && t.id !== "main" && t.track !== "main");
  const hasContent = (t) => Number(t.total ?? t.main?.total ?? 0) > 0 || Boolean(String(t.main?.title ?? t.title ?? "").trim()) || (t.members ?? []).some((m) => Number(m.total ?? 0) > 0 || Boolean(String(m.title ?? "").trim()));
  const rank = (t) => (t.active && !t.complete ? 0 : t.complete ? 2 : 1);
  return tracks
    .map((track, index) => ({ track, index }))
    .filter(({ track }) => hasContent(track))
    .sort((a, b) => rank(a.track) - rank(b.track) || a.index - b.index)
    .map(({ track }) => {
      const id = track.id ?? track.track;
      const forecast = track.forecast ?? track.planForecast ?? null;
      const title = id === "second" ? "Parallel track" : `${id} track`;
      const mainPlan = track.main ?? { id: "main", show: "Main plan", title: track.title ?? "", detail: track.detail ?? "", phases: track.phases ?? [], done: track.done ?? 0, total: track.total ?? 0, prompt: track.prompt ?? "" };
      const members = (track.members ?? []).filter((m) => Number(m.total ?? 0) > 0 || Boolean(String(m.title ?? "").trim()));
      const complete = Boolean(track.complete ?? (Number(track.total ?? mainPlan.total ?? 0) > 0 && Number(track.done ?? mainPlan.done ?? 0) === Number(track.total ?? mainPlan.total ?? 0)));
      return h(
        "section",
        { class: "track-plans", key: `track:${id}`, data: { track: id, open: complete ? "false" : "true" } },
        h("div", { class: "track-plans-head" }, h("h2", { class: "plans-each" }, title), track.leaderShow && h("span", { class: "badge" }, `Leader: ${track.leaderShow}`), complete && h("span", { class: "badge done-badge" }, "Done")),
        onePlan(ui, v, mainPlan, "Track main plan", { track: id, forecast }),
        members.length > 0 && h("h3", { class: "plans-each" }, "IDE plans on this track"),
        ...members.map((m) => onePlan(ui, v, m, m.show, { track: id, forecast })),
      );
    });
}

// ── execution thermometer ────────────────────────────────────────────────

/** Format milliseconds into a human duration, or null when there is none. */
function formatDuration(ms) {
  if (ms == null) return null;
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds}s`);
  return parts.join(" ");
}

/** One thermometer bar: the `value` attribute sets the fill, no inline styles. */
function thermometerBar(percent, thin, done) {
  return h("progress", {
    class: `thermometer-bar ${thin ? "thermometer-bar--thin" : ""} ${done ? "is-done" : ""}`.trim(),
    value: Math.min(100, Math.max(0, Math.round(percent))),
    max: 100,
  });
}

/** The execution thermometer card on the Tasks Main Plan card. */
function thermometerCard(ui, v) {
  const forecast = v.plans?.forecast;
  if (!forecast) return null;
  const mercuryDone = Number(forecast.mercuryDone ?? 0);
  const mercuryTotal = Number(forecast.mercuryTotal ?? 0);
  const mercuryPercent = Number(forecast.mercuryPercent ?? 0);
  const verifiedDone = Number(forecast.verifiedDone ?? 0);
  const verifiedTotal = Number(forecast.verifiedTotal ?? 0);
  const verifiedPercent = Number(forecast.verifiedPercent ?? 0);
  const perIde = (Array.isArray(forecast.perIde) ? forecast.perIde : []).filter((ide) => !ide.standby && Number(ide.total) > 0);
  const mainPlan = v.plans?.main;

  const rows = [];
  rows.push(
    h("h3", null, "Execution mercury"),
    h("div", { class: "thermometer-row" },
      h("span", { class: "thermometer-label" }, "Execution"),
      thermometerBar(mercuryPercent, false, mercuryPercent === 100),
      h("span", { class: "thermometer-percent" }, `${mercuryPercent}%`),
    ),
    h("span", { class: "thermometer-caption" }, `${mercuryDone} of ${mercuryTotal} IDE phases`),
    h("div", { class: "thermometer-row" },
      h("span", { class: "thermometer-label" }, "Verified Main Plan"),
      thermometerBar(verifiedPercent, true, verifiedPercent === 100),
      h("span", { class: "thermometer-percent" }, `${verifiedPercent}%`),
    ),
    h("span", { class: "thermometer-caption" }, `${verifiedDone} of ${verifiedTotal} main phases lead-checked`),
  );

  if (mainPlan?.phases?.length) {
    rows.push(
      h("h3", null, "Main Plan phases"),
      h("div", { class: "phase-timeline" },
        mainPlan.phases.map((p) => h("span", {
          class: `phase-segment ${p.done ? "is-done" : "is-waiting"}`,
          title: p.text,
        })),
      ),
      h("span", { class: "thermometer-caption" }, "Segments filled when the lead checks them."),
    );
  }

  if (forecast.diverged || forecast.reviewPending) {
    rows.push(h("p", { class: "thermometer-note" },
      `Execution is at ${mercuryPercent}% while Main Plan is at ${verifiedPercent}% — lead review is pending.`));
  }
  rows.push(h("p", { class: "thermometer-note" },
    "Phase percent reflects plan checkboxes, not remote Git integration."));

  if (perIde.length > 0) {
    const ideRows = perIde.map((ide) => {
      const member = v.team.members.find((m) => m.name === ide.who);
      const who = String(ide.who ?? ide.id ?? "").trim().toLowerCase();
      const done = doneBadge(v, ide);
      return h("li", { class: "per-ide-row", ...(done && who ? { data: { doneFor: who } } : {}) },
        member ? face(member, "small") : face({ ide: null, show: ide.show }, "small"),
        h("span", { class: "per-ide-name" }, ide.show),
        done,
        h("span", { class: "per-ide-status" },
          thermometerBar(ide.percent, true, ide.percent === 100),
          ` ${ide.done} of ${ide.total}`),
        ide.currentOpenPhase ? h("span", { class: "per-ide-phase" }, `Open: ${ide.currentOpenPhase.text}`) : h("span", { class: "per-ide-phase" }, "All phases done"),
        ide.lastDoneAt ? h("span", { class: "per-ide-last" }, `Done ${formatDuration(Date.now() - Date.parse(ide.lastDoneAt))} ago`) : null,
        ide.standby && h("span", { class: "badge" }, "Standby"),
      );
    });
    rows.push(
      h("h3", null, "Per IDE"),
      h("ul", { class: "per-ide-thermometers" }, ...ideRows),
    );
  }

  const estimates = [];
  if (forecast.elapsedMs != null) {
    estimates.push(h("p", { class: "thermometer-estimate" }, `Elapsed: ${formatDuration(forecast.elapsedMs)}`));
  }
  if (forecast.remainingMs != null) {
    estimates.push(h("p", { class: "thermometer-estimate" }, `Time left (estimate): ${formatDuration(forecast.remainingMs)}`));
  } else {
    estimates.push(h("p", { class: "thermometer-estimate" }, "Time left (estimate): Not enough data yet"));
  }
  if (forecast.coverage === "none") {
    estimates.push(h("p", { class: "thermometer-estimate" }, "Tokens: No usage data yet"));
  } else {
    const tokenNote = forecast.coverage === "partial" ? " (partial coverage)" : "";
    const forecastLabel = forecast.tokensForecast != null ? `${forecast.tokensForecast.toLocaleString()} estimate` : "no forecast yet";
    estimates.push(h("p", { class: "thermometer-estimate" }, `Tokens: ${(forecast.tokensSpent ?? 0).toLocaleString()} spent · ${forecastLabel}${tokenNote}`));
  }
  rows.push(h("h3", null, "Estimates"), ...estimates);

  return h("section", { class: "card thermometer-card" }, ...rows);
}

/** Active parallel tracks: leader badge, Execution mercury, Main Plan overlay and Done. */
export function parallelTracks(v, { compact = false } = {}) {
  const tracks = (Array.isArray(v?.plans?.tracks) ? v.plans.tracks : []).filter((t) => t?.active);
  if (!tracks.length) return null;
  return h(
    "div",
    { class: compact ? "home-tracks" : "parallel-tracks" },
    ...tracks.map((track) => {
      const forecast = track.forecast ?? track.planForecast ?? null;
      const mercuryPercent = Number(forecast?.mercuryPercent ?? 0);
      const verifiedPercent = Number(forecast?.verifiedPercent ?? 0);
      const total = Number(track.total ?? 0);
      const done = Number(track.done ?? 0);
      const complete = Boolean(track.complete ?? (total > 0 && done === total));
      const badgeDone = complete ? h("span", { class: "badge done-badge", ...(track.leader ? { data: { doneFor: track.leader } } : {}) }, "Done") : null;
      const title = track.id === "main" ? "Main track" : track.id === "second" ? "Parallel track" : `${track.id} track`;
      return h(
        "section",
        { class: `card track-card ${compact ? "track-card--compact" : ""}`.trim(), key: track.id },
        h("div", { class: "track-head" },
          h("h3", null, title),
          track.leaderShow && h("span", { class: "badge" }, `Leader: ${track.leaderShow}`),
          badgeDone,
        ),
        h("div", { class: "track-thermometers" },
          h("div", { class: "thermometer-row" },
            h("span", { class: "thermometer-label" }, "Execution mercury"),
            thermometerBar(mercuryPercent, false, mercuryPercent === 100),
            h("span", { class: "thermometer-percent" }, `${mercuryPercent}%`),
          ),
          h("span", { class: "thermometer-caption" }, `${Number(forecast?.mercuryDone ?? 0)} of ${Number(forecast?.mercuryTotal ?? 0)} IDE phases`),
          h("div", { class: "thermometer-row" },
            h("span", { class: "thermometer-label" }, "Main Plan overlay"),
            thermometerBar(verifiedPercent, true, verifiedPercent === 100),
            h("span", { class: "thermometer-percent" }, `${verifiedPercent}%`),
          ),
          h("span", { class: "thermometer-caption" }, `${Number(forecast?.verifiedDone ?? 0)} of ${Number(forecast?.verifiedTotal ?? 0)} main phases lead-checked`),
        ),
        !compact && (forecast?.perIde ?? []).filter((ide) => !ide.standby && Number(ide.total) > 0).length > 0 && h("ul", { class: "per-ide-thermometers" },
          ...forecast.perIde.filter((ide) => !ide.standby && Number(ide.total) > 0).map((ide) => {
            const who = String(ide.who ?? ide.id ?? "").trim().toLowerCase();
            const ideDone = doneBadge(v, ide);
            return h("li", { class: "per-ide-row", ...(ideDone && who ? { data: { doneFor: who } } : {}) },
              h("span", { class: "per-ide-name" }, ide.show),
              ideDone,
              h("span", { class: "per-ide-status" }, thermometerBar(Number(ide.percent ?? 0), true, Number(ide.percent ?? 0) === 100), ` ${ide.done} of ${ide.total}`),
            );
          }),
        ),
      );
    }),
  );
}

/** The main plan, or one IDE's plan. With overview, both sections together. */
export function planTalk(ui, v, { overview = false } = {}) {
  const plans = v.plans ?? { main: { id: "main", show: "Main Task", title: "", detail: "", phases: [], done: 0, total: 0 }, members: [] };
  if (overview) {
    const shown = workingPlans(ui, plans);
    return h("div", { class: "plans", key: "plans" }, onePlan(ui, v, plans.main, "Main Task"), parallelTracks(v), ...trackPlans(ui, v), h("h2", { class: "plans-each" }, "IDE / Model Tasks"), shown.toggle, ...(shown.members.length ? shown.members.map((p) => onePlan(ui, v, p, p.show)) : [h("p", { class: "hint" }, "Add the IDEs on the Team screen. Then the delegator writes a plan for each one.")]), v.tasks.length > 0 && h("button", { type: "button", class: "button only-narrow", act: "menu" }, "Show the tasks"));
  }
  const found = planOf(ui.task, v);
  if (!found) return h("div", { class: "nothing", key: "no-plan" }, h("h2", null, "There is no such plan"), h("p", null, "Pick the main plan or one IDE."));
  return h("div", { class: "plans", key: planKey(found.id, found.track) }, onePlan(ui, v, found.plan, found.heading, { track: found.track === "main" ? null : found.track }));
}

// ── the list of Details ──────────────────────────────────────────────────────

/** What Details shows. Tokens is a page of its own with the same frame, so from there the others are a way back. */
export const VIEWS = [["board", "Board", "layout-kanban"], ["messages", "Messages", "messages"], ["numbers", "Numbers", "chart-bar"], ["plan", "Plan", "notes"]];

function folderSay(f) {
  if (f.missing) return "Its folder isn't there";
  if (!f.branch) return "Not in git";
  return [f.changed > 0 && `${f.changed} changed`, f.ahead > 0 && many(f.ahead, "commit"), f.branch].filter(Boolean).join(", ");
}

/** `all` is what the hub says about Details, null until it has answered. `person` gives the name and the logo of an IDE. */
export function detailsList(ui, all, person) {
  const at = ui.view === "tokens" ? "/index.html" : "";
  const count = all ? { board: all.tasks.filter((t) => t.column !== "done").length, messages: all.messages } : {};
  const folders = all?.folders ?? [];
  const row = (id, href, here, pic, ...name) => h("a", { class: "row", key: id, href, "aria-current": here ? "page" : null }, pic, h("span", { class: "row-name" }, name), count[id] > 0 && h("small", null, count[id].toLocaleString("en")));
  const drawn = (pic) => h("span", { class: "pic" }, pic);
  return [
    VIEWS.map(([id, say, pic]) => row(id, `${at}#${id}`, ui.view === id, drawn(icon(pic)), say)),
    row("tokens", "/tokens.html", ui.view === "tokens", drawn(icon("coins")), "Tokens"),
    folders.length > 0 && h("p", { class: "group", key: "folders" }, "What each IDE changed"),
    folders.map((f) => row(`folder-${f.name}`, `${at}#folder/${f.name}`, ui.view === "folder" && ui.who === f.name, h("span", { class: "who" }, face(person(f.name))), person(f.name).show, h("small", null, folderSay(f)))),
  ];
}

// ── the conversation ─────────────────────────────────────────────────────────

const opened = (ui, what) => ui.open.has(what);
const toggle = (what, say, open, extra = {}) => quiet("toggle", say, { what }, { "aria-expanded": String(open), ...extra });

function words(ui, id, text) {
  if (!text) return null;
  const blocks = read(text);
  const what = `text:${id}`;
  const short = shorten(blocks);
  const open = opened(ui, what);
  return h("div", { class: "text" }, draw(short && !open ? short : blocks, ui.find), short && toggle(what, open ? "Show less" : "Show all of it", open));
}

/** What an IDE looked at before it answered: one line, the rest behind it. */
function checked(ui, item) {
  const c = item.checked;
  if (!c) return null;
  const what = `check:${item.id}`;
  const open = opened(ui, what);
  return [
    h("button", { type: "button", class: "step", act: "toggle", data: { what }, "aria-expanded": String(open) }, icon("tool"), h("span", null, c.say), c.tools.map((t) => h("span", { class: "chip" }, h("span", null, t))), icon("chevron-down", "turns")),
    open && h("dl", { class: "steps" }, c.lines.map((l) => h("div", null, h("dt", null, l.name), h("dd", null, l.text)))),
  ];
}

/** What can be done about a request that waits: wake Codex, let a stopped IDE go on, or take its task back. */
function stateActs(ui, v, st) {
  const member = v.team.members.find((m) => m.name === st.who);
  return [stateAct(v, st, member), st.open && ui.task === st.taskId && quiet("withdraw", "Take it back", { task: st.taskId, agent: st.who })];
}

function stateAct(v, st, member) {
  if (st.state === "stopped" && member?.held) return quiet("go-on", "Let it go on", { agent: st.who });
  if (st.state === "waiting" && canWakeMember(member) && ["idle", "closed", "unknown"].includes(member.state)) return quiet("wake", "Wake it", { agent: st.who });
  return null;
}

function statesCard(ui, v, item) {
  return h(
    "ul",
    { class: "card states" },
    item.states.map((st) =>
      h(
        "li",
        { key: st.who },
        face(v.people[st.who], "small"),
        h("b", null, st.show),
        h("div", { class: "state" }, state(st.state), h("span", { class: `is-${st.state}` }, st.text), (st.detail || st.taskId) && h("small", null, st.detail, st.detail && st.taskId && ui.task !== st.taskId && ". ", st.taskId && ui.task !== st.taskId && h("a", { href: `#tasks/${st.taskId}` }, `Open ${st.taskId}`)), stateActs(ui, v, st)),
      ),
    ),
  );
}

function stateLine(ui, v, item) {
  const [st] = item.states;
  const waits = item.kind === "you" && ["waiting", "working"].includes(st.state) && !st.taskId;
  return h("div", { class: "under" }, state(st.state), h("span", { title: st.detail || null }, st.say), st.taskId && ui.task !== st.taskId && h("a", { href: `#tasks/${st.taskId}` }, `Open ${st.taskId}`), stateActs(ui, v, st), waits && quiet("cancel", "No longer needed", { id: item.id }), st.why && h("small", { class: "why" }, /[.!?…]$/.test(st.why) ? st.why : `${st.why}.`));
}

const states = (ui, v, item) => (!item.states.length ? null : item.states.length > 1 ? statesCard(ui, v, item) : stateLine(ui, v, item));

function delivery(ui, item) {
  const d = item.delivery;
  if (!d) return null;
  return h(
    "div",
    { class: "card delivery" },
    ui.task !== d.taskId && h("p", { class: "delivery-title" }, h("a", { href: `#tasks/${d.taskId}` }, d.title), h("small", null, d.taskId)),
    d.tests && h("p", { class: "fact" }, state(d.tests.ok ? "done" : "stopped"), h("span", null, d.tests.say, d.tests.command && [" with ", h("code", null, d.tests.command)])),
    d.untested && h("p", { class: "fact" }, icon("info-circle"), h("span", null, `Not tested: ${d.untested}`)),
    h("p", { class: "fact" }, state(d.state), h("span", null, d.text)),
    h("p", { class: "acts" }, d.commit && button("changes", "See what changed", { id: d.id }), !d.yours && d.state === "waiting" && d.commit && quiet("review", "Review it yourself", { id: d.id })),
  );
}

const files = (list) => list?.length > 0 && h("p", { class: "files" }, list.map((f) => h("span", { class: "chip" }, icon("file"), h("span", null, f))));

const SAFE_PREVIEW = /^\/api\/chat\/preview\?/;
const RASTER = /\.(?:png|jpe?g|webp|gif)$/i;
const safePreviewOf = (a) => typeof a?.previewUrl === "string" && SAFE_PREVIEW.test(a.previewUrl) && RASTER.test(a.path ?? "") && Number(a.size) <= 5 * 1024 * 1024;

/** A path, a folder with its file count, or a safe same-origin raster thumbnail. Never an <img> for SVG or HTML. */
const attachmentChip = (a, removable = false) => {
  const path = String(a.path ?? "");
  const folder = a.kind === "folder";
  const count = Number(a.fileCount);
  const label = folder ? `${path}/${count > 0 ? ` (${count} ${count === 1 ? "file" : "files"})` : ""}` : (a.name || path);
  return h("span", { class: "chip with attach", key: `attach:${path}:${a.kind ?? ""}` },
    safePreviewOf(a) ? h("img", { class: "thumb", src: a.previewUrl, alt: "" }) : icon(folder ? "folder" : a.kind === "image" ? "photo" : "file"),
    h("span", null, label),
    removable && h("button", { type: "button", act: "drop-file", data: { file: path }, "aria-label": `Take away: ${label}` }, icon("x")));
};
const attachments = (list) => list?.length > 0 && h("p", { class: "files" }, list.map((a) => attachmentChip(a)));
/** POST /api/chat keeps legacy metadata.files alongside metadata.attachments; never draw the same path twice. */
const unattachedFiles = (item) => (item.files ?? []).filter((f) => !(item.attachments ?? []).some((a) => a.path === f));
const quote = (q) => q && h("a", { class: "quote", href: "#", act: "show", data: { id: q.id } }, h("b", null, q.by), " ", q.text);

function yours(ui, v, item) {
  const { verdict } = item;
  const person = { ide: "human", ...(v.people?.human ?? v.human ?? { show: "You" }) };
  return h(
    "article",
    { class: "you", key: item.id, id: item.id },
    item.label && h("p", { class: "over" }, `${item.label}${item.to.length ? ` for ${item.to.join(" and ")}` : ""}`),
    quote(item.quote),
    h("div", { class: "you-head" }, face(person, "small"), h("b", null, person.show), h("small", null, clock(item.at))),
    h("div", { class: "bubble", title: full.format(new Date(item.at)) }, item.text ? words(ui, item.id, item.text) : verdict?.say, files(unattachedFiles(item)), attachments(item.attachments)),
    verdict && item.text && h("p", { class: "under" }, state(verdict.accepted ? "done" : "needs-you"), verdict.say),
    states(ui, v, item),
  );
}

function theirs(ui, v, item, joined) {
  const { show } = v.people[item.by] ?? { show: item.by };
  return h(
    "article",
    { class: `said ${joined ? "joined" : ""}`.trim(), key: item.id, id: item.id },
    joined ? h("span") : face(v.people[item.by]),
    h(
      "div",
      null,
      h("h3", { class: joined ? "unseen" : null }, show, " ", h("small", null, clock(item.at), item.to.length > 0 && ` to ${item.to.join(" and ")}`), item.label && !(ui.task && item.label === `Task ${ui.task}`) && badge(item.label)),
      quote(item.quote),
      words(ui, item.id, item.text),
      item.answered && h("p", { class: "under" }, state("done"), h("span", null, `You answered: ${item.answered}`)),
      item.verdict && h("p", { class: "fact" }, state(item.verdict.accepted ? "done" : "needs-you"), h("span", null, item.verdict.say)),
      checked(ui, item),
      files(unattachedFiles(item)),
      attachments(item.attachments),
      delivery(ui, item),
      states(ui, v, item),
      h("button", { type: "button", class: "icon-button reply", act: "reply", data: { id: item.id }, title: `Reply to ${show}`, "aria-label": `Reply to ${show}` }, icon("arrow-back-up")),
    ),
  );
}

const noteLine = (ui, item) => h("p", { class: "note", key: item.id, id: item.id }, icon(item.note.icon, item.note.tone === "plain" ? "" : `is-${item.note.tone}`), h("span", { title: full.format(new Date(item.at)) }, draw(read(item.text), ui.find)));

/** More than two of the program's lines in a row are one line until you open them. */
function notes(ui, group) {
  if (group.length < 3) return group.map((n) => noteLine(ui, n));
  const what = `notes:${group[0].id}`;
  const open = opened(ui, what);
  const last = group.at(-1);
  return [
    h("p", { class: "note", key: what }, icon("info-circle"), h("span", null, toggle(what, open ? "Hide the notices" : `${group.length} notices`, open), !open && ` The last one: ${last.text}`)),
    open && group.map((n) => noteLine(ui, n)),
  ];
}

const TOGETHER_MS = 5 * 60_000;

/** What you see of the conversation: everything, or only what you wrote and what came of it. */
const wanted = (ui, item) => ui.activity !== "results" || (item.kind === "note" ? item.note.tone !== "plain" : item.result);

export function talk(ui, v) {
  const items = v.items.filter((i) => wanted(ui, i));
  const out = [];
  // Besides itself, a message shows names, and what its IDEs do now when it waits for them.
  const names = JSON.stringify(v.people);
  const doing = JSON.stringify(v.team.members.map((m) => [m.name, m.state, m.held, m.wake, m.wakeMode, m.skywakeOwn, m.lastWake?.state, m.lastWake?.at, m.lastFlight?.at]));
  if (v.more) out.push(h("p", { class: "earlier", key: "earlier" }, button("earlier", "Show earlier messages")));
  let day = null;
  let before = null;
  let fresh = false;
  for (let n = 0; n < items.length; n++) {
    const item = items[n];
    if (dayOf(item.at) !== day) {
      day = dayOf(item.at);
      before = null;
      out.push(h("p", { class: "day", key: `day-${day}` }, daySay(item.at)));
    }
    if (!fresh && ui.newFrom && item.at > ui.newFrom && item.kind === "ide") {
      fresh = true;
      before = null;
      out.push(h("p", { class: "new", key: "new" }, "New"));
    }
    if (item.kind === "note") {
      const group = [item];
      while (items[n + 1]?.kind === "note" && dayOf(items[n + 1].at) === day) group.push(items[++n]);
      out.push(...notes(ui, group));
      before = null;
      continue;
    }
    const joined = item.kind === "ide" && before?.by === item.by && Date.parse(item.at) - Date.parse(before.at) < TOGETHER_MS && !item.to.length && !item.label && !item.quote && !item.verdict && !item.replyTo;
    const parts = [item, joined, ui.task, names, item.states.length ? doing : "", Boolean(item.replyTo), [...ui.open].filter((what) => what.endsWith(item.id))];
    out.push(keep(item.id, parts, () => (item.kind === "you" ? yours(ui, v, item) : theirs(ui, v, item, joined))));
    before = item;
  }
  if (!items.length) out.push(nothing(ui, v));
  return out;
}

function nothing(ui, v) {
  const say =
    ui.section === "tasks"
      ? ["Nothing was said about this task yet", ""]
      : v.items.length
        ? ["Only results are shown", "Nothing here is a result yet. Settings shows all activity again."]
        : ui.chat !== "everyone"
          ? [`Write to ${v.chat.show}`, "Only this IDE answers here. What the whole team should know goes in Everyone."]
          : !v.team.members.length
            ? ["Add your IDEs first", "Then you write here, and they answer."]
            : ["Write to your team", "Write here and everyone reads it. Name an IDE with @ to ask it directly, or @all to ask each one."];
  return h("div", { class: "nothing", key: "nothing" }, h("h2", null, say[0]), say[1] && h("p", null, say[1]), !v.team.members.length && h("a", { class: "button strong", href: "#team" }, "Open the team"), v.team.members.length > 0 && !v.team.lead && ui.chat === "everyone" && !v.items.length && h("a", { class: "button", href: "#team" }, "Choose a delegator"));
}

// ── the header ───────────────────────────────────────────────────────────────

export const menuButton = () => h("button", { type: "button", class: "icon-button only-narrow", act: "menu", "aria-label": "Open the menu", "aria-expanded": String(document.body.classList.contains("menu")), "aria-controls": "side-left" }, icon("menu-2"));
export const lookButton = (ui) => h("button", { type: "button", class: "icon-button", act: "look", "aria-label": ui.dark ? "Switch to light" : "Switch to dark", title: ui.dark ? "Light" : "Dark" }, icon(ui.dark ? "sun" : "moon"));

export function head(ui, v) {
  if (ui.section === "tasks") {
    if (ui.task?.startsWith("plan:")) {
      const found = planOf(ui.task, v);
      const plan = found?.plan;
      return [menuButton(), found?.id !== "main" && plan?.who ? face(v.people[plan.who]) : h("span", { class: "face plain" }, icon("checklist")), h("h1", null, found?.heading ?? "Plan"), h("span", { class: "sub", title: plan?.title }, plan?.title ?? ""), lookButton(ui)];
    }
    const task = v.tasks.find((t) => t.id === ui.task);
    if (!task) return [menuButton(), h("h1", null, "Tasks"), h("span", { class: "sub" }, v.plans?.main?.title ?? ""), lookButton(ui)];
    return [menuButton(), face(v.people[task.who]), h("h1", null, task.id), h("span", { class: "sub", title: task.title }, task.title), lookButton(ui)];
  }
  const { chat } = v;
  const member = v.team.members.find((m) => m.name === chat.id);
  return [
    menuButton(),
    face(member ?? { ide: "all" }),
    h("h1", null, chat.show),
    h("span", { class: "sub", title: chat.sub }, chat.sub),
    member?.held && quiet("go-on", "Let it go on", { agent: member.name }),
    canWakeMember(member) && !["working", "listening"].includes(member.state) && quiet("wake", "Wake it", { agent: member.name }),
    lookButton(ui),
  ];
}

// ── what waits for you ───────────────────────────────────────────────────────

export function askCard(ui, v, asks, n) {
  const a = asks[n];
  if (!a) return null;
  // "Codex asks you": the name first, then what it wants.
  const by = a.title.startsWith(`${a.show} `) ? a.show : "";
  // The task is a link where its name stands. Nothing of the title gets lost, whatever a task is called.
  const at = a.taskId ? a.title.indexOf(a.taskId, by.length) : -1;
  const [before, after] = at < 0 ? [a.title.slice(by.length), null] : [a.title.slice(by.length, at), a.title.slice(at + a.taskId.length)];
  const task = a.taskId && (ui.task === a.taskId ? (after === null ? null : a.taskId) : h("a", { href: `#tasks/${a.taskId}` }, a.taskId));
  const choose = (o, i) => ({ act: "choose", data: { ask: a.id, option: i }, say: o.label });
  const extra = [a.kind === "review" && quiet("changes", "See what changed", { id: a.id }), a.long && quiet("show", "Read all of it", { id: a.id }), (a.kind === "ask-first" || (a.kind === "question" || a.kind === "case") && !a.options.length) && button("reply-ask", "Reply", { ask: a.id })].filter(Boolean);
  return h(
    "section",
    { class: "ask", key: a.id, "aria-label": a.title, tabindex: "-1" },
    h(
      "h2",
      null,
      a.from === "delegator" ? h("span", { class: "face small mark", "aria-hidden": "true" }, icon("arrows-split-2")) : face(a, "small"),
      h("span", null, by && h("b", null, by), before, after !== null && [task, after]),
      after === null && task,
      h("span", { class: "gap" }),
      asks.length > 1 && h("span", { class: "of" }, `${n + 1} of ${asks.length}`),
      asks.length > 1 && h("button", { type: "button", class: "icon-button", act: "next-ask", data: { step: -1 }, "aria-label": "The question before" }, icon("chevron-left")),
      asks.length > 1 && h("button", { type: "button", class: "icon-button", act: "next-ask", data: { step: 1 }, "aria-label": "The next question" }, icon("chevron-right")),
    ),
    h("p", { class: "question" }, a.text),
    a.more && h("p", { class: "ask-more" }, a.more),
    // Answers to a question are words to read, one under the other. The rest is a yes or a no.
    a.kind === "question" && a.options.length > 0 && h("div", { class: "options" }, a.options.map(choose).map((o) => h("button", { type: "button", class: "option", act: o.act, data: o.data }, o.say))),
    a.kind === "question" ? extra.length > 0 && h("div", { class: "acts" }, extra) : (a.options.length > 0 || extra.length > 0) && h("div", { class: "acts" }, a.options.map(choose).map((o, i) => (i ? button : strong)(o.act, o.say, o.data)), extra),
  );
}

// ── who gets it ──────────────────────────────────────────────────────────────

export function toLine(v, plan) {
  if (plan.how === "task") {
    const [who = ""] = plan.names;
    return [who && face(v.people[who], "small"), pick("task-who", who, [["", "Pick who gets the task"], ...v.team.members.map((m) => [m.name, `Task for ${m.show}`])], "task-who", "Who gets the task")];
  }
  if (plan.problem) return h("span", { class: "is-needs-you" }, plan.problem);
  const missing = plan.unknown && h("small", { class: "is-needs-you" }, `nobody here is called “${plan.unknown}”`);
  if (plan.room) return [face({ ide: "all" }, "small"), h("span", null, "Everyone"), missing];
  if (plan.all) return [face({ ide: "all" }, "small"), h("span", null, "Everyone"), missing || h("small", null, "each one answers")];
  const shows = plan.names.map((n) => v.people[n] ?? { show: n });
  const extra = { answer: "gets your answer", changes: "makes the changes", case: "hears what you decide" }[plan.how];
  return [shows.slice(0, 3).map((p) => face(p, "small")), h("span", null, shows.map((p) => p.show).join(" and ")), missing || (extra && h("small", null, extra))];
}

/** What goes with the message: that it is a task or a change, whose words it answers, and files. */
export const chips = (ui, v) => {
  const chip = (pic, say, act, data) => h("span", { class: "chip with", key: say }, icon(pic), h("span", null, say), h("button", { type: "button", act, data, "aria-label": `Take away: ${say}` }, icon("x")));
  return [
    ui.mode?.how === "task" && chip("list-check", "A task", "drop-mode"),
    ui.mode?.how === "case" && chip("alert-circle", "Your call", "drop-mode"),
    ui.mode?.how === "changes" && chip("alert-circle", `Changes in ${ui.mode.taskId ?? "the work"}`, "drop-mode"),
    ui.askFirst && chip("player-pause", "Ask me first", "drop-ask-first"),
    ui.replyTo && chip("arrow-back-up", `${v.people[ui.replyTo.by]?.show ?? "Message"}: ${ui.replyTo.text}`, "drop-reply"),
    (ui.attachments ?? []).map((a) => attachmentChip(a, true)),
  ];
};

// ── what a delivery changed ──────────────────────────────────────────────────

const HOW = { new: "New", deleted: "Deleted", moved: "Moved", changed: "" };
const lineKind = (line) => (line.startsWith("@@") ? "at" : line.startsWith("+") ? "plus" : line.startsWith("-") ? "minus" : null);

/** Every changed file: what happened to it, and its lines when you open it. `about` can say more under a file. */
export function fileList(ui, { id, files, cut }, about = () => null) {
  return [
    files.map((f, i) => {
      const what = `file:${id}:${f.path}`;
      // Few files: open. Many: you pick.
      const open = files.length <= 3 ? !opened(ui, what) : opened(ui, what);
      return h(
        "section",
        { key: `${i}-${f.path}` },
        h("button", { type: "button", class: "file-row", act: "toggle", data: { what }, "aria-expanded": String(open) }, icon("chevron-down", "turns"), h("code", null, f.path), h("span", { class: "gap" }), HOW[f.how] && h("small", null, HOW[f.how]), h("small", { class: "is-done" }, `+${f.added}`), h("small", { class: "is-stopped" }, `-${f.removed}`)),
        about(f),
        open && (f.lines.length ? h("pre", { class: "diff", tabindex: "0" }, f.lines.map((line) => h("span", { class: lineKind(line) }, `${line}\n`))) : h("p", { class: "hint" }, f.unread ?? "Nothing to show as text.")),
      );
    }),
    cut && h("p", { class: "hint", key: "cut" }, "There is more than fits here. Look at it in your editor."),
  ];
}

export function sidePanel(ui) {
  const s = ui.side;
  if (!s) return null;
  const top = (title, sub) => h("header", { class: "head" }, h("h2", null, title), h("span", { class: "sub", title: sub }, sub), h("button", { type: "button", class: "icon-button", act: "close-side", "aria-label": "Close" }, icon("x")));
  if (s.problem) return [top("What changed", ""), h("p", { class: "hint" }, s.problem)];
  if (!s.files) return [top("What changed", ""), h("p", { class: "hint" }, "Reading the commit…")];
  const n = s.files.length;
  return [
    top(s.taskId ? `What changed in ${s.taskId}` : s.title || "What changed", `${n} ${n === 1 ? "file" : "files"} by ${s.by}, commit ${s.commit}`),
    h("div", { class: "changes" }, !n && h("p", { class: "hint" }, "This commit changes no text."), fileList(ui, s)),
  ];
}

// ── team ─────────────────────────────────────────────────────────────────────

const field = (label, control, help) => h("label", { class: "field" }, h("span", null, label), control, help && h("small", null, help));
/** One row: what it is, with a line about it, and its value on the right. */
const setting = (label, control, help, tag = "label") => h(tag, { class: "setting" }, h("span", { class: "setting-name" }, label, help && h("small", null, help)), control);
export const pick = (name, value, options, change, label = null, data = {}) => h("span", { class: "select" }, h("select", { name, "data-change": change ?? null, "aria-label": label, data }, options.map(([id, say]) => h("option", { value: id, selected: id === value }, say))), icon("chevron-down"));
const input = (name, value, extra = {}) => h("input", { type: "text", name, value: value ?? "", autocomplete: "off", spellcheck: "false", ...extra });

const CONTROL = [
  ["off", "Off", "Nobody is guided and nothing is blocked. Messages still work."],
  ["guide", "Guide", "Everybody is told the right next step, and what would have been blocked."],
  ["block", "Block", "The same, and edits in somebody else's files are stopped."],
];
const MINUTES = [["answerMinutes", "Answer a question"], ["reviewMinutes", "Review or finish changes"], ["leadSilentMinutes", "Delegator silent, the backup leads"], ["listenMinutes", "A finished IDE keeps listening"], ["loopMessages", "Messages without progress before two IDEs are stopped"]];

/** How an IDE may be woken from the page, in plain words. */
export const WAKE = [
  ["skywake", "SkyWake"],
  ["pure-code", "Code only"],
  ["off", "Manual only"],
];

/** What the Wake-up selector explains under it on the Team screen. */
export const WAKE_HELP = "SkyWake writes one line into its chat. Code only never touches a window. Manual only: nobody wakes it.";

/** How the Team screen names the tier a member's last wake went through. */
export const WAKE_TIER_SAY = Object.freeze({ "pure-code": "Code only", skywake: "SkyWake", "dry-run": "Dry run" });

/** The original SkyWake mark shipped with the page. */
export const WAKE_MARK_SRC = "/ui/logos/skywake.svg";
const wakeMark = (cls = "") => h("img", { class: `wake-mark ${cls}`.trim(), src: WAKE_MARK_SRC, alt: "" });

const lowerFirst = (s) => {
  const t = String(s ?? "").trim();
  return t ? t[0].toLowerCase() + t.slice(1) : "";
};
const atHour = (at) => (at && Number.isFinite(Date.parse(at)) ? hour.format(new Date(at)) : "");

/** A full stop before the help, when the wake line doesn't end in one already. */
const wakeSay = (say, help) => (help && say && !/[.!?:;…]\s*$/.test(say) ? `${say}.` : say);

/** The last wake in one short line with the time; the PC's name only when it isn't this one. */
export function lastWakeLine(wake, engine = null) {
  if (!wake || typeof wake !== "object" || !wake.state) return null;
  const t = atHour(wake.at);
  const reason = lowerFirst(wake.reasonSay);
  let say;
  if (wake.state === "verified_awake") say = t ? `Woken at ${t}` : "Woken";
  else if (wake.state === "sent") say = t ? `Called at ${t}, no answer yet` : "Called, no answer yet";
  else if (wake.state === "failed") {
    const next = atHour(wake.nextTryAt);
    say = `${t ? `Not reached at ${t}` : "Not reached"}: ${reason || "something went wrong"}${next ? `. Next try ${next}` : ""}`;
  } else if (wake.state === "deferred") say = `Waiting: ${reason || "you are in that window"}`;
  else say = t ? `Last wake at ${t}` : "Last wake";
  if (wake.pc && engine?.pc && wake.pc !== engine.pc) say += ` on ${wake.pc}`;
  return say;
}

/** The last flight of one IDE in one line: what it did and how many steps, or how it ended. */
export function lastFlightLine(flight) {
  if (!flight || typeof flight !== "object") return null;
  const t = atHour(flight.at);
  const head = `${flight.program || "Flight"}${t ? `, ${t}` : ""}: `;
  if (flight.ok === false) return `${head}${flight.reason === "stopped" ? "stopped by you" : lowerFirst(flight.reasonSay) || "did not finish"}`;
  const steps = Number(flight.steps) > 0 ? `, ${flight.steps} ${Number(flight.steps) === 1 ? "step" : "steps"}` : "";
  return `${head}${flight.why || "done"}${steps}`;
}

/** A small arrow in the flight's colour, the same shape the pointer has. */
const flightArrow = (colour) => h("svg", { class: "flight-arrow", viewBox: "0 0 24 24", "aria-hidden": "true" }, h("polygon", { points: "0,0 23.4,8 11.8,11.8 8,23.4", fill: colour || "currentColor" }));

function flightRow(f) {
  const who = f.label || [f.agent, f.program].filter(Boolean).join(" → ") || "Flight";
  return h(
    "li",
    { class: "flight", key: f.flight },
    h("span", { class: "flight-who" }, flightArrow(f.colour), h("span", null, who)),
    f.why && h("span", { class: "flight-why" }, f.why),
    f.startedAt && h("span", { class: "flight-since" }, "since ", clock(f.startedAt)),
    button("stop-flight", "Stop", { flight: f.flight }, { "aria-label": `Stop ${who}` }),
  );
}

export const segments = (name, value, options, change, label) => h("div", { class: "segments", role: "radiogroup", "aria-label": label }, options.map(([id, say]) => h("label", null, h("input", { type: "radio", name, value: id, checked: id === value, "data-change": change }), h("span", null, say))));

/** The human's own card on Team: page-only, never a member of manifest.agents. */
function humanProfile(ui, v) {
  const human = v.human ?? v.team.human ?? { show: "You", name: "", role: "", logoSource: "", logo: null };
  const open = ui.editing === HUMAN;
  return h(
    "div",
    { class: "card human-card" },
    h("button", { type: "button", class: "member", act: "edit-member", data: { name: HUMAN }, "aria-expanded": String(open) },
      face({ ide: HUMAN, show: human.show, logo: human.logo, logoSource: human.logoSource }, "big"),
      h("span", { class: "member-name" }, h("b", null, human.show), h("small", null, human.role || "You talk and decide right here in the chat")),
      badge("You"),
      icon("chevron-down", "turns")),
    open &&
      h(
        "form",
        { class: "member-form", "data-submit": "save-human" },
        field("Display name", input("name", human.name, { maxlength: "40", placeholder: "Your name in chat, or leave empty for You" }), "This is the name IDEs see and @ in the chat."),
        field("Role (optional)", input("role", human.role, { maxlength: "40", placeholder: "For example: owner" })),
        field("Avatar URL (optional)", input("logoSource", human.logoSource, { placeholder: "https://… or a local /ui/ image", maxlength: "300" }), "An https:// link or a local /ui/ asset path. Leave empty for the user icon."),
        ui.wrong?.at === HUMAN && h("p", { class: "wrong", role: "alert" }, ui.wrong.say),
        h("div", { class: "acts" }, h("button", { type: "submit", class: "button strong" }, "Save"), quiet("edit-member", "Cancel", { name: HUMAN })),
      ),
  );
}

function memberRow(ui, v, extra, m) {
  const open = ui.editing === m.name;
  const tools = extra?.tools?.[m.name];
  const connection = memberConnection(m);
  const say = m.paused ? "Control paused" : m.hold ? `Stopped: ${m.hold.short}` : m.state === "working" ? m.say : connection.say;
  const own = m.skywakeOwn !== false;
  const running = ui.flying?.agent === m.name ? ui.flying.act : null;
  const wakeLine = lastWakeLine(m.lastWake, v.team.skywakeEngine);
  const answer = m.wakeAnswer ?? null;
  const needsYou = Boolean(answer && ["asks", "hidden", "draft"].includes(answer.state));
  const flightLine = lastFlightLine(m.lastFlight);
  const wakeButton = (act, label, name) => h("button", { type: "button", class: "button", act, data: { agent: name }, disabled: running ? true : null }, running === act ? "Flying..." : label);
  return h(
    "li",
    { key: m.name },
    h("button", { type: "button", class: "member", act: "edit-member", data: { name: m.name }, "aria-expanded": String(open), title: m.say || null }, face(m, "big"), h("span", { class: "member-name" }, h("b", null, m.show), h("small", null, m.job || "No job written down yet"), answer && h("small", { class: `wake-answer${needsYou ? " is-needs-you" : ""}` }, wakeSay(answer.say, answer.help), answer.help && h("span", { class: "wake-answer-help" }, answer.help)), memberMeta(m), memberTags(m)), m.role && badge(m.role), m.availability && h("span", { class: `badge availability-badge ${m.availability === "Busy" ? "is-waiting" : "is-done"}` }, m.availability), h("span", { class: "member-state" }, h("span", { class: `connection ${connection.tier}` }, say)), icon("chevron-down", "turns")),
    open &&
      h(
        "form",
        { class: "member-form", "data-submit": "save-member", data: { name: m.name } },
        field("Display name", input("label", m.show, { maxlength: "40", placeholder: "The name you want to see" })),
        field("Hook compatibility", pick("ide", m.hookIde ?? m.ide ?? "", [...(extra?.ides ?? []).map((i) => [i.id, i.label]), ["", "None / MCP only"]], null, "Hook compatibility"), "Which IDE's hooks to install. None if it only uses the tools."),
        field("Logo URL (optional)", h("span", { class: "logo-url" }, input("logoSource", m.logoSource ?? "", { placeholder: "https://… or leave empty", maxlength: "300" }), h("button", { type: "button", class: "button", act: "refresh-logo", data: { name: m.name } }, icon("link"), "Find logo online")), "TheDelegator looks up the official logo and keeps a copy on this PC."),
        field("What it does", input("job", m.job, { maxlength: "160", placeholder: "For example: builds the pages" })),
        field("Files it may edit", h("textarea", { name: "owns", rows: String(Math.max(2, m.files.length)), spellcheck: "false" }, m.files.join("\n")), "One per line, for example pages/**. Two IDEs can't have the same file."),
        field("Model", input("model", m.model, { placeholder: "Any" }), m.running ? `It runs ${m.running} now. TheDelegator can't switch it: with another model this IDE keeps its files, but doesn't lead or review.` : "Leave it empty unless only one model will do."),
        field("Its own folder", input("worktree", m.folder, { placeholder: "None, it works in the project folder" })),
        setting(
          "Own SkyWake",
          h("input", { type: "checkbox", role: "switch", class: "switch", name: "skywakeOwn", checked: own, "data-change": "skywake-own", data: { agent: m.name } }),
          `${own ? "May work in other programs on its own. Risky steps ask you first." : "Stays inside its own window."} What it sees goes to this IDE's AI provider.`,
        ),
        field("Wake-up", pick("wakeMode", m.wakeMode ?? "skywake", WAKE, "wake-mode", "Wake-up", { agent: m.name }), WAKE_HELP),
        h(
          "div",
          { class: "wake-controls" },
          answer && h("p", { class: `wake-control-answer${needsYou ? " is-needs-you" : ""}` }, h("span", null, wakeSay(answer.say, answer.help)), answer.help && h("small", { class: "wake-help" }, answer.help)),
          wakeLine && h("p", { class: "wake-last" }, m.lastWake?.pointerFlown === true && wakeMark("wake-last-mark"), h("span", null, wakeLine)),
          flightLine && h("p", { class: "wake-flight" }, flightLine),
          m.name !== "human" && h("div", { class: "acts" }, canWakeMember(m) && wakeButton("wake", "Wake now", m.name), wakeButton("demo", "Show me", m.name)),
        ),
        ui.wrong?.at === `member:${m.name}` && h("p", { class: "wrong", role: "alert" }, ui.wrong.say),
        h("div", { class: "acts" }, h("button", { type: "submit", class: "button strong" }, "Save"), quiet("edit-member", "Cancel", { name: m.name }), h("span", { class: "gap" }), quiet("pause", m.paused ? "Turn control on again" : "Pause control", { agent: m.name, paused: String(!m.paused) }), quiet("remove-member", ui.sure === m.name ? "Yes, take it out" : "Take out of the team", { name: m.name }, { class: ui.sure === m.name ? "quiet is-stopped" : "quiet" })),
        !m.connected && (m.hookIde || m.ide) && h("div", { class: "how" }, h("p", null, "Not connected yet. Run this once in the project folder, then start the IDE again:"), command(`${v.command} install-hooks --ide=${m.hookIde || m.ide}`)),
        tools?.add && h("div", { class: "how" }, h("p", null, "REA, for checks with real tools, isn't in its settings. REA shows its plan and asks before it changes anything:"), command(tools.add)),
      ),
  );
}

export const command = (text) => h("p", { class: "command" }, h("code", null, text), h("button", { type: "button", class: "icon-button", act: "copy", data: { text }, "aria-label": "Copy the command", title: "Copy" }, icon("copy")));

/** The REA engine summary on the Team screen: active with its version, or a setup command when it is not installed. */
function reaBar(ui, v) {
  const rea = v.team?.reaEngine;
  if (!rea) return null;
  return h(
    "section",
    { class: "card box-note" },
    h(
      "p",
      null,
      icon("tool"),
      h("span", null, rea.available ? `REA ${rea.version} · Engine active` : "REA Engine — not installed yet"),
      rea.available && h("small", null, `${rea.catalogCount} tools · ${rea.readOnlyCount} read-only · ${rea.gatedCount} gated`),
    ),
    !rea.available && command(`${v.command} rea setup`),
  );
}

/** SkyWake 2.0 on the Team screen: can it fly here, what is missing, and who is in the air now. */
function skywakeBar(v) {
  const team = v?.team;
  const engine = team?.skywakeEngine;
  if (!engine) return null;
  const flights = Array.isArray(team.skywakeFlights) ? team.skywakeFlights : [];
  const missing = Array.isArray(engine.missing) ? engine.missing : [];
  const ok = engine.ready === true && !engine.hubIsOld;
  const port = v.port || (typeof globalThis.location !== "undefined" && globalThis.location?.port) || "4151";
  const restart = `${v.command || "delegator"} chat --port=${port} --replace`;
  return h(
    "section",
    { class: `card box-note skywake-bar${ok ? "" : " is-dry-run"}`, data: { what: "skywake-engine" } },
    h("p", { class: "skywake-head" }, wakeMark("skywake-mark"), !ok && icon("alert-circle", "is-needs-you"), h("span", null, h("b", null, "SkyWake 2.0"))),
    engine.hubIsOld
      ? h(
          "div",
          { class: "skywake-body" },
          h("p", { class: "skywake-say" }, "This page runs older code than the project folder. Restart it to use the new SkyWake."),
          command(restart),
        )
      : ok
        ? h(
            "div",
            { class: "skywake-body" },
            h("p", { class: "skywake-state" }, `Ready on ${engine.systemLabel}`),
            h("p", { class: "skywake-say" }, "Every IDE has its own pointer for jobs outside its window. Your mouse and keyboard stay yours."),
          )
        : h(
            "div",
            { class: "skywake-body" },
            h("p", { class: "skywake-state" }, "Can't fly yet"),
            missing.length > 0
              ? h(
                  "ul",
                  { class: "skywake-missing-list" },
                  missing.map((m) => h("li", { class: "skywake-missing", key: m.id }, h("span", { class: "skywake-missing-say" }, m.say), m.fix && command(m.fix))),
                )
              : h("p", { class: "skywake-say" }, "SkyWake isn't ready on this PC yet."),
          ),
    flights.length > 0 &&
      h(
        "div",
        { class: "skywake-flights", data: { what: "skywake-flights" } },
        h("p", { class: "skywake-flights-title" }, h("b", null, "In the air now")),
        h("ul", { class: "flight-list" }, flights.map(flightRow)),
        flights.length >= 2 && h("div", { class: "acts" }, button("stop-all-flights", "Stop all")),
      ),
  );
}

export function teamPage(ui, v, extra) {
  const { team } = v;
  const names = team.members.map((m) => [m.name, m.show]);
  const nobody = (say) => ["", say];
  const ides = extra?.ides ?? [];
  return h(
    "div",
    { class: "sheet" },
    h("header", { class: "sheet-head" }, menuButton(), h("h1", null, "Team"), lookButton(ui)),
    h("p", { class: "lead" }, team.members.length ? "You choose who leads and who does what. A change counts at each IDE's next step." : "Add the IDEs you work with. Then you choose who leads and who does what."),
    reaBar(ui, v),
    skywakeBar(v),
    team.notice && h("section", { class: "card box-note" }, h("p", null, icon("alert-circle", "is-needs-you"), h("span", null, "agents.manifest.json was changed outside this page. It says ", team.notice.changes, ". Your choice counts until you accept that.")), h("div", { class: "acts" }, strong("team-file", "Keep my choice", { file: "keep" }), button("team-file", "Use what the file says", { file: "accept" }))),
    team.older && h("section", { class: "card box-note" }, h("p", null, icon("info-circle"), h("span", null, team.older)), h("div", { class: "acts" }, button("keep-lead", `Keep ${names.find(([n]) => n === team.lead)?.[1] ?? team.lead}`, { lead: team.lead }))),
    team.seat && h("section", { class: "card box-note" }, h("p", null, icon("info-circle"), h("span", null, team.seat))),
    team.proposals.map((p) => h("section", { class: "card box-note", key: `p-${p.id}` }, h("p", null, icon("users"), h("span", null, h("b", null, `${p.title}. `), p.text)), h("div", { class: "acts" }, strong("proposal", p.yes, { id: p.id, accept: "true" }), button("proposal", p.no, { id: p.id, accept: "false" })))),
    ui.wrong?.at === "team" && h("p", { class: "wrong", role: "alert" }, ui.wrong.say),

    team.members.length > 0 && h("h2", null, "Who leads"),
    team.members.length > 0 && h(
      "div",
      { class: "card" },
      setting("Delegator", pick("lead", team.lead ?? "", [nobody("Nobody, I decide"), ...names], "lead"), "Sees to it that a line without a name gets an answer."),
      setting("Second leader", pick("secondLead", team.secondLead ?? "", [nobody("Nobody"), ...names.filter(([n]) => n !== team.lead)], "secondLead"), "Runs a parallel track with idle builders while the delegator is busy."),
      setting("Backup", pick("backup", team.backup ?? "", [nobody("Nobody"), ...names.filter(([n]) => n !== team.lead)], "backup"), "Leads while the delegator is silent."),
      setting("Reviewer", pick("reviewer", team.reviewer ?? "", [nobody("Whoever gave the task"), ...names], "reviewer"), "Nobody reviews its own work."),
      setting("Shared files", pick("sharedOwner", team.shared.owner ?? "", [nobody("Nobody"), ...names], "sharedOwner"), team.shared.files.length ? `Who edits ${team.shared.files.join(", ")}.` : "Who edits files that belong to everybody."),
    ),

    h("h2", null, "You"),
    humanProfile(ui, v),

    h("h2", null, "IDEs"),
    h(
      "div",
      { class: "card team" },
      team.members.length > 0 && h("ul", { class: "members" }, team.members.map((m) => memberRow(ui, v, extra, m))),
      h("form", { class: "add", "data-submit": "add-member" }, input("name", "", { placeholder: "Name", "aria-label": "Name", maxlength: "40", required: true }), pick("ide", "", [["", "None / MCP only"], ...ides.map((i) => [i.id, i.label])], null, "Hook compatibility"), h("button", { type: "submit", class: "button" }, icon("plus"), "Add")),
      ui.wrong?.at === "add" && h("p", { class: "wrong", role: "alert" }, ui.wrong.say),
    ),

    h("h2", null, "Control"),
    h(
      "div",
      { class: "card" },
      setting("When somebody goes wrong", segments("mode", team.control.mode, CONTROL, "mode", "Control"), CONTROL.find(([id]) => id === team.control.mode)[2], "div"),
      team.paused && setting("Paused for everybody", button("pause", "Turn it on again", { paused: "false" }), "Nobody is guided or stopped now.", "div"),
      h("details", { class: "more" }, h("summary", null, "Waiting times", icon("chevron-down", "turns")), h("form", { class: "minutes", "data-submit": "minutes" }, MINUTES.map(([id, say]) => h("label", null, h("span", null, say), h("input", { type: "number", name: id, value: String(team.control[id]), min: "1", max: "1440", required: true }), h("small", null, id === "loopMessages" ? "messages" : "minutes"))), h("div", { class: "acts" }, h("button", { type: "submit", class: "button" }, "Save the times")))),
    ),

    extra?.undo && h("div", { class: "acts undo" }, button("undo", "Undo the last change"), h("span", { class: "sub" }, extra.undo.said)),
  );
}

// ── settings ─────────────────────────────────────────────────────────────────

function controlRow({ paused, control }) {
  if (paused) return setting("Control is paused", button("pause", "Turn it on again", { paused: "false" }), "Nobody is guided or stopped now. Messages still work.", "div");
  if (control.mode === "off") return setting("Control is off", h("a", { class: "button", href: "#team" }, "Open the team"), "Nobody is guided or stopped. You turn it on in Team.", "div");
  return setting("Control is on", button("pause", "Pause for everybody", { paused: "true" }), "Pausing stops guiding and blocking at once. Messages still work.", "div");
}

export function settingsPage(ui, v) {
  return h(
    "div",
    { class: "sheet" },
    h("header", { class: "sheet-head" }, menuButton(), h("h1", null, "Settings"), lookButton(ui)),
    h("p", { class: "lead" }, "The first three stay in this browser. The last one is for the whole team."),
    h("h2", null, "This page"),
    h(
      "div",
      { class: "card" },
      setting("Look", segments("look", ui.look, [["", "Like this PC"], ["light", "Light"], ["dark", "Dark"]], "look", "Look"), null, "div"),
      setting("What the chat shows", segments("activity", ui.activity, [["all", "All activity"], ["results", "Only results"]], "activity", "What the chat shows"), ui.activity === "results" ? "What you wrote, what came of it, and what was stopped." : "Everything the IDEs and TheDelegator say.", "div"),
      setting("Notifications", h("input", { type: "checkbox", role: "switch", class: "switch", name: "notify", checked: ui.notify, "data-change": "notify", disabled: ui.notifyBlocked }), ui.notifyBlocked ? "This browser doesn't allow them from this page. You can allow them next to the address." : "When something needs you and this page is in the background."),
    ),
    h("h2", null, "Control"),
    h("div", { class: "card" }, controlRow(v.team)),
    h("p", { class: "help" }, "TheDelegator runs on this PC only. ", h("a", { href: "/index.html" }, "Every message, the folders and the numbers"), " are in Details. ", h("a", { href: "/ui/LICENSES.txt" }, "Font, icons and logos")),
  );
}
