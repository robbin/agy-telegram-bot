# Wanda 记忆管理与历史检索机制升级设计稿

本文档定义 Wanda 记忆管理与历史检索能力的五期演进蓝图，作为后续分期实施与验收的正式设计基线。

## 一、设计定位与核心原则

目标定位：把 Wanda 做成“找得到、改不乱、知道何时需要用户确认”的轻量共享大脑，而不是重型全功能 Agent 框架的缩小版。

Wanda 站在官方 `agy acp` 之上，不接管底层 LLM 主循环与工具调度器。所有设计必须守住以下工程红线：

1. 零新增 npm 依赖：继续依赖 Node 24 原生能力与现有极简代码库，不引入重型 MCP SDK 或外置记忆插件总线。
2. 人类可读的单一事实源：长期记忆以 `MEMORY.md` 为唯一正文来源，对话历史以 `history/YYYY-MM.jsonl` 为唯一归档来源；未来即使增加索引，也仅作可删除、可重建的派生缓存。
3. 最小惊讶与诚实边界：不宣称文件锁能挡住原生编辑工具，不把 `runIsolatedTask` 冒充为只读沙箱，不把最佳努力的 JSONL 追加说成强事务日志。
4. 通道一致、职责解耦：Telegram 网关与 Paseo `acp-proxy` 共享同一套业务核心与安全边界，但绝不往短生命周期的透明代理里塞后台调度器或计费逻辑。
5. 安全与授权从严：继续沿用 Wanda 现有的路径白名单、符号链接/硬链接防护、脱敏与显式人工确认传统；未经验证可彻底隔离原生写入旁路前，不开放无人值守自动写记忆。

## 二、核心技术决策表

| 议题 | 最终决策 | 决策依据 |
| --- | --- | --- |
| 陈述句事实、三层保质期路由、主动先查历史 | 采纳（Phase 1） | 改文案即见效，零权限风险；需强调仅在相关时查历史，避免无意义检索 |
| 禁写临时故障负面结论 | 修正后采纳（Phase 1） | 禁止永久化“某工具不可用”的临时故障推断，允许保留已验证的版本/协议硬限制 |
| `AcpProxy` 补齐 `session/resume` 跟踪 | 前置必做（Phase 1） | [proxy.ts](../src/acp/proxy.ts) 此前仅跟踪 `session/new` 和 `session/load`，未覆盖 `session/resume` |
| 历史归档补充稳定事件 ID 与来源分类 | 前置必做（Phase 1） | [session-manager.ts](../src/bridge/session-manager.ts) 的 `promptMemory` 会以普通用户消息入档，且缺少稳定消息锚点 |
| SQLite FTS5 索引 | 延后（Phase 5 可选） | Node 24.18.0 + 内置 SQLite 3.53.1 实测：`unicode61` 和 `trigram` 对两字中文（如“记忆”）均不命中；小体量下预算受限的确定性子串扫描更稳更准 |
| 轻量本地 stdio MCP（`wanda mcp`） | 采纳（Phase 2） | 共用检索核心，先提供 CLI，再加极简只读 MCP；保留 CLI 降级通道以防上游 MCP 工具预算截断风险 |
| `session_search` 四种查询形态与时间窗 | 采纳（Phase 2） | 聚焦发现、会话内检索、稳定锚点滚动、近期浏览；时间窗按消息时间界定；`scheduled` 采用分桶降权 |
| `adaptive` 自动展开、`AND -> OR` 放宽、搜索回声识别 | 延后（Phase 5 可选） | 属于检索体验增强，先保证基础锚点、范围和中文子串召回正确 |
| `memory` 工具锁、原子写、字节预算 | 采纳（Phase 3） | 明确定位为协作式写入保护 + `version` 乐观并发检查；按最终 UTF-8 字节数计 16 KiB 上限 |
| 拆分 `USER.md`、引入 `§` 分隔符、自动模糊编辑 | 不做 | 16 KiB 规模下拆文件只增路由歧义与双锁复杂度；保留单一自由格式 `MEMORY.md`，模糊匹配最多做只读候选提示 |
| 敏感信息与注入扫描 | 采纳（Phase 3） | 定位为写入与加载两端的辅助检测，不作为完备安全证明；报错绝不回显敏感原文 |
| 后台复盘默认自动安全 `add` | 不采纳为默认行为 | 即使只增不删，错误偏好、误判授权或未核验结论也会污染后续会话；默认只产待审提案（Pending Proposal） |
| 复盘调度放入 `acp-proxy` | 不做 | 代理生命周期随客户端启停，多代理竞争消费且不应引入模型调用与计费 |
| 独立复盘执行器 + 待审提案闭环 | 采纳（Phase 4） | 先以人工触发的一次性执行器落地；证明可禁用原生写入旁路后，再在 Phase 5 评估自动调度 |
| 外置多 provider 插件总线、每轮 `prefetch`、全量工具输出入库 | 不做 | 越过轻量 ACP 代理边界，复杂度与存储体积不匹配 Wanda 定位 |

