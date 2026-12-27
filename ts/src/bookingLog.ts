import { resolve } from 'node:path'

/** The daily run writes `booking_log_<date with / → ->.json` using the date
 *  string it was GIVEN — launchd passes `10/14/2026` (zero-padded, from
 *  `date +%m/%d/%Y`), a hand run may pass `10/5/2026`. Accept both spellings. */
export function bookingLogCandidates(logsDir: string, date: string): string[] {
  const [m, d, y] = date.split('/')
  const pad = (s: string) => s.padStart(2, '0')
  const unpad = (s: string) => String(Number(s))
  const spellings = new Set([
    `${pad(m)}-${pad(d)}-${y}`,
    `${unpad(m)}-${unpad(d)}-${y}`,
    `${pad(m)}-${unpad(d)}-${y}`,
    `${unpad(m)}-${pad(d)}-${y}`,
  ])
  return [...spellings].map((s) => resolve(logsDir, `booking_log_${s}.json`))
}
