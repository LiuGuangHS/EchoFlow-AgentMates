import { expect, test } from 'bun:test'
import { connectorMenuGroups, connectorSections } from './connectorCatalog.js'

test('the menu shows supported services and keeps personal copies of withdrawn plugins', () => {
  const native = { id: 'feishu', supported: true }
  const personal = { id: 'personal', supported: true, pluginId: 'office-mcp-builder@mine' }
  const groups = connectorMenuGroups([
    native,
    { id: 'unknown' },
    { id: 'unsupported', supported: false },
    { id: 'tools', supported: true, collection: 'tools' },
    { id: 'bundle', supported: true, transport: 'skills' },
    { id: 'managed', supported: true, pluginId: 'office-mcp-builder@haha-connectors' },
    personal,
  ])

  expect(groups.visible).toEqual([native, personal])
  expect(groups.suggested).toEqual([native])
})

test('only idle, disconnected installations with errors or expired access need attention', () => {
  const installed = { supported: true, installed: true }
  const ready = { ...installed, id: 'github', connection: 'connected', status: 'error' }
  const pending = {
    ...installed, id: 'feishu', connection: 'needs-auth', operation: { kind: 'authenticate' },
  }
  const expired = { ...installed, id: 'notion', connection: 'needs-auth' }
  const failed = { ...installed, id: 'figma', status: 'error' }
  const needsAuth = { ...installed, id: 'linear', status: 'needs-auth' }
  const removed = { supported: true, id: 'custom', installed: false, status: 'error' }

  expect(connectorSections([ready, pending, expired, failed, needsAuth, removed])).toEqual({
    connected: [ready],
    attention: [expired, failed, needsAuth],
    suggested: [],
    rest: [pending, removed],
  })
})

test('suggestions fill three slots in priority order and leave remaining services in catalog order', () => {
  const installing = { id: 'github', supported: true, operation: { kind: 'install' } }
  const installed = { id: 'feishu', supported: true, installed: true }
  const context = { id: 'context7', supported: true }
  const notion = { id: 'notion', supported: true }
  const figma = { id: 'figma', supported: true }
  const linear = { id: 'linear', supported: true }

  expect(connectorSections([linear, figma, installed, notion, installing, context])).toEqual({
    connected: [],
    attention: [],
    suggested: [context, notion, figma],
    rest: [linear, installed, installing],
  })
})
