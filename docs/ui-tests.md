# 独立 UI 回归

页面、样式、交互、会话显示、影响页面的共享代码或构建依赖发生变化时，必须补充对应场景并通过 UI 检查。构建成功、接口测试通过或手工截图不能替代本检查。测试使用生产 Core Preview 页面、真实浏览器和确定性的隔离 API，不需要 Rust、Babashka、Magpie、模型凭据或用户会话。

## 本地入口

```bash
npm ci
npx playwright install --with-deps chromium webkit
npm run test:ui
```

`test:ui` 依次执行 TypeScript 检查、UI 单元测试、测试回执负例和两种浏览器的完整场景。浏览器版本来自 `package-lock.json` 中锁定的 Playwright；CI 不使用系统 Chrome 替代。独立生产构建写入每轮证据目录，不覆盖日常 `apps/web/dist`。

```bash
# 开发时只调试多工具显示；提交前仍需完整 test:ui
npm run test:ui:transcript
# 单引擎诊断（含类型检查、UI 单元和回执负例）
npm run test:ui -- --browser webkit --artifacts /absolute/ui-evidence
# 只运行浏览器部分，或使用已打包资源
npm run test:web-headless
npm run test:web-headless -- --suite composer --ui-root /absolute/production-assets
```

单引擎或单套件通过只代表所选范围，不代表完整 UI 验收。默认 `--suite all --browser all`，每个浏览器必须执行 `ui-cases.mjs` 的完整场景清单。每个引擎保留原有 41 个输入区场景和 30 个对话过程场景，新增 6 个首发与恢复场景和 2 个对话过程场景。每个引擎共 47 + 32 个场景，双引擎共执行 158 次。每个引擎、每套场景限时 180 秒；无自动重试。

## 用例目录

| 文件 | 职责 |
| --- | --- |
| `apps/web/tests/ui-cases.mjs` | 固定场景 ID、窗口尺寸、模式和必需断言名称 |
| `apps/web/tests/fixtures/transcript.mjs` | 七次工具调用、过程回复、最终回复、命令失败后恢复、持续执行事件 |
| `apps/web/tests/transcript-browser.mjs` | 多工具显示、密度、键盘、焦点、折叠、长列表滚动 |
| `apps/web/tests/composer-browser.mjs` | 输入区几何、信任提示、审批、草稿和缩放 |
| `apps/web/tests/headless-e2e.mjs` | 构建、独占浏览器和静态服务、有界清理、指纹与总回执 |
| `apps/web/tests/ui-results.mjs` / `ui-results.test.mjs` | 拒绝缺项、重复、跳过、错误引擎、失败断言、缺图和未确认清理 |

多工具数据根据 2026-11-14 的 Harness / qi-agent / Magpie 对照场景手工构造，保留真实持久化事件形状，包括工具调用消息、结果消息和工具事件。测试确认这些记录不会重复显示同一次调用；不读取本机临时快照或真实供应商配置。

