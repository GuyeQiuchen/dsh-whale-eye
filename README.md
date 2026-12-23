# dsh-whale-eye

GitHub 仓库：<https://github.com/GuyeQiuchen/dsh-whale-eye>

> 本 fork 在 0.4.1 上新增了原生分辨率瓦片层（`screen_tile`），0.6.0 加了动作后的主动变化注入，0.7.x 加了模型可主动维护的持久化 playbook、运行时 `whale-eye-fast` skill，以及随截图/瓦片/变化注入附带的 playbook 提醒。

DeepSeek Harness 的屏幕眼手插件：**可投影的截图、指定区域的 OCR 文字加强、前台的控件读取与批次操作、精确的点击、会自动附画面回执的连续动作**。

## 建议

**模型的思维档不要开太高。** 这类活是看一帧、点一下、确认，`reasoningEffort` 开 high 会让每一步先想很久，动作被拖成一个一个慢镜头；开 low 或 medium 反而更顺，错了也多是"多点一下"这种小错，一句提醒就纠回来。只有需要多步规划、判断复杂界面的任务才值得调高。

## 它解决什么

- 截图固定等比缩到 **≤1280×720**，并同时给出**像素投影参数**：任意截图像素 `(imgX, imgY)` 能精确换算到屏幕物理像素 `(x, y)`，反之亦然。
- 点击/拖动接受**两种坐标**：屏幕坐标（`x`/`y`）或截图像标（`imgX`/`imgY`，自动换算），落点误差 ≤1 屏幕像素。
- **图片的文字加强**：`screen_shot` 默认返回截图；传 `ocr:true` 并给出 `ocrRegion`（截图坐标 `imgX/imgY/width/height`）时，只对这块区域做 Windows OCR，返回文字（编号、中心点、矩形，屏幕坐标）。插件负责原生分辨率换算、裁剪和按需放大；不读取控件。
- **原生分辨率瓦片**：`screen_shot` 默认附带瓦片索引；看不清局部时用 `screen_tile` 从原生截图裁剪、放大一块或相邻几块瓦片，返回可直接交给云端视觉模型的图片。
- **动作后 10 秒主动变化注入**：每个动作工具调用后的剩余窗口里，插件继续看屏；窗口内画面变化会自动裁剪变化瓦片，用 `agent.inject` 排进下一次 pre-step。到第 11 秒停止，不更新 `imgX/imgY` 基准。
- **程序性记忆 / playbook**：模型把重复成功的操作压成 2–3 步流程，写进插件持久化的 playbook；`whale-eye-fast` skill 自动列出已记住的流程。下次先查 playbook，匹配条件就直接复用，失败则退回探索。
- **随屏幕结果提醒**：`screen_shot`、`screen_tile` 和主动变化注入的返回里附带一条很短的 playbook 提醒；没有屏幕操作的闲聊回合不注入。
- **操作的控件补充**：`screen_controls` 返回带 U 编号的 UIA 控件；`screen_click` 可以用 `ref` 点控件中心，`screen_act` 按控件名执行批次动作。
- **控件批次**：按前台窗口的 UI Automation 控件一次执行多步（`invoke` / `setValue` / `toggle` / `select` / `expand` / `collapse` / `focus` / `wait`），执行期间采集连续帧，结束后返回一张按步骤标注的过程图；成功回一行状态和过程图，失败给出失败步骤、控件路径、聚焦节点和一张前台截图。
- **动作序列**一次调用执行多步（点击→输入→回车），步间不强制截图；失败即停并报出第几步。
- **动作回执**：`screen_shot` 直接把截图附在结果里；动作工具在备选模式（fallback/default，当前默认）下等 `observeDelayMs` 后取一帧，画面没变时再等 0.8 秒确认一次，仍没变就只回文字；连续模式下附帧网格。模型不用再单独 `read_image`。
- **连续截图**默认 5fps，环形缓冲 12 帧，随时取最近帧（不停止采集）。

## 工具

