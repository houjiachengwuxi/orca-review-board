import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { BotDecisionItem, LiveSession } from './protocol'
import type { FocusNativeChatOptions, OrcaCliAdapter } from './orcaCli'
import * as workerModule from './worker'

afterEach(() => {
  workerModule.__setCliAdapterForTests(null)
})

interface NeedsYouItemsRef {
  items: BotDecisionItem[]
  errors: string[]
  throwError?: string
}

function makeBotDecisionItem(overrides: Partial<BotDecisionItem> = {}): BotDecisionItem {
  return {
    uid: 'bi-1',
    botName: '财务报表审计的负责人',
    number: 19,
    title: '现金流量表差 2,967,879.58 已无出口',
    context: '现金流量表 TD-0105 一程收尾：剩 2,967,879.58 无出口。',
    questions: [
      {
        prompt: '下一轮怎么走？',
        options: [
          { label: '继续追：下一轮换法从序时账重构经营现金流', recommended: true },
          { label: '先停：按未解记录，转做别的底稿' }
        ]
      }
    ],
    chatId: 'bot-chat-1',
    chatTitle: 'Took over 江苏昇迪凡科技术有限公司2025年审',
    updatedAt: 5000,
    ...overrides
  }
}

function makeMockCli(
  sessionsRef: { list: LiveSession[] },
  itemsRef: NeedsYouItemsRef = { items: [], errors: [] }
): OrcaCliAdapter & {
  sentReplies: { id: string; text: string }[]
  focused: string[]
  focusedBots: { botName: string; sessionId: string }[]
  focusedTabs: string[]
  focusedTabOptions: (FocusNativeChatOptions | undefined)[]
} {
  const sentReplies: { id: string; text: string }[] = []
  const focused: string[] = []
  const focusedBots: { botName: string; sessionId: string }[] = []
  const focusedTabs: string[] = []
  const focusedTabOptions: (FocusNativeChatOptions | undefined)[] = []
  return {
    sentReplies,
    focused,
    focusedBots,
    focusedTabs,
    focusedTabOptions,
    async listSessions() {
      return [...sessionsRef.list]
    },
    async focusSession(s) {
      focused.push(s.id)
      return { ok: true, message: `已打开 ${s.workspace}` }
    },
    async focusBotChat(botName, sessionId) {
      focusedBots.push({ botName, sessionId })
      return { ok: true }
    },
    async focusNativeChatTab(title, options) {
      focusedTabs.push(title)
      focusedTabOptions.push(options)
      return { ok: true, via: 'tab' }
    },
    async sendReply(s, text) {
      sentReplies.push({ id: s.id, text })
      return { ok: true, message: '已发送回复' }
    },
    async readLatestReply(id) {
      const hit = sessionsRef.list.find((s) => s.id === id)
      return { ok: true, text: hit?.lastAssistantMessage || '' }
    },
    async listNeedsYouItems() {
      if (itemsRef.throwError) throw new Error(itemsRef.throwError)
      return { items: [...itemsRef.items], errors: [...itemsRef.errors] }
    }
  }
}

