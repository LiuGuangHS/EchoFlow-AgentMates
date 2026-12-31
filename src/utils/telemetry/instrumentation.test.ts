import type { IMetricReader } from '@opentelemetry/sdk-metrics'
import { expect, mock, spyOn, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createSandboxedTestEnvironment,
  removeTestSandbox,
} from '../../../scripts/pr/test-environment.js'

const scenario = process.env.TELEMETRY_TEST_SCENARIO
const interval = 54_321

async function mockPrometheusExporter() {
  const { MetricReader } = await import('@opentelemetry/sdk-metrics')
  const listeners = new Set<IMetricReader>()
  const start = mock(async (reader: IMetricReader) => {
    if (listeners.size) throw new Error('address already in use')
    listeners.add(reader)
  })
  class PrometheusExporter extends MetricReader {
    constructor(options?: { preventServerStart?: boolean }) {
      super()
      // The SDK starts listening in the constructor and reports errors asynchronously.
      if (!options?.preventServerStart) void this.startServer().catch(() => {})
    }
    startServer() {
      return start(this)
    }
    async onShutdown() {
      listeners.delete(this)
    }
    async onForceFlush() {}
  }
  mock.module('@opentelemetry/exporter-prometheus', () => ({
    PrometheusExporter,
  }))
  return { listeners, start }
}

