/* 页面：歌词转换 lyricConvert（krc / qrc / trc / lrc → lrc，UTF-8 或 ANSI） */
(function () {
  'use strict';
  const OM = window.OM;
  const Vue = window.Vue;
  const C = window.OM_CONST;
  const S = C.STATUS;
  const { ref, reactive, computed, onMounted } = Vue;

  OM.pages['lyricConvert'] = {
    name: 'lyricConvert',
    template: `
      <div class="om-page" :class="{ 'om-dragging': dragOver }" @dragenter="onDragEnter" @dragover="onDragOver" @dragleave="onDragLeave" @drop="onDrop">
        <div class="om-page-head">
          <div class="om-page-heading">
            <h2 class="om-page-title">歌词转换</h2>
            <p class="om-page-desc">将 KRC、QRC、TRC 等加密或特殊格式歌词转换为通用的 LRC 歌词文件</p>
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
              <span class="om-files-title">歌词文件列表</span>
              <span v-if="items.length" class="om-files-count">共 {{ items.length }} 个文件</span>
            </div>

            <div v-if="!items.length" class="om-empty">
              <div class="om-empty-icon"><om-icon name="lyric" :size="40"></om-icon></div>
              <div class="om-empty-title">点击「添加文件」或「添加文件夹」，或将歌词文件拖拽到此处</div>
              <div class="om-empty-sub">支持 .lrc / .krc / .qrc / .trc 格式，转换后输出同名 .lrc 文件</div>
              <div class="om-empty-actions">
                <el-button type="primary" @click="pickFiles"><om-icon name="plus" :size="14"></om-icon><span>添加文件</span></el-button>
                <el-button @click="pickFolder"><om-icon name="folderPlus" :size="14"></om-icon><span>添加文件夹</span></el-button>
              </div>
            </div>

            <div v-else class="om-table-wrap" ref="wrapEl">
              <el-table :data="items" :height="tableH" size="small" row-key="id" highlight-current-row empty-text="暂无文件" @current-change="onRowSelect">
                <el-table-column label="文件名" min-width="160" show-overflow-tooltip>
                  <template #default="scope">
                    <div class="om-file-cell">
                      <span class="om-file-ext">{{ (scope.row.ext || '?').toUpperCase() }}</span>
                      <span class="om-file-name">{{ scope.row.name }}</span>
                    </div>
                  </template>
                </el-table-column>
                <el-table-column label="类型" width="72">
                  <template #default="scope"><span class="om-muted">{{ extLabel(scope.row.ext) }}</span></template>
                </el-table-column>
                <el-table-column label="状态" width="88">
                  <template #default="scope"><om-status-cell :item="scope.row" verb="转换中"></om-status-cell></template>
                </el-table-column>
                <el-table-column label="输出文件" min-width="140" show-overflow-tooltip>
                  <template #default="scope"><om-output-cell :item="scope.row"></om-output-cell></template>
                </el-table-column>
                <el-table-column label="进度" width="102">
                  <template #default="scope"><om-progress-cell :item="scope.row"></om-progress-cell></template>
                </el-table-column>
                <el-table-column label="操作" width="84">
                  <template #default="scope">
                    <om-row-actions :item="scope.row" :running="running" :cancellable="false" @remove="removeItem(scope.row)" @retry="retryItem(scope.row)" @open="openItem(scope.row)"></om-row-actions>
                  </template>
                </el-table-column>
              </el-table>
            </div>

            <div v-if="dragOver && items.length" class="om-drop-overlay">松开鼠标即可添加文件</div>
          </div>

          <div class="om-card om-options-card">
            <div class="om-options-title">转换设置</div>
            <div class="om-options-scroll">
              <div class="om-field">
                <div class="om-field-label">输出编码</div>
                <el-radio-group v-model="opts.codedFormat" class="om-radio-col">
                  <el-radio :value="1">UTF-8（推荐）</el-radio>
                  <el-radio :value="2">ANSI（GBK，仅支持中英文）</el-radio>
                </el-radio-group>
              </div>

              <om-output-dir v-model="opts.outputPath" label="输出目录"></om-output-dir>

              <div class="om-switch-row">
                <span class="om-switch-label">附带 KRC 翻译歌词</span>
                <el-switch v-model="opts.includeTranslation"></el-switch>
              </div>

              <div class="om-tip-line">
                <om-icon name="info" :size="13"></om-icon>
                <span>KRC / QRC 会自动解密并还原时间轴，TRC 会提取时间标签；开启「附带 KRC 翻译歌词」后将同时输出译文；重名时自动追加序号。</span>
              </div>
            </div>
          </div>
        </div>

        <div class="om-card om-action-bar">
          <div class="om-action-info">
            <template v-if="items.length">
              <div class="om-stats">
                <span class="om-stat">共 <b>{{ items.length }}</b> 个文件</span>
                <span class="om-stat done">成功 <b>{{ doneCount }}</b></span>
                <span class="om-stat failed" v-if="failedCount">失败 <b>{{ failedCount }}</b></span>
                <span class="om-stat active" v-if="activeCount">处理中 <b>{{ activeCount }}</b></span>
              </div>
              <div class="om-overall">
                <el-progress :percentage="overall" :status="overallStatus || undefined" :stroke-width="6" :show-text="false"></el-progress>
              </div>
            </template>
            <span v-else class="om-action-tip">添加歌词文件后点击右侧按钮即可开始转换</span>
          </div>
          <div class="om-action-btns">
            <el-button v-if="doneCount" @click="openOutputDir">打开输出目录</el-button>
            <el-button type="primary" class="om-btn-main" :loading="running" :disabled="!canStart" @click="startAll">{{ running ? '转换中…' : (allDone ? '重新转换' : '开始转换') }}</el-button>
          </div>
        </div>
      </div>
    `,
    setup: function () {
      const util = OM.util;
      const itemsApi = OM.useFileItems({ kind: 'lyric', probe: false });
      const items = itemsApi.items;
      const wrapEl = ref(null);
      const tableH = OM.useAutoHeight(wrapEl, 300);
      const running = ref(false);

      const opts = reactive({
        codedFormat: 1,
        outputPath: '',
        includeTranslation: false,
      });
      OM.syncOptionWithSettings(opts, { outputPath: true });

      function extLabel(ext) {
        const e = String(ext || '').toLowerCase();
        if (e === 'lrc') return 'LRC 歌词';
        if (e === 'krc') return 'KRC 歌词';
        if (e === 'qrc') return 'QRC 歌词';
        if (e === 'trc') return 'TRC 歌词';
        return (e || '未知').toUpperCase();
      }

      async function runLyric(list) {
        if (running.value) return;
        const valid = (list || []).filter(function (it) { return it && !it.probeError; });
        if (!valid.length) { util.toast.warning('请先添加歌词文件'); return; }
        const fmt = Number(opts.codedFormat) === 2 ? 2 : 1;
        valid.forEach(function (it) {
          it.status = S.Pending;
          it.progress = 0;
          it.error = '';
          it.message = '';
          it.outputPath = '';
          it.outputs = [];
          it.indeterminate = false;
        });
        running.value = true;
        await new Promise(function (r) { setTimeout(r, 30); });
        valid.forEach(function (it) {
          if (Number(it.status) === S.Pending) {
            it.status = S.Converting;
            it.indeterminate = true;
            it.progress = 0;
          }
        });

        let results = [];
        let fatal = '';
        try {
          const a = window.openmusic;
          if (!a || typeof a.lyricConvert !== 'function') throw new Error('系统接口不可用，请重启应用');
          const payload = valid.map(function (it) { return { id: it.id, path: it.path }; });
          const r = await a.lyricConvert(payload, {
            codedFormat: fmt,
            outputPath: opts.outputPath || '',
            createFolder: !!(OM.state.settings && OM.state.settings.createFolder),
            includeTranslation: !!opts.includeTranslation,
          });
          if (Array.isArray(r)) results = r;
          else fatal = '未返回转换结果';
        } catch (e) {
          fatal = e && e.message ? e.message : String(e);
        }

        const byId = {};
        results.forEach(function (r) {
          if (r && r.id) byId[r.id] = r;
        });
        valid.forEach(function (it) {
          it.indeterminate = false;
          const r = byId[it.id];
          if (r && r.ok) {
            it.status = S.Done;
            it.progress = 100;
            it.error = '';
            it.outputs = r.outputPath ? [String(r.outputPath)] : [];
            it.outputPath = r.outputPath ? String(r.outputPath) : '';
          } else {
            it.status = S.Failed;
            it.error = fatal || ((r && r.error) ? String(r.error) : '转换失败');
          }
        });
        running.value = false;

        let okN = 0;
        valid.forEach(function (it) { if (Number(it.status) === S.Done) okN++; });
        const failN = valid.length - okN;
        if (failN === 0) util.toast.success('转换完成：成功 ' + okN + ' 个');
        else if (okN === 0) util.toast.warning('转换完成：失败 ' + failN + ' 个');
        else util.toast.warning('转换完成：成功 ' + okN + ' 个，失败 ' + failN + ' 个');
      }

      async function startAll() {
        if (running.value) return;
        const r = await itemsApi.collectRunnableOrRedo('转换');
        if (!r.list.length) return;
        if (running.value) return;
        await runLyric(r.list);
      }
      async function retryItem(it) {
        if (!it || running.value) return;
        await runLyric([it]);
      }
      function removeItem(it) { itemsApi.removeItem(it); }
      function clearAll() { itemsApi.clearAll(); }
      function openItem(it) { util.openOutput(it); }
      // 歌词转换为一次性调用，主进程不提供中途取消
      function cancelAll() { util.toast.info('歌词转换不支持中途取消'); }

      const canStart = computed(function () { return !running.value && items.value.length > 0; });

      onMounted(function () {
        if (typeof OM.registerPageApi !== 'function') return;
        OM.registerPageApi('lyricConvert', {
          pickFiles: itemsApi.pickFiles,
          startAll: startAll,
          cancelAll: cancelAll,
          isRunning: function () { return running.value; },
          removeSelected: itemsApi.removeSelected,
        });
      });

      return {
        util: util,
        opts: opts,
        items: items,
        dragOver: itemsApi.dragOver,
        doneCount: itemsApi.doneCount,
        allDone: itemsApi.allDone,
        failedCount: itemsApi.failedCount,
        activeCount: itemsApi.activeCount,
        cleanableCount: itemsApi.cleanableCount,
        overall: itemsApi.overall,
        overallStatus: itemsApi.overallStatus,
        running: running,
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
        removeItem: removeItem,
        clearFinished: itemsApi.clearFinished,
        clearAll: clearAll,
        retryItem: retryItem,
        openItem: openItem,
        openOutputDir: itemsApi.openOutputDir,
        cancelAll: cancelAll,
        startAll: startAll,
        extLabel: extLabel,
      };
    },
  };
})();
