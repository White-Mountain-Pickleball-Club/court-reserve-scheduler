/**
 * Discord embeds + reply parsers — TypeScript port of `discord_notify.py`.
 *
 * Pure builders/parsers are exported for tests; the `send*` helpers wrap a
 * `DiscordRest` for I/O. Sending is via webhook; the message id comes back when
 * a bot token is configured (needed for reply/reaction tracking).
 */
import os from 'node:os'
import { NaiveDateTime } from '../datetime'
import type { Stats, Recommendation, RecommendationDict } from '../recommender'
import type { PolicyProvenance } from '../policyProvenance'
import { shortSha } from '../policyProvenance'
import type { DiscordRest } from './rest'

const HOSTNAME = os.hostname().split('.')[0]

export const LEVEL_EMOJI: Record<string, string> = {
  Beginner: '🟢',
  'Advanced Beginner': '🔵',
  Intermediate: '🟡',
  'Advanced Intermediate': '🟠',
  Advanced: '🔴',
}

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
]

/** "%A, %B %-d %Y" from an M/D/YYYY (or already-friendly) string. */
export function dayLabel(targetDate: string): string {
  if (!targetDate.includes('/')) return targetDate
  const d = NaiveDateTime.parseDate(targetDate)
  return `${d.weekdayName()}, ${MONTHS[monthIndex(d)]} ${dayOfMonth(d)} ${year(d)}`
}

// NaiveDateTime exposes hour/minute but not date parts publicly; derive from its ms.
function monthIndex(d: NaiveDateTime): number {
  return new Date(d.ms).getUTCMonth()
}
function dayOfMonth(d: NaiveDateTime): number {
  return new Date(d.ms).getUTCDate()
}
function year(d: NaiveDateTime): number {
  return new Date(d.ms).getUTCFullYear()
}

function isMultiCourt(r: Recommendation): boolean {
  return (r.extra_court_ids?.length ?? 0) > 0
}

// ── Policy provenance ────────────────────────────────────────────────────────────

/** Appended to an embed's footer so every post states which policy revision ran. */
function policyFooterSuffix(p?: PolicyProvenance | null): string {
  const sha = shortSha(p?.policy_sha)
  return sha ? ` • policy @ ${sha}` : ''
}

/** A visible warning when the checkout that ran is behind origin/main — the
 *  #51/#52 incident (a merged policy change silently not reaching production). */
function stalePolicyWarning(p?: PolicyProvenance | null): string | null {
  const n = p?.behind_origin_main
  if (n == null || n <= 0) return null
  return (
    `⚠️ **STALE POLICY** — this checkout is **${n}** commit${n === 1 ? '' : 's'} behind ` +
    `origin/main; the schedule below may not reflect merged rules.`
  )
}

// ── Progress bar ───────────────────────────────────────────────────────────────

export function progressBar(pct: number, target: number, width = 20): string {
  const filled = Math.round((pct / 100) * width)
  const bar = ('█'.repeat(filled) + '░'.repeat(Math.max(0, width - filled))).split('')
  const marker = Math.round((target / 100) * width)
  if (marker >= 0 && marker < width) bar[marker] = '│'
  return `\`[${bar.join('')}]\` ${pct}%  (target: ${target}%)`
}

// ── Recommendations embed ──────────────────────────────────────────────────────

export interface EmbedField {
  name: string
  value: string
  inline: boolean
}

