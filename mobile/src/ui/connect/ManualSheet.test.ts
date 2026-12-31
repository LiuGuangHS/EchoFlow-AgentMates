import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { expect, test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

test('scanner connection form retains native parent boundaries as fields and keyboard change', () => {
  // Isolate native-module substitutes from the other Bun suites. Render the real
  // component's element tree: this verifies the RN layout contract, not Android's
  // mounting engine (the addViewAt regression still needs the device smoke path).
  const dir = mkdtempSync(join(tmpdir(), 'mobile-sheet-render-'))
  const report = join(dir, 'report.json')
  const script = `
    import { writeFileSync } from 'node:fs'
    import { mock } from 'bun:test'
    import assert from 'node:assert/strict'
    Intl.DateTimeFormat.prototype.resolvedOptions = () => ({ locale: 'zh-CN' })
    let keyboard = false
    mock.module(${JSON.stringify(import.meta.resolve('react-native'))}, () => ({
      View: 'View', Pressable: 'Pressable', useWindowDimensions: () => ({ height: 844 }),
    }))
    mock.module(${JSON.stringify(import.meta.resolve('react-native-safe-area-context'))}, () => ({ useSafeAreaInsets: () => ({ bottom: 34 }) }))
    mock.module(${JSON.stringify(import.meta.resolve('../kit'))}, () => ({
      Button: 'Button', FieldRow: 'FieldRow', Footnote: 'Footnote', Group: 'Group',
      IconButton: 'IconButton', TextButton: 'TextButton', InlineError: 'InlineError', Segmented: 'Segmented', Separator: 'Separator',
      Sheet: 'Sheet', Spinner: 'Spinner', useColors: () => ({}),
    }))
    mock.module(${JSON.stringify(import.meta.resolve('../Text'))}, () => ({ Text: 'Text' }))
    mock.module(${JSON.stringify(import.meta.resolve('./motion'))}, () => ({ useKeyboardShown: () => keyboard }))
    const { ManualSheet } = require(${JSON.stringify(import.meta.resolve('./ManualSheet'))})
    const noop = () => {}
    let cancelled = 0
    const base = {
      visible: true, onClose: noop, mode: 'lan', onModeChange: noop,
      name: 'QA desktop', onNameChange: noop, address: '', onAddressChange: noop,
      token: '', onTokenChange: noop, onPasteToken: noop, busy: false,
      status: '', error: '', onConnect: noop, onCancel: () => { cancelled++ }, onRescan: noop,
    }
    const rendered = []
    for (const state of [
      {},
      { address: 'http://127.0.0.1:3457/?h5Token=fixture-only' },
      { address: 'http://127.0.0.1:3457/?h5Token=fixture-only', busy: true },
      { mode: 'remote', address: 'https://fixture-phone.trycloudflare.com/remote#pair=fixture-only' },
      { mode: 'remote', address: 'https://phone.fixture.example:8443/remote#pair=fixture-only' },
    ]) {
      for (keyboard of [false, true]) {
        const sheet = ManualSheet({ ...base, ...state })
        assert.equal(sheet.props.dismissable, !state.busy)
        assert.equal(!!sheet.props.right.props.disabled, state.busy ?? false)
        assert.equal(sheet.props.right.props.onPress, state.busy ? undefined : noop)
        if (state.busy) {
          const cancel = sheet.props.footer.props.children[0]
          assert.equal(cancel.props.title, '取消连接')
          cancel.props.onPress()
        }
        const surface = sheet.props.children
        assert.equal(surface.type, 'View')
        assert.equal(surface.props.collapsable, false, 'form parent must remain native during sheet transitions')
        assert.equal(surface.props.collapsableChildren, false, 'segmented and field groups must keep their own parents')
        assert.equal(surface.props.children[0].type, 'Segmented')
        assert.equal(surface.props.children[1].type, 'Group')
        assert.equal(surface.props.children[0].props.value, state.mode ?? 'lan')
        assert.equal(surface.props.children[0].props.disabled, state.busy ?? false)
        assert.deepEqual(surface.props.children[0].props.options, [
          { label: '同一个局域网', value: 'lan' },
          { label: '远程连接', value: 'remote' },
        ])
        if (keyboard) assert.equal(surface.props.style.minHeight, 0)
        rendered.push({ keyboard, busy: state.busy ?? false, mode: state.mode ?? 'lan' })
      }
    }
    assert.equal(cancelled, 2)
    writeFileSync(${JSON.stringify(report)}, JSON.stringify(rendered))
  `
  try {
    execFileSync(process.execPath, ['--no-env-file', '--no-install', '-e', script], { cwd: dir, encoding: 'utf8' })
    expect(JSON.parse(readFileSync(report, 'utf8'))).toHaveLength(10)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('手输面板五语覆盖两种连接、未加密提醒、已有凭据和粘贴令牌的读屏标签', () => {
  phoneScreen(`
    let locale = 'zh-CN'
    Intl.DateTimeFormat.prototype.resolvedOptions = () => ({ locale })
    const dimensions = { width: 360, height: 640, fontScale: 1 }
    mock.module('react-native', () => ({ View: 'View', useWindowDimensions: () => dimensions }))
    mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 16 }) }))
    mock.module('./src/ui/connect/motion', () => ({ useKeyboardShown: () => false }))
    mock.module('./src/ui/kit', () => ({
      Button: 'Button', FieldRow: 'FieldRow', Footnote: 'Footnote', Group: 'Group',
      IconButton: 'IconButton', TextButton: 'TextButton', InlineError: 'InlineError', Segmented: 'Segmented',
      Separator: 'Separator', Sheet: 'Sheet', Spinner: 'Spinner', useColors: () => ({}),
    }))
    const { ManualSheet } = require('./src/ui/connect/ManualSheet')
    const lan = 'http://192.0.2.1:3456'
    const paste = () => {}
    const sheet = options => ManualSheet({
      visible: true, mode: 'lan', address: lan, onPasteToken: paste, ...options,
    }).props
    for (const [language, title, computer, placeholder, token, pasteLabel, warning, embedded, approval] of [
      ['zh-CN', '手动连接', '我的电脑', '必填', '访问令牌', '粘贴访问令牌', '未加密', '已包含', '请求电脑授权'],
      ['zh-TW', '手動連線', '我的電腦', '必填', '存取權杖', '貼上存取權杖', '未加密', '已包含', '要求授權'],
      ['en-US', 'Connect manually', 'My computer', 'Required', 'Token', 'Paste access token', 'unencrypted', 'already contains', 'Request approval'],
      ['ja-JP', '手動接続', 'マイコンピュータ', '必須', 'トークン', 'アクセストークンを貼り付け', '暗号化されません', '含まれ', '承認を依頼'],
      ['ko-KR', '수동 연결', '내 컴퓨터', '필수', '토큰', '액세스 토큰 붙여넣기', '암호화되지', '포함', '승인 요청'],
    ]) {
      locale = language
      const manual = sheet()
      assert.equal(manual.left.props.children, title)
      assert.equal(find(manual.children, 'FieldRow').props.placeholder, computer)
      const field = find(manual.children, 'FieldRow', token).props
      assert.equal(field.placeholder, placeholder)
      assert.equal(field.secureTextEntry, true)
      assert.equal(field.trailing.props.accessibilityLabel, pasteLabel)
      assert.equal(field.trailing.props.onPress, paste)
      assert.ok(find(manual.children, 'Footnote').props.children.includes(warning), language)
      const linked = sheet({ address: lan + '/?h5Token=fake-token' })
      assert.equal(find(linked.children, 'FieldRow', token), undefined)
      const note = find(linked.children, 'Footnote').props.children
      assert.ok(note.includes(embedded) && note.includes(warning), language)
      assert.ok(!note.includes('fake-token'))
      const remote = sheet({ mode: 'remote', error: 'error' })
      assert.equal(find(remote.footer, 'Button').props.title, approval)
      const instruction = find(remote.children, 'Footnote').props.children
      assert.match(instruction, /Cloudflare/)
      assert.doesNotMatch(instruction, /HTTP|fake-token/)
      if (language !== 'zh-CN') {
        assert.doesNotMatch(JSON.stringify([manual, remote, sheet({ busy: true })]), /同一个局域网|手动连接|取消连接|访问令牌|重新扫码|公网|连接方式|我的电脑|远程连接/)
      }
    }
    dimensions.fontScale = 2
    for (const [language, lanLabel, remoteLabel] of [
      ['zh-CN', '局域网', '远程'], ['zh-Hant-HK', '區域網路', '遠端'], ['en-GB', 'LAN', 'Remote'],
      ['ja-JP', 'LAN', 'リモート'], ['ko-KR', 'LAN', '원격'],
    ]) {
      locale = language
      const segment = find(sheet().children, 'Segmented').props
      assert.deepEqual(segment.options, [{ label: lanLabel, value: 'lan' }, { label: remoteLabel, value: 'remote' }])
      assert.ok(segment.height >= 48, 'allow for the two-pixel inset on each side')
    }
  `)
})
