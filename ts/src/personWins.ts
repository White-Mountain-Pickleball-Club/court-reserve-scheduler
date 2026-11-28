/**
 * A person's later change beats a machine's (daemon D-0354 rule 3).
 *
 * Every sweep that writes the courts of a session remembers what it LAST WROTE, per writer and
 * per occurrence. On its next visit, if the live courts are not what it left, a person changed
 * them after the sweep — it skips, logs one line naming the session and both values, and never
 * overwrites. Pure functions only: the file-backed memory lives beside `fileLedgerMemory`
 * (`jobs/patternGaps.ts`), so this module imports nothing from the jobs.
 *
 * Writers are namespaced so one sweep's memory never blocks another: the size sweep must not
 * stop healing a cap because the pattern sweep once widened the same session.
 */

export type CourtsWriter = 'capacity' | 'pattern-gaps' | 'contract-time' | 'catch-up' | 'fix-imbalance'

/** `${writer}|${occurrence or date key}` → the courts that writer last left there. */
export type CourtsWritten = Record<string, { date: string; courts: string }>

export interface CourtsWrittenMemory {
  load(): CourtsWritten | null
  save(ledger: CourtsWritten): void
}

/** The memory could not be written. The run must fail loudly, never complete silently. */
export class CourtsWrittenMemoryError extends Error {}

/** Canonical form of a set of courts: sorted, de-duplicated, "1,2". Empty for none. */
export function courtsKey(nums: Iterable<number>): string {
  return [...new Set(nums)].sort((a, b) => a - b).join(',')
}

const writtenKey = (writer: CourtsWriter, id: string | number): string => `${writer}|${id}`

/** Was anything written under this key? (For writers that remember a day, not courts.) */
export const lastWrite = (ledger: CourtsWritten, writer: CourtsWriter, id: string | number) => ledger[writtenKey(writer, id)]

const label = (key: string): string => (key ? key.split(',').map((n) => `#${n}`).join(', ') : 'none')

export interface PersonChange {
  /** What the sweep last left, e.g. "#1, #2". */
  was: string
  /** What is there now. */
  now: string
}

/**
 * Did a person change this occurrence's courts after `writer` last set them? Null when the
 * writer has never written it (nothing to defend) or the courts are as it left them.
 */
export function personChangedCourts(
  ledger: CourtsWritten,
  writer: CourtsWriter,
  id: string | number,
  liveCourts: Iterable<number>,
): PersonChange | null {
  const last = ledger[writtenKey(writer, id)]
  if (!last) return null
  const now = courtsKey(liveCourts)
  return last.courts === now ? null : { was: label(last.courts), now: label(now) }
}

/** The one log line a skipped write leaves: the session and both values. */
export function personWinsLine(writer: CourtsWriter, session: string, change: PersonChange): string {
  return `${writer}: left ${session} alone — courts changed by hand since this sweep set them (was ${change.was}, now ${change.now})`
}

/** Record what `writer` just left on an occurrence. Mutates and returns the ledger. */
export function rememberCourts(
  ledger: CourtsWritten,
  writer: CourtsWriter,
  id: string | number,
  date: string,
  courts: Iterable<number>,
): CourtsWritten {
  ledger[writtenKey(writer, id)] = { date, courts: courtsKey(courts) }
  return ledger
}

/** Drop entries for days already gone; a past session is never written again. */
export function pruneWritten(ledger: CourtsWritten, todayYmd: string): CourtsWritten {
  const out: CourtsWritten = {}
  for (const [k, e] of Object.entries(ledger)) if (e.date >= todayYmd) out[k] = e
  return out
}

/** Save, converting any failure to a loud one (the run exits non-zero; no heartbeat). */
export function saveWritten(memory: CourtsWrittenMemory, ledger: CourtsWritten): void {
  try {
    memory.save(ledger)
  } catch (e) {
    throw new CourtsWrittenMemoryError(`courts-written memory could not be written: ${e instanceof Error ? e.message : String(e)}`)
  }
}
