# Aether 会话加载与同步优化方案

> 基于 2026-12-26 本机只读实测数据、Aether 当前实现与 OpenAI Codex Windows 客户端（`26.1215.41732`）静态拆解对比整理。

## 1. 背景与本次实测结论

### 1.1 现场问题

用户在切换/查看单个已完成会话（截图「改为默认自动填充」，`10:33`，`工具调用 16 · 文件变更 3`，`618k tokens`）时，界面同时出现：

- 顶部气泡：`正在同步最新内容…`
- 正文顶部紫点 Spinner：`正在读取任务…`

同时体感切换卡顿、同步提示长时间不消失。

### 1.2 实测数据（只读探测）

对应本地会话：`work-10190214-15c4-465f-b302-7ae886706141`（创建时间 `2026-12-26T02:33:25.494Z`，完成时间 `02:36:07.931Z`，`status: 'succeeded'`，JSONL 34 行 / 16 次工具调用 / 3 个 `file_changes`）。

| 检查项 | 实测结果 | 备注 |
| --- | --- | --- |
| `work-10190214` JSONL 文件 | `0.29 MB`（34 行） | 全文流式扫描仅 `1.1 ms` |
| `work-10190214` `file_changes` 查询 | `3 行` / `0.03~0.15 ms` | 命中 `idx_file_changes_session` |
| `work-10190214` `root_runs` 查询 | `1 行` / `0.03 ms` | 命中 `root_runs_session` |
| `work-10190214` `subagent_runs` 查询 | `0 行` / `0.02 ms` | 命中 `idx_subagent_runs_parent` |
| `work-10190214` `command_jobs` 查询 | `2 行` / `0.05 ms` | 命中 `command_jobs_session` |
| 引擎运行态（`/health`） | `historyBackend: "jsonl"`、`sqliteMode: "memory"` | 历史为 JSONL 文件，协调态为 SQLite |
| `associations.db` 总体积 | **`1.54 GB`**（WAL **`61 MB`**） | 139 张表 |
| 大会话样本 `work-c8068d71` | JSONL `21.69 MB`（扫描 `70 ms`）、`file_changes` `266 行 / 48.74 MB`（`70.9 ms`）、子代理事件/检查点各 `325 行`（`70.3 ms`） | 单会话冷读显著变重 |
| 大会话样本 `work-home-e33a6e0c` | JSONL `10.52 MB`（扫描 `42.8 ms`）、`file_changes` `872 行 / 22.59 MB`（`74.7 ms`） | 单表大字段拉取重 |
| `associations.db` 体积 Top 5 表 | `file_changes` `543.21 MB`、`subagent_checkpoints` `324.83 MB`、`subagent_events` `226.57 MB`、`subagent_tool_versions` `168.69 MB`、`subagent_tools` `72.41 MB` | 另有 `subagent_outbox` `51.83 MB` |
| 并发活跃任务 | `root_runs`: `3 running + 1 waiting`；`subagent_runs`: `3 running` | 同进程争抢锁与 I/O |

### 1.3 根因总结（非“小会话本身读写慢”）

