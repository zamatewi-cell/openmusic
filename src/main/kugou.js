'use strict';

/**
 * OpenMusic - 酷狗加密音频（.kgm / .kgma / .kgg）解密
 *
 * 支持两类格式（按文件头 0x14 处的 crypto 版本号区分）：
 *   1) crypto_ver 3（.kgm / .kgma）：密钥内嵌在文件头 0x1C 处 16 字节，音频流用三张 272 字节表做流密码异或，
 *      不依赖任何外部数据，可离线解密。
 *   2) crypto_ver 5（.kgg）：文件头 0x44 处为 audio_hash 长度、0x48 起为 audio_hash（ASCII）。
 *      真正密钥 eKey 存在本机酷狗客户端数据库 %APPDATA%\KuGou8\KGMusicV3.db（AES-128-CBC 按 0x400 字节分页加密），
 *      解密数据库后查 ShareFileItems 表的 EncryptionKey（按 EncryptionKeyId = audio_hash）。
 *      eKey 经（可选双层）腾讯 TEA + Base64 派生为原始密钥；密钥长度 > 300 用 RC4 变体，否则用 Map 变体。
 *
 * 纯 Node 实现（仅用内置 crypto），不依赖外部程序 / 原生模块，可被 node 脚本直接 require。
 *
 * 主要导出：
 *   KUGOU_EXTS, isKugouExt(ext)
 *   sniffAudioExt(buf)                        -> 'flac' | 'mp3' | 'ogg' | ''
 *   parseKugouHeader(buf)                     -> { audioOffset, cryptoVer, audioHash? }
 *   decryptKugouFile(filePath, opts?)         -> { ok, audio:Buffer, ext, cryptoVer, error? }
 *   loadEKeyMap(opts?)                        -> Map<audioHash, eKey>（带缓存）
 *   findKugouDb()                             -> string（未找到返回 ''）
 *   decryptKugouDatabase(raw)                 -> Buffer（明文 SQLite，供测试/诊断）
 *   deriveKey(ekey)                           -> Buffer | null
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const KUGOU_EXTS = ['kgm', 'kgma', 'kgg', 'vpr'];
const KUGOU_MAGIC = Buffer.from([0x7c, 0xd5, 0x32, 0xeb, 0x86, 0x02, 0x7f, 0x4b, 0xa8, 0xaf, 0xa6, 0x8e, 0x0f, 0xff, 0x99, 0x14]);
// 旧版 VPR：与 KGM v3 同一套流密码，最后再按 17 字节周期异或一组固定差值
const VPR_MAGIC = Buffer.from([0x05, 0x28, 0xbc, 0x96, 0xe9, 0xe4, 0x5a, 0x43, 0x91, 0xaa, 0xbd, 0xd0, 0x7a, 0xf5, 0x36, 0x31]);
const VPR_MASK_DIFF = Buffer.from([0x25, 0xdf, 0xe8, 0xa6, 0x75, 0x1e, 0x75, 0x0e, 0x2f, 0x80, 0xf3, 0x2d, 0xb8, 0xb6, 0xe3, 0x11, 0x00]);

// KGM v3 流密码三张表（各 272 字节）
const TABLE1 = Buffer.from([
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x01, 0x21, 0x01, 0x61, 0x01, 0x21, 0x01, 0xe1, 0x01, 0x21, 0x01, 0x61, 0x01, 0x21, 0x01,
  0xd2, 0x23, 0x02, 0x02, 0x42, 0x42, 0x02, 0x02, 0xc2, 0xc2, 0x02, 0x02, 0x42, 0x42, 0x02, 0x02,
  0xd3, 0xd3, 0x02, 0x03, 0x63, 0x43, 0x63, 0x03, 0xe3, 0xc3, 0xe3, 0x03, 0x63, 0x43, 0x63, 0x03,
  0x94, 0xb4, 0x94, 0x65, 0x04, 0x04, 0x04, 0x04, 0x84, 0x84, 0x84, 0x84, 0x04, 0x04, 0x04, 0x04,
  0x95, 0x95, 0x95, 0x95, 0x04, 0x05, 0x25, 0x05, 0xe5, 0x85, 0xa5, 0x85, 0xe5, 0x05, 0x25, 0x05,
  0xd6, 0xb6, 0x96, 0xb6, 0xd6, 0x27, 0x06, 0x06, 0xc6, 0xc6, 0x86, 0x86, 0xc6, 0xc6, 0x06, 0x06,
  0xd7, 0xd7, 0x97, 0x97, 0xd7, 0xd7, 0x06, 0x07, 0xe7, 0xc7, 0xe7, 0x87, 0xe7, 0xc7, 0xe7, 0x07,
  0x18, 0x38, 0x18, 0x78, 0x18, 0x38, 0x18, 0xe9, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08,
  0x19, 0x19, 0x19, 0x19, 0x19, 0x19, 0x19, 0x19, 0x08, 0x09, 0x29, 0x09, 0x69, 0x09, 0x29, 0x09,
  0xda, 0x3a, 0x1a, 0x3a, 0x5a, 0x3a, 0x1a, 0x3a, 0xda, 0x2b, 0x0a, 0x0a, 0x4a, 0x4a, 0x0a, 0x0a,
  0xdb, 0xdb, 0x1b, 0x1b, 0x5b, 0x5b, 0x1b, 0x1b, 0xdb, 0xdb, 0x0a, 0x0b, 0x6b, 0x4b, 0x6b, 0x0b,
  0x9c, 0xbc, 0x9c, 0x7c, 0x1c, 0x3c, 0x1c, 0x7c, 0x9c, 0xbc, 0x9c, 0x6d, 0x0c, 0x0c, 0x0c, 0x0c,
  0x9d, 0x9d, 0x9d, 0x9d, 0x1d, 0x1d, 0x1d, 0x1d, 0x9d, 0x9d, 0x9d, 0x9d, 0x0c, 0x0d, 0x2d, 0x0d,
  0xde, 0xbe, 0x9e, 0xbe, 0xde, 0x3e, 0x1e, 0x3e, 0xde, 0xbe, 0x9e, 0xbe, 0xde, 0x2f, 0x0e, 0x0e,
  0xdf, 0xdf, 0x9f, 0x9f, 0xdf, 0xdf, 0x1f, 0x1f, 0xdf, 0xdf, 0x9f, 0x9f, 0xdf, 0xdf, 0x0e, 0x0f,
  0x00, 0x20, 0x00, 0x60, 0x00, 0x20, 0x00, 0xe0, 0x00, 0x20, 0x00, 0x60, 0x00, 0x20, 0x00, 0xf1,
]);
const TABLE2 = Buffer.from([
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x01, 0x23, 0x01, 0x67, 0x01, 0x23, 0x01, 0xef, 0x01, 0x23, 0x01, 0x67, 0x01, 0x23, 0x01,
  0xdf, 0x21, 0x02, 0x02, 0x46, 0x46, 0x02, 0x02, 0xce, 0xce, 0x02, 0x02, 0x46, 0x46, 0x02, 0x02,
  0xde, 0xde, 0x02, 0x03, 0x65, 0x47, 0x65, 0x03, 0xed, 0xcf, 0xed, 0x03, 0x65, 0x47, 0x65, 0x03,
  0x9d, 0xbf, 0x9d, 0x63, 0x04, 0x04, 0x04, 0x04, 0x8c, 0x8c, 0x8c, 0x8c, 0x04, 0x04, 0x04, 0x04,
  0x9c, 0x9c, 0x9c, 0x9c, 0x04, 0x05, 0x27, 0x05, 0xeb, 0x8d, 0xaf, 0x8d, 0xeb, 0x05, 0x27, 0x05,
  0xdb, 0xbd, 0x9f, 0xbd, 0xdb, 0x25, 0x06, 0x06, 0xca, 0xca, 0x8e, 0x8e, 0xca, 0xca, 0x06, 0x06,
  0xda, 0xda, 0x9e, 0x9e, 0xda, 0xda, 0x06, 0x07, 0xe9, 0xcb, 0xe9, 0x8f, 0xe9, 0xcb, 0xe9, 0x07,
  0x19, 0x3b, 0x19, 0x7f, 0x19, 0x3b, 0x19, 0xe7, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08,
  0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x08, 0x09, 0x2b, 0x09, 0x6f, 0x09, 0x2b, 0x09,
  0xd7, 0x39, 0x1b, 0x39, 0x5f, 0x39, 0x1b, 0x39, 0xd7, 0x29, 0x0a, 0x0a, 0x4e, 0x4e, 0x0a, 0x0a,
  0xd6, 0xd6, 0x1a, 0x1a, 0x5e, 0x5e, 0x1a, 0x1a, 0xd6, 0xd6, 0x0a, 0x0b, 0x6d, 0x4f, 0x6d, 0x0b,
  0x95, 0xb7, 0x95, 0x7b, 0x1d, 0x3f, 0x1d, 0x7b, 0x95, 0xb7, 0x95, 0x6b, 0x0c, 0x0c, 0x0c, 0x0c,
  0x94, 0x94, 0x94, 0x94, 0x1c, 0x1c, 0x1c, 0x1c, 0x94, 0x94, 0x94, 0x94, 0x0c, 0x0d, 0x2f, 0x0d,
  0xd3, 0xb5, 0x97, 0xb5, 0xd3, 0x3d, 0x1f, 0x3d, 0xd3, 0xb5, 0x97, 0xb5, 0xd3, 0x2d, 0x0e, 0x0e,
  0xd2, 0xd2, 0x96, 0x96, 0xd2, 0xd2, 0x1e, 0x1e, 0xd2, 0xd2, 0x96, 0x96, 0xd2, 0xd2, 0x0e, 0x0f,
  0x00, 0x22, 0x00, 0x66, 0x00, 0x22, 0x00, 0xee, 0x00, 0x22, 0x00, 0x66, 0x00, 0x22, 0x00, 0xfe,
]);
const MASK_V2_PRE_DEF = Buffer.from([
  0xb8, 0xd5, 0x3d, 0xb2, 0xe9, 0xaf, 0x78, 0x8c, 0x83, 0x33, 0x71, 0x51, 0x76, 0xa0, 0xcd, 0x37,
  0x2f, 0x3e, 0x35, 0x8d, 0xa9, 0xbe, 0x98, 0xb7, 0xe7, 0x8c, 0x22, 0xce, 0x5a, 0x61, 0xdf, 0x68,
  0x69, 0x89, 0xfe, 0xa5, 0xb6, 0xde, 0xa9, 0x77, 0xfc, 0xc8, 0xbd, 0xbd, 0xe5, 0x6d, 0x3e, 0x5a,
  0x36, 0xef, 0x69, 0x4e, 0xbe, 0xe1, 0xe9, 0x66, 0x1c, 0xf3, 0xd9, 0x02, 0xb6, 0xf2, 0x12, 0x9b,
  0x44, 0xd0, 0x6f, 0xb9, 0x35, 0x89, 0xb6, 0x46, 0x6d, 0x73, 0x82, 0x06, 0x69, 0xc1, 0xed, 0xd7,
  0x85, 0xc2, 0x30, 0xdf, 0xa2, 0x62, 0xbe, 0x79, 0x2d, 0x62, 0x62, 0x3d, 0x0d, 0x7e, 0xbe, 0x48,
  0x89, 0x23, 0x02, 0xa0, 0xe4, 0xd5, 0x75, 0x51, 0x32, 0x02, 0x53, 0xfd, 0x16, 0x3a, 0x21, 0x3b,
  0x16, 0x0f, 0xc3, 0xb2, 0xbb, 0xb3, 0xe2, 0xba, 0x3a, 0x3d, 0x13, 0xec, 0xf6, 0x01, 0x45, 0x84,
  0xa5, 0x70, 0x0f, 0x93, 0x49, 0x0c, 0x64, 0xcd, 0x31, 0xd5, 0xcc, 0x4c, 0x07, 0x01, 0x9e, 0x00,
  0x1a, 0x23, 0x90, 0xbf, 0x88, 0x1e, 0x3b, 0xab, 0xa6, 0x3e, 0xc4, 0x73, 0x47, 0x10, 0x7e, 0x3b,
  0x5e, 0xbc, 0xe3, 0x00, 0x84, 0xff, 0x09, 0xd4, 0xe0, 0x89, 0x0f, 0x5b, 0x58, 0x70, 0x4f, 0xfb,
  0x65, 0xd8, 0x5c, 0x53, 0x1b, 0xd3, 0xc8, 0xc6, 0xbf, 0xef, 0x98, 0xb0, 0x50, 0x4f, 0x0f, 0xea,
  0xe5, 0x83, 0x58, 0x8c, 0x28, 0x2c, 0x84, 0x67, 0xcd, 0xd0, 0x9e, 0x47, 0xdb, 0x27, 0x50, 0xca,
  0xf4, 0x63, 0x63, 0xe8, 0x97, 0x7f, 0x1b, 0x4b, 0x0c, 0xc2, 0xc1, 0x21, 0x4c, 0xcc, 0x58, 0xf5,
  0x94, 0x52, 0xa3, 0xf3, 0xd3, 0xe0, 0x68, 0xf4, 0x00, 0x23, 0xf3, 0x5e, 0x0a, 0x7b, 0x93, 0xdd,
  0xab, 0x12, 0xb2, 0x13, 0xe8, 0x84, 0xd7, 0xa7, 0x9f, 0x0f, 0x32, 0x4c, 0x55, 0x1d, 0x04, 0x36,
  0x52, 0xdc, 0x03, 0xf3, 0xf9, 0x4e, 0x42, 0xe9, 0x3d, 0x61, 0xef, 0x7c, 0xb6, 0xb3, 0x93, 0x50,
]);

// 酷狗数据库分页加密常量
const DB_PAGE_SIZE = 0x400;
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'latin1');
const DB_MASTER_KEY = Buffer.from([
  0x1d, 0x61, 0x31, 0x45, 0xb2, 0x47, 0xbf, 0x7f, 0x3d, 0x18, 0x96, 0x72, 0x14, 0x4f, 0xe4, 0xbf,
  0x00, 0x00, 0x00, 0x00, 0x73, 0x41, 0x6c, 0x54,
]);

function extOf(p) {
  return path.extname(String(p == null ? '' : p)).replace(/^\./, '').toLowerCase();
}

function isKugouExt(ext) {
  const e = String(ext == null ? '' : ext).replace(/^\./, '').toLowerCase();
  return KUGOU_EXTS.indexOf(e) >= 0;
}

/** 按解密后音频头部的魔术字节判断真实格式 */
function sniffAudioExt(buf) {
  if (!buf || buf.length < 4) return '';
  if (buf[0] === 0x66 && buf[1] === 0x4c && buf[2] === 0x61 && buf[3] === 0x43) return 'flac'; // fLaC
  if (buf[0] === 0x4f && buf[1] === 0x67 && buf[2] === 0x67 && buf[3] === 0x53) return 'ogg'; // OggS
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return 'mp3'; // ID3
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return 'mp3'; // MPEG 帧同步
  return '';
}

