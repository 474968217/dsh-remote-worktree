# dsh-remote-worktree

DeepSeek Harness（DSH）的实验性插件原型：为远程工作区中的会话创建独立的 Git 工作树。在新建会话页勾选“新建工作树（New worktree）”后，首条消息会先等待远端工作树与目标会话就绪，再在目标工作树中执行；普通新会话不受影响。该入口只在会话工作目录位于已知 dsh-remote 本地 mirror 时显示，本地工作区与非 dsh-remote 空白会话隐藏入口。

> 当前版本为 `0.1.0-alpha.0` 原型。验收状态、限制与已知缺口以 [docs/verification.md](docs/verification.md) 为准；T01–T12 目前均未完成真实 Host / GUI 验收，当前会话也未重启 Host 做实机验证；`npm test` 的 595 项中 593 项是使用合成数据与 Mock / 合成 subprocess 的单元 / 夹具测试，另有 2 项在 Git Bash 与 git 可用时对隔离的合成仓库执行真实 POSIX shell 子模块用例（缺少依赖时跳过）；项目外另有真实 Linux 脚本级远端复验（见 [docs/verification.md](docs/verification.md)），二者均不替代真实验收。

## 功能概览

- **会话级远程工作树**：为满足条件的会话在远端仓库创建独立工作树与分支，并在本地保留对应 mirror；目标会话绑定到该 mirror 后由 DSH 远程工作区继续处理。
- **首条消息门禁**：勾选 New worktree 后，在目标工作树与目标会话就绪前扣住来源消息；失败、阻塞或取消时不会错误投递。每次投递尝试（含重试）在继承权限与发送任何 prompt 之前，都会重新核对目标会话 cwd 与 `dsh-remote` 本地 mirror 绑定（经公开 `fs` 服务规范化后严格比较）；记录缺失、会话不可读、cwd 不符或 mirror 不可用分别以 `TARGET_BINDING_UNVERIFIED` / `TARGET_SESSION_UNREADABLE` / `TARGET_CWD_MISMATCH` / `MIRROR_UNAVAILABLE` 阻断，且不提示、不归档目标。
- **输入区阶段卡片（`conversation.input.dock`）**：对齐官方会话输入区卡片，在 `conversation.input.dock` 槽位注册 `remote-worktree.progress`（order 5），仅在准备进行中（`holding`）或失败 / 阻塞 / 中止等待处理时渲染。Host 快照的 `state.progress` 与 `state.attemptHistory` 记录每次尝试的真实阶段：四阶段固定为 `prepare`（准备远端工作树）、`checkout`（获取 / 检出文件）、`submodules`（初始化子模块）、`bind`（绑定会话），阶段状态记为 `pending` / `running` / `done` / `failed` / `skipped`（跳过时附带 `disabled` 或 `already-created` 原因，并以弱化样式显示原因而非「Skipped」）。失败时卡片把失败阶段标为 `Failed` 状态、展示完整错误文本与最近 10 次尝试历史（`delivered` / `failed` / `blocked` / `cancelled` / `aborted`、失败阶段与截断至 160 字符的错误摘要，悬停可看完整错误），并提供 `Retry` 与 `Discard` 动作。为去重，New Session 选项只保留勾选 / 布防、composer 阻断、阶段标签与动作拒绝提示，会话头只保留清理状态、`Open` 与复制快捷动作（无清理记录、无归档警告且无这些快捷动作时不渲染；仅在有清理或归档内容时附带完整拒绝文本）；阶段进度、交接失败原因、尝试历史与收尾动作统一由输入区卡片展示，不在选项或会话头重复。丢弃（`Discard`）后交接进入 `cancelled`，New Session 选项仍显示且可重新勾选布防。复用已有工作树或未启用子模块时，相应阶段显示为跳过原因。
- **交接与归档**：交接完成后可归档已清空的来源会话；目标会话被归档时，由清理协调器判断是否移除远端工作树（只移除工作树，插件分支永不删除，无论是否已合并）：绑定不明、占用、未提交、含子模块或无法核验所有权等情况一律保留工作树并给出原因。
- **入口资格（`remoteBound`）**：Host 的 `state` 读取（`GET` 查询参数 `sessionId` 或 `POST` `action: state`）额外返回布尔 `remoteBound`，只读解析会话 cwd 是否落入已知 `dsh-remote` 本地 mirror（不检查远端仓库是否为 Git、不泄露路径、不打开 SSH、不修改状态）；Client 仅在空闲且未布防的远程 mirror 会话中显示 `New worktree`，本地 / 非 dsh-remote 会话隐藏入口，已布防或已开始的交接保留控件。远程 mirror 中非 Git 仓库仍会出现该选项，但首条消息在创建阶段失败阻断且不回退来源仓库。
- **保留与清理（`keep` / `unkeep`）**：会话头提供 `Retry cleanup`、`Dismiss` 与 `Keep permanently`；永久保留的记录会阻止后台清理，`Allow cleanup` 可释放保留并重新检查。
- **原生设置页（工作树总览与设置）**：在原生 `settings.section` 槽位（id `remote-worktree`，order 60）注册页面，页首有刷新按钮与用途简介，分「工作树」与「设置」两个 tab；原 `shell.overlay` 全局清理面板已移除。
  - **工作树 tab**：顶部有「来源工作区」筛选与「按来源工作区筛选」提示，经 `GET /dsh-remote-worktree/cleanup` 读取并按来源工作区过滤全部清理记录（含 `removed`）。空间摘要显示待处理 / 已保留 / 受阻计数、远端已测与本地已测空间（不完整时标注）、测量时间与配额；配额未启用时显示「配额: 未启用」并提示「在设置中将保留配额设为大于 0 即可启用配额清理。」，`Enforce quota` 按钮禁用并以 `title` 说明原因。本地镜像配额在空间摘要中单独显示：启用（`localMirrorQuotaGiB > 0`）时显示「本地镜像配额: N GiB（已用 X）」及「超出阈值」或测量不完整标记，未启用时显示「本地镜像配额: 未启用」并提示「在设置中将本地镜像配额设为大于 0 即可自动清理本地镜像。」；最近一次自动清理结果显示「最近自动清理: 已清理 N, 已保留 M, 停止原因: …（时间）」，仅来自内存中最近结果，Host 重启后不保留。无任何记录时显示「暂无工作树记录。」与「会话创建或归档远程工作树后，这里会出现记录。」；已有记录但筛选无匹配时显示独立空态「当前筛选条件下没有记录。」与「可切换来源工作区查看其他记录。」。每条记录分两层：主层显示来源工作区（可映射到名称时显示名称，未映射时回退 `sourceWorkspaceId`，缺失时显示「未知来源工作区」）、分支、阶段（使用中 / 已归档 / 恢复中 / 已移除）及阶段提示（当前会话正在使用 / 会话已结束且保留到被清理 / 正在恢复供使用 / 远端工作树已不存在、本地镜像可能仍在）；次层显示仓库、远端状态、本地状态与永久保留（已保留显示「是（不参与清理）」，否则显示「否」）。原因在 `blocked` 时用错误样式显示，其余保留原因以中性样式显示；`removed` 且本地状态为不适用时显示「本地回收完成」标记。就地提供原有动作（`Retry cleanup`、`Dismiss`、`Keep permanently` / `Allow cleanup`、`Restore worktree` 与受保护的 `Clean local mirror`），动作名与顺序未变，每个动作的 `title` 解释后果或保留文案（例如 `Dismiss` 仅将清理提示标记为已忽略、不删除工作树或文件（列表仍显示该行）、`Keep permanently` 不自动清理且不参与配额清理、`Clean local mirror` 仅在已移除、已启用本地镜像清理且未永久保留时可用）。
  - **设置 tab**：先选「应用范围」（所有工作区（全局）/ 单个工作区；选单个工作区时再选工作区），切换应用范围或工作区会清空未保存草稿（不保存修改；切到单工作区时会重新读取所选工作区的设置）；没有可用工作区时显示提示且不能保存覆盖。八个字段分「清理与空间」（`archiveCleanup`、`quotaGiB`、`localMirrorCleanup`、`localMirrorQuotaGiB`）与「创建方式」（`baseBranch`、`submodules`、`executionMode`、`sshAlias`）两组，各有分组说明，每个字段都显示中英文帮助（归档后清理说明关闭后归档时不自动清理、但启用的保留配额仍可能删除已归档工作树、保留配额与 0 表示不限制、清理本地镜像默认关闭且仅允许手动清理、本地镜像配额按当前设置作用域统计本地镜像总占用且 0 关闭（超过阈值时仅自动清理远端工作树已确认移除、未永久保留且未被其他工作区或会话引用的本地镜像，与手动清理开关相互独立）、基础分支留空用当前分支、子模块可能较慢、自动优先 dsh-remote 不可用时才用 SSH、SSH 别名不保存配置或凭据）。工作区模式下每个字段标记「继承自全局设置 / 继承自默认值 / 已覆盖 / 已覆盖（待保存）/ 待保存」（已覆盖字段有草稿时显示「已覆盖（待保存）」，继承字段草稿显示「待保存」；待保存提示保存后成为本工作区覆盖），已覆盖字段提供「继承」按钮清除覆盖。保存按钮为「保存设置」（全局）或「保存覆盖」（工作区），有草稿时显示「放弃修改」（`title` 说明不向 Host 发送请求）与「未保存修改」，放弃修改仅清空本地草稿、不发送 Host 请求；无改动时显示「修改字段后才能保存。」。版本号与「用于检测同时修改。」说明位于表单底部；读取受阻 / 损坏 / 不可用时只显示阻断提示、不进入编辑。保存携带 `expectedRevision`，冲突保留草稿并重载最新设置。