export function buildRecommendationsEmbed(
  targetDate: string,
  recs: Recommendation[],
  stats: Stats,
  previewOnly = false,
  provenance?: PolicyProvenance | null,
): unknown {
  const label = dayLabel(targetDate)
  const fields: EmbedField[] = []

  const recLines = recs.map((r, i) => {
    const emoji = LEVEL_EMOJI[r.level] ?? '⚪'
    const allCourts = [r.court_num, ...(r.extra_court_nums ?? [])].sort((a, b) => a - b)
    const courtStr =
      allCourts.length > 1 ? 'Courts #' + allCourts.join(' & #') : `Court #${r.court_num}`
    const suffix = isMultiCourt(r) ? '  *(max 8)*' : ''
    return (
      `\`${i + 1}.\` ${emoji} **${r.start.formatTime()} – ${r.end.formatTime()}** ` +
      `${courtStr} — ${r.event_name}${suffix}`
    )
  })
  fields.push({
    name: '📋 Recommendations',
    value: recLines.length ? recLines.join('\n') : '_None_',
    inline: false,
  })

  const bar = progressBar(stats.achieved_pct, stats.target_pct)
  fields.push({
    name: '📊 Utilization',
    value:
      `${bar}\n` +
      `Existing: **${stats.existing_court_hours}** hrs  ` +
      `+ Recommended: **${stats.recommended_court_hours}** hrs  ` +
      `= **${stats.achieved_court_hours}** / ${stats.target_court_hours} target ` +
      `(**${stats.achieved_pct}%** vs ${stats.target_pct}% goal)`,
    inline: false,
  })

  const covered = stats.levels_covered.map((l) => `${LEVEL_EMOJI[l] ?? '⚪'} ${l}`)
  const missing = (stats.levels_missing ?? []).map((l) => `❌ ${l}`)
  const levelLines = [...covered, ...missing]
  fields.push({
    name: '🎯 Skill Level Coverage',
    value: levelLines.length ? levelLines.join('  ') : '_None_',
    inline: false,
  })

  if (previewOnly) {
    fields.push({
      name: '👀 Preview — not booking',
      value: '_This is a dry run. Run with `--book` to book these recommendations._',
      inline: false,
    })
  } else {
    fields.push({
      name: '✅ How to approve',
      value:
        'Reply in this channel with:\n' +
        '`all` — book all recommendations\n' +
        '`1,3,5` — book specific numbers\n' +
        '`none` — skip all\n\n' +
        '_This message will be monitored until you reply._',
      inline: false,
    })
  }

  const color = (stats.levels_missing?.length ?? 0) === 0 ? 0x2ecc71 : 0xf39c12
  const staleWarning = stalePolicyWarning(provenance)
  return {
    embeds: [
      {
        title: `🏓 Schedule Recommendations — ${label}`,
        color,
        ...(staleWarning ? { description: staleWarning } : {}),
        fields,
        footer: {
          text: `White Mountain Pickleball • Court Reserve Scheduler • ${HOSTNAME}${policyFooterSuffix(provenance)}`,
        },
        timestamp: new Date().toISOString(),
      },
    ],
  }
}

// ── Booking results embed ──────────────────────────────────────────────────────

/** Pack lines into embed fields, each value <= limit chars (Discord's 1024 cap). */
export function packLinesIntoFields(name: string, lines: string[], limit = 1024): EmbedField[] {
  const chunks: string[] = []
  let chunk: string[] = []
  let length = 0
  for (const line of lines) {
    const add = line.length + (chunk.length ? 1 : 0)
    if (chunk.length && length + add > limit) {
      chunks.push(chunk.join('\n'))
      chunk = [line]
      length = line.length
    } else {
      chunk.push(line)
      length += add
    }
  }
  if (chunk.length) chunks.push(chunk.join('\n'))
  return chunks.map((val, i) => ({
    name: i === 0 ? name : `${name} (cont.)`,
    value: val.slice(0, limit),
    inline: false,
  }))
}

export interface BookingResult {
  recommendation: RecommendationDict
  result: { success?: boolean; occurrence_id?: number; error?: string }
}

