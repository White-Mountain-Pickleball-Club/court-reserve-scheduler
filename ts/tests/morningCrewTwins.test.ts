import { describe, it, expect } from 'vitest'
import { loadPolicy, type FixedEvent, type Policy } from '../src/policy'
import { recommend, type ScheduleItem } from '../src/recommender'
import {
  mixedMorningCrewSeries,
  morningTwins,
  parentEventId,
  routeEvent,
  routeEventId,
} from '../src/windowRules'
import { routeBookParams, moveCrossesMorningWindow } from '../src/discord/listener'
import { executeMove } from '../src/discord/execute'
import { buildCtx, analyseDay, planChanges } from '../src/jobs/fixImbalance'
import { buildWaitlistCtx } from '../src/jobs/checkWaitlists'
import { runPatternGaps, type SeenLedger } from '../src/jobs/patternGaps'
import { NaiveDateTime, to24h } from '../src/datetime'

/**
 * Ron, 2026-12-01, on open play events that mix Morning Crew's free window with other
 * sessions: "Split them". A session whose START is Mon–Thu 08:00–11:59 is booked on the
 * level's morning twin; every other session stays on the parent; no twin → today's
 * behaviour. One rule (`routeEventId`), every booking path calling it.
 */

const INTERMEDIATE = 1931656
const INT_TWIN = 9_000_001
const UNLEASHED = 2337796
const UNLEASHED_TWIN = 9_000_002
const noPop = new Map()

/** The live policy with a twin declared for Intermediate and for Open Play Unleashed. */
function withTwins(events: FixedEvent[] = [], base: Policy = loadPolicy()): Policy {
  const approved = JSON.parse(JSON.stringify(base.approved_events)) as Record<string, Record<string, unknown>>
  approved[String(INTERMEDIATE)].morning_event_id = INT_TWIN
  return {
    ...base,
    approved_events: approved,
    morning_crew_twins: { events: { [UNLEASHED]: { name: 'Open Play Unleashed', morning_event_id: UNLEASHED_TWIN } } },
    fixed_events: { events },
  }
}
const noTwins = (events: FixedEvent[] = []): Policy => {
  const base = loadPolicy()
  const approved = JSON.parse(JSON.stringify(base.approved_events)) as Record<string, Record<string, unknown>>
  for (const cfg of Object.values(approved)) delete cfg.morning_event_id
  return { ...base, approved_events: approved, morning_crew_twins: undefined, fixed_events: { events } }
}

const intRow = (day: string, start: string, end: string): FixedEvent => ({
  name: 'Co-ed Intermediate Open Play',
  day_of_week: day,
  start_time: start,
  end_time: end,
  courts: 1,
  level: 'Intermediate',
})

function occ(eventId: number, ymd: string, start: string, end: string, court: number, id = 1): ScheduleItem {
  return {
    Id: id,
    EventId: eventId,
    EventName: 'x',
    StartDateTime: `${ymd}T${start}:00`,
    EndDateTime: `${ymd}T${end}:00`,
    Courts: `Pickleball-Court #${court}`,
  }
}

const MON = '12/7/2026'
const MON_YMD = '2026-12-07'
const TUE = '12/8/2026'

describe('the one routing rule', () => {
  const p = withTwins()

  it('start time decides: Mon 09:00 and 11:00 go to the twin, 12:00+ and Friday to the parent', () => {
    expect(routeEventId(p, INTERMEDIATE, 'Monday', '09:00')).toBe(INT_TWIN)
    expect(routeEventId(p, INTERMEDIATE, 'Monday', '11:00')).toBe(INT_TWIN)
    expect(routeEventId(p, INTERMEDIATE, 'Thursday', '11:59')).toBe(INT_TWIN)
    expect(routeEventId(p, INTERMEDIATE, 'Monday', '13:00')).toBe(INTERMEDIATE)
    expect(routeEventId(p, INTERMEDIATE, 'Friday', '09:00')).toBe(INTERMEDIATE)
  })

  it('a twin id routes back to its parent outside the window, and reads as its parent', () => {
    expect(routeEventId(p, INT_TWIN, 'Monday', '13:00')).toBe(INTERMEDIATE)
    expect(parentEventId(p, INT_TWIN)).toBe(INTERMEDIATE)
    expect(parentEventId(p, INTERMEDIATE)).toBe(INTERMEDIATE)
  })

  it('names the twin "<parent> — Morning"', () => {
    expect(routeEvent(p, INTERMEDIATE, 'Co-ed Intermediate Open Play', 'Monday', '09:00')).toEqual({
      event_id: INT_TWIN,
      event_name: 'Co-ed Intermediate Open Play — Morning',
    })
  })

  it('a level with no twin is untouched; the live policy splits the five mixed families (2026-12-09)', () => {
    expect(routeEventId(p, 1633147, 'Monday', '09:00')).toBe(1633147)
    expect([...morningTwins(loadPolicy()).keys()].sort()).toEqual([1672774, 1717131, 1717147, 1931656, 2337796])
  })

  it('a non-approved parent (Open Play Unleashed) routes through the same rule', () => {
    expect(routeEventId(p, UNLEASHED, 'Tuesday', '08:00')).toBe(UNLEASHED_TWIN)
    expect(routeEventId(p, UNLEASHED, 'Friday', '16:00')).toBe(UNLEASHED)
  })
})