- **空间测量与保留配额**：工作树 tab 顶部展示待处理 / 已保留 / 受阻计数、远端已测与本地已测空间、测量时间、配额与是否超限，并可对当前筛选范围执行 `Enforce quota`（发送 `enforce-quota`）。空间快照只对远端完整测量结果计算配额与超限；配额清理按最早归档优先、会话 ID 打破平局，每次删除前重读设置与记录，配额为 0 或远端测量不完整时不会删除任何工作树，且整个配额流程只移除远端工作树、不触碰本地 mirror。本地镜像配额（`localMirrorQuotaGiB`，整数 GiB，`0` 关闭，默认 `0`，上限 `1048576`；工作区可覆盖，缺省回退全局）是独立于 `quotaGiB` 与手动 `localMirrorCleanup` 开关的阈值：按设置作用域统计该范围内全部记录的本地 mirror 占用（全局统计全部镜像，工作区覆盖只统计 `sourceWorkspaceId` 为该工作区的记录），超过阈值时由 Host 侧 `SpaceCoordinator.enforceLocalMirrorQuota(scope)` 按作用域单飞自动清理，仅处理远端工作树已确认移除（`phase` / `remoteState` / `status` 均为 `removed`）、未永久保留（`keep !== true`）、本地状态仍存在且字节数已知（0 字节 mirror 不作为删除候选）且未被任何已注册工作区、其它会话或终端引用的唯一本地镜像，沿用显式清理的完整安全门禁（mirror 唯一匹配、未引用、`deleteRemoteWorkspace` 能力检查与非强制删除）。同一 Session 的手动与自动本地清理经既有 `attempts` 串行化，二次清理幂等，失败不覆盖已 `removed` 记录。本地测量不完整（存在未知大小或不可核验的镜像 / 引用）时失败关闭，不删除；删除顺序按最早归档 `archivedAt` 优先、`sessionId` 打破平局；每次删除前重读设置与记录，阈值设置变化、取消、清理失败或已回到阈值内都会停止后续删除。快照新增 `localQuotaGiB` / `localQuotaBytes` / `localQuotaEnabled` / `overLocalQuota` 与 `localEnforcement`（`at`、`removed`、`retained`、`stoppedReason`），`localEnforcement` 仅保留内存中最近一次结果并由设置页工作树 tab 展示；`stoppedReason` 为 `quota-disabled` / `within-quota` / `incomplete-measurement` / `no-candidates` / `settings-changed` / `cancelled` / `cleanup-failed` 之一。
- **本地镜像显式清理**：仅当记录已归档、工作树阶段与远端 / 清理状态均为 `removed`、来源工作区 `localMirrorCleanup` 解析为 `true` 且未 `keep` 时，工作树 tab 才提供 `Clean local mirror`；执行前还会校验本地 mirror 唯一且未被任何已注册工作区、其它会话或终端引用，调用 `deleteRemoteWorkspace({ localMirror, deleteSessions: false, force: false })`，成功后记录 `localState: 'removed'`，失败保持记录与 mirror 不变并报告原因。该开关默认关闭，仅控制手动 `Clean local mirror` 动作，不会随归档自动清理 mirror；它与独立的本地镜像配额（`localMirrorQuotaGiB`）自动清理路径互不依赖（见上条）。
- **恢复工作树（`restore`）**：清理记录为 `removed` 时会话头提供 `Restore worktree`；仅支持记录的 `dsh-remote` 执行快照且必须记录有 `machineId`。恢复在远端锁内重读并核验所有权记录、基线与墓碑：路径与分支均不存在时以不带 `--force` 的 `git worktree add -b <branch> <path> <baseCommit>` 重建；分支仍存在且未被其它树占用时，验证 `baseCommit` 是分支祖先并以非强制 `git worktree add <path> <branch>` 重新挂接、保留分支已有提交（HEAD 等于分支 ref，不再要求 HEAD 等于 `baseCommit`）；树已存在时只接受校验通过的同一棵干净树（中断恢复幂等采纳）；恢复不执行 reset / force / 删除分支。随后重新校验 / 建立本地 mirror（返回的 `machineId` 或 `remotePath` 缺失 / 为空或不符时以 `WORKTREE_MIRROR_MISMATCH` 失败关闭）与目标会话 cwd，移除墓碑并把记录置为 `retained`、`phase: 'active'` 且清空 `archivedAt`（`WORKTREE_RESTORED`）。占用、脏、基线失联、身份不明、记录损坏或离线等情况失败关闭并保持 `removed`。
- **会话头快捷动作**：提供 `Open`（经公开工作区服务打开目标会话）、`Copy path` 与 `Copy local mirror`；复制或打开失败时显示临时提示，不改变状态快照。
- **配置分层**：按默认 ← global ← workspace 合并 `executionMode`、`sshAlias`、`submodules`、`baseBranch`、`archiveCleanup`、`quotaGiB`、`localMirrorCleanup` 与 `localMirrorQuotaGiB` 八个字段，保存在 profile 目录的 `dsh-remote-worktree/settings.json`；工作区覆盖可逐字段清除回退。
- **执行 provider**：`dsh-remote` 复用远程工作区绑定；`ssh` 使用系统 `ssh` 只传输远端 Git / 工作树命令。独立 SSH **不托管、也不接管 Agent 会话**，目标会话仍由 `dsh-remote` 建立。SSH 别名在该执行的 SSH 探测或首个远端 Git / 工作树命令前（含交接探测、归档按设置解析时的探测、创建 / 清理 / 恢复 runner）经系统 `ssh -G` 解析 host / port / user，必须与来源 `dsh-remote` 目标完全一致且未配置 `ProxyCommand` / `ProxyJump`，否则以 `SSH_ENDPOINT_UNRESOLVED` / `SSH_ENDPOINT_MISMATCH` / `SSH_ENDPOINT_UNVERIFIED` 失败关闭。
- **`baseBranch` 与子模块**：可指定基准分支并校验其未变化；启用 `submodules` 时在创建阶段优先复用来源仓库已初始化的子模块对象做本地克隆（可硬链接时共享磁盘对象，不再联网拉取），未复用的模块回退标准递归初始化；失败时不发布创建记录，并保留脱敏、限长的 Git 错误详情供界面与重试排查。
- **只读 Agent 工具**：`remote_worktree_status`、`remote_enter_worktree`、`remote_exit_worktree` 按调用会话自己的目录独立验证绑定；工具只读，不修改 cwd、host 或文件，不创建或切换工作树。
- **Locale**：内置中英文词典（含工作树总览、设置页与状态 / 阶段名称）；存在 Locale 服务时注册 `remote-worktree` 词典，缺失或注册失败时回退内置英文。

