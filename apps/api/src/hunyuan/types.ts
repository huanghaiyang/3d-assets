/**
 * 腾讯混元生3D —— OpenAI 兼容接口的线上数据结构。
 *
 * 接口域名: https://api.ai3d.cloud.tencent.com
 *   POST /v1/ai3d/submit   提交混元生3D专业版任务
 *   POST /v1/ai3d/query    查询混元生3D专业版任务
 * 鉴权:     Authorization: sk-xxxxx
 *
 * 参考文档:
 *   https://cloud.tencent.com/document/product/1804/126189  (OpenAI 兼容接口调用示例)
 *   https://cloud.tencent.com/document/product/1804/123447  (提交任务参数)
 *   https://cloud.tencent.com/document/product/1804/123448  (查询任务返回)
 *
 * 注意：工作台自己的枚举（GenerateType / PolygonType / ResultFormat / ViewType）
 * 定义在 store/types.ts，这里是混元的线上协议。
 */

import type { GenerateType, PolygonType, ResultFormat, RemoteJobStatus, ViewType } from '../store/types.js';

export type { RemoteJobStatus };

/**
 * 混元生3D 模型版本，按「新 → 旧」排列：
 * 第一项即当前默认版本，界面也按这个顺序展示。
 */
export const MODEL_VERSIONS = ['3.1', '3.0'] as const;
export type ModelVersion = (typeof MODEL_VERSIONS)[number];

/** 默认模型版本（线上接口里能力最强的版本） */
export const DEFAULT_MODEL_VERSION: ModelVersion = '3.1';

/** 版本之间的能力差异：接口按差异裁剪参数，界面据此禁用选项 */
export interface ModelVersionCapability {
  version: ModelVersion;
  label: string;
  hint: string;
  /** 是否支持 LowPoly（智能拓扑） */
  lowPoly: boolean;
  /** 是否支持 Sketch（草图 / 线稿） */
  sketch: boolean;
  /** 该版本额外的多视角（3.1 起开放八视图） */
  extraViews: readonly ViewType[];
}

export const MODEL_VERSION_CAPABILITIES: Record<ModelVersion, ModelVersionCapability> = {
  '3.1': {
    version: '3.1',
    label: '3.1',
    hint: '几何与纹理质量更好，支持八视图；不支持智能拓扑与草图',
    lowPoly: false,
    sketch: false,
    extraViews: ['top', 'bottom', 'left_front', 'right_front'],
  },
  '3.0': {
    version: '3.0',
    label: '3.0',
    hint: '支持全部生成类型（含智能拓扑 / 草图），不支持八视图',
    lowPoly: true,
    sketch: true,
    extraViews: [],
  },
};

/** 3.1 及之后版本才支持的多视角（前端标注用） */
export const VIEW_TYPES_31_ONLY: readonly ViewType[] = MODEL_VERSION_CAPABILITIES['3.1'].extraViews;

export interface MultiViewImage {
  ViewType?: ViewType;
  ViewImageUrl?: string;
  ViewImageBase64?: string;
}

export interface SubmitJobRequest {
  Model?: ModelVersion;
  /** 文生3D 提示词。与 ImageBase64 / ImageUrl 互斥（Sketch 模式除外） */
  Prompt?: string;
  /** 输入图 base64（不含 data URI 前缀） */
  ImageBase64?: string;
  ImageUrl?: string;
  MultiViewImages?: MultiViewImage[];
  EnablePBR?: boolean;
  FaceCount?: number;
  GenerateType?: GenerateType;
  PolygonType?: PolygonType;
  ResultFormat?: ResultFormat;
}

export interface SubmitJobData {
  /** 任务 ID，有效期 24 小时 */
  jobId: string;
  requestId: string;
}

export interface File3D {
  Type?: string;
  /** 文件下载地址，有效期 24 小时 */
  Url?: string;
  PreviewImageUrl?: string;
}

export interface QueryJobData {
  status: RemoteJobStatus;
  errorCode?: string;
  errorMessage?: string;
  files: File3D[];
  creditConsumed?: number;
  /** 形如 {"GenerateType-Normal":20,"Pbr":10} */
  creditDetails?: string;
  requestId?: string;
}
