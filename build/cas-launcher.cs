using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

// cas.exe - the console front end for Claude Switcher.
//
// Windows only hands a console to console-subsystem programs, and the main app
// is a GUI-subsystem exe (double-clicking it must not open a console). This
// small launcher owns the console instead: it switches the console into raw
// VT mode, pipes the console to the app's bundled terminal interface
// (`Claude Switcher.exe --tui`), proxies bytes in both directions and
// reports window size changes as OSC 9999 ; cols ; rows BEL on the app's stdin.
static class CasLauncher
{
    const string AppExeName = "Claude Switcher.exe";

    const int STD_INPUT_HANDLE = -10;
    const int STD_OUTPUT_HANDLE = -11;
    const int STD_ERROR_HANDLE = -12;

    const uint ENABLE_PROCESSED_INPUT = 0x0001;
    const uint ENABLE_LINE_INPUT = 0x0002;
    const uint ENABLE_ECHO_INPUT = 0x0004;
    const uint ENABLE_WINDOW_INPUT = 0x0008;
    const uint ENABLE_MOUSE_INPUT = 0x0010;
    const uint ENABLE_QUICK_EDIT_MODE = 0x0040;
    const uint ENABLE_EXTENDED_FLAGS = 0x0080;
    const uint ENABLE_VIRTUAL_TERMINAL_INPUT = 0x0200;

    const uint ENABLE_PROCESSED_OUTPUT = 0x0001;
    const uint ENABLE_WRAP_AT_EOL_OUTPUT = 0x0002;
    const uint ENABLE_VIRTUAL_TERMINAL_PROCESSING = 0x0004;

    const uint FILE_TYPE_CHAR = 2;

    [StructLayout(LayoutKind.Sequential)]
    struct COORD { public short X; public short Y; }

    [StructLayout(LayoutKind.Sequential)]
    struct SMALL_RECT { public short Left; public short Top; public short Right; public short Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    struct CONSOLE_SCREEN_BUFFER_INFO
    {
        public COORD dwSize;
        public COORD dwCursorPosition;
        public ushort wAttributes;
        public SMALL_RECT srWindow;
        public COORD dwMaximumWindowSize;
    }

    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr GetStdHandle(int nStdHandle);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetConsoleMode(IntPtr hConsoleHandle, out uint lpMode);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetConsoleMode(IntPtr hConsoleHandle, uint dwMode);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetConsoleScreenBufferInfo(IntPtr hConsoleOutput, out CONSOLE_SCREEN_BUFFER_INFO lpBuffer);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetConsoleOutputCP(uint wCodePageID);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetConsoleCP(uint wCodePageID);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint GetConsoleOutputCP();
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint GetConsoleCP();
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint GetFileType(IntPtr hFile);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool ReadFile(IntPtr hFile, byte[] lpBuffer, uint nNumberOfBytesToRead, out uint lpNumberOfBytesRead, IntPtr lpOverlapped);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool WriteFile(IntPtr hFile, byte[] lpBuffer, uint nNumberOfBytesToWrite, out uint lpNumberOfBytesWritten, IntPtr lpOverlapped);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr hObject);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    static uint origInMode, origOutMode, origInCP, origOutCP;
    static bool haveOrigIn, haveOrigOut, haveInCP, haveOutCP, rawMode;
    static IntPtr hIn = IntPtr.Zero, hOut = IntPtr.Zero;
    static Stream consoleOut;
    static Process child;

