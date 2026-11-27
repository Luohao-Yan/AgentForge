# 群聊 Bot 编排设计：发言路由与 SOP 树形编排

状态：设计评审中。本文定义产品行为、数据模型、运行时边界、迁移和验收标准；评审通过前不开始实现。

读者：产品、API、Agent 运行时、Web、移动端和测试维护者。

## 0. 结论摘要

本次要解决的是群聊里的两个问题，它们共享同一套“群内角色”基础：

1. **谁该说话**：用户发一条没有点名的消息时，不再让每个成员都完整跑一轮再各自决定是否
   沉默，而是先做一次轻量路由，只唤醒真正相关的成员。问题类消息必须有人回答，闲聊和
   FYI 允许沉默。
2. **现在轮到谁**：用户可以给群或 Bot 定义一条 SOP，把工作拆成一棵有顺序、可分支的
   树，每个节点指定一个负责人。系统持久化“当前节点”，在上一节点完成后按分支唤醒
   下一节点的 Bot，并让它在 prompt 里看到完整上下文和完成标准。

关键决策：

- 群聊新增 `participationMode`：`smart`、`mentions`、`everyone`。已确定共享默认
  `smart`；已有群迁移为 `everyone`，避免升级当天行为突变；新群显式写入 `smart`，
  并且必须选一个默认负责人。
- 路由是一次独立的小模型调用，输入成员职责和最近消息，输出要唤醒的 bot id。它发生在
  现有 `replayExistingSend` 之后、写事务之前；事务内只做成员校验和 run 创建。路由
  决策写进 `Message.routing` JSON 列，事件只发 `messageId` 信号，客户端重读消息。
- 每个群可以指定一个 `coordinatorBotId`，UI 文案叫“默认负责人”。路由没有选出任何
  人、调用失败或超时，都由默认负责人兜底回答，保证“问问题一定有人回”。
- 路由不新增模型设置。复用默认负责人已配置的模型；每个 Bot 的模型仍只用于自己的
  run。
- 群成员新增 `role`，描述“这个 Bot 在本群负责什么”。它同时服务路由和 SOP，是让 Bot
  知道自己什么时候该出现的最小信息。
- SOP 不做可视化工作流引擎。`VISION.md` 明确排除了 visual workflow builder，所以 SOP
  是“版本化的流程提示词 + 极薄的有界决策树状态机”，每个节点仍然是一次普通 run，
  推进靠新增的 `complete_stage` 工具和一次事务更新。节点交接复用现有
  `handoffToGroupBot` 的消息和 run 创建逻辑，不新增 trigger，也不复制一套群消息写入。
- SOP 是 Space 级定义，可选绑定一个群：`Sop.groupId` 为 null 时可在任意群启动，
  非 null 时只在该群出现。运行实例 `SopRun` 始终绑定一个群。
- v1 不做自动条件判断。分支由完成节点或人工选择声明过的 `branchId`；需要确定性
  判断时，用一个“决策节点”表达，不引入表达式语言。
- 人工节点默认需要审批，不需要额外开关。
- 所有数据库变更都是 additive。新增表、可空列和带默认值的列，旧版本代码在迁移后继续
  工作。
- 本文第 11 节是在逐条核对现有发送、模型门禁、run 组装和 handoff 代码后写下的可行性
  复核，包含对初版设计的修正。

## 1. 现状：代码事实

设计必须先承认现有链路，否则很容易做出一个“看起来能路由、实际没有生效”的开关。

### 1.1 群消息如何唤醒 Bot

`apps/api/src/threads/thread-target.ts:316` 的 `groupSendTargets` 决定一次群发送唤醒谁：

- 消息里 `@` 了成员时，只唤醒被点名的成员。
- 没有点名、但回复的是某个成员的消息时，只唤醒那个成员。
- 其余情况调用 `resolveGroupTargetBotIds`
  （`packages/core/src/composer/group-mentions.ts:205`），返回**全部成员**，并把
  `namesNobody` 设为 `true`。

创建 run 时，`namesNobody` 写入 `Run.groupReplyOptional`
（`apps/api/src/threads/thread-target.ts:1067`）。这个字段是当前“成员可以沉默”的唯一
开关。

### 1.2 沉默是怎么实现的

- `packages/adapters/src/runs/assembly/run-assembly-history.ts:184` 把
  `Run.groupReplyOptional` 读进 turn context。
- `packages/adapters/src/runs/turn/run-model-turn.ts:214` 在
  `groupReplyOptional` 为真时，把 `GROUP_UNADDRESSED_REPLY_GUIDANCE`
  （`packages/adapters/src/runs/assembly/run-replies.prompt.ts:22`）追加到群提示词。
- 该提示词要求 Bot 在“不关我事”时只输出 `NO_RESPONSE`
  （`packages/adapters/src/runs/assembly/silent-reply.ts:4`），运行时会把它从最终回复里
  剥掉，于是不产生聊天气泡。
- `groupReplyOptional` 还会禁用 `handoff_to_bot`
  （`packages/adapters/src/runs/assembly/run-assembly-capabilities.ts:750`），因为消息已经
  发给所有人，再 handoff 只会重复一次。

### 1.3 现有缺口

- **成本**：一个 10 人群，一条普通消息会创建 10 个 run，每个都完整走一次模型和工具
  上下文。
- **重复回复**：成员并行决策，彼此看不到对方的回复，容易出现两个 Bot 同时回答。
- **没人回复**：提示词把“第一个人兜底”写成了约定，但这是模型判断，不是硬保证。
- **没有群内角色**：群成员只有 `botId`、`name`、`color`、`avatarSet`
  （`packages/contracts/src/spaces/groups.ts:6`），路由只能看 Bot 的全局 `description`，
  无法表达“你在这个群里负责什么”。
- **流程没有状态**：`handoff_to_bot` 是 Bot 临时的判断
  （`packages/adapters/src/tools/builtin-fleet.tool-definition.ts:434`），没有“走到哪个
  节点、谁负责、上一节点产出了什么”的持久状态。模型某次忘了交接，工作就断了。

## 2. 设计原则与边界

- **后端拥有编排**：谁说话、轮到谁、失败怎么恢复，都由服务端决定和持久化。前端只表达
  “这条消息发给群”或“启动这个 SOP”。
- **自然优先**：路由规则要像真人群聊，不能把所有消息都塞给第一个成员，也不能让成员
  用关键词硬匹配。自然语言判断交给模型，确定性规则只负责 `@`、回复和兜底。
- **一定有回复**：只要消息在问问题或要求做事，路由结果为空时必须由默认负责人回答。只有
  明确是闲聊或 FYI 时才允许全群沉默。
- **不做可视化工作流**：SOP 的编辑面是“缩进树 + 每个节点的指令、完成标准和声明分支”，
  不是节点画布。节点仍是一次普通 run，不新增通用 workflow 运行时。
- **Provider 中立**：路由复用群默认负责人已连接的模型，不新增厂商环境变量；SOP 是纯
  数据，不绑定任何模型或外部服务。
- **不轮询**：节点卡片通过现有的 `notifications.subscribe` 和 Space 变更信号刷新；超时
  用持久的 run-at job 做安全网，不做定时轮询。
- **最小 UI**：群设置只增加一个“发言方式”和每个成员的“职责”输入；SOP 只在群面板里
  出现一个“流程”入口，不增加到常驻 chrome。

## 3. 能力一：群聊发言路由

### 3.1 目标行为

用户在群里发一条消息，系统按以下顺序决定谁回复：

1. **点名**：`@成员` 或 `@everyone` 直接命中，不经过路由模型。
2. **回复**：回复某个 Bot 的消息时，只让那个 Bot 回复。
3. **智能路由**：没有点名时，路由模型根据成员职责、Bot 描述和最近对话，选出最相关
   的成员；数量上限来自 `policy.maxResponders`。
4. **协调兜底**：消息在问问题或要求做事，但路由没有选出任何人时，唤醒
   `coordinatorBotId`，并要求它必须回复。
5. **允许沉默**：消息是纯闲聊、感谢或 FYI，路由可以返回空，消息只留在群里。

`participationMode` 控制这个顺序：

