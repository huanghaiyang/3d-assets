/**
 * 视口显示偏好：把「模式 / 风格 / 体素参数 / 环境预设与滑杆」存到 localStorage，
 * 刷新页面后保持上次的观感，而不是每次回到影棚 + 贴图。
 *
 * 只存能被预设校验的值：枚举必须是当前 RENDER_MODES/RENDER_STYLES 里的项，
 * 环境 id 必须在预设表里，滑杆数值夹回各自范围，旧版本残留的数据也不会把界面搞坏。
 */
import { ENVIRONMENT_PRESETS, type EnvironmentId, type EnvironmentParams } from './environment';
import { RENDER_MODES, RENDER_STYLES, type RenderMode, type RenderStyle } from './displayModes';

const STORAGE_KEY = 'h3d.viewport.display.v1';

export interface ViewerPrefs {
  renderMode: RenderMode;
  renderStyle: RenderStyle;
  voxelResolution: number;
  voxelKeepColor: boolean;
  environmentId: EnvironmentId;
  environmentParams: EnvironmentParams;
  panelOpen: boolean;
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function presetDefaults(id: EnvironmentId): EnvironmentParams {
  const preset = ENVIRONMENT_PRESETS.find((item) => item.id === id) ?? ENVIRONMENT_PRESETS[0]!;
  return { ...preset.defaults };
}

export function loadViewerPrefs(): ViewerPrefs {
  const defaults: ViewerPrefs = {
    renderMode: 'textured',
    renderStyle: 'default',
    voxelResolution: 48,
    voxelKeepColor: true,
    environmentId: ENVIRONMENT_PRESETS[0]!.id,
    environmentParams: presetDefaults(ENVIRONMENT_PRESETS[0]!.id),
    panelOpen: false,
  };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<ViewerPrefs>;
    const mode = RENDER_MODES.some((item) => item.value === parsed.renderMode)
      ? (parsed.renderMode as RenderMode)
      : defaults.renderMode;
    const style = RENDER_STYLES.some((item) => item.value === parsed.renderStyle)
      ? (parsed.renderStyle as RenderStyle)
      : defaults.renderStyle;
    const envId = ENVIRONMENT_PRESETS.some((item) => item.id === parsed.environmentId)
      ? (parsed.environmentId as EnvironmentId)
      : defaults.environmentId;
    const envDefaults = presetDefaults(envId);
    const rawParams = (parsed.environmentParams ?? {}) as Partial<EnvironmentParams>;
    return {
      renderMode: mode,
      renderStyle: style,
      // 分辨率必须是 16–96 的 4 的倍数，避免存进来个 33 导致滑块位置对不上
      voxelResolution: clamp(Math.round((parsed.voxelResolution ?? defaults.voxelResolution) / 4) * 4, 16, 96, defaults.voxelResolution),
      voxelKeepColor: typeof parsed.voxelKeepColor === 'boolean' ? parsed.voxelKeepColor : defaults.voxelKeepColor,
      environmentId: envId,
      environmentParams: {
        intensity: clamp(rawParams.intensity, 0.2, 3, envDefaults.intensity),
        fog: clamp(rawParams.fog, 0, 1, envDefaults.fog),
        particles: clamp(rawParams.particles, 0, 1200, envDefaults.particles),
      },
      panelOpen: typeof parsed.panelOpen === 'boolean' ? parsed.panelOpen : defaults.panelOpen,
    };
  } catch {
    return defaults;
  }
}

export function saveViewerPrefs(prefs: ViewerPrefs): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // 隐私模式/配额满时静默失败，不影响视口本身
  }
}
