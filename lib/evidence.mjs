/**
 * How something was checked: the tool, what it looked at, and what it showed.
 * Answers, deliveries and decisions carry it, so nobody has to guess whether
 * a claim was looked up or made up.
 */

import { containsSecret } from "./board.mjs";

const oneLine = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const NOTHING = /^(?:|not checked|unchecked|not verified|no|none|nothing|n\/a|-|…|\.\.\.)\.?$/i;

/** { tool, source, result }, or null when it wasn't checked. A plain text counts as the result. */
export function cleanChecked(value) {
  if (!value || Array.isArray(value)) return null;
  const from = typeof value === "object" ? value : { result: value };
  const out = { tool: oneLine(from.tool, 60), source: oneLine(from.source, 300), result: oneLine(from.result, 600) };
  if (Object.values(out).every((v) => NOTHING.test(v))) return null;
  if (containsSecret(Object.values(out).join("\n"))) throw new Error("Refused: `checked` appears to contain a secret.");
  return out;
}
