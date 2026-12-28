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

/**
 * Code, e-mail addresses and packages like @types/node are not mentions.
 * Names may have spaces: the longest one wins.
 *
 * @param {string} text
 * @param {{ name: string, show: string }[]} people  the team, with the names on screen
 * @returns {{ names: string[], all: boolean, unknown: string[], spots: { start: number, end: number, name: string }[] }}
 */
export function mentionsIn(text, people = []) {
  const blank = (s) => " ".repeat(s.length);
  const plain = String(text ?? "").replace(/```[\s\S]*?(?:```|$)/g, blank).replace(/`[^`\n]*`/g, blank);
  const taken = (word) => people.some((p) => squash(p.name) === squash(word) || squash(p.show) === squash(word));
  const known = [
    ...people.flatMap((p) => [[clean(p.name), p.name], [clean(p.show), p.name]]),
    ...ALL_WORDS.map((w) => [w, "all"]),
    ...YOUR_WORDS.filter((w) => !taken(w)).map((w) => [w, YOU]),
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
export function partName(before, people = []) {
  const m = /(?<![\w@./-])@([^\n@]{0,30})$/u.exec(String(before ?? ""));
  if (!m) return null;
  const part = m[1].toLowerCase();
  const taken = (word) => people.some((p) => squash(p.name) === squash(word) || squash(p.show) === squash(word));
  const known = [
    ...people.map(({ name, show }) => ({ name, show })),
    { name: "all", show: "all" },
    // Empty "@" keeps the old list. A typed prefix may complete a role word.
    ...(part ? LEAD_WORDS.filter((w) => !taken(w)).map((w) => ({ name: w, show: w })) : []),
    ...(part ? SECOND_LEAD_WORDS.filter((w) => !taken(w)).map((w) => ({ name: w, show: w })) : []),
  ];
  const hits = known.filter(({ name, show }) => [name, show, ...(part.length > 1 ? show.split(/[\s(]+/) : [])].some((w) => w.toLowerCase().startsWith(part)));
  const whole = hits.length === 1 && [hits[0].name, hits[0].show].some((w) => w.toLowerCase() === part);
  return hits.length && !whole ? { from: m.index, hits } : null;
}

/**
 * Who gets what you write. A question that waits for you is answered, unless
 * you name somebody else.
 *
 * @param {object} p  { text, people, lead, secondLead, chat, asker }  `asker`: whose question is on screen
 * @returns {{ names: string[], all: boolean, answers: boolean }}
 */
export function whoGets({ text = "", people = [], lead = null, secondLead = null, chat = EVERYONE, asker = null }) {
  const everybody = people.map((p) => p.name);
  if (chat !== EVERYONE) return { names: [chat], all: false, answers: Boolean(asker) };
  const { names, all } = mentionsIn(text, people);
  if (all) return { names: everybody, all: true, answers: false };
  const seat = lead || YOU;
  const second = secondLead || YOU;
  const named = names.map((n) => (n === LEAD_ALIAS ? seat : n === SECOND_LEAD_ALIAS ? second : n)).filter((n) => n !== YOU);
  if (named.length) return { names: named, all: false, answers: Boolean(asker) && named.includes(asker) };
  if (asker) return { names: [asker], all: false, answers: true };
  return lead ? { names: [lead], all: false, answers: false } : { names: everybody, all: true, answers: false };
}
