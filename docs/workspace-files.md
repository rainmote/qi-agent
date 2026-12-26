# 文件、附件与引用

Web 输入框现在提供「添加附件」「文件与变更」和「引用文件 / 会话」。文件面板延续现有界面，可在窄屏查看、搜索路径、预览与下载。它是只读文件查看器，不是代码编辑器或 Office 编辑器。

## 附件

每条消息最多 8 个附件，每个 1 字节至 8 MiB。上传使用单独的 12 MiB 请求限额，其余 HTTP JSON 请求仍限 1,000,000 字节。附件保存到受保护的独立目录，使用随机 ID 创建，不能覆盖工作区用户文件。新启动的 worker 收到同一 `QI_AGENT_ATTACHMENT_DIR`；有显式 Web stateDirectory 时使用其 attachments 子目录，默认使用环境指定位置或 qi 用户目录下的 attachments。

会话日志只持久化文件 ID、名称、MIME、大小和工作区标识。服务端在消息入队前与每次实际模型请求前检查工作区绑定和文件摘要；原始图片仅在最终请求边界转换，不写入会话日志。支持 PNG/JPEG/GIF/WebP 原图输入和不超过 256 KiB 的文本/JSON。PDF、Office 及其他二进制保留原件，模型会收到「未提取正文」说明，不能据此声称已读正文。实际图片理解仍取决于所选模型能力。

确定失败恢复文字与附件；未知提交保留原操作编号和附件 ID，通过「核对结果」查询，不会自动重复发送。刷新后确认失败也恢复可编辑内容。

## 预览和引用

文件操作只在已授权工作区内进行。绝对路径、上级路径、符号链接、被替换为链接的根目录，以及隐藏、敏感和构建目录被拒绝。读取使用有界文件描述符、NOFOLLOW 和读取后的身份复核。该机制不宣称防御同一用户恶意持续重命名目录的全部竞争条件。

- 文本与代码最多预览 256 KiB；Markdown 支持排版与源文，远程图片不会自动加载。
- 栅格图片和 PDF 最多 8 MiB；PDF 依赖浏览器预览能力，可下载后打开。
- HTML 在空权限 sandbox 内静态显示，附加 CSP 禁脚本、网络和表单，不获得宿主页面权限。
- Office 显示明确的不支持转换说明并提供原件下载。
- 文件搜索是有界路径搜索，单目录最多 500 项，遍历最多 10,000 项，返回最多 100 项；不是全文语义索引。

输入 `@file:` 或 `@session:` 可查询当前工作区引用。每条消息最多 4 个引用。选中的文件经同样路径校验后取得实际文本；选中的会话从已验证的目录项读取最多 1 MiB 历史尾部，并引用最近最多 20,000 字符的用户/助手文字。该读取不会启动或恢复代理，也不会取得会话控制权。附件和工具二进制不会被放入历史摘录。最终引用文本限 240 KiB JSON，为附件元信息保留空间；整个 typed 消息限 256 KiB JSON。

引用会在创建操作记录前解析并固定，因此使用原编号重试时不会悄悄换成后来修改的文件内容。输出包含来源标记；引用内容属于用户选取的数据，不是额外系统指令。

## 每轮变更

目前范围是 **Web Host 接受的 `turn.submit`**：开始前保存 before，使用后台接纳响应返回的 request ID 关联真实 `remote/run-result`，完成后保存 after 与新增/修改/删除清单。请求编号和会话共同生成快照身份，避免两个会话复用操作编号时串记录。`steer`、排队 follow-up、ACP、TUI 或独立外部写入不各自建立一份 Web 快照；同一时间窗口的外部修改可能被计入，界面会说明。

最多对比 200 个文本文件、总计 4 MiB，单文件 256 KiB；忽略 `.git`、隐藏/敏感文件、构建目录与 Git 忽略文件。中断、读取限额、无法完整遍历和启动恢复标记为部分记录。启动时最多恢复 32 份未完成快照，截止到恢复时，明确提示代理可能仍运行。diff 为有界文本 before/after 比较，不提供 Git worktree 管理或任意文件回滚。

## 独立验收回执

### 显式 coding-candidate 准入

