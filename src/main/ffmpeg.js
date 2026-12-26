'use strict';

/**
 * OpenMusic - ffmpeg / ffprobe 工具层（纯 Node，可被 node scripts/smoke.js 直接 require，不依赖 electron）
 *
 * 主要导出：
 *   FFMPEG, FFPROBE                         可执行文件路径（可用 OPENMUSIC_FFMPEG / OPENMUSIC_FFPROBE 覆盖）
 *   probeFile(filePath)                     -> Promise<ProbeResult>
 *   buildTaskArgs(type, items, options, probeCache, outputResolver)
 *                                           -> { ok, type, groups, error? } 任务执行计划（不执行 ffmpeg）
 *   buildEncodeArgs(spec)                   -> string[]  单个输入 -> 单个输出的完整 ffmpeg 参数
 *   buildSplitPartArgs(spec)                -> string[]  分割单个片段的 ffmpeg 参数
 *   buildMergeArgs(spec)                    -> string[]  合并（filter_complex concat）参数
 *   resolveOutputDir(sourcePath, options)   -> string
 *   resolveOutputTarget(sourcePath, options, ext, extra) -> { dir, ext, fileName, targetPath }
 *   uniquePath(p, avoid)                    -> string    冲突时自动加 " (1)"、" (2)"…
 *   ensureDir(dir)                          -> string
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { execFile } = require('child_process');
const CONST = require('../shared/constants.js');
const decrypt = require('./decrypt.js');

// ---------------------------------------------------------------------------
// 可执行文件路径
// ---------------------------------------------------------------------------
const EXE_SUFFIX = process.platform === 'win32' ? '.exe' : '';

// 开发态：项目根的 bin/；打包后：asar 包内无法直接执行，bin/ 由 electron-builder 放到 <resources>/bin
function resolveBinDir() {
  const local = path.resolve(__dirname, '..', '..', 'bin');
  const resBase = typeof process.resourcesPath === 'string' ? process.resourcesPath : '';
  const candidates = [local];
  if (resBase) candidates.push(path.join(resBase, 'bin'));
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'ffmpeg' + EXE_SUFFIX))) return dir;
  }
  return local;
}
const BIN_DIR = resolveBinDir();

function resolveEnvPath(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  if (path.isAbsolute(s) || /[\\/]/.test(s)) return path.resolve(s);
  return s; // 裸命令名（依赖 PATH）
}

const envFfmpeg = resolveEnvPath(process.env.OPENMUSIC_FFMPEG);
const envFfprobe = resolveEnvPath(process.env.OPENMUSIC_FFPROBE);
const FFMPEG = envFfmpeg || path.join(BIN_DIR, 'ffmpeg' + EXE_SUFFIX);
let FFPROBE;
if (envFfprobe) FFPROBE = envFfprobe;
else if (envFfmpeg && /[\\/]/.test(envFfmpeg)) FFPROBE = path.join(path.dirname(envFfmpeg), 'ffprobe' + EXE_SUFFIX);
else FFPROBE = path.join(BIN_DIR, 'ffprobe' + EXE_SUFFIX);

const STATUS = (CONST && CONST.STATUS) || { Idle: 0, Pending: 1, Converting: 2, Done: 3, Failed: 4, Cancelling: 5 };
const COVER_FORMATS = new Set(
  ((CONST && CONST.COVER_FORMATS) || ['mp3', 'm4a', 'flac', 'ogg', 'wma']).map((x) => String(x).toLowerCase())
);
const MAX_MERGE = (CONST && CONST.MAX_MERGE_INPUTS) || 100;

// ---------------------------------------------------------------------------
// 通用小工具
// ---------------------------------------------------------------------------
function extOf(p) {
  return path.extname(String(p == null ? '' : p)).replace(/^\./, '').toLowerCase();
}

function normalizeFormat(fmt) {
  let s = String(fmt == null ? '' : fmt).trim().toLowerCase();
  if (s.startsWith('.')) s = s.slice(1);
  if (s === 'wave') s = 'wav';
  return s;
}

/** Windows 下大小写不敏感，用于路径冲突判断 */
function normKey(p) {
  const abs = path.resolve(String(p == null ? '' : p));
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function samePath(a, b) {
  if (!a || !b) return false;
  return normKey(a) === normKey(b);
}

function fmtSeconds(n) {
  const v = Math.round((Number(n) || 0) * 1e6) / 1e6;
  return String(v);
}

function num(v) {
  const n = Number(v);
  return isFinite(n) && n > 0 ? n : 0;
}

// ---------------------------------------------------------------------------
// 输出格式 / 编码参数
// ---------------------------------------------------------------------------
const AMR_RATES = [4.75, 5.15, 5.9, 6.7, 7.4, 7.95, 10.2, 12.2];

const FORMAT_INFO = {
  mp3: { lossy: true, defaultKbps: 192, codec: ['-c:a', 'libmp3lame'], cover: true },
  mp2: { lossy: true, defaultKbps: 192, codec: ['-c:a', 'mp2'], cover: false },
  m4a: { lossy: true, defaultKbps: 192, codec: ['-c:a', 'aac'], cover: true },
  m4r: { lossy: true, defaultKbps: 192, codec: ['-c:a', 'aac'], muxer: ['-f', 'ipod'], cover: false },
  wav: { lossless: true, codec: ['-c:a', 'pcm_s16le'], cover: false },
  flac: { lossless: true, codec: ['-c:a', 'flac'], cover: true },
  ogg: { lossy: true, defaultKbps: 192, codec: ['-c:a', 'libvorbis'], cover: true },
  amr: { lossy: true, defaultKbps: 12.2, codec: ['-c:a', 'libopencore_amrnb'], forceAr: 8000, forceAc: 1, amr: true, cover: false },
  wma: { lossy: true, defaultKbps: 192, codec: ['-c:a', 'wmav2'], cover: true },
  ac3: { lossy: true, defaultKbps: 192, codec: ['-c:a', 'ac3'], cover: false },
  aac: { lossy: true, defaultKbps: 192, codec: ['-c:a', 'aac'], muxer: ['-f', 'adts'], cover: false },
  aiff: { lossless: true, codec: ['-c:a', 'pcm_s16be'], cover: false },
  // 额外别名（format 为 '' 时保持原扩展名会用到）
  aif: { lossless: true, codec: ['-c:a', 'pcm_s16be'], muxer: ['-f', 'aiff'], cover: false },
  m4b: { lossy: true, defaultKbps: 192, codec: ['-c:a', 'aac'], muxer: ['-f', 'ipod'], cover: false },
  oga: { lossy: true, defaultKbps: 192, codec: ['-c:a', 'libvorbis'], cover: false },
  opus: { lossy: true, defaultKbps: 128, codec: ['-c:a', 'libopus'], cover: false },
};

function isSupportedFormat(fmt) {
  return !!FORMAT_INFO[normalizeFormat(fmt)];
}

function snapAmrRate(kbps) {
  const v = Number(kbps);
  if (!isFinite(v) || v <= 0) return 12.2;
  let best = AMR_RATES[0];
  let bestDiff = Infinity;
  for (const r of AMR_RATES) {
    const d = Math.abs(r - v);
    if (d < bestDiff) {
      bestDiff = d;
      best = r;
    }
  }
  return v > AMR_RATES[AMR_RATES.length - 1] ? AMR_RATES[AMR_RATES.length - 1] : best;
}

/**
 * 编码器 + 码率参数（不含 -ar/-ac/-af/封装）。
 * quality 单位为 bps（如 320000）。
 */
function codecOutputArgs(format, quality) {
  const info = FORMAT_INFO[format];
  if (!info) throw new Error('不支持的输出格式: ' + (format || '(空)'));
  const out = [];
  out.push.apply(out, info.codec);
  if (info.lossless) return out;
  const q = Number(quality);
  const hasQ = isFinite(q) && q > 0;
  if (format === 'ogg' && hasQ && q >= 500000) {
    out.push('-q:a', '10');
    return out;
  }
  let kbps = hasQ ? q / 1000 : info.defaultKbps;
  if (info.amr) kbps = snapAmrRate(kbps);
  kbps = Math.round(kbps * 100) / 100;
  out.push('-b:a', kbps + 'k');
  return out;
}

/** volumePercent: 100 或非法/缺省 -> null；否则返回 volume 滤镜系数字符串（0~2） */
function normalizeVolume(volumePercent) {
  if (volumePercent === undefined || volumePercent === null || volumePercent === '') return null;
  const v = Number(volumePercent);
  if (!isFinite(v) || v === 100) return null;
  const clamped = Math.min(200, Math.max(0, v));
  return String(Math.round((clamped / 100) * 10000) / 10000);
}

// ---------------------------------------------------------------------------
// 目录 / 命名
// ---------------------------------------------------------------------------
function ensureDir(dir) {
  const d = String(dir == null ? '' : dir);
  if (!d) return d;
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function resolveOutputDir(sourcePath, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const custom = typeof opts.outputPath === 'string' ? opts.outputPath.trim() : '';
  let dir = custom ? path.resolve(custom) : path.dirname(path.resolve(String(sourcePath == null ? '' : sourcePath)));
  if (opts.createFolder) dir = path.join(dir, 'OpenMusic');
  return dir;
}

function addAvoid(avoidSet, reserved) {
  if (!reserved) return;
  if (reserved instanceof Set) {
    for (const v of reserved) avoidSet.add(normKey(v));
  } else if (Array.isArray(reserved)) {
    for (const v of reserved) avoidSet.add(normKey(v));
  }
}

/**
 * 冲突时依次尝试 "<base> (1)<ext>"、"<base> (2)<ext>"…
 * avoid 为额外视为“已占用”的路径集合（Set / 数组，元素可为绝对路径）。
 */
function uniquePath(p, avoid) {
  const avoidSet = new Set();
  addAvoid(avoidSet, avoid);
  const abs = path.resolve(String(p == null ? '' : p));
  const dir = path.dirname(abs);
  const ext = path.extname(abs);
  const base = path.basename(abs, ext);
  let cand = abs;
  let n = 1;
  while (fs.existsSync(cand) || avoidSet.has(normKey(cand))) {
    cand = path.join(dir, base + ' (' + n + ')' + ext);
    n++;
    if (n > 100000) break;
  }
  return cand;
}

function isFreePath(p, avoidSet) {
  return !fs.existsSync(p) && !avoidSet.has(normKey(p));
}

/**
 * 解析输出目标。
 * @param {string} sourcePath 源文件
 * @param {object} options    任务 options（outputPath / createFolder）
 * @param {string} ext        目标扩展名（不含点；空则沿用源扩展名）
 * @param {object} [extra]    { baseName?, suffix?, reserved? }
 * @returns {{dir:string, ext:string, fileName:string, targetPath:string}}
 */
function resolveOutputTarget(sourcePath, options, ext, extra) {
  const opts = options && typeof options === 'object' ? options : {};
  const ex = extra && typeof extra === 'object' ? extra : {};
  const src = path.resolve(String(sourcePath == null ? '' : sourcePath));
  const dir = resolveOutputDir(src, opts);
  const outExt = normalizeFormat(ext) || extOf(src);
  const baseName =
    ex.baseName !== undefined && ex.baseName !== null && String(ex.baseName) !== ''
      ? String(ex.baseName)
      : path.basename(src, path.extname(src));
  const suffix = ex.suffix ? String(ex.suffix) : '';
  ensureDir(dir);
  const desired = path.join(dir, baseName + suffix + (outExt ? '.' + outExt : ''));
  const avoid = new Set();
  avoid.add(normKey(src));
  addAvoid(avoid, ex.reserved);
  const targetPath = uniquePath(desired, avoid);
  return { dir, ext: outExt, fileName: path.basename(targetPath), targetPath };
}

function defaultOutputResolver(info) {
  const i = info && typeof info === 'object' ? info : {};
  return resolveOutputTarget(i.sourcePath, i.options, i.ext, {
    baseName: i.baseName,
    suffix: i.suffix,
    reserved: i.reserved,
  });
}

function resolveWith(resolver, info) {
  const r = resolver(info);
  let p = '';
  if (typeof r === 'string') p = r;
  else if (r && typeof r === 'object') p = r.targetPath || r.path || '';
  p = String(p == null ? '' : p).trim();
  return p ? path.resolve(p) : '';
}

function sanitizeBaseName(name, fmt) {
  let s = String(name == null ? '' : name).trim();
  if (!s) return '';
  const f = normalizeFormat(fmt);
  if (f && s.toLowerCase().endsWith('.' + f)) s = s.slice(0, -(f.length + 1));
  s = s.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '').trim();
  if (!s || s === '.' || s === '..') return '';
  return s;
}

function defaultMergeName(d) {
  const t = d instanceof Date ? d : new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  return (
    '合并音频_' +
    t.getFullYear() +
    p2(t.getMonth() + 1) +
    p2(t.getDate()) +
    '_' +
    p2(t.getHours()) +
    p2(t.getMinutes()) +
    p2(t.getSeconds())
  );
}

// ---------------------------------------------------------------------------
// ffprobe / probeFile
// ---------------------------------------------------------------------------
const ENCRYPTED_EXTS = new Set([
  'ncm', 'qmc0', 'qmc2', 'qmc3', 'qmcflac', 'qmcogg', 'qmc24bit',
  'mflac', 'mflac0', 'mflach', 'mgg', 'mgg0', 'mgg1', 'mggl', 'mg3d',
  'tkm', 'kwm', 'kgm', 'kgma', 'kgtemp', 'kg!', 'kgg',
  'xm', 'x2m', 'x3m', 'xmflac', 'xmm4a', 'xmmp3', 'xmwav', 'xmape',
  'bkcmp3', 'bkcflac', 'qy2', 'qy3', 'silk', 'slk', 'kya', 'vpr', 's48',
  'aud', 'lm', 'lrc0',
]);
const ENCRYPTED_PREFIX = /^(qmc|mflac|mgg|kgm|kgtemp|kgg|bkc|xmflac|xmm4a|xmmp3|xmwav|xmape|x2m|x3m)/;
const IMAGE_CODECS = new Set(['png', 'mjpeg', 'jpegls', 'bmp', 'gif', 'webp', 'tiff', 'jpeg2000']);

function isEncryptedExt(ext) {
  const e = String(ext == null ? '' : ext).toLowerCase();
  return ENCRYPTED_EXTS.has(e) || ENCRYPTED_PREFIX.test(e);
}

function baseProbeResult(filePath) {
  const p = typeof filePath === 'string' ? filePath : String(filePath == null ? '' : filePath);
  return {
    ok: false,
    path: p,
    name: path.basename(p),
    ext: extOf(p),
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
  };
}

function runFfprobe(filePath) {
  return new Promise((resolve) => {
    const args = ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath];
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      resolve(r);
    };
    try {
      execFile(
        FFPROBE,
        args,
        { windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 30000, encoding: 'utf8' },
        (err, stdout, stderr) => {
          if (err) {
            const msg = String(stderr || '') + ' ' + String((err && err.message) || '');
            const code = String((err && err.code) || '');
            let error;
            if (err.killed || /timed?\s?out/i.test(String((err && err.message) || ''))) error = '解析文件超时';
            else if (code === 'ENOENT' || /ENOENT/.test(msg)) error = '找不到 ffprobe 可执行文件：' + FFPROBE;
            else error = '无法解析该文件（格式不受支持或文件已损坏）';
            finish({ ok: false, error, stdout: stdout || '', stderr: stderr || '' });
            return;
          }
          finish({ ok: true, stdout: stdout || '', stderr: stderr || '' });
        }
      );
    } catch (e) {
      finish({ ok: false, error: '无法启动 ffprobe：' + (e && e.message ? e.message : String(e)), stdout: '', stderr: '' });
    }
  });
}

