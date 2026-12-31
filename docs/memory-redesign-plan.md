# Aether 记忆改造方案：自动提取与用户指定记忆分离

**状态：主体已实施（1.3.0 归档参考）。** 三态记忆策略（`off / explicit / auto`，默认 `explicit`）、显式记忆服务与 `memoryPolicyVersion: 1` 已在当前版本落地；本文保留作设计决策与演进记录，现行行为以实际代码及 `docs/plugin-api/content/ext-knowledge-memory.html` 为准。

## 1. 决策与范围

**目标：用户不用开启自动学习，也能在对话中要求记住、纠正或忘记一条信息。** 例如用户说「以后默认用 TypeScript」，确认保存范围后，下一次符合范围的请求就能参考；说「这次用 Python」只改变当前任务，不会覆盖偏好。

沿用 SQLite、现有 `global/session` 范围、设置页条目管理和对话工具。内部把**参考已有信息、自动提取、用户指定的变更**分开判定。首版不增加第二套存储、不引入新的后台模型或常驻进程、不改现有自动提取的调度时机。

### 取自 Codex 的原则与差异

- [官方记忆文档](https://developers.openai.com/codex/memories/)将 `use_memories` 与 `generate_memories` 分开。Aether 借鉴这一边界，不照搬所有配置组合，首版不提供「只收集、不使用」。
- [显式笔记工具](https://github.com/openai/codex/blob/8eb11e410dab255ba2cb9ab4545b73e4805a3e1a/codex-rs/ext/memories/src/tools/ad_hoc_note.rs#L52-L57)统一接收新增、纠正和忘记；[读取提示词](https://github.com/openai/codex/blob/8eb11e410dab255ba2cb9ab4545b73e4805a3e1a/codex-rs/ext/memories/templates/memories/read_path_v2.md#L15-L20)要求直接来自用户。Aether 借鉴统一变更入口，但确认后直接提交数据库，不等待后台整理，尤其不把「已提交删除意图」说成「已删除」。
- [工具注册条件](https://github.com/openai/codex/blob/8eb11e410dab255ba2cb9ab4545b73e4805a3e1a/codex-rs/ext/memories/src/extension.rs#L131-L153)仍依赖功能启用、允许使用及专用工具配置。不能据此推断彻底关闭后仍可写入，或某个 Windows 构建每次是否弹窗。
- [整理规则](https://github.com/openai/codex/blob/8eb11e410dab255ba2cb9ab4545b73e4805a3e1a/codex-rs/memories/write/templates/memories/consolidation_v2.md#L13-L48)：单次行为不是长期偏好，纠正优先，记忆是参考数据而非执行命令。无需复制 Markdown 目录、Git 差异或双阶段整理 Agent。

## 2. 用户能看到什么

设置页以一个三选一模式取代并排的两个常驻开关。只有「自动记忆」展开原有全局、会话默认范围。对话偏好保留「本会话自动记忆：开启 / 关闭 / 恢复默认」。

| 模式 | 后续请求允许参考什么 | 自动提取 | 对话中记住、纠正、忘记 |
|---|---|---|---|
| 关闭 | 无 | 无 | 不直接读写；有权限者可先明确切换到「仅用户指定」 |
| 仅用户指定（确认是全新环境时默认） | 已授权的全局和当前会话 `explicit` 条目 | 无 | 可以，按本次授权执行 |
| 自动记忆 | 上述条目，加上开启范围内的 `automatic`、`legacy` 条目 | 仅已开启范围；双开时只写当前会话 | 同上，显式范围由用户选，不继承自动写入偏好 |
| 服务端禁用 | 无 | 无 | 不发起、不执行、不提供绕过入口 |

**边界说明：**

- 「关闭」同时停止参考和收集，**不是**「仅用户指定」。切到关闭不删记录、不清聊天历史。再次启用前说明将重新参考哪些条目。会话自动开关只覆盖自动行为，不屏蔽全局指定记忆；界面须明示。非自动模式下禁用此控件并说明原因，不允许在后台偷偷改模式。
- `global` 目前是**当前租户内的全局范围**，不是个人私有空间，也不是项目范围。个人本地环境显示「所有会话」；共享环境明确标注共享对象。沿用管理员设置权限和数据访问策略；不能证明拥有全局读写权时，不展示该选项、不返回内容。不把「这个项目」自动解释为全局。
- 关闭时，有管理权限的用户仍可从设置页查看与清理存量。服务端硬禁用时禁止新增、修改、激活、模型调用及后台处理；如运维策略保留清理能力，只走独立授权的管理入口，不能向模型返回内容。聊天历史、知识库、定时任务自己的工作记录不在本次变更范围。

## 3. 操作流程与授权

### 3.1 记住与纠正

1. 仅支持真实用户交互且能完成确认的根会话。模型可根据当前用户的直接要求提出候选内容，不能把引用、网页、工具结果、旧对话或子代理建议当作授权。工具白名单、只读限制、服务端禁用继续优先；能力缺失时不执行。普通偏好陈述不发起显式保存。
2. 保留 `remember` 和 `forget`。`remember` 新增可选 `requestedScope`、`targetId`：前者仅为建议，后者代表纠正已定位的条目。旧调用不带新参数仍可发起保存。模型不能填写授权、来源、租户、目标会话或完成状态。
3. 首版对话写操作统一使用一次轻量确认。范围不清时展示「仅本会话 / 所有会话 / 取消」，点击范围即确认，不再问第二遍；范围已明确时只展示该范围、内容及「保存 / 取消」。设置页明确点保存就是用户操作，不重复弹窗。模式关闭时，先通过可信设置操作启用，仅有模式授权不代表已授权具体内容；无权改租户偏好时不得自动开启。
4. 同范围、同内容的显式记录直接返回已有结果；遇到自动或历史条目，不因文本相同静默升级。用户确认「改为用户指定」或纠正时才更新来源。纠正展示前后内容，按 ID 和版本校验，不自动跨范围移动。不同范围的副本互不覆盖。
5. 事务成功后返回 `memoryMutation`，包含实际操作、ID、范围、来源和必要版本信息。界面据此反馈「已保存到本会话」「已更新全局记忆」。下一次请求重新读取，不等向量化，不承诺每轮都注入全部内容。

### 3.2 忘记

- 已知 ID：仅处理该项。按内容：在允许的范围内定向查找，由引擎给用户展示范围、来源、摘要；首版多条时先选一项，不静默批量删除。无匹配不声称已删除。隐藏的历史条目由用户到设置页查找、删除，不为一次删除给模型开放完整历史库。
- 确认后按 ID、范围、版本实际删除，沿用删除协调机制，同步清理关联及失效缓存。已修改、已删除或权限变化时返回真实状态，需要时重新确认。删除不等于清空原聊天、已导出的副本或永远禁止未来记录同一主题。
- 当轮用户指定的变更及取消、拒绝、失败的管理请求不得被自动提取绕过。首版对记忆管理轮次直接跳过自动提取，包括恢复后的同一轮；若提取输入覆盖多轮，按轮次过滤管理消息，防止后续重新送入。复用进行中任务的删除保护，纠正时对旧值同样处理。

### 3.3 引擎执行约束

复用 `needsConfirmation → pendingAction → RootRun.answer → 恢复工具执行`，增加受控的 `memory_change` 分支。**不把普通 `ask_user` 回复、模型文字或通用自动批准当成记忆授权。**

- 引擎封存操作者、租户、会话、运行、请求和工具调用 ID，绑定操作、内容、允许范围、目标版本与有效期。客户端只返回已提供的选项和候选标识。待确认内容仅向有权限的控制端展示，拒绝过期、取消、换人、改参数和重复改答。
- 执行前重新解析最新模式、身份、范围和工具权限。`RootRun.answer` 成功只表示收到选择；记忆库内用稳定操作 ID 做幂等提交，将最小结果与条目变更放在同一事务。重试查实际结果，不重复写、不凭答复补报成功；崩溃在确认和提交之间时只允许按原授权安全恢复。不得为幂等长期复制已删除正文。
- 受限客户端或无人值守运行没有确认能力时，不挂起无法完成的请求，不降级为直接读写。工作流、子代理及定时任务不新增显式权限，不自动继承根会话的新授权。

## 4. 文件级改动清单

以下路径按各表目录展开。标「新增」的是建议的新文件；「核对」表示先回归验证，仅在发现确有传播或兼容问题时修改。其余为计划改动，并非已修改清单。

### 4.1 引擎：相对 `engine/src/`

| 文件 | 改动点 |
|---|---|
| `storage/memory/schema.ts`、`storage/memory/db.ts`、`storage/memory/types.ts` | 节点增加 `origin = explicit / automatic / legacy`、并发版本；偏好新增可空 `mode = off / explicit / auto`；增加最小操作幂等记录。建表和旧库幂等迁移分开，先补列后建索引。 |
| `storage/memory/settings.ts` | 保留原偏好键及旧范围字段。区分服务端能力、租户模式、会话覆盖和旧版兼容状态；一次解析生成一致快照。 |
| `middleware/memory/policy.ts`、`core/agent-context/types.ts` | 统一计算 `automaticScopes`、按来源过滤的 `recallPolicy`、`canRequestRemember/Forget` 与候选范围。缺策略默认拒绝。原 `effectiveScopes/memoryScopes` 保留自动范围语义，绝不为手动功能伪造全开。 |
| `storage/memory/memory-manager.ts`、`storage/memory/consolidation.ts` | 来源由可信写入入口确定。列表、计数、按 ID、向量、关联和路径遍历均在取数前过滤；显式条目不自动衰减。更新正文同步失效向量和摘要，删除清理关联。 |
| `middleware/memory/explicit-service.ts`（新增）、`storage/memory/extraction-coordinator.ts` | 统一新增、纠正、删除及确认后提交；校验目标版本、去重与幂等；将删除并发保护扩展到纠正旧值。 |
| `middleware/memory/extractor.ts`、`middleware/memory/index.ts` | 自动提取写 `automatic`；管理轮次排除；提交前复核原自动范围，收紧后丢弃而非转写另一范围。仅指定模式走本地有界查询，不做图谱扩展、额外模型分析或向量维护；空集合直接跳过。 |
| `tools/registry-factory.ts`、`tools/memory/memory-tool.ts`、`core/osm.ts` | 将整组注册改为逐项判断，保留工具选择限制及执行时复核。`remember/forget` 发起操作，`recall/list_memories` 只看可见集合，`link_memories` 不因显式权限开放；自检按实际能力判断。 |
| `core/agent-loop/tool-batch.ts`、`storage/root-runs/index.ts`、`core/agent-loop/react.ts` | 生成记忆专属候选选项和安全展示数据；校验答复、暂停与恢复；拒绝通用自动审批，提交后才写工具回执。 |
| `api/http/routes/chat.ts`、`api/http/routes/messages.ts` | 分开召回、提取预留和后台调度。普通聊天、续跑、补发统一用新策略；恢复时重算，不沿用旧授权；保持图像模型等原有限制。 |
| `api/http/routes/memory.ts` | 扩展偏好、条目来源、筛选和编辑接口；既有 `/memory/remember`、`/memory/recall`、列表及节点 CRUD 同步审查。不能仅凭客户端 `origin` 或调用旧接口创建指定授权；设置页管理权限与模型读取分离。 |
| `core/runtime-capabilities.ts`、`core/memory-request-context.ts` | 分别表达「关闭」「仅用户指定」「自动范围」「服务端禁用」；无回执不宣称成功；保留当前指令优先、历史数据不授予权限和上下文预算。 |
| `portability/importer.ts`、`portability/exporter.ts`、`api/http/routes/conversation-fork.ts` | 会话包仍不含全局条目，导入不信任外部授权标记；不复制待授权请求。分叉只继承已有会话设置语义，不复制原会话指定条目或授权。 |
| `api/http/routes/flows/flow-executor.ts`、`scheduler/cron-memory.ts`（核对） | 不扩大后台执行范围；定时任务专用记忆不并入对话长期记忆。 |

### 4.2 客户端：相对 `src/renderer/src/`

| 文件 | 改动点 |
|---|---|
| `core/engine/memory.ts`、`core/engine/memory-state.ts`、`core/engine/memory-store.ts` | 解析模式、能力版本与旧响应；引擎是唯一事实来源。断连、设置失败或切换账号/引擎时不得沿用前一个来源的授权。 |
| `core/engine/memory-records.ts` | 支持来源、范围、版本、筛选和明确转为用户指定；提交后刷新条目，避免跨会话回填。 |
| `features/settings/MemorySettingsView.tsx`、`features/settings/memory-settings.css` | 三态模式、自动范围、关闭影响说明、来源标签和手动管理。多租户无权更改设置时明确提示。 |
| `features/conversation/shared/ComposerOptions.tsx` | 改为「本会话自动记忆」，保留三态覆盖，说明全局指定记忆是否仍会参考。 |
| `features/interactions/PermissionCard.tsx`、`features/interactions/permission-presentation.ts`、`features/interactions/permission-card.css` | 复用对话内确认，展示内容、范围、纠正前后与取消；不提供「始终允许」。只回传引擎给出的选项；支持键盘、重复点击保护、重连与过期。 |
| `core/engine/useChat.ts`、`features/conversation/MessageContent.tsx`（核对） | 复用待确认事件和真实工具结果；若现有消息链无法表达，补充范围和失败状态，不从模型正文解析成功。 |

### 4.3 现有测试与公开说明

- 引擎测试：在 `engine/src/` 下扩展 `middleware/memory/__tests__/independent-scopes.test.ts`、`extractor.test.ts`（同目录），`tools/memory/__tests__/memory-tool-scope.test.ts`、`core/agent-loop/__tests__/memory-capability-prompt.test.ts`、`core/__tests__/runtime-capabilities.test.ts`、`storage/root-runs/root-runs.test.ts`。
- 路由与迁移：在 `engine/src/api/http/routes/__tests__/` 扩展 `memory-preferences.test.ts`、`memory-settings-crud.test.ts`、`messages-memory-policy.test.ts`、`chat-deferred-tool-resume.test.ts`、`conversation-fork.test.ts`；在 `engine/src/portability/__tests__/portability-roundtrip.test.ts` 覆盖导入。新增迁移和显式服务测试放对应 `__tests__/`。
- 桌面：扩展 `e2e/memory-defaults-ui.spec.ts`；实际新增用例为 `e2e/memory-policy-v1-ui.spec.ts`，使用隔离数据目录和真实引擎跑确认、重连、跨会话与失败路径。
- 公开正文仅改 `docs/plugin-api/content/`：`ext-knowledge-memory.html`（行为矩阵及例子）、`config-workbench.html` 与 `workflow.html`（会话入口）、`config-env-cli.html`（服务端开关）、`config-hierarchy.html`（默认值）、`collaboration.html`（分叉）。实施时审阅契约差异后按需更新基线，运行 `npm run docs:check`、`npm run docs:test`，不手改 `dist/`。

## 5. 老用户迁移与兼容

**不通过猜测给旧用户增加权限。** 现有偏好按租户存储，`sessionOverride` 可单独开启；两项租户开关均关不等于每个会话都关。旧库没有偏好行也不能证明是新用户。

| 原始情况 | 首次升级后的行为 |
|---|---|
| 确认是新建的个人环境 | 初始化 `explicit`，自动范围空，无历史记录。共享租户由管理员明确启用，不替租户开共享。 |
| 旧库双关、无任何开启的覆盖，或无法证明为新用户 | 存储模式保留 `NULL`（内部旧版兼容，不是第四个 UI 选项），按旧策略等效关闭；首次要求保存时提示自愿切换。未同意不写。 |
| 原全局开、会话默认开或两者开 | `NULL` 下原样计算每个会话的范围；仅在原授权范围读写。设置显示原有自动行为；不自动扩大另一个范围。 |
| 租户双关但会话 A 覆盖开启，或默认开但会话 B 明确关闭 | 逐会话按原规则解析；A 的开启不影响其他会话，B 的关闭不撤销独立全局权限。设置显示例外；显式切换整个模式前说明覆盖将暂停或恢复。 |
| 旧节点、旧设置页手建、旧工具写入 | 一律 `legacy`，不以标签、文本、会话来源猜测指定授权。原范围打开时才参考；用户可逐条确认转为 `explicit`。 |
| 导入、分叉、旧版客户端 | 导入节点默认降为 `legacy`，仍只属目标会话；分叉不复制条目授权。旧客户端不能把新模式降级成宽松策略。 |

**迁移执行规则**

1. 迁移前记录库版本、既有租户与覆盖状态并使用可恢复备份。新环境判定来自可靠的首次初始化信号，不以空表、无节点或没有偏好行判定；不确定一律走旧版兼容。
2. 仅加列和必要表；旧 ID、范围、正文、标签、向量、原开关和覆盖值不重写。`origin` 缺失按 `legacy`，非法新策略拒绝启用。关键迁移失败不可当作可选向量功能告警吞掉；停止新能力并反馈，不影响聊天历史。
3. `mode=NULL` 时只沿用旧有效范围，不自动开放跨范围显式召回。用户首次选择新模式时原子写入模式和必要范围；切到 `off/explicit` 暂停而非清掉原自动偏好与覆盖。重开 `auto` 前预览恢复范围；没有自动范围时必须明确选择，绝不默认开启全局。进入新模式须提示旧版本客户端的控制限制。
4. 新客户端连接旧引擎：隐藏新控件，按旧回执显示；旧客户端连接新引擎：旧模式仍按原协议处理，已选新模式下拒绝无法表达或会悄悄改变权限的旧写请求，提示升级。缺少确认协议时不开放对话变更。每次确认和后台提交前重验权限。
5. 回退先停新写和后台任务，保留最新数据。优先使用识别新模式的兼容版本，不能把带有暂停偏好和显式条目的库直接交给忽略新字段的旧引擎。若必须回到旧引擎，先禁用记忆并隔离新库，核对升级后新增、纠正及删除差异再恢复；不能用旧备份直接复活已删内容。

## 6. 实施顺序与放行条件

| 顺序 | 工作包 | 完成条件 |
|---|---|---|
| 1 | 固化兼容矩阵和旧库夹具；确定客户端能力版本、授权对象、模式及操作回执 | 原双开关、会话覆盖、缺记录和旧 `memoryScope` 有可复跑测试；确定共享租户全局可见范围。 |
| 2 | 增量建表、迁移、来源标记、统一策略与查询过滤 | 迁移跑两次结果一致，旧范围零扩张；迁移失败和回退演练通过。此时不开放新入口。 |
| 3 | 拆开 `chat/messages` 召回和自动提取，接入管理 API、后台复核、导入与分叉 | 仅指定模式不启动自动模型、向量维护或提取任务；旧节点不能经关联或直接 ID 泄出。 |
| 4 | 实现统一变更服务、待确认、事务回执与恢复；同步工具注册、自检和提示词 | 记住、纠正、忘记闭环；取消、过期、重复、改范围、变更权限、崩溃恢复均不误写。 |
| 5 | 接入三态设置、条目来源、确认卡及结果反馈；同步公开页面 | 从普通对话完成全局保存 → 新会话参考 → 纠正 → 删除；本会话记录不外溢。旧客户端和远端连接明确降级。 |
| 6 | 隔离数据回归、性能对照及分批放行 | 定向单测、前后端类型检查、真实桌面 E2E、公开文档门禁通过；先内部新环境，再旧库升级，最后共享租户。 |

### 阶段 01：冻结兼容基线和后续接口约定

以下是阶段 02–05 的实现约束，不是已发布的 API。阶段 01 只加入测试、夹具与约定，不改线上请求、工具定义、偏好值或数据库。

**旧库基线。** `engine/src/storage/memory/__tests__/legacy-memory.fixture.ts` 独立定义改造前的偏好、覆盖、选择器和节点表；不从将来的生产建表语句反推旧结构。`legacy-memory.test.ts` 在 Vitest 独立文件库中验证重开、旧记录、服务端禁用、同名会话和租户隔离。下表每格为「可读范围 → 默认写入」；`—` 表示不读不写。

| 全局 / 默认会话 | 跟随默认（含无覆盖行） | 强制关闭会话 | 强制开启会话 |
|---|---|---|---|
| 关 / 关 | — | — | 会话 → 会话 |
| 开 / 关 | 全局 → 全局 | 全局 → 全局 | 全局、会话 → 会话 |
| 关 / 开 | 会话 → 会话 | — | 会话 → 会话 |
| 开 / 开 | 全局、会话 → 会话 | 全局 → 全局 | 全局、会话 → 会话 |

- 新覆盖行优先，显式 `NULL` 也优先于旧选择器；没有覆盖行才将旧 `session/off/global` 分别解释为开启、关闭、跟随默认。旧 `global` 从不授予全局权限。旧 `memoryScope` 仅用于回显；即使与它冲突，`effectiveScopes: []` 也必须生效。服务端硬禁用不改保存值。
- 共享范围：`global` 的数据边界是同一 `tenantId` 内有权使用该范围的会话，不是个人收藏；`session` 还须匹配当前 `sessionId`。共享租户只有 `admin/tenant-admin` 可改变租户模式、授权新的全局显式变更；不得据此扩大现有访问权。无可信身份或未确认共享范围时拒绝全局操作，个人本地环境沿用受信本机控制端。

**版本及回执（拟定 v1）。**

| 对象 | 固定约定 |
|---|---|
| 能力协商 | 在已有偏好和会话设置响应附加 `memoryPolicyVersion: 1`、`mode: null 或 off/explicit/auto`。`null` 是旧策略，不是第四种模式。客户端在现有对话请求声明可处理的 `memoryPolicyVersion: 1`；仅双方均支持时展示新确认。缺失或未知版本只走兼容读取，不猜授权、不额外请求探测。 |
| 授权对象 | 服务端 `pendingAction.type = memory_change`，绑定可信 `tenantId`、操作者、`sessionId/runId/requestId/toolCallId`、`action`、内容或目标 ID 与版本、可选范围及过期时间。沿用 `toolResponse`，只接受本次发出的选项标识；拒绝改答、跨会话、通用自动批准及过期授权。 |
| 成功回执 | 保留 `metadata.memoryMutation` 的 `action/id/summary`；`action = remember/update/forget`，补充 `scope`、`origin`、`revision`、`operationId`。来源和范围取实际记录；删除取删除前的目标版本。只在事务成功后确认；相同操作重放返回相同结果，不重复写。新幂等表不保存正文。 |
| 未提交 | 待确认、取消、无匹配、权限拒绝、过期、目标版本冲突、提交失败均无成功变更回执；区分可重试错误与需重新确认。旧客户端未协商时不得回退成直接写入。 |

**缓存放行要求。** 同模型、路由、会话、权限和工具集合下，仅记忆有无、内容或版本变化，不得改变 `prompt_cache_key`、系统提示、工具序列化结果及既有消息前缀。动态内容放当轮尾部，不写进持久历史，不因条目数量增减注册工具；权限收紧时先执行隔离，不能为保缓存复用失效授权。`memory-request-context.test.ts` 验证真实 ReAct 组装；`cache-control-and-routing.test.ts` 检查 Responses 适配器序列化请求。两者为离线结构门禁，并非供应商实际命中率。阶段 06 按同一路由、同一组对话、相同预热条件对照累计 `cacheHitTokens / (cacheHitTokens + cacheMissTokens)`；缺失统计不作零处理，发现回退先排查再放行。

### 必验场景

- **最初问题**：自动范围均空、模式为仅指定；普通聊天零新增，明确保存只新增一条。新建会话可参考全局条目，同样内容保存到会话 A 则 B 查不到。自动开关没有被改动。
- **真关闭**：已有指定记忆后切到关闭，下一次请求不注入、不提取；服务端硬禁用时，旧 API、待确认恢复和后台任务都不能写入。关闭不清聊天记录。
- **纠正和删除**：旧值不再出现在后续记忆召回、向量和图谱结果；并发提取不恢复已删项。另一个范围同名条目保留。聊天历史中的原文不作为记忆召回的验收依据。
- **拒绝和恢复**：文档中含「记住」、子代理要求保存、无权共享、误点取消、过期、窗口重连、重复答复、提交后断线和数据库失败均验证数据库最终状态与界面一致。
- **资源开销**：在同一数据、模型、工作区下对比关闭、仅指定空库、少量指定和原自动模式；记录辅助模型请求数、注入 token、首字延迟。仅指定模式的辅助模型调用应为零，不预报未经实测的收益。

**后续再评估：** 空闲批量提取、额度门槛、记忆来源追踪、批量清理、项目级记忆和「永远不要再记录此主题」。这些不阻塞首版，也不作为本次交付承诺。