| 场景 ID | 必须保持的行为 |
| --- | --- |
| `transcript-{compact,standard,detailed,verbose}-{1440,390,320}`（12） | 四种模式、三种宽度；七次调用完整且不重复；两段回复保留；桌面工具行 24–25px，窄屏 24–36px；分组跨模型步骤；键盘展开；重新打开分组保留详情；无横向溢出或运行时写入 |
| `transcript-paged-recovery` | 跨页恢复草稿、核对作业，完整加载原记录后才允许确认重送，清空后隐藏操作 |
| `transcript-resend-320` | 仅丢弃的 follow-up 可确认重送，取消保留草稿，孤立预留禁止重试，接纳运行在重载后可查 |
| `transcript-draft-recovery` | 同文排队仅丢弃项可恢复；附件失效、取消覆盖、双击、清空、跨会话迟到校验均不提交 |
| `composer-first-model-{empty,deepseek,other,changed}`（4） | 配置或取消保留草稿与附件，首发选中对应提供方，选择失效时不误发，丢回执只核对 |
| `composer-provider-offline` | 目录离线时可在草稿和设置中重读，保留同名模型的提供方选择 |
| `composer-provider-repair` | 401 后保存设置不自动重发，双击继续只恢复原失败轮次一次，保留后续草稿与附件 |
| `opt3-transcript-interruption-320` | 失败卡保留唯一继续操作，检查模型设置位于相邻恢复区域，结果未知时不可继续 |
| `opt3-transcript-default-live` | 终态前持久化正文替代预览，下一步仍能流式显示相同文本 |
| `transcript-interruption-320` | 两次刷新保留落盘与未知回执、可展开原记录，仅后续模型错误可继续 |
| `transcript-session-review` | 待处理离线提示、刷新后空状态、显式正文查询、虚拟时间线跳转早期页且无运行写入 |
| `transcript-history-anchor` | 10,000 条长对话的全量与分页首屏耗时、字节、游标和翻页锚点偏移不超过 8 CSS 像素 |
| `transcript-instruction-changes` | 逐步来源和工具移除在实时、重连、翻页一致，隐藏令牌并标明旧记录缺失 |
| `transcript-session-controls` | 折叠与增量尾读、文本安全、确认停止、按直属子代理 ID 追问、回执丢失后刷新对账 |
| `transcript-background-jobs` | 会话信息只列后台作业，乱序重复事件保留完成和取消，隐藏命令 |
| `transcript-git-review-320` | 提交两端选择、补丁、分页与二进制提示，推进 HEAD 后新旧进度独立；受管候选身份、手工 PR 关联、当前与过期行、空列表、缺少对象及撤权清除 |
| `transcript-default-live` | 无保存偏好时默认 detailed；运行中的过程平铺，七次调用可访问 |
| `transcript-command-summary-{live,history}-{1440,320}`（4） | 自然语言摘要与悬停提示一致；缺失、空白、非法描述使用有效标题或通用摘要；默认不显示命令和输出；键盘展开保留原始参数与输出，收起后隐藏；刷新后摘要一致 |
| `transcript-failure-recovery-320` | `ok:true` 但 `status:error`、exit 127 的命令仍显示失败；折叠摘要、分组和详情一致；收起时保留退出码，原始错误输出仅在详情显示；后续成功不能抹除失败；八次调用完整 |
| `transcript-focus-settlement` | 流式结束保留原焦点控件；整轮折叠重置子详情；历史分组标题焦点稳定；可重新打开结果 |
| `transcript-scroll-cap-320` | 实际制造超长列表；分组高度不超过 `min(400px,50vh)`；内部可滚动，最后一个工具可点击 |
| `mcp-import-selection` | 插件工作台本地拒绝带凭据的配置，预览无写入，新增保留旧连接与选择，确认后显式连接、按代选择和撤销工具 |
| `sidebar-projects-{1440,390}` | 桌面侧栏与手机导航一起展示多个项目；跨项目同名会话、历史返回、全局搜索和空项目草稿 |
| `remember-provider-model` | 区分不同提供商的同名模型；切换失败、重新打开及新草稿首条消息使用正确的模型；目录移除后的回退 |
| `trusted-stats-{1440,320,light}`、`trusted-unknown-stats-320` | 下方轮次/步数、真实 token 与缓存读数；去重、未知小计；上下文移到卡片外；明暗主题；键盘展开统计详情及焦点返回 |
| `trusted-empty-*`、`restricted-empty-*` | 不同窗口中的完整输入卡、底部统计栏和工具栏；已信任状态移入权限菜单且保留管理入口；受限警示仍在卡片上方 |
| `trusted-running-*`、`trusted-pending-*` | 运行中和审批状态保持可操作输入区 |
| `trusted-long-*`、`trusted-resize-*`、`trusted-height-only` | 长草稿、手机、宽度/高度变化后输入区不溢出 |

既有 `test:web-browser:ci` 的八组浏览器回归仍由 CI 的 `Test (ubuntu-24.04)` 执行，覆盖设置、工作区、交互、信任等页面。真实 daemon/worker 的离线 E2E 继续由 `test:web-e2e` 负责；需要端到端运行时验证可运行 `npm run test:ui:e2e`。真实 Magpie / DeepSeek 模型验证属于另行记录的在线集成证据，不作为确定性 UI 测试的数据依赖。

## 证据与失败判定

默认产物：`out/web-headless/<时间-随机ID>/`。每轮保存 `result.json`、构建资源哈希、源码 SHA/dirty、profile、锁文件、控制器/用例/fixture 指纹、平台与浏览器版本，以及 `<engine>/<suite>/result.json`、逐场景截图和失败 trace。可使用 `npx playwright show-trace /absolute/trace.zip` 排查。

只有完整且唯一的场景 ID 集合、完整且为布尔 `true` 的断言、有效截图、零页面错误、正常进程退出及确认清理同时满足时才标记 PASS。失败、缺项、跳过、取消、超时、浏览器缺失和清理不明均返回非零。单个失败后继续保存其他场景结果；不能把未执行项统计为通过。

