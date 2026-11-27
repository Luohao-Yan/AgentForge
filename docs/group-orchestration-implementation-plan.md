# 群聊 Bot 编排落地执行计划

状态：Phase 0-4 已实现，待评审与提交。本文把 `docs/group-orchestration-design.md`
拆成可执行的阶段、PR、文件改动、测试和验收标准。

读者：实现者、评审者、测试维护者、发布负责人。

### 当前进度

| 阶段    | 状态           | 已落地                                                                                       |
| ------- | -------------- | -------------------------------------------------------------------------------------------- |
| Phase 0 | 已提交         | `ChatGroupMember.role` 贯穿契约、DB、prompt、Web/移动端设置                                  |
| Phase 1 | 已完成，待提交 | 共享路由策略、`Message.routing`、smart 路由服务、模型门禁、路由 UI                           |
| Phase 2 | 已完成，待提交 | `Sop`/`SopRun`/`SopStepRun`、树校验、状态机、`complete_stage`、人工审批、超时与 needs_review |
| Phase 3 | 已完成，待提交 | SOP 列表、缩进树编辑器、运行/审批卡片、移动端流程列表与审批                                  |
| Phase 4 | 已完成，待提交 | 结构化日志、恢复路径说明、群/SOP/观测文档                                                    |

Phase 2 的关键落点：

- `packages/contracts/src/sops/`：树形定义、运行/RPC 契约、阶段超时。
- `packages/core/src/sops/`：单父/无环/可达校验、步骤与运行状态机、阶段 prompt。
- `packages/adapters/src/sops/sop-run.ts` / `sop-run-advance.ts` / `sop-run-shared.ts`：
  启动、推进、人工批准/接受/退回、重试、取消、超时、`needs_review`；阶段 run 复用
  `handoffToGroupBotInTransaction`。
- `packages/adapters/src/tools/sop.tool-definition.ts` 与
  `packages/adapters/src/runs/tools/run-tools-sop.ts`：阶段 run 唯一的 `complete_stage`，
  同时移除 `handoff_to_bot`，避免绕过状态机。
- `apps/api/src/routes/sops.ts`：SOP 定义 CRUD 与运行 RPC。

Phase 3 的关键落点：

- `apps/web/src/pages/space/sops/`：SOP 列表（含归档筛选）、缩进树编辑器、运行/审批卡片
  （含节点说明、完成标准、分支与接受/退回）；群面板新增 “Flows” 入口。
- `apps/mobile/app/group-flows.tsx`：移动端流程列表、启动、批准/接受/退回、重试与取消；
  群设置新增 “Flows” 入口。树编辑器仍以 Web 为主，移动端负责查看与推进。
- `apps/web/e2e/chat/group-flows.spec.ts`：从群设置启动一个两节点 SOP 并批准人工节点。

### 实现偏差

- SOP 运行时放在 `packages/adapters/src/sops/`，而不是计划初稿的 `apps/api/src/sops/`：
  `complete_stage` 工具在 adapters 内执行，推进逻辑必须与工具同包，API 只保留 RPC 入口。
- 不新增 `packages/core/src/sops/authorization.ts`：权限由租户作用域 RPC（`spaceId`）和
  群目标校验完成，服务层只接收已限定 Space 的 actor，避免重复且可能漂移的权限表。
- `advanceSop` 的实现名为 `completeSopStage`；状态机中的
  `needs_review → completed` 由 `acceptSopStep` / `sops.accept` 实现。

## 1. 目标与范围

### 1.1 目标

1. 群消息没点名时，只唤醒真正相关的成员，而不是所有成员都完整跑一轮。
2. 每个群成员有一个群内职责，路由和 SOP 都读它。
3. 用户可以把工作拆成一棵有界决策树，每个节点指定负责人，人工节点默认审批。
4. 路由和 SOP 的行为由共享策略驱动，不在服务里写死数量、窗口、超时或兜底成员。
5. 所有变更可审计、可恢复、可回滚，旧版本代码在迁移后继续工作。

