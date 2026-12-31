import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, test } from 'node:test'
import {
  GITHUB_RELEASES_URL,
  buildDownloadCandidates,
  downloadSummary,
  resolveDownloadTarget,
  resolveInitialSelection,
  startDirectDownload,
} from '../../lib/releaseDownload.js'

const pageSource = await readFile(new URL('./DownloadPage.tsx', import.meta.url), 'utf8')
const styleSource = await readFile(new URL('./download.css', import.meta.url), 'utf8')

test('a desktop-only release offers browser pairing and omits the withdrawn Android download', () => {
  const desktopOnly = { version: '0.9.0', tag: 'v0.9.0', assets: { 'win-x64': 'desktop.exe' } }
  assert.equal(resolveDownloadTarget(desktopOnly, 'android', null), null)
  assert.deepEqual(buildDownloadCandidates(desktopOnly, 'android', null), [])
  assert.match(pageSource, /!loading && !hasTarget && [\s\S]*?android \? c\.androidMissing : c\.missing/)
  assert.doesNotMatch(pageSource, /\/tag\/v0\.8\.0/)
  assert.match(pageSource, /手机浏览器/)
  assert.match(pageSource, /phone browser/)
  assert.match(pageSource, /Android 0\.1\.7 配对版/)
  assert.match(pageSource, /Android 0\.1\.7 companion app/)
})

test('warns existing users against downgrading when the previous installer is temporarily mirrored', () => {
  assert.match(pageSource, /manifest\?\.tag === 'v0\.7\.7'/)
  assert.match(pageSource, /请勿降级/)
  assert.match(pageSource, /do not downgrade/i)
})

test('an Android link downloads the matching public APK directly from its desktop release tag', async () => {
  const asset = 'agentmates-mobile-0.1.7-6b6aceb7-01f1-4690-bdbd-18a96142ba6a.apk'
  const manifest = {
    tag: 'v1.2.3', version: '1.2.3', assets: { 'win-x64': 'desktop.exe' },
    android: { version: '0.1.7', asset },
  }
  const { platform, arch } = resolveInitialSelection('?platform=android', { userAgent: 'Windows' })
  const target = resolveDownloadTarget(manifest, platform, arch)
  assert.equal(target?.fileName, asset)
  const requests = []
  await startDirectDownload(buildDownloadCandidates(manifest, platform, arch), {
    fallbackUrl: target.fallbackUrl,
    fetchImpl: async url => { requests.push(['probe', url]) },
    locationImpl: { assign: url => requests.push(['download', url]) },
  })
  assert.deepEqual(requests, [['download', `${GITHUB_RELEASES_URL}/download/v1.2.3/${asset}`]])
  const mismatched = { ...manifest, android: { ...manifest.android, version: '0.1.8' } }
  assert.equal(resolveDownloadTarget(mismatched, platform, arch), null)
  assert.equal(resolveDownloadTarget(mismatched, 'win', 'x64').fileName, 'desktop.exe')
})

describe('download page theme contract', () => {
  test('does not pass the React click event as the candidate list', () => {
    assert.match(pageSource, /onClick=\{\(\) => handleDownload\(\)\}/)
  })

  test('uses the shared documentation theme shell and theme stylesheet', () => {
    assert.match(pageSource, /import ['"]\.\.\/\.\.\/docs\/doc-wandor\.css['"]/)
    assert.match(pageSource, /className="docs-site dl-site"/)
    assert.match(pageSource, /className="u-skip"/)
    assert.doesNotMatch(styleSource, /\.(site-header|site-nav|brand|header-download)\b/)
  })

  test('passes the selected platform to the shared picker and localized header link', () => {
    assert.match(pageSource, /<PlatformSelector\s+value=\{selection\.platform\}/)
    assert.match(pageSource, /localeHref = downloadPagePath\(en \? 'zh' : 'en', selection\.platform\)/)
    assert.match(pageSource, /<SiteHeader\s+locale=\{locale\} localeHref=\{localeHref\} downloadPage/)
  })

  test('keeps loading, disabled and fallback actions on shared controls', () => {
    assert.match(pageSource, /<Button\s[\s\S]*?disabled=\{busy \|\| !hasTarget\}\s+aria-busy=\{loading \|\| busy\}/)
    assert.match(pageSource, /<ButtonLink\s+href=\{GITHUB_RELEASES_URL\}/)
  })

  test('places the download picker beside the introduction on desktop and stacks it first on narrow screens', () => {
    assert.match(styleSource, /grid-template-columns: minmax\(0, 0\.9fr\) minmax\(0, 1\.1fr\)/)
    assert.match(styleSource, /\.dl-page__head\s*\{[^}]*grid-column: 1;[^}]*grid-row: 1;/s)
    assert.match(styleSource, /\.dl-picker,\s*\.dl-empty\s*\{[^}]*grid-column: 2;[^}]*grid-row: 1 \/ span 2;/s)
    assert.match(styleSource, /@media \(max-width: 900px\)[\s\S]*?\.dl-picker,\s*\.dl-empty\s*\{\s*grid-column: 1;\s*grid-row: 2;/)
    assert.match(styleSource, /\.dl-content__intro\s*\{[^}]*grid-row: 3;/s)
    assert.match(pageSource, /downloadSummary\(manifest, locale, releaseHighlights\)/)
    assert.match(pageSource, /className="dl-release-summary"/)
  })

  test('shows bilingual notes only for the matching installer, retaining older Chinese feed summaries', () => {
    const highlights = { tag: 'v1.2.3', zh: '新版功能', en: 'New features' }
    const current = { tag: 'v1.2.3', version: '1.2.3' }
    const older = { tag: 'v1.2.2', version: '1.2.2', summary: '旧版摘要' }
    assert.equal(downloadSummary(current, 'zh', highlights), '新版功能')
    assert.equal(downloadSummary(current, 'en', highlights), 'New features')
    assert.equal(downloadSummary(older, 'zh', highlights), '旧版摘要')
    assert.equal(downloadSummary(older, 'en', highlights), '')
    assert.equal(downloadSummary({ ...current, version: '1.2.1' }, 'en', highlights), '')
    assert.equal(downloadSummary(null, 'zh', highlights), '')
    assert.ok(GITHUB_RELEASES_URL.endsWith('/releases'))
  })

  test('tightens the first-screen spacing while retaining shared breakpoints and theme tokens', () => {
    assert.match(styleSource, /padding: clamp\(44px, 5vw, 72px\).*56px;/)
    assert.match(styleSource, /@media \(max-width: 1180px\)/)
    assert.match(styleSource, /@media \(max-width: 900px\)/)
    assert.match(styleSource, /@media \(max-width: 620px\)/)
    assert.match(styleSource, /var\(--brand\)/)
    assert.match(styleSource, /var\(--surface\)/)
    assert.match(styleSource, /var\(--ink\)/)
  })
})
