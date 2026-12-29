// CLI Server 安装版自举启动器（.NET Framework 4.x，C# 5 语法）。
//
// 为什么需要它：NSIS 运行时会先把插件与安装载荷解到 TEMP；部分受限 Windows 会话里继承的 TEMP/TMP
// 不可写（表现为 “Error writing temporary file. Make sure your temp folder is valid.”），
// 或者默认的 %LOCALAPPDATA%\Programs 不可写。直接双击原 NSIS 安装包会在进入向导前失败。
// 本启动器内嵌已签名的真实 NSIS 安装程序：先探测一个确实可写的专用临时目录，再探测可写的安装位置，
// 然后以自己的子进程启动内嵌安装程序并等待其结束，最后清理临时文件。普通桌面环境仍使用默认安装位置。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("CLI Server 安装引导程序")]
[assembly: AssemblyDescription("CLI Server 安装程序自举入口：选择可写临时目录与安装位置后启动 NSIS 向导")]
[assembly: AssemblyProduct("CLI Server")]
[assembly: AssemblyCompany("CLI Server")]
[assembly: AssemblyVersion("0.1.3")]
[assembly: AssemblyFileVersion("0.1.3")]

namespace CliServerInstaller
{
    internal static class Program
    {
        private const string InnerResourceName = "cli-server-inner.bin";
        private const string InnerFileName = "cli-server-nsis-inner.exe";
        private const string AppExeName = "cli-server-desktop.exe";
        // electron-builder 根据 appId（com.cliserver.desktop）生成的 NSIS 安装标识，与 electron-builder.yml 对应；
        // 修改 appId 时必须同步更新这里，否则安装后无法从注册表确认实际安装目录。
        private const string AppGuid = "7e86a8d7-7605-5d7d-9b03-99fe54cccc82";
        private const int RunningAppCloseTimeoutMs = 10000;
        private const int LegacyCloseWaitMs = 2000;
        private const int ForcedCloseWaitMs = 4000;
        private const int QuitRequestExitTimeoutMs = 5000;
        private const uint RmForceShutdown = 1;
        private const string QuitRequestMarker = "--quit-request";