### 1.2 非目标

- 不做可视化节点画布、表达式语言、循环或任意脚本。
- 不新增模型供应商、不新增“路由模型”设置。
- 不做跨 Space 的自动编排。
- 不把 routine 改造成通用 workflow 引擎。
- 不在 v1 引入 SOP 草稿/版本历史表，`Sop.version` 只做递增标记。

### 1.3 成功标准

- 一个配置了 `smart` 的群，用户问一个明确属于某个 Bot 职责的问题，只有那个 Bot 创建 run。
- 没有明确归属的问题由默认负责人回答，不出现无人回复。
- 纯闲聊可以没有 Bot 回复。
- 一个树形 SOP 可以从头跑到尾，阶段之间只按声明分支推进；人工节点默认等待审批。
- 进程崩溃、超时、重复调用都不会重复创建阶段 run 或丢失状态。
- 路由准确率有 eval 证据，不是靠人工感觉。

## 2. 前置决策

这些决策已经确认，实现按结论执行。默认值在 `GROUP_ROUTING_DEFAULTS`，群可以覆盖。

| 决策                 | 结论                                                     | 影响                         |
| -------------------- | -------------------------------------------------------- | ---------------------------- |
| 共享默认 `mode`      | 新群 `smart`，必须选默认负责人；旧群 backfill `everyone` | 决定升级当天行为             |
| SOP 作用域           | Space 级定义，可选绑定一个群                             | 决定 `Sop.groupId` 语义      |
| 分支条件             | v1 不做自动条件判断，由完成节点或人工选择声明分支        | 决定树编辑器和运行时         |
| `maxResponders` 默认 | `1`，可覆盖                                              | 决定一条消息最多拉起几个 run |
| `historyWindow` 默认 | `20`，可覆盖                                             | 决定路由成本和上下文         |
| `timeoutMs` 默认     | `15_000`，可覆盖                                         | 决定路由最坏延迟             |
| `fallback` 默认      | `coordinator`，可覆盖                                    | 决定无人匹配时是否回答       |
| 审批身份             | 阶段 run 用启动者账号，审批人只推进流程                  | 决定权限模型                 |
| UI 文案              | 默认负责人                                               | 统一产品用语                 |

默认值只放在 `GROUP_ROUTING_DEFAULTS`，不在路由服务里写字面量。群可以覆盖。

## 3. 总体实施顺序

| 阶段    | 内容       | 产出                                                        | 依赖       |
| ------- | ---------- | ----------------------------------------------------------- | ---------- |
| Phase 0 | 群内角色   | `ChatGroupMember.role` 贯穿契约、DB、prompt、UI             | 无         |
| Phase 1 | 发言路由   | `GroupRoutingPolicy`、路由服务、`Message.routing`、run 创建 | Phase 0    |
| Phase 2 | SOP 运行时 | `Sop`、`SopRun`、`SopStepRun`、`complete_stage`、人工审批   | Phase 1    |
| Phase 3 | 多端 UI    | 群设置、SOP 树编辑器、节点卡片、审批卡片                    | Phase 1、2 |
| Phase 4 | 观测与恢复 | 日志、指标、超时、恢复、文档、回滚                          | Phase 1、2 |

建议每个阶段一个 PR。Phase 2 和 Phase 3 可以并行，但 UI 依赖契约先稳定。

## 4. Phase 0：群内角色

### 4.1 目标

让每个群成员有一句“我在这个群负责什么”，先不改唤醒逻辑。它是路由和 SOP 的共同基础。

### 4.2 改动

- `packages/contracts/src/spaces/groups.ts`
  - `GroupMemberSchema` 加 `role: z.string()`。
  - `GroupSchema.members` 带 `role`。
- `packages/db/prisma/schema.prisma`
  - `ChatGroupMember.role String @default("")`。
- `packages/db/src/spaces/groups.ts`
  - 创建、更新、映射 `role`。
- `apps/api/src/routes/bots.ts`
  - `groups.create` / `groups.update` 接受 `role`。
