/**
 * Does every standing session actually exist on the calendar?
 *
 * ## Why this is not catch-up
 *
 * `catch-up` asks "is this DAY full enough?" — court-hours against a target, plus "did the
 * daily run finish?". It is the right question for the failure it was built for (#50: a dead
 * fetch loses a whole date) and it is blind to the one Ron hit on 2026-10-13: a single
 * standing session missing from an otherwise healthy day. Monday 10/19 read **OK, 19h of
 * 26.4h** while the Co-ed Intermediate Structured Play that should run 5–7pm was simply not
 * there. Nothing in the fleet noticed; Ron did, by looking.
 *
 * A sweep of the next two weeks that afternoon found **21 missing sessions and 5 on fewer
 * courts than their pattern asks for**, with every day reported OK.
 *
 * So this job asks the other question, per session rather than per day: for each standing
 * pattern in `courtreserve.fixed_events` (D-0056), on each date its weekday falls in the
 * horizon, is there an occurrence of that event at that time, on as many courts as the
 * pattern wants?
 *
 * ## What it does about it (Ron, 2026-10-13: "Book it, alarm on the rest")
 *
 * | what it found | what happens |
 * |---|---|
 * | missing, event known, court free | **booked** — one occurrence with ALL its courts |
 * | missing, pattern has no Court Reserve event | alarm — nothing can be booked against it |
 * | missing, every court busy | alarm — the club is full, a human decides what gives |
 * | present TWICE at one hour (the duplicate bug) | alarm — reported, never widened or booked |
 * | present but short of courts, one free | **widened** to the full court count |
 * | present but short, nothing free | the cap is scaled instead, and it is reported |
 * | present, right courts | silent |
 * | was on the calendar on an earlier run, gone now | **left alone** — a person removed it |
 * | was on all its courts on an earlier run, on fewer now | **left alone** — a person narrowed it |
 *
 * ## It only repairs what has never been whole (daemon D-0315)
 *
 * Ron, 2026-11-12: "the 'missing' events are re-added. However, they aren't missing -- I've
 * either deleted them or altered them (moved them to 1 court instead of 2)". Three faults
 * were behind that sentence, all measured on the live calendar the same day:
 *
 * 1. **A session was recognised by its NAME.** Two Court Reserve events had been renamed
 *    while their standing rows kept the old name, so a session that was sitting on the
 *    calendar read as missing and got a SECOND copy every morning (Fri 11/13 11:00 six
 *    mornings running; duplicates standing on 11/20, 11/23 and 11/24). A session is now
 *    recognised by its Court Reserve event first — `isSession`.
 * 2. **A delete leaves nothing behind.** A cancel is visible and already respected; a
 *    delete is not, so the hole was booked straight back.
 * 3. **A session cut from two courts to one read as short** and was widened back.
 *
 * 2 and 3 cannot be told from real damage by looking at the calendar once, so the job
 * remembers: `SeenLedger` records, per session per date, whether it has EVER been seen on
 * the calendar and whether it has EVER held all its courts. It repairs a session the first
 * time it meets it; after that, whatever happens to it was done by a person and stays.
  *
 * ## Fail-closed
 *
 * - The pattern set must be a **live** read. `resolveFixedEvents` falls back to a cache and
 *   then to policy.json's seed, and a stale set could book a session the club retired — so
 *   anything but `live` books NOTHING and alarms instead.
 * - A schedule fetch that fails throws: the run exits non-zero, the wrapper withholds the
 *   heartbeat, and the fleet watchdog turns that silence into an alarm (D-0052 §4).
 * - A booking that fails is an alarm line, never a shrug.
 * - Silent when there is nothing to say — an alarm that fires every morning is one nobody
 *   reads, which is the mistake this fleet has already made twice (the wedge alert, #399).
 */
import { CourtReserveClient } from '../cr/client'
import type { ScheduleItem } from '../cr/types'
import { DiscordRest } from '../discord/rest'
import { sendPatternGapReport } from '../discord/notify'
import { NaiveDateTime, overlaps } from '../datetime'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fixedEventsStateDir, resolveFixedEvents } from '../fixedEvents'
import { COURTS } from '../recommender'
import { conflictsFor, describeConflict, freeCourts, isCancelled, isContractTime, occupiedSlots, parseCourtNums, type OccupiedSlot } from '../availability'
import { isOnWeek, type FixedEvent, type Policy } from '../policy'
import { parentEventId, routeEventId } from '../windowRules'
import { capForCourts, loadParticipantLimits, type ParticipantLimits } from '../capacity'
import {
  personChangedCourts,
  personWinsLine,
  pruneWritten,
  rememberCourts,
  saveWritten,
  type CourtsWritten,
  type CourtsWrittenMemory,
} from '../personWins'
import {
  beforeLedger,
  readStandingLedger,
  recordStandingBooking,
  wasBooked,
  type StandingLedgerView,
} from '../standingLedger'
import { compareSlots, loadLevels, yieldedKey, type Level, type PriorityLevels, type YieldedLedger, type YieldedMemory } from '../priority'
import { describeHolders, holdersOf, planTakeBack, readRobotBookings, type Holder, type TakeBackContext } from '../takeBack'

export type GapStatus =
  | 'ok'
  | 'booked'
  | 'widened'
  | 'capped'
  | 'no_event'
  | 'no_court'
  | 'failed'
  /** More than one occurrence of this session at this hour — reported, never acted on. */
  | 'duplicate'
  /**
   * The session IS on the calendar for this date, cancelled. A human took the court back
   * (D-0315 rule 5). Never re-booked, never alarmed — it is not missing, it is withdrawn.
   */
  | 'withdrawn'
  /**
   * The session IS on the calendar for this date, at a different hour. A human moved it
   * (D-0315 rule 5). Never re-booked — a move leaves nothing behind in Court Reserve, so without
   * this the sweep reads the old hour as empty and books the session a SECOND time.
   */
  | 'moved'
  /**
   * The booking ledger shows this session was booked for this date (or the ledger cannot vouch
   * for the date) and it is not on the calendar now: a person took it off. Never re-booked,
   * never widened, never alarmed; reported once ("you took this off").
   */
  | 'removed'
  /** Never booked, and every court at that hour is held by another event. Reported once. */
  | 'made_way'
  /** Today or tomorrow: reported, never booked or widened. */
  | 'too_soon'
  /** The ledger could not be read, so an absent session cannot be told from a deleted one. */
  | 'ledger_down'
  /**
   * Widening was due, but a person changed this occurrence's courts after this sweep last set
   * them (daemon D-0354 rule 3). Left as it is, one log line, never alarmed.
   */
  | 'courts_changed'
  /**
   * A protected session that could not get all its courts, even from empty lower sessions
   * (D-0416). Shown once per date and set of holders, never filed as made way.
   */
  | 'protected_short'

