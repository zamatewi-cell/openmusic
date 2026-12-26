'use strict';

/**
 * OpenMusic - 任务执行器（纯 Node，不依赖 electron）
 *
 * 支持 type: convert / video2audio / compress / split / merge
 * 导出：
 *   class TaskRunner
 *   runner                    默认单例
 *   startTask(payload, emit)  -> Promise<{ ok, runId, error? }>   emit 可为函数或 { onEvent }；runId 取自 payload.runId，缺省时自动生成
 *   cancelTask(id, runId?)    -> { ok:true, cancelled:boolean }  id 为 '*' 取消全部，否则取消对应项（合并任务任一项即取消整个合并）；
 *                                                             传入 runId 时只作用于该 run（各页面按各自 runId 取消，互不影响）
 *   destroy()                 应用退出时调用：结束所有 ffmpeg 子进程并清空任务，之后的 startTask 直接返回失败
 *
 * 事件（TaskProgress）：
 *   { taskType, id, status:2, progress:0..99 }                         转换中（输入时长已知，按百分比推进）
 *   { taskType, id, status:2, progress:0, indeterminate:true }         输入时长未知：进度不确定，仅在开始时发送一次
 *   { taskType, id, status:3, progress:100, result:{ outputPath, size, outputs? } }   size 为输出文件字节数（split 不带）
 *   { taskType, id, status:4, progress, message, result:{ error } }
 *
 * 说明：
 *   - 同一时间只运行一个 ffmpeg 子进程；多次 startTask 调用按调用顺序排队执行。
 *   - merge 只有一个输出：进度/完成/失败事件会同步发送给列表中的每个 item id（result.outputPath 相同）。
 *   - split 每个 item 依次生成多个片段，全部成功后发送 status:3，result 同时带 outputPath（第一段）与 outputs（全部片段）。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const CONST = require('../shared/constants.js');
const ff = require('./ffmpeg.js');
const decrypt = require('./decrypt.js');

const STATUS = ff.STATUS || (CONST && CONST.STATUS) || { Idle: 0, Pending: 1, Converting: 2, Done: 3, Failed: 4, Cancelling: 5 };
const TASK_TYPES = ['convert', 'video2audio', 'compress', 'split', 'merge'];

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------
function noop() {}

function resolveEmit(emitArg, payload) {
  if (typeof emitArg === 'function') return emitArg;
  if (emitArg && typeof emitArg.onEvent === 'function') return emitArg.onEvent.bind(emitArg);
  if (payload && typeof payload.onEvent === 'function') return payload.onEvent;
  return noop;
}

async function mapLimit(items, limit, fn) {
  const list = Array.from(items || []);
  const total = list.length;
  if (!total) return;
  const workers = Math.max(1, Math.min(Math.floor(limit) || 1, total));
  let cursor = 0;
  const runOne = async () => {
    while (true) {
      const i = cursor++;
      if (i >= total) return;
      try {
        await fn(list[i], i);
      } catch (e) {
        /* 单个失败由调用方自行记录 */
      }
    }
  };
  const tasks = [];
  for (let w = 0; w < workers; w++) tasks.push(runOne());
  await Promise.all(tasks);
}

function clamp(n, lo, hi) {
  const v = Number(n);
  if (!isFinite(v)) return lo;
  return Math.min(hi, Math.max(lo, Math.round(v)));
}

function safeUnlink(p) {
  if (!p) return;
  try {
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch (e) {
    /* ignore */
  }
}

function isNonEmptyFile(p) {
  try {
    const st = fs.statSync(p);
    return st.isFile() && st.size > 0;
  } catch (e) {
    return false;
  }
}

function fileSize(p) {
  try {
    const st = fs.statSync(p);
    return st.isFile() ? st.size : 0;
  } catch (e) {
    return 0;
  }
}

function newRunId() {
  return 'run-' + Date.now().toString(36) + '-' + crypto.randomBytes(6).toString('hex');
}

/** 某项处理结束（成功/失败/取消）后立即清理它的解密临时目录，避免大批量转换时临时文件堆积 */
function dropItemTemp(ctx, itemPath) {
  if (!ctx || !ctx.tempDirByPath) return;
  const key = String(itemPath == null ? '' : itemPath);
  const dir = ctx.tempDirByPath.get(key);
  if (!dir) return;
  ctx.tempDirByPath.delete(key);
  const idx = ctx.tempDirs.indexOf(dir);
  if (idx >= 0) ctx.tempDirs.splice(idx, 1);
  decrypt.removeTempDir(dir);
}

function parseTimeString(val) {
  const m = /^(-?)(\d+):(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/.exec(String(val == null ? '' : val).trim());
  if (!m) return null;
  if (m[1] === '-') return 0; // ffmpeg 未知/负时间哨兵按 0 处理
  const sec = Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4]);
  if (!isFinite(sec)) return null;
  return Math.max(0, sec);
}

