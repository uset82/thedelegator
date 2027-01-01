#!/usr/bin/env python3
"""SkyWake 2.0 Linux hands: one JSON line in, one JSON line out.

Adapted from:
  - opensky/controls/linux.js (MIT, Copyright (c) 2026 Saad Kamal and Opensky contributors)
  - cua-driver/linux/* (MIT, Copyright (c) 2026 Cua AI, Inc.)
Own work: the helper loop, the XInput2 master + XTEST `own` way, and the status job.

The pointer is drawn on X11 by a shaped, click-through overlay stacked directly
above the target window's frame: a cairo cursor, trail, label, press and ripple.
A step that asks for a pointer reports `flew` and `at`; without one `flew` stays
false. When the helper starts it asks once, for at most one second, whether the
desktop has animations switched on: GNOME's `enable-animations`, else GTK's
`gtk-enable-animations`. Off means the arrow may stand still and `flew` is
false. GNOME/Hyprland paths that need tools not installed here answer with
reasons instead of guessing.

A program that doesn't respond is named at once: before every look and every
step the helper asks its window one cheap thing through AT-SPI (the name and
the child count of the window), for at most five seconds. No answer within that
time: `failed` with "This program doesn't respond. Close it and open it
again.", and no key, no pointer, nothing touched. `windows` reads X11 only and
lists a frozen window all the same. Every job also runs on its own worker with
a deadline one second before `timeoutMs`: the helper answers by then and takes
the next job, and the abandoned worker may not send anything more. After a way
in which a key, a click or a scroll may have arrived, no second way tries.

The X11 `own` way, as measured on Xvfb + openbox (30 December):
  - A second XInput2 master pair is made for ONE step with XIAddMaster, named
    "skywake-<helper pid>". XISetClientPointer and XISetFocus give it its own
    focus; keys leave through its own XTEST keyboard. The user's core keyboard
    focus and the real pointer do not move. The master is removed again with
    XIRemoveMaster when the step ends.
  - openbox keeps the core focus in the user's window the whole time, but its
    _NET_ACTIVE_WINDOW names the window the master focused. After the master is
    removed the core focus is the user's again by itself; the title-bar marker
    stays on the other window. That marker is reported in `detail`; frontStayed
    follows the core focus and the stacking order, as agreed.
  - The user's letters land in their window before, during and after the step
    (measured with xdotool typing into the front window while the master typed
    into the one behind). "user_active" reads the core focus from a normal
    connection, never the title-bar marker.
  - The new master has its own XKB key map: XChangeKeyboardMapping on the core
    protocol does not reach it. So ASCII signs come from the layout's key map
    (first four columns, with Shift and AltGr) and anything else uses the
    Unicode input of the toolkit (Ctrl+Shift+U, hex, Space). Both are read back
    from the field; what doesn't arrive is `did: false`.
  - Not tested here: GNOME on X11 (Mutter) and KDE, and apps that don't offer
    the field through AT-SPI. A master pair made and removed for every step may
    disturb Qt 6.5+ clients (cua-driver notes QTBUG-146876 for master removal);
    that was not tried here. uinput was not used at all (it needs root).
"""

import ctypes
import json
import math
import os
import re
import shlex
import shutil
import subprocess
import sys
import threading
import time
from ctypes import POINTER, Structure, byref, c_char_p, c_double, c_int, c_long, c_short, c_uint, c_ulong, c_void_p

VERSION = "2.0"
MODS = {"ctrl": "Control_L", "shift": "Shift_L", "alt": "Alt_L"}
PRIVATE = re.compile(r"@|://|www\.|(?:\d[ -]?){6}|[\w+=/-]{24}|\b(?:sk-|gh[pousr]_|xox[baprs]-)|\b(?:bearer|otp|password|passcode|secret|token|api[ _-]?key|verification code)\b", re.I)
ROLES = {
    # at-spi2-core 2.60 renamed the push button role from "push button" to "button"
    # (ATSPI_ROLE_PUSH_BUTTON -> ATSPI_ROLE_BUTTON, as Ubuntu 26.04 has it); keep both.
    "button": "button", "push button": "button", "link": "link", "check box": "check", "radio button": "radio",
    "combo box": "combo", "list item": "item", "page tab": "tab", "menu item": "menu",
    "slider": "slider", "password text": "field", "entry": "field", "text": "field",
    "document web": "document", "document frame": "document", "document": "document",
    "icon": "picture", "image": "picture",
}
SKIP_ROLES = {"frame", "window", "dialog", "filler", "panel", "grouping", "separator", "scroll pane", "viewport", "list", "menu", "menu bar", "tool bar", "page tab list", "table", "tree table", "tree", "redundant object", "root pane", "layered pane"}
_OPEN_ALIASES = {
    "google-chrome": ("chrome",),
    "google-chrome-stable": ("chrome",),
    "chromium": ("chrome",),
    "chromium-browser": ("chrome",),
    "microsoft-edge": ("msedge",),
    "libreoffice": ("soffice.bin",),
}


def clean(v):
    return str(v or "").strip().lower()


def now_iso():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


# ── environment and status ───────────────────────────────────────────────────

def pkg_command(packages):
    names = packages.get("apt", [])
    if shutil.which("apt-get") or shutil.which("apt"):
        return "sudo apt install " + " ".join(names)
    if shutil.which("dnf"):
        return "sudo dnf install " + " ".join(packages.get("dnf", names))
    if shutil.which("pacman"):
        return "sudo pacman -S " + " ".join(packages.get("pacman", names))
    return "Install: " + " ".join(names)


def imported(name):
    try:
        __import__(name)
        return True
    except Exception:
        return False


def atspi_available():
    try:
        import gi
        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi  # noqa: F401
        return True
    except Exception:
        return False


def x11_connect():
    try:
        from Xlib import display
        return display.Display()
    except Exception:
        return None


def _locked():
    if not shutil.which("loginctl"):
        return False
    sid = os.environ.get("XDG_SESSION_ID") or "self"
    try:
        out = subprocess.run(["loginctl", "show-session", sid, "-p", "LockedHint", "--value"], capture_output=True, text=True, timeout=2)
        return out.stdout.strip().lower() == "yes"
    except Exception:
        return False


def status():
    env = os.environ
    display_name = "none"
    wm = (env.get("XDG_CURRENT_DESKTOP") or "").upper()
    if env.get("HYPRLAND_INSTANCE_SIGNATURE"):
        display_name = "hyprland"
    elif (env.get("XDG_SESSION_TYPE") or "").lower() == "wayland":
        display_name = "gnome" if "GNOME" in wm else "wayland"
    elif env.get("DISPLAY"):
        d = x11_connect()
        display_name = "x11" if d else "none"
        try:
            d and d.close()
        except Exception:
            pass
    if (env.get("XDG_SESSION_TYPE") or "").lower() == "wayland" and "GNOME" in wm:
        display_name = "gnome"
    missing = []
    ways = []
    has_atspi = atspi_available()
    has_xlib = imported("Xlib")
    has_xdo = shutil.which("xdotool") is not None
    if display_name not in ("none", "x11", "gnome", "hyprland", "wayland"):
        display_name = "none"
    if display_name == "none":
        missing.append({"id": "display", "say": "SkyWake needs a screen to work on.", "fix": "Run TheDelegator in a desktop session with a screen (DISPLAY or a Wayland session)."})
        return {"ready": False, "display": "none", "ways": [], "missing": missing}
    if display_name == "x11":
        if not has_atspi:
            missing.append({"id": "atspi", "say": "SkyWake needs the accessibility service to see buttons.", "fix": pkg_command({"apt": ["gir1.2-atspi-2.0"], "dnf": ["at-spi2-core"], "pacman": ["atspi"]})})
        if not has_xlib:
            missing.append({"id": "xlib", "say": "SkyWake needs python3-xlib to list and look at X11 windows.", "fix": pkg_command({"apt": ["python3-xlib"], "dnf": ["python3-xlib"], "pacman": ["python-xlib"]})})
        if not has_xdo:
            missing.append({"id": "xdotool", "say": "SkyWake needs xdotool to type into a window brought to the front.", "fix": pkg_command({"apt": ["xdotool"], "dnf": ["xdotool"], "pacman": ["xdotool"]})})
        if has_atspi:
            ways.append("direct")
        if has_xlib:
            ways.append("own")
        if has_xdo:
            ways.append("front")
    elif display_name == "hyprland":
        if not has_atspi:
            missing.append({"id": "atspi", "say": "SkyWake needs the accessibility service to see buttons.", "fix": pkg_command({"apt": ["gir1.2-atspi-2.0"], "dnf": ["at-spi2-core"], "pacman": ["atspi"]})})
        if not shutil.which("hyprctl"):
            missing.append({"id": "hyprctl", "say": "SkyWake needs hyprctl to list and focus Hyprland windows.", "fix": pkg_command({"apt": ["hyprland"], "dnf": ["hyprland"], "pacman": ["hyprland"]}) + " (it comes with Hyprland)"})
        if not shutil.which("wtype"):
            missing.append({"id": "wtype", "say": "SkyWake needs wtype to type in a Hyprland window.", "fix": pkg_command({"apt": ["wtype"], "dnf": ["wtype"], "pacman": ["wtype"]})})
        if has_atspi:
            ways.append("direct")
        if shutil.which("hyprctl") and shutil.which("wtype"):
            ways.append("front")
    elif display_name == "gnome":
        if not has_atspi:
            missing.append({"id": "atspi", "say": "SkyWake needs the accessibility service to see buttons.", "fix": pkg_command({"apt": ["gir1.2-atspi-2.0"], "dnf": ["at-spi2-core"], "pacman": ["atspi"]})})
        has_portal = False
        if imported("dbus"):
            try:
                import dbus
                has_portal = bool(dbus.SessionBus().name_has_owner("org.freedesktop.portal.Desktop"))
            except Exception:
                has_portal = False
        else:
            missing.append({"id": "dbus", "say": "SkyWake needs python3-dbus for GNOME's portal.", "fix": pkg_command({"apt": ["python3-dbus"], "dnf": ["python3-dbus"], "pacman": ["python-dbus"]})})
        if imported("dbus") and not has_portal:
            missing.append({"id": "portal", "say": "SkyWake needs GNOME's desktop portal to type on Wayland.", "fix": pkg_command({"apt": ["xdg-desktop-portal-gnome"], "dnf": ["xdg-desktop-portal-gnome"], "pacman": ["xdg-desktop-portal-gnome"]})})
        if has_atspi:
            ways.append("direct")
            if imported("dbus") and has_portal and os.path.exists(os.path.join(os.path.dirname(os.path.abspath(__file__)), "portal.py")):
                ways.append("front")
    else:  # other Wayland
        if not has_atspi:
            missing.append({"id": "atspi", "say": "SkyWake needs the accessibility service to see buttons.", "fix": pkg_command({"apt": ["gir1.2-atspi-2.0"], "dnf": ["at-spi2-core"], "pacman": ["atspi"]})})
        if has_atspi:
            ways.append("direct")
    if _locked():
        missing.append({"id": "screen_locked", "say": "The screen is locked", "fix": "Unlock the screen. It goes on by itself then."})
    ready = len(missing) == 0
    return {"ready": ready, "display": display_name, "ways": ways if ready else [w for w in ways if (w == "direct" and has_atspi) or (w == "own" and display_name == "x11" and has_xlib) or (w == "front" and (has_xdo or display_name in ("hyprland", "gnome")))], "missing": missing}


# ── X11 window listing ───────────────────────────────────────────────────────

_DPY = threading.local()


def dpy():
    # One X connection per worker thread: an abandoned job may still be blocked
    # in a call while the next job already runs on its own thread.
    d = getattr(_DPY, "conn", None)
    if d is None:
        d = x11_connect()
        if d is None:
            raise RuntimeError("The X screen can't be reached.")
        _DPY.conn = d
    return d


def xatoms():
    d = dpy()
    return {n: d.intern_atom(n) for n in [
        "_NET_CLIENT_LIST_STACKING", "_NET_WM_PID", "_NET_WM_NAME", "_NET_WM_STATE", "_NET_WM_STATE_HIDDEN",
        "_NET_WM_STATE_SKIP_TASKBAR", "_NET_WM_STATE_SKIP_PAGER", "_GTK_FRAME_EXTENTS", "_NET_FRAME_EXTENTS",
        "_NET_ACTIVE_WINDOW", "_NET_WM_DESKTOP",
    ]}


def xprop(w, atom, kind=None):
    from Xlib import X
    try:
        p = w.get_full_property(atom, kind if kind is not None else X.AnyPropertyType)
        return p.value if p is not None else None
    except Exception:
        return None


def x_title(w, atoms):
    v = xprop(w, atoms["_NET_WM_NAME"])
    if v is None:
        v = xprop(w, atoms["_NET_WM_NAME"])
    if v is None:
        try:
            v = w.get_wm_name()
        except Exception:
            v = None
    if isinstance(v, bytes):
        v = v.decode("utf-8", "replace")
    return str(v or "")


def _program_of(pid):
    if not pid:
        return ""
    try:
        exe = os.readlink("/proc/%d/exe" % int(pid))
        return os.path.basename(exe)
    except Exception:
        pass
    try:
        with open("/proc/%d/comm" % int(pid), "r") as f:
            return f.read().strip()
    except Exception:
        return ""


def _x11_place(w, atoms):
    from Xlib import Xatom
    try:
        g = w.get_geometry()
        at = dpy().screen().root.translate_coords(w, 0, 0)
        ex = xprop(w, atoms["_GTK_FRAME_EXTENTS"], Xatom.CARDINAL)
        if not ex:
            ex = xprop(w, atoms["_NET_FRAME_EXTENTS"], Xatom.CARDINAL)
        left, right, top, bottom = (list(ex) + [0, 0, 0, 0])[:4] if ex else (0, 0, 0, 0)
        return [int(at.x + left), int(at.y + top), int(g.width - left - right), int(g.height - top - bottom)]
    except Exception:
        return [0, 0, 0, 0]


def x11_windows():
    from Xlib import X, Xatom
    d = dpy()
    root = d.screen().root
    atoms = xatoms()
    stack = xprop(root, atoms["_NET_CLIENT_LIST_STACKING"], Xatom.WINDOW) or []
    out = []
    for wid in reversed(list(stack)):
        try:
            w = d.create_resource_object("window", wid)
            attrs = w.get_attributes()
            if attrs.map_state != X.IsViewable or attrs.override_redirect:
                continue
            state = xprop(w, atoms["_NET_WM_STATE"], Xatom.ATOM) or []
            state_names = []
            for a in state:
                try:
                    state_names.append(d.get_atom_name(a).lower())
                except Exception:
                    pass
            if "_net_wm_state_skip_taskbar" in state_names or "_net_wm_state_skip_pager" in state_names:
                continue
            pv = xprop(w, atoms["_NET_WM_PID"], Xatom.CARDINAL)
            pid = int(pv[0]) if pv else 0
            title = x_title(w, atoms)
            prog = _program_of(pid)
            if not prog:
                cls = w.get_wm_class()
                prog = (cls[1] if cls and len(cls) > 1 else "") or ""
            if not title and not prog:
                continue
            out.append({
                "window": "w:%d:%d" % (pid, int(wid)), "program": prog.lower(), "title": title,
                "place": _x11_place(w, atoms), "inFront": False,
                "minimised": "_net_wm_state_hidden" in state_names, "admin": False,
            })
        except Exception:
            continue
    if out:
        out[0]["inFront"] = True
    return out


def hyprland_windows():
    try:
        raw = subprocess.run(["hyprctl", "clients", "-j"], capture_output=True, text=True, timeout=3)
        clients = json.loads(raw.stdout or "[]")
    except Exception as e:
        raise RuntimeError("hyprctl couldn't list the windows: %s" % str(e)[:80])
    out = []
    for c in sorted(clients, key=lambda c: c.get("focusHistoryID", 9999)):
        if c.get("mapped") is False:
            continue
        pid = int(c.get("pid") or 0)
        addr = str(c.get("address") or "")
        prog = _program_of(pid) or clean(c.get("class") or c.get("initialClass") or "")
        at = c.get("at") or [0, 0]
        size = c.get("size") or [0, 0]
        out.append({"window": "w:%d:%s" % (pid, addr), "program": prog.lower(), "title": str(c.get("title") or ""), "place": [int(at[0]), int(at[1]), int(size[0]), int(size[1])], "inFront": len(out) == 0, "minimised": bool(c.get("hidden")), "admin": False})
    return out


def atspi_desktop():
    import gi
    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi
    return Atspi, Atspi.get_desktop(0)


def _role_name(o):
    try:
        return str(o.get_role_name() or "")
    except Exception:
        return ""


def _state(o, name):
    try:
        import gi
        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi
        return bool(o.get_state_set().contains(getattr(Atspi.StateType, name)))
    except Exception:
        return False


def _ext(o):
    try:
        import gi
        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi
        e = Atspi.Component.get_extents(o, Atspi.CoordType.SCREEN)
        return [int(e.x), int(e.y), int(e.width), int(e.height)]
    except Exception:
        return [0, 0, 0, 0]


# AT-SPI 2.60 can temporarily remove an unresponsive app from the desktop.
# Its root proxy still addresses the app's own unique bus name and root path.
_recent_roots = {}
_roots_lock = threading.Lock()


def _app_for_pid(pid):
    Atspi, desk = atspi_desktop()
    for i in range(desk.get_child_count()):
        app = desk.get_child_at_index(i)
        try:
            if int(app.get_process_id()) == int(pid):
                with _roots_lock:
                    _recent_roots.pop(pid, None)
                    _recent_roots[pid] = app
                    if len(_recent_roots) > 64:
                        del _recent_roots[next(iter(_recent_roots))]
                return app
        except Exception:
            continue
    with _roots_lock:
        root = _recent_roots.get(pid)
    if root is not None:
        try:
            if int(root.get_process_id()) == int(pid):
                # Read current children from the program, never the pre-freeze tree.
                root.clear_cache()
                return root
        except Exception:
            # A temporary timeout must not discard the route back to a waking app.
            pass
    return None


def _app_for_window(win):
    """The AT-SPI application and its top-level window node for a listed window."""
    Atspi, desk = atspi_desktop()
    tok = win["window"]
    parts = tok.split(":")
    pid = int(parts[1]) if len(parts) > 1 and parts[1].lstrip("-").isdigit() else 0
    app = _app_for_pid(pid) if pid else None
    if app is None:
        # fall back: match the window title among applications
        for i in range(desk.get_child_count()):
            a = desk.get_child_at_index(i)
            for j in range(a.get_child_count()):
                w = a.get_child_at_index(j)
                if _role_name(w) in ("frame", "window", "dialog") and clean(w.get_name()) == clean(win.get("title")):
                    return a, w
        return None, None
    target = None
    for j in range(app.get_child_count()):
        w = app.get_child_at_index(j)
        if _role_name(w) not in ("frame", "window", "dialog"):
            continue
        if clean(w.get_name()) == clean(win.get("title")):
            target = w
            break
        if target is None:
            target = w
    return app, target


# ── a program that doesn't respond ───────────────────────────────────────────

HUNG_SAY = "This program doesn't respond. Close it and open it again."
SLOW_SAY = "Reading this window took too long."
PROBE_S = 5.0
_ATSPI_TIMEOUT_MS = 25000


def _atspi_timeout(ms):
    """Give libatspi's own calls a limit. False when there is no AT-SPI here."""
    try:
        import gi
        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi
        Atspi.set_timeout(int(ms), int(ms))
        return True
    except Exception:
        return False


def _a11y_prepare():
    """Give libatspi the accessibility bus address before it guesses it.

    libatspi aborts (dbind-ERROR, SIGTRAP) when the bus socket is not there yet
    while another program is just starting the bus; measured when Chromium and
    the helper start together. org.a11y.Bus.GetAddress waits for the launcher,
    and AT_SPI_BUS_ADDRESS makes libatspi use that address directly.
    """
    if os.environ.get("AT_SPI_BUS_ADDRESS"):
        return
    try:
        import dbus
        b = dbus.SessionBus()
        addr = str(b.call_blocking("org.a11y.Bus", "/org/a11y/bus", "org.a11y.Bus", "GetAddress", "", (), timeout=2.0) or "")
        if addr:
            os.environ["AT_SPI_BUS_ADDRESS"] = addr
    except Exception:
        pass


def _program_answers(win, limit_s=None):
    """Ask the program one cheap thing through AT-SPI: its window's name and children.

    "alive" when it answers within the limit (PROBE_S seconds, docs/skywake.md),
    "hung" when nothing comes back in time, and "missing" when the service
    answered quickly but the program has no window in the accessibility tree
    (a program that isn't accessible, which is not a hung one). libatspi's
    timeout is set for the probe and put back afterwards; the call runs on a
    watching thread, so also a call that ignores the timeout cannot hold the
    helper: join() returns at the limit and the thread is a daemon.
    """
    limit = PROBE_S if limit_s is None else float(limit_s)
    _atspi_timeout(int(limit * 1000))
    t0 = time.monotonic()
    out = {}

    def ask():
        try:
            _app, wnode = _app_for_window(win)
            if wnode is None:
                out["state"] = "missing"
                return
            try:
                wnode.get_name()
            except Exception:
                pass
            try:
                wnode.get_child_count()
            except Exception:
                pass
            out["state"] = "alive"
        except Exception:
            out["state"] = "missing"

    th = threading.Thread(target=ask, daemon=True)
    th.start()
    th.join(limit)
    elapsed = time.monotonic() - t0
    _atspi_timeout(_ATSPI_TIMEOUT_MS)
    if out.get("state") == "alive":
        return "alive"
    # libatspi reports a call that hit its timeout as a missing node. That is
    # not an answer, it is the program not answering: the hung one.
    if th.is_alive() or elapsed >= limit - 0.25:
        return "hung"
    return "missing"


def _win_of(job):
    """The window dict a job names, or None when it is already gone."""
    try:
        tok = job.get("window") if isinstance(job, dict) else None
        return next((w for w in list_windows() if w["window"] == tok), None)
    except Exception:
        return None


def _took_too_long_say(win, limit_s=0.75):
    """The words for a read that took too long (docs/skywake.md).

    HUNG_SAY only when the system says the program hangs or it does not answer the
    question for its name; when it answers, the window is only slow.
    """
    if win is not None:
        try:
            if _program_answers(win, limit_s=limit_s) == "hung":
                return HUNG_SAY
        except Exception:
            pass
    return SLOW_SAY


