'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, screen, nativeTheme } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const CONST = require('../shared/constants.js');

function safeRequire(rel, fallback) {
  try {
    return require(rel);
  } catch (e) {
    console.error('[openmusic] failed to load module', rel, e && e.message);
    return fallback || {};
  }
}

const ffmpeg = safeRequire('./ffmpeg.js', {
  FFMPEG: path.resolve(__dirname, '..', '..', 'bin', 'ffmpeg.exe'),
  probeFile: async (p) => ({
    ok: false,
    path: p,
    name: path.basename(String(p || '')),
    ext: path.extname(String(p || '')).slice(1).toLowerCase(),
    size: 0,
    duration: 0,
    bitrate: 0,
    sampleRate: 0,
    channels: 0,
    codec: '',
    formatName: '',
    hasVideo: false,
    hasCover: false,
    tags: {},
    error: '音视频模块加载失败',
  }),
});
const tasks = safeRequire('./tasks.js', {
  startTask: async () => ({ ok: false, error: '任务模块加载失败' }),
  cancelTask: async () => {},
  destroy: () => {},
  isBusy: () => false,
});
const settingsMod = safeRequire('./settings.js', {
  createSettingsStore: (baseDir) => {
    let cur = Object.assign({}, CONST.DEFAULT_SETTINGS);
    return {
      path: path.join(baseDir || '.', 'settings.json'),
      get: () => cur,
      set: (p) => {
        cur = Object.assign({}, cur, p || {});
        return cur;
      },
      reset: () => Object.assign({}, CONST.DEFAULT_SETTINGS),
    };
  },
});
const lyric = safeRequire('./lyric.js', {});
const id3 = safeRequire('./id3.js', {
  id3Read: async () => ({ ok: false, error: 'ID3 模块加载失败' }),
  id3Write: async () => ({ ok: false, error: 'ID3 模块加载失败' }),
});
const decryptMod = safeRequire('./decrypt.js', null);

// 本地试听临时解密目录列表（保留最近 5 个，退出时全量清理）
const previewTempDirs = [];
const MAX_PREVIEW_TEMP_DIRS = 5;

function cleanupAllPreviewTempDirs() {
  while (previewTempDirs.length) {
    const dir = previewTempDirs.pop();
    try {
      if (decryptMod && typeof decryptMod.removeTempDir === 'function') decryptMod.removeTempDir(dir);
    } catch (_e) {
      /* ignore */
    }
  }
}

const APP_NAME = 'OpenMusic';
const DEFAULT_WINDOW_BOUNDS = { width: 1180, height: 760 };
const MIN_WINDOW_SIZE = { width: 960, height: 620 };

let mainWindow = null;
let settingsStore = null;
let forceQuit = false;
let windowState = null;
let windowStateTimer = null;

function getSettingsStore() {
  if (!settingsStore) {
    settingsStore = settingsMod.createSettingsStore(app.getPath('userData'));
  }
  return settingsStore;
}

function extSetForKind(kind) {
  const lower = (arr) => arr.map((x) => String(x).toLowerCase());
  if (kind === 'video') return new Set(lower(CONST.VIDEO_EXTS));
  if (kind === 'lyric') return new Set(lower(CONST.LYRIC_EXTS));
  if (kind === 'audio') return new Set(lower(CONST.AUDIO_EXTS));
  // media
  return new Set([...lower(CONST.AUDIO_EXTS), ...lower(CONST.VIDEO_EXTS)]);
}

function walkFolder(dir, exts, out, depth) {
  if (depth > 12) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    try {
      if (ent.isDirectory()) {
        walkFolder(full, exts, out, depth + 1);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).slice(1).toLowerCase();
        if (exts.has(ext)) out.push(full);
      }
    } catch (e) {
      /* ignore unreadable entry */
    }
  }
}