test('worker transitions working -> review, supports complete/reopen/reply, and opens folder workspace natively', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 's1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'working',
        worktreeId: 'wt-frontend',
        workspace: '前端改版',
        repo: 'web-client',
        paneKey: 'p1',
        title: '首页导航改版',
        lastAssistantMessage: '',
        updatedAt: 1000
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'wt-frontend', branch: '', displayName: '前端改版', terminals: [] },
      'workspace.list': {
        workspaces: [
          { id: 'wt-frontend', kind: 'folder', name: '前端改版', project: 'web-client', path: '/tmp/web-client', branch: null, hostId: 'local' }
        ],
        truncated: false
      },
      'workspace.open': { opened: true }
    }
  })

  const worker = await mountWorker(workerModule, { host })

  const snap1 = await worker.request('board.get', { refresh: true })
  assert.equal(snap1.counts.working, 1)
  assert.equal(snap1.counts.review, 0)

  // Agent finishes reply -> automatically moves into persistent review.
  sessionsRef.list = [
    { ...sessionsRef.list[0], rawState: 'done', lastAssistantMessage: '首屏改版已就绪，请看。', updatedAt: 2000 }
  ]
  const snap2 = await worker.request('board.get', { refresh: true })
  assert.equal(snap2.counts.review, 1)
  assert.equal(snap2.cards[0].bucket, 'review')

  // Opening workspace + focusing exact native chat tab does NOT clear review state.
  const openRes = await worker.request('card.open', { id: 's1' })
  assert.equal(openRes.ok, true)
  assert.equal(openRes.message, undefined)
  assert.equal(worker.host.callsOf('workspace.open').length, 1)
  assert.deepEqual(cli.focusedTabs, ['首页导航改版'])
  assert.deepEqual(cli.focusedTabOptions, [{ initialDelayMs: 180 }])

  const snapAfterOpen = await worker.request('board.get', {})
  assert.equal(snapAfterOpen.cards[0].bucket, 'review')

  // Quick reply moves it back to working.
  const replyRes = await worker.request('card.reply', { id: 's1', text: '把按钮文案再缩短一点' })
  assert.equal(replyRes.ok, true)
  assert.equal(cli.sentReplies.length, 1)
  assert.equal(replyRes.snapshot?.counts.working, 1)

  // Next reply moves back to review, then explicit complete moves to done.
  sessionsRef.list = [
    { ...sessionsRef.list[0], rawState: 'done', lastAssistantMessage: '按钮文案已缩短。', updatedAt: 4000 }
  ]
  await worker.request('board.get', { refresh: true })
  const doneRes = await worker.request('card.complete', { id: 's1' })
  assert.equal(doneRes.ok, true)
  assert.equal(doneRes.snapshot?.counts.review, 0)
  assert.equal(doneRes.snapshot?.counts.done, 1)

  // Reopen brings it back to review.
  const reopenRes = await worker.request('card.reopen', { id: 's1' })
  assert.equal(reopenRes.ok, true)
  assert.equal(reopenRes.snapshot?.counts.review, 1)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('transient listSessions failure on first run does not bootstrap empty store and flood historical chats later', async () => {
  let shouldFail = true
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'old-1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-1',
        workspace: '后端接口服务',
        repo: 'acme-platform',
        paneKey: 'p-old',
        title: '历史旧对话',
        lastAssistantMessage: '很久以前的回复',
        updatedAt: 100
      }
    ]
  }
  const baseCli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async listSessions() {
      if (shouldFail) throw new Error('Orca busy')
      return baseCli.listSessions()
    }
  })

  const worker = await mountWorker(workerModule, { host: mockHost() })
  const failedSnap = await worker.request('board.get', { refresh: true })
  assert.ok(failedSnap.error?.includes('Orca busy'))

  // Next poll recovers -> first real snapshot still seeds historical done sessions into Done!
  shouldFail = false
  const recoveredSnap = await worker.request('board.get', { refresh: true })
  assert.equal(recoveredSnap.error, null)
  assert.equal(recoveredSnap.counts.review, 0)
  assert.equal(recoveredSnap.counts.done, 1)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('card.open routes bot sessions directly through native focusBotChat without fallback banner', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'bot-101',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'folder:bot-home',
        workspace: '总控助手',
        repo: 'Bots',
        paneKey: 'p-bot',
        title: '总控助手',
        botName: '总控助手',
        activityTitle: '日常统筹主聊天',
        lastAssistantMessage: '我是常驻侧栏的总控入口。',
        updatedAt: 5000
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const worker = await mountWorker(workerModule, { host: mockHost() })
  await worker.request('board.get', { refresh: true })
  const res = await worker.request('card.open', { id: 'bot-101' })

  assert.equal(res.ok, true)
  assert.equal(res.message, undefined)
  assert.deepEqual(cli.focusedBots, [{ botName: '总控助手', sessionId: 'bot-101' }])
  assert.deepEqual(cli.focusedTabs, [])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('bot needs_you items force review, expose decision detail, block complete, and clear when the item is answered', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'bot-chat-1',
        kind: 'chat',
        agent: 'dsh',
        rawState: 'done',
        worktreeId: 'wt-bot',
        workspace: '财务报表审计的负责人',
        repo: '',
        paneKey: 'p-bot',
        title: '财务报表审计的负责人',
        botName: '财务报表审计的负责人',
        lastAssistantMessage: '等待业主决策。',
        updatedAt: 4000
      }
    ]
  }
  const itemsRef: NeedsYouItemsRef = { items: [makeBotDecisionItem()], errors: [] }
  workerModule.__setCliAdapterForTests(makeMockCli(sessionsRef, itemsRef))

  const worker = await mountWorker(workerModule, { host: mockHost() })
  const snap = await worker.request('board.get', { refresh: true })
  assert.equal(snap.counts.review, 1)
  assert.equal(snap.cards[0].bucket, 'review')
  assert.equal(snap.cards[0].needsDecision, true)
  assert.equal(snap.cards[0].decisionItems?.[0].number, 19)

  const completeRes = await worker.request('card.complete', { id: 'bot-chat-1' })
  assert.equal(completeRes.ok, false)
  assert.ok(completeRes.message?.includes('拍板'))

  const detailRes = await worker.request('card.detail', { id: 'bot-chat-1' })
  assert.equal(detailRes.ok, true)
  assert.ok(detailRes.text.includes('现金流量表差 2,967,879.58 已无出口'))
  assert.ok(detailRes.text.includes('下一轮怎么走？'))
  assert.ok(detailRes.text.includes('继续追：下一轮换法从序时账重构经营现金流'))
  assert.ok(detailRes.text.includes('推荐'))

  // Item answered -> session working again; decision flags must disappear.
  itemsRef.items = []
  sessionsRef.list = [
    { ...sessionsRef.list[0], rawState: 'working', updatedAt: 9000, lastAssistantMessage: '', prompt: '继续追' }
  ]
  const snap2 = await worker.request('board.get', { refresh: true })
  assert.equal(snap2.counts.working, 1)
  assert.equal(snap2.cards[0].bucket, 'working')
  assert.equal(snap2.cards[0].needsDecision, false)
  assert.equal(snap2.cards[0].decisionItems, undefined)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('bot item fetch failure degrades gracefully without dropping existing review cards and recovers next refresh', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'bot-chat-1',
        kind: 'chat',
        agent: 'dsh',
        rawState: 'done',
        worktreeId: 'wt-bot',
        workspace: '财务报表审计的负责人',
        repo: '',
        paneKey: 'p-bot',
        title: '财务报表审计的负责人',
        botName: '财务报表审计的负责人',
        lastAssistantMessage: '等待业主决策。',
        updatedAt: 4000
      }
    ]
  }
  const itemsRef: NeedsYouItemsRef = { items: [makeBotDecisionItem()], errors: [] }
  workerModule.__setCliAdapterForTests(makeMockCli(sessionsRef, itemsRef))

  const worker = await mountWorker(workerModule, { host: mockHost() })
  const initial = await worker.request('board.get', { refresh: true })
  assert.equal(initial.cards[0].bucket, 'review')
  assert.equal(initial.error, null)

  itemsRef.errors = ['某个 Bot 读取失败']
  const partial = await worker.request('board.get', { refresh: true })
  assert.ok(partial.error?.includes('某个 Bot 读取失败'))
  assert.equal(partial.cards[0].needsDecision, true)

  itemsRef.errors = []
  itemsRef.throwError = 'orca bot unavailable'
  const degraded = await worker.request('board.get', { refresh: true })
  assert.ok(degraded.error?.includes('Bot'))
  assert.equal(degraded.cards[0].bucket, 'review')
  assert.equal(degraded.cards[0].needsDecision, false)

  itemsRef.throwError = undefined
  const recovered = await worker.request('board.get', { refresh: true })
  assert.equal(recovered.error, null)
  assert.equal(recovered.cards[0].needsDecision, true)
  assert.equal(recovered.cards[0].decisionItems?.[0].number, 19)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})
