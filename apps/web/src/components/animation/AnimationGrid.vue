<script setup lang="ts">
/**
 * 动画库侧栏（动画工作区左栏）。
 *
 * 职责：渲染扫描到的 FBX 动画卡片（分页 + 模糊搜索 + 封面懒加载），
 * 以及「新建动画 / 拼接动画」两类项目卡片的内联重命名、删除、封面刷新与入口跳转。
 *
 * v2 相关：拼接项目由 store 的 `stripsAnimations`（后端派生字段 kind === 'strips'）提供，
 * 单独渲染成「拼接动画」分区；卡片点击不是预览烘焙结果，而是回到拼接工作区重新编辑编排快照。
 * 其余逻辑（分页、搜索高亮、封面 IntersectionObserver、回收站预览）与拼接无关，
 * 仅保留原有说明，不再逐行注释。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import Icon from '../ui/Icon.vue';
import { useAnimationStore } from '@/stores/animation';
import type { NewAnimationProject } from '@/stores/animation';
import { useStripsStore } from '@/stores/strips';
import { useWorkspaceStore } from '@/stores/workspace';
import { highlightSegments } from '@/utils/fuzzy';
import type { AnimationFile } from '@/api/animation';
import { confirmAction } from '@/composables/useConfirm';

const store = useAnimationStore();
const stripsStore = useStripsStore();
const workspace = useWorkspaceStore();
const listRef = ref<HTMLDivElement | null>(null);
let observer: IntersectionObserver | null = null;

/** 只渲染当前页，因此观察器天然只给当前页生成封面 */
const files = computed(() => store.pagedFiles);

function setupObserver(): void {
  observer?.disconnect();
  if (!listRef.value) return;
  observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        // 动画库卡片是文件路径，新建动画卡片是 project:<id>（由 store 区分）
        const key = (entry.target as HTMLElement).dataset.path;
        if (key) store.requestCover(key);
      }
    },
    { root: listRef.value, rootMargin: '120px' },
  );
  for (const card of listRef.value.querySelectorAll('.anim-card')) observer.observe(card);
}

watch(files, () => {
  requestAnimationFrame(setupObserver);
});

// 新建动画的封面 key 会随「保存/新增/删除」变化（basePath → project:<id>），重新观察一遍
watch(
  () => store.newAnimations,
  () => {
    requestAnimationFrame(setupObserver);
  },
);

onMounted(() => {
  setupObserver();
  // 捕获阶段监听：点空白处 / 切到其它卡片时关闭标签弹层
  document.addEventListener('pointerdown', onDocumentPointerDown, true);
});

onBeforeUnmount(() => {
  observer?.disconnect();
  observer = null;
  document.removeEventListener('pointerdown', onDocumentPointerDown, true);
});

// ===== 动画标签：卡片标签行 + 单个动画的编辑弹层 =====

/** 弹层当前编辑的动画：key 为 FBX 绝对路径或 `project:<id>`，left/top 为视口坐标 */
interface TagEditorState {
  key: string;
  name: string;
  left: number;
  top: number;
}

const tagEditor = ref<TagEditorState | null>(null);
const tagDraft = ref('');
const tagInputRef = ref<HTMLInputElement | null>(null);

/**
 * 在卡片旁打开标签弹层。
 *
 * 定位策略：以卡片外框为锚点，弹层贴在卡片下方；
 * 下方空间不足时翻到卡片上方，左右都限制在视口内（弹层宽度 240px）。
 * 之所以用 fixed 定位而不是卡片内联编辑器：动画卡片只有约 108px 宽，
 * 内联输入框和标签几乎无法排布，独立弹层对三类卡片（原生 FBX / 新建 / 拼接）都能复用。
 */
function openTagEditor(event: MouseEvent, key: string, name: string): void {
  const trigger = event.currentTarget as HTMLElement | null;
  const card = (trigger?.closest('.anim-card') as HTMLElement | null) ?? trigger;
  const rect = card?.getBoundingClientRect();
  const width = 240;
  const height = 200;
  const left = rect ? Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)) : 8;
  const top = rect
    ? rect.bottom + 6 + height > window.innerHeight
      ? Math.max(8, rect.top - height - 6)
      : rect.bottom + 6
    : 8;
  tagEditor.value = { key, name, left, top };
  tagDraft.value = '';
  nextTick(() => tagInputRef.value?.focus());
}

function closeTagEditor(): void {
  tagEditor.value = null;
}

/** 回车提交：校验通过才清空输入框，失败时保留内容方便修改 */
function submitTag(): void {
  const editor = tagEditor.value;
  if (!editor) return;
  if (store.addTag(editor.key, tagDraft.value)) tagDraft.value = '';
}

