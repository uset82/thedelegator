#!/usr/bin/env python3
"""SkyWake 2.0 GNOME keyboard helper: xdg-desktop-portal RemoteDesktop, keyboard only.

Adapted from opensky/gnome-portal.py (part of Opensky; its licence is in
../LICENSES.txt): the portal request/session flow and the keyboard idea. The
screen-cast / pipewire picture part is left out on purpose: this helper only
types. No root, no uinput, no shell extension.

One JSON line in, one JSON line out:
  {"v": 1, "id": 1, "do": "start"}
  {"v": 1, "id": 2, "do": "text", "text": "hello"}
  {"v": 1, "id": 3, "do": "key", "key": "enter"}
  {"v": 1, "id": 4, "do": "clear"}
  {"v": 1, "id": 5, "do": "close"}

GNOME asks the person once (persist_mode 2); the restore_token is kept in
.delegator/supervision/wake-meta/gnome-portal.json so later sessions don't ask
again. The helper quits when its input closes and closes the portal session.

NOT TESTED on a real GNOME session (none was available in the WSL machine).
"""

import json
import os
import sys
import time

PORTAL = "org.freedesktop.portal.Desktop"
PATH = "/org/freedesktop/portal/desktop"
REMOTE = "org.freedesktop.portal.RemoteDesktop"
KEYBOARD = 1
PERSIST_UNTIL_REVOKED = 2

KEYS = {
    "enter": 0xFF0D, "return": 0xFF0D, "tab": 0xFF09, "escape": 0xFF1B, "esc": 0xFF1B,
    "backspace": 0xFF08, "delete": 0xFFFF, "space": 0x20,
    "up": 0xFF52, "down": 0xFF54, "left": 0xFF51, "right": 0xFF53,
    "home": 0xFF50, "end": 0xFF57, "pageup": 0xFF55, "pagedown": 0xFF56,
}
SHIFTED = {
    "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0",
    "_": "-", "+": "=", "{": "[", "}": "]", "|": "\\", ":": ";", '"': "'", "<": ",", ">": ".", "?": "/", "~": "`",
}
MODS = {"ctrl": 0xFFE3, "control": 0xFFE3, "shift": 0xFFE1, "alt": 0xFFE9, "mod": 0xFFE3}


def _meta_path():
    base = os.environ.get("SKYWAKE_META_DIR") or os.path.join(os.getcwd(), ".delegator", "supervision", "wake-meta")
    return os.path.join(base, "gnome-portal.json")


def _load_token():
    try:
        with open(_meta_path(), "r", encoding="utf-8") as f:
            return (json.load(f) or {}).get("restore_token") or None
    except Exception:
        return None


def _save_token(tok):
    try:
        path = _meta_path()
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"restore_token": str(tok), "savedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}, f)
        os.replace(tmp, path)
    except Exception:
        pass


