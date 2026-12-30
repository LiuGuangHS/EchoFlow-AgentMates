import { describe, expect, test } from 'bun:test'
import { isQuietTime, migratePreferences } from '../../state/preferences'
import { phoneScreen } from '../test/phoneScreen'
import {
  autoAnswerLabel,
  autoAnswerMinutes,
  autoAnswerValue,
  desktopOnly,
  nextAutoQuestion,
  pushFootnote,
  quietHint,
  quietSummary,
  readAutoQuestion,
  selectedMinutes,
  validateQuietHours,
} from './settingsModel'

const quietSheet = `
  const announcements = []
  mock.module('react-native', () => ({
    AccessibilityInfo: { announceForAccessibility: text => announcements.push(text) },
  }))
  stub('./src/ui/kit', 'FieldRow', 'Footnote', 'Group', 'InlineError', 'ListRow', 'Separator', 'Sheet', 'Switch', 'TextButton')
  const { QuietHoursSheet } = require('./src/ui/settings/QuietHoursSheet')
  const { PreferencesRepository, preferencesKey, migratePreferences } = require('./src/state/preferences')
  let saved = JSON.stringify(migratePreferences(null))
  const writes = [], submissions = []
  let closes = 0
  const repository = new PreferencesRepository({
    getItem: async key => key === preferencesKey ? saved : null,
    setItem: async (key, raw) => {
      assert.equal(key, preferencesKey)
      await new Promise((resolve, reject) => writes.push({ raw, resolve, reject }))
      saved = raw
    },
  })
  const props = {
    initial: JSON.parse(saved).quietHours,
    visible: true,
    onClose: () => { closes++ },
    onSave: quietHours => {
      submissions.push(quietHours)
      return repository.update({ quietHours })
    },
  }
  const sheet = screen(QuietHoursSheet)
  function show() {
    const tree = sheet.render(props)
    return {
      sheet: tree.props,
      cancel: tree.props.left.props,
      done: tree.props.right.props,
      toggle: find(tree, 'ListRow').props.trailing.props,
      end: find(tree, 'FieldRow', '结束').props,
      error: find(tree, 'InlineError')?.props.text,
    }
  }
`

test('quiet hours keyboard and Done share one write and close even before the next render', () => {
  phoneScreen(quietSheet + `
    show().toggle.onValueChange(true)
    show().end.onChangeText('07:15')
    const opening = show()
    opening.end.onSubmitEditing()
    opening.done.onPress()
    await tick()
    assert.equal(writes.length, 1)
    const busy = show()
    assert.equal(busy.sheet.dismissable, false)
    assert.equal(busy.cancel.disabled, true)
    assert.equal(busy.toggle.disabled, true)
    assert.equal(busy.end.editable, false)
    assert.equal(busy.done.disabled, true)
    busy.end.onSubmitEditing()
    writes[0].resolve()
    await tick()
    if (writes[1]) { writes[1].resolve(); await tick() }
    assert.deepEqual({ saves: submissions.length, writes: writes.length, closes }, { saves: 1, writes: 1, closes: 1 })
    assert.deepEqual(JSON.parse(saved).quietHours, { enabled: true, start: '23:00', end: '07:15' })
    assert.deepEqual(announcements, ['勿扰时段已保存'])
    opening.done.onPress()
    assert.equal(submissions.length, 1)
    sheet.dispose()
  `)
})

test('quiet hours cancellation and disposal prevent stale edits, submits and late closes', () => {
  phoneScreen(quietSheet + `
    const cancelled = show()
    cancelled.toggle.onValueChange(true)
    cancelled.cancel.onPress()
    cancelled.end.onSubmitEditing()
    assert.equal(submissions.length, 0)
    assert.equal(closes, 1)
    sheet.dispose()
    const next = screen(QuietHoursSheet)
    const opened = next.render(props).props
    opened.right.props.onPress()
    opened.left.props.onPress()
    opened.onClose()
    assert.equal(closes, 1)
    next.dispose()
    await tick()
    writes[0].resolve()
    await tick()
    assert.deepEqual([closes, announcements.length, writes.length], [1, 0, 1])
  `)
})

test('quiet hours preserve the draft on invalid input or rejected storage and allow an explicit retry', () => {
  phoneScreen(quietSheet + `
    show().end.onChangeText('24:00')
    show().done.onPress()
    assert.match(show().error, /HH:mm/)
    assert.equal(submissions.length, 0)
    show().end.onChangeText('06:45')
    show().done.onPress()
    await tick()
    writes[0].reject(new Error('写入失败'))
    await tick()
    const failed = show()
    assert.equal(failed.error, '写入失败')
    assert.equal(failed.end.value, '06:45')
    assert.equal(failed.done.disabled, false)
    assert.deepEqual([closes, announcements.length, writes.length], [0, 0, 1])
    failed.done.onPress()
    assert.equal(show().error, undefined)
    await tick()
    writes[1].resolve()
    await tick()
    assert.equal(JSON.parse(saved).quietHours.end, '06:45')
    assert.deepEqual([closes, announcements.length, writes.length], [1, 1, 2])
    sheet.dispose()
  `)
})

