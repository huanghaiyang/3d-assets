/**
 * 体素化显示：把网格在 CPU 上采样成规则体素格子，再用 InstancedMesh 画成小方块。
 *
 * 做法：把各网格烘焙到世界坐标 → 求整体包围盒 → 按「最长边 / 分辨率」定体素边长 →
 * 逐个三角形遍历它覆盖的格子，用三角形平面内的重心坐标判断格心是否落在面内。
 * 不追求毫米级精确，追求「一眼看得出体量分布」，所以分辨率上限做到 96，超过就截断提示。
 */
import * as THREE from 'three';

export interface VoxelParams {
  /** 最长边方向的格子数（8–96） */
  resolution: number;
  /** true：按原材质主色上色；false：统一素色 */
  keepColor: boolean;
}

export interface VoxelResult {
  group: THREE.Group;
  voxelCount: number;
  grid: [number, number, number];
  voxelSize: number;
  /** 采样耗时（毫秒），面板上直接给用户看 */
  elapsedMs: number;
  /** 因超过实例上限被丢弃的格子数（0 表示没截断） */
  truncated: number;
  /** 每个体素中心的世界坐标（xyz 连续存放），导出 GLB 时复用，避免重新采样 */
  cellPositions: Float32Array;
  /** 每个体素的线性空间颜色（rgb 连续存放） */
  cellColors: Float32Array;
}

const MAX_VOXELS = 260_000;

interface TextureSampler {
  data: Uint8ClampedArray;
  size: number;
  average: THREE.Color;
}

/**
 * 把贴图画到 128×128 的离屏画布上读像素，供逐三角形取色。
 * 目标是「体素块看起来还是原来那栋房子的颜色」，不需要高精度。
 */
function createSampler(map: THREE.Texture): TextureSampler | null {
  const image = map.image as
    | (CanvasImageSource & { width?: number; height?: number })
    | undefined;
  if (!image) return null;
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  try {
    ctx.drawImage(image, 0, 0, size, size);
  } catch {
    return null;
  }
  const { data } = ctx.getImageData(0, 0, size, size);
  const sum = [0, 0, 0];
  for (let i = 0; i < data.length; i += 4) {
    sum[0] += data[i];
    sum[1] += data[i + 1];
    sum[2] += data[i + 2];
  }
  const pixels = size * size;
  const average = new THREE.Color().setRGB(
    sum[0] / pixels / 255,
    sum[1] / pixels / 255,
    sum[2] / pixels / 255,
    THREE.SRGBColorSpace,
  );
  return { data, size, average };
}

function sampleSampler(sampler: TextureSampler, u: number, v: number, target: THREE.Color): THREE.Color {
  const size = sampler.size;
  const x = Math.min(size - 1, Math.max(0, Math.floor((u - Math.floor(u)) * size)));
  const y = Math.min(size - 1, Math.max(0, Math.floor((1 - (v - Math.floor(v))) * size)));
  const offset = (y * size + x) * 4;
  return target.setRGB(
    sampler.data[offset] / 255,
    sampler.data[offset + 1] / 255,
    sampler.data[offset + 2] / 255,
    THREE.SRGBColorSpace,
  );
}

/**
 * 生成体素模型。
 *
 * @param root 模型根节点（内部用 matrixWorld 烘焙，支持带缩放/旋转的父级）
 * @param params 分辨率与配色
 * @returns 体素组与统计；网格里没有可用三角面时返回 null
 */
