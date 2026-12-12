# Vis-ML：开发规范的唯一入口

文档总索引见 [docs/README.md](docs/README.md)，系统架构与工程知识库见 [ARCHITECTURE](docs/design/ARCHITECTURE.md)。产品需求见 [PRD](docs/product/PRD.md)，实现状态与待办见 [BACKEND_STATUS](docs/status/BACKEND_STATUS.md)；设计历史不是实现承诺。基础设施用法见 [DEVELOPMENT](docs/development/DEVELOPMENT.md)，后端用法见 [BACKEND](docs/guides/BACKEND.md)，前端用法见 [WEB](docs/guides/WEB.md)，上游基线见 [UPSTREAM](docs/development/UPSTREAM.md)。`CLAUDE.md` 和 `CONTRIBUTING.md` 不另定义相冲突的命令。

## 必须遵守的开发流程

- `main` 固定留在主 worktree，仅作集成基线。开发必须使用一个任务分支对应一个独立 worktree，不在主目录反复切分支。
- `make worktree-new BRANCH=feat/name` 创建隔离目录；进入返回目录后 `make install`。`make worktree-check` 检查绑定。遗留未 checkout 的分支不代表另一份活跃实现，不自动删除。
- 小步提交，不把整段开发长期留在未提交工作区。提交前检查 diff、敏感信息与 `git status`，先运行 `make ci`，再显式 `git commit`。工具不自动生成提交、不强推、不擅自推送。
- 完成后 `make worktree-finish BRANCH=feat/name` 仅在干净且可 fast-forward 时集成到 main；保留任务目录。不得通过强制删除或 reset 掩盖冲突。
- 清理任务前先 `make clean` 清除可重建依赖/缓存，再从主目录 `make worktree-remove BRANCH=feat/name`。任何未提交、未合并或其他忽略文件（包括本地数据）都会阻止删除，先自行备份/处理。

## 唯一固定入口

```sh
make install          # frozen Python + npm ci + 仓库本地 hooks
make dev              # 后端；每 worktree 独立 .local/data，仅绑定 loopback
make dev-web          # Notebook 工作区前端，代理同 worktree 后端
make check            # 格式、lint、Python/TypeScript、版本/锁和文档链接检查
make test             # Python 全量离线回归（Vis-ML + 基础设施 + 选定上游；前端单测用 make test-web 或 make ci）
make ci               # 与 CI 同一组检查、测试、web 构建
make format           # 格式化自有 Python，不自动 stage
```

`make help` 查看其他入口。不要维护第二套 CI 命令或绕过检查来宣称通过。Git hooks 在 `make install` 时启用：提交检查任务 worktree 与敏感文件，按改动运行静态检查；push 前执行 `make ci`。Git hooks 可被用户显式绕过，不是远端分支保护的替代品；CI 才检查提交的实际内容。

## 范围与安全

- 基于 Trackio fork，保留包名 `trackio`；新增领域代码在 `visml/`，不要接入/适配特定训练框架代替建设原生功能。
- Python 最低 3.11，开发/CI 用 `.python-version`；Node 版本见 `.node-version`。每个 worktree 独立 `.venv` 和 `web/node_modules`，不得共享 editable install。
- Python 依赖用 uv，默认只 `--frozen` 同步；新增/定向升级时使用 `--exclude-newer=<至少一周前日期>`，不无意升级上游依赖。前端新增依赖用 `npm add --before=<至少一周前日期>`，安装锁用 `npm ci`。
- 质量门禁覆盖 `visml/`、基础设施脚本与相应测试；保留的上游代码通过选定回归验证，未声称全量重新格式化/类型化。mypy 为渐进式检查，包含未注解函数体；不得全局忽略错误来刷绿。
- 真实数据默认 `~/.vis-ml/`；开发入口用隔离的 `.local/data`。不要将数据库、凭证、真实导出数据提交到仓库。
- 本机 W&B 与 bird 实验仓库只读：不重启容器、不改源数据、不打印 API key、不安装/更改外部训练环境。
- 默认测试不得需要 GPU、真实 agent 登录或云凭证；这些单列为人工集成验收，不混入默认 CI。
- 自有文档只在 `docs/` 的分类路径维护，不在根目录放重复版本；移动时修复本地链接并通过文档检查。上游材料用途/归档边界见 [清单](docs/upstream/README.md)，不能把核心 fork 当备份删除。
- `web/` 是完整的 Notebook 工作区（Overview、Ideas/Notes、Workspace [Metrics / Rollouts / Artifacts] 与动态标签页），全部直连真实 API/WS；旧 demo 与嵌入式 ACP/研究页子系统已移除。外部 coding agent 通过 `vis` CLI 与 [Vis-ML Skill](.agents/skills/visml/SKILL.md)（同步维护于 `visml/skill/SKILL.md`）查询数据并直接读写 Markdown 笔记/Idea（自动 git 提交）。浏览器与真实数据验收单列，不混入默认 CI。
- 上游发布/云自动化已归档禁用；不运行其发布脚本，不自动打标签/发布。fork 版本和发布规则见 [RELEASE](docs/development/RELEASE.md)。
