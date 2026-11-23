/**
 * 预设环境：把「室内 / 夜晚 / 森林 / 沙漠 / 海滩 / 雨林 / 雨天 / 雪天 / 沙尘」这些场景，
 * 统一抽象成「背景色 + 雾 + 三盏灯的颜色与强度 + 地面色调 + 天气粒子」。
 *
 * 每个环境都给一套默认参数，面板上再暴露三个滑杆（光照强度 / 雾浓度 / 颗粒密度），
 * 用户能在预设基础上微调，不必每个环境写一遍表单。
 */
import * as THREE from 'three';

export type EnvironmentId =
  | 'studio'
  | 'indoor'
  | 'night'
  | 'forest'
  | 'desert'
  | 'beach'
  | 'rainforest'
  | 'rain'
  | 'snow'
  | 'dust';

export type WeatherKind = 'rain' | 'snow' | 'dust' | null;

export interface EnvironmentParams {
  /** 光照强度倍数 0.2–3 */
  intensity: number;
  /** 雾浓度 0–1 */
  fog: number;
  /** 天气粒子数量（0–2000），无天气的环境下这个值不起作用 */
  particles: number;
}

export interface EnvironmentPreset {
  id: EnvironmentId;
  label: string;
  background: number;
  fogColor: number;
  /** 雾的基础密度（再乘以 params.fog） */
  fogDensity: number;
  hemiSky: number;
  hemiGround: number;
  hemiIntensity: number;
  keyColor: number;
  keyIntensity: number;
  rimColor: number;
  rimIntensity: number;
  /** 地面（网格与接影平面）的色调 */
  groundTint: number;
  weather: WeatherKind;
  /** 环境反射强度 */
  envIntensity: number;
  defaults: EnvironmentParams;
  hint: string;
}

