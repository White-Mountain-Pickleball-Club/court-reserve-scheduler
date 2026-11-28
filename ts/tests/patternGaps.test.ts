/**
 * The question catch-up cannot answer: does every STANDING session exist?
 *
 * The case that produced this job, verbatim from 2026-10-13: Monday 10/19 reported **OK,
 * 19h of 26.4h** while the Co-ed Intermediate Structured Play that runs 5–7pm was not on
 * the calendar at all. A sweep of the fortnight found 21 missing sessions and 5 on fewer
 * courts than their pattern asks for — with every day reported fine.
 */
import { describe, it, expect } from 'vitest'
import {
  clockToAmPm,
  foldName,
  horizonDates,
  isSession,
  ledgerKey,
  matchesPattern,
  needsAttention,
  recordSeen,
  runPatternGaps,
  capFor,
  scanPatternGaps,
  type PatternGapsResult,
  type SeenLedger,
} from '../src/jobs/patternGaps'
import { loadParticipantLimits } from '../src/capacity'
import { NaiveDateTime } from '../src/datetime'
import type { CourtsWritten } from '../src/personWins'
import type { FixedEvent } from '../src/policy'
import type { ScheduleItem } from '../src/cr/types'

const MON = NaiveDateTime.parseDate('10/19/2026') // a Monday
const dates = [MON]

const intermediate: FixedEvent = {
  name: 'Co-ed Intermediate Structured Play',
  event_id: 2316716,
  day_of_week: 'Monday',
  start_time: '17:00',
  end_time: '19:00',
  courts: 2,
}

const item = (over: Partial<ScheduleItem>): ScheduleItem => ({
  Id: 1,
  EventId: 2316716,
  EventName: 'Co-ed Intermediate Structured Play',
  StartDateTime: '2026-10-19T17:00:00',
  EndDateTime: '2026-10-19T19:00:00',
  Courts: 'Court #2, Court #3',
  ...over,
})

