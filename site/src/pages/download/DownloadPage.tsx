import { useEffect, useState } from 'react'
import { Download, ExternalLink } from 'lucide-react'

import SiteHeader from '../../components/SiteHeader'
import { Brand } from '../../components/navigation/Brand'
import { DownloadOptions } from '../../components/download/DownloadOptions'
import { PlatformSelector, type Platform } from '../../components/download/PlatformSelector'
import { Button, ButtonLink } from '../../components/ui/Button'
import { setPageMeta } from '../../lib/meta'
import { toSiteHref } from '../../content/docs'
import { downloadMeta } from '../../content/landingMeta'
import { releaseHighlights } from '../../generated/docs-index'
import {
  GITHUB_RELEASES_URL,
  PLATFORM_ARCHES,
  buildDownloadCandidates,
  downloadPagePath,
  downloadSummary,
  loadDownloadManifest,
  resolveDownloadTarget,
  resolveExtraDownloads,
  resolveInitialSelection,
  selectionForPlatform,
  startDirectDownload,
} from '../../lib/releaseDownload'
import '../../docs/doc-wandor.css'
import './download.css'

type Locale = 'zh' | 'en'
type Arch = (typeof PLATFORM_ARCHES)[Platform][number]
type Manifest = {
  version: string
  tag: string
  assets: Record<string, string>
  android?: { version: string; asset: string }
  extras?: Record<string, string>
  summary?: string
}

const ARCH_LABEL: Record<Arch, string> = {
  arm64: 'ARM64',
  x64: 'x64',
  x86_64: 'x86_64',
}

const copy = {
  zh: {
    title: '下载 EchoFlow AgentMates',
    platform: '操作系统',
    arch: '处理器架构',
    download: '下载安装包',
    androidDownload: '下载 Android APK',
    androidVersion: 'Android 版本',
    androidHint: '正式版需要扫码连接电脑，任务在电脑上运行。',
    androidUpdating: '更新正式版时，在手机上打开「设置 → 关于 → 检查应用更新」。ARM64 本机开发版可在「此手机」运行任务，需从 GitHub Actions 手动下载安装。',
    androidGuide: 'Android 安装与更新指南',
    androidMissing: '当前没有可验证的 Android 安装包。已安装的 Android 0.1.7 配对版可继续使用。首次连接可用手机浏览器扫描电脑上的二维码。',
    previousRelease: '此安装包供全新安装。已安装 v0.8.0 的用户请勿降级，请保留原数据目录，等待 v0.9.1 覆盖升级。',
    guide: '查看安装指南',
    loading: '正在加载安装包…',
    downloading: '正在准备下载…',
    version: '桌面版本',
    releaseNotes: '本次更新',
    otherFormats: '其他格式',
    unavailable: '暂时无法加载安装包列表。请前往 GitHub Releases，在 Assets 中选择含有对应系统安装包的版本。',
    missing: '该版本暂无对应安装包。',
    releases: '前往 GitHub Releases',
    sources: '优先使用加速线路，连接失败时自动切换到 GitHub。',
    updating: '更新前请保存工作。Windows 安装包目前未签名，可能触发 SmartScreen。Windows 和 Linux AppImage 可在「设置 → 关于」检查更新。未签名的 macOS 包、deb 和 rpm 需要手动更新。',
    macHint: 'Apple 芯片选 ARM64，Intel 芯片选 x64。',
  },
  en: {
    title: 'Download EchoFlow AgentMates',
    platform: 'Operating system',
    arch: 'Architecture',
    download: 'Download installer',
    androidDownload: 'Download Android APK',
    androidVersion: 'Android version',
    androidHint: 'Scan the QR code to pair the public release with a computer. Tasks run on that computer.',
    androidUpdating: 'Update the public release in Settings → About → Check for app updates. The ARM64 standalone development build runs tasks on your phone. Install and update it manually from GitHub Actions.',
    androidGuide: 'Android installation and updates',
    androidMissing: 'A verified Android download is unavailable. Keep using the Android 0.1.7 companion app if installed, or scan the desktop QR code with your phone browser.',
    previousRelease: 'For new installations only. If you have v0.8.0, do not downgrade. Keep your data directory and upgrade in place when v0.9.1 is available.',
    guide: 'Installation guide',
    loading: 'Loading installers…',
    downloading: 'Preparing download…',
    version: 'Desktop version',
    releaseNotes: 'Release notes',
    otherFormats: 'Other formats',
    unavailable: 'The installer list is unavailable. On GitHub Releases, look for a version with an installer for your system under Assets.',
    missing: 'This release has no installer for your selection.',
    releases: 'Open GitHub Releases',
    sources: 'If the mirrors are unavailable, the download switches to GitHub.',
    updating: 'Save your work before updating. Windows installers are currently unsigned and may trigger SmartScreen. On Windows and Linux AppImage, check for updates in Settings → About. Update unsigned macOS builds, deb and rpm packages manually.',
    macHint: 'Choose ARM64 for Apple silicon or x64 for Intel.',
  },
} as const