export function buildVoxelObject(root: THREE.Object3D, params: VoxelParams): VoxelResult | null {
  const started = performance.now();
  root.updateMatrixWorld(true);

  interface Triangle {
    a: THREE.Vector3;
    b: THREE.Vector3;
    c: THREE.Vector3;
    color: THREE.Color;
  }

  const triangles: Triangle[] = [];
  const box = new THREE.Box3();
  const samplerCache = new Map<string, TextureSampler | null>();

  root.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh || mesh.userData.__voxel || !mesh.geometry) return;
    // 蒙皮网格的顶点要靠 GPU 才有最终姿势，CPU 侧只能拿到绑定姿态，体素化会失真
    if ((mesh as THREE.SkinnedMesh).isSkinnedMesh) return;

    const geometry = mesh.geometry.index ? mesh.geometry.toNonIndexed() : mesh.geometry.clone();
    geometry.applyMatrix4(mesh.matrixWorld);

    const position = geometry.getAttribute('position');
    const uv = geometry.getAttribute('uv');
    if (!position) {
      geometry.dispose();
      return;
    }

    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const first = materials[0] as THREE.MeshStandardMaterial | undefined;
    const baseColor = new THREE.Color(0xd8d5cf);
    if (first?.color) baseColor.copy(first.color);
    // 带贴图时退回贴图平均色，至少保住整片色调，不会整块死白
    let sampler: TextureSampler | null = null;
    if (first?.map) {
      const key = first.map.uuid;
      if (!samplerCache.has(key)) samplerCache.set(key, createSampler(first.map));
      sampler = samplerCache.get(key) ?? null;
      if (sampler) baseColor.copy(sampler.average);
      else baseColor.setHex(0xd8d5cf);
    }

    const sampleColor = new THREE.Color();
    for (let i = 0; i < position.count; i += 3) {
      const a = new THREE.Vector3().fromBufferAttribute(position, i);
      const b = new THREE.Vector3().fromBufferAttribute(position, i + 1);
      const c = new THREE.Vector3().fromBufferAttribute(position, i + 2);
      box.expandByPoint(a);
      box.expandByPoint(b);
      box.expandByPoint(c);
      let color = baseColor;
      if (params.keepColor && sampler && uv) {
        const u = (uv.getX(i) + uv.getX(i + 1) + uv.getX(i + 2)) / 3;
        const v = (uv.getY(i) + uv.getY(i + 1) + uv.getY(i + 2)) / 3;
        color = sampleSampler(sampler, u, v, sampleColor).clone();
      }
      triangles.push({ a, b, c, color });
    }
    geometry.dispose();
  });

  if (triangles.length === 0) return null;

  const size = new THREE.Vector3();
  box.getSize(size);
  const longest = Math.max(size.x, size.y, size.z);
  if (!Number.isFinite(longest) || longest <= 0) return null;

  const resolution = Math.max(8, Math.min(96, Math.round(params.resolution)));
  const voxelSize = longest / resolution;
  const min = box.min;

  const dims: [number, number, number] = [
    Math.ceil(size.x / voxelSize) + 1,
    Math.ceil(size.y / voxelSize) + 1,
    Math.ceil(size.z / voxelSize) + 1,
  ];

  const filled = new Map<number, THREE.Color>();
  const idxOf = (i: number, j: number, k: number) => i + dims[0] * (j + dims[1] * k);
  let truncated = 0;

  const normal = new THREE.Vector3();

  for (const triangle of triangles) {
    normal.subVectors(triangle.b, triangle.a).cross(new THREE.Vector3().subVectors(triangle.c, triangle.a));
    const absX = Math.abs(normal.x);
    const absY = Math.abs(normal.y);
    const absZ = Math.abs(normal.z);
    // 投影时丢掉法线最大的那个轴，三角形在剩下两轴上的面积最大，重心坐标最稳定
    const dropAxis: 0 | 1 | 2 = absX >= absY && absX >= absZ ? 0 : absY >= absZ ? 1 : 2;

    const tri = [triangle.a, triangle.b, triangle.c];
    const lo = [0, 0, 0];
    const hi = [0, 0, 0];
    for (let axis = 0; axis < 3; axis += 1) {
      const minAxis = Math.min(tri[0].getComponent(axis), tri[1].getComponent(axis), tri[2].getComponent(axis));
      const maxAxis = Math.max(tri[0].getComponent(axis), tri[1].getComponent(axis), tri[2].getComponent(axis));
      lo[axis] = Math.floor((minAxis - min.getComponent(axis)) / voxelSize);
      hi[axis] = Math.ceil((maxAxis - min.getComponent(axis)) / voxelSize);
    }

    for (let k = lo[2]; k <= hi[2]; k += 1) {
      for (let j = lo[1]; j <= hi[1]; j += 1) {
        for (let i = lo[0]; i <= hi[0]; i += 1) {
          if (i < 0 || j < 0 || k < 0 || i >= dims[0] || j >= dims[1] || k >= dims[2]) continue;
          const px = min.x + (i + 0.5) * voxelSize;
          const py = min.y + (j + 0.5) * voxelSize;
          const pz = min.z + (k + 0.5) * voxelSize;
          if (!pointInTriangle(px, py, pz, triangle.a, triangle.b, triangle.c, dropAxis)) continue;

          const key = idxOf(i, j, k);
          if (filled.has(key)) continue;
          if (filled.size >= MAX_VOXELS) {
            truncated += 1;
            continue;
          }
          filled.set(key, triangle.color);
        }
      }
    }
  }

  if (filled.size === 0) return null;

  const geometry = new THREE.BoxGeometry(voxelSize, voxelSize, voxelSize);
  const material = new THREE.MeshStandardMaterial({
    color: params.keepColor ? 0xffffff : 0xdfe3ea,
    metalness: 0.05,
    roughness: 0.82,
  });
  const mesh = new THREE.InstancedMesh(geometry, material, filled.size);
  mesh.name = 'voxel-preview';
  mesh.userData.__voxel = true;
  mesh.castShadow = true;
  mesh.receiveShadow = true;

  const matrix = new THREE.Matrix4();
  const instanceColor = new THREE.Color();
  const neutral = new THREE.Color(0xdfe3ea);
  const cellPositions = new Float32Array(filled.size * 3);
  const cellColors = new Float32Array(filled.size * 3);
  let cursor = 0;
  for (const [key, cellColor] of filled) {
    const i = key % dims[0];
    const j = (Math.floor(key / dims[0]) % dims[1]);
    const k = Math.floor(key / (dims[0] * dims[1]));
    const cx = min.x + (i + 0.5) * voxelSize;
    const cy = min.y + (j + 0.5) * voxelSize;
    const cz = min.z + (k + 0.5) * voxelSize;
    matrix.makeTranslation(cx, cy, cz);
    mesh.setMatrixAt(cursor, matrix);
    instanceColor.copy(params.keepColor ? cellColor : neutral);
    mesh.setColorAt(cursor, instanceColor);
    cellPositions[cursor * 3] = cx;
    cellPositions[cursor * 3 + 1] = cy;
    cellPositions[cursor * 3 + 2] = cz;
    cellColors[cursor * 3] = instanceColor.r;
    cellColors[cursor * 3 + 1] = instanceColor.g;
    cellColors[cursor * 3 + 2] = instanceColor.b;
    cursor += 1;
  }
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  mesh.computeBoundingSphere();

  const group = new THREE.Group();
  group.name = 'voxel-group';
  group.userData.__voxel = true;
  group.add(mesh);

  return {
    group,
    voxelCount: filled.size,
    grid: dims,
    voxelSize,
    elapsedMs: Math.round(performance.now() - started),
    truncated,
    cellPositions,
    cellColors,
  };
}

