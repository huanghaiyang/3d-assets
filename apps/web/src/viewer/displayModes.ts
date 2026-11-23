/**
 * 视口的显示模式与显示风格。
 *
 * 两层互相正交：
 *   模式（mode）  —— 贴图 / 白模 / 法线 / 线框，决定「看什么」
 *   风格（style） —— 无光照 / 卡通 / 素描 / 全息，决定「怎么画」，只作用于贴图与白模
 *
 * 实现方式：不改几何，只按网格换材质；每个网格第一次换之前把原材质存进 userData，
 * 切回「贴图 + 默认」时原样还回去，避免反复克隆造成泄漏。
 */
import * as THREE from 'three';

export type RenderMode = 'textured' | 'clay' | 'normal' | 'wireframe';
export type RenderStyle = 'default' | 'unlit' | 'toon' | 'sketch' | 'holo';

export const RENDER_MODES: { value: RenderMode; label: string; hint: string }[] = [
  { value: 'textured', label: '贴图', hint: '原始 PBR 材质' },
  { value: 'clay', label: '白模', hint: '去掉贴图的素模，看结构' },
  { value: 'normal', label: '法线', hint: '按法线方向着色，检查表面是否平滑' },
  { value: 'wireframe', label: '线框', hint: '仅显示三角网线框' },
];

export const RENDER_STYLES: { value: RenderStyle; label: string; hint: string }[] = [
  { value: 'default', label: '标准', hint: '正常打光' },
  { value: 'unlit', label: '无光照', hint: '不做光照计算，颜色即贴图本色' },
  { value: 'toon', label: '卡通', hint: '三段色阶的赛璐璐质感' },
  { value: 'sketch', label: '素描', hint: '屏幕空间排线 + 轮廓线' },
  { value: 'holo', label: '全息', hint: '菲涅尔边缘光 + 扫描线，半透明叠加' },
];

const ORIGINAL_KEY = '__viewerOriginalMaterial';
const CLAY_COLOR = 0xe6e9ee;

/** 三种风格共用的渐变色阶（卡通用） */
let toonGradient: THREE.DataTexture | null = null;
function gradientMap(): THREE.DataTexture {
  if (toonGradient) return toonGradient;
  const data = new Uint8Array([40, 120, 200, 255]);
  const texture = new THREE.DataTexture(data, data.length, 1, THREE.RedFormat);
  texture.minFilter = THREE.NearestFilter;
  texture.magFilter = THREE.NearestFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  toonGradient = texture;
  return texture;
}

const SKETCH_VERT = /* glsl */ `
varying vec3 vNormalWorld;
varying vec3 vViewDir;
void main() {
  vec4 world = modelMatrix * vec4(position, 1.0);
  vNormalWorld = normalize(mat3(modelMatrix) * normal);
  vViewDir = normalize(cameraPosition - world.xyz);
  gl_Position = projectionMatrix * viewMatrix * world;
}
`;

const SKETCH_FRAG = /* glsl */ `
uniform vec3 uPaper;
uniform vec3 uInk;
uniform float uPixelRatio;
varying vec3 vNormalWorld;
varying vec3 vViewDir;

// 屏幕空间排线：sin 做条纹，再按阈值切成细线，方向固定不随旋转抖动
float hatch(vec2 p, float angle, float freq) {
  vec2 dir = vec2(cos(angle), sin(angle));
  float v = dot(p, dir) * freq;
  return smoothstep(0.42, 0.5, abs(sin(v)));
}

void main() {
  vec3 n = normalize(vNormalWorld);
  vec3 lightDir = normalize(vec3(0.35, 0.85, 0.4));
  // 抬一个底：纯背面不压到死黑，排线才看得见
  float lambert = clamp(dot(n, lightDir) * 0.9 + 0.34, 0.0, 1.0);
  float darkness = 1.0 - lambert;

  // 高分屏上 gl_FragCoord 是物理像素，除以 devicePixelRatio 才能保持线宽一致
  vec2 p = gl_FragCoord.xy / max(1.0, uPixelRatio);
  float lines = 0.0;
  if (darkness > 0.2) lines = max(lines, hatch(p, 0.78, 0.30));
  if (darkness > 0.42) lines = max(lines, hatch(p, -0.62, 0.42));
  if (darkness > 0.62) lines = max(lines, hatch(p, 0.26, 0.56));

  float ink = clamp(darkness * 0.5 + lines * 0.55, 0.0, 0.88);
  // 掠射角加一道轮廓线，让剪影清楚
  float edge = pow(1.0 - abs(dot(n, normalize(vViewDir))), 3.0);
  ink = clamp(ink + edge * 0.85, 0.0, 1.0);
  vec3 color = mix(uPaper, uInk, ink);
  gl_FragColor = vec4(color, 1.0);
}
`;

const HOLO_VERT = /* glsl */ `
varying vec3 vNormalView;
varying vec3 vViewPos;
varying vec3 vWorldPos;
void main() {
  vec4 viewPos = viewMatrix * modelMatrix * vec4(position, 1.0);
  vViewPos = viewPos.xyz;
  vNormalView = normalize(normalMatrix * normal);
  vWorldPos = (modelMatrix * vec4(position, 1.0)).xyz;
  gl_Position = projectionMatrix * viewPos;
}
`;