## 三、总体架构视图

```mermaid
flowchart TD
  TG["Telegram 网关 (SessionManager)"] --> Core["共享大脑业务核心 (bridge/*)"]
  PX["Paseo 代理 (AcpProxy)"] --> Core
  CLI["CLI 子命令 (wanda history / memory / review)"] --> Core
  MCP["极薄 stdio MCP (wanda mcp)"] --> Core

  Core --> MEM["MEMORY.md (单一自由格式长期记忆)"]
  Core --> HIS["history/YYYY-MM.jsonl (可读归档事实源)"]
  Core --> ST["受保护状态目录 (state.json / cron-state / review-state / proposals)"]
  Core -. "Phase 5 按需派生" .-> IDX["可重建搜索缓存 (SQLite trigram)"]

  TG --> AGY1["agy acp (挂载只读/协作 MCP)"]
  PX --> AGY2["agy acp (保留原有 mcpServers + 附加 wanda-brain)"]
```

## 四、五期分步实施规格

五期严格解耦，每一期都可以独立合入、独立测试、独立交付价值，不把高风险项捆绑在前置阶段。

### Phase 1：Prompt 纪律升级与归档事实基础

目标：零新增工具、零权限变化，先补齐模型行为纪律和历史日志的数据质量，为后续检索与复盘打地基。

#### 1.1 Prompt 与双语整理指令升级

修改 [instructions.ts](../src/bridge/instructions.ts) 与 [i18n.ts](../src/i18n.ts)：

- 陈述句纪律：明确要求长期记忆只写陈述句事实（如“用户偏好简洁回复”），不写祈使句指令（如“总是简洁回复”），避免在后续会话覆盖当次用户指令。
- 三层保质期路由：短期/一周内会过期的细节留给历史归档；可复用的多步做法与特定任务踩坑归入 Skill（仍严格保留逐次确认，不自动建技能）；仅跨所有任务长期成立的事实、偏好与关键决策进入 `MEMORY.md`。
- 故障断言边界：禁止把未解决的临时环境错误、瞬时故障推断（如“某工具不可用”）写入长期记忆或技能；允许记录经验证的确定性版本/协议约束。
- 主动召回提示：当用户提及过去讨论或明显依赖跨会话背景时，先查历史再回答，不盲目反问；普通无关请求不强行搜索。

#### 1.2 补齐 `AcpProxy` 的 `session/resume` 跟踪

修改 [proxy.ts](../src/acp/proxy.ts)：

- 在 `upstream` 与 `downstream` 中统一跟踪 `session/new`、`session/load` 和 `session/resume`。
- 明确区分两个行为：`session/new` 标记 `instructionsPending = true`（首轮注入冻结记忆与指令）；`session/load` 与 `session/resume` 登记会话映射以便继续归档历史与后续挂载 MCP，但绝不重复注入首轮冻结记忆。

#### 1.3 历史归档 schema v2 与来源分类

修改 [history.ts](../src/bridge/history.ts) 与调用方：