- `smart`：完整执行上面的 1 到 5。
- `mentions`：只执行 1 和 2；没有点名或回复时不唤醒任何人。适合消息量大、只需要
  “叫谁谁到”的群。
- `everyone`：保持当前行为，唤醒全部成员，每个成员自行决定是否沉默。用于兼容旧群。

### 3.2 路由契约

路由模型只做分类和选择，不做实际工作。输出是一个严格 JSON：

```ts
type GroupRoutingDecision = {
  /** 按相关度排序，最多 policy.maxResponders 个。空数组表示这次不需要谁回复。 */
  responders: Array<{ botId: string; reason: string }>;
  /** 消息是否在期待一个回复。用于空结果时的兜底判断。 */
  expectsReply: boolean;
};
```

约束：

- `botId` 必须属于当前群，服务端会过滤并校验；未知 id 直接丢弃。
- `responders` 最多 `policy.maxResponders` 个；上限来自共享契约，不在服务里写 3。
- `reason` 只用于审计和调试，不展示在聊天里。

### 3.3 数据模型

路由行为由共享契约 `GroupRoutingPolicy` 描述，不在服务里写死固定数量、固定窗口、
固定超时或“第一个成员”。

```prisma
model ChatGroup {
  /// "smart" | "mentions" | "everyone"
  participationMode   String  @default("everyone")
  /// smart 模式必填：没有更合适的成员时由它回答。
  coordinatorBotId    String?
  /// GroupRoutingPolicy 的覆盖值；null 表示使用共享默认。
  routingPolicy       Json?
}

model ChatGroupMember {
  /// 这个 Bot 在本群负责什么，一句话。路由和 SOP 都读它。
  role  String @default("")
}

model Message {
  /// 路由决策；null 表示没有路由（DM、点名、回复或 everyone）。
  routing Json?
}
```

以上只列出新增字段；`Message` 的其他字段按现有模型补齐。

```ts
export const GroupRoutingPolicySchema = z.object({
  maxResponders: z.number().int().min(1).max(GROUP_ROUTING_MAX_RESPONDERS),
  historyWindow: z.number().int().min(0).max(GROUP_ROUTING_MAX_HISTORY),
  timeoutMs: z.number().int().min(GROUP_ROUTING_MIN_TIMEOUT_MS).max(GROUP_ROUTING_MAX_TIMEOUT_MS),
  fallback: z.enum(["coordinator", "silence"]),
  guidance: z.string(),
});
```

迁移说明：

- `participationMode` 默认 `everyone`，已有群升级后行为不变。
- 默认值只存在于共享契约（`GROUP_ROUTING_DEFAULTS`），路由服务读取
  `resolveGroupRoutingPolicy(group)`，不写字面量。默认值由部署配置提供；需要 Space
  级覆盖时，把 `groupRouting` 加进现有 `SpaceSettingSchema` 的枚举，复用同一套
  settings scope。群行再覆盖一层。
- 创建群时显式写入解析后的 `participationMode`，不依赖数据库列默认值；已有群由迁移
  backfill 当前行为 `everyone`。
- `participationMode` 是常用开关；`routingPolicy` 是高级覆盖。两者合并成运行时策略。
- `coordinatorBotId` 在 `smart` 模式必填；没有默认负责人时 `smart` 不可启用，不会猜
  “第一个成员”。
- 迁移只 backfill 当前行为 `everyone`；新群模式由共享设置或创建流程显式写入，不按
  成员数写死。
- 新增列都不参与唯一约束，旧版本代码写入不受影响。
- 路由决策是消息的持久属性，写入 `Message.routing Json?`：
  `{ policy, intent, responders: [{ botId, reason }], expectsReply, fallback }`。
  `null` 表示没有路由决策（DM、点名、回复或 `everyone`）。一条消息一行，不会像
  `Run` 列那样在多个成员 run 上重复。
- 事件 payload 只带 `messageId`，保持 content-free；客户端收到信号后重读消息，拿到
  `routing`。事件表是 append-only 且可能被裁剪，不作为路由决策的持久来源。
- 读取 `Message.routing` 用 `readJsonColumn`；格式不合法时按 `null` 处理并报告一次，
  不猜一个决策。需要按路由结果筛选时，给 JSON 列建 GIN 索引。
- 读取 `routingPolicy` 用 `readJsonColumn`；格式不合法时降级到 `mentions` 并报告
  一次，不猜一个策略。

### 3.4 运行时流程

路由必须在写事务之外完成，模型调用不能占用数据库事务。现有函数是
`apps/api/src/threads/thread-target.ts` 的 `sendThreadMessage`，不是
`sendUserMessage`；`packages/db/src/threads/events.ts` 的 `sendUserMessage` 处理的是
单 Bot 线程，不负责群成员扇出。v1 只覆盖应用内的群发送路径。

1. `sendThreadMessage` 先执行现有的 `replayExistingSend`。命中 `clientNonce` 时直接
   返回已有消息，不调用路由。
2. `apps/api/src/routes/threads.ts` 的 `send` 包装层把一个
   `resolveGroupTargets` 回调传给 `sendThreadMessage`。回调在 replay 之后、写事务
   之前执行，拿到 `ThreadTarget` 里的成员快照。
3. 如果消息有 `@` 或回复目标，回调直接得到确定性结果，不调用模型。
4. 否则读取 `resolveGroupRoutingPolicy(group)`：
   - `mentions`：结果为空，消息照常写入，不创建 run。
   - `everyone`：结果为空列表加 `namesNobody = true`，走现有行为。
   - `smart`：要求 `coordinatorBotId` 存在；调用 `routeGroupMessage`，传入
     `policy.historyWindow` 条最近消息、`policy.timeoutMs` 超时、
     `policy.maxResponders` 上限、`policy.guidance` 和成员职责。
5. 路由结果为空时：
   - `expectsReply` 为真：必须有人回答。默认负责人可运行就选它；默认负责人
     不可用则 `smart` 配置无效，降级到 `mentions` 并在群里提示，不静默丢问题。
   - `expectsReply` 为假：按 `policy.fallback` 处理；`silence` 允许沉默，
     `coordinator` 选默认负责人。
6. 回调把选中的 `botId` 列表交给调用方做模型门禁（见 3.4.1），再带进事务。事务内
   重新锁定并校验成员仍在群里；如果成员已经变化，按 `policy.fallback` 处理。
7. 为选中的 Bot 创建 `Task` 和 `Run`，让 `groupReplyOptional = false`，因为路由已经
   决定它必须回复。路由决策写入 `Message.routing`，包含生效的 `policy` 快照。
8. 事务提交后 `wakeRun`，与现有发送路径一致。

并发与幂等：

- 同一个 `clientNonce` 的重试会命中现有消息，不会再次调用路由。
- 路由结果只保存在本次请求的局部变量里，`withTransactionRetry` 重试复用同一个结果，
  不重复调用模型。
- 成员在路由和提交之间被移出群时，事务内校验失败，按 `policy.fallback` 处理，不创建
  指向已移出成员的 run。
- 不按成员数推断模式：所有群读同一个共享默认，群可以覆盖；路由服务里没有“2 人走
  `everyone`、3 人走 `smart`”的分支。

#### 3.4.1 与现有模型门禁的耦合

现有 `apps/api/src/routes/threads.ts:153` 在 `sendThreadMessage` 之前调用
`botsRunOwnModels(deps, actor, sendTargetBotIds(target, input, replied))`，检查的是
“全部目标成员”。如果路由只选了一个成员，而另一个未选中的成员没有自己的模型，这个
门禁会错误地拒绝发送。

修正：把门禁放进 `resolveGroupTargets` 回调，用**路由后的** `botIds` 调用
`botsRunOwnModels`。`sendThreadMessage` 只负责 replay、调用回调和写事务，不再自己
计算群目标。`sendTargetBotIds` 保留给单 Bot 和其他调用方，语义不变。

这样既不需要把 `modelSetup` 搬进 `thread-target.ts`，也不会让路由结果和门禁各算一次。

### 3.5 路由提示词

