import { findChatBox, isInside, TARGETS } from "./targets.mjs";

function visible(c) {
  const p = c?.place;
  return !c?.secret && c?.on !== false && Array.isArray(p) && p.length === 4 &&
    p.every(Number.isFinite) && p[2] > 0 && p[3] > 0;
}

function short(c, max) {
  const text = [c.name, c.value, c.hint].find(s => typeof s === "string" && s.trim())?.trim();
  return text && text.length <= max && !/[\r\n]/.test(text) ? text : "";
}

// A transcript can quote the exact notice. Ignore its items, even at the
// bottom of a scrollable history, and never read the editable field itself.
function inHistory(c, controls) {
  return controls.some(parent => isInside(c, parent) && (
    ["item", "list"].includes(parent.role) ||
    (["group", "document"].includes(parent.role) && /\b(chat history|transcript|conversation|messages?|assistant|user)\b/i.test(parent.name) && !parent.name?.endsWith("?"))
  ));
}

function beside(c, box) {
  const [x, y, w, h] = c.place;
  const [left, top, width, height] = box.place;
  if (h > 48) return false;
  const gap = top - y - h;
  const above = gap >= 0 && gap <= 32 && x + w / 2 >= left && x + w / 2 <= left + width;
  const side = y + h / 2 >= top && y + h / 2 <= top + height &&
    ((x >= left + width && x - left - width <= 32) || (x + w <= left && left - x - w <= 32));
  return above || side;
}

function line(c) {
  const text = [c.name, c.value, c.hint].find(s => typeof s === "string" && s.trim())?.trim();
  return text && !/[\r\n]/.test(text) ? text : "";
}

function overBox(c, box, maxGap) {
  const [x, y, w, h] = c.place;
  const [left, top, width] = box.place;
  if (h > 48) return false;
  const gap = top - y - h;
  return gap >= 0 && gap <= maxGap && x + w / 2 >= left && x + w / 2 <= left + width;
}

function sameRow(a, b) {
  const ay = a.place[1] + a.place[3] / 2;
  const by = b.place[1] + b.place[3] / 2;
  return Math.abs(ay - by) <= Math.max(a.place[3], b.place[3]) / 2 + 4;
}

const ZCODE_QUOTA = /^Your (.+?) quota has been used up\. Switch to a Coding Plan subscription, or wait for the quota to reset\.?$/i;

function zcodeOut(seen, box) {
  const notices = [];
  for (const c of seen) {
    if (c.role !== "text" || inHistory(c, seen) || !overBox(c, box, 48)) continue;
    const said = line(c);
    const match = ZCODE_QUOTA.exec(said);
    if (!match) continue;
    const upgrade = seen.find(b => b.role === "button" && /^Upgrade$/i.test(short(b, 80)) && sameRow(c, b));
    if (!upgrade) continue;
    notices.push({ say: `Your ${match[1]} quota has been used up.`, until: null });
  }
  return notices;
}

export function outOf(controls, target, now = Date.now()) {
  const seen = controls.filter(visible);
  const { box } = findChatBox(seen, target.box);
  if (!box) return null;
  const notices = [];
  for (const c of seen) {
    if (c.role !== "text" || !beside(c, box) || inHistory(c, seen)) continue;
    const say = short(c, 120);
    if (/^no balance available[.!]?$/i.test(say)) {
      notices.push({ say, until: null });
      continue;
    }
    if (!/^resets in \d+ (?:days?|hours?|minutes?)(?:(?:, | and )\d+ (?:days?|hours?|minutes?)){0,2}\.?$/i.test(say)) continue;
    let minutes = 0;
    for (const [, n, unit] of say.toLowerCase().matchAll(/(\d+) ([dhm])/g)) {
      minutes += Number(n) * { d: 1440, h: 60, m: 1 }[unit];
    }
    const start = new Date(typeof now === "function" ? now() : now);
    const end = new Date(start.getTime() + minutes * 60000);
    if (minutes > 0 && Number.isFinite(end.getTime())) notices.push({ say, until: end.toISOString() });
  }
  notices.push(...zcodeOut(seen, box));
  return notices.length === 1 ? notices[0] : null;
}

// Cursor puts its approval controls inside the transcript, beside quoted prose.
// Only the compact Skip/Run pair to the right of the mode selector counts.
function cursorApproval(buttons) {
  const modes = buttons.filter(b => /^Autorun mode(?:$|:)/.test(short(b, 80)));
  const runs = buttons.filter(b => short(b, 80) === "Run");
  return buttons.some(skip => {
    if (short(skip, 80) !== "Skip") return false;
    const [x, y, w, h] = skip.place;
    const aligned = ([, top, , height]) => Math.abs(top + height / 2 - (y + h / 2)) <= Math.min(h, height) / 3;
    return modes.some(({ place }) => aligned(place) && place[0] + place[2] <= x) &&
      runs.some(({ place }) => aligned(place) && place[0] >= x + w && place[0] - x - w <= 18);
  });
}

export function askingIn(controls, target) {
  const seen = controls.filter(visible);
  const { box } = findChatBox(seen, target.box);
  const buttons = seen.filter(c => c.role === "button" && short(c, 80));
  if ((target.id === "cursor" || target === TARGETS.cursor) && cursorApproval(buttons)) {
    return { title: "Run a command?", buttons: ["Skip", "Run"] };
  }
  const questions = [];
  for (const c of seen) {
    if (!["group", "text"].includes(c.role) || inHistory(c, seen)) continue;
    const title = short(c, 80);
    const known = title && title === target.box?.asks?.title;
    if (!title || (!known && !title.endsWith("?"))) continue;
    const frame = seen.find(g => g.role === "group" && short(g, 80) === title && isInside(c, g));
    // Unframed prose could be a chat line, even with toolbar buttons below.
    if (!frame && !known) continue;
    const [x, y, w, h] = c.place;
    if (box && y >= box.place[1] + box.place[3]) continue;
    const names = buttons.filter(b => {
      if (frame) return isInside(b, frame);
      const [bx, by, bw] = b.place;
      return by >= y - 12 && by <= y + h + 150 && bx + bw >= x - 100 && bx <= x + w + 280;
    }).map(b => short(b, 80));
    const unique = [...new Set(names)];
    if (unique.length < 2 || (known && !unique.includes(target.box.asks.send))) continue;
    if (!questions.some(q => q.title === title)) questions.push({ title, buttons: unique });
  }
  return questions.length === 1 ? questions[0] : null;
}
