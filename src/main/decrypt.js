'use strict';

/**
 * OpenMusic - 音乐平台加密格式统一解密层（纯 Node，仅用内置 crypto）
 *
 * 支持格式（见 DECRYPTABLE_EXTS）：
 *   酷狗    kgm / kgma / kgg / vpr        （由 kugou.js 实现：内嵌密钥或读本机酷狗数据库 eKey）
 *   网易云  ncm / uc                       （AES-128-ECB 密钥 + RC4 变体密钥盒；uc 为缓存文件整体异或）
 *   QQ 音乐 qmc0/qmc2/qmc3/qmc4/qmc6/qmc8/qmcflac/qmcogg、mgg/mgg0/mgg1/mggl、
 *           mflac/mflac0、tkm、bkcmp3/bkcm4a/bkcflac/bkcwav/bkcape/bkcogg/bkcwma、mmp4
 *                                          （文件尾密钥：静态流密码 / Map / RC4 + 腾讯 TEA 派生密钥）
 *   QQ 音乐 tm0/tm3（标准 mp3）/ tm2/tm6（补 8 字节 ftyp 头 → m4a）
 *   酷我    kwm                            （文件头 16 字节密钥 → 32 字节掩码异或）
 *   虾米    xm（文件头 "ifmt"）             （单字节 key 逐字节变换）
 *   喜马拉雅 xm（ID3v2 头）/ x2m / x3m      （AES-256-CBC + AES-192-CBC 多段解密；x2m/x3m 头部扰序还原）
 *   咪咕    mg3d                           （头部寻找 32 字节十六进制密钥，逐字节相减 → wav）
 *
 * 所有解码器纯离线、不联网。输出统一为 { audio: Buffer, ext: 真实音频扩展名 }。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const kugou = require('./kugou.js');
const T = require('./drm-tables.js');

const KI = kugou._internals;

// ---------------------------------------------------------------------------
// 扩展名集合
// ---------------------------------------------------------------------------
const QMC_EXTS = [
  'qmc0', 'qmc2', 'qmc3', 'qmc4', 'qmc6', 'qmc8', 'qmcflac', 'qmcogg',
  'mgg', 'mgg0', 'mgg1', 'mggl', 'mflac', 'mflac0', 'mmp4',
  'tkm', 'bkcmp3', 'bkcm4a', 'bkcflac', 'bkcwav', 'bkcape', 'bkcogg', 'bkcwma',
];
const QMC_FALLBACK_EXT = {
  mgg: 'ogg', mgg0: 'ogg', mgg1: 'ogg', mggl: 'ogg',
  mflac: 'flac', mflac0: 'flac', mmp4: 'm4a',
  qmcflac: 'flac', qmcogg: 'ogg',
  qmc0: 'mp3', qmc2: 'ogg', qmc3: 'mp3', qmc4: 'ogg', qmc6: 'ogg', qmc8: 'ogg',
  tkm: 'm4a',
  bkcmp3: 'mp3', bkcm4a: 'm4a', bkcflac: 'flac', bkcwav: 'wav', bkcape: 'ape', bkcogg: 'ogg', bkcwma: 'wma',
};
const OTHER_DECRYPT_EXTS = ['ncm', 'uc', 'kwm', 'xm', 'x2m', 'x3m', 'mg3d', 'tm0', 'tm2', 'tm3', 'tm6'];
const DECRYPTABLE_EXTS = new Set([].concat(kugou.KUGOU_EXTS, QMC_EXTS, OTHER_DECRYPT_EXTS));

function extOf(p) {
  return path.extname(String(p == null ? '' : p)).replace(/^\./, '').toLowerCase();
}

function isDecryptableExt(ext) {
  return DECRYPTABLE_EXTS.has(String(ext == null ? '' : ext).replace(/^\./, '').toLowerCase());
}

// ---------------------------------------------------------------------------
// 音频格式嗅探（按内容）
// ---------------------------------------------------------------------------
function sniffAudioExt(buf) {
  if (!buf || buf.length < 4) return '';
  const ascii4 = (o) => buf.subarray(o, o + 4).toString('latin1');
  if (ascii4(0) === 'fLaC') return 'flac';
  if (ascii4(0) === 'OggS') return 'ogg';
  if (ascii4(0) === 'RIFF' && buf.length >= 12 && ascii4(8) === 'WAVE') return 'wav';
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return 'mp3'; // 'ID3'
  if (buf[0] === 0xff && buf.length >= 2) {
    const b1 = buf[1];
    // ADTS AAC：0xFFF1 / 0xFFF9（layer=00）
    if ((b1 & 0xf6) === 0xf0) return 'aac';
    if ((b1 & 0xe0) === 0xe0) return 'mp3';
  }
  if (ascii4(0) === 'ADIF') return 'aac';
  if (ascii4(4) === 'ftyp') return 'm4a';
  if (ascii4(0) === 'MAC ') return 'ape';
  if (ascii4(0) === 'wvpk') return 'wv';
  if (ascii4(0) === 'caf ') return 'caf';
  if (ascii4(0) === 'FORM' && buf.length >= 12 && (ascii4(8) === 'AIFF' || ascii4(8) === 'AIFC')) return 'aiff';
  if (buf.length >= 8 && buf[0] === 0x30 && buf[1] === 0x26 && buf[2] === 0xb2 && buf[3] === 0x75) return 'wma';
  return '';
}

// ---------------------------------------------------------------------------
// 网易云音乐 .ncm
// ---------------------------------------------------------------------------
const NCM_MAGIC = Buffer.from('CTENFDAM', 'latin1');
const NCM_CORE_KEY = Buffer.from('687a4852416d736f356b496e62617857', 'hex');
const NCM_META_KEY = Buffer.from('2331346C6A6B5F215C5D2630553C2728', 'hex');

function aesEcbDecrypt(buf, key) {
  const d = crypto.createDecipheriv('aes-128-ecb', key, null);
  d.setAutoPadding(true);
  return Buffer.concat([d.update(buf), d.final()]);
}

function decodeNcm(data) {
  if (data.length < 0x20 || !data.subarray(0, 8).equals(NCM_MAGIC)) throw new Error('不是有效的 NCM 文件');
  let off = 10;
  const keyLen = data.readUInt32LE(off);
  off += 4;
  if (keyLen <= 0 || keyLen > 0x10000 || off + keyLen > data.length) throw new Error('NCM 文件损坏（密钥长度异常）');
  const keyCipher = Buffer.from(data.subarray(off, off + keyLen));
  for (let i = 0; i < keyCipher.length; i++) keyCipher[i] ^= 0x64;
  off += keyLen;
  let keyPlain;
  try {
    keyPlain = aesEcbDecrypt(keyCipher, NCM_CORE_KEY);
  } catch (e) {
    throw new Error('NCM 密钥解密失败（文件损坏）');
  }
  const keyData = keyPlain.subarray(17);
  if (!keyData.length) throw new Error('NCM 密钥为空');

  // RC4 变体密钥盒（KSA + 一句话 PRGA 预生成 256 字节密钥流）
  const box = new Uint8Array(256);
  for (let i = 0; i < 256; i++) box[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (box[i] + j + keyData[i % keyData.length]) & 0xff;
    const t = box[i];
    box[i] = box[j];
    box[j] = t;
  }
  const keyBox = Buffer.allocUnsafe(256);
  for (let i = 0; i < 256; i++) {
    const i1 = (i + 1) & 0xff;
    const si = box[i1];
    const sj = box[(i1 + si) & 0xff];
    keyBox[i] = box[(si + sj) & 0xff];
  }

  // 元数据（可能没有）
  let format = '';
  if (off + 4 > data.length) throw new Error('NCM 文件损坏（缺少元数据段）');
  const metaLen = data.readUInt32LE(off);
  off += 4;
  if (metaLen > 0) {
    if (off + metaLen > data.length) throw new Error('NCM 文件损坏（元数据越界）');
    const metaCipher = Buffer.from(data.subarray(off, off + metaLen));
    off += metaLen;
    try {
      for (let i = 0; i < metaCipher.length; i++) metaCipher[i] ^= 0x63;
      const b64 = metaCipher.subarray(22).toString('utf8').replace(/[^A-Za-z0-9+/=]/g, '');
      const plain = aesEcbDecrypt(Buffer.from(b64, 'base64'), NCM_META_KEY).toString('utf8');
      const idx = plain.indexOf(':');
      const obj = JSON.parse(plain.slice(idx + 1));
      const meta = obj && obj.mainMusic ? obj.mainMusic : obj;
      if (meta && typeof meta.format === 'string') format = meta.format.toLowerCase();
    } catch (e) {
      /* 元数据解析失败不影响音频解密 */
    }
  }
  if (off + 9 > data.length) throw new Error('NCM 文件损坏（缺少封面信息段）');
  const picSize = data.readUInt32LE(off + 5);
  off += 13 + picSize;
  if (picSize > data.length || off >= data.length) throw new Error('NCM 文件损坏（音频数据偏移异常）');

  const audio = Buffer.from(data.subarray(off));
  for (let i = 0; i < audio.length; i++) audio[i] ^= keyBox[i & 0xff];
  const ext = sniffAudioExt(audio) || format;
  if (!ext) throw new Error('NCM 解密后的音频格式无法识别');
  return { audio, ext };
}