export interface PatternGap {
  date: string // M/D/YYYY
  day_of_week: string
  start_time: string // "HH:MM"
  end_time: string
  name: string
  event_id?: number
  wants_courts: number
  has_courts: number
  /** Occurrences of this session found at this hour. >1 is the duplicate bug. */
  instances?: number
  status: GapStatus
  /** Court numbers booked or added, when something was done. */
  courts?: number[]
  /** The cap written, when fewer courts than the pattern wanted forced one. */
  max_people?: number
  error?: string
  /** A Contract Time session left without courts: what holds them (#163). */
  held_by?: string[]
  /** `removed` only: true when no ledger row exists and the date predates the ledger. */
  before_ledger?: boolean
  /** Priority levels on (D-0416): this session's level on this date. */
  level?: Level
  /** Empty sessions taken down to give this one its courts (or, in a preview, that would be). */
  took_back?: string[]
}

export interface PatternGapsResult {
  /** Everything that was not already correct — `ok` sessions are not carried. */
  gaps: PatternGap[]
  /** True on the run that found no memory and started one: everything was left as found. */
  baseline?: boolean
  /** True when the pattern set came from a live read; nothing is booked when false. */
  patternsLive: boolean
  patternsSource: 'live' | 'cache' | 'seed'
  patternsAlert?: string
  /** The club has priority levels set, and this run could not read them. */
  levelsAlert?: string
  daysScanned: number
}

/** Fold a name to letters and digits, so punctuation and spacing cannot hide a match. */
export function foldName(s: string | undefined): string {
  return (s ?? '').normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '')
}

/**
 * Is this schedule item THIS standing session?
 *
 * Name containment in either direction, because the two sides are written by different
 * hands: `courtreserve.fixed_events` carries the club's name for the slot and Court Reserve
 * carries the event's own title, and they differ by a level prefix, a stray double space or
 * a trailing blank more often than they match exactly. The start time is the anchor — two
 * sessions of the same event at the same minute would be the duplicate bug, not a match
 * question.
 */
export function matchesPattern(itemName: string | undefined, patternName: string): boolean {
  const a = foldName(itemName)
  const b = foldName(patternName)
  if (!a || !b) return false
  return a.includes(b) || b.includes(a)
}

/**
 * Is this calendar item an occurrence of THIS standing session?
 *
 * The Court Reserve event first, the name second. The name alone is what re-added sessions
 * every morning in November 2026: event 2316716 was retitled "Co-Ed Advanced Intermediate
 * Structured Play" while its standing row still said "Co-ed Intermediate Structured Play",
 * the two no longer contained one another, and a session holding two courts read as absent.
 * A title is something a person edits; the event behind it is not.
 *
 * Either one is enough. Matching MORE is the safe direction here — a false match leaves a
 * slot alone, a false miss books a duplicate in front of members.
 */
export function isSession(
  item: ScheduleItem,
  p: Pick<FixedEvent, 'name' | 'event_id'>,
  /** Maps an event id to its family (`parentEventId`), so a session on the level's Morning
   *  Crew twin is the pattern's own session as much as one on the parent (#155). */
  family: (id: number) => number = (id) => id,
): boolean {
  const itemEvent = Number(item.EventId)
  if (
    p.event_id &&
    Number.isFinite(itemEvent) &&
    itemEvent > 0 &&
    family(itemEvent) === family(Number(p.event_id))
  ) {
    return true
  }
  return matchesPattern(item.EventName, p.name)
}

/** What the job remembers about one session on one date. */
export interface SeenEntry {
  /** It has been on the calendar, on at least one court, on some earlier read. */
  seen: boolean
  /** It has held every court its pattern asks for, on some earlier read. */
  whole: boolean
}

/** Keyed by `ledgerKey`. Only ever written from a calendar READ, never from a booking's reply. */
export type SeenLedger = Record<string, SeenEntry>

/** Where the memory lives. `load` returns null when there is none yet (or it is unreadable). */
export interface SeenMemory {
  load(): SeenLedger | null
  save(ledger: SeenLedger): void
}

export function ledgerKey(p: Pick<FixedEvent, 'name' | 'event_id' | 'start_time'>, date: NaiveDateTime): string {
  return `${date.formatYmd()}|${p.start_time}|${p.event_id ?? foldName(p.name)}`
}

/** Courts this session holds on this date at its own hour, and how many occurrences hold them. */
function holding(
  p: FixedEvent,
  date: NaiveDateTime,
  items: readonly ScheduleItem[],
  knownCourts: ReadonlySet<number>,
): { instances: number; courts: number } {
  const ymd = date.formatYmd()
  const hits = items.filter(
    (i) =>
      i.StartDateTime &&
      !isCancelled(i) &&
      NaiveDateTime.fromISO(i.StartDateTime).formatYmd() === ymd &&
      NaiveDateTime.fromISO(i.StartDateTime).formatHm() === p.start_time &&
      isSession(i, p),
  )
  const held = new Set<number>()
  for (const h of hits) for (const c of parseCourtNums(h.Courts ?? '')) if (knownCourts.has(c)) held.add(c)
  return { instances: hits.length, courts: held.size }
}

/**
 * Fold one calendar read into the memory. Pure: returns a new ledger.
 *
 * `baseline` is the first run, when there is no memory at all. Everything in the horizon is
 * then recorded as already settled — present or not, full or not — because the job cannot
 * tell which of today's holes a person made, and re-adding a session someone removed is the
 * expensive mistake (D-0248's asymmetry). Dates that enter the horizon afterwards are
 * repaired normally, so within a fortnight every date is under the ordinary rule.
 *
 * Entries for dates before the horizon's first day are dropped; nothing reads them again.
 */
export function recordSeen(
  ledger: SeenLedger,
  patterns: readonly FixedEvent[],
  items: readonly ScheduleItem[],
  dates: readonly NaiveDateTime[],
  opts: { baseline?: boolean; knownCourts?: ReadonlySet<number> } = {},
): SeenLedger {
  const knownCourts = opts.knownCourts ?? new Set(Object.keys(COURTS).map(Number))
  const first = dates.length ? dates[0].formatYmd() : ''
  const out: SeenLedger = {}
  for (const [k, v] of Object.entries(ledger)) if (k.slice(0, 10) >= first) out[k] = { ...v }
  for (const date of dates) {
    for (const p of patterns) {
      if (!isOnWeek(p, date)) continue
      const key = ledgerKey(p, date)
      const prior = out[key] ?? { seen: false, whole: false }
      if (opts.baseline) {
        out[key] = { seen: true, whole: true }
        continue
      }
      const now = holding(p, date, items, knownCourts)
      const seen = prior.seen || now.courts > 0
      const whole = prior.whole || (now.instances === 1 && now.courts >= (p.courts ?? 1))
      if (seen || whole) out[key] = { seen, whole }
    }
  }
  return out
}

