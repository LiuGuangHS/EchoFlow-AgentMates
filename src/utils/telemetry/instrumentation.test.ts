import { expect, spyOn, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createSandboxedTestEnvironment,
  removeTestSandbox,
} from '../../../scripts/pr/test-environment.js'

const scenario = process.env.TELEMETRY_TEST_SCENARIO
const interval = 54_321

if (!scenario) {
  // SDK globals, exit listeners and the cleanup registry are process-wide.
  for (const signal of ['metrics', 'logs', 'traces', 'success']) {
    const title =
      signal === 'success'
        ? 'telemetry exports and shuts down on the first attempt'
        : `telemetry can retry after ${signal} setup fails`
    test(title, () => {
      const home = mkdtempSync(join(tmpdir(), 'telemetry-init-'))
      try {
        const child = Bun.spawnSync([
          process.execPath, '--no-env-file', '--no-install',
          '--feature=TRANSCRIPT_CLASSIFIER',
          ...(signal === 'metrics' ? ['--feature=PERFETTO_TRACING'] : []),
          ...(signal === 'traces' ? ['--feature=ENHANCED_TELEMETRY_BETA'] : []),
          'test', '--isolate', '--preload', './preload.ts', '--timeout=20000',
          import.meta.path,
        ], {
          cwd: join(import.meta.dir, '../../..'),
          env: createSandboxedTestEnvironment(home, {
            TELEMETRY_TEST_SCENARIO: signal,
            CLAUDE_CODE_SIMPLE: '1',
            CLAUDE_CODE_USE_BEDROCK: '1',
            CLAUDE_CODE_ENABLE_TELEMETRY: '1',
            CLAUDE_CODE_PERFETTO_TRACE: join(home, 'trace.json'),
            CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: '1',
            OTEL_METRICS_EXPORTER: 'console',
            OTEL_METRIC_EXPORT_INTERVAL: String(interval),
            OTEL_LOGS_EXPORTER: 'console',
            OTEL_TRACES_EXPORTER: signal === 'traces' ? 'console' : 'invalid',
          }),
          timeout: 15_000,
        })
        expect(child.exitCode, child.stderr.toString()).toBe(0)
      } finally {
        removeTestSandbox(home, 'telemetry-init')
      }
    })
  }
} else {
  test('telemetry owns one reader and one set of registrations', async () => {
    const { diag, trace } = await import('@opentelemetry/api')
    const { logs } = await import('@opentelemetry/api-logs')
    const { ConsoleMetricExporter } = await import('@opentelemetry/sdk-metrics')
    const { BasicTracerProvider } = await import('@opentelemetry/sdk-trace-base')
    const state = await import('../../bootstrap/state.js')
    const { runCleanupFunctions } = await import('../cleanupRegistry.js')
    const { initializeTelemetry, flushTelemetry } = await import(
      './instrumentation.js'
    )
    using intervals = spyOn(globalThis, 'setInterval')
    using cleared = spyOn(globalThis, 'clearInterval')
    using diagnostics = spyOn(diag, 'setLogger')
    using tracers = spyOn(trace, 'setGlobalTracerProvider')
    using exportMetrics = spyOn(ConsoleMetricExporter.prototype, 'export')
    using shutdownTraces = spyOn(BasicTracerProvider.prototype, 'shutdown')
    const initialLogger = logs.getLoggerProvider()
    const activeIntervals = (duration?: number) =>
      intervals.mock.calls.filter(([, ms], i) => {
        if (duration !== undefined && ms !== duration) return false
        const handle = intervals.mock.results[i]?.value
        return !cleared.mock.calls.some(([timer]) => timer === handle)
      }).length
    const snapshot = () => ({
      readers: activeIntervals(interval),
      meter: state.getMeterProvider() !== null,
      logger: state.getLoggerProvider() !== null,
      eventLogger: state.getEventLogger() !== null,
      tracer: state.getTracerProvider() !== null,
      globalLogger: logs.getLoggerProvider() !== initialLogger,
      globalTracers: tracers.mock.calls.length,
      diagnostics: diagnostics.mock.calls.length,
      beforeExit: process.listenerCount('beforeExit'),
      exit: process.listenerCount('exit'),
    })
    const initial = snapshot()
    if (scenario === 'metrics') {
      // Perfetto starts independently and should survive the OTel retry exactly once.
      initial.beforeExit++
      initial.exit++
      process.env.OTEL_METRIC_EXPORT_INTERVAL = '0'
      await expect(initializeTelemetry()).rejects.toThrow(
        'exportIntervalMillis must be greater than 0',
      )
      process.env.OTEL_METRIC_EXPORT_INTERVAL = String(interval)
    } else if (scenario === 'logs' || scenario === 'traces') {
      const signal = scenario.toUpperCase()
      const key = `OTEL_${signal}_EXPORTER`
      process.env[key] = 'console,invalid'
      await expect(initializeTelemetry()).rejects.toThrow(
        `Unknown exporter type set in ${key} env var: invalid`,
      )
      expect(snapshot()).toEqual(initial)
      // Exercise OTLP setup even on machines with the optional exporters installed.
      process.env[key] = 'otlp'
      process.env.OTEL_EXPORTER_OTLP_PROTOCOL = 'invalid'
      await expect(initializeTelemetry()).rejects.toThrow(
        `Unknown protocol set in OTEL_EXPORTER_OTLP_${signal}_PROTOCOL or OTEL_EXPORTER_OTLP_PROTOCOL env var: invalid`,
      )
      process.env[key] = 'console'
    }
    expect(snapshot()).toEqual(initial)

    const meter = await initializeTelemetry()
    const provider = state.getMeterProvider()
    const logger = state.getLoggerProvider()
    if (!provider || !logger) throw new Error('Missing telemetry provider')
    using shutdown = spyOn(provider, 'shutdown')
    using shutdownLogs = spyOn(logger, 'shutdown')
    try {
      expect(snapshot()).toEqual({
        readers: 1,
        meter: true,
        logger: true,
        eventLogger: true,
        tracer: scenario === 'traces',
        globalLogger: true,
        globalTracers: scenario === 'traces' ? 1 : 0,
        diagnostics: 1,
        beforeExit: initial.beforeExit + 1,
        exit: initial.exit + 1,
      })
      expect(logs.getLoggerProvider()).toBe(logger)
      meter.createCounter('fixture.count').add(1)
      await flushTelemetry()
      expect(exportMetrics).toHaveBeenCalledTimes(1)
    } finally {
      await runCleanupFunctions()
    }
    expect(activeIntervals()).toBe(0)
    expect(shutdown).toHaveBeenCalledTimes(1)
    expect(shutdownLogs).toHaveBeenCalledTimes(1)
    expect(shutdownTraces).toHaveBeenCalledTimes(scenario === 'traces' ? 1 : 0)
  })
}