- 新追加记录增加向后兼容字段：
  - `v`: `2`
  - `id`: 稳定事件 ID（例如时间有序或高熵随机标识），作为后续精确锚点的唯一标识。
  - `origin`: 受信来源分类，枚举为 `interactive`（普通交互）、`scheduled`（定时任务）、`memory_consolidation`（水位按钮触发的整理指令及其回复）、`review`（未来复盘任务产物）。
- 修复现有缺口：[session-manager.ts](../src/bridge/session-manager.ts) 的 `promptMemory()` 显式标记 `origin: "memory_consolidation"`，其对应助手回复也沿用同一 `origin`，不再混入普通用户输入流；定时任务归档显式标记 `origin: "scheduled"`；普通交互与代理对话标记 `origin: "interactive"`。
- 并发追加与残缺尾部语义：
  - 统一所有 Wanda 写入者经由同一协作式追加入口；锁等待有界（若采用轻量协作锁，超时即降级并记日志，绝不阻塞消息转发）。
  - 明确文档与代码注释语义：JSONL 是“Wanda 观察到的脱敏对话归档”（单条截断 16,000 字符、不含完整工具输出），非强事务日志；读取时遇到残缺尾行或畸形行只跳过并保持邻接隔离，禁止检索或索引器自动修改原归档文件。

#### Phase 1 验收标准

- 现有权限模型、状态文件版本（`state.json` v1）完全不变。
- Paseo 侧通过 `session/resume` 恢复的会话能正常归档且不重复注入 `BOT.md`/`MEMORY.md`。
- 旧月份 v1 JSONL 与新月份 v2 JSONL 无缝共存，`/history` 正常读取。
- `promptMemory` 触发的对话（用户整理指令及该轮助手回复）带有 `origin: "memory_consolidation"` 标记。

### Phase 2：只读历史检索核心、CLI 与极简只读 MCP

目标：让 Agent 拥有跨会话“找得到”的一等能力，先跑通确定性子串检索与安全挂载，再决定是否需要加速索引。

#### 2.1 共用只读检索核心

抽取并增强独立查询模块（如 `src/bridge/history-query.ts`），作为 Telegram `/history`、CLI `wanda history` 与 MCP `session_search` 的唯一实现：

- 检索引擎：第一版坚持预算受限的确定性子串扫描（兼容 2 字中文、中英混排、标点与标识符，不做容易误伤中文的分词器替换）；延续文件数与字节数硬预算，超预算明确返回 `budgetReached: true`。
- 四种统一查询形态：
  1. 关键词发现：`query`（支持空格分隔多词全匹配、可选受限正则，返回匹配消息摘录与会话元数据）。
  2. 会话内检索：`query` + `sessionId`（限定在单个会话内按时间定位命中）。
  3. 锚点上下文滚动：`sessionId` + `anchor` + `window`（默认 `window = 5`，上限 `20`，单条返回正文受控截断，前后标注 `hasBefore`/`hasAfter` 供翻页）。
  4. 浏览近期会话：无 `query` 且无 `sessionId`，按最近活动时间列出近期会话摘要（时间、来源通道、`cwd`、首末句预览、消息数）。
- 锚点与会话边界：
  - v2 记录锚点直接使用 `id`；旧 v1 记录按“月份文件名 + 字节偏移 + 内容短哈希”生成不透明锚点（例如 `v1:2026-12:18432:a1b2c3d4`），不改写旧 JSONL。
  - 锚点读取严格校验目标记录确实属于传入的 `sessionId`，防止越会话拼接读取；无 `sessionId` 的历史记录按独立降级组处理，绝不把所有 `chatKey: "paseo"` 的无 ID 记录混成同一会话。
- 时间窗与降噪：
  - 支持 `after` / `before`（ISO 日期时间或 `24h` / `7d` / `2w` 相对时间），严格按消息 `ts` 过滤，并在响应中回显实际解析出的 UTC 时间边界。
  - 简化的 `scheduled` 降权：扫描阶段为交互来源与 `scheduled` 来源分桶收集，保证 `scheduled` 命中不会提前塞满候选配额而挤掉真实对话；默认过滤 `memory_consolidation` 和 `review` 来源（可显式放开）。
  - 可选 `excludeSessionId`：不假设自动排除当前会话，也允许显式关闭（因为 Wanda 无法感知 `agy` 内部 `/compact` 移出了哪些上下文）。

