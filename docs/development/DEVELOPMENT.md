# 固定开发入口与基础设施

开发规范唯一入口：[AGENTS.md](../../AGENTS.md)。本文讲操作；功能实现状态仍以[状态文档](../status/BACKEND_STATUS.md)为准。全部材料见[文档索引](../README.md)。下文工具/源码路径均相对仓库根目录。

## 1. 工具与安装

- Python 开发/CI 使用 `.python-version`（3.13），包最低支持 3.11；每个 worktree 自己安装 `.venv`。
- uv 基线 0.13.9，放 PATH 或 `~/.local/bin/uv`。入口可由系统 Python 3.10+ 引导，但不会拿它替代项目虚拟环境。
- Node 推荐 `.node-version`（CI 固定 22.23.5），也支持本机已有的 Node 24.x；Node 22 至少 22.13。npm 用锁文件安装。
- 需要 Git、GNU make；系统工具须先准备，项目不会自动改系统软件、Git 全局配置或外部训练环境。

```sh
make install          # frozen backend + npm ci --include=dev + 仓库本地 hooks
make help
```

后端同步 `vis-agent/vis-test/spaces` extras，跳过上游 dashboard 的隐式 npm 构建。`spaces` 用于保留的 Parquet 回归，不会部署云服务。前端不会借用其他 worktree 的 node_modules。

`make install-backend` / `make install-web` 可单独安装，CI 用这两个目标；`make hooks` 可单独启用 hooks。锁文件不符时修复/审查锁，不用无约束 install 刷新全部依赖。Python 解析时间上限以 `pyproject.toml` 的 UTC `tool.uv.exclude-newer` 为准；定向更新截止日期时同时更新该配置与锁，避免不同时区的日期解释漂移。新增 Python 依赖使用 `uv add ... --exclude-newer=<至少一周前日期>`；新增前端依赖使用 `npm add --before=<至少一周前日期>`。

## 2. 一个任务分支，一个 worktree

主 worktree 固定留在 `main`，不在此开发；未 checkout 的遗留 `visml` 分支只是一条旧 ref，不代表另一套活动代码。

```sh
make worktree-new BRANCH=feat/my-task             # 默认从 main 创建；也可 BASE=...
# 进入输出的 .worktrees/<分支可读前缀>-<完整摘要> 目录
make install
make worktree-check
git status
```

helper 通过 Git 注册信息检查绑定；分支名绝不当成路径或 shell 执行，拒绝路径逃逸、同分支重复 checkout、detached 开发以及主目录分支错位。已有但尚未 checkout 的分支可显式交给 new；已 checkout 的分支不能重复创建。旧的非标准目录不被自动接管。

提交与集成：

```sh
make ci
git add <本次改动>
git commit -m "feat: focused change"       # 显式、小步；工具不自动 commit
make worktree-finish BRANCH=feat/my-task   # 工作区干净；只 fast-forward main，不 push
```

主分支与任务分支分叉、任一方有未提交/未跟踪文件时 finish 拒绝；不会 reset/rebase/强推。finish 保留任务分支与目录，不能把尚未提交的成果当成已集成。

删除前先在任务目录运行 `make clean`，再回到主目录运行 `make worktree-remove BRANCH=feat/my-task`。clean 只删除可重建的虚拟环境、web 依赖、构建产物与缓存，不删 `.local` 数据、不清理别的 worktree。remove 拒绝当前目录、main、脏目录、尚未合并的提交及剩余忽略文件。删除/集成/失败 checkout 清理前，还会只读检查 index，拒绝 assume-unchanged、skip-worktree 及组合标志（即使 status 看起来干净）；先审查修改与标志，工具不会自动清除。先备份并自行处理数据，不提供 force 捷径。

这是一套项目门禁，不是操作系统沙箱：用户仍可绕过 hooks 或直接调用 Git，因此不能声称 Git 本身强制任意操作都满足工作流。

## 3. 启动与隔离

```sh
make dev                 # 后端，仅绑定 loopback，隔离 .local/data
make dev PORT=7862 DATA_DIR=/explicit/development/data
make dev-web             # Notebook 工作区前端，另开终端；代理同 worktree 后端
```

开发服务默认使用当前 worktree 的 `.local/data`，不碰真实 `~/.vis-ml/`。main 后端默认 7861、web 默认 5173；任务目录派生稳定端口。端口冲突会失败，不自动换端口或终止其他进程；可显式指定 PORT。派生端口不是数学上的全局唯一保证。

前端代理自动跟随同 worktree 默认后端端口；自定义后端 `PORT` 时给前端显式设置 `VISML_API_TARGET=http://127.0.0.1:PORT`。Notebook 工作区用法与验证说明见[前端指南](../guides/WEB.md)。

若要查看真实数据，必须显式指定 `DATA_DIR`；这不是默认测试/开发步骤。运维与生产用法见[后端指南](../guides/BACKEND.md)，不要将凭证复制到任务分支。

## 4. 检查、测试与 CI

