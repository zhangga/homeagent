using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("HomeAgent")]
[assembly: AssemblyDescription("HomeAgent Windows Tray Supervisor")]
[assembly: AssemblyProduct("HomeAgent")]
[assembly: AssemblyVersion("0.1.0.0")]

namespace HomeAgent.Tray
{
    internal enum ServiceVisualState
    {
        Stopped,
        Starting,
        Healthy,
        Degraded,
        Unhealthy
    }

    internal sealed class TrayOptions
    {
        public string RepoRoot;
        public string BunPath;
        public bool AutoStartService = true;
        public bool OpenBrowserOnReady = false;
        public bool SelfCheck = false;
    }

    internal sealed class RuntimeConfig
    {
        public string RepoRoot;
        public string DataDir;
        public string LogDir;
        public string StdoutLogPath;
        public string StderrLogPath;
        public string WebHost;
        public string BrowserHost;
        public int WebPort;
        public string BaseUrl;
        public string HealthPageUrl;
        public string HealthzUrl;
        public string ReadyzUrl;
    }

    internal sealed class HealthProbeResult
    {
        public bool Live;
        public int LivePid;
        public bool Ready;
        public string Status;
        public string Detail;
    }

    internal static class NativeMethods
    {
        [DllImport("user32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool DestroyIcon(IntPtr hIcon);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool SetProcessDPIAware();

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        internal static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool SetInformationJobObject(
            IntPtr hJob,
            int infoType,
            IntPtr lpJobObjectInfo,
            uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool CloseHandle(IntPtr hObject);

        internal const int JobObjectExtendedLimitInformation = 9;
        internal const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;

        [StructLayout(LayoutKind.Sequential)]
        internal struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        internal struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        internal struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }
    }

    internal sealed class ProcessJob : IDisposable
    {
        private IntPtr _handle;

        public ProcessJob()
        {
            IntPtr handle = NativeMethods.CreateJobObject(IntPtr.Zero, null);
            if (handle == IntPtr.Zero) return;

            NativeMethods.JOBOBJECT_EXTENDED_LIMIT_INFORMATION info =
                new NativeMethods.JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags = NativeMethods.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

            int length = Marshal.SizeOf(typeof(NativeMethods.JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
            IntPtr buffer = Marshal.AllocHGlobal(length);
            try
            {
                Marshal.StructureToPtr(info, buffer, false);
                if (!NativeMethods.SetInformationJobObject(
                    handle,
                    NativeMethods.JobObjectExtendedLimitInformation,
                    buffer,
                    (uint)length))
                {
                    NativeMethods.CloseHandle(handle);
                    return;
                }
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
            }
            _handle = handle;
        }

        public void AddProcess(Process process)
        {
            if (_handle == IntPtr.Zero || process == null) return;
            try
            {
                NativeMethods.AssignProcessToJobObject(_handle, process.Handle);
            }
            catch
            {
                // Ignore if already assigned or restricted by parent job policy.
            }
        }

        public void Dispose()
        {
            if (_handle != IntPtr.Zero)
            {
                NativeMethods.CloseHandle(_handle);
                _handle = IntPtr.Zero;
            }
        }
    }

    internal static class ConfigResolver
    {
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();

        public static string ResolveRepoRoot(string explicitRepo)
        {
            List<string> candidates = new List<string>();
            if (!string.IsNullOrWhiteSpace(explicitRepo))
            {
                candidates.Add(explicitRepo);
            }
            string envRepo = Environment.GetEnvironmentVariable("HOMEAGENT_REPO_ROOT");
            if (!string.IsNullOrWhiteSpace(envRepo))
            {
                candidates.Add(envRepo);
            }
            string exeDir = AppDomain.CurrentDomain.BaseDirectory;
            if (!string.IsNullOrWhiteSpace(exeDir))
            {
                string trimmed = exeDir.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                candidates.Add(trimmed);
                DirectoryInfo parent = Directory.GetParent(trimmed);
                if (parent != null)
                {
                    candidates.Add(parent.FullName);
                    if (parent.Parent != null) candidates.Add(parent.Parent.FullName);
                }
            }
            candidates.Add(Environment.CurrentDirectory);

            foreach (string candidate in candidates)
            {
                try
                {
                    string full = Path.GetFullPath(candidate);
                    string entry = Path.Combine(full, "packages", "app", "src", "main.ts");
                    if (File.Exists(entry)) return full;
                }
                catch
                {
                    // Skip invalid candidate paths.
                }
            }
            return null;
        }

        public static string ResolveBunPath(string explicitBun)
        {
            if (!string.IsNullOrWhiteSpace(explicitBun) && File.Exists(explicitBun))
            {
                return Path.GetFullPath(explicitBun);
            }

            string envBun = Environment.GetEnvironmentVariable("HOMEAGENT_BUN_BIN");
            if (!string.IsNullOrWhiteSpace(envBun) && File.Exists(envBun))
            {
                return Path.GetFullPath(envBun);
            }

            string userProfile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            List<string> directCandidates = new List<string>();
            if (!string.IsNullOrEmpty(userProfile))
            {
                directCandidates.Add(Path.Combine(userProfile, ".bun", "bin", "bun.exe"));
            }
            if (!string.IsNullOrEmpty(localAppData))
            {
                directCandidates.Add(Path.Combine(localAppData, "bun", "bun.exe"));
            }

            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? string.Empty;
            foreach (string segment in pathEnv.Split(Path.PathSeparator))
            {
                string trimmed = segment.Trim().Trim('"');
                if (string.IsNullOrEmpty(trimmed)) continue;
                try
                {
                    string candidate = Path.Combine(trimmed, "bun.exe");
                    if (File.Exists(candidate)) return Path.GetFullPath(candidate);
                }
                catch
                {
                    // Ignore malformed PATH entries.
                }
            }

            foreach (string candidate in directCandidates)
            {
                if (File.Exists(candidate)) return Path.GetFullPath(candidate);
            }
            return null;
        }

        public static RuntimeConfig ResolveRuntimeConfig(string repoRoot)
        {
            // Tray spawns Bun with HOMEAGENT_SERVICE_MANAGED=1, where runtime-paths.ts
            // prefers persisted .homeagent/runtime.json over HOMEAGENT_DATA_DIR.
            string dataDir = null;
            string runtimeJsonPath = Path.Combine(repoRoot, ".homeagent", "runtime.json");
            Dictionary<string, object> runtimeJson = TryReadJsonObject(runtimeJsonPath);
            if (runtimeJson != null)
            {
                string configured = TryGetString(runtimeJson, "dataDir");
                if (!string.IsNullOrWhiteSpace(configured))
                {
                    dataDir = configured;
                }
            }
            if (string.IsNullOrWhiteSpace(dataDir))
            {
                dataDir = ReadEnv("HOMEAGENT_DATA_DIR", "HOMEBRAIN_DATA_DIR");
            }
            if (string.IsNullOrWhiteSpace(dataDir))
            {
                dataDir = Path.Combine(repoRoot, "data");
            }
            dataDir = Path.GetFullPath(Path.IsPathRooted(dataDir) ? dataDir : Path.Combine(repoRoot, dataDir));

            string logDir = ReadEnv("HOMEAGENT_LOG_DIR", "HOMEBRAIN_LOG_DIR");
            if (string.IsNullOrWhiteSpace(logDir))
            {
                logDir = Path.Combine(dataDir, "logs");
            }
            logDir = Path.GetFullPath(Path.IsPathRooted(logDir) ? logDir : Path.Combine(repoRoot, logDir));

            string webHost = ReadEnv("HOMEAGENT_WEB_HOST", "HOMEBRAIN_WEB_HOST");
            if (string.IsNullOrWhiteSpace(webHost)) webHost = "127.0.0.1";

            int webPort = 3000;
            string envPort = ReadEnv("HOMEAGENT_WEB_PORT", "HOMEBRAIN_WEB_PORT");
            int parsedEnvPort;
            if (!string.IsNullOrWhiteSpace(envPort) && int.TryParse(envPort, out parsedEnvPort) && parsedEnvPort >= 1 && parsedEnvPort <= 65535)
            {
                webPort = parsedEnvPort;
            }

            string settingsPath = Path.Combine(dataDir, "config", "settings.json");
            Dictionary<string, object> settings = TryReadJsonObject(settingsPath);
            if (settings != null)
            {
                int persistedPort;
                if (TryGetInt(settings, "webPort", out persistedPort) && persistedPort >= 1 && persistedPort <= 65535)
                {
                    webPort = persistedPort;
                }
            }

            string browserHost = webHost;
            if (browserHost == "0.0.0.0" || browserHost == "::" || browserHost == "[::]")
            {
                browserHost = "127.0.0.1";
            }

            string hostPart = browserHost.Contains(":") && !browserHost.StartsWith("[")
                ? "[" + browserHost + "]"
                : browserHost;
            string baseUrl = "http://" + hostPart + ":" + webPort;

            RuntimeConfig cfg = new RuntimeConfig();
            cfg.RepoRoot = repoRoot;
            cfg.DataDir = dataDir;
            cfg.LogDir = logDir;
            cfg.StdoutLogPath = Path.Combine(logDir, "service.stdout.log");
            cfg.StderrLogPath = Path.Combine(logDir, "service.stderr.log");
            cfg.WebHost = webHost;
            cfg.BrowserHost = browserHost;
            cfg.WebPort = webPort;
            cfg.BaseUrl = baseUrl;
            cfg.HealthPageUrl = baseUrl + "/health";
            cfg.HealthzUrl = baseUrl + "/healthz";
            cfg.ReadyzUrl = baseUrl + "/readyz";
            return cfg;
        }

        public static string BuildEffectivePath(string currentPath, string bunPath)
        {
            List<string> parts = new List<string>();
            HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            Action<string> addDir = delegate(string dir)
            {
                if (string.IsNullOrWhiteSpace(dir)) return;
                string trimmed = dir.Trim().Trim('"');
                if (string.IsNullOrEmpty(trimmed)) return;
                if (seen.Add(trimmed)) parts.Add(trimmed);
            };

            if (!string.IsNullOrEmpty(bunPath))
            {
                addDir(Path.GetDirectoryName(bunPath));
            }
            if (!string.IsNullOrEmpty(currentPath))
            {
                foreach (string entry in currentPath.Split(Path.PathSeparator))
                {
                    addDir(entry);
                }
            }

            string userProfile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            string appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string[] extraDirs = new string[]
            {
                string.IsNullOrEmpty(userProfile) ? null : Path.Combine(userProfile, ".bun", "bin"),
                string.IsNullOrEmpty(userProfile) ? null : Path.Combine(userProfile, ".local", "bin"),
                string.IsNullOrEmpty(appData) ? null : Path.Combine(appData, "npm"),
                string.IsNullOrEmpty(localAppData) ? null : Path.Combine(localAppData, "Programs", "Git", "cmd")
            };
            foreach (string extra in extraDirs)
            {
                if (!string.IsNullOrEmpty(extra) && Directory.Exists(extra))
                {
                    addDir(extra);
                }
            }
            return string.Join(Path.PathSeparator.ToString(), parts.ToArray());
        }

        private static string ReadEnv(string primary, string legacy)
        {
            string value = Environment.GetEnvironmentVariable(primary);
            if (!string.IsNullOrWhiteSpace(value)) return value.Trim();
            string legacyValue = Environment.GetEnvironmentVariable(legacy);
            return string.IsNullOrWhiteSpace(legacyValue) ? null : legacyValue.Trim();
        }

        public static Dictionary<string, object> TryReadJsonObject(string path)
        {
            try
            {
                if (!File.Exists(path)) return null;
                string raw = File.ReadAllText(path, Encoding.UTF8);
                return Json.DeserializeObject(raw) as Dictionary<string, object>;
            }
            catch
            {
                return null;
            }
        }

        public static Dictionary<string, object> TryParseJsonObject(string raw)
        {
            try
            {
                if (string.IsNullOrWhiteSpace(raw)) return null;
                return Json.DeserializeObject(raw) as Dictionary<string, object>;
            }
            catch
            {
                return null;
            }
        }

        public static string TryGetString(Dictionary<string, object> obj, string key)
        {
            object value;
            if (obj != null && obj.TryGetValue(key, out value) && value != null)
            {
                return value.ToString();
            }
            return null;
        }

        public static bool TryGetBool(Dictionary<string, object> obj, string key, out bool result)
        {
            result = false;
            object value;
            if (obj != null && obj.TryGetValue(key, out value) && value is bool)
            {
                result = (bool)value;
                return true;
            }
            return false;
        }

        public static bool TryGetInt(Dictionary<string, object> obj, string key, out int result)
        {
            result = 0;
            object value;
            if (obj == null || !obj.TryGetValue(key, out value) || value == null) return false;
            if (value is int)
            {
                result = (int)value;
                return true;
            }
            if (value is long)
            {
                result = (int)(long)value;
                return true;
            }
            if (value is double)
            {
                result = (int)(double)value;
                return true;
            }
            return int.TryParse(value.ToString(), out result);
        }
    }

    internal static class TrayIconRenderer
    {
        public static Dictionary<ServiceVisualState, Icon> BuildStateIcons()
        {
            Dictionary<ServiceVisualState, Icon> icons = new Dictionary<ServiceVisualState, Icon>();
            Icon baseIcon = LoadBaseIcon();
            try
            {
                icons[ServiceVisualState.Healthy] = CreateBadgedIcon(baseIcon, Color.FromArgb(34, 197, 94));
                icons[ServiceVisualState.Starting] = CreateBadgedIcon(baseIcon, Color.FromArgb(245, 158, 11));
                icons[ServiceVisualState.Degraded] = CreateBadgedIcon(baseIcon, Color.FromArgb(245, 158, 11));
                icons[ServiceVisualState.Unhealthy] = CreateBadgedIcon(baseIcon, Color.FromArgb(239, 68, 68));
                icons[ServiceVisualState.Stopped] = CreateBadgedIcon(baseIcon, Color.FromArgb(156, 163, 175));
            }
            finally
            {
                if (baseIcon != null) baseIcon.Dispose();
            }
            return icons;
        }

        public static Icon LoadBaseIcon()
        {
            try
            {
                string exePath = Application.ExecutablePath;
                if (!string.IsNullOrEmpty(exePath) && File.Exists(exePath))
                {
                    Icon extracted = Icon.ExtractAssociatedIcon(exePath);
                    if (extracted != null) return extracted;
                }
            }
            catch
            {
                // Fallback to programmatically drawn brand mark below.
            }
            return CreateFallbackBrandIcon();
        }

        private static Icon CreateBadgedIcon(Icon baseIcon, Color dotColor)
        {
            const int size = 32;
            using (Bitmap bmp = new Bitmap(size, size))
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.Clear(Color.Transparent);

                if (baseIcon != null)
                {
                    g.DrawIcon(baseIcon, new Rectangle(0, 0, size, size));
                }

                // Crisp status indicator badge in bottom-right corner
                int dotSize = 11;
                int x = size - dotSize - 1;
                int y = size - dotSize - 1;
                using (SolidBrush ringBrush = new SolidBrush(Color.FromArgb(240, 24, 24, 27)))
                {
                    g.FillEllipse(ringBrush, x - 2, y - 2, dotSize + 4, dotSize + 4);
                }
                using (SolidBrush dotBrush = new SolidBrush(dotColor))
                {
                    g.FillEllipse(dotBrush, x, y, dotSize, dotSize);
                }

                IntPtr hIcon = bmp.GetHicon();
                try
                {
                    using (Icon temp = Icon.FromHandle(hIcon))
                    {
                        return (Icon)temp.Clone();
                    }
                }
                finally
                {
                    NativeMethods.DestroyIcon(hIcon);
                }
            }
        }

        private static Icon CreateFallbackBrandIcon()
        {
            const int size = 32;
            using (Bitmap bmp = new Bitmap(size, size))
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                using (SolidBrush bg = new SolidBrush(Color.FromArgb(196, 95, 67)))
                {
                    g.FillEllipse(bg, 1, 1, size - 2, size - 2);
                }
                using (Pen roof = new Pen(Color.FromArgb(255, 243, 229), 3.0f))
                {
                    roof.StartCap = LineCap.Round;
                    roof.EndCap = LineCap.Round;
                    roof.LineJoin = LineJoin.Round;
                    g.DrawLines(roof, new PointF[]
                    {
                        new PointF(7, 16),
                        new PointF(16, 8),
                        new PointF(25, 16)
                    });
                }
                using (SolidBrush spark = new SolidBrush(Color.FromArgb(244, 201, 101)))
                {
                    g.FillPolygon(spark, new PointF[]
                    {
                        new PointF(16, 13),
                        new PointF(18.5f, 18),
                        new PointF(23, 20),
                        new PointF(18.5f, 22),
                        new PointF(16, 26),
                        new PointF(13.5f, 22),
                        new PointF(9, 20),
                        new PointF(13.5f, 18)
                    });
                }
                IntPtr hIcon = bmp.GetHicon();
                try
                {
                    using (Icon temp = Icon.FromHandle(hIcon))
                    {
                        return (Icon)temp.Clone();
                    }
                }
                finally
                {
                    NativeMethods.DestroyIcon(hIcon);
                }
            }
        }
    }

    internal static class AutoStartRegistry
    {
        private const string RunKeyPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string ValueName = "HomeAgentTray";

        public static bool IsEnabled(string exePath, string repoRoot)
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(RunKeyPath, false))
                {
                    if (key == null) return false;
                    string current = key.GetValue(ValueName) as string;
                    if (string.IsNullOrWhiteSpace(current)) return false;
                    return string.Equals(current.Trim(), BuildCommand(exePath, repoRoot), StringComparison.OrdinalIgnoreCase);
                }
            }
            catch
            {
                return false;
            }
        }