function removeEditorTag(tag: string): void {
  const editor = tagEditor.value;
  if (!editor) return;
  store.removeTag(editor.key, tag);
}

/** 点击弹层之外关闭；弹层内部点击会因为 closest('.tag-popover') 命中而被忽略 */
function onDocumentPointerDown(event: PointerEvent): void {
  if (!tagEditor.value) return;
  const target = event.target as HTMLElement | null;
  if (target?.closest('.tag-popover')) return;
  tagEditor.value = null;
}

/** 卡片的标签数组：原生 FBX 用文件路径，项目用 project:<id> */
function fileTags(file: AnimationFile): string[] {
  return store.tagsOf(file.path);
}

function projectTags(project: NewAnimationProject): string[] {
  return store.tagsOf(store.projectTagKey(project.id));
}

function pick(file: AnimationFile): void {
  void store.select(file);
}

// ===== 新建动画：内联改名 =====
const renamingId = ref<string | null>(null);
const renameDraft = ref('');

/** 输入框挂载后立即聚焦并全选，减少一次点击 */
const renameInput = ref<HTMLInputElement | null>(null);

/**
 * 函数式 ref 在组件每次更新时都会被重新调用；这里缓存元素，
 * 只在输入框首次挂载时聚焦+全选，否则每输入一个字就会被重新全选。
 */
function focusRenameInput(el: unknown): void {
  const input = el instanceof HTMLInputElement ? el : null;
  if (renameInput.value === input) return;
  renameInput.value = input;
  if (!input) return;
  input.focus();
  input.select();
}

function startRename(project: NewAnimationProject): void {
  renamingId.value = project.id;
  renameDraft.value = project.name;
}

function cancelRename(): void {
  renamingId.value = null;
}

/** Enter / 失焦提交；重名或为空时保留输入框便于继续修改 */
async function commitRename(project: NewAnimationProject): Promise<void> {
  if (renamingId.value !== project.id) return;
  const name = renameDraft.value;
  renamingId.value = null;
  const ok = await store.renameNewAnimation(project.id, name);
  if (!ok) {
    renamingId.value = project.id;
    renameDraft.value = name;
  }
}

/** 只有新建动画允许删除；原有 FBX 卡片没有删除入口 */
async function removeProject(project: NewAnimationProject): Promise<void> {
  const detail = project.saved
    ? '已保存的项目会移入回收站，之后仍可恢复。'
    : '该动画尚未保存，移除后无法找回。';
  const ok = await confirmAction({
    title: project.saved ? '移入回收站' : '移除新建动画',
    message: `确定删除「${project.name}」？`,
    detail,
    confirmText: project.saved ? '移入回收站' : '移除',
  });
  if (!ok) return;
  store.deleteNewAnimation(project.id);
}

/** 卡片角标：新建 / 未保存 / 已保存 */
function projectStatus(project: NewAnimationProject): string {
  if (project.dirty) return project.saved ? '未保存' : '新建';
  return '已保存';
}

/** 已保存的拼接动画：回到拼接工作区继续修改 */
async function editComposition(project: NewAnimationProject): Promise<void> {
  // 先让拼接 store 把服务端保存的 composition 快照读出来并落成当前编排
  //（openComposition 内部会 await api.project(id)，失败已 toast 并返回 false）
  const ok = await stripsStore.openComposition(project.id);
  if (!ok) return;
  // 成功后通过 workspace 的跳转请求切页；由 App.vue 的 watch(pageRequest) 消费
  workspace.requestPage('strips');
}

function isSelected(file: AnimationFile): boolean {
  return store.selectedPath === file.path;
}

function thumbOf(file: AnimationFile): string | undefined {
  return store.thumbnails[file.path];
}

/** 名称按模糊命中位置切段，命中处高亮 */
function nameSegments(file: AnimationFile): { text: string; hit: boolean }[] {
  const indices = store.matchIndices.get(file.path);
  if (!indices || indices.length === 0) return [{ text: file.relative, hit: false }];
  return highlightSegments(file.relative, indices);
}

const searching = computed(() => store.keyword.trim().length > 0);

/** 页码窗口：当前页附近最多 7 个 */
const pageItems = computed(() => {
  const total = store.totalPages;
  const current = store.page;
  const items: number[] = [];
  const start = Math.max(1, Math.min(current - 3, total - 6));
  const end = Math.min(total, Math.max(current + 3, 7));
  for (let index = start; index <= end; index += 1) items.push(index);
  return items;
});

