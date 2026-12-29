import type { McpbManifestAny } from '@anthropic-ai/mcpb/browser'
import axios from 'axios'
import { createHash } from 'crypto'
import { chmod, realpath, writeFile } from 'fs/promises'
import { dirname, join } from 'path'
import { type McpServerConfig, McpStdioServerConfigSchema } from '../../services/mcp/types.js'
import { logForDebugging } from '../debug.js'
import { parseAndValidateManifestFromBytes } from '../dxt/helpers.js'
import { parseZipModes, unzipFile } from '../dxt/zip.js'
import { errorMessage, isENOENT, toError } from '../errors.js'
import { getFsImplementation } from '../fsOperations.js'
import { logError } from '../log.js'
import { getSettings_DEPRECATED } from '../settings/settings.js'
import { loadPluginSecrets, pluginSecretSlot, updatePluginConfig } from './pluginConfigStorage.js'
import { jsonParse, jsonStringify } from '../slowOperations.js'
import { getSystemDirectories } from '../systemDirectories.js'
import { classifyFetchError, logPluginFetch } from './fetchTelemetry.js'

/**
 * User configuration values for MCPB
 */
export type UserConfigValues = Record<
  string,
  string | number | boolean | string[]
>

/**
 * User configuration schema from DXT manifest
 */
export type UserConfigSchema = NonNullable<McpbManifestAny['user_config']>

/**
 * Result of loading an MCPB file (success case)
 */
export type McpbLoadResult = {
  manifest: McpbManifestAny
  mcpConfig: McpServerConfig
  extractedPath: string
  contentHash: string
}

/**
 * Result when MCPB needs user configuration
 */
export type McpbNeedsConfigResult = {
  status: 'needs-config'
  manifest: McpbManifestAny
  extractedPath: string
  contentHash: string
  configSchema: UserConfigSchema
  existingConfig: UserConfigValues
  validationErrors: string[]
}

/**
 * Metadata stored for each cached MCPB
 */
export type McpbCacheMetadata = {
  source: string
  contentHash: string
  extractedPath: string
  cachedAt: string
  lastChecked: string
}

/**
 * Progress callback for download and extraction operations
 */
export type ProgressCallback = (status: string) => void

/**
 * Check if a source string is an MCPB file reference
 */
export function isMcpbSource(source: string): boolean {
  return source.endsWith('.mcpb') || source.endsWith('.dxt')
}

export function firstMcpbSource(spec: unknown): string | undefined {
  for (const source of Array.isArray(spec) ? spec : [spec]) {
    if (typeof source === 'string' && isMcpbSource(source)) return source
  }
}

/**
 * Check if a source is a URL
 */
function isUrl(source: string): boolean {
  return source.startsWith('http://') || source.startsWith('https://')
}

/**
 * Generate content hash for an MCPB file
 */
function generateContentHash(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex').substring(0, 16)
}

/**
 * Get cache directory for MCPB files
 */
function getMcpbCacheDir(pluginPath: string): string {
  return join(pluginPath, '.mcpb-cache')
}

function sourceCacheKey(source: string) {
  return createHash('md5').update(source).digest('hex').substring(0, 8)
}

function getMetadataPath(cacheDir: string, source: string): string {
  return join(cacheDir, `${sourceCacheKey(source)}.metadata.json`)
}

/**
 * Load user configuration for an MCP server, merging non-sensitive values
 * (from settings.json) with sensitive values (from secureStorage keychain).
 * secureStorage wins on collision — schema determines destination so
 * collision shouldn't happen, but if a user hand-edits settings.json we
 * trust the more secure source.
 *
 * Returns null only if NEITHER source has anything — callers skip
 * ${user_config.X} substitution in that case.
 *
 * @param pluginId - Plugin identifier in "plugin@marketplace" format
 * @param serverName - MCP server name from DXT manifest
 */
