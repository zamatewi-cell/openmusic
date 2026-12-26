'use strict';

/**
 * OpenMusic 歌词转换模块（纯 Node，不依赖 electron）
 * 支持 lrc / krc / qrc / trc → lrc
 *
 * 导出：
 *   convertLyricFile(srcPath, options)  → { ok, outputPath?, error? }
 *   convertLyricItems(items, options)   → Promise<Array<{ id, ok, outputPath?, error? }>>
 *   krcToLrc(buf, options) → string（失败 throw Error，中文原因）
 *   qrcToLrc(buf)      → string（失败 throw Error，中文原因）
 *   trcToLrc(text|buf) → string
 *   lrcNormalize(text) → string
 *   decodeText(buf|str)→ string（编码探测：BOM → UTF-8 严格 → GBK）
 *
 * options: { codedFormat: 1|2（1=UTF-8，2=GBK）, outputPath?: ''（空=源文件目录）,
 *           createFolder?: false（true=在输出目录下再拼接 OpenMusic 子目录并自动创建）,
 *           includeTranslation?: false（true=KRC 含 [language:] 翻译时输出双语同时间戳行） }
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { TextDecoder } = require('util');
const iconv = require('iconv-lite');

const SUPPORTED_EXTS = ['lrc', 'krc', 'qrc', 'trc'];

// 真实酷狗 KRC 魔数 "krc1" 与标准 16 字节异或密钥
const KRC_MAGIC = Buffer.from([0x6B, 0x72, 0x63, 0x31]);
const KRC_XOR_KEY_16 = [
  0x40, 0x47, 0x61, 0x77, 0x5E, 0x32, 0x74, 0x47,
  0x51, 0x36, 0x31, 0x2D, 0xCE, 0xD2, 0x6E, 0x69,
];
// 旧版合成样本兼容：4 字节异或密钥
const KRC_XOR_KEY = [0x40, 0x47, 0x49, 0x46];

// QRC 密钥（24 字节；QRC 实际使用 3DES/DES-EDE3-ECB，如环境支持 DES-ECB 也会用前 8 字节尝试）
const QRC_KEY = Buffer.from('!@#)(*$%123ZXC!@!@#)(*$%', 'utf8');

// 保留的 LRC 元数据标签
const META_KEYS = new Set(['ti', 'ar', 'al', 'by', 'offset', 'length', 're', 've', 'au', 'tool', 'encoding']);

// 行首时间标签：[mm:ss] / [mm:ss.x] / [mm:ss.xx] / [mm:ss.xxx]，也兼容 [mm:ss:xx] 旧写法
const LEAD_TIME_RE = /^\s*((?:\[\s*\d{1,3}\s*:\s*\d{1,2}(?:[.:]\d{1,3})?\s*\])+)([\s\S]*)$/;
const TIME_TAG_RE = /\[\s*(\d{1,3})\s*:\s*(\d{1,2})(?:[.:](\d{1,3}))?\s*\]/g;
const META_LINE_RE = /^\[([A-Za-z_]+)\s*:([^\]]*)\]$/;
const HAS_LRC_TIME_RE = /\[\d{1,3}\s*:\s*\d{1,2}(?:[.:]\d{1,3})?\]/;

/* ------------------------------ 通用工具 ------------------------------ */

function stripBom(s) {
  return String(s == null ? '' : s).replace(/^\uFEFF/, '');
}

function pad2(n) {
  return n < 10 ? '0' + n : String(n);
}

/** 毫秒 → [mm:ss.xx]（xx 为两位厘秒，四舍五入到 10ms 对齐） */
function formatLrcTime(ms) {
  let totalCs = Math.round((Number(ms) || 0) / 10);
  if (totalCs < 0) totalCs = 0;
  const cs = totalCs % 100;
  const totalSec = Math.floor(totalCs / 100);
  const sec = totalSec % 60;
  const min = Math.floor(totalSec / 60);
  return '[' + pad2(min) + ':' + pad2(sec) + '.' + pad2(cs) + ']';
}

