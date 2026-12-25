/**
 * TheDelegator Message & Event Bus
 *
 * Provides in-memory pub/sub broadcasting and file-backed message log persistence
 * in `.delegator/messages/`.
 *
 * One JSON file per message, so several processes can share one folder: each
 * writes its own files, and a bus started with `watch: true` picks up the ones
 * the others write and announces them as if they had been published here.
 */

import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { createMessage, validateMessage } from "./protocol.mjs";
import { keepOutOfGit, watchFolder } from "./store.mjs";

const fileNameFor = (msg) => `${msg.timestamp.replace(/[:.]/g, "-")}_${msg.id}.json`;
const timeOf = (msg) => new Date(msg.timestamp).getTime();
const byTime = (a, b) => timeOf(a) - timeOf(b) || (a.id || "").localeCompare(b.id || "");

// A file that does not parse yet may still be being written by its process.
// One this old never will, so it is skipped instead of retried forever.
const HALF_WRITTEN_MS = 10_000;

// Opening one file per message takes over a second after a few thousand, and a
// hook reads them on every prompt. From here on they are kept in one file too.
const LONG_HISTORY = 200;

export class MessageBus extends EventEmitter {
  /**
   * @param {Object} options
   * @param {string} [options.storageDir] - Path to `.delegator/messages/`
   * @param {boolean} [options.persist=true] - Whether to write messages to disk
   * @param {boolean} [options.watch=false] - Pick up message files other
   *   processes write into storageDir (needs storageDir and persist)
   * @param {boolean} [options.load=true] - false: only write, for a hook that
   *   has one line to say and no time to read the whole history
   */
  constructor({ storageDir = null, persist = true, watch = false, load = true } = {}) {
    super();
    this.storageDir = storageDir;
    this.persist = persist;
    this.messages = [];
    // Files already accounted for, so a scan reads only what is new and never
    // announces a message this bus wrote itself a second time.
    this.files = new Set();
    this._watcher = null;
    this._poller = null;
    this._rescan = null;

    if (this.storageDir && this.persist) {
      this.initStorage(load);
      if (watch) this.watch();
    }
  }

  initStorage(load = true) {
    try {
      this._makeFolder();
      if (load) this.loadPersistedMessages();
    } catch (err) {
      console.warn(`[bus] Could not initialize message storage in ${this.storageDir}: ${err.message}`);
    }
  }

  _makeFolder() {
    mkdirSync(this.storageDir, { recursive: true });
    keepOutOfGit(dirname(this.storageDir));
  }

  loadPersistedMessages() {
    if (!this.storageDir || !existsSync(this.storageDir)) return;
    try {
      const files = readdirSync(this.storageDir).filter((f) => f.endsWith(".json"));
      const known = files.length < LONG_HISTORY ? new Map() : this._readKept();
      const loaded = [];
      const kept = [];

      for (const file of files) {
        const msg = known.get(file) ?? this._read(file);
        if (msg === undefined) continue; // still being written; a later scan gets it
        this.files.add(file);
        if (!msg) continue;
        loaded.push(msg);
        kept.push(`${file}\t${JSON.stringify(msg)}`);
      }

      loaded.sort(byTime);
      this.messages = loaded;
      if (files.length >= LONG_HISTORY && kept.length - known.size >= LONG_HISTORY / 4) this._keep(kept);
    } catch (err) {
      console.warn(`[bus] Failed loading persisted messages: ${err.message}`);
    }
  }

  /**
   * The history in one file: a line per message, with the name of its own file.
   * Those files stay the truth. A message without its file doesn't count, one
   * that isn't here yet is read from its file, and when this one is missing or
   * broken all of them are.
   */
  get _keptFile() {
    return join(dirname(this.storageDir), "messages.kept");
  }

