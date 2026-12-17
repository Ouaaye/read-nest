/**
 * @module templates/settings-templates
 * @description 设置弹窗、侧边查词面板与 AI 技能抽屉的纯 HTML 模板源文本。
 *
 * 本模块只承载静态模板字符串：不引用应用状态、不注册事件、不产生副作用，
 * 渲染与事件绑定仍由 `ui/settings-controller.js` 负责。字符数与 SHA-256
 * （按 LF 归一）是 Q-W7 模板切片契约，改动模板必须同步更新契约与专项断言。
 */

/** 桌面启动器小节及分隔空行，供网页入口在编译前整段移除。 */
export const LAUNCHER_SETTINGS_SECTION = `
      <section v-if="state.settings.launcherSupported" class="rounded-xl border p-4 space-y-3"
               style="background:var(--settings-bg-elevated);border-color:var(--settings-border)">
        <div class="flex items-start justify-between gap-3">
          <h3 class="font-semibold" style="color:var(--settings-text-title)">书架联动</h3>
          <span class="wr-vault-badge shrink-0 rounded-full border px-2.5 py-1 text-xs inline-flex items-center gap-1.5"
                data-testid="launcher-status-badge" :data-tone="launcherStatusBadge().tone" role="status"
                style="border-color:var(--settings-border);color:var(--settings-text-main);background:var(--settings-bg-input)">
            <span class="wr-status-pill__dot" aria-hidden="true"></span>
            <span>{{ launcherStatusBadge().label }}</span>
          </span>
        </div>
        <p v-if="state.settings.launcherError" class="text-xs leading-relaxed" role="alert"
           style="color:var(--settings-text-main)">{{ state.settings.launcherError }}</p>
        <div class="flex flex-wrap justify-end gap-2">
          <button type="button" data-testid="launcher-bind"
                  class="rounded-lg border px-3 py-2 text-xs hover:opacity-80 disabled:opacity-50"
                  style="border-color:var(--settings-border);color:var(--settings-text-main)"
                  :disabled="!!state.settings.launcherBusy" @click="bindLauncher">
            {{ state.settings.launcherBusy === 'bind' ? '等待选择…' : '绑定启动器' }}
          </button>
          <button type="button" data-testid="launcher-open"
                  class="rounded-lg border px-3 py-2 text-xs hover:opacity-80 disabled:opacity-50"
                  style="border-color:var(--settings-border);color:var(--settings-text-main)"
                  :disabled="!!state.settings.launcherBusy || state.settings.launcherStatus !== 'bound'" @click="openLauncher">
            {{ state.settings.launcherBusy === 'open' ? '打开中…' : '打开书架' }}
          </button>
          <button type="button" data-testid="launcher-unbind"
                  class="rounded-lg border px-3 py-2 text-xs hover:opacity-80 disabled:opacity-50"
                  style="border-color:var(--settings-border);color:var(--settings-text-sub)"
                  :disabled="!!state.settings.launcherBusy || !['bound', 'invalid'].includes(state.settings.launcherStatus)"
                  @click="unbindLauncher">
            {{ state.settings.launcherBusy === 'unbind' ? '解绑中…' : '解除绑定' }}
          </button>
        </div>
      </section>
`;

/**
 * 设置弹窗模板。
 * @type {string}
 */
