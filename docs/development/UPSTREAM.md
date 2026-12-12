# Trackio fork 基线与集成点

[文档索引](../README.md) · [保留与归档材料清单](../upstream/README.md)。下文源码/工具路径均相对仓库根目录。

## 基线

- 上游：`https://github.com/gradio-app/trackio.git`
- 发布标签：`trackio@0.45.1`
- 标签对应 commit：`03d804f3bd0277fc855d39f92e3621e6f33faf46`
- 本项目集成分支是 `main`，任务分支使用独立 worktree；遗留 `visml` ref 仍停在上游基线。远端名 `upstream`。最初从发布标签浅克隆引入，不直接跟踪上游 main。
- 保留 `trackio` 包名，fork 发行版本为 `0.45.1+visml.0.1.0`，避免与未修改的上游安装混淆。
- 原有 Vis-ML 文档、`web/` 和项目专用 `AGENTS.md` 在引入时保留，没有用上游的 AGENTS 符号链接覆盖它们。

## 改动位置

| 文件 | 改动 |
|---|---|
| `trackio/utils.py` | 持久数据目录默认 `~/.vis-ml/`，继续支持 TRACKIO_DIR |
| `trackio/__init__.py` | stable ID/resume、有限 W&B 兼容、disabled/Settings/define_metric/exit_code/capture；delete_project 的移动准入及依赖保护 |
| `trackio/run.py` | SDK hook、来源/flush/summary/commit/终态/inbox；shared scalar/媒体/Table/Trace；后台线程前注册 producer；local/self-hosted 不请求 HF whoami |
| `trackio/sqlite_storage.py` | vis migrate；写事务 `BEGIN IMMEDIATE` 避免多进程死锁；shared 点/producer 关联；删除扩展及失败回滚；连接生命周期移动准入。原热 move 仍拒绝 Vis run，显式离线移动走 `visml/run_moves.py` |
| `trackio/remote_client.py` | 细分 HTTP connect/read/write/pool 超时（10s/30s/30s/10s），将 `408`/`429`/`>=500` 与 `TimeoutError` 纳入瞬态重试，提升 SSH 隧道与不稳定网络下的容错 |
| `trackio/fragments.py` / `typehints.py` | fallback/inbox 保留 producer ID；未重写上游 metrics JSON schema |
| `trackio/package.json` | fork 的 Python local version 标识 |
| `pyproject.toml` / `uv.lock` | 包含 visml、vis 命令、Python 3.11+ 与可选导入/测试依赖 |
| `README.md` / `.gitignore` / `AGENTS.md` | fork 入口、本地数据排除、项目开发说明 |

所有领域服务、版本化 HTTP/WS 路由、读隔离取消守卫、增量缓存/索引、CLI 和内置 Skill 均位于 `visml/`。Vis-ML 使用上游 `create_trackio_starlette_app` 及其 API registry；没有添加独立 Node 业务服务，也不再内置 ACP/agent 进程管理。

上游 `trackio/frontend/`、Artifact、Registry、Trace、原始表结构与导出代码均保留，没有删除上游前端。仓库根目录 `web/` 是 Vis-ML 的正式 Notebook 工作区前端（直连 `/api/vis/v1`），与上游 `trackio/frontend/` 相互独立。

## 扩展迁移

- 上游继续使用其 `PRAGMA user_version`（本基线是 2）。
- Vis-ML 使用 `vis_migrations`，不复用上游版本号：
  1. 领域表/原始 revision 触发器；校验 v1 schema checksum。
  2. reducer 状态与可重建查询缓存。
  3. 追加式 run 来源 attempts。
  4. 项目级单调 revision 时钟，避免删除/重建相同 run ID 后误命中旧分析版本。
  5. shared run 状态、producer 尝试、metric→producer 映射；上游事实表不变。
  6. Episode 主表（`vis_episodes`）。
  7. Runs 布局（`vis_layouts`）与资源目录（`vis_resources`）。
