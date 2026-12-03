import { atom, read, update } from 'claude-code'
import type { EngineInterface, ModelUsage, ProcessRunResult, Register } from 'claude-code'

import type { Limit, Snapshot } from '../types'

const snapshot = atom({ plugin: 'desktop-statusline', key: 'snap' } as const, null)
const warned = atom({ plugin: 'desktop-statusline', key: 'warned' } as const, [])
const lastTurn = atom({ plugin: 'desktop-statusline', key: 'lastTurn' } as const, null)
const compactions = atom({ plugin: 'desktop-statusline', key: 'compactions' } as const, null)
// The plan limits as the desktop app's own usage card has them; null until it answered.
const plan = atom({ plugin: 'desktop-statusline', key: 'plan' } as const, null)
// The PC's offset from UTC in minutes, asked of Windows: the module's own clock may be in UTC.
const zone = atom({ plugin: 'desktop-statusline', key: 'zone' } as const, null)

const REFRESH_MS = 60_000
const PLAN_POLL_MS = 5_000
const ZONE_MAX_AGE_MS = 6 * 3_600_000
const FIVE_HOUR = ['five_hour', '5-hour limit']
const WARN_AT = [95, 80]
const LABELS: Record<string, string> = {
  five_hour: '5 часов',
  seven_day: 'Неделя',
  '5-hour limit': '5 часов',
  'Weekly · all models': 'Неделя',
}
const LABEL_CELLS = 8
const PERCENT_CELLS = 5
const DETAIL_GAP = 2
const METER_GAP = 3
const AGENT_ROWS = 3
// Desktop metrics in CSS px, calibrated against the SVG bars (whose width is exact px): a Box
// `width` cell, one column of `bodyColumns`, and an average glyph of the band's proportional
// font (6.5 px measured, 7 kept for safety). Everything is fitted in the same px as the bars.
const CELL_PX = 7.5
const COL_PX = 7.75
const CHAR_PX = 7
const SPARE = 0.97
const MIN_BAR_PX = 60
const MAX_BAR_PX = 180

const label = (kind: string) => LABELS[kind] ?? kind.replace(/^Weekly · /, 'Нед. ').replace(/_/g, ' ')
const tone = (percent: number) => (percent >= 95 ? 'error' : percent >= 80 ? 'warning' : undefined)

const tokens = (n: number) =>
  n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : `${n}`

// Drawn as an image, so it cannot follow the theme: a translucent track reads on light and dark.
// Room the /compact button takes at the right end of the context row.
const COMPACT_PX = 95

// The bar's fill: blue, amber from 80%, red from 95%. The /compact button takes the same
// colour from 80%, so it lights up when compacting is due.
const barColor = (percent: number) => (percent >= 95 ? '#e5484d' : percent >= 80 ? '#e0a030' : '#2f7de1')
const COMPACT_AT = 80
// The pill's border before compacting is due: the same frame, in the bar track's grey, so the
// button keeps one size and only its colour changes.
const COMPACT_IDLE_BORDER = '#808080'

const bar = (percent: number, width: number) => {
  const fill = barColor(percent)
  const filled = Math.round((Math.min(percent, 100) / 100) * width)
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="8" viewBox="0 0 ${width} 8">` +
    `<rect width="${width}" height="8" rx="4" fill="#808080" fill-opacity="0.3"/>` +
    `<rect width="${filled}" height="8" rx="4" fill="${fill}"/></svg>`
  )
}

const until = (iso: string, now: number) => {
  const minutes = Math.max(0, Math.round((Date.parse(iso) - now) / 60_000))
  if (minutes < 60) return `${minutes}м`
  if (minutes < 1440) return `${Math.floor(minutes / 60)}ч ${minutes % 60}м`
  return `${Math.floor(minutes / 1440)}д ${Math.floor((minutes % 1440) / 60)}ч`
}

// The wall-clock time of a moment, hh:mm, in the PC's time zone.
const clockTime = (iso: string, offsetMin: number) => {
  const d = new Date(Date.parse(iso) + offsetMin * 60_000)
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`
}

