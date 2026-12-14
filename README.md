<p align="center">
  <img src="docs/reference/logo.svg" alt="yoryon-harness" width="112">
</p>

<h1 align="center">yoryon-harness</h1>

<p align="center"><strong>零依赖的通用 Agent 执行护栏 CLI · 用可执行规则、看门狗与钩子守住工程边界</strong></p>

<p align="center">
  基于 Node.js (&gt;= 18) 原生 ESM 构建，无任何外部 npm 依赖。将仓库结构巡检、进程组超时熔断、隔离沙盒回执、Agent/Git 双层门禁、Worktree 回收与 ADR 生命周期管理封装为轻量的命令行工具，适配 Python、TypeScript/JavaScript、Swift、Go、Rust 等多语言代码库。
</p>

<p align="center">
  <code>Node.js &gt;= 18</code> · <code>原生 ESM</code> · <code>零外部依赖</code> · <code>MIT License</code>
</p>

## 为什么采用可执行护栏

在面向 AI 编码 Agent 维护项目时，长篇 Markdown 规则文档通常会带来三个问题：持续占用上下文窗口、随代码迭代迅速失真、无法在命令执行或代码提交时产生确定性拦截。

`yoryon-harness` 将高频工程约束沉淀为可直接执行的确定性检查：

- **极简且自治的入口**：每个项目独立维护自己的 [`AGENTS.md`](AGENTS.md)（例如本仓库的 `AGENTS.md` 仅 80 字节，只记录 `npm test` 与 `node ./bin/harness.js doctor`）。项目无需拆分额外的 `PROJECTS.md`，直接把精简的验证命令与少量领域红线写在 `AGENTS.md` 中，其余目录白名单、链接完整性、测试契约与架构分层全部交由工具自动校验。
- **可自修诊断**：`harness doctor` 与 `harness hook` 报错时输出精确的文件路径、行号、规则码与修复提示，Agent 可以直接依据诊断自修复。
- **执行期防线**：借助进程组看门狗、独立运行沙盒与受保护路径检查，拦截无限挂起命令、手写轮询死循环、临时文件污染仓库以及篡改测试基线等常见问题。
- **零依赖复用**：完全使用 Node.js 标准库实现，无构建步骤，也不向目标项目引入任何运行时依赖。

## 核心能力

### 1. 一键初始化与规范同步（`harness init` / `harness sync`）

`harness init` 为新项目或已有仓库搭建精简骨架（`AGENTS.md` 起步模板、`README.md`、`docs/{adr/superseded,standards,runbooks,reference}`、`docs/adr/TEMPLATE.md`、`docs/reference/INDEX.md`、`tests/`、`work/`、`artifacts/`），自动合并 `.gitignore` 忽略项，并安装 Git 与 Agent 钩子。初始化后，各项目可自由在 `AGENTS.md` 中补充各自的验证命令与少量红线，无需创建 `PROJECTS.md`。

后续升级工具版本时，执行 `harness sync` 会补齐缺失目录（包括 `docs/standards/`）、自动补全缺失的 `docs/adr/TEMPLATE.md` 与 `docs/reference/INDEX.md`、合并 `.gitignore` 规则并更新 Git 与 Agent 钩子配置，默认保留项目自定义的 `AGENTS.md`（仅在缺失时生成起步模板；只有显式传入 `--force` 时才会重置 `AGENTS.md`），同时不覆盖已有业务文档与 `.agents/harness.json`。

```bash
# 初始化目录骨架、AGENTS.md 起步模板、.gitignore 条目与双层钩子
harness init

# 升级目录骨架、.gitignore 与钩子配置，保留项目自定义 AGENTS.md（加 --force 才重置 AGENTS.md）
harness sync
```

### 2. 确定性静态与结构巡检（`harness doctor` / `harness rule`）

内置 24 条零依赖静态规则，覆盖目录规范、配置防篡改、文档治理、本地死链、测试防作弊与多语言声明式架构边界。支持 `--json` 输出结构化结果用于 CI 或 Agent 解析，也可随时通过 `harness rule` 查阅任意规则说明。

