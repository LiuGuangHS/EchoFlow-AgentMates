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

function androidReleaseFixture() {
  const asset = 'agentmates-mobile-0.1.7-6b6aceb7-01f1-4690-bdbd-18a96142ba6a.apk'
  const record = {
    schemaVersion: 1, platform: 'android', destination: 'github-release', tag: 'v0.8.0',
    version: '0.1.7', packageName: 'com.echoflow.agentmates.mobile', asset, sha256: 'a'.repeat(64), size: 500,
  }
  const inventory = [...assets, { name: asset, size: record.size, digest: 'sha256:' + record.sha256 },
    { name: 'agentmates-standalone-arm64.apk' }, { name: 'mobile-release-android.json', id: 23, size: 870 }]
  return { asset, record, inventory }
}

test('publishes only the Android APK confirmed by the matching release record and inventory', async () => {
  const { asset, record, inventory } = androidReleaseFixture()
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

for (const [method, failure, fail] of [
  ['GET', 'HTTP 503', () => new Response(null, { status: 503 })],
  ['GET', 'network failure', () => { throw new Error('connection reset') }],
  ['GET', 'truncated JSON', () => new Response('{')],
  ['HEAD', 'HTTP 503', () => new Response(null, { status: 503 })],
]) {
  test(`${method} does not cache a desktop-only manifest after Android record ${failure}`, async () => {
    const { asset, record, inventory } = androidReleaseFixture()
    let unavailable = true
    function load(method) {
      return onRequest({
        request: new Request('https://agentmates.echoflow.cn/download/manifest.json', { method }),
        env: { RELEASE_TAG: record.tag },
        fetchImpl: async url => {
          if (url.endsWith(`/tags/${record.tag}`)) return Response.json({ tag_name: record.tag, assets: inventory })
          assert.ok(url.endsWith('/assets/23'))
          return unavailable ? fail() : Response.json(record)
        },
      })
    }

    const degraded = await load(method)
    assert.equal(degraded.status, 200)
    if (method === 'HEAD') {
      assert.equal(degraded.body, null)
    } else {
      const manifest = await degraded.json()
      assert.equal(manifest.assets['win-x64'], assets[0].name)
      assert.equal(manifest.android, undefined)
    }
    assert.equal(degraded.headers.get('cache-control'), 'no-store')

    unavailable = false
    const recovered = await load('GET')
    assert.equal(recovered.headers.get('cache-control'), 'public, max-age=60, s-maxage=300')
    const manifest = await recovered.json()
    assert.equal(manifest.tag, record.tag)
    assert.deepEqual(manifest.android, { version: record.version, asset })
  })
}

test('rejects an installer from the old release identity', () => {
  assert.throws(
    () => buildReleaseManifest({
      tag_name: 'v0.8.0',
      assets: [{ name: 'EchoFlow-Code-0.8.0-win-x64.exe' }],
    }),
    /unexpected release asset/,
  )
})

test('serves the original six v0.7.7 installers only when explicitly pinned', async () => {
  const original = {
    id: 447165522, tag_name: 'v0.7.7', draft: false, prerelease: false,
    assets: assets.map(({ name }) => ({ name: name.replace('EchoFlow-AgentMates-0.8.0-', 'EchoFlow-Code-0.7.7-') })),
  }
  async function load(env, release = original) {
    return onRequest({
      request: new Request('https://agentmates.echoflow.cn/download/manifest.json'),
      env,
      fetchImpl: async () => Response.json(release),
    })
  }
  const pin = { RELEASE_TAG: 'v0.7.7' }
  const response = await load(pin)
  assert.equal(response.status, 200)
  const manifest = await response.json()
  assert.equal(manifest.tag, pin.RELEASE_TAG)
  assert.equal(Object.keys(manifest.assets).length, 6)
  assert.equal(manifest.assets['win-x64'], 'EchoFlow-Code-0.7.7-win-x64.exe')
  assert.equal(manifest.extras['rpm-arm64'], 'EchoFlow-Code-0.7.7-linux-aarch64.rpm')
  for (const invalid of [
    await load({ ALLOW_LATEST_RELEASE: 'true' }),
    await load({ RELEASE_TAG: 'v0.9.1' }),
    await load(pin, { ...original, id: 1 }),
    await load(pin, { ...original, id: 1, assets }),
    await load(pin, { ...original, assets }),
    await load(pin, { ...original, draft: true }),
    await load(pin, { ...original, prerelease: true }),
  ]) {
    assert.equal(invalid.ok, false)
    assert.equal(invalid.headers.get('cache-control'), 'no-store')
  }
})

test('rejects a public response for a different pinned version', async () => {
  const response = await onRequest({
    request: new Request('https://agentmates.echoflow.cn/download/manifest.json'),
    env: { RELEASE_TAG: 'v0.9.1' },
    fetchImpl: async () => Response.json({ tag_name: 'v0.8.0', assets }),
  })
  assert.equal(response.status, 404)
  assert.equal(response.headers.get('cache-control'), 'no-store')
})

test('a withdrawn or pre-release version cannot populate the public download cache', async () => {
  for (const upstream of [
    new Response(null, { status: 404 }),
    Response.json({ tag_name: 'v0.8.0', assets, draft: true }),
    Response.json({ tag_name: 'v0.8.0', assets, prerelease: true }),
  ]) {
    const response = await onRequest({
      request: new Request('https://agentmates.echoflow.cn/download/manifest.json'),
      env: { RELEASE_TAG: 'v0.8.0' },
      fetchImpl: async () => upstream,
    })
    assert.equal(response.status, 404)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await response.json(), { error: 'release_unavailable' })
  }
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
  assert.equal(response.headers.get('cache-control'), 'public, max-age=60, s-maxage=300')
  const manifest = await response.json()
  assert.equal(manifest.tag, 'v0.8.0')
  assert.equal(manifest.android, undefined)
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
