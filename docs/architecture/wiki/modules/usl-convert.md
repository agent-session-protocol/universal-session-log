---
sources:
  - packages/usl-convert/src/harnesses/targets.ts 03adf731be0d HARNESS_RESUME_TARGETS
  - packages/usl-convert/src/harnesses/materialize.ts cf4fcd802f34 parseHarnessPathToBundle writebackBundleToHarness
  - packages/usl-convert/src/bundle.ts 74c48a0cbca8 SessionBundle validateBundle makeBundle BUILTIN_HARNESSES
  - packages/usl-convert/src/evidence.ts 5a32569bbef3 EvidenceBuilder importSourceFor
  - packages/usl-convert/src/pi.ts d5f17c1083c8 importPiSession exportPiSession
  - packages/usl-convert/src/dimagent.ts 4b75499211bd importDimagentSession exportDimagentSession
  - packages/usl-convert/src/claude.ts 353ff9026d08 importClaudeSession
  - packages/usl-convert/src/codex.ts 7a0075d89628 importCodexSession exportCodexSession
  - packages/usl-convert/src/native-unit.ts f8a4a87ba735 importKimiSourceUnit importDeepSeekSourceUnit
  - packages/usl-convert/src/cli.ts 7b3960061c07 main
  - packages/usl-convert/src/registry.ts d6632d906973 ADAPTER_REGISTRY adapterFor
  - packages/usl-convert/src/conformance.ts 4f65a7b5d384 runConformance
  - packages/usl-convert/src/materialize.ts f2c7b312f69c buildSnapshot
covers:
  - packages/usl-convert/
---

# usl-convert：跨 harness 转换层

## 职责

会话迁移分为两层。传统命令将原生记录转成附带证据和摘要的可移植快照。续聊接口覆盖 18 家内置 Harness，按目标写出一个文件、一组文件或数据库，并报告恢复命令与损失。

## 对外接口

- `BUILTIN_HARNESSES` 与 `HARNESS_RESUME_TARGETS` 对齐 18 个内置目标。ASP、USF、ATIF、STS 是四种交换格式。
- `parseHarnessPathToBundle` 和 `writebackBundleToHarness` 用于完整的离线读写。Kimi 写入 state 和分层 wire，DSH 写入独立头帧与压缩消息，Pi 写入树形 JSONL。
- `ADAPTER_REGISTRY` 服务于传统 `usl-convert` 子命令。其 Kimi 和 DeepSeek 单文件导出仍会报不支持，续聊使用上述独立接口。
- `runConformance` 和 `verifyBundleSources` 分别检查记录覆盖与源文件校验和。

## 数据怎么流

importer 先把原生字节或 SQLite transaction-consistent backup 固化成排序后的 source set，再逐条映射成 canonical event（`EvidenceBuilder.emit`，事件 id 由内容寻址确定 → 幂等），攒成 evidence 流；`buildSnapshot` 把事件按 run/turn/message/tool 分组物化成 pivot。bundle 的 `createdAt` 从 evidence 派生，最后用稳定键序 canonical JSON 计算 integrity digest；绝对 HOME 路径不进入 v2。exporter 反向时优先用 evidence 里存下的原生负载逐字还原，缺失才合成并声明 loss。

Claude 和 Codex 写回会展平非活动分支。OpenCode 旧版 JSON 存储也有单独的损失提示。18/18 双向回读验证文件互操作。实际恢复还依赖客户端发现、版本和账号状态。

## 改动指南

- 加 harness 先看 `bundle.ts` 的 `HARNESSES`、`evidence.ts` 的 `EvidenceBuilder` 和 `registry.ts` 的 `ADAPTER_REGISTRY`，再照着 `pi.ts`/`claude.ts` 的 importer 结构写 adapter；不要在 CLI 另建 dispatch 分支。
- 改 fidelity 矩阵：每轴 `preserved/partial/evidence-only/dropped/not-in-source` 必须在 importer 里逐条声明（`loss`/`fidelity`），不能只写 README。
- 坑一：**unknown block 幂等**——任何 canonical→native→canonical 重编码路径都不能二次包裹 `unknown` block（`pi.ts` 的 `piBlocksToCanonical` 和 `canonicalBlocksToPi` 都有专门分支；e-core `normalizeContent` 同款 bug 已修）。
- 坑二：**tool result 形状随 harness 变**——pi 用 `[text]` 块、codex 用 `[tool-result]` 块 + 工具实体 `result`。exporter 一律从工具实体取 result，别依赖 message 块形状。
- 坑三：dimagent 是 SQLite，读取必须走 SQLite backup API 并保留 snapshot artifact。它证明事务一致快照，不证明动态 live file/WAL 的逐字节身份。
- 坑四：确定性只能证明给定 source set 与 adapter revision 可复现；native record 是否遗漏必须由 `runConformance` 的 evidence/loss 对账单独证明。
- 测试门槛：`npm run check` 全绿，且 provenance 覆盖单/多文件、SQLite snapshot、篡改、移动根目录、v1 读取和 byte-identical rerun。