新增场景时先在 `ui-cases.mjs` 声明稳定 ID 和行为断言，再实现浏览器操作。不得为了通过而删除失败用例、放宽断言或修改期望数。行为变化应明确说明新预期，并先证明测试能识别旧行为；布局修复可对候选外冻结的测试进行故障注入，确认断言确实失败。截图用于复核，布局由几何和交互断言判定，避免跨系统字体像素差异造成噪声。

## CI 与维护门禁

所有 PR 和 main CI 都执行 UI 检查，不按路径跳过。`Test (ubuntu-24.04)` 统一运行类型检查、UI 单元、回执负例和 CI 脚本离线测试。两个 `Headless UI` job 分别用 Linux Chromium、macOS WebKit 执行 `test:web-headless`，各自构建 Core Preview 并跑完两套全部场景。`test:ui` 仍是完整本地入口。

runner 开始执行后先写 `runner.txt`，记录源码、run、attempt 和 UTC 时间。控制器在各阶段切换时原子替换总回执，记录起止时间和单调时钟耗时，套件日志随输出写入。`RUNNING`、`NOT_RUN` 只能用于定位中断。`failureKind` 区分启动等基础设施问题、构建、断言、浏览器错误、超时、中断、子进程异常、缺失或无效回执及清理失败。每个套件单独报告，总回执给出首个失败原因。CI 核对当前环境的 `GITHUB_SHA`、`GITHUB_RUN_ID`、`GITHUB_RUN_ATTEMPT` 与 `runner.txt` 和总回执的一致性，拒绝同 SHA 的旧 attempt。按实际文件重算控制器、profile、锁文件、构建配置、资源与日志指纹，并核对干净源码、构建方式、完整两套子回执、场景、截图、退出与清理状态。浏览器清理和服务器关闭前也会保存阶段，保存失败仍须执行清理并返回非零。候选内校验用于发现不完整或矛盾的证据，最终验收须由独立审查方核对组合提交与实际运行。`always()` 按 attempt 分开上传日志、截图和失败 trace，保留 7 天。没有 runner 接管时不会生成本地证据，须核对 GitHub job 和 check-run annotations。

稳定检查名 **`UI Gate`** 同时依赖 `Test` 和 `Headless UI` 的完整矩阵；失败、跳过或取消任一依赖都会阻止通过。发布检查另明确要求两个浏览器 job 和 `UI Gate` 都属于同一源码提交、同一次 CI attempt 且成功。维护任务修改页面时也须按 `AGENTS.md` 执行完整 UI 入口，并由后续 CI 提供同一提交的证据；历史基线容器检查不因本次新增命令而改写。

仓库分支保护应将 `UI Gate` 设为必需检查。工作流和发布检查代码不能自动配置远端分支保护；本变更不修改 GitHub 规则。验收器、维护规则及发布链改动须单独审查，候选不得借新规则激活、合入或发布自身。

Linux CI 的八组生产浏览器回归与 `test:web-e2e:built` 复用同一次普通 Web 生产构建，后者还复用 `test:web` 构建的锁定版 daemon。维护容器的 `daemon-web-e2e` 和本地仍使用 `npm run test:web-e2e` 自行构建。共用入口显式绑定 `apps/tui-rs/target/debug/qi-agent`，防止已有 release 或外部 `QI_AGENT_BIN` 改变验证对象。Clippy 和构建均要求 `--locked`。

### 组合验收

CI 候选依赖 Host 提供的 `apps/web/tests/workspace-twins-e2e.test.ts`，须与 Host 和 App 候选在同一个干净组合提交上验证。缺文件应直接失败。先记录各候选 SHA、组合 SHA 与 tree，运行 `npm run test:ui`、生产构建与 `npm run test:web-browser:ci`、`npm run test:web-e2e`，再按 CI 单引擎入口核对回执。维护镜像另须对同一组合源码运行 `daemon-web-e2e`。单支或其他提交的通过记录不能替代组合验收。

生产 E2E 串行执行 `interaction-e2e.test.ts` 父项及 21 个指定子场景、`review-e2e.test.ts` 的 original、ordered display、bilingual consent 和双标签页同 ID 隔离测试，共 26 项。TAP 报告器核对测试文件、名称、父级和唯一通过，拒绝缺项、重复、错源、失败以及包括空字符串在内的跳过和待办标记。审阅测试使用临时合同、真实 daemon、离线 worker、Chromium 与回环 GitHub 模拟服务，移除授权文件后验证页面自行清除评论。真实平台需另行授权。
