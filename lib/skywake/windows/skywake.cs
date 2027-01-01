// SkyWake 2.0 Windows hands (C# 5 for Windows PowerShell 5.1).
// Adaptive sources and licences:
//   - opensky/controls/windows-helper.cs: MIT, Copyright (c) 2026 Saad Kamal and Opensky contributors
//   - cua-driver/windows/: MIT, Copyright (c) 2026 Cua AI, Inc.
//   - nimwing/overlay.py: MIT, Copyright (c) 2026 Freefall contributors
//   - localdive: Apache-2.0 (way "front" wake activation)
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using Point = System.Drawing.Point;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Automation.Text;
using Accessibility;
using Microsoft.Win32;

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
    public delegate IntPtr WndProc(IntPtr h, uint msg, IntPtr w, IntPtr l);
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] public struct SIZE { public int cx, cy; }
    [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize, dwTime; }
    [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTUNION u; }
    [StructLayout(LayoutKind.Sequential)] public struct TOKEN_ELEVATION { public int TokenIsElevated; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct STARTUPINFO
    {
      public int cb; public string lpReserved, lpDesktop, lpTitle; public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
      public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential)] public struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
    [StructLayout(LayoutKind.Sequential)] public struct BLENDFUNCTION { public byte BlendOp, BlendFlags, SourceConstantAlpha, AlphaFormat; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct WNDCLASSEX
    {
      public int cbSize; public uint style; public WndProc lpfnWndProc; public int cbClsExtra, cbWndExtra;
      public IntPtr hInstance, hIcon, hCursor, hbrBackground; public string lpszMenuName, lpszClassName; public IntPtr hIconSm;
    }
    [StructLayout(LayoutKind.Sequential)] public struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam, lParam; public uint time; public POINT pt; }

    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc p, IntPtr l);
    [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, EnumProc p, IntPtr l);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsHungAppWindow(IntPtr h);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder sb, int max);
    [DllImport("user32.dll")] public static extern int GetWindowTextLengthW(IntPtr h);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
    [DllImport("user32.dll")] public static extern IntPtr GetLastActivePopup(IntPtr h);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] public delegate uint PowerCall(IntPtr context, uint type, IntPtr setting);
    [StructLayout(LayoutKind.Sequential)] public struct PowerNote { public PowerCall call; public IntPtr context; }
    [DllImport("powrprof.dll")] public static extern uint PowerSettingRegisterNotification(ref Guid setting, uint flags, ref PowerNote to, out IntPtr handle);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] public static extern void NotifyWinEvent(uint what, IntPtr h, int part, int child);
    [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
    [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int idx);
    [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr h, int idx, int value);
    [DllImport("user32.dll")] public static extern bool SetLayeredWindowAttributes(IntPtr h, uint key, byte alpha, uint flags);
    [DllImport("user32.dll")] public static extern bool GetLayeredWindowAttributes(IntPtr h, out uint key, out byte alpha, out uint flags);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
    [DllImport("user32.dll")] public static extern bool ScreenToClient(IntPtr h, ref POINT p);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder sb, int max);
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
    [DllImport("user32.dll")] public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool GetUserObjectInformationW(IntPtr h, int idx, StringBuilder sb, int len, out int needed);
    [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr h);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool SystemParametersInfoW(uint action, uint param, out bool value, uint winIni);
    [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint count, INPUT[] inputs, int size);
    [DllImport("oleacc.dll")] public static extern int AccessibleObjectFromWindow(IntPtr h, uint id, ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object o);
    [DllImport("oleacc.dll")] public static extern int AccessibleChildren(IAccessible c, int start, int n, [Out] object[] kids, out int got);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
    [DllImport("user32.dll")] public static extern IntPtr SetTimer(IntPtr h, IntPtr id, uint ms, IntPtr proc);
    [DllImport("user32.dll")] public static extern bool KillTimer(IntPtr h, IntPtr id);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessageTimeoutW(IntPtr h, uint msg, IntPtr w, IntPtr l, uint flags, uint timeout, out IntPtr result);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessageTimeoutW(IntPtr h, uint msg, IntPtr w, string l, uint flags, uint timeout, out IntPtr result);
    [DllImport("user32.dll")] public static extern IntPtr SendMessageW(IntPtr h, uint msg, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] public static extern bool GetMessageW(out MSG msg, IntPtr h, uint min, uint max);
    [DllImport("user32.dll")] public static extern bool TranslateMessage(ref MSG msg);
    [DllImport("user32.dll")] public static extern IntPtr DispatchMessageW(ref MSG msg);
    [DllImport("user32.dll")] public static extern void PostQuitMessage(int code);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern ushort RegisterClassExW(ref WNDCLASSEX wc);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool UnregisterClassW(string name, IntPtr inst);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr CreateWindowExW(uint ex, string cls, string title, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);
    [DllImport("user32.dll")] public static extern bool DestroyWindow(IntPtr h);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr DefWindowProcW(IntPtr h, uint msg, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] public static extern bool UpdateLayeredWindow(IntPtr h, IntPtr dstDc, ref POINT dst, ref SIZE size, IntPtr srcDc, ref POINT src, int key, ref BLENDFUNCTION blend, uint flags);
    [DllImport("gdi32.dll")] public static extern IntPtr CreateCompatibleDC(IntPtr dc);
    [DllImport("gdi32.dll")] public static extern IntPtr SelectObject(IntPtr dc, IntPtr obj);
    [DllImport("gdi32.dll")] public static extern bool DeleteObject(IntPtr obj);
    [DllImport("gdi32.dll")] public static extern bool DeleteDC(IntPtr dc);
    [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int value, int size);
    [DllImport("kernel32.dll")] public static extern uint GetTickCount();
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr GetModuleHandleW(string name);
    [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
    [DllImport("advapi32.dll", SetLastError = true)] public static extern bool OpenProcessToken(IntPtr p, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)] public static extern bool GetTokenInformation(IntPtr t, int cls, out TOKEN_ELEVATION e, int len, out int needed);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);

    public static void Dpi() { try { SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch {} }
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
    public static bool Cloaked(IntPtr h)
    {
      int c = 0;
      try { return DwmGetWindowAttribute(h, 14, out c, 4) == 0 && c != 0; } catch { return false; }
    }
    public static uint IdleMs()
    {
      LASTINPUTINFO i = new LASTINPUTINFO();
      i.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
      if (!GetLastInputInfo(ref i)) return 0;
      return unchecked((uint)GetTickCount() - i.dwTime);
    }
    public static bool Locked()
    {
      IntPtr d = OpenInputDesktop(0, false, 0x0100);
      if (d == IntPtr.Zero) return true;
      try
      {
        StringBuilder sb = new StringBuilder(128);
        int n;
        if (!GetUserObjectInformationW(d, 2, sb, sb.Capacity, out n)) return true;
        return !string.Equals(sb.ToString(), "Default", StringComparison.OrdinalIgnoreCase);
      }
      finally { CloseDesktop(d); }
    }
    public static bool Elevated(uint pid)
    {
      IntPtr p = OpenProcess(0x1000, false, pid);
      if (p == IntPtr.Zero) return false;
      try
      {
        IntPtr t;
        if (!OpenProcessToken(p, 0x0008, out t)) return false;
        try
        {
          TOKEN_ELEVATION e; int n;
          if (!GetTokenInformation(t, 20, out e, Marshal.SizeOf(typeof(TOKEN_ELEVATION)), out n)) return false;
          return e.TokenIsElevated != 0;
        }
        finally { CloseHandle(t); }
      }
      finally { CloseHandle(p); }
    }
    public static void Activate(IntPtr h)
    {
      if (h == IntPtr.Zero || !IsWindow(h)) return;
      if (IsIconic(h)) ShowWindow(h, 9);
      IntPtr fg = GetForegroundWindow();
      if (fg == h) return;
      uint fp; uint ft = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out fp) : 0;
      uint ct = GetCurrentThreadId();
      bool att = false;
      try
      {
        if (ft != 0 && ft != ct) att = AttachThreadInput(ct, ft, true);
        BringWindowToTop(h);
        SetForegroundWindow(h);
      }
      finally { if (att) AttachThreadInput(ct, ft, false); }
    }
    public static bool Send(IntPtr h, uint msg, IntPtr w, IntPtr l, uint ms)
    {
      IntPtr r;
      return SendMessageTimeoutW(h, msg, w, l, 0x0002, ms, out r) != IntPtr.Zero;
    }
    public static bool Send(IntPtr h, uint msg, IntPtr w, string l, uint ms)
    {
      IntPtr r;
      return SendMessageTimeoutW(h, msg, w, l, 0x0002, ms, out r) != IntPtr.Zero;
    }
    public static int LP(int lo, int hi) { return unchecked((int)((hi << 16) | (lo & 0xFFFF))); }
  }

  [ComImport]
  [Guid("2e941141-7f97-4756-ba1d-9decde894a3d")]
  [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IApplicationActivationManager
  {
    [PreserveSig]
    int ActivateApplication([In, MarshalAs(UnmanagedType.LPWStr)] string appUserModelId, [In, MarshalAs(UnmanagedType.LPWStr)] string arguments, [In] int options, [Out] out uint processId);
    [PreserveSig]
    int ActivateForFile([In, MarshalAs(UnmanagedType.LPWStr)] string appUserModelId, [In] IntPtr itemArray, [In, MarshalAs(UnmanagedType.LPWStr)] string verb, [Out] out uint processId);
    [PreserveSig]
    int ActivateForProtocol([In, MarshalAs(UnmanagedType.LPWStr)] string appUserModelId, [In] IntPtr itemArray, [Out] out uint processId);
  }

  [ComImport]
  [Guid("45BA127D-10A8-46EA-8AB7-56EA9078943C")]
  class ApplicationActivationManager
  {
  }

  public class Helper : IDisposable
  {
    readonly uint selfPid;
    readonly List<IntPtr> minimized = new List<IntPtr>();
    readonly PointerHost pointer;
    readonly bool ownElevated;
    IntPtr matchHwnd = IntPtr.Zero;
    int ownTypedCount = 0;   // how many letters of the current line OwnType has sent (SW20-01)

    // A timed-out UI Automation worker can outlive its step. Keep its count
    // with that step, even when the helper has already started the next one.
    sealed class TypeProgress
    {
      public volatile int letters;
      // The other helpers count Unicode code points. Windows delivers UTF-16 units.
      public void Sent(string text, int index)
      {
        if (index == 0 || !Char.IsSurrogatePair(text, index - 1)) letters++;
      }
    }
    TypeProgress progress;

    static void HandOver(TypeProgress progress, string text, string want, Action<string> put)
    {
      // The provider can accept the text and then throw or time out.
      // Count only the new text, never an old value prepended for append.
      int count = text.Length;
      for (int i = 0; i + 1 < text.Length; i++)
        if (Char.IsSurrogatePair(text, i)) count--;
      progress.letters += count;
      put(want);
    }

    public Helper()
    {
      Native.Dpi();
      selfPid = (uint)Process.GetCurrentProcess().Id;
      ownElevated = Native.Elevated(selfPid);
      pointer = new PointerHost();
    }

    public void Dispose()
    {
      try { pointer.Dispose(); } catch {}
      foreach (IntPtr h in minimized)
      {
        try { if (Native.IsWindow(h) && Native.GetForegroundWindow() != h) Native.ShowWindow(h, 7); } catch {}
      }
      minimized.Clear();
    }

    static Dictionary<string, object> Obj(object v) { return v as Dictionary<string, object> ?? new Dictionary<string, object>(); }
    static List<object> Arr(object v) { return v as List<object> ?? new List<object>(); }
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
    static bool Flag(Dictionary<string, object> o, string k, bool fb = false)
    {
      object v;
      if (o == null || !o.TryGetValue(k, out v) || v == null) return fb;
      return v is bool ? (bool)v : fb;
    }
    static Dictionary<string, object> Base(object id, bool ok, string reason, string detail)
    {
      Dictionary<string, object> a = new Dictionary<string, object>();
      a["v"] = 2; a["id"] = id; a["ok"] = ok; a["reason"] = reason; a["detail"] = detail ?? "";
      return a;
    }
    static Dictionary<string, object> Fail(object id, string reason, string detail) { return Base(id, false, reason, detail); }
    static Dictionary<string, object> Ok(object id, string detail = "") { return Base(id, true, null, detail); }

    public string Handle(string line)
    {
      object id = null;
      try
      {
        Dictionary<string, object> job = Obj(Json.Parse(line));
        if (job.ContainsKey("id")) id = job["id"];
        stepDeadline = DateTime.MaxValue;
        string mode = Str(job, "mode");
        Dictionary<string, object> ans;
        if (mode == "status") ans = Status(id);
        else if (mode == "windows") ans = Windows(id);
        else if (mode == "look") ans = Look(id, job);
        else if (mode == "step" && Str(job, "do").ToLowerInvariant() == "type")
        {
          progress = new TypeProgress();
          try { ans = Step(id, job); }
          catch (Exception ex) { ans = Fail(id, "failed", ex is TimeoutException ? TooSlow : ex.Message); }
          ans["letters"] = progress.letters;
        }
        else if (mode == "step") ans = Step(id, job);
        else if (mode == "open") ans = Open(id, job);
        else ans = Fail(id, "failed", "Unknown mode: " + mode);
        ans["v"] = 2; ans["id"] = id;
        if (!ans.ContainsKey("ok")) ans["ok"] = false;
        if (!ans.ContainsKey("reason")) ans["reason"] = null;
        if (!ans.ContainsKey("detail")) ans["detail"] = "";
        return Json.Stringify(ans);
      }
      catch (Exception ex)
      {
        string say = ex is TimeoutException ? TooSlow : ex.Message;
        return Json.Stringify(Fail(id, "failed", say));
      }
    }

    Dictionary<string, object> Status(object id)
    {
      Dictionary<string, object> a = Ok(id);
      a["display"] = "windows";
      if (Native.Locked())
      {
        a["ready"] = false; a["ways"] = new List<object>();
        Dictionary<string, object> m = new Dictionary<string, object>();
        m["id"] = "screen_locked"; m["say"] = "The Windows screen is locked."; m["fix"] = "Unlock the Windows desktop and try again.";
        a["missing"] = new List<object> { m };
        return a;
      }
      a["ready"] = true;
      a["ways"] = new List<object> { "own", "direct", "front" };
      a["missing"] = new List<object>();
      return a;
    }

    string Token(IntPtr h, uint pid) { return "w:" + h.ToInt64().ToString(CultureInfo.InvariantCulture) + ":" + pid.ToString(CultureInfo.InvariantCulture); }

    bool ParseToken(string token, out IntPtr hwnd, out uint pid)
    {
      hwnd = IntPtr.Zero; pid = 0;
      if (string.IsNullOrEmpty(token)) return false;
      string[] p = token.Split(':');
      if (p.Length != 3 || p[0] != "w") return false;
      long h; uint id;
      if (!long.TryParse(p[1], NumberStyles.Integer, CultureInfo.InvariantCulture, out h)) return false;
      if (!uint.TryParse(p[2], NumberStyles.Integer, CultureInfo.InvariantCulture, out id)) return false;
      hwnd = new IntPtr(h); pid = id;
      return Native.IsWindow(hwnd);
    }

    Dictionary<string, object> WinInfo(IntPtr h)
    {
      uint pid; Native.GetWindowThreadProcessId(h, out pid);
      Native.RECT r; Native.GetWindowRect(h, out r);
      string prog = "";
      try { prog = Process.GetProcessById((int)pid).ProcessName; } catch {}
      Dictionary<string, object> w = new Dictionary<string, object>();
      w["window"] = Token(h, pid);
      w["program"] = prog;
      w["title"] = Native.Title(h);
      w["place"] = new List<object> { r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top };
      w["inFront"] = h == Native.GetForegroundWindow();
      w["minimised"] = Native.IsIconic(h);
      w["admin"] = Native.Elevated(pid);
      return w;
    }

    List<IntPtr> TopWindows()
    {
      List<IntPtr> list = new List<IntPtr>();
      Native.EnumWindows(delegate(IntPtr h, IntPtr l)
      {
        if (!Native.IsWindowVisible(h)) return true;
        if (Native.Cloaked(h)) return true;
        if ((Native.GetWindowLong(h, -20) & 0x80) != 0) return true;
        if (string.IsNullOrWhiteSpace(Native.Title(h))) return true;
        uint p; Native.GetWindowThreadProcessId(h, out p);
        if (p == selfPid) return true;
        list.Add(h);
        return true;
      }, IntPtr.Zero);
      IntPtr fg = Native.GetForegroundWindow();
      if (fg != IntPtr.Zero && list.Contains(fg)) { list.Remove(fg); list.Insert(0, fg); }
      return list;
    }

    Dictionary<string, object> Windows(object id)
    {
      Dictionary<string, object> a = Ok(id);
      List<object> ws = new List<object>();
      foreach (IntPtr h in TopWindows()) ws.Add(WinInfo(h));
      a["windows"] = ws;
      return a;
    }

    void EnsureVisible(IntPtr h)
    {
      if (Native.IsIconic(h))
      {
        Native.ShowWindow(h, 4);
        Native.SetWindowPos(h, new IntPtr(1), 0, 0, 0, 0, 0x0013);
        if (!minimized.Contains(h)) minimized.Add(h);
      }
    }

    static bool Parked(int x, int y) { return x <= -10000 || y <= -10000; }

    bool RealRect(IntPtr hwnd, out Native.RECT wr)
    {
      for (int i = 0; i < 12; i++)
      {
        Native.GetWindowRect(hwnd, out wr);
        if (!Parked(wr.Left, wr.Top)) return true;
        Thread.Sleep(40);
      }
      Native.GetWindowRect(hwnd, out wr);
      return !Parked(wr.Left, wr.Top);
    }

    class UiRow
    {
      public string id, role, name, hint, key, value, raw;
      public bool secret, on, focused, writable;
      public int sx, sy, sw, sh, order;
      public IntPtr native;
    }

    T Mta<T>(Func<T> fn)
    {
      T result;
      int ms = Math.Max(1, uiaMs);
      if (stepDeadline != DateTime.MaxValue)
      {
        int left = (int)(stepDeadline - DateTime.UtcNow).TotalMilliseconds;
        if (left < ms) ms = Math.Max(1, left);
      }
      if (!TryMta(fn, ms, out result)) throw new TimeoutException(TooSlow);
      return result;
    }

    bool UiaAnswers(IntPtr hwnd, int ms)
    {
      string name = null;
      return TryMta(delegate()
      {
        AutomationElement root = AutomationElement.FromHandle(hwnd);
        if (root == null) return "";
        return root.Current.Name ?? "";
      }, Math.Max(1, ms), out name);
    }

    static bool TryMta<T>(Func<T> fn, int timeoutMs, out T result)
    {
      T res = default(T);
      Exception err = null;
      Thread t = new Thread(delegate()
      {
        Native.Dpi();
        try { res = fn(); } catch (Exception ex) { err = ex; }
      });
      t.SetApartmentState(ApartmentState.MTA);
      t.IsBackground = true;
      t.Start();
      if (!t.Join(timeoutMs)) { result = default(T); return false; }
      if (err != null) throw err;
      result = res;
      return true;
    }

    static string RoleOf(ControlType ct, bool writable)
    {
      if (ct == ControlType.Edit) return "field";
      if (ct == ControlType.ComboBox) return writable ? "field" : "combo";
      if (ct == ControlType.Document) return writable ? "field" : "document";
      if (ct == ControlType.Button) return "button";
      if (ct == ControlType.Hyperlink) return "link";
      if (ct == ControlType.CheckBox) return "check";
      if (ct == ControlType.RadioButton) return "radio";
      if (ct == ControlType.List) return "list";
      if (ct == ControlType.ListItem || ct == ControlType.TreeItem) return "item";
      if (ct == ControlType.TabItem) return "tab";
      if (ct == ControlType.MenuItem) return "menu";
      if (ct == ControlType.Slider) return "slider";
      if (ct == ControlType.Text) return "text";
      if (ct == ControlType.Image) return "picture";
      if (ct == ControlType.Group || ct == ControlType.Pane || ct == ControlType.Window || ct == ControlType.Custom || ct == ControlType.TitleBar || ct == ControlType.Header || ct == ControlType.HeaderItem || ct == ControlType.Table || ct == ControlType.DataGrid || ct == ControlType.Tree || ct == ControlType.ToolBar || ct == ControlType.MenuBar || ct == ControlType.StatusBar || ct == ControlType.SplitButton) return "group";
      return null;
    }

    static int OrderOf(string role)
    {
      switch (role)
      {
        case "field": return 0; case "button": return 1; case "link": return 2; case "check": return 3; case "radio": return 4;
        case "combo": return 5; case "tab": return 6; case "item": return 7; case "menu": return 8; case "slider": return 9;
        case "list": return 10; case "group": return 11; case "document": return 12; case "text": return 13; case "picture": return 14;
        default: return 20;
      }
    }

    static Condition OnScreen() { return new PropertyCondition(AutomationElement.IsOffscreenProperty, false); }

    static CacheRequest MakeCache()
    {
      CacheRequest cr = new CacheRequest();
      cr.Add(AutomationElement.NameProperty); cr.Add(AutomationElement.AutomationIdProperty); cr.Add(AutomationElement.HelpTextProperty);
      cr.Add(AutomationElement.ControlTypeProperty); cr.Add(AutomationElement.BoundingRectangleProperty); cr.Add(AutomationElement.IsOffscreenProperty);
      cr.Add(AutomationElement.IsEnabledProperty); cr.Add(AutomationElement.IsKeyboardFocusableProperty); cr.Add(AutomationElement.IsPasswordProperty);
      cr.Add(AutomationElement.HasKeyboardFocusProperty); cr.Add(AutomationElement.NativeWindowHandleProperty); cr.Add(AutomationElement.ProcessIdProperty);
      cr.Add(AutomationElement.ClassNameProperty); cr.Add(AutomationElement.FrameworkIdProperty); cr.Add(AutomationElement.RuntimeIdProperty);
      cr.Add(ValuePattern.Pattern); cr.Add(ValuePattern.ValueProperty); cr.Add(ValuePattern.IsReadOnlyProperty);
      cr.Add(InvokePattern.Pattern); cr.Add(TogglePattern.Pattern); cr.Add(TogglePattern.ToggleStateProperty);
      cr.Add(SelectionItemPattern.Pattern); cr.Add(SelectionItemPattern.IsSelectedProperty);
      cr.Add(ExpandCollapsePattern.Pattern); cr.Add(ScrollPattern.Pattern); cr.Add(ScrollItemPattern.Pattern); cr.Add(RangeValuePattern.Pattern);
      return cr;
    }

    static object CachedPat(AutomationElement el, AutomationPattern pat)
    {
      try { return el.GetCachedPattern(pat); } catch { return null; }
    }

    static bool TryInvoke(AutomationElement el)
    {
      try { object p; if (!el.TryGetCurrentPattern(InvokePattern.Pattern, out p)) return false; ((InvokePattern)p).Invoke(); return true; }
      catch { return false; }
    }
    static bool TryToggle(AutomationElement el)
    {
      try { object p; if (!el.TryGetCurrentPattern(TogglePattern.Pattern, out p)) return false; ((TogglePattern)p).Toggle(); return true; }
      catch { return false; }
    }
    static bool TrySelect(AutomationElement el)
    {
      try { object p; if (!el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out p)) return false; ((SelectionItemPattern)p).Select(); return true; }
      catch { return false; }
    }
    static bool TryExpand(AutomationElement el)
    {
      try { object p; if (!el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out p)) return false; ((ExpandCollapsePattern)p).Expand(); return true; }
      catch { return false; }
    }
    static bool TryScroll(AutomationElement el, int amount, out string value)
    {
      value = null;
      try
      {
        object p;
        if (!el.TryGetCurrentPattern(ScrollPattern.Pattern, out p)) return false;
        ScrollPattern sp = (ScrollPattern)p;
        double before = sp.Current.VerticalScrollPercent;
        if (!sp.Current.VerticallyScrollable) return false;
        double pct = Math.Max(0.0, Math.Min(100.0, before + amount * 10.0));
        sp.SetScrollPercent(ScrollPattern.NoScroll, pct);
        Thread.Sleep(70);
        double after = sp.Current.VerticalScrollPercent;
        value = after.ToString(CultureInfo.InvariantCulture);
        return Math.Abs(after - before) > 0.01;
      }
      catch { return false; }
    }
    static bool TryScrollIntoView(AutomationElement el)
    {
      try { object p; if (!el.TryGetCurrentPattern(ScrollItemPattern.Pattern, out p)) return false; ((ScrollItemPattern)p).ScrollIntoView(); return true; }
      catch { return false; }
    }
    static string IdOf(AutomationElement el)
    {
      try { return IdText(el.GetRuntimeId()); }
      catch { return ""; }
    }
    static string CachedIdOf(AutomationElement el)
    {
      try { return IdText(el.GetCachedPropertyValue(AutomationElement.RuntimeIdProperty) as int[]); }
      catch { return ""; }
    }
    static string IdText(int[] rid)
    {
      if (rid == null || rid.Length == 0) return "";
      StringBuilder b = new StringBuilder();
      for (int i = 0; i < rid.Length; i++) { if (i > 0) b.Append('.'); b.Append(rid[i].ToString(CultureInfo.InvariantCulture)); }
      return b.ToString();
    }
    static string ValOf(AutomationElement el, out bool writable)
    {
      writable = false;
      try
      {
        ValuePattern vp = (ValuePattern)el.GetCurrentPattern(ValuePattern.Pattern);
        if (!vp.Current.IsReadOnly) writable = true;
        return vp.Current.Value ?? "";
      }
      catch {}
      object pat = CachedPat(el, ValuePattern.Pattern);
      if (pat == null) return null;
      try
      {
        ValuePattern vp = (ValuePattern)pat;
        if (!vp.Cached.IsReadOnly) writable = true;
        return vp.Cached.Value ?? "";
      }
      catch { return null; }
    }

    static string CachedValOf(AutomationElement el, out bool writable)
    {
      writable = false;
      object pat = CachedPat(el, ValuePattern.Pattern);
      if (pat == null) return null;
      try
      {
        ValuePattern vp = (ValuePattern)pat;
        if (!vp.Cached.IsReadOnly) writable = true;
        return vp.Cached.Value ?? "";
      }
      catch { return null; }
    }

    int uiaMs = 8000;
    DateTime stepDeadline = DateTime.MaxValue;
    DateTime Cap(DateTime until) { return until < stepDeadline ? until : stepDeadline; }
    List<UiRow> Snap(IntPtr hwnd)
    {
      int ms = Math.Max(1, uiaMs);
      if (stepDeadline != DateTime.MaxValue)
      {
        int left = (int)(stepDeadline - DateTime.UtcNow).TotalMilliseconds;
        if (left < ms) ms = Math.Max(1, left);
      }
      return Snap(hwnd, ms);
    }

    List<UiRow> Snap(IntPtr hwnd, int timeoutMs)
    {
      List<UiRow> snapshot = null;
      if (!TryMta(delegate()
      {
        List<UiRow> rows = new List<UiRow>();
        AutomationElement root;
        try { root = UiaRoot(hwnd); } catch { return rows; }
        if (root == null) return rows;
        CacheRequest cr = MakeCache();
        using (cr.Activate())
        {
        List<AutomationElement> all = new List<AutomationElement>();
        AutomationElementCollection found = root.FindAll(TreeScope.Descendants, OnScreen());
        foreach (AutomationElement el in found) all.Add(el);
        int idx = 0;
        foreach (AutomationElement el in all)
        {
          try
          {
            AutomationElement.AutomationElementInformation info = el.Cached;
            if (info.IsOffscreen || info.ProcessId == (int)selfPid) continue;
            Rect br = info.BoundingRectangle;
            if (double.IsNaN(br.Width) || double.IsNaN(br.Height) || br.Width < 1 || br.Height < 1 || br.Width > 1000000 || br.Height > 1000000) continue;
            if (Parked((int)Math.Round(br.Left), (int)Math.Round(br.Top))) continue;
            bool writable = false;
            string val = null;
            ControlType ct = info.ControlType;
            string role;
            if (ct == ControlType.Edit) { role = "field"; val = ValOf(el, out writable); }
            else if (ct == ControlType.ComboBox || ct == ControlType.Document) { val = ValOf(el, out writable); role = RoleOf(ct, writable); }
            else { role = RoleOf(ct, false); }
            if (role == null) continue;
            UiRow r = new UiRow();
            r.id = CachedIdOf(el);
            if (r.id.Length == 0) continue;
            r.role = role;
            r.name = (info.Name ?? "").Trim();
            r.hint = (info.HelpText ?? "").Trim();
            r.key = (info.AutomationId ?? "").Trim();
            r.secret = info.IsPassword;
            r.on = info.IsEnabled;
            r.focused = info.HasKeyboardFocus;
            r.writable = writable;
            // A text that can't be read is null, never "" (docs/skywake.md): half-written text may
            // stand there. A successful read of an empty field is "", and a shown hint counts as empty.
            r.raw = r.secret ? null : val;
            r.value = r.secret ? null : (role == "field" ? (r.raw == null ? null : ShownValue(r.raw, r.hint)) : null);
            if (!r.secret && (role == "check" || role == "radio"))
            {
              object cp;
              if (el.TryGetCachedPattern(TogglePattern.Pattern, out cp))
              {
                try { r.value = CheckValue((int)((TogglePattern)cp).Cached.ToggleState); } catch {}
              }
              if (r.value == null)
              {
                object sp2;
                if (el.TryGetCachedPattern(SelectionItemPattern.Pattern, out sp2))
                {
                  try { r.value = ((SelectionItemPattern)sp2).Cached.IsSelected ? "on" : "off"; } catch {}
                }
              }
            }
            r.native = new IntPtr(info.NativeWindowHandle);
            r.sx = (int)Math.Round(br.Left); r.sy = (int)Math.Round(br.Top);
            r.sw = (int)Math.Round(br.Width); r.sh = (int)Math.Round(br.Height);
            r.order = idx++;
            if (r.name.Length > 200) r.name = r.name.Substring(0, 200);
            if (r.hint.Length > 200) r.hint = r.hint.Substring(0, 200);
            if (r.key.Length > 120) r.key = r.key.Substring(0, 120);
            rows.Add(r);
          }
          catch {}
        }
        }
        return rows;
      }, timeoutMs, out snapshot))
      {
        return null;
      }
      return snapshot;
    }

    static void AskReader(IntPtr hwnd)
    {
      IntPtr r;
      Native.SendMessageTimeoutW(hwnd, 0x003D, IntPtr.Zero, new IntPtr(-4), 0x0002, 700, out r);
      Native.EnumChildWindows(hwnd, delegate(IntPtr c, IntPtr l)
      {
        if (Native.ClassOf(c).IndexOf("Chrome_RenderWidgetHostHWND", StringComparison.OrdinalIgnoreCase) < 0) return true;
        IntPtr x;
        Native.SendMessageTimeoutW(c, 0x003D, IntPtr.Zero, new IntPtr(-4), 0x0002, 150, out x);
        return true;
      }, IntPtr.Zero);
      int count = 0;
      Native.EnumChildWindows(hwnd, delegate(IntPtr c, IntPtr l)
      {
        if (count++ >= 16) return false;
        IntPtr x;
        Native.SendMessageTimeoutW(c, 0x003D, IntPtr.Zero, new IntPtr(-4), 0x0002, 150, out x);
        return true;
      }, IntPtr.Zero);
    }

    const int GwlExStyle = -20;
    const int WsExTransparent = 0x20;
    const int WsExLayered = 0x80000;
    const uint LwaAlpha = 2;
    const uint SwpNoSize = 0x0001;
    const uint SwpNoMove = 0x0002;
    const uint SwpNoZOrder = 0x0004;
    const uint SwpNoActivate = 0x0010;
    const uint SwpFrameChanged = 0x0020;
    const uint SwpShowWindow = 0x0040;
    const uint SwpNoOwnerZOrder = 0x0200;
    const uint GaRoot = 2, GaRootOwner = 3;
    static readonly IntPtr HwndTopmost = new IntPtr(-1);
    static readonly IntPtr HwndNoTopmost = new IntPtr(-2);
    const int WsExTopmost = 0x0008;
    const uint EventStateChange = 0x800A;

    static bool HasDocument(List<UiRow> rows)
    {
      if (rows == null) return false;
      foreach (UiRow r in rows) if (r.role == "document" && (r.name ?? "").Length > 0) return true;
      foreach (UiRow r in rows) if (r.role == "document") return true;
      return false;
    }

    static bool GhostStyle(IntPtr hwnd)
    {
      int ex = Native.GetWindowLong(hwnd, GwlExStyle);
      if ((ex & WsExLayered) == 0 || (ex & WsExTransparent) == 0) return false;
      uint key; byte alpha; uint flags;
      if (!Native.GetLayeredWindowAttributes(hwnd, out key, out alpha, out flags)) return false;
      return alpha == 1 && (flags & LwaAlpha) != 0;
    }

    static bool AlwaysOnTop(IntPtr hwnd) { return (Native.GetWindowLong(hwnd, GwlExStyle) & WsExTopmost) != 0; }

    // Left over by a helper that was stopped while a window was lifted: it can be seen again, and
    // it stands behind the user's window.
    static void RestoreGhost(IntPtr hwnd)
    {
      if (hwnd == IntPtr.Zero || !Native.IsWindow(hwnd) || !GhostStyle(hwnd)) return;
      if (AlwaysOnTop(hwnd)) PutBehindFront(hwnd);
      int ex = Native.GetWindowLong(hwnd, GwlExStyle);
      Native.SetWindowLong(hwnd, GwlExStyle, ex & ~WsExLayered & ~WsExTransparent);
    }

    // Behind a window that is always on top Windows makes ours one too, for good. The first place
    // among the normal windows is behind it as well.
    static void PutBehindFront(IntPtr hwnd)
    {
      IntPtr fg = Native.GetForegroundWindow();
      if (fg == IntPtr.Zero || fg == hwnd || !Native.IsWindow(fg) || AlwaysOnTop(fg)) fg = HwndNoTopmost;
      Native.SetWindowPos(hwnd, fg, 0, 0, 0, 0, SwpNoMove | SwpNoSize | SwpNoActivate);
    }

    // A covered page draws only while nothing solid lies over it. So its window is lifted above
    // all others, nearly see-through, and clicks go through it to the user's window. It stays up
    // there until the page has drawn: under a window that is always on top it never would.
    // Down puts it back while it still can't be seen, exactly to its old place: behind every
    // window that was over it, and behind the one that the user has in front by now.
    class Lifted
    {
      // Alone: a dialog that belongs to the window would come up with it, and that one can be seen.
      // Without this Windows also says yes and leaves a window down whose program has just lost the
      // front (a full-size browser that starts: 6 of 8 times, with it 0 of 16).
      const uint Stay = SwpNoMove | SwpNoSize | SwpNoActivate | SwpNoOwnerZOrder;
      readonly IntPtr hwnd;
      readonly HashSet<IntPtr> over = new HashSet<IntPtr>();
      readonly int oldEx;
      readonly uint oldKey, oldFlags;
      readonly byte oldAlpha;
      readonly bool styled;
      public bool Up { get; private set; }

      public Lifted(IntPtr hwnd)
      {
        this.hwnd = hwnd;
        RestoreGhost(hwnd);
        oldEx = Native.GetWindowLong(hwnd, GwlExStyle);
        // A window that draws its own see-through shape would lose it. It stays as it is.
        if ((oldEx & WsExLayered) != 0 && !Native.GetLayeredWindowAttributes(hwnd, out oldKey, out oldAlpha, out oldFlags)) return;
        bool found = false;
        Native.EnumWindows(delegate(IntPtr h, IntPtr l) { found = h == hwnd; if (!found) over.Add(h); return !found; }, IntPtr.Zero);
        if (!found) over.Clear();
        styled = true;
        Native.SetWindowLong(hwnd, GwlExStyle, oldEx | WsExLayered | WsExTransparent);
        Native.SetLayeredWindowAttributes(hwnd, 0, 1, LwaAlpha);
        Raise();
      }

      // Also again, while somebody waits for the page: another window may have come over it.
      public void Raise()
      {
        if (!styled) return;
        Native.SetWindowPos(hwnd, HwndTopmost, 0, 0, 0, 0, Stay | SwpShowWindow);
        Up = AlwaysOnTop(hwnd);
        Tell();
      }

      // Chromium asks again who covers its window only when Windows reports a change, and coming
      // up is none: the page would sleep on. This is such a report. The window stays as it is.
      void Tell() { Native.NotifyWinEvent(EventStateChange, hwnd, 0, 0); }

      public void Down()
      {
        if (!styled || !Native.IsWindow(hwnd)) return;
        bool top = (oldEx & WsExTopmost) != 0;
        if (!top) Native.SetWindowPos(hwnd, HwndNoTopmost, 0, 0, 0, 0, Stay);
        // A window that the user brought forward meanwhile stays there. One that closes just now
        // is no place: look again.
        for (int i = 0; i < 3 && Native.GetForegroundWindow() != hwnd; i++)
        {
          IntPtr last = LastOver(top);
          if (last == IntPtr.Zero || Native.SetWindowPos(hwnd, last, 0, 0, 0, 0, Stay)) break;
        }
        int topmost = Native.GetWindowLong(hwnd, GwlExStyle) & WsExTopmost;
        Native.SetWindowLong(hwnd, GwlExStyle, (oldEx & ~WsExTopmost) | topmost);
        if ((oldEx & WsExLayered) != 0) Native.SetLayeredWindowAttributes(hwnd, oldKey, oldAlpha, oldFlags);
        Native.SetWindowPos(hwnd, IntPtr.Zero, 0, 0, 0, 0, Stay | SwpNoZOrder | SwpFrameChanged);
        Tell(); // covered again, so it needn't go on painting
      }

      // The lowest window that ours has to stay behind, among those of its own kind.
      IntPtr LastOver(bool top)
      {
        IntPtr fg = Native.GetForegroundWindow(), last = IntPtr.Zero;
        Native.EnumWindows(delegate(IntPtr h, IntPtr l)
        {
          if (h != hwnd && (h == fg || over.Contains(h)) && Native.IsWindowVisible(h) && !Native.IsIconic(h) && AlwaysOnTop(h) == top) last = h;
          return true;
        }, IntPtr.Zero);
        return last;
      }
    }

    // The front window belongs to the user (docs/skywake.md, "Give back only what the step itself
    // took" and "Your hands win"). While a job runs, one guard looks about 20 times a second who is
    // in front:
    // - a window of somebody else: the user is there. It is remembered and left alone;
    // - ours, and the user brought it there with their own hand: it is theirs now (UserIn).
    //   Nothing is given back, and the step ends with user_active;
    // - ours, and it came by itself (OursCame): the user's window is back at once.
    // The way front keeps ours in front on purpose (KeepFront), until the user leaves it (UserMoved).
    class FrontGuard
    {
      const int HandMs = 700;      // this long after the user's own click or keys a window is their choice
      const int LateMs = 1000;     // a program may still come forward this long after an Enter or a click
      readonly object gate = new object();
      readonly IntPtr target;
      readonly string program;
      readonly HashSet<IntPtr> before = new HashSet<IntPtr>();
      readonly DateTime began = DateTime.UtcNow;
      readonly Thread watcher;
      volatile bool stop;
      bool keepFront, inFront, theirs, oursCame, userIn, userMoved, wasClick, onTaskbar, switching;
      IntPtr user;
      DateTime oursAt, switchAt, pressAt, sentAt, oursCameAt;

      // target is the window of the step. With open there is none yet, only the started program.
      public FrontGuard(IntPtr target, string program)
      {
        this.target = target;
        this.program = program ?? ProgramOf(target);
        Native.EnumWindows(delegate(IntPtr h, IntPtr l) { before.Add(h); return true; }, IntPtr.Zero);
        IntPtr fg = Native.GetForegroundWindow();
        inFront = IsOurs(fg);
        if (!inFront) user = fg;
        WatchHand();                                       // what was pressed before doesn't count
        oursAt = switchAt = pressAt = oursCameAt = DateTime.MinValue;
        watcher = new Thread(delegate() { while (!stop) { Round(); Thread.Sleep(45); } });
        watcher.IsBackground = true;
        watcher.Start();
      }

      public bool OursCame { get { lock (gate) return oursCame; } }
      public bool UserIn { get { lock (gate) return userIn; } }
      public bool UserMoved { get { lock (gate) return userMoved; } }
      public IntPtr UserWindow { get { lock (gate) return user; } }
      public void KeepFront(bool on) { lock (gate) { keepFront = on; if (on) userMoved = false; } }
      // An Enter, a click or a key went out just now.
      public void Sent() { lock (gate) sentAt = DateTime.UtcNow; }

      static double Since(DateTime at) { return (DateTime.UtcNow - at).TotalMilliseconds; }

      static bool IsShell(IntPtr h)
      {
        string c = Native.ClassOf(h);
        return c == "Shell_TrayWnd" || c == "Shell_SecondaryTrayWnd" || c == "TaskListThumbnailWnd" || c == "XamlExplorerHostIslandWindow" || c == "MultitaskingViewFrame" || c == "TaskSwitcherWnd" || c == "ForegroundStaging" || c == "Windows.UI.Core.CoreWindow";
      }

      static bool IsThere(IntPtr h) { return h != IntPtr.Zero && Native.IsWindow(h) && Native.IsWindowVisible(h) && !Native.IsIconic(h); }

      static string ProgramOf(IntPtr h)
      {
        uint pid; Native.GetWindowThreadProcessId(h, out pid);
        try { return Process.GetProcessById((int)pid).ProcessName.ToLowerInvariant(); } catch { return ""; }
      }

      // The window of the step, or a dialog of it. A window that wasn't there before the job counts
      // too when the job must have opened it: nobody has touched mouse or keyboard since, or it is
      // of the started program, or of the step's program while the user works in another one and
      // hasn't clicked anything. In doubt it is the user's.
      bool IsOurs(IntPtr h)
      {
        if (h == IntPtr.Zero) return false;
        IntPtr root = Native.GetAncestor(h, GaRootOwner);
        if (target != IntPtr.Zero && (h == target || root == target)) return true;
        if (before.Contains(h) || before.Contains(root)) return false;
        if (Native.IdleMs() > Since(began)) return true;
        lock (gate) return ProgramOf(h) == program && (target == IntPtr.Zero || (Since(pressAt) > 3000 && ProgramOf(user) != program));
      }

      // The user's own hand: a click on our window or on the taskbar, Alt+Tab, the Windows key.
      // Letters are none, because the user may be typing in their own window while ours comes
      // forward. AltGr is none either: Windows calls it Alt, but it writes @ and # on many keyboards.
      void WatchHand()
      {
        bool click = Native.GetAsyncKeyState(0x01) != 0 | Native.GetAsyncKeyState(0x02) != 0;
        bool alt = Native.GetAsyncKeyState(0x12) != 0, tab = Native.GetAsyncKeyState(0x09) != 0 | Native.GetAsyncKeyState(0x1B) != 0;
        bool win = Native.GetAsyncKeyState(0x5B) != 0 | Native.GetAsyncKeyState(0x5C) != 0, enter = Native.GetAsyncKeyState(0x0D) != 0;
        DateTime now = DateTime.UtcNow;
        if (click && !wasClick)
        {
          Native.POINT p; Native.GetCursorPos(out p);
          IntPtr on = Native.GetAncestor(Native.WindowFromPoint(p), GaRoot);
          bool ours = IsOurs(on);
          onTaskbar = !ours && IsShell(on);
          if (ours) oursAt = now;
          else if (keepFront) userMoved = true;
        }
        wasClick = click;
        if (alt && tab) switching = true;
        else if (!alt) switching = false;
        if (switching || win || (click && onTaskbar)) switchAt = now;
        if (click || enter || switching || win) pressAt = now;
      }

      // One look. True when ours is in front. The front window is read before the hand, so the press
      // that brought it there is never missed.
      public bool Round()
      {
        IntPtr back = IntPtr.Zero;
        lock (gate)
        {
          IntPtr fg = Native.GetForegroundWindow();
          WatchHand();
          if (fg == IntPtr.Zero) return false;
          bool ours = IsOurs(fg);
          // A started program can also show its new page in a window that was there already.
          if (!ours && target == IntPtr.Zero && user != IntPtr.Zero && fg != user && Since(pressAt) > HandMs) ours = ProgramOf(fg) == program;
          if (!ours)
          {
            if (keepFront && (inFront || (user != IntPtr.Zero && fg != user))) userMoved = true;
            if (user == IntPtr.Zero || !IsShell(fg))                  // nobody works in the taskbar
            {
              if (fg != user) switchAt = DateTime.MinValue;           // that is where their hand led
              user = fg;
            }
            inFront = theirs = false;
            return false;
          }
          bool came = !inFront;
          inFront = true;
          // The user closed or minimised their window, and Windows put ours in front: it didn't come by itself.
          if (user != IntPtr.Zero && !IsThere(user)) { user = IntPtr.Zero; came = false; }
          if (Since(oursAt) < HandMs || (came && Since(switchAt) < HandMs)) theirs = userIn = true;
          if (theirs) return true;
          if (came) { oursCame = true; oursCameAt = DateTime.UtcNow; }
          if (!keepFront) back = user;
        }
        if (back != IntPtr.Zero) Native.Activate(back);
        return true;
      }

      // A program may come forward late. So the watch goes on for a second after an Enter or a click.
      public void WatchOn(DateTime latest)
      {
        DateTime until; lock (gate) until = sentAt == DateTime.MinValue ? sentAt : sentAt.AddMilliseconds(LateMs);
        WatchUntil(until < latest ? until : latest);
      }
      public void WatchUntil(DateTime until) { while (DateTime.UtcNow < until && !UserIn) Thread.Sleep(20); }

      // After open: wait until our window stayed quiet for quietMs, at most maxMs.
      // Each time it comes forward the watcher gives the front back, and the quiet time starts again.
      public void WatchQuiet(int quietMs, int maxMs)
      {
        DateTime began = DateTime.UtcNow;
        DateTime cap = began.AddMilliseconds(maxMs);
        while (!UserIn)
        {
          DateTime now = DateTime.UtcNow;
          if (now >= cap) break;
          DateTime last;
          lock (gate) last = oursCameAt;
          DateTime quietFrom = last == DateTime.MinValue ? began : last;
          if (now >= quietFrom.AddMilliseconds(quietMs)) break;
          Thread.Sleep(20);
        }
      }

      // At the end: ours is in front, or nobody for 0.1 seconds, then the user's window comes back.
      // Any other window: the user went there. True when a window of the user is in front.
      public bool GiveBack()
      {
        for (int i = 0; i < 10; i++)
        {
          bool ours = Round(); IntPtr last;
          lock (gate) { if (theirs) return false; last = user; }
          if (Native.GetForegroundWindow() != IntPtr.Zero && !ours) return true;
          if (!IsThere(last)) return false;
          // Ours is still in front: put the user's window back. The old path only did that when ours had already left.
          if (ours || i >= 3) Native.Activate(last);
          Thread.Sleep(35);
        }
        return false;
      }

      public void Dispose()
      {
        stop = true;
        try { if (watcher != Thread.CurrentThread) watcher.Join(300); } catch {}
      }
    }

    FrontGuard guard;   // of the job that runs now

    // Starts the guard of a job. False when it has one already.
    bool Watch(IntPtr target, string program)
    {
      if (guard != null) return false;
      guard = new FrontGuard(target, program);
      return true;
    }

    void Release()
    {
      if (guard == null) return;
      try { guard.GiveBack(); }
      finally { guard.Dispose(); guard = null; }
    }

    const string UserHere = "The user came to this window.";
    const string UserAway = "The user went to another window, so this one didn't come to the front.";
    const string NoEnter = " The text is in the field, Enter was not sent.";

    // The user came into the window of this step while it ran: with their own hand, or with their
    // letters when it stood in front already. Then nothing more is pressed, typed or taken back.
    bool UserCame(IntPtr hwnd)
    {
      guard.Round();
      return guard.UserIn || (Native.GetForegroundWindow() == hwnd && Native.IdleMs() < 400);
    }

    // The same for the way front, where the keys are real ones: also over when the user goes away.
    bool FrontOver(IntPtr target) { return guard.UserMoved || guard.UserIn || Native.GetForegroundWindow() != target; }

    static StepResult ForUser(StepResult res, string detail)
    {
      res.reason = "user_active"; res.did = false; res.hardStop = true; res.detail = detail;
      return res;
    }

    // Stop was pressed: from here on no letter, no Enter and no press.
    static StepResult Halted(StepResult res, string more)
    {
      res.reason = "stopped"; res.did = false; res.hardStop = true; res.detail = "Stopped by stop file" + more;
      return res;
    }

    // Half-written text or a password may stand in a field that can't be read. So nothing is typed
    // or deleted there, with any way.
    static StepResult Unread(StepResult res)
    {
      res.reason = "failed"; res.did = false; res.value = null; res.hardStop = true;
      res.detail = "The field's text can't be read, so nothing was typed.";
      return res;
    }

    // Is there nothing to see of this window? Then its page has stopped painting. A window that
    // stands beside the user's goes on painting, so nobody has to touch it for a picture. The
    // front window can be covered too, by one that is always on top.
    static bool Covered(IntPtr hwnd)
    {
      Native.RECT r;
      if (!Native.GetWindowRect(hwnd, out r)) return true;
      for (int i = 0; i < 256; i++)
      {
        Native.POINT p; p.X = r.Left + (r.Right - r.Left) * (2 * (i % 16) + 1) / 32; p.Y = r.Top + (r.Bottom - r.Top) * (2 * (i / 16) + 1) / 32;
        if (Native.GetAncestor(Native.WindowFromPoint(p), GaRoot) == hwnd) return false;
      }
      return true;
    }

    // Waits until the page is there, at most `most` ms from the moment it can draw. A window that
    // is covered only later, or was from the start, is lifted.
    bool PaintPage(IntPtr hwnd, DateTime lookDeadline, int most)
    {
      RestoreGhost(hwnd);
      bool painted = false, mine = Watch(hwnd, null);
      Lifted lift = null;
      try
      {
        DateTime until = DateTime.UtcNow.AddMilliseconds(most);
        while (DateTime.UtcNow < until && DateTime.UtcNow < lookDeadline && !guard.UserIn)
        {
          if (lift == null && Covered(hwnd))
          {
            lift = new Lifted(hwnd);
            until = DateTime.UtcNow.AddMilliseconds(most);
          }
          else if (lift != null) lift.Raise();
          AskReader(hwnd);
          int rem = Math.Max(1, (int)(lookDeadline - DateTime.UtcNow).TotalMilliseconds);
          List<UiRow> rows = Snap(hwnd, rem);
          if (HasDocument(rows)) { painted = true; break; }
          Thread.Sleep(180);
        }
      }
      finally
      {
        if (lift != null) lift.Down();
        if (mine) Release();
      }
      return painted;
    }

    static bool LooksChromium(IntPtr hwnd)
    {
      string cls = Native.ClassOf(hwnd);
      if (cls.IndexOf("Chrome_WidgetWin", StringComparison.OrdinalIgnoreCase) >= 0 || cls.IndexOf("Cef", StringComparison.OrdinalIgnoreCase) >= 0) return true;
      uint pid; Native.GetWindowThreadProcessId(hwnd, out pid);
      try
      {
        string p = Process.GetProcessById((int)pid).ProcessName.ToLowerInvariant();
        return p == "msedge" || p == "chrome" || p == "code" || p == "code - insiders" || p == "cursor" || p == "opencode" || p == "zcode" || p == "workbuddyai-app";
      }
      catch { return false; }
    }

    Dictionary<string, object> Look(object id, Dictionary<string, object> job)
    {
      IntPtr hwnd; uint pid;
      if (!ParseToken(Str(job, "window"), out hwnd, out pid)) return Fail(id, "window_closed", "There is no such window.");
      stepDeadline = DateTime.MaxValue;
      if (!IsWorkBuddy(hwnd))
      {
        EnsureVisible(hwnd);
        RestoreGhost(hwnd);
      }
      if (!Native.IsWindow(hwnd)) return Fail(id, "window_closed", "There is no such window.");
      if (Native.IsHungAppWindow(hwnd)) return Fail(id, "failed", HungSay);
      bool workBuddy = IsWorkBuddy(hwnd);
      int jobTimeoutMs = Int(job, "timeoutMs", 0);
      int lookMs = jobTimeoutMs > 0 ? Math.Max(1, jobTimeoutMs - 1000) : 8000;
      uiaMs = Math.Max(1, lookMs - 1000);
      int pingMs = Math.Max(1, Math.Min(4000, lookMs - 500));
      if (!IsWorkBuddy(hwnd) && !UiaAnswers(hwnd, pingMs)) return Fail(id, "failed", HungSay);
      string rootWhy;
      if (AskRoot(hwnd, out rootWhy) == IntPtr.Zero) return Fail(id, "no_way", rootWhy);
      int most = Int(job, "most", 200);
      bool hidden = Flag(job, "hidden", false);
      string picPath = Str(job, "picture", "");
      if (string.IsNullOrEmpty(picPath)) picPath = null;
      bool chromium = LooksChromium(hwnd);
      DateTime lookDeadline = DateTime.UtcNow.AddMilliseconds(lookMs);
      // Covered, WorkBuddy's page sits in a hidden window and is old (it once showed a Stop button
      // for hours). Before a look with hidden:true (the one before every wake) draw it first, nearly
      // see-through and on top, without the keyboard; read, and put it back always.
      Lifted wbLift = null;
      try
      {
      if (workBuddy && hidden)
      {
        Watch(hwnd, null);
        wbLift = LiftWorkBuddy(hwnd, lookDeadline);
      }
      if (!workBuddy && (hidden || IsWebWindow(hwnd) || chromium)) AskReader(hwnd);
      if (!workBuddy && IsWebWindow(hwnd))
      {
        try { KickFields(hwnd); }
        catch (TimeoutException) { return Fail(id, "failed", TooSlow); }
      }
      int leftMs = Math.Max(1, (int)(lookDeadline - DateTime.UtcNow).TotalMilliseconds);
      List<UiRow> rows = workBuddy ? MsaaSnap(hwnd, leftMs) : Snap(hwnd, leftMs);
      if (rows == null) return workBuddy ? Fail(id, "no_way", WbNoPage) : Fail(id, "failed", TooSlow);
      bool lookTimedOut = false;
      DateTime until = DateTime.UtcNow.AddMilliseconds(hidden ? 3000 : chromium && !workBuddy ? 2000 : 0);
      while ((hidden || (chromium && !workBuddy)) && DateTime.UtcNow < until && DateTime.UtcNow < lookDeadline)
      {
        int fields = 0, parkedRows = 0, page = 0;
        foreach (UiRow r in rows)
        {
          if (r.role == "field") fields++;
          if (Parked(r.sx, r.sy)) parkedRows++;
          if (r.role == "document" || r.role == "check" || (r.role == "field" && r.key.Length > 0)) page++;
        }
        if (parkedRows == 0 && ((workBuddy && fields > 0) || (chromium && page > 0) || (!chromium && rows.Count >= 3 && fields > 0))) break;
        Thread.Sleep(180);
        int rem = Math.Max(1, (int)(lookDeadline - DateTime.UtcNow).TotalMilliseconds);
        List<UiRow> nextRows = workBuddy ? MsaaSnap(hwnd, rem) : Snap(hwnd, rem);
        if (nextRows == null) { lookTimedOut = true; break; }
        rows = nextRows;
      }
      if (chromium && !workBuddy && !HasDocument(rows) && DateTime.UtcNow < lookDeadline)
      {
        PaintPage(hwnd, lookDeadline, 3000);
        int rem = Math.Max(1, (int)(lookDeadline - DateTime.UtcNow).TotalMilliseconds);
        List<UiRow> paintedRows = Snap(hwnd, rem);
        if (paintedRows != null) rows = paintedRows;
      }
      Native.RECT wr; RealRect(hwnd, out wr);
      rows.Sort(delegate(UiRow x, UiRow y) { int c = OrderOf(x.role).CompareTo(OrderOf(y.role)); return c != 0 ? c : x.order.CompareTo(y.order); });
      int take = Math.Max(0, most <= 0 ? 200 : most);
      List<object> ctrls = new List<object>();
      for (int i = 0; i < rows.Count && i < take; i++)
      {
        UiRow r = rows[i];
        Dictionary<string, object> c = new Dictionary<string, object>();
        c["n"] = i + 1; c["id"] = r.id; c["role"] = r.role; c["name"] = r.name; c["hint"] = r.hint; c["key"] = r.key;
        c["value"] = r.secret ? null : r.value;
        c["place"] = new List<object> { r.sx - wr.Left, r.sy - wr.Top, r.sw, r.sh };
        c["on"] = r.on; c["focused"] = r.focused; c["secret"] = r.secret;
        List<object> can = new List<object>();
        bool press = r.role == "field" || r.role == "button" || r.role == "link" || r.role == "check" || r.role == "radio" || r.role == "combo" || r.role == "item" || r.role == "tab" || r.role == "menu";
        if (press) can.Add("press");
        if ((r.writable || r.role == "field") && r.role != "check" && r.role != "radio") can.Add("fill");
        if (r.role == "document" || r.role == "list" || r.role == "group" || r.role == "item") can.Add("scroll");
        c["can"] = can;
        ctrls.Add(c);
      }
      Dictionary<string, object> a = Ok(id);
      a["window"] = WinInfo(hwnd);
      a["more"] = Math.Max(0, rows.Count - take);
      a["controls"] = ctrls;
      string detail = hidden ? "hidden: asked WM_GETOBJECT on window and children; found " + rows.Count.ToString(CultureInfo.InvariantCulture) + " controls" : "";
      if (rows.Count == 0 && lookTimedOut) return Fail(id, "failed", TooSlow);
      if (lookTimedOut) detail = (detail.Length > 0 ? detail + "; " : "") + "look timed out; partial controls returned";
      if (picPath != null)
      {
        int pw, ph; string err;
        // A covered web page stops painting, so it is drawn first (see FreshCoveredPicture). One that
        // can be seen beside the user's window paints as always: nobody touches it.
        bool picWeb = chromium || IsWebWindow(hwnd);
        bool picSaved;
        if (picWeb && MonitorOff()) { pw = ph = 0; err = MonitorOffSay; picSaved = false; }
        else if (wbLift != null && FindRenderHost(hwnd) == IntPtr.Zero) { pw = ph = 0; err = CoveredOldSay; picSaved = false; }
        else if (picWeb && wbLift == null && Covered(hwnd))
          picSaved = FreshCoveredPicture(hwnd, picPath, lookDeadline, out pw, out ph, out err);
        else
          picSaved = SavePicture(hwnd, picPath, out pw, out ph, out err);
        if (picSaved)
        {
          Dictionary<string, object> pic = new Dictionary<string, object>();
          pic["path"] = picPath; pic["width"] = pw; pic["height"] = ph;
          a["picture"] = pic;
        }
        else { a["picture"] = null; detail = (detail.Length > 0 ? detail + "; " : "") + "picture: " + (err ?? "failed"); }
      }
      else a["picture"] = null;
      a["detail"] = detail;
      return a;
      }
      finally
      {
        if (wbLift != null) wbLift.Down();
        Release();
      }
    }

    // One capture of the window as it paints itself (PrintWindow with PW_RENDERFULLCONTENT, the old
    // flag as fallback). Used for pictures and for telling whether a covered page has painted.
    Bitmap CaptureWindow(IntPtr hwnd, out string error)
    {
      error = null;
      try
      {
        Native.RECT wr;
        if (!Native.GetWindowRect(hwnd, out wr)) { error = "No window rectangle"; return null; }
        int width = Math.Max(1, wr.Right - wr.Left), height = Math.Max(1, wr.Bottom - wr.Top);
        Bitmap bmp = new Bitmap(width, height, PixelFormat.Format32bppArgb);
        try
        {
          using (Graphics g = Graphics.FromImage(bmp))
          {
            IntPtr dc = g.GetHdc();
            bool ok;
            try { ok = Native.PrintWindow(hwnd, dc, 2); }
            finally { g.ReleaseHdc(dc); }
            if (!ok)
            {
              dc = g.GetHdc();
              try { ok = Native.PrintWindow(hwnd, dc, 0); }
              finally { g.ReleaseHdc(dc); }
            }
            if (!ok) { error = "PrintWindow failed"; bmp.Dispose(); return null; }
          }
          return bmp;
        }
        catch { bmp.Dispose(); throw; }
      }
      catch (Exception ex) { error = ex.Message; return null; }
    }

    static bool SaveBitmap(Bitmap bmp, string path, out string error)
    {
      error = null;
      try
      {
        string dir = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
        bmp.Save(path, ImageFormat.Png);
        return true;
      }
      catch (Exception ex) { error = ex.Message; return false; }
    }

    bool SavePicture(IntPtr hwnd, string path, out int width, out int height, out string error)
    {
      width = 0; height = 0;
      Bitmap bmp = CaptureWindow(hwnd, out error);
      if (bmp == null) return false;
      using (bmp)
      {
        width = bmp.Width; height = bmp.Height;
        return SaveBitmap(bmp, path, out error);
      }
    }

    // SW20-01 p33: a covered web page stops painting, so its picture is old (up to a minute).
    // Measured cure: lift the window as PaintPage does until the page is back (its own child window
    // is there then, after 0.25 to 0.4 s), wait for its first frames and take ONE capture. Leave
    // the picture out with the word if the page doesn't come back or the time is up. In finally:
    // back to its place (Lifted), and the front given back only if ours took it (FrontGuard).
    bool FreshCoveredPicture(IntPtr hwnd, string path, DateTime until, out int width, out int height, out string error)
    {
      width = 0; height = 0; error = null;
      bool mine = Watch(hwnd, null);
      Lifted lift = null;
      try
      {
        lift = new Lifted(hwnd);
        DateTime cap = DateTime.UtcNow.AddMilliseconds(2000);
        Thread.Sleep(300);
        while (FindRenderHost(hwnd) == IntPtr.Zero && DateTime.UtcNow < cap && DateTime.UtcNow < until) { lift.Raise(); Thread.Sleep(100); }
        if (!lift.Up || FindRenderHost(hwnd) == IntPtr.Zero) { error = CoveredOldSay; return false; }
        Thread.Sleep(300);
        if (DateTime.UtcNow > until) { error = CoveredOldSay; return false; }
        string e;
        Bitmap shot = CaptureWindow(hwnd, out e);
        if (shot == null) { error = e ?? "PrintWindow failed"; return false; }
        using (shot)
        {
          width = shot.Width; height = shot.Height;
          return SaveBitmap(shot, path, out error);
        }
      }
      finally
      {
        if (lift != null) lift.Down();
        if (mine) Release();
      }
    }

    bool Matches(UiRow r, Dictionary<string, object> control)
    {
      if (r == null || control == null) return false;
      string id = Str(control, "id");
      if (id.Length > 0 && r.id != id) return false;
      string role = Str(control, "role");
      if (role.Length > 0 && r.role != role) return false;
      string name = Str(control, "name");
      if (name.Length > 0 && r.name != name) return false;
      List<object> place = Arr(control.ContainsKey("place") ? control["place"] : null);
      if (place.Count == 4 && matchHwnd != IntPtr.Zero)
      {
        Native.RECT wr; RealRect(matchHwnd, out wr);
        int px = Convert.ToInt32(place[0], CultureInfo.InvariantCulture);
        int py = Convert.ToInt32(place[1], CultureInfo.InvariantCulture);
        int pw = Convert.ToInt32(place[2], CultureInfo.InvariantCulture);
        int ph = Convert.ToInt32(place[3], CultureInfo.InvariantCulture);
        int rx = r.sx - wr.Left, ry = r.sy - wr.Top;
        if (Math.Abs(rx - px) > 8 || Math.Abs(ry - py) > 8 || Math.Abs(r.sw - pw) > 8 || Math.Abs(r.sh - ph) > 8) return false;
      }
      return true;
    }

    bool StopHit(string path)
    {
      if (string.IsNullOrEmpty(path)) return false;
      try { return File.Exists(path); } catch { return false; }
    }

    // Was Stop pressed for the step that runs now? Asked before every real letter and every Enter,
    // and always before the look at the front window: between that look and the key nothing may
    // take time.
    string stepStop = "";
    bool StopNow { get { return StopHit(stepStop); } }

    bool UserActive(IntPtr hwnd, int quietMs, int waitQuietMs, string stopPath)
    {
      DateTime until = Cap(DateTime.UtcNow.AddMilliseconds(Math.Max(0, waitQuietMs)));
      while (true)
      {
        bool active = Native.GetForegroundWindow() == hwnd && Native.IdleMs() < (uint)Math.Max(1, quietMs);
        if (!active) return false;
        if (StopHit(stopPath)) return false;
        if (DateTime.UtcNow >= until) return true;
        Thread.Sleep(100);
      }
    }

    class StepResult
    {
      public bool did, gaveBack, hardStop;
      public bool? entered;
      public string way, reason, detail = "", value;
      public object left;
    }

    static bool IsZeroWidth(char c) { return char.IsWhiteSpace(c) || c == '\u200B' || c == '\u200C' || c == '\u200D' || c == '\uFEFF'; }
    static bool IsEmptyText(string v)
    {
      if (string.IsNullOrEmpty(v)) return true;
      foreach (char c in v) if (!IsZeroWidth(c)) return false;
      return true;
    }
    static string NormText(string s)
    {
      if (s == null) return "";
      s = s.Replace("\r\n", "\n").Replace('\r', '\n');
      int a = 0, b = s.Length;
      while (a < b && IsZeroWidth(s[a])) a++;
      while (b > a && IsZeroWidth(s[b - 1])) b--;
      return s.Substring(a, b - a);
    }
    static bool SameText(string a, string b) { return NormText(a) == NormText(b); }
    static string ShownValue(string val, string hint)
    {
      string v = val ?? "";
      if (hint != null && NormText(hint).Length > 0 && SameText(v, hint)) return "";
      return v;
    }
    static string CheckValue(int n) { return n == 1 ? "on" : n == 2 ? "mixed" : n == 0 ? "off" : "mixed"; }
    const string HungSay = "This program doesn't respond. Close it and open it again.";
    const string TooSlow = "Reading this window took too long.";
    const string TickStuck = "It was pressed once, but its tick didn't change.";
    static string TypeBefore(string raw, string hint)
    {
      string v = raw ?? "";
      if (hint != null && NormText(hint).Length > 0 && SameText(v, hint)) return "";
      return v;
    }
    // An unread text is null, never "": raw and value are both null when the field could not be read.
    static string RawOf(UiRow r) { return r == null ? null : (r.raw != null ? r.raw : r.value); }
    string stepHint = "";
    void ApplyStepHint(UiRow r)
    {
      if (r == null || NormText(r.hint).Length > 0) return;
      if (NormText(stepHint).Length > 0) r.hint = stepHint;
    }
    bool HintShowing(UiRow r, string text)
    {
      if (r == null) return false;
      ApplyStepHint(r);
      return NormText(r.hint).Length > 0 && SameText(text, r.hint);
    }
    bool FieldCleared(IntPtr hwnd, UiRow r, string av)
    {
      // Unread is not "cleared": only a readable value, or ClassicText of a real window handle,
      // can prove the field was emptied.
      if (av != null && (IsEmptyText(av) || HintShowing(r, av))) return true;
      if (r != null && r.native != IntPtr.Zero && Native.ClassOf(r.native).IndexOf("Chrome", StringComparison.OrdinalIgnoreCase) < 0)
      {
        string classic = ClassicText(r.native);
        return classic != null && (IsEmptyText(classic) || HintShowing(r, classic));
      }
      return false;
    }
    bool FieldHoldsText(IntPtr hwnd, UiRow r)
    {
      ApplyStepHint(r);
      string raw = RawOf(r);
      // Unread means it may hold something: clearing is not skipped.
      if (raw == null) return true;
      if (!IsEmptyText(raw)) return true;
      if (r != null && r.native != IntPtr.Zero && Native.ClassOf(r.native).IndexOf("Chrome", StringComparison.OrdinalIgnoreCase) < 0)
        return !IsEmptyText(ClassicText(r.native));
      return false;
    }
    string TickFresh(IntPtr hwnd, string id, bool kick)
    {
      if (kick) KickControl(hwnd, id, 300);
      UiRow r = FindFresh(hwnd, id);
      return r == null ? null : r.value;
    }
    bool WaitTickChanged(IntPtr hwnd, string id, string before, int seeMs, bool kick, out string after)
    {
      after = before;
      DateTime until = Cap(DateTime.UtcNow.AddMilliseconds(Math.Max(1, seeMs)));
      while (true)
      {
        after = TickFresh(hwnd, id, kick);
        if (after != null && before != null && after != before) return true;
        if (DateTime.UtcNow >= until || DateTime.UtcNow >= stepDeadline) return false;
        Thread.Sleep(80);
      }
    }
    static bool IsTickRole(string role) { return role == "check" || role == "radio"; }

    static bool IsWebWindow(IntPtr hwnd)
    {
      return Native.ClassOf(hwnd).IndexOf("Chrome_WidgetWin", StringComparison.OrdinalIgnoreCase) >= 0;
    }

    string uiaNoWay = "";

    static bool IsWorkBuddy(IntPtr hwnd)
    {
      uint pid; Native.GetWindowThreadProcessId(hwnd, out pid);
      try
      {
        string p = Process.GetProcessById((int)pid).ProcessName.ToLowerInvariant();
        return p == "workbuddyai-app";
      }
      catch { return false; }
    }

    static IntPtr FindRenderHost(IntPtr parent)
    {
      IntPtr found = IntPtr.Zero;
      if (parent == IntPtr.Zero) return found;
      Native.EnumChildWindows(parent, delegate(IntPtr c, IntPtr l)
      {
        if (Native.ClassOf(c).IndexOf("Chrome_RenderWidgetHostHWND", StringComparison.OrdinalIgnoreCase) >= 0)
        {
          found = c;
          return false;
        }
        return true;
      }, IntPtr.Zero);
      return found;
    }

    static bool PlaceInside(Native.RECT inner, Native.RECT outer)
    {
      int cx = (inner.Left + inner.Right) / 2;
      int cy = (inner.Top + inner.Bottom) / 2;
      return cx >= outer.Left && cx <= outer.Right && cy >= outer.Top && cy <= outer.Bottom;
    }

    IntPtr AskRoot(IntPtr hwnd, out string why)
    {
      why = "";
      if (!IsWorkBuddy(hwnd)) return hwnd;
      IntPtr page = FindRenderHost(hwnd);
      if (page != IntPtr.Zero) return page;

      uint pid; Native.GetWindowThreadProcessId(hwnd, out pid);
      Native.RECT wr; RealRect(hwnd, out wr);
      int normal = 0;
      List<IntPtr> parked = new List<IntPtr>();
      Native.EnumWindows(delegate(IntPtr h, IntPtr l)
      {
        uint p; Native.GetWindowThreadProcessId(h, out p);
        if (p != pid) return true;
        string cls = Native.ClassOf(h);
        if (cls.IndexOf("Chrome_WidgetWin_1", StringComparison.OrdinalIgnoreCase) >= 0 && Native.IsWindowVisible(h) && !Native.IsIconic(h) && Native.Title(h).Trim().Length > 0)
          normal++;
        if (cls.IndexOf("Chrome_WidgetWin_0", StringComparison.OrdinalIgnoreCase) >= 0)
        {
          IntPtr host = FindRenderHost(h);
          if (host != IntPtr.Zero) parked.Add(host);
        }
        return true;
      }, IntPtr.Zero);

      IntPtr placeMatch = IntPtr.Zero;
      int placeHits = 0;
      foreach (IntPtr host in parked)
      {
        Native.RECT hr; Native.GetWindowRect(host, out hr);
        if (PlaceInside(hr, wr)) { placeMatch = host; placeHits++; }
      }
      if (placeHits == 1) return placeMatch;
      if (placeHits == 0 && normal == 1 && parked.Count == 1) return parked[0];
      why = parked.Count == 0
        ? "WorkBuddy has no inner page to read."
        : "WorkBuddy's inner page may belong to another window.";
      return IntPtr.Zero;
    }

    // WorkBuddy is read by MSAA (IAccessible) from its inner page, never by UI Automation: a UIA
    // call on its window froze it for about 210 seconds when its page was drawn. Role 42 with
    // STATE_SYSTEM_FOCUSABLE is a field, 43 a button, 44 a tick box, 41 plain text.
    const string WbHint = "Ask anything. Use @ to add context and / for skills and commands.";
    const string WbNoPage = "WorkBuddy's inner page could not be read.";
    const string CoveredOldSay = "The window is covered, so a picture would be old.";
    const string MonitorOffSay = "The monitor is off, so a picture would be old.";

    // While the monitor is off, web pages draw nothing at all, covered or not. Windows tells its
    // state (0 off, 1 on, 2 dimmed) right after one asks to be told, and then with every change.
    static volatile int monitor = -1;
    static Native.PowerNote monitorNote;
    static bool MonitorOff()
    {
      try
      {
        if (monitorNote.call == null)
        {
          monitorNote.call = delegate(IntPtr context, uint type, IntPtr setting) { monitor = Marshal.ReadByte(setting, 20); return 0; };
          Guid display = new Guid("6fe69556-704a-47a0-8f24-c28d936fda47"); IntPtr handle;
          Native.PowerSettingRegisterNotification(ref display, 2, ref monitorNote, out handle);
          for (int i = 0; i < 25 && monitor < 0; i++) Thread.Sleep(20);
        }
      }
      catch {}
      return monitor == 0;
    }
    static readonly Guid IID_IAccessible = new Guid("618736e0-3c3d-11cf-810c-00aa00389b71");

    static List<KeyValuePair<int, IAccessible>> MsaaKids(IAccessible a, int max)
    {
      List<KeyValuePair<int, IAccessible>> list = new List<KeyValuePair<int, IAccessible>>();
      int c = 0;
      try { c = a.accChildCount; } catch { return list; }
      if (c <= 0) return list;
      if (c > max) c = max;
      int start = 0;
      while (start < c)
      {
        int n = Math.Min(64, c - start);
        object[] kids = new object[n];
        int got = 0;
        try { if (Native.AccessibleChildren(a, start, n, kids, out got) < 0) break; } catch { break; }
        if (got <= 0) break;
        for (int i = 0; i < got && i < n; i++)
        {
          IAccessible ch = kids[i] as IAccessible;
          if (ch != null) list.Add(new KeyValuePair<int, IAccessible>(start + i, ch));
        }
        start += got;
        if (got < n) break;
      }
      return list;
    }

    IAccessible MsaaRoot(IntPtr hwnd)
    {
      string why;
      IntPtr page = AskRoot(hwnd, out why);
      if (page == IntPtr.Zero) return null;
      try
      {
        Guid iid = IID_IAccessible;
        object got = null;
        if (Native.AccessibleObjectFromWindow(page, 0xFFFFFFFC, ref iid, out got) != 0) return null;
        return got as IAccessible;
      }
      catch { return null; }
    }

    // The text a WorkBuddy box holds: an empty Slate editor answers BOM + newline + the placeholder.
    static string MsaaFieldText(string raw, out string hint)
    {
      hint = WbHint;
      string v = raw ?? "";
      if (v.Length > 0 && v[0] == '\uFEFF') v = v.Substring(1);
      v = v.TrimStart('\r', '\n');
      if (v == WbHint) return "";
      return v;
    }

    // Every row of WorkBuddy's inner page by MSAA. Never calls UI Automation.
    List<UiRow> MsaaSnap(IntPtr hwnd, int budgetMs)
    {
      IAccessible root = MsaaRoot(hwnd);
      if (root == null) return null;
      List<UiRow> rows = new List<UiRow>();
      DateTime until = DateTime.UtcNow.AddMilliseconds(Math.Max(300, budgetMs));
      Queue<KeyValuePair<string, IAccessible>> q = new Queue<KeyValuePair<string, IAccessible>>();
      foreach (KeyValuePair<int, IAccessible> kid in MsaaKids(root, 500))
        q.Enqueue(new KeyValuePair<string, IAccessible>(kid.Key.ToString(CultureInfo.InvariantCulture), kid.Value));
      int count = 0, order = 0;
      while (q.Count > 0 && count < 2500 && DateTime.UtcNow < until)
      {
        KeyValuePair<string, IAccessible> item = q.Dequeue();
        count++;
        IAccessible a = item.Value;
        string path = item.Key;
        int ro = -1, state = 0;
        try
        {
          object roleObj = a.get_accRole(0);
          ro = roleObj is int ? (int)roleObj : -1;
          object stateObj = a.get_accState(0);
          state = stateObj is int ? (int)stateObj : 0;
        }
        catch { continue; }
        bool invisible = (state & 0x8000) != 0;   // STATE_SYSTEM_INVISIBLE
        bool offscreen = (state & 0x10000) != 0;  // STATE_SYSTEM_OFFSCREEN
        if (!invisible)
        {
          foreach (KeyValuePair<int, IAccessible> kid in MsaaKids(a, 500))
            q.Enqueue(new KeyValuePair<string, IAccessible>(path + "." + kid.Key.ToString(CultureInfo.InvariantCulture), kid.Value));
        }
        if (invisible || offscreen) continue;
        string role = null;
        if (ro == 42)
        {
          if ((state & 0x100000) == 0) continue;  // role 42 without STATE_SYSTEM_FOCUSABLE is not a field
          role = "field";
        }
        else if (ro == 43) role = "button";
        else if (ro == 44) role = "check";
        else if (ro == 41) role = "text";
        else continue;
        string name = "";
        try { name = (a.get_accName(0) ?? "").Trim(); } catch {}
        if ((role == "text" || role == "button" || role == "check") && name.Length == 0) continue;
        int sx = 0, sy = 0, sw = 0, sh = 0;
        try { a.accLocation(out sx, out sy, out sw, out sh, 0); } catch { continue; }
        if (sw < 1 || sh < 1) continue;
        UiRow r = new UiRow();
        r.id = "msaa:" + path;
        r.role = role;
        r.name = name.Length > 200 ? name.Substring(0, 200) : name;
        r.hint = ""; r.key = "";
        r.secret = false;
        r.on = (state & 0x1) == 0;                 // STATE_SYSTEM_UNAVAILABLE = switched off
        r.focused = (state & 0x4) != 0;            // STATE_SYSTEM_FOCUSED
        r.writable = role == "field";
        r.native = IntPtr.Zero;
        r.sx = sx; r.sy = sy; r.sw = sw; r.sh = sh;
        r.order = order++;
        if (role == "field")
        {
          string raw = null;
          try { raw = a.get_accValue(0); } catch { raw = null; }
          string hint;
          string shown = raw == null ? null : MsaaFieldText(raw, out hint);
          r.hint = WbHint;
          r.raw = shown;
          r.value = shown;
          if (shown == null) r.hint = WbHint;
        }
        else if (role == "check")
        {
          r.value = (state & 0x10) != 0 ? "on" : "off";
          r.raw = null;
        }
        else { r.value = null; r.raw = null; }
        rows.Add(r);
      }
      return rows;
    }

    // Covered, WorkBuddy's page sits in a hidden window and is old: draw it first, lifted as
    // PaintPage does. Null when its page is drawn already. Whoever calls it calls Down, always.
    Lifted LiftWorkBuddy(IntPtr hwnd, DateTime until)
    {
      RestoreGhost(hwnd);
      if (FindRenderHost(hwnd) != IntPtr.Zero) return null;
      Lifted lift = new Lifted(hwnd);
      // Its page is there after 0.25 to 0.4 s. If it doesn't come, the read goes on without it: the
      // tree of the page tells idle and busy also while it is covered.
      try
      {
        DateTime cap = DateTime.UtcNow.AddMilliseconds(1000);
        if (cap > until) cap = until;
        for (int i = 1; DateTime.UtcNow < cap; i++)
        {
          if (FindRenderHost(hwnd) != IntPtr.Zero) { Thread.Sleep(90); break; }
          if (i % 8 == 0) lift.Raise();
          Thread.Sleep(25);
        }
        return lift;
      }
      catch { lift.Down(); throw; }
    }

    IAccessible MsaaAt(IntPtr hwnd, string id)
    {
      if (string.IsNullOrEmpty(id) || !id.StartsWith("msaa:")) return null;
      IAccessible a = MsaaRoot(hwnd);
      if (a == null) return null;
      string rest = id.Substring(5);
      if (rest.Length == 0) return a;
      foreach (string part in rest.Split('.'))
      {
        int idx;
        if (!int.TryParse(part, NumberStyles.Integer, CultureInfo.InvariantCulture, out idx) || idx < 0) return null;
        IAccessible next = null;
        foreach (KeyValuePair<int, IAccessible> kid in MsaaKids(a, 500))
        {
          if (kid.Key == idx) { next = kid.Value; break; }
          if (kid.Key > idx) break;
        }
        if (next == null) return null;
        a = next;
      }
      return a;
    }

    static bool WbPlaceFits(UiRow r, Dictionary<string, object> control, Native.RECT wr)
    {
      List<object> place = Arr(control.ContainsKey("place") ? control["place"] : null);
      if (place.Count != 4) return true;
      int px = Convert.ToInt32(place[0], CultureInfo.InvariantCulture);
      int py = Convert.ToInt32(place[1], CultureInfo.InvariantCulture);
      int pw = Convert.ToInt32(place[2], CultureInfo.InvariantCulture);
      int ph = Convert.ToInt32(place[3], CultureInfo.InvariantCulture);
      return Math.Abs((r.sx - wr.Left) - px) <= 8 && Math.Abs((r.sy - wr.Top) - py) <= 8 && Math.Abs(r.sw - pw) <= 10 && Math.Abs(r.sh - ph) <= 10;
    }

    bool WbRowOf(List<UiRow> rows, Dictionary<string, object> control, Native.RECT wr, out UiRow row)
    {
      row = null;
      string id = control != null ? Str(control, "id") : "";
      string role = control != null ? Str(control, "role") : "";
      string name = control != null ? Str(control, "name") : "";
      if (rows != null)
      {
        foreach (UiRow r in rows) if (id.Length > 0 && r.id == id) { row = r; return true; }
        foreach (UiRow r in rows)
          if ((role.Length == 0 || r.role == role) && r.name == name && WbPlaceFits(r, control, wr)) { row = r; return true; }
      }
      return false;
    }

    static bool WbIsEmpty(string v) { return v != null && IsEmptyText(v); }

    // The field's text right now by MSAA, or null when it can't be read.
    string WbFieldNow(IntPtr hwnd, Dictionary<string, object> control, out string hint)
    {
      hint = WbHint;
      List<UiRow> rows = MsaaSnap(hwnd, 3000);
      Native.RECT wr; RealRect(hwnd, out wr);
      UiRow r;
      if (!WbRowOf(rows, control, wr, out r) || r.role != "field") return null;
      hint = r.hint ?? WbHint;
      return r.raw;
    }

    // The box must prove it has the focus before any key is sent: accSelect only asks. MSAA marks
    // the focused control with STATE_SYSTEM_FOCUSED, which MsaaSnap keeps in row.focused.
    bool WbFocusOk(IntPtr hwnd, Dictionary<string, object> control, int waitMs)
    {
      DateTime until = DateTime.UtcNow.AddMilliseconds(Math.Max(100, waitMs));
      while (true)
      {
        List<UiRow> now = MsaaSnap(hwnd, 1200);
        Native.RECT wr; RealRect(hwnd, out wr);
        UiRow r;
        if (now != null && WbRowOf(now, control, wr, out r) && r.role == "field" && r.focused) return true;
        if (DateTime.UtcNow >= until) return false;
        Thread.Sleep(80);
      }
    }

    // What a stopped own line says in its detail: the letters typed so far (up to 60) and how many
    // of the whole line they were.
    static string WbTypedSay(string why, string text, int typed)
    {
      int n = Math.Min(Math.Max(0, typed), text != null ? text.Length : 0);
      string shown = n == 0 ? "" : text.Substring(0, Math.Min(n, 60)) + (n > 60 ? "..." : "");
      return why + "; typed so far: \"" + shown + "\" (" + n.ToString(CultureInfo.InvariantCulture) + " of " + (text != null ? text.Length : 0).ToString(CultureInfo.InvariantCulture) + " letters)";
    }

    void WbKey(IntPtr hwnd, int vk)
    {
      Native.Send(hwnd, 0x0100, new IntPtr(vk), new IntPtr(1), 500);
      Native.Send(hwnd, 0x0101, new IntPtr(vk), unchecked((IntPtr)(int)0xC0000001), 500);
    }

    // Ctrl+A and Backspace posted to that window (own way). Chromium needs the modifier as keys.
    void WbCtrlABack(IntPtr hwnd)
    {
      Native.Send(hwnd, 0x0100, new IntPtr(0x11), new IntPtr(1), 500);
      Native.Send(hwnd, 0x0100, new IntPtr(0x41), new IntPtr(1), 500);
      Native.Send(hwnd, 0x0101, new IntPtr(0x41), unchecked((IntPtr)(int)0xC0000001), 500);
      Native.Send(hwnd, 0x0101, new IntPtr(0x11), unchecked((IntPtr)(int)0xC0000001), 500);
      Thread.Sleep(100);
      WbKey(hwnd, 0x08);
    }

    // A step on WorkBuddy entirely by MSAA and keys: not one UI Automation call (UIA froze it for
    // about 210 seconds). Press = accDoDefaultAction; focus = accSelect(TAKEFOCUS); its Slate box
    // takes only keys, cleared with Ctrl+A and Backspace. Covered, the page is drawn first and the
    // window put back always. front stays the last way.
    Dictionary<string, object> WorkBuddyStep(object id, IntPtr hwnd, Dictionary<string, object> job, string doWhat, int timeoutMsJob, string stopPath)
    {
      Stopwatch sw = Stopwatch.StartNew();
      string text = Str(job, "text", "");
      bool clear = Flag(job, "clear", false);
      bool enterKey = Flag(job, "enter", false);
      int seeMs = Math.Max(1, Math.Min(Int(job, "seeMs", 2500), Math.Max(1, timeoutMsJob - 1500)));
      int quietMs = Int(job, "quietMs", 2000), waitQuietMs = Int(job, "waitQuietMs", 0);
      Dictionary<string, object> control = null;
      object co;
      if (job.TryGetValue("control", out co) && co is Dictionary<string, object>) control = (Dictionary<string, object>)co;
      List<object> waysL = Arr(job.ContainsKey("ways") ? job["ways"] : null);
      List<string> ways = new List<string>();
      foreach (object w in waysL) { string s = Convert.ToString(w, CultureInfo.InvariantCulture).ToLowerInvariant(); if (s == "own" || s == "front" || s == "direct") ways.Add(s); }
      if (ways.Count == 0) { ways.Add("own"); ways.Add("front"); }
      Lifted lift = null;
      Dictionary<string, object> lastFail = null;
      Dictionary<string, object> result = null;
      bool gaveBack = false;
      try
      {
        lift = LiftWorkBuddy(hwnd, stepDeadline);
        if (doWhat == "fly")
        {
          Dictionary<string, object> fly = Ok(id);
          fly["way"] = null; fly["did"] = false; fly["flew"] = false; fly["at"] = null; fly["value"] = null; fly["left"] = null;
          fly["ms"] = (int)sw.ElapsedMilliseconds;
          return fly;
        }
        Native.RECT wr; RealRect(hwnd, out wr);
        List<UiRow> rows = MsaaSnap(hwnd, Math.Min(4000, Math.Max(300, (int)(stepDeadline - DateTime.UtcNow).TotalMilliseconds)));
        UiRow row = null;
        if (control != null && Str(control, "id").Length > 0 && !WbRowOf(rows, control, wr, out row))
          return Fail(id, "changed", "The control moved or changed; nothing was touched.");
        if (doWhat == "click")
        {
          if (row == null && rows != null) { foreach (UiRow rb in rows) if (rb.role == "button") { row = rb; break; } }
          if (row == null || row.role != "button") return Fail(id, "no_way", "That control is not a button.");
          IAccessible a = MsaaAt(hwnd, row.id);
          bool pressed = false;
          if (UserCame(hwnd)) return Fail(id, "user_active", UserHere);
          if (a != null) { try { a.accDoDefaultAction(0); pressed = true; } catch { pressed = false; } }
          guard.Sent();
          if (!pressed) return Fail(id, "no_way", "The button did not answer a press.");
          guard.WatchOn(stepDeadline);
          Dictionary<string, object> okc = Ok(id);
          okc["way"] = ways.Count > 0 ? ways[0] : "own"; okc["did"] = pressed; okc["flew"] = false; okc["at"] = null; okc["value"] = null; okc["left"] = null;
          okc["ms"] = (int)sw.ElapsedMilliseconds;
          return okc;
        }
        if (doWhat != "type") return Fail(id, "no_way", "That step is not supported in WorkBuddy.");
        UiRow fieldRow;
        if (control == null || !WbRowOf(rows, control, wr, out fieldRow) || fieldRow.role != "field")
          return Fail(id, "changed", "The control moved or changed; nothing was touched.");
        control = new Dictionary<string, object>();
        control["id"] = fieldRow.id; control["role"] = fieldRow.role; control["name"] = fieldRow.name; control["hint"] = fieldRow.hint;
        control["place"] = new List<object> { fieldRow.sx - wr.Left, fieldRow.sy - wr.Top, fieldRow.sw, fieldRow.sh };
        foreach (string way in ways)
        {
          if (way == "direct") { lastFail = Fail(id, "no_way", "A text set from outside doesn't count in WorkBuddy; only keys do."); lastFail["way"] = "direct"; continue; }
          if (StopHit(stopPath)) { Dictionary<string, object> st = Fail(id, "stopped", "Stopped by stop file"); st["way"] = way; return st; }
          if (guard.UserIn) { lastFail = Fail(id, "user_active", UserHere); lastFail["way"] = way; return lastFail; }
          if (DateTime.UtcNow >= stepDeadline) break;
          gaveBack = false;
          try
          {
            string hint;
            string before = WbFieldNow(hwnd, control, out hint);
            if (before == null) { lastFail = Fail(id, "failed", "Its chat box can't be read; nothing was typed."); lastFail["way"] = way; continue; }
            if (way == "front")
            {
              // HARM: the front way takes the real keyboard for a moment. Wait for a pause
              // ANYWHERE (not only in WorkBuddy's own window), then prove WorkBuddy is the front
              // window before every real key below (SendCtrlA/SendBackspace/SendUnicode/SendEnterKey).
              DateTime pauseUntil = Cap(DateTime.UtcNow.AddMilliseconds(Math.Max(0, waitQuietMs)));
              while (Native.IdleMs() < (uint)Math.Max(1, quietMs))
              {
                if (StopHit(stopPath)) { Dictionary<string, object> stw = Fail(id, "stopped", "Stopped by stop file"); stw["way"] = way; return stw; }
                if (DateTime.UtcNow >= pauseUntil) { lastFail = Fail(id, "user_active", "User is active; no pause in time"); lastFail["way"] = way; return lastFail; }
                Thread.Sleep(100);
              }
              guard.KeepFront(true);
              if (Native.IsIconic(hwnd)) Native.ShowWindow(hwnd, 9);
              Native.Activate(hwnd);
              DateTime takeUntil = DateTime.UtcNow.AddMilliseconds(1500);
              while (DateTime.UtcNow < takeUntil && Native.GetForegroundWindow() != hwnd) Thread.Sleep(40);
              if (guard.UserMoved || guard.UserIn) { lastFail = Fail(id, "user_active", guard.UserIn ? UserHere : UserAway); lastFail["way"] = "front"; return lastFail; }
              if (Native.GetForegroundWindow() != hwnd) { lastFail = Fail(id, "no_way", "Windows kept the window in the background."); lastFail["way"] = "front"; continue; }
            }
            // Told that it is active, its page takes letters behind other windows. Without that it asks
            // for the front itself when it gets the focus, and the letters are lost.
            else OwnActivate(hwnd);
            IAccessible fa = MsaaAt(hwnd, fieldRow.id);
            if (fa != null) { try { fa.accSelect(1, 0); } catch {} }
            Thread.Sleep(120);
            if (!WbFocusOk(hwnd, control, Math.Min(seeMs, 1500)))
            {
              if (guard.UserIn || (way == "front" && guard.UserMoved)) { lastFail = Fail(id, "user_active", guard.UserIn ? UserHere : UserAway); lastFail["way"] = way; return lastFail; }
              lastFail = Fail(id, "no_way", "the box didn't take the focus; no key was sent");
              lastFail["way"] = way; lastFail["did"] = false; lastFail["value"] = null;
              continue;
            }
            if (clear && before.Length > 0)
            {
              // Posted Ctrl+A does not select in Chromium/Slate (only real keys do): the own way
              // leaves the old text alone and lets the front way clear it.
              if (way != "front")
              {
                lastFail = Fail(id, "no_way", "clear: the old text could not be removed; nothing typed");
                lastFail["way"] = way; lastFail["did"] = false; lastFail["value"] = null;
                continue;
              }
              DateTime clearUntil = DateTime.UtcNow.AddMilliseconds(Math.Min(seeMs, Math.Max(500, (int)(stepDeadline - DateTime.UtcNow).TotalMilliseconds)));
              bool emptied = false;
              string av = before;
              while (true)
              {
                if (SendCtrlA(hwnd)) Thread.Sleep(70);
                if (StopNow) { lastFail = Fail(id, "stopped", "Stopped by stop file"); lastFail["way"] = way; return lastFail; }
                if (FrontOver(hwnd)) { lastFail = Fail(id, "user_active", "The front window changed before taking back."); lastFail["way"] = way; return lastFail; }
                SendBackspace();
                Thread.Sleep(140);
                string h2;
                av = WbFieldNow(hwnd, control, out h2);
                if (WbIsEmpty(av)) { emptied = true; break; }
                if (DateTime.UtcNow >= clearUntil) break;
              }
              if (!emptied)
              {
                lastFail = Fail(id, "no_way", "clear: the old text could not be removed; nothing typed");
                lastFail["way"] = way; lastFail["did"] = false; lastFail["value"] = null;
                continue;
              }
              before = "";
            }
            if (text.Length > 0 || enterKey)
            {
              bool typed = true;
              if (text.Length > 0)
              {
                if (way == "front")
                {
                  int sent = SendUnicode(text, hwnd);
                  typed = sent == text.Length;
                  if (!typed && StopNow) { lastFail = Fail(id, "stopped", WbTypedSay("Stopped by stop file", text, sent)); lastFail["way"] = way; return lastFail; }
                  if (!typed && FrontOver(hwnd)) { lastFail = Fail(id, "user_active", OnlySent(sent, text)); lastFail["way"] = way; return lastFail; }
                }
                else
                {
                  try { OwnType(hwnd, text, stopPath); typed = true; }
                  catch (OperationCanceledException)
                  {
                    Dictionary<string, object> st = Fail(id, "stopped", WbTypedSay("Stopped by stop file", text, ownTypedCount));
                    st["way"] = way; st["did"] = false; st["value"] = null;
                    return st;
                  }
                  catch (InvalidOperationException ex)
                  {
                    if (ex.Message == "user_active")
                    {
                      Dictionary<string, object> ua = Fail(id, "user_active", WbTypedSay("User is active in this window", text, ownTypedCount));
                      ua["way"] = way; ua["did"] = false; ua["value"] = null;
                      return ua;
                    }
                    throw;
                  }
                }
              }
              string afterVal = null;
              bool seen = false;
              DateTime readUntil = DateTime.UtcNow.AddMilliseconds(Math.Min(seeMs, Math.Max(300, (int)(stepDeadline - DateTime.UtcNow).TotalMilliseconds)));
              while (DateTime.UtcNow < readUntil)
              {
                string h3;
                afterVal = WbFieldNow(hwnd, control, out h3);
                bool okNow = afterVal != null && (clear ? (text.Length == 0 ? WbIsEmpty(afterVal) : SameText(afterVal, text)) : (text.Length > 0 && afterVal.Contains(text) && afterVal != before));
                if (okNow) { seen = true; break; }
                Thread.Sleep(90);
              }
              if (!seen && text.Length > 0)
              {
                lastFail = Fail(id, "no_way", "Text not seen in its chat box; nothing more typed");
                lastFail["way"] = way; lastFail["did"] = false; lastFail["value"] = afterVal;
                continue;
              }
              bool gone = false, entered = false;
              if (enterKey)
              {
                if (way == "front") Thread.Sleep(70);
                if (StopNow) { lastFail = Fail(id, "stopped", "Stopped by stop file." + NoEnter); lastFail["way"] = way; return lastFail; }
                if (guard.UserIn) { lastFail = Fail(id, "user_active", UserHere + NoEnter); lastFail["way"] = way; return lastFail; }
                if (way == "front")
                {
                  if (FrontOver(hwnd)) { lastFail = Fail(id, "user_active", "The front window changed before Enter; Enter was not sent."); lastFail["way"] = way; return lastFail; }
                  entered = SendEnterKey();
                }
                else { Native.Send(hwnd, 0x0100, new IntPtr(0x0D), new IntPtr(0x001C0001), 500); Native.Send(hwnd, 0x0101, new IntPtr(0x0D), unchecked((IntPtr)(int)0xC01C0001), 500); entered = true; }
                guard.Sent();
                DateTime leftUntil = DateTime.UtcNow.AddMilliseconds(1500);
                while (DateTime.UtcNow < leftUntil)
                {
                  Thread.Sleep(120);
                  string h4;
                  string now = WbFieldNow(hwnd, control, out h4);
                  if (now != null && (text.Length == 0 ? WbIsEmpty(now) : !now.Contains(text))) { gone = true; break; }
                }
                // The agreement says value is what stands in the field afterwards: read it again
                // after Enter, null when it can't be read.
                string hAfter;
                string afterEnter = WbFieldNow(hwnd, control, out hAfter);
                afterVal = afterEnter;
                hint = hAfter;
              }
              Dictionary<string, object> okr = Ok(id);
              okr["way"] = way; okr["did"] = seen; okr["flew"] = false; okr["at"] = null;
              okr["value"] = afterVal == null ? null : ShownValue(afterVal, hint);
              okr["left"] = enterKey ? (object)gone : null;
              if (enterKey) okr["entered"] = entered;
              okr["ms"] = (int)sw.ElapsedMilliseconds;
              result = okr;
              break;
            }
            Dictionary<string, object> okt = Ok(id);
            string hNow;
            string nowVal = WbFieldNow(hwnd, control, out hNow);
            bool clearedOk = clear && WbIsEmpty(nowVal);
            okt["way"] = way; okt["did"] = clearedOk; okt["flew"] = false; okt["at"] = null; okt["value"] = nowVal == null ? null : ShownValue(nowVal, hNow); okt["left"] = null;
            okt["ms"] = (int)sw.ElapsedMilliseconds;
            result = okt;
            break;
          }
          finally
          {
            if (way == "front") guard.KeepFront(false);
            else OwnCleanup(hwnd);
            gaveBack = guard.GiveBack();
            if (way == "front" && result != null) result["gaveBack"] = gaveBack;
            else if (way == "front" && lastFail != null) lastFail["gaveBack"] = gaveBack;
          }
        }
        if (result != null)
        {
          guard.WatchOn(stepDeadline);
          return result;
        }
        if (lastFail != null) return lastFail;
        return Fail(id, "no_way", "No way led into its chat box.");
      }
      finally
      {
        if (lift != null) lift.Down();
      }
    }

    AutomationElement UiaRoot(IntPtr hwnd)
    {
      string why;
      IntPtr ask = AskRoot(hwnd, out why);
      uiaNoWay = why ?? "";
      if (ask == IntPtr.Zero) return null;
      try { return AutomationElement.FromHandle(ask); } catch { return null; }
    }

    bool KickControl(IntPtr hwnd, string id, int waitMs = 300)
    {
      bool kicked = false;
      Mta(delegate()
      {
        try
        {
          AutomationElement root = UiaRoot(hwnd);
          if (root == null) return 0;
          CacheRequest cr = MakeCache();
          using (cr.Activate())
          {
            AutomationElementCollection all = root.FindAll(TreeScope.Descendants, OnScreen());
            foreach (AutomationElement el in all)
            {
              try
              {
                if (id != null && id.Length > 0 && CachedIdOf(el) != id) continue;
                object sp;
                if (!el.TryGetCurrentPattern(ScrollItemPattern.Pattern, out sp)) continue;
                ((ScrollItemPattern)sp).ScrollIntoView();
                kicked = true;
                break;
              }
              catch {}
            }
          }
        }
        catch {}
        return 0;
      });
      if (kicked && waitMs > 0) Thread.Sleep(waitMs);
      return kicked;
    }

    void KickFields(IntPtr hwnd)
    {
      int ignored;
      if (!TryMta(delegate()
      {
        try
        {
          AutomationElement root = UiaRoot(hwnd);
          if (root == null) return 0;
          CacheRequest cr = MakeCache();
          using (cr.Activate())
          {
            AutomationElementCollection all = root.FindAll(TreeScope.Descendants, OnScreen());
            int kicked = 0;
            foreach (AutomationElement el in all)
            {
              try
              {
                AutomationElement.AutomationElementInformation info = el.Cached;
                if (info.IsOffscreen || info.IsPassword) continue;
                bool writable;
                ValOf(el, out writable);
                if (RoleOf(info.ControlType, writable) != "field") continue;
                object sp;
                if (!el.TryGetCurrentPattern(ScrollItemPattern.Pattern, out sp)) continue;
                ((ScrollItemPattern)sp).ScrollIntoView();
                kicked++;
                if (kicked >= 5) break;
              }
              catch {}
            }
          }
        }
        catch {}
        return 0;
      }, Math.Max(1, uiaMs), out ignored)) throw new TimeoutException(TooSlow);
      Thread.Sleep(300);
    }

    UiRow FindFreshLoose(IntPtr hwnd, string id, UiRow template)
    {
      return Mta(delegate()
      {
        List<UiRow> list = Snap(hwnd);
        foreach (UiRow x in list) if (x.id == id) { ApplyStepHint(x); return x; }
        if (template == null) return null;
        UiRow best = null;
        int bestD = int.MaxValue;
        foreach (UiRow x in list)
        {
          if (x.role != template.role || x.secret) continue;
          int d = Math.Abs(x.sx - template.sx) + Math.Abs(x.sy - template.sy);
          if (d <= 16 && d < bestD) { best = x; bestD = d; }
        }
        ApplyStepHint(best);
        return best;
      });
    }

    UiRow FindFresh(IntPtr hwnd, string id)
    {
      return FindFreshLoose(hwnd, id, null);
    }

    bool FieldFocused(IntPtr hwnd, string id)
    {
      UiRow r = FindFresh(hwnd, id);
      return r != null && r.focused;
    }

    bool SelectAllUia(IntPtr hwnd, string id)
    {
      return Mta(delegate()
      {
        try
        {
          AutomationElement root = UiaRoot(hwnd);
          if (root == null) return false;
          CacheRequest cr = MakeCache();
          using (cr.Activate())
          {
            AutomationElementCollection all = root.FindAll(TreeScope.Descendants, Condition.TrueCondition);
            foreach (AutomationElement el in all)
            {
              try
              {
                if (IdOf(el) != id) continue;
                object tpObj;
                if (!el.TryGetCurrentPattern(TextPattern.Pattern, out tpObj)) return false;
                TextPattern tp = (TextPattern)tpObj;
                TextPatternRange range = tp.DocumentRange;
                range.Select();
                return true;
              }
              catch {}
            }
          }
        }
        catch {}
        return false;
      });
    }

    string ValueOf(UiRow r) { return r == null || r.secret ? null : r.value; }

    // Has the text left the field? `now` is what stands there then, null when it can't be read.
    bool WaitLeft(IntPtr hwnd, string controlId, string text, bool secret, string role, string name, out string why, out string now)
    {
      why = ""; now = null;
      if (secret) { why = "Password field is never read."; return false; }
      DateTime until = Cap(DateTime.UtcNow.AddMilliseconds(1500));
      bool everFound = false;
      while (DateTime.UtcNow < until && DateTime.UtcNow < stepDeadline)
      {
        KickControl(hwnd, controlId, 200);
        int rem = Math.Max(1, (int)(Cap(DateTime.UtcNow.AddMilliseconds(1000)) - DateTime.UtcNow).TotalMilliseconds);
        UiRow r = Mta(delegate()
        {
          List<UiRow> list = Snap(hwnd, rem);
          foreach (UiRow x in list) if (x.id == controlId) return x;
          foreach (UiRow x in list) if (x.role == role && !x.secret && (x.name == name || IsEmptyText(name))) return x;
          return null;
        });
        ApplyStepHint(r);
        now = r == null || RawOf(r) == null ? null : ShownValue(RawOf(r), r.hint);
        if (now == null) { Thread.Sleep(80); continue; }
        everFound = true;
        if (IsEmptyText(now) || (text != null && text.Length > 0 && !now.Contains(text))) return true;
        Thread.Sleep(80);
      }
      why = DateTime.UtcNow >= stepDeadline ? "Reading this window took too long." : (everFound ? "Text stayed in the field after Enter." : "The field could not be found again after Enter.");
      return false;
    }

    static string TickOfElement(AutomationElement el, bool web)
    {
      try
      {
        if (web)
        {
          object sp;
          if (el.TryGetCurrentPattern(ScrollItemPattern.Pattern, out sp)) ((ScrollItemPattern)sp).ScrollIntoView();
        }
      }
      catch {}
      try
      {
        object tp;
        if (el.TryGetCurrentPattern(TogglePattern.Pattern, out tp))
          return CheckValue((int)((TogglePattern)tp).Current.ToggleState);
      }
      catch {}
      try
      {
        object sip;
        if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out sip))
          return ((SelectionItemPattern)sip).Current.IsSelected ? "on" : "off";
      }
      catch {}
      return null;
    }

    string ScrollSignature(IntPtr hwnd, AutomationElement target)
    {
      try
      {
        object p;
        if (target != null && target.TryGetCurrentPattern(ScrollPattern.Pattern, out p))
        {
          ScrollPattern sp = (ScrollPattern)p;
          return "p:" + sp.Current.VerticalScrollPercent.ToString("0.###", CultureInfo.InvariantCulture) + "," + sp.Current.HorizontalScrollPercent.ToString("0.###", CultureInfo.InvariantCulture);
        }
      }
      catch {}
      List<UiRow> rows = Snap(hwnd);
      if (rows == null) return "";
      StringBuilder b = new StringBuilder();
      foreach (UiRow r in rows) b.Append(r.id).Append('@').Append(r.sx).Append(',').Append(r.sy).Append(';');
      return b.ToString();
    }

    int DirectScrollWindow(IntPtr hwnd, List<UiRow> rows, int amount, int seeMs, StepResult res)
    {
      AutomationElement root = UiaRoot(hwnd);
      if (root == null) { res.reason = "no_way"; res.detail = uiaNoWay.Length > 0 ? uiaNoWay : "WorkBuddy has no inner page to read."; res.hardStop = true; return 0; }
      AutomationElement best = null;
      int bestArea = -1;
      bool bestDoc = false;
      CacheRequest cr = MakeCache();
      using (cr.Activate())
      {
        AutomationElementCollection all = root.FindAll(TreeScope.Descendants, Condition.TrueCondition);
        foreach (AutomationElement el in all)
        {
          try
          {
            object p;
            if (!el.TryGetCurrentPattern(ScrollPattern.Pattern, out p)) continue;
            ScrollPattern sp = (ScrollPattern)p;
            if (!sp.Current.VerticallyScrollable && !sp.Current.HorizontallyScrollable) continue;
            Rect br = el.Current.BoundingRectangle;
            int area = (int)Math.Max(0, br.Width) * (int)Math.Max(0, br.Height);
            bool doc = el.Current.ControlType == ControlType.Document;
            if (best == null || (doc && !bestDoc) || (doc == bestDoc && area > bestArea))
            {
              best = el; bestArea = area; bestDoc = doc;
            }
          }
          catch {}
        }
      }
      if (best == null) { res.detail = "Nothing moved. It is at its end already, or it can't scroll."; res.did = false; return 0; }
      string beforeSig = ScrollSignature(hwnd, best);
      string sv;
      bool moved = TryScroll(best, amount, out sv);
      res.value = sv;
      DateTime until = Cap(DateTime.UtcNow.AddMilliseconds(seeMs));
      while (!moved && DateTime.UtcNow < until)
      {
        Thread.Sleep(80);
        if (ScrollSignature(hwnd, best) != beforeSig) { moved = true; break; }
      }
      res.did = moved;
      if (!moved) res.detail = "Nothing moved. It is at its end already, or it can't scroll.";
      return 0;
    }

    StepResult DirectStep(IntPtr hwnd, Dictionary<string, object> control, string doWhat, string text, bool clear, bool enterKey, int times, int amount, int seeMs)
    {
      StepResult res = new StepResult();
      res.way = "direct";
      bool directEnterFocus = false;
      TypeProgress typing = progress;
      try
      {
        Mta(delegate()
        {
          List<UiRow> rows = Snap(hwnd);
          if (rows == null) { res.reason = "failed"; res.detail = TooSlow; res.hardStop = true; return 0; }
          if (doWhat == "scroll" && (control == null || Str(control, "id").Length == 0))
          {
            return DirectScrollWindow(hwnd, rows, amount, seeMs, res);
          }
          if (control == null) { res.reason = "changed"; res.detail = "The control isn't the same any more."; res.hardStop = true; return 0; }
          string wanted = Str(control, "id");
          UiRow row = null;
          foreach (UiRow r in rows) if (r.id == wanted) { row = r; break; }
          matchHwnd = hwnd;
          if (row == null || !Matches(row, control)) { res.reason = "changed"; res.detail = "The control isn't the same any more."; res.hardStop = true; return 0; }
          ApplyStepHint(row);
          AutomationElement root = UiaRoot(hwnd);
          if (root == null) { res.reason = "no_way"; res.detail = uiaNoWay.Length > 0 ? uiaNoWay : "WorkBuddy has no inner page to read."; res.hardStop = true; return 0; }
          CacheRequest cr = MakeCache();
          AutomationElement target = null;
          using (cr.Activate())
          {
            AutomationElementCollection all = root.FindAll(TreeScope.Descendants, Condition.TrueCondition);
            foreach (AutomationElement el in all)
            {
              try { if (IdOf(el) == row.id) { target = el; break; } } catch {}
            }
          }
          if (target == null) { res.reason = "changed"; res.detail = "Control disappeared."; res.hardStop = true; return 0; }
          if (doWhat == "type")
          {
            if (RawOf(row) == null) { Unread(res); return 0; }
            try
            {
              if (target.Current.ControlType == ControlType.Document)
              {
                res.did = false;
                res.detail = "direct cannot fill a contenteditable/document box";
                return 0;
              }
            }
            catch {}
            ValuePattern vp;
            try { vp = (ValuePattern)target.GetCurrentPattern(ValuePattern.Pattern); } catch { res.detail = "No fill pattern"; return 0; }
            bool ro;
            string cur;
            string hint = "";
            try { hint = (target.Current.HelpText ?? "").Trim(); } catch {}
            if (NormText(hint).Length == 0) hint = row.hint ?? "";
            try { ro = vp.Current.IsReadOnly; cur = vp.Current.Value ?? ""; } catch (Exception ex) { res.detail = ex.Message; return 0; }
            if (ro) { res.detail = "Field is read only"; return 0; }
            string before = clear ? cur : TypeBefore(cur, hint);
            string want = clear ? text : before + text;
            if (UserCame(hwnd)) { ForUser(res, UserHere); return 0; }
            try { HandOver(typing, text, want, vp.SetValue); } catch (Exception ex) { res.detail = ex.Message; return 0; }
            guard.Round();
            string after = "";
            DateTime readUntil = Cap(DateTime.UtcNow.AddMilliseconds(seeMs));
            while (DateTime.UtcNow < readUntil)
            {
              try
              {
                object sp;
                if (target.TryGetCurrentPattern(ScrollItemPattern.Pattern, out sp)) ((ScrollItemPattern)sp).ScrollIntoView();
              }
              catch {}
              Thread.Sleep(300);
              try { after = vp.Current.Value ?? ""; } catch {}
              bool okNow = clear ? (text.Length == 0 ? (IsEmptyText(after) || SameText(after, hint)) : SameText(after, text)) : (text.Length > 0 && after.Contains(text) && !SameText(after, before));
              if (okNow) break;
              Thread.Sleep(100);
            }
            res.value = ShownValue(after, hint);
            res.did = clear ? (text.Length == 0 ? (IsEmptyText(after) || SameText(after, hint)) : SameText(after, text)) : (text.Length > 0 && after.Contains(text) && !SameText(after, before));
            if ((!res.did || enterKey) && UserCame(hwnd)) { ForUser(res, UserHere + (res.did ? NoEnter : "")); return 0; }
            if (!res.did && clear && text.Length > 0 && after != null && NormText(after).EndsWith(NormText(text)))
            {
              try { vp.SetValue(TypeBefore(cur, hint)); res.detail = "Text not replaced exactly; old text put back with ValuePattern"; }
              catch { res.detail = "Text not replaced exactly; old text could not be put back"; }
              return 0;
            }
            if (!res.did) { res.detail = "Text not seen in field"; return 0; }
            if (enterKey)
            {
              bool focusOk = false;
              DateTime fUntil = Cap(DateTime.UtcNow.AddMilliseconds(seeMs));
              while (!guard.UserIn)
              {
                try
                {
                  object sp;
                  if (target.TryGetCurrentPattern(ScrollItemPattern.Pattern, out sp)) ((ScrollItemPattern)sp).ScrollIntoView();
                  Thread.Sleep(150);
                  target.SetFocus();
                  guard.Round();
                  Thread.Sleep(120);
                  AutomationElement fe = AutomationElement.FocusedElement;
                  if (fe != null && IdOf(fe) == wanted) { focusOk = true; break; }
                }
                catch {}
                if (DateTime.UtcNow >= fUntil || DateTime.UtcNow >= stepDeadline) break;
                Thread.Sleep(100);
              }
              directEnterFocus = focusOk;
            }
            return 0;
          }
          if (doWhat == "click")
          {
            bool tick = IsTickRole(row.role);
            bool web = IsWebWindow(hwnd);
            string beforeTick = tick ? TickOfElement(target, web) : null;
            if (tick && row.role == "radio" && beforeTick == "on")
            {
              res.did = beforeTick == "on"; res.value = "on"; res.detail = "";
              return 0;
            }
            if (UserCame(hwnd)) { ForUser(res, UserHere); return 0; }
            int repeat = Math.Max(1, Math.Min(2, times));
            bool did = false;
            for (int k = 0; k < repeat && !did; k++)
            {
              bool accepted = TryInvoke(target);
              if (accepted) { did = accepted; break; }
              accepted = TryToggle(target);
              if (accepted) { did = accepted; break; }
              accepted = TrySelect(target);
              if (accepted) { did = accepted; break; }
              accepted = TryExpand(target);
              if (accepted) { did = accepted; break; }
            }
            if (!did) { res.detail = "No press pattern"; return 0; }
            guard.Sent();
            guard.Round();
            if (tick)
            {
              string afterTick;
              bool changed = WaitTickChanged(hwnd, row.id, beforeTick, seeMs, web, out afterTick);
              res.value = afterTick;
              if (changed) { res.did = changed; return 0; }
              res.did = false; res.reason = "failed"; res.detail = TickStuck; res.hardStop = true;
              return 0;
            }
            res.did = did;
            return 0;
          }
          if (doWhat == "scroll")
          {
            string beforeSig = ScrollSignature(hwnd, target);
            string sv;
            bool moved = TryScroll(target, amount, out sv);
            res.value = sv;
            if (!moved) TryScrollIntoView(target);
            guard.Round();
      DateTime until = Cap(DateTime.UtcNow.AddMilliseconds(seeMs));
      while (!moved && DateTime.UtcNow < until)
      {
        Thread.Sleep(80);
        if (ScrollSignature(hwnd, target) != beforeSig) { moved = true; break; }
      }
            if (!moved && ScrollSignature(hwnd, target) != beforeSig) moved = true;
            res.did = moved;
            if (!moved) res.detail = "Nothing moved. It is at its end already, or it can't scroll.";
            return 0;
          }
          res.detail = "Unsupported direct action";
          return 0;
        });
      }
      catch (Exception ex) { res.detail = ex.Message; if (ex is TimeoutException || ex.Message == HungSay) { res.reason = "failed"; res.hardStop = true; } }
      if (doWhat == "type" && enterKey && res.reason != "user_active")
      {
        if (res.did && UserCame(hwnd)) return ForUser(res, UserHere + NoEnter);
        if (res.did && StopNow) return Halted(res, "." + NoEnter);
        if (res.did && directEnterFocus)
        {
          bool es = SendEnterOwn(hwnd, null);
          guard.Sent();
          res.entered = es;
          string why, now;
          bool left = WaitLeft(hwnd, Str(control, "id"), text, false, Str(control, "role"), Str(control, "name"), out why, out now);
          res.left = left;
          res.value = now;
          if (!left && why.Length > 0) res.detail = (res.detail.Length > 0 ? res.detail + "; " : "") + why;
        }
        else
        {
          res.entered = false;
          res.left = false;
          if (res.did) res.detail = "Focus was not confirmed in the field before Enter; press the Send button next.";
        }
      }
      return res;
    }

    bool SendEnterOwn(IntPtr hwnd, UiRow row)
    {
      IntPtr target = hwnd;
      if (row != null && row.native != IntPtr.Zero && Native.ClassOf(row.native).IndexOf("Chrome", StringComparison.OrdinalIgnoreCase) < 0) target = row.native;
      bool kd = Native.Send(target, 0x0100, new IntPtr(0x0D), new IntPtr(0x001C0001), 500);
      bool ku = Native.Send(target, 0x0101, new IntPtr(0x0D), unchecked((IntPtr)(int)0xC01C0001), 500);
      return kd && ku;
    }

    // Afterwards the window hears that it isn't active any more. One that stands in front is
    // active: told otherwise, it would throw the user's letters away.
    void OwnCleanup(IntPtr hwnd)
    {
      if (Native.GetForegroundWindow() == hwnd) return;
      Native.Send(hwnd, 0x0008, IntPtr.Zero, IntPtr.Zero, 400);
      Native.Send(hwnd, 0x0006, IntPtr.Zero, IntPtr.Zero, 400);
      Native.Send(hwnd, 0x0086, IntPtr.Zero, IntPtr.Zero, 400);
    }

    void OwnActivate(IntPtr hwnd)
    {
      Native.Send(hwnd, 0x0086, new IntPtr(1), IntPtr.Zero, 400);
      Native.Send(hwnd, 0x0006, new IntPtr(1), IntPtr.Zero, 400);
      Native.Send(hwnd, 0x0007, IntPtr.Zero, IntPtr.Zero, 400);
    }

    // UI Automation gives screen rectangles. A notification can cover the
    // middle without covering the whole field. Never click through its list.
    static Point? QuietPoint(UiRow field, List<UiRow> rows, bool allowStrip)
    {
      Rectangle box = new Rectangle(field.sx, field.sy, field.sw, field.sh);
      Point middle = new Point(box.X + box.Width / 2, box.Y + box.Height / 2);
      using (Region free = new Region(box))
      {
        bool inside = false;
        foreach (UiRow other in rows)
        {
          // Snap is in tree order. A button's icon or an editor's lines follow
          // their owner. A separate action (e.g. Upgrade) is never decoration.
          if (other == field) { inside = true; continue; }
          Rectangle cover = new Rectangle(other.sx, other.sy, other.sw, other.sh);
          // A field's placeholder can follow a line that extends outside it.
          // The notification's list and buttons still block their own bounds.
          if (field.role == "field" && other.role == "text" && box.Contains(cover)) continue;
          if (!box.Contains(cover)) inside = false;
          if (inside && (other.role == "picture" || other.role == "text" ||
              other.role == "group" || other.role == "document" || other.role == "item")) continue;
          if (!box.IntersectsWith(cover)) continue;
          if (cover.Contains(box) && (other.role == "group" || other.role == "document" ||
              (other.order < field.order && (other.role == "list" || other.role == "item")))) continue;
          free.Exclude(cover);
        }
        if (free.IsVisible(middle)) return middle;
        if (!allowStrip) return null;
        // Pick the middle of the largest remaining strip, away from its edges.
        RectangleF best = RectangleF.Empty;
        using (Matrix identity = new Matrix())
          foreach (RectangleF part in free.GetRegionScans(identity))
            if (part.Width * part.Height > best.Width * best.Height) best = part;
        if (best.IsEmpty) return null;
        return new Point((int)best.X + (int)best.Width / 2, (int)best.Y + (int)best.Height / 2);
      }
    }

    static bool ClickPoint(IntPtr hwnd, UiRow row, List<UiRow> rows, bool field, StepResult res, out Native.POINT pt)
    {
      pt = new Native.POINT();
      Point? spot = QuietPoint(row, rows, field);
      if (!spot.HasValue)
      {
        res.detail = field ? "Something covers the chat box, so nothing was clicked." :
                             "Something covers the button, so nothing was clicked.";
        return false;
      }
      pt.X = spot.Value.X;
      pt.Y = spot.Value.Y;
      if (Native.ScreenToClient(hwnd, ref pt)) return true;
      res.reason = "window_closed";
      res.detail = "The window disappeared before the click.";
      res.hardStop = true;
      return false;
    }

    bool OwnClickAt(IntPtr hwnd, int x, int y)
    {
      int lp = Native.LP(x, y);
      bool ok = Native.Send(hwnd, 0x0200, IntPtr.Zero, new IntPtr(lp), 500);
      ok = Native.Send(hwnd, 0x0201, new IntPtr(1), new IntPtr(lp), 500) && ok;
      ok = Native.Send(hwnd, 0x0202, IntPtr.Zero, new IntPtr(lp), 500) && ok;
      return ok;
    }

    void OwnType(IntPtr hwnd, string text, string stopPath)
    {
      int i = 0;
      ownTypedCount = 0;
      while (i < text.Length)
      {
        if (StopHit(stopPath)) throw new OperationCanceledException("stopped");
        if (UserCame(hwnd)) throw new InvalidOperationException("user_active");
        if (DateTime.UtcNow >= stepDeadline) break;
        int chunk = Math.Min(40, text.Length - i);
        for (int k = 0; k < chunk && !guard.UserIn; k++)
        {
          ushort u = text[i + k];
          Native.Send(hwnd, 0x0100, new IntPtr(0xE7), new IntPtr(1), 500);
          if (Native.Send(hwnd, 0x0102, new IntPtr(u), new IntPtr(1), 500)) progress.Sent(text, i + k);
          Native.Send(hwnd, 0x0101, new IntPtr(0xE7), unchecked((IntPtr)(int)0xC0000001), 500);
          ownTypedCount = i + k + 1;
        }
        i += chunk;
        Thread.Sleep(5);
      }
      if (UserCame(hwnd)) throw new InvalidOperationException("user_active");
    }

    string ClassicText(IntPtr h)
    {
      try
      {
        uint len = (uint)Math.Max(0, Native.SendMessageW(h, 0x000E, IntPtr.Zero, IntPtr.Zero).ToInt32());
        IntPtr buf = Marshal.AllocHGlobal((int)(len + 2) * 2);
        try { IntPtr n = Native.SendMessageW(h, 0x000D, new IntPtr((int)len + 1), buf); return Marshal.PtrToStringUni(buf, Math.Max(0, n.ToInt32())); }
        finally { Marshal.FreeHGlobal(buf); }
      }
      catch { return ""; }
    }

    StepResult OwnScrollWindow(IntPtr hwnd, List<UiRow> rows, int amount, int seeMs, StepResult res)
    {
      UiRow best = null;
      int bestArea = -1;
      bool bestDoc = false;
      foreach (UiRow r in rows)
      {
        if (r.role != "document" && r.role != "list" && r.role != "group") continue;
        int area = Math.Max(0, r.sw) * Math.Max(0, r.sh);
        bool doc = r.role == "document";
        if (best == null || (doc && !bestDoc) || (doc == bestDoc && area > bestArea))
        {
          best = r; bestArea = area; bestDoc = doc;
        }
      }
      Native.RECT wr; Native.GetWindowRect(hwnd, out wr);
      int cx = best != null ? best.sx + best.sw / 2 : (wr.Left + wr.Right) / 2;
      int cy = best != null ? best.sy + best.sh / 2 : (wr.Top + wr.Bottom) / 2;
      string beforeSig = ScrollSignature(hwnd, null);
      int delta = -amount * 120;
      IntPtr wp = new IntPtr(unchecked((int)((delta << 16) & 0xFFFF0000)));
      bool sent = Native.Send(hwnd, 0x020A, wp, new IntPtr(Native.LP(cx, cy)), 500);
      bool moved = false;
      DateTime until = Cap(DateTime.UtcNow.AddMilliseconds(seeMs));
      while (DateTime.UtcNow < until)
      {
        Thread.Sleep(80);
        if (ScrollSignature(hwnd, null) != beforeSig) { moved = true; break; }
      }
      res.did = moved;
      if (!moved) res.detail = sent ? "Nothing moved. It is at its end already, or it can't scroll." : "The wheel message was refused.";
      return res;
    }

    StepResult OwnStep(IntPtr hwnd, Dictionary<string, object> control, string doWhat, string text, bool clear, bool enterKey, string keyName, int times, int amount, string stopPath, int seeMs)
    {
      StepResult res = new StepResult();
      res.way = "own";
      ownTypedCount = 0;
      List<UiRow> rows = Snap(hwnd);
      if (rows == null) { res.reason = "failed"; res.detail = TooSlow; res.hardStop = true; return res; }
      if (doWhat == "scroll" && (control == null || Str(control, "id").Length == 0))
      {
        return OwnScrollWindow(hwnd, rows, amount, seeMs, res);
      }
      string wanted = Str(control, "id");
      UiRow row = null;
      foreach (UiRow r in rows) if (r.id == wanted) { row = r; break; }
      matchHwnd = hwnd;
      if (row == null || !Matches(row, control)) { res.reason = "changed"; res.detail = "The control isn't the same any more."; res.hardStop = true; return res; }
      ApplyStepHint(row);
      bool classic = row.native != IntPtr.Zero && Native.ClassOf(row.native).IndexOf("Chrome", StringComparison.OrdinalIgnoreCase) < 0;
      try
      {
        if (doWhat == "type")
        {
          if (classic)
          {
            IntPtr t = row.native;
            if (RawOf(row) == null) return Unread(res);
            if (UserCame(hwnd)) return ForUser(res, UserHere);
            string classicBefore = ClassicText(t);
            string classicStart = clear ? classicBefore : TypeBefore(classicBefore, row.hint);
            if (clear) Native.Send(t, 0x00B1, IntPtr.Zero, new IntPtr(-1), 500);
            if (!clear)
            {
              int len = Native.SendMessageW(t, 0x000E, IntPtr.Zero, IntPtr.Zero).ToInt32();
              Native.Send(t, 0x00B1, new IntPtr(len), new IntPtr(len), 500);
            }
            HandOver(progress, text, text, delegate(string value) { Native.Send(t, 0x00C2, new IntPtr(1), value, 800); });
            Thread.Sleep(40);
            string after = ClassicText(t);
            res.value = ShownValue(after, row.hint);
            res.did = clear ? (text.Length == 0 ? (IsEmptyText(after) || SameText(after, row.hint)) : SameText(after, text)) : (text.Length > 0 && after.Contains(text) && !SameText(after, classicStart));
            if ((!res.did || enterKey) && UserCame(hwnd)) return ForUser(res, UserHere + (res.did ? NoEnter : ""));
            if (!res.did && text.Length > 0)
            {
              // What stood there before comes back. It may be the user's, so the field isn't just emptied.
              Native.Send(t, 0x00B1, IntPtr.Zero, new IntPtr(-1), 500);
              Native.Send(t, 0x00C2, new IntPtr(1), classicBefore, 800);
              res.detail = "Text not seen in field before Enter; the old text was put back";
            }
            else if (!res.did) res.detail = "Text not seen in field before Enter";
            if (enterKey)
            {
              if (res.did)
              {
                if (StopNow) return Halted(res, "." + NoEnter);
                bool es = SendEnterOwn(hwnd, row);
                guard.Sent();
                res.entered = es;
                string why, now;
                bool left = WaitLeft(hwnd, wanted, text, row.secret, row.role, row.name, out why, out now);
                res.left = left;
                res.value = now;
                if (!left && why.Length > 0) res.detail = (res.detail.Length > 0 ? res.detail + "; " : "") + why;
              }
              else { res.entered = false; res.left = false; }
            }
            return res;
          }
          if (UserCame(hwnd)) return ForUser(res, UserHere);
          Native.POINT pt;
          if (!ClickPoint(hwnd, row, rows, true, res, out pt)) return res;
          OwnActivate(hwnd);
          string val = null;
          bool seen = false;
          try
          {
            OwnClickAt(hwnd, pt.X, pt.Y);
            DateTime focusUntil = Cap(DateTime.UtcNow.AddMilliseconds(seeMs));
            bool focusedNow = false;
            while (true)
            {
              KickControl(hwnd, wanted, 300);
              if (FieldFocused(hwnd, wanted)) { focusedNow = true; break; }
              if (UserCame(hwnd)) return ForUser(res, UserHere);
              if (DateTime.UtcNow >= focusUntil) break;
              Thread.Sleep(100);
            }
            if (!focusedNow)
            {
              if (UserCame(hwnd)) return ForUser(res, UserHere);
              res.did = false;
              res.detail = "the box didn't take the focus";
              return res;
            }
            KickControl(hwnd, wanted, 300);
            UiRow curRow = FindFreshLoose(hwnd, wanted, row);
            // SW20-01: right before the first key: if the field's own text can't be read (RawOf
            // null after the kick: a password field, or a provider that gives no value), nothing
            // is typed and nothing is deleted. Clearing "may hold something" would destroy text
            // nobody could read.
            if (RawOf(curRow ?? row) == null) return Unread(res);
            if (clear)
            {
              if (FieldHoldsText(hwnd, curRow ?? row))
              {
                DateTime clearUntil = Cap(DateTime.UtcNow.AddMilliseconds(seeMs));
                bool emptied = false;
                while (true)
                {
                  if (UserCame(hwnd)) throw new InvalidOperationException("user_active");
                  SelectAllUia(hwnd, wanted);
                  KickControl(hwnd, wanted, 200);
                  Thread.Sleep(100);
                  Native.Send(hwnd, 0x0100, new IntPtr(0x08), new IntPtr(1), 400);
                  Native.Send(hwnd, 0x0101, new IntPtr(0x08), unchecked((IntPtr)(int)0xC0000001), 400);
                  KickControl(hwnd, wanted, 300);
                  UiRow afterClear = FindFreshLoose(hwnd, wanted, row);
                  string av = RawOf(afterClear);
                  if (FieldCleared(hwnd, afterClear ?? row, av)) { emptied = true; break; }
                  if (DateTime.UtcNow >= clearUntil) break;
                }
                if (!emptied)
                {
                  res.did = false;
                  res.detail = "clear: the old text could not be removed; nothing typed";
                  return res;
                }
              }
            }
            OwnType(hwnd, text, stopPath);
            DateTime until = Cap(DateTime.UtcNow.AddMilliseconds(seeMs));
            while (DateTime.UtcNow < until)
            {
              KickControl(hwnd, wanted, 300);
              UiRow fresh = FindFreshLoose(hwnd, wanted, row);
              if (fresh != null && (fresh.raw != null || fresh.value != null))
              {
                val = RawOf(fresh);
                string start = TypeBefore(RawOf(row), row.hint);
                bool okNow = clear ? (text.Length == 0 ? (IsEmptyText(val) || SameText(val, row.hint ?? "")) : SameText(val, text)) : (text.Length > 0 && val.Contains(text) && !SameText(val, start));
                if (okNow) { seen = true; break; }
              }
              Thread.Sleep(80);
            }
            if ((enterKey || !seen) && UserCame(hwnd)) throw new InvalidOperationException("user_active");
            if (enterKey && seen)
            {
              if (StopHit(stopPath)) throw new OperationCanceledException("stopped");
              bool kd = Native.Send(hwnd, 0x0100, new IntPtr(0x0D), new IntPtr(0x001C0001), 500);
              bool ku = Native.Send(hwnd, 0x0101, new IntPtr(0x0D), unchecked((IntPtr)(int)0xC01C0001), 500);
              guard.Sent();
              res.entered = kd && ku;
            }
            else if (!seen)
            {
              if (enterKey) res.entered = false;
              // Take back only our own typed letters, and only when the box shows them; never while letters are still arriving.
              string shown = val ?? "";
              if (text.Length > 0 && shown.Length > 0 && text.StartsWith(shown) && shown.Length < text.Length)
              {
                res.detail = "Letters were still arriving when seeMs ended; left as is";
                res.hardStop = true;
              }
              // Without `clear` the field holds what it held before: the same words in it are the user's.
              else if (clear && text.Length > 0 && shown.Contains(text))
              {
                for (int k = 0; k < text.Length && !guard.UserIn; k++)
                {
                  Native.Send(hwnd, 0x0100, new IntPtr(0x08), new IntPtr(1), 400);
                  Native.Send(hwnd, 0x0101, new IntPtr(0x08), unchecked((IntPtr)(int)0xC0000001), 400);
                }
                res.detail = "Text not seen in field before Enter; typed letters taken back";
              }
              else res.detail = "Text not seen in field before Enter; typed text left as is";
            }
          }
          finally { OwnCleanup(hwnd); }
          res.value = val == null ? null : ShownValue(val, row.hint);
          res.did = seen;
          if (enterKey)
          {
            if (seen)
            {
              string why, now;
              bool left = WaitLeft(hwnd, wanted, text, row.secret, row.role, row.name, out why, out now);
              res.left = left;
              res.value = now;
              if (!left && why.Length > 0) res.detail = (res.detail.Length > 0 ? res.detail + "; " : "") + why;
            }
            else res.left = false;
          }
          if (!res.did && res.detail == null) res.detail = "Text not seen in field after window messages";
          return res;
        }
        if (doWhat == "click")
        {
          int repeat = Math.Max(1, Math.Min(2, times));
          bool tick = IsTickRole(row.role);
          bool web = !classic;
          string beforeTick = tick ? TickFresh(hwnd, row.id, web) : null;
          if (tick && row.role == "radio" && beforeTick == "on")
          {
            res.did = beforeTick == "on"; res.value = "on";
            return res;
          }
          if (UserCame(hwnd)) return ForUser(res, UserHere);
          if (classic)
          {
            bool accepted = Native.Send(row.native, 0x00F5, IntPtr.Zero, IntPtr.Zero, 800);
            guard.Sent();
            if (!accepted) { res.detail = "The press message was refused."; return res; }
            if (tick)
            {
              string afterTick;
              bool changed = WaitTickChanged(hwnd, row.id, beforeTick, seeMs, false, out afterTick);
              res.value = afterTick;
              if (changed) { res.did = changed; return res; }
              res.did = false; res.reason = "failed"; res.detail = TickStuck; res.hardStop = true;
              return res;
            }
            res.did = accepted;
            return res;
          }
          Native.POINT pt;
          if (!ClickPoint(hwnd, row, rows, false, res, out pt)) return res;
          OwnActivate(hwnd);
          bool delivered = false;
          try
          {
            delivered = OwnClickAt(hwnd, pt.X, pt.Y);
            guard.Sent();
          }
          finally { OwnCleanup(hwnd); }
          if (!delivered) { res.detail = "The click message was refused."; return res; }
          if (tick)
          {
            string afterTick;
            bool changed = WaitTickChanged(hwnd, row.id, beforeTick, seeMs, true, out afterTick);
            res.value = afterTick;
            if (changed) { res.did = changed; return res; }
            res.did = false; res.reason = "failed"; res.detail = TickStuck; res.hardStop = true;
            return res;
          }
          res.did = delivered;
          return res;
        }
        if (doWhat == "press")
        {
          string k = (keyName ?? "").Trim().ToLowerInvariant();
          bool modA = k == "mod+a", modL = k == "mod+l";
          uint vk = 0;
          if (k == "enter") vk = 0x0D; else if (k == "escape") vk = 0x1B; else if (k == "tab" || k == "shift+tab") vk = 0x09;
          else if (k == "backspace") vk = 0x08; else if (k == "delete") vk = 0x2E; else if (k == "space") vk = 0x20;
          else if (k == "up") vk = 0x26; else if (k == "down") vk = 0x28; else if (k == "left") vk = 0x25; else if (k == "right") vk = 0x27;
          else if (k == "home") vk = 0x24; else if (k == "end") vk = 0x23; else if (k == "pageup") vk = 0x21; else if (k == "pagedown") vk = 0x22;
          if (vk == 0 && !modA && !modL) { res.detail = "Unknown key"; return res; }
          string beforeVal = "";
          UiRow beforeRow = FindFresh(hwnd, wanted);
          if (beforeRow != null) beforeVal = RawOf(beforeRow);
          if (UserCame(hwnd)) return ForUser(res, UserHere);
          OwnActivate(hwnd);
          bool accepted = false;
          try
          {
            IntPtr t = (row != null && row.native != IntPtr.Zero && classic) ? row.native : hwnd;
            if (t == hwnd && row != null)
            {
              Native.POINT pt;
              if (!ClickPoint(hwnd, row, rows, row.role == "field", res, out pt)) return res;
              OwnClickAt(hwnd, pt.X, pt.Y);
            }
            if (modA || modL)
            {
              uint letter = modA ? 0x41u : 0x4Cu;
              bool c1 = Native.Send(t, 0x0100, new IntPtr(0x11), new IntPtr(1), 500);
              bool kd = Native.Send(t, 0x0100, new IntPtr((int)letter), new IntPtr(1), 500);
              bool ku = Native.Send(t, 0x0101, new IntPtr((int)letter), unchecked((IntPtr)(int)0xC0000001), 500);
              bool c2 = Native.Send(t, 0x0101, new IntPtr(0x11), unchecked((IntPtr)(int)0xC0000001), 500);
              accepted = c1 && kd && ku && c2;
            }
            else
            {
              bool kd = Native.Send(t, 0x0100, new IntPtr((int)vk), new IntPtr(1), 500);
              bool ku = Native.Send(t, 0x0101, new IntPtr((int)vk), unchecked((IntPtr)(int)0xC0000001), 500);
              accepted = kd && ku;
            }
            guard.Sent();
            Thread.Sleep(90);
          }
          finally { OwnCleanup(hwnd); }
          Thread.Sleep(60);
          bool textKey = k == "enter" || k == "backspace" || k == "delete" || k == "space" || modA || modL;
          if (textKey)
          {
            string afterVal = beforeVal;
            UiRow afterRow = FindFresh(hwnd, wanted);
            if (afterRow != null) afterVal = RawOf(afterRow);
            bool changed = afterVal != beforeVal;
            res.value = afterRow == null || afterVal == null ? null : ShownValue(afterVal, afterRow.hint);
            res.did = accepted && changed;
            res.detail = changed ? "" : "sent, not seen";
          }
          else
          {
            res.did = accepted;
            res.detail = "sent, not seen";
          }
          return res;
        }
        if (doWhat == "scroll")
        {
          string beforeSig = ScrollSignature(hwnd, null);
          Native.RECT wr; Native.GetWindowRect(hwnd, out wr);
          int cx = row != null ? row.sx + row.sw / 2 : (wr.Left + wr.Right) / 2;
          int cy = row != null ? row.sy + row.sh / 2 : (wr.Top + wr.Bottom) / 2;
          int delta = -amount * 120;
          IntPtr wp = new IntPtr(unchecked((int)((delta << 16) & 0xFFFF0000)));
          bool sent = Native.Send(hwnd, 0x020A, wp, new IntPtr(Native.LP(cx, cy)), 500);
          bool moved = false;
          DateTime until = Cap(DateTime.UtcNow.AddMilliseconds(seeMs));
          while (DateTime.UtcNow < until)
          {
            Thread.Sleep(80);
            if (ScrollSignature(hwnd, null) != beforeSig) { moved = true; break; }
          }
          res.did = moved;
          if (!moved) res.detail = sent ? "Nothing moved. It is at its end already, or it can't scroll." : "The wheel message was refused.";
          return res;
        }
        res.detail = "Unsupported own action";
        return res;
      }
      catch (OperationCanceledException) { res.reason = "stopped"; res.hardStop = true; res.detail = "Stopped by stop file"; return res; }
      catch (InvalidOperationException ex)
      {
        if (ex.Message != "user_active") { res.detail = ex.Message; return res; }
        return ForUser(res, UserHere + (ownTypedCount > 0 ? " " + ownTypedCount + " of " + text.Length + " letters are in the field." : ""));
      }
      catch (Exception ex) { res.detail = ex.Message; if (ex is TimeoutException) { res.reason = "failed"; res.hardStop = true; } return res; }
    }

    void SendEmptyMouse()
    {
      Native.INPUT i = new Native.INPUT();
      i.type = 0; i.u.mi.dx = 0; i.u.mi.dy = 0; i.u.mi.mouseData = 0; i.u.mi.dwFlags = 0; i.u.mi.time = 0; i.u.mi.dwExtraInfo = IntPtr.Zero;
      Native.SendInput(1, new Native.INPUT[] { i }, Marshal.SizeOf(typeof(Native.INPUT)));
    }

    // Real letters go to whoever is in front. So each one only while that is still our window: when
    // the user goes away in the middle of a long text, it ends there. Only a letter that is on its
    // way in that moment can still land in theirs, because Windows has no call that looks and sends
    // in one. So everything is ready before the look. Stop ends the text, too. Says how many went out.
    int SendUnicode(string text, IntPtr target)
    {
      int sent = 0, size = Marshal.SizeOf(typeof(Native.INPUT));
      foreach (char c in text)
      {
        Native.INPUT d = new Native.INPUT(); d.type = 1; d.u.ki.wVk = 0; d.u.ki.wScan = (ushort)c; d.u.ki.dwFlags = 0x0004;
        Native.INPUT u = new Native.INPUT(); u.type = 1; u.u.ki.wVk = 0; u.u.ki.wScan = (ushort)c; u.u.ki.dwFlags = 0x0004 | 0x0002;
        Native.INPUT[] letter = new Native.INPUT[] { d, u };
        if (StopNow) break;
        if (FrontOver(target)) break;
        uint delivered = Native.SendInput(2, letter, size);
        if (delivered > 0) progress.Sent(text, sent); // key down, even if key up failed
        if (delivered != 2) break;
        sent++;
      }
      return sent;
    }

    static string OnlySent(int sent, string text)
    {
      return "The front window changed while typing; " + sent + " of " + text.Length + " letters were sent.";
    }

    bool SendEnterKey()
    {
      Native.INPUT d = new Native.INPUT(); d.type = 1; d.u.ki.wVk = 0x0D; d.u.ki.wScan = 0x1C; d.u.ki.dwFlags = 0;
      Native.INPUT u = new Native.INPUT(); u.type = 1; u.u.ki.wVk = 0x0D; u.u.ki.wScan = 0x1C; u.u.ki.dwFlags = 0x0002;
      return Native.SendInput(2, new Native.INPUT[] { d, u }, Marshal.SizeOf(typeof(Native.INPUT))) == 2;
    }

    bool SendBackspace()
    {
      Native.INPUT d = new Native.INPUT(); d.type = 1; d.u.ki.wVk = 0x08; d.u.ki.wScan = 0x0E; d.u.ki.dwFlags = 0;
      Native.INPUT u = new Native.INPUT(); u.type = 1; u.u.ki.wVk = 0x08; u.u.ki.wScan = 0x0E; u.u.ki.dwFlags = 0x0002;
      return Native.SendInput(2, new Native.INPUT[] { d, u }, Marshal.SizeOf(typeof(Native.INPUT))) == 2;
    }

    // Select all. The four keys go out in one piece right after the look, so the A can't reach the
    // window where the user is by now and mark everything there. And no letter of theirs falls in
    // between: with Ctrl held down it would be a command, a W closes the window.
    bool SendCtrlA(IntPtr target)
    {
      Native.INPUT c = new Native.INPUT(); c.type = 1; c.u.ki.wVk = 0x11; c.u.ki.wScan = 0x1D; c.u.ki.dwFlags = 0;
      Native.INPUT a = new Native.INPUT(); a.type = 1; a.u.ki.wVk = 0x41; a.u.ki.wScan = 0x1E; a.u.ki.dwFlags = 0;
      Native.INPUT au = new Native.INPUT(); au.type = 1; au.u.ki.wVk = 0x41; au.u.ki.wScan = 0x1E; au.u.ki.dwFlags = 0x0002;
      Native.INPUT cu = new Native.INPUT(); cu.type = 1; cu.u.ki.wVk = 0x11; cu.u.ki.wScan = 0x1D; cu.u.ki.dwFlags = 0x0002;
      Native.INPUT[] keys = new Native.INPUT[] { c, a, au, cu };
      int size = Marshal.SizeOf(typeof(Native.INPUT));
      if (StopNow || FrontOver(target)) return false;
      return Native.SendInput(4, keys, size) == 4;
    }

    // Takes back our own letters, each with its own look, until Stop. Says how many.
    string TakeBack(string text, IntPtr target)
    {
      int back = 0;
      while (back < text.Length && !StopNow && !FrontOver(target) && SendBackspace()) back++;
      return (back == text.Length ? "typed letters" : back + " of " + text.Length + " typed letters") + " taken back";
    }

    StepResult FrontStep(IntPtr hwnd, Dictionary<string, object> control, string doWhat, string text, bool clear, bool enterKey, int quietMs, int waitQuietMs, string stopPath, int seeMs)
    {
      StepResult res = new StepResult();
      res.way = "front";
      if (doWhat != "type") { res.reason = "no_way"; res.detail = "front is only for waking type"; res.hardStop = true; return res; }
      if (Native.Locked()) { res.reason = "screen_locked"; res.detail = "The Windows screen is locked."; res.hardStop = true; return res; }
      uint tpid; Native.GetWindowThreadProcessId(hwnd, out tpid);
      if (Native.Elevated(tpid) && !ownElevated) { res.reason = "not_allowed"; res.detail = "Target program runs as administrator; run TheDelegator as administrator to wake it."; res.hardStop = true; return res; }
      DateTime until = Cap(DateTime.UtcNow.AddMilliseconds(Math.Max(0, waitQuietMs)));
      while (Native.IdleMs() < (uint)Math.Max(1, quietMs))
      {
        if (StopHit(stopPath)) { res.reason = "stopped"; res.detail = "Stopped by stop file"; res.hardStop = true; return res; }
        if (DateTime.UtcNow >= until) { res.reason = "user_active"; res.detail = "User is active; no pause in time"; res.hardStop = true; return res; }
        Thread.Sleep(100);
      }
      try
      {
      guard.KeepFront(true);
      if (Native.IsIconic(hwnd)) Native.ShowWindow(hwnd, 9);
      IntPtr target = Native.GetLastActivePopup(hwnd);
      if (target == IntPtr.Zero) target = hwnd;
      bool front = false;
      for (int round = 0; round < 3 && !front; round++)
      {
        guard.Round();
        if (guard.UserMoved || guard.UserIn) return ForUser(res, UserAway);
        IntPtr fg = Native.GetForegroundWindow();
        uint fp; uint ft = fg != IntPtr.Zero ? Native.GetWindowThreadProcessId(fg, out fp) : 0;
        uint ct = Native.GetCurrentThreadId();
        bool att = false;
        try
        {
          if (round >= 2 && ft != 0 && ft != ct) att = Native.AttachThreadInput(ct, ft, true);
          SendEmptyMouse();
          Native.SetForegroundWindow(target);
          DateTime w = Cap(DateTime.UtcNow.AddMilliseconds(400));
          while (DateTime.UtcNow < w)
          {
            if (Native.GetForegroundWindow() == target) { front = true; break; }
            Thread.Sleep(25);
          }
        }
        finally { if (att) Native.AttachThreadInput(ct, ft, false); }
      }
      if (!front) { res.reason = "not_in_front"; res.detail = "Windows kept the window in the background."; res.hardStop = true; return res; }
      guard.Round();
      // No field and no text: the core only wants the window to draw itself. No key and no click.
      if (control == null && text.Length == 0 && !clear && !enterKey)
      {
        DateTime drawn = Cap(DateTime.UtcNow.AddMilliseconds(seeMs));
        while (!FrontOver(target))
        {
          if (StopHit(stopPath)) { res.reason = "stopped"; res.detail = "Stopped by stop file"; res.hardStop = true; return res; }
          if (DateTime.UtcNow >= drawn) { res.did = front; return res; }
          Thread.Sleep(50);
        }
        return ForUser(res, "The user is at work, so the window didn't stay in front.");
      }
        string ctrlId = control != null ? Str(control, "id") : "";
        UiRow frontTemplate = ctrlId.Length > 0 ? FindFresh(hwnd, ctrlId) : null;
        ApplyStepHint(frontTemplate);
        if (ctrlId.Length > 0)
        {
          bool focused = Mta(delegate()
          {
            try
            {
              AutomationElement root = UiaRoot(hwnd);
              if (root == null) return false;
              CacheRequest cr = MakeCache();
              using (cr.Activate())
              {
                AutomationElementCollection all = root.FindAll(TreeScope.Descendants, Condition.TrueCondition);
                foreach (AutomationElement el in all)
                {
                  try
                  {
                    if (IdOf(el) == ctrlId)
                    {
                      el.SetFocus();
                      AutomationElement fe = AutomationElement.FocusedElement;
                      return fe != null && IdOf(fe) == ctrlId;
                    }
                  }
                  catch {}
                }
              }
            }
            catch {}
            return false;
          });
          if (!focused)
          {
            List<UiRow> fresh = Snap(hwnd);
            UiRow row = fresh == null ? null : fresh.Find(x => x.id == ctrlId);
            if (row != null)
            {
              Native.POINT pt;
              if (!ClickPoint(hwnd, row, fresh, true, res, out pt)) return res;
              OwnActivate(hwnd);
              try { OwnClickAt(hwnd, pt.X, pt.Y); Thread.Sleep(40); }
              finally { OwnCleanup(hwnd); }
            }
          }
          DateTime focusUntil = Cap(DateTime.UtcNow.AddMilliseconds(seeMs));
          bool focusedNow = false;
          while (true)
          {
            if (StopNow) return Halted(res, "");
            KickControl(hwnd, ctrlId, 300);
            if (FieldFocused(hwnd, ctrlId)) { focusedNow = true; break; }
            if (FrontOver(target)) return ForUser(res, guard.UserIn ? UserHere : UserAway);
            if (DateTime.UtcNow >= focusUntil) break;
            Thread.Sleep(100);
          }
          if (!focusedNow)
          {
            if (FrontOver(target)) return ForUser(res, guard.UserIn ? UserHere : UserAway);
            res.did = false;
            res.detail = "the box didn't take the focus";
            return res;
          }
        }
        UiRow curRow = null;
        if (ctrlId.Length > 0)
        {
          KickControl(hwnd, ctrlId, 300);
          curRow = FindFreshLoose(hwnd, ctrlId, frontTemplate);
        }
        // SW20-01: right before the first key: an unread field (RawOf null after the kick) is never
        // cleared and nothing is typed into it. The answer is failed, not "could not be removed"
        // after Ctrl+A and Backspace already deleted the text nobody could read.
        if (ctrlId.Length > 0 && RawOf(curRow ?? frontTemplate) == null) return Unread(res);
        if (clear)
        {
          if (FieldHoldsText(hwnd, curRow ?? frontTemplate) && ctrlId.Length > 0)
          {
            DateTime clearUntil = Cap(DateTime.UtcNow.AddMilliseconds(seeMs));
            bool emptied = false;
            while (true)
            {
              if (StopNow) return Halted(res, "");
              if (FrontOver(target)) return ForUser(res, "The front window changed before taking back.");
              // Select the whole text through the field's own TextPattern (as the own way does):
              // SendInput's Ctrl+A does not select in every WinForms/Chromium field. Fall back to
              // real Ctrl+A when the field has no TextPattern.
              if (!SelectAllUia(hwnd, ctrlId)) SendCtrlA(target);
              Thread.Sleep(80);
              if (StopNow) return Halted(res, "");
              if (FrontOver(target)) return ForUser(res, "The front window changed before taking back.");
              SendBackspace();
              KickControl(hwnd, ctrlId, 300);
              UiRow afterClear = FindFreshLoose(hwnd, ctrlId, frontTemplate);
              string av = RawOf(afterClear);
              if (FieldCleared(hwnd, afterClear ?? frontTemplate, av)) { emptied = true; break; }
              if (DateTime.UtcNow >= clearUntil) break;
            }
            if (!emptied)
            {
              res.did = false;
              res.detail = "clear: the old text could not be removed; nothing typed";
              return res;
            }
          }
        }
        if (StopNow) return Halted(res, "");
        if (FrontOver(target)) return ForUser(res, "The front window changed before typing.");
        bool typed = false;
        if (text.Length == 0)
        {
          if (clear) typed = SendBackspace();
        }
        else
        {
          int sent = SendUnicode(text, target);
          typed = sent == text.Length;
          if (!typed && StopNow) return Halted(res, "; " + sent + " of " + text.Length + " letters were sent.");
          if (!typed && FrontOver(target)) return ForUser(res, OnlySent(sent, text));
        }
        string afterVal = null;
        bool seen = false;
        DateTime readUntil = Cap(DateTime.UtcNow.AddMilliseconds(seeMs));
        while (DateTime.UtcNow < readUntil && !guard.UserMoved && !guard.UserIn && !StopNow)
        {
          if (ctrlId.Length > 0)
          {
            KickControl(hwnd, ctrlId, 300);
            UiRow fresh = FindFreshLoose(hwnd, ctrlId, frontTemplate);
            if (fresh != null && (fresh.raw != null || fresh.value != null))
            {
              afterVal = RawOf(fresh);
              string frontBeforeVal = TypeBefore(RawOf(frontTemplate), frontTemplate != null ? frontTemplate.hint : "");
              bool okNow = clear ? (text.Length == 0 ? (IsEmptyText(afterVal) || SameText(afterVal, fresh.hint ?? "")) : SameText(afterVal, text)) : (text.Length > 0 && afterVal.Contains(text) && !SameText(afterVal, frontBeforeVal));
              if (okNow) { seen = true; break; }
            }
          }
          Thread.Sleep(80);
        }
        if (text.Length == 0) seen = clear && afterVal != null && (IsEmptyText(afterVal) || (frontTemplate != null && SameText(afterVal, frontTemplate.hint ?? "")));
        if (!seen && StopNow) return Halted(res, " while the text was read back; what was typed stays there.");
        if (!seen && FrontOver(target)) return ForUser(res, typed ? "The front window changed while the text was read back; what was typed stays there." : "The front window changed.");
        if (!seen && clear && text.Length > 0 && afterVal != null && NormText(afterVal).EndsWith(NormText(text)))
        {
          string back = TakeBack(text, target);
          if (StopNow) return Halted(res, "; " + back + ".");
          if (FrontOver(target)) return ForUser(res, "The front window changed; " + back + ".");
          res.detail = "Text not replaced exactly; " + back;
          res.did = false;
          res.left = false;
          if (enterKey) res.entered = false;
          return res;
        }
        res.value = afterVal == null ? null : ShownValue(afterVal, frontTemplate != null ? frontTemplate.hint : "");
        res.did = typed && seen;
        if (enterKey)
        {
          if (seen)
          {
            Thread.Sleep(70);
            if (StopNow) return Halted(res, "." + NoEnter);
            if (FrontOver(target)) return ForUser(res, "The front window changed before Enter; Enter was not sent.");
            bool es = SendEnterKey();
            guard.Sent();
            res.entered = es;
            string why, now;
            bool left = WaitLeft(hwnd, ctrlId, text, false, Str(control, "role"), Str(control, "name"), out why, out now);
            res.left = left;
            res.value = now;
            if (!left && why.Length > 0) res.detail = (res.detail.Length > 0 ? res.detail + "; " : "") + why;
          }
          else
          {
            res.entered = false;
            string shown = afterVal ?? "";
            if (text.Length > 0 && shown.Length > 0 && text.StartsWith(shown) && shown.Length < text.Length)
            {
              res.detail = "Letters were still arriving when seeMs ended; left as is";
              res.hardStop = true;
            }
            else if (clear && text.Length > 0 && shown.Contains(text)) // see the own way
            {
              string back = TakeBack(text, target);
              if (StopNow) return Halted(res, "; " + back + ".");
              if (FrontOver(target)) return ForUser(res, "The front window changed; " + back + ".");
              res.detail = "Text not seen in field before Enter; " + back;
            }
            else res.detail = "Text not seen in field before Enter; typed text left as is";
            res.left = false;
          }
        }
        if (!seen && !enterKey) res.detail = "Text not seen in field";
      }
      finally
      {
        guard.KeepFront(false);
        res.gaveBack = guard.GiveBack();
      }
      return res;
    }

    Dictionary<string, object> Step(object id, Dictionary<string, object> job)
    {
      Stopwatch sw = Stopwatch.StartNew();
      string doWhat = Str(job, "do").ToLowerInvariant();
      if (doWhat.Length == 0) return Fail(id, "failed", "Missing do");
      stepStop = Str(job, "stop", "");
      int timeoutMsJob = Int(job, "timeoutMs", 10000);
      stepDeadline = DateTime.UtcNow.AddMilliseconds(Math.Max(1, timeoutMsJob - 2000));
      if (Native.Locked()) return Fail(id, "screen_locked", "The Windows screen is locked.");
      IntPtr hwnd; uint pid;
      if (!ParseToken(Str(job, "window"), out hwnd, out pid)) return Fail(id, "window_closed", "There is no such window.");
      EnsureVisible(hwnd);
      if (Native.IsHungAppWindow(hwnd)) return Fail(id, "failed", HungSay);
      if (IsWorkBuddy(hwnd))
      {
        // Not one UI Automation call on WorkBuddy, inside a step either (see WorkBuddyStep).
        string stopW = Str(job, "stop", "");
        int quietW = Int(job, "quietMs", 2000), waitW = Int(job, "waitQuietMs", 0);
        if (StopHit(stopW)) return Fail(id, "stopped", "Stopped by stop file");
        if (UserActive(hwnd, quietW, waitW, stopW))
        {
          if (StopHit(stopW)) return Fail(id, "stopped", "Stopped by stop file");
          return Fail(id, "user_active", "The user is in that window right now.");
        }
        stepDeadline = DateTime.UtcNow.AddMilliseconds(Math.Max(1, timeoutMsJob - 1000));
        Watch(hwnd, null);
        try
        {
          Dictionary<string, object> r = WorkBuddyStep(id, hwnd, job, doWhat, timeoutMsJob, stopW);
          if (!r.ContainsKey("did")) r["did"] = false;
          r["frontStayed"] = !guard.OursCame;     // every answer says it, also after an error
          return r;
        }
        finally { StepOver(hwnd); }
      }
      uiaMs = Math.Max(1, Math.Min(4000, (int)(stepDeadline - DateTime.UtcNow).TotalMilliseconds - 100));
      if (!IsWorkBuddy(hwnd) && !UiaAnswers(hwnd, Math.Max(1, uiaMs))) return Fail(id, "failed", HungSay);
      string rootWhy;
      if (AskRoot(hwnd, out rootWhy) == IntPtr.Zero) return Fail(id, "no_way", rootWhy);
      string stopPath = Str(job, "stop", "");
      int quietMs = Int(job, "quietMs", 2000);
      int waitQuietMs = Int(job, "waitQuietMs", 0);
      uiaMs = Math.Max(1, Math.Min(timeoutMsJob - 1000, (int)(stepDeadline - DateTime.UtcNow).TotalMilliseconds));
      int seeMs = Math.Max(1, Math.Min(Int(job, "seeMs", 2500), Math.Max(1, timeoutMsJob - 1500)));
      if (StopHit(stopPath)) return Fail(id, "stopped", "Stopped by stop file");
      if (UserActive(hwnd, quietMs, waitQuietMs, stopPath))
      {
        if (StopHit(stopPath)) return Fail(id, "stopped", "Stopped by stop file");
        return Fail(id, "user_active", "The user is in that window right now.");
      }
      Dictionary<string, object> control = null;
      object co;
      if (job.TryGetValue("control", out co) && co is Dictionary<string, object>) control = (Dictionary<string, object>)co;
      stepHint = control != null ? Str(control, "hint") : "";
      Watch(hwnd, null);
      try {
      string text = Str(job, "text", "");
      bool clear = Flag(job, "clear", false);
      bool enterKey = Flag(job, "enter", false);
      string keyName = Str(job, "key", "");
      int times = Int(job, "times", 1);
      int amount = Int(job, "amount", 1);
      Dictionary<string, object> pointerSpec = null;
      object po;
      if (job.TryGetValue("pointer", out po) && po is Dictionary<string, object>) pointerSpec = (Dictionary<string, object>)po;
      List<object> fromL = Arr(job.ContainsKey("from") ? job["from"] : null);
      int[] from = fromL.Count >= 2 ? new int[] { Convert.ToInt32(fromL[0], CultureInfo.InvariantCulture), Convert.ToInt32(fromL[1], CultureInfo.InvariantCulture) } : null;

      UiRow row = null;
      if (control != null && Str(control, "id").Length > 0)
      {
        string wanted = Str(control, "id");
        Native.RECT ready; RealRect(hwnd, out ready);
        List<UiRow> snapRows = Snap(hwnd);
        if (snapRows == null) return Fail(id, "failed", TooSlow);
        foreach (UiRow r in snapRows) if (r.id == wanted) { row = r; break; }
        if (row == null)
        {
          Thread.Sleep(80);
          snapRows = Snap(hwnd);
          if (snapRows == null) return Fail(id, "failed", TooSlow);
          foreach (UiRow r in snapRows) if (r.id == wanted) { row = r; break; }
        }
        ApplyStepHint(row);
        matchHwnd = hwnd;
        if (row == null || !Matches(row, control))
        {
          Dictionary<string, object> ch = Fail(id, "changed", "The control isn't the same any more.");
          ch["way"] = null; ch["did"] = false; ch["flew"] = false; ch["at"] = null; ch["value"] = null; ch["left"] = null; ch["frontStayed"] = !guard.OursCame; ch["ms"] = sw.ElapsedMilliseconds;
          return ch;
        }
      }
      Native.RECT wr; Native.GetWindowRect(hwnd, out wr);
      int[] dest = row != null ? new int[] { row.sx + row.sw / 2, row.sy + row.sh / 2 } : new int[] { wr.Left + (wr.Right - wr.Left) / 2, wr.Top + (wr.Bottom - wr.Top) / 2 };
      bool flew = false;
      int[] flownAt = null;
      if (pointerSpec != null || doWhat == "click")
      {
        PointerFlight pf = pointer.Fly(hwnd, from, dest, pointerSpec);
        flew = pf.flew; flownAt = pf.at;
      }
      if (doWhat == "click" && !flew && Flag(pointerSpec, "mustSee", true)) return Fail(id, "failed", "Pointer not visible. No click sent.");
      if (doWhat == "fly")
      {
        Dictionary<string, object> a = Ok(id, "Pointer flown");
        a["way"] = null; a["did"] = flew; a["flew"] = flew; a["at"] = flownAt; a["value"] = null; a["left"] = null; a["frontStayed"] = !guard.OursCame; a["ms"] = sw.ElapsedMilliseconds;
        return a;
      }
      if (StopHit(stopPath)) return Fail(id, "stopped", "Stopped by stop file");
      List<object> ways = Arr(job.ContainsKey("ways") ? job["ways"] : null);
      if (ways.Count == 0) { ways.Add("direct"); ways.Add("own"); }
      StepResult chosen = null, lastAtt = null;
      string lastDetail = "";
      foreach (object wObj in ways)
      {
        string way = Convert.ToString(wObj, CultureInfo.InvariantCulture).ToLowerInvariant();
        if (DateTime.UtcNow >= stepDeadline) { lastDetail = "Reading this window took too long."; break; }
        if (StopHit(stopPath)) { chosen = new StepResult(); chosen.way = way; chosen.reason = "stopped"; chosen.detail = "Stopped by stop file"; chosen.hardStop = true; break; }
        // The way front waits for the user's pause by itself.
        if (way == "front" ? guard.UserIn : UserCame(hwnd)) { chosen = ForUser(new StepResult(), UserHere); chosen.way = way; break; }
        StepResult att;
        if (way == "direct")
        {
          if (doWhat == "press") { lastDetail = "direct has no key press"; continue; }
          DateTime pauseUntil = Cap(DateTime.UtcNow.AddMilliseconds(Math.Max(0, waitQuietMs)));
          bool pauseOk = false;
          while (true)
          {
            if (StopHit(stopPath)) break;
            if (Native.IdleMs() >= (uint)Math.Max(1, quietMs)) { pauseOk = true; break; }
            if (DateTime.UtcNow >= pauseUntil) break;
            Thread.Sleep(60);
          }
          if (StopHit(stopPath)) { att = new StepResult(); att.way = "direct"; att.reason = "stopped"; att.detail = "Stopped by stop file"; att.hardStop = true; }
          else if (!pauseOk) { att = new StepResult(); att.way = "direct"; att.reason = "user_active"; att.detail = "User is active; direct needs a pause anywhere in the keyboard/mouse"; att.hardStop = true; }
          else att = DirectStep(hwnd, control, doWhat, text, clear, enterKey, times, amount, seeMs);
        }
        else if (way == "own")
        {
          if (doWhat == "press" && control == null) control = new Dictionary<string, object>();
          att = OwnStep(hwnd, control, doWhat, text, clear, enterKey, keyName, times, amount, stopPath, seeMs);
        }
        else if (way == "front")
        {
          att = FrontStep(hwnd, control, doWhat, text, clear, enterKey, quietMs, waitQuietMs, stopPath, seeMs);
        }
        else { lastDetail = "Unknown way: " + way; continue; }
        lastAtt = att;
        if (att.did)
        {
          if (att.reason == null) { chosen = att; break; }
        }
        if (att.hardStop) { chosen = att; break; }
        if (!string.IsNullOrEmpty(att.detail)) lastDetail = att.detail;
      }
      guard.WatchOn(stepDeadline);
      guard.GiveBack();
      // The user came in or left while a way was still proving the focus: that wins over no_way.
      if (chosen == null)
      {
        guard.Round();
        if (guard.UserIn || guard.UserMoved)
        {
          chosen = ForUser(lastAtt ?? new StepResult(), guard.UserIn ? UserHere : UserAway);
          if (chosen.way == null) chosen.way = guard.UserMoved ? "front" : chosen.way;
        }
      }
      if (chosen == null)
      {
        Dictionary<string, object> a = Fail(id, "no_way", lastDetail.Length > 0 ? lastDetail : "No allowed way worked.");
        a["way"] = null; a["did"] = false; a["flew"] = flew; a["at"] = flownAt; a["value"] = null; a["left"] = null; a["frontStayed"] = !guard.OursCame; a["ms"] = sw.ElapsedMilliseconds;
        return a;
      }
      if (chosen.reason != null)
      {
        Dictionary<string, object> a = Fail(id, chosen.reason, chosen.detail);
        a["way"] = chosen.way; a["did"] = false; a["flew"] = flew; a["at"] = flownAt; a["value"] = null; a["left"] = null; a["frontStayed"] = !guard.OursCame; a["ms"] = sw.ElapsedMilliseconds;
        if (chosen.entered.HasValue) a["entered"] = chosen.entered;
        if (chosen.way == "front") a["gaveBack"] = chosen.gaveBack;
        return a;
      }
      Dictionary<string, object> outp = Ok(id, chosen.detail ?? "");
      outp["way"] = chosen.way; outp["did"] = chosen.did; outp["flew"] = flew; outp["at"] = flownAt; outp["value"] = chosen.value; outp["left"] = chosen.left; outp["frontStayed"] = !guard.OursCame; outp["ms"] = sw.ElapsedMilliseconds;
      if (chosen.entered.HasValue) outp["entered"] = chosen.entered;
      if (chosen.way == "front") outp["gaveBack"] = chosen.gaveBack;
      return outp;
      } finally { stepHint = ""; StepOver(hwnd); }
    }

    // The end of every step, also after an error. A window the user came to is theirs: it isn't
    // minimised again when the helper ends.
    void StepOver(IntPtr hwnd)
    {
      if (guard.UserIn) minimized.Remove(hwnd);
      Release();
    }

    // Only shell:AppsFolder\<id>!<app>, nothing else behind shell:.
    string StoreAppId(string program)
    {
      string name = (program ?? "").Trim();
      if (!name.StartsWith("shell:", StringComparison.OrdinalIgnoreCase)) return null;
      string rest = name.Substring(6);
      if (rest.StartsWith("AppsFolder\\", StringComparison.OrdinalIgnoreCase)) rest = rest.Substring(11);
      else if (rest.StartsWith("AppsFolder/", StringComparison.OrdinalIgnoreCase)) rest = rest.Substring(11);
      else return null;
      if (rest.Length == 0) return null;
      if (rest.IndexOf('\\') >= 0 || rest.IndexOf('/') >= 0 || rest.IndexOf(' ') >= 0) return null;
      int bang = rest.IndexOf('!');
      if (bang <= 0 || bang == rest.Length - 1) return null;
      if (rest.IndexOf('!', bang + 1) >= 0) return null;
      return rest;
    }

    bool StartStore(string appId, Dictionary<string, object> job, string target)
    {
      try
      {
        IApplicationActivationManager act = (IApplicationActivationManager)new ApplicationActivationManager();
        StringBuilder args = new StringBuilder();
        foreach (object aObj in Arr(job.ContainsKey("args") ? job["args"] : null))
        {
          string arg = Convert.ToString(aObj, CultureInfo.InvariantCulture);
          if (arg.Length == 0) continue;
          if (args.Length > 0) args.Append(' ');
          args.Append('"').Append(arg.Replace("\"", "")).Append('"');
        }
        if (!string.IsNullOrEmpty(target))
        {
          if (args.Length > 0) args.Append(' ');
          args.Append('"').Append(target.Replace("\"", "")).Append('"');
        }
        uint pid;
        int hr = act.ActivateApplication(appId, args.Length == 0 ? null : args.ToString(), 0, out pid);
        return hr >= 0;
      }
      catch { return false; }
    }

    string FindProgram(string program)
    {
      string name = (program ?? "").Trim();
      if (name.Length == 0) return null;
      if (name.StartsWith("shell:", StringComparison.OrdinalIgnoreCase))
        return StoreAppId(name) == null ? null : name;
      if (File.Exists(name)) return name;
      string exe = name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? name : name + ".exe";
      foreach (RegistryKey root in new RegistryKey[] { Registry.CurrentUser, Registry.LocalMachine })
      {
        try
        {
          using (RegistryKey k = root.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\" + exe))
          {
            if (k != null)
            {
              string val = k.GetValue(null) as string;
              if (!string.IsNullOrEmpty(val))
              {
                val = val.Trim('"');
                if (File.Exists(val)) return val;
              }
            }
          }
        }
        catch {}
      }
      string lower = (name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? name.Substring(0, name.Length - 4) : name).ToLowerInvariant();
      List<string> roots = new List<string>();
      try
      {
        string app = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
        string common = Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData);
        if (!string.IsNullOrEmpty(app)) roots.Add(Path.Combine(app, @"Microsoft\Windows\Start Menu\Programs"));
        if (!string.IsNullOrEmpty(common)) roots.Add(Path.Combine(common, @"Microsoft\Windows\Start Menu\Programs"));
      }
      catch {}
      foreach (string root in roots)
      {
        try
        {
          if (!Directory.Exists(root)) continue;
          foreach (string lnk in Directory.GetFiles(root, "*.lnk", SearchOption.AllDirectories))
          {
            if (Path.GetFileNameWithoutExtension(lnk).ToLowerInvariant() != lower) continue;
            string target = ShortcutTarget(lnk);
            if (!string.IsNullOrEmpty(target) && File.Exists(target)) return target;
          }
        }
        catch {}
      }
      try
      {
        string sys = Environment.GetFolderPath(Environment.SpecialFolder.System);
        string cand = Path.Combine(sys, exe);
        if (File.Exists(cand)) return cand;
      }
      catch {}
      return null;
    }

    string ShortcutTarget(string lnk)
    {
      try
      {
        Type t = Type.GetTypeFromProgID("WScript.Shell");
        if (t == null) return null;
        object shell = Activator.CreateInstance(t);
        object sc = t.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { lnk });
        if (sc == null) return null;
        return sc.GetType().InvokeMember("TargetPath", BindingFlags.GetProperty, null, sc, null) as string;
      }
      catch { return null; }
    }

    Dictionary<string, object> Open(object id, Dictionary<string, object> job)
    {
      string program = Str(job, "program", "");
      string target = Str(job, "target", "");
      int waitMs = Int(job, "waitMs", 15000);
      bool started = false;
      string storeId = StoreAppId(program);
      string exe = FindProgram(program);
      if (exe == null)
      {
        Dictionary<string, object> nf = Fail(id, "failed", "Program not found: " + program);
        nf["window"] = null; nf["started"] = started; nf["frontStayed"] = !started;
        return nf;
      }
      string progName = storeId != null ? "chatgpt" : Path.GetFileNameWithoutExtension(exe).ToLowerInvariant();
      HashSet<IntPtr> before = new HashSet<IntPtr>();
      foreach (IntPtr h in TopWindows()) before.Add(h);
      Watch(IntPtr.Zero, progName);
      try {
      if (storeId != null)
      {
        started = StartStore(storeId, job, target);
        if (!started)
        {
          Dictionary<string, object> a = Fail(id, "failed", "Could not start " + program);
          a["window"] = null; a["started"] = false; a["frontStayed"] = !guard.OursCame;
          return a;
        }
      }
      else
      {
      Native.STARTUPINFO si = new Native.STARTUPINFO();
      si.cb = Marshal.SizeOf(typeof(Native.STARTUPINFO));
      si.dwFlags = 1; si.wShowWindow = 4;
      Native.PROCESS_INFORMATION pi;
      StringBuilder cmd = new StringBuilder();
      cmd.Append('"').Append(exe).Append('"');
      foreach (object aObj in Arr(job.ContainsKey("args") ? job["args"] : null))
      {
        string arg = Convert.ToString(aObj, CultureInfo.InvariantCulture);
        if (arg.Length == 0) continue;
        cmd.Append(" \"").Append(arg.Replace("\"", "")).Append('"');
      }
      if (!string.IsNullOrEmpty(target)) cmd.Append(" \"").Append(target.Replace("\"", "")).Append('"');
      started = Native.CreateProcessW(exe, cmd, IntPtr.Zero, IntPtr.Zero, false, 0, IntPtr.Zero, null, ref si, out pi);
      if (!started)
      {
        Dictionary<string, object> a = Fail(id, "failed", "Could not start " + program + " (error " + Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture) + ")");
        a["window"] = null; a["started"] = false; a["frontStayed"] = !guard.OursCame;
        return a;
      }
      try { if (pi.hThread != IntPtr.Zero) Native.CloseHandle(pi.hThread); if (pi.hProcess != IntPtr.Zero) Native.CloseHandle(pi.hProcess); } catch {}
      }
      DateTime until = DateTime.UtcNow.AddMilliseconds(Math.Max(100, waitMs));
      IntPtr found = IntPtr.Zero;
      while (DateTime.UtcNow < until && found == IntPtr.Zero)
      {
        foreach (IntPtr h in TopWindows())
        {
          if (before.Contains(h)) continue;
          uint hp; Native.GetWindowThreadProcessId(h, out hp);
          string pn = "";
          try { pn = Process.GetProcessById((int)hp).ProcessName.ToLowerInvariant(); } catch {}
          if (pn == progName) { found = h; break; }
        }
        if (found == IntPtr.Zero) Thread.Sleep(160);
      }
      bool newWindow = found != IntPtr.Zero;
      if (!newWindow)
      {
        // No new window: name one the program already has, if any.
        foreach (IntPtr h in TopWindows())
        {
          uint hp; Native.GetWindowThreadProcessId(h, out hp);
          string pn = "";
          try { pn = Process.GetProcessById((int)hp).ProcessName.ToLowerInvariant(); } catch {}
          if (pn == progName) { found = h; break; }
        }
      }
      // A new window often comes forward a moment after it is there, when its page is ready.
      if (found == IntPtr.Zero)
      {
        Dictionary<string, object> a = Fail(id, "window_closed", "The program started, but no window of it appeared.");
        a["window"] = null; a["started"] = true; a["frontStayed"] = !guard.OursCame;
        return a;
      }
      RestoreGhost(found);
      if (LooksChromium(found))
      {
        DateTime paintUntil = DateTime.UtcNow.AddMilliseconds(8000);
        AskReader(found);
        List<UiRow> openRows = Snap(found, 3000);
        if (!HasDocument(openRows)) PaintPage(found, paintUntil, 5000); // a browser that just starts
        if (!AlwaysOnTop(found)) PutBehindFront(found);
      }
      guard.WatchQuiet(2000, 8000);
      guard.GiveBack();
      // If ours is still in front, Activate may have failed. Put it behind the user's window without taking the front.
      IntPtr back = guard.UserWindow;
      if (back != IntPtr.Zero && Native.GetForegroundWindow() == found && Native.IsWindow(back))
        Native.SetWindowPos(found, back, 0, 0, 0, 0, SwpNoMove | SwpNoSize | SwpNoActivate);
      else if (!AlwaysOnTop(found)) PutBehindFront(found);
      uint fpid; Native.GetWindowThreadProcessId(found, out fpid);
      Dictionary<string, object> ok = Ok(id);
      ok["window"] = Token(found, fpid);
      ok["started"] = newWindow;
      ok["frontStayed"] = !guard.OursCame;
      return ok;
      } finally { Release(); }
    }

    // __PART3C__
  }

  public class PointerFlight
  {
    public bool flew;
    public int[] at;
  }

  public class PointerHost : IDisposable
  {
    readonly object gate = new object();
    Thread thread;
    IntPtr hwnd = IntPtr.Zero;
    string className;
    Native.WndProc wndProc;
    bool started, ready, disposed, animations;
    IntPtr target;
    int[] from, dest, lastPos, targetOrigin;
    Dictionary<string, object> spec;
    DateTime start;
    int durationMs;
    bool flying, visible;
    int frames;
    ManualResetEvent done;
    int tailDots = 0, tailSpacingMs = 0, rippleMs = 0, pressMs = 0, restMs = 0, fadeMs = 0;
    float tailWidth = 1f, rippleRadius = 0f, pressScale = 1f;
    readonly List<int[]> trail = new List<int[]>();

    public PointerHost()
    {
      className = "SkyWakePointer_" + Process.GetCurrentProcess().Id.ToString(CultureInfo.InvariantCulture);
      bool anim;
      try { Native.SystemParametersInfoW(0x1042, 0, out anim, 0); } catch { anim = true; }
      animations = anim;
    }

    void EnsureThread()
    {
      lock (gate)
      {
        if (started) return;
        started = true; ready = false;
        thread = new Thread(Loop);
        thread.SetApartmentState(ApartmentState.STA);
        thread.IsBackground = true;
        thread.Start();
        while (!ready) Monitor.Wait(gate, 100);
      }
    }

    void Loop()
    {
      Native.Dpi();
      wndProc = new Native.WndProc(WndProc);
      Native.WNDCLASSEX wc = new Native.WNDCLASSEX();
      wc.cbSize = Marshal.SizeOf(typeof(Native.WNDCLASSEX));
      wc.lpfnWndProc = wndProc;
      wc.hInstance = Native.GetModuleHandleW(null);
      wc.lpszClassName = className;
      Native.RegisterClassExW(ref wc);
      uint ex = 0x00080000 | 0x00000020 | 0x00000080 | 0x08000000; // LAYERED|TRANSPARENT|TOOLWINDOW|NOACTIVATE
      hwnd = Native.CreateWindowExW(ex, className, "", 0x80000000, 0, 0, 1, 1, IntPtr.Zero, IntPtr.Zero, wc.hInstance, IntPtr.Zero);
      if (hwnd != IntPtr.Zero) Native.SetTimer(hwnd, new IntPtr(1), 15, IntPtr.Zero);
      lock (gate) { ready = true; Monitor.PulseAll(gate); }
      if (hwnd == IntPtr.Zero) return;
      Native.MSG msg;
      while (Native.GetMessageW(out msg, IntPtr.Zero, 0, 0))
      {
        if (msg.message == 0x0113) { try { Tick(); } catch { lock (gate) HidePointer(); } continue; } // WM_TIMER
        if (msg.message == 0x0010 || msg.message == 0x0012) break; // WM_CLOSE/WM_QUIT
        Native.TranslateMessage(ref msg);
        Native.DispatchMessageW(ref msg);
      }
    }

    IntPtr WndProc(IntPtr h, uint msg, IntPtr w, IntPtr l)
    {
      if (msg == 0x0010) { Native.DestroyWindow(h); return IntPtr.Zero; }
      return Native.DefWindowProcW(h, msg, w, l);
    }

    int SpecInt(string key, int fb)
    {
      object v;
      if (spec == null || !spec.TryGetValue(key, out v) || v == null) return fb;
      if (v is int) return (int)v;
      if (v is double) return (int)(double)v;
      int n; return int.TryParse(Convert.ToString(v, CultureInfo.InvariantCulture), out n) ? n : fb;
    }

    string SpecStr(string key, string fb)
    {
      object v;
      if (spec != null && spec.TryGetValue(key, out v) && v != null) return Convert.ToString(v, CultureInfo.InvariantCulture);
      return fb;
    }

    Dictionary<string, object> SpecObj(string key)
    {
      object v;
      if (spec != null && spec.TryGetValue(key, out v)) return v as Dictionary<string, object>;
      return null;
    }

    int SubInt(string key, string sub, int fb)
    {
      Dictionary<string, object> o = SpecObj(key);
      if (o == null) return fb;
      object v;
      if (!o.TryGetValue(sub, out v) || v == null) return fb;
      if (v is int) return (int)v;
      if (v is double) return (int)(double)v;
      int n; return int.TryParse(Convert.ToString(v, CultureInfo.InvariantCulture), out n) ? n : fb;
    }

    float SubFloat(string key, string sub, float fb)
    {
      Dictionary<string, object> o = SpecObj(key);
      if (o == null) return fb;
      object v;
      if (!o.TryGetValue(sub, out v) || v == null) return fb;
      float f; return float.TryParse(Convert.ToString(v, CultureInfo.InvariantCulture), NumberStyles.Float, CultureInfo.InvariantCulture, out f) ? f : fb;
    }

    void ReadPointerNumbers()
    {
      tailDots = SubInt("tail", "dots", 0);
      tailSpacingMs = SubInt("tail", "spacingMs", 0);
      tailWidth = SubFloat("tail", "width", 1f);
      rippleMs = SubInt("ripple", "ms", 0);
      rippleRadius = SubFloat("ripple", "radius", 0f);
      pressMs = SubInt("press", "ms", 0);
      pressScale = SubFloat("press", "scale", 1f);
      restMs = SubInt("rest", "ms", 0);
      fadeMs = SubInt("fade", "ms", 0);
    }

    public PointerFlight Fly(IntPtr targetHwnd, int[] fromPos, int[] destPos, Dictionary<string, object> pointerSpec)
    {
      EnsureThread();
      PointerFlight res = new PointerFlight();
      res.flew = false; res.at = destPos;
      if (hwnd == IntPtr.Zero) return res;
      lock (gate)
      {
        target = targetHwnd; dest = destPos; spec = pointerSpec ?? new Dictionary<string, object>();
        ReadPointerNumbers();
        trail.Clear();
        Native.RECT tr;
        bool haveTr = Native.GetWindowRect(targetHwnd, out tr);
        if (fromPos != null) from = fromPos;
        else if (haveTr)
        {
          int[] cands = new int[] { tr.Left, dest[1], tr.Right, dest[1], dest[0], tr.Top, dest[0], tr.Bottom };
          int best = 0; double bestD = double.MaxValue;
          for (int k = 0; k < 4; k++)
          {
            double ddx = cands[k * 2] - dest[0], ddy = cands[k * 2 + 1] - dest[1];
            double d2 = ddx * ddx + ddy * ddy;
            if (d2 < bestD) { bestD = d2; best = k; }
          }
          from = new int[] { cands[best * 2], cands[best * 2 + 1] };
        }
        else from = dest;
        int dx = dest[0] - from[0], dy = dest[1] - from[1];
        double dist = Math.Sqrt(dx * dx + dy * dy);
        int msMin = Math.Max(1, Math.Min(5000, SpecInt("msMin", 300)));
        int msMax = Math.Max(msMin, Math.Min(5000, SpecInt("msMax", 450)));
        double perPx;
        if (!double.TryParse(SpecStr("msPerPx", "0.20"), NumberStyles.Float, CultureInfo.InvariantCulture, out perPx)
            || double.IsNaN(perPx) || double.IsInfinity(perPx) || perPx < 0) perPx = 0.20;
        durationMs = (int)Math.Min(msMax, msMin + dist * perPx);
        if (!animations) durationMs = 1;
        targetOrigin = haveTr ? new int[] { tr.Left, tr.Top } : new int[] { 0, 0 };
        start = DateTime.UtcNow;
        frames = 0; flying = true; visible = true; lastPos = from;
        if (done != null) done.Close();
        done = new ManualResetEvent(false);
      }
      bool completed = done.WaitOne(durationMs + 800);
      lock (gate)
      {
        Native.POINT tip = new Native.POINT(); tip.X = dest[0]; tip.Y = dest[1];
        res.flew = completed && animations && visible && !flying && frames >= 2
          && Native.IsWindowVisible(hwnd) && Native.GetAncestor(Native.WindowFromPoint(tip), 2) == target;
        if (!res.flew) HidePointer();
        res.at = lastPos ?? dest;
      }
      return res;
    }

    void HidePointer()
    {
      flying = visible = false;
      Native.ShowWindow(hwnd, 0);
      if (done != null) done.Set();
    }

    void Tick()
    {
      if (hwnd == IntPtr.Zero || disposed) return;
      lock (gate)
      {
        if (!visible && !flying) return;
        if (target == IntPtr.Zero || !Native.IsWindow(target) || !Native.IsWindowVisible(target) || Native.IsIconic(target))
        {
          HidePointer();
          return;
        }
        Native.RECT tr;
        if (Native.GetWindowRect(target, out tr))
        {
          int ddx = tr.Left - targetOrigin[0], ddy = tr.Top - targetOrigin[1];
          if (ddx != 0 || ddy != 0)
          {
            targetOrigin = new int[] { tr.Left, tr.Top };
            if (lastPos != null) lastPos = new int[] { lastPos[0] + ddx, lastPos[1] + ddy };
            dest = new int[] { dest[0] + ddx, dest[1] + ddy };
            from = new int[] { from[0] + ddx, from[1] + ddy };
          }
        }
        if (flying)
        {
          double elapsed = (DateTime.UtcNow - start).TotalMilliseconds;
          double t = Math.Min(1.0, elapsed / durationMs);
          int[] pos = PathPos(t);
          if (lastPos != null && (lastPos[0] != pos[0] || lastPos[1] != pos[1]))
          {
            trail.Add(lastPos);
            int keep = Math.Max(0, tailDots);
            while (trail.Count > keep) trail.RemoveAt(0);
          }
          lastPos = pos;
          if (!DrawAt(pos)) { HidePointer(); return; }
          frames++;
          if (elapsed >= durationMs)
          {
            flying = false;
            lastPos = dest;
            if (done != null) done.Set();
          }
        }
        else if (visible && lastPos != null)
        {
          double since = (DateTime.UtcNow - start).TotalMilliseconds - durationMs;
          if (since > Math.Max(pressMs, rippleMs) + 400 || !DrawAt(lastPos)) HidePointer();
        }
      }
    }

    int[] PathPos(double t)
    {
      double dx = dest[0] - from[0], dy = dest[1] - from[1];
      double turn = dx >= 0 ? 1.0 : -1.0;
      List<object> rows = spec.ContainsKey("path") && spec["path"] is List<object> ? (List<object>)spec["path"] : new List<object>();
      double along = t, side = 0.0;
      if (rows.Count > 0)
      {
        double pa = 0, ps = 0, na = 1, ns = 0;
        bool found = false;
        for (int i = 0; i < rows.Count; i++)
        {
          List<object> row = rows[i] as List<object>;
          if (row == null || row.Count < 2) continue;
          double a = Convert.ToDouble(row[0], CultureInfo.InvariantCulture);
          double s = Convert.ToDouble(row[1], CultureInfo.InvariantCulture);
          if (t <= a) { na = a; ns = s; found = true; break; }
          pa = a; ps = s; na = a; ns = s;
        }
        if (!found) { na = 1; ns = 0; }
        double span = na - pa;
        double frac = span > 1e-6 ? (t - pa) / span : 1.0;
        along = pa + (na - pa) * frac;
        side = ps + (ns - ps) * frac;
      }
      int x = (int)Math.Round(from[0] + dx * along + dy * side * turn);
      int y = (int)Math.Round(from[1] + dy * along - dx * side * turn);
      return new int[] { x, y };
    }

    static Color HexColor(string hex, Color fb)
    {
      try
      {
        string h = (hex ?? "").Trim();
        if (h.StartsWith("#")) h = h.Substring(1);
        if (h.Length == 6) return Color.FromArgb(255, int.Parse(h.Substring(0, 2), NumberStyles.HexNumber), int.Parse(h.Substring(2, 2), NumberStyles.HexNumber), int.Parse(h.Substring(4, 2), NumberStyles.HexNumber));
      }
      catch {}
      return fb;
    }

    bool DrawAt(int[] pos)
    {
      if (hwnd == IntPtr.Zero || pos == null) return false;
      try
      {
        int w = 440, h = 280, tipX = 140, tipY = 140;
        int ox = pos[0] - tipX, oy = pos[1] - tipY;
        using (Bitmap bmp = new Bitmap(w, h, PixelFormat.Format32bppPArgb))
        {
          using (Graphics g = Graphics.FromImage(bmp))
          {
            g.Clear(Color.Transparent);
            g.SmoothingMode = SmoothingMode.AntiAlias;
            Color fill = HexColor(SpecStr("fill", "#14B8A6"), Color.FromArgb(20, 184, 166));
            if (tailDots > 0 && tailWidth > 0f)
            {
              for (int i = 0; i < trail.Count; i++)
              {
                int[] tp = trail[i];
                int age = trail.Count - i;
                float r = Math.Max(0.5f, tailWidth * (1f - (float)age / (trail.Count + 1)));
                int alpha = Math.Max(30, 200 - age * (180 / Math.Max(1, trail.Count)));
                using (SolidBrush tb = new SolidBrush(Color.FromArgb(alpha, fill)))
                  g.FillEllipse(tb, tp[0] - ox - r, tp[1] - oy - r, r * 2f, r * 2f);
              }
            }
            if (rippleMs > 0 && rippleRadius > 0f)
            {
              double since = (DateTime.UtcNow - start).TotalMilliseconds - durationMs;
              if (since >= 0 && since <= rippleMs)
              {
                float rr = (float)(rippleRadius * (since / rippleMs));
                using (Pen rp = new Pen(Color.FromArgb(180, fill), 2f)) g.DrawEllipse(rp, tipX - rr, tipY - rr, rr * 2f, rr * 2f);
              }
            }
            if (pressMs > 0 && pressScale != 1f)
            {
              double since = (DateTime.UtcNow - start).TotalMilliseconds - durationMs;
              if (since >= 0 && since <= pressMs)
              {
                float k = 1f + (pressScale - 1f) * (float)(1.0 - Math.Abs(2.0 * since / pressMs - 1.0));
                g.TranslateTransform(tipX, tipY);
                g.ScaleTransform(k, k);
                g.TranslateTransform(-tipX, -tipY);
              }
            }
            Color edge = HexColor(SpecStr("edge", "#FFFFFF"), Color.White);
            float ew = 2f;
            object oww;
            if (spec != null && spec.TryGetValue("edgeWidth", out oww) && oww != null) float.TryParse(Convert.ToString(oww, CultureInfo.InvariantCulture), NumberStyles.Float, CultureInfo.InvariantCulture, out ew);
            List<PointF> pts = new List<PointF>();
            double tx = tipX, ty = tipY;
            object ao;
            if (spec != null && spec.TryGetValue("arrow", out ao) && ao != null)
            {
              List<object> ap = null;
              if (ao is Dictionary<string, object>)
              {
                Dictionary<string, object> ad = (Dictionary<string, object>)ao;
                if (ad.ContainsKey("points")) ap = ad["points"] as List<object>;
                if (ad.ContainsKey("tip"))
                {
                  List<object> tp = ad["tip"] as List<object>;
                  if (tp != null && tp.Count >= 2)
                  {
                    tx = tipX - Convert.ToDouble(tp[0], CultureInfo.InvariantCulture);
                    ty = tipY - Convert.ToDouble(tp[1], CultureInfo.InvariantCulture);
                  }
                }
              }
              else ap = ao as List<object>;
              if (ap != null)
              {
                foreach (object item in ap)
                {
                  List<object> pair = item as List<object>;
                  if (pair != null && pair.Count >= 2) pts.Add(new PointF((float)(tx + Convert.ToDouble(pair[0], CultureInfo.InvariantCulture)), (float)(ty + Convert.ToDouble(pair[1], CultureInfo.InvariantCulture))));
                }
              }
            }
            if (pts.Count < 3)
            {
              pts.Clear();
              pts.Add(new PointF((float)tx, (float)ty));
              pts.Add(new PointF((float)tx + 2, (float)ty + 26));
              pts.Add(new PointF((float)tx + 9, (float)ty + 19));
              pts.Add(new PointF((float)tx + 14, (float)ty + 31));
              pts.Add(new PointF((float)tx + 19, (float)ty + 29));
              pts.Add(new PointF((float)tx + 14, (float)ty + 18));
              pts.Add(new PointF((float)tx + 23, (float)ty + 17));
            }
            g.TranslateTransform(tipX, tipY);
            g.ScaleTransform(1.45f, 1.45f);
            g.TranslateTransform(-tipX, -tipY);
            using (SolidBrush br = new SolidBrush(fill)) g.FillPolygon(br, pts.ToArray());
            using (Pen pn = new Pen(edge, ew)) { pn.LineJoin = LineJoin.Round; g.DrawPolygon(pn, pts.ToArray()); }
            g.ResetTransform();
            string label = SpecStr("label", "");
            if (!string.IsNullOrEmpty(label))
            {
              using (Font f = new Font("Segoe UI", 12f, FontStyle.Bold))
              {
                SizeF sz = g.MeasureString(label, f);
                float lx = (float)tx + 42, ly = (float)ty;
                using (SolidBrush bg = new SolidBrush(Color.FromArgb(225, 15, 23, 42))) g.FillRectangle(bg, lx - 3, ly - 2, sz.Width + 6, sz.Height + 4);
                using (SolidBrush tb = new SolidBrush(Color.White)) g.DrawString(label, f, tb, lx, ly);
              }
            }
          }
          IntPtr screenDc = Native.CreateCompatibleDC(IntPtr.Zero);
          IntPtr hBmp = bmp.GetHbitmap(Color.FromArgb(0));
          IntPtr old = Native.SelectObject(screenDc, hBmp);
          try
          {
            Native.POINT dst = new Native.POINT(); dst.X = ox; dst.Y = oy;
            Native.SIZE size = new Native.SIZE(); size.cx = w; size.cy = h;
            Native.POINT src = new Native.POINT(); src.X = 0; src.Y = 0;
            Native.BLENDFUNCTION blend = new Native.BLENDFUNCTION(); blend.BlendOp = 0; blend.BlendFlags = 0; blend.SourceConstantAlpha = 255; blend.AlphaFormat = 1;
            if (!Native.UpdateLayeredWindow(hwnd, IntPtr.Zero, ref dst, ref size, screenDc, ref src, 0, ref blend, 2)) return false;
            IntPtr after = Native.GetWindow(target, 3); // GW_HWNDPREV: directly above our target window only
            // Show without stealing focus. Never insert the overlay relative to itself.
            const uint show = 0x0040 | 0x0010 | 0x0001; // SHOWWINDOW | NOACTIVATE | NOSIZE
            uint flags = after == hwnd ? show | 0x0004u : show;
            return Native.SetWindowPos(hwnd, after, ox, oy, w, h, flags)
              && Native.IsWindowVisible(hwnd) && Native.GetWindow(target, 3) == hwnd;
          }
          finally
          {
            Native.SelectObject(screenDc, old);
            Native.DeleteObject(hBmp);
            Native.DeleteDC(screenDc);
          }
        }
      }
      catch { return false; }
    }

    public void Dispose()
    {
      lock (gate)
      {
        if (disposed) return;
        disposed = true;
        visible = false; flying = false;
        if (done != null) done.Set();
      }
      try
      {
        if (hwnd != IntPtr.Zero) Native.ShowWindow(hwnd, 0);
        int tries = 0;
        while (thread != null && thread.IsAlive && tries++ < 50) Thread.Sleep(10);
      }
      catch {}
    }
  }
}
