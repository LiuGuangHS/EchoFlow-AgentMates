import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

// Mount the real sheet and use temporary files for the picker, workspace reads and Expo handles.
function filesScreen(scenario: string, { hostId = '@phone', defaultProject = false, sessionId = '任务#1' } = {}) {
  phoneScreen(String.raw`
    const fs = require('node:fs')
    const { tmpdir } = require('node:os')
    const { dirname, basename, join } = require('node:path')
    const { fileURLToPath, pathToFileURL } = require('node:url')
    const sandbox = fs.mkdtempSync(join(tmpdir(), 'phone-import-'))
    let page, releaseWorkspace
    try {
      const root = join(sandbox, 'project')
      const workDir = ${defaultProject} ? root : join(root, '项目 #1')
      const folder = '草稿 & 资料'
      const child = join(workDir, folder)
      fs.mkdirSync(child, { recursive: true })
      const source = join(sandbox, 'picked.bin')
      const cache = join(sandbox, 'cache')
      const picker = join(cache, 'DocumentPicker')
      fs.mkdirSync(picker, { recursive: true })
      const bytes = Buffer.from([0, 255, 254, 13, 10, 42])
      fs.writeFileSync(source, bytes)
      const asset = { uri: pathToFileURL(source).href, name: '第 1 份#.bin', size: bytes.length }
      const selected = { canceled: false, assets: [asset] }
      let pick = async () => selected
      let picks = 0
      mock.module('expo-document-picker', () => ({
        getDocumentAsync(options) {
          assert.equal(options.copyToCacheDirectory, true)
          assert.equal(options.multiple, false)
          picks++
          return pick()
        },
      }))
      let failWrite = false, beforeRename, onWrite
      class File {
        constructor(uri) { this.uri = uri; this.path = fileURLToPath(uri) }
        get name() { return basename(this.path) }
        get parentDirectory() { return new Directory(pathToFileURL(dirname(this.path)).href) }
        get size() { return fs.statSync(this.path).size }
        open(mode) {
          const handle = fs.openSync(this.path, mode === 'r' ? 'r' : 'r+')
          return {
            async readBytes(length) {
              const chunk = Buffer.alloc(length)
              return chunk.subarray(0, fs.readSync(handle, chunk))
            },
            async writeBytes(chunk) {
              fs.writeSync(handle, chunk)
              if (failWrite) throw new Error('ENOSPC')
              onWrite?.()
            },
            close: () => fs.closeSync(handle),
          }
        }
        rename(name) {
          const target = join(dirname(this.path), name)
          beforeRename?.(target)
          if (fs.existsSync(target)) throw new Error('EEXIST')
          fs.renameSync(this.path, target)
          this.path = target
          this.uri = pathToFileURL(target).href
        }
        delete() { fs.unlinkSync(this.path) }
      }
      class Directory {
        constructor(uri, ...parts) { this.path = join(fileURLToPath(uri.uri ?? uri), ...parts) }
        get uri() { return pathToFileURL(this.path).href }
        list() { return fs.readdirSync(this.path).map(name => new File(pathToFileURL(join(this.path, name)).href)) }
        createFile(name) {
          const path = join(this.path, name)
          if (!fs.existsSync(path)) fs.writeFileSync(path, '', { flag: 'wx' })
          return new File(pathToFileURL(path).href)
        }
      }
      mock.module('expo-file-system', () => ({
        Directory, File, FileMode: { ReadOnly: 'r', WriteOnly: 'w' },
        Paths: { cache: new Directory(pathToFileURL(cache).href) },
      }))
      mock.module('expo-crypto', () => ({ randomUUID: () => 'fixture-id' }))
      const host = { id: '${hostId}', name: '设备', auth: 'lan', url: 'http://127.0.0.1:4321' }
      Object.assign(route, { id: '${sessionId}', host: host.id, tab: 'all' })
      const base = '/api/sessions/' + encodeURIComponent(route.id)
      const summary = { id: route.id, workDir, workDirExists: true }
      const reads = []
      const { ApiClient } = require('./src/core/client')
      const client = new ApiClient(host, 'fixture', {
        localInstanceId: host.id === '@phone' ? 'instance' : undefined,
        async fetch(input, init) {
          assert.equal(init.method, 'GET')
          const url = new URL(input)
          if (url.pathname === base + '/summary') return Response.json(summary)
          if (url.pathname === base + '/turn-checkpoints') return Response.json({ checkpoints: [] })
          assert.equal(url.pathname, base + '/workspace/tree')
          const path = url.searchParams.get('path')
          reads.push(path)
          const entries = fs.readdirSync(join(workDir, path), { withFileTypes: true })
            .map(entry => ({ name: entry.name, isDirectory: entry.isDirectory(), path: join(path, entry.name) }))
          return Response.json({ state: 'ok', path, entries })
        },
      })
      mock.module('./src/state/AppContext', () => ({
        useConnection: () => ({ client, host }),
        useApp: () => ({ phoneProject: root, phoneInstance: 'instance' }),
      }))
      mock.module('react-native', () => ({
        View: 'View', Pressable: 'Pressable', ScrollView: 'ScrollView', TextInput: 'TextInput',
        Platform: { OS: 'android' }, useWindowDimensions: () => ({ height: 750 }),
        Animated: { Value: class { interpolate() {} }, timing: () => ({ start() {} }), View: 'AnimatedView' },
        BackHandler: { addEventListener: () => ({ remove() {} }) }, Easing: { out() {} },
      }))
      mock.module('expo-router', () => ({
        Stack: { Screen: 'Stack.Screen' }, useLocalSearchParams: () => route, useFocusEffect: fn => effect(fn, [fn]),
        router: { push: input => navigation.push(input) },
      }))
      mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 20, bottom: 0 }) }))
      const { bindWorkspaceSettings } = require('./src/ui/navigation')
      const imports = []
      const bind = device => bindWorkspaceSettings(device, assert.fail, {
        drafts: new Map(), open: assert.fail,
        imported: (sessionId, path) => imports.push([device, sessionId, path]),
      })
      releaseWorkspace = bind(host.id)
      mock.module('./src/ui/results/hooks', () => ({ useCheckpointFileSummaries: () => () => undefined }))
      mock.module('./src/ui/kit', () => ({
        useColors: () => ({}), TextButton: 'TextButton', SearchField: 'SearchField', Icon: 'Icon', Mono: 'Mono',
        EmptyState: 'EmptyState', FloatingButton: 'FloatingButton', Loading: 'Loading', InlineError: 'InlineError',
      }))
      stub('expo-linear-gradient', 'LinearGradient')
      stub('./src/ui/KeyboardViewport', 'KeyboardViewport')
      const Files = require('./src/app/files').default
      const { TreeFileRow, FilesSearchBar, FilesTabs } = require('./src/ui/files/FileRows')
      page = screen(() => {
        const sheet = Files()
        return sheet.type(sheet.props)
      })
      page.render()
      await tick()
      const action = (title = '导入文件') => find(page.render(), 'TextButton', title)?.props
      const error = () => find(page.render(), 'InlineError')?.props.text
      ${scenario}
      assert.deepEqual(fs.readFileSync(source), bytes)
    } finally {
      page?.dispose()
      releaseWorkspace?.()
      fs.rmSync(sandbox, { force: true, recursive: true })
    }
  `)
}

