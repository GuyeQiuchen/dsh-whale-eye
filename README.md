# dsh-whale-eye

GitHub 仓库：<https://github.com/GuyeQiuchen/dsh-whale-eye>

> 本 fork 在 0.4.1 上新增了原生分辨率瓦片层，0.6.0 加了动作后的主动变化注入，0.7.x 加了模型可主动维护的持久化 playbook、运行时 `whale-eye-fast` skill、随屏幕结果附带的 playbook 提醒，以及 0.7.1-OB 的异步下一步预测（实验性）；0.7.1-OC 增加了人手化鼠标轨迹、平滑滚动和只执行低风险准备的 playbook prep；0.7.1-OD 把全部底层动作收进唯一的 `whale` 工具；0.7.1-OE 进一步改为**高层意图引擎**：模型只选 observe/click/type/key/scroll/drag/stream/playbook/advanced，找目标、滚到可见、移动鼠标和组合执行由插件内部完成，23 个底层动作退到 `advanced` 应急入口；0.7.1-OF 为代码优化版（缺陷修复、边界与安全加固、回归测试），接口保持不变；0.7.1-OG 精简动作回执：成功默认只回一句“已执行”、不等待不截图，只有显式 `observe:true` 才附结果图，并默认开启动作后的变化瓦片注入（`activeObserveMs:10000`）。

DeepSeek Harness 的屏幕眼手插件：**可投影的截图、指定区域的 OCR 文字加强、前台的控件读取与批次操作、精确的点击、动作只回一句“已执行”并由变化瓦片持续注入的连续动作**。

## 建议

**模型的思维档不要开太高。** 这类活是看一帧、点一下、确认，`reasoningEffort` 开 high 会让每一步先想很久，动作被拖成一个一个慢镜头；开 low 或 medium 反而更顺，错了也多是"多点一下"这种小错，一句提醒就纠回来。只有需要多步规划、判断复杂界面的任务才值得调高。

## 它解决什么

- 截图固定等比缩到 **≤1280×720**，并同时给出**像素投影参数**：任意截图像素 `(imgX, imgY)` 能精确换算到屏幕物理像素 `(x, y)`，反之亦然。
- 点击/拖动接受**两种坐标**：屏幕坐标（`x`/`y`）或截图像标（`imgX`/`imgY`，自动换算），落点误差 ≤1 屏幕像素。
- **图片的文字加强**：`observe` 默认返回截图；传 `ocr:true` 并给出 `ocrRegion`（截图坐标 `imgX/imgY/width/height`）时，只对这块区域做 Windows OCR，返回文字（编号、中心点、矩形，屏幕坐标）。插件负责原生分辨率换算、裁剪和按需放大；不读取控件。
- **原生分辨率瓦片**：`observe` 默认附带瓦片索引；看不清局部时在 `observe` 里传 `tileIds:["r2c2"]`，从原生截图裁剪、放大一块或相邻几块瓦片，返回可直接交给云端视觉模型的图片。
- **动作默认只回一句“已执行”**：`click`、`type`、`key`、`scroll`、`drag` 等动作成功后不等待、不截图，只回文本；只有显式传 `observe:true` 才按 `observeDelayMs` 取结果图。动作后默认继续观察 10 秒（`activeObserveMs:10000`），画面有变化时由插件主动注入变化瓦片或全屏图；设为 `0` 可关闭注入。
- **异步下一步预测（实验性）**：动作可选传 `purpose` 和 `expect`。插件执行当前动作时，会在后台用同一模型路由预测一个低风险下一步；当前动作通过 `expect` 验收后，自动执行预测到的下一步，直到没有预测、超时、验收失败或安全策略拒绝。预测使用最低 reasoning effort；需要图片输入路由。默认最多 4 步（含当前动作），可用 `asyncLookahead:false` 关闭。
- **程序性记忆 / playbook**：模型把重复成功的操作压成 2–3 步流程，写进插件持久化的 playbook；`whale-eye-fast` skill 自动列出已记住的流程。下次先查 playbook，匹配条件就直接复用，失败则退回探索。
- **随屏幕结果提醒**：`observe` 和主动变化注入的返回里附带一条很短的 playbook 提醒；没有屏幕操作的闲聊回合不注入。
- **操作的控件补充**：`observe({controls:true})` 返回带 U 编号的 UIA 控件；`click` 可以用 `ref` 点控件中心；按控件名执行批次动作在 `advanced` 的 `screen_act` 里。
- **控件批次**：按前台窗口的 UI Automation 控件一次执行多步（`invoke` / `setValue` / `toggle` / `select` / `expand` / `collapse` / `focus` / `wait`）；成功后默认只回一行状态，显式 `observe:true` 才采集连续帧并返回按步骤标注的过程图；失败给出失败步骤、控件路径、聚焦节点和当前画面路径，`observe:true` 时附过程图或现场截图。
- **动作序列**一次调用执行多步（点击→输入→回车），步间不强制截图；失败即停并报出第几步。
- **动作回执**：`observe` 直接把截图附在结果里；动作意图成功后只回一句“已执行”，不等待、不截图；显式 `observe:true` 才取结果图（备选模式单帧，连续模式帧网格）；动作后默认继续观察 10 秒并主动注入变化瓦片/全屏图。模型不用再单独 `read_image`。
- **连续截图**默认 5fps，环形缓冲 12 帧，随时取最近帧（不停止采集）。

