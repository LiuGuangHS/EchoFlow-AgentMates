import '../../preload.ts'
import { expect, spyOn, test } from 'bun:test'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as config from './config.js'
import { getDoctorDiagnostic } from './doctorDiagnostic.js'
import * as exec from './execFileNoThrow.js'
import * as ripgrep from './ripgrep.js'
import * as managed from './settings/managedPath.js'

test('Doctor distinguishes an unavailable ripgrep from an untested executable', async () => {
  using global = spyOn(config, 'getGlobalConfig').mockReturnValue(config.DEFAULT_GLOBAL_CONFIG)
  using policy = spyOn(managed, 'getManagedFilePath').mockReturnValue(join(tmpdir(), crypto.randomUUID()))
  using npm = spyOn(exec, 'execFileNoThrow').mockResolvedValue({ code: 1, stdout: '', stderr: '' })
  using status = spyOn(ripgrep, 'getRipgrepStatus').mockReturnValue({
    mode: 'unavailable', path: '', working: null,
  })
  const previous = process.env.NODE_ENV
  try {
    process.env.NODE_ENV = 'development'
    expect((await getDoctorDiagnostic()).ripgrepStatus).toEqual({
      mode: 'unavailable', working: false, systemPath: null,
    })

    status.mockReturnValue({ mode: 'system', path: '/tools/rg', working: null })
    expect((await getDoctorDiagnostic()).ripgrepStatus).toEqual({
      mode: 'system', working: true, systemPath: '/tools/rg',
    })
    status.mockReturnValue({ mode: 'builtin', path: '/vendor/rg', working: false })
    expect((await getDoctorDiagnostic()).ripgrepStatus).toEqual({
      mode: 'builtin', working: false, systemPath: null,
    })
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = previous
  }
})
