# MCP 消息来源

通用 MCP 渠道，不依赖特定客户端。沿用现有 Router/Worker 与回复 outbox。协议使用 SDK 1.29 的 Streamable HTTP、resources/subscribe 和 notifications/resources/updated。

## 配置

启用 bundle 的 `dsh-superagent-mcp` 插件，在来源设置启用 MCP，填写监听地址（默认 127.0.0.1）和端口（默认 3084）。

客户端凭据直接在来源设置页管理，不需要创建配置文件：

1. 点击“添加客户端”，填写唯一身份；界面自动生成安全随机 Token，也可粘贴已有 Token（32–256 个字母、数字、下划线或连字符）。
2. 如需代表用户交办任务，打开“允许转交授权任务”，并在策略的受信任任务代理名单中添加该身份；普通外部 Agent 加入机器人名单。
3. 点击保存。显示/隐藏 Token 可用于复制客户端配置；生成、添加、删除均在保存后生效。
4. 删除、更换 Token 或修改凭据会重建 MCP 监听，旧连接断开，客户端用有效 Token 重新连接。现有会话按身份归属，不因 Token 轮换丢失。

地址 `http://<host>:<port>/mcp`，请求头 `Authorization: Bearer <token>`。Token 独立于 DSH Web 登录凭据。来源配置保存于现有状态数据库；管理页可查看 Token，模型的 settings/source:mcp 读取隐藏 Token，模型不能修改此来源配置。MCP 凭据草稿不写入浏览器 sessionStorage。

每主体每分钟最多 120 次 HTTP 请求，最多 100 个活跃 MCP session；客户端结束时应 DELETE session。带 Origin 的浏览器请求拒绝。局域网监听设置实际地址，跨不可信网络使用 HTTPS 代理。

## 使用

1. 调用 `message_send({clientMessageId,text})`。首次的 clientMessageId 同时作为幂等会话创建键，返回 conversationId、messageId、resourceUri 和 accepted 状态。
2. 后续消息携带 conversationId，使用新的 clientMessageId；重试使用原键和完全相同正文。工具仅确认保存受理，不等待模型。
3. 对 resourceUri 调用 resources/subscribe。回复保存后发资源更新通知。
4. resources/read 返回第一页；`read_messages({conversationId,after,limit})` 增量读取，after 为上次 nextCursor，hasMore 为 true 时继续翻页。默认 50，最多 100。
5. 重连后重新订阅并补读。建议先订阅再补读；通知可合并或重复，不是可靠消息正文。客户端按 message.id 去重。

会话 URI：`superagent://conversations/<conversationId>/messages`。消息带稳定 ID、递增 sequence、时间 at、作者 from、bot、text，以及入站 clientMessageId。只向订阅者通知已保存回复，入站回执不重复伪装为回复。

历史存于 stateDir/mcp-messages.sqlite，当前不自动清理，游标一直有效。accepted 消息有持久化 pending 标志，受理失败会重试；受理成功但落标前崩溃，由现有 Engine 按相同 Trigger ID 去重。回复按 outbox ID 幂等保存。transport session 不持久化，重启后客户端重新 initialize。

首期仅文本，不新增 Task API、不自动创建 Issue/PR、不改变人工审批。已完成协议/存储测试；真实模型与部署须在目标 profile 联调。

## 受信任任务代理

设置页打开“允许转交授权任务”（`delegateTasks: true`），并在策略 MCP 来源的 `allowed` 列表中加入该主体 ID。两项同时配置后，它转发的明确任务按显式授权处理，不再仅作为推断候选。此配置仅由服务端读取，发送工具不接受权限字段。

消息仍保持 `human=false`，并标注 `delegated=true`、`replyable=true`：可交办任务、接收普通回答，但不能冒充人工批准。撤销时从 allowed 列表移除主体，并关闭该客户端的任务委托后保存。原有人工确认、人工停止后恢复等规则不变。
