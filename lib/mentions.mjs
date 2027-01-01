/**
 * Who a text names with @, and who gets it because of that.
 *
 * No imports: the page loads this same file, so the name it shows in the
 * message box is the one the message really goes to.
 */

const clean = (v) => String(v ?? "").trim().toLowerCase();
const squash = (v) => clean(v).replace(/[^a-z0-9]/g, "");
const uniq = (list) => [...new Set(list)];

export const EVERYONE = "everyone";
export const YOU = "human";
const ALL_WORDS = ["all", "everyone", "todos"];
const YOUR_WORDS = [YOU, "you", "user", "owner"];
/** Role words that mean the delegator, unless a member already owns that name. */
export const LEAD_WORDS = ["supervisor", "delegator", "lead"];
const LEAD_ALIAS = "lead";
/** Role words that mean the Second Leader, unless a member already owns that name. */
export const SECOND_LEAD_WORDS = ["second-lead", "second-leader", "segundo-lider", "secondlead"];
const SECOND_LEAD_ALIAS = "second-lead";

const isHuman = (p) => p && (p.name === YOU || p.kind === "human");

/** People plus an optional human record, without changing 2-arg callers. */
function roster(people = [], human = null) {
  const list = Array.isArray(people) ? people.filter(Boolean) : [];
  const already = list.find(isHuman);
  if (already || !human || typeof human !== "object") return list;
  return [...list, { name: YOU, show: human.show || human.name || "You", kind: "human", aliases: human.aliases }];
}

function humanWords(people, human) {
  const words = [...YOUR_WORDS];
  const who = (Array.isArray(people) ? people.find(isHuman) : null) ?? (human && typeof human === "object" ? human : null);
  if (!who) return words;
  if (who.show) words.push(clean(who.show), squash(who.show));
  if (who.name && who.name !== YOU) words.push(clean(who.name), squash(who.name));
  for (const alias of who.aliases ?? []) words.push(clean(alias), squash(alias));
  return uniq(words.filter(Boolean));
}

function takenBy(people, word) {
  const wanted = clean(word);
  const sq = squash(word);
  return people.some((p) => {
    if (isHuman(p)) return false;
    if (clean(p.name) === wanted || clean(p.show) === wanted) return true;
    if (!sq) return false;
    return squash(p.name) === sq || squash(p.show) === sq;
  });
}

function humanShow(team, human) {
  const who = team.find(isHuman) ?? (human && typeof human === "object" ? human : null);
  return who?.show || who?.name || "You";
}

function humanComplete(part, team, human) {
  const who = team.find(isHuman) ?? (human && typeof human === "object" ? human : null);
  const words = [...YOUR_WORDS, who?.show, who?.name, ...(who?.aliases ?? [])].filter(Boolean);
  return words.some((w) => clean(w) === part || (squash(w) && squash(w) === squash(part)));
}

