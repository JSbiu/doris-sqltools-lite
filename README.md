# Doris SQLTools Lite

A lightweight, file-first SQL workbench for **MySQL**, **Apache Doris**, and **Spark Thrift (HiveServer2)** in VS Code. Execute SQL directly from `.sql` files, inspect results, `EXPLAIN` plans, and full errors in one unified output panel, copy AI-ready context or raw TSV, and stream full result exports locally.

面向 VS Code 的 **MySQL**、**Apache Doris** 与 **Spark Thrift** 轻量 SQL 工作台。文件中的 SQL 直接执行，结果、执行计划和完整错误收敛到同一个输出面板；复制只分“原始内容”和“带上下文引用”，导出只负责完整产物。

- **Current Release / 当前版本**: `1.1.0` (`jsbiu.doris-sqltools-lite`)
- **Minimum VS Code / 最低版本**: `1.90.0` · **License**: MIT · **Self-contained bundle** (no external SQLTools or system npm required)
- [English Overview](#english-overview) · [Screenshots](#screenshots) · [中文说明](#中文说明)

---

## English Overview

### Key Features

- **Cursor-level execution**: Press `Ctrl+Enter` to run the SQL statement under the cursor, or `Ctrl+Alt+Enter` to inspect its execution plan (`EXPLAIN` / `EXPLAIN VERBOSE` / `EXPLAIN FORMATTED`).
- **Unified output panel**: Results, execution plans, and full error diagnostics share one panel with on-demand tabs and two actions (**Copy** and **Export**). Sorting and filtering stay strictly view-only without mutating exported data.
- **File-first SQL directives**: Declare `-- @default-connection:`, `-- @connection:`, `-- @default-param:`, `-- @name:`, `-- @copy: extra|origin`, `-- @output:`, and `-- @encrypt:` right inside your `.sql` file.
- **AI-friendly context copy**: `@copy: extra` produces structured metadata + file/line references (supports **T3 Code**, **Codex**, and standard **Markdown `file://`** formats) without bloating prompts with full SQL text; `@copy: origin` copies raw TSV or plan text.
- **Streaming full TSV export**: Export large results directly to disk via `@output` or the panel Export button with atomic temp-file publication and cancellation safety.
- **Local-first security**: Passwords and field-protection keys stay in VS Code `SecretStorage`; connection metadata uses `machine`-scoped user settings; TLS verification is enabled by default with custom PEM CA support.

### Supported Engines

| Engine | Protocol | Auth & Transport |
| --- | --- | --- |
| **MySQL** | MySQL protocol | Password, TLS, custom PEM CA |
| **Apache Doris** | MySQL protocol (FE `9030`) | Password, TLS, custom PEM CA |
| **Spark Thrift** | HiveServer2 Thrift (`10000`) | `SASL/PLAIN`, `NOSASL`, binary transport |

### Installation

- **VS Code Marketplace**: Search **`Doris SQLTools Lite`** (`jsbiu.doris-sqltools-lite`) in Extensions, or run:
  ```bash
  code --install-extension jsbiu.doris-sqltools-lite
  ```
- **Open VSX** (Cursor / Windsurf / VSCodium / Trae): Search `jsbiu.doris-sqltools-lite` in the Extensions panel.
- **GitHub Releases (VSIX)**: Download `doris-sqltools-lite-1.1.0.vsix` from [Releases](https://github.com/JSbiu/doris-sqltools-lite/releases) and install via `code --install-extension doris-sqltools-lite-1.1.0.vsix`.

### Quick Start

1. Open **Doris SQLTools Lite** in the Activity Bar and create a connection (supports pasting `mysql://`, `jdbc:mysql://`, `jdbc:hive2://`, or `mysql -h ...` commands for quick import).
2. Create or open a `.sql` file and declare your default connection at the top:

```sql
-- @default-connection: Analytics Doris
-- @default-param: biz_date = 2026-10-30
-- @copy: extra

-- @name: Daily Orders
SELECT dt, COUNT(*) AS order_count
FROM orders
WHERE dt = '${biz_date}'
GROUP BY dt;
```

3. Place the cursor on the query and press `Ctrl+Enter` (Run) or `Ctrl+Alt+Enter` (Explain).

---

## Screenshots

### Unified Output Panel (Results & Execution Plan)

![Unified Results Panel](media/screenshots/output-results.png)

![Execution Plan Tab](media/screenshots/output-plan.png)

### Connection Manager (Quick Import & TLS)

![Connection Form](media/screenshots/connection-form.png)

---

## 中文说明

当前发布版本 `1.1.0`（扩展 ID：`jsbiu.doris-sqltools-lite`）。

### 核心能力

- 光标级执行：`Ctrl+Enter` 执行光标所在或最近一条 SQL。
- 统一输出：结果、计划和错误共用同一个面板、三个按需出现的 Tab、两个动作：复制、导出。
- 文件级连接：文件默认连接、语句级连接覆盖和按连接保留会话。普通查询、计划和 `@output` 发现只执行过明确只读语句的会话已断开时，会在提交前重连一次。
- SQL 参数：`${name}`、默认值、候选值、参数页和实际发送 SQL 预览。
- 执行计划：MySQL `EXPLAIN`、Doris `EXPLAIN VERBOSE`、Spark `EXPLAIN FORMATTED`。
- 复制模式：`@copy: extra` 给 AI 引用包，`@copy: origin` 只给计划原文或原始 TSV。
- 引用格式：默认 T3 Code 行内路径，可切换 Codex 原生引用或标准 Markdown 本地文件链接。
- 完整导出：`@output` 或面板“导出”流式写出完整 TSV。
- 字段保护：`@encrypt` 声明的结果字段按当前输出模式处理；不再设置全局模式入口。
- 顺序批次：作为高级命令保留，不进入日常右键菜单和输出面板。

### 文档导航

| 文档 | 内容 |
| --- | --- |
| [使用指南](docs/usage.md) | 连接、SQL 注释、参数、执行、计划、结果、导出、会话和批次 |
| [安全模型](docs/security.md) | SecretStorage、TLS、字段保护、密钥与工作区信任 |
| [反馈 schema v1（1.x 兼容）](docs/feedback-schema.md) | 旧反馈字段与兼容规则；1.0 输出界面不再使用 |
| [架构](docs/architecture.md) | 模块分层、会话模型、驱动、Webview、文件完成点和测试边界 |
| [开发与验证](docs/development.md) | 环境、构建、测试、预览、真实数据库检查和打包 |
| [产品定位](docs/product.md) | 目标用户、产品原则、1.0 承诺和版本策略 |
| [界面与交互](docs/ux.md) | 共享布局、页面职责、状态、响应式、可访问性和验收流程 |
| [发布检查清单](docs/release-checklist.md) | 稳定版发布门禁 |
| [变更日志](https://github.com/JSbiu/doris-sqltools-lite/blob/main/CHANGELOG.md) | 版本阶段和主要变化 |
| [历史与设计记录](docs/history.md) | 旧版实现背景、实测和设计沿革 |
| [Skill](https://github.com/JSbiu/doris-sqltools-lite/blob/main/skills/doris-sqltools-lite/SKILL.md) | 使用本扩展编写 SQL 时的 AI 操作约定 |

### 安装

推荐直接从扩展商店安装：

- **VS Code Marketplace**：搜索 `Doris SQLTools Lite`（`jsbiu.doris-sqltools-lite`），或执行 `code --install-extension jsbiu.doris-sqltools-lite`。
- **Open VSX（Cursor / Windsurf / VSCodium 等）**：搜索 `jsbiu.doris-sqltools-lite`。
- **GitHub Releases**：下载对应版本的 `.vsix` 离线安装。

从源码构建并本地安装：

```bash
pnpm install --frozen-lockfile
pnpm test
pnpm run package
code --install-extension ./doris-sqltools-lite-1.1.0.vsix --force
```

> 从旧本地版 `local.doris-sqltools-lite` 切换到商店版 `jsbiu.doris-sqltools-lite` 时，既有连接列表与设置会自动沿用；由于 SecretStorage 随扩展 ID 隔离，首次连接需重新输入密码，如使用字段加密请先从旧版导出密钥再于新版导入。

### 快速开始

1. 在活动栏打开 **Doris SQLTools Lite**。
2. 在“连接”视图执行 **添加连接**。
3. 选择 Doris、MySQL 或 Spark Thrift，填写连接目标并测试。
4. 新建 `.sql` 文件，在第一条 SQL 前声明默认连接。
5. 将光标放在 SQL 上，按 `Ctrl+Enter` 查看结果，或按 `Ctrl+Alt+Enter` 查看计划。
6. 在输出面板按 **复制** 或 **导出**。

```sql
-- @default-connection: 分析 Doris
-- @default-param: biz_date = 2026-10-30
-- @copy: extra

-- @name: 订单汇总
SELECT dt, COUNT(*) AS order_count
FROM orders
WHERE dt = '${biz_date}'
GROUP BY dt;
```

连接名称、表名、字段和参数按实际任务替换。

## 常用工作流

### 统一输出面板

- `Ctrl+Enter` 执行当前语句。
- `Ctrl+Alt+Enter` 获取当前语句的执行计划。
- 结果、计划和错误进入同一个输出面板的“结果 / 计划 / 错误”三个 Tab；错误 Tab 只在执行失败时出现，取计划不覆盖结果，失败也不覆盖已有结果或计划。
- 面板只有两个动作：**复制**、**导出**。筛选和三态排序只改变当前表格，不影响复制和导出的顺序。
- 输出面板锁定在 Webview 视口内；页头、Tab 和操作栏保持可见，结果表横向滚动条固定在当前结果区底部。
- 有结果集的语句显示面板；真实无结果集的写入只显示完成通知；执行失败自动打开错误 Tab，通知只提示完整错误已写入输出面板。
- 面板保留 `maxResultRows` 行；完整导出写出全部结果。

### 复制：origin / extra

`-- @copy: extra` 是默认值：

- 计划 Tab 复制引用、引擎/连接、参数、耗时和计划正文。
- 结果 Tab 复制引用、引擎/连接、参数、耗时、行列数和原始 TSV；列头只由 TSV 提供，不另列字段清单。
- 错误 Tab 复制引用、引擎/连接、参数、耗时和完整错误。
- SQL 不复制正文，只给来源文件引用；默认 T3 Code 行内路径，按 `dorisSqlLite.referenceFormat` 可切换为 Codex 原生引用或标准 Markdown 本地文件链接。

`-- @copy: origin` 只复制当前内容：

- 计划 Tab 复制纯计划正文。
- 结果 Tab 复制纯 TSV，可直接贴到表格。
- 错误 Tab 复制纯错误文本。

复制只使用面板已加载的行；需要完整结果时使用导出。

#### 文件引用格式

`dorisSqlLite.referenceFormat` 控制“复制 SQL 引用”和结果、计划、错误 `extra` 中的来源引用，默认 `t3code`：

| 值 | 输出示例 | 用途 |
| --- | --- | --- |
| `t3code` | `` `D:/queries/orders.sql:12-24` `` | T3 Code 文件芯片；单行显示 `12`，多行显示 `12-24` |
| `codex` | `【D:/queries/orders.sql†L12-L24】` | Codex 原生文件引用 |
| `markdown` | `[orders.sql:12-24](file:///D:/queries/orders.sql#L12-L24)` | 标准 Markdown 本地文件链接，支持 Windows、Unix 和 UNC 路径 |

未保存 SQL 仍显示为 `未保存 SQL · L12-24`。修改设置后，已打开的输出面板在下一次复制时立即生效。

### 执行计划

- 将光标放在 SQL 上，按 `Ctrl+Alt+Enter`。
- 计划 Tab 保留完整缩进和全部行。
- 计划正文始终可见；字段保护只影响结果数据和导出，不再遮挡计划或 SQL 引用。

### 完整 TSV

```sql
-- @output: results/orders_2026-10-30.tsv
SELECT * FROM orders WHERE dt = '2026-10-30';
```

`@output` 查询只提交一次，逐行写盘，不追加预览 LIMIT。已有文件不覆盖。

### 顺序批次

```sql
-- @batch-script: scripts/days.ps1
-- @batch-init: ["设置变量"]
-- @batch-steps: ["清理当天", "回填当天"]
```

执行 `Doris SQLTools Lite: 顺序分批执行 SQL`。脚本输出参数数组，扩展预检全部批次后按顺序执行。完整用法见 [使用指南](docs/usage.md#顺序分批执行)。

### 字段保护

```sql
-- @encrypt: {"user_id":"user","owner_id":"user"}
```

字段保护由 SQL 注释声明，AI 通过 skill 生成 SQL 时可以直接决定保护哪些字段。声明的结果字段按当前输出模式处理，结果 Tab 只显示只读的“N 字段已保护”徽章；没有全局状态栏。密钥导入导出和切换原文留在命令面板。详细算法与密钥管理见 [安全模型](docs/security.md)。

## 命令

| 命令 ID | 标题 |
| --- | --- |
| `dorisSqlLite.addConnection` | `Doris SQLTools Lite: 添加连接` |
| `dorisSqlLite.newQuery` | `Doris SQLTools Lite: 新建 SQL 查询` |
| `dorisSqlLite.setConnection` | `Doris SQLTools Lite: 为当前文件选择连接` |
| `dorisSqlLite.resetFileSessions` | `Doris SQLTools Lite: 重置当前文件的会话` |
| `dorisSqlLite.editConnection` | `Doris SQLTools Lite: 编辑连接` |
| `dorisSqlLite.runQuery` | `Doris SQLTools Lite: 执行光标处 SQL` |
| `dorisSqlLite.runQueryToTsv` | `Doris SQLTools Lite: 执行并导出完整 TSV` |
| `dorisSqlLite.runBatch` | `Doris SQLTools Lite: 顺序分批执行 SQL` |
| `dorisSqlLite.copySqlReference` | `Doris SQLTools Lite: 复制 SQL 引用` |
| `dorisSqlLite.toggleDataMode` | `Doris SQLTools Lite: 切换字段密文 / 字段原文` |
| `dorisSqlLite.exportDataKeys` | `Doris SQLTools Lite: 导出字段加密密钥` |
| `dorisSqlLite.importDataKeys` | `Doris SQLTools Lite: 导入字段加密密钥` |
| `dorisSqlLite.decryptSelectedValue` | `Doris SQLTools Lite: 解密选中字段值` |
| `dorisSqlLite.cancelQuery` | `Doris SQLTools Lite: 取消当前查询` |
| `dorisSqlLite.explainQuery` | `Doris SQLTools Lite: 查看光标处执行计划` |
| `dorisSqlLite.testConnection` | `Doris SQLTools Lite: 测试连接` |
| `dorisSqlLite.removeConnection` | `Doris SQLTools Lite: 删除连接` |
| `dorisSqlLite.forgetPassword` | `Doris SQLTools Lite: 清除已保存密码` |
| `dorisSqlLite.setExportDirectory` | `Doris SQLTools Lite: 设置默认导出目录` |
| `dorisSqlLite.clearExportDirectory` | `Doris SQLTools Lite: 清除默认导出目录` |
| `dorisSqlLite.forgetSqlParameters` | `Doris SQLTools Lite: 清除当前文件的查询参数` |

## 配置

| 设置 | 默认值 | 作用 |
| --- | --- | --- |
| `dorisSqlLite.connections` | `[]` | 非敏感连接元数据，用户级 `machine` 作用域 |
| `dorisSqlLite.maxResultRows` | `1000` | 面板保留和复制使用的最大行数 |
| `dorisSqlLite.referenceFormat` | `"t3code"` | SQL 引用格式：`t3code`、`codex` 或 `markdown`；修改后下一次复制立即生效 |
| `dorisSqlLite.exportDirectory` | `""` | TSV 默认目录；空值表示每次选择 |
| `dorisSqlLite.exportChunkRows` | `5000` | 导出时每批写入行数 |
| `dorisSqlLite.escapeSpreadsheetFormulas` | `false` | 复制和导出 TSV 时默认保留原值。要在电子表格中打开或粘贴时可开启公式转义 |
| `dorisSqlLite.sqlParameters` | `true` | 启用 `${name}` 参数替换 |
| `dorisSqlLite.readRowLimit` | `0` | 读取停止上限；`0` 跟随预览上限，`-1` 读取完整结果 |
| `dorisSqlLite.queryIdleTimeoutMs` | `300000` | Spark Thrift 提交、单次状态查询和结果拉取的超时，以及 MySQL/Doris 结果开始返回后的空闲超时。`0` 关闭此超时 |

## 安全摘要

- 密码只保存在 VS Code SecretStorage。
- 连接清单不含密码，使用用户设置 `scope: machine`。
- SQL 参数保存在本机扩展状态。
- 字段密钥独立保存在 SecretStorage。
- MySQL / Doris TLS 默认校验证书链和 DNS 主机名。
- 分批脚本只在受信任工作区运行。
- 扩展不自动发送 SQL、结果、计划、错误诊断或参数到远端服务。

完整边界与报告入口见 [安全模型](docs/security.md) 和 [SECURITY.md](SECURITY.md)。

## 复制给 AI

输出面板的“复制”根据 `@copy` 生成：

- `extra`：引用链接、引擎/连接、实际参数、耗时、计划正文、结果摘要与 TSV 或完整错误。
- `origin`：只复制当前 Tab 的原始内容，适合贴表格或交给其他工具。

SQL 正文不进入复制包；来源引用按 `dorisSqlLite.referenceFormat` 生成，默认 T3 Code 行内路径。Codex 环境可切换为 `codex`，需要通用 Markdown 链接时使用 `markdown`。AI 按行号读取。结果、计划和错误 `extra` 对未保存 SQL 只标“未保存 SQL”，不复制正文；显式“复制 SQL 引用”或错误引用才回退为带语言标记的原始 SQL 模板。计划请求、审核清单和固定提示语不重复复制；计划审核要求由 skill 维护。
受保护参数同样按当前字段模式输出：字段密文模式下 `extra` 只带密文，字段原文模式下才带明文。

## 开发

```powershell
pnpm install --frozen-lockfile
pnpm lint
pnpm test
pnpm run test:vscode
pnpm run package
```

常用辅助命令：

```powershell
pnpm run preview:webviews
pnpm run check:docs
pnpm run check:webview
pnpm run check:bundle
```

开发环境要求 Node.js 22+ 与 pnpm 11.25.0。扩展 bundle 目标运行时为 Node 20，最低 VS Code 版本为 1.90.0。详细说明见 [开发与验证](docs/development.md)。

## 产品边界

当前工作流聚焦：

- 一次一条 SQL，配合文件级会话。
- 结果、计划和错误进入同一个输出面板。
- 有界结果预览与完整文件导出。
- `@copy: origin` 的纯内容和 `@copy: extra` 的 AI 引用包。
- 由 SQL 注释声明的字段保护。

顺序批次保留为高级命令，不进入日常右键菜单；AI 反馈 JSON、计划请求和审核清单不再出现在复制/保存界面。

SQL 智能补全、对象编辑、SSH 隧道编排、事务工作台和自动 AI 调用属于外部工具或后续版本方向。1.0 的范围与承诺见 [产品定位](docs/product.md)。

## 许可

MIT。字段加密声明见 [LICENSE](https://github.com/JSbiu/doris-sqltools-lite/blob/main/LICENSE)，运行时依赖的完整许可证文本见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
