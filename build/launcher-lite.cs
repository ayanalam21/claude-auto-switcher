using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

// Small launcher for the Discord-friendly "lite" build.
// The app script is embedded as a resource; on first run this launcher downloads
// the Node.js runtime once (~30 MB) into %LOCALAPPDATA%\ClaudeSwitcher\runtime
// and then runs the app with it. No console window is shown.
static class LiteLauncher
{
    const string AppName = "Claude Switcher";
    const int DefaultPort = 8787;

    class JobState
    {
        public bool Done;
        public Exception Error;
    }

    [STAThread]
    static int Main(string[] args)
    {
        try
        {
            // TLS 1.2 for the runtime download on .NET Framework.
            ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072;

            string dataDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "ClaudeSwitcher");
            Directory.CreateDirectory(dataDir);

            int port = DefaultPort;
            string portEnv = Environment.GetEnvironmentVariable("SWITCHER_PORT");
            int parsedPort;
            if (!string.IsNullOrEmpty(portEnv) && int.TryParse(portEnv, out parsedPort) && parsedPort > 0) port = parsedPort;

            // 1. Materialise the embedded app script next to the data BEFORE
            //    checking for a running copy: a newer lite exe must replace the
            //    older app.cjs and restart the old process, otherwise updates
            //    silently keep running the previous build forever.
            byte[] appBytes = ReadResource("app.cjs");
            if (appBytes == null)
            {
                Fail("The bundled app script is missing from this launcher. Please re-download the app.");
                return 1;
            }
            string appPath = Path.Combine(dataDir, "app.cjs");
            bool changed = NeedsWrite(appPath, appBytes);
            if (changed) File.WriteAllBytes(appPath, appBytes);

            // Already running with the same app script? Bring its window back and exit.
            int existingPid;
            if (PingExisting(port, out existingPid) && !changed)
            {
                OpenExisting(port);
                return 0;
            }
            if (PingExisting(port, out existingPid) && changed)
            {
                try
                {
                    Process old = Process.GetProcessById(existingPid);
                    if (old != null && !old.HasExited)
                    {
                        old.Kill();
                        old.WaitForExit(4000);
                        Thread.Sleep(400);
                    }
                }
                catch { }
            }

            // 2. Make sure a Node runtime is available (downloaded once).
            string runtimeDir = Path.Combine(dataDir, "runtime");
            string nodePath = Path.Combine(runtimeDir, "node.exe");
            if (!File.Exists(nodePath))
            {
                EnsureRuntime(runtimeDir, nodePath);
                if (!File.Exists(nodePath))
                {
                    Fail("Claude Switcher could not set up its runtime. Check your internet connection and try again.");
                    return 1;
                }
            }

            // 3. Start the app (no console window).
            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = nodePath;
            psi.Arguments = Quote(appPath) + (args.Length > 0 ? " " + JoinArgs(args) : "");
            psi.WorkingDirectory = dataDir;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.WindowStyle = ProcessWindowStyle.Hidden;
            Process.Start(psi);
            return 0;
        }
        catch (Exception ex)
        {
            Fail(AppName + " could not start:\n\n" + ex.Message);
            return 1;
        }
    }

    static bool NeedsWrite(string path, byte[] bytes)
    {
        try
        {
            if (!File.Exists(path)) return true;
            FileInfo fi = new FileInfo(path);
            if (fi.Length != bytes.Length) return true;
            byte[] cur = File.ReadAllBytes(path);
            for (int i = 0; i < cur.Length; i++) if (cur[i] != bytes[i]) return true;
            return false;
        }
        catch
        {
            return true;
        }
    }

    static bool PingExisting(int port, out int pid)
    {
        pid = 0;
        string baseUrl = "http://127.0.0.1:" + port;
        try
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(baseUrl + "/api/ping");
            req.Timeout = 900;
            req.ReadWriteTimeout = 900;
            req.Proxy = null;
            string body;
            using (HttpWebResponse res = (HttpWebResponse)req.GetResponse())
            {
                if ((int)res.StatusCode != 200) return false;
                using (Stream s = res.GetResponseStream())
                using (StreamReader r = new StreamReader(s, Encoding.UTF8))
                {
                    body = r.ReadToEnd();
                }
            }
            if (body == null || body.IndexOf("claude-auto-switcher", StringComparison.Ordinal) < 0) return false;
            Match m = Regex.Match(body, "\"pid\"\\s*:\\s*(\\d+)");
            if (m.Success) int.TryParse(m.Groups[1].Value, out pid);
            return true;
        }
        catch
        {
            return false;
        }
    }

    static void OpenExisting(int port)
    {
        string baseUrl = "http://127.0.0.1:" + port;
        try
        {
            HttpWebRequest open = (HttpWebRequest)WebRequest.Create(baseUrl + "/api/shell/open");
            open.Method = "POST";
            open.Timeout = 4000;
            open.Proxy = null;
            open.ContentLength = 0;
            using (HttpWebResponse r2 = (HttpWebResponse)open.GetResponse()) { }
        }
        catch { }
    }

    static string DownloadString(string url)
    {
        using (WebClient wc = new WebClient())
        {
            wc.Proxy = null;
            wc.Encoding = Encoding.UTF8;
            return wc.DownloadString(url);
        }
    }

    static void EnsureRuntime(string runtimeDir, string nodePath)
    {
        string tmp = Path.Combine(Path.GetTempPath(), "cas-lite-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tmp);

        Form form = new Form();
        form.Text = AppName;
        form.Width = 460;
        form.Height = 150;
        form.FormBorderStyle = FormBorderStyle.FixedDialog;
        form.StartPosition = FormStartPosition.CenterScreen;
        form.MaximizeBox = false;
        form.MinimizeBox = false;
        form.TopMost = true;
        Label label = new Label();
        label.Dock = DockStyle.Fill;
        label.TextAlign = System.Drawing.ContentAlignment.MiddleCenter;
        label.Text = "First run: downloading the app runtime (one time, about 30 MB)...\r\n\r\nStarting...";
        form.Controls.Add(label);

        JobState st = new JobState();
        Thread worker = new Thread(delegate()
        {
            try
            {
                string sums = DownloadString("https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt");
                MatchCollection ms = Regex.Matches(sums, @"([a-fA-F0-9]{64})\s+node-(v[0-9]+\.[0-9]+\.[0-9]+)-win-x64\.zip");
                if (ms.Count == 0) throw new Exception("Could not find the Node runtime download on nodejs.org.");
                string hash = ms[0].Groups[1].Value.ToLowerInvariant();
                string ver = ms[0].Groups[2].Value;
                string fileUrl = "https://nodejs.org/dist/latest-v24.x/node-" + ver + "-win-x64.zip";
                string zipPath = Path.Combine(tmp, "node.zip");

                using (WebClient wc = new WebClient())
                {
                    wc.Proxy = null;
                    wc.DownloadProgressChanged += delegate(object s, DownloadProgressChangedEventArgs e)
                    {
                        int pct = e.ProgressPercentage;
                        try
                        {
                            if (form.IsHandleCreated)
                            {
                                form.BeginInvoke((Action)delegate
                                {
                                    label.Text = "First run: downloading the app runtime (one time, about 30 MB)...\r\n\r\n" + pct + "%";
                                });
                            }
                        }
                        catch { }
                    };
                    wc.DownloadFile(fileUrl, zipPath);
                }

                string got;
                using (SHA256 sha = SHA256.Create())
                using (FileStream fs = File.OpenRead(zipPath))
                {
                    got = BitConverter.ToString(sha.ComputeHash(fs)).Replace("-", "").ToLowerInvariant();
                }
                if (got != hash) throw new Exception("The runtime download failed its integrity check.");

                Directory.CreateDirectory(runtimeDir);
                string nodeTmp = Path.Combine(runtimeDir, "node.new.exe");
                using (ZipArchive zip = ZipFile.OpenRead(zipPath))
                {
                    ZipArchiveEntry entry = null;
                    foreach (ZipArchiveEntry e in zip.Entries)
                    {
                        if (e.FullName.EndsWith("/node.exe", StringComparison.OrdinalIgnoreCase)) { entry = e; break; }
                    }
                    if (entry == null) throw new Exception("node.exe was not found in the downloaded archive.");
                    entry.ExtractToFile(nodeTmp, true);
                }
                try { if (File.Exists(nodePath)) File.Delete(nodePath); } catch { }
                File.Move(nodeTmp, nodePath);
                File.WriteAllText(Path.Combine(runtimeDir, "version.txt"), ver);
            }
            catch (Exception ex)
            {
                st.Error = ex;
            }
            finally
            {
                st.Done = true;
            }
        });
        worker.IsBackground = true;
        worker.Start();

        System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
        timer.Interval = 200;
        timer.Tick += delegate
        {
            if (st.Done)
            {
                timer.Stop();
                form.Close();
            }
        };
        timer.Start();
        Application.Run(form);
        timer.Stop();

        try { Directory.Delete(tmp, true); } catch { }

        if (st.Error != null)
        {
            throw new Exception("Runtime download failed: " + st.Error.Message + "\n\nConnect to the internet once so the app can download its runtime, then start it again.");
        }
    }

    static byte[] ReadResource(string name)
    {
        Assembly asm = Assembly.GetExecutingAssembly();
        string[] names = asm.GetManifestResourceNames();
        string pick = null;
        for (int i = 0; i < names.Length; i++)
        {
            if (names[i] == name || names[i].EndsWith("." + name, StringComparison.OrdinalIgnoreCase) || names[i].EndsWith(name, StringComparison.OrdinalIgnoreCase))
            {
                pick = names[i];
                break;
            }
        }
        if (pick == null) return null;
        using (Stream s = asm.GetManifestResourceStream(pick))
        {
            if (s == null) return null;
            byte[] buf = new byte[s.Length];
            int off = 0;
            while (off < buf.Length)
            {
                int n = s.Read(buf, off, buf.Length - off);
                if (n <= 0) break;
                off += n;
            }
            return buf;
        }
    }

    static string Quote(string s)
    {
        return "\"" + s + "\"";
    }

    static string JoinArgs(string[] args)
    {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < args.Length; i++)
        {
            if (i > 0) sb.Append(' ');
            string a = args[i] ?? "";
            if (a.Length > 0 && a.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0)
            {
                sb.Append(a);
            }
            else
            {
                sb.Append('"');
                sb.Append(a.Replace("\"", "\\\""));
                sb.Append('"');
            }
        }
        return sb.ToString();
    }

    static void Fail(string message)
    {
        try { MessageBox.Show(message, AppName, MessageBoxButtons.OK, MessageBoxIcon.Warning); } catch { }
    }
}