// 网易云音乐缓存文件 .uc：整体异或 0xA3
function decodeUc(data) {
  const audio = Buffer.from(data);
  for (let i = 0; i < audio.length; i++) audio[i] ^= 0xa3;
  const ext = sniffAudioExt(audio);
  if (!ext) throw new Error('UC 缓存文件解密后无法识别音频格式');
  return { audio, ext };
}

// ---------------------------------------------------------------------------
// QQ 音乐 QMC 全系（含 Moo 音乐 bkc*、mflac/mgg、tkm、mmp4 等）
// ---------------------------------------------------------------------------
function decodeQmcStatic(buf) {
  const box = T.QMC_STATIC_BOX;
  for (let i = 0; i < buf.length; i++) {
    let off = i;
    if (off > 0x7fff) off %= 0x7fff;
    buf[i] ^= box[(off * off + 27) & 0xff];
  }
}

function decodeQmc(data, rawExt) {
  const size = data.length;
  if (size < 16) throw new Error('QMC 文件过小');
  const tailTag = data.subarray(size - 4).toString('latin1');
  let audioSize = 0;
  let cipher = null;
  let rawKeyBuf = null;

  if (tailTag === 'STag') {
    throw new Error('QQ 音乐文件未写入密钥（STag），无法解密，请重新下载');
  } else if (tailTag === 'QTag') {
    if (size < 12) throw new Error('QMC 文件损坏（QTag 头过短）');
    const keySize = data.readUInt32BE(size - 8);
    if (keySize <= 0 || keySize > size - 8) throw new Error('QMC 文件损坏（QTag 密钥长度异常）');
    audioSize = size - keySize - 8;
    const rawKey = data.subarray(audioSize, size - 8);
    const keyEnd = rawKey.indexOf(0x2c); // ','
    if (keyEnd < 0) throw new Error('QMC 文件损坏（无法解析内嵌密钥）');
    rawKeyBuf = rawKey.subarray(0, keyEnd);
  } else {
    const keySize = data.readUInt32LE(size - 4);
    if (keySize < 0x400) {
      if (keySize <= 0 || keySize > size - 4) throw new Error('QMC 文件损坏（密钥长度异常）');
      audioSize = size - keySize - 4;
      rawKeyBuf = data.subarray(audioSize, size - 4);
    } else {
      audioSize = size;
      cipher = 'static';
    }
  }

  if (rawKeyBuf) {
    const keyDec = kugou.deriveKey(rawKeyBuf.toString('latin1'));
    if (!keyDec || !keyDec.length) throw new Error('QMC 密钥派生失败（内嵌密钥无效）');
    cipher = keyDec.length > 300 ? new KI.Rc4Cipher(keyDec) : new KI.MapCipher(keyDec);
  }
  if (!cipher || !(audioSize > 0)) throw new Error('QMC 文件损坏（无法确定音频数据区）');
  const audio = Buffer.from(data.subarray(0, audioSize));
  if (cipher === 'static') decodeQmcStatic(audio);
  else cipher.decrypt(audio, 0);
  const ext = sniffAudioExt(audio) || QMC_FALLBACK_EXT[rawExt] || '';
  if (!ext) throw new Error('QMC 解密后的音频格式无法识别');
  return { audio, ext };
}

