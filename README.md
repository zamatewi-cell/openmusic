# OpenMusic

开源全能音频格式转换器（Electron + Vue 3 + FFmpeg），集音频/视频格式转换、合并、压缩、分割、ID3 信息编辑与歌词转换于一体，离线可用，全部功能免费开放。

## 功能

| 模块 | 说明 |
| --- | --- |
| 格式转换 | 音频/视频 → mp3、mp2、m4a、m4r、wav、flac、ogg、amr、wma、ac3、aac、aiff；可选码率、采样率、声道、音量、保留封面、输出目录（可与源相同/自定义/自动建 OpenMusic 子目录）、完成后删除源文件；冲突自动改名不覆盖 |
| 加密音乐格式 | 直接导入各平台加密音频参与转换、合并、压缩、分割，界面自动解密为真实音频后处理（见下方表格） |
| 视频转音频 | 从视频文件提取音轨并转码为任意输出格式 |
| 音频合并 | 列表排序后合并为一个文件（统一转码 + concat），可选输出格式/码率/文件名；支持上移/下移按钮和拖拽排序，单次最多合并 100 个文件 |
| 音频压缩 | 与原格式一致或转指定格式，自定义码率/采样率/声道；完成后显示节省了多少空间 |
| 音频分割 | 按每段时长 或 平均分 N 段；可选输出格式 |
| ID3 信息编辑 | 读写 标题/艺术家/专辑/年份/音轨号/流派/注释（mp3 用 node-id3，保存时保留封面等未编辑的帧；其他格式用 ffmpeg 重封装）；不支持的格式直接禁用保存 |
| 歌词转换 | KRC / QRC / TRC / LRC → LRC，支持 UTF-8 / ANSI(GBK) |
| 设置 | 输出目录、自动建文件夹、完成后删源、保留封面、默认音量、外观（浅色 / 深色 / 跟随系统） |

### 支持的加密音乐格式

| 平台 | 扩展名 | 说明 |
| --- | --- | --- |
| 酷狗音乐 | `kgm` `kgma` `kgg` `vpr` | `kgm`/`kgma`/`vpr` 密钥内嵌文件头，离线可解；`kgg` 读取本机酷狗数据库（`%APPDATA%\KuGou8\KGMusicV3.db`）中的歌曲密钥 |
| 网易云音乐 | `ncm` `uc` | `ncm` 还原 mp3/flac；`uc` 为缓存文件，整体异或后按内容识别 |
| QQ 音乐 | `qmc0` `qmc2` `qmc3` `qmc4` `qmc6` `qmc8` `qmcflac` `qmcogg`、`mgg` `mgg0` `mgg1` `mggl`、`mflac` `mflac0`、`tkm`、`bkcmp3` `bkcm4a` `bkcflac` `bkcwav` `bkcape` `bkcogg` `bkcwma`、`mmp4` | 按文件尾标记走静态 / Map / RC4 流密码，内嵌密钥用腾讯 TEA 派生 |
| QQ 音乐 TM | `tm0` `tm3`（mp3）、`tm2` `tm6`（m4a） | 补回文件头 / 直接作为标准音频 |
| 酷我音乐 | `kwm` | |
| 虾米 / 喜马拉雅 | `xm`（按文件头自动区分）、`x2m` `x3m` | 喜马拉雅新版 `.xm` 为多段 AES + Base64 还原 |
| 咪咕音乐 | `mg3d` | |

> 文件选择器的「音视频文件」过滤清单只保留实际能处理的格式。少数平台加密格式（如 `kya`、`silk`、`qy2`/`qy3` 等）和私有视频封装（`qsv`/`kux`/`qlv`/`ifox`/`ykv`）没有可靠的离线解密方案，已从清单中移除；通过「所有文件」强制选择时会提示“不支持的加密或专有格式”。

通用能力：

- 拖拽添加文件或**文件夹**（文件夹递归展开其中的音视频文件），重复文件自动去重。
- 列表单独显示「输出文件」列，可一键打开输出目录或在资源管理器中定位文件。
- 全部处理完成后主按钮变为「重新转换 / 重新合并…」，点击会先确认再整表重跑，避免误触重复转码。
- 每个页面的任务互相独立：在 A 页点「取消全部」不会影响 B 页正在进行的任务。
- 时长未知的文件使用不确定进度动画，不再停在 0%。
- 任务进行中关闭窗口会先确认；选择退出时会先中止 ffmpeg 并清理未完成的输出文件，不残留后台进程。
- 记住窗口大小/位置和最大化状态；窗口在后台时任务完成会发送系统通知。
- 深色模式（浅色 / 深色 / 跟随系统）。

## 快捷键

| 快捷键 | 作用 |
| --- | --- |
| `Ctrl + O` | 添加文件 |
| `Ctrl + Enter` | 开始（转换 / 合并 / 压缩 / 分割） |
| `Esc` | 取消全部（仅在任务进行中） |
| `Delete` | 移除当前选中的行 |

有弹窗或确认框打开时快捷键暂不生效。

## 下载安装

