# Memory Phase 2 审查记录

基线：`0d78a23`。仅实现 Phase 2；未提交、推送或修改线上配置。未读写 `~/.wanda`、`~/.paseo`，未修改设计稿、TODO、依赖清单或锁文件。

## 实现

### 共享检索

- `history.ts` 提供唯一安全扫描/解析/二次脱敏层；Telegram `/history` 保留原有语法、排序、邻接上下文和归档关闭后的本地只读查询语义。
- 新 `history-query.ts` 提供关键词发现、会话内检索、锚点滚动、近期会话摘要。多词按空白分隔、大小写不敏感 AND；不做分词、自动 OR 或自动展开。
- 共用 24 文件、20 MiB 硬预算；时间按消息 `ts` 过滤，不根据文件月份推断。预算不足包括找不到锚点的错误响应也返回 `budgetReached`，缺失/不安全路径返回 `unavailable`。
- 发现查询分别收集交互和 scheduled 命中，先排序再限额；单会话命中按消息时间排序。默认排除 `memory_consolidation`、`review`；`includeInternal` 可显式放开。无自动当前会话排除；`excludeSessionId: null` 表示不排除。
- v2 直接使用事件 ID；v1 使用月份、原始 UTF-8 字节偏移、原始行 SHA-256 前 16 个十六进制字符。锚点归属必须等于请求的 sessionId；重复 v2 ID 拒绝解析。没有 sessionId 的记录逐条降级分组，不合并成一个 Paseo 会话。
- 滚动默认前后各 5 条，最多各 20 条，返回 `hasBefore`/`hasAfter`。跳过其他会话，但不能越过畸形行、非法 UTF-8、未换行尾部或目标会话被过滤的记录。不修补归档。完整月文件之间允许连续滚动。
- `after` 包含边界、`before` 不包含边界；支持带时区的 ISO 日期时间、ISO 日期（UTC 零点）及 `24h`/`7d`/`2w` 相对时间。响应回显实际 UTC 边界。
- 新查询正则限制比旧 Telegram 接口更严格：最长 120 个 Unicode 字符，禁止回溯引用、环视、量化分组及无界 `*`/`+`，有界重复不超过 100。避免即使单个 `.*` 在长文本未命中时也产生二次扫描代价；旧接口兼容行为不变。
- 搜索正文最多约 300 字符，滚动约 800 字符，摘要首末预览各约 120 字符；标记截断。元数据也二次脱敏并清理控制字符，疑似凭据的 sessionId/事件 ID 不返回。消息数、首末边界均仅代表预算内、过滤后的观测记录，不是完整 ACP 会话。

### CLI 与 MCP

```sh
wanda history search '记忆 偏好' --json --env-file /path/to/wanda.env
wanda history search --query '/记忆.{0,40}偏好/i' --session-id SESSION --after 7d
wanda history scroll --session-id SESSION --anchor EVENT --window 5
wanda history sessions --limit 8 --exclude-session-id SESSION
```

CLI 支持 `--after`、`--before`、`--include-internal`、`--include-current`、`--json`。显式 env 文件仅在 CLI 局部配置中加载，不修改调用者环境。

`wanda mcp` 只接受启动环境配置，不接受 `--env-file`，不自动加载任何 `.env`。必须明确提供 `DEFAULT_CWD`、`ALLOWED_CWD_ROOTS`、`STATE_FILE`；配置缺失时仍完成 MCP 握手，工具返回 unavailable，避免错误地读取默认 home 脑目录。

- 只注册一个 `session_search`，无写入、资源、记忆或调度工具；工具参数不接受路径。
- 支持 `2025-11-25`、`2025-06-18`、`2025-03-26`、`2024-11-05`；未知版本按 MCP 协商返回最新支持版本。
- 覆盖 initialize → initialized、ping、tools/list、tools/call、JSON-RPC 错误；不支持批量请求。输入/输出单帧上限 1 MiB，串行读取与背压写入，EOF 退出。
- stdout 只发协议；日志/错误走 stderr，不输出请求正文、环境值、原始异常或凭据。
- ACP 挂载使用独立可信绝对入口 `dist/mcp/entry.js` 和 `process.execPath`。显式 env 仅 5 个 brain 字段；入口在动态加载服务前清理宿主可能合并继承的其他环境变量。源码开发态才使用已有 tsx loader，不新增依赖。
- `WANDA_MCP_ENABLED=false` 关闭自动挂载和显式 MCP 服务查询，不关闭人工 CLI；`HISTORY_ARCHIVE_ENABLED=false` 同时关闭自动挂载、新 CLI/MCP 检索。旧 Telegram `/history` 的本地人工读取保持兼容。