// QQ 音乐 TM 系列：tm0/tm3 本身即标准 mp3；tm2/tm6 补回 8 字节 ftyp 头即 m4a
const TM_FTYP_HEADER = Buffer.from([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70]);
function decodeTm(data, ext) {
  if (ext === 'tm0' || ext === 'tm3') {
    return { audio: Buffer.from(data), ext: sniffAudioExt(data) || 'mp3' };
  }
  if (data.length < 8) throw new Error('TM 文件过小');
  const audio = Buffer.from(data);
  TM_FTYP_HEADER.copy(audio, 0);
  return { audio, ext: sniffAudioExt(audio) || 'm4a' };
}

// ---------------------------------------------------------------------------
// 酷我音乐 .kwm
// ---------------------------------------------------------------------------
const KWM_MAGIC1 = Buffer.from('yeelion-kuwo-tme', 'latin1');
const KWM_MAGIC2 = Buffer.from([0x79, 0x65, 0x65, 0x6c, 0x69, 0x6f, 0x6e, 0x2d, 0x6b, 0x75, 0x77, 0x6f, 0x00, 0x00, 0x00, 0x00]);
const KWM_PREDEFINED_KEY = 'MoOtOiTvINGwd2E6n0E1i7L5t2IoOoNk';

function decodeKwm(data) {
  const hasMagic = data.length >= 16 && (data.subarray(0, 16).equals(KWM_MAGIC1) || data.subarray(0, 16).equals(KWM_MAGIC2));
  if (!hasMagic) {
    // 酷我部分旧版文件本身是裸 AAC
    if (sniffAudioExt(data) === 'aac') return { audio: Buffer.from(data), ext: 'aac' };
    throw new Error('不是有效的 KWM 文件');
  }
  if (data.length < 0x400) throw new Error('KWM 文件损坏');
  const fileKey = data.subarray(0x18, 0x20);
  const keyStr = fileKey.readBigUInt64LE(0).toString(10);
  const trimmed = keyStr.length > 32 ? keyStr.slice(0, 32) : keyStr.padEnd(32, keyStr);
  const mask = Buffer.allocUnsafe(32);
  for (let i = 0; i < 32; i++) mask[i] = KWM_PREDEFINED_KEY.charCodeAt(i) ^ trimmed.charCodeAt(i);
  const audio = Buffer.from(data.subarray(0x400));
  for (let i = 0; i < audio.length; i++) audio[i] ^= mask[i & 0x1f];
  const ext = sniffAudioExt(audio);
  if (!ext) throw new Error('KWM 解密后的音频格式无法识别');
  return { audio, ext };
}

