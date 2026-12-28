import { expect, test } from 'bun:test'
import { antigravityCommandEnv } from '../../desktop/electron/services/antigravityNetwork.js'
import { antigravityEnvironment } from './antigravityEnvironment.js'
import { driverEnvironment } from './driverEnvironment.js'

test('Antigravity keeps its managed login and network settings without inheriting other runtimes', () => {
  const system = { Path: '/fixture/bin', HOME: '/fixture/home', XDG_CONFIG_HOME: '/fixture/xdg' }
  const managed = {
    GEMINI_HOME: '/fixture/gemini',
    AGY_ADC_AUTH: '1',
    GOOGLE_APPLICATION_CREDENTIALS: '/fixture/adc.json',
    GOOGLE_CLOUD_PROJECT: 'fixture-project',
    GOOGLE_CLOUD_LOCATION: 'fixture-region',
    AGY_CLI_AUTO_COMPACT_OVERRIDE: 'false',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/fixture/bus',
    https_proxy: 'http://127.0.0.1:8080',
    NO_PROXY: 'localhost',
    SSL_CERT_FILE: '/fixture/ca.pem',
  }
  const source = {
    ...system,
    ...managed,
    CLAUDE_CONFIG_DIR: '/fixture/claude',
    DSH_HOME: '/fixture/dsh',
    ANTHROPIC_API_KEY: 'fake-key',
    anthropic_base_url: 'https://unused.invalid',
    OPENAI_API_KEY: 'fake-openai',
    DEEPSEEK_API_KEY: 'fake-deepseek',
    GOOGLE_ACCESS_TOKEN: 'fake-access',
    GOOGLE_API_KEY: 'fake-google',
    NODE_OPTIONS: '--inspect',
    ECHOFLOW_LOCAL_ACCESS_TOKEN: 'fake-local',
  }
  const launch = antigravityEnvironment(source)
  expect(launch).toEqual({ ...system, ...managed })
  launch.https_proxy = 'http://127.0.0.1:8081'
  expect(source.https_proxy).toBe(managed.https_proxy)
  expect(driverEnvironment('claude', source)).toEqual({ ...system, CLAUDE_CONFIG_DIR: source.CLAUDE_CONFIG_DIR })
  expect(driverEnvironment('dsh', source)).toEqual({ ...system, DSH_HOME: source.DSH_HOME })
})

test('the managed desktop command routes through the local bridge and keeps only its own auth settings', () => {
  const bridge = 'http://127.0.0.1:18080'
  const source = {
    Path: '/fixture/bin',
    GEMINI_HOME: '/fixture/gemini',
    AGY_ADC_AUTH: '1',
    AGY_CLI_AUTO_COMPACT_OVERRIDE: 'false',
    SSL_CERT_DIR: '/fixture/certs',
    all_proxy: 'socks5h://127.0.0.1:1080',
    no_proxy: 'intranet,localhost',
    ECHOFLOW_SYSTEM_PROXY_URL: bridge,
    anthropic_auth_token: 'fake-sdk',
    DSH_AGENTS_HOME: '/fixture/agents',
    GOOGLE_API_KEY: 'fake-key',
  }
  const bypass = 'intranet,localhost,127.0.0.1,::1'
  expect(antigravityCommandEnv(source)).toEqual({
    Path: source.Path,
    GEMINI_HOME: source.GEMINI_HOME,
    AGY_ADC_AUTH: source.AGY_ADC_AUTH,
    AGY_CLI_AUTO_COMPACT_OVERRIDE: source.AGY_CLI_AUTO_COMPACT_OVERRIDE,
    SSL_CERT_DIR: source.SSL_CERT_DIR,
    HTTP_PROXY: bridge,
    http_proxy: bridge,
    HTTPS_PROXY: bridge,
    https_proxy: bridge,
    ALL_PROXY: bridge,
    all_proxy: bridge,
    NO_PROXY: bypass,
    no_proxy: bypass,
  })
  expect(source.all_proxy).toBe('socks5h://127.0.0.1:1080')
  expect(() => antigravityCommandEnv(source, 'http://remote.invalid:8080')).toThrow(/^Invalid desktop proxy bridge$/)
})
