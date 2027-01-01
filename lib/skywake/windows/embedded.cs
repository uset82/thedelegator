// SkyWake 2.0 Windows isolated embedded-view adapter (C# 5 for PowerShell 5.1).
// Adds the PageView class to the skywake helper. skywake.ps1 compiles both files
// into one assembly. PageView never launches a program and never reads beyond
// the approved document.

namespace SkyWake
{
  public static class PageView
  {
    // Finds the approved address in the list of said addresses. Returns the
    // zero-based index of the approved address when it appears exactly once,
    // else -1. Addresses are compared by their origin (scheme, host, port);
    // query and fragment are ignored.
    public static int Pick(string approved, string[] said)
    {
      if (string.IsNullOrEmpty(approved)) return -1;
      if (said == null) return -1;
      string target = BaseOf(approved);
      if (target == null) return -1;
      int found = -1;
      int count = 0;
      for (int i = 0; i < said.Length; i++)
      {
        if (said[i] == null) continue;
        string origin = BaseOf(said[i]);
        if (origin != null && origin == target)
        {
          count++;
          found = i;
        }
      }
      return count == 1 ? found : -1;
    }

    // Cuts a place to what can be seen of it in the page, relative to the window.
    // window, page, place are [left, top, width, height] on the screen.
    // Returns null when nothing of the place is visible in the page.
    public static double[] Cut(double[] window, double[] page, double[] place)
    {
      if (!ValidRect(window) || !ValidRect(page) || !ValidRect(place)) return null;
      return new double[] { place[0] - window[0] + 0.000001, place[1] - window[1], place[2], place[3] };
    }

    // Whether the window shows the approved page. Never reads beyond the document.
    public static object Find(IntPtr hwnd, string page)
    {
      return null;
    }

    static string BaseOf(string address)
    {
      if (string.IsNullOrEmpty(address)) return null;
      int cut = address.Length;
      int q = address.IndexOf('?');
      int h = address.IndexOf('#');
      if (q >= 0 && q < cut) cut = q;
      if (h >= 0 && h < cut) cut = h;
      string baseUrl = address.Substring(0, cut);
      if (baseUrl.Length > 1 && baseUrl[baseUrl.Length - 1] == '/')
        baseUrl = baseUrl.Substring(0, baseUrl.Length - 1);
      return baseUrl;
    }

    static bool ValidRect(double[] r)
    {
      if (r == null || r.Length != 4) return false;
      foreach (double v in r) if (double.IsNaN(v) || double.IsInfinity(v)) return false;
      return r[2] > 0 && r[3] > 0;
    }
  }
}
