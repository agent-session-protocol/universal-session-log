---
sources:
  - crates/sesdb-engine/src/provider.rs 323794b9340c ALL_HARNESSES
  - crates/sesdb-desktop/src/main.rs a7f7ab342b01 install_workbench
  - packages/usl-convert/src/harnesses/targets.ts 03adf731be0d HARNESS_RESUME_TARGETS
  - crates/usl-core/src/format.rs 5cbcdd14c13f BATCH_VERSION
  - crates/sesdb-engine/src/index.rs 97a374c8b9c0 session_usage workflow_agents
  - crates/usl-core/src/lib.rs 2f9d518caa24 SessionId Store Record
  - crates/usl-capture/src/lib.rs c353c76cdf5a CaptureSession Framer FileFollower
  - packages/usl-convert/src/bundle.ts 74c48a0cbca8 SessionBundle makeBundle
  - crates/sesdb-engine/src/main.rs 514e426b6059 main dispatch
  - crates/sesdb-engine/src/daemon.rs a45eccc74bfd Writer run
  - crates/sesdb-engine/src/query_engine.rs d5042bd79da0 execute ExecutionContext
  - crates/usl-query/src/lib.rs 37c06b3a043e QueryPlan parse validate
  - packages/sesdb/src/index.ts de80226b1b4f createSesdb
  - site/app/console/api.ts 47e11f080a51 fetchDashboard
---

# 系统总览

用户可以在一种编程工具里开始对话，在本地检索历史，再选择另一个工具继续。USL 保存原始证据，SESDB 建立查询索引，写回器生成目标文件和续聊命令。每一步都能单独验证。

| 用户操作 | 负责模块 | 数据边界 |
|---|---|---|
| 收集历史 | [SESDB](modules/sesdb.md) | 默认关闭。启用后读取选定目录，证据、事件、检查点进入单写者日志 |
| 恢复日志 | [usl-core](modules/usl-core.md) | 识别单记录帧与 `USLB` v1/v2 批帧，校验 CRC，按逻辑序号重放 |
| 捕获实时字节 | [usl-capture](modules/usl-capture.md) | 在文件边界缓冲和分帧。[FUSE](modules/usl-fuse.md) 入口目前暂停，正常索引无需挂载 |
| 查询与分析 | [SESDB](modules/sesdb.md) | daemon 执行结构化 SessionQL 和文本搜索。CLI 在本地做语义排序和 RRF 混合检索 |
| 迁移 | [usl-convert](modules/usl-convert.md) | Rust 和 TypeScript 对齐 18 家内置 Harness，18/18 双向写回回读，按目标报告损失 |
| 查看历史 | [工作台](modules/sesdb.md) | 同一界面支持在线 daemon 和离线 Viewer。Tauri 2 连接或启动本地单写者 |
| 试用 | [Hosted Site](modules/site.md) | 静态站点只读样例，不探测访客的本机端口 |

## 哪些数据可以重建

事件身份、源版本、可见性和 Memory 审批记录来自 L1。SQLite、FTS 和分析索引均可丢弃重建。`subagents`、`workflows`、`workflow_agents`、`session_usage` 是物理表，分别记录代理、工作流、成员与会话用量。查询携带快照水位和授权范围，分页游标绑定索引代次。

## 如何判断续聊成功

文件互读、客户端发现历史和真实模型利用历史是三个独立检查点。自动化验证 Rust → TS 和 TS → Rust 各 18 条路径。合成对话已在 Pi 和 Kimi Code 取得真实模型回忆证据。Antigravity CLI 1.6.5 不能仅凭导出的文件发现会话。未逐家使用 18 家厂商账号恢复。桌面端只在 macOS arm64 本机使用 ad hoc 签名验收，独立的 Obelisk Product Parity 仍在进行。
