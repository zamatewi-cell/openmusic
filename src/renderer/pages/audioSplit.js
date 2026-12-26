/* 页面：音频分割 audioSplit（按每段时长 / 平均分段 / 自定义区间截取） */
(function () {
  'use strict';
  const OM = window.OM;
  const Vue = window.Vue;
  const C = window.OM_CONST;
  const { ref, reactive, computed, watch, onMounted } = Vue;

  const COMMON_BITRATES = [64, 96, 128, 160, 192, 224, 256, 320];

  /**
   * 解析用户输入的截取时间文本，支持秒数、mm:ss 与 hh:mm:ss（含小数秒）。
   * 返回值：留空返回 null；格式非法返回 NaN；合法返回非负秒数。
   * @param {string|number} raw 输入文本
   * @returns {number|null}
   */
  function parseTimeInput(raw) {
    const s = String(raw == null ? '' : raw).trim();
    if (!s) return null;
    if (s.indexOf(':') < 0) {
      if (!/^\d+(?:\.\d+)?$/.test(s)) return NaN;
      const num = Number(s);
      return isFinite(num) && num >= 0 ? num : NaN;
    }
    const parts = s.split(':');
    if (parts.length !== 2 && parts.length !== 3) return NaN;
    if (parts.length === 2) {
      if (!/^\d+$/.test(parts[0]) || !/^\d+(?:\.\d+)?$/.test(parts[1])) return NaN;
      const m = Number(parts[0]);
      const sec = Number(parts[1]);
      if (!isFinite(m) || !isFinite(sec) || sec >= 60) return NaN;
      return m * 60 + sec;
    }
    if (!/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1]) || !/^\d+(?:\.\d+)?$/.test(parts[2])) return NaN;
    const h = Number(parts[0]);
    const m = Number(parts[1]);
    const sec = Number(parts[2]);
    if (!isFinite(h) || !isFinite(m) || !isFinite(sec) || m >= 60 || sec >= 60) return NaN;
    return h * 3600 + m * 60 + sec;
  }

  OM.pages['audioSplit'] = {
    name: 'audioSplit',
    template: `
      <div class="om-page" :class="{ 'om-dragging': dragOver }" @dragenter="onDragEnter" @dragover="onDragOver" @dragleave="onDragLeave" @drop="onDrop">
        <div class="om-page-head">
          <div class="om-page-heading">
            <h2 class="om-page-title">音频分割</h2>
            <p class="om-page-desc">按固定时长、平均段数或自定义时间区间，将音频文件切分为片段</p>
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
              <div class="om-empty-icon"><om-icon name="split" :size="40"></om-icon></div>
              <div class="om-empty-title">点击「添加文件」或「添加文件夹」，或将音频文件拖拽到此处</div>
              <div class="om-empty-sub">分割后的片段命名为「原文件名_part1、_part2…」，保存在输出目录中</div>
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
                  <template #default="scope"><om-status-cell :item="scope.row" verb="分割中"></om-status-cell></template>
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
            <div class="om-options-title">分割设置</div>
            <div class="om-options-scroll">
              <div class="om-field">
                <div class="om-field-label">分割方式</div>
                <el-radio-group v-model="opts.splitMode" class="om-radio-col">
                  <el-radio value="duration">按每段时长</el-radio>
                  <el-radio value="count">平均分段</el-radio>
                  <el-radio value="range">自定义区间截取</el-radio>
                </el-radio-group>
              </div>

              <div class="om-opt-row" v-if="opts.splitMode === 'duration'">
                <span class="om-opt-label">每段时长</span>
                <div class="om-opt-ctrl om-num-ctrl">
                  <el-input-number v-model="opts.splitDuration" :min="1" :max="86400" :step="1" :precision="0" controls-position="right"></el-input-number>
                  <span class="om-unit">秒</span>
                </div>
              </div>
              <div class="om-opt-row" v-else-if="opts.splitMode === 'count'">
                <span class="om-opt-label">分段数量</span>
                <div class="om-opt-ctrl om-num-ctrl">
                  <el-input-number v-model="opts.splitCount" :min="2" :max="999" :step="1" :precision="0" controls-position="right"></el-input-number>
                  <span class="om-unit">段</span>
                </div>
              </div>
              <template v-else>
                <div class="om-opt-row">
                  <span class="om-opt-label">开始时间</span>
                  <div class="om-opt-ctrl">
                    <el-input v-model="opts.splitStartText" placeholder="如 00:00 或 75.5" clearable></el-input>
                  </div>
                </div>
                <div class="om-opt-row">
                  <span class="om-opt-label">结束时间</span>
                  <div class="om-opt-ctrl">
                    <el-input v-model="opts.splitEndText" placeholder="留空表示至末尾" clearable></el-input>
                  </div>
                </div>
              </template>

              <div class="om-opt-row">
                <span class="om-opt-label">输出格式</span>
                <div class="om-opt-ctrl">
                  <el-select v-model="opts.format" placeholder="请选择格式">
                    <el-option label="与原音频一致" :value="sameFormat"></el-option>
                    <el-option v-for="f in formats" :key="f.value" :label="f.label" :value="f.value"></el-option>
                  </el-select>
                </div>
              </div>

              <div class="om-switch-row" v-if="isSameFormat">
                <span class="om-switch-label">无损快速切分（不重编码）</span>
                <el-switch v-model="opts.splitCopy"></el-switch>
              </div>
              <div v-if="isSameFormat" class="om-hint" style="margin-top:-4px;margin-bottom:10px;">
                <om-icon name="info" :size="13"></om-icon>
                <span>按音频帧快速切分且零音质损耗；如需精确到毫秒可关闭此项重编码</span>
              </div>

              <div class="om-opt-row" v-if="showQuality">
                <span class="om-opt-label">目标码率</span>
                <div class="om-opt-ctrl">
                  <el-select v-model="opts.quality" placeholder="请选择码率">
                    <el-option v-for="q in qualityOptions" :key="q.value" :label="q.label" :value="q.value"></el-option>
                  </el-select>
                </div>
              </div>

              <om-output-dir v-model="opts.outputPath" label="输出目录"></om-output-dir>

              <div class="om-tip-line">
                <om-icon name="info" :size="13"></om-icon>
                <span v-if="opts.splitMode === 'duration'">按每段时长：从 0 秒开始，每隔指定秒数切分一段，最后一段可能不足设定时长。</span>
                <span v-else-if="opts.splitMode === 'count'">平均分段：按音频总时长平均切分为指定段数，每段时长约为「总时长 ÷ 段数」。</span>
                <span v-else>自定义区间截取：支持秒数（75.5）、mm:ss（01:15）或 hh:mm:ss（00:01:15），结束时间留空将截取至音频末尾。</span>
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
                <span class="om-stat failed" v-if="failedCount">失败 <b>{{ failedCount }}</b></span>
                <span class="om-stat active" v-if="activeCount">处理中 <b>{{ activeCount }}</b></span>
              </div>
              <div class="om-overall">
                <el-progress :percentage="overall" :status="overallStatus || undefined" :stroke-width="6" :show-text="false"></el-progress>
              </div>
            </template>
            <span v-else class="om-action-tip">添加文件后点击右侧按钮即可开始分割</span>
          </div>
          <div class="om-action-btns">
            <el-button v-if="doneCount" @click="openOutputDir">打开输出目录</el-button>
            <el-button :disabled="!running" @click="cancelAll">取消全部</el-button>
            <el-button type="primary" class="om-btn-main" :loading="running" :disabled="!canStart" @click="startAll">{{ running ? '分割中…' : (allDone ? '重新分割' : '开始分割') }}</el-button>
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
        splitMode: 'duration',
        splitDuration: 60,
        splitCount: 2,
        splitStartText: '00:00',
        splitEndText: '',
        splitCopy: true,
        quality: 192,
        format: SAME,
        outputPath: '',
      });

      OM.syncOptionWithSettings(opts, { outputPath: true });

      function realFormat(fmt) {
        return (!fmt || fmt === SAME) ? '' : fmt;
      }
      function bitrateList(fmt) {
        if (!fmt || fmt === SAME) return COMMON_BITRATES.slice();
        return util.bitratesFor(fmt);
      }

      const isSameFormat = computed(function () {
        return !opts.format || opts.format === SAME;
      });
      const qualityOptions = computed(function () {
        return bitrateList(opts.format).map(function (k) { return { label: k + ' kbps', value: k }; });
      });
      // 同格式关闭无损快切，或选择了指定有损格式时显示目标码率
      const showQuality = computed(function () {
        if (isSameFormat.value) return !opts.splitCopy && qualityOptions.value.length > 0;
        return qualityOptions.value.length > 0;
      });

      watch(function () { return opts.format; }, function (fmt) {
        const list = bitrateList(fmt);
        if (!list.length) return;
        if (list.indexOf(opts.quality) < 0) {
          opts.quality = (!fmt || fmt === SAME) ? 192 : (util.defaultBitrate(fmt) || 192);
        }
      });

      function prepare(list) {
        const mode = (opts.splitMode === 'count' || opts.splitMode === 'range') ? opts.splitMode : 'duration';
        let dur = Math.round(Number(opts.splitDuration));
        let cnt = Math.round(Number(opts.splitCount));
        let splitStart = 0;
        let splitEnd = 0;
        if (mode === 'duration') {
          if (!isFinite(dur) || dur < 1 || dur > 86400) return { error: '请输入有效的每段时长（1 ~ 86400 秒）' };
          if (!isFinite(cnt) || cnt < 2) cnt = 2;
        } else if (mode === 'count') {
          if (!isFinite(cnt) || cnt < 2 || cnt > 999) return { error: '请输入有效的分段数量（2 ~ 999 段）' };
          if (!isFinite(dur) || dur < 1) dur = 60;
        } else {
          const parsedStart = parseTimeInput(opts.splitStartText);
          if (parsedStart === null) {
            splitStart = 0;
          } else if (isNaN(parsedStart) || parsedStart < 0) {
            return { error: '请输入有效的开始时间，支持秒数（如 75.5）、mm:ss 或 hh:mm:ss' };
          } else {
            splitStart = parsedStart;
          }
          const parsedEnd = parseTimeInput(opts.splitEndText);
          if (parsedEnd === null) {
            splitEnd = 0;
          } else if (isNaN(parsedEnd) || parsedEnd < 0) {
            return { error: '请输入有效的结束时间，支持秒数（如 120）、mm:ss 或 hh:mm:ss（留空表示至末尾）' };
          } else if (parsedEnd <= splitStart) {
            return { error: '结束时间必须大于开始时间' };
          } else {
            splitEnd = parsedEnd;
          }
        }

        const fmt = realFormat(opts.format);
        const options = {
          format: fmt,
          splitMode: mode,
          splitDuration: dur,
          splitCount: cnt,
          splitCopy: !fmt ? !!opts.splitCopy : false,
          outputPath: opts.outputPath || '',
          createFolder: !!(OM.state.settings && OM.state.settings.createFolder),
        };
        if (mode === 'range') {
          options.splitStart = splitStart;
          options.splitEnd = splitEnd;
        }
        if (showQuality.value) {
          const listB = bitrateList(fmt);
          if (listB.length > 0) {
            if (listB.indexOf(opts.quality) < 0) return { error: '请选择有效的目标码率' };
            options.quality = util.toBps(opts.quality);
          }
        }
        return {
          payload: {
            type: 'split',
            items: list.map(function (it) { return { id: it.id, path: it.path }; }),
            options: options,
          },
        };
      }

      async function startAll() {
        if (runner.running.value) return;
        const r = await itemsApi.collectRunnableOrRedo('分割');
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
        OM.registerPageApi('audioSplit', {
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
        sameFormat: SAME,
        isSameFormat: isSameFormat,
        qualityOptions: qualityOptions,
        showQuality: showQuality,
        opts: opts,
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