新增 `packages/core/src/bots/group-routing.prompt.ts`，只放纯提示词构建和 JSON 解析。
复用 `packages/core/src/bots/bot-messages.prompt.ts` 的 roster 转义和长度预算，避免
成员描述里的换行或引号破坏结构。

输入：

```text
群名：<group name>
群级规则：<policy.guidance>
成员：
- <name> (id: <botId>) 职责：<role> 描述：<description>
最近消息（<policy.historyWindow> 条）：
[User]: ...
[<Bot name>]: ...
新消息：
[User]: ...
```

规则必须写清楚：

- 只选真正相关的成员，不要为了礼貌全部回答。
- 问问题或要求做事时，至少选一个；如果都不确定，选最接近的，或者留空让系统兜底。
- 纯闲聊、感谢、FYI 可以留空。
- 已经有人回答过的内容不要重复选择。
- 最多 `policy.maxResponders` 个；只有明确的多段任务才选多个，具体数量由策略决定，
  不在提示词里写死 1 或 3。
- 只输出 JSON，不要解释。

`policy.historyWindow`、`policy.maxResponders` 和 `policy.timeoutMs` 都是运行时值，
提示词构建时插值，不是固定字符串。

#### 3.5.1 选择算法

路由不是关键词匹配，而是一次“群调度”分类：

1. **确定性优先**：`@成员`、回复某个 Bot、`@everyone` 直接命中，不调用模型。
2. **候选过滤**：只保留当前群成员，且成员有可运行模型；默认负责人必须在候选里。
   如果默认负责人没有可运行模型，`smart` 配置无效，降级到 `mentions` 并报告，不猜
   其他成员。候选过滤复用 `botsRunOwnModels` 的底层 credential 查询，不新增供应商。
3. **一次模型调用**：system prompt 放群规则、成员职责、输出 schema；user 消息放
   最近 `policy.historyWindow` 条文本和新消息，超时 `policy.timeoutMs`。模型只做
   分类，不调用工具。
4. **结构化输出**：

```json
{
  "intent": "question | request | chatter | fyi | multi_part",
  "responders": [{ "botId": "bot_1", "reason": "负责后端 API 和限流" }],
  "expectsReply": true
}
```

5. **校验**：`botId` 必须在候选里；去重；按 `policy.maxResponders` 截断；未知 id
   直接丢弃。
6. **兜底**：`responders` 为空且 `expectsReply` 为真时，必须有人回答：默认负责人
   可运行就选它；默认负责人不可用则 `smart` 配置无效，降级到 `mentions` 并提示，
   不静默丢问题。`responders` 为空且 `expectsReply` 为假时，按 `policy.fallback`
   处理（`silence` 允许沉默，`coordinator` 选默认负责人）。模型失败、超时或 JSON
   解析失败时，如果 `expectsReply` 未知，默认按 `coordinator` 处理，避免问题无人
   回答。
7. **创建 run**：只为最终选中的 Bot 创建 `Task` 和 `Run`；如果它已有活跃 run，就把
   消息作为 steering，不再新建。`Message.routing` 记录生效的 `policy` 快照、`intent`、
   `responders`、`expectsReply` 和 `fallback`。

#### 3.5.2 一个具体例子

群成员：

```text
- Atlas (id: bot_1) 职责：后端 API、限流、数据库
- Pixel (id: bot_2) 职责：前端交互、设计稿
- Sage (id: bot_3) 职责：产品需求、排期
协调：Atlas
```

新消息：`这个 API 限流怎么处理？QPS 一上来就 429。`

模型输出：

```json
{
  "intent": "question",
  "responders": [{ "botId": "bot_1", "reason": "负责后端 API 和限流" }],
  "expectsReply": true
}
```

系统只为 `bot_1` 创建 1 个 run。`bot_2` 和 `bot_3` 不运行，不会出现“所有 Bot 都
自动回复”。这里只跑 1 个，是因为该群的策略 `maxResponders` 是 1，不是代码写死。

如果消息是 `今天先这样，辛苦了`，输出是：

```json
{ "intent": "chatter", "responders": [], "expectsReply": false }
```

系统只把消息写进群，不创建 run。

如果消息是 `@Pixel 这个按钮间距不对，@Atlas 顺便看下限流`，确定性规则直接命中
`Pixel` 和 `Atlas`，不调用路由模型。

路由后的回复提示词与 `everyone` 不同：

- `everyone` 模式继续使用现有的 `GROUP_UNADDRESSED_REPLY_GUIDANCE`，每个成员自行判断。
- `smart`、`fallback`、点名和回复选中的成员都把 `groupReplyOptional` 设为 `false`，
  群上下文改用 `GROUP_OWNED_REPLY_GUIDANCE`：说明“这条消息是发给你的，直接给出
  结果”，不要输出 `NO_RESPONSE`。这样点名、回复和路由三种情况都适用，不会把
  “routed”误写成所有场景。
- `renderGroupMembersContext` 增加 `ownsMessage` 参数，在 `groupReplyOptional=false`
  时渲染“你是这条消息的负责人”，而不是“自行判断是否沉默”。这样不会同时出现两条
  互相矛盾的指示。
- 路由理由只写 `Message.routing`，供审计和调试，不进入 system prompt；原因是它每次请求
  都不同，会破坏缓存前缀。

模型选择：

- 路由模型就是 `coordinatorBotId` 对应的 Bot 已配置的模型；不新增“路由模型”设置。
- 没有默认负责人，或它没有可运行模型时，`smart` 配置无效，降级到 `mentions` 并报告
  一次。不会猜“第一个成员”，也不会偷偷换一个成员的模型。
- 备用模型由现有 `effectiveModelRole` 的 backups 提供；路由服务不写“依次尝试其他
  成员”的成员顺序。
- 路由调用使用现有 `deps.executor.resolveModel` 和 runtime 调用方式，参考
  `apps/api/src/meetings/meeting-answers.ts` 的一次性模型调用。不新增环境变量。
- 路由输入在发送前用 Space 的 secret set 脱敏；路由调用没有 run，用量用
  `operationId: messageId`、`runId: null` 记录，避免伪造一个 run。

成本与延迟：

- 一个群消息最多一次路由调用加 K 次 run；K 由 `policy.maxResponders` 决定，不在
  服务里写 1 或 3。
- 历史条数由 `policy.historyWindow` 决定，超出截断。
- 超时由 `policy.timeoutMs` 决定；超时按 `policy.fallback` 处理，不让用户等模型。
- 用量归类走共享 `UsageOperationKind`；v1 复用 `retrieval`，需要单独区分时再加
  `routing` 枚举值，不在路由服务里写字符串。

### 3.6 关键改动点

- `packages/contracts/src/spaces/groups.ts`：`GroupMemberSchema` 加 `role`；
  `GroupSchema` 加 `participationMode`、`coordinatorBotId`、`routingPolicy`。
- `packages/contracts/src/spaces/group-routing.ts`：新增
  `GroupRoutingPolicySchema`、`GROUP_ROUTING_DEFAULTS` 和上下限常量。
- `packages/contracts/src/spaces/spaces-rpc.ts`：群创建和更新输入接受新字段。
- `packages/db/prisma/schema.prisma`：`ChatGroup` 加 `routingPolicy Json?`，
  `ChatGroupMember` 加 `role`。
- `packages/db/src/spaces/groups.ts`：创建、更新、映射新字段。
- `apps/api/src/routes/bots.ts`：`groups.create` 和 `groups.update` 传递新字段。
- `packages/core/src/bots/group-routing.policy.ts`：`resolveGroupRoutingPolicy`，
  用 `readJsonColumn` 合并共享默认和群覆盖；非法策略降级到 `mentions`。
- `apps/api/src/threads/thread-target.ts`：`sendThreadMessage` 新增
  `resolveGroupTargets` 回调；`groupSendTargets` 改为接受预路由结果；路由决策写进
  `Message.routing`；`resolveThreadTarget` 和
  `lockAndLoadGroupMembers` 的成员映射带上 `role`。
- `packages/contracts/src/threads/thread-message.ts`：`ThreadMessageSchema` 加可选
  `routing`，客户端重读消息时能拿到决策。