function applyProbeData(res, data) {
  const d = data && typeof data === 'object' ? data : {};
  const streams = Array.isArray(d.streams) ? d.streams.filter((s) => s && typeof s === 'object') : [];
  const format = d.format && typeof d.format === 'object' ? d.format : {};

  const audioStreams = streams.filter((s) => s.codec_type === 'audio');
  const audio = audioStreams.find((s) => num(s.channels) > 0) || audioStreams[0] || null;
  const videoStreams = streams.filter((s) => s.codec_type === 'video');
  const formatName = String(format.format_name || '');
  // ASF/WMA 封装器不支持 attached_pic 标记，会把封面写成普通图片视频流（png/mjpeg…），需单独识别
  const isAsf = formatName.toLowerCase().split(',').indexOf('asf') >= 0;
  const isAttachedPic = (s) =>
    !!(s && ((s.disposition && Number(s.disposition.attached_pic) === 1) || (isAsf && IMAGE_CODECS.has(String(s.codec_name || '').toLowerCase()))));
  const coverStreams = videoStreams.filter(isAttachedPic);
  const realVideo = videoStreams.filter((s) => !isAttachedPic(s));

  // tags：大小写不敏感，format.tags 优先
  const rawTags = {};
  for (const src of [format.tags, audio && audio.tags, realVideo[0] && realVideo[0].tags]) {
    if (!src || typeof src !== 'object') continue;
    for (const k of Object.keys(src)) {
      const lk = String(k).toLowerCase();
      if (!(lk in rawTags) && src[k] != null) rawTags[lk] = String(src[k]);
    }
  }
  const pick = function () {
    for (let i = 0; i < arguments.length; i++) {
      const k = arguments[i];
      if (rawTags[k] != null) {
        const v = rawTags[k].replace(/\u0000+$/g, '').trim();
        if (v) return v;
      }
    }
    return undefined;
  };
  const tags = {};
  const tTitle = pick('title');
  if (tTitle !== undefined) tags.title = tTitle;
  const tArtist = pick('artist');
  if (tArtist !== undefined) tags.artist = tArtist;
  const tAlbum = pick('album');
  if (tAlbum !== undefined) tags.album = tAlbum;
  const tDate = pick('date', 'year', 'originaldate', 'original_date');
  if (tDate !== undefined) tags.date = tDate;
  const tGenre = pick('genre');
  if (tGenre !== undefined) tags.genre = tGenre;
  const tComment = pick('comment', 'description');
  if (tComment !== undefined) tags.comment = tComment;

  const hasCover =
    coverStreams.length > 0 ||
    Object.keys(rawTags).some(
      (k) => k === 'wm/picture' || k === 'metadata_block_picture' || k === 'coverart' || k === 'coverartmime'
    );

  let duration = num(format.duration);
  if (!(duration > 0)) duration = num(audio && audio.duration);
  if (!(duration > 0)) duration = num(realVideo[0] && realVideo[0].duration);
  if (!(duration > 0)) {
    for (const s of streams) {
      const v = num(s.duration);
      if (v > 0) {
        duration = v;
        break;
      }
    }
  }

  let bitrate = num(format.bit_rate);
  if (!(bitrate > 0)) bitrate = num(audio && audio.bit_rate);
  if (!(bitrate > 0) && duration > 0 && res.size > 0) bitrate = Math.round((res.size * 8) / duration);

  res.duration = Math.round(duration * 1e6) / 1e6;
  res.bitrate = Math.round(bitrate);
  res.sampleRate = audio ? Math.round(num(audio.sample_rate)) : 0;
  res.channels = audio ? Math.round(num(audio.channels)) : 0;
  res.codec = audio ? String(audio.codec_name || '') : '';
  res.formatName = formatName;
  res.hasVideo = realVideo.length > 0;
  res.hasCover = hasCover;
  res.tags = tags;

  if (!audio && realVideo.length === 0) {
    res.ok = false;
    res.error = '文件中没有音频或视频流';
    return;
  }
  res.ok = true;
}