- `apps/api/src/threads/thread-target.ts`
  - `resolveThreadTarget` 和 `lockAndLoadGroupMembers` 的成员映射带 `role`。
- `packages/core/src/bots/bot-messages.prompt.ts`
  - `formatGroupMemberLines`，或在 `BotAddress` 上加可选 `role`，只在群上下文渲染。
  - `renderGroupMembersContext` 渲染职责。
- `packages/adapters/src/bots/group-handoff.ts`
  - `loadGroupContext` 读取 `role`。
- `apps/web/src/pages/space/GroupPanel.tsx`
  - 成员列表加“职责”输入。
- `apps/mobile/app/group-settings.tsx`
  - 同样的输入，使用原生表单。

### 4.3 测试

- `groups.test.ts`：角色创建、更新、读取、空字符串。
- `thread-target.test.ts`：群成员快照带 `role`。
- `bot-messages.prompt.test.ts`：职责转义、长度预算、空职责。
- Web / Mobile 组件测试：输入可编辑、保存后重读一致。

### 4.4 验收

- 群设置里能填写和修改成员职责。
- 群 prompt 能看到成员职责。
- 不传 `role` 的旧客户端行为不变。

## 5. Phase 1：发言路由

### 5.1 目标

在现有 `sendThreadMessage` 路径里增加一次轻量路由，只唤醒策略选中的成员。路由决策持久化
到 `Message.routing`，事件只发 `messageId`。

### 5.2 契约

新增 `packages/contracts/src/spaces/group-routing.ts`：

- `GroupRoutingModeSchema`：`smart`、`mentions`、`everyone`。
- `GroupRoutingPolicySchema`：
  - `maxResponders`
  - `historyWindow`
  - `timeoutMs`
  - `fallback`：`coordinator`、`silence`
  - `guidance`
- `GROUP_ROUTING_DEFAULTS`：唯一的默认值来源。
- `GROUP_ROUTING_MAX_RESPONDERS`、`GROUP_ROUTING_MAX_HISTORY`、
  `GROUP_ROUTING_MIN_TIMEOUT_MS`、`GROUP_ROUTING_MAX_TIMEOUT_MS`：共享上限。
- `GroupRoutingDecisionSchema`：`intent`、`responders`、`expectsReply`。

### 5.3 数据模型

```prisma
model ChatGroup {
  participationMode String @default("everyone")
  coordinatorBotId  String?
  routingPolicy     Json?
}

model Message {
  routing Json?
}
```

- `participationMode` 是常用开关。
- `routingPolicy` 是高级覆盖，`null` 使用共享默认。
- `Message.routing` 是唯一持久来源，`null` 表示没有路由决策。

迁移：

1. 新增列，全部可空或带默认值。
2. 已有群 backfill `participationMode = 'everyone'`。
3. 新群创建时显式写入共享默认，不依赖数据库列默认值。
4. `Message.routing` 不回填。

### 5.4 核心纯函数

新增 `packages/core/src/bots/group-routing.prompt.ts`：

- `buildGroupRoutingPrompt(input)`：群名、策略、成员职责、最近消息、新消息。
- `parseGroupRoutingDecision(text)`：解析 JSON、去重、过滤未知 bot、按策略截断。
- `escapeDirectoryField` 复用现有转义。

新增 `packages/core/src/bots/group-routing.policy.ts`：

- `resolveGroupRoutingPolicy(group)`：合并 `participationMode`、`coordinatorBotId`、
  `routingPolicy` 和共享默认。
- `readJsonColumn(GroupRoutingPolicySchema, ...)`：非法策略降级到 `mentions` 并报告。
- `assertSmartPolicyUsable(policy, members, runnableBotIds)`：默认负责人必须是成员且有
  可运行模型。

### 5.5 路由服务

新增 `apps/api/src/threads/group-routing.ts`：