直接使用请到 [Releases](https://github.com/zamatewi-cell/openmusic/releases/latest) 下载：

- `OpenMusic-Setup-x.y.z.exe`：安装包（按当前用户安装，无需管理员权限，可自选安装目录，会创建桌面与开始菜单快捷方式）。
- `OpenMusic-Portable-x.y.z.exe`：便携版，单文件、免安装。

安装包未做代码签名，Windows SmartScreen 可能提示「未知发布者」，选择「仍要运行」即可。

## 从源码运行

```bash
git clone https://github.com/zamatewi-cell/openmusic.git
cd openmusic
npm install
# 下载 FFmpeg 并放入 bin/（见下方说明）
npm start                   # 启动应用
npm run smoke               # 纯 Node 功能冒烟测试（自动生成测试素材，16 项全过；空闲时约 60s，机器繁忙时可能要 2 分钟）
npm run smoke:id3           # ID3 封面保留 + 歌词 createFolder 冒烟（5 项）
```

> **FFmpeg 不在仓库中**（可执行文件较大）。请从 [gyan.dev 的 Windows 构建](https://www.gyan.dev/ffmpeg/builds/) 下载 `release-essentials` 压缩包，把其中的 `bin/ffmpeg.exe` 和 `bin/ffprobe.exe` 放到项目的 `bin/` 目录。本项目使用 FFmpeg 9.0.1 essentials 构建开发与测试，其它版本未逐一验证。
>
> 环境说明：`package.json` 使用 `electron@31.7.7`。`npm install` 时若 Electron 下载缓慢，可设置镜像 `ELECTRON_MIRROR`（例如 `https://npmmirror.com/mirrors/electron/`），或手动把官方 `electron-v31.7.7-win32-x64.zip` 解压到 `node_modules/electron/dist/` 并写入 `node_modules/electron/path.txt`（内容为 `electron.exe`）。
>
> 注意：如果启动后控制台报 `Cannot read properties of undefined (reading 'requestSingleInstanceLock')`，说明当前终端环境设置了 `ELECTRON_RUN_AS_NODE=1`（某些 Electron 应用内嵌的终端会继承该变量），去掉它再启动即可。

### 命令行批量转换酷狗加密音频

```bash
node scripts/kugou-batch.js "D:\Music\KugouMusic" "D:\Music\download" --dup-check "D:\Music" --bitrate 320
```

- 复用项目自身的解密模块与任务执行器，逐首解密 → 转码为 mp3（默认 320 kbps，保留封面），解密后已是 mp3 的直接复制。
- `--dup-check <目录>` 检查已有曲库（可多次指定）：规范化文件名相同，或标题相同且时长差 ≤ 2 秒即视为重复并跳过；`--dry-run` 只打印清单不转换。
- `.kgg` 需要本机酷狗数据库 `KGMusicV3.db`（自动定位 `%APPDATA%\KuGou8`，也可用环境变量 `OPENMUSIC_KUGOU_DB` 指定）。

## 打包

```bash
npm run pack    # 仅生成免安装目录 dist/win-unpacked/
npm run dist    # 生成安装包与便携版
```

`npm run dist` 产物在 `dist/`（使用最高压缩，首次构建约 10 分钟）：

- `OpenMusic-Setup-1.0.0.exe`：NSIS 安装包，约 140 MB（可选安装目录，创建桌面与开始菜单快捷方式，按当前用户安装、无需管理员权限）。
- `OpenMusic-Portable-1.0.0.exe`：便携版，约 130 MB，单文件、免安装。

说明：

- 打包前 `bin/` 下必须已有 `ffmpeg.exe` 和 `ffprobe.exe`（见「从源码运行」）。ffmpeg / ffprobe 通过 `extraResources` 放在 `resources/bin/`，应用启动时自动从该目录定位（开发态则使用项目根的 `bin/`），安装包因此比较大。
- 配置中的 `electronDist` 指向 `node_modules/electron/dist`，直接复用 `npm install` 已装好的 Electron，**打包全程无需联网**。若删除该项，electron-builder 会自行下载 Electron；GitHub 访问困难时可设置 `ELECTRON_MIRROR`。
- 应用图标来自应用内 Logo（`build/icon.ico`）。未配置代码签名证书，安装时 Windows SmartScreen 可能提示「未知发布者」。
- 修改 Logo 后运行 `npm run icon` 可重新生成 `build/icon.ico`（Electron 离屏渲染，无需联网）。

开发截图冒烟（无需人工操作，`OPENMUSIC_SMOKE_*` 均为可选测试环境变量，详见 [`docs/IPC_CONTRACT.md`](docs/IPC_CONTRACT.md) 的「验证」一节）：

```bash
set OPENMUSIC_SMOKE_CAPTURE=%CD%\shot.png
npx electron .
```

## 验证状态

- `scripts/smoke.js`：**16/16 PASS**（约 60s）——probe、convert（9 子项：多格式/防覆盖/keepCover/采样率声道/音量/createFolder/删源）、compress、split（时长+段数）、merge、video2audio、cancel、lyric（LRC/KRC/TRC/QRC×UTF-8/GBK 共 6 子项）、id3（4 子项）、settings、以及回归用例 cancel-runid（按 runId 取消互不影响）、merge-cap（合并数量上限）、result-size（完成事件带输出大小）、kugou（合成 .kgma：解密一致 / probeFile / 任务转 mp3 / Map 掩码表自检）、decrypt（现场合成 ncm / kwm / xm / x2m / x3m / mg3d / qmc0 / tm0 / uc，验证还原、探测与任务转码）、destroy（退出时等待 ffmpeg 收尾并清理未完成输出）。
- `scripts/smoke-id3-lyric.js`：**5/5 PASS**——mp3 保存后封面与作曲等帧保留、清空字段、flac 写入、不支持的格式、歌词 `createFolder`。
- Electron 端到端 UI 冒烟（真实 Electron 启动）：添加文件 → 开始转换/合并/分割/压缩/视频转音频 均完成且产出文件正确；CSP 生效且无违规；7 个页面均注册快捷键入口；任务进行中关闭窗口的两个分支（继续等待 / 退出并中止）均符合预期且无 ffmpeg 残留。
- 打包产物：`dist/win-unpacked/OpenMusic.exe` 与便携版 `OpenMusic-Portable-1.0.0.exe` 均可正常运行并完成转换（ffmpeg 从 `resources/bin/` 加载）。
- 各页面空状态、选项联动（格式→码率表）、设置弹窗均经真实 Electron 启动截图核对，无控制台错误。

## 界面预览

| 格式转换（完成） | 音频压缩（节省统计） | 设置（外观） |
| --- | --- | --- |
| ![](docs/screenshots/02-convert-done.png) | ![](docs/screenshots/07-compress.png) | ![](docs/screenshots/06-settings.png) |

| 格式转换（深色模式） | 音频合并（完成） | ID3 信息编辑 |
| --- | --- | --- |
| ![](docs/screenshots/10-dark-convert.png) | ![](docs/screenshots/03-merge-done.png) | ![](docs/screenshots/04-id3.png) |

更多截图：`docs/screenshots/01-convert-empty.png`、`05-lyric.png`、`08-split.png`、`09-video2audio.png`。

## 目录结构

```
openmusic/
├─ package.json                name: openmusic，main: src/main/index.js；build 字段为 electron-builder 配置
├─ LICENSE                     MIT
├─ bin/                        ffmpeg.exe / ffprobe.exe（不入库，需自行放入）
├─ build/icon.ico              应用图标（由应用内 Logo 生成）
├─ src/
│  ├─ shared/constants.js      共享常量（格式表/码率/状态枚举/默认设置，UMD）
│  ├─ main/                    Electron 主进程（纯 Node 模块，可独立测试）
│  │  ├─ index.js              应用启动、窗口（状态记忆/关闭确认/安全加固）、IPC 注册、冒烟钩子
│  │  ├─ ffmpeg.js             ffmpeg/ffprobe 定位、probeFile、输出路径/命名、参数构建
│  │  ├─ decrypt.js            加密音频统一解密层（ncm/uc、kwm、qmc 全系、mgg/mflac、tm、xm/x2m/x3m、mg3d 等）
│  │  ├─ kugou.js              酷狗加密音频解密（.kgm/.kgma/.kgg/.vpr；kgg 读取本机酷狗数据库的 eKey）
│  │  ├─ drm-tables.js         解密用常量表（QMC 静态盒、喜马拉雅扰序表等）
│  │  ├─ tasks.js              任务执行器：convert/video2audio/compress/split/merge，进度/取消/退出收尾
│  │  ├─ settings.js           JSON 设置存取（userData/settings.json）
│  │  ├─ lyric.js              歌词转换（KRC/QRC/TRC/LRC → LRC，UTF-8/GBK）
│  │  └─ id3.js                ID3/元数据读写（保留未编辑的帧）
│  ├─ preload/index.js         contextBridge 暴露 window.openmusic（见 docs/IPC_CONTRACT.md）
│  └─ renderer/                无打包器：Vue 3 + Element Plus UMD（src/renderer/vendor/）
│     ├─ index.html, styles.css, theme.js, app.js
│     └─ pages/                shared.js（共享层）与各功能页组件（window.OM.pages.xxx）
├─ scripts/                    copy-vendor.js、smoke.js、smoke-id3-lyric.js、gen-icon.js、kugou-batch.js（命令行批量转酷狗加密音频）
└─ docs/IPC_CONTRACT.md        完整架构/IPC/行为契约
```

## 许可证

本项目源代码采用 [MIT License](LICENSE)。

安装包与便携版内附带以下第三方组件，它们以独立进程方式被调用，各自遵循其原始许可证：

| 组件 | 许可证 | 说明 |
| --- | --- | --- |
| [FFmpeg](https://ffmpeg.org/) | [GPL-3.0-or-later](https://www.gnu.org/licenses/gpl-3.0.html) | 音视频处理，使用 gyan.dev 的 essentials 构建 |
| Electron | MIT | 应用运行时 |
| Vue 3、Element Plus | MIT | 界面框架 |
| node-id3、iconv-lite | MIT | ID3 读写与字符编码 |
