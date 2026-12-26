/* 页面：音频压缩 audioCompress（降低码率 / 调整采样率与声道以减小体积） */
(function () {
  'use strict';
  const OM = window.OM;
  const Vue = window.Vue;
  const C = window.OM_CONST;
  const S = C.STATUS;
  const { ref, reactive, computed, watch, onMounted } = Vue;

  const COMMON_BITRATES = [64, 96, 128, 160, 192, 224, 256, 320];

  OM.pages['audioCompress'] = {
    name: 'audioCompress',
    template: `
      <div class="om-page" :class="{ 'om-dragging': dragOver }" @dragenter="onDragEnter" @dragover="onDragOver" @dragleave="onDragLeave" @drop="onDrop">
        <div class="om-page-head">
          <div class="om-page-heading">
            <h2 class="om-page-title">音频压缩</h2>
            <p class="om-page-desc">降低音频码率或调整采样率、声道，在保证听感的同时有效减小文件体积</p>
          </div>
          <div class="om-page-tools">
            <el-button type="primary" @click="pickFiles"><om-icon name="plus" :size="14"></om-icon><span>添加文件</span></el-button>
            <el-button @click="pickFolder"><om-icon name="folderPlus" :size="14"></om-icon><span>添加文件夹</span></el-button>
            <el-button v-if="cleanableCount" :disabled="running" @click="clearFinished">清理完成/异常</el-button>
            <el-button :disabled="!items.length || running" @click="clearAll"><om-icon name="trash" :size="14"></om-icon><span>清空列表</span></el-button>
          </div>
        </div>

        <div class="om-page-body">
          <div class="om-card om-files-card">
            <div class="om-files-head">
              <span class="om-files-title">文件列表</span>
              <span v-if="items.length" class="om-files-count">共 {{ items.length }} 个文件<span v-if="validCount">，可处理 {{ validCount }} 个</span></span>
            </div>

            <div v-if="!items.length" class="om-empty">
              <div class="om-empty-icon"><om-icon name="compress" :size="40"></om-icon></div>
              <div class="om-empty-title">点击「添加文件」或「添加文件夹」，或将音频文件拖拽到此处</div>
              <div class="om-empty-sub">支持 MP3 / WAV / FLAC / M4A / OGG 等常见音频格式</div>
              <div class="om-empty-actions">
                <el-button type="primary" @click="pickFiles"><om-icon name="plus" :size="14"></om-icon><span>添加文件</span></el-button>
                <el-button @click="pickFolder"><om-icon name="folderPlus" :size="14"></om-icon><span>添加文件夹</span></el-button>
              </div>
            </div>

            <div v-else class="om-table-wrap" ref="wrapEl">
              <el-table :data="items" :height="tableH" size="small" row-key="id" highlight-current-row :row-class-name="rowClass" empty-text="暂无文件" @current-change="onRowSelect">
                <el-table-column label="文件名" min-width="150" show-overflow-tooltip>
                  <template #default="scope">
                    <div class="om-file-cell">
                      <span class="om-file-ext">{{ (scope.row.ext || '?').toUpperCase() }}</span>
                      <span class="om-file-name">{{ scope.row.name }}</span>
                    </div>
                  </template>
                </el-table-column>
                <el-table-column label="大小" width="76" align="right">
                  <template #default="scope"><span class="om-muted">{{ util.formatSize(scope.row.size) }}</span></template>
                </el-table-column>
                <el-table-column label="时长" width="72" align="right">
                  <template #default="scope"><span class="om-muted">{{ util.formatDuration(scope.row.duration) }}</span></template>
                </el-table-column>
                <el-table-column label="状态" width="88">
                  <template #default="scope"><om-status-cell :item="scope.row" verb="压缩中"></om-status-cell></template>
                </el-table-column>
                <el-table-column label="输出文件" min-width="140" show-overflow-tooltip>
                  <template #default="scope"><om-output-cell :item="scope.row"></om-output-cell></template>
                </el-table-column>
                <el-table-column label="进度" width="102">
                  <template #default="scope"><om-progress-cell :item="scope.row"></om-progress-cell></template>
                </el-table-column>
                <el-table-column label="操作" width="92">
                  <template #default="scope">
                    <om-row-actions :item="scope.row" :running="running" @remove="removeItem(scope.row)" @cancel="cancelItem(scope.row)" @retry="retryItem(scope.row)" @open="openItem(scope.row)"></om-row-actions>
                  </template>
                </el-table-column>
              </el-table>
            </div>

            <div v-if="dragOver && items.length" class="om-drop-overlay">松开鼠标即可添加文件</div>
          </div>

          <div class="om-card om-options-card">
            <div class="om-options-title">压缩设置</div>
            <div class="om-options-scroll">
              <div class="om-opt-row">
                <span class="om-opt-label">压缩格式</span>
                <div class="om-opt-ctrl">
                  <el-select v-model="opts.format" placeholder="请选择格式">
                    <el-option label="与原音频一致" :value="sameFormat"></el-option>
                    <el-option v-for="f in formats" :key="f.value" :label="f.label" :value="f.value"></el-option>
                  </el-select>
                </div>
              </div>
              <div class="om-opt-row" v-if="showQuality">
                <span class="om-opt-label">目标码率</span>
                <div class="om-opt-ctrl">
                  <el-select v-model="opts.quality" placeholder="请选择码率">
                    <el-option v-for="q in qualityOptions" :key="q.value" :label="q.label" :value="q.value"></el-option>
                  </el-select>
                </div>
              </div>
              <div class="om-opt-row">
                <span class="om-opt-label">采样率</span>
                <div class="om-opt-ctrl">
                  <el-select v-model="opts.sampleRate" placeholder="请选择采样率">
                    <el-option v-for="r in sampleRates" :key="r.value" :label="r.label" :value="r.value"></el-option>
                  </el-select>
                </div>
              </div>
              <div class="om-opt-row">
                <span class="om-opt-label">声道</span>
                <div class="om-opt-ctrl">
                  <el-select v-model="opts.channels" placeholder="请选择声道">
                    <el-option v-for="c in channelsList" :key="c.value" :label="c.label" :value="c.value"></el-option>
                  </el-select>
                </div>
              </div>

              <om-output-dir v-model="opts.outputPath" label="输出目录"></om-output-dir>

              <div class="om-switch-row">
                <span class="om-switch-label">完成后删除源文件</span>
                <el-switch v-model="opts.deleteSourceFile"></el-switch>
              </div>

              <div class="om-tip-line">
                <om-icon name="info" :size="13"></om-icon>
                <span>压缩格式选择「与原音频一致」时，将保持原扩展名并按目标码率重新编码；WAV / FLAC / AIFF 为无损格式，无需设置码率。</span>
              </div>
            </div>
          </div>
        </div>

        <div class="om-card om-action-bar">
          <div class="om-action-info">
            <template v-if="items.length">
              <div class="om-stats">
                <span class="om-stat">共 <b>{{ items.length }}</b> 个文件</span>
                <span class="om-stat done">已完成 <b>{{ doneCount }}</b></span>
                <span v-if="savedInfo.saved > 0" class="om-stat saved">节省 <b>{{ util.formatSize(savedInfo.saved) }}</b>（{{ savedInfo.percent }}%）</span>
                <span class="om-stat failed" v-if="failedCount">失败 <b>{{ failedCount }}</b></span>
                <span class="om-stat active" v-if="activeCount">处理中 <b>{{ activeCount }}</b></span>
              </div>
              <div class="om-overall">
                <el-progress :percentage="overall" :status="overallStatus || undefined" :stroke-width="6" :show-text="false"></el-progress>
              </div>
            </template>
            <span v-else class="om-action-tip">添加文件后点击右侧按钮即可开始压缩</span>
          </div>
          <div class="om-action-btns">
            <el-button v-if="doneCount" @click="openOutputDir">打开输出目录</el-button>
            <el-button :disabled="!running" @click="cancelAll">取消全部</el-button>
            <el-button type="primary" class="om-btn-main" :loading="running" :disabled="!canStart" @click="startAll">{{ running ? '压缩中…' : (allDone ? '重新压缩' : '开始压缩') }}</el-button>
          </div>
        </div>
      </div>
    `,
    setup: function () {
      const util = OM.util;
      const itemsApi = OM.useFileItems({ kind: 'audio', probe: true });
      const runner = OM.useTaskRunner(itemsApi.items);
      const wrapEl = ref(null);
      const tableH = OM.useAutoHeight(wrapEl, 300);

      const SAME = '__same__';
      const opts = reactive({
        format: SAME,
        quality: 128,
        sampleRate: -1,
        channels: -1,
        outputPath: '',
        deleteSourceFile: false,
      });

      OM.syncOptionWithSettings(opts, { outputPath: true, deleteSourceFile: true, channels: true });

      function realFormat(fmt) {
        return (!fmt || fmt === SAME) ? '' : fmt;
      }
      function bitrateList(fmt) {
        if (fmt === SAME || !fmt) return COMMON_BITRATES.slice();
        return util.bitratesFor(fmt);
      }
      const qualityOptions = computed(function () {
        return bitrateList(opts.format).map(function (k) { return { label: k + ' kbps', value: k }; });
      });
      const showQuality = computed(function () { return qualityOptions.value.length > 0; });

      // 已完成项的体积变化统计（源体积 - 输出体积）
      const savedInfo = computed(function () {
        let sumSize = 0;
        let sumOut = 0;
        itemsApi.items.value.forEach(function (it) {
          if (Number(it.status) !== S.Done) return;
          if (!(Number(it.size) > 0) || !(Number(it.outputSize) > 0)) return;
          sumSize += Number(it.size);
          sumOut += Number(it.outputSize);
        });
        const saved = sumSize - sumOut;
        return {
          saved: saved,
          percent: sumSize > 0 ? Math.round(saved / sumSize * 100) : 0,
        };
      });

      watch(function () { return opts.format; }, function (fmt) {
        const list = bitrateList(fmt);
        if (!list.length) return;
        if (list.indexOf(opts.quality) < 0) {
          opts.quality = (fmt === SAME || !fmt) ? 128 : util.defaultBitrate(fmt);
        }
      });

      function prepare(list) {
        const fmt = realFormat(opts.format);
        const listB = bitrateList(fmt);
        const needQ = listB.length > 0;
        if (needQ && listB.indexOf(opts.quality) < 0) return { error: '请选择有效的目标码率' };
        const options = {
          format: fmt,
          sampleRate: Number(opts.sampleRate),
          channels: Number(opts.channels),
          outputPath: opts.outputPath || '',
          createFolder: !!(OM.state.settings && OM.state.settings.createFolder),
          deleteSourceFile: !!opts.deleteSourceFile,
        };
        if (needQ) options.quality = util.toBps(opts.quality);
        return {
          payload: {
            type: 'compress',
            items: list.map(function (it) { return { id: it.id, path: it.path }; }),
            options: options,
          },
        };
      }

      async function startAll() {
        if (runner.running.value) return;
        const r = await itemsApi.collectRunnableOrRedo('压缩');
        if (!r.list.length) return;
        if (runner.running.value) return;
        await runner.run(r.list, prepare);
      }
      async function retryItem(it) {
        if (!it || runner.running.value) return;
        if (it.probeError) { itemsApi.reprobeItem(it); return; }
        await runner.run([it], prepare);
      }
      function cancelItem(it) { runner.cancelItem(it); }
      function cancelAll() { runner.cancelAll(); }
      function openItem(it) { util.openOutput(it); }
      function rowClass(p) {
        const row = p && p.row;
        return row && row.probeError ? 'om-row-error' : '';
      }

      const canStart = computed(function () { return !runner.running.value && itemsApi.validCount.value > 0; });

      onMounted(function () {
        if (typeof OM.registerPageApi !== 'function') return;
        OM.registerPageApi('audioCompress', {
          pickFiles: itemsApi.pickFiles,
          startAll: startAll,
          cancelAll: cancelAll,
          isRunning: function () { return runner.running.value; },
          removeSelected: itemsApi.removeSelected,
        });
      });

      return {
        util: util,
        formats: C.OUTPUT_FORMATS,
        sampleRates: C.SAMPLE_RATES,
        channelsList: C.CHANNELS,
        sameFormat: SAME,
        opts: opts,
        qualityOptions: qualityOptions,
        showQuality: showQuality,
        savedInfo: savedInfo,
        items: itemsApi.items,
        dragOver: itemsApi.dragOver,
        validCount: itemsApi.validCount,
        doneCount: itemsApi.doneCount,
        allDone: itemsApi.allDone,
        failedCount: itemsApi.failedCount,
        activeCount: itemsApi.activeCount,
        cleanableCount: itemsApi.cleanableCount,
        overall: itemsApi.overall,
        overallStatus: itemsApi.overallStatus,
        running: runner.running,
        canStart: canStart,
        wrapEl: wrapEl,
        tableH: tableH,
        onDragEnter: itemsApi.onDragEnter,
        onDragOver: itemsApi.onDragOver,
        onDragLeave: itemsApi.onDragLeave,
        onDrop: itemsApi.onDrop,
        onRowSelect: itemsApi.onRowSelect,
        pickFiles: itemsApi.pickFiles,
        pickFolder: itemsApi.pickFolder,
        removeItem: itemsApi.removeItem,
        clearFinished: itemsApi.clearFinished,
        clearAll: itemsApi.clearAll,
        startAll: startAll,
        retryItem: retryItem,
        cancelItem: cancelItem,
        cancelAll: cancelAll,
        openItem: openItem,
        openOutputDir: itemsApi.openOutputDir,
        rowClass: rowClass,
      };
    },
  };
})();