| 工具 | 作用 |
| --- | --- |
| `screen_shot` | 截主屏一帧；默认缩到 1280×720；不传 `native` 时按当前模式（continuous 关，fallback/default 开），传 `native:true` 时四等分拼完整屏再按 `nativeScale` 压缩（默认 1.5 → 1280×720，坐标乘 scale）；图片直接随结果返回；传 `ocr:true` 时必须给 `ocrRegion`（截图坐标），只识别该区域并返回 OCR 文字，`maxOcrLines` 控制行数，默认 40 |
| `screen_tile` | 按 `screen_shot` 的瓦片索引取原生分辨率放大块；`ids` 给 1 块或相邻几块（最多 6 块），返回图片、屏幕矩形和新的 imgX/imgY 映射；后续 `imgX/imgY` 以这张瓦片为准 |
| `screen_controls` | 读取当前前台窗口的 UI Automation 控件快照；只读，补截图看不清的文字和相邻控件；每行带 U 编号，可给 `screen_click` 的 `ref`；默认最多 300 条、深度 20 |
| `screen_act` | 按控件执行一批 UI Automation 动作（最多 20 步）；结束后回一张过程图（`起始`、各步变化、`结束` / `停在第 N 步`），并直接附图片 |
| `screen_click` | 点击；可用 `ref`（最近一次 `screen_controls` 的控件编号，如 `U1`）或 x/y、imgX/imgY；`count:2` 双击；`window` 先切前台；点后默认自动回执 |
| `screen_move` | 移动鼠标（x/y 或 imgX/imgY）；动作后默认附回执 |
| `screen_drag` | 拖拽（from/to）；动作后默认附回执 |
| `screen_scroll` | 滚轮（deltaY 正数向下，120 一格）；动作后默认附回执 |
| `screen_type` | 输入文本（Unicode 注入，中文直接进）；动作后默认附回执 |
| `screen_key` | 按键（enter/tab/esc/f5...）；动作后默认附回执 |
| `screen_hotkey` | 组合键（["ctrl","s"]）；动作后默认附回执 |
| `screen_sequence` | 多步序列（最多 24 步），步间不截图；跑完默认附回执 |
| `screen_stream_start` | 开始连续截图（默认 5fps / 12 帧缓冲） |
| `screen_stream_stop` | 停止连续截图 |
| `screen_stream_frames` | 取最近 n 帧 |
| `screen_mode` | 查询或切换工作模式：不传只查询；可选 `continuous`（DXGI 连续采集，点后给过程网格）或 `default`（四等分拼接，内部同 `fallback`，当前默认）；切换立即生效 |
| `whale_playbook_list` | 看已记住的 playbook 摘要；重复任务开始前先看 |
| `whale_playbook_get` | 读取一条 playbook 的完整 when、steps、expect、notes 和成功/失败统计 |
| `whale_playbook_save` | 新增或更新一条最短流程；步骤不要写绝对坐标，必须写 when 和验收条件；保存后刷新 skill |
| `whale_playbook_note` | 记录一次实际使用成功或失败，更新统计 |
| `whale_playbook_delete` | 删除过时或持续失败的 playbook |

## 操作规则（插件已经固化的经验）

1. **双击打开**：文件、文件夹、程序用 `count: 2`；选中、切换、点按钮用 `count: 1`。
2. **先看再点**：第一次操作前先 `screen_shot`，之后直接用上一次动作回执里的最新画面；需要重新确认时再 `screen_shot`。按图（1280×720）的**绝对像素**读位置；放大图里的坐标要先除回放大倍率再换算。
3. **目标窗口先到前台**：`screen_click` 传 `window`（标题片段）会自动聚焦；被别的窗口盖住时点击会落到别人身上。
4. **动作后看回执**：动作工具默认会附画面回执；备选模式（fallback/default，当前默认）等 `observeDelayMs`（默认 1 秒）后取一帧，画面没变时再等 0.8 秒确认一次，仍没变就只回文字；连续模式附帧网格。需要更快时可传 `observe:false`，窗口渲染慢时可把配置 `observeDelayMs` 调大。
5. **序列也会回执**：`screen_sequence` 跑完默认附一张画面回执，不用再自己 `screen_shot` 验证；步内要双击就写 `count:2`。
6. **触发动作只点一次**：播放、提交、打开这类，点一次就等反馈；重复点击会误触"播放之后才出现"的按钮（上一集/暂停/悬停控件）。

## 前台控件读取

`screen_controls` 只读取当前前台窗口的 UI Automation 控件，作为截图的语义补充，不改变前台、不点击，也不发现后台应用。