### ACP 与 Agent 指令

- Telegram RPC client 和 Paseo proxy 使用同一挂载配置；覆盖 new/load/resume，恢复挂载不重新注入首轮记忆。
- 保留原有服务器、未知字段、ID 与帧限制；畸形请求不修复。挂载导致帧超限时跳过追加并告警，不让会话因此失败。
- 同名、命令/参数/作用域一致时去重；配置不同则保留原配置并记录 `mcp_mount_conflict`，不替换、不自动重放 `session/new`。不读取宿主全局 MCP 配置来猜测优先级。
- 只有任务确实依赖过去上下文时才检索；优先 `session_search`，不可用时才降级到 CLI/文件，不绕过显式访问限制。保留不可信数据、逐次 Skill 授权、声明式记忆与 16 KiB/首轮冻结规则。

## 离线验证

最终 `pnpm typecheck`、`pnpm build`、`git diff --check` 均通过；重点组合 260/260，全量 `pnpm test` 1124/1124，零失败/跳过/取消，全量耗时约 61.16 秒。日志：`/tmp/wanda-phase2-full-test.log`、`/tmp/wanda-phase2-focused.log`。

覆盖：中文两字、多词 AND、受限正则、v1/v2 混合与字节锚点、跨会话拒绝、未知归属分组、异常行/尾部隔离、时间窗、scheduled 洪泛、内部来源、文件/字节预算、路径安全、二次脱敏、CLI JSON/可读输出、MCP 生命周期/版本/帧/背压/EOF、环境清理、挂载去重/冲突/畸形帧/开关、恢复不重注入及既有全部回归。

## agy 1.5.25 实机边界

手工、显式运行 `scripts/phase2-agy-smoke.mjs`，不会进入 `pnpm test`。测试仅使用合成记录、临时工作区、临时 `--gemini-dir` 与临时全局 MCP 配置。权限请求只放行 `session_search`；记录协议方法、合成哨兵命中、PID、EOF/exit 与环境变量名称，不保存凭据或原始模型正文。

初次把 HOME 也改为临时目录时，initialize 成功，但 session/new 返回 `-32000 Authentication required`；这不算门槛通过。随后保留原 HOME 供 agy 自行访问系统钥匙串，仍以 `--gemini-dir` 隔离配置和数据；不复制 Token，不运行登录，不修改全局配置。

复现命令：

```sh
pnpm build
node scripts/phase2-agy-smoke.mjs --keychain-home
node scripts/phase2-agy-smoke.mjs --keychain-home --process-per-session
```

已观察到的模式差异：

| 门槛 | 共享进程模式 | `--process-per-session` 模式 |
| --- | --- | --- |
| new/load/resume 后真实调用 | 热恢复和新宿主冷 load/resume 都收到 MCP tools/call 与合成命中 | 热恢复和新宿主冷 load/resume 均成功 |
| 同一活跃会话重复恢复 | 复用同一 MCP PID，无增殖 | 替换旧 PID，旧进程 EOF/code 0；恢复后采样仅一个存活实例 |
| 全局同名优先级 | 全局配置优先，命中 GLOBAL 哨兵 | ACP 配置优先，命中 SESSION 哨兵 |
| close 与宿主退出 | close 后等待 5 秒仍保留进程；宿主退出才 EOF/code 0 | close 和替换均 EOF/code 0；宿主退出亦无残留 |

因此不能把共享进程模式的 session/close 门槛标为通过。已实证的完整验收模式是 `--process-per-session`，而非等待 MCP 自己超时或强制杀掉宿主的共享服务。

Telegram 基线已有 `AGY_PROCESS_PER_SESSION=true` 默认值，本期不改变启动拓扑。Paseo 代理继续保留参数透传，验收/部署应使用：

```sh
wanda acp-proxy acp --process-per-session
```

未读取或修改真实 Paseo 启动配置；是否启用了该标志须由主人在部署验收时确认。保留名 `wanda-brain` 仍建议不用于其他全局服务；代理只能检测同一请求中的同名冲突，不能检测未随请求传来的全局配置。两种模式的优先级不同，不可混用结论。

另已验证：让 MCP 子进程启动即退出，两种模式的普通模型对话仍以 `end_turn` 正常完成；未自动重放 new。

### 实录与异常留存

完整脱敏实录：[phase2-evidence/agy-1.5.25.json](phase2-evidence/agy-1.5.25.json)。包括临时 HOME 认证失败、共享模式完整复跑、per-session 首次完整通过、一次回合超时，以及其后保持相同 120 秒阈值的单独完整复跑，不只保留成功样本。