test('an expanded phone folder imports a binary copy, refreshes the tree and opens its session path', () => {
  filesScreen(`
    const original = join(child, '第 1 份#.BIN')
    fs.writeFileSync(original, 'old')
    fs.mkdirSync(join(child, '第 1 份# (1).bin'))
    const row = find(page.render(), TreeFileRow)
    find(row.type(row.props), 'Pressable').props.onPress()
    await tick()
    const button = action('导入到这里')
    assert.ok(button?.accessibilityLabel.includes(folder))
    const first = button.onPress()
    button.onPress()
    assert.equal(action('导入到这里').disabled, true)
    await first
    await tick()
    const name = '第 1 份# (2).bin'
    assert.equal(picks, 1)
    assert.deepEqual(imports, [['@phone', route.id, folder + '/' + name]])
    assert.equal(fs.readFileSync(original, 'utf8'), 'old')
    assert.deepEqual(fs.readFileSync(join(child, name)), bytes)
    assert.deepEqual(fs.readdirSync(workDir), [folder])
    assert.equal(reads.at(-1), folder)
    const rows = find(page.render(), 'ScrollView').props.children.flat(Infinity)
    assert.ok(!find(find(page.render(), 'ScrollView'), 'TextButton', '打开'), 'feedback stays visible above a scrolled list')
    const copy = rows.find(node => node?.type === TreeFileRow && node.props.item.entry?.name === name)
    assert.ok(copy)
    find(copy.type(copy.props), 'Pressable').props.onPress()
    action('打开').onPress()
    const preview = { pathname: '/file', params: { id: route.id, host: '@phone', path: folder + '/' + name } }
    assert.deepEqual(navigation, [preview, preview])
  `)
})