/** 解析酷狗加密文件头；不是酷狗加密文件返回 null */
function parseKugouHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 0x70) return null;
  const head = buf.subarray(0, 16);
  const isVpr = head.equals(VPR_MAGIC);
  if (!isVpr && !head.equals(KUGOU_MAGIC)) return null;
  const audioOffset = buf.readUInt32LE(0x10);
  const cryptoVer = isVpr ? 0 : buf.readUInt32LE(0x14);
  const info = { audioOffset, cryptoVer, isVpr };
  if (isVpr) return info;
  if (cryptoVer === 5) {
    const hashLen = buf.readUInt32LE(0x44);
    if (hashLen > 0 && hashLen <= 0x400 && 0x48 + hashLen <= buf.length) {
      info.audioHash = buf.subarray(0x48, 0x48 + hashLen).toString('latin1').replace(/\0+$/, '').trim();
    } else {
      info.audioHash = '';
    }
  }
  return info;
}

// ---------------------------------------------------------------------------
// KGM / KGMA（crypto_ver 3）：密钥内嵌文件头 + 三张表流密码
// ---------------------------------------------------------------------------
function decryptKgmAudio(data, audioOffset, isVpr) {
  if (!(audioOffset >= 0x20 && audioOffset < data.length)) throw new Error('酷狗文件头损坏（音频偏移无效）');
  const key = Buffer.alloc(17);
  data.copy(key, 0, 0x1c, 0x2c); // 16 字节私钥，第 17 字节为 0
  const len = data.length - audioOffset;
  const out = Buffer.allocUnsafe(len);
  for (let pos = 0; pos < len; pos++) {
    let med8 = key[pos % 17] ^ data[audioOffset + pos];
    med8 ^= (med8 & 15) << 4;
    let msk8 = 0;
    let offset = pos >>> 4;
    while (offset >= 0x11) {
      msk8 ^= TABLE1[offset % 272];
      offset >>>= 4;
      msk8 ^= TABLE2[offset % 272];
      offset >>>= 4;
    }
    msk8 = MASK_V2_PRE_DEF[pos % 272] ^ msk8;
    msk8 ^= (msk8 & 15) << 4;
    out[pos] = med8 ^ msk8;
    if (isVpr) out[pos] ^= VPR_MASK_DIFF[pos % 17];
  }
  return out;
}

