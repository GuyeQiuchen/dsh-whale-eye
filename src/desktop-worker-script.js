// 短命的桌面助手脚本。Node 通过 stdin/stdout 发 list / controls 两种请求：
// list 直接读 Explorer 桌面 SysListView32（名称 + 图标本体矩形）；
// controls 读指定窗口句柄的 UI Automation 控件。进程在动作调用内就绪，不常驻、不主动注入。
export const DESKTOP_WORKER_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName WindowsBase
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class WhaleDesktopNative
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct LVITEMW
    {
        public uint mask; public int iItem; public int iSubItem; public uint state; public uint stateMask;
        public IntPtr pszText; public int cchTextMax; public int iImage; public IntPtr lParam; public int iIndent;
        public int iGroupId; public uint cColumns; public IntPtr puColumns; public IntPtr piColFmt; public int iGroup;
    }
    struct POINT { public int x; public int y; }
    struct RECT { public int left; public int top; public int right; public int bottom; }
    public sealed class IconInfo
    {
        public string name { get; set; }
        public int x { get; set; }
        public int y { get; set; }
        public int width { get; set; }
        public int height { get; set; }
        public int centerX { get; set; }
        public int centerY { get; set; }
    }
    delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindow(string cls, string title);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc callback, IntPtr lParam);
    [DllImport("user32.dll")] static extern IntPtr SendMessageW(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr hwnd, ref POINT point);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr hwnd, StringBuilder text, int max);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr hwnd, StringBuilder text, int max);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr VirtualAllocEx(IntPtr process, IntPtr address, uint size, uint type, uint protect);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool VirtualFreeEx(IntPtr process, IntPtr address, uint size, uint type);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool WriteProcessMemory(IntPtr process, IntPtr address, ref LVITEMW value, uint size, out IntPtr written);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool WriteProcessMemory(IntPtr process, IntPtr address, ref RECT value, uint size, out IntPtr written);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool ReadProcessMemory(IntPtr process, IntPtr address, ref LVITEMW value, uint size, out IntPtr read);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool ReadProcessMemory(IntPtr process, IntPtr address, ref RECT value, uint size, out IntPtr read);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool ReadProcessMemory(IntPtr process, IntPtr address, byte[] value, uint size, out IntPtr read);

    static IntPtr FindDesktopList()
    {
        IntPtr program = FindWindow("Progman", null);
        IntPtr view = program == IntPtr.Zero ? IntPtr.Zero : FindWindowEx(program, IntPtr.Zero, "SHELLDLL_DefView", null);
        if (view == IntPtr.Zero)
        {
            EnumWindows((h, l) => {
                IntPtr found = FindWindowEx(h, IntPtr.Zero, "SHELLDLL_DefView", null);
                if (found != IntPtr.Zero) { view = found; return false; }
                return true;
            }, IntPtr.Zero);
        }
        if (view == IntPtr.Zero) return IntPtr.Zero;
        IntPtr list = FindWindowEx(view, IntPtr.Zero, "SysListView32", "FolderView");
        if (list == IntPtr.Zero) list = FindWindowEx(view, IntPtr.Zero, "SysListView32", null);
        return list;
    }

    public static IconInfo[] ListIcons()
    {
        IntPtr list = FindDesktopList();
        if (list == IntPtr.Zero) throw new InvalidOperationException("找不到桌面图标列表（Explorer 的 SysListView32）");
        uint processId;
        GetWindowThreadProcessId(list, out processId);
        IntPtr process = OpenProcess(0x438, false, processId);
        if (process == IntPtr.Zero) throw new InvalidOperationException("无法读取桌面图标列表进程：" + Marshal.GetLastWin32Error());
        IntPtr remote = VirtualAllocEx(process, IntPtr.Zero, 8192, 0x3000, 0x04);
        if (remote == IntPtr.Zero) { CloseHandle(process); throw new InvalidOperationException("无法为桌面图标列表分配读取缓冲区：" + Marshal.GetLastWin32Error()); }
        try
        {
            int count = (int)SendMessageW(list, 0x1004, IntPtr.Zero, IntPtr.Zero);
            var result = new List<IconInfo>();
            IntPtr written, read;
            for (int index = 0; index < count; index++)
            {
                var item = new LVITEMW { mask = 0x1, iItem = index, iSubItem = 0, pszText = IntPtr.Add(remote, 1024), cchTextMax = 260 };
                if (!WriteProcessMemory(process, remote, ref item, (uint)Marshal.SizeOf(typeof(LVITEMW)), out written)) continue;
                SendMessageW(list, 0x1073, (IntPtr)index, remote);
                if (!ReadProcessMemory(process, remote, ref item, (uint)Marshal.SizeOf(typeof(LVITEMW)), out read)) continue;
                byte[] raw = new byte[520];
                if (!ReadProcessMemory(process, IntPtr.Add(remote, 1024), raw, (uint)raw.Length, out read)) continue;
                string name = Encoding.Unicode.GetString(raw);
                int zero = name.IndexOf('\0');
                if (zero >= 0) name = name.Substring(0, zero);
                if (name.Length == 0) continue;

                RECT rect = new RECT { left = 1 };
                if (!WriteProcessMemory(process, IntPtr.Add(remote, 2048), ref rect, (uint)Marshal.SizeOf(typeof(RECT)), out written)) continue;
                SendMessageW(list, 0x100E, (IntPtr)index, IntPtr.Add(remote, 2048));
                if (!ReadProcessMemory(process, IntPtr.Add(remote, 2048), ref rect, (uint)Marshal.SizeOf(typeof(RECT)), out read)) continue;
                POINT topLeft = new POINT { x = rect.left, y = rect.top };
                POINT bottomRight = new POINT { x = rect.right, y = rect.bottom };
                ClientToScreen(list, ref topLeft);
                ClientToScreen(list, ref bottomRight);
                int width = bottomRight.x - topLeft.x;
                int height = bottomRight.y - topLeft.y;
                if (width <= 0 || height <= 0) continue;
                result.Add(new IconInfo {
                    name = name, x = topLeft.x, y = topLeft.y, width = width, height = height,
                    centerX = topLeft.x + width / 2, centerY = topLeft.y + height / 2,
                });
            }
            return result.ToArray();
        }
        finally
        {
            VirtualFreeEx(process, remote, 0, 0x8000);
            CloseHandle(process);
        }
    }

    public static string WindowTitle(IntPtr hwnd)
    {
        var text = new StringBuilder(512);
        GetWindowTextW(hwnd, text, text.Capacity);
        return text.ToString();
    }
    public static string WindowClass(IntPtr hwnd)
    {
        var text = new StringBuilder(256);
        GetClassNameW(hwnd, text, text.Capacity);
        return text.ToString();
    }
    public static uint WindowProcessId(IntPtr hwnd)
    {
        uint pid;
        GetWindowThreadProcessId(hwnd, out pid);
        return pid;
    }
}
'@
$uiaReferences = @(
    [System.Windows.Automation.AutomationElement].Assembly.Location,
    [System.Windows.Automation.ControlType].Assembly.Location,
    [System.Windows.Automation.AutomationProperty].Assembly.Location,
    [System.Windows.Automation.TreeWalker].Assembly.Location,
    [System.Windows.Rect].Assembly.Location
) | Select-Object -Unique
Add-Type -ReferencedAssemblies $uiaReferences -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Windows;
using System.Windows.Automation;

