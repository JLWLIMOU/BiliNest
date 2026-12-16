/*!
 * Liquid Glass displacement refraction for BiliNest.
 *
 * The displacement-map technique is adapted from Shu Ding's "liquid-glass"
 * (https://github.com/shuding/liquid-glass), released under the MIT License.
 * Copyright (c) 2025 Shu Ding.
 *
 * BiliNest changes:
 *   - attaches refraction to live DOM surfaces instead of a draggable demo;
 *   - regenerates maps on resize and DOM replacement;
 *   - uses a bounded displacement strength suitable for readable UI chrome;
 *   - removes the filter when reduced transparency/high contrast is requested;
 *   - always leaves the existing CSS backdrop-filter as a compatible fallback.
 */
(function () {
  'use strict';

  if (window.BiliNestLiquidGlass) return;

  var TARGETS = [
    { selector: '.topbar', maxOffset: 3.5, band: 14, blur: 0.6 },
    { selector: '.dash-tabs', maxOffset: 8, band: 15, blur: 0.8 },
    { selector: '.floating-search-inner', maxOffset: 9, band: 17, blur: 0.85 },
    { selector: '.batch-bar-inner', maxOffset: 9, band: 17, blur: 0.85 },
    { selector: '.floating-ball', maxOffset: 6, band: 12, blur: 0.35 },
    { selector: '.tab-menu-pop', maxOffset: 7, band: 14, blur: 0.5 },
    { selector: '.modal.study-sheet', maxOffset: 11, band: 24, blur: 1.1 },
    { selector: '.bilinest-frame-studio', maxOffset: 8, band: 16, blur: 0.8 }
  ];

  var svg, defs, nextId = 0;
  var states = new Map();
  var resizeObserver;
  var mutationObserver;
  var supports = supportsRefraction();
  var reducedTransparency = window.matchMedia
    ? window.matchMedia('(prefers-reduced-transparency: reduce)')
    : null;
  var highContrast = window.matchMedia
    ? window.matchMedia('(prefers-contrast: more)')
    : null;

  function supportsRefraction() {
    return !!(window.CSS && CSS.supports &&
      (CSS.supports('backdrop-filter', 'url(#bilinest-test) blur(1px)') ||
       CSS.supports('-webkit-backdrop-filter', 'url(#bilinest-test) blur(1px)')));
  }

  function disabled() {
    return !supports ||
      document.documentElement.getAttribute('data-surface-theme') !== 'liquid' ||
      !!(reducedTransparency && reducedTransparency.matches) ||
      !!(highContrast && highContrast.matches);
  }

  function userBlurBase() {
    var raw = getComputedStyle(document.documentElement).getPropertyValue('--glass-user-blur');
    var value = parseFloat(raw);
    return Number.isFinite(value) ? Math.max(0, Math.min(20, value)) : 0.8;
  }

  function smoothStep(a, b, value) {
    var t = Math.max(0, Math.min(1, (value - a) / (b - a)));
    return t * t * (3 - 2 * t);
  }

  function roundedRectSdf(x, y, halfWidth, halfHeight, radius) {
    var qx = Math.abs(x) - halfWidth + radius;
    var qy = Math.abs(y) - halfHeight + radius;
    return Math.min(Math.max(qx, qy), 0) +
      Math.sqrt(Math.max(qx, 0) * Math.max(qx, 0) + Math.max(qy, 0) * Math.max(qy, 0)) -
      radius;
  }

  function ensureDefs() {
    if (defs) return;
    svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    svg.style.cssText =
      'position:fixed;left:0;top:0;width:0;height:0;overflow:hidden;pointer-events:none;z-index:-1';
    defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
    svg.appendChild(defs);
    document.body.appendChild(svg);
  }

  function configFor(element) {
    for (var i = 0; i < TARGETS.length; i++) {
      if (element.matches && element.matches(TARGETS[i].selector)) return TARGETS[i];
    }
    return null;
  }

  function createState(element, config) {
    ensureDefs();
    var id = 'bilinest-liquid-' + (++nextId);
    var filter = document.createElementNS('http://www.w3.org/2000/svg', 'filter');
    filter.setAttribute('id', id + '-filter');
    filter.setAttribute('filterUnits', 'userSpaceOnUse');
    filter.setAttribute('color-interpolation-filters', 'sRGB');

    var image = document.createElementNS('http://www.w3.org/2000/svg', 'feImage');
    image.setAttribute('id', id + '-map');
    image.setAttribute('preserveAspectRatio', 'none');

    var displacement = document.createElementNS('http://www.w3.org/2000/svg', 'feDisplacementMap');
    displacement.setAttribute('in', 'SourceGraphic');
    displacement.setAttribute('in2', id + '-map');
    displacement.setAttribute('xChannelSelector', 'R');
    displacement.setAttribute('yChannelSelector', 'G');

    filter.appendChild(image);
    filter.appendChild(displacement);
    defs.appendChild(filter);

    var state = {
      element: element,
      config: config,
      id: id,
      filter: filter,
      image: image,
      displacement: displacement,
      width: 0,
      height: 0,
      radius: 0,
      blur: -1,
      active: false,
      frame: 0
    };
    states.set(element, state);
    return state;
  }

  function applyFilter(state) {
    var filterValue =
      'url(#' + state.id + '-filter) blur(' + state.blur +
      'px) saturate(155%) brightness(1.02) contrast(1.02)';
    state.element.style.setProperty('backdrop-filter', filterValue);
    state.element.style.setProperty('-webkit-backdrop-filter', filterValue);
    state.element.classList.add('liquid-glass-refract');
    state.element.setAttribute('data-liquid-glass', state.id);
    state.active = true;
  }

  function updateState(state) {
    state.frame = 0;
    var element = state.element;
    if (!element.isConnected) {
      disposeState(state);
      return;
    }
    if (disabled()) {
      deactivate(state);
      return;
    }

    var rect = element.getBoundingClientRect();
    var width = Math.round(rect.width);
    var height = Math.round(rect.height);
    if (width < 4 || height < 4) {
      deactivate(state);
      return;
    }

    var style = getComputedStyle(element);
    var radius = parseFloat(style.borderTopLeftRadius) || 0;
    radius = Math.max(0, Math.min(radius, width / 2, height / 2));
    var targetBlur = state.config.blur * (userBlurBase() / 0.8);
    if (
      state.active &&
      state.width === width &&
      state.height === height &&
      Math.abs(state.radius - radius) < 0.5
    ) {
      if (Math.abs(state.blur - targetBlur) > 0.01) {
        state.blur = targetBlur;
        applyFilter(state);
      }
      return;
    }

    state.width = width;
    state.height = height;
    state.radius = radius;
    state.blur = targetBlur;
    state.filter.setAttribute('x', '0');
    state.filter.setAttribute('y', '0');
    state.filter.setAttribute('width', String(width));
    state.filter.setAttribute('height', String(height));
    state.image.setAttribute('width', String(width));
    state.image.setAttribute('height', String(height));

    var mapWidth = 96;
    var mapHeight = 64;
    var halfWidth = width / 2;
    var halfHeight = height / 2;
    var band = Math.min(state.config.band, Math.min(width, height) * 0.44);
    var maxOffset = Math.min(state.config.maxOffset, Math.min(width, height) * 0.2);
    if (maxOffset < 1) {
      deactivate(state);
      return;
    }

    var size = mapWidth * mapHeight;
    var rawX = new Float32Array(size);
    var rawY = new Float32Array(size);
    var peak = 0;
    var index = 0;
    for (var y = 0; y < mapHeight; y++) {
      var uvY = (y + 0.5) / mapHeight;
      var py = (uvY - 0.5) * height;
      for (var x = 0; x < mapWidth; x++, index++) {
        var uvX = (x + 0.5) / mapWidth;
        var px = (uvX - 0.5) * width;
        var distance = roundedRectSdf(px, py, halfWidth, halfHeight, radius);
        var inward = Math.max(0, Math.min(1, -distance / band));
        var edge = 1 - smoothStep(0, 1, inward);
        var dx = (0.5 - uvX) * edge;
        var dy = (0.5 - uvY) * edge;
        rawX[index] = dx;
        rawY[index] = dy;
        peak = Math.max(peak, Math.abs(dx), Math.abs(dy));
      }
    }
    if (!peak) {
      deactivate(state);
      return;
    }

    var canvas = document.createElement('canvas');
    canvas.width = mapWidth;
    canvas.height = mapHeight;
    var context = canvas.getContext('2d');
    var pixels = context.createImageData(mapWidth, mapHeight);
    for (var i = 0; i < size; i++) {
      var offset = i * 4;
      pixels.data[offset] = Math.round((rawX[i] / peak) * 127.5 + 127.5);
      pixels.data[offset + 1] = Math.round((rawY[i] / peak) * 127.5 + 127.5);
      pixels.data[offset + 2] = 128;
      pixels.data[offset + 3] = 255;
    }
    context.putImageData(pixels, 0, 0);
    state.image.setAttributeNS(
      'http://www.w3.org/1999/xlink',
      'href',
      canvas.toDataURL('image/png')
    );
    state.displacement.setAttribute('scale', String(maxOffset));

    applyFilter(state);
  }

  function schedule(state) {
    if (state.frame) return;
    state.frame = requestAnimationFrame(function () { updateState(state); });
  }

  function deactivate(state) {
    if (!state.active) return;
    state.active = false;
    state.element.style.removeProperty('backdrop-filter');
    state.element.style.removeProperty('-webkit-backdrop-filter');
    state.element.classList.remove('liquid-glass-refract');
    state.element.removeAttribute('data-liquid-glass');
  }

  function disposeState(state) {
    if (state.frame) cancelAnimationFrame(state.frame);
    deactivate(state);
    if (state.filter && state.filter.parentNode) state.filter.remove();
    resizeObserver.unobserve(state.element);
    states.delete(state.element);
  }

  function attach(element) {
    if (!element || !element.isConnected || states.has(element)) return;
    var config = configFor(element);
    if (!config) return;
    var state = createState(element, config);
    resizeObserver.observe(element);
    updateState(state);
  }

  function reconcile(root) {
    if (!root || !document.body.contains(root)) return;
    for (var i = 0; i < TARGETS.length; i++) {
      if (root.matches && root.matches(TARGETS[i].selector)) attach(root);
      if (root.querySelectorAll) {
        var matches = root.querySelectorAll(TARGETS[i].selector);
        for (var j = 0; j < matches.length; j++) attach(matches[j]);
      }
    }
  }

  function refreshAll() {
    if (disabled()) {
      states.forEach(deactivate);
      return;
    }
    reconcile(document.body);
    states.forEach(schedule);
  }

  function init() {
    if (!document.body || !supports) return;
    ensureDefs();
    resizeObserver = new ResizeObserver(function (entries) {
      for (var i = 0; i < entries.length; i++) {
        var state = states.get(entries[i].target);
        if (state) schedule(state);
      }
    });
    mutationObserver = new MutationObserver(function (records) {
      // 动态菜单 / 弹窗 / 播放器面板会反复重建；只扫描本次新增节点，避免整页重查。
      states.forEach(function (state) {
        if (!state.element.isConnected) disposeState(state);
      });
      for (var i = 0; i < records.length; i++) {
        var added = records[i].addedNodes;
        for (var j = 0; j < added.length; j++) {
          if (added[j].nodeType === 1) reconcile(added[j]);
        }
      }
    });
    mutationObserver.observe(document.body, { childList: true, subtree: true });
    reconcile(document.body);

    var onPreference = function () { refreshAll(); };
    if (reducedTransparency) {
      if (reducedTransparency.addEventListener) reducedTransparency.addEventListener('change', onPreference);
      else if (reducedTransparency.addListener) reducedTransparency.addListener(onPreference);
    }
    if (highContrast) {
      if (highContrast.addEventListener) highContrast.addEventListener('change', onPreference);
      else if (highContrast.addListener) highContrast.addListener(onPreference);
    }
  }

  window.BiliNestLiquidGlass = {
    refresh: refreshAll,
    supports: supports,
    destroy: function () {
      states.forEach(disposeState);
      if (svg && svg.parentNode) svg.remove();
      if (mutationObserver) mutationObserver.disconnect();
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
