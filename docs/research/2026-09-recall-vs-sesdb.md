# Recall 与 SESDB：正面竞品审计（2026-09-03）

## 结论先行

[`samzong/Recall`](https://github.com/samzong/Recall) 已经是 SESDB 的**正面产品竞品**，
不是只有若干重叠能力的相邻项目。

- **产品威胁：高。** Recall 已把安装、22 个 source adapter、增量同步、TUI、
  FTS5 + 本地向量混合检索、用量统计、Agent Skill、只读 MCP、原 CLI resume/open、
  JSONL 导入导出和 Cloudflare Pages 分享串成可直接使用的个人产品。
- **底层替代威胁：中。** Recall 的核心模型仍是“把原生 transcript 归一化进
  SQLite 搜索索引”；它没有 USL 的 append-only durable authority、逐字节 source
  evidence、opaque payload 保真或 ASP 跨 harness 转换语义。
- **市场叙事威胁：高。** 对多数用户，“能搜到过去对话并继续工作”比“可证明的
  会话存储与迁移”更容易理解。若 SESDB 不能把可靠性与 fidelity 变成一条更好的
  可见工作流，架构优势不会自动转化为采用优势。
- **建议：不要按功能表全面追赶。** 先补发行与 agent-facing retrieval 的产品闭环，
  再用 evidence-backed handoff、rewrite 历史、可验证 provenance 和显式批准 Memory
  建立 Recall 难以补上的可信边界。

本报告冻结 Recall `main` 于
[`741f5c1`](https://github.com/samzong/Recall/tree/741f5c1681b0c8d64252092172b96f0a2af65f2e)
（提交时间 2026-09-03 03:08 UTC，对应仓库提交的 `2026-09-02T23:08:06-04:00`），
版本为 v0.5.8。SESDB 对照基线为本仓库 `1656e19`；工作区未提交内容不计为已交付。

## 1. 它到底是什么

Recall 的用户承诺是：扫描本机 AI coding CLI 的原生会话，把消息、工具事件、用量、
项目身份和 thread topology 归一化进一个 SQLite 索引，让人或 agent 搜索、查看、
导出、分享，并回到原来的 CLI 继续。

它不是 ASP 一类 session protocol，也不是跨 runtime 的 loss-aware converter。更准确的
产品分类是：

```text
local session search/index
  + usage dashboard
  + native session launcher
  + read-only agent memory interface
  + optional workflow/report extensions
```

源码的主数据流由项目自己概括为
`source adapters -> sync -> SQLite -> search -> CLI/TUI`；扩展通过稳定的 CLI
JSON/JSONL 协议消费核心，而不是链接 Rust API 或直接读取 SQLite。见
[`docs/extensions.md`](https://github.com/samzong/Recall/blob/741f5c1681b0c8d64252092172b96f0a2af65f2e/docs/extensions.md)。

## 2. 已交付能力：README 与源码对账

### 2.1 采集与索引

- `all_adapters()` 实际注册 **22 个 adapter**：Claude Code、OpenCode、Codex、Pi、
  OMP、Antigravity、Gemini、Grok、Kiro、Copilot CLI、Copilot Chat、Cursor、Cline、
  Roo、DeepSeek Harness、Kimi Code、Qwen Code、Kilo Code、Crush、MiMo Code、ZCode、
  Goose。证据见
  [`src/adapters/mod.rs#L347-L371`](https://github.com/samzong/Recall/blob/741f5c1681b0c8d64252092172b96f0a2af65f2e/src/adapters/mod.rs#L347-L371)。
- adapter contract 输出归一化的 session、message、usage event、session event、
  source path、thread role 与 parent link。增量同步用 source metadata/state 跳过未变化
  会话，并针对完整 live set 清理 stale index rows。
- Kimi 等多文件来源已有 unstable composite snapshot 防护；最近一轮 PR 集中修复了
  stale session、安全刷新、稳定 session id 和 sync context 可变性，说明团队已在处理
  增量索引最难的正确性边界，而不只是堆 adapter。

### 2.2 查询

- SQLite schema v12 同时维护 `unicode61` FTS5、按需 trigram FTS5 与
  `sqlite-vec` 384 维向量表。见
  [`src/db/schema.rs`](https://github.com/samzong/Recall/blob/741f5c1681b0c8d64252092172b96f0a2af65f2e/src/db/schema.rs)。
- 查询对 FTS 与 vector 结果执行 reciprocal rank fusion；语义 embedding 使用本地
  `multilingual-e5-small`，macOS 可走 Candle Metal。实现见
  [`src/db/search.rs#L126-L246`](https://github.com/samzong/Recall/blob/741f5c1681b0c8d64252092172b96f0a2af65f2e/src/db/search.rs#L126-L246)
  与
  [`Cargo.toml`](https://github.com/samzong/Recall/blob/741f5c1681b0c8d64252092172b96f0a2af65f2e/Cargo.toml)。
- CLI 支持 source、时间、目录/仓库身份、thread role、分页与排序过滤；默认 scope
  来自当前 Git 项目，并能把不同 worktree 归到同一 repo identity。

### 2.3 用户入口

- `recall` 直接进入 Ratatui TUI；另有非交互 `search`、`session list/show/export/
  share/resume/open`、`sync`、`usage`、`wrapped`、`info` 等命令。
- native resume/open 由各 adapter 返回原工具命令；这意味着“回到原 CLI”，**不是**
  把 Claude session 转成 Codex session。
- JSONL export schema v5 包含归一化 messages、usage、events 和 topology；export 在
  单个 SQLite transaction snapshot 中读取。字段定义见
  [`src/export.rs`](https://github.com/samzong/Recall/blob/741f5c1681b0c8d64252092172b96f0a2af65f2e/src/export.rs)。
- 分享通过 Cloudflare Pages 发布静态 HTML；本地页面 inventory 支持重新发布和
  unpublish。这是清晰的增长入口，但会跨越“local-first”隐私边界。

### 2.4 Agent 接口与扩展

- 内置 Skill 不只是命令清单，而是包含 bounded search、recent unfinished work、
  file history、share safety 和 resume/open 授权边界的工作流说明。见
  [`skills/recall/SKILL.md`](https://github.com/samzong/Recall/blob/741f5c1681b0c8d64252092172b96f0a2af65f2e/skills/recall/SKILL.md)。
- MCP server 是明确的**只读**面：`search_sessions`、`get_session`、
  `list_recent_sessions`、`file_history` 四个 tool；不负责 sync 或索引写入。见
  [`src/mcp.rs#L258-L360`](https://github.com/samzong/Recall/blob/741f5c1681b0c8d64252092172b96f0a2af65f2e/src/mcp.rs#L258-L360)。
- 官方扩展采用 `recall-<name>` 外部二进制与版本化 JSON/JSONL 契约。目前仓库包含
  reflect、powercontext、probe；`rx` 还扩展到 harness 安装、模型/provider catalog
  和 gateway launch。这让 Recall 从“历史搜索器”向 coding-agent 工作台延伸。
- `recall trace <commit|file|line>` 很有差异化潜力，但
  [`docs/trace.md`](https://github.com/samzong/Recall/blob/741f5c1681b0c8d64252092172b96f0a2af65f2e/docs/trace.md)
  明确标为 design proposal / not implemented，不应计入当前能力。

## 3. 工程与发行成熟度

截至冻结日：

| 指标 | Recall | SESDB / 本仓库 | 解读 |
|---|---:|---:|---|
| GitHub stars | 79 | 44 | 都很早期，但 Recall 已领先 |
| forks | 12 | 0 | Recall 已出现外部扩散 |
| 创建时间 | 2026-04-09 | 2026-08-29 | Recall 多约 4.5 个月迭代 |
| source adapters | 22 | 5 | Recall 的覆盖面优势显著 |
| 当前核心版本 | 0.5.8 | SESDB 0.3.0-alpha.0 | 版本号不可直接比较，发行完成度可比较 |
| release tags | 32 | 5 | Recall 发布节奏非常快 |
| 预编译资产 | macOS arm64/x64、Linux x64、Windows x64 | 当前 SESDB release 无二进制资产 | 安装摩擦差距明显 |
| Rust `#[test]` 标记（静态计数） | 864 | SESDB engine 33 | 只反映覆盖投入，不等同独立测试数 |
| license | MIT | MIT | 无许可证防线 |

Recall v0.5.8 release 的四个平台资产约 8.6–9.8 MB，并提供 Homebrew 安装。最新冻结
commit 的 GitHub CI 为 green；本次审计另外在 clean clone 上尝试执行
`cargo test --workspace`，但本机在链接测试二进制前耗尽磁盘空间，未把这次本地运行计为
通过证据。

绝对下载量仍低：v0.5.8 冻结时四个资产合计 13 次下载。不能据此判断真实 Homebrew
安装量，但可以判断它还没有形成不可追赶的分发规模。

## 4. 与 SESDB 的能力矩阵

| 能力 | Recall 0.5.8 / `741f5c1` | SESDB / USL `1656e19` | 判断 |
|---|---|---|---|
| 本地多源索引 | 22 adapters | 5 providers | Recall 明显领先 |
| 增量同步 | delivered | delivered，daemon + 分层 watcher | 都已交付；正确性模型不同 |
| 文本检索 | unicode61 + trigram FTS5 | unicode61 + trigram + bounded short fallback | 接近 |
| 语义检索 | 本地 E5 + sqlite-vec + RRF | 未交付 | Recall 领先 |
| 交互产品 | TUI + usage + wrapped | localhost Console | Recall 完整度更高 |
| Agent Skill | delivered | delivered | 都已交付 |
| MCP | 4 个只读 tools | 未形成同等开箱 MCP 产品面 | Recall 领先 |
| 原工具 resume/open | 多数 adapter delivered | SESDB 产品面未集成 | Recall 领先 |
| 导入导出 | 归一化 JSONL v5 | ASP bundle / converter | 目标不同 |
| 跨 harness 转换 | 非目标 | 四路 evidence-first converter | SESDB/USL 独有 |
| 原生字节 evidence | 无通用 source artifact/digest/span 权威层 | delivered | SESDB/USL 独有 |
| opaque payload 保真 | 归一化文本模型不能承诺 | typed unknown + native evidence | SESDB/USL 独有 |
| durable authority | SQLite/WAL；本地 source 仍是事实来源，import 则只落 SQLite | append-only USL L1，SQLite 可重建 | SESDB/USL 更强 |
| rewrite/delete 历史 | stale row 会被 reconcile 删除；语义仍在讨论 | generation + visibility control，历史留在 L1 | SESDB/USL 更强 |
| SessionQL | 固定 CLI/MCP query surface | 类型化计划与 foundation grammar | SESDB 更强但产品价值尚未充分显现 |
| Memory | transcript recall；reflect 属派生报告 | candidate → explicit approve → revisioned revoke | SESDB 更可信 |
| sharing | Cloudflare Pages delivered | 无同等公共分享 | Recall 领先，但有泄密风险 |
| 扩展机制 | 外部命令 + 官方二进制 catalog | 无同等扩展产品 | Recall 领先 |

这里最关键的区分不是“SQLite vs append log”本身，而是**能否回答并证明**：

1. 原始 source 的哪些字节产生了这条结果？
2. source 被 truncate/rewrite/delete 后，过去发生过什么？
3. 导出后是否仍能逐字节验证、声明 loss，并在另一个 harness 恢复？
4. reasoning signature、encrypted content 等不可解析负载是否仍在？

Recall 当前模型擅长“找到可读文本”，SESDB/USL 应该擅长“保存、证明、迁移完整事件”。

## 5. Recall 的强点

### 5.1 它交付的是第一屏价值

安装一个二进制、`recall sync`、打开 TUI 搜索，是无需理解 protocol、event schema、
watermark 或 evidence 的闭环。README 主叙事也始终围绕用户结果，而非基础设施。

### 5.2 adapter 扩张速度快，而且开始补正确性

v0.5.8 一次加入约十个 adapter；随后连续修复 snapshot、stale deletion、stable ID、
round-trip contract 和 hot-path benchmarks。仅看 provider 数量会低估其执行速度。

### 5.3 搜索体验已满足市场默认预期

关键词、CJK trigram、本地多语言 embedding、RRF、project/repo scope、recent sessions、
file history 已组合成完整检索面。SESDB 即使底层更可靠，缺少语义召回和 MCP 时，
用户仍会感到“搜不到”或“agent 不会主动用”。

### 5.4 产品面具备自增长回路

- Skill / MCP 让 agent 使用 Recall；
- share 让结果离开本机并带回项目曝光；
- usage/wrapped 提供可分享的轻量价值；
- extensions 与 rx 把用户留在同一个命令品牌下。

## 6. Recall 的弱点与可利用边界

### 6.1 “Keep the memory”主要是搜索索引，不是保真 session substrate

`RawMessage` 最终只有 role、content、timestamp；export message 也只有这几个核心字段。
工具调用可被抽成 event，但没有通用的 source artifact hash、byte span、canonical event
映射与 loss declaration。因此 round-trip conformance 证明的是 Recall 自己的**归一化
contract**，不是 native transcript 的逐字节 round trip。

### 6.2 删除与改写不是审计历史

完整 live-set reconcile 会删除 stale session row；公开 issue
[`#70`](https://github.com/samzong/Recall/issues/70) 仍在讨论跨 source 的删除语义。
这适合镜像索引，不适合作为可恢复、可审计的会话事实账本。

### 6.3 分享安全仍未闭环

公开 issue
[`#190`](https://github.com/samzong/Recall/issues/190) 要求在 share/export 前扫描 secrets，
说明当前公开分享仍主要依赖 Skill 指令与用户检查。SESDB 不应照抄 public sharing；若
未来提供，应先做 evidence-aware redaction、显式 preview 和确定的发布授权边界。

### 6.4 语义检索强，但质量证据弱于产品宣称

仓库有 CodSpeed microbench 与隐藏 eval harness，但没有在主文档给出可复现的 retrieval
质量数据集、Recall@k/NDCG 基线或与纯 FTS 的消融。其优势是真实可用，不等于质量已经
被系统证明。

### 6.5 单一高贡献维护者风险

GitHub contributor 统计中主要维护者贡献 219 次，其余个人贡献者均为个位数。快速
迭代是优势，同时也是 bus factor 与长期 adapter 维护风险。

## 7. 对 SESDB 的建议

### P0：下一轮必须完成

1. **把 Recall 固定进竞品账本。** 冻结 `741f5c1` 做黑盒 journey；另设 rolling watch，
   不自动移动验收靶点。至少记录 adapter 增长、MCP tools、semantic search、删除语义、
   share secret scanning 和 trace 实现状态。
2. **解决安装与发行，不再只发布源码标签。** 为 `sesdb` + `sesdbd` 提供 macOS arm64/
   x64、Linux x64、Windows x64 的可直接安装资产和 checksum；给出一条真正可执行的
   quick start。没有这个，Console、Skill、Memory 都难以被试用。
3. **交付只读 MCP retrieval 面。** 最小四件套可对齐 `search`、`recent sessions`、
   `get timeline`、`get evidence`；输出必须带 generation、`asOf`、`builtThrough`、
   partial/match mode 与 evidence link。不要让 MCP 直接读 SQLite。
4. **做一条 3 分钟差异化 demo。** 同一份含 truncate/rewrite、subagent、tool event、
   Codex encrypted reasoning 的 fixture：先搜索，再查看原始 evidence，再 cross-harness
   handoff，最后验证 bundle digest。把“更可靠”变成用户能看到的动作。

### P1：随后 4–6 周

5. **语义搜索作为可重建 projection，而非新权威层。** 先冻结真实 session retrieval
   benchmark 和 FTS-only baseline，再选择 sqlite-vec 或替代方案；结果必须报告质量、
   首次模型下载、索引时间、RSS、查询 p50/p95 与无模型降级路径。
6. **只扩最有采用价值的 providers。** 优先 OpenCode、Gemini、Cursor；每个 adapter
   必须通过多 artifact、rewrite/delete、opaque evidence 与 clean-room conformance，
   不用数量换掉证明能力。
7. **把 converter 接到搜索结果。** `sesdb search/session -> inspect evidence -> handoff
   --to <harness>` 应成为单一产品路径，而不是让用户自行拼装 SESDB 与 usl-convert。
8. **把 Memory 的信任边界产品化。** Console 和 Skill 明确展示 candidate/approved/
   revoked、证据来源、revision 与 scope；这是 Recall 的 transcript recall 没有覆盖的点。

### P2：验证后再做

9. 以 evidence lineage 实现 commit/file/session trace；不要先做相关性即因果的“AI
   总结”。
10. 评估 TUI 或 Desktop，但不要为了界面复制 Recall。若 Console 已能完成 search、
    evidence inspection、handoff 和 Memory approval，它就是更符合 SESDB 边界的主 UI。

## 8. 建议的对外定位

不要说“另一个更好的本地 session search”。Recall 已经占据这个简单叙事。

建议用两层话术：

> **Recall helps you find an old conversation. SESDB lets you prove, recover, and carry the
> whole session across agents.**

中文可表述为：

> **Recall 找回过去的对话；SESDB 保存可验证的完整会话，并把它安全带到另一个 agent。**

第一层先交付同样清晰的 search/continue 价值，第二层再展示四个硬差异：native evidence、
rewrite history、opaque fidelity、cross-harness handoff。只讲第二层会显得抽象，只做第一层
则会落入 Recall 已领先的红海。

## 9. 建议冻结的验收场景

后续与 Recall 做 clean-room 黑盒比较，至少覆盖：

1. 100 / 1k / 10k sessions 的 cold sync、noop sync、append-to-search、RSS、DB size；
2. CJK、代码 token、错误栈、同义改写的 FTS/hybrid 质量；
3. 同 mtime rewrite、partial write、多文件 Kimi snapshot、zstd DeepSeek；
4. source truncate/delete 后的索引与历史行为；
5. subagent parent topology、tool call/result、file history；
6. export/import 后的稳定 ID、字段保留与 native opaque payload loss；
7. MCP boundedness、scope 默认值、错误与 stale-index 可观测性；
8. share/export secrets 和本地绝对路径泄露；
9. 原 CLI resume 与 SESDB cross-harness handoff 的语义差异。

比较结果必须把 `delivered`、`documented`、`proposed` 分开；Recall 的 `trace` 当前只能记为
proposed。

## 10. 验证记录与信息源

- 源码审计：clean clone `samzong/Recall@741f5c1`。
- 上游 CI：冻结 commit 的
  [CI run](https://github.com/samzong/Recall/actions/runs/33710255401) 成功。
- release 与发行资产：
  [v0.5.8](https://github.com/samzong/Recall/releases/tag/v0.5.8)。
- 功能入口与 adapter 表：
  [pinned README](https://github.com/samzong/Recall/blob/741f5c1681b0c8d64252092172b96f0a2af65f2e/README.md)。
- 版本演进：
  [CHANGELOG](https://github.com/samzong/Recall/blob/741f5c1681b0c8d64252092172b96f0a2af65f2e/CHANGELOG.md)。
- 本地验证命令：`cargo test --workspace`；依赖完成大部分编译后因本机
  `No space left on device` 退出，未执行测试。失败属于审计环境容量，不是 Recall 测试
  失败；功能验证采用上述冻结 commit 的成功 CI run。

GitHub stars、forks、下载数是 2026-09-03 的瞬时快照；它们会变化，不应作为长期固定
事实。功能事实则固定到上述 commit，避免上游更新导致报告漂移。