- `routeGroupMessage(deps, actor, target, input)`：
  - 确定性处理 `@`、回复、`@everyone`。
  - 读取策略。
  - 过滤候选：成员、可运行模型、默认负责人必须在候选里。
  - 用 composition root 注入的 `redactionSecrets` 脱敏消息文本。
  - 调用默认负责人已配置的模型，超时用 `policy.timeoutMs`。
  - 解析、校验、按 `policy.maxResponders` 截断。
  - 空结果按 `policy.fallback` 和 `expectsReply` 处理。
  - 记录用量：`operationId: messageId`、`runId: null`、`operationKind: retrieval`。
  - 返回 `{ botIds, namesNobody, policy, decision }`。

失败策略：

- 模型失败、超时、JSON 解析失败：`expectsReply` 未知时按 `coordinator` 处理。
- 默认负责人不可用：`smart` 配置无效，降级到 `mentions` 并报告。
- 未知 bot id：丢弃。

### 5.6 发送路径

- `apps/api/src/routes/threads.ts`
  - `send` 包装层把 `resolveGroupTargets` 回调传给 `sendThreadMessage`。
  - 模型门禁 `botsRunOwnModels` 移进回调，只检查路由后的 `botIds`。
  - `sendTargetBotIds` 保持确定性语义，服务单 Bot 和其他调用方。
- `apps/api/src/threads/thread-target.ts`
  - `sendThreadMessage` 在 `replayExistingSend` 之后、写事务之前调用回调。
  - `groupSendTargets` 接受预路由结果。
  - 创建消息时写入 `routing`。
  - 选中成员 `groupReplyOptional = false`。
  - 事务内重新校验成员。
- `packages/db/src/threads/messages.ts`
  - `CreateThreadMessageInput` 加可选 `routing`。
- `packages/contracts/src/threads/thread-message.ts`
  - `ThreadMessageSchema` 加可选 `routing`。
- `apps/api/src/threads/thread-message-pages.ts`
  - 消息分页和快照 select `routing`。

### 5.7 Prompt

- `packages/adapters/src/runs/assembly/run-replies.prompt.ts`
  - 新增 `GROUP_OWNED_REPLY_GUIDANCE`。
- `packages/adapters/src/runs/turn/run-model-turn.ts`
  - 根据 `groupReplyOptional` 选择 `GROUP_UNADDRESSED_REPLY_GUIDANCE` 或
    `GROUP_OWNED_REPLY_GUIDANCE`。
- `packages/core/src/bots/bot-messages.prompt.ts`
  - `renderGroupMembersContext` 加 `ownsMessage`，避免同时出现“自行判断”和“必须回复”。

### 5.8 测试

- `group-routing.policy.test.ts`：默认值、群覆盖、非法 JSON、默认负责人缺失。
- `group-routing.prompt.test.ts`：转义、长度、JSON 解析、未知 bot、策略截断。
- `group-routing.test.ts`：点名、回复、`mentions`、`everyone`、空结果、失败、超时、
  成员变化、默认负责人不可运行。
- `thread-target.test.ts`：只有选中成员创建 run；`groupReplyOptional` 正确；消息
  `routing` 写入；重试不重复调用模型。
- `thread-message-pages.test.ts`：分页和快照带 `routing`。
- 扩展 `packages/testkit/src/evals/group-routing.ts` 和 `group-routing.test.ts`：
  - 增加 `mode: "smart"`。
  - 覆盖明确角色、开放问题、闲聊、多段任务、无人匹配、`@` 覆盖。
  - 跑 `pnpm test:evals:compare <baseline.json> <candidate.json>`。

### 5.9 验收

- `smart` 群只唤醒选中的成员。
- 问题类消息有人回答；闲聊可以沉默。
- 路由失败、超时、未知 bot 都按策略兜底。
- 服务里没有写死的数量、窗口、超时或第一个成员。
- `Message.routing` 可读、可查询、不可被事件裁剪影响。

## 6. Phase 2：SOP 运行时

### 6.1 目标

