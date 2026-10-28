/**
 * BiliNest 快捷键注册表（本机）
 * ------------------------------------------------------------
 * 软件快捷键与插件快捷键共用同一套键名规范；设置页据此检查冲突。
 * 这里只负责声明、读取和匹配，具体动作由播放器 / 插件执行。
 */
window.BiliNestShortcuts = (function () {
  'use strict';

  var NATIVE_FIELDS = [
    { id: 'playPause', label: '播放 / 暂停', key: ' ' },
    { id: 'seekBack', label: '后退 5 秒', key: 'ArrowLeft' },
    { id: 'seekForward', label: '前进 5 秒', key: 'ArrowRight' },
    { id: 'volumeUp', label: '音量增加', key: 'ArrowUp' },
    { id: 'volumeDown', label: '音量降低', key: 'ArrowDown' },
    { id: 'fullscreen', label: '进入 / 退出全屏', key: 'f' }
  ];
  var listeners = [];

  function store() { return window.BiliNestStore; }

  function normalizeKey(key) {
    if (typeof key !== 'string') return '';
    if (/^[A-Z]$/.test(key)) return key.toLowerCase();
    return key;
  }

  function displayKey(key) {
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

  function getNative() {
    var saved = (store() && store().get('nativeShortcuts')) || {};
    var out = {};
    NATIVE_FIELDS.forEach(function (field) {
      out[field.id] = normalizeKey(saved[field.id] || field.key);
    });
    return out;
  }

  function saveNative(patch) {
    var current = Object.assign({}, getNative(), patch || {});
    var all = Object.assign({}, (store() && store().get('nativeShortcuts')) || {}, current);
    store().set({ nativeShortcuts: all });
    var next = getNative();
    listeners.forEach(function (fn) {
      try { fn(next); } catch (e) { /* ignore */ }
    });
    return next;
  }

  function matches(e, key) {
    if (!e || e.metaKey || e.ctrlKey || e.altKey) return false;
    return normalizeKey(e.key) === normalizeKey(key);
  }

  function onChange(fn) {
    if (typeof fn === 'function') listeners.push(fn);
  }

  function fields() {
    var native = getNative();
    return NATIVE_FIELDS.map(function (field) {
      return Object.assign({}, field, { key: native[field.id] });
    });
  }

  return {
    fields: fields,
    getNative: getNative,
    saveNative: saveNative,
    normalizeKey: normalizeKey,
    displayKey: displayKey,
    matches: matches,
    onChange: onChange
  };
})();
