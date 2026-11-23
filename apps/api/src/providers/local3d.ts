/**
 * 生成引擎：本地混元 3D（hunyuan3d-local）。
 *
 * 不走任何云端接口：直接把参考图交给本机的 Hunyuan3D-2mini 推理脚本
 * （默认 `D:\hunyuan3d\run_shape.py`，turbo + FlashVDM + octree 256），
 * 输出 **白模 GLB**（本机 6GB 显存跑不了贴图链路，所以固定 Geometry）。
 *
 * 契约上和云端引擎一致：submit 起一个本地任务，query 轮询进程状态，
 * download 读取本地产出的 GLB；进程调度与排队由 services/local3dRunner 负责。
 */

import fs from 'node:fs/promises';
import { newId } from '../lib/ids.js';
import {
  DEFAULT_PARAMS,
  FACE_COUNT_DEFAULT,
  type GenerationParams,
} from '../store/types.js';
import {
  ProviderError,
  type GenerationProvider,
  type ProviderContext,
  type ProviderFile,
  type ProviderInfo,
  type ProviderInput,
  type ProviderQueryResult,
  type ProviderSubmitResult,
  type ProviderVerifyResult,
} from './types.js';
import { cancelLocalRun, inspectLocal3d, localFileUrl, localPathFromUrl, queryLocalRun, submitLocalRun } from '../services/local3dRunner.js';

/** 精度档位：解码分辨率（octree）决定实际面数与耗时 */
interface QualityPreset {
  octree: number;
  chunks: number;
  steps: number;
  /** 该档位在本机实测的面数与耗时（用于按面数估算时间） */
  faces: number;
  minutes: number;
}

const QUALITY_PRESETS: Record<'quality' | 'fast', QualityPreset> = {
  quality: { octree: 256, chunks: 20_000, steps: 5, faces: 292_856, minutes: 15 },
  fast: { octree: 192, chunks: 60_000, steps: 5, faces: 166_444, minutes: 7 },
};

/** 面数分界：≤ 该值走 192（约 17 万面），更高走 256（约 29 万面） */
const FACE_COUNT_SPLIT = 220_000;

/** 本地推理能稳定达到的面数区间（再高只能靠 256 档，做不到更大） */
const LOCAL_FACES_MIN = 80_000;
const LOCAL_FACES_MAX = 300_000;

const DEFAULT_MODEL = 'auto';

function presetForFaceCount(faceCount: number): QualityPreset {
  return faceCount <= FACE_COUNT_SPLIT ? QUALITY_PRESETS.fast : QUALITY_PRESETS.quality;
}

const INFO: ProviderInfo = {
  id: 'hunyuan3d-local',
  label: '本地混元',
  vendor: '本机 GPU',
  docsUrl: 'https://github.com/Tencent-Hunyuan/Hunyuan3D-2',
  keyHint: '在本机 GPU 上运行 Hunyuan3D-2mini（白模），不需要 API Key',
  keyPrefix: null,
  envKeyName: '',
  envBaseUrlName: '',
  defaultBaseUrl: '',
  requiresKey: false,
  capabilities: {
    modes: ['image'],
    // 本地模型只有几何分支：固定白模，没有贴图 / 智能拓扑 / 草图
    generateTypes: ['Geometry'],
    pbr: false,
    // 面数决定走哪一档精度（192 / 256），并据此给出耗时预估
    faceCount: true,
    faceCountRange: { min: LOCAL_FACES_MIN, max: LOCAL_FACES_MAX },
    multiview: false,
    formats: ['GLB'],
  },
  models: [
    {
      value: DEFAULT_MODEL,
      label: '按面数自动',
      hint: '≤22 万面走 octree 192（约 17 万面），更高走 256（约 29 万面）',
    },
  ],
  runtime: {
    buckets: [
      {
        maxFaces: FACE_COUNT_SPLIT,
        minutes: QUALITY_PRESETS.fast.minutes,
        octree: QUALITY_PRESETS.fast.octree,
        faces: QUALITY_PRESETS.fast.faces,
        label: '快档 · 约 17 万面',
      },
      {
        maxFaces: LOCAL_FACES_MAX,
        minutes: QUALITY_PRESETS.quality.minutes,
        octree: QUALITY_PRESETS.quality.octree,
        faces: QUALITY_PRESETS.quality.faces,
        label: '精档 · 约 29 万面',
      },
    ],
    note: '含模型加载约 1 分钟，不含排队；显卡被其它程序占用时会更久',
  },
  defaults: {
    ...DEFAULT_PARAMS,
    provider: 'hunyuan3d-local',
    model: DEFAULT_MODEL,
    generateType: 'Geometry',
    enablePbr: false,
    faceCount: QUALITY_PRESETS.fast.faces,
    resultFormat: 'GLB',
  },
};

