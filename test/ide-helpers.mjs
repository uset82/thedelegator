/**
 * IDEs without the IDE: what each one sends to its hooks, where it reads the
 * answer, and a window that works like the real thing. The inputs follow what
 * each IDE documents (the links are in lib/hooks/dialects.mjs).
 *
 * Not a test file itself: npm test runs test/*.test.mjs only.
 */

import { execFile, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { childEnv } from "./helpers.mjs";
import { CLI, HOOK, atEnd, stop } from "./team-helpers.mjs";

/** An IDE's window without the marks of the shell the tests run in. */
export const cleanEnv = () => Object.fromEntries(Object.entries(childEnv()).filter(([k]) => !/^(?:CLAUDE|CODEX|CURSOR|GEMINI|ANTIGRAVITY|ZCODE|CODEBUDDY|AI_AGENT|DELEGATOR)/.test(k)));

/** One call of the real bin/hook.mjs. */
export function hook({ ide, event, root, input, env = {}, file = HOOK, agent = null }) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [file, `--ide=${ide}`, `--event=${event}`, `--root=${root}`, ...(agent ? [`--agent=${agent}`] : [])], { env: { ...cleanEnv(), CLAUDE_CODE_SESSION_ATTENDED: "0", DELEGATOR_LISTEN: "0", ...env }, windowsHide: true });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (err += d));
    child.on("error", fail);
    child.on("close", (code) => done({ code, out, err, json: out ? JSON.parse(out) : null }));
    child.stdin.end(typeof input === "string" ? input : JSON.stringify(input));
  });
}

const likeClaude = {
  base: (root) => ({ session_id: "s1", transcript_path: "", cwd: root, permission_mode: "default" }),
  edit: (path) => ({ tool_name: "Edit", tool_input: { file_path: path, old_string: "a", new_string: "b" }, tool_use_id: "t1" }),
  shell: (command) => ({ tool_name: "Bash", tool_input: { command } }),
  prompt: (text) => ({ prompt: text }),
  end: { stop_hook_active: false, last_assistant_message: "Done." },
  text: (j) => j?.hookSpecificOutput?.additionalContext,
  denied: (j) => j?.hookSpecificOutput?.permissionDecision === "deny" && j.hookSpecificOutput.permissionDecisionReason,
  again: (j) => j?.decision === "block" && j.reason,
  refused: (j) => j?.decision === "block" && j.reason,
};

/** What each IDE sends, and where each one reads our answer. */
export const SPEAKS = {
  claude_code: { ...likeClaude, base: (root) => ({ ...likeClaude.base(root), transcript_path: join(root, "none.jsonl") }) },
  codex: {
    ...likeClaude,
    base: (root) => ({ session_id: "s1", transcript_path: null, cwd: root, model: "gpt-6-sol", turn_id: "u1" }),
    edit: (path) => ({ tool_name: "apply_patch", tool_input: { command: `*** Begin Patch\n*** Update File: ${path}\n@@\n-a\n+b\n*** End Patch` } }),
  },
  antigravity: {
    promptEvent: "turn",
    quiet: {},
    base: (root) => ({ conversationId: "s1", workspacePaths: [root], modelName: "gemini-4-pro", cwd: root }),
    edit: (path) => ({ toolCall: { id: "t1", name: "write_file", args: { Path: path, Content: "b" } } }),
    shell: (command) => ({ toolCall: { id: "t1", name: "run_command", args: { CommandLine: command } } }),
    prompt: (text) => ({ lastUserInput: text, invocationNum: 0 }),
    end: { terminationReason: "completed", fullyIdle: true },
    text: (j) => j?.injectSteps?.[0]?.systemMessage?.systemMessage,
    denied: (j) => j?.decision === "deny" && j.reason,
    again: (j) => j?.decision === "continue" && j.reason,
    refused: (j) => j?.terminationBehavior === "terminate" && j.injectSteps[0].errorMessage.userMessage,
  },
  cursor: {
    quiet: {},
    base: (root) => ({ conversation_id: "s1", generation_id: "g1", model: "composer-3", cursor_version: "3.35.11", workspace_roots: [root], user_email: "somebody@example.test" }),
    edit: (path) => ({ tool_name: "Write", tool_input: { file_path: path, contents: "b" } }),
    shell: (command) => ({ tool_name: "Shell", tool_input: { command } }),
    prompt: (text) => ({ prompt: text, attachments: [] }),
    end: { status: "completed", loop_count: 0 },
    text: (j) => j?.additional_context,
    denied: (j) => j?.permission === "deny" && j.agent_message,
    again: (j) => j?.followup_message,
    refused: (j) => j?.continue === false && j.user_message,
  },
  zcode: {
    ...likeClaude,
    edit: (path) => ({ tool_name: "Write", tool_input: { file_path: path, content: "b" } }),
    refused: (j) => j?.continue === false && j.stopReason,
  },
  workbuddy: {
    ...likeClaude,
    base: (root) => ({ ...likeClaude.base(root), generation_id: "g1" }),
    end: { stop_hook_active: false },
    again: (j) => j?.decision === "block" && j.reason,
    refused: (j) => j?.continue === false && j.stopReason,
  },
  dsh: { ...likeClaude },
};