- 增量缓存、行级索引与运维辅助表按各领域的幂等 ensure 或离线克隆事务建立，不改已应用的 v1–v7 定义与 v1 checksum：
  - `tracking.py`：`vis_project_access`、`vis_run_agg_meta`、`vis_run_catalog_meta`、`vis_run_catalog_keys`、`vis_series_cache`、`vis_series_cache_runs`、`vis_metrics_mutations`（及 `vis_metrics_mut_update/delete` 触发器）。
  - `tables.py`：`vis_run_table_meta`、`vis_run_table_catalog`、`vis_table_rows`、`vis_table_key_columns`。
  - `import_jobs.py` / `run_moves.py`：导入任务、移动 alias/reservation/producer mapping 表。
  - v1 schema 中早期研究页/线程/指标卡/分析表定义保留在 `visml/storage.py::SCHEMA` 以维持既有库 checksum 兼容，不再由当前功能写入。
- 所有新表/触发器加 `vis_` 前缀。
- 删除 run：由 `storage.py::delete_run_extensions()` 统一清理状态、组成员、修订、导入映射、所有派生缓存/行级索引表与捕获日志。
- 带 Vis 状态的 run 仅通过显式离线 move：服务/所有 writer 停止、目标预初始化、inbox 已恢复；pre/post images 与 journal 支持 roll-forward，准入锁覆盖连接和导出/删除/诊断。未知 run-bound 表或唯一键冲突拒绝，不假装固定表清单自动支持未来插件。
- 研究页/冻结内容与原始媒体文件保留；old run/Episode 地址有 alias，终点删除后身份不可复用。项目删除必须保护 retained alias/media/Artifact 依赖；不要绕过 `lifecycle.py`。完整行为与恢复命令见[后端指南](../guides/BACKEND.md)。
- 上游 Parquet/Space 同步仍不会包含所有 Vis 表；不要用它当 Vis-ML 完整备份。

## 回归检查

开发与 CI 统一调用根目录入口，不另外维护复制的测试命令：

```sh
make install-backend
make check-backend
make test
```

选定上游回归清单唯一维护在 `scripts/dev.py::REGRESSION_TESTS`，包含原有 SDK/SQLite/Trace/Artifact/Registry/console/鉴权/路径安全/fragments、Vis-ML 和基础设施测试。完整本地门禁用 `make ci`；范围见[开发指南](DEVELOPMENT.md)。

2026-11-25：移除专用训练框架适配器后重新执行此选定回归集，370 passed（上游 274 + 当前扩展 96），不是上游全部测试。数字恰与旧验收相同，但当前测试组成不含已删除的适配器用例；保留原生 shared restart 并新增原生命令参数回归。前端 UI、GPU 硬件、云/Space/外部服务测试不包含在该数字中。

2026-11-27：本轮实际 `make ci` 为 **973 Python tests passed、9 Node tests passed**，包含新增本地后端及逐移动发布边界的子进程故障恢复。确切范围与保留事项见[状态文档](../status/BACKEND_STATUS.md)，不把此结果称为全上游/浏览器/GPU/所有云端 CLI 验收。

2026-12-12：架构重构（移除嵌入式 ACP/研究页与本机 token 鉴权）、Notebook 工作区（Working Set / SwanLab 调色板 / 面板 CRUD / Rollouts / 动态标签）与增量缓存/索引优化均已并入 `main`；最新 `make ci` 验收数字与保留边界见[状态文档](../status/BACKEND_STATUS.md)。

SDK 故障、不同 run 并发、同一 run shared 并发、增量缓存/取消/索引与移动故障恢复测试均在 `tests/visml/`；默认 CI 完全离线，不依赖外部训练环境或云凭证。

## 后续合并

只在确有需要时取新的发布标签，先备份真实数据，用临时数据根跑迁移与生命周期回归；不要直接升级 main。

fork 版本更新统一用 `make version-bump PART=patch`，之后 `make install-backend` 自动刷新本 worktree 的动态包元数据。UV cache-keys 包含版本文件，解析截止日期以 pyproject.toml 的 UTC 配置为准；依赖升级仍须人工审查并至少滞后一周。合并后重点核查 Run sender/finish、run ID、init_db、delete/move、config 序列化和 app factory。不要修改已应用迁移的含义；加新迁移。