/**
 * 探测媒体文件。永远 resolve（不抛异常）；失败时返回 { ok:false, ..., error }。
 * @param {string} filePath
 * @returns {Promise<object>} ProbeResult
 */
async function probeFile(filePath) {
  const res = baseProbeResult(filePath);
  try {
    if (!res.path) {
      res.error = '文件路径为空';
      return res;
    }
    let st;
    try {
      st = await fsp.stat(res.path);
    } catch (e) {
      res.error = '文件不存在或无法访问';
      return res;
    }
    res.size = st.size;
    if (!st.isFile()) {
      res.error = '不是有效的文件';
      return res;
    }
    if (st.size <= 0) {
      res.error = '文件为空（0 字节）';
      return res;
    }
    if (decrypt.isDecryptableExt(res.ext)) {
      // 平台加密格式：先解密到临时文件再探测，探测完立即清理
      const dec = decrypt.decryptToTempFile(res.path);
      if (!dec.ok) {
        res.error = '加密文件解密失败：' + (dec.error || '未知原因');
        return res;
      }
      try {
        const run = await runFfprobe(dec.path);
        if (!run.ok) {
          res.error = run.error;
          return res;
        }
        let data;
        try {
          data = JSON.parse(run.stdout || '{}');
        } catch (e) {
          res.error = '解析媒体信息失败';
          return res;
        }
        applyProbeData(res, data);
        res.size = st.size;
        res.decrypted = true;
        return res;
      } finally {
        decrypt.removeTempDir(dec.dir);
      }
    }
    if (isEncryptedExt(res.ext)) {
      res.error = '不支持的加密或专有格式（.' + res.ext + '），无法解析该文件';
      return res;
    }
    const run = await runFfprobe(res.path);
    if (!run.ok) {
      res.error = run.error;
      return res;
    }
    let data;
    try {
      data = JSON.parse(run.stdout || '{}');
    } catch (e) {
      res.error = '解析媒体信息失败';
      return res;
    }
    applyProbeData(res, data);
    res.size = st.size;
    return res;
  } catch (e) {
    res.ok = false;
    res.error = '解析文件失败：' + (e && e.message ? e.message : String(e));
    return res;
  }
}