/**
 * A memory as a file beside the standing-pattern cache. Written whole, then renamed.
 * Shared by every sweep that remembers what it has seen (D-0315, D-0337).
 */
export function fileLedgerMemory<L extends object>(
  filename: string,
  dir: string = fixedEventsStateDir(),
  log: (m: string) => void = () => {},
): { load(): L | null; save(ledger: L): void } {
  const path = resolve(dir, filename)
  return {
    load() {
      if (!existsSync(path)) return null
      try {
        const data = JSON.parse(readFileSync(path, 'utf8')) as { entries?: L }
        if (data && typeof data.entries === 'object' && data.entries !== null) return data.entries
      } catch (e) {
        log(`memory file unreadable (${e instanceof Error ? e.message : String(e)})`)
      }
      // Unreadable is treated exactly like absent: a fresh baseline, which writes nothing.
      return null
    },
    save(ledger) {
      mkdirSync(dir, { recursive: true })
      const tmp = `${path}.tmp`
      writeFileSync(tmp, JSON.stringify({ version: 1, saved_at: new Date().toISOString(), entries: ledger }, null, 2))
      renameSync(tmp, path)
    },
  }
}

/** What each courts-writing sweep last left on an occurrence (daemon D-0354 rule 3). */
export function fileCourtsWrittenMemory(dir: string = fixedEventsStateDir(), log: (m: string) => void = () => {}): CourtsWrittenMemory {
  return fileLedgerMemory<CourtsWritten>('courts-written.json', dir, log)
}

/** Sessions this sweep took down to make room for a protected one (D-0416). */
export function fileYieldedMemory(dir: string = fixedEventsStateDir(), log: (m: string) => void = () => {}): YieldedMemory {
  return fileLedgerMemory<YieldedLedger>('yielded.json', dir, log)
}

/** The pattern-gap memory. */
export function fileSeenMemory(dir: string = fixedEventsStateDir(), log: (m: string) => void = () => {}): SeenMemory {
  return fileLedgerMemory<SeenLedger>('pattern-gaps-seen.json', dir, log)
}

/** "17:00" → "5:00 PM", the spelling courtreserve-api's forms take. */
export function clockToAmPm(hhmm: string): string {
  const [h, m] = hhmm.split(':').map((x) => parseInt(x, 10))
  const suffix = h < 12 ? 'AM' : 'PM'
  const hour = h % 12 === 0 ? 12 : h % 12
  return `${hour}:${String(m).padStart(2, '0')} ${suffix}`
}

/**
 * The cap for a session, from the courts it actually got.
 *
 * Ron, 2026-10-13, looking at a two-court session that landed on one: "we can't have 13
 * people on one court. The max would be 5." That first answer scaled the pattern's own
 * stored number proportionally, which left the cap depending on what was in the row —
 * so a two-court session was 4, 5, 8 or 10 on the same calendar depending on which code
 * path last wrote it. Ron, 2026-11-13, gave the table instead: 5 / 10 / 14 / 18 for
 * 1 / 2 / 3 / 4 courts. The pattern's stored `max_participants` is no longer consulted;
 * `policy.json` `participant_limits` is the one answer, read through `capForCourts`.
 */
export function capFor(courtsObtained: number, limits?: ParticipantLimits, eventName = ''): number {
  return capForCourts(limits ?? loadParticipantLimits(), courtsObtained, eventName)
}

/** The dates in the horizon, as M/D/YYYY, starting today. */
export function horizonDates(today: NaiveDateTime, days: number): NaiveDateTime[] {
  return Array.from({ length: days }, (_, i) => today.addHours(24 * i))
}

/**
 * The pure half: what is missing or short, given the patterns and the live schedule.
 * Nothing here books, so a test can state the whole truth table without a browser.
 */
