/**
 * Seven IDEs, one set of events.
 *
 * Each IDE names its events, its tools and its answers in its own way. This
 * file translates both ways and decides nothing. What they document:
 *
 *   Claude Code  https://code.claude.com/docs/en/hooks
 *   Codex        https://learn.chatgpt.com/docs/hooks
 *   Antigravity  https://antigravity.google/docs/hooks/
 *   Cursor       https://cursor.com/docs/hooks
 *   ZCode        https://zcode.z.ai/en/docs/hooks
 *   WorkBuddy    https://www.codebuddy.ai/docs/cli/hooks (its engine, CodeBuddy)
 *   DeepSeek     its bridge for Claude Code's hooks
 *   OpenCode     https://opencode.ai/docs/mcp-servers and its plugin events
 *                (`tool.execute.*`, `chat.message`, `event`). It reads MCP
 *                servers from opencode.json `mcp.<name>`; it has no native
 *                command-hook config, so install-hooks installs tools only
 *                and OpenCode polls with delegator next / delegator_wait.
 *
 * Our events: start, prompt, before, after, end, stopped (you pressed stop),
 * close. Two belong to one IDE: `listen` is Claude Code's second end, which
 * runs beside its chat, and `turn` is what Antigravity has before every call
 * of its model.
 */

// ── what comes in ────────────────────────────────────────────────────────────

const text = (v) => (typeof v === "string" && v.trim() ? v : null);

function object(v) {
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return {};
    }
  }
  return v && typeof v === "object" && !Array.isArray(v) ? v : {};
}

/** Cursor may write C:\x as /c:/x. */
const folder = (v) => text(v)?.replace(/^\/(?=[a-z]:[\\/])/i, "") ?? null;

const EDITS = /^(?:write|edit|patch|multi_?edit|notebook_?edit|apply_?patch|write_file|edit_file|create_file|delete|delete_file|write_to_file|(?:multi_)?replace_file_content|str_replace)$/i;
const SHELLS = /^(?:bash|shell|powershell|run_command|run_terminal_cmd|exec_command|shell_command|local_shell)$/i;
const PATH_KEYS = ["file_path", "filePath", "path", "Path", "target_file", "TargetFile", "AbsolutePath", "notebook_path"];

/** The files in a patch as Codex and ZCode write it. */
const patchPaths = (patch) => [...String(patch ?? "").matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+?)[ \t]*\r?$/gm)].map((m) => m[1]);

/** `["bash", "-lc", "npm test"]` is a command too. */
const commandOf = (v) => (Array.isArray(v) ? (/^-\w*c$|^-command$/i.test(v[1] ?? "") ? String(v[2] ?? "") : v.join(" ")) : (text(v) ?? ""));

/** { kind: "edit" | "shell" | "mcp" | "other", name, paths, command, cwd, server, args } */
function toolOf(d) {
  const call = object(d.toolCall);
  const name = text(d.tool_name) ?? text(call.name) ?? text(d.tool) ?? text(d.toolName);
  if (!name) return null;
  const args = object(d.tool_input ?? call.args ?? d.args ?? d.toolArgs ?? d.input);
  const base = { name, args, paths: [], command: "", cwd: folder(args.workdir) ?? folder(args.working_directory) ?? folder(args.Cwd) };

  if (name === "call_mcp_tool") return { ...base, kind: "mcp", server: text(args.ServerName) ?? "", name: text(args.ToolName) ?? "", args: object(args.Arguments) };
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name) ?? /^mcp_([^_]+)_(.+)$/.exec(name);
  if (mcp) return { ...base, kind: "mcp", server: mcp[1], name: mcp[2] };
  // Cursor doesn't say which server a tool is from.
  if (/^MCP:/.test(name)) return { ...base, kind: "mcp", server: text(d.mcp_server_name), name: name.slice(4) };

  if (EDITS.test(name)) {
    const many = Array.isArray(args.edits) ? args.edits.map((e) => text(e?.file_path)) : [];
    const paths = [...PATH_KEYS.map((k) => text(args[k])), ...many, ...["command", "patch", "input"].flatMap((k) => patchPaths(commandOf(args[k])))];
    return { ...base, kind: "edit", paths: [...new Set(paths.filter(Boolean).map((p) => folder(p)))] };
  }
  if (SHELLS.test(name)) {
    const command = commandOf(args.command ?? args.CommandLine ?? args.cmd);
    // Codex can send a patch through its shell.
    return { ...base, kind: "shell", command, paths: command.includes("*** Begin Patch") ? patchPaths(command) : [] };
  }
  return { ...base, kind: "other" };
}

const partsText = (parts) =>
  Array.isArray(parts) ? text(parts.map((p) => (typeof p?.text === "string" ? p.text : "")).filter(Boolean).join("\n")) : null;