// ---------------------------------------------------------------------------
// ffmpeg 参数构建
// ---------------------------------------------------------------------------
/**
 * 单个输入 -> 单个输出 的完整 ffmpeg 参数。
 * spec: { inputPath, outputPath, format, quality?, sampleRate?, channels?, volumePercent?,
 *         keepCover?, hasCover?, isVideo?, extraInputArgs?, extraOutputArgs? }
 */
function buildEncodeArgs(spec) {
  const s = spec && typeof spec === 'object' ? spec : {};
  const format = normalizeFormat(s.format);
  const info = FORMAT_INFO[format];
  if (!info) throw new Error('不支持的输出格式: ' + (format || '(空)'));
  if (!s.inputPath) throw new Error('缺少输入文件');
  if (!s.outputPath) throw new Error('缺少输出文件');

  const args = ['-hide_banner', '-nostdin', '-y', '-progress', 'pipe:1', '-nostats'];
  if (Array.isArray(s.extraInputArgs) && s.extraInputArgs.length) args.push.apply(args, s.extraInputArgs);
  args.push('-i', s.inputPath);

  // ---- 流映射 / 封面 ----
  const hasCover = !!s.hasCover;
  const isVideo = !!s.isVideo;
  const wantCover = !!s.keepCover && COVER_FORMATS.has(format) && hasCover && info.cover === true;
  if (wantCover) {
    args.push('-map', '0:a:0', '-map', '0:v?', '-c:v', 'copy', '-disposition:v', 'attached_pic');
    if (format === 'mp3') args.push('-id3v2_version', '3');
  } else if (isVideo || hasCover) {
    args.push('-map', '0:a:0', '-vn');
  } else {
    args.push('-map', '0:a:0');
  }

  // ---- 元数据映射（跨容器保留标签；ogg/opus 流级标签显式写入全局标签）----
  args.push('-map_metadata', '0');
  const inExt = extOf(s.inputPath);
  if ((inExt === 'ogg' || inExt === 'opus') && format !== 'ogg' && format !== 'opus') {
    args.push('-map_metadata:g', '0:s:a:0');
  }

  // ---- 编码器 / 码率 ----
  args.push.apply(args, codecOutputArgs(format, s.quality));

  // ---- 采样率 / 声道（amr 强制 8000Hz 单声道）----
  const sr = Math.round(Number(s.sampleRate) || 0);
  const ch = Math.round(Number(s.channels) || 0);
  if (info.forceAr) args.push('-ar', String(info.forceAr));
  else if (sr > 0) args.push('-ar', String(sr));
  if (info.forceAc) args.push('-ac', String(info.forceAc));
  else if (ch > 0) args.push('-ac', String(Math.min(2, Math.max(1, ch))));

  // ---- 音量滤镜 ----
  const vol = normalizeVolume(s.volumePercent);
  if (vol !== null) args.push('-af', 'volume=' + vol);

  // ---- 强制封装格式（m4r / aac / aif 等）----
  if (info.muxer) args.push.apply(args, info.muxer);

  if (Array.isArray(s.extraOutputArgs) && s.extraOutputArgs.length) args.push.apply(args, s.extraOutputArgs);

  args.push(s.outputPath);
  return args;
}