export function scanPatternGaps(
  patterns: readonly FixedEvent[],
  items: readonly ScheduleItem[],
  dates: readonly NaiveDateTime[],
  knownCourts: ReadonlySet<number> = new Set(Object.keys(COURTS).map(Number)),
  /** What earlier runs saw. Omitted, the scan has no memory and every hole is a gap. */
  ledger: SeenLedger = {},
  /**
   * The booking ledger and today's date (#118). Omitted, the scan applies none of the
   * removed / too-soon rules — only a unit test of the older rules runs without it.
   */
  standing?: { view: StandingLedgerView | null; today: NaiveDateTime },
  /** Priority levels, when they are on (D-0416). After `ordinaryTo` only protected slots are due. */
  priority?: { levels: PriorityLevels; ordinaryTo: string },
  /** Sessions this robot took down (D-0416). Honoured with levels off too: they were not lost. */
  yieldedLedger: YieldedLedger = {},
): PatternGap[] {
  const out: PatternGap[] = []
  // The first date a session may be booked or widened: never today or tomorrow (#118 rule 4).
  const firstBookable = standing ? standing.today.addHours(48).formatYmd() : ''
  for (const date of dates) {
    const ymd = date.formatYmd()
    const dow = date.weekdayName()
    // ⚠️ A cancelled occurrence is NOT an absence to repair (D-0315 rule 5). Ron, 2026-10-28:
    // "during the week I may delete an event that is set to recurring because I need the
    // court -- we should not try and fix the missing recurring event." This job used to
    // filter cancellations out and then book the hole straight back, so taking a court
    // back by hand lasted until the next sweep. Both lists are kept: `onThisDate` is what
    // is actually holding court, `cancelledOnDate` is what a human deliberately removed.
    const sameDay = items.filter(
      (i) => i.StartDateTime && NaiveDateTime.fromISO(i.StartDateTime).formatYmd() === ymd,
    )
    const onThisDate = sameDay.filter((i) => !isCancelled(i))
    const cancelledOnDate = sameDay.filter((i) => isCancelled(i))
    for (const p of patterns) {
      // An off-week (or an unplaceable two-week row) is never missing — D-0202.
      if (!isOnWeek(p, date)) continue
      // A clinic slot is a window, not a session. Its clinic is a different Court Reserve
      // event each week, placed by the clinic rota, and the row is FORBIDDEN an event id by
      // a database check — so here it could only ever read as "no event attached", on every
      // date, every morning. That alarm kept this job from ever finishing clean (26 runs,
      // no heartbeat) and Ron asked for it to stop, 2026-11-12. Keyed on the row's own kind,
      // never its name; an ordinary row with no event is still the alarm it always was.
      if (p.kind === 'clinic_slot') continue
      const level = priority?.levels.levelOf(p, date)
      if (priority && level !== 'protected' && ymd > priority.ordinaryTo) continue
      // EVERY occurrence at this hour, not the first one the feed happens to list.
      // Taking only the first made the outcome depend on CR's ordering: with a
      // healthy two-court instance AND a one-court duplicate at one hour, matching
      // the duplicate first read as "short of courts" and the fixer below widened
      // the DUPLICATE onto a third court — spending more of the club on the bug.
      const hits = onThisDate.filter(
        (i) =>
          NaiveDateTime.fromISO(i.StartDateTime as string).formatHm() === p.start_time &&
          isSession(i, p),
      )
      // Withdrawn beats missing: if this session is on the calendar for this date and
      // cancelled, a human took the court back and that is the end of it. Checked BEFORE
      // the court arithmetic so a withdrawn session is never counted as short either.
      if (
        hits.length === 0 &&
        cancelledOnDate.some(
          (i) =>
            NaiveDateTime.fromISO(i.StartDateTime as string).formatHm() === p.start_time &&
            isSession(i, p),
        )
      ) {
        continue
      }
      // Moved beats missing, for the same reason and a harder one (D-0315 rule 5). Ron,
      // 2026-10-28: "Make it so that moves of an event on the same day count -- so its not
      // recreated during the sweep." A Court Reserve MOVE edits the occurrence in place and
      // leaves NOTHING behind at the old hour — no cancellation, no trace — so the rule
      // above cannot see it and the sweep books the session a second time. Measured:
      // Mens Advanced Plus was booked 10/29 17:00 on courts 1+2, then moved to 16:00 on
      // 3+4; the next sweep reported 17:00 missing and would have made a duplicate at
      // 08:45 the following morning.
      //
      // A candidate must not already belong to ANOTHER pattern's own hour — two patterns
      // of one name on one day (an early and a late sitting) would otherwise let the
      // present one silence the absent one.
      if (hits.length === 0) {
        const claimedHours = new Set(
          patterns
            .filter(
              (q) =>
                (q.name === p.name || (p.event_id !== undefined && q.event_id === p.event_id)) &&
                isOnWeek(q, date),
            )
            .map((q) => q.start_time),
        )
        const movedTo = onThisDate.find(
          (i) =>
            isSession(i, p) &&
            !claimedHours.has(NaiveDateTime.fromISO(i.StartDateTime as string).formatHm()),
        )
        if (movedTo) continue
      }
      // This robot took it down for a protected session: not missing, and no person removed it. If
      // the owner has raised it since, it is due again and the records of its first booking are moot.
      const yielded = hits.length === 0 && !!yieldedLedger[yieldedKey(ymd, p.start_time, p.event_id, p.name)]
      if (yielded && (!level || level === 'standard')) continue
      const wants = p.courts ?? 1
      // Courts held across all of them, counted once each.
      const heldCourts = new Set<number>()
      for (const h of hits) {
        for (const c of parseCourtNums(h.Courts ?? '')) if (knownCourts.has(c)) heldCourts.add(c)
      }
      const has = heldCourts.size
      // One occurrence holding its courts is the healthy case and stays silent.
      if (hits.length === 1 && has >= wants) continue
      // A person's call, read off the booking ledger (#118). Checked BEFORE the file memory
      // below so the removal is reported once instead of vanishing silently. Absent proves
      // nothing on a date the ledger cannot vouch for, so that reads as removed too.
      let ledgerStatus: GapStatus | undefined
      let beforeLedgerDate = false
      if (standing && hits.length === 0 && !yielded) {
        if (!standing.view) ledgerStatus = 'ledger_down'
        else if (wasBooked(standing.view, p, ymd)) ledgerStatus = 'removed'
        else if (beforeLedger(standing.view, ymd, p.created_at)) {
          ledgerStatus = 'removed'
          beforeLedgerDate = true
        }
      }
      if (standing && !ledgerStatus && hits.length <= 1 && ymd < firstBookable) ledgerStatus = 'too_soon'
      // Removed or narrowed by hand (D-0315). Ron, 2026-11-12: "they aren't missing -- I've
      // either deleted them or altered them (moved them to 1 court instead of 2)". A delete
      // leaves no cancellation behind and a narrowing looks exactly like a short booking, so
      // neither can be read off the calendar; what tells them from damage is that an earlier
      // run SAW this session here (or saw it on all its courts). A duplicate is not covered:
      // two copies at one hour is still reported.
      const known = ledger[ledgerKey(p, date)]
      if (!ledgerStatus && hits.length === 0 && known?.seen && !yielded) continue
      if (hits.length === 1 && has > 0 && known?.whole) continue
      out.push({
        date: date.formatDate(),
        day_of_week: dow,
        start_time: p.start_time,
        end_time: p.end_time,
        name: p.name,
        event_id: p.event_id,
        wants_courts: wants,
        has_courts: has,
        instances: hits.length,
        // Resolved by the acting half below; this is the shape of the problem, not its
        // fate — except a duplicate, which is decided here because nothing may act on it.
        status: ledgerStatus ?? (hits.length > 1 ? 'duplicate' : p.event_id ? 'no_court' : 'no_event'),
        ...(beforeLedgerDate ? { before_ledger: true } : {}),
        ...(level ? { level } : {}),
      })
    }
  }
  return out
}

export interface PatternGapsDeps {
  rest: DiscordRest
  policy: Policy
  log?: (msg: string) => void
  /**
   * What earlier runs saw (D-0315). The scheduled job always passes the file-backed one;
   * without it the run has no memory and repairs every hole, which is only right in a test.
   */
  memory?: SeenMemory
  /**
   * What this sweep last wrote to each occurrence's courts. A widen is skipped when a person has
   * changed the courts since (daemon D-0354 rule 3). Omitted, nothing is defended — a test only.
   */
  courtsWritten?: CourtsWrittenMemory
  /**
   * Which `removed` / `made_way` lines have already been shown, so each is reported once and
   * then silent (#118). A report-only run reads it and never writes it.
   */
  reported?: ReportedMemory
  /** Sessions taken down to make room (D-0416). Without it nothing is ever taken back. */
  yielded?: YieldedMemory
  /** Where the daily run's `booking_log_*.json` are: the proof of what the robot placed itself. */
  logsDir?: string
}

/** Keyed `<ledgerKey>|<status>`, so the date prefix lets a stale entry be dropped. */
export type ReportedLedger = Record<string, true>
export type ReportedMemory = { load(): ReportedLedger | null; save(l: ReportedLedger): void }

export function fileReportedMemory(dir: string = fixedEventsStateDir(), log: (m: string) => void = () => {}): ReportedMemory {
  return fileLedgerMemory<ReportedLedger>('pattern-gaps-reported.json', dir, log)
}

export interface PatternGapsOptions {
  /** Book and widen what it can. Without it the job only reports. */
  fix?: boolean
  horizonDays?: number
  today?: NaiveDateTime
  /**
   * Show what a `fix` run would do with priority levels on, whatever the switch says. Reads only:
   * nothing is booked, cancelled, posted or remembered. Overrides `fix`.
   */
  preview?: boolean
}