## 环境要求

- DSH `^0.4.0-rc.1`。
- 已安装并可用的 `dsh-remote` 插件：目标会话、本地 mirror 与恢复工作树时的 mirror 重建依赖它建立；即使选择独立 SSH provider，目标会话的建立仍需要该能力。
- 独立 SSH 模式：远端为 Linux，且具备 `git` 与 `flock`；本地系统 `ssh` 可用并已配置目标别名，且 `ssh -G <alias>` 解析出的 host / port / username 必须与来源 `dsh-remote` 目标一致（不支持 `ProxyCommand` / `ProxyJump`），否则失败关闭。插件不会读取或保存 SSH 配置与凭据。

## 构建与测试

```sh
npm run check   # TypeScript 类型检查
npm run build   # 生成 dist/
npm test        # 单元测试（Mock / 合成 subprocess；子模块用例在 Git Bash 与 git 可用时执行真实合成仓库），测试导入构建产物，因此需先 build
npm pack --dry-run  # 触发 prepack 构建并核对发布内容
```

`npm test` 现为 595 项，其中 593 项使用合成数据与 Mock / 合成 subprocess，2 项在 Git Bash 与 git 可用时对隔离的合成仓库执行真实 POSIX shell 子模块创建与失败路径（缺少依赖时跳过）；测试不建立真实 SSH 连接，两类都只证明实现自洽，不替代真实环境验收。项目外的真实 Linux 脚本级远端复验（仅调用构建产物的远端公共函数）记录见 [docs/verification.md](docs/verification.md)，同样不替代真实 Host / GUI 验收。