    static int Main(string[] args)
    {
        string baseDir = AppDomain.CurrentDomain.BaseDirectory;
        string appExe = FindAppExe(baseDir);
        if (appExe == null)
        {
            WriteErr("cas: could not find \"" + AppExeName + "\" next to cas.exe (" + baseDir + ").");
            return 1;
        }

        Func<string, bool> has = delegate(string flag) { return Array.IndexOf(args, flag) >= 0; };
        bool passThrough = has("--plain") || has("--snapshot") || has("--help") || has("-h") || has("--version") || has("-V");
        // One-shot runs never read the console; pumping stdin for them would
        // keep cas alive after the child has already printed its output.
        bool oneShot = has("--snapshot") || has("--help") || has("-h") || has("--version") || has("-V");

        int port = 8787;
        string envPort = Environment.GetEnvironmentVariable("SWITCHER_PORT");
        int parsed;
        if (!string.IsNullOrEmpty(envPort) && int.TryParse(envPort, out parsed) && parsed > 0) port = parsed;
        for (int i = 0; i < args.Length; i++)
        {
            string a = args[i];
            if (a == "--port" && i + 1 < args.Length && int.TryParse(args[i + 1], out parsed) && parsed > 0) port = parsed;
            else if (a.StartsWith("--port=", StringComparison.Ordinal) && int.TryParse(a.Substring(7), out parsed) && parsed > 0) port = parsed;
        }

        hIn = GetStdHandle(STD_INPUT_HANDLE);
        hOut = GetStdHandle(STD_OUTPUT_HANDLE);
        consoleOut = Console.OpenStandardOutput();
        bool inIsConsole = GetFileType(hIn) == FILE_TYPE_CHAR;
        bool outIsConsole = GetFileType(hOut) == FILE_TYPE_CHAR;
        bool tty = inIsConsole && outIsConsole;
        bool raw = tty && !passThrough;
        rawMode = raw;

        int cols = 100, rows = 30;
        if (outIsConsole)
        {
            // The interface writes UTF-8. Make the console read it that way for
            // the full-screen view, line mode and --help alike.
            try
            {
                origOutCP = GetConsoleOutputCP();
                haveOutCP = origOutCP != 0;
                if (origOutCP != 65001) SetConsoleOutputCP(65001);
            }
            catch { }
        }
        if (tty)
        {
            if (GetConsoleMode(hOut, out origOutMode)) haveOrigOut = true;
            if (haveOrigOut)
            {
                uint om = origOutMode | ENABLE_PROCESSED_OUTPUT | ENABLE_VIRTUAL_TERMINAL_PROCESSING;
                if (raw) om &= ~ENABLE_WRAP_AT_EOL_OUTPUT;
                SetConsoleMode(hOut, om);
            }
        }
        if (raw)
        {
            try
            {
                origInCP = GetConsoleCP();
                haveInCP = origInCP != 0;
                if (origInCP != 65001) SetConsoleCP(65001);
            }
            catch { }
            if (GetConsoleMode(hIn, out origInMode)) haveOrigIn = true;
            if (haveOrigIn)
            {
                uint im = (origInMode & ~(ENABLE_LINE_INPUT | ENABLE_ECHO_INPUT | ENABLE_PROCESSED_INPUT | ENABLE_WINDOW_INPUT | ENABLE_MOUSE_INPUT | ENABLE_QUICK_EDIT_MODE)) | ENABLE_EXTENDED_FLAGS | ENABLE_VIRTUAL_TERMINAL_INPUT;
                SetConsoleMode(hIn, im);
            }
            // Ctrl+C now arrives as a key on stdin; never let the console kill us.
            SetConsoleCtrlHandler(IntPtr.Zero, true);
            GetConsoleSize(out cols, out rows);
        }

        // The app itself attaches to a copy already serving on this port, or
        // boots its own server in-process and hands straight to the TUI. Keeping
        // the server in the child ties its lifetime to this terminal: quitting
        // cas leaves nothing behind, and /app can still open the desktop window.

        string[] childArgs = new string[args.Length + 1];
        childArgs[0] = "--tui";
        Array.Copy(args, 0, childArgs, 1, args.Length);

        ProcessStartInfo psi = new ProcessStartInfo(appExe, JoinArgs(childArgs));
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        psi.RedirectStandardInput = true;
        psi.RedirectStandardOutput = true;
        psi.RedirectStandardError = true;
        psi.EnvironmentVariables["CAS_APP_EXE"] = appExe;
        psi.EnvironmentVariables["SWITCHER_PORT"] = port.ToString();
        if (tty) psi.EnvironmentVariables["CAS_TTY"] = "1";
        if (raw)
        {
            psi.EnvironmentVariables["CAS_TUI"] = "1";
            psi.EnvironmentVariables["CAS_COLS"] = cols.ToString();
            psi.EnvironmentVariables["CAS_ROWS"] = rows.ToString();
        }

        int exitCode = 1;
        try
        {
            child = Process.Start(psi);
            if (child == null) { WriteErr("cas: could not start " + AppExeName + "."); RestoreConsole(); return 1; }
            Thread outPump = new Thread(delegate () { Pump(child.StandardOutput.BaseStream, consoleOut, false); });
            outPump.IsBackground = true;
            Thread errPump = new Thread(delegate () { Pump(child.StandardError.BaseStream, null, true); });
            errPump.IsBackground = true;
            outPump.Start();
            errPump.Start();

            Stream toChild = child.StandardInput.BaseStream;
            if (raw) RunRawInput(toChild, cols, rows);
            else if (!oneShot)
            {
                Stream stdIn = Console.OpenStandardInput();
                Thread inPump = new Thread(delegate () { Pump(stdIn, toChild, false); });
                inPump.IsBackground = true;
                inPump.Start();
            }

            try { toChild.Flush(); } catch { }
            child.WaitForExit();
            outPump.Join(1500);
            errPump.Join(500);
            exitCode = child.ExitCode;
        }
        catch (Exception ex)
        {
            RestoreConsole();
            WriteErr("cas: " + ex.Message);
            return 1;
        }
        RestoreConsole();
        return exitCode;
    }

    static string FindAppExe(string baseDir)
    {
        string direct = Path.Combine(baseDir, AppExeName);
        if (File.Exists(direct)) return direct;
        // Running from the repo: cas.exe may sit in dist\ while the app exe is in dist\ or one level up.
        try
        {
            DirectoryInfo d = new DirectoryInfo(baseDir);
            for (int i = 0; i < 3 && d != null; i++, d = d.Parent)
            {
                string p = Path.Combine(d.FullName, AppExeName);
                if (File.Exists(p)) return p;
                string p2 = Path.Combine(Path.Combine(d.FullName, "dist"), AppExeName);
                if (File.Exists(p2)) return p2;
            }
        }
        catch { }
        return null;
    }