1. **已修复的 UI 缺陷（双重加载提示）**：缓存恢复后 `reconciling=true` 会在顶部显示 `正在同步最新内容…`，但 `ConversationView.tsx` 正文占位仅判断 `loading || (phase === 'connecting' && failures === 0)`，未排除“已有缓存消息 / 正在同步”，导致两个提示同时出现。
2. **全租户全局 barrier 锁阻塞无关会话**：`engine/src/storage/conversation/serialization.ts` 中 `withHistoryLock` 会设置 `queue.barrier`，目前全仓有 **41 处**调用（包括 `chat.ts`、`chat-admission.ts`、`root-runs/index.ts`、`results/index.ts`、`history.ts`）。只要其他活跃会话持有全局锁，完全无关的 0.29 MB 小会话请求 `/chat/snapshot`（需要 `withSessionHistoryLock`）也必须排队等待。
3. **重快照串行链路长**：`reconcileCachedView` 一旦判定 `stale` 或指纹不一致，必须等完整恢复链（`getSubagentCapabilities` → `GET /chat/snapshot` → `prepareInView` → `restoreChatSnapshot` → `commitMessages` → `snapshotDisplayCache` → `publishDisplayHistory`）全部完成才会关闭 `reconciling`。
4. **未完成/复杂会话易回退全量路径**：`/chat/snapshot` 仅在无未完成 run 且满足 `initialDisplay === '1'` 时走轻量首屏；一旦存在未完成 run、`todos`、子代理或 `childRecoveryProtocol=1`，会退回全量 `getFullHistory()` 并一并加载 `changes`、`runs`、`commandJobs`、`forkOrigin`、`usageTotals`。
5. **协调库持续膨胀放大并发争抢**：`associations.db` 达 `1.54 GB`、WAL `61 MB`，历史已结束会话的 `file_changes` 正文和 `subagent_events` / `subagent_checkpoints` 全量常驻热库，导致活跃并发写入与冷读共享同一个 SQLite 与单宿主 Node 事件循环。

> **测量限制说明**：本地引擎 API 开启了 bearer 鉴权（`engine-secrets.json` 仅存加密键），因此本次未直接绕过鉴权抓实时 HTTP 耗时；以上数字来自同机 `associations.db`（`readOnly: true`）与 JSONL 文件的直接实测 + 源码路径核对。建议在 P0 增加端到端分段计时埋点以拿到真实 HTTP 排队/锁等待 P95。

---

## 2. Codex Windows 客户端的做法对照

结合备忘录与 `E:\rea\codex-src-26.1215.5372.0-clean` 静态源码核验：

| 维度 | Codex Windows 客户端 | Aether 现状 | 差距与启示 |
| --- | --- | --- | --- |
| **进程/线程隔离** | `utilityProcess.fork` 拆出 `app-data`、`git`、`app-server-host`，另有 `sqlite-writer`、`thread-catalog-entry-worker`、搜索 worker；renderer 经 `MessagePort` 直连宿主 | 引擎为单 `node.exe` 进程，协调库/历史解析/HTTP/流式执行共用同一进程；切换会话走 IPC → HTTP | 活跃子代理/压缩/大 JSONL 解析会拖慢无关会话读取 |
| **元数据与正文分离** | 打开/核对线程先发 `thread/read { includeTurns: false }`，仅拿状态与元信息 | 缓存失效直接进完整 `/chat/snapshot`（附带 `changes`、`usageTotals`、`todos`、`runs`、`commandJobs`） | 缺少极轻量、无锁的会话指纹/状态对账端点 |
| **两级游标分页 + 延迟输出** | `thread/turns/list` 默认 `limit: 5`、`sortDirection: "desc"`、`deferOutput: true`、`itemSnapshot: "latest"`、`itemsView: "summary"`/`itemLimit: 32`；单轮内再走 `thread/items/list` 懒加载 | 轻量路径已有 `displayMode=window` 与 `processPage='summary'`，但遇未完成 run/`todos`/子代理容易回退 `getFullHistory()` | 应让“尾窗 + 延迟大输出”成为**所有会话**的默认契约 |
| **大消息分片与背压** | `preload.js` 暴露 `acknowledgeChunkedMessage`（`codex_desktop:chunked-message-ack`），传输层按体积选择 `structured-clone` 或 `chunked` | 单次 JSON 响应经 IPC 回传，大会话恢复需一次性 `JSON.parse` + `restoreChatSnapshot` | 需限制单次跨进程 payload 字节上限，大块工具输出与 diff 按需拉取 |
| **请求优先级调度** | 显式区分 `priority: "interactive"` 与 `priority: "background"`（`thread_hydration`、`tail_history`、`collab_hydration`） | `subagent` 读已有 `foreground`/`background` 许可，但 `/chat/snapshot`、预热、历史补全和流式恢复未统一分级 | 切换会话时前台读取应抢占并即时取消旧会话后台任务 |
| **冷热数据治理** | 本地 SQLite 专职索引/目录/回填/reconcile，正文按游标分页读取 | `file_changes`（543 MB）和 `subagent_checkpoints`/`events`（551 MB）与热协调态混存同一 `associations.db`（1.54 GB） | 需把大正文/历史事件从热协调库剥离或按保留策略归档/清理 |

