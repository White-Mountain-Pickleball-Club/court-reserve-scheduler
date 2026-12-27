import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import type { ScheduleItem } from '../src/cr/types'
import { NaiveDateTime } from '../src/datetime'
import { buildPatternGapsEmbed } from '../src/discord/notify'
import { needsAttention, runPatternGaps, type PatternGapsOptions, type ReportedLedger, type SeenLedger } from '../src/jobs/patternGaps'
import { loadPolicy, type FixedEvent, type Policy } from '../src/policy'
import { buildLevels, dropSettled, mondayOf, type SessionPriorityPayload, type YieldedLedger } from '../src/priority'
import { recommend } from '../src/recommender'

/**
 * Priority levels (daemon D-0416). The 8:00 and 10:00 Unleashed share one Court Reserve event, so
 * the 2-hour gap rule skipped the 10:00 every weekday and the robot's own picks took its courts.
 */
const UNLEASHED = 2337796
const DRILL = 900100
const FILLER = 1633147 // Co-ed Advanced Open Play, one of the robot's own picks
const TODAY = NaiveDateTime.parseDate('12/28/2026') // a Monday
const THU = '2027-01-07'
const THU_MDY = '1/7/2027'

const slot = (id: number, name: string, event_id: number, start: string, end: string, over: Partial<FixedEvent> = {}): FixedEvent => ({
  id, name, event_id, day_of_week: 'Thursday', start_time: start, end_time: end, courts: 1, created_at: '2026-12-01', ...over,
})
const eight = slot(56, 'Open Play Unleashed', UNLEASHED, '08:00', '10:00', { courts: 3, preferred_courts: [1, 2, 3] })
const ten = slot(53, 'Open Play Unleashed', UNLEASHED, '10:00', '12:00', { courts: 3, preferred_courts: [1, 2, 3], priority: 'protected' })
const drill = slot(77, 'Group Drill', DRILL, '10:00', '12:00')

const payload = (over: Partial<SessionPriorityPayload> = {}): SessionPriorityPayload => ({
  enabled: true, lead_days: 21, events: [], weeks: [], ...over,
})
const policyWith = (events: FixedEvent[]): Policy => {
  const p = loadPolicy()
  return { ...p, fixed_events: { ...p.fixed_events, events } } as Policy
}
const on = (over: Partial<SessionPriorityPayload> = {}) => buildLevels(payload(over), loadPolicy())

const item = (id: number, event: number | undefined, name: string, courts: number[], start = '10:00', end = '12:00', members: number | null = 0, ymd = THU): ScheduleItem => ({
  Id: id, EventId: event, EventName: name, StartDateTime: `${ymd}T${start}:00`, EndDateTime: `${ymd}T${end}:00`,
  Courts: courts.map((c) => `Court #${c}`).join(', '), ...(members === null ? {} : { MembersCount: members }),
})

describe('which level a slot has on a date', () => {
  const d = NaiveDateTime.parseDate(THU_MDY)
  it('this week beats the slot, the slot beats its event, the event beats the default', () => {
    const l = on({ events: [{ event_id: UNLEASHED, priority: 'committed' }], weeks: [{ fixed_event_id: 53, week_start: '2027-01-04', priority: 'standard' }] })
    expect(l.levelOf(ten, d)).toBe('standard')
    expect(l.levelOf({ ...ten, id: 99 }, d)).toBe('protected')
    expect(l.levelOf(eight, d)).toBe('committed')
    expect(l.levelOf(drill, d)).toBe('standard')
    expect(l.levelOf({ ...drill, name: 'Contract Time' }, d)).toBe('committed')
    expect(l.levelOf({ ...drill, kind: 'clinic_slot' }, d)).toBe('committed')
  })
  it('this week only lapses by itself the week after, up or down', () => {
    const l = on({ weeks: [{ fixed_event_id: 53, week_start: '2027-01-04', priority: 'standard' }, { fixed_event_id: 77, week_start: '2027-01-04', priority: 'protected' }] })
    expect(l.levelOf(ten, d)).toBe('standard')
    expect(l.levelOf(ten, d.addHours(24 * 7))).toBe('protected')
    expect(l.levelOf(drill, d)).toBe('protected')
    expect(l.levelOf(drill, d.addHours(24 * 7))).toBe('standard')
    expect(mondayOf(NaiveDateTime.parseDate('1/10/2027'))).toBe('2027-01-04') // a Sunday
  })
})

