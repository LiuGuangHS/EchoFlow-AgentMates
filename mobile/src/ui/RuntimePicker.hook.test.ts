import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'bun:test'

test('failed same-provider catalog retries independently and aborted responses cannot overwrite a new provider', () => {
  // Run the real hook with deterministic state/effect scheduling; isolate native
  // substitutes so they cannot contaminate the rest of the mobile test process.
  const dir = mkdtempSync(join(tmpdir(), 'mobile-runtime-hook-'))
  const script = `
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
const root = ${JSON.stringify(fileURLToPath(new URL('../../..', import.meta.url)).replace(/\/$/, ''))}
let cursor = 0
const slots: any[] = []
let effects: (() => void)[] = []
let dirty = false
const equal = (a: unknown[], b: unknown[]) => a.length === b.length && a.every((value, i) => Object.is(value, b[i]))
const React = require(\`\${root}/mobile/node_modules/react\`)
mock.module(\`\${root}/mobile/node_modules/react\`, () => ({
  ...React, default: React,
  useState(initial: any) {
    const id = cursor++
    if (!(id in slots)) slots[id] = typeof initial === 'function' ? initial() : initial
    return [slots[id], (next: any) => { const value = typeof next === 'function' ? next(slots[id]) : next; if (!Object.is(value, slots[id])) { slots[id] = value; dirty = true } }]
  },
  useMemo(make: () => any, deps: unknown[]) {
    const id = cursor++
    if (!slots[id] || !equal(slots[id].deps, deps)) slots[id] = { deps, value: make() }
    return slots[id].value
  },
  useEffect(effect: () => any, deps: unknown[]) {
    const id = cursor++
    if (!slots[id] || !equal(slots[id].deps, deps)) {
      const previous = slots[id]
      slots[id] = { deps }
      effects.push(() => { previous?.cleanup?.(); slots[id].cleanup = effect() })
    }
  },
}))
mock.module(\`\${root}/mobile/node_modules/react-native\`, () => ({ FlatList: 'FlatList', View: 'View', useWindowDimensions: () => ({height:844}) }))
mock.module(\`\${root}/mobile/src/ui/Text\`, () => ({ Text: 'Text' }))
mock.module(\`\${root}/mobile/src/ui/kit\`, () => ({ Button:'Button',Callout:'Callout',InlineError:'InlineError',Loading:'Loading',Sheet:'Sheet',SearchField:'SearchField',TextButton:'TextButton',useColors:()=>({}) }))
mock.module(\`\${root}/mobile/src/ui/theme\`, () => ({ errorText:String }))
mock.module(\`\${root}/mobile/src/ui/newtask/ChoiceRow\`, () => ({ ChoiceRow:'ChoiceRow' }))
let modelCalls = 0, directoryCalls = 0
let slowResolve, slowSignal
const directory = { activeId: null, providers: [], sources:[{id:null,auth:'ready',name:'Claude'},{id:'slow',auth:'ready',name:'Slow'},{id:'next',auth:'ready',name:'Next'}] }
const runtime = { ...await import(\`\${root}/mobile/src/core/runtimeCatalog\`) }
mock.module(\`\${root}/mobile/src/core/runtimeCatalog\`, () => ({
  ...runtime,
  loadRuntimeDirectory:async(client, ...args)=>{
    directoryCalls++
    return client.get ? runtime.loadRuntimeDirectory(client, ...args) : directory
  },
  loadRuntimeModels:async(_client,_directory,id,signal)=>{
    if (_client.get) return runtime.loadRuntimeModels(_client,_directory,id,signal)
    modelCalls++
    if (modelCalls===1) throw new Error('catalog unavailable')
    if (id==='slow') { slowSignal=signal; return new Promise(resolve=>{slowResolve=resolve}) }
    return [{id:id==='next'?'next-model':'recovered',name:'Recovered'}]
  },
}))
const { RuntimeSheet, useRuntimeChoice } = await import(\`\${root}/mobile/src/ui/RuntimePicker\`)
const client: any = {}
let options: any = {}
let choice: ReturnType<typeof useRuntimeChoice>
async function settle(render = () => useRuntimeChoice({ client, ...options })) {
  for (let i=0;i<8;i++) {
    cursor = 0; dirty = false
    choice = render()
    const pending = effects; effects=[]; pending.forEach((effect)=>effect())
    await Bun.sleep(0)
    if (!dirty && !effects.length) return
  }
  assert.fail('runtime picker did not settle')
}
await settle()
assert.equal(modelCalls,1)
assert.equal(choice!.catalogReady,false)
assert.ok(choice!.error)
choice!.selectProvider(null)
await settle()
assert.equal(modelCalls,2,'same failed provider must retry the model catalog')
assert.equal(choice!.error,'')
assert.equal(choice!.catalogReady,true)
assert.equal(choice!.models[0].id,'recovered')
assert.equal(directoryCalls,1,'retry must not reload directory or reset chosen provider')
choice!.selectProvider('slow')
await settle()
assert.equal(choice!.catalogReady,false)
choice!.selectProvider('next')
await settle()
assert.equal(slowSignal.aborted,true,'changing provider aborts its pending catalog')
assert.equal(choice!.models[0].id,'next-model')
slowResolve([{id:'stale',name:'Stale'}])
await settle()
assert.equal(choice!.providerId,'next')
assert.equal(choice!.models[0].id,'next-model','late aborted response must not replace destination catalog')
assert.equal(directoryCalls,1)

// Use the production directory and catalog readers against a changing, inactive account.
let version = 'v1'
let available = ['other', 'primary']
let activeId = 'paid'
const current = 'primary'
const reads: string[] = []
const writes: unknown[] = []
client.host = { id: 'desk' }
client.get = async (path: string) => {
  reads.push(path)
  const account = { id: 'free', name: 'Free', accountRoute: 'main-free', hasModelCatalog: true,
    models: { main: 'primary' }, editRevision: version }
  const models = available.map(id => ({ id, name: id, supportedReasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high' }))
  if (path === '/api/providers') return { activeId, providers: [account, { id: 'paid', hasApiKey: true }] }
  if (path === '/api/providers/presets') return { presets: [] }
  if (path === '/api/models') return { provider: { id: activeId }, hasAuth: true, models: activeId === 'paid' ? [{ id: 'paid' }] : models }
  if (path === '/api/models/catalog?provider=free') return { hasAuth: true, models }
  if (path === '/api/models/current') return { providerId: activeId, model: { id: current } }
  if (path === '/api/effort') return { level: 'low' }
  if (path.startsWith('/api/providers/auth-status')) return { hasAuth: true }
  throw new Error(path)
}
client.put = client.post = async (...args) => { writes.push(args) }
const initial = { providerId: 'free', modelId: 'other', effortLevel: 'low' }
options = { epoch: 1, initial: { providerId: 'free', modelId: '' } }
await settle()
assert.equal(choice!.selection?.modelId, 'primary', 'first use chooses the listed main model, never the first row')
available = ['other']
options.epoch++
await settle()
assert.equal(choice!.selection, null, 'missing main never selects another model')
available = ['primary']
options = { epoch: 3, initial, editRevision: version }
await settle()
assert.equal(choice!.selection, null, 'a removed selection requires a new choice even when the main is available')
assert.match(choice!.error, /重新选择/)
assert.equal(choice!.providerId, 'free')
assert.equal(choice!.effort, 'low')
available = ['other', 'primary']
choice!.recheck()
await settle()
assert.equal(choice!.selection, null, 'a removed model reappearing cannot confirm the old choice')
choice!.selectModel('other')
await settle()
assert.deepEqual(choice!.selection, initial)
const delayedSelect = choice!.selectModel
const before = reads.length
version = 'v2'
options.refreshKey = 1
await settle()
assert.ok(reads.slice(before).includes('/api/providers'))
assert.ok(reads.slice(before).includes('/api/models/catalog?provider=free'))
assert.equal(choice!.providerId, 'free')
assert.equal(choice!.effort, 'low')
assert.equal(choice!.selection, null, 'a fresh revision cannot be attached to an earlier choice')
assert.match(choice!.error, /重新选择/)
delayedSelect('primary')
await settle()
assert.equal(choice!.selection, null, 'a delayed tap on a retired catalog cannot select a new revision')
choice!.selectModel('other')
await settle()
assert.equal(choice!.source?.editRevision, 'v2')
assert.deepEqual(choice!.selection, initial)
options.epoch++
await settle()
assert.equal(choice!.selection, null, 'reopening checks the original revision')
options.editRevision = 'v2'
await settle()
assert.deepEqual(choice!.selection, initial)
activeId = 'free'
options = { defaultScope: true, epoch: 5 }
await settle()
assert.equal(choice!.modelId, current)
assert.equal(choice!.selection, null, 'loading the default is not an edit')
choice!.selectModel('other')
await settle()
assert.deepEqual(choice!.selection, { providerId: 'free', modelId: 'other' })
version = 'v3'
await assert.rejects(runtime.saveRuntimeDefaults(client, choice!.selection), { code: 'PROVIDER_UNAVAILABLE' })
assert.deepEqual(writes, [], 'a changed account cannot receive a stale default write')
choice!.reload()
await settle()
choice!.setEffort('high')
await settle()
activeId = 'paid'
await assert.rejects(runtime.saveRuntimeDefaults(client, choice!.selection), { code: 'PROVIDER_UNAVAILABLE' })
assert.deepEqual(writes, [], 'an effort change cannot reactivate a different provider')
activeId = 'free'
await runtime.saveRuntimeDefaults(client, choice!.selection)
assert.deepEqual(writes, [['/api/effort', { level: 'high', expectedProviderId: 'free', expectedRevision: 'v3' }]])
choice!.setEffort('low')
await settle()
assert.equal(choice!.selection, null, 'reverting an edit disables save')
choice!.selectModel('other')
await settle()
await runtime.saveRuntimeDefaults(client, choice!.selection)
assert.deepEqual(writes.slice(1), [['/api/models/current', { modelId: 'other', expectedProviderId: 'free', expectedRevision: 'v3' }]])

// Exercise the sheet's own visibility and refresh props as well as the hook.
slots.length = 0
let visible = true
let refreshKey = 0
const sheet = () => RuntimeSheet({
  client, visible, initial, editRevision: 'v3', refreshKey, onApply() {}, onClose() {},
}).props.children.props.children.props.choice
await settle(sheet)
assert.deepEqual(choice!.selection, initial)
visible = false
await settle(sheet)
const closed = reads.length
visible = true
await settle(sheet)
assert.ok(reads.slice(closed).includes('/api/providers'))
assert.ok(reads.slice(closed).includes('/api/models'))
version = 'v4'
refreshKey++
await settle(sheet)
assert.equal(choice!.selection, null)
assert.match(choice!.error, /重新选择/)

  `
  try {
    const file = join(dir, 'hook.ts')
    writeFileSync(file, script)
    execFileSync(process.execPath, [file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