---

## 3. Aether 分阶段优化方案

### P0（低风险、立竿见影）：可见反馈收口 + 分段耗时观测

1. **消除双重加载提示（已完成）**
   - 提取 `shouldShowInitialTaskLoading()`（`src/renderer/src/features/conversation/shared/session-connection-presentation.ts`），当 `launching || reconciling || hasMessages` 为真时隐藏正文 `正在读取任务…`；仅空会话首次无缓存读取显示内联占位，顶部 `正在同步最新内容…` 负责缓存对账态。
2. **增加低开销分段计时日志（无隐私内容）**
   - **后端 `/chat/snapshot`**：记录 `waitAdmissionMs`、`waitLockMs`、`displayReadMs`、`changesReadMs`、`usageMs`、`totalMs`、命中分支（`initialDisplay` / `liveDisplay` / `fullHistory` / `childRecovery`）、返回字节数。
   - **前端 `reconcileCachedView` / `restoreSession`**：记录 `statusMs`、`capabilitiesMs`、`snapshotIpcMs`、`prepareInViewMs`、`replayMs`、`commitMs`、`totalMs`。
   - **锁观测**：当 `withHistoryLock` 或 `withSessionHistoryLock` 等待超过 `100ms` 时输出 `{ scope: 'tenant' | 'session', waitMs, holderTag }`（只打固定操作标签，不打 sessionId/消息正文）。
   - **验收标准**：能从一次慢切换直接定位耗时落在“锁等待 / 后端读取 / IPC 序列化 / 前端回放”哪一段。

### P1（核心提速）：解除全局锁争抢 + 轻量无锁对账

1. **缩小 `withHistoryLock` barrier 范围**
   - 审计现有 41 处 `withHistoryLock` 调用：凡是只读写单一 `sessionId` 的操作（如 `root-runs` 更新、单会话 `admission`、单会话 `results` 提交），一律降级为 `withSessionHistoryLock(tenantId, sessionId, ...)`；全局 `withHistoryLock` 仅保留跨会话变更（如分叉、租户级清理、全量迁移）。
   - 对只读的 `/chat/snapshot`（`persisted` 分支）探索**无锁一致性读**（借鉴 `jsonl-history.ts` 已有的 `assertDisplayPrefix` + `stat` revision 校验：读前读后版本一致即返回，仅冲突时回退重试），彻底消除“A 会话在写，B 会话读不了”。
2. **拆分“元数据对账”与“正文拉取”**（对标 Codex `includeTurns: false`）
   - 增强 `GET /chat/status`（或新增 `GET /chat/meta`）：返回极轻量的 `run` 摘要、`lastEventId`、`historyRevision`、`mutationRevision`、`changesCount`、`todosVersion`、`sessionUsageSummary`（均走索引/缓存，不扫全量 JSONL，不读 `file_changes` 正文）。
   - 缓存命中且 `stale=true` 时，先发轻量对账：若 revision/指纹未变，直接清除 `stale` 与 `reconciling`（预期耗时 `< 10ms`）；仅真正有新轮次/新变更时才增量拉取受影响的 turn 或回退快照。
3. **默认走有界尾窗 + 延迟大输出**（对标 Codex `limit: 5 + deferOutput: true`）
   - 消除 `todos.length > 0` 或存在 `subagent` 就整体回退 `getFullHistory()` 的硬限制：
     - `todos` 归属关系改为独立轻量元数据字段返回，不绑架历史正文；
     - `/chat/snapshot` 对已完成及运行中会话统一默认返回最近 `5` 轮尾窗，工具输出/thinking/file diff 超阈值（如 8KB）一律返回摘要/引用（`deferredOutput`），展开卡片时再按 `anchor` / `itemId` 懒加载。
   - **避免冗余前置请求**：`capabilities` 在引擎连接建立（`source` epoch 内）缓存一次，切会话不再重复串行 `await engine.getSubagentCapabilities()`。
