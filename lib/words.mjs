/**
 * Small pieces of text used wherever TheDelegator talks: to you on the page,
 * and to an IDE that needs to know exactly what to do next.
 */

import { cliCommand } from "./prompts.mjs";

/** The start of a text on one line, without its markdown. Names like my_file.mjs and src/** stay whole. */
export function snippet(text, max = 90) {
  const line = String(text ?? "")
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/^[ \t]*(?:#{1,6}|>+)[ \t]+/gm, "")
    .replace(/(?<![\w/*])\*\*(?=[\p{L}\p{N}"'“(`])([^\n]*?[^\s*])\*\*(?!\*)/gu, "$1")
    .replace(/`([^`\n]*)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

export const quoted = (text, max) => `“${snippet(text, max)}”`;

/** "a", "a and b", "a, b and c"; more than `most` become "a, b and 3 more". */
export function listed(words, most = 4) {
  const all = words.length > most ? [...words.slice(0, most - 1), `${words.length - most + 1} more`] : words;
  return all.length > 1 ? `${all.slice(0, -1).join(", ")} and ${all.at(-1)}` : (all[0] ?? "");
}

/** The same text with a capital at the start: "the user asks" becomes "The user asks". */
export const sentence = (text) => (text ? text[0].toUpperCase() + text.slice(1) : text);

export const minutesSay = (n) => (n === 1 ? "1 minute" : n >= 120 && n % 60 === 0 ? `${n / 60} hours` : `${n} minutes`);

/** A tool call, and the same as a command for an IDE without the tools: a shell can break a text. */
export const way = (tool, args, words) => ({ tool, args, words });

export function howText(how, repoRoot) {
  if (!how) return "";
  if (!how.tool) return `${cliCommand(repoRoot)} ${how.words}`;
  const args = Object.entries(how.args).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join(", ");
  return `${how.tool}({ ${args} })   or, without that tool:   ${cliCommand(repoRoot)} ${how.words}`;
}