## 安装

这是一个带 `cordis.patch.yml` 的 DSH 插件 bundle，发布内容包含 `README.md`、`dist/`、`cordis.patch.yml`、`locale/*.json` 与 `package.json`（声明了 `./` 服务端入口、`./client` 客户端入口与 `./locale/*.json`）。将打包产物或源码目录作为插件 bundle 加入 DSH profile 即可由 DSH 加载；具体安装方式以所用 DSH 版本的插件管理说明为准。

## 配置

配置文件位于 profile 目录下的 `dsh-remote-worktree/settings.json`（格式 v1）：

```json
{
  "version": 1,
  "revision": 3,
  "global": {
    "executionMode": "auto",
    "sshAlias": "",
    "submodules": false,
    "baseBranch": "",
    "archiveCleanup": true,
    "quotaGiB": 0,
    "localMirrorCleanup": false,
    "localMirrorQuotaGiB": 0
  },
  "workspaces": {
    "example-workspace": {
      "executionMode": "ssh",
      "sshAlias": "demo-host",
      "archiveCleanup": false,
      "localMirrorQuotaGiB": 5
    }
  }
}
```

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `executionMode` | `auto` | `auto` / `dsh-remote` / `ssh`。`auto` 在来源绑定可用时选 `dsh-remote`，否则仅在配置了 `sshAlias` 且探测通过时选 `ssh`，不静默回退。 |
| `sshAlias` | 空 | 交给系统 `ssh` 的别名，只接受 `[A-Za-z0-9_][A-Za-z0-9._-]{0,127}`。 |
| `submodules` | `false` | 创建或恢复工作树时是否执行子模块初始化。 |
| `baseBranch` | 空 | 创建工作树的基准分支；为空时使用来源仓库当前 attached 分支，detached 且未配置时不创建。 |
| `archiveCleanup` | `true` | 目标会话归档后是否自动尝试移除工作树；`false` 时归档只保留并记录原因，不自动移除（启用的保留配额仍可能按配额规则删除已归档工作树）。 |
| `quotaGiB` | `0` | 按来源工作区统计的远端工作树保留配额（GiB，整数 `0`–`1048576`）；`0` 关闭配额，不自动移除。 |
| `localMirrorCleanup` | `false` | 是否允许在工作树总览中对已 `removed` 的记录显式清理本地 mirror；默认关闭，需显式开启。 |
| `localMirrorQuotaGiB` | `0` | 本地镜像配额阈值（GiB，整数 `0`–`1048576`）：按设置作用域统计本地镜像总占用，`0` 关闭，默认 `0`；工作区可覆盖，缺省回退全局。超过阈值时只自动清理远端工作树已确认移除、未永久保留且未被其他工作区、会话或终端引用的唯一本地镜像；独立于手动 `localMirrorCleanup` 开关。 |