```bash
# 运行全部静态巡检（别名：harness check）
harness doctor

# 输出 JSON 诊断报告
harness doctor --json

# 查看全部规则或查询单条规则详情
harness rule --all
harness rule AST001
```

当前生效规则一览：

| 规则码 | 分类 | 检查内容 |
| :--- | :--- | :--- |
| `DIR001` | 结构与配置 | 校验根目录与 `docs/` 白名单（`docs/` 仅允许 `adr/`、`standards/`、`runbooks/`、`reference/`），根目录默认放行常规工程文件（含 Python、JS/TS、Swift `Package.swift`、Go `go.mod`/`go.work`、Rust `Cargo.toml`/`rustfmt.toml` 等）与最小通用目录，拦截非法散落脚本、二进制资源与未声明根目录（项目自有目录可在 `rootAllowlist` 中放行；根目录白名单保留 `PROJECTS.md` 以兼容存量仓库） |
| `GIT001` | 结构与配置 | 确保 `.gitignore` 包含 `work/` 与 `artifacts/`，防止临时沙盒与产物被提交 |
| `CFG001` | 结构与配置 | 校验 `.agents/harness.json` 的 JSON 语法、顶层键白名单（含 `docs.allowlist` 与 `docs.budgets`）、字段类型与正则合法性 |
| `CFG002` | 结构与配置 | 保护 `.agents/harness.json` 不被未授权新增、修改或删除，禁止 Agent 绕过或单方面篡改护栏配置；仅在人类明确批准后才可通过 `HARNESS_ALLOW_PROTECTED=1` 放行 |
| `ADR001` | 文档与链接 | 校验 `docs/adr/` 与 `docs/adr/superseded/` 中的决策文档使用唯一的四位编号 `NNNN-<slug>.md`（豁免 `docs/adr/TEMPLATE.md`） |
| `ADR002` | 文档与链接 | 校验状态为 `Superseded` 的 ADR 已归档至 `docs/adr/superseded/`，且包含 `Superseded by` 引用与非空失效说明 |
| `ADR003` | 文档与链接 | 校验 ADR 文档符合 `docs/adr/TEMPLATE.md` 结构约定（包含与文件名四位编号一致的 `# ADR-NNNN:` 标题、状态与 `YYYY-MM-DD` 日期元数据，以及非空的背景、决策、影响三节；`TEMPLATE.md` 豁免） |
| `DOC001` | 文档与链接 | 校验 `docs/standards/`、`docs/runbooks/` 与 `docs/reference/` 下的文档已在 `.agents/harness.json` 的 `docs.allowlist` 对应槽位中显式登记（默认拒绝未登记文件，不可通过 `harness-ignore` 豁免；`INDEX.md` 与 `.gitkeep` 豁免） |
| `DOC002` | 文档与链接 | 拦截 `docs/standards/`、`docs/runbooks/` 与 `docs/reference/` 中的过程性、按日期/阶段/版本命名或增补类文档（如 `-supplement`、`stage2`、`v14`、`2026-11-05`、`acceptance`、`retrospective`、`增补` 等），长期核心规范应在 `docs/standards/` 内原地更新 |
| `DOC003` | 文档与链接 | 可选文档体积预算检查：配置 `.agents/harness.json` 的 `docs.budgets` 后，按槽位（`adr`/`standards`/`runbooks`/`reference`）校验文件数（`maxFiles`）、单文件行数（`maxLines`）与字节数（`maxBytes`）上限 |
| `REF001` | 文档与链接 | 校验 `docs/reference/` 下每个文件均在 `INDEX.md` 标准三列表中登记 |
| `REF002` | 文档与链接 | 拦截对已提交 `docs/reference/` 封存外部参考资料的原地修改（`INDEX.md` 除外）；需要持续演进的项目规范应放在 `docs/standards/` 原地更新，不再堆叠增补文件链 |
| `LNK001` | 文档与链接 | 检查 Markdown 本地文件与图片链接的目标是否存在，且文件名大小写与磁盘一致 |
| `LNK002` | 文档与链接 | 检查 Markdown 本地 `#anchor` 锚点是否存在对应的标题 slug 或 HTML `id` |
| `VOX001` | 文档与链接 | 拦截长期文档中残留的对话口吻（如 `根据你的要求`、`As you requested`） |
| `SUP001` | 文档与链接 | 校验行内豁免注释格式（Markdown 使用 `<!-- harness-ignore CODE: reason -->`，代码与测试文件使用 `# harness-ignore CODE: reason` 或 `// harness-ignore CODE: reason`），要求规则码有效且原因非空 |
| `TST001` | 测试与防作弊 | 校验 `tests/` 按领域能力命名（拦截 Python、JS/TS、Swift、Go、Rust 中的阶段或编号命名），并校验 Python `class Test<Subject>:` / `def test_<scenario>_<expected>()` 与 JS/TS `describe("Test<Subject>")` / `it("test_<scenario>_<expected>")` 分层组织 |
| `TST002` | 测试与防作弊 | 拦截测试中对业务逻辑的 Mock 与 Monkeypatch（如 `unittest.mock`、`MagicMock`、`jest.mock`、`vi.mock`、`sinon.stub`），保留纯环境变量覆写 |
| `TST003` | 测试与防作弊 | 拦截对 `.agents/harness.json` 中 `protectedPaths` 受保护路径的未授权修改或删除（授权更新基线时设置 `HARNESS_ALLOW_PROTECTED=1` 放行） |
| `TST004` | 测试与防作弊 | 检查 `tests/` 中的 `subprocess.run`、`spawnSync`、`execSync`、`execFileSync` 调用是否显式传入 `timeout` |
| `TST005` | 测试与防作弊 | 可选黑盒测试边界护栏：配置 `.agents/harness.json` 中的 `testBoundaries` 后，拦截测试从 `sourceRoots` 导入 `publicEntries` 之外的内部模块（设为 `[]` 即纯 CLI 黑盒模式），默认同时禁止下划线开头的私有模块与符号（放行 Python `__version__` 等双下划线导出） |
| `MTX001` | 测试与防作弊 | 对比 `HEAD` 校验 `protectedMatrices` 中 CSV/TSV 的 `immutableColumns`，阻止篡改或删行 |
| `AST001` | 架构边界 | 按 `architecture.layers` 的 `allowImportsFrom` 声明检查模块间的单向导入边界，支持 Python、JS/TS、Swift（自动解析 `Package.swift` target）、Go（自动解析 `go.mod`）、Rust（自动解析 `Cargo.toml`）、Java/Kotlin 及 C/C++/ObjC |
| `AST002` | 架构边界 | 按 `architecture.coreCleanliness` 扫描多语言核心模块（Python、JS/TS、Swift、Go、Rust、Java/Kotlin、C/C++/ObjC、C#、Ruby、Shell），屏蔽注释（含 Swift/Rust 嵌套块注释）后拦截命中 `forbiddenPatterns` 的硬编码耦合或禁用调用 |