function cleanStderrTail(stderr) {
  const raw = String(stderr || '');
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const out = [];
  for (let i = lines.length - 1; i >= 0 && out.length < 4; i--) {
    let l = lines[i];
    if (/^Last message repeated \d+ times\.?$/i.test(l)) continue;
    l = l.replace(/^\[[^\]]*@\s*0x[0-9a-fA-F]+\]\s*/, '');
    if (/^Conversion failed!?$/i.test(l)) continue;
    l = l.trim();
    if (!l) continue;
    out.unshift(l);
  }
  let s = out.join(' | ');
  if (s.length > 500) s = s.slice(0, 500) + '…';
  return s;
}

function describeFfmpegFailure(code, signal, stderr, format) {
  const raw = String(stderr || '');
  const detail = cleanStderrTail(raw);
  let message = '';
  let m;
  if ((m = /Unknown encoder '([^']+)'/.exec(raw)) || (m = /Encoder '([^']+)' not found/.exec(raw))) {
    message = '当前 ffmpeg 不支持编码器 ' + m[1] + '，无法输出 ' + (format || '目标') + ' 格式';
  } else if (/No such file or directory/i.test(raw)) {
    message = '输入文件不存在或无法读取';
  } else if (/Permission denied/i.test(raw)) {
    message = '没有访问权限（文件被占用或目录不可写）';
  } else if (/No space left on device/i.test(raw)) {
    message = '磁盘空间不足';
  } else if (/Invalid data found when processing input/i.test(raw)) {
    message = '无法解析输入文件：格式不受支持或文件已损坏';
  } else if (/matches no streams|does not contain any stream|Output file is empty/i.test(raw)) {
    message = '输入文件中没有可用的音频流';
  } else if (/Could not write header|Unsupported codec|Error while opening encoder|not supported in container|does not support/i.test(raw)) {
    message = '输出格式与所选编码参数不兼容，无法写入输出文件';
  } else if (/Invalid argument/i.test(raw)) {
    message = '编码参数无效或与输出格式不兼容';
  } else if (signal) {
    message = 'ffmpeg 被信号终止（' + signal + '）';
  } else {
    message = 'ffmpeg 执行失败（退出码 ' + code + '）';
  }
  return { message, detail };
}

function isItemCancelled(ctx, itemId) {
  if (ctx.cancelledAll) return true;
  return ctx.cancelledIds.has(itemId) || ctx.cancelledIds.has(String(itemId));
}

