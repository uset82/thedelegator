/**
 * FS-04B: one approved page inside a window, and nothing of what stands around it.
 *
 * lib/skywake/windows/embedded.cs is no program of its own. It adds the class PageView
 * to the helper, and skywake.ps1 compiles both files into one. These tests start the real
 * helper once, take the program that it built, and hand PageView pretend pages and places.
 * To see that `Find` really finds something, they open a small window of their own far outside
 * the screen. Nobody sees it, it never takes the front, and nothing is pressed.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { neverWindow } from "../lib/skywake/rules.mjs";
import { helper } from "../lib/skywake/windows/index.mjs";

const SKIP = process.platform === "win32" ? false : "PageView is part of the Windows helper";
const PAGE = "http://127.0.0.1:4181/";
const IDE = "vscode-file://vscode-app/c:/ide/index.html";

const PAGES = [
  { what: "the page, beside the IDE's own", said: [IDE, PAGE], is: 1 },
  { what: "the page, with something behind its address", said: [IDE, `${PAGE}?level=2#top`], is: 1 },
  { what: "another page of the same server", said: [`${PAGE}other`], is: -1 },
  { what: "another port that begins the same", said: ["http://127.0.0.1:41811/"], is: -1 },
  { what: "another host that begins the same", said: ["http://127.0.0.1:4181.example.test/"], is: -1 },
  { what: "the address as a user name", said: ["http://127.0.0.1:4181@example.test/"], is: -1 },
  { what: "a user name in front of it", said: ["http://me@127.0.0.1:4181/"], is: -1 },
  { what: "https instead of http", said: ["https://127.0.0.1:4181/"], is: -1 },
  { what: "the address inside another one", said: [`http://example.test/?to=${PAGE}`], is: -1 },
  { what: "the page twice", said: [PAGE, IDE, PAGE], is: -1 },
  { what: "the page twice, once with something behind it", said: [PAGE, `${PAGE}#b`], is: -1 },
  { what: "no page at all", said: [], is: -1 },
  { what: "nothing that is an address", said: ["", "about:blank", "not an address"], is: -1 },
  { what: "nothing approved", approved: "", said: ["", PAGE], is: -1 },
];

// left, top, width, height on the screen. What comes back is relative to the window.
const WINDOW = [100, 50, 1600, 900];
const VIEW = [400, 150, 800, 600];
const HALF_OUT = [1400, 150, 800, 600];
const EMPTY = ["Infinity", "Infinity", "-Infinity", "-Infinity"];
const PLACES = [
  { what: "the page itself", place: VIEW, is: [300, 100, 800, 600] },
  { what: "a button in the page", place: [500, 200, 80, 30], is: [400, 150, 80, 30] },
  { what: "one pixel over the right edge", place: [1150, 200, 51, 30], is: [1050, 150, 50, 30] },
  { what: "one pixel over the left edge", place: [399, 200, 80, 30], is: [300, 150, 79, 30] },
  { what: "one pixel over the top", place: [500, 149, 80, 30], is: [400, 100, 80, 29] },
  { what: "one pixel over the bottom", place: [500, 721, 80, 30], is: [400, 671, 80, 29] },
  { what: "a button right beside the page", place: [1200, 200, 80, 30], is: null },
  { what: "a button left of the page", place: [320, 200, 80, 30], is: null },
  { what: "a button right below the page", place: [500, 750, 80, 30], is: null },
  { what: "a page that sticks out of the window", page: HALF_OUT, place: HALF_OUT, is: [1300, 100, 300, 600] },
  { what: "a button in it that sticks out, too", page: HALF_OUT, place: [1650, 200, 100, 30], is: [1550, 150, 50, 30] },
  { what: "a button in it that nobody can see", page: HALF_OUT, place: [1750, 200, 100, 30], is: null },
  { what: "a button without a place", place: EMPTY, is: null },
  { what: "a button whose place is no number", place: ["NaN", 200, 80, 30], is: null },
  { what: "a button in a page without a place", page: EMPTY, place: [500, 200, 80, 30], is: null },
];

// What stands in a real window, each part inside the one before it, as a page lies inside an IDE. A page is a Document that says RootWebArea, like in Chrome.
const FINDS = [
  { what: "the approved page beside the IDE's own", parts: [["page", IDE], ["page", PAGE], ["field", "a private line"]], is: 1 },
  { what: "the approved page with something behind its address", parts: [["page", `${PAGE}?level=2#top`]], is: 0 },
  { what: "only another page", parts: [["page", IDE], ["page", `${PAGE}other`]], is: null },
  { what: "the approved page twice", parts: [["page", PAGE], ["page", PAGE]], is: null },
  { what: "its address only in a text field, like the address bar", parts: [["page", IDE], ["field", PAGE]], is: null },
  { what: "its address only in a document that is no page of its own", parts: [["frame", PAGE]], is: null },
];

// Windows gives broken numbers at 125 and 150 %. The same ones in every run.
let seed = 4181;
const any = (from, to) => { seed = (seed * 1103515245 + 12345) % 2147483648; return from + (seed / 2147483648) * (to - from); };
const MANY = Array.from({ length: 600 }, () => {
  const window = [any(-900, 900), any(-400, 400), any(300, 2200), any(200, 1400)];
  const page = [window[0] + any(-200, 400), window[1] + any(-100, 300), any(40, 1800), any(40, 1200)];
  const place = [page[0] + any(-90, page[2] + 30), page[1] + any(-60, page[3] + 30), any(1, 300), any(1, 200)];
  return { window, page, place };
});

// Other programs may look into a new window, too. Only who reads at every single search is meant.
const TIMES = 5;

const ASK = String.raw`
  param([string]$Program, [string]$Cases)
  $ErrorActionPreference = 'Stop'
  Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
  Add-Type -Path $Program
  $c = [IO.File]::ReadAllText($Cases, [Text.Encoding]::UTF8) | ConvertFrom-Json
  $say = @{ embedded = ($null -ne ('SkyWake.Embedded' -as [type])); pages = @(); places = @(); many = @(); find = @() }
  foreach ($p in $c.pages) { $say.pages += [SkyWake.PageView]::Pick([string]$p.approved, [string[]]@($p.said)) }
  function Cut($q) { @{ place = [SkyWake.PageView]::Cut([double[]]$q.window, [double[]]$q.page, [double[]]$q.place) } }
  foreach ($q in $c.places) { $say.places += Cut $q }
  foreach ($q in $c.many) { $say.many += @{ place = (Cut $q).place; page = [SkyWake.PageView]::Cut([double[]]$q.window, [double[]]$q.page, [double[]]$q.page) } }
  Add-Type -AssemblyName PresentationCore, PresentationFramework, System.Xaml, UIAutomationProvider
  Add-Type -ReferencedAssemblies PresentationCore, PresentationFramework, WindowsBase, System.Xaml, UIAutomationProvider, UIAutomationTypes -TypeDefinition $c.far
  $say.found = @()
  foreach ($f in $c.finds) {
    $h = [FS04B.Far]::Open([string[]]@($f.parts | % { $_[0] }), [string[]]@($f.parts | % { $_[1] }))
    try {
      # Windows may refuse a search in a window that is just being drawn. That says nothing about PageView.
      foreach ($n in 1..${TIMES}) { for ($t = 1; ; $t++) { try { $el = [SkyWake.PageView]::Find($h, [string]$f.approved); break } catch { if ($t -ge 5) { throw }; Start-Sleep -Milliseconds 300 } } }
      $read = @([FS04B.Far]::Read())
      $say.found += @{ at = $(if ($null -eq $el) { $null } else { $el.Current.ClassName }); read = $read }
    } finally { [FS04B.Far]::Close() }
  }
  Add-Type -Namespace FS04B -Name User -MemberDefinition '[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowW(string c, string t);'
  foreach ($h in @([IntPtr]::Zero, [FS04B.User]::FindWindowW('Shell_TrayWnd', $null))) { $say.find += ($null -eq [SkyWake.PageView]::Find($h, '${PAGE}')) }
  $say | ConvertTo-Json -Depth 6 -Compress
`;

// A window of our own at -30000, -30000. A field counts how often somebody asks for its name or its text.
const FAR = String.raw`
using System; using System.Linq; using System.Threading; using System.Windows; using System.Windows.Automation.Peers; using System.Windows.Automation.Provider; using System.Windows.Controls; using System.Windows.Interop; using System.Windows.Threading;
namespace FS04B {
  public class Part : Border {
    public string Kind, Text, Number; public int Asked;
    protected override AutomationPeer OnCreateAutomationPeer() { return new Peer(this); }
  }
  public class Peer : FrameworkElementAutomationPeer, IValueProvider {
    public Peer(Part p) : base(p) {}
    Part P { get { return (Part)Owner; } }
    protected override AutomationControlType GetAutomationControlTypeCore() { return P.Kind == "field" ? AutomationControlType.Edit : AutomationControlType.Document; }
    protected override string GetAutomationIdCore() { return P.Kind == "page" ? "RootWebArea" : P.Kind; }
    protected override string GetClassNameCore() { return P.Number; }
    protected override string GetNameCore() { if (P.Kind == "field") P.Asked++; return "private"; }
    protected override bool IsControlElementCore() { return true; }
    protected override bool IsContentElementCore() { return true; }
    public override object GetPattern(PatternInterface i) { return i == PatternInterface.Value ? this : base.GetPattern(i); }
    public string Value { get { if (P.Kind == "field") P.Asked++; return P.Text; } }
    public bool IsReadOnly { get { return true; } }
    public void SetValue(string v) { throw new InvalidOperationException("nobody writes here"); }
  }
  public static class Far {
    static Window window; static Part[] parts;
    public static IntPtr Open(string[] kinds, string[] texts) {
      var ready = new ManualResetEvent(false); IntPtr h = IntPtr.Zero; Exception wrong = null;
      var t = new Thread(() => {
        try {
          parts = kinds.Select((k, i) => new Part { Kind = k, Text = texts[i], Number = "part" + i, Padding = new Thickness(10) }).ToArray();
          for (int i = 1; i < parts.Length; i++) parts[i - 1].Child = parts[i];
          window = new Window { Title = "FS-04B test", Content = parts[0], Left = -30000, Top = -30000, Width = 320, Height = 400, WindowStyle = WindowStyle.None, ResizeMode = ResizeMode.NoResize, ShowInTaskbar = false, ShowActivated = false, WindowStartupLocation = WindowStartupLocation.Manual };
          window.Show(); h = new WindowInteropHelper(window).Handle;
        } catch (Exception e) { wrong = e; }
        ready.Set(); if (wrong == null) Dispatcher.Run();
      });
      t.SetApartmentState(ApartmentState.STA); t.IsBackground = true; t.Start();
      if (!ready.WaitOne(15000) || wrong != null) throw new Exception("the test window didn't open", wrong);
      window.Dispatcher.Invoke(new Action(() => {}), DispatcherPriority.ContextIdle);
      return h;
    }
    public static int[] Read() { return (int[])window.Dispatcher.Invoke(new Func<int[]>(() => parts.Select(p => p.Asked).ToArray())); }
    public static void Close() { window.Dispatcher.Invoke(new Action(() => { window.Close(); Dispatcher.CurrentDispatcher.BeginInvokeShutdown(DispatcherPriority.Background); })); }
  }
}`;

let dir; let said; let status;
before(() => {
  if (SKIP) return;
  dir = mkdtempSync(join(tmpdir(), "fs04b-"));
  const run = (args, input) => spawnSync("powershell.exe", args, { input, encoding: "utf8", timeout: 60000, windowsHide: true });
  const h = helper({ env: process.env });
  const first = run([...h.args, "-CacheDir", dir], `${JSON.stringify({ v: 2, id: 1, mode: "status" })}\n`);
  const program = readdirSync(dir).find((name) => name.endsWith(".dll"));
  assert.ok(program, `the helper that runs on Windows doesn't compile: ${first.stderr.slice(0, 600)}`);
  status = JSON.parse(first.stdout.trim().split("\n")[0]);
  const full = (q) => ({ window: WINDOW, page: VIEW, ...q });
  writeFileSync(join(dir, "ask.ps1"), ASK);
  writeFileSync(join(dir, "cases.json"), JSON.stringify({ pages: PAGES.map((p) => ({ approved: PAGE, ...p })), places: PLACES.map(full), many: MANY, far: FAR, finds: FINDS.map((f) => ({ approved: PAGE, ...f })) }));
  const second = run(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(dir, "ask.ps1"), "-Program", join(dir, program), "-Cases", join(dir, "cases.json")]);
  assert.equal(second.status, 0, `PageView in the program of the helper: ${second.stderr.slice(0, 600)}`);
  said = JSON.parse(second.stdout);
});
after(() => { if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

test("FS-04B: the helper that runs holds PageView, and answers as before", { skip: SKIP }, () => {
  assert.equal(status.ok, true);
  assert.equal(status.id, 1);
  assert.equal(said.embedded, false, "embedded.cs is no second program");
});

test("FS-04B: the page is found by its own address, and only when it is there once", { skip: SKIP }, () => {
  PAGES.forEach((p, i) => assert.equal(said.pages[i], p.is, p.what));
});

test("FS-04B: a place is cut to what can be seen of it in the page", { skip: SKIP }, () => {
  PLACES.forEach((p, i) => assert.deepEqual(said.places[i].place, p.is, p.what));
});

test("FS-04B: nothing sticks out of the page, not by a pixel, at any screen size", { skip: SKIP }, () => {
  let seen = 0;
  MANY.forEach(({ window: w, page: p, place: c }, i) => {
    const { place, page } = said.many[i];
    if (place) {
      assert.ok(page, `place ${i}: a part of a page that can't be seen`);
      assert.ok(place.every(Number.isInteger) && place[2] > 0 && place[3] > 0, `place ${i}: ${place}`);
      assert.ok(place[0] >= page[0] && place[1] >= page[1] && place[0] + place[2] <= page[0] + page[2] && place[1] + place[3] <= page[1] + page[3], `place ${i} sticks out: ${place} of ${page}`);
    }
    // What lies well inside has to come back, where it really is.
    const inside = [w, p].every((o) => c[0] > o[0] + 2 && c[1] > o[1] + 2 && c[0] + c[2] < o[0] + o[2] - 2 && c[1] + c[3] < o[1] + o[3] - 2);
    if (!inside) return;
    seen++;
    assert.ok(place, `place ${i} lies in the page and is missing`);
    [c[0] - w[0], c[1] - w[1], c[2], c[3]].forEach((n, k) => assert.ok(Math.abs(place[k] - n) <= 1.01, `place ${i} is off: ${place}`));
  });
  assert.ok(seen > 100, `only ${seen} places lay well inside`);
});

test("FS-04B: in a real window the approved page is found, and no field there is read", { skip: SKIP }, () => {
  FINDS.forEach((f, i) => {
    assert.equal(said.found[i].at, f.is === null ? null : `part${f.is}`, f.what);
    assert.ok(said.found[i].read.every((n) => n < TIMES), `${f.what}: a field was read (${said.found[i].read})`);
  });
});

test("FS-04B: no window and a window without the page give nothing", { skip: SKIP }, () => {
  assert.deepEqual(said.find, [true, true]);
});

test("FS-04B: neverWindow keeps every IDE out of what is not its document", () => {
  const home = { port: null, names: new Set() };
  assert.ok(neverWindow({ program: "code", title: "TheDelegator" }, [], home));
  assert.ok(neverWindow({ program: "ChatGPT", title: "anything" }, [], home));
  assert.ok(neverWindow({ program: "powershell", title: "Administrator" }, [], home));
  assert.ok(neverWindow({ program: "1Password", title: "Vault" }, [], home));
  assert.equal(neverWindow({ program: "msedge", title: "a page" }, [], home), null);
});