// ---------------------------------------------------------------------------
// 虾米音乐 .xm（文件头 "ifmt"）
// ---------------------------------------------------------------------------
const XIAMI_TYPE_MAP = { ' WAV': 'wav', FLAC: 'flac', ' MP3': 'mp3', ' A4M': 'm4a' };

function decodeXiami(data) {
  if (data.length < 0x20 || data.subarray(0, 4).toString('latin1') !== 'ifmt' || data[8] !== 0xfe || data[9] !== 0xfe || data[10] !== 0xfe || data[11] !== 0xfe) {
    throw new Error('不是有效的虾米 XM 文件');
  }
  const typeText = data.subarray(4, 8).toString('latin1');
  const ext = XIAMI_TYPE_MAP[typeText];
  if (!ext) throw new Error('未知的虾米 XM 音频类型');
  const key = data[0x0f];
  const dataOffset = data[0x0c] | (data[0x0d] << 8) | (data[0x0e] << 16);
  const audio = Buffer.from(data.subarray(0x10));
  for (let cur = dataOffset; cur < audio.length; cur++) audio[cur] = ((audio[cur] - key) & 0xff) ^ 0xff;
  return { audio, ext };
}

// ---------------------------------------------------------------------------
// 喜马拉雅 .xm（ID3v2 头）与 .x2m / .x3m
// ---------------------------------------------------------------------------
const XM_AES_KEY = Buffer.from('ximalayaximalayaximalayaximalaya', 'latin1');
const XM_KEY_PADDING = Buffer.from('123456781234567812345678', 'latin1');