function onPageSize(event: Event): void {
  store.setPageSize(Number((event.target as HTMLSelectElement).value));
}
</script>

<template>
  <aside class="anim-library">
    <header class="head">
      <div class="title">
        <Icon name="film" :size="15" />
        <span>动画库</span>
        <span class="chip">{{ store.filteredFiles.length }}</span>
      </div>
      <div class="actions">
        <button
          class="btn btn-ghost btn-icon"
          type="button"
          :disabled="store.refreshingCovers"
          :title="store.refreshingCovers ? '正在重新生成封面…' : '重新生成本页封面（服务端重渲染并覆盖缓存）'"
          @click="store.refreshPageCovers()"
        >
          <Icon name="refresh" :size="14" :class="{ spin: store.refreshingCovers }" />
        </button>
        <button
          class="btn btn-ghost btn-icon"
          type="button"
          title="加载本页封面（后端渲染，缓存于服务端）"
          @click="store.generatePageThumbnails()"
        >
          <Icon name="image" :size="14" />
        </button>
      </div>
    </header>

    <div class="toolbar">
      <div class="search">
        <Icon name="search" :size="13" />
        <input
          v-model="store.keyword"
          class="search-input"
          type="search"
          placeholder="模糊搜索：缩写 cuw、多词 standard walk"
        />
        <button v-if="searching" class="search-clear" type="button" title="清空" @click="store.keyword = ''">
          <Icon name="close" :size="11" />
        </button>
      </div>
      <div class="filter-row">
        <select v-if="store.folderOptions.length > 1" v-model="store.folderFilter" class="folder-select">
          <option :value="store.ALL_FOLDERS">全部文件夹（{{ store.files.length }}）</option>
          <option v-for="option in store.folderOptions" :key="option.value" :value="option.value">
            {{ option.label }}
          </option>
        </select>        <span class="page-info">第 {{ store.page }}/{{ store.totalPages }} 页 · 本页 {{ files.length }} 个</span>
      </div>
      <!-- 标签筛选：只列出当前动画库里真实在用的标签，点击切换筛选（再次点击取消） -->
      <div v-if="store.tagOptions.length > 0" class="tag-filter-row">
        <span class="tag-filter-label">
          <Icon name="hash" :size="11" />
          标签
        </span>
        <button
          v-for="option in store.tagOptions"
          :key="option.tag"
          class="tag-filter-chip"
          :class="{ active: store.tagFilter === option.tag }"
          type="button"
          :title="`只显示带「${option.tag}」标签的动画（${option.count} 个）`"
          @click="store.toggleTagFilter(option.tag)"
        >
          {{ option.tag }}<span class="tag-filter-count">{{ option.count }}</span>
        </button>
        <button v-if="store.tagFilter" class="tag-filter-clear" type="button" title="清除标签筛选" @click="store.clearTagFilter()">
          清除
        </button>
      </div>
    </div>

    <div ref="listRef" class="grid-wrap">
      <!-- 分区一：普通「新建动画」（store.clipAnimations，即 kind !== 'strips'） -->
      <section v-if="store.visibleClipAnimations.length > 0" class="new-section">
        <div class="section-head">
          <Icon name="plus" :size="11" />
          <span>新建动画</span>
          <span class="chip">{{ store.visibleClipAnimations.length }}</span>
        </div>
        <div class="grid">
          <div
            v-for="project in store.visibleClipAnimations"
            :key="project.id"
            class="anim-card new-card"
            :class="{ active: store.activeNewAnimationId === project.id }"
            :data-path="store.projectCoverKey(project)"
            :title="`模型 ${project.baseName}${project.imported ? ` · ${project.imported.name}` : ' · 无动画数据'}`"
          >
            <button class="card-select" type="button" @click="store.selectNewAnimation(project.id)">
              <div class="thumb">
                <img
                  v-if="store.thumbnails[store.projectCoverKey(project)]"
                  :src="store.thumbnails[store.projectCoverKey(project)]"
                  :alt="project.name"
                />
                <div v-else class="thumb-placeholder">
                  <Icon name="film" :size="18" />
                </div>
                <span class="new-badge" :class="{ dirty: project.dirty }">{{ projectStatus(project) }}</span>
              </div>
            </button>
            <form
              v-if="renamingId === project.id"
              class="rename-form"
              @submit.prevent="commitRename(project)"
            >
              <input
                :ref="focusRenameInput"
                v-model="renameDraft"
                class="rename-input"
                type="text"
                maxlength="80"
                placeholder="输入新名称"
                @keydown.esc.stop.prevent="cancelRename"
                @blur="commitRename(project)"
              />
            </form>
            <template v-else>
              <span class="name" :title="project.name">{{ project.name }}</span>
              <span class="name-sub" :title="project.baseName">
                {{ project.baseName }} · {{ project.imported ? project.imported.name : '无动画数据' }}
              </span>
            </template>
            <div v-if="projectTags(project).length > 0" class="tag-row">
              <button
                v-for="tag in projectTags(project).slice(0, 3)"
                :key="tag"
                class="tag-chip"
                :class="{ active: store.tagFilter === tag }"
                type="button"
                :title="`按标签「${tag}」筛选`"
                @click.stop="store.toggleTagFilter(tag)"
              >
                #{{ tag }}
              </button>
              <span v-if="projectTags(project).length > 3" class="tag-more">+{{ projectTags(project).length - 3 }}</span>
            </div>
            <div class="card-actions">
              <button
                class="card-icon"
                type="button"
                title="编辑标签"
                @click.stop="openTagEditor($event, store.projectTagKey(project.id), project.name)"
              >
                <Icon name="hash" :size="12" />
              </button>
              <button
                class="card-icon"
                type="button"
                :disabled="store.isRefreshingCover(store.projectCoverKey(project))"
                title="重新生成封面（按当前动画数据取姿势）"
                @click.stop="store.refreshProjectCover(project)"
              >
                <Icon
                  name="refresh"
                  :size="12"
                  :class="{ spin: store.isRefreshingCover(store.projectCoverKey(project)) }"
                />
              </button>
              <button class="card-icon" type="button" title="重命名" @click.stop="startRename(project)">
                <Icon name="edit" :size="12" />
              </button>
              <button class="card-icon" type="button" title="移入回收站" @click.stop="removeProject(project)">
                <Icon name="trash" :size="12" />
              </button>
            </div>
          </div>
        </div>
      </section>

      <!--
        分区二：v2 的「拼接动画」（store.stripsAnimations，即 kind === 'strips'）。
        kind 来自后端项目摘要（projectFromSaved 里 item.kind ?? (composition ? 'strips' : 'clip')），
        所以分区判定不依赖前端猜测，老数据带 composition 也能正确归类。
      -->
      <section v-if="store.visibleStripsAnimations.length > 0" class="new-section strips-section">
        <div class="section-head">
          <Icon name="flip" :size="11" />
          <span>拼接动画</span>
          <span class="chip">{{ store.visibleStripsAnimations.length }}</span>
        </div>
        <div class="grid">
          <div
            v-for="project in store.visibleStripsAnimations"
            :key="project.id"
            class="anim-card new-card"
            :data-path="store.projectCoverKey(project)"
            :title="`拼接动画 · ${project.stripCount ?? 0} 个源动画`"
          >
            <!-- 点击整张卡片 = 回到拼接区编辑编排（不是预览烘焙结果）；stripCount 可能缺失，回退为 0 -->
            <button class="card-select" type="button" @click="editComposition(project)">
              <div class="thumb">
                <!--
                  封面 key 与普通卡片一致：已保存用 project:<id>，后端按项目烘培数据取姿势。
                  这里没有 <span> 角标区分的 active 态，因为拼接线不使用 activeNewAnimationId。
                -->
                <img
                  v-if="store.thumbnails[store.projectCoverKey(project)]"
                  :src="store.thumbnails[store.projectCoverKey(project)]"
                  :alt="project.name"
                />
                <div v-else class="thumb-placeholder">
                  <Icon name="flip" :size="18" />
                </div>
                <span class="new-badge strips">{{ projectStatus(project) }}</span>
              </div>
            </button>
            <form
              v-if="renamingId === project.id"
              class="rename-form"
              @submit.prevent="commitRename(project)"
            >
              <input
                :ref="focusRenameInput"
                v-model="renameDraft"
                class="rename-input"
                type="text"
                maxlength="80"
                placeholder="输入新名称"
                @keydown.esc.stop.prevent="cancelRename"
                @blur="commitRename(project)"
              />
            </form>
            <template v-else>
              <span class="name" :title="project.name">{{ project.name }}</span>
              <span class="name-sub">{{ project.stripCount ?? 0 }} 个源动画 · 拼接</span>
            </template>
            <div v-if="projectTags(project).length > 0" class="tag-row">
              <button
                v-for="tag in projectTags(project).slice(0, 3)"
                :key="tag"
                class="tag-chip"
                :class="{ active: store.tagFilter === tag }"
                type="button"
                :title="`按标签「${tag}」筛选`"
                @click.stop="store.toggleTagFilter(tag)"
              >
                #{{ tag }}
              </button>
              <span v-if="projectTags(project).length > 3" class="tag-more">+{{ projectTags(project).length - 3 }}</span>
            </div>
            <!--
              悬浮操作区（不透明度由 CSS 控制，仅 hover/active 时显示）：
              拼接项目比普通项目多一个前置的「编辑拼接」入口；
              重命名复用同一套逻辑；删除对已保存项目是移入回收站（confirmAction 二次确认）。
            -->
            <div class="card-actions">
              <button
                class="card-icon"
                type="button"
                title="编辑标签"
                @click.stop="openTagEditor($event, store.projectTagKey(project.id), project.name)"
              >
                <Icon name="hash" :size="12" />
              </button>
              <button class="card-icon" type="button" title="编辑拼接" @click.stop="editComposition(project)">
                <Icon name="flip" :size="12" />
              </button>
              <button
                class="card-icon"
                type="button"
                :disabled="store.isRefreshingCover(store.projectCoverKey(project))"
                title="重新生成封面（按当前动画数据取姿势）"
                @click.stop="store.refreshProjectCover(project)"
              >
                <Icon
                  name="refresh"
                  :size="12"
                  :class="{ spin: store.isRefreshingCover(store.projectCoverKey(project)) }"
                />
              </button>
              <button class="card-icon" type="button" title="重命名" @click.stop="startRename(project)">
                <Icon name="edit" :size="12" />
              </button>
              <button class="card-icon" type="button" title="移入回收站" @click.stop="removeProject(project)">
                <Icon name="trash" :size="12" />
              </button>
            </div>
          </div>
        </div>
      </section>

      <p v-if="store.loading" class="state">扫描文件夹中…</p>
      <p v-else-if="store.loadError" class="state error">{{ store.loadError }}</p>
      <p v-else-if="store.filteredFiles.length === 0" class="state">
        {{
          store.files.length === 0
            ? '这些文件夹里没有 .fbx 文件'
            : store.keyword.trim()
              ? `没有匹配「${store.keyword}」的动画`
              : `没有带「${store.tagFilter}」标签的动画`
        }}
      </p>
      <p v-if="store.truncated" class="state warn">文件过多，仅显示前一部分</p>

      <div class="grid">
        <div
          v-for="file in files"
          :key="file.path"
          class="anim-card"
          :class="{ active: isSelected(file) }"
          role="button"
          tabindex="0"
          :data-path="file.path"
          :title="`${file.sourceLabel} / ${file.relative}`"
          @click="pick(file)"
          @keydown.enter.prevent="pick(file)"
          @keydown.space.prevent="pick(file)"
        >
          <div class="thumb">
            <img v-if="thumbOf(file)" :src="thumbOf(file)" :alt="file.name" />
            <div v-else class="thumb-placeholder">
              <Icon name="film" :size="18" />
            </div>
            <span v-if="store.folderOptions.length > 1" class="folder-badge">{{ file.sourceLabel }}</span>
            <span v-if="isSelected(file)" class="playing-badge">
              <Icon name="play" :size="9" />
              预览中
            </span>
            <!-- 单张封面重渲染：悬浮显示，不影响整页批量刷新 -->
            <button
              class="cover-refresh"
              type="button"
              :disabled="store.isRefreshingCover(file.path)"
              title="重新生成这张封面"
              @click.stop="store.refreshCover(file.path)"
            >
              <Icon name="refresh" :size="11" :class="{ spin: store.isRefreshingCover(file.path) }" />
            </button>
            <!-- 原生 FBX 的标签入口：同样悬浮显示，点击打开标签弹层 -->
            <button
              class="tag-open"
              type="button"
              title="编辑标签"
              @click.stop="openTagEditor($event, file.path, file.relative)"
            >
              <Icon name="hash" :size="11" />
            </button>
          </div>
          <span class="name" :title="file.relative">
            <span
              v-for="(segment, index) in nameSegments(file)"
              :key="index"
              :class="{ 'name-hit': segment.hit }"
              >{{ segment.text }}</span
            >
          </span>
          <div v-if="fileTags(file).length > 0" class="tag-row">
            <button
              v-for="tag in fileTags(file).slice(0, 3)"
              :key="tag"
              class="tag-chip"
              :class="{ active: store.tagFilter === tag }"
              type="button"
              :title="`按标签「${tag}」筛选`"
              @click.stop="store.toggleTagFilter(tag)"
            >
              #{{ tag }}
            </button>
            <span v-if="fileTags(file).length > 3" class="tag-more">+{{ fileTags(file).length - 3 }}</span>
          </div>
        </div>
      </div>
    </div>

    <footer class="pager">
      <button class="pager-btn" type="button" :disabled="store.page <= 1" title="第一页" @click="store.setPage(1)">«</button>
      <button
        class="pager-btn"
        type="button"
        :disabled="store.page <= 1"
        title="上一页"
        @click="store.setPage(store.page - 1)"
      >
        ‹
      </button>
      <button
        v-for="item in pageItems"
        :key="item"
        class="pager-btn"
        :class="{ active: item === store.page }"
        type="button"
        @click="store.setPage(item)"
      >
        {{ item }}
      </button>
      <button
        class="pager-btn"
        type="button"
        :disabled="store.page >= store.totalPages"
        title="下一页"
        @click="store.setPage(store.page + 1)"
      >
        ›
      </button>
      <button
        class="pager-btn"
        type="button"
        :disabled="store.page >= store.totalPages"
        title="最后一页"
        @click="store.setPage(store.totalPages)"
      >
        »
      </button>
      <select class="page-size" :value="store.pageSize" title="每页数量" @change="onPageSize">
        <option v-for="size in store.pageSizes" :key="size" :value="size">{{ size }} / 页</option>
      </select>
    </footer>
    <!--
      标签编辑弹层：fixed 定位在卡片旁，原生 FBX / 新建 / 拼接三类卡片共用。
      @click.stop 防止点击弹层时触发下层卡片的选择；弹层内部的 pointerdown 由
      onDocumentPointerDown 里的 closest('.tag-popover') 判断，因此不会误关闭。
    -->
    <div
      v-if="tagEditor"
      class="tag-popover"
      :style="{ left: `${tagEditor.left}px`, top: `${tagEditor.top}px` }"
      @click.stop
    >
      <div class="tag-popover-head">
        <Icon name="hash" :size="11" />
        <span class="tag-popover-title" :title="tagEditor.name">{{ tagEditor.name }}</span>
        <button class="tag-popover-close" type="button" title="关闭" @click="closeTagEditor()">
          <Icon name="close" :size="11" />
        </button>
      </div>
      <div class="tag-popover-body">
        <span v-for="tag in store.tagsOf(tagEditor.key)" :key="tag" class="tag-chip removable">
          #{{ tag }}
          <button type="button" class="tag-remove" title="移除标签" @click="removeEditorTag(tag)">
            <Icon name="close" :size="8" />
          </button>
        </span>
        <span v-if="store.tagsOf(tagEditor.key).length === 0" class="tag-empty">还没有标签</span>
      </div>
      <form class="tag-form" @submit.prevent="submitTag">
        <input
          ref="tagInputRef"
          v-model="tagDraft"
          class="tag-input"
          type="text"
          maxlength="24"
          placeholder="输入标签后回车"
        />
        <button class="tag-submit" type="submit" title="添加标签">
          <Icon name="plus" :size="11" />
        </button>
      </form>
      <p class="tag-hint">最多 12 个标签，每条 24 字以内；按「#」开头的输入会自动去掉 #</p>
    </div>
  </aside>