const HOLO_FRAG = /* glsl */ `
uniform vec3 uTint;
varying vec3 vNormalView;
varying vec3 vViewPos;
varying vec3 vWorldPos;
void main() {
  vec3 n = normalize(vNormalView);
  vec3 v = normalize(-vViewPos);
  float fresnel = pow(1.0 - abs(dot(n, v)), 2.2);
  float scan = 0.5 + 0.5 * sin(vWorldPos.y * 140.0);
  float body = 0.16 + fresnel * 1.15 + scan * 0.12;
  gl_FragColor = vec4(uTint * body, clamp(0.18 + fresnel * 0.9, 0.0, 1.0));
}
`;

function createSketchMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uPaper: { value: new THREE.Color(0xf2f0ea) },
      uInk: { value: new THREE.Color(0x23262e) },
      uPixelRatio: { value: Math.min(window.devicePixelRatio || 1, 2) },
    },
    vertexShader: SKETCH_VERT,
    fragmentShader: SKETCH_FRAG,
  });
}

function createHoloMaterial(side: THREE.Side): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { uTint: { value: new THREE.Color(0x67e8f9) } },
    vertexShader: HOLO_VERT,
    fragmentShader: HOLO_FRAG,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side,
  });
}

/** 基于原材质生成当前模式 + 风格对应的材质 */
function buildMaterial(
  original: THREE.Material,
  mode: RenderMode,
  style: RenderStyle,
  isSkinned: boolean,
): THREE.Material {
  const source = original as THREE.MeshStandardMaterial;
  const side = source.side ?? THREE.FrontSide;

  if (mode === 'normal' && !isSkinned) return new THREE.MeshNormalMaterial({ flatShading: false, side });
  if (mode === 'normal') return new THREE.MeshNormalMaterial({ flatShading: false, side });

  if (mode === 'wireframe') {
    // 二十万面级别的网格线框在屏幕上会糊成一片，所以调成半透明、不写深度，
    // 让背面的线也能透出来，才看得出是"线框"而不是"灰壳"
    return new THREE.MeshBasicMaterial({
      color: 0xa9c2e4,
      wireframe: true,
      transparent: true,
      opacity: 0.24,
      depthWrite: false,
      side,
    });
  }

  // 贴图 / 白模：白模一律换成素色，丢掉贴图与法线图
  const color = mode === 'clay' ? CLAY_COLOR : (source.color?.getHex() ?? 0xffffff);
  const map = mode === 'clay' ? undefined : source.map ?? undefined;
  const transparent = source.transparent ?? false;
  const opacity = source.opacity ?? 1;

  if (style === 'default') {
    if (mode === 'textured') return original;
    return new THREE.MeshStandardMaterial({ color, metalness: 0.04, roughness: 0.86, side });
  }

  if (style === 'unlit') {
    return new THREE.MeshBasicMaterial({ color, map: map ?? null, side, transparent, opacity });
  }

  if (style === 'toon') {
    return new THREE.MeshToonMaterial({ color, map: map ?? null, gradientMap: gradientMap(), side });
  }

  // 自定义着色器不处理蒙皮：骨骼模型的顶点没有经过蒙皮变换，画出来会停在绑定姿态，
  // 这种情况下退回卡通材质，保证姿势正确
  if (isSkinned) {
    return new THREE.MeshToonMaterial({ color, map: map ?? null, gradientMap: gradientMap(), side });
  }

  if (style === 'sketch') return createSketchMaterial();
  return createHoloMaterial(side);
}

/**
 * 应用显示模式 / 风格。
 *
 * @param root 模型根节点
 * @param mode 显示模式
 * @param style 显示风格
 * @param created 收集本次新创建的材质，调用方换下一套时统一 dispose
 */
export function applyRenderMode(
  root: THREE.Object3D,
  mode: RenderMode,
  style: RenderStyle,
  created: THREE.Material[],
): void {
  root.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh || mesh.userData.__voxel) return;

    if (!mesh.userData[ORIGINAL_KEY]) mesh.userData[ORIGINAL_KEY] = mesh.material;
    const original = mesh.userData[ORIGINAL_KEY] as THREE.Material | THREE.Material[];

    const build = (source: THREE.Material): THREE.Material => {
      const material = buildMaterial(source, mode, style, Boolean((mesh as THREE.SkinnedMesh).isSkinnedMesh));
      if (material !== source) created.push(material);
      return material;
    };

    mesh.material = Array.isArray(original) ? original.map(build) : build(original);
  });
}

/** 把每个网格的材质还原成载入时的原样（用于切换体素、销毁前） */
export function restoreRenderMode(root: THREE.Object3D): void {
  root.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh) return;
    const original = mesh.userData[ORIGINAL_KEY];
    if (original) {
      mesh.material = original as THREE.Material | THREE.Material[];
      delete mesh.userData[ORIGINAL_KEY];
    }
  });
}

export function disposeMaterials(materials: THREE.Material[]): void {
  for (const material of materials) material.dispose();
}