function synchsafe(buf, off) {
  return ((buf[off] & 0x7f) << 21) | ((buf[off + 1] & 0x7f) << 14) | ((buf[off + 2] & 0x7f) << 7) | (buf[off + 3] & 0x7f);
}

function decodeId3Text(b) {
  if (!b || !b.length) return '';
  const enc = b[0];
  const s = b.subarray(1);
  if (enc === 0) return s.toString('latin1').replace(/\0+$/g, '');
  if (enc === 3) return s.toString('utf8').replace(/\0+$/g, '');
  if (enc === 1 || enc === 2) {
    if (s.length >= 2 && s[0] === 0xff && s[1] === 0xfe) return s.subarray(2).toString('utf16le').replace(/\0+$/g, '');
    if (s.length >= 2 && s[0] === 0xfe && s[1] === 0xff) {
      const tmp = Buffer.from(s.subarray(2));
      for (let i = 0; i + 1 < tmp.length; i += 2) {
        const t = tmp[i];
        tmp[i] = tmp[i + 1];
        tmp[i + 1] = t;
      }
      return tmp.toString('utf16le').replace(/\0+$/g, '');
    }
    return s.toString('utf16le').replace(/\0+$/g, '');
  }
  return s.toString('latin1').replace(/\0+$/g, '');
}

/** 解析 ID3v2 文本帧，返回 { frames, headerSize }（只取 T*** 文本帧） */
function parseId3v2TextFrames(buf) {
  if (!buf || buf.length < 10 || buf.subarray(0, 3).toString('latin1') !== 'ID3') return null;
  const ver = buf[3];
  const flags = buf[5];
  const size = synchsafe(buf, 6);
  const tagEnd = Math.min(buf.length, 10 + size + (flags & 0x10 ? 10 : 0));
  const frames = {};
  let pos = 10;
  const tagBodyEnd = 10 + size;
  while (pos + 10 <= tagBodyEnd && pos + 10 <= buf.length) {
    const id = buf.subarray(pos, pos + 4).toString('latin1');
    if (!/^[A-Z0-9]{4}$/.test(id)) {
      if (ver >= 4 && buf[pos] === 0) break;
      break;
    }
    const fsize = ver >= 4 ? synchsafe(buf, pos + 4) : buf.readUInt32BE(pos + 4);
    const start = pos + 10;
    const end = Math.min(start + fsize, tagBodyEnd, buf.length);
    if (fsize <= 0 || start >= end) break;
    if (id[0] === 'T') {
      try {
        frames[id] = decodeId3Text(buf.subarray(start, end));
      } catch (e) {
        /* 忽略损坏帧 */
      }
    }
    pos = end;
  }
  return { frames, headerSize: tagEnd };
}

function decryptXimalayaXm(data) {
  const tag = parseId3v2TextFrames(data);
  if (!tag) throw new Error('不是有效的喜马拉雅 XM 文件（缺少 ID3 头）');
  const f = tag.frames;
  const total = parseInt(f.TSIZ, 10);
  const track = parseInt(f.TRCK, 10) || 0;
  if (!(total > 0) || !f.TSSE) throw new Error('不是受支持的喜马拉雅 XM 文件（缺少加密参数）');
  const ivHex = String(f.TSRC || f.TENC || '').trim();
  if (!/^[0-9a-fA-F]{32}$/.test(ivHex)) throw new Error('喜马拉雅 XM 加密参数无效');
  const start = tag.headerSize;
  const end = start + total;
  if (end > data.length) throw new Error('喜马拉雅 XM 文件不完整（数据被截断）');

  // Stage 1：AES-256-CBC 解密（取可打印前缀）
  const enc = data.subarray(start, end);
  const padLen = (16 - (enc.length % 16)) % 16;
  const stage1In = padLen ? Buffer.concat([enc, Buffer.alloc(padLen)]) : enc;
  const d1 = crypto.createDecipheriv('aes-256-cbc', XM_AES_KEY, Buffer.from(ivHex, 'hex'));
  d1.setAutoPadding(false);
  const stage1 = Buffer.concat([d1.update(stage1In), d1.final()]);
  let printable = 0;
  while (printable < stage1.length) {
    const c = stage1[printable];
    if (c < 0x20 || c > 0x7e) break;
    printable++;
  }
  const stage2In = Buffer.from(stage1.subarray(0, printable).toString('latin1'), 'base64');

  // Stage 2：AES-192-CBC 解密（密钥 = "123456781234567812345678" 前缀 + 曲目号，IV 取密钥前 16 字节）
  const trackBuf = Buffer.from(String(track), 'latin1');
  if (trackBuf.length > 24) throw new Error('喜马拉雅 XM 曲目号异常');
  const aesKey = Buffer.concat([XM_KEY_PADDING.subarray(0, 24 - trackBuf.length), trackBuf]);
  let stage2;
  try {
    const d2 = crypto.createDecipheriv('aes-192-cbc', aesKey, aesKey.subarray(0, 16));
    d2.setAutoPadding(true);
    stage2 = Buffer.concat([d2.update(stage2In), d2.final()]).toString('utf8');
  } catch (e) {
    throw new Error('喜马拉雅 XM 解密失败（密钥或数据不匹配）');
  }
  // Stage 3：TSSE 帧内容 + Stage2 结果拼成 Base64 解出音频，尾部数据原样接回
  const audio = Buffer.concat([Buffer.from(String(f.TSSE) + stage2, 'base64'), data.subarray(end)]);
  const ext = sniffAudioExt(audio);
  if (!ext) throw new Error('喜马拉雅 XM 解密后的音频格式无法识别');
  return { audio, ext };
}

