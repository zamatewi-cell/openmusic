#!/usr/bin/env node
'use strict';

/**
 * OpenMusic ID3 / 歌词模块冒烟测试（纯 Node，不依赖 smoke.js，约 10 秒）
 *
 * 运行：node scripts/smoke-id3-lyric.js
 * 素材与产物：tmp-smoke-id3/（由 bin/ffmpeg.exe 的 lavfi 现场生成；运行开始时清空重建，结束后保留）
 * 断言尽量用独立 ffprobe 与 node-id3 交叉验证（不复用被测模块的内部逻辑）。
 *
 * 用例：
 *   mp3 封面保留：带封面的 mp3 用 id3Write 改标题后，封面与 composer/encoder 等未编辑帧仍在
 *   mp3 清空字段：title 置空后被清除（不从原有标签回填），封面仍在
 *   flac ffmpeg 写入：非 mp3 的可写格式走 ffmpeg 重封装并回读
 *   不支持的格式：返回带支持列表的中文错误，原文件不被改动
 *   歌词 createFolder：输出到 <输出目录>/OpenMusic/ 子目录或输出目录本身
 * 任一用例 FAIL → 退出码 1。
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const EXE_SUFFIX = process.platform === 'win32' ? '.exe' : '';
const FFMPEG = path.join(ROOT, 'bin', 'ffmpeg' + EXE_SUFFIX);
const TMP = path.join(ROOT, 'tmp-smoke-id3');

const WRITABLE_EXTS = ['mp3', 'flac', 'm4a', 'ogg', 'wma', 'opus', 'mka'];

const results = [];
let ffmpeg;
let probeFile;
let id3Read;
let id3Write;
let convertLyricFile;
let convertLyricItems;
let NodeID3;

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function isFile(p) {
  try {
    return !!p && fs.statSync(p).isFile();
  } catch (_e) {
    return false;
  }
}

function samePath(a, b) {
  if (!a || !b) return false;
  const na = path.resolve(String(a));
  const nb = path.resolve(String(b));
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function safeJson(v) {
  try {
    const s = typeof v === 'string' ? v : JSON.stringify(v);
    if (s === undefined) return String(v);
    return s.length > 320 ? s.slice(0, 317) + '...' : s;
  } catch (_e) {
    return String(v);
  }
}

function runTool(exe, args, label) {
  const res = spawnSync(exe, args, {
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) throw new Error(`${label} 无法启动: ${res.error.message}`);
  if (res.status !== 0) {
    const tail = String(res.stderr || '').trim().split('\n').slice(-3).join(' | ').slice(0, 400);
    throw new Error(`${label} 退出码 ${res.status}: ${tail}`);
  }
  return res;
}

function ffmpegRun(args) {
  return runTool(FFMPEG, ['-y', '-loglevel', 'error', '-nostdin', ...args], 'ffmpeg');
}

/** 独立 ffprobe：返回 { tags: 小写键 map, attached: attached_pic 流数量 } */
function ffprobeInfo(file) {
  const res = runTool(
    path.join(ROOT, 'bin', 'ffprobe' + EXE_SUFFIX),
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', String(file)],
    'ffprobe'
  );
  const json = JSON.parse(res.stdout);
  const tags = {};
  const raw = (json.format && json.format.tags) || {};
  for (const k of Object.keys(raw)) tags[k.toLowerCase()] = raw[k];
  const streams = Array.isArray(json.streams) ? json.streams : [];
  const attached = streams.filter((s) => s.codec_type === 'video' && Number(s.disposition && s.disposition.attached_pic) === 1);
  return { tags, attached };
}

function rel(p) {
  return path.relative(TMP, p) || '.';
}

async function runCase(name, fn) {
  const started = Date.now();
  try {
    const info = await fn();
    const ms = Date.now() - started;
    results.push({ name, status: 'PASS', info: info || '', ms });
    console.log(`PASS  ${name.padEnd(16)} ${info || ''}  (${ms}ms)`);
  } catch (e) {
    const ms = Date.now() - started;
    const msg = e && e.message ? e.message : String(e);
    results.push({ name, status: 'FAIL', info: msg, ms });
    console.log(`FAIL  ${name.padEnd(16)} ${msg}  (${ms}ms)`);
  }
}