export const ENVIRONMENT_PRESETS: EnvironmentPreset[] = [
  {
    id: 'studio',
    label: '影棚',
    background: 0x1b1e25,
    fogColor: 0x1b1e25,
    fogDensity: 0.008,
    hemiSky: 0xffffff,
    hemiGround: 0x404652,
    hemiIntensity: 1.15,
    keyColor: 0xffffff,
    keyIntensity: 2.1,
    rimColor: 0xbcd0ff,
    rimIntensity: 0.75,
    groundTint: 0xffffff,
    weather: null,
    envIntensity: 0.85,
    defaults: { intensity: 1, fog: 0.2, particles: 0 },
    hint: '默认工作台打光，看材质最准',
  },
  {
    id: 'indoor',
    label: '室内',
    background: 0x23212a,
    fogColor: 0x2b2733,
    fogDensity: 0.03,
    hemiSky: 0xffe8cf,
    hemiGround: 0x4a4038,
    hemiIntensity: 0.85,
    keyColor: 0xffd9a8,
    keyIntensity: 1.5,
    rimColor: 0x8fa8d8,
    rimIntensity: 0.45,
    groundTint: 0xd8c7b4,
    weather: null,
    envIntensity: 0.55,
    defaults: { intensity: 0.9, fog: 0.3, particles: 0 },
    hint: '暖色室内光，适合家具 / 陈设',
  },
  {
    id: 'night',
    label: '夜晚',
    background: 0x070a14,
    fogColor: 0x0a1020,
    fogDensity: 0.05,
    hemiSky: 0x35507f,
    hemiGround: 0x0a0e16,
    hemiIntensity: 0.62,
    keyColor: 0xa8c0ff,
    keyIntensity: 1.25,
    rimColor: 0x6ee7ff,
    rimIntensity: 0.9,
    groundTint: 0x5a6a8c,
    weather: null,
    envIntensity: 0.35,
    defaults: { intensity: 1, fog: 0.6, particles: 0 },
    hint: '冷月光，剪影感强',
  },
  {
    id: 'forest',
    label: '森林',
    background: 0x13231a,
    fogColor: 0x1b3325,
    fogDensity: 0.045,
    hemiSky: 0xcfe6a8,
    hemiGround: 0x2b3a24,
    hemiIntensity: 0.9,
    keyColor: 0xfff2c4,
    keyIntensity: 1.6,
    rimColor: 0x8fd68a,
    rimIntensity: 0.6,
    groundTint: 0x7a8f5a,
    weather: null,
    envIntensity: 0.5,
    defaults: { intensity: 1, fog: 0.45, particles: 0 },
    hint: '林间散射光，偏绿',
  },
  {
    id: 'desert',
    label: '沙漠',
    background: 0x2a2118,
    fogColor: 0x4a3b28,
    fogDensity: 0.05,
    hemiSky: 0xffe0b0,
    hemiGround: 0x6a5136,
    hemiIntensity: 1.2,
    keyColor: 0xffcf8a,
    keyIntensity: 2.2,
    rimColor: 0xffb06a,
    rimIntensity: 0.7,
    groundTint: 0xc2a173,
    weather: null,
    envIntensity: 0.5,
    defaults: { intensity: 1.2, fog: 0.5, particles: 0 },
    hint: '强直射光 + 沙色反光',
  },
  {
    id: 'beach',
    label: '海滩',
    background: 0x1a2a33,
    fogColor: 0x3f6b7a,
    fogDensity: 0.035,
    hemiSky: 0xd8f2ff,
    hemiGround: 0x7a8f8a,
    hemiIntensity: 1.25,
    keyColor: 0xfff6e0,
    keyIntensity: 2,
    rimColor: 0x7fd8ff,
    rimIntensity: 0.85,
    groundTint: 0xd9cdae,
    weather: null,
    envIntensity: 0.9,
    defaults: { intensity: 1.15, fog: 0.35, particles: 0 },
    hint: '海面反光，蓝白高光',
  },
  {
    id: 'rainforest',
    label: '雨林',
    background: 0x0e1f1a,
    fogColor: 0x123029,
    fogDensity: 0.055,
    hemiSky: 0xb6f0c8,
    hemiGround: 0x1f3326,
    hemiIntensity: 0.85,
    keyColor: 0xd9ffd6,
    keyIntensity: 1.4,
    rimColor: 0x4fe0a8,
    rimIntensity: 0.75,
    groundTint: 0x5d7a4e,
    weather: null,
    envIntensity: 0.55,
    defaults: { intensity: 0.95, fog: 0.55, particles: 0 },
    hint: '潮湿浓雾、青绿色补光',
  },
  {
    id: 'rain',
    label: '雨天',
    background: 0x101720,
    fogColor: 0x1c2a38,
    fogDensity: 0.06,
    hemiSky: 0xb7c9dd,
    hemiGround: 0x2b3542,
    hemiIntensity: 0.8,
    keyColor: 0xcfe0ff,
    keyIntensity: 1.1,
    rimColor: 0x8fb8e0,
    rimIntensity: 0.6,
    groundTint: 0x6c7b8c,
    weather: 'rain',
    envIntensity: 0.4,
    defaults: { intensity: 0.85, fog: 0.65, particles: 1200 },
    hint: '冷调光 + 雨丝，地面湿感',
  },
  {
    id: 'snow',
    label: '雪天',
    background: 0x5d6f84,
    fogColor: 0x8ea3b8,
    fogDensity: 0.05,
    hemiSky: 0xe8f4ff,
    hemiGround: 0x8fa3b8,
    hemiIntensity: 1.3,
    keyColor: 0xf2f8ff,
    keyIntensity: 1.4,
    rimColor: 0xbcd8ff,
    rimIntensity: 0.7,
    groundTint: 0xdde8f5,
    weather: 'snow',
    envIntensity: 0.75,
    defaults: { intensity: 1.1, fog: 0.55, particles: 900 },
    hint: '高亮雪面 + 飘雪',
  },
  {
    id: 'dust',
    label: '沙尘',
    background: 0x2b2420,
    fogColor: 0x6a5138,
    fogDensity: 0.075,
    hemiSky: 0xf0cf9a,
    hemiGround: 0x6a5338,
    hemiIntensity: 1,
    keyColor: 0xffdc9a,
    keyIntensity: 1.6,
    rimColor: 0xffb371,
    rimIntensity: 0.55,
    groundTint: 0xa88a5f,
    weather: 'dust',
    envIntensity: 0.35,
    defaults: { intensity: 1, fog: 0.75, particles: 1000 },
    hint: '低能见度、黄褐色浮尘',
  },
];

