// SkyWake 2.0 Windows isolated embedded-view adapter (C# 5 for PowerShell 5.1).
// Exposes only the approved document and its own controls. Everything outside
// the document -- foreign windows, the IDE around it, terminals, the desktop --
// is denied. It never launches a program and never reads beyond the document.
// Adaptive sources: opensky/controls/windows-helper.cs (MIT),
// cua-driver/windows/* (MIT). See LICENSES.txt.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

namespace SkyWake
{
  public static class Json
  {
    public static object Parse(string text)
    {
      int i = 0;
      return Value(text ?? "", ref i);
    }
    static void Skip(string s, ref int i)
    {
      while (i < s.Length && (s[i] == ' ' || s[i] == '\t' || s[i] == '\r' || s[i] == '\n')) i++;
    }
    static object Value(string s, ref int i)
    {
      Skip(s, ref i);
      if (i >= s.Length) throw new FormatException("empty json");
      char c = s[i];
      if (c == '{')
      {
        i++;
        Dictionary<string, object> o = new Dictionary<string, object>();
        Skip(s, ref i);
        if (i < s.Length && s[i] == '}') { i++; return o; }
        while (true)
        {
          Skip(s, ref i);
          if (i >= s.Length || s[i] != '"') throw new FormatException("key");
          string k = Str(s, ref i);
          Skip(s, ref i);
          if (i >= s.Length || s[i] != ':') throw new FormatException("colon");
          i++;
          o[k] = Value(s, ref i);
          Skip(s, ref i);
          if (i >= s.Length) throw new FormatException("object");
          if (s[i] == ',') { i++; continue; }
          if (s[i] == '}') { i++; return o; }
          throw new FormatException("object sep");
        }
      }
      if (c == '[')
      {
        i++;
        List<object> a = new List<object>();
        Skip(s, ref i);
        if (i < s.Length && s[i] == ']') { i++; return a; }
        while (true)
        {
          a.Add(Value(s, ref i));
          Skip(s, ref i);
          if (i >= s.Length) throw new FormatException("array");
          if (s[i] == ',') { i++; continue; }
          if (s[i] == ']') { i++; return a; }
          throw new FormatException("array sep");
        }
      }
      if (c == '"') return Str(s, ref i);
      if (string.CompareOrdinal(s, i, "true", 0, 4) == 0) { i += 4; return true; }
      if (string.CompareOrdinal(s, i, "false", 0, 5) == 0) { i += 5; return false; }
      if (string.CompareOrdinal(s, i, "null", 0, 4) == 0) { i += 4; return null; }
      int st = i;
      while (i < s.Length && "-+0123456789.eE".IndexOf(s[i]) >= 0) i++;
      if (i == st) throw new FormatException("value");
      double d = double.Parse(s.Substring(st, i - st), CultureInfo.InvariantCulture);
      if (Math.Floor(d) == d && d >= int.MinValue && d <= int.MaxValue) return (int)d;
      return d;
    }
    static string Str(string s, ref int i)
    {
      i++;
      StringBuilder b = new StringBuilder();
      while (i < s.Length)
      {
        char c = s[i++];
        if (c == '"') return b.ToString();
        if (c != '\\') { b.Append(c); continue; }
        if (i >= s.Length) throw new FormatException("escape");
        char e = s[i++];
        if (e == '"' || e == '\\' || e == '/') b.Append(e);
        else if (e == 'b') b.Append('\b');
        else if (e == 'f') b.Append('\f');
        else if (e == 'n') b.Append('\n');
        else if (e == 'r') b.Append('\r');
        else if (e == 't') b.Append('\t');
        else if (e == 'u')
        {
          if (i + 4 > s.Length) throw new FormatException("unicode");
          b.Append((char)int.Parse(s.Substring(i, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture));
          i += 4;
        }
        else throw new FormatException("escape char");
      }
      throw new FormatException("string");
    }
    public static string Stringify(object v)
    {
      StringBuilder b = new StringBuilder();
      Write(b, v);
      return b.ToString();
    }
    static void Esc(StringBuilder b, string s)
    {
      b.Append('"');
      foreach (char c in (s ?? ""))
      {
        if (c == '"') b.Append("\\\"");
        else if (c == '\\') b.Append("\\\\");
        else if (c == '\n') b.Append("\\n");
        else if (c == '\r') b.Append("\\r");
        else if (c == '\t') b.Append("\\t");
        else if (c < 0x20 || c > 0x7E) b.Append("\\u" + ((int)c).ToString("x4", CultureInfo.InvariantCulture));
        else b.Append(c);
      }
      b.Append('"');
    }
    static void Write(StringBuilder b, object v)
    {
      if (v == null) { b.Append("null"); return; }
      if (v is string) { Esc(b, (string)v); return; }
      if (v is bool) { b.Append((bool)v ? "true" : "false"); return; }
      if (v is int) { b.Append(((int)v).ToString(CultureInfo.InvariantCulture)); return; }
      if (v is long) { b.Append(((long)v).ToString(CultureInfo.InvariantCulture)); return; }
      if (v is double) { b.Append(((double)v).ToString("R", CultureInfo.InvariantCulture)); return; }
      IDictionary<string, object> o = v as IDictionary<string, object>;
      if (o != null)
      {
        b.Append('{');
        bool first = true;
        foreach (KeyValuePair<string, object> kv in o)
        {
          if (!first) b.Append(',');
          first = false;
          Esc(b, kv.Key);
          b.Append(':');
          Write(b, kv.Value);
        }
        b.Append('}');
        return;
      }
      System.Collections.IEnumerable en = v as System.Collections.IEnumerable;
      if (en != null)
      {
        b.Append('[');
        bool first = true;
        foreach (object x in en)
        {
          if (!first) b.Append(',');
          first = false;
          Write(b, x);
        }
        b.Append(']');
        return;
      }
      Esc(b, Convert.ToString(v, CultureInfo.InvariantCulture));
    }
  }

