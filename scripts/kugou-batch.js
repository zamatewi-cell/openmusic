#!/usr/bin/env node
'use strict';

/**
 * OpenMusic - 酷狗加密音频批量转换工具（.kgm / .kgma / .kgg -> mp3 等）
 *
 * 复用项目自身的解密模块（src/main/kugou.js）与任务执行链路（src/main/tasks.js），纯 Node 运行，无需启动界面。
 *
 * 用法：
 *   node scripts/kugou-batch.js <源目录或文件> <输出目录> [选项]
 *
 * 选项：
 *   --format <fmt>        输出格式，默认 mp3（支持 ffmpeg.js FORMAT_INFO 中的格式）
 *   --bitrate <kbps>      有损格式码率，默认 320
 *   --dup-check <目录>    检查该目录（可重复指定）下是否已有同一首歌，重复则跳过不转换
 *   --recursive           递归扫描源目录
 *   --dry-run             只分析并打印将转换 / 跳过的清单，不实际转换
 *   --json                额外输出机器可读的 JSON 结果（写到 stdout 末尾）
 *
 * 重复判定规则（--dup-check）：
 *   1) 规范化文件名相同（忽略大小写、全半角与标点空格差异）；
 *   2) 标题相同（标签 title，缺省取「歌手 - 歌名」的文件名后半段）且时长差 ≤ 2 秒。
 *
 * 说明：
 *   - .kgm / .kgma（crypto_ver 3）可离线直接解密；
 *   - .kgg（crypto_ver 5）需要本机酷狗数据库 KGMusicV3.db（自动定位 %APPDATA%\KuGou8，
 *     也可用环境变量 OPENMUSIC_KUGOU_DB 指定）；
 *   - 解密后本身就是目标格式的文件（如 .kgm 内是 mp3 且目标为 mp3）直接复制，不二次编码。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const kugou = require(path.join(ROOT, 'src', 'main', 'kugou.js'));
const ff = require(path.join(ROOT, 'src', 'main', 'ffmpeg.js'));
const tasks = require(path.join(ROOT, 'src', 'main', 'tasks.js'));

const AUDIO_FMTS = new Set(['mp3', 'flac', 'ogg', 'm4a', 'wav', 'aac', 'wma', 'opus', 'm4r', 'aiff']);

function usage(code) {
  const text = [
    '用法: node scripts/kugou-batch.js <源目录或文件> <输出目录> [选项]',
    '',
    '选项:',
    '  --format <fmt>      输出格式，默认 mp3',
    '  --bitrate <kbps>    码率，默认 320',
    '  --dup-check <目录>  已有曲库目录（可多次指定），重复歌曲跳过不转换',
    '  --recursive         递归扫描源目录',
    '  --dry-run           只分析，不转换',
    '  --json              输出 JSON 结果',
  ].join('\n');
  (code ? console.error : console.log)(text);
  process.exit(code || 0);
}

function parseArgs(argv) {
  const args = { src: '', out: '', format: 'mp3', bitrate: 320, dupDirs: [], recursive: false, dryRun: false, json: false };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') usage(0);
    else if (a === '--recursive' || a === '-r') args.recursive = true;
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--json') args.json = true;
    else if (a === '--format' || a === '--bitrate' || a === '--dup-check') {
      const v = argv[++i];
      if (v === undefined) usage(2);
      if (a === '--format') args.format = String(v).toLowerCase();
      else if (a === '--bitrate') args.bitrate = Number(v) || 320;
      else args.dupDirs.push(path.resolve(v));
    } else if (a.startsWith('--')) {
      console.error('未知选项: ' + a);
      usage(2);
    } else rest.push(a);
  }
  args.src = rest[0] ? path.resolve(rest[0]) : '';
  args.out = rest[1] ? path.resolve(rest[1]) : '';
  if (!args.src || !args.out) usage(2);
  return args;
}

function isKugouFile(p) {
  return kugou.isKugouExt(path.extname(p).replace(/^\./, ''));
}

function collectSource(src, recursive) {
  let st;
  try {
    st = fs.statSync(src);
  } catch (e) {
    throw new Error('源路径不存在: ' + src);
  }
  if (st.isFile()) {
    if (!isKugouFile(src)) throw new Error('不是酷狗加密文件（.kgm / .kgma / .kgg）: ' + src);
    return [src];
  }
  if (!st.isDirectory()) throw new Error('源路径既不是文件也不是目录: ' + src);
  const out = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (recursive) walk(p);
      } else if (ent.isFile() && isKugouFile(p)) out.push(p);
    }
  };
  walk(src);
  return out.sort();
}

const EXISTING_AUDIO_RE = /\.(mp3|flac|ogg|m4a|m4r|wav|aac|wma|ape|aiff?|opus)$/i;

function collectExistingAudio(dupDirs, excludeDir) {
  const out = [];
  const seen = new Set();
  for (const dir of dupDirs) {
    if (!fs.existsSync(dir)) continue;
    const walk = (d) => {
      if (excludeDir && path.resolve(d).toLowerCase() === path.resolve(excludeDir).toLowerCase()) return;
      let ents;
      try {
        ents = fs.readdirSync(d, { withFileTypes: true });
      } catch (e) {
        return;
      }
      for (const ent of ents) {
        const p = path.join(d, ent.name);
        if (ent.isDirectory()) walk(p);
        else if (ent.isFile() && EXISTING_AUDIO_RE.test(ent.name)) {
          const k = p.toLowerCase();
          if (!seen.has(k)) {
            seen.add(k);
            out.push(p);
          }
        }
      }
    };
    walk(dir);
  }
  return out.sort();
}

// ---- 名称规范化 / 标题提取 ----
function stripExt(name) {
  return String(name || '').replace(/\.(kgg|kgma|kgm|mp3|flac|ogg|m4a|wav|aac|wma|ape|aiff?|opus)$/i, '');
}
function normCompact(s) {
  return String(s || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, ' ')
    .replace(/[（）()\[\]【】《》<>·.,，。！!？?~\-_、\/\\|:：;；"'“”‘’]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/ /g, '');
}
function titleOf(filePath, tags) {
  if (tags && tags.title) return String(tags.title);
  const base = stripExt(path.basename(filePath));
  const i = base.indexOf(' - ');
  return i >= 0 ? base.slice(i + 3) : base;
}
function titleMatches(a, b) {
  const x = normCompact(a);
  const y = normCompact(b);
  if (!x || !y) return false;
  if (x === y) return true;
  if (x.length >= 2 && y.length >= 2 && (x.includes(y) || y.includes(x))) return true;
  return false;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const targetFmt = args.format;
  if (!AUDIO_FMTS.has(targetFmt) || !ff.isSupportedFormat(targetFmt)) {
    throw new Error('不支持的输出格式: ' + targetFmt);
  }
  const srcFiles = collectSource(args.src, args.recursive);
  console.log(`源: ${args.src}（${srcFiles.length} 个酷狗加密文件）`);
  console.log(`输出: ${args.out}（格式 ${targetFmt}${['mp3', 'ogg', 'm4a', 'aac', 'wma'].includes(targetFmt) ? ' @ ' + args.bitrate + 'kbps' : ''}）`);

  // 1) 逐个解密并探测元数据（每首只解密一次，临时文件用完即删）
  const metas = [];
  let decryptFail = 0;
  for (let i = 0; i < srcFiles.length; i++) {
    const file = srcFiles[i];
    const name = path.basename(file);
    process.stdout.write(`\r分析中 ${i + 1}/${srcFiles.length} ...`);
    const dec = kugou.decryptToTempFile(file);
    if (!dec.ok) {
      decryptFail++;
      metas.push({ file, name, ok: false, error: dec.error || '解密失败' });
      continue;
    }
    try {
      const pr = await ff.probeFile(dec.path);
      if (!pr.ok) {
        metas.push({ file, name, ok: false, error: '解密后无法解析：' + (pr.error || '') });
      } else {
        metas.push({
          file,
          name,
          ok: true,
          innerExt: dec.ext,
          duration: Number(pr.duration) || 0,
          bitrate: Number(pr.bitrate) || 0,
          tags: pr.tags || {},
          hasCover: !!pr.hasCover,
        });
      }
    } finally {
      kugou.removeTempDir(dec.dir);
    }
  }
  process.stdout.write('\r' + ' '.repeat(40) + '\r');

  // 2) 重复检测
  const dupMap = { skipped: [] };
  if (args.dupDirs.length) {
    const existing = collectExistingAudio(args.dupDirs, args.src);
    console.log(`检查曲库: ${args.dupDirs.join(' ; ')}（已有音频 ${existing.length} 个）`);
    const lib = [];
    for (let i = 0; i < existing.length; i++) {
      const p = existing[i];
      process.stdout.write(`\r探测曲库 ${i + 1}/${existing.length} ...`);
      const pr = await ff.probeFile(p);
      lib.push({
        file: p,
        name: path.basename(p),
        compact: normCompact(stripExt(path.basename(p))),
        title: titleOf(p, pr && pr.ok ? pr.tags : null),
        duration: pr && pr.ok ? Number(pr.duration) || 0 : 0,
      });
    }
    process.stdout.write('\r' + ' '.repeat(40) + '\r');

    for (const m of metas) {
      if (!m.ok) continue;
      const compact = normCompact(stripExt(m.name));
      const title = titleOf(m.file, m.tags);
      for (const e of lib) {
        let reason = '';
        if (compact && compact === e.compact) reason = '文件名相同';
        else if (titleMatches(title, e.title) && Math.abs(m.duration - e.duration) <= 2) {
          reason = `标题相同时长接近（Δ${Math.abs(m.duration - e.duration).toFixed(1)}s）`;
        }
        if (reason) {
          m.dup = { file: e.file, reason };
          dupMap.skipped.push(m);
          break;
        }
      }
    }
  }

  const okList = metas.filter((m) => m.ok && !m.dup);
  const failedList = metas.filter((m) => !m.ok);

  // 3) 清单
  console.log('\n---- 处理清单 ----');
  for (const m of metas) {
    const dur = m.ok ? `${Number(m.duration).toFixed(1)}s` : '-';
    if (!m.ok) console.log(`  [失败] ${m.name}: ${m.error}`);
    else if (m.dup) console.log(`  [跳过·重复] ${m.name}  ≈  ${path.basename(m.dup.file)}（${m.dup.reason}）`);
    else console.log(`  [转换] ${m.name}  (${m.innerExt} ${dur}) -> ${targetFmt.toUpperCase()}`);
  }
  console.log(`共 ${metas.length} 个：待转换 ${okList.length}，重复跳过 ${metas.filter((m) => m.dup).length}，失败 ${failedList.length}`);

  if (args.dryRun) {
    if (args.json) console.log(JSON.stringify({ total: metas.length, convert: okList.length, skipped: dupMap.skipped.length, failed: failedList.length }, null, 2));
    return;
  }
  if (!okList.length) {
    console.log('没有需要转换的文件。');
    return;
  }

  fs.mkdirSync(args.out, { recursive: true });
  const results = [];
  const copyList = [];
  const transcodeList = [];
  for (const m of okList) {
    // 解密后已经是目标格式（如 .kgm 内是 mp3 且目标 mp3）：直接复制，避免二次有损编码
    if (m.innerExt === targetFmt) copyList.push(m);
    else transcodeList.push(m);
  }

  // 3a) 已是目标格式的文件直接解密写出
  for (const m of copyList) {
    const dec = kugou.decryptKugouFile(m.file);
    if (!dec.ok) {
      results.push({ file: m.file, ok: false, error: dec.error });
      continue;
    }
    const base = stripExt(m.name);
    const target = ff.uniquePath(path.join(args.out, `${base}.${targetFmt}`));
    fs.writeFileSync(target, dec.audio);
    results.push({ file: m.file, ok: true, output: target, mode: 'copy', size: dec.audio.length });
    console.log(`  已复制（原格式即 ${targetFmt}）: ${path.basename(target)}`);
  }

  // 3b) 其余走项目任务执行器：解密 -> ffmpeg 转码 -> 清理临时文件
  if (transcodeList.length) {
    const idMap = new Map();
    const items = transcodeList.map((m, i) => {
      const id = 'k' + i;
      idMap.set(id, m);
      return { id, path: m.file };
    });
    const doneByFile = new Map();
    const emit = (ev) => {
      const m = idMap.get(ev.id);
      if (!m) return;
      if (ev.status === 3) {
        doneByFile.set(m.file, { ok: true, output: ev.result && ev.result.outputPath, size: ev.result && ev.result.size });
        const outName = ev.result && ev.result.outputPath ? path.basename(ev.result.outputPath) : '';
        console.log(`  [完成] ${m.name} -> ${outName}`);
      } else if (ev.status === 4) {
        const err = (ev.result && ev.result.error) || ev.message || '转换失败';
        doneByFile.set(m.file, { ok: false, error: err });
        console.log(`  [失败] ${m.name}: ${err}`);
      }
    };
    console.log(`\n开始转换 ${transcodeList.length} 个文件 ...`);
    const run = await tasks.startTask(
      {
        type: 'convert',
        items,
        options: {
          format: targetFmt,
          quality: args.bitrate * 1000,
          outputPath: args.out,
          keepCover: true,
          deleteSourceFile: false,
          createFolder: false,
        },
      },
      emit
    );
    for (const m of transcodeList) {
      const r = doneByFile.get(m.file) || { ok: false, error: (run && run.error) || '未返回结果' };
      results.push(Object.assign({ file: m.file, mode: 'transcode' }, r));
    }
  }

  const okCount = results.filter((r) => r.ok).length;
  const failCount = results.length - okCount;
  console.log('\n================ 汇总 ================');
  console.log(`总数 ${metas.length} | 重复跳过 ${metas.filter((m) => m.dup).length} | 转换成功 ${okCount} | 失败 ${failCount + failedList.length}`);
  for (const r of results.filter((x) => !x.ok)) console.log(`  失败: ${path.basename(r.file)} - ${r.error}`);
  for (const m of failedList) console.log(`  失败: ${m.name} - ${m.error}`);
  if (args.json) {
    console.log('\nJSON ' + JSON.stringify({
      total: metas.length,
      skipped: dupMap.skipped.map((m) => ({ file: m.file, dupOf: m.dup.file, reason: m.dup.reason })),
      results: results.map((r) => ({ file: r.file, ok: r.ok, output: r.output, error: r.error, mode: r.mode })),
    }));
  }
  if (failCount + failedList.length > 0) process.exitCode = 1;
}

main().catch((e) => {
  console.error('[kugou-batch] 错误:', e && e.message ? e.message : e);
  process.exitCode = 1;
});
