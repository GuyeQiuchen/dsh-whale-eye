param(
    [int]$Count = 3,
    [string]$ProcessName = 'DeepSeek Harness',
    [switch]$Force
)

$ErrorActionPreference = 'SilentlyContinue'

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class DshFlash {
    [StructLayout(LayoutKind.Sequential)]
    public struct F {
        public uint cbSize;
        public IntPtr hwnd;
        public uint dwFlags;
        public uint uCount;
        public uint dwTimeout;
    }
    [DllImport("user32.dll")]
    static extern bool FlashWindowEx(ref F f);
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();
    public static bool Go(IntPtr h, uint n) {
        F f = new F();
        f.cbSize = (uint)Marshal.SizeOf(typeof(F));
        f.hwnd = h;
        f.dwFlags = 3;
        f.uCount = n;
        f.dwTimeout = 0;
        return FlashWindowEx(ref f);
    }
}
'@

$p = Get-Process -Name $ProcessName -ErrorAction SilentlyContinue |
    Where-Object { $_.MainWindowHandle -ne 0 } |
    Select-Object -First 1
if (-not $p) { exit 0 }

$h = $p.MainWindowHandle
if (-not $Force -and [DshFlash]::GetForegroundWindow() -eq $h) { exit 0 }

[void][DshFlash]::Go($h, [uint32]$Count)
exit 0
