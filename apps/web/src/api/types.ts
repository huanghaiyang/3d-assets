/** 与 apps/api 的接口类型保持一致（前端只依赖这些形状） */

export type ProviderId = 'hunyuan3d' | 'hunyuan3d-local' | 'tripo3d' | 'meshy';

export type JobPhase =
  | 'queued'
  | 'submitting'
  | 'running'
  | 'downloading'
  | 'done'
  | 'failed'
  | 'canceled';

export type InputMode = 'text' | 'image' | 'multiview' | 'upload';
/** generated：生成引擎产出；uploaded：用户上传的本地模型 */
export type JobOrigin = 'generated' | 'uploaded';
export type GenerateType = 'Normal' | 'LowPoly' | 'Geometry' | 'Sketch';
export type PolygonType = 'triangle' | 'quadrilateral';
export type ResultFormat = 'OBJ' | 'GLB' | 'STL' | 'FBX' | 'USDZ';
export type ViewType = 'left' | 'right' | 'back' | 'top' | 'bottom' | 'left_front' | 'right_front';

/** 引擎能力：驱动表单裁剪与提交校验 */
export interface ProviderCapabilities {
  modes: Exclude<InputMode, 'upload'>[];
  generateTypes: GenerateType[];
  pbr: boolean;
  faceCount: boolean;
  /** 引擎自己的面数区间（省略时用工作台通用区间） */
  faceCountRange?: { min: number; max: number };
  multiview: boolean;
  formats: ResultFormat[];
}

export interface ProviderModel {
  value: string;
  label: string;
  hint?: string;
  /** 该模型不支持的生成类型（界面上禁用） */
  disabledTypes?: GenerateType[];
  /** 该模型是否支持引擎的全部扩展视角 */
  extendedViews?: boolean;
}

export interface ProviderRuntimeBucket {
  /** 面数上界（含）：当前 faceCount ≤ 该值即命中此档 */
  maxFaces: number;
  /** 预估耗时（分钟） */
  minutes: number;
  /** 该档的解码精度（octree 分辨率） */
  octree: number;
  /** 该档实际产出的面数 */
  faces?: number;
  label?: string;
}

export interface ProviderRuntimeEstimate {
  buckets: ProviderRuntimeBucket[];
  note?: string;
}

export interface ProviderSummary {
  id: ProviderId;
  label: string;
  vendor: string;
  docsUrl: string;
  keyHint: string;
  keyPrefix: string | null;
  envKeyName: string;
  envBaseUrlName: string;
  defaultBaseUrl: string;
  baseUrl: string;
  /** 是否需要 API Key；本机推理引擎为 false（前端隐藏凭据输入） */
  requiresKey: boolean;
  capabilities: ProviderCapabilities;
  models: ProviderModel[];
  defaults: GenerationParams;
  /** 运行耗时预估（本地推理引擎提供，云端为 null） */
  runtime: ProviderRuntimeEstimate | null;
  apiKeyConfigured: boolean;
  apiKeyMasked: string | null;
  apiKeySource: 'settings' | 'env' | 'none';
}

export interface GenerationParams {
  provider: ProviderId;
  /** 引擎的模型/版本标识；'' 表示用引擎默认模型 */
  model: string;
  generateType: GenerateType;
  faceCount: number;
  enablePbr: boolean;
  polygonType: PolygonType;
  resultFormat: ResultFormat | null;
}

export interface InputSummary {
  mode: InputMode;
  prompt: string;
  imageName: string | null;
  previewUrl: string | null;
  viewTypes: ViewType[];
}

export type FileRole = 'model' | 'material' | 'texture' | 'other';

export interface AssetFileEntry {
  name: string;
  size: number;
  url: string;
  role: FileRole;
}

export interface AssetFile {
  type: string;
  sourceUrl: string;
  storedName: string;
  size: number;
  wasZip: boolean;
  format: string;
  entries: AssetFileEntry[];
  primaryUrl: string | null;
  materialUrl: string | null;
}

export interface Asset {
  id: string;
  createdAt: string;
  name: string;
  prompt: string;
  mode: InputMode;
  params: GenerationParams;
  thumbnailUrl: string | null;
  previewRemoteUrl: string | null;
  files: AssetFile[];
  creditConsumed: number | null;
  creditDetails: string | null;
  bytes: number;
  /** 主模型文件的 SHA-256 摘要，用于内容级去重（跨路径 / 跨导入方式识别同文件） */
  checksum?: string;
  /** 仅「扫描文件夹导入」写入：本地来源绝对路径（重复扫描去重用） */
  sourcePath?: string;
}