### 3. 进程组看门狗与隔离沙盒执行（`harness watch` & `harness run`）

`harness watch` 在独立进程组中托管任意子命令，关闭交互式 `stdin`（常规文件重定向除外），并提供三重自动熔断：总执行时长上限（`--timeout`）、静默无输出检测（`--idle-timeout`，默认 `5m`）、剥离时间戳与 ANSI 控制码后的连续重复行循环熔断（`--max-repeat`，默认 `100`）。触发熔断时向整个进程组发信号并在宽限期后升级 `SIGKILL`（返回码 `124`），避免孤儿进程残留；同时支持 `--tty` 环境注入与外层终端透传，并对非 TTY 管道下的原地进度条重绘做节流去重，防止正常进度刷新被误判为死循环。

`harness run` 为每次验收分配带时间戳的独立沙盒 `work/<run-id>/` 与产物目录 `artifacts/<run-id>/`，自动注入 `HARNESS_RUN_ID`、`HARNESS_TASK_NAME`、`HARNESS_WORK_DIR`、`HARNESS_ARTIFACTS_DIR` 环境变量，实时落盘 `stdout.log`、`stderr.log` 与结构化执行回执 `receipt.json`，并可直接叠加 `--timeout` 与 `--tty` 选项。

```bash
# 看门狗模式：限制总时长 90s、静默 2m 熔断、连续 80 行重复熔断
harness watch --timeout 90s --idle-timeout 2m --max-repeat 80 -- npm test

# 兼容彩色输出与进度条重绘
harness watch --timeout 5m --tty -- pytest -v

# 隔离沙盒验收：自动产出 artifacts/<run-id>/receipt.json
harness run verify --timeout 2m -- npm test
```