describe('scanPatternGaps', () => {
  it('says nothing when the session is there on all its courts', () => {
    expect(scanPatternGaps([intermediate], [item({})], dates)).toEqual([])
  })

  it('catches the session that is simply not there — the 10/19 case', () => {
    // A day that LOOKS healthy: four other things booked, none of them this.
    const elsewhere = [
      item({ Id: 9, EventId: 1, EventName: 'Co-ed Intermediate Open Play', StartDateTime: '2026-10-19T16:00:00', EndDateTime: '2026-10-19T18:00:00', Courts: 'Court #1' }),
    ]
    const gaps = scanPatternGaps([intermediate], elsewhere, dates)
    expect(gaps).toHaveLength(1)
    expect(gaps[0]).toMatchObject({
      date: '10/19/2026', name: 'Co-ed Intermediate Structured Play',
      wants_courts: 2, has_courts: 0, status: 'no_court',
    })
  })

  // ── A court taken back by hand stays taken back (D-0234) ──────────────────
  // Ron, 2026-10-28: "during the week I may delete an event that is set to recurring
  // because I need the court -- we should not try and fix the missing recurring event."
  // This job used to filter cancellations out and book the hole straight back, so a court
  // reclaimed by hand lasted until the next sweep.
  it('a cancelled occurrence is withdrawn, not missing — nothing is reported and nothing books', () => {
    const cancelled = item({ EventName: 'Co-ed Intermediate Structured Play (Cancelled)' })
    expect(scanPatternGaps([intermediate], [cancelled], dates)).toEqual([])
  })

  it('withdrawn beats SHORT of courts, so a cancelled one-court copy is not widened either', () => {
    const cancelled = item({ EventName: 'Cancelled - Co-ed Intermediate Structured Play', Courts: 'Court #4' })
    expect(scanPatternGaps([intermediate], [cancelled], dates)).toEqual([])
  })

  it('a cancellation at ANOTHER hour does not silence the real gap', () => {
    const elsewhere = item({
      EventName: 'Co-ed Intermediate Structured Play (Cancelled)',
      StartDateTime: '2026-10-19T09:00:00', EndDateTime: '2026-10-19T11:00:00',
    })
    const gaps = scanPatternGaps([intermediate], [elsewhere], dates)
    expect(gaps).toHaveLength(1)
    expect(gaps[0]).toMatchObject({ status: 'no_court', has_courts: 0 })
  })

  it('a cancellation of a DIFFERENT session does not silence this one', () => {
    const other = item({ Id: 7, EventId: 1, EventName: 'Co-ed Intermediate Open Play (Cancelled)' })
    const gaps = scanPatternGaps([intermediate], [other], dates)
    expect(gaps).toHaveLength(1)
    expect(gaps[0]).toMatchObject({ status: 'no_court' })
  })

  it('a LIVE occurrence beside a cancelled one is still judged on its courts', () => {
    const live = item({ Courts: 'Court #2, Court #3' })
    const cancelled = item({ Id: 8, EventName: 'Co-ed Intermediate Structured Play (Cancelled)' })
    expect(scanPatternGaps([intermediate], [live, cancelled], dates)).toEqual([])
  })

  // ── A session MOVED on the same day is not missing (D-0249) ───────────────
  // Ron, 2026-10-28: "Make it so that moves of an event on the same day count -- so its
  // not recreated during the sweep." A Court Reserve move edits the occurrence in place
  // and leaves nothing at the old hour, so the cancellation rule above cannot see it.
  // Measured live: Mens Advanced Plus booked 10/29 17:00 on courts 1+2, moved to 16:00 on
  // 3+4, and the next sweep reported 17:00 missing.
  it('a session moved to another hour the same day is not missing — nothing books', () => {
    const moved = item({ StartDateTime: '2026-10-19T16:00:00', EndDateTime: '2026-10-19T18:00:00' })
    expect(scanPatternGaps([intermediate], [moved], dates)).toEqual([])
  })

  it('a move onto FEWER courts is still a move — his choice, not a shortage to widen', () => {
    const moved = item({ StartDateTime: '2026-10-19T16:00:00', EndDateTime: '2026-10-19T18:00:00', Courts: 'Court #4' })
    expect(scanPatternGaps([intermediate], [moved], dates)).toEqual([])
  })

  it('the same session on ANOTHER day does not silence this day', () => {
    const elsewhere = item({ StartDateTime: '2026-10-20T16:00:00', EndDateTime: '2026-10-20T18:00:00' })
    const gaps = scanPatternGaps([intermediate], [elsewhere], dates)
    expect(gaps).toHaveLength(1)
    expect(gaps[0]).toMatchObject({ status: 'no_court', has_courts: 0 })
  })

  it('two sittings of one session in a day: the present one does not silence the absent one', () => {
    const early: FixedEvent = { ...intermediate, start_time: '09:00', end_time: '11:00' }
    const late = intermediate // 17:00
    // Only the 09:00 sitting is on the calendar, at its OWN hour — so 17:00 is genuinely missing.
    const onlyEarly = item({ StartDateTime: '2026-10-19T09:00:00', EndDateTime: '2026-10-19T11:00:00' })
    const gaps = scanPatternGaps([early, late], [onlyEarly], dates)
    expect(gaps).toHaveLength(1)
    expect(gaps[0]).toMatchObject({ start_time: '17:00', status: 'no_court' })
  })

  it('catches the session that is there on too few courts', () => {
    const gaps = scanPatternGaps([intermediate], [item({ Courts: 'Court #4' })], dates)
    expect(gaps).toHaveLength(1)
    expect(gaps[0]).toMatchObject({ has_courts: 1, wants_courts: 2 })
  })

  it('a pattern with no Court Reserve event is a DIFFERENT problem and says so', () => {
    const orphan: FixedEvent = { ...intermediate, event_id: undefined, name: 'Co-Ed 3.25-3.5 Level Play' }
    const gaps = scanPatternGaps([orphan], [], dates)
    expect(gaps[0].status).toBe('no_event')
  })

  it('only looks at the weekday the pattern runs on', () => {
    const tue = [NaiveDateTime.parseDate('10/20/2026')]
    expect(scanPatternGaps([intermediate], [], tue)).toEqual([])
  })

  it('matches a session at the same start whose title is spelled differently', () => {
    // The two sides are written by different hands: the club's name for the slot and
    // Court Reserve's own title. A double space cost real time before this.
    const spelled = item({ EventName: '  Co-ed  Intermediate Structured Play ' })
    expect(scanPatternGaps([intermediate], [spelled], dates)).toEqual([])
  })

  it('does NOT match a different session at the same hour', () => {
    const other = item({ EventId: 1135589, EventName: 'Co-Ed Advanced Structured Play' })
    const gaps = scanPatternGaps([intermediate], [other], dates)
    expect(gaps).toHaveLength(1)
    expect(gaps[0].has_courts).toBe(0)
  })

  it('does not count a court the club does not have', () => {
    const gaps = scanPatternGaps([intermediate], [item({ Courts: 'Court #2, Pickleball-Court #9' })], dates)
    expect(gaps[0].has_courts).toBe(1)
  })
})

