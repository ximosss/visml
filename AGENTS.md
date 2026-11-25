# Vis-ML

需求在 `PRD.md`,历史设计在 `DESIGN.md`,架构提案在 `BACKEND_ARCHITECTURE.md`。**实现状态以 `BACKEND_STATUS.md` 为准**，后端用法见 `README_VISML.md`。`web/` 仍是未接后端的前端样例，不能把前端展示当成后端事实。

## 后端

- 仓库基于 Trackio 发布标签 fork，上游基线与集成点见 `UPSTREAM.md`；新增代码在 `visml/`，测试在 `tests/visml/`。保留包名 `trackio`。
- Python 3.11+。`uv sync --frozen --extra vis-agent --extra vis-test --extra spaces` 安装锁定依赖；当前机器的 uv 在 `~/.local/bin/uv`。
- 检查：`.venv/bin/python -m pytest tests/visml -q`、`.venv/bin/ruff check visml tests/visml`；修改上游集成点还须跑 `UPSTREAM.md` 中的回归测试。
- `vis serve` 启动同一个 Trackio ASGI 服务，默认 127.0.0.1:7861。SDK 不依赖服务在线；真实 agent 默认不启用。
- 默认数据在 `~/.vis-ml/`，不要把真实数据库、导出数据、凭证或 service.token 放进仓库。
- **W&B、bird 实验仓库就在本机**，此前文档中称为“远端”的也是当前主机。只读访问本机 W&B；不重启容器、不修改源数据、不打印 API key。
- `uv.lock` 是可复现基线。新增 Python 依赖时使用 `uv ... --exclude-newer=<一周前日期>`，不要无意中升级所有上游依赖。

## web/

```sh
cd web
npm install
npm run dev      # http://localhost:5173,端口被占用时会直接报错
npm run build    # tsc --noEmit 加 vite build,改完代码后跑这个做检查
```

- 前端没有单元测试。前端检查用 `npm run build`,再在浏览器里看;后端另有 pytest。
- 路由用 URL 的 hash,例如 `#/p/bird-text2sql-rl/runs`、`#/p/bird-text2sql-rl/page/pg-reward`、`#/p/bird-text2sql-rl/idea/notes/STATUS.md`。
- 样例数据在 `web/src/data/`,按固定种子生成;脚本化的 agent 在 `web/src/agent.ts`。
- 装依赖时用 `npm add --before=<一周前的日期>`,避开刚发布的版本。
