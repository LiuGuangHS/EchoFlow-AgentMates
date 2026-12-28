import { expect, spyOn, test } from 'bun:test'
import { checkStatus } from '../../server/api/computer-use.js'
import * as commands from '../execFileNoThrow.js'
import * as bridge from './cuHelperBridge.js'
import { runCuHelperStatusWorker } from './cuHelperStatusWorker.js'

test('the settings status probe reads each helper outcome and checks permissions only for a ready binary', async () => {
  const launch = spyOn(bridge, 'resolveCuHelperLaunchStatus')
  const stdout = spyOn(Bun, 'write')
  const exec = spyOn(commands, 'execFileNoThrow')
  try {
    for (const status of [
      { binary: '/fixture/User Apps/助手.app/Contents/MacOS/helper', reason: null },
      { binary: null, reason: 'helper_signature_invalid' },
      { binary: null, reason: 'helper_prepare_failed' },
      { binary: null, reason: 'helper_missing' },
    ] as const) {
      launch.mockReturnValue(status)
      const flushed = Promise.withResolvers<number>()
      stdout.mockClear()
      stdout.mockReturnValue(flushed.promise)
      let completed = false
      const pending = runCuHelperStatusWorker().then(() => { completed = true })
      await Promise.resolve()
      let reply: string
      try {
        expect(completed).toBe(false)
        expect(stdout).toHaveBeenCalledTimes(1)
        const [destination, payload] = stdout.mock.calls[0]!
        expect(Object.is(destination, Bun.stdout)).toBe(true)
        reply = String(payload)
        expect(JSON.parse(reply)).toEqual(status)
      } finally {
        flushed.resolve(Buffer.byteLength(JSON.stringify(status)))
        await pending
      }
      expect(completed).toBe(true)

      // Pass the worker's exact stdout to the server parser without launching a helper.
      exec.mockClear()
      exec.mockResolvedValue({ code: 0, stdout: reply, stderr: '' })
      let probes = 0
      const permissions = { accessibility: true, screenRecording: false, error: null }
      const result = await checkStatus({
        platform: 'darwin',
        detectMacosProductVersion: async () => '14.4',
        isMacosRuntimeSupported: () => true,
        checkPermissions: async () => {
          probes++
          return permissions
        },
      })
      expect(exec).toHaveBeenCalledTimes(1)
      expect(result.cuHelper).toEqual({
        available: status.binary !== null,
        supported: true,
        minimumMacosVersion: '14.4',
        reason: status.reason,
      })
      expect(probes).toBe(status.binary ? 1 : 0)
      expect(result.permissions).toEqual(status.binary
        ? permissions
        : { accessibility: null, screenRecording: null, error: null })
    }
  } finally {
    exec.mockRestore()
    stdout.mockRestore()
    launch.mockRestore()
  }
})

test('the status worker propagates a failed stdout write instead of reporting success', async () => {
  const launch = spyOn(bridge, 'resolveCuHelperLaunchStatus').mockReturnValue({ binary: null, reason: 'helper_missing' })
  const error = new Error('closed status pipe')
  const stdout = spyOn(Bun, 'write').mockRejectedValue(error)
  try {
    await expect(runCuHelperStatusWorker()).rejects.toBe(error)
    expect(stdout).toHaveBeenCalledTimes(1)
  } finally {
    stdout.mockRestore()
    launch.mockRestore()
  }
})
