const systemKeys = [
  'HOME', 'USERPROFILE', 'USER', 'LOGNAME', 'SHELL', 'PATH', 'TMPDIR', 'TEMP', 'TMP', 'LANG',
  'APPDATA', 'LOCALAPPDATA', 'SYSTEMROOT', 'COMSPEC', 'WINDIR', 'PATHEXT', 'PROGRAMFILES',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR',
]
const sdkKeys = [...systemKeys, 'LC_ALL', 'LC_CTYPE', 'TZ', 'DISABLE_TELEMETRY', 'DISABLE_ERROR_REPORTING']

// Only Antigravity inherits its managed login and proxy configuration.
// SDK and DSH credentials and endpoints come from the explicit start input.
const inheritedKeys = {
  antigravity: new Set([
    ...systemKeys,
    'DBUS_SESSION_BUS_ADDRESS', 'GEMINI_HOME', 'AGY_ADC_AUTH', 'GOOGLE_APPLICATION_CREDENTIALS',
    'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
    'ALL_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'AGY_CLI_AUTO_COMPACT_OVERRIDE',
  ]),
  claude: new Set([...sdkKeys, 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC']),
  dsh: new Set([...sdkKeys, 'DSH_HOME', 'DSH_AGENTS_HOME', 'DSH_TELEMETRY_DISABLED']),
}

export function driverEnvironment(driver: keyof typeof inheritedKeys, source: NodeJS.ProcessEnv) {
  const keys = inheritedKeys[driver]
  return Object.fromEntries(Object.entries(source).filter(([key]) => keys.has(key.toUpperCase())))
}