</template>

<style scoped>
.anim-library {
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  background: var(--bg-panel);
  border-right: 1px solid var(--border);
}

.head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--border);
}

.title {
  display: flex;
  align-items: center;
  gap: 7px;
  font-weight: 600;
  font-size: 13px;
  min-width: 0;
}

.actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.toolbar {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--border);
}

.search {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-app);
  color: var(--text-faint);
}

.search-input {
  flex: 1;
  min-width: 0;
  border: none;
  background: transparent;
  outline: none;
}

.search-input::-webkit-search-cancel-button {
  filter: invert(0.6);
  display: none;
}

.search-clear {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  flex: none;
  border: none;
  border-radius: 50%;
  background: var(--bg-hover);
  color: var(--text-faint);
}

.search-clear:hover {
  background: var(--danger-soft);
  color: var(--danger);
}

.filter-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.folder-select {
  flex: 1;
  min-width: 0;
  height: 24px;
  padding: 0 4px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-app);
  color: var(--text-dim);
  font-size: 11px;
}

.page-info {
  flex: none;
  font-size: 11px;
  color: var(--text-faint);
}

/* ===== 标签筛选条（只在存在标签时出现，位于文件夹筛选下方） ===== */
.tag-filter-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}

.tag-filter-label {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 11px;
  color: var(--text-faint);
}