把 SOP 实现为一棵有界决策树。每个节点是普通 prompt 阶段，分支是声明式 `when` + `next`，
人工节点是审批门。阶段推进复用现有 `handoffToGroupBot` 和 run 机制。

### 6.2 契约

新增 `packages/contracts/src/sops/`：

- `SopDefinitionSchema`：`start`、`nodes`。
- `SopNodeSchema`：`id`、`name`、`ownerBotId`、`instruction`、`doneWhen`、`artifacts`、
  `branches`。
- `SopBranchSchema`：`id`、`when`、`next`。
- `SopRunStatus`、`SopStepStatus`。
- RPC 输入输出：创建、编辑、发布、归档、启动、批准、退回、取消。

### 6.3 数据模型

```prisma
model Sop {
  id              String   @id @default(cuid())
  spaceId         String
  groupId         String?
  name            String
  description     String   @default("")
  definition      Json
  version         Int      @default(1)
  status          String   @default("draft")
  createdByUserId String
  createdAt       DateTime @default(now())
  updatedAt       DateTime @updatedAt
  runs            SopRun[]
}

model SopRun {
  id            String   @id @default(cuid())
  sopId         String
  spaceId       String
  groupId       String
  threadId      String
  userId        String
  status        String   @default("running")
  currentStepId String?
  definition    Json
  path          Json     @default("[]")
  context       Json     @default("{}")
  startedAt     DateTime @default(now())
  completedAt   DateTime?
  steps         SopStepRun[]
}

model SopStepRun {
  id          String   @id @default(cuid())
  sopRunId    String
  stepId      String
  branchId    String?
  botId       String?
  runId       String?  @unique
  status      String   @default("pending")
  input       Json     @default("{}")
  output      Json     @default("{}")
  startedAt   DateTime?
  completedAt DateTime?

  @@unique([sopRunId, stepId])
}
```

- `SopRun.definition` 是启动快照，编辑不影响运行中的 run。
- `SopStepRun.runId` 是唯一 run 关联，不在 `Run` 上镜像列。
- `Sop.groupId` 为 null 表示 Space 级定义，可在任意群启动；非 null 表示群专属。
- `SopRun.groupId` 始终是运行所在的群。
- v1 不做自动条件判断；`branchId` 由完成节点或人工选择。
- 读取 JSON 列全部走 `readJsonColumn`，格式不合法时拒绝该行并报告。

### 6.4 核心纯函数

新增 `packages/core/src/sops/`：

- `definition.ts`：树校验、id 唯一、单父、无环、分支 `next` 存在、负责人是成员、
  节点/分支/深度上限。
- `state-machine.ts`：合法状态迁移、下一节点解析、退回弹出路径。
- `prompt.ts`：节点 prompt、分支列表、完成标准、已走路径摘要。

权限不单独做纯函数：编辑、启动、批准、退回、取消都由租户作用域的 RPC 读取
（`spaceId`）和群目标校验完成，服务层只接收已限定 Space 的 actor。这样不会出现一份
与路由层重复、又可能漂移的权限表。

### 6.5 运行时

运行时位于 `packages/adapters/src/sops/`（`complete_stage` 工具在同一包内复用推进逻辑），
RPC 入口在 `apps/api/src/routes/sops.ts`。拆分为：

- `startSopRun`：事务内创建 `SopRun`、`SopStepRun`、可见消息、`Task`、`Run`，提交后
  `wakeRun`。
- `completeSopStage`：校验当前 `SopStepRun`，解析 `branchId`，推进或完成。
- `approveSopStep` / `acceptSopStep` / `rejectSopStep`：人工审批与
  `needs_review` 接受，幂等，权限校验。
- `cancelSopRun`：取消活跃 run，未完成阶段标 `cancelled`。
- `timeoutSopStep`：持久 job 的 run-at，超时进入 `waiting_human`。
- `sop-run-shared.ts` / `sop-run-advance.ts`：共享事务辅助与推进逻辑；单文件保持在
  1,000 行以内。

复用：