function decodeXimalaya23(data, ext) {
  const SIZE = 1024;
  if (data.length < SIZE) throw new Error('喜马拉雅 ' + ext.toUpperCase() + ' 文件过小');
  const enc = Buffer.from(data.subarray(0, SIZE));
  const audio = Buffer.from(data);
  const table = ext === 'x2m' ? T.X2M_SCRAMBLE : T.X3M_SCRAMBLE;
  const key = ext === 'x2m' ? Buffer.from('xmly', 'latin1') : T.X3M_KEY;
  for (let i = 0; i < SIZE; i++) audio[i] = enc[table[i]] ^ key[i % key.length];
  const outExt = sniffAudioExt(audio) || 'm4a';
  return { audio, ext: outExt };
}

// ---------------------------------------------------------------------------
// 咪咕音乐 .mg3d（头部找 32 字节十六进制密钥，然后逐字节相减还原 WAV）
// ---------------------------------------------------------------------------
function decodeMg3d(data) {
  const SEG = 0x20;
  if (data.length < 0x100 + SEG) throw new Error('MG3D 文件过小');
  const header = data.subarray(0, 0x100);
  const isUpperHex = (b) => (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x46);
  const isPrintable = (b) => b >= 0x20 && b <= 0x7e;
  let decKey = null;
  for (let i = SEG; i < SEG * 20 && i + SEG <= data.length; i += SEG) {
    const key = data.subarray(i, i + SEG);
    let ok = true;
    for (let k = 0; k < SEG; k++) {
      if (!isUpperHex(key[k])) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    const tmp = Buffer.allocUnsafe(0x100);
    for (let k = 0; k < 0x100; k++) tmp[k] = (header[k] - key[k & 0x1f]) & 0xff;
    if (tmp.subarray(0, 4).toString('latin1') !== 'RIFF') continue;
    if (tmp.subarray(8, 16).toString('latin1') !== 'WAVEfmt ') continue;
    const fmtSize = tmp.readUInt32LE(0x10);
    if (fmtSize !== 16 && fmtSize !== 18 && fmtSize !== 40) continue;
    const firstOff = 0x14 + fmtSize;
    if (firstOff + 8 > tmp.length) continue;
    const chunkName = tmp.subarray(firstOff, firstOff + 4);
    if (!Array.prototype.every.call(chunkName, isPrintable)) continue;
    const secondOff = firstOff + 8 + tmp.readUInt32LE(firstOff + 4);
    if (secondOff <= tmp.length) {
      if (secondOff + 4 > tmp.length) continue;
      const nm2 = tmp.subarray(secondOff, secondOff + 4);
      if (!Array.prototype.every.call(nm2, isPrintable)) continue;
    }
    decKey = Buffer.from(key);
    break;
  }
  if (!decKey) throw new Error('MG3D 文件未找到解密密钥（格式不受支持或文件损坏）');
  const audio = Buffer.from(data);
  for (let k = 0; k < audio.length; k++) audio[k] = (audio[k] - decKey[k & 0x1f]) & 0xff;
  return { audio, ext: 'wav' };
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------
/**
 * 解密任意受支持的加密音频 Buffer（不含酷狗 kgm/kgma/kgg，那些需要按文件路径处理）
 * @param {Buffer} data
 * @param {string} ext 源扩展名
 * @returns {{audio: Buffer, ext: string}}
 */
function decryptBuffer(data, ext) {
  const e = String(ext == null ? '' : ext).replace(/^\./, '').toLowerCase();
  switch (e) {
    case 'ncm':
      return decodeNcm(data);
    case 'uc':
      return decodeUc(data);
    case 'kwm':
      return decodeKwm(data);
    case 'xm':
      if (data.length >= 4 && data.subarray(0, 4).toString('latin1') === 'ifmt') return decodeXiami(data);
      if (data.length >= 3 && data.subarray(0, 3).toString('latin1') === 'ID3') return decryptXimalayaXm(data);
      throw new Error('无法识别的 .xm 文件（既不是虾米 ifmt，也不是喜马拉雅 ID3 格式）');
    case 'x2m':
    case 'x3m':
      return decodeXimalaya23(data, e);
    case 'mg3d':
      return decodeMg3d(data);
    case 'tm0':
    case 'tm3':
    case 'tm2':
    case 'tm6':
      return decodeTm(data, e);
    default:
      if (QMC_EXTS.indexOf(e) >= 0) return decodeQmc(data, e);
      throw new Error('不支持的加密或专有格式（.' + e + '）');
  }
}

/**
 * 解密加密音频文件（同步）。
 * @param {string} filePath
 * @param {object} [opts] 酷狗 .kgg 可传 { dbPath }
 * @returns {{ok:boolean, audio?:Buffer, ext?:string, cryptoVer?:number, error?:string, code?:string}}
 */
function decryptFile(filePath, opts) {
  const e = extOf(filePath);
  if (kugou.isKugouExt(e)) return kugou.decryptKugouFile(filePath, opts);
  if (!DECRYPTABLE_EXTS.has(e)) return { ok: false, error: '不支持的加密或专有格式（.' + e + '）', code: 'UNSUPPORTED' };
  try {
    const data = fs.readFileSync(filePath);
    const r = decryptBuffer(data, e, opts);
    return { ok: true, audio: r.audio, ext: r.ext, cryptoVer: 0 };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err), code: 'DECRYPT_FAILED' };
  }
}

