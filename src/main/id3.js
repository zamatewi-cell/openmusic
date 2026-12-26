'use strict';

/**
 * OpenMusic ID3 信息读写模块（纯 Node，不依赖 electron）
 *
 * 导出：
 *   id3Read(filePath)          → Promise<{ ok, tags?: {title,artist,album,year,genre,comment,track}, cover?: {mime,dataUrl,size}|null, error? }>
 *   id3Write(filePath, tags)   → Promise<{ ok, error? }>
 *
 * 实现：
 *   - 读取：ffprobe JSON（format.tags，缺失字段回退到音频流 tags），大小写不敏感映射
 *           title/artist/album/date→year/genre/comment/track；
 *           封面在顶层 cover 字段返回（mp3 用 node-id3，非 mp3 有内嵌图片流时用 ffmpeg image2pipe 提取）。
 *   - 写入：mp3 用 node-id3（先读出原有标签，保留封面等本模块不编辑的帧，支持 coverPath / removeCover）；
 *           ID3_WRITABLE_EXTS 中的其它格式用 ffmpeg 重封装（-c copy -metadata key=value，支持 coverPath / removeCover）
 *           写临时文件后替换原文件；不在此列表的格式返回不支持错误。
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const OM_CONST = require('../shared/constants.js');
const { FFMPEG, FFPROBE } = require('./ffmpeg.js');

// 可写入 ID3/元数据的格式：mp3 用 node-id3，其余用 ffmpeg 重封装
// 说明：flac/m4a/ogg/wma/opus/mka 实测可完整写入并清除全部字段；
// aac(ADTS)/mp2/aiff 经 ffmpeg 无法保留全部标签，故按不支持处理。
const ID3_WRITABLE_EXTS = (Array.isArray(OM_CONST && OM_CONST.ID3_WRITABLE_EXTS)
  ? OM_CONST.ID3_WRITABLE_EXTS
  : ['mp3', 'flac', 'm4a', 'ogg', 'wma', 'opus', 'mka']
).map((x) => String(x).toLowerCase());

const FFMPEG_TAG_EXTS = ID3_WRITABLE_EXTS.filter((x) => x !== 'mp3');

const UNSUPPORTED_EXT_ERROR = '该格式不支持修改 ID3 信息（支持 ' + ID3_WRITABLE_EXTS.join(' / ') + '）';

// mp3 写入时从原有标签原样保留的帧（node-id3 write() 支持的别名键，见其 README「Supported aliases/fields」）。
// 不含本模块编辑的 7 个字段，也不含 recordingTime(TDRC) 与 date(TDAT)：year 统一写为 TYER，
// 而 ffprobe 会把 TDAT 拼进 date 导致年份回读错误。
const MP3_PRESERVED_KEYS = [
  'composer', 'performerInfo', 'conductor', 'remixArtist', 'bpm', 'initialKey', 'copyright', 'publisher',
  'partOfSet', 'encodedBy', 'encodingTechnology', 'language', 'subtitle', 'contentGroup', 'mediaType', 'ISRC',
  'textWriter', 'originalTitle', 'originalFilename', 'originalTextwriter', 'originalArtist', 'originalYear',
  'fileOwner', 'recordingDates', 'internetRadioName', 'internetRadioOwner', 'size', 'fileType', 'time',
  'playlistDelay', 'encodingTime', 'originalReleaseTime', 'releaseTime', 'taggingTime', 'involvedPeopleList',
  'musicianCreditsList', 'mood', 'producedNotice', 'albumSortOrder', 'performerSortOrder', 'titleSortOrder',
  'setSubtitle',
  'image', 'unsynchronisedLyrics', 'synchronisedLyrics', 'userDefinedText', 'popularimeter', 'private',
  'uniqueFileIdentifier', 'chapter', 'tableOfContents', 'eventTimingCodes', 'commercialFrame', 'generalObject',
  'commercialUrl', 'copyrightUrl', 'fileUrl', 'artistUrl', 'audioSourceUrl', 'radioStationUrl', 'paymentUrl',
  'publisherUrl', 'userDefinedUrl',
];

// 这些容器（Ogg 系）的标签存放在音频流上，需用 -metadata:s:a:0 覆盖/清除
const STREAM_META_EXTS = ['ogg', 'opus'];

const TAG_FIELDS = ['title', 'artist', 'album', 'year', 'genre', 'comment', 'track'];

// 输出字段 → ffprobe 标签候选（小写，按优先级）
const PROBE_KEY_CANDIDATES = {
  title: ['title'],
  artist: ['artist'],
  album: ['album'],
  year: ['date', 'year'],
  genre: ['genre'],
  comment: ['comment'],
  track: ['track', 'tracknumber'],
};

// 输出字段 → ffmpeg -metadata 的键名
const FFMPEG_META_KEYS = {
  title: 'title',
  artist: 'artist',
  album: 'album',
  year: 'date',
  genre: 'genre',
  comment: 'comment',
  track: 'track',
};

/* ------------------------------ 工具函数 ------------------------------ */