export function buildBookingResultsEmbed(
  results: BookingResult[],
  targetDate: string,
  attempt = 1,
  maxAttempts = 3,
): unknown {
  const label = dayLabel(targetDate)
  const lines: string[] = []
  let nOk = 0
  let nFail = 0
  for (const r of results) {
    const rec = r.recommendation
    const res = r.result
    const emoji = LEVEL_EMOJI[rec.level ?? ''] ?? '⚪'
    const timeS = `${rec.start_time} – ${rec.end_time}`
    const court = `Court #${rec.court_num}`
    if (res.success) {
      lines.push(`✅ ${emoji} **${timeS}** ${court} — ${rec.event_name}`)
      nOk++
    } else {
      let err = (res.error ?? 'unknown error').replace(/\n/g, ' ').trim()
      if (err.length > 220) err = err.slice(0, 217) + '…'
      lines.push(`❌ ${emoji} **${timeS}** ${court} — ${rec.event_name}\n  ↳ _${err}_`)
      nFail++
    }
  }

  const color = nFail === 0 ? 0x2ecc71 : nOk === 0 ? 0xe74c3c : 0xf39c12
  let footerText = `White Mountain Pickleball • Court Reserve Scheduler • ${HOSTNAME}`

  const fields = packLinesIntoFields(
    `Results — ${nOk} booked, ${nFail} failed`,
    lines.length ? lines : ['_No events processed._'],
  )

  if (nFail > 0 && attempt < maxAttempts) {
    const failedNums = results
      .map((r, i) => (!r.result.success ? String(i + 1) : null))
      .filter((x): x is string => x !== null)
    fields.push({
      name: `🔄 Retry? (attempt ${attempt}/${maxAttempts})`,
      value:
        `Failed events: **${failedNums.join(', ')}**\n\n` +
        'Reply with:\n' +
        '`retry` — retry all failed\n' +
        `\`retry ${failedNums.join(',')}\` — retry specific ones\n` +
        '`skip` — finish without retrying\n\n' +
        '_Monitoring for 3 minutes._',
      inline: false,
    })
    footerText += ' • Retry window closes in 3 min'
  }

  return {
    embeds: [
      {
        title: `📋 Booking Results — ${label}`,
        color,
        fields,
        footer: { text: footerText },
        timestamp: new Date().toISOString(),
      },
    ],
  }
}

// ── Reply parsers ──────────────────────────────────────────────────────────────

/**
 * Parse a webhook-mode booking reply. Returns 'all', 'none', a list of 0-based
 * indices, or null if unrecognised. Anything starting with 'skip' means none.
 */
export function parseBookingReply(content: string): 'all' | 'none' | number[] | null {
  let text = content.trim().toLowerCase()
  if (text.startsWith('skip')) return 'none'
  if (text.startsWith('book')) text = text.slice(4).trim()
  if (text === 'all' || text === '') return 'all'
  if (text === 'none' || text === 'no') return 'none'
  const parts = text.split(',').map((x) => x.trim()).filter(Boolean)
  const nums = parts.map((x) => Number(x))
  if (nums.some((n) => !Number.isInteger(n))) return null
  return nums.map((n) => n - 1)
}

/**
 * Parse a retry reply relative to the failed list. Returns 0-based positions in
 * the failed list, 'skip', or null if unrecognised.
 */
export function parseRetryReply(content: string, nFailed: number): number[] | 'skip' | null {
  const text = content.trim().toLowerCase()
  if (['skip', 'done', 'no', 'none'].includes(text)) return 'skip'
  if (text.startsWith('retry')) {
    const rest = text.slice(5).trim()
    if (!rest || rest === 'all') return Array.from({ length: nFailed }, (_, i) => i)
    const parts = rest.split(',').map((x) => x.trim()).filter(Boolean)
    const nums = parts.map((x) => Number(x))
    if (nums.some((n) => !Number.isInteger(n))) return null
    return nums.map((n) => n - 1).filter((i) => i >= 0 && i < nFailed)
  }
  return null
}

// ── Fixed-events reminder ──────────────────────────────────────────────────────

interface FixedEventsPolicy {
  fixed_events?: { status?: string; events?: unknown[]; pending_since?: string }
}

function fixedEventsPending(policy: FixedEventsPolicy): boolean {
  const fe = policy.fixed_events ?? {}
  return (fe.status ?? '').startsWith('PENDING') || !(fe.events && fe.events.length)
}

export function buildFixedEventsReminderEmbed(pendingSince: string, daysPending: number): unknown {
  const plural = daysPending !== 1 ? 's' : ''
  return {
    embeds: [
      {
        title: '📌 Action Required — Fixed Events List',
        color: 0xe74c3c,
        description:
          'The **fixed events list** has not been defined yet.\n\n' +
          'Fixed events are sessions that should **always** appear on the schedule ' +
          "regardless of utilization (e.g. *'Saturday morning Beginner Open Play'*).\n\n" +
          `Pending for **${daysPending} day${plural}** (since ${pendingSince}).`,
        fields: [
          {
            name: 'What to provide for each fixed event',
            value:
              '• Which event (from the approved list)\n' +
              '• Day(s) of week\n• Start & end time\n• Preferred court #',
            inline: false,
          },
          {
            name: 'How to add them',
            value:
              'Tell Claude Code: *"Add fixed event: Beginner Open Play, ' +
              'Saturdays 9–11 AM, Court #4"* and it will update `policy.json`.',
            inline: false,
          },
        ],
        footer: {
          text: `White Mountain Pickleball • This reminder posts daily until the list is complete • ${HOSTNAME}`,
        },
        timestamp: new Date().toISOString(),
      },
    ],
  }
}