// ---------------------------------------------------------------------------
// 腾讯 TEA（CBC 风格）与 eKey 派生（.kgg 使用）
// ---------------------------------------------------------------------------
const TEA_DELTA = 0x9e3779b9;

function teaDecryptBlock(block, key, blockOff) {
  const o = blockOff || 0;
  let v0 = block.readUInt32BE(o);
  let v1 = block.readUInt32BE(o + 4);
  const k0 = key.readUInt32BE(0);
  const k1 = key.readUInt32BE(4);
  const k2 = key.readUInt32BE(8);
  const k3 = key.readUInt32BE(12);
  let s = Math.imul(TEA_DELTA, 16) >>> 0;
  for (let i = 0; i < 16; i++) {
    let t = ((((v0 << 4) >>> 0) + k2) >>> 0) ^ ((v0 + s) >>> 0) ^ ((((v0 >>> 5) + k3) >>> 0));
    v1 = (v1 - (t >>> 0)) >>> 0;
    t = ((((v1 << 4) >>> 0) + k0) >>> 0) ^ ((v1 + s) >>> 0) ^ ((((v1 >>> 5) + k1) >>> 0));
    v0 = (v0 - (t >>> 0)) >>> 0;
    s = (s - TEA_DELTA) >>> 0;
  }
  const out = Buffer.allocUnsafe(8);
  out.writeUInt32BE(v0 >>> 0, 0);
  out.writeUInt32BE(v1 >>> 0, 4);
  return out;
}