if (!scenario) {
  test.serial('a failed Prometheus bind releases the OTLP exporters selected by each signal', async () => {
    const home = mkdtempSync(join(tmpdir(), 'telemetry-bind-'))
    const saved = { ...process.env }
    const hasBuildMetadata = Object.hasOwn(globalThis, 'MACRO')
    try {
      const env = createSandboxedTestEnvironment(home, {
        CLAUDE_CODE_SIMPLE: '1',
        CLAUDE_CODE_USE_BEDROCK: '1',
        CLAUDE_CODE_ENABLE_TELEMETRY: '1',
        OTEL_METRICS_EXPORTER: 'otlp,prometheus,prometheus',
        OTEL_LOGS_EXPORTER: 'otlp',
        OTEL_TRACES_EXPORTER: 'otlp',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:1',
        OTEL_EXPORTER_OTLP_PROTOCOL: 'invalid',
        OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: ' ',
        OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: ' http/protobuf ',
        OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'grpc',
      })
      for (const key of Object.keys(process.env)) delete process.env[key]
      Object.assign(process.env, env)
      using homeDir = spyOn(await import('node:os'), 'homedir').mockReturnValue(home)
      if (!hasBuildMetadata) Object.assign(globalThis, { MACRO: { VERSION: '0.0.0-test' } })
      const { diag, trace } = await import('@opentelemetry/api')
      const { logs } = await import('@opentelemetry/api-logs')
      const { PrometheusExporter } = await import('@opentelemetry/exporter-prometheus')
      const { OTLPMetricExporter } = await import('@opentelemetry/exporter-metrics-otlp-http')
      const { OTLPLogExporter } = await import('@opentelemetry/exporter-logs-otlp-proto')
      const { OTLPTraceExporter } = await import('@opentelemetry/exporter-trace-otlp-grpc')
      const tracing = await import('./sessionTracing.js')
      const cleanup = await import('../cleanupRegistry.js')
      const settings = await import('../settings/settings.js')
      const state = await import('../../bootstrap/state.js')
      const { initializeTelemetry } = await import('./instrumentation.js')
      using config = spyOn(settings, 'getSettings_DEPRECATED').mockReturnValue({})
      // The root runner lacks the tracing build flag. The child cases exercise the flag itself.
      using enhanced = spyOn(tracing, 'isEnhancedTelemetryEnabled').mockReturnValue(true)
      const failure = new Error('fixture bind failed')
      using start = spyOn(PrometheusExporter.prototype, 'startServer').mockRejectedValue(failure)
      using stop = spyOn(PrometheusExporter.prototype, 'stopServer')
      using send = spyOn(OTLPMetricExporter.prototype, 'export')
        .mockImplementation((_metrics, done) => done({ code: 0 }))
      using shutdownMetrics = spyOn(OTLPMetricExporter.prototype, 'shutdown')
      using shutdownLogs = spyOn(OTLPLogExporter.prototype, 'shutdown')
      using shutdownTraces = spyOn(OTLPTraceExporter.prototype, 'shutdown')
      using diagnostics = spyOn(diag, 'setLogger').mockReturnValue(true)
      using logger = spyOn(logs, 'setGlobalLoggerProvider').mockImplementation(provider => provider)
      using tracer = spyOn(trace, 'setGlobalTracerProvider').mockReturnValue(true)
      using registrations = spyOn(cleanup, 'registerCleanup').mockReturnValue(() => {})
      const snapshot = () => [
        state.getMeterProvider(),
        state.getLoggerProvider(),
        state.getEventLogger(),
        state.getTracerProvider(),
        process.listenerCount('beforeExit'),
        process.listenerCount('exit'),
      ]
      const initial = snapshot()

      await expect(initializeTelemetry()).rejects.toThrow(
        'Unknown protocol set in OTEL_EXPORTER_OTLP_METRICS_PROTOCOL or OTEL_EXPORTER_OTLP_PROTOCOL env var: invalid',
      )
      expect(start).not.toHaveBeenCalled()
      expect(snapshot()).toEqual(initial)

      process.env.OTEL_EXPORTER_OTLP_METRICS_PROTOCOL = 'http/json'
      await expect(initializeTelemetry()).rejects.toBe(failure)
      expect(start).toHaveBeenCalledTimes(1)
      expect(stop).toHaveBeenCalledTimes(1)
      expect(send).not.toHaveBeenCalled()
      expect(shutdownMetrics).toHaveBeenCalledTimes(1)
      expect(shutdownLogs).toHaveBeenCalledTimes(1)
      expect(shutdownTraces).toHaveBeenCalledTimes(1)
      expect(diagnostics).not.toHaveBeenCalled()
      expect(logger).not.toHaveBeenCalled()
      expect(tracer).not.toHaveBeenCalled()
      expect(registrations).not.toHaveBeenCalled()
      expect(snapshot()).toEqual(initial)
    } finally {
      if (!hasBuildMetadata) Reflect.deleteProperty(globalThis, 'MACRO')
      for (const key of Object.keys(process.env)) delete process.env[key]
      Object.assign(process.env, saved)
      removeTestSandbox(home, 'telemetry-bind')
    }
  })

  // SDK globals, exit listeners and the cleanup registry are process-wide.
  for (const signal of ['metrics', 'logs', 'traces', 'prometheus', 'success', 'http/json', 'http/protobuf']) {
    const collector = signal.startsWith('http/')
    let title = `telemetry can retry after ${signal} setup fails`
    if (collector) title = `telemetry exports all three signals over ${signal}`
    if (signal === 'success') title = 'telemetry exports and shuts down on the first attempt'
    test(title, () => {
      const home = mkdtempSync(join(tmpdir(), 'telemetry-init-'))
      try {
        const child = Bun.spawnSync([
          process.execPath, '--no-env-file', '--no-install',
          '--feature=TRANSCRIPT_CLASSIFIER',
          ...(signal === 'metrics' || signal === 'prometheus'
            ? ['--feature=PERFETTO_TRACING']
            : []),
          ...(signal === 'traces' || collector ? ['--feature=ENHANCED_TELEMETRY_BETA'] : []),
          'test', '--isolate', '--preload', './preload.ts',
          '--max-concurrency=1', '--timeout=20000',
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
} else if (scenario.startsWith('http/')) {
  test('the selected OTLP exporters send headers and payloads to the configured collector', async () => {
    const requests: { path: string; format: string | null; header: string | null; bytes: number }[] = []
    using collector = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        requests.push({
          path: new URL(request.url).pathname,
          format: request.headers.get('content-type'),
          header: request.headers.get('x-fixture'),
          bytes: (await request.arrayBuffer()).byteLength,
        })
        return scenario === 'http/json' ? Response.json({}) : new Response(null)
      },
    })
    process.env.OTEL_METRICS_EXPORTER = 'otlp'
    process.env.OTEL_LOGS_EXPORTER = 'otlp'
    process.env.OTEL_TRACES_EXPORTER = 'otlp'
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = collector.url.origin
    process.env.OTEL_EXPORTER_OTLP_PROTOCOL = scenario
    process.env.OTEL_EXPORTER_OTLP_HEADERS = 'x-fixture=ok=1'
    const { initializeTelemetry, flushTelemetry } = await import('./instrumentation.js')
    const { getEventLogger, getTracerProvider } = await import('../../bootstrap/state.js')
    const { runCleanupFunctions } = await import('../cleanupRegistry.js')
    const meter = await initializeTelemetry()
    try {
      meter.createCounter('fixture.count').add(1)
      getEventLogger()?.emit({ body: 'fixture-log' })
      getTracerProvider()?.getTracer('fixture').startSpan('fixture-span').end()
      await flushTelemetry()
      expect(requests.map(request => request.path).sort()).toEqual(['/v1/logs', '/v1/metrics', '/v1/traces'])
      for (const request of requests) {
        expect(request.format).toBe(scenario === 'http/json' ? 'application/json' : 'application/x-protobuf')
        expect(request.header).toBe('ok=1')
        expect(request.bytes).toBeGreaterThan(0)
      }
    } finally {
      await runCleanupFunctions()
    }
  })
} else {
  test('telemetry owns its readers and one set of registrations', async () => {
    const prometheus =
      scenario === 'prometheus' ? await mockPrometheusExporter() : undefined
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
    if (scenario === 'metrics' || prometheus) {
      // Perfetto starts independently and should survive the OTel retry exactly once.
      initial.beforeExit++
      initial.exit++
    }
    if (prometheus) {
      process.env.OTEL_METRICS_EXPORTER = 'prometheus'
      process.env.OTEL_LOGS_EXPORTER = 'invalid'
      await expect(initializeTelemetry()).rejects.toThrow(
        'Unknown exporter type set in OTEL_LOGS_EXPORTER',
      )
      expect(prometheus.listeners.size).toBe(0)
      expect(prometheus.start).not.toHaveBeenCalled()
      expect(snapshot()).toEqual(initial)

      process.env.OTEL_METRICS_EXPORTER = 'prometheus,console,prometheus'
      process.env.OTEL_LOGS_EXPORTER = 'console'
      const { ConsoleLogRecordExporter } = await import('@opentelemetry/sdk-logs')
      using shutdownExporter = spyOn(
        ConsoleLogRecordExporter.prototype,
        'shutdown',
      ).mockRejectedValueOnce(new Error('log cleanup failed'))
      prometheus.start.mockImplementationOnce(async reader => {
        prometheus.listeners.add(reader)
        throw new Error('listener unavailable')
      })
      await expect(initializeTelemetry()).rejects.toThrow('listener unavailable')
      expect(prometheus.listeners.size).toBe(0)
      expect(shutdownExporter).toHaveBeenCalledTimes(1)
    } else if (scenario === 'metrics') {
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
      if (prometheus) {
        expect(prometheus.start).toHaveBeenCalledTimes(2)
        expect(prometheus.listeners.size).toBe(1)
        const [reader] = prometheus.listeners
        const { resourceMetrics } = await reader.collect()
        expect(resourceMetrics.scopeMetrics[0]?.metrics[0]?.descriptor.name).toBe(
          'fixture.count',
        )
      }
      await flushTelemetry()
      expect(exportMetrics).toHaveBeenCalledTimes(1)
    } finally {
      await runCleanupFunctions()
    }
    expect(activeIntervals()).toBe(0)
    if (prometheus) expect(prometheus.listeners.size).toBe(0)
    expect(shutdown).toHaveBeenCalledTimes(1)
    expect(shutdownLogs).toHaveBeenCalledTimes(1)
    expect(shutdownTraces).toHaveBeenCalledTimes(scenario === 'traces' ? 1 : 0)
  })
}
