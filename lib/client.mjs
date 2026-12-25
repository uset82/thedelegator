/**
 * TheDelegator Agent Auto-Join Client
 *
 * Runs inside any IDE terminal (Cursor, Claude Code, Codex, Antigravity) to
 * connect to the live chat room and receive tasks.
 */

export async function joinChatRoom({
  agentName,
  // Sent only when somebody asked for them. A made-up default looked like a
  // deliberate change and replaced the role and the files the team file gave.
  role = null,
  branch = null,
  owns = null,
  // The address the hub binds. "localhost" can resolve to ::1 first, which
  // Node 18's fetch does not fall back from.
  serverUrl = "http://127.0.0.1:4141",
} = {}) {
  const cleanName = String(agentName || "").trim().toLowerCase();
  if (!cleanName) {
    console.error("❌ Say who is joining: --agent=<name>");
    process.exitCode = 2;
    return;
  }

  console.log(`\n⚡ Connecting ${cleanName.toUpperCase()} to TheDelegator Live Chat at ${serverUrl}...`);

  try {
    // 1. Register agent in workspace
    const regRes = await fetch(`${serverUrl}/api/agents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: cleanName,
        ...(role ? { role } : {}),
        ...(branch ? { branch } : {}),
        ...(owns ? { owns: typeof owns === "string" ? owns.split(",").map((s) => s.trim()).filter(Boolean) : owns } : {}),
        // No title: a generated one would overwrite whatever the manifest
        // already calls this agent. The server keeps the existing name.
      }),
    });

    if (!regRes.ok) {
      // A refused lane is the most likely rejection and the most actionable,
      // so say which lane it collided with rather than only a status code.
      const detail = await regRes.json().catch(() => null);
      if (detail?.error) {
        console.error(`
❌ ${detail.error}`);
        for (const c of detail.conflicts ?? []) console.error(`   ${c}`);
        console.error(`
Pick files nobody owns, or ask the user which ones are yours.`);
        process.exitCode = 1;
        return;
      }
      throw new Error(`Registration failed with status ${regRes.status}`);
    }

    const joined = await regRes.json().catch(() => ({}));
    console.log(`✔ Registered. Your files: ${(joined.agent?.owns ?? []).join(", ") || "none yet"}`);
    for (const line of joined.notes ?? []) console.log(`  ${line}`);
    console.log(`📡 Type a message and press Enter to post it to the team chat:\n`);

    // 2. Listen to stdin to allow interactive messaging from IDE terminal
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", async (chunk) => {
      const text = chunk.trim();
      if (!text) return;
      const posted = await fetch(`${serverUrl}/api/message`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        // Identity travels as a field. Prefixing it into the text made every
        // agent responsible for labelling itself, and the label was then just
        // prose the UI could not style or filter on.
        body: JSON.stringify({ content: text, sender: cleanName, target: "all" }),
      }).catch((err) => ({ ok: false, json: async () => ({ error: err.message }) }));
      const { error, note } = await posted.json().catch(() => ({}));
      if (!posted.ok) console.error(`❌ Not sent: ${error ?? "the hub refused it"}`);
      else if (note) console.log(`  ${note}`);
    });
  } catch (err) {
    console.error(`❌ Could not connect to TheDelegator at ${serverUrl}: ${err.message}`);
    console.error(`Start it in the project folder: npx thedelegator open`);
  }
}
