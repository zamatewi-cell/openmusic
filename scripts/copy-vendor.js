// 将渲染层所需的 UMD 版 Vue / Element Plus 复制到 src/renderer/vendor
// 这样渲染进程无需打包构建，直接用 <script> 加载
// element-plus-dark.css 为 Element Plus 官方深色变量集（html.dark { --el-* }），配合 theme.js 切换
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const outDir = path.join(root, 'src', 'renderer', 'vendor');
fs.mkdirSync(outDir, { recursive: true });

const files = [
  ['node_modules/vue/dist/vue.global.prod.js', 'vue.global.prod.js'],
  ['node_modules/element-plus/dist/index.full.min.js', 'element-plus.full.min.js'],
  ['node_modules/element-plus/dist/index.css', 'element-plus.css'],
  ['node_modules/element-plus/theme-chalk/dark/css-vars.css', 'element-plus-dark.css'],
];

let ok = true;
for (const [src, dst] of files) {
  const from = path.join(root, src);
  const to = path.join(outDir, dst);
  try {
    fs.copyFileSync(from, to);
    console.log('[vendor] copied', dst, fs.statSync(to).size);
  } catch (e) {
    ok = false;
    console.warn('[vendor] WARN missing', src, e.message);
  }
}
process.exit(ok ? 0 : 0);
