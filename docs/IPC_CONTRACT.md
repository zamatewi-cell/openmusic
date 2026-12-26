# OpenMusic 架构与 IPC 契约（开发基准）

> 本文档描述 OpenMusic 的模块划分、IPC 接口与行为约定，是修改代码时的对照基准；实现发生变化时请同步更新本文档。
> 无打包器：渲染进程直接加载 `src/renderer/vendor/` 下的 Vue3 / Element Plus UMD 文件。

## 目录与文件归属

```
openmusic/
├─ package.json                     name=openmusic main=src/main/index.js
├─ bin/ffmpeg.exe, ffprobe.exe      ffmpeg 9.0.1（不入库，需自行放入；打包时随应用分发）
├─ scripts/copy-vendor.js           postinstall 复制 vue/element-plus（含暗色变量集）到 vendor
├─ src/shared/constants.js          UMD：OM_CONST（渲染） / require（主进程）
├─ src/main/index.js                Electron 启动、窗口（状态记忆 / 关闭确认 / 安全加固）、IPC 注册（调用下面模块）
├─ src/main/ffmpeg.js               纯 Node：ffmpeg/ffprobe 路径、probeFile、参数构建（含合并数量上限）
├─ src/main/decrypt.js              纯 Node：加密音乐统一解密层（ncm/uc、kwm、qmc 全系、mgg/mflac、tm、xm/x2m/x3m、mg3d 等）
├─ src/main/kugou.js                纯 Node：酷狗加密音频解密（.kgm/.kgma/.vpr 内嵌密钥；.kgg 读本机 KGMusicV3.db）
├─ src/main/drm-tables.js           纯数据：解密常量表（QMC 静态盒、喜马拉雅扰序表）
├─ src/main/tasks.js                纯 Node：任务执行器（convert/video2audio/compress/split/merge）
├─ src/main/settings.js             纯 Node：JSON 设置存取
├─ src/main/lyric.js                纯 Node：krc/qrc/trc/lrc → lrc 转换
├─ src/main/id3.js                  纯 Node：ID3 读写（node-id3，保留未编辑的帧；其它格式 ffmpeg 重封装）
├─ src/preload/index.js             contextBridge 暴露 window.openmusic
├─ src/renderer/index.html          页面外壳（frameless 标题栏 + 侧边导航 + 内容区），含 CSP
├─ src/renderer/styles.css          样式（浅色默认 + html.dark 深色覆盖）
├─ src/renderer/theme.js            OM.theme：浅色 / 深色 / 跟随系统
├─ src/renderer/app.js              Vue 根应用：导航/路由、全局状态、快捷键、主题应用、IPC 封装
├─ src/renderer/pages/shared.js     页面共享层：useFileItems / useTaskRunner / 共享单元格组件
├─ src/renderer/pages/*.js          各功能页面组件（window.OM.pages.xxx）
├─ src/renderer/vendor/             npm postinstall 生成：vue / element-plus / element-plus-dark.css
├─ scripts/smoke.js                 功能冒烟测试（纯 Node 调用 main 模块，16 项）
├─ scripts/smoke-id3-lyric.js       ID3 封面保留 + 歌词 createFolder 冒烟（5 项）
├─ scripts/kugou-batch.js           命令行批量转换酷狗加密音频（可选 --dup-check 跳过曲库中已有的重复歌曲）
├─ scripts/gen-icon.js              由应用 Logo 生成 build/icon.ico（打包用的应用图标）
└─ dist/                            electron-builder 产物（npm run dist，已被 .gitignore 忽略）
```

## 环境约束

