import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'bun:test'

function scannerScreen(scenario: string) {
  // Execute the real component with deterministic native adapters. This verifies
  // JS lifecycle and callback wiring, not Android camera frames or ML Kit decoding.
  const dir = mkdtempSync(join(tmpdir(), 'mobile-scanner-'))
  const script = `
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
let cursor = 0
const slots = []
let effects = []
let dirty = false
const appListeners = new Set()
let openSettings = async () => { throw Error('private settings body') }
const equal = (a, b) => a?.length === b?.length && a.every((v, i) => Object.is(v, b[i]))
const React = await import(${JSON.stringify(import.meta.resolve('react'))})
mock.module(${JSON.stringify(import.meta.resolve('react'))}, () => ({
  ...React,
  useEffectEvent: callback => callback,
  useRef(value) { const id = cursor++; return slots[id] ??= { current: value } },
  useState(initial) {
    const id = cursor++
    if (!(id in slots)) slots[id] = typeof initial === 'function' ? initial() : initial
    return [slots[id], (next) => {
      const value = typeof next === 'function' ? next(slots[id]) : next
      if (!Object.is(value, slots[id])) { slots[id] = value; dirty = true }
    }]
  },
  useEffect(effect, deps) {
    const id = cursor++
    if (!slots[id] || !equal(slots[id].deps, deps)) {
      const previous = slots[id]
      slots[id] = { deps }
      effects.push(() => { previous?.cleanup?.(); slots[id].cleanup = effect() })
    }
  },
}))
mock.module(${JSON.stringify(import.meta.resolve('react-native'))}, () => ({
  Linking: { openSettings: () => openSettings() }, Pressable: 'Pressable', View: 'View', ScrollView: 'ScrollView',
  AppState: { addEventListener: (_event, callback) => { appListeners.add(callback); return { remove: () => appListeners.delete(callback) } } },
  StyleSheet: { absoluteFill: {} }, Platform: { OS: 'android', select: values => values.android ?? values.default },
}))
mock.module(${JSON.stringify(import.meta.resolve('react-native-safe-area-context'))}, () => ({ useSafeAreaInsets: () => ({ top: 24, bottom: 0 }) }))
let granted = true
let canAskAgain = true
let permissionFailed = false
let permissionRequests = 0
let permissionReads = 0
let readCamera = async () => granted
let pickCalls = 0, decodeCalls = 0, finishPick, failPick, finishDecode, failDecode
let pendingResult = null
let pendingFailure = false
mock.module(${JSON.stringify(import.meta.resolve('expo-image-picker'))}, () => ({
  async getPendingResultAsync() {
    if (pendingFailure) { pendingFailure = false; throw new Error('private image URI unreadable') }
    const result = pendingResult; pendingResult = null; return result
  },
  launchImageLibraryAsync(options) {
    pickCalls++
    assert.deepEqual(options.mediaTypes, ['images'])
    assert.equal(options.allowsMultipleSelection, false)
    assert.equal(options.quality, 1)
    return new Promise((resolve, reject) => { finishPick = resolve; failPick = reject })
  },
}))
mock.module(${JSON.stringify(import.meta.resolve('expo-camera'))}, () => ({
  CameraView: 'CameraView', useCameraPermissions: () => [{ granted, canAskAgain }, async () => {
    permissionRequests++
    if (permissionFailed) throw new Error('mail@fixture.invalid /private/camera')
  }, async () => {
    permissionReads++
    granted = await readCamera()
  }],
  scanFromURLAsync(uri, types) {
    decodeCalls++
    assert.equal(uri, 'file:///fixture-only.png')
    assert.deepEqual(types, ['qr'])
    return new Promise((resolve, reject) => { finishDecode = resolve; failDecode = reject })
  },
}))
mock.module(${JSON.stringify(import.meta.resolve('../kit'))}, () => ({ Icon: 'Icon', useColors: () => ({}) }))
mock.module(${JSON.stringify(import.meta.resolve('../Logo'))}, () => ({ Logo: 'Logo' }))
mock.module(${JSON.stringify(import.meta.resolve('../Text'))}, () => ({ Text: 'Text' }))
mock.module(${JSON.stringify(import.meta.resolve('../theme'))}, () => ({ errorText: e => e.message }))
mock.module(${JSON.stringify(import.meta.resolve('./motion'))}, () => ({ ScanLine: 'ScanLine' }))
mock.module(${JSON.stringify(import.meta.resolve('../webChrome'))}, () => ({ simulatedPhoneChrome: false }))
const { Scanner } = await import(${JSON.stringify(import.meta.resolve('./Scanner'))})
const { receivedConnection } = await import(${JSON.stringify(import.meta.resolve('./connectForm'))})
const { connectionMessage } = await import(${JSON.stringify(import.meta.resolve('./connectionErrors'))})
const received = []
let issue = '', notice = '', active = true, tree
function render(firstRun = false) {
  do {
    dirty = false; cursor = 0
    notice = connectionMessage(issue)
    tree = Scanner({ active, firstRun, notice,
      onNotice: value => { issue = value }, onClose() {}, onPaste() {}, onManual() {},
      onScanned: value => { received.push(receivedConnection(value)) },
    })
    const pending = effects; effects = []; pending.forEach(effect => effect())
  } while (dirty)
}
function find(predicate, node = tree) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) { for (const child of node) { const result = find(predicate, child); if (result) return result } }
  else { if (predicate(node)) return node; if (node.props?.children !== undefined) return find(predicate, node.props.children) }
}
const photo = () => {
  const button = find(n => n.props?.title === '从相册选择二维码')
  assert.ok(button, 'the scanner must offer photo QR selection')
  return button
}
const camera = () => find(n => n.type === 'CameraView')
const tick = async () => { for (let i=0; i<8; i++) await Promise.resolve(); render() }
const picked = { canceled: false, assets: [{ uri: 'file:///fixture-only.png' }] }
const lan = 'http://127.0.0.1:3457/?h5Token=fixture-only-1753'
const remote = 'https://fixture.example/remote#pair=fixture-only-1753'

let locale = 'zh-CN'
Intl.DateTimeFormat.prototype.resolvedOptions = () => ({ locale })
` + scenario
  try {
    const file = join(dir, 'scanner.ts')
    writeFileSync(file, script)
    execFileSync(process.execPath, ['--no-env-file', '--no-install', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('photo QR selection shares the scanner result boundary and releases the camera safely', () => {
  scannerScreen(`
render(true)
assert.equal(find(n => n.type === 'Logo').props.label, '')
assert.ok(find(n => n.props?.children === 'EchoFlow AgentMates'))
assert.equal(JSON.stringify(tree).split('EchoFlow AgentMates').length, 2)
render()
assert.equal(find(n => n.type === 'Logo'), undefined)
assert.ok(find(n => n.props?.children?.includes?.('在电脑上打开 EchoFlow AgentMates')))
assert.equal(JSON.stringify(tree).split('EchoFlow AgentMates').length, 2)
assert.ok(camera(), 'camera scanning remains available')
const retryCamera = () => find(n => n.props?.title === '重试相机').props.onPress()
camera().props.onMountError({ message: 'Bearer camera-key /private/path' })
render()
assert.doesNotMatch(JSON.stringify(tree), /camera-key|private/)
assert.match(JSON.stringify(tree), /手动输入地址/)
retryCamera()
granted = false
permissionFailed = true
render()
find(n => n.props?.title === '允许使用相机').props.onPress()
await tick()
assert.doesNotMatch(JSON.stringify(tree), /mail@|private/)
assert.match(JSON.stringify(tree), /相机权限/)
retryCamera()
permissionFailed = false
canAskAgain = false
render()
find(n => n.props?.title === '在系统设置中开启相机').props.onPress()
await tick()
assert.doesNotMatch(JSON.stringify(tree), /private settings/)
assert.match(JSON.stringify(tree), /手动打开系统设置/)
retryCamera()
canAskAgain = true
granted = true
render()
const oldCamera = camera()
const start = photo().props.onPress
start(); start(); render()
assert.equal(pickCalls, 1, 'double tap cannot launch a second picker')
assert.equal(camera(), undefined, 'release the camera while the photo picker is open')
oldCamera.props.onBarcodeScanned({ data: remote })
oldCamera.props.onMountError({ message: 'private late mount error' })
render()
assert.equal(find(n => n.props?.title === '重试相机'), undefined, 'a late camera error cannot interrupt photo selection')
assert.equal(received.length, 0, 'a late camera event cannot race the photo picker')
finishPick(picked); await tick()
assert.equal(decodeCalls, 1)
assert.equal(camera(), undefined, 'keep camera paused through decoding')
finishDecode([{ type: 'qr', data: lan }]); await tick()
assert.deepEqual(received, [receivedConnection(lan)])

photo().props.onPress(); finishPick({ canceled: true, assets: null }); await tick()
assert.equal(decodeCalls, 1, 'cancel does not decode or connect')
assert.ok(camera(), 'cancel restores camera scanning')
camera().props.onBarcodeScanned({ data: lan })
camera().props.onBarcodeScanned({ data: lan })
assert.equal(received.length, 2, 'camera scanning still delivers once per QR after cancel')

granted = false; render()
photo().props.onPress(); finishPick(picked); await tick()
finishDecode([{ type: 'qr', data: remote }]); await tick()
assert.deepEqual(received[2], receivedConnection(remote), 'photo scanning works without camera permission')
assert.equal(camera(), undefined)

photo().props.onPress(); finishPick(picked); await tick()
finishDecode([]); await tick()
assert.match(notice, /没有识别到二维码/)
assert.equal(received.length, 3)
assert.ok(find(n => n.type === 'ScrollView'), 'short screens can scroll to photo actions and feedback')
const feedback = find(n => n.props?.accessibilityRole === 'alert')
assert.ok(feedback)
assert.notEqual(feedback.props.style?.position, 'absolute', 'feedback must reserve its layout space')

photo().props.onPress(); finishPick(picked); await tick()
finishDecode([{ type: 'qr', data: lan }, { type: 'qr', data: remote }]); await tick()
assert.match(notice, /多个二维码/)
assert.equal(received.length, 3, 'ambiguous photo must not pick a computer automatically')

photo().props.onPress(); failPick(new Error('picker unavailable')); await tick()
assert.match(notice, /无法识别这张图片/)

photo().props.onPress(); finishPick(picked); await tick()
failDecode(new Error('native failure with private data')); await tick()
assert.match(notice, /无法识别这张图片/)
assert.ok(!notice.includes('private data'), 'native errors must not expose image details')

photo().props.onPress(); finishPick(picked); await tick()
active = false; render()
finishDecode([{ type: 'qr', data: lan }]); await tick()
assert.equal(received.length, 3, 'leaving the scanner ignores the pending decoder result')
active = true; granted = true; render()
assert.ok(camera())
photo().props.onPress()
pendingFailure = true
for (const callback of appListeners) callback('active')
await tick()
assert.match(notice, /无法识别这张图片/)
assert.ok(!notice.includes('private image URI'))
assert.ok(camera(), 'recovery read failure releases the pending photo operation')
photo().props.onPress()
const abandonedPick = finishPick
pendingResult = picked
for (const callback of appListeners) callback('active')
await tick()
finishDecode([{ type: 'qr', data: lan }]); await tick()
assert.equal(received.length, 4, 'Android Activity recreation delivers the pending picker result')
abandonedPick(picked); await tick()
assert.equal(received.length, 4, 'the old picker promise cannot deliver the recovered result twice')
const callsBeforeResume = pickCalls
photo().props.onPress()
assert.equal(pickCalls, callsBeforeResume + 1, 'returning to the route can open the picker again')
finishPick(picked); await tick()
for (const slot of slots) slot?.cleanup?.()
finishDecode([{ type: 'qr', data: lan }]); await tick()
assert.equal(received.length, 4, 'unmounted scanner must not receive late results')
`)
})

test('扫码页五语覆盖拒绝、设置、手电筒、相册单选与恢复失败，长按钮允许换行', () => {
  scannerScreen(`
    granted = false
    canAskAgain = false
    const prompts = [
      ['zh-CN', '从相册选择二维码', '手动输入地址', '打开闪光灯', '在系统设置中开启相机', '没有识别到', '多个二维码', '无法识别'],
      ['zh-Hant-TW', '從相簿選擇 QR 碼', '手動輸入位址', '開啟手電筒', '在系統設定中開啟相機', '找不到', '多個 QR 碼', '無法辨識'],
      ['en-GB', 'Choose QR code from photos', 'Enter address manually', 'Turn on flashlight', 'Enable camera in settings', 'No QR code', 'multiple QR codes', 'Cannot read'],
      ['ja-JP', '写真から QR コードを選択', 'アドレスを手入力', 'ライトをオンにする', '設定でカメラを許可', '見つかりません', '複数', '読み取れません'],
      ['ko-KR', '사진에서 QR 코드 선택', '주소 직접 입력', '손전등 켜기', '설정에서 카메라 허용', '찾지 못했습니다', '여러 개', '읽을 수 없습니다'],
    ]
    for (const [language, pick, manual, torch, settings, missing, multiple, unreadable] of prompts) {
      locale = language
      render()
      const button = title => find(n => n.props?.title === title)
      const select = button(pick)
      assert.ok(select && button(manual) && button(settings), language)
      for (const [item, height] of [[select, 52], [button(settings), 44]]) {
        const style = item.type(item.props).props.style({ pressed: false })
        assert.equal(style.height, undefined)
        assert.ok(style.minHeight >= height)
      }
      assert.ok(JSON.stringify(tree).includes('Cloudflare'))
      assert.ok(JSON.stringify(tree).includes('EchoFlow AgentMates'))
      const light = find(n => n.props?.label === torch)
      light.props.onPress()
      render()
      assert.ok(notice)
      assert.equal(camera(), undefined)
      select.props.onPress()
      render()
      assert.ok(find(n => n.props?.disabled && n.props.icon === 'image'))
      finishPick(picked)
      await tick()
      finishDecode([])
      await tick()
      assert.ok(notice.includes(missing), language)
      button(pick).props.onPress()
      finishPick(picked)
      await tick()
      finishDecode([{ data: lan }, { data: remote }])
      await tick()
      assert.ok(notice.includes(multiple), language)
      pendingResult = { code: 'ERR_PICKER', message: 'Bearer private-data /private/path' }
      for (const callback of appListeners) callback('active')
      await tick()
      assert.ok(notice.includes(unreadable), language)
      assert.doesNotMatch(JSON.stringify(tree), /fixture-only|private|Bearer/)
      if (language !== 'zh-CN') assert.doesNotMatch(JSON.stringify(tree), /打开闪光灯|手动输入|只连接|粘贴配对|相机|正在识别/)
    }
    locale = 'en-GB'
    canAskAgain = true
    permissionFailed = true
    render()
    find(n => n.props?.title === 'Allow camera access').props.onPress()
    await tick()
    assert.match(JSON.stringify(tree), /Cannot request camera access/)
    locale = 'ko-KR'
    render()
    assert.match(JSON.stringify(tree), /권한을 요청할 수 없습니다/)
    assert.doesNotMatch(JSON.stringify(tree), /Cannot request|private|mail@/)
    assert.deepEqual(received, [])
    for (const slot of slots) slot?.cleanup?.()
    assert.equal(appListeners.size, 0)
  `)
})

test('从系统设置返回只重读一次相机状态，更新拒绝提示与语言，不重复申请或调起相册', () => {
  scannerScreen(`
    granted = false
    canAskAgain = false
    openSettings = async () => {}
    const resume = async () => {
      for (const callback of appListeners) callback('active')
      await tick()
    }
    render()
    assert.match(JSON.stringify(tree), /未允许使用相机/)
    await resume()
    assert.equal(permissionReads, 0)
    find(n => n.props?.title === '在系统设置中开启相机').props.onPress()
    await tick()
    readCamera = async () => true
    locale = 'en-US'
    await resume()
    assert.equal(permissionReads, 1)
    assert.ok(camera())
    assert.doesNotMatch(JSON.stringify(tree), /Camera access is off|未允许/)
    await resume()
    assert.equal(permissionReads, 1)
    granted = false
    render()
    find(n => n.props?.title === 'Enable camera in settings').props.onPress()
    await tick()
    readCamera = async () => { throw new Error('private camera status') }
    await resume()
    assert.equal(permissionReads, 2)
    assert.match(JSON.stringify(tree), /Cannot check camera access/)
    assert.doesNotMatch(JSON.stringify(tree), /private camera status/)
    readCamera = async () => true
    find(n => n.props?.title === 'Retry camera').props.onPress()
    await tick()
    assert.equal(permissionReads, 3)
    assert.ok(camera())
    assert.equal(permissionRequests, 0)
    assert.equal(pickCalls, 0)
    assert.equal(decodeCalls, 0)
    assert.deepEqual(received, [])
    for (const slot of slots) slot?.cleanup?.()
  `)
})