### 4. Agent 与 Git 双层自动化门禁（`harness hook`）

`harness hook install` 一次性配置 Agent 钩子与 Git 钩子，并与现有 Git hook 脚本安全合并，不覆盖仓库已有逻辑：

- **Agent `PreToolUse` 钩子（`harness hook pre-tool`）**：拦截未设置 `harness watch --timeout` 或 `harness run --timeout` 的非守护命令，同时阻止 `while true`、`for ((;;))`、`while/until/for ... sleep` 及独立 `sleep` 等手写轮询循环。
- **Agent `Stop` 钩子（`harness hook run --agent`）**：在回合结束时执行轻量结构巡检、过期沙盒回收与 `MTX001` 不可变列自动恢复；自动识别纯只读回合与工作区摘要缓存命中并短路放行，跳过重型类型检查，避免打断 TDD 红灯或中间协作状态。
- **Git `pre-commit` 钩子（`harness hook run --staged`）**：并行运行 `doctor` 与面向变更文件的增量静态门禁，按项目配置自动调用 `Ruff`、`Ruff Format`、`Pyright`、`Pyrefly`、`ESLint`、`Prettier` 与 `tsc --noEmit`，并在通过后将下一提交树预签名写入 `<git-dir>/harness-verify-cache.json`，供后续回合复用。
- **Git `reference-transaction` 钩子**：在引用提交后静默执行 `harness clean --worktrees --quiet`，同时配置本地 `fetch.prune=true`（若为 GitHub 仓库且 `gh` 已登录，尝试同步开启 `deleteBranchOnMerge`）。

```bash
# 安装 Git 与 Agent 双层钩子（也可单独指定 --git 或 --agents）
harness hook install

# 手动运行完整静态门禁（--staged 仅查暂存区，--full --no-cache 全量无缓存执行）
harness hook run
harness hook run --full --no-cache
```

### 5. 沙盒与 Git Worktree 安全清理（`harness clean`）

沙盒回收默认按 `12h` TTL 清理 `work/`、`artifacts/`、`.agents/teamwork/` 以及 `.agents/` 下的杂散目录，也支持通过 `--keep <N>` 限制保留份数或 `--all` 全量清空，同时始终保护 `.gitkeep`、`.gitignore` 与 `.agents/` 配置目录。

Worktree 清理（`--worktrees`）在执行前检测公共 `.git` 目录和各 worktree 的活动锁（`index.lock`、`locked` 等）与冷却期（`--cooldown` / `worktreeCooldownMs`），防止干扰并发运行中的会话；安全清理失效 worktree 元数据、各 Agent 容器目录中的孤立幽灵目录（内置支持 Antigravity、Cursor、Claude Code、Codex，支持通过 `worktreeAgents` 扩展）、已合并或上游已删除的 `[gone]` 分支以及空引用目录。建议首次执行先运行 `--dry-run` 预览。

```bash
# 先预览将被回收的沙盒文件与空间大小
harness clean --dry-run

# 保留最近 6 小时且最多 5 份沙盒产物
harness clean --max-age 6h --keep 5

# 预览并清理失效 worktree、幽灵目录与 [gone] 分支
harness clean --worktrees --dry-run
harness clean --worktrees
```

### 6. ADR 架构决策生命周期（`harness adr`）

源码能够说明当前实现，但难以保留关键取舍的背景与已废弃方案的原因。`harness adr` 管理四位连续编号的架构决策文档，并与 [`docs/adr/TEMPLATE.md`](docs/adr/TEMPLATE.md) 模板及 `ADR001`、`ADR002`、`ADR003` 巡检规则形成闭环。

