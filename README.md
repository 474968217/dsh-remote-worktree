# dsh-remote-worktree

DeepSeek Harness（DSH）的实验性插件原型：为远程工作区中的会话创建独立的 Git 工作树。在新建会话页勾选“新建工作树（New worktree）”后，首条消息会先等待远端工作树与目标会话就绪，再在目标工作树中执行；普通新会话不受影响。该入口只在会话工作目录位于已知 dsh-remote 本地 mirror 时显示，本地工作区与非 dsh-remote 空白会话隐藏入口。

> 当前版本为 `0.1.0-alpha.0` 原型。验收状态、限制与已知缺口以 [docs/verification.md](docs/verification.md) 为准；T01–T12 目前均未完成真实 Host / GUI 验收；`npm test` 为使用合成数据与 Mock / 合成 subprocess 的单元测试，另有项目外的真实 Linux 脚本级远端复验（见 [docs/verification.md](docs/verification.md)），二者均不替代真实验收。

## 功能概览

- **会话级远程工作树**：为满足条件的会话在远端仓库创建独立工作树与分支，并在本地保留对应 mirror；目标会话绑定到该 mirror 后由 DSH 远程工作区继续处理。
- **首条消息门禁**：勾选 New worktree 后，在目标工作树与目标会话就绪前扣住来源消息；失败、阻塞或取消时不会错误投递。每次投递尝试（含重试）在继承权限与发送任何 prompt 之前，都会重新核对目标会话 cwd 与 `dsh-remote` 本地 mirror 绑定（经公开 `fs` 服务规范化后严格比较）；记录缺失、会话不可读、cwd 不符或 mirror 不可用分别以 `TARGET_BINDING_UNVERIFIED` / `TARGET_SESSION_UNREADABLE` / `TARGET_CWD_MISMATCH` / `MIRROR_UNAVAILABLE` 阻断，且不提示、不归档目标。
- **交接与归档**：交接完成后可归档已清空的来源会话；目标会话被归档时，由清理协调器判断是否移除远端工作树（只移除工作树，插件分支永不删除，无论是否已合并）：绑定不明、占用、未提交、含子模块或无法核验所有权等情况一律保留工作树并给出原因。
- **入口资格（`remoteBound`）**：Host 的 `state` 读取（`GET` 查询参数 `sessionId` 或 `POST` `action: state`）额外返回布尔 `remoteBound`，只读解析会话 cwd 是否落入已知 `dsh-remote` 本地 mirror（不检查远端仓库是否为 Git、不泄露路径、不打开 SSH、不修改状态）；Client 仅在空闲且未布防的远程 mirror 会话中显示 `New worktree`，本地 / 非 dsh-remote 会话隐藏入口，已布防或已开始的交接保留控件。远程 mirror 中非 Git 仓库仍会出现该选项，但首条消息在创建阶段失败阻断且不回退来源仓库。
- **保留与清理（`keep` / `unkeep`）**：会话头提供 `Retry cleanup`、`Dismiss` 与 `Keep permanently`；永久保留的记录会阻止后台清理，`Allow cleanup` 可释放保留并重新检查。
- **全局清理面板**：`shell.overlay` 槽位（id `remote-worktree.cleanup`）提供全局清理面板，与 `GET /dsh-remote-worktree/cleanup` 只读路由配合（该路由同样受 Web 路由鉴权与 Connection `/api` owner 边界保护，返回按 `updatedAt` 倒序的持久清理记录）。面板只列 `pending` / `retained` / `blocked` 记录（`removed` 不进面板，恢复仍在未归档目标会话头），逐条提供 `Retry cleanup`、`Keep permanently` / `Allow cleanup` 与 `Dismiss`；面板动作单飞、轮询不并发，动作或列表读取失败时保留上次列表并显示通用提示。
- **恢复工作树（`restore`）**：清理记录为 `removed` 时会话头提供 `Restore worktree`；仅支持记录的 `dsh-remote` 执行快照且必须记录有 `machineId`。恢复在远端锁内重读并核验所有权记录、基线与墓碑：路径与分支均不存在时以不带 `--force` 的 `git worktree add -b <branch> <path> <baseCommit>` 重建；分支仍存在且未被其它树占用时，验证 `baseCommit` 是分支祖先并以非强制 `git worktree add <path> <branch>` 重新挂接、保留分支已有提交（HEAD 等于分支 ref，不再要求 HEAD 等于 `baseCommit`）；树已存在时只接受校验通过的同一棵干净树（中断恢复幂等采纳）；恢复不执行 reset / force / 删除分支。随后重新校验 / 建立本地 mirror（返回的 `machineId` 或 `remotePath` 缺失 / 为空或不符时以 `WORKTREE_MIRROR_MISMATCH` 失败关闭）与目标会话 cwd，移除墓碑并把记录置为 `retained`（`WORKTREE_RESTORED`）。占用、脏、基线失联、身份不明、记录损坏或离线等情况失败关闭并保持 `removed`。
- **会话头快捷动作**：提供 `Open`（经公开工作区服务打开目标会话）、`Copy path` 与 `Copy local mirror`；复制或打开失败时显示临时提示，不改变状态快照。
- **配置分层**：按默认 ← global ← workspace 合并 `executionMode`、`sshAlias`、`submodules` 与 `baseBranch`，保存在 profile 目录的 `dsh-remote-worktree/settings.json`。
- **执行 provider**：`dsh-remote` 复用远程工作区绑定；`ssh` 使用系统 `ssh` 只传输远端 Git / 工作树命令。独立 SSH **不托管、也不接管 Agent 会话**，目标会话仍由 `dsh-remote` 建立。SSH 别名在该执行的 SSH 探测或首个远端 Git / 工作树命令前（含交接探测、归档按设置解析时的探测、创建 / 清理 / 恢复 runner）经系统 `ssh -G` 解析 host / port / user，必须与来源 `dsh-remote` 目标完全一致且未配置 `ProxyCommand` / `ProxyJump`，否则以 `SSH_ENDPOINT_UNRESOLVED` / `SSH_ENDPOINT_MISMATCH` / `SSH_ENDPOINT_UNVERIFIED` 失败关闭。
- **`baseBranch` 与子模块**：可指定基准分支并校验其未变化；启用 `submodules` 时在创建阶段初始化子模块，失败时不发布创建记录。
- **只读 Agent 工具**：`remote_worktree_status`、`remote_enter_worktree`、`remote_exit_worktree` 按调用会话自己的目录独立验证绑定；工具只读，不修改 cwd、host 或文件，不创建或切换工作树。
- **Locale**：内置中英文词典；存在 Locale 服务时注册 `remote-worktree` 词典，缺失或注册失败时回退内置英文。

