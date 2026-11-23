# Hunyuan3D 本地运行（Windows / RTX 3060 Laptop 6GB）

本机自建的一套混元 3D 环境，权重、Python 环境、HF 缓存全部在 `D:\hunyuan3d`，不占用项目目录和 C 盘。
当前状态：**已跑通**，图生 3D（形状）可本地出 GLB，约 12 分钟一张，峰值显存 4.4 GB。

## 目录

```
D:\hunyuan3d
├── env\                          # conda 环境（Python 3.10 + torch 2.5.1+cu124）
├── Hunyuan3D-2\                  # 官方推理代码（github.com/Tencent-Hunyuan/Hunyuan3D-2）
├── weights\
│   ├── Hunyuan3D-2mini\          # 形状模型（0.6B）
│   │   ├── hunyuan3d-dit-v2-mini\        model.fp16.safetensors  3.6 GB
│   │   ├── hunyuan3d-dit-v2-mini-turbo\  model.fp16.safetensors  3.6 GB
│   │   ├── hunyuan3d-vae-v2-mini\        408 MB
│   │   └── hunyuan3d-vae-v2-mini-turbo\  388 MB
│   └── tencent\Hunyuan3D-2mini  # 指向上面的 junction（兼容仓库的 vae 查找逻辑）
├── run_shape.py                  # 命令行：图 → GLB（本项目主入口）
├── render_preview.py             # 把 GLB 简化后渲染成 PNG 预览（matplotlib，纯 CPU）
├── start_web.ps1                 # Gradio 网页界面
└── out\                          # 生成结果 / 日志
```

权重来源：HuggingFace `tencent/Hunyuan3D-2mini`，经 `hf-mirror.com` 镜像下载（本机直连 huggingface.co 超时）。

## 命令行出图（推荐）

```powershell
D:\hunyuan3d\env\python.exe D:\hunyuan3d\run_shape.py 参考图.png -o 输出.glb --turbo --flashvdm --octree 256 --chunks 20000 --steps 5
```

参数：

- `--turbo`：guidance 蒸馏版，5 步采样（6GB 卡必选）
- `--flashvdm`：**必开**。启用 FlashVDM 稀疏解码 + turbo VAE，替换原来的稠密 Volume Decoder。
  不开时 6GB 显存会被稠密解码挤爆、传到共享内存后抖动，10–20 分钟都出不来一个结果。
- `--octree`：256 为精细档（292k 面），192 面数降到 166k，耗时几乎一样，优先用 256
- `--chunks`：并行解码分块，20000 足够；调大省显存但更慢
- `--steps` / `--seed`：步数、随机种子

实测（RTX 3060 Laptop 6GB，turbo + FlashVDM + octree 256 / chunks 20000 / 5 步）：

| 阶段 | 耗时 |
| --- | --- |
| 载入模型 + turbo VAE | ~45 s（显存 3.75 GB） |
| 5 步 Diffusion Sampling | ~9.5 min（~115 s/步） |
| FlashVDM Volume Decoding（16 块） | **<1 s** |
| 网格化 + 导出（含去浮点、简面） | ~2 min |
| 合计 / 峰值显存 | **约 12.6 min / 4.36 GB** |

对比 octree 192：采样 5.7 min，合计 12.4 min，面数 166k —— 总时长几乎不变，所以直接用 256 换质量。

输出 `D:\hunyuan3d\out\demo_flashvdm.glb`：292,856 面 / 146,428 顶点 / 5.03 MB / watertight=True。

## 网页界面

```powershell
D:\hunyuan3d\start_web.ps1
```

打开 http://127.0.0.1:8081 （`--disable_tex` 只跑几何、`--low_vram_mode`、`--enable_flashvdm`）。
首次启动会下载 rembg 的 u2net.onnx（176 MB）到 `C:\Users\<你>\.u2net\`，只下一次。

## 已知限制

- **贴图（Hunyuan3D-Paint）跑不了**：官方标称形状 + 贴图整条链路需 12–24 GB 显存，本机 6 GB。
  还需要编译 `custom_rasterizer` / `differentiable_renderer`（本机有 CUDA 12.2 + VS2019，但显存不够，没试）。
  需要带材质 GLB 时走云端（混元生3D API / TokenHub）或 ≥12 GB 显存的机器。
- 只支持单图 → 3D（Hunyuan3D-2mini），多视角模型 `Hunyuan3D-2mv` 未下载。
- 官方 `gradio_app.py` 在本环境有两个坑，都已处理：
  - `diffusers ≥ 0.41` 会因缺少 `torch.accelerator` 导入失败 → 钉 `diffusers==0.31.0`
  - `gradio 5.20` 的 `gradio_client` 在生成 `/` 页面 api_info 时对 `additionalProperties: true` 抛
    `TypeError: argument of type 'bool' is not iterable` → 升到 `gradio==5.49.1`（附 `gradio_client 1.13.3`、`pydantic 2.11.10`）解决
- 依赖版本：`torch 2.5.1+cu124` / `torchvision 0.20.1+cu124` / `diffusers 0.31.0` / `transformers 4.46.3` /
  `huggingface_hub 0.34.4` / `gradio 5.49.1`。升级前先备份 `env`。

> 运行环境与脚本本体在 `D:\hunyuan3d`；本目录只放文档和一次实测产物（示例图 → GLB + 预览）。