function execFileAsync(file, args, options) {
  const isBuffer = !!(options && options.encoding === 'buffer');
  return new Promise((resolve) => {
    try {
      execFile(file, args, options, (error, stdout, stderr) => {
        const out = isBuffer ? (Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || '')) : String(stdout || '');
        const errText = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr || '');
        if (error) {
          resolve({ ok: false, error, stdout: out, stderr: errText });
        } else {
          resolve({ ok: true, stdout: out, stderr: errText });
        }
      });
    } catch (err) {
      resolve({ ok: false, error: err, stdout: isBuffer ? Buffer.alloc(0) : '', stderr: '' });
    }
  });
}

/** 按图片文件头魔数识别 MIME 类型，未识别返回 null */
function detectImageMimeByMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8
    && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47
    && buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A
  ) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) {
    return 'image/jpeg';
  }
  // WebP: RIFF....WEBP
  if (
    buf.length >= 12
    && buf.toString('ascii', 0, 4) === 'RIFF'
    && buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  // GIF: GIF87a / GIF89a
  if (buf.length >= 6 && buf.toString('ascii', 0, 4) === 'GIF8') {
    return 'image/gif';
  }
  return null;
}

/** 归一化图片 MIME（兼容 'jpeg'/'png'、扩展名、完整 MIME 与魔数兜底） */
function normalizeImageMime(rawMime, buf, filePath) {
  const byMagic = detectImageMimeByMagic(buf);
  if (byMagic) return byMagic;
  const s = String(rawMime || '').trim().toLowerCase();
  if (s === 'jpg' || s === 'jpeg' || s === 'image/jpg' || s === 'image/jpeg') return 'image/jpeg';
  if (s === 'png' || s === 'image/png') return 'image/png';
  if (s === 'webp' || s === 'image/webp') return 'image/webp';
  if (s === 'gif' || s === 'image/gif') return 'image/gif';
  if (s === 'bmp' || s === 'image/bmp') return 'image/bmp';
  if (s.startsWith('image/')) return s;
  if (filePath) {
    const ext = path.extname(filePath).slice(1).toLowerCase();
    if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
    if (ext === 'png') return 'image/png';
    if (ext === 'webp') return 'image/webp';
    if (ext === 'gif') return 'image/gif';
    if (ext === 'bmp') return 'image/bmp';
  }
  return 'image/jpeg';
}

/** 将封面 Buffer 封装为前端可用的 { mime, dataUrl, size } 对象 */
function buildCoverObject(buf, rawMime) {
  if (!Buffer.isBuffer(buf) || !buf.length) return null;
  const mime = normalizeImageMime(rawMime, buf);
  return {
    mime,
    dataUrl: 'data:' + mime + ';base64,' + buf.toString('base64'),
    size: buf.length,
  };
}

/** 判断 ffprobe 结果中是否包含内嵌封面流（含 ASF/WMA 图片流兼容） */
function hasEmbeddedCoverStream(data, ext) {
  const streams = (data && Array.isArray(data.streams)) ? data.streams : [];
  const fmtName = String((data && data.format && data.format.format_name) || '').toLowerCase();
  const isAsf = fmtName.includes('asf') || ext === 'wma';
  return streams.some((s) => {
    if (!s) return false;
    if (s.disposition && Number(s.disposition.attached_pic) === 1) return true;
    if (isAsf && s.codec_type === 'video') return true;
    return false;
  });
}

/** 读取 mp3 封面（失败静默返回 null） */
function readMp3Cover(abs) {
  try {
    // eslint-disable-next-line global-require
    const NodeID3 = require('node-id3');
    const existing = NodeID3.read(abs);
    const img = existing && existing.image;
    if (!img || typeof img !== 'object') return null;
    if (!Buffer.isBuffer(img.imageBuffer) || !img.imageBuffer.length) return null;
    return buildCoverObject(img.imageBuffer, img.mime);
  } catch (_err) {
    return null;
  }
}