describe('a clinic slot is a window the clinic rota fills, not a standing session', () => {
  const slot: FixedEvent = {
    name: 'Third Shot Academy Clinic',
    day_of_week: intermediate.day_of_week,
    start_time: intermediate.start_time,
    end_time: intermediate.end_time,
    courts: 1,
    kind: 'clinic_slot',
  }

  it('is never a gap, on an empty calendar, and does not make the run need attention', () => {
    const gaps = scanPatternGaps([slot], [], dates)
    expect(gaps).toEqual([])
    expect(needsAttention({ gaps, patternsLive: true, patternsSource: 'live', daysScanned: 1 })).toBe(false)
  })

  it('an ordinary row with no event is still reported — the marker decides, not the name', () => {
    const gaps = scanPatternGaps([{ ...slot, kind: null }], [], dates)
    expect(gaps).toHaveLength(1)
    expect(gaps[0].status).toBe('no_event')
  })
})

describe('the rules the gaps are judged by', () => {
  it('takes the cap from the courts the session got, not from its stored number', () => {
    // Ron, 2026-10-13: "we can't have 13 people on one court. The max would be 5."
    // Ron, 2026-11-13, the whole table: 5 / 10 / 14 / 18 for 1 / 2 / 3 / 4 courts.
    expect(capFor(1)).toBe(5)
    expect(capFor(2)).toBe(10)
    expect(capFor(3)).toBe(14)
    expect(capFor(4)).toBe(18)
  })

  it('ignores whatever cap the pattern row happens to carry', () => {
    // The stored number is what used to make the same pair of courts read as 4, 5, 8
    // or 10 depending on which code path last wrote it. It is no longer consulted.
    const limits = loadParticipantLimits()
    expect(capFor(2, limits)).toBe(10)
    expect(intermediate.max_participants).toBeUndefined()
  })

  it('writes the clock the way Court Reserve\'s forms take it', () => {
    expect(clockToAmPm('17:00')).toBe('5:00 PM')
    expect(clockToAmPm('09:30')).toBe('9:30 AM')
    expect(clockToAmPm('00:15')).toBe('12:15 AM')
    expect(clockToAmPm('12:00')).toBe('12:00 PM')
  })

  it('folds a name past punctuation, case and spacing', () => {
    expect(foldName('Co-Ed  3.25-3.5 Level Play ')).toBe('coed32535levelplay')
    expect(matchesPattern(undefined, 'anything')).toBe(false)
    expect(matchesPattern('Intro to Pickleball ', 'Intro to Pickleball')).toBe(true)
  })

  it('walks the whole horizon from today', () => {
    const d = horizonDates(MON, 14)
    expect(d).toHaveLength(14)
    expect(d[0].formatDate()).toBe('10/19/2026')
    expect(d[13].formatDate()).toBe('11/1/2026') // across a month boundary
  })
})