## 唯一工具：`whale`

模型只看到 `whale` 一个工具，用 `action` 选择**高层意图**，参数放在 `args`（也可以平铺）。模型不需要知道底层有 23 个动作。

```js
whale({ action: "observe", args: {} })
whale({ action: "click", args: { target: { text: "继续" }, expect: { resultOk: true } } })
whale({ action: "type", args: { text: "你好", target: { text: "搜索框" } } })
whale({ action: "playbook", args: { op: "get", name: "save-image" } })
whale({ action: "help", args: { name: "click" } })
```

| action | 作用 |
| --- | --- |
| `observe` | 看当前屏幕：默认截图；`controls:true` 同时附前台 UIA 控件；`tileIds` 取原生分辨率放大块；`ocr:true` + `ocrRegion` 做区域 OCR（不能和 tileIds 同时用） |
| `click` | 高层点击：`target` 按可见文字找目标（默认隐藏滚动查找）、`ref` 点最近一次观测的控件中心，或 x/y、imgX/imgY；插件内部负责滚动、平滑移动、点击和回执 |
| `type` | 输入文本；给了 `target/ref/坐标` 时先自动点击聚焦，确认聚焦成功后输入，聚焦失败就停 |
| `key` | 按键；`keys:["enter"]` 是单键，`keys:["ctrl","s"]` 是组合键 |
| `scroll` | 在指定位置平滑滚动；`deltaY` 正数向下，120 为一格 |
| `drag` | 从起点拖到终点，支持屏幕坐标或截图像素坐标 |
| `stream` | 连续采集：`op:"start"/"stop"/"frames"/"mode"` |
| `playbook` | 程序性 playbook：`op:"list"/"get"/"save"/"note"/"delete"/"apply"`；apply 只执行低风险 prep |
| `advanced` | 应急入口：`{name:"screen_tile", args:{...}}` 调用任意底层动作；不传 `name` 时列出 23 个底层动作 |
| `help` | 查高层意图或底层动作的完整参数：`{name:"click"}`、`{name:"screen_shot"}` |

动作成功后只回一句 `已执行`；底层失败或聚焦失败保留 `[意图] 结果: 失败` 和详细原因；带 `expect` 时保留验收结果（如 `已执行，expect 通过`）和异步预测尾注。`expect` 仍会触发原有的后台异步下一步预测。

底层应急动作 `screen_*` 和 `whale_playbook_*` 仍然完整保留，但**不再是顶层 action**：正常桌面任务不要用它们，只有高层意图覆盖不到时走 `advanced`。部分底层动作的说明文字里仍会出现旧名字；它们是高级层的名字，不代表顶层可调。