/** 腾讯 TEA 解密（含 salt/zero 尾部处理），失败返回 null */
function tencentTeaDecrypt(inp, key) {
  const SALT_LEN = 2;
  const ZERO_LEN = 7;
  if (!inp || inp.length % 8 !== 0 || inp.length < 16) return null;
  let dest = teaDecryptBlock(inp, key, 0);
  const padLen = dest[0] & 0x7;
  const outLen = inp.length - 1 - padLen - SALT_LEN - ZERO_LEN;
  if (outLen < 0) return null;
  const out = Buffer.allocUnsafe(outLen);
  let ivPrev = Buffer.alloc(8);
  let ivCur = Buffer.from(inp.subarray(0, 8));
  let inPos = 8;
  let destIdx = 1 + padLen;

  // IV 轮换细节：
  //   ivPrev = ivCur; ivCur = 下一块密文; dest ^= ivCur; dest = TEA-decrypt(dest)
  const nextBlock = () => {
    ivPrev = ivCur;
    ivCur = Buffer.from(inp.subarray(inPos, inPos + 8));
    for (let k = 0; k < 8; k++) dest[k] ^= ivCur[k];
    dest = teaDecryptBlock(dest, key, 0);
    inPos += 8;
    destIdx = 0;
  };

  let i = 1;
  while (i <= SALT_LEN) {
    if (destIdx < 8) {
      destIdx++;
      i++;
    } else {
      nextBlock();
    }
  }
  let outPos = 0;
  while (outPos < outLen) {
    if (destIdx < 8) {
      out[outPos] = dest[destIdx] ^ ivPrev[destIdx];
      destIdx++;
      outPos++;
    } else {
      nextBlock();
    }
  }
  return out;
}

function simpleMakeKey(salt, length) {
  const out = Buffer.allocUnsafe(length);
  for (let i = 0; i < length; i++) {
    const v = Math.abs(Math.tan(salt + i * 0.1)) * 100.0;
    out[i] = (v | 0) & 0xff;
  }
  return out;
}

function deriveKeyV1(raw) {
  if (!raw || raw.length < 16) return null;
  const sk = simpleMakeKey(106, 8);
  const teaKey = Buffer.allocUnsafe(16);
  for (let i = 0; i < 8; i++) {
    teaKey[i * 2] = sk[i];
    teaKey[i * 2 + 1] = raw[i];
  }
  const dec = tencentTeaDecrypt(raw.subarray(8), teaKey);
  if (!dec) return null;
  return Buffer.concat([raw.subarray(0, 8), dec]);
}

