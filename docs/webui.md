# 本地 WebUI

WebUI 采用与 DeepSeek Harness 相同的分层原则：浏览器只负责投影和交互，本地 Web Host
负责工作区与进程策略，每个打开的会话由一个独立 Babashka Worker 执行。TUI、JSON 和
WebUI 仍共享同一组插件、session log 与 agent runtime。

```mermaid
flowchart LR
  UI["React / Vite WebUI"] -->|"HTTP RPC"| H["Local Web Host"]
  H -->|"SSE + replay"| UI
  H -->|"stdin/stdout JSONL"| W1["Babashka Worker A"]
  H -->|"stdin/stdout JSONL"| W2["Babashka Worker B"]
  W1 --> S1["append-only session A"]
  W2 --> S2["append-only session B"]
  W1 --> R["plugins / tools / LSP / subagents"]
  W2 --> R
```

## 启动

需要 Babashka 1.13+、Node.js 22.12+。首次运行安装前端依赖：

```bash
npm install
bb web
```

默认从 `127.0.0.1:3080` 开始监听；端口已占用时会逐一尝试后续端口，直至成功或到达端口
范围上限。启动日志会打印一个只使用一次的带 token URL；首次打开后，
Host 把随机 token 换成 `HttpOnly + SameSite=Strict` Cookie，先提交仅允许固定脚本的同源落地页，
再导航到不含 token 的地址。落地页禁止缓存和 Referrer，不反射请求参数；它避免 WebKit
在跨站 HTTP 重定向链中扣留 Strict Cookie，认证和 Origin 检查保持不变。
可以显式选择首个工作区或端口：

```bash
npm run web:build
npm run web:start -- --workspace /absolute/project/path --port 3080
```

主 Agent 的单次提交默认最多执行 **256 轮**，由 `qi.plugins.runtime` 的
`:max-steps` 控制。每轮包含模型生成和可能的一批工具调用，最终答复也占一轮；
超过上限仍会返回 `Agent exceeded its step limit`，不会无限执行。仓库默认 Profile、
Standard 和 Creator 预设都使用该上限。覆盖顺序为单次运行的 `options :max-steps`、
实际加载的 EDN Profile、runtime 内置默认值 256；显式配置较小的值仍然有效。

Profile 在 Worker 启动时读取，修改后需要重启对应 Worker，刷新浏览器不会重新读取。
选择预设的会话使用 daemon 在创建时保存的配置快照，修改原预设不会自动更新旧快照；
已有会话应核对实际 `config_path`，或基于更新后的预设创建会话。外置用户 Profile 也会
继续保留自己的显式上限。

刷新或重开常驻会话会重新读取已保存的标题、标签及消息计数，并保留原预设和 worker。
指定 `stateDirectory` 的私有 Host 关闭时保留会话，等待 daemon 的实例清理回执后再移除临时
runtime；关闭期间不再接纳新请求或启动替代 daemon。旧 daemon 不支持保留能力、回执缺失、
清理失败或超时都会报告失败并保留 runtime，不能视为已安全关闭。共享 daemon 和外部监督器
仍由各自所有者管理；用户显式停止或归档的会话不会因为 Host 重启而复活。

需要 Computer use 时，新建会话并选择「电脑操作」，确认项目信任与图像模型后，在
「设置 → 工具 → 电脑操作」中连接 LCU。此模式专用于桌面任务，默认使用现有 ChatGPT
登录，也支持 OpenAI API 和设置中配置的模型；不包含标准模式的 Shell、文件编辑和子代理工具。
打开会话不会启动 LCU，连接后才注册桌面工具，访问应用仍需单独批准。
LCU 必须安装在 Worker 所在的本机，已有会话不会自动切换配置。详见 [LCU 接入](lcu.md)。

WebUI 支持：

- 工作区白名单的添加、移除和切换；
- 新项目在开始任务前询问信任；可选择信任、保持受限或取消，取消时保留输入草稿；
- 会话目录、创建、恢复、首轮自动命名、手动重命名、清理与压缩；
- 持久消息、通用工具卡、实时输出、steer、follow-up 和 abort；
- provider 切换、远程审批、subagent 任务与运行时插件/工具清单；
- 与 DeepSeek Harness 对齐的“设置 → 模型”：添加预设或自定义提供方、编辑 API 地址与协议、
  管理模型目录、从兼容端点获取模型，并在保存后即时刷新已打开会话的模型选择器；