def gnome_windows():
    """GNOME on Wayland gives no list of windows: take the top windows from AT-SPI."""
    Atspi, desk = atspi_desktop()
    out = []
    for i in range(desk.get_child_count()):
        app = desk.get_child_at_index(i)
        try:
            pid = int(app.get_process_id())
        except Exception:
            pid = 0
        prog = _program_of(pid) or clean(app.get_name())
        for j in range(app.get_child_count()):
            w = app.get_child_at_index(j)
            if _role_name(w) not in ("frame", "window", "dialog"):
                continue
            name = str(w.get_name() or "")
            if not name:
                continue
            place = _ext(w)
            out.append({"window": "a:%d:%d" % (pid, j), "program": prog.lower(), "title": name, "place": [0, 0, place[2], place[3]], "inFront": len(out) == 0, "minimised": not _state(w, "SHOWING"), "admin": False})
    return out


def list_windows():
    st = status()
    disp = st["display"]
    if disp == "x11":
        return x11_windows()
    if disp == "hyprland":
        return hyprland_windows()
    if disp in ("gnome", "wayland"):
        return gnome_windows()
    return []


# ── AT-SPI look and steps ────────────────────────────────────────────────────

def _a11y_set():
    """Only borrow a known-off switch. The status object lives on the session bus."""
    try:
        import dbus
        obj = dbus.SessionBus().get_object("org.a11y.Bus", "/org/a11y/bus")
        props = dbus.Interface(obj, "org.freedesktop.DBus.Properties")
        if props.Get("org.a11y.Status", "IsEnabled", timeout=1.0):
            return None
        props.Set("org.a11y.Status", "IsEnabled", dbus.Boolean(True), timeout=1.0)
        return props
    except Exception:
        return None


def _a11y_restore(props):
    if props is not None:
        try:
            import dbus
            props.Set("org.a11y.Status", "IsEnabled", dbus.Boolean(False), timeout=1.0)
        except Exception:
            pass


def _id_of(pid, indices):
    return "%d:%s" % (pid, ".".join(str(i) for i in indices))


def _resolve(ctrl_id):
    """The AT-SPI object for an id written by _id_of."""
    parts = str(ctrl_id).split(":", 1)
    if len(parts) != 2 or not parts[0].isdigit():
        return None
    pid = int(parts[0])
    idx = [int(x) for x in parts[1].split(".") if x != ""]
    try:
        Atspi, desk = atspi_desktop()
        app = _app_for_pid(pid)
        if app is None:
            return None
        o = app
        for i in idx:
            if i < 0 or i >= o.get_child_count():
                return None
            o = o.get_child_at_index(i)
            if o is None:
                return None
        return o
    except Exception:
        return None


def _attrs(o):
    try:
        a = o.get_attributes()
        return {str(k).lower(): v for k, v in (a.items() if hasattr(a, "items") else [])}
    except Exception:
        return {}


_STEP_HINT = [""]
_HINT_ENDS = " \t\r\n\u200b\u200c\u200d\u2060\ufeff"


def _hint_ends(text):
    """White space and signs without a width at the two ends don't count (docs/skywake.md)."""
    return str(text or "").strip(_HINT_ENDS)


def _hint_of(o):
    """A field's grey hint: its own; when the field names none, control.hint of the step in progress."""
    attrs = _attrs(o)
    own = attrs.get("placeholder-text", "") or attrs.get("placeholder", "") or (str(o.get_description()) if o.get_description() else "")
    if _hint_ends(own):
        return own
    return _STEP_HINT[0]


def _raw_text_of(o):
    """The text the field actually holds. `did`, `before` and `clear` use this.
    Returns None when the text cannot be read (docs/skywake.md: an unreadable
    field is null, never "")."""
    try:
        import gi
        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi
        t = Atspi.Text.get_text(o, 0, -1)
        return None if t is None else str(t)
    except Exception:
        return None


def _is_hint_field(o):
    try:
        role = _role_name(o)
        return role in ("password text", "entry") or (role == "text" and _state(o, "EDITABLE"))
    except Exception:
        return False


def _hint_equal(o, text):
    """True when the field's own hint is showing as its text. Only the hint counts."""
    if o is None or not _is_hint_field(o):
        return False
    hint = _hint_ends(_hint_of(o))
    return bool(hint and _hint_ends(text) == hint)


def _text_of(o):
    """The shown value: a text that is exactly the field's own hint counts as empty."""
    text = _raw_text_of(o)
    # A text that is exactly the field's own hint counts as empty, in a look
    # and in a handed-out value (docs/skywake.md). Only the hint counts, never
    # the name: in doubt it is the user's text.
    if _hint_equal(o, text):
        return ""
    return text


def _type_before(o):
    """Raw text for a type step. A field that only shows its hint is empty."""
    raw = _raw_text_of(o)
    return "" if _hint_equal(o, raw) else raw


def _field_empty(o, raw):
    """After clear: empty, or the hint showing again, counts as empty."""
    if raw is None:
        return False
    if not str(raw).strip():
        return True
    return _hint_equal(o, raw)


def _shown_of(o, raw=None):
    """The value handed out: hint-equal text is ""."""
    if o is None:
        return raw
    text = _raw_text_of(o) if raw is None else raw
    return "" if _hint_equal(o, text) else text


def _tick_of(o):
    """A check box or radio button, as the agreement words it: on, off or mixed."""
    try:
        import gi
        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi
        st = o.get_state_set()
        if hasattr(Atspi.StateType, "INDETERMINATE") and st.contains(Atspi.StateType.INDETERMINATE):
            return "mixed"
        return "on" if st.contains(Atspi.StateType.CHECKED) else "off"
    except Exception:
        return "off"


_INVISIBLE = "\u200b\u200c\u200d\u2060\ufeff"


def _norm_text(v):
    """Line breaks alike; white space and signs without a width at the two ends
    don't count (docs/skywake.md, clear: true)."""
    s = str(v or "").replace("\r\n", "\n").replace("\r", "\n")
    return re.sub(r"^[\s" + _INVISIBLE + r"]+|[\s" + _INVISIBLE + r"]+$", "", s)


def _exact_text(seen, text):
    return seen is not None and _norm_text(seen) == _norm_text(text)


def _control(o, pid, indices, frame):
    role_name = _role_name(o)
    if not _state(o, "SHOWING") or not _state(o, "VISIBLE"):
        return None
    plain = False
    if role_name in ("password text",):
        role = "field"
        secret = True
    elif role_name in ("entry",):
        role = "field"
        secret = False
    elif role_name in ("text",):
        editable = _state(o, "EDITABLE")
        role = "field" if editable else "text"
        secret = False
        plain = not editable
    elif role_name in ("label", "static"):
        # Words on the window: a GTK label or a static text in a page. Only a
        # leaf counts; the heading/paragraph/label around the same words has
        # children and would say it twice (docs/skywake.md: each text once).
        role = "text"
        secret = False
        plain = True
    elif role_name in ROLES:
        role = ROLES[role_name]
        secret = False
    else:
        return None
    if plain:
        try:
            if o.get_child_count() > 0:
                return None
        except Exception:
            pass
    name = str(o.get_name() or "")
    if plain:
        name = name.strip()
        if not name:
            return None
    # A password field is shown as such, with no value. Its name may well be
    # "Password". A long name or one that looks private never makes a control
    # vanish: Windows cuts a name after 200 characters and leaves nothing out.
    if len(name) > 200:
        name = name[:200]
    attrs = _attrs(o)
    ext = _ext(o)
    rel = [ext[0] - frame[0], ext[1] - frame[1], ext[2], ext[3]]
    if rel[2] <= 0 or rel[3] <= 0:
        return None
    enabled = _state(o, "ENABLED") or _state(o, "SENSITIVE")
    value = None
    if role == "field" and not secret:
        value = _text_of(o)
    can = []
    if role in ("button", "link", "check", "radio", "tab", "menu", "item", "combo", "slider"):
        can = ["press"]
    if role == "field":
        can = ["press"] if secret else ["press", "fill"]
    if role == "check":
        value = _tick_of(o)
    if role == "radio":
        value = _tick_of(o)
    # A tab has no value: docs/skywake.md gives a value only to field, check and radio.
    return {
        "id": _id_of(pid, indices), "role": role, "name": name if role != "field" else (name or attrs.get("placeholder-text", "") or ""),
        "hint": _hint_of(o),
        "key": attrs.get("id", ""), "value": None if secret else value,
        "place": rel, "on": bool(enabled), "focused": _state(o, "FOCUSED"), "secret": secret, "can": can,
    }


def _walk_controls(win_node, pid, frame, most, deadline, hidden):
    Atspi, desk = atspi_desktop()
    found = []
    seen_text = set()
    more_count = 0
    nodes = 0
    truncated = False
    too_slow = False
    stack = []
    # indices start from the app: window is app child j; we record its index in the parent
    try:
        wj = win_node.get_index_in_parent()
    except Exception:
        wj = 0
    start_idx = [wj]
    stack.append((win_node, start_idx))
    while stack:
        if time.monotonic() > deadline:
            truncated = True
            too_slow = True
            break
        o, indices = stack.pop()
        nodes += 1
        if nodes > 6000:
            truncated = True
            break
        if o is not win_node:
            c = _control(o, pid, indices, frame)
            if c is not None and c["role"] == "text":
                if c["name"] in seen_text:
                    c = None
                else:
                    seen_text.add(c["name"])
            if c is not None:
                found.append(c)
        # descend (DFS, children reversed so document order)
        try:
            n = o.get_child_count()
        except Exception:
            n = 0
        kids = []
        for i in range(n):
            ch = o.get_child_at_index(i)
            if ch is not None and _state(ch, "SHOWING"):
                kids.append((ch, indices + [i]))
        for k in reversed(kids):
            stack.append(k)
    priority = {"field": 0, "button": 1, "link": 2, "check": 3, "radio": 4, "tab": 5, "combo": 6, "item": 7, "menu": 8, "slider": 9, "text": 10, "document": 11, "picture": 12}
    found.sort(key=lambda c: (priority.get(c["role"], 20), c["place"][1], c["place"][0]))
    more = max(0, len(found) - most)
    controls = found[:most]
    if truncated:
        more = max(1, more)
    return controls, more, too_slow


def _frame_of(win):
    tok = win["window"]
    if tok.startswith("a:"):
        return [0, 0]
    if status()["display"] == "x11":
        try:
            from Xlib import Xatom, X
            d = dpy()
            atoms = xatoms()
            wid = int(tok.split(":")[-1])
            w = d.create_resource_object("window", wid)
            place = _x11_place(w, atoms)
            return [place[0], place[1]]
        except Exception:
            return [win["place"][0], win["place"][1]]
    return [win["place"][0], win["place"][1]]


def look(job):
    win = next((w for w in list_windows() if w["window"] == job.get("window")), None)
    if win is None:
        return {"ok": False, "reason": "window_closed", "detail": "That window is not open any more."}
    if _program_answers(win) == "hung":
        return {"ok": False, "reason": "failed", "detail": HUNG_SAY}
    hidden = bool(job.get("hidden"))
    borrowed = _a11y_set() if hidden else None
    try:
        return _look_controls(job, win, hidden)
    finally:
        _a11y_restore(borrowed)


def _look_controls(job, win, hidden):
    most = max(1, min(int(job.get("most") or 200), 400))
    # The look gets the job's own limit: one second before timeoutMs, as the steps do
    # with _deadline (docs/skywake.md; the core gives a look 20 seconds).
    deadline = job.get("_deadline")
    if not deadline:
        try:
            tmo_ms = int(job.get("timeoutMs") or 12000)
        except Exception:
            tmo_ms = 12000
        deadline = time.monotonic() + max(0.25, (tmo_ms - 1000) / 1000.0)
    if _abandoned(job):
        return {"ok": False, "reason": "failed", "detail": _took_too_long_say(win)}
    app = None
    wnode = None
    try:
        app, wnode = _app_for_window(win)
    except Exception as e:
        return {"ok": False, "reason": "failed", "detail": "AT-SPI couldn't be asked: %s" % str(e)[:120]}
    if wnode is None:
        # A program that just came back from a freeze is not in the desktop's
        # accessibility tree for a moment: at-spi2-core 2.60 hides an unresponsive
        # program until its next ping (up to half a minute). Wait a little for the
        # window to be back instead of saying at once that it shows no controls.
        retry_end = time.monotonic() + (1.0 if hidden else 2.0)
        while wnode is None and time.monotonic() < retry_end:
            if _abandoned(job):
                return {"ok": False, "reason": "failed", "detail": _took_too_long_say(win)}
            time.sleep(0.2)
            try:
                app, wnode = _app_for_window(win)
            except Exception:
                wnode = None
        if wnode is None:
            return {"ok": False, "reason": "no_way", "detail": "This window doesn't show its controls through the accessibility service. Try closing the program and letting SkyWake start it again."}
    pid = int(win["window"].split(":")[1]) if win["window"].split(":")[1].isdigit() else 0
    frame = _frame_of(win)
    controls = []
    more = 0
    tries = 0
    while True:
        if _abandoned(job):
            return {"ok": False, "reason": "failed", "detail": _took_too_long_say(win)}
        controls, more, too_slow = _walk_controls(wnode, pid, frame, most, deadline, hidden)
        tries += 1
        if too_slow:
            # It answered for its name, so it is a window that only took too long to read.
            return {"ok": False, "reason": "failed", "detail": _took_too_long_say(win)}
        if controls or not hidden or tries >= 3 or time.monotonic() > deadline:
            break
        time.sleep(0.6)
    if not controls and time.monotonic() > deadline:
        return {"ok": False, "reason": "failed", "detail": _took_too_long_say(win)}
    detail = ""
    pic = None
    if job.get("picture"):
        pic = _capture_png(str(job["picture"]), win)
        if pic is None:
            detail = "The picture of this window couldn't be taken."
    return {"ok": True, "window": win, "controls": controls, "more": more, "picture": pic, "detail": detail}


def _fit(old, new):
    if new is None:
        return False
    if old.get("role") != new.get("role") or clean(old.get("name")) != clean(new.get("name")):
        return False
    p, q = old.get("place") or [0, 0, 0, 0], new.get("place") or [0, 0, 0, 0]
    return all(abs(int(p[i]) - int(q[i])) <= 8 for i in range(4))


def _may_have_sent(job):
    """Remember that a key, a click, text or a scroll may have reached the program.

    A step that sent anything must not be tried by a second way: the first
    input cannot be taken back (docs/skywake.md).
    """
    try:
        job["_sent"] = True
    except Exception:
        pass


def _too_long(job, text, way):
    """Is this text too long for the time of its step? Then the sentence that
    says so, else "".

    A step answers at the latest one second before its timeoutMs (docs/skywake.md,
    "How the core talks to a helper"), and 1.5 seconds stay free for reading the
    text back. One letter takes 0.037 s with own and 0.02 s with front (measured
    in Ubuntu on 31 December 2026). A text that can't fit isn't begun: half a
    text and a wrong reason are worse than none.
    """
    try:
        n = len(text)
        end = job.get("_deadline")
        if not n or not end:
            return ""
        seconds = max(0.0, float(end) - time.monotonic() - 1.5)
        fits = int(seconds / (0.037 if way == "own" else 0.02))
        if n <= fits:
            return ""
        return "This text has %d letters, and only %d can be typed in the time of this step. Nothing was typed." % (n, fits)
    except Exception:
        return ""


def _abandoned(job):
    """True once the helper gave this job up: no more keys, clicks or flights.

    The helper answers every job at the latest one second before its timeoutMs
    (docs/skywake.md, "How the core talks to a helper"); a worker that was
    blocked and wakes up later must stop before its next side effect.
    """
    if job.get("_abandoned"):
        return True
    end = job.get("_deadline")
    return bool(end) and time.monotonic() > end


def _stop(job):
    return bool(job.get("stop")) and os.path.exists(job["stop"])


def _see_ms(job):
    """How long to wait for the focus or the text to show: seeMs, 2500 when
    the job doesn't say it (docs/skywake.md, "step")."""
    try:
        v = int(job.get("seeMs") or 2500)
    except Exception:
        v = 2500
    return max(1, min(v, 120000))


def _idle_ms():
    """How long since the last real key or mouse input, in ms; None if unknown.

    python-xlib carries the MIT-SCREEN-SAVER request itself, so libXss.so isn't
    needed. The ctypes path stays as a fallback for a system whose python-xlib
    has no screensaver module.
    """
    try:
        info = dpy().screen().root.screensaver_query_info()
        return int(info.idle)
    except Exception:
        pass
    try:
        x11 = ctypes.CDLL("libX11.so.6")
        xss = ctypes.CDLL("libXss.so.1")
        x11.XOpenDisplay.restype = c_void_p
        x11.XOpenDisplay.argtypes = [c_char_p]
        x11.XDefaultRootWindow.restype = c_ulong
        x11.XDefaultRootWindow.argtypes = [c_void_p]
        xss.XScreenSaverAllocInfo.restype = c_void_p

        class Info(Structure):
            _fields_ = [("window", c_ulong), ("state", c_int), ("kind", c_int), ("til_or_since", c_ulong), ("idle", c_ulong), ("eventMask", c_ulong)]

        d = x11.XOpenDisplay(None)
        if not d:
            return None
        info = xss.XScreenSaverAllocInfo()
        xss.XScreenSaverQueryInfo.argtypes = [c_void_p, c_ulong, c_void_p]
        ok = xss.XScreenSaverQueryInfo(d, x11.XDefaultRootWindow(d), info)
        idle = ctypes.cast(info, POINTER(Info)).contents.idle if ok else None
        x11.XCloseDisplay(d)
        return int(idle) if idle is not None else None
    except Exception:
        return None


def _active_window():
    try:
        from Xlib import Xatom
        d = dpy()
        root = d.screen().root
        atoms = xatoms()
        v = xprop(root, atoms["_NET_ACTIVE_WINDOW"], Xatom.WINDOW)
        return int(v[0]) if v else 0
    except Exception:
        return 0


def _set_active(wid):
    try:
        from Xlib import X, display, protocol
        d = dpy()
        root = d.screen().root
        atom = d.intern_atom("_NET_ACTIVE_WINDOW")
        ev = protocol.event.ClientMessage(window=wid, client_type=atom, data=(32, [2, X.CurrentTime, 0, 0, 0]))
        root.send_event(ev, event_mask=X.SubstructureRedirectMask | X.SubstructureNotifyMask)
        d.sync()
        return True
    except Exception:
        return False


def _core_focus_id():
    """The core keyboard focus, read on the normal Xlib connection.

    The connection that made the second master (XISetClientPointer) gets its
    own view from XGetInputFocus: it reports the window that master focused.
    A normal connection still sees the user's focus. Everything that asks
    where the USER is (user_active, frontStayed, restoring the focus) reads
    here, never from the master's connection and never from the title-bar
    marker.
    """
    try:
        f = dpy().get_input_focus().focus
        return int(f.id) if hasattr(f, "id") else int(f)
    except Exception:
        return 0


def _focus_in(wid):
    """Is the core focus the window wid or a child of it (toolkit entry, etc.)?"""
    wid = int(wid)
    f = _core_focus_id()
    if f in (0, 1):
        return False
    try:
        d = dpy()
        w = d.create_resource_object("window", f)
        for _ in range(16):
            if int(w.id) == wid:
                return True
            tree = w.query_tree()
            parent = tree.parent
            if parent is None or int(parent.id) == int(tree.root.id):
                return False
            w = d.create_resource_object("window", int(parent.id))
    except Exception:
        return False
    return False


def _window_of(wid):
    """The client window (from the window list) that contains wid, else None."""
    if int(wid) in (0, 1):
        return None
    try:
        d = dpy()
        ids = {_x_window_id(x["window"]) for x in list_windows() if str(x.get("window", "")).startswith("w:")}
        w = d.create_resource_object("window", int(wid))
        for _ in range(16):
            if int(w.id) in ids:
                return int(w.id)
            tree = w.query_tree()
            parent = tree.parent
            if parent is None or int(parent.id) == int(tree.root.id):
                return None
            w = d.create_resource_object("window", int(parent.id))
    except Exception:
        return None
    return None


def _snapshot():
    """Core focus, stacking, title-bar marker and pointer, read without touching anything."""
    try:
        d = dpy()
        atoms = xatoms()
        root = d.screen().root
        st = xprop(root, atoms["_NET_CLIENT_LIST_STACKING"])
        act = xprop(root, atoms["_NET_ACTIVE_WINDOW"])
        q = root.query_pointer()
        return {
            "focus": _core_focus_id(),
            "stack": [int(x) for x in st] if st is not None else [],
            "active": int(act[0]) if act else 0,
            "pointer": [int(q.root_x), int(q.root_y)],
        }
    except Exception:
        return {"focus": 0, "stack": [], "active": 0, "pointer": None}


def _ask_active(wid):
    """One _NET_ACTIVE_WINDOW client message for wid, source 2 (a pager), with a
    real server timestamp (from a PropertyNotify on our own little window)."""
    try:
        from Xlib import X, Xatom, display as xdisplay, protocol
        d = xdisplay.Display()
        root = d.screen().root
        ts = 0
        try:
            lwin = root.create_window(0, 0, 1, 1, 0, d.screen().root_depth, X.InputOutput, X.CopyFromParent, event_mask=X.PropertyChangeMask)
            lwin.change_property(d.intern_atom("_SKYWAKE_TIME"), Xatom.STRING, 8, b"x")
            d.sync()
            end = time.monotonic() + 1.0
            while time.monotonic() < end and not ts:
                while d.pending_events():
                    ev = d.next_event()
                    if ev.type == X.PropertyNotify:
                        ts = int(ev.time)
                if not ts:
                    time.sleep(0.02)
        except Exception:
            ts = 0
        ev = protocol.event.ClientMessage(window=int(wid), client_type=d.intern_atom("_NET_ACTIVE_WINDOW"), data=(32, [2, ts, 0, 0, 0]))
        root.send_event(ev, event_mask=X.SubstructureRedirectMask | X.SubstructureNotifyMask)
        d.sync()
        d.close()
        return True
    except Exception:
        return False


def _set_input_focus(wid):
    """XSetInputFocus(wid, RevertToParent, CurrentTime) on a normal connection."""
    try:
        from Xlib import X
        d = dpy()
        d.set_input_focus(int(wid), X.RevertToParent, X.CurrentTime)
        d.sync()
        return True
    except Exception:
        return False