export function findPreset(id: EnvironmentId): EnvironmentPreset {
  return ENVIRONMENT_PRESETS.find((preset) => preset.id === id) ?? ENVIRONMENT_PRESETS[0]!;
}

/** 视口里需要被环境改动的对象句柄 */
export interface EnvironmentTargets {
  scene: THREE.Scene;
  grid: THREE.GridHelper;
  shadowPlane: THREE.Mesh;
  hemisphere: THREE.HemisphereLight;
  keyLight: THREE.DirectionalLight;
  rimLight: THREE.DirectionalLight;
  weather: WeatherLayer;
}

/** 按预设 + 参数把环境写进场景 */
export function applyEnvironment(targets: EnvironmentTargets, id: EnvironmentId, params: EnvironmentParams): void {
  const preset = findPreset(id);
  const { scene, grid, shadowPlane, hemisphere, keyLight, rimLight, weather } = targets;

  const background = new THREE.Color(preset.background);
  scene.background = background;

  const fogDensity = preset.fogDensity * Math.max(0, params.fog) * 1.4;
  if (fogDensity > 0.0002) {
    scene.fog = new THREE.FogExp2(new THREE.Color(preset.fogColor), fogDensity);
  } else {
    scene.fog = null;
  }

  hemisphere.color.setHex(preset.hemiSky);
  hemisphere.groundColor.setHex(preset.hemiGround);
  hemisphere.intensity = preset.hemiIntensity * params.intensity;

  keyLight.color.setHex(preset.keyColor);
  keyLight.intensity = preset.keyIntensity * params.intensity;

  rimLight.color.setHex(preset.rimColor);
  rimLight.intensity = preset.rimIntensity * params.intensity;

  scene.environmentIntensity = preset.envIntensity;

  // 网格用顶点色画，材质 color 会乘上去，正好当「地面色调」用
  const gridMaterials = Array.isArray(grid.material) ? grid.material : [grid.material];
  for (const material of gridMaterials) {
    (material as THREE.LineBasicMaterial).color.setHex(preset.groundTint);
    material.opacity = 0.55 + params.intensity * 0.2;
  }

  const shadowMaterial = shadowPlane.material as THREE.ShadowMaterial;
  shadowMaterial.opacity = 0.18 + 0.12 * Math.min(1, params.intensity);

  weather.set(preset.weather, params.particles);
}

/**
 * 天气粒子层：雨丝用线段、雪与尘用点。
 * 只有一个实例，切换环境时换 kind 与数量；没有天气时整层不渲染。
 */
/** 雪/尘用的圆形软粒子贴图：纯 Points 默认是方块，近距离会看出方角 */
let dotTexture: THREE.Texture | null = null;
function getDotTexture(): THREE.Texture {
  if (dotTexture) return dotTexture;
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const gradient = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    gradient.addColorStop(0, 'rgba(255,255,255,1)');
    gradient.addColorStop(0.45, 'rgba(255,255,255,0.85)');
    gradient.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, size, size);
  }
  dotTexture = new THREE.CanvasTexture(canvas);
  dotTexture.colorSpace = THREE.SRGBColorSpace;
  return dotTexture;
}

export class WeatherLayer {
  private readonly group = new THREE.Group();
  private rain: THREE.LineSegments | null = null;
  private dots: THREE.Points | null = null;
  private kind: WeatherKind = null;
  private velocities: Float32Array = new Float32Array(0);
  private phases: Float32Array = new Float32Array(0);
  private area = 24;

  constructor(scene: THREE.Scene) {
    this.group.name = 'weather-layer';
    scene.add(this.group);
  }

  set(kind: WeatherKind, count: number): void {
    if (this.kind === kind && count === this.currentCount) return;
    this.kind = kind;
    this.currentCount = count;
    this.dispose();
    if (!kind || count <= 0) return;

    if (kind === 'rain') this.buildRain(count);
    else this.buildDots(count, kind);
  }

  private currentCount = -1;

