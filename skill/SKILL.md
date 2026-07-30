---
name: workbuddy-boss-auto-recruiter
description: 普通用户在 WorkBuddy 中用自然语言启动、查看和停止 BOSS 招聘自动化任务。真实模式使用独立持久 Chrome Profile 与 CDP，会话和演示结果严格分离。
version: 0.4.0
allowed-tools: Bash
---

# WorkBuddy BOSS 全自动招聘

## 适用场景

当用户表达以下意图时使用本 Skill：

- “自动筛选候选人”
- “启动 BOSS 招聘任务”
- “查看招聘自动化进度”
- “停止招聘任务”
- “演示自动筛选10个人”

## 用户体验原则

- 用户只使用 WorkBuddy，不要求用户打开终端或配置 Python。
- 用通俗中文汇报：已处理、已沟通、已跳过、待复核、异常。
- 自动任务开始后持续轮询状态，直到完成、停止或出现异常。
- `start/status/report` 是本地演示模式；`real-*` 才是真实 BOSS 页面模式。两类结果必须明确区分。
- `real-list` 返回 `verifiedPageRead: true` 代表真实页面读取成功；只有同时满足 `verifiedReal: true` 与 `candidateCount > 0`，才可说“真实候选读取通过”。
- 候选人的 `workflowPriority` 只表示回复处理顺序，不是录用评价；只使用未读数、岗位名和会话时间。
- 只有 `real-preview` 返回 `verifiedReal: true` 且 `screenshotExists: true`，才可说“真实简历开合通过”。
- 真实命令失败时直接汇报 `exitCode/stdout/stderr`；绝不使用演示候选人补位。
- OCR 固定关闭；不会把简历截图发送给百度。
- `greet/send` 不在本 Skill 的自动命令中。执行真实打招呼或发消息前，必须让用户确认候选人和内容。

## 命令

所有命令都使用 WorkBuddy 自带的 Node.js 执行，不安装第三方依赖：

```bash
node "${CLAUDE_SKILL_DIR}/scripts/boss-automation.mjs" start
node "${CLAUDE_SKILL_DIR}/scripts/boss-automation.mjs" status
node "${CLAUDE_SKILL_DIR}/scripts/boss-automation.mjs" stop
node "${CLAUDE_SKILL_DIR}/scripts/boss-automation.mjs" report
node "${CLAUDE_SKILL_DIR}/scripts/boss-automation.mjs" reset
node "${CLAUDE_SKILL_DIR}/scripts/boss-automation.mjs" real-login
node "${CLAUDE_SKILL_DIR}/scripts/boss-automation.mjs" real-recommend
node "${CLAUDE_SKILL_DIR}/scripts/boss-automation.mjs" real-recommend "岗位关键字"
node "${CLAUDE_SKILL_DIR}/scripts/boss-automation.mjs" real-preview "候选人姓名"
node "${CLAUDE_SKILL_DIR}/scripts/boss-automation.mjs" real-list
node "${CLAUDE_SKILL_DIR}/scripts/boss-automation.mjs" real-list --unread
node "${CLAUDE_SKILL_DIR}/scripts/boss-automation.mjs" real-chat-resume "候选人姓名"
node "${CLAUDE_SKILL_DIR}/scripts/boss-automation.mjs" real-browser-status
node "${CLAUDE_SKILL_DIR}/scripts/boss-automation.mjs" real-stop
node "${CLAUDE_SKILL_DIR}/scripts/boss-automation.mjs" real-status
```

## 真实验收流程

1. 运行 `real-login`，把打开的独立 Chrome 窗口交给用户完成登录。
2. 用户明确说已登录后，优先运行 `real-list`；只有存在开放中职位时才运行 `real-recommend [岗位关键字]`。
3. 必须检查 `verifiedReal=true`、`candidateCount>0`，并从返回的 `candidates` 选择真实姓名。
4. 运行 `real-preview "姓名"`；该动作会消耗平台每日简历查看额度。
5. 必须检查 `verifiedReal=true`、`screenshotExists=true`。成功后底层执行器会关闭简历弹层。
6. 汇报真实读取数量、被验证的候选人姓名、截图文件和原始命令输出；未通过时只汇报实际阻塞。
7. 用户要求停止时运行 `real-stop`，并检查 `browserStopped=true`；该命令只关闭 WorkBuddy 专用 BOSS Chrome，保留持久登录 Profile。

当推荐页因没有开放中职位而不可用时，使用现有沟通列表验收：

1. `real-list` 读取并结构化真实沟通候选人。
   - `status=verified-real-empty` 表示真实页面读取成功，但账号近30天没有联系人；不得用演示数据补位。
2. 从返回的 `candidates` 中选择一个姓名，运行 `real-chat-resume "姓名"`。
3. 仅当返回 `verifiedReal=true` 且 `screenshotExists=true` 时，才可确认候选人会话和在线简历开合通过。

## 启动流程

1. 用户要求启动或演示时，运行 `start`。
2. 读取返回 JSON，确认 `status` 为 `running`。
3. 每1秒运行一次 `status`。
4. `status` 变成 `completed`、`stopped` 或 `error` 时停止轮询。
5. 运行 `report`，向用户汇报汇总数据和报告路径。

## 停止流程

1. 用户说停止、暂停或结束任务时，立即运行 `stop`。
2. 再运行一次 `status`，读回是否已经进入 `stopping` 或 `stopped`。
3. 向用户说明当前已处理数量和报告路径。

## 异常规则

- 已有任务运行时，不重复启动第二个任务。
- 状态文件损坏时运行 `reset`，再重新启动。
- 真实页面接入后，遇到验证码、登录失效、账号警告或未知弹窗时，执行器必须停止。
- 不处理验证码，不绕过账号提示，不在状态未知时继续点击。
