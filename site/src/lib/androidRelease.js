// Both the site build and the live download endpoint use the published Android record.
export function isAndroidDownload(value) {
  if (typeof value?.asset !== 'string') return false
  const match = /^agentmates-mobile-(\d+\.\d+\.\d+)-[a-f0-9-]{36}\.apk$/.exec(value.asset)
  return match !== null && match[1] === value.version
}

export async function readAndroidDownload(tag, assets, readRecord) {
  const metadata = assets.find(asset => asset.name === 'mobile-release-android.json')
  if (!metadata || !Number.isSafeInteger(metadata.id) || metadata.id <= 0 ||
      !(metadata.size > 0 && metadata.size <= 65536)) return
  let record
  try {
    record = await readRecord(metadata)
  } catch {
    // The Android delivery can finish later than the desktop release.
    return
  }
  if (!isAndroidDownload(record) || record.schemaVersion !== 1 || record.platform !== 'android' ||
      record.destination !== 'github-release' || record.tag !== tag ||
      record.packageName !== 'com.echoflow.agentmates.mobile') return
  const apk = assets.find(asset => asset.name === record.asset)
  if (!apk || !(record.size > 0) || record.size !== apk.size ||
      !/^[a-f0-9]{64}$/.test(record.sha256) || apk.digest !== `sha256:${record.sha256}`) return
  return { version: record.version, asset: record.asset }
}