function dialogFiltersForKind(kind) {
  const all = [...CONST.AUDIO_EXTS, ...CONST.VIDEO_EXTS, ...CONST.LYRIC_EXTS, 'lrc'];
  const uniq = Array.from(new Set(all.map((x) => String(x).toLowerCase()).filter(Boolean)));
  const audio = Array.from(new Set(CONST.AUDIO_EXTS.map((x) => String(x).toLowerCase())));
  const video = Array.from(new Set(CONST.VIDEO_EXTS.map((x) => String(x).toLowerCase())));
  const lyricExts = Array.from(new Set(CONST.LYRIC_EXTS.map((x) => String(x).toLowerCase())));
  if (kind === 'video') {
    return [{ name: '视频文件', extensions: video }, { name: '所有文件', extensions: ['*'] }];
  }
  if (kind === 'audio') {
    return [{ name: '音频文件', extensions: audio }, { name: '所有文件', extensions: ['*'] }];
  }
  if (kind === 'lyric') {
    return [{ name: '歌词文件', extensions: lyricExts }, { name: '所有文件', extensions: ['*'] }];
  }
  if (kind === 'image') {
    return [{ name: '图片文件', extensions: ['jpg', 'jpeg', 'png', 'webp', 'bmp'] }, { name: '所有文件', extensions: ['*'] }];
  }
  return [
    { name: '音视频文件', extensions: uniq },
    { name: '所有文件', extensions: ['*'] },
  ];
}

function isTaskBusy() {
  try {
    return typeof tasks.isBusy === 'function' && !!tasks.isBusy();
  } catch (e) {
    console.error('[openmusic] isBusy error', e);
    return false;
  }
}

// 中止所有任务（应用退出时调用）；返回的 Promise 在 ffmpeg 子进程退出、未完成的输出被清理后 resolve
function stopTasks() {
  try {
    const r = tasks && typeof tasks.destroy === 'function' ? tasks.destroy() : null;
    return r && typeof r.then === 'function' ? r : Promise.resolve();
  } catch (e) {
    console.error('[openmusic] destroy tasks error', e);
    return Promise.resolve();
  }
}

// 等待被中止的任务收尾（删除未完成的输出文件），最多等待 maxMs 毫秒，避免退出被卡住
async function stopTasksAndWait(maxMs) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, maxMs || 2000);
  });
  try {
    await Promise.race([stopTasks(), timeout]);
  } catch (e) {
    /* ignore */
  }
  if (timer) clearTimeout(timer);
}

// ---------- 窗口状态记忆（window-state.json） ----------
function windowStateFile() {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function isWindowStateValid(st) {
  if (!st || typeof st !== 'object' || Array.isArray(st)) return false;
  const { x, y, width, height } = st;
  if (![x, y, width, height].every((n) => typeof n === 'number' && Number.isFinite(n))) return false;
  if (width < MIN_WINDOW_SIZE.width || height < MIN_WINDOW_SIZE.height) return false;
  return true;
}

function windowStateVisible(st) {
  try {
    const area = screen.getDisplayMatching({ x: st.x, y: st.y, width: st.width, height: st.height }).workArea;
    if (!area) return false;
    return (
      st.x < area.x + area.width &&
      st.x + st.width > area.x &&
      st.y < area.y + area.height &&
      st.y + st.height > area.y
    );
  } catch (e) {
    return false;
  }
}

function readWindowState() {
  const file = windowStateFile();
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return null;
  }
  let obj;
  try {
    obj = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (e) {
    try {
      fs.unlinkSync(file);
    } catch (_e) {
      /* ignore */
    }
    return null;
  }
  if (!isWindowStateValid(obj)) return null;
  const st = {
    x: Math.round(obj.x),
    y: Math.round(obj.y),
    width: Math.round(obj.width),
    height: Math.round(obj.height),
    maximized: obj.maximized === true,
  };
  return windowStateVisible(st) ? st : null;
}

function writeWindowState() {
  if (!windowState) return;
  const file = windowStateFile();
  const text = JSON.stringify(windowState, null, 2);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch (e) {
    /* ignore */
  }
  try {
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, text, 'utf8');
    try {
      fs.renameSync(tmp, file);
    } catch (e) {
      try {
        fs.unlinkSync(tmp);
      } catch (_e) {
        /* ignore */
      }
      fs.writeFileSync(file, text, 'utf8');
    }
  } catch (e) {
    /* ignore */
  }
}

function collectWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const maximized = mainWindow.isMaximized();
  if (!maximized && !mainWindow.isMinimized()) {
    const b = mainWindow.getBounds();
    windowState = { x: b.x, y: b.y, width: b.width, height: b.height, maximized };
  } else if (windowState) {
    windowState.maximized = maximized;
  }
}

function saveWindowState() {
  collectWindowState();
  writeWindowState();
}

function scheduleWindowStateSave() {
  if (windowStateTimer) clearTimeout(windowStateTimer);
  windowStateTimer = setTimeout(() => {
    windowStateTimer = null;
    saveWindowState();
  }, 500);
}

// 窗口底色与页面主题保持一致，避免深色模式下启动时先闪一下浅色
function windowBackgroundColor() {
  try {
    const theme = getSettingsStore().get().theme;
    const dark = theme === 'dark' || (theme !== 'light' && nativeTheme.shouldUseDarkColors);
    return dark ? '#15161B' : '#F5F6FA';
  } catch (e) {
    return '#F5F6FA';
  }
}

function createWindow() {
  const saved = readWindowState();
  const bounds = saved || DEFAULT_WINDOW_BOUNDS;
  mainWindow = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    minWidth: MIN_WINDOW_SIZE.width,
    minHeight: MIN_WINDOW_SIZE.height,
    frame: false,
    show: false,
    backgroundColor: windowBackgroundColor(),
    title: APP_NAME,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });

  const initialBounds = mainWindow.getBounds();
  windowState = { x: initialBounds.x, y: initialBounds.y, width: initialBounds.width, height: initialBounds.height, maximized: false };
  const restoreMaximized = !!(saved && saved.maximized);

  mainWindow.once('ready-to-show', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (restoreMaximized) mainWindow.maximize();
      mainWindow.show();
    }
  });

  mainWindow.on('resize', scheduleWindowStateSave);
  mainWindow.on('move', scheduleWindowStateSave);
  mainWindow.on('maximize', () => {
    collectWindowState();
    sendWindowState(true);
  });
  mainWindow.on('unmaximize', () => {
    collectWindowState();
    sendWindowState(false);
  });

  mainWindow.on('close', (e) => {
    // 冒烟截图时直接放行关闭（原生确认框会阻塞主进程，自动化无法继续）；
    // 设置 OPENMUSIC_SMOKE_CLOSE_CHOICE 后改走确认流程，确认框由桩函数应答（见 registerIpc）
    const smokeCapture = !!process.env.OPENMUSIC_SMOKE_CAPTURE && process.env.OPENMUSIC_SMOKE_CLOSE_CHOICE === undefined;
    if (forceQuit || smokeCapture) {
      saveWindowState();
      return;
    }
    if (!isTaskBusy()) {
      saveWindowState();
      return;
    }
    e.preventDefault();
    (async () => {
      let choice = 0;
      try {
        const res = await dialog.showMessageBox(mainWindow, {
          type: 'warning',
          buttons: ['继续等待', '退出并中止'],
          defaultId: 0,
          cancelId: 0,
          title: '任务进行中',
          message: '仍有音视频任务正在处理，退出将中止当前任务。',
        });
        choice = res && res.response;
      } catch (err) {
        console.error('[openmusic] close confirm error', err);
      }
      if (choice === 1) {
        forceQuit = true;
        await stopTasksAndWait();
        app.quit();
      }
    })();
  });

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (e) => e.preventDefault());

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  mainWindow.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.error('[openmusic] did-fail-load', code, desc, url);
  });
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    console.error('[openmusic] render-process-gone', details && details.reason);
  });

  // 冒烟测试钩子：OPENMUSIC_SMOKE_CAPTURE=<png路径> 截屏后退出
  const capturePath = process.env.OPENMUSIC_SMOKE_CAPTURE;
  if (capturePath) {
    mainWindow.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try {
          const page = process.env.OPENMUSIC_SMOKE_PAGE;
          if (page) {
            await mainWindow.webContents
              .executeJavaScript(
                `(function(){ try { if (window.OM && window.OM.navigate) window.OM.navigate(${JSON.stringify(page)}); } catch(e){} })()`
              )
              .catch(() => {});
          }
          if (process.env.OPENMUSIC_SMOKE_OPEN_SETTINGS === '1') {
            await mainWindow.webContents
              .executeJavaScript(`(function(){ try { window.OM && window.OM.openSettings && window.OM.openSettings(); } catch(e){} })()`)
              .catch(() => {});
          }
          if (Number(process.env.OPENMUSIC_SMOKE_DELAY || 0) > 0 && (page || process.env.OPENMUSIC_SMOKE_OPEN_SETTINGS === '1')) {
            await new Promise((r) => setTimeout(r, 1200));
          }
          // 端到端 UI 流程冒烟：添加文件 → 开始 → 等待完成
          if (process.env.OPENMUSIC_SMOKE_FLOW) {
            const wc = mainWindow.webContents;
            const wait = (ms) => new Promise((r) => setTimeout(r, ms));
            const js = (code) => wc.executeJavaScript(code).catch((e) => 'ERR:' + e.message);
            await js(
              `(function(){ var b=[].slice.call(document.querySelectorAll('button')).filter(function(x){return x.innerText.trim().indexOf('添加文件')>=0;})[0]; if(b){b.click(); return 'clicked';} return 'nobtn'; })()`
            );
            let rows = 0;
            for (let i = 0; i < 40; i++) {
              await wait(250);
              rows = Number(await js(`document.querySelectorAll('.el-table__body .el-table__row').length`)) || 0;
              if (rows > 0) break;
            }
            await wait(900);
            const clicked = await js(
              `(function(){ var b=[].slice.call(document.querySelectorAll('button')).filter(function(x){return x.innerText.trim().indexOf('开始')===0;})[0]; if(b && !b.disabled){ b.click(); return 'clicked:'+b.innerText.trim(); } return 'skip:'+(b?('disabled='+b.disabled):'nobtn'); })()`
            );
            console.log('[openmusic] smoke flow add/rows/start:', rows, clicked);
            let st = 'WAIT';
            for (let i = 0; i < 120; i++) {
              await wait(500);
              st = await js(
                `(function(){ var t=document.body.innerText; if(t.indexOf('已完成')>=0) return 'DONE'; if(t.indexOf('失败')>=0) return 'FAIL'; return 'WAIT'; })()`
              );
              if (st === 'DONE' || st === 'FAIL' || String(st).indexOf('ERR:') === 0) break;
            }
            // 等主按钮恢复为可点击的「开始…」，并留出进度条动画时间
            for (let i = 0; i < 20; i++) {
              const ready = await js(
                `(function(){ var b=[].slice.call(document.querySelectorAll('button')).filter(function(x){return x.innerText.trim().indexOf('开始')===0;})[0]; return !!(b && !b.disabled && b.innerText.trim().indexOf('开始')===0); })()`
              );
              if (ready === true) break;
              await wait(250);
            }
            await wait(700);
            console.log('[openmusic] smoke flow result:', st);
          }
          // 通用钩子：OPENMUSIC_SMOKE_JS=<渲染进程 JS 表达式/语句> 在截图前执行，结果打印到控制台
          const smokeJs = process.env.OPENMUSIC_SMOKE_JS;
          if (smokeJs) {
            const r = await mainWindow.webContents.executeJavaScript(smokeJs).catch((e) => 'ERR:' + (e && e.message));
            console.log('[openmusic] smoke js:', typeof r === 'string' ? r : JSON.stringify(r));
            const waitMs = Number(process.env.OPENMUSIC_SMOKE_JS_WAIT || 0);
            if (waitMs > 0) await new Promise((r2) => setTimeout(r2, waitMs));
          }
          const image = await mainWindow.webContents.capturePage();
          fs.writeFileSync(capturePath, image.toPNG());
          console.log('[openmusic] smoke capture saved:', capturePath);
          const logs = await mainWindow.webContents
            .executeJavaScript('window.__OM_SMOKE_STATE__ ? JSON.stringify(window.__OM_SMOKE_STATE__) : "{}"')
            .catch(() => '{}');
          console.log('[openmusic] smoke state:', logs);
        } catch (e) {
          console.error('[openmusic] smoke capture failed:', e);
        }
        app.quit();
      }, Number(process.env.OPENMUSIC_SMOKE_DELAY || 2500));
    });
  }

  if (process.env.OPENMUSIC_DEVTOOLS === '1') {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }

  mainWindow.on('closed', () => {
    if (windowStateTimer) {
      clearTimeout(windowStateTimer);
      windowStateTimer = null;
    }
    mainWindow = null;
  });
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function sendWindowState(maximized) {
  sendToRenderer('window:state', { maximized });
}

