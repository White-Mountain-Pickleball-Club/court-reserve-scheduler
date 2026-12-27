/**
 * Which empty sessions may give a court to a protected one (daemon D-0416 rules 6 to 8).
 *
 * Pure: it plans, it cancels nothing. A court is freed only when EVERYTHING holding it can give
 * way, and only what is proved to be the robot's own can. Anything unproved keeps its court.
 */
import { existsSync, readFileSync } from 'node:fs'
import { isCancelled, isContractTime, occupiedSlots, describeConflict, parseCourtNums, readMemberCount } from './availability'
import type { ScheduleItem } from './cr/types'
import { bookingLogCandidates } from './bookingLog'
import { matchesPattern } from './jobs/patternGaps'
import { NaiveDateTime, overlaps, to24h } from './datetime'
import { COURTS, LEVEL_TO_EVENT_ID } from './recommender'
import { courtsKey, type CourtsWritten } from './personWins'
import { isOnWeek, type FixedEvent } from './policy'
import type { PriorityLevels } from './priority'
import type { LedgerRow } from './standingLedger'

/** What the robot itself last left on an occurrence. */
export interface RobotBooking {
  start: string // "HH:MM"
  end?: string
  courts: string // courtsKey
  /** Weekly slot or the robot's own pick, as the daily log says. Absent in a log from before it said. */
  standing?: boolean
}

/** The robot's own bookings for one date, by occurrence id. An unreadable log proves nothing. */
export function readRobotBookings(logsDir: string, date: string, written: CourtsWritten): Map<number, RobotBooking> {
  const out = new Map<number, RobotBooking>()
  for (const path of bookingLogCandidates(logsDir, date)) {
    if (!existsSync(path)) continue
    try {
      const data = JSON.parse(readFileSync(path, 'utf8')) as { results?: Array<Record<string, unknown>> }
      for (const r of data.results ?? []) {
        const id = Number(r.occurrence_id)
        if (r.success !== true || !(id > 0)) continue
        out.set(id, {
          start: to24h(String(r.start_time)),
          end: to24h(String(r.end_time)),
          standing: typeof r.standing === 'boolean' ? r.standing : undefined,
          courts: courtsKey([Number(r.court_num), ...((r.extra_court_nums as number[]) ?? []).map(Number)]),
        })
      }
    } catch {
      // Not proof of anything: every session on this date keeps its court.
    }
  }
  // The sweep's later write to a session's courts supersedes what the booking log says.
  const ymd = NaiveDateTime.parseDate(date).formatYmd()
  for (const [key, w] of Object.entries(written)) {
    if (w.date !== ymd) continue
    const id = Number(/^pattern-gaps\|(\d+)$/.exec(key)?.[1])
    if (!(id > 0)) continue
    const logged = out.get(id)
    out.set(id, { ...logged, start: logged?.start ?? '', courts: w.courts })
  }
  return out
}

export interface Holder {
  occurrence_id: number
  event_id: number
  /** The event it is really on, when `event_id` is its family's: a cancel needs this one. */
  raw_event_id?: number
  name: string
  start: NaiveDateTime
  end: NaiveDateTime
  courts: number[]
  /** The standing slot this occurrence is, when it is one. */
  slot?: FixedEvent
  /** Set when it may give way; otherwise `stays` says why not. */
  gives?: 'filler' | 'standard'
  stays?: string
}

export interface TakeBackContext {
  /** Event ids already folded onto their family. */
  patterns: readonly FixedEvent[]
  levels: PriorityLevels
  robot: ReadonlyMap<number, RobotBooking>
  /** The standing-bookings ledger by occurrence. Unreadable is null, and then nothing gives way. */
  ledger: ReadonlyMap<number, LedgerRow> | null
  /** Occurrences a cancel was refused on this run. */
  refused?: ReadonlySet<number>
}

/** Everything on court in `[start, end)`, each with whether it can give way. */
export function holdersOf(
  items: readonly ScheduleItem[],
  start: NaiveDateTime,
  end: NaiveDateTime,
  ctx: TakeBackContext,
): Holder[] {
  const out: Holder[] = []
  for (const item of items) {
    if (!item.StartDateTime || !item.EndDateTime || isCancelled(item)) continue
    const s = NaiveDateTime.fromISO(item.StartDateTime)
    const e = NaiveDateTime.fromISO(item.EndDateTime)
    if (!overlaps(start, end, s, e)) continue
    const courts = parseCourtNums(item.Courts ?? '').filter((c) => c in COURTS)
    if (!courts.length) continue
    const h: Holder = {
      occurrence_id: Number(item.Id ?? 0),
      event_id: Number(item.EventId ?? 0),
      raw_event_id: Number(item.RawEventId ?? item.EventId ?? 0),
      name: (item.EventName ?? '').trim() || 'a court booking',
      start: s,
      end: e,
      courts,
    }
    const day = NaiveDateTime.parseDate(s.formatDate())
    // Loosest match wins: a false match keeps a court, a false miss cancels a weekly session. A row
    // with no event of its own is booked on its level's general event, so its hour alone matches.
    const atHour = ctx.patterns.filter((p) => p.kind !== 'clinic_slot' && p.start_time === s.formatHm() && isOnWeek(p, day))
    h.slot =
      atHour.find((p) => Number(p.event_id) === h.event_id) ??
      atHour.find((p) => matchesPattern(item.EventName, p.name) || (p.event_id == null && isFillerEvent(h.event_id)))
    const why = whyItStays(h, item, day, ctx)
    if (why) h.stays = why
    else h.gives = h.slot ? 'standard' : 'filler'
    out.push(h)
  }
  return out
}