describe('recommender (Pass 0 and Pass 1/2)', () => {
  it('a level with a twin books Mon 09:00 on the twin and Mon 13:00 on the parent', () => {
    const p = withTwins([intRow('Monday', '09:00', '11:00'), intRow('Monday', '13:00', '15:00')])
    const { recommendations } = recommend([], MON, p, { popularity: noPop })
    const ints = recommendations.filter((r) => r.level === 'Intermediate')
    const at = (hm: string) => ints.find((r) => r.start.formatHm() === hm)
    expect(at('09:00')?.event_id).toBe(INT_TWIN)
    expect(at('09:00')?.event_name).toBe('Co-ed Intermediate Open Play — Morning')
    expect(at('13:00')?.event_id).toBe(INTERMEDIATE)
  })

  it('an 11:00–13:00 session is inside the window', () => {
    const { recommendations } = recommend([], TUE, withTwins([intRow('Tuesday', '11:00', '13:00')]), { popularity: noPop })
    expect(recommendations.find((r) => r.start.formatHm() === '11:00' && r.level === 'Intermediate')?.event_id).toBe(INT_TWIN)
  })

  it('a pattern row pinned to the parent id (how Open Play Unleashed is booked) routes too', () => {
    const row: FixedEvent = {
      name: 'Open Play Unleashed', event_id: UNLEASHED, day_of_week: 'Monday',
      start_time: '08:00', end_time: '10:00', courts: 1,
    }
    const { recommendations } = recommend([], MON, withTwins([row]), { popularity: noPop })
    expect(recommendations.find((r) => r.start.formatHm() === '08:00')?.event_id).toBe(UNLEASHED_TWIN)
  })

  it('every Pass 1/2 Intermediate session is on the side of the window its start puts it', () => {
    const p = withTwins()
    const { recommendations } = recommend([], MON, p, { popularity: noPop })
    expect(recommendations.some((x) => x.level === 'Intermediate')).toBe(true)
    for (const r of recommendations.filter((x) => x.level === 'Intermediate')) {
      expect(r.event_id).toBe(r.start.hour < 12 ? INT_TWIN : INTERMEDIATE)
    }
  })

  it('a morning session already on the PARENT counts: nothing is booked again on the twin', () => {
    const existing = [occ(INTERMEDIATE, MON_YMD, '09:00', '11:00', 1)]
    const { recommendations, stats } = recommend(existing, MON, withTwins([intRow('Monday', '09:00', '11:00')]), { popularity: noPop })
    expect(recommendations.filter((r) => r.event_id === INT_TWIN && r.start.formatHm() === '09:00')).toEqual([])
    expect(stats.skipped_fixed_events.map((s) => s.reason)).toContain('min_gap')
  })

  it('a session on the twin keeps the level\'s min gap and daily limit across the pair', () => {
    const existing = [occ(INT_TWIN, MON_YMD, '09:00', '11:00', 1)]
    const { recommendations } = recommend(existing, MON, withTwins(), { popularity: noPop })
    const ints = recommendations.filter((r) => r.level === 'Intermediate')
    // 2-hour gap from an 11:00 end: nothing of the family starts before 13:00.
    expect(ints.filter((r) => r.start.hour < 13)).toEqual([])
    // At most 2 a day across parent + twin: the twin one already used one.
    expect(ints.length).toBeLessThanOrEqual(1)
  })

  it('a level with no morning_event_id books exactly as it does today', () => {
    const existing = [occ(1633147, MON_YMD, '15:00', '17:00', 2)]
    const before = recommend(existing, MON, noTwins(), { popularity: noPop }).recommendations
    const after = recommend(existing, MON, withTwins(), { popularity: noPop }).recommendations
    const shape = (rs: typeof before) =>
      rs.filter((r) => r.level !== 'Intermediate').map((r) => `${r.event_id}|${r.start.formatHm()}|${r.court_num}`)
    expect(shape(after)).toEqual(shape(before))
  })
})