def _lower_below(target_wid, user_wid):
    """Put the target's frame right below the user's frame (XConfigureWindow, Below)."""
    try:
        from Xlib import X
        d = dpy()

        def frame(wid):
            w = d.create_resource_object("window", int(wid))
            for _ in range(16):
                tree = w.query_tree()
                if int(tree.parent.id) == int(tree.root.id):
                    return w
                w = d.create_resource_object("window", int(tree.parent.id))
            return None

        tf, uf = frame(target_wid), frame(user_wid)
        if tf is None or uf is None:
            return False
        tf.configure(stack_mode=X.Below, sibling=uf)
        d.sync()
        time.sleep(0.15)
        return True
    except Exception:
        return False


def _user_active(win, job):
    if _abandoned(job):
        return {"ok": False, "reason": "failed", "detail": _took_too_long_say(win)}
    if status()["display"] != "x11" or not win["window"].startswith("w:"):
        return None
    wid = int(win["window"].split(":")[-1])
    # Which window the user is in is the core keyboard focus, read BEFORE the
    # master touches anything. The title-bar marker moves to the target when
    # the master focuses it; trusting it would see ourselves as the user.
    if not _focus_in(wid):
        return None
    quiet = int(job.get("quietMs") or 2000)
    wait_ms = max(0, int(job.get("waitQuietMs") or 0))
    idle = _idle_ms()
    if idle is None or idle >= quiet:
        return None
    end = time.monotonic() + wait_ms / 1000.0
    while time.monotonic() < end:
        if _abandoned(job):
            return {"ok": False, "reason": "failed", "detail": _took_too_long_say(win)}
        time.sleep(0.1)
        idle = _idle_ms()
        if idle is None or idle >= quiet:
            return None
    return {"ok": False, "reason": "user_active", "detail": "You are working in that window. Nothing was touched."}


def _in_front():
    """The window id that has the user's keyboard right now, or None.

    Read from _NET_CLIENT_LIST_STACKING of the root window; walk up from
    _core_focus_id() through parents until an id is in that list. 0, 1 or
    the root window: None. Any error: None. Don't use _window_of or
    list_windows() - they are too slow for 25 times a second.
    """
    try:
        d = dpy()
        atoms = xatoms()
        root = d.screen().root
        st = xprop(root, atoms["_NET_CLIENT_LIST_STACKING"])
        stack = set(int(x) for x in st) if st is not None else set()
        root_id = int(root.id)
        f = _core_focus_id()
        if f in (0, 1) or f == root_id:
            return None
        w = d.create_resource_object("window", f)
        for _ in range(16):
            wid = int(w.id)
            if wid in stack:
                return wid
            tree = w.query_tree()
            parent = tree.parent
            if parent is None or int(parent.id) == root_id:
                return None
            w = d.create_resource_object("window", int(parent.id))
        return None
    except Exception:
        return None


_HAND_MASK = 0x100 | 0x400 | 0x8 | 0x40  # left button, right button, Alt, Super


class _FrontGuard:
    """Watch where the user is while a step runs, every 15 ms.

    `user` is the window where the user is. `mine(id)` tells whether a
    window belongs to the step. Has `jumped`, `came` and `hold`, all False
    at the start. `end(stay)` stops the thread after `stay` seconds.
    """

    def __init__(self, job, user, mine):
        self.job = job
        self.user = user
        self.mine = mine
        self.jumped = False
        self.came = False
        self.hold = False
        self.hand = 0.0
        self._stop = threading.Event()
        self._dpy = None
        self._thread = threading.Thread(target=self._look, daemon=True)
        self._thread.start()

    def _look(self):
        try:
            from Xlib import display as xdisplay
            self._dpy = xdisplay.Display()
            root = self._dpy.screen().root
            while not self._stop.is_set():
                try:
                    # The user's hand is read before AND after the look at the
                    # front: a click that lands between the two reads belongs to
                    # the window that came. A jump is declared only when neither
                    # read shows a button, Alt or Super.
                    before = self._hand_down(root)
                    if before:
                        self.hand = time.monotonic()
                    front = _in_front()
                    after = self._hand_down(root)
                    if after:
                        self.hand = time.monotonic()
                    if front is not None:
                        if not self.mine(front):
                            self.user = front
                        elif not self.came and (before or after or time.monotonic() - self.hand < 0.7):
                            self.came = True
                        elif not self.came and not self.hold:
                            self.jumped = True
                            if self.user:
                                _ask_active(self.user)
                except Exception:
                    pass
                self._stop.wait(0.015)
        finally:
            if self._dpy is not None:
                try:
                    self._dpy.close()
                except Exception:
                    pass
            conn = getattr(_DPY, "conn", None)
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass
                _DPY.conn = None

    @staticmethod
    def _hand_down(root):
        """Is a mouse button, Alt or Super down right now? Then it is the user's hand."""
        try:
            return bool(root.query_pointer().mask & _HAND_MASK)
        except Exception:
            return False

    def end(self, stay):
        if stay and stay > 0:
            time.sleep(stay)
        self._stop.set()
        self._thread.join(1.0)


def _given_up(job=None, win=None):
    """The worker was given up (or its deadline passed): say why, and send nothing more.
    HUNG_SAY only when the program does not answer for its name; otherwise too slow."""
    return {"ok": False, "reason": "failed", "detail": _took_too_long_say(win if win is not None else _win_of(job))}


def _answer(job, result, base):
    out = dict(base)
    out.update(result)
    out.setdefault("ok", False)
    out["v"] = 2
    out["id"] = job.get("id")
    if job.get("do") == "type":
        out["letters"] = job.get("_letters", 0)
    return out


def _pick_action(o, press_only=False):
    import gi
    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi
    try:
        n = Atspi.Action.get_n_actions(o)
    except Exception:
        return None
    names = []
    for i in range(n):
        try:
            names.append(str(Atspi.Action.get_action_name(o, i)).lower())
        except Exception:
            names.append("")
    for i, name in enumerate(names):
        if name in ("click", "press", "activate", "toggle", "check", "uncheck"):
            return i
    if not press_only and n == 1:
        return 0
    return None


def step_direct(job, win, old, obj):
    import gi
    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi
    do = job.get("do")
    base = {"way": "direct", "flew": False, "at": None, "ms": 0}
    if do == "fly":
        return _answer(job, {"ok": True, "detail": _untouched_detail(job, False, None), "did": False}, base)

    def gave_up():
        return _answer(job, {"ok": False, "reason": "failed", "did": False, "detail": _took_too_long_say(win)}, base)

    if _abandoned(job):
        return gave_up()
    if do == "click":
        idx = _pick_action(obj)
        if idx is None:
            return _answer(job, {"ok": False, "reason": "no_way", "detail": "This control takes no press from the accessibility service."}, base)
        if _abandoned(job):
            return gave_up()
        try:
            took = bool(Atspi.Action.do_action(obj, idx))
        except Exception as e:
            return _answer(job, {"ok": False, "reason": "no_way", "detail": "The press failed: %s" % str(e)[:80]}, base)
        if took:
            _may_have_sent(job)
        time.sleep(0.12)
        if old is not None and old.get("role") in ("check", "radio"):
            # A check box changed: read the state again, up to seeMs.
            before_val = old.get("value")
            end = time.monotonic() + _see_ms(job) / 1000.0
            changed = False
            while True:
                if _abandoned(job):
                    return gave_up()
                cur = _resolve(old["id"])
                changed = cur is not None and _tick_of(cur) != before_val
                if changed or time.monotonic() >= end:
                    break
                time.sleep(0.06)
            did = bool(took and changed)
            detail = "pressed by the accessibility service" if did else ("The box didn't change." if took else "The accessibility service didn't take the press.")
            cur = _resolve(old["id"])
            return _answer(job, {"ok": bool(took), "did": did, "value": _tick_of(cur) if cur is not None else before_val, "detail": detail}, base)
        return _answer(job, {"ok": bool(took), "did": bool(took), "detail": "pressed by the accessibility service" if took else "The accessibility service didn't take the press."}, base)
    if do == "type":
        if job.get("enter"):
            return _answer(job, {"ok": False, "reason": "no_way", "detail": "Direct typing has no Enter here; the next way can try."}, base)
        if old["role"] != "field":
            return _answer(job, {"ok": False, "reason": "no_way", "detail": "That is not a field."}, base)
        if _abandoned(job):
            return gave_up()
        before = _type_before(obj)
        if before is None:
            return _answer(job, {"ok": False, "reason": "failed", "did": False, "left": False, "value": None, "detail": "The field's text can't be read, so nothing was typed."}, base)
        if _abandoned(job):
            return gave_up()
        text = str(job.get("text") or "")
        clear = bool(job.get("clear"))
        expected = text if clear else before + text
        try:
            if clear:
                took = Atspi.EditableText.set_text_contents(obj, text)
            else:
                took = Atspi.EditableText.insert_text(obj, len(before), text, len(text))
        except Exception as e:
            return _answer(job, {"ok": False, "reason": "no_way", "detail": "The field took no text from the accessibility service: %s" % str(e)[:80]}, base)
        if took is False:
            # Chromium's web inputs say no to EditableText: the next way can type.
            return _answer(job, {"ok": False, "reason": "no_way", "detail": "The field took no text from the accessibility service; the next way can try."}, base)
        job["_letters"] = len(text)
        _may_have_sent(job)
        end = time.monotonic() + _see_ms(job) / 1000.0
        seen = None
        while time.monotonic() < end:
            if _abandoned(job):
                return gave_up()
            seen = _raw_text_of(obj)
            good = (_exact_text(seen, text) if text else _field_empty(obj, seen)) if clear else (seen is not None and text in seen and (seen != before or not text))
            if good:
                break
            time.sleep(0.08)
        did = (_exact_text(seen, text) if text else _field_empty(obj, seen)) if clear else (seen is not None and text in seen and (seen != before or not text))
        return _answer(job, {"ok": True, "did": did, "value": _shown_of(obj, seen), "detail": "" if did else "The text didn't read back from the field."}, base)
    if do == "press":
        return _answer(job, {"ok": False, "reason": "no_way", "detail": "Direct key presses aren't available; the next way can try."}, base)
    if do == "scroll":
        amount = int(job.get("amount") or 0)
        if not amount:
            return _answer(job, {"ok": False, "reason": "no_way", "detail": "Nothing to scroll."}, base)
        if _abandoned(job):
            return gave_up()
        target = obj if obj is not None else _window_node(win)[0]
        if target is None:
            return _answer(job, {"ok": False, "reason": "no_way", "detail": "Nothing to scroll with the accessibility service."}, base)
        before = _control_signature(win)
        if _abandoned(job):
            return gave_up()
        try:
            kind = Atspi.ScrollType.BOTTOM_EDGE if amount > 0 else Atspi.ScrollType.TOP_EDGE
            took = Atspi.Component.scroll_to(target, kind)
        except Exception as e:
            return _answer(job, {"ok": False, "reason": "no_way", "detail": "The accessibility service can't scroll: %s" % str(e)[:80]}, base)
        if took is False:
            return _answer(job, {"ok": True, "did": False, "detail": "This control can't be scrolled with the accessibility service."}, base)
        _may_have_sent(job)
        # Read it back: only a change that is there afterwards counts.
        end = time.monotonic() + _see_ms(job) / 1000.0
        changed = False
        while True:
            if _abandoned(job):
                return gave_up()
            time.sleep(0.12)
            changed = _control_signature(win) != before
            if changed or time.monotonic() >= end:
                break
        return _answer(job, {"ok": True, "did": changed, "detail": "scrolled by the accessibility service" if changed else "The accessibility service didn't move anything."}, base)
    return _answer(job, {"ok": False, "reason": "failed", "detail": "Unknown step."}, base)


# ── X11 own way: an XInput2 master pair with its own XTEST pointer and keyboard ──

class _AddMaster(Structure):
    _fields_ = [("type", c_int), ("pad", c_int), ("name", c_char_p), ("send_core", c_int), ("enable", c_int)]


class _RemoveMaster(Structure):
    _fields_ = [("type", c_int), ("deviceid", c_int), ("return_mode", c_int), ("return_pointer", c_int), ("return_keyboard", c_int)]


class _XIDeviceInfo(Structure):
    _fields_ = [("deviceid", c_int), ("name", c_char_p), ("use", c_int), ("attachment", c_int), ("enabled", c_int), ("num_classes", c_int), ("classes", c_void_p)]


# Xlib's default error handler exits the process on a BadWindow/BadMatch. A
# window that vanished between the look and the key is an answer, not a crash.
_XERR_CB = ctypes.CFUNCTYPE(c_int, c_void_p, c_void_p)(lambda d, e: 0)


def _pid_alive(pid):
    try:
        os.kill(int(pid), 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except Exception:
        return False


class _Own:
    """The second XInput2 master pair for ONE own step.

    Created when the step starts, removed when it ends. Leftovers of a helper
    that was killed are called "skywake-<pid>" and removed at the start of the
    next own step once that pid is gone.
    """

    def __init__(self):
        x = self.X11 = ctypes.CDLL("libX11.so.6")
        self.XI = ctypes.CDLL("libXi.so.6")
        self.XT = ctypes.CDLL("libXtst.so.6")
        x.XOpenDisplay.restype = c_void_p
        x.XOpenDisplay.argtypes = [c_char_p]
        x.XCloseDisplay.argtypes = [c_void_p]
        x.XSync.argtypes = [c_void_p, c_int]
        x.XSetErrorHandler.argtypes = [c_void_p]
        x.XSetErrorHandler.restype = c_void_p
        x.XSetErrorHandler(ctypes.cast(_XERR_CB, c_void_p))
        x.XStringToKeysym.restype = c_ulong
        x.XStringToKeysym.argtypes = [c_char_p]
        x.XKeysymToKeycode.restype = c_uint
        x.XKeysymToKeycode.argtypes = [c_void_p, c_ulong]
        x.XGetKeyboardMapping.restype = POINTER(c_ulong)
        x.XGetKeyboardMapping.argtypes = [c_void_p, c_uint, c_int, POINTER(c_int)]
        x.XDisplayKeycodes.argtypes = [c_void_p, POINTER(c_int), POINTER(c_int)]
        x.XFree.argtypes = [c_void_p]
        self.XI.XIQueryVersion.argtypes = [c_void_p, POINTER(c_int), POINTER(c_int)]
        self.XI.XIChangeHierarchy.argtypes = [c_void_p, c_void_p, c_int]
        self.XI.XIChangeHierarchy.restype = c_int
        self.XI.XIQueryDevice.argtypes = [c_void_p, c_int, POINTER(c_int)]
        self.XI.XIQueryDevice.restype = POINTER(_XIDeviceInfo)
        self.XI.XIFreeDeviceInfo.argtypes = [POINTER(_XIDeviceInfo)]
        self.XI.XISetClientPointer.argtypes = [c_void_p, c_ulong, c_int]
        self.XI.XISetClientPointer.restype = c_int
        self.XI.XISetFocus.argtypes = [c_void_p, c_int, c_ulong, c_ulong]
        self.XI.XISetFocus.restype = c_int
        self.XT.XTestFakeKeyEvent.argtypes = [c_void_p, c_uint, c_int, c_ulong]
        self.XT.XTestFakeButtonEvent.argtypes = [c_void_p, c_uint, c_int, c_ulong]
        self.XT.XTestFakeMotionEvent.argtypes = [c_void_p, c_int, c_int, c_int, c_ulong]
        self.d = x.XOpenDisplay(None)
        if not self.d:
            raise RuntimeError("The X screen can't be reached.")
        self.master = "skywake-" + str(os.getpid())
        self.ptr = None
        self.kbd = None
        self._map = None

    def _devices(self):
        n = c_int()
        arr = self.XI.XIQueryDevice(self.d, 0, byref(n))
        out = []
        for i in range(n.value):
            d = arr[i]
            out.append((int(d.deviceid), int(d.use), d.name.decode("utf-8", "replace") if d.name else ""))
        self.XI.XIFreeDeviceInfo(arr)
        return out

    def _remove_master(self, ptr):
        info = _RemoveMaster(2, int(ptr), 2, 0, 0)  # XIRemoveMaster, XIFloat
        self.XI.XIChangeHierarchy(self.d, byref(info), 1)
        self.X11.XSync(self.d, 0)
        end = time.monotonic() + 0.8
        while time.monotonic() < end:
            if not any(i == int(ptr) for i, use, name in self._devices()):
                return True
            time.sleep(0.04)
        return False

    def _cleanup_leftovers(self):
        """Remove "skywake-<pid>" masters whose helper is gone."""
        devices = self._devices()
        names = {i: name for i, use, name in devices}
        done = set()
        for i, use, name in devices:
            m = re.match(r"^skywake-(\d+) (pointer|keyboard)$", name)
            if not m:
                continue
            pid = int(m.group(1))
            if pid == os.getpid() or _pid_alive(pid):
                continue
            ptr = next((j for j, nm in names.items() if nm == "skywake-%d pointer" % pid), None)
            if ptr is None or ptr in done:
                continue
            done.add(ptr)
            self._remove_master(ptr)

    def begin(self):
        """Make the second master pair and point this client's XTEST at it."""
        mj, mn = c_int(2), c_int(2)
        self.XI.XIQueryVersion(self.d, byref(mj), byref(mn))
        self._cleanup_leftovers()
        for i, use, name in self._devices():
            if name == self.master + " pointer":
                self._remove_master(i)
        info = _AddMaster(1, 0, self.master.encode(), 1, 1)
        self.XI.XIChangeHierarchy(self.d, byref(info), 1)
        self.X11.XSync(self.d, 0)
        ptrs, kbds = [], []
        end = time.monotonic() + 1.5
        while time.monotonic() < end:
            ds = self._devices()
            ptrs = [i for i, use, name in ds if name == self.master + " pointer" and use == 1]
            kbds = [i for i, use, name in ds if name == self.master + " keyboard" and use == 2]
            if ptrs and kbds:
                break
            time.sleep(0.04)
        if not ptrs or not kbds:
            raise RuntimeError("The second pointer and keyboard couldn't be made.")
        self.ptr, self.kbd = max(ptrs), max(kbds)
        self.XI.XISetClientPointer(self.d, 0, self.ptr)
        self.X11.XSync(self.d, 0)
        return self.ptr, self.kbd

    def open(self):
        return self.ptr is not None

    def end(self, only=None):
        """Remove the master pair. Called at the end of every own step, also on error.

        `only` is the pair this step made. If a later step already made a new
        pair on this same object, remove only the old one and leave the new one
        alone (an abandoned worker may finish after the next job began).
        """
        ptr = self.ptr
        if ptr is None:
            return
        if only is not None and ptr != only:
            try:
                self._remove_master(int(only))
            except Exception:
                pass
            return
        self.ptr, self.kbd = None, None
        try:
            self._remove_master(ptr)
        except Exception:
            pass

    def focus(self, window):
        self.XI.XISetFocus(self.d, self.kbd, int(window), 0)
        self.X11.XSync(self.d, 0)
        time.sleep(0.08)

    def click(self, x, y, button=1):
        self.XT.XTestFakeMotionEvent(self.d, -1, int(x), int(y), 0)
        self.X11.XSync(self.d, 0)
        time.sleep(0.06)
        self.XT.XTestFakeButtonEvent(self.d, button, 1, 0)
        self.XT.XTestFakeButtonEvent(self.d, button, 0, 0)
        self.X11.XSync(self.d, 0)
        time.sleep(0.08)

    def _mapping(self):
        """keysym -> (keycode, mods) from the layout's first four columns."""
        if self._map is not None:
            return self._map
        lo, hi = c_int(), c_int()
        self.X11.XDisplayKeycodes(self.d, byref(lo), byref(hi))
        per = c_int()
        np = hi.value - lo.value + 1
        arr = self.X11.XGetKeyboardMapping(self.d, lo.value, np, byref(per))
        cols = int(per.value)
        m = {}
        for k in range(np):
            row = [int(arr[k * cols + j]) for j in range(cols)]
            for col, sym in enumerate(row[:4]):
                if not sym:
                    continue
                mods = ((), ("shift",), ("altgr",), ("shift", "altgr"))[col]
                cur = m.get(sym)
                if cur is None or len(mods) < len(cur[1]):
                    m[sym] = (lo.value + k, mods)
        self.X11.XFree(arr)
        self._map = m
        return m

    def _key(self, keysym):
        got = self._mapping().get(int(keysym))
        return got[0] if got else 0

    def _modkey(self, name):
        return {"shift": self._key(0xFFE1), "ctrl": self._key(0xFFE3), "altgr": self._key(0xFE03) or self._key(0xFF7E)}.get(name, 0)

    def _chord(self, mods, kc):
        down = [self._modkey(n) for n in mods]
        down = [k for k in down if k]
        for k in down:
            self.XT.XTestFakeKeyEvent(self.d, int(k), 1, 0)
        self.XT.XTestFakeKeyEvent(self.d, int(kc), 1, 0)
        self.XT.XTestFakeKeyEvent(self.d, int(kc), 0, 0)
        for k in reversed(down):
            self.XT.XTestFakeKeyEvent(self.d, int(k), 0, 0)
        self.X11.XSync(self.d, 0)
        time.sleep(0.035)

    def _unicode(self, cp):
        """Ctrl+Shift+U, the hex digits, Space. GTK/Qt/Chromium toolkits read it."""
        ctrl, shift = self._key(0xFFE3), self._key(0xFFE1)
        u = self._key(ord("u"))
        if not (ctrl and shift and u):
            return False
        self.XT.XTestFakeKeyEvent(self.d, ctrl, 1, 0)
        self.XT.XTestFakeKeyEvent(self.d, shift, 1, 0)
        self.XT.XTestFakeKeyEvent(self.d, u, 1, 0)
        self.XT.XTestFakeKeyEvent(self.d, u, 0, 0)
        self.XT.XTestFakeKeyEvent(self.d, shift, 0, 0)
        self.XT.XTestFakeKeyEvent(self.d, ctrl, 0, 0)
        self.X11.XSync(self.d, 0)
        time.sleep(0.06)
        for h in "%x" % int(cp):
            got = self._mapping().get(ord(h))
            if not got:
                return False
            self._chord(got[1], got[0])
        space = self._key(0x20)
        if not space:
            return False
        self.XT.XTestFakeKeyEvent(self.d, space, 1, 0)
        self.XT.XTestFakeKeyEvent(self.d, space, 0, 0)
        self.X11.XSync(self.d, 0)
        time.sleep(0.05)
        return True

    def type(self, text):
        for ch in text:
            cp = ord(ch)
            if cp < 0x20:
                return False
            if cp <= 0x7E:
                got = self._mapping().get(cp)
                if got is not None:
                    self._chord(got[1], got[0])
                    continue
            if not self._unicode(cp):
                return False
        return True

    def select_all(self):
        ctrl = self._key(0xFFE3)
        a = self._key(ord("a"))
        if not (ctrl and a):
            return False
        self._chord(("ctrl",), a)
        time.sleep(0.06)
        return True

    def key(self, name):
        """One named key: enter, tab, escape, backspace, delete, space, arrows..."""
        table = {
            "enter": 0xFF0D, "tab": 0xFF09, "escape": 0xFF1B, "backspace": 0xFF08, "delete": 0xFFFF,
            "space": 0x20, "up": 0xFF52, "down": 0xFF54, "left": 0xFF51, "right": 0xFF53,
            "home": 0xFF50, "end": 0xFF57, "pageup": 0xFF55, "pagedown": 0xFF56,
        }
        ks = table.get(clean(name))
        if ks is None:
            if len(str(name)) == 1:
                cp = ord(name)
                if cp <= 0x7E:
                    got = self._mapping().get(cp)
                    if got is not None:
                        self._chord(got[1], got[0])
                        return True
                return self._unicode(cp)
            return False
        kc = self._key(ks)
        if not kc:
            return False
        self._chord((), kc)
        return True

    def combo(self, name):
        """A key with modifiers: enter, tab, shift+tab, mod+a, ctrl+l, alt+F4..."""
        parts = [p.strip().lower() for p in str(name or "").split("+") if p.strip()]
        if not parts:
            return False
        mods = []
        for p in parts[:-1]:
            m = {"mod": "ctrl", "ctrl": "ctrl", "control": "ctrl", "shift": "shift", "alt": "alt"}.get(p)
            if not m:
                return False
            mods.append(m)
        last = parts[-1]
        table = {
            "enter": 0xFF0D, "tab": 0xFF09, "escape": 0xFF1B, "backspace": 0xFF08, "delete": 0xFFFF,
            "space": 0x20, "up": 0xFF52, "down": 0xFF54, "left": 0xFF51, "right": 0xFF53,
            "home": 0xFF50, "end": 0xFF57, "pageup": 0xFF55, "pagedown": 0xFF56,
        }
        if last in table:
            kc = self._key(table[last])
            if not kc:
                return False
            self._chord(mods, kc)
            return True
        if len(last) == 1:
            cp = ord(last)
            if cp > 0x7E:
                if mods:
                    return False
                return self._unicode(cp)
            got = self._mapping().get(cp)
            if not got:
                return False
            for m in got[1]:
                if m not in mods:
                    mods.append(m)
            self._chord(mods, got[0])
            return True
        return False

    def scroll(self, x, y, amount):
        """Wheel down (positive amount) or up, with the second pointer over (x, y)."""
        if not amount:
            return False
        self.XT.XTestFakeMotionEvent(self.d, -1, int(x), int(y), 0)
        self.X11.XSync(self.d, 0)
        time.sleep(0.06)
        button = 5 if amount > 0 else 4
        for _ in range(min(abs(int(amount)), 80)):
            self.XT.XTestFakeButtonEvent(self.d, button, 1, 0)
            self.XT.XTestFakeButtonEvent(self.d, button, 0, 0)
            self.X11.XSync(self.d, 0)
            time.sleep(0.02)
        return True

    def close(self):
        try:
            self.end()
            self.X11.XCloseDisplay(self.d)
        except Exception:
            pass


_OWN = None


def own():
    global _OWN
    if _OWN is None:
        _OWN = _Own()
    return _OWN


def _x_window_id(token):
    return int(token.split(":")[-1]) if token.startswith("w:") and token.split(":")[-1].isdigit() else 0


def _title_of(wid):
    try:
        return next((w["title"] for w in list_windows() if _x_window_id(w["window"]) == int(wid)), "") or "that window"
    except Exception:
        return "that window"


def _above(stack, a, b):
    """Does window a stand above window b (more in front) in the stacking list?"""
    try:
        return int(a) in stack and int(b) in stack and stack.index(int(a)) > stack.index(int(b))
    except Exception:
        return False


def _front_detail(post, pre, target):
    """The title-bar marker moved to the target while focus and order stayed."""
    try:
        if post.get("active") == target and pre.get("user") not in (None, target) and _window_of(post.get("focus")) == pre.get("user"):
            return "The title bar still calls \u201c%s\u201d active, but the keyboard focus and the window order stayed as they were." % _title_of(target)
    except Exception:
        pass
    return ""


def _tree_signature(win, seconds=1.2):
    """What the whole window says about itself: role, name and text of every
    node, labels included. Used to see whether a click changed something."""
    out = []
    try:
        import gi
        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi
        app, wnode = _app_for_window(win)
        if wnode is None:
            return out
        end = time.monotonic() + seconds

        def walk(node, depth):
            if len(out) >= 200 or time.monotonic() > end:
                return
            try:
                role = node.get_role_name()
                name = node.get_name() or ""
                text = ""
                if role not in ("password text",):
                    # A password field is never read (Safety #4).
                    try:
                        text = Atspi.Text.get_text(node, 0, -1) or ""
                    except Exception:
                        pass
                out.append((role, name, str(text)[:160]))
            except Exception:
                return
            if depth < 12:
                try:
                    n = node.get_child_count()
                except Exception:
                    n = 0
                for i in range(min(n, 40)):
                    try:
                        walk(node.get_child_at_index(i), depth + 1)
                    except Exception:
                        continue

        walk(wnode, 0)
    except Exception:
        return out
    return out


def _control_signature(win, seconds=1.5):
    """The visible controls and where they stand: what a scroll must change."""
    try:
        wnode, pid, frame = _window_node(win)
        if wnode is None:
            return []
        controls, _, _slow = _walk_controls(wnode, pid, frame, 400, time.monotonic() + seconds, False)
        return [(c["role"], c["name"], c.get("value"), tuple(c["place"])) for c in controls]
    except Exception:
        return []


class _XImage(Structure):
    _fields_ = [
        ("width", c_int), ("height", c_int), ("xoffset", c_int), ("format", c_int),
        ("data", c_void_p), ("byte_order", c_int), ("bitmap_unit", c_int), ("bitmap_bit_order", c_int),
        ("bitmap_pad", c_int), ("depth", c_int), ("bytes_per_line", c_int), ("bits_per_pixel", c_int),
        ("red_mask", c_ulong), ("green_mask", c_ulong), ("blue_mask", c_ulong), ("obdata", c_void_p),
    ]


_CAP = None


def _xcap():
    global _CAP
    if _CAP is not None:
        return _CAP
    x = ctypes.CDLL("libX11.so.6")
    x.XOpenDisplay.restype = c_void_p
    x.XOpenDisplay.argtypes = [c_char_p]
    x.XCloseDisplay.argtypes = [c_void_p]
    x.XSync.argtypes = [c_void_p, c_int]
    x.XGetImage.restype = POINTER(_XImage)
    x.XGetImage.argtypes = [c_void_p, c_ulong, c_int, c_int, c_uint, c_uint, c_ulong, c_int]
    x.XDestroyImage.argtypes = [POINTER(_XImage)]
    x.XFreePixmap.argtypes = [c_void_p, c_ulong]
    x.XSetErrorHandler.argtypes = [c_void_p]
    x.XSetErrorHandler.restype = c_void_p
    x.XSetErrorHandler(ctypes.cast(_XERR_CB, c_void_p))
    cap = {"x": x, "xc": None}
    try:
        xc = ctypes.CDLL("libXcomposite.so.1")
        xc.XCompositeRedirectWindow.argtypes = [c_void_p, c_ulong, c_int]
        xc.XCompositeRedirectWindow.restype = None
        xc.XCompositeUnredirectWindow.argtypes = [c_void_p, c_ulong, c_int]
        xc.XCompositeUnredirectWindow.restype = None
        xc.XCompositeNameWindowPixmap.argtypes = [c_void_p, c_ulong]
        xc.XCompositeNameWindowPixmap.restype = c_ulong
        cap["xc"] = xc
    except Exception:
        cap["xc"] = None
    _CAP = cap
    return cap


def _png_bytes(width, height, rgb):
    """A PNG from raw RGB rows, with zlib and struct only (no PIL)."""
    import binascii
    import struct
    import zlib

    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", binascii.crc32(tag + data) & 0xFFFFFFFF)

    raw = b"".join(b"\x00" + rgb[y * width * 3:(y + 1) * width * 3] for y in range(height))
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b"")