test('a completed root import announces the literal session path and keeps the encoded native preview', () => {
  filesScreen(`
    asset.name = '计划 %2F.md'
    beforeRename = () => assert.deepEqual(imports, [])
    const button = action()
    await button.onPress()
    await tick()
    assert.deepEqual(fs.readFileSync(join(workDir, asset.name)), bytes)
    assert.deepEqual(imports, [['@phone', route.id, asset.name]])
    assert.deepEqual(navigation, [])
    const open = action('打开')
    for (const target of [button, open]) {
      assert.ok(target.style.minWidth >= 44 && target.style.minHeight >= 44)
    }
    open.onPress()
    assert.deepEqual(navigation, [{ pathname: '/file', params: {
      id: route.id, host: '@phone', path: asset.name,
    } }])
    const { resolveHref } = require('expo-router/build/link/href')
    const { getStateFromPath } = require('expo-router/build/fork/getStateFromPath')
    const href = resolveHref(navigation[0])
    assert.ok(href.includes('path=' + encodeURIComponent('计划 ') + '%252F.md'))
    const state = getStateFromPath(href, { screens: { file: 'file' } })
    assert.equal(state.routes[0].params.path, asset.name)
  `, { sessionId: '073b8670-9249-4ea5-8241-93295d30d2e6' })
})

test('a device selected during the picker never receives the previous phone import', () => {
  filesScreen(`
    pick = async () => {
      releaseWorkspace()
      releaseWorkspace = bind('paired-desktop')
      return selected
    }
    await action().onPress()
    assert.deepEqual(fs.readFileSync(join(workDir, asset.name)), bytes)
    assert.deepEqual(imports, [])
    assert.ok(action('打开'))
  `)
})

test('cancelling, a failed write and a racing filename leave the project intact, then retry works', () => {
  filesScreen(`
    assert.ok(action()?.accessibilityLabel.includes('根目录'))
    pick = async () => ({ canceled: true, assets: null })
    await action().onPress()
    assert.ok(!error() && !action('打开'))
    pick = async () => selected
    failWrite = true
    await action().onPress()
    assert.match(error(), /写入|空间/)
    assert.ok(!find(find(page.render(), 'ScrollView'), 'InlineError'))
    assert.deepEqual(fs.readdirSync(workDir), [folder])
    failWrite = false
    beforeRename = path => fs.writeFileSync(path, 'other')
    await action().onPress()
    assert.ok(error() && !action('打开'))
    assert.deepEqual(fs.readdirSync(workDir).sort(), [folder, asset.name].sort())
    assert.deepEqual(imports, [])
    beforeRename = undefined
    await action().onPress()
    assert.equal(fs.readFileSync(join(workDir, asset.name), 'utf8'), 'other')
    assert.deepEqual(fs.readFileSync(join(workDir, '第 1 份# (1).bin')), bytes)
    assert.deepEqual(imports, [['@phone', route.id, '第 1 份# (1).bin']])
    assert.ok(!error() && action('打开'))
  `)
})

