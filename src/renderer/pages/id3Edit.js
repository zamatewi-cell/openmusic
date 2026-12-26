/* 页面：ID3信息编辑 id3Edit（读取 / 修改音频标签、封面编辑、单曲试听、多文件批量修改） */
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
  function emptyBatchTags() {
    return { artist: '', album: '', year: '', genre: '', comment: '' };
  }
  function emptyBatchApply() {
    return { artist: false, album: false, year: false, genre: false, comment: false };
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

  /**
   * 将本地图片路径安全转换为可供 <img> 加载的 file:// URL。
   * 优先使用主进程 preload 暴露的 toFileUrl。
   * @param {string} p 本地路径
   * @returns {string}
   */
  function toCoverUrl(p) {
    if (!p) return '';
    const a = window.openmusic;
    if (a && typeof a.toFileUrl === 'function') {
      try {
        const u = a.toFileUrl(p);
        if (u) return String(u);
      } catch (_) {}
    }
    const norm = String(p).replace(/\\/g, '/');
    const encoded = norm.split('/').map(function (seg, idx) {
      if (idx === 0 && /^[A-Za-z]:$/.test(seg)) return seg;
      return encodeURIComponent(seg);
    }).join('/');
    return norm.startsWith('/') ? 'file://' + encoded : 'file:///' + encoded;
  }

  OM.pages['id3Edit'] = {
    name: 'id3Edit',
    template: `
      <div class="om-page" :class="{ 'om-dragging': dragOver }" @dragenter="onDragEnter" @dragover="onDragOver" @dragleave="onDragLeave" @drop="onDrop">
        <div class="om-page-head">
          <div class="om-page-heading">
            <h2 class="om-page-title">ID3信息编辑</h2>
            <p class="om-page-desc">查看并修改音频文件的标题、艺术家、专辑、封面与注释等标签信息，支持多文件批量修改公共标签</p>
          </div>
          <div class="om-page-tools">
            <el-button type="primary" @click="pickFiles"><om-icon name="plus" :size="14"></om-icon><span>添加文件</span></el-button>
            <el-button @click="pickFolder"><om-icon name="folderPlus" :size="14"></om-icon><span>添加文件夹</span></el-button>
            <el-button :disabled="!items.length || batchSaving" @click="clearAll"><om-icon name="trash" :size="14"></om-icon><span>清空列表</span></el-button>
          </div>
        </div>

        <div class="om-page-body om-id3-body">
          <div class="om-card om-id3-list-card">
            <div class="om-files-head" style="gap:6px;flex-wrap:wrap;">
              <span class="om-files-title">音频文件</span>
              <div style="display:flex;align-items:center;gap:8px;margin-left:auto;min-width:0;">
                <span v-if="items.length" class="om-files-count">共 {{ items.length }} 个<span v-if="checkedCount"> · 已选 {{ checkedCount }} 首</span></span>
                <el-button v-if="writableItems.length" size="small" link type="primary" :disabled="batchSaving" @click="toggleSelectAllWritable">{{ allWritableChecked ? '取消全选' : '全选可写' }}</el-button>
              </div>
            </div>

            <div v-if="!items.length" class="om-empty om-empty-sm">
              <div class="om-empty-icon"><om-icon name="id3" :size="36"></om-icon></div>
              <div class="om-empty-title">点击「添加文件」或「添加文件夹」，或将音频文件拖拽到此处</div>
              <div class="om-empty-sub">支持 MP3 / M4A / FLAC / OGG / WMA 等常见音频标签，可勾选多个文件批量修改公共标签</div>
              <div class="om-empty-actions">
                <el-button type="primary" @click="pickFiles"><om-icon name="plus" :size="14"></om-icon><span>添加文件</span></el-button>
                <el-button @click="pickFolder"><om-icon name="folderPlus" :size="14"></om-icon><span>添加文件夹</span></el-button>
              </div>
            </div>

            <transition-group v-else name="om-list" tag="div" class="om-id3-list">
              <div v-for="it in items" :key="it.id" class="om-id3-item" :class="{ active: it.id === selectedId && !batchMode, error: !!it.probeError }" @click="selectItem(it)">
                <span style="display:inline-flex;align-items:center;flex:none;" @click.stop>
                  <el-checkbox :model-value="isChecked(it.id)" :disabled="!canCheck(it) || batchSaving" @change="function(v){ toggleCheck(it, v); }"></el-checkbox>
                </span>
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
                <button type="button" class="om-act danger" title="移除" :disabled="batchSaving" @click.stop="removeItem(it)"><om-icon name="trash" :size="14"></om-icon></button>
              </div>
            </transition-group>

            <div v-if="dragOver && items.length" class="om-drop-overlay">松开鼠标即可添加文件</div>
          </div>

          <div class="om-card om-id3-form-card">
            <!-- 多文件批量修改视图 -->
            <template v-if="batchMode && checkedCount >= 2">
              <div class="om-id3-form-head">
                <div class="om-id3-form-file">
                  <div class="om-id3-form-meta">
                    <div class="om-id3-form-name">批量修改公共标签（已选 {{ checkedCount }} 首）</div>
                    <div class="om-id3-form-sub">仅覆写勾选「应用」的字段；每首歌原有的标题（title）与音轨号（track）将保持不变</div>
                  </div>
                </div>
                <div class="om-id3-form-actions">
                  <el-button size="small" :disabled="batchSaving" @click="batchMode = false">返回单曲编辑</el-button>
                </div>
              </div>

              <div class="om-id3-fields" :class="{ disabled: batchSaving }">
                <!-- 批量封面设置 -->
                <div class="om-id3-cover-bar" style="display:flex;align-items:center;gap:12px;padding:10px 12px;margin-bottom:10px;border:1px solid var(--om-border-light);border-radius:8px;background:var(--om-primary-softer);">
                  <div class="om-id3-cover" style="width:64px;height:64px;flex:none;border-radius:8px;border:1px solid var(--om-border);background:var(--om-card);overflow:hidden;display:flex;align-items:center;justify-content:center;color:var(--om-text-3);">
                    <img v-if="batchCoverMode === 'replace' && batchCoverPreviewUrl" :src="batchCoverPreviewUrl" alt="批量封面预览" style="width:100%;height:100%;object-fit:cover;display:block;" />
                    <om-icon v-else name="music" :size="24"></om-icon>
                  </div>
                  <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:6px;">
                    <div style="font-size:12px;font-weight:600;color:var(--om-text);">批量封面操作</div>
                    <el-radio-group v-model="batchCoverMode" :disabled="batchSaving" size="small">
                      <el-radio value="keep">不改动</el-radio>
                      <el-radio value="replace">更换封面</el-radio>
                      <el-radio value="remove">清除封面</el-radio>
                    </el-radio-group>
                    <div v-if="batchCoverMode === 'replace'" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                      <el-button size="small" :disabled="batchSaving" @click="pickBatchCover">选择图片</el-button>
                      <span style="font-size:11.5px;color:var(--om-text-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:220px;" :title="batchCoverPath">{{ batchCoverPath ? util.baseOf(batchCoverPath) : '尚未选择封面图片' }}</span>
                    </div>
                  </div>
                </div>

                <div class="om-id3-grid">
                  <div class="om-id3-field span2">
                    <div style="display:flex;align-items:center;gap:8px;">
                      <el-checkbox v-model="batchApply.artist" :disabled="batchSaving">应用</el-checkbox>
                      <label style="margin:0;">艺术家</label>
                    </div>
                    <el-input v-model="batchForm.artist" :disabled="batchSaving || !batchApply.artist" placeholder="歌手 / 艺术家（勾选左侧「应用」后生效）" maxlength="200"></el-input>
                  </div>
                  <div class="om-id3-field span2">
                    <div style="display:flex;align-items:center;gap:8px;">
                      <el-checkbox v-model="batchApply.album" :disabled="batchSaving">应用</el-checkbox>
                      <label style="margin:0;">专辑</label>
                    </div>
                    <el-input v-model="batchForm.album" :disabled="batchSaving || !batchApply.album" placeholder="专辑名称" maxlength="200"></el-input>
                  </div>
                  <div class="om-id3-field">
                    <div style="display:flex;align-items:center;gap:8px;">
                      <el-checkbox v-model="batchApply.year" :disabled="batchSaving">应用</el-checkbox>
                      <label style="margin:0;">年份</label>
                    </div>
                    <el-input v-model="batchForm.year" :disabled="batchSaving || !batchApply.year" placeholder="如 2024" maxlength="16"></el-input>
                  </div>
                  <div class="om-id3-field">
                    <div style="display:flex;align-items:center;gap:8px;">
                      <el-checkbox v-model="batchApply.genre" :disabled="batchSaving">应用</el-checkbox>
                      <label style="margin:0;">流派</label>
                    </div>
                    <el-input v-model="batchForm.genre" :disabled="batchSaving || !batchApply.genre" placeholder="如 Pop / 流行" maxlength="100"></el-input>
                  </div>
                  <div class="om-id3-field span2">
                    <div style="display:flex;align-items:center;gap:8px;">
                      <el-checkbox v-model="batchApply.comment" :disabled="batchSaving">应用</el-checkbox>
                      <label style="margin:0;">注释</label>
                    </div>
                    <el-input v-model="batchForm.comment" type="textarea" :rows="3" resize="none" :disabled="batchSaving || !batchApply.comment" placeholder="备注 / 歌词信息等" maxlength="1000"></el-input>
                  </div>
                </div>
              </div>

              <div class="om-id3-actions">
                <span class="om-id3-status">
                  <template v-if="batchSaving">{{ batchProgressText || '正在批量写入…' }}</template>
                  <template v-else>将对 {{ checkedCount }} 首文件逐个读取原标签并合并写入</template>
                </span>
                <div>
                  <el-button :disabled="batchSaving" @click="resetBatchForm">重置选项</el-button>
                  <el-button type="primary" :loading="batchSaving" :disabled="batchSaving" @click="saveBatchTags"><om-icon name="check" :size="14"></om-icon><span>批量保存</span></el-button>
                </div>
              </div>
            </template>

            <!-- 空态 -->
            <template v-else-if="!selected">
              <div class="om-empty om-empty-sm">
                <div class="om-empty-icon"><om-icon name="id3" :size="34"></om-icon></div>
                <div class="om-empty-title">请从左侧列表选择一个音频文件</div>
                <div class="om-empty-sub">选中后将自动读取该文件的 ID3 标签与封面信息；勾选 2 首及以上可批量修改</div>
              </div>
            </template>

            <!-- 单曲编辑视图 -->
            <template v-else>
              <!-- 勾选 >= 2 首时的快捷切换提示 -->
              <div v-if="checkedCount >= 2" style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px;border-radius:8px;border:1px solid var(--om-border);background:var(--om-primary-softer);font-size:12px;color:var(--om-text-2);flex:none;">
                <span>已勾选 <b>{{ checkedCount }}</b> 首可写文件，可批量修改公共标签与封面</span>
                <el-button size="small" type="primary" @click="enterBatchMode">批量修改（已选 {{ checkedCount }} 首）</el-button>
              </div>

              <div class="om-id3-form-head" style="align-items:flex-start;">
                <div class="om-id3-form-file" style="align-items:center;gap:12px;flex:1;min-width:0;">
                  <div class="om-id3-cover" style="width:64px;height:64px;flex:none;border-radius:8px;border:1px solid var(--om-border);background:var(--om-primary-softer);overflow:hidden;display:flex;align-items:center;justify-content:center;color:var(--om-text-3);">
                    <img v-if="displayCoverUrl" :src="displayCoverUrl" alt="专辑封面" style="width:100%;height:100%;object-fit:cover;display:block;" />
                    <om-icon v-else name="music" :size="24"></om-icon>
                  </div>
                  <div class="om-id3-form-meta" style="display:flex;flex-direction:column;gap:4px;">
                    <div class="om-id3-form-name" :title="selected.path">{{ selected.name }}</div>
                    <div class="om-id3-form-sub">
                      <span v-if="selected.probing">正在读取文件信息…</span>
                      <span v-else-if="selected.probeError" class="om-red">无法解析该文件：{{ selected.probeError }}</span>
                      <template v-else>{{ util.formatSize(selected.size) }} · {{ util.formatDuration(selected.duration) }} · {{ coverStatusText }}</template>
                    </div>
                    <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:2px;">
                      <el-button size="small" :disabled="fieldsDisabled || saving" @click="pickCover">更换封面</el-button>
                      <el-button size="small" :disabled="fieldsDisabled || saving || !hasEffectiveCover" @click="clearCover">清除封面</el-button>
                      <el-button size="small" :disabled="selected.probing || !!selected.probeError" @click="playSelected"><om-icon :name="isPlayingSelected ? 'pause' : 'play'" :size="12"></om-icon><span>{{ isPlayingSelected ? '暂停' : '试听' }}</span></el-button>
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

      // 单曲封面状态
      const coverDataUrl = ref('');
      const coverSize = ref(0);
      const pendingCoverPath = ref('');
      const pendingCoverPreviewUrl = ref('');
      const pendingRemoveCover = ref(false);

      // 多文件批量修改状态
      const checkedIds = ref([]);
      const batchMode = ref(false);
      const batchSaving = ref(false);
      const batchProgressText = ref('');
      const batchForm = reactive(emptyBatchTags());
      const batchApply = reactive(emptyBatchApply());
      const batchCoverMode = ref('keep'); // 'keep' | 'replace' | 'remove'
      const batchCoverPath = ref('');
      const batchCoverPreviewUrl = ref('');

      const itemsApi = OM.useFileItems({
        kind: 'audio',
        probe: true,
        onAdded: function (added) {
          if (!selectedId.value && added && added.length) selectItem(added[0]);
        },
      });
      const items = itemsApi.items;

      function canCheck(it) {
        return !!it && !isUnsupportedExt(it.ext) && !it.probeError && !it.probing;
      }

      const writableItems = computed(function () {
        return items.value.filter(canCheck);
      });
      const checkedWritableItems = computed(function () {
        const set = new Set(checkedIds.value);
        return items.value.filter(function (it) { return set.has(it.id) && canCheck(it); });
      });
      const checkedCount = computed(function () {
        return checkedWritableItems.value.length;
      });
      const allWritableChecked = computed(function () {
        return writableItems.value.length > 0 && checkedCount.value === writableItems.value.length;
      });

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

      const displayCoverUrl = computed(function () {
        if (pendingCoverPreviewUrl.value) return pendingCoverPreviewUrl.value;
        if (pendingRemoveCover.value) return '';
        return coverDataUrl.value || '';
      });
      const hasEffectiveCover = computed(function () {
        return !!displayCoverUrl.value;
      });
      const coverStatusText = computed(function () {
        if (pendingCoverPath.value) return '待更换新封面';
        if (pendingRemoveCover.value) return '待清除封面';
        if (coverDataUrl.value) {
          return coverSize.value > 0 ? ('含封面 ' + util.formatSize(coverSize.value)) : '含内嵌封面';
        }
        return '无封面';
      });
      const isPlayingSelected = computed(function () {
        const it = selected.value;
        const p = OM.player;
        if (!it || !p) return false;
        const cur = p.currentItem || (p.state && (p.state.current || p.state.item));
        const playing = typeof p.playing === 'boolean' ? p.playing : !!(p.state && p.state.playing);
        return !!(playing && cur && (cur.id === it.id || cur.path === it.path));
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

      function clearPendingCover() {
        pendingCoverPath.value = '';
        pendingCoverPreviewUrl.value = '';
        pendingRemoveCover.value = false;
      }

      async function loadTags(it, opts) {
        if (!it) return;
        opts = opts || {};
        const seq = ++loadSeq;
        reading.value = true;
        tagError.value = '';
        if (!opts.keepSavedMeta) {
          savedId.value = '';
          lastSavedAt.value = '';
        }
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
            const cov = r.cover && typeof r.cover === 'object' ? r.cover : null;
            coverDataUrl.value = (cov && cov.dataUrl) ? String(cov.dataUrl) : '';
            coverSize.value = (cov && Number(cov.size) > 0) ? Number(cov.size) : 0;
            it.hasCover = !!coverDataUrl.value;
            clearPendingCover();
            tagError.value = '';
          } else {
            setForm(emptyTags());
            snapshot = null;
            coverDataUrl.value = '';
            coverSize.value = 0;
            clearPendingCover();
            tagError.value = (r && r.error) ? String(r.error) : '读取标签失败';
          }
        } catch (e) {
          if (seq !== loadSeq) return;
          setForm(emptyTags());
          snapshot = null;
          coverDataUrl.value = '';
          coverSize.value = 0;
          clearPendingCover();
          tagError.value = e && e.message ? e.message : String(e);
        } finally {
          if (seq === loadSeq) reading.value = false;
        }
      }

      function selectItem(it) {
        if (!it) return;
        batchMode.value = false;
        if (selectedId.value === it.id) return;
        selectedId.value = it.id;
        savedId.value = '';
        lastSavedAt.value = '';
        coverDataUrl.value = '';
        coverSize.value = 0;
        clearPendingCover();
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
        coverDataUrl.value = '';
        coverSize.value = 0;
        clearPendingCover();
        setForm(emptyTags());
      }

      function removeItem(it) {
        if (!it || batchSaving.value) return;
        const idx = items.value.findIndex(function (x) { return x.id === it.id; });
        if (idx < 0) return;
        const wasSelected = selectedId.value === it.id;
        itemsApi.removeItem(it);
        checkedIds.value = checkedIds.value.filter(function (id) { return id !== it.id; });
        if (checkedCount.value < 2) batchMode.value = false;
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
        if (batchSaving.value) return;
        const ok = itemsApi.clearAll();
        if (ok) {
          checkedIds.value = [];
          batchMode.value = false;
          resetBatchForm();
          resetEditor();
        }
      }

      function resetForm() {
        if (!snapshot) setForm(emptyTags());
        else setForm(snapshot);
        clearPendingCover();
      }

      async function pickImageFile() {
        const a = window.openmusic;
        if (!a || typeof a.selectFiles !== 'function') {
          util.toast.error('系统接口不可用，请重启应用');
          return '';
        }
        try {
          const paths = await a.selectFiles({ mode: 'files', kind: 'image' });
          if (Array.isArray(paths) && paths.length && paths[0]) return String(paths[0]);
        } catch (e) {
          util.toast.error('选择图片失败：' + (e && e.message ? e.message : String(e)));
        }
        return '';
      }

      async function pickCover() {
        if (fieldsDisabled.value || saving.value) return;
        const p = await pickImageFile();
        if (!p) return;
        pendingCoverPath.value = p;
        pendingCoverPreviewUrl.value = toCoverUrl(p);
        pendingRemoveCover.value = false;
      }

      function clearCover() {
        if (fieldsDisabled.value || saving.value) return;
        pendingCoverPath.value = '';
        pendingCoverPreviewUrl.value = '';
        pendingRemoveCover.value = true;
      }

      function playSelected() {
        const it = selected.value;
        if (!it || it.probing || it.probeError) return;
        if (OM.player && typeof OM.player.playItem === 'function') {
          OM.player.playItem(it);
        } else {
          util.toast.info('试听播放器尚未就绪');
        }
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
        if (pendingCoverPath.value) {
          tags.coverPath = pendingCoverPath.value;
        } else if (pendingRemoveCover.value) {
          tags.removeCover = true;
        }
        saving.value = true;
        try {
          const r = await a.id3Write(it.path, tags);
          if (r && r.ok) {
            util.toast.success('ID3 信息已保存');
            savedId.value = it.id;
            lastSavedAt.value = util.timeStr();
            tagError.value = '';
            // 保存成功后重新读取，刷新标签与内嵌封面预览
            await loadTags(it, { keepSavedMeta: true });
          } else {
            util.toast.error('保存失败：' + ((r && r.error) ? String(r.error) : '未知错误'));
          }
        } catch (e) {
          util.toast.error('保存失败：' + (e && e.message ? e.message : String(e)));
        } finally {
          saving.value = false;
        }
      }

      // ---- 多文件批量编辑逻辑 ----
      function isChecked(id) {
        return checkedIds.value.indexOf(id) >= 0;
      }
      function toggleCheck(it, val) {
        if (!it || !canCheck(it) || batchSaving.value) return;
        const idx = checkedIds.value.indexOf(it.id);
        if (val && idx < 0) checkedIds.value.push(it.id);
        else if (!val && idx >= 0) checkedIds.value.splice(idx, 1);
        if (checkedCount.value < 2) batchMode.value = false;
      }
      function toggleSelectAllWritable() {
        if (batchSaving.value) return;
        if (allWritableChecked.value) {
          checkedIds.value = [];
          batchMode.value = false;
        } else {
          checkedIds.value = writableItems.value.map(function (it) { return it.id; });
        }
      }
      function enterBatchMode() {
        if (checkedCount.value < 2) return;
        batchMode.value = true;
      }
      function resetBatchForm() {
        Object.assign(batchForm, emptyBatchTags());
        Object.assign(batchApply, emptyBatchApply());
        batchCoverMode.value = 'keep';
        batchCoverPath.value = '';
        batchCoverPreviewUrl.value = '';
        batchProgressText.value = '';
      }
      async function pickBatchCover() {
        if (batchSaving.value) return;
        const p = await pickImageFile();
        if (!p) return;
        batchCoverPath.value = p;
        batchCoverPreviewUrl.value = toCoverUrl(p);
      }
      async function saveBatchTags() {
        if (batchSaving.value) return;
        const targets = checkedWritableItems.value.slice();
        if (targets.length < 2) {
          util.toast.warning('请至少勾选 2 个可写音频文件');
          return;
        }
        const applyKeys = ['artist', 'album', 'year', 'genre', 'comment'].filter(function (k) {
          return !!batchApply[k];
        });
        const covMode = batchCoverMode.value;
        if (!applyKeys.length && covMode === 'keep') {
          util.toast.warning('请至少勾选一个要应用的字段，或选择封面操作');
          return;
        }
        if (covMode === 'replace' && !batchCoverPath.value) {
          util.toast.warning('请先选择要更换的封面图片');
          return;
        }
        const a = window.openmusic;
        if (!a || typeof a.id3Read !== 'function' || typeof a.id3Write !== 'function') {
          util.toast.error('系统接口不可用，请重启应用');
          return;
        }

        batchSaving.value = true;
        let okCount = 0;
        let failCount = 0;
        let touchedSelected = false;
        const curSelId = selectedId.value;
        try {
          for (let i = 0; i < targets.length; i++) {
            const it = targets[i];
            batchProgressText.value = '正在保存 ' + (i + 1) + '/' + targets.length + '：' + it.name;
            try {
              const rr = await a.id3Read(it.path);
              if (!rr || !rr.ok) {
                failCount++;
                continue;
              }
              const orig = (rr.tags && typeof rr.tags === 'object') ? rr.tags : {};
              // 严格保留每首歌原有的 title、track 与未勾选应用的字段
              const merged = {
                title: str(orig.title),
                artist: str(orig.artist),
                album: str(orig.album),
                year: str(orig.year),
                genre: str(orig.genre),
                comment: str(orig.comment),
                track: str(orig.track),
              };
              applyKeys.forEach(function (k) {
                merged[k] = String(batchForm[k] || '').trim();
              });
              if (covMode === 'replace') merged.coverPath = batchCoverPath.value;
              else if (covMode === 'remove') merged.removeCover = true;

              const wr = await a.id3Write(it.path, merged);
              if (wr && wr.ok) {
                okCount++;
                if (covMode === 'replace') it.hasCover = true;
                else if (covMode === 'remove') it.hasCover = false;
                if (curSelId && it.id === curSelId) touchedSelected = true;
              } else {
                failCount++;
              }
            } catch (_) {
              failCount++;
            }
          }
        } finally {
          batchSaving.value = false;
          batchProgressText.value = '';
        }

        if (touchedSelected && selected.value) {
          savedId.value = selected.value.id;
          lastSavedAt.value = util.timeStr();
          await loadTags(selected.value, { keepSavedMeta: true });
        }

        if (failCount === 0) util.toast.success('批量修改完成：成功 ' + okCount + ' 首');
        else if (okCount === 0) util.toast.error('批量修改失败：共 ' + failCount + ' 首失败');
        else util.toast.warning('批量修改完成：成功 ' + okCount + ' 首，失败 ' + failCount + ' 首');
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
        displayCoverUrl: displayCoverUrl,
        hasEffectiveCover: hasEffectiveCover,
        coverStatusText: coverStatusText,
        isPlayingSelected: isPlayingSelected,
        pickCover: pickCover,
        clearCover: clearCover,
        playSelected: playSelected,
        selectItem: selectItem,
        loadTags: loadTags,
        resetForm: resetForm,
        saveTags: saveTags,
        isUnsupported: function (it) { return !!it && isUnsupportedExt(it.ext); },
        // 多选批量修改
        writableItems: writableItems,
        checkedCount: checkedCount,
        allWritableChecked: allWritableChecked,
        canCheck: canCheck,
        isChecked: isChecked,
        toggleCheck: toggleCheck,
        toggleSelectAllWritable: toggleSelectAllWritable,
        batchMode: batchMode,
        batchSaving: batchSaving,
        batchProgressText: batchProgressText,
        batchForm: batchForm,
        batchApply: batchApply,
        batchCoverMode: batchCoverMode,
        batchCoverPath: batchCoverPath,
        batchCoverPreviewUrl: batchCoverPreviewUrl,
        enterBatchMode: enterBatchMode,
        resetBatchForm: resetBatchForm,
        pickBatchCover: pickBatchCover,
        saveBatchTags: saveBatchTags,
      };
    },
  };
})();
