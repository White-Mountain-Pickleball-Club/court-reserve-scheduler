import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, existsSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fetchHistory, pruneOld } from '../src/jobs/fetchHistory'
import type { CourtsWritten } from '../src/personWins'
import { buildCtx, analyseDay, planChanges, findFreeCourt, executeChanges } from '../src/jobs/fixImbalance'
import { buildWaitlistCtx, buildProposal, buildAlertEmbed } from '../src/jobs/checkWaitlists'
import { runCheckinPast } from '../src/jobs/checkinPast'
import { NaiveDateTime } from '../src/datetime'
import type { Policy } from '../src/policy'
import type { ScheduleItem, WaitlistOccurrence } from '../src/cr/types'

const FX = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures')
const policy = JSON.parse(readFileSync(resolve(FX, 'policy.json'), 'utf8')) as Policy
const ctx = buildCtx(policy)

const AI = ctx.aiEventId
const INT = ctx.intEventId

let tmp: string
beforeEach(() => (tmp = mkdtempSync(resolve(tmpdir(), 'jobs-'))))
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

// ── fetchHistory ────────────────────────────────────────────────────────────

describe('fetchHistory', () => {
  it('writes a datestamped archive + history_latest.json', async () => {
    const cr = { schedule: async () => [{ Id: 1 }, { Id: 2 }] } as never
    const items = await fetchHistory(cr, { dir: tmp, today: new Date(2026, 6, 13), months: 3 })
    expect(items).toHaveLength(2)
    expect(existsSync(resolve(tmp, 'history_2026-07-13.json'))).toBe(true)
    expect(existsSync(resolve(tmp, 'history_latest.json'))).toBe(true)
  })

  it('prunes archives older than 60 days but keeps latest + recent', () => {
    writeFileSync(resolve(tmp, 'history_2020-01-01.json'), '[]')
    writeFileSync(resolve(tmp, 'history_2026-07-10.json'), '[]')
    writeFileSync(resolve(tmp, 'history_latest.json'), '[]')
    pruneOld(tmp, new Date(2026, 6, 13))
    expect(existsSync(resolve(tmp, 'history_2020-01-01.json'))).toBe(false) // old → pruned
    expect(existsSync(resolve(tmp, 'history_2026-07-10.json'))).toBe(true) // recent → kept
    expect(existsSync(resolve(tmp, 'history_latest.json'))).toBe(true) // never pruned
  })
})

// ── fixImbalance ──────────────────────────────────────────────────────────────

const DATE = '7/13/2026' // Monday (weekday window)
const YMD = '2026-07-13'
function item(eid: number, id: number, hour: number, court: number, members = 0): ScheduleItem {
  const h = String(hour).padStart(2, '0')
  const h2 = String(hour + 2).padStart(2, '0')
  return {
    EventId: eid,
    Id: id,
    StartDateTime: `${YMD}T${h}:00:00`,
    EndDateTime: `${YMD}T${h2}:00:00`,
    Courts: `#${court}`,
    MembersCount: members,
  } as ScheduleItem
}

describe('analyseDay', () => {
  it('classifies AI vs Intermediate by level', () => {
    const day = analyseDay(ctx, DATE, [item(AI, 1, 9, 3, 2), item(INT, 2, 11, 1)])
    expect(day.ai_events).toHaveLength(1)
    expect(day.int_events).toHaveLength(1)
    expect(day.ai_events[0].members).toBe(2)
  })
})

describe('findFreeCourt', () => {
  it('returns the preferred free court (4 first) avoiding occupied ones', () => {
    const items = [item(AI, 1, 9, 3)]
    const start = NaiveDateTime.fromISO(`${YMD}T09:00:00`)
    const end = NaiveDateTime.fromISO(`${YMD}T11:00:00`)
    const cid = findFreeCourt(ctx, items, start, end)
    // court 4's id is preferred and free
    expect(ctx.courts[String(cid)].number).toBe(4)
  })

  it('returns null when 3 courts are already occupied at that time', () => {
    const items = [item(AI, 1, 9, 1), item(INT, 2, 9, 2), item(INT, 3, 9, 3)]
    const start = NaiveDateTime.fromISO(`${YMD}T09:00:00`)
    const end = NaiveDateTime.fromISO(`${YMD}T11:00:00`)
    expect(findFreeCourt(ctx, items, start, end)).toBeNull()
  })
})

