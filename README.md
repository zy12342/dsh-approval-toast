
﻿# dsh-approval-toast

DeepSeek Harness（DSH）的 Windows 桌面通知插件：审批请求可以直接在通知上点「允许一次 / 拒绝」，不用切回 DSH。

A Windows toast plugin for DeepSeek Harness: approve or reject a pending tool approval straight from the notification.

Windows only · DSH 0.2.1–0.3.x · 零依赖

[![GitHub stars](https://img.shields.io/github/stars/zy12342/dsh-approval-toast?style=social)](https://github.com/zy12342/dsh-approval-toast/stargazers) [![npm downloads](https://img.shields.io/npm/dm/dsh-approval-toast)](https://www.npmjs.com/package/dsh-approval-toast)

## Screenshots

![Screenshot: approval toast with Allow once / Deny buttons](assets/screenshots/approval.png)

![Screenshot: question toast with a go-to button](assets/screenshots/question.png)

## Quick answer

**Desktop notifications for DeepSeek Harness approvals.** Keep DSH in the background and a Windows toast appears when a tool call needs permission — click **Allow once** or **Deny** in the notification, no app switch. It also sends **question alerts** with a *go to* button, **turn completion** and **error** notices, and stays silent for subagent sessions.

## What's new in 1.0.6

- **Reminders follow conversation switches** — an approval pending in the in-app dialog that you leave (or blur/minimize away from) now sends a **「DSH 有待处理的审批」** reminder toast with **「去处理」** to jump back. If an approval toast is waiting and you enter its conversation, the toast is withdrawn and the in-app dialog takes over.
- **Current conversation** is recognised more reliably — switching conversations or leaving the window (blur / minimize / close) takes effect immediately; a short timeout only covers a lost signal.
- Pending approvals no longer delay completion/error toasts; **DSH 0.3.0-rc.4** is supported.

中文：切走对话后，未处理的应用内审批会补一条提醒通知（点「去处理」回来）；审批通知等待时切进对应对话，会撤回通知并改用应用内审批。当前对话的识别更可靠：切换对话或离开窗口（失焦 / 最小化 / 关闭）会立即生效，短超时只在信号丢失时兜底。

**1.0.8 fix：** clicking **去处理** now switches to that conversation and brings DSH to the front (usually within 1–2 seconds). 中文：点「去处理」现在会切到对应对话并前置窗口（通常 1–2 秒）。

## When to use it

- You want to **approve or reject DSH requests from a Windows notification** instead of switching back to the app.
- You run long tasks in the background and want **completion / error notifications**.
- You want a **question alert** when the agent asks something in another conversation, with one click to jump there.
- 中文：想不切回 DSH 就**在通知上直接审批**；长任务完成 / 出错想要**桌面通知**；别的对话有**提问提醒**并一键跳过去。

## 功能

- **通知上审批**：DSH 不在前台时弹 Windows 通知，通知上直接点「允许一次 / 拒绝」，点完立即生效
- **前台不打扰**：当前对话就在前台时不弹通知，改用应用内审批框
- **多对话**：其他没打开的对话需要授权时照常通知；已进入应用内审批后切走 / 失焦，会补一条「DSH 有待处理的审批」提醒（点「去处理」跳回）；通知待答时切进对应对话则撤回通知、改用应用内框
- **完成 / 出错通知**：任务完成或出错时弹通知
- **提问提醒**：Agent 提问时弹通知，点「去处理」直接跳到提问所在对话
- **子代理静默**：子代理 / 子会话的授权、完成、错误都不弹桌面通知（授权只走应用内）
- **通知顺序**：普通通知逐条显示；审批 / 提问通知立即弹出，不排队等审批结果
- **60 秒回落**：审批通知 60 秒未处理会自动撤回，回落到应用内审批框

## 通知长什么样

顶部是应用名 `DeepSeek Harness`，正文是「会话 / 工具 / 内容」，底部是「允许一次 / 拒绝」两个按钮。

长内容会按标点截断（会话 60 字、工具 40 字、内容 160 字），完整内容在应用内审批框里。

## 安装

在 DSH 的插件管理器（设置 → 插件）里搜索 `dsh-approval-toast` 安装；或者命令行：

```bash
dsh plugin --profile <profile> add dsh-approval-toast
```

安装后**完全退出 DSH 再打开**。

## 要求

- Windows 10 / Windows 11
- DeepSeek Harness 0.2.1–0.3.x（已在 0.3.0-rc.4 验证）
- 不需要管理员权限，只写当前用户注册表

## 安全说明

- 零依赖、无安装脚本、无网络请求、无遥测
- 只在当前用户下注册 `dshnotify://` 协议和通知身份（HKCU），可用 `uninstall.ps1` 清理
- 本机 HTTP 接口只监听 `127.0.0.1` 的随机端口；token 一次性，校验端口 / rid / token / 决策词后才接受
- 通知按钮通过 `dshnotify://` 调起 `decision.ps1`，参数严格校验，非法输入直接退出、不发起请求

详见 [SECURITY.md](SECURITY.md)。

## 卸载

在插件管理器里卸载后，运行包内 `uninstall.ps1` 清理协议与通知身份。

## 已知限制

- 仅 Windows；其他系统不会弹通知，审批会自动回落应用内
- 通知横幅能显示几行由 Windows 决定；专注助手 / 免打扰可能拦截通知
- 点击通知按钮会拉起一次 PowerShell，约 0.5~1 秒延迟
- 审批的提醒会跟随对话 / 焦点变化；**提问提醒仍按到达时判断**，当前对话里到达的提问不会补提醒
- 窗口失焦 / 最小化 / 关闭后很快按「离开」处理；极端情况下最多约 1 分钟才会被判定为离开

## FAQ

**How do I approve a DeepSeek Harness request from a Windows notification?**
Install and enable the plugin, start a task that needs approval while DSH is in the background, and a Windows toast appears with **Allow once / Deny**. Clicking either answers the request immediately.

**Which notifications does it send?**
Approval requests, question alerts, task completion and errors. Subagent sessions never notify, and the conversation you are actively looking at stays in-app.

**Does it work outside Windows?**
No. On other systems the approval falls back to the in-app dialog and no toast is shown.

**Is anything sent over the network?**
No: zero dependencies, no telemetry. It registers a local `dshnotify://` protocol and a loopback-only HTTP endpoint that only accepts one-time tokens.

## 常见问题（中文）

- **怎么在 Windows 通知上审批？** DSH 在后台时，需要授权的工具调用会弹通知，点「允许一次 / 拒绝」即可，无需切回 DSH。
- **会提醒哪些事情？** 审批请求、提问提醒（可点「去处理」跳转到提问所在对话）、任务完成、出错；子代理会话不提醒，当前正在看的对话走应用内。
- **其他系统能用吗？** 仅 Windows 10 / 11；其他系统审批回落到应用内。
- **会不会上传数据？** 不会：零依赖、无遥测，只注册本地协议和 127.0.0.1 的一次性 token 接口。

## Star this plugin

If it saves you a few tab switches, a ⭐ on [GitHub](https://github.com/zy12342/dsh-approval-toast) helps other DSH users find it.

如果它帮你省了几次切窗口，欢迎在 [GitHub](https://github.com/zy12342/dsh-approval-toast) 点个 ⭐，让更多 DSH 用户找到它。

## License

MIT