- 桌面三栏布局、移动抽屉、键盘焦点、`prefers-reduced-motion`；
- SSE 自动重连与 Host 内事件补发，重启后由 session snapshot 重新投影。

“设置 → 通用设置”提供当前浏览器的中文 / English、代码工作视图、快捷键、繁忙时发送方式与字体偏好。
字体展开项区分界面/会话、代码/参数、命令输出，可填写本机已安装字体列表；不下载远程字体。
代码字号范围 10–16，命令输出字号 10–20。关闭代码视图会隐藏轨迹与本轮变更页签，仍可读取工作区文件。
这些偏好保存于浏览器 `qi-agent.web-preferences.v1`，写入失败会提示；不会改变 Host 默认权限或预设能力。
英语只翻译界面自有文案，用户、模型、文件和后端错误内容保持原文。

繁忙时默认为排队发送，可切为插话。Enter 与发送按钮使用该偏好，Ctrl/Cmd+Enter 使用另一方式；
空闲时均正常发送，Shift+Enter 换行，输入法组合中不触发。停止、待审批与未知结果的原有拦截继续有效。

已接纳的排队或插话内容显示等待状态；运行取消、失败或工具终止后，未发送的文字与附件仍可查看、复制和下载，刷新也会恢复。
只有明确记录为 `queue/discarded` 的本会话消息提供“恢复到草稿”。恢复按排队 ID 区分同文消息，不提交、不重新上传附件；
通过工作区下载接口只读核对原附件，缺失、损坏或归属不符时列出名称并整条阻断。已有文字或附件须确认替换。
核对期间编辑草稿、切换会话、清空或收到消费回执会阻止迟到的恢复覆盖输入。未编辑的恢复内容不会带到另一会话。
实际接收后以正式用户消息接替等待项。进程中断后缺少接收或丢弃确认的内容显示“发送状态未确认”，不会自动重发；清空会话会同时隐藏这些旧内容。