describe('planChanges', () => {
  it('cancels a memberless extra AI but keeps the one with members', () => {
    const analyses = [analyseDay(ctx, DATE, [item(AI, 1001, 9, 3, 2), item(AI, 1002, 11, 3, 0)])]
    const changes = planChanges(ctx, analyses)
    const cancels = changes.filter((c) => c.action === 'cancel')
    expect(cancels).toHaveLength(1)
    expect(cancels[0].action === 'cancel' && cancels[0].occurrence_id).toBe(1002) // the 0-member one
  })

  it('never cancels an AI that has members (2 AI both with members)', () => {
    const analyses = [analyseDay(ctx, DATE, [item(AI, 1, 9, 3, 3), item(AI, 2, 11, 3, 1)])]
    const changes = planChanges(ctx, analyses)
    expect(changes.filter((c) => c.action === 'cancel')).toHaveLength(0)
  })

  it('pairs an Intermediate with an AI session at the same hour', () => {
    const analyses = [analyseDay(ctx, DATE, [item(AI, 1, 13, 3, 0)])]
    const changes = planChanges(ctx, analyses)
    const books = changes.filter((c) => c.action === 'book')
    expect(books.length).toBeGreaterThanOrEqual(1)
    expect(
      books.some((c) => c.action === 'book' && c.event_id === INT && c.start_time === '1:00 PM'),
    ).toBe(true)
  })
})

// ── checkWaitlists.buildProposal ──────────────────────────────────────────────

const wlCtx = buildWaitlistCtx(policy)
function occ(over: Partial<WaitlistOccurrence> = {}): WaitlistOccurrence {
  return {
    res_id: '55',
    event_id: INT,
    date: YMD,
    date_text: 'Mon, Jul 13',
    time_text: '9:00 AM-11:00 AM',
    courts_text: 'Court #3',
    registered: 5,
    max_people: 5,
    waitlist: 2,
    ...over,
  }
}

describe('buildProposal', () => {
  it('proposes the preferred free court and computes the new max', () => {
    const day = [item(INT, 1, 9, 3, 5)] // the occurrence itself on court 3
    const p = buildProposal(wlCtx, occ(), day)
    expect(p).not.toBeNull()
    expect(p!.new_court_num).toBe(4) // court 4 preferred + free
    expect(p!.all_court_nums).toEqual([3, 4])
    expect(p!.new_max).toBe(10) // two courts hold 10 (Ron, 2026-11-13)
    expect(p!.per_court).toBe(5)
  })

  it('returns null when the occurrence already spans the max courts', () => {
    const p = buildProposal(wlCtx, occ({ courts_text: 'Court #1, #2, #3, #4' }), [])
    expect(p).toBeNull()
  })

  it('returns null when every court is occupied during the window', () => {
    const day = [item(INT, 1, 9, 1), item(AI, 2, 9, 2), item(INT, 3, 9, 3), item(AI, 4, 9, 4)]
    expect(buildProposal(wlCtx, occ(), day)).toBeNull()
  })
})

describe('buildAlertEmbed', () => {
  it('renders the expansion proposal with the waitlist + risk', () => {
    const p = buildProposal(wlCtx, occ(), [item(INT, 1, 9, 3, 5)])!
    const payload = buildAlertEmbed(wlCtx, occ(), p) as {
      embeds: { title: string; description: string }[]
    }
    const e = payload.embeds[0]
    expect(e.title).toContain('Waitlist')
    expect(e.description).toContain('2 on waitlist')
    expect(e.description).toContain('!expand 55')
  })
})

// ── checkinPast ───────────────────────────────────────────────────────────────

