/**
 * 本机硬件占用采样（供顶栏的实时监控条使用）。
 *
 * - CPU / 内存走 Node 的 os 模块，CPU 使用率靠两次 `os.cpus()` 的时间差算（Node 没有现成的百分比）；
 * - 显卡走 `nvidia-smi`，读利用率、显存、温度、功耗、风扇；没有 NVIDIA 卡或驱动时 gpu 返回 null；
 * - 磁盘只看数据盘（素材和本地推理产物都落在这一块）。
 *
 * nvidia-smi 是进程调用，不能每个请求都拉一次：结果缓存 1 秒，CPU 采样也做同样的节流，
 * 这样即使多个窗口同时轮询也不会把机器打满。
 */
import { statfs } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { dataDir } from '../lib/paths.js';

export interface CpuStats {
  /** 0-100 */
  usage: number;
  /** 逻辑核心数 */
  cores: number;
  model: string;
  /** 1 分钟平均负载 */
  load1: number;
}

export interface MemoryStats {
  usedBytes: number;
  totalBytes: number;
  /** 0-100 */
  usage: number;
}

export interface GpuStats {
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
}

export interface DiskStats {
  mount: string;
  freeBytes: number;
  totalBytes: number;
  /** 0-100 */
  usage: number;
}

export interface SystemStats {
  ts: number;
  cpu: CpuStats;
  memory: MemoryStats;
  gpu: GpuStats | null;
  disk: DiskStats | null;
}

const CACHE_MS = 1_000;

interface CpuTimes {
  idle: number;
  total: number;
}

let lastCpuTimes: CpuTimes | null = null;
let cachedGpu: { at: number; value: GpuStats | null } | null = null;
let cachedDisk: { at: number; value: DiskStats | null } | null = null;

function readCpuTimes(): CpuTimes {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    idle += cpu.times.idle;
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
  }
  return { idle, total };
}

/** 两次采样之间的 CPU 占用率；第一次调用没有历史，退回 1 分钟负载换算 */
function cpuUsage(): number {
  const current = readCpuTimes();
  const previous = lastCpuTimes;
  lastCpuTimes = current;
  if (!previous) {
    const load = os.loadavg()[0];
    const cores = os.cpus().length || 1;
    return Math.max(0, Math.min(100, Math.round((load / cores) * 100)));
  }
  const deltaTotal = current.total - previous.total;
  const deltaIdle = current.idle - previous.idle;
  if (deltaTotal <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round(100 * (1 - deltaIdle / deltaTotal))));
}

function num(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed === '[N/A]' || trimmed === 'N/A') return null;
  const parsed = Number.parseFloat(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/** 调用 nvidia-smi 读显卡指标；非 Windows 或没有 NVIDIA 卡时返回 null（只缓存一次结果 1 秒） */
function readGpu(): Promise<GpuStats | null> {
  if (cachedGpu && Date.now() - cachedGpu.at < CACHE_MS) return Promise.resolve(cachedGpu.value);

  return new Promise((resolve) => {
    execFile(
      'nvidia-smi',
      [
        '--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,fan.speed',
        '--format=csv,noheader,nounits',
      ],
      { timeout: 4_000, windowsHide: true, encoding: 'utf8' },
      (error, stdout) => {
        if (error || !stdout) {
          cachedGpu = { at: Date.now(), value: null };
          resolve(null);
          return;
        }
        const line = stdout
          .split(/\r?\n/)
          .map((item) => item.trim())
          .find(Boolean);
        if (!line) {
          cachedGpu = { at: Date.now(), value: null };
          resolve(null);
          return;
        }
        const parts = line.split(',');
        const memUsedMb = num(parts[2] ?? '') ?? 0;
        const memTotalMb = num(parts[3] ?? '') ?? 0;
        const value: GpuStats = {
          name: (parts[0] ?? '').trim(),
          utilization: Math.round(num(parts[1] ?? '') ?? 0),
          memUsedMb: Math.round(memUsedMb),
          memTotalMb: Math.round(memTotalMb),
          memUsage: memTotalMb > 0 ? Math.round((memUsedMb / memTotalMb) * 100) : 0,
          temperatureC: num(parts[4] ?? ''),
          powerW: num(parts[5] ?? ''),
          fanPercent: num(parts[6] ?? ''),
        };
        cachedGpu = { at: Date.now(), value };
        resolve(value);
      },
    );
  });
}

/** 数据盘容量（素材 / 本地推理产物都在这块盘上）；读不到时返回 null */
async function readDisk(): Promise<DiskStats | null> {
  if (cachedDisk && Date.now() - cachedDisk.at < 30_000) return cachedDisk.value;
  const mount = path.parse(path.resolve(dataDir)).root || '/';
  try {
    const info = await statfs(mount);
    const totalBytes = Number(info.blocks) * Number(info.bsize);
    const freeBytes = Number(info.bavail) * Number(info.bsize);
    const value: DiskStats = {
      mount,
      freeBytes,
      totalBytes,
      usage: totalBytes > 0 ? Math.round(((totalBytes - freeBytes) / totalBytes) * 100) : 0,
    };
    cachedDisk = { at: Date.now(), value };
    return value;
  } catch {
    cachedDisk = { at: Date.now(), value: null };
    return null;
  }
}

/** 采一次本机占用（CPU / 内存 / 显卡 / 数据盘） */
export async function sampleSystemStats(): Promise<SystemStats> {
  const totalBytes = os.totalmem();
  const usedBytes = totalBytes - os.freemem();
  const [gpu, disk] = await Promise.all([readGpu(), readDisk()]);
  return {
    ts: Date.now(),
    cpu: {
      usage: cpuUsage(),
      cores: os.cpus().length,
      model: (os.cpus()[0]?.model ?? 'unknown').trim(),
      load1: Number(os.loadavg()[0].toFixed(2)),
    },
    memory: {
      usedBytes,
      totalBytes,
      usage: totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 100) : 0,
    },
    gpu,
    disk,
  };
}
