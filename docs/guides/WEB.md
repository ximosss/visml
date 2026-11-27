# Runs / Overview 真实数据前端

[文档索引](../README.md) · [后端](BACKEND.md) · [开发入口](../development/DEVELOPMENT.md) · [验收状态](../status/BACKEND_STATUS.md)

`web/src/main.tsx` 默认加载 `LiveApp`，不启动样例 store、模拟 step 定时器或脚本 agent。旧 demo 源码仍保留作设计参考，未接线的 Idea / History / agent / Episode 功能不出现在真实数据入口。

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

在本机安全打开对应数据目录的 `service.token`，粘贴到页面顶部密码框，点击 **Apply**。不要将 token 放进 URL、命令参数、截图、终端日志或 Git。token 仅驻留内存，刷新页面后需重新输入，**Clear token** 会断开订阅并清除已加载的 run 数据。

- 项目列表、指标目录和单 run 详情是 GET；run 列表和曲线查询是 POST，仍需要 Bearer token。
- Vite 代理 `/api/vis/v1` 的 HTTP 和 WS；没有放宽后端 Host/Origin 或 token 校验。
- `vis serve` 仍只提供后端，未内嵌这个 Vite 前端；生产构建需要同源反向代理 `/api/vis/v1`（包括 WS）。不支持公网部署。

## 读取与实时语义

- Overview 显示服务返回的项目元数据、run 状态/来源计数及已登记的组 ID，不推测目标进度或实验结论。
- Runs 按真实 ID 选择，最多比较 8 个 run；详情保留 config、summary、tags、来源与未知代码版本，不套用 demo 指标卡。
- 指标搜索覆盖完整目录，下拉最多显示 200 个匹配项；每次只查询一个指标，每 run 最多 500 个展示点。
- 默认使用 `defined` 轴，展示每 run 实际 `step_metric`；未声明时明确回退 `_step`。另可选存储 step、record ID、时间戳。
- 默认不平滑，采样使用后端 min/max；图下统计来自选区全部有限原始点，不从展示采样估算。非有限值不画成 0；连线不能证明中间连续覆盖。
- From / To 是当前横轴的包含端点区间；**Exact query statistics and resolved axes** 可查看未四舍五入的统计。
- WS 只通知失效，客户端合并通知后重拉列表、目录、详情和当前曲线。断线显示 stale 提示并指数退避重连；鉴权失败不无限重试。切换项目/查询和卸载会取消旧请求与订阅。
- 这是 **Vis-ML 数据库** 的实时更新，不是 W&B 持续同步。已有导入 run 的 W&B 变化需要显式再次导入；不会自动访问 W&B 凭证。

## 浏览器验收（可选，不进入默认 CI）

默认 `make ci` 不需要浏览器安装、真实数据或登录。`web/tests/bird.browser.cjs` 是针对本机已导入 bird 数据的只读浏览器验收脚本，需要已有 Playwright 和 Chromium；不会自动安装依赖或访问 W&B。

启动上述后端与前端后：

```sh
VISML_PLAYWRIGHT_MODULE=/absolute/path/to/playwright \
VISML_BROWSER_URL=http://127.0.0.1:18642 \
VISML_BROWSER_DATA_DIR=/absolute/path/to/isolated-data \
node web/tests/bird.browser.cjs
```

可选 `VISML_BROWSER_SCREENSHOT=/private/path/bird.png`；截图可能含实验配置/summary，不能提交。脚本验证鉴权失败、Overview、两个真实 ID、pilot40 详情、70 点曲线、声明轴 300–450 的 8 点与精确均值，以及两个 run 的奖励曲线（2 / 1,336 原始点，后者采样为 500 点，保留负值）。锚点是这次导入样本的验收值，不代表其他 run 或新导出永远相同。

实时写入验收另在隔离副本中创建原生测试 run：SDK 写入后无需点刷新，检查 run 列表新增；选中它的指标，再 resume 追加一点，检查点数自动增加。不要给导入的 run ID 写入假点。断线验收只停止自己启动的 Vis-ML 测试进程，不重启 W&B 容器或外部训练进程。此次实测结果见状态文档第 12 节。
