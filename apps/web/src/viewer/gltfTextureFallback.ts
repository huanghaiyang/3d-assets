import * as THREE from 'three';
import type { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

/**
 * GLTFLoader 在支持 createImageBitmap 的浏览器里默认使用 ImageBitmapLoader：
 * fetch(blob:) → res.blob() → createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })。
 *
 * 实测在 Chrome 158 上，对 GLB 内 4096×4096 PNG 的 blob URL 发起 fetch 会随机失败
 * （net::ERR_ABORTED / TypeError: Failed to fetch）；three 的 .catch 只会 onError 静默吞掉，
 * 于是 baseColor / normal 贴图丢失，最终 map=null，视口里只剩纯白材质。
 *
 * 这里把 parser.textureLoader 换成 TextureLoader（<img> 解码路径），不再经过 fetch + ImageBitmap。
 * 同一个 55MB GLB（j_mwrkkjlo_99b172）默认路径连续两次分别丢 2 张 / 3 张贴图，
 * 替换后连续两次三张贴图全部命中。
 */
class TextureLoaderFallbackPlugin {
  readonly name = 'TextureLoaderFallback';

  constructor(parser: GltfParserLike) {
    const current = parser.textureLoader;
    if (!current?.isImageBitmapLoader) return;

    const textureLoader = new THREE.TextureLoader(parser.options?.manager ?? THREE.DefaultLoadingManager);
    textureLoader.setCrossOrigin(parser.options?.crossOrigin ?? 'anonymous');
    textureLoader.setRequestHeader(parser.options?.requestHeader ?? {});
    parser.textureLoader = textureLoader;
  }
}

interface GltfParserLike {
  textureLoader?: {
    isImageBitmapLoader?: boolean;
    setCrossOrigin?: (value: string) => void;
    setRequestHeader?: (value: Record<string, string>) => void;
  };
  options?: {
    manager?: THREE.LoadingManager;
    crossOrigin?: string;
    requestHeader?: Record<string, string>;
  };
}

/** 给已创建的 GLTFLoader 装上贴图加载兜底（GLB / GLTF 载入前调用一次即可） */
export function installTextureLoaderFallback(loader: GLTFLoader): void {
  loader.register((parser) => new TextureLoaderFallbackPlugin(parser as unknown as GltfParserLike) as never);
}