/**
 * 分割单个片段：先 -ss 定位，再 -t 限长，重新编码以保证切点准确。
 * spec: { inputPath, outputPath, format, start, length, quality?, sampleRate?, channels?, volumePercent? }
 */
function buildSplitPartArgs(spec) {
  const s = spec && typeof spec === 'object' ? spec : {};
  const start = Math.max(0, Number(s.start) || 0);
  const length = Number(s.length);
  return buildEncodeArgs({
    inputPath: s.inputPath,
    outputPath: s.outputPath,
    format: s.format,
    quality: s.quality,
    sampleRate: s.sampleRate,
    channels: s.channels,
    volumePercent: s.volumePercent,
    keepCover: false,
    hasCover: false,
    isVideo: false,
    extraInputArgs: ['-ss', fmtSeconds(start)],
    extraOutputArgs: isFinite(length) && length > 0 ? ['-t', fmtSeconds(length)] : [],
  });
}

/**
 * 合并：所有输入用 filter_complex 统一采样率/声道布局后 concat，再编码为目标格式。
 * spec: { inputs:[{path, sampleRate?, channels?}], outputPath, format, quality?, sampleRate?, channels?, volumePercent? }
 */
function buildMergeArgs(spec) {
  const s = spec && typeof spec === 'object' ? spec : {};
  const format = normalizeFormat(s.format);
  const info = FORMAT_INFO[format];
  if (!info) throw new Error('不支持的输出格式: ' + (format || '(空)'));
  const inputs = Array.isArray(s.inputs) ? s.inputs.filter((x) => x && x.path) : [];
  if (!inputs.length) throw new Error('没有可合并的输入文件');
  if (!s.outputPath) throw new Error('缺少输出文件');

  const args = ['-hide_banner', '-nostdin', '-y', '-progress', 'pipe:1', '-nostats'];
  for (const inp of inputs) args.push('-i', inp.path);

  // 统一目标采样率：用户指定 > 各输入最大值 > 44100；amr 强制 8000
  let sr = Math.round(Number(s.sampleRate) || 0);
  if (!(sr > 0)) {
    for (const inp of inputs) sr = Math.max(sr, Math.round(Number(inp.sampleRate) || 0));
  }
  if (!(sr > 0)) sr = 44100;
  if (info.forceAr) sr = info.forceAr;

  // 统一声道布局：用户指定 > 有任一双声道则 stereo 否则 mono；amr 强制单声道
  let ch = Math.round(Number(s.channels) || 0);
  if (!(ch > 0)) ch = inputs.some((inp) => (Number(inp.channels) || 0) >= 2) ? 2 : 1;
  ch = Math.min(2, Math.max(1, ch));
  if (info.forceAc) ch = info.forceAc;
  const layout = ch === 1 ? 'mono' : 'stereo';

  const chains = [];
  for (let i = 0; i < inputs.length; i++) {
    chains.push(
      '[' + i + ':a:0]aresample=' + sr + ',aformat=sample_fmts=fltp:channel_layouts=' + layout + ',asetpts=PTS-STARTPTS[m' + i + ']'
    );
  }
  const labels = inputs.map((_, i) => '[m' + i + ']').join('');
  let graph = chains.join(';') + ';' + labels + 'concat=n=' + inputs.length + ':v=0:a=1[acat]';
  let mapLabel = '[acat]';
  const vol = normalizeVolume(s.volumePercent);
  if (vol !== null) {
    graph += ';[acat]volume=' + vol + '[avol]';
    mapLabel = '[avol]';
  }

  args.push('-filter_complex', graph, '-map', mapLabel);
  args.push.apply(args, codecOutputArgs(format, s.quality));
  if (info.forceAr) args.push('-ar', String(info.forceAr));
  else if (Number(s.sampleRate) > 0) args.push('-ar', String(Math.round(Number(s.sampleRate))));
  if (info.forceAc) args.push('-ac', String(info.forceAc));
  else if (Number(s.channels) > 0) args.push('-ac', String(ch));
  if (info.muxer) args.push.apply(args, info.muxer);
  args.push(s.outputPath);
  return args;
}

