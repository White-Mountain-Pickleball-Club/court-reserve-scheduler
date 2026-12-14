import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

/** #163: launchd does not fire a calendar time the machine was off, so a reboot at 08:49 lost all three morning jobs. */
const OPS = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'ops')
let tmp: string

const stamp = new Date().toLocaleDateString('en-CA') // YYYY-MM-DD, local — what `date '+%Y-%m-%d'` prints
const boot = (nowHm: string) =>
  spawnSync('bash', [resolve(OPS, 'run-boot-catchup.sh')], {
    env: {
      ...process.env,
      TMPDIR: tmp,
      CR_STATE_DIR: resolve(tmp, 'state'),
      WMPC_NOW_HM: nowHm,
      WMPC_BOOT_SCHEDULER_CMD: `echo scheduler >> ${tmp}/ran; source ${OPS}/ran-today.sh; CR_STATE_DIR=${tmp}/state ran_today_mark scheduler`,
      WMPC_BOOT_CATCHUP_CMD: `echo catch-up >> ${tmp}/ran; source ${OPS}/ran-today.sh; CR_STATE_DIR=${tmp}/state ran_today_mark catch-up`,
      WMPC_BOOT_GAPS_CMD: `echo pattern-gaps >> ${tmp}/ran; source ${OPS}/ran-today.sh; CR_STATE_DIR=${tmp}/state ran_today_mark pattern-gaps`,
    },
    encoding: 'utf8',
  })
const ran = (): string[] => (existsSync(`${tmp}/ran`) ? readFileSync(`${tmp}/ran`, 'utf8').trim().split('\n') : [])

beforeEach(() => { tmp = mkdtempSync(resolve(tmpdir(), 'boot-')) })
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

describe('boot catch-up', () => {
  it('woken at 09:00 with nothing run: all three morning jobs run, in order, once', () => {
    expect(boot('0900').status).toBe(0)
    expect(ran()).toEqual(['scheduler', 'catch-up', 'pattern-gaps'])
    // The next 15-minute tick finds all three marked and does nothing.
    boot('0915')
    expect(ran()).toEqual(['scheduler', 'catch-up', 'pattern-gaps'])
  })

  it('before the jobs are due it does nothing', () => {
    boot('0750')
    expect(ran()).toEqual([])
  })

  it('a job launchd already started today is not run again', () => {
    spawnSync('bash', ['-c', `source ${OPS}/ran-today.sh; CR_STATE_DIR=${tmp}/state ran_today_mark scheduler`])
    boot('0905')
    expect(ran()).toEqual(['catch-up', 'pattern-gaps'])
  })

  it('only the jobs whose time has passed run', () => {
    boot('0845')
    expect(ran()).toEqual(['scheduler', 'catch-up'])
  })

  it('a lock held by a tick still booking makes this one a no-op', () => {
    spawnSync('mkdir', [`${tmp}/wmpc-boot-catchup.lock`])
    boot('0930')
    expect(ran()).toEqual([])
  })

  it('the daily wrappers leave the marker the boot job reads', () => {
    spawnSync('bash', [resolve(OPS, 'run-catch-up.sh')], {
      env: { ...process.env, CR_STATE_DIR: resolve(tmp, 'state'), WMPC_CATCHUP_CMD: 'true', WMPC_DAEMON_DIR: tmp },
    })
    expect(existsSync(`${tmp}/state/daily-runs/catch-up-${stamp}`)).toBe(true)
  })
})