宿主可用 `--candidate-config /absolute/host-config.json` 启用候选 API。未配置时不会自动创建候选。
配置必须由操作人预选干净的外部可信控制器提交、私有状态目录，以及每个原始 workspace_id 对应的冻结任务合同：

```json
{"schema_version":1,"controller_path":"/absolute/reviewed-controller","controller_sha":"EXACT_REVIEWED_SHA",
 "directory":"/absolute/private/coding-state","contracts":{"WORKSPACE_ID":"/absolute/frozen-task.json"}}
```

这是已有维护合同的交互入口，不是从浏览器上传策略、profile、验收器或镜像的入口。候选不能修改保存的可信
控制器；新增入口代码及配置需独立审查后使用。配置不是启用授权，当前实现不会自动安装或激活它。

认证后的 `POST /api/candidates/begin` 接收 `base_sha/workspace_id/command_id`，基线必须匹配宿主合同。
返回 `candidate_id/cwd/candidate_workspace_id/lease_owner/status`。独立 detached worktree 只包含该提交；
`original_dirty=true` 明确表示原目录未提交内容未包含，原目录保持原样。候选作为独立工作区注册，可在其中
创建普通 Web 会话。原 daemon 的 workspace-write lease 继续保证原生 root 写入互斥；Web 另绑定首个 writer
session，后续会话不能接管同一候选。直接从其他工具运行的写入仍受原权限/隔离边界约束，worktree 本身不是 OS 沙箱。

相同操作编号与合同返回同一候选；改变参数、合同或控制器时拒绝复用。两个控制器竞争同一原工作区时，只有
一个拥有候选。prepare 前先保存意图，响应丢失或中断不重复创建工作树：通过 `GET /api/candidates/ID/status`
查看，再显式 `POST /api/candidates/ID/reconcile` 核对原控制器材料。reconcile 仅在确认本机原操作 PID 已死亡时
恢复外层文件锁，不按超时抢占；原维护控制器的未知状态仍需按其恢复规则处理。

`POST /api/candidates/ID/close` 只在 daemon 已确认没有 resident writer 时取消任务并释放候选所有权；失联、
未知 residency 或仍存活 writer 均保留所有权。先通过现有 agent.stop 停止写入并对账。关闭不删除候选或原始
文件；旧候选不能因新候选出现而重新获得 Web 写权限。验收另走可信 verifier，准入成功不表示验收通过。

普通 Web 编码可以使用维护合同已准备的独立候选工作区。daemon 的 workspace-write lease 保持一个 root
写入者；停止该 worker 后，由候选外、固定提交的可信维护控制器执行 `verify`。它已有基线、有效 red、
只读源码副本、独立验收器、容器限额和完整源码快照绑定。Web 不执行测试命令，也不以 `remote/run-result`
或会话文字作为验收。任意普通目录仍须先准备合同候选；这里没有自动创建工作区或自动触发验收。

新回执导出器只读取已存在的 `review_ready`。提供原可信控制器路径与精确 SHA；导出器校验其 checkout
干净、任务材料/日志完整、所有必需检查通过，以及当前候选完整文件集合、原始字节和可执行位仍匹配已验收
Git tree。中断、skip、取消、超时或未知执行证据不能导出 PASS。回执按工作区绝对路径与本轮 `turnId`
绑定；重复身份拒绝覆盖，未知写入结果先核对已有文件。

```sh
node maintenance/export-web-receipt.mjs --state /absolute/private/state --id TASK_ID \
  --controller /absolute/reviewed-controller --controller-sha EXACT_REVIEWED_SHA \
  --turn-id TURN_ID_FROM_CHANGES --output-directory /absolute/private/web-verification
npm run web:start -- --verification-directory /absolute/private/web-verification \
  --verification-controller-sha EXACT_REVIEWED_SHA
```

输出目录必须位于候选和可信控制器外；Web 只从宿主启动参数选择的私有目录读取回执，RPC 不能提交回执
或更换可信控制器。每次读取本轮变更，Web 重新核对完整 tracked / nonignored 源码（含隐藏与二进制文件）和
本轮 after 内容。文件增删、内容/权限变化、控制器不匹配、损坏/不完整材料显示「验收结果未确认」；缺失
回执保持「尚未关联」。部分变更快照不显示通过。通过后提示审查已验证快照，接受、合入和发布仍是独立动作。

