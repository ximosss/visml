# Vis-ML 文档索引

[项目首页](../README.md) · [开发规范](../AGENTS.md)

## 当前项目

| 分类 | 文档 | 阅读方式 |
|---|---|---|
| 产品 | [PRD](product/PRD.md) | 要做什么、验收与优先级 |
| 实现 | [后端状态与待办](status/BACKEND_STATUS.md) | 当前实现、实测与缺口；待办在第 6 节 |
| 设计 | [前端设计规范](design/FRONTEND_DESIGN_SPEC.md) | ML 研究笔记本设计规范、离散思维块与组件架构 |
| 设计 | [表格与多模态 Rollout 规范](design/TABLES_AND_MULTIMODAL_ROLLOUTS.md) | 统一媒体引用、交互大表与多模态 Rollout Schema |
| 设计历史 | [讨论纪要](design/DESIGN.md) | 调研、决策与未定建议，不当作已实现 |
| 设计历史 | [架构提案](design/BACKEND_ARCHITECTURE.md) | 方案及边界，不是全部已落地的 schema |
| 使用 | [前端指南](guides/WEB.md) | 真实数据、指标研究/agent/笔记提案/History、代理与浏览器验收 |
| 使用 | [后端指南](guides/BACKEND.md) | SDK、服务、查询、agent、证据和笔记 |
| 开发 | [开发指南](development/DEVELOPMENT.md) | 固定入口、环境、worktree、门禁与 CI |
| 开发 | [版本与发布](development/RELEASE.md) | 唯一版本源、bump 与禁止自动发布 |
| 维护 | [上游集成记录](development/UPSTREAM.md) | Trackio 基线、扩展点和迁移约束 |
| 素材 | [会话图片](assets/chat-images/README.md) | 原始讨论图片和 demo 截图，不是功能验收 |

根目录仅保留项目首页、agent/贡献/安全入口、许可和实际工具/构建配置，不为已迁移文档另放同名占位副本。历史文档中的旧目录示意保留为历史记录，当前路径以本索引为准。

## 上游与归档

- [上游材料清单](upstream/README.md)：解释哪些仍是依赖、哪些只是参考或示例。
- [上游 API/存储文档目录](source/)：保留完整原路径及 assets；不是 Vis-ML 规格。
- [上游发布历史](upstream/CHANGELOG.md)和[上游安全说明](upstream/SECURITY.md)：不冒充本 fork 的更新与安全政策。
- [已退役的发布工具链及计划稿](../archive/upstream/README.md)：不参与安装、运行或默认 CI。

`make check` 会检查上述自有文档与导航中的本地 Markdown 链接目标；不请求远端网页、不验证所有标题锚点，也不宣称把上游整套文档构建验证过。
