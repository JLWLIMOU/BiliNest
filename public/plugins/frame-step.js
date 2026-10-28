/**
 * BiliNest 插件：逐帧播放
 * ------------------------------------------------------------
 * 视频帧率不是固定的：24 / 25 / 29.97 / 30 / 50 / 60fps 都存在。
 * 插件在播放时用 requestVideoFrameCallback 采样实际展示帧间隔，取中位数作为帧长。
 *
 * 两种界面：
 *   · 简洁模式：沿用控制条“上一帧 / 下一帧”和可配置快捷键；
 *   · 专业模式：额外提供页面底部的逐帧工作台，可选择当前秒内的任意一帧，
 *     并启用一个可拖拽、可循环播放的工作区。
 */
window.BiliNestPlugins.register({
  id: 'frame-step',

  init: function (ctx) {
    var state = {
      art: null,
      video: null,
      root: null,
      buttons: [],
      studioStepButtons: [],
      offs: [],
      keyHandler: null,
      keyUpHandler: null,
      samples: [],
      frameDuration: 1 / 30,
      lastMediaTime: null,
      frameReadVersion: 0,
      frameSeekOwned: false,
      rvfcPending: false,
      stepChain: Promise.resolve(),
      frameMode: false,
      frameHold: null,
      buttonStepDelta: 0,
      buttonStepRunning: false,
      frameInteractionActive: false,
      controlsRestoreTimer: 0,
      studio: null,
      parts: null,
      studioListeners: [],
      studioResizeObserver: null,
      studioFrameSecond: null,
      studioFrameCount: 0,
      studioFrameIndex: -1,
      frameTickNodes: [],
      frameScrub: null,
      studioRaf: 0,
      workspace: {
        enabled: false,
        start: 0,
        end: 0,
        editing: false,
        pointer: null
      },
      workspaceUserTouched: false,
      disposed: false
    };

    // 点按与长按要有明确边界：先完成一次步进，持续按住一段时间后才开始连发。
    // 否则浏览器/系统的 keyup 延迟会让一次普通点按意外跨过两帧。
    var FRAME_HOLD_DELAY_MS = 280;
    var FRAME_HOLD_INTERVAL_MS = 58;

    function median(arr) {
      var a = arr.slice().sort(function (x, y) { return x - y; });
      var n = a.length;
      if (!n) return 0;
      return n % 2 ? a[(n - 1) / 2] : (a[n / 2 - 1] + a[n / 2]) / 2;
    }

    function shortcut(name, fallback) {
      var settings = ctx.getSettings() || {};
      return String(settings[name] || fallback);
    }

    function shortcutLabel(key) {
      var labels = {
        ' ': 'Space',
        ArrowLeft: '←',
        ArrowRight: '→',
        ArrowUp: '↑',
        ArrowDown: '↓',
        Escape: 'Esc',
        Enter: 'Enter',
        Tab: 'Tab'
      };
      return labels[key] || key;
    }

    function isShortcut(e, key) {
      if (e.metaKey || e.ctrlKey || e.altKey) return false;
      return String(e.key).toLowerCase() === String(key).toLowerCase();
    }

    function clamp(value, min, max) {
      return Math.max(min, Math.min(max, value));
    }

    function frameCount() {
      return Math.max(1, Math.round(1 / state.frameDuration));
    }

    function applyFrameRateBase() {
      var v = state.video;
      var settings = ctx.getSettings() || {};
      var fps = Number(v && v.dataset ? v.dataset.bilinestFrameRate : 0);
      if (!(fps >= 1 && fps <= 240)) fps = Number(settings.fallbackFps) || 30;
      fps = clamp(fps, 1, 240);
      state.frameDuration = 1 / fps;
      updateTooltips();
    }

    function updateTooltips() {
      var fps = Math.round(1 / state.frameDuration * 10) / 10;
      var fpsText = isFinite(fps) && fps > 0 ? ' · ' + fps + ' fps' : '';
      var prev = shortcutLabel(shortcut('prevKey', ','));
      var next = shortcutLabel(shortcut('nextKey', '.'));
      state.buttons.concat(state.studioStepButtons).forEach(function (b) {
        var base = b.dataset.frameStep === '-1' ? '上一帧（' + prev + '）' : '下一帧（' + next + '）';
        b.title = base + fpsText;
      });
      if (state.parts && state.parts.fps) {
        state.parts.fps.textContent = isFinite(fps) && fps > 0 ? fps + ' fps' : '自动检测帧率';
      }
    }

    /** 采样展示帧：rVFC 每呈现一帧回调一次 */
    function sampleFrame() {
      var v = state.video;
      if (state.disposed || !v || state.rvfcPending || typeof v.requestVideoFrameCallback !== 'function') return;
      state.rvfcPending = true;
      v.requestVideoFrameCallback(function (now, meta) {
        state.rvfcPending = false;
        if (state.disposed) return;
        var t = meta.mediaTime;
        if (state.lastMediaTime != null) {
          var d = t - state.lastMediaTime;
          if (d > 0.008 && d < 0.2) {
            state.samples.push(d);
            if (state.samples.length > 16) state.samples.shift();
            var m = median(state.samples);
            if (m > 0) state.frameDuration = m;
            updateTooltips();
          }
        }
        state.lastMediaTime = t;
        if (v && !v.paused && !v.ended) sampleFrame();
      });
    }

    /** 等这次 seek 真正结束；不支持 seeked / 被浏览器取消时也要放行队列 */
    function seekTo(v, target) {
      return new Promise(function (resolve) {
        var done = false;
        var timer = 0;
        function finish() {
          if (done) return;
          done = true;
          clearTimeout(timer);
          v.removeEventListener('seeked', finish);
          v.removeEventListener('error', finish);
          resolve();
        }
        v.addEventListener('seeked', finish, { once: true });
        v.addEventListener('error', finish, { once: true });
        timer = setTimeout(finish, 1400);
        try {
          v.currentTime = target;
        } catch (e) {
          finish();
        }
      });
    }

    /**
     * seek 前注册帧回调，并在 seek 后等待新帧真正呈现。
     * 用于保证拖动时画面已经更新，同时维护帧率采样；不参与下一帧位置的计算。
     */
    function seekAndReadFrame(v, target) {
      return new Promise(function (resolve) {
        if (!v.seeking && Math.abs(v.currentTime - target) < 0.0005) {
          resolve(state.lastMediaTime != null ? state.lastMediaTime : v.currentTime);
          return;
        }
        var done = false;
        var overall = 0;
        state.frameSeekOwned = true;
        var version = ++state.frameReadVersion;
        function finish(t) {
          if (done) return;
          done = true;
          clearTimeout(overall);
          state.frameSeekOwned = false;
          v.removeEventListener('seeked', onSeeked);
          v.removeEventListener('error', onError);
          resolve(isFinite(t) ? t : v.currentTime);
        }
        function onError() { finish(state.lastMediaTime != null ? state.lastMediaTime : v.currentTime); }
        function onSeeked() {
          // rVFC 已在设置 currentTime 前注册，由 paintPromise 统一读取。
        }
        var paintPromise = new Promise(function (paintResolve) {
          if (typeof v.requestVideoFrameCallback !== 'function') {
            paintResolve(null);
            return;
          }
          var painted = false;
          v.requestVideoFrameCallback(function (now, meta) {
            if (painted) return;
            painted = true;
            paintResolve(meta.mediaTime);
          });
          setTimeout(function () {
            if (painted) return;
            painted = true;
            paintResolve(null);
          }, 180);
        });
        var seekPromise = new Promise(function (seekResolve) {
          var seeked = false;
          var seekFinish = function () {
            if (seeked) return;
            seeked = true;
            seekResolve();
          };
          v.addEventListener('seeked', seekFinish, { once: true });
          setTimeout(seekFinish, 1000);
        });
        v.addEventListener('seeked', onSeeked, { once: true });
        v.addEventListener('error', onError, { once: true });
        overall = setTimeout(function () { finish(state.lastMediaTime != null ? state.lastMediaTime : v.currentTime); }, 1400);
        try { v.currentTime = target; } catch (e) { finish(v.currentTime); }
        Promise.all([seekPromise, paintPromise]).then(function (values) {
          var paintedTime = values[1];
          if (paintedTime == null) {
            paintedTime = state.lastMediaTime != null ? state.lastMediaTime : v.currentTime;
          }
          if (state.frameReadVersion === version) {
            state.lastMediaTime = paintedTime;
            updateStudio();
          }
          finish(paintedTime);
        });
      });
    }

    async function performStepByDelta(delta) {
      var v = state.video;
      if (state.disposed || !state.frameMode || !v || !isFinite(v.duration) || v.readyState < 2) return;
      if (!v.paused) v.pause();
      if (v.seeking) {
        await new Promise(function (resolve) {
          var done = false;
          var timer = 0;
          function finish() {
            if (done) return;
            done = true;
            clearTimeout(timer);
            v.removeEventListener('seeked', finish);
            v.removeEventListener('error', finish);
            resolve();
          }
          v.addEventListener('seeked', finish, { once: true });
          v.addEventListener('error', finish, { once: true });
          timer = setTimeout(finish, 1400);
        });
      }
      if (state.disposed || v !== state.video) return;
      var frameLength = clamp(state.frameDuration, 1 / 240, 0.2);
      var count = frameCount();
      var base = v.currentTime;
      var secondIndex = Math.floor(base + 0.000001);
      var frameIndex = Math.floor((base - secondIndex) * count + 0.000001);
      frameIndex = clamp(frameIndex, 0, count - 1);
      var totalIndex = secondIndex * count + frameIndex + delta;
      var targetSecond = Math.floor(totalIndex / count);
      var nextIndex = ((totalIndex % count) + count) % count;
      var min = state.workspace.enabled ? state.workspace.start : 0;
      var max = state.workspace.enabled
        ? Math.max(min, state.workspace.end - Math.max(0.001, frameLength))
        : Math.max(0, v.duration - 0.001);
      // 用整数帧索引定位，余量只负责稳定跨过目标帧边界，不参与下一次计算。
      var epsilon = Math.min(0.002, frameLength * 0.08);
      var target = targetSecond + nextIndex / count + epsilon;
      target = clamp(target, min, max);
      if (Math.abs(target - base) < 0.0005) return;
      await seekAndReadFrame(v, target);
    }

    /** 真正执行一次步进；长按快捷键每次调用一帧。 */
    function performStep(dir) {
      return performStepByDelta(dir);
    }

    function setFrameMode(on) {
      state.frameMode = !!on;
      if (!state.root) return;
      state.root.classList.toggle('bilinest-frame-mode', state.frameMode);
      syncDefaultControlsVisibility();
    }

    function leaveFrameMode() {
      if (state.frameMode) setFrameMode(false);
    }

    function syncDefaultControlsVisibility() {
      if (!state.root) return;
      var professional = (ctx.getSettings().mode || 'professional') !== 'simple';
      var hide = professional && state.workspace.enabled
        ? (state.frameMode || state.frameInteractionActive)
        : state.frameInteractionActive;
      state.root.classList.toggle('bilinest-frame-controls-hidden', hide);
    }

    function syncWorkspacePlayingClass() {
      if (!state.root || !state.video) return;
      var playing = state.workspace.enabled && !state.video.paused && !state.video.ended;
      state.root.classList.toggle('bilinest-frame-workspace-playing', playing);
    }

    function initializeWorkspaceDefault() {
      var settings = ctx.getSettings() || {};
      if ((settings.mode || 'professional') === 'simple' || state.workspaceUserTouched) return;
      if (!ensureWorkspaceRange()) return;
      state.workspace.enabled = true;
      if (state.parts) state.parts.workToggle.checked = true;
      syncDefaultControlsVisibility();
      syncWorkspacePlayingClass();
    }

    function beginFrameInteraction() {
      clearTimeout(state.controlsRestoreTimer);
      state.controlsRestoreTimer = 0;
      state.frameInteractionActive = true;
      syncDefaultControlsVisibility();
    }

    function restoreFrameControlsNow() {
      clearTimeout(state.controlsRestoreTimer);
      state.controlsRestoreTimer = 0;
      if (!state.frameInteractionActive) return;
      state.frameInteractionActive = false;
      syncDefaultControlsVisibility();
    }

    function scheduleFrameControlsRestore() {
      clearTimeout(state.controlsRestoreTimer);
      state.controlsRestoreTimer = setTimeout(function () {
        state.controlsRestoreTimer = 0;
        state.frameInteractionActive = false;
        syncDefaultControlsVisibility();
      }, 800);
    }

    function stopFrameHold() {
      var hold = state.frameHold;
      if (!hold) return;
      var wasActive = hold.active;
      hold.active = false;
      clearTimeout(hold.timer);
      hold.timer = 0;
      if (wasActive) scheduleFrameControlsRestore();
    }

    async function performSecondStep(dir) {
      var v = state.video;
      if (state.disposed || !state.frameMode || !v || !isFinite(v.duration) || v.readyState < 2) return;
      if (!v.paused) v.pause();
      var start = state.workspace.enabled ? state.workspace.start : 0;
      var end = state.workspace.enabled ? state.workspace.end :
        Math.max(0, v.duration - 0.001);
      var target = clamp(v.currentTime + dir, start, Math.max(start, end - Math.max(0.001, state.frameDuration)));
      if (Math.abs(target - v.currentTime) < 0.0005) return;
      await seekTo(v, target);
    }

    function pumpFrameHold(hold) {
      if (!hold || state.frameHold !== hold) return;
      state.stepChain = state.stepChain
        .then(function () {
          // 松手发生在首个微任务之前时，仍完成一次点按；之后不再排下一条。
          if (state.frameHold !== hold || (!hold.active && hold.cycles > 0)) return false;
          hold.cycles += 1;
          var run = hold.unit === 'second' ? performSecondStep : performStep;
          return run(hold.dir).then(function () { return true; });
        })
        .then(function (didStep) {
          if (!didStep || state.frameHold !== hold || !hold.active) return;
          hold.timer = setTimeout(function () { pumpFrameHold(hold); },
            hold.cycles === 1 ? FRAME_HOLD_DELAY_MS : FRAME_HOLD_INTERVAL_MS);
        })
        .catch(function (e) {
          console.warn('[frame-step] 长按逐帧失败：' + e.message);
          stopFrameHold();
        });
    }

    function startFrameHold(dir, key) {
      startKeyboardHold(dir, key, 'frame');
    }

    function startKeyboardHold(dir, key, unit) {
      var current = state.frameHold;
      if (current && current.active && current.dir === dir && current.key === key && current.unit === unit) return;
      stopFrameHold();
      var hold = { dir: dir, key: key, unit: unit, active: true, cycles: 0, timer: 0 };
      state.frameHold = hold;
      beginFrameInteraction();
      setFrameMode(true);
      pumpFrameHold(hold);
    }

    function stopHoldForKey(key) {
      var hold = state.frameHold;
      if (!hold || String(hold.key).toLowerCase() !== String(key).toLowerCase()) return;
      stopFrameHold();
    }

    function pumpButtonSteps() {
      if (state.disposed || state.buttonStepRunning || !state.buttonStepDelta) return;
      var delta = state.buttonStepDelta;
      state.buttonStepDelta = 0;
      state.buttonStepRunning = true;
      state.stepChain = state.stepChain
        .then(function () { return performStepByDelta(delta); })
        .then(function () {
          state.buttonStepRunning = false;
          if (state.buttonStepDelta) pumpButtonSteps();
          else scheduleFrameControlsRestore();
        })
        .catch(function (e) {
          state.buttonStepRunning = false;
          console.warn('[frame-step] seek 失败：' + e.message);
          scheduleFrameControlsRestore();
        });
    }

    function step(dir) {
      if (state.disposed || !state.root) return;
      beginFrameInteraction();
      setFrameMode(true);
      state.buttonStepDelta += dir;
      pumpButtonSteps();
    }

    function seekInternal(target) {
      var v = state.video;
      if (!v || !isFinite(v.duration)) return;
      try { v.currentTime = clamp(target, 0, Math.max(0, v.duration - 0.001)); } catch (e) { /* ignore */ }
      updateStudio();
    }

    function onSeeked() {
      var v = state.video;
      if (state.disposed || !v) return;
      updateStudio();
      enforceWorkspaceBounds();
    }

    function enforceWorkspaceBounds() {
      var v = state.video;
      if (!v || !state.workspace.enabled || state.workspace.editing) return false;
      var duration = Number(v.duration);
      if (!isFinite(duration) || duration <= 0) return false;
      var start = clamp(state.workspace.start, 0, duration);
      var end = clamp(state.workspace.end, start, duration);
      var tail = Math.max(start, end - Math.max(0.001, state.frameDuration));
      var t = Number(v.currentTime) || 0;
      if (t < start - 0.001) {
        seekInternal(start);
        return true;
      }
      if (t >= end - 0.001) {
        seekInternal(tail);
        return true;
      }
      return false;
    }

    function onSeeking() {
      var v = state.video;
      if (v && !state.frameSeekOwned && typeof v.requestVideoFrameCallback === 'function') {
        // 外部 seek（进度条 / 方向键 / 章节）：必须在新帧呈现前注册。
        var version = ++state.frameReadVersion;
        v.requestVideoFrameCallback(function (now, meta) {
          if (state.disposed || state.frameReadVersion !== version) return;
          state.lastMediaTime = meta.mediaTime;
          updateStudio();
        });
      }
      enforceWorkspaceBounds();
    }

    function icon(dir) {
      return dir < 0
        ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 5v14"/><path d="M19 6l-9 6 9 6z" fill="currentColor" stroke="none"/></svg>'
        : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 5v14"/><path d="M5 6l9 6-9 6z" fill="currentColor" stroke="none"/></svg>';
    }

    function addButtons(art) {
      var root = (art.template && art.template.$player) || document.getElementById('customPlayer');
      var bar = root && root.querySelector ? root.querySelector('.art-controls-right') : null;
      if (!bar) return;
      state.root = root;
      root.classList.add('bilinest-frame-step');
      var anchor = bar.firstChild;
      [-1, 1].forEach(function (dir) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'art-control bilinest-frame-btn';
        b.dataset.frameStep = dir < 0 ? '-1' : '1';
        b.title = dir < 0 ? '上一帧（,）' : '下一帧（.）';
        b.setAttribute('aria-label', dir < 0 ? '上一帧' : '下一帧');
        b.innerHTML = icon(dir);
        b.addEventListener('click', function (e) {
          e.preventDefault();
          e.stopPropagation();
          step(dir);
          if (e.detail > 0) b.blur();
        });
        bar.insertBefore(b, anchor);
        state.buttons.push(b);
      });
      updateTooltips();
    }

    function onKeyDown(e) {
      if (state.disposed || e.defaultPrevented) return;
      // 不让浏览器的 auto-repeat 重新启动/打断内部的长按序列。
      // 连发由 pumpFrameHold 统一调度，保证每次只对应一个整数帧。
      if (e.repeat) return;
      var t = e.target;
      var tag = (t && t.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (t && t.isContentEditable)) return;
      var view = document.getElementById('playerView');
      if (!view || view.hidden) return;
      if (document.querySelector('#modalRoot .modal')) return;
      var prev = shortcut('prevKey', ',');
      var next = shortcut('nextKey', '.');
      var prevSecond = shortcut('prevSecondKey', '[');
      var nextSecond = shortcut('nextSecondKey', ']');
      if (isShortcut(e, prev)) {
        e.preventDefault();
        e.stopPropagation();
        startFrameHold(-1, prev);
      } else if (isShortcut(e, next)) {
        e.preventDefault();
        e.stopPropagation();
        startFrameHold(1, next);
      } else if (isShortcut(e, prevSecond)) {
        e.preventDefault();
        e.stopPropagation();
        startKeyboardHold(-1, prevSecond, 'second');
      } else if (isShortcut(e, nextSecond)) {
        e.preventDefault();
        e.stopPropagation();
        startKeyboardHold(1, nextSecond, 'second');
      } else {
        stopFrameHold();
        restoreFrameControlsNow();
        leaveFrameMode();
      }
    }

    function onKeyUp(e) {
      stopHoldForKey(e.key);
    }

    function onPointerDown(e) {
      stopFrameHold();
      var target = e.target;
      var keepHidden = target && target.closest &&
        target.closest('.bilinest-frame-btn, [data-frame-track], [data-work-handle], [data-work-track], .bilinest-frame-work-toggle');
      if (!keepHidden) restoreFrameControlsNow();
      if (state.workspace.enabled && !state.workspace.editing) {
        var t = target;
        var progress = t && t.closest ? t.closest('.art-progress') : null;
        var v = state.video;
        if (progress && v && isFinite(v.duration) && v.duration > 0) {
          var rect = progress.getBoundingClientRect();
          var ratio = rect.width ? clamp((e.clientX - rect.left) / rect.width, 0, 1) : 0;
          var wanted = ratio * v.duration;
          if (wanted < state.workspace.start || wanted >= state.workspace.end) {
            e.preventDefault();
            e.stopImmediatePropagation();
            seekInternal(wanted < state.workspace.start
              ? state.workspace.start
              : Math.max(state.workspace.start, state.workspace.end - Math.max(0.001, state.frameDuration)));
            return;
          }
        }
      }
      if (!state.frameMode || state.disposed) return;
      var t = e.target;
      if (t && t.closest && t.closest('.bilinest-frame-btn')) return;
      leaveFrameMode();
    }

    function onPlay() {
      stopFrameHold();
      state.buttonStepDelta = 0;
      restoreFrameControlsNow();
      leaveFrameMode();
      var v = state.video;
      if (v && state.workspace.enabled && !state.workspace.editing) {
        if (v.currentTime < state.workspace.start - 0.08 ||
            v.currentTime >= state.workspace.end - 0.012) {
          seekInternal(state.workspace.start);
        }
      }
      syncWorkspacePlayingClass();
      startStudioLoop();
    }

    function onPause() {
      syncWorkspacePlayingClass();
      updateStudio();
    }

    function onWheel() {
      restoreFrameControlsNow();
      leaveFrameMode();
    }

    function onVisibilityChange() {
      if (document.hidden) stopFrameHold();
    }

    function formatClock(seconds, precision) {
      var value = Math.max(0, Number(seconds) || 0);
      var places = precision === true ? 1 : (Number(precision) || 0);
      var factor = Math.pow(10, places);
      var units = Math.round(value * factor);
      var h = Math.floor(units / (3600 * factor));
      var rem = units % (3600 * factor);
      var m = Math.floor(rem / (60 * factor));
      var secUnits = rem - m * 60 * factor;
      var pad = function (n) { return n < 10 ? '0' + n : String(n); };
      var secText = places
        ? (secUnits / factor).toFixed(places).padStart(places + 3, '0')
        : pad(secUnits);
      return (h > 0 ? pad(h) + ':' : '') + pad(m) + ':' + secText;
    }

    function studioHtml() {
      return '<div class="bilinest-frame-studio-head">' +
          '<div class="bilinest-frame-studio-title">' +
            '<span class="bilinest-frame-studio-mark" aria-hidden="true">' +
              '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
                '<rect x="3" y="5" width="18" height="14" rx="2"></rect>' +
                '<path d="M7 5v14M17 5v14"></path>' +
                '<path d="M10 9l4 3-4 3z" fill="currentColor" stroke="none"></path>' +
              '</svg>' +
            '</span>' +
            '<b>逐帧工作台</b>' +
            '<span class="bilinest-frame-fps" data-frame-fps>自动检测帧率</span>' +
          '</div>' +
          '<div class="bilinest-frame-studio-actions">' +
            '<div class="bilinest-frame-step-actions" aria-label="逐帧步进">' +
              '<button type="button" class="bilinest-frame-btn bilinest-frame-studio-step" data-frame-step="-1"' +
                ' aria-label="上一帧">' + icon(-1) + '</button>' +
              '<button type="button" class="bilinest-frame-btn bilinest-frame-studio-step" data-frame-step="1"' +
                ' aria-label="下一帧">' + icon(1) + '</button>' +
            '</div>' +
            '<label class="bilinest-frame-work-toggle">' +
              '<span>工作区</span>' +
              '<input type="checkbox" data-work-toggle aria-label="启用工作区循环">' +
              '<span class="bilinest-frame-work-switch" aria-hidden="true"><span></span></span>' +
            '</label>' +
          '</div>' +
        '</div>' +
        '<div class="bilinest-frame-second-row">' +
          '<div class="bilinest-frame-second-meta">' +
            '<b data-second-value>00:00</b>' +
            '<span data-frame-value>1 / 30</span>' +
          '</div>' +
          '<div class="bilinest-frame-second-track" data-frame-track role="slider" tabindex="0"' +
            ' aria-label="当前一秒的帧" aria-valuemin="0" aria-valuemax="29" aria-valuenow="0">' +
            '<div class="bilinest-frame-ticks" data-frame-ticks aria-hidden="true"></div>' +
          '</div>' +
        '</div>' +
        '<div class="bilinest-frame-work-row" data-work-row hidden>' +
          '<div class="bilinest-frame-work-meta">' +
            '<span>范围</span>' +
            '<span data-work-range>00:00.0 – 00:10.0</span>' +
          '</div>' +
          '<div class="bilinest-frame-work-track" data-work-track aria-label="工作区秒数时间尺">' +
            '<canvas class="bilinest-frame-work-canvas" data-work-canvas aria-hidden="true"></canvas>' +
            '<span class="bilinest-frame-work-selection" data-work-selection aria-hidden="true"></span>' +
            '<span class="bilinest-frame-work-playhead" data-work-playhead aria-hidden="true"></span>' +
            '<button type="button" class="bilinest-frame-work-handle start" data-work-handle="start" aria-label="拖动工作区起点"></button>' +
            '<button type="button" class="bilinest-frame-work-handle end" data-work-handle="end" aria-label="拖动工作区终点"></button>' +
          '</div>' +
        '</div>';
    }

    function studioListen(target, type, fn, options) {
      target.addEventListener(type, fn, options);
      state.studioListeners.push({ target: target, type: type, fn: fn, options: options });
    }

    function createStudio() {
      if (state.studio || state.disposed) return;
      var view = document.getElementById('playerView');
      if (!view) return;
      var studio = document.createElement('div');
      studio.className = 'bilinest-frame-studio';
      studio.dataset.frameStudio = '';
      studio.innerHTML = studioHtml();
      view.appendChild(studio);
      view.classList.add('has-bilinest-frame-studio');
      state.studio = studio;
      state.parts = {
        fps: studio.querySelector('[data-frame-fps]'),
        workToggle: studio.querySelector('[data-work-toggle]'),
        secondValue: studio.querySelector('[data-second-value]'),
        frameValue: studio.querySelector('[data-frame-value]'),
        frameTrack: studio.querySelector('[data-frame-track]'),
        frameTicks: studio.querySelector('[data-frame-ticks]'),
        workRow: studio.querySelector('[data-work-row]'),
        workTrack: studio.querySelector('[data-work-track]'),
        workCanvas: studio.querySelector('[data-work-canvas]'),
        workSelection: studio.querySelector('[data-work-selection]'),
        workPlayhead: studio.querySelector('[data-work-playhead]'),
        workStart: studio.querySelector('[data-work-handle="start"]'),
        workEnd: studio.querySelector('[data-work-handle="end"]'),
        workRange: studio.querySelector('[data-work-range]')
      };
      state.studioStepButtons = Array.prototype.slice.call(studio.querySelectorAll('.bilinest-frame-studio-step'));
      state.studioStepButtons.forEach(function (button) {
        studioListen(button, 'click', function (e) {
          e.preventDefault();
          e.stopPropagation();
          step(Number(button.dataset.frameStep) < 0 ? -1 : 1);
          if (e.detail > 0) button.blur();
        });
      });

      studioListen(state.parts.workToggle, 'change', onWorkspaceToggle);
      studioListen(state.parts.frameTrack, 'pointerdown', onFramePointerDown);
      studioListen(state.parts.frameTrack, 'pointermove', onFramePointerMove);
      studioListen(state.parts.frameTrack, 'pointerup', onFramePointerUp);
      studioListen(state.parts.frameTrack, 'pointercancel', onFramePointerUp);
      studioListen(state.parts.frameTrack, 'keydown', onFrameKeyDown);
      studioListen(state.parts.workTrack, 'pointerdown', onWorkTrackPointerDown);
      studioListen(state.parts.workTrack, 'pointermove', onWorkTrackPointerMove);
      studioListen(state.parts.workTrack, 'pointerup', onWorkTrackPointerUp);
      studioListen(state.parts.workTrack, 'pointercancel', onWorkTrackPointerUp);
      studioListen(state.parts.workTrack, 'keydown', onWorkTrackKeyDown);
      [state.parts.workStart, state.parts.workEnd].forEach(function (handle) {
        studioListen(handle, 'pointerdown', onWorkHandlePointerDown);
        studioListen(handle, 'pointermove', onWorkHandlePointerMove);
        studioListen(handle, 'pointerup', onWorkHandlePointerUp);
        studioListen(handle, 'pointercancel', onWorkHandlePointerUp);
        studioListen(handle, 'keydown', onWorkHandleKeyDown);
      });

      if (window.ResizeObserver) {
        state.studioResizeObserver = new ResizeObserver(function () {
          updateStudio();
        });
        state.studioResizeObserver.observe(studio);
        state.studioResizeObserver.observe(state.parts.workTrack);
      }
      initializeWorkspaceDefault();
      updateStudio();
      startStudioLoop();
    }

    function destroyStudio() {
      cancelAnimationFrame(state.studioRaf);
      state.studioRaf = 0;
      state.workspace.enabled = false;
      state.workspace.editing = false;
      state.workspace.pointer = null;
      if (state.studioResizeObserver) {
        try { state.studioResizeObserver.disconnect(); } catch (e) { /* ignore */ }
      }
      state.studioResizeObserver = null;
      state.studioListeners.forEach(function (rec) {
        try { rec.target.removeEventListener(rec.type, rec.fn, rec.options); } catch (e) { /* ignore */ }
      });
      state.studioListeners = [];
      if (state.studio && state.studio.parentNode) {
        state.studio.parentNode.removeChild(state.studio);
      }
      var view = document.getElementById('playerView');
      if (view) view.classList.remove('has-bilinest-frame-studio');
      if (state.root) state.root.classList.remove('bilinest-frame-workspace-playing');
      state.studio = null;
      state.parts = null;
      state.studioFrameSecond = null;
      state.studioFrameCount = 0;
      state.studioFrameIndex = -1;
      state.frameTickNodes = [];
      state.studioStepButtons = [];
    }

    function applyMode() {
      if (state.disposed || !state.art) return;
      var mode = ctx.getSettings().mode || 'professional';
      var professional = mode !== 'simple';
      var fullscreen = isPlayerFullscreen();
      if (fullscreen) {
        // 全屏不提供工作区：临时退回默认控制条，但保留专业模式设置。
        stopFrameHold();
        leaveFrameMode();
        state.workspace.enabled = false;
        restoreFrameControlsNow();
      }
      var showStudio = professional && !fullscreen;
      if (!showStudio) restoreFrameControlsNow();
      state.buttons.forEach(function (button) { button.hidden = showStudio; });
      if (showStudio) createStudio();
      else destroyStudio();
      syncDefaultControlsVisibility();
      updateTooltips();
    }

    function isPlayerFullscreen() {
      var fs = document.fullscreenElement || document.webkitFullscreenElement;
      var root = state.root;
      if (!fs || !root) return false;
      return fs === root || fs.contains(root) || root.contains(fs);
    }

    function onFullscreenChange() {
      applyMode();
    }

    function rebuildFrameTicks(count) {
      var html = '';
      for (var i = 0; i < count; i++) html += '<i data-frame-tick="' + i + '"></i>';
      state.parts.frameTicks.innerHTML = html;
      state.frameTickNodes = Array.prototype.slice.call(state.parts.frameTicks.children);
      state.studioFrameCount = count;
      state.studioFrameIndex = -1;
    }

    function updateWorkCanvas(width, duration) {
      var canvas = state.parts.workCanvas;
      if (!canvas || !width || !duration) return;
      var height = state.parts.workTrack.clientHeight || 28;
      var dpr = window.devicePixelRatio || 1;
      var color = getComputedStyle(state.parts.workTrack).color || 'rgba(255,255,255,.5)';
      var key = Math.round(width) + 'x' + Math.round(height) + ':' + Math.round(duration * 10) + ':' + color;
      if (canvas.dataset.drawKey === key) return;
      canvas.dataset.drawKey = key;
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.max(1, Math.round(height * dpr));
      var g = canvas.getContext('2d');
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, width, height);
      var minStep = duration * 6 / width;
      var steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
      var step = steps[steps.length - 1];
      for (var s = 0; s < steps.length; s++) {
        if (steps[s] >= minStep) { step = steps[s]; break; }
      }
      var major = steps[steps.length - 1];
      for (var m = 0; m < steps.length; m++) {
        if (width / (duration / steps[m]) >= 72) { major = steps[m]; break; }
      }
      g.strokeStyle = color;
      for (var sec = 0; sec <= duration; sec += step) {
        var x = Math.round(sec / duration * width) + 0.5;
        g.globalAlpha = sec % major === 0 ? 0.46 : 0.18;
        g.beginPath();
        g.moveTo(x, sec % major === 0 ? 5 : 10);
        g.lineTo(x, height - 5);
        g.stroke();
      }
      g.globalAlpha = 1;
    }

    function updateWorkRangeUi(duration) {
      if (!state.parts || !duration) return;
      var start = clamp(state.workspace.start, 0, duration);
      var end = clamp(state.workspace.end, start, duration);
      var key = start.toFixed(3) + ':' + end.toFixed(3) + ':' + duration.toFixed(3);
      if (state.parts.workRange.dataset.rangeKey === key) return;
      state.parts.workRange.dataset.rangeKey = key;
      var left = start / duration * 100;
      var right = end / duration * 100;
      state.parts.workSelection.style.left = left + '%';
      state.parts.workSelection.style.width = Math.max(0, right - left) + '%';
      state.parts.workStart.style.left = left + '%';
      state.parts.workEnd.style.left = right + '%';
      state.parts.workRange.textContent = formatClock(start, 2) + ' – ' + formatClock(end, 2);
      state.parts.workStart.setAttribute('aria-valuetext', formatClock(start, 2));
      state.parts.workEnd.setAttribute('aria-valuetext', formatClock(end, 2));
    }

    function updateStudio() {
      if (!state.studio || !state.parts || !state.video) return;
      var duration = Number(state.video.duration);
      if (!isFinite(duration) || duration <= 0) return;
      var count = frameCount();
      var time = clamp(Number(state.video.currentTime) || 0, 0, duration);
      var second = Math.floor(time + 0.000001);
      var index = 0;
      var relative = 0;
      var displayTime = time;
      var drag = state.frameScrub;
      if (drag && drag.index != null) {
        second = drag.second;
        count = drag.count;
        index = drag.index;
        relative = (index + 0.5) / count;
        displayTime = second + relative;
      } else {
        relative = clamp(time - second, 0, 0.999999);
        index = Math.min(count - 1, Math.floor(relative * count + 0.000001));
        // 线落在当前帧格的中心，而不是连续时间的小数位置；否则会和帧块错位。
        relative = (index + 0.5) / count;
      }
      if (second !== state.studioFrameSecond || count !== state.studioFrameCount) {
        state.studioFrameSecond = second;
        rebuildFrameTicks(count);
      }
      state.parts.secondValue.textContent = formatClock(second, false);
      state.parts.frameValue.textContent = (index + 1) + ' / ' + count;
      state.parts.frameTrack.setAttribute('aria-valuemax', String(count - 1));
      state.parts.frameTrack.setAttribute('aria-valuenow', String(index));
      state.parts.frameTrack.setAttribute('aria-valuetext',
        formatClock(second, false) + '，第 ' + (index + 1) + ' 帧，共 ' + count + ' 帧');
      if (index !== state.studioFrameIndex) {
        for (var i = 0; i < state.frameTickNodes.length; i++) {
          state.frameTickNodes[i].classList.toggle('active', i === index);
        }
        state.studioFrameIndex = index;
      }
      state.parts.workToggle.checked = state.workspace.enabled;
      state.parts.workRow.hidden = !state.workspace.enabled;
      updateWorkRangeUi(duration);
      state.parts.workPlayhead.style.left = (clamp(displayTime / duration, 0, 1) * 100) + '%';
      updateWorkCanvas(state.parts.workTrack.clientWidth, duration);
    }

    function startStudioLoop() {
      if (state.disposed || !state.studio || state.studioRaf) return;
      state.studioRaf = requestAnimationFrame(function tick() {
        state.studioRaf = 0;
        if (state.disposed || !state.studio) return;
        updateStudio();
        var v = state.video;
        if (v && state.workspace.enabled && !state.workspace.editing &&
            !v.paused && !v.ended && v.currentTime >= state.workspace.end - 0.012) {
          seekInternal(state.workspace.start);
        }
        if (v && !v.paused && !v.ended) startStudioLoop();
      });
    }

    function pointerRatio(e, element) {
      var rect = element.getBoundingClientRect();
      if (!rect.width) return 0;
      return clamp((e.clientX - rect.left) / rect.width, 0, 1);
    }

    function scheduleFrameScrubSeek() {
      var drag = state.frameScrub;
      var v = state.video;
      if (!drag || !v || drag.seeking || drag.target == null) return;
      var target = drag.target;
      if (Math.abs(target - drag.applied) < 0.0005) {
        if (!drag.active) {
          state.frameScrub = null;
          updateStudio();
        }
        return;
      }
      drag.seeking = true;
      var settled = false;
      var hardTimer = 0;
      function finish() {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimer);
        drag.seeking = false;
        drag.applied = target;
        updateStudio();
        if (drag.target !== target) requestAnimationFrame(scheduleFrameScrubSeek);
        else if (!drag.active && state.frameScrub === drag) {
          state.frameScrub = null;
          updateStudio();
        }
      }
      hardTimer = setTimeout(finish, 1400);
      seekAndReadFrame(v, clamp(target, 0, Math.max(0, v.duration - 0.001))).then(finish, finish);
    }

    function scrubFrameFromPointer(e) {
      var drag = state.frameScrub;
      if (!drag) return;
      var count = drag.count;
      drag.index = Math.min(count - 1, Math.floor(pointerRatio(e, state.parts.frameTrack) * count));
      drag.target = drag.second + drag.index / count + Math.min(0.001, 0.2 / count);
      updateStudio();
      scheduleFrameScrubSeek();
    }

    function onFramePointerDown(e) {
      var v = state.video;
      if (!v || !isFinite(v.duration)) return;
      e.preventDefault();
      e.stopPropagation();
      if (!v.paused) v.pause();
      beginFrameInteraction();
      setFrameMode(true);
      state.frameScrub = {
        id: e.pointerId,
        second: Math.floor(v.currentTime + 0.000001),
        count: frameCount(),
        index: null,
        target: null,
        applied: null,
        active: true,
        seeking: false
      };
      try { state.parts.frameTrack.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      scrubFrameFromPointer(e);
    }

    function onFramePointerMove(e) {
      if (!state.frameScrub || state.frameScrub.id !== e.pointerId) return;
      e.preventDefault();
      scrubFrameFromPointer(e);
    }

    function onFramePointerUp(e) {
      if (!state.frameScrub || state.frameScrub.id !== e.pointerId) return;
      try { state.parts.frameTrack.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      state.frameScrub.active = false;
      scheduleFrameScrubSeek();
      scheduleFrameControlsRestore();
    }

    function onFrameKeyDown(e) {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') return;
      e.preventDefault();
      e.stopPropagation();
      var v = state.video;
      if (!v) return;
      if (!v.paused) v.pause();
      beginFrameInteraction();
      setFrameMode(true);
      var second = Math.floor(v.currentTime + 0.000001);
      var count = frameCount();
      if (e.key === 'Home') seekInternal(second + 0.001);
      else if (e.key === 'End') seekInternal(second + (count - 1) / count + 0.001);
      else {
        var delta = (e.key === 'ArrowRight' ? 1 : -1) * (1 / count);
        seekInternal(v.currentTime + delta);
      }
      scheduleFrameControlsRestore();
    }

    function minWorkRange(duration) {
      return Math.min(1, duration);
    }

    function workFrameStep() {
      return 1 / Math.max(1, frameCount());
    }

    function snapWorkspaceTime(seconds, duration) {
      var step = workFrameStep();
      var snapped = Math.round(seconds / step) * step;
      // 终点靠近 duration 时保留媒体真实长度（例如 1.034s），不要被帧网格截短。
      if (duration - snapped < step * 0.5) snapped = duration;
      return clamp(snapped, 0, duration);
    }

    function ensureWorkspaceRange() {
      var v = state.video;
      var duration = v ? Number(v.duration) : 0;
      if (!isFinite(duration) || duration <= 0) return false;
      // 每次默认开启或重新开启均覆盖整段视频，不由当前播放位置决定范围。
      state.workspace.start = 0;
      state.workspace.end = duration;
      return true;
    }

    function onWorkspaceToggle(e) {
      var v = state.video;
      if (!v || !isFinite(v.duration)) {
        e.currentTarget.checked = false;
        ctx.toast('视频还没加载完，暂时不能设置工作区', 'error');
        return;
      }
      state.workspaceUserTouched = true;
      state.workspace.enabled = e.currentTarget.checked;
      syncDefaultControlsVisibility();
      syncWorkspacePlayingClass();
      if (state.workspace.enabled) {
        ensureWorkspaceRange();
        leaveFrameMode();
      }
      var toggle = e.currentTarget;
      setTimeout(function () {
        try { toggle.blur(); } catch (err) { /* ignore */ }
        if (state.art) {
          state.art.isFocus = true;
          state.art.isInput = false;
        }
      }, 0);
      updateStudio();
    }

    function selectWorkspaceSecond(e) {
      var v = state.video;
      var duration = v ? Number(v.duration) : 0;
      if (!v || !state.workspace.enabled || !isFinite(duration) || duration <= 0) return;
      var target = snapWorkspaceTime(pointerRatio(e, state.parts.workTrack) * duration, duration);
      var first = state.workspace.start;
      var last = Math.max(first, state.workspace.end - workFrameStep());
      target = clamp(target, first, last);
      seekInternal(target);
      startStudioLoop();
    }

    function onWorkTrackPointerDown(e) {
      if (!state.workspace.enabled || e.target.closest('[data-work-handle]')) return;
      e.preventDefault();
      e.stopPropagation();
      beginFrameInteraction();
      state.workspace.pointer = { type: 'select', id: e.pointerId };
      try { state.parts.workTrack.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      selectWorkspaceSecond(e);
    }

    function onWorkTrackPointerMove(e) {
      if (!state.workspace.pointer || state.workspace.pointer.id !== e.pointerId ||
          state.workspace.pointer.type !== 'select') return;
      e.preventDefault();
      selectWorkspaceSecond(e);
    }

    function onWorkTrackPointerUp(e) {
      if (!state.workspace.pointer || state.workspace.pointer.id !== e.pointerId) return;
      try { state.parts.workTrack.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      state.workspace.pointer = null;
      scheduleFrameControlsRestore();
    }

    function updateWorkHandle(e, edge) {
      var v = state.video;
      var duration = v ? Number(v.duration) : 0;
      if (!v || !isFinite(duration) || duration <= 0) return;
      var raw = pointerRatio(e, state.parts.workTrack) * duration;
      var snapped = snapWorkspaceTime(raw, duration);
      var minRange = minWorkRange(duration);
      if (edge === 'start') {
        state.workspace.start = Math.min(snapped, Math.max(0, state.workspace.end - minRange));
      } else {
        state.workspace.end = Math.max(snapped, Math.min(duration, state.workspace.start + minRange));
      }
      updateStudio();
    }

    function onWorkHandlePointerDown(e) {
      if (!state.workspace.enabled) return;
      e.preventDefault();
      e.stopPropagation();
      beginFrameInteraction();
      var edge = e.currentTarget.dataset.workHandle;
      var v = state.video;
      state.workspace.editing = true;
      state.workspace.pointer = {
        type: 'handle',
        edge: edge,
        id: e.pointerId,
        handle: e.currentTarget,
        wasPlaying: !!(v && !v.paused)
      };
      if (v && !v.paused) v.pause();
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      updateWorkHandle(e, edge);
    }

    function onWorkHandlePointerMove(e) {
      var p = state.workspace.pointer;
      if (!p || p.type !== 'handle' || p.id !== e.pointerId) return;
      e.preventDefault();
      e.stopPropagation();
      updateWorkHandle(e, p.edge);
    }

    function onWorkHandlePointerUp(e) {
      var p = state.workspace.pointer;
      if (!p || p.type !== 'handle' || p.id !== e.pointerId) return;
      try { p.handle.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      state.workspace.pointer = null;
      state.workspace.editing = false;
      scheduleFrameControlsRestore();
      var v = state.video;
      if (v && p.wasPlaying && state.workspace.enabled &&
          v.currentTime >= state.workspace.start && v.currentTime < state.workspace.end) {
        var result = v.play();
        if (result && result.catch) result.catch(function () { /* ignore */ });
      }
      startStudioLoop();
      updateStudio();
    }

    function onWorkHandleKeyDown(e) {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      if (!state.workspace.enabled) return;
      e.preventDefault();
      e.stopPropagation();
      var edge = e.currentTarget.dataset.workHandle;
      var duration = state.video ? Number(state.video.duration) : 0;
      if (!isFinite(duration)) return;
      var delta = (e.key === 'ArrowRight' ? 1 : -1) * workFrameStep();
      if (edge === 'start') {
        state.workspace.start = clamp(state.workspace.start + delta, 0,
          state.workspace.end - minWorkRange(duration));
      } else {
        state.workspace.end = clamp(state.workspace.end + delta,
          state.workspace.start + minWorkRange(duration), duration);
      }
      updateStudio();
    }

    function onWorkTrackKeyDown(e) {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      e.stopPropagation();
      var v = state.video;
      if (!v) return;
      var delta = (e.key === 'ArrowRight' ? 1 : -1) * workFrameStep();
      var target = v.currentTime + delta;
      var first = state.workspace.start;
      var last = Math.max(first, state.workspace.end - workFrameStep());
      seekInternal(last < first ? state.workspace.start : clamp(target, first, last));
    }

    function setup(art) {
      if (state.disposed || state.art === art) return;
      state.art = art;
      state.video = art.video;
      addButtons(art);
      applyFrameRateBase();

      state.video.addEventListener('seeked', onSeeked);
      state.video.addEventListener('seeking', onSeeking);
      state.video.addEventListener('play', sampleFrame);
      state.video.addEventListener('play', onPlay);
      state.video.addEventListener('pause', onPause);
      state.video.addEventListener('timeupdate', updateStudio);
      state.video.addEventListener('loadedmetadata', onLoadedMetadata);
      state.video.addEventListener('emptied', onLoadedMetadata);
      state.keyHandler = onKeyDown;
      state.keyUpHandler = onKeyUp;
      window.addEventListener('keydown', state.keyHandler, true);
      window.addEventListener('keyup', state.keyUpHandler, true);
      window.addEventListener('blur', stopFrameHold);
      document.addEventListener('visibilitychange', onVisibilityChange);
      document.addEventListener('pointerdown', onPointerDown, true);
      document.addEventListener('fullscreenchange', onFullscreenChange);
      document.addEventListener('webkitfullscreenchange', onFullscreenChange);
      state.root.addEventListener('wheel', onWheel, { passive: true });
      applyMode();
      updateStudio();
    }

    state.offs.push(ctx.player.onReady(setup));
    state.offs.push(ctx.onSettings(function () {
      if (!state.video || !state.samples.length ||
          typeof state.video.requestVideoFrameCallback !== 'function') {
        applyFrameRateBase();
      }
      applyMode();
      updateTooltips();
    }));

    function onLoadedMetadata() {
      leaveFrameMode();
      stopFrameHold();
      state.buttonStepDelta = 0;
      state.samples = [];
      state.lastMediaTime = null;
      applyFrameRateBase();
      state.studioFrameSecond = null;
      state.workspace.enabled = false;
      state.workspace.editing = false;
      state.workspace.pointer = null;
      state.workspaceUserTouched = false;
      initializeWorkspaceDefault();
      syncWorkspacePlayingClass();
      updateStudio();
      startStudioLoop();
    }

    return function destroy() {
      state.disposed = true;
      state.buttonStepDelta = 0;
      clearTimeout(state.controlsRestoreTimer);
      state.controlsRestoreTimer = 0;
      state.frameInteractionActive = false;
      if (state.keyHandler) window.removeEventListener('keydown', state.keyHandler, true);
      if (state.keyUpHandler) window.removeEventListener('keyup', state.keyUpHandler, true);
      if (state.video) {
        state.video.removeEventListener('seeked', onSeeked);
        state.video.removeEventListener('seeking', onSeeking);
        state.video.removeEventListener('play', sampleFrame);
        state.video.removeEventListener('play', onPlay);
        state.video.removeEventListener('pause', onPause);
        state.video.removeEventListener('timeupdate', updateStudio);
        state.video.removeEventListener('loadedmetadata', onLoadedMetadata);
        state.video.removeEventListener('emptied', onLoadedMetadata);
      }
      window.removeEventListener('blur', stopFrameHold);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      document.removeEventListener('webkitfullscreenchange', onFullscreenChange);
      if (state.root) state.root.removeEventListener('wheel', onWheel);
      destroyStudio();
      state.buttons.forEach(function (b) { try { b.remove(); } catch (e) { /* ignore */ } });
      state.buttons = [];
      state.studioStepButtons = [];
      if (state.root) {
        try {
          state.root.classList.remove(
            'bilinest-frame-step', 'bilinest-frame-mode', 'bilinest-frame-controls-hidden'
          );
        } catch (e) { /* ignore */ }
      }
      state.offs.forEach(function (off) { try { off(); } catch (e) { /* ignore */ } });
      state.offs = [];
    };
  }
});
