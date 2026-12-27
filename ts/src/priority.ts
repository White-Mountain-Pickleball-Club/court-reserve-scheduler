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
import type { FixedEvent, Policy } from './policy'
import { wasBooked, type StandingLedgerView } from './standingLedger'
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
export type YieldedLedger = Record<string, { occurrence_id: number; for: string }>
export interface YieldedMemory {
  load(): YieldedLedger | null
  save(l: YieldedLedger): void
}
/** Date first, so an old entry can be dropped by its prefix. */
export const yieldedKey = (ymd: string, start: string, eventId: number | undefined, name: string): string =>
  `${ymd}|${start}|${eventId ?? foldName(name)}`

/**
 * The daily run and catch-up book from the pattern alone, so without this they would put back a
 * protected session that was booked early and then removed or moved by a person, or a session that
 * gave up its court. Returns the patterns that may still be booked on `date`.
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
): FixedEvent[] {
  const ymd = date.formatYmd()
  const family = (id: number): number => parentEventId(ctx.policy, id)
  return patterns.filter((raw) => {
    if (raw.day_of_week !== date.weekdayName()) return true
    const p = raw.event_id == null ? raw : { ...raw, event_id: family(raw.event_id) }
    const level = ctx.levels ? ctx.levels.levelOf(p, date) : isLevel(p.priority) ? p.priority : 'standard'
    const what = `${p.name} ${ymd} ${p.start_time}`
    if (level === 'standard') {
      if (!ctx.yielded[yieldedKey(ymd, p.start_time, p.event_id, p.name)]) return true
      log(`${what} gave its court to a protected session — not booked again`)
      return false
    }
    if (level !== 'protected') return true
    const onCalendar = items.some(
      (i) =>
        i.StartDateTime &&
        NaiveDateTime.fromISO(i.StartDateTime).ms === NaiveDateTime.fromYMDHM(ymd, p.start_time).ms &&
        !isCancelled(i) &&
        isSession(i, p, family),
    )
    if (onCalendar) return true
    if (!ctx.ledger) {
      // Switched off, nothing was booked early, so there is nothing to protect: book as before.
      if (ctx.levels && !ctx.levels.enabled) return true
      log(`${what} not booked: the booking record could not be read, so a removal cannot be ruled out`)
      return false
    }
    if (!wasBooked(ctx.ledger, p, ymd) && !wasBooked(ctx.ledger, raw, ymd) && !ctx.seen[ledgerKey(p, date)]?.seen) return true
    log(`${what} was booked earlier and a person took it off or moved it — left alone`)
    return false
  })
}