export function loadMcpServerUserConfig(
  pluginId: string,
  serverName: string,
  schema?: UserConfigSchema,
): UserConfigValues | null {
  try {
    const settings = getSettings_DEPRECATED()
    const nonSensitive =
      settings.pluginConfigs?.[pluginId]?.mcpServers?.[serverName]

    const sensitive = loadPluginSecrets(pluginSecretSlot(pluginId, serverName))

    if (!nonSensitive && !sensitive) {
      return null
    }

    logForDebugging(
      `Loaded user config for ${pluginId}/${serverName} (settings + secureStorage)`,
    )
    const values: UserConfigValues = { ...nonSensitive, ...sensitive }
    // Protected storage writes String(value). Decode only that representation,
    // leaving submitted values and malformed legacy data for normal validation.
    if (schema && sensitive) {
      for (const [key, raw] of Object.entries(sensitive)) {
        const field = schema[key]
        if (!field?.sensitive) continue
        if (field.type === 'boolean' && (raw === 'true' || raw === 'false')) {
          values[key] = raw === 'true'
        } else if (field.type === 'number') {
          const number = Number(raw)
          if (Number.isFinite(number) && String(number) === raw) values[key] = number
        }
      }
    }
    return values
  } catch (error) {
    const errorObj = toError(error)
    logError(errorObj)
    logForDebugging(
      `Failed to load user config for ${pluginId}/${serverName}: ${error}`,
      { level: 'error' },
    )
    return null
  }
}

export function saveMcpServerUserConfig(
  pluginId: string,
  serverName: string,
  config: UserConfigValues,
  schema: UserConfigSchema,
): void {
  updatePluginConfig(pluginId, { serverName, values: config, schema })
}

/**
 * Validate user configuration values against DXT user_config schema
 */
export function validateUserConfig(
  values: UserConfigValues,
  schema: UserConfigSchema,
): { valid: boolean; errors: string[] } {
  const errors: string[] = []

  // Check each field in the schema
  for (const [key, fieldSchema] of Object.entries(schema)) {
    const value = values[key]

    // Check required fields
    const missing = value === undefined || value === '' ||
      (Array.isArray(value) && (value.length === 0 || value.includes('')))
    if (fieldSchema.required && missing) {
      errors.push(`${fieldSchema.title || key} is required but not provided`)
      continue
    }

    // Skip validation for optional fields that aren't provided
    if (value === undefined || value === '') {
      continue
    }

    // Type validation
    if (fieldSchema.type === 'string') {
      if (Array.isArray(value)) {
        // String arrays are allowed if multiple: true
        if (!fieldSchema.multiple) {
          errors.push(
            `${fieldSchema.title || key} must be a string, not an array`,
          )
        } else if (!value.every(v => typeof v === 'string')) {
          errors.push(`${fieldSchema.title || key} must be an array of strings`)
        }
      } else if (typeof value !== 'string') {
        errors.push(`${fieldSchema.title || key} must be a string`)
      }
    } else if (
      fieldSchema.type === 'number' &&
      (typeof value !== 'number' || !Number.isFinite(value))
    ) {
      errors.push(`${fieldSchema.title || key} must be a number`)
    } else if (fieldSchema.type === 'boolean' && typeof value !== 'boolean') {
      errors.push(`${fieldSchema.title || key} must be a boolean`)
    } else if (
      (fieldSchema.type === 'file' || fieldSchema.type === 'directory') &&
      typeof value !== 'string'
    ) {
      errors.push(`${fieldSchema.title || key} must be a path string`)
    }

    // Number range validation
    if (fieldSchema.type === 'number' && typeof value === 'number') {
      if (fieldSchema.min !== undefined && value < fieldSchema.min) {
        errors.push(
          `${fieldSchema.title || key} must be at least ${fieldSchema.min}`,
        )
      }
      if (fieldSchema.max !== undefined && value > fieldSchema.max) {
        errors.push(
          `${fieldSchema.title || key} must be at most ${fieldSchema.max}`,
        )
      }
    }
  }

  return { valid: errors.length === 0, errors }
}

/**
 * Generate MCP server configuration from DXT manifest
 */