test('invalid names, a changed session and a picker returning after leaving cannot write', () => {
  filesScreen(`
    for (const name of ['../other', 'a\\\\b', '..', '']) {
      pick = async () => ({ ...selected, assets: [{ ...asset, name }] })
      await action().onPress()
      assert.ok(error())
    }
    pick = async () => selected
    summary.workDir = root
    await action().onPress()
    assert.ok(error())
    summary.workDir = workDir
    const pending = Promise.withResolvers()
    pick = () => pending.promise
    const selection = action().onPress()
    await tick()
    page.dispose()
    pending.resolve(selected)
    await selection
    assert.deepEqual(fs.readdirSync(workDir), [folder])
    assert.deepEqual(fs.readdirSync(root), ['项目 #1'])
    assert.deepEqual(imports, [])
    assert.deepEqual(navigation, [])
  `)
})

test('leaving during a write discards only the partial copy', () => {
  filesScreen(`
    const original = join(workDir, asset.name)
    fs.writeFileSync(original, 'keep')
    onWrite = () => page.dispose()
    await action().onPress()
    assert.equal(fs.readFileSync(original, 'utf8'), 'keep')
    assert.deepEqual(imports, [])
    assert.deepEqual(fs.readdirSync(workDir).sort(), [folder, asset.name].sort())
    assert.deepEqual(navigation, [])
  `)
})

test('short reads are discarded and an empty file can be imported into the default project', () => {
  filesScreen(`
    asset.size++
    await action().onPress()
    assert.ok(error() && !action('打开'))
    assert.deepEqual(fs.readdirSync(workDir), [folder])
    const empty = join(sandbox, 'empty')
    fs.writeFileSync(empty, '')
    pick = async () => ({ ...selected, assets: [{ name: '空白.txt', uri: pathToFileURL(empty).href }] })
    await action().onPress()
    assert.equal(fs.readFileSync(join(workDir, '空白.txt')).length, 0)
    assert.deepEqual(imports, [['@phone', route.id, '空白.txt']])
    assert.ok(fs.existsSync(empty))
  `, { defaultProject: true })
})

test('only the picker cache copy is removed after success, failure or leaving during selection', () => {
  filesScreen(`
    const cached = join(picker, 'picked.bin')
    const other = join(picker, 'previous.bin')
    fs.writeFileSync(other, 'keep')
    asset.uri = pathToFileURL(cached).href
    for (const outcome of ['write failure', 'success', 'left']) {
      fs.copyFileSync(source, cached)
      failWrite = outcome === 'write failure'
      if (outcome === 'left') pick = async () => { page.dispose(); return selected }
      await action().onPress()
      await tick()
      assert.deepEqual(fs.readdirSync(picker), ['previous.bin'], outcome)
    }
    assert.deepEqual(fs.readdirSync(workDir).sort(), [folder, asset.name].sort())
    assert.deepEqual(fs.readFileSync(join(workDir, asset.name)), bytes)
  `)
})

test('import belongs to the phone directory tree, outside search and changed files', () => {
  filesScreen(`
    assert.ok(action())
    find(page.render(), FilesSearchBar).props.onChangeText('草稿')
    assert.ok(!action())
    find(page.render(), FilesSearchBar).props.onChangeText('')
    find(page.render(), FilesTabs).props.onChange('changed')
    assert.ok(!action())
  `)
})

test('paired workspaces only browse files', () => {
  filesScreen(`
    assert.ok(find(page.render(), TreeFileRow))
    assert.ok(!action() && !action('导入到这里'))
    assert.deepEqual(imports, [])
  `, { hostId: 'desktop' })
})