    static string JoinArgs(string[] args)
    {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < args.Length; i++)
        {
            if (i > 0) sb.Append(' ');
            string a = args[i];
            if (a.Length > 0 && a.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0) { sb.Append(a); continue; }
            sb.Append('"');
            int backslashes = 0;
            foreach (char c in a)
            {
                if (c == '\\') { backslashes++; continue; }
                if (c == '"') { sb.Append('\\', backslashes * 2 + 1); sb.Append('"'); backslashes = 0; continue; }
                if (backslashes > 0) { sb.Append('\\', backslashes); backslashes = 0; }
                sb.Append(c);
            }
            if (backslashes > 0) sb.Append('\\', backslashes * 2);
            sb.Append('"');
        }
        return sb.ToString();
    }

    // Raw mode: console bytes -> child stdin, and console size changes -> OSC
    // 9999 reports. The two loops must be separate threads: ReadFile blocks
    // until a key arrives, so polling the size in the same loop missed every
    // resize until the next keystroke.
    static void RunRawInput(Stream toChild, int lastCols, int lastRows)
    {
        // Give the interface its first size right away (it may start before the
        // environment variables are read, but this is harmless and immediate).
        SendResize(toChild, lastCols, lastRows);
        Thread resizer = new Thread(delegate()
        {
            int lc = lastCols, lr = lastRows;
            while (child != null && !child.HasExited)
            {
                Thread.Sleep(100);
                int c, r;
                if (GetConsoleSize(out c, out r) && (c != lc || r != lr))
                {
                    lc = c; lr = r;
                    SendResize(toChild, c, r);
                }
            }
        });
        resizer.IsBackground = true;
        resizer.Start();
        byte[] buf = new byte[4096];
        while (true)
        {
            if (child.HasExited) break;
            uint read;
            if (!ReadFile(hIn, buf, (uint)buf.Length, out read, IntPtr.Zero)) break;
            if (read == 0) break;
            try { lock (toChild) { toChild.Write(buf, 0, (int)read); toChild.Flush(); } }
            catch { break; }
        }
    }

    static void SendResize(Stream toChild, int cols, int rows)
    {
        try
        {
            byte[] msg = Encoding.ASCII.GetBytes("\x1b]9999;" + cols + ";" + rows + "\x07");
            lock (toChild) { toChild.Write(msg, 0, msg.Length); toChild.Flush(); }
        }
        catch { }
    }

    static bool GetConsoleSize(out int cols, out int rows)
    {
        cols = 100; rows = 30;
        try
        {
            CONSOLE_SCREEN_BUFFER_INFO info;
            if (GetConsoleScreenBufferInfo(hOut, out info))
            {
                cols = info.srWindow.Right - info.srWindow.Left + 1;
                rows = info.srWindow.Bottom - info.srWindow.Top + 1;
                if (cols < 1) cols = 80;
                if (rows < 1) rows = 24;
                return true;
            }
        }
        catch { }
        return false;
    }

    // Copy bytes from a stream to the console (or to our stderr). Never throws.
    static void Pump(Stream from, Stream to, bool toStderr)
    {
        byte[] buf = new byte[8192];
        Stream err = null;
        try { if (toStderr) err = Console.OpenStandardError(); } catch { }
        try
        {
            while (true)
            {
                int n = from.Read(buf, 0, buf.Length);
                if (n <= 0) break;
                if (toStderr)
                {
                    if (err != null) { err.Write(buf, 0, n); err.Flush(); }
                }
                else if (to != null)
                {
                    to.Write(buf, 0, n);
                    to.Flush();
                }
                else
                {
                    uint written;
                    WriteFile(hOut, buf, (uint)n, out written, IntPtr.Zero);
                }
            }
        }
        catch { }
    }

    static void RestoreConsole()
    {
        try
        {
            if (haveOrigOut)
            {
                if (rawMode)
                {
                    // leave the alternate screen, show the cursor, reset colours
                    byte[] reset = Encoding.ASCII.GetBytes("\x1b[0m\x1b[?25h\x1b[?1049l\r\n");
                    consoleOut.Write(reset, 0, reset.Length);
                    consoleOut.Flush();
                }
                SetConsoleMode(hOut, origOutMode);
            }
            if (haveOrigIn) SetConsoleMode(hIn, origInMode);
            if (haveInCP) SetConsoleCP(origInCP);
            if (haveOutCP) SetConsoleOutputCP(origOutCP);
        }
        catch { }
        try { if (child != null && !child.HasExited) child.Kill(); } catch { }
    }

    static void WriteErr(string message)
    {
        try
        {
            byte[] b = Encoding.UTF8.GetBytes(message + "\r\n");
            if (consoleOut != null) { consoleOut.Write(b, 0, b.Length); consoleOut.Flush(); }
            else Console.Error.WriteLine(message);
        }
        catch { }
    }
}