async function generateMcpConfig(
  manifest: McpbManifestAny,
  extractedPath: string,
  userConfig: UserConfigValues = {},
): Promise<McpServerConfig> {
  const { getMcpConfigForManifest } = await import('@anthropic-ai/mcpb/browser')
  const mcpConfig = await getMcpConfigForManifest({
    manifest,
    extensionPath: extractedPath,
    systemDirs: getSystemDirectories(),
    userConfig,
    pathSeparator: '/',
  })

  if (!mcpConfig) {
    const error = new Error(
      `Failed to generate MCP server configuration from manifest "${manifest.name}"`,
    )
    logError(error)
    throw error
  }

  return McpStdioServerConfigSchema().parse(mcpConfig)
}

type McpbContents = Omit<McpbLoadResult, 'mcpConfig'>

/** Only reuse an extraction belonging to this installation and bundle. */
async function loadCachedBundle(
  cacheDir: string,
  source: string,
  localHash?: string,
): Promise<McpbContents | null> {
  const fs = getFsImplementation()
  try {
    const text = await fs.readFile(getMetadataPath(cacheDir, source), { encoding: 'utf-8' })
    const metadata: unknown = jsonParse(text)
    if (
      !metadata || typeof metadata !== 'object' ||
      !('source' in metadata) || metadata.source !== source ||
      !('contentHash' in metadata) || typeof metadata.contentHash !== 'string' ||
      !/^[a-f0-9]{16}$/.test(metadata.contentHash) ||
      (localHash !== undefined && localHash !== metadata.contentHash)
    ) return null

    const extractedPath = join(cacheDir, metadata.contentHash)
    if (!('extractedPath' in metadata) || metadata.extractedPath !== extractedPath) return null
    const bytes = await fs.readFileBytes(join(extractedPath, 'manifest.json'))
    const manifest = await parseAndValidateManifestFromBytes(bytes)
    return { manifest, extractedPath, contentHash: metadata.contentHash }
  } catch (error) {
    if (!isENOENT(error)) {
      logForDebugging(`Failed to read cached MCPB manifest: ${errorMessage(error)}`)
    }
    return null
  }
}

/**
 * Save cache metadata for an MCPB source
 */
async function saveCacheMetadata(
  cacheDir: string,
  source: string,
  metadata: McpbCacheMetadata,
): Promise<void> {
  const metadataPath = getMetadataPath(cacheDir, source)

  await getFsImplementation().mkdir(cacheDir)
  await writeFile(metadataPath, jsonStringify(metadata, null, 2), 'utf-8')
}

/**
 * Download MCPB file from URL
 */
async function downloadMcpb(
  url: string,
  destPath: string,
  onProgress?: ProgressCallback,
): Promise<Uint8Array> {
  logForDebugging(`Downloading MCPB from ${url}`)
  if (onProgress) {
    onProgress(`Downloading ${url}...`)
  }

  const started = performance.now()
  let fetchTelemetryFired = false
  try {
    const response = await axios.get(url, {
      timeout: 120000, // 2 minute timeout
      responseType: 'arraybuffer',
      maxRedirects: 5, // Follow redirects (like curl -L)
      onDownloadProgress: progressEvent => {
        if (progressEvent.total && onProgress) {
          const percent = Math.round(
            (progressEvent.loaded / progressEvent.total) * 100,
          )
          onProgress(`Downloading... ${percent}%`)
        }
      },
    })

    const data = new Uint8Array(response.data)
    // Fire telemetry before writeFile — the event measures the network
    // fetch, not disk I/O. A writeFile EACCES would otherwise match
    // classifyFetchError's /permission denied/ → misreport as auth.
    logPluginFetch('mcpb', url, 'success', performance.now() - started)
    fetchTelemetryFired = true

    // Save to disk (binary data)
    await writeFile(destPath, Buffer.from(data))

    logForDebugging(`Downloaded ${data.length} bytes to ${destPath}`)
    if (onProgress) {
      onProgress('Download complete')
    }

    return data
  } catch (error) {
    if (!fetchTelemetryFired) {
      logPluginFetch(
        'mcpb',
        url,
        'failure',
        performance.now() - started,
        classifyFetchError(error),
      )
    }
    const errorMsg = errorMessage(error)
    const fullError = new Error(
      `Failed to download MCPB file from ${url}: ${errorMsg}`,
    )
    logError(fullError)
    throw fullError
  }
}

/**
 * Extract MCPB file and write contents to extraction directory.
 *
 * @param modes - name→mode map from `parseZipModes`. MCPB bundles can ship
 *   native MCP server binaries, so preserving the exec bit matters here.
 */
