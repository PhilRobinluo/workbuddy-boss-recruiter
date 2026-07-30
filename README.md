# WorkBuddy BOSS Recruiter

一个面向普通 WorkBuddy 用户的 BOSS 招聘工作台 Skill。

它通过**独立 Chrome Profile + Chrome DevTools Protocol（CDP）**复用登录态，读取招聘者沟通列表并输出结构化工作流信息。项目默认只读，不自动发布职位、不自动打招呼、不自动发送消息。

> 非 BOSS 直聘官方项目，与 BOSS 直聘及其关联公司无隶属或合作关系。

## 当前能力

- WorkBuddy 用自然语言启动专用 Chrome。
- 登录入口由轻量 CDP 直接启动或复用专用 Chrome，不再经过容易误报启动失败的 boss-cli 页面导航。
- 用户只需首次手动登录，后续命令复用持久登录态。
- 读取真实沟通列表、未读数、会话岗位和时间。
- 输出 `workflowPriority`，只表示**回复处理顺序**，不是录用评价。
- 明确区分真实页面、空列表和本地演示数据。
- OCR 默认关闭；不会把简历内容发送给第三方 OCR。
- 可定向停止专用 Chrome，不影响日常 Chrome。

当前版本没有真实发送命令。任何候选人沟通仍由用户决定并执行。

## 工作方式

```mermaid
flowchart LR
    A["WorkBuddy 自然语言"] --> B["Skill 命令"]
    B --> C["独立 Chrome Profile"]
    C --> D["BOSS 页面"]
    D --> E["只读结构化结果"]
    E --> F["用户决定下一步"]
```

纯文字版：

```text
WorkBuddy -> Skill -> 专用 Chrome -> BOSS 页面 -> 只读结果 -> 用户决定
```

## 系统要求

- macOS
- Google Chrome
- Node.js 20 或更高版本
- WorkBuddy

## 从源码构建

```bash
git clone https://github.com/PhilRobinluo/workbuddy-boss-recruiter.git
cd workbuddy-boss-recruiter
npm run release:local
```

成功后会生成：

```text
dist/workbuddy-boss-recruiter-0.1.0.zip
```

这个 ZIP 已包含固定版本运行时，可从 WorkBuddy 的 Skill 导入入口安装，不依赖开发者机器路径。

也可以直接从 GitHub Releases 下载构建好的 ZIP。

## 在 WorkBuddy 中使用

导入 ZIP 后，对 WorkBuddy 说：

```text
使用 workbuddy-boss-auto-recruiter skill，运行 real-login。
```

首次使用时，在弹出的专用 Chrome 中手动完成登录。之后可说：

```text
运行 real-browser-status
运行 real-list
运行 real-list --unread
运行 real-stop
```

真实结果的关键字段：

| 字段 | 含义 |
|---|---|
| `verifiedLogin` | 已读到登录后的 BOSS 主页面 |
| `verifiedPageRead` | 真实页面读取成功 |
| `verifiedReal` | 真实候选列表非空 |
| `candidateCount` | 当前读取到的候选人数 |
| `emptyReason` | 空列表的明确原因 |
| `workflowPriority` | 回复处理顺序，不是录用评价 |

## 隐私与数据边界

- 登录凭证只保存在本机专用 Chrome Profile。
- Profile 默认路径：`~/.workbuddy-boss-auto-recruiter/chrome-profile`。
- 仓库和发布 ZIP 不包含登录态、Cookie、候选人信息、截图或本机路径。
- `BOSS_RESUME_OCR=0` 固定关闭第三方 OCR。
- 发布前运行 `npm run verify` 检查本机路径、token、私钥和验证数据残留。

## 开发命令

```bash
npm run setup          # 安装固定依赖并应用 CDP 会话覆盖
npm test               # 单元测试
npm run build          # 生成自包含 WorkBuddy ZIP
npm run verify         # 公开发布扫描
npm run release:local  # 完整本地发布流水线
```

## 已知限制

- BOSS 页面结构变化后，选择器可能需要更新。
- 当前只验证 macOS + Google Chrome。
- 沟通页只展示平台当前提供的联系人范围；空列表不会用演示数据补位。
- 项目不承诺规避平台限制。遇到登录验证、访问限制或页面异常时会直接报告。

## 上游与许可证

项目使用并修改 `@joohw/boss-cli` 0.6.6 的已发布代码，遵循 GPL-3.0。CDP 会话设计受到 `baoyu-chrome-cdp` 项目的启发，但本仓库没有复制或重新分发该包。

详见 [NOTICE.md](NOTICE.md) 与 [LICENSE](LICENSE)。
