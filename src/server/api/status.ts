/**
 * Status REST API
 *
 * GET /api/status              — 健康检查
 * GET /api/status/diagnostics  — 系统诊断信息
 * GET /api/status/usage        — Token 用量（当前会话累计）
 * GET /api/status/user         — 用户信息
 */

import { getEchoFlowConfigDir } from '../../utils/echoFlowConfigRoot.js'
import { mobileInstanceId } from '../../utils/desktopBundledCli.js'
import { constants, lstatSync } from 'node:fs'
import * as path from 'path'
import * as fs from 'fs/promises'
import { ApiError, errorResponse } from '../middleware/errorHandler.js'

// 服务器启动时间（用于计算 uptime）
const startedAt = Date.now()

// 会话级别的 token 用量累计（进程生命周期内）
const usage = {
  totalInputTokens: 0,
  totalOutputTokens: 0,
  totalCost: 0,
}

/** 供外部累加 token 用量 */
export function addUsage(input: number, output: number, cost: number) {
  usage.totalInputTokens += input
  usage.totalOutputTokens += output
  usage.totalCost += cost
}

/** 重置用量（测试用） */
export function resetUsage() {
  usage.totalInputTokens = 0
  usage.totalOutputTokens = 0
  usage.totalCost = 0
}

// ─── Router ───────────────────────────────────────────────────────────────────

export async function handleStatusApi(
  req: Request,
  _url: URL,
  segments: string[],
): Promise<Response> {
  try {
    if (req.method !== 'GET') {
      throw new ApiError(405, `Method ${req.method} not allowed`, 'METHOD_NOT_ALLOWED')
    }

    const sub = segments[2] // 'diagnostics' | 'usage' | 'user' | undefined

    switch (sub) {
      case undefined:
        return handleHealthCheck()

      case 'diagnostics':
        return handleDiagnostics()

      case 'usage':
        return handleUsage()

      case 'user':
        return await handleUser()

      default:
        throw ApiError.notFound(`Unknown status endpoint: ${sub}`)
    }
  } catch (error) {
    return errorResponse(error)
  }
}

// ─── Handlers ─────────────────────────────────────────────────────────────────

export function handleHealthCheck(instanceId?: string): Response {
  return Response.json({
    status: 'ok',
    version: getVersion(),
    uptime: Date.now() - startedAt,
    ...(instanceId && { instanceId, rssBytes: localRssBytes() }),
  }, instanceId ? { headers: { 'Cache-Control': 'no-store' } } : undefined)
}

function localRssBytes() {
  try {
    const bytes = process.memoryUsage.rss()
    return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined
  } catch {
    // 采样不可用时仍须允许本机校验启动实例。
    return undefined
  }
}

// scripts/mobile-runtime.ts validates these launch paths before starting the listener.
// An ordinary health check must still work when storage cannot be inspected.
function mobileStoragePath() {
  const root = process.env.CLAUDE_APP_ROOT
  if (!root || !path.isAbsolute(root) || root === path.parse(root).root ||
      process.env.HOME !== root || process.env.CLAUDE_CONFIG_DIR !== path.join(root, '.claude')) return
  return root
}

type MobileRoot = { root: string; dev: bigint; ino: bigint }

function captureMobileRoot(): MobileRoot | undefined {
  const root = mobileStoragePath()
  if (!root) return
  try {
    const stat = lstatSync(root, { bigint: true })
    if (stat.isDirectory()) return { root, dev: stat.dev, ino: stat.ino }
  } catch {
    return
  }
}

type DirectorySize = number | 'limit' | 'unavailable'

// Keep the parent open while reading its children. O_NOFOLLOW alone on a full
// pathname would still follow an ancestor replaced between lstat and open.
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW

async function directorySize(directory: string, signal: AbortSignal): Promise<DirectorySize> {
  const deadline = performance.now() + 1500
  let remaining = 4096
  async function visit(folder: string | Buffer, depth: number): Promise<DirectorySize> {
    if (depth > 24 || performance.now() >= deadline) return 'limit'
    signal.throwIfAborted()
    const handle = await fs.open(folder, directoryFlags)
    try {
      // Bun's opendir also materializes a whole directory. Bound large listings
      // before readdir, then charge every name (including links) to this root.
      if ((await handle.stat()).size > 128 * 1024) return 'limit'
      const pinned = '/proc/self/fd/' + handle.fd
      const names = await fs.readdir(pinned, { encoding: 'buffer' })
      remaining -= names.length
      if (remaining < 0) return 'limit'
      const parent = Buffer.from(pinned + '/')
      let bytes = 0
      for (const name of names) {
        signal.throwIfAborted()
        if (performance.now() >= deadline) return 'limit'
        const child = Buffer.concat([parent, name])
        const stat = await fs.lstat(child)
        if (stat.isFile()) bytes += stat.size
        else if (stat.isDirectory()) {
          const nested = await visit(child, depth + 1)
          if (typeof nested !== 'number') return nested
          bytes += nested
        }
        if (!Number.isSafeInteger(bytes)) return 'unavailable'
      }
      return performance.now() >= deadline ? 'limit' : bytes
    } finally {
      await handle.close()
    }
  }
  try {
    return await visit(directory, 0)
  } catch {
    return 'unavailable'
  }
}

