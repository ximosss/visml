# 上游材料：用途与保留边界

Vis-ML 是 Trackio fork，不是旁边额外放了一份可随意删除的 Trackio。详见[基线与集成点](../development/UPSTREAM.md)。当前项目规范以[AGENTS.md](../../AGENTS.md)为准。

## 仍实际使用，保留原路径

| 路径（仓库根目录相对） | 用途 |
|---|---|
| `trackio/` | SDK、SQLite、ASGI、Artifact/Registry/Trace 等运行依赖；Vis-ML 直接导入 |
| `trackio/package.json` | Python 包动态版本与 SDK 版本的唯一源，不能当成根发布工具包一起搬走 |
| `trackio/frontend/`、`frontend_templates/` | 保留 dashboard、starter/logbook 模板和构建资产；本次 CI 跳过构建不代表无用 |
| `pyproject.toml`、`uv.lock`、`hatch_build.py`、`MANIFEST.in` | 当前安装/打包链；Hatch hook 与包内资源存在固定路径假设 |
| `LICENSE` | 原许可与版权声明，保持根入口，不随历史资料归档 |
| `tests/unit/`、相关 `scripts/` | 选定回归实际执行，清单在 scripts/dev.py；不是全量都跑，也不是可整目录删除 |
| `docs/source/` | 上游 API、存储和使用参考，内部 assets/链接及 skill 引用原路径保留 |

## 保留但不是默认产品流程

| 路径 | 当前判断 |
|---|---|
| `examples/` | 可执行上游示例，上游截图/验证脚本仍引用；不在默认 CI，不能不改引用就搬走 |
| `contrib/` | Go/JS/Rust 等独立客户端；不是 Vis-ML 必需路径，但移动涉及模块路径与导入 |
| `autonomous-experiments/` | 上游实验示例与 prompt；不代表 Vis-ML 已有自动训练能力，本轮不运行 |
| `tests/ui/`、`tests/e2e-spaces/` | 保留的浏览器/云集成测试，默认不运行，更不能默认拿真实账号执行 |
| `.agents/skills/trackio/`、`.agents/commands/logbook.md` | 上游 Trackio SDK skill 与 logbook 命令（由 `trackio/cli.py` 引用，按原路径保留）；不代表 Vis-ML 默认工作流或 HF Space 发布，使用时以根 `AGENTS.md` 为准 |

这些目录是可选择后续裁剪的范围，不是本次已证明可以无风险删除的垃圾。当前默认 CI 不执行它们，不等于其内部代码/路径完全没有用途。

## 已归档、不再自动使用

- [CHANGELOG.md](CHANGELOG.md)：Trackio 上游发布历史；本 fork 的成果以 Git 历史和[实现状态](../status/BACKEND_STATUS.md)为准。
- [SECURITY.md](SECURITY.md)：上游政策原文；当前 fork 的边界见[根安全入口](../../SECURITY.md)。
- [发布工具链快照](../../archive/upstream/release-tooling/)：原根 `.changeset`、Node package、pnpm workspace/锁和 build_pypi.sh 整组归档。不是当前版本管理入口，也不再保证从归档目录可运行。
- [旧计划稿](../../archive/upstream/plans/)：上游 Issue 491 设计资料，不当作本项目待办。
- [旧 Cursor 命令](../../archive/upstream/cursor-commands/)：上游示例验证命令（含 `pip install` 指示），已移出 `.cursor/` 以免与 Vis-ML 的 `uv` 锁安装规范冲突。
- [旧 workflows](../../.github/workflows/upstream/README.md)：早已禁用的发布/云/特权任务。

当前 Python 构建读取的是根 [Vis-ML README](../../README.md)，不再展示上游整篇宣传页。原始上游首页可在 Git 标签 `trackio@0.45.1:README.md` 查阅；未删除包内说明或改写原许可。