// ---------------------------------------------------------------------------
// 任务计划 buildTaskArgs
// ---------------------------------------------------------------------------
function cacheGet(cache, key) {
  if (!cache) return null;
  if (typeof cache.get === 'function') {
    const v = cache.get(key);
    return v || null;
  }
  if (typeof cache === 'object' && Object.prototype.hasOwnProperty.call(cache, key)) return cache[key] || null;
  return null;
}

function buildSplitGroup(itemId, inputPath, probe, opts, reserved) {
  const fail = (error) => ({ kind: 'error', itemId, inputPath, error });
  if (!probe.codec) return fail('文件中没有可用的音频流');
  const srcExt = String(probe.ext || extOf(inputPath)).toLowerCase();
  const requested = normalizeFormat(opts.format);
  const fmt = requested || srcExt;
  const info = FORMAT_INFO[fmt];
  if (requested && !info) return fail('不支持的输出格式: ' + requested);
  if (!info) return fail('无法保持原格式 .' + srcExt + ' 进行分割，请选择输出格式（如 mp3 / wav / flac）');
  const duration = Number(probe.duration) || 0;
  if (!(duration > 0)) return fail('无法确定音频时长，无法分割');

  const MAX_PARTS = 2000;
  const rawMode = String(opts.splitMode || '').toLowerCase();
  const mode = rawMode === 'count' ? 'count' : rawMode === 'range' ? 'range' : 'duration';
  const ranges = [];
  if (mode === 'count') {
    const n = Math.floor(Number(opts.splitCount));
    if (!isFinite(n) || n < 1) return fail('分割段数无效（必须为大于 0 的整数）');
    if (n > MAX_PARTS) return fail('分割段数过多（最多 ' + MAX_PARTS + ' 段）');
    const seg = duration / n;
    for (let i = 0; i < n; i++) {
      const start = i * seg;
      const len = i === n - 1 ? duration - start : seg;
      if (len > 1e-4) ranges.push({ start, length: len });
    }
  } else if (mode === 'range') {
    const start = Math.max(0, Number(opts.splitStart) || 0);
    const rawEnd = Number(opts.splitEnd);
    const end = isFinite(rawEnd) && rawEnd > 0 ? Math.min(duration, rawEnd) : duration;
    if (start >= duration || !(end > start + 0.05)) {
      return fail('裁剪时间区间无效（结束时间需大于开始时间且在音频总时长内）');
    }
    ranges.push({ start, length: end - start });
  } else {
    const seg = Number(opts.splitDuration);
    if (!isFinite(seg) || !(seg > 0)) return fail('每段时长无效（必须大于 0 秒）');
    const count = Math.ceil((duration - 1e-4) / seg);
    if (count > MAX_PARTS) return fail('分段数量过多（' + count + ' 段，最多 ' + MAX_PARTS + ' 段），请增大每段时长');
    for (let i = 0; i < count; i++) {
      const start = i * seg;
      const len = Math.min(seg, duration - start);
      if (len > 1e-4) ranges.push({ start, length: len });
    }
  }
  if (!ranges.length) return fail('分割参数未产生任何输出片段');

  // 输出目录 / 命名：range 模式 <base>_clip.<ext>；其余 <base>_part1.<ext>…；整组统一防冲突
  const dir = resolveOutputDir(inputPath, opts);
  try {
    ensureDir(dir);
  } catch (e) {
    return fail('无法创建输出目录：' + (e && e.message ? e.message : String(e)));
  }
  const srcBase = path.basename(inputPath, path.extname(inputPath));
  const avoid = new Set([normKey(inputPath)]);
  addAvoid(avoid, reserved);
  let targets = null;
  for (let k = 0; k < 10000; k++) {
    const stem = k === 0 ? srcBase : srcBase + ' (' + k + ')';
    const cand =
      mode === 'range'
        ? [path.join(dir, stem + '_clip.' + fmt)]
        : ranges.map((_, i) => path.join(dir, stem + '_part' + (i + 1) + '.' + fmt));
    if (cand.every((p) => isFreePath(p, avoid))) {
      targets = cand;
      break;
    }
  }
  if (!targets) return fail('无法生成不冲突的输出文件名');
  for (const t of targets) reserved.add(normKey(t));

  const parts = [];
  try {
    // 加密格式使用解密后的临时文件作为 ffmpeg 输入，输出命名仍沿用原文件名
    const mediaPath = (probe && probe.decodedPath) || inputPath;
    const sr = Math.round(Number(opts.sampleRate) || 0);
    const ch = Math.round(Number(opts.channels) || 0);
    const vol = normalizeVolume(opts.volumePercent);
    const canStreamCopy = opts.splitCopy === true && extOf(mediaPath) === fmt && !(sr > 0) && !(ch > 0) && vol === null;
    for (let i = 0; i < ranges.length; i++) {
      const r = ranges[i];
      const encodeArgs = buildSplitPartArgs({
        inputPath: mediaPath,
        outputPath: targets[i],
        format: fmt,
        quality: opts.quality,
        sampleRate: opts.sampleRate,
        channels: opts.channels,
        volumePercent: opts.volumePercent,
        start: r.start,
        length: r.length,
      });
      if (canStreamCopy) {
        const copyArgs = [
          '-hide_banner',
          '-nostdin',
          '-y',
          '-progress',
          'pipe:1',
          '-nostats',
          '-ss',
          fmtSeconds(r.start),
          '-i',
          mediaPath,
          '-t',
          fmtSeconds(r.length),
          '-map',
          '0:a:0',
          '-vn',
          '-c:a',
          'copy',
          ...(info.muxer || []),
          targets[i],
        ];
        parts.push({ outputPath: targets[i], args: copyArgs, fallbackArgs: encodeArgs, start: r.start, length: r.length });
      } else {
        parts.push({ outputPath: targets[i], args: encodeArgs, start: r.start, length: r.length });
      }
    }
  } catch (e) {
    return fail(e && e.message ? e.message : String(e));
  }
  return {
    kind: 'split',
    itemId,
    inputPath,
    format: fmt,
    ext: fmt,
    duration,
    parts,
    outputs: targets,
    deleteSource: !!opts.deleteSourceFile,
    probe,
  };
}

