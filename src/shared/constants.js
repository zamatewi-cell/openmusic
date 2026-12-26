/* OpenMusic 共享常量：主进程 (require) 与渲染进程 (<script>) 共用 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.OM_CONST = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  // 任务状态（0 待处理 / 1 排队 / 2 处理中 / 3 完成 / 4 失败 / 5 取消中）
  const STATUS = {
    Idle: 0,
    Pending: 1,
    Converting: 2,
    Done: 3,
    Failed: 4,
    Cancelling: 5,
  };

  // 输出格式（下拉列表的展示顺序）
  const OUTPUT_FORMATS = [
    { label: 'mp3', value: 'mp3' },
    { label: 'mp2', value: 'mp2' },
    { label: 'm4a', value: 'm4a' },
    { label: 'm4r', value: 'm4r' },
    { label: 'wav', value: 'wav' },
    { label: 'flac', value: 'flac' },
    { label: 'ogg', value: 'ogg' },
    { label: 'amr', value: 'amr' },
    { label: 'wma', value: 'wma' },
    { label: 'ac3', value: 'ac3' },
    { label: 'aac', value: 'aac' },
    { label: 'aiff', value: 'aiff' },
  ];

  // 支持保留封面的格式
  const COVER_FORMATS = ['mp3', 'm4a', 'flac', 'ogg', 'wma'];
  // 不支持修改 ID3 的格式（仅用于提示文案）
  const NO_ID3_FORMATS = ['ac3', 'amr', 'm4r', 'wav'];
  // 可写入 ID3/元数据的格式（mp3 用 node-id3，其余用 ffmpeg 重封装）；不在此列表的格式页面直接禁用保存
  const ID3_WRITABLE_EXTS = ['mp3', 'flac', 'm4a', 'ogg', 'wma', 'opus', 'mka'];
  // 单次合并的最多输入文件数（受 Windows 命令行长度与内存限制）
  const MAX_MERGE_INPUTS = 100;

  // 码率表（kbps）
  const BITRATES = {
    mp3: [64, 96, 128, 160, 192, 224, 256, 320],
    mp2: [64, 96, 128, 160, 192, 224, 256, 320, 384],
    m4a: [64, 96, 128, 160, 192, 224, 256, 320],
    m4r: [64, 96, 128, 160, 192, 224, 256, 320],
    ogg: [64, 96, 128, 160, 192, 224, 256, 320, 500],
    wma: [64, 96, 128, 160, 192, 256, 320],
    ac3: [96, 128, 160, 192, 224, 256, 320, 384, 448, 512, 640],
    amr: [4.75, 5.15, 5.9, 6.7, 7.4, 7.95, 10.2, 12.2],
    aac: [64, 96, 128, 160, 192, 224, 256, 320],
    wav: [], // 无损
    flac: [], // 无损
    aiff: [],
  };

  // 采样率
  const SAMPLE_RATES = [
    { label: '与原音频一致', value: -1 },
    { label: '8000 Hz', value: 8000 },
    { label: '11025 Hz', value: 11025 },
    { label: '16000 Hz', value: 16000 },
    { label: '22050 Hz', value: 22050 },
    { label: '24000 Hz', value: 24000 },
    { label: '32000 Hz', value: 32000 },
    { label: '44100 Hz', value: 44100 },
    { label: '48000 Hz', value: 48000 },
    { label: '96000 Hz', value: 96000 },
  ];

  // 声道
  const CHANNELS = [
    { label: '单声道', value: 1 },
    { label: '双声道', value: 2 },
    { label: '与原音频一致', value: -1 },
  ];

  // 可导入音频（常规格式 + 已支持解密的平台加密格式）
  const AUDIO_EXTS = [
    // 常规音频
    'mp3', 'wav', 'ogg', 'flac', 'mp2', 'm4a', 'm4r', 'ac3', 'amr', 'wma', 'aiff', 'aifc',
    'caf', 'aac', 'ape', 'mmf', 'wv', 'au', 'voc', '3gpp', '3ga', 'mka', 'awb', 'm4b',
    'dff', 'dsf', 'dst', 'dts', 'oga', 'opus', 'mpga', 'aif', 'weba',
    // 酷狗（kgm/kgma 内嵌密钥；kgg 读本机酷狗数据库；vpr 旧版）
    'kgm', 'kgma', 'kgg', 'vpr',
    // 网易云（ncm；uc 为缓存文件）
    'ncm', 'uc',
    // 酷我
    'kwm',
    // 虾米 / 喜马拉雅（.xm 按文件头自动区分）
    'xm', 'x2m', 'x3m',
    // 咪咕
    'mg3d',
    // QQ 音乐（qmc 系列 / mflac / mgg / tkm / bkc / mmp4 / tm 系列）
    'qmc0', 'qmc2', 'qmc3', 'qmc4', 'qmc6', 'qmc8', 'qmcflac', 'qmcogg',
    'mgg', 'mgg0', 'mgg1', 'mggl', 'mflac', 'mflac0', 'mmp4',
    'tkm', 'bkcmp3', 'bkcm4a', 'bkcflac', 'bkcwav', 'bkcape', 'bkcogg', 'bkcwma',
    'tm0', 'tm2', 'tm3', 'tm6',
  ];

  // 可导入视频（常规封装格式）
  const VIDEO_EXTS = [
    'mtv', 'webm', 'f4v', 'ogv', 'avi', 'flv', 'mkv', 'mov',
    'mp4', 'mpg', 'mpeg', 'ps', 'rmvb', 'vob', 'wmv', 'wtv', 'rm', 'asf', 'm4v', 'm2v',
    'm2ts', 'mts', 'm2t', 'ts', 'dv', 'mxf', 'm4s', '3gp', '3gpp', 'dat', 'dav', 'mod',
    'lrv', 'trp', 'swf',
  ];

  // 歌词
  const LYRIC_EXTS = ['lrc', 'krc', 'qrc', 'trc'];

  const DEFAULT_SETTINGS = {
    outputPath: '',
    createFolder: false,
    deleteSourceFile: false,
    keepCover: true,
    channels: -1,
    volumePercent: 100,
    theme: 'light', // 'light' | 'dark' | 'system'
  };

  return {
    STATUS,
    OUTPUT_FORMATS,
    COVER_FORMATS,
    NO_ID3_FORMATS,
    ID3_WRITABLE_EXTS,
    MAX_MERGE_INPUTS,
    BITRATES,
    SAMPLE_RATES,
    CHANNELS,
    AUDIO_EXTS,
    VIDEO_EXTS,
    LYRIC_EXTS,
    DEFAULT_SETTINGS,
  };
});
