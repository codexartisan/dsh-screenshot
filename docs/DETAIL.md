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
- `codexpp.json` 现在只是 helper 契约版本（只有 `version` 被 `index.js` 与
  `helper/host.mjs` 读取，用于上面的版本守卫）；原版遗留且 DSH 运行时不读取的
  `engines` / `renderer` / `backend` / `launch` 字段已删除（本目录里也没有对应的
  `renderer.js`、`backend/main.mjs`、`launch/*.mjs`）。`version` 提到 `1.1.1`：
  正在运行的旧 helper 会在下次 recomposition 时被版本守卫替换掉。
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