function dedupeHits(hits, show) {
  const seen = new Set();
  const out = [];
  for (const hit of hits) {
    const row = hit.name === YOU ? { name: YOU, show } : hit;
    const key = row.name === YOU ? YOU : `${row.name}\0${clean(row.show)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}

/**
 * Code, e-mail addresses and packages like @types/node are not mentions.
 * Names may have spaces: the longest one wins.
 *
 * @param {string} text
 * @param {{ name: string, show: string, kind?: string, aliases?: string[] }[]} people  the team, with the names on screen
 * @param {{ name?: string, show?: string, aliases?: string[] }|null} [human]  optional human metadata
 * @returns {{ names: string[], all: boolean, unknown: string[], spots: { start: number, end: number, name: string }[] }}
 */
export function mentionsIn(text, people = [], human = null) {
  const team = roster(people, human);
  const blank = (s) => " ".repeat(s.length);
  const plain = String(text ?? "").replace(/```[\s\S]*?(?:```|$)/g, blank).replace(/`[^`\n]*`/g, blank);
  const taken = (word) => takenBy(team, word);
  const known = [
    ...team.flatMap((p) => [[clean(p.name), isHuman(p) ? YOU : p.name], [clean(p.show), isHuman(p) ? YOU : p.name]]),
    ...ALL_WORDS.map((w) => [w, "all"]),
    ...humanWords(team, human).filter((w) => !taken(w)).map((w) => [w, YOU]),
    ...LEAD_WORDS.filter((w) => !taken(w)).map((w) => [w, LEAD_ALIAS]),
    ...SECOND_LEAD_WORDS.filter((w) => !taken(w)).map((w) => [w, SECOND_LEAD_ALIAS]),
  ].sort((a, b) => b[0].length - a[0].length);
  const spots = [];
  const unknown = [];
  for (const m of plain.matchAll(/(?<![\w@./-])@(?=[\p{L}\d])/gu)) {
    const rest = plain.slice(m.index + 1).toLowerCase();
    const hit = known.find(([word]) => word && rest.startsWith(word) && !/^(?:[\p{L}\d_]|[-/.][\p{L}\d])/u.test(rest.slice(word.length)));
    if (hit) spots.push({ start: m.index, end: m.index + 1 + hit[0].length, name: hit[1] });
    else {
      const word = /^[\p{L}\d_-]+(?![\p{L}\d_/-])/u.exec(rest)?.[0];
      if (word) unknown.push(word);
    }
  }
  const names = uniq(spots.map((s) => s.name));
  return { names: names.filter((n) => n !== "all"), all: names.includes("all"), unknown: uniq(unknown).slice(0, 5), spots };
}

/**
 * The name being typed right before the cursor, for the list that completes
 * it. Null when there is none, or when it is already whole.
 *
 * @returns {{ from: number, hits: { name: string, show: string }[] } | null}
 */
export function partName(before, people = [], human = null) {
  const team = roster(people, human);
  const m = /(?<![\w@./-])@([^\n@]{0,30})$/u.exec(String(before ?? ""));
  if (!m) return null;
  const part = m[1].toLowerCase();
  const taken = (word) => takenBy(team, word);
  const known = [
    ...team.map((p) => ({ name: isHuman(p) ? YOU : p.name, show: p.show })),
    { name: "all", show: "all" },
    // Empty "@" keeps the old list. A typed prefix may complete a role word.
    ...(part ? humanWords(team, human).filter((w) => !taken(w)).map((w) => ({ name: YOU, show: w })) : []),
    ...(part ? LEAD_WORDS.filter((w) => !taken(w)).map((w) => ({ name: w, show: w })) : []),
    ...(part ? SECOND_LEAD_WORDS.filter((w) => !taken(w)).map((w) => ({ name: w, show: w })) : []),
  ];
  const hits = dedupeHits(
    known.filter(({ name, show }) => [name, show, ...(part.length > 1 ? String(show).split(/[\s(]+/) : [])].some((w) => String(w).toLowerCase().startsWith(part))),
    humanShow(team, human),
  );
  const whole = (hits.length === 1 && [hits[0].name, hits[0].show].some((w) => String(w).toLowerCase() === part))
    || (hits.length === 1 && hits[0].name === YOU && humanComplete(part, team, human));
  return hits.length && !whole ? { from: m.index, hits } : null;
}

function humanChat(chat) {
  const id = clean(chat);
  return id === YOU || YOUR_WORDS.includes(id);
}

/**
 * Who gets what you write. A question that waits for you is answered, unless
 * you name somebody else.
 *
 * @param {object} p  { text, people, lead, secondLead, chat, asker, human }  `asker`: whose question is on screen
 * @returns {{ names: string[], all: boolean, answers: boolean }}
 */
export function whoGets({ text = "", people = [], lead = null, secondLead = null, chat = EVERYONE, asker = null, human = null }) {
  const team = roster(people, human);
  const everybody = team.map((p) => p.name).filter((n) => n !== YOU);
  const inHumanChat = humanChat(chat);
  if (chat !== EVERYONE && !inHumanChat) return { names: [chat], all: false, answers: Boolean(asker) };
  const { names, all } = mentionsIn(text, team, human);
  if (all) return { names: everybody, all: true, answers: false };
  const seat = lead || YOU;
  const second = secondLead || YOU;
  const named = names.map((n) => (n === LEAD_ALIAS ? seat : n === SECOND_LEAD_ALIAS ? second : n)).filter((n) => n !== YOU);
  if (named.length) return { names: named, all: false, answers: Boolean(asker) && named.includes(asker) };
  if (asker) return { names: [asker], all: false, answers: true };
  return lead ? { names: [lead], all: false, answers: false } : { names: everybody, all: true, answers: false };
}