/** What a hook was told, in one shape. */
export function readInput(ide, raw) {
  const d = object(raw);
  return {
    session: text(d.session_id) ?? text(d.sessionID) ?? text(d.sessionId) ?? text(d.rootConversationId) ?? text(d.conversationId) ?? text(d.conversation_id),
    cwd: folder(d.cwd) ?? folder(d.directory) ?? folder(d.worktree) ?? folder(d.workspace_roots?.[0]) ?? folder(d.workspacePaths?.[0]),
    model: text(d.model) ?? text(d.model?.id) ?? text(d.model?.modelID) ?? text(d.modelID) ?? text(d.modelName),
    transcript: text(d.transcript_path) ?? text(d.transcriptPath),
    prompt: text(d.prompt) ?? text(d.lastUserInput) ?? text(d.message) ?? partsText(d.parts),
    source: text(d.source),
    turnId: text(d.prompt_id) ?? text(d.turn_id) ?? text(d.generation_id) ?? text(d.callID),
    tool: toolOf(d),
    /** A helper the IDE's agent started. Text for it never reaches the agent itself. */
    helper: Boolean(text(d.agent_id)),
    /** You stopped it, or it broke. Then nothing sends it back to work. */
    halted: /abort|cancel|interrupt|error|user_?stop/i.test(`${d.status ?? ""} ${d.terminationReason ?? ""}`),
    lastWords: text(d.last_assistant_message) ?? text(d.lastAssistantMessage) ?? "",
    /** Cursor can run Claude Code's hooks as well. It has its own, so these stay quiet there. */
    foreign: ide !== "cursor" && (d.cursor_version !== undefined || (d.conversation_id !== undefined && d.workspace_roots !== undefined)),
  };
}

// ── what goes back ───────────────────────────────────────────────────────────

/** When an IDE takes extra text for its model. Elsewhere it waits for the next moment that does. */
const TAKES_TEXT = {
  claude_code: ["start", "prompt", "before", "after"],
  codex: ["start", "prompt", "before", "after"],
  workbuddy: ["start", "prompt", "before", "after"],
  zcode: ["start", "prompt", "after"],
  dsh: ["start", "prompt", "after"],
  antigravity: ["start", "turn"],
  cursor: ["start", "after"],
  opencode: ["start", "prompt", "before", "after"],
};
export const takesText = (ide, event) => (TAKES_TEXT[ide] ?? []).includes(event);

const CLAUDE_NAMES = { start: "SessionStart", prompt: "UserPromptSubmit", before: "PreToolUse", after: "PostToolUse" };

function likeClaude(ide, event, { deny, add, again, refuse }) {
  if (event === "listen") return again ? { stderr: again, code: 2 } : null;
  if (event === "end") {
    if (!again) return null;
    return ide === "workbuddy" ? { continue: false, reason: again } : { decision: "block", reason: again };
  }
  if (event === "prompt" && refuse) return ide === "zcode" || ide === "workbuddy" ? { continue: false, stopReason: refuse, reason: refuse } : { decision: "block", reason: refuse };
  const hookEventName = CLAUDE_NAMES[event];
  if (deny) return { hookSpecificOutput: { hookEventName, permissionDecision: "deny", permissionDecisionReason: deny } };
  return add ? { hookSpecificOutput: { hookEventName, additionalContext: add } } : null;
}

function antigravity(event, { deny, add, again, refuse }) {
  if (event === "before") return deny ? { decision: "deny", reason: deny } : {};
  if (event === "end") return again ? { decision: "continue", reason: again } : { decision: "stop" };
  if (event === "turn" && refuse) return { injectSteps: [{ errorMessage: { userMessage: refuse } }], terminationBehavior: "terminate" };
  return add ? { injectSteps: [{ systemMessage: { systemMessage: add } }] } : {};
}

function cursor(event, { deny, toUser, add, again, refuse }) {
  if (event === "prompt") return refuse ? { continue: false, user_message: refuse } : { continue: true };
  if (event === "before") return deny ? { permission: "deny", user_message: toUser ?? deny.split("\n")[0], agent_message: deny } : {};
  if (event === "end") return again ? { followup_message: again } : {};
  return add ? { additional_context: add } : {};
}

/** JSON in plain ASCII: PowerShell and cmd.exe can't damage what isn't there. */
export const ascii = (value) => JSON.stringify(value).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/**
 * Our answer in an IDE's own words. All of them are optional:
 *   deny     stop this tool call, with the reason for the IDE
 *   toUser   with deny: what you see
 *   add      text for the IDE's model
 *   again    don't finish yet, and what to do first
 *   refuse   don't send this prompt, and what you see instead
 *
 * With nothing to say every IDE carries on by itself: TheDelegator never
 * approves anything in its name.
 *
 * @returns {{ stdout: string, stderr: string, code: number }}
 */
export function writeAnswer(ide, event, answer = {}) {
  const said = ide === "antigravity" ? antigravity(event, answer) : ide === "cursor" ? cursor(event, answer) : likeClaude(ide, event, answer);
  if (said?.stderr) return { stdout: "", stderr: said.stderr, code: said.code };
  return { stdout: said ? ascii(said) : "", stderr: "", code: 0 };
}
