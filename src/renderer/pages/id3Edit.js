/* 页面：ID3信息编辑 id3Edit（读取 / 修改音频标签） */
(function () {
  'use strict';
  const OM = window.OM;
  const Vue = window.Vue;
  const C = window.OM_CONST;
  const { ref, reactive, computed, onMounted } = Vue;

  function str(v) {
    return v === undefined || v === null ? '' : String(v);
  }
  function emptyTags() {
    return { title: '', artist: '', album: '', year: '', genre: '', comment: '', track: '' };
  }
  // 常量缺失时的兜底列表（与 OM_CONST.ID3_WRITABLE_EXTS 保持一致）
  const FALLBACK_ID3_WRITABLE = ['mp3', 'flac', 'm4a', 'ogg', 'wma', 'opus', 'mka'];
  function id3WritableExts() {
    const list = C.ID3_WRITABLE_EXTS;
    return (Array.isArray(list) && list.length) ? list : FALLBACK_ID3_WRITABLE;
  }
  function isUnsupportedExt(ext) {
    return id3WritableExts().indexOf(String(ext || '').toLowerCase()) < 0;
  }
  const UNSUPPORTED_TEXT = '该格式不支持修改 ID3 信息，支持 ' + id3WritableExts().join(' / ');

  OM.pages['id3Edit'] = {
    name: 'id3Edit',
    template: `
      <div class="om-page" :class="{ 'om-dragging': dragOver }" @dragenter="onDragEnter" @dragover="onDragOver" @dragleave="onDragLeave" @drop="onDrop">
        <div class="om-page-head">
          <div class="om-page-heading">
            <h2 class="om-page-title">ID3信息编辑</h2>
            <p class="om-page-desc">查看并修改音频文件的标题、艺术家、专辑、年份、流派与注释等标签信息</p>
          </div>
          <div class="om-page-tools">
            <el-button type="primary" @click="pickFiles"><om-icon name="plus" :size="14"></om-icon><span>添加文件</span></el-button>
            <el-button @click="pickFolder"><om-icon name="folderPlus" :size="14"></om-icon><span>添加文件夹</span></el-button>
            <el-button :disabled="!items.length" @click="clearAll"><om-icon name="trash" :size="14"></om-icon><span>清空列表</span></el-button>
          </div>
        </div>

        <div class="om-page-body om-id3-body">
          <div class="om-card om-id3-list-card">
            <div class="om-files-head">
              <span class="om-files-title">音频文件</span>
              <span v-if="items.length" class="om-files-count">共 {{ items.length }} 个</span>
            </div>

            <div v-if="!items.length" class="om-empty om-empty-sm">
              <div class="om-empty-icon"><om-icon name="id3" :size="36"></om-icon></div>
              <div class="om-empty-title">点击「添加文件」或「添加文件夹」，或将音频文件拖拽到此处</div>
              <div class="om-empty-sub">支持 MP3 / M4A / FLAC / OGG / WMA 等常见音频标签，可添加多个文件后逐个编辑</div>
              <div class="om-empty-actions">
                <el-button type="primary" @click="pickFiles"><om-icon name="plus" :size="14"></om-icon><span>添加文件</span></el-button>
                <el-button @click="pickFolder"><om-icon name="folderPlus" :size="14"></om-icon><span>添加文件夹</span></el-button>
              </div>
            </div>

            <transition-group v-else name="om-list" tag="div" class="om-id3-list">
              <div v-for="it in items" :key="it.id" class="om-id3-item" :class="{ active: it.id === selectedId, error: !!it.probeError }" @click="selectItem(it)">
                <span class="om-file-ext">{{ (it.ext || '?').toUpperCase() }}</span>
                <div class="om-id3-item-main">
                  <div class="om-id3-item-name" :title="it.path">{{ it.name }}</div>
                  <div class="om-id3-item-sub">
                    <span v-if="it.probing">读取中…</span>
                    <span v-else-if="it.probeError" class="om-red">无法读取</span>
                    <template v-else>{{ util.formatSize(it.size) }} · {{ util.formatDuration(it.duration) }}</template>
                    <span v-if="isUnsupported(it)" class="om-tag-warn" :title="unsupportedText">不支持修改</span>
                  </div>
                </div>
                <button type="button" class="om-act danger" title="移除" @click.stop="removeItem(it)"><om-icon name="trash" :size="14"></om-icon></button>
              </div>
            </transition-group>

            <div v-if="dragOver && items.length" class="om-drop-overlay">松开鼠标即可添加文件</div>
          </div>

          <div class="om-card om-id3-form-card">
            <template v-if="!selected">
              <div class="om-empty om-empty-sm">
                <div class="om-empty-icon"><om-icon name="id3" :size="34"></om-icon></div>
                <div class="om-empty-title">请从左侧列表选择一个音频文件</div>
                <div class="om-empty-sub">选中后将自动读取该文件的 ID3 标签信息</div>
              </div>
            </template>

            <template v-else>
              <div class="om-id3-form-head">
                <div class="om-id3-form-file">
                  <span class="om-file-ext">{{ (selected.ext || '?').toUpperCase() }}</span>
                  <div class="om-id3-form-meta">
                    <div class="om-id3-form-name" :title="selected.path">{{ selected.name }}</div>
                    <div class="om-id3-form-sub">
                      <span v-if="selected.probing">正在读取文件信息…</span>
                      <span v-else-if="selected.probeError" class="om-red">无法解析该文件：{{ selected.probeError }}</span>
                      <template v-else>{{ util.formatSize(selected.size) }} · {{ util.formatDuration(selected.duration) }}<span v-if="selected.hasCover"> · 含内嵌封面</span></template>
                    </div>
                  </div>
                </div>
                <div class="om-id3-form-actions">
                  <el-button size="small" :loading="reading" :disabled="reading || saving || selected.probing || !!selected.probeError" @click="loadTags(selected)"><om-icon name="refresh" :size="13"></om-icon><span>重新读取</span></el-button>
                </div>
              </div>

              <div v-if="unsupported" class="om-alert-error">
                <om-icon name="alert" :size="15"></om-icon>
                <span>{{ unsupportedText }}</span>
              </div>
              <div v-else-if="tagError" class="om-alert-error">
                <om-icon name="alert" :size="15"></om-icon>
                <span>读取标签失败：{{ tagError }}</span>
              </div>

              <div class="om-id3-fields" :class="{ disabled: fieldsDisabled && !unsupported }">
                <div class="om-id3-grid">
                  <div class="om-id3-field span2">
                    <label>标题</label>
                    <el-input v-model="form.title" :disabled="fieldsDisabled" placeholder="歌曲标题" maxlength="200"></el-input>
                  </div>
                  <div class="om-id3-field">
                    <label>艺术家</label>
                    <el-input v-model="form.artist" :disabled="fieldsDisabled" placeholder="歌手 / 艺术家" maxlength="200"></el-input>
                  </div>
                  <div class="om-id3-field">
                    <label>专辑</label>
                    <el-input v-model="form.album" :disabled="fieldsDisabled" placeholder="专辑名称" maxlength="200"></el-input>
                  </div>
                  <div class="om-id3-field">
                    <label>年份</label>
                    <el-input v-model="form.year" :disabled="fieldsDisabled" placeholder="如 2024" maxlength="16"></el-input>
                  </div>
                  <div class="om-id3-field">
                    <label>音轨号</label>
                    <el-input v-model="form.track" :disabled="fieldsDisabled" placeholder="如 3/12" maxlength="16"></el-input>
                  </div>
                  <div class="om-id3-field span2">
                    <label>流派</label>
                    <el-input v-model="form.genre" :disabled="fieldsDisabled" placeholder="如 Pop / 流行" maxlength="100"></el-input>
                  </div>
                  <div class="om-id3-field span2">
                    <label>注释</label>
                    <el-input v-model="form.comment" type="textarea" :rows="3" resize="none" :disabled="fieldsDisabled" placeholder="备注 / 歌词信息等" maxlength="1000"></el-input>
                  </div>
                </div>
              </div>

              <div class="om-id3-actions">
                <span class="om-id3-status">
                  <template v-if="reading">正在读取标签…</template>
                  <template v-else-if="unsupported">当前格式仅支持查看标签，无法保存修改</template>
                  <template v-else-if="savedId === selected.id && lastSavedAt">已保存 {{ lastSavedAt }}</template>
                  <template v-else-if="tagError && !unsupported">标签读取失败，可手动填写后保存</template>
                  <template v-else>修改完成后点击右侧「保存」按钮写入文件</template>
                </span>
                <div>
                  <el-button :disabled="fieldsDisabled || reading" @click="resetForm">还原</el-button>
                  <el-button type="primary" :loading="saving" :disabled="fieldsDisabled || reading" @click="saveTags"><om-icon name="check" :size="14"></om-icon><span>保存</span></el-button>
                </div>
              </div>
            </template>
          </div>
        </div>
      </div>
    `,
    setup: function () {
      const util = OM.util;
      const selectedId = ref('');
      const reading = ref(false);
      const saving = ref(false);
      const tagError = ref('');
      const savedId = ref('');
      const lastSavedAt = ref('');
      const form = reactive(emptyTags());
      let snapshot = null;
      let loadSeq = 0;

      const itemsApi = OM.useFileItems({
        kind: 'audio',
        probe: true,
        onAdded: function (added) {
          if (!selectedId.value && added && added.length) selectItem(added[0]);
        },
      });
      const items = itemsApi.items;

      const selected = computed(function () {
        if (!selectedId.value) return null;
        return items.value.find(function (x) { return x.id === selectedId.value; }) || null;
      });
      const unsupported = computed(function () {
        const it = selected.value;
        return !!it && isUnsupportedExt(it.ext);
      });
      const fieldsDisabled = computed(function () {
        const it = selected.value;
        if (!it) return true;
        if (isUnsupportedExt(it.ext)) return true;
        if (reading.value) return true;
        if (it.probing) return true;
        if (it.probeError) return true;
        return false;
      });

      function setForm(t) {
        form.title = str(t.title);
        form.artist = str(t.artist);
        form.album = str(t.album);
        form.year = str(t.year);
        form.genre = str(t.genre);
        form.comment = str(t.comment);
        form.track = str(t.track);
      }

      async function loadTags(it) {
        if (!it) return;
        const seq = ++loadSeq;
        reading.value = true;
        tagError.value = '';
        savedId.value = '';
        lastSavedAt.value = '';
        const a = window.openmusic;
        if (!a || typeof a.id3Read !== 'function') {
          if (seq === loadSeq) {
            reading.value = false;
            tagError.value = '系统接口不可用，请重启应用';
          }
          return;
        }
        try {
          const r = await a.id3Read(it.path);
          if (seq !== loadSeq) return;
          if (r && r.ok) {
            const t = (r.tags && typeof r.tags === 'object') ? r.tags : {};
            setForm(t);
            snapshot = { title: form.title, artist: form.artist, album: form.album, year: form.year, genre: form.genre, comment: form.comment, track: form.track };
            tagError.value = '';
          } else {
            setForm(emptyTags());
            snapshot = null;
            tagError.value = (r && r.error) ? String(r.error) : '读取标签失败';
          }
        } catch (e) {
          if (seq !== loadSeq) return;
          setForm(emptyTags());
          snapshot = null;
          tagError.value = e && e.message ? e.message : String(e);
        } finally {
          if (seq === loadSeq) reading.value = false;
        }
      }

      function selectItem(it) {
        if (!it) return;
        if (selectedId.value === it.id) return;
        selectedId.value = it.id;
        savedId.value = '';
        lastSavedAt.value = '';
        loadTags(it);
      }

      function resetEditor() {
        loadSeq++;
        selectedId.value = '';
        reading.value = false;
        tagError.value = '';
        savedId.value = '';
        lastSavedAt.value = '';
        snapshot = null;
        setForm(emptyTags());
      }

      function removeItem(it) {
        if (!it) return;
        const idx = items.value.findIndex(function (x) { return x.id === it.id; });
        if (idx < 0) return;
        const wasSelected = selectedId.value === it.id;
        itemsApi.removeItem(it);
        if (wasSelected) {
          loadSeq++;
          reading.value = false;
          selectedId.value = '';
          const next = items.value[Math.min(idx, items.value.length - 1)];
          if (next) selectItem(next);
          else resetEditor();
        }
      }

      function clearAll() {
        const ok = itemsApi.clearAll();
        if (ok) resetEditor();
      }

      function resetForm() {
        if (!snapshot) { setForm(emptyTags()); return; }
        setForm(snapshot);
      }

      async function saveTags() {
        const it = selected.value;
        if (!it || saving.value || fieldsDisabled.value) return;
        const a = window.openmusic;
        if (!a || typeof a.id3Write !== 'function') { util.toast.error('系统接口不可用，请重启应用'); return; }
        const tags = {
          title: String(form.title || '').trim(),
          artist: String(form.artist || '').trim(),
          album: String(form.album || '').trim(),
          year: String(form.year || '').trim(),
          genre: String(form.genre || '').trim(),
          comment: String(form.comment || '').trim(),
          track: String(form.track || '').trim(),
        };
        saving.value = true;
        try {
          const r = await a.id3Write(it.path, tags);
          if (r && r.ok) {
            util.toast.success('ID3 信息已保存');
            savedId.value = it.id;
            lastSavedAt.value = util.timeStr();
            setForm(tags);
            snapshot = { title: form.title, artist: form.artist, album: form.album, year: form.year, genre: form.genre, comment: form.comment, track: form.track };
            tagError.value = '';
          } else {
            util.toast.error('保存失败：' + ((r && r.error) ? String(r.error) : '未知错误'));
          }
        } catch (e) {
          util.toast.error('保存失败：' + (e && e.message ? e.message : String(e)));
        } finally {
          saving.value = false;
        }
      }

      onMounted(function () {
        if (typeof OM.registerPageApi !== 'function') return;
        OM.registerPageApi('id3Edit', { pickFiles: itemsApi.pickFiles });
      });

      return {
        util: util,
        items: items,
        dragOver: itemsApi.dragOver,
        onDragEnter: itemsApi.onDragEnter,
        onDragOver: itemsApi.onDragOver,
        onDragLeave: itemsApi.onDragLeave,
        onDrop: itemsApi.onDrop,
        pickFiles: itemsApi.pickFiles,
        pickFolder: itemsApi.pickFolder,
        removeItem: removeItem,
        clearAll: clearAll,
        selectedId: selectedId,
        selected: selected,
        unsupported: unsupported,
        unsupportedText: UNSUPPORTED_TEXT,
        fieldsDisabled: fieldsDisabled,
        reading: reading,
        saving: saving,
        tagError: tagError,
        savedId: savedId,
        lastSavedAt: lastSavedAt,
        form: form,
        selectItem: selectItem,
        loadTags: loadTags,
        resetForm: resetForm,
        saveTags: saveTags,
        isUnsupported: function (it) { return !!it && isUnsupportedExt(it.ext); },
      };
    },
  };
})();
