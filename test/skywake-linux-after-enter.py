# SW20-24: the text could be read until Enter was sent, afterwards nobody can read it.
# Wanted: ok True, did True, entered True, left False, value None. And when the line really left the box: left True, value "".
# A single key in a field that nobody can read, before or afterwards: it may be sent, but did is False and value None.
# Pretend programs only, runs on Windows too: python skywake-linux-after-enter.py <path of skywake.py>
import importlib.util, json, sys, types
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1]); mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
gi = types.ModuleType("gi"); gi.require_version = lambda *a: None
repo = types.ModuleType("gi.repository"); atspi = types.ModuleType("gi.repository.Atspi")
class Component:
    @staticmethod
    def grab_focus(o): return True
atspi.Component = Component; repo.Atspi = atspi; gi.repository = repo
sys.modules.update({"gi": gi, "gi.repository": repo, "gi.repository.Atspi": atspi})
box = {"text": "", "entered": False, "leaves": False, "blind": ""}; sent = []
class Done:
    returncode, stdout, stderr = 0, "", ""
def run(cmd, *a, **k):
    if cmd[0] in ("xdotool", "wtype"):
        sent.append(" ".join(map(str, cmd)))
        if "Return" in cmd: box["entered"] = True
        elif "BackSpace" in cmd: box["text"] = ""
        elif len(cmd) > 1 and cmd[1] in ("type", "--delay") or cmd[0] == "wtype" and "-k" not in cmd and "-M" not in cmd: box["text"] += cmd[-1]
    return Done()
def portal(ask):
    sent.append("portal " + ask["do"])
    if ask["do"] == "clear": box["text"] = ""
    elif ask["do"] == "text": box["text"] += str(ask.get("text", ""))
    elif ask["do"] == "key" and ask.get("key") == "enter": box["entered"] = True
    return {"ok": True}
def raw(o):
    if box["blind"] == "always" or box["blind"] == "afterwards" and sent: return None
    if box["entered"]: return "" if box["leaves"] else None
    return box["text"]
mod.subprocess.run = run; mod._portal_ask = portal; mod._raw_text_of = raw
mod._hint_equal = lambda o, t: False; mod._is_hint_field = lambda o: False
mod._resolve = lambda i: object(); mod._state = lambda o, s: True; mod._app_for_window = lambda w: (object(), object())
mod._stop = lambda j: False; mod._abandoned = lambda j: False; mod._idle_ms = lambda: None
mod._x_window_id = lambda w: 1; mod._active_window = lambda: 1; mod._in_front = lambda: 1; mod._set_active = lambda w: None
mod._hypr_active = lambda: {"address": "0x2"}
bad = 0
for leaves in (False, True):
    for system in ("x11", "hyprland", "gnome"):
        mod.status = lambda s=system: {"display": s}
        box.update(text="", entered=False, leaves=leaves); sent.clear()
        job = {"id": 1, "mode": "step", "do": "type", "text": "hello", "clear": True, "enter": True, "seeMs": 200, "quietMs": 1, "waitQuietMs": 0, "timeoutMs": 15000, "window": "w:0x2"}
        r = mod.step_front(job, {"window": "w:0x2", "program": "pretend", "title": "Pretend"}, {"id": "f1", "role": "field", "name": "Note", "place": [0, 0, 99, 20]}, object())
        wanted = {"ok": True, "did": True, "entered": True, "left": leaves, "value": "" if leaves else None}
        got = {k: r.get(k, "-") for k in wanted}; good = got == wanted and box["entered"]; bad += not good
        print("%s %-8s %-28s answer: %s %s" % ("ok " if good else "BAD", system, "the line left the box," if leaves else "unreadable after Enter,", json.dumps(got), r.get("detail", "")))
for blind in ("always", "afterwards"):
    for system in ("x11", "hyprland", "gnome"):
        mod.status = lambda s=system: {"display": s}
        box.update(text="hello", entered=False, leaves=False, blind=blind); sent.clear()
        job = {"id": 1, "mode": "step", "do": "press", "key": "backspace", "seeMs": 200, "quietMs": 1, "waitQuietMs": 0, "timeoutMs": 15000, "window": "w:0x2"}
        r = mod.step_front(job, {"window": "w:0x2", "program": "pretend", "title": "Pretend"}, {"id": "f1", "role": "field", "name": "Note", "place": [0, 0, 99, 20]}, object())
        wanted = {"did": False, "value": None}; got = {k: r.get(k, "-") for k in wanted}; good = got == wanted; bad += not good
        print("%s %-8s %-28s answer: %s %s" % ("ok " if good else "BAD", system, "a key, unreadable %s," % blind, json.dumps(got), r.get("detail", "")))
sys.exit(1 if bad else 0)