function deriveKeyV2(raw) {
  const k1 = Buffer.from([
    0x33, 0x38, 0x36, 0x5a, 0x4a, 0x59, 0x21, 0x40, 0x23, 0x2a, 0x24, 0x25, 0x5e, 0x26, 0x29, 0x28,
  ]);
  const k2 = Buffer.from([
    0x2a, 0x2a, 0x23, 0x21, 0x28, 0x23, 0x24, 0x25, 0x26, 0x5e, 0x61, 0x31, 0x63, 0x5a, 0x2c, 0x54,
  ]);
  let buf = tencentTeaDecrypt(raw, k1);
  if (!buf) return null;
  buf = tencentTeaDecrypt(buf, k2);
  if (!buf) return null;
  try {
    return Buffer.from(buf.toString('latin1'), 'base64');
  } catch (e) {
    return null;
  }
}

/** eKey（数据库中的 base64 原文）-> 原始密钥 */
function deriveKey(ekey) {
  let raw;
  try {
    raw = Buffer.from(String(ekey || '').trim(), 'base64');
  } catch (e) {
    return null;
  }
  if (!raw.length) return null;
  const v2 = Buffer.from('QQMusic EncV2,Key:', 'latin1');
  if (raw.length > v2.length && raw.subarray(0, v2.length).equals(v2)) {
    raw = deriveKeyV2(raw.subarray(v2.length));
    if (!raw) return null;
  }
  return deriveKeyV1(raw);
}

// ---------------------------------------------------------------------------
// KGG 流密码：MapCipher（短密钥）/ Rc4Cipher（长密钥）
// ---------------------------------------------------------------------------
// Map 密码：预先用密钥生成 128 字节掩码表，之后掩码只按偏移查表（周期 128）
const MAP_TABLE_SIZE = 128;
const MAP_INDEX_OFFSET = 71214;
const MAP_OFFSET_PERIOD = 0x7fff;

function rol8Raw(v, r) {
  r &= 7;
  if (r === 0) return v & 0xff;
  return ((v << r) | (v >> r)) & 0xff; // 注意：上游实为 (v << r) | (v >> r)，并非标准循环移位
}

class MapCipher {
  constructor(key) {
    this.key = key;
    this.size = key.length;
    this.table = new Uint8Array(MAP_TABLE_SIZE);
    for (let i = 0; i < MAP_TABLE_SIZE; i++) {
      const j = (i * i + MAP_INDEX_OFFSET) % this.size;
      this.table[i] = rol8Raw(key[j], (j + 4) % 8);
    }
  }
  mask(offset) {
    let o = offset;
    if (o > MAP_OFFSET_PERIOD) o %= MAP_OFFSET_PERIOD;
    return this.table[o % MAP_TABLE_SIZE];
  }
  decrypt(buf, offset) {
    const n = buf.length;
    for (let i = 0; i < n; i++) buf[i] ^= this.mask(offset + i);
  }
}

class Rc4Cipher {
  constructor(key) {
    this.key = key;
    this.n = key.length;
    const bx = new Uint8Array(this.n);
    for (let i = 0; i < this.n; i++) bx[i] = i & 0xff;
    let j = 0;
    for (let i = 0; i < this.n; i++) {
      j = (j + bx[i] + key[i % this.n]) % this.n;
      const t = bx[i];
      bx[i] = bx[j];
      bx[j] = t;
    }
    this.bx = bx;
    let h = 1;
    for (let i = 0; i < this.n; i++) {
      const v = key[i];
      if (v === 0) continue;
      const nxt = Math.imul(h, v) >>> 0;
      if (nxt === 0 || nxt <= h) break;
      h = nxt;
    }
    this.hash = h;
  }
  segSkip(sid) {
    const denom = (sid + 1) * this.key[sid % this.n];
    if (denom === 0) return 0;
    const v = (this.hash / denom) * 100.0;
    if (!isFinite(v)) return 0;
    return Math.trunc(v) % this.n;
  }
  decrypt(buf, offset) {
    const SEG = 5120;
    const FIRST = 128;
    let off = offset;
    let done = 0;
    let togo = buf.length;
    if (off < FIRST) {
      const sz = Math.min(togo, FIRST - off);
      this.encFirst(buf, done, sz, off);
      off += sz;
      togo -= sz;
      done += sz;
    }
    if (togo > 0 && off % SEG !== 0) {
      const sz = Math.min(togo, SEG - (off % SEG));
      this.encSeg(buf, done, sz, off);
      off += sz;
      togo -= sz;
      done += sz;
    }
    while (togo > SEG) {
      this.encSeg(buf, done, SEG, off);
      off += SEG;
      togo -= SEG;
      done += SEG;
    }
    if (togo > 0) this.encSeg(buf, done, togo, off);
  }
  encFirst(buf, start, size, offset) {
    for (let i = 0; i < size; i++) buf[start + i] ^= this.key[this.segSkip(offset + i)];
  }
  encSeg(buf, start, size, offset) {
    const SEG = 5120;
    const bx = new Uint8Array(this.bx);
    const n = this.n;
    let j = 0;
    let k = 0;
    const skip = (offset % SEG) + this.segSkip(Math.floor(offset / SEG));
    for (let i = -skip; i < size; i++) {
      j = (j + 1) % n;
      k = (bx[j] + k) % n;
      const t = bx[j];
      bx[j] = bx[k];
      bx[k] = t;
      if (i >= 0) buf[start + i] ^= bx[(bx[j] + bx[k]) % n];
    }
  }
}

