/**
 * What the token numbers mean, in words, and the table as a file.
 *
 * Nothing here draws anything, tokens.js does that. A number that nobody knows
 * is null all the way through. It never becomes a zero.
 */

import { daySay, many } from "./chat-screens.js";

const whole = new Intl.NumberFormat("en");
export const num = (n) => whole.format(n);
const known = (stats) => (stats?.totalTokens ?? null) !== null;
const and = (names) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
export const capital = (say) => say.slice(0, 1).toUpperCase() + say.slice(1);

// ── time ─────────────────────────────────────────────────────────────────────

const hour = new Intl.DateTimeFormat([], { hour: "2-digit", minute: "2-digit" });
const date = new Intl.DateTimeFormat("en", { day: "numeric", month: "short" });

/** "today at 09:43" or "on Monday, December 21 at 09:43", for the end of a sentence. */
export function whenSay(at) {
  const day = daySay(at);
  return `${/^(?:Today|Yesterday)$/.test(day) ? day.toLowerCase() : `on ${day}`} at ${hour.format(new Date(at))}`;
}

/** Whole days of this PC, with today as the last one. 0 is all of them. */
export function period(days, now = new Date()) {
  if (!days) return { say: "The whole project", query: "" };
  const from = new Date(now);
  from.setHours(0, 0, 0, 0);
  from.setDate(from.getDate() + 1 - days);
  return { say: date.formatRange(from, now), query: `?${new URLSearchParams({ from: from.toISOString(), to: now.toISOString() })}` };
}
/** For the end of a sentence about what isn't there. */
export const since = (days) => (days === 1 ? "today" : days ? "in this time" : "yet");

// ── how sure a number is ─────────────────────────────────────────────────────

const COVERAGE = { none: "No numbers", partial: "Measured in part", complete: "Measured" };

export function sure(stats) {
  const estimated = stats?.estimatedTokens ?? 0;
  if (stats?.coverage === "complete" && estimated > 0) return estimated === stats.totalTokens ? "Estimated" : "Measured and estimated";
  return COVERAGE[stats?.coverage ?? "none"];
}

/** What has to stand next to a number. Nothing, when it was simply measured. */
export function doubts(stats) {
  const estimated = stats?.estimatedTokens ?? 0;
  return [stats?.coverage === "partial" && "measured in part", estimated > 0 && (estimated === stats.totalTokens ? "estimated" : `${num(estimated)} estimated`)].filter(Boolean).join(", ");
}

/** The same for an IDE, which can also be without numbers, or out of the team. */
export const remark = (agent, days) => capital([agent.archived && "no longer in the team", known(agent) ? doubts(agent) : `no numbers ${since(days)}`].filter(Boolean).join(", "));

/** Where the numbers of an IDE come from. The exact names of the sources are in the CSV. */
export function sourceSay(stats) {
  const kind = (source) => (/^native-|^(?:ide_log|zcode)$/.test(source) ? "log" : source === "zcode-estimate" ? "estimate" : source === "other" ? "" : "report");
  const kinds = new Set((stats?.sources ?? []).map(kind));
  const own = ["log", "report", "estimate"].filter((k) => kinds.has(k));
  return capital(and([own.length > 0 && `its own ${and(own)}`, kinds.has("") && "another source"].filter(Boolean)));
}

// ── what you look at ─────────────────────────────────────────────────────────

/**
 * One PC, or all of them together. The IDE with the most tokens comes first,
 * then the ones without numbers, then the ones that left the team.
 */
export function seen(data, pc = "") {
  const one = data.devices?.length > 1 ? data.devices.find((d) => d.deviceId === pc) : null;
  const view = one ? { ...data, ...one, collector: one.local ? data.collector : undefined } : data;
  const place = (agent) => (agent.archived ? 2 : known(agent) ? 0 : 1);
  const agents = [...view.agents].sort((a, b) => place(a) - place(b) || (b.totalTokens ?? 0) - (a.totalTokens ?? 0));
  const team = agents.filter((a) => !a.archived);
  const counted = team.filter(known).length;
  // A total that misses somebody in the team is a part of it, whatever the rest says.
  const totals = { ...view.totals, coverage: !known(view.totals) ? "none" : counted < team.length ? "partial" : view.totals.coverage };
  return { ...view, pc: one ? pc : "", agents, totals, team: team.length, counted };
}

const READERS = { "codex-claude": "Codex and Claude Code", "workbuddy-deepseek": "WorkBuddy and DeepSeek", antigravity: "Antigravity", zcode: "ZCode" };