#### 2.2 CLI 与极薄 stdio MCP 适配

- CLI 入口（新增到 [cli.ts](../src/cli.ts)）：
  - `wanda history search [options]` / `wanda history scroll ...` / `wanda history sessions ...`
  - 同时作为人工诊断工具和 MCP 不可用时的标准降级通道。
- 极薄 stdio MCP（`wanda mcp`，初期只读）：
  - 零 npm 依赖，复用 [proxy.ts](../src/acp/proxy.ts) 已经验证过的 NDJSON / JSON-RPC 帧读取与串行背压写入模式。
  - 严格遵守 `stdout` 纯协议输出、所有日志走 `stderr`、不输出环境值或原始敏感正文。
  - 本期仅注册 1 个精简 schema 工具 `session_search`（减少 token 占用并规避上游 ACP MCP 工具预算截断风险）。
  - 脑目录与允许根路径全部由启动配置绑定，工具参数绝不接受任意路径。

#### 2.3 ACP `mcpServers` 挂载规范与上线门槛

同时覆盖 [client.ts](../src/acp/client.ts)（Telegram 网关）与 [proxy.ts](../src/acp/proxy.ts)（Paseo 代理）：

- 保留服务名：固定为 `wanda-brain`（可通过配置项关闭自动挂载，如 `WANDA_MCP_ENABLED=false`）。
- 代理改写规则：
  - 仅在 `session/new`、`session/load`、`session/resume` 中附加 `wanda-brain`，完整保留上游原有 `mcpServers`、未知字段、原始请求 ID 与帧大小上限；畸形请求原样透传由上游拒绝。
  - 若请求中已存在同名 `wanda-brain`：命令、参数与作用域完全一致则去重；配置不同则记录明确冲突并拒绝静默替换。
  - 启动命令必须使用可信安装目录下的绝对 Node 路径与入口路径（不依赖工作区 `PATH` 或 shell 拼接）。
  - 最小环境变量白名单：仅向 MCP 子进程传递 `DEFAULT_CWD`、`ALLOWED_CWD_ROOTS`、`STATE_FILE`、`HISTORY_ARCHIVE_ENABLED` 等必需 brain 变量；绝不加载整份 `.env`，绝不传递 Telegram Token 或宿主无关凭据。
  - 故障降级：MCP 启动失败或异常退出不得阻断正常聊天，不自动重放 `session/new`。

#### Phase 2 上线前必须通过的实机验证门槛

在合并 Phase 2 前，必须用端到端冒烟测试实证以下 4 件事：

1. `session/new`、`session/load`、`session/resume` 传入 `mcpServers` 后，模型在真实会话中可见并能成功调用 `session_search`（重点核查上游 ACP MCP 工具预算丢失问题）。
2. 对同一活跃会话再次 `load`/`resume` 时，MCP 子进程不会泄漏僵尸进程或重复挂死。
3. 同名服务与用户全局 MCP 配置的优先级表现明确可控。
4. `agy` 退出或 `session/close` 后，`wanda mcp` 子进程随 EOF 干净退出。

### Phase 3：协作式 `MEMORY.md` 写入保护

目标：解决多话题、多通道同时维护 `MEMORY.md` 时的覆盖风险与容量漂移，同时不破坏人类直接手改 Markdown 的自由度。

#### 3.1 数据模型与并发边界声明

- 保持单一自由格式 `MEMORY.md`，不拆 `USER.md`，不强制 `§` 分隔符。
- 明确边界：这是“协作式写入保护 + 乐观并发检测”，能保证通过 `memory` 工具的并发调用互不丢更新，并能尽最大可能发现原生 `edit_file` 或人工手改造成的漂移；但无法在操作系统层阻止原生工具绕过锁。

#### 3.2 工具能力与写入规则

在同一业务核心与 `wanda mcp` / `wanda memory` CLI 中扩展：