def _grab_pixmap(x, dpy, drawable, width, height, x0=0, y0=0):
    """XGetImage (ZPixmap) of a drawable, or a region of it, as RGB bytes.

    Byte-slice conversion: the old per-pixel Python loop took seconds on a
    full screenshot and would miss a 600 ms flight.
    """
    img = x.XGetImage(dpy, int(drawable), int(x0), int(y0), int(width), int(height), 0xFFFFFFFF, 2)
    if not img:
        return None
    try:
        im = img.contents
        bpl = int(im.bytes_per_line)
        step = int(im.bits_per_pixel) // 8
        raw = ctypes.string_at(im.data, bpl * height)
        out = bytearray()
        if step == 4:
            for y in range(height):
                row = raw[y * bpl:y * bpl + width * 4]
                line = bytearray(width * 3)
                line[0::3] = row[2::4]
                line[1::3] = row[1::4]
                line[2::3] = row[0::4]
                out += line
        elif step == 3:
            for y in range(height):
                row = raw[y * bpl:y * bpl + width * 3]
                line = bytearray(width * 3)
                line[0::3] = row[2::3]
                line[1::3] = row[1::3]
                line[2::3] = row[0::3]
                out += line
        else:
            return None
        return bytes(out)
    finally:
        x.XDestroyImage(img)


def _capture_png(path, win):
    """A PNG of one window alone, even while another window covers it.

    XComposite redirects the window for a moment and names its offscreen
    pixmap; XGetImage reads that. Without Composite, XGetImage reads the window
    directly (which can be undefined where another window covers it).
    """
    try:
        from Xlib import display as xdisplay
        wid = _x_window_id(win["window"])
        d = xdisplay.Display()
        w = d.create_resource_object("window", wid)
        g = w.get_geometry()
        width, height = int(g.width), int(g.height)
        if width <= 0 or height <= 0:
            d.close()
            return None
        cap = _xcap()
        x = cap["x"]
        xc = cap.get("xc")
        dpy = x.XOpenDisplay(None)
        if not dpy:
            d.close()
            return None
        rgb = None
        try:
            if xc is not None:
                try:
                    xc.XCompositeRedirectWindow(dpy, wid, 0)  # Automatic
                    x.XSync(dpy, 0)
                    time.sleep(0.05)
                    pix = xc.XCompositeNameWindowPixmap(dpy, wid)
                    if pix:
                        rgb = _grab_pixmap(x, dpy, pix, width, height)
                        x.XFreePixmap(dpy, pix)
                    xc.XCompositeUnredirectWindow(dpy, wid, 0)
                    x.XSync(dpy, 0)
                except Exception:
                    rgb = None
            if rgb is None:
                rgb = _grab_pixmap(x, dpy, wid, width, height)
        finally:
            x.XCloseDisplay(dpy)
            d.close()
        if rgb is None:
            return None
        with open(path, "wb") as f:
            f.write(_png_bytes(width, height, rgb))
        return {"path": path, "width": width, "height": height}
    except Exception:
        return None


def step_own(job, win, old, obj):
    """One step by the second XInput2 master pair. See the file's top comment."""
    base = {"way": "own", "flew": False, "at": None, "ms": 0}
    if status()["display"] != "x11":
        return _answer(job, {"ok": False, "reason": "no_way", "detail": "Keys for that window only need X11.", "frontStayed": True}, base)
    if _abandoned(job):
        return _answer(job, {"ok": False, "reason": "failed", "did": False, "detail": _took_too_long_say(win)}, base)
    o = own()
    wid = _x_window_id(win["window"])
    do = job.get("do")
    frame = _frame_of(win)
    place = (old or {}).get("place")
    if place:
        sx = int(frame[0] + place[0] + place[2] / 2)
        sy = int(frame[1] + place[1] + place[3] / 2)
    else:
        wp = win.get("place") or [0, 0, 0, 0]
        sx = int(wp[0] + wp[2] / 2)
        sy = int(wp[1] + wp[3] / 2)
    pre = _snapshot()
    pre["user"] = _window_of(pre["focus"])
    pre["in_target"] = pre["user"] == wid
    state = {"result": None, "clicked": False}
    guard = job.get("_guard")

    def gave_up():
        state["result"] = {"ok": False, "reason": "failed", "did": False, "detail": _took_too_long_say(win)}
        return _own_finish(job, win, pre, state, o)

    def focus_timeout(stage, owner):
        # Diagnose the handoff before cleanup restores the keyboard. No window titles.
        if owner == wid:
            where = "the target window had the keyboard"
        elif not owner:
            where = "the keyboard focus was unknown"
        elif owner == (guard.user if guard else pre["user"]):
            where = "the user's window had the keyboard"
        else:
            where = "another window had the keyboard"
        state["result"] = {"ok": False, "reason": "no_way", "did": False, "value": _shown_of(obj, before),
                           "detail": "Focus wasn't confirmed after %d ms while %s. At that point %s." % (see, stage, where)}
        return _own_finish(job, win, pre, state, o)

    try:
        if do == "type":
            import gi
            gi.require_version("Atspi", "2.0")
            from gi.repository import Atspi
            text = str(job.get("text") or "")
            clear = bool(job.get("clear"))
            before = _type_before(obj)
            if before is None:
                return _answer(job, {"ok": False, "reason": "failed", "did": False, "left": False, "value": None, "detail": "The field's text can't be read, so nothing was typed."}, base)
            too_long = _too_long(job, text, "own")
            if too_long:
                # Nothing is selected, deleted or typed: the master isn't even made.
                return _answer(job, {"ok": False, "reason": "failed", "did": False, "left": False if job.get("enter") else None, "value": _shown_of(obj, before), "detail": too_long}, base)
            see = _see_ms(job)
            # The field itself must say it has the focus (AT-SPI FOCUSED is the
            # focus inside the program). When it already does, nothing is asked.
            # Measured on GTK 3: grab_focus on a background window makes GTK ask
            # the window manager for the front and moves the CORE focus. So it is
            # only a fallback, and the user's core focus is put straight back.
            cur = _resolve(old["id"])
            focused = cur is not None and _state(cur, "FOCUSED")
            if not focused:
                if _abandoned(job):
                    return gave_up()
                try:
                    Atspi.Component.grab_focus(obj)
                except Exception:
                    pass
                end = time.monotonic() + see / 1000.0
                while time.monotonic() < end:
                    if _abandoned(job):
                        return gave_up()
                    cur = _resolve(old["id"])
                    if cur is not None and _state(cur, "FOCUSED"):
                        focused = True
                        break
                    time.sleep(0.06)
                if focused and not (guard.came if guard else False) and _core_focus_id() != pre["focus"]:
                    # Give the user's window the keyboard back at once: ask the window
                    # manager (EWMH) and set the input focus together, so no letter the
                    # user types meanwhile lands in the step's box. X11 confirms this
                    # handoff. GTK can drop FOCUSED until the second master arrives.
                    # We verify the field again below before sending any keys.
                    user_pre = guard.user if guard else pre.get("user")
                    ask_user = user_pre
                    want = pre["focus"] if (pre.get("focus") not in (0, 1) and ask_user == pre.get("user")) else ask_user
                    if ask_user:
                        _ask_active(ask_user)
                    if want:
                        _set_input_focus(want)
                    back_end = time.monotonic() + see / 1000.0
                    last_ask = time.monotonic()
                    while True:
                        if _abandoned(job):
                            return gave_up()
                        if guard and guard.came:
                            state["result"] = {"ok": False, "reason": "user_active", "did": False,
                                               "detail": "The user came into that window. Nothing more was typed.",
                                               "value": _shown_of(obj, before)}
                            return _own_finish(job, win, pre, state, o)
                        owner = _window_of(_core_focus_id())
                        if owner is not None and owner != wid:
                            break
                        if time.monotonic() >= back_end:
                            return focus_timeout("returning the keyboard to the user", owner)
                        # Ask again only while the keyboard is in the step's window or
                        # nowhere. If the user went on to a third window, the keyboard is
                        # theirs: touch nothing (the rule _own_finish follows too).
                        if (owner is None or owner == wid) and time.monotonic() - last_ask >= 0.15:
                            ask_user = guard.user if guard else user_pre
                            want = pre["focus"] if (pre.get("focus") not in (0, 1) and ask_user == pre.get("user")) else ask_user
                            if ask_user:
                                _ask_active(ask_user)
                            if want:
                                _set_input_focus(want)
                            last_ask = time.monotonic()
                        time.sleep(max(0, min(0.06, back_end - time.monotonic())))
            if not focused:
                return focus_timeout("asking the field for focus", _window_of(_core_focus_id()))
            # Now, and only now, make the master and give it this window.
            if _abandoned(job):
                return gave_up()
            o.begin()
            state["_master"] = o.ptr
            if _abandoned(job):
                return gave_up()
            o.focus(wid)
            end_focus = time.monotonic() + see / 1000.0
            while True:
                if _abandoned(job):
                    return gave_up()
                cur = _resolve(old["id"])
                if cur is not None and _state(cur, "FOCUSED"):
                    break
                left = end_focus - time.monotonic()
                if left <= 0:
                    return focus_timeout("focusing the field with the second pointer", _window_of(_core_focus_id()))
                time.sleep(min(0.06, left))
            ok = True
            if clear:
                # Select all, delete, and see that the field is empty before the
                # first letter (docs/skywake.md, clear: true).
                if guard.came if guard else False:
                    state["result"] = {"ok": False, "reason": "user_active", "did": False, "detail": "The user came into that window. Nothing more was typed.", "value": _shown_of(obj, before)}
                    return _own_finish(job, win, pre, state, o)
                if _abandoned(job):
                    return gave_up()
                _may_have_sent(job)
                o.select_all()
                _may_have_sent(job)
                o.key("backspace")
                seen = None
                end = time.monotonic() + see / 1000.0
                while True:
                    if _abandoned(job):
                        return gave_up()
                    cur = _resolve(old["id"])
                    seen = _raw_text_of(cur) if cur is not None else None
                    empty = _field_empty(cur, seen)
                    if empty or time.monotonic() >= end:
                        break
                    time.sleep(0.08)
                if not empty:
                    state["result"] = {"ok": ok, "did": False, "value": _shown_of(cur, seen), "left": None, "detail": "The field didn't become empty; nothing was typed."}
                    return _own_finish(job, win, pre, state, o)
                if not text:
                    state["result"] = {"ok": ok, "did": True, "value": _shown_of(cur, seen), "left": None, "detail": ""}
                    return _own_finish(job, win, pre, state, o)
            # One letter at a time, so that stop, the deadline and the user are
            # asked before every letter: no letter comes after the answer. The
            # focus of the field is asked every 40th letter; that question is slow.
            for i in range(len(text)):
                if _stop(job):
                    state["result"] = {"ok": False, "reason": "stopped", "did": False, "detail": "It was stopped.", "value": _shown_of(obj, before)}
                    return _own_finish(job, win, pre, state, o)
                if _abandoned(job):
                    return gave_up()
                if guard.came if guard else False:
                    state["result"] = {"ok": False, "reason": "user_active", "did": False, "detail": "The user came into that window. Nothing more was typed.", "value": _shown_of(obj, before)}
                    return _own_finish(job, win, pre, state, o)
                if i % 40 == 0:
                    cur = _resolve(old["id"])
                    if cur is None or not _state(cur, "FOCUSED"):
                        ok = False
                        break
                _may_have_sent(job)
                if not o.type(text[i]):
                    ok = False
                    break
                job["_letters"] = i + 1
            end = time.monotonic() + see / 1000.0
            seen = None
            while time.monotonic() < end:
                if _abandoned(job):
                    return gave_up()
                cur = _resolve(old["id"])
                seen = _raw_text_of(cur) if cur is not None else None
                if clear:
                    good = _exact_text(seen, text)
                else:
                    good = seen is not None and text in seen and (seen != before or not text)
                if good:
                    break
                time.sleep(0.08)
            did = _exact_text(seen, text) if clear else (seen is not None and text in seen and (seen != before or not text))
            left = None
            entered = None
            if job.get("enter") and did and not _stop(job):
                if _abandoned(job):
                    return gave_up()
                if guard.came if guard else False:
                    state["result"] = {"ok": False, "reason": "user_active", "did": False, "detail": "The user came into that window. No Enter was sent.", "value": _shown_of(cur, seen)}
                    return _own_finish(job, win, pre, state, o)
                cur = _resolve(old["id"])
                if cur is None or not _state(cur, "FOCUSED"):
                    # The text is in the field, but it doesn't say it has the
                    # focus: no Enter. entered:false makes the core press Send.
                    state["result"] = {"ok": ok, "did": did, "value": _shown_of(cur, seen), "left": False, "entered": False, "detail": "The field didn't say it had the focus; no Enter was sent."}
                    return _own_finish(job, win, pre, state, o)
                entered = True
                _may_have_sent(job)
                o.key("enter")
                lend = time.monotonic() + 1.5
                left, now_text = False, None
                while time.monotonic() < lend:
                    if _abandoned(job):
                        break
                    cur = _resolve(old["id"])
                    now_text = _raw_text_of(cur) if cur is not None else None
                    if now_text is not None and text not in now_text:
                        left = True
                        break
                    time.sleep(0.08)
                seen = now_text
            res = {"ok": ok, "did": did, "value": _shown_of(cur, seen), "left": left, "detail": "" if did else "The text didn't read back from the field."}
            if job.get("enter"):
                res["entered"] = bool(entered)
            state["result"] = res
            return _own_finish(job, win, pre, state, o)
        if do == "click":
            state["clicked"] = True
            before_c = _tree_signature(win)
            if _abandoned(job):
                return gave_up()
            o.begin()
            state["_master"] = o.ptr
            if _abandoned(job):
                return gave_up()
            _may_have_sent(job)
            o.click(sx, sy)
            time.sleep(0.25)
            now_user = guard.user if guard else pre.get("user")
            if now_user and now_user != wid and _above(_snapshot()["stack"], wid, now_user) and not _above(pre["stack"], wid, now_user):
                state["raised"] = True
            cur = _resolve(old["id"])
            if cur is None:
                state["result"] = {"ok": False, "reason": "changed", "detail": "The control isn't there any more."}
                return _own_finish(job, win, pre, state, o)
            if old["role"] in ("check", "radio"):
                changed = _tick_of(cur) != old.get("value")
                state["result"] = {"ok": True, "did": changed, "value": _tick_of(cur), "detail": "pressed with the second pointer" if changed else "The box didn't change."}
                return _own_finish(job, win, pre, state, o)
            after_c = _tree_signature(win)
            changed = before_c != after_c
            state["result"] = {"ok": True, "did": changed, "detail": "clicked with the second pointer" if changed else "The click went in; nothing visibly changed."}
            return _own_finish(job, win, pre, state, o)
        if do == "press":
            import gi
            gi.require_version("Atspi", "2.0")
            from gi.repository import Atspi
            key = clean(job.get("key"))
            before = _raw_text_of(obj) if obj is not None else None
            focused = True
            see = _see_ms(job)
            if obj is not None:
                cur = _resolve(old["id"])
                focused = cur is not None and _state(cur, "FOCUSED")
                if not focused:
                    if _abandoned(job):
                        return gave_up()
                    try:
                        Atspi.Component.grab_focus(obj)
                    except Exception:
                        pass
                    end = time.monotonic() + see / 1000.0
                    while time.monotonic() < end:
                        if _abandoned(job):
                            return gave_up()
                        cur = _resolve(old["id"])
                        if cur is not None and _state(cur, "FOCUSED"):
                            focused = True
                            break
                        time.sleep(0.06)
                    if focused and not (guard.came if guard else False) and _core_focus_id() != pre["focus"]:
                        _set_input_focus(pre["focus"] if pre.get("focus") not in (0, 1) else pre["user"])
                        time.sleep(0.12)
                        cur = _resolve(old["id"])
                        back = _window_of(_core_focus_id()) == pre.get("user")
                        focused = bool(cur is not None and _state(cur, "FOCUSED") and back)
                if old["role"] == "field" and not focused:
                    state["result"] = {"ok": False, "reason": "no_way", "did": False, "detail": "the box didn't take the focus", "value": _shown_of(obj, before)}
                    return _own_finish(job, win, pre, state, o)
            if _abandoned(job):
                return gave_up()
            o.begin()
            state["_master"] = o.ptr
            if _abandoned(job):
                return gave_up()
            o.focus(wid)
            if _stop(job):
                state["result"] = {"ok": False, "reason": "stopped", "did": False, "detail": "It was stopped."}
                return _own_finish(job, win, pre, state, o)
            if guard.came if guard else False:
                state["result"] = {"ok": False, "reason": "user_active", "did": False, "detail": "The user came into that window. No key was sent."}
                return _own_finish(job, win, pre, state, o)
            if _abandoned(job):
                return gave_up()
            _may_have_sent(job)
            sent = o.combo(key)
            time.sleep(0.12)
            cur = _resolve(old["id"]) if obj is not None else None
            after = _raw_text_of(cur) if cur is not None else before
            text_key = key in ("enter", "backspace", "delete", "space", "mod+a", "mod+l") or (len(key) == 1 and key not in ("tab",))
            changed = before is not None and after is not None and after != before
            if text_key:
                did = bool(sent and changed)
            else:
                did = bool(sent)
            state["result"] = {"ok": bool(sent), "did": did, "value": _shown_of(cur, after) if cur is not None else after, "detail": "" if (text_key and changed) else "sent, not seen"}
            return _own_finish(job, win, pre, state, o)
        if do == "scroll":
            amount = int(job.get("amount") or 0)
            before_sig = _control_signature(win)
            if _abandoned(job):
                return gave_up()
            o.begin()
            state["_master"] = o.ptr
            if _abandoned(job):
                return gave_up()
            _may_have_sent(job)
            sent = o.scroll(sx, sy, amount)
            changed = False
            if sent:
                end = time.monotonic() + _see_ms(job) / 1000.0
                while True:
                    if _abandoned(job):
                        return gave_up()
                    time.sleep(0.12)
                    changed = _control_signature(win) != before_sig
                    if changed or time.monotonic() >= end:
                        break
            state["result"] = {"ok": bool(sent), "did": bool(sent and changed), "detail": ("scrolled with the second pointer" if changed else "The wheel went in; nothing moved.") if sent else "Nothing to scroll."}
            return _own_finish(job, win, pre, state, o)
        state["result"] = {"ok": False, "reason": "no_way", "detail": "This step needs the front way on Linux."}
        return _own_finish(job, win, pre, state, o)
    except Exception as e:
        state["result"] = {"ok": False, "reason": "failed", "did": False, "detail": "The second keyboard stumbled: %s" % str(e)[:100]}
        return _own_finish(job, win, pre, state, o)