- 返回窗口标题、控件类型、名字、AutomationId（有的话显示为 `id=…`）、屏幕物理像素矩形，以及可用/聚焦状态；按层级缩进
- 每行带 `U1`、`U2` 这样的编号；`screen_click` 的 `ref` 可以直接用这个编号点控件中心。编号只在最近一次 `screen_controls` 后有效，再次读取会覆盖旧编号
- 每次都是新快照，不保留旧控件 ID；前台窗口切走就返回另一个窗口的内容
- 默认最多 300 条、深度 20，可用 `maxElements` / `maxDepth` 调低；这个默认值按浏览器网页的深度放宽（Chrome/Edge 的页面控件通常在深度 10 以下扫不到）
- 读不到控件或超时会明确返回失败文案，继续用 `screen_shot`
- 游戏、自绘界面、没有启用无障碍的窗口可能没有可读控件

## 截图与文字加强（`screen_shot`）

`screen_shot` 默认只返回截图。传 `ocr:true` 时必须同时给出 `ocrRegion`：只收当前截图坐标里的 `imgX`、`imgY`、`width`、`height`；插件把它换算到原生分辨率，裁剪，并在需要时按区域大小自动放大，再交给 Windows OCR。返回的文字只来自这块区域，坐标仍换回屏幕物理像素；OCR 段每行是 `O1. [OCR] "千千阙歌"`、中心点、矩形，默认最多列 40 行，可按 `maxOcrLines` 调高，行按从上到下、从左到右排序。没有 `ocrRegion` 时不会跑 OCR，结果会写“OCR: 未执行”。OCR 不读取控件，也不会因为文字和控件重叠就删掉：文字就是文字，控件就是控件。

限制：

- Windows OCR 需要系统里有对应语言包（当前机器为 `zh-Hans-CN`），识别结果可能有错字、漏字；桌面图标、网页小字、低对比度文字尤其不稳
- 区域外的字不会读；`ocrRegion` 框错、切到文字或范围太小都会漏读。自动放大不是稳定增益：实测小区域放大有时能多认出标签，有时反而丢词
- CEF / Electron / 自绘窗口的内层内容也未必可靠；OCR 只补图片文字，不替代控件树
- OCR 的 O 编号只用来对照文字位置，不参与 `screen_click` 的控件编号；操作控件请先 `screen_controls`，再用 `screen_act` 或 `screen_click({ref})`

## 瓦片放大（`screen_tile`）

全屏截图仍然是 1280×720 的全局视图；瓦片层不改变它，只负责把局部从原生分辨率里取出来放大。默认是 4×3 网格（竖屏 3×4），相邻块重叠约 20%，避免文字、按钮被切在缝上。`screen_shot` 的文本结果会带一行索引：`r1c1` 是左上，行号向下、列号向右。

- 取一块：`screen_tile({ ids: ["r2c2"] })`
- 合并相邻两块：`screen_tile({ ids: ["r2c2", "r2c3"] })`
- 一次取四块形成 2×2：`screen_tile({ ids: ["r2c2","r2c3","r3c2","r3c3"] })`
- 默认把图放大到长边约 1400 像素（可用 `maxDim` 调到 512–2048），从原生截图裁剪，不做 720p 二次放大
- 返回后 `screen_click` 的 `imgX/imgY` 以这张瓦片图为准，也可以用屏幕 `x/y`；再次截图或动作回执会把映射切回全屏/回执图

限制：

- 只在 Windows 上工作；依赖当前屏幕主显示器，不处理多屏拼接
- 每次 `screen_tile` 都会重新抓一帧原生截图，连续多块取图会重复采集；后续可在连续帧模式里做变化瓦片缓存
- 模型路由必须声明支持图片输入；否则只返回文件路径。图片仍受模型单图 token 上限约束，长边 1400 只是插件侧上限，不代表云端不会缩图
- 瓦片是从当前屏幕裁的；界面在请求前已经变化时，拿到的是新画面，需要重新对照全图

## 按控件执行动作

`screen_act` 在一批里按顺序执行 UI Automation 动作，不靠鼠标坐标。步骤支持：

