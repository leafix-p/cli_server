// cli server 桌面端启动器（.NET Framework 4.x，C# 5 语法）。
//
// 为什么需要它：在部分 Windows 远程桌面 / 虚拟显示 / 受限终端环境里，Electron 的 GPU 软件光栅化或
// 沙箱初始化会在进入应用代码前让进程直接退出（0x80000003）。正常桌面环境不受影响。
// 启动器先以常规方式（仅禁用不稳定的软件光栅化回退）启动同目录的 cli-server-runtime.exe；
// 如果它在 2.5 秒内以非零退出码崩溃，再以兼容参数 --no-sandbox 重试一次。这样普通用户保留
// Chromium 沙箱与硬件加速，兼容环境也能直接双击使用。
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Text;
using System.Windows.Forms;

[assembly: AssemblyTitle("cli server 桌面端")]
[assembly: AssemblyDescription("cli server 独立桌面控制台")]
[assembly: AssemblyProduct("cli server")]
[assembly: AssemblyCompany("cli server")]
[assembly: AssemblyVersion("0.2.0.0")]
[assembly: AssemblyFileVersion("0.2.0.0")]

namespace CliServerDesktop
{
    internal static class Program
    {
        private const string RuntimeExeName = "cli-server-runtime.exe";
        private const int StillRunning = int.MinValue;
        private const int NormalProbeMs = 2500;
        private const int CompatProbeMs = 3500;

        [STAThread]
        private static int Main(string[] args)
        {
            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            string runtime = Path.Combine(baseDir, RuntimeExeName);
            if (!File.Exists(runtime))
            {
                MessageBox.Show(
                    "找不到桌面运行组件 cli-server-runtime.exe。\n请将整个程序文件夹一起解压或复制，不要只移动 exe 文件。",
                    "cli server 桌面端",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error);
                return 2;
            }

            // 第一次：保留沙箱，仅禁用软件光栅化回退（对 2D 终端界面没有影响）。
            int code = Launch(runtime, baseDir, BuildArguments(args, false), NormalProbeMs);
            if (code == StillRunning || code == 0) return 0;

            // 第二次：仅当第一次在探测窗口内异常退出，才追加 --no-sandbox 兼容参数。
            code = Launch(runtime, baseDir, BuildArguments(args, true), CompatProbeMs);
            if (code == StillRunning || code == 0) return 0;

            MessageBox.Show(
                "cli server 桌面端未能启动（退出码 " + code + "）。\n\n" +
                "可以尝试从命令行运行同目录的 cli-server-runtime.exe --no-sandbox --disable-gpu --disable-software-rasterizer 查看错误，\n" +
                "或检查显卡驱动 / Windows 安全软件是否阻止了 Electron。",
                "cli server 桌面端",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error);
            return code;
        }

        private static int Launch(string runtime, string workingDirectory, string arguments, int probeMs)
        {
            ProcessStartInfo info = new ProcessStartInfo(runtime, arguments);
            info.UseShellExecute = false;
            info.WorkingDirectory = workingDirectory;
            // 某些托管终端会全局设置 ELECTRON_RUN_AS_NODE=1（让 Electron 只当 Node 用）；
            // 启动 GUI 前必须移除，否则运行时会拒绝 Chromium 参数。
            if (info.EnvironmentVariables.ContainsKey("ELECTRON_RUN_AS_NODE")) info.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");
            Process process = Process.Start(info);
            if (process == null) return 1;
            if (process.WaitForExit(probeMs)) return process.ExitCode;
            // 探测窗口内仍在运行：启动成功，启动器退出，把后续生命周期交给应用本身（单实例锁保证只有一个窗口实例）。
            return StillRunning;
        }

        private static string BuildArguments(string[] args, bool compat)
        {
            bool hasRasterSwitch = false;
            bool hasNoSandboxSwitch = false;
            foreach (string a in args)
            {
                if (string.Equals(a, "--disable-software-rasterizer", StringComparison.OrdinalIgnoreCase)) hasRasterSwitch = true;
                if (string.Equals(a, "--no-sandbox", StringComparison.OrdinalIgnoreCase)) hasNoSandboxSwitch = true;
            }

            StringBuilder sb = new StringBuilder();
            if (!hasRasterSwitch) sb.Append("--disable-software-rasterizer");
            if (compat && !hasNoSandboxSwitch)
            {
                if (sb.Length > 0) sb.Append(' ');
                sb.Append("--no-sandbox");
            }
            foreach (string a in args)
            {
                if (sb.Length > 0) sb.Append(' ');
                sb.Append(QuoteArgument(a));
            }
            return sb.ToString();
        }

        private static string QuoteArgument(string value)
        {
            if (value.Length > 0 && value.IndexOfAny(new[] { ' ', '\t', '"', '\n' }) < 0) return value;
            StringBuilder sb = new StringBuilder();
            sb.Append('"');
            int backslashes = 0;
            foreach (char c in value)
            {
                if (c == '\\')
                {
                    backslashes++;
                }
                else if (c == '"')
                {
                    sb.Append('\\', backslashes * 2 + 1);
                    sb.Append('"');
                    backslashes = 0;
                }
                else
                {
                    if (backslashes > 0)
                    {
                        sb.Append('\\', backslashes);
                        backslashes = 0;
                    }
                    sb.Append(c);
                }
            }
            if (backslashes > 0) sb.Append('\\', backslashes * 2);
            sb.Append('"');
            return sb.ToString();
        }
    }
}
