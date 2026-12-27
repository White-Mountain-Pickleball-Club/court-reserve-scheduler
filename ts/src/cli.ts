import 'dotenv/config'
import { resolve } from 'node:path'
import { CourtReserveClient } from './cr/client'
import { DiscordRest } from './discord/rest'
import { loadPolicy } from './policy'
import { recommend, recommendLlm, toDict } from './recommender'
import { runScheduler } from './scheduler'
import { runCatchUp } from './jobs/catchUp'
import { fileCourtsWrittenMemory, fileReportedMemory, fileSeenMemory, fileYieldedMemory, needsAttention, runPatternGaps } from './jobs/patternGaps'
import { gapCounts } from './discord/notify'
import { runCapacityHeal } from './jobs/capacityDrift'
import { heldPath, approvalPath, fileContractMemory, runContractTime } from './jobs/contractTime'
import { existsSync, readFileSync } from 'node:fs'

const baseUrl = process.env.CRAPI_URL ?? 'http://localhost:8787'
const apiKey = process.env.CRAPI_KEY ?? ''

function makeCr(): CourtReserveClient {
  return new CourtReserveClient(baseUrl, apiKey)
}

function logsDir(): string {
  return process.env.CR_LOGS_DIR ?? resolve(process.cwd(), '..', 'logs')
}

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2)
  const flags = new Set(args.filter((a) => a.startsWith('--')))
  const positional = args.filter((a) => !a.startsWith('--'))

  switch (cmd) {
    case 'health': {
      const ok = await makeCr().health()
      console.log(ok ? 'ok' : 'DOWN')
      process.exit(ok ? 0 : 1)
      break
    }

    case 'fetch': {
      const [start, end] = positional
      if (!start) {
        console.error('usage: fetch <M/D/YYYY> [end]')
        process.exit(1)
      }
      const items = await makeCr().schedule(start, end ?? start)
      console.log(`${items.length} item(s) via ${baseUrl}:`)
      for (const it of items) {
        console.log(` - ${it.StartDateTime ?? '?'}  ${it.EventName ?? ''}  courts=${it.Courts ?? ''}`)
      }
      break
    }

    case 'recommend': {
      // Compute + PRINT recommendations (no Discord, no pending). Good for dev and
      // for the Phase 6 shadow-diff against the Python recommender.
      const [date] = positional
      if (!date) {
        console.error('usage: recommend <M/D/YYYY> [--llm]')
        process.exit(1)
      }
      const policy = loadPolicy()
      const items = await makeCr().schedule(date, date)
      const { recommendations, stats } = flags.has('--llm')
        ? await recommendLlm(items, date, policy, { historyPath: `${logsDir()}/../history/history_latest.json` })
        : recommend(items, date, policy)
      console.log(JSON.stringify({ stats, recommendations: recommendations.map(toDict) }, null, 2))
      break
    }

    case 'schedule': {
      // Default: generate → book directly (silent, no Discord approval gate).
      // --recommend reverts to the Discord post + approval flow; --dry-run previews.
      const [date] = positional
      if (!date) {
        console.error('usage: schedule <M/D/YYYY> [--recommend] [--dry-run] [--no-llm]')
        process.exit(1)
      }
      const autoBook = !flags.has('--recommend') && !flags.has('--dry-run')
      if (!autoBook) {
        for (const k of ['DISCORD_WEBHOOK_URL']) {
          if (!process.env[k]) {
            console.error(`${k} required for --recommend (use "recommend" for a Discord-free preview)`)
            process.exit(1)
          }
        }
      }
      const rest = new DiscordRest({
        botToken: process.env.DISCORD_BOT_TOKEN ?? '',
        channelId: process.env.DISCORD_CHANNEL_ID ?? '',
        webhookUrl: process.env.DISCORD_WEBHOOK_URL ?? '',
      })
      const result = await runScheduler(
        date,
        {
          cr: makeCr(),
          rest,
          policy: loadPolicy(),
          pendingPath: resolve(logsDir(), 'pending_approval.json'),
          historyPath: resolve(logsDir(), '..', 'history', 'history_latest.json'),
          log: (m) => console.log(`${new Date().toISOString()}  ${m}`),
        },
        { dryRun: flags.has('--dry-run'), llm: !flags.has('--no-llm'), autoBook },
      )
      if (autoBook) {
        console.log(`Done: booked ${result.booked ?? 0}, failed ${result.failed ?? 0} for ${date}`)
        // A run that was meant to book and booked nothing is a failed run — exit
        // non-zero so launchd's err log and the heartbeat wrapper both see it.
        if ((result.booked ?? 0) === 0 && result.recommendations.length > 0) {
          console.error(`schedule ${date}: 0 of ${result.recommendations.length} recommendation(s) booked`)
          process.exit(1)
        }
      } else {
        console.log(`Done: ${result.recommendations.length} rec(s), source=${result.stats.rec_source}`)
      }
      break
    }

    case 'catch-up': {
      // Walk today..today+14, flag dates the daily job left empty / missed /
      // thin, and (with --book) re-run the normal recommend+book path for the
      // empty + missed dates only — the #50 recovery path, scheduled at 8:30.
      const rest = new DiscordRest({
        botToken: process.env.DISCORD_BOT_TOKEN ?? '',
        channelId: process.env.DISCORD_CHANNEL_ID ?? '',
        webhookUrl: process.env.DISCORD_WEBHOOK_URL ?? '',
      })
      const result = await runCatchUp(
        makeCr(),
        {
          rest,
          policy: loadPolicy(),
          pendingPath: resolve(logsDir(), 'pending_approval.json'),
          historyPath: resolve(logsDir(), '..', 'history', 'history_latest.json'),
          log: (m) => console.log(`${new Date().toISOString()}  ${m}`),
        },
        {
          book: flags.has('--book'),
          bookThin: flags.has('--book-thin'),
          courtsWritten: fileCourtsWrittenMemory(undefined, (m) => console.log(m)),
          logsDir: logsDir(),
          log: (m) => console.log(m),
        },
      )
      const flagged = result.days.filter((d) => d.status !== 'ok')
      const reBooked = result.booked.filter((b) => !b.error && b.booked > 0).length
      console.log(`Done: ${flagged.length} day(s) flagged` + (reBooked ? `, ${reBooked} re-booked` : ''))
      // Unreadable days or a failed re-book are a failed run: exit non-zero so
      // the wrapper withholds the heartbeat and launchd's err log shows it.
      if (result.days.some((d) => d.status === 'unknown') || result.booked.some((b) => b.error)) {
        process.exit(1)
      }
      break
    }

    case 'pattern-gaps': {
      // Does every standing session actually EXIST on the calendar? catch-up measures a
      // day's court-hours and cannot see one missing session (jobs/patternGaps.ts).
      // With --fix it books what it can and alarms about the rest (Ron, 2026-10-13).
      const rest = new DiscordRest({
        botToken: process.env.DISCORD_BOT_TOKEN ?? '',
        channelId: process.env.DISCORD_CHANNEL_ID ?? '',
        webhookUrl: process.env.DISCORD_WEBHOOK_URL ?? '',
      })
      const log = (m: string): void => console.log(`${new Date().toISOString()}  ${m}`)
      const result = await runPatternGaps(
        makeCr(),
        // The memory of what earlier runs saw — a session a person removed or narrowed is
        // never put back (daemon D-0315). Always passed here; only a test runs without it.
        { rest, policy: loadPolicy(), log, memory: fileSeenMemory(undefined, log), courtsWritten: fileCourtsWrittenMemory(undefined, log), reported: fileReportedMemory(undefined, log), yielded: fileYieldedMemory(undefined, log), logsDir: logsDir() },
        { fix: flags.has('--fix'), preview: flags.has('--preview') },
      )
      if (flags.has('--preview')) {
        // What a run with priority levels on would do. Nothing was written anywhere.
        for (const g of result.gaps) console.log(JSON.stringify(g))
        break
      }
      const filled = result.gaps.filter((g) => g.status === 'booked' || g.status === 'widened').length
      const open = result.gaps.filter(
        (g) => g.status === 'no_event' || g.status === 'no_court' || g.status === 'failed',
      ).length
      console.log(
        `Done: ${result.daysScanned} days, ${result.gaps.length} gap(s) — ${filled} filled, ${open} still open (${gapCounts(result.gaps)})` +
          (result.patternsLive ? '' : `  [patterns from ${result.patternsSource}, nothing booked]`) +
          (result.baseline ? '  [first run with memory: calendar recorded as it stands, nothing booked]' : ''),
      )
      // Anything a human must deal with exits non-zero: the wrapper withholds the heartbeat
      // and the fleet watchdog alarms even if Discord is never read.
      if (needsAttention(result)) process.exit(1)
      break
    }

    case 'capacity': {
      // Does every play session's cap match the courts it holds? (Ron, 2026-11-13:
      // 5 / 10 / 14 / 18 for 1 / 2 / 3 / 4 courts, minimum 4.) Reads only unless
      // --fix is given. The scheduled home of this is the five-times-a-day waitlist
      // job; this command is for a one-off sweep and for proving a change.
      const rest = new DiscordRest({
        botToken: process.env.DISCORD_BOT_TOKEN ?? '',
        channelId: process.env.DISCORD_CHANNEL_ID ?? '',
        webhookUrl: process.env.DISCORD_WEBHOOK_URL ?? '',
      })
      const log = (m: string): void => console.log(`${new Date().toISOString()}  ${m}`)
      const daysIdx = args.indexOf('--days')
      const result = await runCapacityHeal(makeCr(), flags.has('--quiet') ? null : rest, {
        fix: flags.has('--fix'),
        days: daysIdx >= 0 ? Number(args[daysIdx + 1]) : undefined,
        policy: loadPolicy(),
        log,
        alwaysReport: flags.has('--report'),
      })
      // A row the scan called `fixable` KEEPS that verdict after it is written — the
      // verdict is the scan's, not the outcome. So "still off the table" is the fixable
      // rows minus the ones actually put right, or the first --fix run would end by
      // claiming all 31 of the sessions it had just corrected were still wrong.
      const drifted = result.rows.filter((r) => r.verdict === 'fixable' && r.fixed !== true).length
      console.log(
        `Done: ${result.rows.length} occurrence(s) over ${result.scannedEvents} event(s) — ` +
          `${result.fixed.length} put right, ${result.failed.length} failed, ` +
          `${result.reported.length} held back, ${drifted} still off the table`,
      )
      // A failed write, or drift left in place without --fix, is something a human
      // must deal with — the wrapper withholds the heartbeat and the watchdog alarms.
      if (result.failed.length || (!flags.has('--fix') && drifted)) process.exit(1)
      break
    }

    case 'contract-time': {
      // The 48h / 24h court checks on Contract Time events, and the email to the owner
      // (scheduler#137). DRY by default: it acts only with --live AND the approval file that
      // records Ron's press on the words card. Hourly under launchd.
      const log = (m: string): void => console.log(`${new Date().toISOString()}  ${m}`)
      const approved = existsSync(approvalPath())
      if (flags.has('--live') && !approved) {
        log(`--live given but ${approvalPath()} does not exist — the words card has not been pressed. Running DRY.`)
      }
      const live = flags.has('--live') && approved
      const rest = new DiscordRest({
        botToken: process.env.DISCORD_BOT_TOKEN ?? '',
        channelId: process.env.DISCORD_CHANNEL_ID ?? '',
        webhookUrl: process.env.DISCORD_WEBHOOK_URL ?? '',
      })
      // Mixed Contract Time halves held out until they are judged together (D-0352). A held file that
      // cannot be read stops the run: acting on a half because the hold was unreadable is the harm.
      let held: Set<number> = new Set()
      if (existsSync(heldPath())) {
        held = new Set((JSON.parse(readFileSync(heldPath(), 'utf8')).event_ids as unknown[]).map(Number))
        log(`holding ${held.size} event(s) out of the checks: ${[...held].join(', ')}`)
      }
      const result = await runContractTime(makeCr(), { live, rest, memory: fileContractMemory(undefined, log), courtsWritten: fileCourtsWrittenMemory(undefined, log), log, held })
      console.log(`Done: ${result.rows.length} occurrence(s), ${result.failures} failure(s)` + (live ? '' : '  [dry run]'))
      // A failed read, release or send is something a person must look at: exit non-zero so the
      // wrapper withholds the heartbeat and the watchdog alarms.
      if (result.failures) process.exit(1)
      break
    }

    default:
      console.error('commands:')
      console.error('  health                      — is the courtreserve-api service up?')
      console.error('  fetch <start> [end]         — pull the live CR schedule (M/D/YYYY)')
      console.error('  recommend <date> [--llm]    — compute + print recs (no Discord)')
      console.error('  schedule <date> [--dry-run] — generate, post to Discord, save pending approval')
      console.error('  catch-up [--book] [--book-thin] — flag/re-book empty or missed dates in the 14-day horizon')
      console.error('  pattern-gaps [--fix]        — is every STANDING session on the calendar? (--fix books what it can; --preview shows what priority levels would do and writes nothing)')
      console.error('  capacity [--fix] [--days N] — does every play session hold the right number of people? (--fix writes the table back)')
      console.error('  contract-time [--live]      — Contract Time 48h/24h court checks + owner email (dry unless --live and approved)')
      process.exit(1)
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