/** 分/秒/小数部分 → 毫秒 */
function timestampToMs(minStr, secStr, fracStr) {
  const min = parseInt(minStr, 10) || 0;
  const sec = parseInt(secStr, 10) || 0;
  const frac = fracStr == null ? '' : String(fracStr);
  let ms = 0;
  if (frac.length === 1) ms = parseInt(frac, 10) * 100;
  else if (frac.length === 2) ms = parseInt(frac, 10) * 10;
  else if (frac.length >= 3) ms = parseInt(frac.slice(0, 3), 10);
  return (min * 60 + sec) * 1000 + ms;
}

/** 把一行开头的一个或多个时间标签标准化为 [mm:ss.xx]，返回 { tags, body } 或 null */
function normalizeLeadingTags(line) {
  const m = LEAD_TIME_RE.exec(line);
  if (!m) return null;
  let tags = '';
  TIME_TAG_RE.lastIndex = 0;
  let tm;
  while ((tm = TIME_TAG_RE.exec(m[1])) !== null) {
    tags += formatLrcTime(timestampToMs(tm[1], tm[2], tm[3]));
  }
  return { tags, body: m[2] };
}

/** 去除歌词文本中的内联标签（KRC 逐字标签 <0,500,0>、TRC 卡拉OK 标签 <00:12.34> 等） */
function stripInlineTags(text) {
  return String(text == null ? '' : text).replace(/<[^<>]*>/g, '');
}

function fromCodePointSafe(cp) {
  if (!Number.isFinite(cp) || cp < 0 || cp > 0x10FFFF) return '';
  try {
    return String.fromCodePoint(cp);
  } catch (_err) {
    return '';
  }
}

/** XML/HTML 实体反转义（&amp; 最后处理，避免二次解码） */
function unescapeXml(s) {
  return String(s == null ? '' : s)
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => fromCodePointSafe(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => fromCodePointSafe(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, '\'')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/**
 * 文本解码（自动探测）：
 *  BOM(UTF-8 / UTF-16LE / UTF-16BE) → 无 BOM UTF-16 启发式 → UTF-8 严格解码 → GBK
 */
function decodeText(input) {
  if (typeof input === 'string') return stripBom(input);
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
  if (!buf.length) return '';

  // UTF-8 BOM
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    return stripBom(buf.subarray(3).toString('utf8'));
  }
  // UTF-16 LE BOM
  if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) {
    try {
      return stripBom(iconv.decode(buf.subarray(2), 'utf16le'));
    } catch (_err) {
      return stripBom(buf.subarray(2).toString('utf16le'));
    }
  }
  // UTF-16 BE BOM
  if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
    try {
      return stripBom(iconv.decode(buf.subarray(2), 'utf16be'));
    } catch (_err) {
      return stripBom(buf.subarray(2).swap16().toString('utf16le'));
    }
  }

  // 无 BOM 的 UTF-16 启发式（ASCII 为主的文本中大量 0x00）
  const sampleLen = Math.min(buf.length, 4096);
  if (sampleLen >= 8) {
    let zeroOdd = 0;
    let zeroEven = 0;
    for (let i = 0; i < sampleLen; i++) {
      if (buf[i] === 0) {
        if (i % 2 === 0) zeroEven++;
        else zeroOdd++;
      }
    }
    const threshold = sampleLen * 0.2;
    const rare = sampleLen * 0.05;
    if (zeroOdd > threshold && zeroEven < rare) {
      return stripBom(buf.subarray(0, buf.length - (buf.length % 2)).toString('utf16le'));
    }
    if (zeroEven > threshold && zeroOdd < rare) {
      const even = buf.subarray(0, buf.length - (buf.length % 2));
      return stripBom(Buffer.from(even).swap16().toString('utf16le'));
    }
  }

  // 严格 UTF-8，失败则按 GBK
  try {
    return stripBom(new TextDecoder('utf-8', { fatal: true }).decode(buf));
  } catch (_err) {
    return stripBom(iconv.decode(buf, 'gbk'));
  }
}

/* ------------------------------ 解压 / 解密 ------------------------------ */

/** 依次尝试 inflate / inflateRaw / unzip，全部失败返回 null */
function tryInflate(buf) {
  if (!buf || !buf.length) return null;
  const fns = [zlib.inflateSync, zlib.inflateRawSync, zlib.unzipSync];
  for (const fn of fns) {
    try {
      return fn(buf);
    } catch (_err) {
      // 尝试下一种
    }
  }
  return null;
}