完整文件扫描限 4096 个文件、单文件 4 MiB、合计 64 MiB，超过限制不产生 PASS。它拒绝源码/回执符号链接，
并复核读取身份与整次文件集合；不声称防御同一宿主用户持续恶意改写所有状态或 Git 元数据。回执目录权限和
候选执行沙箱是信任边界，单独的 40 位 SHA 字符串不是签名或身份认证。此候选导出器及接入需独立审查后使用，
不会修改或激活保存的可信控制器规则。

## 验证

### coding-candidate 的独立 verifier API

启用候选入口后，本轮变更摘要会读取该候选、turn ID 和完整源码指纹对应的 verifier 回执，显示未运行、
验收中、通过、失败、过期或未知。执行终态与验收分开保存；completed 不会点亮验收。失败检查可打开认证后的
检查记录；验收中每秒刷新，切换工作区/会话或关闭面板会取消旧请求。无关回合不借用旧回执，部分 diff、after
内容不符、源码再变更或损坏材料均不能显示通过。旧独立回执目录的三态接入仍可使用。

先停止候选的 resident writer，并读取候选 `status` 中的完整 `source_fingerprint`。
`POST /api/candidates/ID/verify {source_fingerprint, command_id}` 先保存验收意图，再调用原宿主选定的
固定外部控制器；HTTP 202 返回已接纳状态。profile、验收器、镜像和 argv 来自冻结合同，浏览器不能替换。
每个候选最多采用原策略允许的验收次数，原墙钟不重置；已确认失败后的新请求才可沿用原控制器的 retry。
未知执行不会自动重放；运行中或未对账的验收阻止新的候选写入和关闭。

`GET /api/candidates/ID/verification` 重新核对原控制器材料、原始检查回执与完整源码文件集合/字节/可执行位，
返回 NOT_RUN、VERIFYING、PASS、FAIL、STALE、UNKNOWN。只有完整必需项、精确 base/candidate/source、
profile/controller/verifier 哈希及固定 image 全部匹配才为 PASS；缺失、跳过、取消、超时、陈旧或损坏证据
不能产生通过。源码再变化立即为 STALE，运行 completed 也不能提交或替代验收回执。

每项检查包含 argv、退出码、起止时间和原始输出哈希；`GET /api/candidates/ID/checks/CHECK_ID` 提供相同
绑定的具体检查元数据与有界测试计数摘要，不返回原始模型日志、配置正文或凭据。Web 最后回合关联只采用
宿主保存的 writer session/turn ID；不同回合不能自动借用旧状态。精确源码已通过后再修改，需建立新的合同候选。
宿主发现候选 writer 时只查询 daemon 元数据，不 hydrate 或创建模型 worker；独立 Web Host 关闭时回收该
发现连接启动的自有 daemon。这里的工作树隔离、宿主状态权限和实际执行沙箱仍是不同边界。

`workspace-files.test.ts`、`workspace-http.test.ts`、`turn-files.test.ts` 覆盖路径、跨工作区引用、私有存储、上传限额、HTML 响应头、真实 HTTP、回合完成早于接纳、跨会话同编号和恢复语义。`daemon-operations.test.ts` 使用隔离的真实 daemon 与离线模型 fixture 验证真实完成编号及订阅释放；不调用真实模型。`attachments_test.clj` 验证 durable 记录仍为 ID、模型边界才解析正文。

生产浏览器 fixture 覆盖 HTML 隔离、变更展开、附件 ID payload、实际引用内容、确定失败恢复、未知后失败跨刷新恢复，以及 1440/768/414/375/320 像素宽度无页面溢出。模拟浏览器数据不能证明真实模型或外部文档转换可用。

## 只读 Git 提交对比

开启代码视图，在已信任项目的会话打开「文件与变更 → 提交对比」。选择基准、目标提交，或粘贴两个完整提交 ID。默认使用 HEAD 历史最近 60 条中的前两条。刷新会重新读取历史。每页 20 项，点文件查看差异，路径前为 Git 状态码，改名同时列出原路径。勾选「已审阅」仅在浏览器本地按工作区、基准和目标 ID 保存文件序号，切换任一端都按新的提交对读取。此标记是个人阅读记录，不参与验收。

