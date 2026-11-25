# Trackio fork 基线与集成点

## 基线

- 上游：`https://github.com/gradio-app/trackio.git`
- 发布标签：`trackio@0.45.1`
- 标签对应 commit：`03d804f3bd0277fc855d39f92e3621e6f33faf46`
- 本地开发分支：`visml`；远端名 `upstream`。当前从发布标签浅克隆引入，未跟 main。
- 保留 `trackio` 包名，fork 发行版本为 `0.45.1+visml.0.1.0`，避免与未修改的上游安装混淆。
- 原有 Vis-ML 文档、`web/` 和项目专用 `AGENTS.md` 在引入时保留，没有用上游的 AGENTS 符号链接覆盖它们。

## 改动位置

| 文件 | 改动 |
|---|---|
| `trackio/utils.py` | 持久数据目录默认 `~/.vis-ml/`，继续支持 TRACKIO_DIR |
| `trackio/__init__.py` | stable ID/resume、有限 W&B 调用兼容、disabled、Settings、define_metric、exit_code、capture 包装器关联 |
| `trackio/run.py` | 薄 SDK hook、来源、flush/summary、commit 聚合、退出状态、失败诊断/JSONL fallback；后台线程前注册 shared producer；local/self-hosted 不请求 HF whoami |
| `trackio/sqlite_storage.py` | 上游迁移后调用 vis migrate；shared 点与 producer 原子关联；删除扩展子数据/日志；拒绝不安全的跨项目 move |
| `trackio/fragments.py` / `typehints.py` | fallback/inbox 保留 producer ID；未重写上游 metrics JSON schema |
| `trackio/package.json` | fork 的 Python local version 标识 |
| `pyproject.toml` / `uv.lock` | 包含 visml、vis 命令、Python 3.11+ 与可选 ACP/W&B/test 依赖 |
| `README.md` / `.gitignore` / `AGENTS.md` | fork 入口、本地数据排除、项目开发说明 |

所有领域服务、新 HTTP/WS 路由、ACP 管理、CLI、skill 和扩展存储在 `visml/`。Vis-ML 使用上游 `create_trackio_starlette_app` 及其 API registry；没有添加独立 Node agent 服务。

上游 `trackio/frontend/`、Artifact、Registry、Trace、原始表结构与导出代码均保留。没有删除或迁移上游前端。`web/` 是另一个仍未接线的前端 demo。

## 扩展迁移

- 上游继续使用其 `PRAGMA user_version`（本基线是 2）。
- Vis-ML 使用 `vis_migrations`，不复用上游版本号：
  1. 领域表/原始 revision 触发器；校验 v1 schema checksum。
  2. reducer 状态与可重建查询缓存。
  3. 追加式 run 来源 attempts。
  4. 项目级单调 revision 时钟，避免删除/重建相同 run ID 后误命中旧分析版本。
  5. shared run 状态、producer 尝试、metric→producer 映射；上游事实表不变。
- 所有新表/触发器加 `vis_` 前缀。
- 删除 run：清理来源、组成员、修订、导入映射、缓存和捕获日志；历史页面/线程/冻结证据有意保留，解析已删除对象时显式失败。
- 跨项目 move 暂拒绝带 Vis 状态的 run，不能假装上游的固定表清单会自动迁移新表。
- 上游 Parquet/Space 同步仍不会包含所有 Vis 表；不要用它当 Vis-ML 完整备份。

## 回归检查

先同步锁定依赖：

```sh
uv sync --frozen --extra vis-agent --extra vis-test --extra spaces
.venv/bin/ruff check visml tests/visml
.venv/bin/python -m pytest \
  tests/unit/test_run.py \
  tests/unit/test_sqlite_storage.py \
  tests/unit/test_local_logging.py \
  tests/unit/test_run_nonblocking.py \
  tests/unit/test_trace.py \
  tests/unit/test_artifact.py \
  tests/unit/test_artifact_persistence.py \
  tests/unit/test_artifact_references.py \
  tests/unit/test_artifact_e2e.py \
  tests/unit/test_registry.py \
  tests/unit/test_registry_resolution.py \
  tests/unit/test_console.py \
  tests/unit/test_token_auth.py \
  tests/unit/test_media_path_confinement.py \
  tests/unit/test_fragments.py \
  tests/visml -q
```

2026-11-25：移除专用训练框架适配器后重新执行此选定回归集，370 passed（上游 274 + 当前扩展 96），不是上游全部测试。数字恰与旧验收相同，但当前测试组成不含已删除的适配器用例；保留原生 shared restart 并新增原生命令参数回归。前端 UI、GPU 硬件、云/Space/外部服务测试不包含在该数字中。

SDK 故障/不同 run 并发/同一 run shared 并发与 ACP 事件顺序/权限/取消的测试在 `tests/visml/`；假 ACP 协议进程仅供测试，生产 profiles 默认空，真实 Codex 另行实测。

## 后续合并

只在确有需要时取新的发布标签，先备份真实数据，用临时数据根跑迁移与生命周期回归；不要直接升级 main。

版本文件变化后强制刷新本地动态包元数据：

```sh
uv lock --refresh-package trackio --exclude-newer YYYY-MM-DD
uv sync --frozen --extra vis-agent --extra vis-test --extra spaces --reinstall-package trackio
```

`YYYY-MM-DD` 使用一周前的日期。合并后重点核查 Run sender/finish、run ID、init_db、delete/move、config 序列化和 app factory。不要修改已应用迁移的含义；加新迁移。
