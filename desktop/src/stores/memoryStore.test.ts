import { beforeEach, describe, expect, it, vi } from 'vitest'

import { endConnection } from '../api/connectionLifetime'
import { useMemoryStore } from './memoryStore'
import { useUIStore } from './uiStore'

const { memoryApiMock } = vi.hoisted(() => ({
  memoryApiMock: {
    listProjects: vi.fn(),
    listFiles: vi.fn(),
    readFile: vi.fn(),
    saveFile: vi.fn(),
  },
}))

vi.mock('../api/memory', () => ({
  memoryApi: memoryApiMock,
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

const project = (id: string, isCurrent = false) => ({
  id,
  label: `/workspace/${id}`,
  memoryDir: `/tmp/.claude/projects/${id}/memory`,
  exists: true,
  fileCount: 1,
  isCurrent,
})

const file = (path: string) => ({
  path,
  name: path.split('/').at(-1) ?? path,
  title: path,
  bytes: 12,
  updatedAt: '2026-07-24T00:00:00.000Z',
  isIndex: path === 'MEMORY.md',
})

beforeEach(() => {
  for (const method of Object.values(memoryApiMock)) method.mockReset()
  useMemoryStore.setState({
    projects: [],
    projectCwd: undefined,
    selectedAutomatically: false,
    files: [],
    selectedProjectId: null,
    selectedFile: null,
    draftContent: '',
    isLoadingProjects: false,
    isLoadingFiles: false,
    isLoadingFile: false,
    isSaving: false,
    error: null,
    lastSavedAt: null,
  })
})

describe('memoryStore request ownership', () => {
  it.each([
    '-workspace-demo', 'C--workspace-demo', 'memory~' + 'a'.repeat(32),
  ])('treats the current flag for %s as metadata until the user selects the memory', async id => {
    const legacy = project(id, true)
    memoryApiMock.listProjects.mockResolvedValue({ projects: [legacy] })
    const store = useMemoryStore.getState()
    await store.fetchProjects('/workspace/demo')
    expect(useMemoryStore.getState()).toMatchObject({ projects: [legacy], selectedProjectId: null })
    store.selectProject(legacy.id)
    await store.fetchProjects('/workspace/demo')
    expect(useMemoryStore.getState().selectedProjectId).toBe(legacy.id)
    await store.fetchProjects('/workspace_demo')
    expect(useMemoryStore.getState().selectedProjectId).toBeNull()
  })

  it('follows a recovered memory only for the active project and preserves an edited recovery on reset', async () => {
    const legacy = { ...project('C--workspace-demo', true), isExplicitlySelected: true }
    const store = useMemoryStore.getState()
    memoryApiMock.listProjects.mockResolvedValueOnce({ projects: [{ ...legacy, isCurrent: false }] })
      .mockResolvedValueOnce({ projects: [legacy] })
      .mockResolvedValue({ projects: [project(legacy.id, true)] })
    await store.fetchProjects('C:/workspace/other')
    expect(useMemoryStore.getState().selectedProjectId).toBeNull()
    await store.fetchProjects('C:/workspace/demo')
    expect(useMemoryStore.getState()).toMatchObject({ selectedProjectId: legacy.id, selectedAutomatically: true })
    useMemoryStore.setState({ selectedFile: { ...file('MEMORY.md'), content: 'saved' }, draftContent: 'draft' })
    await store.fetchProjects('C:/workspace/demo')
    expect(useMemoryStore.getState()).toMatchObject({ selectedProjectId: legacy.id, draftContent: 'draft' })
    store.updateDraft('saved')
    await store.fetchProjects('C:/workspace/demo')
    expect(useMemoryStore.getState()).toMatchObject({ selectedProjectId: null, selectedFile: null })
  })

  it('keeps a recovered draft on a phone switch without carrying its recovery into the new project', async () => {
    const legacy = { ...project('-workspace-demo', true), isExplicitlySelected: true }
    const next = project('second', true)
    const store = useMemoryStore.getState()
    memoryApiMock.listProjects.mockResolvedValueOnce({ projects: [legacy] })
      .mockResolvedValue({ projects: [next] })
    await store.fetchProjects('/workspace/demo')
    useMemoryStore.setState({ selectedFile: { ...file('MEMORY.md'), content: 'saved' }, draftContent: 'draft' })
    await store.fetchProjects('/workspace/second', { followCurrent: true })
    const state = useMemoryStore.getState()
    expect(state).toMatchObject({ selectedProjectId: legacy.id, draftContent: 'draft' })
    expect(state.projects[0]).toMatchObject({ id: legacy.id, exists: false, isCurrent: false })
    expect(state.projects[0]?.isExplicitlySelected).not.toBe(true)
    store.updateDraft('saved')
    await store.fetchProjects('/workspace/second', { followCurrent: true })
    expect(useMemoryStore.getState()).toMatchObject({ projects: [next], selectedProjectId: next.id, selectedFile: null })
  })

  it('leaves other projects available for explicit selection when the active project has no memory', async () => {
    memoryApiMock.listProjects.mockResolvedValue({ projects: [project('legacy')] })
    const store = useMemoryStore.getState()
    await store.fetchProjects('/workspace/empty')
    expect(useMemoryStore.getState()).toMatchObject({
      selectedProjectId: null, selectedFile: null, projects: [project('legacy')],
    })
    store.selectProject('legacy')
    await store.fetchProjects('/workspace/empty')
    expect(useMemoryStore.getState().selectedProjectId).toBe('legacy')
  })

  it('clears a clean selection when switching to an unrelated project with no memory', async () => {
    const previous = { ...file('MEMORY.md'), content: 'only A' }
    memoryApiMock.listProjects.mockResolvedValueOnce({ projects: [project('a', true)] })
      .mockResolvedValueOnce({ projects: [project('a')] })
    const store = useMemoryStore.getState()
    await store.fetchProjects('/workspace/a')
    useMemoryStore.setState({ selectedFile: previous, files: [previous], draftContent: previous.content })
    const switching = store.fetchProjects('/workspace/b')
    expect(useMemoryStore.getState().selectedFile).toBeNull()
    await switching
    expect(useMemoryStore.getState()).toMatchObject({
      selectedProjectId: null, selectedFile: null, files: [], draftContent: '',
    })
  })

  it('does not reopen an automatic selection after a different checkout takes its place', async () => {
    const id = 'memory~' + 'a'.repeat(32) + '~v2-' + 'b'.repeat(24)
    memoryApiMock.listProjects.mockResolvedValueOnce({ projects: [project(id, true)] })
      .mockResolvedValue({ projects: [project(id)] })
    const store = useMemoryStore.getState()
    await store.fetchProjects('/workspace/a')
    expect(useMemoryStore.getState().selectedProjectId).toBe(id)
    await store.fetchProjects('/workspace/a')
    expect(useMemoryStore.getState().selectedProjectId).toBeNull()
    await store.fetchProjects()
    expect(useMemoryStore.getState().selectedProjectId).toBeNull()
  })

  it('keeps an edited draft associated with its original project when the active cwd changes', async () => {
    const previous = { ...file('MEMORY.md'), content: 'only A' }
    const store = useMemoryStore.getState()
    memoryApiMock.listProjects.mockResolvedValueOnce({ projects: [project('a', true)] })
      .mockResolvedValue({ projects: [project('b', true), project('a')] })
    await store.fetchProjects('/workspace/a')
    useMemoryStore.setState({ selectedFile: previous, files: [previous], draftContent: 'draft for A' })
    await store.fetchProjects('/workspace/b')
    expect(useMemoryStore.getState()).toMatchObject({
      selectedProjectId: 'a', selectedFile: previous, draftContent: 'draft for A',
    })
    store.updateDraft(previous.content)
    await store.fetchProjects('/workspace/b')
    expect(useMemoryStore.getState()).toMatchObject({ selectedProjectId: 'b', selectedFile: null })
  })

  async function openFirstProject() {
    const original = { ...file('MEMORY.md'), content: 'original', revision: 'r1' }
    memoryApiMock.listProjects.mockResolvedValueOnce({ projects: [project('first', true)] })
    memoryApiMock.listFiles.mockResolvedValueOnce({ files: [original] })
    memoryApiMock.readFile.mockResolvedValueOnce({ file: original })
    const store = useMemoryStore.getState()
    await store.fetchProjects('/workspace/first')
    await store.fetchFiles('first')
    await store.openFile('first', original.path)
    return store
  }

  it.each(['missing', 'empty'])('keeps selection empty when phone memory is %s until manual selection', async mode => {
    const store = await openFirstProject()
    const projects = [project('first')]
    if (mode === 'empty') projects.push({ ...project('second', true), fileCount: 0 })
    memoryApiMock.listProjects.mockResolvedValue({ projects })

    await store.fetchProjects('/workspace/second')
    expect(useMemoryStore.getState()).toMatchObject({
      projects, selectedProjectId: null, selectedFile: null, files: [], draftContent: '',
    })
    await store.fetchProjects('/workspace/second')
    expect(useMemoryStore.getState().selectedProjectId).toBeNull()

    store.selectProject('first')
    await store.fetchProjects('/workspace/second')
    expect(useMemoryStore.getState().selectedProjectId).toBe('first')
  })

  it('detaches a clean phone editor before lookup and ignores late reads even if lookup fails', async () => {
    const store = await openFirstProject()
    const read = deferred<{ file: ReturnType<typeof file> & { content: string } }>()
    const lookup = deferred<{ projects: ReturnType<typeof project>[] }>()
    memoryApiMock.readFile.mockReturnValueOnce(read.promise)
    memoryApiMock.listProjects.mockReturnValueOnce(lookup.promise)
    const oldRead = store.openFile('first', 'MEMORY.md')
    const switching = store.fetchProjects('/workspace/second')
    expect(useMemoryStore.getState()).toMatchObject({
      projects: [], selectedProjectId: null, files: [], selectedFile: null, draftContent: '',
      isLoadingProjects: true, isLoadingFile: false,
    })
    lookup.reject(new Error('offline'))
    await switching
    read.resolve({ file: { ...file('MEMORY.md'), content: 'stale' } })
    await expect(oldRead).resolves.toBe(false)
    expect(useMemoryStore.getState()).toMatchObject({
      selectedProjectId: null, selectedFile: null, draftContent: '', error: 'offline',
    })
  })

  it.each(['second', 'first'])('retires a pending reload across a workspace switch to %s while retaining the original draft and revision', async target => {
    const store = await openFirstProject()
    store.updateDraft('draft for first')
    memoryApiMock.listProjects.mockImplementation(async (cwd: string) => ({
      projects: ['first', 'second'].map(id => project(id, cwd === '/workspace/' + id)),
    }))
    if (target === 'first') await store.fetchProjects('/workspace/second', { followCurrent: true })
    const read = deferred<{ file: ReturnType<typeof file> & { content: string; revision: string } }>()
    memoryApiMock.readFile.mockReturnValueOnce(read.promise)
    const reload = store.openFile('first', 'MEMORY.md')
    await store.fetchProjects('/workspace/' + target, { followCurrent: true })
    read.resolve({ file: { ...file('MEMORY.md'), content: 'late first', revision: 'r2' } })
    await expect(reload).resolves.toBe(false)
    expect(useMemoryStore.getState()).toMatchObject({
      selectedProjectId: 'first', selectedFile: { content: 'original', revision: 'r1' },
      draftContent: 'draft for first', isLoadingFile: false,
    })
  })

  it('keeps edits with their original revision owner across a phone switch and a pending save', async () => {
    const store = await openFirstProject()
    const save = deferred<{ file: ReturnType<typeof file> & { revision: string } }>()
    memoryApiMock.saveFile.mockReturnValueOnce(save.promise)
    memoryApiMock.listProjects.mockResolvedValue({ projects: [project('second', true)] })
    memoryApiMock.listFiles.mockResolvedValue({ files: [] })
    store.updateDraft('submitted')
    const saving = store.saveFile()
    // The editor temporarily matches the old disk content while a different value is in flight.
    store.updateDraft('original')
    await store.fetchProjects('/workspace/second')
    expect(useMemoryStore.getState()).toMatchObject({
      selectedProjectId: 'first', draftContent: 'original', isSaving: true,
      projects: [{ id: 'first', exists: false, isCurrent: false }, { id: 'second', isCurrent: true }],
    })
    save.resolve({ file: { ...file('MEMORY.md'), revision: 'r2' } })
    await expect(saving).resolves.toBe(true)
    await store.fetchProjects('/workspace/second')
    expect(useMemoryStore.getState()).toMatchObject({
      selectedProjectId: 'first', selectedFile: { content: 'submitted', revision: 'r2' },
      draftContent: 'original', isSaving: false,
    })
    memoryApiMock.saveFile.mockRejectedValueOnce(new Error('conflict'))
    await expect(store.saveFile()).resolves.toBe(false)
    expect(memoryApiMock.saveFile).toHaveBeenLastCalledWith(expect.objectContaining({
      projectId: 'first', path: 'MEMORY.md', content: 'original', expectedRevision: 'r2',
    }))
    expect(useMemoryStore.getState().draftContent).toBe('original')
  })

  it('follows the current project only on request and invalidates the previous file read', async () => {
    const oldRead = deferred<{ file: ReturnType<typeof file> & { content: string } }>()
    const previous = { ...file('MEMORY.md'), content: 'first' }
    useMemoryStore.setState({
      projects: [project('first', true), project('second')],
      selectedProjectId: 'first', files: [previous], selectedFile: previous, draftContent: 'first',
    })
    memoryApiMock.listProjects.mockResolvedValue({ projects: [project('second', true), project('first')] })
    memoryApiMock.readFile.mockReturnValueOnce(oldRead.promise)
    const store = useMemoryStore.getState()
    await store.fetchProjects('/workspace/second')
    expect(useMemoryStore.getState().selectedProjectId).toBe('first')
    const read = store.openFile('first', 'MEMORY.md')
    await store.fetchProjects('/workspace/second', { followCurrent: true })
    oldRead.resolve({ file: previous })
    await expect(read).resolves.toBe(false)
    expect(useMemoryStore.getState()).toMatchObject({
      selectedProjectId: 'second', files: [], selectedFile: null, draftContent: '', isLoadingFile: false,
    })
  })

  it.each(['typing', 'saving'])('protects the file when %s starts during a project lookup', async mode => {
    const lookup = deferred<{ projects: ReturnType<typeof project>[] }>()
    const previous = { ...file('MEMORY.md'), content: 'first' }
    useMemoryStore.setState({
      projects: [project('first', true), project('second')],
      selectedProjectId: 'first', selectedFile: previous, draftContent: 'first',
    })
    memoryApiMock.listProjects.mockReturnValueOnce(lookup.promise)
    const request = useMemoryStore.getState().fetchProjects('/workspace/second', { followCurrent: true })
    if (mode === 'typing') useMemoryStore.getState().updateDraft('unsaved')
    else useMemoryStore.setState({ isSaving: true })
    lookup.resolve({ projects: [project('second', true), project('first')] })
    await request
    expect(useMemoryStore.getState()).toMatchObject({
      selectedProjectId: 'first', selectedFile: previous,
      draftContent: mode === 'typing' ? 'unsaved' : 'first', isSaving: mode === 'saving',
      isLoadingProjects: false,
    })
  })

  it('retires pending links, reads and saves across connections with identical project and file paths', async () => {
    const store = useMemoryStore.getState()
    const first = { ...file('MEMORY.md'), content: 'only A', revision: 'a' }
    const second = { ...first, content: 'only B', revision: 'b' }
    const read = deferred<{ file: typeof first }>()
    const save = deferred<{ ok: true; file: typeof first }>()
    const list = deferred<{ projects: ReturnType<typeof project>[] }>()
    const current = project('same', true)
    memoryApiMock.listProjects.mockResolvedValueOnce({ projects: [current] })
      .mockReturnValueOnce(list.promise).mockResolvedValue({ projects: [current] })
    memoryApiMock.readFile.mockResolvedValueOnce({ file: first }).mockReturnValueOnce(read.promise)
      .mockResolvedValue({ file: second })
    memoryApiMock.saveFile.mockReturnValueOnce(save.promise)
    await store.fetchProjects(current.label)
    await store.openFile(current.id, first.path)
    store.updateDraft('edit A')
    const saving = store.saveFile()
    const opening = store.openFile(current.id, first.path)
    const lookup = store.fetchProjects(current.label)
    useUIStore.getState().setPendingMemoryPath(current.memoryDir + '/MEMORY.md')
    endConnection()
    expect(useUIStore.getState().pendingMemoryPath).toBeNull()
    expect(useMemoryStore.getState()).toMatchObject({
      projects: [], files: [], selectedProjectId: null, selectedFile: null, draftContent: '',
      isLoadingFile: false, isLoadingProjects: false, isSaving: false,
    })
    await expect(store.saveFile()).resolves.toBe(false)
    await store.fetchProjects(current.label)
    await store.openFile(current.id, second.path)
    list.resolve({ projects: [project('only-a', true)] })
    read.resolve({ file: first })
    save.resolve({ ok: true, file: first })
    await lookup
    await expect(opening).resolves.toBe(false)
    await expect(saving).resolves.toBe(false)
    expect(memoryApiMock.saveFile).toHaveBeenCalledTimes(1)
    expect(useMemoryStore.getState()).toMatchObject({
      projects: [current], selectedFile: second, draftContent: 'only B', lastSavedAt: null,
    })
  })

  it('holds a dirty automatic choice through replacement and retires it when editing ends', async () => {
    const store = useMemoryStore.getState()
    memoryApiMock.listProjects.mockResolvedValueOnce({ projects: [project('a', true)] })
      .mockResolvedValue({ projects: [project('a'), project('replacement', true)] })
    await store.fetchProjects('/workspace/same')
    useMemoryStore.setState({ selectedFile: { ...file('MEMORY.md'), content: 'A' }, draftContent: 'unsaved' })
    await store.fetchProjects('/workspace/same', { followCurrent: true })
    expect(useMemoryStore.getState()).toMatchObject({ selectedProjectId: 'a', draftContent: 'unsaved' })
    store.updateDraft('A')
    await store.fetchProjects('/workspace/same')
    expect(useMemoryStore.getState()).toMatchObject({ selectedProjectId: 'replacement', selectedFile: null })
  })

  it('keeps the newest cwd project response when requests finish out of order', async () => {
    const first = deferred<{ projects: ReturnType<typeof project>[] }>()
    const second = deferred<{ projects: ReturnType<typeof project>[] }>()
    memoryApiMock.listProjects.mockImplementation((cwd?: string) =>
      cwd === '/workspace/first' ? first.promise : second.promise,
    )

    const firstRequest = useMemoryStore.getState().fetchProjects('/workspace/first')
    const secondRequest = useMemoryStore.getState().fetchProjects('/workspace/second')

    second.resolve({ projects: [project('second', true)] })
    await secondRequest
    first.resolve({ projects: [project('first', true)] })
    await firstRequest

    expect(useMemoryStore.getState()).toMatchObject({
      projects: [project('second', true)],
      selectedProjectId: 'second',
      isLoadingProjects: false,
      error: null,
    })
  })

  it('does not let an old project file response replace the current project files', async () => {
    const first = deferred<{ files: ReturnType<typeof file>[] }>()
    const second = deferred<{ files: ReturnType<typeof file>[] }>()
    memoryApiMock.listFiles.mockImplementation((projectId: string) =>
      projectId === 'first' ? first.promise : second.promise,
    )
    useMemoryStore.setState({
      projects: [project('first'), project('second')],
      selectedProjectId: 'first',
    })

    const firstRequest = useMemoryStore.getState().fetchFiles('first')
    useMemoryStore.getState().selectProject('second')
    const secondRequest = useMemoryStore.getState().fetchFiles('second')

    second.resolve({ files: [file('second.md')] })
    await secondRequest
    first.resolve({ files: [file('first.md')] })
    await firstRequest

    expect(useMemoryStore.getState()).toMatchObject({
      selectedProjectId: 'second',
      files: [file('second.md')],
      isLoadingFiles: false,
      error: null,
    })
  })

  it('keeps the newest file open response when reads finish out of order', async () => {
    const first = deferred<{ file: ReturnType<typeof file> & { content: string } }>()
    const second = deferred<{ file: ReturnType<typeof file> & { content: string } }>()
    memoryApiMock.readFile.mockImplementation((_projectId: string, path: string) =>
      path === 'first.md' ? first.promise : second.promise,
    )
    useMemoryStore.setState({
      projects: [project('demo')],
      selectedProjectId: 'demo',
      files: [file('first.md'), file('second.md')],
    })

    const firstRequest = useMemoryStore.getState().openFile('demo', 'first.md')
    const secondRequest = useMemoryStore.getState().openFile('demo', 'second.md')

    second.resolve({ file: { ...file('second.md'), content: '# Second' } })
    await secondRequest
    first.resolve({ file: { ...file('first.md'), content: '# First' } })
    await firstRequest

    expect(useMemoryStore.getState()).toMatchObject({
      selectedFile: { path: 'second.md', content: '# Second' },
      draftContent: '# Second',
      isLoadingFile: false,
      error: null,
    })
  })

  it('keeps typing that started after a reload, even if the disk lists no longer include the file', async () => {
    const original = { ...file('MEMORY.md'), content: 'original' }
    useMemoryStore.setState({
      projects: [project('demo')], selectedProjectId: 'demo', files: [original],
      selectedFile: original, draftContent: original.content,
    })
    const read = deferred<{ file: typeof original }>()
    memoryApiMock.readFile.mockReturnValueOnce(read.promise)
    memoryApiMock.listFiles.mockResolvedValueOnce({ files: [] })
    memoryApiMock.listProjects.mockResolvedValueOnce({ projects: [project('other', true)] })
    const store = useMemoryStore.getState()
    const reload = store.openFile('demo', original.path)
    const files = store.fetchFiles('demo')
    const projects = store.fetchProjects()
    store.updateDraft('new text')
    await Promise.all([files, projects])
    read.resolve({ file: { ...original, content: 'stale' } })
    await expect(reload).resolves.toBe(false)
    expect(useMemoryStore.getState()).toMatchObject({
      selectedProjectId: 'demo', selectedFile: original, draftContent: 'new text',
      isLoadingProjects: false, isLoadingFiles: false, isLoadingFile: false,
    })
  })

  it('ignores a stale list that predates the current file selection', async () => {
    const list = deferred<{ files: ReturnType<typeof file>[] }>()
    memoryApiMock.listFiles.mockReturnValueOnce(list.promise)
    const other = { ...file('other.md'), content: 'other' }
    memoryApiMock.readFile.mockResolvedValueOnce({ file: other })
    useMemoryStore.setState({ selectedProjectId: 'demo' })
    const pending = useMemoryStore.getState().fetchFiles('demo')
    await useMemoryStore.getState().openFile('demo', other.path)
    list.resolve({ files: [file('MEMORY.md')] })
    await pending
    expect(useMemoryStore.getState()).toMatchObject({
      selectedFile: other, draftContent: 'other', isLoadingFiles: false,
    })
  })

  it.each([
    { content: '另', revision: 'new' },
    { content: '另' },
    { updatedAt: '2026-07-24T00:01:00.000Z' },
    { bytes: 4 },
  ])('keeps a legacy draft when the original changed before save (%j)', async change => {
    const original = { ...file('MEMORY.md'), content: '旧', bytes: 3 }
    useMemoryStore.setState({ selectedProjectId: 'demo', selectedFile: original, draftContent: '改' })
    memoryApiMock.readFile.mockResolvedValueOnce({ file: { ...original, ...change } })
    await expect(useMemoryStore.getState().saveFile()).resolves.toBe(false)
    expect(memoryApiMock.saveFile).not.toHaveBeenCalled()
    expect(useMemoryStore.getState()).toMatchObject({
      selectedFile: original, draftContent: '改', isSaving: false, error: expect.any(String),
    })
  })

  it('uses a newly available revision for the first save after a server upgrade', async () => {
    const original = { ...file('MEMORY.md'), bytes: 0, content: '' }
    const store = useMemoryStore.getState()
    useMemoryStore.setState({ selectedProjectId: 'demo', selectedFile: original, draftContent: 'edit' })
    memoryApiMock.readFile.mockResolvedValueOnce({ file: { ...original, revision: 'upgraded' } })
    memoryApiMock.saveFile.mockRejectedValueOnce(new Error('changed after the reread'))
    await expect(store.saveFile()).resolves.toBe(false)
    expect(memoryApiMock.readFile).toHaveBeenCalledWith('demo', original.path)
    expect(memoryApiMock.saveFile).toHaveBeenCalledExactlyOnceWith({
      projectId: 'demo', path: original.path, content: 'edit',
      expectedBytes: 0, expectedUpdatedAt: original.updatedAt, expectedRevision: 'upgraded',
    })
    expect(useMemoryStore.getState()).toMatchObject({
      selectedFile: original, draftContent: 'edit', isSaving: false, error: 'changed after the reread',
    })
  })

  it.each(['reopen', 'reconnect'])('retires a legacy save during its reread on %s', async action => {
    const store = useMemoryStore.getState()
    const original = { ...file('MEMORY.md'), content: 'old' }
    const current = { ...original, content: 'new', revision: 'current' }
    const check = deferred<{ file: typeof original }>()
    useMemoryStore.setState({ selectedProjectId: 'demo', selectedFile: original, draftContent: 'old edit' })
    memoryApiMock.readFile.mockReturnValueOnce(check.promise).mockResolvedValueOnce({ file: current })
    const saving = store.saveFile()
    expect(memoryApiMock.readFile).toHaveBeenCalledTimes(1)
    if (action === 'reconnect') {
      endConnection()
      store.selectProject('demo')
    }
    await store.openFile('demo', original.path)
    store.updateDraft('new edit')
    check.resolve({ file: original })
    await expect(saving).resolves.toBe(false)
    expect(memoryApiMock.saveFile).not.toHaveBeenCalled()
    expect(useMemoryStore.getState()).toMatchObject({
      selectedFile: current, draftContent: 'new edit', isSaving: false, error: null,
    })
  })

  it('uses the revision returned by each read and save and keeps a conflicting draft intact', async () => {
    const original = { ...file('MEMORY.md'), content: 'old', revision: 'read-token' }
    useMemoryStore.setState({ selectedProjectId: 'demo', files: [original] })
    memoryApiMock.readFile.mockResolvedValueOnce({ file: original })
    memoryApiMock.listFiles.mockResolvedValueOnce({ files: [original] })
    memoryApiMock.saveFile.mockResolvedValueOnce({ ok: true, file: { ...file('MEMORY.md'), revision: 'save-token' } })
      .mockRejectedValueOnce(new Error('changed on disk'))
    const store = useMemoryStore.getState()
    await store.openFile('demo', original.path)
    store.updateDraft('edit')
    await expect(store.saveFile()).resolves.toBe(true)
    expect(memoryApiMock.saveFile).toHaveBeenLastCalledWith(expect.objectContaining({ expectedRevision: 'read-token' }))
    store.updateDraft('new draft')
    await expect(store.saveFile()).resolves.toBe(false)
    expect(memoryApiMock.saveFile).toHaveBeenLastCalledWith(expect.objectContaining({ expectedRevision: 'save-token' }))
    expect(useMemoryStore.getState()).toMatchObject({
      selectedFile: { content: 'edit', revision: 'save-token' },
      draftContent: 'new draft', error: 'changed on disk', isSaving: false,
    })
  })

  it('does not apply a late save after switching away and reopening the same path', async () => {
    const save = deferred<{ ok: true; file: ReturnType<typeof file> }>()
    const original = { ...file('MEMORY.md'), content: 'original' }
    useMemoryStore.setState({ selectedProjectId: 'demo', selectedFile: original, draftContent: 'old edit' })
    memoryApiMock.saveFile.mockReturnValueOnce(save.promise)
    memoryApiMock.readFile.mockResolvedValueOnce({ file: original })
      .mockResolvedValueOnce({ file: { ...file('other.md'), content: 'other' } })
      .mockResolvedValueOnce({ file: { ...original, content: 'reopened' } })
    const store = useMemoryStore.getState()
    const saving = store.saveFile()
    await vi.waitFor(() => expect(memoryApiMock.saveFile).toHaveBeenCalledTimes(1))
    await store.openFile('demo', 'other.md')
    await store.openFile('demo', original.path)
    save.resolve({ ok: true, file: file('MEMORY.md') })
    await expect(saving).resolves.toBe(false)
    expect(useMemoryStore.getState()).toMatchObject({
      selectedFile: { content: 'reopened' }, draftContent: 'reopened', isSaving: false, lastSavedAt: null,
    })
  })

  it('creates exclusively and never jumps back to a created file after navigation', async () => {
    const list = deferred<{ files: ReturnType<typeof file>[] }>()
    const other = { ...file('other.md'), content: 'new selection' }
    useMemoryStore.setState({ selectedProjectId: 'demo' })
    memoryApiMock.saveFile.mockResolvedValueOnce({ ok: true, file: file('created.md') })
    memoryApiMock.listFiles.mockReturnValueOnce(list.promise)
    memoryApiMock.readFile.mockResolvedValueOnce({ file: other })
    const store = useMemoryStore.getState()
    const creating = store.createFile('demo', 'created.md', 'new')
    await Promise.resolve()
    await store.openFile('demo', other.path)
    list.resolve({ files: [file('created.md'), other] })
    await creating
    expect(memoryApiMock.saveFile).toHaveBeenCalledWith(expect.objectContaining({ createOnly: true }))
    expect(memoryApiMock.readFile).toHaveBeenCalledTimes(1)
    expect(useMemoryStore.getState().selectedFile).toEqual(other)
  })

  it('advances the saved revision without discarding edits made while saving', async () => {
    const firstSave = deferred<{
      ok: true
      file: { path: string; updatedAt: string; bytes: number }
    }>()
    const secondSave = deferred<{
      ok: true
      file: { path: string; updatedAt: string; bytes: number }
    }>()
    memoryApiMock.saveFile.mockReturnValueOnce(firstSave.promise)
    memoryApiMock.listFiles.mockResolvedValue({ files: [file('MEMORY.md')] })
    useMemoryStore.setState({
      projects: [project('demo')],
      selectedProjectId: 'demo',
      selectedFile: {
        ...file('MEMORY.md'),
        content: '# Original',
      },
      draftContent: '# First edit',
    })

    memoryApiMock.readFile.mockResolvedValueOnce({ file: useMemoryStore.getState().selectedFile })
    const firstRequest = useMemoryStore.getState().saveFile()
    useMemoryStore.getState().updateDraft('# First edit\n\nContinued typing')
    firstSave.resolve({
      ok: true,
      file: {
        path: 'MEMORY.md',
        updatedAt: '2026-07-24T00:01:00.000Z',
        bytes: 12,
      },
    })

    await expect(firstRequest).resolves.toBe(true)
    expect(useMemoryStore.getState()).toMatchObject({
      selectedFile: {
        path: 'MEMORY.md',
        content: '# First edit',
        updatedAt: '2026-07-24T00:01:00.000Z',
        bytes: 12,
      },
      draftContent: '# First edit\n\nContinued typing',
      isSaving: false,
      lastSavedAt: '2026-07-24T00:01:00.000Z',
    })

    memoryApiMock.saveFile.mockReturnValueOnce(secondSave.promise)
    memoryApiMock.readFile.mockResolvedValueOnce({ file: useMemoryStore.getState().selectedFile })
    const secondRequest = useMemoryStore.getState().saveFile()
    await vi.waitFor(() => expect(memoryApiMock.saveFile).toHaveBeenCalledTimes(2))
    expect(memoryApiMock.saveFile).toHaveBeenLastCalledWith({
      projectId: 'demo',
      path: 'MEMORY.md',
      content: '# First edit\n\nContinued typing',
      expectedUpdatedAt: '2026-07-24T00:01:00.000Z',
      expectedBytes: 12,
    })
    secondSave.resolve({
      ok: true,
      file: {
        path: 'MEMORY.md',
        updatedAt: '2026-07-24T00:02:00.000Z',
        bytes: 30,
      },
    })

    await expect(secondRequest).resolves.toBe(true)
    expect(useMemoryStore.getState()).toMatchObject({
      selectedFile: {
        path: 'MEMORY.md',
        content: '# First edit\n\nContinued typing',
        updatedAt: '2026-07-24T00:02:00.000Z',
        bytes: 30,
      },
      draftContent: '# First edit\n\nContinued typing',
      isSaving: false,
      lastSavedAt: '2026-07-24T00:02:00.000Z',
    })
  })

  it('serializes saves, sends the loaded revision, and does not cross project context', async () => {
    const save = deferred<{
      ok: true
      file: { path: string; updatedAt: string; bytes: number }
    }>()
    memoryApiMock.saveFile.mockReturnValue(save.promise)
    useMemoryStore.setState({
      projects: [project('first'), project('second')],
      selectedProjectId: 'first',
      selectedFile: {
        ...file('MEMORY.md'),
        content: '# Original',
      },
      draftContent: '# Edited',
    })

    memoryApiMock.readFile.mockResolvedValueOnce({ file: useMemoryStore.getState().selectedFile })
    const firstSave = useMemoryStore.getState().saveFile()
    const duplicateSave = useMemoryStore.getState().saveFile()

    await vi.waitFor(() => expect(memoryApiMock.saveFile).toHaveBeenCalledTimes(1))
    expect(memoryApiMock.readFile).toHaveBeenCalledTimes(1)
    expect(memoryApiMock.saveFile).toHaveBeenCalledWith({
      projectId: 'first',
      path: 'MEMORY.md',
      content: '# Edited',
      expectedUpdatedAt: '2026-07-24T00:00:00.000Z',
      expectedBytes: 12,
    })
    await expect(duplicateSave).resolves.toBe(false)

    useMemoryStore.getState().selectProject('second')
    save.resolve({
      ok: true,
      file: {
        path: 'MEMORY.md',
        updatedAt: '2026-07-24T00:01:00.000Z',
        bytes: 8,
      },
    })

    await expect(firstSave).resolves.toBe(false)
    expect(useMemoryStore.getState()).toMatchObject({
      selectedProjectId: 'second',
      selectedFile: null,
      draftContent: '',
      isSaving: false,
      lastSavedAt: null,
    })
  })
})