## 操作规则（插件已经固化的经验）

1. **双击打开**：文件、文件夹、程序给 `click` 传 `count: 2`；选中、切换、点按钮用默认 `count: 1`。
2. **先看再点**：第一次操作前先 `observe`；动作成功后只回“已执行”，画面有变化时插件会主动注入变化瓦片（局部图不是全屏基准）。需要重新确认整屏或使用 `imgX/imgY` 时先 `observe`；按图（1280×720）的**绝对像素**读位置，放大图里的坐标要先除回放大倍率再换算。
3. **目标窗口先到前台**：`click` 传 `window`（标题片段）会自动聚焦；被别的窗口盖住时点击会落到别人身上。
4. **动作后看变化瓦片**：默认不等待、不附回执图，动作后继续观察 `activeObserveMs`（默认 10 秒），轮询间隔 `activeObservePollMs`（默认 500ms），有变化就注入变化瓦片或全屏图。只有显式 `observe:true` 才取结果图（备选模式单帧，连续模式帧网格），此时才使用 `observeDelayMs`。显式 `observe:false` 同时关闭结果图和动作后的主动观察；纯文本模型路由只在 `observe:true` 时回退为截图路径。
5. **序列也会回执**：底层 `screen_sequence`（通过 `advanced`）成功后也只回文本；显式 `observe:true` 才附图；正常连续动作优先用 `click`、`type`、`key` 加 `expect`，不要每次都退回底层。
6. **触发动作只点一次**：播放、提交、打开这类，点一次就等反馈；重复点击会误触"播放之后才出现"的按钮（上一集/暂停/悬停控件）。

## 前台控件读取

`observe({controls:true})`（底层 `screen_controls`）只读取当前前台窗口的 UI Automation 控件，作为截图的语义补充，不改变前台、不点击，也不发现后台应用。

- 返回窗口标题、控件类型、名字、AutomationId（有的话显示为 `id=…`）、屏幕物理像素矩形，以及可用/聚焦状态；按层级缩进
- 每行带 `U1`、`U2` 这样的编号；`click` 的 `ref` 可以直接用这个编号点控件中心。编号只在最近一次 `observe({controls:true})` 后有效，再次读取会覆盖旧编号
- 每次都是新快照，不保留旧控件 ID；前台窗口切走就返回另一个窗口的内容
- 默认最多 300 条、深度 20，可用 `maxElements` / `maxDepth` 调低；这个默认值按浏览器网页的深度放宽（Chrome/Edge 的页面控件通常在深度 10 以下扫不到）
- 读不到控件或超时会明确返回失败文案，继续用 `observe` 截图
- 游戏、自绘界面、没有启用无障碍的窗口可能没有可读控件

## 截图与文字加强（`observe`）

`observe` 默认只返回截图。传 `ocr:true` 时必须同时给出 `ocrRegion`：只收当前截图坐标里的 `imgX`、`imgY`、`width`、`height`；插件把它换算到原生分辨率，裁剪，并在需要时按区域大小自动放大，再交给 Windows OCR。返回的文字只来自这块区域，坐标仍换回屏幕物理像素；OCR 段每行是 `O1. [OCR] "千千阙歌"`、中心点、矩形，默认最多列 40 行，可按 `maxOcrLines` 调高，行按从上到下、从左到右排序。没有 `ocrRegion` 时不会跑 OCR，结果会写“OCR: 未执行”。OCR 不读取控件，也不会因为文字和控件重叠就删掉：文字就是文字，控件就是控件。

限制：

- Windows OCR 需要系统里有对应语言包（当前机器为 `zh-Hans-CN`），识别结果可能有错字、漏字；桌面图标、网页小字、低对比度文字尤其不稳
- 区域外的字不会读；`ocrRegion` 框错、切到文字或范围太小都会漏读。自动放大不是稳定增益：实测小区域放大有时能多认出标签，有时反而丢词
- CEF / Electron / 自绘窗口的内层内容也未必可靠；OCR 只补图片文字，不替代控件树
- OCR 的 O 编号只用来对照文字位置，不参与控件编号；操作控件请先 `observe({controls:true})`，再用 `click({ref})`；按控件批量操作走 `advanced` 的 `screen_act`

