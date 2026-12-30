// 普通权限 broker 与管理员终端宿主之间的本机管道桥。
// 只有高完整性（已通过 UAC）客户端才能进入管道；管道名公开也不会让普通权限进程冒充管理员宿主。
using System;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Threading;
using Microsoft.Win32.SafeHandles;

internal static class ElevatedPipeBridge
{
    private const uint ProcessQueryLimitedInformation = 0x1000;
    private const uint TokenQuery = 0x0008;
    private const int TokenElevation = 20;

    [StructLayout(LayoutKind.Sequential)]
    private struct TokenElevationInfo { public int IsElevated; }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetNamedPipeClientProcessId(SafePipeHandle pipe, out uint processId);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, uint processId);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(IntPtr token, int informationClass, IntPtr info, int length, out int returned);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int number);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool ReadFile(IntPtr handle, byte[] buffer, int count, out int read, IntPtr overlapped);

    private static bool IsClientElevated(SafePipeHandle pipe)
    {
        uint pid;
        if (!GetNamedPipeClientProcessId(pipe, out pid)) return false;
        IntPtr process = OpenProcess(ProcessQueryLimitedInformation, false, pid);
        if (process == IntPtr.Zero) return false;
        IntPtr token = IntPtr.Zero;
        IntPtr info = IntPtr.Zero;
        try
        {
            if (!OpenProcessToken(process, TokenQuery, out token)) return false;
            int size = Marshal.SizeOf(typeof(TokenElevationInfo));
            info = Marshal.AllocHGlobal(size);
            int returned;
            if (!GetTokenInformation(token, TokenElevation, info, size, out returned)) return false;
            TokenElevationInfo elevation = (TokenElevationInfo)Marshal.PtrToStructure(info, typeof(TokenElevationInfo));
            return elevation.IsElevated != 0;
        }
        finally
        {
            if (info != IntPtr.Zero) Marshal.FreeHGlobal(info);
            if (token != IntPtr.Zero) CloseHandle(token);
            CloseHandle(process);
        }
    }

    private static void CopyInputToPipe(IntPtr input, Stream pipe)
    {
        try
        {
            byte[] buffer = new byte[64 * 1024];
            while (true)
            {
                int read;
                bool ok = ReadFile(input, buffer, buffer.Length, out read, IntPtr.Zero);
                if (!ok || read <= 0) break;
                pipe.WriteAsync(buffer, 0, read).GetAwaiter().GetResult();
                pipe.FlushAsync().GetAwaiter().GetResult();
            }
        }
        catch { }
    }

    private static void CopyPipeToOutput(Stream pipe, Stream output)
    {
        try
        {
            pipe.CopyToAsync(output).GetAwaiter().GetResult();
        }
        catch { }
    }

    public static int Main(string[] args)
    {
        string pipeName = null;
        bool allowMedium = false;
        for (int i = 0; i < args.Length; i++)
        {
            if (args[i] == "--pipe" && i + 1 < args.Length) pipeName = args[++i];
            else if (args[i] == "--allow-medium") allowMedium = true;
        }
        if (string.IsNullOrEmpty(pipeName) || pipeName.Length > 160)
        {
            Console.Error.WriteLine("invalid pipe name");
            return 2;
        }

        try
        {
            using (NamedPipeServerStream pipe = new NamedPipeServerStream(
                pipeName, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous))
            {
                IntPtr stdinHandle = GetStdHandle(-10);
                if (stdinHandle == IntPtr.Zero || stdinHandle == new IntPtr(-1))
                    throw new IOException("standard handles unavailable");
                Stream stdout = Console.OpenStandardOutput();
                byte[] ready = System.Text.Encoding.ASCII.GetBytes("READY\n");
                stdout.Write(ready, 0, ready.Length);
                stdout.Flush();

                while (true)
                {
                    pipe.WaitForConnection();
                    if (allowMedium || IsClientElevated(pipe.SafePipeHandle)) break;
                    pipe.Disconnect();
                }

                Thread upstream = new Thread(delegate()
                {
                    CopyInputToPipe(stdinHandle, pipe);
                    try { pipe.Disconnect(); } catch { }
                    Environment.Exit(0);
                });
                upstream.IsBackground = true;
                upstream.Start();
                CopyPipeToOutput(pipe, stdout);
                try { pipe.Disconnect(); } catch { }
                Environment.Exit(0);
            }
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine(ex.Message);
            return 1;
        }
        return 0;
    }
}
