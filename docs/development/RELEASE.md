# Vis-ML 版本与发布

[开发指南](DEVELOPMENT.md) · [文档索引](../README.md)。下文路径均相对仓库根目录。

## 当前策略

- 代码提交、分支/worktree 管理与软件发行版本是不同的事情。
- `main` 是集成基线，功能在独立任务分支/worktree 中提交。
- Python 包保留 `trackio`；唯一版本源为 `trackio/package.json` 的 `UPSTREAM+visml.MAJOR.MINOR.PATCH`。Hatch/SDK 读取同一源，`make check` 同时校验 uv.lock。
- `web/package.json` 的前端版本不是 Python 发行版本。旧根 Node/Changesets 工具已移至 `archive/upstream/release-tooling/`，不是活动入口。

## 操作

```sh
make version                       # 不安装、不写文件，只显示当前版本
make version-bump PART=patch        # 或 minor/major；仅修改 fork 后缀及锁中本地包元数据
make install-backend               # 刷新本 worktree 的 editable metadata
make ci
git add trackio/package.json uv.lock
git commit -m "chore: bump Vis-ML fork version"
```

bump 必须在规范任务 worktree 执行；版本/依赖文件已有未提交改动时拒绝操作。失败恢复原版本和锁；不升级整套依赖，不自动 commit/tag/push。它不修改上游版本前缀。

默认没有自动发行。需要本地 backend wheel 时可显式执行：

```sh
SKIP_FRONTEND_BUILD=1 uv build --wheel
```

这不会构建前端或证明 UI 资产完整；正式 dashboard wheel 需要先准备上游 frontend/dist。发布前另需审查包内容、迁移兼容与备份/恢复。

## 上游自动化已禁用

继承的发布、Space、预览与 privileged workflows 原样放在 `.github/workflows/upstream/*.yml.disabled`，不会由本 fork 默认 CI 触发。上游账户、token、PyPI 身份均不视为本 fork 已配置。

若以后需要发布，必须单独配置仓库 origin、目标包仓库、身份权限、审批环境和手动触发流程。默认不恢复上游的自动发包/tag 脚本，也不把 `make ci` 的通过当成发布授权。
