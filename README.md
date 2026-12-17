# dsh-whale-eye

GitHub 仓库：<https://github.com/GuyeQiuchen/dsh-whale-eye>

DeepSeek Harness 的屏幕眼手插件：**可投影的截图、前台窗口控件读取、精确的点击、可连续的动作**。

## 建议

**模型的思维档不要开太高。** 这类活是看一帧、点一下、确认，`reasoningEffort` 开 high 会让每一步先想很久，动作被拖成一个一个慢镜头；开 low 或 medium 反而更顺，错了也多是"多点一下"这种小错，一句提醒就纠回来。只有需要多步规划、判断复杂界面的任务才值得调高。

## 它解决什么

- 截图固定等比缩到 **≤1280×720**，并同时给出**像素投影参数**：任意截图像素 `(imgX, imgY)` 能精确换算到屏幕物理像素 `(x, y)`，反之亦然。
- 点击/拖动接受**两种坐标**：屏幕坐标（`x`/`y`）或截图像标（`imgX`/`imgY`，自动换算），落点误差 ≤1 屏幕像素。
- **动作序列**一次调用执行多步（点击→输入→回车），步间不强制截图；失败即停并报出第几步。
- **连续截图**默认 5fps，环形缓冲 12 帧，随时取最近帧（不停止采集）。

## 工具

| 工具 | 作用 |
| --- | --- |
| `screen_shot` | 截主屏一帧；默认缩到 1280×720；`native:true` 四等分拼完整屏再按 `nativeScale` 压缩（默认 1.5 → 1280×720，坐标乘 scale） |
| `screen_controls` | 读取当前前台窗口的 UI Automation 控件快照；只读，补截图看不清的文字和相邻控件；默认最多 120 条、深度 10 |
| `screen_click` | 点击（x/y 或 imgX/imgY）；`count:2` 双击；`window` 先切前台；点后默认自动截图 |
| `screen_move` | 移动鼠标（x/y 或 imgX/imgY） |
| `screen_drag` | 拖拽（from/to） |
| `screen_scroll` | 滚轮（deltaY 正数向下，120 一格） |
| `screen_type` | 输入文本（Unicode 注入，中文直接进） |
| `screen_key` | 按键（enter/tab/esc/f5...） |
| `screen_hotkey` | 组合键（["ctrl","s"]） |
| `screen_sequence` | 多步序列（最多 24 步），步间不截图 |
| `screen_stream_start` | 开始连续截图（默认 5fps / 12 帧缓冲） |
| `screen_stream_stop` | 停止连续截图 |
| `screen_stream_frames` | 取最近 n 帧 |

## 操作规则（插件已经固化的经验）

1. **双击打开**：文件、文件夹、程序用 `count: 2`；选中、切换、点按钮用 `count: 1`。
2. **先看再点**：动作前先 `screen_shot`，按这张图（1280×720）的**绝对像素**读位置；放大图里的坐标要先除回放大倍率再换算。
3. **目标窗口先到前台**：`screen_click` 传 `window`（标题片段）会自动聚焦；被别的窗口盖住时点击会落到别人身上。
4. **点后验证**：`screen_click` 默认点后 1 秒再自动截图（`observe:false` 关掉，窗口渲染慢的程序可把配置 `observeDelayMs` 调大），画面没变会自动再等 0.8 秒重截一次，用返回的路径确认这一步生效。
5. **序列不截图**：`screen_sequence` 跑完自己 `screen_shot` 验证；步内要双击就写 `count:2`。
6. **触发动作只点一次**：播放、提交、打开这类，点一次就等反馈；重复点击会误触"播放之后才出现"的按钮（上一集/暂停/悬停控件）。

## 前台控件读取

`screen_controls` 只读取当前前台窗口的 UI Automation 控件，作为截图的语义补充，不改变前台、不点击，也不发现后台应用。

- 返回窗口标题、控件类型、名字、屏幕物理像素矩形，以及可用/聚焦状态；按层级缩进
- 每次都是新快照，不保留控件 ID；前台窗口切走就返回另一个窗口的内容
- 默认最多 120 条、深度 10，可用 `maxElements` / `maxDepth` 调整
- 读不到控件或超时会明确返回失败文案，继续用 `screen_shot`
- 游戏、自绘界面、没有启用无障碍的窗口可能没有可读控件

## 坐标与投影

截图尺寸选择：等比缩放，长边 ≤1280、短边 ≤720。

- 1920×1080 → 1280×720（scale 1.5）
- 2560×1440 → 1280×720（scale 2）
- 1366×768 → 1280×720（约 1.067）

映射公式（`src/mapping.js`，带单元测试）：

```
sx = screen.x + round(ix * scaleX + (scaleX - 1) / 2)
sy = screen.y + round(iy * scaleY + (scaleY - 1) / 2)
ix = floor((sx - screen.x) / scaleX)
iy = floor((sy - screen.y) / scaleY)
```

## 安装

```bash
# 在 profile 里 link
dsh plugin add link:/path/to/dsh-whale-eye
```

依赖 `koffi`（win32 调用）。需要 Node >= 22.16。

## 验证方法与证据

- 自动化测试：在仓库根目录运行 `node --test`（28 条，覆盖网格、坐标映射、采集模式和控件列表格式化）
- M2 截图验证：曾用本地临时脚本测试 1280×720、5 个位置误差 ≤1px
- M3 动作验证：曾用本地临时脚本测试单步点击、三步序列和 5fps 帧间隔
- M3 GUI 实测：曾用本地临时脚本点下拉、拖动窗口并核对位移
- 后三项的临时脚本没有随源码提交；仓库里保留的是可重跑的 28 条自动化测试
- `screen_controls` 实测：Edge 可读到工具栏、按钮和地址栏等控件；这台机器上的 Windows 11 记事本只暴露两个无名 Pane，读不到编辑区，会明确返回“未读到可用控件”

## 已知限制

- 只支持主屏，多显示器后续再补
- GDI 截图对 GPU 独占全屏窗口可能截不到（后续可加 DXGI 后端切换）
- 只读取前台窗口的 UI Automation 控件快照，不覆盖自绘界面、后台窗口，也不支持按控件 ID 直接操作
- 部分 WinUI 应用（例如这台机器上的 Windows 11 记事本）不暴露子控件，只能读到无名容器；读不到时继续用截图

## 许可

MIT
