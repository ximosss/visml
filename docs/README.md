# Vis-ML 文档与知识库索引

[项目首页](../README.md) · [开发规范](../AGENTS.md) · [安全边界](../SECURITY.md)

## 当前项目（实时同步）

| 分类 | 文档 | 阅读方式 |
|---|---|---|
| 知识库 | [系统架构与工程知识库](design/ARCHITECTURE.md) | 模块边界、存储/缓存表、并发取消、前端调度、Working Set 与已知工程边界 |
| 产品 | [PRD](product/PRD.md) | 要做什么、验收与优先级 |
| 实现 | [实现状态与待办](status/BACKEND_STATUS.md) | 当前实现、实测、演进记录与缺口；待办在第 6 节 |
| 设计 | [前端设计规范](design/FRONTEND_DESIGN_SPEC.md) | ML 研究笔记本设计规范、离散思维块、Working Set、调色板与组件架构 |
| 设计 | [Notebook 工作区与 API 映射](design/NOTEBOOK_WORKSPACE_API.md) | Workspace 操作到 `/api/vis/v1` HTTP/WS 的契约映射 |
| 设计 | [表格与多模态 Rollout 规范](design/TABLES_AND_MULTIMODAL_ROLLOUTS.md) | 统一媒体引用、索引大表与多模态 Rollout Schema |
| 使用 | [后端指南](guides/BACKEND.md) | SDK、服务、查询、表格/Rollout、笔记/Idea、导入导出与运维 CLI |
| 使用 | [前端指南](guides/WEB.md) | Notebook 工作区操作、Working Set、面板编辑器、实时同步与验证 |
| Agent | [Vis-ML Agent Skill](../.agents/skills/visml/SKILL.md) | 外部 coding agent 通过 `vis` CLI 查询实验与读写笔记/Idea 的权威入口（同步于 `visml/skill/SKILL.md`） |
| 开发 | [开发指南](development/DEVELOPMENT.md) | 固定入口、环境、worktree、门禁与 CI |
| 开发 | [正确性与性能基准](development/BENCHMARKS.md) | 公开题型、离线负载、报告与基线比较 |
| 开发 | [版本与发布](development/RELEASE.md) | 唯一版本源、bump 与禁止自动发布 |
| 维护 | [上游集成记录](development/UPSTREAM.md) | Trackio 基线、扩展点和迁移约束 |

## 设计历史与素材（只读归档视角）

| 分类 | 文档 | 阅读方式 |
|---|---|---|
| 设计历史 | [讨论纪要](design/DESIGN.md) | 早期调研、决策与未定建议，不当作当前实现 |
| 设计历史 | [早期架构提案](design/BACKEND_ARCHITECTURE.md) | 早期方案及边界（含已移除的嵌入式 ACP/研究页提案），当前架构以 [ARCHITECTURE](design/ARCHITECTURE.md) 为准 |
| 素材 | [会话图片](assets/chat-images/README.md) | 原始讨论图片和早期 demo 截图，不是功能验收 |

根目录仅保留项目首页、agent/贡献/安全入口、许可和实际工具/构建配置，不为已迁移文档另放同名占位副本。历史文档中的旧目录示意保留为历史记录，当前路径以本索引为准。

## 上游与归档

- [上游材料清单](upstream/README.md)：解释哪些仍是依赖、哪些只是参考或示例。
- [上游 API/存储文档目录](source/)：保留完整原路径及 assets；不是 Vis-ML 规格。
- [上游发布历史](upstream/CHANGELOG.md)和[上游安全说明](upstream/SECURITY.md)：不冒充本 fork 的更新与安全政策。
- [已退役的发布工具链及计划稿](../archive/upstream/README.md)：不参与安装、运行或默认 CI。

`make check` 会检查上述自有文档与导航中的本地 Markdown 链接目标；不请求远端网页、不验证所有标题锚点，也不宣称把上游整套文档构建验证过。