/** 非 mp3：通过 ffmpeg image2pipe 提取内嵌封面（失败静默返回 null） */
async function readFfmpegCover(abs, data, ext) {
  if (!hasEmbeddedCoverStream(data, ext)) return null;
  const res = await execFileAsync(FFMPEG, [
    '-v', 'error',
    '-nostdin',
    '-i', abs,
    '-an',
    '-map', '0:v:0',
    '-c:v', 'copy',
    '-f', 'image2pipe',
    '-',
  ], {
    encoding: 'buffer',
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
    timeout: 15000,
  });
  if (!res.ok || !Buffer.isBuffer(res.stdout) || !res.stdout.length) return null;
  return buildCoverObject(res.stdout, null);
}

/** 从 execFile 失败结果提取简短的中文/原始错误信息 */
function describeExecError(res) {
  const err = res && res.error;
  let msg = '';
  if (res && res.stderr) {
    const lines = res.stderr.trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (lines.length) msg = lines[lines.length - 1];
  }
  if (!msg && err) {
    if (err.code === 'ENOENT') msg = '找不到可执行文件';
    else if (err.killed || err.signal) msg = '执行超时或已被终止';
    else msg = err.message || String(err);
  }
  return msg;
}

/** 任意 ffprobe 标签值 → 字符串 */
function toTagString(v) {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Buffer.isBuffer(v)) return v.toString('utf8');
  if (Array.isArray(v)) return v.map(toTagString).filter((s) => s !== '').join(' / ');
  if (typeof v === 'object') {
    if (typeof v.text === 'string') return v.text;
    try {
      return JSON.stringify(v);
    } catch (_err) {
      return String(v);
    }
  }
  return String(v);
}

/** ffprobe tags 对象 → 全小写键 map（重复键优先保留非空值） */
function lowerTagMap(tags) {
  const map = {};
  if (tags && typeof tags === 'object' && !Array.isArray(tags)) {
    for (const key of Object.keys(tags)) {
      const lk = String(key).toLowerCase();
      const val = toTagString(tags[key]);
      if (val !== '' || !(lk in map)) map[lk] = val;
    }
  }
  return map;
}

/** 从 ffprobe JSON 提取 {title,artist,album,year,genre,comment,track} */
function extractTags(data) {
  const formatMap = lowerTagMap(data && data.format && data.format.tags);
  const streams = (data && Array.isArray(data.streams)) ? data.streams : [];
  // 音频流优先，其次其它流
  const sortedStreams = streams.slice().sort((a, b) => {
    const ao = (a && a.codec_type === 'audio') ? 0 : 1;
    const bo = (b && b.codec_type === 'audio') ? 0 : 1;
    return ao - bo;
  });
  const maps = [formatMap];
  for (const s of sortedStreams) {
    if (s && s.tags) maps.push(lowerTagMap(s.tags));
  }

  const tags = {};
  for (const field of TAG_FIELDS) {
    const candidates = PROBE_KEY_CANDIDATES[field] || [field];
    let value = '';
    for (const map of maps) {
      for (const key of candidates) {
        if (map[key]) {
          value = map[key];
          break;
        }
      }
      if (value) break;
    }
    tags[field] = value;
  }
  return tags;
}

/** 归一化待写入的 tags（空串/空白 = 清除该字段） */
function normalizeWriteTags(tags) {
  const src = (tags && typeof tags === 'object' && !Array.isArray(tags)) ? tags : {};
  const out = {};
  for (const field of TAG_FIELDS) {
    let v = src[field];
    if (v === undefined || v === null) v = '';
    else v = String(v);
    // 去掉 NUL 与首尾空白（ffmpeg 元数据不能包含 NUL）
    v = v.replace(/\u0000/g, '').trim();
    out[field] = v;
  }
  return out;
}

/** 解析目标路径并校验文件存在；失败返回 { error } */
function resolveExistingFile(filePath) {
  if (!filePath || typeof filePath !== 'string') return { error: '无效的文件路径' };
  const abs = path.resolve(filePath);
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch (_err) {
    return { error: '文件不存在或无法访问' };
  }
  if (!stat.isFile()) return { error: '不是有效的文件' };
  return { abs, ext: path.extname(abs).slice(1).toLowerCase() };
}