- `packages/adapters/src/bots/group-handoff.ts`
  - 提取 `handoffToGroupBotInTransaction(tx, ...)`。
  - 加 `allowSelf`，只有 SOP 节点推进传 `true`。
  - 加可选 `prompt`，群里只显示简短交接消息，模型拿完整上下文。
  - 提取 `createStageRunInTransaction`，供启动和人工批准在没有 source run 时复用。

### 6.6 工具

新增：

- `packages/adapters/src/tools/sop.tool-definition.ts`：`complete_stage`。
- `packages/adapters/src/runs/tools/run-tools-sop.ts`：执行、分支校验、幂等。

修改：

- `packages/adapters/src/runs/tools/run-tool-selection.ts`
  - options 加 `sopStage`。
  - 只有 `sopStage` 为真的 run 提供 `complete_stage`。
  - SOP 节点 run 移除 `handoff_to_bot`。
- `packages/adapters/src/runs/assembly/run-assembly-capabilities.ts`
  - 按 `runId` 查一次 `SopStepRun`，把 `sopStage` 传给工具选择。
- `packages/adapters/src/runs/lifecycle/run-complete.ts`
  - SOP 节点 run 结束但没调用 `complete_stage` 时标 `needs_review`。

### 6.7 状态机

| 从              | 到             | 触发                              |
| --------------- | -------------- | --------------------------------- |
| `pending`       | `running`      | 创建 run                          |
| `running`       | `completed`    | `complete_stage`                  |
| `running`       | `needs_review` | run 结束但没调用 `complete_stage` |
| `running`       | `timed_out`    | 节点超时                          |
| `running`       | `cancelled`    | 取消 SOP                          |
| `needs_review`  | `completed`    | 用户接受最终回复                  |
| `needs_review`  | `running`      | 用户重试，创建新 run              |
| `waiting_human` | `completed`    | 人工批准                          |
| `waiting_human` | `rejected`     | 人工退回                          |
| `rejected`      | `running`      | 父节点重跑                        |
| `timed_out`     | `running`      | 用户重试                          |

### 6.8 测试

- `definition.test.ts`：树校验、单父、无环、分支存在、负责人、上限。
- `state-machine.test.ts`：分支、完成、退回、重试、超时、取消、重复完成。
- `sop-run.postgres.test.ts`：启动、推进、并发完成、人工批准、接受、退回、超时、恢复。
- `run-tools-sop.test.ts`：只有 SOP 节点 run 提供 `complete_stage`；重复调用幂等。
- `group-handoff.test.ts`：`allowSelf`、`prompt`、同一事务、锁顺序、幂等。
- `run-complete.test.ts`：`needs_review` 安全网。

### 6.9 验收

- 一棵树可以从 `start` 跑到叶节点。
- 分支只能选声明过的 `branchId`，不能跳到任意节点。
- 人工节点默认等待审批；批准选择分支，退回回到父节点。
- 阶段 run 始终使用启动者账号；审批人只推进流程。
- 进程崩溃、超时、重复调用都不重复创建阶段 run。
- 编辑定义不影响运行中的 `SopRun`。

## 7. Phase 3：多端 UI

### 7.1 群设置

Web：

- `apps/web/src/pages/space/GroupPanel.tsx`
- Settings 页增加：
  - 发言方式：`Smart`、`Only when mentioned`、`Everyone`。
- 默认负责人：选择群成员，`smart` 必填。
  - 高级：`maxResponders`、`historyWindow`、`timeoutMs`、`fallback`、`guidance`。
  - 成员职责：每个成员一行输入。

移动端：

- `apps/mobile/app/group-settings.tsx`
- 使用原生 picker、表单和 sheet，不手写 pill。

### 7.2 SOP

- 群面板增加“流程”入口。
- SOP 列表：草稿、已发布、已归档。
- 编辑器是缩进树：
  - 添加节点、选择负责人、填写指令和完成标准、添加子分支（`when` + `next`）、
    上移/下移/删除。
  - 没有画布、没有拖拽连线、没有表达式编辑器。
