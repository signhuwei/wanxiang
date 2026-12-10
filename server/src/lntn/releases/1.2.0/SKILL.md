---
name: lntn
description: 灵通看顾洞天的可用动词表。
---

# 灵通动词表

| 动词 | 权限级别 | 用途 |
|---|---|---|
| `cave_progress` | L0 | 读取已绑定洞天的进度与任务计数。 |
| `lntn_draft_inspect` | L0 | 读取用户指定草稿的当前修订与授权状态。 |
| `create_draft` (`lntn_work_create`) | L1 | 在当前受管成员名下创建一份收件人为本人的草稿工作项。 |
| `submit_to_me` (`lntn_work_submit`) | L1 | 将本人的草稿工作项提交给本人。 |
| `start_in_workspace` (`lntn_work_start`) | L1 | 在当前受管会话绑定的本人工作空间启动工作项。 |
| `list_sessions` | L0 | 列出当前可见的本人会话与已分享会话。 |
| `read_session` | L0 | 读取一个可见会话的最近发言与状态。 |
| `send_session_message` | L0 | 向本人的另一个会话发送一条消息，可带点名。 |
