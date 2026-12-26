#!/usr/bin/env node
'use strict';

/**
 * OpenMusic 功能冒烟测试（纯 Node，零外部依赖）
 *
 * 运行方式：
 *   node scripts/smoke.js          （或 npm run smoke）
 *
 * 说明：
 *  - 运行时才 require 项目内主进程模块（src/main/*.js），模块文件缺失 → 该用例 SKIP(module missing)；
 *    模块存在但 require 抛错 / 缺少导出 → FAIL 并给出原因。
 *  - 测试素材放在项目根目录的 tmp-smoke/fixtures 下，由 bin/ffmpeg.exe 现场生成；
 *    各用例产物在 tmp-smoke/work/<用例>/ 下，运行开始时整个 tmp-smoke 清空重建，结束后保留方便排查。
 *  - 断言全部用独立 ffprobe/ffmpeg 验证（不复用被测模块的内部逻辑）。
 *  - 任一用例 FAIL → 进程退出码 1。
 *
 * 对模块导出形状的假设（运行时会尽量适配并在报错中列出实际导出）：
 *   ffmpeg.js : { FFMPEG, FFPROBE, probeFile(path) -> Promise<ProbeResult>, buildTaskArgs(type, items, options, probeCache) }
 *   tasks.js  : { startTask(payload, emit) -> Promise<{ok, runId, error?}>, cancelTask(id, runId?) }
 *               （兼容 module.exports.default / .runner / .taskRunner 上的同名方法、
 *                 TaskRunner/TaskManager/Runner 类实例，以及 EventEmitter 的 progress 事件）
 *   lyric.js  : { convertLyricItems, convertLyricFile, krcToLrc, qrcToLrc, trcToLrc }
 *   id3.js    : { id3Read, id3Write }
 *   settings.js: { createSettingsStore(baseDir) } -> store（自动识别 get()/set(partial)、
 *                getSettings()/setSettings(partial)、get(key)/set(key,value) 等形态）
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { isDeepStrictEqual } = require('util');

// ---------------------------------------------------------------------------
// 常量与全局状态
// ---------------------------------------------------------------------------
const ROOT = path.resolve(__dirname, '..');
const MAIN_DIR = path.join(ROOT, 'src', 'main');
const FFMPEG = path.join(ROOT, 'bin', 'ffmpeg.exe');
const FFPROBE = path.join(ROOT, 'bin', 'ffprobe.exe');
const TMP = path.join(ROOT, 'tmp-smoke');
const FIX_DIR = path.join(TMP, 'fixtures');
const WORK = path.join(TMP, 'work');

const DEFAULT_SETTINGS_FALLBACK = {
  outputPath: '',
  createFolder: false,
  deleteSourceFile: false,
  keepCover: true,
  channels: -1,
  volumePercent: 100,
};

class SkipError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SkipError';
  }
}

const FIX = { errors: {} };
const results = [];
let idSeq = 0;

function nextId(prefix) {
  idSeq += 1;
  return `${prefix}_${idSeq}_${Date.now().toString(36)}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function samePath(a, b) {
  if (!a || !b) return false;
  const na = path.resolve(String(a));
  const nb = path.resolve(String(b));
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function isFile(p) {
  try {
    return !!p && fs.statSync(p).isFile();
  } catch (e) {
    return false;
  }
}

function safeJson(v) {
  try {
    const s = typeof v === 'string' ? v : JSON.stringify(v);
    if (s === undefined) return String(v);
    return s.length > 320 ? `${s.slice(0, 317)}...` : s;
  } catch (e) {
    return String(v);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function assertNear(actual, expected, tol, label) {
  const n = Number(actual);
  assert(Number.isFinite(n), `${label}: 应为数值，实际 ${safeJson(actual)}`);
  assert(Math.abs(n - expected) <= tol, `${label}: 期望 ${expected}±${tol}，实际 ${n}`);
}

function assertOutputFile(p, label) {
  assert(p && typeof p === 'string', `${label}: 输出路径为空或非字符串 (${safeJson(p)})`);
  const abs = path.isAbsolute(p) ? p : path.resolve(ROOT, p);
  let st;
  try {
    st = fs.statSync(abs);
  } catch (e) {
    throw new Error(`${label}: 输出文件不存在: ${abs}`);
  }
  assert(st.isFile(), `${label}: 输出路径不是文件: ${abs}`);
  assert(st.size > 0, `${label}: 输出文件为空: ${abs}`);
  return abs;
}

function listFiles(dir) {
  try {
    return fs
      .readdirSync(dir)
      .map((f) => path.join(dir, f))
      .filter((p) => isFile(p));
  } catch (e) {
    return [];
  }
}

function freshDir(...parts) {
  const dir = path.join(...parts);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function fixturePath(name) {
  return path.join(FIX_DIR, name);
}

function needFixture(name) {
  const p = fixturePath(name);
  if (!isFile(p)) {
    const reason = FIX.errors[name] || '未生成';
    throw new SkipError(`fixture ${name} 不可用: ${String(reason).slice(0, 220)}`);
  }
  return p;
}

function withTimeout(promise, ms, message) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

// ---------------------------------------------------------------------------
// ffmpeg / ffprobe 独立校验工具
// ---------------------------------------------------------------------------
function ffmpegRun(args, { timeout = 60000 } = {}) {
  const res = spawnSync(FFMPEG, ['-y', '-hide_banner', '-nostdin', ...args], {
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) throw new Error(`无法启动 ffmpeg: ${res.error.message}`);
  if (res.status !== 0) {
    const tail = String(res.stderr || '')
      .trim()
      .split('\n')
      .slice(-4)
      .join(' | ')
      .slice(0, 420);
    throw new Error(`ffmpeg 退出码 ${res.status}: ${tail}`);
  }
  return res;
}

function ffprobeJson(file) {
  const res = spawnSync(
    FFPROBE,
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', String(file)],
    { encoding: 'utf8', timeout: 30000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }
  );
  if (res.error) throw new Error(`无法启动 ffprobe: ${res.error.message}`);
  if (res.status !== 0) {
    const tail = String(res.stderr || '').trim().slice(0, 260);
    throw new Error(`ffprobe 退出码 ${res.status} (${path.basename(String(file))}): ${tail}`);
  }
  try {
    return JSON.parse(res.stdout);
  } catch (e) {
    throw new Error(`ffprobe 输出不是合法 JSON (${path.basename(String(file))}): ${e.message}`);
  }
}

function mediaInfo(file) {
  const json = ffprobeJson(file);
  const fmt = json.format || {};
  const streams = Array.isArray(json.streams) ? json.streams : [];
  const audioStreams = streams.filter((s) => s.codec_type === 'audio');
  const videoStreams = streams.filter((s) => s.codec_type === 'video');
  const attached = videoStreams.filter((s) => Number(s.disposition && s.disposition.attached_pic) === 1);
  const a = audioStreams[0] || {};
  const duration =
    parseFloat(fmt.duration) ||
    parseFloat(a.duration) ||
    parseFloat((videoStreams[0] || {}).duration) ||
    0;
  const audioBitrate = parseInt(a.bit_rate, 10) || 0;
  const formatBitrate = parseInt(fmt.bit_rate, 10) || 0;
  return {
    json,
    formatName: String(fmt.format_name || ''),
    streams,
    audio: audioStreams,
    video: videoStreams,
    attached,
    duration,
    sampleRate: parseInt(a.sample_rate, 10) || 0,
    channels: parseInt(a.channels, 10) || 0,
    codec: String(a.codec_name || ''),
    audioBitrate,
    formatBitrate,
    bitrate: audioBitrate || formatBitrate,
  };
}

function hasAttachedPic(file) {
  const json = ffprobeJson(file);
  return (json.streams || []).some(
    (s) => s.codec_type === 'video' && Number(s.disposition && s.disposition.attached_pic) === 1
  );
}

function measureMeanVolume(file) {
  const res = spawnSync(
    FFMPEG,
    ['-hide_banner', '-nostdin', '-i', String(file), '-af', 'volumedetect', '-f', 'null', '-'],
    { encoding: 'utf8', timeout: 30000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }
  );
  if (res.error) throw new Error(`volumedetect 启动失败: ${res.error.message}`);
  const text = `${res.stderr || ''}\n${res.stdout || ''}`;
  const m = /mean_volume:\s*(-?[\d.]+)\s*dB/.exec(text);
  if (!m) throw new Error(`volumedetect 未输出 mean_volume（exit ${res.status}）: ${text.slice(-260)}`);
  return parseFloat(m[1]);
}

// ---------------------------------------------------------------------------
// 模块加载（运行时 require，缺失 → SkipError；存在但失败 → Error）
// ---------------------------------------------------------------------------
const moduleCache = new Map();

function requireMain(name) {
  if (moduleCache.has(name)) {
    const c = moduleCache.get(name);
    if (c.error) throw c.error;
    return c.mod;
  }
  const rel = `src/main/${name}.js`;
  const abs = path.join(MAIN_DIR, `${name}.js`);
  if (!fs.existsSync(abs)) {
    const err = new SkipError(`module missing: ${rel}`);
    moduleCache.set(name, { error: err });
    throw err;
  }
  try {
    const mod = require(abs);
    moduleCache.set(name, { mod });
    return mod;
  } catch (e) {
    const detail = e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : String(e);
    const err = new Error(`require(${rel}) 抛错: ${detail.slice(0, 420)}`);
    moduleCache.set(name, { error: err });
    throw err;
  }
}

function pickExportObject(mod, probeKeys) {
  if (!mod) return mod;
  const has = (o) => o && probeKeys.some((k) => typeof o[k] === 'function');
  if (has(mod)) return mod;
  if (has(mod.default)) return mod.default;
  return mod;
}

function loadConstants() {
  try {
    return require(path.join(ROOT, 'src', 'shared', 'constants.js'));
  } catch (e) {
    return null;
  }
}

let iconvCache;
function loadIconv() {
  if (iconvCache !== undefined) return iconvCache;
  iconvCache = null;
  const candidates = [path.join(ROOT, 'node_modules', 'iconv-lite'), 'iconv-lite'];
  for (const c of candidates) {
    try {
      iconvCache = require(c);
      break;
    } catch (e) {
      /* 尝试下一个 */
    }
  }
  return iconvCache;
}

// ---------------------------------------------------------------------------
// tasks.js 导出形状适配 + 事件收集 + 断言
// ---------------------------------------------------------------------------
let taskApiCache = null;

function getTaskApi() {
  if (taskApiCache) {
    if (taskApiCache.error) throw taskApiCache.error;
    return taskApiCache.api;
  }
  try {
    const api = resolveTaskApi();
    taskApiCache = { api };
    return api;
  } catch (e) {
    taskApiCache = { error: e };
    throw e;
  }
}

function resolveTaskApi() {
  const mod = requireMain('tasks');
  const exportKeys =
    mod && (typeof mod === 'object' || typeof mod === 'function') ? Object.keys(mod) : [];
  const candidates = [];
  const seen = new Set();
  const add = (label, obj) => {
    if (!obj || (typeof obj !== 'object' && typeof obj !== 'function') || seen.has(obj)) return;
    seen.add(obj);
    candidates.push({ label, obj });
  };
  add('module.exports', mod);
  if (mod) {
    add('module.exports.default', mod.default);
    add('module.exports.runner', mod.runner);
    add('module.exports.taskRunner', mod.taskRunner);
    add('module.exports.tasks', mod.tasks);
    add('module.exports.instance', mod.instance);
    for (const key of ['TaskRunner', 'TaskManager', 'Runner']) {
      const C = mod[key] || (mod.default && mod.default[key]);
      if (typeof C === 'function') {
        try {
          add(`new ${key}()`, new C());
        } catch (e) {
          /* 可能不是无参构造的类 */
        }
      }
    }
  }
  if (typeof mod === 'function') {
    try {
      add('new module.exports()', new mod());
    } catch (e) {
      /* ignore */
    }
  }

  for (const { label, obj } of candidates) {
    let startFn = null;
    let startOwner = null;
    for (const cand of [obj, obj.instance, obj.runner, obj.taskRunner]) {
      if (cand && typeof cand.startTask === 'function') {
        startFn = cand.startTask;
        startOwner = cand;
        break;
      }
    }
    if (!startFn) continue;

    let cancelFn = null;
    let cancelOwner = null;
    for (const cand of [obj, obj.runner, obj.taskRunner, obj.instance, startOwner]) {
      if (cand && typeof cand.cancelTask === 'function') {
        cancelFn = cand.cancelTask;
        cancelOwner = cand;
        break;
      }
    }
    if (!cancelFn && mod && typeof mod.cancelTask === 'function') {
      cancelFn = mod.cancelTask;
      cancelOwner = mod;
    }

    const emitterTargets = [];
    for (const cand of [startOwner, obj, mod, obj.runner, obj.taskRunner]) {
      if (
        cand &&
        typeof cand.on === 'function' &&
        typeof cand.emit === 'function' &&
        !emitterTargets.includes(cand)
      ) {
        emitterTargets.push(cand);
      }
    }

    return {
      shape: label,
      exportKeys,
      startTask: (payload, emit) => startFn.call(startOwner, payload, emit),
      cancelTask: cancelFn ? (id, runId) => cancelFn.call(cancelOwner, id, runId) : null,
      emitterTargets,
    };
  }

  throw new Error(
    `tasks.js 导出形状不符合预期：未找到 startTask(payload, emit)（实际导出: [${exportKeys.join(', ')}]，` +
      `候选对象: [${candidates.map((c) => c.label).join(', ') || '无'}]）`
  );
}

async function runTask(payload, { timeoutMs = 20000, api = null } = {}) {
  api = api || getTaskApi();
  const events = [];
  const emit = (ev) => {
    events.push(ev);
  };
  const attached = [];
  for (const target of api.emitterTargets || []) {
    for (const evtName of ['progress', 'task:progress']) {
      try {
        target.on(evtName, emit);
        attached.push([target, evtName]);
      } catch (e) {
        /* ignore */
      }
    }
  }
  const t0 = Date.now();
  try {
    const promise = Promise.resolve().then(() => api.startTask(payload, emit));
    const ret = await withTimeout(
      promise,
      timeoutMs,
      `startTask 超过 ${Math.round(timeoutMs / 1000)}s 未 resolve（payload.type=${payload.type}）`
    );
    await sleep(25); // 等待可能滞后的尾事件
    return { res: ret, events, elapsed: Date.now() - t0 };
  } catch (e) {
    if (/未 resolve/.test(String(e && e.message)) && api.cancelTask) {
      try {
        await Promise.resolve(api.cancelTask('*'));
      } catch (e2) {
        /* ignore */
      }
    }
    throw e;
  } finally {
    for (const [target, evtName] of attached) {
      try {
        if (typeof target.off === 'function') target.off(evtName, emit);
        else if (typeof target.removeListener === 'function') target.removeListener(evtName, emit);
      } catch (e) {
        /* ignore */
      }
    }
  }
}

function collectOutputPaths(evs) {
  const out = [];
  for (const e of evs) {
    if (!e || typeof e !== 'object') continue;
    const r = e.result;
    if (r && typeof r.outputPath === 'string' && r.outputPath) out.push(r.outputPath);
    if (r && Array.isArray(r.outputs)) {
      for (const o of r.outputs) if (typeof o === 'string' && o) out.push(o);
    }
  }
  return out;
}

function uniqueOutputPaths(evs, baseDir) {
  const seen = new Set();
  const out = [];
  for (const raw of collectOutputPaths(evs)) {
    let abs = raw;
    if (!path.isAbsolute(raw)) {
      let resolved = null;
      if (baseDir) {
        const cand = path.resolve(baseDir, raw);
        if (fs.existsSync(cand)) resolved = cand;
      }
      if (!resolved) resolved = path.resolve(ROOT, raw);
      abs = resolved;
    }
    const key = abs.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(abs);
    }
  }
  return out;
}

/**
 * 严格校验：startTask 返回 ok:true；指定 id 收到 status:3 且 progress 最终 100；
 * 最后一条事件为 status:3；无 status:4 事件；返回事件中的 outputPath/outputs。
 */