// ── Failure alert (schedule fetch, zero recommendations) ──────────────────────

/** Loud red alert for a run that can't produce or book anything — the #50
 *  incident: a dead `/schedule` fetch died silently with nothing posted. */
export function buildFailureAlertEmbed(targetDate: string, title: string, detail: string): unknown {
  return {
    embeds: [
      {
        title: `🚨 ${title} — ${dayLabel(targetDate)}`,
        color: 0xe74c3c,
        description: detail.slice(0, 3900),
        footer: {
          text: `White Mountain Pickleball • Court Reserve Scheduler • ${HOSTNAME}`,
        },
        timestamp: new Date().toISOString(),
      },
    ],
  }
}

export function sendFailureAlert(
  rest: DiscordRest,
  targetDate: string,
  title: string,
  detail: string,
): Promise<string | null> {
  return rest.postEmbed(buildFailureAlertEmbed(targetDate, title, detail))
}

// ── Catch-up report (#50, scheduled 8:30 AM) ───────────────────────────────────

export interface CatchUpDayLine {
  date: string
  day_of_week: string
  status: 'empty' | 'missed' | 'thin' | 'ok' | 'unknown'
  existing_court_hours: number
  target_court_hours: number
  booking_log: 'ok' | 'none' | 'zero_booked'
  error?: string
}

export interface CatchUpBookedLine {
  date: string
  booked: number
  failed: number
  error?: string
}

const CATCH_UP_WHY: Record<CatchUpDayLine['status'], string> = {
  empty: 'nothing on the calendar',
  missed: 'the 8 AM run never finished for this day',
  thin: 'under half the target (cancelled, or bookings failed)',
  unknown: 'live calendar could not be read',
  ok: '',
}

/** One embed per catch-up run that found anything. Green when every gap was
 *  re-booked, amber when something was only reported, red when a re-book or a
 *  fetch failed. Silent (no post) when the horizon is clean — liveness is the
 *  heartbeat's job, not Discord's. */
export function buildCatchUpEmbed(
  days: CatchUpDayLine[],
  booked: CatchUpBookedLine[],
  opts: { bookMode: boolean },
): unknown {
  const flagged = days.filter((d) => d.status !== 'ok')
  const byDate = new Map(booked.map((b) => [b.date, b]))
  const anyFailed = flagged.some((d) => d.status === 'unknown') || booked.some((b) => b.error || (b.booked === 0 && !b.error))
  const allHandled = flagged.every((d) => {
    const b = byDate.get(d.date)
    return b && !b.error && b.booked > 0
  })
  const color = anyFailed ? 0xe74c3c : allHandled ? 0x2ecc71 : 0xf39c12

  const lines = flagged.map((d) => {
    const b = byDate.get(d.date)
    const hours = `${d.existing_court_hours}h of ${d.target_court_hours}h`
    let action: string
    if (b?.error) action = `→ re-book FAILED: ${b.error.slice(0, 120)}`
    else if (b) action = `→ re-booked ${b.booked}${b.failed ? ` (${b.failed} failed)` : ''}`
    else if (d.status === 'unknown') action = `→ ${d.error?.slice(0, 120) ?? 'fetch failed'}`
    else if (d.status === 'thin') action = opts.bookMode ? '→ reported only (thin days are never auto-filled)' : '→ reported'
    else action = opts.bookMode ? '→ not booked' : '→ run `catch-up --book` to fill'
    return `• **${d.day_of_week.slice(0, 3)} ${d.date}** — ${d.status.toUpperCase()}: ${CATCH_UP_WHY[d.status]} (${hours}) ${action}`
  })

  const nBooked = booked.filter((b) => !b.error && b.booked > 0).length
  const title =
    nBooked > 0
      ? `🩹 Catch-up re-booked ${nBooked} day${nBooked === 1 ? '' : 's'} the 8 AM run missed`
      : `🩹 Catch-up: ${flagged.length} day${flagged.length === 1 ? '' : 's'} need attention`

  return {
    embeds: [
      {
        title,
        color,
        description: lines.join('\n').slice(0, 3900),
        footer: { text: `White Mountain Pickleball • Court Reserve Scheduler • ${HOSTNAME}` },
        timestamp: new Date().toISOString(),
      },
    ],
  }
}