- Electron 31.7.7（主进程 Node 20+，CommonJS）。渲染进程：`contextIsolation: true`、`nodeIntegration: false`、`sandbox: false`（preload 需要 Node）。
- 安全加固：`index.html` 带 CSP（`default-src 'self'`；Vue 运行时模板编译需要 `script-src 'unsafe-eval'`；本地试听精细放开 `media-src 'self' file: blob:`）；`setWindowOpenHandler` 一律拒绝新窗口，`will-navigate` 拦截页面跳转（hash 路由不受影响）；`shell:openFolder` 只打开真实存在的目录。
- 主进程模块（除 index.js）必须**纯 Node、不 require('electron')**，路径基于 `path.resolve(__dirname, '../../bin/...')`，便于 `node scripts/smoke.js` 直接测试。
- 页面全部是本地文件，UI 中文，主要配色：主色 `#545FF2`，背景 `#F5F6FA`，侧栏白色，圆角 10px，字体 `"Microsoft YaHei", "PingFang SC", sans-serif`。
- 不使用任何在线资源（无 CDN/网络请求）。

## 窗口与 preload API（`window.openmusic`）

preload 通过 `contextBridge.exposeInMainWorld('openmusic', api)` 暴露（全部 `ipcRenderer.invoke`，事件用 `ipcRenderer.on`）：

| 方法 | 参数 | 返回 |
| --- | --- | --- |
| `selectFiles(opts)` | `{ mode: 'files'\|'folder', kind: 'audio'\|'video'\|'lyric'\|'media'\|'image' }` | `string[]` 选中的文件路径（folder 模式递归展开支持扩展名；取消返回 `[]`） |
| `selectDirectory()` | — | `string \| null` |
| `expandPaths(paths, kind)` | 绝对路径数组，`kind` 同 `selectFiles` | `Promise<string[]>`（拖拽用：文件夹递归展开，文件按扩展名过滤） |
| `getPathForFile(file)` | DOM `File`（拖拽） | `string`（`webUtils.getPathForFile(file)`） |
| `probe(path)` | 文件路径 | `ProbeResult`（见下） |
| `startTask(payload)` | `TaskPayload`（可带 `runId`） | `Promise<{ok:boolean, runId:string, error?:string}>`（全部文件处理完 resolve；过程通过 `onTaskProgress` 推送） |
| `cancelTask(id, runId?)` | `'*'` 或文件 `id`；`runId` 可选 | `{ok:true}`；传入 `runId` 时只作用于该次运行，各页面互不影响 |
| `onTaskProgress(cb)` | 回调 | 取消订阅函数；回调参数 `TaskProgress` |
| `getSettings()` / `setSettings(partial)` | — / 部分设置 | `Settings` |
| `selectOutputDir()` | — | 同 `selectDirectory`（别名即可） |
| `openFolder(path)` / `showInFolder(path)` | 路径 | `{ok:true}` 或 `{ok:false, error}`（打开目录 / 在资源管理器中定位文件） |
| `lyricConvert(items, options)` | `[{id,path}]`, `{codedFormat:1\|2, outputPath?:'', createFolder?:boolean, includeTranslation?:boolean}` | `Promise<Array<{id, ok, outputPath?, error?}>>` |
| `id3Read(path)` | 文件路径 | `Promise<{ok, tags?:{title,artist,album,year,genre,comment,track}, cover?:{mime,dataUrl,size}\|null, error?}>` |
| `id3Write(path, tags)` | `{title?,artist?,album?,year?,genre?,comment?,track?,coverPath?,removeCover?}`（空串或未传=清除该文本字段） | `Promise<{ok, error?}>`（仅 `ID3_WRITABLE_EXTS` 内的格式） |
| `toFileUrl(path)` | 本地文件路径 | `string`（同步 `pathToFileURL(path.resolve(p)).href`，正确编码 `#/?/%`/中文；异常或空串返回 `''`） |
| `resolvePlayable(path)` | 本地音频文件路径 | `Promise<{ok:boolean, url?:string, error?:string}>`（IPC `media:resolvePlayable`：常规文件直接返回 `file://` URL；加密文件先解密到最多保留 5 个的 `previewTempDirs`，退出时统一清理） |
| `windowControl(action)` | `'min'\|'max'\|'close'` | — |
| `getAppInfo()` | — | `{version, ffmpegReady:boolean}` |

### 数据结构