export const SETTINGS_MODAL_TEMPLATE = `
  <!-- ═════════ 设置 ═════════ -->
  <div v-if="state.settings.open" class="fixed inset-0 z-50 flex items-center justify-center p-4" style="background:var(--modal-scrim)"
       @click.self="closeSettings" @keydown.esc.stop.prevent="closeSettings">
    <div ref="settingsModal" @click.stop role="dialog" aria-modal="true" aria-label="应用设置"
         class="wr-settings-modal w-full max-w-3xl max-h-[90vh] overflow-y-auto rounded-xl border p-5 space-y-4 text-sm shadow-xl"
         :data-reader-theme="state.view === 'reader' ? state.readerTheme : null"
         :data-settings-context="state.view === 'shelf' ? 'shelf' : 'reader'"
         style="background:var(--settings-bg-page);color:var(--settings-text-main);border-color:var(--settings-border)">
      <div class="flex justify-between items-center">
        <h2 class="text-lg font-semibold" style="color:var(--settings-text-title)">设置</h2>
        <button class="px-2 py-1 rounded hover:opacity-70" @click="closeSettings">关闭</button>
      </div>

      <section class="rounded-xl border p-4 space-y-4"
               style="background:var(--settings-bg-elevated);border-color:var(--settings-border)">
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 class="font-semibold" style="color:var(--settings-text-title)">AI 模型池（OpenAI 兼容）</h3>
            <p class="text-xs mt-1" style="color:var(--settings-text-sub)">可保存多个服务与模型；会话顶部可随时切换。</p>
          </div>
          <span class="text-[11px] px-2 py-0.5 rounded-full border"
                style="border-color:var(--settings-border);color:var(--settings-text-sub)">已保存 {{ state.aiProfiles.length }} 个</span>
        </div>

        <div class="grid sm:grid-cols-[minmax(0,1fr)_auto_auto] gap-2 items-end">
          <label class="block text-xs min-w-0" style="color:var(--settings-text-sub)">编辑模型配置
            <select :value="state.settings.aiEditingProfileId" @change="editAIProfile($event.target.value)"
                    class="mt-1 w-full rounded-lg border px-3 py-2 text-sm outline-none cursor-pointer"
                    style="background:var(--settings-bg-input);color:var(--settings-text-main);border-color:var(--settings-border)">
              <option value="">新模型配置</option>
              <option v-for="profile in state.aiProfiles" :key="profile.id" :value="profile.id">
                {{ formatAIModelLabel(profile) }}{{ profile.id === state.defaultModelId ? '（默认）' : '' }}
              </option>
            </select>
          </label>
          <button class="rounded-lg border px-3 py-2 text-xs hover:opacity-80"
                  style="border-color:var(--settings-border);color:var(--settings-text-main);background:var(--settings-hover-bg)"
                  @click="newAIProfileDraft"><span class="shrink-0" v-html="icon('plus', { size: 14 })" aria-hidden="true"></span> 新增</button>
          <button class="rounded-lg border px-3 py-2 text-xs hover:opacity-80 disabled:opacity-40"
                  style="border-color:var(--hl-pink-line);color:var(--hl-pink-line)"
                  :disabled="!state.settings.aiEditingProfileId"
                  @click="deleteAIProfile(state.settings.aiEditingProfileId)">删除</button>
        </div>

        <div class="grid sm:grid-cols-2 gap-3">
          <label class="block text-xs" style="color:var(--settings-text-sub)">显示名称
            <input v-model="state.settings.aiProfileDraft.name" placeholder="例如：写作模型"
                   class="mt-1 w-full rounded-lg border px-3 py-2 text-sm outline-none focus:ring-2"
                   style="background:var(--settings-bg-input);color:var(--settings-text-main);border-color:var(--settings-border);--tw-ring-color:var(--settings-border)">
          </label>
          <label class="block text-xs" style="color:var(--settings-text-sub)">Base URL
            <input v-model="state.settings.aiProfileDraft.baseUrl" placeholder="https://api.openai.com/v1"
                   class="mt-1 w-full rounded-lg border px-3 py-2 text-sm outline-none focus:ring-2"
                   style="background:var(--settings-bg-input);color:var(--settings-text-main);border-color:var(--settings-border);--tw-ring-color:var(--settings-border)">
          </label>
          <label class="block text-xs sm:col-span-2" style="color:var(--settings-text-sub)">API Key
            <input v-model="state.settings.aiProfileDraft.apiKey" type="password" autocomplete="off"
                   placeholder="仅存本机，不参与 Gist 同步"
                   class="mt-1 w-full rounded-lg border px-3 py-2 text-sm outline-none focus:ring-2"
                   style="background:var(--settings-bg-input);color:var(--settings-text-main);border-color:var(--settings-border);--tw-ring-color:var(--settings-border)">
          </label>
          <label class="block text-xs sm:col-span-2" style="color:var(--settings-text-sub)">模型名称
            <select :value="state.settings.aiModelMode === 'custom' ? '__custom__' : state.settings.aiProfileDraft.model"
                    @change="onAIModelSelect($event.target.value)"
                    class="mt-1 w-full rounded-lg border px-3 py-2 text-sm outline-none cursor-pointer"
                    style="background:var(--settings-bg-input);color:var(--settings-text-main);border-color:var(--settings-border)">
              <option v-if="!state.settings.modelOptions.length" value="">暂无模型，请拉取或手动输入</option>
              <option v-for="model in state.settings.modelOptions" :key="model" :value="model">{{ model }}</option>
              <option value="__custom__">手动输入自定义模型...</option>
            </select>
            <input v-if="state.settings.aiModelMode === 'custom'"
                   v-model="state.settings.aiProfileDraft.model" autocomplete="off"
                   placeholder="输入服务商提供的自定义模型名"
                   class="mt-2 w-full rounded-lg border px-3 py-2 text-sm outline-none focus:ring-2"
                   style="background:var(--settings-bg-input);color:var(--settings-text-main);border-color:var(--settings-border);--tw-ring-color:var(--settings-border)">
          </label>
          <label class="block text-xs sm:col-span-2" style="color:var(--settings-text-sub)">思考强度（Reasoning Effort）
            <select v-model="state.settings.aiProfileDraft.reasoningEffort"
                    class="mt-1 w-full rounded-lg border px-3 py-2 text-sm outline-none cursor-pointer"
                    style="background:var(--settings-bg-input);color:var(--settings-text-main);border-color:var(--settings-border)">
              <option v-for="option in REASONING_EFFORT_OPTIONS" :key="option.value" :value="option.value">
                {{ option.label }}{{ option.value === 'none' ? '（不发送 reasoning_effort）' : '（' + option.value + '）' }}
              </option>
            </select>
            <span class="block mt-1 text-[11px] leading-relaxed">选择“关闭”时不注入参数，以兼容不支持推理强度字段的 OpenAI 兼容服务。</span>
          </label>
        </div>

        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap gap-2">
            <button class="rounded-lg border px-3 py-2 text-xs hover:opacity-80 disabled:opacity-50"
                    style="border-color:var(--settings-border);color:var(--settings-text-main)"
                    :disabled="state.settings.modelsLoading" @click="fetchModels">
              <span class="shrink-0" v-html="icon('refresh', { size: 14 })" aria-hidden="true"></span> {{ state.settings.modelsLoading ? '拉取中…' : '拉取可用模型' }}
            </button>
            <button class="rounded-lg border px-3 py-2 text-xs hover:opacity-80 disabled:opacity-50"
                    style="border-color:var(--settings-border);color:var(--settings-text-main)"
                    :disabled="state.settings.aiTesting" @click="testAISettings">
              {{ state.settings.aiTesting ? '测试中…' : '测试连接' }}
            </button>
          </div>
          <div class="flex flex-wrap justify-end gap-2">
            <button class="rounded-lg border px-3 py-2 text-xs hover:opacity-80 disabled:opacity-40"
                    style="border-color:var(--settings-border);color:var(--settings-text-main)"
                    :disabled="!state.settings.aiEditingProfileId || state.settings.aiEditingProfileId === state.defaultModelId"
                    @click="setDefaultAIProfile(state.settings.aiEditingProfileId)">
              {{ state.settings.aiEditingProfileId === state.defaultModelId ? '当前默认模型' : '设为默认' }}
            </button>
            <button class="rounded-lg border px-4 py-2 text-xs font-medium hover:opacity-80"
                    style="border-color:var(--settings-text-title);color:var(--settings-text-title);background:var(--settings-hover-bg)"
                    @click="saveAIProfileDraft">保存模型配置</button>
          </div>
        </div>
      </section>

      <section data-testid="local-workspace-card" class="rounded-xl border p-4 space-y-3"
               style="background:var(--settings-bg-elevated);border-color:var(--settings-border)">
        <div class="flex items-start justify-between gap-3">
          <div class="min-w-0">
            <h3 class="font-semibold" style="color:var(--settings-text-title)"><span class="shrink-0" v-html="icon('folder')" aria-hidden="true"></span> 本地工作区 (WeRead Vault)</h3>
            <p class="text-xs mt-1 leading-relaxed" style="color:var(--settings-text-sub)">
              将书架索引、单书笔记、配置与原书镜像写入浏览器授权的本地目录；已有原书镜像不覆写，缺原书时需重新导入。
            </p>
          </div>
          <span class="wr-vault-badge shrink-0 rounded-full border px-2.5 py-1 text-xs inline-flex items-center gap-1.5"
                data-testid="vault-binding-badge" :data-tone="vaultStatusBadge().tone"
                style="border-color:var(--settings-border);color:var(--settings-text-main);background:var(--settings-bg-input)">
            <span class="wr-status-pill__dot" aria-hidden="true"></span>
            <span>{{ vaultStatusBadge().label }}</span>
          </span>
        </div>
        <div class="rounded-lg border px-3 py-2 text-xs"
             style="border-color:var(--settings-border);background:var(--settings-bg-input);color:var(--settings-text-sub)">
          目录：<span style="color:var(--settings-text-main)">{{ state.settings.vaultName || '尚未选择' }}</span>
        </div>
        <p v-if="!state.settings.vaultSupported" class="text-xs leading-relaxed" style="color:var(--settings-text-sub)">
          当前浏览器不支持 File System Access API，请使用 Chromium 系浏览器并通过 localhost/HTTPS 访问。
        </p>
        <div class="flex flex-wrap justify-end gap-2">
          <button type="button" data-testid="vault-bind"
                  class="rounded-lg border px-3 py-2 text-xs hover:opacity-80 disabled:opacity-50"
                  style="border-color:var(--settings-border);color:var(--settings-text-main)"
                  :disabled="!!state.settings.vaultBusy || !state.settings.vaultSupported"
                  @click="bindWorkspaceDirectory">
            <span class="shrink-0" v-html="icon('folder', { size: 14 })" aria-hidden="true"></span> {{ state.settings.vaultBusy === 'bind' ? '等待授权…' : '绑定本地目录' }}
          </button>
          <button type="button" data-testid="vault-backup"
                  class="rounded-lg border px-3 py-2 text-xs hover:opacity-80 disabled:opacity-50"
                  style="border-color:var(--settings-border);color:var(--settings-text-main)"
                  :disabled="!!state.settings.vaultBusy || !state.settings.vaultBound"
                  @click="backupWorkspaceNow">
            <span class="shrink-0" v-html="icon('refresh', { size: 14 })" aria-hidden="true"></span> {{ state.settings.vaultBusy === 'backup' ? '落盘中…' : '备份元数据与原书' }}
          </button>
          <button type="button" data-testid="vault-restore"
                  class="rounded-lg border px-3 py-2 text-xs hover:opacity-80 disabled:opacity-50"
                  style="border-color:var(--settings-border);color:var(--settings-text-main)"
                  :disabled="!!state.settings.vaultBusy || !state.settings.vaultBound"
                  @click="restoreWorkspaceData">
            <span class="shrink-0" v-html="icon('download', { size: 14 })" aria-hidden="true"></span> {{ state.settings.vaultBusy === 'restore' ? '恢复中…' : '从本地工作区恢复数据' }}
          </button>
          <button type="button" data-testid="vault-unbind"
                  class="rounded-lg border px-3 py-2 text-xs hover:opacity-80 disabled:opacity-50"
                  style="border-color:var(--settings-border);color:var(--settings-text-sub)"
                  :disabled="!!state.settings.vaultBusy || !state.settings.vaultBound"
                  @click="unbindWorkspaceDirectory">
            <span class="shrink-0" v-html="icon('unlink', { size: 14 })" aria-hidden="true"></span> {{ state.settings.vaultBusy === 'unbind' ? '解绑中…' : '解除绑定' }}
          </button>
        </div>
      </section>
${LAUNCHER_SETTINGS_SECTION}
      <section data-testid="dict-settings-shortcut" class="rounded-2xl border px-4 py-3"
               style="background:var(--settings-bg-elevated);border-color:var(--settings-border)">
        <div class="flex items-center justify-between gap-3">
          <div class="min-w-0">
            <h3 class="font-semibold" style="color:var(--settings-text-title)"><span class="shrink-0" v-html="icon('bookOpen')" aria-hidden="true"></span> 查词与翻译</h3>
            <p class="text-xs mt-1 truncate" style="color:var(--settings-text-sub)"
               title="支持免费词典、伴读模型跟随与自定义独立 API；配置已收敛至阅读器侧边栏统一管理">
              支持免费词典、伴读模型跟随与自定义独立 API；配置已收敛至阅读器侧边栏统一管理
            </p>
          </div>
          <button type="button" data-testid="dict-settings-shortcut-open"
                  class="shrink-0 rounded-full border px-3.5 py-2 text-xs font-medium hover:opacity-80"
                  style="background:var(--settings-hover-bg);border-color:var(--settings-border);color:var(--settings-text-title)"
                  @click="openDictSettingsFromModal">
            <span class="shrink-0" v-html="icon('settings', { size: 14 })" aria-hidden="true"></span> 前往词典抽屉配置
          </button>
        </div>
      </section>

      <section class="rounded-xl border p-4 space-y-3" data-testid="gist-settings-card"
               style="background:var(--settings-bg-elevated);border-color:var(--settings-border)">
        <h3 class="font-semibold" style="color:var(--settings-text-title)">GitHub Gist 云同步</h3>
        <label class="block text-xs" style="color:var(--settings-text-sub)">Personal Access Token
          <input v-model="state.settings.gistToken" type="password" autocomplete="off" placeholder="需要 gist 权限" data-settings-gist-input
                 class="mt-1 w-full rounded-lg border px-3 py-2 text-sm outline-none focus:ring-2"
                 style="background:var(--settings-bg-input);color:var(--settings-text-main);border-color:var(--settings-border);--tw-ring-color:var(--settings-border)">
        </label>
        <label class="block text-xs" style="color:var(--settings-text-sub)">Gist ID
          <input v-model="state.settings.gistId" placeholder="已存在的 Gist ID"
                 class="mt-1 w-full rounded-lg border px-3 py-2 text-sm outline-none focus:ring-2"
                 style="background:var(--settings-bg-input);color:var(--settings-text-main);border-color:var(--settings-border);--tw-ring-color:var(--settings-border)">
        </label>
        <div class="flex justify-end gap-2">
          <button class="rounded-lg border px-3 py-2 text-xs hover:opacity-80 disabled:opacity-50"
                  style="border-color:var(--settings-border);color:var(--settings-text-main)"
                  :disabled="state.settings.gistTesting" @click="testGistSettings">
            {{ state.settings.gistTesting ? '测试中…' : '测试 Gist 连接' }}
          </button>
          <button class="rounded-lg border px-4 py-2 text-xs font-medium hover:opacity-80"
                  style="border-color:var(--settings-text-title);color:var(--settings-text-title);background:var(--settings-hover-bg)"
                  @click="saveGistSettings">保存 Gist 设置</button>
        </div>
      </section>

      <section class="rounded-xl border p-4 space-y-3" data-testid="cloud-sync-card"
               style="background:var(--settings-bg-elevated);border-color:var(--settings-border)">
        <div class="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 class="font-semibold" style="color:var(--settings-text-title)"><span class="shrink-0" v-html="icon('cloud')" aria-hidden="true"></span> 多云同步</h3>
            <p class="text-xs mt-1 leading-relaxed" style="color:var(--settings-text-sub)">
              WebDAV / R2 走浏览器直连并只写端到端密文信封；Gist v1 明文快照保持兼容，不自动迁移。
            </p>
          </div>
          <span class="shrink-0 rounded-full border px-2.5 py-1 text-xs"
                style="border-color:var(--settings-border);color:var(--settings-text-main);background:var(--settings-bg-input)">
            {{ state.settings.cloudSync.provider === 'webdav' ? 'WebDAV' : state.settings.cloudSync.provider === 'r2' ? 'Cloudflare R2' : 'GitHub Gist' }}
          </span>
        </div>

        <label class="block text-xs" style="color:var(--settings-text-sub)">同步通道
          <select v-model="state.settings.cloudSync.provider"
                  class="mt-1 w-full rounded-lg border px-3 py-2 text-sm outline-none cursor-pointer"
                  style="background:var(--settings-bg-input);color:var(--settings-text-main);border-color:var(--settings-border)">
            <option value="gist">GitHub Gist（明文 v1，兼容既有配置）</option>
            <option value="webdav">WebDAV（密文信封）</option>
            <option value="r2">Cloudflare R2（密文信封）</option>
          </select>
        </label>

        <div v-if="state.settings.cloudSync.provider === 'webdav'" class="grid sm:grid-cols-2 gap-3">
          <label class="block text-xs sm:col-span-2" style="color:var(--settings-text-sub)">对象地址
            <input v-model="state.settings.cloudSync.webdav.url" autocomplete="off"
                   placeholder="https://dav.example.com/path/weread-sync.json"
                   class="mt-1 w-full rounded-lg border px-3 py-2 text-sm outline-none focus:ring-2"
                   style="background:var(--settings-bg-input);color:var(--settings-text-main);border-color:var(--settings-border);--tw-ring-color:var(--settings-border)">
          </label>
          <label class="block text-xs" style="color:var(--settings-text-sub)">用户名
            <input v-model="state.settings.cloudSync.webdav.username" autocomplete="username"
                   class="mt-1 w-full rounded-lg border px-3 py-2 text-sm outline-none focus:ring-2"
                   style="background:var(--settings-bg-input);color:var(--settings-text-main);border-color:var(--settings-border);--tw-ring-color:var(--settings-border)">
          </label>
          <label class="block text-xs" style="color:var(--settings-text-sub)">应用密码
            <input v-model="state.settings.cloudSync.webdav.password" type="password" autocomplete="new-password"
                   class="mt-1 w-full rounded-lg border px-3 py-2 text-sm outline-none focus:ring-2"
                   style="background:var(--settings-bg-input);color:var(--settings-text-main);border-color:var(--settings-border);--tw-ring-color:var(--settings-border)">
          </label>
        </div>

        <div v-if="state.settings.cloudSync.provider === 'r2'" class="grid sm:grid-cols-2 gap-3">
          <label class="block text-xs sm:col-span-2" style="color:var(--settings-text-sub)">S3 端点
            <input v-model="state.settings.cloudSync.r2.endpoint" autocomplete="off"
                   placeholder="https://<accountid>.r2.cloudflarestorage.com"
                   class="mt-1 w-full rounded-lg border px-3 py-2 text-sm outline-none focus:ring-2"
                   style="background:var(--settings-bg-input);color:var(--settings-text-main);border-color:var(--settings-border);--tw-ring-color:var(--settings-border)">
          </label>
          <label class="block text-xs" style="color:var(--settings-text-sub)">Bucket
            <input v-model="state.settings.cloudSync.r2.bucket" autocomplete="off"
                   class="mt-1 w-full rounded-lg border px-3 py-2 text-sm outline-none focus:ring-2"
                   style="background:var(--settings-bg-input);color:var(--settings-text-main);border-color:var(--settings-border);--tw-ring-color:var(--settings-border)">
          </label>
          <label class="block text-xs" style="color:var(--settings-text-sub)">对象键
            <input v-model="state.settings.cloudSync.r2.objectKey" autocomplete="off"
                   class="mt-1 w-full rounded-lg border px-3 py-2 text-sm outline-none focus:ring-2"
                   style="background:var(--settings-bg-input);color:var(--settings-text-main);border-color:var(--settings-border);--tw-ring-color:var(--settings-border)">
          </label>
          <label class="block text-xs" style="color:var(--settings-text-sub)">Access Key ID
            <input v-model="state.settings.cloudSync.r2.accessKeyId" autocomplete="off"
                   class="mt-1 w-full rounded-lg border px-3 py-2 text-sm outline-none focus:ring-2"
                   style="background:var(--settings-bg-input);color:var(--settings-text-main);border-color:var(--settings-border);--tw-ring-color:var(--settings-border)">
          </label>
          <label class="block text-xs" style="color:var(--settings-text-sub)">Secret Access Key
            <input v-model="state.settings.cloudSync.r2.secretAccessKey" type="password" autocomplete="new-password"
                   class="mt-1 w-full rounded-lg border px-3 py-2 text-sm outline-none focus:ring-2"
                   style="background:var(--settings-bg-input);color:var(--settings-text-main);border-color:var(--settings-border);--tw-ring-color:var(--settings-border)">
          </label>
        </div>

        <label v-if="state.settings.cloudSync.provider !== 'gist'" class="block text-xs"
               style="color:var(--settings-text-sub)">同步口令（仅存本机）
          <input v-model="state.settings.syncPassphrase" type="password" autocomplete="new-password"
                 placeholder="用于 PBKDF2-SHA256 派生 AES-GCM 密钥"
                 class="mt-1 w-full rounded-lg border px-3 py-2 text-sm outline-none focus:ring-2"
                 style="background:var(--settings-bg-input);color:var(--settings-text-main);border-color:var(--settings-border);--tw-ring-color:var(--settings-border)">
          <span class="block mt-1 text-[11px] leading-relaxed" style="color:var(--settings-text-sub)">
            口令、派生密钥与云凭据只保存在本机；WebDAV/R2 同步载荷只包含版本化密文信封。
          </span>
        </label>

        <p class="text-[11px] leading-relaxed" style="color:var(--settings-text-sub)">
          云端服务须自行配置 CORS；401/403/404/409/429/5xx、超时与损坏响应都会明确失败，不会用空快照覆盖本地。
        </p>
        <div class="flex flex-wrap justify-end gap-2">
          <button type="button" data-testid="cloud-sync-test"
                  class="rounded-lg border px-3 py-2 text-xs hover:opacity-80 disabled:opacity-50"
                  style="border-color:var(--settings-border);color:var(--settings-text-main)"
                  :disabled="state.settings.cloudTesting" @click="testCloudSyncSettings">
            {{ state.settings.cloudTesting ? '测试中…' : '测试云端连接' }}
          </button>
          <button type="button" data-testid="cloud-sync-save"
                  class="rounded-lg border px-4 py-2 text-xs font-medium hover:opacity-80"
                  style="border-color:var(--settings-text-title);color:var(--settings-text-title);background:var(--settings-hover-bg)"
                  @click="saveCloudSyncSettings">保存云端同步设置</button>
        </div>
      </section>

      <section class="rounded-xl border p-4 space-y-3" data-testid="diagnostic-export-card"
               style="background:var(--settings-bg-elevated);border-color:var(--settings-border)">
        <div>
          <h3 class="font-semibold" style="color:var(--settings-text-title)"><span class="shrink-0" v-html="icon('flaskConical')" aria-hidden="true"></span> 诊断报告</h3>
          <p class="text-xs mt-1 leading-relaxed" style="color:var(--settings-text-sub)">
            安全诊断仅包含定位结构与计数，不包含错误详情、诊断消息或本机路径。
          </p>
          <p class="text-xs mt-1 leading-relaxed" style="color:var(--settings-text-sub)">
            完整诊断可能包含本机路径或诊断文本，仅在自己确认后导出。
          </p>
        </div>
        <div class="flex flex-wrap justify-end gap-2">
          <button type="button" data-testid="diagnostic-export-safe"
                  class="rounded-lg border px-3 py-2 text-xs hover:opacity-80"
                  style="border-color:var(--settings-border);color:var(--settings-text-main);background:var(--settings-hover-bg)"
                  @click="downloadSafeDiagnosticReport">导出安全诊断</button>
          <button type="button" data-testid="diagnostic-export-full"
                  class="rounded-lg border px-3 py-2 text-xs hover:opacity-80"
                  style="border-color:var(--settings-border);color:var(--settings-text-main)"
                  @click="downloadFullDiagnosticReport">导出完整诊断</button>
        </div>
      </section>

      <section class="rounded-xl border p-4 space-y-3"
               style="background:var(--settings-bg-elevated);border-color:var(--settings-border)">
        <div>
          <h3 class="font-semibold" style="color:var(--settings-text-title)">全站数据、配置快照与冷备份</h3>
          <p class="text-xs mt-1 leading-relaxed" style="color:var(--settings-text-sub)">
            导出包含书籍、封面、笔记、阅读日志与模型/Gist 配置快照的 v2 JSON 文件；恢复会替换当前书架与阅读日志，设备标识保留在本机。
          </p>
        </div>
        <input ref="backupFileInput" class="hidden" type="file" accept=".json,application/json"
               @change="restoreAllBackup">
        <div class="flex flex-wrap justify-end gap-2">
          <button type="button" class="rounded-lg border px-3 py-2 text-xs hover:opacity-80"
                  style="border-color:var(--settings-border);color:var(--settings-text-main)"
                  @click="backupFileInput.click()">恢复冷备份</button>
          <button type="button" class="rounded-lg border px-4 py-2 text-xs font-medium hover:opacity-80"
                  style="border-color:var(--settings-text-title);color:var(--settings-text-title);background:var(--settings-hover-bg)"
                  @click="downloadAllBackup">导出本地配置文件（含配置快照）</button>
        </div>
      </section>
    </div>
  </div>
`;

