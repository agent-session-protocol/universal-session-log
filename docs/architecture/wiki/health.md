---
generated: cargo test --workspace + cargo build --release --bin sesdbd + npx -y knip@5 --reporter json (per package) + code-map
generated-at: 0253989931361493709ab12fa9aedd79a917fe45
---

# 体检报告

本轮以拟交付源文件为扫描对象，历史改动次数取自合并前的公开基线。生成标记指向该基线，便于干净提交后复查。

## 死代码

Rust 工作区测试和构建未见 dead_code 告警。未安装 nightly，未运行 cargo-udeps。knip 5 的三个包报告排除 dist 后有 30 条未使用导出提示。文件级复核发现 `site/lib/cn.ts` 只重导出 cnfast，在站点组件和路由中未找到引用。

### 疑似（存在动态引用痕迹，需人工确认）

`packages/sesdb/scripts/smoke-packed-install.mjs` 由 CI 调用。`site/public/console-mode.js` 由 `site/app/console/layout.tsx` 以静态 URL 加载。两者均保留。

## 循环依赖

knip 5 不接受 cycles 参数。用 code-map 对 74 个 TS/TSX 源文件的静态导入图做深度优先检查，发现 2 条回边。未覆盖 Rust 模块内调用。

- packages/sesdb/src/cli-init.ts → packages/sesdb/src/trace-cli.ts → packages/sesdb/src/index.ts → packages/sesdb/src/cli-init.ts

- packages/sesdb/src/trace-cli.ts → packages/sesdb/src/index.ts → packages/sesdb/src/trace-cli.ts

## 高危热点

按公开基线近 12 个月修改次数乘以当前源码行数排序。该指标反映复核成本。

| 文件 | 修改次数 | 行数 |
|---|---:|---:|
| `crates/sesdb-engine/src/index.rs` | 3 | 3916 |
| `crates/sesdb-engine/src/daemon.rs` | 4 | 2744 |
| `packages/sesdb/src/index.ts` | 3 | 1722 |
| `crates/sesdb-engine/src/provider.rs` | 2 | 2133 |
| `packages/sesdb/src/cli.ts` | 3 | 1141 |
| `packages/usl-convert/src/claude.ts` | 4 | 627 |
| `packages/usl-convert/src/pi.ts` | 4 | 550 |
| `packages/usl-convert/src/codex.ts` | 4 | 440 |
| `packages/usl-convert/src/dimagent.ts` | 4 | 402 |
| `crates/usl-core/src/store.rs` | 2 | 765 |

## 断点

code-map 在上述源码范围发现 0 个解析失败或未解析的相对导入。模板字符串动态导入对静态解析不可见，需结合入口复核和运行测试。
