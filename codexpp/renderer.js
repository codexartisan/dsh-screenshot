// Codex++ 适配层（dsh-screenshot）。
//
// 触发与落图流程对齐 DSH 端：
//   点相机按钮 → 菜单「截取屏幕 / 隐藏主窗口后截取」→ 原生框选
//   → 编辑界面（标注：矩形/圆/箭头/画笔/文字 + 5 色 + 确认/取消）
//   → 确认后把图作为附件放进 Codex 输入框（不自动发送）。
//
// 按钮位置：插在输入区底部「权限选择器」右边，外观沿用周边按钮的尺寸与配色。
// 定位不到权限选择器时退回 Codex++ 的 composer 动作槽，功能不丢。
//
// 降级约定：缺 backend、缺 toast、某个注册项不支持时只少一个入口并留 console.warn，
// 不向 Codex 页面抛错。

if (typeof codexPlus === "object" && codexPlus && typeof codexPlus.extension === "function") {
  codexPlus.extension((ctx) => {
    const ID = "dsh-screenshot";
    const EXT_ATTR = "data-codex-plus-ext";
    const TRIGGER_ATTR = "data-dsh-screenshot-trigger";
    const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h-4L8 7H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3z"/><circle cx="12" cy="13" r="3"/></svg>';
    const EDITOR_SELECTOR = '[data-composer-markdown][contenteditable="true"], [data-codex-composer][contenteditable="true"], .ProseMirror[contenteditable="true"]';
    const COLORS = ["#ff4d4f", "#faad14", "#52c41a", "#4f8cff", "#ffffff"];
    const TOOLS = [
      ["rect", "□ 矩形"], ["ellipse", "○ 圆"], ["arrow", "→ 箭头"],
      ["pen", "✎ 画笔"], ["text", "T 文字"],
    ];
    const DEADLINE_MS = 120_000;
    const POLL_MS = 200; // 拖完框到编辑界面之间只等这一档，越短越接近 DSH 端体感
    const ERRORS = {
      busy: "上一次截图还没结束，请稍候。",
      helper: "Windows 截图组件没能启动，请重试。",
      unsupported: "当前系统不是 Windows 桌面版 Codex，截图不可用。",
      expired: "截图已过期，请重新截取。",
      minimize: "没能最小化 Codex，本次没有截图。",
      desktop: "无法截取当前桌面，请重试。",
      foreground: "无法确认 Codex 窗口，请让它保持在前台后重试。",
    };
    // 权限选择器的文案随语言与模式变化，按已知取值 + aria-label 一起认。
    const PERMISSION_LABELS = /^(完全访问|自动|只读|只读访问|按需批准|工作区写入|Full access|Auto|Read only|Ask first|Workspace write)$/i;
    // 麦克风按钮：插件的三个图标要排成「麦克风 → 截图 → 增强」，所以先认它。
    const MIC_LABEL = /语音|麦克风|录音|听写|voice|microphone|\bmic\b|dictation|speech/i;
    // 提示词增强插件的触发节点属性：定位锚点时必须把它当成普通节点排除，
    // 否则两个插件互相当锚点会形成相互依赖，谁先挂错位置另一个就跟着错。
    const ENHANCER_ATTR = "data-dsh-prompt-enhancer-trigger";

    let pending = false;
    let disposed = false;
    let menuState = null;
    let triggerNode = null;
    let fallbackTimer = null;
    let fallbackInstalled = false;
    let readyRetryTimer = null;
    let warmed = false;
    let picking = false;

    function toast(message, type) {
      try { ctx.toast(message, { type }); } catch { /* 老版本没有 toast */ }
    }

    function diag(event, detail) {
      try { console.debug("[dsh-screenshot]", event, detail); } catch { /* 忽略 */ }
    }

    function fail(error) {
      try { ctx.fail(error); } catch { /* 可选 */ }
    }

    function sleep(ms) {
      return new Promise((resolve) => window.setTimeout(resolve, ms));
    }

    function mark(node) {
      node.setAttribute(EXT_ATTR, ID);
      return node;
    }

    // 预热：拓展装载时就先把 PowerShell worker 拉起来（冷启动约 1.7 s）。
    // 点开菜单时再补一次——长时间空闲后 worker 可能已被回收，这里提前重建，
    // 用户选完菜单项时遮罩就能立刻出现，而不是再等一次冷启动。
    function warmupBackend() {
      if (!ctx.backend || typeof ctx.backend.call !== "function") return;
      try {
        ctx.backend.call("warmup", {}).catch(() => { warmed = false; });
      } catch {
        warmed = false;
      }
      warmed = true;
    }

    function findEditor() {
      const active = document.activeElement;
      if (active && active.isContentEditable && active.getClientRects().length) return active;
      const list = [...document.querySelectorAll(EDITOR_SELECTOR)];
      return list.find((el) => el.getClientRects().length) || null;
    }

    function visible(el) {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    }

    // 输入区工具行的合法搜索范围：必须先找到编辑器并回到 composer 容器。
    // 找不到编辑器就返回 null——绝不退回 document 全局搜索，否则会把
    // 「麦克风/权限」认到界面其他区域的同名按钮上，插件就被挂到完全无关的位置。
    function composerScope() {
      const editor = findEditor();
      if (!editor) return null;
      return editor.closest("[data-codex-composer-root], [data-composer-card], form") || null;
    }

    // composer 是否真正渲染完成（实测结构：ProseMirror 编辑器位于
    // [data-codex-composer-root] 内）。启动早期两者都不存在，此时必须等待，
    // 不能做锚点匹配，更不能走兜底动作槽——那是挂错位置的根源。
    function composerReady() {
      return !!(findEditor() && document.querySelector("[data-codex-composer-root]"));
    }

    // 插件自己的节点（含另一个插件的）不能充当锚点：两个插件互为锚点会
    // 相互跟随错误位置，且热重载留下的孤儿节点会被反复选中。
    function isOwnOrSiblingTrigger(node) {
      return node.hasAttribute(TRIGGER_ATTR) || node.hasAttribute(ENHANCER_ATTR);
    }

    // ---- 定位：权限选择器 ----
    // 输入区底部那一排按钮里，文案是权限档位（完全访问 / 只读 / 自动…）或
    // aria-label 提到权限的那个，就是锚点。
    function findPermissionButton() {
      const scope = composerScope();
      if (!scope) return null;
      // 实测（CDP）：权限按钮是 button[data-composer-navigation-target="permissions"]，
      // aria-label=「更改权限」，可见文案是档位名（完全访问/只读/自动…）。
      const byNav = scope.querySelector('button[data-composer-navigation-target="permissions"]');
      if (byNav && visible(byNav)) return byNav;
      const buttons = [...scope.querySelectorAll("button")]
        .filter((button) => visible(button) && !isOwnOrSiblingTrigger(button));
      const byText = buttons.find((button) => {
        const text = (button.innerText || button.textContent || "").trim();
        return text && PERMISSION_LABELS.test(text);
      });
      if (byText) return byText;
      return buttons.find((button) => {
        const label = button.getAttribute("aria-label") || button.getAttribute("title") || "";
        return /权限|批准|permission|approval/i.test(label);
      }) || null;
    }

    function findMicButton() {
      const scope = composerScope();
      if (!scope) return null;
      // 实测（CDP）：麦克风是 Codex++ 内建听写按钮 button[data-dictation-action]，
      // 位于 .codex-plus-dictation-controls 内（该容器是 .ComposerLayoutFooter 的
      // 直接子节点）。属性匹配 100% 可靠，文案正则只作改版兜底。
      const byDictation = scope.querySelector("button[data-dictation-action]");
      if (byDictation && visible(byDictation) && !isOwnOrSiblingTrigger(byDictation)) return byDictation;
      const buttons = [...scope.querySelectorAll("button")]
        .filter((button) => visible(button) && !isOwnOrSiblingTrigger(button));
      const byLabel = buttons.find((button) => {
        const label = button.getAttribute("aria-label") || button.getAttribute("title") || "";
        return MIC_LABEL.test(label);
      });
      if (byLabel) return byLabel;
      // 空闲且输入框为空时，主按钮槽位本身就是语音聊天按钮。
      const primary = scope.querySelector("button.bg-composer-primary");
      if (primary && visible(primary)) {
        const label = primary.getAttribute("aria-label") || primary.getAttribute("title") || "";
        if (MIC_LABEL.test(label)) return primary;
      }
      return null;
    }

    function removeTrigger() {
      if (triggerNode && triggerNode.parentElement) triggerNode.remove();
      triggerNode = null;
      // 连孤儿一起清掉：只删 triggerNode 会漏掉热重载 / 竞态留下的同类节点。
      sweepStrayTriggers(null);
    }

    // 页面上只允许存在一个本插件图标：把不是 keep 的同类节点全部移除。
    function sweepStrayTriggers(keep) {
      for (const node of document.querySelectorAll("[" + TRIGGER_ATTR + "]")) {
        if (node !== keep) node.remove();
      }
    }

    function cancelFallbackTimer() {
      if (fallbackTimer) {
        window.clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
    }

    // 挂载几何校验：节点即便真的排在锚点后面，也可能因为锚点本身认错而
    // 落在另一行/另一个工具栏里。横向紧贴锚点右侧、纵向同行才算挂对。
    function mountedBeside(node, anchor) {
      if (!node.isConnected || !anchor.isConnected) return false;
      const a = anchor.getBoundingClientRect();
      const n = node.getBoundingClientRect();
      if (a.width === 0 || n.width === 0) return false;
      return Math.abs(n.top - a.top) <= 48 && Math.abs(n.left - a.right) <= 96;
    }

    function mountTrigger() {
      if (disposed) return;
      // 启动早期 composer 还没渲染：什么都不做——不撤节点、不闪烁、不走兜底。
      // 持续等待由 readyRetryTimer / ctx.onScan 驱动，直到 composerReady()。
      if (!composerReady()) {
        startReadyRetry();
        return;
      }
      // 兜底动作槽已经占位了：绝不再插 DOM 按钮。
      // registerComposerAction 没有反注册接口，两边都渲染就会变成两份图标。
      if (fallbackInstalled) {
        sweepStrayTriggers(null);
        return;
      }
      // 优先紧跟麦克风按钮（麦克风 → 截图 → 提示词增强）；认不到再退回权限选择器。
      const anchor = findMicButton() || findPermissionButton();
      if (!anchor || !anchor.parentElement) {
        // composer 还没渲染出来（编辑器都找不到）时不动已有节点：可能是
        // 界面短暂重建，撤了再挂反而闪烁；节点已不在文档里才走兜底。
        if (triggerNode && triggerNode.isConnected) return;
        removeTrigger();
        scheduleFallback();
        return;
      }
      if (triggerNode && triggerNode.isConnected && triggerNode.previousElementSibling === anchor &&
          mountedBeside(triggerNode, anchor)) {
        sweepStrayTriggers(triggerNode);
        return;
      }
      removeTrigger();
      const button = mark(document.createElement("button"));
      button.type = "button";
      button.setAttribute(TRIGGER_ATTR, "");
      button.setAttribute("aria-label", "截图");
      button.setAttribute("title", "截图（右键打开选项）");
      button.setAttribute("aria-haspopup", "menu");
      button.setAttribute("aria-expanded", "false");
      button.innerHTML = ICON;
      button.addEventListener("pointerdown", (event) => event.preventDefault());
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        openMenu(button);
      });
      button.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        event.stopPropagation();
        openMenu(button);
      });
      anchor.after(button);
      triggerNode = button;
      cancelFallbackTimer();        // DOM 按钮已就位，兜底不必再注册
      sweepStrayTriggers(button);   // 清掉任何残留的第二份
    }

    // composer 未就绪期间的等待循环：每 500ms 试一次挂载，挂好或插件卸载即停。
    // 只等待，不降级——兜底动作槽只在 composer 就绪但锚点长期缺失时才允许。
    function startReadyRetry() {
      if (readyRetryTimer || fallbackInstalled || disposed) return;
      readyRetryTimer = window.setInterval(() => {
        if (disposed || fallbackInstalled) { stopReadyRetry(); return; }
        if (composerReady()) {
          stopReadyRetry();
          mountTrigger();
        }
      }, 500);
    }

    function stopReadyRetry() {
      if (readyRetryTimer) {
        window.clearInterval(readyRetryTimer);
        readyRetryTimer = null;
      }
    }

    // ---- 菜单：两种截图方式 ----
    function closeMenu() {
      if (!menuState) return;
      const { node, onDoc, onKey, onReflow } = menuState;
      menuState = null;
      document.removeEventListener("mousedown", onDoc, true);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onReflow);
      window.removeEventListener("scroll", onReflow, true);
      node.remove();
      if (triggerNode?.isConnected) triggerNode.setAttribute("aria-expanded", "false");
    }

    // 菜单定位：贴在按钮正上方、水平与按钮居中对齐；上方放不下就翻到下方。
    // Codex 页面可能带缩放/transform，rect 与 fixed 坐标未必同空间，所以先按 rect
    // 摆一次，再量实际渲染位置把误差补回去。
    function placeMenu(node, anchor) {
      const width = node.offsetWidth || 196;
      const height = node.offsetHeight || 76;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const box = anchor && anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : null;
      if (!box) {
        node.style.left = Math.round(Math.max(8, vw - width - 24)) + "px";
        node.style.top = Math.round(Math.max(8, vh - height - 96)) + "px";
        return;
      }
      let left = box.left + (box.width - width) / 2;
      let top = box.top - height - 6;
      if (top < 8) top = box.bottom + 6;
      left = Math.min(Math.max(8, left), Math.max(8, vw - width - 8));
      top = Math.min(Math.max(8, top), Math.max(8, vh - height - 8));
      node.style.left = Math.round(left) + "px";
      node.style.top = Math.round(top) + "px";
      const got = node.getBoundingClientRect();
      const dx = left - got.left;
      const dy = top - got.top;
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
        node.style.left = Math.round(left + dx) + "px";
        node.style.top = Math.round(top + dy) + "px";
      }
    }

    function openMenu(anchor) {
      warmupBackend();
      if (pending) {
        toast("截图进行中，请稍候。", "info");
        return;
      }
      // 节点被 Codex 重渲染搬走时，menuState 不能一直卡住，否则菜单再也打不开。
      if (menuState && !menuState.node.isConnected) menuState = null;
      if (menuState) {
        closeMenu();
        return;
      }
      picking = false;
      const node = mark(document.createElement("div"));
      node.setAttribute("role", "menu");
      node.setAttribute("aria-label", "截图");
      node.style.cssText = [
        "position:fixed", "z-index:2147483100", "min-width:196px", "padding:4px",
        "background:var(--codex-plus-bg-elevated,#1f1f1f)", "color:var(--codex-plus-text,#eee)",
        "border:1px solid var(--codex-plus-border,rgba(255,255,255,.16))", "border-radius:8px",
        "box-shadow:0 8px 32px rgba(0,0,0,.45)",
      ].join(";");
      for (const [hide, label] of [[false, "截取屏幕"], [true, "隐藏主窗口后截取"]]) {
        const item = mark(document.createElement("button"));
        item.type = "button";
        item.setAttribute("role", "menuitem");
        item.textContent = label;
        item.style.cssText = [
          "display:block", "width:100%", "text-align:left", "padding:7px 10px", "border:0",
          "border-radius:5px", "background:transparent", "color:inherit", "font:inherit", "cursor:pointer",
        ].join(";");
        item.addEventListener("mouseenter", () => { item.style.background = "rgba(127,127,127,.18)"; });
        item.addEventListener("mouseleave", () => { item.style.background = "transparent"; });
        // 按下就收起菜单再起流程：不等 click（节点被移除后 click 可能根本不来，
        // 旧实现就出现过菜单留在屏幕上的情况）。picking 防止重复触发。
        const choose = (event) => {
          if (event) {
            event.preventDefault();
            event.stopPropagation();
          }
          if (picking) return;
          picking = true;
          closeMenu();
          void capture(hide);
        };
        item.addEventListener("pointerdown", choose);
        item.addEventListener("click", choose);
        node.appendChild(item);
      }
      document.body.appendChild(node);
      anchor?.setAttribute("aria-expanded", "true");
      placeMenu(node, anchor);
      const onDoc = (event) => { if (!node.contains(event.target)) closeMenu(); };
      const onKey = (event) => { if (event.key === "Escape") closeMenu(); };
      const onReflow = () => { if (menuState && menuState.node === node) placeMenu(node, anchor); };
      document.addEventListener("mousedown", onDoc, true);
      document.addEventListener("keydown", onKey, true);
      window.addEventListener("resize", onReflow);
      window.addEventListener("scroll", onReflow, true);
      // 必须登记状态：closeMenu() 只处理 menuState 里记着的那一份，
      // 漏了这一步菜单就永远关不掉，而且每次点击都会再叠一层。
      menuState = { node, onDoc, onKey, onReflow };
      node.firstElementChild?.focus({ preventScroll: true });
    }

    // 只有 composer 已就绪、但锚点长期认不到（Codex 改版）才退回 Codex++ 的
    // 动作槽。composer 没渲染出来时永远不降级——3 秒兜底是挂错位置的根源，
    // 现在改为 20 秒宽限且注册前最后一刻仍会先试挂载。
    function scheduleFallback() {
      if (fallbackTimer || fallbackInstalled || triggerNode || disposed) return;
      fallbackTimer = window.setTimeout(() => {
        fallbackTimer = null;
        if (disposed || triggerNode) return;
        // 兜底前最后一道闸：composer 若还没就绪，继续等待而不是降级。
        if (!composerReady()) {
          startReadyRetry();
          return;
        }
        const anchor = findMicButton() || findPermissionButton();
        if (anchor && anchor.parentElement) {
          mountTrigger();
          return;
        }
        diag("fallback", { note: "锚点始终未命中，改用动作槽" });
        try {
          ctx.registerComposerAction({
            label: "截图",
            icon: ICON,
            onActivate: () => { openMenu(null); },
          });
          fallbackInstalled = true;
        } catch (error) {
          fail(error);
        }
      }, 20000);
    }

    // ---- 抓图：后端 + 分块取回 ----
    async function grab(hide) {
      const started = await ctx.backend.call("startCapture", { hide });
      if (started?.error) throw new Error(started.error);
      const token = started?.token;
      if (!token) throw new Error("helper");
      try {
        const deadline = Date.now() + DEADLINE_MS;
        let status;
        while (!disposed && Date.now() < deadline) {
          status = await ctx.backend.call("captureStatus", { token });
          if (!status || status.state !== "pending") break;
          await sleep(POLL_MS);
        }
        if (disposed || status?.state === "cancelled") return null;
        if (status?.error) throw new Error(status.error);
        if (status?.state !== "ready") throw new Error("expired");
        if (!Number.isInteger(status.chunks) || status.chunks < 1 || status.chunks > 24) throw new Error("helper");
        const parts = [];
        for (let index = 0; index < status.chunks; index += 1) {
          if (disposed) return null;
          const part = await ctx.backend.call("captureChunk", { token, index });
          if (!part || typeof part.data !== "string") throw new Error(part?.error || "expired");
          parts.push(part.data);
        }
        const raw = atob(parts.join(""));
        const bytes = Uint8Array.from(raw, (character) => character.charCodeAt(0));
        const mime = status.mime === "image/jpeg" ? "image/jpeg" : "image/png";
        return { bytes, mime };
      } finally {
        try { await ctx.backend.call("releaseCapture", { token }); } catch { /* 已过期 */ }
      }
    }

    async function capture(hide) {
      closeMenu();
      if (pending) {
        toast("截图进行中，请稍候。", "info");
        return;
      }
      if (!ctx.backend || typeof ctx.backend.call !== "function") {
        toast("当前 Codex++ 未提供常驻后台能力，截图不可用。", "error");
        return;
      }
      pending = true;
      try {
        const shot = await grab(hide === true);
        if (!shot || disposed) return;
        const edited = await showAnnotator(shot);
        if (!edited) return; // 编辑界面里取消：与 DSH 端一样静默结束
        await deliver(edited);
      } catch (error) {
        if (!disposed) toast(ERRORS[error?.message] || "截图失败，请重试。", "error");
        fail(error);
      } finally {
        pending = false;
        picking = false;
      }
    }

    // ---- 交付：把编辑后的图放进 Codex 输入框 ----
    async function deliver({ bytes, mime }) {
      const editor = findEditor();
      if (!editor) {
        toast("没找到 Codex 输入框，请先点一下输入框再截图。", "warn");
        return;
      }
      const suffix = mime === "image/jpeg" ? "jpg" : "png";
      const file = new File([bytes], "screenshot-" + Date.now() + "." + suffix, { type: mime });
      const transfer = new DataTransfer();
      transfer.items.add(file);
      try { editor.focus({ preventScroll: true }); } catch { /* 可能已卸载 */ }
      let handled = false;
      try {
        const event = new ClipboardEvent("paste", {
          bubbles: true, cancelable: true, composed: true, clipboardData: transfer,
        });
        handled = !editor.dispatchEvent(event);
      } catch (error) {
        fail(error);
      }
      if (handled) {
        toast("截图已放入输入框，确认后再发送。", "success");
        return;
      }
      try {
        if (ctx.config?.copyToClipboard !== false && navigator.clipboard && typeof window.ClipboardItem === "function") {
          await navigator.clipboard.write([new ClipboardItem({ [mime]: new Blob([bytes], { type: mime }) })]);
          toast("输入框没有接收图片，已复制到剪贴板，请按 Ctrl+V。", "warn");
          return;
        }
      } catch { /* 剪贴板不可用 */ }
      toast("输入框没有接收图片附件，请重试。", "warn");
    }

    // ---- 编辑界面（与 DSH 端 showAnnotator 同一套流程）----
    // 1) 整屏遮罩 + 与窗口等大的 canvas，截图按 80% 上限缩放居中，蓝框 + 原始像素尺寸；
    // 2) 标注画在独立 annCanvas 上（pointer-events:none），坐标即窗口坐标；
    // 3) 工具栏常驻：5 种工具 + 5 色 + 确认/取消；
    // 4) 点图片以外区域或按 Esc 取消；
    // 5) 确认后导出整张截图（标注按 1/scale、-offX/-offY 换算回原图像素）。
    function showAnnotator({ bytes, mime }) {
      return new Promise((resolve) => {
        const img = new Image();
        img.onerror = () => {
          toast("截图图片解码失败。", "error");
          resolve(null);
        };
        img.onload = () => {
          if (!img.width || !img.height) {
            toast("截图图片尺寸无效。", "error");
            resolve(null);
            return;
          }
          const W = window.innerWidth;
          const H = window.innerHeight;
          const overlay = mark(document.createElement("div"));
          overlay.setAttribute("data-dsh-shot-overlay", "");
          Object.assign(overlay.style, {
            position: "fixed", inset: "0", zIndex: "2147483646",
            background: "rgba(0,0,0,.5)", cursor: "default", userSelect: "none",
          });
          const canvas = document.createElement("canvas");
          canvas.width = W;
          canvas.height = H;
          Object.assign(canvas.style, { position: "absolute", inset: "0" });
          const cctx = canvas.getContext("2d");
          overlay.appendChild(canvas);

          const maxW = Math.floor(W * 0.8);
          const maxH = Math.floor(H * 0.8);
          const scale = Math.min(maxW / img.width, maxH / img.height, 1);
          const showW = Math.max(1, Math.round(img.width * scale));
          const showH = Math.max(1, Math.round(img.height * scale));
          const offX = Math.round((W - showW) / 2);
          const offY = Math.round((H - showH) / 2);
          cctx.drawImage(img, offX, offY, showW, showH);
          cctx.strokeStyle = "#4f8cff";
          cctx.lineWidth = 1;
          cctx.strokeRect(offX + 0.5, offY + 0.5, showW, showH);
          cctx.fillStyle = "rgba(0,0,0,.75)";
          cctx.fillRect(offX, offY - 24, 130, 20);
          cctx.fillStyle = "#fff";
          cctx.font = "12px monospace";
          cctx.fillText(img.width + " x " + img.height, offX + 6, offY - 9);

          const annCanvas = document.createElement("canvas");
          annCanvas.width = W;
          annCanvas.height = H;
          Object.assign(annCanvas.style, { position: "absolute", inset: "0", pointerEvents: "none" });
          overlay.appendChild(annCanvas);
          const annCtx = annCanvas.getContext("2d");

          const toolbar = mark(document.createElement("div"));
          toolbar.setAttribute("data-dsh-shot-toolbar", "");
          Object.assign(toolbar.style, {
            position: "absolute", display: "flex", zIndex: "11",
            background: "rgba(30,30,30,.95)", borderRadius: "8px",
            padding: "6px", gap: "6px", alignItems: "center",
            boxShadow: "0 4px 16px rgba(0,0,0,.5)",
          });
          overlay.appendChild(toolbar);

          let annMode = null;
          let annColor = COLORS[0];
          const annShapes = [];
          let annDraft = null;
          let penPts = null;
          let textInput = null;
          let done = false;

          function drawShape(targetCtx, shape) {
            targetCtx.strokeStyle = shape.color;
            targetCtx.fillStyle = shape.color;
            targetCtx.lineWidth = 2;
            const x1 = Math.min(shape.x1, shape.x2);
            const y1 = Math.min(shape.y1, shape.y2);
            const w = Math.abs(shape.x2 - shape.x1);
            const h = Math.abs(shape.y2 - shape.y1);
            if (shape.type === "rect") {
              targetCtx.strokeRect(x1, y1, w, h);
            } else if (shape.type === "ellipse") {
              targetCtx.beginPath();
              targetCtx.ellipse(x1 + w / 2, y1 + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
              targetCtx.stroke();
            } else if (shape.type === "arrow") {
              const ang = Math.atan2(shape.y2 - shape.y1, shape.x2 - shape.x1);
              const head = 12;
              targetCtx.beginPath();
              targetCtx.moveTo(shape.x1, shape.y1);
              targetCtx.lineTo(shape.x2, shape.y2);
              targetCtx.stroke();
              targetCtx.beginPath();
              targetCtx.moveTo(shape.x2, shape.y2);
              targetCtx.lineTo(shape.x2 - head * Math.cos(ang - Math.PI / 6), shape.y2 - head * Math.sin(ang - Math.PI / 6));
              targetCtx.lineTo(shape.x2 - head * Math.cos(ang + Math.PI / 6), shape.y2 - head * Math.sin(ang + Math.PI / 6));
              targetCtx.closePath();
              targetCtx.fill();
            } else if (shape.type === "pen") {
              if (shape.points && shape.points.length > 1) {
                targetCtx.beginPath();
                targetCtx.moveTo(shape.points[0][0], shape.points[0][1]);
                for (let i = 1; i < shape.points.length; i += 1) targetCtx.lineTo(shape.points[i][0], shape.points[i][1]);
                targetCtx.stroke();
              }
            } else if (shape.type === "text") {
              targetCtx.font = "16px sans-serif";
              targetCtx.fillText(shape.text || "", shape.x1, shape.y1);
            }
          }

          function redrawAnnotations() {
            annCtx.clearRect(0, 0, W, H);
            for (const shape of annShapes) drawShape(annCtx, shape);
            if (annDraft) drawShape(annCtx, annDraft);
          }

          function clampToSelection(px, py) {
            return [
              Math.max(offX, Math.min(px, offX + showW)),
              Math.max(offY, Math.min(py, offY + showH)),
            ];
          }

          function finishSelection() {
            const out = document.createElement("canvas");
            out.width = img.width;
            out.height = img.height;
            const outCtx = out.getContext("2d");
            outCtx.drawImage(img, 0, 0);
            for (const shape of annShapes) {
              outCtx.save();
              outCtx.scale(1 / scale, 1 / scale);
              outCtx.translate(-offX, -offY);
              drawShape(outCtx, shape);
              outCtx.restore();
            }
            return out;
          }

          function cleanup() {
            if (textInput) {
              textInput.remove();
              textInput = null;
            }
            document.removeEventListener("keydown", onKey, true);
            overlay.remove();
          }

          function finish(outcome) {
            if (done) return;
            done = true;
            cleanup();
            resolve(outcome);
          }

          function onKey(event) {
            if (textInput && event.key !== "Escape") return;
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            finish(null);
          }
          document.addEventListener("keydown", onKey, true);

          function showTextInput(x, y) {
            if (textInput) textInput.remove();
            textInput = mark(document.createElement("input"));
            textInput.type = "text";
            textInput.placeholder = "输入文字，回车确认";
            textInput.setAttribute("data-dsh-shot-toolbar", "");
            Object.assign(textInput.style, {
              position: "absolute", left: x + "px", top: y + "px",
              background: "rgba(0,0,0,.85)", color: annColor,
              border: "1px solid " + annColor, borderRadius: "4px",
              padding: "4px 8px", fontSize: "14px", zIndex: "12",
              outline: "none", fontFamily: "inherit",
            });
            overlay.appendChild(textInput);
            textInput.focus();
            textInput.addEventListener("keydown", (event) => {
              event.stopPropagation();
              if (event.key === "Enter") {
                const value = textInput.value.trim();
                if (value) annShapes.push({ type: "text", color: annColor, x1: x, y1: y + 14, x2: x, y2: y, text: value });
                textInput.remove();
                textInput = null;
                redrawAnnotations();
              } else if (event.key === "Escape") {
                textInput.remove();
                textInput = null;
              }
            });
            textInput.addEventListener("blur", () => {
              if (textInput && !textInput.value.trim()) {
                textInput.remove();
                textInput = null;
              }
            });
          }

          function setAnnMode(mode) {
            annMode = mode;
            toolbar.querySelectorAll("[data-dsh-ann-tool]").forEach((button) => {
              button.style.background = button.getAttribute("data-dsh-ann-tool") === mode
                ? "rgba(79,140,255,.5)" : "rgba(255,255,255,.12)";
            });
            const colorRow = toolbar.querySelector("[data-dsh-ann-colors]");
            if (colorRow) colorRow.style.display = mode ? "flex" : "none";
            layoutToolbar();
          }

          function makeButton(label, handler, primary) {
            const button = mark(document.createElement("button"));
            button.type = "button";
            button.setAttribute("data-dsh-shot-toolbar", "");
            button.textContent = label;
            Object.assign(button.style, {
              padding: "5px 12px", borderRadius: "6px", border: "none", cursor: "pointer",
              fontSize: "13px", color: "#e6e6e6",
              background: primary ? "#4f8cff" : "rgba(255,255,255,.12)",
            });
            button.addEventListener("click", (event) => {
              event.stopPropagation();
              handler();
            });
            toolbar.appendChild(button);
            return button;
          }

          // 工具行 + 颜色行（与 DSH 端一致：选工具后才展开颜色）
          const bar = mark(document.createElement("div"));
          bar.setAttribute("data-dsh-ann-bar", "");
          Object.assign(bar.style, { display: "flex", gap: "4px", alignItems: "center", marginRight: "4px" });
          for (const [mode, label] of TOOLS) {
            const button = mark(document.createElement("button"));
            button.type = "button";
            button.setAttribute("data-dsh-shot-toolbar", "");
            button.setAttribute("data-dsh-ann-tool", mode);
            button.textContent = label;
            Object.assign(button.style, {
              padding: "4px 8px", borderRadius: "5px", border: "none", cursor: "pointer",
              fontSize: "12px", color: "#e6e6e6", background: "rgba(255,255,255,.12)",
            });
            button.addEventListener("click", (event) => {
              event.stopPropagation();
              setAnnMode(annMode === mode ? null : mode);
            });
            bar.appendChild(button);
          }
          const colorRow = mark(document.createElement("div"));
          colorRow.setAttribute("data-dsh-ann-colors", "");
          Object.assign(colorRow.style, { display: "none", gap: "3px", alignItems: "center" });
          for (const color of COLORS) {
            const dot = mark(document.createElement("button"));
            dot.type = "button";
            dot.setAttribute("data-dsh-shot-toolbar", "");
            Object.assign(dot.style, {
              width: "18px", height: "18px", borderRadius: "50%", background: color,
              border: color === annColor ? "2px solid #fff" : "1px solid rgba(255,255,255,.3)",
              cursor: "pointer", padding: "0",
            });
            dot.addEventListener("click", (event) => {
              event.stopPropagation();
              annColor = color;
              colorRow.querySelectorAll("button").forEach((item) => {
                item.style.border = "1px solid rgba(255,255,255,.3)";
              });
              dot.style.border = "2px solid #fff";
            });
            colorRow.appendChild(dot);
          }
          bar.appendChild(colorRow);
          toolbar.appendChild(bar);

          makeButton("✓ 确认", () => {
            try {
              const out = finishSelection();
              out.toBlob(async (blob) => {
                if (!blob) {
                  finish(null);
                  return;
                }
                const buffer = new Uint8Array(await blob.arrayBuffer());
                finish({ bytes: buffer, mime: blob.type || mime });
              }, "image/png");
            } catch (error) {
              fail(error);
              finish(null);
            }
          }, true);
          makeButton("✖ 取消", () => finish(null));

          function layoutToolbar() {
            const width = toolbar.offsetWidth || 480;
            const height = toolbar.offsetHeight || 44;
            let left = Math.round(offX + (showW - width) / 2);
            let top = offY + showH + 10;
            if (top + height > H) top = offY - height - 10;
            if (top < 4) top = 4;
            if (left < 4) left = 4;
            if (left + width > W - 4) left = W - width - 4;
            toolbar.style.left = left + "px";
            toolbar.style.top = top + "px";
          }

          overlay.addEventListener("mousedown", (event) => {
            if (event.target.closest("[data-dsh-shot-toolbar]")) return;
            if (textInput) return;
            if (annMode) {
              const [ax, ay] = clampToSelection(event.clientX, event.clientY);
              if (annMode === "pen") {
                penPts = [[ax, ay]];
                annDraft = { type: "pen", color: annColor, points: penPts };
              } else if (annMode === "text") {
                showTextInput(ax, ay);
              } else {
                annDraft = { type: annMode, color: annColor, x1: ax, y1: ay, x2: ax, y2: ay };
              }
              return;
            }
            const inSelection = event.clientX >= offX && event.clientX <= offX + showW &&
              event.clientY >= offY && event.clientY <= offY + showH;
            if (!inSelection) finish(null);
          });
          overlay.addEventListener("mousemove", (event) => {
            if (!annMode || !annDraft) return;
            const [ax, ay] = clampToSelection(event.clientX, event.clientY);
            if (annMode === "pen") {
              penPts.push([ax, ay]);
            } else {
              annDraft.x2 = ax;
              annDraft.y2 = ay;
            }
            redrawAnnotations();
          });
          overlay.addEventListener("mouseup", () => {
            if (!annMode || !annDraft) return;
            if (annMode === "pen") {
              if (penPts.length > 1) annShapes.push({ type: "pen", color: annColor, points: penPts.slice() });
            } else {
              const dx = Math.abs(annDraft.x2 - annDraft.x1);
              const dy = Math.abs(annDraft.y2 - annDraft.y1);
              if (dx > 3 || dy > 3) annShapes.push(annDraft);
            }
            annDraft = null;
            penPts = null;
            redrawAnnotations();
          });

          document.body.appendChild(overlay);
          layoutToolbar();
          try {
            const observer = new ResizeObserver(() => layoutToolbar());
            observer.observe(toolbar);
          } catch { /* ResizeObserver 不可用时忽略 */ }
        };
        img.src = "data:" + mime + ";base64," + base64Of(bytes);
      });
    }

    function base64Of(bytes) {
      let binary = "";
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
      }
      return btoa(binary);
    }

    // ---- 注册与挂载 ----
    function register(label, install) {
      try {
        install();
      } catch (error) {
        fail(error);
        console.warn("[" + ID + "] " + label + " 注册失败：", error?.message || error);
      }
    }

    ctx.effect(() => {
      const style = mark(document.createElement("style"));
      style.id = "codex-plus-ext-" + ID + "-style";
      style.textContent = `
        [${TRIGGER_ATTR}] {
          display: inline-grid !important; place-items: center !important;
          align-items: center !important; justify-items: center !important;
          justify-content: center !important; align-content: center !important;
          flex: 0 0 auto; align-self: center;
          inline-size: var(--size-token-button-composer, 28px);
          block-size: var(--size-token-button-composer, 28px);
          padding: 0 !important; margin: 0; border: 0; border-radius: 50%; background: transparent;
          color: var(--color-text-tertiary, currentColor); cursor: pointer; -webkit-app-region: no-drag;
          vertical-align: middle;
        }
        [${TRIGGER_ATTR}] * { box-sizing: border-box; }
        [${TRIGGER_ATTR}]:hover { background: var(--color-token-list-hover-background, var(--codex-plus-bg-hover, rgba(127,127,127,.16))); }
        [${TRIGGER_ATTR}]:focus-visible { outline: 2px solid var(--color-ring, currentColor); outline-offset: -2px; }
        [${TRIGGER_ATTR}] svg {
          width: 16px; height: 16px; pointer-events: none;
          display: block !important; margin: 0 !important;
          position: static !important; transform: none !important;
          max-width: 100%; max-height: 100%;
          place-self: center !important;
        }
      `;
      document.head.appendChild(style);
      mountTrigger();
      warmupBackend();
      return () => {
        disposed = true;
        stopReadyRetry();
        if (fallbackTimer) {
          window.clearTimeout(fallbackTimer);
          fallbackTimer = null;
        }
        closeMenu();
        removeTrigger();
        style.remove();
      };
    });

    // Codex 重建输入区后补回按钮（不自己开 MutationObserver）。
    try {
      ctx.onScan(() => mountTrigger(), { phase: "light" });
    } catch (error) {
      fail(error);
    }

    // 兜底入口：锚点定位不到时至少还能从 Codex++ 的动作槽触发。
    register("斜杠命令", () => {
      ctx.registerCommand({
        name: "screenshot",
        description: "框选屏幕区域，编辑后加入输入框",
        run: () => { void capture(false); },
      });
    });

    register("快捷键", () => {
      const key = String(ctx.config?.shortcut || "").trim();
      if (!key) return;
      ctx.registerShortcut({ key, run: () => { void capture(false); } });
    });
  });
}