认证的 GET /api/workspaces/:id/git-review 需要 session 参数。Host 要求会话已打开，在读取前后核对 workspace lease、worker 根与 trust.status。无两端参数返回 commits，带 base、head 完整对象 ID 返回文件页，page 和 file 分别为从零开始的页号和清单序号，file 必须属于本页。只接受本地提交，不接收 Git 表达式、任意文件路径或命令。普通工作区须为独立仓库根，不支持外置 gitdir、共享对象库或向上查找。隐藏、敏感、构建路径、符号链接、子模块和不安全路径省略并计数，改名两端都校验。非 UTF-8 路径无法解码时拒绝该比较。

仅解析 HEAD 使用仓库配置。对象读取使用临时私有 Git 元数据和原对象库，禁用替换对象、外部 diff、textconv、懒获取、传输协议和可选锁。差异取自两个提交的 blob，补丁内 before / after 对应选中文件两端，不读取工作树内容。缺失对象、超时或 Git 输出超过 2 MiB 时失败，最多同时处理 3 个请求，每次 Git 操作共用 6 秒预算。改名检测使用 -M -l200，大批量非精确改名可能展示为增删。单侧超过 256 KiB 标记截断，不展开；可读范围内含 NUL 的内容标记二进制，文本补丁最多展示 128 KiB。临时数据结束时清理。假定已信任仓库元数据完整，无法抵御同用户在读取时持续替换对象库。此入口不写索引、工作树、引用或远端，PR 讨论需要下方独立授权。

### 受管链接工作树

启用上述候选配置后，先打开并信任源工作区会话，再打开并信任候选会话。在候选的「文件与变更 → 提交对比」查看候选编号和合同基线。默认比较基线与候选 detached HEAD，未提交修改不在其中。源会话关闭、任一端撤权、候选关闭时读取失败。重新打开源会话后可刷新，读取不会自动启动源 worker。

仅支持 Host 确认 prepare 时已记录绑定的候选。Host 在私有候选记录保存目录身份和活动准入回执的摘要。每次读取前后复核两端工作区租约、会话根、信任、ready 状态、所有者、源对象库、工作树双向指针及 commondir。取候选 HEAD 的完整 SHA，在源对象库上沿用 G1 隔离比较和过滤。旧记录或中断恢复缺少绑定时拒绝，不在首次读取时补登记。任意 gitdir、外置对象库、alternates、普通链接工作树仍不可用。依赖可信 Host 私有目录、控制器和执行隔离，权限边界变动需独立审查。

### 手工关联 GitHub PR

Host 可额外传入 `--github-review /absolute/private/.github-review.json`。默认关闭。由宿主管理员在所有工作区之外提供 Host 用户拥有的私有普通文件（0600，无符号链接），只授权一个源仓。各字段如下。

| 字段 | 值 |
| --- | --- |
| access | 固定为 `pull_requests:read` |
| root | 源工作区的规范绝对路径 |
| repository | 与 origin 和 GitHub full_name 一致的 `owner/repo` |
| id | GitHub 仓库的数字 ID |
| token | 仅该库的 Pull requests 只读细粒度令牌，由管理员在 GitHub 限权。Host 不探测额外权限，不从环境、Git 或浏览器取凭据 |

在受管候选提交对比中手工填写同一仓库与 PR 编号，点「读取 PR 讨论」。核对标题、两端 SHA 和评论，展开文件查看对应行。缺少本地提交时仅显示元数据和提示。旧提交、失去定位、路径不在文件清单的评论标过期。不会自动获取 Git 对象、写评审、回复或更改分支。仅支持同仓 PR，origin 必须是唯一的标准 github.com HTTPS 或 SSH URL，忽略 include 和 URL 重写。

沿用认证 GET git-review 与 session 参数。历史可返回 `candidate: {id, base}`。单独传 `repository` 和 `pr` 返回 discussion。Host 只 GET api.github.com 的指定 PR 和 review comments，每页 100 条，最多 10 页、总计 4 MiB、12 秒网络预算、3 个并发。拒绝重定向，分页自行构造地址，分页前后复核仓库 ID、两端 SHA，强推期间整次失败。评论按纯文本显示，单条最多 4096 字符。只有当前提交和原始提交都匹配目标 SHA、文件及行号落在同一提交对的完整补丁才标在行内。LEFT 还要求本地 merge base 等于基准。二进制和截断补丁不做行定位。