| 命令 | 实际执行 |
|---|---|
| `make check-backend` | uv 锁一致性、Ruff format/check、mypy、fork 版本与 lock、本地文档链接检查 |
| `make check-web` | ESLint（零警告）、TypeScript 编译检查 |
| `make check-docs` | 自有导航/文档的本地 Markdown 目标检查；不联网、不验证全部锚点 |
| `make check` | 上述两类静态检查 |
| `make test` | Python 全量离线回归：Vis-ML、基础设施、选定上游 SDK/SQLite/Trace/Artifact/Registry/console/安全/fragments 回归（不含前端；前端测试用 `make test-web` 或 `make ci`） |
| `make test-backend` | 仅 Vis-ML 与基础设施，较快反馈 |
| `make benchmark` | [离线 SDK 与查询性能基准](BENCHMARKS.md)，保存本机报告，可选跨版本比较 |
| `make test-web` | 编译真实 TS 纯函数并用 Node test runner 回归，不拿 typecheck 充当单测 |
| `make build-web` | TypeScript + Vite 生产构建 |
| `make ci` | 后端 check/test + web check/test/build；与 CI jobs 使用同一底层入口 |
| `make format` | 只格式化自有 Python 范围，不 stage、不修正业务内容 |

Python 静态门禁覆盖 `visml/`、`tests/visml/`、`tests/infra/` 与入口/门禁/文档检查脚本。mypy 检查全部 Vis-ML 模块和脚本的未注解函数体，但尚非全量 strict 注解；仅可解释的 optional 第三方边界允许局部豁免。继承的整个 Trackio 仓库没有被假称已全部类型化/重新格式化，上游集成点由选定回归保护。

前端仍由 `typescript-compiler` 别名下的 TypeScript 7 编译；TypeScript 6 仅提供 ESLint parser 所需 API，不是把实际类型检查降级。`tsconfig.json` 只检查浏览器 `src/`，`tsconfig.node.json` 单独检查 Vite 配置并显式使用本 worktree 的 Node 类型；`make check-web` / build 同时执行两者。`@types/node` 是锁定的直接开发依赖，不依赖父目录恰好存在的 `node_modules/@types`。依赖变化后先 `make install`，不要借用上级或其他 checkout 的安装掩盖缺包。

默认测试先清除继承的 TRACKIO_*/VISML_*/WANDB_* 和 GIT_* 配置（包括远端地址、write token、运行模式、bucket 与 webhook），以及 Space/HF 鉴权和代理配置，再注入临时 TRACKIO_DIR、HF 离线和直连本地测试的代理豁免。HF 离线标志本身不能阻止自托管传输；不需要真实模型、GPU、W&B 登录或云凭证。它们不等于断电、soak 或浏览器端到端验收。web 默认测试覆盖路由/动态标签、API/WS 客户端、Working Set/面板库、SwanLab 调色板与按需调度器、表格过滤与思维块纯函数，不假称所有浏览器 UI 交互已经测全；真实数据浏览器验收为显式可选步骤，见前端指南。

`.github/workflows/visml-ci.yml` 对 main 的 push/PR 启用 backend 与 web jobs，使用 Python 3.13、固定 uv 与 `.node-version`。权限仅 contents: read，不发布、不调用本机 W&B。上游 15 个 workflows 原样归档为 `.yml.disabled`，不再误跑 Python 3.10、云清理、评论或发包。已退役的 Changesets/pnpm 整组材料在 `archive/upstream/release-tooling/`，不再保留根 Node 工程。

**远端边界**：项目已配置 GitHub `origin` 并启用 `VisML CI`，但本地验证仍不等于远端 CI 已通过。仓库文件本身不能自动启用远端分支保护；若仓库权限支持（公开仓或具备分支保护能力的计划），应将两个 job 设为 `main` 的 required checks 并禁止直接 push，否则需依赖本地 hooks 与工作流自律。

## 5. Git 门禁

`make install` 为本仓库设置 `core.hooksPath=.githooks`，不写全局配置：

- pre-commit：验证任务 worktree，检查 staged whitespace、本地数据/凭证，按改动运行后端/前端静态检查，不修改或自动 stage 文件；纯文档或仅删除的提交也运行本地文档链接检查。新增、修改、复制、重命名与文件类型变化（T）均扫描 index 中的 staged blob，不以工作树的安全替换遮盖凭证，也不读取符号链接目标。
- pre-push：只允许检查并推送当前干净 HEAD（包括指向它的 tag），拒绝其他分支提交或未提交修补；运行 `make ci` 后再次确认 HEAD/工作区没变。仅删除远端 ref 时跳过构建；不会自己发起 push。
- 静态检查针对当前工作树；CI 针对实际提交内容。部分 stage 或用户绕过 hooks 时，不能把本地检查视为提交内容的完备证明。
- 凭证规则是基础防误提交，不是万能秘密扫描器；提交前仍须人工看 diff。

## 6. 版本

`make version` 显示唯一 Python 包版本。UV 的动态 editable 锁允许不记录 version；检查兼容这种格式，并核对安装的包元数据。开发入口还验证 editable 指向当前 worktree，拒绝共享的 `.venv` 目录链接。`make version-bump PART=patch` 仅在任务 worktree 修改 fork 后缀和本地包锁元数据，失败回滚，不升级全部依赖、不自动 tag/push/publish。详见[发布说明](RELEASE.md)。