describe('the daily run', () => {
  const starts = (items: ScheduleItem[], rows: FixedEvent[], levels?: ReturnType<typeof on>) => {
    const r = recommend(items, THU_MDY, policyWith(rows), { popularity: new Map(), levels })
    return { recs: r.recommendations, skipped: r.stats.skipped_fixed_events, at: r.recommendations.filter((x) => x.event_id === UNLEASHED).map((x) => x.start.formatHm()).sort() }
  }
  it('books the 8:00 and the 10:00 of one event, which today it does not', () => {
    expect(starts([], [eight, ten]).skipped.map((s) => s.reason)).toContain('min_gap')
    expect(starts([], [eight, ten], on()).at).toEqual(['08:00', '10:00'])
  })
  it('the 8:00 still books when the 10:00 is already on the calendar, and the other way round', () => {
    expect(starts([item(1, UNLEASHED, 'Open Play Unleashed', [1, 2, 3])], [eight, ten], on()).at).toEqual(['08:00'])
    expect(starts([item(1, UNLEASHED, 'Open Play Unleashed', [1, 2, 3], '08:00', '10:00')], [eight, ten], on()).at).toEqual(['10:00'])
  })
  it('a re-run books nothing twice', () => {
    const items = [item(1, UNLEASHED, 'Open Play Unleashed', [1, 2, 3], '08:00', '10:00'), item(2, UNLEASHED, 'Open Play Unleashed', [1, 2, 3])]
    expect(starts(items, [eight, ten], on()).at).toEqual([])
  })
  it('the gap rule still holds between two standard slots', () => {
    expect(starts([], [eight, { ...ten, priority: null }], on()).at).toHaveLength(1)
  })
  it('protected is booked before standard and before filler', () => {
    const rows = [{ ...drill, courts: 3, preferred_courts: [1, 2, 3] }, ten]
    const { recs } = starts([], rows, on())
    expect(recs[0].event_id).toBe(UNLEASHED)
    expect([recs[0].court_num, ...recs[0].extra_court_nums]).toEqual([1, 2, 3])
    for (const r of recs.slice(1)) if (r.start.formatHm() === '10:00') expect(r.court_num).toBe(4)
  })
  it('two protected slots wanting one court: the owner\'s order decides', () => {
    const a = { ...ten, courts: 4, preferred_courts: undefined, priority_rank: 2 }
    const b = { ...drill, courts: 4, priority: 'protected', priority_rank: 1 }
    const first = (x: FixedEvent, y: FixedEvent) => starts([], [x, y], on()).recs[0].event_id
    expect(first(a, b)).toBe(DRILL)
    expect(first({ ...a, priority_rank: 1 }, { ...b, priority_rank: 2 })).toBe(UNLEASHED)
  })
  it('never puts back a protected session a person took off, nor one that gave its court', () => {
    const d = NaiveDateTime.parseDate(THU_MDY)
    const booked = { startedOn: '2026-11-20', booked: new Set([`event:${UNLEASHED}|${THU}|10:00`]) }
    const ctx = { policy: loadPolicy(), levels: on(), ledger: booked, seen: {}, yielded: {} as YieldedLedger }
    const left = (rows: FixedEvent[], items: ScheduleItem[], c: Parameters<typeof dropSettled>[3]) => dropSettled(rows, items, d, c).patterns
    expect(left([eight, ten], [], ctx)).toEqual([eight])
    expect(left([ten], [item(1, UNLEASHED, 'x', [1])], ctx)).toEqual([ten])
    expect(left([ten], [], { ...ctx, ledger: null })).toEqual([])
    expect(left([drill], [], { ...ctx, yielded: { [`${THU}|10:00|${DRILL}`]: { occurrence_id: 1, for: 'x' } } })).toEqual([])
    // The slot moved to 14:00, or changed event, after its session was booked early.
    expect(left([{ ...ten, start_time: '14:00', end_time: '16:00' }], [item(1, UNLEASHED, 'Open Play Unleashed', [1])], ctx)).toEqual([])
    expect(left([{ ...ten, event_id: 555 }], [item(1, UNLEASHED, 'Open Play Unleashed', [1])], ctx)).toEqual([])
  })
  it('levels off or unreadable: only a session booked early while they were on is left alone', () => {
    const d = NaiveDateTime.parseDate(THU_MDY)
    const view = (early: boolean) => ({
      startedOn: '2026-11-20', booked: new Set([`event:${UNLEASHED}|${THU}|10:00`]),
      rows: [{ key: `event:${UNLEASHED}`, ymd: THU, start: '10:00', early }],
    })
    for (const levels of [null, buildLevels(payload({ enabled: false }), loadPolicy())]) {
      const ctx = { policy: loadPolicy(), levels, seen: {}, yielded: {} as YieldedLedger }
      expect(dropSettled([ten], [], d, { ...ctx, ledger: view(false) })).toEqual({ patterns: [ten], withheld: [] })
      expect(dropSettled([ten], [], d, { ...ctx, ledger: null }).patterns).toEqual([ten])
      expect(dropSettled([{ ...ten, priority: undefined }], [], d, { ...ctx, ledger: view(true) }).patterns).toEqual([])
    }
  })
  it('filler does not put back a session that was taken off', () => {
    const at = (h: string) => NaiveDateTime.fromYMDHM(THU, h)
    const other = [item(1, undefined, 'Doubles', [1, 2, 3, 4], '08:00', '15:00'), item(2, undefined, 'Doubles', [1, 2, 3, 4], '17:00', '22:00')]
    const picks = (withheld?: Array<{ event_id: number; start: NaiveDateTime; end: NaiveDateTime }>) =>
      recommend(other, THU_MDY, policyWith([]), { popularity: new Map(), withheld }).recommendations.map((x) => x.event_id)
    const [first] = picks()
    expect(first).toBeDefined()
    expect(picks([{ event_id: first, start: at('15:00'), end: at('17:00') }])).not.toContain(first)
  })
})