def _own_finish(job, win, pre, state, o):
    """Remove the master, put the user's focus back if it was lost, measure frontStayed."""
    target = _x_window_id(win["window"])
    guard = job.get("_guard")
    user = guard.user if guard else pre.get("user")
    came = guard.came if guard else False
    only = state.get("_master")
    if only is not None:
        # Only the pair this step made: an abandoned earlier worker that never
        # began must not remove a later step's pair.
        try:
            o.end(only)
        except Exception:
            pass
    post = _snapshot()
    post_user = _window_of(post["focus"])
    extra = []
    gave_back = False
    # The core focus stays the user's unless the user themselves moved into the
    # target (our master never changes the core focus a normal connection sees).
    # If it is lost (PointerRoot/None) or still on the target after the master
    # is gone, put it back: _NET_ACTIVE_WINDOW first, XSetInputFocus second.
    if user and not came and post_user != user:
        if post_user is None or post_user == target:
            gave_back = True
            _ask_active(user)
            end = time.monotonic() + 0.35
            while time.monotonic() < end and _window_of(_core_focus_id()) != user:
                time.sleep(0.04)
            post = _snapshot()
            post_user = _window_of(post["focus"])
            if post_user != user:
                _set_input_focus(pre["focus"] if pre.get("focus") not in (0, 1) else user)
                time.sleep(0.12)
                post = _snapshot()
                post_user = _window_of(post["focus"])
            extra.append("The keyboard focus was put back into the user's window.")
        # else: the user went to another window; touch nothing.
    stack_same = post["stack"] == pre["stack"]
    # "Raised" means the step's window now stands above the user's window and
    # didn't before - not just that the stacking order changed in any way.
    raised = bool(state.get("raised")) or (user and user != target and _above(post["stack"], target, user) and not _above(pre["stack"], target, user))
    if raised and user and user != target and not came:
        # A click with the second pointer raised the target: put it below the
        # user's window again (XConfigureWindow, sibling user's frame, Below).
        if _lower_below(target, user):
            extra.append("The window was raised during the step; it was put back below the user's window.")
            time.sleep(0.1)
            post = _snapshot()
            stack_same = post["stack"] == pre["stack"]
    if raised and stack_same and not any("was raised during the step" in e for e in extra):
        extra.append("The window was raised during the step; the user's window is in front again.")
    # frontStayed: true if the user came. Otherwise false only if the step's
    # window was raised or is still in front.
    if came:
        front_stayed = True
        extra.append("The user came into that window during the step.")
    else:
        still_front = post_user == target or _in_front() == target
        front_stayed = bool(not raised and not still_front and not gave_back)
    if front_stayed and not came:
        marker = _front_detail(post, pre, target)
        if marker:
            extra.append(marker)
    result = dict(state.get("result") or {"ok": False, "reason": "failed", "detail": "The step gave no answer."})
    if extra:
        result["detail"] = (str(result.get("detail") or "") + " " + " ".join(extra)).strip()
    result["frontStayed"] = front_stayed
    if job.get("enter") and "entered" not in result:
        result["entered"] = False
    return _answer(job, result, {"way": "own", "flew": False, "at": None, "ms": 0})


# ── the pointer: a shaped, click-through window directly above its own window ──

class _XSetWindowAttributes(Structure):
    _fields_ = [("background_pixmap", c_ulong), ("background_pixel", c_ulong), ("border_pixmap", c_ulong), ("border_pixel", c_ulong),
                ("bit_gravity", c_int), ("win_gravity", c_int), ("backing_store", c_int), ("backing_planes", c_ulong),
                ("backing_pixel", c_ulong), ("save_under", c_int), ("event_mask", c_long), ("do_not_propagate_mask", c_long),
                ("override_redirect", c_int), ("colormap", c_ulong), ("cursor", c_ulong)]


class _XWindowChanges(Structure):
    _fields_ = [("x", c_int), ("y", c_int), ("width", c_int), ("height", c_int), ("border_width", c_int), ("sibling", c_ulong), ("stack_mode", c_int)]


class _XPoint(Structure):
    # XPoint is two C shorts (16 bit each); with ints the mask polygon was garbage.
    _fields_ = [("x", c_short), ("y", c_short)]


def _hex_rgb(c):
    c = str(c or "#000000").lstrip("#")
    if len(c) == 3:
        c = "".join(ch * 2 for ch in c)
    try:
        return int(c[0:2], 16) / 255.0, int(c[2:4], 16) / 255.0, int(c[4:6], 16) / 255.0
    except Exception:
        return 0.0, 0.0, 0.0


def _fly_ms(p, frm, to):
    try:
        return min(float(p.get("msMax", 680)), float(p.get("msMin", 420)) + math.hypot(to[0] - frm[0], to[1] - frm[1]) * float(p.get("msPerPx", 0.35)))
    except Exception:
        return 500.0


def _point_at(p, frm, to, t):
    rows = p.get("path") or [[0, 0, 0], [1, 0, 0]]
    at = max(0.0, min(1.0, t)) * (len(rows) - 1)
    a = rows[int(at)]
    b = rows[min(len(rows) - 1, int(at) + 1)]
    f = at - int(at)
    along, side, tilt = (a[i] + (b[i] - a[i]) * f for i in range(3))
    dx, dy = to[0] - frm[0], to[1] - frm[1]
    turn = 1 if dx >= 0 else -1
    return {"x": frm[0] + dx * along + dy * side * turn, "y": frm[1] + dy * along - dx * side * turn, "tilt": tilt * turn}


class _Overlay:
    """The flying pointer of one helper.

    One override-redirect X11 window per target window, shaped to the pixels
    that are drawn, stacked directly above the target's frame. The user's window
    therefore covers it too. Its input shape is empty: clicks pass straight
    through and it never takes the focus. It stays after landing until the next
    job moves it or the helper's input closes.
    """

    def __init__(self):
        self.lock = threading.Lock()
        self.state = None
        self.alive = False
        self.thread = None
        self.libs = None
        self.target = None
        self.ow = None
        self.pm = None
        self.gc = None
        self.cr = None
        self.surf = None
        self.xd = None
        self.stack_at = 0.0

    def _load(self):
        if self.libs is not None:
            return self.libs
        X = ctypes.CDLL("libX11.so.6")
        X.XOpenDisplay.restype = c_void_p
        X.XOpenDisplay.argtypes = [c_char_p]
        X.XDefaultRootWindow.restype = c_ulong
        X.XDefaultRootWindow.argtypes = [c_void_p]
        X.XDefaultVisual.restype = c_void_p
        X.XDefaultVisual.argtypes = [c_void_p, c_int]
        X.XDefaultDepth.restype = c_int
        X.XDefaultDepth.argtypes = [c_void_p, c_int]
        X.XCreateWindow.restype = c_ulong
        X.XCreateWindow.argtypes = [c_void_p, c_ulong, c_int, c_int, c_uint, c_uint, c_uint, c_int, c_uint, c_void_p, c_ulong, c_void_p]
        X.XMapWindow.argtypes = [c_void_p, c_ulong]
        X.XSync.argtypes = [c_void_p, c_int]
        X.XFlush.argtypes = [c_void_p]
        X.XConfigureWindow.argtypes = [c_void_p, c_ulong, c_uint, c_void_p]
        X.XCreatePixmap.restype = c_ulong
        X.XCreatePixmap.argtypes = [c_void_p, c_ulong, c_uint, c_uint, c_uint]
        X.XCreateGC.restype = c_void_p
        X.XCreateGC.argtypes = [c_void_p, c_ulong, c_ulong, c_void_p]
        X.XSetForeground.argtypes = [c_void_p, c_void_p, c_ulong]
        X.XFillPolygon.argtypes = [c_void_p, c_ulong, c_void_p, c_void_p, c_int, c_int, c_int]
        X.XFillRectangle.argtypes = [c_void_p, c_ulong, c_void_p, c_int, c_int, c_uint, c_uint]
        X.XFillArc.argtypes = [c_void_p, c_ulong, c_void_p, c_int, c_int, c_uint, c_uint, c_int, c_int]
        X.XFreeGC.argtypes = [c_void_p, c_void_p]
        X.XFreePixmap.argtypes = [c_void_p, c_ulong]
        X.XDestroyWindow.argtypes = [c_void_p, c_ulong]
        X.XSetErrorHandler.argtypes = [c_void_p]
        X.XSetErrorHandler.restype = c_void_p
        X.XSetErrorHandler(ctypes.cast(_XERR_CB, c_void_p))
        XS = ctypes.CDLL("libXext.so.6")
        XS.XShapeCombineMask.argtypes = [c_void_p, c_ulong, c_int, c_int, c_int, c_ulong, c_int]
        XS.XShapeCombineRectangles.argtypes = [c_void_p, c_ulong, c_int, c_int, c_int, c_void_p, c_int, c_int, c_int]
        C = ctypes.CDLL("libcairo.so.2")
        C.cairo_xlib_surface_create.restype = c_void_p
        C.cairo_xlib_surface_create.argtypes = [c_void_p, c_ulong, c_void_p, c_int, c_int]
        C.cairo_create.restype = c_void_p
        C.cairo_create.argtypes = [c_void_p]
        C.cairo_set_source_rgba.argtypes = [c_void_p, c_double, c_double, c_double, c_double]
        C.cairo_move_to.argtypes = [c_void_p, c_double, c_double]
        C.cairo_line_to.argtypes = [c_void_p, c_double, c_double]
        C.cairo_close_path.argtypes = [c_void_p]
        C.cairo_fill_preserve.argtypes = [c_void_p]
        C.cairo_fill.argtypes = [c_void_p]
        C.cairo_stroke.argtypes = [c_void_p]
        C.cairo_set_line_width.argtypes = [c_void_p, c_double]
        C.cairo_arc.argtypes = [c_void_p, c_double, c_double, c_double, c_double, c_double]
        C.cairo_new_path.argtypes = [c_void_p]
        C.cairo_rectangle.argtypes = [c_void_p, c_double, c_double, c_double, c_double]
        C.cairo_select_font_face.argtypes = [c_void_p, c_char_p, c_int, c_int]
        C.cairo_set_font_size.argtypes = [c_void_p, c_double]
        C.cairo_show_text.argtypes = [c_void_p, c_char_p]
        C.cairo_surface_flush.argtypes = [c_void_p]
        C.cairo_surface_destroy.argtypes = [c_void_p]
        C.cairo_destroy.argtypes = [c_void_p]
        self.libs = {"X": X, "XS": XS, "C": C, "dpy": None, "root": 0, "vis": None, "depth": 0}
        return self.libs

    def _open(self):
        lib = self._load()
        if not lib["dpy"]:
            lib["dpy"] = lib["X"].XOpenDisplay(None)
            if not lib["dpy"]:
                return False
            lib["root"] = lib["X"].XDefaultRootWindow(lib["dpy"])
            lib["vis"] = lib["X"].XDefaultVisual(lib["dpy"], 0)
            lib["depth"] = lib["X"].XDefaultDepth(lib["dpy"], 0)
        return True

    def show(self, win, pointer, frm, to):
        try:
            if not self._open():
                return False
        except Exception:
            return False
        with self.lock:
            self.state = {"win": win, "pointer": pointer, "from": [float(frm[0]), float(frm[1])], "to": [float(to[0]), float(to[1])], "t0": time.monotonic(), "press_t0": None}
            self.alive = True
        if self.thread is None or not self.thread.is_alive():
            self.thread = threading.Thread(target=self._run, daemon=True)
            self.thread.start()
        return True

    def press(self):
        with self.lock:
            if self.state is not None:
                self.state["press_t0"] = time.monotonic()

    def hide(self):
        with self.lock:
            self.alive = False
            self.state = None
        t = self.thread
        if t is not None and t.is_alive() and t is not threading.current_thread():
            t.join(timeout=1.5)

    def _run(self):
        while True:
            with self.lock:
                if not self.alive:
                    break
                st = dict(self.state) if self.state else None
            if st is not None:
                try:
                    self._frame(st)
                except Exception:
                    pass
            time.sleep(0.022)
        self._destroy()
        if self.xd is not None:
            try:
                self.xd.close()
            except Exception:
                pass
            self.xd = None

    def _destroy(self):
        lib = self.libs
        if not lib or not lib.get("dpy"):
            self.target = None
            return
        X = lib["X"]
        try:
            if self.cr:
                lib["C"].cairo_destroy(self.cr)
            if self.surf:
                lib["C"].cairo_surface_destroy(self.surf)
            if self.gc:
                X.XFreeGC(lib["dpy"], self.gc)
            if self.pm:
                X.XFreePixmap(lib["dpy"], self.pm)
            if self.ow:
                X.XDestroyWindow(lib["dpy"], self.ow)
            X.XSync(lib["dpy"], 0)
        except Exception:
            pass
        self.cr = self.surf = self.gc = None
        self.pm = 0
        self.ow = None
        self.target = None

    def _make(self, win):
        from Xlib import Xatom, display as xdisplay
        lib = self.libs
        X = lib["X"]
        wid = _x_window_id(win["window"])
        if self.xd is None:
            self.xd = xdisplay.Display()
        ld = self.xd
        cw = ld.create_resource_object("window", wid)
        g = cw.get_geometry()
        tr = ld.screen().root.translate_coords(cw, 0, 0)
        x0, y0, w, h = int(tr.x), int(tr.y), int(g.width), int(g.height)
        # SkyWake's window coordinates start at the frame content origin:
        # _x11_place adds _GTK_FRAME_EXTENTS / _NET_FRAME_EXTENTS (left, top) to
        # the raw client position and control places are relative to that.
        # Under a window manager with a title bar the client window lies below
        # it, so drawing at the raw client origin put the arrow one title bar
        # too high. Keep the overlay on the raw client rectangle and shift the
        # drawing by the same (left, top), so the arrow lands on its control.
        ex = None
        for atom_name in ("_GTK_FRAME_EXTENTS", "_NET_FRAME_EXTENTS"):
            try:
                prop = cw.get_full_property(ld.intern_atom(atom_name), Xatom.CARDINAL)
            except Exception:
                prop = None
            if prop is not None and len(prop.value):
                ex = [int(v) for v in prop.value]
                break
        left, right, top, bottom = (ex + [0, 0, 0, 0])[:4] if ex else (0, 0, 0, 0)
        fw = cw
        for _ in range(20):
            q = fw.query_tree()
            if int(q.parent.id) == int(q.root.id):
                break
            fw = ld.create_resource_object("window", int(q.parent.id))
        frame = int(fw.id)
        key = (wid, x0, y0, w, h, frame, left, top, right, bottom)
        if key == self.target:
            return
        self._destroy()
        if w <= 0 or h <= 0:
            return
        dpy = lib["dpy"]
        attrs = _XSetWindowAttributes()
        attrs.override_redirect = 1
        attrs.background_pixel = 0
        # CWOverrideRedirect(1<<9) | CWBackPixel(1<<1)
        self.ow = X.XCreateWindow(dpy, lib["root"], x0, y0, w, h, 0, lib["depth"], 1, lib["vis"], (1 << 9) | (1 << 1), byref(attrs))
        self.pm = X.XCreatePixmap(dpy, lib["root"], w, h, 1)
        self.gc = X.XCreateGC(dpy, self.pm, 0, None)
        # empty input shape: every click passes through the pointer
        lib["XS"].XShapeCombineRectangles(dpy, self.ow, 2, 0, 0, None, 0, 0, 0)
        X.XMapWindow(dpy, self.ow)
        X.XSync(dpy, 0)
        ch = _XWindowChanges()
        ch.sibling = frame
        ch.stack_mode = 0  # Above: directly above the target's frame, so a covering window covers it too
        X.XConfigureWindow(dpy, self.ow, (1 << 5) | (1 << 6), byref(ch))
        X.XSync(dpy, 0)
        self.surf = lib["C"].cairo_xlib_surface_create(dpy, self.ow, lib["vis"], w, h)
        self.cr = lib["C"].cairo_create(self.surf)
        self.target = key
        self.stack_at = 0.0

    def _frame(self, st):
        lib = self.libs
        try:
            self._make(st["win"])
        except Exception:
            self._destroy()
            return
        if self.ow is None or self.target is None:
            return
        X, XS, C = lib["X"], lib["XS"], lib["C"]
        dpy = lib["dpy"]
        now = time.monotonic()
        if now - self.stack_at > 0.1:
            # Keep the pointer directly above its own window's frame: it follows a
            # moved target, stays on it when a click raises it, and is still
            # covered when the user's window lies above the target.
            self.stack_at = now
            ch = _XWindowChanges()
            ch.sibling = self.target[5]
            ch.stack_mode = 0
            X.XConfigureWindow(dpy, self.ow, (1 << 5) | (1 << 6), byref(ch))
            X.XFlush(dpy)
        _, x0, y0, w, h, _frame_id, left, top, right, bottom = self.target
        pw, ph = max(0, w - left - right), max(0, h - top - bottom)
        p = st["pointer"]
        frm, to = st["from"], st["to"]
        ms = _fly_ms(p, frm, to)
        now = time.monotonic()
        still = not animations_on()
        t = 1.0 if still else max(0.0, min(1.0, (now - st["t0"]) / (ms / 1000.0)))
        pos = _point_at(p, frm, to, t)
        tipx, tipy, tilt = pos["x"], pos["y"], pos["tilt"]
        scale = 1.0
        ripple = None
        if (not still) and st.get("press_t0"):
            el = (now - st["press_t0"]) * 1000.0
            pr = p.get("press") or {}
            if el < float(pr.get("ms", 110)):
                scale = 1.0 - (1.0 - float(pr.get("scale", 0.86))) * math.sin(math.pi * el / float(pr.get("ms", 110)))
            rr = p.get("ripple") or {}
            if el < float(rr.get("ms", 420)):
                ripple = (float(rr.get("radius", 26)) * el / float(rr.get("ms", 420)), el / float(rr.get("ms", 420)), tipx + left, tipy + top)
        fill = _hex_rgb(p.get("fill", "#15803D"))
        edge = _hex_rgb(p.get("edge", "#FFFFFF"))
        ew = float(p.get("edgeWidth", 1.5))
        arrow = p.get("arrow") or {}
        pts0 = arrow.get("points") or [[0, 0], [23.4, 8], [11.8, 11.8], [8, 23.4]]
        atip = arrow.get("tip") or [0, 0]
        ca, sa = math.cos(math.radians(tilt)), math.sin(math.radians(tilt))
        poly = [(tipx + left + (px - atip[0]) * scale * ca - (py - atip[1]) * scale * sa, tipy + top + (px - atip[0]) * scale * sa + (py - atip[1]) * scale * ca) for px, py in pts0]
        label = str(p.get("label") or "")
        bw = int(14 + len(label) * 6.6)
        bh = 18
        bx = int(min(max(tipx + 16, 0), max(0, pw - bw))) + left
        by = int(min(max(tipy - 26, 0), max(0, ph - bh))) + top
        tail = p.get("tail") or {}
        dots = int(tail.get("dots", 14))
        spacing = float(tail.get("spacingMs", 16))
        tw = float(tail.get("width", 5))
        tail_pts = []
        if not still:
            for k in range(1, dots + 1):
                tk = t - k * spacing / ms
                if tk <= 0:
                    continue
                tp = _point_at(p, frm, to, tk)
                rr = max(1.2, tw / 2.0 * (1.0 - k / (dots + 1.0)))
                tail_pts.append((tp["x"] + left, tp["y"] + top, rr, k / (dots + 1.0)))
        # ── shape mask: everything drawn this frame is visible, nothing else ──
        X.XSetForeground(dpy, self.gc, 0)
        X.XFillRectangle(dpy, self.pm, self.gc, 0, 0, w, h)
        X.XSetForeground(dpy, self.gc, 1)
        xs = (_XPoint * len(poly))(*[_XPoint(int(round(px)), int(round(py))) for px, py in poly])
        X.XFillPolygon(dpy, self.pm, self.gc, ctypes.cast(xs, c_void_p), len(poly), 1, 0)
        if label:
            X.XFillRectangle(dpy, self.pm, self.gc, bx, by, bw, bh)
        for tx, ty, rr, _ in tail_pts:
            X.XFillArc(dpy, self.pm, self.gc, int(tx - rr), int(ty - rr), int(rr * 2 + 1), int(rr * 2 + 1), 0, 360 * 64)
        if ripple:
            rrad, frac, rx, ry = ripple
            X.XFillArc(dpy, self.pm, self.gc, int(rx - rrad), int(ry - rrad), int(rrad * 2 + 1), int(rrad * 2 + 1), 0, 360 * 64)
            X.XSetForeground(dpy, self.gc, 0)
            ir = max(0.0, rrad - 2.0)
            X.XFillArc(dpy, self.pm, self.gc, int(rx - ir), int(ry - ir), int(ir * 2 + 1), int(ir * 2 + 1), 0, 360 * 64)
            X.XSetForeground(dpy, self.gc, 1)
        XS.XShapeCombineMask(dpy, self.ow, 0, 0, 0, self.pm, 0)
        # ── cairo drawing (only inside the mask) ──
        # The shape mask is whole pixels (XFillArc/XFillPolygon round outward)
        # while cairo paints with soft edges. So paint every dot, the ring and
        # the arrow a little larger than the mask: the mask then cuts them out
        # with their full colour, and no black pixel shows at an edge.
        cr = self.cr
        for tx, ty, rr, f in tail_pts:
            C.cairo_new_path(cr)
            C.cairo_set_source_rgba(cr, fill[0] + (1 - fill[0]) * f, fill[1] + (1 - fill[1]) * f, fill[2] + (1 - fill[2]) * f, 1.0)
            C.cairo_arc(cr, tx, ty, rr + 2.0, 0.0, 2 * math.pi)
            C.cairo_fill(cr)
        if ripple:
            rrad, frac, rx, ry = ripple
            C.cairo_new_path(cr)
            C.cairo_set_source_rgba(cr, fill[0] + (1 - fill[0]) * frac, fill[1] + (1 - fill[1]) * frac, fill[2] + (1 - fill[2]) * frac, 1.0)
            # The mask is a whole-pixel ring; paint a larger filled disk (the
            # mask hides its middle), so the ring has its full colour everywhere.
            C.cairo_arc(cr, rx, ry, max(0.5, rrad) + 2.0, 0.0, 2 * math.pi)
            C.cairo_fill(cr)
        C.cairo_new_path(cr)
        C.cairo_move_to(cr, poly[0][0], poly[0][1])
        for px, py in poly[1:]:
            C.cairo_line_to(cr, px, py)
        C.cairo_close_path(cr)
        C.cairo_set_source_rgba(cr, fill[0], fill[1], fill[2], 1.0)
        C.cairo_fill_preserve(cr)
        # A halo in the fill colour around the whole-pixel arrow polygon: the
        # mask reaches outside the polygon by up to a pixel at the rounded edges.
        C.cairo_set_line_width(cr, ew + 4.0)
        C.cairo_stroke(cr)
        C.cairo_new_path(cr)
        C.cairo_move_to(cr, poly[0][0], poly[0][1])
        for px, py in poly[1:]:
            C.cairo_line_to(cr, px, py)
        C.cairo_close_path(cr)
        C.cairo_set_source_rgba(cr, edge[0], edge[1], edge[2], 1.0)
        C.cairo_set_line_width(cr, ew)
        C.cairo_stroke(cr)
        if label:
            C.cairo_new_path(cr)
            C.cairo_set_source_rgba(cr, fill[0], fill[1], fill[2], 1.0)
            C.cairo_rectangle(cr, bx - 1, by - 1, bw + 2, bh + 2)
            C.cairo_fill(cr)
            C.cairo_set_source_rgba(cr, 1, 1, 1, 1.0)
            C.cairo_select_font_face(cr, b"sans", 0, 0)
            C.cairo_set_font_size(cr, 11)
            C.cairo_move_to(cr, bx + 6, by + 13)
            C.cairo_show_text(cr, label.encode("utf-8", "replace"))
        C.cairo_surface_flush(self.surf)
        X.XFlush(dpy)


