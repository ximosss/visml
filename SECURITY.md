# Vis-ML 安全边界

本 fork 当前面向个人、本机、单用户使用，不作为已完成公网安全审计的多租户服务。默认仅绑定 loopback（`127.0.0.1`），并对所有 HTTP 与 WebSocket 请求执行 `Host` / `Origin` 白名单校验（`localhost`、`127.0.0.1`、`::1`）；本机不再使用 `service.token` Bearer 鉴权。远程浏览须通过 SSH 隧道或在受保护的反向代理层自行配置身份验证。具体操作边界见[后端指南](docs/guides/BACKEND.md)及[实现状态](docs/status/BACKEND_STATUS.md)。

- 不把 API key、凭证、真实数据库、模型对话或敏感 diff 提交到 Git/公开 issue。
- 媒体（`/projects/{p}/media`）与导入资源下载均做路径约束、符号链接防逃逸（`O_NOFOLLOW`）、扩展名白名单与 `X-Content-Type-Options: nosniff`；HTTP 请求体上限 2 MB。
- 默认测试清理继承的远端记录地址与鉴权，使用临时数据；显式外部集成不等于已被操作系统网络沙箱隔离。
- 外部 coding agent 通过 `vis` CLI 与内置 Skill 访问本机服务或离线存储；agent 的命令/文件沙箱边界由所用外部 CLI 自行负责，本平台不是额外 OS 沙箱。
- Git hooks 是基础防误操作，不是万能秘密扫描器或远端分支保护。
- 若发现漏洞，先通过已有私下渠道联系项目维护者，不要在公开 issue 贴凭证/私人数据。当前没有配置独立漏洞受理邮箱或漏洞奖励承诺。

[原 Trackio 安全说明](docs/upstream/SECURITY.md)作为上游参考保留；其中的 Hugging Face 联系方式、支持版本和受理政策**不自动代表本 fork**。上游组件问题可按其上游渠道反馈，本项目配置问题不要假定由上游负责。