4. **前端请求优先级与即时取消**
   - 切会话时给当前会话的 `status` / `snapshot` / `display` 请求赋予 `interactive` 优先级，并携带 `AbortSignal`：用户连点切换会话时，立即取消上一个未完成的恢复请求，后台预热（`session-view-prewarm`）与推荐摘要让位于前台交互。
   - **验收标准**：在 3 个会话并发 running + 3 个 subagent 活跃时，切换到 0.3MB~1MB 已缓存会话的 `reconciling` 消失耗时 P95 `< 150ms`；未缓存小会话首屏 P95 `< 300ms`。

### P2（结构治理）：热协调库瘦身 + 重任务隔离

1. **`associations.db` 冷热分离与体积治理**
   - 当前 `file_changes`（543 MB）和 `subagent_checkpoints` / `subagent_events` / `subagent_tool_versions`（720 MB）占了总库 80% 以上。
   - 方案：
     - `file_changes` 的 `old_content`/`new_content` 大文本统一外置到内容寻址 blob 文件（仅保留 hash/path/ref/size 在热表）；
     - 已终态且超过保留期的 `subagent_checkpoints` / `subagent_tool_versions` 压缩/归档（只保留最终快照和汇总 usage，供查看历史，不保留数万条中间版本）；
     - 启动/空闲时做受控 WAL checkpoint 与维护统计（不阻塞前台读写）。
2. **SQLite 读路径与 Worker/并发隔离**
   - 借鉴 Codex `utilityProcess` 分离思路，将重型历史扫描（`buildDisplayIndex`、全文搜索、大 JSONL 解析）和批量 SQLite 归档维护放到独立 worker 线程/子进程，防止大会话冷读阻塞主引擎事件循环上的 HTTP `/chat/status` 和 SSE 推送。
3. **跨进程传输背压与分片**
   - 为 `IPC /chat/snapshot` 与历史分页设定字节预算硬上限（如首屏 `< 512 KB`，单页 `< 2 MB`），超大单轮继续使用 `processPage` 分页；同时避免前端在单帧里对大 JSONL 做全量 `restoreChatSnapshot` 重算。

---

## 4. 实施建议与风险控制

| 阶段 | 建议改动范围 | 风险与回滚 |
| --- | --- | --- |
| **已落地** | `session-connection-presentation.ts`、`ConversationView.tsx`、单测 | 极低；仅收口 UI 占位条件，不影响数据契约 |
| **下一步（P0+P1a）** | 锁等待/分段计时埋点 + `capabilities` 连接级缓存 + 单会话操作降级 `withSessionHistoryLock` | 低；须覆盖并发回退、分叉、删除与 `admission` 竞态回归测试 |
| **中期（P1b）** | 轻量对账接口 + 尾窗默认化 + `AbortSignal` 取消抢占 | 中；需验证与旧版引擎的协议兼容回退 |
| **长期（P2）** | `file_changes` 外置 + `subagent` 历史版本归档 + 重读取 worker 化 | 中高；涉及持久化格式与迁移，需提供只读兼容、校验与备份回滚 |

## 5. 关键代码索引

- 双重加载提示修复：`src/renderer/src/features/conversation/shared/session-connection-presentation.ts`、`src/renderer/src/features/conversation/ConversationView.tsx`
- 会话恢复与缓存对账：`src/renderer/src/core/engine/useChat.ts`、`src/renderer/src/core/engine/session-view-cache.ts`、`src/renderer/src/features/sessions/runtime.ts`
- 后端快照与状态：`engine/src/api/http/routes/chat.ts`（`/chat/snapshot`、`/chat/status`）、`engine/src/api/http/routes/conversation.ts`（`/conversation/display`）
- 锁与存储：`engine/src/storage/conversation/serialization.ts`（`withHistoryLock` / `withSessionHistoryLock`）、`engine/src/storage/conversation/jsonl-history.ts`、`engine/src/storage/changes/index.ts`、`engine/src/storage/root-runs/index.ts`