.tag-filter-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  max-width: 132px;
  padding: 1px 6px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--bg-app);
  color: var(--text-dim);
  font-size: 10.5px;
  line-height: 16px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  transition: border-color 0.15s ease, color 0.15s ease, background 0.15s ease;
}

.tag-filter-chip:hover {
  border-color: var(--accent);
  color: var(--text);
}

.tag-filter-chip.active {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
}

.tag-filter-count {
  flex: none;
  font-size: 9px;
  color: var(--text-faint);
}

.tag-filter-chip.active .tag-filter-count {
  color: var(--accent);
}

.tag-filter-clear {
  padding: 1px 6px;
  border: none;
  border-radius: 999px;
  background: transparent;
  color: var(--text-faint);
  font-size: 10.5px;
  line-height: 16px;
}

.tag-filter-clear:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.grid-wrap {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 10px;
}

/*
 * 动画列表瀑布流：卡片的标签行数不同（0～3 行），高度天然不一致。
 * 用多列布局而不是 grid：grid 会把同一行的卡片拉伸对齐到本行最高卡片，
 * 矮卡片下方会留出空白；多列布局让下一张卡片直接接在上一张下面。
 * 注意阅读顺序是「先填满一列，再进入下一列」，与 DOM 顺序一致（Tab 焦点顺序相同）。
 */