// ---------------------------------------------------------------------------
// 素材
// ---------------------------------------------------------------------------
function makeCoverMp3(out) {
  ffmpegRun([
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
    '-f', 'lavfi', '-i', 'color=c=red:s=64x64:d=1',
    '-map', '0:a', '-map', '1:v',
    '-c:a', 'libmp3lame', '-c:v', 'png',
    '-disposition:v', 'attached_pic', '-id3v2_version', '3',
    '-metadata', 'title=Orig', '-metadata', 'composer=JSBach',
    out,
  ]);
}

function makeFlac(out) {
  ffmpegRun(['-f', 'lavfi', '-i', 'sine=frequency=660:duration=1', '-c:a', 'flac', out]);
}

function makeWav(out) {
  ffmpegRun(['-f', 'lavfi', '-i', 'sine=frequency=880:duration=1', '-c:a', 'pcm_s16le', out]);
}

function loadModules() {
  ffmpeg = require('../src/main/ffmpeg.js');
  probeFile = ffmpeg.probeFile;
  const id3 = require('../src/main/id3.js');
  id3Read = id3.id3Read;
  id3Write = id3.id3Write;
  const lyric = require('../src/main/lyric.js');
  convertLyricFile = lyric.convertLyricFile;
  convertLyricItems = lyric.convertLyricItems;
  NodeID3 = require('node-id3');
  for (const [label, fn] of [
    ['ffmpeg.probeFile', probeFile],
    ['id3.id3Read', id3Read],
    ['id3.id3Write', id3Write],
    ['lyric.convertLyricFile', convertLyricFile],
    ['lyric.convertLyricItems', convertLyricItems],
    ['node-id3.read', NodeID3 && NodeID3.read],
    ['node-id3.write', NodeID3 && NodeID3.write],
  ]) {
    assert(typeof fn === 'function', `缺少 ${label}`);
  }
}

// ---------------------------------------------------------------------------
// 用例
// ---------------------------------------------------------------------------
const MP3 = path.join(TMP, 'cover.mp3');
const FLAC = path.join(TMP, 'tone.flac');
const WAV = path.join(TMP, 'plain.wav');

async function caseMp3KeepCover() {
  assert(isFile(MP3), '素材 cover.mp3 未生成');
  const before = ffprobeInfo(MP3);
  assert(before.attached.length > 0, '素材 cover.mp3 本身未检测到封面（attached_pic），无法验证保留逻辑');
  assert(before.tags.composer === 'JSBach', `素材 composer 应为 JSBach，实际 ${safeJson(before.tags.composer)}`);

  const w = await id3Write(MP3, { title: 'New Title' });
  assert(w && w.ok === true, `id3Write 应返回 {ok:true}，实际 ${safeJson(w)}`);

  const p = await probeFile(MP3);
  assert(p && p.ok === true, `probeFile 应返回 ok:true，实际 ${safeJson(p)}`);
  assert(p.hasCover === true, `写入后 hasCover 应为 true（封面丢失），实际 ${safeJson(p.hasCover)}`);
  assert(p.tags && p.tags.title === 'New Title', `probeFile tags.title 应为 "New Title"，实际 ${safeJson(p && p.tags && p.tags.title)}`);

  const info = ffprobeInfo(MP3);
  assert(info.attached.length > 0, '写入后独立 ffprobe 未检测到 attached_pic 封面流');
  assert(info.tags.composer === 'JSBach', `独立 ffprobe composer 应保留为 JSBach，实际 ${safeJson(info.tags.composer)}`);

  const t = NodeID3.read(MP3);
  assert(t && t.composer === 'JSBach', `node-id3 composer 应保留为 "JSBach"，实际 ${safeJson(t && t.composer)}`);
  assert(t && t.image && Buffer.isBuffer(t.image.imageBuffer) && t.image.imageBuffer.length > 0, 'node-id3 image 帧应存在且含图片数据');
  return `hasCover=${p.hasCover} title="${p.tags.title}" composer=${t.composer} 封面 ${t.image.imageBuffer.length}B`;
}

