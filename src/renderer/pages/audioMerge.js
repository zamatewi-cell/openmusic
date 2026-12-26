/* 页面：音频合并 audioMerge（多个音频按列表顺序合并为一个文件） */
(function () {
  'use strict';
  const OM = window.OM;
  const Vue = window.Vue;
  const C = window.OM_CONST;
  const { ref, reactive, computed, watch, onMounted } = Vue;

  // 拖拽手柄图标（六点）
  if (!OM.icons.grip) OM.icons.grip = '<svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor"><circle cx="9" cy="6" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="18" r="1.6"/></svg>';

  OM.pages['audioMerge'] = {
    name: 'audioMerge',
    template: `
      <div class="om-page" :class="{ 'om-dragging': dragOver }" @dragenter="onDragEnter" @dragover="onDragOver" @dragleave="onDragLeave" @drop="onDrop">
        <div class="om-page-head">
          <div class="om-page-heading">
            <h2 class="om-page-title">音频合并</h2>
            <p class="om-page-desc">将多个音频文件按列表顺序合并为一个音频，可通过拖拽或上移 / 下移调整拼接顺序</p>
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
              <span class="om-files-title">合并列表（按顺序合并）</span>
              <span v-if="items.length" class="om-files-count">共 {{ items.length }} 个文件<span v-if="validCount">，可处理 {{ validCount }} 个</span></span>
            </div>

            <div v-if="!items.length" class="om-empty">
              <div class="om-empty-icon"><om-icon name="merge" :size="40"></om-icon></div>
              <div class="om-empty-title">点击「添加文件」或「添加文件夹」，或将音频文件拖拽到此处</div>
              <div class="om-empty-sub">列表中的文件将按从上到下的顺序合并为一个音频，可拖动行左侧手柄或使用「上移 / 下移」按钮调整顺序</div>
              <div class="om-empty-actions">
                <el-button type="primary" @click="pickFiles"><om-icon name="plus" :size="14"></om-icon><span>添加文件</span></el-button>
                <el-button @click="pickFolder"><om-icon name="folderPlus" :size="14"></om-icon><span>添加文件夹</span></el-button>
              </div>
            </div>

            <div v-else class="om-table-wrap" ref="wrapEl" @dragstart="onRowDragStart" @dragover.prevent="onRowDragOver" @drop.prevent="onRowDrop" @dragend="onRowDragEnd">
              <el-table :data="items" :height="tableH" size="small" row-key="id" highlight-current-row @current-change="onRowSelect" :row-class-name="rowClass" empty-text="暂无文件">
                <el-table-column label="#" width="42" align="center">
                  <template #default="scope">
                    <span class="om-grip" title="拖动调整顺序" @mousedown="onGripDown($event)"><om-icon name="grip" :size="14"></om-icon></span><span class="om-row-index">{{ scope.$index + 1 }}</span>
                  </template>
                </el-table-column>
                <el-table-column label="文件名" min-width="140" show-overflow-tooltip>
                  <template #default="scope">
                    <div class="om-file-cell">
                      <span class="om-file-ext">{{ (scope.row.ext || '?').toUpperCase() }}</span>
                      <span class="om-file-name">{{ scope.row.name }}</span>
                    </div>
                  </template>
                </el-table-column>
                <el-table-column label="大小" width="74" align="right">
                  <template #default="scope"><span class="om-muted">{{ util.formatSize(scope.row.size) }}</span></template>
                </el-table-column>
                <el-table-column label="时长" width="72" align="right">
                  <template #default="scope"><span class="om-muted">{{ util.formatDuration(scope.row.duration) }}</span></template>
                </el-table-column>
                <el-table-column label="状态" width="84">
                  <template #default="scope"><om-status-cell :item="scope.row" verb="合并中"></om-status-cell></template>
                </el-table-column>
                <el-table-column label="输出文件" min-width="140" show-overflow-tooltip>
                  <template #default="scope"><om-output-cell :item="scope.row"></om-output-cell></template>
                </el-table-column>
                <el-table-column label="进度" width="98">
                  <template #default="scope"><om-progress-cell :item="scope.row"></om-progress-cell></template>
                </el-table-column>
                <el-table-column label="操作" width="112">
                  <template #default="scope">
                    <om-row-actions
                      :item="scope.row"
                      :running="running"
                      sortable
                      :index="scope.$index"
                      :total="items.length"
                      @move-up="moveItem(scope.$index, -1)"
                      @move-down="moveItem(scope.$index, 1)"
                      @remove="removeItem(scope.row)"
                      @cancel="cancelItem(scope.row)"
                      @retry="retryItem(scope.row)"
                      @open="openItem(scope.row)"
                    ></om-row-actions>
                  </template>
                </el-table-column>
              </el-table>
            </div>

            <div v-if="dragOver && items.length" class="om-drop-overlay">松开鼠标即可添加文件</div>
          </div>

          <div class="om-card om-options-card">
            <div class="om-options-title">合并设置</div>
            <div class="om-options-scroll">
              <div class="om-opt-row">
                <span class="om-opt-label">合并格式</span>
                <div class="om-opt-ctrl">
                  <el-select v-model="opts.mergeFormat" placeholder="请选择格式">
                    <el-option v-for="f in formats" :key="f.value" :label="f.label" :value="f.value"></el-option>
                  </el-select>
                </div>
              </div>
              <div class="om-opt-row" v-if="showQuality">
                <span class="om-opt-label">音质</span>
                <div class="om-opt-ctrl">
                  <el-select v-model="opts.mergeQuality" placeholder="请选择音质">
                    <el-option v-for="q in qualityOptions" :key="q.value" :label="q.label" :value="q.value"></el-option>
                  </el-select>
                </div>
              </div>

              <div class="om-field">
                <div class="om-field-label">输出文件名</div>
                <el-input v-model="opts.mergeName" maxlength="80" clearable placeholder="留空自动命名：合并音频_时间戳"></el-input>
              </div>

              <om-output-dir v-model="opts.outputPath" label="输出目录"></om-output-dir>

              <div class="om-tip-line">
                <om-icon name="info" :size="13"></om-icon>
                <span>不同格式、不同参数的音频会先统一转码为所选格式再合并；输出文件名无需填写扩展名。</span>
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
            <span v-else class="om-action-tip">添加至少一个音频文件后，点击右侧按钮即可开始合并</span>
          </div>
          <div class="om-action-btns">
            <el-button v-if="doneCount" @click="openOutputDir">打开输出目录</el-button>
            <el-button :disabled="!running" @click="cancelAll">取消全部</el-button>
            <el-button type="primary" class="om-btn-main" :loading="running" :disabled="!canStart" @click="startAll">{{ running ? '合并中…' : (allDone ? '重新合并' : '开始合并') }}</el-button>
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

      // 行拖拽排序状态：dragIndex = 正在拖拽的行；overIndex = 悬停目标行；overTop = 悬停在目标行上半部分
      const dragIndex = ref(-1);
      const overIndex = ref(-1);
      const overTop = ref(false);

      const opts = reactive({
        mergeFormat: 'mp3',
        mergeQuality: 320,
        mergeName: '',
        outputPath: '',
      });

      OM.syncOptionWithSettings(opts, { outputPath: true });

      const qualityOptions = computed(function () {
        return util.bitratesFor(opts.mergeFormat).map(function (k) { return { label: k + ' kbps', value: k }; });
      });
      const showQuality = computed(function () { return qualityOptions.value.length > 0; });

      watch(function () { return opts.mergeFormat; }, function (fmt) {
        const list = util.bitratesFor(fmt);
        if (list.length && list.indexOf(opts.mergeQuality) < 0) opts.mergeQuality = util.defaultBitrate(fmt);
      });

      function prepare(list) {
        const fmt = opts.mergeFormat || 'mp3';
        const listB = util.bitratesFor(fmt);
        const needQ = listB.length > 0;
        if (needQ && listB.indexOf(opts.mergeQuality) < 0) return { error: '请选择有效的音质' };
        let name = String(opts.mergeName || '').trim();
        name = name.replace(/[\\/:*?"<>|]/g, '').trim();
        const extRe = new RegExp('\\.' + fmt + '$', 'i');
        if (name && extRe.test(name)) name = name.replace(extRe, '').trim();
        if (name.length > 80) name = name.slice(0, 80);
        const options = {
          mergeFormat: fmt,
          mergeName: name,
          outputPath: opts.outputPath || '',
          createFolder: !!(OM.state.settings && OM.state.settings.createFolder),
        };
        if (needQ) options.mergeQuality = util.toBps(opts.mergeQuality);
        return {
          payload: {
            type: 'merge',
            items: list.map(function (it) { return { id: it.id, path: it.path }; }),
            options: options,
          },
        };
      }

      async function startAll() {
        if (runner.running.value) return;
        // 全部完成时先弹确认框，用户取消则 list 为空
        const r = await itemsApi.collectRunnableOrRedo('合并');
        if (!r || !r.list || !r.list.length) return;
        await runner.run(r.list, prepare, { tolerateMissingEvents: true });
      }
      async function retryItem(it) {
        if (!it || runner.running.value) return;
        if (it.probeError) { itemsApi.reprobeItem(it); return; }
        await startAll();
      }
      function moveItem(index, delta) {
        if (runner.running.value) return;
        const arr = itemsApi.items.value;
        const j = index + delta;
        if (index < 0 || j < 0 || index >= arr.length || j >= arr.length) return;
        const moved = arr.splice(index, 1)[0];
        arr.splice(j, 0, moved);
      }
      function cancelItem(it) { runner.cancelItem(it); }
      function cancelAll() { runner.cancelAll(); }
      function openItem(it) { util.openOutput(it); }

      // ---- 行拖拽排序：事件委托在 .om-table-wrap 上，按下拖拽手柄时才让该行可拖动 ----
      function eventRow(e) {
        const t = e && e.target;
        return t && typeof t.closest === 'function' ? t.closest('.el-table__row') : null;
      }
      function indexOfRow(tr) {
        if (!tr || !tr.parentElement) return -1;
        return Array.prototype.indexOf.call(tr.parentElement.children, tr);
      }
      function resetDraggable() {
        const wrap = wrapEl.value;
        if (!wrap || typeof wrap.querySelectorAll !== 'function') return;
        Array.prototype.forEach.call(wrap.querySelectorAll('tr[draggable]'), function (tr) { tr.draggable = false; });
      }
      function clearDragState() {
        dragIndex.value = -1;
        overIndex.value = -1;
        overTop.value = false;
        resetDraggable();
      }
      function onGripDown(e) {
        if (runner.running.value) return;
        const t = e && e.target;
        const tr = t && typeof t.closest === 'function' ? t.closest('tr') : null;
        if (tr) tr.draggable = true;
      }
      function onRowDragStart(e) {
        const idx = indexOfRow(eventRow(e));
        if (idx < 0) { e.preventDefault(); return; }
        dragIndex.value = idx;
        overIndex.value = -1;
        overTop.value = false;
        if (e.dataTransfer) {
          try {
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', String(idx));
          } catch (_) {}
        }
      }
      function onRowDragOver(e) {
        const tr = eventRow(e);
        const idx = indexOfRow(tr);
        overIndex.value = idx;
        if (idx < 0) return;
        const rect = tr.getBoundingClientRect();
        overTop.value = (e.clientY - rect.top) < rect.height / 2;
        if (e.dataTransfer) { try { e.dataTransfer.dropEffect = 'move'; } catch (_) {} }
      }
      function onRowDrop() {
        const from = dragIndex.value;
        const to = overIndex.value;
        if (from >= 0 && to >= 0 && from !== to) {
          // 悬停在上半部分 → 插到目标行之前；下半部分 → 插到目标行之后。
          // moveItem 是「先移除再插入」，目标行在拖拽行之后时移除后下标会减 1，这里直接算出插入后的目标下标。
          const before = overTop.value;
          const target = from < to ? (before ? to - 1 : to) : (before ? to : to + 1);
          if (target !== from) moveItem(from, target - from);
        }
        clearDragState();
      }
      function onRowDragEnd() { clearDragState(); }

      function rowClass(p) {
        if (!p) return '';
        // Element Plus 的 row-class-name 传入 { row, rowIndex }（兼容旧版的 $index）
        const i = typeof p.rowIndex === 'number' ? p.rowIndex : p.$index;
        if (i === dragIndex.value) return 'om-row-dragging';
        if (i === overIndex.value) return overTop.value ? 'om-row-dragover-top' : 'om-row-dragover-bottom';
        const row = p.row;
        return row && row.probeError ? 'om-row-error' : '';
      }

      const canStart = computed(function () { return !runner.running.value && itemsApi.validCount.value > 0; });

      onMounted(function () {
        if (typeof OM.registerPageApi === 'function') {
          OM.registerPageApi('audioMerge', {
            pickFiles: itemsApi.pickFiles,
            startAll: startAll,
            cancelAll: cancelAll,
            isRunning: function () { return runner.running.value; },
            removeSelected: itemsApi.removeSelected,
          });
        }
      });

      return {
        util: util,
        formats: C.OUTPUT_FORMATS,
        opts: opts,
        qualityOptions: qualityOptions,
        showQuality: showQuality,
        items: itemsApi.items,
        dragOver: itemsApi.dragOver,
        validCount: itemsApi.validCount,
        doneCount: itemsApi.doneCount,
        failedCount: itemsApi.failedCount,
        activeCount: itemsApi.activeCount,
        cleanableCount: itemsApi.cleanableCount,
        overall: itemsApi.overall,
        overallStatus: itemsApi.overallStatus,
        allDone: itemsApi.allDone,
        running: runner.running,
        canStart: canStart,
        wrapEl: wrapEl,
        tableH: tableH,
        onDragEnter: itemsApi.onDragEnter,
        onDragOver: itemsApi.onDragOver,
        onDragLeave: itemsApi.onDragLeave,
        onDrop: itemsApi.onDrop,
        pickFiles: itemsApi.pickFiles,
        pickFolder: itemsApi.pickFolder,
        removeItem: itemsApi.removeItem,
        clearFinished: itemsApi.clearFinished,
        clearAll: itemsApi.clearAll,
        onRowSelect: itemsApi.onRowSelect,
        openOutputDir: itemsApi.openOutputDir,
        startAll: startAll,
        retryItem: retryItem,
        moveItem: moveItem,
        cancelItem: cancelItem,
        cancelAll: cancelAll,
        openItem: openItem,
        rowClass: rowClass,
        dragIndex: dragIndex,
        overIndex: overIndex,
        onGripDown: onGripDown,
        onRowDragStart: onRowDragStart,
        onRowDragOver: onRowDragOver,
        onRowDrop: onRowDrop,
        onRowDragEnd: onRowDragEnd,
      };
    },
  };
})();