  private buildRain(count: number): void {    const positions = new Float32Array(count * 6);
    this.velocities = new Float32Array(count);
    this.phases = new Float32Array(count);
    for (let i = 0; i < count; i += 1) {
      const x = (Math.random() - 0.5) * this.area;
      const z = (Math.random() - 0.5) * this.area;
      const y = Math.random() * 12;
      const length = 0.35 + Math.random() * 0.5;
      positions.set([x, y, z, x + 0.02, y - length, z + 0.01], i * 6);
      this.velocities[i] = 8 + Math.random() * 6;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const material = new THREE.LineBasicMaterial({
      color: 0xa9c4e3,
      transparent: true,
      opacity: 0.55,
    });
    this.rain = new THREE.LineSegments(geometry, material);
    this.rain.frustumCulled = false;
    this.group.add(this.rain);
  }

  private buildDots(count: number, kind: 'snow' | 'dust'): void {
    const positions = new Float32Array(count * 3);
    this.velocities = new Float32Array(count);
    this.phases = new Float32Array(count);
    for (let i = 0; i < count; i += 1) {
      positions[i * 3] = (Math.random() - 0.5) * this.area;
      positions[i * 3 + 1] = Math.random() * 10;
      positions[i * 3 + 2] = (Math.random() - 0.5) * this.area;
      this.velocities[i] = kind === 'snow' ? 0.6 + Math.random() * 0.9 : 0.2 + Math.random() * 0.5;
      this.phases[i] = Math.random() * Math.PI * 2;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const material = new THREE.PointsMaterial({
      color: kind === 'snow' ? 0xffffff : 0xc9a877,
      size: kind === 'snow' ? 0.16 : 0.2,
      map: getDotTexture(),
      alphaTest: 0.02,
      transparent: true,
      opacity: kind === 'snow' ? 0.9 : 0.62,
      sizeAttenuation: true,
      depthWrite: false,
    });
    this.dots = new THREE.Points(geometry, material);
    this.dots.frustumCulled = false;
    this.dots.userData.kind = kind;
    this.group.add(this.dots);
  }

  /** 每帧推进：雨丝下落、雪花缓慢飘、沙尘横向漂 */
  update(delta: number, time: number): void {
    if (this.kind === null) return;

    if (this.rain) {
      const attribute = this.rain.geometry.getAttribute('position') as THREE.BufferAttribute;
      const array = attribute.array as Float32Array;
      for (let i = 0; i < this.velocities.length; i += 1) {
        const offset = i * 6;
        const drop = this.velocities[i]! * delta;
        array[offset + 1] -= drop;
        array[offset + 4] -= drop;
        if (array[offset + 4] < -0.2) {
          const y = 10 + Math.random() * 4;
          array[offset + 1] = y;
          array[offset + 4] = y - (0.35 + Math.random() * 0.5);
        }
      }
      attribute.needsUpdate = true;
      return;
    }

    if (!this.dots) return;
    const attribute = this.dots.geometry.getAttribute('position') as THREE.BufferAttribute;
    const array = attribute.array as Float32Array;
    const snow = this.dots.userData.kind === 'snow';
    for (let i = 0; i < this.velocities.length; i += 1) {
      const offset = i * 3;
      array[offset + 1] -= this.velocities[i]! * delta;
      // 雪：左右轻摆；尘：整体向一个方向漂
      if (snow) array[offset] += Math.sin(time * 1.4 + this.phases[i]!) * delta * 0.35;
      else array[offset] += delta * 0.5;
      if (array[offset + 1] < -0.2) {
        array[offset + 1] = snow ? 8 + Math.random() * 3 : 0.2 + Math.random() * 3;
      }
      if (array[offset] > this.area / 2) array[offset] = -this.area / 2;
    }
    attribute.needsUpdate = true;
  }

  get activeKind(): WeatherKind {
    return this.kind;
  }

  get isVisible(): boolean {
    return this.group.visible && this.kind !== null;
  }

  setVisible(visible: boolean): void {
    this.group.visible = visible;
  }

  private dispose(): void {
    for (const child of [...this.group.children]) {
      this.group.remove(child);
      const object = child as THREE.Mesh;
      object.geometry?.dispose();
      const material = object.material;
      if (Array.isArray(material)) material.forEach((item) => item.dispose());
      else material?.dispose();
    }
    this.rain = null;
    this.dots = null;
  }
}