  _readKept() {
    try {
      return new Map(
        readFileSync(this._keptFile, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const tab = line.indexOf("\t");
            const msg = JSON.parse(line.slice(tab + 1));
            if (!validateMessage(msg).valid) throw new Error("not a message");
            return [line.slice(0, tab), msg];
          }),
      );
    } catch {
      return new Map();
    }
  }

  _keep(lines) {
    const own = `${this._keptFile}.${process.pid}`;
    try {
      writeFileSync(own, lines.join("\n"), "utf8");
      renameSync(own, this._keptFile); // whole or not at all, for whoever reads it now
    } catch {
      rmSync(own, { force: true });
    }
  }

  /**
   * One message file: the message, null when it is not a valid message (skip
   * it), or undefined when it may still be mid-write (try again later).
   */
  _read(file) {
    const path = join(this.storageDir, file);
    try {
      const msg = JSON.parse(readFileSync(path, "utf8"));
      return validateMessage(msg).valid ? msg : null;
    } catch {
      try {
        return Date.now() - statSync(path).mtimeMs < HALF_WRITTEN_MS ? undefined : null;
      } catch {
        return null; // gone already
      }
    }
  }

  /**
   * Publish a message to the bus.
   * @param {Object} msgOptions
   * @returns {Object} Normalized message object
   */
  publish(msgOptions) {
    const msg = msgOptions.id && msgOptions.timestamp ? msgOptions : createMessage(msgOptions);

    this.messages.push(msg);

    if (this.storageDir && this.persist) {
      const filename = fileNameFor(msg);
      this.files.add(filename); // before writing, so our own watcher ignores it
      try {
        // Somebody may have deleted the folder meanwhile. A message only in memory reaches nobody.
        this._makeFolder();
        writeFileSync(join(this.storageDir, filename), JSON.stringify(msg, null, 2), "utf8");
      } catch (err) {
        console.warn(`[bus] Failed saving message to disk: ${err.message}`);
      }
    }

    this._announce(msg);
    return msg;
  }

  _announce(msg) {
    // Emit generic message event
    this.emit("message", msg);

    // Emit targeted event for receiver
    if (msg.receiver) {
      this.emit(`to:${msg.receiver}`, msg);
    }
    this.emit(`to:all`, msg);

    // Emit role/type events
    if (msg.type) this.emit(`type:${msg.type}`, msg);
    if (msg.sender) this.emit(`from:${msg.sender}`, msg);
  }

  /**
   * Read message files that appeared since the last look, written by another
   * process sharing this folder. Each is added to history in time order and
   * announced exactly like a local publish.
   * @returns {Object[]} The messages that were new
   */
  syncFromDisk() {
    if (!this.storageDir || !existsSync(this.storageDir)) return [];
    let names;
    try {
      names = readdirSync(this.storageDir).filter((f) => f.endsWith(".json") && !this.files.has(f));
    } catch {
      return [];
    }

    const fresh = [];
    for (const file of names.sort()) {
      const msg = this._read(file);
      if (msg === undefined) continue;
      this.files.add(file);
      if (!msg) continue;

      let i = this.messages.length;
      while (i > 0 && byTime(this.messages[i - 1], msg) > 0) i--;
      this.messages.splice(i, 0, msg);
      fresh.push(msg);
    }

    for (const msg of fresh) this._announce(msg);
    return fresh;
  }

  /**
   * Follow storageDir for files other processes write. fs.watch reports a
   * change at once; a slow poll backs it up, because watching is unreliable on
   * network drives and some container mounts. Neither keeps the process alive.
   */
  watch({ pollMs = 2000 } = {}) {
    if (!this.storageDir || !this.persist || this._poller) return this;

    const soon = () => {
      clearTimeout(this._rescan);
      this._rescan = setTimeout(() => this.syncFromDisk(), 25);
      this._rescan.unref?.();
    };
    try {
      this._watcher = watchFolder(this.storageDir, soon); // when it stops, the poll carries on alone
    } catch {
      this._watcher = null;
    }
    this._poller = setInterval(() => this.syncFromDisk(), pollMs);
    this._poller.unref?.();
    return this;
  }

  /**
   * Stop following storageDir.
   */
  close() {
    this._watcher?.close();
    this._watcher = null;
    clearInterval(this._poller);
    this._poller = null;
    clearTimeout(this._rescan);
    this._rescan = null;
  }

  /**
   * Subscribe to messages intended for a specific agent (or 'all').
   * @param {string} agentName
   * @param {Function} handler
   * @returns {Function} Unsubscribe function
   */
  subscribe(agentName, handler) {
    const listener = (msg) => {
      if (msg.receiver === agentName || msg.receiver === "all" || msg.receiver === "*") {
        handler(msg);
      }
    };
    this.on("message", listener);
    return () => this.off("message", listener);
  }

  /**
   * Retrieve message history with optional filtering.
   */
  getHistory({ limit = 100, since = null, agent = null, type = null } = {}) {
    let list = this.messages;

    if (since) {
      const sinceDate = new Date(since).getTime();
      list = list.filter((m) => new Date(m.timestamp).getTime() > sinceDate);
    }

    if (agent) {
      list = list.filter((m) => m.sender === agent || m.receiver === agent || m.receiver === "all");
    }

    if (type) {
      list = list.filter((m) => m.type === type);
    }

    return list.slice(-limit);
  }

  /**
   * Clear in-memory and disk message history.
   */
  clear() {
    this.messages = [];
    if (this.storageDir && existsSync(this.storageDir)) {
      try {
        const files = readdirSync(this.storageDir).filter((f) => f.endsWith(".json"));
        for (const file of files) {
          rmSync(join(this.storageDir, file), { force: true });
        }
        rmSync(this._keptFile, { force: true });
      } catch (err) {
        console.warn(`[bus] Failed clearing message storage: ${err.message}`);
      }
    }
    this.files.clear();
    this.emit("clear");
  }
}