最终单独 per-session 复跑中，每个查询回合均实际收到一次 `tools/call` 并命中 SESSION 哨兵：

| 回合 | 实测耗时 |
| --- | ---: |
| new | 9,895 ms |
| 热 load | 12,711 ms |
| 热 resume | 9,560 ms |
| 重复恢复后调用 | 11,714 ms |
| 新宿主冷 load | 9,278 ms |
| 新宿主冷 resume | 9,391 ms |
| 全局同名冲突 | 11,493 ms |

共执行 3 次活跃 load、3 次活跃 resume；对应 MCP PID 从 `11851` 经替换到 `12257`，关闭后为空。完整该轮共记录 11 个受测 MCP 进程退出，全部 EOF 后 code 0；包括全局配置初始化过程中创建的实例。所有受测宿主 code 0 退出，清理时无残留进程。运行时探针确认工具调用阶段环境仅包含 5 个 brain 字段，没有 Telegram Token 或其他宿主变量。

并行对照复跑中的 per-session 异常：`2026-12-05T16:21:49.598Z` 收到 tools/call，`16:21:49.605Z` 已返回正确结果（7 ms）；但对应 session/prompt 至 `16:23:44.641Z` 仍未结束，触发 120 秒阈值。其后 EOF/退出正常、无残留。原因未确定，不能据此断言由 MCP、并发或某个模型永久限制导致；单独复跑完整通过也不抹去此次失败。

### 上游工具预算限制

[上游 #1530](https://github.com/google-antigravity/antigravity-cli/issues/1530) 在查询时仍为 OPEN，报告 ACP eager 工具在共享自定义内容预算不足时被丢弃、没有 lazy 降级。各版本/环境报告的阈值不同，不把其中某个字节数当成稳定保证。

本实现只暴露一个精简 schema；最终构建的工具定义数组序列化为 1,156 字节，离线断言小于 2,000 字节，当前隔离环境的真实调用通过。这只能证明本次环境可调用，不能保证任意用户插件/Skills/MCP 组合永不挤出工具；工具不可用时保留 CLI 降级路径。不宣称修复上游预算问题。

参考：[MCP 生命周期](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)、[MCP stdio](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)、[agy ACP](https://antigravity.google/docs/ide/extensions/acp/)、[agy 认证](https://antigravity.google/docs/install)。

## 变更文件

生产代码：

- `src/bridge/history.ts`、`src/bridge/history-query.ts`、`src/bridge/history-cli.ts`
- `src/mcp/server.ts`、`src/mcp/entry.ts`、`src/mcp/environment.ts`
- `src/acp/brain-mcp.ts`、`src/acp/client.ts`、`src/acp/proxy.ts`
- `src/bridge/session-manager.ts`、`src/bridge/instructions.ts`、`src/i18n.ts`
- `src/cli.ts`、`src/config.ts`、`src/logger.ts`、`src/ops/service.ts`、`.env.example`

测试：`tests/history-query.test.ts`、`tests/mcp.test.ts`、`tests/brain-mcp.test.ts`、`tests/acp-proxy.test.ts`、`tests/fixture-acp.mjs`、`tests/memory-discipline.test.ts`。

手工实测：`scripts/phase2-agy-smoke.mjs`；文档：`docs/memory-phase2-review.md`、`docs/phase2-evidence/agy-1.5.25.json`。

受保护文件最终 SHA-256 与基线完全一致：

- `docs/memory-design.md`：`25e196a00636b47a3e31c3c1188f3f2df2469afe1ebebd94ce046a958f89bd0d`
- `TODO.md`：`be5b059de84af6ee6e89bcb8528fe48864a114325b29ad7877492f068dad2cdf`
- `package.json`：`5a6748b1e1fb60cb0cf336fad7a8a3244b185f62dbdf01faabd8e0700a2be836`
- `pnpm-lock.yaml`：`56e2824f59930d05bef5d9dd5b34fd389ce3be60f87021ffee6fa9d56ed6d83c`

## 验收关注点

1. 检索只覆盖预算内观测归档，不能当作完整会话、索引或事务日志；错误/残缺内容不自动修复。
2. CLI/MCP 不是只读 OS 沙箱；它们不提供写接口，也不会阻止 Agent 使用其他原生工具。没有新增记忆写工具或协作锁。
3. 每次 EOF 回收结论必须关联宿主模式；Paseo 须确认 per-session 标志。未替主人修改线上设置。
4. 同名全局服务优先级、工具预算均属于上游行为；小 schema 与 CLI 降级是减险手段，不是全环境保证。
5. 没有 Phase 3–5：无 SQLite、proposal/review、后台任务或新的自动记忆写入。等待主人审查，不提交、不推进下一阶段。