public sealed class WhaleDesktopUiaRow
{
    public string name { get; set; }
    public string type { get; set; }
    public string automationId { get; set; }
    public int x { get; set; }
    public int y { get; set; }
    public int width { get; set; }
    public int height { get; set; }
    public bool enabled { get; set; }
    public bool focused { get; set; }
    public int depth { get; set; }
}
public sealed class WhaleDesktopUiaResult
{
    public bool ok { get; set; }
    public string error { get; set; }
    public List<WhaleDesktopUiaRow> controls { get; set; }
    public bool truncated { get; set; }
    public int visited { get; set; }
}

// 一次性取回整棵 ControlView 子树的缓存属性，遍历时只读本地缓存；
// 避免对 Chromium 等深树逐字段跨进程访问，250ms 的同步窗口才够用。
public static class WhaleDesktopUiaSnapshot
{
    static List<WhaleDesktopUiaRow> rows;
    static int maxElements;
    static int maxDepth;
    static int maxNodes;
    static int visited;
    static bool truncated;
    static TreeWalker walker;
    static readonly System.Diagnostics.Stopwatch clock = new System.Diagnostics.Stopwatch();
    static readonly HashSet<string> interactive = new HashSet<string>(new string[] {
        "Button", "CheckBox", "ComboBox", "Edit", "Hyperlink", "ListItem", "MenuItem",
        "RadioButton", "TabItem", "TreeItem", "Slider", "Spinner", "SplitButton"
    });
    static object Cached(AutomationElement element, AutomationProperty property)
    {
        try { return element.GetCachedPropertyValue(property, false); } catch { return null; }
    }
    static void AddRow(AutomationElement element, int depth)
    {
        try
        {
            string rawType = "";
            var typeValue = Cached(element, AutomationElement.ControlTypeProperty) as ControlType;
            if (typeValue != null) rawType = typeValue.ProgrammaticName ?? "";
            if (rawType.StartsWith("ControlType.")) rawType = rawType.Substring(12);
            string name = ((Cached(element, AutomationElement.NameProperty) as string) ?? "").Trim();
            name = System.Text.RegularExpressions.Regex.Replace(name, @"\s+", " ");
            if (name.Length == 0 && !interactive.Contains(rawType)) return;
            object offscreen = Cached(element, AutomationElement.IsOffscreenProperty);
            if (offscreen is bool && (bool)offscreen) return;
            object boxedRect = Cached(element, AutomationElement.BoundingRectangleProperty);
            if (!(boxedRect is Rect)) return;
            Rect rect = (Rect)boxedRect;
            if (Double.IsNaN(rect.Width) || Double.IsInfinity(rect.Width) || Double.IsNaN(rect.Height) || Double.IsInfinity(rect.Height)) return;
            if (rect.Width < 1 || rect.Height < 1) return;
            string automationId = ((Cached(element, AutomationElement.AutomationIdProperty) as string) ?? "").Trim();
            object enabled = Cached(element, AutomationElement.IsEnabledProperty);
            object focused = Cached(element, AutomationElement.HasKeyboardFocusProperty);
            rows.Add(new WhaleDesktopUiaRow {
                name = name, type = rawType, automationId = automationId,
                x = (int)Math.Round(rect.X), y = (int)Math.Round(rect.Y),
                width = (int)Math.Round(rect.Width), height = (int)Math.Round(rect.Height),
                enabled = enabled is bool ? (bool)enabled : false,
                focused = focused is bool ? (bool)focused : false, depth = depth
            });
        }
        catch { }
    }
    static void Walk(AutomationElement parent, int depth)
    {
        if (depth > maxDepth || truncated) return;
        AutomationElement child = null;
        try { child = walker.GetFirstChild(parent); } catch { return; }
        while (child != null)
        {
            if (truncated) return;
            if (clock.ElapsedMilliseconds >= 160) { truncated = true; return; }
            visited++;
            AddRow(child, depth);
            if (rows.Count >= maxElements + 1) { truncated = true; return; }
            if (visited >= maxNodes) { truncated = true; return; }
            if (depth < maxDepth) { Walk(child, depth + 1); if (truncated) return; }
            try { child = walker.GetNextSibling(child); } catch { break; }
        }
    }
    // 有些提供者（Chromium 常见）的子树缓存不完整，回退到强类型逐节点读取，仍受同一访问上限约束。
    static void AddLiveRow(AutomationElement element, int depth)
    {
        try
        {
            var current = element.Current;
            string rawType = current.ControlType == null ? "" : (current.ControlType.ProgrammaticName ?? "");
            if (rawType.StartsWith("ControlType.")) rawType = rawType.Substring(12);
            string name = System.Text.RegularExpressions.Regex.Replace((current.Name ?? "").Trim(), @"\s+", " ");
            if (name.Length == 0 && !interactive.Contains(rawType)) return;
            if (current.IsOffscreen) return;
            Rect rect = current.BoundingRectangle;
            if (Double.IsNaN(rect.Width) || Double.IsInfinity(rect.Width) || Double.IsNaN(rect.Height) || Double.IsInfinity(rect.Height)) return;
            if (rect.Width < 1 || rect.Height < 1) return;
            rows.Add(new WhaleDesktopUiaRow {
                name = name, type = rawType, automationId = (current.AutomationId ?? "").Trim(),
                x = (int)Math.Round(rect.X), y = (int)Math.Round(rect.Y),
                width = (int)Math.Round(rect.Width), height = (int)Math.Round(rect.Height),
                enabled = current.IsEnabled, focused = current.HasKeyboardFocus, depth = depth
            });
        }
        catch { }
    }
    static void WalkLive(AutomationElement parent, int depth)
    {
        if (depth > maxDepth || truncated) return;
        AutomationElement child = null;
        try { child = walker.GetFirstChild(parent); } catch { return; }
        while (child != null)
        {
            if (truncated) return;
            if (clock.ElapsedMilliseconds >= 160) { truncated = true; return; }
            visited++;
            AddLiveRow(child, depth);
            if (rows.Count >= maxElements + 1) { truncated = true; return; }
            if (visited >= maxNodes) { truncated = true; return; }
            if (depth < maxDepth) { WalkLive(child, depth + 1); if (truncated) return; }
            try { child = walker.GetNextSibling(child); } catch { break; }
        }
    }
    public static WhaleDesktopUiaResult Read(long address, int elementLimit, int depthLimit, bool allowCache)
    {
        maxElements = Math.Max(1, Math.Min(300, elementLimit));
        maxDepth = Math.Max(0, Math.Min(20, depthLimit));
        maxNodes = Math.Min(4000, Math.Max(40, maxElements * 3));
        rows = new List<WhaleDesktopUiaRow>();
        visited = 0;
        truncated = false;
        clock.Restart();
        try
        {
            var root = AutomationElement.FromHandle(new IntPtr(address));
            if (root == null) throw new InvalidOperationException("窗口没有 UI Automation 根节点");
            if (allowCache)
            {
                var request = new CacheRequest();
                request.AutomationElementMode = AutomationElementMode.None;
                request.TreeScope = TreeScope.Subtree;
                request.TreeFilter = Condition.TrueCondition;
                walker = TreeWalker.ControlViewWalker;
                request.Add(AutomationElement.NameProperty);
                request.Add(AutomationElement.ControlTypeProperty);
                request.Add(AutomationElement.AutomationIdProperty);
                request.Add(AutomationElement.IsOffscreenProperty);
                request.Add(AutomationElement.BoundingRectangleProperty);
                request.Add(AutomationElement.IsEnabledProperty);
                request.Add(AutomationElement.HasKeyboardFocusProperty);
                var cachedRoot = root.GetUpdatedCache(request);
                Walk(cachedRoot, 0);
            }
            if (visited == 0)
            {
                rows = new List<WhaleDesktopUiaRow>();
                truncated = false;
                walker = TreeWalker.ControlViewWalker;
                WalkLive(root, 0);
            }
            var limited = rows.Count > maxElements ? rows.GetRange(0, maxElements) : rows;
            return new WhaleDesktopUiaResult { ok = true, controls = limited, truncated = truncated || rows.Count > maxElements, visited = visited };
        }
        catch (Exception error)
        {
            return new WhaleDesktopUiaResult { ok = false, error = error.Message, controls = new List<WhaleDesktopUiaRow>(), visited = visited };
        }
    }
}
'@

