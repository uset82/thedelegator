/**
 * How a SkyWake pointer looks and flies: one table for Windows, Mac and Linux.
 * The helpers only draw it.
 *
 * The shape is the pointer of our own logo (templates/ui/logos/skywake.svg).
 * Each IDE has its own colour, so several of them can be told apart in the air.
 */

/** The Delegator's own pointer, when it wakes somebody: the logo's amber and blue. */
export const WAKING = Object.freeze({ fill: "#F7B844", edge: "#14395C" });

/** By IDE, not by member: "grok" flies in the colour of Cursor. */
export const COLOURS = Object.freeze({
  claude_code: "#D97757",
  codex: "#0F766E",
  antigravity: "#7C3AED",
  cursor: "#334155",
  opencode: "#15803D",
  zcode: "#E11D48",
  stepcode: "#F472B6",
  dsh: "#2563EB",
  vscode: "#38BDF8",
  workbuddy: "#84CC16",
  kavun: "#DB2777",
});
const SPARE = Object.freeze(["#C2410C", "#4D7C0F", "#0E7490", "#9333EA", "#BE185D", "#78716C"]);

const SHAPE = Object.freeze({ points: [[0, 0], [23.4, 8], [11.8, 11.8], [8, 23.4]], tip: [0, 0] });
const TIMES = Object.freeze({ msMin: 300, msMax: 450, msPerPx: 0.20 });
const ROWS = 24;
const round = (n) => Math.round(n * 1000) / 1000 + 0;

/** `[along, side, tilt]`: starts softly, lifts in a curve, leans into it and lands straight. */
const PATH = Object.freeze(
  Array.from({ length: ROWS + 1 }, (_, i) => {
    // The way a hand moves (minimum jerk), a little quicker at the start than at the end.
    const s = (i / ROWS) ** 0.8;
    const along = s ** 3 * (10 - 15 * s + 6 * s ** 2);
    return Object.freeze([round(along), round(0.14 * Math.sin(Math.PI * along)), round(12 * Math.sin(2 * Math.PI * along) * (1 - along) ** 0.5)]);
  }),
);

function hash(text) {
  let h = 0;
  for (const c of String(text)) h = (Math.imul(h, 31) + c.codePointAt(0)) >>> 0;
  return h;
}

/** Light colours get the dark edge, dark ones the white one, so it shows on any page. */
function edgeFor(fill) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(fill.slice(i, i + 2), 16));
  return 0.299 * r + 0.587 * g + 0.114 * b > 150 ? WAKING.edge : "#FFFFFF";
}

export const colourOf = (ide, agent = "") => COLOURS[ide] ?? SPARE[hash(agent || ide) % SPARE.length];

/**
 * The `pointer` of a job.
 * @param {{ ide?: string|null, agent?: string, label: string, waking?: boolean }} who  `label` is what the sign says
 */
export function pointerFor({ ide = null, agent = "", label, waking = false }) {
  const fill = waking ? WAKING.fill : colourOf(ide, agent);
  return {
    arrow: { points: SHAPE.points.map((p) => [...p]), tip: [...SHAPE.tip] },
    fill,
    edge: waking ? WAKING.edge : edgeFor(fill),
    edgeWidth: 1.5,
    label: String(label ?? ""),
    path: PATH.map((row) => [...row]),
    mustSee: !waking,
    ...TIMES,
    tail: { dots: 14, spacingMs: 16, width: 5 },
    press: { ms: 110, scale: 0.86 },
    ripple: { ms: 420, radius: 26 },
    rest: { ms: 400 },
    fade: { ms: 260 },
  };
}

export const flightMs = (pointer, from, to) => Math.min(pointer.msMax, pointer.msMin + Math.hypot(to[0] - from[0], to[1] - from[1]) * pointer.msPerPx);

/** Where it is after a part `t` (0 to 1) of its time. The helpers do the same sum. */
export function pointAt(pointer, from, to, t) {
  const rows = pointer.path;
  const at = Math.min(1, Math.max(0, t)) * (rows.length - 1);
  const [a, b] = [rows[Math.floor(at)], rows[Math.min(rows.length - 1, Math.floor(at) + 1)]];
  const [along, side, tilt] = a.map((v, i) => v + (b[i] - v) * (at - Math.floor(at)));
  const [dx, dy] = [to[0] - from[0], to[1] - from[1]];
  const turn = dx >= 0 ? 1 : -1;
  return { x: from[0] + dx * along + dy * side * turn, y: from[1] + dy * along - dx * side * turn, tilt: tilt * turn + 0 };
}
