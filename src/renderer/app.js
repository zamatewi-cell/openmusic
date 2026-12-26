/* OpenMusic 渲染层根应用：标题栏 / 侧边导航 / 页面切换 / 全局设置 */
(function () {
  'use strict';

  const Vue = window.Vue;
  const EP = window.ElementPlus;
  const { createApp, reactive, computed, watch, onMounted, onBeforeUnmount } = Vue;
  const OM = (window.OM = window.OM || {});
  const C = window.OM_CONST;
  const util = OM.util;

  const NAV = [
    { key: 'audioConvert', title: '格式转换', icon: 'convert' },
    { key: 'videoToAudio', title: '视频转音频', icon: 'video' },
    { key: 'audioMerge', title: '音频合并', icon: 'merge' },
    { key: 'audioCompress', title: '音频压缩', icon: 'compress' },
    { key: 'audioSplit', title: '音频分割', icon: 'split' },
    { key: 'id3Edit', title: 'ID3信息编辑', icon: 'id3' },
    { key: 'lyricConvert', title: '歌词转换', icon: 'lyric' },
  ];

  function recordError(text) {
    try {
      const s = window.__OM_SMOKE_STATE__ || (window.__OM_SMOKE_STATE__ = { ready: false });
      if (!Array.isArray(s.errors)) s.errors = [];
      if (text && s.errors.length < 30) s.errors.push(String(text));
    } catch (_) {}
  }

  window.addEventListener('error', function (e) {
    const m = e && e.message ? e.message : 'unknown error';
    console.error('[openmusic] window error:', m);
    recordError('window: ' + m);
  });
  window.addEventListener('unhandledrejection', function (e) {
    const r = e && e.reason;
    const m = r && r.message ? r.reason.message : String(r);
    console.error('[openmusic] unhandled rejection:', m);
    recordError('rejection: ' + m);
  });
  document.addEventListener('securitypolicyviolation', function (e) {
    const m = 'csp: ' + (e && e.violatedDirective) + ' blocked ' + (e && e.blockedURI) + ' at ' + (e && e.sourceFile) + ':' + (e && e.lineNumber);
    console.error('[openmusic]', m);
    recordError(m);
  });

  function pageFromHash() {
    try {
      const h = String(window.location.hash || '').replace(/^#\/?/, '').split(/[?/]/)[0];
      if (h && NAV.some(function (p) { return p.key === h; })) return h;
    } catch (_) {}
    return 'audioConvert';
  }

  // 全局响应式状态（页面通过 window.OM.state.settings 读取全局设置）
  const store = reactive({
    page: pageFromHash(),
    settings: util.normalizeSettings(C.DEFAULT_SETTINGS),
    settingsVisible: false,
    appInfo: { version: '1.0.0', ffmpegReady: true },
  });
  OM.state = store;
  OM.settings = store.settings;
  OM.nav = NAV;
  OM.openSettings = function () { store.settingsVisible = true; };
  // 各功能页注册自己的操作入口，供全局快捷键调用
  OM.pageApi = OM.pageApi || {};
  OM.registerPageApi = function (key, api) {
    if (key && api && typeof api === 'object') OM.pageApi[key] = api;
  };
  function applyTheme(theme) {
    if (OM.theme && typeof OM.theme.apply === 'function') {
      try { OM.theme.apply(theme || 'light'); } catch (e) { console.warn('[om] applyTheme failed', e); }
    }
  }
  OM.applyTheme = applyTheme;
  OM.navigate = function (key) {
    if (!NAV.some(function (p) { return p.key === key; })) return;
    store.page = key;
    try {
      if (window.location.hash !== '#/' + key) window.location.hash = '#/' + key;
    } catch (_) {}
    if (window.__OM_SMOKE_STATE__) window.__OM_SMOKE_STATE__.page = key;
  };

  const ROOT_TEMPLATE = `
    <div class="om-app">
      <header class="om-titlebar" @dblclick="onTitleDblClick">
        <div class="om-brand">
          <span class="om-brand-logo" v-html="logoSvg"></span>
          <span class="om-brand-name">OpenMusic</span>
        </div>
        <div class="om-titlebar-title">{{ currentTitle }}</div>
        <div class="om-win-actions">
          <button type="button" class="om-winbtn" title="最小化" @click="winControl('min')" v-html="winIcons.min"></button>
          <button type="button" class="om-winbtn" title="最大化 / 还原" @click="winControl('max')" v-html="winIcons.max"></button>
          <button type="button" class="om-winbtn close" title="关闭" @click="winControl('close')" v-html="winIcons.close"></button>
        </div>
      </header>
      <div class="om-shell">
        <aside class="om-sidebar">
          <div class="om-sidebar-caption">功能导航</div>
          <nav class="om-nav">
            <button v-for="p in navItems" :key="p.key" type="button" class="om-nav-item" :class="{ active: page === p.key }" @click="switchPage(p.key)" :title="p.title">
              <span class="om-nav-icon" v-html="icons[p.icon]"></span>
              <span class="om-nav-text">{{ p.title }}</span>
            </button>
          </nav>
          <div class="om-sidebar-foot">
            <button type="button" class="om-nav-item" @click="openSettings" title="设置">
              <span class="om-nav-icon" v-html="icons.settings"></span>
              <span class="om-nav-text">设置</span>
            </button>
            <div v-if="ffmpegMissing" class="om-ffmpeg-warn" title="未检测到 ffmpeg，音视频处理功能可能无法使用">FFmpeg 未就绪</div>
            <div class="om-sidebar-ver">OpenMusic v{{ version }}</div>
          </div>
        </aside>
        <main class="om-main">
          <keep-alive>
            <component :is="pageComponent"></component>
          </keep-alive>
          <om-player-bar></om-player-bar>
        </main>
      </div>
      <om-settings-dialog v-model="settingsVisible"></om-settings-dialog>
    </div>
  `;

  const App = {
    name: 'OmApp',
    template: ROOT_TEMPLATE,
    setup: function () {
      const navItems = NAV;
      const icons = OM.icons;
      const winIcons = OM.winIcons;
      const logoSvg = OM.logoSvg;

      const page = computed(function () { return store.page; });
      const pageComponent = computed(function () {
        if (OM.pages && OM.pages[store.page]) return store.page;
        return 'audioConvert';
      });
      const currentTitle = computed(function () {
        const p = NAV.find(function (x) { return x.key === store.page; });
        return p ? p.title : 'OpenMusic';
      });
      const version = computed(function () {
        return (store.appInfo && store.appInfo.version) ? String(store.appInfo.version) : '1.0.0';
      });
      const ffmpegMissing = computed(function () {
        return !!(store.appInfo && store.appInfo.ffmpegReady === false);
      });
      const settingsVisible = computed({
        get: function () { return store.settingsVisible; },
        set: function (v) { store.settingsVisible = !!v; },
      });

      function switchPage(key) {
        OM.navigate(key);
      }
      function openSettings() {
        store.settingsVisible = true;
      }
      function winControl(action) {
        const a = window.openmusic;
        if (a && typeof a.windowControl === 'function') {
          try { a.windowControl(action); } catch (e) { console.warn('[om] windowControl failed', e); }
        }
      }
      function onTitleDblClick(e) {
        const t = e && e.target;
        if (t && typeof t.closest === 'function' && t.closest('.om-win-actions')) return;
        winControl('max');
      }
      function onHashChange() {
        const key = pageFromHash();
        if (key !== store.page) store.page = key;
      }

      function isTypingTarget(t) {
        return !!(t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable));
      }
      function hasModalOpen() {
        // Element Plus 关闭对话框后仍保留 display:none 的 .el-overlay，需按可见性判断
        const overlays = document.querySelectorAll('.el-overlay, .el-message-box, .el-dialog');
        for (let i = 0; i < overlays.length; i++) {
          const el = overlays[i];
          if (el.style.display === 'none') continue;
          if (window.getComputedStyle && window.getComputedStyle(el).display === 'none') continue;
          if (el.getClientRects && el.getClientRects().length === 0) continue;
          return true;
        }
        return false;
      }
      function onKeydown(e) {
        if (!e || hasModalOpen()) return;
        const api = OM.pageApi && OM.pageApi[store.page];
        if (!api) return;
        const key = e.key;
        const ctrl = !!(e.ctrlKey || e.metaKey);
        if (ctrl && (key === 'o' || key === 'O')) {
          e.preventDefault();
          if (typeof api.pickFiles === 'function') api.pickFiles();
        } else if (ctrl && key === 'Enter') {
          e.preventDefault();
          if (typeof api.startAll === 'function') api.startAll();
        } else if (key === 'Escape') {
          if (typeof api.isRunning === 'function' && api.isRunning() && typeof api.cancelAll === 'function') api.cancelAll();
        } else if (key === 'Delete' && !isTypingTarget(e.target)) {
          if (typeof api.removeSelected === 'function') api.removeSelected();
        }
      }
      const stopThemeWatch = watch(function () { return store.settings.theme; }, function (v) { applyTheme(v); });

      function publishSmokeState() {
        const prev = window.__OM_SMOKE_STATE__ || {};
        const registered = NAV.map(function (p) { return p.key; }).filter(function (k) { return !!(OM.pages && OM.pages[k]); });
        const missing = NAV.map(function (p) { return p.key; }).filter(function (k) { return !(OM.pages && OM.pages[k]); });
        window.__OM_SMOKE_STATE__ = {
          ready: true,
          page: store.page,
          pages: Object.keys(OM.pages || {}),
          registered: registered,
          missing: missing,
          hasApi: !!window.openmusic,
          version: version.value,
          ffmpegReady: !!(store.appInfo && store.appInfo.ffmpegReady),
          settings: {
            outputPath: store.settings.outputPath,
            createFolder: store.settings.createFolder,
            deleteSourceFile: store.settings.deleteSourceFile,
            keepCover: store.settings.keepCover,
            channels: store.settings.channels,
            volumePercent: store.settings.volumePercent,
            theme: store.settings.theme,
          },
          errors: Array.isArray(prev.errors) ? prev.errors : [],
        };
      }

      onMounted(async function () {
        window.addEventListener('hashchange', onHashChange);
        window.addEventListener('keydown', onKeydown);
        document.title = 'OpenMusic';
        applyTheme(store.settings.theme);
        const a = window.openmusic;
        if (a && typeof a.getSettings === 'function') {
          try {
            const s = await a.getSettings();
            if (s && typeof s === 'object') Object.assign(store.settings, util.normalizeSettings(s));
          } catch (e) { console.warn('[om] getSettings failed', e); }
        }
        applyTheme(store.settings.theme);
        if (a && typeof a.getAppInfo === 'function') {
          try {
            const info = await a.getAppInfo();
            if (info && typeof info === 'object') store.appInfo = Object.assign({}, store.appInfo, info);
          } catch (e) { console.warn('[om] getAppInfo failed', e); }
        }
        publishSmokeState();
      });

      onBeforeUnmount(function () {
        window.removeEventListener('hashchange', onHashChange);
        window.removeEventListener('keydown', onKeydown);
        stopThemeWatch();
        if (OM.player && typeof OM.player.close === 'function') OM.player.close();
      });

      return {
        navItems: navItems,
        icons: icons,
        winIcons: winIcons,
        logoSvg: logoSvg,
        page: page,
        pageComponent: pageComponent,
        currentTitle: currentTitle,
        version: version,
        ffmpegMissing: ffmpegMissing,
        settingsVisible: settingsVisible,
        switchPage: switchPage,
        openSettings: openSettings,
        winControl: winControl,
        onTitleDblClick: onTitleDblClick,
      };
    },
  };

  const app = createApp(App);

  // 注册共享组件
  Object.keys(OM.components || {}).forEach(function (name) {
    try { app.component(name, OM.components[name]); } catch (e) { console.error('[om] register component failed', name, e); }
  });
  // 注册页面组件
  NAV.forEach(function (p) {
    const comp = OM.pages && OM.pages[p.key];
    if (comp) {
      try { app.component(p.key, comp); } catch (e) { console.error('[om] register page failed', p.key, e); }
    } else {
      console.error('[om] page component missing:', p.key);
      recordError('missing page: ' + p.key);
    }
  });

  app.config.errorHandler = function (err, inst, info) {
    const m = err && err.message ? err.message : String(err);
    console.error('[om] vue error (' + info + '):', err);
    recordError('vue:' + info + ' ' + m);
  };
  app.config.warnHandler = function (msg, inst, trace) {
    if (msg) console.warn('[om] vue warn:', msg);
  };

  // Element Plus（中文语言包优先）
  if (EP && typeof EP.install === 'function') {
    const epOptions = {};
    if (window.ElementPlusLocaleZhCn) epOptions.locale = window.ElementPlusLocaleZhCn;
    try {
      app.use(EP, epOptions);
    } catch (e) {
      console.error('[om] Element Plus init failed', e);
      recordError('element-plus init: ' + (e && e.message ? e.message : String(e)));
    }
  } else {
    console.error('[om] Element Plus not loaded');
    recordError('element-plus missing');
  }

  window.__OM_APP__ = app;
  try {
    app.mount('#app');
  } catch (e) {
    console.error('[om] mount failed', e);
    recordError('mount: ' + (e && e.message ? e.message : String(e)));
    if (typeof document !== 'undefined') {
      const root = document.getElementById('app');
      if (root) {
        root.innerHTML = '<div style="padding:40px;font-family:Microsoft YaHei,sans-serif;color:#B42318;">OpenMusic 界面初始化失败：' + String(e && e.message ? e.message : e) + '</div>';
      }
    }
  }
})();