- `memory_read`：总是从磁盘重新安全读取（不用首轮冻结 Prompt 快照），返回正文、当前 UTF-8 字节数、16 KiB 上限、百分比以及内容的 `version`（SHA-256 hex）。
- `memory_write`（支持精确 `add`、`patch`、`remove` 及原子 `batch`）：
  - 必须传入 `expectedVersion`；在锁内重读磁盘，若当前文件 hash 与 `expectedVersion` 不一致，直接拒绝并返回最新 `version` 与提示，绝不强行覆写。
  - `patch` / `remove` 要求提供精确且唯一的 `oldText`；无匹配或出现多处匹配直接拒绝，可返回最多 3 条只读候选片段辅助模型重试，绝不做自动模糊替换。
  - 保留未改动区域的原始字节，不顺带重排或重新格式化用户手写的 Markdown。
  - 容量规则：按变更后最终 UTF-8 字节数校验 16 KiB（`MAX_MEMORY_BYTES`）；若文件原本已超限，允许净字节数减少的精简操作，禁止继续增长；读取失败绝不视为空文件。
  - 原子落盘：复用路径白名单、无符号链接与 `nlink === 1` 校验，同目录独占临时文件写入、`fsync` 后原子 `rename` 替换。
  - 协作锁：锁文件放在受保护状态目录，带 PID/时间戳元信息，不靠单纯 TTL 暴力抢锁；锁争用超时后明确报错并提示重试。
- 辅助安全扫描与熔断：
  - 写入前与加载时复用脱敏凭据规则和常见提示注入模式扫描；命中时拒绝写入（或加载时标记提醒，绝不自动改写磁盘原文件），错误消息不回显敏感原文。
  - 会话内单次整理连续写入失败 3 次后返回终止信号，防止模型卡死在改记忆重试循环中不回复用户。
- Prompt 缓存不变：写入磁盘立即生效于后续新会话，当前会话仍保持首轮注入的冻结快照。

#### Phase 3 验收标准

- 两个并发 `memory_write` 调用不会静默丢失更新；外部手改后旧 `expectedVersion` 写入必被拒绝。
- 精确 `patch` 保持其他段落字节完全不变；超限文件可执行缩减操作。
- 含凭据或典型注入片段的写入被拦截且错误输出无凭据泄漏。

### Phase 4：通道无关的人工复盘与待审提案闭环

目标：让 Telegram 和 Paseo 两个通道产生的增量对话都能低心智负担地沉淀成高质量长期记忆，同时守住人工最终拍板的防线。

#### 4.1 独立一次性复盘执行器（不挂在 `acp-proxy` 上）

- 新增独立复盘模块，支持通过 CLI（`wanda review`）与 Telegram 命令（如 `/review`）显式触发，读取同一份脑目录历史增量，因此 Paseo-only 用户不依赖常驻 Telegram 网关也能使用。
- 不直接把现有 [session-manager.ts](../src/bridge/session-manager.ts) 的 `runIsolatedTask` 包装成“只读安全复盘器”：在实证能通过 `agy` 配置彻底禁用原生文件写入/终端执行工具前，复盘仅支持人工显式触发，不开启无人值守自动运行。

#### 4.2 待审提案（Pending Proposal）作为默认交付

复盘默认不直接改动 `MEMORY.md`（包括 `add`），而是输出结构化待审提案，持久化在受保护状态目录（如 `review-proposals.json`）：

- 每条提案包含：
  - 幂等 `proposalId`（由输入时间窗/事件区间确定性派生，避免重复消费生成重复提案）
  - 来源事件锚点列表与简短核验上下文
  - 拟执行操作（`add` / `patch` / `remove`）、拟变更文本、理由与置信/不确定说明
  - 生成时的基准 `baseMemoryHash`
  - 完整提案内容的 SHA-256 `digest` 与过期时间
