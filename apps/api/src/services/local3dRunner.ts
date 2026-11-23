/**
 * 本机 Hunyuan3D 推理进程管理。
 *
 * 工作台的 `hunyuan3d-local` 引擎靠这个模块跑真实推理：
 *   - 一台机器只有一块 GPU：同一时刻只跑一个任务，其余排队（排队中状态是 WAIT）
 *   - 每个任务一个目录 `data/local3d/<jobId>/`：input.png + model.glb + run.log
 *   - 进程输出直接重定向到 run.log，查询时读日志尾部解析进度
 *
 * 路径可用环境变量覆盖：
 *   LOCAL3D_PYTHON  Python 解释器（默认 D:\hunyuan3d\env\python.exe）
 *   LOCAL3D_SCRIPT  推理脚本（默认 D:\hunyuan3d\run_shape.py）
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createLogger } from '../lib/logger.js';
import { dataDir } from '../lib/paths.js';

const log = createLogger('local3d');

export const local3dRoot = path.join(dataDir, 'local3d');

export function local3dPython(): string {
  return process.env.LOCAL3D_PYTHON?.trim() || 'D:\\hunyuan3d\\env\\python.exe';
}

export function local3dScript(): string {
  return process.env.LOCAL3D_SCRIPT?.trim() || 'D:\\hunyuan3d\\run_shape.py';
}

export interface LocalRunOptions {
  image: Buffer;
  /** 输入图扩展名（png / jpg / webp），决定落盘文件名 */
  imageExt: string;
  octree: number;
  chunks: number;
  steps: number;
  /** 启动前的可用显存下限（MB）；低于它就提前失败，避免 CUDA 崩溃后只剩一行 exit 3221225477 */
  minFreeVramMb?: number;
}

export interface LocalRunSnapshot {
  state: 'waiting' | 'running' | 'done' | 'failed' | 'canceled';
  /** 0-100，仅估算 */
  progress: number;
  /** 完成的 GLB 绝对路径 */
  outPath: string | null;
  error: string | null;
}

interface LocalRun {
  id: string;
  dir: string;
  inputPath: string;
  outPath: string;
  logPath: string;
  options: LocalRunOptions;
  proc: ChildProcess | null;
  pid: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  exitCode: number | null;
  canceled: boolean;
  error: string | null;
}

const runs = new Map<string, LocalRun>();
/** 等待 GPU 的任务（先进先出） */
const queue: string[] = [];
let activeId: string | null = null;

function runDir(jobId: string): string {
  return path.join(local3dRoot, jobId);
}

function newRun(jobId: string, inputPath: string, outPath: string, logPath: string, options: LocalRunOptions): LocalRun {
  return {
    id: jobId,
    dir: path.dirname(inputPath),
    inputPath,
    outPath,
    logPath,
    options,
    proc: null,
    pid: null,
    startedAt: null,
    finishedAt: null,
    exitCode: null,
    canceled: false,
    error: null,
  };
}

/** 提交一个本地推理任务：落盘输入图，然后由 pump() 调度到 GPU */
export async function submitLocalRun(jobId: string, options: LocalRunOptions): Promise<void> {
  const dir = runDir(jobId);
  await fsp.mkdir(dir, { recursive: true });
  const ext = options.imageExt.replace(/[^.a-z0-9]/gi, '').toLowerCase() || 'png';
  const inputPath = path.join(dir, `input.${ext}`);
  await fsp.writeFile(inputPath, options.image);
  const outPath = path.join(dir, 'model.glb');
  await fsp.rm(outPath, { force: true });

  // 重试 / 重新提交：清掉旧记录，避免复用失效的进程
  runs.delete(jobId);
  const index = queue.indexOf(jobId);
  if (index >= 0) queue.splice(index, 1);

  const logPath = path.join(dir, 'run.log');
  await fsp.writeFile(logPath, '');
  runs.set(jobId, newRun(jobId, inputPath, outPath, logPath, options));
  queue.push(jobId);
  pump();
  log.info(`本地推理任务已入队 ${jobId}（octree=${options.octree}）`);
}