- 合并顺序：默认 ← global ← workspace；workspace 同名字段覆盖 global，清除 workspace 层字段后回退。`patch` 与 `clear` 可在一次提交中同时提供，但同一字段不能同时出现在两者中（`SETTINGS_INVALID`）。
- 只有上述八个字段会被接受；未知字段、未知版本、损坏 JSON 或读取失败一律以 `SETTINGS_UNAVAILABLE` 失败关闭，且不覆盖原文件。
- 更新串行执行，合并后写入同目录临时文件再原子 `rename`；一次提交（含 `patch` 与 `clear` 合并结果）只写一次文件、`revision` 只递增 1，仅提供 `clear` 且未命中任何字段时不写入也不递增版本。写失败抛 `SETTINGS_WRITE_FAILED`，保留原文件与内存中的旧值；携带过期 `expectedRevision` 的提交以 `SETTINGS_CONFLICT`（HTTP 409）拒绝。
- 设置经 Host 的 `/dsh-remote-worktree/settings` 路由读取与更新：`GET`（可选查询参数 `workspaceId`）返回 `{ ok: true, file, workspaces, workspacesAvailable, defaults, resolved? }`；`POST` 只接受 `scope`、`workspaceId`、`patch`、`clear`、`expectedRevision`，`scope` 必填，`patch` 与 `clear` 至少提供一个，`global` 不允许 `clear`，`workspace` 需非空 `workspaceId`；未知字段 / 非法范围 / 非法 patch / 同一字段同时出现在 `patch` 与 `clear` / 非法 `expectedRevision` 答 400 `SETTINGS_INVALID`，过期 `expectedRevision` 答 409 `SETTINGS_CONFLICT`，设置存储不可用答 503 `SETTINGS_UNAVAILABLE`。该路由与交接路由一样同时受 Web 路由鉴权与 Connection 的 `/api` owner 边界保护，并受 64KB UTF-8 请求体上限约束。
- 工作树总览与配额通过 Host 路由读取：`GET /dsh-remote-worktree/cleanup` 返回持久清理记录，`GET /dsh-remote-worktree/space`（可选 `workspaceId`）返回空间快照；`POST /dsh-remote-worktree/handoff` 的动作集合包含 `cleanup-local` 与 `enforce-quota`（可带 `workspaceId`）。这些路由同样受 Web 鉴权与 `/api` owner 边界保护。
- 解析结果、执行设置与 `baseBranch` 会在交接时冻结到记录快照中，重试沿用同一快照；后续设置更新只影响新的交接选择。
- 设置页的 `quotaGiB` 与 `localMirrorQuotaGiB` 输入只接受整数 `0`–`1048576`；切换工作区后，先前范围迟到的设置读取结果会被丢弃。配额执行结果按 `stoppedReason` 提示（配额已禁用、已在配额内、测量不完整、无可清理候选、设置已变化、已取消、清理失败或已执行）。
- 本地镜像配额自动清理（P6）：`localMirrorQuotaGiB` 与远端 `quotaGiB`、手动 `localMirrorCleanup` 三者独立。Host 在启动、设置保存 / 工作区覆盖 / 清除（涉及该字段）、远端移除确认、归档清理重试与手动清理后以 best-effort 方式触发 `SpaceCoordinator.enforceLocalMirrorQuota(scope)`（全局作用域与涉及的工作区作用域分别单飞）；自动清理路径本身不再反向触发，避免递归。每次自动清理的结果 `localEnforcement`（`at`、`removed`、`retained`、`stoppedReason`）只在内存中保留最近一次，随 `GET /space` 快照返回；`stoppedReason` 为 `quota-disabled` / `within-quota` / `incomplete-measurement` / `no-candidates` / `settings-changed` / `cancelled` / `cleanup-failed` 之一。
- 设置页界面语义（呈现层）：应用范围区分「所有工作区（全局）」与「单个工作区」，切换范围或工作区会清空未保存草稿（不保存修改；切到单工作区时会重新读取所选工作区的设置）；工作区模式下每字段区分继承自全局设置 / 继承自默认值、已覆盖与待保存草稿（已覆盖字段有草稿时显示「已覆盖（待保存）」，继承字段草稿显示「待保存」；保存后成为本工作区覆盖），已覆盖字段可逐字段「继承」清除；八个字段按「清理与空间」「创建方式」分组并附中英文帮助（`archiveCleanup` 帮助说明关闭后归档时不自动清理，但启用的保留配额仍可能删除已归档工作树；`localMirrorQuotaGiB` 帮助说明按当前设置作用域统计、0 关闭、超阈值时仅清理已确认远端移除 / 未永久保留 / 未被其他工作区或会话引用的本地镜像且与手动开关独立）；版本号与说明位于表单底部，用于检测同时修改；有草稿时显示「放弃修改」，仅清空本地草稿、不向 Host 发送请求。

