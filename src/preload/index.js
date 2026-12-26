'use strict';

/**
 * OpenMusic preload 脚本（CommonJS，contextIsolation: true）
 * 通过 contextBridge 向渲染进程暴露 window.openmusic。
 * 所有方法映射到主进程 IPC 通道（见 docs/IPC_CONTRACT.md）。
 */

const { contextBridge, ipcRenderer, webUtils } = require('electron');
const pathMod = require('path');
const { pathToFileURL } = require('url');

const api = {
  /** 选择文件 / 文件夹：opts = { mode: 'files'|'folder', kind: 'audio'|'video'|'lyric'|'media' } */
  selectFiles(opts) {
    return ipcRenderer.invoke('dialog:selectFiles', opts || {});
  },

  /** 选择目录，返回 string | null */
  selectDirectory() {
    return ipcRenderer.invoke('dialog:selectDirectory');
  },

  /**
   * 展开拖拽进来的本地路径：paths 为绝对路径数组，kind 同 selectFiles。
   * 文件夹会递归展开，文件按 kind 的扩展名过滤；返回 string[]（异常时为 []）。
   */
  expandPaths(paths, kind) {
    return ipcRenderer.invoke('dialog:expandPaths', { paths, kind });
  },

  /** 拖拽的 DOM File → 本地绝对路径（不经过 IPC）；失败返回 '' */
  getPathForFile(file) {
    try {
      if (webUtils && typeof webUtils.getPathForFile === 'function') {
        const p = webUtils.getPathForFile(file);
        return typeof p === 'string' ? p : '';
      }
      return '';
    } catch (_err) {
      return '';
    }
  },

  /** 本地路径同步转换为 file:// URL（正确编码 #/?/%/中文等特殊字符）；空或异常返回 '' */
  toFileUrl(p) {
    try {
      const s = typeof p === 'string' ? p.trim() : String(p == null ? '' : p).trim();
      if (!s) return '';
      return pathToFileURL(pathMod.resolve(s)).href;
    } catch (_err) {
      return '';
    }
  },

  /** 解析可播放的本地音频 URL（加密格式自动解密至临时目录），返回 Promise<{ok, url?, error?}> */
  resolvePlayable(p) {
    return ipcRenderer.invoke('media:resolvePlayable', p);
  },

  /** 探测文件信息，返回 ProbeResult */
  probe(path) {
    return ipcRenderer.invoke('probe:file', path);
  },

  /** 启动任务，返回 Promise<{ok, error?}> */
  startTask(payload) {
    return ipcRenderer.invoke('task:start', payload);
  },

  /** 取消任务：id 为 '*' 或文件 id；可选 runId 用于只取消对应的那一次运行 */
  cancelTask(id, runId) {
    return ipcRenderer.invoke('task:cancel', id, runId);
  },

  /**
   * 监听任务进度事件（task:progress）。
   * 回调参数为 TaskProgress（不暴露 ipcRenderer 的 event 对象）。
   * 返回取消订阅函数。
   */
  onTaskProgress(cb) {
    if (typeof cb !== 'function') return () => {};
    const listener = (_event, ev) => {
      try {
        cb(ev);
      } catch (err) {
        // 避免渲染层回调异常影响 preload 监听
        console.error('[openmusic] onTaskProgress callback error:', err);
      }
    };
    ipcRenderer.on('task:progress', listener);
    return () => {
      ipcRenderer.removeListener('task:progress', listener);
    };
  },

  /** 读取设置（完整 Settings） */
  getSettings() {
    return ipcRenderer.invoke('settings:get');
  },

  /** 合并保存部分设置，返回新的完整 Settings */
  setSettings(partial) {
    return ipcRenderer.invoke('settings:set', partial);
  },

  /** 选择输出目录（selectDirectory 的别名） */
  selectOutputDir() {
    return ipcRenderer.invoke('dialog:selectDirectory');
  },

  /** 打开目录 */
  openFolder(path) {
    return ipcRenderer.invoke('shell:openFolder', path);
  },

  /** 在资源管理器中定位文件 */
  showInFolder(path) {
    return ipcRenderer.invoke('shell:showInFolder', path);
  },

  /** 歌词转换：items = [{id, path}]，options = { codedFormat: 1|2, outputPath?: '' } */
  lyricConvert(items, options) {
    return ipcRenderer.invoke('lyric:convert', items, options);
  },

  /** 读取 ID3 信息 */
  id3Read(path) {
    return ipcRenderer.invoke('id3:read', path);
  },

  /** 写入 ID3 信息（空串 = 清除该字段） */
  id3Write(path, tags) {
    return ipcRenderer.invoke('id3:write', path, tags);
  },

  /** 窗口控制：'min' | 'max' | 'close' */
  windowControl(action) {
    ipcRenderer.send('window:control', action);
  },

  /** 应用信息：{ version, ffmpegReady } */
  getAppInfo() {
    return ipcRenderer.invoke('app:info');
  },
};

contextBridge.exposeInMainWorld('openmusic', api);