describe('needsAttention — what makes the run exit non-zero', () => {
  const base = (gaps: PatternGapsResult['gaps']): PatternGapsResult => ({
    gaps, patternsLive: true, patternsSource: 'live', daysScanned: 14,
  })
  const gap = (status: string) =>
    ({ date: '10/19/2026', day_of_week: 'Monday', start_time: '17:00', end_time: '19:00',
       name: 'x', wants_courts: 2, has_courts: 0, status } as PatternGapsResult['gaps'][number])

  it('is quiet when everything it found got fixed', () => {
    expect(needsAttention(base([gap('booked'), gap('widened')]))).toBe(false)
  })

  it('fires on anything a human has to deal with', () => {
    for (const s of ['no_event', 'no_court', 'failed']) {
      expect(needsAttention(base([gap(s)])), s).toBe(true)
    }
  })

  it('fires when the standing patterns were not read live, whatever the gaps say', () => {
    // A cached or seeded pattern set could book a session the club retired, so the run
    // books nothing and must not pass silently.
    expect(needsAttention({ ...base([]), patternsLive: false, patternsSource: 'cache' })).toBe(true)
  })
})

/**
 * Ron, 2026-11-12: "the 'missing' events are re-added. However, they aren't missing -- I've
 * either deleted them or altered them (moved them to 1 court instead of 2)". Measured on the
 * live calendar that day (daemon D-0315).
 */
