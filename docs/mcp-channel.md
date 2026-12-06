# MCP 消息来源

通用 MCP 渠道，不依赖特定客户端。沿用现有 Router/Worker 与回复 outbox。协议使用 SDK 1.29 的 Streamable HTTP、resources/subscribe 和 notifications/resources/updated。

## 配置

启用 bundle 的 `dsh-superagent-mcp` 插件，在来源设置启用 MCP，填写监听地址（默认 127.0.0.1）和端口（默认 3084）。

客户端凭据直接在来源设置页管理，不需要创建配置文件：

1. 点击“添加客户端”，填写唯一身份；界面自动生成安全随机 Token，也可粘贴已有 Token（32–256 个字母、数字、下划线或连字符）。
2. 在评估设置的 MCP 来源中，把代表你发消息的客户端身份加入“代表我发消息的客户端”名单。
3. 点击保存。显示/隐藏 Token 可用于复制客户端配置；生成、添加、删除均在保存后生效。
4. 删除、更换 Token 或修改凭据会重建 MCP 监听，旧连接断开，客户端用有效 Token 重新连接。现有会话按身份归属，不因 Token 轮换丢失。

地址 `http://<host>:<port>/mcp`，请求头 `Authorization: Bearer <token>`。Token 独立于 DSH Web 登录凭据。来源配置保存于现有状态数据库；管理页可查看 Token，模型的 settings/source:mcp 读取隐藏 Token，模型不能修改此来源配置。MCP 凭据草稿不写入浏览器 sessionStorage。

每主体每分钟最多 120 次 HTTP 请求，最多 100 个活跃 MCP session；客户端结束时应 DELETE session。带 Origin 的浏览器请求拒绝。局域网监听设置实际地址，跨不可信网络使用 HTTPS 代理。

## 使用

1. 调用 `message_send({clientMessageId,text})`。首次的 clientMessageId 同时作为幂等会话创建键，返回 conversationId、messageId、resourceUri 和 accepted 状态。
2. 后续消息携带 conversationId，使用新的 clientMessageId。只有当上下文明确表明这条消息是在跟进某一张工单，且已从 Superagent 的回复获得该工单的 ID 时，才传可选的 ticketId。不确定或者换了话题就省略，由 Router 判断。有效且可接收的工单 ID 只投递给当前会话中的目标工单，无效或缺失的 ID 走 Router。重试沿用原键、正文和 ticketId。工具仅确认保存受理，不等待模型。
3. 对 resourceUri 调用 resources/subscribe。回复保存后发资源更新通知。
4. resources/read 返回第一页；`read_messages({conversationId,after,limit})` 增量读取，after 为上次 nextCursor，hasMore 为 true 时继续翻页。默认 50，最多 100。
5. 重连后重新订阅并补读。建议先订阅再补读；通知可合并或重复，不是可靠消息正文。客户端按 message.id 去重。

会话 URI：`superagent://conversations/<conversationId>/messages`。消息带稳定 ID、递增 sequence、时间 at、作者 from、bot、text，以及入站 clientMessageId。建票确认和关联工单的正常回复可附上服务端确认的 ticketId，以及同一会话内原入站消息的 inReplyToMessageId。只向订阅者通知已保存回复，入站回执不重复伪装为回复。

历史存于 stateDir/mcp-messages.sqlite，当前不自动清理，游标一直有效。accepted 消息有持久化 pending 标志，受理失败会重试；受理成功但落标前崩溃，由现有 Engine 按相同 Trigger ID 去重。回复按 outbox ID 幂等保存。transport session 不持久化，重启后客户端重新 initialize。

首期仅文本，不新增 Task API、不自动创建 Issue/PR、不改变人工审批。已完成协议/存储测试；真实模型与部署须在目标 profile 联调。

## 消息身份

服务端用 Token 确定发送者，按现有 MCP 策略名单（`allowed`）精确匹配身份 ID。名单内的消息记为 `human: true`，可以交办任务、跟进已完成的工单，也可以回应需要人工确认的问题。即使一个身份同时出现在机器人名单中，也以这份名单为准。

名单外的消息记为 `human: false`，沿用现有机器人策略。修改名单从下一条受理的消息起生效，历史消息保留当时的身份。升级会保留已有名单和 Token。

## Claude Channel 事件扩展

初始化同时声明 `capabilities.experimental["claude/channel"]={}`，保留 tools/resources。客户端用相同 Bearer 身份及 `Mcp-Session-Id` 打开独立 GET SSE；异步回复通过 `notifications/claude/channel` 发送，`params.content` 为文本，`params.meta` 包含字符串 conversation_id、message_id、resource_uri。无需 resources/subscribe。此处在 Streamable HTTP 上复用事件格式，不声称原生 Claude Code 的 stdio Channel 安装机制支持 HTTP。

有工单或原入站消息关联时，原回复的 `params.meta` 还会包含 `ticket_id` 或 `in_reply_to_message_id`。客户端可直接使用相同回复的正文和这些字段。

一次成功 message_send 将业务会话认领给当前 MCP transport session；在该 session 存活时，另一 session 不能认领同一 conversation。不同客户端首次发送应使用不同 clientMessageId。同一主体的历史读取权限不变，通知不会按 token 广播。session DELETE/关闭后释放认领；已断开且尚未释放的 session 不会自动转交给其他连接。无在线收件人时回复仍落盘，通过 read_messages 补读，不承诺 Channel 通知离线重放。

隔离联调（不改在线 profile，不调用模型、不产生业务任务）：

```sh
node scripts/mcp-channel-smoke.ts
```

默认地址 http://127.0.0.1:3085/mcp，凭据自动写入 `.artifacts/mcp-channel-test/credentials.json`（0600），勿提交或贴出 Token。使用同一生产 MCP 服务端实现，fixture 在 message_send 返回后异步回声：text 以 `slow:` 开头延迟 5 秒，其他延迟 0.5 秒。两个连接分别发送 slow:A 和 fast:B，可以验证反序回复。此 fixture 验证生产传输与路由，不能替代真实 Router/LLM 测试。Ctrl-C 关闭。
