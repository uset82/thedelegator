import { fileURLToPath } from "node:url";

export const system = "mac";

const helperPath = fileURLToPath(new URL("./skywake.js", import.meta.url));

const STATUS_SCRIPT = String.raw`
ObjC.import("Foundation");
ObjC.import("ApplicationServices");
(function () {
  var trusted = false;
  var locked = true;
  try { trusted = !!$.AXIsProcessTrusted(); } catch (_) {}
  try {
    var copySession = ObjC.bindFunction('CGSessionCopyCurrentDictionary', ['void *', []]);
    var session = copySession();

    var plain = session ? ObjC.deepUnwrap(session) : null;
    locked = !plain || plain.CGSSessionScreenIsLocked === true || plain.CGSSessionScreenIsLocked === 1;
  } catch (_) { locked = true; }
  var text = JSON.stringify({ trusted: trusted, locked: locked, noSession: locked });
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

function unavailableStatus(missing = []) {
  return { ready: false, display: "none", ways: [], missing };
}

/** Read-only macOS Accessibility and login-session probe. Opens no dialog. */
export async function status({ run, env = process.env, timeoutMs = 8000 } = {}) {
  if (process.platform !== "darwin") {
    return unavailableStatus([{
      id: "supported_os",
      say: "SkyWake's Mac hands run on macOS.",
      fix: "Use SkyWake on Windows, Linux or macOS.",
    }]);
  }
  let result;
  try {
    const runProgram = run ?? (await defaultRun());
    result = await runProgram("/usr/bin/osascript", ["-l", "JavaScript", "-e", STATUS_SCRIPT], {
      input: "", env, timeoutMs,
    });
  } catch {
    return unavailableStatus();
  }
  const answer = parseAnswer(result);
  if (!answer) return unavailableStatus();
  if (!answer.trusted) {
    return unavailableStatus([{
      id: "accessibility",
      say: "macOS must allow TheDelegator to control other apps.",
      fix: "System Settings, Privacy & Security, Accessibility: switch on the app that runs the hub",
    }]);
  }
  if (answer.locked || answer.noSession) return unavailableStatus();
  return { ready: true, display: "mac", ways: ["direct", "own", "front"], missing: [] };
}

/** Describes the helper; never starts it. The stable full path is the TCC identity. */
export function helper({ env = process.env } = {}) {
  return { command: "/usr/bin/osascript", args: ["-l", "JavaScript", helperPath], env: { ...env } };
}