/** Courts a committed slot still needs in `[start, end)` on this date, so a protected one leaves them. */
function heldForCommitted(
  patterns: readonly FixedEvent[],
  items: readonly ScheduleItem[],
  date: NaiveDateTime,
  start: NaiveDateTime,
  end: NaiveDateTime,
  levels: PriorityLevels,
  ledger: StandingLedgerView | null,
): { pinned: Set<number>; any: number; names: string[] } {
  const ymd = date.formatYmd()
  const sameDay = items.filter((i) => i.StartDateTime && NaiveDateTime.fromISO(i.StartDateTime).formatYmd() === ymd)
  const pinned = new Set<number>()
  let any = 0
  const names: string[] = []
  for (const p of patterns) {
    if (!isOnWeek(p, date) || levels.levelOf(p, date) !== 'committed') continue
    if (!overlaps(start, end, NaiveDateTime.fromYMDHM(ymd, p.start_time), NaiveDateTime.fromYMDHM(ymd, p.end_time))) continue
    // Already placed, or taken off by a person: either way it needs no court kept for it.
    const placed = sameDay.some((i) =>
      p.kind === 'clinic_slot'
        ? NaiveDateTime.fromISO(i.StartDateTime as string).formatHm() === p.start_time && /clinic/i.test(i.EventName ?? '')
        : isSession(i, p),
    )
    if (placed || (ledger && wasBooked(ledger, p, ymd))) continue
    if (p.preferred_courts?.length) for (const c of p.preferred_courts) pinned.add(c)
    else any += p.courts ?? 1
    names.push(`${p.name}, not booked yet (committed)`)
  }
  return { pinned, any, names }
}