/** What each IDE calls itself when it connects to the team's tools. WorkBuddy gives the name of the entry in its settings. */
export const CLIENTS = { claude_code: "claude-code", codex: "codex-mcp-client", antigravity: "antigravity-client", cursor: "cursor-vscode", zcode: "zcode", workbuddy: "thedelegator", dsh: "dsh-mcp-client" };

/** The team's tools as an IDE gets them: the real program, over its pipe. */
class Tools {
  constructor(t, { ide, root, folder, bare }) {
    this.child = spawn(process.execPath, [CLI, "mcp", ...(bare ? [] : [`--root=${root}`])], { cwd: folder, env: cleanEnv(), stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    this.waiting = new Map();
    this.n = 0;
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      const said = JSON.parse(line);
      this.waiting.get(said.id)?.(said);
      this.waiting.delete(said.id);
    });
    atEnd(t, () => stop(this.child));
    this.ready = this.ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: CLIENTS[ide] ?? "test", version: "1" } });
  }

  ask(method, params) {
    const id = ++this.n;
    return new Promise((done) => {
      this.waiting.set(id, done);
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async call(name, args) {
    await this.ready;
    const { result, error } = await this.ask("tools/call", { name, arguments: args });
    const text = result?.content?.map((c) => c.text).join("\n") ?? "";
    if (error || result.isError) throw new Error(error?.message ?? text);
    // Every answer ends with a word about what waits. The result itself comes first.
    return { text, ...(result.structuredContent ?? JSON.parse(result.content[0].text)) };
  }
}

/**
 * One window of an IDE at work. Without `ide` it is one that has no hooks: it
 * only knows what the tools say, and asks them itself.
 *
 *   opens, isAsked   the text TheDelegator gives it at that moment
 *   edits, runs      { denied, told }: it happens for real unless it is denied
 *   finishes         what it has to do first, or null when its turn is over
 */
export class Window {
  constructor(t, { ide = null, name, root, folder = root, bare = false }) {
    Object.assign(this, { t, ide, name, root, folder, bare, speaks: ide && SPEAKS[ide], turns: 0 });
  }

  call(event, input = {}, env = {}) {
    const base = this.speaks.base(this.folder);
    for (const key of ["session_id", "conversation_id", "conversationId"]) if (key in base) base[key] = `${this.name}-window`;
    return hook({ ide: this.ide, event, root: this.root, input: { ...base, ...input }, env });
  }

  async at(event, input) {
    if (!this.ide) return null;
    const said = await this.call(event, input);
    if (said.code !== 0) throw new Error(`${this.ide} ${event}: ${said.err}`);
    return said.json;
  }

  /** An IDE without hooks reads its next step by itself. */
  async asks() {
    return (await this.tool("delegator_next", {})).text;
  }

  tool(name, args = {}) {
    this.tools ??= new Tools(this.t, this);
    const signed = { delegator_assign: "sender", delegator_decide: "sender", delegator_send: "sender", delegator_correct: "sender", delegator_withdraw: "sender", delegator_release: "sender", delegator_allow: "sender", delegator_watch: "sender" }[name] ?? "agent";
    return this.tools.call(name, { [signed]: this.name, ...args });
  }

  async opens() {
    return this.ide ? (this.speaks.text(await this.at("start", { source: "startup" })) ?? "") : this.asks();
  }

  /** A prompt, and its first tool: that is when Cursor gets what others get with the prompt. */
  async isAsked(prompt = `Go on (${++this.turns}).`) {
    if (!this.ide) return this.asks();
    const first = this.speaks.text(await this.at(this.speaks.promptEvent ?? "prompt", this.speaks.prompt(prompt)));
    const then = this.speaks.text(await this.at("after", { ...this.speaks.shell("git status"), tool_response: "" }));
    return [first, then].filter(Boolean).join("\n\n");
  }

  async edits(path, content) {
    const said = await this.at("before", this.speaks?.edit(join(this.folder, path)));
    const denied = (said && this.speaks.denied(said)) || null;
    if (!denied) {
      mkdirSync(dirname(join(this.folder, path)), { recursive: true });
      writeFileSync(join(this.folder, path), content);
    }
    const after = await this.at("after", this.speaks?.edit(join(this.folder, path)));
    return { denied, told: [said, after].map((j) => j && this.speaks.text(j)).filter(Boolean).join("\n\n") };
  }

  async runs(command) {
    const said = await this.at("before", this.speaks?.shell(command));
    const denied = (said && this.speaks.denied(said)) || null;
    if (denied) return { denied, out: "" };
    const env = { ...cleanEnv(), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test", GIT_CONFIG_NOSYSTEM: "1" };
    const out = await new Promise((done, fail) => execFile(command, { cwd: this.folder, shell: true, encoding: "utf8", env, windowsHide: true }, (err, stdout) => (err ? fail(err) : done(stdout.trim()))));
    return { denied, out };
  }

  ending() {
    const words = `That was turn ${++this.turns}.`;
    const end = this.speaks.end;
    return { ...end, ...("last_assistant_message" in end ? { last_assistant_message: words } : {}), prompt_id: words };
  }

  async finishes() {
    return this.ide ? this.speaks.again(await this.at("end", this.ending())) || null : null;
  }

  /** The same end with you at the window: it goes on listening, and gets what comes in as its next turn. */
  async listens() {
    const input = this.ending();
    const you = { DELEGATOR_LISTEN: "1", CLAUDE_CODE_SESSION_ATTENDED: "1" };
    // Claude Code calls two at the same moment, and the second one runs beside the chat.
    const [first, beside] = await Promise.all([this.call("end", input, you), this.ide === "claude_code" ? this.call("listen", input, you) : null]);
    if (beside) return (beside.code === 2 && beside.err) || null;
    return this.speaks.again(first.json) || null;
  }

  closes() {
    return this.at("close", { reason: "exit" });
  }
}

/** `delegator chat` as you start it, and your page in a browser. */
export async function realHub(t, root) {
  const child = spawn(process.execPath, [CLI, "chat", "--port=0", "--no-telemetry-logs"], { cwd: root, env: { ...cleanEnv(), DELEGATOR_DISABLE_PULSE: "1" }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  atEnd(t, () => stop(child));
  let out = "";
  const url = await new Promise((done, fail) => {
    const look = (chunk) => {
      out += chunk;
      const found = /Team chat:\s+(?:\x1b\[\d+m)*(http:\/\/[^\s\x1b]+)/.exec(out)?.[1];
      if (found) done(found);
    };
    child.stdout.on("data", look);
    child.stderr.on("data", look);
    child.on("exit", () => fail(new Error(`The hub stopped: ${out}`)));
  });
  const ask = async (path, options) => {
    const res = await fetch(`${url}${path}`, options);
    return { status: res.status, ...(await res.json()) };
  };
  return {
    url,
    /** You, on the page. */
    you: (path, body) => ask(path, { method: "POST", headers: { "content-type": "application/json", origin: url }, body: JSON.stringify(body) }),
    program: (path, body) => ask(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    get: (path) => ask(path),
    /** What the page shows, as soon as it fits. Files of other programs take the hub a moment. */
    async sees(fits, what = "the page shows it", path = "/api/chat") {
      let last = null;
      for (const until = Date.now() + 6000; Date.now() < until; await new Promise((r) => setTimeout(r, 60))) {
        last = await ask(path);
        const hit = fits(last);
        if (hit) return hit;
      }
      throw new Error(`Not within 6 seconds: ${what}\n${JSON.stringify(last.items?.slice(-4) ?? last, null, 1).slice(0, 3000)}`);
    },
  };
}