function buildMergePlan(list, opts, getProbe, resolver) {
  if (list.length > MAX_MERGE) {
    return {
      ok: false,
      type: 'merge',
      error: '一次最多合并 ' + MAX_MERGE + ' 个文件（当前 ' + list.length + ' 个），请分批处理',
      groups: [],
    };
  }
  const requested = normalizeFormat(opts.mergeFormat);
  const fmt = requested || 'mp3';
  const info = FORMAT_INFO[fmt];
  if (!info) return { ok: false, type: 'merge', error: '不支持的合并输出格式: ' + opts.mergeFormat, groups: [] };

  const probes = [];
  const paths = [];
  for (const raw of list) {
    const inputPath = typeof raw.path === 'string' ? raw.path : String(raw.path == null ? '' : raw.path);
    const name = path.basename(inputPath || '');
    if (!inputPath) return { ok: false, type: 'merge', error: '合并列表中存在空文件路径', groups: [] };
    const probe = getProbe(inputPath);
    if (!probe || !probe.ok) {
      return {
        ok: false,
        type: 'merge',
        error: '无法合并：文件“' + name + '”' + (probe && probe.error ? '：' + probe.error : '不存在或无法解析'),
        groups: [],
      };
    }
    if (!probe.codec) return { ok: false, type: 'merge', error: '无法合并：文件“' + name + '”中没有可用的音频流', groups: [] };
    probes.push(probe);
    paths.push(inputPath);
  }

  const baseName = sanitizeBaseName(opts.mergeName, fmt) || defaultMergeName();
  const reserved = new Set();
  let targetPath;
  try {
    targetPath = resolveWith(resolver, {
      type: 'merge',
      sourcePath: paths[0],
      options: opts,
      ext: fmt,
      baseName,
      suffix: '',
      reserved,
      items: list,
      probes,
    });
  } catch (e) {
    return { ok: false, type: 'merge', error: '无法确定输出路径：' + (e && e.message ? e.message : String(e)), groups: [] };
  }
  if (!targetPath) return { ok: false, type: 'merge', error: '无法确定输出路径', groups: [] };
  try {
    ensureDir(path.dirname(targetPath));
  } catch (e) {
    return { ok: false, type: 'merge', error: '无法创建输出目录：' + (e && e.message ? e.message : String(e)), groups: [] };
  }

  const inputs = paths.map((p, i) => ({
    path: probes[i].decodedPath || p,
    sampleRate: probes[i].sampleRate,
    channels: probes[i].channels,
    duration: probes[i].duration,
  }));
  let args;
  try {
    args = buildMergeArgs({
      inputs,
      outputPath: targetPath,
      format: fmt,
      quality: opts.mergeQuality !== undefined && opts.mergeQuality !== null && opts.mergeQuality !== '' ? opts.mergeQuality : opts.quality,
      sampleRate: opts.sampleRate,
      channels: opts.channels,
      volumePercent: opts.volumePercent,
    });
  } catch (e) {
    return { ok: false, type: 'merge', error: e && e.message ? e.message : String(e), groups: [] };
  }
  const totalDuration = inputs.reduce((sum, x) => sum + (Number(x.duration) || 0), 0);
  return {
    ok: true,
    type: 'merge',
    groups: [
      {
        kind: 'merge',
        itemIds: list.map((it) => it.id),
        items: list.map((it, i) => ({ id: it.id, path: paths[i], duration: probes[i].duration })),
        inputPath: paths[0],
        outputPath: targetPath,
        outputs: [targetPath],
        args,
        format: fmt,
        duration: totalDuration,
        deleteSource: false,
        probes,
      },
    ],
  };
}

/**
 * 生成整个任务的执行计划（只构建参数，不执行 ffmpeg）。
 *
 * @param {'convert'|'video2audio'|'compress'|'split'|'merge'} type
 * @param {Array<{id:string,path:string}>} items
 * @param {object} options   TaskPayload.options
 * @param {Map<string,object>|object} probeCache  已探测结果（key 为文件路径，值为 probeFile 的返回值）
 * @param {Function} [outputResolver] (info)=>targetPath，默认按契约规则解析并自动防冲突
 * @returns {{ok:boolean, type:string, error?:string, groups:Array}}
 *   groups[i]：
 *     - { kind:'encode', itemId, inputPath, outputPath, outputs, format, args, fallbackArgs, duration, deleteSource }
 *     - { kind:'split',  itemId, inputPath, format, ext, duration, parts:[{outputPath,args,start,length}], outputs, deleteSource }
 *     - { kind:'merge',  itemIds, items, inputPath, outputPath, outputs, format, args, duration }
 *     - { kind:'error',  itemId, inputPath, error }
 */