/** 只在空闲时启动队首任务：一块 GPU 同时跑两个任务会把显存挤爆 */
function pump(): void {
  if (activeId) return;
  const next = queue.shift();
  if (!next) return;
  const run = runs.get(next);
  if (!run || run.canceled) {
    pump();
    return;
  }
  activeId = next;
  run.startedAt = Date.now();

  // 显存预检：6GB 卡在桌面程序（浏览器 / IDE / 桌面合成）吃掉两三 GB 后，
  // 加载 DIT 权重会直接 CUDA 崩溃（exit 3221225477 / 0xC0000005），日志里只会停在「载入模型」。
  // 与其让用户白等一分钟，不如立刻给出能动手的提示。
  const minFreeVramMb = run.options.minFreeVramMb ?? 0;
  if (minFreeVramMb > 0) {
    const free = queryGpuFreeMbSync();
    if (free !== null && free < minFreeVramMb) {
      run.error =
        `显存不足：当前可用 ${free} MB，本地推理至少需要 ${minFreeVramMb} MB。` +
        '请先关闭占用显卡的程序（浏览器、IDE、游戏、聊天客户端）再重试。';
      run.exitCode = -1;
      run.finishedAt = Date.now();
      activeId = null;
      log.warn(`本地推理跳过 ${run.id}：可用显存 ${free} MB 低于 ${minFreeVramMb} MB`);
      pump();
      return;
    }
  }

  const python = local3dPython();
  const script = local3dScript();
  const args = [
    script,
    run.inputPath,
    '-o',
    run.outPath,
    '--turbo',
    '--flashvdm',
    '--octree',
    String(run.options.octree),
    '--chunks',
    String(run.options.chunks),
    '--steps',
    String(run.options.steps),
  ];

  let outFd: number | null = null;
  let errFd: number | null = null;
  try {
    outFd = fs.openSync(run.logPath, 'a');
    errFd = fs.openSync(run.logPath, 'a');
    const proc = spawn(python, args, {
      stdio: ['ignore', outFd, errFd],
      windowsHide: true,
      cwd: path.dirname(script),
      // 输出被重定向到文件：不关掉缓冲，日志要等到进程结束才看得见（进度就无从解析）；
      // 同时强制 UTF-8，否则中文日志在 GBK 控制台上会变成乱码
      env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' },
    });
    run.proc = proc;
    run.pid = proc.pid ?? null;
    proc.on('close', (code) => {
      run.exitCode = code ?? -1;
      run.finishedAt = Date.now();
      run.proc = null;
      if (activeId === run.id) activeId = null;
      log.info(`本地推理结束 ${run.id}（exit ${run.exitCode}）`);
      pump();
    });
    proc.on('error', (err) => {
      run.error = `无法启动本地推理进程：${err.message}`;
      run.exitCode = -1;
      run.finishedAt = Date.now();
      run.proc = null;
      if (activeId === run.id) activeId = null;
      pump();
    });
    log.info(`本地推理开始 ${run.id}（pid ${run.pid}）`);
  } catch (err) {
    run.error = `启动失败：${(err as Error).message}`;
    run.exitCode = -1;
    run.finishedAt = Date.now();
    activeId = null;
    pump();
  } finally {
    if (outFd !== null) fs.closeSync(outFd);
    if (errFd !== null) fs.closeSync(errFd);
  }
}

/** 读取任务状态（供 provider.query 使用） */
export async function queryLocalRun(jobId: string): Promise<LocalRunSnapshot> {
  const run = runs.get(jobId);
  if (!run) {
    // 服务重启后内存记录丢失：只要 GLB 还在就当作完成，否则让用户重试
    const outPath = path.join(runDir(jobId), 'model.glb');
    const exists = await fsp.stat(outPath).then((stat) => stat.isFile()).catch(() => false);
    return exists
      ? { state: 'done', progress: 100, outPath, error: null }
      : { state: 'failed', progress: 0, outPath: null, error: '本地推理进程已不存在（服务可能重启过），请重试任务' };
  }

  if (run.canceled) return { state: 'canceled', progress: 0, outPath: null, error: null };

  if (run.exitCode !== null) {
    if (run.exitCode === 0) {
      const exists = await fsp.stat(run.outPath).then((stat) => stat.isFile()).catch(() => false);
      if (exists) return { state: 'done', progress: 100, outPath: run.outPath, error: null };
      return {
        state: 'failed',
        progress: 99,
        outPath: null,
        error: `推理进程已结束但没有产出 GLB：\n${(await tailLog(run.logPath, 1200)).trim() || '(无日志)'}`,
      };
    }
    return {
      state: 'failed',
      progress: 0,
      outPath: null,
      error:
        run.error ??
        `${describeLocalExitCode(run.exitCode) ?? `本地推理失败（exit ${run.exitCode}）`}\n${(await tailLog(run.logPath, 1200)).trim()}`,
    };
  }

  if (!run.proc) {
    return { state: 'waiting', progress: 0, outPath: null, error: null };
  }

  const progress = parseProgress(await tailLog(run.logPath, 4000));
  return { state: 'running', progress, outPath: null, error: null };
}

function parseProgress(text: string): number {
  if (/完成：/.test(text)) return 99;
  if (/FlashVDM Volume Decoding/.test(text)) return 93;
  if (/导出/.test(text)) return 96;
  if (/载入模型/.test(text) && !/Diffusion Sampling/.test(text)) return 3;

  // tqdm 的进度条形如 `Diffusion Sampling::  40%|████      | 2/5 [00:08<00:10,  3.65s/it]`，
  // 多个更新之间用 \r 连接（不是换行），所以同一行里要取最后一个匹配
  let current = 0;
  let total = 0;
  for (const line of text.split('\n')) {
    if (!line.includes('Diffusion Sampling')) continue;
    const matches = [...line.matchAll(/(\d+)\/(\d+)\s*\[/g)];
    const last = matches[matches.length - 1];
    if (last) {
      current = Number(last[1]);
      total = Number(last[2]);
    }
  }
  if (total > 0) return Math.min(90, Math.round(5 + 80 * Math.min(1, current / total)));
  if (/Diffusion Sampling/.test(text)) return 5;
  return 1;
}

async function tailLog(file: string, bytes: number): Promise<string> {
  try {
    const handle = await fsp.open(file, 'r');
    try {
      const stat = await handle.stat();
      const start = Math.max(0, stat.size - bytes);
      const length = stat.size - start;
      if (length <= 0) return '';
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, start);
      return buffer.toString('utf8');
    } finally {
      await handle.close();
    }
  } catch {
    return '';
  }
}