  static class Native
  {
    public delegate bool EnumProc(IntPtr h, IntPtr l);
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc p, IntPtr l);
    [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, EnumProc p, IntPtr l);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder sb, int max);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLengthW(IntPtr h);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder sb, int max);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("oleacc.dll")] public static extern int AccessibleObjectFromWindow(IntPtr h, uint id, ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object o);
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] public static extern bool ScreenToClient(IntPtr h, ref POINT p);
    [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
    const uint GaRootOwner = 3;
    public static IntPtr RootOwner(IntPtr h) { return GetAncestor(h, GaRootOwner); }
    public static string Title(IntPtr h)
    {
      int len = GetWindowTextLengthW(h);
      if (len <= 0) return "";
      StringBuilder sb = new StringBuilder(len + 2);
      GetWindowTextW(h, sb, sb.Capacity);
      return sb.ToString();
    }
    public static string ClassOf(IntPtr h)
    {
      StringBuilder sb = new StringBuilder(256);
      int n = GetClassNameW(h, sb, sb.Capacity);
      return n > 0 ? sb.ToString(0, n) : "";
    }
    public static bool Inside(IntPtr child, IntPtr container)
    {
      if (child == IntPtr.Zero || container == IntPtr.Zero || !IsWindow(child) || !IsWindow(container)) return false;
      IntPtr root = RootOwner(child);
      if (root != container) return false;
      Native.RECT cr; if (!GetWindowRect(container, out cr)) return false;
      Native.RECT r; if (!GetWindowRect(h, out r)) return false;
      int cx = (r.Left + r.Right) / 2, cy = (r.Top + r.Bottom) / 2;
      return cx >= cr.Left && cx <= cr.Right && cy >= cr.Top && cy <= cr.Bottom;
    }
    public static uint Id(IntPtr h) { uint p; GetWindowThreadProcessId(h, out p); return p; }
    public static void Dpi() { try { SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch {} }
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
  }

  static readonly Guid IID_IAccessible = new Guid("618736e0-3c3d-11cf-810c-00aa00389b71");
  const uint ObjIDClient = 0xFFFFFFFC;

  static IAccessible RootAccessible(IntPtr hwnd)
  {
    try
    {
      object got = null;
      if (Native.AccessibleObjectFromWindow(hwnd, ObjIDClient, ref IID_IAccessible, out got) != 0) return null;
      return got as IAccessible;
    }
    catch { return null; }
  }

  public class Embedded : IDisposable
  {
    readonly IntPtr document;
    readonly string name;
    readonly Native.RECT rect;
    readonly uint selfPid;
    bool disposed;

    public Embedded(IntPtr document, string name)
    {
      this.document = document;
      this.name = name ?? "";
      selfPid = (uint)Process.GetCurrentProcess().Id;
      rect = RectOf(document);
    }

    static Native.RECT RectOf(IntPtr h)
    {
      Native.RECT r = new Native.RECT();
      if (h != IntPtr.Zero && Native.IsWindow(h)) Native.GetWindowRect(h, out r);
      return r;
    }
    static bool DocumentGone(IntPtr h) { return h == IntPtr.Zero || !Native.IsWindow(h); }

    public string Handle(string line)
    {
      object id = null;
      try
      {
        Dictionary<string, object> job = Json.Parse(line) as Dictionary<string, object>;
        if (job == null) job = new Dictionary<string, object>();
        if (job.ContainsKey("id")) id = job["id"];
        string mode = Str(job, "mode");
        Dictionary<string, object> ans;
        if (mode == "status") ans = Status(id);
        else if (mode == "look") ans = Look(id, job);
        else if (mode == "step") ans = Step(id, job);
        else ans = Fail(id, "failed", "Unknown mode: " + mode);
        ans["v"] = 2; ans["id"] = id;
        if (!ans.ContainsKey("ok")) ans["ok"] = false;
        if (!ans.ContainsKey("reason")) ans["reason"] = null;
        if (!ans.ContainsKey("detail")) ans["detail"] = "";
        return Json.Stringify(ans);
      }
      catch (Exception ex) { return Json.Stringify(Fail(id, "failed", ex.Message)); }
    }

    static Dictionary<string, object> Obj(object v) { return v as Dictionary<string, object> ?? new Dictionary<string, object>(); }
    static string Str(Dictionary<string, object> o, string k, string fb = "")
    {
      object v;
      if (o != null && o.TryGetValue(k, out v) && v != null) return Convert.ToString(v, CultureInfo.InvariantCulture);
      return fb;
    }
    static int Int(Dictionary<string, object> o, string k, int fb = 0)
    {
      object v;
      if (o == null || !o.TryGetValue(k, out v) || v == null) return fb;
      if (v is int) return (int)v;
      if (v is double) return (int)(double)v;
      int n; return int.TryParse(Convert.ToString(v, CultureInfo.InvariantCulture), out n) ? n : fb;
    }
    static Dictionary<string, object> Base(object id, bool ok, string reason, string detail)
    {
      Dictionary<string, object> a = new Dictionary<string, object>();
      a["v"] = 2; a["id"] = id; a["ok"] = ok; a["reason"] = reason; a["detail"] = detail ?? "";
      return a;
    }
    static Dictionary<string, object> Fail(object id, string reason, string detail) { return Base(id, false, reason, detail); }
    static Dictionary<string, object> Ok(object id, string detail = "") { return Base(id, true, null, detail); }

    Dictionary<string, object> Status(object id)
    {
      Dictionary<string, object> a = Ok(id);
      a["display"] = "embedded";
      if (DocumentGone(document))
      {
        a["ready"] = false; a["ways"] = new List<object>();
        Dictionary<string, object> m = new Dictionary<string, object>();
        m["id"] = "document_closed"; m["say"] = "The approved document is closed."; m["fix"] = "Open the approved document and try again.";
        a["missing"] = new List<object> { m };
        return a;
      }
      a["ready"] = true; a["document"] = name; a["rect"] = RectList(rect);
      a["ways"] = new List<object> { "look", "click" };
      a["missing"] = new List<object>();
      return a;
    }

    static List<object> RectList(Native.RECT r) { return new List<object> { r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top }; }

    Dictionary<string, object> Look(object id, Dictionary<string, object> job)
    {
      if (DocumentGone(document)) return Fail(id, "window_closed", "The approved document is closed.");
      List<object> ctrls = new List<object>();
      try
      {
        AutomationElement root = AutomationElement.FromHandle(document);
        if (root == null) return Fail(id, "failed", "The document has no accessible tree.");
        CacheRequest cr = new CacheRequest();
        cr.Add(AutomationElement.NameProperty);
        cr.Add(AutomationElement.AutomationIdProperty);
        cr.Add(AutomationElement.ControlTypeProperty);
        cr.Add(AutomationElement.BoundingRectangleProperty);
        cr.Add(AutomationElement.IsOffscreenProperty);
        cr.Add(AutomationElement.IsEnabledProperty);
        cr.Add(AutomationElement.ProcessIdProperty);
        using (cr.Activate())
        {
          AutomationElementCollection found = root.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.IsOffscreenProperty, false));
          int idx = 0;
          foreach (AutomationElement el in found)
          {
            try
            {
              AutomationElement.AutomationElementInformation info = el.Cached;
              if (info.ProcessId == (int)selfPid) continue;
              Rect br = info.BoundingRectangle;
              if (double.IsNaN(br.Width) || double.IsNaN(br.Height) || br.Width < 1 || br.Height < 1) continue;
              Native.RECT wr = rect;
              int cx = (int)Math.Round(br.Left + br.Width / 2.0);
              int cy = (int)Math.Round(br.Top + br.Height / 2.0);
              if (cx < wr.Left || cx > wr.Right || cy < wr.Top || cy > wr.Bottom) continue; // outside the document
              string role = RoleOf(info.ControlType, false);
              if (role == null) continue;
              Dictionary<string, object> c = new Dictionary<string, object>();
              c["n"] = idx + 1; c["role"] = role; c["name"] = (info.Name ?? "").Trim(); c["key"] = (info.AutomationId ?? "").Trim();
              c["place"] = new List<object> { (int)Math.Round(br.Left - wr.Left), (int)Math.Round(br.Top - wr.Top), (int)Math.Round(br.Width), (int)Math.Round(br.Height) };
              c["on"] = info.IsEnabled; c["secret"] = info.IsPassword;
              ctrls.Add(c);
              idx++;
            }
            catch { }
          }
        }
      }
      catch { return Fail(id, "failed", "The document could not be read."); }
      Dictionary<string, object> a = Ok(id);
      a["window"] = WinInfo(document);
      a["controls"] = ctrls;
      a["document"] = name;
      return a;
    }

    static string RoleOf(ControlType ct, bool writable)
    {
      if (ct == ControlType.Button) return "button";
      if (ct == ControlType.Edit || ct == ControlType.Document) return writable ? "field" : "document";
      if (ct == ControlType.CheckBox) return "check";
      if (ct == ControlType.RadioButton) return "radio";
      if (ct == ControlType.List) return "list";
      if (ct == ControlType.ListItem || ct == ControlType.TreeItem) return "item";
      if (ct == ControlType.TabItem) return "tab";
      if (ct == ControlType.Text) return "text";
      if (ct == ControlType.Group || ct == ControlType.Pane || ct == ControlType.Window || ct == ControlType.Custom) return "group";
      return null;
    }

    Dictionary<string, object> WinInfo(IntPtr h)
    {
      uint pid; Native.GetWindowThreadProcessId(h, out pid);
      Native.RECT r; Native.GetWindowRect(h, out r);
      string prog = "";
      try { prog = Process.GetProcessById((int)pid).ProcessName; } catch { }
      Dictionary<string, object> w = new Dictionary<string, object>();
      w["window"] = Token(h, pid);
      w["program"] = prog; w["title"] = Native.Title(h);
      w["place"] = new List<object> { r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top };
      return w;
    }
    static string Token(IntPtr h, uint pid) { return "e:" + h.ToInt64().ToString(CultureInfo.InvariantCulture) + ":" + pid.ToString(CultureInfo.InvariantCulture); }

    Dictionary<string, object> Step(object id, Dictionary<string, object> job)
    {
      if (DocumentGone(document)) return Fail(id, "window_closed", "The approved document is closed.");
      string doWhat = Str(job, "do");
      if (doWhat == "fly") { Dictionary<string, object> f = Ok(id); f["did"] = false; return f; }
      if (doWhat != "click") return Fail(id, "no_way", "Only a click is supported in an embedded view.");
      int on = Int(job, "on", -1);
      // The look numbers are over the document's controls only; press only that control, inside the document.
      AutomationElement el = ControlElement(on);
      if (el == null) return Fail(id, "failed", "There is no control " + on + " in this document.");
      string role = RoleOf(el.Current.ControlType, false);
      if (!["button", "check", "radio", "link", "tab", "menu", "item"].Contains(role)) return Fail(id, "no_way", "That control cannot be pressed.");
      Rect br = el.Current.BoundingRectangle;
      if (double.IsNaN(br.Width) || double.IsNaN(br.Height) || br.Width < 1 || br.Height < 1) return Fail(id, "failed", "The control has no place.");
      Native.RECT wr = rect;
      int cx = (int)Math.Round(br.Left + br.Width / 2.0);
      int cy = (int)Math.Round(br.Top + br.Height / 2.0);
      if (cx < wr.Left || cx > wr.Right || cy < wr.Top || cy > wr.Bottom) return Fail(id, "failed", "That control lies outside the document.");
      // Real activation inside the approved document element; measure whether the press succeeded from UIA/OS state.
      bool dispatched = false;
      bool pressed = false;
      try
      {
        object pat;
        if (el.TryGetCurrentPattern(InvokePattern.Pattern, out pat))
        {
          dispatched = true;
          try { ((InvokePattern)pat).Invoke(); pressed = true; }
          catch { pressed = false; }
        }
      }
      catch { pressed = false; }
      Dictionary<string, object> res = Base(id, pressed, null, pressed ? "" : "The control did not answer a press.");
      res["did"] = pressed;      // measured, not fixed
      res["flew"] = false;       // an embedded click is not a flight
      res["dispatched"] = dispatched;
      res["released"] = true;    // a click completes; the button comes back up
      res["at"] = null;
      res["left"] = null;
      return res;
    }

    // The on-th visible control whose centre lies inside the approved document, in the same order as the look.
    AutomationElement ControlElement(int on)
    {
      if (on < 1) return null;
      try
      {
        AutomationElement root = AutomationElement.FromHandle(document);
        if (root == null) return null;
        CacheRequest cr = new CacheRequest();
        cr.Add(AutomationElement.NameProperty);
        cr.Add(AutomationElement.ControlTypeProperty);
        cr.Add(AutomationElement.BoundingRectangleProperty);
        cr.Add(AutomationElement.IsOffscreenProperty);
        cr.Add(AutomationElement.ProcessIdProperty);
        using (cr.Activate())
        {
          AutomationElementCollection found = root.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.IsOffscreenProperty, false));
          int idx = 0;
          foreach (AutomationElement el in found)
          {
            try
            {
              AutomationElement.AutomationElementInformation info = el.Cached;
              if (info.ProcessId == (int)selfPid) continue;
              Rect br = info.BoundingRectangle;
              if (double.IsNaN(br.Width) || double.IsNaN(br.Height) || br.Width < 1 || br.Height < 1) continue;
              Native.RECT wr = rect;
              int cx = (int)Math.Round(br.Left + br.Width / 2.0);
              int cy = (int)Math.Round(br.Top + br.Height / 2.0);
              if (cx < wr.Left || cx > wr.Right || cy < wr.Top || cy > wr.Bottom) continue;
              string role = RoleOf(info.ControlType, false);
              if (role == null) continue;
              idx++;
              if (idx == on) return el;
            }
            catch { }
          }
        }
      }
      catch { return null; }
      return null;
    }

    static Dictionary<string, object> ControlByNumber(int on)
    {
      if (on < 1) return null;
      // Re-run the look to get current numbered controls over the document.
      List<object> ctrls = new List<object>();
      try
      {
        AutomationElement root = AutomationElement.FromHandle(document);
        if (root == null) return null;
        CacheRequest cr = new CacheRequest();
        cr.Add(AutomationElement.NameProperty);
        cr.Add(AutomationElement.ControlTypeProperty);
        cr.Add(AutomationElement.BoundingRectangleProperty);
        cr.Add(AutomationElement.IsOffscreenProperty);
        cr.Add(AutomationElement.ProcessIdProperty);
        using (cr.Activate())
        {
          AutomationElementCollection found = root.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.IsOffscreenProperty, false));
          int idx = 0;
          foreach (AutomationElement el in found)
          {
            try
            {
              AutomationElement.AutomationElementInformation info = el.Cached;
              if (info.ProcessId == (int)selfPid) continue;
              Rect br = info.BoundingRectangle;
              if (double.IsNaN(br.Width) || double.IsNaN(br.Height) || br.Width < 1 || br.Height < 1) continue;
              Native.RECT wr = rect;
              int cx = (int)Math.Round(br.Left + br.Width / 2.0);
              int cy = (int)Math.Round(br.Top + br.Height / 2.0);
              if (cx < wr.Left || cx > wr.Right || cy < wr.Top || cy > wr.Bottom) continue;
              string role = RoleOf(info.ControlType, false);
              if (role == null) continue;
              idx++;
              if (idx == on)
              {
                Dictionary<string, object> c = new Dictionary<string, object>();
                c["role"] = role; c["name"] = (info.Name ?? "").Trim();
                c["place"] = new List<object> { (int)Math.Round(br.Left - wr.Left), (int)Math.Round(br.Top - wr.Top), (int)Math.Round(br.Width), (int)Math.Round(br.Height) };
                return c;
              }
            }
            catch { }
          }
        }
      }
      catch { return null; }
      return null;
    }

    static List<object> Arr(object v) { return v as List<object> ?? new List<object>(); }

    public void Dispose()
    {
      disposed = true;
    }
  }
}