- `invoke`：调用按钮、菜单项等
- `setValue`：写入支持 ValuePattern 的输入框，需要 `value`
- `toggle`：切换复选框
- `select`：选中列表项、标签项
- `expand` / `collapse`：展开或收起
- `focus`：把焦点放到控件（之后可配合 `screen_type`）
- `wait`：等待 `ms` 毫秒，默认 300

目标 `target` 可以组合 `name`（精确匹配，不区分大小写）、`type`（如 `Button`）、`automationId`、`path`（只保证在最近一次快照内有效）和 `nth`（多个匹配时选第几个，从 0 开始）。目标必须唯一；匹配到多个又没给 `nth` 就直接失败，不会替你挑一个。

整批复用一个 PowerShell 进程：开始时按默认上限（最多 300 条、深度 20，可用 `maxElements` / `maxDepth` 调整）读一次控件树，之后只在窗口切到前台、目标找不到或某步失败时重读。每步动作后等 `stepDelayMs`（默认 120ms，`wait` 步骤除外）。成功返回 `控件操作完成：N 步`，并附一张过程图（直接作为图片返回，同时保留路径和格序）。

过程图来自批次执行期间的连续采集：如果没有别的采集在跑，临时开一个 8fps、最多 36 帧的缓冲，批次结束就停掉；已经有连续采集在跑就沿用，不重复启停。每个已完成的步骤只取动作结束到 `stepDelayMs` 结束之间画面变化的一帧；没有可见变化的步骤会跳过；最后一定保留结束（成功）或停住（失败）的那一帧。格子本身不写字，格序（`起始`、`第 N 步`、`结束` / `停在第 N 步`）写在返回文本里。

失败时停在那一步，返回失败步骤、目标、错误、当前窗口、失败控件的路径、当前聚焦控件，以及一张失败后的主屏截图路径。连续帧够时，附的图片仍是这张过程图，最后一格标着「停在第 N 步」；过程图取不到时，才直接附失败后的主屏截图。看画面后用 `screen_controls` 重新定位，再继续剩余步骤。控件 ID 不保存，跨快照会失效；批次进度也不保存。

注意：`screen_controls` 显示的类型来自 UI Automation 自身。WinForms 等旧式应用可能把按钮、输入框都报成 `Pane`，且不支持对应的 Pattern；这类窗口只能按 `name` 定位，或继续用截图和 `screen_click`。自绘界面、游戏、没有启用无障碍的窗口也可能读不到控件。

## 动作回执（图片直接返回）

`screen_shot`、`screen_click`、`screen_move`、`screen_drag`、`screen_scroll`、`screen_type`、`screen_key`、`screen_hotkey`、`screen_sequence` 和 `screen_act` 都支持把画面直接作为图片附在工具结果里，模型不用再单独调用 `read_image`。

- **备选模式（fallback / default，当前默认）**：动作完成后等 `observeDelayMs`（默认 1000ms）再抓一帧；和动作前相比没有变化时再等 800ms 确认一次，仍然没变就只回文字。动作前抓不到帧或取不到动作后的帧时，也退回文字。
- **连续模式（continuous）**：动作结束后取一段帧拼成网格作为回执；用动作前帧和最后一张网格帧比较，没变就只回文字。
- **`screen_act`**：每批固定一张过程图，不受 `observeDelayMs` 和连续模式影响；失败时优先附过程图，取不到过程图才附失败截图。
- **回退**：图片只发给声明 `image` 输入模态的模型路由，并且要宿主提供 `attachments` 服务。路由不支持、服务不可用或查不到路由时，工具只返回文字和文件路径，不附图；`screen_click` 仍会等待并回路径，其余动作也会多给一张截图的路径。这时仍可 `read_image`。
- **主动观察**：动作回执不是结束观察。从工具调用起算 `activeObserveMs`（默认 10000ms），插件在回执后继续看屏，发现变化就生成变化瓦片并 `agent.inject`；`activeObservePollMs` 默认 500ms。这个窗口到点（第 11 秒）停止；下一条动作会先停掉上一条观察。
- **坐标**：备选模式（fallback / default，当前默认）的回执会成为最新一张整屏图，后续 `imgX`/`imgY` 按它换算；连续模式的帧网格是拼图，不是单屏坐标基准，坐标请用 `x`/`y`。
- **代价**：每张图按模型路由计 token（单张最多约 1024 token），动作频繁时上下文会增长更快；等待回执也会让一次动作多花约 1 秒。不需要回执时给动作工具传 `observe:false`。附件会留在 DSH 的附件目录里，不会被插件自动清理。