async function caseMp3ClearField() {
  assert(isFile(MP3), '依赖上一用例生成的 cover.mp3');
  const w = await id3Write(MP3, { title: '' });
  assert(w && w.ok === true, `id3Write 应返回 {ok:true}，实际 ${safeJson(w)}`);

  const p = await probeFile(MP3);
  assert(p.hasCover === true, `清空 title 后 hasCover 应仍为 true（封面丢失），实际 ${safeJson(p.hasCover)}`);
  assert(!(p.tags && p.tags.title), `清空后 title 应为空，实际 ${safeJson(p.tags && p.tags.title)}`);

  const info = ffprobeInfo(MP3);
  assert(info.attached.length > 0, '清空后独立 ffprobe 未检测到封面');
  assert(!info.tags.title, `独立 ffprobe 仍读到 title: ${safeJson(info.tags.title)}`);

  const t = NodeID3.read(MP3);
  assert(t.title === undefined, `node-id3 清空后 title 应为 undefined，实际 ${safeJson(t.title)}`);
  assert(t.composer === 'JSBach', `清空 title 不应影响 composer，实际 ${safeJson(t.composer)}`);
  assert(t.image, 'node-id3 清空后 image 帧应仍存在');
  return `title 已清除，hasCover=${p.hasCover}`;
}

async function caseFlacFfmpegWrite() {
  assert(isFile(FLAC), '素材 tone.flac 未生成');
  const w = await id3Write(FLAC, { title: 'Flac 标题', artist: '歌手甲', comment: '' });
  assert(w && w.ok === true, `id3Write(flac) 应返回 {ok:true}，实际 ${safeJson(w)}`);
  const r = await id3Read(FLAC);
  assert(r && r.ok === true && r.tags, `id3Read(flac) 应返回 {ok:true, tags}，实际 ${safeJson(r)}`);
  assert(r.tags.title === 'Flac 标题', `flac 回读 title 应为 "Flac 标题"，实际 ${safeJson(r.tags.title)}`);
  assert(r.tags.artist === '歌手甲', `flac 回读 artist 应为 "歌手甲"，实际 ${safeJson(r.tags.artist)}`);
  const info = ffprobeInfo(FLAC);
  assert(info.tags.title === 'Flac 标题', `独立 ffprobe title 不一致: ${safeJson(info.tags)}`);
  return `title="${r.tags.title}" artist="${r.tags.artist}"`;
}

async function caseUnsupportedExt() {
  assert(isFile(WAV), '素材 plain.wav 未生成');
  const before = fs.readFileSync(WAV);
  const w = await id3Write(WAV, { title: '不应写入' });
  assert(w && w.ok === false, `wav 应返回 ok:false，实际 ${safeJson(w)}`);
  assert(typeof w.error === 'string' && /不支持修改 ID3 信息/.test(w.error), `错误信息应为中文“不支持修改 ID3 信息”，实际 ${safeJson(w.error)}`);
  for (const ext of WRITABLE_EXTS) {
    assert(w.error.includes(ext), `错误信息应列出支持的格式 ${ext}，实际 ${safeJson(w.error)}`);
  }
  assert(fs.readFileSync(WAV).equals(before), '不支持的格式不应改动原文件');
  return `error="${w.error}"`;
}

