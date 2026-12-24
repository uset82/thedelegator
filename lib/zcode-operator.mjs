import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

// The assignment key stays workbuddy to preserve authorship, reservations and
// review exclusions. Re-read on every mutation, including in long-lived MCP.
export function readZCodeOperator(repoRoot = process.cwd()) {
  const dir = join(repoRoot, ".delegator");
  const path = join(dir, "zcode.json");
  const blocked = { state: "blocked" };
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return { state: "absent" };
    if (!lstatSync(dir).isDirectory() || !stat.isFile() || stat.nlink !== 1 || stat.size > 65536) return blocked;
    const m = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    if (m?.version !== 1 || m.slot !== "workbuddy" || m.executor !== "zcode" || m.active !== true ||
        typeof m.activatedAt !== "string" || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d\d:\d\d)$/.test(m.activatedAt)) {
      return blocked;
    }
    const since = Date.parse(m.activatedAt);
    return Number.isFinite(since) && since <= Date.now() ? { state: "active", since } : blocked;
  } catch {
    return blocked;
  }
}

// Local operator interlock, not authentication. Project permissions and
// per-session reservations still apply independently.
export function assertSlotOperator(repoRoot, actor) {
  if (String(actor ?? "").trim().toLowerCase() !== "workbuddy") return;
  const { state } = readZCodeOperator(repoRoot);
  if (state === "absent" && process.env.OMAI_EXECUTOR !== "zcode") return;
  if (state === "active" && process.env.OMAI_EXECUTOR === "zcode") return;
  throw new Error(state === "active"
    ? "WorkBuddy is retired. Use the ZCode handoff and a fresh ZCode session."
    : "ZCode handoff is pending or invalid. Reconcile the operator before writing.");
}

export function slotDisplay(repoRoot, name) {
  if (name !== "workbuddy") return {};
  const { state } = readZCodeOperator(repoRoot);
  if (state === "active") return { executor: "zcode", displayName: "ZCode", title: "ZCode Technical Co-Leader" };
  if (state === "blocked") return { executor: null, displayName: "Handoff pending", title: "Handoff pending" };
  return {};
}