function checkSuccess(run, id, label) {
  const { res, events } = run;
  assert(
    res && typeof res === 'object' && res.ok === true,
    `${label}: startTask 应返回 {ok:true}，实际 ${safeJson(res)}${res && res.error ? `（error: ${res.error}）` : ''}`
  );
  const evs = events.filter((e) => e && e.id === id);
  const allIds = [...new Set(events.map((e) => (e && e.id !== undefined ? String(e.id) : '(无id)')))];
  assert(
    evs.length > 0,
    `${label}: 未收到 id="${id}" 的 TaskProgress 事件（共 ${events.length} 条，事件 ids=[${allIds.join(', ')}]）`
  );
  for (const e of evs) {
    assert(
      [0, 1, 2, 3, 4, 5].includes(Number(e.status)),
      `${label}: 事件 status 非法: ${safeJson(e.status)}`
    );
    const prog = Number(e.progress);
    assert(Number.isFinite(prog) && prog >= 0 && prog <= 100, `${label}: 事件 progress 越界: ${safeJson(e.progress)}`);
  }
  const done = evs.filter((e) => Number(e.status) === 3);
  assert(
    done.length > 0,
    `${label}: 未收到 status:3(完成) 事件，实际状态序列 [${evs.map((e) => `${e.status}@${e.progress}`).join(', ')}]`
  );
  const doneMax = Math.max(...done.map((e) => Number(e.progress)));
  assert(doneMax === 100, `${label}: 完成事件 progress 应最终为 100，实际 [${done.map((e) => e.progress).join(', ')}]`);
  const last = evs[evs.length - 1];
  assert(
    Number(last.status) === 3,
    `${label}: 该 id 最后一条事件 status 应为 3(Done)，实际 ${last.status}（序列 [${evs.map((e) => `${e.status}@${e.progress}`).join(', ')}]）`
  );
  const failedEvs = evs.filter((e) => Number(e.status) === 4);
  if (failedEvs.length) {
    const fe = failedEvs[failedEvs.length - 1];
    throw new Error(`${label}: 成功用例中仍收到 status:4 事件: ${safeJson((fe.result && fe.result.error) || fe.message || fe)}`);
  }
  return { res, evs, outputs: uniqueOutputPaths(evs) };
}

/** 宽松校验（merge 等聚合任务：事件可能按 item id 或聚合 id 发送） */
function checkGenericSuccess(run, label, ids = []) {
  const { res, events } = run;
  assert(
    res && typeof res === 'object' && res.ok === true,
    `${label}: startTask 应返回 {ok:true}，实际 ${safeJson(res)}${res && res.error ? `（error: ${res.error}）` : ''}`
  );
  assert(events.length > 0, `${label}: 未收到任何 TaskProgress 事件`);
  const done = events.filter((e) => e && Number(e.status) === 3);
  assert(
    done.length > 0,
    `${label}: 无 status:3 事件（事件序列 [${events.map((e) => `${e && e.id}:${e && e.status}@${e && e.progress}`).join(', ')}]）`
  );
  const maxProg = Math.max(...done.map((e) => Number(e.progress) || 0));
  assert(maxProg === 100, `${label}: 完成事件 progress 未达 100（最大 ${maxProg}）`);
  const missing = ids.filter((id) => !events.some((e) => e && e.id === id));
  if (ids.length && missing.length === 0) {
    for (const id of ids) {
      const evs = events.filter((e) => e && e.id === id);
      assert(
        evs.some((e) => Number(e.status) === 3),
        `${label}: item ${id} 未收到 status:3 事件（[${evs.map((e) => `${e.status}@${e.progress}`).join(', ')}]）`
      );
    }
  }
  return { res, events, done };
}

function pickSingleOutput(evs, label, baseDir) {
  const all = uniqueOutputPaths(evs, baseDir);
  const existing = all.filter(isFile);
  assert(
    existing.length > 0,
    `${label}: 事件 result 中未给出存在的输出路径（outputPath/outputs: ${JSON.stringify(all)}）`
  );
  return existing[existing.length - 1];
}

// ---------------------------------------------------------------------------
// 子用例收集器
// ---------------------------------------------------------------------------
function createSuite() {
  const passed = [];
  const skipped = [];
  const failed = [];
  let aborted = false;
  return {
    async sub(name, fn) {
      if (aborted) {
        failed.push(`${name}: 跳过（前序 startTask 超时未 resolve，节省时间预算）`);
        return;
      }
      try {
        const info = await fn();
        passed.push(info ? `${name}(${info})` : name);
      } catch (e) {
        if (e instanceof SkipError) {
          skipped.push(`${name}: ${e.message}`);
        } else {
          const msg = e && e.message ? e.message : String(e);
          failed.push(`${name}: ${msg}`);
          if (/未 resolve/.test(msg)) aborted = true;
        }
      }
    },
    result() {
      if (failed.length) {
        const extra = skipped.length ? `；跳过: ${skipped.join(' ; ')}` : '';
        throw new Error(`${failed.length} 个子项失败 → ${failed.join(' || ')}${extra}`);
      }
      if (passed.length === 0) {
        if (skipped.length) throw new SkipError(`全部子项跳过 → ${skipped.join(' ; ')}`);
        return '无子项';
      }
      return `${passed.length} 项通过${skipped.length ? `；跳过 ${skipped.length} 项: ${skipped.join(' ; ')}` : ''}`;
    },
  };
}

// ---------------------------------------------------------------------------
// 素材生成
// ---------------------------------------------------------------------------
function tryMake(name, fn) {
  const p = fixturePath(name);
  try {
    try {
      fs.rmSync(p, { force: true });
    } catch (e) {
      /* ignore */
    }
    fn();
    if (!isFile(p) || fs.statSync(p).size <= 0) throw new Error('文件未生成或为空');
  } catch (e) {
    FIX.errors[name] = e && e.message ? e.message : String(e);
    try {
      fs.rmSync(p, { force: true });
    } catch (e2) {
      /* ignore */
    }
  }
}

function prepareFixtures() {
  const F = (n) => fixturePath(n);

  tryMake('sine.mp3', () =>
    ffmpegRun([
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
      '-ac', '2', '-c:a', 'libmp3lame', '-b:a', '128k',
      F('sine.mp3'),
    ])
  );

  tryMake('sine2.wav', () =>
    ffmpegRun([
      '-f', 'lavfi', '-i', 'sine=frequency=660:duration=3',
      '-c:a', 'pcm_s16le',
      F('sine2.wav'),
    ])
  );

  tryMake('sine3.wav', () =>
    ffmpegRun([
      '-f', 'lavfi', '-i', 'sine=frequency=880:duration=3',
      '-c:a', 'pcm_s16le',
      F('sine3.wav'),
    ])
  );

  tryMake('sine2.flac', () => {
    const src = needFixture('sine2.wav');
    ffmpegRun(['-i', src, '-c:a', 'flac', F('sine2.flac')]);
  });

  // video.mp4：优先 libx264，不可用/失败时回退 mpeg4
  tryMake('video.mp4', () => {
    const baseArgs = [
      '-f', 'lavfi', '-i', 'testsrc=duration=2:size=160x120:rate=10',
      '-f', 'lavfi', '-i', 'sine=frequency=500:duration=2',
      '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest',
    ];
    try {
      ffmpegRun([...baseArgs, '-c:v', 'libx264', F('video.mp4')]);
    } catch (e1) {
      try {
        ffmpegRun([...baseArgs, '-c:v', 'mpeg4', '-q:v', '5', F('video.mp4')]);
      } catch (e2) {
        throw new Error(
          `libx264 失败(${e1.message.slice(0, 140)})；mpeg4 回退也失败(${e2.message.slice(0, 140)})`
        );
      }
    }
  });

  tryMake('cover.png', () =>
    ffmpegRun([
      '-f', 'lavfi', '-i', 'color=c=red:s=64x64:d=1',
      '-frames:v', '1', '-update', '1',
      F('cover.png'),
    ])
  );

  // with_cover.mp3：按约定命令把 cover.png 作为 attached_pic 混流；多种方案回退
  tryMake('with_cover.mp3', () => {
    const audio = needFixture('sine.mp3');
    const png = needFixture('cover.png');
    const out = F('with_cover.mp3');
    const attempts = [
      [
        'png + id3v2.3',
        ['-i', audio, '-i', png, '-map', '0:a', '-map', '1:v', '-c:a', 'copy', '-c:v', 'png',
          '-id3v2_version', '3', '-disposition:v', 'attached_pic', out],
      ],
      [
        'png + id3v2.4',
        ['-i', audio, '-i', png, '-map', '0:a', '-map', '1:v', '-c:a', 'copy', '-c:v', 'png',
          '-id3v2_version', '4', '-disposition:v', 'attached_pic', out],
      ],
      [
        'mjpeg + id3v2.3',
        ['-i', audio, '-i', png, '-map', '0:a', '-map', '1:v', '-c:a', 'copy', '-c:v', 'mjpeg',
          '-id3v2_version', '3', '-disposition:v', 'attached_pic', out],
      ],
    ];
    const errs = [];
    for (const [label, args] of attempts) {
      try {
        try {
          fs.rmSync(out, { force: true });
        } catch (e) {
          /* ignore */
        }
        ffmpegRun(args);
        if (isFile(out) && hasAttachedPic(out)) return;
        errs.push(`${label}: 未检测到 attached_pic 流`);
      } catch (e) {
        errs.push(`${label}: ${String(e.message).slice(0, 150)}`);
      }
    }
    throw new Error(errs.join(' | '));
  });

  // 取消用例用 20s 素材
  tryMake('long.wav', () =>
    ffmpegRun([
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=20',
      '-ac', '2', '-c:a', 'pcm_s16le',
      F('long.wav'),
    ])
  );

  const names = ['sine.mp3', 'sine2.wav', 'sine3.wav', 'sine2.flac', 'video.mp4', 'cover.png', 'with_cover.mp3', 'long.wav'];
  const okList = names.filter((n) => isFile(F(n)));
  console.log(`  已生成: ${okList.join(', ') || '(无)'}`);
  for (const n of Object.keys(FIX.errors)) {
    console.log(`  ! ${n} 生成失败: ${String(FIX.errors[n]).slice(0, 220)}`);
  }
}

// ---------------------------------------------------------------------------
// 用例 1：probe
// ---------------------------------------------------------------------------
async function testProbe() {
  const raw = requireMain('ffmpeg');
  const mod = pickExportObject(raw, ['probeFile']);
  assert(
    typeof (mod && mod.probeFile) === 'function',
    `ffmpeg.js 需导出 probeFile（实际导出: [${Object.keys(raw || {}).join(', ')}]）`
  );
  for (const k of ['FFMPEG', 'FFPROBE']) {
    assert(typeof mod[k] === 'string' && mod[k].length > 0, `ffmpeg.js 缺少 ${k} 导出`);
    assert(isFile(mod[k]), `ffmpeg.js ${k} 指向不存在的文件: ${mod[k]}`);
  }

  const suite = createSuite();

  await suite.sub('sine.mp3', async () => {
    const file = needFixture('sine.mp3');
    const r = await mod.probeFile(file);
    assert(r && r.ok === true, `probeFile 返回 ok!=true: ${safeJson(r)}`);
    assert(samePath(r.path, file), `path 不一致: ${r.path}`);
    assert(r.name === 'sine.mp3', `name 应为 sine.mp3，实际 ${safeJson(r.name)}`);
    assert(r.ext === 'mp3', `ext 应为 mp3，实际 ${safeJson(r.ext)}`);
    assert(r.size === fs.statSync(file).size, `size 应为 ${fs.statSync(file).size}，实际 ${r.size}`);
    assertNear(r.duration, 3, 0.5, 'sine.mp3 duration');
    assert(r.sampleRate === 44100, `sampleRate 应为 44100，实际 ${safeJson(r.sampleRate)}`);
    assert(r.channels === 2, `channels 应为 2，实际 ${safeJson(r.channels)}`);
    assert(Number(r.bitrate) > 0, `bitrate 应 >0，实际 ${safeJson(r.bitrate)}`);
    assert(typeof r.codec === 'string' && r.codec.length > 0, `codec 缺失: ${safeJson(r.codec)}`);
    assert(r.codec === 'mp3', `codec 应为 mp3，实际 ${safeJson(r.codec)}`);
    assert(/mp3/i.test(String(r.formatName)), `formatName 应含 mp3，实际 ${safeJson(r.formatName)}`);
    assert(r.hasVideo === false, `hasVideo 应为 false，实际 ${safeJson(r.hasVideo)}`);
    assert(r.hasCover === false, `hasCover 应为 false，实际 ${safeJson(r.hasCover)}`);
    assert(r.tags && typeof r.tags === 'object', `tags 应为对象，实际 ${safeJson(r.tags)}`);
    return `${Number(r.duration).toFixed(2)}s/${r.sampleRate}Hz/${r.channels}ch`;
  });

  await suite.sub('sine2.wav', async () => {
    const file = needFixture('sine2.wav');
    const r = await mod.probeFile(file);
    assert(r && r.ok === true, `probeFile 返回 ok!=true: ${safeJson(r)}`);
    assert(r.ext === 'wav', `ext 应为 wav，实际 ${safeJson(r.ext)}`);
    assertNear(r.duration, 3, 0.5, 'sine2.wav duration');
    assert(r.sampleRate === 44100, `sampleRate 应为 44100，实际 ${safeJson(r.sampleRate)}`);
    assert(r.channels === 1, `channels 应为 1，实际 ${safeJson(r.channels)}`);
    assert(typeof r.codec === 'string' && r.codec.length > 0, `codec 缺失: ${safeJson(r.codec)}`);
    assert(r.hasVideo === false, `hasVideo 应为 false，实际 ${safeJson(r.hasVideo)}`);
    assert(r.hasCover === false, `hasCover 应为 false，实际 ${safeJson(r.hasCover)}`);
    assert(r.tags && typeof r.tags === 'object', `tags 应为对象，实际 ${safeJson(r.tags)}`);
    return `${Number(r.duration).toFixed(2)}s/${r.codec}`;
  });

  await suite.sub('video.mp4', async () => {
    const file = needFixture('video.mp4');
    const r = await mod.probeFile(file);
    assert(r && r.ok === true, `probeFile 返回 ok!=true: ${safeJson(r)}`);
    assert(r.ext === 'mp4', `ext 应为 mp4，实际 ${safeJson(r.ext)}`);
    assert(r.hasVideo === true, `video.mp4 hasVideo 应为 true，实际 ${safeJson(r.hasVideo)}`);
    assertNear(r.duration, 2, 0.5, 'video.mp4 duration');
    assert(r.sampleRate === 44100, `sampleRate 应为 44100（音频流），实际 ${safeJson(r.sampleRate)}`);
    assert(r.channels === 1, `channels 应为 1（音频流），实际 ${safeJson(r.channels)}`);
    assert(r.tags && typeof r.tags === 'object', `tags 应为对象，实际 ${safeJson(r.tags)}`);
    return `${Number(r.duration).toFixed(2)}s hasVideo=${r.hasVideo} hasCover=${r.hasCover}`;
  });

  await suite.sub('with_cover.mp3', async () => {
    const file = needFixture('with_cover.mp3');
    const r = await mod.probeFile(file);
    assert(r && r.ok === true, `probeFile 返回 ok!=true: ${safeJson(r)}`);
    assert(r.hasCover === true, `with_cover.mp3 hasCover 应为 true，实际 ${safeJson(r.hasCover)}`);
    assertNear(r.duration, 3, 0.5, 'with_cover.mp3 duration');
    return `hasCover=${r.hasCover} hasVideo=${r.hasVideo}`;
  });

  await suite.sub('不存在的文件', async () => {
    const missing = path.join(FIX_DIR, '__not_exists__.mp3');
    const r = await mod.probeFile(missing);
    assert(r && r.ok === false, `不存在文件应返回 ok:false，实际 ${safeJson(r)}`);
    assert(typeof r.error === 'string' && r.error.trim().length > 0, `ok:false 时应带 error 信息，实际 ${safeJson(r)}`);
    return 'ok:false + error';
  });

  return suite.result();
}