```ts
type Status = 0|1|2|3|4|5; // 0 Idle, 1 Pending, 2 Converting, 3 Done, 4 Failed, 5 Cancelling

interface ProbeResult {
  ok: boolean;
  path: string;
  name: string;        // 文件名（含扩展名）
  ext: string;         // 小写扩展名，不含点
  size: number;        // 字节
  duration: number;    // 秒（浮点）
  bitrate: number;     // bps
  sampleRate: number;  // Hz
  channels: number;
  codec: string;       // 音频编码名
  formatName: string;  // ffprobe format_name
  hasVideo: boolean;   // 是否含视频流
  hasCover: boolean;   // 是否内嵌封面图片流
  tags: { title?: string; artist?: string; album?: string; date?: string; genre?: string; comment?: string };
  error?: string;
}

// 平台加密格式（decrypt.js 的 DECRYPTABLE_EXTS：酷狗 kgm/kgma/kgg/vpr、网易云 ncm/uc、酷我 kwm、
// QQ 音乐 qmc*/mgg*/mflac*/tkm/bkc*/mmp4/tm*、虾米/喜马拉雅 xm/x2m/x3m、咪咕 mg3d）：
// - probeFile 内部先解密到系统临时目录再探测，探测完立即删除临时文件；结果中 ext 保持原扩展名，decrypted:true。
// - 任务执行（tasks.js）在探测阶段对每个加密文件解密一次，把临时文件路径放到 probe.decodedPath；
//   buildTaskArgs 用 decodedPath 作为 ffmpeg 输入，输出文件名 / 输出目录仍按原文件路径解析；每项处理完立即清理临时目录，任务结束（含失败/取消）兜底清理。
// - 酷狗 .kgm/.kgma/.vpr 密钥内嵌文件头，离线可解；.kgg（crypto_ver 5）按文件头 audio_hash 查本机酷狗数据库
//   %APPDATA%\KuGou8\KGMusicV3.db（AES-128-CBC 分页加密）的 ShareFileItems.EncryptionKey，找不到时报错并提示原因；
//   可用环境变量 OPENMUSIC_KUGOU_DB 指定数据库路径。
// - QQ 音乐 QMC 系按文件尾（QTag / 尾部密钥长度 / 静态）选择 Static / Map / RC4 流密码，密钥由内嵌文本经腾讯 TEA 派生。
// - 其它未支持加密/专有扩展名（kya、silk、qy2/qy3、xmflac 等）仍直接返回“不支持的加密或专有格式”。

interface TaskItem { id: string; path: string; }

// startTask payload：
interface TaskPayload {
  type: 'convert' | 'video2audio' | 'compress' | 'split' | 'merge';
  items: TaskItem[];          // merge 时按数组顺序合并；最多 MAX_MERGE_INPUTS（100）个
  runId?: string;             // 本次运行标识；缺省由主进程生成。渲染层每次运行生成一个，取消时只取消本次
  options: {
    // 通用
    outputPath?: string;      // '' = 与源文件同目录；merge 无源目录时用第一项目录
    createFolder?: boolean;   // 输出目录下建 OpenMusic 子目录
    deleteSourceFile?: boolean; // 成功后删除源文件（merge 不删）
    // 格式（convert/video2audio/compress；split 可选 '' = 保持原扩展名）
    format?: string;          // 'mp3' | 'mp2' | 'm4a' | 'm4r' | 'wav' | 'flac' | 'ogg' | 'amr' | 'wma' | 'ac3' | 'aac' | 'aiff' | ''(compress/split=原样)
    quality?: number;         // bps，如 320000；无损格式忽略
    sampleRate?: number;      // -1 原样
    channels?: number;        // -1 原样 | 1 | 2
    keepCover?: boolean;      // 转换保留封面（mp3/m4a/flac/ogg/wma）
    volumePercent?: number;   // 100 = 原音量；!=100 时加 volume 滤镜（0~200）
    // split 专用
    splitMode?: 'duration' | 'count' | 'range'; // duration: 按每段时长；count: 平均分 N 段；range: 自定义区间截取
    splitDuration?: number;   // 每段秒数（splitMode=duration）
    splitCount?: number;      // 段数（splitMode=count）
    splitStart?: number;      // 开始秒数（splitMode=range，默认 0）
    splitEnd?: number;        // 结束秒数（splitMode=range，0/未填表示至末尾）
    splitCopy?: boolean;      // 同格式且未改变采样率/声道/音量时启用 -c:a copy 无损快切，失败自动回退重编码
    // merge 专用
    mergeFormat?: string;     // 输出格式，默认 'mp3'
    mergeQuality?: number;
    mergeName?: string;       // 输出文件名（不含扩展名），默认 `合并音频_<时间戳>`
  };
}

// 每个文件完成/进度时主进程 webContents.send('task:progress', payload)
interface TaskProgress {
  taskType: string;
  id: string;
  runId?: string;       // 本次运行标识（由主进程 _emit 统一注入，渲染层据此隔离多任务事件）
  status: Status;       // 2 进行中（带 progress）；3 成功；4 失败（含取消）
  progress: number;     // 0~100
  indeterminate?: boolean; // 输入时长未知时为 true（仅在开始时发送一次，此后不再推送百分比）
  message?: string;
  result?: { outputPath?: string; error?: string; outputs?: string[]; size?: number }; // size = 输出文件字节数（split 不带）
}

// 设置（settings:get / settings:set），存于 userData/settings.json
interface Settings {
  outputPath: string;          // '' = 与源文件目录相同
  createFolder: boolean;      // 自动新建 OpenMusic 子目录
  deleteSourceFile: boolean; // 完成后删除源文件
  keepCover: boolean;         // 转换保留封面（默认 true）
  channels: number;           // -1 原样
  volumePercent: number;      // 默认音量 0~200
  theme: 'light' | 'dark' | 'system'; // 外观
}
```