## 使用流程（合成示例）

以下示例均为虚构数据：远端主机 `example.org`，来源仓库 `/work/demo`，工作区标识 `example-workspace`。

1. 在已有远程工作区的会话中，从 New Session 页勾选 **New worktree**（仅当会话目录位于已知 `dsh-remote` 本地 mirror 时显示该入口；本地 / 非 dsh-remote 空白会话不显示）。若来源在远程 mirror 内但不是远端 Git 仓库，勾选仍会出现，首条消息在创建阶段失败阻断且不回退来源仓库。
2. 发送首条消息：插件在远端的 `example.org` 上为来源仓库 `/work/demo` 创建会话专属工作树与分支，建立目标会话并绑定其本地 mirror，然后把消息交接给目标会话。
3. 首条消息准备期间，会话输入区的阶段卡片按 `prepare` / `checkout` / `submodules` / `bind` 显示真实进度与当前阶段；失败、受阻或中止时同一卡片显示失败阶段、完整错误、最近 10 次尝试历史与 `Retry` / `Discard`；点击 `Discard` 后卡片收起，New Session 选项仍显示并可重新勾选布防。交接完成后卡片收起，之后在目标会话中工作；会话头显示清理状态，需要时可打开目标会话、复制远端路径或本地 mirror。
4. 当目标会话被归档时：干净的工作树会被自动移除（只执行不带 `--force` 的 `git worktree remove`，插件分支永不删除，不因分支未合并保留子树）；存在未提交改动、子模块、活跃占用或无法核验所有权的树会被保留并说明原因。来源工作区将 `archiveCleanup` 设为 `false` 时，归档与启动时的 `pending` 重试都不会自动移除，只保留并记录 `ARCHIVE_CLEANUP_DISABLED`；显式手动 `Retry cleanup` 不受该开关阻止；启用的保留配额仍可能按配额规则删除已归档工作树。
5. 不希望后台清理时点击 **Keep permanently**；需要重新允许清理时点击 **Allow cleanup**。手动 `Retry cleanup` 同样尊重 `keep`（保留并记录 `CLEANUP_KEPT`），需先解除保留。设置 → 远程工作树的「工作树」tab 列出全部记录（含 `removed`），可按来源工作区筛选、查看阶段 / 远本地状态 / 原因，并提供同样的清理、保留、忽略与恢复动作；该 tab 顶部展示空间摘要与配额；配额未启用时摘要显示「配额: 未启用」并提示在设置中把保留配额设为大于 0，`Enforce quota` 按钮禁用。工作树行永久保留显示「是（不参与清理）」或「否」，原因仅在 `blocked` 时使用错误样式，动作 `title` 解释后果与保留文案（`Dismiss` 仅将清理提示标记为已忽略，不删除工作树或文件，列表仍显示该行）；已有记录但筛选无匹配时显示「当前筛选条件下没有记录。」与「可切换来源工作区查看其他记录。」。设置 tab 的「应用范围」可选所有工作区（全局）或单个工作区，切换范围或工作区会清空未保存草稿（不保存修改；切到单工作区时会重新读取所选工作区的设置）；工作区模式下字段标记继承自全局 / 默认、已覆盖、已覆盖（待保存）或待保存草稿（已覆盖字段有草稿时显示「已覆盖（待保存）」，继承字段草稿显示「待保存」），草稿保存后才成为本工作区覆盖，已覆盖字段可用「继承」清除；有草稿时「放弃修改」仅清空本地草稿且不发送 Host 请求，版本号与说明在表单底部。
6. 已清理为 `removed` 的工作树可在会话头或工作树 tab 点击 **Restore worktree** 显式恢复（仅支持 `dsh-remote` 执行记录且需通过所有权、占用与干净校验）；恢复成功记录回到 `retained`，`phase` 置为 `active` 并清空 `archivedAt`（`WORKTREE_RESTORED`）；随后目标会话再次归档时可按归档规则再次清理。
7. 如需回收保留的远端空间，可将 `quotaGiB` 设为非 0 数值，并在工作树 tab 点击 **Enforce quota**；只有远端测量完整且超配额时才会按最早归档顺序移除，配额为 0 或测量不完整时不执行删除。若来源工作区 `localMirrorCleanup` 为 `true` 且记录已 `removed`、未 `keep`，工作树 tab 会额外提供 **Clean local mirror** 显式清理本地 mirror；该动作默认不开启，也不会在归档或配额清理时自动执行。如需自动回收本地 mirror 空间，可将 `localMirrorQuotaGiB` 设为非 0 整数（默认 `0` 关闭；工作区可覆盖，缺省回退全局）：Host 按设置作用域统计本地镜像总占用，超过阈值时按最早归档顺序自动清理符合条件（远端工作树已确认移除、未永久保留、未被其他工作区 / 会话 / 终端引用且本地 mirror 唯一）的本地镜像，不依赖手动 `Clean local mirror` 开关；本地测量不完整时失败关闭、不删除，0 字节 mirror 不作为候选；工作树 tab 显示本地镜像配额、用量与最近一次自动清理的结果（已清理 / 已保留 / 停止原因，仅内存保留）。在设置 tab 修改 `quotaGiB` / `localMirrorQuotaGiB` / `localMirrorCleanup` 时，「应用范围」区分全局与单工作区，保存前显示为待保存草稿；`quotaGiB` 为 0 时摘要显示配额未启用且 `Enforce quota` 禁用并说明原因。

