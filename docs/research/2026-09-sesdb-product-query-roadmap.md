# SESDB 产品追平与 Query Plane 完整交付路线

> 状态：执行中\
> 制定日期：2026-09-03\
> 原 I0 基线：[`obelisk@f256668`](https://github.com/tommy0103/obelisk/tree/f25666800cda53d78b4304bcd793b6e65a5aad21)（永久保留，已通过）\
> 产品基线：[`obelisk@87f2e4b3`](https://github.com/tommy0103/obelisk/tree/87f2e4b3c5d4f42a3fcb3a68e9b65da373ff4db4)（冻结，不自动前移）\
> 产品 Epic：[#28](https://github.com/agent-session-protocol/universal-session-log/issues/28)\
> Query Plane Epic：[#29](https://github.com/agent-session-protocol/universal-session-log/issues/29)\
> 规范：[`RFC 0001`](../rfcs/0001-sessionql-query-plane.md)（Draft）

## 1. 交付原则

本路线取代后续规划，但不改写已经关闭的
[`2026-09-sesdb-delivery-roadmap.md`](2026-09-sesdb-delivery-roadmap.md)。采用两个独立门槛：

1. **Product Parity**：以新产品基线做隔离 HOME、clean-room 黑盒 journey；结果相等或有证据地超越后才通过。
2. **SessionQL 1.0**：完成 RFC G1-G12、跨平台、安全、性能、迁移与签名发布物后才发布 GA。

L1 `.usl` 始终是唯一权威。SQLite、FTS、USearch、DuckDB、Desktop 状态均是可删除重建的投影。能力只有在实现、文档、测试、指标与发布物一致时才能标记 delivered。不得复制 Obelisk AGPL 源码或任意 JS sandbox。

## 2. 冻结基线与滚动观察

- `benchmarks/obelisk-baseline/baseline.json` 永久固定原 I0，不复用为新验收门槛。
- `benchmarks/obelisk-baseline/product-baseline.json` 独立记录产品 journey 和 Product Parity gate。
- `benchmarks/i0/upstream-watch.json` 只记录上游变化，`movesBaseline` 永远为 `false`。
- 追踪 Obelisk [#132](https://github.com/tommy0103/obelisk/issues/132)、[#105](https://github.com/tommy0103/obelisk/issues/105)、[#104](https://github.com/tommy0103/obelisk/issues/104)、[#96](https://github.com/tommy0103/obelisk/issues/96)、[#94](https://github.com/tommy0103/obelisk/issues/94)、[#87](https://github.com/tommy0103/obelisk/issues/87)、[#86](https://github.com/tommy0103/obelisk/issues/86)、[#76](https://github.com/tommy0103/obelisk/issues/76)，但观察项不得自动变成验收要求。

## 3. 版本、milestone 与 gate

| 阶段 | GitHub milestone | 必须通过的 gate |
|---|---|---|
| P1 | `SESDB v0.4.0-alpha.0` (#5) | converter 数据闭环、公共契约、结构查询与受限 SQL |
| P2 | `SESDB v0.4.0-beta.0` (#6) | 三平台 Desktop、五视图、隔离 Product Parity journey |
| Q2 | `SESDB v0.5.0-alpha.0` (#7) | 全文、语义、hybrid 与远端 opt-in 防泄漏 |
| Q3 | `SESDB v0.6.0-alpha.0` (#8) | bounded match、lineage、五 Provider Resume 描述 |
| Q4 | `SESDB v0.7.0-beta.0` (#9) | Insight 与可恢复 subscription |
| RC | `SESDB v1.0.0-rc.0` (#10) | RFC G1-G12、SQL 一致性、安全、性能和迁移 |
| GA | `SESDB v1.0.0` (#11) | 三平台签名发布物、校验和、SBOM 与 release journey |

[#19](https://github.com/agent-session-protocol/universal-session-log/issues/19) 继续负责 converter 总路线；Kimi 继续复用 [#8](https://github.com/agent-session-protocol/universal-session-log/issues/8)，不得用新 issue 重复冒充交付。

## 4. P0：契约与治理

### P0.1 公共契约

- 发布 SessionQL grammar、Query IR JSON Schema、稳定错误 Schema、capability profile 和 RFC G1/G2 fixtures。
- 新增独立 Rust `usl-query` 契约层；TS 与 Rust 对同一 golden corpus 保证 `parse(print(plan))` 语义一致。
- RFC 在完整 conformance 前保持 Draft；未知 major、stage、source 与字段必须 fail closed。
- 错误固定包含 stable `code`、`message`、`details`、可选 source span 与 `retryable`。

### P0.2 限额和授权上下文

集中 `QueryLimits` 默认值：page 100/max 1000、snapshot scan 100k rows、timeout 10s、traverse depth 8、vector candidates 200、subscription buffer 1024、SQL 10k rows/256 MiB。

Day One 请求上下文包含 vault、principal、claims、scopes、policy version/hash。发行 `owner`、`desktop`、`browser`、`skill` 四类本地主体；query hash、cursor、cache、audit 与 index manifest 全部绑定授权上下文。policy evaluator 支持 provider/project/resource-label ABAC，并预留 OIDC claims adapter。daemon 仍只绑定 localhost。

最小 scope：`query:read`、`evidence:redacted`、`evidence:raw`、`memory:propose`、`memory:approve`、`settings:write`、`index:write`、`sql:read`。Skill 不得 approve，browser 不得管理或执行 SQL。

## 5. P1：`v0.4.0-alpha.0` 数据闭环与结构查询

### P1.1 Converter

- 发布 `usl-convert@0.3.0-alpha.0`，registry 升级为多 artifact `SourceUnit`，同时保留 `importFile` 兼容包装。
- 增加 Kimi `state.json + main/subagent wire.jsonl` 与 DeepSeek `.jsonl/.zstd` importer。
- 两者 export 明确返回 unsupported，不伪造可恢复性；与 Rust adapter 在同一 clean-room corpus 上做 differential/conformance。

### P1.2 Projection 与 generation

建立 `sessions/events/turns/messages/tools/approvals/artifacts/chunks/lineage/insights` 规范投影。旧 `sesdb.sqlite` 仅为可删除 legacy sidecar；新索引按 kind 写 immutable generation，验证后原子切换 pointer，查询与 cursor 固定 generation。

### P1.3 执行器

- daemon 成为唯一优化执行器；TS 内存执行器只保留为 reference executor。
- 实现 `where/project/sort/limit/group/summarize`、类型检查、参数绑定、稳定默认排序、固定 `asOfSeq`、generation-bound cursor、freshness 与 explain。
- `/search`、`/sessions`、`/memory` 和 CLI helper 全部变为同一执行器的长期兼容包装，不保留第二套语义。
- owner-only DuckDB 只附件生成快照规范表；禁用 external access、扩展安装/加载和写语句，并限制内存、时间和返回行数。

## 6. P2：`v0.4.0-beta.0` Desktop 与 Product Parity

新建 Tauri 2 Desktop，复用 React Console，并打包 `sesdbd` sidecar。优先 attach 已有 daemon，否则启动同一单写者实例。Renderer 不持有 bearer；所有本地访问走 allowlisted IPC，设置、批准、重建等由 Rust 主进程执行并显示原生确认。

五个完整视图：

- **Sessions**：全文搜索，provider/project/time filters，消息、推理、tool、diff、terminal、file renderer 和 evidence inspection。
- **Memory**：candidate review、approve、revoke、revision 与来源检查。
- **Activity**：真实 token/tool/error/provider/project 聚合与 coverage。
- **Recap**：确定性周/月卡片；BYO 总结必须显式触发并保存 query/evidence provenance。
- **Settings**：Provider roots、watch/index、embedding、Skill、daemon 与 rebuild。

增加 `sesdb skill detect|install|status|uninstall`。只修改已验证的宿主 Skill 目录；安装/升级必须确认，不支持的宿主返回 unsupported。

Beta 产出 macOS arm64/x64、Windows x64、Linux x64 安装包，可暂不签名；GA 必须签名/公证、提供校验和与 SBOM。使用隔离 HOME 对 Obelisk 与 SESDB 执行同一黑盒 journey，功能结果相等或明确超越后才能通过 Product Parity。

## 7. Q2：`v0.5.0-alpha.0` 全文、语义与 Hybrid

- `SearchChunkV1` 按 Turn/episode 聚合；长文本在 2 KiB UTF-8 安全边界切分、256B overlap，并记录脱敏文本 offsets 与 evidence event IDs。
- 全文使用 `unicode61 + trigram`；语义索引按稳定 `chunkId` 顺序构建 immutable USearch generation。
- 本地模型固定 revision 的 `intfloat/multilingual-e5-small`（384 维、MIT），通过 fastembed/ONNX；只有首次显式启用后下载，默认安装不联网。
- BYO 支持 OpenAI-compatible 与 Ollama embeddings。密钥只进入 OS keychain 或环境变量，配置只保存 `credentialRef`。
- 远端索引逐 Provider 显式授权，且只发送脱敏 SearchChunk。授权、模型、维度或 redaction policy 变化必须新建 generation。
- semantic 与 hybrid 使用固定 `RRF k=60`；默认每 Session 3 hits，最大 20。一路不可用默认报错，仅显式允许时降级并返回 warning。

## 8. Q3：`v0.6.0-alpha.0` Match、Lineage 与 Resume

- 实现 bounded `next/then/not-until/within`，拒绝无界否定和无界状态。
- 从 fork/resume/handoff/subagent correlation 建 immutable adjacency generation；双向 traverse 有深度上限、确定性排序、cycle disclosure 与 explain。
- 五 Provider 实现 `resume.describe`，只描述 native session、命中 turn/event 与真实能力；不执行 resume，不宣称 historical fork 或 cross-runtime handoff。

## 9. Q4：`v0.7.0-beta.0` 到 `v1.0.0`

- `Insight` 使用 append-only stream 与显式状态迁移；Memory 兼容映射为 candidate → proposed、approved → confirmed、revoked → superseded。
- subscription 先 replay through watermark，再 live tail；使用认证可恢复 cursor、at-least-once delivery、backpressure 和 `cursor_expired`。
- subscription 只允许 RFC 的确定性有界子集；semantic/hybrid、无界 lineage、LLM 推理和任意函数必须拒绝。
- SQL 与 SessionQL 在相同 `asOfSeq`、projection 和 owner policy 上做一致性测试。
- 先发布 `v1.0.0-rc.0`；G1-G12、跨平台、安全、性能、迁移和签名 release journey 全部通过后才发布 `v1.0.0`。

## 10. 公共接口

HTTP 增加：

- `POST /v1/query/execute`
- `POST /v1/query/explain`
- `POST /v1/query/subscribe`
- `POST /v1/resume/describe`
- `POST /v1/insights` 与 transition routes
- `POST /v1/sql/query`

SDK 暴露 RFC 原形 `QueryRequestV1`、`QueryPlanV1`、`QueryResultV1`、`QueryExplainV1`、`SubscribeRequestV1`、`ResumeDescriptorV1`、`IndexManifestV1`。Hosted Site 永远使用 Demo adapter，不探测 localhost，也不接 Tauri bridge。

## 11. 验收矩阵

- **Parser/IR**：grammar golden、roundtrip、未知版本/stage/source、source span、property/fuzz。
- **Query**：RFC G1-G12、reference/optimized differential、稳定分页、并发 append、cursor/policy/generation mismatch。
- **Search**：CJK、代码/path/domain、offsets、redaction、模型/维度变化、local/BYO mock、remote opt-in 防泄漏。
- **Durability**：每类 generation build/publish/switch kill point；sidecar/vector/analytics 删除或损坏后只从 L1 重建。
- **Subscription**：高水位并发 append、断线续传、重复但不遗漏、慢消费者、retention expiry。
- **Security**：四主体 scope、ABAC 变化、OIDC fixture、count/explain/cache 泄漏及 DuckDB 文件/网络/扩展/写入攻击。
- **Desktop**：adapter Playwright、真实 daemon、Tauri IPC、attach、sidecar crash/restart、五视图、离线/degraded/rebuilding、Hosted 零 localhost、三平台 smoke。
- **Benchmark**：同机 100/1k/10k，覆盖 structured/text/semantic/hybrid、rebuild、RSS、index size、Desktop cold start。500ms append-to-text-queryable 仅为记录目标，不是跨平台硬门槛。
- **Release**：Rust workspace、两套 TS、Site、architecture/baseline verifier、tarball、Desktop matrix 与隔离 journey。

## 12. 明确边界

- 默认安装不下载模型、不发送数据；本地或远端 embedding 均为 opt-in。
- 首版为本地单用户，但授权和索引从 Day One 支持 ABAC/OIDC 演进；canonical event 不写 `tenantId`。
- RFC §15 federation、历史 fork、跨 Runtime handoff execution、统一可证明删除和 Tool admission 不进入本路线。
- 不实现 Obelisk 任意 JS query sandbox；以 SessionQL、typed helpers 和受限 SQL 达成行为级 parity。

## 13. 当前执行状态

- [x] 双冻结基线与 upstream-watch v2 已落库并纳入 `npm run lint:baseline`。
- [x] GitHub milestones #5-#11 已建立。
- [x] Product Parity epic #28 与 SessionQL 1.0 epic #29 已建立。
- [ ] P0 公共 grammar/schema/capability/G1-G2 fixtures 正在收口，合入主分支前状态为 `in-progress`；RFC 继续保持 Draft。
- [ ] P1 `v0.4.0-alpha.0` 实现与 release gates 正在进行。
