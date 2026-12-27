import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

test('本机后台命令在原会话读取日志，日志暂缺时能刷新并复制输出', () => {
  phoneScreen(`
    mock.module('react-native', () => ({
      ScrollView: 'ScrollView', View: 'View', useWindowDimensions: () => ({ height: 820 }),
    }))
    mock.module('./src/ui/kit', () => ({
      useColors: () => ({}), type: {}, Button: 'Button', Callout: 'Callout', InlineError: 'InlineError',
      Loading: 'Loading', Mono: 'Mono', Sheet: 'Sheet',
    }))
    const { TaskOutputSheet } = require('./src/ui/activity/TaskOutputSheet')
    const task = { taskType: 'local_bash', taskId: 'shell-1', status: 'completed' }
    const paths = []
    const client = {
      host: { id: '@phone' },
      async get(path) {
        paths.push(path)
        return paths.length === 1 ? { state: 'missing' } : { state: 'available', text: 'ok' }
      },
    }
    const sheet = screen(TaskOutputSheet)
    const view = sheet.render({ client, sessionId: 'original', task })
    const body = find(view, 'View').props.children.find(child => child?.props.task === task)
    const output = screen(body.type)
    const render = () => output.render(body.props)
    render()
    await tick()
    assert.match(find(render(), 'Mono').props.children, /本机/)
    find(render(), 'Button', '刷新输出').props.onPress()
    await tick()
    const text = find(render(), 'Mono').props
    assert.equal(text.children, 'ok')
    assert.equal(text.selectable, true)
    assert.deepEqual(paths, Array(2).fill('/api/sessions/original/background-tasks/shell-1/output'))
    output.dispose()
    sheet.dispose()
  `)
})
