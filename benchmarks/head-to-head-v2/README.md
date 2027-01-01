# USL / SESDB vs Obelisk · Head-to-head v2

同一台机器串行评测同一份语料的 100、1,000、10,000 会话。套件只需要 Node.js 22.13+ 和 macOS 或 Linux 上的 `ps`。两端使用已有可执行文件，基准本身无需安装 npm 依赖或构建引擎。

## 运行

```sh
node benchmarks/head-to-head-v2/run-head-to-head.mjs \
  --usl-daemon /absolute/path/to/sesdbd \
  --obelisk-cli /absolute/path/to/obelisk \
  --scales 100,1000,10000 --seed 20261230 \
  --output-dir /absolute/path/to/results
```

USL 守护进程也可通过 `SESDB_DAEMON` 或 PATH 提供。可选 `--usl-cli /absolute/path/to/sesdb` 会在隔离环境中核对 CLI 和守护进程返回的能力声明。计时使用守护进程公开 HTTP 接口。Obelisk 可从 PATH 自动发现。冷建和重建使用 CLI 本地模式，稳态查询与追加使用由其 CLI 启动的前台 loopback 服务。应使用支持 `serve --local-watch` 和自包含存储的最新版本。两端都记录选定可执行文件的 SHA-256 和可用版本信息。比较不同构建前应核对构建配置，尤其是 release 和 debug。

可以在临时前缀内安装上游最新发布的 Obelisk CLI，然后在上面的命令中传入其路径。该安装使用临时 npm 缓存。保留上游默认的可选 watcher 依赖，方便复现实测所用的常驻监听路径。

```sh
prefix="$(mktemp -d /tmp/obelisk-bench.XXXXXX)" &&
  npm_config_cache="$prefix/cache" npm install --prefix "$prefix" @obelisk-apps/cli@latest &&
  "$prefix/node_modules/.bin/obelisk" --version
# Use --obelisk-cli "$prefix/node_modules/.bin/obelisk".
```

未发现 Obelisk 时，驱动自动加载 [I0 冻结基线](../obelisk-baseline/baseline.json) 的 provider、journey、gate 和对应 I0 实测记录。历史 I0 语料是每会话两行的 Pi 数据，报告单独展示原始值和硬件信息，本次 Obelisk 列标为无实测。没有可用 USL 二进制时仍可运行可用的 Obelisk 或导出历史对照。

默认在调用目录的 `results/` 写一对时间戳命名的 JSON 和 Markdown。JSON 包含逐次采样、异常、硬件、二进制指纹、计分分母、语料 SHA-256 和阶段状态。Markdown 可直接粘贴。若某个阶段发生错误，报告保留已完成的指标并返回非零状态。每个引擎销毁临时 HOME 后才启动下一个引擎。临时卷余量低于默认 1 GiB 时停止当前引擎并清理其试验目录，`--min-free-mib` 可配置该余量。使用 `--engine usl` 或 `--engine obelisk` 可以独立复测某一端。

## 语料和计时口径

