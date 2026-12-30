import { computed, ref, watch } from 'vue';
import { defineStore } from 'pinia';
import { api, ApiError } from '@/api/client';
import type { SceneNode } from '@/viewer/sceneNodes';
import type {
  BatchDeleteResponse,
  BatchTransformResponse,
  FolderScanResponse,
  GenerateType,
  GenerationParams,
  InputMode,
  Job,
  PivotMode,
  PolygonType,
  ProviderCapabilities,
  ProviderId,
  ProviderSummary,
  QueueSummary,
  ResultFormat,
  SettingsSummary,
  ViewType,
} from '@/api/types';
import type { PreparedImage } from '@/utils/image';
import { isPreviewable } from '@/viewer/assetTarget';
import { releaseThumbnailRenderer, renderAssetThumbnail } from '@/viewer/thumbnailRenderer';

const DRAFT_KEY = 'h3d.workbench.draft.v1';
const POLL_INTERVAL_MS = 2000;

export interface Toast {
  id: number;
  kind: 'info' | 'success' | 'error';
  text: string;
}

export interface UploadItem {
  key: string;
  name: string;
  size: number;
  status: 'pending' | 'uploading' | 'done' | 'error' | 'canceled';
  /** 当前文件上传进度 0-100 */
  progress: number;
  error?: string;
}

/** 与后端 /api/library/upload-info 的兜底值保持一致 */
const FALLBACK_UPLOAD_EXTENSIONS = [
  'glb',
  'gltf',
  'obj',
  'mtl',
  'stl',
  'fbx',
  'usdz',
  'zip',
  'bin',
  'png',
  'jpg',
  'jpeg',
  'webp',
  'tga',
  'bmp',
];
const FALLBACK_UPLOAD_MAX_BYTES = 200 * 1024 * 1024;

/** 判断任务是否仍在推进中 */
export function isActive(phase: Job['phase']): boolean {
  return phase === 'queued' || phase === 'submitting' || phase === 'running' || phase === 'downloading';
}

interface Draft {
  mode: InputMode;
  prompt: string;
  params: GenerationParams;
}

/** 设置接口不可用时的兜底引擎能力（按混元的能力渲染表单） */
const FALLBACK_CAPABILITIES: ProviderCapabilities = {
  modes: ['text', 'image', 'multiview'],
  generateTypes: ['Normal', 'LowPoly', 'Geometry', 'Sketch'],
  pbr: true,
  faceCount: true,
  multiview: true,
  formats: ['OBJ', 'GLB', 'STL', 'FBX', 'USDZ'],
};

const FALLBACK_PARAMS: GenerationParams = {
  provider: 'hunyuan3d',
  model: '3.1',
  generateType: 'Normal',
  faceCount: 100_000,
  enablePbr: false,
  polygonType: 'triangle',
  resultFormat: 'GLB',
};

/** 旧草稿里模型版本是历史默认值（3.0）时，迁移到新的默认版本；依赖 3.0 的生成类型保持不动 */
function migrateDraftParams(params: GenerationParams): GenerationParams {
  const needs30 = params.generateType === 'LowPoly' || params.generateType === 'Sketch';
  if (params.provider === 'hunyuan3d' && params.model === '3.0' && !needs30) {
    return { ...params, model: FALLBACK_PARAMS.model };
  }
  return params;
}

function loadDraft(): Draft {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<Draft>;
      const params = migrateDraftParams({ ...FALLBACK_PARAMS, ...(parsed.params ?? {}) });
      return {
        mode: parsed.mode === 'image' || parsed.mode === 'multiview' ? parsed.mode : 'text',
        prompt: typeof parsed.prompt === 'string' ? parsed.prompt : '',
        params,
      };
    }
  } catch {
    /* 忽略损坏的草稿 */
  }
  return { mode: 'text', prompt: '', params: { ...FALLBACK_PARAMS } };
}

