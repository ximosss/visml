# 真实数据前端与指标研究闭环

[文档索引](../README.md) · [后端](BACKEND.md) · [开发入口](../development/DEVELOPMENT.md) · [验收状态](../status/BACKEND_STATUS.md)

`web/src/main.tsx` 加载 Notebook 前端。已有的暖纸界面保留 Runs、Overview、指标研究、Idea、Episode 和 History 入口。筛选分页、工作区布局、基线和研究数据均通过真实 Vis-ML 接口读取。接口映射见 [Notebook 工作区与 W&B API](../design/NOTEBOOK_WORKSPACE_API.md)。

## 启动

在安装完依赖的同一任务 worktree，两个终端分别运行：

```sh
make dev
make dev-web
```

两端默认端口由 worktree 派生，前端代理自动指向同 worktree 后端。浏览器打开 Vite 打印的 loopback 地址。自定义后端端口时必须显式同步代理：

```sh
make dev PORT=18641 DATA_DIR=/absolute/path/to/isolated-data
VISML_API_TARGET=http://127.0.0.1:18641 make dev-web PORT=18642
```

`make dev` 默认使用 `.local/data`，不会读取 `~/.vis-ml`。查看真实导入数据须显式指定其数据目录；建议先做离线备份/隔离副本，特别是需要测试写入时。不要在仍有 writer 的目录上直接复制 SQLite 文件，使用 SQLite backup 或后端备份入口。

在顶栏打开实时状态，选择当前后端数据目录下的 `service.token`，或粘贴其内容，再点击 **应用**。刷新标签页后需重新连接。

- 项目列表、指标目录和单 run 详情是 GET；run 列表和曲线查询是 POST，仍需要 Bearer token。
- Vite 代理 `/api/vis/v1` 的 HTTP 和 WS；没有放宽后端 Host/Origin 或 token 校验。
- `vis serve` 仍只提供后端，未内嵌这个 Vite 前端；生产构建需要同源反向代理 `/api/vis/v1`（包括 WS）。不支持公网部署。

## Notebook 操作

- 在 **Overview** 查看项目封面、基线、运行组和本地产物。运行组可跳到 Runs，并可按重复种子查看后端对齐的聚合区间。
- 在 **Runs** 默认使用列表和图卡。顶栏工具支持分栏表格和全宽表格，表格按后端结果分页，可按配置或摘要列排序并导出当前页。列表保留现有图表选择，并提供两个 Run 的差异对比或与项目基线对比。
- 图卡设置支持标题、横轴、服务端 EMA 和对数纵轴，点击 **保存布局** 后持久化。版本冲突会保留当前草稿并提供读取最新版本的入口。折线卡的设置按服务端布局模型保存，散点、柱状和平行坐标保留在当前工作区会话。
- 展开图卡查看精确统计。图只展示服务返回的采样点，统计使用查询范围内的有限原始点。声明轴、存储 step、record ID 和时间各自使用原值。
- 在图卡或详情中打开 **指标研究页**，调整和保存选区，查看评注、指标定义及冻结证据。配置了真实 agent 时，先核对冻结预览再发送。笔记提案进入 **Idea** 的人工审查，关闭的研究页可在 **History** 恢复原线程。
- **Episodes** 可按 run、样本和 step 查找回合，查看已记录的消息、工具事件和 token 流。

WebSocket 通知 Vis-ML 数据变化。连接中断时顶栏显示状态，重新连接后会刷新。已有 W&B 导入 run 通过显式导入接收后续变化。客户端使用同源代理，部署代理需同时转发 `/api/vis/v1` 的 HTTP 和 WebSocket。

## 验证

`make ci` 执行离线测试及生产构建。浏览器通过隔离数据验证筛选翻页、组成员和基线、布局 revision、实时通知、指标研究与产物和 Episode 展示。真实 agent 需要单独启用 profile，具体配置见[后端指南](BACKEND.md)。