const elapsed = (ms: number) => {
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}с`
  if (s < 3600) return `${Math.floor(s / 60)}м ${s % 60}с`
  return `${Math.floor(s / 3600)}ч ${Math.floor((s % 3600) / 60)}м`
}

const ago = (ms: number) => {
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return '<1м'
  if (minutes < 60) return `${minutes}м`
  if (minutes < 1440) return `${Math.floor(minutes / 60)}ч ${minutes % 60}м`
  return `${Math.floor(minutes / 1440)}д ${Math.floor((minutes % 1440) / 60)}ч`
}

const cacheHit = (u: ModelUsage) => {
  const input = u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens
  return input === 0 ? null : Math.round((u.cache_read_input_tokens / input) * 100)
}

const isOnDesktop = async ($: EngineInterface) => (await $.session.surfaces()).includes('desktop')

// Each git command is written out in full at its call; this only reads the result.
const output = async (run: Promise<ProcessRunResult>) => {
  try {
    const ran = await run
    return ran.exitCode === 0 ? ran.stdout.trim() : null
  } catch {
    return null
  }
}

const warn = async ($: EngineInterface, limits: Limit[], now: number) => {
  const seen = await read($, warned)
  const fresh: string[] = []

  for (const limit of limits) {
    const threshold = WARN_AT.find(t => limit.percent >= t)
    const key = `${limit.kind}@${threshold}@${limit.resetsAt}`
    if (threshold === undefined || seen.includes(key)) continue

    fresh.push(key)
    const resets = limit.resetsAt ? ` · сброс через ${until(limit.resetsAt, now)}` : ''
    // The warning toasts are switched off.
    // $.ui.toast(`Лимит «${label(limit.kind)}»: ${limit.percent}%${resets}`, { timeoutMs: 8000 })
  }

  if (fresh.length > 0) await update($, warned, s => [...s, ...fresh].slice(-50))
}

// Asks the desktop app for the account's plan limits (its get_usage tool): no model call, no
// tokens. Not awaited by a hook, so a slow answer never holds the session.
// `isAttached`: called as the desktop surface attaches, when `surfaces()` may not name it yet.
const pollPlan = async ($: EngineInterface, isAttached = false) => {
  try {
    if (!isAttached && !(await isOnDesktop($))) return
    const result = await $.mcp.call('ccd_session_mgmt', 'get_usage', {})
    if (result.isError) return
    const text = (result.content.find(b => b.type === 'text') as { text?: string } | undefined)?.text
    const answer = (result.structuredContent ?? (text ? JSON.parse(text) : null)) as {
      plan?: { status?: string; windows?: { label: string; percentUsed: number; resetsAt?: string }[] }
    } | null
    if (answer?.plan?.status !== 'ok' || !answer.plan.windows) return
    // The reset time comes with drifting milliseconds; to the minute, so a warning is raised once.
    const limits: Limit[] = answer.plan.windows.map(w => ({
      kind: w.label,
      percent: Math.round(w.percentUsed),
      resetsAt: w.resetsAt ? `${w.resetsAt.slice(0, 16)}:00Z` : null,
    }))
    const now = await $.clock.now()
    await update($, plan, () => ({ at: now, limits }))
    // Shared with the other sessions, which show it until their own first answer.
    await $.store.set('plan', { at: now, limits })
    await warn($, limits, now)
  } catch {
    // The app did not answer: the band keeps the figures of the last response.
  }
}

const askZone = async ($: EngineInterface) => {
  try {
    const now = await $.clock.now()
    const known = await read($, zone)
    if (known !== null && now - known.at < ZONE_MAX_AGE_MS) return
    const ran = await $.process.run(
      ['powershell', '-NoProfile', '-Command', '[int][TimeZoneInfo]::Local.GetUtcOffset([DateTime]::Now).TotalMinutes'],
      { timeoutMs: 10_000 },
    )
    const minutes = Number(ran.stdout.trim())
    if (ran.exitCode === 0 && Number.isFinite(minutes)) await update($, zone, () => ({ at: now, minutes }))
  } catch {
    // No answer: the band falls back to the module's own time zone.
  }
}

const refresh = async ($: EngineInterface) => {
  if (!(await isOnDesktop($))) return

  const [usage, cwd, now, agents, prompts] = await Promise.all([
    // A local estimate (no API calls), asked for only its compaction window.
    $.session.usage({ breakdown: 'summary' }),
    $.session.cwd(),
    $.clock.now(),
    $.agent.list(),
    $.session.turns(),
  ])
  // Git is read for the top row only, which is switched off: not run.
  // const [status, dirs] = await Promise.all([
  //   output($.process.run(['git', 'status', '--porcelain=v2', '--branch'], { cwd, timeoutMs: 5000 })),
  //   output($.process.run(['git', 'rev-parse', '--git-dir', '--git-common-dir'], { cwd, timeoutMs: 5000 })),
  // ])
  const [status, dirs] = [null, null] as (string | null)[]

  const lines = status?.split('\n') ?? []
  const head = lines.find(l => l.startsWith('# branch.head '))?.slice(14)
  const ab = lines.find(l => l.startsWith('# branch.ab '))?.match(/\+(\d+) -(\d+)/)
  const [gitDir, commonDir] = dirs?.split('\n') ?? []
  const limits = usage.rateLimits.map(r => ({
    kind: r.kind,
    percent: r.percentUsed,
    resetsAt: r.resetsAt ?? null,
  }))
  // Measure against the auto-compact window when one smaller than the model's is set (the
  // autoCompactWindow setting, /autocompact, CLAUDE_CODE_AUTO_COMPACT_WINDOW), as /context does.
  const { tokens: contextTokens, window: modelWindow, breakdown } = usage.context
  const contextWindow = breakdown?.isAutoCompactEnabled ? Math.min(modelWindow, breakdown.rawMaxTokens) : modelWindow

  const snap: Snapshot = {
    at: now,
    startedAt: usage.startedAt,
    prompts,
    dir: cwd.split(/[\\/]/).pop() || cwd,
    branch: head && head !== '(detached)' ? head : null,
    isWorktree: gitDir !== commonDir,
    ahead: Number(ab?.[1] ?? 0),
    behind: Number(ab?.[2] ?? 0),
    changed: lines.filter(l => l && !l.startsWith('#')).length,
    contextPercent: contextTokens === undefined ? null : Math.round((contextTokens / contextWindow) * 100),
    contextTokens: contextTokens ?? null,
    contextWindow,
    costUsd: usage.cost?.usd ?? null,
    limits,
    agents: agents
      .filter(a => a.status === 'running')
      .map(a => ({ type: a.type, description: a.description })),
  }

  await update($, snapshot, () => snap)
  if ((await read($, plan)) === null) await warn($, limits, now)
  void pollPlan($)
  void askZone($)
}

export const register: Register = (on, options) => {
  // The main conversation's prompt-cache TTL (the `cache_ttl` option): 1 hour on a Claude
  // subscription within plan usage, 5 minutes with pay-as-you-go API billing, a cloud provider or usage credits.
  const cacheTtlMs = options.cache_ttl === '5m' ? 5 * 60_000 : 60 * 60_000

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await refresh($)
    $.clock.every(REFRESH_MS, () => void refresh($))
    $.clock.every(PLAN_POLL_MS, () => void pollPlan($))

    return started
  })

  on('session.attach', { surface: 'desktop' }, async ($, e, next) => {
    const attached = await next(e)
    await refresh($)
    void pollPlan($, true)

    return attached
  })

  on('session.measure', async ($, e, next) => {
    const measured = await next(e)
    await refresh($)

    return measured
  })

  on('turn.complete', async ($, e, next) => {
    const completed = await next(e)
    if (!e.agentId) {
      const at = await $.clock.now()
      await update($, lastTurn, () => ({
        at,
        durationMs: e.durationMs,
        model: e.usage?.model ?? null,
        cacheHit: e.usage ? cacheHit(e.usage) : null,
      }))
    }
    await refresh($)

    return completed
  })

  // A spawned agent shows as running only once it has started; look again shortly after.
  on('tool.call', { tool: 'Agent' }, ($, e, next) => {
    $.clock.after(2000, () => void refresh($))

    return next(e)
  })

  on('session.compact', async ($, e, next) => {
    const result = await next(e)
    if (e.trigger === 'precompute' || e.agentId || result.messages === undefined) return result

    const { startedAt } = await $.session.usage()
    await update($, compactions, c => ({
      since: startedAt,
      count: (c?.since === startedAt ? c.count : 0) + 1,
      before: result.tokensBefore ?? null,
      after: result.tokensAfter ?? null,
    }))

    return result
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.surface !== 'desktop' || e.props.hasSurvey) return next(e)

    const snap = await read($, snapshot)
    if (snap === null) return next(e)
    // The app's figures, this session's or a newer answer another session stored, while they
    // are fresh; else what the last response reported, or the old figures when it reported none.
    const own = await read($, plan)
    let asked = own
    if (own === null || snap.at - own.at > 2 * PLAN_POLL_MS) {
      const stored = (await $.store.get('plan').catch(() => undefined)) as { at: number; limits: Limit[] } | undefined
      if (stored && Array.isArray(stored.limits) && stored.at > (own?.at ?? 0)) asked = stored
    }
    const isFresh = asked !== null && snap.at - asked.at < 5 * 60_000
    const limits = asked !== null && (isFresh || snap.limits.length === 0) ? asked.limits : snap.limits
    // A session that was in the background has an old snapshot: count the resets from the newer moment.
    const shownAt = Math.max(snap.at, asked?.at ?? 0)

    const { Box, Button, Svg, Text } = $.ui.resolve(e)

    const meter = (name: string, percent: number | null, detail: string, barPx: number) => (
      <Box flexDirection="row" alignItems="center">
        <Box width={LABEL_CELLS} flexShrink={0}>
          <Text>{name}</Text>
        </Box>
        {percent === null ? (
          <Text dimColor>{'ожидание первого ответа'}</Text>
        ) : (
          <Box flexDirection="row" alignItems="center" flexShrink={0}>
            <Svg source={bar(percent, barPx)} alt={`${name}: использовано ${percent}%`} width={barPx} height={8} />
            <Box width={PERCENT_CELLS} justifyContent="flex-end">
              <Text color={tone(percent)}>{`${percent}%`}</Text>
            </Box>
          </Box>
        )}
        <Box marginLeft={DETAIL_GAP} flexShrink={0}>
          <Text dimColor>{detail}</Text>
        </Box>
      </Box>
    )

    // Fit the limit meters on one row with the short form "↻ 2h 8m", and stack them
    // (the one case of 5 lines) only when that leaves a bar under MIN_BAR_PX.
    const availPx = e.props.bodyColumns * COL_PX * SPARE
    const fixedPx = (LABEL_CELLS + PERCENT_CELLS + DETAIL_GAP) * CELL_PX
    const offsetMin = (await read($, zone))?.minutes ?? -new Date(snap.at).getTimezoneOffset()
    const n = Math.max(1, limits.length)
    const fit = () => {
      const details = limits.map(l =>
        l.resetsAt
          ? `↻ ${until(l.resetsAt, shownAt)}` +
            (FIVE_HOUR.includes(l.kind) ? ` (${clockTime(l.resetsAt, offsetMin)})` : '')
          : '',
      )
      const textPx = details.reduce((sum, d) => sum + d.length * CHAR_PX, 0)
      const barPx = Math.floor((availPx - n * fixedPx - (n - 1) * METER_GAP * CELL_PX - textPx) / n)
      return { details, barPx: Math.min(MAX_BAR_PX, barPx) }
    }
    const { details, barPx: sharedBar } = fit()
    const isStacked = sharedBar < MIN_BAR_PX
    const longestPx = Math.max(0, ...details.map(d => d.length * CHAR_PX))
    const limitBar = isStacked
      ? Math.max(40, Math.min(MAX_BAR_PX, Math.floor(availPx - fixedPx - longestPx)))
      : sharedBar
    const used = snap.contextTokens === null ? '' : `${tokens(snap.contextTokens)} / ${tokens(snap.contextWindow)}`

    // The top row (folder, branch, changes, session age, prompts, cost) is switched off.
    // const where =
    //   `📁 ${snap.dir}` +
    //   (snap.branch === null ? '' : `   🌿 ${snap.branch}${snap.isWorktree ? ' 🌳' : ''}`) +
    //   `${snap.ahead ? ` ↑${snap.ahead}` : ''}${snap.behind ? ` ↓${snap.behind}` : ''}` +
    //   `${snap.changed ? `   ● изменено: ${snap.changed}` : ''}`
    // const session =
    //   `сессия ${ago(snap.at - snap.startedAt)} · запросов: ${snap.prompts}` +
    //   (snap.costUsd === null ? '' : ` · $${snap.costUsd.toFixed(2)}`)

    // The parts after the context meter: compactions, then the cache. Dim unless they need attention.
    const activity: { text: string; emphasis?: 'warning' | 'live' }[] = []
    const c = await read($, compactions)
    if (c !== null && c.since === snap.startedAt) {
      const sizes = c.before === null || c.after === null ? '' : ` (${tokens(c.before)} → ${tokens(c.after)})`
      activity.push({ text: `сжатий: ${c.count}${sizes}` })
    }
    const turn = await read($, lastTurn)
    if (turn !== null && turn.at >= snap.startedAt) {
      const idleMs = Math.max(0, snap.at - turn.at)
      const isCold = idleMs >= cacheTtlMs
      // activity.push({ text: `Последний ход ${elapsed(turn.durationMs)}${turn.model ? ` на ${turn.model}` : ''}` })
      // "кеш 100% (ещё 50м) · ⏳ 9м": the last turn's cache hit, the countdown to the prompt-cache
      // TTL (to the minute: the snapshot is taken once a minute), then the idle time.
      const leftMs = cacheTtlMs - idleMs
      const hit = turn.cacheHit === null ? '' : ` ${turn.cacheHit}%`
      const left = e.props.isWorking ? '' : isCold ? ' (ушёл)' : ` (ещё ${ago(leftMs)})`
      if (hit || left) {
        const isWarning =
          (turn.cacheHit !== null && turn.cacheHit < 50) || (!e.props.isWorking && (isCold || leftMs <= 5 * 60_000))
        activity.push({ text: `кеш${hit}${left}`, emphasis: isWarning ? 'warning' : undefined })
      }
      if (!e.props.isWorking) activity.push({ text: `⏳ ${ago(idleMs)}` })
    }
    // The context bar takes the room its row leaves, shorter when the parts after it need it.
    // In a narrow window the parts that do not fit beside the shortest bar go to rows of their own.
    const partPx = (a: { text: string }) => (a.text.length + 3) * CHAR_PX
    const beside: typeof activity = []
    const below: (typeof activity)[] = []
    let besidePx = availPx - fixedPx - used.length * CHAR_PX - 40 - COMPACT_PX
    let belowPx = 0
    for (const a of activity) {
      if (below.length === 0 && partPx(a) <= besidePx) {
        beside.push(a)
        besidePx -= partPx(a)
      } else if (below.length > 0 && belowPx + partPx(a) <= availPx) {
        below[below.length - 1]!.push(a)
        belowPx += partPx(a)
      } else {
        below.push([a])
        belowPx = partPx(a)
      }
    }
    const activityPx = beside.reduce((sum, a) => sum + partPx(a), 0)
    const contextRoomPx = Math.floor(availPx - fixedPx - used.length * CHAR_PX - activityPx - COMPACT_PX)
    // Sized by its own row alone, not by the limit bars: as long as that row leaves room for, up
    // to MAX_BAR_PX. The limit bars below keep their own width, the same for both.
    const contextBar = Math.max(40, Math.min(MAX_BAR_PX, contextRoomPx))
    // Running agents get rows of their own (description truncated, type kept), so a
    // long description never runs off the "Last turn" line.
    const agentRows = snap.agents.slice(0, AGENT_ROWS)
    const moreAgents = snap.agents.length - agentRows.length

    return (
      <Box flexDirection="column">
        {/* The top row is switched off.
        <Box flexDirection="row" justifyContent="space-between" width="100%">
          <Text wrap="truncate-end">{where}</Text>
          <Box marginLeft={2} flexShrink={0}>
            <Text dimColor>{session}</Text>
          </Box>
        </Box>
        */}
        <Box flexDirection="row" alignItems="center" justifyContent="space-between" width="100%">
          <Box flexDirection="row" alignItems="center">
          {meter('Контекст', snap.contextPercent, used, contextBar)}
          {beside.map(a => (
            <Box flexDirection="row">
              <Text dimColor>{' · '}</Text>
              <Text
                wrap="truncate-end"
                color={a.emphasis === 'warning' ? 'warning' : undefined}
                dimColor={a.emphasis === undefined}
              >
                {a.text}
              </Text>
            </Box>
          ))}
          </Box>
          {/* Runs /compact as if typed; queued until the running turn ends. */}
          <Box marginLeft={2} flexShrink={0}>
            {/* A pill: a plain Button (one text line high) in a round-bordered Box. The desktop draws
                a Button's label alone, without its children's colours, so from COMPACT_AT the
                signal is the border in the bar's colour. overflow="hidden" clips the button's hover
                background to the rounded border, which it otherwise pokes past at the corners. */}
            {(() => {
              const isDue = (snap.contextPercent ?? 0) >= COMPACT_AT
              return (
                <Box
                  borderStyle="round"
                  borderColor={isDue ? barColor(snap.contextPercent ?? 0) : COMPACT_IDLE_BORDER}
                  overflow="hidden"
                  paddingX={0}
                  paddingY={0}
                >
                  <Button
                    key="compact"
                    label="/compact"
                    plain
                    dimColor={!isDue}
                    onPress={() => void $.command.run({ command: 'compact' })}
                  />
                </Box>
              )
            })()}
          </Box>
        </Box>
        {below.map(row => (
          <Box flexDirection="row" alignItems="center">
            {row.map((a, i) => (
              <Box flexDirection="row">
                {i > 0 && <Text dimColor>{' · '}</Text>}
                <Text
                  wrap="truncate-end"
                  color={a.emphasis === 'warning' ? 'warning' : undefined}
                  dimColor={a.emphasis === undefined}
                >
                  {a.text}
                </Text>
              </Box>
            ))}
          </Box>
        ))}
        {limits.length > 0 && (
          <Box flexDirection={isStacked ? 'column' : 'row'} columnGap={METER_GAP}>
            {limits.map((l, i) => meter(label(l.kind), l.percent, details[i] ?? '', limitBar))}
          </Box>
        )}
        {agentRows.map(a => (
          <Box flexDirection="row" justifyContent="space-between" width="100%">
            <Text wrap="truncate-end">{`⏳ ${a.description || a.type}`}</Text>
            <Box marginLeft={2} flexShrink={0}>
              <Text dimColor>{a.type.split(':').pop()}</Text>
            </Box>
          </Box>
        ))}
        {moreAgents > 0 && <Text dimColor>{`   ещё агентов в работе: ${moreAgents}`}</Text>}
      </Box>
    )
  })
}