### 行为约定

- **输出目录**：`outputPath` 为空 → 源文件所在目录；非空 → 用该目录；`createFolder=true` → 在目标目录下再建 `OpenMusic` 子目录（自动 mkdir）。歌词转换同样遵循 `createFolder`。
- **命名**：convert/compress/video2audio：`<源文件名去扩展>.<目标格式>`；若目标路径==源文件路径（如 mp3→mp3 同目录）或已存在 → 自动加 ` (1)`、` (2)`… 避免覆盖源文件。split：`duration`/`count` 模式为 `<base>_part1.<ext>`、`_part2`…；`range` 模式为 `<base>_clip.<ext>`；merge：`<mergeName>.<mergeFormat>`（冲突加序号）。
- **编码参数（ffmpeg）**：
  - 跨容器元数据保留：`buildEncodeArgs` 显式加入 `-map_metadata 0`；输入为 `ogg`/`opus` 且目标非 `ogg`/`opus` 时额外加 `-map_metadata:g 0:s:a:0`。
  - mp3：`-c:a libmp3lame -b:a <kbps>k`；m4a/m4r：`-c:a aac -b:a <kbps>k`（m4r 加 `-f ipod`）；aac：`-c:a aac -f adts`；wav：`-c:a pcm_s16le`；aiff：`-c:a pcm_s16be`；flac：`-c:a flac`；ogg：`-c:a libvorbis -b:a <kbps>k`（若 quality>=500 可 `-q:a 10`）；wma：`-c:a wmav2 -b:a <kbps>k`；ac3：`-c:a ac3 -b:a <kbps>k`；mp2：`-c:a mp2 -b:a <kbps>k`；amr：`-c:a libopencore_amrnb -ar 8000 -ac 1 -b:a <kbps>k`（该编码器可能不在本 ffmpeg 构建中——若失败回退 `amr_nb` 不可用时直接报清晰错误）。
  - `sampleRate>0` → `-ar <n>`；`channels>0` → `-ac <n>`；`volumePercent!=100` → `-af volume=<p/100>`（与其它 filter 合并）。
  - `keepCover`（仅 mp3/flac/m4a/ogg/wma 且输入有封面，默认 `true`）：`-map 0:a:0 -map 0:v? -c:v copy -disposition:v attached_pic`（mp3 加 `-id3v2_version 3`）；不保留封面时 `-map 0:a:0 -vn`。无封面时退化为 `-map 0:a:0`。
  - `-y` 覆盖、`-hide_banner -nostdin -progress pipe:1 -nostats` 输出进度，解析 `out_time_ms=` / `out_time_us=` 与已知总时长算百分比（0~99，完成置 100）。合并/cancel 时 `child.kill()`。
  - merge：所有输入先统一转码为 `mergeFormat` 再 concat（用 filter_complex concat 或 concat demuxer 重新编码），保证不同来源文件可合并；进度按总时长计算。单次最多合并 `MAX_MERGE_INPUTS`（100）个文件，超出直接返回错误「一次最多合并 100 个文件（当前 N 个），请分批处理」（命令行长度与内存限制）。
  - split：`-ss/-t` 或 `-f segment -segment_time`；`count` 模式先 probe 总时长 → 每段 = 总时长/N；`range` 模式裁剪 `[splitStart, splitEnd]` 并输出 `<stem>_clip.<fmt>`；`splitCopy: true` 且同格式（未改采样率/声道/音量）时优先 `-c:a copy` 无损快切，并附带 `fallbackArgs` 供失败自动回退重编码。
