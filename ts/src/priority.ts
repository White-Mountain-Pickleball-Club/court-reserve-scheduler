/**
 * Priority levels for weekly sessions (daemon D-0416): committed, protected, standard, and the
 * robot's own filler, which is never stored.
 *
 * Everything here is inert until the club database says `enabled`. Off, missing or unreadable
 * means the callers book exactly as they did before this file existed.
 */
import type { CourtReserveClient } from './cr/client'
import type { ScheduleItem } from './cr/types'
import { isCancelled, isContractTime } from './availability'
import { NaiveDateTime } from './datetime'
import { foldName, isSession, ledgerKey, type SeenLedger } from './jobs/patternGaps'
import { isOnWeek, type FixedEvent, type Policy } from './policy'
import { patternKey, wasBooked, type StandingLedgerView } from './standingLedger'
import { parentEventId } from './windowRules'

export type Level = 'committed' | 'protected' | 'standard'
const LEVELS: readonly Level[] = ['committed', 'protected', 'standard']
const isLevel = (v: unknown): v is Level => LEVELS.includes(v as Level)

/** `GET /session-priority`. A slot's own level is on `GET /fixed-events`. */
export interface SessionPriorityPayload {
  enabled: boolean
  lead_days: number
  events: Array<{ event_id: number; priority: string }>
  weeks: Array<{ fixed_event_id: number; week_start: string; priority: string }>
}

export interface PriorityLevels {
  enabled: boolean
  /** How many days ahead a protected slot is booked. */
  leadDays: number
  /** The level of one slot on one date: this week, then the slot, then its event, then the default. */
  levelOf(p: FixedEvent, date: NaiveDateTime): Level
  /** The level set on a whole event, if any. An event with no weekly slot can have one. */
  eventLevel(eventId: number): Level | undefined
}

/** The Monday of a date's week, `YYYY-MM-DD`. */
export function mondayOf(date: NaiveDateTime): string {
  const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']
  return date.addHours(-24 * days.indexOf(date.weekdayName())).formatYmd()
}

export function buildLevels(payload: SessionPriorityPayload, policy: Policy): PriorityLevels {
  const family = (id: number): number => parentEventId(policy, Number(id))
  const events = new Map<number, Level>()
  for (const e of payload.events) if (isLevel(e.priority)) events.set(family(e.event_id), e.priority)
  const weeks = new Map<string, Level>()
  for (const w of payload.weeks) {
    if (isLevel(w.priority)) weeks.set(`${w.fixed_event_id}|${String(w.week_start).slice(0, 10)}`, w.priority)
  }
  const eventLevel = (id: number): Level | undefined => events.get(family(id))
  return {
    enabled: payload.enabled === true,
    leadDays: payload.lead_days,
    eventLevel,
    levelOf(p, date) {
      const week = p.id == null ? undefined : weeks.get(`${p.id}|${mondayOf(date)}`)
      if (week) return week
      if (isLevel(p.priority)) return p.priority
      const event = p.event_id == null ? undefined : eventLevel(p.event_id)
      if (event) return event
      return isContractTime(p.name) || p.kind === 'clinic_slot' ? 'committed' : 'standard'
    },
  }
}

/** Read the levels. `null` means they could not be read, and the caller books the old way. */
export async function loadLevels(
  cr: CourtReserveClient,
  policy: Policy,
  log: (m: string) => void = () => {},
): Promise<PriorityLevels | null> {
  try {
    return buildLevels(await cr.sessionPriority(), policy)
  } catch (e) {
    log(`priority levels unreadable (${e instanceof Error ? e.message : String(e)}) — booking without them`)
    return null
  }
}

const RANK: Record<Level, number> = { committed: 0, protected: 1, standard: 2 }

/** Booking order on one date: level, then the owner's own order, then Contract Time first as before. */
export function compareSlots(levels: PriorityLevels, date: NaiveDateTime): (a: FixedEvent, b: FixedEvent) => number {
  const rank = (p: FixedEvent): number => p.priority_rank ?? Number.MAX_SAFE_INTEGER
  return (a, b) =>
    RANK[levels.levelOf(a, date)] - RANK[levels.levelOf(b, date)] ||
    rank(a) - rank(b) ||
    Number(isContractTime(b.name)) - Number(isContractTime(a.name))
}

/** Sessions this robot took down to make room, so nothing puts them back or blames a person. */
export type YieldedLedger = Record<string, { occurrence_id: number; for: string; end?: string }>
export interface YieldedMemory {
  load(): YieldedLedger | null
  save(l: YieldedLedger): void
}
/** Date first, so an old entry can be dropped by its prefix. */
export const yieldedKey = (ymd: string, start: string, eventId: number | undefined, name: string): string =>
  `${ymd}|${start}|${eventId ?? foldName(name)}`

