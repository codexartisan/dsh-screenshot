// @local/dsh-screenshot — client side.
// Ported from the Codex++ plugin "screenshot" v1.1.0 renderer.js.
//
// The capture → annotate → commit flow mirrors the original renderer.js step by
// step: the screenshot is drawn scaled into a full-window canvas, the toolbar
// is always visible, annotations live on a separate overlay canvas in window
// coordinates, and "确认" exports the WHOLE screenshot (annotations mapped back
// to image pixels). The rubber-band crop happens one layer earlier, in the
// native picker (helper/selector.ps1): a region must be confirmed there before
// any image is returned, and this view never crops again.
//
// The only structural difference from the original is the transport: instead of
// the Codex++ llm-proxy bridge, screenshots come from this plugin's own
// authenticated host route POST /dsh-screenshot/capture (same-origin fetch).

window.__ModuleLoader__.load({
  id: '@local/dsh-screenshot',
  factory(require) {
    const React = require('react');
    const { useState, useEffect, useRef } = React;

    // ------------------------------------------------------------------ consts

    // helper 返回不带前缀的纯 base64 PNG，必须拼回 data URL 前缀才能交给 Image 解码。
    const PNG_PREFIX = 'data:image/png;base64,';
    const COLORS = ['#ff4d4f', '#faad14', '#52c41a', '#4f8cff', '#ffffff'];
    const CAMERA_SVG = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h3l2-2.5h6L17 7h3a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1Z"/><circle cx="12" cy="13.2" r="3.6"/></svg>';

    // ------------------------------------------------------------ shared state

    let busy = false;
    const busyListeners = new Set();

    function setBusy(next) {
      busy = next;
      for (const fn of busyListeners) { try { fn(busy); } catch { /* ignore */ } }
    }

    let shotMenuState = null;

    // -------------------------------------------------------------------- dom

    function toast(text) {
      const el = document.createElement('div');
      el.textContent = text;
      el.style.cssText = 'position:fixed;right:24px;bottom:24px;z-index:2147483600;background:rgba(20,20,20,.92);color:#fff;font:13px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;padding:8px 14px;border-radius:6px;box-shadow:0 6px 24px rgba(0,0,0,.35);pointer-events:none;max-width:340px;';
      document.body.appendChild(el);
      setTimeout(() => el.remove(), 2200);
    }

    // 原版 findEditor：按 contenteditable[role=textbox] → contenteditable →
    // textarea 的优先级查找可见编辑器，同优先级内取最靠下的那个。
    function findEditor() {
      const selectors = [
        '[contenteditable="true"][role="textbox"]',
        '[contenteditable="true"]',
        'textarea',
      ];
      for (const selector of selectors) {
        const nodes = Array.from(document.querySelectorAll(selector))
          .filter((node) => {
            const rect = node.getBoundingClientRect();
            const style = getComputedStyle(node);
            return node.isConnected && rect.width > 0 && rect.height > 0 &&
              style.display !== 'none' && style.visibility !== 'hidden';
          })
          .sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
        if (nodes[0]) return nodes[0];
      }
      return null;
    }

    function canvasToBlob(canvas) {
      return new Promise((resolve, reject) => {
        canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('PNG 编码失败'))), 'image/png');
      });
    }

    // 原版 commitBlob：派发 paste 事件把图片交给输入框，再尝试写系统剪贴板。
    // 不主动 focus 编辑器，避免窗口被激活/前置。
    async function commitBlob(blob) {
      let pasted = false;
      try {
        const editor = findEditor();
        if (!editor) throw new Error('未找到输入框');
        const file = new File([blob], 'screenshot.png', { type: 'image/png' });
        const data = new DataTransfer();
        data.items.add(file);
        editor.dispatchEvent(new ClipboardEvent('paste', {
          clipboardData: data,
          bubbles: true,
          cancelable: true,
        }));
        pasted = true;
      } catch (e) {
        console.debug('[dsh-screenshot] paste dispatch failed', e);
      }
      let clipOk = false;
      try {
        if (navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
          await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
          clipOk = true;
        }
      } catch (e) {
        console.debug('[dsh-screenshot] clipboard write failed', e);
      }
      return { pasted, clipOk };
    }

    // -------------------------------------------------------------- transport

    async function callHost(hide) {
      const res = await fetch('/dsh-screenshot/capture', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hide: hide === true }),
      });
      if (!res.ok) {
        let message = '截图服务不可用 (' + res.status + ')';
        try {
          const j = await res.json();
          if (j && j.error) message = j.error;
        } catch { /* keep default */ }
        throw new Error(message);
      }
      const data = await res.json();
      if (data && data.cancelled) return { cancelled: true };
      if (!data || data.ok !== true || typeof data.base64 !== 'string' || !data.base64) {
        return { error: (data && data.error) || '截图 helper 没有返回图片' };
      }
      return { base64: data.base64, width: data.width || 0, height: data.height || 0 };
    }

    // 冷启动提醒：worker 未就绪时遮罩还要 1-2 秒才出现，那段时间屏幕看起来完全正常，
    // 用户会提前按下鼠标 —— 按下会被 Harness 窗口吃掉（窗口被激活/高亮），框选开始不了。
    async function warmHint() {
      try {
        const res = await fetch('/dsh-screenshot/health', { credentials: 'same-origin' });
        if (!res.ok) return;
        const h = await res.json();
        if (h && h.ok === true && h.workerReady !== true) {
          toast('正在启动截图服务（约 1-2 秒）：等屏幕变暗后再按住左键拖框');
        }
      } catch { /* 探测失败不影响截图本身 */ }
    }

    // 原版 takeScreenshot：抓图 → 标注（Promise）→ 依据 pasted 决定提示语。
    // busy 覆盖整个「抓图 + 标注 + 提交」过程。
    async function takeScreenshot(hide) {
      if (busy) { toast('截图进行中，请稍候'); return; }
      closeShotMenu();
      setBusy(true);
      try {
        await warmHint();
        const result = await callHost(hide);
        if (!result || result.cancelled) return;
        if (result.error) throw new Error(result.error);
        const outcome = await showAnnotator(result.base64);
        if (outcome && outcome.failed) throw new Error(outcome.error || '标注视图启动失败');
        if (!outcome) return; // 用户在标注视图内取消：与原版一样不提示
        toast(outcome.pasted
          ? '截图已加入输入框'
          : '截图已复制到剪贴板，请 Ctrl+V 粘贴发送');
      } catch (error) {
        const detail = String(error?.message || error || '').slice(0, 160);
        toast(`截图失败：${detail || '请确认截图 helper 正在运行'}`);
      } finally {
        setBusy(false);
      }
    }

    // -------------------------------------------------------------- annotator

    // 与原版 showAnnotator 逐步骤一致：
    // 1) 整屏遮罩 + 与窗口等大的 canvas，截图按 80% 上限缩放居中绘制，
    //    画蓝色边框并标注原始像素尺寸；
    // 2) 标注画在独立的 annCanvas 上（pointerEvents:none），坐标即窗口坐标；
    // 3) 工具栏常驻，含 5 种标注工具 + 5 色 + 确认/取消；
    // 4) 点图片以外的区域或按 Esc 取消；
    // 5) 确认后导出**整张**截图（标注按 1/scale、-offX/-offY 换算回原图像素），
    //    转 PNG 后 commitBlob，最后以 {pasted, clipOk, width, height} resolve。
    function showAnnotator(base64) {
      return new Promise((resolve) => {
        const img = new Image();
        img.onerror = () => {
          console.debug('[dsh-screenshot] captured image decode failed');
          resolve({ failed: true, error: '截图图片解码失败' });
        };
        img.onload = () => {
          if (!img.width || !img.height) {
            resolve({ failed: true, error: '截图图片尺寸无效' });
            return;
          }
          const W = window.innerWidth;
          const H = window.innerHeight;
          const overlay = document.createElement('div');
          overlay.setAttribute('data-dsh-shot-overlay', '1');
          Object.assign(overlay.style, {
            position: 'fixed', inset: '0', zIndex: '2147483646',
            background: 'rgba(0,0,0,.5)', cursor: 'default', userSelect: 'none',
          });
          const canvas = document.createElement('canvas');
          canvas.width = W; canvas.height = H;
          Object.assign(canvas.style, { position: 'absolute', inset: '0' });
          const ctx = canvas.getContext('2d');
          overlay.appendChild(canvas);
          document.body.appendChild(overlay);

          const maxW = Math.floor(W * 0.8), maxH = Math.floor(H * 0.8);
          const scale = Math.min(maxW / img.width, maxH / img.height, 1);
          const showW = Math.max(1, Math.round(img.width * scale));
          const showH = Math.max(1, Math.round(img.height * scale));
          const offX = Math.round((W - showW) / 2);
          const offY = Math.round((H - showH) / 2);
          ctx.drawImage(img, offX, offY, showW, showH);
          ctx.strokeStyle = '#4f8cff';
          ctx.lineWidth = 1;
          ctx.strokeRect(offX + 0.5, offY + 0.5, showW, showH);
          ctx.fillStyle = 'rgba(0,0,0,.75)';
          ctx.fillRect(offX, offY - 24, 130, 20);
          ctx.fillStyle = '#fff';
          ctx.font = '12px monospace';
          ctx.fillText(img.width + ' x ' + img.height, offX + 6, offY - 9);

          const toolbar = document.createElement('div');
          toolbar.setAttribute('data-dsh-shot-toolbar', '1');
          Object.assign(toolbar.style, {
            position: 'absolute', display: 'none', zIndex: '11',
            background: 'rgba(30,30,30,.95)', borderRadius: '8px',
            padding: '6px', gap: '6px', boxShadow: '0 4px 16px rgba(0,0,0,.5)',
          });
          overlay.appendChild(toolbar);

          const annCanvas = document.createElement('canvas');
          annCanvas.width = W; annCanvas.height = H;
          Object.assign(annCanvas.style, { position: 'absolute', inset: '0', pointerEvents: 'none' });
          overlay.appendChild(annCanvas);
          const annCtx = annCanvas.getContext('2d');

          let annMode = null;
          let annColor = COLORS[0];
          const annShapes = [];
          let annDraft = null;
          let penPts = null;
          let textInput = null;
          let done = false;
          let toolbarObserver = null;

          function drawShape(targetCtx, shape) {
            targetCtx.strokeStyle = shape.color;
            targetCtx.fillStyle = shape.color;
            targetCtx.lineWidth = 2;
            const x1 = Math.min(shape.x1, shape.x2), y1 = Math.min(shape.y1, shape.y2);
            const w = Math.abs(shape.x2 - shape.x1), h = Math.abs(shape.y2 - shape.y1);
            if (shape.type === 'rect') {
              targetCtx.strokeRect(x1, y1, w, h);
            } else if (shape.type === 'ellipse') {
              targetCtx.beginPath();
              targetCtx.ellipse(x1 + w / 2, y1 + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
              targetCtx.stroke();
            } else if (shape.type === 'arrow') {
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
            } else if (shape.type === 'pen') {
              if (shape.points && shape.points.length > 1) {
                targetCtx.beginPath();
                targetCtx.moveTo(shape.points[0][0], shape.points[0][1]);
                for (let i = 1; i < shape.points.length; i += 1) targetCtx.lineTo(shape.points[i][0], shape.points[i][1]);
                targetCtx.stroke();
              }
            } else if (shape.type === 'text') {
              targetCtx.font = '16px sans-serif';
              targetCtx.fillText(shape.text || '', shape.x1, shape.y1);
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

          // 导出整张截图：先铺原图，再把窗口坐标下的标注换算回原图像素。
          function finishSelection() {
            const out = document.createElement('canvas');
            out.width = img.width; out.height = img.height;
            const outCtx = out.getContext('2d');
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

          function finish(outcome) {
            if (done) return;
            done = true;
            toolbarObserver?.disconnect();
            toolbarObserver = null;
            document.removeEventListener('keydown', onKey, true);
            overlay.remove();
            resolve(outcome);
          }

          function cancel() {
            finish(null);
          }

          function onKey(event) {
            if (textInput && event.key !== 'Escape') return;
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              cancel();
            }
          }
          document.addEventListener('keydown', onKey, true);

          function showTextInput(x, y) {
            if (textInput) textInput.remove();
            textInput = document.createElement('input');
            textInput.type = 'text';
            textInput.placeholder = '输入文字，回车确认';
            Object.assign(textInput.style, {
              position: 'absolute', left: x + 'px', top: y + 'px',
              background: 'rgba(0,0,0,.85)', color: annColor,
              border: '1px solid ' + annColor, borderRadius: '4px',
              padding: '4px 8px', fontSize: '14px', zIndex: '12',
              outline: 'none', fontFamily: 'inherit',
            });
            textInput.setAttribute('data-dsh-shot-toolbar', '1');
            overlay.appendChild(textInput);
            textInput.focus();
            textInput.addEventListener('keydown', (event) => {
              event.stopPropagation();
              if (event.key === 'Enter') {
                const value = textInput.value.trim();
                if (value) annShapes.push({ type: 'text', color: annColor, x1: x, y1: y + 14, x2: x, y2: y, text: value });
                textInput.remove();
                textInput = null;
                redrawAnnotations();
              } else if (event.key === 'Escape') {
                textInput.remove();
                textInput = null;
              }
            });
            textInput.addEventListener('blur', () => {
              if (textInput && !textInput.value.trim()) {
                textInput.remove();
                textInput = null;
              }
            });
          }

          function setAnnMode(mode) {
            annMode = mode;
            toolbar.querySelectorAll('[data-dsh-ann-tool]').forEach((button) => {
              button.style.background = button.getAttribute('data-dsh-ann-tool') === mode
                ? 'rgba(79,140,255,.5)' : 'rgba(255,255,255,.12)';
            });
            const colorRow = toolbar.querySelector('[data-dsh-ann-colors]');
            if (colorRow) colorRow.style.display = mode ? 'flex' : 'none';
            // 颜色行显隐会改变工具栏宽度，重新居中避免视觉偏移。
            layoutToolbar();
          }

          function buildAnnotationBar() {
            const bar = document.createElement('div');
            bar.setAttribute('data-dsh-ann-bar', '1');
            Object.assign(bar.style, { display: 'flex', gap: '4px', alignItems: 'center', marginRight: '4px' });
            const tools = [
              ['rect', '□ 矩形'], ['ellipse', '○ 圆'], ['arrow', '→ 箭头'],
              ['pen', '✎ 画笔'], ['text', 'T 文字'],
            ];
            for (const [mode, label] of tools) {
              const button = document.createElement('button');
              button.textContent = label;
              button.setAttribute('data-dsh-shot-toolbar', '1');
              button.setAttribute('data-dsh-ann-tool', mode);
              Object.assign(button.style, {
                padding: '4px 8px', borderRadius: '5px', border: 'none', cursor: 'pointer',
                fontSize: '12px', color: '#e6e6e6', background: 'rgba(255,255,255,.12)',
              });
              button.onclick = (event) => {
                event.stopPropagation();
                setAnnMode(annMode === mode ? null : mode);
              };
              bar.appendChild(button);
            }
            const colorRow = document.createElement('div');
            colorRow.setAttribute('data-dsh-ann-colors', '1');
            Object.assign(colorRow.style, { display: 'none', gap: '3px', alignItems: 'center' });
            for (const color of COLORS) {
              const dot = document.createElement('button');
              dot.setAttribute('data-dsh-shot-toolbar', '1');
              Object.assign(dot.style, {
                width: '18px', height: '18px', borderRadius: '50%',
                background: color,
                border: color === annColor ? '2px solid #fff' : '1px solid rgba(255,255,255,.3)',
                cursor: 'pointer', padding: '0',
              });
              dot.onclick = (event) => {
                event.stopPropagation();
                annColor = color;
                colorRow.querySelectorAll('button').forEach((item) => {
                  item.style.border = '1px solid rgba(255,255,255,.3)';
                });
                dot.style.border = '2px solid #fff';
              };
              colorRow.appendChild(dot);
            }
            bar.appendChild(colorRow);
            toolbar.insertBefore(bar, toolbar.firstChild);
          }
          buildAnnotationBar();

          function makeButton(label, handler, primary) {
            const button = document.createElement('button');
            button.textContent = label;
            button.setAttribute('data-dsh-shot-toolbar', '1');
            Object.assign(button.style, {
              padding: '5px 12px', borderRadius: '6px', border: 'none', cursor: 'pointer',
              fontSize: '13px', color: '#e6e6e6',
              background: primary ? '#4f8cff' : 'rgba(255,255,255,.12)',
            });
            button.onclick = (event) => {
              event.stopPropagation();
              handler();
            };
            toolbar.appendChild(button);
          }

          makeButton('✓ 确认', async () => {
            try {
              const out = finishSelection();
              const blob = await canvasToBlob(out);
              const outcome = await commitBlob(blob);
              finish({ ...outcome, width: img.width, height: img.height });
            } catch (error) {
              console.debug('[dsh-screenshot] annotation confirm failed', error);
              finish({ pasted: false, clipOk: false });
            }
          }, true);
          makeButton('✖ 取消', cancel);

          function layoutToolbar() {
            toolbar.style.display = 'flex';
            const width = toolbar.offsetWidth || 480;
            const height = toolbar.offsetHeight || 44;
            // 横向在截图区域内居中（截图本身居中于窗口，故视觉上与窗口居中一致）。
            let left = Math.round(offX + (showW - width) / 2);
            let top = offY + showH + 10;
            if (top + height > H) top = offY - height - 10;
            if (top < 4) top = 4;
            if (left < 4) left = 4;
            if (left + width > W - 4) left = W - width - 4;
            toolbar.style.left = left + 'px';
            toolbar.style.top = top + 'px';
          }
          layoutToolbar();
          // 工具栏尺寸变化（颜色行出现、字体加载等）时保持横向居中。
          try {
            toolbarObserver = new ResizeObserver(() => layoutToolbar());
            toolbarObserver.observe(toolbar);
          } catch { /* ResizeObserver 不可用时忽略 */ }

          overlay.addEventListener('mousedown', (event) => {
            if (event.target.closest('[data-dsh-shot-toolbar]')) return;
            if (textInput) return;
            if (annMode) {
              const [ax, ay] = clampToSelection(event.clientX, event.clientY);
              if (annMode === 'pen') {
                penPts = [[ax, ay]];
                annDraft = { type: 'pen', color: annColor, points: penPts };
              } else if (annMode === 'text') {
                showTextInput(ax, ay);
              } else {
                annDraft = { type: annMode, color: annColor, x1: ax, y1: ay, x2: ax, y2: ay };
              }
              return;
            }
            const inSelection = event.clientX >= offX && event.clientX <= offX + showW &&
              event.clientY >= offY && event.clientY <= offY + showH;
            if (!inSelection) cancel();
          });
          overlay.addEventListener('mousemove', (event) => {
            if (!annMode || !annDraft) return;
            const [ax, ay] = clampToSelection(event.clientX, event.clientY);
            if (annMode === 'pen') {
              penPts.push([ax, ay]);
            } else {
              annDraft.x2 = ax;
              annDraft.y2 = ay;
            }
            redrawAnnotations();
          });
          overlay.addEventListener('mouseup', () => {
            if (!annMode || !annDraft) return;
            if (annMode === 'pen') {
              if (penPts.length > 1) annShapes.push({ type: 'pen', color: annColor, points: penPts.slice() });
            } else {
              const dx = Math.abs(annDraft.x2 - annDraft.x1);
              const dy = Math.abs(annDraft.y2 - annDraft.y1);
              if (dx > 3 || dy > 3) annShapes.push(annDraft);
            }
            annDraft = null;
            penPts = null;
            redrawAnnotations();
          });
        };
        img.src = PNG_PREFIX + base64;
      });
    }

    // -------------------------------------------------------------- shot menu

    function closeShotMenu() {
      if (!shotMenuState) return;
      const { menu, onDoc, onKey } = shotMenuState;
      shotMenuState = null;
      document.removeEventListener('mousedown', onDoc, true);
      document.removeEventListener('keydown', onKey, true);
      menu.remove();
    }

    function openShotMenu(anchor) {
      if (busy) { toast('截图进行中，请稍候'); return; }
      closeShotMenu();
      const menu = document.createElement('div');
      menu.style.cssText = 'position:fixed;z-index:2147483100;background:#1f1f1f;border:1px solid rgba(255,255,255,.16);border-radius:8px;padding:4px;min-width:190px;box-shadow:0 8px 32px rgba(0,0,0,.45);';
      const items = [
        ['screen', '截取屏幕'],
        ['hidden', '隐藏主窗口后截取'],
      ];
      for (const [id, label] of items) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = label;
        b.style.cssText = 'display:block;width:100%;text-align:left;padding:7px 10px;border:0;border-radius:5px;background:transparent;color:#eee;font:13px system-ui,-apple-system,"Segoe UI",sans-serif;cursor:pointer;';
        b.addEventListener('mouseenter', () => { b.style.background = 'rgba(255,255,255,.12)'; });
        b.addEventListener('mouseleave', () => { b.style.background = 'transparent'; });
        b.addEventListener('click', () => { closeShotMenu(); takeScreenshot(id === 'hidden'); });
        menu.appendChild(b);
      }
      document.body.appendChild(menu);
      const r = anchor && anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : null;
      const mw = menu.offsetWidth || 190;
      const mh = menu.offsetHeight || 84;
      let x = r ? r.left : 16;
      let y = r ? r.bottom + 6 : 16;
      x = Math.min(Math.max(8, x), Math.max(8, window.innerWidth - mw - 8));
      y = Math.min(Math.max(8, y), Math.max(8, window.innerHeight - mh - 8));
      menu.style.left = x + 'px';
      menu.style.top = y + 'px';
      const onDoc = (e) => { if (!menu.contains(e.target)) closeShotMenu(); };
      const onKey = (e) => { if (e.key === 'Escape') closeShotMenu(); };
      setTimeout(() => {
        document.addEventListener('mousedown', onDoc, true);
        document.addEventListener('keydown', onKey, true);
      }, 0);
      shotMenuState = { menu, onDoc, onKey };
    }

    // ----------------------------------------------------------- registration

    function onKeyDown(e) {
      if (busy) return;
      if (!(e.ctrlKey || e.metaKey) || !e.altKey || e.shiftKey) return;
      const k = String(e.key || '').toLowerCase();
      if (k === 'a') {
        e.preventDefault();
        e.stopPropagation();
        takeScreenshot(false);
      } else if (k === 's') {
        e.preventDefault();
        e.stopPropagation();
        takeScreenshot(true);
      }
    }

    return {
      inject: ['slots', 'commandUi'],
      apply(ctx) {
        document.addEventListener('keydown', onKeyDown, true);
        ctx.effect(() => () => {
          document.removeEventListener('keydown', onKeyDown, true);
          closeShotMenu();
        }, 'dsh-screenshot hotkeys');

        // Composer toolbar button (opens the shot menu; right-click opens it too).
        ctx.slots.inject('conversation.input.left', () => {
          const DockButton = () => {
            const [isBusy, setLocalBusy] = useState(busy);
            const btnRef = useRef(null);
            useEffect(() => {
              const fn = (v) => setLocalBusy(v);
              busyListeners.add(fn);
              return () => { busyListeners.delete(fn); };
            }, []);
            const open = () => openShotMenu(btnRef.current);
            return React.createElement('button', {
              ref: btnRef,
              type: 'button',
              'aria-label': '截图',
              title: '截图（Ctrl/Cmd+Alt+A；右键选择模式）',
              'aria-disabled': isBusy ? 'true' : 'false',
              onClick: open,
              onContextMenu: (e) => { e.preventDefault(); open(); },
              style: {
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                border: 'none',
                background: 'transparent',
                color: 'inherit',
                opacity: isBusy ? 0.5 : 1,
                cursor: 'pointer',
                padding: '4px',
                borderRadius: '6px',
              },
              dangerouslySetInnerHTML: { __html: CAMERA_SVG },
            });
          };
          return ctx.slots.register({
            name: 'conversation.input.left',
            id: 'dsh-screenshot-trigger',
            order: 50,
            label: '截图',
          }, DockButton);
        });

        // /screenshot command.
        // DSH 的 CommandContribution 契约：available(session) 为必填方法，
        // label/description 必须是函数（每次候选合成时调用）。缺 available
        // 会在候选合成时抛 TypeError，导致整个“+”命令菜单自动关闭。
        ctx.commandUi.register({
          name: 'screenshot',
          label: () => '截图',
          description: () => '截取屏幕并标注后插入输入框',
          available: () => true,
          ui: {
            kind: 'action',
            run() { takeScreenshot(false); },
          },
        });
      },
    };
  },
});