function killChildProcess(child) {
  if (!child || !child.pid) return;
  try {
    child.kill('SIGKILL');
  } catch (e) {
    try {
      child.kill();
    } catch (e2) {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------------------
// TaskRunner
// ---------------------------------------------------------------------------
class TaskRunner {
  constructor() {
    this._queue = Promise.resolve();
    this._runs = new Set();
    this._destroyed = false;
  }

  /**
   * 启动一个任务。全部文件处理完 resolve（不 reject）。
   * @param {object} payload TaskPayload（type/items/options；也接受 payload.onEvent、payload.runId）
   * @param {Function|{onEvent:Function}} [emit] TaskProgress 回调
   * @param {Function} [onEvent] 备选回调参数
   * @returns {Promise<{ok:boolean, runId:string, error?:string}>}
   */
  startTask(payload, emit, onEvent) {
    const p = payload && typeof payload === 'object' ? payload : {};
    const runId = typeof p.runId === 'string' && p.runId ? p.runId : newRunId();
    if (this._destroyed) return Promise.resolve({ ok: false, error: '应用正在退出，无法启动新任务', runId });
    const emitArg = typeof emit === 'function' || (emit && typeof emit.onEvent === 'function') ? emit : onEvent;
    const emitFn = resolveEmit(emitArg, p);
    const rawItems = Array.isArray(p.items) ? p.items : [];
    const items = [];
    for (let i = 0; i < rawItems.length; i++) {
      const it = rawItems[i] && typeof rawItems[i] === 'object' ? rawItems[i] : {};
      items.push({
        id: it.id !== undefined && it.id !== null ? it.id : String(i + 1),
        path: typeof it.path === 'string' ? it.path : String(it.path == null ? '' : it.path),
      });
    }
    const type = String(p.type == null ? 'convert' : p.type)
      .trim()
      .toLowerCase();

    const ctx = {
      runId,
      type,
      options: Object.assign({}, p.options && typeof p.options === 'object' ? p.options : {}),
      items,
      ids: new Set(items.map((it) => it.id)),
      strIds: new Set(items.map((it) => String(it.id))),
      emit: emitFn,
      cancelledAll: false,
      cancelledIds: new Set(),
      activeProcs: new Set(),
      finalized: new Set(),
      tempDirs: [], // 加密格式解密生成的临时目录，任务结束时兜底清理
      tempDirByPath: new Map(), // 原文件路径 -> 解密临时目录（每项处理完立即释放）
      successCount: 0,
      failCount: 0,
      cancelCount: 0,
      firstError: '',
    };
    this._runs.add(ctx);

    const run = () =>
      this._run(ctx).then(
        (r) => {
          this._runs.delete(ctx);
          return Object.assign({}, r || { ok: true }, { runId });
        },
        (e) => {
          const msg = '任务执行异常：' + (e && e.message ? e.message : String(e));
          for (const it of ctx.items) {
            if (!ctx.finalized.has(String(it.id))) this._fail(ctx, it.id, { message: msg, detail: '', progress: 0 });
          }
          this._runs.delete(ctx);
          return { ok: false, error: msg, runId };
        }
      );

    const next = this._queue.then(run, run);
    this._queue = next.then(noop, noop);
    return next;
  }

  /**
   * 取消任务：id='*' 取消全部；否则取消对应 item（merge 中任一 item 即取消整个合并）。
   * 传入 runId 时只考虑该 run 的任务（各页面按各自 runId 取消，互不影响）。
   * @returns {{ok:true, cancelled:boolean}}
   */
  cancelTask(id, runId) {
    const isAll = id === '*' || id === undefined || id === null;
    const scopedRun = typeof runId === 'string' && runId ? runId : '';
    let hit = false;
    for (const ctx of Array.from(this._runs)) {
      if (scopedRun && ctx.runId !== scopedRun) continue;
      let matchCtx = isAll;
      if (!isAll) matchCtx = ctx.ids.has(id) || ctx.strIds.has(String(id));
      if (!matchCtx) continue;
      hit = true;
      if (isAll) {
        ctx.cancelledAll = true;
      } else {
        ctx.cancelledIds.add(id);
        ctx.cancelledIds.add(String(id));
      }
      const runningIds = new Set();
      for (const proc of Array.from(ctx.activeProcs)) {
        for (const x of proc.itemIds || []) runningIds.add(String(x));
        const matchProc = isAll || (proc.itemIds || []).some((x) => x === id || String(x) === String(id));
        if (matchProc) {
          proc.cancelled = true;
          try {
            if (typeof proc.kill === 'function') proc.kill();
          } catch (e) {
            /* ignore */
          }
        }
      }
      // 排队态即时取消结算：未在运行且未终结的项立即推送 status: 4（已取消）
      for (const it of ctx.items) {
        const key = String(it.id);
        const matchItem = isAll || it.id === id || key === String(id);
        if (!matchItem) continue;
        if (runningIds.has(key) || ctx.finalized.has(key)) continue;
        if (ctx.type !== 'merge' || isAll) {
          this._fail(ctx, it.id, { cancelled: true, progress: 0 });
        }
      }
    }
    return { ok: true, cancelled: hit };
  }

  /**
   * 应用退出时调用：结束所有 ffmpeg 子进程并清空任务；之后的 startTask 直接返回失败。
   * 被结束的子进程仍通过 close 事件正常收尾（按取消处理：删除未完成的输出），不会留下未处理的 rejection。
   * 返回的 Promise 在所有被结束的子进程退出、且对应任务完成收尾后 resolve，供退出流程等待。
   */
  destroy() {
    this._destroyed = true;
    const runs = Array.from(this._runs);
    this._runs.clear();
    const waiting = [];
    for (const ctx of runs) {
      ctx.cancelledAll = true;
      for (const proc of Array.from(ctx.activeProcs)) {
        proc.cancelled = true;
        waiting.push(
          new Promise((resolve) => {
            if (!Array.isArray(proc.exitWaiters)) proc.exitWaiters = [];
            proc.exitWaiters.push(resolve);
          })
        );
        try {
          if (typeof proc.kill === 'function') proc.kill();
        } catch (e) {
          /* ignore */
        }
      }
    }
    return Promise.all(waiting).then(() => undefined);
  }

  /** 当前是否有任务在运行或排队 */
  isBusy() {
    return this._runs.size > 0;
  }

  // -------------------------------------------------------------------------
  // 事件
  // -------------------------------------------------------------------------
  _emit(ctx, ev) {
    try {
      ctx.emit(Object.assign({ taskType: ctx.type, runId: ctx.runId }, ev));
    } catch (e) {
      /* 回调异常不影响任务 */
    }
  }

  _finalize(ctx, itemId, ev) {
    const key = String(itemId);
    if (ctx.finalized.has(key)) return;
    ctx.finalized.add(key);
    this._emit(ctx, ev);
  }

  _fail(ctx, itemId, info) {
    const key = String(itemId);
    if (ctx.finalized.has(key)) return;
    const i = info || {};
    const cancelled = !!i.cancelled;
    const message = cancelled ? '已取消' : String(i.message || '处理失败');
    const detail = i.detail ? String(i.detail) : '';
    const errText = detail ? message + '：' + detail : message;
    const progress = clamp(i.progress, 0, 100);
    ctx.failCount++;
    if (cancelled) ctx.cancelCount++;
    if (!ctx.firstError) ctx.firstError = errText.slice(0, 300);
    this._finalize(ctx, itemId, {
      id: itemId,
      status: STATUS.Failed,
      progress,
      message,
      result: { error: errText.slice(0, 1000) },
    });
  }

  _succeed(ctx, itemId, result) {
    const key = String(itemId);
    if (ctx.finalized.has(key)) return;
    ctx.successCount++;
    this._finalize(ctx, itemId, {
      id: itemId,
      status: STATUS.Done,
      progress: 100,
      result: result || {},
    });
  }

  /** 开始转换事件；输入时长未知（duration <= 0）时带 indeterminate:true（此后不再推送百分比进度） */
  _emitStart(ctx, ids, duration) {
    const unknown = !(Number(duration) > 0);
    for (const id of ids) {
      const ev = { id, status: STATUS.Converting, progress: 0 };
      if (unknown) ev.indeterminate = true;
      this._emit(ctx, ev);
    }
  }

  // -------------------------------------------------------------------------
  // ffmpeg 子进程执行（带进度解析 / stderr 收集 / 取消）
  // -------------------------------------------------------------------------
  _runFfmpeg(ctx, args, opts) {
    const o = opts || {};
    const itemIds = Array.isArray(o.itemIds) ? o.itemIds.slice() : [];
    const duration = Number(o.duration) || 0;
    const format = o.format || '';
    const onProgress = typeof o.onProgress === 'function' ? o.onProgress : null;

    return new Promise((resolve) => {
      let settled = false;
      let stdoutBuf = '';
      let stderrTail = '';
      let curSec = -1;
      let child = null;
      let killed = false;

      const proc = { itemIds, child: null, cancelled: false, kill: null, exitWaiters: [] };

      const finish = (result) => {
        if (settled) return;
        settled = true;
        ctx.activeProcs.delete(proc);
        resolve(result);
        const waiters = proc.exitWaiters.splice(0);
        for (const cb of waiters) {
          try {
            cb();
          } catch (e) {
            /* ignore */
          }
        }
      };

      const doKill = () => {
        proc.cancelled = true;
        killed = true;
        const c = proc.child || child;
        if (!c) return;
        killChildProcess(c);
        // 兜底：Windows 下 500ms 后仍未退出则 taskkill /T /F 结束进程树
        const timer = setTimeout(() => {
          if (settled) return;
          if (c.exitCode !== null) return;
          try {
            const tk = spawn('taskkill', ['/pid', String(c.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
            tk.on('error', noop);
            if (tk.unref) tk.unref();
          } catch (e) {
            /* ignore */
          }
        }, 500);
        if (timer.unref) timer.unref();
      };
      proc.kill = doKill;

      ctx.activeProcs.add(proc);

      try {
        child = spawn(ff.FFMPEG, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) {
        finish({ ok: false, error: '无法启动 ffmpeg：' + (e && e.message ? e.message : String(e)), detail: '' });
        return;
      }
      proc.child = child;

      child.on('error', (err) => {
        const code = err && err.code;
        let msg;
        if (code === 'ENOENT') msg = '找不到 ffmpeg 可执行文件：' + ff.FFMPEG;
        else if (code === 'EACCES') msg = '没有权限执行 ffmpeg：' + ff.FFMPEG;
        else msg = '无法启动 ffmpeg：' + (err && err.message ? err.message : String(err));
        finish({ ok: false, error: msg, detail: '' });
      });

      if (proc.cancelled) doKill();

      const handleLine = (line) => {
        if (!line) return;
        const m = /^([a-z_]+)=(.*)$/.exec(line);
        if (!m) return;
        const key = m[1];
        const val = m[2].trim();
        if (key === 'out_time_us' || key === 'out_time_ms') {
          // 注意：ffmpeg 的 out_time_ms 实际单位也是微秒（历史遗留），与 out_time_us 相同
          const n = Number(val);
          if (isFinite(n) && n >= 0) curSec = n / 1e6;
        } else if (key === 'out_time') {
          const t = parseTimeString(val);
          if (t !== null) curSec = t;
        } else if (key === 'progress') {
          if (onProgress && duration > 0 && curSec >= 0) {
            const pct = Math.max(0, Math.min(99, Math.floor((curSec / duration) * 100)));
            try {
              onProgress(pct);
            } catch (e) {
              /* ignore */
            }
          }
        }
      };

      if (child.stdout) {
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
          stdoutBuf += chunk;
          let idx;
          while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
            const line = stdoutBuf.slice(0, idx).replace(/\r$/, '').trim();
            stdoutBuf = stdoutBuf.slice(idx + 1);
            handleLine(line);
          }
          if (stdoutBuf.length > 65536) stdoutBuf = stdoutBuf.slice(-4096);
        });
        child.stdout.on('error', noop);
      }
      if (child.stderr) {
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk) => {
          stderrTail += chunk;
          if (stderrTail.length > 32768) stderrTail = stderrTail.slice(-20000);
        });
        child.stderr.on('error', noop);
      }

      child.on('close', (code, signal) => {
        if (stdoutBuf.trim()) {
          handleLine(stdoutBuf.trim());
          stdoutBuf = '';
        }
        if (killed || proc.cancelled) {
          finish({ ok: false, cancelled: true, error: '已取消', detail: '' });
          return;
        }
        if (code === 0) {
          finish({ ok: true, code: 0, detail: cleanStderrTail(stderrTail) });
          return;
        }
        const desc = describeFfmpegFailure(code, signal, stderrTail, format);
        finish({ ok: false, code, signal, error: desc.message, detail: desc.detail });
      });
    });
  }

  // -------------------------------------------------------------------------
  // 任务主体
  // -------------------------------------------------------------------------
  async _run(ctx) {
    try {
      return await this._runInner(ctx);
    } catch (e) {
      const msg = '任务执行异常：' + (e && e.message ? e.message : String(e));
      for (const it of ctx.items) {
        if (!ctx.finalized.has(String(it.id))) this._fail(ctx, it.id, { message: msg, detail: '', progress: 0 });
      }
      return { ok: false, error: msg };
    } finally {
      const dirs = Array.isArray(ctx.tempDirs) ? ctx.tempDirs.splice(0) : [];
      for (const d of dirs) decrypt.removeTempDir(d);
    }
  }

  async _runInner(ctx) {
    const { type, items, options } = ctx;
    if (!items.length) return { ok: false, error: '没有需要处理的文件' };

    // 0) 整个任务在排队期间已被取消：直接结束，无需探测/启动 ffmpeg
    if (ctx.cancelledAll || items.every((it) => isItemCancelled(ctx, it.id))) {
      for (const it of items) this._fail(ctx, it.id, { cancelled: true, progress: 0 });
      return { ok: false, error: '任务已取消' };
    }

    // 1) 探测所有输入（有限并发）；平台加密格式先解密到临时文件再探测，
    //    探测结果带上 decodedPath，后续 buildTaskArgs 会把它作为 ffmpeg 输入（输出命名仍用原文件名）
    const probeCache = new Map();
    await mapLimit(items, 4, async (it) => {
      const ext = ff.extOf(it.path);
      if (decrypt.isDecryptableExt(ext)) {
        const dec = decrypt.decryptToTempFile(it.path);
        if (!dec.ok) {
          probeCache.set(it.path, {
            ok: false,
            path: it.path,
            name: path.basename(it.path || ''),
            ext,
            size: 0,
            error: '加密文件解密失败：' + (dec.error || '未知原因'),
          });
          return;
        }
        ctx.tempDirs.push(dec.dir);
        ctx.tempDirByPath.set(it.path, dec.dir);
        let pr;
        try {
          pr = await ff.probeFile(dec.path);
        } catch (e) {
          pr = { ok: false, path: it.path, error: '无法解析文件：' + (e && e.message ? e.message : String(e)) };
        }
        pr.decodedPath = dec.path;
        pr.path = it.path;
        pr.name = path.basename(it.path || '');
        pr.ext = ext;
        try {
          pr.size = fs.statSync(it.path).size;
        } catch (e) {
          /* ignore */
        }
        probeCache.set(it.path, pr);
        return;
      }
      let pr;
      try {
        pr = await ff.probeFile(it.path);
      } catch (e) {
        pr = { ok: false, path: it.path, error: '无法解析文件：' + (e && e.message ? e.message : String(e)) };
      }
      probeCache.set(it.path, pr);
    });

    // 2) 生成执行计划（每个 item 的输出路径 / 参数在此确定并预留命名）
    let plan;
    try {
      plan = ff.buildTaskArgs(type, items, options, probeCache);
    } catch (e) {
      plan = { ok: false, error: '生成处理参数失败：' + (e && e.message ? e.message : String(e)) };
    }
    if (!plan || !plan.ok) {
      const err = (plan && plan.error) || '任务参数无效';
      for (const it of items) {
        if (isItemCancelled(ctx, it.id)) this._fail(ctx, it.id, { cancelled: true, progress: 0 });
        else this._fail(ctx, it.id, { message: err, detail: '', progress: 0 });
      }
      return { ok: false, error: err };
    }

    // 3) 执行计划（解密临时目录使用引用计数；无 merge 时按多核并发度并行执行）
    const groups = Array.isArray(plan.groups) ? plan.groups : [];
    const tempRefCounts = new Map();
    const incTempRef = (p) => {
      if (!p) return;
      const k = String(p);
      tempRefCounts.set(k, (tempRefCounts.get(k) || 0) + 1);
    };
    const groupInputPaths = (group) => {
      const paths = [];
      const seen = new Set();
      const add = (p) => {
        if (!p) return;
        const k = String(p);
        if (seen.has(k)) return;
        seen.add(k);
        paths.push(k);
      };
      if (group.kind === 'merge') {
        const its = Array.isArray(group.items) ? group.items : [];
        for (const it of its) add(it && it.path);
        add(group.inputPath);
      } else {
        add(group.inputPath);
      }
      return paths;
    };
    for (const group of groups) {
      if (!group) continue;
      for (const p of groupInputPaths(group)) incTempRef(p);
    }
    const cleanupGroupTemp = (group) => {
      if (!group) return;
      for (const p of groupInputPaths(group)) {
        if (!tempRefCounts.has(p)) {
          dropItemTemp(ctx, p);
          continue;
        }
        const left = tempRefCounts.get(p) - 1;
        if (left <= 0) {
          tempRefCounts.delete(p);
          dropItemTemp(ctx, p);
        } else {
          tempRefCounts.set(p, left);
        }
      }
    };

    const runGroup = async (group) => {
      if (!group) return;
      try {
        if (group.kind === 'merge') {
          await this._runMerge(ctx, group);
          return;
        }
        if (isItemCancelled(ctx, group.itemId)) {
          this._fail(ctx, group.itemId, { cancelled: true, progress: 0 });
          return;
        }
        if (group.kind === 'error') this._fail(ctx, group.itemId, { message: group.error, detail: '', progress: 0 });
        else if (group.kind === 'split') await this._runSplit(ctx, group);
        else await this._runEncode(ctx, group);
      } finally {
        cleanupGroupTemp(group);
      }
    };

    const hasMerge = groups.some((g) => g && g.kind === 'merge');
    if (hasMerge) {
      for (const group of groups) {
        await runGroup(group);
      }
    } else {
      const conc = Math.max(1, Math.min(4, Math.floor(((os.cpus() && os.cpus().length) || 2) / 2)));
      await mapLimit(groups, conc, runGroup);
    }

    if (ctx.failCount === 0) return { ok: true };
    if (ctx.successCount > 0) return { ok: false, error: '部分文件处理失败（成功 ' + ctx.successCount + '，失败 ' + ctx.failCount + '）' };
    if (ctx.cancelCount > 0 && ctx.cancelCount === ctx.failCount) return { ok: false, error: '任务已取消' };
    return { ok: false, error: ctx.firstError || '文件处理失败' };
  }

  async _runEncode(ctx, group) {
    const itemId = group.itemId;
    if (isItemCancelled(ctx, itemId)) {
      this._fail(ctx, itemId, { cancelled: true, progress: 0 });
      return;
    }
    this._emitStart(ctx, [itemId], group.duration);
    let lastPct = 0;
    const onProg = (pct) => {
      const p = Math.max(0, Math.min(99, Math.floor(pct)));
      if (p > lastPct) {
        lastPct = p;
        this._emit(ctx, { id: itemId, status: STATUS.Converting, progress: p });
      }
    };

    let res = await this._runFfmpeg(ctx, group.args, {
      itemIds: [itemId],
      duration: group.duration,
      format: group.format,
      onProgress: onProg,
    });

    // 保留封面失败（如 ogg 容器不支持附加图片流）→ 回退为不带封面的转换
    if (!res.ok && !res.cancelled && group.fallbackArgs) {
      safeUnlink(group.outputPath);
      res = await this._runFfmpeg(ctx, group.fallbackArgs, {
        itemIds: [itemId],
        duration: group.duration,
        format: group.format,
        onProgress: onProg,
      });
    }

    if (res.cancelled) {
      safeUnlink(group.outputPath);
      this._fail(ctx, itemId, { cancelled: true, progress: lastPct });
      return;
    }
    if (!res.ok) {
      safeUnlink(group.outputPath);
      this._fail(ctx, itemId, { message: res.error, detail: res.detail, progress: lastPct });
      return;
    }
    if (!isNonEmptyFile(group.outputPath)) {
      safeUnlink(group.outputPath);
      this._fail(ctx, itemId, { message: '输出文件未生成或为空', detail: '', progress: lastPct });
      return;
    }

    this._succeed(ctx, itemId, { outputPath: group.outputPath, size: fileSize(group.outputPath) });

    // 成功后删除源文件（输出路径与源路径不同才删）
    if (group.deleteSource && group.inputPath && !ff.samePath(group.inputPath, group.outputPath)) {
      try {
        fs.unlinkSync(group.inputPath);
      } catch (e) {
        /* 删除失败不影响任务结果 */
      }
    }
  }

  async _runSplit(ctx, group) {
    const itemId = group.itemId;
    if (isItemCancelled(ctx, itemId)) {
      this._fail(ctx, itemId, { cancelled: true, progress: 0 });
      return;
    }
    this._emit(ctx, { id: itemId, status: STATUS.Converting, progress: 0 });

    const parts = group.parts || [];
    const total = Number(group.duration) || 0;
    const outputs = [];
    let lastPct = 0;
    let cancelled = false;
    let failMsg = '';
    let failDetail = '';
    let lastErr = '';

    const emitPct = (p) => {
      if (p > lastPct) {
        lastPct = p;
        this._emit(ctx, { id: itemId, status: STATUS.Converting, progress: p });
      }
    };

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (isItemCancelled(ctx, itemId)) {
        cancelled = true;
        break;
      }
      const onPartProgress = (pct) => {
        let overall;
        if (total > 0) overall = ((part.start + (part.length * pct) / 100) / total) * 100;
        else overall = ((i + pct / 100) / Math.max(1, parts.length)) * 100;
        emitPct(Math.max(0, Math.min(99, Math.floor(overall))));
      };
      let res = await this._runFfmpeg(ctx, part.args, {
        itemIds: [itemId],
        duration: part.length,
        format: group.format,
        onProgress: onPartProgress,
      });
      // 无损快切失败（非取消）且存在重编码回退参数时，清理半成品并自动重试
      if (!res.ok && !res.cancelled && part.fallbackArgs) {
        safeUnlink(part.outputPath);
        res = await this._runFfmpeg(ctx, part.fallbackArgs, {
          itemIds: [itemId],
          duration: part.length,
          format: group.format,
          onProgress: onPartProgress,
        });
      }
      if (res.cancelled) {
        safeUnlink(part.outputPath);
        cancelled = true;
        break;
      }
      if (!res.ok) {
        safeUnlink(part.outputPath);
        lastErr = res.error || '分割失败';
        failMsg = '分割第 ' + (i + 1) + ' 段失败：' + lastErr;
        failDetail = res.detail || '';
        break;
      }
      if (!isNonEmptyFile(part.outputPath)) {
        safeUnlink(part.outputPath);
        failMsg = '分割第 ' + (i + 1) + ' 段输出文件未生成或为空';
        break;
      }
      outputs.push(part.outputPath);
    }

    if (cancelled) {
      for (const p of outputs) safeUnlink(p);
      this._fail(ctx, itemId, { cancelled: true, progress: lastPct });
      return;
    }
    if (failMsg) {
      for (const p of outputs) safeUnlink(p);
      this._fail(ctx, itemId, { message: failMsg, detail: failDetail, progress: lastPct });
      return;
    }
    if (outputs.length !== parts.length || !outputs.length) {
      for (const p of outputs) safeUnlink(p);
      this._fail(ctx, itemId, { message: '分割输出不完整', detail: '', progress: lastPct });
      return;
    }

    this._succeed(ctx, itemId, { outputPath: outputs[0], outputs: outputs.slice() });

    if (group.deleteSource && group.inputPath && outputs.indexOf(group.inputPath) < 0) {
      const same = outputs.some((p) => ff.samePath(group.inputPath, p));
      if (!same) {
        try {
          fs.unlinkSync(group.inputPath);
        } catch (e) {
          /* ignore */
        }
      }
    }
  }

  async _runMerge(ctx, group) {
    const ids = Array.isArray(group.itemIds) ? group.itemIds.slice() : [];
    if (!ids.length) return;
    const cancelledBefore = ctx.cancelledAll || ids.some((id) => isItemCancelled(ctx, id));
    if (cancelledBefore) {
      for (const id of ids) this._fail(ctx, id, { cancelled: true, progress: 0 });
      return;
    }

    this._emitStart(ctx, ids, group.duration);
    let lastPct = 0;
    const onProg = (pct) => {
      const p = Math.max(0, Math.min(99, Math.floor(pct)));
      if (p > lastPct) {
        lastPct = p;
        for (const id of ids) this._emit(ctx, { id, status: STATUS.Converting, progress: p });
      }
    };

    const res = await this._runFfmpeg(ctx, group.args, {
      itemIds: ids,
      duration: group.duration,
      format: group.format,
      onProgress: onProg,
    });

    if (res.cancelled) {
      safeUnlink(group.outputPath);
      for (const id of ids) this._fail(ctx, id, { cancelled: true, progress: lastPct });
      return;
    }
    if (!res.ok) {
      safeUnlink(group.outputPath);
      for (const id of ids) this._fail(ctx, id, { message: res.error, detail: res.detail, progress: lastPct });
      return;
    }
    if (!isNonEmptyFile(group.outputPath)) {
      safeUnlink(group.outputPath);
      for (const id of ids) this._fail(ctx, id, { message: '合并输出文件未生成或为空', detail: '', progress: lastPct });
      return;
    }

    const size = fileSize(group.outputPath);
    for (const id of ids) this._succeed(ctx, id, { outputPath: group.outputPath, size });
  }
}

const defaultRunner = new TaskRunner();

module.exports = {
  TaskRunner,
  runner: defaultRunner,
  default: defaultRunner,
  TASK_TYPES,
  STATUS,
  startTask: (payload, emit, onEvent) => defaultRunner.startTask(payload, emit, onEvent),
  cancelTask: (id, runId) => defaultRunner.cancelTask(id, runId),
  isBusy: () => defaultRunner.isBusy(),
  destroy: () => defaultRunner.destroy(),
  // 便于单元测试的内部辅助
  _internals: { describeFfmpegFailure, cleanStderrTail, parseTimeString },
};