function Send-WorkerMessage {
    param($value)
    $json = $value | ConvertTo-Json -Depth 8 -Compress
    [Console]::Out.WriteLine($json)
    [Console]::Out.Flush()
}

function Get-WindowMeta {
    param([long]$address)
    $hwnd = [IntPtr]::new($address)
    $processName = ''
    try {
        $procId = [WhaleDesktopNative]::WindowProcessId($hwnd)
        if ($procId -ne 0) { $processName = (Get-Process -Id ([int]$procId) -ErrorAction Stop).ProcessName + '.exe' }
    } catch { }
    return [pscustomobject]@{
        title = [WhaleDesktopNative]::WindowTitle($hwnd)
        class = [WhaleDesktopNative]::WindowClass($hwnd)
        process = $processName
    }
}

function Get-ControlSnapshot {
    param([long]$address, [int]$maxElements, [int]$maxDepth)
    # Chromium/Electron 通常不返回可遍历的缓存子树，直接走强类型实时读取，别白白耗掉预算。
    $windowClass = [WhaleDesktopNative]::WindowClass([IntPtr]::new($address))
    $allowCache = -not ($windowClass -like 'Chrome_WidgetWin*' -or $windowClass -match 'CEF|Electron')
    $result = [WhaleDesktopUiaSnapshot]::Read($address, $maxElements, $maxDepth, $allowCache)
    if (-not $result.ok) { throw ('UI Automation 读取失败：' + $result.error) }
    return [pscustomobject]@{
        ok = $true
        window = Get-WindowMeta $address
        controls = $result.controls
        truncated = [bool]$result.truncated
        visited = $result.visited
        handle = $address
    }
}