- `apps/api/src/threads/thread-message-pages.ts` 和
  `packages/db/src/threads/messages.ts`：消息分页和快照 select `routing`；
  `createThreadMessageInTransaction` 接受可选的 `routing`，与 run 创建在同一事务写入。
- 路由输入在发送前用 composition root 注入的 `redactionSecrets`（与 run 相同）脱敏；
  `reason` 是模型生成的不可信文本，前端展示时必须转义。
- `packages/core/src/bots/group-routing.prompt.ts`：新增路由提示词和解析。
- `apps/api/src/threads/group-routing.ts`：新增路由服务，负责模型调用、校验和兜底。
- `packages/adapters/src/runs/assembly/run-replies.prompt.ts`：新增
  `GROUP_OWNED_REPLY_GUIDANCE`。
- `packages/adapters/src/runs/turn/run-model-turn.ts`：根据 `groupReplyOptional` 选择
  回复指导。
- `packages/adapters/src/bots/group-handoff.ts:261`：`loadGroupContext` 渲染成员 `role`。
- `packages/core/src/bots/bot-messages.prompt.ts:77`：`renderGroupMembersContext` 加入
  `role` 和 `ownsMessage`，并保留“不重复已报告内容”的现有约束。
- `apps/web/src/pages/space/GroupPanel.tsx` 和
  `apps/mobile/app/group-settings.tsx`：高级区编辑 `maxResponders`、
  `historyWindow`、`timeoutMs`、`fallback` 和 `guidance`；默认值来自共享契约。

注意：`apps/api/src/routes/threads.ts:153` 的 `sendTargetBotIds` 仍用于单 Bot 和
其他调用方，保持确定性语义（点名、回复、全部）。群发送的模型门禁改到
`resolveGroupTargets` 回调里执行，只检查路由后的成员，见 3.4.1。

### 3.7 测试与评测

- `group-routing.policy.test.ts`：null 使用共享默认；群覆盖生效；非法 JSON 降级到
  `mentions` 并报告；`smart` 缺默认负责人时不可启用。
- `group-routing.prompt.test.ts`：roster 转义、长度预算、JSON 解析、未知 bot 过滤、
  按 `policy.maxResponders` 截断、`policy.historyWindow` 截断。
- `group-routing.test.ts`：点名、回复、`mentions`、`everyone`、`smart` 空结果按
  `policy.fallback` 处理、路由失败/超时、成员变化、默认负责人不可运行。
- `thread-target.test.ts`：只有选中的成员创建 run；选中成员 `groupReplyOptional` 为
  false；未选中成员没有 run。
- 路由提示词属于模型可见文本，按仓库约定跑一次
  `pnpm test:evals:compare <baseline.json> <candidate.json>`，记录改动前后的路由准确率。
  评测至少覆盖：明确角色问题、开放问题、闲聊、已经有人回答、多段任务。
- 使用现有 `scripted-runtime` 做离线确定性测试，不依赖真实模型。

## 4. 能力二：SOP 树形编排

### 4.1 边界：树形，但不做通用工作流引擎

`VISION.md` 明确写着“Routines remain scheduled prompts rather than becoming a visual
workflow language”，并把 visual workflow builder 列为非目标。产品决定 SOP 使用
**树形**，因此这里把它限定为**有界决策树**：

- 每个节点是一个普通 prompt 节点，有名称、负责人、指令和完成标准。
- 分支只表达“这个节点完成后走哪个子节点”，由声明式的 `when` 文本和 `next` id
  组成，没有表达式语言、没有循环、没有任意脚本。
- 每个节点仍然是一次普通 run，读的是普通 prompt。
- 编辑面是缩进树或嵌套列表，不是节点画布；没有拖拽连线。
- 系统持久化“当前节点”和“已走路径”，不做通用 workflow 引擎。

这样既满足树形分支，也不需要引入一个新的运行时。这个产品决定比 `VISION.md` 原来
的“线性 routine”更宽；如果评审认为已经越过边界，应同时更新 `VISION.md`，而不是
让实现和愿景各说一套。

### 4.2 概念

- **SOP**：Space 级的流程定义，可以绑定到一个群。它是一棵有根、无环的决策树。
- **节点**：一个阶段节点，负责人是群成员或 `human`。节点可以有 0 到 N 个分支。
- **SopRun**：一条 SOP 的一次执行，绑定群和 thread，记录当前节点、已走路径和状态。
- **SopStepRun**：一次节点执行，绑定 `SopRun`、节点 id、负责人 Bot 和实际 `Run`。
- **分支**：节点完成后选择的子节点，带一段 `when` 条件文本。Bot 完成时选择分支；
  人工节点由用户批准时选择分支。
- **人工节点**：负责人是 `human` 的节点，默认就是审批门，进入 `waiting_human`，
  由用户在群里批准或退回。

SOP 只在群里运行，因为跨 Bot 的节点交接需要群作为共享会话。单 Bot 的顺序工作继续用
routine 或 skill，不额外引入 SOP。

### 4.3 数据模型

```prisma
model Sop {
  id              String   @id @default(cuid())
  spaceId         String
  space           Space    @relation(fields: [spaceId], references: [id], onDelete: Cascade)
  /// 绑定的群；null 表示 Space 级定义，可在任意群启动。
  groupId         String?
  group           ChatGroup? @relation(fields: [groupId], references: [id], onDelete: SetNull)
  name            String
  description     String   @default("")
  /// SopDefinition，读取时必须过 readJsonColumn。
  definition      Json
  /// 每次编辑加一；v1 不单独存版本历史。
  version         Int      @default(1)
  status          String   @default("draft") // draft | published | archived
  createdByUserId String
  createdAt       DateTime @default(now())
  updatedAt       DateTime @updatedAt
  runs            SopRun[]

  @@index([spaceId, groupId, status])
  @@map("sops")
}

model SopRun {
  id            String   @id @default(cuid())
  sopId         String
  sop           Sop      @relation(fields: [sopId], references: [id], onDelete: Cascade)
  spaceId       String
  groupId       String
  group         ChatGroup @relation(fields: [groupId], references: [id], onDelete: Cascade)
  threadId      String
  thread        Thread   @relation(fields: [threadId], references: [id], onDelete: Cascade)
  userId        String
  user          User     @relation(fields: [userId], references: [id], onDelete: Cascade)
  status        String   @default("running") // running | waiting_human | completed | cancelled | failed
  currentStepId String?
  /// 启动时的 SOP 定义快照；运行中的编辑不影响这次执行。
  definition    Json
  /// 已走过的节点 id，按顺序；用于审计和节点卡片。
  path          Json     @default("[]")
  /// 运行期上下文：用户原始需求、已完成节点的摘要和产出。
  context       Json     @default("{}")
  startedAt     DateTime @default(now())
  completedAt   DateTime?
  steps         SopStepRun[]

  @@index([threadId, status])
  @@index([spaceId, status])
  @@map("sop_runs")
}

model SopStepRun {
  id          String   @id @default(cuid())
  sopRunId    String
  sopRun      SopRun   @relation(fields: [sopRunId], references: [id], onDelete: Cascade)
  stepId      String
  /// 离开这个节点时选择的分支 id；终结点为 null。
  branchId    String?
  botId       String?
  bot         Bot?     @relation(fields: [botId], references: [id], onDelete: SetNull)
  /// 这一节点当前使用的 run；重试时更新为新 run，旧 run 通过 retryOfRunId 保留。
  runId       String?  @unique
  run         Run?     @relation(fields: [runId], references: [id], onDelete: SetNull)
  status      String   @default("pending") // pending | running | waiting_human | completed | rejected | needs_review | timed_out
  input       Json     @default("{}")
  output      Json     @default("{}")
  startedAt   DateTime?
  completedAt DateTime?

  @@unique([sopRunId, stepId])
  @@index([botId, status])
  @@map("sop_step_runs")
}
```

以上只列出新增字段；Prisma 的反向关系字段（`Space.sops`、`ChatGroup.sops`、
`ChatGroup.sopRuns`、`Thread.sopRuns`、`User.sopRuns`、`Bot.sopStepRuns`、
`Run.sopStepRun` 等）按仓库现有命名补齐。`SopStepRun.runId` 是唯一的 run 关联，
不再在 `Run` 上镜像一列，避免两个列指向同一关系后彼此不一致。

