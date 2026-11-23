/**
 * 本机硬件监控的轮询状态（顶栏监控条用）。
 *
 * - 每 2 秒拉一次 `/api/system/stats`，保留最近 60 个采样点画迷你折线；
 * - 页面在后台时暂停轮询，回到前台立刻补一次，避免浏览器节流后曲线出现空洞；
 * - 轮询失败不抛错（例如本地服务短暂重启），只是把 `offline` 置真、保留最后一次数据。
 */
import { onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { api } from '@/api/client';
import type { SystemStats } from '@/api/types';

const INTERVAL_MS = 2_000;
const HISTORY_POINTS = 60;

export function useSystemMonitor() {
  const stats = ref<SystemStats | null>(null);
  const offline = ref(false);
  const history = reactive<{ cpu: number[]; gpu: number[]; mem: number[] }>({ cpu: [], gpu: [], mem: [] });

  let timer: number | null = null;
  let inFlight = false;

  function push(series: number[], value: number): void {
    series.push(value);
    if (series.length > HISTORY_POINTS) series.splice(0, series.length - HISTORY_POINTS);
  }

  async function tick(): Promise<void> {
    if (inFlight) return;
    inFlight = true;
    try {
      const next = await api.systemStats();
      stats.value = next;
      offline.value = false;
      push(history.cpu, next.cpu.usage);
      push(history.mem, next.memory.usage);
      push(history.gpu, next.gpu?.utilization ?? 0);
    } catch {
      offline.value = true;
    } finally {
      inFlight = false;
    }
  }

  function start(): void {
    if (timer !== null) return;
    void tick();
    timer = window.setInterval(() => void tick(), INTERVAL_MS);
  }

  function stop(): void {
    if (timer === null) return;
    window.clearInterval(timer);
    timer = null;
  }

  function onVisibility(): void {
    if (document.hidden) stop();
    else start();
  }

  onMounted(() => {
    start();
    document.addEventListener('visibilitychange', onVisibility);
  });
  onBeforeUnmount(() => {
    stop();
    document.removeEventListener('visibilitychange', onVisibility);
  });

  return { stats, offline, history };
}

/** 占用率的语义色：绿 → 黄 → 红 */
export function loadTone(percent: number): 'ok' | 'warn' | 'danger' {
  if (percent >= 90) return 'danger';
  if (percent >= 70) return 'warn';
  return 'ok';
}

/** 把字节换成「12.3 GB」这种便于阅读的写法 */
export function formatBytes(bytes: number, digits = 1): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / 1024 ** index;
  return `${value.toFixed(index === 0 ? 0 : digits)} ${units[index]}`;
}

export function formatMb(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}