/** 去除 PKCS#7 填充；不是合法填充返回 null */
function stripPkcs7(buf) {
  if (!buf || !buf.length) return null;
  const pad = buf[buf.length - 1];
  if (pad < 1 || pad > 8 || pad > buf.length) return null;
  for (let i = buf.length - pad; i < buf.length; i++) {
    if (buf[i] !== pad) return null;
  }
  return buf.subarray(0, buf.length - pad);
}

/** 原始 XML / 属性形式的 LyricContent 提取；找不到返回 null */
function extractLyricContent(raw) {
  const text = String(raw == null ? '' : raw);
  // 1) 元素形式：<LyricContent ...>...</LyricContent>
  let m = text.match(/<LyricContent[^>]*>([\s\S]*?)<\/LyricContent\s*>/i);
  if (m) {
    let inner = m[1];
    const cd = inner.match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
    if (cd) return cd[1];
    return unescapeXml(inner);
  }
  // 2) 属性形式：LyricContent="..." / LyricContent='...'
  m = text.match(/LyricContent\s*=\s*"([\s\S]*?)"\s*(?:\/?>|\s|$)/i);
  if (m) return unescapeXml(m[1]);
  m = text.match(/LyricContent\s*=\s*'([\s\S]*?)'\s*(?:\/?>|\s|$)/i);
  if (m) return unescapeXml(m[1]);
  return null;
}

/**
 * 解析 KRC [language:<base64>] 行中的中文翻译（type === 1）
 * 兼容 lyricContent 为二维数组或一维数组；解析失败静默返回 null
 * @param {string|null} b64
 * @returns {string[]|null}
 */
function extractKrcTranslations(b64) {
  if (!b64 || typeof b64 !== 'string') return null;
  try {
    const jsonText = Buffer.from(b64.trim(), 'base64').toString('utf8');
    const parsed = JSON.parse(jsonText);
    if (!parsed || !Array.isArray(parsed.content)) return null;
    const item = parsed.content.find((c) => c && c.type === 1 && Array.isArray(c.lyricContent));
    if (!item) return null;
    return item.lyricContent.map((row) => {
      if (Array.isArray(row)) {
        return row.map((seg) => (seg == null ? '' : String(seg))).join('').trim();
      }
      return (row == null ? '' : String(row)).trim();
    });
  } catch (_err) {
    return null;
  }
}

/**
 * 解析 "毫秒起始,毫秒时长" 格式歌词内容（KRC / QRC 通用）→ LRC 文本
 * 支持 [start,dur]text 行（毫秒），附带解析常见元数据行（[ti:] [ar:] 等）。
 * 当 options.includeTranslation === true 且原文含 [language:<base64>] 时，
 * 按正文 [start,dur] 原始行序在对应歌词行后紧随输出同时间戳翻译行。
 * @param {string} decoded
 * @param {string} label
 * @param {{ includeTranslation?: boolean }} [options]
 */
function timedContentToLrc(decoded, label, options) {
  const raw = String(decoded == null ? '' : decoded);
  const extracted = extractLyricContent(raw);
  const hadWrapper = extracted !== null;
  const content = stripBom(hadWrapper ? extracted : raw);
  const includeTranslation = !!(options && options.includeTranslation === true);

  const meta = [];
  const entries = [];
  let langBase64 = null;
  const lines = content.split(/\r\n|\r|\n/);
  for (const rawLine of lines) {
    const line = stripBom(rawLine).trim();
    if (!line) continue;
    const tm = /^\[(\d+)\s*,\s*(\d+)\]([\s\S]*)$/.exec(line);
    if (tm) {
      entries.push({
        start: parseInt(tm[1], 10),
        dur: parseInt(tm[2], 10),
        text: stripInlineTags(tm[3]).trim(),
        order: entries.length,
      });
      continue;
    }
    const mm = META_LINE_RE.exec(line);
    if (mm) {
      const key = mm[1].toLowerCase();
      if (META_KEYS.has(key)) {
        meta.push(line);
      } else if (includeTranslation && key === 'language' && langBase64 === null) {
        langBase64 = mm[2].trim();
      }
    }
  }

  if (!entries.length) {
    // XML 包装但内容为空 / 仅元数据 → 返回空或元数据
    if (hadWrapper) {
      if (HAS_LRC_TIME_RE.test(content)) return lrcNormalize(content);
      return meta.length ? meta.join('\n') + '\n' : '';
    }
    if (!raw.trim()) return '';
    // 明文 LRC（带 [mm:ss.xx] 时间标签）→ 标准化
    if (HAS_LRC_TIME_RE.test(content)) return lrcNormalize(content);
    throw new Error(label + ' 内容中未找到歌词行');
  }

  const translations = includeTranslation ? extractKrcTranslations(langBase64) : null;
  entries.sort((a, b) => (a.start - b.start) || (a.order - b.order));
  const out = meta.slice();
  for (const e of entries) {
    const ts = formatLrcTime(e.start);
    out.push(ts + e.text);
    if (translations && e.order < translations.length) {
      const transText = translations[e.order];
      if (transText) out.push(ts + transText);
    }
  }
  return out.join('\n') + '\n';
}

