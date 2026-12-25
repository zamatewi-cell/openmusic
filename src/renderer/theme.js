/* 主题切换：浅色 / 深色 / 跟随系统（挂到 window.OM.theme）
   深色模式通过 <html class="dark"> 启用：
   - vendor/element-plus-dark.css 提供 Element Plus 的深色 --el-* 变量
   - styles.css 末尾的 html.dark { ... } 覆盖 --om-* 与主题相关的 --el-* 变量
   app.js 负责读取设置并调用 OM.theme.apply(theme)，且在设置变化时重新调用。 */
(function () {
  'use strict';
  const OM = (window.OM = window.OM || {});

  const DARK_QUERY = '(prefers-color-scheme: dark)';
  let setting = 'light'; // 用户设置：'light' | 'dark' | 'system'
  let active = 'light';  // 实际生效：'light' | 'dark'
  let listening = false; // matchMedia change 监听只注册一次

  function systemPrefersDark() {
    try {
      return !!(window.matchMedia && window.matchMedia(DARK_QUERY).matches);
    } catch (e) {
      return false;
    }
  }

  // 'dark' → 深色；'light' → 浅色；'system' 或其它未知值 → 跟随系统
  function resolveDark(theme) {
    if (theme === 'dark') return true;
    if (theme === 'light') return false;
    return systemPrefersDark();
  }

  function apply(theme) {
    const t = typeof theme === 'string' ? theme : '';
    setting = (t === 'dark' || t === 'light') ? t : 'system';
    const dark = resolveDark(t);
    const root = document.documentElement;
    if (dark) {
      root.classList.add('dark');
      root.style.colorScheme = 'dark';
    } else {
      root.classList.remove('dark');
      root.style.colorScheme = 'light';
    }
    active = dark ? 'dark' : 'light';
    return active;
  }

  function isDark() {
    return active === 'dark';
  }

  function current() {
    return active;
  }

  // 系统主题变化时仅在"跟随系统"模式下重新应用；兼容 addListener 旧 API
  function onSystemChange() {
    if (setting === 'system') apply('system');
  }

  function bindSystemListener() {
    if (listening || typeof window.matchMedia !== 'function') return;
    let mq;
    try {
      mq = window.matchMedia(DARK_QUERY);
    } catch (e) {
      return;
    }
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onSystemChange);
    } else if (typeof mq.addListener === 'function') {
      mq.addListener(onSystemChange);
    } else {
      return;
    }
    listening = true;
  }

  bindSystemListener();

  OM.theme = {
    apply: apply,
    isDark: isDark,
    current: current,
  };
})();