/** An event the robot's own picks must leave alone in this window. */
export interface Withheld {
  event_id: number
  start: NaiveDateTime
  end: NaiveDateTime
}

/**
 * The daily run and catch-up book from the pattern alone, so without this they would put back a
 * session that was booked early and then removed or moved by a person, or one that gave up its
 * court. Returns the patterns that may still be booked on `date`, and what filler must not replace.
 *
 * Switched off or unreadable, only proof that levels WERE on changes anything: a ledger row booked
 * further ahead than this run ever books, or a session this robot took down.
 */
export function dropSettled(
  patterns: readonly FixedEvent[],
  items: readonly ScheduleItem[],
  date: NaiveDateTime,
  ctx: {
    policy: Policy
    levels: PriorityLevels | null
    ledger: StandingLedgerView | null
    seen: SeenLedger
    yielded: YieldedLedger
  },
  log: (m: string) => void = () => {},
): { patterns: FixedEvent[]; withheld: Withheld[] } {
  const ymd = date.formatYmd()
  const at = (hm: string): NaiveDateTime => NaiveDateTime.fromYMDHM(ymd, hm)
  const family = (id: number): number => parentEventId(ctx.policy, id)
  const on = ctx.levels?.enabled ? ctx.levels : null
  const startOf = (i: ScheduleItem): string => NaiveDateTime.fromISO(i.StartDateTime as string).formatHm()
  const today = items.filter(
    (i) => i.StartDateTime && !isCancelled(i) && NaiveDateTime.fromISO(i.StartDateTime).formatYmd() === ymd,
  )
  const rows = [...(ctx.ledger?.byOccurrence ?? new Map()).entries()].filter(([, r]) => r.ymd === ymd)
  const bookedEarly = (i: ScheduleItem): boolean => rows.some(([id, r]) => r.early && id === Number(i.Id))
  const withheld: Withheld[] = []
  for (const [key, y] of Object.entries(ctx.yielded)) {
    const [day, start, event] = key.split('|')
    if (day !== ymd || !(Number(event) > 0)) continue
    withheld.push({ event_id: Number(event), start: at(start), end: y.end ? at(y.end) : at(start).addHours(2) })
  }

  const settled = (raw: FixedEvent): string | null => {
    const p = raw.event_id == null ? raw : { ...raw, event_id: family(raw.event_id) }
    const level = on ? on.levelOf(p, date) : 'standard'
    if (level === 'standard' && ctx.yielded[yieldedKey(ymd, p.start_time, p.event_id, p.name)]) {
      return 'gave its court to a protected session'
    }
    const strict = level === 'protected'
    const claimed = new Set(
      patterns.filter((q) => isOnWeek(q, date) && (q.name === p.name || (q.event_id != null && family(q.event_id) === p.event_id))).map((q) => q.start_time),
    )
    const mine = today.filter((i) => isSession(i, p, family) && (strict || bookedEarly(i)))
    const here = mine.filter((i) => startOf(i) === p.start_time)
    if (here.length) {
      // The recommender blocks a repeat by event, so one booked under the slot's old event is ours to block.
      return here.some((i) => family(Number(i.EventId)) === p.event_id) ? null : 'is already on the calendar under another event'
    }
    if (mine.some((i) => !claimed.has(startOf(i)))) return 'is already on the calendar at another time'
    if (today.some((i) => startOf(i) === p.start_time && isSession(i, p, family))) return null
    const keys = [patternKey(p), patternKey(raw)]
    if (rows.some(([, r]) => r.early && keys.includes(r.key) && r.start === p.start_time)) return 'was booked early and a person took it off'
    if (!ctx.ledger) {
      if (strict) return 'cannot be checked: the booking record could not be read'
      // Neither the levels nor the record can be read: only a session already seen there is left alone.
      return !ctx.levels && p.priority === 'protected' && ctx.seen[ledgerKey(p, date)]?.seen ? 'was seen earlier and is gone' : null
    }
    if (strict && (wasBooked(ctx.ledger, p, ymd) || wasBooked(ctx.ledger, raw, ymd) || ctx.seen[ledgerKey(p, date)]?.seen)) {
      return 'was booked earlier and a person took it off'
    }
    return null
  }
  const kept = patterns.filter((raw) => {
    if (raw.day_of_week !== date.weekdayName() || !isOnWeek(raw, date)) return true
    const why = settled(raw)
    if (!why) return true
    log(`${raw.name} ${ymd} ${raw.start_time} not booked: ${why}`)
    if (raw.event_id != null) withheld.push({ event_id: raw.event_id, start: at(raw.start_time), end: at(raw.end_time) })
    return false
  })
  return { patterns: kept, withheld }
}