async function extractMcpbContents(
  unzipped: Record<string, Uint8Array>,
  extractPath: string,
  modes: Record<string, number>,
  onProgress?: ProgressCallback,
): Promise<void> {
  if (onProgress) {
    onProgress('Extracting files...')
  }

  // Create extraction directory
  await getFsImplementation().mkdir(extractPath)

  // Write all files. Filter directory entries from the count so progress
  // messages use the same denominator as filesWritten (which skips them).
  let filesWritten = 0
  const entries = Object.entries(unzipped).filter(([k]) => !k.endsWith('/'))
  const totalFiles = entries.length

  for (const [filePath, fileData] of entries) {
    // Directory entries (common in zip -r, Python zipfile, Java ZipOutputStream)
    // are filtered above — writeFile would create `bin/` as an empty regular
    // file, then mkdir for `bin/server` would fail with ENOTDIR. The
    // mkdir(dirname(fullPath)) below creates parent dirs implicitly.

    const fullPath = join(extractPath, filePath)
    const dir = dirname(fullPath)

    // Ensure directory exists (recursive handles already-existing)
    if (dir !== extractPath) {
      await getFsImplementation().mkdir(dir)
    }

    // Determine if text or binary
    const isTextFile =
      filePath.endsWith('.json') ||
      filePath.endsWith('.js') ||
      filePath.endsWith('.ts') ||
      filePath.endsWith('.txt') ||
      filePath.endsWith('.md') ||
      filePath.endsWith('.yml') ||
      filePath.endsWith('.yaml')

    if (isTextFile) {
      const content = new TextDecoder().decode(fileData)
      await writeFile(fullPath, content, 'utf-8')
    } else {
      await writeFile(fullPath, Buffer.from(fileData))
    }

    const mode = modes[filePath]
    if (mode && mode & 0o111) {
      // Swallow EPERM/ENOTSUP (NFS root_squash, some FUSE mounts) — losing +x
      // is the pre-PR behavior and better than aborting mid-extraction.
      await chmod(fullPath, mode & 0o777).catch(() => {})
    }

    filesWritten++
    if (onProgress && filesWritten % 10 === 0) {
      onProgress(`Extracted ${filesWritten}/${totalFiles} files`)
    }
  }

  logForDebugging(`Extracted ${filesWritten} files to ${extractPath}`)
  if (onProgress) {
    onProgress(`Extraction complete (${filesWritten} files)`)
  }
}

/**
 * Check if an MCPB source has changed and needs re-extraction
 */
export async function checkMcpbChanged(
  source: string,
  pluginPath: string,
): Promise<boolean> {
  try {
    const local = await readLocalBundle(source, pluginPath)
    const cached = await loadCachedBundle(getMcpbCacheDir(pluginPath), source, local?.contentHash)
    return !cached
  } catch {
    return true
  }
}

async function readLocalBundle(source: string, pluginPath: string) {
  if (isUrl(source)) return undefined
  const { validatePathWithinBase } = await import('./pluginInstallationHelpers.js')
  const localPath = validatePathWithinBase(pluginPath, source)
  try {
    // A local bundle must stay inside this installation even through symlinks.
    const [root, target] = await Promise.all([realpath(pluginPath), realpath(localPath)])
    const data = await getFsImplementation().readFileBytes(validatePathWithinBase(root, target))
    // A marketplace may preserve the original file timestamp on replacement.
    return { data, contentHash: generateContentHash(data) }
  } catch (error) {
    if (isENOENT(error)) throw new Error(`MCPB file not found: ${localPath}`)
    throw error
  }
}

/**
 * Load and extract an MCPB file, with caching and user configuration support
 *
 * @param source - MCPB file path or URL
 * @param pluginPath - Plugin directory path
 * @param pluginId - Plugin identifier in "plugin@marketplace" format (for config storage)
 * @param onProgress - Progress callback
 * @param providedUserConfig - User configuration values (for initial setup or reconfiguration)
 * @returns Success with MCP config, or needs-config status with schema
 */