# 先把 UIAutomation 的类型、遍历器和进程名查询走热；点击后的 250ms 预算里不再付这次冷启动成本。
try {
    $null = [System.Windows.Automation.AutomationElement]::RootElement.Current
    $null = Get-Process -Id $PID -ErrorAction SilentlyContinue
    $warmHandle = [WhaleDesktopNative]::GetForegroundWindow().ToInt64()
    if ($warmHandle -ne 0) { $null = Get-ControlSnapshot $warmHandle 24 5 }
} catch { }

Send-WorkerMessage @{ ready = $true }
while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line -or $line -eq 'quit') { break }
    $parts = $line.Split([char]9)
    $command = $parts[0]
    # request() 总是在命令参数之后追加请求 id：controls 是 controls|hwnd|maxElements|maxDepth|id，list 是 list|id。
    $id = if ($command -eq 'controls' -and $parts.Length -gt 4) { $parts[4] } elseif ($parts.Length -gt 1) { $parts[1] } else { '' }
    try {
        if ($command -eq 'list') {
            $icons = [WhaleDesktopNative]::ListIcons()
            Send-WorkerMessage @{ id = $id; ok = $true; icons = $icons }
        } elseif ($command -eq 'controls') {
            $payload = Get-ControlSnapshot ([long]$parts[1]) ([int]$parts[2]) ([int]$parts[3])
            $payload | Add-Member -NotePropertyName id -NotePropertyValue $id
            Send-WorkerMessage $payload
        } else {
            throw ('未知命令：' + $command)
        }
    } catch {
        Send-WorkerMessage @{ id = $id; ok = $false; error = [string]$_.Exception.Message }
    }
}
`
