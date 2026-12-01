# 已退役的上游材料

此目录保存历史，不参与 Vis-ML 默认安装、运行、检查、版本管理或发布。当前规范见 [AGENTS.md](../../AGENTS.md)，当前工具入口见[开发指南](../../docs/development/DEVELOPMENT.md)。

- [release-tooling/](release-tooling/)：原根 `.changeset/`、`package.json`、`pnpm-workspace.yaml`、`pnpm-lock.yaml` 和 `build_pypi.sh` 整组快照。它们假设旧仓库根布局；**归档后不是可执行、可恢复发布的工具包**，不要在此运行 install/tag/publish。旧 shell 脚本也已移除 executable 位。
- [plans/](plans/)：上游 Issue 491 自定义前端计划稿，不是 Vis-ML 当前实现清单。
- [cursor-commands/](cursor-commands/)：上游 Trackio 的 Cursor 示例验证命令（原 `.cursor/commands/validate-examples.md`，内含 `pip install` 指示），已移出根目录避免与 Vis-ML 的 `uv` 锁安装规范冲突。

不要把这里的 `package.json` 与仍实际使用的 `trackio/package.json` 混淆：后者保留原路径，是当前 Python 包版本源。当前 fork 的版本/发布流程见[发布说明](../../docs/development/RELEASE.md)。

原目录间路径假设仅作为历史保留，不逐一改写以伪装成仍受维护的自动化。若确需恢复，必须重新审计权限、凭证、构建路径和发布身份，而不是复制回根目录直接启用。
