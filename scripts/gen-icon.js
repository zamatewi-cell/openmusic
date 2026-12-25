// 把应用 Logo（SVG，与 renderer 里 OM.logoSvg 相同）渲染成多尺寸 PNG，并组装为 Windows 图标 build/icon.ico
// 用法：npm run icon（Electron 离屏渲染，无需联网；修改 Logo 后重新运行即可）
'use strict';

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'build');
const SIZES = [16, 32, 48, 64, 128, 256];

const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none">' +
  '<defs><linearGradient id="g" x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">' +
  '<stop offset="0" stop-color="#6671FF"/><stop offset="0.55" stop-color="#7C5CF6"/><stop offset="1" stop-color="#A456F2"/>' +
  '</linearGradient></defs>' +
  '<rect x="1.5" y="1.5" width="21" height="21" rx="6.2" fill="url(#g)"/>' +
  '<path d="M9.6 16.6V8.4l7.2-1.7v8" stroke="#ffffff" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>' +
  '<ellipse cx="7.6" cy="16.7" rx="2.2" ry="1.9" fill="#ffffff"/>' +
  '<ellipse cx="14.8" cy="14.9" rx="2.2" ry="1.9" fill="#ffffff"/>' +
  '</svg>';

function pageHtml(size) {
  // 图标铺满画布；四周留 1px 透明边，避免小尺寸下圆角被裁切
  const s = size - 2;
  return (
    '<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:transparent;overflow:hidden}' +
    '#i{position:absolute;left:1px;top:1px;width:' + s + 'px;height:' + s + 'px}</style></head><body>' +
    '<div id="i">' + SVG + '</div></body></html>'
  );
}

// ICO 容器：头部 + 目录项 + PNG 数据（Windows Vista 起支持 PNG 压缩的图标）
function buildIco(pngs) {
  const count = pngs.length;
  const headerSize = 6 + count * 16;
  let total = headerSize;
  pngs.forEach((p) => { total += p.data.length; });
  const buf = Buffer.alloc(total);
  buf.writeUInt16LE(0, 0); // reserved
  buf.writeUInt16LE(1, 2); // type: icon
  buf.writeUInt16LE(count, 4);
  let offset = headerSize;
  pngs.forEach((p, i) => {
    const e = 6 + i * 16;
    buf.writeUInt8(p.size >= 256 ? 0 : p.size, e);
    buf.writeUInt8(p.size >= 256 ? 0 : p.size, e + 1);
    buf.writeUInt8(0, e + 2);
    buf.writeUInt8(0, e + 3);
    buf.writeUInt16LE(1, e + 4);
    buf.writeUInt16LE(32, e + 6);
    buf.writeUInt32LE(p.data.length, e + 8);
    buf.writeUInt32LE(offset, e + 12);
    p.data.copy(buf, offset);
    offset += p.data.length;
  });
  return buf;
}

app.whenReady().then(async () => {
  try {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const pngs = [];
    // 窗口固定 256×256（Windows 有最小窗口尺寸），各尺寸图标绘制在左上角后按目标尺寸裁剪
    const win = new BrowserWindow({
      width: 256,
      height: 256,
      show: false,
      frame: false,
      transparent: true,
      useContentSize: true,
      webPreferences: { offscreen: true },
    });
    for (const size of SIZES) {
      await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(pageHtml(size)));
      await new Promise((r) => setTimeout(r, 350));
      const image = await win.webContents.capturePage({ x: 0, y: 0, width: size, height: size });
      const data = image.resize({ width: size, height: size }).toPNG();
      pngs.push({ size, data });
      if (size === 256) fs.writeFileSync(path.join(OUT_DIR, 'icon.png'), data);
    }
    win.destroy();
    fs.writeFileSync(path.join(OUT_DIR, 'icon.ico'), buildIco(pngs));
    console.log('[icon] written:', path.join(OUT_DIR, 'icon.ico'), fs.statSync(path.join(OUT_DIR, 'icon.ico')).size, 'bytes;', pngs.map((p) => p.size + ':' + p.data.length).join(' '));
  } catch (e) {
    console.error('[icon] failed:', e && e.stack ? e.stack : e);
    process.exitCode = 1;
  }
  app.quit();
});