/** 取消：杀掉进程树（Windows 用 taskkill /T，其它平台杀进程组） */
export async function cancelLocalRun(jobId: string): Promise<boolean> {
  const run = runs.get(jobId);
  if (!run) return false;
  run.canceled = true;
  const index = queue.indexOf(jobId);
  if (index >= 0) queue.splice(index, 1);

  if (run.pid && run.proc) {
    const pid = run.pid;
    if (process.platform === 'win32') {
      await new Promise<void>((resolve) => {
        const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
        killer.on('close', () => resolve());
        killer.on('error', () => resolve());
      });
    } else {
      try {
        run.proc.kill('SIGKILL');
      } catch {
        /* 进程可能已退出 */
      }
    }
    log.info(`已终止本地推理 ${jobId}（pid ${pid}）`);
  }
  if (activeId === jobId) activeId = null;
  run.proc = null;
  run.exitCode = run.exitCode ?? -1;
  pump();
  return true;
}

/** 把 file:// URL 还原成本地路径（只允许读本引擎目录下的文件） */
export function localPathFromUrl(url: string): string | null {
  const raw = url.replace(/^file:\/\//i, '');
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  // `file:///D:/x/y.glb` 去掉前缀后是 `/D:/x/y.glb`（Windows 盘符前多一个斜杠），
  // 统一换成 `D:/x/y.glb` 再交给 path.normalize
  const withoutPrefix = decoded.replace(/\\/g, '/').replace(/^\/+/, '');
  const candidate = path.normalize(withoutPrefix);
  const root = path.resolve(local3dRoot);
  if (!path.isAbsolute(candidate)) return null;
  if (!path.resolve(candidate).startsWith(root + path.sep)) return null;
  return path.resolve(candidate);
}

export function localFileUrl(filePath: string): string {
  const normalized = path.resolve(filePath).replace(/\\/g, '/');
  return `file:///${normalized.replace(/^\//, '')}`;
}

/** 自检：解释器、脚本、GPU 是否就绪 */
export async function inspectLocal3d(): Promise<{ ok: boolean; message: string }> {
  const python = local3dPython();
  const script = local3dScript();
  const problems: string[] = [];
  if (!(await exists(python))) problems.push(`找不到 Python：${python}`);
  if (!(await exists(script))) problems.push(`找不到推理脚本：${script}`);
  if (problems.length > 0) return { ok: false, message: problems.join('；') };

  return await new Promise((resolve) => {
    const probe = spawn(python, ['-c', 'import torch;print(torch.cuda.get_device_name(0))'], { windowsHide: true });
    let output = '';
    probe.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    probe.on('error', (err) => resolve({ ok: false, message: `无法运行 Python：${err.message}` }));
    probe.on('close', (code) => {
      if (code === 0) {
        resolve({ ok: true, message: `本机推理就绪：${output.trim() || 'CUDA 可用'}` });
      } else {
        resolve({ ok: false, message: `Python 环境异常（exit ${code}），请检查 torch / CUDA 安装` });
      }
    });
    setTimeout(() => resolve({ ok: false, message: '检测超时（30 秒），请确认显卡驱动正常' }), 30_000).unref?.();
  });
}

async function exists(file: string): Promise<boolean> {
  return await fsp
    .access(file)
    .then(() => true)
    .catch(() => false);
}

/** 同步读一次 nvidia-smi 的可用显存（MB）；读不到返回 null，不影响主流程 */
export function queryGpuFreeMbSync(): number | null {
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync(
      'nvidia-smi',
      ['--query-gpu=memory.total,memory.free', '--format=csv,noheader,nounits'],
      { encoding: 'utf8', timeout: 5_000, windowsHide: true },
    );
    const line = out
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find(Boolean);
    if (!line) return null;
    const [total, free] = line.split(',').map((item) => Number(item.trim()));
    if (!Number.isFinite(total) || !Number.isFinite(free)) return null;
    return Math.round(free);
  } catch {
    return null;
  }
}

/** 把 Windows 的 CUDA 崩溃退出码翻译成用户能懂的话 */
export function describeLocalExitCode(code: number): string | null {
  // 0xC0000005 访问冲突：6GB 卡上基本都是显存被桌面程序挤爆，CUDA 内核直接崩
  if (code === 3221225477 || code === -1073741819) {
    return '显卡崩溃（0xC0000005 / 显存不足）：本地推理启动时显卡内存不够用。请关闭浏览器、IDE、游戏等占用显卡的程序后重试。';
  }
  if (code === 3221226505) {
    return '显卡驱动重置（0xC0000409）：推理进程被系统终止，请重试。';
  }
  return null;
}