describe('!book', () => {
  const base = { event_id: INTERMEDIATE, event_name: 'Co-ed Intermediate Open Play', date: MON, end_time: '', error: null } as never

  it('a 9 AM Monday booking is previewed and booked on the twin; 1 PM stays on the parent', () => {
    const am = routeBookParams(withTwins(), { ...(base as object), start_time: '9:00 AM' } as never)
    expect(am.event_id).toBe(INT_TWIN)
    expect(am.event_name).toBe('Co-ed Intermediate Open Play — Morning')
    const pm = routeBookParams(withTwins(), { ...(base as object), start_time: '1:00 PM' } as never)
    expect(pm.event_id).toBe(INTERMEDIATE)
  })

  it('no twin: unchanged', () => {
    const am = routeBookParams(noTwins(), { ...(base as object), start_time: '9:00 AM' } as never)
    expect(am.event_id).toBe(INTERMEDIATE)
  })
})

describe('!move', () => {
  const move = (from: string, to: string) =>
    ({
      event_id: INTERMEDIATE, event_name: 'Co-ed Intermediate Open Play', date: MON,
      current_start_time: from, new_start_time: to, new_end_time: '', error: null,
    }) as never

  it('refuses a move across the window on a split level; allows one within a side', () => {
    expect(moveCrossesMorningWindow(withTwins(), move('9:00 AM', '1:00 PM'))).toMatch(/Not moved/)
    expect(moveCrossesMorningWindow(withTwins(), move('9:00 AM', '11:00 AM'))).toBeNull()
    expect(moveCrossesMorningWindow(withTwins(), move('1:00 PM', '3:00 PM'))).toBeNull()
  })

  it('no twin: any move is allowed, as today', () => {
    expect(moveCrossesMorningWindow(noTwins(), move('9:00 AM', '1:00 PM'))).toBeNull()
  })

  it('finds a session sitting on the twin and moves it on the twin', async () => {
    const moves: Array<{ event_id: string; occurrence_id: string }> = []
    const cr = {
      schedule: async () => [{ Id: 555, EventId: INT_TWIN, StartDateTime: `${MON_YMD}T09:00:00` }],
      move: async (r: { event_id: string; occurrence_id: string }) => { moves.push(r); return { success: true } },
    }
    const rest = { postEmbed: async () => 'm', postMessage: async () => 'm' }
    await executeMove(
      { rest, cr, state: {}, saveState: () => {}, clearPending: () => {}, policy: withTwins() } as never,
      { ...(move('9:00 AM', '10:00 AM') as object), new_end_time: '12:00 PM', new_court_id: null, new_court_num: null } as never,
    )
    expect(moves).toHaveLength(1)
    expect(moves[0]).toMatchObject({ event_id: String(INT_TWIN), occurrence_id: '555' })
  })
})

describe('waitlist expansion', () => {
  it('scans the twin, under its own name', () => {
    const ctx = buildWaitlistCtx(withTwins())
    expect(ctx.approved[String(INT_TWIN)]?.name).toBe('Co-ed Intermediate Open Play — Morning')
    expect(ctx.approved[String(INT_TWIN)]?.level).toBe('Intermediate')
    expect(buildWaitlistCtx(noTwins()).approved[String(INT_TWIN)]).toBeUndefined()
  })
})

describe('fix-imbalance', () => {
  it('counts a twin session as Intermediate, and books its top-up on the side the start puts it', () => {
    const p = withTwins()
    const ctx = buildCtx(p)
    const day = analyseDay(ctx, MON, [occ(INT_TWIN, MON_YMD, '09:00', '11:00', 1)])
    expect(day.int_events).toHaveLength(1)
    const books = planChanges(ctx, [day]).filter((c) => c.action === 'book')
    expect(books.length).toBeGreaterThan(0)
    for (const b of books) {
      if (b.action !== 'book') continue
      const hour = Number(to24h(b.start_time).slice(0, 2))
      expect(b.event_id).toBe(hour < 12 ? INT_TWIN : INTERMEDIATE)
    }
  })

  it('an AI pairing at 9 AM on a weekday books the Intermediate twin', () => {
    const p = withTwins()
    const ctx = buildCtx(p)
    const day = analyseDay(ctx, MON, [occ(ctx.aiEventId, MON_YMD, '09:00', '11:00', 3)])
    const books = planChanges(ctx, [day]).filter((c) => c.action === 'book')
    expect(books.some((c) => c.action === 'book' && c.start_time === '9:00 AM' && c.event_id === INT_TWIN)).toBe(true)
  })
})