## 环境要求

- DSH `^0.4.0-rc.1`。
- 已安装并可用的 `dsh-remote` 插件：目标会话、本地 mirror 与恢复工作树时的 mirror 重建依赖它建立；即使选择独立 SSH provider，目标会话的建立仍需要该能力。
- 独立 SSH 模式：远端为 Linux，且具备 `git` 与 `flock`；本地系统 `ssh` 可用并已配置目标别名，且 `ssh -G <alias>` 解析出的 host / port / username 必须与来源 `dsh-remote` 目标一致（不支持 `ProxyCommand` / `ProxyJump`），否则失败关闭。插件不会读取或保存 SSH 配置与凭据。

## 构建与测试

```sh
npm run check   # TypeScript 类型检查
npm run build   # 生成 dist/
npm test        # 单元测试（Mock / 合成 subprocess），测试导入构建产物，因此需先 build
npm pack --dry-run  # 触发 prepack 构建并核对发布内容
```

`npm test` 全部使用合成数据与 Mock / 合成 subprocess（不执行真实 shell / Git / SSH），只证明实现自洽，不替代真实环境验收；项目外的真实 Linux 脚本级远端复验（仅调用构建产物的远端公共函数）记录见 [docs/verification.md](docs/verification.md)，同样不替代真实 Host / GUI 验收。

## 安装