/** The only events the robot ever picks for itself. */
const isFillerEvent = (id: number): boolean => Object.values(LEVEL_TO_EVENT_ID).includes(id)

function whyItStays(h: Holder, item: ScheduleItem, day: NaiveDateTime, ctx: TakeBackContext): string | null {
  if (!(h.event_id > 0)) return 'a court booking'
  const level = h.slot ? ctx.levels.levelOf(h.slot, day) : ctx.levels.eventLevel(h.event_id)
  if (level && level !== 'standard') return level
  if (isContractTime(h.name)) return 'committed'
  if (!(h.occurrence_id > 0)) return 'just booked'
  const members = readMemberCount(item)
  if (members === null) return 'sign-ups could not be read'
  if (members > 0) return `${members} signed up`
  if (ctx.refused?.has(h.occurrence_id)) return 'Court Reserve would not release it'
  const robot = ctx.robot.get(h.occurrence_id)
  if (!robot) return 'not placed by the robot'
  if (robot.courts !== courtsKey(h.courts)) return 'its courts were changed by hand'
  if ((robot.start && robot.start !== h.start.formatHm()) || (robot.end && robot.end !== h.end.formatHm())) {
    return 'its time was changed by hand'
  }
  if (!ctx.ledger) return 'the booking record could not be read'
  const row = ctx.ledger.get(h.occurrence_id)
  if (h.slot) {
    if (!row || row.ymd !== day.formatYmd() || row.start !== h.start.formatHm()) return 'not placed by the robot'
    return h.slot.end_time === h.end.formatHm() ? null : 'its time was changed by hand'
  }
  // Booked as a weekly session, though no slot matches it now: the slot has moved or changed event.
  if (row || robot.standing) return 'a weekly session whose slot has changed'
  // A log from before it said: a committed or protected row with no event is booked on a general event
  // and is in no ledger, so nothing on that event can be told from it.
  if (robot.standing === undefined) {
    const unsure = ctx.patterns.some(
      (p) => p.event_id == null && p.kind !== 'clinic_slot' && ctx.levels.levelOf(p, day) !== 'standard' &&
        (!p.level || LEVEL_TO_EVENT_ID[p.level] === undefined || LEVEL_TO_EVENT_ID[p.level] === h.event_id),
    )
    if (unsure) return 'may be a weekly session'
  }
  // Filler is proved by the daily log; a bare courts-written entry has no start to check.
  return robot.start && isFillerEvent(h.event_id) ? null : 'not placed by the robot'
}

export interface TakeBackPlan {
  /** Occurrences to cancel, all of them, to free `courts`. */
  cancel: Holder[]
  courts: number[]
}

/**
 * The cheapest set of sessions whose courts cover the shortfall: most courts gained first (never
 * more than `needed`), then fewest weekly sessions, then fewest sessions, then least court time.
 * `null` when nothing would be gained.
 */
export function planTakeBack(
  holders: readonly Holder[],
  needed: number,
  /** Courts the slot may use, in the order it wants them. */
  courtOrder: readonly number[],
  /** Fewer courts than this would leave the slot no better off, so nothing is taken. */
  atLeast = 1,
): TakeBackPlan | null {
  const givers = holders.filter((h) => h.gives)
  let best: { plan: TakeBackPlan; cost: number[] } | null = null
  for (let mask = 1; mask < 1 << givers.length; mask++) {
    const cancel = givers.filter((_, i) => mask & (1 << i))
    const kept = holders.filter((h) => !cancel.includes(h))
    const freed = courtOrder.filter(
      (c) => cancel.some((h) => h.courts.includes(c)) && !kept.some((h) => h.courts.includes(c)),
    )
    const courts = freed.slice(0, needed)
    if (courts.length < atLeast) continue
    const cost = [
      -courts.length,
      cancel.filter((h) => h.gives === 'standard').length,
      cancel.length,
      cancel.reduce((n, h) => n + h.courts.length * h.end.diffHours(h.start), 0),
    ]
    const i = best ? cost.findIndex((v, k) => v !== best!.cost[k]) : 0
    if (!best || (i >= 0 && cost[i] < best.cost[i])) best = { plan: { cancel, courts }, cost }
  }
  return best?.plan ?? null
}

/** "Court #1 10:30 AM – 11:30 AM Group Drill Session (committed)", one line per court held. */
export function describeHolders(items: ScheduleItem[], holders: readonly Holder[], ymd: string, courts: readonly number[]): string[] {
  const wanted = new Set(courts)
  return [
    ...new Set(
      occupiedSlots(items, ymd, wanted).flatMap((o) => {
        const h = holders.find((x) => x.start.ms === o.start.ms && x.end.ms === o.end.ms && x.courts.includes(o.court_num))
        return h ? [`${describeConflict(o)}${h.stays ? ` (${h.stays})` : ''}`] : []
      }),
    ),
  ]
}
