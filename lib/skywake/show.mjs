/**
 * The chat box of this project, also when it isn't on the screen just now.
 *
 * The core looks, and when nothing looks like the chat box, or another project's chat is
 * open, it asks here before it says no_chat_box. What may be pressed is in the table
 * (targets.mjs, `show`) and was seen in a real window. Everything else gives null, and
 * nothing is pressed.
 *
 * Nothing is typed here and the front is never taken: `press` is the core's, and it
 * presses one control without the front. A question of the program is left to the core.
 * The user's half-written text in the chat that is open ends everything at once.
 *
 * @param {object} p
 * @param {object} p.found    the last look: seen.controls, box, send, stop, question, elsewhere
 * @param {() => Promise<object>} p.look    looks again and gives a new found
 * @param {(c: object) => Promise<{ ok: boolean, reason?: string, detail?: string }>} p.press
 * @param {object} p.target   the member's row of the table
 * @param {string} p.project  the folder's name
 * @param {string[]} [p.chats]  the names of this project's chats by the program's records (chats.mjs),
 *                          for a row with `records`: compared in memory, never written
 * @param {boolean} p.fresh   true when SkyWake has just opened this window
 * @param {(ms: number) => Promise<void>} p.pause
 * @param {AbortSignal} [p.signal]
 * @returns {Promise<object|null>} a found with the chat box of this project, or null
 */
import { chatControl, openChatIs, openChatName } from "./chats.mjs";
import { draftIn, headProject, newestChat, projectHead, showControl } from "./targets.mjs";

const SECOND = 1000;
/** A window that was just opened shows its chat late. */
const FRESH_SECONDS = 20;
/** A chat that was just shown needs a moment, a webview longer. */
const SHOW_SECONDS = 10;

export async function showChat({ found, look, press, target, project, chats = [], fresh = false, pause = async () => {}, signal = null } = {}) {
  if (typeof look !== "function") return null;
  const hints = target?.show ?? {};
  const words = target?.box?.words ?? [];
  const here = String(project ?? "").trim().toLowerCase();
  const gone = () => Boolean(signal?.aborted);
  const controls = (f) => (f?.seen?.ok ? f.seen.controls ?? [] : []);
  /** The chat that is open belongs to another project: the core saw it, or the head line names another project. */
  const elsewhere = (f) => {
    if (f?.elsewhere) return true;
    if (!hints.project) return false;
    const open = headProject(controls(f));
    return open !== null && open !== here;
  };
  /** The chat box of this project, with nothing asked in front of it. */
  const ready = (f) => (f?.box && !elsewhere(f) && !f.question ? f : null);

  /** Look once a second until the chat is there, the signal ends it or the time is up. */
  const untilShown = async (from) => {
    let f = from;
    for (let i = 0; i < SHOW_SECONDS; i++) {
      if (gone()) return null;
      await pause(SECOND);
      if (gone()) return null;
      f = await look();
      if (gone()) return null;
      if (ready(f)) return f;
      if (f?.question) return null;
    }
    return null;
  };

  let f = found;
  // The chat is there already: nothing is pressed. A second press would close it.
  if (ready(f)) return f;
  if (f?.question || gone()) return null;

  // A window that was just opened shows its chat late: up to 20 seconds.
  if (fresh) {
    for (let i = 0; i < FRESH_SECONDS; i++) {
      if (gone()) return null;
      await pause(SECOND);
      if (gone()) return null;
      f = await look();
      if (gone()) return null;
      if (ready(f)) return f;
      if (f?.question) return null;
    }
  }

  // The user's half-written text in the chat that is open is theirs. Nothing is pressed.
  if (f?.box && draftIn(f.box, words)) return null;

  if (target?.records && chats.length) {
    // Codex in the window of ChatGPT: another chat is open. The newest chat of this folder is
    // pressed once in the list at the side, when it is there. The list is never opened to go
    // looking (that window holds the user's own chats), and a chat that is working is left alone.
    if (openChatIs(controls(f), chats)) return null;
    const working = Boolean(f?.stop) || controls(f).some((c) => c.on !== false && ["button", "tab"].includes(c?.role) && String(c?.name ?? "").trim().toLowerCase().startsWith("stop"));
    if (working || typeof press !== "function") return null;
    const newest = chats[0];
    const control = chatControl(controls(f), newest);
    if (!control) return null;
    const pressed = await press(control);
    if (gone() || pressed?.ok === false) return null;
    return untilShown(f);
  }

  if (hints.project) {
    // The newest chat of this project in its list. Whose chat is open must be readable in the
    // head line up there: else nothing is pressed on a guess.
    let rows = controls(f);
    if (headProject(rows) === null) return null;
    // The project's button opens the list when it is closed and closes it when it is open; it
    // never opens a chat. So it is pressed only when the list shows no chat.
    let chat = newestChat(rows, projectHead(rows, here));
    if (!chat) {
      const head = projectHead(rows, here);
      if (!head || typeof press !== "function") return null;
      const opened = await press(head);
      if (gone() || opened?.ok === false) return null;
      // The list opens a beat after its button, sometimes: look now, and once more after a second.
      for (let i = 0; i < 2 && !chat; i++) {
        if (i) {
          await pause(SECOND);
          if (gone()) return null;
        }
        f = await look();
        if (gone()) return null;
        if (f?.question) return null;
        if (ready(f)) return f;
        rows = controls(f);
        chat = newestChat(rows, projectHead(rows, here));
      }
    }
    if (!chat || typeof press !== "function") return null;
    const pressed = await press(chat);
    if (gone() || pressed?.ok === false) return null;
    return untilShown(f);
  }

  if (hints.tab?.length) {
    // The tab or button that shows the chat. Not among the controls: the button that lists what
    // didn't fit, with that tab among its items.
    if (typeof press !== "function") return null;
    let tab = showControl(controls(f), hints.tab);
    if (!tab && hints.more) {
      const more = showControl(controls(f), [hints.more]);
      if (!more) return null;
      const opened = await press(more);
      if (gone() || opened?.ok === false) return null;
      f = await look();
      if (gone()) return null;
      tab = showControl(controls(f), hints.tab);
    }
    if (!tab) return null;
    const pressed = await press(tab);
    if (gone() || pressed?.ok === false) return null;
    return untilShown(f);
  }

  // Nothing is known that shows this chat. It counts only when the box and this project
  // are both on the screen; in a window with the user's own chats, in doubt: null.
  return null;
}