function registerIpc() {
  // 端到端冒烟：OPENMUSIC_SMOKE_FILES 提供分号分隔的测试文件路径时，拦截"选择文件"对话框
  if (process.env.OPENMUSIC_SMOKE_FILES) {
    const fixturePaths = process.env.OPENMUSIC_SMOKE_FILES.split(';').filter(Boolean);
    const origShowOpenDialog = dialog.showOpenDialog.bind(dialog);
    dialog.showOpenDialog = async (win, opts) => {
      const o = opts || win || {};
      if (o && Array.isArray(o.properties) && o.properties.includes('openFile')) {
        return { canceled: false, filePaths: fixturePaths };
      }
      return origShowOpenDialog(win, opts);
    };
  }

  // 冒烟：OPENMUSIC_SMOKE_CLOSE_CHOICE=0|1 时，「任务进行中」关闭确认框由桩函数按固定选项应答
  // （0 = 继续等待，1 = 退出并中止），其余消息框不受影响
  if (process.env.OPENMUSIC_SMOKE_CLOSE_CHOICE !== undefined) {
    const fixedChoice = Number(process.env.OPENMUSIC_SMOKE_CLOSE_CHOICE) || 0;
    const origShowMessageBox = dialog.showMessageBox.bind(dialog);
    dialog.showMessageBox = async (win, opts) => {
      if (opts && Array.isArray(opts.buttons) && opts.buttons.indexOf('退出并中止') >= 0) {
        console.log('[openmusic] smoke close-confirm:', JSON.stringify(opts.buttons), 'choice=' + fixedChoice);
        return { response: fixedChoice, checkboxChecked: false };
      }
      return origShowMessageBox(win, opts);
    };
  }

  // ---------- 对话框 ----------
  ipcMain.handle('dialog:selectFiles', async (_e, opts) => {
    opts = opts || {};
    const mode = opts.mode || 'files';
    const kind = opts.kind || 'media';
    try {
      if (mode === 'folder') {
        const res = await dialog.showOpenDialog(mainWindow, {
          title: '选择文件夹',
          properties: ['openDirectory', 'multiSelections'],
        });
        if (res.canceled || !res.filePaths.length) return [];
        const exts = extSetForKind(kind);
        const out = [];
        for (const dir of res.filePaths) walkFolder(dir, exts, out, 0);
        return out;
      }
      const res = await dialog.showOpenDialog(mainWindow, {
        title: '选择文件',
        properties: ['openFile', 'multiSelections'],
        filters: dialogFiltersForKind(kind),
      });
      if (res.canceled) return [];
      return res.filePaths;
    } catch (e) {
      console.error('[openmusic] selectFiles error', e);
      return [];
    }
  });

  ipcMain.handle('dialog:selectDirectory', async () => {
    try {
      const res = await dialog.showOpenDialog(mainWindow, {
        title: '选择输出目录',
        properties: ['openDirectory', 'createDirectory'],
      });
      if (res.canceled || !res.filePaths.length) return null;
      return res.filePaths[0];
    } catch (e) {
      console.error('[openmusic] selectDirectory error', e);
      return null;
    }
  });

  // 拖拽路径展开：文件夹递归展开，文件按 kind 过滤扩展名
  ipcMain.handle('dialog:expandPaths', async (_e, payload) => {
    try {
      let paths = payload;
      let kind = 'media';
      if (payload && !Array.isArray(payload) && typeof payload === 'object') {
        paths = payload.paths;
        kind = payload.kind || 'media';
      }
      if (!Array.isArray(paths)) return [];
      const exts = extSetForKind(kind);
      const out = [];
      for (const p of paths) {
        if (typeof p !== 'string' || !p) continue;
        let st;
        try {
          st = fs.statSync(p);
        } catch (_e) {
          continue;
        }
        if (st.isDirectory()) {
          walkFolder(p, exts, out, 0);
        } else if (st.isFile()) {
          const ext = path.extname(p).slice(1).toLowerCase();
          if (exts.has(ext)) out.push(p);
        }
      }
      return Array.from(new Set(out));
    } catch (e) {
      console.error('[openmusic] expandPaths error', e);
      return [];
    }
  });

  // ---------- 本地试听桥接 ----------
  ipcMain.handle('media:resolvePlayable', async (_e, filePath) => {
    try {
      if (typeof filePath !== 'string' || !filePath.trim()) {
        return { ok: false, error: '文件路径为空' };
      }
      const resolved = path.resolve(filePath);
      let st;
      try {
        st = fs.statSync(resolved);
      } catch (_err) {
        return { ok: false, error: '文件不存在或无法访问' };
      }
      if (!st.isFile()) {
        return { ok: false, error: '不是有效的文件' };
      }
      const ext = path.extname(resolved).replace(/^\./, '').toLowerCase();
      if (
        decryptMod &&
        typeof decryptMod.isDecryptableExt === 'function' &&
        typeof decryptMod.decryptToTempFile === 'function' &&
        decryptMod.isDecryptableExt(ext)
      ) {
        const dec = decryptMod.decryptToTempFile(resolved);
        if (!dec || !dec.ok || !dec.path) {
          return { ok: false, error: '加密文件解密失败：' + ((dec && dec.error) || '未知原因') };
        }
        if (dec.dir) {
          previewTempDirs.push(dec.dir);
          while (previewTempDirs.length > MAX_PREVIEW_TEMP_DIRS) {
            const oldDir = previewTempDirs.shift();
            try {
              if (typeof decryptMod.removeTempDir === 'function') decryptMod.removeTempDir(oldDir);
            } catch (_err) {
              /* ignore */
            }
          }
        }
        return { ok: true, url: pathToFileURL(path.resolve(dec.path)).href };
      }
      return { ok: true, url: pathToFileURL(resolved).href };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  });

  // ---------- 探测 ----------
  ipcMain.handle('probe:file', async (_e, filePath) => {
    try {
      return await ffmpeg.probeFile(filePath);
    } catch (e) {
      return {
        ok: false,
        path: filePath,
        name: path.basename(String(filePath || '')),
        ext: path.extname(String(filePath || '')).slice(1).toLowerCase(),
        size: 0,
        duration: 0,
        bitrate: 0,
        sampleRate: 0,
        channels: 0,
        codec: '',
        formatName: '',
        hasVideo: false,
        hasCover: false,
        tags: {},
        error: e && e.message ? e.message : String(e),
      };
    }
  });

  // ---------- 任务 ----------
  const emit = (ev) => {
    sendToRenderer('task:progress', ev);
  };

  ipcMain.handle('task:start', async (_e, payload) => {
    try {
      const runner = tasks.startTask ? tasks : tasks.default || tasks;
      const fn = runner.startTask || (runner.runner && runner.runner.startTask);
      if (typeof fn !== 'function') {
        return { ok: false, error: '任务模块未正确加载' };
      }
      const result = await fn(payload, emit);
      return result || { ok: true };
    } catch (e) {
      console.error('[openmusic] task:start error', e);
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  });

  ipcMain.handle('task:cancel', async (_e, id, runId) => {
    try {
      const runner = tasks.cancelTask ? tasks : tasks.default || tasks;
      const fn = runner.cancelTask || (runner.runner && runner.runner.cancelTask);
      if (typeof fn === 'function') await fn(id, runId);
      return { ok: true };
    } catch (e) {
      console.error('[openmusic] task:cancel error', e);
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  });

  // ---------- 设置 ----------
  ipcMain.handle('settings:get', async () => {
    try {
      return getSettingsStore().get();
    } catch (e) {
      return Object.assign({}, CONST.DEFAULT_SETTINGS);
    }
  });
  ipcMain.handle('settings:set', async (_e, partial) => {
    try {
      return getSettingsStore().set(partial || {});
    } catch (e) {
      return getSettingsStore().get();
    }
  });

  // ---------- shell ----------
  ipcMain.handle('shell:openFolder', async (_e, p) => {
    try {
      if (typeof p !== 'string' || !p) return { ok: false, error: '路径不是有效目录' };
      let target = p;
      try {
        if (fs.statSync(p).isFile()) target = path.dirname(p);
        if (!fs.statSync(target).isDirectory()) return { ok: false, error: '路径不是有效目录' };
      } catch (_e) {
        return { ok: false, error: '路径不是有效目录' };
      }
      const err = await shell.openPath(target);
      if (err) return { ok: false, error: err };
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
  ipcMain.handle('shell:showInFolder', async (_e, p) => {
    try {
      if (p) shell.showItemInFolder(p);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  // ---------- 歌词 ----------
  ipcMain.handle('lyric:convert', async (_e, a, b) => {
    try {
      let items = [];
      let options = {};
      if (b !== undefined) {
        items = a || [];
        options = b || {};
      } else if (Array.isArray(a)) {
        items = a;
        options = {};
      } else if (a && typeof a === 'object') {
        items = a.items || [];
        options = a.options || {};
      }
      const fn = lyric.convertLyricItems || (async (its, opt) => {
        const out = [];
        for (const it of its) {
          let r;
          try {
            r = await lyric.convertLyricFile(it.path, opt);
          } catch (e) {
            r = { ok: false, error: e && e.message ? e.message : String(e) };
          }
          out.push(Object.assign({ id: it.id }, r));
        }
        return out;
      });
      return await fn(items, options);
    } catch (e) {
      console.error('[openmusic] lyric:convert error', e);
      return [];
    }
  });

  // ---------- ID3 ----------
  ipcMain.handle('id3:read', async (_e, a) => {
    try {
      const filePath = a && typeof a === 'object' ? a.path : a;
      return await id3.id3Read(filePath);
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  });
  ipcMain.handle('id3:write', async (_e, a, b) => {
    try {
      let filePath;
      let tags;
      if (b !== undefined) {
        filePath = a;
        tags = b || {};
      } else {
        filePath = a && a.path;
        tags = (a && a.tags) || {};
      }
      return await id3.id3Write(filePath, tags);
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  });

  // ---------- 窗口控制 ----------
  ipcMain.on('window:control', (_e, action) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (action === 'min') mainWindow.minimize();
    else if (action === 'max') {
      if (mainWindow.isMaximized()) mainWindow.unmaximize();
      else mainWindow.maximize();
    } else if (action === 'close') mainWindow.close();
  });

  ipcMain.handle('app:info', async () => {
    return {
      version: app.getVersion(),
      ffmpegReady: !!(
        ffmpeg.FFMPEG &&
        ffmpeg.FFPROBE &&
        fs.existsSync(ffmpeg.FFMPEG) &&
        fs.existsSync(ffmpeg.FFPROBE)
      ),
      name: APP_NAME,
    };
  });
}

// 单实例锁（避免多开）
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  // 有任务在进行时先等其收尾再退出（窗口关闭按钮走的是 close 里的确认流程，这里兜底其它退出路径）
  let quitPrepared = false;
  app.on('before-quit', (e) => {
    forceQuit = true;
    cleanupAllPreviewTempDirs();
    if (quitPrepared || !isTaskBusy()) return;
    e.preventDefault();
    quitPrepared = true;
    stopTasksAndWait().then(() => app.quit());
  });
  app.on('will-quit', () => {
    cleanupAllPreviewTempDirs();
  });

  app.whenReady().then(() => {
    app.setAppUserModelId('com.openmusic.app');
    registerIpc();
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}

process.on('uncaughtException', (err) => {
  console.error('[openmusic] uncaughtException', err);
});
process.on('unhandledRejection', (err) => {
  console.error('[openmusic] unhandledRejection', err);
});
