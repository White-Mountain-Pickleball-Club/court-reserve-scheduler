import { describe, it, expect } from 'vitest'
import { loadPolicy, type FixedEvent, type Policy } from '../src/policy'
import { recommend } from '../src/recommender'
import { NaiveDateTime } from '../src/datetime'
import { needsAttention, runPatternGaps } from '../src/jobs/patternGaps'
import { buildPatternGapsEmbed } from '../src/discord/notify'
import type { ScheduleItem } from '../src/cr/types'

/**
 * Ron, 2026-12-14: Kellie Rowells' Monday Contract Time "did not get put on the schedule".
 * A Monday 16:00 open play and a Monday 16:00 contract both asked for two courts; the open
 * play took them, the contract was skipped for want of a court, and the pattern sweep then
 * filed the hole under the quiet `made_way`. A contract is a commitment to a paying group.
 */
const CONTRACT = 2385042
const OPEN_PLAY = 1633147
const MON = '12/21/2026'
const noPop = new Map()

const openPlay: FixedEvent = {
  name: 'Co-ed Advanced Open Play', event_id: OPEN_PLAY, day_of_week: 'Monday',
  start_time: '16:00', end_time: '18:00', courts: 2, level: 'Advanced',
}
const contract: FixedEvent = {
  name: 'Kellie Rowells Contract Time', event_id: CONTRACT, day_of_week: 'Monday',
  start_time: '16:00', end_time: '18:00', courts: 2, preferred_courts: [1, 2],
}

const held = (id: number, court: number, name = 'Rental'): ScheduleItem => ({
  Id: id, EventId: 9000 + id, EventName: name,
  StartDateTime: '2026-12-21T16:00:00', EndDateTime: '2026-12-21T18:00:00',
  Courts: `Court #${court}`,
})

function withPatterns(events: FixedEvent[]): Policy {
  const p = loadPolicy()
  return { ...p, fixed_events: { ...p.fixed_events, events } } as Policy
}

describe('the daily booker puts a Contract Time pattern first', () => {
  it('two patterns at one hour, two free courts: the contract books, the open play is skipped', () => {
    // Courts 3 and 4 are taken, so only the contract's own 1+2 are free. The open play is listed FIRST.
    const items = [held(1, 3), held(2, 4)]
    const { recommendations, stats } = recommend(items, MON, withPatterns([openPlay, contract]), { popularity: noPop })
    const at16 = recommendations.filter((r) => r.start.formatHm() === '16:00')
    expect(at16.some((r) => r.event_id === CONTRACT)).toBe(true)
    expect(at16.some((r) => r.event_id === OPEN_PLAY)).toBe(false)
    expect(stats.skipped_fixed_events.some((s) => s.event_id === OPEN_PLAY && s.reason === 'no_court')).toBe(true)
    expect(stats.skipped_fixed_events.some((s) => s.event_id === CONTRACT)).toBe(false)
  })

  it('with room for both, the contract keeps its pinned courts and open play takes the others', () => {
    const { recommendations } = recommend([], MON, withPatterns([openPlay, contract]), { popularity: noPop })
    const c = recommendations.find((r) => r.event_id === CONTRACT)!
    const o = recommendations.find((r) => r.event_id === OPEN_PLAY && r.start.formatHm() === '16:00')!
    expect([c.court_num, ...c.extra_court_nums].sort()).toEqual([1, 2])
    expect([o.court_num, ...o.extra_court_nums].sort()).toEqual([3, 4])
  })
})

describe('a missing Contract Time is never made way for', () => {
  const TODAY = NaiveDateTime.parseDate('12/14/2026')
  const run = async (schedule: ScheduleItem[], fix: boolean, pattern: FixedEvent = contract) => {
    const booked: unknown[] = []
    const posted: unknown[] = []
    const cr = {
      fixedEvents: async () => [pattern],
      schedule: async () => schedule,
      standingLedger: async () => ({ items: [], ledger_started_on: '2026-01-01' }),
      recordStandingBooking: async () => ({}),
      book: async (r: unknown) => { booked.push(r); return { success: true, occurrence_id: 77 } },
    } as never
    const result = await runPatternGaps(
      cr,
      { rest: { postEmbed: async (p: unknown) => { posted.push(p); return 'm' } } as never, policy: { fixed_events: { events: [] } } as never },
      { fix, horizonDays: 14, today: TODAY },
    )
    return { result, booked, posted }
  }
  const allHeldByOpenPlay = (): ScheduleItem[] =>
    [1, 2, 3, 4].map((c) => held(c, c, 'Co-ed Advanced Open Play'))

  it('every court held by open play: not made_way — it alarms, exits non-zero and names the holder', async () => {
    const { result, booked, posted } = await run(allHeldByOpenPlay(), true)
    const gap = result.gaps.find((g) => g.date === '12/21/2026')!
    expect(gap.status).toBe('no_court')
    expect(gap.held_by?.join(' ')).toContain('Co-ed Advanced Open Play')
    expect(needsAttention(result)).toBe(true)
    expect(booked).toEqual([])
    const text = JSON.stringify(posted)
    expect(text).toContain('Kellie Rowells Contract Time')
    expect(text).toContain('Co-ed Advanced Open Play')
  })

  it('courts free, --fix: it is booked', async () => {
    const { result, booked } = await run([], true)
    const gap = result.gaps.find((g) => g.date === '12/21/2026')!
    expect(gap.status).toBe('booked')
    expect(booked.length).toBeGreaterThan(0)
  })

  it('the report line carries the holder', () => {
    const embed = JSON.stringify(
      buildPatternGapsEmbed(
        [{ date: '12/21/2026', day_of_week: 'Monday', start_time: '16:00', name: 'Contract Time', status: 'no_court', wants_courts: 2, has_courts: 0, held_by: ['Court #1 Open Play'] }] as never,
        { daysScanned: 14, patternsLive: true },
      ),
    )
    expect(embed).toContain('held by Court #1 Open Play')
  })

  it('a non-contract session in the same position is still made_way (unchanged)', async () => {
    const { result } = await run(allHeldByOpenPlay(), true, { ...openPlay, name: 'Co-ed Intermediate Structured Play', event_id: 2316716 })
    expect(result.gaps.find((g) => g.date === '12/21/2026')!.status).toBe('made_way')
  })
})
