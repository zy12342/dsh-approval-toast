# Changelog

## 1.0.9 — 2026-12-18

- 减少 `sessions.list` 快照变化触发的大量无谓 `/active` 上报（只有 mainView 会话真变了才发）；主视图切换瞬间若同时有两个 `mainView` 标记，保持上一个已确认的会话、不再来回抖动。

## 1.0.8 — 2026-12-18

- 修复「去处理」通知按钮不跳转：DSH 0.3 下浏览器 `/events` SSE 请求到不了 Host 路由（Host 收不到连接）。改为 **1 秒轮询** `/desktop-notify/api/open-request`，打开后 `/open-ack`；Host 仍保留原 SSE 广播。点击「去处理」后约 1–2 秒切到对应对话并前置窗口。
- 增加诊断日志：`host open poll active`、`host open session=…`、`sse connect/close`。

## 1.0.7 — 2026-12-18（纯文档）

- README 补 1.0.6 的行为说明并核对旧文案（DSH 版本范围、通知顺序、60 秒回落、动态提醒、已知限制）；代码与 1.0.6 完全一致。

## 1.0.6 — 2026-12-18

- 审批提醒会随对话切换与焦点变化重新判断：进入应用内的审批在切走或失焦后补一条「DSH 有待处理的审批」提醒 toast（「去处理」跳回会话）；toast 仍未答时切进对应会话会撤回 toast 并改走应用内审批。
- 当前对话改由 DSH 的 `sessions.list` 中 `retainedBy.mainView` 的会话 id 上报（与 DSH 自己判断正在看的会话同源）；composer dock 仅作旧版 fallback。修复 dock cleanup 迟到时清空新会话的问题。
- 窗口失焦 / 最小化由 `blur`、`visibilitychange` 即时上报；关闭 / 隐藏用 `pagehide` + keepalive 把 `focused` 置为 false；心跳 20s，60s 新鲜度只是事件丢失时的兜底。
- 审批 toast 未决时不再阻塞其它对话的完成 / 出错通知队列。
- 插件重载时关闭 SSE 连接、清理 pending 与计时器；完成 / 出错通知按 session id 去重与归类。
- 放宽 `engines.dsh` 到 `>=0.2.1-rc.1 <0.4.0-0`，兼容 DSH 0.3.0-rc.4。

## 1.0.5 — 2026-12-06（安全）

- Host Web 路由加同源校验（`Sec-Fetch-Site` + `Origin`）：其他网页无法修改 active session 或订阅 open-session 事件；审批按钮的一次性 token 机制不变。

## 1.0.4 — 2026-11-08

- 补齐公开包缺失的 host 侧逻辑：「前台不打扰」改为按会话 id 判断（1.0.1–1.0.3 公开包里该逻辑没有随包发布，导致当前对话在前台时仍会弹通知）。
- 修复「提问提醒」：Agent 提问时真正发送「DSH 需要你回答」通知，并让「去处理」按钮跳转到提问所在对话。
- 公开包 `index.js` 与开发版对齐（仅通知图标仍用发布包原有紫色图标）；用户侧行为与 README 描述一致。
- 文档 / 市场元数据：市场条目描述补「approval notification / desktop notification / question alert / 桌面通知」等检索词，README 新增 Quick answer / FAQ / 中文常见问题，`package.json` 的 description 与 keywords 同步扩充。

## 1.0.3 — 2026-10-30

- 审批通知优先显示，不再被完成/出错通知延后。
- 多条普通通知的间隔缩短，内容重复的待显示通知会自动去重。
- 审批通知横幅显示更久，减少错过通知的情况。

## 1.0.2 — 2026-10-27

- 多条通知按顺序逐条显示，避免同时弹出或堆进通知中心。
- Agent 提问时发送「DSH 需要你回答」通知，带「去处理」按钮，点击跳转到提问所在对话。
- 审批通知会等你确认或拒绝后再显示下一条；未处理时最多等 60 秒。

## 1.0.1 — 2026-10-27

- 前台时只跳过当前对话的通知，其他对话仍会提醒。
- 子代理 / 子会话不再发送桌面通知，授权仍在应用内处理。
- 修复通知偶尔闪出黑色控制台窗口的问题。
- 更稳定的通知显示判断。
