/* 页面：格式转换 audioConvert（音频 / 视频 → 常用音频格式） */
(function () {
  'use strict';
  const OM = window.OM;
  OM.pages['audioConvert'] = OM.createMediaConvertPage({
    name: 'audioConvert',
    kind: 'media',
    taskType: 'convert',
    title: '格式转换',
    desc: '音频、视频文件均可导入，一键转换为 MP3、WAV、FLAC、M4A 等 12 种格式',
    startLabel: '开始转换',
    verb: '转换中',
    emptyTitle: '点击「添加文件」或「添加文件夹」，或将文件拖拽到此处',
    emptySub: '支持 MP3 / WAV / FLAC / M4A / OGG 等常见音频，以及 MP4 / MKV / MOV / AVI 等视频文件',
  });
})();
