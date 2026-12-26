/* OpenMusic 渲染层共享模块：工具函数、图标、共享组件、组合式逻辑 */
(function () {
  'use strict';

  const OM = (window.OM = window.OM || {});
  OM.pages = OM.pages || {};
  OM.components = OM.components || {};
  OM.icons = OM.icons || {};
  OM.winIcons = OM.winIcons || {};

  const C = window.OM_CONST;
  const S = C.STATUS;
  const Vue = window.Vue;
  const { ref, reactive, computed, watch, onMounted, onBeforeUnmount } = Vue;

  // ---------------------------------------------------------------------------
  // 基础工具
  // ---------------------------------------------------------------------------
  function api() {
    return window.openmusic || null;
  }

  function uid() {
    return Date.now() + '_' + Math.random().toString(36).slice(2, 8);
  }

  function extOf(p) {
    const s = String(p == null ? '' : p);
    const base = s.replace(/\\/g, '/').split('/').pop() || '';
    const i = base.lastIndexOf('.');
    return i > 0 ? base.slice(i + 1).toLowerCase() : '';
  }

  function baseOf(p) {
    const s = String(p == null ? '' : p);
    return s.replace(/\\/g, '/').split('/').pop() || s;
  }

  function dirOf(p) {
    const s = String(p == null ? '' : p);
    const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
    return i > 0 ? s.slice(0, i) : s;
  }

  function clampInt(v, min, max, fallback) {
    const n = Math.round(Number(v));
    if (!isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
  }

  function formatSize(bytes) {
    const n = Number(bytes);
    if (!n || !isFinite(n) || n <= 0) return '—';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }

  function formatDuration(sec) {
    const n = Number(sec);
    if (!n || !isFinite(n) || n <= 0) return '—';
    const total = Math.round(n);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = function (x) { return String(x).padStart(2, '0'); };
    return h > 0 ? h + ':' + pad(m) + ':' + pad(s) : pad(m) + ':' + pad(s);
  }

  function timeStr(d) {
    const t = d || new Date();
    const pad = function (x) { return String(x).padStart(2, '0'); };
    return pad(t.getHours()) + ':' + pad(t.getMinutes()) + ':' + pad(t.getSeconds());
  }

  function kindExts(kind) {
    const lower = function (arr) { return arr.map(function (x) { return String(x).toLowerCase(); }); };
    if (kind === 'video') return new Set(lower(C.VIDEO_EXTS));
    if (kind === 'audio') return new Set(lower(C.AUDIO_EXTS));
    if (kind === 'lyric') return new Set(lower(C.LYRIC_EXTS));
    return new Set(lower(C.AUDIO_EXTS).concat(lower(C.VIDEO_EXTS)));
  }

  function normalizeSettings(s) {
    const d = C.DEFAULT_SETTINGS;
    const out = Object.assign({}, d, s || {});
    out.outputPath = typeof out.outputPath === 'string' ? out.outputPath : '';
    out.createFolder = !!out.createFolder;
    out.deleteSourceFile = !!out.deleteSourceFile;
    out.keepCover = !!out.keepCover;
    out.theme = (s && (s.theme === 'dark' || s.theme === 'system')) ? s.theme : 'light';
    if (typeof out.channels !== 'number' || !isFinite(out.channels)) out.channels = -1;
    if (typeof out.volumePercent !== 'number' || !isFinite(out.volumePercent)) out.volumePercent = 100;
    out.volumePercent = Math.max(0, Math.min(200, Math.round(out.volumePercent)));
    return out;
  }

  function msg(type, text) {
    try {
      const EP = window.ElementPlus || {};
      const M = EP.ElMessage;
      if (M && typeof M[type] === 'function') {
        M[type]({ message: String(text), grouping: true });
      } else if (typeof M === 'function') {
        M({ type: type, message: String(text), grouping: true });
      } else {
        console.log('[om:' + type + ']', text);
      }
    } catch (e) {
      console.warn('[om] toast failed', e);
    }
  }

  const toast = {
    success: function (t) { msg('success', t); },
    error: function (t) { msg('error', t); },
    warning: function (t) { msg('warning', t); },
    info: function (t) { msg('info', t); },
  };

  function bitratesFor(fmt) {
    const list = C.BITRATES && C.BITRATES[fmt];
    return Array.isArray(list) ? list.slice() : [];
  }

  function defaultBitrate(fmt) {
    const list = bitratesFor(fmt);
    if (!list.length) return null;
    if (list.indexOf(320) >= 0) return 320;
    if (list.indexOf(128) >= 0) return 128;
    return list[list.length - 1];
  }

  function toBps(kbps) {
    return Math.round(Number(kbps) * 1000);
  }

  function openInFolder(p) {
    if (!p) return;
    const a = api();
    try {
      if (a && typeof a.showInFolder === 'function') { a.showInFolder(p); return; }
      if (a && typeof a.openFolder === 'function') a.openFolder(p);
    } catch (e) { console.warn('[om] openInFolder failed', e); }
  }

  function openOutput(it) {
    if (!it) return;
    const p = it.outputPath || (it.outputs && it.outputs[0]) || '';
    if (p) openInFolder(p);
  }

  OM.util = {
    api: api,
    uid: uid,
    extOf: extOf,
    baseOf: baseOf,
    dirOf: dirOf,
    clampInt: clampInt,
    formatSize: formatSize,
    formatDuration: formatDuration,
    timeStr: timeStr,
    kindExts: kindExts,
    normalizeSettings: normalizeSettings,
    toast: toast,
    bitratesFor: bitratesFor,
    defaultBitrate: defaultBitrate,
    toBps: toBps,
    openInFolder: openInFolder,
    openOutput: openOutput,
  };

  // ---------------------------------------------------------------------------
  // 内联 SVG 图标（24x24 线性风格）
  // ---------------------------------------------------------------------------
  const ICON_ATTR = 'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"';
  function svg(body) {
    return '<svg aria-hidden="true" ' + ICON_ATTR + '>' + body + '</svg>';
  }

  OM.icons = {
    convert: svg('<path d="M4 8h14.5l-3.4-3.4"/><path d="M20 16H5.5l3.4 3.4"/>'),
    video: svg('<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M10.2 9.3l4.6 2.7-4.6 2.7z" fill="currentColor" stroke="none"/>'),
    merge: svg('<path d="M3.5 7h5.8a5 5 0 0 1 5 5"/><path d="M3.5 17h5.8a5 5 0 0 0 5-5"/><path d="M14.3 12H20"/><path d="M17.3 9.1L20.2 12l-2.9 2.9"/>'),
    compress: svg('<path d="M8 3.6v5.1M8 20.4v-5.1M5.2 6.4L8 3.6l2.8 2.8M5.2 17.6L8 20.4l2.8-2.8"/><path d="M16 3.6v5.1M16 20.4v-5.1M13.2 6.4L16 3.6l2.8 2.8M13.2 17.6L16 20.4l2.8-2.8"/>'),
    split: svg('<circle cx="6" cy="7.2" r="2.6"/><circle cx="6" cy="16.8" r="2.6"/><path d="M8.3 8.6L20 16.8M8.3 15.4L20 7.2"/>'),
    id3: svg('<path d="M3.6 11.3V5A1.4 1.4 0 0 1 5 3.6h6.3c.37 0 .73.15.99.41l7.7 7.7a1.4 1.4 0 0 1 0 1.98l-6.3 6.3a1.4 1.4 0 0 1-1.98 0l-7.7-7.7a1.4 1.4 0 0 1-.41-.99z"/><circle cx="8.1" cy="8.1" r="1.4" fill="currentColor" stroke="none"/>'),
    lyric: svg('<path d="M6.5 3.5h7.2l4.3 4.3v11.7a1.5 1.5 0 0 1-1.5 1.5H6.5A1.5 1.5 0 0 1 5 19.5V5a1.5 1.5 0 0 1 1.5-1.5z"/><path d="M13.5 3.6V8h4.3"/><path d="M8.4 12.4h7.2M8.4 15.8h4.6"/>'),
    settings: svg('<circle cx="12" cy="12" r="3.1"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>'),
    plus: svg('<path d="M12 5v14M5 12h14"/>'),
    folderPlus: svg('<path d="M3.5 18V7a2 2 0 0 1 2-2h3.6l2 2.2h7.4a2 2 0 0 1 2 2v8.8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/><path d="M12 10.6v5.2M9.4 13.2h5.2"/>'),
    folderOpen: svg('<path d="M4 20h14.6a1.5 1.5 0 0 0 1.42-1.02l1.88-5.64A1 1 0 0 0 20.95 12H8.2a1.5 1.5 0 0 0-1.42 1.02L4 20z"/><path d="M4 20V6a2 2 0 0 1 2-2h3.6l2 2.2h6.2a2 2 0 0 1 2 2V12"/>'),
    trash: svg('<path d="M4 7h16M9.5 7V4.8a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1V7M6.5 7l.8 12a1.5 1.5 0 0 0 1.5 1.4h6.4a1.5 1.5 0 0 0 1.5-1.4l.8-12"/><path d="M10 11v5.5M14 11v5.5"/>'),
    refresh: svg('<path d="M20 11.5a8 8 0 0 0-14.6-4.3L4 8.8"/><path d="M4 4.5v4.3h4.3"/><path d="M4 12.5a8 8 0 0 0 14.6 4.3L20 15.2"/><path d="M20 19.5v-4.3h-4.3"/>'),
    x: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
    check: svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>'),
    alert: svg('<path d="M12 3.8l9.2 16H2.8z"/><path d="M12 10v4.2"/><circle cx="12" cy="17" r="0.9" fill="currentColor" stroke="none"/>'),
    up: svg('<path d="M12 19V5M6 11l6-6 6 6"/>'),
    down: svg('<path d="M12 5v14M6 13l6 6 6-6"/>'),
    music: svg('<path d="M9 17.5V6.2l10-2.2v11"/><circle cx="6.4" cy="17.5" r="2.5"/><circle cx="16.4" cy="15" r="2.5"/>'),
    film: svg('<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M7.5 5v14M16.5 5v14M3 9.5h4.5M3 14.5h4.5M16.5 9.5H21M16.5 14.5H21"/>'),
    info: svg('<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5"/><circle cx="12" cy="8" r="0.9" fill="currentColor" stroke="none"/>'),
    upload: svg('<path d="M12 15.5V4.5M7.5 9L12 4.5 16.5 9"/><path d="M4.5 15v3.5a1.5 1.5 0 0 0 1.5 1.5h12a1.5 1.5 0 0 0 1.5-1.5V15"/>'),
    play: svg('<path d="M7.4 5.3L18.6 12 7.4 18.7z" fill="currentColor" stroke="none"/>'),
    pause: svg('<rect x="6.5" y="5" width="3.8" height="14" rx="1.1" fill="currentColor" stroke="none"/><rect x="13.7" y="5" width="3.8" height="14" rx="1.1" fill="currentColor" stroke="none"/>'),
    volume: svg('<path d="M11 5.2L6.6 9H3.6v6h3L11 18.8V5.2z"/><path d="M15.1 8.8a4.5 4.5 0 0 1 0 6.4"/><path d="M17.9 6a8.5 8.5 0 0 1 0 12"/>'),
  };

  OM.winIcons = {
    min: '<svg aria-hidden="true" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"><path d="M2 6h8"/></svg>',
    max: '<svg aria-hidden="true" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.1"><rect x="2.2" y="2.2" width="7.6" height="7.6" rx="1.2"/></svg>',
    close: '<svg aria-hidden="true" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"><path d="M2.4 2.4l7.2 7.2M9.6 2.4l-7.2 7.2"/></svg>',
  };

  OM.logoSvg =
    '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
    '<defs><linearGradient id="om-logo-g" x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">' +
    '<stop offset="0" stop-color="#6671FF"/><stop offset="0.55" stop-color="#7C5CF6"/><stop offset="1" stop-color="#A456F2"/>' +
    '</linearGradient></defs>' +
    '<rect x="1.5" y="1.5" width="21" height="21" rx="6.2" fill="url(#om-logo-g)"/>' +
    '<path d="M9.6 16.6V8.4l7.2-1.7v8" stroke="#ffffff" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>' +
    '<ellipse cx="7.6" cy="16.7" rx="2.2" ry="1.9" fill="#ffffff"/>' +
    '<ellipse cx="14.8" cy="14.9" rx="2.2" ry="1.9" fill="#ffffff"/>' +
    '</svg>';

  // ---------------------------------------------------------------------------
  // 组合式函数：容器高度（给 el-table 的 height 用）
  // ---------------------------------------------------------------------------
  function useAutoHeight(elRef, fallback) {
    const h = ref(fallback || 320);
    let ro = null;
    let attached = null;

    function detach() {
      if (ro) { try { ro.disconnect(); } catch (_) {} ro = null; }
      attached = null;
    }
    function update() {
      if (!attached) return;
      try {
        if (typeof attached.getBoundingClientRect !== 'function') return;
        const rect = attached.getBoundingClientRect();
        if (!rect || !(rect.height > 0)) return;
        let pad = 0;
        const cs = window.getComputedStyle ? window.getComputedStyle(attached) : null;
        if (cs) pad = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
        h.value = Math.max(140, Math.floor(rect.height - pad));
      } catch (e) {
        /* 忽略测量异常，保留默认高度 */
      }
    }
    function attach(el) {
      detach();
      if (!el) return;
      attached = el;
      update();
      if (typeof ResizeObserver !== 'undefined') {
        ro = new ResizeObserver(update);
        ro.observe(el);
      } else {
        window.addEventListener('resize', update);
      }
    }
    watch(elRef, function (el) { attach(el || null); }, { immediate: true, flush: 'post' });
    onBeforeUnmount(detach);
    return h;
  }

  // ---------------------------------------------------------------------------
  // 组合式函数：文件列表（添加/拖拽/probe/去重/统计）
  // ---------------------------------------------------------------------------
  function useFileItems(opts) {
    opts = opts || {};
    const kind = opts.kind || 'media';
    const doProbe = opts.probe !== false;
    const extSet = kindExts(kind);

    const items = ref([]);
    const dragOver = ref(false);
    const picking = ref(false);
    const currentRow = ref(null);
    const probeQueue = [];
    const MAX_CONCURRENT_PROBES = 4;
    let activeProbes = 0;
    let dragDepth = 0;
    let askingRedo = false;

    async function probeOne(it) {
      const a = api();
      if (!a || typeof a.probe !== 'function') {
        it.probing = false;
        it.probed = true;
        it.probeError = '系统接口不可用，无法读取文件信息';
        return;
      }
      let r = null;
      try {
        r = await a.probe(it.path);
      } catch (e) {
        r = { ok: false, error: e && e.message ? e.message : String(e) };
      }
      if (!items.value.some(function (x) { return x.id === it.id; })) return;
      r = r && typeof r === 'object' ? r : {};
      it.probing = false;
      it.probed = true;
      if (r.name) it.name = String(r.name);
      if (r.ext) it.ext = String(r.ext).toLowerCase();
      if (typeof r.size === 'number' && r.size > 0) it.size = r.size;
      if (typeof r.duration === 'number' && r.duration > 0) it.duration = r.duration;
      if (typeof r.hasCover === 'boolean') it.hasCover = r.hasCover;
      if (typeof r.hasVideo === 'boolean') it.hasVideo = r.hasVideo;
      it.codec = r.codec || '';
      it.bitrate = typeof r.bitrate === 'number' ? r.bitrate : 0;
      it.sampleRate = typeof r.sampleRate === 'number' ? r.sampleRate : 0;
      it.channels = typeof r.channels === 'number' ? r.channels : 0;
      if (r.ok) {
        it.probeError = '';
      } else {
        it.probeError = r.error ? String(r.error) : '无法解析该文件';
      }
    }

    function pumpProbe() {
      // 最多同时并发 4 路文件探测，兼顾大列表速度与磁盘 IO 负载
      while (activeProbes < MAX_CONCURRENT_PROBES && probeQueue.length) {
        const it = probeQueue.shift();
        if (!it || !items.value.some(function (x) { return x.id === it.id; })) continue;
        activeProbes++;
        Promise.resolve(probeOne(it)).then(function () {
          activeProbes = Math.max(0, activeProbes - 1);
          pumpProbe();
        }, function () {
          activeProbes = Math.max(0, activeProbes - 1);
          pumpProbe();
        });
      }
    }

    function enqueueProbe(list) {
      list.forEach(function (it) { probeQueue.push(it); });
      pumpProbe();
    }

    function addPaths(paths) {
      const list = Array.isArray(paths) ? paths : (paths ? [paths] : []);
      const seen = {};
      items.value.forEach(function (it) { seen[String(it.path).toLowerCase()] = true; });
      const added = [];
      let dup = 0;
      let rejected = 0;
      list.forEach(function (raw) {
        const p = raw ? String(raw) : '';
        if (!p) return;
        const key = p.toLowerCase();
        if (seen[key]) { dup++; return; }
        seen[key] = true;
        const ext = extOf(p);
        if (!ext || !extSet.has(ext)) { rejected++; return; }
        const it = reactive({
          id: uid(),
          path: p,
          name: baseOf(p),
          ext: ext,
          size: 0,
          duration: 0,
          hasCover: false,
          hasVideo: false,
          codec: '',
          bitrate: 0,
          sampleRate: 0,
          channels: 0,
          status: S.Idle,
          progress: 0,
          message: '',
          error: '',
          outputPath: '',
          outputs: [],
          outputSize: 0,
          probing: doProbe,
          probed: !doProbe,
          probeError: '',
          indeterminate: false,
        });
        items.value.push(it);
        added.push(it);
      });
      if (rejected > 0) toast.warning('已忽略 ' + rejected + ' 个不支持的文件');
      if (dup > 0 && added.length === 0 && rejected === 0) toast.info('所选文件已在列表中');
      if (added.length && doProbe) enqueueProbe(added);
      if (added.length && typeof opts.onAdded === 'function') {
        try { opts.onAdded(added); } catch (e) { console.error('[om] onAdded', e); }
      }
      return added;
    }

    async function pickFiles() {
      if (picking.value) return;
      const a = api();
      if (!a || typeof a.selectFiles !== 'function') { toast.error('系统接口不可用，请重启应用'); return; }
      picking.value = true;
      try {
        const paths = await a.selectFiles({ mode: 'files', kind: kind });
        if (Array.isArray(paths) && paths.length) addPaths(paths);
      } catch (e) {
        toast.error('选择文件失败：' + (e && e.message ? e.message : String(e)));
      } finally { picking.value = false; }
    }

    async function pickFolder() {
      if (picking.value) return;
      const a = api();
      if (!a || typeof a.selectFiles !== 'function') { toast.error('系统接口不可用，请重启应用'); return; }
      picking.value = true;
      try {
        const paths = await a.selectFiles({ mode: 'folder', kind: kind });
        if (Array.isArray(paths) && paths.length) addPaths(paths);
      } catch (e) {
        toast.error('选择文件夹失败：' + (e && e.message ? e.message : String(e)));
      } finally { picking.value = false; }
    }

    function hasFiles(e) {
      const dt = e && e.dataTransfer;
      if (!dt || !dt.types) return false;
      for (let i = 0; i < dt.types.length; i++) {
        if (dt.types[i] === 'Files') return true;
      }
      return false;
    }

    function onDragEnter(e) {
      if (!hasFiles(e)) return;
      dragDepth++;
      dragOver.value = true;
    }

    function onDragOver(e) {
      if (!hasFiles(e)) return;
      if (e && typeof e.preventDefault === 'function') e.preventDefault();
      if (e && e.dataTransfer) { try { e.dataTransfer.dropEffect = 'copy'; } catch (_) {} }
      dragOver.value = true;
    }

    function onDragLeave(e) {
      if (!dragOver.value) return;
      const out = !e || e.relatedTarget == null ||
        e.clientX <= 0 || e.clientY <= 0 ||
        e.clientX >= window.innerWidth || e.clientY >= window.innerHeight;
      if (out) { dragDepth = 0; dragOver.value = false; return; }
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) dragOver.value = false;
    }

    async function dropPathsFromEvent(e) {
      const dt = e && e.dataTransfer;
      const files = dt && dt.files ? Array.prototype.slice.call(dt.files) : [];
      if (!files.length) return;
      const a = api();
      const paths = [];
      files.forEach(function (f) {
        let p = '';
        try {
          p = (a && typeof a.getPathForFile === 'function') ? a.getPathForFile(f) : (f && f.path ? f.path : '');
        } catch (_) { p = ''; }
        if (p) paths.push(String(p));
      });
      if (!paths.length) { toast.warning('无法获取拖入文件的路径'); return; }
      // 优先由主进程展开目录（递归加入其中的音频）；不可用或失败时回退为直接加入
      let handled = false;
      if (a && typeof a.expandPaths === 'function') {
        try {
          const expanded = await a.expandPaths(paths, kind);
          if (Array.isArray(expanded) && expanded.length) {
            addPaths(expanded);
            handled = true;
          }
        } catch (_) {
          handled = false;
        }
      }
      if (!handled) addPaths(paths);
    }

    async function onDrop(e) {
      dragDepth = 0;
      dragOver.value = false;
      if (e && typeof e.preventDefault === 'function') e.preventDefault();
      try {
        await dropPathsFromEvent(e);
      } catch (err) {
        console.warn('[om] drop failed', err);
      }
    }

    function onRowSelect(row) {
      currentRow.value = row || null;
    }

    function removeSelected() {
      const row = currentRow.value;
      if (!row) return false;
      currentRow.value = null;
      const exists = items.value.some(function (x) { return x.id === row.id; });
      if (!exists) return false;
      removeItem(row);
      return !items.value.some(function (x) { return x.id === row.id; });
    }

    function openOutputDir() {
      const done = items.value.find(function (it) { return Number(it.status) === S.Done && !!it.outputPath; });
      if (done) { openInFolder(done.outputPath); return; }
      toast.info('暂无已完成的输出文件');
    }

    function removeItem(it) {
      if (!it) return;
      const s = Number(it.status);
      if (s === S.Pending || s === S.Converting || s === S.Cancelling) return;
      const idx = items.value.findIndex(function (x) { return x.id === it.id; });
      if (idx >= 0) items.value.splice(idx, 1);
    }

    function reprobeItem(it) {
      if (!it || it.probing || !doProbe) return;
      it.probing = true;
      it.probed = false;
      it.probeError = '';
      enqueueProbe([it]);
    }

    function hasActive() {
      return items.value.some(function (it) {
        const s = Number(it.status);
        return s === S.Pending || s === S.Converting || s === S.Cancelling;
      });
    }

    function clearItems() {
      items.value.splice(0, items.value.length);
      probeQueue.length = 0;
      dragDepth = 0;
      dragOver.value = false;
      currentRow.value = null;
    }

    function clearAll() {
      if (hasActive()) { toast.warning('有任务正在进行中，请先取消后再清空'); return false; }
      clearItems();
      return true;
    }

    // 判断是否为已完成、失败或读取异常的项目（支持一键清理）
    function isCleanableItem(it) {
      if (!it) return false;
      const s = Number(it.status);
      return s === S.Done || s === S.Failed || !!it.probeError;
    }

    const cleanableCount = computed(function () {
      return items.value.filter(isCleanableItem).length;
    });

    function clearFinished() {
      if (hasActive()) { toast.warning('有任务正在进行中，请先取消后再清理'); return 0; }
      const before = items.value.length;
      const remain = items.value.filter(function (it) { return !isCleanableItem(it); });
      const removed = before - remain.length;
      if (!removed) return 0;
      items.value.splice(0, items.value.length);
      remain.forEach(function (it) { items.value.push(it); });
      if (currentRow.value && !items.value.some(function (x) { return x.id === currentRow.value.id; })) {
        currentRow.value = null;
      }
      for (let i = probeQueue.length - 1; i >= 0; i--) {
        const q = probeQueue[i];
        if (!q || !items.value.some(function (x) { return x.id === q.id; })) probeQueue.splice(i, 1);
      }
      toast.info('已清理 ' + removed + ' 个项目');
      return removed;
    }

    function collectRunnable() {
      return items.value.filter(function (it) {
        return !it.probing && !it.probeError && Number(it.status) !== S.Done;
      });
    }

    // 全部有效项均已完成时，询问用户是否整表重新处理（会生成新的输出文件）
    async function collectRunnableOrRedo(verb) {
      verb = String(verb || '处理');
      const none = function () { return { list: [], redo: false }; };
      const list = collectRunnable();
      if (list.length) return { list: list, redo: false };
      const valid = validItems.value;
      if (!valid.length) return none();
      const n = valid.length;
      const MB = window.ElementPlus && window.ElementPlus.ElMessageBox;
      if (!MB || typeof MB.confirm !== 'function' || askingRedo) return none();
      askingRedo = true;
      let confirmed = false;
      try {
        await MB.confirm(
          '列表中的 ' + n + ' 个文件均已处理完成，是否重新' + verb + '？重新处理会生成新的输出文件（重名时自动加序号）。',
          '重新' + verb,
          { confirmButtonText: '重新' + verb, cancelButtonText: '取消', type: 'warning' }
        );
        confirmed = true;
      } catch (_) {
        confirmed = false;
      } finally {
        askingRedo = false;
      }
      return confirmed ? { list: valid.slice(), redo: true } : none();
    }

    const validItems = computed(function () {
      return items.value.filter(function (it) { return !it.probing && !it.probeError; });
    });
    const validCount = computed(function () { return validItems.value.length; });
    const doneCount = computed(function () {
      return items.value.filter(function (it) { return Number(it.status) === S.Done; }).length;
    });
    const allDone = computed(function () {
      return validCount.value > 0 && doneCount.value === validCount.value;
    });
    const failedCount = computed(function () {
      return items.value.filter(function (it) { return Number(it.status) === S.Failed; }).length;
    });
    const activeCount = computed(function () {
      return items.value.filter(function (it) {
        const s = Number(it.status);
        return s === S.Pending || s === S.Converting || s === S.Cancelling;
      }).length;
    });
    const overall = computed(function () {
      const v = validItems.value;
      if (!v.length) return 0;
      let sum = 0;
      v.forEach(function (it) {
        const s = Number(it.status);
        if (s === S.Done) sum += 100;
        else if (s === S.Failed) sum += 0;
        else sum += Math.max(0, Math.min(100, Number(it.progress) || 0));
      });
      return Math.round(sum / v.length);
    });
    const overallStatus = computed(function () {
      const v = validItems.value;
      if (!v.length) return '';
      let d = 0;
      let f = 0;
      v.forEach(function (it) {
        const s = Number(it.status);
        if (s === S.Done) d++;
        else if (s === S.Failed) f++;
      });
      if (d + f < v.length) return '';
      if (f === 0) return 'success';
      if (d === 0) return 'exception';
      return 'warning';
    });

    return {
      kind: kind,
      items: items,
      dragOver: dragOver,
      picking: picking,
      addPaths: addPaths,
      pickFiles: pickFiles,
      pickFolder: pickFolder,
      onDragEnter: onDragEnter,
      onDragOver: onDragOver,
      onDragLeave: onDragLeave,
      onDrop: onDrop,
      dropPathsFromEvent: dropPathsFromEvent,
      removeItem: removeItem,
      reprobeItem: reprobeItem,
      hasActive: hasActive,
      clearItems: clearItems,
      clearAll: clearAll,
      cleanableCount: cleanableCount,
      clearFinished: clearFinished,
      collectRunnable: collectRunnable,
      collectRunnableOrRedo: collectRunnableOrRedo,
      currentRow: currentRow,
      onRowSelect: onRowSelect,
      removeSelected: removeSelected,
      openOutputDir: openOutputDir,
      validItems: validItems,
      validCount: validCount,
      doneCount: doneCount,
      allDone: allDone,
      failedCount: failedCount,
      activeCount: activeCount,
      overall: overall,
      overallStatus: overallStatus,
    };
  }

  // ---------------------------------------------------------------------------
  // 组合式函数：任务执行（startTask + onTaskProgress 事件流）
  // ---------------------------------------------------------------------------
  function useTaskRunner(items) {
    const running = ref(false);
    let off = null;
    let cancelAllFlag = false;
    let currentRunId = '';

    function findItem(id) {
      return items.value.find(function (x) { return x.id === id; }) || null;
    }

    // 窗口处于后台（最小化 / 被遮挡）时，任务结束后发送系统通知
    function notifyFinished(valid) {
      try {
        if (typeof document === 'undefined' || document.hidden !== true) return;
        if (typeof Notification !== 'function' || Notification.permission !== 'granted') return;
        let ok = 0;
        let fail = 0;
        valid.forEach(function (it) {
          const s = Number(it.status);
          if (s === S.Done) ok++;
          else if (s === S.Failed) fail++;
        });
        new Notification('OpenMusic', { body: '任务已完成：成功 ' + ok + ' 个，失败 ' + fail + ' 个' });
      } catch (e) {
        console.warn('[om] notify failed', e);
      }
    }

    function applyProgress(ev) {
      if (!ev || !ev.id) return;
      // 忽略不属于当前运行批次的滞后事件，避免状态串扰
      if (ev.runId && currentRunId && ev.runId !== currentRunId) return;
      const it = findItem(ev.id);
      if (!it) return;
      const st = Number(ev.status);
      if (st === S.Converting) {
        it.status = S.Converting;
        it.indeterminate = !!ev.indeterminate;
        const p = Number(ev.progress);
        if (isFinite(p)) it.progress = Math.max(0, Math.min(99, Math.round(p)));
        if (ev.message) it.message = String(ev.message);
      } else if (st === S.Done) {
        it.status = S.Done;
        it.progress = 100;
        it.error = '';
        it.message = '';
        it.indeterminate = false;
        const r = ev.result || {};
        it.outputs = Array.isArray(r.outputs) ? r.outputs.slice() : [];
        it.outputPath = r.outputPath || it.outputs[0] || '';
        it.outputSize = Number(r.size) > 0 ? Number(r.size) : 0;
      } else if (st === S.Failed) {
        const r = ev.result || {};
        it.status = S.Failed;
        it.indeterminate = false;
        it.error = r.error ? String(r.error) : (ev.message ? String(ev.message) : '处理失败');
        if (Number(it.progress) >= 100) it.progress = 99;
        if (!isFinite(Number(it.progress))) it.progress = 0;
      } else if (st === S.Cancelling) {
        it.status = S.Cancelling;
      } else if (st === S.Pending) {
        const cur = Number(it.status);
        if (cur !== S.Converting && cur !== S.Done && cur !== S.Failed) it.status = S.Pending;
      }
    }

    function subscribe() {
      const a = api();
      if (!a || typeof a.onTaskProgress !== 'function' || off) return;
      try {
        const ret = a.onTaskProgress(function (ev) { applyProgress(ev); });
        if (typeof ret === 'function') off = ret;
      } catch (e) {
        console.warn('[om] onTaskProgress failed', e);
      }
    }

    function unsubscribe() {
      if (typeof off === 'function') {
        try { off(); } catch (_) {}
      }
      off = null;
    }

    onMounted(subscribe);
    onBeforeUnmount(unsubscribe);

    async function run(list, prepareFn, options) {
      options = options || {};
      if (running.value) return false;
      const valid = (list || []).filter(function (it) { return it && !it.probing && !it.probeError; });
      if (!valid.length) { toast.warning('没有可处理的文件'); return false; }
      let prep = null;
      try {
        prep = prepareFn(valid);
      } catch (e) {
        prep = { error: e && e.message ? e.message : String(e) };
      }
      if (!prep) return false;
      if (prep.error) { toast.warning(prep.error); return false; }

      // 本次运行的标识：取消时仅取消本页本次任务，避免误杀其他页面的任务
      prep.payload = prep.payload && typeof prep.payload === 'object' ? prep.payload : {};
      prep.payload.runId = uid();
      currentRunId = prep.payload.runId;

      cancelAllFlag = false;
      valid.forEach(function (it) {
        it.status = S.Pending;
        it.progress = 0;
        it.error = '';
        it.message = '';
        it.outputPath = '';
        it.outputs = [];
        it.outputSize = 0;
        it.indeterminate = false;
      });

      running.value = true;
      let res = null;
      try {
        const a = api();
        if (!a || typeof a.startTask !== 'function') throw new Error('系统接口不可用，请重启应用');
        res = await a.startTask(prep.payload);
      } catch (e) {
        res = { ok: false, error: e && e.message ? e.message : String(e) };
      }
      res = res && typeof res === 'object' ? res : { ok: true };

      // 等待可能滞后的进度事件到达
      await new Promise(function (r) { setTimeout(r, 150); });

      const errAll = res.ok === false ? (res.error || '任务执行失败') : '';
      valid.forEach(function (it) {
        if (!items.value.some(function (x) { return x.id === it.id; })) return;
        const was = Number(it.status);
        if (was !== S.Pending && was !== S.Converting && was !== S.Cancelling) return;
        it.indeterminate = false;
        if (was === S.Cancelling || cancelAllFlag) {
          it.status = S.Failed;
          it.error = '已取消';
          return;
        }
        if (errAll) {
          it.status = S.Failed;
          it.error = errAll;
          return;
        }
        if (was === S.Converting || options.tolerateMissingEvents) {
          it.status = S.Done;
          it.progress = 100;
          it.error = '';
          return;
        }
        it.status = S.Failed;
        it.error = '任务已结束，未处理该文件';
      });

      if (options.tolerateMissingEvents && res.ok !== false) {
        let shared = '';
        let sharedOutputs = [];
        valid.forEach(function (it) {
          if (!shared && it.outputPath) {
            shared = it.outputPath;
            sharedOutputs = (it.outputs || []).slice();
          }
        });
        if (!shared && res.outputPath) shared = String(res.outputPath);
        if (!shared && res.result && res.result.outputPath) shared = String(res.result.outputPath);
        if (shared) {
          valid.forEach(function (it) {
            if (Number(it.status) === S.Done && !it.outputPath) {
              it.outputPath = shared;
              if (!it.outputs || !it.outputs.length) it.outputs = sharedOutputs.slice();
            }
          });
        }
      }

      notifyFinished(valid);
      running.value = false;
      if (errAll) {
        const allCancelled = valid.length > 0 && valid.every(function (it) {
          return Number(it.status) === S.Failed && String(it.error) === '已取消';
        });
        if (!allCancelled) toast.error(errAll);
      }
      return res.ok !== false;
    }

    async function cancelItem(it) {
      if (!it) return;
      const s = Number(it.status);
      if (s !== S.Pending && s !== S.Converting) return;
      it.status = S.Cancelling;
      const a = api();
      if (a && typeof a.cancelTask === 'function') {
        try { await a.cancelTask(it.id, currentRunId || ''); } catch (_) {}
      }
    }

    async function cancelAll() {
      if (!running.value) return;
      cancelAllFlag = true;
      items.value.forEach(function (it) {
        const s = Number(it.status);
        if (s === S.Pending || s === S.Converting) it.status = S.Cancelling;
      });
      const a = api();
      if (a && typeof a.cancelTask === 'function') {
        try { await a.cancelTask('*', currentRunId || ''); } catch (_) {}
      }
    }

    return {
      running: running,
      run: run,
      cancelItem: cancelItem,
      cancelAll: cancelAll,
      applyProgress: applyProgress,
    };
  }

  // ---------------------------------------------------------------------------
  // 全局音频试听控制器 OM.player（单例隐藏 Audio 实例）
  // ---------------------------------------------------------------------------
  const lyricExtSetGlobal = kindExts('lyric');

  function formatPlayerTime(sec) {
    const n = Number(sec);
    if (!isFinite(n) || n <= 0) return '00:00';
    const total = Math.floor(n);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = function (x) { return String(x).padStart(2, '0'); };
    return h > 0 ? h + ':' + pad(m) + ':' + pad(s) : pad(m) + ':' + pad(s);
  }

  let audioEl = null;
  let loadSeq = 0;
  let pendingSeekSec = null;
  let suppressAudioError = false;

  const player = reactive({
    visible: false,
    playing: false,
    loading: false,
    title: '',
    ext: '',
    srcPath: '',
    outputPath: '',
    mode: 'source',
    currentTime: 0,
    duration: 0,
    error: '',
    volume: 100,
  });

  function ensureAudio() {
    if (audioEl) return audioEl;
    if (typeof Audio !== 'function') return null;
    const el = new Audio();
    el.preload = 'metadata';
    el.volume = Math.max(0, Math.min(1, Number(player.volume) / 100));

    el.addEventListener('loadedmetadata', function () {
      player.duration = isFinite(el.duration) && el.duration > 0 ? el.duration : player.duration;
      if (pendingSeekSec != null && isFinite(pendingSeekSec) && pendingSeekSec > 0) {
        const target = player.duration > 0 ? Math.min(pendingSeekSec, Math.max(0, player.duration - 0.1)) : pendingSeekSec;
        try { el.currentTime = target; } catch (_) {}
        player.currentTime = target;
      }
      pendingSeekSec = null;
    });
    el.addEventListener('canplay', function () {
      player.loading = false;
    });
    el.addEventListener('timeupdate', function () {
      if (isFinite(el.currentTime) && el.currentTime >= 0) player.currentTime = el.currentTime;
    });
    el.addEventListener('play', function () {
      player.playing = true;
      player.loading = false;
      player.error = '';
    });
    el.addEventListener('pause', function () {
      player.playing = false;
    });
    el.addEventListener('ended', function () {
      player.playing = false;
      player.currentTime = player.duration > 0 ? player.duration : 0;
    });
    el.addEventListener('error', function () {
      if (suppressAudioError || !player.visible || !el.getAttribute('src')) return;
      const msgText = '无法播放该音频，请确认文件未损坏且编码受支持';
      player.loading = false;
      player.playing = false;
      player.error = msgText;
      toast.error(msgText);
    });
    audioEl = el;
    return el;
  }

  async function resolveAudioUrl(targetPath) {
    if (!targetPath) return { ok: false, error: '未找到可播放的文件路径' };
    const a = api();
    if (a && typeof a.resolvePlayable === 'function') {
      try {
        const r = await a.resolvePlayable(targetPath);
        if (typeof r === 'string' && r) return { ok: true, url: r };
        if (r && typeof r === 'object') {
          if (r.ok && r.url) return { ok: true, url: String(r.url) };
          if (r.ok === false) return { ok: false, error: r.error ? String(r.error) : '无法解析可播放地址' };
        }
      } catch (e) {
        console.warn('[om] resolvePlayable failed, fallback toFileUrl', e);
      }
    }
    if (a && typeof a.toFileUrl === 'function') {
      try {
        const u = a.toFileUrl(targetPath);
        if (u) return { ok: true, url: String(u) };
      } catch (_) {}
    }
    return { ok: false, error: '本地播放接口不可用' };
  }

  function resetAudioSrc(el) {
    if (!el) return;
    suppressAudioError = true;
    try { el.pause(); } catch (_) {}
    try {
      el.removeAttribute('src');
      el.load();
    } catch (_) {}
    // 下一事件循环恢复错误监听，避免清空 src 触发的异步 error 误报
    setTimeout(function () { suppressAudioError = false; }, 0);
  }

  async function loadAndPlay(targetPath, preserveTime) {
    const seq = ++loadSeq;
    pendingSeekSec = (preserveTime && preserveTime > 0) ? preserveTime : null;
    player.loading = true;
    player.playing = false;
    player.error = '';
    player.currentTime = preserveTime > 0 ? preserveTime : 0;

    const el = ensureAudio();
    if (!el) {
      player.loading = false;
      player.error = '当前环境不支持音频试听';
      toast.error(player.error);
      return;
    }

    const res = await resolveAudioUrl(targetPath);
    if (seq !== loadSeq) return;
    if (!res.ok || !res.url) {
      player.loading = false;
      player.playing = false;
      player.error = res.error || '无法播放该文件';
      toast.error(player.error);
      return;
    }

    suppressAudioError = false;
    player.ext = extOf(targetPath) || player.ext;
    el.volume = Math.max(0, Math.min(1, Number(player.volume) / 100));
    el.src = res.url;
    try {
      const p = el.play();
      if (p && typeof p.then === 'function') {
        await p;
      }
    } catch (e) {
      if (seq !== loadSeq) return;
      player.loading = false;
      player.playing = false;
      if (e && e.name !== 'AbortError') {
        player.error = '音频播放失败：' + (e && e.message ? e.message : String(e));
        toast.error(player.error);
      }
    }
  }

  player.playItem = function (item, preferOutput) {
    if (!item) return;
    const isStr = typeof item === 'string';
    const srcPath = isStr ? item : (item.path ? String(item.path) : '');
    const outputPath = isStr
      ? ''
      : (item.outputPath ? String(item.outputPath) : ((Array.isArray(item.outputs) && item.outputs[0]) ? String(item.outputs[0]) : ''));
    let nextMode = 'source';
    if (preferOutput && outputPath) nextMode = 'output';
    else if (!srcPath && outputPath) nextMode = 'output';
    const targetPath = nextMode === 'output' ? outputPath : srcPath;
    if (!targetPath) {
      toast.warning('未找到可试听的音频路径');
      return;
    }

    // 同一曲目且同一模式再次点击，直接切换暂停/继续
    if (
      player.visible &&
      player.srcPath === srcPath &&
      player.outputPath === outputPath &&
      player.mode === nextMode &&
      !player.error
    ) {
      player.toggle();
      return;
    }

    player.visible = true;
    player.srcPath = srcPath;
    player.outputPath = outputPath;
    player.mode = nextMode;
    player.title = (!isStr && item.name) ? String(item.name) : baseOf(targetPath);
    player.ext = extOf(targetPath) || (!isStr && item.ext ? String(item.ext).toLowerCase() : '');
    player.duration = (!isStr && Number(item.duration) > 0 && nextMode === 'source') ? Number(item.duration) : 0;
    loadAndPlay(targetPath, 0);
  };

  player.toggle = function () {
    const el = audioEl;
    const targetPath = player.mode === 'output' ? player.outputPath : player.srcPath;
    if (!el || !el.getAttribute('src')) {
      if (targetPath) loadAndPlay(targetPath, 0);
      return;
    }
    if (player.playing) {
      el.pause();
      return;
    }
    if (player.duration > 0 && el.currentTime >= player.duration - 0.1) {
      try { el.currentTime = 0; } catch (_) {}
      player.currentTime = 0;
    }
    try {
      const p = el.play();
      if (p && typeof p.catch === 'function') {
        p.catch(function (e) {
          if (e && e.name !== 'AbortError') {
            player.error = '音频播放失败';
            toast.error(player.error);
          }
        });
      }
    } catch (_) {}
  };

  player.seek = function (sec) {
    const max = player.duration > 0 ? player.duration : 0;
    let s = Number(sec);
    if (!isFinite(s) || s < 0) s = 0;
    if (max > 0) s = Math.min(max, s);
    player.currentTime = s;
    if (audioEl && audioEl.getAttribute('src')) {
      try { audioEl.currentTime = s; } catch (_) {}
    }
  };

  player.switchMode = function (mode) {
    if (mode !== 'source' && mode !== 'output') return;
    if (mode === player.mode) return;
    const targetPath = mode === 'output' ? player.outputPath : player.srcPath;
    if (!targetPath) return;
    const prevTime = player.currentTime > 0 ? player.currentTime : 0;
    player.mode = mode;
    player.ext = extOf(targetPath) || player.ext;
    loadAndPlay(targetPath, prevTime);
  };

  player.setVolume = function (v) {
    const vol = clampInt(v, 0, 100, 100);
    player.volume = vol;
    if (audioEl) audioEl.volume = vol / 100;
  };

  player.close = function () {
    loadSeq++;
    pendingSeekSec = null;
    if (audioEl) resetAudioSrc(audioEl);
    player.visible = false;
    player.playing = false;
    player.loading = false;
    player.title = '';
    player.ext = '';
    player.srcPath = '';
    player.outputPath = '';
    player.mode = 'source';
    player.currentTime = 0;
    player.duration = 0;
    player.error = '';
  };

  OM.player = player;

  // ---------------------------------------------------------------------------
  // 共享组件
  // ---------------------------------------------------------------------------
  const OmPlayerBar = {
    name: 'OmPlayerBar',
    setup: function () {
      const dragging = ref(false);
      const dragVal = ref(0);

      const canCompare = computed(function () {
        return !!(player.srcPath && player.outputPath);
      });
      const sliderMax = computed(function () {
        return player.duration > 0 ? player.duration : 100;
      });
      const sliderVal = computed({
        get: function () {
          return dragging.value ? dragVal.value : player.currentTime;
        },
        set: function (v) {
          dragging.value = true;
          dragVal.value = Number(v) || 0;
        },
      });
      const displayTime = computed(function () {
        return formatPlayerTime(dragging.value ? dragVal.value : player.currentTime);
      });
      const displayDuration = computed(function () {
        return formatPlayerTime(player.duration);
      });
      const extLabel = computed(function () {
        return player.ext ? String(player.ext).toUpperCase() : 'AUDIO';
      });
      const activePathTitle = computed(function () {
        const p = player.mode === 'output' ? player.outputPath : player.srcPath;
        return p ? (player.title + '\n' + p) : player.title;
      });
      const volVal = computed({
        get: function () { return player.volume; },
        set: function (v) { player.setVolume(v); },
      });

      function onSeekCommit(v) {
        dragging.value = false;
        player.seek(Number(v) || 0);
      }

      function onToggle() {
        player.toggle();
      }

      function onSwitch(mode) {
        player.switchMode(mode);
      }

      function onClose() {
        dragging.value = false;
        player.close();
      }

      return {
        player: player,
        canCompare: canCompare,
        sliderMax: sliderMax,
        sliderVal: sliderVal,
        displayTime: displayTime,
        displayDuration: displayDuration,
        extLabel: extLabel,
        activePathTitle: activePathTitle,
        volVal: volVal,
        onSeekCommit: onSeekCommit,
        onToggle: onToggle,
        onSwitch: onSwitch,
        onClose: onClose,
      };
    },
    template: `
      <div v-if="player.visible" class="om-player-bar" role="region" aria-label="音频试听栏">
        <button
          type="button"
          class="om-player-play"
          :class="{ loading: player.loading }"
          :title="player.playing ? '暂停' : '播放'"
          :disabled="player.loading"
          @click="onToggle"
        >
          <om-icon :name="player.playing ? 'pause' : 'play'" :size="15"></om-icon>
        </button>

        <div class="om-player-meta">
          <div class="om-player-title-row">
            <span class="om-player-title" :title="activePathTitle">{{ player.title || '未命名音频' }}</span>
            <span class="om-file-ext om-player-ext">{{ extLabel }}</span>
            <el-tooltip v-if="player.error" :content="player.error" placement="top" popper-class="om-tip">
              <span class="om-player-err">播放失败</span>
            </el-tooltip>
          </div>
          <div class="om-player-progress-row">
            <span class="om-player-time">{{ displayTime }}</span>
            <el-slider
              v-model="sliderVal"
              class="om-player-slider"
              :min="0"
              :max="sliderMax"
              :step="0.1"
              :disabled="!(player.duration > 0)"
              :show-tooltip="false"
              @change="onSeekCommit"
            ></el-slider>
            <span class="om-player-time">{{ displayDuration }}</span>
          </div>
        </div>

        <div v-if="canCompare" class="om-player-compare" role="group" aria-label="音质对比">
          <button type="button" class="om-player-seg" :class="{ active: player.mode === 'source' }" @click="onSwitch('source')">原文件</button>
          <button type="button" class="om-player-seg" :class="{ active: player.mode === 'output' }" @click="onSwitch('output')">输出文件</button>
        </div>

        <div class="om-player-vol" title="试听音量">
          <om-icon name="volume" :size="15" class="om-player-vol-icon"></om-icon>
          <el-slider v-model="volVal" class="om-player-vol-slider" :min="0" :max="100" :step="1" :show-tooltip="false"></el-slider>
        </div>

        <button type="button" class="om-act om-player-close" title="关闭试听栏" @click="onClose">
          <om-icon name="x" :size="14"></om-icon>
        </button>
      </div>
    `,
  };
  const OmIcon = {
    name: 'OmIcon',
    props: {
      name: { type: String, required: true },
      size: { type: [Number, String], default: 16 },
    },
    computed: {
      svgHtml: function () { return OM.icons[this.name] || ''; },
      boxStyle: function () {
        const s = typeof this.size === 'number' ? this.size + 'px' : this.size;
        return { width: s, height: s };
      },
    },
    template: '<span class="om-icon" :style="boxStyle" v-html="svgHtml"></span>',
  };

  const OmOutputDir = {
    name: 'OmOutputDir',
    props: {
      modelValue: { type: String, default: '' },
      label: { type: String, default: '输出目录' },
      hint: { type: Boolean, default: true },
    },
    emits: ['update:modelValue'],
    setup: function (props, ctx) {
      const emit = ctx.emit;
      const picking = ref(false);
      const showFolderHint = computed(function () {
        return !!(props.hint && OM.state && OM.state.settings && OM.state.settings.createFolder);
      });
      const mode = computed({
        get: function () { return props.modelValue ? 'custom' : 'source'; },
        set: function (v) {
          if (v === 'source') {
            emit('update:modelValue', '');
          } else if (v === 'custom') {
            if (!props.modelValue) pickDir();
          }
        },
      });
      async function pickDir() {
        if (picking.value) return;
        const a = api();
        if (!a || typeof a.selectDirectory !== 'function') { toast.error('系统接口不可用，请重启应用'); return; }
        picking.value = true;
        try {
          const dir = await a.selectDirectory();
          if (dir) emit('update:modelValue', String(dir));
        } catch (e) {
          toast.error('选择目录失败');
        } finally {
          picking.value = false;
        }
      }
      return { mode: mode, pickDir: pickDir, picking: picking, showFolderHint: showFolderHint };
    },
    template: `
      <div class="om-field">
        <div class="om-field-label">{{ label }}</div>
        <el-radio-group v-model="mode" class="om-radio-col">
          <el-radio value="source">与源文件目录相同</el-radio>
          <el-radio value="custom">自定义目录</el-radio>
        </el-radio-group>
        <div v-if="mode === 'custom'" class="om-dir-row">
          <el-input :model-value="modelValue" readonly :title="modelValue" placeholder="请选择输出目录"></el-input>
          <el-button :loading="picking" @click="pickDir">选择目录</el-button>
        </div>
        <div v-if="showFolderHint" class="om-hint">
          <om-icon name="info" :size="13"></om-icon>
          <span>已开启「新建 OpenMusic 文件夹」，输出时会在目录下自动创建 OpenMusic 子文件夹</span>
        </div>
      </div>
    `,
  };

  const OmStatusCell = {
    name: 'OmStatusCell',
    props: {
      item: { type: Object, required: true },
      verb: { type: String, default: '转换中' },
    },
    setup: function (props) {
      const st = computed(function () {
        const it = props.item;
        if (it.probing) return { key: 'probing', text: '读取中…', cls: 'muted', tip: '' };
        if (it.probeError) return { key: 'probeerr', text: '无法读取', cls: 'failed', tip: it.probeError };
        const s = Number(it.status);
        if (s === S.Converting) return { key: 'converting', text: props.verb, cls: 'active', tip: '' };
        if (s === S.Pending) return { key: 'pending', text: '等待中', cls: 'muted', tip: '' };
        if (s === S.Done) return { key: 'done', text: '已完成', cls: 'done', tip: '' };
        if (s === S.Failed) return { key: 'failed', text: '失败', cls: 'failed', tip: it.error || '处理失败' };
        if (s === S.Cancelling) return { key: 'cancelling', text: '取消中', cls: 'warn', tip: '' };
        return { key: 'idle', text: '就绪', cls: 'muted', tip: '' };
      });
      return { st: st };
    },
    template: `
      <div class="om-status-cell">
        <el-tooltip v-if="st.tip" :content="st.tip" placement="top" popper-class="om-tip" :show-after="120">
          <span class="om-status" :class="st.cls"><i class="om-dot"></i>{{ st.text }}</span>
        </el-tooltip>
        <span v-else class="om-status" :class="st.cls"><i class="om-dot"></i>{{ st.text }}</span>
      </div>
    `,
  };

  // 输出文件列：完成后显示输出文件名（多个输出时显示数量），点击在文件夹中定位
  const OmOutputCell = {
    name: 'OmOutputCell',
    props: {
      item: { type: Object, required: true },
    },
    setup: function (props) {
      const isDone = computed(function () { return Number(props.item.status) === S.Done; });
      function outputListOf(it) {
        const outs = Array.isArray(it.outputs) ? it.outputs.filter(Boolean) : [];
        if (outs.length) return outs;
        return it.outputPath ? [it.outputPath] : [];
      }
      const text = computed(function () {
        const it = props.item;
        const list = outputListOf(it);
        if (list.length > 1) return list.length + ' 个文件';
        return list.length ? baseOf(list[0]) : '';
      });
      const title = computed(function () {
        return outputListOf(props.item).join('\n');
      });
      function open() {
        openOutput(props.item);
      }
      return { isDone: isDone, text: text, title: title, open: open };
    },
    template: `
      <div v-if="isDone" class="om-output-cell" :title="title" @click="open">
        <om-icon name="folderOpen" :size="12"></om-icon><span class="om-output-text">{{ text }}</span>
      </div>
      <span v-else class="om-muted">—</span>
    `,
  };

  const OmProgressCell = {
    name: 'OmProgressCell',
    props: {
      item: { type: Object, required: true },
    },
    setup: function (props) {
      const pct = computed(function () {
        const p = Number(props.item.progress);
        return isFinite(p) ? Math.max(0, Math.min(100, Math.round(p))) : 0;
      });
      const status = computed(function () {
        const s = Number(props.item.status);
        if (s === S.Done) return 'success';
        if (s === S.Failed) return 'exception';
        if (s === S.Cancelling) return 'warning';
        return '';
      });
      const indeterminate = computed(function () {
        return !!props.item.indeterminate && Number(props.item.status) === S.Converting;
      });
      return { pct: pct, status: status, indeterminate: indeterminate };
    },
    template: `
      <div class="om-progress-cell">
        <div v-if="indeterminate" class="om-indet"></div>
        <el-progress v-else :percentage="pct" :status="status || undefined" :stroke-width="7" :show-text="true"></el-progress>
      </div>
    `,
  };

  const OmRowActions = {
    name: 'OmRowActions',
    props: {
      item: { type: Object, required: true },
      running: { type: Boolean, default: false },
      sortable: { type: Boolean, default: false },
      cancellable: { type: Boolean, default: true },
      index: { type: Number, default: 0 },
      total: { type: Number, default: 0 },
      showRetry: { type: Boolean, default: true },
      showOpen: { type: Boolean, default: true },
      showPlay: { type: Boolean, default: true },
    },
    emits: ['remove', 'cancel', 'retry', 'open', 'move-up', 'move-down'],
    setup: function (props) {
      const isActive = computed(function () {
        const s = Number(props.item.status);
        return s === S.Pending || s === S.Converting || s === S.Cancelling;
      });
      const isFailed = computed(function () { return Number(props.item.status) === S.Failed; });
      const isDone = computed(function () { return Number(props.item.status) === S.Done; });
      const isProbeErr = computed(function () { return !!props.item.probeError; });
      const canPlay = computed(function () {
        if (!props.showPlay) return false;
        const it = props.item;
        if (!it || !it.path || it.probing || it.probeError) return false;
        const ext = String(it.ext || extOf(it.path) || '').toLowerCase();
        if (lyricExtSetGlobal.has(ext)) return false;
        return true;
      });
      const isPlayingThis = computed(function () {
        const it = props.item;
        if (!it || !player.visible || !player.playing) return false;
        return player.srcPath === it.path && player.mode === 'source';
      });
      const canRetry = computed(function () { return (isFailed.value || isProbeErr.value) && !isActive.value; });
      const hasOutput = computed(function () {
        return isDone.value && !!(props.item.outputPath || (props.item.outputs && props.item.outputs.length));
      });
      const canRemove = computed(function () { return !isActive.value || !props.cancellable; });
      function onPlay() {
        player.playItem(props.item);
      }
      return {
        isActive: isActive,
        isFailed: isFailed,
        isProbeErr: isProbeErr,
        canPlay: canPlay,
        isPlayingThis: isPlayingThis,
        canRetry: canRetry,
        hasOutput: hasOutput,
        canRemove: canRemove,
        onPlay: onPlay,
      };
    },
    template: `
      <div class="om-row-actions">
        <template v-if="sortable">
          <button type="button" class="om-act" :disabled="running || index === 0" title="上移" @click="$emit('move-up')"><om-icon name="up" :size="14"></om-icon></button>
          <button type="button" class="om-act" :disabled="running || index >= total - 1" title="下移" @click="$emit('move-down')"><om-icon name="down" :size="14"></om-icon></button>
        </template>
        <button v-if="canPlay" type="button" class="om-act" :class="{ active: isPlayingThis }" :title="isPlayingThis ? '暂停试听' : '试听'" @click="onPlay"><om-icon :name="isPlayingThis ? 'pause' : 'play'" :size="14"></om-icon></button>
        <button v-if="isActive && cancellable" type="button" class="om-act danger" title="取消" @click="$emit('cancel')"><om-icon name="x" :size="14"></om-icon></button>
        <button v-if="canRetry && showRetry" type="button" class="om-act" :disabled="running || item.probing" :title="isProbeErr ? '重新读取' : '重试'" @click="$emit('retry')"><om-icon name="refresh" :size="14"></om-icon></button>
        <button v-if="hasOutput && showOpen" type="button" class="om-act" title="打开所在文件夹" @click="$emit('open')"><om-icon name="folderOpen" :size="14"></om-icon></button>
        <button v-if="canRemove" type="button" class="om-act danger" :disabled="running || isActive" title="删除" @click="$emit('remove')"><om-icon name="trash" :size="14"></om-icon></button>
      </div>
    `,
  };

  OM.components.OmIcon = OmIcon;
  OM.components.OmPlayerBar = OmPlayerBar;
  OM.components.OmOutputDir = OmOutputDir;
  OM.components.OmStatusCell = OmStatusCell;
  OM.components.OmOutputCell = OmOutputCell;
  OM.components.OmProgressCell = OmProgressCell;
  OM.components.OmRowActions = OmRowActions;

  // ---------------------------------------------------------------------------
  // 组合式函数：页面选项与全局设置的联动
  // ---------------------------------------------------------------------------
  function syncOptionWithSettings(opts, keys) {
    // keys: { outputPath:true, deleteSourceFile:true, keepCover:true, volumePercent:true, channels:true }
    function apply(s, force) {
      s = s || {};
      if (keys.outputPath && (force || typeof s.outputPath === 'string')) opts.outputPath = s.outputPath || '';
      if (keys.deleteSourceFile && (force || typeof s.deleteSourceFile === 'boolean')) opts.deleteSourceFile = !!s.deleteSourceFile;
      if (keys.keepCover && typeof s.keepCover === 'boolean') opts.keepCover = !!s.keepCover;
      if (keys.volumePercent && (force || typeof s.volumePercent === 'number')) opts.volumePercent = typeof s.volumePercent === 'number' ? s.volumePercent : 100;
      if (keys.channels && (force || typeof s.channels === 'number')) opts.channels = typeof s.channels === 'number' ? s.channels : -1;
    }
    apply(OM.state && OM.state.settings, true);
    onMounted(async function () {
      const a = api();
      if (!a || typeof a.getSettings !== 'function') return;
      try {
        const s = await a.getSettings();
        if (s) {
          const norm = normalizeSettings(s);
          if (OM.state && OM.state.settings) Object.assign(OM.state.settings, norm);
          apply(norm, true);
        }
      } catch (_) {}
    });
    if (keys.outputPath) watch(function () { return OM.state.settings.outputPath; }, function (v) { opts.outputPath = v || ''; });
    if (keys.deleteSourceFile) watch(function () { return OM.state.settings.deleteSourceFile; }, function (v) { opts.deleteSourceFile = !!v; });
    if (keys.keepCover) watch(function () { return OM.state.settings.keepCover; }, function (v) { opts.keepCover = !!v; });
    if (keys.volumePercent) watch(function () { return OM.state.settings.volumePercent; }, function (v) { if (typeof v === 'number') opts.volumePercent = v; });
    if (keys.channels) watch(function () { return OM.state.settings.channels; }, function (v) { if (typeof v === 'number') opts.channels = v; });
  }

  // ---------------------------------------------------------------------------
  // 媒体格式转换页面工厂（格式转换 / 视频转音频 共用模板）
  // ---------------------------------------------------------------------------
  function createMediaConvertPage(cfg) {
    const isVideo = cfg.kind === 'video';
    return {
      name: cfg.name,
      template: `
        <div class="om-page" :class="{ 'om-dragging': dragOver }" @dragenter="onDragEnter" @dragover="onDragOver" @dragleave="onDragLeave" @drop="onDrop">
          <div class="om-page-head">
            <div class="om-page-heading">
              <h2 class="om-page-title">{{ title }}</h2>
              <p class="om-page-desc">{{ desc }}</p>
            </div>
            <div class="om-page-tools">
              <el-button type="primary" @click="pickFiles"><om-icon name="plus" :size="14"></om-icon><span>添加文件</span></el-button>
              <el-button @click="pickFolder"><om-icon name="folderPlus" :size="14"></om-icon><span>添加文件夹</span></el-button>
              <el-button v-if="cleanableCount" :disabled="running" @click="clearFinished">清理完成/异常</el-button>
              <el-button :disabled="!items.length || running" @click="clearAll"><om-icon name="trash" :size="14"></om-icon><span>清空列表</span></el-button>
            </div>
          </div>

          <div class="om-page-body">
            <div class="om-card om-files-card">
              <div class="om-files-head">
                <span class="om-files-title">文件列表</span>
                <span v-if="items.length" class="om-files-count">共 {{ items.length }} 个文件<span v-if="validCount">，可处理 {{ validCount }} 个</span></span>
              </div>

              <div v-if="!items.length" class="om-empty">
                <div class="om-empty-icon"><om-icon :name="emptyIcon" :size="40"></om-icon></div>
                <div class="om-empty-title">{{ emptyTitle }}</div>
                <div class="om-empty-sub">{{ emptySub }}</div>
                <div class="om-empty-actions">
                  <el-button type="primary" @click="pickFiles"><om-icon name="plus" :size="14"></om-icon><span>添加文件</span></el-button>
                  <el-button @click="pickFolder"><om-icon name="folderPlus" :size="14"></om-icon><span>添加文件夹</span></el-button>
                </div>
              </div>

              <div v-else class="om-table-wrap" ref="wrapEl">
                <el-table :data="items" :height="tableH" size="small" row-key="id" highlight-current-row :row-class-name="rowClass" empty-text="暂无文件" @current-change="onRowSelect">
                  <el-table-column label="文件名" min-width="150" show-overflow-tooltip>
                    <template #default="scope">
                      <div class="om-file-cell">
                        <span class="om-file-ext">{{ (scope.row.ext || '?').toUpperCase() }}</span>
                        <span class="om-file-name">{{ scope.row.name }}</span>
                      </div>
                    </template>
                  </el-table-column>
                  <el-table-column label="大小" width="76" align="right">
                    <template #default="scope"><span class="om-muted">{{ util.formatSize(scope.row.size) }}</span></template>
                  </el-table-column>
                  <el-table-column label="时长" width="72" align="right">
                    <template #default="scope"><span class="om-muted">{{ util.formatDuration(scope.row.duration) }}</span></template>
                  </el-table-column>
                  <el-table-column label="状态" width="88">
                    <template #default="scope"><om-status-cell :item="scope.row" :verb="verb"></om-status-cell></template>
                  </el-table-column>
                  <el-table-column label="输出文件" min-width="140" show-overflow-tooltip>
                    <template #default="scope"><om-output-cell :item="scope.row"></om-output-cell></template>
                  </el-table-column>
                  <el-table-column label="进度" width="102">
                    <template #default="scope"><om-progress-cell :item="scope.row"></om-progress-cell></template>
                  </el-table-column>
                  <el-table-column label="操作" width="114">
                    <template #default="scope">
                      <om-row-actions :item="scope.row" :running="running" @remove="removeItem(scope.row)" @cancel="cancelItem(scope.row)" @retry="retryItem(scope.row)" @open="openItem(scope.row)"></om-row-actions>
                    </template>
                  </el-table-column>
                </el-table>
              </div>

              <div v-if="dragOver && items.length" class="om-drop-overlay">松开鼠标即可添加文件</div>
            </div>

            <div class="om-card om-options-card">
              <div class="om-options-title">转换设置</div>
              <div class="om-options-scroll">
                <div class="om-opt-row">
                  <span class="om-opt-label">输出格式</span>
                  <div class="om-opt-ctrl">
                    <el-select v-model="opts.format" placeholder="请选择格式">
                      <el-option v-for="f in formats" :key="f.value" :label="f.label" :value="f.value"></el-option>
                    </el-select>
                  </div>
                </div>
                <div class="om-opt-row" v-if="showQuality">
                  <span class="om-opt-label">音质</span>
                  <div class="om-opt-ctrl">
                    <el-select v-model="opts.quality" placeholder="请选择音质">
                      <el-option v-for="q in qualityOptions" :key="q.value" :label="q.label" :value="q.value"></el-option>
                    </el-select>
                  </div>
                </div>
                <div class="om-opt-row">
                  <span class="om-opt-label">采样率</span>
                  <div class="om-opt-ctrl">
                    <el-select v-model="opts.sampleRate" placeholder="请选择采样率">
                      <el-option v-for="r in sampleRates" :key="r.value" :label="r.label" :value="r.value"></el-option>
                    </el-select>
                  </div>
                </div>
                <div class="om-opt-row">
                  <span class="om-opt-label">声道</span>
                  <div class="om-opt-ctrl">
                    <el-select v-model="opts.channels" placeholder="请选择声道">
                      <el-option v-for="c in channelsList" :key="c.value" :label="c.label" :value="c.value"></el-option>
                    </el-select>
                  </div>
                </div>

                <om-output-dir v-model="opts.outputPath" label="输出目录"></om-output-dir>

                <div class="om-switch-row" v-if="showCover">
                  <span class="om-switch-label">保留封面</span>
                  <el-switch v-model="opts.keepCover"></el-switch>
                </div>

                <div class="om-opt-row">
                  <span class="om-opt-label">音量</span>
                  <div class="om-opt-ctrl">
                    <el-slider v-model="opts.volumePercent" :min="0" :max="200" :step="1" :show-tooltip="false"></el-slider>
                    <span class="om-volume-val">{{ opts.volumePercent }}%</span>
                  </div>
                </div>

                <div class="om-switch-row">
                  <span class="om-switch-label">完成后删除源文件</span>
                  <el-switch v-model="opts.deleteSourceFile"></el-switch>
                </div>

                <div class="om-tip-line">
                  <om-icon name="info" :size="13"></om-icon>
                  <span>100% 为原始音量，可调范围 0% ~ 200%；无损格式将忽略音质设置。</span>
                </div>
              </div>
            </div>
          </div>

          <div class="om-card om-action-bar">
            <div class="om-action-info">
              <template v-if="items.length">
                <div class="om-stats">
                  <span class="om-stat">共 <b>{{ items.length }}</b> 个文件</span>
                  <span class="om-stat done">已完成 <b>{{ doneCount }}</b></span>
                  <span class="om-stat failed" v-if="failedCount">失败 <b>{{ failedCount }}</b></span>
                  <span class="om-stat active" v-if="activeCount">处理中 <b>{{ activeCount }}</b></span>
                </div>
                <div class="om-overall">
                  <el-progress :percentage="overall" :status="overallStatus || undefined" :stroke-width="6" :show-text="false"></el-progress>
                </div>
              </template>
              <span v-else class="om-action-tip">添加文件后点击右侧按钮即可开始{{ startLabel.replace('开始', '') }}</span>
            </div>
            <div class="om-action-btns">
              <el-button v-if="doneCount" @click="openOutputDir">打开输出目录</el-button>
              <el-button :disabled="!running" @click="cancelAll">取消全部</el-button>
              <el-button type="primary" class="om-btn-main" :loading="running" :disabled="!canStart" @click="startAll">{{ running ? verb + '…' : (allDone ? '重新' + noun : startLabel) }}</el-button>
            </div>
          </div>
        </div>
      `,
      setup: function () {
        const itemsApi = useFileItems({ kind: cfg.kind, probe: true });
        const runner = useTaskRunner(itemsApi.items);
        const wrapEl = ref(null);
        const tableH = useAutoHeight(wrapEl, 300);
        const noun = cfg.noun || String(cfg.startLabel || '').replace(/^开始/, '') || '转换';

        const opts = reactive({
          format: 'mp3',
          quality: 320,
          sampleRate: -1,
          channels: -1,
          outputPath: '',
          keepCover: true,
          volumePercent: 100,
          deleteSourceFile: false,
        });

        syncOptionWithSettings(opts, {
          outputPath: true,
          deleteSourceFile: true,
          keepCover: !isVideo,
          volumePercent: true,
          channels: true,
        });

        const qualityOptions = computed(function () {
          return bitratesFor(opts.format).map(function (k) { return { label: k + ' kbps', value: k }; });
        });
        const showQuality = computed(function () { return qualityOptions.value.length > 0; });
        const showCover = computed(function () {
          return !isVideo && C.COVER_FORMATS.indexOf(opts.format) >= 0;
        });

        watch(function () { return opts.format; }, function (fmt) {
          const list = bitratesFor(fmt);
          if (list.length && list.indexOf(opts.quality) < 0) opts.quality = defaultBitrate(fmt);
        });

        function prepare(list) {
          const format = opts.format;
          if (!format) return { error: '请选择输出格式' };
          const listB = bitratesFor(format);
          const needQ = listB.length > 0;
          if (needQ && listB.indexOf(opts.quality) < 0) return { error: '请选择有效的音质' };
          const volumePercent = clampInt(opts.volumePercent, 0, 200, 100);
          const options = {
            format: format,
            sampleRate: Number(opts.sampleRate),
            channels: Number(opts.channels),
            volumePercent: volumePercent,
            outputPath: opts.outputPath || '',
            createFolder: !!(OM.state.settings && OM.state.settings.createFolder),
            deleteSourceFile: !!opts.deleteSourceFile,
          };
          if (needQ) options.quality = toBps(opts.quality);
          if (!isVideo) options.keepCover = showCover.value ? !!opts.keepCover : false;
          return {
            payload: {
              type: cfg.taskType,
              items: list.map(function (it) { return { id: it.id, path: it.path }; }),
              options: options,
            },
          };
        }

        async function startAll() {
          if (runner.running.value) return;
          const r = await itemsApi.collectRunnableOrRedo(noun);
          if (!r.list.length) return;
          if (runner.running.value) return;
          await runner.run(r.list, prepare);
        }
        async function retryItem(it) {
          if (!it || runner.running.value) return;
          if (it.probeError) { itemsApi.reprobeItem(it); return; }
          await runner.run([it], prepare);
        }
        function cancelItem(it) { runner.cancelItem(it); }
        function cancelAll() { runner.cancelAll(); }
        function openItem(it) { openOutput(it); }
        function rowClass(p) {
          const row = p && p.row;
          return row && row.probeError ? 'om-row-error' : '';
        }

        const canStart = computed(function () { return !runner.running.value && itemsApi.validCount.value > 0; });

        onMounted(function () {
          if (typeof OM.registerPageApi !== 'function') return;
          OM.registerPageApi(cfg.name, {
            pickFiles: itemsApi.pickFiles,
            startAll: startAll,
            cancelAll: cancelAll,
            isRunning: function () { return runner.running.value; },
            removeSelected: itemsApi.removeSelected,
          });
        });

        return {
          title: cfg.title,
          desc: cfg.desc,
          startLabel: cfg.startLabel,
          verb: cfg.verb,
          noun: noun,
          emptyTitle: cfg.emptyTitle,
          emptySub: cfg.emptySub,
          emptyIcon: isVideo ? 'film' : 'music',
          util: OM.util,
          formats: C.OUTPUT_FORMATS,
          sampleRates: C.SAMPLE_RATES,
          channelsList: C.CHANNELS,
          opts: opts,
          qualityOptions: qualityOptions,
          showQuality: showQuality,
          showCover: showCover,
          items: itemsApi.items,
          dragOver: itemsApi.dragOver,
          validCount: itemsApi.validCount,
          doneCount: itemsApi.doneCount,
          allDone: itemsApi.allDone,
          failedCount: itemsApi.failedCount,
          activeCount: itemsApi.activeCount,
          overall: itemsApi.overall,
          overallStatus: itemsApi.overallStatus,
          running: runner.running,
          canStart: canStart,
          wrapEl: wrapEl,
          tableH: tableH,
          onDragEnter: itemsApi.onDragEnter,
          onDragOver: itemsApi.onDragOver,
          onDragLeave: itemsApi.onDragLeave,
          onDrop: itemsApi.onDrop,
          onRowSelect: itemsApi.onRowSelect,
          pickFiles: itemsApi.pickFiles,
          pickFolder: itemsApi.pickFolder,
          removeItem: itemsApi.removeItem,
          clearAll: itemsApi.clearAll,
          cleanableCount: itemsApi.cleanableCount,
          clearFinished: itemsApi.clearFinished,
          startAll: startAll,
          retryItem: retryItem,
          cancelItem: cancelItem,
          cancelAll: cancelAll,
          openItem: openItem,
          openOutputDir: itemsApi.openOutputDir,
          rowClass: rowClass,
        };
      },
    };
  }

  OM.useAutoHeight = useAutoHeight;
  OM.useFileItems = useFileItems;
  OM.useTaskRunner = useTaskRunner;
  OM.syncOptionWithSettings = syncOptionWithSettings;
  OM.createMediaConvertPage = createMediaConvertPage;
})();
