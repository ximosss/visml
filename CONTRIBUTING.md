# Contributing to Vis-ML

开发规范以 [`AGENTS.md`](AGENTS.md) 为准，操作指南见 [开发指南](docs/development/DEVELOPMENT.md)。本项目是 Trackio fork，不适用上游暂停接受 PR 或专属发布账户的流程。

1. 从主目录执行 `make worktree-new BRANCH=feat/name`，进入打印出的任务目录。
2. 执行 `make install`；按需使用 `make dev` 或 `make dev-web`。
3. 保持改动聚焦，增加回归测试；修改存储迁移时不改变已应用迁移的含义。
4. 执行 `make ci`，检查实际 diff，显式提交小步成果。
5. 仅通过干净的 fast-forward 将任务集成到 main，不自动推送或发布。

提交中不得包含真实数据、凭证、本地管理员配置或依赖目录。默认测试使用临时数据，不能修改本机 W&B/实验仓库。

根目录 `web/` 是完整的 Notebook 工作区前端（Overview、Ideas/Notes、Workspace [Metrics / Rollouts / Artifacts] 与动态视图标签页），全部直连真实 API/WS；`trackio/frontend/` 是保留的上游 dashboard，两者不是同一套前端。自动检查范围与已验证边界见开发指南。
