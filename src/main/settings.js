'use strict';

/**
 * OpenMusic 设置存取模块（纯 Node，不依赖 electron）
 *
 * 用法：
 *   const { createSettingsStore } = require('./settings');
 *   const store = createSettingsStore(app.getPath('userData'));
 *   store.get()            // 完整 Settings（已合并 DEFAULT_SETTINGS）
 *   store.set({ ... })     // 合并保存并返回新 Settings
 *   store.reset()          // 恢复默认并返回默认 Settings
 *   store.path             // settings.json 的绝对路径
 */

const fs = require('fs');
const path = require('path');
const OM_CONST = require('../shared/constants.js');

// 测试兜底目录（index.js 正常会传入 app.getPath('userData')）
const DEFAULT_BASE_DIR = path.join(process.cwd(), '.openmusic-data');

const DEFAULT_SETTINGS = (OM_CONST && OM_CONST.DEFAULT_SETTINGS) || {
  outputPath: '',
  createFolder: false,
  deleteSourceFile: false,
  keepCover: false,
  channels: -1,
  volumePercent: 100,
  theme: 'light',
};

function clone(val) {
  if (val === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(val));
  } catch (_err) {
    return val;
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * 按默认值结构归一化：只保留默认值中存在的键，并做类型修正。
 */
function coerceByDefault(defVal, srcVal) {
  if (isPlainObject(defVal)) {
    const src = isPlainObject(srcVal) ? srcVal : {};
    const out = {};
    for (const key of Object.keys(defVal)) {
      out[key] = coerceByDefault(defVal[key], src[key]);
    }
    return out;
  }
  if (srcVal === undefined || srcVal === null) return clone(defVal);
  if (typeof defVal === 'number') {
    if (typeof srcVal === 'number' && Number.isFinite(srcVal)) return srcVal;
    if (typeof srcVal === 'string' && srcVal.trim() !== '' && Number.isFinite(Number(srcVal))) {
      return Number(srcVal);
    }
    return clone(defVal);
  }
  if (typeof defVal === 'boolean') {
    if (typeof srcVal === 'boolean') return srcVal;
    if (srcVal === 'true' || srcVal === 1) return true;
    if (srcVal === 'false' || srcVal === 0) return false;
    return clone(defVal);
  }
  if (typeof defVal === 'string') {
    return typeof srcVal === 'string' ? srcVal : String(srcVal);
  }
  if (Array.isArray(defVal)) {
    return Array.isArray(srcVal) ? clone(srcVal) : clone(defVal);
  }
  return clone(srcVal);
}

/** 以 DEFAULT_SETTINGS 为骨架归一化任意输入对象 */
function normalize(input) {
  return coerceByDefault(DEFAULT_SETTINGS, isPlainObject(input) ? input : {});
}

/** 对普通对象做递归合并（partial 中的 undefined 忽略；数组/标量直接覆盖） */
function deepMerge(base, partial) {
  const out = isPlainObject(base) ? Object.assign({}, base) : {};
  if (!isPlainObject(partial)) return out;
  for (const key of Object.keys(partial)) {
    const pv = partial[key];
    if (pv === undefined) continue;
    if (isPlainObject(pv) && isPlainObject(out[key])) {
      out[key] = deepMerge(out[key], pv);
    } else if (isPlainObject(pv)) {
      out[key] = deepMerge({}, pv);
    } else {
      out[key] = pv;
    }
  }
  return out;
}

/**
 * 创建设置存取实例
 * @param {string} [baseDir] 数据目录（主进程传 app.getPath('userData')）
 * @returns {{ get: () => object, set: (partial: object) => object, reset: () => object, path: string }}
 */
function createSettingsStore(baseDir) {
  const dir = (typeof baseDir === 'string' && baseDir.trim()) ? baseDir.trim() : DEFAULT_BASE_DIR;
  const filePath = path.join(dir, 'settings.json');

  function readStored() {
    try {
      const text = fs.readFileSync(filePath, 'utf8');
      const obj = JSON.parse(text.replace(/^\uFEFF/, ''));
      return isPlainObject(obj) ? obj : {};
    } catch (_err) {
      return {};
    }
  }

  function writeStored(obj) {
    const text = JSON.stringify(obj, null, 2);
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (_err) {
      // 目录创建失败时仍尝试直接写入（下方会再次容错）
    }
    try {
      const tmp = filePath + '.tmp';
      fs.writeFileSync(tmp, text, 'utf8');
      try {
        fs.renameSync(tmp, filePath);
      } catch (_err) {
        try { fs.unlinkSync(tmp); } catch (_e2) { /* ignore */ }
        fs.writeFileSync(filePath, text, 'utf8');
      }
      return true;
    } catch (_err) {
      // 写文件失败要容错（不抛异常）
      try { fs.unlinkSync(filePath + '.tmp'); } catch (_e3) { /* ignore */ }
      return false;
    }
  }

  function get() {
    return normalize(readStored());
  }

  function set(partial) {
    const current = get();
    if (!isPlainObject(partial)) return current;
    // 先与当前值深合并（例如 unifyVolume 只传 selected 时保留原 value），再按默认结构归一化
    const merged = normalize(deepMerge(current, partial));
    writeStored(merged);
    return merged;
  }

  function reset() {
    const defaults = normalize({});
    writeStored(defaults);
    return defaults;
  }

  return {
    get,
    set,
    reset,
    path: filePath,
  };
}

module.exports = { createSettingsStore, DEFAULT_SETTINGS };
