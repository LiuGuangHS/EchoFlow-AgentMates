import assert from 'node:assert/strict'
import { test } from 'node:test'

import { buildReleaseManifest, onRequest } from './download-manifest.js'

const assets = [
  'EchoFlow-AgentMates-0.8.0-win-x64.exe',
  'EchoFlow-AgentMates-0.8.0-win-arm64.exe',
  'EchoFlow-AgentMates-0.8.0-mac-arm64.dmg',
  'EchoFlow-AgentMates-0.8.0-mac-x64.dmg',
  'EchoFlow-AgentMates-0.8.0-linux-x86_64.AppImage',
  'EchoFlow-AgentMates-0.8.0-linux-arm64.AppImage',
  'EchoFlow-AgentMates-0.8.0-linux-amd64.deb',
  'EchoFlow-AgentMates-0.8.0-linux-aarch64.rpm',
].map(name => ({ name }))

test('builds a manifest from the new release inventory only', () => {
  assert.deepEqual(buildReleaseManifest({ tag_name: 'v0.8.0', assets }), {
    version: '0.8.0',
    tag: 'v0.8.0',
    assets: {
      'win-x64': 'EchoFlow-AgentMates-0.8.0-win-x64.exe',
      'win-arm64': 'EchoFlow-AgentMates-0.8.0-win-arm64.exe',
      'mac-arm64': 'EchoFlow-AgentMates-0.8.0-mac-arm64.dmg',
      'mac-x64': 'EchoFlow-AgentMates-0.8.0-mac-x64.dmg',
      'linux-x86_64': 'EchoFlow-AgentMates-0.8.0-linux-x86_64.AppImage',
      'linux-arm64': 'EchoFlow-AgentMates-0.8.0-linux-arm64.AppImage',
    },
    extras: {
      'deb-x64': 'EchoFlow-AgentMates-0.8.0-linux-amd64.deb',
      'rpm-arm64': 'EchoFlow-AgentMates-0.8.0-linux-aarch64.rpm',
    },
  })
})

test('publishes only the Android APK confirmed by the matching release record and inventory', async () => {
  const asset = 'agentmates-mobile-0.1.7-6b6aceb7-01f1-4690-bdbd-18a96142ba6a.apk'
  const record = {
    schemaVersion: 1, platform: 'android', destination: 'github-release', tag: 'v0.8.0',
    version: '0.1.7', packageName: 'com.echoflow.agentmates.mobile', asset, sha256: 'a'.repeat(64), size: 500,
  }
  const inventory = [...assets, { name: asset, size: record.size, digest: 'sha256:' + record.sha256 },
    { name: 'agentmates-standalone-arm64.apk' }, { name: 'mobile-release-android.json', id: 23, size: 870 }]
  async function load(changes = {}, list = inventory) {
    const response = await onRequest({
      request: new Request('https://agentmates.echoflow.cn/download-manifest'),
      env: { RELEASE_TAG: record.tag },
      fetchImpl: async (url, options) => {
        if (url.endsWith('/tags/v0.8.0')) return Response.json({ tag_name: record.tag, assets: list })
        assert.equal(url, 'https://api.github.com/repos/LiuGuangHS/EchoFlow-AgentMates/releases/assets/23')
        assert.equal(options.headers.Accept, 'application/octet-stream')
        return changes ? Response.json({ ...record, ...changes }) : new Response(null, { status: 404 })
      },
    })
    assert.equal(response.status, 200)
    const manifest = await response.json()
    assert.equal(manifest.assets['win-x64'], assets[0].name)
    return manifest.android
  }
  assert.deepEqual(await load(), { version: record.version, asset })
  assert.equal(await load({}, inventory.slice(0, -1)), undefined)
  assert.equal(await load({}, inventory.filter(item => item.name !== asset)), undefined)
  for (const change of [null, { packageName: record.packageName + '.standalone' }, { tag: 'v0.8.1' },
    { asset: 'agentmates-standalone-arm64.apk' }, { sha256: 'b'.repeat(64) }, { size: 0 }, { version: 'latest' }]) {
    assert.equal(await load(change), undefined)
  }
})

test('rejects an installer from the old release identity', () => {
  assert.throws(
    () => buildReleaseManifest({
      tag_name: 'v0.8.0',
      assets: [{ name: 'EchoFlow-Code-0.8.0-win-x64.exe' }],
    }),
    /unexpected release asset/,
  )
})

test('requests the configured fixed release tag', async () => {
  const calls = []
  const response = await onRequest({
    request: new Request('https://agentmates.echoflow.cn/download-manifest'),
    env: { RELEASE_TAG: 'v0.8.0' },
    fetchImpl: async (url) => {
      calls.push(url)
      return new Response(JSON.stringify({ tag_name: 'v0.8.0', assets }))
    },
  })
  assert.equal(response.status, 200)
  assert.deepEqual(calls, ['https://api.github.com/repos/LiuGuangHS/EchoFlow-AgentMates/releases/tags/v0.8.0'])
  assert.match(response.headers.get('content-type') ?? '', /application\/json/)
  assert.equal((await response.json()).tag, 'v0.8.0')
})

test('uses latest only when explicitly allowed for preview use', async () => {
  const calls = []
  const response = await onRequest({
    request: new Request('https://agentmates.echoflow.cn/download-manifest'),
    env: { ALLOW_LATEST_RELEASE: 'true' },
    fetchImpl: async (url) => {
      calls.push(url)
      return new Response(JSON.stringify({ tag_name: 'v0.8.0', assets }))
    },
  })
  assert.equal(response.status, 200)
  assert.deepEqual(calls, ['https://api.github.com/repos/LiuGuangHS/EchoFlow-AgentMates/releases/latest'])
})

test('rejects a missing or invalid release tag without calling GitHub', async () => {
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(url)
    return new Response(JSON.stringify({ tag_name: 'v0.8.0', assets }))
  }

  const missing = await onRequest({
    request: new Request('https://agentmates.echoflow.cn/download-manifest'),
    env: {},
    fetchImpl,
  })
  const invalid = await onRequest({
    request: new Request('https://agentmates.echoflow.cn/download-manifest'),
    env: { RELEASE_TAG: 'latest' },
    fetchImpl,
  })

  assert.equal(missing.status, 500)
  assert.deepEqual(await missing.json(), { error: 'release_misconfigured' })
  assert.equal(missing.headers.get('cache-control'), 'no-store')
  assert.equal(invalid.status, 500)
  assert.deepEqual(await invalid.json(), { error: 'release_misconfigured' })
  assert.deepEqual(calls, [])
})

test('returns a safe error when GitHub cannot provide the release', async () => {
  const response = await onRequest({
    request: new Request('https://agentmates.echoflow.cn/download-manifest'),
    env: { RELEASE_TAG: 'v0.8.0' },
    fetchImpl: async () => { throw new Error('network failure') },
  })

  assert.equal(response.status, 502)
  assert.deepEqual(await response.json(), { error: 'release_unavailable' })
})
