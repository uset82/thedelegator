/**
 * Starts programs and SkyWake's helpers. Nothing else in lib/skywake does.
 *
 * A helper stays for one flight: one line of JSON in, one line of JSON out, in
 * the same order. It ends when its input closes, and the pointer fades out.
 * Nothing in here throws for something that can happen: a missing program, a
 * helper that dies or one that never answers all come back as an answer.
 */

import { spawn as nodeSpawn } from "node:child_process";

/** PowerShell has to start and compile its C# before the first answer. */
export const START_MS = 40_000;
const KEEP = 8000;

/** JSON in plain ASCII, so no system's code page can break an accent. */
export const asciiJson = (value) => JSON.stringify(value).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

const environment = (extra) => ({ ...process.env, ...(extra ?? {}) });
const firstLine = (text) => String(text ?? "").split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";

/**
 * One program from start to end.
 * @returns {Promise<{ code: number|null, stdout: string, stderr: string, timedOut: boolean }>}
 */
export function runProgram(command, args = [], { input = "", env = null, timeoutMs = 8000, signal = null, spawn = nodeSpawn } = {}) {
  return new Promise((done) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let over = false;
    let timer = null;
    let child = null;
    const kill = () => {
      try {
        child?.kill();
      } catch {}
    };
    const finish = (code) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", stop);
      done({ code: code ?? null, stdout, stderr, timedOut });
    };
    const stop = () => (kill(), finish(null));
    try {
      child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: environment(env) });
    } catch (err) {
      stderr = String(err?.message ?? err);
      return finish(null);
    }
    timer = setTimeout(() => ((timedOut = true), stop()), Math.max(1, Number(timeoutMs) || 8000));
    if (signal?.aborted) return stop();
    signal?.addEventListener?.("abort", stop, { once: true });
    child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    child.on("error", (err) => ((stderr += String(err?.message ?? err)), finish(null)));
    child.on("close", (code) => finish(code));
    child.stdin.on("error", () => {});
    child.stdin.end(String(input ?? ""));
  });
}

const failed = (detail, reason = "failed") => ({ v: 2, ok: false, reason, detail });

/**
 * Starts a system's helper and talks to it.
 *
 * `ask` never rejects. When a helper doesn't answer in time it is ended,
 * because nobody knows what it is doing then.
 *
 * @param {{ command: string, args?: string[], env?: object }} what  from `helper()` of a system folder
 * @returns {{ ask(job: object, opts?: { timeoutMs?: number, signal?: AbortSignal }): Promise<object>, close(): Promise<void>, alive(): boolean, said(): string }}
 */
export function openHelper({ command, args = [], env = {} } = {}, { spawn = nodeSpawn, startMs = START_MS, graceMs = 1500 } = {}) {
  let rest = "";
  let said = "";
  let last = 0;
  let answered = false;
  let gone = null;
  let open = null; // { id, settle } of the one job that is out
  let line = Promise.resolve();
  let child = null;
  let onGone = () => {};
  const left = new Promise((r) => (onGone = r));

  const over = (why) => {
    if (gone) return;
    gone = why;
    open?.settle(failed(why));
    onGone();
  };
  const kill = (why) => {
    try {
      child?.kill();
    } catch {}
    over(why);
  };

  try {
    child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: environment(env) });
    child.stdout.setEncoding("utf8").on("data", (d) => {
      rest += d;
      for (let end = rest.indexOf("\n"); end >= 0; end = rest.indexOf("\n")) {
        const text = rest.slice(0, end).trim();
        rest = rest.slice(end + 1);
        if (!text) continue;
        let answer = null;
        try {
          answer = JSON.parse(text);
        } catch {}
        // Anything that isn't the answer to the open job is noise, never a result.
        if (answer && typeof answer === "object" && open && answer.id === open.id) {
          answered = true;
          open.settle(answer);
        } else said = `${said}\n${text}`.slice(-KEEP);
      }
    });
    child.stderr.setEncoding("utf8").on("data", (d) => (said = (said + d).slice(-KEEP)));
    child.stdin.on("error", () => {});
    child.on("error", (err) => over(`The helper could not start: ${err?.message ?? err}`));
    // How it ended, and its last words. SIGTERM means that somebody ended it from outside.
    child.on("close", (code, signal) => over(`The helper ended (${signal ?? `code ${code}`})${firstLine(said) ? `: ${firstLine(said).slice(0, 200)}` : "."}`));
  } catch (err) {
    over(`The helper could not start: ${err?.message ?? err}`);
  }

  function send(job, { timeoutMs = 12_000, signal = null } = {}) {
    if (gone) return Promise.resolve(failed(gone));
    if (signal?.aborted) return Promise.resolve(failed("Stopped before it began.", "stopped"));
    const id = ++last;
    return new Promise((done) => {
      const stop = () => {
        settle(failed("Stopped.", "stopped"));
        kill("The helper was stopped.");
      };
      const settle = (answer) => {
        if (open?.id !== id) return;
        open = null;
        clearTimeout(timer);
        signal?.removeEventListener?.("abort", stop);
        done({ ...answer, ok: answer.ok === true, reason: answer.ok === true ? null : (answer.reason ?? "failed"), detail: String(answer.detail ?? "") });
      };
      const timer = setTimeout(() => {
        settle(failed("The helper didn't answer in time."));
        kill("The helper was ended because it didn't answer in time.");
      }, timeoutMs + (answered ? 1000 : startMs));
      open = { id, settle };
      signal?.addEventListener?.("abort", stop, { once: true });
      child.stdin.write(`${asciiJson({ v: 2, id, timeoutMs, ...job })}\n`);
    });
  }

  return {
    /** One job after the other, in the order they were asked. */
    ask: (job, opts) => (line = line.then(() => send(job, opts))),
    async close() {
      if (gone) return;
      try {
        child.stdin.end();
      } catch {}
      let timer = null;
      await Promise.race([left, new Promise((r) => (timer = setTimeout(r, graceMs)))]);
      clearTimeout(timer);
      if (!gone) kill("The helper was ended.");
    },
    alive: () => !gone,
    said: () => said.trim(),
  };
}