- **并发池与临时目录引用计数**：`tasks.js` 内部以 `ctx.activeProcs`（`Set`）管理活跃子进程；非 `merge` 任务按并发度 `clamp(floor(cpus/2), 1, 4)` 并发调度；解密临时目录按 `inputPath` 引用计数，归零时才清理，`finally` 中兜底全量清理。`_emit` 统一注入 `runId: ctx.runId`，终结状态由 `finalized` 保证幂等。
- **取消**：`cancelTask(id, runId)` 杀掉 `ctx.activeProcs` 中命中的 ffmpeg 子进程，发送 `status:4`（或 5→4）带 `error:'已取消'`；对尚未运行且未 `finalized` 的排队项（非 merge 或 `isAll`）即时推送 `status:4`（已取消）结算；`'*'` 取消该次运行内的全部。渲染层每次运行都带自己的 `runId`，所以一个页面点「取消全部」不会影响其它页面（keep-alive）正在排队或运行的任务。被取消的任务会删除未完成的输出文件。
- **退出时收尾**：`tasks.destroy()` 结束所有活跃 run 的 `ctx.activeProcs` 子进程、清空任务，返回的 Promise 在全部子进程退出且未完成输出被清理后 resolve；之后 `startTask` 直接返回失败。窗口关闭时若有任务在进行，先弹原生确认框（「继续等待」/「退出并中止」）；选择退出或应用其它路径退出时，最多等待 2 秒收尾后再真正退出，并在 `before-quit` / `will-quit` 统一清理试听预览解密临时目录 `previewTempDirs`。窗口位置/大小/最大化状态保存在 `userData/window-state.json`。
- **删除源文件**：仅 `deleteSourceFile=true` 且成功且输出路径≠源路径时删除。
- **歌词转换**：`lrc` 原样转码（UTF-8/GBK）；`krc`：优先检测前 4 字节魔数 `"krc1"`，取 `subarray(4)` 按标准 16 字节异或密钥 `[0x40,0x47,0x61,0x77,0x5E,0x32,0x74,0x47,0x51,0x36,0x31,0x2D,0xCE,0xD2,0x6E,0x69]` 解压；无魔数或失败时回退原有 4 字节 `[0x40,0x47,0x49,0x46]` 异或分支以兼容旧样本。自动过滤 `[id:]`/`[hash:]`/`[total:]`/`[language:]`/`[manualoffset:]` 扩展头；当 `includeTranslation: true` 且含 `[language:<base64>]` 时提取 `content` 中 `type === 1` 的中文翻译数组，按原始行序在正文行后紧随输出同时间戳翻译行。`qrc`：`node crypto` DES-ECB（key `!@#)(*$%123ZXC!@!@#)(*$%`，padding 自动）解密 → zlib inflate → 文本 `[起始毫秒,持续毫秒]歌词` → LRC（解密失败尝试备用 key `d4fc1d1a...` 或报错）；`trc`：`[mm:ss.xx]` 行正则提取转 LRC。输出同名 `.lrc`，`codedFormat: 1` = UTF-8（无 BOM 或带 BOM 均可），`2` = GBK（`iconv-lite`）。输出到源目录（`outputPath` 非空则用之），冲突加序号。
- **ID3**：可写格式以 `ID3_WRITABLE_EXTS`（mp3 / flac / m4a / ogg / wma / opus / mka）为准，页面据此提前禁用保存，不在列表内的格式 `id3Write` 返回错误。`id3Read`：ffprobe JSON 读 `format.tags`（大小写不敏感映射 title/artist/album/date/genre/comment/track，保持 `tags` 7 键结构不变），同时在返回对象顶层返回 `cover: { mime, dataUrl, size } | null`（mp3 用 node-id3；非 mp3 检测到 `attached_pic` 或 ASF 图片流时用 ffmpeg `image2pipe` 提取）。`id3Write`：支持可选 `coverPath`（写入/替换封面）与 `removeCover: true`（移除封面）；未传时 100% 保留原有封面。mp3 用 node-id3 —— 写入前先读取原有标签，**保留未编辑的帧（作曲、歌词等）**，再用传入值覆盖 title/artist/album/year/genre/comment/trackNumber，空串/未传的编辑字段会被删除；其它格式用 ffmpeg 重封装写 metadata（`-c copy -metadata title=...`，写封面用 `-map 0:a -map 1:v:0 -c copy -disposition:v:0 attached_pic`，移除封面用 `-map 0:a -vn -c:a copy`，先写临时文件再替换）。ffmpeg/ffprobe 路径取自 `ffmpeg.js`（尊重 `OPENMUSIC_FFMPEG` 环境变量）。返回 `{ok:true}` 或 `{ok:false,error}`。