async function readMobileStorage(launch: MobileRoot, signal: AbortSignal): Promise<{
  project: DirectorySize
  config: DirectorySize
}> {
  const unavailable = { project: 'unavailable', config: 'unavailable' } as const
  if ((process.platform !== 'linux' && process.platform !== 'android') ||
      !constants.O_DIRECTORY || !constants.O_NOFOLLOW) return unavailable
  const root = await fs.open(launch.root, directoryFlags)
  try {
    const pinned = '/proc/self/fd/' + root.fd
    const stat = await root.stat({ bigint: true })
    if (stat.dev !== launch.dev || stat.ino !== launch.ino || await fs.realpath(pinned) !== launch.root)
      return unavailable
    return {
      project: await directorySize(pinned + '/project', signal),
      config: await directorySize(pinned + '/.claude', signal),
    }
  } finally {
    await root.close()
  }
}

/** Only the phone listener invokes this handler, after checking the peer and launch bearer. */
export function createMobileStatusHandler(instanceId: string) {
  const launch = captureMobileRoot()
  let scanning = false
  return async (req: Request, url: URL): Promise<Response> => {
    if (!url.search) return handleHealthCheck(instanceId)
    if (url.searchParams.size !== 1 || !url.searchParams.has('storagePreview') || req.body ||
        req.headers.has('transfer-encoding') || Number(req.headers.get('content-length')) !== 0)
      return Response.json({ error: 'Invalid preview request' }, { status: 400 })
    if (url.searchParams.get('storagePreview') !== instanceId || mobileInstanceId() !== instanceId)
      return Response.json({ error: 'Instance changed' }, { status: 409 })
    if (!launch || mobileStoragePath() !== launch.root)
      return Response.json({ error: 'Storage unavailable' }, { status: 503 })
    if (scanning) return Response.json({ error: 'Preview busy' }, { status: 429 })

    scanning = true
    try {
      const storagePreview = await readMobileStorage(launch, req.signal)
      return Response.json({ status: 'ok', instanceId, storagePreview }, { headers: { 'Cache-Control': 'no-store' } })
    } catch {
      // No path-based fallback if the runtime cannot pin the private root.
      return Response.json({ error: 'Storage unavailable' }, { status: 503 })
    } finally {
      scanning = false
    }
  }
}

function handleDiagnostics(): Response {
  return Response.json({
    nodeVersion: process.version,
    bunVersion: typeof Bun !== 'undefined' ? Bun.version : 'N/A',
    platform: process.platform,
    arch: process.arch,
    configDir: getConfigDir(),
    memory: {
      rss: process.memoryUsage.rss(),
      heapUsed: process.memoryUsage().heapUsed,
      heapTotal: process.memoryUsage().heapTotal,
    },
  })
}

function handleUsage(): Response {
  return Response.json({
    totalInputTokens: usage.totalInputTokens,
    totalOutputTokens: usage.totalOutputTokens,
    totalCost: usage.totalCost,
  })
}

async function handleUser(): Promise<Response> {
  const configDir = getConfigDir()
  const projects = await discoverProjects(configDir)

  return Response.json({
    configDir,
    projects,
  })
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function getConfigDir(): string {
  return getEchoFlowConfigDir()
}

function getVersion(): string {
  // 从 package.json 的 version 字段读取；回退到环境变量或 unknown
  return process.env.APP_VERSION || '999.0.0-local'
}

/**
 * 扫描 configDir 下的 projects 目录，返回已知的项目路径列表。
 * 如果目录不存在，返回空数组。
 */
async function discoverProjects(configDir: string): Promise<string[]> {
  const projectsDir = path.join(configDir, 'projects')
  try {
    const entries = await fs.readdir(projectsDir)
    return entries.filter((e) => !e.startsWith('.'))
  } catch {
    return []
  }
}