### 主动变化注入的边界

- 注入走 DSH 的 `agent.inject`，排到下一次 pre-step；模型正在推理时不会打断当前回答，空闲时也不会单独唤醒。
- 同一观察窗口里，如果上一条注入还在 inbox 里、没被模型取走，就替换成最新变化，不排一长串旧图。
- 变化很大时改发一张当前全屏（720p）；小范围变化才发原生分辨率瓦片。
- 主动注入不会改 `last`，所以它不能直接作为 `screen_click` 的 `imgX/imgY` 基准。继续操作请用 `x/y` 屏幕坐标，或先 `screen_shot` / `screen_tile` 刷新基准。
- 它依赖 `exec.agent.inject` 和入队消息；若宿主版本没有这个接口，观察窗口不会启动。

## Playbook 与 whale-eye-fast skill

0.7.x 把“模型主动维护 skill”做成了**持久化 playbook + 动态运行时 skill + 每回合提醒**。它不是自动执行器：插件负责保存、列出、统计、刷新 skill 和主动提醒；模型负责在任务中决定何时复用、何时更新。

流程：

1. 重复任务开始前调用 `whale_playbook_list`，有匹配的用 `whale_playbook_get` 读完整步骤；
2. 用 `when` 核对当前窗口/标题/文本/文件状态，匹配才照做；
3. 第一次没有 playbook 就正常探索，成功后用 `whale_playbook_save` 压成更短流程；
4. 找到了更短路径（例如 5 步变 2 步）就更新同一条；
5. 实际用过后用 `whale_playbook_note` 记成功/失败；持续失败就删除或重写；
6. 每次保存/统计后，插件会重新注册 `whale-eye-fast` skill；新对话或重新加载 skill 时能看到最新列表。

提醒现在随屏幕结果附带，而不是在每个新用户回合注入：模型调用 `screen_shot`、`screen_tile`，或插件发出主动变化注入时，结果末尾会出现一行提示，列出最多 3 个已有 playbook 名称，并提醒先查 `whale_playbook_list`。普通闲聊/没有屏幕操作的回合不会出现。配置项 `playbookReminder` 默认 `true`，可关闭。

存储位置：默认 `$DSH_HOME/whale-eye/playbooks/playbooks.json`；没有 `DSH_HOME` 时用 `~/.dsh/whale-eye/playbooks/playbooks.json`。可用配置 `playbookDir` 覆盖。

边界：

- skill 是提醒和协议，不是强制；模型仍可能不遵守；
- playbook 里不应写绝对坐标，应该写语义目标和 `when`；
- 修改 `steps` 或 `when` 会把成功/失败统计重置，旧统计不再适用于新流程；
- 只靠 list 的摘要不要直接执行，要 `whale_playbook_get`；
- 当前还没有自动按 playbook 执行动作的 runner；本版只做记忆、匹配提醒和维护。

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