```bash
# 创建下一个顺序编号的 ADR（docs/adr/0001-use-postgres.md）
harness adr new use-postgres

# 标记旧决策已失效、写入失效说明并自动归档至 docs/adr/superseded/
harness adr supersede 0001 migrate-to-sqlite --reason "单机部署优先降低运维复杂度"
```

## 精简文档目录布局

`docs/` 仅保留源码无法直接表达的四类长期信息：架构决策（`adr/`）、原地演进的核心规范（`standards/`）、高频操作手册（`runbooks/`）与封存的外部参考资料（`reference/`）。其中 `standards/`、`runbooks/` 与 `reference/` 受 `DOC001` 显式白名单与 `DOC002` 反过程文档规则约束。临时工作数据与验收产物固定落在被 `.gitignore` 忽略的 `work/` 和 `artifacts/`，架构分层与保护规则集中声明在受 `CFG002` 保护的 `.agents/harness.json` 中由代码强制校验。

```text
<repo>/
├── AGENTS.md                 # 项目自有 Agent 入口（记录验证命令与少量领域红线）
├── README.md                 # 面向人类读者的项目说明与使用指南
├── .agents/
│   ├── harness.json          # 白名单、文档治理、受保护路径、架构分层与 worktree 配置（受 CFG002 保护）
│   └── hooks.json            # Agent PreToolUse 与 Stop 钩子声明
├── docs/
│   ├── adr/                  # 活跃架构决策记录（NNNN-<slug>.md，受 ADR001–ADR003 约束）
│   │   ├── TEMPLATE.md       # 双语 ADR 模板（与 harness adr new 对齐）
│   │   └── superseded/       # 已推翻决策归档（含 Superseded by 与失效说明）
│   ├── standards/            # 原地演进的项目长期规范（受 DOC001–DOC003 约束，支持原地维护）
│   ├── runbooks/             # 高频排障、发布与运维 SOP（受 DOC001–DOC003 约束）
│   └── reference/            # 封存的外部协议摘录与静态资源（REF001/REF002 + DOC001–DOC003）
│       └── INDEX.md          # 标准三列登记索引
├── tests/                    # 领域化真实测试（TST001–TST005）
├── work/                     # (.gitignore) 临时运行沙盒，按 TTL 自动清理
└── artifacts/                # (.gitignore) 验收日志与 receipt.json 回执
```

## 快速开始与配置

### 安装与日常命令

需要 Node.js `>= 18.0.0`。可通过全局链接、项目本地 `npx` 或直接运行源码入口使用：

```bash
# 方式一：克隆后全局链接 `harness` 命令
git clone <repo-url>
cd yoryon-harness
npm link

# 方式二：作为工具依赖安装后通过 npx 调用
npx harness init
npx harness doctor

# 方式三：在本仓库内直接执行 CLI 入口
node ./bin/harness.js doctor
```

常用工作流命令：

```bash
harness init                                 # 初始化精简骨架、AGENTS.md 起步模板与钩子
harness sync                                 # 升级目录与钩子，保留自定义 AGENTS.md
harness doctor --json                        # 执行全部 24 条确定性静态检查
harness watch --timeout 60s -- npm test      # 在进程组看门狗保护下执行测试
harness run verify --timeout 2m -- npm test  # 在隔离沙盒中运行验收并输出 receipt.json
harness hook run                             # 运行 doctor + 增量 Lint/格式化/类型检查
harness clean --worktrees --dry-run          # 预览可清理的失效 worktree 与过期分支
harness adr new use-postgres                 # 按顺序编号新建架构决策记录
```

### 配置 `.agents/harness.json`

`harness init` 与 `harness sync` 不会覆盖已有的 `.agents/harness.json`。配置文件由 `CFG001` 自动校验语法、字段类型与正则表达式，并由 `CFG002` 防止 Agent 未经人类授权单方面修改或绕过护栏规则（仅在人类明确批准后才可通过 `HARNESS_ALLOW_PROTECTED=1` 提交配置变更）。以下为典型配置示例：