v1 不引入 `SopVersion` 草稿/发布表。`Sop.version` 每次编辑加一，定义直接覆盖；
需要审计或回滚时再加版本表，不提前引入。

`SopRun.definition` 是启动时的快照。编辑 `Sop.definition` 只影响之后启动的 run；
已经在跑的 `SopRun` 继续用快照，不会因为节点被删而卡住。

读取 JSON 列时使用 `readJsonColumn`，不要直接 `as`：

- `Sop.definition` 用 `"reject"`，定义损坏时这条 SOP 不可启动，而不是猜一个流程。
- `SopRun.context` 和 `SopStepRun.input/output` 用 `"reject"`，节点状态不可猜。
- 读取失败的 run 单独报告，不影响同一 Space 的其他 SOP。

### 4.4 定义 Schema

契约放在 `packages/contracts/src/sops/`，用 Zod 校验，版本化：

```ts
const SopBranchSchema = z.object({
  id: z.string().min(1),
  when: z.string().min(1), // 什么情况下走这条分支
  next: z.string().min(1), // 子节点 id
});

const SopNodeSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(80),
  ownerBotId: z.string().min(1), // 群成员 id 或 "human"
  instruction: z.string().min(1), // 本节点要做什么
  doneWhen: z.string().min(1), // 什么算完成
  artifacts: z.array(z.string()).default([]), // 需要留下的产出
  branches: z.array(SopBranchSchema).default([]),
});

export const SopDefinitionSchema = z.object({
  start: z.string(),
  nodes: z.array(SopNodeSchema).min(1),
});
```

校验规则：

- `start` 必须指向存在的节点。
- 节点 id 唯一；同一节点内的分支 id 唯一。
- 每条分支的 `next` 必须指向存在的节点。
- 每个节点最多一个父节点，整棵图无环，保证是树而不是任意图。
- 负责人必须是群成员，或是 `human`。
- 启动时重新校验每个节点的负责人仍是群成员且有可运行模型；不是就拒绝启动并指出
  节点。负责人的 Bot 被归档或移出群后，正在等待该节点的 `SopRun` 进入
  `waiting_human`，不静默跳过。
- 人工节点默认就是审批门，不需要额外的 `requiresApproval` 字段。
- 编辑 `definition` 时只把 `version` 加一；v1 不写版本历史表。
- 分支只能从当前节点声明的 `branches` 里选，不能跳到任意节点，避免变成通用工作流。
- v1 不做自动条件判断；分支由完成节点或人工选择声明过的 `branchId`。
- 节点数、分支数和深度由共享契约的上下限约束，不在校验函数里写死具体数字，避免
  一条 SOP 无限大。

### 4.5 节点提示词

每个节点的 `Task.prompt` 由系统生成，包含：

```text
你在执行 SOP「<name>」的节点：<node name>。

用户的原始需求：
<SopRun.context.request>

已经走过的节点：
- <node name>（<bot name>）：<summary>
  <artifacts>

本节点你要做的事：
<instruction>

完成标准：
<doneWhen>

完成后调用 complete_stage，传入摘要、产出和 branchId。branchId 必须是下面之一：
- <branch when> → <next node name>

如果没有分支，省略 branchId，表示流程结束。不要自己跳到未声明的节点，
也不要重复前面节点已经完成的工作。
```

这样每个 Bot 打开就知道三件事：用户要什么、已经走到哪个节点、自己这一节点要交什么
以及完成后可以走哪条分支。

实现上不新建一套节点消息格式。`complete_stage` 复用
`packages/adapters/src/bots/group-handoff.ts` 的 `handoff` 消息块和
`Task`/`Run` 创建逻辑，把节点说明作为交接消息发到群里。下一节点的 run 以
`trigger: "follow_up"` 启动，正好是现有语义：读群历史、必须回复、属于当前对话。
用户原始需求本来就在 thread 历史里，节点 prompt 不需要重复整段原文。

`complete_stage` 生成两段文本：一段简短的可见交接消息，一段 4.5 模板的完整模型
prompt。`handoffToGroupBotInTransaction` 增加可选 `prompt`，`Task.prompt` 用它，
消息块只用可见文本。完整 prompt 同时写进 `SopStepRun.input`，便于审计。这样群里
不会出现一大段上下文，模型仍然拿到完整信息。

### 4.6 推进工具 `complete_stage`

新增 `packages/adapters/src/tools/sop.tool-definition.ts` 和
`packages/adapters/src/runs/tools/run-tools-sop.ts`，遵循仓库现有工具拆分：

```ts
{
  name: "complete_stage",
  description:
    "Report this SOP node as done, with a summary, artifacts and the branch that matches the outcome.",
  inputSchema: {
    type: "object",
    properties: {
      summary: { type: "string" },
      artifacts: { type: "array", items: { type: "string" } },
      branchId: {
        type: "string",
        description: "Declared branch id to follow. Omit only when this node has no branches.",
      },
    },
    required: ["summary"],
  },
}
```

执行流程：

1. 按 `run.id` 查 `SopStepRun`（`runId` 唯一），校验它属于当前 Space、群和用户，
   且 `SopStepRun.status = "running"`。
2. 在一个事务里锁定 `SopRun` 行，写入 `SopStepRun.output`，把 `SopStepRun.status`
   改为 `completed`。
3. 解析分支：
   - 当前节点没有分支：`SopRun.status = "completed"`，在群里发一张完成卡片。
   - 当前节点有分支但 `branchId` 缺失或不在声明的 `branches` 里：返回错误，不推进。
   - 分支的 `next` 节点负责人是 `human`：把 `SopRun.currentStepId` 指向该节点，
     `SopRun.status = "waiting_human"`，创建 `SopStepRun`（`status = "waiting_human"`），
     发一张审批卡片。
   - 否则：调用从 `handoffToGroupBot` 提取的
     `handoffToGroupBotInTransaction(tx, ...)`，在同一个事务里创建可见交接消息、
     模型 prompt、下一个 `Task` 和 `Run`，把 `SopRun.currentStepId` 指向 `next`，
     把 `next` 追加到 `SopRun.path`，把 `branchId` 写到当前
     `SopStepRun.branchId`。提交后 `wakeRun`。
4. 幂等：同一个 `SopStepRun` 只能完成一次；重复调用返回已完成的结果，不重复创建
   run。并发完成由 `SopRun` 行锁和 `SopStepRun.status` 条件更新保证。
5. 事务提交后发布 Space 变更信号，群里的节点卡片通过现有订阅刷新。

分支只能从当前节点声明的 `branches` 里选，不能跳到任意节点。这样树是有界的，不会
变成通用工作流。

`handoffToGroupBot` 目前拒绝“交给自己”。树允许同一个 Bot 负责父子节点，因此
`handoffToGroupBotInTransaction` 需要加一个 `allowSelf` 选项，只有 SOP 节点推进传
`true`；普通 `handoff_to_bot` 仍然拒绝自交接。这样树的形状不被负责人限制。

`handoffToGroupBot` 的 `BOT_MESSAGE_MAX_HOPS` 仍是阶段深度的硬上限；树的深度必须
低于它。超过时拒绝推进并让 `SopRun` 进入 `waiting_human`，不要静默截断。

如果模型在 run 结束前没有调用 `complete_stage`，不能静默推进。run 完成时把
`SopStepRun.status` 标为 `needs_review`，`SopRun` 进入 `waiting_human`，群里显示
“节点结束但没有报告完成”，让用户选择接受、重试或退回。这样不会因为模型漏调用工具
而把半成品当成下一节点的输入。

工具选择：

- 在 `selectBuiltinToolsForRun` 的 options 里加 `sopStage: boolean`，由 run assembly
  按 `runId` 查一次 `SopStepRun`（唯一索引）得到。
- 只有 `sopStage` 为真的 run 才提供 `complete_stage`。
- SOP 节点 run 不提供 `handoff_to_bot`，避免模型绕过流程状态机。
- 节点 run 可以正常使用 `message_user`、文件和 computer 工具。

### 4.7 人工节点与审批