function clampFaceCount(faceCount: number): number {
  if (!Number.isFinite(faceCount)) return QUALITY_PRESETS.fast.faces;
  return Math.min(LOCAL_FACES_MAX, Math.max(LOCAL_FACES_MIN, Math.round(faceCount)));
}

function imageExtension(name: string | null): string {
  const match = name ? /\.(png|jpe?g|webp)$/i.exec(name) : null;
  return match ? match[1]!.toLowerCase().replace('jpeg', 'jpg') : 'png';
}

export const local3dProvider: GenerationProvider = {
  info: INFO,

  normalizeParams(params: GenerationParams): GenerationParams {
    return {
      ...params,
      provider: 'hunyuan3d-local',
      model: DEFAULT_MODEL,
      // 本地链路只产白模，且只导 GLB：其余选项在界面上隐藏，这里兜底
      generateType: 'Geometry',
      enablePbr: false,
      resultFormat: 'GLB',
      faceCount: clampFaceCount(params.faceCount),
    };
  },

  async submit(_ctx: ProviderContext, params: GenerationParams, input: ProviderInput): Promise<ProviderSubmitResult> {
    const image = input.image;
    if (!image) {
      throw new ProviderError('本地混元只支持图生3D，请上传一张参考图', 'InvalidParameter.ImageRequired');
    }

    const faceCount = clampFaceCount(params.faceCount);
    const preset = presetForFaceCount(faceCount);
    const remoteJobId = newId('loc');
    try {
      await submitLocalRun(remoteJobId, {
        image: Buffer.from(image.base64, 'base64'),
        imageExt: imageExtension(image.name),
        octree: preset.octree,
        chunks: preset.chunks,
        steps: preset.steps,
        // 6GB 卡实测：加载 DIT 时可用显存低于 ~2.4GB 会直接 CUDA 崩溃，先拦住
        minFreeVramMb: 2_400,
      });
    } catch (err) {
      throw new ProviderError(`无法提交本地推理：${(err as Error).message}`, 'LocalSubmitFailed');
    }
    return {
      remoteJobId,
      requestId: null,
      meta: {
        octree: preset.octree,
        preset: preset.octree === QUALITY_PRESETS.fast.octree ? 'fast' : 'quality',
        faceCount,
        estimateMinutes: preset.minutes,
      },
    };
  },

  async query(_ctx: ProviderContext, remoteJobId: string): Promise<ProviderQueryResult> {
    const snapshot = await queryLocalRun(remoteJobId);
    if (snapshot.state === 'waiting') {
      return { status: 'WAIT', remoteStatus: 'queued', progress: 0, meta: { remoteStatus: 'queued' } };
    }
    if (snapshot.state === 'running') {
      return {
        status: 'RUN',
        remoteStatus: 'running',
        progress: snapshot.progress,
        meta: { remoteStatus: 'running', progress: snapshot.progress },
      };
    }
    if (snapshot.state === 'failed') {
      return {
        status: 'FAIL',
        remoteStatus: 'failed',
        errorCode: 'Local3d.Failed',
        errorMessage: snapshot.error ?? '本地推理失败',
      };
    }
    if (snapshot.state === 'canceled') {
      return {
        status: 'FAIL',
        remoteStatus: 'canceled',
        errorCode: 'Local3d.Canceled',
        errorMessage: '本地推理已取消',
      };
    }

    const outPath = snapshot.outPath;
    if (!outPath) {
      return {
        status: 'FAIL',
        remoteStatus: 'failed',
        errorCode: 'Local3d.NoOutput',
        errorMessage: '本地推理结束但没有产出 GLB',
      };
    }
    const files: ProviderFile[] = [
      { type: 'GLB', url: localFileUrl(outPath), previewImageUrl: null },
    ];
    return {
      status: 'DONE',
      remoteStatus: 'done',
      progress: 100,
      files,
      meta: { remoteStatus: 'done', progress: 100 },
    };
  },

  async download(_ctx: ProviderContext, url: string): Promise<{ buffer: Buffer; contentType: string }> {
    const filePath = localPathFromUrl(url);
    if (!filePath) throw new ProviderError(`不是本引擎产出的文件路径：${url}`, 'LocalFile.InvalidPath');
    try {
      const buffer = await fs.readFile(filePath);
      return { buffer, contentType: 'model/gltf-binary' };
    } catch (err) {
      throw new ProviderError(`读取本地结果失败：${(err as Error).message}`, 'LocalFile.NotFound');
    }
  },

  async verify(): Promise<ProviderVerifyResult> {
    return inspectLocal3d();
  },

  /** 取消就是杀进程（taskkill /T 会连带结束 python 子进程） */
  async cancel(_ctx: ProviderContext, remoteJobId: string): Promise<boolean> {
    return cancelLocalRun(remoteJobId);
  },
};
