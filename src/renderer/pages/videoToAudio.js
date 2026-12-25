/* 页面：视频转音频 videoToAudio（从视频中提取音频并转换为音频格式） */
(function () {
  'use strict';
  const OM = window.OM;
  OM.pages['videoToAudio'] = OM.createMediaConvertPage({
    name: 'videoToAudio',
    kind: 'video',
    taskType: 'video2audio',
    title: '视频转音频',
    desc: '提取 MP4、MKV、MOV、AVI、FLV 等视频中的声音，转换为常用音频格式',
    startLabel: '开始转换',
    verb: '转换中',
    emptyTitle: '点击「添加文件」或「添加文件夹」，或将视频文件拖拽到此处',
    emptySub: '支持 MP4 / MKV / MOV / AVI / FLV / WMV / TS 等常见视频格式，仅保留音频输出',
  });
})();