        [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
        private static extern int RmStartSession(out uint sessionHandle, int sessionFlags, StringBuilder sessionKey);

        [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
        private static extern int RmRegisterResources(uint sessionHandle, uint fileCount, string[] fileNames, uint applicationCount, IntPtr applications, uint serviceCount, IntPtr services);

        [DllImport("rstrtmgr.dll")]
        private static extern int RmShutdown(uint sessionHandle, uint shutdownAction, IntPtr statusCallback);

        [DllImport("rstrtmgr.dll")]
        private static extern int RmEndSession(uint sessionHandle);

        private sealed class RunningAppInfo
        {
            public int Id;
            public string ExePath;
        }

        [STAThread]
        private static int Main(string[] args)
        {
            bool silent = false;
            foreach (string arg in args)
            {
                if (string.Equals(arg, "/S", StringComparison.OrdinalIgnoreCase)) silent = true;
            }
            string exeDir = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
            string tempDir = null;
            try
            {
                // 安装/升级前先检查桌面端是否在运行：请求其优雅退出（停止内嵌引擎并清理托盘），退出后再继续安装。
                int closedRunning = EnsureDesktopClosed(silent);
                if (closedRunning != 0) return closedRunning;

                string explicitInstallDir = ParseInstallDir();
                bool allUsersRequested = HasAllUsersFlag(args);
                string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                string defaultInstallDir = string.IsNullOrEmpty(localAppData)
                    ? null
                    : Path.Combine(localAppData, "Programs", "cli-server-desktop");
                string fallbackInstallDir = Path.Combine(exeDir, "installed", "cli-server-desktop");

                // 安装位置策略：
                // 1) 调用方显式 /D= 原样传给 NSIS（不在此处做未提权写探测，避免阻断 /allusers 的 UAC 安装）；
                // 2) 已有安装（注册表 InstallLocation）时不传 /D=，让 NSIS 沿用旧目录并尊重向导里的安装模式；
                // 3) 默认 LocalAppData\Programs 可写时也不传 /D=，由 NSIS/向导决定 per-user/all-users 目录；
                // 4) 仅当默认目录不可写、没有既有安装且未请求 /allusers 时，才回退到安装包旁目录并传 /D= + /currentuser；
                //    请求 /allusers 时让 NSIS 提权安装到 Program Files，绝不把 per-machine 程序装进用户目录。
                string existingInstallDir = FindInstalledExe();
                string chosenInstallDir = null;
                bool passInstallDir = false;
                bool fallbackPerUser = false;
                if (!string.IsNullOrEmpty(explicitInstallDir))
                {
                    chosenInstallDir = explicitInstallDir;
                    passInstallDir = true;
                }
                else if (!string.IsNullOrEmpty(existingInstallDir))
                {
                    chosenInstallDir = Path.GetDirectoryName(existingInstallDir);
                }
                else if (!string.IsNullOrEmpty(defaultInstallDir) && IsDirectoryWritable(defaultInstallDir))
                {
                    chosenInstallDir = defaultInstallDir;
                }
                else if (!allUsersRequested && IsDirectoryWritable(fallbackInstallDir))
                {
                    chosenInstallDir = fallbackInstallDir;
                    passInstallDir = true;
                    fallbackPerUser = true;
                }
                else if (allUsersRequested)
                {
                    // 由内层 NSIS 提权后按默认 per-machine 路径安装。
                    chosenInstallDir = null;
                }
                else
                {
                    return Fail(silent, "找不到可写的安装目录。\r\n已尝试：\r\n" + (defaultInstallDir ?? "(LocalAppData 不可用)") + "\r\n" + fallbackInstallDir, 5);
                }

                // 升级覆盖安装会替换安装目录内的 resources\broker：先把旧版本放在相对/安装目录内 dataDir 的会话数据备份到安装目录外，供新版本首次启动导入。
                try
                {
                    string backupInstallDir = !string.IsNullOrEmpty(chosenInstallDir)
                        ? chosenInstallDir
                        : (!string.IsNullOrEmpty(existingInstallDir) ? Path.GetDirectoryName(existingInstallDir) : null);
                    BackupLegacyBrokerData(backupInstallDir);
                }
                catch
                {
                    /* 备份失败不阻断安装；新版本仍会把后续数据固定到安装目录外 */
                }

                // 临时目录：依次探测继承的 TEMP/TMP、LocalAppData\Temp、安装器所在目录。每个候选只创建本进程专用子目录。
                string[] tempBases = new string[]
                {
                    Environment.GetEnvironmentVariable("TEMP"),
                    Environment.GetEnvironmentVariable("TMP"),
                    string.IsNullOrEmpty(localAppData) ? null : Path.Combine(localAppData, "Temp"),
                    exeDir,
                    Environment.CurrentDirectory,
                };
                foreach (string rawBase in tempBases)
                {
                    if (string.IsNullOrEmpty(rawBase)) continue;
                    string candidateDir = Path.Combine(rawBase, ".cli-server-setup-" + Process.GetCurrentProcess().Id + "-" + Guid.NewGuid().ToString("N").Substring(0, 6));
                    if (IsDirectoryWritable(candidateDir))
                    {
                        tempDir = candidateDir;
                        break;
                    }
                }
                if (string.IsNullOrEmpty(tempDir))
                {
                    return Fail(silent, "找不到可写的临时目录，安装程序无法解包。\r\n请确认 TEMP/TMP 或安装包所在目录可写后重试。", 6);
                }

                string innerPath = Path.Combine(tempDir, InnerFileName);
                using (Stream resource = Assembly.GetExecutingAssembly().GetManifestResourceStream(InnerResourceName))
                {
                    if (resource == null) return Fail(silent, "安装包内部缺少安装载荷。", 7);
                    using (FileStream output = new FileStream(innerPath, FileMode.CreateNew, FileAccess.Write, FileShare.None, 1048576))
                    {
                        resource.CopyTo(output, 1048576);
                    }
                }

                // 透传调用方参数（如 /allusers、/currentuser、--updated、--force-run 等），
                // 剥离 /S 与 /D= 后重新组合；/D= 必须位于最后且不加引号。
                List<string> forwarded = BuildForwardedArgs(args, silent);
                if (fallbackPerUser && !HasCurrentUserFlag(args))
                {
                    // 回退目录属于当前用户；强制 per-user，避免交互向导中选择“所有用户”把 /D= 覆盖到用户目录。
                    forwarded.Add("/currentuser");
                }
                if (passInstallDir) forwarded.Add("/D=" + chosenInstallDir);
                string innerArgs = string.Join(" ", forwarded.ToArray());
                ProcessStartInfo info = new ProcessStartInfo(innerPath, innerArgs);
                info.UseShellExecute = false;
                info.WorkingDirectory = tempDir;
                info.CreateNoWindow = silent;
                info.EnvironmentVariables["TEMP"] = tempDir;
                info.EnvironmentVariables["TMP"] = tempDir;
                info.EnvironmentVariables["TMPDIR"] = tempDir;
                int exitCode;
                using (Process child = Process.Start(info))
                {
                    if (child == null) return Fail(silent, "无法启动内嵌安装程序。", 8);
                    child.WaitForExit();
                    exitCode = child.ExitCode;
                }
                // NSIS：0 成功，1 用户取消向导，2 脚本中止。用户取消是正常操作，不应弹错误框。
                if (exitCode == 1)
                {
                    return 1;
                }
                if (exitCode != 0)
                {
                    return Fail(silent, "安装程序返回错误码 " + exitCode + "。", exitCode);
                }
                return 0;
            }
            catch (Exception ex)
            {
                return Fail(silent, ex.Message, 11);
            }
            finally
            {
                if (!string.IsNullOrEmpty(tempDir))
                {
                    // 内嵌 exe 可能刚退出仍被系统短暂占用；最多重试数次，失败不覆盖原始退出码。
                    for (int i = 0; i < 8; i++)
                    {
                        try
                        {
                            if (Directory.Exists(tempDir)) Directory.Delete(tempDir, true);
                            break;
                        }
                        catch
                        {
                            Thread.Sleep(250);
                        }
                    }
                }
            }
        }

        private static bool IsCliServerDesktopProcess(Process process)
        {
            try
            {
                string name = process.ProcessName;
                if (string.Equals(name, "cli-server-desktop", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(name, "cli-server-runtime", StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
            catch
            {
                /* 进程可能已退出或无权读取名称 */
            }
            try
            {
                string file = process.MainModule != null ? process.MainModule.FileName : null;
                if (!string.IsNullOrEmpty(file))
                {
                    string baseName = Path.GetFileName(file);
                    if (string.Equals(baseName, "cli-server-desktop.exe", StringComparison.OrdinalIgnoreCase) ||
                        string.Equals(baseName, "cli-server-runtime.exe", StringComparison.OrdinalIgnoreCase))
                    {
                        return true;
                    }
                }
            }
            catch
            {
                /* 高权限进程的 MainModule 可能不可读 */
            }
            return false;
        }

        private static List<RunningAppInfo> FindRunningDesktopApps()
        {
            List<RunningAppInfo> result = new List<RunningAppInfo>();
            int selfId = Process.GetCurrentProcess().Id;
            Process[] processes = Process.GetProcesses();
            for (int i = 0; i < processes.Length; i++)
            {
                Process process = processes[i];
                try
                {
                    if (process.Id == selfId) continue;
                    if (!IsCliServerDesktopProcess(process)) continue;
                    string exePath = null;
                    try
                    {
                        exePath = process.MainModule != null ? process.MainModule.FileName : null;
                    }
                    catch
                    {
                        /* 路径不可读时仍按进程名视为运行中，后续无法发送退出请求会进入手动提示 */
                    }
                    RunningAppInfo info = new RunningAppInfo();
                    info.Id = process.Id;
                    info.ExePath = exePath;
                    result.Add(info);
                }
                catch
                {
                    /* 进程可能在枚举期间退出 */
                }
                finally
                {
                    process.Dispose();
                }
            }
            return result;
        }

        private static bool AnyProcessAlive(List<RunningAppInfo> apps)
        {
            for (int i = 0; i < apps.Count; i++)
            {
                try
                {
                    using (Process process = Process.GetProcessById(apps[i].Id))
                    {
                        if (process != null && !process.HasExited) return true;
                    }
                }
                catch (ArgumentException)
                {
                    /* 进程已退出 */
                }
                catch
                {
                    /* 权限等异常时不误判为仍在运行 */
                }
            }
            return false;
        }

        private static bool WaitForAppsExit(List<RunningAppInfo> apps, int timeoutMs)
        {
            DateTime deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
            while (DateTime.UtcNow < deadline)
            {
                if (!AnyProcessAlive(apps)) return true;
                Thread.Sleep(200);
            }
            return !AnyProcessAlive(apps);
        }

        /** 运行中的桌面端是否支持 --quit-request（旧版本没有该能力，启动第二实例只会唤出窗口或触发旧版启动问题）。 */
        private static bool AppSupportsQuitRequest(string appDir)
        {
            if (string.IsNullOrEmpty(appDir)) return false;
            string asar = Path.Combine(appDir, "resources", "app.asar");
            if (FileContainsAscii(asar, QuitRequestMarker)) return true;
            string unpackedMain = Path.Combine(appDir, "resources", "app", "dist", "main.js");
            return FileContainsAscii(unpackedMain, QuitRequestMarker);
        }

        private static bool FileContainsAscii(string filePath, string needle)
        {
            try
            {
                if (!File.Exists(filePath)) return false;
                byte[] pattern = Encoding.ASCII.GetBytes(needle);
                if (pattern.Length == 0) return false;
                using (FileStream stream = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                {
                    byte[] buffer = new byte[65536 + pattern.Length];
                    int carry = 0;
                    while (true)
                    {
                        int read = stream.Read(buffer, carry, buffer.Length - carry);
                        if (read <= 0) break;
                        int total = carry + read;
                        if (IndexOfBytes(buffer, total, pattern) >= 0) return true;
                        int keep = Math.Min(pattern.Length - 1, total);
                        if (keep > 0 && keep < total)
                        {
                            Buffer.BlockCopy(buffer, total - keep, buffer, 0, keep);
                        }
                        carry = keep;
                    }
                }
            }
            catch
            {
                /* 读取失败时按旧版本处理：尝试关闭主窗口，超时后强制结束进程树 */
            }
            return false;
        }

        private static int IndexOfBytes(byte[] buffer, int length, byte[] pattern)
        {
            int max = length - pattern.Length;
            for (int i = 0; i <= max; i++)
            {
                bool matched = true;
                for (int j = 0; j < pattern.Length; j++)
                {
                    if (buffer[i + j] != pattern[j])
                    {
                        matched = false;
                        break;
                    }
                }
                if (matched) return i;
            }
            return -1;
        }

        /** 对不支持退出请求的旧版本：向它的主窗口发送 WM_CLOSE；短暂等待后仍不退出则由 ForceCloseDesktopApps 强制结束。 */
        private static void RequestWindowClose(List<RunningAppInfo> apps, string appDir)
        {
            for (int i = 0; i < apps.Count; i++)
            {
                RunningAppInfo app = apps[i];
                string exeDir = null;
                try
                {
                    if (!string.IsNullOrEmpty(app.ExePath)) exeDir = Path.GetDirectoryName(app.ExePath);
                }
                catch
                {
                    continue;
                }
                if (!string.Equals(exeDir, appDir, StringComparison.OrdinalIgnoreCase)) continue;
                try
                {
                    using (Process process = Process.GetProcessById(app.Id))
                    {
                        process.Refresh();
                        if (process.MainWindowHandle != IntPtr.Zero)
                        {
                            process.CloseMainWindow();
                        }
                    }
                }
                catch
                {
                    /* 没有可关闭的主窗口（例如已最小化到托盘）时由后续手动提示处理 */
                }
            }
        }

        /** 向运行中的桌面端发送退出请求；返回是否向支持退出请求的版本发送了请求。 */
        private static bool SendQuitRequests(List<RunningAppInfo> apps)
        {
            bool sentQuitRequest = false;
            List<string> dirs = new List<string>();
            for (int i = 0; i < apps.Count; i++)
            {
                string exePath = apps[i].ExePath;
                if (string.IsNullOrEmpty(exePath)) continue;
                string dir;
                try
                {
                    dir = Path.GetDirectoryName(exePath);
                }
                catch
                {
                    continue;
                }
                if (string.IsNullOrEmpty(dir)) continue;
                bool seen = false;
                for (int j = 0; j < dirs.Count; j++)
                {
                    if (string.Equals(dirs[j], dir, StringComparison.OrdinalIgnoreCase))
                    {
                        seen = true;
                        break;
                    }
                }
                if (!seen) dirs.Add(dir);
            }
            for (int i = 0; i < dirs.Count; i++)
            {
                string dir = dirs[i];
                if (!AppSupportsQuitRequest(dir))
                {
                    // 旧版本不认识 --quit-request：不再启动第二实例，只尝试关闭已有主窗口；超时后由 ForceCloseDesktopApps 强制结束。
                    RequestWindowClose(apps, dir);
                    continue;
                }
                string runtime = Path.Combine(dir, "cli-server-runtime.exe");
                string launcher = Path.Combine(dir, "cli-server-desktop.exe");
                string target = File.Exists(runtime) ? runtime : (File.Exists(launcher) ? launcher : null);
                if (string.IsNullOrEmpty(target)) continue;
                try
                {
                    ProcessStartInfo info = new ProcessStartInfo(target, QuitRequestMarker);
                    info.UseShellExecute = false;
                    info.WorkingDirectory = dir;
                    info.CreateNoWindow = true;
                    info.WindowStyle = ProcessWindowStyle.Hidden;
                    if (info.EnvironmentVariables.ContainsKey("ELECTRON_RUN_AS_NODE")) info.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");
                    using (Process request = Process.Start(info))
                    {
                        if (request != null)
                        {
                            sentQuitRequest = true;
                            try
                            {
                                if (!request.WaitForExit(QuitRequestExitTimeoutMs))
                                {
                                    // 请求进程未及时退出时结束它，避免残留额外实例；主应用是否关闭仍以进程存活检测为准。
                                    try { request.Kill(); } catch { }
                                }
                            }
                            catch
                            {
                                /* 退出请求进程异常退出不影响主流程 */
                            }
                        }
                    }
                }
                catch
                {
                    /* 无法发送退出请求（如高权限进程）：等待超时后进入强制结束流程 */
                }
            }
            return sentQuitRequest;
        }

        /** 强制结束正在运行的 CLI Server 进程树（含 Electron 子进程与内嵌 broker 的 node 进程）。 */
        private static void ForceCloseDesktopApps()
        {
            List<RunningAppInfo> apps = FindRunningDesktopApps();
            List<string> restartResources = new List<string>();
            for (int i = 0; i < apps.Count; i++)
            {
                string exePath = apps[i].ExePath;
                if (string.IsNullOrEmpty(exePath)) continue;
                try
                {
                    AddRestartManagerResources(restartResources, Path.GetDirectoryName(exePath));
                }
                catch
                {
                    /* 路径异常时继续通过 PID 兜底 */
                }
            }
            string installedExe = FindInstalledExe();
            if (!string.IsNullOrEmpty(installedExe))
            {
                try
                {
                    AddRestartManagerResources(restartResources, Path.GetDirectoryName(installedExe));
                }
                catch
                {
                    /* 注册表位置异常时继续通过 PID 兜底 */
                }
            }
            ForceShutdownThroughRestartManager(restartResources);

            // Restart Manager 会一并结束无法读取路径或线程已挂起、但仍锁定安装文件的残留进程。
            apps = FindRunningDesktopApps();
            int selfId = Process.GetCurrentProcess().Id;
            List<int> pids = new List<int>();
            HashSet<int> seen = new HashSet<int>();
            List<string> brokerRoots = new List<string>();
            for (int i = 0; i < apps.Count; i++)
            {
                if (apps[i].Id != selfId && seen.Add(apps[i].Id)) pids.Add(apps[i].Id);
                string exePath = apps[i].ExePath;
                if (string.IsNullOrEmpty(exePath)) continue;
                try
                {
                    string dir = Path.GetDirectoryName(exePath);
                    if (string.IsNullOrEmpty(dir)) continue;
                    string brokerRoot = Path.Combine(Path.Combine(dir, "resources"), "broker");
                    bool exists = false;
                    for (int j = 0; j < brokerRoots.Count; j++)
                    {
                        if (string.Equals(brokerRoots[j], brokerRoot, StringComparison.OrdinalIgnoreCase))
                        {
                            exists = true;
                            break;
                        }
                    }
                    if (!exists) brokerRoots.Add(brokerRoot);
                }
                catch
                {
                    /* 路径异常时仅按已枚举 PID 结束 */
                }
            }
            if (brokerRoots.Count > 0)
            {
                Process[] all = Process.GetProcesses();
                for (int i = 0; i < all.Length; i++)
                {
                    Process process = all[i];
                    try
                    {
                        if (process.Id == selfId) continue;
                        string file = process.MainModule != null ? process.MainModule.FileName : null;
                        if (string.IsNullOrEmpty(file)) continue;
                        for (int j = 0; j < brokerRoots.Count; j++)
                        {
                            if (IsSameOrInside(file, brokerRoots[j]))
                            {
                                if (seen.Add(process.Id)) pids.Add(process.Id);
                                break;
                            }
                        }
                    }
                    catch
                    {
                        /* 无权读取路径；主进程树 taskkill /T 仍会处理其子进程 */
                    }
                    finally
                    {
                        process.Dispose();
                    }
                }
            }
            for (int i = 0; i < pids.Count; i++) KillProcessTree(pids[i]);
        }

        private static void AddRestartManagerResources(List<string> resources, string installDir)
        {
            if (string.IsNullOrEmpty(installDir)) return;
            AddRestartManagerResource(resources, Path.Combine(installDir, AppExeName));
            AddRestartManagerResource(resources, Path.Combine(installDir, "cli-server-runtime.exe"));
            string brokerRoot = Path.Combine(Path.Combine(installDir, "resources"), "broker");
            AddRestartManagerResource(resources, Path.Combine(Path.Combine(brokerRoot, "runtime"), "node.exe"));
        }

        private static void AddRestartManagerResource(List<string> resources, string file)
        {
            try
            {
                if (string.IsNullOrEmpty(file) || !File.Exists(file)) return;
                string fullPath = Path.GetFullPath(file);
                for (int i = 0; i < resources.Count; i++)
                {
                    if (string.Equals(resources[i], fullPath, StringComparison.OrdinalIgnoreCase)) return;
                }
                resources.Add(fullPath);
            }
            catch
            {
                /* 单个资源路径异常不影响其余文件 */
            }
        }

        /** 使用 Windows Restart Manager 强制关闭所有锁定安装文件的进程，覆盖 pathless、挂起或拒绝退出的残留实例。 */
        private static void ForceShutdownThroughRestartManager(List<string> resources)
        {
            if (resources == null || resources.Count == 0) return;
            try
            {
                uint sessionHandle;
                StringBuilder sessionKey = new StringBuilder(64);
                if (RmStartSession(out sessionHandle, 0, sessionKey) != 0) return;
                try
                {
                    string[] files = resources.ToArray();
                    if (RmRegisterResources(sessionHandle, (uint)files.Length, files, 0, IntPtr.Zero, 0, IntPtr.Zero) == 0)
                    {
                        RmShutdown(sessionHandle, RmForceShutdown, IntPtr.Zero);
                    }
                }
                finally
                {
                    RmEndSession(sessionHandle);
                }
            }
            catch
            {
                /* 系统不支持 Restart Manager 时继续使用 taskkill / Process.Kill 兜底 */
            }
        }

        /** 结束单个 PID 及其子进程树；taskkill 失败时用 Process.Kill 兜底。 */
        private static void KillProcessTree(int pid)
        {
            try
            {
                ProcessStartInfo info = new ProcessStartInfo("taskkill", "/PID " + pid.ToString() + " /T /F");
                info.UseShellExecute = false;
                info.CreateNoWindow = true;
                info.WindowStyle = ProcessWindowStyle.Hidden;
                using (Process killer = Process.Start(info))
                {
                    if (killer != null)
                    {
                        try
                        {
                            killer.WaitForExit(3000);
                        }
                        catch
                        {
                            try { killer.Kill(); } catch { }
                        }
                    }
                }
            }
            catch
            {
                /* taskkill 不可用时退回单进程结束 */
            }
            try
            {
                using (Process target = Process.GetProcessById(pid))
                {
                    if (!target.HasExited) target.Kill();
                }
            }
            catch
            {
                /* 已退出或权限不足 */
            }
        }

        private static int EnsureDesktopClosed(bool silent)
        {
            List<RunningAppInfo> apps = FindRunningDesktopApps();
            if (apps.Count == 0) return 0;
            if (!silent)
            {
                DialogResult answer = MessageBox.Show(
                    "检测到 CLI Server 正在运行。\r\n\r\n" +
                    "安装或升级前需要先关闭正在运行的 CLI Server（包括托盘中的后台实例）。\r\n\r\n" +
                    "点击「确定」：先请求 CLI Server 正常退出；若等待超时仍未退出，将强制结束其进程后继续安装。\r\n" +
                    "点击「取消」：退出安装。",
                    "CLI Server 安装程序",
                    MessageBoxButtons.OKCancel,
                    MessageBoxIcon.Information);
                if (answer != DialogResult.OK) return 1;
            }
            while (true)
            {
                // 每轮重新枚举进程：用户在提示期间手动退出后，点「重试」应立即继续。
                apps = FindRunningDesktopApps();
                if (apps.Count == 0) return 0;
                bool requestedGraceful = SendQuitRequests(apps);
                WaitForAppsExit(apps, requestedGraceful ? RunningAppCloseTimeoutMs : LegacyCloseWaitMs);
                apps = FindRunningDesktopApps();
                if (apps.Count == 0) return 0;

                // 用户已确认关闭：优雅退出超时后直接结束 CLI Server 进程树（含 Electron 子进程与内嵌 broker）。
                ForceCloseDesktopApps();
                WaitForAppsExit(apps, ForcedCloseWaitMs);
                apps = FindRunningDesktopApps();
                if (apps.Count == 0) return 0;
                ForceCloseDesktopApps();
                WaitForAppsExit(apps, 2000);
                apps = FindRunningDesktopApps();
                if (apps.Count == 0) return 0;

                if (silent)
                {
                    return Fail(true, "CLI Server 正在运行且无法自动强制关闭（可能权限不足）。请先手动退出 CLI Server 后重新安装。", 12);
                }
                DialogResult retry = MessageBox.Show(
                    "未能自动关闭 CLI Server（可能权限不足或进程受保护）。\r\n\r\n" +
                    "请手动退出 CLI Server：\r\n" +
                    "  · 右键托盘图标 →「退出 CLI Server」\r\n" +
                    "  · 或在任务管理器中结束 cli-server-desktop、cli-server-runtime 及其 broker 进程\r\n\r\n" +
                    "退出后点击「重试」继续安装；点击「取消」退出安装。",
                    "CLI Server 安装程序",
                    MessageBoxButtons.RetryCancel,
                    MessageBoxIcon.Warning);
                if (retry != DialogResult.Retry) return 1;
            }
        }

        private static List<string> BuildForwardedArgs(string[] args, bool silent)
        {
            List<string> forwarded = new List<string>();
            bool sawInstallDir = false;
            foreach (string raw in args)
            {
                if (raw == null) continue;
                string trimmed = raw.Trim();
                if (trimmed.Length == 0) continue;
                if (trimmed.StartsWith("/D=", StringComparison.OrdinalIgnoreCase))
                {
                    // /D= 之后的内容都属于安装目录（NSIS 规定 /D= 必须位于最后且不加引号）；
                    // 不能把被 CLR 按空格拆开的后续路径片段当普通参数透传。
                    sawInstallDir = true;
                    continue;
                }
                if (sawInstallDir) continue;
                if (string.Equals(trimmed, "/S", StringComparison.OrdinalIgnoreCase)) continue;
                forwarded.Add(QuoteArg(trimmed));
            }
            if (silent) forwarded.Add("/S");
            return forwarded;
        }

        private static bool HasAllUsersFlag(string[] args)
        {
            foreach (string raw in args)
            {
                if (raw == null) continue;
                if (string.Equals(raw.Trim(), "/allusers", StringComparison.OrdinalIgnoreCase)) return true;
            }
            return false;
        }

        private static bool HasCurrentUserFlag(string[] args)
        {
            foreach (string raw in args)
            {
                if (raw == null) continue;
                if (string.Equals(raw.Trim(), "/currentuser", StringComparison.OrdinalIgnoreCase)) return true;
            }
            return false;
        }

        private static string QuoteArg(string arg)
        {
            if (arg.IndexOf(' ') < 0 && arg.IndexOf('\t') < 0 && arg.IndexOf('"') < 0) return arg;
            return "\"" + arg.Replace("\"", "\\\"") + "\"";
        }

        /** 取 exe 路径之后的原始参数串，按 NSIS 规则解析 /D=（可含空格、通常不加引号，且位于末尾）。 */
        private static string RawArguments()
        {
            string commandLine = (Environment.CommandLine ?? "").TrimStart();
            if (commandLine.Length == 0) return "";
            if (commandLine[0] == '"')
            {
                int closing = commandLine.IndexOf('"', 1);
                return closing >= 0 ? commandLine.Substring(closing + 1).TrimStart() : "";
            }
            int space = commandLine.IndexOf(' ');
            return space >= 0 ? commandLine.Substring(space + 1).TrimStart() : "";
        }

        private static string ParseInstallDir()
        {
            string raw = RawArguments();
            int index = raw.IndexOf("/D=", StringComparison.OrdinalIgnoreCase);
            if (index < 0) return null;
            string value = raw.Substring(index + 3).Trim();
            if (value.Length >= 2 && value[0] == '"' && value[value.Length - 1] == '"')
            {
                value = value.Substring(1, value.Length - 2).Trim();
            }
            return value.Length > 0 ? value : null;
        }

        private static string VersionPrefix()
        {
            Version version = Assembly.GetExecutingAssembly().GetName().Version;
            return version == null ? null : version.Major + "." + version.Minor + "." + version.Build;
        }

        private static string ReadRegistryInstallLocation(RegistryKey root)
        {
            try
            {
                using (RegistryKey key = root.OpenSubKey("Software\\" + AppGuid))
                {
                    if (key == null) return null;
                    object value = key.GetValue("InstallLocation");
                    return value as string;
                }
            }
            catch
            {
                return null;
            }
        }

        /** 从注册表和常见安装位置查找 cli-server-desktop.exe；优先返回版本与当前引导程序一致的位置。 */
        private static string FindInstalledExe()
        {
            List<string> candidates = new List<string>();
            string userLocation = ReadRegistryInstallLocation(Registry.CurrentUser);
            string machineLocation = ReadRegistryInstallLocation(Registry.LocalMachine);
            if (!string.IsNullOrEmpty(userLocation)) candidates.Add(userLocation);
            if (!string.IsNullOrEmpty(machineLocation)) candidates.Add(machineLocation);
            try
            {
                string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                if (!string.IsNullOrEmpty(localAppData))
                {
                    candidates.Add(Path.Combine(localAppData, "Programs", "cli-server-desktop"));
                }
                string programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
                if (!string.IsNullOrEmpty(programFiles))
                {
                    candidates.Add(Path.Combine(programFiles, "cli-server-desktop"));
                }
            }
            catch
            {
                /* ignore */
            }
            string expected = VersionPrefix();
            string firstExisting = null;
            foreach (string dir in candidates)
            {
                if (string.IsNullOrEmpty(dir)) continue;
                string exe = Path.Combine(dir, AppExeName);
                if (!File.Exists(exe)) continue;
                if (firstExisting == null) firstExisting = exe;
                try
                {
                    string fileVersion = FileVersionInfo.GetVersionInfo(exe).FileVersion ?? "";
                    if (string.IsNullOrEmpty(expected) || fileVersion.StartsWith(expected, StringComparison.OrdinalIgnoreCase))
                    {
                        return exe;
                    }
                }
                catch
                {
                    /* 版本读取失败则继续按存在性判断 */
                }
            }
            return firstExisting;
        }

        /** 升级前备份旧版本相对/位于安装目录内的 broker 数据；新版本首次启动会导入。 */
        private static void BackupLegacyBrokerData(string installDir)
        {
            if (string.IsNullOrEmpty(installDir)) return;
            string installFull = Path.GetFullPath(installDir);
            string brokerRoot = Path.Combine(Path.Combine(installFull, "resources"), "broker");
            string sourceDir = ResolveLegacyDataDir(installFull, brokerRoot);
            if (string.IsNullOrEmpty(sourceDir)) return;
            string sourceMeta = Path.Combine(sourceDir, "sessions.json");
            if (!File.Exists(sourceMeta)) return;
            string backupRoot = FindMigrationBackupRoot(installFull);
            if (string.IsNullOrEmpty(backupRoot)) return;
            string backupDir = Path.Combine(Path.Combine(backupRoot, "migration-backup"), "broker-data");
            string backupMeta = Path.Combine(backupDir, "sessions.json");
            if (File.Exists(backupMeta))
            {
                try
                {
                    if (File.GetLastWriteTimeUtc(backupMeta) >= File.GetLastWriteTimeUtc(sourceMeta)) return;
                }
                catch
                {
                    /* ignore */
                }
            }
            string staging = backupDir + ".tmp-" + Process.GetCurrentProcess().Id;
            try
            {
                if (Directory.Exists(staging)) Directory.Delete(staging, true);
                CopyDirectoryTree(sourceDir, staging);
                if (!File.Exists(Path.Combine(staging, "sessions.json"))) return;
                if (Directory.Exists(backupDir)) Directory.Delete(backupDir, true);
                Directory.Move(staging, backupDir);
            }
            catch
            {
                try
                {
                    if (Directory.Exists(staging)) Directory.Delete(staging, true);
                }
                catch
                {
                    /* ignore */
                }
            }
        }

        /** 按桌面端默认 broker 配置解析 dataDir；仅返回位于安装目录内的旧数据目录。 */
        private static string ResolveLegacyDataDir(string installFull, string brokerRoot)
        {
            string configPath = Environment.GetEnvironmentVariable("CLI_SERVER_DESKTOP_BROKER_CONFIG");
            if (string.IsNullOrEmpty(configPath))
            {
                string profile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
                if (!string.IsNullOrEmpty(profile)) configPath = Path.Combine(Path.Combine(profile, ".ttyhub"), "config.json");
            }
            string dataDir = null;
            try
            {
                if (!string.IsNullOrEmpty(configPath) && File.Exists(configPath))
                {
                    string json = File.ReadAllText(configPath, Encoding.UTF8);
                    Match match = Regex.Match(json, "\"dataDir\"\\s*:\\s*\"((?:\\\\.|[^\"\\\\])*)\"");
                    if (match.Success) dataDir = UnescapeJsonString(match.Groups[1].Value);
                }
            }
            catch
            {
                /* 配置不可读时按旧默认相对目录处理 */
            }
            if (string.IsNullOrEmpty(dataDir)) dataDir = ".ttyhub/data";
            string combined;
            try
            {
                if (Path.IsPathRooted(dataDir))
                {
                    combined = Path.GetFullPath(dataDir);
                }
                else
                {
                    string relative = dataDir.Replace('/', Path.DirectorySeparatorChar).Replace('\\', Path.DirectorySeparatorChar);
                    combined = Path.GetFullPath(Path.Combine(brokerRoot, relative));
                }
            }
            catch
            {
                return null;
            }
            if (!IsSameOrInside(combined, installFull)) return null;
            return Directory.Exists(combined) ? combined : null;
        }

        /** 选择安装目录外的备份根：优先安装目录兄弟数据目录，其次应用数据目录与临时目录。 */
        private static string FindMigrationBackupRoot(string installFull)
        {
            List<string> candidates = new List<string>();
            try
            {
                string parent = Path.GetDirectoryName(installFull);
                if (!string.IsNullOrEmpty(parent)) candidates.Add(Path.Combine(parent, "cli-server-desktop-data"));
                string appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
                if (!string.IsNullOrEmpty(appData)) candidates.Add(Path.Combine(appData, "cli-server-desktop"));
                string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                if (!string.IsNullOrEmpty(localAppData)) candidates.Add(Path.Combine(localAppData, "cli-server-desktop"));
                string temp = Path.GetTempPath();
                if (!string.IsNullOrEmpty(temp)) candidates.Add(Path.Combine(temp, "cli-server-desktop"));
            }
            catch
            {
                /* ignore */
            }
            for (int i = 0; i < candidates.Count; i++)
            {
                if (IsDirectoryWritable(candidates[i])) return candidates[i];
            }
            return null;
        }

        private static bool IsSameOrInside(string candidate, string parent)
        {
            try
            {
                string fullCandidate = Path.GetFullPath(candidate).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                string fullParent = Path.GetFullPath(parent).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                if (fullCandidate.Equals(fullParent, StringComparison.OrdinalIgnoreCase)) return true;
                return fullCandidate.StartsWith(fullParent + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
            }
            catch
            {
                return false;
            }
        }

        private static void CopyDirectoryTree(string sourceDir, string destDir)
        {
            Directory.CreateDirectory(destDir);
            string[] files = Directory.GetFiles(sourceDir);
            for (int i = 0; i < files.Length; i++)
            {
                string dest = Path.Combine(destDir, Path.GetFileName(files[i]));
                File.Copy(files[i], dest, true);
            }
            string[] dirs = Directory.GetDirectories(sourceDir);
            for (int i = 0; i < dirs.Length; i++)
            {
                CopyDirectoryTree(dirs[i], Path.Combine(destDir, Path.GetFileName(dirs[i])));
            }
        }

        /** 解析配置 JSON 字符串转义（仅用于提取 dataDir）。 */
        private static string UnescapeJsonString(string raw)
        {
            if (string.IsNullOrEmpty(raw)) return "";
            StringBuilder sb = new StringBuilder(raw.Length);
            for (int i = 0; i < raw.Length; i++)
            {
                char c = raw[i];
                if (c != '\\' || i + 1 >= raw.Length)
                {
                    sb.Append(c);
                    continue;
                }
                char esc = raw[++i];
                switch (esc)
                {
                    case '"': sb.Append('"'); break;
                    case '\\': sb.Append('\\'); break;
                    case '/': sb.Append('/'); break;
                    case 'b': sb.Append('\b'); break;
                    case 'f': sb.Append('\f'); break;
                    case 'n': sb.Append('\n'); break;
                    case 'r': sb.Append('\r'); break;
                    case 't': sb.Append('\t'); break;
                    case 'u':
                        if (i + 4 < raw.Length)
                        {
                            string hex = raw.Substring(i + 1, 4);
                            int code;
                            if (int.TryParse(hex, System.Globalization.NumberStyles.HexNumber, System.Globalization.CultureInfo.InvariantCulture, out code))
                            {
                                sb.Append((char)code);
                                i += 4;
                            }
                            else
                            {
                                sb.Append('u');
                            }
                        }
                        else
                        {
                            sb.Append('u');
                        }
                        break;
                    default: sb.Append(esc); break;
                }
            }
            return sb.ToString();
        }

        private static bool IsDirectoryWritable(string dir)
        {
            try
            {
                Directory.CreateDirectory(dir);
                string probe = Path.Combine(dir, ".write-probe-" + Guid.NewGuid().ToString("N"));
                using (FileStream fs = new FileStream(probe, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    fs.WriteByte(111);
                }
                File.Delete(probe);
                return true;
            }
            catch
            {
                return false;
            }
        }

        private static int Fail(bool silent, string message, int code)
        {
            if (!silent)
            {
                try
                {
                    MessageBox.Show(message, "CLI Server 安装引导程序", MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
                catch
                {
                    /* ignore */
                }
            }
            return code == 0 ? 1 : code;
        }
    }
}