/** 导出 GLB 时体素数上限：非索引化每个方块 36 顶点，再多就是几百万顶点 */
const MAX_EXPORT_CELLS = 140_000;

/**
 * 把体素结果拼成一个可导出的单网格几何：每个方块 36 个非索引顶点，
 * 顶点色来自采样结果，法线直接沿用 BoxGeometry 模板的逐面法线（保持硬边）。
 *
 * @throws 体素数超过 140,000 时拒绝导出，提示先降分辨率
 */
export function buildVoxelExportGeometry(result: VoxelResult): THREE.BufferGeometry {
  const count = result.cellPositions.length / 3;
  if (count === 0) throw new Error('没有可导出的体素');
  if (count > MAX_EXPORT_CELLS) {
    throw new Error(`体素数 ${count.toLocaleString('en-US')} 超过导出上限 ${MAX_EXPORT_CELLS.toLocaleString('en-US')}，请先降低分辨率`);
  }

  const template = new THREE.BoxGeometry(1, 1, 1).toNonIndexed();
  const templatePosition = template.getAttribute('position');
  const templateNormal = template.getAttribute('normal');
  const perBox = templatePosition.count;
  const total = count * perBox;

  const positions = new Float32Array(total * 3);
  const normals = new Float32Array(total * 3);
  const colors = new Float32Array(total * 3);

  for (let c = 0; c < count; c += 1) {
    const cx = result.cellPositions[c * 3]!;
    const cy = result.cellPositions[c * 3 + 1]!;
    const cz = result.cellPositions[c * 3 + 2]!;
    const r = result.cellColors[c * 3]!;
    const g = result.cellColors[c * 3 + 1]!;
    const b = result.cellColors[c * 3 + 2]!;
    const base = c * perBox * 3;
    for (let v = 0; v < perBox; v += 1) {
      const offset = base + v * 3;
      positions[offset] = cx + templatePosition.getX(v) * result.voxelSize;
      positions[offset + 1] = cy + templatePosition.getY(v) * result.voxelSize;
      positions[offset + 2] = cz + templatePosition.getZ(v) * result.voxelSize;
      normals[offset] = templateNormal.getX(v);
      normals[offset + 1] = templateNormal.getY(v);
      normals[offset + 2] = templateNormal.getZ(v);
      colors[offset] = r;
      colors[offset + 1] = g;
      colors[offset + 2] = b;
    }
  }
  template.dispose();

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

/** 把 3D 三角形按主法线轴投影到 2D，用重心坐标判断点是否在面内（含边界容差） */
function pointInTriangle(
  px: number,
  py: number,
  pz: number,
  a: THREE.Vector3,
  b: THREE.Vector3,
  c: THREE.Vector3,
  dropAxis: 0 | 1 | 2,
): boolean {
  const coord = (v: THREE.Vector3): [number, number] => {
    if (dropAxis === 0) return [v.y, v.z];
    if (dropAxis === 1) return [v.x, v.z];
    return [v.x, v.y];
  };
  const point: [number, number] = dropAxis === 0 ? [py, pz] : dropAxis === 1 ? [px, pz] : [px, py];
  const [ax, ay] = coord(a);
  const [bx, by] = coord(b);
  const [cx, cy] = coord(c);

  const denominator = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
  if (Math.abs(denominator) < 1e-12) return false;

  const w1 = ((by - cy) * (point[0] - cx) + (cx - bx) * (point[1] - cy)) / denominator;
  const w2 = ((cy - ay) * (point[0] - cx) + (ax - cx) * (point[1] - cy)) / denominator;
  const w3 = 1 - w1 - w2;

  // 重心坐标上的容差（相对三角形自身尺度），让细长三角形不漏格，否则体素表面会出现断线
  const eps = -0.02;
  return w1 >= eps && w2 >= eps && w3 >= eps;
}