export async function runPatternGaps(
  cr: CourtReserveClient,
  deps: PatternGapsDeps,
  opts: PatternGapsOptions = {},
): Promise<PatternGapsResult> {
  const log = deps.log ?? (() => {})
  const horizon = opts.horizonDays ?? 14
  const today = opts.today ?? NaiveDateTime.parseDate(new Date().toLocaleDateString('en-US'))
  const preview = opts.preview === true
  const fix = opts.fix === true && !preview
  // The court→capacity table (Ron, 2026-11-13). Read once per run so a widening and
  // a fresh booking in the same sweep cannot disagree about what a pair of courts holds.
  const limits = loadParticipantLimits(deps.policy)

  // `{ log }` so this job's own log carries the reader's lines too — the retired-row
  // skip and the other-place skip (D-0323) were otherwise written to a no-op logger.
  const resolvedRaw = await resolveFixedEvents(cr, deps.policy, { log })
  const patternsLive = resolvedRaw.source === 'live'
  // Morning Crew twins (#155): every READ below is by family, so a session on a level's
  // morning twin is the standing session as much as one on its parent — including the
  // morning sessions booked on the parent before the split, which stay where they are.
  // Only the WRITE (a fresh booking) is routed, onto the twin when it starts in the window.
  const family = (id: number): number => parentEventId(deps.policy, id)
  const resolved = {
    ...resolvedRaw,
    events: resolvedRaw.events.map((p) =>
      p.event_id != null && family(Number(p.event_id)) !== Number(p.event_id)
        ? { ...p, event_id: family(Number(p.event_id)) }
        : p,
    ),
  }
  const byFamily = (list: readonly ScheduleItem[]): ScheduleItem[] =>
    list.map((i) =>
      i.EventId != null && family(Number(i.EventId)) !== Number(i.EventId)
        ? { ...i, EventId: family(Number(i.EventId)), RawEventId: Number(i.EventId) }
        : i,
    )
  if (!patternsLive) {
    log(`standing patterns came from ${resolved.source}, not a live read — nothing will be booked`)
  }

  // The memory looks ONE day further than the repair does. The 8:00 booker creates a date a
  // day before this job's horizon reaches it; without the extra day a session booked at 8:00
  // and deleted or narrowed by hand before the next morning's sweep would never have been
  // seen, and would be put back once.
  // Priority levels (D-0416). Off or unreadable, `levels` stays null and nothing below changes.
  const readLevels = await loadLevels(cr, deps.policy, log)
  const levels = readLevels && (readLevels.enabled || preview) ? readLevels : null
  const levelsAlert =
    !readLevels && resolved.events.some((p) => p.priority != null)
      ? 'priority levels could not be read, so this run booked without them'
      : undefined
  const ordinaryTo = today.addHours(24 * (horizon - 1)).formatYmd()
  const dates = horizonDates(today, levels ? Math.max(horizon, levels.leadDays + 1) : horizon)
  const seenDates = [...dates, dates[dates.length - 1].addHours(24)]
  const lastSeen = seenDates[seenDates.length - 1].formatDate()

  // One fetch for the whole horizon: 14 single-day calls would be 14 chances to half-fail.
  let rawItems = await cr.schedule(dates[0].formatDate(), lastSeen)
  let items = byFamily(rawItems)
  // Memory is only trusted alongside a live pattern set: a cached or seeded set could mark
  // a retired session's hole as "seen", and nothing is booked on such a run anyway.
  const prior = deps.memory?.load() ?? null
  const baseline = Boolean(deps.memory) && prior === null && patternsLive
  let ledger: SeenLedger = prior ?? {}
  if (baseline) {
    // Further out than the ordinary horizon only what is on the calendar is settled, as it stands. What is
    // absent there the booking ledger explains.
    const lastNear = today.addHours(24 * horizon).formatYmd()
    ledger = recordSeen({}, resolved.events, items, seenDates.filter((d) => d.formatYmd() <= lastNear), { baseline: true })
    const far = recordSeen({}, resolved.events, items, seenDates.filter((d) => d.formatYmd() > lastNear))
    for (const k of Object.keys(far)) ledger[k] = { seen: true, whole: true }
    log(
      'no memory of earlier runs — recorded the calendar as it stands and left it alone; ' +
        'dates that come into range from tomorrow are repaired as usual',
    )
  }
  // The booking ledger (#118): what the robot itself put on the calendar. Unreadable is null —
  // the scan then books nothing absent, because absent cannot be told from deleted.
  const standingView = await readStandingLedger(cr, dates[0].formatYmd(), seenDates[seenDates.length - 1].formatYmd(), log)
  const yielded: YieldedLedger = {}
  for (const [k, v] of Object.entries(deps.yielded?.load() ?? {})) if (k.slice(0, 10) >= dates[0].formatYmd()) yielded[k] = v
  // On the calendar after all, or booked again since: no longer ours to explain if it goes missing.
  for (const [k, v] of Object.entries(yielded)) {
    const [ymd, start, event] = k.split('|')
    const back = items.some(
      (i) =>
        i.StartDateTime && !isCancelled(i) &&
        (Number(i.Id) === v.occurrence_id ||
          (String(i.EventId) === event && NaiveDateTime.fromISO(i.StartDateTime).ms === NaiveDateTime.fromYMDHM(ymd, start).ms)),
    )
    if (!back) continue
    delete yielded[k]
    if (fix && patternsLive) deps.yielded?.save(yielded)
  }
  const gaps = scanPatternGaps(
    resolved.events, items, dates, undefined, ledger, { view: standingView, today: dates[0] },
    levels ? { levels, ordinaryTo } : undefined,
    yielded,
  )
  if (deps.memory && patternsLive && !baseline) ledger = recordSeen(ledger, resolved.events, items, seenDates)

  const written: CourtsWritten = deps.courtsWritten?.load() ?? {}
  let writtenDirty = false
  const courtOrder = Object.keys(COURTS).map(Number)
  const byDate = new Map<string, OccupiedSlot[]>()
  const occupiedOn = (date: NaiveDateTime): OccupiedSlot[] => {
    const key = date.formatYmd()
    if (!byDate.has(key)) byDate.set(key, occupiedSlots(items, key, new Set(courtOrder)))
    return byDate.get(key)!
  }

  // A lower session later in this run must not be offered the courts a gap just got.
  const placements: ScheduleItem[] = []
  const placeInRun = (gap: PatternGap, date: NaiveDateTime, courts: readonly number[]): void => {
    const at = (hm: string): string => `${date.formatYmd()}T${hm}:00`
    const placed = { EventId: gap.event_id, EventName: gap.name, StartDateTime: at(gap.start_time), EndDateTime: at(gap.end_time) }
    placements.push({ ...placed, Courts: courts.map((c) => `Court #${c}`).join(', ') })
    items = [...items, placements[placements.length - 1]]
    byDate.clear()
  }
  const patternOf = (gap: PatternGap, date: NaiveDateTime): FixedEvent =>
    resolved.events.find((p) => p.name === gap.name && isOnWeek(p, date) && p.start_time === gap.start_time)!
  if (levels) {
    const order = new Map(gaps.map((g, i) => [g, i]))
    gaps.sort((a, b) => {
      const [da, db] = [NaiveDateTime.parseDate(a.date), NaiveDateTime.parseDate(b.date)]
      return da.ms - db.ms || compareSlots(levels, da)(patternOf(a, da), patternOf(b, db)) || order.get(a)! - order.get(b)!
    })
  }
  const takeBack = levels ? new TakeBack(cr, { levels, items: () => items, patterns: resolved.events, ledger: standingView, written, yielded, memory: deps.yielded, logsDir: deps.logsDir, preview, log }) : null

  const taken = new Set<PatternGap>()
  for (const gap of gaps) {
    if (takeBack?.took(gap)) {
      taken.add(gap) // gave its courts earlier in this run: already reported there
      continue
    }
    const date = NaiveDateTime.parseDate(gap.date)
    const start = NaiveDateTime.fromYMDHM(date.formatYmd(), gap.start_time)
    const end = NaiveDateTime.fromYMDHM(date.formatYmd(), gap.end_time)
    const pattern = patternOf(gap, date)
    let free = freeCourts(occupiedOn(date), courtOrder, start, end)
    const isProtected = gap.level === 'protected'

    // A contract is a commitment to a paying group: it is never "made way" for something else,
    // and when it cannot get its courts the alarm names whoever holds them (#163).
    const isContract = isContractTime(gap.name)
    if (isContract && gap.has_courts < gap.wants_courts && free.length < gap.wants_courts - gap.has_courts) {
      const holders = conflictsFor(occupiedOn(date), courtOrder, start, end).map(describeConflict)
      gap.held_by = [...new Set(holders)]
    }

    // Decided by the scan: reported, never booked or widened (#118).
    if (
      gap.status === 'removed' ||
      gap.status === 'too_soon' ||
      gap.status === 'ledger_down' ||
      gap.status === 'made_way'
    ) {
      continue
    }
    if (levels && takeBack && isProtected && gap.event_id && gap.status === 'no_court' && patternsLive && (fix || preview)) {
      const live = items.find(
        (i) =>
          i.StartDateTime && NaiveDateTime.fromISO(i.StartDateTime).ms === start.ms && !isCancelled(i) && isSession(i, pattern),
      )
      const changed = live?.Id
        ? personChangedCourts(written, 'pattern-gaps', live.Id, parseCourtNums(live.Courts ?? ''))
        : null
      if (changed) {
        gap.status = 'courts_changed'
        log(personWinsLine('pattern-gaps', `${gap.date} ${gap.start_time} ${gap.name}`, changed))
        continue
      }
      // Its own courts first, then any other, less what a committed session still needs.
      const held = heldForCommitted(resolved.events, items, date, start, end, levels, standingView)
      const pref = pattern.preferred_courts ?? []
      const mine = [...pref, ...courtOrder.filter((c) => !pref.includes(c))].filter((c) => !held.pinned.has(c))
      const open = (): number[] => mine.filter((c) => conflictsFor(occupiedOn(date), [c], start, end).length === 0)
      const usable = (): number[] => open().slice(0, Math.max(0, open().length - held.any))
      const needed = gap.wants_courts - gap.has_courts
      free = usable()
      if (free.length < needed) {
        const missing = held.any - open().length
        const took = await takeBack.free(gap, date, start, end, mine, needed + missing, Math.max(1, missing + 1))
        if (took.length) {
          gap.took_back = took.map((h) => `${h.start.formatTime()} ${h.name} on ${h.courts.map((c) => `#${c}`).join(', ')}`)
          if (preview) items = items.filter((i) => !took.some((h) => h.occurrence_id === Number(i.Id)))
          else {
            // Only the calendar says a court is free, never the cancel's own reply.
            try {
              rawItems = await cr.schedule(dates[0].formatDate(), lastSeen)
            } catch (e) {
              gap.status = 'failed'
              gap.error = `made room, then could not re-read the calendar (${e instanceof Error ? e.message : String(e)}); the next run books it`
              log(`FAILED ${gap.date} ${gap.start_time} ${gap.name}: ${gap.error}`)
              continue
            }
            // What this run booked may not be on the calendar's answer yet.
            items = [...byFamily(rawItems), ...placements]
          }
          byDate.clear()
          free = usable()
        }
      }
      if (free.length < needed) {
        const blocked = mine.filter((c) => !free.includes(c) && !parseCourtNums(live?.Courts ?? '').includes(c))
        gap.held_by = [...describeHolders(items, takeBack.holders(start, end, date), date.formatYmd(), blocked), ...held.names]
        if (!free.length) {
          gap.status = 'protected_short'
          log(`SHORT ${gap.date} ${gap.start_time} ${gap.name}: has ${gap.has_courts} of ${gap.wants_courts}, held by ${gap.held_by.join('; ')}`)
          continue
        }
      }
    }
    // Never booked and every court at that hour is held by another event: Ron made way for it.
    if (!isContract && !isProtected && gap.has_courts === 0 && gap.status === 'no_court' && gap.event_id && free.length === 0) {
      gap.status = 'made_way'
      continue
    }

    if (!gap.event_id) continue // no_event — nothing to book against, and that is the alarm
    // A session booked twice at one hour is not a court shortage, and widening one of
    // the copies would make it worse. Removing the extra copy is a Court Reserve
    // cancel and a human's call, so this is reported and alarmed, never acted on.
    if (gap.status === 'duplicate') {
      log(
        `DUPLICATE ${gap.date} ${gap.start_time} ${gap.name} — ${gap.instances} occurrences ` +
          `at one hour on ${gap.has_courts} court(s); not touched`,
      )
      continue
    }
    if (preview && patternsLive && free.length) {
      const got = free.slice(0, gap.wants_courts - gap.has_courts)
      gap.status = gap.has_courts === 0 ? 'booked' : 'widened'
      gap.courts = got
      placeInRun(gap, date, got)
      continue
    }
    if (!fix || !patternsLive) {
      if (free.length) gap.status = 'no_court' // reported, not acted on
      continue
    }

    const needed = gap.wants_courts - gap.has_courts
    const take = free.slice(0, needed)
    if (!take.length) {
      // Genuinely full. If it is on one court and its pattern caps for more, scale the cap
      // rather than leaving 13 spots on a single court.
      gap.status = 'no_court'
      continue
    }

    const cap = capFor(gap.has_courts + take.length, limits, gap.name)
    const courtIds = take.map((n) => String(COURTS[n].id))
    try {
      if (gap.has_courts === 0) {
        const res = (await cr.book({
          event_id: String(routeEventId(deps.policy, gap.event_id, gap.day_of_week, gap.start_time)),
          date: gap.date,
          start_time: clockToAmPm(gap.start_time),
          end_time: clockToAmPm(gap.end_time),
          court_ids: courtIds,
          max_people: cap,
        })) as { success?: boolean; error?: string }
        if (res?.success === false) {
          gap.status = 'failed'
          gap.error = res.error ?? 'Court Reserve did not say why'
          log(`FAILED ${gap.date} ${gap.start_time} ${gap.name}: ${gap.error}`)
          continue
        }
        gap.status = 'booked'
        const bookedId = (res as { occurrence_id?: number | string }).occurrence_id
        if (bookedId !== undefined && bookedId !== null && bookedId !== '') {
          rememberCourts(written, 'pattern-gaps', bookedId, date.formatYmd(), take)
          writtenDirty = true
        }
        await recordStandingBooking(
          cr,
          pattern,
          date.formatYmd(),
          bookedId,
          'gap_sweep',
          log,
        )
      } else {
        // Already there on too few courts: widen the occurrence, never book a second one.
        const existing = rawItems.find(
          (i) =>
            i.StartDateTime &&
            NaiveDateTime.fromISO(i.StartDateTime).formatYmd() === date.formatYmd() &&
            NaiveDateTime.fromISO(i.StartDateTime).formatHm() === gap.start_time &&
            isSession(i, pattern, family) &&
            !isCancelled(i),
        )
        if (!existing?.Id) {
          gap.status = 'failed'
          gap.error = 'could not find the occurrence to add a court to'
          continue
        }
        // A person's later change beats this sweep's earlier one (daemon D-0354 rule 3).
        const changed = personChangedCourts(written, 'pattern-gaps', existing.Id, parseCourtNums(existing.Courts ?? ''))
        if (changed) {
          gap.status = 'courts_changed'
          log(personWinsLine('pattern-gaps', `${gap.date} ${gap.start_time} ${gap.name}`, changed))
          continue
        }
        const all = [
          ...parseCourtNums(existing.Courts ?? '').map((n) => String(COURTS[n]?.id ?? n)),
          ...courtIds,
        ]
        const res = (await cr.setCourts({
          res_id: String(existing.Id),
          court_ids: all,
          max_people: cap,
          // The event the occurrence is ACTUALLY on — the parent or its morning twin (#155).
          event_id: String(existing.EventId ?? gap.event_id),
        })) as { success?: boolean; error?: string }
        if (res?.success === false) {
          gap.status = 'failed'
          gap.error = res.error ?? 'Court Reserve did not say why'
          continue
        }
        gap.status = 'widened'
        rememberCourts(written, 'pattern-gaps', existing.Id, date.formatYmd(), [
          ...parseCourtNums(existing.Courts ?? ''),
          ...take,
        ])
        writtenDirty = true
      }
      gap.courts = take
      gap.max_people = cap || undefined
      if (levels) {
        placeInRun(gap, date, take)
        const key = yieldedKey(date.formatYmd(), gap.start_time, gap.event_id, gap.name)
        if (yielded[key]) {
          delete yielded[key]
          deps.yielded?.save(yielded)
        }
      }
      log(`${gap.status} ${gap.date} ${gap.start_time} ${gap.name} on ${take.map((n) => `#${n}`).join(', ')}`)
    } catch (e) {
      gap.status = 'failed'
      gap.error = e instanceof Error ? e.message : String(e)
      log(`FAILED ${gap.date} ${gap.start_time} ${gap.name}: ${gap.error}`)
    }
  }

  // A memory that cannot be written throws, like the seen-memory below.
  if (deps.courtsWritten && writtenDirty && !preview) saveWritten(deps.courtsWritten, pruneWritten(written, dates[0].formatYmd()))

  if (deps.memory && patternsLive && !preview) {
    // What this run booked or widened is remembered only once the calendar SHOWS it — a
    // booking's "success" has been wrong before (the occurrence "could not be found
    // afterwards", 2026-10-29). Without this second read, a session booked at 8:45 and
    // removed by hand at 9:00 would never have been seen, and would be booked again tomorrow.
    if (gaps.some((g) => g.status === 'booked' || g.status === 'widened')) {
      try {
        const after = byFamily(await cr.schedule(dates[0].formatDate(), lastSeen))
        ledger = recordSeen(ledger, resolved.events, after, seenDates)
      } catch (e) {
        log(`could not re-read the calendar after booking (${e instanceof Error ? e.message : String(e)}) — today's bookings are not remembered yet`)
      }
    }
    // A memory that cannot be written throws: the run exits non-zero, the heartbeat is
    // withheld and the watchdog alarms, rather than the job quietly forgetting every day.
    deps.memory.save(ledger)
  }

  // `removed` and `made_way` are shown on the first sweep that sees them, then silent (#118).
  const reported = deps.reported?.load() ?? {}
  const firstDay = dates[0].formatYmd()
  const nextReported: ReportedLedger = {}
  for (const [k, v] of Object.entries(reported)) if (k.slice(0, 10) >= firstDay) nextReported[k] = v
  const shown = gaps.filter((g) => {
    if (taken.has(g)) return false
    // A protected session still short of courts is shown again only when what holds them changes.
    const short = g.level === 'protected' && !!g.held_by?.length
    if (g.status !== 'removed' && g.status !== 'made_way' && !short) return true
    const date = NaiveDateTime.parseDate(g.date)
    const base = `${date.formatYmd()}|${g.start_time}|${g.event_id ?? foldName(g.name)}`
    const key = short ? `${base}|short|${[...g.held_by!].sort().join('; ')}` : `${base}|${g.status}`
    if (short && g.status !== 'protected_short') {
      nextReported[key] = true
      return true
    }
    if (nextReported[key]) return false
    nextReported[key] = true
    return true
  })
  if (deps.reported && patternsLive && fix) deps.reported.save(nextReported)

  const result: PatternGapsResult = {
    gaps: shown,
    baseline,
    patternsLive,
    patternsSource: resolved.source,
    patternsAlert: resolved.alert ?? (patternsLive ? undefined : `standing patterns read from ${resolved.source}`),
    ...(levelsAlert ? { levelsAlert } : {}),
    daysScanned: dates.length,
  }
  if (!preview) await sendPatternGapReport(deps.rest, result)
  return result
}

/** The acting half of a take-back: plan, check every session live, then cancel. */
class TakeBack {
  private readonly refused = new Set<number>()
  private readonly tookKeys = new Set<string>()
  constructor(
    private readonly cr: CourtReserveClient,
    private readonly d: {
      levels: PriorityLevels
      items: () => ScheduleItem[]
      patterns: readonly FixedEvent[]
      ledger: StandingLedgerView | null
      written: CourtsWritten
      yielded: YieldedLedger
      memory?: YieldedMemory
      logsDir?: string
      preview: boolean
      log: (m: string) => void
    },
  ) {}

  holders(start: NaiveDateTime, end: NaiveDateTime, date: NaiveDateTime): Holder[] {
    const { ledger, logsDir } = this.d
    const ctx: TakeBackContext = {
      patterns: this.d.patterns,
      levels: this.d.levels,
      robot: logsDir ? readRobotBookings(logsDir, date.formatDate(), this.d.written) : new Map(),
      ledger: ledger?.byOccurrence ?? null,
      refused: this.refused,
    }
    return holdersOf(this.d.items(), start, end, ctx)
  }

  /** Returns the sessions actually taken down (in a preview, the ones that would be). */
  async free(gap: PatternGap, date: NaiveDateTime, start: NaiveDateTime, end: NaiveDateTime, courts: readonly number[], needed: number, atLeast: number): Promise<Holder[]> {
    const { memory, yielded, preview, log } = this.d
    if (!memory) return [] // a session taken down and not remembered would be put straight back
    for (;;) {
      const plan = planTakeBack(this.holders(start, end, date), needed, courts, atLeast)
      if (!plan) return []
      if (preview) {
        for (const h of plan.cancel) this.tookKeys.add(this.keyOf(h))
        return plan.cancel
      }
      const why = `${gap.name} ${gap.date} ${gap.start_time} is protected and was short of courts`
      // Every session is checked live before ANY is cancelled, so one refusal costs nothing.
      const blocked = await this.firstRefusal(plan.cancel, why)
      if (blocked) {
        this.refused.add(blocked.occurrence_id)
        continue
      }
      const done: Holder[] = []
      for (const h of plan.cancel) {
        // Remembered BEFORE the cancel: one that lands but whose answer is lost was still ours.
        const key = this.keyOf(h)
        const before = yielded[key]
        yielded[key] = { occurrence_id: h.occurrence_id, for: why, end: h.end.formatHm() }
        memory.save(yielded)
        const outcome = await this.cancel(h, why, false)
        this.refused.add(h.occurrence_id)
        if (outcome !== 'done') {
          if (outcome === 'refused') {
            if (before) yielded[key] = before
            else delete yielded[key]
            memory.save(yielded)
          }
          break
        }
        this.tookKeys.add(key)
        done.push(h)
        log(`TOOK BACK ${h.courts.map((c) => `#${c}`).join(', ')} from ${h.name} ${gap.date} ${h.start.formatHm()} (nobody signed up): ${why}`)
      }
      return done
    }
  }

  private keyOf(h: Holder): string {
    const ymd = h.start.formatYmd()
    return h.slot ? yieldedKey(ymd, h.slot.start_time, h.slot.event_id, h.slot.name) : yieldedKey(ymd, h.start.formatHm(), h.event_id, h.name)
  }

  /** Did this run take this session down? */
  took(gap: PatternGap): boolean {
    return this.tookKeys.has(yieldedKey(NaiveDateTime.parseDate(gap.date).formatYmd(), gap.start_time, gap.event_id, gap.name))
  }

  private async firstRefusal(list: readonly Holder[], why: string): Promise<Holder | null> {
    for (const h of list) if ((await this.cancel(h, why, true)) !== 'done') return h
    return null
  }

  /** The service re-reads sign-ups live and refuses on any, or on a count it cannot read. */
  private async cancel(h: Holder, why: string, dryRun: boolean): Promise<'done' | 'refused' | 'unknown'> {
    // Only a refusal before anything was submitted proves the session is still there. `success: false`
    // can also mean Court Reserve took the cancel and the service could not confirm it.
    let outcome: 'refused' | 'unknown' = 'unknown'
    try {
      const res = (await this.cr.cancel({
        res_id: String(h.occurrence_id),
        event_id: String(h.raw_event_id ?? h.event_id),
        date: h.start.formatDate(),
        dry_run: dryRun,
        reason: why,
      })) as { success?: boolean; error?: string }
      if (res?.success === true) return 'done'
      this.d.log(`left ${h.name} ${h.start.formatDate()} ${h.start.formatHm()} alone: ${res?.error ?? 'Court Reserve did not confirm'}`)
    } catch (e) {
      if (/-> 4\d\d\b/.test(String(e))) outcome = 'refused'
      this.d.log(`left ${h.name} ${h.start.formatDate()} ${h.start.formatHm()} alone: ${e instanceof Error ? e.message : String(e)}`)
    }
    return outcome
  }
}

/** Did this run leave anything a human has to deal with? Drives the exit code. */
export function needsAttention(result: PatternGapsResult): boolean {
  if (!result.patternsLive) return true
  return result.gaps.some(
    (g) =>
      g.status === 'no_event' ||
      g.status === 'no_court' ||
      g.status === 'failed' ||
      g.status === 'duplicate' ||
      g.status === 'ledger_down',
  )
}
