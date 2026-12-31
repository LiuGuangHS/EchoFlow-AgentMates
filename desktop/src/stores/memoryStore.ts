import { create } from 'zustand'
import { ApiError } from '../api/client'
import { subscribeConnection } from '../api/connectionLifetime'
import { memoryApi, type MemoryFileSnapshot } from '../api/memory'
import { t } from '../i18n'
import { getDesktopHost } from '../lib/desktopHost'
import type { MemoryFile, MemoryProject } from '../types/memory'
import { useUIStore } from './uiStore'

function canSelectMemoryProject(project: MemoryProject): boolean {
  return project.exists || project.fileCount > 0
}

function canOpenAutomatically(project: MemoryProject): boolean {
  if (!project.isCurrent || !project.fileCount) return false
  if (project.isExplicitlySelected === true && project.exists) return true
  // A legacy POSIX/UNC or drive path slug can identify several repositories.
  // The settings API retains isCurrent as a display hint on older directories.
  if (/^(?:-|[a-z]--)/i.test(project.id)) return false
  if (project.id.startsWith('memory~')) {
    return /^memory~[a-f0-9]{32}~v2-[a-f0-9]{24}(?:~[a-zA-Z0-9_-]+)?$/.test(project.id)
  }
  return true
}

export function canReloadMemoryProject(state: MemoryStore, projectId: string): boolean {
  if (state.selectedProjectId !== projectId) return false
  if (!state.selectedAutomatically) return true
  if (state.isLoadingProjects || state.error !== null || state.isSaving) return false
  const project = state.projects.find(item => item.id === projectId)
  return !!project && canOpenAutomatically(project)
}

function hasDraft(state: MemoryStore): boolean {
  return !!state.selectedFile && state.draftContent !== state.selectedFile.content
}

function fileError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 404) return t('workspace.previewState.missing')
    if (error.status === 409) return t('workspace.review.stale')
  }
  return error instanceof Error ? error.message : String(error)
}

let projectsRequest: { cwd: string | null } | undefined
let filesRequest = 0
let fileRequest = 0
let saveRequest = 0

function resetSelection(selectedProjectId: string | null, selectedAutomatically = false) {
  filesRequest += 1
  fileRequest += 1
  saveRequest += 1
  return {
    selectedProjectId,
    selectedAutomatically,
    files: [],
    selectedFile: null,
    draftContent: '',
    lastSavedAt: null,
    isLoadingFiles: false,
    isLoadingFile: false,
    isSaving: false,
  }
}

type MemoryStore = {
  projects: MemoryProject[]
  // Undefined until the first lookup. Null is the server's default working directory.
  projectCwd?: string | null
  selectedAutomatically: boolean
  files: MemoryFile[]
  selectedProjectId: string | null
  selectedFile: MemoryFileSnapshot | null
  draftContent: string
  isLoadingProjects: boolean
  isLoadingFiles: boolean
  isLoadingFile: boolean
  isSaving: boolean
  error: string | null
  lastSavedAt: string | null

  fetchProjects: (cwd?: string, options?: { followCurrent?: boolean }) => Promise<boolean>
  selectProject: (projectId: string) => void
  fetchFiles: (projectId: string) => Promise<void>
  openFile: (projectId: string, path: string) => Promise<boolean>
  updateDraft: (content: string) => void
  saveFile: () => Promise<boolean>
  createFile: (projectId: string, path: string, content: string) => Promise<void>
}