_OVERLAY = _Overlay()


def _pointer_plan(win, job, control_place=None):
    """(pointer spec, from, to) in window coordinates, or None without a pointer."""
    p = job.get("pointer")
    if not isinstance(p, dict) or not isinstance(p.get("arrow"), dict):
        return None
    wp = win.get("place") or [0, 0, 0, 0]
    ww, wh = max(1.0, float(wp[2] or 1)), max(1.0, float(wp[3] or 1))
    if control_place:
        cx = float(control_place[0]) + float(control_place[2]) / 2.0
        cy = float(control_place[1]) + float(control_place[3]) / 2.0
    else:
        cx, cy = ww / 2.0, wh / 2.0
    frm = job.get("from")
    if not (isinstance(frm, (list, tuple)) and len(frm) >= 2):
        # nearest edge of the window
        dist = [cx, ww - cx, cy, wh - cy]
        i = dist.index(min(dist))
        frm = [(0, cy), (ww, cy), (cx, 0), (cx, wh)][i]
    return p, [float(frm[0]), float(frm[1])], [cx, cy]


_ANIM_UNSET = object()
_ANIMATIONS = None
_ANIM_ASKED = False


def _parse_on_off(text):
    t = str(text or "").strip().strip("'\"").lower()
    if t in ("false", "0", "off", "no"):
        return False
    if t in ("true", "1", "on", "yes"):
        return True
    return None


def _ask_gsettings_animations():
    """GNOME's switch. At most one second; no answer is None."""
    try:
        r = subprocess.run(
            ["gsettings", "get", "org.gnome.desktop.interface", "enable-animations"],
            capture_output=True, text=True, timeout=1,
        )
        if r.returncode == 0:
            return _parse_on_off(r.stdout)
    except Exception:
        return None
    return None


def _ask_gtk_animations():
    """GTK's gtk-enable-animations, which also reads gtk-3.0/settings.ini."""
    try:
        import gi
        gi.require_version("Gtk", "3.0")
        from gi.repository import Gtk
        settings = Gtk.Settings.get_default()
        if settings is None:
            return None
        return bool(settings.get_property("gtk-enable-animations"))
    except Exception:
        return None


def ask_animations(gsettings=_ANIM_UNSET, gtk=_ANIM_UNSET):
    """Once, at helper start. Pretend sources are for tests without a desktop."""
    g = _ask_gsettings_animations() if gsettings is _ANIM_UNSET else gsettings
    if g is not None:
        return bool(g)
    k = _ask_gtk_animations() if gtk is _ANIM_UNSET else gtk
    if k is not None:
        return bool(k)
    return True


def animations_on():
    global _ANIMATIONS, _ANIM_ASKED
    if not _ANIM_ASKED:
        _ANIMATIONS = ask_animations()
        _ANIM_ASKED = True
    return bool(_ANIMATIONS)


def _pointer_asked(job):
    p = job.get("pointer")
    return isinstance(p, dict) and isinstance(p.get("arrow"), dict)


def _untouched_detail(job, flew, at):
    if flew:
        return "Nothing was touched."
    if not _pointer_asked(job):
        return "Nothing was touched. No pointer was asked for."
    if (not animations_on()) and at is not None:
        return "Nothing was touched. Animations are switched off, so the pointer didn't fly."
    return "Nothing was touched. The pointer can't be drawn here."


def _show_pointer(win, job, control_place=None, wait=True):
    """Draw the pointer. Returns (flew, at). Animations off: the arrow stands, flew is false."""
    plan = _pointer_plan(win, job, control_place)
    if plan is None:
        return False, None
    p, frm, to = plan
    try:
        if not _OVERLAY.show(win, p, frm, to):
            return False, None
    except Exception:
        return False, None
    at = [int(to[0]), int(to[1])]
    if not animations_on():
        if wait:
            time.sleep(0.05)
        return False, at
    if wait:
        time.sleep((_fly_ms(p, frm, to) + 40.0) / 1000.0)
    return True, at


def _window_node(win):
    app, wnode = _app_for_window(win)
    wj = 0
    try:
        wj = wnode.get_index_in_parent()
    except Exception:
        pass
    pid = int(win["window"].split(":")[1]) if win["window"].split(":")[1].isdigit() else 0
    return (wnode, pid, _frame_of(win)) if wnode is not None else (None, pid, [0, 0])


def _front_ok(job):
    return False


# ── the helper loop ──────────────────────────────────────────────────────────

