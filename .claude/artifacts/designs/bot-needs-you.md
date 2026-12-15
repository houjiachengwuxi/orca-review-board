# Bot Needs You → 待我审查 Spec

> Status: IMPLEMENTED
> Author: JIACH
> Last updated: 2026-12-15

## Background

Orca Bot 用 bot item 跟踪需要业主处理的事项。Bot 在回合结束时把 item 置为 `needs_you` 并附上问题，但审查看板目前只读取 `orca agent list` 的会话状态（`blocked` / `waiting` 才算「需你拍板」），既不读取 bot item，也会把回合已结束的 Bot 会话当成普通 `done`（首次启用时甚至静默归入已完成）。结果是 Bot 的「需要我」不会进入「待我审查」，业主只能在 Bot 对话里偶然看到。

## In scope

- Worker 通过 Orca CLI 读取所有可达 Bot 的 `needs_you` 事项：`orca bot list --json` → 逐 Bot 执行 `orca bot item list --bot <name> --status needs-you --json`。
- 把 item 的 `chat.id` 映射到 live session（兼容裸 id、`chat:`、`orca_session_id:` 前缀）；同一 chat 的多个 `needs_you` item 合并到同一张卡片。
- 没有匹配 live session 的 `needs_you` item（例如会话已关闭或 bot group chat 不在 agent list）仍生成一张合成卡片，避免丢事项。
- 存在 `needs_you` item 的卡片：`bucket = review`、`needsDecision = true`，即使会话 `rawState = done`、此前已归档 `done`、或处于首次启用 seed 逻辑；同时禁止 `card.complete` 把它直接归档。
- `ReviewCard` 携带决策摘要：Bot 名、item 编号与标题、上下文/问题/选项（含 `recommended` 标记）。面板在卡片内展示该摘要，不依赖「显示助手最后回复摘要」设置。
- 对需要拍板的卡片，`card.detail` 返回格式化的 item 问题、上下文与选项，而不是只返回最后一条助手回复。
- 读取失败降级：Bot 事项读取失败不阻断会话列表刷新；保留已有记录，并在 `BoardSnapshot.error` 给出错误信息；下一次成功刷新后清除。
- 更新测试（state / worker / panel / check 场景），并确保 `orca plugin validate`、`test`、`check` 通过。

## Out of scope

- 在插件面板内直接回答 Bot item 的选项或写入 item 状态（用户在卡片点「去处理」进入 Bot 对话后用原生快捷回复回答）。
- 跟踪 `waiting` / `in_progress` / `planned` / 已关闭 item，或展示 Bot 的完整活动时间线。
- 直接读取 `bot-items.sqlite` 绕过官方 CLI。
- 新增 Orca 事件订阅、插件设置项、存储 schema 版本升级或存储迁移。
- 修改 Bot item 的状态机、Bot 对话 UI 或 Orca 本体。

## Assumptions

- 目标 Orca 运行时提供 `orca bot list --json` 与 `orca bot item list --bot <name> --status needs-you --json`；返回结构为 `result.bots[].name` 与 `result.items[]`（含 `uid`、`number`、`title`、`description`、`chat.id/title`、`question`、`updatedAt`）。若旧版本明确返回 Unknown command，则视为无事项而不是同步失败。
- `needs_you` item 的 `question` 结构兼容实际 CLI 返回的 `{ gist, decisions: [{ question, replies: [{ label, recommended }] }] }`，以及 `{ context?, questions: [{ prompt, options: [{ label, detail? }], recommended?, multi? }] }`，并容错纯文本/空 question/无选项。
- 现有 15 秒轮询和 `agent.status.changed` 刷新足以发现 item 变化；不新增专门事件。
- 卡片详情与面板展示为只读摘要；回答问题仍在 Bot 对话完成。
- 无匹配会话的合成卡片仅在使用期间存在，不新增持久化字段；其 `workspace = botName`，`repo = "Bots"`，`agent = "bot"`。
- 当 `needs_you` item 消失（被回答/取消）后，下一次刷新不再附带决策摘要；既有审查状态继续按原状态机规则处理。

## Solution

1. **protocol.ts**：新增 `BotDecisionItem` / `BotDecisionQuestion` / `BotDecisionOption` 类型；`LiveSession` 增加可选 `needsYouItems?: BotDecisionItem[]`；`ReviewCard` 增加可选 `decisionItems?: BotDecisionItem[]`。
2. **orcaCli.ts**：`OrcaCliAdapter` 增加 `listNeedsYouItems(): Promise<{ items: BotDecisionItem[]; errors: string[] }>`；实现 `orca bot list` + 逐 Bot `bot item list --status needs-you`，并做结构归一化（选项 recommended 索引/布尔、字符串选项、多问题）；单个 Bot 失败记入 `errors` 并继续汇总其它 Bot。
3. **state.ts**：新增 `mergeNeedsYouItems(sessions, items)`：按 chat id 挂接并生成无会话合成卡片；`reconcileSessions` 的 Rule A 在 `needsYouItems.length > 0` 时与 blocked/waiting 同样强制 `review`；`buildCards` 设置 `needsDecision` 并透传 `decisionItems`，排序保持需决策优先。
4. **worker.ts**：刷新时并行/顺序获取 bot 事项并合并；读取失败时非致命降级并写 `lastError`；`card.complete` 拒绝仍有 needs_you 的卡片；`card.detail` 对 needs_you 卡片返回格式化 item 摘要。
5. **panel.tsx**：卡片在 `needsDecision` 时渲染 Bot item 摘要（编号+标题、上下文、问题、选项及推荐标记）；继续用「去处理」打开 Bot 对话。
6. **tests/check**：新增 state/worker/panel 测试与 `panel.check.ts` 的 `bot_needs_you` 场景；更新 mock adapter。

