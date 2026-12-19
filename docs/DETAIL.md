# @local/dsh-screenshot

由 Codex++ 插件 `screenshot v1.1.0` 移植的 DSH 插件，功能与原版一致：

- 输入框工具栏相机按钮（与"完全权限"chip 同排的 `conversation.input.left`
  工具栏槽位；右键可打开模式菜单），或 `/screenshot` 命令；
- 快捷键 `Ctrl/Cmd+Alt+A`（直接截图）、`Ctrl/Cmd+Alt+S`（先隐藏主窗口再截图），
  避开 DSH 自身的 `Ctrl/Cmd+Shift+A/S`；
- 截图后进入标注视图（与原版 renderer.js 逐步骤一致）：整屏遮罩 + 与窗口等大的
  画布，截图按 80% 上限缩放居中绘制，蓝色描边并标注原始像素尺寸；工具栏常驻，
  含 矩形 / 圆 / 箭头 / 画笔 / 文字 五种标注工具与五种颜色；工具栏横向居中于
  截图区域内（图片下方，放不下则上方），尺寸变化时自动重新居中；标注画在独立的
  叠加画布上（`pointer-events:none`，不拦截鼠标），坐标即窗口坐标；
- 点“✓ 确认”导出**整张**截图：标注按 `1/scale`、`-offX/-offY` 换算回原图像素，
  转 PNG 后派发 `paste` 到输入框并写入剪贴板（`pasted` 决定提示语
  “截图已加入输入框”/“截图已复制到剪贴板，请 Ctrl+V 粘贴发送”）；
  点“✖ 取消”、按 Esc、或点击图片以外区域则放弃。

## 选区发生在哪一层

- **原生层框选裁剪（必须）**：`helper/selector.ps1` 铺一层全屏暗化遮罩，用户必须
  拖出一个矩形（宽高 ≥ 2）才能产出图片——`Add_MouseUp` → `Save-Crop` 裁出该矩形、
  写入 `%TEMP%\wb-shot-crop-*.png`（读后即删）并同时写系统剪贴板；按 Esc 或矩形
  太小则返回 `cancel`，客户端静默结束。
- **客户端层不再裁剪**：标注视图只是把 helper 返回的那张图按 ≤80% 缩放居中显示，
  “✓ 确认”导出的是**整张**返回图片（标注换算回原图像素）。原版 renderer.js 本身
  不做框选，框选来自 helper。

## 与原版的差异

- 运行时入口改为 DSH webServer：客户端通过同源 `POST /dsh-screenshot/capture` 调用，
  由宿主侧转发到 helper（`helper/host.mjs` + `helper/selector.ps1`）。
- helper 进程由 DSH 插件宿主负责启动与回收（`ELECTRON_RUN_AS_NODE` 方式运行），
  端口仍为 `127.0.0.1:39876`；可用环境变量 `DSH_SCREENSHOT_PORT` 覆盖
  （`index.js` 会把它转成 helper 读取的 `CODEXPP_SCREENSHOT_PORT`）。
- 原版 `launch/before.mjs`、`launch/after.mjs` 的启停逻辑合并进 `index.js`。
- `/screenshot` 命令按 DSH `CommandContribution` 契约注册：`available` 必填，
  `label`/`description` 须为函数（每次候选合成时调用）。缺少 `available` 时
  候选合成抛 TypeError，整个 “+” 命令菜单会在打开后立即自动关闭（表现为
  点击 “+” 无反应），故注册项带 `available: () => true` 与函数化文案。

## 1.1.1 的健壮性修复

- **就绪判定带版本门**：`waitForReady()` 只接受 `version` 与 `codexpp.json` 一致的
  helper。原先只要 `/health` 返回 `ok` 就算就绪，可能把请求转给刚被 `taskkill`、
  还占着端口的旧版本进程。
- **自己 spawn 的 helper 死了会重新拉起**：`startHelper()` 原先是 `if (spawned) return`，
  进程崩溃或端口被占导致启动失败后，后续每次截图都只会 502，直到插件重载；
  现在用 `helperAlive()` 判活并在 `error`/`exit` 时清记录。
- **原生截屏单飞**：`/dsh-screenshot/capture` 同一时刻只放行一个请求，连点得到
  `429 已有截图请求在进行中…`，不再往 helper 队列里堆请求（helper 侧本来就是串行）。
- **helper 转发异常兜底**：`forward()` 抛错（超时/连接失败）时返回 502 与原因文本，
  不再是路由 handler 里的 unhandled rejection。
- **原生选区超时**：`helper/host.mjs` 给每个排队任务加 `CAPTURE_TIMEOUT_MS = 125000`
  （比 `selector.ps1` 的 120 s hide 看门狗稍长）。用户把遮罩晾着不管时，原先请求会
  一直挂着、客户端 `busy` 永久为真、插件之后每次都提示“截图进行中”；现在超时即
  放弃本次请求并重置 PowerShell worker，下一次点击恢复正常。宿主侧的请求超时相应
  从 180 s 收紧到 150 s，让 helper 的错误先返回。