export default function DownloadPage({ locale = 'en' }: { locale?: Locale }) {
  const en = locale === 'en'
  const c = copy[locale]
  const [manifest, setManifest] = useState<Manifest | null>()
  const [selection, setSelection] = useState<{ platform: Platform; arch: Arch | null }>(resolveInitialSelection)
  const [busy, setBusy] = useState(false)
  const localeHref = downloadPagePath(en ? 'zh' : 'en', selection.platform)

  useEffect(() => {
    setPageMeta({
      alternate: en ? '/download' : '/en/download',
      canonical: en ? '/en/download' : '/download',
      ...downloadMeta[locale],
      lang: en ? 'en' : 'zh-CN',
    })
  }, [en, locale])

  useEffect(() => {
    let cancelled = false
    loadDownloadManifest({ baseUrl: import.meta.env.BASE_URL })
      .then((result) => {
        if (!cancelled) setManifest(result)
      })
      .catch(() => { if (!cancelled) setManifest(null) })
    return () => { cancelled = true }
  }, [])

  const candidates = manifest ? buildDownloadCandidates(manifest, selection.platform, selection.arch) : []
  const target = manifest ? resolveDownloadTarget(manifest, selection.platform, selection.arch) : null
  const android = selection.platform === 'android'
  const downloadLabel = android ? c.androidDownload : c.download
  const extras = manifest && !android ? resolveExtraDownloads(manifest) : []
  const version = android ? (target && manifest?.android?.version) : manifest?.version
  const guide = android ? '/mobile' : '/start/install'
  const loading = manifest === undefined
  const summary = android ? '' : downloadSummary(manifest, locale, releaseHighlights)
  const hasTarget = target !== null

  function selectPlatform(platform: Platform) {
    if (platform !== selection.platform) setSelection(selectionForPlatform(platform))
  }

  async function handleDownload(candidatesToTry = candidates, fallbackUrl = target?.fallbackUrl) {
    if (busy) return
    setBusy(true)
    try {
      await startDirectDownload(candidatesToTry, { fallbackUrl })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="docs-site dl-site">
      <a className="u-skip" href="#download-main">{en ? 'Skip to content' : '跳到正文'}</a>
      <SiteHeader locale={locale} localeHref={localeHref} downloadPage />
      <main className="dl-page" id="download-main" tabIndex={-1}>
        <div className="dl-page__inner">
          <header className="dl-page__head">
            <h1>{c.title}</h1>
            {manifest && version && (
              <a className="dl-version" href={`${GITHUB_RELEASES_URL}/tag/${manifest.tag}`} target="_blank" rel="noreferrer">
                {android ? c.androidVersion : c.version} v{version}
                <ExternalLink size={15} aria-hidden="true" />
              </a>
            )}
          </header>

          {manifest === null ? (
            <div className="dl-empty">
              <p role="status">{c.unavailable}</p>
              <ButtonLink href={GITHUB_RELEASES_URL} target="_blank" rel="noreferrer">
                {c.releases}
                <ExternalLink size={16} aria-hidden="true" />
              </ButtonLink>
            </div>
          ) : (
            <section className="dl-picker" aria-label={downloadLabel}>
              <div className="dl-field">
                <span className="dl-field__label">{c.platform}</span>
                <PlatformSelector value={selection.platform} onChange={selectPlatform} label={c.platform} />
              </div>

              {android && <p className="dl-field__hint">{c.androidHint}</p>}
              {!android && manifest?.tag === 'v0.7.7' && <p className="dl-field__hint" role="status">{c.previousRelease}</p>}
              {selection.arch !== null && (
                <div className="dl-field">
                  <span className="dl-field__label">{c.arch}</span>
                  <DownloadOptions
                    className="dl-arches"
                    label={c.arch}
                    options={PLATFORM_ARCHES[selection.platform].map(id => ({ id, label: ARCH_LABEL[id] }))}
                    value={selection.arch}
                    onChange={arch => setSelection({ platform: selection.platform, arch })}
                  />
                  {selection.platform === 'mac' && <p className="dl-field__hint">{c.macHint}</p>}
                </div>
              )}

              <div className="dl-field">
                <Button
                  type="button"
                  onClick={() => handleDownload()}
                  disabled={busy || !hasTarget}
                  aria-busy={loading || busy}
                >
                  <Download size={18} aria-hidden="true" />
                  {loading ? c.loading : busy ? c.downloading : downloadLabel}
                </Button>
                {!loading && !hasTarget && (
                  <p className="dl-field__hint" role="status">
                    {android ? c.androidMissing : c.missing}{' '}
                    {!android && <a href={GITHUB_RELEASES_URL} target="_blank" rel="noreferrer">{c.releases}</a>}
                  </p>
                )}
              </div>

              {extras.length > 0 && (
                <details className="dl-extras">
                  <summary>{c.otherFormats}</summary>
                  <ul>
                    {extras.map((extra) => (
                      <li key={extra.key}>
                        <a
                          href={extra.url}
                          aria-disabled={busy}
                          onClick={(event) => {
                            event.preventDefault()
                            void handleDownload(extra.candidates, extra.fallbackUrl)
                          }}
                        >
                          {extra.fileName}
                        </a>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </section>
          )}

          <div className="dl-content__intro">
            {manifest && !android && <p>{c.sources}</p>}
            <p>{android ? c.androidUpdating : c.updating}</p>
            <a className="dl-version" href={toSiteHref(en ? `/en${guide}` : guide)}>
              {android ? c.androidGuide : c.guide}<ExternalLink size={15} aria-hidden="true" />
            </a>
            {summary && (
              <p className="dl-release-summary"><strong>{c.releaseNotes}</strong>{summary}</p>
            )}
          </div>
        </div>
      </main>
      <footer className="dl-footer">
        <Brand href={toSiteHref(en ? '/en' : '/')} />
        <a href={toSiteHref(en ? '/en/start' : '/start')}>{en ? 'Documentation' : '使用文档'}</a>
      </footer>
    </div>
  )
}
