// KeyPilot 虚拟光标 — Copyright (C) 2026 刘立齐. All rights reserved.
// 完整条款见同目录 LICENSE。

using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

// kp-ghost.exe —— KeyPilot 虚拟光标（Skydive 双光标第一层的本地实现）
// stdin 逐行读 JSON：{"cmd":"show","x":123,"y":456,"scale":2.25}
// 画一个点击穿透的置顶蓝色箭头，不动用户的真实光标。
static class GhostProgram
{
    [DllImport("user32.dll")]
    static extern int GetWindowLong(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll")]
    static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
    [DllImport("user32.dll")]
    static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int X, int Y, int cx, int cy, uint flags);
    [DllImport("user32.dll")]
    static extern bool RedrawWindow(IntPtr hWnd, IntPtr rc, IntPtr rgn, uint flags);

    const int SIZE = 28;
    static Form form;
    static double scale = 2.25;
    static int curX = -4000, curY = -4000;
    static bool visible = false;
    static int mode = 2;   // 0=不透明+无穿透, 1=不透明+穿透, 2=颜色键透明+穿透(目标)
    static Color keyColor = Color.Magenta;

    [STAThread]
    static void Main(string[] args)
    {
        foreach (string a in args)
        {
            if (a.StartsWith("--mode="))
            {
                int m;
                if (int.TryParse(a.Substring(7), out m)) mode = m;
            }
        }

        form = new Form();
        form.FormBorderStyle = FormBorderStyle.None;
        form.ShowInTaskbar = false;
        form.TopMost = true;
        form.StartPosition = FormStartPosition.Manual;
        form.ClientSize = new Size(SIZE, SIZE);
        form.BackColor = (mode == 0 || mode == 1) ? Color.Red : keyColor;
        if (mode == 2) form.TransparencyKey = keyColor;
        form.Left = -4000;
        form.Top = -4000;
        form.Paint += OnPaint;
        form.Shown += delegate
        {
            if (mode != 0)
            {
                IntPtr h = form.Handle;
                int ex = GetWindowLong(h, -20);
                // WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW
                ex |= 0x20 | 0x8000000 | 0x80;
                SetWindowLong(h, -20, ex);
            }
            Console.Out.WriteLine("GHOST_READY");
            Console.Out.Flush();
        };

        Thread reader = new Thread(ReadLoop);
        reader.IsBackground = true;
        reader.Start();

        Application.Run(form);
    }

    static void ReadLoop()
    {
        try
        {
            string line;
            while ((line = Console.In.ReadLine()) != null)
            {
                line = line.Trim();
                if (line.Length == 0) continue;
                try { Handle(line); } catch { }
            }
        }
        catch { }
        try { form.BeginInvoke(new Action(Application.Exit)); } catch { }
    }

    static void Handle(string line)
    {
        string cmd = GetStr(line, "cmd");
        double? ox = GetNum(line, "x");
        double? oy = GetNum(line, "y");
        double? osc = GetNum(line, "scale");

        if (osc.HasValue) scale = osc.Value;
        if (ox.HasValue && oy.HasValue)
        {
            curX = (int)(ox.Value * scale) - 2;
            curY = (int)(oy.Value * scale) - 2;
        }
        if (cmd == "quit")
        {
            try { form.BeginInvoke(new Action(Application.Exit)); } catch { }
            return;
        }
        if (cmd == "show") visible = true;
        else if (cmd == "hide") visible = false;

        try
        {
            form.BeginInvoke(new Action(delegate
            {
                if (visible)
                {
                    // HWND_TOPMOST=-1, SWP_NOACTIVATE(0x10)|SWP_SHOWWINDOW(0x40)
                    SetWindowPos(form.Handle, new IntPtr(-1), curX, curY, SIZE, SIZE, 0x10 | 0x40);
                    // WS_EX_TRANSPARENT 会让窗口忽略失效区域，必须强制重绘
                    RedrawWindow(form.Handle, IntPtr.Zero, IntPtr.Zero, 0x1 | 0x100 | 0x80);
                    form.Refresh();
                }
                else
                {
                    // SWP_NOSIZE(0x01)|SWP_NOMOVE(0x02)|SWP_NOACTIVATE(0x10)|SWP_HIDEWINDOW(0x80)
                    SetWindowPos(form.Handle, new IntPtr(-1), 0, 0, 0, 0, 0x01 | 0x02 | 0x10 | 0x80);
                }
            }));
        }
        catch { }
    }

    static void OnPaint(object sender, PaintEventArgs e)
    {
        Graphics g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        Point[] pts = new Point[]
        {
            new Point(1,1), new Point(1,20), new Point(6,15), new Point(10,24),
            new Point(14,22), new Point(10,13), new Point(18,13)
        };
        using (SolidBrush b = new SolidBrush(Color.DodgerBlue)) g.FillPolygon(b, pts);
        using (Pen p = new Pen(Color.White, 1.6f)) g.DrawPolygon(p, pts);
    }

    static double? GetNum(string s, string key)
    {
        string pat = "\"" + key + "\":";
        int i = s.IndexOf(pat, StringComparison.Ordinal);
        if (i < 0) return null;
        i += pat.Length;
        while (i < s.Length && (s[i] == ' ' || s[i] == '\t')) i++;
        int start = i;
        if (i < s.Length && (s[i] == '-' || s[i] == '+')) i++;
        while (i < s.Length && (char.IsDigit(s[i]) || s[i] == '.' || s[i] == 'e' || s[i] == 'E' || s[i] == '-' || s[i] == '+')) i++;
        if (i <= start) return null;
        double v;
        if (double.TryParse(s.Substring(start, i - start), NumberStyles.Float, CultureInfo.InvariantCulture, out v)) return v;
        return null;
    }

    static string GetStr(string s, string key)
    {
        string pat = "\"" + key + "\":\"";
        int i = s.IndexOf(pat, StringComparison.Ordinal);
        if (i < 0) return null;
        i += pat.Length;
        int j = s.IndexOf('"', i);
        if (j < 0) return null;
        return s.Substring(i, j - i);
    }
}