- 自动化测试：在仓库根目录运行 `node --test`（59 条，覆盖控件读取、格式化与动作参数，网格与帧差，OCR 文本解析与区域换算，坐标映射，采集模式，过程帧选择，以及动作回执和图片路由；其中 1 条 Windows 采集模式测试需在 Windows 上运行）
- 新增模块：原生瓦片、动作后主动变化注入和 playbook 已在本机实际加载，并通过网易云音乐搜索、播放与切换验证；本仓库当前尚未补它们的自动化测试，原 fork 的 74 条测试未随包提供
- M2 截图验证：曾用本地临时脚本测试 1280×720、5 个位置误差 ≤1px
- M3 动作验证：曾用本地临时脚本测试单步点击、三步序列和 5fps 帧间隔
- M3 GUI 实测：曾用本地临时脚本点下拉、拖动窗口并核对位移
- 后三项的临时脚本没有随源码提交；仓库里保留的是可重跑的 59 条自动化测试
- `screen_controls` 实测：Edge 默认（300 条、深度 20）可读到工具栏、地址栏和网页控件（B站个人空间 78 条，含头像链接、投稿、动态、视频）；网易云音乐（CEF）只暴露一个 `Chrome Legacy Window`；这台机器上的 Windows 11 记事本只暴露两个无名 Pane，读不到编辑区，会明确返回“未读到可用控件”；返回的 U 编号可按会话交给 `screen_click` 的 `ref`
- `screen_act` 实测：用临时 WPF 窗口验证同批 `setValue` → `invoke` → `toggle` 三步成功（输入值随按钮点击写进窗口标题 `WPF Test: hello`，按钮文本变成 `Submitted`）；目标不存在时返回失败步骤、当前聚焦控件路径和一张界面截图；在 Edge 地址栏上验证 `focus` → `setValue` 两步后按回车进入 B站个人空间
- `screen_act` 过程图实测：临时 WPF 三步成功批次返回四格过程图，格序 `起始 → 第1步 → 第2步 → 结束`，输入框写入和按钮提交在对应步骤里，最后的复选框状态在结束帧里；很小的界面变化可能被步骤筛选跳过，但结束帧始终保留
- 区域 OCR 实测：在原生 1920×1080 截图上裁剪助手段落区域（855×150）后，Windows OCR 返回 3 行，只有“窗口”→“窗囗”一处错字；返回的屏幕坐标与裁剪前一致。1280×720 截图上的区域换算、自动放大（3x）和 `screen_shot` 的“未执行（缺区域/越界）”路径也分别跑通
- 工具 schema：上游 15 个工具、`screen_tile` 和 5 个 playbook 工具共 21 个均通过本地 schema 加载检查；已在本机 DSH/Windows 中实际加载，并完成网易云音乐的搜索与播放。`node --test` 在本机 Windows 上跑通 59 条
- 控件编号点击实测：临时 WPF 窗口中 `screen_controls` 读到 `Submit` 按钮编号 `U2`，`screen_click({ref:"U2", observe:false})` 点中按钮中心，窗口标题从 `Whale Eye WPF Test` 变成 `WPF Test: initial`

## 已知限制

- 只支持主屏，多显示器后续再补
- GDI 截图（备选模式，当前默认）对 GPU 独占全屏窗口可能截不到；连续模式走 DXGI，不可用时自动回退到 GDI（fallback）
- 只读取前台窗口的 UI Automation 控件快照，不覆盖自绘界面、后台窗口；`screen_act` 仍不支持按控件 ID 直接操作，`screen_controls` 的 U 编号只能给 `screen_click` 按控件中心点击
- 部分 WinUI 应用（例如这台机器上的 Windows 11 记事本）不暴露子控件，只能读到无名容器；读不到时继续用截图
- `screen_act` 只支持上面列出的动作，需要控件暴露对应的 UI Automation Pattern；WinForms 等旧式应用可能只暴露 `Pane` 且没有可用的 Pattern，这时按 `name` 也做不了动作，改用截图和 `screen_click`。批次不保存控件 ID 和进度，也不直接做键盘输入（可先 `focus` 再用 `screen_type`）
- 过程图是整屏连续采样，不按目标窗口裁剪；被其他窗口盖住、后台界面自己在动时，这些画面也会进入格子。过程缓冲最多 36 帧（8fps 约 4.5 秒），批次更长时前面的过程帧会被挤掉，只保留起始兜底帧和后面的帧
- 动作回执的“有没有变化”按整屏 256×144 指纹比较（约两个指纹像素的阈值）。后台时钟、光标闪烁、其他窗口动画可能被当成变化，这时即使操作本身没有影响界面也会附图；反过来，特别小的像素变化也可能被跳过
- 回执图片会留在 DSH 的附件存储里，不会自动清理；动作工具默认等待回执会让长序列的总耗时增加。纯文本模型路由只能拿到路径，无法直接看图
- `screen_shot` 的 OCR 只读 `ocrRegion` 指定的区域，现在没有全屏 OCR；区域框错、切到文字或范围太小时会漏读，识别结果仍可能带错字，不能当作控件树。`maxOcrLines` 截断后目标可能不在列表里，可调高再读
- `screen_controls` 的 U 编号只在最近一次读取后到下一次 `screen_controls` 前有效；点击前只校验前台窗口标题，同一窗口内滚动、展开菜单或局部重绘导致标题没变时检测不到，仍可能点到旧位置。画面变了就重新 `screen_controls`

## 许可

MIT