/* ------------------------------ 各格式转换 ------------------------------ */

/**
 * LRC 文本标准化：统一行首时间标签为 [mm:ss.xx]（可多个），保留元数据与非时间行。
 * @param {string|Buffer} input
 * @returns {string}
 */
function lrcNormalize(input) {
  const text = typeof input === 'string' ? stripBom(input) : decodeText(input);
  if (!text.trim()) return '';
  const out = [];
  const lines = text.split(/\r\n|\r|\n/);
  for (const rawLine of lines) {
    const line = stripBom(rawLine).replace(/\s+$/, '');
    if (!line.trim()) continue;
    const norm = normalizeLeadingTags(line);
    if (norm) {
      out.push(norm.tags + norm.body);
    } else {
      out.push(line.trim());
    }
  }
  return out.length ? out.join('\n') + '\n' : '';
}

/**
 * KRC → LRC
 * 优先识别 "krc1" 4 字节魔数并使用标准 16 字节异或密钥解压；
 * 无魔数或 16 字节解压失败时回退至原有 4 字节 [0x40,0x47,0x49,0x46] 异或分支，兼容旧合成样本。
 * @param {Buffer} buf
 * @param {{ includeTranslation?: boolean }} [options]
 * @returns {string} LRC 文本（失败 throw Error）
 */
function krcToLrc(buf, options) {
  const src = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  if (!src.length) return '';

  let inflated = null;
  // 1) 真实酷狗 .krc：前 4 字节为 "krc1"，后续字节用 16 字节密钥异或后 zlib 解压
  if (src.length > 4 && src.subarray(0, 4).equals(KRC_MAGIC)) {
    const body = src.subarray(4);
    const decrypted16 = Buffer.alloc(body.length);
    for (let i = 0; i < body.length; i++) {
      decrypted16[i] = body[i] ^ KRC_XOR_KEY_16[i % 16];
    }
    inflated = tryInflate(decrypted16);
  }

  // 2) 回退：兼容原有 4 字节异或密钥及小幅头部偏移
  if (!inflated) {
    const decrypted = Buffer.alloc(src.length);
    for (let i = 0; i < src.length; i++) {
      decrypted[i] = src[i] ^ KRC_XOR_KEY[i % 4];
    }
    inflated = tryInflate(decrypted);
    if (!inflated) {
      for (let offset = 1; offset <= 16 && offset < decrypted.length && !inflated; offset++) {
        inflated = tryInflate(decrypted.subarray(offset));
      }
    }
  }

  if (!inflated) {
    throw new Error('KRC 解压失败：文件可能已损坏或不是有效的 KRC 文件');
  }
  return timedContentToLrc(decodeText(inflated), 'KRC', options);
}

/**
 * 用候选算法解 DES 族 ECB 加密数据（autoPadding 关闭，自行处理填充）
 * @returns {Array<{alg:string, data:Buffer}>}
 */