describe('8:45 standing-session sweep', () => {
  const unleashedMon: FixedEvent = {
    name: 'Open Play Unleashed', event_id: UNLEASHED, day_of_week: 'Monday',
    start_time: '08:00', end_time: '10:00', courts: 1, place: 'lincoln',
  }
  const monday = NaiveDateTime.parseDate(MON)
  const run = async (schedule: ScheduleItem[]) => {
    const booked: Array<{ event_id: string }> = []
    let held: SeenLedger | null = {}
    const cr = {
      fixedEvents: async () => [unleashedMon],
      schedule: async () => schedule,
      standingLedger: async () => ({ items: [], ledger_started_on: '2020-01-01' }),
      recordStandingBooking: async () => ({}),
      book: async (r: { event_id: string }) => { booked.push(r); return { success: true } },
      setCourts: async () => ({ success: true }),
    } as never
    await runPatternGaps(
      cr,
      {
        rest: { postEmbed: async () => 'm1' } as never,
        policy: withTwins(),
        memory: { load: () => held, save: (l: SeenLedger) => { held = l } },
      },
      { fix: true, horizonDays: 4, today: monday.addHours(-72) },
    )
    return booked
  }

  it('books a missing in-window session on the twin', async () => {
    const booked = await run([])
    expect(booked.map((b) => b.event_id)).toContain(String(UNLEASHED_TWIN))
    expect(booked.map((b) => b.event_id)).not.toContain(String(UNLEASHED))
  })

  it('a session already on the parent (booked before the split) is present, not missing', async () => {
    expect(await run([occ(UNLEASHED, MON_YMD, '08:00', '10:00', 1)])).toEqual([])
  })

  it('a session on the twin is present too', async () => {
    expect(await run([occ(UNLEASHED_TWIN, MON_YMD, '08:00', '10:00', 1)])).toEqual([])
  })
})

describe('mixed-series report', () => {
  const rows = [
    { name: 'Open Play Unleashed', event_id: UNLEASHED, day_of_week: 'Monday', start_time: '08:00' },
    { name: 'Open Play Unleashed', event_id: UNLEASHED, day_of_week: 'Friday', start_time: '16:00' },
  ]
  it('reports a mixed series with no twin, and not once it has one', () => {
    expect(mixedMorningCrewSeries(noTwins(), rows)).toEqual(['Open Play Unleashed'])
    expect(mixedMorningCrewSeries(withTwins(), rows)).toEqual([])
  })
})

describe('a mostly-morning family sends its OUTSIDE sessions to a $12 event (2026-12-09)', () => {
  // Ron, 2026-12-09: Morning Crew is charged $0 on Open Play Unleashed's Friday 4–7. The
  // parent's mornings have members on them, so the parent stays free and Fridays move out.
  const FRIDAY_UNLEASHED = 9_000_003
  const policy: Policy = {
    ...loadPolicy(),
    morning_crew_twins: { events: { [UNLEASHED]: { name: 'Open Play Unleashed', outside_event_id: FRIDAY_UNLEASHED } } },
    fixed_events: { events: [] },
  }

  it('a Friday 16:00 session books on the outside event', () => {
    expect(routeEventId(policy, UNLEASHED, 'Friday', '16:00')).toBe(FRIDAY_UNLEASHED)
    expect(routeEvent(policy, UNLEASHED, 'Open Play Unleashed', 'Friday', '16:00'))
      .toEqual({ event_id: FRIDAY_UNLEASHED, event_name: 'Open Play Unleashed' })
  })

  it('a Monday 08:00 session stays on the parent, under its own name', () => {
    expect(routeEventId(policy, UNLEASHED, 'Monday', '08:00')).toBe(UNLEASHED)
    expect(routeEvent(policy, UNLEASHED, 'Open Play Unleashed', 'Monday', '08:00'))
      .toEqual({ event_id: UNLEASHED, event_name: 'Open Play Unleashed' })
  })

  it('an occurrence on the outside event counts toward the parent family', () => {
    expect(parentEventId(policy, FRIDAY_UNLEASHED)).toBe(UNLEASHED)
  })

  it('a family with no outside event and no twin is unchanged', () => {
    expect(routeEventId(noTwins(), UNLEASHED, 'Friday', '16:00')).toBe(UNLEASHED)
  })
})