// ---------------------------------------------------------------------------
// KGMusicV3.db：AES-128-CBC 分页加密的 SQLite
// ---------------------------------------------------------------------------
function md5(data) {
  return crypto.createHash('md5').update(data).digest();
}

function le32(n) {
  const b = Buffer.allocUnsafe(4);
  b.writeUInt32LE(n >>> 0, 0);
  return b;
}

function deriveIvSeed(seed) {
  const left = Math.imul(seed, 0x9ef4) >>> 0;
  const right = Math.imul(Math.floor(seed / 0xce26), 0x7fffff07) >>> 0;
  let value = (left - right) >>> 0;
  if (value & 0x80000000) value = (value + 0x7fffff07) >>> 0;
  return value;
}

function derivePageIv(page) {
  const iv = Buffer.alloc(16);
  let p = (page + 1) >>> 0;
  for (let i = 0; i < 16; i += 4) {
    p = deriveIvSeed(p);
    iv.writeUInt32LE(p, i);
  }
  return md5(iv);
}

function derivePageKey(page) {
  const mk = Buffer.from(DB_MASTER_KEY);
  mk.writeUInt32LE(page >>> 0, 0x10);
  return md5(mk);
}

function aesCbcDecryptNoPad(data, key, iv) {
  const d = crypto.createDecipheriv('aes-128-cbc', key, iv);
  d.setAutoPadding(false);
  return Buffer.concat([d.update(data), d.final()]);
}

/** 把酷狗加密数据库解成明文 SQLite（已是明文则原样返回） */
function decryptKugouDatabase(raw) {
  if (!Buffer.isBuffer(raw) || raw.length < DB_PAGE_SIZE) return raw;
  if (raw.subarray(0, 16).equals(SQLITE_HEADER)) return raw;
  const buf = Buffer.from(raw);
  const o10 = buf.readUInt32LE(0x10);
  const o14 = buf.readUInt32LE(0x14);
  const v6 = (((o10 & 0xff) << 8) | ((o10 & 0xff00) << 16)) >>> 0;
  const cond = o14 === 0x20204000 && ((v6 - 0x200) >>> 0) <= 0xfe00 && ((v6 - 1) & v6) === 0;
  if (cond) {
    buf.copy(buf, 0x10, 0x08, 0x10); // 页头校验字段搬到 0x10
    const dec1 = aesCbcDecryptNoPad(buf.subarray(0x10, DB_PAGE_SIZE), derivePageKey(1), derivePageIv(1));
    dec1.copy(buf, 0x10);
    SQLITE_HEADER.copy(buf, 0);
  }
  const pages = Math.floor(buf.length / DB_PAGE_SIZE);
  for (let pg = 2; pg <= pages; pg++) {
    const off = (pg - 1) * DB_PAGE_SIZE;
    const dec = aesCbcDecryptNoPad(buf.subarray(off, off + DB_PAGE_SIZE), derivePageKey(pg), derivePageIv(pg));
    dec.copy(buf, off);
  }
  return buf;
}

// ---------------------------------------------------------------------------
// 极简 SQLite 只读解析（表 b-tree 遍历 + 记录解码 + 溢出页）
// ---------------------------------------------------------------------------
function readVarint(buf, off) {
  let v = 0;
  for (let i = 0; i < 8; i++) {
    const b = buf[off + i];
    v = v * 128 + (b & 0x7f);
    if (!(b & 0x80)) return [v, off + i + 1];
  }
  v = v * 256 + buf[off + 8];
  return [v, off + 9];
}

function parseRecord(payload) {
  const [hdrSize, p0] = readVarint(payload, 0);
  const types = [];
  let off = p0;
  while (off < hdrSize) {
    const [t, n] = readVarint(payload, off);
    types.push(t);
    off = n;
  }
  let dataOff = hdrSize;
  const vals = [];
  for (let i = 0; i < types.length; i++) {
    const t = types[i];
    if (t === 0) {
      vals.push(null);
    } else if (t >= 1 && t <= 6) {
      const lens = [0, 1, 2, 3, 4, 6, 8];
      const len = lens[t];
      let v = 0;
      for (let k = 0; k < len; k++) v = v * 256 + payload[dataOff + k];
      vals.push(v);
      dataOff += len;
    } else if (t === 7) {
      vals.push(payload.readDoubleBE(dataOff));
      dataOff += 8;
    } else if (t === 8) {
      vals.push(0);
    } else if (t === 9) {
      vals.push(1);
    } else if (t >= 12 && t % 2 === 0) {
      const len = (t - 12) / 2;
      vals.push(payload.subarray(dataOff, dataOff + len));
      dataOff += len;
    } else if (t >= 13) {
      const len = (t - 13) / 2;
      vals.push(payload.subarray(dataOff, dataOff + len).toString('utf8'));
      dataOff += len;
    } else {
      vals.push(null);
    }
  }
  return vals;
}