## 瓦片放大（`observe.tileIds`）

全屏截图仍然是 1280×720 的全局视图；瓦片层不改变它，只负责把局部从原生分辨率里取出来放大。默认是 4×3 网格（竖屏 3×4），相邻块重叠约 20%，避免文字、按钮被切在缝上。`observe` 截图的文本结果会带一行索引：`r1c1` 是左上，行号向下、列号向右。

- 取一块：`whale({ action: "observe", args: { tileIds: ["r2c2"] } })`
- 合并相邻两块：`whale({ action: "observe", args: { tileIds: ["r2c2", "r2c3"] } })`
- 一次取四块形成 2×2：`whale({ action: "observe", args: { tileIds: ["r2c2","r2c3","r3c2","r3c3"] } })`
- 默认把图放大到长边约 1400 像素（可用 `maxDim` 调到 512–2048），从原生截图裁剪，不做 720p 二次放大
- 返回后 `click` 的 `imgX/imgY` 以这张瓦片图为准，也可以用屏幕 `x/y`；再次截图或显式 `observe:true` 的整屏结果图会把映射切回全屏

限制：

- 只在 Windows 上工作；依赖当前屏幕主显示器，不处理多屏拼接
- 每次取瓦片都会重新抓一帧原生截图，连续多块取图会重复采集；后续可在连续帧模式里做变化瓦片缓存
- 模型路由必须声明支持图片输入；否则只返回文件路径。图片仍受模型单图 token 上限约束，长边 1400 只是插件侧上限，不代表云端不会缩图
- 瓦片是从当前屏幕裁的；界面在请求前已经变化时，拿到的是新画面，需要重新对照全图

## 按控件执行动作（advanced `screen_act`）

`advanced` 里的 `screen_act` 在一批里按顺序执行 UI Automation 动作，不靠鼠标坐标。正常点击控件用 `click({ref})`，批量操作才走这里。步骤支持：

- `invoke`：调用按钮、菜单项等
- `setValue`：写入支持 ValuePattern 的输入框，需要 `value`
- `toggle`：切换复选框
- `select`：选中列表项、标签项
- `expand` / `collapse`：展开或收起
- `focus`：把焦点放到控件（之后可配合 `type`）
- `wait`：等待 `ms` 毫秒，默认 300

目标 `target` 可以组合 `name`（精确匹配，不区分大小写）、`type`（如 `Button`）、`automationId`、`path`（只保证在最近一次快照内有效）和 `nth`（多个匹配时选第几个，从 0 开始）。目标必须唯一；匹配到多个又没给 `nth` 就直接失败，不会替你挑一个。

整批复用一个 PowerShell 进程：开始时按默认上限（最多 300 条、深度 20，可用 `maxElements` / `maxDepth` 调整）读一次控件树，之后只在窗口切到前台、目标找不到或某步失败时重读。每步动作后等 `stepDelayMs`（默认 120ms，`wait` 步骤除外）。成功默认只返回 `控件操作完成：N 步`；显式 `observe:true` 时才采集连续帧并附一张过程图（直接作为图片返回，同时保留路径和格序）。

过程图来自批次执行期间的连续采集：如果没有别的采集在跑，临时开一个 8fps、最多 36 帧的缓冲，批次结束就停掉；已经有连续采集在跑就沿用，不重复启停。每个已完成的步骤只取动作结束到 `stepDelayMs` 结束之间画面变化的一帧；没有可见变化的步骤会跳过；最后一定保留结束（成功）或停住（失败）的那一帧。格子本身不写字，格序（`起始`、`第 N 步`、`结束` / `停在第 N 步`）写在返回文本里。

