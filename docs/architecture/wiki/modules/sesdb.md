---
sources:
  - crates/sesdb-engine/src/providers/jsonl_harnesses.rs 7e0e6de0667e AntigravityAdapter
  - crates/sesdb-engine/src/ingest_batch.rs d84313620add source_windows
  - crates/sesdb-engine/src/read_pool.rs 8a6ee97c794a ReadPool
  - crates/sesdb-engine/src/ui_routes.rs ed198b9afc9b dispatch storage/verify
  - crates/sesdb-engine/src/providers/writeback.rs 6d6d57d3621c writeback_session
  - crates/sesdb-desktop/src/main.rs a7f7ab342b01 install_workbench workbench_info
  - crates/sesdb-desktop/src/daemon.rs cca371365f77 browser_url
  - packages/sesdb/src/hybrid-search.ts 39079b07d12a reciprocalRankFusion rankLocalDocuments
  - packages/sesdb/src/static-viewer.ts c30a12cc74f8 offline
  - packages/sesdb/src/cli-init.ts 57ee825e396e runInitCommand
  - crates/sesdb-engine/src/main.rs 514e426b6059 main dispatch read_request_line
  - crates/sesdb-engine/src/daemon.rs a45eccc74bfd Writer ReplayState run reconcile watch_tick
  - crates/sesdb-engine/src/index.rs 3ee2baa799d2 Sidecar catch_up rebuild_live subagents workflows workflow_agents session_usage
  - crates/sesdb-engine/src/query_engine.rs d5042bd79da0 execute_with_pool ExecutionContext
  - crates/usl-query/src/lib.rs 37c06b3a043e QueryPlan parse validate print
  - crates/sesdb-engine/src/model.rs 4e0312441d5f NativeEvidence CanonicalEventBody MemoryRecord
  - crates/sesdb-engine/src/provider.rs 323794b9340c ALL_HARNESSES ProviderAdapter ClaudeAdapter CodexAdapter PiAdapter KimiAdapter DeepseekAdapter SourceUnit
  - packages/sesdb/src/engine.ts fcce7448cc88 NdjsonEngine MemoryEngine resolveEngineBinary
  - packages/sesdb/src/index.ts de80226b1b4f createSesdb SesdbQueryError
  - packages/sesdb/src/query.ts 1daab285e935 parseSessionQL printSessionQL SessionQLError
  - packages/sesdb/src/cli.ts 4091fbddd76c executeCli
  - docs/rfcs/0001-sessionql-query-plane.md 0c873e425273
  - skills/sesdb/SKILL.md a65eed494a85
covers:
  - crates/sesdb-engine/
  - crates/usl-query/
  - packages/sesdb/
  - fixtures/providers/
  - fixtures/sessionql/
  - benchmarks/i0/
  - docs/rfcs/0001-sessionql-query-plane.md
  - docs/sessionql/
  - skills/sesdb/
  - crates/sesdb-desktop/
  - benchmarks/head-to-head-v2/
  - scripts/build-binary-packages.mjs
  - scripts/bundle-macos-app.sh
  - scripts/install.sh
  - scripts/verify-skill.mjs
---

# SESDB 本地工作台

## 职责

将本地会话保存在可恢复的日志中，为命令行、浏览器和桌面端提供检索、用量分析、证据审阅与跨工具续聊。一个守护进程负责同一座库的写入。调用方通过获准的接口读取数据。

## 对外接口

- `sesdb init --detected` 选择本机检测到的来源，`provider` 命令管理单独的根目录。`ProviderKind::ALL_HARNESSES` 定义 18 家内置 Harness。
- `createSesdb` 和 `connectSesdb` 提供 SDK 入口。`sesdb-engine` 保留兼容 stdio，`sesdbd` 对本地 HTTP 请求鉴权。`usl-query` 负责解析与校验。`execute_with_pool` 在只读连接上执行结构化 SessionQL 和全文搜索。
- `rankLocalDocuments` 用词法打分和本地哈希特征计算相关度。`reciprocalRankFusion` 合并名次。semantic 和 hybrid 属于 CLI 的本地执行路径。
- `/v1/harnesses/writeback` 对应 `writeback_session`。默认使用 `SESDB_HOME/exports/resume`，提供 dry run 和冲突检测。18/18 表示原生产物双向互读覆盖。
- `/v1/ui/*` 为本地工作台提供受限操作。`sesdb-desktop` 使用 Tauri 2，`workbench_info` 只暴露允许的元数据。当前验收限本机 macOS arm64、ad hoc 签名。

## 数据怎么流

目录检测只查元数据。启用后按原生结构读取文件、压缩帧或数据库快照。事件携带字节范围，源版本、检查点和可见性随日志重放。文件提示加速热数据更新，定期审计处理漏报和删除。

大批量首次采集按文件数和源字节数切分，单个来源保持完整。日志落盘后才发布对应的索引水位。读取方持有已发布的代次。损坏或落后的索引从日志追平或重建。

| 物理表 | 适合回答的问题 |
|---|---|
| `subagents` | 哪个工具调用启动了哪个代理 |
| `workflows` | 会话里有哪些工作流，何时运行 |
| `workflow_agents` | 哪些代理参与了该工作流，各自担任何种角色 |
| `session_usage` | 每个会话的模型、输入、输出、缓存和推理用量是多少 |

在线模式经由一次性浏览器入口、HttpOnly cookie 和 CSRF 校验访问管理能力。离线模式只展示导出数据。Memory 提案必须附带证据，批准与撤销检查版本，默认只读有效的批准记录。

### 本地索引的空间边界

Antigravity 同一日志目录存在两份 transcript 时，默认选非空的 transcript.jsonl，只有完整版或普通版为空时使用 transcript_full.jsonl。独立分片仍会被发现。原文件不被改写。每个事件的全文索引文本上限为 8 KiB，按 UTF-8 边界截断并标注 search_limits。未进入全文索引的后缀可能无法命中，L1 仍保留所选源的完整证据。Windows 同步 SQLite 前以可写方式打开现有文件，发布指针前释放临时句柄，读者统一使用 structured 路径及其 WAL。

SQLite 写回按目标路径选择进程内互斥锁，从 WAL、journal 和共享内存文件的路径检查一直持有到连接关闭。预检和实际写入都遵守同一规则。跨进程并发仍由 BEGIN IMMEDIATE 和事务内的冲突检查处理。

## 改动指南

- 修改采集时同步检查 `daemon.rs`、`ingest_batch.rs` 和 `index.rs`。保留独占锁、单调水位、重放去重与读者代次隔离。
- 扩展查询时同时核对 Rust 契约、TS 解析器和各传输层能力。SQL 检查受只读 authorizer、时间、行数和响应体上限约束。
- 修改工作台时回归 Site 只读路由、管理 cookie 和同源校验。不要将 owner bearer 交给渲染器。桌面端通过独立 Cargo manifest 构建。
- 黑盒比较只用固定基线和独立语料。历史 I0 通过，Product Parity 仍在进行。
