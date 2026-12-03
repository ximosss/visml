# Vis-ML 实验工作台

[文档索引](../README.md) · [后端](BACKEND.md) · [开发入口](../development/DEVELOPMENT.md)

## 启动与连接

在同一个 worktree 安装依赖后，分别启动后端和前端。

```sh
make install
make dev
make dev-web
```

Vite 会打印前端访问地址，默认代理到同一个 worktree 的后端。两个服务都绑定本机 loopback。自定义端口时同步指定代理目标。

```sh
make dev PORT=18641 DATA_DIR=/absolute/path/to/isolated-data
VISML_API_TARGET=http://127.0.0.1:18641 make dev-web PORT=18642
```

打开页面，点击 **Connect**，通过 **Token file** 选择当前数据目录下的 `service.token`，或粘贴文件内容，然后点击 **Apply**。凭证仅保存在浏览器内存中，刷新后需要重新连接。**Connection → Disconnect** 会断开订阅并清除已加载的受保护数据。默认开发目录为 worktree 下的 `.local/data`。已有实验数据可通过显式指定隔离副本查看。

## 主要流程

| 入口 | 操作 |
| --- | --- |
| Projects / Overview | 搜索和创建项目，查看近期 run，设置项目说明、主指标、目标和基线 |
| Workspace | 选择最多 8 个 run，搜索指标面板，配置轴、EMA、对数刻度与置顶，显式保存布局 |
| Runs / Compare | 搜索、过滤、排序、分组、选择配置或摘要列并导出 CSV，查看单 run 或对比两个 run 的配置和指标 |
| Run detail / Groups | 查看来源、日志、系统指标和资源，管理 run 分组并查看按轴聚合的曲线 |
| Artifacts / Episodes | 查看本地登记的产物和别名，按 run 或样本查看 episode、消息、工具事件和已有 token 流 |
| Ideas & notes | 查看和创建 Idea、变更状态、查看谱系与笔记文件，审查 diff 后单独批准或拒绝提案 |
| Research history | 查看和恢复历史研究页及其原线程 |

实验表与工作区共享当前项目的 run 选择。自动面板从后端指标目录生成，图表分页限制请求数量。保存自定义布局时使用后端版本检查。布局被其他会话修改时，冲突会保留草稿，并提供弃稿后重新加载的入口。

展开面板后可以拖选或填写 **From / To**。选区采用当前横轴，支持声明轴、存储 step、record ID 和时间戳。声明轴默认使用 run 的定义，缺失时回退为存储 step。统计来自后端选区内的有限原始值，图表每条曲线最多返回 500 个展示点。EMA 在后端采样之前计算。评注需要显式填写存储 step，避免将声明轴或时间值混作点位。

## 从指标到研究记录

1. 在展开面板中应用选区，再点击 **Open research page**。同指标和 run 集合复用打开的研究页。已关闭的匹配页面会提示恢复原线程或新建线程。
2. 在研究页调整曲线或选区，通过 **Save view (CAS)** 保存。另一个会话更改版本时，先重新载入。可在该页查阅经后端验证的指标定义，也可添加针对指定 run 和存储 step 的评注。
3. 选择已配置的 agent profile，填写问题并点击 **Save view & preview frozen prompt**。核对原始统计、来源限制、预算和完整发出文本。点击 **Send frozen snapshot** 才会启动回合。
4. 线程通过 HTTP 游标和 WebSocket 跟进事件。确定前一次发送结果存在歧义时，使用同一冻结快照与请求键重试。权限选项由后端下发，取消后的已存事件可从历史页重新打开查看。
5. 已完成的回答可填写笔记路径并预览核验。若数字引用存在歧义，依据核验报告填写绑定后再次预览。创建通过核验的提案后，到 **Ideas & notes → Review** 查看并确认 diff。

默认开发入口未配置 agent。有关本机只读 profile、代码来源验证和权限选项，见[后端指南](BACKEND.md)。有权限的同源生产代理需要转发 `/api/vis/v1` 的 HTTP 和 WebSocket。当前应用服务为本地工作台。

## 前端架构

- Vite 和 React TypeScript 提供应用入口、项目壳和按路由加载的功能模块。Hash 路由保留项目、run、对比对象及研究页的可分享入口。
- `web/src/lib/api.ts` 统一客户端与 REST/WS 协议，项目状态层合并失效通知。重连期间保留已加载数据并提示可能过期。Vis-ML 数据更新后自动刷新，W&B 来源更新依赖显式导入。
- `web/src/app` 包含页面标题、空状态、错误提示、分页与键盘可操作的对话框。`web/src/styles` 提供主题、排版、表格和响应式布局，ECharts 负责曲线和交互。
- 参考 W&B 的 run set、面板分区和基线对比。Vis-ML 的冻结证据、评论和笔记提案以现有后端契约为准。参考资料见 [W&B Workspace 官方库](https://github.com/wandb/wandb-workspaces) 和 [W&B Models 工作区说明](https://wandb.ai/site/models-performance/)。

## 验证

`make ci` 运行离线回归与生产构建。可选浏览器验证使用独立的 bird 数据副本和已安装的 Playwright Chromium。验收前确保该项目的评估与奖励指标出现在默认工作区布局内。

```sh
VISML_PLAYWRIGHT_MODULE=/absolute/path/to/playwright \
VISML_BROWSER_URL=http://127.0.0.1:18642 \
VISML_BROWSER_DATA_DIR=/absolute/path/to/isolated-data \
node web/tests/bird.browser.cjs
```

真实 agent 另外使用同样的环境运行 `web/tests/research.browser.cjs`，并设置 `VISML_RESEARCH_AGENT=codex` 和 `VISML_ALLOW_AGENT_TURN=1`。此脚本会启动真实回合并创建待审笔记提案，只能对独立数据副本运行。