.grid {
  column-width: 108px;
  column-gap: 8px;
}

.new-section {
  margin-bottom: 12px;
  padding-bottom: 10px;
  border-bottom: 1px dashed var(--border);
}

.section-head {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 2px 2px 8px;
  font-size: 11px;
  font-weight: 600;
  color: var(--text-dim);
}

.new-card {
  position: relative;
}

.card-select {
  display: flex;
  flex-direction: column;
  gap: 4px;
  width: 100%;
  padding: 0;
  border: none;
  background: transparent;
  color: inherit;
  text-align: left;
}

.new-badge {
  position: absolute;
  left: 4px;
  top: 4px;
  padding: 1px 5px;
  border-radius: 4px;
  font-size: 9px;
  background: rgba(124, 92, 255, 0.82);
  color: #fff;
}

.new-badge.dirty {
  background: rgba(217, 119, 6, 0.85);
}

.new-badge.strips {
  background: rgba(56, 189, 248, 0.85);
  color: #062033;
}

.name-sub {
  font-size: 9.5px;
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.card-actions {
  position: absolute;
  right: 4px;
  top: 4px;
  display: flex;
  gap: 3px;
  opacity: 0;
  transition: opacity 0.15s ease;
}

.new-card:hover .card-actions,
.new-card.active .card-actions {
  opacity: 1;
}

.card-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border: none;
  border-radius: 4px;
  background: rgba(12, 14, 20, 0.78);
  color: #cbd5e1;
  transition: background 0.15s ease, color 0.15s ease;
}

