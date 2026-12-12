# Vis-ML

本地优先的 ML 实验记录、可视化与 Markdown 研究工作区：记录训练指标、表格/多模态 Rollout 与代码来源，按工作集比较实验，由外部 coding agent 通过 `vis` CLI 与内置 Skill 查询数据并将结论沉淀到 Markdown 笔记与 Idea 卡片。

后端基于 **Trackio fork**，保留 Python 包名 `trackio`；领域服务、HTTP/WS API 与 `vis` CLI 位于 `visml/`；前端 `web/` 是完整的 **ML 研究笔记本工作区**（Overview、Ideas/Notes、Workspace [Metrics / Rollouts / Artifacts] 与多标签视图），直连真实 API/WS。不提供特定训练框架适配，不宣称完整替代 W&B。

## 开始开发

先阅读 [AGENTS.md](AGENTS.md)，在独立任务 worktree 中开发：

```sh
make worktree-new BRANCH=feat/my-task
# 进入输出的任务目录
make install
make dev         # 后端，数据隔离到当前 worktree 的 .local/data
make dev-web     # Notebook 工作区前端，另开终端
make check
make test
make ci
```

开发环境、分支管理和检查范围见[开发指南](docs/development/DEVELOPMENT.md)；真实数据目录、SDK 与 `vis` CLI 见[后端使用指南](docs/guides/BACKEND.md)；Notebook 工作区操作见[前端指南](docs/guides/WEB.md)。

## 文档与知识库导航

完整索引：[docs/README.md](docs/README.md)。

| 想了解什么 | 文档 |
|---|---|
| 当前系统架构、缓存/并发模型与工程知识库 | [系统架构与知识库](docs/design/ARCHITECTURE.md) |
| 做什么、验收标准和优先级 | [产品需求](docs/product/PRD.md) |
| 现在做到了哪、实测结果、已知边界和待办 | [实现状态](docs/status/BACKEND_STATUS.md)（待办在第 6 节） |
| Notebook 前端设计规范与组件架构 | [前端设计规范](docs/design/FRONTEND_DESIGN_SPEC.md) |
| Workspace 与 API 映射 | [Notebook 工作区与 API 映射](docs/design/NOTEBOOK_WORKSPACE_API.md) |
| 表格、多模态媒体与 Rollouts 规范 | [表格与多模态 Rollout 规范](docs/design/TABLES_AND_MULTIMODAL_ROLLOUTS.md) |
| 运行后端、SDK、查询、笔记与运维 CLI | [后端指南](docs/guides/BACKEND.md) |
| 运行 Notebook 前端、Working Set 与面板交互 | [前端指南](docs/guides/WEB.md) |
| Agent 查询与写作入口（Skill） | [Vis-ML Agent Skill](.agents/skills/visml/SKILL.md) |
| 固定命令、worktree、hooks 与 CI | [开发指南](docs/development/DEVELOPMENT.md) |
| fork 基线、改动点和合并约束 | [上游集成记录](docs/development/UPSTREAM.md) |
| 版本与发布策略 | [发布说明](docs/development/RELEASE.md) |
| 历史调研和早期架构讨论 | [设计纪要](docs/design/DESIGN.md) · [早期架构提案](docs/design/BACKEND_ARCHITECTURE.md) |

历史设计不是实现承诺；实现状态、测试报告也不能代替全部 PRD 验收。

## 目录边界

```text
visml/       本项目领域服务、HTTP/WS、CLI、存储缓存/索引、Skill 与运维工具
trackio/     实际运行依赖的上游 fork，不是可删除的备份
web/         Notebook 工作区前端（Overview、Ideas/Notes、Workspace [Metrics/Rollouts/Artifacts]）
.agents/     仓库内 Agent Skill（visml、trackio）与命令
scripts/     当前开发/检查/worktree/文档门禁入口及保留的上游辅助脚本
tests/       Vis-ML、基础设施与保留的上游测试
docs/        分类文档、系统知识库、设计素材、上游参考
archive/     已退役的上游发布工具链和计划稿，不参与默认构建
```

`examples/`、`contrib/`、`autonomous-experiments/` 是保留的上游可选示例/客户端，不是当前默认产品流程。具体哪些仍依赖、哪些已退役，见[上游材料清单](docs/upstream/README.md)。

## 安全与数据

- SDK 默认真实数据在 `~/.vis-ml/`；`make dev` 和默认测试使用隔离目录。
- 不提交数据库、凭证、真实导出数据或依赖目录。
- 默认仅绑定 loopback，并通过 `Host` / `Origin` 校验约束本机访问（已移除本机 `service.token` 鉴权）；外部远程访问须经 SSH 隧道或受保护的反向代理，详见[安全边界](SECURITY.md)。
- 保留 Trackio 上游代码与 [MIT 许可](LICENSE)；上游原始 README 可从 `trackio@0.45.1:README.md` 查看，本文是本项目入口，不复制其全部说明。