- **失败不再笼统**：客户端把 helper/解码失败的具体原因并进 toast
  （`截图失败：…`），图片解码失败与 `img.width/height` 为 0 也各自给出可诊断文本，
  不再静默返回。
- `codexpp.json` 在 1.1.x 里只是 helper 契约版本（只有 `version` 被 `index.js` 与
  `helper/host.mjs` 读取，用于上面的版本守卫）；1.2.0 起它同时是 Codex++ 的拓展清单
  （见文末「Codex++ 适配」）。DSH 侧只读 `version`，因此新增字段不影响 DSH 加载。
- `package.json` 声明 `engines.dsh: ^0.3.0-rc.4`（对齐当前运行版本），并把
  `dsh.client.inject` 从 `[]` 补成 `["@deepseek-ai/dsh-client-ui-conversation"]`
  ——槽位 `conversation.input.left` 由该 Client 包提供，与官方模板写法一致。
  `selector.ps1` 到 1.1.1 为止与原版逐字一致；1.1.2 起已修改，见下一节。

## 1.1.2 的「窗口内无法起笔」修复

症状：选“直接截图”后 DeepSeek Harness 窗口偶发被激活/高亮，在它的窗口区域内按下左键拖不出
选区，必须从窗口外起笔往窗口内拖才截得到。

实测证据（探测方式：`POST http://127.0.0.1:39876/capture` 触发真实遮罩，再用
`EnumWindows` / `GetWindowLong(-20)` / `WindowFromPoint` 只读窗口元数据；从不触发 mouse-up，
所以 `Save-Crop` 不会执行，全程没有产生任何 PNG 或图片数据）：

- 修复前，从发出请求到遮罩窗口出现之间屏幕完全正常、Harness 窗口仍是前台：250–1750 ms 的每次
  `WindowFromPoint(Harness 窗口中心)` 都返回 Harness 自己的 `Chrome Legacy Window`——这段时间里
  用户的按下直接落到 Harness 窗口上（就是“窗口被高亮”）。worker 冷启动（PowerShell + Add-Type）
  时这段空窗实测约 2.2 s。
- 遮罩出现后若另一个 topmost 窗口压到它上面：实测 50–360 ms 内 `WindowFromPoint` 返回那个窗口
  （遮罩 rank=17、对方 rank=16），之后才被 100 ms 的 `topTimer` 夺回。
- 已是 topmost 的窗口再传 `HWND_TOPMOST` 且带 `SWP_NOACTIVATE` **不会**被挪到 topmost 带顶：
  中途试验过 `SWP_NOACTIVATE`，400 ms 都没夺回来。

改动：

- `helper/selector.ps1` 新增 `Ensure-OverlayForeground`：`AttachThreadInput(本线程, 当前前台线程)`
  → `ShowWindow(SW_SHOW)` → `BringWindowToTop` → `SetForegroundWindow` → `SetActiveWindow` → 解除
  attach。绕过 Windows 的前台锁，把前台真正拿到遮罩上（脚本原先只用这一招归还 Harness 前台）。
- `Set-OverlayTopMost` 增加 `-AllowActivate` 开关：断言 Z 序时允许激活（激活本身才会把已是 topmost
  的窗口抬到带顶）。
- `Start-Capture` 在 `form.Show()` 之后依次 `Set-OverlayTopMost -AllowActivate` →
  `Ensure-OverlayForeground` → `form.Activate()`。
- `topTimer` 由 100 ms 改为 **40 ms**，并在 `busy` 期间持续断言 topmost + 前台；另加
  `Form.Deactivate` 事件做同样断言（事件驱动，比只靠轮询快）。
- 新增 `$script:completing` 标志：`Complete-Request` 执行期间禁止断言，避免 `form.Hide()` 之后
  遮罩又被抢回来。
- `helper/host.mjs`：worker 意外退出或被超时重置后**立刻重新预热**（150 ms 后 `startWorker()`）。
  没有这条，下一次截图要先付约 2 s 的 PowerShell 冷启动，而那段没有遮罩的空窗正是“按下落到
  Harness 窗口”的主因。
- `client.js`：`takeScreenshot()` 先探测 `/dsh-screenshot/health`，`workerReady !== true` 时提示
  “正在启动截图服务（约 1-2 秒）：等屏幕变暗后再按住左键拖框”，避免用户在遮罩出现之前按下。

修复后实测（同一探测方法）：遮罩出现时 `fg=OVERLAY`、遮罩上方可见窗口数 0、
`WindowFromPoint(Harness 窗口中心)` 返回遮罩；人为把 Harness 窗口抬成 topmost 压到遮罩之上后，
Z 序在 **约 64 ms** 内夺回（修复前 >360 ms）。取消语义（Esc、矩形宽高 < 2 → `cancel`、
  `FormClosing` → `cancel`）与标注视图流程均未改动。