- `generate-corpus.mjs` 生成 Pi、Claude、Codex 原生路径和 JSONL。相同 seed 产生相同会话 ID、时间、相对路径及记录内容。阶段墙钟在语料生成后开始。小于 100 的测试规模至少需要 12 个会话，以覆盖四个 CJK 词在三个 provider 上的正例。
- Pi 包含父子树、显式 `inactive` 分支、图片、修改工具和失败输出。Claude 包含 thinking signature、内联子代理 sidechain、可选图像及工具错误状态。Codex 包含 `event_msg` 和 `response_item` 双流、`encrypted_content`、补丁调用与 unified diff。所有命令、路径和不透明负载均为合成数据，工具调用仅写入 JSONL。
- 空索引冷建阶段从公开导入操作测到索引可用。USL 先启动 daemon，通过 /v1/providers/enable-batch 注册三个空源并设置 reconcile 为 false。计时包含发布语料、一次 /index/reconcile 和水位核对。Obelisk 冷建从发布语料开始，包含 `--local --build` 进程启动。操作系统文件页缓存未清空。每个规模交替先运行的引擎。
- USL 全量重建从 L1 重放，验证索引 generation 改变。Obelisk `--build` 强制从语料全量重建，重建后重新核对来源。两端都包含各自公开操作的端到端开销。
- 存储在重建之后、追加之前测量。USL 计入 `sesdb.usl`、传统 `sesdb.sqlite` 一组文件及 `indexes/` 下分代 sidecar；Obelisk 计入 `obelisk.sqlite` 一组文件及 `blobs/`。SQLite 一组文件包含当时存在的 WAL、SHM 和 journal。两端均按设备号和 inode 去重硬链接，独立副本分别计入，符号链接不跟随。JSON 的 hardlinkAliases、aliasBytes、aliasAllocatedBytes 另列重复路径的数量和字节。报告同时提供文件逻辑字节及文件块占用，逻辑压缩比为原始 JSONL 字节除以引擎文件逻辑字节。Obelisk 使用 `self-contained` 模式，使可独立读取的数据与 USL 更接近。
- 追加从写入第一个字节前计时，到原生查询返回同条消息的唯一标记为止。USL 使用后台 watcher，Obelisk 使用前台服务的原生本地 watcher。两端都通过本地 HTTP 搜索验证可见性。连续 50 次，按 25 ms 间隔轮询，每次 30 秒截止。超时单独记录。p50、p95、p99 采用 nearest-rank。
- 六类查询每类先预热 3 次，再采样 30 次。英文和 CJK 使用原生全文检索；文件溯源使用 Obelisk `fileHistory()`，USL 使用 /v1/analytics/file-history 精确匹配工具路径。失败聚合使用 /v1/analytics/failures 和 Obelisk 的原生接口，只计命中标准 `Exit code 1` 的工具结果。SQL 多表聚合按项目统计会话数和各自的事件或消息数。单轮 batch 在一个公开调用中执行三个 SQL 内省子查询。USL 调用 /v1/batch。仅旧端点返回 404 时使用兼容路径，并在报告标出。两端投影中的事件和消息粒度有差异。报告记录每类调用方式，计时包括两端本地 HTTP 请求和响应解析。Obelisk 的前台服务使用随机 loopback 端口，并随本次评测销毁。
- 每 25 ms 用 `ps` 根据 PID/PPID 累加被测进程树 RSS，记录最大一次采样。共享内存可能重复计入，极短尖峰可能落在两个采样点之间。
- CJK 用四个 2/3 字词的逐会话真值测 recall 和 precision@10，另记嵌入长词的召回。保真评分从每个字段的前十个合成样本逐字比对。USL 从持久日志恢复证据 JSONL 并校验证据 SHA-256。Obelisk 先确认会话在自包含存储中，再跑本地 profile 的 USF 导出。该评分关注指定字段的字节存活，恢复合法的服务端凭据或实际恢复模型会话不在试验范围。
- 18 harness 探测由套件对隔离 HOME 里的 18 个候选原生路径做相同的元数据检查。产品原生发现另有成本和清单：USL 提供已注册 adapter 与发现源数量，Obelisk 提供索引中的源与 CLI 帮助中的独立 trace 格式。这些字段对应不同覆盖范围，18 个路径检查不等于 18 种 native ingest 支持。

## 快速自检和单独生成

```sh
node benchmarks/head-to-head-v2/selftest.mjs
node benchmarks/head-to-head-v2/generate-corpus.mjs \
  --scales 100,1000,10000 --seed 20261230
```

自检验证 seed、原生字段、报告写入、单调计时、进程树 RSS 和退出清理。单独运行语料生成器会打印临时目录供下游使用，完成消费后由调用方移除该目录。对决驱动自动清理语料和数据库。