// ── Standing-session gaps (patternGaps job) ────────────────────────────────────
//
// Ron, 2026-10-13, after finding a session missing that every existing check called fine:
// "Make that gap check a scheduled job that alarms." It alarms on what it could NOT fix —
// booking what it can is the job's own work and is reported underneath, not alarmed about.
// Silence is the normal morning: an alert that fires daily is one nobody reads (#399).

export interface PatternGapLine {
  date: string
  day_of_week: string
  start_time: string
  name: string
  wants_courts: number
  has_courts: number
  instances?: number
  status: string
  courts?: number[]
  max_people?: number
  error?: string
  before_ledger?: boolean
  held_by?: string[]
  level?: string
  took_back?: string[]
}

const GAP_WHY: Record<string, string> = {
  no_event: 'no Court Reserve event is attached to this standing slot, so nothing can be booked against it',
  no_court: 'every court is already taken at that hour',
  failed: 'the booking was attempted and did not land',
  duplicate: 'booked TWICE at this hour — one copy needs cancelling, which is a human call',
  ledger_down:
    'the booking record could not be read, so a deleted session cannot be told from a never-booked one — nothing was booked',
}

/** The sweep's closing tally (#118): booked / removed by you / made way / too soon / could not book. */
export function gapCounts(gaps: readonly { status: string }[]): string {
  const n = (...st: string[]): number => gaps.filter((g) => st.includes(g.status)).length
  return (
    `${n('booked', 'widened')} booked · ${n('removed')} removed by you · ${n('made_way')} made way · ` +
    `${n('too_soon')} too soon · ${n('no_event', 'no_court', 'failed', 'ledger_down')} could not book`
  )
}