def main():
    try:
        from gi.repository import Gio, GLib
    except Exception as e:
        reply({"v": 1, "id": None, "ok": False, "reason": "not_allowed", "detail": "GNOME's portal needs python3-gi and Gio: %s" % str(e)[:80]})
        return
    V = GLib.Variant

    class Portal:
        def __init__(self):
            self.bus = Gio.bus_get_sync(Gio.BusType.SESSION)
            self.session = None
            self.count = 0
            self.loop = GLib.MainLoop()
            self.closed = False

        def call(self, interface, method, args, path=PATH, timeout=30000):
            return self.bus.call_sync(PORTAL, path, interface, method, args, None, 0, timeout, None)

        def request(self, interface, method, signature, args, options, timeout=120000):
            """One portal request; the reply comes as a signal on the request path."""
            self.count += 1
            token = "skywake%d_%d" % (os.getpid(), self.count)
            sender = self.bus.get_unique_name()[1:].replace(".", "_")
            path = "%s/request/%s/%s" % (PATH, sender, token)
            got = {}

            def response(_bus, _sender, _path, _iface, _signal, params):
                try:
                    got["code"], got["results"] = params.unpack()
                except Exception as e:
                    got["error"] = str(e)
                self.loop.quit()

            sub = self.bus.signal_subscribe(PORTAL, "org.freedesktop.portal.Request", "Response", path, None, 0, response)
            opts = dict(options)
            opts["handle_token"] = V("s", token)
            try:
                self.call(interface, method, V(signature, (*args, opts)))
            except GLib.Error as e:
                self.bus.signal_unsubscribe(sub)
                raise RuntimeError("The desktop portal didn't answer: %s" % str(e)[:100])

            def stop():
                if "code" not in got:
                    got["timeout"] = True
                self.loop.quit()
                return False

            tid = GLib.timeout_add(max(1, int(timeout)), stop)
            if "code" not in got and "timeout" not in got:
                self.loop.run()
            GLib.source_remove(tid)
            self.bus.signal_unsubscribe(sub)
            return got

        def start(self):
            if self.session:
                return
            r = self.request(REMOTE, "CreateSession", "(a{sv})", (), {"session_handle_token": V("s", "skywake%d" % os.getpid())})
            if r.get("code") != 0:
                raise RuntimeError("GNOME didn't open a remote-desktop session (the permission dialog was declined or closed).")
            self.session = r["results"]["session_handle"]
            self.bus.signal_subscribe(PORTAL, "org.freedesktop.portal.Session", "Closed", self.session, None, 0, self._closed)
            opts = {"types": V("u", KEYBOARD), "persist_mode": V("u", PERSIST_UNTIL_REVOKED)}
            tok = _load_token()
            if tok:
                opts["restore_token"] = V("s", tok)
            r = self.request(REMOTE, "SelectDevices", "(oa{sv})", (self.session,), opts)
            if r.get("code") != 0:
                raise RuntimeError("GNOME didn't allow keyboard sharing (the permission dialog was declined or closed).")
            r = self.request(REMOTE, "Start", "(osa{sv})", (self.session, ""), {})
            if r.get("code") != 0:
                raise RuntimeError("GNOME didn't start the remote-desktop session (the permission dialog was declined or closed).")
            res = r.get("results") or {}
            if res.get("restore_token"):
                _save_token(res["restore_token"])
            devs = int(res.get("devices") or 0)
            if devs and not (devs & KEYBOARD):
                raise RuntimeError("GNOME granted only other devices, not the keyboard.")

        def _closed(self, *_):
            self.closed = True
            self.session = None

        def key(self, keysym, down):
            if not self.session:
                raise RuntimeError("No remote-desktop session.")
            self.call(REMOTE, "NotifyKeyboardKeysym", V("(ouu)", (self.session, int(keysym), 1 if down else 0)))

        def tap(self, keysym, hold=0.0):
            self.key(keysym, True)
            time.sleep(max(0.02, hold))
            self.key(keysym, False)
            time.sleep(0.035)

        def chord(self, mods, keysym):
            for m in mods:
                self.key(m, True)
                time.sleep(0.02)
            self.tap(keysym)
            for m in reversed(mods):
                self.key(m, False)
                time.sleep(0.02)

        def type_text(self, text):
            for ch in text:
                if ch == "\n":
                    self.tap(KEYS["enter"])
                elif ch == "\t":
                    self.tap(KEYS["tab"])
                elif ch == " ":
                    self.tap(0x20)
                elif ch in SHIFTED:
                    self.chord([0xFFE1], ord(SHIFTED[ch]))
                elif ch.isupper() and ch.isalpha():
                    self.chord([0xFFE1], ord(ch.lower()))
                else:
                    cp = ord(ch)
                    if cp < 0x20 or cp == 0x7F:
                        continue
                    self.tap(cp if cp <= 0xFF else 0x01000000 + cp)

        def close(self):
            if self.session:
                try:
                    self.call("org.freedesktop.portal.Session", "Close", None, path=self.session, timeout=1500)
                except Exception:
                    pass
                self.session = None

    def reply(msg):
        sys.stdout.write(json.dumps(msg, ensure_ascii=True, separators=(",", ":")) + "\n")
        sys.stdout.flush()

    portal = Portal()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            job = json.loads(line)
        except Exception:
            reply({"v": 1, "id": None, "ok": False, "reason": "failed", "detail": "That isn't a JSON line."})
            continue
        do = job.get("do")
        try:
            if do == "close":
                portal.close()
                reply({"v": 1, "id": job.get("id"), "ok": True})
                break
            portal.start()
            if do == "start":
                reply({"v": 1, "id": job.get("id"), "ok": True, "keyboard": True})
            elif do == "text":
                portal.type_text(str(job.get("text") or ""))
                reply({"v": 1, "id": job.get("id"), "ok": True})
            elif do == "key":
                k = str(job.get("key") or "").strip().lower()
                ks = KEYS.get(k)
                if ks is None and len(k) == 1:
                    ks = ord(k)
                if ks is None:
                    reply({"v": 1, "id": job.get("id"), "ok": False, "reason": "no_way", "detail": "That key isn't known."})
                else:
                    portal.tap(ks)
                    reply({"v": 1, "id": job.get("id"), "ok": True})
            elif do == "clear":
                portal.chord([0xFFE3], ord("a"))
                portal.tap(0xFF08)
                reply({"v": 1, "id": job.get("id"), "ok": True})
            else:
                reply({"v": 1, "id": job.get("id"), "ok": False, "reason": "failed", "detail": "Unknown job."})
        except Exception as e:
            reply({"v": 1, "id": job.get("id"), "ok": False, "reason": "not_allowed", "detail": str(e)[:180]})
    portal.close()


if __name__ == "__main__":
    main()
