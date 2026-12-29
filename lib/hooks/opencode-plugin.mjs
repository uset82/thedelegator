/**
 * The OpenCode plugin that install-hooks writes to
 * `.opencode/plugins/thedelegator.mjs`.
 *
 * Zero extra packages: Node built-ins only. The generated file talks to
 * bin/hook.mjs the same way every other IDE's hooks do, then wakes an idle
 * session in process when a team message arrives.
 */

import { resolve } from "node:path";

const slash = (path) => String(path).replaceAll("\\", "/");

/** Source of the plugin OpenCode loads from `.opencode/plugins/`. */
export function opencodePluginSource({ pkg, root }) {
  const hook = slash(resolve(pkg, "bin", "hook.mjs"));
  const project = slash(resolve(root));
  return `/**
 * TheDelegator for OpenCode. Written by delegator install-hooks.
 * Calls node ${hook} --ide=opencode --event=...
 */
import { spawn } from "node:child_process";
import { existsSync, watch } from "node:fs";
import { join } from "node:path";

const HOOK = ${JSON.stringify(hook)};
const ROOT = ${JSON.stringify(project)};
const MESSAGES = join(ROOT, ".delegator", "messages");
const MOST_MS = 55 * 60 * 1000;
const FALLBACK_MS = 2000;

const watching = new Map();

function payload(sessionID, extra = {}) {
  return {
    sessionID,
    session_id: sessionID,
    cwd: ROOT,
    directory: ROOT,
    ...extra,
  };
}

function sessionOf(event) {
  return event?.properties?.sessionID
    ?? event?.properties?.info?.id
    ?? event?.data?.sessionID
    ?? event?.sessionID
    ?? null;
}

function callHook(event, input) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [HOOK, "--ide=opencode", "--event=" + event, "--root=" + ROOT], {
      cwd: ROOT,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: process.env,
    });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { out += chunk; });
    child.on("error", () => done(null));
    child.on("close", () => {
      try { done(out.trim() ? JSON.parse(out) : null); }
      catch { done(null); }
    });
    child.stdin.end(JSON.stringify(input ?? {}));
  });
}

function againOf(answer) {
  if (!answer || typeof answer !== "object") return null;
  if (typeof answer.reason === "string" && answer.reason.trim()) return answer.reason;
  const extra = answer.hookSpecificOutput?.additionalContext;
  return typeof extra === "string" && extra.trim() ? extra : null;
}

function deniedOf(answer) {
  const decision = answer?.hookSpecificOutput?.permissionDecision;
  return decision === "deny" ? (answer.hookSpecificOutput.permissionDecisionReason || "TheDelegator stopped this tool.") : null;
}

async function wake(client, sessionID, text) {
  const body = { parts: [{ type: "text", text }] };
  const path = { id: sessionID };
  try {
    if (typeof client?.session?.promptAsync === "function") {
      await client.session.promptAsync({ path, body, sessionID, text });
      return;
    }
  } catch {}
  try {
    if (typeof client?.session?.prompt === "function") {
      await client.session.prompt({ path, body, sessionID, text });
    }
  } catch {}
}

function stopWatch(sessionID) {
  const current = watching.get(sessionID);
  if (!current) return;
  watching.delete(sessionID);
  try { current.watcher?.close(); } catch {}
  clearInterval(current.timer);
  clearTimeout(current.limit);
}

async function listen(client, sessionID, extra) {
  if (process.env.DELEGATOR_LISTEN === "0") return;
  stopWatch(sessionID);
  const started = Date.now();
  let busy = false;
  const look = async () => {
    if (busy || !watching.has(sessionID)) return;
    busy = true;
    try {
      const answer = await callHook("end", payload(sessionID, extra));
      const again = againOf(answer);
      if (again) {
        stopWatch(sessionID);
        await wake(client, sessionID, again);
      }
    } finally {
      busy = false;
    }
  };
  let watcher = null;
  try {
    if (existsSync(MESSAGES)) watcher = watch(MESSAGES, { persistent: false }, () => { void look(); });
  } catch {}
  const timer = setInterval(() => { void look(); }, FALLBACK_MS);
  const limit = setTimeout(() => stopWatch(sessionID), MOST_MS);
  watching.set(sessionID, { watcher, timer, limit, started });
}

async function onIdle(client, sessionID, extra) {
  const answer = await callHook("end", payload(sessionID, extra));
  const again = againOf(answer);
  if (again) {
    await wake(client, sessionID, again);
    return;
  }
  await listen(client, sessionID, extra);
}

async function onTool(event, input, output, extra) {
  const sessionID = input?.sessionID ?? extra?.sessionID ?? null;
  const args = output?.args ?? input?.args ?? input?.input ?? {};
  const answer = await callHook(event, payload(sessionID, {
    ...extra,
    tool_name: input?.tool ?? input?.name,
    tool_input: args,
    callID: input?.callID ?? input?.id,
  }));
  if (event === "before") {
    const denied = deniedOf(answer);
    if (denied) throw new Error(denied);
  }
}

function v1(ctx) {
  const client = ctx?.client ?? ctx;
  const extra = { serverUrl: ctx?.serverUrl?.href ?? ctx?.serverUrl ?? undefined };
  return {
    event: async ({ event }) => {
      const type = event?.type;
      const sessionID = sessionOf(event);
      if (!sessionID) return;
      if (type === "session.created") {
        stopWatch(sessionID);
        await callHook("start", payload(sessionID, extra));
        return;
      }
      if (type === "session.idle") {
        await onIdle(client, sessionID, extra);
        return;
      }
      if (type === "session.deleted") {
        stopWatch(sessionID);
        await callHook("close", payload(sessionID, extra));
      }
    },
    "tool.execute.before": async (input, output) => onTool("before", input, output, extra),
    "tool.execute.after": async (input, output) => onTool("after", input, output, extra),
    dispose: async () => { for (const id of [...watching.keys()]) stopWatch(id); },
  };
}

export const TheDelegator = async (ctx) => v1(ctx);

export default {
  id: "thedelegator",
  async server(ctx) {
    return v1(ctx);
  },
  async setup(ctx) {
    const extra = { serverUrl: ctx?.location?.directory ?? undefined };
    const client = {
      session: {
        promptAsync: async ({ sessionID, text, path, body }) => {
          const id = sessionID ?? path?.id;
          const words = text ?? body?.parts?.map((part) => part.text).filter(Boolean).join("\\n") ?? "";
          if (typeof ctx?.session?.prompt === "function") return ctx.session.prompt({ sessionID: id, text: words });
        },
        prompt: async ({ sessionID, text, path, body }) => {
          const id = sessionID ?? path?.id;
          const words = text ?? body?.parts?.map((part) => part.text).filter(Boolean).join("\\n") ?? "";
          if (typeof ctx?.session?.prompt === "function") return ctx.session.prompt({ sessionID: id, text: words });
        },
      },
    };
    const hooks = v1({ client, serverUrl: extra.serverUrl });
    const controller = new AbortController();
    if (ctx?.event?.subscribe) {
      void (async () => {
        try {
          for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
            await hooks.event({ event });
          }
        } catch {}
      })();
    }
    if (ctx?.tool?.hook) {
      await ctx.tool.hook("execute.before", async (event) => {
        await hooks["tool.execute.before"](
          { tool: event.tool, sessionID: event.sessionID, callID: event.id ?? event.callID },
          { args: event.input ?? event.args ?? {} },
        );
      });
      await ctx.tool.hook("execute.after", async (event) => {
        await hooks["tool.execute.after"](
          { tool: event.tool, sessionID: event.sessionID, callID: event.id ?? event.callID, args: event.input ?? event.args ?? {} },
          { args: event.input ?? event.args ?? {} },
        );
      });
    }
    return () => {
      controller.abort();
      void hooks.dispose();
    };
  },
};

export const TheDelegatorPlugin = TheDelegator;
`;
}
