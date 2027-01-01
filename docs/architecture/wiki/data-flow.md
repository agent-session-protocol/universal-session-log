---
sources:
  - crates/sesdb-engine/src/ingest_batch.rs d84313620add ingest_sources_group_commit source_windows
  - crates/sesdb-engine/src/providers/writeback.rs 6d6d57d3621c writeback_session
  - crates/sesdb-engine/src/ui_routes.rs ed198b9afc9b storage/verify
  - crates/sesdb-desktop/src/daemon.rs cca371365f77 browser_url
  - packages/sesdb/src/hybrid-search.ts 39079b07d12a reciprocalRankFusion
  - packages/usl-convert/src/harnesses/materialize.ts cf4fcd802f34 parseHarnessPathToBundle writebackBundleToHarness
  - packages/usl-convert/src/cli.ts 7b3960061c07 main
  - packages/usl-convert/src/registry.ts d6632d906973 ADAPTER_REGISTRY adapterFor
  - packages/usl-convert/src/conformance.ts 4f65a7b5d384 runConformance
  - crates/usl-capture/src/follow.rs ff0d8312aa29 FileFollower poll
  - crates/usl-core/src/store.rs e8e54553f81b append flush
  - packages/sesdb/src/index.ts de80226b1b4f createSesdb
  - crates/sesdb-engine/src/main.rs 514e426b6059 dispatch
  - crates/sesdb-engine/src/daemon.rs a45eccc74bfd Writer watch_tick run
  - site/app/console/api.ts 47e11f080a51 fetchDashboard
  - site/lib/source.ts a516b27ff313 source
---

# 数据流

## 离线转换（CLI 入口）

1. 传统 `usl-convert` 命令通过 `ADAPTER_REGISTRY` 选择原生适配器，通过 `INTEROP_FORMAT_REGISTRY` 识别交换格式。源文件、字节范围和摘要支撑 evidence，按事件顺序物化快照。`runConformance` 逐条对账原始记录和损失。
2. `sesdb resume` 的离线路径通过 `parseHarnessPathToBundle` 读取文件或 SQLite 快照。`writebackBundleToHarness` 选择 18 个目标之一，检查目标路径和冲突，返回落盘路径、损失报告和 argv。旧导出器只覆盖其中一部分。

## live 捕获（文件边界入口）

`FileFollower::poll` 读取新增字节，`Framer` 缓存跨写入的半行，`CaptureSession` 追加完整记录。`ClaudeToPi` 示例按会话读回并转换。该链路可以独立于 daemon 和 FUSE 运行。

## 存储 append / recover（存储入口）

`Store::append` 为单条记录分配序号。`append_batch` 将多条记录或大记录装入含 CRC 的 `USLB` v2 批帧。`flush` 同步数据和头部。恢复逐帧校验，只重放有效前缀，从批内位置恢复每条记录的逻辑索引。

## SESDB daemon（provider / 本地 Console 入口）

1. `sesdb init` 预览 18 家目录。`--detected` 调用批量启用接口并执行 reconcile。文件通知提供提示，定期全量审计补足漏报。
2. 单文件、多文件和数据库快照转换成带来源范围的证据和事件。读取 Claude 侧链、Kimi wire、DeepSeek 压缩帧以及 Antigravity 只读元数据。改写或截断触发旧版本的可见性记录。
3. 单写者分批写入 L1，索引发布以持久化水位为界。`subagents`、`workflows`、`workflow_agents` 和 `session_usage` 跟随事件更新。投影失败时标记 degraded，后续追平或重建。

## SESDB 查询（SDK / CLI 入口）

1. daemon 先鉴权，校验 SessionQL 文本或类型化计划，固定 `asOfSeq` 和索引代次。只读连接将支持的过滤、全文检索、排序和限制下推到 SQLite。
2. 稳定排序和签名游标绑定查询、授权范围、代次与过期时间。CLI 可在获准读取的候选上做本地特征匹配和 RRF 排序。超出传输层能力的阶段返回显式错误。
3. 在线写回调用 `/v1/harnesses/writeback`。Rust 按目标格式物化到导出目录。只有明确选择原位安装才会写入宿主路径。

## SESDB Memory（CLI / Console review 入口）

候选必须提供可追溯的证据序号。审批、修订和撤销检查预期版本并追加到 L1。默认读取只展示有效且获批的版本。CLI 和经授权的本地工作台可进行审阅，Skill 的读取范围更窄。

## 双模工作台与桌面入口

Tauri 2 复用本机 daemon 或启动同包 `sesdbd`。原生进程兑换一次性浏览器地址。工作台通过 HttpOnly 管理 cookie 和 CSRF 校验读取时间线、分析和写回结果。离线 Viewer 从导出文件和内嵌转换器加载数据，无需网络或 daemon。

## Hosted Console（浏览器入口）

静态 `console-mode.js` 选择样例。React 从 Demo adapter 获取会话、明细和分析。本机 daemon 托管 Site 时可注入本地模式，完整性检查使用同源 `/v1/ui/storage/verify`，浏览器不发送通用 RPC。

## Hosted 文档（静态 route 入口）

Next.js 构建通过 `site/lib/source.ts` 读取 MDX，导出文档、搜索索引和 LLM 文本。架构页为自包含静态文件。