## Codex++ 适配（1.3.0）

本目录同时是一个 Codex++ 拓展包：`codexpp.json` 提供清单，`codexpp/` 下是新增的
Codex++ 适配层，DSH 形态（`index.js` / `client.js` / `cordis.patch.yml` / `locale` /
`icon.svg` / `helper`）一律不动。

| 文件 | 作用 |
| --- | --- |
| `codexpp.json` | Codex++ 清单：`id` / `name` / `version` / `description` / `icon` / `engines.codexpp` / `renderer` / `settings.page` / `permissions.routes` / `backend` / `config` |
| `codexpp/renderer.js` | 注入 Codex 渲染进程：注册输入区按钮、`/screenshot` 命令、快捷键；把后端取回的 PNG 用合成 `paste` 事件放进输入框 |
| `codexpp/backend.mjs` | 常驻后台：拉起 `helper/selector.ps1` 选区遮罩，沿用它的 `READY` / `RESULT` 协议，读回 `%TEMP%\wb-shot-crop-*.png` 后**立即删除**，再分块交给页面 |
| `codexpp/settings.html` | 拓展设置页（开关 / 快捷键），用 `window.codexPlusManager.config` 读写 |

原生选区实现没有第二份：Codex++ 后台直接复用 DSH 版同一个 `helper/selector.ps1`，
因此 1.1.2 修好的「遮罩抢前台 / Z 序守护」在 Codex 侧同样生效。

### 与 DSH 形态的差异

- **触发入口**：DSH 用输入框左侧相机按钮 + `/screenshot` 命令；Codex 侧用 Codex++ 的
  `ctx.registerComposerAction` / `ctx.registerCommand` / `ctx.registerShortcut`，
  不往 Codex 的 DOM 里塞节点（Codex 的类名带构建哈希，自己挂按钮会随发版失效）。
- **落图方式**：DSH 版框选后进入标注视图再 `paste`；Codex 侧 Codex++ 没有对应插槽，
  因此裁好的图**直接**作为附件放进输入框（不自动发送），标注视图只在 DSH 侧可用。
- **进程模型**：DSH 由宿主经 HTTP（`127.0.0.1:39876`）转发；Codex++ 由常驻后台直接
  `spawn` PowerShell，页面通过 `ctx.backend.call` 分块取图。

### 安全降级

`renderer.js` 外层判断 `codexPlus.extension` 是否存在，内层对每个注册项单独
`try/catch`：缺少 `ctx.backend`、`ctx.toast`、`ctx.registerShortcut` 或某个 API 改签名时，
只少一个入口并留一条 `console.warn`，不向 Codex 页面抛错。后端在非 Windows 平台直接
返回 `unsupported`；`%TEMP%` 文件读失败或 worker 提前退出时返回 `helper` 错误码，
页面翻译成中文提示。

### 未覆盖的部分

### 1.3.0 的变化（对齐 DSH 交互）

- **按钮位置**：从 Codex++ 的 composer 动作槽改到自己插入输入区底部，插在「权限选择器」
  右边，尺寸与配色沿用周边按钮（`--size-token-button-composer` / `--color-text-tertiary`）。
  定位靠文案与 aria-label 认权限档位（完全访问 / 只读 / 自动…），找不到就什么都不做，
  并退回 `/screenshot` 命令与快捷键，不抛错。
- **两种截图方式**：点按钮先弹菜单「截取屏幕 / 隐藏主窗口后截取」（与 DSH 同一套文案），
  隐藏方式对应 `selector.ps1` 的 `capture <id> hide`。清单里原来的 `hideWindow` 配置项已删除。
- **编辑界面**：框选结束后不再直接进输入框，先打开与 DSH `showAnnotator` 同一套的编辑界面
  （80% 缩放居中、蓝框 + 原始像素尺寸、矩形/圆/箭头/画笔/文字 + 5 色、确认导出整张图并
  按 `1/scale` 换算标注、Esc 与点图外取消），点「✓ 确认」才把图放进输入框。
- 未移植的只剩 DSH 端的标注「撤销/重做」类快捷键（DSH 侧也没有），以及多轮上下文选择。

### 1.3.1

- **菜单收起**：菜单项的 `pointerdown` 与 `click` 都先 `closeMenu()` 再起流程，
  `capture()` 开头也再收一次；点菜单外、按 Esc 的关闭逻辑保持不变。
- **启动加速**：后台在工厂初始化时就把 `selector.ps1` 拉起来，页面装载与每次打开菜单
  都会调 `warmup`（幂等），worker 空闲回收时间从 120 s 放宽到 600 s；结果轮询
  500 ms → 200 ms。冷启动（约 1.7 s 的 PowerShell + Add-Type）不再落在点击之后。
  `selector.ps1` 未改动，DSH 侧行为不变。