.card-icon:hover {
  background: var(--danger-soft);
  color: var(--danger);
}

.rename-form {
  display: flex;
  width: 100%;
}

.rename-input {
  width: 100%;
  min-width: 0;
  height: 20px;
  padding: 0 5px;
  border: 1px solid var(--accent);
  border-radius: var(--radius-sm);
  background: var(--bg-app);
  color: var(--text);
  font-size: 10.5px;
  outline: none;
}

.anim-card {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 4px;
  /* 多列瀑布流：卡片宽度铺满当前列，纵向间距由 margin 控制，避免卡片被拆到两列 */
  width: 100%;
  margin: 0 0 8px;
  break-inside: avoid;
  padding: 5px;
  min-width: 0;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-panel-2);
  text-align: left;
  cursor: pointer;
  transition: border-color 0.15s ease, background 0.15s ease;
}

.anim-card:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}

/* 卡片右下角的单张封面重渲染按钮，只在悬浮/聚焦时出现 */
.cover-refresh {
  position: absolute;
  right: 4px;
  bottom: 4px;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border: 1px solid var(--border-strong);
  border-radius: 5px;
  background: rgba(16, 17, 24, 0.82);
  color: var(--text-dim);
  opacity: 0;
  transition: opacity 0.15s ease, color 0.15s ease;
}

.anim-card:hover .cover-refresh,
.anim-card:focus-within .cover-refresh {
  opacity: 1;
}

.cover-refresh:hover {
  color: var(--text);
  border-color: var(--accent);
}

/* 原生 FBX 卡片左下角的标签入口，与右下角封面刷新按钮对称 */
.tag-open {
  position: absolute;
  left: 4px;
  bottom: 4px;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border: 1px solid var(--border-strong);
  border-radius: 5px;
  background: rgba(16, 17, 24, 0.82);
  color: var(--text-dim);
  opacity: 0;
  transition: opacity 0.15s ease, color 0.15s ease;
}