function decryptQrcCandidates(buf) {
  if (!buf.length || buf.length % 8 !== 0) return [];
  const candidates = [
    // QRC 实际算法：24 字节密钥的 3DES（DES-EDE3）ECB
    { alg: 'des-ede3-ecb', key: QRC_KEY },
    { alg: 'des-ede3', key: QRC_KEY },
    // 若运行环境支持单 DES，则用密钥前 8 字节尝试
    { alg: 'des-ecb', key: QRC_KEY.subarray(0, 8) },
    // 双密钥 3DES 兜底
    { alg: 'des-ede-ecb', key: QRC_KEY.subarray(0, 16) },
  ];
  const results = [];
  for (const c of candidates) {
    try {
      const decipher = crypto.createDecipheriv(c.alg, c.key, null);
      decipher.setAutoPadding(false);
      const data = Buffer.concat([decipher.update(buf), decipher.final()]);
      results.push({ alg: c.alg, data });
    } catch (_err) {
      // 算法不可用或密钥长度不符 → 尝试下一个
    }
  }
  return results;
}

/**
 * QRC → LRC
 * DES-EDE3-ECB（兼容 DES-ECB）解密 → zlib inflate → 文本 `[起始ms,时长ms]歌词`（或 XML LyricContent）
 * @param {Buffer} buf
 * @returns {string} LRC 文本（失败 throw Error）
 */
function qrcToLrc(buf) {
  const src = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  if (!src.length) return '';

  const attempts = decryptQrcCandidates(src);
  for (const att of attempts) {
    // 先按 PKCS#7 去填充结果尝试解压，再尝试原始解密结果（兼容零填充/无填充）
    const unpadded = stripPkcs7(att.data);
    let inflated = unpadded ? tryInflate(unpadded) : null;
    if (!inflated) inflated = tryInflate(att.data);
    if (inflated) {
      return timedContentToLrc(decodeText(inflated), 'QRC');
    }
  }

  // 少数 QRC 可能未加密（明文 XML / 文本），兜底尝试
  try {
    const plain = timedContentToLrc(decodeText(src), 'QRC');
    if (plain) return plain;
  } catch (_err) {
    // 忽略明文兜底失败
  }

  if (!attempts.length) {
    if (src.length % 8 !== 0) {
      throw new Error('QRC 解密失败：文件长度不是 8 的倍数，文件可能已损坏');
    }
    throw new Error('QRC 解密失败：当前运行环境不支持所需的 DES 解密算法');
  }
  throw new Error('QRC 解密失败：密钥不匹配或文件已损坏');
}

/**
 * TRC → LRC
 * 文本（UTF-8/UTF-16/GBK 自动探测）中提取行首 [mm:ss(.xx)] 歌词行，
 * 兼容内联卡拉OK标签（<00:12.34> / <0,500,0> 等会被移除），时间统一为 [mm:ss.xx]。
 * @param {string|Buffer} input
 * @returns {string} LRC 文本
 */
function trcToLrc(input) {
  const text = typeof input === 'string' ? stripBom(input) : decodeText(input);
  if (!text.trim()) return '';
  const meta = [];
  const out = [];
  const lines = text.split(/\r\n|\r|\n/);
  for (const rawLine of lines) {
    const line = stripBom(rawLine).trim();
    if (!line) continue;
    const mm = META_LINE_RE.exec(line);
    if (mm) {
      if (META_KEYS.has(mm[1].toLowerCase())) meta.push(line);
      continue;
    }
    const norm = normalizeLeadingTags(line);
    if (!norm) continue;
    out.push(norm.tags + stripInlineTags(norm.body).trim());
  }
  const all = meta.concat(out);
  if (!all.length) {
    throw new Error('TRC 内容中未找到歌词行');
  }
  return all.join('\n') + '\n';
}

/* ------------------------------ 文件转换 ------------------------------ */

/** 在 outDir 下生成不冲突的 `<baseName><ext>` 路径（冲突加 ` (1)`、` (2)`…） */
function uniqueOutputPath(outDir, baseName, ext) {
  let candidate = path.join(outDir, baseName + ext);
  let i = 0;
  while (fs.existsSync(candidate)) {
    i += 1;
    candidate = path.join(outDir, baseName + ' (' + i + ')' + ext);
  }
  return candidate;
}

/**
 * 转换单个歌词文件为 .lrc
 * @param {string} srcPath
 * @param {{ codedFormat?: 1|2, outputPath?: string, createFolder?: boolean, includeTranslation?: boolean }} [options]
 * @returns {{ ok: boolean, outputPath?: string, error?: string }}
 */