这是一个带 `cordis.patch.yml` 的 DSH 插件 bundle，发布内容只包含 `dist/`、`cordis.patch.yml`、`locale/*.json` 与 `package.json`（声明了 `./` 服务端入口、`./client` 客户端入口与 `./locale/*.json`）。将打包产物或源码目录作为插件 bundle 加入 DSH profile 即可由 DSH 加载；具体安装方式以所用 DSH 版本的插件管理说明为准。

## 配置

配置文件位于 profile 目录下的 `dsh-remote-worktree/settings.json`（格式 v1）：

```json
{
  "version": 1,
  "global": {
    "executionMode": "auto",
    "sshAlias": "",
    "submodules": false,
    "baseBranch": ""
  },
  "workspaces": {
    "example-workspace": {
      "executionMode": "ssh",
      "sshAlias": "demo-host"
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

- 合并顺序：默认 ← global ← workspace；workspace 同名字段覆盖 global，清空 workspace 层键后回退。
- 只有上述四个字段会被接受；未知字段、未知版本、损坏 JSON 或读取失败一律以 `SETTINGS_UNAVAILABLE` 失败关闭，且不覆盖原文件。
- 更新串行执行，合并后写入同目录临时文件再原子 `rename`；写失败抛 `SETTINGS_WRITE_FAILED`，保留原文件与内存中的旧值。
- 配置可通过 Host 的 `settings` 路由读取与更新（`GET` 读取当前设置与解析结果；`POST` 只接受 `scope`、`workspaceId`、`patch`）。该路由与交接路由一样同时受 Web 路由鉴权与 Connection 的 `/api` owner 边界保护，并受 64KB UTF-8 请求体上限约束。
- 解析结果、执行设置与 `baseBranch` 会在交接时冻结到记录快照中，重试沿用同一快照；后续设置更新只影响新的交接选择。

## 使用流程（合成示例）

以下示例均为虚构数据：远端主机 `example.org`，来源仓库 `/work/demo`，工作区标识 `example-workspace`。

1. 在已有远程工作区的会话中，从 New Session 页勾选 **New worktree**（仅当会话目录位于已知 `dsh-remote` 本地 mirror 时显示该入口；本地 / 非 dsh-remote 空白会话不显示）。若来源在远程 mirror 内但不是远端 Git 仓库，勾选仍会出现，首条消息在创建阶段失败阻断且不回退来源仓库。
2. 发送首条消息：插件在远端的 `example.org` 上为来源仓库 `/work/demo` 创建会话专属工作树与分支，建立目标会话并绑定其本地 mirror，然后把消息交接给目标会话。
3. 之后在目标会话中工作；会话头的状态显示交接与清理进展，需要时可打开目标会话、复制远端路径或本地 mirror。
4. 当目标会话被归档时：干净的工作树会被自动移除（只执行不带 `--force` 的 `git worktree remove`，插件分支永不删除，不因分支未合并保留子树）；存在未提交改动、子模块、活跃占用或无法核验所有权的树会被保留并说明原因。
5. 不希望后台清理时点击 **Keep permanently**；需要重新允许清理时点击 **Allow cleanup**。手动 `Retry cleanup` 会忽略 `keep` 并重新执行完整检查。全局清理面板对仍持有工作树的 `pending` / `retained` / `blocked` 记录提供相同动作，不显示 `removed` 记录。
6. 已清理为 `removed` 的工作树可在会话头点击 **Restore worktree** 显式恢复（仅支持 `dsh-remote` 执行记录且需通过所有权、占用与干净校验）；恢复成功记录回到 `retained`，需待目标会话再次归档后才可再次清理。`removed` 记录不进入全局清理面板，恢复入口保持在未归档目标会话头。

## 安全边界与已知限制

- **失败关闭**：绑定不明、所有权或基线不可核验、缺少 DSH 服务能力、配置不可用、SSH 探测失败等情况会阻止或保留任务，不回退到来源仓库。
- **清理安全**：远端删除只执行不带 `--force` 的 `git worktree remove -- <path>`，永不删除插件分支，不因分支未合并保留子树；在锁内重新核验所有权记录、基线与干净状态。子模块判定对齐官方 worktree：对存在的树执行 `git -C <path> rev-parse --git-path modules`（失败或空输出按失败关闭保留），相对路径按工作树解析，仅当该 Git 管理目录实际存在（`-e` 或悬空符号链接 `-L`）时以 `WORKTREE_SUBMODULE` 保留，不再检查 `.gitmodules` 或 `git submodule status`。删除前仍无 `--force`，Git 自身可能拒绝删除包含子模块元数据的树（例如未初始化但已提交 `.gitmodules` / gitlink 的树），此时由 `WORKTREE_REMOVE_FAILED` 保留，不属于预检的 `WORKTREE_SUBMODULE`，也不能改用 force。
- **删除与显式恢复**：取消归档只取消尚未开始的 `pending` 清理并保留为 `retained`；远端删除完成后记录为 `removed`，取消归档或 `Retry cleanup` 本身不会自动恢复。`removed` 记录提供 `Restore worktree` 显式恢复：仅当执行快照为 `dsh-remote` 且记录了 `machineId`，并在远端锁内通过所有权记录、基线、墓碑与路径 / 分支 / 干净状态校验时才重建或重新挂接——分支不存在时以非强制 `git worktree add -b <branch> <path> <baseCommit>` 重建；分支仍存在且未被其它树占用时验证基线是分支祖先并以 `git worktree add <path> <branch>` 重新挂接、保留分支已有提交；树已存在时幂等采纳同一棵干净树（HEAD 等于分支 ref、基线是 HEAD 祖先）；不执行 reset / force / 删除分支。随后重新校验 mirror 与目标会话 cwd，成功后移除墓碑并置为 `retained`（`WORKTREE_RESTORED`）；占用、脏、基线失联、身份或记录不符、SSH 执行快照、离线等失败保持 `removed` 不变并报告原因。
- **保留状态的取消**：`keep` 只阻止后台清理；手动清理会忽略 `keep`。清理状态存储不可用时，保持类动作以 `CLEANUP_STATE_UNAVAILABLE` 失败关闭，直到重启重新加载。
- **恢复不补写基线**：受限恢复只补发 `created.json`，不写也不补写 `base.json`；若恢复出的树缺少可核验基线，后续清理因 `WORKTREE_BASE_UNKNOWN` 保留工作树。
- **独立 SSH 不接管会话**：SSH provider 只替换远端 Git / 工作树传输；目标会话建立与本地 mirror 仍依赖 `dsh-remote`。
- **只读 Agent 工具不切换执行环境**：`remote_enter_worktree` / `remote_exit_worktree` 不会切换 cwd 或 host，也不创建或切换工作树；子 Agent 继承 cwd 后仍按自身会话身份独立验证。
- **未真实验收**：T01–T12 仍均未完成真实 Host / GUI / 真实会话验收。`npm test` 现为 443 个 Mock / 合成 subprocess 单元用例（remote 147；其余 session 77 / host 23 / client 55 / cleanup 52 / config 34 / ssh 26 / execution 12 / tools 17）；项目外另有真实 Linux 脚本级远端复验（P1 阶段 3 个清理事务场景 40 项检查；P2 阶段构建 7 个场景 86 项检查：`baseBranch`、detached、子模块、干净删除、脏 / 未合并保留（旧构建语义）、损坏墓碑、复用），但 P2 阶段证据对应 P2 加固及清理 / 恢复语义对齐前的旧构建，当前构建（含 SSH 同机端点校验、投递绑定复核、恢复工作树、静态评审修复与清理 / 恢复语义对齐官方 worktree）尚未重跑脚本级复验，且恢复、SSH 同机校验（含归档 SSH 探测）、投递绑定复核、`remoteBound` 入口资格、只读 cleanup 列表路由与全局清理面板（含动作单飞、失败保留列表）目前只有 Mock 单元测试与静态检查。完整状态见 [docs/verification.md](docs/verification.md)。

## 仓库约定

本仓库面向公开发布，只包含通用代码、文档、测试与合成示例。请勿提交真实路径、服务器信息、真实会话、凭据或本地环境文件；更多约束见 [AGENTS.md](AGENTS.md)。
