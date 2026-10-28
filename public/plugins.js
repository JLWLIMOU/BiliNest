/**
 * BiliNest 插件核心（最小版）
 * ------------------------------------------------------------
 * 目标很克制：**管理功能开关**，不是做第三方插件市场。
 *   - 清单：plugins/manifest.json（同源、随程序分发）；
 *   - 插件脚本：plugins/<id>.js，加载后调用 BiliNestPlugins.register()；
 *   - 启用状态与插件配置都存在本机（store 的 pluginEnabled / pluginSettings）；
 *   - 插件只能拿到受控上下文（播放器实例、提示条、设置读写），而不是整个应用内部。
 *
 * 安全边界：脚本与主程序同源（CSP script-src 'self'），不做远程安装、不 eval。
 */
window.BiliNestPlugins = (function () {
  'use strict';

  var MANIFEST_URL = 'plugins/manifest.json';
  var entries = [];        // 清单
  var defs = {};           // id -> { id, init, destroy }（脚本自己注册）
  var running = {};        // id -> { ctx, cleanup }（已初始化）
  var listeners = [];      // 清单 / 启停变化订阅（设置页用）
  var settingsListeners = {}; // id -> [fn]（插件设置变化订阅）
  var scriptPromises = {}; // id -> Promise
  var enabling = {};       // id -> Promise（防止启动与手动点击同时初始化）
  var manifestPromise = null;
  var coreOptions = {};    // boot({ toast }) 传进来的应用能力

  function store() { return window.BiliNestStore; }
  function enabledMap() { return (store() && store().get('pluginEnabled')) || {}; }

  function notify() {
    listeners.forEach(function (fn) {
      try { fn(); } catch (e) { /* 单个订阅出错不影响其它 */ }
    });
  }

  /** 读取清单（只读一次；失败时返回空数组，不影响应用其它功能） */
  function loadManifest() {
    if (manifestPromise) return manifestPromise;
    manifestPromise = fetch(MANIFEST_URL, { cache: 'no-cache' })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (list) {
        entries = (Array.isArray(list) ? list : []).filter(function (e) {
          return e && e.id && e.entry;
        });
        return entries;
      })
      .catch(function (e) {
        console.warn('[plugins] 读取清单失败：' + e.message);
        entries = [];
        return entries;
      });
    return manifestPromise;
  }

  /** 加载插件脚本（同源）；失败后允许重试 */
  function loadScript(entry) {
    if (scriptPromises[entry.id]) return scriptPromises[entry.id];
    scriptPromises[entry.id] = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = entry.entry;
      s.async = true;
      s.onload = function () { resolve(); };
      s.onerror = function () { reject(new Error('脚本加载失败：' + entry.entry)); };
      document.head.appendChild(s);
    }).catch(function (e) {
      scriptPromises[entry.id] = null;
      throw e;
    });
    return scriptPromises[entry.id];
  }

  function getSettings(id) {
    var all = (store() && store().get('pluginSettings')) || {};
    var entry = entries.find(function (item) { return item.id === id; });
    var out = {};
    ((entry && entry.settings) || []).forEach(function (field) {
      if (field && field.key && field.default !== undefined) out[field.key] = field.default;
    });
    return Object.assign(out, all[id] || {});
  }

  function saveSettings(id, patch) {
    var all = Object.assign({}, (store() && store().get('pluginSettings')) || {});
    all[id] = Object.assign({}, all[id] || {}, patch || {});
    store().set({ pluginSettings: all });
    var next = getSettings(id);
    (settingsListeners[id] || []).forEach(function (fn) {
      try { fn(next); } catch (e) { /* 单个订阅出错不影响其它 */ }
    });
    return next;
  }

  function onSettings(id, fn) {
    if (typeof fn !== 'function') return function () {};
    var list = settingsListeners[id] || (settingsListeners[id] = []);
    list.push(fn);
    return function () {
      settingsListeners[id] = (settingsListeners[id] || []).filter(function (item) { return item !== fn; });
    };
  }

  function makeContext(entry) {
    return {
      id: entry.id,
      entry: entry,
      player: window.BiliNestPlayer,
      toast: coreOptions.toast || function (msg) { console.log('[plugin] ' + msg); },
      getSettings: function () { return getSettings(entry.id); },
      saveSettings: function (patch) { saveSettings(entry.id, patch); },
      onSettings: function (fn) { return onSettings(entry.id, fn); },
      /**
       * 订阅播放器事件：等 ArtPlayer 实例就绪后挂上去。
       * 返回取消函数（destroy 时调用）。
       */
      on: function (name, fn) {
        var off = null;
        if (!window.BiliNestPlayer || typeof window.BiliNestPlayer.onReady !== 'function') {
          return function () {};
        }
        var cancelReady = window.BiliNestPlayer.onReady(function (art) {
          art.on(name, fn);
          off = function () { try { art.off(name, fn); } catch (e) { /* ignore */ } };
        });
        return function () {
          if (cancelReady) cancelReady();
          if (off) off();
        };
      }
    };
  }

  function setEnabled(id, on) {
    var map = Object.assign({}, enabledMap());
    if (on) map[id] = true;
    else delete map[id];
    store().set({ pluginEnabled: map });
  }

  function validateShortcuts(entry) {
    if (!window.BiliNestShortcuts || !entry) return '';
    var seen = {};
    function add(key, owner, label) {
      var id = window.BiliNestShortcuts.normalizeKey(key);
      if (!id) return '';
      if (seen[id]) return '快捷键冲突：' + owner + '「' + label + '」与 ' +
        seen[id].owner + '「' + seen[id].label + '」都使用 ' +
        window.BiliNestShortcuts.displayKey(id);
      seen[id] = { owner: owner, label: label };
      return '';
    }
    var native = window.BiliNestShortcuts.fields();
    for (var i = 0; i < native.length; i++) {
      var nerr = add(native[i].key, 'BiliNest', native[i].label);
      if (nerr) return nerr;
    }
    for (var e = 0; e < entries.length; e++) {
      var plugin = entries[e];
      var values = getSettings(plugin.id);
      var fields = (plugin.settings || []).filter(function (field) {
        return field && field.type === 'shortcut' && field.key;
      });
      for (var f = 0; f < fields.length; f++) {
        var value = values[fields[f].key] !== undefined ? values[fields[f].key] : fields[f].default;
        var err = add(value, plugin.name || plugin.id, fields[f].label || fields[f].key);
        if (err) return err;
      }
    }
    return '';
  }

  /** 启用：加载脚本 → 调 init；状态落库 */
  function enable(id) {
    if (running[id]) return Promise.resolve({ ok: true });
    if (enabling[id]) return enabling[id];
    enabling[id] = (async function () {
      var list = await loadManifest();
      var entry = list.find(function (e) { return e.id === id; });
      if (!entry) return { ok: false, message: '找不到插件：' + id };
      if (running[id]) return { ok: true };
      var shortcutError = validateShortcuts(entry);
      if (shortcutError) {
        setEnabled(id, false);
        notify();
        return { ok: false, message: shortcutError };
      }
      try {
        await loadScript(entry);
        var def = defs[id];
        if (!def) throw new Error('脚本没有注册插件：' + id);
        if (typeof def.init !== 'function') throw new Error('插件缺少 init：' + id);
        var ctx = makeContext(entry);
        // init 可以返回一个清理函数（销毁控件 / 监听器），停用时自动调用
        var cleanup = await def.init(ctx);
        running[id] = { ctx: ctx, cleanup: typeof cleanup === 'function' ? cleanup : null };
        setEnabled(id, true);
        notify();
        return { ok: true };
      } catch (e) {
        console.warn('[plugins] 启用失败 ' + id + '：' + e.message);
        return { ok: false, message: e.message };
      }
    })();
    enabling[id].finally(function () { delete enabling[id]; });
    return enabling[id];
  }

  /** 停用：调 destroy（插件自己收拾控件 / 监听器）→ 状态落库 */
  async function disable(id) {
    var rec = running[id];
    var def = defs[id];
    if (rec && rec.cleanup) {
      try { await rec.cleanup(); } catch (e) { console.warn('[plugins] 停用出错 ' + id + '：' + e.message); }
    }
    if (rec && def && typeof def.destroy === 'function') {
      try { await def.destroy(rec.ctx); } catch (e) { /* ignore */ }
    }
    delete running[id];
    setEnabled(id, false);
    notify();
    return { ok: true };
  }

  /** 插件脚本调用：注册自己 */
  function register(def) {
    if (!def || !def.id) throw new Error('register 缺少 id');
    defs[def.id] = def;
  }

  /** 应用启动时调用：把上次启用的插件逐个拉起 */
  async function boot(options) {
    coreOptions = options || {};
    var list = await loadManifest();
    var map = enabledMap();
    for (var i = 0; i < list.length; i++) {
      if (map[list[i].id]) await enable(list[i].id);
    }
  }

  return {
    register: register,
    boot: boot,
    list: function () { return entries.slice(); },
    loadManifest: loadManifest,
    isEnabled: function (id) { return !!enabledMap()[id]; },
    isRunning: function (id) { return !!running[id]; },
    getSettings: getSettings,
    saveSettings: saveSettings,
    enable: enable,
    disable: disable,
    onChange: function (fn) { if (typeof fn === 'function') listeners.push(fn); }
  };
})();