产品决定：**人工节点默认需要审批**，不需要额外的开关。

- 负责人是 `human` 的节点就是审批门。群里显示一张卡片：节点名、说明、完成标准、
  可选分支（例如“通过”“退回”）。
- 批准时必须选择当前节点声明的一条分支；服务端校验 `branchId` 后写入
  `SopStepRun.branchId`，再推进到 `next`。
- 如果人工节点没有分支，批准即完成 SOP，不需要选择分支。
- 阶段 run 始终使用 `SopRun.userId`（启动者）的账号；审批人只推进流程，不改变执行
  身份。只有能代表启动者的群成员才应审批；服务端校验审批人是群成员，且 `SopRun`
  属于当前 Space。
- 编辑 SOP 需要 Space 写权限；启动需要群成员；批准/退回需要群成员且能代表
  `SopRun.userId`。归档/删除 SOP 不删除历史 `SopRun`。
- 人工审批沿用现有 approval mode；群成员默认可以批准，所有者可以把审批限制到
  自己或指定列表。
- 退回时写入 `SopStepRun.status = "rejected"` 和退回意见，从 `SopRun.path` 弹出
  被退回的节点，把 `SopRun.currentStepId` 指回父节点。退回不新增 `SopStepRun` 行：
  复用父节点行，把 `status` 改回 `running`，创建新的 `Run`（`retryOfRunId` 指向旧
  run），更新 `SopStepRun.runId`；父节点是人工节点时回到 `waiting_human`，不创建
  Bot run。
- 批准和退回都是幂等的：重复点击只生效一次。
- 审批卡片只负责流程推进；需要敏感授权的工具仍走现有 approval 机制，不复用 SOP
  卡片。
- 人工节点不会创建 Bot run，只有在批准并进入下一个 Bot 节点时才创建。
- 启动时如果 `start` 是人工节点，直接进入 `waiting_human`，不创建 run。

`SopStepRun.status` 的合法迁移：

| 从              | 到             | 触发                              |
| --------------- | -------------- | --------------------------------- |
| `pending`       | `running`      | 创建 run                          |
| `running`       | `completed`    | `complete_stage`                  |
| `running`       | `needs_review` | run 结束但没调用 `complete_stage` |
| `running`       | `timed_out`    | 节点超时                          |
| `running`       | `cancelled`    | 用户取消 SOP                      |
| `needs_review`  | `completed`    | 用户接受最终回复                  |
| `needs_review`  | `running`      | 用户重试，创建新 run              |
| `waiting_human` | `completed`    | 人工批准                          |
| `waiting_human` | `rejected`     | 人工退回                          |
| `rejected`      | `running`      | 父节点重跑                        |
| `timed_out`     | `running`      | 用户重试                          |

启动和人工批准都没有“正在运行的 source run”可以作为 handoff 源。两者复用同一个
`createStageRunInTransaction` 底层函数：它只依赖 `spaceId/groupId/threadId/userId`，
创建可见消息、`Task`、`Run` 和事件；`handoffToGroupBotInTransaction` 在 source run
存在时也复用它。这样不需要为了复用 handoff 而伪造一个 run。

### 4.8 超时、失败与恢复

- 每个节点有可选的 `timeoutSeconds`，默认取部署级上限。到期用持久 job 的 run-at
  触发，不做轮询。
- 超时后按 `SopRun.status = "waiting_human"` 处理，群里提示“节点超时，需要你决定”，
  由用户选择重试、跳过或取消。
- 节点 run 失败时保留 `SopStepRun` 和错误，`SopRun` 进入 `waiting_human`，不自动
  跳到下一节点。
- 重试沿用现有 run 重试机制；`SopStepRun` 的唯一约束保证不会重复创建同一节点。
- 进程崩溃时，`SopRun` 的当前节点和 `SopStepRun` 状态已经提交，恢复后从数据库继续。
- 取消 SOP 会取消当前活跃 run，把所有未完成的 `SopStepRun` 标为 `cancelled`，
  `SopRun.status = cancelled`。
- 归档 SOP 只阻止新启动，不取消正在运行的 `SopRun`；删除 SOP 保留历史 `SopRun`
  和快照。

### 4.9 与 Routine、handoff 的关系

- **Routine**：可以触发一个 SOP，例如“每天 9 点启动周报 SOP”。但 SOP 本身不是
  routine，也不把 routine 变成 workflow 语言。
- **handoff_to_bot**：仍然是 Bot 临时的判断，适合没有预定义流程的协作。SOP 节点 run
  不提供这个工具，节点推进只由 `complete_stage` 和系统负责。
- **Skill**：SOP 是一棵有界决策树，描述“谁在什么时候做什么、下一步走哪条分支”；
  skill 描述“这类工作怎么做”。一个节点可以引用 skill，但 skill 不拥有流程状态。

### 4.10 关键改动点

- `packages/db/prisma/schema.prisma`：新增 `Sop`、`SopRun`、`SopStepRun`；
  `SopStepRun.runId` 是唯一的 run 关联，不新增 `Run` 列。
- `packages/contracts/src/sops/`：定义 Schema、RPC 输入输出、节点状态。
- `packages/core/src/sops/`：树校验（唯一 id、单父、无环、分支存在）、节点 prompt
  构建、状态机纯函数、分支解析。
- `packages/adapters/src/tools/sop.tool-definition.ts`：`complete_stage` 定义。
- `packages/adapters/src/runs/tools/run-tools-sop.ts`：`complete_stage` 执行和
  `branchId` 校验。
- `packages/adapters/src/runs/tools/run-tool-selection.ts`：options 加
  `sopStage`，只在 SOP 节点 run 提供 `complete_stage`，并移除 `handoff_to_bot`。
- `packages/adapters/src/runs/lifecycle/run-complete.ts`：SOP 节点 run 结束时检查
  `SopStepRun.status`，未调用 `complete_stage` 则标 `needs_review`，让 `SopRun`
  进入 `waiting_human`。
- `packages/adapters/src/bots/group-handoff.ts`：提取
  `handoffToGroupBotInTransaction(tx, ...)`，公开函数复用同一实现；SOP 节点推进
  在同一事务里调用它，并加 `allowSelf` 和可选 `prompt` 选项（只有 SOP 节点推进
  传 `allowSelf: true`）。再提取 `createStageRunInTransaction`，供启动和人工批准
  在没有 source run 时复用。
- 不新增 `sop` trigger：节点 run 复用 `follow_up`（handoff 创建）和 `user`
  （第一个节点的直接 run）。两者的 `isConversationalRun`、`runAllowsSilentEmpty`、
  `runPromotesMidTurnNarration`、`runReadsThreadHistory` 和
  `UNATTENDED_TRIGGERS` 语义都符合节点 run，避免 40 个文件的 trigger 审计。
- `apps/api/src/routes/`：SOP 的创建、编辑、发布、归档、启动、批准、退回、取消。
- `apps/api/src/sops/`：树形启动和推进服务，负责事务、分支选择、run 创建和
  `wakeRun`。
- `apps/api/src/threads/thread-target.ts`：群发送时识别“这条消息启动了某个 SOP”，
  把消息作为 `SopRun.context.request`。

### 4.11 测试

- `packages/core/src/sops/definition.test.ts`：树校验、start 存在、节点/分支 id 唯一、
  单父、无环、分支 `next` 存在、负责人是成员、版本递增、拒绝损坏的 JSON。
- `packages/core/src/sops/state-machine.test.ts`：分支选择、完成、退回、取消、超时、
  叶节点、人工审批、重复完成幂等。
- `apps/api/src/sops/sop-run.postgres.test.ts`：节点推进的事务、锁顺序、并发重复完成、
  创建下一节点 run、`wakeRun` 只调用一次。
- `packages/adapters/src/runs/tools/run-tools-sop.test.ts`：只有 SOP 节点 run 提供
  `complete_stage`，重复调用不重复创建 run。
- 群卡片通过现有 thread events 测试覆盖，不新增轮询。

## 5. 共同基础：群内角色

`ChatGroupMember.role` 是这次两个能力的共同基础：