/** What to know before you trust the numbers: how it stands, and the words. What needs you comes first. */
export function notices(view, { days = 0, show = (name) => name } = {}) {
  const { agents, collector, devices = [], pc, tasks, totals } = view;
  const out = [];
  const say = (how, words) => out.push({ how, words });
  const names = (list) => and(list.map((a) => show(a.agent)));

  // The page is new with every look, the program only when it starts. An older one doesn't send the names.
  if (!view.people) say("needs-you", "TheDelegator was updated while it was running. Stop it and start it again.");
  for (const failed of collector?.failures ?? []) say("needs-you", `The log of ${READERS[failed] ?? "the IDEs"} can't be read completely. Some numbers can be missing.`);
  for (const d of devices) {
    if (d.local || (pc && pc !== d.deviceId)) continue;
    const name = `The PC “${d.deviceId}”`;
    if (!d.lastSync) say("needs-you", `${name} hasn't sent any numbers yet.`);
    else if (d.stale) say("needs-you", `${name} sent its last numbers ${whenSay(d.lastSync)}. Newer ones are missing here.`);
    if (d.pending && d.lastSync) say("waiting", `${name} has more numbers to send.`);
    if (d.mirrored) say("info", `${name} sent ${many(d.mirrored, "number")} that ${d.mirrored === 1 ? "was" : "were"} here already. ${d.mirrored === 1 ? "It counts" : "They count"} once.`);
  }
  if (collector?.pending) say("working", "TheDelegator is still reading the logs of the IDEs. The numbers can change.");
  if (collector === null) say("info", "TheDelegator isn't reading the logs of the IDEs. You see the numbers it has saved.");
  if (!known(totals)) return out;

  if (totals.estimatedTokens > 0) say("info", `${num(totals.estimatedTokens)} tokens are an estimate. What you pay is on your provider's bill.`);
  const without = agents.filter((a) => !a.archived && !known(a));
  if (without.length) say("info", `Nothing was measured for ${names(without)} ${since(days)}.`);
  const nobodys = tasks.find((t) => t.taskId === null);
  if (known(nobodys)) say("info", `${num(nobodys.totalTokens)} tokens belong to no known task. The total has them too.`);
  const left = agents.filter((a) => a.archived && known(a));
  if (left.length) say("info", `${names(left)} ${left.length === 1 ? "is" : "are"} no longer in the team. The total has ${left.length === 1 ? "its" : "their"} tokens too.`);
  return out;
}

// ── the tasks ────────────────────────────────────────────────────────────────

export const taskName = (task) => task.taskId ?? "No task";
export const METRICS = [["inputTokens", "Tokens in"], ["cachedInputTokens", "From the cache"], ["outputTokens", "Tokens out"], ["reasoningOutputTokens", "For thinking"]];

/** The tasks with all your words in their name or title. */
export function find(tasks, words, titleOf = () => "") {
  const wanted = words.toLowerCase().split(/\s+/).filter(Boolean);
  return tasks.filter((t) => wanted.every((w) => `${taskName(t)} ${titleOf(t.taskId) ?? ""}`.toLowerCase().includes(w)));
}

/** By "task", by "total", or by the numbers of one "ide". A number that nobody knows is always last. */
export function sorted(tasks, { by, ide, down }) {
  const way = down ? -1 : 1;
  const names = (a, b) => taskName(a).localeCompare(taskName(b), "en", { numeric: true });
  const amount = (task) => (by === "total" ? task : task.agents?.[ide])?.totalTokens ?? null;
  return [...tasks].sort((a, b) => {
    if (by === "task") return way * names(a, b);
    const [x, y] = [amount(a), amount(b)];
    if (x === null || y === null) return Number(x === null) - Number(y === null) || names(a, b);
    return way * (x - y) || names(a, b);
  });
}

/** The sum of some tasks, for one IDE or for all of them together. */
export function sum(tasks, ide = null) {
  const all = tasks.map((t) => (ide === null ? t : t.agents?.[ide]));
  const some = all.filter(known);
  const add = (metric) => some.reduce((n, stats) => n + (stats[metric] ?? 0), 0);
  // That an IDE has no number for a task is normal: most tasks are done by one. A task without any is a gap.
  const gap = (ide === null && some.length < all.length) || some.some((stats) => stats.coverage === "partial");
  return { totalTokens: some.length ? add("totalTokens") : null, estimatedTokens: add("estimatedTokens"), coverage: !some.length ? "none" : gap ? "partial" : "complete" };
}

// ── the file ─────────────────────────────────────────────────────────────────

const field = (value) => {
  const text = String(value ?? "");
  // A name that starts like a formula stays a name in the spreadsheet.
  return `"${(/^\s*[=+\-@]/.test(text) ? `'${text}` : text).replaceAll('"', '""')}"`;
};

/** One line per task and IDE. What nobody knows is an empty field. */
export function csv(view, tasks) {
  const rows = [["Project", "PC", "Task", "IDE", "Tokens in", "Tokens out", "From the cache", "For thinking", "Total", "Task worked out (tokens)", "Coverage", "Source", "Last counted", "Team", "Estimated (tokens)"]];
  for (const task of tasks) {
    for (const { agent, archived } of view.agents) {
      const s = task.agents?.[agent];
      const more = known(s) ? s : {};
      rows.push([view.project, view.pc || "All", taskName(task), agent, s?.inputTokens, s?.outputTokens, s?.cachedInputTokens, s?.reasoningOutputTokens, s?.totalTokens, more.inferredTokens, sure(s), s?.sources?.join(", "), s?.lastAt, archived ? "No longer in the team" : "In the team", known(s) ? (s.estimatedTokens ?? 0) : null]);
    }
  }
  return rows.map((row) => row.map(field).join(";")).join("\r\n");
}
