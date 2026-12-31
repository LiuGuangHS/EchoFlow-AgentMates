// @vitest-environment node

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  assertElectronOutputIdle,
  findRunningElectronOutputProcesses,
  parseProcessSnapshots,
  readProcessSnapshots,
} from './electron-output-guard'

const { execFileSync, readdirSync, readlinkSync } = vi.hoisted(() => ({
  execFileSync: vi.fn(),
  readdirSync: vi.fn(),
  readlinkSync: vi.fn(),
}))
vi.mock('node:child_process', () => ({ execFileSync }))
vi.mock('node:fs', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs')>(),
  readdirSync,
  readlinkSync,
}))

afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllEnvs()
})

const outputDir = path.resolve('build-artifacts', 'electron')
const bundledMainCommand = path.join(
  outputDir,
  'mac-arm64',
  'EchoFlow AgentMates.app',
  'Contents',
  'MacOS',
  'EchoFlow AgentMates',
)
const bundledSidecarCommand = path.join(
  outputDir,
  'mac-arm64',
  'EchoFlow AgentMates.app',
  'Contents',
  'Resources',
  'app.asar.unpacked',
  'src-tauri',
  'binaries',
  'agentmates-sidecar server',
)
const scriptsDir = import.meta.dirname

describe('Electron output guard', () => {
  it('parses the ps process table into individual snapshots', () => {
    expect(parseProcessSnapshots([
      '  20641 /workspace/EchoFlow AgentMates.app/Contents/MacOS/EchoFlow AgentMates',
      '    321 /usr/bin/example --flag',
      '',
    ].join('\n'))).toEqual([
      {
        pid: 20641,
        command: '/workspace/EchoFlow AgentMates.app/Contents/MacOS/EchoFlow AgentMates',
      },
      { pid: 321, command: '/usr/bin/example --flag' },
    ])
  })

  it('finds a packaged app main process running from the output directory', () => {
    const processes = findRunningElectronOutputProcesses(outputDir, [
      {
        pid: 20641,
        command: bundledMainCommand,
      },
      {
        pid: 20656,
        command: bundledSidecarCommand,
      },
      {
        pid: 99,
        command: '/Applications/EchoFlow AgentMates.app/Contents/MacOS/EchoFlow AgentMates',
      },
    ])

    expect(processes).toEqual([
      {
        pid: 20641,
        command: bundledMainCommand,
      },
      {
        pid: 20656,
        command: bundledSidecarCommand,
      },
    ])
  })

  it('fails before cleanup with an actionable message', () => {
    expect(() => assertElectronOutputIdle(outputDir, [{
      pid: 20641,
      command: bundledMainCommand,
    }])).toThrow(/Quit the packaged app before rebuilding.*PID 20641/s)
  })

  it('blocks Linux unpacked apps and their helpers, ignoring arguments and neighboring outputs', () => {
    const root = '/build/中文 project/linux-arm64'
    const main = { pid: 31, command: root + '/linux-arm64-unpacked/echoflow-agentmates' }
    const child = { pid: 32, command: root + '/linux-unpacked/resources/app.asar.unpacked/src-tauri/binaries/agent-desktop' }
    const snapshots = [
      main, child,
      { pid: 33, command: '/usr/bin/node check.js ' + main.command },
      { pid: 34, command: root + '-copy/linux-unpacked/echoflow-agentmates' },
      { pid: 35, command: root.toUpperCase() + '/linux-unpacked/echoflow-agentmates' },
    ]
    expect(findRunningElectronOutputProcesses(root, snapshots)).toEqual([main, child])
    expect(() => assertElectronOutputIdle(root, snapshots)).toThrow(/PID 31: linux-arm64-unpacked.*PID 32:/s)
  })

  it('reads Linux executable links even for relative launches and skips unavailable processes', () => {
    const executable = '/build with spaces/electron/linux-x64-unpacked/agentmates'
    readdirSync.mockReturnValue(['self', '42', '43', '44'])
    readlinkSync.mockImplementation((file: string) => {
      if (file === '/proc/42/exe') return executable
      throw Object.assign(new Error('unavailable'), { code: file === '/proc/43/exe' ? 'ENOENT' : 'EACCES' })
    })
    execFileSync.mockReturnValue('42 ./agentmates --flag\n')
    expect(readProcessSnapshots('linux')).toEqual([{ pid: 42, command: executable }])
    expect(readlinkSync).toHaveBeenCalledTimes(3)
    readlinkSync.mockImplementation(() => { throw new Error('read error') })
    expect(() => readProcessSnapshots('linux')).toThrow('read error')
  })

  it('uses Windows image paths with spaces, CRLF and case-insensitive directory boundaries', () => {
    vi.stubEnv('SystemRoot', 'D:\\Windows')
    const root = 'D:\\打包 路径\\Electron'
    const main = 'd:\\打包 路径\\electron\\win-unpacked\\EchoFlow AgentMates.exe'
    const sidecar = root + '\\win-arm64-unpacked\\resources\\app.asar.unpacked\\src-tauri\\binaries\\agentmates-sidecar-aarch64-pc-windows-msvc.exe'
    execFileSync.mockReturnValue([
      '  51 ' + main,
      '52 ' + sidecar,
      '53 ' + root + '-backup\\win-unpacked\\EchoFlow AgentMates.exe',
      '54 C:\\Other\\win-unpacked\\EchoFlow AgentMates.exe',
      '',
    ].join('\r\n'))
    const snapshots = readProcessSnapshots('win32')
    expect(findRunningElectronOutputProcesses(root, snapshots)).toEqual([
      { pid: 51, command: main },
      { pid: 52, command: sidecar },
    ])
    expect(() => assertElectronOutputIdle(root, snapshots)).toThrow(/PID 51: win-unpacked\/EchoFlow AgentMates\.exe/)
    const [shell, args] = execFileSync.mock.calls[0]!
    expect(shell).toBe('D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    const script = args.at(-1)
    expect(script).toContain('ExecutablePath')
    expect(script).not.toMatch(/CommandLine|Stop-Process|taskkill/i)
  })

  it('propagates a failed Windows process query before cleanup', () => {
    execFileSync.mockImplementation(() => { throw new Error('query unavailable') })
    expect(() => readProcessSnapshots('win32')).toThrow('query unavailable')
  })

  it('keeps the existing macOS bundle check when the test runner uses drive paths', () => {
    const root = 'C:\\work\\electron'
    const app = { pid: 55, command: root + '\\mac\\EchoFlow AgentMates.app\\Contents\\MacOS\\EchoFlow AgentMates' }
    expect(findRunningElectronOutputProcesses(root, [app])).toEqual([app])
  })

  it('allows cleanup when only packaged apps outside the output directory are running', () => {
    expect(() => assertElectronOutputIdle(outputDir, [{
      pid: 99,
      command: '/Applications/EchoFlow AgentMates.app/Contents/MacOS/EchoFlow AgentMates',
    }])).not.toThrow()
  })

  it('guards both direct cleanup and the macOS build before deleting artifacts', () => {
    const cleanSource = readFileSync(path.join(scriptsDir, 'clean-electron-output.ts'), 'utf8')
    const macBuildSource = readFileSync(path.join(scriptsDir, 'build-macos-arm64.sh'), 'utf8')

    expect(cleanSource.indexOf('assertElectronOutputIdle(')).toBeLessThan(
      cleanSource.indexOf('await rm('),
    )
    expect(macBuildSource).toContain(
      'bun run ./scripts/assert-electron-output-idle.ts "${ELECTRON_OUTPUT_DIR}" "${CANONICAL_OUTPUT_DIR}"',
    )
    expect(macBuildSource).not.toContain('rm -rf "${ELECTRON_OUTPUT_DIR}"')
  })
})
