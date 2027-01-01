> [English](README.md) · [中文](README.zh-CN.md)

# USL — Universal Session Log

> **USL 是 [Agent Session Protocol (ASP)](https://github.com/agent-session-protocol/asp) 的存储优先参考实现。** ACP 管实时（编辑器↔agent 的当下交互），ASP 管会话的持久与跨 runtime 迁移，**USL 是 ASP 背后的存储引擎**。

USL 回答一个问题：**如何把不同 agent runtime 的 session log 收进统一、可恢复、可互转、可查询的存储层**，让 resume、fork、handoff（跨 harness 续跑）、统一历史渲染和有边界的本地分析成为可能。

## 三个核心性质

1. **可恢复的存储**。USL 以追加日志为唯一事实来源。带 CRC 的 `USLB` v2 批帧使用 Zstd 压缩。SQLite 索引和用量统计可以从日志重建。
2. **有证据的转换**。保留源文件摘要和字节范围。目标格式支持时，可传递 Claude 的 `thinking.signature` 和 Codex 的 `encrypted_content`。写回结果列出格式损失。
3. **跨工具续聊**。Rust 和 TypeScript 均可为 18 家内置 Harness 生成原生文件与续聊命令，包含 Kimi Code 和 DeepSeek Harness。两端互读覆盖 18/18 个目标。Claude 和 Codex 会展平非活动分支。

## 如何查看历史

本地工作台通过 `sesdbd` 查看时间线、用量、子代理和工作流，也可用离线 Viewer 打开导出的记录。[托管演示](https://agent-session-protocol.github.io/universal-session-log/console?lang=zh) 只展示样例。Tauri 2 桌面端目前只在 macOS arm64 本机构建和验收，使用 ad hoc 签名，未公证。

`sesdb init` 只预览检测结果。确认要将本机会话复制到本地索引后运行 `sesdb init --detected`。默认导出放在 SESDB 自己的目录内。只有明确选择原位安装才向客户端目录写回。

## 仓库布局

```
crates/
├── usl-core/       # Rust 存储引擎：append-only、崩溃可恢复、schema 无关
├── usl-capture/    # Rust 捕获层：文件边界 live ingest + 分帧 + 转换
├── usl-query/      # Rust SessionQL 契约：类型化 IR、解析、校验和打印
├── sesdb-engine/   # stdio engine + 单写者 sesdbd/FTS5/provider 服务
├── sesdb-desktop/ # Tauri 2 · macOS arm64
└── usl-fuse/       # Rust FUSE 挂载层（暂停：macOS 26 无可用 FUSE）
packages/
├── usl-convert/    # TS 跨 harness 转换层（ASP 参考实现）
└── sesdb/          # SESDB alpha SDK、CLI 和本地 Console
docs/
├── research/       # 研究背景（ASP/ACP/FUSE 分析）
└── architecture/   # 架构 wiki（源码出处可校验）
```

## 快速上手

在仓库根目录使用 Node.js 24 和稳定版 Rust。Linux 的完整工作区测试需要 FUSE 开发头文件。

```bash
cargo test --workspace
cargo build --release -p sesdb-engine --bin sesdbd
(cd packages/usl-convert && npm ci && npm run browser-engine:check && npm run check && npm run build)
(cd packages/sesdb && npm ci && npm run check && npm run build)
npm run lint:architecture
npm run lint:baseline
npm run lint:release
```

## 协议规范

本仓库只含实现；协议层（canonical schema、事件语义、fidelity 矩阵、opaque passthrough 约定）见 [ASP spec](https://github.com/agent-session-protocol/asp)。

## 状态

**v0.4.0-alpha.0**。daemon 执行结构化 SessionQL 和全文搜索，提供有界的只读 SQLite 查询。CLI 在本地用特征向量计算 semantic 相似度，hybrid 模式通过 RRF 融合词法和语义排名。`subagents`、`workflows`、`workflow_agents` 和 `session_usage` 都有物理投影。

未逐家使用 18 家厂商账号验证恢复。合成对话在 Kimi Code 和 Pi 上通过了真实模型续聊。Antigravity CLI 1.6.5 无法仅靠写出的文件注册会话。历史五家 I0 验收已通过，独立的 Obelisk Product Parity 仍为 **in-progress**。详见[对比基线](docs/research/2026-09-obelisk-vs-sesdb.md)和[路线图](docs/research/2026-09-sesdb-product-query-roadmap.md)。

## 中文讨论群

扫码加入 Agent Session Protocol / USL 中文讨论群：

<p align="center">
  <img src="docs/assets/wechat-group-qr.png" alt="Agent Session Protocol / USL 中文讨论群二维码" width="420">
</p>