.anim-card:hover .tag-open,
.anim-card:focus-within .tag-open {
  opacity: 1;
}

.tag-open:hover {
  color: var(--text);
  border-color: var(--accent);
}

.anim-card:hover {
  border-color: var(--border-strong);
  background: var(--bg-hover);
}

.anim-card.active {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.thumb {
  position: relative;
  aspect-ratio: 1 / 1;
  width: 100%;
  border-radius: var(--radius-sm);
  overflow: hidden;
  background: #171922;
}

.thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.thumb-placeholder {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 100%;
  color: var(--text-faint);
  background: repeating-conic-gradient(#1f2029 0% 25%, #1a1b23 0% 50%) 50% / 12px 12px;
}

.folder-badge {
  position: absolute;
  right: 4px;
  top: 4px;
  max-width: 70%;
  padding: 1px 5px;
  border-radius: 4px;
  font-size: 9px;
  background: rgba(12, 14, 20, 0.72);
  color: #cbd5e1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.playing-badge {
  position: absolute;
  left: 4px;
  top: 4px;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 5px;
  border-radius: 4px;
  font-size: 9px;
  background: rgba(0, 0, 0, 0.68);
  color: #d8ccff;
}

.name {
  font-size: 10.5px;
  color: var(--text-dim);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.name-hit {
  color: var(--accent-hover);
  font-weight: 600;
  background: rgba(124, 92, 255, 0.18);
  border-radius: 2px;
}

/* ===== 卡片上的标签行：最多展示 3 个，点击即按该标签筛选 ===== */
.tag-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 3px;
  min-width: 0;
}

.tag-chip {
  max-width: 100%;
  padding: 0 4px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: transparent;
  color: var(--text-faint);
  font-size: 9px;
  line-height: 14px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tag-chip:hover,
.tag-chip.active {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
}

.tag-more {
  font-size: 9px;
  color: var(--text-faint);
}

/* ===== 标签编辑弹层 ===== */
.tag-popover {
  position: fixed;
  z-index: 60;
  display: flex;
  flex-direction: column;
  gap: 7px;
  width: 240px;
  padding: 8px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius);
  background: var(--bg-panel-2);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.42);
}

.tag-popover-head {
  display: flex;
  align-items: center;
  gap: 5px;
  color: var(--text-dim);
  font-size: 11px;
}

.tag-popover-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
  color: var(--text);
}

.tag-popover-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 16px;
  height: 16px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--text-faint);
}

.tag-popover-close:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.tag-popover-body {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  max-height: 96px;
  overflow-y: auto;
}

/* 弹层里的标签带删除按钮，比卡片上的展示态稍大一些 */
.tag-chip.removable {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 1px 3px 1px 6px;
  border-color: var(--border-strong);
  background: var(--bg-app);
  color: var(--text-dim);
  font-size: 10px;
  line-height: 16px;
}

.tag-remove {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: var(--text-faint);
}

.tag-remove:hover {
  background: var(--danger-soft);
  color: var(--danger);
}

.tag-empty {
  font-size: 10px;
  color: var(--text-faint);
}

.tag-form {
  display: flex;
  gap: 4px;
}

.tag-input {
  flex: 1;
  min-width: 0;
  height: 22px;
  padding: 0 6px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-app);
  color: var(--text);
  font-size: 11px;
  outline: none;
}

.tag-input:focus {
  border-color: var(--accent);
}

.tag-submit {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  flex: none;
  border: none;
  border-radius: var(--radius-sm);
  background: var(--accent-soft);
  color: var(--accent);
}

.tag-submit:hover {
  background: var(--accent);
  color: #fff;
}

.tag-hint {
  margin: 0;
  font-size: 9px;
  line-height: 1.4;
  color: var(--text-faint);
}

.state {
  margin: 20px 4px;
  font-size: 12px;
  color: var(--text-faint);
  text-align: center;
}

.state.error {
  color: var(--danger);
}

.state.warn {
  color: var(--warn);
}

.pager {
  display: flex;
  align-items: center;
  gap: 3px;
  padding: 8px 10px;
  border-top: 1px solid var(--border);
  background: var(--bg-panel);
}

.pager-btn {
  min-width: 24px;
  height: 24px;
  padding: 0 5px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-panel-2);
  color: var(--text-dim);
  font-size: 11px;
}

.pager-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text);
}

.pager-btn.active {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent-hover);
}

.pager-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.page-size {
  margin-left: auto;
  height: 24px;
  padding: 0 4px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-panel-2);
  color: var(--text-dim);
  font-size: 11px;
}
</style>