```json
{
  "rootAllowlist": [".github", "apps", "packages"],
  "docs": {
    "allowlist": {
      "standards": ["api-contract.md", "ui-design-system.md"],
      "runbooks": ["release-and-verify.md"],
      "reference": ["logo.svg", "benchmark.csv"]
    },
    "budgets": {
      "standards": { "maxFiles": 8, "maxLines": 400 },
      "runbooks": { "maxFiles": 6, "maxBytes": 32768 }
    }
  },
  "protectedPaths": ["tests/fixtures/baseline.json", "tests/verifier"],
  "protectedMatrices": [
    {
      "path": "docs/reference/benchmark.csv",
      "immutableColumns": ["case_id", "expected"]
    }
  ],
  "worktreeSharedPaths": [".env.local", ".venv"],
  "testBoundaries": {
    "sourceRoots": ["src"],
    "publicEntries": ["src/index.js"],
    "forbidPrivateSymbols": true,
    "exemptFiles": ["tests/legacy.test.js"]
  },
  "architecture": {
    "layers": [
      {
        "name": "cli",
        "path": "bin/app.js",
        "allowImportsFrom": ["core", "adapters"]
      },
      {
        "name": "core",
        "path": "src/core",
        "allowImportsFrom": []
      }
    ],
    "coreCleanliness": [
      {
        "paths": ["src/core"],
        "forbiddenPatterns": ["\\bnode:child_process\\b"]
      }
    ]
  }
}
```

核心字段说明：

- `rootAllowlist`：除默认通用目录（`.agents`、`bin`、`src`、`docs`、`tests`、`work`、`artifacts`、`experiments`、`dist`）与常规多语言配置文件（Python、JS/TS、Swift、Go、Rust 等）外，按需放行的项目根目录或文件。
- `docs.allowlist`：按槽位（`standards`、`runbooks`、`reference`）声明允许存在的长期文档精确路径或 glob（`DOC001`），未登记文件默认被拦截，且不可使用 `harness-ignore` 豁免。
- `docs.budgets`：可选文档体积预算（`DOC003`），支持为 `adr`、`standards`、`runbooks`、`reference` 分别设置 `maxFiles`、`maxLines` 与 `maxBytes` 上限。
- `protectedPaths`：禁止未授权修改或删除的基线与只读校验路径（`TST003`）。
- `protectedMatrices`：声明 CSV/TSV 中的不可变列（`MTX001`），触发篡改时 `harness hook run` 会自动从 `HEAD` 恢复对应单元格。
- `worktreeSharedPaths`：在关联 Git worktree 中自动软链接主仓库的本地环境文件或虚拟环境目录（如 `.env.local`、`.venv`），避免重复安装依赖。
- `testBoundaries`：可选黑盒测试导入边界配置（`TST005`），通过 `sourceRoots`、`publicEntries`（纯 CLI 黑盒模式设为 `[]`）、`forbidPrivateSymbols` 与 `exemptFiles` 约束测试仅通过公开入口验证。
- `architecture.layers` / `architecture.coreCleanliness`：分别驱动 `AST001` 多语言分层单向导入检查（支持 Python、JS/TS、Swift、Go、Rust、Java/Kotlin、C/C++/ObjC）与 `AST002` 核心模块纯度正则扫描。
- `worktreeAgents`、`worktreeContainers`、`projectRegistryDirs`、`worktreeCooldownMs`：按需扩展自定义 Agent 的 worktree 扫描目录、项目注册表位置及清理冷却时间。

## 仓库入口

- [AGENTS.md](AGENTS.md)：极简 Agent 验证入口
- [bin/harness.js](bin/harness.js)：CLI 命令分发入口
- [.agents/harness.json](.agents/harness.json)：本仓库自身启用的目录白名单、测试边界、架构分层与核心纯度配置
- [.agents/hooks.json](.agents/hooks.json)：本仓库 Agent `PreToolUse` 与 `Stop` 钩子配置
- [docs/adr/TEMPLATE.md](docs/adr/TEMPLATE.md)：双语 ADR 决策模板
- [docs/reference/INDEX.md](docs/reference/INDEX.md)：外部参考与静态资产登记索引
- [package.json](package.json)：包元数据、Node 版本约束与测试脚本