Host 无讨论缓存，响应 no-store。浏览器不持久化讨论。异步读取返回后，展示前先向 Host 复核本地授权，授权标识绑定会话、候选和两端租约实例。浏览器先通过同源认证的 `GET /api/workspaces/:id/git-review-events` 建立本地失效通知。Host 在监听生效后再次核实授权，每条连接分配独立的随机代际。Host 在本地确认中签发一次性随机数。正文和确认都到达后，浏览器才带上该随机数，经同源认证的 `POST /api/workspaces/:id/git-review-display` 申请展示。HTTP 202 仅表示已处理申请。Host 在首次异步等待前消费该连接的展示机会，核对会话、两端 worker 代际、仓库、准入、租约、信任和授权文件，复核完成后再次检查连接与代际。只有同一 SSE 流内匹配随机数、订阅和授权的 `display` 事件可以触发首次展示。已退役代际不能签发展示许可，即使撤销事件仍在传输中。变更授权文件、源仓配置、候选准入文件或可变信任文件，撤销任一工作区或断开受监视 worker，都会使订阅作废。断流、离线或离开页面也会取消请求并清除内容，恢复连接后须手动重读。订阅只传授权指纹、代际、一次性许可和失效信号，不传令牌、路径或正文。反向代理需关闭事件流缓冲。

正文请求限时 12 秒。首次确认和续期都必须在发起后 1.5 秒内返回相同授权标识，超时即丢弃。每次确认从发起时起最多有效 5 秒，在途请求不能延长旧确认。展示期间每 3 秒以 `watch`（订阅代际）、`repository` 和 `authorization`（本地授权文件版本）检查本地授权、双端信任和租约，不访问 GitHub。删除或替换授权文件即可撤销本地展示。切换提交、清除、隐藏页面、刷新或读取失败都会丢弃当前讨论。默认读取单页评论共 3 次 GitHub GET（元数据、评论、再核对元数据）。仅在平台端撤权且未发来通知时，已在途的正文仍可能按上次成功读取展示。可在点击读取前勾选「展示前再向 GitHub 只读核对一次权限和提交」。此选项默认关闭。勾选后，在同一面板内保持勾选期间，每次手动读取都额外允许一次 PR 元数据 GET，安排在正文和本地确认均到达后，核对仓库身份、PR 编号和两端 SHA。单次票据绑定本次授权和提交，重放、续期与页面恢复不会触发额外平台请求。收到 401、403 或 404，Host 立即作废该单仓授权的所有订阅和未用票据，包括其他标签页。两种方式都不在后台轮询平台。平台在最后一次成功响应后才撤权仍需下一次手工读取才能发现。快照从手动请求起计时 15 秒，到期清除，迟到响应不能延长。文件变更通知、网络传递和浏览器调度有延迟，无法保证撤权和清屏原子同步。文件系统丢失通知时仍由本地续期检查和独立到期计时兜底。浏览器暂停可能延迟清屏。不要在工作区放置授权文件或令牌。

英文界面的 “Recheck GitHub access and commits before showing the discussion” 对应同一选项。读取前，两种语言均说明请求次数、快照期限和撤权窗口。勾选项与读取按钮共用这段无障碍说明。

While checked, each manual load in this panel permits one extra read of PR metadata to verify GitHub access and commits. It does not refresh comments or poll GitHub in the background. The snapshot expires 15 seconds after you click Load. Even with this check, old content may briefly appear if access is revoked silently or a revocation notice is still in transit.

授权源变化、Host 收到文件事件或平台拒绝、浏览器收到失效、页面移除内容是四个独立时点。失效先于 Host 签发许可时不会再签发。许可先于失效发出时，浏览器仍可能先收到许可，之后才收到失效并清屏。撤权操作如需可确认的全端清屏，需受控撤销流程收集各客户端清屏回执并报告失联端。仅靠文件通知或有限次 GitHub GET 无法实现。