function buildTaskArgs(type, items, options, probeCache, outputResolver) {
  const typeStr = String(type == null ? '' : type).trim().toLowerCase();
  const opts = options && typeof options === 'object' ? options : {};
  const list = Array.isArray(items) ? items.filter((it) => it && typeof it === 'object') : [];
  const cache = probeCache || null;
  const resolver = typeof outputResolver === 'function' ? outputResolver : defaultOutputResolver;
  const getProbe = (p) => cacheGet(cache, p) || cacheGet(cache, normKey(p));
  const reserved = new Set();
  const groups = [];

  if (['convert', 'video2audio', 'compress', 'split', 'merge'].indexOf(typeStr) < 0) {
    return { ok: false, type: typeStr, error: '不支持的任务类型: ' + type, groups: [] };
  }
  if (!list.length) return { ok: false, type: typeStr, error: '没有需要处理的文件', groups: [] };

  if (typeStr === 'merge') return buildMergePlan(list, opts, getProbe, resolver);

  for (let index = 0; index < list.length; index++) {
    const raw = list[index];
    const itemId = raw.id;
    const inputPath = typeof raw.path === 'string' ? raw.path : String(raw.path == null ? '' : raw.path);
    const pushErr = (error) => groups.push({ kind: 'error', itemId, inputPath, error });
    if (!inputPath) {
      pushErr('文件路径为空');
      continue;
    }
    let probe = null;
    try {
      probe = getProbe(inputPath);
    } catch (e) {
      probe = null;
    }
    if (!probe) {
      pushErr('未找到文件探测信息');
      continue;
    }
    if (!probe.ok) {
      pushErr(probe.error || '无法解析输入文件');
      continue;
    }

    if (typeStr === 'split') {
      groups.push(buildSplitGroup(itemId, inputPath, probe, opts, reserved));
      continue;
    }

    // convert / video2audio / compress
    if (!probe.codec) {
      pushErr('文件中没有可用的音频流');
      continue;
    }
    const srcExt = String(probe.ext || extOf(inputPath)).toLowerCase();
    let fmt = normalizeFormat(opts.format);
    if (typeStr === 'video2audio' && !fmt) {
      pushErr('请选择输出音频格式');
      continue;
    }
    if (!fmt) fmt = srcExt; // compress：'' = 与原音频一致
    const info = FORMAT_INFO[fmt];
    if (!info) {
      pushErr('不支持的输出格式: ' + (fmt || '(未知)'));
      continue;
    }

    const wantCover =
      typeStr !== 'video2audio' && !!opts.keepCover && COVER_FORMATS.has(fmt) && !!probe.hasCover && info.cover === true;

    let targetPath;
    try {
      targetPath = resolveWith(resolver, {
        type: typeStr,
        sourcePath: inputPath,
        options: opts,
        ext: fmt,
        baseName: null,
        suffix: '',
        reserved,
        item: raw,
        index,
        probe,
      });
    } catch (e) {
      pushErr('无法确定输出路径：' + (e && e.message ? e.message : String(e)));
      continue;
    }
    if (!targetPath) {
      pushErr('无法确定输出路径');
      continue;
    }
    reserved.add(normKey(targetPath));
    try {
      ensureDir(path.dirname(targetPath));
    } catch (e) {
      pushErr('无法创建输出目录：' + (e && e.message ? e.message : String(e)));
      continue;
    }

    const spec = {
      inputPath: probe.decodedPath || inputPath, // 加密格式：输入为解密后的临时文件
      outputPath: targetPath,
      format: fmt,
      quality: opts.quality,
      sampleRate: opts.sampleRate,
      channels: opts.channels,
      volumePercent: opts.volumePercent,
      keepCover: wantCover,
      hasCover: !!probe.hasCover,
      isVideo: !!probe.hasVideo,
    };
    let args;
    let fallbackArgs = null;
    try {
      args = buildEncodeArgs(spec);
      // 保留封面映射失败时（如 ogg 容器不支持附加图片）回退为不带封面的转换
      if (wantCover) fallbackArgs = buildEncodeArgs(Object.assign({}, spec, { keepCover: false }));
    } catch (e) {
      pushErr(e && e.message ? e.message : String(e));
      continue;
    }
    groups.push({
      kind: 'encode',
      itemId,
      inputPath,
      outputPath: targetPath,
      outputs: [targetPath],
      format: fmt,
      args,
      fallbackArgs,
      coverActive: wantCover,
      duration: Number(probe.duration) || 0,
      deleteSource: !!opts.deleteSourceFile,
      probe,
    });
  }
  return { ok: true, type: typeStr, groups };
}

module.exports = {
  FFMPEG,
  FFPROBE,
  STATUS,
  FORMAT_INFO,
  COVER_FORMATS,
  AMR_RATES,
  extOf,
  normalizeFormat,
  isSupportedFormat,
  isEncryptedExt,
  normalizeVolume,
  codecOutputArgs,
  ensureDir,
  samePath,
  resolveOutputDir,
  resolveOutputTarget,
  uniquePath,
  defaultOutputResolver,
  sanitizeBaseName,
  defaultMergeName,
  probeFile,
  buildEncodeArgs,
  buildSplitPartArgs,
  buildMergeArgs,
  buildTaskArgs,
};