describe('quiet hours', () => {
  test('summary reads off, a range, or all day when start equals end', () => {
    expect(quietSummary({ enabled: false, start: '23:00', end: '08:00' })).toBe('未开启')
    expect(quietSummary({ enabled: true, start: '23:00', end: '08:00' })).toBe(
      '23:00 – 08:00'
    )
    expect(quietSummary({ enabled: true, start: '09:00', end: '09:00' })).toBe('全天')
  })

  test('the all-day hint matches how notifications are actually muted', () => {
    const draft = { enabled: true, start: '09:00', end: '09:00' }
    expect(quietHint(draft)).toBe('开始和结束相同，表示全天勿扰。')
    const preferences = migratePreferences(JSON.stringify({ quietHours: draft }))
    expect(isQuietTime(preferences, new Date(2026, 0, 1, 15, 0))).toBe(true)
    expect(quietHint({ ...draft, enabled: false })).toBe('')
    expect(quietHint({ ...draft, end: '10:00' })).toBe('')
  })

  test('Done validates both times before anything is written', () => {
    expect(validateQuietHours({ enabled: true, start: '7:00', end: '08:00' })).toEqual({
      error: '时间请输入 HH:mm 格式',
    })
    expect(validateQuietHours({ enabled: false, start: '23:00', end: '24:00' })).toEqual({
      error: '时间请输入 HH:mm 格式',
    })
    // The toggle travels with the times, so switching it alone never saves early.
    expect(validateQuietHours({ enabled: true, start: ' 22:30', end: '07:15 ' })).toEqual({
      value: { enabled: true, start: '22:30', end: '07:15' },
    })
    const saved = validateQuietHours({ enabled: true, start: '22:30', end: '07:15' }).value
    expect(migratePreferences(JSON.stringify({ quietHours: saved })).quietHours).toEqual({
      enabled: true,
      start: '22:30',
      end: '07:15',
    })
  })
})

describe('push footnote', () => {
  test('each push state has one explanation', () => {
    expect(pushFootnote({ status: 'registered' }, 'MacBook Pro')).toBe(
      'MacBook Pro 已配好推送，App 不在前台也能收到。'
    )
    expect(pushFootnote({ status: 'notConfigured' }, 'A')).toContain('APNs / FCM')
    expect(pushFootnote({ status: 'permissionRequired' }, 'A')).toContain('系统设置')
    expect(pushFootnote({ status: 'unsupported' }, 'A')).toContain('登记不了')
    expect(pushFootnote({ status: 'error', error: 'offline' }, 'A')).toBe('offline')
    expect(pushFootnote({ status: 'error' }, 'A')).toContain('没能登记')
    expect(pushFootnote({ status: 'loading' }, 'A')).toBe('')
    expect(pushFootnote(undefined, undefined)).toBe('')
  })
})

describe('AI auto answer', () => {
  test('choices and labels follow the desktop timeout options', () => {
    expect(autoAnswerMinutes.map(autoAnswerLabel)).toEqual([
      '不代答',
      '1 分',
      '5 分',
      '10 分',
      '30 分',
    ])
    expect(autoAnswerValue({ enabled: true, timeoutMinutes: 5 })).toBe('等 5 分钟')
    expect(autoAnswerValue({ enabled: false, timeoutMinutes: 10 })).toBe('不代答')
    expect(selectedMinutes({ enabled: false, timeoutMinutes: 10 })).toBe(0)
    expect(selectedMinutes({ enabled: true, timeoutMinutes: 10 })).toBe(10)
  })

  test('writes enabled with the chosen wait, and keeps the wait when turned off', () => {
    expect(nextAutoQuestion({ enabled: false, timeoutMinutes: 5 }, 10)).toEqual({
      enabled: true,
      timeoutMinutes: 10,
    })
    expect(nextAutoQuestion({ enabled: true, timeoutMinutes: 30 }, 0)).toEqual({
      enabled: false,
      timeoutMinutes: 30,
    })
  })

  test('reads missing or unknown host values the way the desktop normalizes them', () => {
    expect(readAutoQuestion({})).toEqual({ enabled: false, timeoutMinutes: 5 })
    expect(readAutoQuestion({ autoQuestion: [] })).toEqual({ enabled: false, timeoutMinutes: 5 })
    expect(readAutoQuestion({ autoQuestion: { enabled: 'yes', timeoutMinutes: 7 } })).toEqual({
      enabled: false,
      timeoutMinutes: 5,
    })
    expect(readAutoQuestion({ autoQuestion: { enabled: true, timeoutMinutes: 30 } })).toEqual({
      enabled: true,
      timeoutMinutes: 30,
    })
  })
})

test('desktop-only list keeps sign-in and restricted settings separate from provider editing and Computer Use', () => {
  expect(desktopOnly).toBe(
    'MCP、技能与插件 · 官方账号登录 · IM 机器人 · 局域网和公网访问'
  )
})
