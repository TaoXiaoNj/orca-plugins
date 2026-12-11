// No build step: Orca strips the types and compiles the JSX when the panel loads.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Collapsible,
  EmptyState,
  Grid,
  Heading,
  IconButton,
  Input,
  plugin,
  read,
  RelativeTime,
  Row,
  Separator,
  set,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  type PanelContext
} from 'orca'
import type {
  ErrorEvent,
  ErrorEventKind,
  ModelStats,
  RecentTtft,
  StatsSnapshot,
  StatsTotals,
  UpstreamAlert,
  WindowKey,
  WorkspaceStats
} from './protocol'

const snapshot = atom<StatsSnapshot | null>(null)
const loading = atom(false)
const error = atom<string | null>(null)
// Keep the selected window in memory only: a persisted value makes screenshots and checks
// inherit whatever tab the last run left behind instead of the intended default.
const windowAtom = atom<WindowKey>('30m')
type PanelView = 'overview' | 'workspaces'
const viewAtom = atom<PanelView>('overview')
const customFrom = atom('')
const customTo = atom('')
const expandedEvents = atom<string[]>([])
// Drives the blinking marker on live upstream warnings; only runs while warnings exist.
const pulseAtom = atom(true)

function dayStart(value: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim())
  if (!match) return Number.NaN
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime()
}

