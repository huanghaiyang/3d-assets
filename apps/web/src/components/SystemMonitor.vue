<script setup lang="ts">
/**
 * 顶栏的硬件实时监控条：GPU / CPU / 内存三个胶囊，点击展开详细面板。
 *
 * 数据来自 `useSystemMonitor`（2 秒轮询 `/api/system/stats`），面板里额外给出：
 * 显卡显存 / 温度 / 功耗 / 风扇、CPU 型号与负载、内存占比、数据盘剩余，以及三条迷你折线。
 * 显存颜色按占用率变色，推理任务把卡吃满时能一眼看出来（本地引擎崩 0xC0000005 多半就是它先满了）。
 */
import { computed, ref } from 'vue';
import { formatBytes, formatMb, loadTone, useSystemMonitor } from '@/composables/useSystemMonitor';

const { stats, offline, history } = useSystemMonitor();
const open = ref(false);

const gpu = computed(() => stats.value?.gpu ?? null);
const memUsed = computed(() => (stats.value ? formatBytes(stats.value.memory.usedBytes) : '--'));
const memTotal = computed(() => (stats.value ? formatBytes(stats.value.memory.totalBytes) : '--'));

const SPARK_W = 236;
const SPARK_H = 34;

/** 把 0-100 的采样序列画成一条折线（点不够时也能画，最少两个点） */
function sparkPath(series: readonly number[]): string {
  if (series.length === 0) return '';
  const step = series.length > 1 ? SPARK_W / (series.length - 1) : 0;
  return series
    .map((value, index) => {
      const x = index * step;
      const y = SPARK_H - (Math.max(0, Math.min(100, value)) / 100) * SPARK_H;
      return `${index === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
}
</script>

<template>
  <div class="monitor" :class="{ offline }">
    <button
      class="monitor-chip"
      type="button"
      :class="`tone-${gpu ? loadTone(gpu.utilization) : 'muted'}`"
      :title="gpu ? `显卡 ${gpu.utilization}% · 显存 ${formatMb(gpu.memUsedMb)}/${formatMb(gpu.memTotalMb)}${gpu.temperatureC !== null ? ` · ${Math.round(gpu.temperatureC)}°C` : ''}` : '未检测到 NVIDIA 显卡'"
      @click="open = !open"
    >
      <span class="label">GPU</span>
      <span class="value">{{ gpu ? `${gpu.utilization}%` : '--' }}</span>
      <span class="bar"><span class="fill" :style="{ width: `${gpu?.utilization ?? 0}%` }" /></span>
    </button>

    <button
      class="monitor-chip"
      type="button"
      :class="`tone-${stats ? loadTone(stats.cpu.usage) : 'muted'}`"
      :title="stats ? `CPU ${stats.cpu.usage}%（${stats.cpu.cores} 核，负载 ${stats.cpu.load1}）` : '等待采样'"
      @click="open = !open"
    >
      <span class="label">CPU</span>
      <span class="value">{{ stats ? `${stats.cpu.usage}%` : '--' }}</span>
      <span class="bar"><span class="fill" :style="{ width: `${stats?.cpu.usage ?? 0}%` }" /></span>
    </button>

    <button
      class="monitor-chip"
      type="button"
      :class="`tone-${stats ? loadTone(stats.memory.usage) : 'muted'}`"
      :title="stats ? `内存 ${memUsed} / ${memTotal}（${stats.memory.usage}%）` : '等待采样'"
      @click="open = !open"
    >
      <span class="label">内存</span>
      <span class="value">{{ stats ? `${stats.memory.usage}%` : '--' }}</span>
      <span class="bar"><span class="fill" :style="{ width: `${stats?.memory.usage ?? 0}%` }" /></span>
    </button>

    <div v-if="open" class="panel">
      <header class="panel-head">
        <span>本机硬件占用</span>
        <span class="hint">{{ offline ? '本地服务未连接' : '每 2 秒刷新' }}</span>
      </header>

      <section class="block">
        <div class="row-title">
          <span>显卡</span>
          <span class="mono" :class="gpu ? `tone-${loadTone(gpu.utilization)}` : ''">{{ gpu ? `${gpu.utilization}%` : '未检测到' }}</span>
        </div>
        <div class="mini-bar"><span class="mini-fill" :style="{ width: `${gpu?.utilization ?? 0}%` }" /></div>
        <div v-if="gpu" class="kv">
          <span>{{ gpu.name }}</span>
        </div>
        <div v-if="gpu" class="kv">
          <span>显存</span>
          <span class="mono">{{ formatMb(gpu.memUsedMb) }} / {{ formatMb(gpu.memTotalMb) }}（{{ gpu.memUsage }}%）</span>
        </div>
        <div v-if="gpu" class="kv">
          <span>温度 / 功耗 / 风扇</span>
          <span class="mono">
            {{ gpu.temperatureC !== null ? `${Math.round(gpu.temperatureC)}°C` : '--' }} ·
            {{ gpu.powerW !== null ? `${gpu.powerW.toFixed(0)}W` : '--' }} ·
            {{ gpu.fanPercent !== null ? `${Math.round(gpu.fanPercent)}%` : '--' }}
          </span>
        </div>
        <svg class="spark" :viewBox="`0 0 ${SPARK_W} ${SPARK_H}`" preserveAspectRatio="none">
          <path :d="sparkPath(history.gpu)" class="spark-line gpu" />
        </svg>
      </section>

      <section class="block">
        <div class="row-title">
          <span>CPU</span>
          <span class="mono">{{ stats ? `${stats.cpu.usage}%` : '--' }}</span>
        </div>
        <div class="mini-bar"><span class="mini-fill" :style="{ width: `${stats?.cpu.usage ?? 0}%` }" /></div>
        <div v-if="stats" class="kv"><span>{{ stats.cpu.cores }} 核 · 负载 {{ stats.cpu.load1 }}</span></div>
        <div v-if="stats" class="kv sub-line"><span>{{ stats.cpu.model }}</span></div>
        <svg class="spark" :viewBox="`0 0 ${SPARK_W} ${SPARK_H}`" preserveAspectRatio="none">
          <path :d="sparkPath(history.cpu)" class="spark-line cpu" />
        </svg>
      </section>

      <section class="block">
        <div class="row-title">
          <span>内存</span>
          <span class="mono">{{ stats ? `${stats.memory.usage}%` : '--' }}</span>
        </div>
        <div class="mini-bar"><span class="mini-fill" :style="{ width: `${stats?.memory.usage ?? 0}%` }" /></div>
        <div class="kv"><span class="mono">{{ memUsed }} / {{ memTotal }}</span></div>
        <svg class="spark" :viewBox="`0 0 ${SPARK_W} ${SPARK_H}`" preserveAspectRatio="none">
          <path :d="sparkPath(history.mem)" class="spark-line mem" />
        </svg>
      </section>

      <section v-if="stats?.disk" class="block">
        <div class="row-title">
          <span>磁盘 {{ stats.disk.mount }}</span>
          <span class="mono">{{ stats.disk.usage }}%</span>
        </div>
        <div class="mini-bar"><span class="mini-fill disk" :style="{ width: `${stats.disk.usage}%` }" /></div>
        <div class="kv"><span class="mono">剩余 {{ formatBytes(stats.disk.freeBytes) }} / {{ formatBytes(stats.disk.totalBytes) }}</span></div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.monitor {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
}

.monitor-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 24px;
  padding: 0 9px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-app);
  color: var(--text-dim);
  font-size: 11.5px;
  cursor: pointer;
  transition: border-color 0.15s ease, color 0.15s ease;
}

.monitor-chip:hover {
  border-color: var(--border-strong);
  color: var(--text);
}

.monitor-chip .label {
  flex: none;
  font-size: 11px;
  letter-spacing: 0.02em;
  color: var(--text-faint);
  white-space: nowrap;
}

.monitor-chip .value {
  flex: none;
  font-family: var(--mono);
  font-size: 11.5px;
  white-space: nowrap;
}

.monitor-chip .sub {
  flex: none;
  font-family: var(--mono);
  font-size: 10.5px;
  color: var(--text-faint);
  white-space: nowrap;
}

.monitor-chip .bar {
  flex: none;
  width: 30px;
  height: 4px;
  border-radius: 999px;
  background: var(--bg-hover);
  overflow: hidden;
}

.monitor-chip .fill {
  display: block;
  height: 100%;
  border-radius: 999px;
  background: var(--success);
  transition: width 0.3s ease;
}

.tone-warn .fill,
.tone-warn .value {
  color: var(--warn);
  background: var(--warn);
}

.tone-warn .value {
  background: transparent;
}

.tone-danger .fill,
.tone-danger .value {
  color: var(--danger);
  background: var(--danger);
}

.tone-danger .value {
  background: transparent;
}

.tone-ok .value {
  color: var(--text);
}

.tone-muted .value {
  color: var(--text-faint);
}

.offline .monitor-chip {
  border-color: rgba(248, 113, 113, 0.35);
}

.panel {
  position: absolute;
  top: calc(100% + 8px);
  right: 0;
  z-index: 40;
  width: 268px;
  padding: 10px 12px 6px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius);
  background: var(--bg-elevated);
  box-shadow: var(--shadow);
}

.panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 6px;
  font-size: 12px;
  font-weight: 600;
}

.hint {
  font-size: 10.5px;
  font-weight: 400;
  color: var(--text-faint);
}

.block + .block {
  border-top: 1px dashed var(--border);
  padding-top: 8px;
}

.block {
  padding-bottom: 6px;
}

.row-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11.5px;
  color: var(--text-dim);
}

.mini-bar {
  margin: 5px 0 6px;
  height: 5px;
  border-radius: 999px;
  background: var(--bg-hover);
  overflow: hidden;
}

.mini-fill {
  display: block;
  height: 100%;
  background: var(--accent);
  transition: width 0.3s ease;
}

.mini-fill.disk {
  background: var(--text-faint);
}

.kv {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
  color: var(--text-dim);
  line-height: 1.7;
}

.kv .mono,
.mono {
  font-family: var(--mono);
  font-size: 11px;
}

.sub-line {
  color: var(--text-faint);
  font-size: 10.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  display: block;
}

.spark {
  width: 100%;
  height: 34px;
  margin-top: 4px;
  border-radius: var(--radius-sm);
  background: var(--bg-app);
}

.spark-line {
  fill: none;
  stroke-width: 1.6;
  vector-effect: non-scaling-stroke;
}

.spark-line.gpu {
  stroke: var(--accent);
}

.spark-line.cpu {
  stroke: var(--success);
}

.spark-line.mem {
  stroke: var(--warn);
}
</style>
