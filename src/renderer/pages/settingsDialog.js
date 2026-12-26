/* 全局组件：设置对话框（默认输出目录 / 新建 OpenMusic 文件夹 / 删除源文件 / 保留封面 / 默认音量 / 外观） */
(function () {
  'use strict';
  const OM = window.OM;
  const C = window.OM_CONST || {};
  const Vue = window.Vue;
  const { ref, reactive, watch } = Vue;

  // 外观仅允许 'light' | 'dark' | 'system'，其它值兜底为浅色
  function normalizeTheme(v) {
    return (v === 'dark' || v === 'system') ? v : 'light';
  }

  const OmSettingsDialog = {
    name: 'OmSettingsDialog',
    props: {
      modelValue: { type: Boolean, default: false },
    },
    emits: ['update:modelValue'],
    setup: function (props, ctx) {
      const emit = ctx.emit;
      const util = OM.util;
      const saving = ref(false);
      const form = reactive({
        outputPath: '',
        createFolder: false,
        deleteSourceFile: false,
        keepCover: false,
        volumePercent: 100,
        channels: -1,
        theme: 'light',
      });

      function load() {
        const s = (OM.state && OM.state.settings) || {};
        const norm = util.normalizeSettings(s);
        form.outputPath = norm.outputPath || '';
        form.createFolder = !!norm.createFolder;
        form.deleteSourceFile = !!norm.deleteSourceFile;
        form.keepCover = !!norm.keepCover;
        form.volumePercent = norm.volumePercent;
        form.channels = norm.channels;
        form.theme = normalizeTheme(norm.theme);
        saving.value = false;
      }

      watch(function () { return props.modelValue; }, function (v) {
        if (v) load();
      }, { immediate: true });

      function onVisible(v) {
        emit('update:modelValue', !!v);
      }
      function close() {
        emit('update:modelValue', false);
      }

      async function save() {
        if (saving.value) return;
        const vol = util.clampInt(form.volumePercent, 0, 200, 100);
        form.volumePercent = vol;
        const payload = {
          outputPath: form.outputPath || '',
          createFolder: !!form.createFolder,
          deleteSourceFile: !!form.deleteSourceFile,
          keepCover: !!form.keepCover,
          channels: form.channels,
          volumePercent: vol,
          theme: normalizeTheme(form.theme),
        };
        saving.value = true;
        try {
          const a = window.openmusic;
          let saved = null;
          if (a && typeof a.setSettings === 'function') saved = await a.setSettings(payload);
          const merged = Object.assign({}, payload, (saved && typeof saved === 'object') ? saved : {});
          const next = util.normalizeSettings(merged);
          if (OM.state && OM.state.settings) Object.assign(OM.state.settings, next);
          util.toast.success('设置已保存');
          close();
        } catch (e) {
          util.toast.error('保存设置失败：' + (e && e.message ? e.message : String(e)));
        } finally {
          saving.value = false;
        }
      }

      const channelsList = Array.isArray(C.CHANNELS) ? C.CHANNELS : [
        { label: '单声道', value: 1 },
        { label: '双声道', value: 2 },
        { label: '与原音频一致', value: -1 },
      ];

      return { form: form, saving: saving, channelsList: channelsList, onVisible: onVisible, close: close, save: save };
    },
    template: `
      <el-dialog
        :model-value="modelValue"
        title="设置"
        width="540px"
        top="7vh"
        :close-on-click-modal="false"
        append-to-body
        class="om-settings-dialog"
        @update:model-value="onVisible"
      >
        <div class="om-dialog-body">
          <om-output-dir v-model="form.outputPath" label="默认输出目录" :hint="false"></om-output-dir>

          <div class="om-set-row">
            <div class="om-set-info">
              <div class="om-set-name">完成后新建 OpenMusic 文件夹</div>
              <div class="om-set-desc">在输出目录下自动创建 OpenMusic 子文件夹，集中存放处理后的文件</div>
            </div>
            <el-switch v-model="form.createFolder"></el-switch>
          </div>

          <div class="om-set-row">
            <div class="om-set-info">
              <div class="om-set-name">完成后删除源文件</div>
              <div class="om-set-desc">任务成功后自动删除原文件（输出路径与源文件相同时不会删除）</div>
            </div>
            <el-switch v-model="form.deleteSourceFile"></el-switch>
          </div>

          <div class="om-set-row">
            <div class="om-set-info">
              <div class="om-set-name">转换时保留封面</div>
              <div class="om-set-desc">仅对 mp3、m4a、flac、ogg、wma 等支持封面的格式生效</div>
            </div>
            <el-switch v-model="form.keepCover"></el-switch>
          </div>

          <div class="om-set-row">
            <div class="om-set-info">
              <div class="om-set-name">默认声道</div>
              <div class="om-set-desc">选择转换时的默认输出声道数，默认与原音频一致</div>
            </div>
            <el-select v-model="form.channels" class="om-set-select" placeholder="请选择声道">
              <el-option v-for="c in channelsList" :key="c.value" :label="c.label" :value="c.value"></el-option>
            </el-select>
          </div>

          <div class="om-set-row">
            <div class="om-set-info">
              <div class="om-set-name">默认音量</div>
              <div class="om-set-desc">100% 为原始音量，可调范围 0% ~ 200%</div>
            </div>
            <div class="om-set-slider">
              <el-slider v-model="form.volumePercent" :min="0" :max="200" :step="1" :show-tooltip="false"></el-slider>
              <span class="om-set-val">{{ form.volumePercent }}%</span>
            </div>
          </div>

          <div class="om-set-row">
            <div class="om-set-info">
              <div class="om-set-name">外观</div>
              <div class="om-set-desc">切换浅色 / 深色界面，跟随系统时自动适配</div>
            </div>
            <el-radio-group v-model="form.theme" class="om-set-radios">
              <el-radio value="light">浅色</el-radio>
              <el-radio value="dark">深色</el-radio>
              <el-radio value="system">跟随系统</el-radio>
            </el-radio-group>
          </div>
        </div>

        <template #footer>
          <div class="om-dialog-footer">
            <el-button @click="close">取消</el-button>
            <el-button type="primary" :loading="saving" @click="save">保存设置</el-button>
          </div>
        </template>
      </el-dialog>
    `,
  };

  OM.components.OmSettingsDialog = OmSettingsDialog;
})();