export function buildPatternGapsEmbed(
  gaps: PatternGapLine[],
  opts: { daysScanned: number; patternsLive: boolean; patternsAlert?: string; levelsAlert?: string },
): unknown {
  const fixed = gaps.filter((g) => g.status === 'booked' || g.status === 'widened')
  const open = gaps.filter(
    (g) => g.status === 'no_event' || g.status === 'no_court' || g.status === 'failed' || g.status === 'ledger_down',
  )
  const removed = gaps.filter((g) => g.status === 'removed')
  const madeWay = gaps.filter((g) => g.status === 'made_way')
  const tooSoon = gaps.filter((g) => g.status === 'too_soon')
  const line = (g: PatternGapLine, tail: string): string =>
    `• **${g.day_of_week.slice(0, 3)} ${g.date} ${g.start_time}** ${g.name} — ${tail}`
  // A duplicate is the opposite of missing, so it gets its own line rather than being
  // counted into "still missing" — a title saying a session is missing when it is in
  // fact there twice sends whoever reads it looking for the wrong thing.
  const dupes = gaps.filter((g) => g.status === 'duplicate')
  // A protected session that is still a court or more short, booked or not (D-0416).
  const short = gaps.filter((g) => g.level === 'protected' && g.held_by?.length)
  const color =
    open.some((g) => g.status === 'failed') || dupes.length || !opts.patternsLive
      ? 0xe74c3c
      : open.length || short.length || opts.levelsAlert
        ? 0xf39c12
        : 0x2ecc71

  const lines: string[] = []
  if (!opts.patternsLive) {
    lines.push(`⚠️ **${opts.patternsAlert ?? 'the standing pattern list was not read live'}** — nothing was booked this run.`)
    lines.push('')
  }
  if (dupes.length) {
    lines.push(`**${dupes.length} standing session${dupes.length === 1 ? '' : 's'} booked more than once at one hour:**`)
    for (const g of dupes.slice(0, 20)) {
      lines.push(
        `• **${g.day_of_week.slice(0, 3)} ${g.date} ${g.start_time}** ${g.name} — ` +
          `${g.instances ?? 2} copies holding ${g.has_courts} court(s). Not touched: ` +
          'removing one is a cancel, and that is yours to approve.',
      )
    }
    if (dupes.length > 20) lines.push(`• …and ${dupes.length - 20} more`)
    lines.push('')
  }
  if (open.length) {
    lines.push(`**${open.length} standing session${open.length === 1 ? '' : 's'} still missing:**`)
    for (const g of open.slice(0, 20)) {
      const base = g.error ? g.error.slice(0, 120) : (GAP_WHY[g.status] ?? g.status)
      const why = g.held_by?.length ? `${base} — its courts are held by ${g.held_by.join('; ')}` : base
      lines.push(`• **${g.day_of_week.slice(0, 3)} ${g.date} ${g.start_time}** ${g.name} — ${why}`)
    }
    if (open.length > 20) lines.push(`• …and ${open.length - 20} more`)
  }
  if (opts.levelsAlert) lines.push(`⚠️ **${opts.levelsAlert}**`)
  if (short.length) {
    if (lines.length) lines.push('')
    lines.push(`**Protected, and still short of courts (${short.length}):**`)
    for (const g of short.slice(0, 15)) {
      const has = g.has_courts + (g.courts?.length ?? 0)
      lines.push(line(g, `has ${has} of ${g.wants_courts} courts. The rest are held by ${g.held_by!.join('; ')}`))
    }
    if (short.length > 15) lines.push(`• …and ${short.length - 15} more`)
  }
  const took = gaps.filter((g) => g.took_back?.length)
  if (took.length) {
    if (lines.length) lines.push('')
    lines.push(`**Empty sessions taken down for a protected one (${took.length}):**`)
    for (const g of took.slice(0, 15)) lines.push(line(g, `took the place of ${g.took_back!.join('; ')}. Nobody had signed up`))
  }
  if (fixed.length) {
    if (lines.length) lines.push('')
    lines.push(`**Booked for you (${fixed.length}):**`)
    for (const g of fixed.slice(0, 15)) {
      const courts = (g.courts ?? []).map((n) => `#${n}`).join(', ')
      const cap = g.max_people ? `, max ${g.max_people}` : ''
      lines.push(`• ${g.day_of_week.slice(0, 3)} ${g.date} ${g.start_time} ${g.name} → ${courts}${cap}`)
    }
    if (fixed.length > 15) lines.push(`• …and ${fixed.length - 15} more`)
  }

  const notes: Array<[PatternGapLine[], string, (g: PatternGapLine) => string]> = [
    [removed, 'You took these off — left alone', (g) => (g.before_ledger ? 'gone, and older than the booking record' : 'you took this off')],
    [madeWay, 'Another event holds every court — left alone', () => 'every court is taken by another event; reported once'],
    [tooSoon, 'Too close to book (today or tomorrow)', () => 'reported, not booked'],
  ]
  for (const [list, head, tail] of notes) {
    if (!list.length) continue
    if (lines.length) lines.push('')
    lines.push(`**${head} (${list.length}):**`)
    for (const g of list.slice(0, 10)) lines.push(line(g, tail(g)))
    if (list.length > 10) lines.push(`• …and ${list.length - 10} more`)
  }
  if (lines.length) lines.push('')
  lines.push(gapCounts(gaps))

  const title = dupes.length
    ? `📅 ${dupes.length} standing session${dupes.length === 1 ? '' : 's'} booked twice at one hour` +
      (open.length ? `, ${open.length} missing` : '')
    : open.length
      ? `📅 ${open.length} standing session${open.length === 1 ? '' : 's'} missing in the next ${opts.daysScanned} days`
      : short.length
        ? `📅 ${short.length} protected session${short.length === 1 ? '' : 's'} still short of courts`
        : `📅 Standing sessions: ${fixed.length} filled, nothing left open`

  return {
    embeds: [
      {
        title,
        color,
        description: lines.join('\n').slice(0, 3900),
        footer: { text: `White Mountain Pickleball • standing-session check • ${HOSTNAME}` },
        timestamp: new Date().toISOString(),
      },
    ],
  }
}

/** Posts only when there is something to say — see the note above. */
export function sendPatternGapReport(
  rest: DiscordRest,
  result: {
    gaps: PatternGapLine[]
    daysScanned: number
    patternsLive: boolean
    patternsAlert?: string
    levelsAlert?: string
  },
): Promise<string | null> {
  const worth = result.gaps.some((g) => g.status !== 'ok') || !result.patternsLive || !!result.levelsAlert
  if (!worth) return Promise.resolve(null)
  return rest.postEmbed(
    buildPatternGapsEmbed(result.gaps, {
      daysScanned: result.daysScanned,
      patternsLive: result.patternsLive,
      patternsAlert: result.patternsAlert,
      levelsAlert: result.levelsAlert,
    }),
  )
}