## Edge cases & risks

| Category | Notes |
|---|---|
| Boundary conditions | 同一 chat 多个 `needs_you` item 分组展示；session id 带/不带前缀均可匹配；item 缺 `chat.id` 时按 bot+number+uid 生成唯一合成 id |
| Empty / partial data | `question` 为空、无 options、options 是字符串、`recommended` 为索引或布尔；读取单个 Bot 失败时其它 Bot 仍应汇总，整体失败则降级并报错 |
| Lifecycle | `needs_you` 持续时卡片强制留在 `review`，不得被 seed 静默归档；`card.complete` 必须拒绝；item 消失后摘要消失，状态按原状态机继续 |
| Failure modes | `orca bot` 命令不可用（Unknown command）按空处理；网络/运行时错误显示在 `error` 且不清空现有记录；合成卡片打开失败给出原有回退提示 |
| Risks | CLI 返回结构随 Orca 版本变化 → 归一化层容错 + 测试夹具覆盖；刷新变慢 → 逐 Bot 并行请求，单 Bot 超时沿用 15s CLI 超时 |
| Mitigation | 所有解析/合并逻辑保持纯函数并可单测；保留现有 1479 行状态机测试与 plugin check 场景回归 |

## Acceptance criteria

- AC-1 匹配会话强制进入待审：给定 live session `rawState = done`、存储记录此前为 `done`（或首次 seed），存在 `chat.id` 匹配的 `needs_you` item → 刷新后该卡片 `bucket = review`、`needsDecision = true`、`decisionItems` 含该 item。
- AC-2 合成卡片不丢事项：给定 `needs_you` item 的 `chat.id` 不在 live sessions → 刷新后仍生成一张 `bucket = review`、`needsDecision = true` 的卡片，标题/工作区来自 item/Bot，且不抛错。
- AC-3 多事项合并：同一 chat 有 2 个 `needs_you` item → 仅生成 1 张对应卡片，`decisionItems` 同时包含 2 个 item，问题/选项不丢。
- AC-4 清除后恢复：当该 item 不再返回（状态变为非 `needs_you`）且会话 `rawState = working` → 刷新后卡片回到 `working`、`needsDecision = false`、无 `decisionItems`；若 `rawState` 仍为 `done` 且之前已进入 `review`，卡片继续保留在 `review` 直到用户确认。
- AC-5 禁止误归档：对仍有 `needs_you` item 的卡片调用 `card.complete` → 返回 `ok = false`，store 中该条记录仍为 `review`。
- AC-6 详情可读：对 `needs_you` 卡片调用 `card.detail` → 返回文本包含 item 标题、上下文、每个问题 prompt 与选项 label（含推荐标记）。
- AC-7 面板展示：面板对 `needs_you` 卡片显示「需你拍板」、Bot item 标题/问题/选项（推荐项有标记）；关闭 `showLastReply` 时决策摘要仍显示。
- AC-8 读取失败降级：mock `listNeedsYouItems()` 抛错而 `listSessions()` 正常 → `board.get` 仍成功返回会话卡片，`error` 反映 Bot 事项读取失败，已有 review 记录不被清空；下次成功刷新后 `error = null` 且决策摘要恢复。
- AC-9 官方门禁通过：`orca plugin validate . --json`、`orca plugin test . --json`、`orca plugin check . --json` 全部 exit 0，且新增的 `bot_needs_you` 渲染场景无 errors。

## Open questions

None.

## Core entities (ontology)

| Entity | Type | Key fields | Relationship |
|---|---|---|---|
| Bot | 账号/助手 | name, id | 拥有 Bot item |
| Bot Item | 待办/决策事项 | uid, number, title, description, status, question, chat.id, updatedAt | `status = needs_you` 时要求业主回答；属于一个 Bot 与一个 Chat |
| Chat Session | live 会话 | id, rawState, workspace, botName, lastAssistantMessage, updatedAt | 与 Bot item 通过 chat.id 关联 |
| Decision Summary | 只读派生视图 | decisionItems[]（item 标题、上下文、问题、选项） | 由 needs_you item 派生，挂到 ReviewCard |
| Review Card | 看板卡片 | bucket, needsDecision, decisionItems, replyPreview | 一张卡片对应一个 chat（含合成卡片） |

## Interview metadata

- Mode: --quick
- Waves: 1（brownfield pre-flight 已由仓库代码与真实 CLI 数据回答核心问题）
- Final ambiguity: 7.5%
- Status: PASSED

### Clarity breakdown

| Dimension | Score | Weight | Weighted |
|---|---:|---:|---:|
| Goal | 0.95 | 0.40 | 0.38 |
| Scope | 0.90 | 0.25 | 0.225 |
| AC | 0.90 | 0.25 | 0.225 |
| Context | 0.95 | 0.10 | 0.095 |