失败时停在那一步，返回失败步骤、目标、错误、当前窗口、失败控件的路径、当前聚焦控件，以及当前画面路径。显式 `observe:true` 且有连续帧时附过程图，最后一格标着「停在第 N 步」；没有过程图时才直接附失败后的主屏截图。未传 `observe:true` 时只回文本。看画面后用 `observe({controls:true})` 重新定位，再继续剩余步骤。控件 ID 不保存，跨快照会失效；批次进度也不保存。

注意：`observe({controls:true})` 显示的类型来自 UI Automation 自身。WinForms 等旧式应用可能把按钮、输入框都报成 `Pane`，且不支持对应的 Pattern；这类窗口只能按 `name` 定位，或继续用截图和 `click`。自绘界面、游戏、没有启用无障碍的窗口也可能读不到控件。

## 动作回执（默认文本一句，变化由瓦片注入）

动作意图成功后默认只回一句 `已执行`，不等待、不截图、不附图片；显式传 `observe:true` 才取结果图。`observe` 作为主动看屏入口仍然直接返回截图/瓦片图片。模型不用再单独调用 `read_image`。

- **显式 `observe:true` 的备选模式（fallback / default，当前默认）**：动作完成后等 `observeDelayMs`（默认 1000ms）再抓一帧；和动作前相比没有变化时再等 800ms 确认一次，仍然没变就只回文本。动作前抓不到帧或取不到动作后的帧时，也退回文本。
- **显式 `observe:true` 的连续模式（continuous）**：动作结束后取一段帧拼成网格作为结果图；用动作前帧和最后一张网格帧比较，没变就只回文本。
- **`advanced` 的 `screen_act`**：成功后默认只回一行状态；显式 `observe:true` 才起连续采集并附过程图。失败时保留失败步骤、控件路径、聚焦节点和当前画面路径，`observe:true` 时附过程图，取不到过程图才附失败截图。
- **回退**：`observe:true` 时图片只发给声明 `image` 输入模态的模型路由，并且要宿主提供 `attachments` 服务；路由不支持、服务不可用或查不到路由时，工具只返回文本和 `截图: 路径`。这时仍可 `read_image`。
- **主动观察（默认开启）**：`activeObserveMs` 默认为 `10000`；动作后（显式 `observe:false` 除外）插件会以动作前画面为基线继续看屏，轮询间隔 `activeObservePollMs` 默认 500ms；有变化时生成变化瓦片（大范围变化发全屏）并通过 `agent.inject` 注入。窗口到点停止；下一条动作会先停掉上一条观察。设为 `0` 关闭。
- **坐标**：默认文本回执不会刷新 `imgX`/`imgY` 的整屏基准；主动注入的瓦片也不是全屏基准。继续操作请用屏幕 `x/y`，或先 `observe`（可带 `tileIds`）再用 `imgX/imgY`。显式 `observe:true` 且附图时，该整屏结果图会成为新的基准；连续模式的帧网格不是单屏坐标基准。
- **代价**：默认动作回执不再有图片/等待开销；主动观察会在观察窗口内每 500ms 抓帧并在有变化时注入图片（每张图按模型路由计 token，单张最多约 1024 token）。附件会留在 DSH 的附件目录里，不会被插件自动清理。

### 主动变化注入的边界（默认开启）

- 注入走 DSH 的 `agent.inject`，排到下一次 pre-step；模型正在推理时不会打断当前回答，空闲时也不会单独唤醒。
- 同一观察窗口里，如果上一条注入还在 inbox 里、没被模型取走，就替换成最新变化，不排一长串旧图。
- 变化很大时改发一张当前全屏（720p）；小范围变化才发原生分辨率瓦片。
- 主动注入不会改 `last`，所以它不能直接作为 `click` 的 `imgX/imgY` 基准。继续操作请用 `x/y` 屏幕坐标，或先 `observe`（可带 `tileIds`）刷新基准。
- 它依赖 `exec.agent.inject` 和入队消息；若宿主版本没有这个接口，观察窗口不会启动。