- 路由模型用它判断“这个问题该找谁”。
- 群提示词用它告诉每个 Bot“你在这个群负责什么”。
- SOP 编辑器用它提示可选的负责人。
- 它是群内角色，不改变 Bot 的全局 `description`；同一个 Bot 可以在不同群承担不同职责。

渲染时继续使用 `escapePromptData` 和现有 roster 长度预算，避免成员填写的文本破坏
prompt 结构。

`formatBotRosterLines` 目前服务队友目录，不能默认带群职责。新增
`formatGroupMemberLines`（或给 `BotAddress` 加可选 `role`，只在群上下文渲染），
让路由提示词和群上下文共享同一套转义和预算，同时不改变队友目录的输出。

## 6. 多端 UI

保持最小，不新增常驻 chrome。

### 6.1 群设置

- Web：`apps/web/src/pages/space/GroupPanel.tsx` 的 Settings 页增加“发言方式”三选一，
  以及每个成员的“职责”输入。
- 移动端：`apps/mobile/app/group-settings.tsx` 增加同样的设置，使用原生 picker 和表单。
- 文案只解释控制项本身，不写长篇说明。例如：
  - 发言方式：`Smart`、`Only when mentioned`、`Everyone`
  - 默认负责人：`Default owner`
  - 职责：`What this bot handles in this group`
- 默认值来自共享 `GroupRoutingPolicy`；已有群迁移 backfill 当前 `everyone`，新群由
  共享设置或创建流程显式写入。`smart` 需要先选默认负责人，否则禁用并提示。
- 高级区可以覆盖 `maxResponders`、`historyWindow`、`timeoutMs`、`fallback` 和
  `guidance`；不把这些数字写死在页面或服务里。

### 6.2 SOP

- SOP 定义在 Space 设置里维护，可选绑定一个群。
- 群面板增加一个“流程”入口，列出该群专属和 Space 级可用的 SOP。
- 编辑器是**缩进树**：添加节点、选择负责人、填写指令和完成标准、添加子分支
  （`when` + `next`）、上移/下移/删除。
- 没有画布、没有连线、没有表达式编辑器。
- 运行中的 SOP 在群里显示一张节点卡片：`Research → Writer`，包含当前
  负责人、状态和人工节点的批准/退回按钮。
- 卡片不重复展示已有聊天内容，只显示推进所需的信息。

### 6.3 可访问性

- 每个控制项有可读名称，例如 `Participation mode`、`Coordinator`、`Stage owner`。
- 节点卡片的状态变化通过 `aria-live` 或原生屏幕阅读器公告，不依赖颜色。
- 按钮和选择器复用 `packages/ui-web` 和移动端原生控件，不手写新的下拉或高度。

## 7. 迁移与兼容

- 所有 schema 变更都是 additive：新增表、可空列和带默认值的列。
- `ChatGroup.participationMode` 默认 `everyone`，已有群行为不变。
- `ChatGroup.routingPolicy` 可空，null 使用共享默认。
- `ChatGroupMember.role` 默认空字符串，旧客户端读写不受影响。
- `SopStepRun.runId` 可空；路由决策写入 `Message.routing` 可空 JSON 列。
- 旧版本 API 在迁移后继续工作：它不写新列，新列使用默认值。
- 新版本代码在旧数据上工作：`participationMode = "everyone"` 时走现有路径；
  没有 SOP 时 `complete_stage` 不可用。
- 不删除或重命名现有列，不需要 `-- deferred` 迁移。

## 8. 分阶段实施

每个阶段是一个独立 PR，遵循“一个 PR 一个功能”。

### Phase 0：群内角色

- `ChatGroupMember.role` 和群设置输入。
- `renderGroupMembersContext` 渲染 `role`。
- 这一步单独就能让现有“各自决定”变聪明，不改变唤醒逻辑。

### Phase 1：发言路由

- 路由契约、提示词、服务、兜底。
- `GroupRoutingPolicySchema`、`participationMode`、`coordinatorBotId`、
  `routingPolicy`。
- 路由决策写 `Message.routing`，供审计。
- 路由 eval 和确定性测试。

### Phase 2：SOP 定义与运行时

- `Sop`、`SopRun`、`SopStepRun`，含 `SopRun.path` 和 `SopStepRun.branchId`。
- 树形定义 schema、单父/无环校验、节点状态机、`complete_stage` 的分支选择。
- 启动、人工审批、退回、取消、超时。
- 事务和并发测试。

### Phase 3：多端 UI

- 群设置的发言方式、默认负责人、高级策略和成员职责。
- SOP 列表、树形节点编辑器、节点卡片。
- 通过 `ux-declutter` 检查和截图。

### Phase 4：观测与恢复

- 路由和节点推进的日志、用量、审计。
- 崩溃恢复、超时重试、失败升级。
- 文档和迁移说明。

## 9. 验收标准

### 9.1 发言路由

- 在一个配置了 `smart` 的群里，用户问一个明确属于某个 Bot 职责的问题，只有那个 Bot
  创建 run。
- 用户问一个没有明确归属的问题，默认负责人必须回答，不会出现无人回复。
- 用户发一条纯 FYI，`smart` 群可以没有 Bot 回复。
- `mentions` 群只有被点名或回复的 Bot 创建 run。
- `everyone` 群保持当前行为。
- 路由模型失败、超时或返回未知 bot 时，按 `policy.fallback` 处理。
- `policy.maxResponders` 和 `policy.historyWindow` 生效；服务里没有写死的 1、3、20。
- 默认负责人未设置或没有可运行模型时，`smart` 禁用并提示，不猜第一个成员。
- 路由结果在 `Message.routing` 里可查询；事件只发 `messageId`，重读消息能看到决策。
- 同一个 `clientNonce` 重试不会重复调用路由，也不会重复创建 run。

### 9.2 SOP

- 用户可以创建一棵 3 层树，给每个节点指定负责人和分支条件，并在群里启动。
- 节点完成后，系统按 `branchId` 只唤醒被选中的子节点负责人，prompt 包含用户原始
  需求和已走路径摘要。
- 叶节点完成后，`SopRun` 变为 `completed`，群里出现完成卡片。
- 人工节点默认等待用户审批；批准时选择声明分支，退回时回到父节点，重复点击只生效
  一次。
- 分支 id 缺失或不在声明里时拒绝推进，不会跳到任意节点。
- 节点 run 失败或超时后，`SopRun` 进入 `waiting_human`，不会自动跳过。
- 进程崩溃后重启，从数据库中的当前节点继续，不重复创建已完成的节点。

### 9.3 兼容性

- 旧版本客户端在迁移后可以正常读写群和消息。
- 旧群升级后行为不变，直到群主主动切换 `participationMode`。
- 没有 SOP 的群不显示流程入口。

## 10. 风险与开放问题

### 10.1 风险

- **路由延迟**：多一次模型调用。通过短超时、历史截断和失败兜底控制；如果延迟明显，
  可以在 UI 上显示“正在决定谁回答”，但不做常驻状态。
- **路由判断错误**：模型可能选错人。`Message.routing` 里的 `routing` 让问题可审计；用户
  可以 `@` 覆盖，下一次路由会看到纠正。
- **SOP 被当成通用工作流**：树形必须坚持“节点是普通 prompt、分支是声明式
  `when` + `next`、无循环无表达式”，不引入通用图灵机。否则会与 `VISION.md` 冲突。
- **节点卡片的并发**：多个用户同时批准或退回时，用 `SopRun` 行锁和状态条件更新保证
  只有一个推进成功。
- **成本可见性**：路由调用复用 `retrieval` 用量，初期可能和记忆检索混在一起；如果
  产品需要区分，再新增 `routing` operation kind。

### 10.2 已确认

1. 共享默认 `mode` 是 `smart`；新群必须选默认负责人，旧群 backfill `everyone`。
2. SOP 是 Space 级定义，可选绑定一个群；`SopRun` 始终绑定运行所在的群。
3. 树形分支 v1 不做自动条件判断，由完成节点或人工选择声明过的 `branchId`。

## 11. 可行性复核

结论：**方向可行，但初版方案有多处按现有代码会出问题的地方，本文已经改掉。** 下面
逐条对照代码说明为什么改、改完是否具备扩展性；11.8 是这次审查新增的修正。