// ── the morning sweep ────────────────────────────────────────────────────────────

let logsDir: string
beforeEach(() => { logsDir = mkdtempSync(join(tmpdir(), 'levels-')) })
/** What the 8:00 run wrote down as its own. */
const robotPlaced = (...items: ScheduleItem[]): void => logged({ standing: false }, ...items)
const logged = (extra: Record<string, unknown>, ...items: ScheduleItem[]): void => {
  const clock = (iso: string) => NaiveDateTime.fromISO(iso).formatTime()
  writeFileSync(join(logsDir, 'booking_log_01-07-2027.json'), JSON.stringify({
    booked: items.length,
    results: items.map((i) => {
      const [court_num, ...extra_court_nums] = [...i.Courts!.matchAll(/#(\d)/g)].map((m) => Number(m[1]))
      return { ...extra, success: true, occurrence_id: i.Id, event_id: i.EventId, court_num, extra_court_nums, start_time: clock(i.StartDateTime!), end_time: clock(i.EndDateTime!) }
    }),
  }))
}

interface Setup {
  rows: FixedEvent[]
  calendar: ScheduleItem[]
  levels?: Partial<SessionPriorityPayload> | 'missing'
  ledger?: string[] // `event:<id>|<ymd>|HH:MM|<occurrence>`
  written?: Record<string, { date: string; courts: string }>
  schedule?: (calendar: ScheduleItem[], read: number) => ScheduleItem[]
  cancel?: (r: { res_id: string; dry_run?: boolean }) => unknown
  yielded?: YieldedLedger
  seen?: SeenLedger | null
  reported?: ReportedLedger
  opts?: PatternGapsOptions
}
async function sweep(s: Setup) {
  let calendar = [...s.calendar]
  let reads = 0
  const calls = { booked: [] as Array<{ date: string; court_ids: string[]; event_id: string; start_time: string }>, cancelled: [] as string[], widened: [] as unknown[], posted: [] as unknown[] }
  const saved = { yielded: s.yielded ?? {}, reported: s.reported ?? {} }
  const cr = {
    fixedEvents: async () => s.rows,
    schedule: async () => (s.schedule ? s.schedule(calendar, ++reads) : calendar),
    ...(s.levels === 'missing' ? {} : { sessionPriority: async () => payload(s.levels as Partial<SessionPriorityPayload>) }),
    standingLedger: async () => ({
      ledger_started_on: '2026-11-20',
      items: (s.ledger ?? []).map((k) => { const [pattern_key, occurrence_date, start_time, cr_occurrence_id] = k.split('|'); return { pattern_key, occurrence_date, start_time, cr_occurrence_id } }),
    }),
    recordStandingBooking: async () => ({}),
    book: async (r: never) => { calls.booked.push(r); return { success: true, occurrence_id: 5000 + calls.booked.length } },
    setCourts: async (r: never) => { calls.widened.push(r); return { success: true } },
    cancel: async (r: { res_id: string; dry_run?: boolean }) => {
      const res = s.cancel ? s.cancel(r) : { success: true }
      if (!r.dry_run && (res as { success?: boolean }).success) {
        calls.cancelled.push(r.res_id)
        calendar = calendar.filter((i) => String(i.Id) !== r.res_id)
      }
      return res
    },
  } as never
  const result = await runPatternGaps(cr, {
    rest: { postEmbed: async (p: unknown) => { calls.posted.push(p); return 'm' } } as never,
    policy: policyWith([]),
    logsDir,
    memory: { load: () => (s.seen === undefined ? {} : s.seen), save: () => {} },
    courtsWritten: { load: () => s.written ?? {}, save: () => {} },
    reported: { load: () => saved.reported, save: (l) => { saved.reported = l } },
    yielded: { load: () => saved.yielded, save: (l) => { saved.yielded = { ...l } } },
  }, { fix: true, today: TODAY, ...s.opts })
  const at10 = result.gaps.find((g) => g.date === THU_MDY && g.event_id === UNLEASHED && g.start_time === '10:00')
  const bookedThu = calls.booked.filter((b) => b.date === THU_MDY)
  return { result, at10, bookedThu, ...calls, saved }
}

const filler = item(11, FILLER, 'Co-ed Advanced Open Play', [1, 2, 3, 4])

describe('the morning sweep with levels on', () => {
  it('books a protected slot three weeks out and a standard one two weeks out', async () => {
    const { booked } = await sweep({ rows: [ten, slot(80, 'Other', DRILL, '14:00', '16:00')], calendar: [] })
    const dates = (id: number) => booked.filter((b) => b.event_id === String(id)).map((b) => b.date)
    expect(dates(UNLEASHED)).toEqual(['12/31/2026', '1/7/2027', '1/14/2027'])
    expect(dates(DRILL)).toEqual(['12/31/2026', '1/7/2027'])
  })
  it('an empty filler gives way, is cancelled once, and is remembered', async () => {
    robotPlaced(filler)
    const r = await sweep({ rows: [ten], calendar: [filler] })
    expect(r.cancelled).toEqual(['11'])
    expect(r.bookedThu).toHaveLength(1)
    expect(r.bookedThu[0].court_ids).toHaveLength(3)
    expect(r.at10!.took_back![0]).toContain('Co-ed Advanced Open Play')
    expect(Object.keys(r.saved.yielded)).toEqual([`${THU}|10:00|${FILLER}`])
    expect(JSON.stringify(r.posted)).toContain('Empty sessions taken down')
  })
  it('a filler with one sign-up keeps its courts, and the owner is told who holds them', async () => {
    const one = { ...filler, MembersCount: 1 }
    robotPlaced(one)
    const r = await sweep({ rows: [ten], calendar: [one] })
    expect(r.cancelled).toEqual([])
    expect(r.bookedThu).toEqual([])
    expect(r.at10!.status).toBe('protected_short')
    expect(r.at10!.held_by!.join()).toContain('Co-ed Advanced Open Play (1 signed up)')
    expect(JSON.stringify(r.posted)).toContain('still short of courts')
    expect(needsAttention(r.result)).toBe(false)
  })
  it('a member\'s court booking, an unknown count, and anything not the robot\'s are never moved', async () => {
    const untouchable = [
      item(21, undefined, 'Doubles', [1, 2, 3, 4], '10:00', '12:00', 0),
      item(22, FILLER, 'Co-ed Advanced Open Play', [1, 2, 3, 4], '10:00', '12:00', null),
      item(23, 2458455, 'School program', [1, 2, 3, 4]),
    ]
    for (const it of untouchable) {
      robotPlaced(...(it.Id === 22 ? [it] : []))
      const r = await sweep({ rows: [ten], calendar: [it] })
      expect(r.cancelled).toEqual([])
      expect(r.at10!.status).toBe('protected_short')
    }
  })
  it('a filler a person moved or narrowed keeps its court', async () => {
    robotPlaced(filler)
    for (const now of [item(11, FILLER, 'x', [2, 3, 4]), item(11, FILLER, 'x', [1, 2, 3, 4], '11:00', '13:00')]) {
      expect((await sweep({ rows: [ten], calendar: [now] })).cancelled).toEqual([])
    }
  })
  it('a failed sign-up read cancels nothing and books nothing on those courts', async () => {
    robotPlaced(filler)
    for (const cancel of [() => { throw new Error('409 could not read registrants') }, () => ({ success: false }), () => ({})]) {
      const r = await sweep({ rows: [ten], calendar: [filler], cancel })
      expect(r.cancelled).toEqual([])
      expect(r.bookedThu).toEqual([])
      expect(r.at10!.status).toBe('protected_short')
      expect(r.saved.yielded).toEqual({})
    }
  })
  it('every session is checked live before any is cancelled', async () => {
    const early = item(31, FILLER, 'Early', [1, 2, 3, 4], '09:00', '11:00')
    const late = item(32, FILLER, 'Late', [1, 2, 3, 4], '11:00', '13:00')
    robotPlaced(early, late)
    const r = await sweep({ rows: [ten], calendar: [early, late], cancel: (q) => ({ success: q.res_id !== '32' }) })
    expect(r.cancelled).toEqual([])
  })
  it('filler goes before an empty standard session, and a protected or committed one never goes', async () => {
    const f = item(41, FILLER, 'Co-ed Advanced Open Play', [1])
    const std = item(42, DRILL, 'Group Drill', [2])
    const blocks = [item(43, undefined, 'Doubles', [3]), item(44, undefined, 'Doubles', [4])]
    robotPlaced(f, std)
    const base = { calendar: [f, std, ...blocks], ledger: [`event:${DRILL}|${THU}|10:00|42`] }
    const need = (n: number) => ({ ...ten, courts: n, preferred_courts: undefined })
    expect((await sweep({ ...base, rows: [need(1), drill] })).cancelled).toEqual(['41'])
    expect((await sweep({ ...base, rows: [need(2), drill] })).cancelled.sort()).toEqual(['41', '42'])
    for (const priority of ['protected', 'committed']) {
      expect((await sweep({ ...base, rows: [need(2), { ...drill, priority }] })).cancelled).toEqual(['41'])
    }
    // Without the robot's own record of booking it, it is a person's.
    expect((await sweep({ ...base, ledger: [], rows: [need(2), drill] })).cancelled).toEqual(['41'])
  })
  it('a standard session that gave way is not rebooked or reported as removed by a person', async () => {
    const r = await sweep({ rows: [drill], calendar: [], ledger: [`event:${DRILL}|${THU}|10:00`], yielded: { [`${THU}|10:00|${DRILL}`]: { occurrence_id: 42, for: 'x' } } })
    expect(r.booked.map((b) => b.date)).not.toContain(THU_MDY)
    expect(r.result.gaps.filter((g) => g.date === THU_MDY)).toEqual([])
  })
  it('a protected session a person removed, moved or narrowed stays that way', async () => {
    robotPlaced(filler)
    const removed = await sweep({ rows: [ten], calendar: [], ledger: [`event:${UNLEASHED}|${THU}|10:00`] })
    expect(removed.bookedThu).toEqual([])
    const moved = await sweep({ rows: [ten], calendar: [item(9, UNLEASHED, 'Open Play Unleashed', [1, 2, 3], '13:00', '15:00')] })
    expect(moved.bookedThu).toEqual([])
    const narrowed = await sweep({
      rows: [ten], calendar: [item(9, UNLEASHED, 'Open Play Unleashed', [1]), item(11, FILLER, 'Co-ed Advanced Open Play', [2, 3, 4])],
      seen: { [`${THU}|10:00|${UNLEASHED}`]: { seen: true, whole: true } },
    })
    expect([narrowed.cancelled, narrowed.widened]).toEqual([[], []])
  })
  it('a weekly session is never mistaken for filler when its slot has moved, changed event, or has none', async () => {
    const booked = item(51, FILLER, 'Co-ed Advanced Open Play', [1, 2, 3, 4])
    robotPlaced(booked)
    const committed = slot(90, "Women's Advanced Contract Time", FILLER, '10:00', '12:00')
    const ledger = [`event:${FILLER}|${THU}|10:00|51`]
    const cases: Array<[FixedEvent, string[]]> = [
      [{ ...committed, start_time: '15:00', end_time: '17:00' }, ledger],
      [{ ...committed, event_id: 777 }, ledger],
      [{ ...committed, event_id: undefined, level: 'Advanced' }, []],
    ]
    for (const [row, l] of cases) expect((await sweep({ rows: [ten, row], calendar: [booked], ledger: l })).cancelled).toEqual([])
  })
  it('nothing placed under a log that does not say what it was is taken as filler', async () => {
    const booked = item(51, FILLER, 'Co-ed Advanced Open Play', [1, 2, 3, 4])
    logged({}, booked)
    const contract = slot(90, "Women's Advanced Contract Time", 777, '10:00', '12:00')
    // Given its own event since, retired since, or an ordinary slot that moved.
    for (const rows of [[ten, contract], [ten], [ten, slot(91, 'Ladder', FILLER, '15:00', '17:00', { event_id: undefined })]]) {
      const r = await sweep({ rows, calendar: [booked] })
      expect(r.cancelled).toEqual([])
      expect(r.at10!.held_by!.join()).toContain('may be a weekly session')
    }
  })
  it('a contract row with no event, whose time has since changed, is safe whether or not the log says so', async () => {
    const booked = item(51, FILLER, 'Co-ed Advanced Open Play', [1, 2, 3, 4])
    const moved = slot(90, "Women's Advanced Contract Time", FILLER, '15:00', '17:00', { event_id: undefined, level: 'Advanced' })
    for (const extra of [{}, { standing: true }]) {
      logged(extra, booked)
      expect((await sweep({ rows: [ten, moved], calendar: [booked] })).cancelled).toEqual([])
    }
    logged({ standing: false }, booked)
    expect((await sweep({ rows: [ten, moved], calendar: [booked] })).cancelled).toEqual(['51'])
  })
  it('an unconfirmed cancel is remembered, and forgotten once the session is seen again', async () => {
    robotPlaced(filler)
    const r = await sweep({ rows: [ten], calendar: [filler], cancel: (q) => ({ success: q.dry_run === true }) })
    expect(r.bookedThu).toEqual([])
    expect(Object.keys(r.saved.yielded)).toHaveLength(1)
    const next = await sweep({ rows: [ten], calendar: [{ ...filler, MembersCount: 2 }], yielded: r.saved.yielded })
    expect(next.saved.yielded).toEqual({})
  })
  it('a lost memory file does not stop a protected slot three weeks out', async () => {
    const r = await sweep({ rows: [ten], calendar: [], seen: null })
    expect(r.booked.map((b) => b.date)).toEqual(['1/14/2027'])
    const narrowed = { ...item(61, UNLEASHED, 'Open Play Unleashed', [1]), StartDateTime: '2027-01-14T10:00:00', EndDateTime: '2027-01-14T12:00:00' }
    expect((await sweep({ rows: [ten], calendar: [narrowed], seen: null })).widened).toEqual([])
  })
  it('a weekly session a person made longer keeps its court', async () => {
    const longer = item(42, DRILL, 'Group Drill', [1, 2, 3, 4], '10:00', '13:00')
    const base = { rows: [ten, { ...drill, courts: 4 }], ledger: [`event:${DRILL}|${THU}|10:00|42`], written: { 'pattern-gaps|42': { date: THU, courts: '1,2,3,4' } } }
    expect((await sweep({ ...base, calendar: [longer] })).cancelled).toEqual([])
    expect((await sweep({ ...base, calendar: [{ ...longer, EndDateTime: `${THU}T12:00:00` }] })).cancelled).toEqual(['42'])
  })
  it('takes nothing when the freed court would only go to a committed session', async () => {
    const one = item(11, FILLER, 'Co-ed Advanced Open Play', [4])
    robotPlaced(one)
    const clinic = slot(38, 'Clinic', 0, '10:00', '11:00', { event_id: undefined, kind: 'clinic_slot' })
    const r = await sweep({ rows: [ten, clinic], calendar: [one, item(21, undefined, 'Doubles', [1, 2, 3])] })
    expect(r.cancelled).toEqual([])
    expect(r.at10!.status).toBe('protected_short')
  })
  it('a calendar that cannot be re-read after making room fails that one slot, not the run', async () => {
    robotPlaced(filler)
    const r = await sweep({ rows: [ten], calendar: [filler], schedule: (c, n) => { if (n === 2) throw new Error('503'); return c } })
    expect(r.cancelled).toEqual(['11'])
    expect([r.at10!.status, r.bookedThu]).toEqual(['failed', []])
    expect(r.booked.map((b) => b.date)).toContain('1/14/2027')
    expect(r.posted).toHaveLength(1)
  })
  it('a cancel whose answer is lost is still remembered as ours, and its court is not booked', async () => {
    robotPlaced(filler)
    const r = await sweep({ rows: [ten], calendar: [filler], cancel: (q) => { if (!q.dry_run) throw new Error('timeout'); return { success: true } } })
    expect(r.bookedThu).toEqual([])
    expect(Object.keys(r.saved.yielded)).toHaveLength(1)
    const refused = await sweep({ rows: [ten], calendar: [filler], cancel: (q) => { if (!q.dry_run) throw new Error('POST /cancel -> 409: signed up'); return { success: true } } })
    expect(refused.saved.yielded).toEqual({})
  })
  it('a second slot does not get the courts the first one just got, when the calendar lags', async () => {
    const early = item(12, FILLER, 'Co-ed Advanced Open Play', [4], '11:00', '13:00')
    robotPlaced(early)
    const second = slot(78, 'Second', 900200, '11:00', '13:00', { courts: 2, preferred_courts: [4, 1], priority: 'protected' })
    const r = await sweep({ rows: [ten, second], calendar: [early] })
    expect(r.cancelled).toEqual(['12'])
    expect(r.bookedThu.map((b) => b.court_ids.length)).toEqual([3, 1])
    expect(new Set(r.bookedThu.flatMap((b) => b.court_ids)).size).toBe(4)
  })
  it('a short standard session taken down in this run is not also reported as failed', async () => {
    const std = item(42, DRILL, 'Group Drill', [1])
    robotPlaced(std)
    const r = await sweep({ rows: [{ ...ten, courts: 4 }, { ...drill, courts: 2 }], calendar: [std], ledger: [`event:${DRILL}|${THU}|10:00|42`] })
    expect(r.cancelled).toEqual(['42'])
    expect(r.result.gaps.filter((g) => g.date === THU_MDY && g.event_id === DRILL)).toEqual([])
  })
  it('a session taken down is not blamed on a person after levels are switched off', async () => {
    const base = { rows: [drill], calendar: [], ledger: [`event:${DRILL}|${THU}|10:00|42`], yielded: { [`${THU}|10:00|${DRILL}`]: { occurrence_id: 42, for: 'x' } } }
    for (const levels of ['missing', { enabled: false }] as const) {
      expect((await sweep({ ...base, levels })).result.gaps.filter((g) => g.date === THU_MDY)).toEqual([])
    }
  })
  it('never takes a court back today or tomorrow', async () => {
    robotPlaced(filler)
    const r = await sweep({ rows: [ten], calendar: [filler], opts: { today: NaiveDateTime.parseDate('1/6/2027') } })
    expect(r.cancelled).toEqual([])
  })
  it('leaves the court a committed session still needs that hour', async () => {
    const committed = { ...drill, priority: 'committed', day_of_week: 'Thursday', preferred_courts: [1] }
    const r = await sweep({ rows: [ten, committed], calendar: [] })
    const far = r.booked.find((b) => b.date === '1/14/2027' && b.event_id === String(UNLEASHED))!
    expect(far.court_ids).toEqual(['52350', '52351', '52352'])
  })
  it('names a committed session that is not booked yet when its courts leave a shortage', async () => {
    const committed = { ...drill, priority: 'committed', day_of_week: 'Thursday', preferred_courts: [1, 2] }
    const r = await sweep({ rows: [ten, committed], calendar: [] })
    const far = r.result.gaps.find((g) => g.date === '1/14/2027' && g.start_time === '10:00')!
    expect(far.status).toBe('booked')
    expect(far.held_by!.join()).toContain('Group Drill, not booked yet (committed)')
  })
  it('two protected slots wanting one court: the owner\'s order decides, and neither takes from the other', async () => {
    const a = { ...ten, courts: 4, priority_rank: 2 }
    const b = { ...drill, courts: 4, priority: 'protected', priority_rank: 1 }
    const r = await sweep({ rows: [a, b], calendar: [] })
    expect(r.bookedThu.map((x) => x.event_id)).toEqual([String(DRILL)])
    expect(r.at10!.status).toBe('protected_short')
    expect(r.at10!.held_by!.join()).toContain('Group Drill')
  })
  it('says a shortage once, and again only when the holder changes', async () => {
    const busy = item(21, undefined, 'Doubles', [1, 2, 3, 4])
    const first = await sweep({ rows: [ten], calendar: [busy] })
    expect(first.at10!.status).toBe('protected_short')
    const again = await sweep({ rows: [ten], calendar: [busy], reported: first.saved.reported })
    expect(again.at10).toBeUndefined()
    const other = await sweep({ rows: [ten], calendar: [{ ...busy, EventName: 'League' }], reported: first.saved.reported })
    expect(other.at10!.status).toBe('protected_short')
  })
  it('a preview shows the same plan and writes nothing at all', async () => {
    robotPlaced(filler)
    const r = await sweep({ rows: [ten], calendar: [filler], levels: { enabled: false }, opts: { fix: true, preview: true } })
    expect([r.at10!.status, r.at10!.courts, r.at10!.took_back!.length]).toEqual(['booked', [1, 2, 3], 1])
    expect([r.booked, r.cancelled, r.widened, r.posted, r.saved.yielded, r.saved.reported]).toEqual([[], [], [], [], {}, {}])
  })
})

describe('switched off, or unreadable, it is today\'s sweep', () => {
  it('books, reports and cancels exactly as a build that has never heard of levels', async () => {
    robotPlaced(filler)
    const calendar = [filler, item(12, DRILL, 'Group Drill', [1], '10:00', '12:00', 0, '2026-12-31')]
    const plain = [eight, { ...ten, priority: undefined }, drill]
    const never = await sweep({ rows: plain, calendar, levels: 'missing' })
    const off = await sweep({ rows: [eight, ten, drill], calendar, levels: { enabled: false, weeks: [{ fixed_event_id: 77, week_start: '2027-01-04', priority: 'committed' }] } })
    expect(off.result).toEqual(never.result)
    expect([off.booked, off.widened, off.cancelled]).toEqual([never.booked, never.widened, never.cancelled])
    expect(off.cancelled).toEqual([])
    expect(off.at10!.status).toBe('made_way')
  })
  it('says so when levels are set but could not be read', async () => {
    const r = await sweep({ rows: [ten], calendar: [], levels: 'missing' })
    expect(r.result.levelsAlert).toContain('could not be read')
    expect(JSON.stringify(buildPatternGapsEmbed([], { daysScanned: 14, patternsLive: true, levelsAlert: r.result.levelsAlert }))).toContain('could not be read')
  })
})