function readTableRows(db, pageSize, usable, rootPage) {
  const rows = [];
  const maxLocal = usable - 35;
  const minLocal = Math.floor(((usable - 12) * 32) / 255) - 23;
  const visited = new Set();

  const readPayload = (start, total) => {
    let local;
    if (total <= maxLocal) local = total;
    else {
      local = minLocal + ((total - minLocal) % (usable - 4));
      if (local > maxLocal) local = minLocal;
    }
    let out;
    if (local === total) return Buffer.from(db.subarray(start, start + total));
    out = Buffer.allocUnsafe(total);
    db.copy(out, 0, start, start + local);
    let written = local;
    let ov = db.readUInt32BE(start + local);
    let guard = 0;
    while (written < total && ov && guard++ < 100000) {
      const base = (ov - 1) * pageSize;
      const take = Math.min(usable - 4, total - written);
      db.copy(out, written, base + 4, base + 4 + take);
      written += take;
      ov = db.readUInt32BE(base);
    }
    return out;
  };

  const walk = (pg) => {
    if (!pg || visited.has(pg)) return;
    visited.add(pg);
    const base = (pg - 1) * pageSize;
    if (base < 0 || base >= db.length) return;
    const hdrBase = base + (pg === 1 ? 100 : 0);
    const type = db[hdrBase];
    const cellCount = db.readUInt16BE(hdrBase + 3);
    if (type === 0x0d) {
      // 表叶子页
      for (let i = 0; i < cellCount; i++) {
        const ptr = db.readUInt16BE(hdrBase + 8 + 2 * i);
        const cell = base + ptr;
        const [payloadSize, o1] = readVarint(db, cell);
        const [, o2] = readVarint(db, o1);
        rows.push(parseRecord(readPayload(o2, payloadSize)));
      }
    } else if (type === 0x05) {
      // 表内部页
      for (let i = 0; i < cellCount; i++) {
        const ptr = db.readUInt16BE(hdrBase + 12 + 2 * i);
        walk(db.readUInt32BE(base + ptr));
      }
      walk(db.readUInt32BE(hdrBase + 8));
    }
  };
  walk(rootPage);
  return rows;
}

function parseColumnNames(sql) {
  const s = String(sql || '');
  const open = s.indexOf('(');
  if (open < 0) return [];
  let depth = 0;
  let end = -1;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')') {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end < 0) return [];
  const body = s.slice(open + 1, end);
  const parts = [];
  let cur = '';
  let d = 0;
  let quote = '';
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote) {
      cur += ch;
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === '`' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '[') {
      quote = ']';
      cur += ch;
      continue;
    }
    if (ch === '(') d++;
    if (ch === ')') d--;
    if (ch === ',' && d === 0) {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  const names = [];
  for (const p of parts) {
    const m = /^\s*(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|'([^']+)'|([A-Za-z_][\w$]*))/.exec(p);
    if (!m) continue;
    const name = m[1] || m[2] || m[3] || m[4] || m[5] || '';
    if (!name) continue;
    if (/^(primary|unique|check|foreign|constraint)$/i.test(name)) continue;
    names.push(name);
  }
  return names;
}

/** 从明文 SQLite 中读取 ShareFileItems 表的 EncryptionKeyId -> EncryptionKey */
function readEKeysFromPlainDb(plain) {
  const map = new Map();
  if (!Buffer.isBuffer(plain) || plain.length < 100) return map;
  if (!plain.subarray(0, 16).equals(SQLITE_HEADER)) return map;
  let pageSize = plain.readUInt16BE(16);
  if (pageSize === 1) pageSize = 65536;
  const reserved = plain[20] || 0;
  const usable = pageSize - reserved;
  const master = readTableRows(plain, pageSize, usable, 1);
  let rootPage = 0;
  let cols = [];
  for (const r of master) {
    if (r[0] === 'table' && typeof r[1] === 'string' && r[1].toLowerCase() === 'sharefileitems') {
      rootPage = Number(r[3]) || 0;
      cols = parseColumnNames(r[4]);
      break;
    }
  }
  if (!rootPage) return map;
  const idIdx = cols.findIndex((c) => c.toLowerCase() === 'encryptionkeyid');
  const keyIdx = cols.findIndex((c) => c.toLowerCase() === 'encryptionkey');
  if (idIdx < 0 || keyIdx < 0) return map;
  const rows = readTableRows(plain, pageSize, usable, rootPage);
  for (const r of rows) {
    const id = r[idIdx];
    const key = r[keyIdx];
    if (typeof id === 'string' && id && typeof key === 'string' && key) {
      map.set(id, key);
      map.set(id.replace(/\0+$/, ''), key);
    }
  }
  return map;
}

/** 定位本机酷狗数据库文件（取存在且体积较大的 KGMusicV3.db） */
function findKugouDb() {
  const envDb = process.env.OPENMUSIC_KUGOU_DB;
  if (envDb && fs.existsSync(envDb)) return envDb;
  const cands = [];
  const pushDir = (dir) => {
    if (!dir) return;
    try {
      const names = fs.readdirSync(dir);
      const preferred = names.filter((n) => /^KGMusicV3\.db$/i.test(n));
      const others = names.filter((n) => /KGMusicV3.*\.db$/i.test(n) && !preferred.includes(n));
      for (const n of preferred.concat(others)) cands.push(path.join(dir, n));
    } catch (e) {
      /* 目录不存在 */
    }
  };
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    pushDir(path.join(appData, 'KuGou8'));
    pushDir(path.join(appData, 'KuGou'));
    const localAppData = process.env.LOCALAPPDATA || '';
    if (localAppData) pushDir(path.join(localAppData, 'KuGou8'));
  } else {
    pushDir(path.join(os.homedir(), '.config', 'KuGou8'));
  }
  return cands[0] || '';
}

const ekeyCache = new Map(); // dbPath -> { mtimeMs, size, map }