describe('a session a person renamed, removed or narrowed is left alone (D-0315)', () => {
  // The live case: event 2316716 retitled in Court Reserve, the standing row still on the old name.
  const renamed = item({ EventName: 'Co-Ed Advanced Intermediate Structured Play', Courts: 'Court #1, Court #2' })

  it('the old name alone no longer matches — which is what booked a second copy every morning', () => {
    expect(matchesPattern(renamed.EventName, intermediate.name)).toBe(false)
  })

  it('recognises a renamed session by its Court Reserve event', () => {
    expect(isSession(renamed, intermediate)).toBe(true)
    expect(scanPatternGaps([intermediate], [renamed], dates)).toEqual([])
  })

  it('still recognises a session by name when the event differs or the row has none', () => {
    expect(isSession(item({ EventId: 99 }), intermediate)).toBe(true)
    expect(isSession(item({}), { name: intermediate.name, event_id: undefined })).toBe(true)
    expect(isSession(item({ EventId: 99, EventName: 'Intro to Pickleball' }), intermediate)).toBe(false)
  })

  it('a renamed session moved to another hour the same day is still a move, not a hole', () => {
    const moved = { ...renamed, StartDateTime: '2026-10-19T16:00:00', EndDateTime: '2026-10-19T18:00:00' }
    expect(scanPatternGaps([intermediate], [moved], dates)).toEqual([])
  })

  it('a session never seen is still booked — the 10/19 case is not weakened', () => {
    expect(scanPatternGaps([intermediate], [], dates, undefined, {})).toHaveLength(1)
  })

  it('seen on an earlier run and gone now: a person deleted it, no gap', () => {
    const ledger = recordSeen({}, [intermediate], [item({})], dates)
    expect(ledger[ledgerKey(intermediate, MON)]).toEqual({ seen: true, whole: true })
    expect(scanPatternGaps([intermediate], [], dates, undefined, ledger)).toEqual([])
  })

  it('on both courts on an earlier run and on one now: a person narrowed it, not widened back', () => {
    const ledger = recordSeen({}, [intermediate], [item({})], dates)
    const narrowed = [item({ Courts: 'Court #2' })]
    expect(scanPatternGaps([intermediate], narrowed, dates, undefined, ledger)).toEqual([])
  })

  it('booked short by the system and never whole: still widened', () => {
    const short = [item({ Courts: 'Court #2' })]
    const ledger = recordSeen({}, [intermediate], short, dates)
    expect(ledger[ledgerKey(intermediate, MON)]).toEqual({ seen: true, whole: false })
    const gaps = scanPatternGaps([intermediate], short, dates, undefined, ledger)
    expect(gaps).toHaveLength(1)
    expect(gaps[0]).toMatchObject({ wants_courts: 2, has_courts: 1 })
  })

  it('a deleted session on one date silences nothing on another', () => {
    const next = NaiveDateTime.parseDate('10/26/2026')
    const ledger = recordSeen({}, [intermediate], [item({})], [MON, next])
    const gaps = scanPatternGaps([intermediate], [], [MON, next], undefined, ledger)
    expect(gaps.map((g) => g.date)).toEqual(['10/26/2026'])
  })

  it('a duplicate is still reported even when the slot was seen whole', () => {
    const ledger = recordSeen({}, [intermediate], [item({})], dates)
    const twice = [item({}), item({ Id: 2, Courts: 'Court #4' })]
    expect(scanPatternGaps([intermediate], twice, dates, undefined, ledger)[0]).toMatchObject({ status: 'duplicate' })
  })

  it('two copies never count as whole, so a duplicate cannot teach the memory anything', () => {
    const twice = [item({ Courts: 'Court #2' }), item({ Id: 2, Courts: 'Court #3' })]
    expect(recordSeen({}, [intermediate], twice, dates)[ledgerKey(intermediate, MON)]).toEqual({ seen: true, whole: false })
  })

  it('a cancelled copy is not "seen"', () => {
    const cancelled = [item({ ReservationType: 'Cancelled' } as Partial<ScheduleItem>)]
    expect(recordSeen({}, [intermediate], cancelled, dates)).toEqual({})
  })

  it('forgets dates that have passed', () => {
    const ledger = recordSeen({}, [intermediate], [item({})], dates)
    const later = [NaiveDateTime.parseDate('10/26/2026')]
    expect(Object.keys(recordSeen(ledger, [intermediate], [], later))).toEqual([])
  })

  describe('the whole job', () => {
    const memoryOf = (initial: SeenLedger | null) => {
      let held = initial
      return { load: () => held, save: (l: SeenLedger) => { held = l }, get: () => held }
    }
    const run = async (schedules: ScheduleItem[][], memory: ReturnType<typeof memoryOf>) => {
      const booked: unknown[] = []
      const widened: unknown[] = []
      let read = 0
      const cr = {
        fixedEvents: async () => [intermediate],
        schedule: async () => schedules[Math.min(read++, schedules.length - 1)],
        standingLedger: async () => ({ items: [], ledger_started_on: '2020-01-01' }),
        recordStandingBooking: async () => ({}),
        book: async (r: unknown) => { booked.push(r); return { success: true } },
        setCourts: async (r: unknown) => { widened.push(r); return { success: true } },
      } as never
      const result = await runPatternGaps(
        cr,
        { rest: { postEmbed: async () => 'm1' } as never, policy: { fixed_events: { events: [] } } as never, memory },
        { fix: true, horizonDays: 4, today: MON.addHours(-72) },
      )
      return { booked, widened, result }
    }

    // The job used to call `resolveFixedEvents` with no `log`, so every line the reader
    // writes — the retired-row skip, and now the other-place skip (D-0323) — went to a
    // no-op logger and never reached this job's own log. Proven here through the real
    // job, not by reading the call site.
    it("carries the reader's own log lines into the job's log", async () => {
      const lines: string[] = []
      const concord: FixedEvent = { ...intermediate, name: 'Concord Clinic', place: 'concord' }
      const cr = {
        fixedEvents: async () => [intermediate, concord],
        schedule: async () => [item({})],
        book: async () => ({ success: true }),
        setCourts: async () => ({ success: true }),
      } as never
      await runPatternGaps(
        cr,
        {
          rest: { postEmbed: async () => 'm1' } as never,
          policy: { fixed_events: { events: [] } } as never,
          log: (m: string) => void lines.push(m),
        },
        { fix: false, horizonDays: 1, today: MON },
      )
      const placeLines = lines.filter((l) => l.includes('another place'))
      expect(placeLines).toHaveLength(1)
      expect(placeLines[0]).toContain('Concord Clinic')
    })

    it('first run with no memory records the calendar and books NOTHING', async () => {
      const memory = memoryOf(null)
      const { booked, result } = await run([[]], memory)
      expect(booked).toEqual([])
      expect(result.baseline).toBe(true)
      expect(memory.get()![ledgerKey(intermediate, MON)]).toEqual({ seen: true, whole: true })
    })

    it('books a session it has never seen, and remembers it only from the re-read', async () => {
      const memory = memoryOf({})
      const { booked } = await run([[], [item({})]], memory)
      expect(booked).toHaveLength(1)
      expect(memory.get()![ledgerKey(intermediate, MON)]).toEqual({ seen: true, whole: true })
      // Next morning it has been deleted by hand: nothing is booked.
      expect((await run([[]], memory)).booked).toEqual([])
    })

    it('a booking that never landed is NOT remembered, so it is tried again', async () => {
      const memory = memoryOf({})
      await run([[], []], memory)
      expect(memory.get()).toEqual({})
      expect((await run([[], []], memory)).booked).toHaveLength(1)
    })

    it('sees a date the day BEFORE it can repair it, so an edit made in between is kept', async () => {
      // Monday's run repairs Monday only (horizon 1) but looks at Tuesday too.
      const tue: FixedEvent = { ...intermediate, day_of_week: 'Tuesday' }
      const onTue = item({ StartDateTime: '2026-10-20T17:00:00', EndDateTime: '2026-10-20T19:00:00' })
      let held: SeenLedger | null = {}
      const memory = { load: () => held, save: (l: SeenLedger) => { held = l } }
      const mk = (items: ScheduleItem[], booked: unknown[]) => ({
        fixedEvents: async () => [tue],
        schedule: async () => items,
        standingLedger: async () => ({ items: [], ledger_started_on: '2020-01-01' }),
        recordStandingBooking: async () => ({}),
        book: async (r: unknown) => { booked.push(r); return { success: true } },
      }) as never
      const deps = { rest: { postEmbed: async () => 'm1' } as never, policy: { fixed_events: { events: [] } } as never, memory }
      await runPatternGaps(mk([onTue], []), deps, { fix: true, horizonDays: 1, today: MON })
      expect(held![ledgerKey(tue, NaiveDateTime.parseDate('10/20/2026'))]).toEqual({ seen: true, whole: true })
      // Deleted by hand overnight; Tuesday's run leaves it deleted.
      const booked: unknown[] = []
      await runPatternGaps(mk([], booked), deps, { fix: true, horizonDays: 1, today: NaiveDateTime.parseDate('10/20/2026') })
      expect(booked).toEqual([])
    })

    it('leaves a narrowed session on its one court', async () => {
      const memory = memoryOf({ [ledgerKey(intermediate, MON)]: { seen: true, whole: true } })
      const { widened, booked } = await run([[item({ Courts: 'Court #2' })]], memory)
      expect(widened).toEqual([])
      expect(booked).toEqual([])
    })
  })
})