- 运行中的节点卡片：`Research → Writer`，包含当前负责人、状态、人工审批按钮。
- 审批卡片：节点名、说明、完成标准、分支选择、批准/退回。

### 7.3 可访问性

- 每个控制项有可读名称。
- 状态变化通过 `aria-live` 或原生屏幕阅读器公告。
- 按钮和选择器复用 `packages/ui-web` 和移动端原生控件。

### 7.4 测试

- Web 组件测试：群设置、SOP 编辑器、节点卡片、审批卡片。
- 移动端组件测试：群设置、SOP 列表、审批卡片。
- Web E2E：打开群设置、切换 `smart`、启动一个 2 节点 SOP、批准人工节点。
- 截图：PR 里附上群设置和节点卡片截图；按 `ux-declutter` 检查。

## 8. Phase 4：观测、恢复与文档

### 8.1 观测

- 日志：
  - `routing.decision`：policy、intent、responders、fallback。
  - `routing.fallback`：原因。
  - `sop.stage.started/completed/failed`：sopRunId、stepId、botId、runId。
  - `sop.approval`：approved/rejected、userId。
- 指标：
  - 路由延迟、失败率、兜底率、无回复率、多回复率。
  - SOP 阶段时长、超时率、审批等待时长。
- 审计：
  - `Message.routing`。
  - `SopStepRun.input/output`。
  - `SopRun.path`。

### 8.2 恢复

- 路由：`clientNonce` 幂等，事务重试复用结果。
- SOP：`SopRun` 行锁、`SopStepRun` 唯一约束、持久超时 job、run reconciler。
- 崩溃：从 `currentStepId`、`SopStepRun.status`、`path` 恢复。

### 8.3 文档

- 更新 `docs/groups.md`：群设置、发言方式、默认负责人。
- 新增 SOP 使用文档或扩展现有群文档。
- 更新 `docs/prompts.md`：新增路由 prompt 和节点 prompt。
- PR 描述按 `## What`、`## Why`、`## Changes`、`## Risk`、`## Tested` 写。

### 8.4 回滚

- 群：把 `participationMode` 切回 `everyone`。
- 路由：停止调用路由服务，保留 `Message.routing` 历史。
- SOP：归档 SOP，取消运行中的 `SopRun`。
- 迁移：新增表/列可保留；删除时用 `-- deferred` 迁移。

## 9. PR 拆分

| PR   | 范围       | 关键文件                                                                  | 测试                 | 回滚                           |
| ---- | ---------- | ------------------------------------------------------------------------- | -------------------- | ------------------------------ |
| PR 1 | 群内角色   | contracts、schema、groups repo、prompt、UI 输入                           | 单元、组件           | 删列/忽略 role                 |
| PR 2 | 发言路由   | group-routing 契约/服务、sendThreadMessage、Message.routing、prompt、eval | 单元、Postgres、eval | `participationMode = everyone` |
| PR 3 | SOP 运行时 | Sop 表、core/sops、complete_stage、handoff 重构、run-complete             | 单元、Postgres       | 归档 SOP                       |
| PR 4 | 多端 UI    | GroupPanel、group-settings、SOP 编辑器、节点卡片                          | 组件、E2E、截图      | 隐藏入口                       |
| PR 5 | 观测与恢复 | 日志、指标、超时 job、文档                                                | 集成、恢复           | 关闭 job                       |

每个 PR 只做一个阶段，不把无关功能捆在一起。PR 2 和 PR 3 都需要在描述里说明是否跑了
路由 eval。

## 10. 测试矩阵

