import { expect, spyOn } from 'bun:test'
import * as Lark from '@larksuiteoapi/node-sdk'
import { testQueuedPermission, testQueuedStops, user } from '../../common/__tests__/queued-stop-fixture.js'

const chatId = 'oc_fixture'
let handleCardAction: typeof import('../runtime.js').handleCardAction
const adapter = {
  platform: 'feishu', chatId, stopAlias: '停止',
  accountId: 'feishu:fixture',
  env: { FEISHU_APP_ID: 'fixture', FEISHU_APP_SECRET: 'fixture-secret' },
  async start({ root, spies, lifecycle, notices }) {
    spies.push(spyOn(Lark.defaultHttpInstance, 'request').mockRejectedValue(Error('Unexpected SDK request')))
    const runtime: typeof import('../runtime.js') = await import(`../runtime.ts?stop=${encodeURIComponent(root)}`)
    handleCardAction = runtime.handleCardAction
    lifecycle.registerShutdown(() => {
      runtime.bridge.destroy()
      runtime.dedup.destroy()
    })
    spies.push(spyOn(runtime.larkClient.im.message, 'create').mockImplementation(async request => {
      if (!request || request.data.receive_id !== chatId) throw Error('Unexpected Feishu recipient')
      notices.push(request.data.content)
      return { code: 0, data: { message_id: 'reply' } }
    }))
    return (text, id) => runtime.handleMessage({
      sender: { sender_id: { open_id: user } },
      message: {
        message_id: String(id), chat_id: chatId, chat_type: 'p2p',
        message_type: 'text', content: JSON.stringify({ text }),
      },
    })
  },
} satisfies Parameters<typeof testQueuedStops>[0]

testQueuedStops(adapter)

testQueuedPermission(
  adapter,
  'rejects queued approvals for a missing request and an expired card, then denies only the new card once',
  async ({ receive, send, queueReplies, frames, notices }) => {
    const request = { type: 'permission_request', toolName: 'Bash', input: { command: 'pwd' } }
    const old = { requestId: 'req-old', requestInstanceId: 'instance-old' }
    const current = { requestId: 'req-new', requestInstanceId: 'instance-new' }
    await receive({ ...request, ...old })

    await queueReplies([['/always req-new', 2], ['永久允许', 3]], [
      { ...request, ...current },
      { type: 'permission_resolved', permissionType: 'tool', ...old },
    ])
    expect(frames).toEqual([])
    expect(notices.at(-2)).toContain('未找到待确认的权限请求：req-new')
    expect(notices.at(-1)).toContain('未找到待确认的权限请求：req-old')

    const [oldCard, newCard] = notices.map(raw => JSON.parse(raw)).filter(message => message.body)
    const always = oldCard.body.elements.at(-1).columns[1].elements[0].value
    const deny = newCard.body.elements.at(-1).columns[2].elements[0].value
    expect(always).toEqual({ action: 'permit', ...old, allowed: true, rule: 'always' })
    expect(deny).toEqual({ action: 'permit', ...current, allowed: false })
    const press = (value: unknown) => handleCardAction({
      operator: { open_id: user }, context: { open_chat_id: chatId }, action: { value },
    })
    expect((await press(always)).toast).toEqual({ type: 'warning', content: '权限请求已失效' })

    // Both texts would now approve the new card if redelivery lost the original message IDs.
    const count = notices.length
    await send('/always req-new', 2)
    await send('永久允许', 3)
    expect(notices).toHaveLength(count)
    expect(frames).toEqual([])

    expect((await press(deny)).toast.content).toContain('权限响应已发送')
    await send('永久允许', 4)
    expect(notices.at(-1)).toContain('请勿重复提交')
    expect(frames).toEqual([{ type: 'permission_response', ...current, allowed: false }])
  },
)
