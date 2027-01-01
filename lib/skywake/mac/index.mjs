import { fileURLToPath } from "node:url";

export const system = "mac";

const helperPath = fileURLToPath(new URL("./skywake.js", import.meta.url));

const STATUS_SCRIPT = String.raw`
ObjC.import("Foundation");
ObjC.import("ApplicationServices");
(function () {
  var trusted = false;
  var locked = false;
  var noSession = true;
  try { trusted = !!$.AXIsProcessTrusted(); } catch (_) {}
  try {
    ObjC.bindFunction('CGSessionCopyCurrentDictionary', ['id', []]);
    var session = $.CGSessionCopyCurrentDictionary();
    var plain = session ? ObjC.deepUnwrap(session) : null;
    noSession = !plain;
    locked = !noSession && (plain.CGSSessionScreenIsLocked === true || plain.CGSSessionScreenIsLocked === 1);
  } catch (_) { noSession = true; locked = false; }
  var text = JSON.stringify({ trusted: trusted, locked: locked, noSession: noSession });
  var data = $.NSString.stringWithString(text).dataUsingEncoding($.NSUTF8StringEncoding);
  $.NSFileHandle.fileHandleWithStandardOutput.writeData(data);
})();
`;

async function defaultRun() {
  const { runProgram } = await import("../run.mjs");
  return runProgram;
}

function parseAnswer(result) {
  if (!result || result.timedOut || Number(result.code) !== 0) return null;
  const lines = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (!line.startsWith("{")) continue;
    try {
      const answer = JSON.parse(line);
      if (typeof answer.trusted === "boolean") return answer;
    } catch {}
  }
  return null;
}

function unavailableStatus(missing = [], display = "mac") {
  return { ready: false, display, ways: [], missing };
}

const HELPER_FAILED = {
  id: "helper_failed",
  say: "SkyWake's Mac helper could not be started.",
  fix: "Check that /usr/bin/osascript is available, then try again.",
};

/** Read-only macOS Accessibility and login-session probe. Opens no dialog. */
export async function status({ run, env = process.env, timeoutMs = 8000 } = {}) {
  if (process.platform !== "darwin" && !run) return unavailableStatus([HELPER_FAILED]);
  let result;
  try {
    const runProgram = run ?? (await defaultRun());
    result = await runProgram("/usr/bin/osascript", ["-l", "JavaScript", "-e", STATUS_SCRIPT], {
      input: "", env, timeoutMs,
    });
  } catch {
    return unavailableStatus([HELPER_FAILED]);
  }
  const answer = parseAnswer(result);
  if (!answer) return unavailableStatus([HELPER_FAILED]);
  if (answer.noSession) {
    return unavailableStatus([{
      id: "display",
      say: "The Mac has no active display session.",
      fix: "Run TheDelegator in the Mac desktop session.",
    }], "none");
  }
  if (!answer.trusted) {
    return unavailableStatus([{
      id: "accessibility",
      say: "macOS must allow TheDelegator to control other apps.",
      fix: "System Settings, Privacy & Security, Accessibility: switch on the app that runs the hub",
    }], "mac");
  }
  if (answer.locked) {
    return unavailableStatus([{
      id: "screen_locked",
      say: "The screen is locked.",
      fix: "Unlock the Mac and try again.",
    }], "mac");
  }
  return { ready: true, display: "mac", ways: ["direct", "own", "front"], missing: [] };
}

/** Describes the helper; never starts it. The stable full path is the TCC identity. */
export function helper({ env = process.env } = {}) {
  return { command: "/usr/bin/osascript", args: ["-l", "JavaScript", helperPath], env: { ...env } };
}