function dayString(offsetDays = 0): string {
  const date = new Date()
  date.setDate(date.getDate() + offsetDays)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

let requestId = 0

async function load(force: boolean): Promise<void> {
  const id = ++requestId
  set(loading, true)
  set(error, null)
  try {
    const active = read(windowAtom)
    const from = dayStart(read(customFrom) || dayString(-1))
    const to = dayStart(read(customTo) || dayString())
    const request: { window: WindowKey; from?: number; to?: number; refresh: boolean } = {
      window: active,
      refresh: force
    }
    if (active === 'custom' && Number.isFinite(from) && Number.isFinite(to) && to >= from) {
      request.from = from
      request.to = to + 86_400_000
    }
    const answer = await plugin.request('stats.get', request)
    if (id === requestId) set(snapshot, answer)
  } catch (failure) {
    if (id === requestId) {
      set(error, failure instanceof Error ? failure.message : String(failure))
    }
  } finally {
    if (id === requestId) set(loading, false)
  }
}

export function setup(ctx: PanelContext): () => void {
  void load(false)
  const timer = setInterval(() => {
    if (read(ctx.visible)) void load(false)
  }, 60_000)
  const pulseTimer = setInterval(() => {
    if (!read(ctx.visible)) return
    if ((read(snapshot)?.alerts?.length ?? 0) === 0) return
    set(pulseAtom, !read(pulseAtom))
  }, 900)
  return () => {
    clearInterval(timer)
    clearInterval(pulseTimer)
  }
}

function formatCount(value: number): string {
  return value.toLocaleString('en-US')
}

function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`
  if (value >= 10_000) return `${(value / 1000).toFixed(1)}k`
  if (value >= 1000) return `${(value / 1000).toFixed(2)}k`
  return String(value)
}

function formatMs(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—'
  if (value < 1000) return `${Math.round(value)}ms`
  if (value < 60_000) return `${(value / 1000).toFixed(value < 10_000 ? 2 : 1)}s`
  return `${(value / 60_000).toFixed(1)}min`
}

function formatRate(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—'
  return `${value.toFixed(1)} tok/s`
}

function formatPercent(value: number): string {
  return `${(value * 100).toFixed(1)}%`
}

function formatTime(value: number): string {
  const date = new Date(value)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function tailPath(value: string): string {
  const parts = value.split('/').filter(Boolean)
  return parts.slice(-2).join('/')
}

// Thresholds live together so they are easy to tune later. `good` is the boundary where a
// metric becomes fully healthy; `warn` is the last value still shown as a warning.
export const KPI_THRESHOLDS = {
  okRate: { good: 0.995, warn: 0.98 },
  ttftMs: { good: 3000, warn: 6000 },
  rate: { good: 100, warn: 50 },
  durationMs: { good: 6000, warn: 15000 }
} as const

export type MetricTone = 'success' | 'warning' | 'danger'

export function higherIsBetterTone(value: number | null, good: number, warn: number): MetricTone {
  if (value === null || !Number.isFinite(value)) return 'warning'
  if (value >= good) return 'success'
  if (value >= warn) return 'warning'
  return 'danger'
}

export function lowerIsBetterTone(value: number | null, good: number, warn: number): MetricTone {
  if (value === null || !Number.isFinite(value)) return 'warning'
  if (value < good) return 'success'
  if (value <= warn) return 'warning'
  return 'danger'
}

function KpiCard(props: { label: string; value: string; sub?: string; tone: MetricTone }) {
  return (
    <Box
      background={props.tone}
      radius="md"
      padding="sm"
      gap="none"
      grow
      minWidth={140}
    >
      <Text size="xs" muted>
        {props.label}
      </Text>
      <Text size="md" weight="semibold" tone={props.tone}>
        {props.value}
      </Text>
      {props.sub ? (
        <Text size="xs" muted>
          {props.sub}
        </Text>
      ) : null}
    </Box>
  )
}

function recentTone(p50: number | null): MetricTone {
  if (p50 === null) return 'warning'
  if (p50 < 1000) return 'success'
  if (p50 < 3000) return 'warning'
  return 'danger'
}

const SECTION_TONES = ['neutral', 'accent', 'success', 'warning', 'danger'] as const
type SectionTone = (typeof SECTION_TONES)[number]

/** Sub-section label: a thin tone bar plus one strong line, with an optional muted hint. */
function SectionTitle(props: { title: string; hint?: string; tone?: SectionTone }) {
  return (
    <Row justify="between" align="center" gap="xs" wrap>
      <Row gap="xs" align="center">
        <Box width={3} height={14} radius="full" background={props.tone ?? 'accent'} />
        <Text size="sm" weight="semibold">
          {props.title}
        </Text>
      </Row>
      {props.hint ? (
        <Text size="xs" muted>
          {props.hint}
        </Text>
      ) : null}
    </Row>
  )
}

function RecentLatency(props: { rows: RecentTtft[] }) {
  return (
    <Stack gap="sm">
      <SectionTitle title="首 token 响应（最近）" hint="只统计成功调用" />
      <Row gap="sm" wrap>
        {props.rows.map((row) => (
          <Box
            key={row.minutes}
            grow
            minWidth={92}
            background={recentTone(row.p50)}
            padding="sm"
            gap="none"
            radius="md"
          >
            <Text size="xs" muted>
              {row.minutes} 分钟
            </Text>
            <Text size="md" weight="semibold" tone={row.p50 === null ? 'neutral' : recentTone(row.p50)}>
              {formatMs(row.p50)}
            </Text>
            <Text size="xs" muted>
              p90 {formatMs(row.p90)} · {formatCount(row.calls)} 次
            </Text>
          </Box>
        ))}
      </Row>
    </Stack>
  )
}

export const MODEL_BAR_CELLS = 24

/** Character-cell length of a bar, scaled to the slowest/biggest value in its group. */
export function barCells(value: number | null, max: number | null, cells = MODEL_BAR_CELLS): number {
  if (value === null || !Number.isFinite(value) || value <= 0 || max === null || max <= 0) return 0
  return Math.max(2, Math.min(cells, Math.round((value / max) * cells)))
}

/** Green for the best model in one metric, red for the worst, amber in between. */
export function rankTone(index: number, count: number): MetricTone {
  if (count <= 1 || index <= 0) return 'success'
  return index >= count - 1 ? 'danger' : 'warning'
}

/** A plain-language marker for the first and last place inside one metric. */
export function rankMarker(index: number, count: number): string {
  if (count <= 1) return ''
  if (index <= 0) return '🏆'
  return index >= count - 1 ? '🐢' : ''
}

type ModelMetricKey = 'ttftP50' | 'rateP50' | 'durP50'

/** Orders models inside one metric: fastest/shortest first, highest rate first. */
export function rankModelMetric(models: readonly ModelStats[], key: ModelMetricKey): ModelStats[] {
  const higher = key === 'rateP50'
  return models
    .filter((model) => model[key] !== null && Number.isFinite(model[key]))
    .sort((left, right) => {
      const a = left[key] as number
      const b = right[key] as number
      return higher ? b - a : a - b
    })
}

function MetricGroup(props: {
  title: string
  models: readonly ModelStats[]
  metric: ModelMetricKey
  format: (value: number | null) => string
}) {
  const ranked = rankModelMetric(props.models, props.metric)
  if (ranked.length === 0) return null
  const max = Math.max(...ranked.map((model) => model[props.metric] as number))
  const best = ranked[0]
  return (
    <Stack gap="sm">
      <Row justify="between" align="center" gap="xs" wrap>
        <Text size="xs" weight="semibold">
          {props.title}
        </Text>
        <Text size="xs" muted>
          最优 {best.model || best.provider}
        </Text>
      </Row>
      {ranked.map((model, index) => {
        const value = model[props.metric]
        const fill = barCells(value, max)
        const tone = rankTone(index, ranked.length)
        const bestValue = best[props.metric] as number
        const pct =
          value === null || index === 0 || bestValue <= 0
            ? 0
            : Math.round((((value as number) - bestValue) / bestValue) * 100)
        return (
          <Box key={`${model.provider}\u0000${model.model}`} paddingY="xs">
            <Stack gap="xs">
              <Row justify="between" align="center" gap="xs">
                <Box grow>
                  <Row gap="xs" align="center">
                    <Box width={18} shrink={false}>
                      <Text size="xs" muted={index > 0 && index < ranked.length - 1}>
                        {rankMarker(index, ranked.length) || String(index + 1)}
                      </Text>
                    </Box>
                    <Text size="xs" weight="medium">
                      {model.model || model.provider || '未知模型'}
                    </Text>
                  </Row>
                </Box>
                <Box width={52} shrink={false}>
                  <Text size="xs" weight="semibold" tone={tone}>
                    {props.format(value)}
                  </Text>
                </Box>
                <Box width={42} shrink={false}>
                  <Text size="xs" muted>
                    {pct === 0 ? '' : `${pct > 0 ? '+' : ''}${pct}%`}
                  </Text>
                </Box>
              </Row>
              <Text size="xs" tone={tone}>
                {'█'.repeat(fill)}
              </Text>
            </Stack>
          </Box>
        )
      })}
    </Stack>
  )
}

/**
 * Per-model performance transposed by metric: all TTFT bars together, then rate, then
 * duration. Each group is sorted best-to-worst and colored by rank, so the gap between
 * models is visible without reading every number.
 */
function ModelPerformance(props: { models: ModelStats[] }) {
  const models = props.models.slice(0, 5)
  if (models.length === 0) return null
  const limited = models.filter((model) => model.quota > 0 || model.overload > 0)
  return (
    <Stack gap="md">
      <SectionTitle title="模型性能" hint="从好到差 · 绿=最优 红=最慢" />
      <Text size="xs" muted>
        调用量 {models.map((model) => `${model.model || model.provider} ${formatCount(model.calls)}`).join(' · ')}
      </Text>
      {limited.length > 0 ? (
        <Row gap="xs" align="center" wrap>
          {limited.map((model) => (
            <Row key={`${model.provider}\u0000${model.model}`} gap="xs" align="center">
              {model.quota > 0 ? (
                <Badge tone="warning">
                  {model.model} 配额 {model.quota}
                </Badge>
              ) : null}
              {model.overload > 0 ? (
                <Badge tone="danger">
                  {model.model} 过载 {model.overload}
                </Badge>
              ) : null}
            </Row>
          ))}
        </Row>
      ) : null}
      <MetricGroup
        title="TTFT p50（越低越好）"
        models={models}
        metric="ttftP50"
        format={formatMs}
      />
      <Separator />
      <MetricGroup
        title="输出速率 p50（tok/s，越高越好）"
        models={models}
        metric="rateP50"
        format={(value) => (value === null ? '—' : value.toFixed(1))}
      />
      <Separator />
      <MetricGroup
        title="单次耗时 p50（越低越好）"
        models={models}
        metric="durP50"
        format={formatMs}
      />
    </Stack>
  )
}

function UpstreamAlerts(props: { alerts: UpstreamAlert[] }) {
  if (props.alerts.length === 0) return null
  const pulse = read(pulseAtom)
  const urgent = props.alerts.some((alert) => alert.tone === 'danger')
  return (
    <Stack gap="sm">
      <SectionTitle
        title="上游健康提醒"
        hint="按最近 10 分钟与 24 小时基线比较"
        tone={urgent ? 'danger' : 'warning'}
      />
      {props.alerts.map((alert, index) => (
        <Callout
          key={`${alert.provider}-${alert.model}-${index}`}
          tone={alert.tone}
          title={alert.title}
          icon={alert.tone === 'danger' ? 'warning' : 'info'}
        >
          <Row gap="xs" align="center">
            <Text size="sm" tone={alert.tone} muted={!pulse}>
              ●
            </Text>
            <Text size="sm">{alert.detail}</Text>
          </Row>
        </Callout>
      ))}
    </Stack>
  )
}

function windowLabel(window: WindowKey): string {
  switch (window) {
    case '30m':
      return '30 分钟'
    case '1h':
      return '1 小时'
    case '2h':
      return '2 小时'
    case '5h':
      return '5 小时'
    case '24h':
      return '24 小时'
    case '2d':
      return '2 天'
    default:
      return '自定义区间'
  }
}

const EVENT_LABEL: Record<ErrorEventKind, string> = {
  quota: '配额',
  overload: '过载',
  other: '其它'
}

const EVENT_TONE: Record<ErrorEventKind, 'danger' | 'warning' | 'neutral'> = {
  quota: 'warning',
  overload: 'danger',
  other: 'neutral'
}

export const SPARK_ROWS = 5

export interface SparkBar {
  rows: number
  tone: 'success' | 'warning' | 'danger'
}

// Box backgrounds are tinted (nearly black in the dark theme), so the bars are drawn as
// tone-colored block glyphs. That keeps the bars exactly the same hue as the legend dots.
// Each bar is a bottom-aligned Stack of block lines; Row align="end" keeps every column on
// one baseline even though the columns have different heights.
export function sparkBars(
  bins: ReadonlyArray<{ calls: number; quota: number; overload: number }>
): SparkBar[] {
  const max = Math.max(1, ...bins.map((bin) => bin.calls))
  return bins.map((bin) => ({
    rows:
      bin.calls <= 0
        ? 0
        : Math.max(1, Math.min(SPARK_ROWS, Math.round(Math.sqrt(bin.calls / max) * SPARK_ROWS))),
    tone:
      bin.overload > 0 ? ('danger' as const) : bin.quota > 0 ? ('warning' as const) : ('success' as const)
  }))
}

function LegendDot(props: { tone: 'success' | 'warning' | 'danger'; label: string }) {
  return (
    <Row gap="xs" align="center">
      <Text size="xs" tone={props.tone}>
        ●
      </Text>
      <Text size="xs" muted>
        {props.label}
      </Text>
    </Row>
  )
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/** X-axis ticks for the sparkline: clock times, with dates once the window exceeds a day. */
export function axisTicks(
  start: number,
  end: number,
  count?: number
): Array<{ at: number; label: string }> {
  const span = Math.max(0, end - start)
  const ticks = count ?? (span > 24 * 3_600_000 ? 4 : 5)
  return Array.from({ length: ticks }, (_, index) => {
    const at = start + (span * index) / Math.max(1, ticks - 1)
    const date = new Date(at)
    const clock = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
    return {
      at,
      label:
        span > 24 * 3_600_000
          ? `${date.getMonth() + 1}-${pad2(date.getDate())} ${clock}`
          : clock
    }
  })
}

function Sparkline(props: {
  workspace: WorkspaceStats
  binLabel: string
  windowStart: number
  windowEnd: number
}) {
  const bars = sparkBars(props.workspace.sparkline ?? [])
  const ticks = axisTicks(props.windowStart, props.windowEnd)
  return (
    <Stack gap="xs">
      <Row justify="end" gap="sm" align="center" wrap>
        <LegendDot tone="success" label="正常" />
        <LegendDot tone="danger" label="过载" />
        <LegendDot tone="warning" label="配额" />
      </Row>
      <Stack gap="xs">
        <Row gap="none" align="end">
          {bars.map((bar, index) => (
            <Stack key={index} gap="none">
              {Array.from({ length: bar.rows }).map((_, line) => (
                <Text key={line} size="xs" tone={bar.tone}>
                  █
                </Text>
              ))}
              <Text size="xs" muted>
                ▁
              </Text>
            </Stack>
          ))}
        </Row>
        <Row justify="between" gap="xs">
          {ticks.map((tick) => (
            <Text key={tick.at} size="xs" muted>
              {tick.label}
            </Text>
          ))}
        </Row>
      </Stack>
    </Stack>
  )
}

function binLabel(snap: StatsSnapshot): string {
  const span = Math.max(1, snap.windowEnd - snap.windowStart) / 48
  if (span < 90_000) return `每 ${Math.round(span / 1000)} 秒`
  if (span < 90 * 60_000) return `每 ${Math.round(span / 60_000)} 分钟`
  const hours = span / 3_600_000
  return `每 ${hours.toFixed(hours % 1 === 0 ? 0 : 1)} 小时`
}

function WorkspaceCard(props: {
  workspace: WorkspaceStats
  weak?: boolean
  binLabel: string
  windowStart: number
  windowEnd: number
}) {
  const workspace = props.workspace
  const weak = props.weak === true
  const peak = Math.max(0, ...(workspace.sparkline ?? []).map((bin) => bin.calls))
  const ambiguous = workspace.kind === 'ambiguous'
  const historical = workspace.historical === true
  const health =
    workspace.overload > 0 ? 'danger' : workspace.quota > 0 ? 'warning' : 'neutral'
  return (
    <Box border={health} radius="md">
      <Card
        title={workspace.name}
        description={
          ambiguous
            ? `folder 末两段匹配到多个 workspace${workspace.folder ? `：${workspace.folder}` : ''}`
            : historical
              ? `历史工作区${workspace.folder ? ` · ${workspace.folder}` : ''}`
              : weak
                ? 'cwd 未知或没有匹配到工作区'
                : `${workspace.branch ? `${workspace.branch} · ` : ''}${tailPath(workspace.path)}`
        }
      >
        <Stack gap="xs">
          <Row justify="between" align="center" gap="xs" wrap>
            <Text size="xs" muted>
              {weak
                ? '未归属'
                : ambiguous
                  ? 'folder 歧义'
                  : historical
                    ? '历史工作区'
                    : workspace.kind === 'worktree'
                      ? 'worktree'
                      : 'folder'}
            </Text>
            <Row gap="xs" align="center" wrap>
              {ambiguous ? <Badge tone="warning">歧义</Badge> : null}
              {historical ? <Badge tone="neutral">历史</Badge> : null}
              {workspace.quota > 0 ? (
                <Badge tone="warning">配额 {workspace.quota}</Badge>
              ) : null}
              {workspace.overload > 0 ? (
                <Badge tone="danger">过载 {workspace.overload}</Badge>
              ) : null}
              {workspace.absorbed > 0 ? (
                <Text size="xs" muted>
                  吸收 {workspace.absorbed}
                </Text>
              ) : null}
              <Badge tone={weak ? 'neutral' : 'accent'}>{formatCount(workspace.calls)} 次</Badge>
            </Row>
          </Row>
          <Row gap="sm" wrap>
            <Box gap="none" grow minWidth={92}>
              <Text size="xs" muted>
                TTFT p50
              </Text>
              <Text size="md" weight="semibold" muted={weak}>
                {formatMs(workspace.ttftP50)}
              </Text>
            </Box>
            <Box gap="none" grow minWidth={92}>
              <Text size="xs" muted>
                输出速率
              </Text>
              <Text size="md" weight="semibold" muted={weak}>
                {formatRate(workspace.rateP50)}
              </Text>
            </Box>
            <Box gap="none" grow minWidth={92}>
              <Text size="xs" muted>
                耗时 p50
              </Text>
              <Text size="md" weight="semibold" muted={weak}>
                {formatMs(workspace.durP50)}
              </Text>
            </Box>
          </Row>
          <Sparkline
            workspace={workspace}
            binLabel={props.binLabel}
            windowStart={props.windowStart}
            windowEnd={props.windowEnd}
          />
          <Row justify="between" gap="xs" wrap>
            <Text size="xs" muted>
              输出 {formatTokens(workspace.out)}
            </Text>
            <Text size="xs" muted>
              {props.binLabel} · 窗口内 · 峰值 {formatCount(peak)}
            </Text>
          </Row>
          <Stack gap="none">
            <Row justify="between" gap="xs" wrap>
              <Text size="xs" muted>
                {`累计 ${formatTokens(
                  workspace.lifetime.input + workspace.lifetime.out
                )} tok`}
              </Text>
              <Text size="xs" muted>
                {`${formatCount(workspace.lifetime.agents)} 个 agent · 全时段`}
              </Text>
            </Row>
            <Text size="xs" muted>
              {`入 ${formatTokens(workspace.lifetime.input)} / 出 ${formatTokens(
                workspace.lifetime.out
              )} / 缓存 ${formatTokens(workspace.lifetime.cacheRead)}`}
            </Text>
          </Stack>
        </Stack>
      </Card>
    </Box>
  )
}

type CompositionTone = 'success' | 'danger' | 'warning' | 'other'

const COMPOSITION_BACKGROUND: Record<CompositionTone, 'success' | 'danger' | 'warning' | 'muted'> =
  {
    success: 'success',
    danger: 'danger',
    warning: 'warning',
    other: 'muted'
  }

// Percentage widths are laid out by hand: tiny slivers get a 2px minimum instead of a
// rounded-to-zero width, and the largest slice absorbs the rounding so the bar stays 100%.
export const STACK_MIN_PCT = 0.5

export function stackWidths(counts: ReadonlyArray<number>, minPct = STACK_MIN_PCT): Array<number | null> {
  const total = counts.reduce((sum, count) => sum + count, 0)
  if (total <= 0) return counts.map(() => null)
  const pcts = counts.map((count) => (count / total) * 100)
  const tiny = pcts.map((pct) => pct < minPct)
  const tinyCount = tiny.filter(Boolean).length
  const reserved = tinyCount * minPct + (tinyCount > 0 ? 0.5 : 0)
  const bigSum = pcts.reduce((sum, pct, index) => (tiny[index] ? sum : sum + pct), 0)
  const widths = pcts.map((pct, index) =>
    tiny[index] ? null : Math.max(1, Math.round((pct / bigSum) * (100 - reserved)))
  )
  const bigIndexes = widths.map((width, index) => (width === null ? -1 : index)).filter((index) => index >= 0)
  if (bigIndexes.length > 0) {
    const widest = bigIndexes.reduce((best, index) => (widths[index]! > widths[best]! ? index : best), bigIndexes[0]!)
    const sum = bigIndexes.reduce((acc, index) => acc + widths[index]!, 0)
    widths[widest] = Math.max(1, widths[widest]! + (100 - Math.round(reserved) - sum))
  }
  return widths
}

function Composition(props: { totals: StatsTotals }) {
  const { totals } = props
  const parts: Array<{ label: string; count: number; tone: CompositionTone }> = [
    { label: '成功', count: totals.success, tone: 'success' },
    { label: '配额', count: totals.quota, tone: 'warning' },
    { label: '过载', count: totals.overload, tone: 'danger' },
    { label: '其它错误', count: totals.otherErrors, tone: 'other' }
  ]
  const total = parts.reduce((sum, part) => sum + part.count, 0) || 1
  const widths = stackWidths(parts.map((part) => part.count))
  return (
    <Stack gap="sm">
      <SectionTitle title="调用构成" />
      <Row gap="none" align="stretch">
        {parts.map((part, index) => {
          const width = widths[index]
          return width === null ? (
            <Box key={part.label} minWidth={2} height={12} background={COMPOSITION_BACKGROUND[part.tone]} />
          ) : (
            <Box
              key={part.label}
              width={`${width}%` as `${number}%`}
              minWidth={2}
              height={12}
              background={COMPOSITION_BACKGROUND[part.tone]}
            />
          )
        })}
      </Row>
      <Row gap="sm" wrap>
        {parts.map((part) => (
          <Row key={part.label} gap="xs" align="center">
            <Text size="xs" tone={part.tone === 'other' ? undefined : part.tone} muted={part.tone === 'other'}>
              ●
            </Text>
            <Text size="xs" muted={part.tone === 'other'}>
              {part.label} {((part.count / total) * 100).toFixed(1)}%
            </Text>
          </Row>
        ))}
      </Row>
    </Stack>
  )
}

const EVENT_MERGE_PREFIX = 60

export interface MergedEvent {
  event: ErrorEvent
  count: number
  firstT: number
  lastT: number
}

export function mergeKey(event: ErrorEvent): string {
  return [
    event.workspaceId || event.workspaceName,
    event.provider,
    event.model,
    event.kind,
    event.message.trim().replace(/\s+/g, ' ').slice(0, EVENT_MERGE_PREFIX)
  ].join('\u0000')
}

// Long URLs and stack traces have no spaces, so a narrow sidebar would otherwise scroll
// horizontally instead of wrapping. Zero-width spaces after separators (and every 48 chars
// as a last resort) let the text break without changing what it says.
export function breakable(text: string, every = 48): string {
  const chunked = text.replace(new RegExp(`([\\s\\S]{${every}})`, 'g'), `$1\u200B`)
  return chunked.replace(/([/:?&=_])/g, `$1\u200B`)
}

// Repeated storms (one provider failing the same way in one workspace) collapse into one
// row with a ×N counter, so a handful of real incidents cannot fill the whole panel.
export function mergeEvents(events: ReadonlyArray<ErrorEvent>, limit = 10): MergedEvent[] {
  const groups = new Map<string, MergedEvent>()
  for (const event of events) {
    const key = mergeKey(event)
    const existing = groups.get(key)
    if (!existing) {
      groups.set(key, { event, count: 1, firstT: event.t, lastT: event.t })
      continue
    }
    existing.count += 1
    existing.firstT = Math.min(existing.firstT, event.t)
    existing.lastT = Math.max(existing.lastT, event.t)
  }
  return [...groups.values()].sort((left, right) => right.lastT - left.lastT).slice(0, limit)
}

function ErrorEvents(props: { events: ErrorEvent[] }) {
  if (props.events.length === 0) {
    return <EmptyState title="窗口内没有限流或错误" />
  }
  const expanded = read(expandedEvents)
  const merged = mergeEvents(props.events)
  const toggle = (key: string) => {
    set(
      expandedEvents,
      expanded.includes(key) ? expanded.filter((item) => item !== key) : [...expanded, key]
    )
  }
  return (
    <Stack gap="md">
      {merged.map((item, index) => {
        const key = mergeKey(item.event)
        const open = expanded.includes(key)
        const long = item.event.message.length > 100
        return (
          <Stack key={key} gap="sm">
            {index > 0 ? <Separator /> : null}
            <Stack gap="none">
              <Row justify="between" align="center" gap="xs" wrap>
                <Row gap="xs" align="center" wrap>
                  <RelativeTime at={item.firstT} format="short" muted />
                  {item.count > 1 && item.lastT - item.firstT >= 3_600_000 ? (
                    <Text size="xs" muted>
                      – <RelativeTime at={item.lastT} format="short" muted />
                    </Text>
                  ) : null}
                  <Text size="sm" weight="medium" truncate>
                    {item.event.workspaceName}
                  </Text>
                  <Badge tone={EVENT_TONE[item.event.kind]}>{EVENT_LABEL[item.event.kind]}</Badge>
                  {item.count > 1 ? (
                    <Text size="xs" weight="semibold">
                      ×{item.count}
                    </Text>
                  ) : null}
                </Row>
                <Row gap="xs" align="center">
                  <Text size="xs" muted truncate>
                    {item.event.provider
                      ? `${item.event.provider}/${item.event.model}`
                      : item.event.model || '未知模型'}
                  </Text>
                  {long ? (
                    <Button size="xs" variant="ghost" onPress={() => toggle(key)}>
                      {open ? '收起' : '展开'}
                    </Button>
                  ) : null}
                </Row>
              </Row>
              <Text size="xs" muted truncate={!open}>
                {open
                  ? breakable(item.event.message) || '无错误详情'
                  : item.event.message.slice(0, 100) || '无错误详情'}
              </Text>
            </Stack>
          </Stack>
        )
      })}
    </Stack>
  )
}

function Summary(props: { snap: StatsSnapshot }) {
  const { totals } = props.snap
  const limits = totals.quota + totals.overload
  const anomalies = limits + totals.otherErrors
  const calloutTone =
    totals.overload > 0 ? 'danger' : limits > 0 || totals.otherErrors > 0 ? 'warning' : 'success'
  const calloutTitle =
    anomalies > 0
      ? `${windowLabel(props.snap.window)} ${formatCount(anomalies)} 次异常`
      : '窗口内无限制、无错误'
  const otherSources = totals.otherErrorSources ?? []
  const limitLine =
    `限流 ${formatCount(limits)}（配额 ${formatCount(totals.quota)} · 过载 ${formatCount(totals.overload)}）` +
    `· 其它错误 ${formatCount(totals.otherErrors)} · 取消 ${formatCount(totals.cancelled)}` +
    ` · 另有 ${formatCount(totals.absorbed)} 次被自动重试吸收`
  const sourceLine = otherSources.length
    ? `其它错误主要来自 ${otherSources
        .map(
          (source) =>
            `${source.status} ${source.label || '无错误详情'} ×${formatCount(source.count)}（${source.agent}）`
        )
        .join('、')}`
    : ''
  const okTone = higherIsBetterTone(
    totals.okRate,
    KPI_THRESHOLDS.okRate.good,
    KPI_THRESHOLDS.okRate.warn
  )
  const ttftTone = lowerIsBetterTone(
    totals.ttftP50,
    KPI_THRESHOLDS.ttftMs.good,
    KPI_THRESHOLDS.ttftMs.warn
  )
  const rateTone = higherIsBetterTone(
    totals.rateP50,
    KPI_THRESHOLDS.rate.good,
    KPI_THRESHOLDS.rate.warn
  )
  const durTone = lowerIsBetterTone(
    totals.durP50,
    KPI_THRESHOLDS.durationMs.good,
    KPI_THRESHOLDS.durationMs.warn
  )
  return (
    <Stack gap="md">
      <Callout tone={calloutTone} title={calloutTitle}>
        <Stack gap="none">
          <Text size="sm">{limitLine}</Text>
          {sourceLine ? <Text size="sm">{sourceLine}</Text> : null}
        </Stack>
      </Callout>
      <UpstreamAlerts alerts={props.snap.alerts ?? []} />
      <RecentLatency rows={props.snap.recentTtft ?? []} />
      <Grid columns={2} minItemWidth="sm" gap="sm">
        <KpiCard
          label="成功率"
          value={formatPercent(totals.okRate)}
          sub={`成功 ${formatCount(totals.success)} / ${formatCount(totals.calls)}`}
          tone={okTone}
        />
        <KpiCard
          label="TTFT p50"
          value={formatMs(totals.ttftP50)}
          sub={`p90 ${formatMs(totals.ttftP90)}`}
          tone={ttftTone}
        />
        <KpiCard
          label="输出速率 p50"
          value={formatRate(totals.rateP50)}
          sub={totals.firstTextP50 === null ? undefined : `首文本 ${formatMs(totals.firstTextP50)}`}
          tone={rateTone}
        />
        <KpiCard
          label="耗时 p50"
          value={formatMs(totals.durP50)}
          sub={`p90 ${formatMs(totals.durP90)}`}
          tone={durTone}
        />
      </Grid>
      <Composition totals={totals} />
      <ModelPerformance models={props.snap.models ?? []} />
    </Stack>
  )
}

function Body(props: {
  snap: StatsSnapshot | null
  error: string | null
  busy: boolean
  view: PanelView
}) {
  if (!props.snap && props.error) {
    return (
      <Callout tone="danger" title="读取失败" icon="error">
        <Stack gap="xs">
          <Text size="sm">{props.error}</Text>
          <Button size="sm" icon="refresh" onPress={() => void load(true)}>
            重试
          </Button>
        </Stack>
      </Callout>
    )
  }
  if (!props.snap) {
    return props.busy ? (
      <Spinner label="正在读取 magpie 日志…" />
    ) : (
      <EmptyState title="暂无调用数据" description="近 24 小时、7 天和全部范围内都没有记录。" />
    )
  }
  const snap = props.snap
  if (snap.totals.calls === 0) {
    return <EmptyState title="该时间窗暂无调用" description="切换时间范围或稍后刷新。" />
  }
  if (props.view === 'overview') {
    return (
      <Stack gap="md">
        <Summary snap={snap} />
        {props.error ? (
          <Callout tone="warning" title="刷新失败，显示上次结果">
            <Text size="xs">{props.error}</Text>
          </Callout>
        ) : null}
        <Separator />
        <Heading level={2}>限流与错误</Heading>
        <Collapsible
          title={`最近 ${mergeEvents(snap.events).length} 条异常事件`}
          description="配额 / 过载 / 其它错误，相同的连续错误合并为 ×N"
          defaultOpen
        >
          <ErrorEvents events={snap.events} />
        </Collapsible>
      </Stack>
    )
  }
  // Orca refuses a declarative tree with more than 400 nodes. Keep the highest-volume cards
  // and summarize the tail instead of failing the whole panel when history has many folders.
  const visible = snap.workspaces.slice(0, 10)
  const hidden = snap.workspaces.slice(visible.length)
  const hiddenCalls = hidden.reduce((sum, workspace) => sum + workspace.calls, 0)
  return (
    <Stack gap="md">
      <Heading level={2}>工作区（当前优先 · Top 10）</Heading>
      <Text size="xs" muted>
        当前已打开优先；同一组内配额 / 过载异常优先，再按调用量。
      </Text>
      <Stack gap="md">
        {visible.map((workspace, index) => {
          const startsHistory =
            workspace.historical === true && visible[index - 1]?.historical !== true
          return (
            <Stack key={workspace.id} gap="sm">
              {startsHistory ? (
                <Stack gap="xs">
                  <Separator />
                  <Text size="xs" muted>
                    已关闭的历史工作区
                  </Text>
                </Stack>
              ) : null}
              <WorkspaceCard
                workspace={workspace}
                binLabel={binLabel(snap)}
                windowStart={snap.windowStart}
                windowEnd={snap.windowEnd}
              />
            </Stack>
          )
        })}
        {snap.unassigned ? (
          <WorkspaceCard
            key="unassigned"
            workspace={snap.unassigned}
            binLabel={binLabel(snap)}
            windowStart={snap.windowStart}
            windowEnd={snap.windowEnd}
            weak
          />
        ) : null}
        {hidden.length > 0 ? (
          <Text size="xs" muted>
            另有 {formatCount(hidden.length)} 个分组（{formatCount(hiddenCalls)} 次调用）排在后面，未逐张展示。
          </Text>
        ) : null}
      </Stack>
    </Stack>
  )
}

function TimeRangeFilter() {
  const active = read(windowAtom)
  const busy = read(loading)
  const fromText = read(customFrom)
  const toText = read(customTo)
  return (
    <Stack gap="md">
      <Row>
        <Box background="muted" radius="md" paddingX="sm" paddingY="xs">
          <Tabs
          label="时间范围"
        value={active}
        onChange={(value) => {
          set(windowAtom, value as WindowKey)
          set(snapshot, null)
          void load(false)
        }}
      >
        <Tab value="30m" label="30 分">
          {null}
        </Tab>
        <Tab value="1h" label="1 时">
          {null}
        </Tab>
        <Tab value="2h" label="2 时">
          {null}
        </Tab>
        <Tab value="5h" label="5 时">
          {null}
        </Tab>
        <Tab value="24h" label="24 时">
          {null}
        </Tab>
        <Tab value="2d" label="2 天">
          {null}
        </Tab>
        <Tab value="custom" label="自定义">
          {null}
        </Tab>
          </Tabs>
        </Box>
      </Row>
      {active === 'custom' ? (
        <Row gap="sm" align="end" wrap>
          <Input
            label="起始日期"
            placeholder="YYYY-MM-DD"
            value={fromText || dayString(-1)}
            onChange={(value) => set(customFrom, value)}
          />
          <Input
            label="结束日期"
            placeholder="YYYY-MM-DD"
            value={toText || dayString()}
            onChange={(value) => set(customTo, value)}
          />
          <Button
            size="sm"
            icon="refresh"
            disabled={busy}
            onPress={() => {
              set(snapshot, null)
              void load(false)
            }}
          >
            应用
          </Button>
        </Row>
      ) : null}
    </Stack>
  )
}

export default function Panel() {
  const snap = read(snapshot)
  const busy = read(loading)
  const failure = read(error)
  const view = read(viewAtom)
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Stack gap="none">
          <Heading level={2}>API 用量</Heading>
          <Row gap="xs" align="center">
            {busy ? <Spinner label="刷新中" labelHidden /> : null}
            {snap ? (
              <Text size="xs" muted>
                更新于 {formatTime(snap.generatedAt)}
              </Text>
            ) : null}
          </Row>
        </Stack>
        <IconButton
          icon="refresh"
          label="刷新"
          tooltip="重新读取日志"
          disabled={busy}
          onPress={() => void load(true)}
        />
      </Row>
      <TimeRangeFilter />
      <Row>
        <Box background="muted" radius="md" paddingX="sm" paddingY="xs">
          <Tabs
            label="视图"
            value={view}
            onChange={(value) => set(viewAtom, value as PanelView)}
          >
            <Tab value="overview" label="概览">
              {null}
            </Tab>
            <Tab value="workspaces" label="工作区">
              {null}
            </Tab>
          </Tabs>
        </Box>
      </Row>
      <Body snap={snap} error={failure} busy={busy} view={view} />
      <Text size="xs" muted>
        数据读取自 magpie usage.jsonl 与 routing 日志，按 folder/workspace 归属；无 folder 且无 cwd
        的调用保留在「未归属」。
      </Text>
    </Stack>
  )
}