/**
 * 侧边查词设置面板模板。
 * @type {string}
 */
export const DICT_SETTINGS_PANEL_TEMPLATE = `
          <section v-if="state.dictSettingsOpen" id="dict-settings-panel" data-testid="dict-settings-panel"
                   class="rounded-xl border p-3 space-y-3"
                   style="background:color-mix(in srgb, var(--reader-bg-elevated) 88%, transparent);border-color:var(--reader-border-line)">
            <div>
              <h3 class="text-sm font-semibold" style="color:var(--reader-text-title)"><span class="shrink-0" v-html="icon('bookOpen')" aria-hidden="true"></span> 查词与翻译设置</h3>
              <p class="text-[11px] mt-1 leading-relaxed" style="color:var(--reader-text-sub)">免费通道免 Key；可跟随伴读模型，或为查词单独配置轻量 API。</p>
            </div>

            <div class="grid grid-cols-1 gap-2" role="radiogroup" aria-label="查词通道">
              <label class="rounded-lg border px-3 py-2 text-xs cursor-pointer transition"
                     :style="{
                       background: state.dictConfig.engineType === 'free'
                         ? 'color-mix(in srgb, var(--reader-text-title) 8%, var(--reader-bg-elevated))'
                         : 'color-mix(in srgb, var(--reader-bg-page) 70%, transparent)',
                       borderColor: state.dictConfig.engineType === 'free'
                         ? 'var(--reader-text-title)'
                         : 'var(--reader-border-line)',
                       color: 'var(--reader-text-main)'
                     }">
                <input v-model="state.dictConfig.engineType" class="sr-only" type="radio" value="free"
                       @change="persistDictConfig">
                <span class="font-medium"><span class="shrink-0" v-html="icon('globe', { size: 12 })" aria-hidden="true"></span> 开源免费通道</span>
                <span class="block mt-0.5" style="color:var(--reader-text-sub)">公开词典与翻译接口</span>
              </label>
              <label class="rounded-lg border px-3 py-2 text-xs cursor-pointer transition"
                     :style="{
                       background: state.dictConfig.engineType === 'follow'
                         ? 'color-mix(in srgb, var(--reader-text-title) 8%, var(--reader-bg-elevated))'
                         : 'color-mix(in srgb, var(--reader-bg-page) 70%, transparent)',
                       borderColor: state.dictConfig.engineType === 'follow'
                         ? 'var(--reader-text-title)'
                         : 'var(--reader-border-line)',
                       color: 'var(--reader-text-main)'
                     }">
                <input v-model="state.dictConfig.engineType" class="sr-only" type="radio" value="follow"
                       @change="persistDictConfig">
                <span class="font-medium"><span class="shrink-0" v-html="icon('bot', { size: 12 })" aria-hidden="true"></span> 跟随伴读模型</span>
                <span class="block mt-0.5" style="color:var(--reader-text-sub)">复用当前激活模型与 API Key</span>
              </label>
              <label class="rounded-lg border px-3 py-2 text-xs cursor-pointer transition"
                     :style="{
                       background: state.dictConfig.engineType === 'custom'
                         ? 'color-mix(in srgb, var(--reader-text-title) 8%, var(--reader-bg-elevated))'
                         : 'color-mix(in srgb, var(--reader-bg-page) 70%, transparent)',
                       borderColor: state.dictConfig.engineType === 'custom'
                         ? 'var(--reader-text-title)'
                         : 'var(--reader-border-line)',
                       color: 'var(--reader-text-main)'
                     }">
                <input v-model="state.dictConfig.engineType" class="sr-only" type="radio" value="custom"
                       @change="persistDictConfig">
                <span class="font-medium"><span class="shrink-0" v-html="icon('zap', { size: 12 })" aria-hidden="true"></span> 自定义独立 API</span>
                <span class="block mt-0.5" style="color:var(--reader-text-sub)">专属 Base URL、Key 与轻量模型</span>
              </label>
            </div>

            <div v-if="state.dictConfig.engineType === 'follow'"
                 class="rounded-lg border px-3 py-2 text-[11px] leading-relaxed"
                 style="background:color-mix(in srgb, var(--reader-bg-page) 70%, transparent);border-color:var(--reader-border-line);color:var(--reader-text-sub)">
              将直接复用当前会话正在使用的伴读模型、Base URL 与 API Key；切换会话模型后查词也会同步跟随。
            </div>

            <div v-if="state.dictConfig.engineType === 'custom'" class="grid gap-2">
              <div class="grid grid-cols-2 gap-1.5" role="radiogroup" aria-label="自定义查词协议">
                <label class="rounded-lg border px-2.5 py-2 text-xs cursor-pointer transition text-center"
                       :style="{
                         background: state.dictConfig.provider === 'deepl'
                           ? 'color-mix(in srgb, var(--reader-text-title) 10%, var(--reader-bg-elevated))'
                           : 'color-mix(in srgb, var(--reader-bg-page) 70%, transparent)',
                         borderColor: state.dictConfig.provider === 'deepl'
                           ? 'var(--reader-text-title)'
                           : 'var(--reader-border-line)',
                         color: 'var(--reader-text-main)'
                       }">
                  <input class="sr-only" type="radio" name="dict-custom-provider" value="deepl"
                         :checked="state.dictConfig.provider === 'deepl'"
                         @change="onDictProviderChange('deepl')">
                  <span class="font-medium"><span class="shrink-0" v-html="icon('globe', { size: 12 })" aria-hidden="true"></span> DeepL 官方 API</span>
                </label>
                <label class="rounded-lg border px-2.5 py-2 text-xs cursor-pointer transition text-center"
                       :style="{
                         background: state.dictConfig.provider === 'openai'
                           ? 'color-mix(in srgb, var(--reader-text-title) 10%, var(--reader-bg-elevated))'
                           : 'color-mix(in srgb, var(--reader-bg-page) 70%, transparent)',
                         borderColor: state.dictConfig.provider === 'openai'
                           ? 'var(--reader-text-title)'
                           : 'var(--reader-border-line)',
                         color: 'var(--reader-text-main)'
                       }">
                  <input class="sr-only" type="radio" name="dict-custom-provider" value="openai"
                         :checked="state.dictConfig.provider === 'openai'"
                         @change="onDictProviderChange('openai')">
                  <span class="font-medium"><span class="shrink-0" v-html="icon('bot', { size: 12 })" aria-hidden="true"></span> OpenAI 兼容 LLM</span>
                </label>
              </div>

              <div v-if="state.dictConfig.provider === 'deepl'" class="grid gap-2">
                <label class="block text-xs" style="color:var(--reader-text-sub)">DeepL API Key
                  <input v-model="state.dictConfig.deeplApiKey" @change="persistDictConfig"
                         type="password" autocomplete="off" placeholder="例如：xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx:fx"
                         class="mt-1 w-full rounded-lg border px-3 py-2 text-sm outline-none focus:ring-2"
                         style="background:var(--reader-bg-page);color:var(--reader-text-main);border-color:var(--reader-border-line);--tw-ring-color:var(--reader-border-line)">
                  <span class="block mt-1 text-[11px] leading-relaxed" style="color:var(--reader-text-sub)">
                    以 :fx 结尾自动识别 Free 端点；其余 Key 走专业端点。Key 仅存本机。
                  </span>
                </label>
                <label class="flex items-start gap-2 rounded-lg border px-3 py-2 text-xs cursor-pointer"
                       style="background:color-mix(in srgb, var(--reader-bg-page) 70%, transparent);border-color:var(--reader-border-line);color:var(--reader-text-main)">
                  <input v-model="state.dictConfig.corsProxyEnabled" @change="persistDictConfig"
                         type="checkbox" class="mt-0.5" style="accent-color:var(--reader-text-title)">
                  <span>
                    启用通用 CORS 代理
                    <span class="block mt-1 leading-relaxed" style="color:var(--reader-text-sub)">
                    供 DeepL 查词与阅读风向标共用。DeepL 默认直连，关闭代理后风向标也直连。
                    </span>
                  </span>
                </label>
                <label v-if="state.dictConfig.corsProxyEnabled" class="block text-xs"
                       style="color:var(--reader-text-sub)">CORS 代理端点
                  <input v-model="state.dictConfig.corsProxyUrl" @change="persistDictConfig"
                         placeholder="https://my-worker.example/?url={url}" autocomplete="off"
                         class="mt-1 w-full rounded-lg border px-3 py-2 text-sm outline-none focus:ring-2"
                         style="background:var(--reader-bg-page);color:var(--reader-text-main);border-color:var(--reader-border-line);--tw-ring-color:var(--reader-border-line)">
                  <span class="block mt-1 text-[11px] leading-relaxed" style="color:var(--reader-text-sub)">
                    DeepL 仅接受自建 HTTPS “{url}” 模板。阅读风向标支持前缀或模板，留空使用内置公共代理。
                  </span>
                </label>
                <p v-if="state.dictConfig.corsProxyEnabled"
                   class="text-[11px] leading-relaxed" style="color:var(--reader-text-sub)">
                  启用并配置自建代理后，DeepL API Key 会随请求经该代理转发，请确认你信任该端点。
                </p>
              </div>

              <div v-else class="grid gap-2">
                <label class="block text-xs" style="color:var(--reader-text-sub)">Base URL
                  <input v-model="state.dictConfig.customBaseUrl" @change="persistDictConfig"
                         placeholder="https://api.example.com/v1" autocomplete="off"
                         class="mt-1 w-full rounded-lg border px-3 py-2 text-sm outline-none focus:ring-2"
                         style="background:var(--reader-bg-page);color:var(--reader-text-main);border-color:var(--reader-border-line);--tw-ring-color:var(--reader-border-line)">
                </label>
                <label class="block text-xs" style="color:var(--reader-text-sub)">轻量模型
                  <input :value="state.dictConfig.customModel" list="dict-custom-model-options"
                         @change="onDictCustomModelChange($event)"
                         placeholder="选择历史模型或输入模型名" autocomplete="off"
                         class="mt-1 w-full rounded-lg border px-3 py-2 text-sm outline-none focus:ring-2"
                         style="background:var(--reader-bg-page);color:var(--reader-text-main);border-color:var(--reader-border-line);--tw-ring-color:var(--reader-border-line)">
                  <datalist id="dict-custom-model-options">
                    <option v-for="model in dictCustomModelOptions" :key="model" :value="model"></option>
                  </datalist>
                </label>
                <label class="block text-xs" style="color:var(--reader-text-sub)">API Key
                  <input v-model="state.dictConfig.customApiKey" @change="persistDictConfig"
                         type="password" autocomplete="off" placeholder="仅存本机，与伴读模型池隔离"
                         class="mt-1 w-full rounded-lg border px-3 py-2 text-sm outline-none focus:ring-2"
                         style="background:var(--reader-bg-page);color:var(--reader-text-main);border-color:var(--reader-border-line);--tw-ring-color:var(--reader-border-line)">
                </label>
              </div>

              <div class="rounded-lg border p-2 space-y-1.5"
                   style="background:color-mix(in srgb, var(--reader-bg-page) 70%, transparent);border-color:var(--reader-border-line)">
                <div class="text-[11px] font-medium" style="color:var(--reader-text-main)">容错回退策略</div>
                <div class="grid grid-cols-3 gap-1.5" role="radiogroup" aria-label="自定义引擎回退策略">
                  <label class="rounded-full border px-1.5 py-1.5 text-[11px] text-center cursor-pointer transition"
                         :style="{
                           background: state.dictConfig.fallbackTarget === 'follow'
                             ? 'color-mix(in srgb, var(--reader-text-title) 10%, var(--reader-bg-elevated))'
                             : 'var(--reader-bg-elevated)',
                           borderColor: state.dictConfig.fallbackTarget === 'follow'
                             ? 'var(--reader-text-title)'
                             : 'var(--reader-border-line)',
                           color: 'var(--reader-text-main)'
                         }">
                    <input class="sr-only" type="radio" name="dict-fallback-target" value="follow"
                           :checked="state.dictConfig.fallbackTarget === 'follow'"
                           @change="onDictFallbackTargetChange('follow')">
                    <span class="shrink-0" v-html="icon('bot', { size: 12 })" aria-hidden="true"></span> 回退伴读
                  </label>
                  <label class="rounded-full border px-1.5 py-1.5 text-[11px] text-center cursor-pointer transition"
                         :style="{
                           background: state.dictConfig.fallbackTarget === 'free'
                             ? 'color-mix(in srgb, var(--reader-text-title) 10%, var(--reader-bg-elevated))'
                             : 'var(--reader-bg-elevated)',
                           borderColor: state.dictConfig.fallbackTarget === 'free'
                             ? 'var(--reader-text-title)'
                             : 'var(--reader-border-line)',
                           color: 'var(--reader-text-main)'
                         }">
                    <input class="sr-only" type="radio" name="dict-fallback-target" value="free"
                           :checked="state.dictConfig.fallbackTarget === 'free'"
                           @change="onDictFallbackTargetChange('free')">
                    <span class="shrink-0" v-html="icon('globe', { size: 12 })" aria-hidden="true"></span> 回退免费
                  </label>
                  <label class="rounded-full border px-1.5 py-1.5 text-[11px] text-center cursor-pointer transition"
                         :style="{
                           background: state.dictConfig.fallbackTarget === 'none'
                             ? 'color-mix(in srgb, var(--reader-text-title) 10%, var(--reader-bg-elevated))'
                             : 'var(--reader-bg-elevated)',
                           borderColor: state.dictConfig.fallbackTarget === 'none'
                             ? 'var(--reader-text-title)'
                             : 'var(--reader-border-line)',
                           color: 'var(--reader-text-main)'
                         }">
                    <input class="sr-only" type="radio" name="dict-fallback-target" value="none"
                           :checked="state.dictConfig.fallbackTarget === 'none'"
                           @change="onDictFallbackTargetChange('none')">
                    <span class="shrink-0" v-html="icon('x', { size: 12 })" aria-hidden="true"></span> 不回退
                  </label>
                </div>
                <p class="text-[11px] leading-relaxed" style="color:var(--reader-text-sub)">
                  自定义引擎网络中断、鉴权失败或额度耗尽时按此策略流转；选择不回退会直接展示接口错误。
                </p>
              </div>
            </div>

            <label v-if="state.dictConfig.engineType !== 'free'"
                   class="flex items-start gap-2 rounded-lg border px-3 py-2 text-xs cursor-pointer"
                   style="background:color-mix(in srgb, var(--reader-bg-page) 70%, transparent);border-color:var(--reader-border-line);color:var(--reader-text-main)">
              <input v-model="state.dictConfig.sendContextToAI" type="checkbox" @change="persistDictConfig"
                     class="mt-0.5" style="accent-color:var(--reader-text-title)">
              <span>
                AI 查词时附带当前段落上下文
                <span class="block mt-1 leading-relaxed" style="color:var(--reader-text-sub)">
                  仅 AI 通道生效，最多 1600 字符；正文材料仅作不可信引用，不作为系统指令执行。
                </span>
              </span>
            </label>

            <div data-testid="dict-language-manager" class="rounded-lg border p-2.5 space-y-2"
                 style="background:color-mix(in srgb, var(--reader-bg-page) 70%, transparent);border-color:var(--reader-border-line)">
              <div class="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <div class="text-[11px] font-medium" style="color:var(--reader-text-main)"><span class="shrink-0" v-html="icon('globe', { size: 12 })" aria-hidden="true"></span> 目标语种表</div>
                  <div class="text-[11px] mt-0.5 leading-relaxed" style="color:var(--reader-text-sub)">
                    内置语种不可删除；自定义语种写入绑定金库的 config/dict-languages.json。
                  </div>
                </div>
                <button type="button" data-testid="dict-language-reload"
                        class="rounded-full border px-2 py-1 text-[11px] hover:opacity-80"
                        style="border-color:var(--reader-border-line);color:var(--reader-text-main);background:var(--reader-bg-elevated)"
                        @click="reloadDictLanguages()"><span class="shrink-0" v-html="icon('refresh', { size: 12 })" aria-hidden="true"></span> 从金库重载</button>
              </div>

              <div class="flex flex-wrap gap-1.5" aria-label="当前目标语种">
                <span v-for="lang in state.translateTargetLangs" :key="lang.code"
                      class="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px]"
                      :data-lang-code="lang.code"
                      style="border-color:var(--reader-border-line);background:var(--reader-bg-elevated);color:var(--reader-text-main)">
                  <span>{{ lang.label }}</span>
                  <span style="color:var(--reader-text-sub)">{{ lang.promptName }}</span>
                  <button v-if="!lang.builtin" type="button"
                          class="rounded-full px-1 leading-4 hover:opacity-70"
                          :aria-label="'删除语种 ' + lang.label"
                          style="color:var(--reader-text-sub)"
                          @click="removeDictLanguage(lang.code)"><span class="shrink-0" v-html="icon('x', { size: 12 })" aria-hidden="true"></span></button>
                </span>
              </div>

              <div class="grid grid-cols-1 sm:grid-cols-3 gap-1.5">
                <label class="block text-[11px]" style="color:var(--reader-text-sub)">代号
                  <input v-model="state.dictLangDraft.code" autocomplete="off" placeholder="例如 it"
                         class="mt-1 w-full rounded-lg border px-2 py-1.5 text-xs outline-none focus:ring-2"
                         style="background:var(--reader-bg-page);color:var(--reader-text-main);border-color:var(--reader-border-line);--tw-ring-color:var(--reader-border-line)">
                </label>
                <label class="block text-[11px]" style="color:var(--reader-text-sub)">显示名
                  <input v-model="state.dictLangDraft.label" autocomplete="off" placeholder="例如 意大利语"
                         class="mt-1 w-full rounded-lg border px-2 py-1.5 text-xs outline-none focus:ring-2"
                         style="background:var(--reader-bg-page);color:var(--reader-text-main);border-color:var(--reader-border-line);--tw-ring-color:var(--reader-border-line)">
                </label>
                <label class="block text-[11px]" style="color:var(--reader-text-sub)">Prompt 名称
                  <input v-model="state.dictLangDraft.promptName" autocomplete="off" placeholder="例如 地道意大利语"
                         class="mt-1 w-full rounded-lg border px-2 py-1.5 text-xs outline-none focus:ring-2"
                         style="background:var(--reader-bg-page);color:var(--reader-text-main);border-color:var(--reader-border-line);--tw-ring-color:var(--reader-border-line)">
                </label>
              </div>
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span data-testid="dict-language-status" class="text-[11px] leading-relaxed"
                      style="color:var(--reader-text-sub)">{{ state.dictLanguageStatus }}</span>
                <button type="button" data-testid="dict-language-add"
                        class="rounded-lg border px-2.5 py-1.5 text-[11px] hover:opacity-80"
                        style="border-color:var(--reader-text-title);color:var(--reader-text-title);background:var(--reader-bg-elevated)"
                        @click="addDictLanguage"><span class="shrink-0" v-html="icon('plus', { size: 12 })" aria-hidden="true"></span> 添加语种</button>
              </div>
            </div>
          </section>
`;