### 11.1 发送路径

初版写的是 `sendUserMessage`，实际群成员扇出在
`apps/api/src/threads/thread-target.ts` 的 `sendThreadMessage`。`sendUserMessage`
（`packages/db/src/threads/events.ts:432`）处理的是单 Bot 线程，不负责群成员扇出。
如果按初版实现，应用内的群聊根本不会走路由。

修正后：

- 路由挂在 `sendThreadMessage` 的 `resolveGroupTargets` 回调里，所有应用内群发送
  入口（send、followUp 等）都会经过。
- 回调在现有 `replayExistingSend` 之后、写事务之前执行。模型调用不占数据库事务，
  重试也不会重复调用。
- 事务内重新锁定成员并校验，路由结果只作为建议，最终以事务内的成员快照为准。

### 11.2 模型门禁

现有 `apps/api/src/routes/threads.ts:153` 在 `sendThreadMessage` 之前检查
`botsRunOwnModels(..., sendTargetBotIds(...))`，要求**全部目标成员**都能跑自己的
模型。如果路由只选了一个成员，另一个未选中的成员没有模型，这个门禁会错误地拒绝
发送。

修正后：

- 门禁移进 `resolveGroupTargets` 回调，只检查路由后的 `botIds`。
- `sendTargetBotIds` 保持确定性语义，继续服务单 Bot 和其他调用方。
- 不需要把 `modelSetup` 搬进 `thread-target.ts`，也不改变现有路由层结构。

### 11.3 幂等与路由决策

初版给 `Run` 加 `routedBy`、`routingReason`，一条消息会创建 N 个 run，就重复 N 份
同样的路由原因，而且和事件流里的信息不一致。

修正后：

- 路由决策写进 `Message.routing`，一条消息一行。
- 同一个 `clientNonce` 在路由之前就被 `replayExistingSend` 拦截，不会重复调用模型。
- `withTransactionRetry` 重试复用同一个局部路由结果，不重新调用模型。

### 11.4 SOP 节点交接

初版新增 `sop` trigger，并同时给 `Run` 和 `SopStepRun` 加关联列。按现有代码：

- `trigger` 在 40 个文件、238 处被读取，新增 trigger 需要逐项审计，风险高。
- `Run.sopStepRunId` 和 `SopStepRun.runId` 指向同一关系，两个列可能不一致。
- 自己写一套节点消息和 run 创建逻辑，会重复 `handoffToGroupBot` 已经处理好的锁、
  lease、幂等和 hop 限制。

修正后：

- 不新增 trigger。节点交接复用现有 `handoffToGroupBot` 的 `handoff` 消息块和
  `Task`/`Run` 创建逻辑，下一节点 run 使用现有的 `trigger: "follow_up"`。
- `follow_up` 的现有语义正好符合节点 run：读群历史、必须回复、属于当前对话。
- 只保留 `SopStepRun.runId` 一个 run 关联，`Run` 不加镜像列。
- 把 `handoffToGroupBot` 的事务体提取成 `handoffToGroupBotInTransaction`，让
  `complete_stage` 在同一个事务里更新 SOP 状态。公开函数行为不变。

### 11.5 状态机并发与恢复

- 节点推进锁 `SopRun` 行，配合 `SopStepRun` 的 `@@unique([sopRunId, stepId])` 和
  `status` 条件更新，重复 `complete_stage` 只生效一次。
- 模型漏调用 `complete_stage` 时进入 `needs_review` / `waiting_human`，不静默推进。
- 超时用持久 job 的 run-at，不做轮询；进程崩溃后从 `SopRun.currentStepId` 和
  `SopStepRun.status` 恢复。
- 下一节点 run 提交后 `wakeRun`；即使进程在 `wakeRun` 前退出，现有 run reconciler
  也会把 `queued` 的 run 捡起来。

### 11.6 扩展性结论

- **路由是无状态的**：每次群消息一次模型调用，不占数据库事务，可以水平扩展；瓶颈
  只在模型提供方的速率限制，而这和现有 run 共用同一套连接，不新增厂商。
- **成本是下降的**：一条消息从 N 次 run 变成 1 次路由加 K 次 run；K 由
  `policy.maxResponders` 决定。小群是否启用 `smart` 由群设置决定，不按成员数写死。
- **run 数由策略决定**：`maxResponders` 的上下限来自共享契约；严格 1 个时，多段
  消息由用户后续补充，不会并行拉起多个 Bot。
- **SOP 按 `SopRun` 隔离**：不同群、不同 SOP 实例之间没有全局锁；同一实例只在
  节点推进时串行。
- **上下文有界**：路由只看 `policy.historyWindow` 条消息；`SopRun.context` 只保留最近节点摘要，
  更早的内容从 thread 历史读取，避免无限增长。
- **不引入轮询**：节点卡片和路由结果都走现有 thread event / Space 变更信号。
- **可回退**：`participationMode`、`coordinatorBotId`、`Sop` 都是 additive；关掉
  `smart` 或归档 SOP 即回到现有行为。

### 11.7 已确定

- 共享默认 `mode` 是 `smart`；新群必须选默认负责人，旧群 backfill `everyone`。
- SOP 是 Space 级定义，可选绑定一个群；`SopRun` 始终绑定运行所在的群。
- 分支 v1 不做自动条件判断，由完成节点或人工选择声明过的 `branchId`。
- 默认值 `maxResponders=1`、`historyWindow=20`、`timeoutMs=15_000`、
  `fallback=coordinator`；用户可以在群设置里覆盖。
- 路由不新增模型设置。复用默认负责人已配置的模型；每个 Bot 的模型仍只用于自己的
  run。
- 路由决策写 `Message.routing` JSON 列，事件只发 `messageId`，客户端重读消息。
- 默认负责人未设置时，`smart` 禁用并提示，不猜第一个成员。
- SOP 是树形，但仍是“有界决策树”：节点是普通 prompt，分支是声明式 `when` +
  `next`，无循环、无表达式、无画布。
- 人工节点默认需要审批，不需要额外开关。
- UI 文案统一用“默认负责人”，内部字段仍是 `coordinatorBotId`。

### 11.8 本轮审查新增修正

- **路由输入脱敏**：路由调用在 run 之外，必须用 composition root 注入的
  `redactionSecrets`（与 run 相同）脱敏；不能把未脱敏的消息文本发给模型。
  `Message.routing.reason` 是模型生成的不可信文本，展示前必须转义。
- **路由用量归属**：路由调用没有 run，用量用 `operationId: messageId`、
  `runId: null` 记录，不能伪造一个 run。
- **问题不能静默**：`fallback: silence` 只对 `expectsReply: false` 的闲聊生效；消息
  在问问题或要求做事时，默认负责人不可用就禁用 `smart` 并提示，不静默丢问题。
- **`Message.routing` 读路径**：除了写列，还要更新 `ThreadMessageSchema`、消息分页
  和快照的 select，以及 `createThreadMessageInTransaction` 的可选 `routing` 入参；
  否则 UI 拿不到决策。
- **SOP 退回/重试**：`SopStepRun` 的 `@@unique([sopRunId, stepId])` 决定不能为同一
  节点新增第二行。退回复用父节点行，创建新 `Run` 并更新 `runId`，从 `SopRun.path`
  弹出被退回节点。
- **SOP 执行身份**：阶段 run 始终使用 `SopRun.userId`（启动者）的账号；审批人只推进
  流程，不改变执行身份。审批权限必须校验。
- **SOP 深度**：`handoffToGroupBot` 的 `BOT_MESSAGE_MAX_HOPS` 是硬上限，树深度必须
  低于它。
- **VISION 一致性**：`VISION.md` 已改成“bounded decision tree of prompt stages”，并
  明确 human stage 是 approval gate，不是隐藏运行时。

## 12. 参考

- `VISION.md`：产品边界，特别是“不做 visual workflow builder”。
- `docs/groups.md`：现有群聊和团队行为。
- `docs/routines.md`：routine 的触发和运行方式。
- `docs/run-execution.md`：run、attempt、lease 和恢复。
- `docs/prompts.md`：模型可见文本和 prompt 文件的组织方式。
