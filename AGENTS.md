# Vis-ML：开发规范的唯一入口

代码地图与核心架构不变量见 [ARCHITECTURE](docs/ARCHITECTURE.md)，用户与运维用法见 [USAGE](docs/USAGE.md)，固定命令与 CI/基准说明见 [DEVELOPMENT](docs/DEVELOPMENT.md)。`CLAUDE.md` 和 `CONTRIBUTING.md` 不另定义相冲突的命令。

## 必须遵守的开发流程

- `main` 固定留在主 worktree，仅作集成基线。开发必须使用一个任务分支对应一个独立 worktree，不在主目录反复切分支。
- `make worktree-new BRANCH=feat/name` 创建隔离目录；进入返回目录后 `make install`。`make worktree-check` 检查绑定。
- 小步提交，不把整段开发长期留在未提交工作区。提交前检查 diff、敏感信息与 `git status`，先运行 `make ci`，再显式 `git commit`。工具不自动生成提交、不强推、不擅自推送。
- 完成后 `make worktree-finish BRANCH=feat/name` 仅在干净且可 fast-forward 时集成到 main；保留任务目录。不得通过强制删除或 reset 掩盖冲突。
- 清理任务前先 `make clean` 清除可重建依赖/缓存，再从主目录 `make worktree-remove BRANCH=feat/name`。任何未提交、未合并或其他忽略文件（包括本地数据）都会阻止删除，先自行备份/处理。

## 唯一固定入口

```sh
make install          # frozen Python + npm ci + 仓库本地 hooks
make dev              # 后端；每 worktree 独立 .local/data，仅绑定 loopback
make dev-web          # Notebook 工作区前端，代理同 worktree 后端
make check            # 格式、lint、Python/TypeScript、版本/锁和文档链接检查
make test             # Python 全量离线回归（unit + visml + infra；前端单测用 make test-web 或 make ci）
make ci               # 与 CI 同一组检查、测试、web 构建
make format           # 格式化自有 Python，不自动 stage
```

`make help` 查看其他入口。不要维护第二套 CI 命令或绕过检查来宣称通过。Git hooks 在 `make install` 时启用：提交检查任务 worktree 与敏感文件，按改动运行静态检查；push 前执行 `make ci`。

## 范围与安全

- 基于 Trackio fork，保留包名 `trackio`；新增领域代码在 `visml/`，`trackio/` 对 `visml/` 保持零静态导入（通过 `trackio/_spi.py` 单向暴露钩子）。不要接入/适配特定训练框架代替建设原生功能。
- Python 最低 3.11，开发/CI 用 `.python-version`；Node 版本见 `.node-version`。每个 worktree 独立 `.venv` 和 `web/node_modules`，不得共享 editable install。
- Python 依赖用 uv，默认只 `--frozen` 同步；新增/定向升级时使用 `--exclude-newer=<至少一周前日期>`，不无意升级上游依赖。前端新增依赖用 `npm add --before=<至少一周前日期>`，安装锁用 `npm ci`。
- 质量门禁覆盖 `visml/`、基础设施脚本与相应测试；mypy 包含未注解函数体，不得全局忽略错误来刷绿。
- 真实数据默认 `~/.vis-ml/`；开发入口用隔离的 `.local/data`。不要将数据库、凭证、真实导出数据提交到仓库；外部 W&B 实例与实验仓库严格只读（不改源数据、不打印 API key）。
- 默认测试不得需要 GPU、真实 agent 登录或云凭证。
- 自有文档仅在 `docs/` 维护（`ARCHITECTURE.md` / `USAGE.md` / `DEVELOPMENT.md`），修改文档路径时同步修复本地链接并通过 `make check-docs`。
- 外部 coding agent 通过 `vis` CLI 与 [Vis-ML Skill](.agents/skills/visml/SKILL.md)（与 `visml/skill/SKILL.md` 保持完全同步）查询数据并直接读写 Markdown 笔记/Idea（自动 git 提交）。
- 不自动打标签或发布；版本更新统一使用 `make version-bump PART=patch|minor|major`。