## 渲染层结构

- `index.html`：加载 `vendor/element-plus.css`、`vendor/element-plus-dark.css`（`html.dark` 下的 `--el-*` 变量）、`vendor/vue.global.prod.js`、`vendor/element-plus.full.min.js`、`../shared/constants.js`、`pages/*.js`、`theme.js`、`app.js`；`<div id="app">`。
- 布局：
  - 顶部自定义标题栏（40px，`-webkit-app-region: drag`，含应用名「OpenMusic」/当前页标题 + 右侧最小化/最大化/关闭按钮，按钮 `no-drag` 调 `openmusic.windowControl`）。
  - 左侧侧边栏（约 168px，白色）：应用 Logo/名称 + 导航项（图标用内联 SVG 或简洁字符）：
    1. 格式转换 `/audioConvert`（主色高亮）
    2. 视频转音频 `/videoToAudio`
    3. 音频合并 `/audioMerge`
    4. 音频压缩 `/audioCompress`
    5. 音频分割 `/audioSplit`
    6. ID3信息编辑 `/id3Edit`
    7. 歌词转换 `/lyricConvert`
    底部「设置」入口。
  - 右侧内容区背景 `#F5F6FA`（深色主题由 `styles.css` 末尾的 `html.dark { … }` 覆盖 `--om-*` / `--el-*` 变量实现；窗口底色在创建时按已保存的主题选择，避免启动闪烁）。
- 页面组件规范：`window.OM.pages['audioConvert'] = { template: '...', setup() {...} }`，在 `app.js` 中注册为全局组件并由当前 `page` 状态切换渲染（不需要 vue-router）。
- 每个转换类页面（audioConvert / videoToAudio / audioMerge / audioCompress / audioSplit）共同点：
  - 中间文件表格（el-table）：文件名、大小、时长、状态、**输出文件**、进度、操作（删除/取消/打开所在目录/重试）；空状态展示「添加文件 / 添加文件夹」拖拽区。`row-key="id"`，行有入场动画；`highlight-current-row` 选中一行后可按 Delete 移除。
  - 上方/右侧「设置」面板（按页面不同选项，见下），底部「开始转换/开始合并/开始压缩/开始分割」主按钮（禁用条件：无文件或进行中）、「取消全部」、「清空列表」；有已完成的文件时显示「打开输出目录」。列表全部处理完成后主按钮变为「重新转换 / 重新合并…」，点击先弹确认框再整表重跑（`itemsApi.collectRunnableOrRedo(verb)`），避免误触重复转码。
  - 添加文件：`openmusic.selectFiles({mode:'files',kind})`；添加文件夹：`mode:'folder'`；支持拖拽：`e.dataTransfer.files` → `openmusic.getPathForFile(f)` → `openmusic.expandPaths(paths, kind)`（拖入文件夹会递归展开其中的音视频文件）；重复路径去重；每个新文件调用 `probe` 填充大小/时长等（失败文件标红提示）。
  - 监听 `openmusic.onTaskProgress(ev => ...)` 按 `ev.id` 更新对应项 `status/progress/indeterminate/errorMsg/outputPath/outputSize`；完成后可点「打开所在文件夹」→ `showInFolder`。任务完成时若窗口处于后台（`document.hidden`），发系统通知。
  - 页面在 `onMounted` 里调用 `OM.registerPageApi(key, { pickFiles, startAll, cancelAll, isRunning, removeSelected })`，供全局快捷键调用。