export function sendCatchUpReport(
  rest: DiscordRest,
  days: CatchUpDayLine[],
  booked: CatchUpBookedLine[],
  opts: { bookMode: boolean },
): Promise<string | null> {
  if (days.every((d) => d.status === 'ok')) return Promise.resolve(null)
  return rest.postEmbed(buildCatchUpEmbed(days, booked, opts))
}

// ── Send helpers ───────────────────────────────────────────────────────────────

export function sendRecommendations(
  rest: DiscordRest,
  targetDate: string,
  recs: Recommendation[],
  stats: Stats,
  previewOnly = false,
  provenance?: PolicyProvenance | null,
): Promise<string | null> {
  return rest.postEmbed(buildRecommendationsEmbed(targetDate, recs, stats, previewOnly, provenance))
}

export function sendBookingResults(
  rest: DiscordRest,
  results: BookingResult[],
  targetDate: string,
  attempt = 1,
  maxAttempts = 3,
): Promise<string | null> {
  return rest.postEmbed(buildBookingResultsEmbed(results, targetDate, attempt, maxAttempts))
}

export interface AutoBookSummaryItem {
  event_name: string
  level: string
  start_time: string
  end_time: string
  court_num: number
  success: boolean
  error?: string
}

export function buildAutoBookSummaryEmbed(
  targetDate: string,
  results: AutoBookSummaryItem[],
  provenance?: PolicyProvenance | null,
): unknown {
  const booked = results.filter((r) => r.success)
  const failed = results.filter((r) => !r.success)
  const total = results.length

  const lines = results.map((r) => {
    const emoji = LEVEL_EMOJI[r.level] ?? '⚪'
    const mark = r.success ? '✅' : '❌'
    const base = `${mark} ${emoji} ${r.start_time} – ${r.end_time}  Court #${r.court_num} — ${r.event_name}`
    return r.success ? base : `${base}\n  ↳ _${(r.error ?? 'unknown error').replace(/\n/g, ' ')}_`
  })

  const color = failed.length === 0 ? 0x2ecc71 : booked.length === 0 ? 0xe74c3c : 0xf39c12
  const icon = failed.length === 0 ? '✅' : '⚠️'
  const title =
    `${icon} Booked ${booked.length}/${total}` +
    (failed.length ? ` — ${failed.length} failed` : '') +
    ` · ${dayLabel(targetDate)}`

  const staleWarning = stalePolicyWarning(provenance)
  const body = lines.join('\n') || '_No events to book._'
  const description = (staleWarning ? `${staleWarning}\n\n${body}` : body).slice(0, 3900)

  return {
    embeds: [
      {
        title,
        color,
        description,
        footer: {
          text: `White Mountain Pickleball • Court Reserve Scheduler • ${HOSTNAME}${policyFooterSuffix(provenance)}`,
        },
        timestamp: new Date().toISOString(),
      },
    ],
  }
}

/** Post a confirmation of an auto-book run: green when all booked, amber if some
 *  failed, red if none. Lists each reservation so you can see it worked. */
export function sendAutoBookSummary(
  rest: DiscordRest,
  targetDate: string,
  results: AutoBookSummaryItem[],
  provenance?: PolicyProvenance | null,
): Promise<string | null> {
  return rest.postEmbed(buildAutoBookSummaryEmbed(targetDate, results, provenance))
}

export async function maybeSendFixedEventsReminder(
  rest: DiscordRest,
  policy: FixedEventsPolicy,
): Promise<boolean> {
  if (!fixedEventsPending(policy)) return false
  const pendingSince = policy.fixed_events?.pending_since ?? 'unknown'
  let daysPending = 0
  if (pendingSince !== 'unknown') {
    const since = NaiveDateTime.parseDate(pendingSince).ms
    daysPending = Math.floor((Date.now() - since) / 86_400_000)
  }
  await rest.postEmbed(buildFixedEventsReminderEmbed(pendingSince, daysPending))
  return true
}
