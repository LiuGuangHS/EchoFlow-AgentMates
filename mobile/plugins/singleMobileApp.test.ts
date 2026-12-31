import { expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { CURRENT_PUSH_CATEGORIES, LEGACY_PERSISTED_TAGS } from '../../src/shared/brandCompatibility'
import { withLocalRuntime } from '../app.config'
import { redirectSystemPath } from '../src/app/+native-intent'
import { cancelNotificationApproval, takeNotificationApproval } from '../src/core/approvalHandoff'

/** Repo root, two levels above mobile/plugins/. */
const root = new URL('../../', import.meta.url)
const read = (path: string) => readFileSync(new URL(path, root), 'utf8')
const exists = (path: string) => existsSync(new URL(path, root))

test('mobile ships exactly one Expo app and one EAS delivery workflow', () => {
  expect(exists('mobile/legacy-webview/')).toBe(false)
  expect(exists('.github/workflows/release-mobile-apk.yml')).toBe(false)
  for (const required of [
    'mobile/app.json',
    'mobile/app.config.ts',
    'mobile/eas.json',
    'mobile/RELEASING.md',
    'scripts/mobile-release.ts',
    '.github/workflows/release-mobile.yml',
  ]) {
    expect(exists(required)).toBe(true)
  }
})

test('no legacy WebView references remain in the build and release inputs', () => {
  expect(read('.easignore')).not.toContain('legacy-webview')
  expect(read('.github/workflows/release-mobile.yml')).not.toContain('legacy-webview')
  expect(read('scripts/mobile-release.ts')).not.toContain('legacy-webview')
  expect(read('mobile/package.json')).not.toContain('legacy-webview')
})

test('the single app keeps one Android/iOS identity and one user version', () => {
  const expo = JSON.parse(read('mobile/app.json')).expo
  const pkg = JSON.parse(read('mobile/package.json'))
  expect(pkg.version).toBe(expo.version)
  expect(expo.android.package).toBe('com.echoflow.agentmates.mobile')
  expect(expo.ios.bundleIdentifier).toBe(expo.android.package)
  expect(expo.scheme).toBe('codemobile')
})

test('Duty notification links use the registered scheme and stay scoped to each Android package', () => {
  const { expo } = JSON.parse(read('mobile/app.json'))
  const ordinary = withLocalRuntime(expo, {})
  const standalone = withLocalRuntime(expo, { ECHOFLOW_MOBILE_RUNTIME_DIR: fileURLToPath(root) })
  const duty = read('mobile/modules/agentmates-duty/android/src/main/java/app/agentmates/duty/DutyService.kt')
  expect(standalone.android?.package).toBe(ordinary.android?.package + '.standalone')
  expect(duty).toContain(`val scheme = if (packageName.endsWith(".standalone")) "${standalone.scheme}" else "${ordinary.scheme}"`)
  expect(duty).toContain('val base = sessionId?.let { "$scheme:///chat/${enc(it)}?host=${enc(host.hostId)}"')
  expect(duty).toContain('requestId?.let { id -> "&requestId=${enc(id)}" }')
  expect(duty).toContain('URLEncoder.encode(value, "UTF-8").replace("+", "%20")')
  expect(duty).toContain('Intent(Intent.ACTION_VIEW, Uri.parse(uri)).setPackage(packageName)')
  expect(duty).toContain('else packageManager.getLaunchIntentForPackage(packageName) ?: Intent().setPackage(packageName)')
  expect(duty).toContain('.setContentIntent(launchIntent(base))')
  expect(duty).toContain('.setContentIntent(launchIntent(null))')
  expect(duty).toContain('base != null && requestId != null')
  expect(duty).toContain('launchIntent("$base&notificationAction=allow")')
  expect(duty).toContain('launchIntent("$base&notificationAction=deny")')
  const post = duty.slice(duty.indexOf('private fun post('), duty.indexOf('private fun enc('))
  expect(post).toContain('data.has("requestInstanceId")')
  expect(post).toContain('"&requestInstanceId=" + enc(data.opt("requestInstanceId") as? String ?: "")')
  expect(post).toContain('(requestId?.let { id -> "&requestId=${enc(id)}" } ?: "") + instance')
  expect(post).toContain('if (base != null && requestId != null &&')
  expect(post).toContain(`(item.optString("category") == "${CURRENT_PUSH_CATEGORIES.tool}" || item.optString("category") == "${LEGACY_PERSISTED_TAGS.pushCategoryTool}")`)
})

test('Android duty marks plain result bodies from the pulling host in both apps, without approval fields', () => {
  const duty = read('mobile/modules/agentmates-duty/android/src/main/java/app/agentmates/duty/DutyService.kt')
  const post = duty.slice(duty.indexOf('private fun post('), duty.indexOf('private fun enc('))
  expect(post).toContain(`val resultCategory = item.optString("category") == "${CURRENT_PUSH_CATEGORIES.result}" || item.optString("category") == "${LEGACY_PERSISTED_TAGS.pushCategoryResult}"`)
  expect(post).toContain('val result = if (resultCategory &&')
  expect(post).toContain('event == "completed" || event == "error"')
  expect(post).toContain('data.length() == 3 && data.opt("hostId") == host.hostId && data.opt("sessionId") is String')
  expect(post).toContain('val deliveryId = item.opt("id") as? String')
  expect(post).toContain('!deliveryId.isNullOrBlank()')
  expect(post).toContain('"&dutyResult=$event&dutyId=${enc(deliveryId)}" else ""')
  expect(post).toContain('+ instance + result')
  expect(post).toContain('if (runTag != null) "&dutyRun=${enc(data.getString("runId"))}" else ""')
  expect(post).toContain('+ instance + result + scheduled')
})

test('Duty notification action links keep the Android instance through cold launch and legacy links stay usable', () => {
  const route = (path: string) => new URL(redirectSystemPath({ path, initial: true }), 'codemobile:///').searchParams
  try {
    for (const scheme of ['codemobile', 'agentmates-standalone']) {
      const base = `${scheme}:///chat/task?host=desk&requestId=same`
      const current = base + '&requestInstanceId=new%20%26%2B%23'
      expect(route(current).has('notificationTap')).toBe(false)
      expect(route(base + '&requestInstanceId=&notificationAction=allow').has('notificationTap')).toBe(false)
      const action = scheme === 'codemobile' ? 'allow' : 'deny'
      const path = current + '&notificationAction=' + action
      const token = route(path).get('notificationTap')!
      expect(takeNotificationApproval(token)).toMatchObject({
        hostId: 'desk', sessionId: 'task', requestId: 'same', requestInstanceId: 'new &+#', action,
      })
      expect(takeNotificationApproval(route(path).get('notificationTap')!)).toBeUndefined()
      const legacy = takeNotificationApproval(route(base + '&notificationAction=' + action).get('notificationTap')!)
      expect(legacy?.action).toBe(action)
      expect(legacy?.requestInstanceId).toBeUndefined()
    }
  } finally { cancelNotificationApproval() }
})