- 页面差异：
  - **格式转换 audioConvert**：kind='media'（音视频都可）；选项：输出格式（`OUTPUT_FORMATS`）、质量（`BITRATES[format]` kbps，无损隐藏）、采样率、声道、输出目录（与源文件相同 / 自定义目录，含选择按钮）、保留封面开关、音量百分比滑块（0~200 默认100）、完成后删除源文件开关；表格列：文件名/大小/时长/状态/进度/操作。
  - **视频转音频 videoToAudio**：kind='video'；与格式转换选项相同（无保留封面或保留但忽略）。
  - **音频合并 audioMerge**：kind='audio'；列表支持上下移动按钮，也支持按住行首手柄（`.om-grip`）HTML5 拖拽排序（事件委托在表格容器上，`row-class-name` 标记拖拽行与悬停位置）；选项：合并格式（默认 mp3）、质量、输出文件名、输出目录；「开始合并」→ startTask({type:'merge', items, options})。
  - **音频压缩 audioCompress**：kind='audio'；选项：压缩格式（'' 与原音频一致 + OUTPUT_FORMATS）、目标码率、采样率、声道、输出目录、删除源文件；统计栏在完成后显示「节省 X（Y%）」（源体积 − 输出体积，仅统计有输出的已完成项）。
  - **音频分割 audioSplit**：kind='audio'；选项：分割方式（按每段时长 / 平均段数 / 自定义区间截取 `range`，支持秒数、`mm:ss`、`hh:mm:ss`）、同格式「无损快速切分（不重编码）」开关 `splitCopy`（默认 `true`）、输出格式（'' 与原音频一致 + OUTPUT_FORMATS）、目标码率（有损或关闭无损快切时显示）、输出目录；开始分割 → type:'split'。
  - **ID3信息编辑 id3Edit**：kind='audio'；中间列表支持单曲选择与多选勾选（「全选可写 / 取消全选」，仅可写格式且探测正常项可勾选）；右侧单曲表单含 64×64 封面缩略图预览、「更换封面 / 清除封面 / 试听」按钮及 7 个标签字段，读取 `id3Read(path)` 回填并展示 `cover`、保存 `id3Write(path, tags)`；勾选 ≥2 首可切换「批量修改」视图，仅覆写勾选「应用」的公共字段（artist/album/year/genre/comment）与封面操作，严格保留每首原有的 `title` 与 `track`；扩展名不在 `ID3_WRITABLE_EXTS` 内的文件提示不支持并禁用保存。
  - **歌词转换 lyricConvert**：kind='lyric'；kind 过滤 `LYRIC_EXTS`；选项：输出编码（UTF-8 / ANSI-仅支持中英文）、「附带 KRC 翻译歌词」开关 `includeTranslation`（默认 `false`）、输出目录；点击开始 → 对所有项调用 `openmusic.lyricConvert(items, {codedFormat: 1|2, createFolder, includeTranslation})`，列表显示成功/失败 + 输出路径。
  - **全局音频试听栏 OmPlayerBar & 列表快捷清理**：底部挂载 `OM.components.OmPlayerBar`（由单例 `OM.player` 驱动，优先调 `resolvePlayable` 获取可播放 URL，支持「原文件 / 输出文件」一键对比切换、进度拖动、音量调节与关闭）；各转换/分割/压缩/合并/歌词页顶栏支持「清理完成/异常」按钮（`cleanableCount` / `clearFinished`）。
  - **设置弹窗**（全局）：输出目录（默认空=源目录）、完成后新建 OpenMusic 文件夹开关、完成后删除源文件开关、保留封面开关（默认开启）、默认声道、默认音量、外观（浅色 / 深色 / 跟随系统），保存到 `setSettings`。