export const useWorkspaceStore = defineStore('workspace', () => {
  const draft = loadDraft();

  const jobs = ref<Job[]>([]);
  const settings = ref<SettingsSummary | null>(null);
  const queue = ref<QueueSummary>({ active: 0, pending: 0, maxConcurrency: 3, running: 0 });
  const totalJobs = ref(0);
  const loading = ref(true);
  const offline = ref(false);
  const selectedId = ref<string | null>(null);
  const toasts = ref<Toast[]>([]);
  /** 跨页面跳转请求：App 消费后清空（如舞台「去编辑」跳到动画页） */
  const pageRequest = ref<'workbench' | 'animations' | 'stage' | 'strips' | null>(null);

  function requestPage(next: 'workbench' | 'animations' | 'stage' | 'strips'): void {
    pageRequest.value = next;
  }

  // ===== 生成面板草稿 =====
  const mode = ref<InputMode>(draft.mode);
  const prompt = ref(draft.prompt);
  const image = ref<PreparedImage | null>(null);
  const views = ref<Partial<Record<ViewType, PreparedImage>>>({});
  const params = ref<GenerationParams>({ ...draft.params });
  const submitting = ref(false);

  /** 设置只应用一次；之后的引擎切换由用户显式触发 */
  let providerApplied = false;

  // ===== 生成引擎（provider）=====
  const providers = computed<ProviderSummary[]>(() => settings.value?.providers ?? []);
  /** 表单当前使用的引擎（params.provider 是唯一来源，切换时会同步给服务端作为默认引擎） */
  const activeProviderInfo = computed<ProviderSummary | null>(() => {
    const list = providers.value;
    return list.find((item) => item.id === params.value.provider) ?? list.find((item) => item.id === settings.value?.activeProvider) ?? null;
  });
  const providerCapabilities = computed<ProviderCapabilities>(
    () => activeProviderInfo.value?.capabilities ?? FALLBACK_CAPABILITIES,
  );
  const providerModels = computed(
    () =>
      activeProviderInfo.value?.models ?? [
        { value: '3.1', label: '3.1' },
        { value: '3.0', label: '3.0' },
      ],
  );

  /** 当前面数命中的耗时预估档位（本地推理引擎提供 runtime，云端为 null） */
  const runtimeEstimate = computed(() => {
    const runtime = activeProviderInfo.value?.runtime;
    if (!runtime || runtime.buckets.length === 0) return null;
    const faceCount = params.value.faceCount;
    const bucket =
      runtime.buckets.find((item) => faceCount <= item.maxFaces) ?? runtime.buckets[runtime.buckets.length - 1]!;
    return { ...bucket, note: runtime.note ?? '' };
  });

  /** 按引擎能力把参数裁剪到合法值（切换引擎 / 引擎模型变化时调用） */
  function applyProviderDefaults(info: ProviderSummary): void {
    const caps = info.capabilities;
    const defaults = info.defaults;
    const range = caps.faceCountRange;
    const min = Math.max(settings.value?.limits.faceCount.min ?? 3_000, range?.min ?? 0);
    const max = Math.min(settings.value?.limits.faceCount.max ?? 1_500_000, range?.max ?? Number.POSITIVE_INFINITY);
    const generateType = caps.generateTypes.includes(params.value.generateType)
      ? params.value.generateType
      : defaults.generateType;
    const faceCount = Math.min(max, Math.max(min, params.value.faceCount || defaults.faceCount));
    const resultFormat =
      params.value.resultFormat && caps.formats.includes(params.value.resultFormat)
        ? params.value.resultFormat
        : defaults.resultFormat;
    params.value = {
      ...defaults,
      provider: info.id,
      model: defaults.model,
      generateType,
      faceCount,
      enablePbr: caps.pbr ? defaults.enablePbr : false,
      resultFormat,
    };
    if (!caps.modes.includes(mode.value as Exclude<InputMode, 'upload'>)) {
      mode.value = caps.modes.includes('text') ? 'text' : (caps.modes[0] ?? 'text');
    }
  }

  /** 切换生成引擎：更新表单参数，并把选择持久化为服务端默认引擎 */
  async function setProvider(id: ProviderId): Promise<void> {
    if (params.value.provider === id) return;
    const info = providers.value.find((item) => item.id === id);
    if (!info) return;
    applyProviderDefaults(info);
    try {
      settings.value = await api.setActiveProvider(id);
    } catch (err) {
      toast('error', err instanceof Error ? err.message : '切换生成引擎失败');
    }
  }

  /** 生成引擎的展示名（素材库用） */
  function providerLabel(id: ProviderId): string {
    return providers.value.find((item) => item.id === id)?.label ?? id;
  }

  /** 按当前引擎能力纠正参数（模型、生成类型、输出格式） */
  function sanitizeParams(info: ProviderSummary): void {
    const caps = info.capabilities;
    const defaults = info.defaults;
    const range = caps.faceCountRange;
    const min = Math.max(settings.value?.limits.faceCount.min ?? 3_000, range?.min ?? 0);
    const max = Math.min(settings.value?.limits.faceCount.max ?? 1_500_000, range?.max ?? Number.POSITIVE_INFINITY);
    const next: GenerationParams = { ...params.value, provider: info.id };

    // 先确认模型合法，再按该模型的能力裁剪生成类型
    if (info.models.length > 0 && !info.models.some((model) => model.value === next.model)) {
      next.model = defaults.model;
    }
    if (!caps.generateTypes.includes(next.generateType)) next.generateType = defaults.generateType;
    const modelOption = info.models.find((model) => model.value === next.model);
    if (modelOption?.disabledTypes?.includes(next.generateType)) next.generateType = defaults.generateType;
    if (next.resultFormat && !caps.formats.includes(next.resultFormat)) next.resultFormat = defaults.resultFormat;
    if (!caps.pbr) next.enablePbr = false;
    if (next.generateType === 'Geometry') next.enablePbr = false;
    next.faceCount = Math.min(max, Math.max(min, Math.round(next.faceCount)));
    params.value = next;
  }

  // 视口状态
  const wireframe = ref(false);
  const showGrid = ref(true);
  const autoRotate = ref(false);

  // 场景节点树（由视口加载完模型后回填）
  const nodeTree = ref<SceneNode[]>([]);
  const selectedNodeIds = ref<string[]>([]);
  const nodeKeyword = ref('');
  const nodeShowBones = ref(false);

  function setNodeTree(tree: SceneNode[]): void {
    nodeTree.value = tree;
    selectedNodeIds.value = [];
  }

  /** 点击节点：additive = Ctrl/⌘ 加选/取消 */
  function selectNode(id: string, additive = false): void {
    if (additive) {
      selectedNodeIds.value = selectedNodeIds.value.includes(id)
        ? selectedNodeIds.value.filter((item) => item !== id)
        : [...selectedNodeIds.value, id];
    } else {
      selectedNodeIds.value = [id];
    }
  }

  function clearNodeSelection(): void {
    selectedNodeIds.value = [];
  }

  // ===== 素材上传 =====
  const uploadQueue = ref<UploadItem[]>([]);
  const uploading = ref(false);
  /** 当前批量上传的取消句柄（abort 会中止 XHR 并清理服务端暂存） */
  const uploadController = ref<AbortController | null>(null);
  const uploadInfo = ref<{ acceptedExtensions: string[]; maxBytes: number; hint: string }>({
    acceptedExtensions: FALLBACK_UPLOAD_EXTENSIONS,
    maxBytes: FALLBACK_UPLOAD_MAX_BYTES,
    hint: '',
  });

  // ===== 缩略图补全（上传的模型没有接口预览图，需要在浏览器里渲染）=====
  const thumbnailTask = ref<{ done: number; total: number; current: string | null } | null>(null);
  /** 正在单独重新生成封面的任务 id（素材卡片按钮的 loading 状态） */
  const regeneratingCovers = ref<Set<string>>(new Set());
  let thumbnailRunning = false;
  let bootThumbnailScanDone = false;

  let pollTimer: number | null = null;
  let followJobId: string | null = null;
  let toastSeq = 0;
  /** 在途的刷新请求：并发触发时共享同一个 Promise，避免请求越堆越多 */
  let refreshInFlight: Promise<void> | null = null;
  /** 刷新序号：旧响应不能覆盖新状态 */
  let refreshSeq = 0;

  const selectedJob = computed(() => jobs.value.find((job) => job.id === selectedId.value) ?? null);
  const selectedAsset = computed(() => selectedJob.value?.asset ?? null);
  const activeJobs = computed(() => jobs.value.filter((job) => isActive(job.phase)));
  const viewCount = computed(() => Object.keys(views.value).length);

  const canSubmit = computed(() => {
    if (submitting.value) return false;
    if (!activeProviderInfo.value?.apiKeyConfigured) return false;
    const supportedModes = providerCapabilities.value.modes;
    if (mode.value !== 'upload' && !supportedModes.includes(mode.value)) return false;
    if (mode.value === 'text') return prompt.value.trim().length > 0;
    if (mode.value === 'image') return Boolean(image.value);
    return viewCount.value > 0;
  });

  /** 还没有缩略图、且浏览器能渲染的素材 */
  const thumbnailsMissing = computed(() =>
    jobs.value.filter((job) => job.asset && !job.asset.thumbnailUrl && isPreviewable(job.asset)),
  );

  function toast(kind: Toast['kind'], text: string): void {    const id = ++toastSeq;
    toasts.value.push({ id, kind, text });
    window.setTimeout(() => {
      toasts.value = toasts.value.filter((item) => item.id !== id);
    }, kind === 'error' ? 8000 : 4000);
  }

  function dismissToast(id: number): void {
    toasts.value = toasts.value.filter((item) => item.id !== id);
  }

  /** 单次刷新的超时兜底：后端卡住时不能在途请求一直挂着 */
  const REFRESH_TIMEOUT_MS = 15_000;

  /**
   * 刷新任务 / 设置状态。
   * 轮询、切回页面与操作后的主动刷新可能同时触发：已有请求在途时直接复用它，
   * 既防止请求叠加，也保证前端只保留最新一次响应。
   */
  function refresh(): Promise<void> {
    if (refreshInFlight) return refreshInFlight;
    const seq = ++refreshSeq;
    refreshInFlight = runRefresh(seq).finally(() => {
      refreshInFlight = null;
    });
    return refreshInFlight;
  }

  async function runRefresh(seq: number): Promise<void> {
    try {
      const state = await api.state(300, AbortSignal.timeout(REFRESH_TIMEOUT_MS));
      // 被更新的一次刷新抢先完成时，旧响应不能覆盖新状态
      if (seq !== refreshSeq) return;
      jobs.value = state.jobs;
      settings.value = state.api;
      queue.value = state.queue;
      totalJobs.value = state.totalJobs;
      offline.value = false;

      // 首次拿到设置时确定当前引擎：草稿里的引擎有效就沿用，否则用服务端默认引擎
      if (!providerApplied) {
        providerApplied = true;
        const chosen =
          state.api.providers.find((item) => item.id === params.value.provider) ?? state.api.active;
        if (chosen) {
          const keep = draft.params.provider === chosen.id ? draft.params : null;
          params.value = { ...chosen.defaults, ...(keep ?? {}), provider: chosen.id };
          sanitizeParams(chosen);
        }
      }

      // 自动把刚完成的任务切到视口
      if (followJobId) {
        const followed = state.jobs.find((job) => job.id === followJobId);
        if (followed && followed.phase === 'done') {
          selectedId.value = followed.id;
          followJobId = null;
        } else if (followed && (followed.phase === 'failed' || followed.phase === 'canceled')) {
          followJobId = null;
        }
      }
      if (!selectedId.value && state.jobs.length > 0) {
        selectedId.value = state.jobs.find((job) => job.asset)?.id ?? state.jobs[0]!.id;
      }

      // 首次进入时补全历史素材缺失的缩略图（上限 30 个，避免一次拉取过多模型）
      if (!bootThumbnailScanDone && !loading.value) {
        bootThumbnailScanDone = true;
        if (thumbnailsMissing.value.length > 0) {
          void fillMissingThumbnails({ max: 30 });
        }
      }
    } catch (err) {
      offline.value = true;
      if (!(err instanceof ApiError) || err.status === 0) {
        // 后端未启动时静默重试，避免刷屏
      } else {
        toast('error', err.message);
      }
    } finally {
      loading.value = false;
    }
  }

  /** 切回页面时立刻补一次刷新（轮询定时器在后台会被浏览器降频） */
  function onVisibilityChange(): void {
    if (!document.hidden) void refresh();
  }

  function startPolling(): void {
    if (pollTimer !== null) return;
    void refresh();
    void loadUploadInfo();
    pollTimer = window.setInterval(() => {
      if (!document.hidden) void refresh();
    }, POLL_INTERVAL_MS);
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  function stopPolling(): void {
    if (pollTimer !== null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
    // 监听必须成对移除：否则停掉轮询后每次切回页面仍会触发刷新
    document.removeEventListener('visibilitychange', onVisibilityChange);
  }

  function select(jobId: string | null): void {
    selectedId.value = jobId;
  }

  function setMode(next: InputMode): void {
    mode.value = next;
  }

  function setParams(patch: Partial<GenerationParams>): void {
    params.value = { ...params.value, ...patch };
    if (activeProviderInfo.value) sanitizeParams(activeProviderInfo.value);
  }

  function setModel(model: string): void {
    setParams({ model });
  }

  function setGenerateType(generateType: GenerateType): void {
    setParams({ generateType });
  }

  function setPolygonType(polygonType: PolygonType): void {
    setParams({ polygonType });
  }

  function setResultFormat(resultFormat: ResultFormat | null): void {
    setParams({ resultFormat });
  }

  function setImage(next: PreparedImage | null): void {
    image.value = next;
  }

  function setView(viewType: ViewType, next: PreparedImage | null): void {
    const copy = { ...views.value };
    if (next) copy[viewType] = next;
    else delete copy[viewType];
    views.value = copy;
  }

  function clearViews(): void {
    views.value = {};
  }

  /** 用某个历史素材的参数回填生成面板（“复用参数”） */
  function reuseParams(job: Job): void {
    if (job.origin === 'uploaded') {
      toast('info', '上传的素材没有生成参数可复用');
      return;
    }
    const info = providers.value.find((item) => item.id === job.params.provider);
    if (!info) {
      toast('error', '该素材使用的生成引擎已不可用');
      return;
    }
    mode.value = job.input.mode === 'upload' ? 'text' : job.input.mode;
    if (!info.capabilities.modes.includes(mode.value as Exclude<InputMode, 'upload'>)) {
      mode.value = info.capabilities.modes.includes('text') ? 'text' : (info.capabilities.modes[0] ?? 'text');
    }
    prompt.value = job.input.prompt;
    params.value = { ...job.params };
    sanitizeParams(info);
    toast('info', `已载入「${job.name}」的生成参数（${info.label}）`);
  }

  // ===== 素材上传 =====

  async function loadUploadInfo(): Promise<void> {
    try {
      uploadInfo.value = await api.uploadInfo();
    } catch {
      /* 使用兜底常量 */
    }
  }

  function extensionOf(fileName: string): string {
    const dot = fileName.lastIndexOf('.');
    return dot >= 0 ? fileName.slice(dot + 1).toLowerCase() : '';
  }

  /**
   * 上传本地模型到素材库（一次选择多个文件即批量上传）。
   * 逐个文件暂存 → 服务端按批次分组提交；同批次的 `.obj/.gltf` 与材质、贴图会合并成一个素材。
   * 支持进度显示与中途取消（XHR abort + 删除服务端暂存批次）。
   */
  async function uploadFiles(files: File[]): Promise<void> {
    if (files.length === 0 || uploading.value) return;

    const batchId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
    const controller = new AbortController();
    uploadController.value = controller;
    uploadQueue.value = files.map((file, index) => ({
      key: `${index}-${file.name}`,
      name: file.name,
      size: file.size,
      status: 'pending' as const,
      progress: 0,
    }));
    uploading.value = true;

    const failures: string[] = [];
    let staged = 0;
    let canceled = false;

    try {
      for (let index = 0; index < files.length; index += 1) {
        if (controller.signal.aborted) {
          canceled = true;
          break;
        }
        const file = files[index]!;
        const item = uploadQueue.value[index]!;
        const ext = extensionOf(file.name);

        if (!uploadInfo.value.acceptedExtensions.includes(ext)) {
          item.status = 'error';
          item.error = `不支持 .${ext || '(无扩展名)'}`;
          failures.push(`${file.name}：${item.error}`);
          continue;
        }
        if (file.size > uploadInfo.value.maxBytes) {
          item.status = 'error';
          item.error = `超过 ${(uploadInfo.value.maxBytes / 1024 / 1024).toFixed(0)}MB`;
          failures.push(`${file.name}：${item.error}`);
          continue;
        }
        if (file.size === 0) {
          item.status = 'error';
          item.error = '空文件';
          failures.push(`${file.name}：空文件`);
          continue;
        }

        item.status = 'uploading';
        item.progress = 0;
        try {
          await api.stageFile(batchId, file, {
            signal: controller.signal,
            onProgress: (loaded, total) => {
              item.progress = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
            },
          });
          item.status = 'done';
          item.progress = 100;
          staged += 1;
        } catch (err) {
          if ((err as Error)?.name === 'AbortError') {
            item.status = 'canceled';
            canceled = true;
            break;
          }
          item.status = 'error';
          item.error = err instanceof Error ? err.message : '上传失败';
          failures.push(`${file.name}：${item.error}`);
        }
      }

      if (canceled) {
        for (const item of uploadQueue.value) {
          if (item.status === 'pending' || item.status === 'uploading') item.status = 'canceled';
        }
        await api.abortUpload(batchId).catch(() => undefined);
        toast('info', `已取消上传（本批次 ${staged} 个已暂存文件已清理）`);
        return;
      }

      // 最后一份文件刚传完就点了取消：也要走取消分支，不能悄悄提交
      if (controller.signal.aborted) {
        await api.abortUpload(batchId).catch(() => undefined);
        toast('info', '已取消上传');
        return;
      }

      if (staged === 0) {
        await api.abortUpload(batchId).catch(() => undefined);
        toast('error', failures[0] ?? '没有可上传的文件');
        return;
      }

      const result = await api.commitUpload(batchId);
      if (result.warnings.length > 0) toast('error', result.warnings[0]!);
      toast('success', `已导入 ${result.created.length} 个模型到素材库`);
      // 自动选中第一个导入的模型，视口立即展示
      if (result.created[0]) selectedId.value = result.created[0].id;
      await refresh();
      // 上传的模型没有接口预览图，逐个离屏渲染缩略图
      void fillMissingThumbnails({ ids: result.created.map((job) => job.id) });
    } catch (err) {
      toast('error', err instanceof Error ? err.message : '上传失败');
    } finally {
      uploading.value = false;
      uploadController.value = null;
      window.setTimeout(() => {
        if (!uploading.value) uploadQueue.value = [];
      }, 3500);
    }
  }

  /** 取消正在进行的批量上传（中止当前文件并清理服务端暂存） */
  function cancelUpload(): void {
    uploadController.value?.abort();
  }

  function clearUploadQueue(): void {
    if (!uploading.value) uploadQueue.value = [];
  }

  // ===== 扫描文件夹导入（服务端直接读磁盘，不经过浏览器上传）=====
  /** 扫描请求进行中（按钮 loading / 防止重复点击） */
  const scanning = ref(false);

  /**
   * 扫描磁盘上的某个文件夹，把其中所有 `.glb` 一次性导入素材库。
   *
   * 与「上传」的区别：文件已经在服务端所在机器上，直接按路径复制，几百个模型
   * 也不需要经过浏览器逐字节上传。同一路径重复扫描会自动跳过已导入的文件。
   *
   * @returns 扫描结果（失败 / 跳过 / 超上限的数量），请求失败时返回 null
   */
  async function scanFolder(dir: string, recursive = true): Promise<FolderScanResponse | null> {
    if (scanning.value) return null;
    scanning.value = true;
    try {
      const result = await api.scanGlbFolder(dir, recursive);
      const parts: string[] = [`扫描 ${result.scanned} 个 GLB`];
      parts.push(`导入 ${result.created.length} 个`);
      if (result.skipped > 0) {
        const reasons: string[] = [];
        if (result.skippedByPath && result.skippedByPath > 0) reasons.push(`路径重复 ${result.skippedByPath}`);
        if (result.skippedByContent && result.skippedByContent > 0) reasons.push(`内容重复 ${result.skippedByContent}`);
        parts.push(`跳过 ${result.skipped} 个已导入（${reasons.join(' + ')}）`);
      }
      if (result.failed.length > 0) parts.push(`失败 ${result.failed.length} 个`);
      if (result.overflow > 0) parts.push(`超出上限 ${result.overflow} 个未处理`);
      const summary = parts.join('，');
      if (result.created.length > 0) {
        toast('success', summary);
        // 自动选中本次导入的第一个模型，视口立即展示
        selectedId.value = result.created[0]!.id;
        await refresh();
        // 新导入的模型没有封面，交给后端 worker 逐个渲染
        void fillMissingThumbnails({ ids: result.created.map((job) => job.id) });
      } else {
        toast(result.scanned === 0 ? 'info' : 'error', result.scanned === 0 ? `文件夹里没有 .glb：${result.folder}` : summary);
      }
      return result;
    } catch (err) {
      toast('error', err instanceof Error ? err.message : '扫描文件夹失败');
      return null;
    } finally {
      scanning.value = false;
    }
  }

  // ===== 批量修正中心点 / 朝向 =====
  /** 批量变换请求进行中 */
  const transforming = ref(false);

  /**
   * 批量修正素材的中心点（轴心）与朝向。
   *
   * 服务端会直接改写 GLB / glTF 文件里的根节点矩阵（不动顶点与骨骼），
   * 因此改完必须刷新素材：文件 URL 带 `?v=` 版本号绕过浏览器缓存，
   * 同时清空封面以便按新朝向重新渲染。
   *
   * @param ids 目标素材 id（通常来自素材库多选）
   * @param pivot 轴心模式：none 保持原地 / center 包围盒中心 / bottom 底部中心
   * @param yaw 'auto' 自动纠正朝向，或额外旋转的角度（90 的倍数）
   */
  async function batchTransform(
    ids: string[],
    pivot: PivotMode,
    yaw: 'auto' | number,
  ): Promise<BatchTransformResponse | null> {
    if (transforming.value || ids.length === 0) return null;
    transforming.value = true;
    try {
      const result = await api.batchTransform(ids, pivot, yaw);
      const changedItems = result.transformed.filter((item) => item.changed);
      const okCount = result.transformed.length;
      if (okCount > 0) {
        const yawText = yaw === 'auto' ? '并按几何纠正朝向' : yaw === 0 ? '' : `并旋转 ${yaw}°`;
        if (changedItems.length > 0) {
          toast('success', `已处理 ${changedItems.length} 个模型${yawText}`);
          await refresh();
          // 只有真正改写了文件的模型才需要重渲染封面
          // （后端按文件 mtime 自动让旧封面缓存失效）
          void fillMissingThumbnails({ ids: changedItems.map((item) => item.id) });
        }
        const unchanged = okCount - changedItems.length;
        if (unchanged > 0) {
          toast('info', `${unchanged} 个模型已经是目标状态，文件未改动`);
        }
      }
      if (result.skipped.length > 0) {
        const reason = result.skipped[0]!.reason;
        toast('error', `有 ${result.skipped.length} 个模型未处理：${reason}`);
      }
      return result;
    } catch (err) {
      toast('error', err instanceof Error ? err.message : '批量处理失败');
      return null;
    } finally {
      transforming.value = false;
    }
  }

  /**
   * 重新生成单个素材的封面（强制后端重渲染，忽略已有封面）。
   * 返回的新 URL 带 ?v=<时间戳>，浏览器不会继续用旧图。
   */
  async function regenerateCover(jobId: string): Promise<void> {
    if (regeneratingCovers.value.has(jobId)) return;
    regeneratingCovers.value = new Set(regeneratingCovers.value).add(jobId);
    try {
      const result = await api.generateCover(jobId, { force: true, size: 256 });
      if (result.ok && result.thumbnailUrl) {
        const target = jobs.value.find((item) => item.id === jobId);
        if (target?.asset) target.asset.thumbnailUrl = result.thumbnailUrl;
        toast('success', result.engine === 'software' ? '封面已重新生成（软件渲染兜底）' : '封面已重新生成');
      } else {
        toast('error', result.reason ?? '封面生成失败（该格式暂不支持服务端渲染）');
      }
    } catch (err) {
      toast('error', err instanceof Error ? err.message : '封面生成失败');
    } finally {
      const next = new Set(regeneratingCovers.value);
      next.delete(jobId);
      regeneratingCovers.value = next;
    }
  }

  /** 为缺少缩略图的素材批量生成预览图。
   * 优先请求后端 worker 子线程渲染（不占用浏览器主线程）；
   * 后端不支持/失败时回退到原来的离屏 WebGL 渲染。
   */
  async function fillMissingThumbnails(options: { ids?: string[]; max?: number } = {}): Promise<void> {
    if (thumbnailRunning) return;
    const limit = options.max ?? 200;
    const candidates = thumbnailsMissing.value
      .filter((job) => (options.ids ? options.ids.includes(job.id) : true))
      .slice(0, limit);
    if (candidates.length === 0) return;

    thumbnailRunning = true;
    thumbnailTask.value = { done: 0, total: candidates.length, current: null };
    let succeeded = 0;

    try {
      for (const job of candidates) {
        const asset = job.asset;
        if (!asset) continue;
        thumbnailTask.value.current = job.name;
        let rendered = false;
        try {
          // 1) 后端子线程渲染（快且完全不占浏览器主线程）
          const server = await api.generateCover(job.id).catch(() => null);
          if (server?.ok) {
            const target = jobs.value.find((item) => item.id === job.id);
            if (target?.asset && server.thumbnailUrl) target.asset.thumbnailUrl = server.thumbnailUrl;
            rendered = true;
          } else {
            // 2) 回退：浏览器离屏渲染
            const dataUrl = await renderAssetThumbnail(asset);
            if (dataUrl) {
              const response = await api.uploadThumbnail(job.id, dataUrl);
              const target = jobs.value.find((item) => item.id === job.id);
              if (target?.asset) {
                target.asset.thumbnailUrl = response.thumbnailUrl ?? `/files/${job.id}/thumb.png`;
              }
              rendered = true;
            }
          }
        } catch {
          // 单个失败不影响其它素材
        }
        if (rendered) succeeded += 1;
        thumbnailTask.value.done += 1;
        // 让出主线程，避免长时间阻塞界面
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    } finally {
      thumbnailRunning = false;
      const finished = thumbnailTask.value;
      thumbnailTask.value = null;
      releaseThumbnailRenderer();
      if (finished && finished.total > 1) {
        toast(succeeded > 0 ? 'success' : 'error', `缩略图补全完成：${succeeded}/${finished.total}`);
      }
    }
  }

  async function submit(): Promise<void> {
    if (!canSubmit.value) {
      const label = activeProviderInfo.value?.label ?? '当前引擎';
      toast(
        'error',
        activeProviderInfo.value?.apiKeyConfigured ? '请先补充生成所需的输入' : `请先在「设置」中配置${label}的 API Key`,
      );
      return;
    }
    submitting.value = true;
    try {
      const body = {
        mode: mode.value,
        prompt: prompt.value.trim(),
        params: { ...params.value },
        ...(mode.value === 'image' && image.value
          ? {
              imageBase64: image.value.dataUrl,
              imageName: image.value.name,
              previewDataUrl: image.value.dataUrl,
            }
          : {}),
        ...(mode.value === 'multiview'
          ? {
              views: Object.entries(views.value).map(([viewType, prepared]) => ({
                viewType: viewType as ViewType,
                imageBase64: prepared!.dataUrl,
                name: prepared!.name,
              })),
              previewDataUrl: Object.values(views.value)[0]?.dataUrl,
            }
          : {}),
      };
      const job = await api.createJob(body);
      followJobId = job.id;
      jobs.value = [job, ...jobs.value];
      toast('success', '任务已提交，正在排队生成');
    } catch (err) {
      toast('error', err instanceof Error ? err.message : '提交失败');
    } finally {
      submitting.value = false;
    }
  }

  async function retry(jobId: string): Promise<void> {
    try {
      const result = await api.retryJob(jobId);
      followJobId = jobId;
      toast('success', result.message);
      await refresh();
    } catch (err) {
      toast('error', err instanceof Error ? err.message : '重试失败');
    }
  }

  async function cancel(jobId: string): Promise<void> {
    try {
      const result = await api.cancelJob(jobId);
      // 远端取消是 best-effort：引擎不支持/失败时如实告诉用户"可能仍会计费"
      if (result.remote === 'ok') toast('success', '已取消任务，并已通知远端停止');
      else if (result.remote === 'not-submitted') toast('info', '已取消任务（尚未提交到远端）');
      else toast('info', result.message || '已取消本地任务，远端可能仍会计费');
      await refresh();
    } catch (err) {
      toast('error', err instanceof Error ? err.message : '取消失败');
    }
  }

  async function remove(jobId: string): Promise<void> {
    try {
      await api.deleteJob(jobId);
      if (selectedId.value === jobId) selectedId.value = null;
      toast('info', '已删除素材');
      await refresh();
    } catch (err) {
      toast('error', err instanceof Error ? err.message : '删除失败');
    }
  }

  /**
   * 批量删除素材（素材库多选后的「删除所选」）。
   *
   * 服务端逐条校验：锁定 / 进行中 / 不存在的素材放进 skipped 原样保留，
   * 其余连同转存文件一起删除。删除成功才刷新列表，跳过的会如实提示原因。
   *
   * @param ids 目标素材 id
   * @returns 服务端的删除结果；网络 / 接口失败时返回 null
   */
  async function removeMany(ids: string[]): Promise<BatchDeleteResponse | null> {
    if (ids.length === 0) return null;
    try {
      const result = await api.deleteJobs(ids);
      const deletedIds = new Set(result.deleted.map((item) => item.id));
      if (selectedId.value && deletedIds.has(selectedId.value)) selectedId.value = null;
      if (result.deleted.length > 0) {
        toast('success', `已删除 ${result.deleted.length} 个模型`);
        await refresh();
      }
      if (result.skipped.length > 0) {
        toast('error', `有 ${result.skipped.length} 个模型未删除：${result.skipped[0]!.reason}`);
      }
      return result;
    } catch (err) {
      toast('error', err instanceof Error ? err.message : '批量删除失败');
      return null;
    }
  }

  async function rename(jobId: string, name: string): Promise<void> {
    try {
      const updated = await api.renameJob(jobId, name);
      const index = jobs.value.findIndex((job) => job.id === jobId);
      if (index >= 0) jobs.value[index] = updated;
    } catch (err) {
      toast('error', err instanceof Error ? err.message : '重命名失败');
    }
  }

  /** 收藏 / 锁定：服务端确认后原地替换那一项，避免整表刷新 */
  async function setJobFlags(jobId: string, flags: { favorite?: boolean; locked?: boolean }): Promise<void> {
    const index = jobs.value.findIndex((job) => job.id === jobId);
    const previous = index >= 0 ? jobs.value[index] : null;
    // 乐观更新：按钮立即变色，失败再回滚
    if (previous) jobs.value[index] = { ...previous, ...flags };
    try {
      const updated = await api.setJobFlags(jobId, flags);
      const current = jobs.value.findIndex((job) => job.id === jobId);
      if (current >= 0) jobs.value[current] = updated;
      if (flags.locked === true) toast('info', '已锁定，删除前需要先解锁');
      if (flags.locked === false) toast('info', '已解锁');
    } catch (err) {
      if (previous) {
        const current = jobs.value.findIndex((job) => job.id === jobId);
        if (current >= 0) jobs.value[current] = previous;
      }
      toast('error', err instanceof Error ? err.message : '标记失败');
    }
  }

  async function saveApiKey(key: string, provider?: ProviderId): Promise<void> {
    settings.value = await api.saveApiKey(provider ?? params.value.provider, key);
    toast('success', 'API Key 已保存');
  }

  async function clearApiKey(provider?: ProviderId): Promise<void> {
    settings.value = await api.clearApiKey(provider ?? params.value.provider);
    toast('info', '已清除界面中保存的 API Key');
  }

  async function saveBaseUrl(baseUrl: string, provider?: ProviderId): Promise<void> {
    settings.value = await api.saveBaseUrl(provider ?? params.value.provider, baseUrl);
    toast('success', '接口域名已保存');
  }

  async function verifyApiKey(provider?: ProviderId): Promise<{ ok: boolean; message: string }> {
    const result = await api.verifyApiKey(provider ?? params.value.provider);
    toast(result.ok ? 'success' : 'error', result.message);
    return result;
  }

  /** 远端没有返回预览图时，用浏览器渲染结果回填缩略图 */
  async function uploadThumbnail(jobId: string, dataUrl: string): Promise<void> {
    try {
      const response = await api.uploadThumbnail(jobId, dataUrl);
      const job = jobs.value.find((item) => item.id === jobId);
      if (job?.asset) job.asset.thumbnailUrl = response.thumbnailUrl ?? `/files/${jobId}/thumb.png`;
    } catch {
      /* 缩略图失败不影响主流程 */
    }
  }

  watch(
    [mode, prompt, params],
    () => {
      try {
        localStorage.setItem(DRAFT_KEY, JSON.stringify({ mode: mode.value, prompt: prompt.value, params: params.value }));
      } catch {
        /* 忽略隐私模式下的写入失败 */
      }
    },
    { deep: true },
  );

  return {
    // state
    jobs,
    settings,
    queue,
    totalJobs,
    loading,
    offline,
    selectedId,
    toasts,
    pageRequest,
    requestPage,
    mode,
    prompt,
    image,
    views,
    params,
    submitting,
    wireframe,
    showGrid,
    autoRotate,
    nodeTree,
    selectedNodeIds,
    nodeKeyword,
    nodeShowBones,
    uploadQueue,
    uploading,
    uploadInfo,
    thumbnailTask,
    scanning,
    transforming,
    // getters
    selectedJob,
    selectedAsset,
    activeJobs,
    viewCount,
    canSubmit,
    thumbnailsMissing,
    regeneratingCovers,
    providers,
    activeProviderInfo,
    providerCapabilities,
    runtimeEstimate,
    providerModels,
    providerLabel,
    // actions
    setNodeTree,
    selectNode,
    clearNodeSelection,
    startPolling,
    stopPolling,
    refresh,
    select,
    setMode,
    setParams,
    setModel,
    setGenerateType,
    setPolygonType,
    setResultFormat,
    setProvider,
    setImage,
    setView,
    clearViews,
    reuseParams,
    uploadFiles,
    cancelUpload,
    clearUploadQueue,
    scanFolder,
    batchTransform,
    fillMissingThumbnails,
    regenerateCover,
    submit,
    retry,
    cancel,
    remove,
    removeMany,
    rename,
    setJobFlags,
    saveApiKey,
    clearApiKey,
    saveBaseUrl,
    verifyApiKey,
    uploadThumbnail,
    toast,
    dismissToast,
  };
});