export async function loadMcpbFile(
  source: string,
  pluginPath: string,
  pluginId: string,
  onProgress?: ProgressCallback,
  providedUserConfig?: UserConfigValues,
  forceConfigDialog?: boolean,
): Promise<McpbLoadResult | McpbNeedsConfigResult> {
  const bundle = await loadMcpbContents(source, pluginPath, onProgress)
  const { manifest, extractedPath } = bundle
  const schema = manifest.user_config ?? {}
  const hasOptions = Object.keys(schema).length > 0
  const saved = hasOptions ? loadMcpServerUserConfig(pluginId, manifest.name, schema) : null
  // The dialog omits protected fields that the user chose to keep.
  const config = { ...saved, ...providedUserConfig }
  const validation = validateUserConfig(config, schema)
  if ((forceConfigDialog && hasOptions) || !validation.valid) {
    return {
      ...bundle,
      status: 'needs-config',
      configSchema: schema,
      existingConfig: saved ?? {},
      validationErrors: validation.errors,
    }
  }

  // Plugin listings and the shared cache hold templates. Only activation
  // substitutes protected values, using the same storage slot as channels.
  const values: UserConfigValues = {}
  for (const [key, option] of Object.entries(schema)) {
    const value = config[key]
    const missing = value === undefined || value === ''
    if (missing && option.multiple && !option.required && option.default === undefined) {
      // MCPB expands a list placeholder to one argument per item. A blank
      // dialog input for an optional list should contribute zero arguments.
      values[key] = []
    } else if (value !== undefined) {
      values[key] = option.sensitive ? '${user_config.' + key + '}' : value
    }
  }
  onProgress?.('Generating MCP server configuration...')
  const mcpConfig = await generateMcpConfig(manifest, extractedPath, values)
  if (hasOptions && providedUserConfig) {
    saveMcpServerUserConfig(pluginId, manifest.name, providedUserConfig, schema)
  }
  return { ...bundle, mcpConfig }
}

async function loadMcpbContents(
  source: string,
  pluginPath: string,
  onProgress?: ProgressCallback,
): Promise<McpbContents> {
  const cacheDir = getMcpbCacheDir(pluginPath)
  await getFsImplementation().mkdir(cacheDir)

  logForDebugging(`Loading MCPB from source: ${source}`)
  if (!isUrl(source)) onProgress?.(`Loading ${source}...`)
  const local = await readLocalBundle(source, pluginPath)
  const cached = await loadCachedBundle(cacheDir, source, local?.contentHash)
  if (cached) return cached

  const mcpbData = local?.data ?? await downloadMcpb(
    source,
    join(cacheDir, `${sourceCacheKey(source)}.mcpb`),
    onProgress,
  )
  const contentHash = local?.contentHash ?? generateContentHash(mcpbData)
  logForDebugging(`MCPB content hash: ${contentHash}`)

  // Extract ZIP
  if (onProgress) {
    onProgress('Extracting MCPB archive...')
  }

  const unzipped = await unzipFile(Buffer.from(mcpbData))
  // fflate doesn't surface external_attr — parse the central directory so
  // native MCP server binaries keep their exec bit after extraction.
  const modes = parseZipModes(mcpbData)

  // Check for manifest.json
  const manifestData = unzipped['manifest.json']
  if (!manifestData) {
    const error = new Error('No manifest.json found in MCPB file')
    logError(error)
    throw error
  }

  // Parse and validate manifest
  const manifest = await parseAndValidateManifestFromBytes(manifestData)
  logForDebugging(
    `MCPB manifest: ${manifest.name} v${manifest.version} by ${manifest.author.name}`,
  )

  // Check if manifest has server config
  if (!manifest.server) {
    const error = new Error(
      `MCPB manifest for "${manifest.name}" does not define a server configuration`,
    )
    logError(error)
    throw error
  }

  // Extract to cache directory
  const extractPath = join(cacheDir, contentHash)
  await extractMcpbContents(unzipped, extractPath, modes, onProgress)

  const now = new Date().toISOString()
  await saveCacheMetadata(cacheDir, source, {
    source, contentHash, extractedPath: extractPath, cachedAt: now, lastChecked: now,
  })
  return { manifest, extractedPath: extractPath, contentHash }
}