export interface Job {
  id: string;
  createdAt: string;
  updatedAt: string;
  name: string;
  /** generated：生成引擎产出；uploaded：本地导入 */
  origin: JobOrigin;
  phase: JobPhase;
  params: GenerationParams;
  input: InputSummary;
  remoteJobId: string | null;
  remoteStatus: string | null;
  /** 多步引擎（如 Meshy preview → refine）的进展信息 */
  providerMeta: Record<string, string | number | boolean | null>;
  requestId: string | null;
  error: string | null;
  errorCode: string | null;
  creditConsumed: number | null;
  creditDetails: string | null;
  attempts: number;
  startedAt: string | null;
  finishedAt: string | null;
  cancelRequested: boolean;
  remoteFailed: boolean;
  /** 收藏：素材库筛选「收藏」时命中 */
  favorite: boolean;
  /** 锁定：禁止删除，需要先解锁 */
  locked: boolean;
  asset: Asset | null;
}

export interface SettingsSummary {
  activeProvider: ProviderId;
  /** 当前引擎的完整摘要（表单用它渲染参数） */
  active: ProviderSummary;
  providers: ProviderSummary[];
  defaults: GenerationParams;
  limits: {
    faceCount: { min: number; max: number; default: number };
    promptMaxChars: number;
    imageMaxBytes: number;
    maxConcurrency: number;
    pollIntervalMs: number;
  };
  enums: {
    providers: ProviderId[];
    generateTypes: GenerateType[];
    polygonTypes: PolygonType[];
    resultFormats: ResultFormat[];
    viewTypes: ViewType[];
    viewTypes31Only: ViewType[];
  };
}

export interface QueueSummary {
  active: number;
  pending: number;
  maxConcurrency: number;
  running: number;
}

export interface StateResponse {
  serverTime: number;
  jobs: Job[];
  totalJobs: number;
  assets: number;
  queue: QueueSummary;
  api: SettingsSummary;
}

export interface VerifyResponse {
  ok: boolean;
  message: string;
  requestId?: string;
}

export interface CreateJobBody {
  mode: InputMode;
  prompt: string;
  imageBase64?: string;
  imageName?: string;
  previewDataUrl?: string;
  views?: { viewType: ViewType; imageBase64: string; name: string }[];
  params: GenerationParams;
}

export interface UploadInfo {
  acceptedExtensions: string[];
  maxBytes: number;
  hint: string;
}

export interface CommitUploadResponse {
  ok: boolean;
  created: Job[];
  warnings: string[];
}

/** 轴心处理方式：none 保持原地、center 包围盒中心归零、bottom 底部中心归零 */
export type PivotMode = 'none' | 'center' | 'bottom';

/** 扫描本地文件夹导入（POST /api/library/scan-glb）的返回 */
export interface FolderScanResponse {
  ok: boolean;
  /** 单次扫描的文件数量上限 */
  limit: number;
  /** 规范化后的扫描根目录 */
  folder: string;
  /** 扫描到的 .glb 总数（含跳过 / 失败的） */
  scanned: number;
  created: Job[];
  /** 跳过总数（= skippedByPath + skippedByContent） */
  skipped: number;
  /** 来源路径已导入过（路径级去重） */
  skippedByPath?: number;
  /** 主模型文件的 SHA-256 已存在（内容级去重） */
  skippedByContent?: number;
  failed: Array<{ name: string; path: string; error: string }>;
  /** 超过单次上限、未处理的文件数 */
  overflow: number;
}

/** 批量修正中心点 / 朝向（POST /api/library/transform）的返回 */
export interface BatchTransformResponse {
  ok: boolean;
  transformed: Array<{
    id: string;
    name: string;
    /** 实际施加的绕 Y 旋转角度（度） */
    yawDeg: number;
    pivot: PivotMode;
    /** 变换前模型的世界包围盒尺寸 */
    size: [number, number, number];
    /** 是否真正改写了文件；false 表示本来就是目标状态，无需重建封面 */
    changed: boolean;
  }>;
  skipped: Array<{ id: string; name: string; reason: string }>;
}

/** 批量删除素材（POST /api/library/delete）的返回 */
export interface BatchDeleteResponse {
  ok: boolean;
  deleted: Array<{ id: string; name: string }>;
  /** 未删除的素材（锁定 / 进行中 / 已不存在）及原因 */
  skipped: Array<{ id: string; name: string; reason: string }>;
}

/** 顶栏硬件监控条的数据（/api/system/stats） */
export interface SystemStats {
  ts: number;
  cpu: {
    /** 0-100 */
    usage: number;
    cores: number;
    model: string;
    load1: number;
  };
  memory: {
    usedBytes: number;
    totalBytes: number;
    /** 0-100 */
    usage: number;
  };
  gpu: {
    name: string;
    /** 0-100 */
    utilization: number;
    memUsedMb: number;
    memTotalMb: number;
    /** 0-100 */
    memUsage: number;
    temperatureC: number | null;
    powerW: number | null;
    fanPercent: number | null;
  } | null;
  disk: {
    mount: string;
    freeBytes: number;
    totalBytes: number;
    /** 0-100 */
    usage: number;
  } | null;
}
