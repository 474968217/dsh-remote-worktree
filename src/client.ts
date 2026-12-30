/**
 * Client half of the plugin: the New Session option that arms a handoff before the Session's first
 * message, and the Session header entry that follows a handoff and settles a held message. This
 * file is a classic script for the Client Module Loader, so it holds no import and no export; its
 * tests reach it through `globalThis.__dshRemoteWorktreeClient`.
 */
(function () {
  const PACKAGE_ID = 'dsh-remote-worktree'
  const ROUTE = '/dsh-remote-worktree/handoff'
  const CLEANUP_ROUTE = '/dsh-remote-worktree/cleanup'
  const SETTINGS_ROUTE = '/dsh-remote-worktree/settings'
  const SPACE_ROUTE = '/dsh-remote-worktree/space'
  const POLL_MS = 2000
  const COPY_NOTE_MS = 3000
  const LOCALE_NS = 'remote-worktree'
  const IDLE_SNAPSHOT = { state: null, cleanup: null, remoteBound: false, busy: false, error: null }
  const REQUEST_TIMEOUT_MS = 30000
  const SETTING_FIELDS = [
    'archiveCleanup',
    'quotaGiB',
    'localMirrorCleanup',
    'localMirrorQuotaGiB',
    'baseBranch',
    'submodules',
    'executionMode',
    'sshAlias',
  ]
  const EXECUTION_MODES = ['auto', 'dsh-remote', 'ssh']
  const MAX_QUOTA_GIB = 1048576
  type Translate = (key: string, params?: Record<string, string | number>) => string
  /** Every word this Client renders itself; the dictionaries register through the public Locale service. */
  const STRINGS: Record<'en' | 'zh', Record<string, string>> = {
    en: {
      'option.newWorktree': 'New worktree',
      'option.blockReason': 'Preparing the remote worktree for this Session.',
      'option.blockUnavailable': 'This Client cannot hold the composer, so a remote worktree cannot be requested here.',
      'phase.idle': 'Remote worktree',
      'phase.armed': 'Armed',
      'phase.holding': 'Transferring',
      'phase.delivered': 'Delivered',
      'phase.failed': 'Held',
      'phase.blocked': 'Blocked',
      'phase.cancelled': 'Discarded',
      'phase.aborted': 'Aborted',
      'cleanup.pending': 'Cleanup pending',
      'cleanup.retained': 'Worktree kept',
      'cleanup.blocked': 'Cleanup blocked',
      'cleanup.removed': 'Worktree cleared',
      'cleanup.keptPermanently': 'Worktree kept permanently',
      'cleanup.panelTitle': 'Worktree cleanup',
      'cleanup.listFailed': 'Could not refresh the cleanup list.',
      'cleanup.actionFailed': 'The cleanup request failed.',
      'action.retry': 'Retry',
      'action.discard': 'Discard',
      'action.retryCleanup': 'Retry cleanup',
      'action.restore': 'Restore worktree',
      'action.dismiss': 'Dismiss',
      'action.keep': 'Keep permanently',
      'action.unkeep': 'Allow cleanup',
      'action.open': 'Open',
      'action.copyPath': 'Copy path',
      'action.copyMirror': 'Copy local mirror',
      'copy.copied': 'Copied',
      'copy.failed': 'Could not copy to the clipboard.',
      'open.failed': 'Could not open the target Session.',
      'progress.title.holding': 'Preparing the remote worktree',
      'progress.title.failed': 'Could not prepare the remote worktree',
      'progress.title.blocked': 'Remote worktree preparation blocked',
      'progress.title.aborted': 'Remote worktree preparation aborted',
      'progress.stage.prepare': 'Prepare remote worktree',
      'progress.stage.checkout': 'Fetch / check out files',
      'progress.stage.submodules': 'Initialize submodules',
      'progress.stage.bind': 'Bind Session',
      'progress.skip.disabled': 'Submodules disabled',
      'progress.skip.already-created': 'Already created',
      'progress.state.pending': 'Waiting',
      'progress.state.running': 'In progress',
      'progress.state.done': 'Done',
      'progress.state.failed': 'Failed',
      'progress.state.skipped': 'Skipped',
      'progress.history': 'Attempt history',
      'progress.outcome.delivered': 'Delivered',
      'progress.outcome.failed': 'Failed',
      'progress.outcome.blocked': 'Blocked',
      'progress.outcome.cancelled': 'Cancelled',
      'progress.outcome.aborted': 'Aborted',
      'settings.title': 'Remote worktree',
      'settings.close': 'Close',
      'tabs.worktrees': 'Worktrees',
      'tabs.settings': 'Settings',
      'page.loading': 'Loading worktree state…',
      'page.description': 'Review remote worktrees, their cleanup state, and the settings that control them.',
      'page.loadingWorktrees': 'Loading worktree list…',
      'page.loadingSettings': 'Loading settings…',
      'page.refresh': 'Refresh',
      'page.workspaceFilter': 'Source workspace',
      'page.workspaceFilterHint': 'Filters by source workspace',
      'page.allWorkspaces': 'All workspaces',
      'page.cleanupFailed': 'Could not refresh the worktree list.',
      'page.spaceFailed': 'Could not refresh the worktree summary.',
      'page.actionFailed': 'The worktree request failed.',
      'page.noWorktrees': 'No worktrees are recorded yet.',
      'page.noWorktreesHint': 'Records appear after a Session creates or archives a remote worktree.',
      'page.noFilteredWorktrees': 'No records match the current filter.',
      'page.noFilteredWorktreesHint': 'Switch the source workspace filter to see other records.',
      'page.summary.pending': 'Pending',
      'page.summary.retained': 'Retained',
      'page.summary.blocked': 'Blocked',
      'page.summary.remoteSize': 'Remote measured',
      'page.summary.localSize': 'Local measured',
      'page.summary.measuredAt': 'Measured at',
      'page.summary.incomplete': 'incomplete',
      'page.summary.unknown': 'unknown',
      'page.quota': 'Quota',
      'page.quotaOver': 'over quota',
      'page.quotaNotEnabled': 'Not enabled',
      'page.quotaNotEnabledHint': 'Set a retention quota greater than 0 in Settings to enable quota cleanup.',
      'page.enforceQuota': 'Enforce quota',
      'page.enforceQuotaDisabledReason': 'Enable a quota in Settings to enforce it.',
      'page.quotaEnforced': 'Quota cleanup finished.',
      'page.quotaDisabled': 'Quota cleanup did not run because the quota is disabled.',
      'page.quotaWithin': 'Quota cleanup finished; usage is within the quota.',
      'page.quotaIncomplete': 'Quota cleanup stopped because the remote measurement is incomplete.',
      'page.quotaNoCandidates': 'Quota cleanup finished; no eligible worktree could be removed.',
      'page.quotaSettingsChanged': 'Quota cleanup stopped because the worktree settings changed.',
      'page.quotaCancelled': 'Quota cleanup was cancelled.',
      'page.quotaCleanupFailed': 'Quota cleanup stopped because a cleanup action failed.',
      'page.localQuota': 'Local mirror quota',
      'page.localQuotaOver': 'over quota',
      'page.localQuotaUsed': 'used',
      'page.localQuotaNotEnabledHint': 'Set a local mirror quota greater than 0 in Settings to clean local mirrors automatically.',
      'page.localEnforcement': 'Last auto cleanup',
      'page.localEnforcementRemoved': 'removed',
      'page.localEnforcementRetained': 'kept',
      'page.localEnforcementStopped': 'stopped',
      'page.localEnforcementReason.done': 'finished',
      'page.localEnforcementReason.disabled': 'quota is off',
      'page.localEnforcementReason.within': 'usage is within the quota',
      'page.localEnforcementReason.incomplete': 'measurement is incomplete',
      'page.localEnforcementReason.noCandidates': 'no eligible local mirror',
      'page.localEnforcementReason.settingsChanged': 'settings changed',
      'page.localEnforcementReason.cancelled': 'cancelled',
      'page.localEnforcementReason.failed': 'a cleanup failed',
      'row.sourceWorkspace': 'Source workspace',
      'row.sourceWorkspaceUnknown': 'Unknown source workspace',
      'row.repository': 'Repository',
      'row.branch': 'Branch',
      'row.phase': 'Phase',
      'row.remote': 'Remote',
      'row.local': 'Local',
      'row.keep': 'Permanent keep',
      'row.keepSet': 'yes (excluded from cleanup)',
      'row.keepUnset': 'no',
      'row.reason': 'Reason',
      'row.localReclaimed': 'Local cleanup complete',
      'row.phaseHint.active': 'In use by the current Session.',
      'row.phaseHint.archived': 'The Session has ended; this remote worktree is kept until cleaned up.',
      'row.phaseHint.restoring': 'Being brought back for use.',
      'row.phaseHint.removed': 'The remote worktree is gone; the local mirror may still exist.',
      'row.actionTitle.cleanup': 'Retry cleaning up the remote worktree.',
      'row.actionTitle.keep': 'Exclude this worktree from automatic and quota cleanup.',
      'row.actionTitle.unkeep': 'Remove the permanent keep so this worktree can be cleaned up again.',
      'row.actionTitle.dismiss': 'Marks the cleanup notice for this record as dismissed; the worktree and its files are not deleted.',
      'row.actionTitle.restore': 'Brings this worktree back for use.',
      'row.actionTitle.cleanup-local': 'Deletes the local mirror on this machine. Available only for removed worktrees when local mirror cleanup is enabled and the worktree is not kept.',
      'phase.worktree.active': 'Active',
      'phase.worktree.archived': 'Archived',
      'phase.worktree.restoring': 'Restoring',
      'phase.worktree.removed': 'Removed',
      'state.present': 'Present',
      'state.removed': 'Removed',
      'state.unknown': 'Unknown',
      'state.not-applicable': 'Not applicable',
      'action.cleanLocal': 'Clean local mirror',
      'settings.scope': 'Apply to',
      'settings.global': 'Global',
      'settings.workspace': 'Workspace',
      'settings.scopeGlobal': 'All workspaces (global)',
      'settings.scopeWorkspace': 'Single workspace',
      'settings.scopeSwitchHint': 'Switching the scope discards unsaved changes.',
      'settings.pickWorkspace': 'Select a workspace',
      'settings.loadFailed': 'Could not load the worktree settings.',
      'settings.unavailable': 'The worktree settings are unavailable; settings cannot be read or changed.',
      'settings.corrupt': 'The worktree settings file is damaged; it is not overwritten. Fix the file before editing settings.',
      'settings.conflict': 'The settings changed since this page read them. Your draft is kept; the latest settings were loaded.',
      'settings.saveFailed': 'Could not save the worktree settings.',
      'settings.invalid': 'The worktree settings contain an unsupported or invalid value.',
      'settings.invalidNumber': 'Quota must be a non-negative whole number of GiB.',
      'settings.saved': 'Worktree settings saved.',
      'settings.save': 'Save settings',
      'settings.saveOverride': 'Save overrides',
      'settings.inherit': 'Inherit',
      'settings.inherited': 'Inherited',
      'settings.inheritedGlobal': 'Inherited from global settings',
      'settings.inheritedDefault': 'Inherited from default',
      'settings.overridden': 'Overridden',
      'settings.overriddenPending': 'Overridden (pending save)',
      'settings.pendingSave': 'Pending save',
      'settings.pendingSaveHint': 'Saving makes this a workspace override.',
      'settings.inheritTitle': 'Clears the workspace override for this field and returns to inheriting.',
      'settings.noWorkspace': 'No workspace is available for workspace settings.',
      'settings.noChanges': 'Change a field to enable saving.',
      'settings.unsavedChanges': 'Unsaved changes',
      'settings.discardDraft': 'Discard changes',
      'settings.discardDraftTitle': 'Discard the unsaved changes without contacting the Host.',
      'settings.revision': 'Revision',
      'settings.revisionHint': 'Used to detect concurrent changes.',
      'settings.group.cleanup': 'Cleanup & space',
      'settings.group.cleanupHint': 'Controls when remote worktrees are cleaned up and how much space they may use.',
      'settings.group.creation': 'Creation',
      'settings.group.creationHint': 'Usually safe to leave at the defaults.',
      'settings.field.archiveCleanup': 'Archive cleanup',
      'settings.field.quotaGiB': 'Retention quota (GiB)',
      'settings.field.localMirrorCleanup': 'Clean local mirror',
      'settings.field.localMirrorQuotaGiB': 'Local mirror quota (GiB)',
      'settings.field.baseBranch': 'Base branch',
      'settings.field.submodules': 'Submodules',
      'settings.field.executionMode': 'Execution mode',
      'settings.field.sshAlias': 'SSH alias',
      'settings.help.archiveCleanup': 'Automatically cleans up the remote worktree after archiving. Turning this off skips cleanup on archive; an enabled retention quota may still remove archived worktrees.',
      'settings.help.quotaGiB': 'Upper limit in whole GiB; 0 means no limit.',
      'settings.help.localMirrorCleanup': 'Off by default. When enabled, only allows cleaning the local mirrors of removed records manually.',
      'settings.help.localMirrorQuotaGiB': 'Counts total local mirror usage within the current settings scope: global counts every mirror, while a workspace override counts only mirrors from that workspace. 0 turns it off. Above the quota, only local mirrors whose remote worktree is confirmed removed, not kept permanently, and not referenced by another workspace or Session are cleaned. Independent of the manual Clean local mirror switch.',
      'settings.help.baseBranch': 'Branch to base new worktrees on; leave empty to use the current branch.',
      'settings.help.submodules': 'Also initializes submodules; this can be slow.',
      'settings.help.executionMode': 'Auto prefers dsh-remote and falls back to SSH only when it is unavailable.',
      'settings.help.sshAlias': 'SSH alias only; no SSH configuration or credentials are stored.',
      'settings.mode.auto': 'Auto',
      'settings.mode.dsh-remote': 'dsh-remote',
      'settings.mode.ssh': 'SSH',
    },
    zh: {
      'option.newWorktree': '新建工作树',
      'option.blockReason': '正在为当前会话准备远程工作树。',
      'option.blockUnavailable': '此客户端无法占用输入区，不能在这里请求远程工作树。',
      'phase.idle': '远程工作树',
      'phase.armed': '已启用',
      'phase.holding': '传输中',
      'phase.delivered': '已交付',
      'phase.failed': '已暂留',
      'phase.blocked': '已阻塞',
      'phase.cancelled': '已丢弃',
      'phase.aborted': '已中止',
      'cleanup.pending': '清理待处理',
      'cleanup.retained': '工作树已保留',
      'cleanup.blocked': '清理受阻',
      'cleanup.removed': '工作树已清除',
      'cleanup.keptPermanently': '工作树已永久保留',
      'cleanup.panelTitle': '工作树清理',
      'cleanup.listFailed': '无法刷新清理列表。',
      'cleanup.actionFailed': '清理请求失败。',
      'action.retry': '重试',
      'action.discard': '丢弃',
      'action.retryCleanup': '重试清理',
      'action.restore': '恢复工作树',
      'action.dismiss': '忽略',
      'action.keep': '永久保留',
      'action.unkeep': '允许清理',
      'action.open': '打开',
      'action.copyPath': '复制路径',
      'action.copyMirror': '复制本地镜像',
      'copy.copied': '已复制',
      'copy.failed': '无法复制到剪贴板。',
      'open.failed': '无法打开目标会话。',
      'progress.title.holding': '正在准备远端工作树',
      'progress.title.failed': '远端工作树准备失败',
      'progress.title.blocked': '远端工作树准备受阻',
      'progress.title.aborted': '远端工作树准备已中止',
      'progress.stage.prepare': '准备远端工作树',
      'progress.stage.checkout': '获取/检出文件',
      'progress.stage.submodules': '初始化子模块',
      'progress.stage.bind': '绑定会话',
      'progress.skip.disabled': '子模块未启用',
      'progress.skip.already-created': '工作树已存在',
      'progress.state.pending': '等待',
      'progress.state.running': '进行中',
      'progress.state.done': '完成',
      'progress.state.failed': '失败',
      'progress.state.skipped': '已跳过',
      'progress.history': '尝试历史',
      'progress.outcome.delivered': '已交付',
      'progress.outcome.failed': '失败',
      'progress.outcome.blocked': '已阻塞',
      'progress.outcome.cancelled': '已取消',
      'progress.outcome.aborted': '已中止',
      'settings.title': '远程工作树',
      'settings.close': '关闭',
      'tabs.worktrees': '工作树',
      'tabs.settings': '设置',
      'page.loading': '正在加载工作树状态…',
      'page.description': '查看远程工作树及其清理状态，并管理控制它们的设置。',
      'page.loadingWorktrees': '正在加载工作树列表…',
      'page.loadingSettings': '正在加载设置…',
      'page.refresh': '刷新',
      'page.workspaceFilter': '来源工作区',
      'page.workspaceFilterHint': '按来源工作区筛选',
      'page.allWorkspaces': '全部工作区',
      'page.cleanupFailed': '无法刷新工作树列表。',
      'page.spaceFailed': '无法刷新工作树摘要。',
      'page.actionFailed': '工作树请求失败。',
      'page.noWorktrees': '暂无工作树记录。',
      'page.noWorktreesHint': '会话创建或归档远程工作树后，这里会出现记录。',
      'page.noFilteredWorktrees': '当前筛选条件下没有记录。',
      'page.noFilteredWorktreesHint': '可切换来源工作区查看其他记录。',
      'page.summary.pending': '待处理',
      'page.summary.retained': '已保留',
      'page.summary.blocked': '受阻',
      'page.summary.remoteSize': '远端已测',
      'page.summary.localSize': '本地已测',
      'page.summary.measuredAt': '测量时间',
      'page.summary.incomplete': '不完整',
      'page.summary.unknown': '未知',
      'page.quota': '配额',
      'page.quotaOver': '超出配额',
      'page.quotaNotEnabled': '未启用',
      'page.quotaNotEnabledHint': '在设置中将保留配额设为大于 0 即可启用配额清理。',
      'page.enforceQuota': '执行配额清理',
      'page.enforceQuotaDisabledReason': '在设置中启用配额后可用。',
      'page.quotaEnforced': '配额清理已完成。',
      'page.quotaDisabled': '配额未启用，配额清理未执行。',
      'page.quotaWithin': '配额清理已完成，用量未超出配额。',
      'page.quotaIncomplete': '远端测量不完整，配额清理已停止。',
      'page.quotaNoCandidates': '配额清理已完成，没有可移除的候选工作树。',
      'page.quotaSettingsChanged': '工作树设置已变化，配额清理已停止。',
      'page.quotaCancelled': '配额清理已取消。',
      'page.quotaCleanupFailed': '清理动作失败，配额清理已停止。',
      'page.localQuota': '本地镜像配额',
      'page.localQuotaOver': '超出阈值',
      'page.localQuotaUsed': '已用',
      'page.localQuotaNotEnabledHint': '在设置中将本地镜像配额设为大于 0 即可自动清理本地镜像。',
      'page.localEnforcement': '最近自动清理',
      'page.localEnforcementRemoved': '已清理',
      'page.localEnforcementRetained': '已保留',
      'page.localEnforcementStopped': '停止原因',
      'page.localEnforcementReason.done': '已完成',
      'page.localEnforcementReason.disabled': '阈值未启用',
      'page.localEnforcementReason.within': '用量未超过阈值',
      'page.localEnforcementReason.incomplete': '测量不完整',
      'page.localEnforcementReason.noCandidates': '没有可清理的本地镜像',
      'page.localEnforcementReason.settingsChanged': '设置已变化',
      'page.localEnforcementReason.cancelled': '已取消',
      'page.localEnforcementReason.failed': '清理失败',
      'row.sourceWorkspace': '来源工作区',
      'row.sourceWorkspaceUnknown': '未知来源工作区',
      'row.repository': '仓库',
      'row.branch': '分支',
      'row.phase': '阶段',
      'row.remote': '远端',
      'row.local': '本地',
      'row.keep': '永久保留',
      'row.keepSet': '是（不参与清理）',
      'row.keepUnset': '否',
      'row.reason': '原因',
      'row.localReclaimed': '本地回收完成',
      'row.phaseHint.active': '当前会话正在使用。',
      'row.phaseHint.archived': '会话已结束，远端工作树保留到被清理为止。',
      'row.phaseHint.restoring': '正在恢复供使用。',
      'row.phaseHint.removed': '远端工作树已不存在，本地镜像可能仍在。',
      'row.actionTitle.cleanup': '重试清理远端工作树。',
      'row.actionTitle.keep': '不自动清理此工作树，也不参与配额清理。',
      'row.actionTitle.unkeep': '取消永久保留，允许再次清理此工作树。',
      'row.actionTitle.dismiss': '将此记录的清理提示标记为已忽略；不会删除工作树或文件。',
      'row.actionTitle.restore': '恢复此工作树供继续使用。',
      'row.actionTitle.cleanup-local': '删除本机上的本地镜像。仅在已移除、已启用本地镜像清理且未永久保留时可用。',
      'phase.worktree.active': '使用中',
      'phase.worktree.archived': '已归档',
      'phase.worktree.restoring': '恢复中',
      'phase.worktree.removed': '已移除',
      'state.present': '存在',
      'state.removed': '已移除',
      'state.unknown': '未知',
      'state.not-applicable': '不适用',
      'action.cleanLocal': '清理本地镜像',
      'settings.scope': '应用范围',
      'settings.global': '全局',
      'settings.workspace': '工作区',
      'settings.scopeGlobal': '所有工作区（全局）',
      'settings.scopeWorkspace': '单个工作区',
      'settings.scopeSwitchHint': '切换应用范围会清空未保存的修改。',
      'settings.pickWorkspace': '选择工作区',
      'settings.loadFailed': '无法加载工作树设置。',
      'settings.unavailable': '工作树设置不可用，无法读取或修改设置。',
      'settings.corrupt': '工作树设置文件已损坏，未做覆盖。请先修复文件再编辑设置。',
      'settings.conflict': '设置在读取后已发生变化。草稿已保留，已重新加载最新设置。',
      'settings.saveFailed': '无法保存工作树设置。',
      'settings.invalid': '工作树设置包含不支持或无效的值。',
      'settings.invalidNumber': '配额必须是非负的整数 GiB。',
      'settings.saved': '工作树设置已保存。',
      'settings.save': '保存设置',
      'settings.saveOverride': '保存覆盖',
      'settings.inherit': '继承',
      'settings.inherited': '继承自上层',
      'settings.inheritedGlobal': '继承自全局设置',
      'settings.inheritedDefault': '继承自默认值',
      'settings.overridden': '已覆盖',
      'settings.overriddenPending': '已覆盖（待保存）',
      'settings.pendingSave': '待保存',
      'settings.pendingSaveHint': '保存后成为本工作区覆盖。',
      'settings.inheritTitle': '清除本工作区对该字段的覆盖，恢复继承。',
      'settings.noWorkspace': '没有可用的工作区来设置工作区覆盖。',
      'settings.noChanges': '修改字段后才能保存。',
      'settings.unsavedChanges': '未保存修改',
      'settings.discardDraft': '放弃修改',
      'settings.discardDraftTitle': '放弃未保存的修改，不向 Host 发送请求。',
      'settings.revision': '版本',
      'settings.revisionHint': '用于检测同时修改。',
      'settings.group.cleanup': '清理与空间',
      'settings.group.cleanupHint': '控制远程工作树的清理时机和可用空间。',
      'settings.group.creation': '创建方式',
      'settings.group.creationHint': '通常保持默认即可。',
      'settings.field.archiveCleanup': '归档后清理',
      'settings.field.quotaGiB': '保留配额（GiB）',
      'settings.field.localMirrorCleanup': '清理本地镜像',
      'settings.field.localMirrorQuotaGiB': '本地镜像配额（GiB）',
      'settings.field.baseBranch': '基础分支',
      'settings.field.submodules': '子模块',
      'settings.field.executionMode': '执行方式',
      'settings.field.sshAlias': 'SSH 别名',
      'settings.help.archiveCleanup': '归档后自动清理远端工作树；关闭后归档时不会自动清理，但启用的保留配额仍可能删除已归档的工作树。',
      'settings.help.quotaGiB': '保留配额上限，填整数 GiB；0 表示不限制。',
      'settings.help.localMirrorCleanup': '默认关闭；启用后仅允许手动清理已移除记录的本地镜像。',
      'settings.help.localMirrorQuotaGiB': '按当前设置作用域统计本地镜像总占用：全局统计全部镜像，工作区覆盖只统计来自该工作区的镜像。填 0 表示关闭。超过阈值时，仅自动清理远端工作树已确认移除、未永久保留且未被其他工作区或会话引用的本地镜像。与手动清理开关相互独立。',
      'settings.help.baseBranch': '新工作树的基础分支；留空则使用当前分支。',
      'settings.help.submodules': '同时初始化子模块，可能会比较慢。',
      'settings.help.executionMode': '自动优先使用 dsh-remote，不可用时才使用 SSH。',
      'settings.help.sshAlias': '只填写 SSH 别名，不会保存 SSH 配置或凭据。',
      'settings.mode.auto': '自动',
      'settings.mode.dsh-remote': 'dsh-remote',
      'settings.mode.ssh': 'SSH',
    },
  }
  const PHASE_KEYS: Record<string, string> = {
    idle: 'phase.idle',
    armed: 'phase.armed',
    holding: 'phase.holding',
    delivered: 'phase.delivered',
    failed: 'phase.failed',
    blocked: 'phase.blocked',
    cancelled: 'phase.cancelled',
    aborted: 'phase.aborted',
  }
  const CLEANUP_KEYS: Record<string, string> = {
    pending: 'cleanup.pending',
    retained: 'cleanup.retained',
    blocked: 'cleanup.blocked',
    removed: 'cleanup.removed',
  }
  function fallbackTranslate(key: string): string {
    return Object.prototype.hasOwnProperty.call(STRINGS.en, key) ? STRINGS.en[key] : key
  }
  /** A slot injects its Locale translator as the t prop; direct callers fall back to the English dictionary. */
  function translateOf(props: any): Translate {
    return typeof props?.t === 'function' ? props.t : fallbackTranslate
  }
  /** A missing dictionary entry (an unbound Locale service or a newer key) degrades to the built-in English text. */
  function labelOf(t: Translate, key: string): string {
    const text = t(key)
    return typeof text === 'string' && text !== '' && text !== key ? text : (STRINGS.en[key] ?? key)
  }
  function phaseLabel(t: Translate, phase: string): string {
    const key = PHASE_KEYS[phase]
    if (!key) return phase
    const text = t(key)
    return typeof text === 'string' && text !== '' && text !== key ? text : (STRINGS.en[key] ?? phase)
  }
  function cleanupLabel(t: Translate, status: string, kept: boolean): string {
    const key = kept ? 'cleanup.keptPermanently' : CLEANUP_KEYS[status]
    if (!key) return status
    const text = t(key)
    return typeof text === 'string' && text !== '' && text !== key ? text : (STRINGS.en[key] ?? status)
  }
  function stageLabel(t: Translate, stage: string): string {
    const key = STAGE_KEYS[stage]
    return key ? labelOf(t, key) : String(stage ?? '')
  }
  function progressStateLabel(t: Translate, state: string): string {
    const key = `progress.state.${state}`
    return Object.prototype.hasOwnProperty.call(STRINGS.en, key) ? labelOf(t, key) : String(state ?? '')
  }
  function progressOutcomeLabel(t: Translate, outcome: string): string {
    const key = `progress.outcome.${outcome}`
    return Object.prototype.hasOwnProperty.call(STRINGS.en, key) ? labelOf(t, key) : String(outcome ?? '')
  }
  function progressSkipLabel(t: Translate, reason: any): string {
    if (typeof reason !== 'string' || reason === '') return ''
    const key = `progress.skip.${reason}`
    return Object.prototype.hasOwnProperty.call(STRINGS.en, key) ? labelOf(t, key) : reason
  }
  /** The Host may carry a failure as a HandoffError or a plain string; both render as text. */
  function errorMessageOf(error: any): string {
    if (!error) return ''
    if (typeof error === 'string') return error
    const message = typeof error.message === 'string' ? error.message : ''
    if (message) return message
    return typeof error.code === 'string' ? error.code : ''
  }
  /** The failed preparation error, with the state's own error as its fallback. */
  function preparationErrorOf(state: any): string {
    return errorMessageOf(state?.progress?.error) || errorMessageOf(state?.error)
  }
  function summarizeError(message: string, limit = 160): string {
    const flat = String(message ?? '').replace(/\s+/g, ' ').trim()
    if (flat.length <= limit) return flat
    return flat.slice(0, limit - 1).trimEnd() + '…'
  }
  /** The cleanup statuses that still own a worktree and can be retried or dismissed. */
  const CLEANUP_ACTIONS = new Set(['pending', 'retained', 'blocked'])
  /** The phases whose held message waits for a decision: retry it, or discard it. */
  const SETTLING = new Set(['failed', 'blocked', 'aborted'])
  const STAGE_KEYS: Record<string, string> = {
    prepare: 'progress.stage.prepare',
    checkout: 'progress.stage.checkout',
    submodules: 'progress.stage.submodules',
    bind: 'progress.stage.bind',
  }
  const STAGE_GLYPHS: Record<string, string> = {
    pending: '○',
    running: '●',
    done: '✓',
    failed: '✕',
    skipped: '–',
  }
  const PROGRESS_TITLE_KEYS: Record<string, string> = {
    holding: 'progress.title.holding',
    failed: 'progress.title.failed',
    blocked: 'progress.title.blocked',
    aborted: 'progress.title.aborted',
  }
  const ROW = { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11, whiteSpace: 'nowrap' }
  const OPTION = { display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, whiteSpace: 'nowrap', cursor: 'pointer' }
  const BUTTON = {
    padding: '3px 7px',
    fontSize: 11,
    border: '1px solid var(--dsw-alias-border-l2, #ccc)',
    borderRadius: 4,
    background: 'transparent',
    color: 'inherit',
    cursor: 'pointer',
  }
  const ERROR = { color: 'var(--dsw-static-red-400, #e06c75)', maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis' }
  /** The Session header has room for the whole refusal; keep it scrollable instead of clipping it. */
  const ERROR_FULL = {
    ...ERROR,
    flex: '1 1 100%',
    maxWidth: 'min(560px, calc(100vw - 32px))',
    maxHeight: 160,
    overflowX: 'hidden',
    overflowY: 'auto',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    lineHeight: 1.4,
  }
  const CLEANUP_LABEL = { fontSize: 11, whiteSpace: 'nowrap' }
  const PAGE = { display: 'flex', flexDirection: 'column', gap: 10, fontSize: 12, padding: '4px 0' }
  const PAGE_TITLE = { fontSize: 16, fontWeight: 600 }
  const TAB_BAR = { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }
  const SECTION = {
    display: 'flex',
    flexDirection: 'column',
    gap: 8,
    padding: '8px 0',
  }
  const SUMMARY = {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
    fontSize: 11,
    padding: '6px 8px',
    border: '1px solid var(--dsw-alias-border-l2, #ccc)',
    borderRadius: 6,
  }
  const ROW_CARD = { display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 4, padding: '6px 0' }
  const ROW_LAYER = { display: 'inline-flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }
  const ROW_SECONDARY = { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, fontSize: 11, opacity: 0.7 }
  const MAIN_LABEL = { fontSize: 12, fontWeight: 500, whiteSpace: 'nowrap' }
  const MUTED = { fontSize: 11, opacity: 0.7, whiteSpace: 'normal' }
  const NEUTRAL = { fontSize: 11, opacity: 0.75, maxWidth: 420, whiteSpace: 'normal' }
  const FIELD_GROUP = { display: 'flex', flexDirection: 'column', gap: 2, paddingTop: 4 }
  const FIELD_GROUP_TITLE = { fontSize: 12, fontWeight: 600 }
  const FIELD_HELP = { fontSize: 11, opacity: 0.7, flexBasis: '100%', whiteSpace: 'normal' }
  const FIELD = { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, fontSize: 12 }
  const BLOCKED = {
    color: 'var(--dsw-static-red-400, #e06c75)',
    fontSize: 12,
    whiteSpace: 'normal',
    padding: '8px 0',
  }
  const PROGRESS_DOCK = { display: 'flex', flexDirection: 'column', gap: 6, width: '100%', padding: '4px 0' }
  const PROGRESS_CARD = {
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
    padding: '8px 10px',
    border: '1px solid var(--dsw-alias-border-l2, #ccc)',
    borderRadius: 6,
    fontSize: 12,
  }
  const PROGRESS_HEADER = { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }
  const PROGRESS_TITLE = { fontSize: 12, fontWeight: 600 }
  const PROGRESS_STEPS = { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 4 }
  const PROGRESS_STEP = { display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, flexWrap: 'wrap' }
  const PROGRESS_GLYPH = { display: 'inline-flex', width: 14, justifyContent: 'center' }
  const PROGRESS_MUTED = { opacity: 0.65 }
  const PROGRESS_NEUTRAL = { opacity: 0.55, fontStyle: 'italic' }
  const PROGRESS_STACK = { display: 'flex', flexDirection: 'column', gap: 4 }
  const PROGRESS_HISTORY = { display: 'flex', flexDirection: 'column', gap: 2, fontSize: 11, paddingTop: 4 }
  const PROGRESS_HISTORY_LIST = { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 2 }
  const PROGRESS_HISTORY_ROW = { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }
  const PROGRESS_SUMMARY = { opacity: 0.8, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 'min(360px, 50vw)' }
  const PROGRESS_ACTIONS = { display: 'flex', gap: 6, flexWrap: 'wrap' }

  interface Snapshot {
    state: any
    cleanup: any
    remoteBound: boolean
    busy: boolean
    error: string | null
  }

  interface Host {
    call(action: string, sessionId: string, name?: string): Promise<any>
    listCleanup?(): Promise<any>
    readSettings?(workspaceId?: string | null): Promise<any>
    saveSettings?(body: any): Promise<any>
    readSpace?(workspaceId?: string | null): Promise<any>
    enforceQuota?(workspaceId?: string | null): Promise<any>
  }

  /** The composer-block registry of the Conversation service, as another plugin reaches it. */
  interface ComposerBlocks {
    set(sessionId: string, block: { reason: string } | undefined): void
  }

  interface HandoffController {
    subscribe(listener: () => void): () => void
    get(): Snapshot
    run(action: string, name?: string): Promise<any>
  }

  /**
   * The route of the Host, resolved the way the page resolves its own resources: a browser host may
   * serve the harness under a path prefix, and the Desktop carrier serves the API under `/api`.
   */
  function apiPath(path: string): string {
    const location = (globalThis as any).location
    if (location && location.protocol === 'dsh-app:') return `/api${path}`
    const base = typeof document !== 'undefined' ? document.baseURI : ''
    if (!base) return path
    try {
      const baseUrl = new URL(base)
      if (baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') return path
      return new URL('.', baseUrl).pathname + path.replace(/^\/+/, '')
    } catch {
      return path
    }
  }

  async function callHost(action: string, sessionId: string, name?: string): Promise<any> {
    // Every request is bounded, so a composer block raised around one can never outlive it.
    const abort = typeof AbortController === 'function' ? new AbortController() : null
    const timer = abort ? setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS) : null
    try {
      // The read (and its remoteBound signal) is a GET; every action stays a POST.
      const read = action === 'state'
      const response = await fetch(
        read ? `${apiPath(ROUTE)}?sessionId=${encodeURIComponent(sessionId)}` : apiPath(ROUTE),
        read
          ? { method: 'GET', headers: { Accept: 'application/json' }, signal: abort?.signal }
          : {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ action, sessionId, name }),
              signal: abort?.signal,
            },
      )
      const data = await response.json().catch(() => null)
      if (!data || typeof data.ok !== 'boolean') {
        throw new Error(`The Host answered HTTP ${response.status} without a handoff answer.`)
      }
      return data
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }

  /** The read-only list of cleanup records, including removed records that can be restored or have their local mirror cleaned. */
  async function callCleanupList(): Promise<any> {
    const abort = typeof AbortController === 'function' ? new AbortController() : null
    const timer = abort ? setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS) : null
    try {
      const response = await fetch(apiPath(CLEANUP_ROUTE), {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: abort?.signal,
      })
      const data = await response.json().catch(() => null)
      if (!data || data.ok !== true || !Array.isArray(data.records)) {
        throw new Error(`The Host answered HTTP ${response.status} without a cleanup list.`)
      }
      return data
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }

  function hasOwn(value: any, key: string): boolean {
    return value !== null && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, key)
  }

  function isPlainObject(value: any): boolean {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
  }

  /** A failure that keeps the Host status and domain code so the page can tell conflicts and blocks apart. */
  function hostFailure(message: string, status: number, code: string, answer?: any): Error {
    const error: any = new Error(message)
    error.status = status
    error.code = code
    if (answer !== undefined) error.answer = answer
    return error
  }

  async function fetchJson(
    url: string,
    method: string,
    headers: Record<string, string>,
    body?: string,
  ): Promise<{ response: any; data: any }> {
    const abort = typeof AbortController === 'function' ? new AbortController() : null
    const timer = abort ? setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS) : null
    try {
      const response = await fetch(url, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: abort?.signal,
      })
      const data = await response.json().catch(() => null)
      return { response, data }
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }

  function hostAnswerFailure(response: any, data: any, fallback: string): Error {
    const status = typeof response?.status === 'number' ? response.status : 0
    if (data && typeof data === 'object') {
      const code = typeof data.code === 'string' ? data.code : ''
      const message = typeof data.error === 'string' && data.error.length > 0 ? data.error : fallback
      return hostFailure(message, status, code, data)
    }
    return hostFailure(fallback, status, '')
  }

  function validSettingValue(field: string, value: any): boolean {
    if (field === 'executionMode') return typeof value === 'string' && EXECUTION_MODES.includes(value)
    if (field === 'sshAlias' || field === 'baseBranch') return typeof value === 'string'
    if (field === 'quotaGiB' || field === 'localMirrorQuotaGiB') {
      return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_QUOTA_GIB
    }
    return typeof value === 'boolean'
  }

  function validSettingsLayer(layer: any, complete: boolean): boolean {
    if (!isPlainObject(layer)) return false
    for (const key of Object.keys(layer)) {
      if (!SETTING_FIELDS.includes(key)) return false
      if (!validSettingValue(key, layer[key])) return false
    }
    if (complete) {
      for (const field of SETTING_FIELDS) {
        if (!hasOwn(layer, field)) return false
      }
    }
    return true
  }

  function validSettingsFile(file: any): boolean {
    if (!isPlainObject(file)) return false
    if (file.version !== 1) return false
    if (!Number.isInteger(file.revision) || file.revision < 0) return false
    if (!validSettingsLayer(file.global, true)) return false
    if (!isPlainObject(file.workspaces)) return false
    for (const key of Object.keys(file.workspaces)) {
      if (!validSettingsLayer(file.workspaces[key], false)) return false
    }
    return true
  }

  function validSettingsAnswer(data: any): boolean {
    if (!validSettingsFile(data.file)) return false
    if (!Array.isArray(data.workspaces)) return false
    for (const item of data.workspaces) {
      if (!isPlainObject(item) || typeof item.id !== 'string' || item.id.length === 0 || typeof item.name !== 'string') {
        return false
      }
    }
    if (!validSettingsLayer(data.defaults, true)) return false
    if (data.resolved !== undefined && data.resolved !== null) {
      if (!isPlainObject(data.resolved) || !validSettingsLayer(data.resolved.settings, true)) return false
      const scope = data.resolved.scope
      if (scope !== 'default' && scope !== 'global' && scope !== 'workspace') return false
    }
    return true
  }

  function validStringList(value: any): boolean {
    return Array.isArray(value) && value.every((item: any) => typeof item === 'string')
  }

  function validLocalEnforcement(value: any): boolean {
    if (value === undefined || value === null) return true
    if (!isPlainObject(value)) return false
    if (typeof value.at !== 'number' || !Number.isFinite(value.at)) return false
    if (value.removed !== undefined && !validStringList(value.removed)) return false
    if (value.retained !== undefined && !validStringList(value.retained)) return false
    if (value.stoppedReason !== undefined && value.stoppedReason !== null && typeof value.stoppedReason !== 'string') return false
    return true
  }

  function validSpaceSnapshot(snapshot: any): boolean {
    if (!isPlainObject(snapshot)) return false
    if (!Array.isArray(snapshot.records) || !Array.isArray(snapshot.groups)) return false
    if (!isPlainObject(snapshot.counts)) return false
    if (typeof snapshot.measuredAt !== 'number' || !Number.isFinite(snapshot.measuredAt)) return false
    if (typeof snapshot.usedBytes !== 'number' || !Number.isFinite(snapshot.usedBytes)) return false
    if (typeof snapshot.usedLocalBytes !== 'number' || !Number.isFinite(snapshot.usedLocalBytes)) return false
    if (snapshot.localQuotaGiB !== undefined) {
      if (typeof snapshot.localQuotaGiB !== 'number' || !Number.isInteger(snapshot.localQuotaGiB) || snapshot.localQuotaGiB < 0 || snapshot.localQuotaGiB > MAX_QUOTA_GIB) return false
    }
    if (snapshot.localQuotaBytes !== undefined) {
      if (typeof snapshot.localQuotaBytes !== 'number' || !Number.isFinite(snapshot.localQuotaBytes) || snapshot.localQuotaBytes < 0) return false
    }
    if (snapshot.localQuotaEnabled !== undefined && typeof snapshot.localQuotaEnabled !== 'boolean') return false
    if (snapshot.overLocalQuota !== undefined && typeof snapshot.overLocalQuota !== 'boolean') return false
    if (!validLocalEnforcement(snapshot.localEnforcement)) return false
    return true
  }

  /** GET worktree settings (with the resolved workspace layer when asked), or POST one settings update. */
  async function callSettings(workspaceId?: string | null, body?: any): Promise<any> {
    const query =
      typeof workspaceId === 'string' && workspaceId.length > 0
        ? `?workspaceId=${encodeURIComponent(workspaceId)}`
        : ''
    const write = body !== undefined
    const { response, data } = await fetchJson(
      apiPath(SETTINGS_ROUTE + query),
      write ? 'POST' : 'GET',
      write ? { 'Content-Type': 'application/json', Accept: 'application/json' } : { Accept: 'application/json' },
      write ? JSON.stringify(body) : undefined,
    )
    const fallback = `The Host answered HTTP ${response.status} without worktree settings.`
    if (!data || typeof data !== 'object') throw hostFailure(fallback, response.status, 'SETTINGS_BAD_ANSWER')
    if (data.ok !== true) throw hostAnswerFailure(response, data, fallback)
    if (!validSettingsAnswer(data)) {
      throw hostFailure('The Host returned damaged worktree settings.', response.status, 'SETTINGS_CORRUPT', data)
    }
    return data
  }

  /** GET the space snapshot for every workspace, or for one source workspace. */
  async function callSpace(workspaceId?: string | null): Promise<any> {
    const query =
      typeof workspaceId === 'string' && workspaceId.length > 0
        ? `?workspaceId=${encodeURIComponent(workspaceId)}`
        : ''
    const { response, data } = await fetchJson(apiPath(SPACE_ROUTE + query), 'GET', { Accept: 'application/json' })
    const fallback = `The Host answered HTTP ${response.status} without a space snapshot.`
    if (!data || typeof data !== 'object') throw hostFailure(fallback, response.status, 'SPACE_BAD_ANSWER')
    if (data.ok !== true) throw hostAnswerFailure(response, data, fallback)
    if (!validSpaceSnapshot(data.snapshot)) throw hostFailure(fallback, response.status, 'SPACE_BAD_ANSWER', data)
    return data
  }

  /** Ask the Host to enforce the retention quota for the filtered workspace, or for every workspace. */
  async function callEnforceQuota(workspaceId?: string | null): Promise<any> {
    const target = typeof workspaceId === 'string' && workspaceId.length > 0 ? workspaceId : null
    const { response, data } = await fetchJson(
      apiPath(ROUTE),
      'POST',
      { 'Content-Type': 'application/json', Accept: 'application/json' },
      JSON.stringify({ action: 'enforce-quota', workspaceId: target }),
    )
    const fallback = `The Host answered HTTP ${response.status} without a quota answer.`
    if (!data || typeof data !== 'object') throw hostFailure(fallback, response.status, 'SPACE_ENFORCE_FAILED')
    if (data.ok !== true) throw hostAnswerFailure(response, data, fallback)
    if (!isPlainObject(data.result)) throw hostFailure(fallback, response.status, 'SPACE_ENFORCE_FAILED', data)
    return data
  }

  function formatBytes(value: any, t: Translate): string {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return labelOf(t, 'page.summary.unknown')
    if (value >= 1073741824) return `${(value / 1073741824).toFixed(2)} GiB`
    if (value >= 1048576) return `${(value / 1048576).toFixed(2)} MiB`
    if (value >= 1024) return `${(value / 1024).toFixed(2)} KiB`
    return `${value} B`
  }

  function formatTime(value: any, t: Translate): string {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return labelOf(t, 'page.summary.unknown')
    try {
      return `${new Date(value).toISOString().replace('T', ' ').slice(0, 16)} UTC`
    } catch {
      return labelOf(t, 'page.summary.unknown')
    }
  }

  function stateLabel(t: Translate, state: any): string {
    const known = state === 'present' || state === 'removed' || state === 'unknown' || state === 'not-applicable'
    return labelOf(t, known ? `state.${state}` : 'state.unknown')
  }

  function worktreePhase(record: any): string {
    const phase = typeof record?.phase === 'string' ? record.phase : ''
    if (phase === 'active' || phase === 'archived' || phase === 'restoring' || phase === 'removed') return phase
    if (record?.status === 'removed') return 'removed'
    return 'archived'
  }

  /** Whether the local-mirror cleanup setting is on for the record's source workspace. */
  function effectiveLocalMirrorCleanup(settings: any, workspaceId: any): boolean {
    const id = typeof workspaceId === 'string' && workspaceId.length > 0 ? workspaceId : ''
    const file = settings?.file
    const defaults = settings?.defaults
    if (file && id && isPlainObject(file.workspaces) && hasOwn(file.workspaces, id)) {
      const layer = file.workspaces[id]
      if (isPlainObject(layer) && hasOwn(layer, 'localMirrorCleanup')) return layer.localMirrorCleanup === true
    }
    if (file && isPlainObject(file.global) && hasOwn(file.global, 'localMirrorCleanup')) {
      return file.global.localMirrorCleanup === true
    }
    return defaults?.localMirrorCleanup === true
  }

  /** The actions a row offers, derived only from its phase, keep flag and local mirror state. */
  function worktreeRowActions(
    record: any,
    phase: string,
    localMirrorCleanup: boolean,
  ): Array<{ action: string; key: string }> {
    if (phase === 'active' || phase === 'restoring') return []
    const keep = record?.keep === true
    const actions: Array<{ action: string; key: string }> = []
    if (phase === 'archived') {
      if (!keep) actions.push({ action: 'cleanup', key: 'action.retryCleanup' })
      if (keep) actions.push({ action: 'unkeep', key: 'action.unkeep' })
      else actions.push({ action: 'keep', key: 'action.keep' })
      actions.push({ action: 'dismiss', key: 'action.dismiss' })
      return actions
    }
    actions.push({ action: 'restore', key: 'action.restore' })
    if (record?.localState === 'present' && localMirrorCleanup && !keep) {
      actions.push({ action: 'cleanup-local', key: 'action.cleanLocal' })
    }
    actions.push({ action: 'dismiss', key: 'action.dismiss' })
    return actions
  }

  /** Only the cleanup decision content that clears a refusal when it changes; ids and times never do. */
  function cleanupKey(record: any): string {
    if (!record) return ''
    return [String(record.status ?? ''), String(record.reason?.code ?? ''), String(record.reason?.message ?? '')].join('|')
  }

  /**
   * One Session's view of its handoff. The snapshot object changes only when its content changes, so
   * `useSyncExternalStore` sees a stable value, and one call runs at a time: a poll never drops an
   * action, and an action never runs twice beside itself.
   */
  function createHandoffController(host: Host, sessionId: string): HandoffController {
    const listeners = new Set<() => void>()
    let snapshot: Snapshot = IDLE_SNAPSHOT
    let inFlight: Promise<any> | null = null
    let inFlightAction = ''
    // Whether snapshot.error is an explicit refusal the user still has to read or the transport
    // failure of one call, which the next successful poll must clear.
    let errorKind: 'refusal' | 'transport' | null = null

    const publish = (next: Snapshot): void => {
      if (JSON.stringify(next) === JSON.stringify(snapshot)) return
      snapshot = next
      for (const listener of [...listeners]) listener()
    }

    const execute = async (action: string, name?: string): Promise<any> => {
      const previous = snapshot
      const previousErrorKind = errorKind
      const phaseOf = (state: any): string => String(state?.phase ?? 'idle')
      // A poll never hides a refusal the user still has to read: only a user action clears it here,
      // and a phase change clears it below.
      if (action !== 'state') errorKind = null
      publish({
        state: previous.state,
        cleanup: previous.cleanup,
        remoteBound: previous.remoteBound,
        busy: action !== 'state',
        error: action === 'state' ? previous.error : null,
      })
      try {
        const answer = await host.call(action, sessionId, name)
        const next = answer?.state ?? previous.state
        const nextCleanup =
          answer && Object.prototype.hasOwnProperty.call(answer, 'cleanup')
            ? (answer.cleanup ?? null)
            : previous.cleanup
        const nextRemoteBound =
          action === 'state' && answer?.ok === true ? answer.remoteBound === true : previous.remoteBound
        const kept =
          action === 'state' &&
          previousErrorKind === 'refusal' &&
          phaseOf(next) === phaseOf(previous.state) &&
          cleanupKey(nextCleanup) === cleanupKey(previous.cleanup)
            ? previous.error
            : null
        const error = answer?.ok === true ? kept : String(answer?.error ?? 'The Host refused the request.')
        errorKind = error === null ? null : 'refusal'
        publish({
          state: next,
          cleanup: nextCleanup,
          remoteBound: nextRemoteBound,
          busy: false,
          error,
        })
        return answer
      } catch (failure) {
        const message = String((failure as any)?.message ?? failure)
        errorKind = 'transport'
        publish({
          state: snapshot.state,
          cleanup: snapshot.cleanup,
          remoteBound: snapshot.remoteBound,
          busy: false,
          error: message,
        })
        return { ok: false, error: message }
      }
    }

    const run = (action: string, name?: string): Promise<any> => {
      const running = inFlight
      if (running && (inFlightAction !== 'state' || action === 'state')) return running
      const chained = running
        ? running.then(() => execute(action, name), () => execute(action, name))
        : execute(action, name)
      inFlight = chained
      inFlightAction = action
      const clear = (): void => {
        if (inFlight === chained) {
          inFlight = null
          inFlightAction = ''
        }
      }
      void chained.then(clear, clear)
      return chained
    }

    return {
      subscribe(listener: () => void): () => void {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
      get(): Snapshot {
        return snapshot
      },
      run,
    }
  }

  /** One button that sends one action; a button never runs while another call of the Session runs. */
  function actionButton(React: any, controller: HandoffController, snapshot: Snapshot, text: string, action: string) {
    return React.createElement(
      'button',
      {
        key: action,
        type: 'button',
        disabled: snapshot.busy,
        style: { ...BUTTON, opacity: snapshot.busy ? 0.6 : 1 },
        onClick: () => {
          void controller.run(action)
        },
      },
      text,
    )
  }

  /** A button that only runs local UI work (opening or copying), never a Host action. */
  function plainButton(React: any, key: string, text: string, onClick: () => void) {
    return React.createElement('button', { key, type: 'button', style: BUTTON, onClick }, text)
  }

  /** What went wrong, as the snapshot carries it: a refusal or a transport failure, else the hold's reason. */
  function errorSpans(React: any, snapshot: Snapshot, phase: string, full = false, handoff = true): any[] {
    const style = full ? ERROR_FULL : ERROR
    const spans: any[] = []
    if (snapshot.error) {
      spans.push(React.createElement('span', { key: 'error', style, title: snapshot.error }, snapshot.error))
    }
    const reason = preparationErrorOf(snapshot.state)
    if (handoff && reason && reason !== snapshot.error && SETTLING.has(phase)) {
      spans.push(React.createElement('span', { key: 'reason', style, title: reason }, reason))
    }
    const archive = snapshot.state?.archiveError?.message
    if (!snapshot.error && archive) {
      spans.push(React.createElement('span', { key: 'archive', style, title: archive }, archive))
    }
    return spans
  }

  /** The controller of one Session, its live snapshot, and the poll that keeps the snapshot current. */
  function useHandoff(React: any, host: Host, sessionId: string): { controller: HandoffController | null; snapshot: Snapshot } {
    const controller = React.useMemo(
      () => (sessionId ? createHandoffController(host, sessionId) : null),
      [sessionId],
    )
    const snapshot = React.useSyncExternalStore(
      (listener: () => void) => (controller ? controller.subscribe(listener) : () => undefined),
      () => (controller ? controller.get() : IDLE_SNAPSHOT),
    )
    React.useEffect(() => {
      if (!controller) return undefined
      void controller.run('state')
      const timer = setInterval(() => {
        void controller.run('state')
      }, POLL_MS)
      return () => clearInterval(timer)
    }, [controller])
    return { controller, snapshot }
  }

  /** The cleanup state and its reason, kept separate from the handoff's own labels and errors. */
  function cleanupNotice(React: any, snapshot: Snapshot, t: Translate): any[] {
    const cleanup = snapshot.cleanup
    const status = typeof cleanup?.status === 'string' ? cleanup.status : ''
    if (!status) return []
    const kept = status !== 'removed' && cleanup?.keep === true
    const spans: any[] = [
      React.createElement(
        'span',
        {
          key: 'cleanup-status',
          'data-cleanup-status': status,
          'data-cleanup-keep': kept ? 'true' : undefined,
          style: CLEANUP_LABEL,
        },
        cleanupLabel(t, status, kept),
      ),
    ]
    const reason = cleanup?.reason?.message
    if (reason && status !== 'removed' && snapshot.error !== reason) {
      spans.push(React.createElement('span', { key: 'cleanup-reason', style: ERROR, title: reason }, reason))
    }
    return spans
  }

  /**
   * The cleanup actions of one status: a kept worktree can only be released for cleanup again
   * or dismissed, a removed worktree can only be restored explicitly through its recorded
   * ownership and machine binding, and the other states offer cleanup, dismissal and permanent
   * keep.
   */
  function cleanupActions(
    React: any,
    controller: HandoffController,
    snapshot: Snapshot,
    status: string,
    t: Translate,
  ): any[] {
    if (status === 'removed') {
      return [actionButton(React, controller, snapshot, labelOf(t, 'action.restore'), 'restore')]
    }
    if (!CLEANUP_ACTIONS.has(status)) return []
    if (snapshot.cleanup?.keep === true) {
      return [
        actionButton(React, controller, snapshot, labelOf(t, 'action.unkeep'), 'unkeep'),
        actionButton(React, controller, snapshot, labelOf(t, 'action.dismiss'), 'dismiss'),
      ]
    }
    return [
      actionButton(React, controller, snapshot, labelOf(t, 'action.retryCleanup'), 'cleanup'),
      actionButton(React, controller, snapshot, labelOf(t, 'action.dismiss'), 'dismiss'),
      actionButton(React, controller, snapshot, labelOf(t, 'action.keep'), 'keep'),
    ]
  }

  interface PageSettings {
    file: any
    workspaces: Array<{ id: string; name: string }>
    defaults: Record<string, any>
  }

  interface PageSnapshot {
    loaded: boolean
    busy: string | null
    workspaceFilter: string | null
    cleanup: any[]
    cleanupError: string | null
    space: any | null
    spaceError: string | null
    settings: PageSettings | null
    resolved: any | null
    resolvedFor: string | null
    settingsError: { kind: string; message: string } | null
    notice: string | null
    actionError: string | null
    conflict: boolean
  }

  interface PageController {
    subscribe(listener: () => void): () => void
    get(): PageSnapshot
    refresh(workspaceId?: string | null): Promise<any>
    resolveSettings(workspaceId: string): Promise<any>
    act(action: string, sessionId: string): Promise<any>
    enforceQuota(): Promise<any>
    saveSettings(body: any): Promise<any>
  }

  const IDLE_PAGE_SNAPSHOT: PageSnapshot = {
    loaded: false,
    busy: null,
    workspaceFilter: null,
    cleanup: [],
    cleanupError: null,
    space: null,
    spaceError: null,
    settings: null,
    resolved: null,
    resolvedFor: null,
    settingsError: null,
    notice: null,
    actionError: null,
    conflict: false,
  }

  function pageSettingsOf(data: any): PageSettings {
    return {
      file: data.file,
      workspaces: Array.isArray(data.workspaces) ? data.workspaces : [],
      defaults: data.defaults,
    }
  }

  /** Unavailable and damaged settings both block editing; a blocked file is never overwritten. */
  function classifySettingsError(error: any): { kind: string; message: string } {
    const code = typeof error?.code === 'string' ? error.code : ''
    if (code === 'SETTINGS_UNAVAILABLE') return { kind: 'unavailable', message: 'settings.unavailable' }
    if (code === 'SETTINGS_CORRUPT' || code === 'SETTINGS_BAD_ANSWER') {
      return { kind: 'corrupt', message: 'settings.corrupt' }
    }
    return { kind: 'failed', message: 'settings.loadFailed' }
  }

  /** The quota pass reports why it stopped, including passes that removed nothing. */
  function quotaNoticeFor(answer: any): string {
    const reason = answer?.result?.stoppedReason
    switch (reason) {
      case 'quota-disabled':
        return 'page.quotaDisabled'
      case 'within-quota':
        return 'page.quotaWithin'
      case 'incomplete-measurement':
        return 'page.quotaIncomplete'
      case 'no-candidates':
        return 'page.quotaNoCandidates'
      case 'settings-changed':
        return 'page.quotaSettingsChanged'
      case 'cancelled':
        return 'page.quotaCancelled'
      case 'cleanup-failed':
        return 'page.quotaCleanupFailed'
      default:
        return 'page.quotaEnforced'
    }
  }

  /** The reason a local mirror cleanup pass stopped, phrased for the worktree summary. */
  function localEnforcementReasonKey(reason: any): string {
    switch (reason) {
      case 'quota-disabled':
      case 'local-quota-disabled':
      case 'local-mirror-quota-disabled':
      case 'disabled':
        return 'page.localEnforcementReason.disabled'
      case 'within-quota':
      case 'within-local-quota':
      case 'local-within-quota':
        return 'page.localEnforcementReason.within'
      case 'incomplete-measurement':
        return 'page.localEnforcementReason.incomplete'
      case 'no-candidates':
        return 'page.localEnforcementReason.noCandidates'
      case 'settings-changed':
        return 'page.localEnforcementReason.settingsChanged'
      case 'cancelled':
        return 'page.localEnforcementReason.cancelled'
      case 'cleanup-failed':
      case 'local-cleanup-failed':
        return 'page.localEnforcementReason.failed'
      default:
        return 'page.localEnforcementReason.done'
    }
  }

  /**
   * The settings page state: one refresh at a time, one action at a time, and every action
   * re-reads the records it affects. A failed read keeps the last known data next to the error.
   */
  function createPageController(host: Host): PageController {
    const listeners = new Set<() => void>()
    let snapshot: PageSnapshot = IDLE_PAGE_SNAPSHOT
    let inFlight: Promise<any> | null = null
    let pendingResolve: string | null = null
    let activeResolve: string | null = null

    const publish = (next: PageSnapshot): void => {
      if (JSON.stringify(next) === JSON.stringify(snapshot)) return
      snapshot = next
      for (const listener of [...listeners]) listener()
    }

    const track = (task: Promise<any>): Promise<any> => {
      inFlight = task
      const clear = (): void => {
        if (inFlight === task) inFlight = null
      }
      void task.then(clear, clear)
      return task
    }

    const readSettings = async (
      workspaceId: string | null,
    ): Promise<{ settings: PageSettings; resolved: any | null; resolvedFor: string | null }> => {
      if (typeof host.readSettings !== 'function') {
        throw hostFailure('The worktree settings are unavailable.', 0, 'SETTINGS_UNAVAILABLE')
      }
      const data = await host.readSettings(workspaceId)
      return { settings: pageSettingsOf(data), resolved: data?.resolved ?? null, resolvedFor: workspaceId }
    }

    const loadCore = async (target: string | null): Promise<Partial<PageSnapshot>> => {
      let cleanup = snapshot.cleanup
      let cleanupError: string | null = null
      try {
        if (typeof host.listCleanup !== 'function') throw new Error('The cleanup list is unavailable.')
        const listed = await host.listCleanup()
        cleanup = Array.isArray(listed?.records) ? listed.records : []
      } catch {
        cleanupError = 'page.cleanupFailed'
      }
      let space = snapshot.space
      let spaceError: string | null = null
      try {
        if (typeof host.readSpace !== 'function') throw new Error('The space summary is unavailable.')
        const data = await host.readSpace(target)
        space = data.snapshot
      } catch {
        spaceError = 'page.spaceFailed'
      }
      let settings = snapshot.settings
      let resolved = snapshot.resolved
      let resolvedFor = snapshot.resolvedFor
      let settingsError: PageSnapshot['settingsError'] = null
      try {
        const next = await readSettings(target)
        settings = next.settings
        resolved = next.resolved
        resolvedFor = next.resolvedFor
      } catch (error) {
        settingsError = classifySettingsError(error)
      }
      return {
        loaded: true,
        workspaceFilter: target,
        cleanup,
        cleanupError,
        space,
        spaceError,
        settings,
        resolved,
        resolvedFor,
        settingsError,
      }
    }

    const refresh = (workspaceId?: string | null): Promise<any> => {
      if (inFlight) return inFlight
      const target =
        workspaceId === undefined
          ? snapshot.workspaceFilter
          : typeof workspaceId === 'string' && workspaceId.length > 0
            ? workspaceId
            : null
      publish({ ...snapshot, workspaceFilter: target, busy: 'load', actionError: null, notice: null, conflict: false })
      const task = (async (): Promise<any> => {
        const loaded = await loadCore(target)
        publish({ ...snapshot, ...loaded, busy: null })
        return { ok: !loaded.cleanupError && !loaded.spaceError && !loaded.settingsError }
      })()
      return track(task)
    }

    const runResolve = (workspaceId: string): Promise<any> => {
      activeResolve = workspaceId
      publish({ ...snapshot, busy: 'settings', actionError: null })
      const task = (async (): Promise<any> => {
        try {
          const next = await readSettings(workspaceId)
          if (pendingResolve !== workspaceId) {
            publish({ ...snapshot, busy: null })
            return { ok: false, stale: true }
          }
          publish({ ...snapshot, ...next, settingsError: null, busy: null })
          return { ok: true }
        } catch (error) {
          if (pendingResolve !== workspaceId) {
            publish({ ...snapshot, busy: null })
            return { ok: false, stale: true }
          }
          publish({ ...snapshot, settingsError: classifySettingsError(error), busy: null })
          return { ok: false }
        } finally {
          if (pendingResolve === workspaceId) pendingResolve = null
          if (activeResolve === workspaceId) activeResolve = null
        }
      })()
      return track(task)
    }

    const resolveSettings = (workspaceId: string): Promise<any> => {
      const target = typeof workspaceId === 'string' ? workspaceId : ''
      if (target.length === 0) return Promise.resolve({ ok: false, stale: false })
      pendingResolve = target
      if (!inFlight) return runResolve(target)
      if (activeResolve === target) return inFlight
      const waiting = inFlight
      const continueResolve = (): Promise<any> => {
        if (pendingResolve !== target) return Promise.resolve({ ok: false, stale: true })
        if (inFlight) {
          if (activeResolve === target) return inFlight
          return resolveSettings(target)
        }
        return runResolve(target)
      }
      return waiting.then(continueResolve, continueResolve)
    }

    const act = (action: string, sessionId: string): Promise<any> => {
      if (snapshot.busy) return Promise.resolve({ ok: false, error: 'page.actionFailed' })
      publish({ ...snapshot, busy: action, actionError: null, notice: null, conflict: false })
      const task = (async (): Promise<any> => {
        let failure: string | null = null
        try {
          const answer = await host.call(action, sessionId)
          if (answer?.ok !== true) failure = 'page.actionFailed'
        } catch {
          failure = 'page.actionFailed'
        }
        const loaded = await loadCore(snapshot.workspaceFilter)
        publish({ ...snapshot, ...loaded, busy: null, actionError: failure, notice: null, conflict: false })
        return failure === null ? { ok: true } : { ok: false, error: failure }
      })()
      return track(task)
    }

    const enforceQuota = (): Promise<any> => {
      if (snapshot.busy) return Promise.resolve({ ok: false, error: 'page.actionFailed' })
      const target = snapshot.workspaceFilter
      publish({ ...snapshot, busy: 'enforce-quota', actionError: null, notice: null, conflict: false })
      const task = (async (): Promise<any> => {
        let failure: string | null = null
        let notice = 'page.quotaEnforced'
        try {
          if (typeof host.enforceQuota !== 'function') throw new Error('The quota action is unavailable.')
          const answer = await host.enforceQuota(target)
          if (answer?.ok !== true) failure = 'page.actionFailed'
          else notice = quotaNoticeFor(answer)
        } catch {
          failure = 'page.actionFailed'
        }
        const loaded = await loadCore(target)
        publish({
          ...snapshot,
          ...loaded,
          busy: null,
          actionError: failure,
          notice: failure === null ? notice : null,
          conflict: false,
        })
        return failure === null ? { ok: true } : { ok: false, error: failure }
      })()
      return track(task)
    }

    const saveSettings = (body: any): Promise<any> => {
      if (snapshot.busy) return Promise.resolve({ ok: false, conflict: false, error: 'settings.saveFailed' })
      publish({ ...snapshot, busy: 'settings', actionError: null, notice: null, conflict: false })
      const task = (async (): Promise<any> => {
        let answer: any = null
        try {
          if (typeof host.saveSettings !== 'function') throw new Error('The worktree settings are unavailable.')
          answer = await host.saveSettings(body)
        } catch (error) {
          const failureObject: any = error
          const code = typeof failureObject?.code === 'string' ? failureObject.code : ''
          if (code === 'SETTINGS_CONFLICT') {
            const reloadFor =
              body?.scope === 'workspace' && typeof body?.workspaceId === 'string' && body.workspaceId.length > 0
                ? body.workspaceId
                : null
            let settings = snapshot.settings
            let resolved = snapshot.resolved
            let resolvedFor = snapshot.resolvedFor
            let settingsError: PageSnapshot['settingsError'] = null
            try {
              const next = await readSettings(reloadFor)
              settings = next.settings
              resolved = next.resolved
              resolvedFor = next.resolvedFor
            } catch (reloadError) {
              settingsError = classifySettingsError(reloadError)
            }
            publish({
              ...snapshot,
              settings,
              resolved,
              resolvedFor,
              settingsError,
              busy: null,
              conflict: true,
              notice: 'settings.conflict',
              actionError: null,
            })
            return { ok: false, conflict: true }
          }
          if (code === 'SETTINGS_UNAVAILABLE') {
            publish({
              ...snapshot,
              busy: null,
              settingsError: { kind: 'unavailable', message: 'settings.unavailable' },
              actionError: null,
              notice: null,
              conflict: false,
            })
            return { ok: false, conflict: false }
          }
          if (code === 'SETTINGS_CORRUPT' || code === 'SETTINGS_BAD_ANSWER') {
            publish({
              ...snapshot,
              busy: null,
              settingsError: { kind: 'corrupt', message: 'settings.corrupt' },
              actionError: null,
              notice: null,
              conflict: false,
            })
            return { ok: false, conflict: false }
          }
          const failure = code === 'SETTINGS_INVALID' ? 'settings.invalid' : 'settings.saveFailed'
          publish({ ...snapshot, busy: null, actionError: failure, notice: null, conflict: false })
          return { ok: false, conflict: false, error: failure }
        }
        const savedScope =
          body?.scope === 'workspace' && typeof body?.workspaceId === 'string' && body.workspaceId.length > 0
            ? body.workspaceId
            : null
        let space = snapshot.space
        let spaceError: string | null = null
        try {
          if (typeof host.readSpace === 'function') {
            const data = await host.readSpace(snapshot.workspaceFilter)
            space = data.snapshot
          }
        } catch {
          spaceError = 'page.spaceFailed'
        }
        publish({
          ...snapshot,
          settings: pageSettingsOf(answer),
          resolved: answer?.resolved ?? null,
          resolvedFor: savedScope,
          settingsError: null,
          space,
          spaceError,
          busy: null,
          actionError: null,
          notice: 'settings.saved',
          conflict: false,
        })
        return { ok: true, conflict: false, answer }
      })()
      return track(task)
    }

    return {
      subscribe(listener: () => void): () => void {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
      get(): PageSnapshot {
        return snapshot
      },
      refresh,
      resolveSettings,
      act,
      enforceQuota,
      saveSettings,
    }
  }

  /**
   * The native Settings section: a Worktrees overview of cleanup records and a settings editor
   * for the global layer and per-workspace overrides. Both tabs read only the public Host routes
   * and refresh after every action.
   */
  function createSettingsPage(React: any, host: Host) {
    return function RemoteWorktreeSettingsPage(props: any) {
      const t = translateOf(props)
      const controller = React.useMemo(() => createPageController(host), [])
      const snapshot: PageSnapshot = React.useSyncExternalStore(
        (listener: () => void) => controller.subscribe(listener),
        () => controller.get(),
      )
      React.useEffect(() => {
        void controller.refresh()
      }, [controller])
      const [tab, setTab] = React.useState('worktrees')
      const [scope, setScope] = React.useState('global')
      const [settingsWorkspace, setSettingsWorkspace] = React.useState('')
      const [draft, setDraft]: [Record<string, any>, (next: any) => void] = React.useState({})
      const [formError, setFormError]: [string | null, (next: string | null) => void] = React.useState(null)

      const label = (key: string): string => labelOf(t, key)
      const busy = snapshot.busy !== null
      const settings = snapshot.settings
      const workspaces = settings && Array.isArray(settings.workspaces) ? settings.workspaces : []

      const setDraftField = (field: string, value: any): void => {
        setFormError(null)
        setDraft((previous: Record<string, any>) => ({ ...previous, [field]: value }))
      }
      const removeDraftField = (field: string): void => {
        setDraft((previous: Record<string, any>) => {
          if (!hasOwn(previous, field)) return previous
          const next = { ...previous }
          delete next[field]
          return next
        })
      }

      const noticeChildren: any[] = []
      if (snapshot.notice) {
        noticeChildren.push(
          React.createElement(
            'span',
            {
              key: 'notice',
              'data-remote-worktree-notice': snapshot.notice,
              'data-remote-worktree-conflict': snapshot.conflict ? 'true' : undefined,
              style: CLEANUP_LABEL,
            },
            label(snapshot.notice),
          ),
        )
      }
      if (snapshot.actionError) {
        noticeChildren.push(
          React.createElement(
            'span',
            {
              key: 'action-error',
              'data-remote-worktree-error': snapshot.actionError,
              style: ERROR,
              title: label(snapshot.actionError),
            },
            label(snapshot.actionError),
          ),
        )
      }

      const tabButton = (id: string, key: string): any =>
        React.createElement(
          'button',
          {
            key: id,
            type: 'button',
            role: 'tab',
            'aria-selected': tab === id ? 'true' : 'false',
            'data-remote-worktree-tab': id,
            style: { ...BUTTON, fontWeight: tab === id ? 600 : 400 },
            onClick: () => setTab(id),
          },
          label(key),
        )

      const refreshButton = React.createElement(
        'button',
        {
          key: 'refresh',
          type: 'button',
          'data-remote-worktree-action': 'refresh',
          disabled: busy,
          style: { ...BUTTON, opacity: busy ? 0.6 : 1 },
          onClick: () => {
            void controller.refresh()
          },
        },
        label('page.refresh'),
      )

      const panelChildren: any[] = []
      if (tab === 'worktrees') {
        const worktreesChildren: any[] = []
        const filterSelect = React.createElement(
          'select',
          {
            key: 'filter-select',
            'data-remote-worktree-filter': 'true',
            value: snapshot.workspaceFilter ?? '',
            disabled: busy,
            onChange: (event: any) => {
              const value = String(event?.target?.value ?? '')
              void controller.refresh(value.length > 0 ? value : null)
            },
          },
          [
            React.createElement('option', { key: 'all', value: '' }, label('page.allWorkspaces')),
            ...workspaces.map((workspace: any) =>
              React.createElement(
                'option',
                { key: workspace.id, value: workspace.id },
                workspace.name || workspace.id,
              ),
            ),
          ],
        )
        worktreesChildren.push(
          React.createElement(
            'div',
            { key: 'filter', style: ROW },
            [
              React.createElement('span', { key: 'label', style: CLEANUP_LABEL, title: label('page.workspaceFilterHint') }, label('page.workspaceFilter')),
              filterSelect,
              React.createElement(
                'span',
                { key: 'hint', 'data-remote-worktree-filter-hint': 'true', style: MUTED },
                label('page.workspaceFilterHint'),
              ),
            ],
          ),
        )
        if (snapshot.spaceError) {
          worktreesChildren.push(
            React.createElement(
              'span',
              {
                key: 'space-error',
                'data-remote-worktree-space-error': snapshot.spaceError,
                style: ERROR,
                title: label(snapshot.spaceError),
              },
              label(snapshot.spaceError),
            ),
          )
        } else if (snapshot.space) {
          const space = snapshot.space
          const summaryChildren: any[] = [
            React.createElement(
              'span',
              { key: 'pending', style: CLEANUP_LABEL },
              `${label('page.summary.pending')}: ${Number(space.counts?.pending ?? 0)}`,
            ),
            React.createElement(
              'span',
              { key: 'retained', style: CLEANUP_LABEL },
              `${label('page.summary.retained')}: ${Number(space.counts?.retained ?? 0)}`,
            ),
            React.createElement(
              'span',
              { key: 'blocked', style: CLEANUP_LABEL },
              `${label('page.summary.blocked')}: ${Number(space.counts?.blocked ?? 0)}`,
            ),
            React.createElement(
              'span',
              { key: 'remote-size', style: CLEANUP_LABEL },
              `${label('page.summary.remoteSize')}: ${formatBytes(space.usedBytes, t)}${space.remoteComplete === false ? ` (${label('page.summary.incomplete')})` : ''}`,
            ),
            React.createElement(
              'span',
              { key: 'local-size', style: CLEANUP_LABEL },
              `${label('page.summary.localSize')}: ${formatBytes(space.usedLocalBytes, t)}${space.localComplete === false ? ` (${label('page.summary.incomplete')})` : ''}`,
            ),
            React.createElement(
              'span',
              { key: 'measured-at', style: CLEANUP_LABEL },
              `${label('page.summary.measuredAt')}: ${formatTime(space.measuredAt, t)}`,
            ),
          ]
          if (space.quotaEnabled) {
            summaryChildren.push(
              React.createElement(
                'span',
                { key: 'quota', style: CLEANUP_LABEL },
                `${label('page.quota')}: ${Number(space.quotaGiB ?? 0)} GiB${space.overQuota ? ` (${label('page.quotaOver')})` : ''}`,
              ),
            )
          } else {
            summaryChildren.push(
              React.createElement(
                'span',
                { key: 'quota', style: CLEANUP_LABEL },
                `${label('page.quota')}: ${label('page.quotaNotEnabled')}`,
              ),
              React.createElement(
                'span',
                { key: 'quota-disabled-hint', 'data-remote-worktree-quota-disabled-hint': 'true', style: MUTED },
                label('page.quotaNotEnabledHint'),
              ),
            )
          }
          if (space.localQuotaEnabled === true) {
            const localQuotaGiB =
              typeof space.localQuotaGiB === 'number' && Number.isFinite(space.localQuotaGiB) ? space.localQuotaGiB : 0
            const localFlags: string[] = []
            if (space.overLocalQuota === true) localFlags.push(label('page.localQuotaOver'))
            if (space.localComplete === false) localFlags.push(label('page.summary.incomplete'))
            const localUsage = `${label('page.localQuotaUsed')} ${formatBytes(space.usedLocalBytes, t)}${localFlags.length > 0 ? `, ${localFlags.join(', ')}` : ''}`
            summaryChildren.push(
              React.createElement(
                'span',
                {
                  key: 'local-quota',
                  'data-remote-worktree-local-quota': space.overLocalQuota === true ? 'over' : 'within',
                  style: CLEANUP_LABEL,
                },
                `${label('page.localQuota')}: ${localQuotaGiB} GiB (${localUsage})`,
              ),
            )
          } else {
            summaryChildren.push(
              React.createElement(
                'span',
                { key: 'local-quota', 'data-remote-worktree-local-quota': 'disabled', style: CLEANUP_LABEL },
                `${label('page.localQuota')}: ${label('page.quotaNotEnabled')}`,
              ),
              React.createElement(
                'span',
                { key: 'local-quota-disabled-hint', 'data-remote-worktree-local-quota-disabled-hint': 'true', style: MUTED },
                label('page.localQuotaNotEnabledHint'),
              ),
            )
          }
          const enforcement = isPlainObject(space.localEnforcement) ? space.localEnforcement : null
          if (enforcement) {
            const removedCount = Array.isArray(enforcement.removed) ? enforcement.removed.length : 0
            const retainedCount = Array.isArray(enforcement.retained) ? enforcement.retained.length : 0
            const stoppedAt =
              typeof enforcement.at === 'number' && Number.isFinite(enforcement.at) && enforcement.at > 0
                ? ` (${formatTime(enforcement.at, t)})`
                : ''
            summaryChildren.push(
              React.createElement(
                'span',
                { key: 'local-enforcement', 'data-remote-worktree-local-enforcement': 'true', style: CLEANUP_LABEL },
                `${label('page.localEnforcement')}: ${label('page.localEnforcementRemoved')} ${removedCount}, ${label('page.localEnforcementRetained')} ${retainedCount}, ${label('page.localEnforcementStopped')}: ${label(localEnforcementReasonKey(enforcement.stoppedReason))}${stoppedAt}`,
              ),
            )
          }
          const quotaDisabled = busy || space.quotaEnabled !== true
          summaryChildren.push(
            React.createElement(
              'button',
              {
                key: 'enforce-quota',
                type: 'button',
                'data-remote-worktree-action': 'enforce-quota',
                title: space.quotaEnabled !== true ? label('page.enforceQuotaDisabledReason') : undefined,
                disabled: quotaDisabled,
                style: { ...BUTTON, opacity: quotaDisabled ? 0.6 : 1 },
                onClick: () => {
                  void controller.enforceQuota()
                },
              },
              label('page.enforceQuota'),
            ),
          )
          worktreesChildren.push(
            React.createElement(
              'section',
              { key: 'summary', 'data-remote-worktree-summary': 'true', style: SUMMARY },
              summaryChildren,
            ),
          )
        }
        const records = Array.isArray(snapshot.cleanup) ? snapshot.cleanup : []
        const filtered = snapshot.workspaceFilter
          ? records.filter((record: any) => record && record.sourceWorkspaceId === snapshot.workspaceFilter)
          : records
        if (snapshot.cleanupError) {
          worktreesChildren.push(
            React.createElement(
              'span',
              {
                key: 'cleanup-error',
                'data-remote-worktree-cleanup-error': snapshot.cleanupError,
                style: ERROR,
                title: label(snapshot.cleanupError),
              },
              label(snapshot.cleanupError),
            ),
          )
        } else if (!snapshot.loaded && filtered.length === 0) {
          worktreesChildren.push(
            React.createElement(
              'span',
              { key: 'loading', 'data-remote-worktree-loading': 'true', style: CLEANUP_LABEL },
              label('page.loadingWorktrees'),
            ),
          )
        } else if (filtered.length === 0) {
          const noRecords = records.length === 0
          worktreesChildren.push(
            React.createElement(
              'span',
              {
                key: noRecords ? 'empty' : 'filter-empty',
                'data-remote-worktree-empty': noRecords ? 'true' : undefined,
                'data-remote-worktree-filter-empty': noRecords ? undefined : 'true',
                style: CLEANUP_LABEL,
              },
              label(noRecords ? 'page.noWorktrees' : 'page.noFilteredWorktrees'),
            ),
            React.createElement(
              'span',
              {
                key: noRecords ? 'empty-hint' : 'filter-empty-hint',
                'data-remote-worktree-empty-hint': noRecords ? 'true' : undefined,
                'data-remote-worktree-filter-empty-hint': noRecords ? undefined : 'true',
                style: MUTED,
              },
              label(noRecords ? 'page.noWorktreesHint' : 'page.noFilteredWorktreesHint'),
            ),
          )
        }
        filtered.forEach((record: any, index: number) => {
          const sessionId = typeof record?.sessionId === 'string' ? record.sessionId : ''
          const phase = worktreePhase(record)
          const keep = record?.keep === true
          const localCleanup = effectiveLocalMirrorCleanup(settings, record?.sourceWorkspaceId)
          const sourceId = typeof record?.sourceWorkspaceId === 'string' ? record.sourceWorkspaceId : ''
          const sourceWorkspace = sourceId
            ? workspaces.find((workspace: any) => workspace && workspace.id === sourceId)
            : null
          const sourceName = sourceId
            ? (typeof sourceWorkspace?.name === 'string' && sourceWorkspace.name.length > 0 ? sourceWorkspace.name : sourceId)
            : label('row.sourceWorkspaceUnknown')
          const mainChildren: any[] = [
            React.createElement(
              'span',
              { key: 'workspace', 'data-remote-worktree-row-workspace': sourceId, title: sourceId || undefined, style: MAIN_LABEL },
              `${label('row.sourceWorkspace')}: ${sourceName}`,
            ),
            React.createElement(
              'span',
              { key: 'branch', style: MAIN_LABEL },
              `${label('row.branch')}: ${String(record?.branch ?? '')}`,
            ),
            React.createElement(
              'span',
              { key: 'phase', 'data-remote-worktree-row-phase': phase, style: MAIN_LABEL },
              `${label('row.phase')}: ${label(`phase.worktree.${phase}`)}`,
            ),
            React.createElement(
              'span',
              { key: 'phase-hint', style: MUTED },
              label(`row.phaseHint.${phase}`),
            ),
          ]
          const secondaryChildren: any[] = [
            React.createElement(
              'span',
              { key: 'repository', style: CLEANUP_LABEL },
              `${label('row.repository')}: ${String(record?.repository ?? '')}`,
            ),
            React.createElement(
              'span',
              { key: 'remote', style: CLEANUP_LABEL },
              `${label('row.remote')}: ${stateLabel(t, record?.remoteState)}`,
            ),
            React.createElement(
              'span',
              { key: 'local', style: CLEANUP_LABEL },
              `${label('row.local')}: ${stateLabel(t, record?.localState)}`,
            ),
            React.createElement(
              'span',
              { key: 'keep', style: CLEANUP_LABEL },
              `${label('row.keep')}: ${label(keep ? 'row.keepSet' : 'row.keepUnset')}`,
            ),
          ]
          const detailChildren: any[] = []
          const reason = record?.reason?.message
          if (typeof reason === 'string' && reason.length > 0) {
            const blocked = record?.status === 'blocked'
            detailChildren.push(
              React.createElement(
                'span',
                { key: 'reason', style: blocked ? ERROR : NEUTRAL, title: reason },
                `${label('row.reason')}: ${reason}`,
              ),
            )
          }
          if (phase === 'removed' && record?.localState === 'not-applicable') {
            detailChildren.push(
              React.createElement(
                'span',
                { key: 'local-reclaimed', 'data-remote-worktree-local-reclaimed': 'true', style: CLEANUP_LABEL },
                label('row.localReclaimed'),
              ),
            )
          }
          const actionChildren: any[] = []
          for (const action of worktreeRowActions(record, phase, localCleanup)) {
            actionChildren.push(
              React.createElement(
                'button',
                {
                  key: action.action,
                  type: 'button',
                  'data-remote-worktree-action': action.action,
                  'data-remote-worktree-session': sessionId,
                  title: label(`row.actionTitle.${action.action}`),
                  disabled: busy,
                  style: { ...BUTTON, opacity: busy ? 0.6 : 1 },
                  onClick: () => {
                    void controller.act(action.action, sessionId)
                  },
                },
                label(action.key),
              ),
            )
          }
          const rowChildren: any[] = [
            React.createElement('div', { key: 'main', style: ROW_LAYER }, mainChildren),
            React.createElement('div', { key: 'secondary', style: ROW_SECONDARY }, secondaryChildren),
          ]
          if (detailChildren.length > 0) {
            rowChildren.push(React.createElement('div', { key: 'details', style: ROW_LAYER }, detailChildren))
          }
          if (actionChildren.length > 0) {
            rowChildren.push(React.createElement('div', { key: 'actions', style: ROW_LAYER }, actionChildren))
          }
          worktreesChildren.push(
            React.createElement(
              'div',
              {
                key: `${sessionId}-${index}`,
                'data-remote-worktree-row': phase,
                'data-remote-worktree-session': sessionId,
                style: ROW_CARD,
              },
              rowChildren,
            ),
          )
        })
        panelChildren.push(
          React.createElement(
            'div',
            { key: 'worktrees', 'data-remote-worktree-panel': 'worktrees', style: SECTION },
            worktreesChildren,
          ),
        )
      } else {
        const settingsChildren: any[] = []
        if (snapshot.settingsError) {
          settingsChildren.push(
            React.createElement(
              'div',
              {
                key: 'blocked',
                role: 'alert',
                'data-remote-worktree-settings-blocked': snapshot.settingsError.kind,
                style: BLOCKED,
              },
              label(snapshot.settingsError.message),
            ),
          )
        } else if (!settings) {
          settingsChildren.push(
            React.createElement(
              'span',
              { key: 'settings-loading', 'data-remote-worktree-loading': 'true', style: CLEANUP_LABEL },
              label('page.loadingSettings'),
            ),
          )
        } else {
          const selectedWorkspace =
            scope === 'workspace'
              ? workspaces.some((workspace: any) => workspace.id === settingsWorkspace)
                ? settingsWorkspace
                : snapshot.workspaceFilter && workspaces.some((workspace: any) => workspace.id === snapshot.workspaceFilter)
                  ? snapshot.workspaceFilter
                  : (workspaces[0]?.id ?? '')
              : ''
          const file = settings.file
          const globalLayer = isPlainObject(file?.global) ? file.global : {}
          const workspaceLayers = isPlainObject(file?.workspaces) ? file.workspaces : {}
          const workspaceLayer =
            scope === 'workspace' && selectedWorkspace && hasOwn(workspaceLayers, selectedWorkspace) && isPlainObject(workspaceLayers[selectedWorkspace])
              ? workspaceLayers[selectedWorkspace]
              : {}
          const resolvedForSelected =
            scope === 'workspace' && selectedWorkspace && snapshot.resolvedFor === selectedWorkspace
              ? snapshot.resolved
              : null
          const revision = Number.isInteger(file?.revision) ? file.revision : 0

          const changeScope = (nextScope: string): void => {
            setFormError(null)
            setDraft({})
            setScope(nextScope)
            if (nextScope === 'workspace') {
              const nextWorkspace = selectedWorkspace || workspaces[0]?.id || ''
              setSettingsWorkspace(nextWorkspace)
              if (nextWorkspace) void controller.resolveSettings(nextWorkspace)
            }
          }
          const clearField = async (field: string): Promise<void> => {
            if (!selectedWorkspace) return
            const result = await controller.saveSettings({
              scope: 'workspace',
              workspaceId: selectedWorkspace,
              clear: [field],
              expectedRevision: revision,
            })
            if (result?.ok === true) {
              removeDraftField(field)
              setFormError(null)
            }
          }
          const handleSave = async (): Promise<void> => {
            const keys = Object.keys(draft)
            if (keys.length === 0) return
            const patch: Record<string, any> = {}
            for (const field of keys) {
              if (!SETTING_FIELDS.includes(field)) continue
              const value = draft[field]
              if (field === 'quotaGiB' || field === 'localMirrorQuotaGiB') {
                const text = typeof value === 'string' ? value.trim() : String(value)
                const parsed = text.length === 0 ? NaN : Number(text)
                if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_QUOTA_GIB) {
                  setFormError('settings.invalidNumber')
                  return
                }
                patch[field] = parsed
                continue
              }
              patch[field] = value
            }
            if (Object.keys(patch).length === 0) return
            if (scope === 'workspace' && !selectedWorkspace) {
              setFormError('settings.noWorkspace')
              return
            }
            setFormError(null)
            const body: any =
              scope === 'global'
                ? { scope: 'global', patch, expectedRevision: revision }
                : { scope: 'workspace', workspaceId: selectedWorkspace, patch, expectedRevision: revision }
            const result = await controller.saveSettings(body)
            if (result?.ok === true) setDraft({})
          }

          const scopeSelect = React.createElement(
            'select',
            {
              key: 'scope-select',
              'data-remote-worktree-settings-scope': 'true',
              title: label('settings.scopeSwitchHint'),
              value: scope,
              disabled: busy,
              onChange: (event: any) => {
                const value = String(event?.target?.value ?? 'global')
                changeScope(value === 'workspace' ? 'workspace' : 'global')
              },
            },
            [
              React.createElement('option', { key: 'global', value: 'global' }, label('settings.scopeGlobal')),
              React.createElement('option', { key: 'workspace', value: 'workspace' }, label('settings.scopeWorkspace')),
            ],
          )
          settingsChildren.push(
            React.createElement(
              'div',
              { key: 'scope', style: ROW },
              [
                React.createElement('span', { key: 'label', style: CLEANUP_LABEL, title: label('settings.scopeSwitchHint') }, label('settings.scope')),
                scopeSelect,
              ],
            ),
          )
          if (scope === 'workspace') {
            if (workspaces.length === 0) {
              settingsChildren.push(
                React.createElement(
                  'span',
                  { key: 'no-workspace', 'data-remote-worktree-no-workspace': 'true', style: CLEANUP_LABEL },
                  label('settings.noWorkspace'),
                ),
              )
            } else {
              settingsChildren.push(
                React.createElement(
                  'div',
                  { key: 'workspace', style: ROW },
                  [
                    React.createElement('span', { key: 'label', style: CLEANUP_LABEL }, label('settings.workspace')),
                    React.createElement(
                      'select',
                      {
                        key: 'workspace-select',
                        'data-remote-worktree-settings-workspace': 'true',
                        value: selectedWorkspace,
                        disabled: busy,
                        onChange: (event: any) => {
                          const value = String(event?.target?.value ?? '')
                          setFormError(null)
                          setDraft({})
                          setSettingsWorkspace(value)
                          if (value) void controller.resolveSettings(value)
                        },
                      },
                      workspaces.map((workspace: any) =>
                        React.createElement(
                          'option',
                          { key: workspace.id, value: workspace.id },
                          workspace.name || workspace.id,
                        ),
                      ),
                    ),
                  ],
                ),
              )
            }
          }
          SETTING_FIELDS.forEach((field: string, fieldIndex: number) => {
            if (fieldIndex === 0) {
              settingsChildren.push(
                React.createElement(
                  'div',
                  { key: 'group-cleanup', 'data-remote-worktree-field-group': 'cleanup', style: FIELD_GROUP },
                  [
                    React.createElement('span', { key: 'title', style: FIELD_GROUP_TITLE }, label('settings.group.cleanup')),
                    React.createElement('span', { key: 'hint', style: MUTED }, label('settings.group.cleanupHint')),
                  ],
                ),
              )
            }
            if (fieldIndex === 4) {
              settingsChildren.push(
                React.createElement(
                  'div',
                  { key: 'group-creation', 'data-remote-worktree-field-group': 'creation', style: FIELD_GROUP },
                  [
                    React.createElement('span', { key: 'title', style: FIELD_GROUP_TITLE }, label('settings.group.creation')),
                    React.createElement('span', { key: 'hint', style: MUTED }, label('settings.group.creationHint')),
                  ],
                ),
              )
            }
            const overridden = scope === 'workspace' && Boolean(selectedWorkspace) && hasOwn(workspaceLayer, field)
            let baseValue: any
            if (scope === 'global') {
              baseValue = hasOwn(globalLayer, field) ? globalLayer[field] : settings.defaults?.[field]
            } else if (overridden) {
              baseValue = workspaceLayer[field]
            } else if (resolvedForSelected && isPlainObject(resolvedForSelected.settings) && hasOwn(resolvedForSelected.settings, field)) {
              baseValue = resolvedForSelected.settings[field]
            } else {
              baseValue = hasOwn(globalLayer, field) ? globalLayer[field] : settings.defaults?.[field]
            }
            const value = hasOwn(draft, field) ? draft[field] : baseValue
            const fieldChildren: any[] = [
              React.createElement('span', { key: 'label', style: CLEANUP_LABEL }, label(`settings.field.${field}`)),
            ]
            if (field === 'archiveCleanup' || field === 'submodules' || field === 'localMirrorCleanup') {
              fieldChildren.push(
                React.createElement('input', {
                  key: 'input',
                  type: 'checkbox',
                  'data-remote-worktree-input': field,
                  checked: Boolean(value),
                  disabled: busy,
                  onChange: (event: any) => setDraftField(field, Boolean(event?.target?.checked)),
                }),
              )
            } else if (field === 'executionMode') {
              fieldChildren.push(
                React.createElement(
                  'select',
                  {
                    key: 'input',
                    'data-remote-worktree-input': field,
                    value: String(value ?? 'auto'),
                    disabled: busy,
                    onChange: (event: any) => setDraftField(field, String(event?.target?.value ?? 'auto')),
                  },
                  EXECUTION_MODES.map((mode: string) =>
                    React.createElement('option', { key: mode, value: mode }, label(`settings.mode.${mode}`)),
                  ),
                ),
              )
            } else if (field === 'quotaGiB' || field === 'localMirrorQuotaGiB') {
              fieldChildren.push(
                React.createElement('input', {
                  key: 'input',
                  type: 'number',
                  min: 0,
                  'data-remote-worktree-input': field,
                  value: String(value ?? 0),
                  disabled: busy,
                  onChange: (event: any) => setDraftField(field, String(event?.target?.value ?? '')),
                }),
              )
            } else {
              fieldChildren.push(
                React.createElement('input', {
                  key: 'input',
                  type: 'text',
                  'data-remote-worktree-input': field,
                  value: String(value ?? ''),
                  disabled: busy,
                  onChange: (event: any) => setDraftField(field, String(event?.target?.value ?? '')),
                }),
              )
            }
            if (scope === 'workspace') {
              const hasDraftField = hasOwn(draft, field)
              const inheritedSource = hasOwn(globalLayer, field) ? 'settings.inheritedGlobal' : 'settings.inheritedDefault'
              fieldChildren.push(
                React.createElement(
                  'span',
                  {
                    key: 'state',
                    'data-remote-worktree-field-state': overridden ? 'overridden' : 'inherited',
                    'data-remote-worktree-field-draft': hasDraftField ? 'true' : undefined,
                    style: CLEANUP_LABEL,
                  },
                  label(
                    hasDraftField
                      ? (overridden ? 'settings.overriddenPending' : 'settings.pendingSave')
                      : (overridden ? 'settings.overridden' : inheritedSource),
                  ),
                ),
              )
              if (hasDraftField) {
                fieldChildren.push(
                  React.createElement(
                    'span',
                    { key: 'pending-hint', 'data-remote-worktree-field-draft-hint': 'true', style: MUTED },
                    label('settings.pendingSaveHint'),
                  ),
                )
              }
              if (overridden) {
                fieldChildren.push(
                  React.createElement(
                    'button',
                    {
                      key: 'inherit',
                      type: 'button',
                      'data-remote-worktree-inherit': field,
                      title: label('settings.inheritTitle'),
                      disabled: busy,
                      style: { ...BUTTON, opacity: busy ? 0.6 : 1 },
                      onClick: () => {
                        void clearField(field)
                      },
                    },
                    label('settings.inherit'),
                  ),
                )
              }
            }
            fieldChildren.push(
              React.createElement(
                'span',
                { key: 'help', 'data-remote-worktree-field-help': field, style: FIELD_HELP },
                label(`settings.help.${field}`),
              ),
            )
            settingsChildren.push(
              React.createElement(
                'div',
                { key: field, 'data-remote-worktree-field': field, style: FIELD },
                fieldChildren,
              ),
            )
          })
          const hasDraft = Object.keys(draft).length > 0
          const canSave = !busy && hasDraft && (scope === 'global' || Boolean(selectedWorkspace))
          const saveChildren: any[] = [
            React.createElement(
              'button',
              {
                key: 'save',
                type: 'button',
                'data-remote-worktree-save': 'true',
                disabled: !canSave,
                style: { ...BUTTON, opacity: canSave ? 1 : 0.6 },
                onClick: () => {
                  void handleSave()
                },
              },
              label(scope === 'global' ? 'settings.save' : 'settings.saveOverride'),
            ),
          ]
          if (hasDraft) {
            saveChildren.push(
              React.createElement(
                'button',
                {
                  key: 'discard',
                  type: 'button',
                  'data-remote-worktree-discard': 'true',
                  title: label('settings.discardDraftTitle'),
                  disabled: busy,
                  style: { ...BUTTON, opacity: busy ? 0.6 : 1 },
                  onClick: () => {
                    setDraft({})
                    setFormError(null)
                  },
                },
                label('settings.discardDraft'),
              ),
            )
          }
          saveChildren.push(
            React.createElement(
              'span',
              {
                key: 'save-status',
                'data-remote-worktree-save-status': hasDraft ? 'unsaved' : 'clean',
                style: MUTED,
              },
              label(hasDraft ? 'settings.unsavedChanges' : 'settings.noChanges'),
            ),
          )
          settingsChildren.push(
            React.createElement(
              'div',
              { key: 'save-area', style: ROW },
              saveChildren,
            ),
          )
          if (formError) {
            settingsChildren.push(
              React.createElement(
                'span',
                {
                  key: 'form-error',
                  'data-remote-worktree-form-error': formError,
                  style: ERROR,
                  title: label(formError),
                },
                label(formError),
              ),
            )
          }
          settingsChildren.push(
            React.createElement(
              'div',
              { key: 'revision-row', style: ROW },
              [
                React.createElement(
                  'span',
                  { key: 'revision', 'data-remote-worktree-revision': String(revision), style: MUTED },
                  `${label('settings.revision')}: ${revision}`,
                ),
                React.createElement(
                  'span',
                  { key: 'revision-hint', 'data-remote-worktree-revision-hint': 'true', style: MUTED },
                  label('settings.revisionHint'),
                ),
              ],
            ),
          )
        }
        panelChildren.push(
          React.createElement(
            'div',
            { key: 'settings', 'data-remote-worktree-panel': 'settings', style: SECTION },
            settingsChildren,
          ),
        )
      }

      const headerChildren: any[] = [
        React.createElement('span', { key: 'title', style: PAGE_TITLE }, label('settings.title')),
        refreshButton,
      ]
      return React.createElement(
        'section',
        { 'data-remote-worktree-page': 'true', style: PAGE },
        [
          React.createElement('div', { key: 'header', style: ROW }, headerChildren),
          React.createElement(
            'span',
            { key: 'description', 'data-remote-worktree-description': 'true', style: MUTED },
            label('page.description'),
          ),
          React.createElement(
            'div',
            { key: 'tabs', role: 'tablist', style: TAB_BAR },
            [tabButton('worktrees', 'tabs.worktrees'), tabButton('settings', 'tabs.settings')],
          ),
          ...(noticeChildren.length > 0
            ? [React.createElement('div', { key: 'notices', style: ROW }, noticeChildren)]
            : []),
          ...panelChildren,
        ],
      )
    }
  }

  /**
   * The New Session option: checking it arms the handoff of the blank Session, so its first message
   * is held until the remote worktree, the target Session and its bindings exist. Unchecking it
   * disarms; a handoff that is in flight or held cannot be disarmed, while a discarded one can be
   * armed again. While the arm travels to the Host the composer is blocked, so the first message
   * cannot be sent before the gate owns it.
   */
  function createOption(React: any, host: Host, blocks?: ComposerBlocks) {
    return function RemoteWorktreeOption(props: any) {
      const t = translateOf(props)
      const sessionId = typeof props?.sessionId === 'string' ? props.sessionId : ''
      const { controller, snapshot } = useHandoff(React, host, sessionId)
      const [pending, setPending]: [boolean | null, (next: boolean | null) => void] = React.useState(null)
      const [note, setNote]: [string | null, (next: string | null) => void] = React.useState(null)
      if (!controller) return null
      const phase = String(snapshot.state?.phase ?? 'idle')
      const started = phase !== 'idle' && phase !== 'armed'
      // A discarded handoff is settled but re-armable: its held message is gone and the Host accepts
      // a fresh arm for the same Session.
      const locked = started && phase !== 'cancelled'
      const requested = pending ?? phase === 'armed'
      // A local or unreadable Session gets no entry; an armed or settled handoff keeps its controls.
      if (phase === 'idle' && pending === null && snapshot.remoteBound !== true) return null
      const registry = typeof blocks?.set === 'function' ? blocks : null
      const disabled = snapshot.busy || pending !== null || locked || registry === null
      const change = (checked: boolean): void => {
        if (!registry) return
        const held = sessionId
        if (checked) {
          // The block goes up before the arm leaves, and comes down as soon as the arm settles:
          // the gate owns the first message from then on, so the composer must never stay deadlocked.
          try {
            registry.set(held, { reason: labelOf(t, 'option.blockReason') })
          } catch {
            setNote(labelOf(t, 'option.blockUnavailable'))
            return
          }
        }
        setNote(null)
        setPending(checked)
        const release = (): void => {
          if (checked) {
            try {
              registry.set(held, undefined)
            } catch {
              // The registry already forgot this Session; nothing is left to release.
            }
          }
          setPending(null)
        }
        void controller.run(checked ? 'arm' : 'disarm').then(release, release)
      }
      const children: any[] = [
        React.createElement('input', {
          key: 'check',
          type: 'checkbox',
          checked: requested,
          disabled,
          onChange: (event: any) => change(Boolean(event?.target?.checked)),
        }),
        React.createElement('span', { key: 'label' }, labelOf(t, 'option.newWorktree')),
      ]
      if (started) {
        children.push(React.createElement('span', { key: 'phase' }, phaseLabel(t, phase)))
      }
      const unavailable = registry === null ? labelOf(t, 'option.blockUnavailable') : note
      if (unavailable) {
        children.push(React.createElement('span', { key: 'note', style: ERROR, title: unavailable }, unavailable))
      }
      // The settling actions and the hold's own error live on the input dock card, not here.
      children.push(...errorSpans(React, snapshot, phase, false, false))
      return React.createElement('label', { 'data-remote-worktree-option': phase, style: OPTION }, children)
    }
  }

  /** Read a public Client service without requiring it: an older Host or a stripped test ctx has none. */
  function readOptionalService(ctx: any, name: string): any {
    if (!ctx) return null
    try {
      if (typeof ctx.get === 'function') {
        const value = ctx.get(name)
        if (value) return value
      }
    } catch {
      // A missing or misbehaving service is treated as absent, never as a render failure.
    }
    try {
      const value = ctx[name]
      if (value) return value
    } catch {
      // Same: reading an absent property must not take the header down.
    }
    return null
  }

  /**
   * The Session input dock card: the Host's snapshot of the worktree preparation and its real
   * four-stage progress, the full failure and its recent attempt history. It renders only while
   * preparation runs or after a settling phase, and it never derives a stage from the phase.
   */
  function createProgress(React: any, host: Host) {
    return function RemoteWorktreeProgress(props: any) {
      const t = translateOf(props)
      const sessionId = typeof props?.sessionId === 'string' ? props.sessionId : ''
      const { controller, snapshot } = useHandoff(React, host, sessionId)
      if (!controller) return null
      const phase = String(snapshot.state?.phase ?? 'idle')
      const progress = snapshot.state?.progress
      if (!progress || (phase !== 'holding' && !SETTLING.has(phase))) return null
      const busy = phase === 'holding'
      const title = labelOf(t, PROGRESS_TITLE_KEYS[phase] ?? 'progress.title.holding')
      const stages = Array.isArray(progress.stages) ? progress.stages : []
      const steps = stages.map((stage: any, index: number) => {
        const name = String(stage?.stage ?? '')
        const state = String(stage?.state ?? 'pending')
        const hostCurrent = typeof progress.current === 'string' && progress.current !== '' ? progress.current : ''
        const current = state === 'running' && (hostCurrent === '' || hostCurrent === name)
        const skipReason = state === 'skipped' ? progressSkipLabel(t, stage?.reason) : ''
        const stateText =
          state === 'skipped' && skipReason
            ? skipReason
            : state === 'skipped'
              ? labelOf(t, 'progress.state.skipped')
              : progressStateLabel(t, state)
        return React.createElement(
          'li',
          {
            key: name !== '' ? name : `stage-${index}`,
            'data-remote-worktree-step': name,
            'data-state': state,
            'data-remote-worktree-step-reason': stage?.reason || undefined,
            'data-remote-worktree-current': current ? 'true' : undefined,
            'aria-current': current ? 'step' : undefined,
            style: state === 'skipped' ? { ...PROGRESS_STEP, ...PROGRESS_NEUTRAL } : PROGRESS_STEP,
          },
          React.createElement('span', { key: 'glyph', style: PROGRESS_GLYPH, 'aria-hidden': 'true' }, STAGE_GLYPHS[state] ?? '·'),
          React.createElement('span', { key: 'stage' }, stageLabel(t, name)),
          React.createElement(
            'span',
            {
              key: 'state',
              'data-remote-worktree-step-state': state,
              style: state === 'skipped' ? PROGRESS_NEUTRAL : PROGRESS_MUTED,
            },
            stateText,
          ),
        )
      })
      const children: any[] = [
        React.createElement(
          'div',
          { key: 'header', style: PROGRESS_HEADER },
          React.createElement('span', { key: 'title', style: PROGRESS_TITLE }, title),
        ),
      ]
      if (steps.length > 0) {
        children.push(React.createElement('ul', { key: 'steps', 'data-remote-worktree-steps': '', style: PROGRESS_STEPS }, steps))
      }
      if (SETTLING.has(phase)) {
        const errors = errorSpans(React, snapshot, phase, true, true)
        if (errors.length > 0) {
          children.push(
            React.createElement('div', { key: 'errors', 'data-remote-worktree-progress-errors': '', style: PROGRESS_STACK }, errors),
          )
        }
        const history = Array.isArray(snapshot.state?.attemptHistory) ? snapshot.state.attemptHistory.slice(-10) : []
        if (history.length > 0) {
          const rows = history.map((entry: any, index: number) => {
            const attempt = Number.isInteger(entry?.attempt) ? entry.attempt : index + 1
            const outcome = typeof entry?.outcome === 'string' ? entry.outcome : ''
            const failedStage = typeof entry?.failedStage === 'string' ? entry.failedStage : ''
            const message = errorMessageOf(entry?.error)
            const rowChildren: any[] = [
              React.createElement('span', { key: 'attempt', style: PROGRESS_MUTED }, `#${attempt}`),
            ]
            if (outcome) {
              rowChildren.push(React.createElement('span', { key: 'outcome' }, progressOutcomeLabel(t, outcome)))
            }
            if (failedStage) {
              rowChildren.push(
                React.createElement('span', { key: 'stage', 'data-remote-worktree-history-stage': failedStage }, stageLabel(t, failedStage)),
              )
            }
            if (message) {
              rowChildren.push(
                React.createElement(
                  'span',
                  { key: 'error', 'data-remote-worktree-history-error': '', style: PROGRESS_SUMMARY, title: message },
                  summarizeError(message),
                ),
              )
            }
            return React.createElement(
              'li',
              {
                key: `${attempt}-${index}`,
                'data-remote-worktree-history-attempt': String(attempt),
                'data-remote-worktree-history-outcome': outcome || undefined,
                'data-remote-worktree-history-current': entry?.attempt === progress?.attempt ? 'true' : undefined,
                style: PROGRESS_HISTORY_ROW,
              },
              rowChildren,
            )
          })
          children.push(
            React.createElement(
              'div',
              { key: 'history', 'data-remote-worktree-history': '', style: PROGRESS_HISTORY },
              React.createElement('span', { key: 'history-title', style: PROGRESS_MUTED }, labelOf(t, 'progress.history')),
              React.createElement('ul', { key: 'history-list', style: PROGRESS_HISTORY_LIST }, rows),
            ),
          )
        }
        children.push(
          React.createElement(
            'div',
            { key: 'actions', 'data-remote-worktree-progress-actions': '', style: PROGRESS_ACTIONS },
            actionButton(React, controller, snapshot, labelOf(t, 'action.retry'), 'retry'),
            actionButton(React, controller, snapshot, labelOf(t, 'action.discard'), 'cancel'),
          ),
        )
      }
      return React.createElement(
        'div',
        { 'data-remote-worktree-progress': phase, style: PROGRESS_DOCK },
        React.createElement(
          'section',
          { 'data-remote-worktree-progress-card': '', 'aria-label': title, 'aria-busy': busy, style: PROGRESS_CARD },
          children,
        ),
      )
    }
  }

  /**
   * The Session header entry: the cleanup state of this Session and the local shortcuts to its
   * worktree. The handoff progress, its settling actions and its errors live on the input dock
   * card, so a Session without cleanup or worktree shortcuts shows nothing in its header.
   */
  function createStatus(React: any, host: Host, resolveWorkspace?: () => any) {
    return function RemoteWorktreeStatus(props: any) {
      const t = translateOf(props)
      const sessionId = typeof props?.sessionId === 'string' ? props.sessionId : ''
      const { controller, snapshot } = useHandoff(React, host, sessionId)
      const [note, setNote]: [{ key: string } | null, (next: { key: string } | null) => void] = React.useState(null)
      React.useEffect(() => {
        if (!note) return undefined
        const timer = setTimeout(() => setNote(null), COPY_NOTE_MS)
        return () => clearTimeout(timer)
      }, [note])
      if (!controller) return null
      const phase = String(snapshot.state?.phase ?? 'idle')
      const cleanupStatus = typeof snapshot.cleanup?.status === 'string' ? snapshot.cleanup.status : ''
      const children: any[] = []
      if (cleanupStatus) {
        children.push(
          ...cleanupNotice(React, snapshot, t),
          ...cleanupActions(React, controller, snapshot, cleanupStatus, t),
        )
      }
      const state = snapshot.state
      const targetSessionId = typeof state?.targetSessionId === 'string' ? state.targetSessionId : ''
      if (targetSessionId) {
        let workspace: any = null
        try {
          workspace = typeof resolveWorkspace === 'function' ? resolveWorkspace() : null
        } catch {
          workspace = null
        }
        if (workspace && typeof workspace.openSession === 'function') {
          children.push(
            plainButton(React, 'open', labelOf(t, 'action.open'), () => {
              try {
                const opened = workspace.openSession(targetSessionId)
                if (opened && typeof opened.then === 'function') {
                  opened.catch(() => setNote({ key: 'open.failed' }))
                }
              } catch {
                setNote({ key: 'open.failed' })
              }
            }),
          )
        }
      }
      const pathValue =
        typeof state?.remotePath === 'string' && state.remotePath.length > 0
          ? state.remotePath
          : typeof state?.worktreePath === 'string' && state.worktreePath.length > 0
            ? state.worktreePath
            : ''
      const copy = (value: string): void => {
        let clipboard: any = null
        try {
          clipboard = typeof navigator !== 'undefined' ? navigator?.clipboard : null
        } catch {
          clipboard = null
        }
        if (!clipboard || typeof clipboard.writeText !== 'function') {
          setNote({ key: 'copy.failed' })
          return
        }
        let pending: any
        try {
          pending = clipboard.writeText(value)
        } catch {
          setNote({ key: 'copy.failed' })
          return
        }
        Promise.resolve(pending).then(
          () => setNote({ key: 'copy.copied' }),
          () => setNote({ key: 'copy.failed' }),
        )
      }
      if (pathValue) {
        children.push(plainButton(React, 'copy-path', labelOf(t, 'action.copyPath'), () => copy(pathValue)))
      }
      const localMirror = typeof state?.localMirror === 'string' ? state.localMirror : ''
      if (localMirror) {
        children.push(plainButton(React, 'copy-mirror', labelOf(t, 'action.copyMirror'), () => copy(localMirror)))
      }
      if (note) {
        children.push(
          React.createElement(
            'span',
            {
              key: 'local-note',
              'data-remote-worktree-note': note.key,
              style: note.key === 'copy.copied' ? CLEANUP_LABEL : ERROR,
              title: labelOf(t, note.key),
            },
            labelOf(t, note.key),
          ),
        )
      }
      const archive = typeof snapshot.state?.archiveError?.message === 'string' && snapshot.state.archiveError.message !== ''
      // A handoff refusal or transport error is shown here only beside cleanup or archive content;
      // a plain handoff failure is the dock card's to report.
      const errors = cleanupStatus || archive ? errorSpans(React, snapshot, phase, true, false) : []
      children.push(...errors)
      if (children.length === 0) return null
      return React.createElement(
        'span',
        {
          'data-remote-worktree': phase,
          'data-remote-worktree-cleanup': cleanupStatus || undefined,
          style: errors.length ? { ...ROW, flexWrap: 'wrap', alignItems: 'flex-start', whiteSpace: 'normal' } : ROW,
        },
        children,
      )
    }
  }

  function createClient(require: (name: string) => any) {
    return {
      inject: ['slots', 'conversation', 'locale'],
      apply(ctx: any): void {
        const React = require('react')
        const host: Host = {
          call: callHost,
          listCleanup: callCleanupList,
          readSettings: (workspaceId?: string | null) => callSettings(workspaceId),
          saveSettings: (body: any) => callSettings(null, body),
          readSpace: (workspaceId?: string | null) => callSpace(workspaceId),
          enforceQuota: (workspaceId?: string | null) => callEnforceQuota(workspaceId),
        }
        const slots = ctx.slots
        const blocks: ComposerBlocks | undefined = ctx.conversation?.blocks
        const locale = readOptionalService(ctx, 'locale')
        const canTranslate = locale !== null && typeof locale.bind === 'function'
        if (canTranslate && typeof locale.register === 'function') {
          try {
            const install = () => locale.register(LOCALE_NS, { zh: STRINGS.zh, en: STRINGS.en })
            if (typeof ctx.effect === 'function') ctx.effect(install, 'remote-worktree:locale')
            else install()
          } catch {
            // Without a Locale service the components keep their built-in English labels.
          }
        }
        const spec = (base: Record<string, any>) => (canTranslate ? { ...base, locale: LOCALE_NS } : base)
        const labelTranslate = (): Translate => {
          if (!canTranslate) return fallbackTranslate
          try {
            const bound = locale.bind(LOCALE_NS)
            return typeof bound === 'function' ? bound : fallbackTranslate
          } catch {
            return fallbackTranslate
          }
        }
        slots.inject('conversation.hero.options', () =>
          slots.register(
            spec({ name: 'conversation.hero.options', id: 'remote-worktree.option' }),
            createOption(React, host, blocks),
          ),
        )
        slots.inject('conversation.input.dock', () =>
          slots.register(
            spec({ name: 'conversation.input.dock', id: 'remote-worktree.progress', order: 5 }),
            createProgress(React, host),
          ),
        )
        slots.inject('conversation.session.header.actions', () =>
          slots.register(
            spec({ name: 'conversation.session.header.actions', id: 'remote-worktree.status', order: 45 }),
            createStatus(React, host, () => readOptionalService(ctx, 'uiWorkspace')),
          ),
        )
        slots.inject('settings.section', () =>
          slots.register(
            spec({
              name: 'settings.section',
              id: 'remote-worktree',
              order: 60,
              label: () => labelOf(labelTranslate(), 'settings.title'),
            }),
            createSettingsPage(React, host),
          ),
        )
      },
    }
  }

  const scope = globalThis as any
  scope.__dshRemoteWorktreeClient = {
    createClient,
    createHandoffController,
    createOption,
    createProgress,
    createStatus,
    createPageController,
    createSettingsPage,
    callHost,
    callCleanupList,
    callSettings,
    callSpace,
    callEnforceQuota,
  }
  const loader = scope.__ModuleLoader__
  if (loader && typeof loader.load === 'function') {
    loader.load({
      id: PACKAGE_ID,
      factory: (require: (name: string) => any) => createClient(require),
    })
  }
})()