/**
 * 读取本机酷狗数据库中的 eKey 映射（按文件 mtime/size 缓存）。
 * @param {object} [opts] { dbPath?, force? }
 * @returns {Map<string,string>}
 */
function loadEKeyMap(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const dbPath = o.dbPath || findKugouDb();
  if (!dbPath) throw new Error('未找到酷狗客户端数据库（KGMusicV3.db），无法解密 .kgg 文件（需本机安装并登录过酷狗音乐）');
  let stat;
  try {
    stat = fs.statSync(dbPath);
  } catch (e) {
    throw new Error('无法读取酷狗数据库：' + dbPath);
  }
  const cached = ekeyCache.get(dbPath);
  if (!o.force && cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.map;
  let raw;
  try {
    raw = fs.readFileSync(dbPath);
  } catch (e) {
    throw new Error('无法读取酷狗数据库（可能正被酷狗占用，请关闭酷狗后重试）：' + (e && e.message ? e.message : String(e)));
  }
  const plain = decryptKugouDatabase(raw);
  if (!plain.subarray(0, 16).equals(SQLITE_HEADER)) throw new Error('酷狗数据库解密失败（版本可能不受支持）');
  const map = readEKeysFromPlainDb(plain);
  ekeyCache.set(dbPath, { mtimeMs: stat.mtimeMs, size: stat.size, map });
  return map;
}

function decryptKggAudio(data, audioOffset, audioHash, opts) {
  if (!audioHash) throw new Error('酷狗文件头缺少密钥标识（audio_hash）');
  let map;
  try {
    map = loadEKeyMap(opts);
  } catch (e) {
    const err = new Error(e && e.message ? e.message : String(e));
    err.code = 'KUGOU_DB';
    throw err;
  }
  const ekey = map.get(audioHash) || map.get(audioHash.replace(/\0+$/, ''));
  if (!ekey) throw new Error('本机酷狗数据库中没有该歌曲的密钥（需在酷狗客户端中能正常播放一次该歌曲）');
  const rawKey = deriveKey(ekey);
  if (!rawKey || !rawKey.length) throw new Error('酷狗密钥派生失败（eKey 格式不受支持）');
  const cipher = rawKey.length > 300 ? new Rc4Cipher(rawKey) : new MapCipher(rawKey);
  const audio = Buffer.from(data.subarray(audioOffset));
  cipher.decrypt(audio, 0);
  return audio;
}

/**
 * 解密酷狗加密音频文件（同步）。
 * @param {string} filePath
 * @param {object} [opts] { dbPath? }
 * @returns {{ok:boolean, audio?:Buffer, ext?:string, cryptoVer?:number, error?:string, code?:string}}
 */
function decryptKugouFile(filePath, opts) {
  const p = String(filePath == null ? '' : filePath);
  try {
    if (!isKugouExt(extOf(p))) return { ok: false, error: '不是酷狗加密格式（.kgm / .kgma / .kgg）' };
    const data = fs.readFileSync(p);
    const hdr = parseKugouHeader(data);
    if (!hdr) return { ok: false, error: '不是有效的酷狗加密文件', code: 'BAD_HEADER' };
    let audio;
    if (hdr.isVpr) audio = decryptKgmAudio(data, hdr.audioOffset, true);
    else if (hdr.cryptoVer === 3) audio = decryptKgmAudio(data, hdr.audioOffset, false);
    else if (hdr.cryptoVer === 5) audio = decryptKggAudio(data, hdr.audioOffset, hdr.audioHash, opts);
    else return { ok: false, error: '不支持的酷狗加密版本（crypto_ver ' + hdr.cryptoVer + '）', code: 'UNSUPPORTED_VERSION' };
    const ext = sniffAudioExt(audio);
    if (!ext) return { ok: false, error: '解密后的音频格式无法识别（文件可能已损坏或密钥不匹配）', code: 'BAD_AUDIO' };
    return { ok: true, audio, ext, cryptoVer: hdr.cryptoVer };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e), code: (e && e.code) || 'DECRYPT_FAILED' };
  }
}

/**
 * 解密酷狗加密音频到系统临时目录，返回临时文件路径（供 ffprobe / ffmpeg 使用）。
 * 调用方用完后需调用 removeTempDir(result.dir) 清理。
 * @param {string} filePath
 * @param {object} [opts] { dbPath? }
 * @returns {{ok:boolean, path?:string, ext?:string, dir?:string, cryptoVer?:number, error?:string, code?:string}}
 */
function decryptToTempFile(filePath, opts) {
  const r = decryptKugouFile(filePath, opts);
  if (!r.ok) return r;
  let dir = '';
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openmusic-kugou-'));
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

/** 删除 decryptToTempFile 创建的临时目录（失败时静默忽略） */
function removeTempDir(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    /* ignore */
  }
}

module.exports = {
  KUGOU_EXTS,
  isKugouExt,
  sniffAudioExt,
  parseKugouHeader,
  decryptKugouFile,
  decryptToTempFile,
  removeTempDir,
  loadEKeyMap,
  findKugouDb,
  decryptKugouDatabase,
  deriveKey,
  // 便于单元测试的内部实现
  _internals: {
    TABLE1,
    TABLE2,
    MASK_V2_PRE_DEF,
    decryptKgmAudio,
    tencentTeaDecrypt,
    deriveKeyV1,
    deriveKeyV2,
    MapCipher,
    Rc4Cipher,
    readTableRows,
    readEKeysFromPlainDb,
    parseColumnNames,
  },
};