## 异步下一步预测（实验性）

顶层 `click`、`key`、`scroll`、`drag`、`type` 支持两个可选字段；`advanced` 里对应的底层动作也保留同样的字段：

- `purpose`：这一步的意图，预测点击和防止误操作时会用到；
- `expect`：动作成功后的验收条件。支持 `resultOk`、`regionChanged` / `regionUnchanged`、`textVisible` / `textGone`、`windowTitle`、`fileExists` / `fileChanged`，以及 `all` / `any` / `not`。

传入 `expect` 后，插件会在当前动作执行的同时后台预测下一步。当前动作验收通过后，预测到的低风险动作会被执行；每执行一步再启动下一步预测，直到没有下一步、预测超时、验收失败或安全策略拒绝。工具结果会说明实际执行了哪些预测步骤。

安全限制：预测动作默认只允许滚动、移动、安全导航键，以及写了安全 `purpose` 的左键单击；输入、拖拽、组合键、序列、控件动作和高风险意图会被拒绝。预测坐标在动作后会检查目标区域是否发生明显变化；变化太大就丢弃，不点击旧坐标。

限制：预测需要当前路由支持图片输入；不支持时会直接退回普通单步动作。它会多调用一次模型，默认用最低 reasoning effort 和 800 output tokens。当前只接入直接输入类动作；`advanced` 的 `screen_sequence`、`screen_act`，以及 `type` 里的前置聚焦步骤不会启动预测。OCR 验收使用当前 720p 画面；画面小字可能识别不到，这种情况会保守地判定验收失败。

## Playbook 与 whale-eye-fast skill

0.7.x 把“模型主动维护 skill”做成了**持久化 playbook + 动态运行时 skill + 随屏幕结果的提醒**。插件负责保存、列出、统计、刷新 skill 和主动提醒；模型负责在任务中决定何时复用、何时更新。0.7.1-OC 起，playbook 还可以带一个受限的 `prep` 准备段，由模型调用 `whale({action:"playbook", args:{op:"apply", name:"..."}})` 执行——但它只能滚动、找可见文字和移动鼠标，不能点击或输入。

流程：

1. 重复任务开始前用 `whale({action:"playbook", args:{op:"list"}})` 看摘要，有匹配的用 `op:"get"` 读完整步骤；
2. 用 `when` 核对当前窗口/标题/文本/文件状态，匹配才照做；
3. 第一次没有 playbook 就正常探索，成功后用 `whale({action:"playbook", args:{op:"save", ...}})` 压成更短流程；
4. 找到了更短路径（例如 5 步变 2 步）就更新同一条；
5. 实际用过后用 `op:"note"` 记成功/失败；持续失败就删除或重写；
6. 每次保存/统计后，插件会重新注册 `whale-eye-fast` skill；新对话或重新加载 skill 时能看到最新列表。

提醒现在随屏幕结果附带，而不是在每个新用户回合注入：模型调用 `observe`，或插件发出主动变化注入时，结果末尾会出现一行提示，列出最多 3 个已有 playbook 名称，并提醒先用 `playbook` 的 `op:"list"` 查。普通闲聊/没有屏幕操作的回合不会出现。配置项 `playbookReminder` 默认 `true`，可关闭。

存储位置：默认 `$DSH_HOME/whale-eye/playbooks/playbooks.json`；没有 `DSH_HOME` 时用 `~/.dsh/whale-eye/playbooks/playbooks.json`。可用配置 `playbookDir` 覆盖。

边界：

- skill 是提醒和协议，不是强制；模型仍可能不遵守；
- playbook 里不应写绝对坐标，应该写语义目标和 `when`；
- 修改 `steps` 或 `when` 会把成功/失败统计重置，旧统计不再适用于新流程；
- 只靠 list 的摘要不要直接执行，要用 `op:"get"` 读完整步骤；
- 自动执行边界只到 `prep`：点击、输入、按键和组合键仍必须由模型发起；模型没有调用 `playbook({op:"apply"})` 时插件不会自己动。