- 交互反馈统一用 `ElementPlus.ElMessage`（`ElMessage.success/error/warning`）。

## 全局交互（app.js / theme.js）

- **快捷键**（作用于当前页面，有弹窗/确认框打开时忽略）：`Ctrl+O` 添加文件、`Ctrl+Enter` 开始、`Esc` 取消全部（仅在任务进行中）、`Delete` 移除当前选中行。入口来自各页面注册的 `OM.pageApi[page]`。
- **主题**：`OM.theme.apply(theme)` 切换 `<html class="dark">`；`app.js` 在设置加载后及 `settings.theme` 变化时调用。`system` 模式监听系统 `prefers-color-scheme` 变化。
- **安全**：`app.js` 监听 `securitypolicyviolation` 并记入冒烟状态，CSP 配置一旦阻断正常资源可立即发现。

## 验证

- `node scripts/smoke.js`（16 项）：在 `tmp-smoke/` 下用 ffmpeg lavfi 生成测试音频（sine 等），依次测试 probe / convert(多格式、防覆盖、保留封面、采样率声道、音量、createFolder、删源) / compress / split(duration+count) / merge / video2audio / cancel / lyric(LRC/KRC/TRC/QRC × UTF-8/GBK) / id3 / settings / cancel-runid（按 runId 取消互不影响） / merge-cap（合并数量上限） / result-size（完成事件带输出大小） / kugou（现场合成 crypto_ver 3 的 .kgma：解密结果一致、probeFile 可用、经任务转 mp3、Map 掩码表自检） / decrypt（现场合成 ncm/uc/kwm/xm/x2m/x3m/mg3d/qmc0/tm0：解密还原、probeFile、任务转码） / destroy（退出时等待 ffmpeg 收尾并清理未完成输出；必须最后执行）。全部模块必须能被纯 Node require。
- `node scripts/smoke-id3-lyric.js`（5 项）：mp3 保存后封面与作曲等帧保留、清空字段、flac 写入、不支持的格式、歌词 `createFolder`。
- Electron 启动渲染测试（均为可选环境变量，设置 `OPENMUSIC_SMOKE_CAPTURE` 后自动截图并退出）：
  - `OPENMUSIC_SMOKE_CAPTURE=<png路径>`：启动后截图并打印 `window.__OM_SMOKE_STATE__`（页面注册、设置、`errors` 含 CSP 违规）。
  - `OPENMUSIC_SMOKE_PAGE=<pageKey>`、`OPENMUSIC_SMOKE_OPEN_SETTINGS=1`、`OPENMUSIC_SMOKE_DELAY=<ms>`：切换页面 / 打开设置弹窗 / 调整初始等待。
  - `OPENMUSIC_SMOKE_FILES=<a;b>` + `OPENMUSIC_SMOKE_FLOW=1`：用固定文件替换「选择文件」对话框，自动点击「添加文件 → 开始」并等待完成。
  - `OPENMUSIC_SMOKE_JS=<渲染进程 JS>`（+ `OPENMUSIC_SMOKE_JS_WAIT=<ms>`）：截图前执行任意渲染层脚本并打印结果。
  - `OPENMUSIC_SMOKE_CLOSE_CHOICE=0|1`：「任务进行中」关闭确认框改由桩函数应答（0 继续等待 / 1 退出并中止），用于自动化验证关闭流程；未设置时冒烟截图模式直接放行关闭。
  - 注意：宿主环境若设置了 `ELECTRON_RUN_AS_NODE=1`，需先去掉该变量再启动，否则 Electron 会以 Node 模式运行。
