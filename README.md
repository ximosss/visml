# Vis-ML

本地优先的实验记录与研究工作区：记录指标和代码来源、比较 run、冻结分析上下文，通过 agent 解读并将结论沉淀为可审核的笔记。

后端基于 **Trackio fork**，保留 Python 包名 `trackio`。已有真实记录、查询、Codex ACP 与证据/笔记链路；**`web/` 的 Runs / Overview、指标研究页与 History 已接真实 API/WS，支持显式启用真实 agent 并保存待审笔记提案；Idea / Episode 等尚未接线**。不提供特定训练框架适配，不宣称完整替代 W&B。

## 开始开发

先阅读 [AGENTS.md](AGENTS.md)，在独立任务 worktree 中开发：

```sh
make worktree-new BRANCH=feat/my-task
# 进入输出的任务目录
make install
make dev         # 后端，数据隔离到当前 worktree 的 .local/data
make dev-web     # 真实数据与指标研究前端，另开终端
make check
make test
make ci
```

开发环境、分支管理和检查范围见[开发指南](docs/development/DEVELOPMENT.md)；真实数据目录、鉴权和产品 CLI 见[后端使用指南](docs/guides/BACKEND.md)。

## 文档导航

完整索引：[docs/README.md](docs/README.md)。

| 想了解什么 | 文档 |
|---|---|
| 做什么、验收标准和优先级 | [产品需求](docs/product/PRD.md) |
| 现在做到了哪、实测结果和待办 | [实现状态](docs/status/BACKEND_STATUS.md)（待办在第 6 节） |
| 历史调研和设计讨论 | [设计纪要](docs/design/DESIGN.md) |
| 后端架构提案与边界 | [架构提案](docs/design/BACKEND_ARCHITECTURE.md) |
| 固定命令、worktree、hooks 与 CI | [开发指南](docs/development/DEVELOPMENT.md) |
| 真实数据浏览器、代理与鉴权 | [前端指南](docs/guides/WEB.md) |
| 运行后端、SDK、查询与研究操作 | [后端指南](docs/guides/BACKEND.md) |
| fork 基线、改动点和合并约束 | [上游集成记录](docs/development/UPSTREAM.md) |
| 版本与发布策略 | [发布说明](docs/development/RELEASE.md) |

历史设计不是实现承诺；实现状态、测试报告也不能代替全部 PRD 验收。

## 目录边界

```text
visml/       本项目领域服务、HTTP/WS、CLI、agent 与证据/笔记
trackio/     实际运行依赖的上游 fork，不是可删除的备份
web/         真实数据、指标研究与 History 前端；保留未接线 demo 源码
scripts/     当前开发/检查入口及保留的上游辅助脚本
tests/       Vis-ML、基础设施与保留的上游测试
docs/        分类文档、设计素材、上游参考
archive/     已退役的上游发布工具链和计划稿，不参与默认构建
```

`examples/`、`contrib/`、`autonomous-experiments/` 是保留的上游可选示例/客户端，不是当前默认产品流程。具体哪些仍依赖、哪些已退役，见[上游材料清单](docs/upstream/README.md)。

## 安全与数据

- SDK 默认真实数据在 `~/.vis-ml/`；`make dev` 和默认测试使用隔离目录。
- 不提交数据库、凭证、service.token、真实导出数据或依赖目录。
- 默认只绑定 loopback，真实 agent 显式启用；详见[安全边界](SECURITY.md)。
- 保留 Trackio 上游代码与 [MIT 许可](LICENSE)；上游原始 README 可从 `trackio@0.45.1:README.md` 查看，本文是本项目入口，不复制其全部说明。