## 人手轨迹与低风险准备

鼠标移动默认走一条带轻微弧度的短路径，约 160–380ms，先加速再减速；滚轮会拆成多次事件，根据格数加减速，不会一下跳几屏。鼠标移到目标后默认停约 80ms 再点击。这个行为目前没有配置开关。

顶层 `click`、`type` 的 `target` 会自动走这套目标准备；目标定位顺序是：先查前台 UI Automation 控件的名字，找不到再用 Windows OCR 可见文字。它们只接受文字目标，不接受绝对坐标；滚动查找按当前屏幕中心滚，默认向下、最多 4 次，可用 `direction`、`maxScrolls` 调整。找不到时不会点击，会返回最终画面。旧的 `screen_prepare` 和带 `prepare` 的 `screen_click` 仍在 `advanced` 里保留。

playbook 的 `prep` 只接受三种对象：

- `{ "action": "scroll", "direction": "down", "notches": 3 }`：按方向滚动；
- `{ "action": "reveal", "target": { "text": "继续" }, "direction": "down", "maxScrolls": 4, "move": true }`：找到目标并移过去；
- `{ "action": "move", "target": { "text": "保存" }, "hoverMs": 120 }`：只在当前画面找目标并移过去，不滚动。

这三类都是准备动作，不包含点击、输入或按键；保存时出现其他动作会被拒绝。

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

- 自动化测试：在仓库根目录运行 `node --test`（77 条，覆盖网格、坐标映射、采集模式、过程帧选择、控件列表格式化、控件编号解析和控件动作参数/结果格式化，动作回执的帧差判断、附件引用和图片路由检查，动作回执策略/意图回执精简/默认开启主动观察，OCR 文本规范化、区域参数校验、区域到屏幕/原生裁剪的换算、裁剪映射、自动放大选择和区域 OCR 段的排序/截断/报告格式，瓦片网格、瓦片选择、裁剪、放大和瓦片坐标映射，变化瓦片检测、主动观察窗口和注入消息格式，playbook 存储、prep 校验、统计重置、skill 文本、提醒消息和屏幕结果提示，异步 lookahead 状态机、expect 验收器、预测动作安全分类、后台预测器及预期证据需求，人手鼠标轨迹和滚轮计划，文字目标匹配和 OCR 坐标换算，目标准备的即时找到/滚动查找/无变化停止/OCR 回退流程，whale 单一入口的 help、动作分发、平铺参数兼容和参数校验，高层意图引擎的 observe/click/type/key/stream/playbook/advanced 组合、失败即停和回执状态；其中 1 条 Windows 采集模式测试需在 Windows 上运行）
- M2 截图验证：曾用本地临时脚本测试 1280×720、5 个位置误差 ≤1px
- M3 动作验证：曾用本地临时脚本测试单步点击、三步序列和 5fps 帧间隔
- M3 GUI 实测：曾用本地临时脚本点下拉、拖动窗口并核对位移
- 后三项的临时脚本没有随源码提交；仓库里保留的是可重跑的 77 条自动化测试（Windows 采集模式那条除外）
- `screen_controls` 实测：Edge 默认（300 条、深度 20）可读到工具栏、地址栏和网页控件（B站个人空间 78 条，含头像链接、投稿、动态、视频）；网易云音乐（CEF）只暴露一个 `Chrome Legacy Window`；这台机器上的 Windows 11 记事本只暴露两个无名 Pane，读不到编辑区，会明确返回“未读到可用控件”；返回的 U 编号可按会话交给 `screen_click` 的 `ref`
- `screen_act` 实测：用临时 WPF 窗口验证同批 `setValue` → `invoke` → `toggle` 三步成功（输入值随按钮点击写进窗口标题 `WPF Test: hello`，按钮文本变成 `Submitted`）；目标不存在时返回失败步骤、当前聚焦控件路径和一张界面截图；在 Edge 地址栏上验证 `focus` → `setValue` 两步后按回车进入 B站个人空间
- `screen_act` 过程图实测：显式 `observe:true` 的临时 WPF 三步成功批次返回四格过程图，格序 `起始 → 第1步 → 第2步 → 结束`，输入框写入和按钮提交在对应步骤里，最后的复选框状态在结束帧里；很小的界面变化可能被步骤筛选跳过，但结束帧始终保留；默认文本回执不采集过程帧
- 区域 OCR 实测：在原生 1920×1080 截图上裁剪助手段落区域（855×150）后，Windows OCR 返回 3 行，只有“窗口”→“窗囗”一处错字；返回的屏幕坐标与裁剪前一致。1280×720 截图上的区域换算、自动放大（3x）和 `observe` 的“未执行（缺区域/越界）”路径也分别跑通
- 工具 schema：本版只注册 1 个 `whale` 工具，顶层是 9 个动作意图加 `help`（observe/click/type/key/scroll/drag/stream/playbook/advanced）；23 个底层动作保留在 `advanced`；通过宿主 `defineTool` 的本地 schema 加载检查；真实 DSH/Windows 启动时仍需最终验证。`node --test` 在手机 Linux 上排除 Windows 采集模式测试后跑通 77 条
- 控件编号点击实测：临时 WPF 窗口中 `observe({controls:true})` 读到 `Submit` 按钮编号 `U2`，`click({ref:"U2", observe:false})` 点中按钮中心，窗口标题从 `Whale Eye WPF Test` 变成 `WPF Test: initial`；这条实测发生在前一版底层动作上，行为路径相同