describe('runCheckinPast', () => {
  const candidates = [
    { res_id: '900', event_id: INT, date: '2026-07-02', date_text: 'Thu, Jul 2', registrations: '4 / 5' },
    { res_id: '901', event_id: AI, date: '2026-07-01', date_text: 'Wed, Jul 1', registrations: 'FULL (5) WL (0)' },
  ]

  it('dry run lists candidates and checks in nobody', async () => {
    let checkinCalls = 0
    const cr = {
      checkinScan: async () => candidates,
      checkin: async () => {
        checkinCalls++
        return { success: true, checked_in: 1, total: 1, names: [], error: null }
      },
    } as never
    const s = await runCheckinPast(cr, { policy })
    expect(s.candidates).toHaveLength(2)
    expect(s.occurrences_processed).toBe(0)
    expect(checkinCalls).toBe(0)
  })

  it('execute checks in each occurrence and tallies members', async () => {
    const cr = {
      checkinScan: async () => candidates,
      checkin: async () => ({ success: true, checked_in: 3, total: 3, names: ['A B'], error: null }),
    } as never
    const s = await runCheckinPast(cr, { policy, execute: true })
    expect(s.occurrences_processed).toBe(2)
    expect(s.members_checked_in).toBe(6) // 3 per occurrence × 2
  })
})

// `executeChanges` had no test at all, which is how its cancel went years without
// ever working: it sent only `res_id`, and `POST /cancel` needs the parent event
// and the date too, so every attempt came back 422. One test at the boundary.
describe('fixImbalance executeChanges', () => {
  it('cancels with the occurrence, the parent event AND the date', async () => {
    const sent: Array<Record<string, unknown>> = []
    const cr = {
      cancel: async (req: Record<string, unknown>) => {
        if (!req.event_id || !req.date) {
          throw new Error(`POST /cancel -> 422: event_id and date are required`)
        }
        sent.push(req)
        return { success: true }
      },
      book: async () => ({ success: true, occurrence_id: 1 }),
    } as never

    await executeChanges(
      cr,
      [
        {
          action: 'cancel',
          date_str: '12/9/2026',
          dow: 'Wednesday',
          event_id: 1672774,
          occurrence_id: 63119172,
          description: 'Cancel extra AI at 5:00 PM (Court #1)',
        },
      ] as never,
    )

    expect(sent).toHaveLength(1)
    expect(sent[0].res_id).toBe('63119172')
    expect(sent[0].event_id).toBe('1672774')
    expect(sent[0].date).toBe('12/9/2026')
  })
})

describe('fixImbalance leaves courts a person changed after it (D-0354 rule 3)', () => {
  it('books, remembers the court, then will not cancel it once a person has changed its courts', async () => {
    let written: CourtsWritten = {}
    const memory = { load: () => written, save: (l: CourtsWritten) => void (written = l) }
    const cancelled: string[] = []
    const cr = {
      book: async () => ({ success: true, occurrence_id: 77 }),
      cancel: async (r: { res_id: string }) => (cancelled.push(r.res_id), { success: true }),
    } as never
    await executeChanges(
      cr,
      [{ action: 'book', date_str: '12/9/2026', dow: 'Wednesday', event_id: 5, start_time: '5:00 PM', end_time: '7:00 PM', court_id: 1, court_num: 2, description: 'Book Intermediate' }] as never,
      () => {},
      memory,
    )
    expect(written['fix-imbalance|77'].courts).toBe('2')

    const lines: string[] = []
    const cancel = (live: number[]) =>
      executeChanges(
        cr,
        [{ action: 'cancel', date_str: '12/9/2026', dow: 'Wednesday', event_id: 5, occurrence_id: 77, live_courts: live, description: 'Cancel extra AI' }] as never,
        (m) => void lines.push(m),
        memory,
      )
    await cancel([2, 3]) // a person added court 3
    expect(cancelled).toEqual([])
    expect(lines.some((l) => l.includes('was #2') && l.includes('now #2, #3'))).toBe(true)
    await cancel([2]) // as the sweep left it
    expect(cancelled).toEqual(['77'])
  })
})