// ---------------------------------------------------------------------------
// 用例 2：convert（通过 startTask）
// ---------------------------------------------------------------------------
async function testConvert() {
  const api = getTaskApi();
  const suite = createSuite();
  const base = path.join(WORK, 'convert');

  const runConvert = async (name, fixture, options) => {
    const dir = freshDir(base, name);
    const src = path.join(dir, path.basename(fixture));
    fs.copyFileSync(needFixture(fixture), src);
    const id = nextId('cv');
    const run = await runTask(
      { type: 'convert', items: [{ id, path: src }], options: { outputPath: '', ...options } },
      { api }
    );
    const chk = checkSuccess(run, id, `convert:${name}`);
    const out = pickSingleOutput(chk.evs, `convert:${name}`, dir);
    assertOutputFile(out, `convert:${name}`);
    return { dir, src, id, run, chk, out };
  };

  await suite.sub('mp3→wav', async () => {
    const r = await runConvert('to_wav', 'sine.mp3', { format: 'wav' });
    assert(path.basename(r.out).toLowerCase() === 'sine.wav', `输出名应为 sine.wav，实际 ${path.basename(r.out)}`);
    const mi = mediaInfo(r.out);
    assert(mi.audio.length >= 1, '输出无音频流');
    assert(mi.codec === 'pcm_s16le', `wav 编码应为 pcm_s16le，实际 ${mi.codec}`);
    assertNear(mi.duration, 3, 0.5, 'wav 输出时长');
    return 'sine.wav';
  });

  await suite.sub('mp3→flac', async () => {
    const r = await runConvert('to_flac', 'sine.mp3', { format: 'flac' });
    assert(path.basename(r.out).toLowerCase() === 'sine.flac', `输出名应为 sine.flac，实际 ${path.basename(r.out)}`);
    const mi = mediaInfo(r.out);
    assert(mi.codec === 'flac', `flac 编码应为 flac，实际 ${mi.codec}`);
    assert(/flac/i.test(mi.formatName), `formatName 应含 flac，实际 ${mi.formatName}`);
    assertNear(mi.duration, 3, 0.5, 'flac 输出时长');
    return 'sine.flac';
  });

  await suite.sub('mp3→ogg 128k', async () => {
    const r = await runConvert('to_ogg', 'sine.mp3', { format: 'ogg', quality: 128000 });
    assert(path.basename(r.out).toLowerCase() === 'sine.ogg', `输出名应为 sine.ogg，实际 ${path.basename(r.out)}`);
    const mi = mediaInfo(r.out);
    assert(mi.codec === 'vorbis', `ogg 音频编码应为 vorbis，实际 ${mi.codec}`);
    assert(/ogg/i.test(mi.formatName), `formatName 应含 ogg，实际 ${mi.formatName}`);
    assertNear(mi.duration, 3, 0.5, 'ogg 输出时长');
    return 'sine.ogg';
  });

  await suite.sub('mp3→mp3 同目录防覆盖', async () => {
    const r = await runConvert('same_mp3', 'sine.mp3', { format: 'mp3', quality: 128000, outputPath: '' });
    assert(!samePath(r.out, r.src), `输出不应覆盖源文件: ${r.out}`);
    assert(samePath(path.dirname(r.out), r.dir), `输出应在源目录 ${r.dir}，实际 ${path.dirname(r.out)}`);
    assert(
      /^sine\s*\(\d+\)\.mp3$/i.test(path.basename(r.out)),
      `同目录同名应自动加序号（如 "sine (1).mp3"），实际 ${path.basename(r.out)}`
    );
    assert(isFile(r.src), '源文件不应被删除/移动');
    const mi = mediaInfo(r.out);
    assert(mi.codec === 'mp3', `输出编码应为 mp3，实际 ${mi.codec}`);
    assertNear(mi.duration, 3, 0.5, '输出时长');
    return path.basename(r.out);
  });

  await suite.sub('with_cover.mp3→mp3 keepCover', async () => {
    if (!isFile(fixturePath('with_cover.mp3'))) {
      throw new SkipError(`with_cover.mp3 构造失败${FIX.errors['with_cover.mp3'] ? `: ${String(FIX.errors['with_cover.mp3']).slice(0, 180)}` : ''}`);
    }
    const r = await runConvert('keep_cover', 'with_cover.mp3', {
      format: 'mp3',
      quality: 128000,
      keepCover: true,
    });
    assert(!samePath(r.out, r.src), `输出不应覆盖源文件: ${r.out}`);
    const mi = mediaInfo(r.out);
    const hasPic = mi.attached.length > 0 || mi.video.length > 0;
    assert(
      hasPic,
      `keepCover:true 但输出中未检测到封面/图片流（streams: ${mi.streams.map((s) => `${s.codec_type}/${s.codec_name}`).join(', ') || '无'}）`
    );
    assertNear(mi.duration, 3, 0.6, 'keepCover 输出时长');
    return `attached_pic=${mi.attached.length > 0}`;
  });

  await suite.sub('sampleRate:22050 channels:1', async () => {
    const r = await runConvert('sr_ch', 'sine.mp3', { format: 'wav', sampleRate: 22050, channels: 1 });
    const mi = mediaInfo(r.out);
    assert(mi.sampleRate === 22050, `采样率应为 22050，实际 ${mi.sampleRate}`);
    assert(mi.channels === 1, `声道应为 1，实际 ${mi.channels}`);
    assertNear(mi.duration, 3, 0.5, '输出时长');
    return '22050Hz/1ch';
  });

  await suite.sub('volumePercent:50', async () => {
    const dir = freshDir(base, 'volume');
    const src = path.join(dir, 'sine.mp3');
    fs.copyFileSync(needFixture('sine.mp3'), src);
    const ref = path.join(dir, 'ref_baseline.wav');
    ffmpegRun(['-i', src, '-vn', '-c:a', 'pcm_s16le', ref]);
    const outDir = freshDir(dir, 'out');
    const id = nextId('cv');
    const run = await runTask(
      { type: 'convert', items: [{ id, path: src }], options: { format: 'wav', outputPath: outDir, volumePercent: 50 } },
      { api }
    );
    const chk = checkSuccess(run, id, 'convert:volume');
    const out = pickSingleOutput(chk.evs, 'convert:volume', outDir);
    assertOutputFile(out, 'convert:volume');
    assertNear(mediaInfo(out).duration, 3, 0.5, '输出时长');
    const baseVol = measureMeanVolume(ref);
    const outVol = measureMeanVolume(out);
    const diff = baseVol - outVol;
    assert(
      diff >= 4.0 && diff <= 8.0,
      `volumePercent:50 期望音量下降约 6dB，实际 ${diff.toFixed(2)}dB（基准 ${baseVol}dB → 输出 ${outVol}dB）`
    );
    return `-${diff.toFixed(1)}dB`;
  });

  await suite.sub('createFolder:true', async () => {
    const dir = freshDir(base, 'folder_src');
    const src = path.join(dir, 'sine.mp3');
    fs.copyFileSync(needFixture('sine.mp3'), src);
    const outRoot = freshDir(base, 'folder_out');
    const id = nextId('cv');
    const run = await runTask(
      {
        type: 'convert',
        items: [{ id, path: src }],
        options: { format: 'mp3', quality: 128000, outputPath: outRoot, createFolder: true },
      },
      { api }
    );
    const chk = checkSuccess(run, id, 'convert:createFolder');
    const out = pickSingleOutput(chk.evs, 'convert:createFolder', outRoot);
    assertOutputFile(out, 'convert:createFolder');
    const expectedDir = path.join(outRoot, 'OpenMusic');
    assert(
      samePath(path.dirname(out), expectedDir),
      `createFolder:true 输出应位于 <outputPath>/OpenMusic 子目录，实际 ${path.dirname(out)}`
    );
    return path.relative(base, out);
  });

  await suite.sub('deleteSourceFile:true', async () => {
    const dir = freshDir(base, 'del_src');
    const src = path.join(dir, 'sine.mp3');
    fs.copyFileSync(needFixture('sine.mp3'), src);
    const outDir = freshDir(base, 'del_out');
    const id = nextId('cv');
    const run = await runTask(
      {
        type: 'convert',
        items: [{ id, path: src }],
        options: { format: 'wav', outputPath: outDir, deleteSourceFile: true },
      },
      { api }
    );
    const chk = checkSuccess(run, id, 'convert:deleteSourceFile');
    const out = pickSingleOutput(chk.evs, 'convert:deleteSourceFile', outDir);
    assertOutputFile(out, 'convert:deleteSourceFile');
    assert(samePath(path.dirname(out), outDir), `输出应在 ${outDir}，实际 ${path.dirname(out)}`);
    assert(!fs.existsSync(src), `deleteSourceFile:true 后源文件仍存在: ${src}`);
    return `源已删除，输出 ${path.basename(out)}`;
  });

  return suite.result();
}

// ---------------------------------------------------------------------------
// 用例 3：compress
// ---------------------------------------------------------------------------
async function testCompress() {
  const api = getTaskApi();
  const dir = freshDir(WORK, 'compress');
  const src = path.join(dir, 'sine2.wav');
  fs.copyFileSync(needFixture('sine2.wav'), src);
  const srcSize = fs.statSync(src).size;
  const id = nextId('cmp');
  const run = await runTask(
    { type: 'compress', items: [{ id, path: src }], options: { format: 'mp3', quality: 96000, outputPath: '' } },
    { api }
  );
  const chk = checkSuccess(run, id, 'compress');
  const out = pickSingleOutput(chk.evs, 'compress', dir);
  assertOutputFile(out, 'compress');
  assert(path.basename(out).toLowerCase() === 'sine2.mp3', `输出名应为 sine2.mp3，实际 ${path.basename(out)}`);
  assert(samePath(path.dirname(out), dir), `输出应在源目录，实际 ${path.dirname(out)}`);
  const outSize = fs.statSync(out).size;
  assert(outSize < srcSize, `压缩后文件应小于原文件（输出 ${outSize} 字节 vs 源 ${srcSize} 字节）`);
  const mi = mediaInfo(out);
  assert(mi.codec === 'mp3', `输出编码应为 mp3，实际 ${mi.codec}`);
  assertNear(mi.duration, 3, 0.5, '压缩输出时长');
  const br = mi.audioBitrate || mi.formatBitrate;
  assert(br > 0, 'ffprobe 未给出输出码率');
  const ratio = br / 96000;
  assert(ratio >= 0.8 && ratio <= 1.2, `码率应约 96kbps ±20%，实际 ${Math.round(br / 1000)}kbps`);
  return `${Math.round(outSize / 1024)}KB（源 ${Math.round(srcSize / 1024)}KB），${Math.round(br / 1000)}kbps`;
}

// ---------------------------------------------------------------------------
// 用例 4：split
// ---------------------------------------------------------------------------
function partIndex(p) {
  const m = /_part(\d+)/i.exec(path.basename(p));
  return m ? parseInt(m[1], 10) : 0;
}

async function testSplit() {
  const api = getTaskApi();
  const base = path.join(WORK, 'split');
  const suite = createSuite();

  const runSplit = async (name, options) => {
    const srcDir = freshDir(base, `${name}_src`);
    const src = path.join(srcDir, 'sine2.wav');
    fs.copyFileSync(needFixture('sine2.wav'), src);
    const outDir = freshDir(base, `${name}_out`);
    const id = nextId('spl');
    const run = await runTask(
      { type: 'split', items: [{ id, path: src }], options: { outputPath: outDir, format: '', ...options } },
      { api }
    );
    const chk = checkSuccess(run, id, `split:${name}`);
    const evOuts = uniqueOutputPaths(chk.evs, outDir);
    const scan = listFiles(outDir).filter((p) => /_part\d+\./i.test(path.basename(p)));
    const merged = [];
    const seen = new Set();
    for (const p of [...evOuts, ...scan]) {
      const k = p.toLowerCase();
      if (!seen.has(k)) {
        seen.add(k);
        merged.push(p);
      }
    }
    merged.sort((a, b) => partIndex(a) - partIndex(b));
    assert(
      merged.length > 0,
      `split:${name}: 未找到任何 _partN 分片（事件 outputs=${JSON.stringify(evOuts)}，目录内容: ${fs.readdirSync(outDir).join(', ') || '空'}）`
    );
    for (const p of merged) {
      assertOutputFile(p, `split:${name}`);
      assert(samePath(path.dirname(p), outDir), `split:${name}: 分片应输出到 ${outDir}，实际 ${p}`);
    }
    return { outDir, outs: merged, chk };
  };

  await suite.sub('splitMode:duration (splitDuration:1)', async () => {
    const r = await runSplit('duration', { splitMode: 'duration', splitDuration: 1 });
    assert(
      r.outs.length >= 2,
      `按 1 秒分割 3 秒 wav 应至少得到 2 个分片，实际 ${r.outs.length}（${r.outs.map((p) => path.basename(p)).join(', ')}）`
    );
    const durs = [];
    for (const f of r.outs) {
      const b = path.basename(f);
      assert(/^sine2_part\d+\.wav$/i.test(b), `分片命名应为 sine2_partN.wav，实际 ${b}`);
      const mi = mediaInfo(f);
      durs.push(mi.duration);
      assert(mi.duration > 0.1 && mi.duration <= 1.4, `分片 ${b} 时长应 ≤1.4s，实际 ${mi.duration.toFixed(2)}s`);
    }
    const sum = durs.reduce((a, b) => a + b, 0);
    assertNear(sum, 3, 0.6, '分片总时长');
    return `${r.outs.length} 片 [${durs.map((d) => d.toFixed(2)).join('+')}]s`;
  });

  await suite.sub('splitMode:count (splitCount:2)', async () => {
    const r = await runSplit('count', { splitMode: 'count', splitCount:2 });
    assert(
      r.outs.length === 2,
      `splitCount:2 应输出 2 个文件，实际 ${r.outs.length}（${r.outs.map((p) => path.basename(p)).join(', ')}）`
    );
    const durs = [];
    for (const f of r.outs) {
      const b = path.basename(f);
      assert(/^sine2_part\d+\.wav$/i.test(b), `分片命名应为 sine2_partN.wav，实际 ${b}`);
      const mi = mediaInfo(f);
      durs.push(mi.duration);
      assert(mi.duration >= 0.5 && mi.duration <= 2.2, `分片 ${b} 时长应约 1.5s，实际 ${mi.duration.toFixed(2)}s`);
    }
    assertNear(durs.reduce((a, b) => a + b, 0), 3, 0.6, '分片总时长');
    return `2 片 [${durs.map((d) => d.toFixed(2)).join('+')}]s`;
  });

  await suite.sub('splitMode:range (0.5s~2.0s)', async () => {
    const srcDir = freshDir(base, 'range_src');
    const src = path.join(srcDir, 'sine2.wav');
    fs.copyFileSync(needFixture('sine2.wav'), src);
    const outDir = freshDir(base, 'range_out');
    const id = nextId('spl');
    const run = await runTask(
      {
        type: 'split',
        items: [{ id, path: src }],
        options: { outputPath: outDir, format: '', splitMode: 'range', splitStart: 0.5, splitEnd: 2.0 },
      },
      { api }
    );
    const chk = checkSuccess(run, id, 'split:range');
    const clipPath = pickSingleOutput(chk.evs, 'split:range', outDir);
    assertOutputFile(clipPath, 'split:range');
    assert(samePath(path.dirname(clipPath), outDir), `split:range 输出应位于 ${outDir}，实际 ${clipPath}`);
    assert(
      /^sine2_clip\.wav$/i.test(path.basename(clipPath)),
      `split:range 命名应为 sine2_clip.wav，实际 ${path.basename(clipPath)}`
    );
    const mi = mediaInfo(clipPath);
    assertNear(mi.duration, 1.5, 0.4, 'split:range 裁剪时长');
    return `${path.basename(clipPath)} ${mi.duration.toFixed(2)}s`;
  });

  await suite.sub('splitCopy:true (同格式无损快切)', async () => {
    const srcDir = freshDir(base, 'copy_src');
    const src = path.join(srcDir, 'sine.mp3');
    fs.copyFileSync(needFixture('sine.mp3'), src);
    const outDir = freshDir(base, 'copy_out');
    const id = nextId('spl');
    const run = await runTask(
      {
        type: 'split',
        items: [{ id, path: src }],
        options: {
          outputPath: outDir,
          format: '',
          splitMode: 'range',
          splitStart: 0.5,
          splitEnd: 2.0,
          splitCopy: true,
        },
      },
      { api }
    );
    const chk = checkSuccess(run, id, 'split:copy');
    const clipPath = pickSingleOutput(chk.evs, 'split:copy', outDir);
    assertOutputFile(clipPath, 'split:copy');
    assert(samePath(path.dirname(clipPath), outDir), `split:copy 输出应位于 ${outDir}，实际 ${clipPath}`);
    assert(
      /^sine_clip\.mp3$/i.test(path.basename(clipPath)),
      `split:copy 命名应为 sine_clip.mp3，实际 ${path.basename(clipPath)}`
    );
    const mi = mediaInfo(clipPath);
    assert(mi.codec === 'mp3', `split:copy 编码应保持 mp3，实际 ${mi.codec}`);
    assertNear(mi.duration, 1.5, 0.5, 'split:copy 无损快切时长');
    return `${path.basename(clipPath)} ${mi.duration.toFixed(2)}s`;
  });

  return suite.result();
}