describe('a widen leaves courts a person changed after the sweep (D-0354 rule 3)', () => {
  it('widens once, then leaves the person\'s courts alone', async () => {
    let written: CourtsWritten = {}
    let seen: SeenLedger | null = {}
    const widened: unknown[] = []
    let calendar: ScheduleItem[] = [item({ Courts: 'Court #2' })]
    const cr = {
      fixedEvents: async () => [intermediate],
      schedule: async () => calendar,
      standingLedger: async () => ({ items: [], ledger_started_on: '2020-01-01' }),
      recordStandingBooking: async () => ({}),
      book: async () => ({ success: true }),
      setCourts: async (r: unknown) => (widened.push(r), { success: true }),
    } as never
    const lines: string[] = []
    const sweep = () =>
      runPatternGaps(
        cr,
        {
          rest: { postEmbed: async () => 'm1' } as never,
          policy: { fixed_events: { events: [] } } as never,
          memory: { load: () => seen, save: (l: SeenLedger) => void (seen = l) },
          courtsWritten: { load: () => written, save: (l: CourtsWritten) => void (written = l) },
          log: (m: string) => void lines.push(m),
        },
        { fix: true, horizonDays: 4, today: MON.addHours(-72) },
      )
    const first = await sweep()
    expect(widened).toHaveLength(1)
    expect(first.gaps[0].status).toBe('widened')
    expect(Object.keys(written)).toEqual(['pattern-gaps|1'])

    // A person moves it to a different court; the sweep must not widen it again.
    calendar = [item({ Courts: 'Court #4' })]
    const second = await sweep()
    expect(widened).toHaveLength(1)
    expect(second.gaps[0].status).toBe('courts_changed')
    expect(lines.some((l) => l.includes('left') && l.includes('Co-ed Intermediate Structured Play') && l.includes('now #4'))).toBe(true)
  })
})
