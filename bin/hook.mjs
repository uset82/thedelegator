#!/usr/bin/env node
/**
 * What an IDE starts at each moment of its work. The decisions are in
 * lib/hooks/run.mjs; this file only makes sure that TheDelegator can never
 * stand in the way: when something in it is broken, half saved or slow, the
 * IDE goes on as if there were no hook, and the reason is written to
 * .delegator/supervision/hook-errors.log.
 */

import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const flags = Object.fromEntries(process.argv.slice(2).map((a) => /^--([a-z]+)=([\s\S]*)$/.exec(a)?.slice(1)).filter(Boolean));
const { ide = "", event = "", root = null, agent = null } = flags;

/** What each IDE reads as "nothing to say". */
const NOTHING = { antigravity: event === "end" ? '{"decision":"stop"}' : "{}", cursor: event === "prompt" ? '{"continue":true}' : "{}" }[ide] ?? "";
const PATIENCE = { before: 8000, after: 8000, close: 2500, stopped: 900 }[event] ?? 20_000;

function log(err) {
  if (!root) return;
  try {
    const dir = join(root, ".delegator", "supervision");
    const file = join(dir, "hook-errors.log");
    mkdirSync(dir, { recursive: true });
    try {
      if (statSync(file).size > 200_000) writeFileSync(file, readFileSync(file, "utf8").slice(-50_000));
    } catch {} // no log yet
    appendFileSync(file, `${new Date().toISOString()} ${ide} ${event} ${String(err?.stack ?? err).split("\n").slice(0, 4).join(" | ")}\n`);
  } catch {} // nothing left to do about it
}

let undo = () => {};
let over = false;
function finish({ stdout = NOTHING, stderr = "", code = 0 } = {}, arrived = true) {
  if (over) return;
  over = true;
  clearTimeout(timer);
  const end = (err) => {
    // The IDE is gone or didn't wait: what it never saw stays new.
    if (err || !arrived) {
      try {
        undo();
      } catch {}
    }
    process.exit(code);
  };
  const [stream, text] = stderr ? [process.stderr, stderr] : [process.stdout, stdout];
  stream.on("error", end);
  if (text) stream.write(text, end);
  else end();
}

const tooSlow = () => {
  log(new Error("It took too long."));
  finish({}, false);
};
let timer = setTimeout(tooSlow, PATIENCE);
const extend = (ms) => {
  clearTimeout(timer);
  if (!over) timer = setTimeout(tooSlow, ms);
};

/** What the IDE says. Some never close the pipe, so a complete object is enough. */
function readInput() {
  return new Promise((done) => {
    if (process.stdin.isTTY) return done({}); // somebody tries it by hand
    let text = "";
    const parse = () => {
      try {
        return JSON.parse(text.replace(/^\uFEFF/, ""));
      } catch {
        return null;
      }
    };
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      text += chunk;
      const all = /\}\s*$/.test(chunk) && parse();
      if (all) done(all);
    });
    process.stdin.on("end", () => done(parse() ?? {}));
    process.stdin.on("error", () => done(parse() ?? {}));
  });
}

try {
  const input = await readInput();
  const { run } = await import("../lib/hooks/run.mjs");
  finish(await run({ ide, event, root, agent, input, extend, log, taken: (fn) => (undo = fn) }));
} catch (err) {
  log(err);
  finish({}, false);
}
