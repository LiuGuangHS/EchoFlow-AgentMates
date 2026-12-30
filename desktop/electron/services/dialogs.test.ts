import { describe, expect, it } from 'vitest'
import { toElectronOpenDialogOptions, toElectronSaveDialogOptions } from './dialogs'

describe('Electron dialog service', () => {
  it('lets a Mac user create the selected project folder in the native chooser', () => {
    for (const selection of [{ directory: true }, { directory: true, multiple: false }]) {
      const dialog = toElectronOpenDialogOptions({ ...selection, defaultPath: '/Volumes/Work' }, 'darwin')
      expect(dialog.properties).toEqual(['openDirectory', 'createDirectory'])
      expect(dialog.defaultPath).toBe('/Volumes/Work')
    }
  })

  it('only requests creation when choosing one folder on macOS', () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      const folders = toElectronOpenDialogOptions({ directory: true, multiple: true }, platform)
      expect(folders.properties).toEqual(['openDirectory', 'multiSelections'])
      expect(toElectronOpenDialogOptions({}, platform).properties).toEqual(['openFile'])
      expect(toElectronOpenDialogOptions({ multiple: true }, platform).properties)
        .toEqual(['openFile', 'multiSelections'])
    }
    for (const platform of ['linux', 'win32'] as const) {
      expect(toElectronOpenDialogOptions({ directory: true }, platform).properties).toEqual(['openDirectory'])
    }
  })

  it('maps host open options to Electron file selection options', () => {
    expect(toElectronOpenDialogOptions({
      directory: true,
      multiple: true,
      title: 'Choose folder',
      defaultPath: '/tmp',
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    })).toEqual({
      properties: ['openDirectory', 'multiSelections'],
      title: 'Choose folder',
      defaultPath: '/tmp',
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    })
  })

  it('defaults open dialogs to single-file selection', () => {
    expect(toElectronOpenDialogOptions()).toEqual({
      properties: ['openFile'],
      title: undefined,
      defaultPath: undefined,
      filters: undefined,
    })
  })

  it('maps host save options to Electron save options', () => {
    expect(toElectronSaveDialogOptions({
      title: 'Save transcript',
      defaultPath: '/tmp/session.md',
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    })).toEqual({
      title: 'Save transcript',
      defaultPath: '/tmp/session.md',
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    })
  })

})