def reply(msg):
    sys.stdout.write(json.dumps(msg, ensure_ascii=True, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def handle(job):
    mode = job.get("mode")
    base = {"v": 2, "id": job.get("id"), "ok": False, "reason": None, "detail": ""}
    if mode == "status":
        s = status()
        base.update({"ok": True, **s})
        return base
    if mode == "windows":
        try:
            ws = list_windows()
            base.update({"ok": True, "windows": ws})
            return base
        except Exception as e:
            base.update({"ok": False, "reason": "failed", "detail": str(e)[:160]})
            return base
    if mode in ("look", "step", "open"):
        st = status()
        if not st["ready"]:
            ids = {m["id"] for m in st["missing"]}
            base.update({"ok": False, "reason": "screen_locked" if "screen_locked" in ids else ("not_allowed" if "display" not in ids else "screen_locked"), "detail": "; ".join(m["say"] + " " + m["fix"] for m in st["missing"])[:300]})
            return base
    if mode == "look":
        try:
            res = look(job)
        except Exception as e:
            res = {"ok": False, "reason": "failed", "detail": str(e)[:160]}
        base.update(res)
        return base
    if mode == "step":
        return handle_step(job)
    if mode == "open":
        try:
            res = open_program(job)
        except Exception as e:
            res = {"ok": False, "reason": "failed", "detail": str(e)[:160]}
        base.update(res)
        return base
    base.update({"ok": False, "reason": "failed", "detail": "Unknown mode."})
    return base


def handle_step(job):
    """Run one step with the step's control.hint as the hint for a field that names none."""
    control = job.get("control") if isinstance(job, dict) else None
    previous = _STEP_HINT[0]
    _STEP_HINT[0] = _hint_ends(control.get("hint", "")) if isinstance(control, dict) and control.get("hint") else ""
    try:
        return _handle_step(job)
    finally:
        _STEP_HINT[0] = previous


def _handle_step(job):
    base = {"v": 2, "id": job.get("id"), "ok": False, "reason": None, "detail": "", "way": None, "did": False, "flew": False, "at": None, "ms": 0}
    if job.get("do") == "type":
        base["letters"] = job["_letters"] = 0
    win = next((w for w in list_windows() if w["window"] == job.get("window")), None)
    if win is None:
        base.update({"ok": False, "reason": "window_closed", "detail": "That window is not open any more."})
        return base
    if _stop(job):
        base.update({"ok": False, "reason": "stopped", "detail": "It was stopped."})
        return base
    # Before the step, ask the program one cheap thing through AT-SPI. No
    # answer within five seconds: named at once, and nothing is touched.
    if _program_answers(win) == "hung":
        base.update({"ok": False, "reason": "failed", "detail": HUNG_SAY})
        return base
    if _stop(job):
        base.update({"ok": False, "reason": "stopped", "detail": "It was stopped."})
        return base
    active = _user_active(win, job)
    if active:
        base.update(active)
        return base
    control = job.get("control")
    mode = job.get("do")
    if mode == "fly":
        if _abandoned(job):
            base.update(_given_up(job, win))
            return base
        flew, at = _show_pointer(win, job, (control or {}).get("place"))
        base.update({"ok": True, "way": "own", "did": False, "flew": flew, "at": at,
                     "detail": _untouched_detail(job, flew, at)})
        return base
    # press and scroll may name no control: the key goes to the window, the
    # wheel turns in its middle.
    if not control and mode not in ("press", "scroll"):
        base.update({"ok": False, "reason": "changed", "detail": "No control was named for this step."})
        return base
    cur = None
    obj = None
    if control:
        obj = _resolve(control.get("id"))
        if obj is None:
            base.update({"ok": False, "reason": "changed", "detail": "The control isn't there any more."})
            return base
        pid = int(win["window"].split(":")[1]) if win["window"].split(":")[1].isdigit() else 0
        frame = _frame_of(win)
        cur = _control(obj, pid, [int(x) for x in str(control.get("id")).split(":")[1].split(".")], frame) if str(control.get("id")).split(":")[1].replace(".", "").isdigit() else None
        if cur is None or not _fit(control, cur):
            base.update({"ok": False, "reason": "changed", "detail": "The control moved or changed since the look."})
            return base
        if cur.get("secret"):
            base.update({"ok": False, "reason": "forbidden", "detail": "That is a password field. SkyWake never reads or fills it."})
            return base
    # The pointer flies to the control first (when the job carries one). It stays
    # there until the next job or until the helper's input closes.
    if _abandoned(job):
        base.update(_given_up(job, win))
        return base
    flew, at = _show_pointer(win, job, (cur or {}).get("place") if cur else None)
    if flew and mode == "click":
        if _abandoned(job):
            base.update(_given_up(job, win))
            return base
        _OVERLAY.press()
        time.sleep(0.12)
    disp = status()["display"]
    ways = job.get("ways") or (["direct", "own", "front"] if disp == "x11" else ["direct", "front"])
    job["_sent"] = False
    starts = time.monotonic()
    target_wid = _x_window_id(win["window"])

    def mine(w):
        if w == target_wid:
            return True
        if disp != "x11":
            return False
        try:
            d = dpy()
            wobj = d.create_resource_object("window", w)
            trans = wobj.get_wm_transient_for()
            return trans is not None and int(trans.id) == target_wid
        except Exception:
            return False

    def _try_ways():
        last = None
        for way in ways:
            if _stop(job):
                base.update({"ok": False, "reason": "stopped", "detail": "It was stopped."})
                return base
            if _abandoned(job):
                base.update(_given_up(job, win))
                return base
            if way == "direct":
                r = step_direct(job, win, cur, obj)
            elif way == "own" and status()["display"] == "x11":
                r = step_own(job, win, cur, obj)
            elif way == "front":
                r = step_front(job, win, cur, obj)
            else:
                continue
            last = r
            r["flew"] = bool(flew)
            if at is not None:
                r["at"] = at
            r["ms"] = int((time.monotonic() - starts) * 1000)
            if r.get("ok") and r.get("did"):
                return r
            if r.get("ok") and mode == "fly":
                return r
            if job.get("_sent"):
                return r
        if last is None:
            base.update({"ok": False, "reason": "no_way", "detail": "No way to do that step is available on this Linux PC."})
            return base
        last.setdefault("v", 2)
        last.setdefault("id", job.get("id"))
        return last

    user_now = _in_front()
    if disp != "x11" or (user_now is not None and mine(user_now)):
        r = _try_ways()
        guard = None
    else:
        guard = _FrontGuard(job, user_now, mine)
        job["_guard"] = guard
        try:
            r = _try_ways()
        finally:
            stay = 1.0 if job.get("_sent") and any(w in ("own", "direct") for w in ways) else 0
            guard.end(stay)

    if guard is not None and r.get("way") != "front":
        r["frontStayed"] = bool(r.get("frontStayed", True) and not guard.jumped)

    return r


def step_front(job, win, old, obj):
    """The front way on X11: wait for the user's pause anywhere, bring the window
    to the front, do the step with the keyboard, give the front back.

    The real mouse is NEVER moved (Safety #1): AT-SPI gives the control the
    focus; a click that has no accessibility action uses the second pointer of
    the own master, never xdotool mousemove.
    """
    base = {"way": "front", "flew": False, "at": None, "ms": 0}
    if _abandoned(job):
        return _answer(job, {"ok": False, "reason": "failed", "did": False, "detail": _took_too_long_say(win)}, base)

    def given_up_out():
        return _answer(job, {"ok": False, "reason": "failed", "did": False, "detail": _took_too_long_say(win)}, base)

    disp = status()["display"]
    if disp == "hyprland":
        return _front_hyprland(job, win, old, obj)
    if disp == "gnome":
        return _front_gnome(job, win, old, obj)
    if disp != "x11":
        return _answer(job, {"ok": False, "reason": "no_way", "detail": "The front way on this Wayland desktop isn't wired in this build yet."}, base)
    wid = _x_window_id(win["window"])
    see = _see_ms(job)
    # Wait for the user's pause ANYWHERE before taking the front: global idle
    # >= quietMs, up to waitQuietMs, else user_active.
    quiet = max(1, int(job.get("quietMs") or 2000))
    wait_ms = max(0, int(job.get("waitQuietMs") or 0))
    end_wait = time.monotonic() + wait_ms / 1000.0
    while True:
        if _stop(job):
            return _answer(job, {"ok": False, "reason": "stopped", "detail": "It was stopped."}, base)
        if _abandoned(job):
            return given_up_out()
        idle = _idle_ms()
        if idle is None or idle >= quiet:
            break
        if time.monotonic() >= end_wait:
            return _answer(job, {"ok": False, "reason": "user_active", "detail": "You are working at the keyboard or mouse. Nothing was touched."}, base)
        time.sleep(0.08)
    def took_over(detail):
        out = _answer(job, {"ok": False, "reason": "user_active", "did": False, "detail": detail}, base)
        out["frontStayed"] = True
        out["gaveBack"] = True
        if job.get("enter"):
            out["entered"] = False
        return out

    previous = _in_front()
    guard = job.get("_guard")
    for round_no in range(3):
        if _abandoned(job):
            return given_up_out()
        if guard and guard.came:
            return took_over("The user came into that window. Nothing was touched.")
        if guard:
            guard.hold = True
        _set_active(wid)
        time.sleep(0.35)
        if guard and guard.came:
            return took_over("The user came into that window. Nothing was touched.")
        if _in_front() == wid:
            break
    else:
        return _answer(job, {"ok": False, "reason": "not_in_front", "detail": "The system kept the window in the background."}, base)
    do = job.get("do")
    ans = None
    try:
        import gi
        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi

        def focused_now():
            cur = _resolve(old["id"])
            return bool(cur is not None and _state(cur, "FOCUSED"))

        def grab():
            if focused_now():
                return True
            try:
                Atspi.Component.grab_focus(obj)
            except Exception:
                pass
            end = time.monotonic() + see / 1000.0
            while time.monotonic() < end:
                if focused_now():
                    return True
                time.sleep(0.06)
            return focused_now()

        if do == "click":
            if (guard and guard.came) or _in_front() != wid:
                ans = {"ok": False, "reason": "user_active", "did": False, "detail": "The user came into that window. Nothing was pressed."}
            elif old.get("role") in ("field", "document"):
                # A click on a field only means: give it the focus.
                if _abandoned(job):
                    return given_up_out()
                took = grab()
                ans = {"ok": True, "did": took, "detail": "gave the field the focus" if took else "the box didn't take the focus"}
            else:
                idx = _pick_action(obj)
                if idx is not None:
                    if _abandoned(job):
                        return given_up_out()
                    if (guard and guard.came) or _in_front() != wid:
                        ans = {"ok": False, "reason": "user_active", "did": False, "detail": "The user came into that window. Nothing was pressed."}
                    else:
                        try:
                            took = bool(Atspi.Action.do_action(obj, idx))
                        except Exception:
                            took = False
                        if took:
                            _may_have_sent(job)
                        time.sleep(0.15)
                        ans = {"ok": took, "did": took, "detail": "pressed by the accessibility service" if took else "The accessibility service didn't take the press."}
                else:
                    # No accessibility action: second pointer click; never the user's mouse.
                    before_sig = _tree_signature(win)
                    cur0 = _resolve(old["id"])
                    before_checked = _tick_of(cur0) if cur0 is not None else None
                    sx, sy = _centre(win, old)
                    if _abandoned(job):
                        return given_up_out()
                    o = own()
                    o.begin()
                    mine = o.ptr
                    try:
                        if _abandoned(job):
                            return given_up_out()
                        if (guard and guard.came) or _in_front() != wid:
                            ans = {"ok": False, "reason": "user_active", "did": False, "detail": "The user came into that window. Nothing was pressed."}
                        else:
                            _may_have_sent(job)
                            o.click(sx, sy)
                            time.sleep(0.25)
                    finally:
                        o.end(mine)
                    if ans is None:
                        cur = _resolve(old["id"])
                        if old.get("role") in ("check", "radio"):
                            changed = cur is not None and _tick_of(cur) != before_checked
                        else:
                            changed = _tree_signature(win) != before_sig
                        ans = {"ok": True, "did": bool(changed), "value": _tick_of(cur) if cur is not None else before_checked, "detail": "clicked with the second pointer" if changed else "The click went in; nothing visibly changed."}
        elif do == "type":
            if old.get("role") != "field":
                ans = {"ok": False, "reason": "no_way", "did": False, "detail": "That is not a field."}
            else:
                text = str(job.get("text") or "")
                clear = bool(job.get("clear"))
                before = _type_before(obj)
                too_long = _too_long(job, text, "front")
                if before is None:
                    ans = {"ok": False, "reason": "failed", "did": False, "left": False, "value": None, "detail": "The field's text can't be read, so nothing was typed."}
                elif too_long:
                    # Nothing is selected, deleted or typed. The front is given back below.
                    ans = {"ok": False, "reason": "failed", "did": False, "left": False if job.get("enter") else None, "value": _shown_of(obj, before), "detail": too_long}
                elif _abandoned(job):
                    return given_up_out()
                elif (guard and guard.came) or _in_front() != wid:
                    ans = {"ok": False, "reason": "user_active", "did": False, "detail": "The user came into that window. Nothing was typed.", "value": _shown_of(obj, before)}
                elif not grab():
                    ans = {"ok": False, "reason": "no_way", "did": False, "detail": "the box didn't take the focus", "value": _shown_of(obj, before)}
                else:
                    ok = True
                    if clear:
                        if _abandoned(job):
                            return given_up_out()
                        if not focused_now():
                            ok = False
                        elif (guard and guard.came) or _in_front() != wid:
                            ans = {"ok": False, "reason": "user_active", "did": False, "detail": "The user came into that window. Nothing was typed.", "value": _shown_of(obj, before)}
                        else:
                            _may_have_sent(job)
                            subprocess.run(["xdotool", "key", "ctrl+a"], capture_output=True, text=True, timeout=5)
                            time.sleep(0.06)
                            if _abandoned(job):
                                return given_up_out()
                            if not focused_now():
                                ok = False
                            elif (guard and guard.came) or _in_front() != wid:
                                ans = {"ok": False, "reason": "user_active", "did": False, "detail": "The user came into that window. Nothing was typed.", "value": _shown_of(obj, before)}
                            else:
                                _may_have_sent(job)
                                subprocess.run(["xdotool", "key", "BackSpace"], capture_output=True, text=True, timeout=5)
                                seen = None
                                empty = False
                                end = time.monotonic() + see / 1000.0
                                while True:
                                    if _abandoned(job):
                                        return given_up_out()
                                    cur = _resolve(old["id"])
                                    seen = _raw_text_of(cur) if cur is not None else None
                                    empty = _field_empty(cur, seen)
                                    if empty or time.monotonic() >= end:
                                        break
                                    time.sleep(0.08)
                                if not empty:
                                    ans = {"ok": False, "reason": "no_way", "did": False, "detail": "The field didn't become empty; nothing was typed.", "value": _shown_of(cur, seen)}
                                elif not text:
                                    ans = {"ok": ok, "did": True, "value": _shown_of(cur, seen), "left": None, "detail": ""}
                    for i in range(len(text)):
                        if ans is not None or not ok:
                            break
                        if _stop(job):
                            ans = {"ok": False, "reason": "stopped", "did": False, "detail": "It was stopped.", "value": _shown_of(obj, before)}
                            break
                        if _abandoned(job):
                            return given_up_out()
                        if i % 5 == 0 and not focused_now():
                            ok = False
                            break
                        if (guard and guard.came) or _in_front() != wid:
                            ans = {"ok": False, "reason": "user_active", "did": False, "detail": "The user came into that window. Nothing more was typed.", "value": _shown_of(obj, before)}
                            break
                        _may_have_sent(job)
                        r = subprocess.run(["xdotool", "type", "--delay", "20", text[i]], capture_output=True, text=True, timeout=10)
                        if r.returncode != 0:
                            ok = False
                            break
                        job["_letters"] = i + 1
                    if ans is None:
                        end = time.monotonic() + see / 1000.0
                        seen = None
                        while time.monotonic() < end:
                            if _abandoned(job):
                                return given_up_out()
                            cur = _resolve(old["id"])
                            seen = _raw_text_of(cur) if cur is not None else None
                            if clear:
                                good = _exact_text(seen, text)
                            else:
                                good = seen is not None and text in seen and (seen != before or not text)
                            if good:
                                break
                            time.sleep(0.08)
                        did = _exact_text(seen, text) if clear else (seen is not None and text in seen and (seen != before or not text))
                        left = None
                        entered = None
                        if job.get("enter") and did and not _stop(job):
                            if _abandoned(job):
                                return given_up_out()
                            if not focused_now():
                                ans = {"ok": ok, "did": did, "value": _shown_of(cur, seen), "left": False, "entered": False, "detail": "The field didn't say it had the focus; no Enter was sent."}
                            elif (guard and guard.came) or _in_front() != wid:
                                ans = {"ok": False, "reason": "user_active", "did": False, "detail": "The user came into that window. No Enter was sent.", "value": _shown_of(cur, seen)}
                            else:
                                _may_have_sent(job)
                                r = subprocess.run(["xdotool", "key", "Return"], capture_output=True, text=True, timeout=5)
                                if r.returncode != 0:
                                    ans = {"ok": False, "reason": "failed", "did": True, "detail": "Enter wasn't sent.", "value": _shown_of(cur, seen), "left": False, "entered": False}
                                else:
                                    entered = True
                                    lend = time.monotonic() + 1.5
                                    left, now_text = False, None
                                    while time.monotonic() < lend:
                                        if _abandoned(job):
                                            break
                                        cur = _resolve(old["id"])
                                        now_text = _raw_text_of(cur) if cur is not None else None
                                        if now_text is not None and text not in now_text:
                                            left = True
                                            break
                                        time.sleep(0.08)
                                    seen = now_text
                        if ans is None:
                            ans = {"ok": ok, "did": did, "value": _shown_of(cur, seen), "left": left, "detail": "" if did else "The text didn't read back from the field."}
                            if job.get("enter"):
                                ans["entered"] = bool(entered)
        elif do == "press":
            key = _key_of(job.get("key"))
            is_field = obj is not None and old is not None and old.get("role") == "field"
            if not key:
                ans = {"ok": False, "reason": "no_way", "did": False, "detail": "That key isn't known."}
            elif (guard and guard.came) or _in_front() != wid:
                ans = {"ok": False, "reason": "user_active", "did": False, "detail": "The user came into that window. No key was sent."}
            elif is_field and not grab():
                ans = {"ok": False, "reason": "no_way", "did": False, "detail": "the box didn't take the focus"}
            elif (guard and guard.came) or _in_front() != wid:
                ans = {"ok": False, "reason": "user_active", "did": False, "detail": "The user came into that window. No key was sent."}
            else:
                before_val = _raw_text_of(obj) if is_field else None
                if _abandoned(job):
                    return given_up_out()
                _may_have_sent(job)
                ret = subprocess.run(["xdotool", "key", key], capture_output=True, text=True, timeout=5)
                accepted = ret.returncode == 0
                time.sleep(0.12)
                k = clean(job.get("key"))
                text_key = k in ("enter", "backspace", "delete", "space", "mod+a", "mod+l") or len(k) == 1
                if is_field:
                    cur = _resolve(old["id"])
                    after_val = _raw_text_of(cur) if cur is not None else before_val
                else:
                    after_val = None
                changed = before_val is not None and after_val is not None and after_val != before_val
                if text_key and is_field:
                    did = bool(accepted and changed)
                    detail = "" if changed else "sent, not seen"
                else:
                    did = bool(accepted)
                    detail = "sent, not seen"
                ans = {"ok": bool(accepted), "did": did, "value": _shown_of(cur, after_val) if is_field else after_val, "detail": detail if accepted else "The key wasn't sent."}
        elif do == "scroll":
            # The front is already ours; scroll with the second pointer's wheel
            # (never the user's mouse) and read back what moved.
            amount = int(job.get("amount") or 0)
            if old is not None and old.get("place"):
                sx, sy = _centre(win, old)
            else:
                wp = win.get("place") or [0, 0, 0, 0]
                sx, sy = int(wp[0] + wp[2] / 2), int(wp[1] + wp[3] / 2)
            before_sig = _control_signature(win)
            if _abandoned(job):
                return given_up_out()
            if (guard and guard.came) or _in_front() != wid:
                ans = {"ok": False, "reason": "user_active", "did": False, "detail": "The user came into that window. Nothing was scrolled."}
            else:
                o = own()
                o.begin()
                mine = o.ptr
                try:
                    if _abandoned(job):
                        return given_up_out()
                    if (guard and guard.came) or _in_front() != wid:
                        ans = {"ok": False, "reason": "user_active", "did": False, "detail": "The user came into that window. Nothing was scrolled."}
                    else:
                        _may_have_sent(job)
                        sent = o.scroll(sx, sy, amount)
                        changed = False
                        if sent:
                            end = time.monotonic() + see / 1000.0
                            while True:
                                if _abandoned(job):
                                    return given_up_out()
                                time.sleep(0.12)
                                changed = _control_signature(win) != before_sig
                                if changed or time.monotonic() >= end:
                                    break
                        ans = {"ok": bool(sent), "did": bool(sent and changed), "detail": ("scrolled with the second pointer" if changed else "The wheel went in; nothing moved.") if sent else "Nothing to scroll."}
                finally:
                    o.end(mine)
        else:
            ans = {"ok": False, "reason": "no_way", "did": False, "detail": "This step isn't available with the front way."}
    except Exception as e:
        ans = {"ok": False, "reason": "failed", "did": False, "detail": str(e)[:100]}
    finally:
        if guard:
            guard.hold = False
        if previous and previous != wid and not (guard and guard.came):
            front = _in_front()
            if front is None or front == wid or front == previous:
                _set_active(previous)
                time.sleep(0.1)
    came = bool(guard and guard.came)
    gave = (not previous) or previous == wid or _in_front() != wid or came
    if job.get("enter") and isinstance(ans, dict) and "entered" not in ans:
        ans = dict(ans)
        ans["entered"] = False
    out = _answer(job, ans, base)
    out["frontStayed"] = came
    out["gaveBack"] = gave
    return out


_PORTAL = None


def _portal_ask(job):
    """One JSON line to portal.py (GNOME). Started lazily; answers a failure dict."""
    global _PORTAL
    try:
        if _PORTAL is None or _PORTAL.poll() is not None:
            path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "portal.py")
            _PORTAL = subprocess.Popen([sys.executable, "-I", "-u", path], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        _PORTAL.stdin.write(json.dumps(dict(job, v=1)) + "\n")
        _PORTAL.stdin.flush()
        line = _PORTAL.stdout.readline()
        if not line:
            return {"ok": False, "reason": "not_allowed", "detail": "GNOME's portal helper gave no answer. Check xdg-desktop-portal-gnome."}
        return json.loads(line)
    except Exception as e:
        return {"ok": False, "reason": "not_allowed", "detail": "GNOME's portal helper couldn't start: %s" % str(e)[:100]}


def _portal_close():
    global _PORTAL
    if _PORTAL is not None:
        try:
            _portal_ask({"id": 0, "do": "close"})
        except Exception:
            pass
        try:
            _PORTAL.wait(timeout=1.5)
        except Exception:
            try:
                _PORTAL.terminate()
            except Exception:
                pass
        _PORTAL = None


def _hypr_active():
    try:
        r = subprocess.run(["hyprctl", "activewindow", "-j"], capture_output=True, text=True, timeout=3)
        return json.loads(r.stdout or "{}") or {}
    except Exception:
        return {}


def _front_hyprland(job, win, old, obj):
    """Hyprland's front way: hyprctl focuswindow + activewindow check, wtype keys."""
    base = {"way": "front", "flew": False, "at": None, "ms": 0}
    if _abandoned(job):
        return _answer(job, {"ok": False, "reason": "failed", "did": False, "detail": _took_too_long_say(win)}, base)

    def given_up_out():
        return _answer(job, {"ok": False, "reason": "failed", "did": False, "detail": _took_too_long_say(win)}, base)

    addr = str(win.get("window", "")).split(":")[-1]
    if not addr.startswith("0x"):
        addr = "0x" + addr
    quiet = max(1, int(job.get("quietMs") or 2000))
    wait_ms = max(0, int(job.get("waitQuietMs") or 0))
    end_wait = time.monotonic() + wait_ms / 1000.0
    while True:
        if _stop(job):
            return _answer(job, {"ok": False, "reason": "stopped", "detail": "It was stopped."}, base)
        if _abandoned(job):
            return given_up_out()
        idle = _idle_ms()
        if idle is None or idle >= quiet:
            break
        if time.monotonic() >= end_wait:
            return _answer(job, {"ok": False, "reason": "user_active", "detail": "You are working at the keyboard or mouse. Nothing was touched."}, base)
        time.sleep(0.08)
    previous = str(_hypr_active().get("address") or "")
    focused = False
    for _ in range(3):
        if _abandoned(job):
            return given_up_out()
        try:
            subprocess.run(["hyprctl", "dispatch", "focuswindow", "address:%s" % addr], capture_output=True, text=True, timeout=3)
        except Exception:
            pass
        time.sleep(0.3)
        if str(_hypr_active().get("address") or "") == addr:
            focused = True
            break
    if not focused:
        return _answer(job, {"ok": False, "reason": "not_in_front", "detail": "The system kept the window in the background."}, base)
    do = job.get("do")
    ans = None
    see = _see_ms(job)
    try:
        import gi
        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi

        def front():
            return str(_hypr_active().get("address") or "") == addr

        def focused_now():
            cur = _resolve(old["id"]) if old else None
            return bool(cur is not None and _state(cur, "FOCUSED"))

        def grab():
            if focused_now():
                return True
            try:
                Atspi.Component.grab_focus(obj)
            except Exception:
                pass
            end = time.monotonic() + see / 1000.0
            while time.monotonic() < end:
                if focused_now():
                    return True
                time.sleep(0.06)
            return focused_now()

        if do == "type":
            if old is None or old.get("role") != "field":
                ans = {"ok": False, "reason": "no_way", "did": False, "detail": "That is not a field."}
            else:
                text = str(job.get("text") or "")
                clear = bool(job.get("clear"))
                before = _type_before(obj)
                too_long = _too_long(job, text, "front")
                if before is None:
                    ans = {"ok": False, "reason": "failed", "did": False, "left": False, "value": None, "detail": "The field's text can't be read, so nothing was typed."}
                elif too_long:
                    # Nothing is selected, deleted or typed. The front is given back below.
                    ans = {"ok": False, "reason": "failed", "did": False, "left": False if job.get("enter") else None, "value": _shown_of(obj, before), "detail": too_long}
                elif _abandoned(job):
                    return given_up_out()
                elif not grab():
                    ans = {"ok": False, "reason": "no_way", "did": False, "detail": "the box didn't take the focus", "value": _shown_of(obj, before)}
                elif not front():
                    ans = {"ok": False, "reason": "user_active", "did": False, "detail": "The user came into that window. Nothing was typed.", "value": _shown_of(obj, before)}
                else:
                    ok = True
                    if clear:
                        if _abandoned(job):
                            return given_up_out()
                        if not focused_now():
                            ok = False
                        elif not front():
                            ans = {"ok": False, "reason": "user_active", "did": False, "detail": "The user came into that window. Nothing was typed.", "value": _shown_of(obj, before)}
                        else:
                            _may_have_sent(job)
                            subprocess.run(["wtype", "-M", "ctrl", "a", "-m", "ctrl"], capture_output=True, text=True, timeout=5)
                            time.sleep(0.06)
                            if _abandoned(job):
                                return given_up_out()
                            if not focused_now():
                                ok = False
                            elif not front():
                                ans = {"ok": False, "reason": "user_active", "did": False, "detail": "The user came into that window. Nothing was typed.", "value": _shown_of(obj, before)}
                            else:
                                _may_have_sent(job)
                                subprocess.run(["wtype", "-k", "BackSpace"], capture_output=True, text=True, timeout=5)
                                seen = None
                                empty = False
                                end = time.monotonic() + see / 1000.0
                                while True:
                                    if _abandoned(job):
                                        return given_up_out()
                                    cur = _resolve(old["id"])
                                    seen = _raw_text_of(cur) if cur is not None else None
                                    empty = _field_empty(cur, seen)
                                    if empty or time.monotonic() >= end:
                                        break
                                    time.sleep(0.08)
                                if not empty:
                                    ans = {"ok": False, "reason": "no_way", "did": False, "detail": "The field didn't become empty; nothing was typed.", "value": _shown_of(cur, seen)}
                                elif not text:
                                    ans = {"ok": ok, "did": True, "value": _shown_of(cur, seen), "left": None, "detail": ""}
                    for i in range(len(text)):
                        if ans is not None or not ok:
                            break
                        if i % 5 == 0 and not focused_now():
                            ok = False
                            break
                        if _stop(job):
                            ans = {"ok": False, "reason": "stopped", "did": False,
                                   "detail": "It was stopped. %d of %d letters went out." % (i, len(text)),
                                   "value": _shown_of(obj)}
                            if job.get("enter"):
                                ans["entered"] = False
                            break
                        if not front():
                            ans = {"ok": False, "reason": "user_active", "did": False,
                                   "detail": "The user came into that window. %d of %d letters went out." % (i, len(text)),
                                   "value": _shown_of(obj)}
                            if job.get("enter"):
                                ans["entered"] = False
                            break
                        if _abandoned(job):
                            return given_up_out()
                        _may_have_sent(job)
                        # wtype has no --delay: only -M -m -P -p -k -s -d and --.
                        # "--" first, because a lone - would read our job pipe.
                        r = subprocess.run(["wtype", "--", text[i]], capture_output=True, text=True, timeout=10)
                        if r.returncode != 0:
                            ok = False
                            break
                        job["_letters"] = i + 1
                    if ans is None:
                        end = time.monotonic() + see / 1000.0
                        seen = None
                        while time.monotonic() < end:
                            if _abandoned(job):
                                return given_up_out()
                            cur = _resolve(old["id"])
                            seen = _raw_text_of(cur) if cur is not None else None
                            if clear:
                                good = _exact_text(seen, text)
                            else:
                                good = seen is not None and text in seen and (seen != before or not text)
                            if good:
                                break
                            time.sleep(0.08)
                        did = _exact_text(seen, text) if clear else (seen is not None and text in seen and (seen != before or not text))
                        left = None
                        entered = None
                        if job.get("enter") and did and not _stop(job):
                            if _abandoned(job):
                                return given_up_out()
                            if not focused_now() or not front():
                                ans = {"ok": ok, "did": did, "value": _shown_of(cur, seen), "left": False, "entered": False, "detail": "The window or the field lost the focus; no Enter was sent."}
                            else:
                                _may_have_sent(job)
                                r = subprocess.run(["wtype", "-k", "Return"], capture_output=True, text=True, timeout=5)
                                if r.returncode != 0:
                                    ans = {"ok": False, "reason": "failed", "did": True, "detail": "Enter wasn't sent.", "value": _shown_of(cur, seen), "left": False, "entered": False}
                                else:
                                    entered = True
                                    lend = time.monotonic() + 1.5
                                    left, now_text = False, None
                                    while time.monotonic() < lend:
                                        if _abandoned(job):
                                            break
                                        cur = _resolve(old["id"])
                                        now_text = _raw_text_of(cur) if cur is not None else None
                                        if now_text is not None and text not in now_text:
                                            left = True
                                            break
                                        time.sleep(0.08)
                                    seen = now_text
                        if ans is None:
                            ans = {"ok": ok, "did": did, "value": _shown_of(cur, seen), "left": left, "detail": "" if did else "The text didn't read back from the field."}
                            if job.get("enter"):
                                ans["entered"] = bool(entered)
        elif do == "press":
            key = clean(job.get("key"))
            is_field = obj is not None and old is not None and old.get("role") == "field"
            names = {"enter": "Return", "escape": "Escape", "tab": "Tab", "backspace": "BackSpace", "delete": "Delete", "space": "space", "up": "Up", "down": "Down", "left": "Left", "right": "Right", "pageup": "Prior", "pagedown": "Next", "home": "Home", "end": "End"}
            if not key:
                ans = {"ok": False, "reason": "no_way", "did": False, "detail": "That key isn't known."}
            elif is_field and not grab():
                ans = {"ok": False, "reason": "no_way", "did": False, "detail": "the box didn't take the focus"}
            elif not front():
                ans = {"ok": False, "reason": "user_active", "did": False, "detail": "The user came into that window. No key was sent."}
            else:
                before_val = _raw_text_of(obj) if is_field else None
                if _abandoned(job):
                    return given_up_out()
                _may_have_sent(job)
                if key.startswith("mod+") and len(key) == 5:
                    r = subprocess.run(["wtype", "-M", "ctrl", key[4], "-m", "ctrl"], capture_output=True, text=True, timeout=5)
                elif key in names:
                    r = subprocess.run(["wtype", "-k", names[key]], capture_output=True, text=True, timeout=5)
                elif len(key) == 1:
                    r = subprocess.run(["wtype", "--", key], capture_output=True, text=True, timeout=5)
                else:
                    r = None
                accepted = r is not None and r.returncode == 0
                time.sleep(0.12)
                if is_field:
                    cur = _resolve(old["id"])
                    after_val = _raw_text_of(cur) if cur is not None else before_val
                else:
                    after_val = None
                changed = before_val is not None and after_val is not None and after_val != before_val
                text_key = key in ("enter", "backspace", "delete", "space", "mod+a", "mod+l") or len(key) == 1
                did = bool(accepted and changed) if (text_key and is_field) else bool(accepted)
                ans = {"ok": bool(accepted), "did": did, "value": _shown_of(cur, after_val) if is_field else after_val, "detail": ("sent, not seen" if not (text_key and is_field and changed) else "") if accepted else "The key wasn't sent."}
        else:
            ans = {"ok": False, "reason": "no_way", "did": False, "detail": "Only keyboard steps are available with the front way on Hyprland."}
    except Exception as e:
        ans = {"ok": False, "reason": "failed", "did": False, "detail": str(e)[:100]}
    finally:
        if previous and previous != addr:
            current = str(_hypr_active().get("address") or "")
            if current == addr or current == "":
                try:
                    subprocess.run(["hyprctl", "dispatch", "focuswindow", "address:%s" % previous], capture_output=True, text=True, timeout=3)
                except Exception:
                    pass
                time.sleep(0.1)
    gave = (not previous) or str(_hypr_active().get("address") or "") != addr
    out = _answer(job, ans, base)
    out["frontStayed"] = False
    out["gaveBack"] = gave
    return out


def _front_gnome(job, win, old, obj):
    """GNOME on Wayland: Wayland gives no way for one program to raise another's
    window, so the front way only works when the target already is the active
    window. Then GNOME's portal types the keys (keyboard only); the user's front
    is never changed. Otherwise a clean not_in_front answer."""
    base = {"way": "front", "flew": False, "at": None, "ms": 0}
    if _abandoned(job):
        return _answer(job, {"ok": False, "reason": "failed", "did": False, "detail": _took_too_long_say(win)}, base)

    def given_up_out():
        return _answer(job, {"ok": False, "reason": "failed", "did": False, "detail": _took_too_long_say(win)}, base)

    try:
        _app, wnode = _app_for_window(win)
    except Exception:
        wnode = None
    if wnode is None or not _state(wnode, "ACTIVE"):
        return _answer(job, {"ok": False, "reason": "not_in_front", "detail": "GNOME on Wayland doesn't let another program bring a window to the front. Bring that window forward yourself, or use the direct way."}, base)
    do = job.get("do")
    ans = None
    see = _see_ms(job)
    try:
        import gi
        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi

        def active():
            return _state(wnode, "ACTIVE")

        def focused_now():
            cur = _resolve(old["id"]) if old else None
            return bool(cur is not None and _state(cur, "FOCUSED"))

        def grab():
            if focused_now():
                return True
            try:
                Atspi.Component.grab_focus(obj)
            except Exception:
                pass
            end = time.monotonic() + see / 1000.0
            while time.monotonic() < end:
                if focused_now():
                    return True
                time.sleep(0.06)
            return focused_now()

        if do == "type":
            if old is None or old.get("role") != "field":
                ans = {"ok": False, "reason": "no_way", "did": False, "detail": "That is not a field."}
            else:
                text = str(job.get("text") or "")
                clear = bool(job.get("clear"))
                before = _type_before(obj)
                too_long = _too_long(job, text, "front")
                if before is None:
                    ans = {"ok": False, "reason": "failed", "did": False, "left": False, "value": None, "detail": "The field's text can't be read, so nothing was typed."}
                elif too_long:
                    # Nothing is selected, deleted or typed. The front is given back below.
                    ans = {"ok": False, "reason": "failed", "did": False, "left": False if job.get("enter") else None, "value": _shown_of(obj, before), "detail": too_long}
                elif _abandoned(job):
                    return given_up_out()
                elif not grab():
                    ans = {"ok": False, "reason": "no_way", "did": False, "detail": "the box didn't take the focus", "value": _shown_of(obj, before)}
                elif not active():
                    ans = {"ok": False, "reason": "user_active", "did": False, "detail": "The user came into that window. Nothing was typed.", "value": _shown_of(obj, before)}
                else:
                    ok = True
                    if clear:
                        if _abandoned(job):
                            return given_up_out()
                        _may_have_sent(job)
                        rp = _portal_ask({"id": 1, "do": "clear"})
                        if not rp.get("ok"):
                            ans = {"ok": False, "reason": rp.get("reason") or "not_allowed", "did": False, "detail": rp.get("detail") or "GNOME's portal didn't allow typing.", "value": _shown_of(obj, before)}
                        else:
                            seen = None
                            end = time.monotonic() + see / 1000.0
                            while True:
                                if _abandoned(job):
                                    return given_up_out()
                                cur = _resolve(old["id"])
                                seen = _raw_text_of(cur) if cur is not None else None
                                empty = _field_empty(cur, seen)
                                if empty or time.monotonic() >= end:
                                    break
                                time.sleep(0.08)
                            if not empty:
                                ans = {"ok": False, "reason": "no_way", "did": False, "detail": "The field didn't become empty; nothing was typed.", "value": _shown_of(cur, seen)}
                            elif not text:
                                ans = {"ok": ok, "did": True, "value": _shown_of(cur, seen), "left": None, "detail": ""}
                    if ans is None:
                        for i in range(len(text)):
                            if ans is not None or not ok:
                                break
                            if i % 5 == 0 and not focused_now():
                                ok = False
                                break
                            if _stop(job):
                                ans = {"ok": False, "reason": "stopped", "did": False,
                                       "detail": "It was stopped. %d of %d letters went out." % (i, len(text)),
                                       "value": _shown_of(obj)}
                                if job.get("enter"):
                                    ans["entered"] = False
                                break
                            if not active():
                                ans = {"ok": False, "reason": "user_active", "did": False,
                                       "detail": "The user came into that window. %d of %d letters went out." % (i, len(text)),
                                       "value": _shown_of(obj)}
                                if job.get("enter"):
                                    ans["entered"] = False
                                break
                            if _abandoned(job):
                                return given_up_out()
                            _may_have_sent(job)
                            rp = _portal_ask({"id": 2, "do": "text", "text": text[i]})
                            if not rp.get("ok"):
                                ans = {"ok": False, "reason": rp.get("reason") or "not_allowed", "did": False, "detail": rp.get("detail") or "GNOME's portal didn't allow typing.", "value": _shown_of(obj, before)}
                                break
                            job["_letters"] = i + 1
                        if ans is None:
                            end = time.monotonic() + see / 1000.0
                            seen = None
                            while time.monotonic() < end:
                                if _abandoned(job):
                                    return given_up_out()
                                cur = _resolve(old["id"])
                                seen = _raw_text_of(cur) if cur is not None else None
                                if clear:
                                    good = _exact_text(seen, text)
                                else:
                                    good = seen is not None and text in seen and (seen != before or not text)
                                if good:
                                    break
                                time.sleep(0.08)
                            did = _exact_text(seen, text) if clear else (seen is not None and text in seen and (seen != before or not text))
                            left = None
                            entered = None
                            if job.get("enter") and did and not _stop(job):
                                if _abandoned(job):
                                    return given_up_out()
                                if not focused_now() or not active():
                                    ans = {"ok": ok, "did": did, "value": _shown_of(cur, seen), "left": False, "entered": False, "detail": "The window or the field lost the focus; no Enter was sent."}
                                else:
                                    _may_have_sent(job)
                                    rp = _portal_ask({"id": 3, "do": "key", "key": "enter"})
                                    if not rp.get("ok"):
                                        ans = {"ok": False, "reason": "failed", "did": True, "detail": "Enter wasn't sent.", "value": _shown_of(cur, seen), "left": False, "entered": False}
                                    else:
                                        entered = True
                                        _may_have_sent(job)
                                        lend = time.monotonic() + 1.5
                                        left, now_text = False, None
                                        while time.monotonic() < lend:
                                            if _abandoned(job):
                                                break
                                            cur = _resolve(old["id"])
                                            now_text = _raw_text_of(cur) if cur is not None else None
                                            if now_text is not None and text not in now_text:
                                                left = True
                                                break
                                            time.sleep(0.08)
                                        seen = now_text
                            if ans is None:
                                ans = {"ok": ok, "did": did, "value": _shown_of(cur, seen), "left": left, "detail": "" if did else "The text didn't read back from the field."}
                                if job.get("enter"):
                                    ans["entered"] = bool(entered)
        elif do == "press":
            key = clean(job.get("key"))
            is_field = obj is not None and old is not None and old.get("role") == "field"
            if not key:
                ans = {"ok": False, "reason": "no_way", "did": False, "detail": "That key isn't known."}
            elif is_field and not grab():
                ans = {"ok": False, "reason": "no_way", "did": False, "detail": "the box didn't take the focus"}
            elif not active():
                ans = {"ok": False, "reason": "user_active", "did": False, "detail": "The user came into that window. No key was sent."}
            else:
                before_val = _raw_text_of(obj) if is_field else None
                if _abandoned(job):
                    return given_up_out()
                _may_have_sent(job)
                if key.startswith("mod+"):
                    rp = _portal_ask({"id": 4, "do": "key", "key": key[4:]})
                else:
                    rp = _portal_ask({"id": 4, "do": "key", "key": key})
                accepted = bool(rp.get("ok"))
                time.sleep(0.12)
                if is_field:
                    cur = _resolve(old["id"])
                    after_val = _raw_text_of(cur) if cur is not None else before_val
                else:
                    after_val = None
                changed = before_val is not None and after_val is not None and after_val != before_val
                text_key = key in ("enter", "backspace", "delete", "space", "mod+a", "mod+l") or len(key) == 1
                did = bool(accepted and changed) if (text_key and is_field) else bool(accepted)
                ans = {"ok": bool(accepted), "did": did, "value": _shown_of(cur, after_val) if is_field else after_val, "detail": (("sent, not seen" if not (text_key and is_field and changed) else "") if accepted else (rp.get("detail") or "The key wasn't sent."))}
        else:
            ans = {"ok": False, "reason": "no_way", "did": False, "detail": "Only keyboard steps are available with the front way on GNOME."}
    except Exception as e:
        ans = {"ok": False, "reason": "failed", "did": False, "detail": str(e)[:100]}
    out = _answer(job, ans, base)
    out["frontStayed"] = False
    out["gaveBack"] = bool(_state(wnode, "ACTIVE"))
    return out


def _centre(win, old):
    fr = _frame_of(win)
    p = old.get("place") or [0, 0, 0, 0]
    return int(fr[0] + p[0] + p[2] / 2), int(fr[1] + p[1] + p[3] / 2)


def _key_of(key):
    k = clean(key)
    if not k:
        return None
    parts = k.split("+")
    names = [MODS.get(p, "ctrl" if p == "mod" else p) for p in parts]
    table = {"enter": "Return", "escape": "Escape", "tab": "Tab", "up": "Up", "down": "Down", "left": "Left", "right": "Right", "pageup": "Prior", "pagedown": "Next", "home": "Home", "end": "End", "backspace": "BackSpace", "delete": "Delete", "space": "space"}
    return "+".join(table.get(n, n) for n in names)


def _window_pid(w):
    tok = str(w.get("window") or "")
    parts = tok.split(":")
    if len(parts) >= 3 and parts[1].isdigit():
        return int(parts[1])
    return 0


def _window_program_matches(w, names):
    prog = clean(w.get("program") or "")
    return any(prog == n or prog.startswith(n) for n in names)


def _window_in_session(w, sid):
    """A window whose process belongs to the started program's session.

    open starts the program with start_new_session=True, so it leads its own
    session; a child it forks (a browser's window process, a launcher's real
    program) still has os.getsid(pid) == the started process's pid.
    """
    if not sid:
        return False
    pid = _window_pid(w)
    if not pid:
        return False
    try:
        return os.getsid(pid) == sid
    except Exception:
        return False


def _front_now(disp):
    """Which window has the user's keyboard right now: (measured, key).

    Hyprland names the active window (hyprctl activewindow -j): key is its
    address. GNOME marks the active window with the AT-SPI state ACTIVE: key is
    that window's token ("a:pid:j"). "" means the display answered and no
    window has it. measured is False when this display gives us no way to look,
    or the look failed; key is None then.
    """
    if disp == "hyprland":
        try:
            r = subprocess.run(["hyprctl", "activewindow", "-j"], capture_output=True, text=True, timeout=3)
            if r.returncode != 0:
                return False, None
            act = json.loads(r.stdout or "{}") or {}
            if not isinstance(act, dict):
                return False, None
            return True, str(act.get("address") or "")
        except Exception:
            return False, None
    if disp == "gnome":
        try:
            _Atspi, desk = atspi_desktop()
            for i in range(desk.get_child_count()):
                app = desk.get_child_at_index(i)
                try:
                    pid = int(app.get_process_id())
                except Exception:
                    pid = 0
                for j in range(app.get_child_count()):
                    w = app.get_child_at_index(j)
                    if _role_name(w) in ("frame", "window", "dialog") and _state(w, "ACTIVE"):
                        return True, "a:%d:%d" % (pid, j)
        except Exception:
            return False, None
        return True, ""
    return False, None


def _new_window_in_front(disp, now, key, before, mine):
    """Is the window in front now a new window of the program that was opened?"""
    if not key:
        return False
    before_ids = {w["window"] for w in before}
    before_titles = {w["window"]: clean(w.get("title")) for w in before}
    for w in now:
        tok = str(w.get("window") or "")
        hit = tok == key if disp == "gnome" else tok.split(":")[-1] == key
        if not hit:
            continue
        new = tok not in before_ids
        if not new and disp == "gnome" and before_titles.get(tok) != clean(w.get("title")):
            new = True  # the same AT-SPI slot now holds another window
        return bool(new and mine(w))
    return False


def open_program(job):
    program = str(job.get("program") or "").strip()
    if not program:
        return {"ok": False, "reason": "failed", "detail": "No program was named."}
    before = list_windows()
    before_ids = {w["window"] for w in before}
    disp = status()["display"]
    began = _in_front() if disp == "x11" else None
    # Where the front can be read before and while the program opens: X11's
    # stacking and focus, Hyprland's active window, GNOME's state ACTIVE.
    front_seen, front_at = (False, None)
    if disp in ("hyprland", "gnome"):
        front_seen, front_at = _front_now(disp)
    cmd = _command_for(program)
    if not cmd:
        return {"ok": False, "reason": "failed", "detail": "No program named %s is installed." % program}
    args = list(job.get("args") or []) + ([str(job["target"])] if job.get("target") else [])
    env = dict(os.environ)
    env["DESKTOP_STARTUP_ID"] = ""
    env["ACCESSIBILITY_ENABLED"] = "1"
    env.pop("WAYLAND_DISPLAY", None) if status()["display"] == "x11" else None
    env["GDK_BACKEND"] = "x11" if status()["display"] == "x11" else env.get("GDK_BACKEND", "")
    try:
        proc = subprocess.Popen(cmd + args, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    except Exception as e:
        return {"ok": False, "reason": "failed", "detail": "The program didn't start: %s" % str(e)[:100]}
    wait_ms = max(500, min(int(job.get("waitMs") or 15000), 45000))
    end = time.monotonic() + wait_ms / 1000.0
    name = clean(os.path.basename(program))
    names = {name} | set(_OPEN_ALIASES.get(name, ()))
    sid = proc.pid

    mine_cache = {}

    def mine(w):
        wid = _x_window_id(w["window"]) if isinstance(w, dict) else int(w)
        if began and wid == began:
            return False
        ww = w if isinstance(w, dict) else mine_cache.get(wid)
        if ww is None:
            try:
                ww = next((x for x in list_windows() if _x_window_id(x["window"]) == wid), None)
            except Exception:
                ww = None
            if ww is None:
                return False
            mine_cache[wid] = ww
        return _window_program_matches(ww, names) or _window_in_session(ww, sid)

    found = None
    guard = None
    if disp == "x11" and began is not None:
        guard = _FrontGuard(job, began, mine)
        job["_guard"] = guard
    took = False
    try:
        while time.monotonic() < end:
            now = list_windows()
            new = [w for w in now if w["window"] not in before_ids and mine(w)]
            if new:
                found = (new[0], True)
                break
            if front_seen and _new_window_in_front(disp, now, _front_now(disp)[1], before, mine):
                took = True
            if _abandoned(job):
                break
            time.sleep(0.25)
        # A program may come to the front only a moment after its window is there.
        if front_seen and not took and found is not None:
            watch_end = time.monotonic() + 1.0
            while time.monotonic() < watch_end:
                if _abandoned(job):
                    break
                now = list_windows()
                if _new_window_in_front(disp, now, _front_now(disp)[1], before, mine):
                    took = True
                    break
                time.sleep(0.1)
    finally:
        if guard:
            guard.end(1.0)
    if found is None:
        now = list_windows()
        cand = [w for w in now if _window_program_matches(w, names)]
        if cand:
            found = (cand[0], False)
    if found is None:
        return {"ok": False, "reason": "window_closed", "detail": "The program started, but no window of it appeared."}
    w, started = found
    if disp in ("hyprland", "gnome"):
        if not front_seen:
            return {"ok": True, "window": w["window"], "started": started, "frontStayed": None,
                    "detail": "The new window is there, but this display gives SkyWake no way to see which window is in front, so frontStayed is unknown."}
        if not took:
            return {"ok": True, "window": w["window"], "started": started, "frontStayed": True}
        # The new window took the front. Hyprland can put the user's own window
        # above it again; GNOME on Wayland gives no program that power.
        gave_back = False
        if disp == "hyprland" and front_at and not _abandoned(job):
            try:
                subprocess.run(["hyprctl", "dispatch", "focuswindow", "address:%s" % front_at], capture_output=True, text=True, timeout=3)
            except Exception:
                pass
            try_end = time.monotonic() + 0.5
            while time.monotonic() < try_end:
                ok_look, active = _front_now("hyprland")
                if ok_look and active == front_at:
                    gave_back = True
                    break
                time.sleep(0.05)
        out = {"ok": True, "window": w["window"], "started": started, "frontStayed": False}
        if not gave_back:
            out["detail"] = ("The new window came to the front; GNOME doesn't let another program give the front back."
                             if disp == "gnome" else "The new window came to the front and couldn't be given back.")
        return out
    front_stayed = not (guard.jumped if guard else False)
    return {"ok": True, "window": w["window"], "started": started, "frontStayed": front_stayed}


def _app_dirs():
    """Every folder Linux keeps .desktop files in: the user's own first, then the
    system's, then the Flatpak and Snap exports."""
    home = os.path.expanduser("~")
    return [
        os.path.join(home, ".local/share/applications"),
        "/usr/share/applications",
        "/usr/local/share/applications",
        "/var/lib/flatpak/exports/share/applications",
        os.path.join(home, ".local/share/flatpak/exports/share/applications"),
        "/var/lib/snapd/desktop/applications",
    ]


def _command_for(program):
    """The command that starts `program`.

    A .desktop file counts when its file name or its Name= line (also a
    localized Name[xx]=) is the program, else a command of that name on PATH.
    Exec= is read with shlex, so a quoted path with a space stays one command,
    and the field codes (%U, %F, %i, ...) are dropped.
    """
    p = clean(program)
    if not p:
        return None
    for d in _app_dirs():
        try:
            files = sorted(os.listdir(d))
        except Exception:
            continue
        for f in files:
            if not f.endswith(".desktop"):
                continue
            try:
                with open(os.path.join(d, f), "r", errors="replace") as fh:
                    lines = fh.read().splitlines()
            except Exception:
                continue
            shown = [clean(line[5:]) for line in lines if line.startswith("Name=")]
            shown += [clean(line.split("=", 1)[1]) for line in lines if line.startswith("Name[") and "=" in line]
            if clean(f[:-8]) != p and p not in shown:
                continue
            for line in lines:
                if line.startswith("Exec="):
                    try:
                        parts = shlex.split(line[5:].strip())
                    except Exception:
                        parts = line[5:].strip().split()
                    parts = [x for x in parts if x and not x.startswith("%")]
                    if parts:
                        return parts
    exe = shutil.which(program)
    return [exe] if exe else None


def _job_timeout(job):
    """How long the helper waits for one job: timeoutMs as the core gave it, else
    the default of 12 s. An open without timeoutMs gets at least its own waitMs
    plus a moment for the window to show, so a slow start is not cut off."""
    try:
        timeout_ms = int(job.get("timeoutMs") or 0)
    except Exception:
        timeout_ms = 0
    if timeout_ms > 0:
        return timeout_ms
    if job.get("mode") == "open":
        try:
            return max(12000, min(45000, int(job.get("waitMs") or 15000) + 3000))
        except Exception:
            return 18000
    return 12000


def _serve(job):
    """Run one job, and never hold the helper past its budget.

    The answer comes at the latest one second before `timeoutMs` (docs/skywake.md,
    "How the core talks to a helper"). The job runs on a worker thread; when the
    deadline passes, the helper answers at once and reads the next job, while
    the abandoned worker may not send anything more: it checks `_abandoned`
    before every key, click, scroll or pointer flight.
    """
    if not isinstance(job, dict):
        return {"v": 2, "id": None, "ok": False, "reason": "failed", "detail": "That isn't a job."}
    timeout_ms = _job_timeout(job)
    wait_s = max(0.25, (timeout_ms - 1000) / 1000.0)
    job["_deadline"] = time.monotonic() + wait_s
    box = {}
    done = threading.Event()

    def run():
        try:
            box["answer"] = handle(job)
        except Exception as e:
            box["answer"] = {"v": 2, "id": job.get("id") if isinstance(job, dict) else None, "ok": False, "reason": "failed", "detail": "SkyWake stumbled: %s" % str(e)[:160]}
        finally:
            d = getattr(_DPY, "conn", None)
            if d is not None:
                try:
                    d.close()
                except Exception:
                    pass
                _DPY.conn = None
            done.set()

    threading.Thread(target=run, daemon=True).start()
    if done.wait(wait_s):
        answer = box.get("answer") or {"v": 2, "id": job.get("id"), "ok": False, "reason": "failed", "detail": "SkyWake gave no answer."}
    else:
        job["_abandoned"] = True
        mode = job.get("mode")
        win = _win_of(job) if mode in ("look", "step") else None
        detail = _took_too_long_say(win) if mode in ("look", "step") else "SkyWake took too long to answer this job."
        answer = {"v": 2, "id": job.get("id"), "ok": False, "reason": "failed", "detail": detail}
    # A failed readback or an abandoned worker may already have typed a prefix.
    if job.get("mode") == "step" and job.get("do") == "type":
        answer["letters"] = job.get("_letters", 0)
    return answer


def main():
    _a11y_prepare()
    animations_on()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            job = json.loads(line)
        except Exception:
            reply({"v": 2, "id": None, "ok": False, "reason": "failed", "detail": "That isn't a JSON line."})
            continue
        try:
            reply(_serve(job))
        except Exception as e:
            reply({"v": 2, "id": job.get("id") if isinstance(job, dict) else None, "ok": False, "reason": "failed", "detail": "SkyWake stumbled: %s" % str(e)[:160]})
    try:
        _portal_close()
    except Exception:
        pass
    try:
        _OVERLAY.hide()
    except Exception:
        pass
    if _OWN is not None:
        _OWN.close()


if __name__ == "__main__":
    main()