/**
 * 解密到系统临时目录，返回临时文件路径（供 ffprobe / ffmpeg 使用）。用完需 removeTempDir(result.dir)。
 */
function decryptToTempFile(filePath, opts) {
  const r = decryptFile(filePath, opts);
  if (!r.ok) return r;
  let dir = '';
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openmusic-decrypt-'));
    const base = path.basename(String(filePath == null ? '' : filePath), path.extname(String(filePath == null ? '' : filePath)));
    const safe = base.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '').slice(0, 100) || 'audio';
    const p = path.join(dir, safe + '.' + r.ext);
    fs.writeFileSync(p, r.audio);
    return { ok: true, path: p, ext: r.ext, dir, cryptoVer: r.cryptoVer };
  } catch (e) {
    removeTempDir(dir);
    return { ok: false, error: '写入临时文件失败：' + (e && e.message ? e.message : String(e)), code: 'TEMP_WRITE_FAILED' };
  }
}

function removeTempDir(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    /* ignore */
  }
}

module.exports = {
  DECRYPTABLE_EXTS: Array.from(DECRYPTABLE_EXTS),
  QMC_EXTS,
  isDecryptableExt,
  sniffAudioExt,
  decryptBuffer,
  decryptFile,
  decryptToTempFile,
  removeTempDir,
  // 便于单元测试的内部实现
  _internals: {
    decodeNcm,
    decodeUc,
    decodeQmc,
    decodeTm,
    decodeKwm,
    decodeXiami,
    decryptXimalayaXm,
    decodeXimalaya23,
    decodeMg3d,
    parseId3v2TextFrames,
  },
};