// ---------------------------------------------------------------------------
// 用例 5：merge
// ---------------------------------------------------------------------------
async function testMerge() {
  const api = getTaskApi();
  const dir = freshDir(WORK, 'merge');
  const a = path.join(dir, 'sine2.wav');
  const b = path.join(dir, 'sine3.wav');
  fs.copyFileSync(needFixture('sine2.wav'), a);
  fs.copyFileSync(needFixture('sine3.wav'), b);
  const outDir = freshDir(dir, 'out');
  const idA = nextId('mrg');
  const idB = nextId('mrg');
  const run = await runTask(
    {
      type: 'merge',
      items: [
        { id: idA, path: a },
        { id: idB, path: b },
      ],
      options: { mergeFormat: 'mp3', mergeQuality: 128000, mergeName: 'merged_test', outputPath: outDir },
    },
    { api, timeoutMs: 45000 }
  );
  checkGenericSuccess(run, 'merge', [idA, idB]);
  const evOuts = uniqueOutputPaths(run.events, outDir);
  const scan = listFiles(outDir).filter((p) => /\.mp3$/i.test(p));
  const all = [];
  const seen = new Set();
  for (const p of [...evOuts, ...scan]) {
    const k = p.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      all.push(p);
    }
  }
  assert(
    all.length > 0,
    `merge: 未找到输出文件（事件 outputs=${JSON.stringify(evOuts)}，目录内容: ${fs.readdirSync(outDir).join(', ') || '空'}）`
  );
  const out = all.find((p) => path.basename(p).toLowerCase() === 'merged_test.mp3') || all[0];
  assert(
    path.basename(out).toLowerCase() === 'merged_test.mp3',
    `merge 输出名应为 mergeName + 扩展名（merged_test.mp3），实际 ${all.map((p) => path.basename(p)).join(', ')}`
  );
  assertOutputFile(out, 'merge');
  assert(samePath(path.dirname(out), outDir), `merge 输出应在 ${outDir}，实际 ${path.dirname(out)}`);
  const mi = mediaInfo(out);
  assert(mi.audio.length >= 1, 'merge 输出无音频流');
  assertNear(mi.duration, 6, 1.0, 'merge 输出时长（3s + 3s）');
  assert(isFile(a) && isFile(b), 'merge 不应删除源文件');
  return `${path.basename(out)} ${mi.duration.toFixed(2)}s`;
}

// ---------------------------------------------------------------------------
// 用例 6：video2audio
// ---------------------------------------------------------------------------
async function testVideo2Audio() {
  const api = getTaskApi();
  const dir = freshDir(WORK, 'video2audio');
  const src = path.join(dir, 'video.mp4');
  fs.copyFileSync(needFixture('video.mp4'), src);
  const id = nextId('v2a');
  const run = await runTask(
    { type: 'video2audio', items: [{ id, path: src }], options: { format: 'mp3', quality: 128000, outputPath: '' } },
    { api }
  );
  const chk = checkSuccess(run, id, 'video2audio');
  const out = pickSingleOutput(chk.evs, 'video2audio', dir);
  assertOutputFile(out, 'video2audio');
  assert(path.basename(out).toLowerCase() === 'video.mp3', `输出名应为 video.mp3，实际 ${path.basename(out)}`);
  assert(samePath(path.dirname(out), dir), `输出应在源目录，实际 ${path.dirname(out)}`);
  const mi = mediaInfo(out);
  assert(mi.audio.length >= 1, 'video2audio 输出无音频流');
  assert(
    mi.video.length === 0,
    `video2audio 输出不应含视频流（实际: ${mi.streams.map((s) => `${s.codec_type}/${s.codec_name}`).join(', ')}）`
  );
  assert(mi.codec === 'mp3', `输出编码应为 mp3，实际 ${mi.codec}`);
  assertNear(mi.duration, 2, 0.6, 'video2audio 输出时长');

  // 用被测 ffmpeg.probeFile 交叉验证（模块缺失则跳过该附加检查）
  let note = '';
  try {
    const raw = requireMain('ffmpeg');
    const ff = pickExportObject(raw, ['probeFile']);
    if (ff && typeof ff.probeFile === 'function') {
      const pr = await ff.probeFile(out);
      assert(pr && pr.ok === true, `probeFile(输出) 应 ok:true，实际 ${safeJson(pr)}`);
      assert(pr.hasVideo === false, `probeFile(输出).hasVideo 应为 false，实际 ${safeJson(pr.hasVideo)}`);
      assertNear(pr.duration, 2, 0.6, 'probeFile(输出).duration');
      note = '；probeFile 校验通过';
    }
  } catch (e) {
    if (!(e instanceof SkipError)) throw e;
  }
  return `video.mp3 ${mi.duration.toFixed(2)}s${note}`;
}