export const useMemoryStore = create<MemoryStore>((set, get) => ({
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

  fetchProjects: async (cwd, { followCurrent = false } = {}) => {
    const initial = get()
    const context = cwd ?? null
    // The last lookup follows the workspace even while projectCwd stays
    // attached to a draft or a pending save in another project.
    const previousCwd = projectsRequest ? projectsRequest.cwd : initial.projectCwd
    const request = { cwd: context }
    projectsRequest = request
    const detach = initial.projectCwd !== undefined && initial.projectCwd !== context &&
      !hasDraft(initial) && !initial.isSaving
    const retireRead = !detach && previousCwd !== undefined && previousCwd !== context
    if (retireRead) fileRequest += 1
    set({
      isLoadingProjects: true,
      error: null,
      ...(retireRead && { isLoadingFile: false }),
      ...(detach && { ...resetSelection(null), projects: [], projectCwd: context }),
    })
    try {
      const { projects } = await memoryApi.listProjects(cwd)
      if (request !== projectsRequest) return false
      const selectableProjects = projects.filter(canSelectMemoryProject)
      const current = selectableProjects.find(canOpenAutomatically)
      const state = get()
      const previousSelectedProjectId = state.selectedProjectId
      const previous = state.projects.find(project => project.id === previousSelectedProjectId)
      // Check ownership on arrival: a user can start editing while the list loads.
      if (previousSelectedProjectId && (hasDraft(state) || state.isSaving)) {
        const missing = previous && !projects.some(project => project.id === previous.id)
        const retained = missing
          ? { ...previous, exists: false, fileCount: 0, isCurrent: false, isExplicitlySelected: false }
          : undefined
        set({
          projects: retained ? [retained, ...projects] : projects,
          isLoadingProjects: false,
        })
        return true
      }
      // A manual choice survives refresh. An automatic choice belongs to the active checkout.
      const keepManual = !state.selectedAutomatically && (!followCurrent || !current) &&
        (state.projectCwd === undefined || state.projectCwd === context) &&
        selectableProjects.some(project => project.id === previousSelectedProjectId)
      const selectedProjectId = keepManual ? previousSelectedProjectId : current?.id ?? null
      set({
        projects,
        projectCwd: context,
        isLoadingProjects: false,
        ...(selectedProjectId !== previousSelectedProjectId && resetSelection(selectedProjectId, !!selectedProjectId)),
      })
      return true
    } catch (err) {
      if (request === projectsRequest) set({ error: (err as Error).message, isLoadingProjects: false })
      return false
    }
  },

  selectProject: (projectId) => {
    if (get().selectedProjectId === projectId) return
    projectsRequest = undefined
    set({
      ...resetSelection(projectId),
      isLoadingProjects: false,
      error: null,
    })
  },

  fetchFiles: async (projectId) => {
    if (get().selectedProjectId !== projectId) return
    const request = ++filesRequest
    const selection = get().selectedFile
    set({ isLoadingFiles: true, error: null })
    try {
      const { files } = await memoryApi.listFiles(projectId)
      if (request !== filesRequest || get().selectedProjectId !== projectId) return
      set((state) => {
        const removed = selection && selection === state.selectedFile &&
          !state.isLoadingFile && !state.isSaving && !hasDraft(state) &&
          !files.some(file => file.path === selection.path)
        return {
          files,
          ...(removed && { selectedFile: null, draftContent: '', lastSavedAt: null }),
          isLoadingFiles: false,
        }
      })
    } catch (err) {
      if (request !== filesRequest || get().selectedProjectId !== projectId) return
      set({ error: (err as Error).message, isLoadingFiles: false })
    }
  },

  openFile: async (projectId, path) => {
    if (get().selectedProjectId !== projectId) return false
    const request = ++fileRequest
    set({ isLoadingFile: true, error: null })
    try {
      const { file } = await memoryApi.readFile(projectId, path)
      if (
        request !== fileRequest ||
        get().selectedProjectId !== projectId
      ) {
        return false
      }
      set({
        selectedFile: file,
        draftContent: file.content,
        isLoadingFile: false,
        lastSavedAt: null,
      })
      return true
    } catch (err) {
      if (
        request !== fileRequest ||
        get().selectedProjectId !== projectId
      ) {
        return false
      }
      const state = get()
      const missing = err instanceof ApiError && err.status === 404 &&
        state.selectedFile?.path === path && !hasDraft(state)
      set({
        error: fileError(err),
        isLoadingFile: false,
        ...(missing && { selectedFile: null, draftContent: '', lastSavedAt: null }),
      })
      return false
    }
  },

  updateDraft: (content) => {
    // A read may only replace the draft that was confirmed when it started.
    fileRequest += 1
    set({ draftContent: content, isLoadingFile: false })
  },

  saveFile: async () => {
    const { selectedProjectId, selectedFile, draftContent, isSaving } = get()
    if (!selectedProjectId || !selectedFile || isSaving) return false
    const request = ++saveRequest
    const stillSelected = () => {
      if (request !== saveRequest) return false
      if (get().selectedFile === selectedFile) return true
      set({ isSaving: false })
      return false
    }
    fileRequest += 1
    set({ isSaving: true, isLoadingFile: false, error: null })
    try {
      let expectedRevision = selectedFile.revision
      if (!expectedRevision) {
        // A legacy read can outlive a server upgrade. Check the old bytes before
        // adopting the current revision for the conditional write.
        const { file } = await memoryApi.readFile(selectedProjectId, selectedFile.path)
        if (!stillSelected()) return false
        if (file.path !== selectedFile.path || file.updatedAt !== selectedFile.updatedAt ||
          file.bytes !== selectedFile.bytes || file.content !== selectedFile.content) {
          throw new Error(t('workspace.review.stale'))
        }
        expectedRevision = file.revision
      }
      const { file } = await memoryApi.saveFile({
        projectId: selectedProjectId,
        path: selectedFile.path,
        content: draftContent,
        expectedUpdatedAt: selectedFile.updatedAt,
        expectedBytes: selectedFile.bytes,
        ...(expectedRevision && { expectedRevision }),
      })
      if (!stillSelected()) return false
      set({
        selectedFile: {
          ...file,
          content: draftContent,
        },
        isSaving: false,
        lastSavedAt: file.updatedAt,
      })
      await get().fetchFiles(selectedProjectId)
      return true
    } catch (err) {
      if (request !== saveRequest) return false
      set({
        isSaving: false,
        ...(get().selectedFile === selectedFile && { error: fileError(err) }),
      })
      return false
    }
  },

  createFile: async (projectId, path, content) => {
    if (get().isSaving) return
    const request = ++saveRequest
    const selection = fileRequest
    set({ isSaving: true, error: null })
    try {
      await memoryApi.saveFile({ projectId, path, content, createOnly: true })
      if (request !== saveRequest) return
      set({ isSaving: false })
      await get().fetchFiles(projectId)
      if (request !== saveRequest || selection !== fileRequest || hasDraft(get())) return
      await get().openFile(projectId, path)
    } catch (err) {
      if (request !== saveRequest) return
      set({ error: fileError(err), isSaving: false })
    }
  },
}))

subscribeConnection(() => {
  // Electron can rediscover the same local sidecar on a different port.
  if (getDesktopHost().isDesktop) return
  projectsRequest = undefined
  useUIStore.getState().setPendingMemoryPath(null)
  useMemoryStore.setState({
    ...resetSelection(null),
    projects: [],
    projectCwd: undefined,
    isLoadingProjects: false,
    error: null,
  })
})