async function caseLyricCreateFolder() {
  const dir = path.join(TMP, 'lyric');
  fs.mkdirSync(dir, { recursive: true });
  const src = path.join(dir, 'hello.lrc');
  fs.writeFileSync(src, '[ti:demo]\n[00:01.00]hello\n[00:02.00]world\n', 'utf8');

  const r1 = convertLyricFile(src, { codedFormat: 1, createFolder: true });
  assert(r1 && r1.ok === true, `createFolder:true 应成功，实际 ${safeJson(r1)}`);
  const expected1 = path.join(dir, 'OpenMusic', 'hello.lrc');
  assert(
    samePath(r1.outputPath, expected1),
    `createFolder:true 应输出到 <源目录>/OpenMusic/<同名>.lrc，期望 ${expected1}，实际 ${r1.outputPath}`
  );
  assert(isFile(r1.outputPath), `输出文件不存在: ${r1.outputPath}`);
  const text1 = fs.readFileSync(r1.outputPath, 'utf8');
  assert(text1.includes('[00:01.00]hello'), `输出内容缺少 [00:01.00]hello: ${safeJson(text1)}`);

  const custom = path.join(dir, 'custom_out');
  const r1b = convertLyricFile(src, { codedFormat: 1, outputPath: custom, createFolder: true });
  const expected1b = path.join(custom, 'OpenMusic', 'hello.lrc');
  assert(r1b && r1b.ok === true && samePath(r1b.outputPath, expected1b) && isFile(r1b.outputPath), `outputPath + createFolder:true 应输出到 ${expected1b}，实际 ${safeJson(r1b)}`);

  const r2 = convertLyricFile(src, { codedFormat: 1, createFolder: false });
  assert(r2 && r2.ok === true, `createFolder:false 应成功，实际 ${safeJson(r2)}`);
  assert(
    samePath(path.dirname(r2.outputPath), dir),
    `createFolder:false 应输出到源目录 ${dir}，实际 ${path.dirname(r2.outputPath)}`
  );
  assert(!samePath(r2.outputPath, src), 'createFolder:false 时输出不应覆盖源文件（同名应自动加序号）');
  assert(isFile(r2.outputPath), `输出文件不存在: ${r2.outputPath}`);

  const r3 = convertLyricFile(src, { codedFormat: 1, outputPath: custom, createFolder: false });
  const expected3 = path.join(custom, 'hello.lrc');
  assert(r3 && r3.ok === true && samePath(r3.outputPath, expected3) && isFile(r3.outputPath), `outputPath + createFolder:false 应输出到 ${expected3}，实际 ${safeJson(r3)}`);

  const batch = await convertLyricItems([{ id: 'l1', path: src }], { codedFormat: 1, createFolder: true });
  const expectedB = path.join(dir, 'OpenMusic', 'hello (1).lrc');
  assert(
    Array.isArray(batch) && batch.length === 1 && batch[0].id === 'l1' && batch[0].ok === true && samePath(batch[0].outputPath, expectedB),
    `convertLyricItems + createFolder:true 应输出到 ${expectedB}，实际 ${safeJson(batch)}`
  );
  return `${rel(r1.outputPath)} | ${rel(r2.outputPath)} | ${rel(batch[0].outputPath)}`;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
async function main() {
  const t0 = Date.now();
  console.log('OpenMusic smoke-id3-lyric');
  console.log(`  node   = ${process.version}`);
  console.log(`  root   = ${ROOT}`);
  console.log(`  产物目录 = ${TMP}`);

  assert(path.basename(TMP) === 'tmp-smoke-id3', `临时目录路径异常，拒绝清理: ${TMP}`);
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  fs.mkdirSync(TMP, { recursive: true });

  console.log('\n[setup] 加载模块并生成素材 ...');
  loadModules();
  if (!isFile(FFMPEG)) throw new Error(`找不到 ffmpeg: ${FFMPEG}`);
  makeCoverMp3(MP3);
  makeFlac(FLAC);
  makeWav(WAV);
  console.log(`  已生成: ${[MP3, FLAC, WAV].filter(isFile).map((p) => path.basename(p)).join(', ')}`);

  console.log('');
  await runCase('mp3 封面保留', caseMp3KeepCover);
  await runCase('mp3 清空字段', caseMp3ClearField);
  await runCase('flac ffmpeg 写入', caseFlacFfmpegWrite);
  await runCase('不支持的格式', caseUnsupportedExt);
  await runCase('歌词 createFolder', caseLyricCreateFolder);

  const nPass = results.filter((r) => r.status === 'PASS').length;
  const nFail = results.filter((r) => r.status === 'FAIL').length;
  console.log('\n==================== smoke-id3-lyric 汇总 ====================');
  for (const r of results) {
    const info = r.info.length > 120 ? r.info.slice(0, 117) + '...' : r.info;
    console.log(`${r.status.padEnd(5)} ${r.name.padEnd(16)} ${(r.ms + 'ms').padEnd(9)} ${info}`);
  }
  console.log('----------------------------------------------------------------');
  console.log(`共 ${results.length} 项：PASS ${nPass} / FAIL ${nFail}，总耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log(`产物保留在: ${TMP}`);
  if (nFail > 0) {
    process.exitCode = 1;
    console.log('存在 FAIL 用例 → 退出码 1');
  }
}

main().catch((e) => {
  console.error('\n[smoke-id3-lyric] 致命错误:', e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
