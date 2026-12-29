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
  const POLL_MS = 2000
  const COPY_NOTE_MS = 3000
  const LOCALE_NS = 'remote-worktree'
  const IDLE_SNAPSHOT = { state: null, cleanup: null, remoteBound: false, busy: false, error: null }
  const REQUEST_TIMEOUT_MS = 30000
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
  /** The cleanup statuses that still own a worktree and can be retried or dismissed. */
  const CLEANUP_ACTIONS = new Set(['pending', 'retained', 'blocked'])
  /** The phases whose held message waits for a decision: retry it, or discard it. */
  const SETTLING = new Set(['failed', 'blocked', 'aborted'])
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
  const CLEANUP_LABEL = { fontSize: 11, whiteSpace: 'nowrap' }
  const PANEL = {
    position: 'fixed',
    right: 12,
    bottom: 12,
    zIndex: 40,
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
    maxWidth: 340,
    maxHeight: '40vh',
    overflowY: 'auto',
    padding: '8px 10px',
    fontSize: 11,
    background: 'var(--dsw-alias-bg-l1, #fff)',
    border: '1px solid var(--dsw-alias-border-l2, #ccc)',
    borderRadius: 6,
    boxShadow: '0 2px 8px rgba(0, 0, 0, 0.12)',
    color: 'inherit',
  }
  const PANEL_TITLE = { fontSize: 11, fontWeight: 600 }
  const PANEL_ROW = { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }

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

  /** The read-only list of cleanup records; removed records are filtered out by the panel. */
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
  function errorSpans(React: any, snapshot: Snapshot, phase: string): any[] {
    const spans: any[] = []
    if (snapshot.error) {
      spans.push(React.createElement('span', { key: 'error', style: ERROR, title: snapshot.error }, snapshot.error))
    }
    const reason = snapshot.state?.error?.message
    if (!snapshot.error && reason && SETTLING.has(phase)) {
      spans.push(React.createElement('span', { key: 'reason', style: ERROR, title: reason }, reason))
    }
    const archive = snapshot.state?.archiveError?.message
    if (!snapshot.error && archive) {
      spans.push(React.createElement('span', { key: 'archive', style: ERROR, title: archive }, archive))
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

  interface CleanupSnapshot {
    records: any[]
    busy: boolean
    error: string | null
  }

  interface CleanupController {
    subscribe(listener: () => void): () => void
    get(): CleanupSnapshot
    poll(): Promise<any>
    act(action: string, sessionId: string): Promise<any>
  }

  const IDLE_CLEANUP_SNAPSHOT: CleanupSnapshot = { records: [], busy: false, error: null }

  /**
   * The global cleanup list: one read at a time and one action at a time. A poll never races
   * an action, an action always refreshes the list afterwards, and a failure keeps the last
   * known records with a generic note instead of emptying the panel or surfacing raw errors.
   */
  function createCleanupController(host: Host): CleanupController {
    const listeners = new Set<() => void>()
    let snapshot: CleanupSnapshot = IDLE_CLEANUP_SNAPSHOT
    let inFlight: Promise<any> | null = null

    const publish = (next: CleanupSnapshot): void => {
      if (JSON.stringify(next) === JSON.stringify(snapshot)) return
      snapshot = next
      for (const listener of [...listeners]) listener()
    }

    const readRecords = async (): Promise<any[]> => {
      if (typeof host.listCleanup !== 'function') throw new Error('The cleanup list is unavailable.')
      const listed = await host.listCleanup()
      if (!listed || listed.ok !== true || !Array.isArray(listed.records)) {
        throw new Error('The cleanup list is unavailable.')
      }
      return listed.records
    }

    const track = (task: Promise<any>): Promise<any> => {
      inFlight = task
      const clear = (): void => {
        if (inFlight === task) inFlight = null
      }
      void task.then(clear, clear)
      return task
    }

    const poll = (): Promise<any> => {
      if (inFlight) return inFlight
      return track(
        (async () => {
          try {
            const records = await readRecords()
            publish({ records, busy: snapshot.busy, error: null })
            return { ok: true, records }
          } catch {
            publish({ records: snapshot.records, busy: snapshot.busy, error: 'cleanup.listFailed' })
            return { ok: false, error: 'cleanup.listFailed' }
          }
        })(),
      )
    }

    const act = (action: string, sessionId: string): Promise<any> => {
      if (snapshot.busy) return Promise.resolve({ ok: false, error: 'cleanup.actionFailed' })
      // Claim the single flight synchronously, before any poll has finished: a second click or call
      // while that poll is still in flight sees busy and is refused instead of queueing another
      // Host action behind the first one.
      publish({ records: snapshot.records, busy: true, error: null })
      const run = async (): Promise<any> => {
        let answer: any = null
        let error: string | null = null
        try {
          answer = await host.call(action, sessionId)
          if (answer?.ok !== true) error = 'cleanup.actionFailed'
        } catch {
          error = 'cleanup.actionFailed'
        }
        try {
          const records = await readRecords()
          publish({ records, busy: false, error })
        } catch {
          publish({ records: snapshot.records, busy: false, error: error ?? 'cleanup.listFailed' })
        }
        return answer ?? { ok: false, error }
      }
      const running = inFlight
      const task = running ? running.then(run, run) : run()
      return track(task)
    }

    return {
      subscribe(listener: () => void): () => void {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
      get(): CleanupSnapshot {
        return snapshot
      },
      poll,
      act,
    }
  }

  /** The short identity of a record: its branch when there is one, else a clipped Session id. */
  function cleanupShortId(record: any): string {
    const branch = typeof record?.branch === 'string' ? record.branch.trim() : ''
    if (branch) return branch
    const sessionId = typeof record?.sessionId === 'string' ? record.sessionId : ''
    return sessionId.length > 8 ? `${sessionId.slice(0, 8)}…` : sessionId
  }

  function cleanupPanelButton(
    React: any,
    controller: CleanupController,
    snapshot: CleanupSnapshot,
    text: string,
    action: string,
    sessionId: string,
  ) {
    return React.createElement(
      'button',
      {
        key: action,
        type: 'button',
        disabled: snapshot.busy,
        style: { ...BUTTON, opacity: snapshot.busy ? 0.6 : 1 },
        onClick: () => {
          void controller.act(action, sessionId)
        },
      },
      text,
    )
  }

  /**
   * The global cleanup panel: shown only while a record still owns a worktree (pending,
   * retained or blocked). A removed record stays out of it, because restoring one belongs to
   * the header of its unarchived target Session.
   */
  function createCleanupOverlay(React: any, host: Host) {
    return function RemoteWorktreeCleanupOverlay(props: any) {
      const t = translateOf(props)
      const controller = React.useMemo(() => createCleanupController(host), [])
      const snapshot = React.useSyncExternalStore(
        (listener: () => void) => controller.subscribe(listener),
        () => controller.get(),
      )
      React.useEffect(() => {
        void controller.poll()
        const timer = setInterval(() => {
          void controller.poll()
        }, POLL_MS)
        return () => clearInterval(timer)
      }, [controller])
      const rows = snapshot.records.filter((record: any) =>
        CLEANUP_ACTIONS.has(String(record?.status ?? '')),
      )
      if (rows.length === 0 && !snapshot.error) return null
      const children: any[] = [
        React.createElement('span', { key: 'panel-title', style: PANEL_TITLE }, labelOf(t, 'cleanup.panelTitle')),
      ]
      for (let index = 0; index < rows.length; index += 1) {
        const record = rows[index]
        const status = String(record.status)
        const kept = record.keep === true
        const shortId = cleanupShortId(record)
        const sessionId = typeof record.sessionId === 'string' ? record.sessionId : ''
        const rowChildren: any[] = [
          React.createElement('span', { key: 'id', style: CLEANUP_LABEL, title: shortId }, shortId),
          React.createElement('span', { key: 'status', style: CLEANUP_LABEL }, cleanupLabel(t, status, kept)),
        ]
        const reason = record.reason?.message
        if (typeof reason === 'string' && reason.length > 0) {
          rowChildren.push(React.createElement('span', { key: 'reason', style: ERROR, title: reason }, reason))
        }
        if (kept) {
          rowChildren.push(
            cleanupPanelButton(React, controller, snapshot, labelOf(t, 'action.unkeep'), 'unkeep', sessionId),
            cleanupPanelButton(React, controller, snapshot, labelOf(t, 'action.dismiss'), 'dismiss', sessionId),
          )
        } else {
          rowChildren.push(
            cleanupPanelButton(React, controller, snapshot, labelOf(t, 'action.retryCleanup'), 'cleanup', sessionId),
            cleanupPanelButton(React, controller, snapshot, labelOf(t, 'action.keep'), 'keep', sessionId),
            cleanupPanelButton(React, controller, snapshot, labelOf(t, 'action.dismiss'), 'dismiss', sessionId),
          )
        }
        children.push(
          React.createElement(
            'div',
            {
              key: `${sessionId}-${index}`,
              'data-remote-worktree-cleanup-row': status,
              'data-remote-worktree-cleanup-id': shortId,
              style: PANEL_ROW,
            },
            rowChildren,
          ),
        )
      }
      if (snapshot.error) {
        const text = labelOf(t, snapshot.error)
        children.push(
          React.createElement(
            'span',
            {
              key: 'error',
              'data-remote-worktree-cleanup-error': snapshot.error,
              style: ERROR,
              title: text,
            },
            text,
          ),
        )
      }
      return React.createElement(
        'section',
        {
          'data-remote-worktree-cleanup-panel': 'true',
          role: 'region',
          'aria-label': labelOf(t, 'cleanup.panelTitle'),
          style: PANEL,
        },
        children,
      )
    }
  }

  /**
   * The New Session option: checking it arms the handoff of the blank Session, so its first message
   * is held until the remote worktree, the target Session and its bindings exist. Unchecking it
   * disarms; a handoff that already started can only be retried or discarded. While the arm travels
   * to the Host the composer is blocked, so the first message cannot be sent before the gate owns it.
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
      const requested = pending ?? phase === 'armed'
      // A local or unreadable Session gets no entry; an armed or settled handoff keeps its controls.
      if (phase === 'idle' && pending === null && snapshot.remoteBound !== true) return null
      const registry = typeof blocks?.set === 'function' ? blocks : null
      const disabled = snapshot.busy || pending !== null || started || registry === null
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
      if (SETTLING.has(phase)) {
        children.push(
          actionButton(React, controller, snapshot, labelOf(t, 'action.retry'), 'retry'),
          actionButton(React, controller, snapshot, labelOf(t, 'action.discard'), 'cancel'),
        )
      }
      children.push(...errorSpans(React, snapshot, phase))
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
   * The Session header entry: what the handoff of this Session is doing, the way out of a held
   * message, and the local shortcuts to its worktree. A Session without a handoff shows nothing,
   * so an ordinary Session keeps its header.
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
      if (phase === 'idle' && !snapshot.error && !cleanupStatus) return null
      const children: any[] = [React.createElement('span', { key: 'label' }, phaseLabel(t, phase))]
      if (SETTLING.has(phase)) {
        children.push(
          actionButton(React, controller, snapshot, labelOf(t, 'action.retry'), 'retry'),
          actionButton(React, controller, snapshot, labelOf(t, 'action.discard'), 'cancel'),
        )
      }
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
      children.push(...errorSpans(React, snapshot, phase))
      return React.createElement(
        'span',
        {
          'data-remote-worktree': phase,
          'data-remote-worktree-cleanup': cleanupStatus || undefined,
          style: ROW,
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
        const host: Host = { call: callHost, listCleanup: callCleanupList }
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
        slots.inject('conversation.hero.options', () =>
          slots.register(
            spec({ name: 'conversation.hero.options', id: 'remote-worktree.option' }),
            createOption(React, host, blocks),
          ),
        )
        slots.inject('conversation.session.header.actions', () =>
          slots.register(
            spec({ name: 'conversation.session.header.actions', id: 'remote-worktree.status', order: 45 }),
            createStatus(React, host, () => readOptionalService(ctx, 'uiWorkspace')),
          ),
        )
        slots.inject('shell.overlay', () =>
          slots.register(
            spec({ name: 'shell.overlay', id: 'remote-worktree.cleanup' }),
            createCleanupOverlay(React, host),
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
    createStatus,
    createCleanupController,
    createCleanupOverlay,
    callHost,
    callCleanupList,
  }
  const loader = scope.__ModuleLoader__
  if (loader && typeof loader.load === 'function') {
    loader.load({
      id: PACKAGE_ID,
      factory: (require: (name: string) => any) => createClient(require),
    })
  }
})()