空闲、已信任且没有待审批或待核对操作时，同一代际明确丢弃的 follow-up 可点“原样重送”。确认后原样核验正文和附件，启动一个新运行，保留当前草稿。插话和发送状态未确认的消息没有此入口。要改内容请先恢复到草稿，编辑后按普通新消息发送。
原排队记录会显示重送接纳的运行 ID，运行结果另看该轮终态。响应丢失时用“核对结果”读取持久记录。只有预留记录时可刷新核对，无法证明接纳时不能重试，也不会自动重放。协议与中断边界见 [运行时完整性](runtime-integrity.md#confirmed-resend-of-discarded-follow-ups)。

快捷键速查提供搜索、11项实际导航操作和固定输入/菜单/审批按钮操作说明。Ctrl/Cmd+/ 打开速查；
Alt/Option+Shift 加 N/B/S/I/F 分别对应新会话、侧边栏、设置、输入框和文件面板，K/O/D/J/T 对应会话搜索、
添加工作区、会话信息、对话和轨迹。旧自定义绑定优先于升级新增的默认值，冲突的新默认值保持未绑定。
逐项编辑在松键后保存，Tab 移动焦点、Esc 逐层取消；冲突和常用浏览器/原生编辑组合不可绑定。
保存失败保留原绑定和草稿，已知旧版本须复核后再保存；恢复全部默认需要确认。
快捷键保存合并最新已持久化的其他偏好，普通偏好写入保留最新快捷键；localStorage不是跨页原子事务。
设置中只有速查快捷键可用，其他模态窗口/菜单内不执行全局导航快捷键。目录不包含侧栏终端、浏览器或全局批准操作。
相对文件链接经当前工作区既有授权接口在文件侧栏预览，也可选择新标签页；浏览器按文件类型预览或下载。
Markdown文件中的相对链接以该文件目录为基准，越过工作区根目录的路径不生成链接；隐藏、敏感、符号链接等仍由Host拒绝。
HTTP(S)、协议相对网页、邮件和电话链接保持原浏览器行为，不提供内嵌远程浏览器或放宽CSP。
插件/工具分区支持名称与描述搜索、计数及空态；“管理插件”打开当前会话现有插件工作台，沿用其权限与审批。

## Worker 协议

`qi.plugins.remote-registry` 提供可逆、JSON Schema 校验的 `:remote/registry`。其他插件
注册声明式方法，`qi.protocol` 只负责 JSONL 传输与旧 RPC 方法兼容，不再集中维护所有
业务分支。默认远程方法包括：

```text
remote.methods
session.snapshot / session.events / session.rename / session.clear
session.compact / session.tree / session.fork（仅 Host 可指定目标）
turn.submit / turn.steer / turn.follow-up / turn.abort / turn.state
interaction.list / interaction.resolve
trust.status
model.list / model.select
command.list / command.execute
runtime.status / subagent.status
```

`session.snapshot` 返回完整的 durable event 投影起点。每条新 session event 带单调递增的
`seq`；`session.events {after}` 可按游标补取。Worker 推送统一 event envelope：

```json
{
  "version": 1,
  "type": "event",
  "session_id": "...",
  "seq": 42,
  "event_id": "...",
  "run_id": "...",
  "event": "tool/result",
  "durable": true,
  "at": "2026-08-18T12:00:00Z",
  "data": {}
}
```

`turn.submit` 立即返回 `request_id`，最终结果以 `remote/run-result` live event 返回，因此
Host 的 HTTP 请求不需要占用到模型运行结束。

## 审批与安全边界

RPC mode 会在 approval 插件前自动插入 `qi.plugins.remote-interaction`。当策略要求审批时，
Worker 发出 `interaction/request`，阻塞的只是工具 future；浏览器通过
`interaction.resolve` 返回 allow、allow-session 或 deny。超时、Worker 退出或最后一个
SSE 客户端断开都会默认 deny。最终 policy decision 仍作为 `approval/decision` 写入 session。

添加项目或首次打开尚未选择的项目会话时，Web 会读取 Worker 的 `trust.status`，展示实际
项目路径和信任影响。已有信任及父目录信任会沿用；选择保持受限后不反复弹窗。
信任通过 `/trust allow|deny` 保存并读取校验，保存失败不会提交任务。信任状态与访问权限
分别生效，信任项目不会自动绕过工具审批。取消弹窗不会发送消息或执行输入中的命令。
输入区上方持续显示已信任或受限状态；“管理项目信任”也可从设置进入，返回设置时恢复
入口焦点。管理操作不发送草稿。弹窗展示父目录继承来源及本机持久化范围；“撤销信任”
使用现有 `/trust deny` 为当前目录写入受限选择，不删除父目录设置、不撤回已执行操作。
固定 `:trusted` profile 只能查看；缺少信任服务时明确显示未提供此能力。
保存前重新核对路径和状态，外部变化需重新审阅；结果丢失先核对原 `command_id`，不以
新编号重放。已完成旧选择之后的外部撤销不能被“核对”覆盖，晚到旧回执也不能清除新编号。

操作审批嵌在输入区，打开工作台时显示在工作台底部；上文和计划内容仍可阅读。
审批期间可编辑草稿，但 Enter 和引导不会提交新任务；失败信息留在审批卡片内，允许重试。
审批卡片内也可停止运行；停止会同时取消等待中的交互，包括没有模型任务的命令审批。
界面等待停止请求返回及真实运行状态结束，失败时保留状态并提供重试；响应丢失时可核对
原操作结果。输入框将附件、文件、计划等入口
集中到“+”菜单，保留访问权限、模型、上下文和发送/停止控件，支持中文输入法与键盘导航。
新会话将工作区、Agent 模式、输入框和快捷开始放在同一个任务区；会话标题、对话/轨迹
切换及详情入口共用一行，正文与输入框保持同宽。手机导航独立于桌面的侧栏收起状态。
左侧栏按项目同时列出所有已添加的工作区及其会话。点击会话可直接进入所属项目，点击项目行的加号可在该项目起草新会话。侧栏搜索覆盖所有项目的会话。
会话输入框按当前窗口的可用高度增长，先为信任提示、审批、工具栏和底部状态条留位；
长草稿超出可用高度时在输入框内滚动。只缩小窗口高度或展开运行详情，也会重新计算，空输入不因占位文字出现滚动条。
同一步的工具调用默认收成类别与数量摘要，展开后可逐项查看参数、结果、截图和插件输出。
失败提示在收起时仍可见，停止后缺少结果的调用显示“结果未确认”。
输入框的模型按钮和菜单都显示“提供商 / 模型”。浏览器记住上次手动选择的组合，开始新对话时从当前可用目录恢复。
如果提供商或模型已移除，则使用当前会话的默认选择。打开或刷新已有会话时保留该会话自己的模型。
模型超过四个时提供搜索；菜单支持方向键、Home/End、Escape 和焦点返回，并按视口自动定位。
本轮对照依据与取舍见 [Harness UI 对照](webui-harness-comparison.md)。

Host 的边界：

- 默认仅绑定回环地址；所有 API 与静态资源（健康检查除外）都要求随机 bearer token；
- 非 GET 请求校验 `Origin`，响应启用 CSP、`nosniff`、同源 opener 与禁止 frame；
- 浏览器只能打开 allowlist 中经过 `realpath` 解析的工作区，会话路径完全由 Host 生成；
- 远程命令拒绝带任意目标路径的 `/fork`，运行时状态不会返回 context 正文或认证信息；
- session JSONL、工作区清单和凭据都不会打包进前端产物。
- Web Host 与 worker 读取 `providers.json` 时拒绝符号链接、非当前用户所有或组/其他用户可访问的文件，
  不会通过改权限掩盖已有的不安全设置。模型 API 密钥只写入本机 Web Host 状态目录，文件权限为 `0600`；
  列表和保存响应只返回“是否已配置”，不会把密钥回传给浏览器。
- ChatGPT 订阅的模型目录在 Host 启动时通过当前 Codex 登录查询，也可在「设置 → 模型 → ChatGPT 订阅 → 刷新登录状态」刷新。
  目录来自官方 Codex `/models?client_version=0.163.0` 协议，按服务端优先级显示 `visibility=list` 的模型，
  同步名称、上下文容量、默认与可选推理强度，不以 API-key 可用标记过滤订阅模型。`ultra` 属于 Codex 团队模式，
  不作为单次推理 effort 暴露。该协议版本用于兼容查询，不固定模型 ID。
  刷新成功后保存并重载已打开的 Web 会话；已选模型仍可用时保留选择，不受支持的推理强度回退到新默认值。
  同账号刷新失败保留最近有效目录并显示错误；登录账号变化则清除旧目录，运行中的旧 worker 也拒绝用新账号发送旧目录模型。
  订阅目录仅供查看，不能通过编辑表单伪造模型或替换认证。认证请求固定官方地址、拒绝重定向，错误不包含响应正文或凭据。
- OpenAI API 与 ChatGPT 订阅是两个独立提供方。前者使用 `OPENAI_API_KEY` 或 Web
  保存的 API Key；环境变量引用仅允许 `OPENAI_API_KEY`、`DEEPSEEK_API_KEY`、`ANTHROPIC_API_KEY`，
  分别绑定固定的官方地址和协议，编辑地址或发现模型时同样校验。自定义端点使用显式保存/输入的 key；
  Responses 注册与请求入口默认都只接受官方地址，Web 用 `:allow-custom-endpoint true` 与
  `:credential-source :settings` 显式启用自定义 key，禁止回退读取宿主环境。后者自动检查 `$CODEX_HOME/auth.json`（默认 `~/.codex/auth.json`）的
  本地 Codex 登录状态。Web 只返回状态和文件路径，不返回 access token、account id 或
  refresh token；过期、格式无效及权限过宽会分别显示为不可用状态。
- `/health/live` 只检查进程存活；`/health/ready` 还会检查静态产物、运行配置、daemon
  二进制和工作区可访问性。

Web Host 是本机单用户边界，不是公网多租户服务。非回环地址默认会被拒绝；只有在已配置
认证和 TLS 的反向代理后，才可显式传入 `--unsafe-allow-network --host ADDRESS`。该开关不把
Web Host 变成多租户服务。

## 测试

文件与变更面板提供会话级结果详略（简洁 / 自动 / 详细）。设置作为
`session/preferences` 事件保存，刷新、worker 恢复和清空对话后仍属于同一会话；
从下一次模型请求起生效，不中断已经发出的请求。保存失败保留已确认设置并允许重试。
`session.preferences` 读取当前偏好，`session.preferences.set {response_detail}` 设置它。

本轮变更默认先展示变更、验收、下一步三行摘要。详细模式展开所有差异，自动模式在
部分捕获时展开第一项与范围说明；简洁模式也始终保留部分记录提示。普通 Web 文件
快照尚无独立验收回执接入，因此摘要明确显示未关联本轮文件指纹的独立验收记录，
不会以运行完成、工具成功或某个历史 CI 结果代替本轮验收。

```bash
npm test
npm run web:build
npm run test:web-browser:ci
npm run test:web-e2e
```

`bb test` 覆盖游标、远程 registry 与异步 interaction；Node 端到端测试会在临时工作区启动
真实 Babashka Worker，验证鉴权、Origin、会话创建和 RPC。前端另经过 TypeScript 检查、
Vite production build，以及桌面和 375px 视口的实际浏览器检查。

`test:web-e2e` 使用生产前端、真实 Web Host、隔离的 Rust daemon 和 Babashka Worker，
模型由确定性的离线 fixture 提供，不调用付费模型，也不复用本机已有 daemon 或用户配置。
覆盖项目信任提示、保存失败、取消后草稿、信任继承、受限模式、中断审批、停止失败重试、
重复点击、停止途中原任务自行结束、响应丢失核对、刷新恢复、输入法、菜单焦点和
320–1440px 布局，并核对真实文件写入结果。
浏览器回归另覆盖审批期间阅读上下文、草稿保留、审批失败重试、工具摘要与逐项展开、
未确认结果、模型搜索空态、键盘选择与焦点恢复。
首次运行需 `npx playwright install chromium`；可通过 `QI_AGENT_E2E_ARTIFACTS` 指定截图目录。

### 无头 UI 自动化

沿用锁定版本的 Playwright，不需要启动可见浏览器。首次准备依赖和浏览器后，一条命令运行真实 Host 的离线 E2E，再检查 Core Preview 输入区：

```bash
npm ci
npx playwright install --with-deps chromium webkit
npm run test:ui:e2e
```

完整入口还需要现有 E2E 的 Rust 和 Babashka。页面改动必须通过独立入口 `npm run test:ui`，仅需 Node 与浏览器；包含类型、UI 单元、回执检查及 Chromium、WebKit 各 49 个场景。完整用例与门禁约定见 [独立 UI 回归](ui-tests.md)。只运行浏览器部分可用 `npm run test:web-headless`。
它构建独立的生产 Core Preview 资源，不覆盖 `apps/web/dist`。顶部提示条来自真实编译常量，不能用普通 Web 构建或注入 CSS 代替。
场景覆盖信任/受限提示、待审批、运行中、360×480 最小窗口、长草稿、窄屏、缩窗、只缩高度和展开运行详情；断言检查完整输入卡、底部状态条、工具栏按钮、输入内部滚动和页面横向溢出。

```bash
# 单个引擎，或把证据写入指定父目录（每轮创建新子目录）
npm run test:web-headless -- --browser webkit --artifacts /absolute/ui-evidence
# 直接检查已交付 macOS 包里的生产资源，不重新构建
npm run test:web-headless -- --ui-root '/absolute/qi-agent Preview.app/Contents/Resources/runtime/apps/web/dist'
```

每轮默认写入 `out/web-headless/<独立运行目录>/`，包含总结果、引擎版本、源码与控制器指纹、实际 UI 资源哈希、每场景断言/几何 JSON/截图、原始日志和失败场景的 Playwright trace。
失败、缺少场景/截图、浏览器未安装、资源缺失或超时均返回非零；无自动重试。可用 `npx playwright show-trace /absolute/failed-trace.zip` 查看失败步骤。
默认每引擎、每套件的场景执行限时 180 秒，`--timeout-ms` 仅允许在 1–180 秒之间设置；另有浏览器启动 30 秒和有界退出清理时间。`--source-root` 供冻结在候选外的已审查测试控制器指向被测仓库。

CI 在 Linux Chromium 和 macOS WebKit 自动执行该专项，并通过 `always()` 上传证据，保留 7 天。现有 Chromium 八组回归与真实 Host E2E 继续运行；聚合检查 `UI Gate` 要求两种浏览器及既有集成检查全部成功。
专项使用真实浏览器和生产 DOM，但 API 为隔离 fixture；它不替代真实 Host 测试，也不证明 WKWebView 原生启动、真实模型或 LCU 桌面操作。


### 工作步骤与过程分组

设置 → 通用设置 → 工作步骤展示只控制展示，不改变模型请求、权限或会话事件。
2026-11-14 按 DeepSeek Harness `dsh-v0.2.2-rc.3`（`38a6a5c`）的
`conversation-nodes/README.md`、`process-activity.ts`、`ChatGroupSeat`、`ToolRow` 对齐：

- Web 缺少有效偏好时默认“详细”，已有偏好保留。简洁、标准、详细、完全展开共用跨模型步骤的过程分组；
  助手正文、用户消息、拒绝和异常终态是分组边界。
- 简洁与标准显示可展开的组头。完成后按真实调用频率排序，同频按出现顺序，最多显示三类；
  标准运行时显示当前工具和任务参数摘要，避免倾倒代码或任意 JSON。运行标题最少保留 150ms，完成立即更新。
- 详细模式运行时直接显示过程行，历史过程保留组头；完全展开始终显示过程行。
  “下次有新消息时”保留最新交互的运行期展示。工具和思考正文仍需各自展开。
- 工具行默认 24px、过程间隔 4px，跟随字体设置；触摸设备加大目标。手动打开的过程组限制到 `min(400px,50vh)`，
  有方向渐隐和滚动边界传递；详细运行期与完全展开没有组级高度限制。
- “收起后保留的回复”默认全部回复，可选仅最终回答。失败、取消和结果未知不做整轮自动折叠；
  失败与未确认摘要、真实验收状态保持可见。成功执行仍不代表验收通过。
- 已完成思考在标准、详细、完全展开中显示首行预览；原始工具参数、结果、插件结果和图片仍可展开核对。
  布局切换保留手动选择，整轮主动收起才重置内部展开；运行结束不能卸载持有焦点的工具控件。
- 命令的结构化 `status:error` 或非零 `details.exit-code` 即使同时具有 `ok:true`，也显示失败；
  `ok` 仅表示工具调用传输完成。恢复后的成功调用不抹去先前失败，stderr 文案本身不会被猜测为失败。
- 工具行和悬停提示优先显示有效的 `description`，其次是 `title`；空白和非字符串不作摘要。
  Bash schema 提示模型提供用户语言的目的描述，字段为兼容已有调用保持可选，只作显示元数据，
  不进入命令执行或审批目标。旧命令缺少描述时显示“执行 Shell 命令”，不推断命令意图。
  原始参数、命令和 stdout/stderr 在展开详情后查看；收起时保留失败状态和结构化退出码。
  这一展示方式对应 Harness `tool-bash` 的描述字段和 `ToolRow` 的命令摘要逻辑。

空文本块不占消息行，流式思考与正文进入同一分组模型；工具、重试、压缩与空闲阶段不显示残留流式消息。
运行终态为 `uncertain` 时，对话内“中断核对”按会话、运行、步骤、助手事件和调用 ID 关联持久回执。
可逐项展开原记录；落盘只说明有结果记录，不能证明外部操作成功。缺少证据、归属冲突和合成的未知回执均需人工核对；
只有运行时明确证明未派发的修复记录才显示“未派发”。核对卡不发起工具调用或重试。

最新运行因模型请求失败或输出上限结束时，可点击“继续生成”，继续原始对话并保留输入区草稿与附件。
继续请求具有独立记录，服务端再次核对原失败编号；过期、已取消、结果不确定和工具策略/预算终止不可继续。
响应丢失时沿用“核对结果”，不会自动重发；继续回执不显示为普通用户消息。
对话内“本轮指令”可按需展开该轮初始系统提示快照，标明历史时点且限制显示长度；不代表全部消息、附件或当前动态上下文。
最新功能范围、模型更新与尚未对齐项见 [2026-11-13 DeepSeek 对齐记录](deepseek-alignment-20261113.md)。


### 输入框上下方的统计与提示

输入框下方沿用 Harness `InputBar` dock / `StatsPills` 的紧凑横排：轮次与步数、会话用量与缓存命中、上下文百分比，点击可查看明细。
统计来自本会话的 durable `usage/request`，按 session/request 身份去重，已结束请求不会被重放的 started 覆盖；不重复叠加 run 汇总和 child 索引。
失败请求的已知用量保留，缺失用量标明已知小计；没有缓存字段时不伪造命中率，没有上下文读数时显示未知，模型容量不能被当作 0% 已用量。
现有事件缺少可靠的首 token / decode 时间，因此不显示 Harness 的 tok/s 读数；请求耗时和工具累计耗时在运行统计详情中查看。
上下文控件移出发送工具栏，运行/待审批/停止期间暂时隐藏；统计栏预留最小高度，避免数据到达时输入框跳动。
已信任项目的常驻提示收进访问权限菜单，仍可管理或撤销信任；受限警示与审批仍常驻，权限与命令执行语义不变。

### 可选的历史分页与完整回放

- 原有 `session.snapshot {}` 和 `session.events {after: 0}` 仍返回完整日志，包含清空前事件。旧客户端不传分页参数。通过 `remote.methods` 的参数 schema 探测 `limit`。Web 的 open / fork 以 `X-Qi-History: 1` 选择分页，SSE 用 `?history=1`。冷启动的 `agent.attach` 传 `history_limit: 200`，暖启动及断流重置使用 `session.snapshot {limit: 200}`。未提供 `history` 的完整快照直接回放。
- 中断核对按会话、运行、步、助手事件和调用 ID 关联。分页边界只保留声明、调用、开始、回执与交付的定位字段和判定状态所需的标记。展开「查看原记录」时按先前的事件序号请求 `session.events {generation, before: seq + 1, limit: 1}`，逐条验证代际、会话、ID 和序号。查询失败不会把摘要当原记录展示。
- 重送响应丢失后，`session.snapshot {limit: 1, resend_lookup: identity}` 只核查指定原代的接纳证据及其后的第一条清空或分叉边界。`resend_audit` 最多返回三条匹配事实，第三条即表示不唯一。同代缺证据继续阻断重试。确认换代后将旧命令编号、原队列身份、边界和可证实的运行 ID 留在本标签的历史核对记录中，不复制正文和附件。旧接纳不代表执行成功，也不再占用新代发送入口。
- `history.head` 是此次读取的持久化序号上界。守护进程 `cursor` 和 SSE Last-Event-ID 属于各自的传输流，不能替代它。向前请求 `session.events {before, generation, limit}`，从上次 `history` 原样取前两项。before 为排他上界，limit 为 1–200，默认 200。返回升序事件和新的 history，more 为 false 即结束。after 不能混用。generation 是最近一次 session/clear 的 seq，初始为 0。清空后旧游标报错，Web 丢弃迟到的旧页。回放文件审计及运行时恢复继续使用全量接口。
- history.origin 标识最近一次 clear 或 fork 的事件 ID 和序号，用于核对重送代际。加载原始添加与丢弃记录前不开放重送。jobs 可保留后台作业的展示描述，缺少当前管理器记录和终态时显示未知。history 描述首条返回记录**之前**的边界。totals 是累计轮次、步数、调用数和工具毫秒数。runs、jobs、queues、calls 仅保留跨边界所需的标识和事实，不携带命令、消息、工具参数、结果正文或指令。工具按会话、run-id、step、call-id 关联，保留 assistant-event-id、开始标记、result 的状态与 execution-state、delivery 的 source-result-event-id。消息已恢复与工具执行结果分别记录。明确的 unknown 仍需核对，缺少记录不能证明执行过或未执行。作业与排队条目依赖明确的完成、消费或丢弃记录。边界只用于显示，翻页时替换，不进入事件 ID、统计或执行路径。请求用量在未载入全部历史时标注范围。
- 每步 `context/changes` 记录步号、实际渲染的来源类别与 SHA-256 前 24 个十六进制字符、变化类别及工具名增删。首步以空集合为基线。每次重试重新读取工具注册表，按请求中间件与上下文检查后的工具定义计算 tools 摘要。同名工具修改描述或参数会更新摘要，单独更换审批代际不会。同一步重试时，如摘要有变化则追加一条差异，按事件序号回放。每方向最多 16 个安全名称，每个最多 64 个 ASCII 字符，省略时 truncated 为真。此记录不保存指令正文、路径、工具描述或参数。既有首步 `context/snapshot` 仍保留当时原文，旧快照展开时提示缺少逐步记录。
「会话信息 → 后台作业」按会话和 job-id 汇总显式后台 Shell 作业。作业描述仅作展示，旧事件按 source-call-id 关联调用描述，否则显示短 ID。前台命令和子代理不进入此表。session.snapshot 的 background_jobs 只提供当前管理器保留的 ID、状态、描述及调用 ID。完成事件优先于迟到的开始事件；断线或恢复后没有管理器记录也没有终态回执的作业显示未知。完成不代表验收通过。

### 轮次分支和精简记录

在已完成轮次的「轮次操作」中选择「从这里分支」。紧凑视图需要先展开工作步骤。确认后新会话包含该轮结束前的对话和已生效的摘要。仍使用同一工作树，**不会回滚文件**。父子会话可独立继续。活动审批、未发消息、作业和自动化不会一起转移。没有持久化终点时不显示操作。旧页面被清空、记录不完整或运行结果被更正时，请刷新后重新选择。

`POST /api/sessions/:id/fork` 接受可选的 `name` 和 `at: {session_id, generation, seq, id}`。generation 使用 history 的清空代际，seq 和 id 均来自同一条持久化 agent/run/end，包含该事件。省略 at 保留原有尾部分支。Web Host 选择目标路径并传入 session.fork。源日志锁内重新核实定位信息，子日志 session/fork 保存 parent_session_id、parent_boundary 和指向原终点的 parent_id。子日志过滤控制事件后重新连续编号，后续定位使用子会话自己的分页数据。

自动精简触发后，先展开该轮工作步骤和工具分组，再展开「模型上下文已精简 · 查看工具原文」。结果编号旁为省略的 UTF-16 半开区间。原文在较早页面时可继续加载，找不到记录时明确提示缺失。原始日志和工具详情保留完整结果。空闲时上下文估算仍按精简前的历史计算。

### 跨会话待处理与正文搜索

搜索和分支沿当前事件的 parent_id 回溯，仅保留本代可见祖先。普通压缩保留原文定位，checkout 切换后旧定位失效，旁支不参与搜索或复制。缺少父字段的旧线性日志按原顺序处理。指定轮次还须核对会话、运行和唯一终态。清空后没有本代开始记录的迟到终态不能恢复待处理项。checkout 到助手消息时，仍按本代、会话和路径内的运行开始记录核对完成回执，旁支正文不会出现。再次从继承轮次分支仅补入必要的中间归属标记，不复制其后对话。单份日志的祖先或归属链异常时排除整份日志，返回 incomplete 并在界面提示，授权失效仍拒绝查询。

展开侧栏，在项目列表顶部选择「待处理」或「正文搜索」。两者只查询当前工作区，再次点击收起。侧栏的会话名称和标签搜索覆盖所有已添加的工作区。

- 「待处理」只在展开时查询，约每五秒刷新，也可手动刷新。在线审批打开现有确认面板，执行中的运行打开当前会话。缺少终态且无法确认在线的运行显示离线，打开后由正常恢复流程生成中断回执。失败和结果不确定的回执可直接定位。缺少可验证标识的旧记录标未知。已完成和明确取消的运行不进入列表。没有批量继续、自动重试或代用户审批。
- 「正文搜索」输入不超过 128 个字符的短语，回车或点「查找」。按最近更新的会话、同一会话中从新到旧的事件返回，每页 20 条。仅匹配用户与助手的字符串正文和 text 块，不搜索推理、系统指令、工具调用、工具结果、附件或压缩摘要。分支包含实际复制进当前历史的消息，清空之前的消息不可检索。结果只留在当前面板，目录变化或撤权后需重新查询。
- Web Host 的 `POST /api/session-review` 接收 `{workspaceId, query?, offset?}`。省略 query 查询待处理。返回 `{items, next, disconnected}`，next 是下一页偏移，目录变化可能改变次序。每项以 workspaceId、sessionId、generation、origin、seq、eventId 定位，runId 标识运行。查询只扫描授权目录内当前 JSONL，不建立持久正文索引，不打开会话。大目录查询时间随读取量增长。
- 选择结果后才按工作区限定 open 和 session.events。Web 验证会话、清空代际、分支来源、连续页和事件身份，按需每次向前加载 200 条，展开折叠并定位虚拟列表。记录已变化、已归档或失去访问权限时请刷新列表。不会将搜索词作为模型输入。
展开「会话信息」时，Web 用只读 `job.list` 获取本会话当前管理器标识及可见作业。历史记录、断线及已清空的作业不能单独授权操作。点「查看输出」使用 `job.output {manager_id, job_id, offset?}`，首次取末尾，随后手动刷新按 UTF-16 字符游标继续，每次最多 8192 字符，页面保留最近 16384 字符，标出省略和保留区缺口。输出只按文本展示。确认停止后，控制客户端发送 `job.stop {manager_id, job_id, confirmed: true}`，审计记录为 `job/stop-requested`。以 `job/completed` 为终态依据。作业接口不接收 PID。

[直属子代理追问](subagent-plugin.md#web-追问与恢复)可从标题或会话信息打开。[MCP 预览与增量添加](mcp-and-web.md#import-a-codex-http-fragment-in-web)位于插件工作台。