        public static void SetEnabled(bool enabled, string exePath, string repoRoot)
        {
            using (RegistryKey key = Registry.CurrentUser.OpenSubKey(RunKeyPath, true))
            {
                if (key == null) throw new InvalidOperationException("无法打开当前用户自启动注册表项");
                if (enabled)
                {
                    key.SetValue(ValueName, BuildCommand(exePath, repoRoot), RegistryValueKind.String);
                }
                else if (key.GetValue(ValueName) != null)
                {
                    key.DeleteValue(ValueName, false);
                }
            }
        }

        public static string BuildCommand(string exePath, string repoRoot)
        {
            return "\"" + Path.GetFullPath(exePath) + "\" --repo \"" + Path.GetFullPath(repoRoot) + "\"";
        }
    }

    internal sealed class LogViewerForm : Form
    {
        private readonly Func<RuntimeConfig> _getConfig;
        private readonly TextBox _textBox;
        private readonly RadioButton _stdoutRadio;
        private readonly RadioButton _stderrRadio;
        private readonly CheckBox _autoScrollCheck;
        private readonly Label _pathLabel;
        private readonly System.Windows.Forms.Timer _refreshTimer;
        private string _lastContent;

        public LogViewerForm(Func<RuntimeConfig> getConfig, Icon windowIcon)
        {
            _getConfig = getConfig;
            Text = "HomeAgent 实时日志";
            Width = 920;
            Height = 600;
            MinimumSize = new Size(640, 380);
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(24, 24, 27);
            ForeColor = Color.FromArgb(228, 228, 231);
            if (windowIcon != null) Icon = windowIcon;

            FlowLayoutPanel toolbar = new FlowLayoutPanel();
            toolbar.Dock = DockStyle.Top;
            toolbar.Height = 42;
            toolbar.Padding = new Padding(10, 8, 10, 4);
            toolbar.BackColor = Color.FromArgb(32, 32, 36);
            toolbar.WrapContents = false;

            _stdoutRadio = new RadioButton();
            _stdoutRadio.Text = "标准输出 (stdout)";
            _stdoutRadio.AutoSize = true;
            _stdoutRadio.Checked = true;
            _stdoutRadio.ForeColor = Color.FromArgb(244, 244, 245);
            _stdoutRadio.Margin = new Padding(0, 4, 12, 0);
            _stdoutRadio.CheckedChanged += delegate { _lastContent = null; RefreshLogs(); };

            _stderrRadio = new RadioButton();
            _stderrRadio.Text = "错误输出 (stderr)";
            _stderrRadio.AutoSize = true;
            _stderrRadio.ForeColor = Color.FromArgb(244, 244, 245);
            _stderrRadio.Margin = new Padding(0, 4, 16, 0);
            _stderrRadio.CheckedChanged += delegate { _lastContent = null; RefreshLogs(); };

            _autoScrollCheck = new CheckBox();
            _autoScrollCheck.Text = "自动滚到底部";
            _autoScrollCheck.AutoSize = true;
            _autoScrollCheck.Checked = true;
            _autoScrollCheck.ForeColor = Color.FromArgb(212, 212, 216);
            _autoScrollCheck.Margin = new Padding(0, 4, 14, 0);

            Button refreshBtn = CreateToolbarButton("立即刷新");
            refreshBtn.Click += delegate { _lastContent = null; RefreshLogs(); };

            Button copyBtn = CreateToolbarButton("复制内容");
            copyBtn.Click += delegate
            {
                if (!string.IsNullOrEmpty(_textBox.Text))
                {
                    Clipboard.SetText(_textBox.Text);
                }
            };

            Button folderBtn = CreateToolbarButton("打开日志目录");
            folderBtn.Click += delegate
            {
                RuntimeConfig cfg = _getConfig();
                if (cfg != null)
                {
                    Directory.CreateDirectory(cfg.LogDir);
                    Process.Start("explorer.exe", cfg.LogDir);
                }
            };

            toolbar.Controls.Add(_stdoutRadio);
            toolbar.Controls.Add(_stderrRadio);
            toolbar.Controls.Add(_autoScrollCheck);
            toolbar.Controls.Add(refreshBtn);
            toolbar.Controls.Add(copyBtn);
            toolbar.Controls.Add(folderBtn);

            _pathLabel = new Label();
            _pathLabel.Dock = DockStyle.Bottom;
            _pathLabel.Height = 26;
            _pathLabel.Padding = new Padding(10, 5, 10, 4);
            _pathLabel.BackColor = Color.FromArgb(32, 32, 36);
            _pathLabel.ForeColor = Color.FromArgb(161, 161, 170);
            _pathLabel.AutoEllipsis = true;

            _textBox = new TextBox();
            _textBox.Dock = DockStyle.Fill;
            _textBox.Multiline = true;
            _textBox.ReadOnly = true;
            _textBox.WordWrap = false;
            _textBox.ScrollBars = ScrollBars.Both;
            _textBox.BorderStyle = BorderStyle.None;
            _textBox.BackColor = Color.FromArgb(20, 20, 23);
            _textBox.ForeColor = Color.FromArgb(228, 228, 231);
            _textBox.Font = new Font("Consolas", 9.5f);

            Controls.Add(_textBox);
            Controls.Add(toolbar);
            Controls.Add(_pathLabel);

            _refreshTimer = new System.Windows.Forms.Timer();
            _refreshTimer.Interval = 1500;
            _refreshTimer.Tick += delegate { if (Visible) RefreshLogs(); };

            Shown += delegate { RefreshLogs(); _refreshTimer.Start(); };
            FormClosing += delegate(object sender, FormClosingEventArgs e)
            {
                if (e.CloseReason == CloseReason.UserClosing)
                {
                    e.Cancel = true;
                    _refreshTimer.Stop();
                    Hide();
                }
            };
        }

        private static Button CreateToolbarButton(string text)
        {
            Button btn = new Button();
            btn.Text = text;
            btn.AutoSize = true;
            btn.FlatStyle = FlatStyle.Flat;
            btn.FlatAppearance.BorderColor = Color.FromArgb(63, 63, 70);
            btn.BackColor = Color.FromArgb(45, 45, 52);
            btn.ForeColor = Color.FromArgb(244, 244, 245);
            btn.Margin = new Padding(0, 0, 8, 0);
            btn.Padding = new Padding(6, 1, 6, 1);
            return btn;
        }

        public void ShowAndFocus()
        {
            if (!Visible)
            {
                Show();
            }
            if (WindowState == FormWindowState.Minimized)
            {
                WindowState = FormWindowState.Normal;
            }
            BringToFront();
            Activate();
            _lastContent = null;
            RefreshLogs();
            _refreshTimer.Start();
        }

        private void RefreshLogs()
        {
            RuntimeConfig cfg = _getConfig();
            if (cfg == null) return;
            string path = _stderrRadio.Checked ? cfg.StderrLogPath : cfg.StdoutLogPath;
            _pathLabel.Text = "日志文件：" + path;

            string content = ReadTailText(path, 256 * 1024);
            if (string.Equals(content, _lastContent, StringComparison.Ordinal)) return;
            _lastContent = content;
            _textBox.Text = content;
            if (_autoScrollCheck.Checked)
            {
                _textBox.SelectionStart = _textBox.TextLength;
                _textBox.ScrollToCaret();
            }
        }

        private static string ReadTailText(string path, int maxBytes)
        {
            try
            {
                if (!File.Exists(path)) return "(尚无日志内容)";
                using (FileStream fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                {
                    if (fs.Length == 0) return "(日志为空)";
                    long start = Math.Max(0, fs.Length - maxBytes);
                    fs.Seek(start, SeekOrigin.Begin);
                    byte[] buffer = new byte[(int)(fs.Length - start)];
                    int read = fs.Read(buffer, 0, buffer.Length);
                    string text = Encoding.UTF8.GetString(buffer, 0, read);
                    if (start > 0)
                    {
                        int firstNl = text.IndexOf('\n');
                        if (firstNl >= 0 && firstNl + 1 < text.Length)
                        {
                            text = text.Substring(firstNl + 1);
                        }
                    }
                    return text.Replace("\r\n", "\n").Replace("\n", Environment.NewLine);
                }
            }
            catch (Exception ex)
            {
                return "(读取日志失败: " + ex.Message + ")";
            }
        }
    }

    internal sealed class HomeAgentTrayContext : ApplicationContext
    {
        private readonly TrayOptions _options;
        private readonly string _repoRoot;
        private readonly string _bunPath;
        private readonly SynchronizationContext _uiContext;
        private readonly ProcessJob _job;
        private readonly Dictionary<ServiceVisualState, Icon> _stateIcons;
        private readonly NotifyIcon _notifyIcon;
        private readonly ContextMenuStrip _menu;

        private readonly ToolStripMenuItem _statusHeaderItem;
        private readonly ToolStripMenuItem _detailHeaderItem;
        private readonly ToolStripMenuItem _openWebItem;
        private readonly ToolStripMenuItem _openHealthItem;
        private readonly ToolStripMenuItem _startItem;
        private readonly ToolStripMenuItem _restartItem;
        private readonly ToolStripMenuItem _stopItem;
        private readonly ToolStripMenuItem _viewLogsItem;
        private readonly ToolStripMenuItem _openLogsDirItem;
        private readonly ToolStripMenuItem _openDataDirItem;
        private readonly ToolStripMenuItem _autoStartItem;
        private readonly ToolStripMenuItem _exitItem;

        private readonly System.Windows.Forms.Timer _pollTimer;
        private readonly object _procLock = new object();
        private readonly object _logLock = new object();

        private RuntimeConfig _runtimeConfig;
        private Process _childProcess;
        private int _managedPid;
        private bool _externalRunning;
        private int _externalPid;
        private bool _desiredRunning;
        private bool _stoppingOrRestarting;
        private bool _exiting;
        private bool _pollInFlight;
        private bool _openedBrowserOnce;
        private DateTime _startedAtUtc = DateTime.MinValue;
        private int _rapidCrashCount;
        private DateTime _lastCrashUtc = DateTime.MinValue;
        private ServiceVisualState _visualState = ServiceVisualState.Stopped;
        private string _statusTitle = "已停止";
        private string _statusDetail = "点击「启动服务」开始运行";
        private LogViewerForm _logViewer;

        private readonly EventHandler _sessionEndingHandler;

        public HomeAgentTrayContext(TrayOptions options, string repoRoot, string bunPath)
        {
            _options = options;
            _repoRoot = repoRoot;
            _bunPath = bunPath;
            _uiContext = SynchronizationContext.Current ?? new WindowsFormsSynchronizationContext();
            _runtimeConfig = ConfigResolver.ResolveRuntimeConfig(_repoRoot);
            _job = new ProcessJob();
            _stateIcons = TrayIconRenderer.BuildStateIcons();
            _sessionEndingHandler = delegate
            {
                _exiting = true;
                _desiredRunning = false;
                StopChildSync();
            };
            SystemEvents.SessionEnding += OnSessionEnding;

            _menu = new ContextMenuStrip();
            _statusHeaderItem = new ToolStripMenuItem("状态：正在初始化...");
            _statusHeaderItem.Enabled = false;

            _detailHeaderItem = new ToolStripMenuItem("端口：" + _runtimeConfig.WebPort);
            _detailHeaderItem.Enabled = false;

            _openWebItem = new ToolStripMenuItem("打开管理后台", null, delegate { OpenUrl(_runtimeConfig.BaseUrl); });
            _openWebItem.Font = new Font(_openWebItem.Font, FontStyle.Bold);

            _openHealthItem = new ToolStripMenuItem("打开运行状态页", null, delegate { OpenUrl(_runtimeConfig.HealthPageUrl); });

            _startItem = new ToolStripMenuItem("启动服务", null, delegate { OnStartClicked(); });
            _restartItem = new ToolStripMenuItem("重启服务", null, delegate { OnRestartClicked(); });
            _stopItem = new ToolStripMenuItem("停止服务", null, delegate { OnStopClicked(); });

            _viewLogsItem = new ToolStripMenuItem("查看实时日志", null, delegate { ShowLogViewer(); });
            _openLogsDirItem = new ToolStripMenuItem("打开日志目录", null, delegate { OpenDirectory(_runtimeConfig.LogDir); });
            _openDataDirItem = new ToolStripMenuItem("打开数据目录", null, delegate { OpenDirectory(_runtimeConfig.DataDir); });

            _autoStartItem = new ToolStripMenuItem("开机自动启动", null, delegate { OnToggleAutoStart(); });
            _autoStartItem.CheckOnClick = false;
            _autoStartItem.Checked = AutoStartRegistry.IsEnabled(Application.ExecutablePath, _repoRoot);

            _exitItem = new ToolStripMenuItem("退出 HomeAgent", null, delegate { OnExitClicked(); });

            _menu.Items.Add(_statusHeaderItem);
            _menu.Items.Add(_detailHeaderItem);
            _menu.Items.Add(new ToolStripSeparator());
            _menu.Items.Add(_openWebItem);
            _menu.Items.Add(_openHealthItem);
            _menu.Items.Add(new ToolStripSeparator());
            _menu.Items.Add(_startItem);
            _menu.Items.Add(_restartItem);
            _menu.Items.Add(_stopItem);
            _menu.Items.Add(new ToolStripSeparator());
            _menu.Items.Add(_viewLogsItem);
            _menu.Items.Add(_openLogsDirItem);
            _menu.Items.Add(_openDataDirItem);
            _menu.Items.Add(new ToolStripSeparator());
            _menu.Items.Add(_autoStartItem);
            _menu.Items.Add(new ToolStripSeparator());
            _menu.Items.Add(_exitItem);

            _notifyIcon = new NotifyIcon();
            _notifyIcon.Icon = _stateIcons[ServiceVisualState.Starting];
            _notifyIcon.ContextMenuStrip = _menu;
            _notifyIcon.Visible = true;
            _notifyIcon.DoubleClick += delegate { OpenUrl(_runtimeConfig.BaseUrl); };
            _notifyIcon.MouseUp += delegate(object sender, MouseEventArgs e)
            {
                if (e.Button == MouseButtons.Right)
                {
                    _autoStartItem.Checked = AutoStartRegistry.IsEnabled(Application.ExecutablePath, _repoRoot);
                }
            };

            _pollTimer = new System.Windows.Forms.Timer();
            _pollTimer.Interval = 3000;
            _pollTimer.Tick += delegate { TriggerHealthPoll(); };
            _pollTimer.Start();

            UpdateUiState();

            if (_options.AutoStartService)
            {
                StartManagedServiceAsync(false);
            }
            else
            {
                SetVisualState(ServiceVisualState.Stopped, "已停止", "手动模式，点击「启动服务」启动");
                TriggerHealthPoll();
            }
        }

        private void OnStartClicked()
        {
            if (_exiting || _stoppingOrRestarting) return;
            _rapidCrashCount = 0;
            StartManagedServiceAsync(false);
        }

        private void OnRestartClicked()
        {
            if (_exiting || _stoppingOrRestarting) return;
            if (_externalRunning && !HasManagedChild())
            {
                ShowBalloon("检测到外部运行的 HomeAgent", "当前实例并非由托盘启动，请先停止原终端进程后再由托盘托管。", ToolTipIcon.Info);
                return;
            }
            _rapidCrashCount = 0;
            RestartManagedServiceAsync();
        }

        private void OnStopClicked()
        {
            if (_exiting || _stoppingOrRestarting) return;
            if (_externalRunning && !HasManagedChild())
            {
                ShowBalloon("检测到外部运行的 HomeAgent", "当前实例并非由托盘启动，无法从托盘直接停止。", ToolTipIcon.Info);
                return;
            }
            StopManagedServiceAsync(false);
        }

        private void OnExitClicked()
        {
            if (_exiting) return;
            _exiting = true;
            _desiredRunning = false;
            _pollTimer.Stop();
            SetVisualState(ServiceVisualState.Stopped, "正在退出...", "正在安全停止 HomeAgent 服务");

            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    StopChildSync();
                }
                finally
                {
                    PostToUi(delegate
                    {
                        CleanupAndExit();
                    });
                }
            });
        }

        private void OnToggleAutoStart()
        {
            try
            {
                bool target = !_autoStartItem.Checked;
                AutoStartRegistry.SetEnabled(target, Application.ExecutablePath, _repoRoot);
                _autoStartItem.Checked = AutoStartRegistry.IsEnabled(Application.ExecutablePath, _repoRoot);
                ShowBalloon(
                    "开机自动启动",
                    _autoStartItem.Checked ? "已开启：下次登录 Windows 将自动在托盘后台启动 HomeAgent。" : "已关闭开机自动启动。",
                    ToolTipIcon.Info);
            }
            catch (Exception ex)
            {
                MessageBox.Show("设置开机自启动失败：\n" + ex.Message, "HomeAgent", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        private void ShowLogViewer()
        {
            if (_logViewer == null || _logViewer.IsDisposed)
            {
                _logViewer = new LogViewerForm(delegate { return _runtimeConfig; }, TrayIconRenderer.LoadBaseIcon());
            }
            _logViewer.ShowAndFocus();
        }

        private void StartManagedServiceAsync(bool isAutoRestart)
        {
            _desiredRunning = true;
            _runtimeConfig = ConfigResolver.ResolveRuntimeConfig(_repoRoot);
            SetVisualState(
                ServiceVisualState.Starting,
                isAutoRestart ? "正在重启..." : "正在启动...",
                "端口 " + _runtimeConfig.WebPort);

            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    if (HasManagedChild()) return;

                    HealthProbeResult existing = ProbeHealthSync(_runtimeConfig);
                    if (existing.Live)
                    {
                        PostToUi(delegate
                        {
                            _externalRunning = true;
                            _externalPid = existing.LivePid;
                            ApplyProbeResult(existing);
                        });
                        return;
                    }

                    Directory.CreateDirectory(_runtimeConfig.LogDir);

                    ProcessStartInfo psi = new ProcessStartInfo();
                    psi.FileName = _bunPath;
                    psi.Arguments = "run packages/app/src/main.ts";
                    psi.WorkingDirectory = _repoRoot;
                    psi.UseShellExecute = false;
                    psi.CreateNoWindow = true;
                    psi.RedirectStandardInput = true;
                    psi.RedirectStandardOutput = true;
                    psi.RedirectStandardError = true;
                    psi.StandardOutputEncoding = Encoding.UTF8;
                    psi.StandardErrorEncoding = Encoding.UTF8;

                    psi.EnvironmentVariables["HOMEAGENT_SERVICE_MANAGED"] = "1";
                    psi.EnvironmentVariables["HOMEAGENT_SERVICE_MANAGER"] = "windows-tray";
                    psi.EnvironmentVariables["HOMEAGENT_STDIN_CONTROL"] = "1";
                    psi.EnvironmentVariables["HOMEAGENT_LOG_DIR"] = _runtimeConfig.LogDir;
                    psi.EnvironmentVariables["PATH"] = ConfigResolver.BuildEffectivePath(
                        psi.EnvironmentVariables["PATH"],
                        _bunPath);

                    Process proc = new Process();
                    proc.StartInfo = psi;
                    proc.EnableRaisingEvents = true;

                    string stdoutPath = _runtimeConfig.StdoutLogPath;
                    string stderrPath = _runtimeConfig.StderrLogPath;

                    proc.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e)
                    {
                        if (e.Data != null) AppendLogLine(stdoutPath, e.Data);
                    };
                    proc.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e)
                    {
                        if (e.Data != null) AppendLogLine(stderrPath, e.Data);
                    };
                    proc.Exited += delegate
                    {
                        OnManagedProcessExited(proc);
                    };

                    lock (_procLock)
                    {
                        if (_exiting || !_desiredRunning)
                        {
                            proc.Dispose();
                            return;
                        }
                        if (!proc.Start())
                        {
                            throw new InvalidOperationException("无法启动 bun 进程");
                        }
                        _job.AddProcess(proc);
                        proc.BeginOutputReadLine();
                        proc.BeginErrorReadLine();
                        _childProcess = proc;
                        _managedPid = proc.Id;
                        _externalRunning = false;
                        _externalPid = 0;
                        _startedAtUtc = DateTime.UtcNow;
                    }

                    AppendLogLine(
                        stdoutPath,
                        "[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] [homeagent-tray] started HomeAgent (PID " + _managedPid + ")");

                    PostToUi(delegate
                    {
                        SetVisualState(ServiceVisualState.Starting, "正在启动...", "PID " + _managedPid + " · 端口 " + _runtimeConfig.WebPort);
                        TriggerHealthPoll();
                    });
                }
                catch (Exception ex)
                {
                    AppendLogLine(
                        _runtimeConfig.StderrLogPath,
                        "[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] [homeagent-tray] failed to start: " + ex.Message);
                    PostToUi(delegate
                    {
                        _desiredRunning = false;
                        SetVisualState(ServiceVisualState.Unhealthy, "启动失败", ex.Message);
                        ShowBalloon("HomeAgent 启动失败", ex.Message, ToolTipIcon.Error);
                    });
                }
            });
        }

        private void RestartManagedServiceAsync()
        {
            _stoppingOrRestarting = true;
            _desiredRunning = true;
            SetVisualState(ServiceVisualState.Starting, "正在重启...", "正在安全停止当前实例");

            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    StopChildSync();
                }
                finally
                {
                    PostToUi(delegate
                    {
                        _stoppingOrRestarting = false;
                        if (!_exiting && _desiredRunning)
                        {
                            StartManagedServiceAsync(true);
                        }
                    });
                }
            });
        }

        private void StopManagedServiceAsync(bool silent)
        {
            _stoppingOrRestarting = true;
            _desiredRunning = false;
            SetVisualState(ServiceVisualState.Stopped, "正在停止...", "正在保存状态并关闭监听");

            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    StopChildSync();
                }
                finally
                {
                    PostToUi(delegate
                    {
                        _stoppingOrRestarting = false;
                        SetVisualState(ServiceVisualState.Stopped, "已停止", "服务已手动停止");
                        if (!silent)
                        {
                            ShowBalloon("HomeAgent 已停止", "后台服务已安全停止，随时可在托盘菜单重新启动。", ToolTipIcon.Info);
                        }
                    });
                }
            });
        }

        private void StopChildSync()
        {
            Process proc;
            int pid;
            lock (_procLock)
            {
                proc = _childProcess;
                pid = _managedPid;
                _childProcess = null;
                _managedPid = 0;
            }
            if (proc == null) return;

            try
            {
                if (!proc.HasExited)
                {
                    try
                    {
                        proc.StandardInput.WriteLine("shutdown");
                        proc.StandardInput.Flush();
                        proc.StandardInput.Close();
                    }
                    catch
                    {
                        // Stdin may already be closed.
                    }

                    if (!proc.WaitForExit(8000))
                    {
                        KillProcessTree(pid);
                        proc.WaitForExit(3000);
                    }
                }
            }
            catch
            {
                if (pid > 0) KillProcessTree(pid);
            }
            finally
            {
                try { proc.Dispose(); } catch { }
            }
        }

        private static void KillProcessTree(int pid)
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = "taskkill.exe";
                psi.Arguments = "/PID " + pid + " /T /F";
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                using (Process killer = Process.Start(psi))
                {
                    if (killer != null) killer.WaitForExit(4000);
                }
            }
            catch
            {
                try
                {
                    Process fallback = Process.GetProcessById(pid);
                    fallback.Kill();
                }
                catch
                {
                    // Process already exited.
                }
            }
        }

        private void OnManagedProcessExited(Process exitedProc)
        {
            int exitCode = -1;
            try { exitCode = exitedProc.ExitCode; } catch { }

            bool wasCurrent = false;
            lock (_procLock)
            {
                if (ReferenceEquals(_childProcess, exitedProc))
                {
                    _childProcess = null;
                    _managedPid = 0;
                    wasCurrent = true;
                }
            }
            try { exitedProc.Dispose(); } catch { }
            if (!wasCurrent) return;

            TimeSpan uptime = DateTime.UtcNow - _startedAtUtc;
            PostToUi(delegate
            {
                if (_exiting || _stoppingOrRestarting || !_desiredRunning)
                {
                    if (!_exiting && !_stoppingOrRestarting)
                    {
                        SetVisualState(ServiceVisualState.Stopped, "已停止", "服务已退出");
                    }
                    return;
                }

                // Exit code 0 while desiredRunning=true means an in-app safe restart (e.g. Web UI restart / migration).
                if (exitCode == 0)
                {
                    _rapidCrashCount = 0;
                    ScheduleDelayedRestart(500, "正在重启...", "收到安全重启请求，正在重新启动");
                    return;
                }

                // Unexpected crash: apply backoff and cap rapid crash loops.
                if (uptime.TotalSeconds > 30 || (DateTime.UtcNow - _lastCrashUtc).TotalSeconds > 90)
                {
                    _rapidCrashCount = 1;
                }
                else
                {
                    _rapidCrashCount += 1;
                }
                _lastCrashUtc = DateTime.UtcNow;

                if (_rapidCrashCount >= 5)
                {
                    _desiredRunning = false;
                    SetVisualState(ServiceVisualState.Unhealthy, "服务连续异常退出", "已暂停自动拉起，请查看日志排查（退出码 " + exitCode + "）");
                    ShowBalloon(
                        "HomeAgent 连续启动失败",
                        "服务短时间内异常退出多次（退出码 " + exitCode + "），请右键打开「查看实时日志」排查。",
                        ToolTipIcon.Error);
                    return;
                }

                int delayMs = _rapidCrashCount == 1 ? 2000 : (_rapidCrashCount == 2 ? 5000 : 10000);
                ScheduleDelayedRestart(
                    delayMs,
                    "异常退出，准备重试",
                    "退出码 " + exitCode + "，" + (delayMs / 1000) + " 秒后自动拉起（第 " + _rapidCrashCount + " 次）");
            });
        }

        private void ScheduleDelayedRestart(int delayMs, string title, string detail)
        {
            SetVisualState(ServiceVisualState.Starting, title, detail);
            System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
            timer.Interval = Math.Max(200, delayMs);
            timer.Tick += delegate
            {
                timer.Stop();
                timer.Dispose();
                if (!_exiting && _desiredRunning && !_stoppingOrRestarting && !HasManagedChild())
                {
                    StartManagedServiceAsync(true);
                }
            };
            timer.Start();
        }

        private void TriggerHealthPoll()
        {
            if (_exiting || _pollInFlight) return;
            _pollInFlight = true;
            RuntimeConfig snapshotConfig = _runtimeConfig;
            bool hasChild = HasManagedChild();
            bool desired = _desiredRunning;

            ThreadPool.QueueUserWorkItem(delegate
            {
                HealthProbeResult probe = null;
                try
                {
                    probe = ProbeHealthSync(snapshotConfig);
                }
                finally
                {
                    PostToUi(delegate
                    {
                        _pollInFlight = false;
                        if (_exiting || _stoppingOrRestarting) return;
                        if (probe != null)
                        {
                            ApplyProbeResult(probe);
                        }
                        else if (!hasChild && !desired)
                        {
                            SetVisualState(ServiceVisualState.Stopped, "已停止", "服务未运行");
                        }
                    });
                }
            });
        }

        private void ApplyProbeResult(HealthProbeResult probe)
        {
            bool hasChild = HasManagedChild();
            if (!probe.Live)
            {
                _externalRunning = false;
                _externalPid = 0;
                if (hasChild)
                {
                    bool withinGrace = (DateTime.UtcNow - _startedAtUtc).TotalSeconds < 20;
                    if (withinGrace)
                    {
                        SetVisualState(ServiceVisualState.Starting, "正在启动...", "PID " + _managedPid + " · 等待服务就绪");
                    }
                    else
                    {
                        SetVisualState(ServiceVisualState.Unhealthy, "服务无响应", "PID " + _managedPid + " 未响应 /healthz");
                    }
                }
                else if (!_desiredRunning && _visualState != ServiceVisualState.Unhealthy)
                {
                    SetVisualState(ServiceVisualState.Stopped, "已停止", "点击「启动服务」开始运行");
                }
                return;
            }

            if (!hasChild)
            {
                _externalRunning = true;
                _externalPid = probe.LivePid;
            }

            if (_options.OpenBrowserOnReady && !_openedBrowserOnce)
            {
                _openedBrowserOnce = true;
                OpenUrl(_runtimeConfig.BaseUrl);
            }

            string prefix = _externalRunning && !hasChild
                ? "外部运行 PID " + probe.LivePid
                : "PID " + (probe.LivePid > 0 ? probe.LivePid : _managedPid) + " · 端口 " + _runtimeConfig.WebPort;

            if (probe.Ready && string.Equals(probe.Status, "ok", StringComparison.OrdinalIgnoreCase))
            {
                SetVisualState(ServiceVisualState.Healthy, "运行正常", prefix);
            }
            else if (string.Equals(probe.Status, "degraded", StringComparison.OrdinalIgnoreCase))
            {
                string detail = string.IsNullOrEmpty(probe.Detail) ? prefix : probe.Detail;
                SetVisualState(ServiceVisualState.Degraded, "运行中（降级）", detail);
            }
            else
            {
                bool withinGrace = hasChild && (DateTime.UtcNow - _startedAtUtc).TotalSeconds < 15;
                string detail = string.IsNullOrEmpty(probe.Detail) ? prefix : probe.Detail;
                if (withinGrace)
                {
                    SetVisualState(ServiceVisualState.Starting, "正在初始化组件...", detail);
                }
                else
                {
                    SetVisualState(ServiceVisualState.Unhealthy, "服务未就绪", detail);
                }
            }
        }

        private static HealthProbeResult ProbeHealthSync(RuntimeConfig cfg)
        {
            HealthProbeResult result = new HealthProbeResult();
            int healthCode;
            string healthBody = HttpGet(cfg.HealthzUrl, 1500, out healthCode);
            if (healthCode != 200 || string.IsNullOrEmpty(healthBody))
            {
                result.Live = false;
                return result;
            }

            Dictionary<string, object> healthJson = ConfigResolver.TryParseJsonObject(healthBody);
            if (healthJson == null || !string.Equals(ConfigResolver.TryGetString(healthJson, "status"), "ok", StringComparison.OrdinalIgnoreCase))
            {
                result.Live = false;
                return result;
            }

            result.Live = true;
            int pid;
            if (ConfigResolver.TryGetInt(healthJson, "pid", out pid))
            {
                result.LivePid = pid;
            }

            int readyCode;
            string readyBody = HttpGet(cfg.ReadyzUrl, 2500, out readyCode);
            if (!string.IsNullOrEmpty(readyBody))
            {
                Dictionary<string, object> readyJson = ConfigResolver.TryParseJsonObject(readyBody);
                if (readyJson != null)
                {
                    bool isReady;
                    if (ConfigResolver.TryGetBool(readyJson, "ready", out isReady))
                    {
                        result.Ready = isReady;
                    }
                    result.Status = ConfigResolver.TryGetString(readyJson, "status") ?? (readyCode == 200 ? "ok" : "down");
                    result.Detail = ExtractTopIssueSummary(readyJson);
                    return result;
                }
            }

            result.Ready = readyCode == 200;
            result.Status = readyCode == 200 ? "ok" : "down";
            return result;
        }

        private static string ExtractTopIssueSummary(Dictionary<string, object> readyJson)
        {
            object componentsObj;
            if (!readyJson.TryGetValue("components", out componentsObj)) return null;
            Dictionary<string, object> components = componentsObj as Dictionary<string, object>;
            if (components == null) return null;

            string firstDegraded = null;
            foreach (KeyValuePair<string, object> kv in components)
            {
                Dictionary<string, object> comp = kv.Value as Dictionary<string, object>;
                if (comp == null) continue;
                string status = ConfigResolver.TryGetString(comp, "status");
                string summary = ConfigResolver.TryGetString(comp, "summary");
                if (string.IsNullOrEmpty(summary)) continue;
                if (string.Equals(status, "down", StringComparison.OrdinalIgnoreCase))
                {
                    return summary;
                }
                if (firstDegraded == null && string.Equals(status, "degraded", StringComparison.OrdinalIgnoreCase))
                {
                    firstDegraded = summary;
                }
            }
            return firstDegraded;
        }

        private static string HttpGet(string url, int timeoutMs, out int statusCode)
        {
            statusCode = 0;
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
                req.Method = "GET";
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                req.Proxy = null;
                req.KeepAlive = false;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    statusCode = (int)resp.StatusCode;
                    using (Stream stream = resp.GetResponseStream())
                    using (StreamReader reader = new StreamReader(stream, Encoding.UTF8))
                    {
                        return reader.ReadToEnd();
                    }
                }
            }
            catch (WebException wex)
            {
                HttpWebResponse errResp = wex.Response as HttpWebResponse;
                if (errResp != null)
                {
                    try
                    {
                        statusCode = (int)errResp.StatusCode;
                        using (Stream stream = errResp.GetResponseStream())
                        using (StreamReader reader = new StreamReader(stream, Encoding.UTF8))
                        {
                            return reader.ReadToEnd();
                        }
                    }
                    finally
                    {
                        errResp.Dispose();
                    }
                }
                return null;
            }
            catch
            {
                return null;
            }
        }

        private void SetVisualState(ServiceVisualState state, string title, string detail)
        {
            _visualState = state;
            _statusTitle = title ?? string.Empty;
            _statusDetail = detail ?? string.Empty;
            UpdateUiState();
        }

        private void UpdateUiState()
        {
            Icon icon;
            if (_stateIcons.TryGetValue(_visualState, out icon))
            {
                _notifyIcon.Icon = icon;
            }

            string tooltip = "HomeAgent · " + _statusTitle;
            if (!string.IsNullOrEmpty(_statusDetail) && _visualState != ServiceVisualState.Healthy)
            {
                tooltip = tooltip + "\n" + _statusDetail;
            }
            else if (_visualState == ServiceVisualState.Healthy)
            {
                tooltip = "HomeAgent · 运行正常 (:" + _runtimeConfig.WebPort + ")";
            }
            _notifyIcon.Text = TruncateTooltip(tooltip);

            _statusHeaderItem.Text = "状态：" + _statusTitle;
            _detailHeaderItem.Text = TruncateMenuText(string.IsNullOrEmpty(_statusDetail) ? ("端口：" + _runtimeConfig.WebPort) : _statusDetail);
            _openWebItem.Text = "打开管理后台 (" + _runtimeConfig.BaseUrl + ")";

            bool hasChild = HasManagedChild();
            bool busy = _stoppingOrRestarting || _exiting;
            _startItem.Enabled = !busy && !hasChild && !_externalRunning;
            _restartItem.Enabled = !busy && hasChild;
            _stopItem.Enabled = !busy && hasChild;
            _exitItem.Enabled = !_exiting;
        }

        private bool HasManagedChild()
        {
            lock (_procLock)
            {
                try
                {
                    return _childProcess != null && !_childProcess.HasExited;
                }
                catch
                {
                    return false;
                }
            }
        }

        private const long MaxServiceLogBytes = 10L * 1024L * 1024L;
        private const int PreserveServiceLogBytes = 1024 * 1024;

        private static void RotateLogIfOversized(string path)
        {
            FileInfo info = new FileInfo(path);
            if (!info.Exists || info.Length <= MaxServiceLogBytes) return;

            byte[] tail;
            using (FileStream reader = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            {
                int length = (int)Math.Min(reader.Length, PreserveServiceLogBytes);
                tail = new byte[length];
                reader.Seek(reader.Length - length, SeekOrigin.Begin);
                int offset = 0;
                while (offset < length)
                {
                    int read = reader.Read(tail, offset, length - offset);
                    if (read <= 0) break;
                    offset += read;
                }
                if (offset < length)
                {
                    Array.Resize(ref tail, offset);
                }
            }

            string b3 = path + ".3";
            string b2 = path + ".2";
            string b1 = path + ".1";
            if (File.Exists(b3)) File.Delete(b3);
            if (File.Exists(b2)) File.Move(b2, b3);
            if (File.Exists(b1)) File.Move(b1, b2);
            File.WriteAllBytes(b1, tail);
            using (FileStream trunc = new FileStream(path, FileMode.Truncate, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete))
            {
            }
        }

        private void AppendLogLine(string path, string line)
        {
            lock (_logLock)
            {
                try
                {
                    string dir = Path.GetDirectoryName(path);
                    if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                    RotateLogIfOversized(path);
                    using (FileStream fs = new FileStream(path, FileMode.Append, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete))
                    using (StreamWriter writer = new StreamWriter(fs, new UTF8Encoding(false)))
                    {
                        writer.WriteLine(line);
                    }
                }
                catch
                {
                    // Avoid crashing the tray supervisor if a log write fails transiently.
                }
            }
        }

        private void ShowBalloon(string title, string text, ToolTipIcon icon)
        {
            try
            {
                _notifyIcon.ShowBalloonTip(3500, title, text, icon);
            }
            catch
            {
                // Ignore balloon errors on restricted shells.
            }
        }

        private static void OpenUrl(string url)
        {
            try
            {
                Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
            }
            catch
            {
                // Ignore browser open failure.
            }
        }

        private static void OpenDirectory(string path)
        {
            try
            {
                Directory.CreateDirectory(path);
                Process.Start("explorer.exe", path);
            }
            catch (Exception ex)
            {
                MessageBox.Show("无法打开目录：\n" + path + "\n\n" + ex.Message, "HomeAgent", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        private static string TruncateTooltip(string text)
        {
            if (string.IsNullOrEmpty(text)) return "HomeAgent";
            // Windows NotifyIcon.Text hard limit is 63 characters in .NET Framework 4.x.
            if (text.Length <= 63) return text;
            return text.Substring(0, 60) + "...";
        }

        private static string TruncateMenuText(string text)
        {
            if (string.IsNullOrEmpty(text)) return string.Empty;
            if (text.Length <= 52) return text;
            return text.Substring(0, 49) + "...";
        }

        private void PostToUi(Action action)
        {
            try
            {
                _uiContext.Post(delegate { action(); }, null);
            }
            catch
            {
                // UI context may already be shutting down.
            }
        }

        private void OnSessionEnding(object sender, SessionEndingEventArgs e)
        {
            _sessionEndingHandler(sender, EventArgs.Empty);
        }

        private void CleanupAndExit()
        {
            try { SystemEvents.SessionEnding -= OnSessionEnding; } catch { }
            try { _pollTimer.Stop(); _pollTimer.Dispose(); } catch { }
            try
            {
                if (_logViewer != null && !_logViewer.IsDisposed)
                {
                    _logViewer.Dispose();
                }
            }
            catch { }
            try
            {
                _notifyIcon.Visible = false;
                _notifyIcon.Dispose();
            }
            catch { }
            foreach (Icon icon in _stateIcons.Values)
            {
                try { icon.Dispose(); } catch { }
            }
            _stateIcons.Clear();
            try { _menu.Dispose(); } catch { }
            try { _job.Dispose(); } catch { }
            ExitThread();
        }
    }

    internal static class Program
    {
        [STAThread]
        private static int Main(string[] args)
        {
            try { NativeMethods.SetProcessDPIAware(); } catch { }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            TrayOptions options = ParseArgs(args);
            string repoRoot = ConfigResolver.ResolveRepoRoot(options.RepoRoot);
            if (string.IsNullOrEmpty(repoRoot))
            {
                if (!options.SelfCheck)
                {
                    MessageBox.Show(
                        "未找到 HomeAgent 项目根目录（缺少 packages\\app\\src\\main.ts）。\n请将程序放在仓库 dist 目录内，或通过 --repo <路径> 指定。",
                        "HomeAgent",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error);
                }
                return 2;
            }

            string bunPath = ConfigResolver.ResolveBunPath(options.BunPath);
            if (string.IsNullOrEmpty(bunPath))
            {
                if (!options.SelfCheck)
                {
                    MessageBox.Show(
                        "未找到 bun.exe。\n请先安装 Bun（https://bun.sh）并确保其在 PATH 中，或通过 --bun <路径> 指定。",
                        "HomeAgent",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error);
                }
                return 3;
            }

            RuntimeConfig runtimeCfg = ConfigResolver.ResolveRuntimeConfig(repoRoot);
            if (options.SelfCheck)
            {
                Dictionary<ServiceVisualState, Icon> icons = TrayIconRenderer.BuildStateIcons();
                foreach (Icon icon in icons.Values) icon.Dispose();
                return File.Exists(Path.Combine(repoRoot, "packages", "app", "src", "main.ts")) && runtimeCfg.WebPort > 0 ? 0 : 4;
            }

            string mutexName = "Local\\HomeAgentTray_" + ShortHash(repoRoot.ToUpperInvariant());
            bool createdNew;
            using (Mutex singleInstance = new Mutex(true, mutexName, out createdNew))
            {
                if (!createdNew)
                {
                    try
                    {
                        Process.Start(new ProcessStartInfo(runtimeCfg.BaseUrl) { UseShellExecute = true });
                    }
                    catch
                    {
                        // Ignore failure opening browser from secondary launch.
                    }
                    return 0;
                }

                HomeAgentTrayContext context = new HomeAgentTrayContext(options, repoRoot, bunPath);
                Application.Run(context);
            }
            return 0;
        }

        private static TrayOptions ParseArgs(string[] args)
        {
            TrayOptions opts = new TrayOptions();
            if (args == null) return opts;
            for (int i = 0; i < args.Length; i++)
            {
                string arg = args[i];
                if (arg == "--repo" && i + 1 < args.Length)
                {
                    opts.RepoRoot = args[++i];
                }
                else if (arg == "--bun" && i + 1 < args.Length)
                {
                    opts.BunPath = args[++i];
                }
                else if (arg == "--no-autostart-service")
                {
                    opts.AutoStartService = false;
                }
                else if (arg == "--open-browser")
                {
                    opts.OpenBrowserOnReady = true;
                }
                else if (arg == "--self-check")
                {
                    opts.SelfCheck = true;
                }
            }
            return opts;
        }

        private static string ShortHash(string value)
        {
            using (SHA256 sha = SHA256.Create())
            {
                byte[] bytes = sha.ComputeHash(Encoding.UTF8.GetBytes(value));
                StringBuilder sb = new StringBuilder(16);
                for (int i = 0; i < 8; i++)
                {
                    sb.Append(bytes[i].ToString("x2"));
                }
                return sb.ToString();
            }
        }
    }
}
