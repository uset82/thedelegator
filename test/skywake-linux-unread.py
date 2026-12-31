# SW20-24: does a front way send a key into a field whose text can't be read?
# Pretend programs only, runs on Windows too: python skywake-linux-unread.py <path of skywake.py>
import importlib.util, json, sys, types
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1]); mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
gi = types.ModuleType("gi"); gi.require_version = lambda *a: None
repo = types.ModuleType("gi.repository"); atspi = types.ModuleType("gi.repository.Atspi")
class Component:
    @staticmethod
    def grab_focus(o): return True
atspi.Component = Component; repo.Atspi = atspi; gi.repository = repo
sys.modules.update({"gi": gi, "gi.repository": repo, "gi.repository.Atspi": atspi})

sent, box = [], {"draft": "half a thought of the user"}
class Done:
    returncode, stdout, stderr = 0, "", ""
def run(cmd, *a, **k):
    if cmd[0] in ("xdotool", "wtype"):
        sent.append(" ".join(cmd))
        if "BackSpace" in cmd: box["draft"] = ""
        elif cmd[1] in ("type", "--delay"): box["draft"] += cmd[-1]
    return Done()
def portal(ask):
    sent.append("portal " + ask["do"])
    box["draft"] = "" if ask["do"] == "clear" else box["draft"] + str(ask.get("text", ""))
    return {"ok": True}
mod.subprocess.run = run; mod._portal_ask = portal
mod._raw_text_of = lambda o: None                 # nobody can read what stands there
mod._hint_equal = lambda o, t: False
mod._resolve = lambda i: object(); mod._state = lambda o, s: True; mod._app_for_window = lambda w: (object(), object())
mod._stop = lambda j: False; mod._abandoned = lambda j: False; mod._idle_ms = lambda: None
mod._x_window_id = lambda w: 1; mod._active_window = lambda: 1; mod._in_front = lambda: 1; mod._set_active = lambda w: None
mod._hypr_active = lambda: {"address": "0x2"}

out, bad = {}, 0
for system in ("x11", "hyprland", "gnome"):
    mod.status = lambda s=system: {"display": s}
    for clear in (True, False):
        sent.clear(); box["draft"] = "half a thought of the user"
        job = {"id": 1, "mode": "step", "do": "type", "text": "hello", "clear": clear, "enter": False, "seeMs": 200, "quietMs": 1, "waitQuietMs": 0, "timeoutMs": 15000, "window": "w:0x2"}
        r = mod.step_front(job, {"window": "w:0x2", "program": "pretend", "title": "Pretend"}, {"id": "f1", "role": "field", "name": "Note", "place": [0, 0, 99, 20]}, object())
        good = not sent and box["draft"] == "half a thought of the user" and r.get("reason") == "failed"; bad += not good
        print("%s %-8s clear %-5s keys sent: %s | the user's text now: %r | answer: %s, %s" % ("ok " if good else "BAD", system, clear, sent, box["draft"], r.get("reason"), r.get("detail")))
sys.exit(1 if bad else 0)