- 审阅与落盘闭环（CLI `wanda review list/show/approve/reject` + Telegram 按钮/命令）：
  - 批准时重新校验 `digest` 与当前磁盘 `MEMORY.md` 的 `version` hash；若期间记忆已被修改，拒绝自动 rebase 并提示重新审阅。
  - 批准执行走 Phase 3 的协作式 `memory_write` 路径。
  - 拒绝或过期的提案保留消费记录，不会在下一次复盘重复弹出。

#### 4.3 游标、防回环与成本护栏

- 游标（`review-state.json`）按“月份文件身份 + 已提交事件 ID / 字节偏移”记录，独立于 Telegram `state.json` 与未来搜索缓存，避免重建索引导致游标丢失或重复计费。
- 协调提交顺序：先原子持久化生成的提案，再推进消费游标；允许崩溃后有界重试（明确不宣称模型调用 exactly-once）。
- 防回环：默认仅消费 `origin: "interactive"` 且 `kind === "message"` 的记录，跳过 `scheduled`、`partial`、`memory_consolidation` 和 `review` 自身产物；跨批次携带少量有界上下文（如前 2 条记录）避免断章取义。
- 成本硬边界：无新事件绝不调用模型；单次复盘限制最大输入字节数、最大事件条数、最大提案数和超时时间；明确记录 ACP 目前只能提供时间与输入量约束，不能冒充底层 token 硬预算。

### Phase 5（按实测数据驱动的可选演进）

以下两项互相独立，均不作为前四期的前提，仅在实际运行数据证明有必要时再启用：

#### 选项 A：派生 SQLite 搜索加速缓存

- 触发阈值：当 `history/` 累计体积或 JSONL 扫描延迟达到可感知阈值（例如单次查询 > 300 ms 或历史超过 20 MB）时启动。
- 架构约束：
  - 严格定位为可删除、可重建的派生缓存，放在受保护私有子目录（如 `~/.wanda/state/cache/`），明确不支持网络盘或云同步目录。
  - 索引策略采用“trigram 候选检索 + 少于 3 字短词有界扫描回退 + 回读原文安全校验”，保证结果与 JSONL 事实源一致，手删历史不会从旧索引里幽灵复活。
  - 更新时机：仅在查询侧小批量追赶，绝不在 Telegram 网关或 `AcpProxy` 消息转发路径里同步调用 `DatabaseSync`。
  - 损坏处理：区分 `BUSY`、权限错误与真正损坏；损坏时停用缓存、自动降级回 JSONL 扫描，并提供显式 `wanda history reindex` 命令重建，不让多进程并发删库。

#### 选项 B：自动定时/空闲复盘触发

- 触发前提：仅当 Phase 4 已端到端验证复盘会话无法绕过工具限制写入本地文件，且人工复盘的提案采纳率证明值得持续 token 消耗后，再通过单一明确配置的常驻入口（现有 Cron 或系统定时任务）触发 `wanda review`，且依然默认仅产出待审提案。

## 五、统一安全不变量清单

横跨五期的所有实现均须满足以下安全红线：

1. 受保护状态集合扩展：升级 [file-safety.ts](../src/bridge/file-safety.ts) 的 `protectedStatePaths`，不再只枚举 `state.json` 与 `cron-state.json`，而是统一覆盖 `memory.lock`、`review-state.json`、`review-proposals.json` 以及未来 SQLite 缓存目录（含 `-wal`、`-shm`、`journal` 与临时重建文件，不能只靠 `state + "."` 前缀匹配）。
2. 凭据隔离升级：不把 [config.ts](../src/config.ts) 当前的 `sanitizeChildEnv` 当作通用白名单；MCP 与独立复盘子进程采用显式最小变量白名单，彻底杜绝 Telegram Token、无关云密钥进入工具子进程。
3. 出站与模型上下文边界：清楚认知 `session_search` 返回的历史正文会进入上游模型上下文，因此结果必须二次脱敏、严格限长，且保留全局关闭开关（`WANDA_MCP_ENABLED=false` / `HISTORY_ARCHIVE_ENABLED=false`）。
4. 零静默改写：任何安全检查失败、锁冲突、版本漂移、格式异常均采用 fail-closed 拒写，不静默清空或覆盖用户已有记忆与历史文件。