function convertLyricFile(srcPath, options) {
  try {
    if (!srcPath || typeof srcPath !== 'string') {
      return { ok: false, error: '无效的文件路径' };
    }
    const abs = path.resolve(srcPath);
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch (_err) {
      return { ok: false, error: '文件不存在或无法访问' };
    }
    if (!stat.isFile()) {
      return { ok: false, error: '不是有效的文件' };
    }

    const ext = path.extname(abs).slice(1).toLowerCase();
    if (!SUPPORTED_EXTS.includes(ext)) {
      return { ok: false, error: '不支持的歌词格式' + (ext ? '：.' + ext : '') };
    }

    const opts = (options && typeof options === 'object') ? options : {};
    const codedFormat = Number(opts.codedFormat) === 2 ? 2 : 1;

    let buf;
    try {
      buf = fs.readFileSync(abs);
    } catch (err) {
      return { ok: false, error: '读取源文件失败：' + ((err && err.message) || '未知错误') };
    }

    let lrcText;
    switch (ext) {
      case 'lrc':
        // lrc：自动探测编码后直接转码（保留原内容）
        lrcText = decodeText(buf);
        break;
      case 'krc':
        lrcText = krcToLrc(buf, opts);
        break;
      case 'qrc':
        lrcText = qrcToLrc(buf);
        break;
      case 'trc':
        lrcText = trcToLrc(buf);
        break;
      default:
        return { ok: false, error: '不支持的歌词格式' };
    }

    lrcText = lrcText == null ? '' : String(lrcText);
    if (lrcText && !/\n$/.test(lrcText)) lrcText += '\n';

    // 输出目录：outputPath 非空则用之，否则源文件所在目录；createFolder 时再拼接 OpenMusic 子目录（自动创建）
    const customOut = (typeof opts.outputPath === 'string') ? opts.outputPath.trim() : '';
    let outDir = customOut ? path.resolve(customOut) : path.dirname(abs);
    if (opts.createFolder) outDir = path.join(outDir, 'OpenMusic');
    try {
      fs.mkdirSync(outDir, { recursive: true });
    } catch (err) {
      return { ok: false, error: '创建输出目录失败：' + ((err && err.message) || '未知错误') };
    }

    const baseName = path.basename(abs, path.extname(abs));
    const outputPath = uniqueOutputPath(outDir, baseName, '.lrc');

    const outBuf = codedFormat === 2 ? iconv.encode(lrcText, 'gbk') : Buffer.from(lrcText, 'utf8');
    try {
      fs.writeFileSync(outputPath, outBuf);
    } catch (err) {
      return { ok: false, error: '写入输出文件失败：' + ((err && err.message) || '未知错误') };
    }
    return { ok: true, outputPath };
  } catch (err) {
    const msg = (err && err.message) ? err.message : '歌词转换失败';
    return { ok: false, error: msg };
  }
}

/**
 * 批量转换歌词文件（按传入顺序逐个处理）
 * @param {Array<{id: string, path: string}>} items
 * @param {{ codedFormat?: 1|2, outputPath?: string, createFolder?: boolean, includeTranslation?: boolean }} [options]
 * @returns {Promise<Array<{ id: any, ok: boolean, outputPath?: string, error?: string }>>}
 */
async function convertLyricItems(items, options) {
  const list = Array.isArray(items) ? items : [];
  const results = [];
  for (const item of list) {
    const id = (item && typeof item === 'object') ? item.id : undefined;
    const srcPath = (item && typeof item === 'object') ? item.path : item;
    let res;
    try {
      res = convertLyricFile(srcPath, options);
    } catch (err) {
      res = { ok: false, error: (err && err.message) ? err.message : '歌词转换失败' };
    }
    const entry = { id: id === undefined ? null : id, ok: !!res.ok };
    if (res.ok) entry.outputPath = res.outputPath;
    else entry.error = res.error || '歌词转换失败';
    results.push(entry);
  }
  return results;
}

module.exports = {
  convertLyricFile,
  convertLyricItems,
  krcToLrc,
  qrcToLrc,
  trcToLrc,
  lrcNormalize,
  decodeText,
};