## 安全边界与已知限制

- **失败关闭**：绑定不明、所有权或基线不可核验、缺少 DSH 服务能力、配置不可用、SSH 探测失败等情况会阻止或保留任务，不回退到来源仓库。
- **清理安全**：远端删除只执行不带 `--force` 的 `git worktree remove -- <path>`，永不删除插件分支，不因分支未合并保留子树；在锁内重新核验所有权记录、基线与干净状态。子模块判定对齐官方 worktree：对存在的树执行 `git -C <path> rev-parse --git-path modules`（失败或空输出按失败关闭保留），相对路径按工作树解析，仅当该 Git 管理目录实际存在（`-e` 或悬空符号链接 `-L`）时以 `WORKTREE_SUBMODULE` 保留，不再检查 `.gitmodules` 或 `git submodule status`。删除前仍无 `--force`，Git 自身可能拒绝删除包含子模块元数据的树（例如未初始化但已提交 `.gitmodules` / gitlink 的树），此时由 `WORKTREE_REMOVE_FAILED` 保留，不属于预检的 `WORKTREE_SUBMODULE`，也不能改用 force。远端目标解析（手动清理、启动重试与恢复）要求记录与来源 mirror 项目都带规范化后非空的 `machineId` 且两者严格相等；缺失、不匹配或匹配结果不唯一一律 `CLEANUP_MIRROR_UNAVAILABLE` 并保留工作树，不按工作树路径单独匹配其它主机。
- **删除与显式恢复**：取消归档只取消尚未开始的 `pending` 清理并保留为 `retained`；远端删除完成后记录为 `removed`，取消归档或 `Retry cleanup` 本身不会自动恢复。`removed` 记录提供 `Restore worktree` 显式恢复：仅当执行快照为 `dsh-remote` 且记录了 `machineId`，并在远端锁内通过所有权记录、基线、墓碑与路径 / 分支 / 干净状态校验时才重建或重新挂接——分支不存在时以非强制 `git worktree add -b <branch> <path> <baseCommit>` 重建；分支仍存在且未被其它树占用时验证基线是分支祖先并以 `git worktree add <path> <branch>` 重新挂接、保留分支已有提交；树已存在时幂等采纳同一棵干净树（HEAD 等于分支 ref、基线是 HEAD 祖先）；不执行 reset / force / 删除分支。随后重新校验 mirror 与目标会话 cwd，成功后移除墓碑并置为 `retained`、`phase: 'active'` 且清空 `archivedAt`（`WORKTREE_RESTORED`）；随后目标会话再次归档时可按归档规则再次清理（`phase` 为 `active` 时手动 `Retry cleanup` 仍按会话活跃保留）；占用、脏、基线失联、身份或记录不符、SSH 执行快照、离线等失败保持 `removed` 不变并报告原因。
- **保留状态的取消**：`keep` 只阻止后台清理，手动 `Retry cleanup` 同样尊重 `keep` 并保留为 `CLEANUP_KEPT`，需先 `Allow cleanup` 才能再次执行完整清理检查。清理状态存储不可用时，保持类动作以 `CLEANUP_STATE_UNAVAILABLE` 失败关闭，直到重启重新加载。
- **配额与本地 mirror 安全**：远端保留配额（`quotaGiB`）判定只使用完整的远端测量（`remoteComplete`）；本地测量仅展示、失败不阻止远端配额清理，远端配额清理只调用远端工作树清理，不触碰本地 mirror。`enforce-quota` 按范围单飞，逐条删除前重读设置与当前记录，设置变化、取消、测量不完整或清理失败都会停止后续删除。本地镜像配额（`localMirrorQuotaGiB`）是独立的自动清理路径：按设置作用域统计本地占用，本地测量不完整（未知大小或引用不可核验）时失败关闭，不删除任何本地镜像；仅处理远端工作树已确认移除、未永久保留、未被任何已注册工作区 / 其它会话 / 终端引用且唯一匹配的本地镜像，0 字节 mirror 不作为候选；删除前重读设置与记录，设置变化即停止，结果仅在内存保留最近一次，且自动路径不反向触发避免递归。
- **本地镜像显式清理保护**：`cleanup-local` 只对已归档会话中 `phase` / `remoteState` / `status` 均为 `removed` 的记录生效；要求来源工作区 `localMirrorCleanup` 解析为 `true`、记录未 `keep`、`localMirror` 非空且唯一，且该目录未被任何已注册工作区或其它会话引用（`LOCAL_MIRROR_IN_USE`），并以 `deleteSessions: false`、`force: false` 调用 `dshRemote.deleteRemoteWorkspace`；开关默认 `false`，设置不可用或开关关闭一律失败关闭，不删除 mirror；它与独立的本地镜像配额（`localMirrorQuotaGiB`）自动清理路径互不依赖，自动清理不要求该开关为 `true`，但沿用同一套唯一性与引用校验（包括其它会话与终端）。
- **恢复不补写基线**：受限恢复只补发 `created.json`，不写也不补写 `base.json`；若恢复出的树缺少可核验基线，后续清理因 `WORKTREE_BASE_UNKNOWN` 保留工作树。
- **独立 SSH 不接管会话**：SSH provider 只替换远端 Git / 工作树传输；目标会话建立与本地 mirror 仍依赖 `dsh-remote`。
- **只读 Agent 工具不切换执行环境**：`remote_enter_worktree` / `remote_exit_worktree` 不会切换 cwd 或 host，也不创建或切换工作树；子 Agent 继承 cwd 后仍按自身会话身份独立验证。
- **单脚本阶段粒度**：远端准备仍由一段非流式 SSH shell 脚本执行，Host 只能按调用边界报告阶段：`submodules` 不会出现 `running`，只在脚本返回后标记为 `done` / `failed` / `skipped`；脚本内的前置检查或错误可能导致过程中短暂显示 `checkout` 为 `running`，失败后界面再按错误码归位到真实失败阶段（如 `prepare`）。复用已有工作树或未启用子模块时，未执行阶段以跳过原因显示（`already-created` / `disabled`）。
- **未真实验收**：T01–T12 仍均未完成真实 Host / GUI / 真实会话验收，当前会话也未重启 Host；`npm test` 当前 595 项中 593 项为单元 / 夹具 / Mock 测试、2 项为真实 Git Bash/git 合成仓库子模块用例（remote 158、session 90、host 31、client 87、cleanup 82、config 56、ssh 26、execution 12、tools 17、space 36），只证明实现自洽，不替代真实环境验收。项目外另有真实 Linux 脚本级远端复验（P1 阶段 3 个清理事务场景 40 项检查；P2 阶段构建 7 个场景 86 项检查：`baseBranch`、detached、子模块、干净删除、脏 / 未合并保留（旧构建语义）、损坏墓碑、复用），但 P2 阶段证据对应 P2 加固及清理 / 恢复语义对齐前的旧构建，当前构建（含 SSH 同机端点校验、投递绑定复核、恢复工作树、P3 设置页 / 空间与配额 / 本地镜像清理，以及清理 / 恢复语义对齐官方 worktree）尚未重跑脚本级复验；P3 新增或调整的原生设置页工作树总览、设置编辑与字段清除、空间测量、配额自动清理、本地镜像显式清理、`archiveCleanup`、`quotaGiB`、`localMirrorCleanup`、`phase` / `remoteState` / `localState` 记录与通知忽略、客户端配额整数校验、配额停止原因提示与切换工作区后的过期设置响应丢弃，以及既有的恢复、SSH 同机校验、投递绑定复核、`remoteBound` 入口资格、只读 cleanup 列表路由等，目前均只有 Mock 单元测试与静态检查；P4 新增或调整的 `conversation.input.dock` 输入区阶段卡片、`state.progress` 四阶段进度与 `state.attemptHistory` 尝试历史、失败阶段归因与 `Retry` / `Discard` 收尾动作迁移、旧选项与会话头去重、`onStage` 观测与子模块阶段结果、`cancelled` 后从选项重新勾选布防同样只有 Mock 单元测试与静态检查；P5 配置页呈现层优化（用途简介、筛选与范围提示、无记录 / 筛选无匹配两种空态、七字段分组与中英帮助、应用范围与继承 / 覆盖 / 已覆盖（待保存）/ 待保存草稿标记、`archiveCleanup` 关闭后归档不自动清理但配额仍可能删除的说明、底部版本说明、未保存状态与仅清空本地草稿的「放弃修改」、配额未启用与按钮禁用原因、行内两层信息与操作 `title` 解释（含 `Dismiss` 仅忽略提示、不删除工作树或文件且列表仍显示））同样只有 Mock 单元测试与静态检查，未做真实 Host / GUI 验收。P6 本地镜像配额（`localMirrorQuotaGiB` 全局 / 工作区覆盖、自动清理门禁与失败关闭、0 字节与保留项、最近结果仅内存、设置页帮助与状态展示、Host 触发点与同一 Session 手动 / 自动本地清理串行化 / 幂等）同样只有 Mock 单元测试与静态检查，当前构建的 `npm run build` / `npm run check` 通过、`npm test` 595/595，但未做真实 Host / GUI、真实 dsh-remote 删除或真实终端引用场景验收，不构成真实验收证据。完整状态与边界见 [docs/verification.md](docs/verification.md)。

## 仓库约定

本仓库面向公开发布，只包含通用代码、文档、测试与合成示例。请勿提交真实路径、服务器信息、真实会话、凭据或本地环境文件；更多约束见 [AGENTS.md](AGENTS.md)。