## 已知限制

- 只支持主屏，多显示器后续再补
- GDI 截图（备选模式，当前默认）对 GPU 独占全屏窗口可能截不到；连续模式走 DXGI，不可用时自动回退到 GDI（fallback）
- 只读取前台窗口的 UI Automation 控件快照，不覆盖自绘界面、后台窗口；`screen_act` 仍不支持按控件 ID 直接操作，`observe({controls:true})` 的 U 编号只能给 `click` 按控件中心点击
- 部分 WinUI 应用（例如这台机器上的 Windows 11 记事本）不暴露子控件，只能读到无名容器；读不到时继续用截图
- `advanced` 的 `screen_act` 只支持上面列出的动作，需要控件暴露对应的 UI Automation Pattern；WinForms 等旧式应用可能只暴露 `Pane` 且没有可用的 Pattern，这时按 `name` 也做不了动作，改用截图和 `click`。批次不保存控件 ID 和进度，也不直接做键盘输入（可先 `focus` 再用 `type`）
- 过程图是整屏连续采样，不按目标窗口裁剪；被其他窗口盖住、后台界面自己在动时，这些画面也会进入格子。过程缓冲最多 36 帧（8fps 约 4.5 秒），批次更长时前面的过程帧会被挤掉，只保留起始兜底帧和后面的帧
- 主动观察按整屏 256×144 指纹判断“有没有变化”。后台时钟、光标闪烁、其他窗口动画可能被当成变化并触发注入；特别小的像素变化也可能被跳过；不需要时把 `activeObserveMs` 设为 `0`
- 显式 `observe:true` 的图片会留在 DSH 的附件存储里，不会自动清理；默认文本回执不产生附件。纯文本模型路由只能在显式 `observe:true` 时拿到 `截图: 路径`，无法直接看图
- `observe` 的 OCR 只读 `ocrRegion` 指定的区域，现在没有全屏 OCR；区域框错、切到文字或范围太小时会漏读，识别结果仍可能带错字，不能当作控件树。`maxOcrLines` 截断后目标可能不在列表里，可调高再读
- `observe({controls:true})` 的 U 编号只在最近一次读取后到下一次 `observe({controls:true})` 前有效；点击前只校验前台窗口标题，同一窗口内滚动、展开菜单或局部重绘导致标题没变时检测不到，仍可能点到旧位置。画面变了就重新 `observe({controls:true})`

## 许可

MIT