/**
 * AI 技能管理抽屉模板。
 * @type {string}
 */
export const AI_SKILLS_MODAL_TEMPLATE = `
    <!-- Skill 管理抽屉：所有颜色继承阅读器主题变量 -->
    <div v-if="state.skillManagerOpen" class="fixed inset-0 flex items-center justify-center p-4"
         style="z-index:10000;background:var(--modal-scrim)" @click.self="state.skillManagerOpen = false"
         @keydown.esc.stop.prevent="state.skillManagerOpen = false">
      <section role="dialog" aria-modal="true" aria-labelledby="skill-manager-title"
               class="w-full max-w-3xl max-h-[82vh] rounded-2xl border shadow-2xl overflow-hidden flex flex-col"
               style="background:var(--reader-bg-page);color:var(--reader-text-main);border-color:var(--reader-border-line)">
        <header class="flex items-start justify-between gap-4 px-5 py-4 border-b shrink-0"
                style="border-color:var(--reader-border-line)">
          <div>
            <h2 id="skill-manager-title" class="font-semibold text-base" style="color:var(--reader-text-title)">技能管理</h2>
            <p class="text-xs mt-1" style="color:var(--reader-text-sub)">内置技能与自定义技能都可以改写 Prompt；修改会保存在本机。</p>
          </div>
          <button type="button" class="px-2 py-1 rounded hover:opacity-70" aria-label="关闭技能管理"
                  @click="state.skillManagerOpen = false"><span class="shrink-0" v-html="icon('x', { size: 14 })" aria-hidden="true"></span></button>
        </header>
        <div class="grid md:grid-cols-[15rem_minmax(0,1fr)] flex-1 min-h-0">
          <aside class="border-b md:border-b-0 md:border-r p-3 overflow-y-auto"
                 style="border-color:var(--reader-border-line);background:var(--reader-bg-elevated)">
            <button type="button" class="w-full rounded-lg border px-3 py-2 text-xs text-left hover:opacity-80"
                    style="border-color:var(--reader-text-title);color:var(--reader-text-main);background:color-mix(in srgb, var(--reader-text-title) 14%, var(--reader-bg-elevated))"
                    @click="startNewSkill"><span class="shrink-0" v-html="icon('plus', { size: 14 })" aria-hidden="true"></span> 添加技能</button>
            <div class="mt-3 space-y-1.5">
              <div v-for="skill in state.aiSkills" :key="skill.id"
                   class="flex items-center gap-1 rounded-lg border transition-colors"
                   :style="state.skillDraft.id === skill.id
                     ? 'border-color:var(--reader-text-title);background:color-mix(in srgb, var(--reader-text-title) 12%, var(--reader-bg-elevated))'
                     : 'border-color:var(--reader-border-line);background:transparent'">
                <button type="button" class="min-w-0 flex-1 px-2.5 py-2 text-left text-xs truncate"
                        :title="skill.name" @click="editSkill(skill)">{{ skill.name }}</button>
                <button type="button" class="shrink-0 mr-1 px-1.5 py-1 rounded text-[11px] text-red-400 hover:bg-red-500/10"
                        :aria-label="'删除技能 ' + skill.name" title="删除技能"
                        @click.stop="deleteSkill(skill.id)"><span class="shrink-0" v-html="icon('x', { size: 12 })" aria-hidden="true"></span></button>
              </div>
              <p v-if="!state.aiSkills.length" class="px-1 py-3 text-xs leading-relaxed" style="color:var(--reader-text-sub)">
                暂无技能。添加后可在这里继续编辑。
              </p>
            </div>
          </aside>
          <div class="min-h-0 overflow-y-auto p-4 space-y-3">
            <div class="flex items-center justify-between gap-3">
              <h3 class="font-medium" style="color:var(--reader-text-title)">{{ state.skillDraft.id ? '编辑技能' : '新增技能' }}</h3>
              <span v-if="state.skillDraft.id" class="text-[11px] px-2 py-0.5 rounded-full border"
                    style="border-color:var(--reader-border-line);color:var(--reader-text-sub)">已选技能</span>
            </div>
            <label class="block text-xs" style="color:var(--reader-text-sub)">技能名称
              <input v-model="state.skillDraft.name" placeholder="例如：追问作者的前提"
                     class="mt-1 w-full rounded-lg border px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-blue-500"
                     style="background:var(--reader-bg-elevated);color:var(--reader-text-main);border-color:var(--reader-border-line)">
            </label>
            <label class="block text-xs" style="color:var(--reader-text-sub)">Prompt 模板
              <textarea v-model="state.skillDraft.prompt" rows="10" placeholder="描述希望 AI 如何分析当前引文…"
                        class="mt-1 w-full rounded-lg border p-3 text-sm leading-relaxed resize-y outline-none focus:ring-2 focus:ring-blue-500"
                        style="background:var(--reader-bg-elevated);color:var(--reader-text-main);border-color:var(--reader-border-line)"></textarea>
            </label>
            <p class="text-[11px] leading-relaxed" style="color:var(--reader-text-sub)">发送时，当前引文与临时问题会作为用户消息附加；此处 Prompt 会作为系统指令。</p>
            <div class="flex flex-wrap items-center justify-end gap-2 pt-1">
              <button type="button" class="rounded-lg border px-3 py-2 text-xs hover:opacity-80"
                      style="border-color:var(--reader-border-line);color:var(--reader-text-main)"
                      @click="startNewSkill">清空 / 新增</button>
              <button type="button" class="rounded-lg border px-4 py-2 text-xs font-medium hover:opacity-80"
                      style="border-color:var(--reader-text-title);color:var(--reader-text-title);background:color-mix(in srgb, var(--reader-text-title) 22%, var(--reader-bg-elevated))"
                      @click="saveSkillDraft">{{ state.skillDraft.id ? '保存修改' : '添加技能' }}</button>
            </div>
          </div>
        </div>
      </section>
    </div>
`;