function cleanupFile(p) {
  if (!p) return;
  try {
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch (_err) {
    // 清理失败忽略
  }
}

/** 用临时文件覆盖原文件（Windows 原文件被占用时先删后改名，最后兜底复制） */
function replaceFile(tmpPath, targetPath) {
  try {
    fs.renameSync(tmpPath, targetPath);
    return;
  } catch (_err) {
    // 继续尝试
  }
  try {
    fs.unlinkSync(targetPath);
  } catch (_err) {
    // 可能因占用删除失败，继续尝试 rename / copy
  }
  try {
    fs.renameSync(tmpPath, targetPath);
    return;
  } catch (_err) {
    // 继续尝试复制覆盖
  }
  fs.copyFileSync(tmpPath, targetPath);
  cleanupFile(tmpPath);
}

/* ------------------------------ ID3 读取 ------------------------------ */

/**
 * 读取音频文件的标签信息（含顶层 cover 字段，不污染 tags 结构）
 * @param {string} filePath
 * @returns {Promise<{ ok: boolean, tags?: object, cover?: { mime: string, dataUrl: string, size: number }|null, error?: string }>}
 */
async function id3Read(filePath) {
  try {
    const target = resolveExistingFile(filePath);
    if (target.error) return { ok: false, error: target.error };

    const res = await execFileAsync(FFPROBE, [
      '-v', 'error',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      target.abs,
    ], {
      timeout: 15000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      encoding: 'utf8',
    });

    if (!res.ok) {
      const msg = describeExecError(res);
      return { ok: false, error: '读取 ID3 信息失败' + (msg ? '：' + msg : '') };
    }

    let data;
    try {
      data = JSON.parse(res.stdout || '{}');
    } catch (_err) {
      return { ok: false, error: '读取 ID3 信息失败：解析 ffprobe 输出出错' };
    }

    const tags = extractTags(data);
    let cover = null;
    try {
      if (target.ext === 'mp3') {
        cover = readMp3Cover(target.abs);
      } else {
        cover = await readFfmpegCover(target.abs, data, target.ext);
      }
    } catch (_err) {
      cover = null;
    }

    return { ok: true, tags, cover };
  } catch (err) {
    return { ok: false, error: '读取 ID3 信息失败：' + ((err && err.message) || '未知错误') };
  }
}

/* ------------------------------ ID3 写入 ------------------------------ */

/** 解析可选封面操作参数：{ removeCover: boolean, coverPath: string|null } */
function normalizeCoverAction(tags) {
  const src = (tags && typeof tags === 'object' && !Array.isArray(tags)) ? tags : {};
  if (src.removeCover === true) {
    return { removeCover: true, coverPath: null };
  }
  if (typeof src.coverPath === 'string' && src.coverPath.trim()) {
    const resolved = path.resolve(src.coverPath.trim());
    try {
      const stat = fs.statSync(resolved);
      if (stat.isFile()) return { removeCover: false, coverPath: resolved };
    } catch (_err) {
      // 文件不存在则忽略新封面，保持原有封面
    }
  }
  return { removeCover: false, coverPath: null };
}

/**
 * mp3：使用 node-id3 同步写入。
 * write() 会整块重建 ID3v2 标签，因此先读出原有标签，把本模块不编辑的帧（封面、作曲等）带入新标签；
 * 用户清空的字段不写入即被清除，绝不从原有标签回填。
 * 支持可选封面操作：removeCover === true 移除封面；coverPath 替换封面。
 */
function writeMp3Tags(abs, t, coverAction) {
  let NodeID3;
  try {
    // eslint-disable-next-line global-require
    NodeID3 = require('node-id3');
  } catch (_err) {
    return { ok: false, error: '写入 ID3 信息失败：缺少 node-id3 依赖' };
  }

  let existing;
  try {
    existing = NodeID3.read(abs);
  } catch (err) {
    return { ok: false, error: '写入 ID3 信息失败：读取原有 ID3 标签出错：' + ((err && err.message) || '未知错误') };
  }
  if (!existing || typeof existing !== 'object' || Array.isArray(existing)) existing = {};

  // write() 不会写回 existing.raw（createBufferFromTags 跳过长度不为 4 的键），只按白名单复制别名键
  const payload = {};
  for (const key of MP3_PRESERVED_KEYS) {
    if (existing[key] !== undefined && existing[key] !== null) payload[key] = existing[key];
  }

  if (t.title) payload.title = t.title;
  else delete payload.title;
  if (t.artist) payload.artist = t.artist;
  else delete payload.artist;
  if (t.album) payload.album = t.album;
  else delete payload.album;
  if (t.year) payload.year = t.year;
  else delete payload.year;
  if (t.genre) payload.genre = t.genre;
  else delete payload.genre;
  if (t.comment) payload.comment = { language: 'chi', text: t.comment };
  else delete payload.comment;
  if (t.track) payload.trackNumber = t.track;
  else delete payload.trackNumber;

  if (coverAction && coverAction.removeCover) {
    delete payload.image;
  } else if (coverAction && coverAction.coverPath) {
    let imageBuffer;
    try {
      imageBuffer = fs.readFileSync(coverAction.coverPath);
    } catch (err) {
      return { ok: false, error: '写入封面失败：读取图片文件出错：' + ((err && err.message) || '未知错误') };
    }
    if (!imageBuffer || !imageBuffer.length) {
      return { ok: false, error: '写入封面失败：封面图片文件为空' };
    }
    const mime = normalizeImageMime(null, imageBuffer, coverAction.coverPath);
    payload.image = {
      mime,
      type: { id: 3, name: 'front cover' },
      description: 'Cover',
      imageBuffer,
    };
  }

  try {
    const res = NodeID3.write(payload, abs);
    if (res === true) return { ok: true };
    if (res instanceof Error) {
      return { ok: false, error: '写入 ID3 信息失败：' + (res.message || '未知错误') };
    }
    if (res === false) return { ok: false, error: '写入 ID3 信息失败：node-id3 写入返回失败' };
    return { ok: false, error: '写入 ID3 信息失败：node-id3 返回未知结果' };
  } catch (err) {
    return { ok: false, error: '写入 ID3 信息失败：' + ((err && err.message) || '未知错误') };
  }
}

/** 构造 ffmpeg 元数据参数（空串 = 清除该标签）；Ogg 系容器写到音频流上 */
function buildMetadataArgs(t, ext) {
  const args = [];
  const flag = STREAM_META_EXTS.includes(ext) ? '-metadata:s:a:0' : '-metadata';
  for (const field of TAG_FIELDS) {
    const key = FFMPEG_META_KEYS[field];
    if (!key) continue;
    args.push(flag, key + '=' + (t[field] || ''));
  }
  return args;
}

/** 非 mp3：ffmpeg 重封装写元数据（可选写入或移除封面）到同目录临时文件，成功后替换原文件 */
async function writeFfmpegTags(abs, ext, t, coverAction) {
  const dir = path.dirname(abs);
  const base = path.basename(abs, path.extname(abs));
  const tmpPath = path.join(
    dir,
    '.' + base + '.om-id3-' + process.pid + '-' + Date.now() + '-' + Math.floor(Math.random() * 1000000) + '.' + ext
  );

  const removeCover = !!(coverAction && coverAction.removeCover);
  const coverPath = (!removeCover && coverAction && coverAction.coverPath) ? coverAction.coverPath : null;

  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', abs];
  if (coverPath) {
    args.push('-i', coverPath, '-map', '0:a', '-map', '1:v:0', '-c', 'copy', '-disposition:v:0', 'attached_pic');
  } else if (removeCover) {
    args.push('-map', '0:a', '-vn', '-c:a', 'copy');
  } else {
    args.push('-map', '0', '-c', 'copy');
  }
  args.push(...buildMetadataArgs(t, ext));
  args.push(tmpPath);

  const res = await execFileAsync(FFMPEG, args, {
    timeout: 60000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
    encoding: 'utf8',
  });

  if (!res.ok) {
    cleanupFile(tmpPath);
    const msg = describeExecError(res);
    if (coverPath) {
      return { ok: false, error: '写入封面失败：当前 .' + ext + ' 容器可能不支持嵌入封面' + (msg ? '（' + msg + '）' : '') };
    }
    return { ok: false, error: '写入 ID3 信息失败' + (msg ? '：' + msg : '') };
  }

  try {
    if (!fs.existsSync(tmpPath)) {
      return { ok: false, error: '写入 ID3 信息失败：未生成临时输出文件' };
    }
    replaceFile(tmpPath, abs);
    return { ok: true };
  } catch (err) {
    cleanupFile(tmpPath);
    return { ok: false, error: '写入 ID3 信息失败：' + ((err && err.message) || '无法替换原文件') };
  }
}

/**
 * 写入音频文件标签（tags 中空串表示清除该字段；可选 coverPath / removeCover 控制封面）
 * @param {string} filePath
 * @param {{ title?: string, artist?: string, album?: string, year?: string, genre?: string, comment?: string, track?: string, coverPath?: string, removeCover?: boolean }} tags
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
async function id3Write(filePath, tags) {
  try {
    const target = resolveExistingFile(filePath);
    if (target.error) return { ok: false, error: target.error };
    const { abs, ext } = target;
    const t = normalizeWriteTags(tags);
    const coverAction = normalizeCoverAction(tags);

    if (ext === 'mp3') {
      return writeMp3Tags(abs, t, coverAction);
    }
    if (FFMPEG_TAG_EXTS.includes(ext)) {
      return await writeFfmpegTags(abs, ext, t, coverAction);
    }
    return { ok: false, error: UNSUPPORTED_EXT_ERROR };
  } catch (err) {
    return { ok: false, error: '写入 ID3 信息失败：' + ((err && err.message) || '未知错误') };
  }
}

module.exports = {
  id3Read,
  id3Write,
};
