/**
 * The words and --flags of a command.
 *
 * A shell ends a text at the first quote inside it, and PowerShell takes “ and
 * ” for quotes too: --text="She said “stop” twice" arrives in pieces, and an
 * answer reached the chat with only its first half. The pieces that follow a
 * text belong to it, so they are put back.
 */

const TEXTS = new Set(["text", "checked", "note", "untested", "test-cmd"]);

/**
 * @param {string[]} argv
 * @param {number} own  how many words the command itself takes, such as the message id
 * @returns {{ flags: Object, words: string[] }}
 */
export function readArgs(argv, own = 0) {
  const flags = {};
  const words = [];
  let open = null; // the text that loose words belong to
  for (let i = 0; i < argv.length; i++) {
    const m = /^--([a-zA-Z0-9_-]+)(?:=([\s\S]*))?$/.exec(argv[i]);
    if (!m) {
      if (open && words.length >= own) flags[open] = typeof flags[open] === "string" ? `${flags[open].trimEnd()} ${argv[i].trimStart()}` : argv[i];
      else words.push(argv[i]);
      continue;
    }
    const [, name, value] = m;
    open = TEXTS.has(name) ? name : null;
    if (name === "root" && value === undefined) i++; // its folder is read elsewhere
    else flags[name] = value ?? true;
  }
  return { flags, words };
}