| 层        | 命令                                                  | 覆盖                              |
| --------- | ----------------------------------------------------- | --------------------------------- |
| Contracts | `pnpm --filter @rakazo/contracts test`                | 策略 schema、树 schema            |
| Core      | `pnpm --filter @rakazo/core test`                     | 路由 prompt、策略、树校验、状态机 |
| DB        | `pnpm --filter @rakazo/db test`                       | 群、消息、SOP 事务                |
| Adapters  | `pnpm --filter @rakazo/adapters test`                 | 工具、handoff、run complete       |
| API       | `pnpm --filter @rakazo/api test`                      | 发送路径、SOP RPC、并发           |
| Web       | `pnpm --filter @rakazo/web test`                      | 群设置、SOP UI                    |
| Mobile    | `pnpm --filter @rakazo/mobile test`                   | 群设置、SOP UI                    |
| Testkit   | `pnpm --filter @rakazo/testkit test`                  | 路由 eval                         |
| 全量      | `pnpm check && pnpm checks && pnpm lint && pnpm test` | 提交前                            |

路由 eval：

```bash
pnpm test:evals:compare <baseline.json> <candidate.json>
```

提交前先跑 `pnpm format`，再跑 `pnpm lint` 确认没有遗留。

## 11. 风险与缓解

| 风险                     | 影响                       | 缓解                                           |
| ------------------------ | -------------------------- | ---------------------------------------------- |
| 路由模型误判             | 该回答的没回答，或多人回复 | eval、默认负责人、`@` 覆盖、策略上限           |
| 路由延迟                 | 群消息变慢                 | 短超时、历史窗口、失败兜底                     |
| 路由成本                 | 每次未点名消息多一次调用   | 默认 `maxResponders=1`、小模型默认负责人、监控 |
| `handoffToGroupBot` 重构 | 影响现有群 handoff         | 提取事务体、并发/幂等测试、逐步替换            |
| 树编辑器变成画布         | 违反 VISION                | 缩进树、无表达式、无循环、评审                 |
| 阶段退回状态复杂         | 卡住或重复 run             | 状态表、行锁、唯一约束、恢复测试               |
| 执行身份混淆             | 审批人以为用自己的账号     | 文档、UI 提示、权限校验                        |
| 迁移回滚                 | 旧版本代码不兼容           | additive、默认 `everyone`、deferred drop       |

## 12. 完成定义

- 所有阶段验收标准满足。
- `pnpm check`、`pnpm checks`、`pnpm lint`、`pnpm test` 通过。
- 路由 eval 有 baseline 和 candidate 对比。
- PR 描述包含 UI copy 引用、风险评估和测试说明。
- 群设置和节点卡片有截图。
- 没有硬编码的数量、窗口、超时或兜底成员。
- 没有新增供应商、环境变量或跨 Space 隐式行为。
- 旧版本代码在迁移后继续工作。
- 文档、迁移、回滚步骤齐全。

## 13. 剩余验证

代码实现已完成，以下验证项依赖发布环境或维护者，不在本轮本地执行：

- 路由 eval 的 baseline/candidate 对比需要已配置模型；本轮只更新了 eval 用例，未运行
  `pnpm test:evals:compare`。
- Web E2E (`apps/web/e2e/chat/group-flows.spec.ts`) 按仓库约定由 CI 运行；本地未附加截图。
- 全量 `pnpm checks` 仍有仓库既有失败：`packages/adapters` 的 `sharp` 静态导入、
  Web `DevBadge` 字号、passkeys 平台测试、i18n 目录缺口、移动端自助支付/商店评价 URL。
  这些与群编排无关。
- `completeRun` 的 `needs_review` 安全网没有独立测试文件，由
  `sop-run.postgres.test.ts` 直接覆盖 `markSopStageNeedsReview`，并由类型检查保证调用点。

## 14. 已确认

1. 共享默认 `mode` 是 `smart`；新群必须选默认负责人，旧群 backfill `everyone`。
2. SOP 是 Space 级定义，可选绑定一个群；`SopRun` 始终绑定运行所在的群。
3. v1 不做自动条件判断，分支由完成节点或人工选择声明过的 `branchId`。
4. `maxResponders=1`、`historyWindow=20`、`timeoutMs=15_000`、`fallback=coordinator`
   是默认值，用户可以在群设置里覆盖。
5. UI 文案统一用“默认负责人”，内部字段仍叫 `coordinatorBotId`。