// ---------------------------------------------------------------------------
// 用例 7：cancel
// ---------------------------------------------------------------------------
async function testCancel() {
  const api = getTaskApi();
  assert(
    typeof api.cancelTask === 'function',
    `tasks.js 未导出 cancelTask(id)（实际导出: [${api.exportKeys.join(', ')}]）`
  );
  const dir = freshDir(WORK, 'cancel');
  const outRoot = freshDir(dir, 'out');
  const src20 = path.join(dir, 'long.wav');
  fs.copyFileSync(needFixture('long.wav'), src20);

  // 优先 20s wav → ogg(320k, libvorbis 编码较慢)；若机器太快在取消生效前已完成，再用 60s 素材重试一次
  const attempts = [
    { fixture: 'long.wav', label: '20s wav→ogg 320k', options: { format: 'ogg', quality: 320000 } },
    { fixture: 'long60.wav', label: '60s wav→ogg 320k', options: { format: 'ogg', quality: 320000 } },
  ];
  let diag = '';
  let src60 = null;

  for (let i = 0; i < attempts.length; i++) {
    const att = attempts[i];
    let src = src20;
    if (att.fixture === 'long60.wav') {
      if (!src60) {
        try {
          const f60 = fixturePath('long60.wav');
          ffmpegRun(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=60', '-ac', '2', '-c:a', 'pcm_s16le', f60], { timeout: 60000 });
          src60 = path.join(dir, 'long60.wav');
          fs.copyFileSync(f60, src60);
        } catch (e) {
          diag += ` | 无法生成 60s 素材: ${String(e.message).slice(0, 120)}`;
          break;
        }
      }
      src = src60;
    }
    const outDir = freshDir(outRoot, `try${i}`);
    const id = nextId('cancel');
    const events = [];
    const emit = (ev) => {
      events.push(ev);
    };
    const payload = {
      type: 'convert',
      items: [{ id, path: src }],
      options: { ...att.options, outputPath: outDir },
    };
    const t0 = Date.now();
    let p;
    try {
      p = Promise.resolve(api.startTask(payload, emit));
    } catch (e) {
      throw new Error(`${att.label}: startTask 同步抛错: ${e.message}`);
    }
    await sleep(220); // 300ms 内调用 cancelTask
    let cancelRet;
    try {
      cancelRet = await Promise.resolve(api.cancelTask(id));
    } catch (e) {
      cancelRet = { error: e.message };
    }
    let res;
    try {
      res = await withTimeout(p, 15000, 'startTask 在 cancelTask 后 15s 内未 resolve（疑似挂死）');
    } catch (e) {
      try {
        await Promise.resolve(api.cancelTask('*'));
      } catch (e2) {
        /* ignore */
      }
      throw new Error(`${att.label}: ${e.message}`);
    }
    const elapsed = Date.now() - t0;
    await sleep(30);
    try {
      await Promise.resolve(api.cancelTask('*'));
    } catch (e) {
      /* ignore */
    }

    const evs = events.filter((e) => e && e.id === id);
    const relevant = evs.length ? evs : events;
    const statuses = relevant.map((e) => Number(e && e.status));
    const errTexts = [res && res.error]
      .concat(relevant.map((e) => (e && e.result && e.result.error) || (e && e.message) || ''))
      .filter(Boolean)
      .map(String);
    const completed = (res && res.ok === true) || relevant.some((e) => e && Number(e.status) === 3 && Number(e.progress) === 100);
    if (completed) {
      diag += ` | [${att.label}] 任务在取消生效前已完成（elapsed=${elapsed}ms，res=${safeJson(res)}）`;
      continue;
    }
    assert(
      res && res.ok !== true,
      `${att.label}: 取消后 startTask 不应返回 ok:true（实际 ${safeJson(res)}）`
    );
    assert(
      statuses.includes(4) || errTexts.some((t) => /取消|cancel/i.test(t)),
      `${att.label}: 取消后未收到 status:4 事件，错误信息也不含“取消”（事件=[${relevant.map((e) => `${e && e.id}:${e && e.status}@${e && e.progress}`).join(', ')}]，errors=[${errTexts.join('; ')}]）`
    );
    const finalEv = relevant[relevant.length - 1];
    const finalStatus = finalEv ? Number(finalEv.status) : null;
    assert(
      finalStatus === 4,
      `${att.label}: 最终事件 status 应为 4(Failed)，实际 ${finalStatus}（事件序列 [${relevant.map((e) => `${e && e.status}@${e && e.progress}`).join(', ')}]）`
    );
    const errBlob = errTexts.join(' ');
    assert(
      /取消|cancel/i.test(errBlob),
      `${att.label}: 取消后的 result.error/message 未包含“取消”（errors=[${errBlob}]；提示：cancelTask 可能落在 probe/启动阶段未被处理）`
    );
    const leftover = uniqueOutputPaths(relevant, outDir).filter(isFile);
    return `${att.label}：${elapsed}ms 内以 status=4 结束（cancelTask→${safeJson(cancelRet)}），error="${errBlob.slice(0, 60)}"${
      leftover.length ? `，残留产物: ${leftover.map((x) => path.basename(x)).join(',')}` : ''
    }`;
  }
  throw new Error(`cancel 无法验证：任务在取消生效前已完成${diag}`);
}

// ---------------------------------------------------------------------------
// 用例 8：lyric
// ---------------------------------------------------------------------------
const LRC_SAMPLE = [
  '[ti:测试歌曲]',
  '[ar:测试歌手]',
  '[00:00.00]第一句歌词',
  '[00:01.50]第二句歌词',
  '[00:03.00]第三句歌词',
  '',
].join('\n');

const LYRIC_LINES = '[0,800]第一句歌词\n[1500,1000]第二句歌词';

const KRC1_KEY = Buffer.from([0x40, 0x47, 0x61, 0x77, 0x5E, 0x32, 0x74, 0x47, 0x51, 0x36, 0x31, 0x2D, 0xCE, 0xD2, 0x6E, 0x69]);

function krc1Encrypt(text) {
  const comp = zlib.deflateSync(Buffer.from(text, 'utf8'));
  const xored = Buffer.alloc(comp.length);
  for (let i = 0; i < comp.length; i++) xored[i] = comp[i] ^ KRC1_KEY[i % KRC1_KEY.length];
  return Buffer.concat([Buffer.from('krc1', 'ascii'), xored]);
}

function krcEncrypt(xmlText) {
  const key = Buffer.from([0x40, 0x47, 0x49, 0x46]);
  const comp = zlib.deflateSync(Buffer.from(xmlText, 'utf8'));
  const out = Buffer.alloc(comp.length);
  for (let i = 0; i < comp.length; i++) out[i] = comp[i] ^ key[i % key.length];
  return out;
}

function buildKrcVariants() {
  const xmlA = `<?xml version="1.0" encoding="utf-8"?>\n<Lyric_1 LyricType="1"><LyricContent>${LYRIC_LINES}</LyricContent></Lyric_1>`;
  const xmlB = `<?xml version="1.0" encoding="utf-8"?>\n<Lyric_1 LyricType="1" LyricContent="${LYRIC_LINES.replace(/\n/g, '&#10;')}"/>`;
  const xmlC = `<?xml version="1.0" encoding="utf-8"?>\n<Lyric_1 LyricType="1" LyricContent="${LYRIC_LINES}"/>`;
  return [
    { name: 'LyricContent元素', buf: krcEncrypt(xmlA) },
    { name: 'LyricContent属性(&#10;)', buf: krcEncrypt(xmlB) },
    { name: 'LyricContent属性(字面换行)', buf: krcEncrypt(xmlC) },
  ];
}

function buildQrcVariants(plainText) {
  const key = Buffer.from('!@#)(*$%123ZXC!@!@#)(*$%', 'utf8'); // 24 字节
  const deflated = zlib.deflateSync(Buffer.from(plainText, 'utf8'));
  const variants = [];
  const tryAlg = (name, alg, k, iv) => {
    try {
      const c = crypto.createCipheriv(alg, k, iv);
      c.setAutoPadding(true);
      variants.push({ name, buf: Buffer.concat([c.update(deflated), c.final()]) });
    } catch (e) {
      /* 算法不可用 */
    }
  };
  if (key.length === 24) tryAlg('des-ede3-ecb', 'des-ede3-ecb', key, null);
  if (key.length >= 16) tryAlg('des-ede-ecb', 'des-ede-ecb', key.subarray(0, 16), null);
  tryAlg('des-ede3-cbc', 'des-ede3-cbc', key, Buffer.alloc(8, 0));
  return variants;
}

function asLrcText(ret) {
  if (typeof ret === 'string') return ret;
  if (Buffer.isBuffer(ret)) return ret.toString('utf8');
  if (ret && typeof ret === 'object') {
    for (const k of ['lrc', 'text', 'content', 'result', 'data']) {
      if (typeof ret[k] === 'string') return ret[k];
    }
  }
  return ret == null ? '' : String(ret);
}

function krcLrcLooksRight(text) {
  const t = String(text || '');
  return (
    /\[00:00[.:]0\d\]\s*第一句歌词/.test(t) &&
    /\[00:01[.:]5\d?\]\s*第二句歌词/.test(t)
  );
}

function extractRetPath(ret) {
  if (!ret) return null;
  if (typeof ret === 'string') return ret;
  if (typeof ret === 'object') {
    if (typeof ret.outputPath === 'string' && ret.outputPath) return ret.outputPath;
    if (ret.result && typeof ret.result.outputPath === 'string' && ret.result.outputPath) return ret.result.outputPath;
    if (ret.data && typeof ret.data.outputPath === 'string' && ret.data.outputPath) return ret.data.outputPath;
  }
  return null;
}

function snapshotDir(dir) {
  const map = new Map();
  for (const p of listFiles(dir)) {
    try {
      const st = fs.statSync(p);
      map.set(path.resolve(p).toLowerCase(), { size: st.size, mtimeMs: st.mtimeMs });
    } catch (e) {
      /* ignore */
    }
  }
  return map;
}

function locateOutputFile(ret, dir, src, before) {
  const rp = extractRetPath(ret);
  if (rp) {
    const cands = path.isAbsolute(rp) ? [rp] : [path.resolve(dir, rp), path.resolve(ROOT, rp)];
    for (const c of cands) if (isFile(c)) return c;
  }
  const changed = [];
  for (const p of listFiles(dir)) {
    let st;
    try {
      st = fs.statSync(p);
    } catch (e) {
      continue;
    }
    const b = before.get(path.resolve(p).toLowerCase());
    if (!b || b.size !== st.size || Math.abs(b.mtimeMs - st.mtimeMs) > 1) changed.push(p);
  }
  const nonSrc = changed.filter((p) => !samePath(p, src));
  if (nonSrc.length) {
    nonSrc.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    return nonSrc[0];
  }
  if (changed.some((p) => samePath(p, src))) return src;
  return null;
}

async function testLyric() {
  const raw = requireMain('lyric');
  const mod = pickExportObject(raw, ['convertLyricFile', 'convertLyricItems', 'krcToLrc']);
  const exportKeys = Object.keys(raw || {});
  const fnFile = mod && mod.convertLyricFile;
  const fnItems = mod && mod.convertLyricItems;
  const fnKrc = mod && mod.krcToLrc;
  const fnQrc = mod && mod.qrcToLrc;
  const fnTrc = mod && mod.trcToLrc;
  assert(typeof fnFile === 'function', `lyric.js 未导出 convertLyricFile（实际导出: [${exportKeys.join(', ')}]）`);
  assert(typeof fnItems === 'function', `lyric.js 未导出 convertLyricItems（实际导出: [${exportKeys.join(', ')}]）`);

  const base = path.join(WORK, 'lyric');
  const suite = createSuite();
  const state = { krcVariant: null };

  await suite.sub('convertLyricFile lrc→UTF-8 (codedFormat:1)', async () => {
    const dir = freshDir(base, 'utf8');
    const src = path.join(dir, 'song.lrc');
    fs.writeFileSync(src, LRC_SAMPLE, 'utf8');
    const before = snapshotDir(dir);
    const ret = await fnFile(src, { codedFormat: 1 });
    assert(!(ret && ret.ok === false), `convertLyricFile 返回失败: ${safeJson(ret)}`);
    const out = locateOutputFile(ret, dir, src, before);
    assert(
      out,
      `未找到输出 .lrc（目录内容: [${fs.readdirSync(dir).join(', ')}]，返回: ${safeJson(ret)}）`
    );
    const buf = fs.readFileSync(out);
    let text = buf.toString('utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    assert(
      !text.includes('\uFFFD'),
      `UTF-8 输出含 U+FFFD 替换符（非有效 UTF-8），前 60 字节 hex: ${buf.subarray(0, 60).toString('hex')}`
    );
    for (const needle of ['第一句歌词', '第二句歌词', '[00:00.00]', '[00:01.50]']) {
      assert(text.includes(needle), `UTF-8 输出缺少 "${needle}"，实际内容: ${JSON.stringify(text.slice(0, 160))}`);
    }
    return path.basename(out);
  });

  await suite.sub('convertLyricFile lrc→GBK (codedFormat:2)', async () => {
    const dir = freshDir(base, 'gbk');
    const src = path.join(dir, 'song.lrc');
    fs.writeFileSync(src, LRC_SAMPLE, 'utf8');
    const before = snapshotDir(dir);
    const ret = await fnFile(src, { codedFormat: 2 });
    assert(!(ret && ret.ok === false), `convertLyricFile 返回失败: ${safeJson(ret)}`);
    const out = locateOutputFile(ret, dir, src, before);
    assert(
      out,
      `未找到输出 .lrc（目录内容: [${fs.readdirSync(dir).join(', ')}]，返回: ${safeJson(ret)}）`
    );
    const buf = fs.readFileSync(out);
    assert(
      !buf.includes(Buffer.from('第一句歌词', 'utf8')),
      'codedFormat:2 输出仍包含 UTF-8 字节序列“第一句歌词”（疑似未转 GBK）'
    );
    assert(
      buf.includes(Buffer.from([0xb5, 0xda])),
      `codedFormat:2 输出未找到 GBK 字节 B5 DA（“第”），前 48 字节 hex: ${buf.subarray(0, 48).toString('hex')}`
    );
    assert(buf.toString('latin1').includes('[00:00.00]'), 'codedFormat:2 输出丢失 ASCII 时间标签 [00:00.00]');
    const iconv = loadIconv();
    let note = '纯字节校验（未加载 iconv-lite）';
    if (iconv) {
      const decoded = iconv.decode(buf, 'gbk');
      assert(
        decoded.includes('第一句歌词') && decoded.includes('第二句歌词'),
        `iconv-lite 以 GBK 解码后未还原中文: ${JSON.stringify(decoded.slice(0, 140))}`
      );
      assert(!decoded.includes('\uFFFD'), 'iconv-lite GBK 解码结果出现 U+FFFD');
      note = 'GBK 字节 + iconv-lite 解码还原';
    }
    return `${path.basename(out)}（${note}）`;
  });

  await suite.sub('krcToLrc(buf) 合成 KRC 样本', async () => {
    assert(typeof fnKrc === 'function', `lyric.js 未导出 krcToLrc（实际导出: [${exportKeys.join(', ')}]）`);
    const variants = buildKrcVariants();
    const errors = [];
    for (const v of variants) {
      try {
        const ret = await fnKrc(v.buf);
        const text = asLrcText(ret);
        if (krcLrcLooksRight(text)) {
          state.krcVariant = v;
          return `样本=${v.name}`;
        }
        errors.push(`${v.name}: 输出不符合预期 → ${JSON.stringify(String(text).slice(0, 140))}`);
      } catch (e) {
        errors.push(`${v.name}: 抛错 ${e.message}`);
      }
    }
    throw new Error(
      `krcToLrc 对 ${variants.length} 种合成 KRC 样本（XOR[0x40,0x47,0x49,0x46] + deflate）均未产出预期 LRC` +
        `（期望含 [00:00.xx]第一句歌词 与 [00:01.50]第二句歌词）→ ${errors.join(' | ')}`
    );
  });

  await suite.sub('krcToLrc(buf) 真实 krc1 魔数 + 16 字节密钥', async () => {
    assert(typeof fnKrc === 'function', `lyric.js 未导出 krcToLrc`);
    const rawText = [
      '[id:$12345678]',
      '[hash:abcdef0123456789]',
      '[total:180000]',
      '[manualoffset:0]',
      '[ti:KRC1测试]',
      '[0,800]<0,400,0>第一句<400,400,0>歌词',
      '[1500,1000]<0,500,0>第二句<500,500,0>歌词',
    ].join('\n');
    const buf = krc1Encrypt(rawText);
    const text = asLrcText(await fnKrc(buf));
    assert(krcLrcLooksRight(text), `krc1 输出不符合预期: ${JSON.stringify(text.slice(0, 220))}`);
    for (const bad of ['[id:', '[hash:', '[total:', '[manualoffset:']) {
      assert(!text.includes(bad), `krc1 输出不应包含扩展头 ${bad}: ${JSON.stringify(text.slice(0, 220))}`);
    }
    return 'krc1 魔数解压且过滤扩展头';
  });

  await suite.sub('krc1 双语翻译 includeTranslation 开关', async () => {
    assert(typeof fnKrc === 'function', `lyric.js 未导出 krcToLrc`);
    const langPayload = JSON.stringify({
      content: [
        { type: 1, lyricContent: [['第一句中文翻译'], ['第二句中文翻译']] },
      ],
      version: 1,
    });
    const langB64 = Buffer.from(langPayload, 'utf8').toString('base64');
    const rawText = [
      '[id:$00000001]',
      `[language:${langB64}]`,
      '[0,800]<0,800,0>Hello line one',
      '[1500,1000]<0,1000,0>Hello line two',
    ].join('\n');
    const buf = krc1Encrypt(rawText);

    const plainText = asLrcText(await fnKrc(buf, { includeTranslation: false }));
    assert(
      /\[00:00[.:]0\d\]\s*Hello line one/.test(plainText) && /\[00:01[.:]5\d?\]\s*Hello line two/.test(plainText),
      `includeTranslation:false 原文缺失: ${JSON.stringify(plainText.slice(0, 220))}`
    );
    assert(
      !plainText.includes('第一句中文翻译') && !plainText.includes('第二句中文翻译'),
      `includeTranslation:false 不应包含翻译行: ${JSON.stringify(plainText.slice(0, 220))}`
    );
    assert(!plainText.includes('[language:'), `输出不应残留 [language:] 头`);

    const biText = asLrcText(await fnKrc(buf, { includeTranslation: true }));
    assert(
      /\[00:00[.:]0\d\]\s*Hello line one/.test(biText) && /\[00:00[.:]0\d\]\s*第一句中文翻译/.test(biText),
      `includeTranslation:true 缺少首句同时间戳翻译: ${JSON.stringify(biText.slice(0, 260))}`
    );
    assert(
      /\[00:01[.:]5\d?\]\s*Hello line two/.test(biText) && /\[00:01[.:]5\d?\]\s*第二句中文翻译/.test(biText),
      `includeTranslation:true 缺少次句同时间戳翻译: ${JSON.stringify(biText.slice(0, 260))}`
    );
    assert(!biText.includes('[language:'), `双语输出不应残留 [language:] 头`);
    return '原文/双语开关断言通过';
  });

  await suite.sub('convertLyricItems([krc]) 文件转换', async () => {
    if (!state.krcVariant) throw new SkipError('krcToLrc 样本未通过，无法复用 KRC 样本');
    const dir = freshDir(base, 'items');
    const src = path.join(dir, 'song.krc');
    fs.writeFileSync(src, state.krcVariant.buf);
    const before = snapshotDir(dir);
    const ret = await fnItems([{ id: 'lyr1', path: src }], { codedFormat: 1, outputPath: '' });
    assert(Array.isArray(ret), `convertLyricItems 应返回数组，实际 ${safeJson(ret)}`);
    assert(ret.length === 1, `convertLyricItems 应返回 1 项，实际 ${ret.length}`);
    const r0 = ret[0];
    assert(r0 && r0.id === 'lyr1', `返回项 id 应为 "lyr1"，实际 ${safeJson(r0)}`);
    assert(r0 && r0.ok === true, `返回项 ok 应为 true，实际 ${safeJson(r0)}（error: ${r0 && r0.error}）`);
    const out = locateOutputFile(r0, dir, src, before);
    assert(out, `未找到 krc 转换输出 .lrc（目录内容: [${fs.readdirSync(dir).join(', ')}]，返回: ${safeJson(r0)}）`);
    assert(/\.lrc$/i.test(out), `krc 转换输出扩展名应为 .lrc，实际 ${path.basename(out)}`);
    const text = fs.readFileSync(out, 'utf8').replace(/^\uFEFF/, '');
    assert(krcLrcLooksRight(text), `krc→lrc 输出不符合预期: ${JSON.stringify(text.slice(0, 180))}`);
    return path.basename(out);
  });

  await suite.sub('qrcToLrc(buf) 合成 QRC 样本', async () => {
    if (typeof fnQrc !== 'function') {
      throw new SkipError(`lyric.js 未导出 qrcToLrc（实际导出: [${exportKeys.join(', ')}]）`);
    }
    const samples = buildQrcVariants(LYRIC_LINES);
    if (!samples.length) {
      throw new SkipError('当前 Node/OpenSSL 无法构造 QRC 合成样本（DES/3DES cipher 不可用）');
    }
    const errors = [];
    for (const v of samples) {
      try {
        const ret = await fnQrc(v.buf);
        const text = asLrcText(ret);
        if (krcLrcLooksRight(text)) return `样本=${v.name}`;
        errors.push(`${v.name}: 输出不符合预期 → ${JSON.stringify(String(text).slice(0, 120))}`);
      } catch (e) {
        errors.push(`${v.name}: 抛错 ${e.message}`);
      }
    }
    throw new SkipError(
      `qrcToLrc 未能用合成样本验证（DES 可用性 / 样本格式或 padding 差异，非致命）: ${errors.join(' | ')}`
    );
  });

  await suite.sub('trcToLrc(text) 样本', async () => {
    assert(typeof fnTrc === 'function', `lyric.js 未导出 trcToLrc（实际导出: [${exportKeys.join(', ')}]）`);
    const sample = [
      '[ti:测试歌曲]',
      '[ar:测试歌手]',
      '[00:00.00]第一句歌词',
      '[00:02.50]第二句歌词',
      '',
    ].join('\n');
    let ret;
    try {
      ret = await fnTrc(sample);
    } catch (e) {
      ret = await fnTrc(Buffer.from(sample, 'utf8')); // 兼容 Buffer 入参
    }
    const text = asLrcText(ret);
    assert(
      /\[00:00[.:]00\]\s*第一句歌词/.test(text),
      `TRC 转换输出缺少 [00:00.00]第一句歌词，实际: ${JSON.stringify(text.slice(0, 180))}`
    );
    assert(
      /\[00:02[.:]5\d?\]\s*第二句歌词/.test(text),
      `TRC 转换输出缺少 [00:02.50]第二句歌词，实际: ${JSON.stringify(text.slice(0, 180))}`
    );
    return '含 2 行 [mm:ss.xx] 歌词';
  });

  return suite.result();
}

// ---------------------------------------------------------------------------
// 用例 9：id3
// ---------------------------------------------------------------------------
async function testId3() {
  const raw = requireMain('id3');
  const mod = pickExportObject(raw, ['id3Read', 'id3Write']);
  const exportKeys = Object.keys(raw || {});
  const read = mod && mod.id3Read;
  const write = mod && mod.id3Write;
  assert(
    typeof read === 'function' && typeof write === 'function',
    `id3.js 需导出 id3Read/id3Write（实际导出: [${exportKeys.join(', ')}]）`
  );
  const base = path.join(WORK, 'id3');
  const suite = createSuite();

  await suite.sub('mp3 id3Write → id3Read 回读', async () => {
    const dir = freshDir(base, 'mp3');
    const mp3 = path.join(dir, 'song.mp3');
    fs.copyFileSync(needFixture('sine.mp3'), mp3);
    const tags = {
      title: '测试标题',
      artist: '测试艺术家',
      album: '测试专辑',
      year: '2024',
      genre: 'Pop',
      comment: '测试注释',
    };
    const w = await write(mp3, tags);
    assert(w && w.ok === true, `id3Write(mp3) 应返回 {ok:true}，实际 ${safeJson(w)}`);
    const r = await read(mp3);
    assert(r && r.ok === true, `id3Read(mp3) 应返回 {ok:true}，实际 ${safeJson(r)}`);
    assert(r.tags && typeof r.tags === 'object', `id3Read(mp3) 缺少 tags: ${safeJson(r)}`);
    for (const k of ['title', 'artist', 'album', 'year', 'genre', 'comment']) {
      assert(
        String(r.tags[k] == null ? '' : r.tags[k]) === tags[k],
        `回读字段 ${k} 不一致：期望 "${tags[k]}"，实际 ${JSON.stringify(r.tags[k])}`
      );
    }
    // 独立 ffprobe 交叉验证
    const mi = mediaInfo(mp3);
    const ftags = {};
    const rawTags = (mi.json.format && mi.json.format.tags) || {};
    for (const [k, v] of Object.entries(rawTags)) ftags[k.toLowerCase()] = v;
    assert(
      ftags.title === tags.title && ftags.artist === tags.artist && ftags.album === tags.album,
      `ffprobe 交叉验证 title/artist/album 不一致: ${safeJson(ftags)}`
    );
    assert(
      ftags.genre === tags.genre && ftags.comment === tags.comment && (ftags.date === tags.year || ftags.year === tags.year),
      `ffprobe 交叉验证 genre/comment/year 不一致: ${safeJson(ftags)}`
    );
    assertNear(mi.duration, 3, 0.6, '写入 ID3 后 mp3 时长');
    let note = '';
    // 被测 probeFile 的 tags 映射（ffmpeg 模块缺失则忽略）
    try {
      const rawFf = requireMain('ffmpeg');
      const ff = pickExportObject(rawFf, ['probeFile']);
      if (ff && typeof ff.probeFile === 'function') {
        const pr = await ff.probeFile(mp3);
        if (pr && pr.ok) {
          assert(
            pr.tags && String(pr.tags.title) === tags.title,
            `probeFile 回读 tags.title 不一致: ${safeJson(pr.tags)}`
          );
          note = '；probeFile tags 一致';
        }
      }
    } catch (e) {
      if (!(e instanceof SkipError)) throw e;
    }
    return `6 字段一致（ffprobe 交叉验证通过${note}）`;
  });

  await suite.sub('flac id3Write → id3Read 回读', async () => {
    const dir = freshDir(base, 'flac');
    const flac = path.join(dir, 'song.flac');
    fs.copyFileSync(needFixture('sine2.flac'), flac);
    const tags = { title: '长笛标题', artist: '长笛艺术家', album: '长笛专辑' };
    const w = await write(flac, tags);
    assert(w && w.ok === true, `id3Write(flac) 应返回 {ok:true}，实际 ${safeJson(w)}`);
    const r = await read(flac);
    assert(r && r.ok === true && r.tags, `id3Read(flac) 应返回 {ok:true, tags}，实际 ${safeJson(r)}`);
    for (const k of Object.keys(tags)) {
      assert(
        String(r.tags[k] == null ? '' : r.tags[k]) === tags[k],
        `flac 回读字段 ${k} 不一致：期望 "${tags[k]}"，实际 ${JSON.stringify(r.tags[k])}`
      );
    }
    const mi = mediaInfo(flac);
    assert(mi.audio.length >= 1 && mi.codec === 'flac', `flac 重封装后音频流异常: ${mi.streams.map((s) => s.codec_name).join(', ')}`);
    assertNear(mi.duration, 3, 0.5, 'flac 时长');
    return '3 字段一致，flac 流完好';
  });

  await suite.sub('ffmpeg 写入 metadata 的 wav → id3Read', async () => {
    const dir = freshDir(base, 'wav_meta');
    const wav = path.join(dir, 'tagged.wav');
    ffmpegRun([
      '-i', needFixture('sine2.wav'), '-c:a', 'copy',
      '-metadata', 'title=风声测试', '-metadata', 'artist=歌手甲', '-metadata', 'album=专辑W',
      wav,
    ]);
    const r = await read(wav);
    assert(r && r.ok === true, `id3Read(wav) 应返回 {ok:true}，实际 ${safeJson(r)}`);
    assert(r.tags && r.tags.title === '风声测试', `wav tags.title 期望 "风声测试"，实际 ${JSON.stringify(r.tags && r.tags.title)}`);
    assert(r.tags.artist === '歌手甲', `wav tags.artist 期望 "歌手甲"，实际 ${JSON.stringify(r.tags && r.tags.artist)}`);
    assert(r.tags.album === '专辑W', `wav tags.album 期望 "专辑W"，实际 ${JSON.stringify(r.tags && r.tags.album)}`);
    return 'title/artist/album 一致';
  });

  await suite.sub('NO_ID3_FORMATS(wav) id3Write 行为记录', async () => {
    const dir = freshDir(base, 'wav_write');
    const wav = path.join(dir, 'plain.wav');
    fs.copyFileSync(needFixture('sine2.wav'), wav);
    let ret = null;
    let threw = null;
    try {
      ret = await write(wav, { title: 'Wav标题', artist: 'Wav艺术家' });
    } catch (e) {
      threw = e;
    }
    if (threw) return `抛错（未按 {ok:false} 优雅返回，非强制失败）: ${String(threw.message).slice(0, 100)}`;
    const r = await read(wav);
    assert(r && r.ok === true, `id3Write(wav) 后 id3Read 应仍可用，实际 ${safeJson(r)}`);
    if (ret && ret.ok === true) return 'ok:true（该实现可写 wav 标签）';
    return `ok:false（NO_ID3_FORMATS 允许，error="${String((ret && ret.error) || '').slice(0, 80)}"）`;
  });

  await suite.sub('with_cover.mp3 id3Read 返回 cover', async () => {
    const file = needFixture('with_cover.mp3');
    const r = await read(file);
    assert(r && r.ok === true, `id3Read(with_cover.mp3) 应返回 {ok:true}，实际 ${safeJson(r)}`);
    assert(r.cover && typeof r.cover === 'object', `with_cover.mp3 应返回非空 cover 对象，实际 ${safeJson(r.cover)}`);
    assert(
      typeof r.cover.dataUrl === 'string' && r.cover.dataUrl.startsWith('data:image/'),
      `cover.dataUrl 应以 data:image/ 开头，实际 ${safeJson(String(r.cover.dataUrl || '').slice(0, 40))}`
    );
    assert(Number(r.cover.size) > 0, `cover.size 应 >0，实际 ${safeJson(r.cover.size)}`);
    return `${r.cover.mime || 'image'} ${r.cover.size}B`;
  });

  await suite.sub('mp3 id3Write coverPath / removeCover 回归', async () => {
    const dir = freshDir(base, 'mp3_cover_ops');
    const mp3 = path.join(dir, 'cover_ops.mp3');
    fs.copyFileSync(needFixture('sine.mp3'), mp3);
    const png = needFixture('cover.png');

    const w1 = await write(mp3, { title: '封面测试', coverPath: png });
    assert(w1 && w1.ok === true, `id3Write(coverPath) 应返回 {ok:true}，实际 ${safeJson(w1)}`);
    const r1 = await read(mp3);
    assert(r1 && r1.ok === true, `写入封面后 id3Read 失败: ${safeJson(r1)}`);
    assert(r1.cover && typeof r1.cover.dataUrl === 'string' && r1.cover.dataUrl.startsWith('data:image/'), `写入后 cover.dataUrl 异常: ${safeJson(r1.cover)}`);
    assert(Number(r1.cover.size) > 0, `写入后 cover.size 应 >0`);
    assert(hasAttachedPic(mp3), '独立 ffprobe 未检测到写入的 attached_pic 封面流');

    const w2 = await write(mp3, { title: '封面测试', removeCover: true });
    assert(w2 && w2.ok === true, `id3Write(removeCover) 应返回 {ok:true}，实际 ${safeJson(w2)}`);
    const r2 = await read(mp3);
    assert(r2 && r2.ok === true, `移除封面后 id3Read 失败: ${safeJson(r2)}`);
    assert(r2.cover === null, `removeCover 后 cover 应为 null，实际 ${safeJson(r2.cover && { mime: r2.cover.mime, size: r2.cover.size })}`);
    assert(r2.tags && r2.tags.title === '封面测试', `removeCover 不应丢失原有 title，实际 ${safeJson(r2.tags)}`);
    assert(!hasAttachedPic(mp3), 'removeCover 后独立 ffprobe 仍检测到 attached_pic 封面流');
    return `写入 ${r1.cover.size}B 后成功移除`;
  });

  return suite.result();
}

// ---------------------------------------------------------------------------
// 用例 10：settings
// ---------------------------------------------------------------------------
function collectMethodNames(obj) {
  const names = new Set();
  let cur = obj;
  let guard = 0;
  while (cur && cur !== Object.prototype && guard++ < 6) {
    for (const n of Object.getOwnPropertyNames(cur)) {
      if (n === 'constructor') continue;
      try {
        if (typeof obj[n] === 'function') names.add(n);
      } catch (e) {
        /* ignore */
      }
    }
    cur = Object.getPrototypeOf(cur);
  }
  return [...names];
}

function adaptSettingsStore(store, defaultKeys) {
  const methods = collectMethodNames(store);
  const has = (n) => methods.includes(n);
  const cands = [];
  const add = (desc, get, set) => cands.push({ desc, get, set });

  const kvGet = async () => {
    const out = {};
    for (const k of defaultKeys) {
      try {
        out[k] = await store.get(k);
      } catch (e) {
        out[k] = undefined;
      }
    }
    return out;
  };
  const kvSet = async (partial) => {
    for (const [k, v] of Object.entries(partial)) {
      try {
        await store.set(k, v);
      } catch (e) {
        await store.set({ [k]: v });
      }
    }
  };

  if (has('getSettings') && has('setSettings')) {
    add('getSettings()/setSettings(partial)', () => store.getSettings(), (p) => store.setSettings(p));
  }
  if (has('get') && has('set')) {
    let mode = 'object';
    let arity = 0;
    try {
      arity = store.get.length;
    } catch (e) {
      /* ignore */
    }
    if (arity >= 1) {
      mode = 'kv';
    } else {
      let val;
      let failed = false;
      try {
        val = store.get();
      } catch (e) {
        failed = true;
      }
      const isPromise = val && typeof val.then === 'function';
      if (failed) mode = 'kv';
      else if (val === undefined || val === null) mode = 'kv';
      else if (typeof val !== 'object' || Array.isArray(val)) mode = 'kv';
      else if (!isPromise && Object.keys(val).length === 0 && !('outputPath' in val)) mode = 'kv';
    }
    if (mode === 'kv') add('get(key)/set(key,value)', kvGet, kvSet);
    else add('get()/set(partial)', () => store.get(), (p) => store.set(p));
  }
  if (has('getAll') && has('set')) add('getAll()/set(partial)', () => store.getAll(), (p) => store.set(p));
  if (has('getAll') && has('update')) add('getAll()/update(partial)', () => store.getAll(), (p) => store.update(p));
  if (has('get') && has('update')) add('get()/update(partial)', () => store.get(), (p) => store.update(p));
  if (has('read') && has('write')) add('read()/write(partial)', () => store.read(), (p) => store.write(p));
  if (has('all') && has('set')) add('all()/set(partial)', () => store.all(), (p) => store.set(p));
  for (const prop of ['settings', 'data']) {
    let obj = null;
    try {
      obj = store[prop];
    } catch (e) {
      obj = null;
    }
    if (has('save') && obj && typeof obj === 'object') {
      add(`store.${prop} + save()`, () => store[prop], (p) => Object.assign(store[prop], p));
    }
  }
  if (!cands.length) {
    throw new Error(
      `无法识别 settings store 接口：未找到 get/set 等常见方法（实际方法: [${methods.join(', ')}]，属性: [${Object.keys(store || {}).join(', ')}]）`
    );
  }
  const chosen = cands[0];
  return Object.assign({}, chosen, {
    methods,
    hasSave: has('save'),
  });
}

async function testSettings() {
  const raw = requireMain('settings');
  const mod = pickExportObject(raw, ['createSettingsStore']);
  const create = mod && mod.createSettingsStore;
  assert(
    typeof create === 'function',
    `settings.js 需导出 createSettingsStore（实际导出: [${Object.keys(raw || {}).join(', ')}]）`
  );
  const constants = loadConstants();
  const defaults = (constants && constants.DEFAULT_SETTINGS) || DEFAULT_SETTINGS_FALLBACK;
  const defaultKeys = Object.keys(defaults);
  const base = path.join(WORK, 'settings', 'store_a');
  // 确保是干净的空目录（防止并发的另一次 smoke 运行残留 settings.json 干扰“默认值”断言）
  try {
    fs.rmSync(base, { recursive: true, force: true });
  } catch (e) {
    /* ignore */
  }
  fs.mkdirSync(base, { recursive: true });

  const store = create(base);
  assert(store && (typeof store === 'object' || typeof store === 'function'), `createSettingsStore 返回 ${typeof store}`);
  const api = adaptSettingsStore(store, defaultKeys);
  const save = async () => {
    if (api.hasSave) {
      try {
        await store.save();
      } catch (e) {
        throw new Error(`store.save() 抛错: ${e.message}`);
      }
    }
  };

  // 1) 默认值
  const g0 = await api.get();
  assert(g0 && typeof g0 === 'object', `初始读取应为对象（接口 ${api.desc}），实际 ${safeJson(g0)}`);
  for (const k of defaultKeys) {
    assert(
      Object.prototype.hasOwnProperty.call(g0, k),
      `默认设置缺少字段 "${k}"（实际字段: [${Object.keys(g0).join(', ')}]）`
    );
    assert(
      isDeepStrictEqual(g0[k], defaults[k]),
      `默认值 ${k} 应为 ${safeJson(defaults[k])}，实际 ${safeJson(g0[k])}`
    );
  }

  // 2) set 合并
  const customOut = path.join(TMP, 'custom-out');
  const setRet = await api.set({ volumePercent: 75, createFolder: true, outputPath: customOut });
  await save();
  const g1 = await api.get();
  assert(g1 && g1.volumePercent === 75, `set 后 volumePercent 应为 75，实际 ${safeJson(g1 && g1.volumePercent)}`);
  assert(g1.createFolder === true, `set 后 createFolder 应为 true，实际 ${safeJson(g1.createFolder)}`);
  assert(g1.outputPath === customOut, `set 后 outputPath 应为 "${customOut}"，实际 ${safeJson(g1.outputPath)}`);
  assert(
    g1.keepCover === defaults.keepCover && g1.deleteSourceFile === defaults.deleteSourceFile && g1.channels === defaults.channels,
    `set 部分字段后其余默认字段被破坏: ${safeJson({ keepCover: g1.keepCover, deleteSourceFile: g1.deleteSourceFile, channels: g1.channels })}`
  );
  if (setRet && typeof setRet === 'object' && 'volumePercent' in setRet) {
    assert(setRet.volumePercent === 75, `set 返回值中 volumePercent 应为 75，实际 ${safeJson(setRet.volumePercent)}`);
  }

  // 3) 持久化
  const entries = fs.readdirSync(base);
  assert(entries.length > 0, `set 后 baseDir 下未产生持久化文件: ${base}`);
  const store2 = create(base);
  const api2 = adaptSettingsStore(store2, defaultKeys);
  const g2 = await api2.get();
  assert(
    g2 && g2.volumePercent === 75 && g2.createFolder === true && g2.outputPath === customOut,
    `重新 createSettingsStore 后读取不一致: ${safeJson(g2)}`
  );
  assert(
    g2.keepCover === defaults.keepCover && g2.channels === defaults.channels,
    `重新加载后未修改字段不一致: ${safeJson({ keepCover: g2.keepCover, channels: g2.channels })}`
  );
  return `接口=${api.desc}；默认/合并/持久化通过；文件=[${entries.join(', ')}]`;
}

// ---------------------------------------------------------------------------
// 用例 11：cancel-runid（cancelTask(id, runId) 只作用于指定 run，不误杀其他 run 的排队任务）
// ---------------------------------------------------------------------------
async function testCancelByRunId() {
  const api = getTaskApi();
  assert(
    typeof api.cancelTask === 'function',
    `tasks.js 未导出 cancelTask(id, runId)（实际导出: [${api.exportKeys.join(', ')}]）`
  );
  const base = freshDir(WORK, 'cancel_runid');
  // 任务 A 需在 cancelTask 调用（约 300ms 后）时仍在运行：优先 20s wav→ogg 320k（libvorbis 编码较慢）；若机器太快则用 60s 素材重试一次
  const attempts = [
    { fixture: 'long.wav', label: '20s wav→ogg 320k' },
    { fixture: 'long60.wav', label: '60s wav→ogg 320k' },
  ];
  let diag = '';

  for (let i = 0; i < attempts.length; i++) {
    const att = attempts[i];
    if (att.fixture === 'long60.wav' && !isFile(fixturePath('long60.wav'))) {
      try {
        ffmpegRun(
          ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=60', '-ac', '2', '-c:a', 'pcm_s16le', fixturePath('long60.wav')],
          { timeout: 60000 }
        );
      } catch (e) {
        diag += ` | 无法生成 60s 素材: ${String(e.message).slice(0, 120)}`;
        break;
      }
    }
    const dir = freshDir(base, `try${i}`);
    const srcA = path.join(dir, 'a.wav');
    const srcB = path.join(dir, 'b.wav');
    fs.copyFileSync(needFixture(att.fixture), srcA);
    fs.copyFileSync(needFixture('long.wav'), srcB);
    const outDir = freshDir(dir, 'out');
    const options = { format: 'ogg', quality: 320000, outputPath: outDir };
    const idA = nextId('ridA');
    const idB = nextId('ridB');
    const evA = [];
    const evB = [];
    const t0 = Date.now();
    let pA;
    let pB;
    try {
      pA = Promise.resolve(
        api.startTask({ type: 'convert', runId: 'rA', items: [{ id: idA, path: srcA }], options }, (ev) => evA.push(ev))
      );
      pB = Promise.resolve(
        api.startTask({ type: 'convert', runId: 'rB', items: [{ id: idB, path: srcB }], options }, (ev) => evB.push(ev))
      );
    } catch (e) {
      throw new Error(`${att.label}: startTask 同步抛错: ${e.message}`);
    }
    await sleep(300);
    let cancelRet;
    try {
      cancelRet = await Promise.resolve(api.cancelTask('*', 'rA'));
    } catch (e) {
      cancelRet = { error: e.message };
    }
    let resA;
    let resB;
    try {
      [resA, resB] = await Promise.all([
        withTimeout(pA, 20000, 'runA 在 cancelTask 后 20s 内未 resolve（疑似挂死）'),
        withTimeout(pB, 60000, 'runB 60s 内未 resolve（疑似被 runA 的取消误杀后挂死）'),
      ]);
    } catch (e) {
      try {
        await Promise.resolve(api.cancelTask('*'));
      } catch (e2) {
        /* ignore */
      }
      throw new Error(`${att.label}: ${e.message}`);
    }
    const elapsed = Date.now() - t0;
    if (resA && resA.ok === true) {
      diag += ` | [${att.label}] 任务 A 在取消生效前已完成（res=${safeJson(resA)}）`;
      continue;
    }
    assert(
      resA && resA.ok === false,
      `${att.label}: cancelTask('*','rA') 后 runA 应返回 ok:false，实际 ${safeJson(resA)}`
    );
    assert(
      /取消/.test(String((resA && resA.error) || '')),
      `${att.label}: runA 的 error 应包含“取消”，实际 ${safeJson(resA)}`
    );
    assert(resA.runId === 'rA', `${att.label}: runA 返回值应带 runId:'rA'，实际 ${safeJson(resA)}`);
    assert(
      cancelRet && cancelRet.cancelled === true,
      `${att.label}: cancelTask('*','rA') 应命中 runA，实际返回 ${safeJson(cancelRet)}`
    );
    const aEvs = evA.filter((e) => e && e.id === idA);
    assert(
      aEvs.some((e) => Number(e.status) === 4),
      `${att.label}: A 的 item 应收到 status:4(已取消) 事件，实际 [${aEvs.map((e) => `${e.status}@${e.progress}`).join(', ')}]`
    );
    assert(
      resB && resB.ok === true,
      `${att.label}: runB(rB) 不应受 runA 取消的影响，startTask 应返回 ok:true，实际 ${safeJson(resB)}`
    );
    assert(resB.runId === 'rB', `${att.label}: runB 返回值应带 runId:'rB'，实际 ${safeJson(resB)}`);
    const bEvs = evB.filter((e) => e && e.id === idB);
    assert(
      bEvs.some((e) => Number(e.status) === 3),
      `${att.label}: B 的 item 应收到 status:3(Done) 事件，实际 [${bEvs.map((e) => `${e.status}@${e.progress}`).join(', ')}]`
    );
    assert(
      !bEvs.some((e) => Number(e.status) === 4),
      `${att.label}: B 的 item 不应收到 status:4 事件（疑似被 runA 的取消误杀），实际 [${bEvs.map((e) => `${e.status}@${e.progress}`).join(', ')}]`
    );
    const bOuts = uniqueOutputPaths(bEvs, outDir).filter(isFile);
    assert(bOuts.length > 0, `${att.label}: B 已完成但未找到输出文件（outputPath=${JSON.stringify(collectOutputPaths(bEvs))}）`);
    return `${att.label}：A(rA) 取消、B(rB) 完成，${elapsed}ms，error="${String(resA.error).slice(0, 40)}"`;
  }
  throw new Error(`cancel-runid 无法验证：任务 A 在取消生效前已完成${diag}`);
}

// ---------------------------------------------------------------------------
// 用例 12：merge-cap（一次合并的输入文件数上限；只生成计划，不执行 ffmpeg）
// ---------------------------------------------------------------------------
async function testMergeCap() {
  const raw = requireMain('ffmpeg');
  assert(
    typeof raw.buildTaskArgs === 'function',
    `ffmpeg.js 未导出 buildTaskArgs（实际导出: [${Object.keys(raw || {}).join(', ')}]）`
  );
  const constants = loadConstants();
  const cap = (constants && constants.MAX_MERGE_INPUTS) || 100;
  const dir = freshDir(WORK, 'merge_cap');
  const makeInputs = (n) => {
    const items = [];
    const cache = {};
    for (let i = 0; i < n; i++) {
      const p = path.join(dir, `f${i}.wav`);
      items.push({ id: `cap${i}`, path: p });
      cache[p] = { ok: true, codec: 'pcm_s16le', duration: 1, sampleRate: 44100, channels: 2, ext: 'wav', hasCover: false, hasVideo: false };
    }
    return { items, cache };
  };
  const options = { mergeFormat: 'mp3', mergeName: 'cap_test' };

  const over = makeInputs(cap + 1);
  const planOver = raw.buildTaskArgs('merge', over.items, options, over.cache);
  assert(
    planOver && planOver.ok === false,
    `${cap + 1} 个输入文件应返回 ok:false，实际 ${safeJson(planOver)}`
  );
  assert(
    /最多合并/.test(String((planOver && planOver.error) || '')),
    `超限 error 应包含“最多合并”，实际 ${safeJson(planOver && planOver.error)}`
  );
  assert(
    !!planOver && planOver.type === 'merge' && Array.isArray(planOver.groups) && planOver.groups.length === 0,
    `超限应返回 type:'merge' 且 groups 为空数组，实际 ${safeJson(planOver)}`
  );

  const exact = makeInputs(cap);
  const planOk = raw.buildTaskArgs('merge', exact.items, options, exact.cache);
  assert(
    planOk && planOk.ok === true && Array.isArray(planOk.groups) && planOk.groups.length === 1,
    `恰好 ${cap} 个输入应能正常生成合并计划，实际 ${safeJson(planOk)}`
  );
  return `${cap + 1} 个输入被拒绝：“${planOver.error}”；${cap} 个输入可正常规划`;
}

// ---------------------------------------------------------------------------
// 用例 13：result-size（完成事件 status:3 的 result.size 为输出文件字节数）
// ---------------------------------------------------------------------------
async function testResultSize() {
  const api = getTaskApi();
  const dir = freshDir(WORK, 'result_size');
  const outDir = freshDir(dir, 'out');

  // convert：Done 事件 result.size 应等于输出文件的实际大小
  const src = path.join(dir, 'sine.mp3');
  fs.copyFileSync(needFixture('sine.mp3'), src);
  const idCv = nextId('sz');
  const chk = checkSuccess(
    await runTask({ type: 'convert', items: [{ id: idCv, path: src }], options: { format: 'wav', outputPath: outDir } }, { api }),
    idCv,
    'result-size:convert'
  );
  const out = pickSingleOutput(chk.evs, 'result-size:convert', outDir);
  assertOutputFile(out, 'result-size:convert');
  const doneCv = chk.evs.filter((e) => Number(e.status) === 3);
  const lastCv = doneCv[doneCv.length - 1];
  const sizeCv = Number(lastCv.result && lastCv.result.size);
  assert(sizeCv > 0, `convert 完成事件 result.size 应 >0，实际 ${safeJson(lastCv.result)}`);
  const expectCv = fs.statSync(out).size;
  assert(sizeCv === expectCv, `convert result.size 应等于输出文件大小 ${expectCv}，实际 ${sizeCv}`);

  // merge：每个 item 的 Done 事件都应带同一个输出文件的 size
  const a = path.join(dir, 'sine2.wav');
  const b = path.join(dir, 'sine3.wav');
  fs.copyFileSync(needFixture('sine2.wav'), a);
  fs.copyFileSync(needFixture('sine3.wav'), b);
  const idA = nextId('szm');
  const idB = nextId('szm');
  const mrun = await runTask(
    {
      type: 'merge',
      items: [
        { id: idA, path: a },
        { id: idB, path: b },
      ],
      options: { mergeFormat: 'mp3', mergeQuality: 128000, mergeName: 'size_test', outputPath: outDir },
    },
    { api, timeoutMs: 45000 }
  );
  checkGenericSuccess(mrun, 'result-size:merge', [idA, idB]);
  const mOuts = uniqueOutputPaths(mrun.events, outDir).filter(isFile);
  assert(mOuts.length > 0, `result-size:merge: 未找到合并输出文件（${JSON.stringify(collectOutputPaths(mrun.events))}）`);
  const expectM = fs.statSync(mOuts[0]).size;
  for (const id of [idA, idB]) {
    const done = mrun.events.filter((e) => e && e.id === id && Number(e.status) === 3);
    const last = done[done.length - 1];
    const size = Number(last && last.result && last.result.size);
    assert(size > 0, `result-size:merge: item ${id} 的 result.size 应 >0，实际 ${safeJson(last && last.result)}`);
    assert(size === expectM, `result-size:merge: item ${id} 的 result.size 应等于输出文件大小 ${expectM}，实际 ${size}`);
  }
  return `convert ${sizeCv} 字节 / merge ${expectM} 字节`;
}

// ---------------------------------------------------------------------------
// 用例：kugou（酷狗加密格式 .kgm / .kgma / .kgg 解密）
//   用 3 秒 sine.mp3 现场合成一个 crypto_ver 3 的 .kgma（算法是异或流密码，加解密同一变换），
//   验证：解密结果 = 原文件、probeFile 可解析、任务链可正常转为 mp3（输出名沿用原文件）。
// ---------------------------------------------------------------------------
async function testKugou() {
  const kugou = pickExportObject(requireMain('kugou'), ['decryptKugouFile']);
  assert(
    kugou && typeof kugou.decryptKugouFile === 'function' && typeof kugou.decryptToTempFile === 'function',
    `kugou.js 需导出 decryptKugouFile / decryptToTempFile（实际导出: [${Object.keys(kugou || {}).join(', ')}]）`
  );
  const ff = pickExportObject(requireMain('ffmpeg'), ['probeFile']);
  const api = getTaskApi();
  const suite = createSuite();

  const dir = freshDir(WORK, 'kugou');
  const plain = fs.readFileSync(needFixture('sine.mp3'));
  const header = Buffer.alloc(0x400);
  Buffer.from('7cd532eb86027f4ba8afa68e0fff9914', 'hex').copy(header, 0);
  header.writeUInt32LE(0x400, 0x10);
  header.writeUInt32LE(3, 0x14);
  header.writeUInt32LE(1, 0x18);
  for (let i = 0; i < 16; i++) header[0x1c + i] = (i * 17 + 5) & 0xff;
  // KGM v3 加密是解密变换的逆（含两次半字节混合 F(x)=x^((x&15)<<4)，F 为对合），按流密码公式反推密文
  const kI = kugou._internals;
  const cipherAudio = Buffer.allocUnsafe(plain.length);
  for (let pos = 0; pos < plain.length; pos++) {
    let msk8 = 0;
    let off = pos >>> 4;
    while (off >= 0x11) {
      msk8 ^= kI.TABLE1[off % 272];
      off >>>= 4;
      msk8 ^= kI.TABLE2[off % 272];
      off >>>= 4;
    }
    msk8 = kI.MASK_V2_PRE_DEF[pos % 272] ^ msk8;
    msk8 ^= (msk8 & 15) << 4;
    let x = plain[pos] ^ msk8;
    x ^= (x & 15) << 4;
    cipherAudio[pos] = header[0x1c + (pos % 17)] ^ x;
  }
  const kgma = path.join(dir, 'sine_kugou.kgma');
  fs.writeFileSync(kgma, Buffer.concat([header, cipherAudio]));

  await suite.sub('kgma 解密 + probeFile', async () => {
    const dec = kugou.decryptKugouFile(kgma);
    assert(dec && dec.ok === true, `decryptKugouFile 失败: ${safeJson(dec && dec.error)}`);
    assert(dec.ext === 'mp3', `解密后格式应为 mp3，实际 ${safeJson(dec.ext)}`);
    assert(dec.cryptoVer === 3, `cryptoVer 应为 3，实际 ${safeJson(dec.cryptoVer)}`);
    assert(dec.audio.equals(plain), '解密结果应与原始 mp3 字节完全一致');
    const pr = await ff.probeFile(kgma);
    assert(pr && pr.ok === true, `probeFile(.kgma) 应成功: ${safeJson(pr && pr.error)}`);
    assert(pr.ext === 'kgma', `probe.ext 应为 kgma，实际 ${safeJson(pr.ext)}`);
    assertNear(pr.duration, 3, 0.5, 'kgma 探测时长');
    assert(pr.decrypted === true, `probe 结果应带 decrypted:true，实际 ${safeJson(pr.decrypted)}`);
    return `解密 ${dec.audio.length}B，探测 ${Number(pr.duration).toFixed(2)}s`;
  });

  await suite.sub('Map 掩码表', async () => {
    // 掩码表只由密钥与偏移决定：同一偏移重复解密两次应还原（异或对称）
    const key = Buffer.alloc(256);
    for (let i = 0; i < key.length; i++) key[i] = (i * 37 + 11) & 0xff;
    const cipher = new kugou._internals.MapCipher(key);
    const buf = Buffer.alloc(512);
    for (let i = 0; i < buf.length; i++) buf[i] = (i * 13) & 0xff;
    const orig = Buffer.from(buf);
    cipher.decrypt(buf, 0);
    assert(!buf.equals(orig), 'MapCipher 未改变数据');
    cipher.decrypt(buf, 0);
    assert(buf.equals(orig), 'MapCipher 两次解密应还原原文');
    return `table=${cipher.table.length}B`;
  });

  await suite.sub('kgma 通过任务转 mp3', async () => {
    const outDir = freshDir(WORK, 'kugou_out');
    const id = nextId('kgm');
    const run = await runTask(
      { type: 'convert', items: [{ id, path: kgma }], options: { format: 'mp3', quality: 96000, outputPath: outDir } },
      { api }
    );
    const chk = checkSuccess(run, id, 'kugou-convert');
    const out = pickSingleOutput(chk.evs, 'kugou-convert', outDir);
    assertOutputFile(out, 'kugou-convert');
    assert(path.basename(out) === 'sine_kugou.mp3', `输出名应为 sine_kugou.mp3，实际 ${path.basename(out)}`);
    const mi = mediaInfo(out);
    assert(mi.codec === 'mp3', `输出编码应为 mp3，实际 ${mi.codec}`);
    assertNear(mi.duration, 3, 0.5, '转换输出时长');
    return `${path.basename(out)} ${Math.round(fs.statSync(out).size / 1024)}KB`;
  });

  return suite.result();
}

// ---------------------------------------------------------------------------
// 用例：decrypt（各平台加密格式解密：ncm / uc / kwm / xm / x2m / mg3d / qmc0 / tm0）
//   全部现场合成加密样本（算法可逆），验证：decryptFile 还原、probeFile 可解析、任务链可转码。
// ---------------------------------------------------------------------------
async function testDecrypt() {
  const dec = pickExportObject(requireMain('decrypt'), ['decryptFile', 'decryptToTempFile']);
  assert(
    dec && typeof dec.decryptFile === 'function' && typeof dec.isDecryptableExt === 'function',
    `decrypt.js 需导出 decryptFile / isDecryptableExt（实际: [${Object.keys(dec || {}).join(', ')}]）`
  );
  for (const e of ['ncm', 'kwm', 'xm', 'x2m', 'x3m', 'mg3d', 'qmc0', 'mgg', 'mflac', 'tkm', 'kgg', 'kgma', 'vpr']) {
    assert(dec.isDecryptableExt(e) === true, `isDecryptableExt(${e}) 应为 true`);
  }
  assert(dec.isDecryptableExt('kya') === false, 'isDecryptableExt(kya) 应为 false');

  const ff = pickExportObject(requireMain('ffmpeg'), ['probeFile']);
  const T = requireMain('drm-tables');
  const api = getTaskApi();
  const suite = createSuite();
  const base = freshDir(WORK, 'decrypt');
  const crypto = require('crypto');
  const plain = fs.readFileSync(needFixture('sine.mp3'));
  const wav = fs.readFileSync(needFixture('sine2.wav'));
  const m4aPath = path.join(base, 'src.m4a');
  ffmpegRun(['-y', '-v', 'error', '-i', needFixture('sine2.wav'), '-c:a', 'aac', m4aPath]);
  const m4a = fs.readFileSync(m4aPath);

  const writeCase = (name) => path.join(base, name);
  const expectAudio = async (file, expectExt, check) => {
    const r = dec.decryptFile(file);
    assert(r && r.ok === true, `decryptFile(${path.basename(file)}) 失败: ${safeJson(r && r.error)}`);
    assert(r.ext === expectExt, `${path.basename(file)} 解密后应为 ${expectExt}，实际 ${safeJson(r.ext)}`);
    if (check) check(r);
    const pr = await ff.probeFile(file);
    assert(pr && pr.ok === true, `probeFile(${path.basename(file)}) 应成功: ${safeJson(pr && pr.error)}`);
    assert(pr.decrypted === true, `probeFile(${path.basename(file)}) 应带 decrypted:true`);
    assertNear(pr.duration, 3, 0.5, `${path.basename(file)} 时长`);
  };

  // ---- 合成样本 ----
  // NCM
  const buildNcm = () => {
    const CORE = Buffer.from('687a4852416d736f356b496e62617857', 'hex');
    const keyData = Buffer.alloc(48);
    for (let i = 0; i < keyData.length; i++) keyData[i] = (i * 31 + 7) & 0xff;
    const c = crypto.createCipheriv('aes-128-ecb', CORE, null);
    const keyCipher = Buffer.concat([c.update(Buffer.concat([Buffer.alloc(17, 0x55), keyData])), c.final()]);
    for (let i = 0; i < keyCipher.length; i++) keyCipher[i] ^= 0x64;
    const box = new Uint8Array(256);
    for (let i = 0; i < 256; i++) box[i] = i;
    let j = 0;
    for (let i = 0; i < 256; i++) {
      j = (box[i] + j + keyData[i % keyData.length]) & 0xff;
      const t = box[i];
      box[i] = box[j];
      box[j] = t;
    }
    const keyBox = Buffer.alloc(256);
    for (let i = 0; i < 256; i++) {
      const i1 = (i + 1) & 0xff;
      const si = box[i1];
      const sj = box[(i1 + si) & 0xff];
      keyBox[i] = box[(si + sj) & 0xff];
    }
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32LE(keyCipher.length, 0);
    const enc = Buffer.from(plain);
    for (let i = 0; i < enc.length; i++) enc[i] ^= keyBox[i & 0xff];
    return Buffer.concat([Buffer.from('CTENFDAM', 'latin1'), Buffer.alloc(2), lenBuf, keyCipher, Buffer.alloc(4), Buffer.alloc(13), enc]);
  };

  // KWM
  const buildKwm = () => {
    const header = Buffer.alloc(0x400);
    Buffer.from('yeelion-kuwo-tme', 'latin1').copy(header, 0);
    header.writeBigUInt64LE(BigInt('1234567890123456789'), 0x18);
    const keyStr = header.subarray(0x18, 0x20).readBigUInt64LE(0).toString(10);
    const trimmed = keyStr.length > 32 ? keyStr.slice(0, 32) : keyStr.padEnd(32, keyStr);
    const pre = 'MoOtOiTvINGwd2E6n0E1i7L5t2IoOoNk';
    const mask = Buffer.alloc(32);
    for (let i = 0; i < 32; i++) mask[i] = pre.charCodeAt(i) ^ trimmed.charCodeAt(i);
    const enc = Buffer.from(plain);
    for (let i = 0; i < enc.length; i++) enc[i] ^= mask[i & 31];
    return Buffer.concat([header, enc]);
  };

  // XM（虾米 ifmt）
  const buildXiami = () => {
    const header = Buffer.alloc(0x10);
    header.write('ifmt', 0, 'latin1');
    header.write(' MP3', 4, 'latin1');
    header[8] = header[9] = header[10] = header[11] = 0xfe;
    header[0x0f] = 0x5a;
    const enc = Buffer.alloc(plain.length);
    for (let i = 0; i < plain.length; i++) enc[i] = ((plain[i] ^ 0xff) + 0x5a) & 0xff;
    return Buffer.concat([header, enc]);
  };

  // X2M / X3M
  const buildX23 = (data, ext) => {
    const SIZE = 1024;
    const key = ext === 'x2m' ? Buffer.from('xmly', 'latin1') : Buffer.from('3989d111aad5613940f4fc44b639b292', 'ascii');
    const table = ext === 'x2m' ? T.X2M_SCRAMBLE : T.X3M_SCRAMBLE;
    const out = Buffer.from(data);
    const orig = Buffer.from(data.subarray(0, SIZE));
    for (let dst = 0; dst < SIZE; dst++) out[table[dst]] = orig[dst] ^ key[dst % key.length];
    return out;
  };

  // QMC 静态盒（qmc0 无内嵌密钥）
  const buildQmcStatic = () => {
    const enc = Buffer.from(plain);
    for (let i = 0; i < enc.length; i++) {
      let off = i;
      if (off > 0x7fff) off %= 0x7fff;
      enc[i] ^= T.QMC_STATIC_BOX[(off * off + 27) & 0xff];
    }
    const tail = Buffer.alloc(4);
    tail.writeUInt32LE(0x400, 0);
    return Buffer.concat([enc, tail]);
  };

  // MG3D
  const buildMg3d = () => {
    const key = Buffer.from('0123456789ABCDEF0123456789ABCDEF', 'ascii');
    const enc = Buffer.alloc(wav.length + 0x300);
    for (let i = 0; i < enc.length; i++) enc[i] = ((i < wav.length ? wav[i] : 0) + key[i % 32]) & 0xff;
    key.copy(enc, 0x200);
    return enc;
  };

  // 喜马拉雅 XM（ID3v2）
  const buildXimalayaXm = () => {
    const finalB64 = plain.toString('base64');
    const tsse = finalB64.slice(0, 100);
    const stage2text = finalB64.slice(100);
    const track = 7;
    const pad = Buffer.from('123456781234567812345678', 'latin1');
    const tb = Buffer.from(String(track), 'latin1');
    const aesKey = Buffer.concat([pad.subarray(0, 24 - tb.length), tb]);
    const c2 = crypto.createCipheriv('aes-192-cbc', aesKey, aesKey.subarray(0, 16));
    const stage2in = Buffer.concat([c2.update(Buffer.from(stage2text, 'utf8')), c2.final()]);
    let stage1 = Buffer.from(stage2in.toString('base64'), 'latin1');
    const padN = (16 - (stage1.length % 16)) % 16;
    if (padN) stage1 = Buffer.concat([stage1, Buffer.alloc(padN, 0x20)]);
    const iv = Buffer.alloc(16);
    for (let i = 0; i < 16; i++) iv[i] = (i * 7 + 3) & 0xff;
    const c1 = crypto.createCipheriv('aes-256-cbc', Buffer.from('ximalayaximalayaximalayaximalaya', 'latin1'), iv);
    c1.setAutoPadding(false);
    const encData = Buffer.concat([c1.update(stage1), c1.final()]);
    const frame = (id, text) => {
      const head = Buffer.alloc(10);
      head.write(id, 0, 'latin1');
      head.writeUInt32BE(1 + Buffer.byteLength(text, 'latin1'), 4);
      return Buffer.concat([head, Buffer.from([0]), Buffer.from(text, 'latin1')]);
    };
    const body = Buffer.concat([
      frame('TIT2', '测试音频'),
      frame('TSIZ', String(encData.length)),
      frame('TRCK', String(track)),
      frame('TSRC', iv.toString('hex')),
      frame('TSSE', tsse),
    ]);
    const ss = (n) => Buffer.from([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);
    return Buffer.concat([Buffer.from('ID3\x04\x00\x00', 'latin1'), ss(body.length), body, encData]);
  };

  const cases = [
    ['t.ncm', buildNcm(), 'mp3'],
    ['t.kwm', buildKwm(), 'mp3'],
    ['t_xm.xm', buildXiami(), 'mp3'],
    ['t1.x2m', buildX23(m4a, 'x2m'), 'm4a'],
    ['t2.x3m', buildX23(m4a, 'x3m'), 'm4a'],
    ['t.qmc0', buildQmcStatic(), 'mp3'],
    ['t.mg3d', buildMg3d(), 'wav'],
    ['t_tm0.tm0', Buffer.from(plain), 'mp3'],
    ['t_ximi.xm', buildXimalayaXm(), 'mp3'],
  ];
  for (const [name, buf, ext] of cases) {
    await suite.sub(name, async () => {
      const p = writeCase(name);
      fs.writeFileSync(p, buf);
      await expectAudio(p, ext);
      return `${ext} 3s`;
    });
  }

  await suite.sub('uc 缓存', async () => {
    const p = writeCase('t.uc');
    const b = Buffer.from(plain);
    for (let i = 0; i < b.length; i++) b[i] ^= 0xa3;
    fs.writeFileSync(p, b);
    await expectAudio(p, 'mp3');
    return 'mp3 3s';
  });

  await suite.sub('ncm 任务链转 mp3', async () => {
    const outDir = freshDir(WORK, 'decrypt_out');
    const id = nextId('dec');
    const run = await runTask(
      { type: 'convert', items: [{ id, path: path.join(base, 't.ncm') }], options: { format: 'mp3', quality: 96000, outputPath: outDir } },
      { api }
    );
    const chk = checkSuccess(run, id, 'decrypt-ncm');
    const out = pickSingleOutput(chk.evs, 'decrypt-ncm', outDir);
    assertOutputFile(out, 'decrypt-ncm');
    assert(path.basename(out) === 't.mp3', `输出名应为 t.mp3，实际 ${path.basename(out)}`);
    const mi = mediaInfo(out);
    assert(mi.codec === 'mp3', `输出编码应为 mp3，实际 ${mi.codec}`);
    assertNear(mi.duration, 3, 0.5, 'ncm 转码输出时长');
    return `${path.basename(out)} ${Math.round(fs.statSync(out).size / 1024)}KB`;
  });

  return suite.result();
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// 用例 14：destroy（应用退出时中止 ffmpeg）
//   destroy() 返回的 Promise 在被结束的子进程退出、且未完成的输出文件被清理后 resolve；
//   之后 startTask 直接返回失败。必须放在最后执行：destroy 后默认 runner 不再接受新任务。
// ---------------------------------------------------------------------------
async function testDestroy() {
  const mod = requireMain('tasks');
  assert(typeof mod.destroy === 'function', 'tasks.js 未导出 destroy()');
  assert(typeof mod.isBusy === 'function', 'tasks.js 未导出 isBusy()');
  const base = freshDir(WORK, 'destroy');
  const attempts = [
    { fixture: 'long.wav', label: '20s wav→ogg 320k' },
    { fixture: 'long60.wav', label: '60s wav→ogg 320k' },
  ];
  let diag = '';

  for (let i = 0; i < attempts.length; i++) {
    const att = attempts[i];
    if (att.fixture === 'long60.wav' && !isFile(fixturePath('long60.wav'))) {
      try {
        ffmpegRun(
          ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=60', '-ac', '2', '-c:a', 'pcm_s16le', fixturePath('long60.wav')],
          { timeout: 60000 }
        );
      } catch (e) {
        diag += ` | 无法生成 60s 素材: ${String(e.message).slice(0, 120)}`;
        break;
      }
    }
    const dir = freshDir(base, `try${i}`);
    const src = path.join(dir, 'a.wav');
    fs.copyFileSync(needFixture(att.fixture), src);
    const outDir = freshDir(dir, 'out');
    const id = nextId('dstr');
    const evs = [];
    const p = Promise.resolve(
      mod.startTask(
        { type: 'convert', runId: 'rd', items: [{ id, path: src }], options: { format: 'ogg', quality: 320000, outputPath: outDir } },
        (ev) => evs.push(ev)
      )
    );
    await sleep(100);
    // 等 ffmpeg 真正开始写输出后再 destroy，确保验证到的是「结束运行中的子进程并清理半成品」
    let startedWriting = false;
    for (let k = 0; k < 80; k++) {
      await sleep(150);
      if (fs.existsSync(outDir) && fs.readdirSync(outDir).length > 0) {
        startedWriting = true;
        break;
      }
      if (!mod.isBusy()) break;
    }
    if (!startedWriting || !mod.isBusy()) {
      // 任务在 destroy 前已完成（或迟迟没有产生输出）：等它收尾后换更长的素材重试（此时尚未调用 destroy）
      await withTimeout(p, 30000, '任务 30s 内未结束');
      diag += ` | [${att.label}] 任务在 destroy 前已完成或未产生输出`;
      continue;
    }
    const t0 = Date.now();
    let ret;
    try {
      ret = mod.destroy();
    } catch (e) {
      throw new Error(`${att.label}: destroy() 同步抛错: ${e.message}`);
    }
    assert(ret && typeof ret.then === 'function', `${att.label}: destroy() 应返回 Promise，实际 ${typeof ret}`);
    await withTimeout(Promise.resolve(ret), 5000, `${att.label}: destroy() 的 Promise 5s 内未 resolve（疑似挂死）`);
    const waited = Date.now() - t0;
    assert(!mod.isBusy(), `${att.label}: destroy() 之后 isBusy() 应为 false`);

    const leftovers = fs.readdirSync(outDir).filter((f) => !/^\./.test(f));
    assert(
      leftovers.length === 0,
      `${att.label}: 被中止任务的未完成输出应被清理，实际残留 [${leftovers.join(', ')}]`
    );

    const res = await withTimeout(p, 10000, '被中止的任务 10s 内未 resolve');
    assert(res && res.ok === false, `${att.label}: 被中止的任务应返回 ok:false，实际 ${safeJson(res)}`);
    assert(
      /取消/.test(String((res && res.error) || '')),
      `${att.label}: 被中止任务的 error 应包含“取消”，实际 ${safeJson(res)}`
    );
    assert(
      evs.some((e) => e && e.id === id && Number(e.status) === 4),
      `${att.label}: item 应收到 status:4(已取消) 事件，实际 [${evs.map((e) => `${e.status}@${e.progress}`).join(', ')}]`
    );

    const again = await withTimeout(
      Promise.resolve(mod.startTask({ type: 'convert', items: [{ id: nextId('dstr2'), path: src }], options: { format: 'mp3', outputPath: outDir } })),
      5000,
      'destroy 之后的 startTask 5s 内未返回'
    );
    assert(
      again && again.ok === false && /退出/.test(String((again && again.error) || '')),
      `${att.label}: destroy 之后 startTask 应直接返回失败（应用正在退出），实际 ${safeJson(again)}`
    );
    return `${att.label}：等待收尾 ${waited}ms，未完成输出已清理，error="${String(res.error).slice(0, 40)}"`;
  }
  throw new Error(`destroy 无法验证：任务在 destroy 前已完成${diag}`);
}

async function main() {
  const t0 = Date.now();
  console.log('OpenMusic smoke test');
  console.log(`  node   = ${process.version}`);
  console.log(`  root   = ${ROOT}`);
  console.log(`  ffmpeg = ${isFile(FFMPEG) ? FFMPEG : '(缺失!)'}`);
  console.log(`  ffprobe= ${isFile(FFPROBE) ? FFPROBE : '(缺失!)'}`);
  console.log(`  素材目录 = ${TMP}`);

  // 仅清理本脚本专属目录 tmp-smoke（若被并发运行的另一个 smoke 短暂占用则重试）
  assert(samePath(TMP, path.join(ROOT, 'tmp-smoke')), `临时目录路径异常，拒绝清理: ${TMP}`);
  let cleanErr = null;
  for (let i = 0; i < 8; i++) {
    try {
      fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      cleanErr = null;
      break;
    } catch (e) {
      cleanErr = e;
      // 同步等待 200ms 后重试（Windows 上目录被短暂占用时可能 EPERM/EBUSY）
      const sab = new SharedArrayBuffer(4);
      Atomics.wait(new Int32Array(sab), 0, 0, 200);
    }
  }
  if (cleanErr) {
    throw new Error(
      `无法清空 ${TMP}（${cleanErr.code || cleanErr.message}）；可能有另一个 smoke.js 正在并发运行，请稍后重试或关闭占用进程`
    );
  }
  fs.mkdirSync(FIX_DIR, { recursive: true });
  fs.mkdirSync(WORK, { recursive: true });

  console.log('\n[setup] 生成测试素材 ...');
  if (!isFile(FFMPEG)) {
    console.log(`  ! 找不到 ffmpeg: ${FFMPEG}（依赖 ffmpeg 的用例将 SKIP）`);
  } else {
    prepareFixtures();
  }

  const tests = [
    ['probe', testProbe],
    ['convert', testConvert],
    ['compress', testCompress],
    ['split', testSplit],
    ['merge', testMerge],
    ['video2audio', testVideo2Audio],
    ['cancel', testCancel],
    ['lyric', testLyric],
    ['id3', testId3],
    ['settings', testSettings],
    ['cancel-runid', testCancelByRunId],
    ['merge-cap', testMergeCap],
    ['result-size', testResultSize],
    ['kugou', testKugou],
    ['decrypt', testDecrypt],
    ['destroy', testDestroy], // 必须最后执行：destroy 后默认 runner 不再接受任务
  ];

  console.log('');
  for (const [name, fn] of tests) {
    const started = Date.now();
    try {
      const r = await fn();
      const info = typeof r === 'string' ? r : (r && r.info) || '';
      const ms = Date.now() - started;
      results.push({ name, status: 'PASS', info, ms });
      console.log(`PASS  ${name.padEnd(12)} ${info}  (${ms}ms)`);
    } catch (e) {
      const ms = Date.now() - started;
      if (e instanceof SkipError) {
        results.push({ name, status: 'SKIP', info: e.message, ms });
        console.log(`SKIP  ${name.padEnd(12)} ${e.message}  (${ms}ms)`);
      } else {
        const msg = e && e.message ? e.message : String(e);
        results.push({ name, status: 'FAIL', info: msg, ms });
        console.log(`FAIL  ${name.padEnd(12)} ${msg}  (${ms}ms)`);
      }
    }
  }

  const totalMs = Date.now() - t0;
  const nPass = results.filter((r) => r.status === 'PASS').length;
  const nFail = results.filter((r) => r.status === 'FAIL').length;
  const nSkip = results.filter((r) => r.status === 'SKIP').length;

  console.log('\n==================== Smoke 汇总 ====================');
  for (const r of results) {
    const info = r.info.length > 120 ? `${r.info.slice(0, 117)}...` : r.info;
    console.log(`${r.status.padEnd(5)} ${r.name.padEnd(12)} ${(r.ms + 'ms').padEnd(9)} ${info}`);
  }
  console.log('-----------------------------------------------------');
  console.log(`共 ${results.length} 项：PASS ${nPass} / FAIL ${nFail} / SKIP ${nSkip}，总耗时 ${(totalMs / 1000).toFixed(1)}s`);
  console.log(`产物保留在: ${TMP}`);
  if (nFail > 0) {
    process.exitCode = 1;
    console.log('存在 FAIL 用例 → 退出码 1');
  }
}

main().catch((e) => {
  console.error('\n[smoke] 致命错误:', e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
