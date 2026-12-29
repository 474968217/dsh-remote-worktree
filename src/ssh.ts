/**
 * Independent SSH transport for remote Git/worktree operations.
 *
 * Every operation starts its own system `ssh` process through the public ctx.subprocess
 * service with an explicit argv and no shell interpretation. The transport never reads SSH
 * configuration or credentials directly: the alias is handed to the system ssh client, and every
 * remote command is one argument. When the caller supplies the source dsh-remote target, the
 * runner first resolves the alias endpoint with `ssh -G` and fails closed unless host, port,
 * user, and proxy identity match the target; no remote command starts before that check.
 * Hosts must be Linux with git and flock; a failed probe stays failed.
 */

import { isValidSshAlias } from './config.js'
import { HandoffFailure, OK_MARKER, type CommandResult, type RemoteRunner, type RemoteTarget } from './remote.js'

export const SSH_COMMAND_TIMEOUT_MS = 120000
export const SSH_PROBE_TIMEOUT_MS = 15000
export const SSH_GRACE_MS = 5000
export const SSH_OUTPUT_LIMIT_BYTES = 4000
/** `ssh -G` prints the whole effective configuration, so its output cap is larger. */
const SSH_ENDPOINT_OUTPUT_LIMIT_BYTES = 65536

const MAX_TIMER_MS = 2147483647
const SSH_CONNECT_OPTIONS: readonly string[] = Object.freeze([
  '-T',
  '-o',
  'BatchMode=yes',
  '-o',
  'ConnectTimeout=10',
])

export type SshAbortCause = 'cancelled' | 'timeout' | 'closed'

export interface SshRunnerOptions {
  readonly ctx?: any
  /** Explicit subprocess service, used by callers that already hold the service. */
  readonly subprocess?: any
  readonly cwd?: string
  readonly timeoutMs?: number
  readonly outputLimitBytes?: number
  readonly graceMs?: number
  /** Source mirror binding whose endpoint the alias must resolve to before any remote command or probe. */
  readonly dshRemoteTarget?: RemoteTarget
}

function requirePositiveFinite(name: string, value: unknown, fallback: number, max: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > max) {
    throw new HandoffFailure('SSH_OPTIONS_INVALID', `The SSH runner option ${name} must be a positive finite number no larger than ${max}.`)
  }
  return value
}

function requirePositiveInteger(name: string, value: unknown, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new HandoffFailure('SSH_OPTIONS_INVALID', `The SSH runner option ${name} must be a positive integer.`)
  }
  return value
}

function validateSshCommand(command: unknown): asserts command is string {
  if (typeof command !== 'string' || command.trim().length === 0) {
    throw new HandoffFailure('SSH_COMMAND_INVALID', 'The SSH remote command must be a non-empty string.')
  }
  if (command.includes('\0')) {
    throw new HandoffFailure('SSH_COMMAND_INVALID', 'The SSH remote command contains a NUL byte.')
  }
}

/** Build the complete argv for one independent ssh invocation. */
export function buildSshArgv(executable: string, alias: string, command: string): readonly string[] {
  if (typeof executable !== 'string' || executable.trim().length === 0) {
    throw new HandoffFailure('SSH_EXECUTABLE_NOT_FOUND', 'The ssh executable path is empty.')
  }
  if (!isValidSshAlias(alias)) {
    throw new HandoffFailure('SSH_ALIAS_INVALID', 'The SSH alias must be a plain SSH config alias without user, host, path, or credentials.')
  }
  validateSshCommand(command)
  return Object.freeze([executable, ...SSH_CONNECT_OPTIONS, '--', alias, command])
}

export interface SshProbeResult {
  readonly platform: 'Linux'
  readonly git: boolean
  readonly flock: boolean
}

export const SSH_PROBE_MARKERS = Object.freeze({
  platform: '__RWT_PROBE_PLATFORM__',
  git: '__RWT_PROBE_GIT__',
  flock: '__RWT_PROBE_FLOCK__',
})

/** One remote command: reports uname -s, git presence, flock presence, then the OK marker. */
export const SSH_PROBE_COMMAND = [
  `printf '%s' '${SSH_PROBE_MARKERS.platform}'`,
  "uname -s 2>/dev/null || printf 'unknown'",
  `printf '\\n%s' '${SSH_PROBE_MARKERS.git}'`,
  "(command -v git >/dev/null 2>&1 && printf '1') || printf '0'",
  `printf '\\n%s' '${SSH_PROBE_MARKERS.flock}'`,
  "(command -v flock >/dev/null 2>&1 && printf '1') || printf '0'",
  `printf '\\n%s' '${OK_MARKER}'`,
].join('\n')

function probeLine(stdout: string, marker: string): string | null {
  const line = stdout.split(/\r?\n/).find((entry) => entry.startsWith(marker))
  return line === undefined ? null : line.slice(marker.length).trim()
}

function commandFailureDetail(result: CommandResult | undefined): string {
  if (!result) return ''
  const source = typeof result.stderr === 'string' && result.stderr.trim().length > 0 ? result.stderr : result.stdout
  if (typeof source !== 'string') return ''
  const line = source.trim().split(/\r?\n/)[0] ?? ''
  return line.slice(0, 300)
}

/**
 * Probe a remote host through a command runner (normally an SshRunner with the probe timeout).
 * Linux, git, and flock are all required; any other result fails without falling back.
 */
export async function probeSshHost(
  runner: Pick<RemoteRunner, 'run'>,
  options: { readonly signal?: AbortSignal } = {},
): Promise<SshProbeResult> {
  if (!runner || typeof runner.run !== 'function') {
    throw new HandoffFailure('CAPABILITY_MISSING', 'The SSH probe needs a command runner.')
  }
  const signal = options.signal ?? new AbortController().signal
  if (signal.aborted) throw new HandoffFailure('SSH_CANCELLED', 'The SSH host probe was cancelled.')
  const result = await runner.run(SSH_PROBE_COMMAND, signal)
  if (!result || result.ok !== true) {
    const detail = commandFailureDetail(result)
    throw new HandoffFailure('SSH_COMMAND_FAILED', detail.length > 0 ? `The SSH host probe failed: ${detail}` : 'The SSH host probe failed.')
  }
  const platform = probeLine(result.stdout, SSH_PROBE_MARKERS.platform)
  const git = probeLine(result.stdout, SSH_PROBE_MARKERS.git)
  const flock = probeLine(result.stdout, SSH_PROBE_MARKERS.flock)
  if (platform === null || git === null || flock === null) {
    throw new HandoffFailure('SSH_COMMAND_FAILED', 'The SSH host probe returned no recognizable result markers.')
  }
  if (platform !== 'Linux') {
    throw new HandoffFailure('SSH_UNSUPPORTED_PLATFORM', 'The standalone SSH transport supports Linux remote hosts only.')
  }
  if (git !== '0' && git !== '1') {
    throw new HandoffFailure('SSH_COMMAND_FAILED', 'The SSH host probe returned an unrecognized git check result.')
  }
  if (git === '0') throw new HandoffFailure('SSH_GIT_UNAVAILABLE', 'git is not available on the remote host.')
  if (flock !== '0' && flock !== '1') {
    throw new HandoffFailure('SSH_COMMAND_FAILED', 'The SSH host probe returned an unrecognized flock check result.')
  }
  if (flock === '0') throw new HandoffFailure('SSH_FLOCK_UNAVAILABLE', 'flock is not available on the remote host.')
  return Object.freeze({ platform: 'Linux' as const, git: true, flock: true })
}

type TransportCode = 'SSH_HOST_KEY_REJECTED' | 'SSH_AUTH_FAILED' | 'SSH_CONNECT_TIMEOUT'

function classifyTransportFailure(text: string): TransportCode | null {
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|No matching host key type found|Host key algorithm negotiation failed/i.test(text)) {
    return 'SSH_HOST_KEY_REJECTED'
  }
  if (/Permission denied\s*\(|Authentication failed|Too many authentication failures|No more authentication methods|Permission denied, please try again/i.test(text)) {
    return 'SSH_AUTH_FAILED'
  }
  if (/Connection timed out|Operation timed out|i\/o timeout|Connection timeout/i.test(text)) {
    return 'SSH_CONNECT_TIMEOUT'
  }
  return null
}

function transportFailure(code: TransportCode): HandoffFailure {
  if (code === 'SSH_HOST_KEY_REJECTED') return new HandoffFailure(code, 'The remote host key was rejected.')
  if (code === 'SSH_AUTH_FAILED') return new HandoffFailure(code, 'SSH authentication failed.')
  return new HandoffFailure(code, 'The SSH connection timed out.')
}

interface ExpectedSshEndpoint {
  readonly hostname: string
  readonly port: number
  readonly username: string
}

interface ResolvedSshEndpoint extends ExpectedSshEndpoint {
  /** A configured proxy command or jump host, or null when the alias connects directly. */
  readonly proxy: string | null
}

/** The endpoint identity the source remote target authorizes, or a fail-closed refusal. */
function expectedSshEndpoint(target: RemoteTarget | undefined): ExpectedSshEndpoint {
  if (!target || typeof target !== 'object') {
    throw new HandoffFailure(
      'SSH_ENDPOINT_UNVERIFIED',
      'The SSH runner requires the source dsh-remote target to verify the configured alias.',
    )
  }
  const hostname = typeof target.host === 'string' ? target.host.trim().toLowerCase() : ''
  const username = typeof target.username === 'string' ? target.username.trim() : ''
  const port = typeof target.port === 'number' ? target.port : NaN
  if (hostname.length === 0 || username.length === 0 || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new HandoffFailure(
      'SSH_ENDPOINT_UNVERIFIED',
      'The source dsh-remote target reports no complete host, port, and username to verify the SSH alias against.',
    )
  }
  return { hostname, port, username }
}

/** Build the argv that resolves one alias configuration without connecting anywhere. */
export function buildSshInspectArgv(executable: string, alias: string): readonly string[] {
  if (typeof executable !== 'string' || executable.trim().length === 0) {
    throw new HandoffFailure('SSH_EXECUTABLE_NOT_FOUND', 'The ssh executable path is empty.')
  }
  if (!isValidSshAlias(alias)) {
    throw new HandoffFailure('SSH_ALIAS_INVALID', 'The SSH alias must be a plain SSH config alias without user, host, path, or credentials.')
  }
  return Object.freeze([executable, '-G', ...SSH_CONNECT_OPTIONS, '--', alias])
}

/** Parse the effective configuration lines `ssh -G` prints, keeping the first value of each key. */
function parseSshConfigOutput(stdout: string): Map<string, string> {
  const values = new Map<string, string>()
  for (const raw of String(stdout).split(/\r?\n/)) {
    const line = raw.trim()
    if (line.length === 0) continue
    const match = /^([A-Za-z][A-Za-z0-9]*)\s+(.*)$/.exec(line)
    if (!match) continue
    const key = match[1].toLowerCase()
    if (!values.has(key)) values.set(key, match[2].trim())
  }
  return values
}

function parseResolvedSshEndpoint(stdout: string): ResolvedSshEndpoint | null {
  const config = parseSshConfigOutput(stdout)
  const hostname = (config.get('hostname') ?? '').trim().toLowerCase()
  const portText = (config.get('port') ?? '').trim()
  const username = (config.get('user') ?? '').trim()
  if (hostname.length === 0 || username.length === 0 || !/^[0-9]+$/.test(portText)) return null
  const port = Number(portText)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  let proxy: string | null = null
  for (const key of ['proxycommand', 'proxyjump']) {
    const value = (config.get(key) ?? '').trim()
    if (value.length > 0 && value.toLowerCase() !== 'none') {
      proxy = key + ' ' + value
      break
    }
  }
  return { hostname, port, username, proxy }
}
interface StreamRead {
  readonly text: string
  readonly overflow: boolean
}

/**
 * One independent system-ssh runner. Each run starts one process; close() cancels and terminates
 * whichever runs are still active. Output above the byte cap fails closed instead of truncating.
 */
export class SshRunner implements RemoteRunner {
  readonly alias: string
  private readonly expectedEndpoint: ExpectedSshEndpoint | null
  private verified = false
  private verifying: Promise<void> | null = null
  private readonly options: {
    readonly ctx: any
    readonly subprocess: any
    readonly cwd: string
    readonly timeoutMs: number
    readonly outputLimitBytes: number
    readonly graceMs: number
  }
  private readonly runs = new Map<AbortController, (cause: SshAbortCause) => void>()
  private readonly activeHandles = new Set<any>()
  private closed = false

  constructor(alias: string, options: SshRunnerOptions = {}) {
    if (!isValidSshAlias(alias)) {
      throw new HandoffFailure('SSH_ALIAS_INVALID', 'The SSH alias must be a plain SSH config alias without user, host, path, or credentials.')
    }
    this.alias = alias
    this.expectedEndpoint =
      options.dshRemoteTarget === undefined ? null : expectedSshEndpoint(options.dshRemoteTarget)
    const proc = (globalThis as any).process
    const defaultCwd = typeof proc?.cwd === 'function' ? String(proc.cwd()) : '.'
    const cwd = typeof options.cwd === 'string' && options.cwd.trim().length > 0 ? options.cwd : defaultCwd
    this.options = {
      ctx: options.ctx,
      subprocess: options.subprocess,
      cwd,
      timeoutMs: requirePositiveFinite('timeoutMs', options.timeoutMs, SSH_COMMAND_TIMEOUT_MS, MAX_TIMER_MS),
      outputLimitBytes: requirePositiveInteger('outputLimitBytes', options.outputLimitBytes, SSH_OUTPUT_LIMIT_BYTES),
      graceMs: requirePositiveFinite('graceMs', options.graceMs, SSH_GRACE_MS, MAX_TIMER_MS),
    }
  }

  private resolveSubprocess(): any {
    if (this.options.subprocess !== undefined) return this.options.subprocess
    try {
      if (this.options.ctx && typeof this.options.ctx.get === 'function') {
        const service = this.options.ctx.get('subprocess')
        if (service) return service
      }
    } catch {
      /* fall through to direct property access */
    }
    try {
      if (this.options.ctx && this.options.ctx.subprocess) return this.options.ctx.subprocess
    } catch {
      /* no subprocess service */
    }
    return undefined
  }

  private readStream(handle: any, name: 'stdout' | 'stderr', limit = this.options.outputLimitBytes): StreamRead {
    const reader = handle?.collected?.[name]
    if (!reader || typeof reader.readFrom !== 'function') {
      throw new HandoffFailure('CAPABILITY_MISSING', `The subprocess handle exposes no collected ${name} reader.`)
    }
    const read = reader.readFrom(0)
    const text = typeof read?.text === 'string' ? read.text : ''
    const overflow =
      read?.lossy === true || new TextEncoder().encode(text).length > limit
    return { text, overflow }
  }

  async run(command: string, signal?: AbortSignal): Promise<CommandResult> {
    if (this.closed) throw new HandoffFailure('SSH_CANCELLED', 'The SSH runner is closed.')
    validateSshCommand(command)
    if (signal?.aborted) throw new HandoffFailure('SSH_CANCELLED', 'The SSH command was cancelled.')
    if (this.expectedEndpoint !== null && !this.verified) {
      await this.ensureEndpointVerified(signal)
    }
    if (signal?.aborted) throw new HandoffFailure('SSH_CANCELLED', 'The SSH command was cancelled.')
    const result = await this.execute(
      (executable) => buildSshArgv(executable, this.alias, command),
      signal,
      this.options.timeoutMs,
      this.options.outputLimitBytes,
    )
    if (result.exitCode === 255) {
      const classified = classifyTransportFailure(result.stderr + '\n' + result.stdout)
      if (classified !== null) throw transportFailure(classified)
      throw new HandoffFailure('SSH_CONNECT_FAILED', 'ssh could not connect to the configured alias.')
    }
    if (result.exitSignal !== null || result.exitCode === null) {
      throw new HandoffFailure('SSH_CONNECT_FAILED', 'The ssh process ended by a signal before it reported an exit code.')
    }
    const ok = result.exitCode === 0 && result.stdout.includes(OK_MARKER)
    return { ok, stdout: result.stdout, stderr: result.stderr }
  }

  /**
   * Resolve the alias once before the first remote command. Concurrent runs share one lookup;
   * a failed lookup is not cached, and closing the runner aborts a lookup in flight.
   */
  private async ensureEndpointVerified(signal?: AbortSignal): Promise<void> {
    if (this.verified) return
    if (this.verifying === null) {
      const pending = this.verifyEndpoint().then(
        () => {
          this.verified = true
          this.verifying = null
        },
        (error: unknown) => {
          this.verifying = null
          throw error
        },
      )
      this.verifying = pending
      pending.catch(() => undefined)
    }
    const pending = this.verifying
    if (!signal || typeof signal.addEventListener !== 'function') {
      await pending
      return
    }
    if (signal.aborted) throw new HandoffFailure('SSH_CANCELLED', 'The SSH command was cancelled.')
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void =>
        reject(new HandoffFailure('SSH_CANCELLED', 'The SSH command was cancelled.'))
      signal.addEventListener('abort', onAbort, { once: true })
      pending.then(
        () => {
          signal.removeEventListener('abort', onAbort)
          resolve()
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort)
          reject(error)
        },
      )
    })
  }

  private async verifyEndpoint(): Promise<void> {
    const expected = this.expectedEndpoint
    if (expected === null) return
    let result: { exitCode: number | null; exitSignal: string | null; stdout: string; stderr: string }
    try {
      result = await this.execute(
        (executable) => buildSshInspectArgv(executable, this.alias),
        undefined,
        Math.min(this.options.timeoutMs, SSH_PROBE_TIMEOUT_MS),
        Math.max(this.options.outputLimitBytes, SSH_ENDPOINT_OUTPUT_LIMIT_BYTES),
      )
    } catch (error) {
      if (
        error instanceof HandoffFailure &&
        (error.code === 'SSH_CANCELLED' ||
          error.code === 'SSH_COMMAND_TIMEOUT' ||
          error.code === 'SSH_EXECUTABLE_NOT_FOUND' ||
          error.code === 'CAPABILITY_MISSING' ||
          error.code === 'SSH_OUTPUT_LIMIT')
      ) {
        throw error
      }
      const message = error instanceof Error ? error.message : String(error)
      throw new HandoffFailure('SSH_ENDPOINT_UNRESOLVED', `The SSH alias endpoint could not be resolved: ${message}`)
    }
    if (result.exitSignal !== null || result.exitCode === null || result.exitCode !== 0) {
      const detail = commandFailureDetail({ ok: false, stdout: result.stdout, stderr: result.stderr })
      throw new HandoffFailure(
        'SSH_ENDPOINT_UNRESOLVED',
        detail.length > 0
          ? `The SSH alias endpoint could not be resolved: ${detail}`
          : 'The SSH alias endpoint could not be resolved.',
      )
    }
    const resolved = parseResolvedSshEndpoint(result.stdout)
    if (resolved === null) {
      throw new HandoffFailure(
        'SSH_ENDPOINT_UNRESOLVED',
        'The SSH alias "' + this.alias + '" returned no usable endpoint configuration.',
      )
    }
    if (resolved.proxy !== null) {
      throw new HandoffFailure(
        'SSH_ENDPOINT_MISMATCH',
        'The SSH alias "' + this.alias + '" resolves through an SSH proxy (' + resolved.proxy + '), so its endpoint cannot be verified against the source remote target.',
      )
    }
    const differences: string[] = []
    if (resolved.hostname !== expected.hostname) {
      differences.push('host "' + resolved.hostname + '" instead of "' + expected.hostname + '"')
    }
    if (resolved.port !== expected.port) {
      differences.push('port ' + resolved.port + ' instead of ' + expected.port)
    }
    if (resolved.username !== expected.username) {
      differences.push('user "' + resolved.username + '" instead of "' + expected.username + '"')
    }
    if (differences.length > 0) {
      throw new HandoffFailure(
        'SSH_ENDPOINT_MISMATCH',
        'The SSH alias "' + this.alias + '" resolves to ' + differences.join(', ') + ' of the source remote target.',
      )
    }
  }

  private async execute(
    argvFor: (executable: string) => readonly string[],
    signal: AbortSignal | undefined,
    timeoutMs: number,
    outputLimitBytes: number,
  ): Promise<{
    readonly exitCode: number | null
    readonly exitSignal: string | null
    readonly stdout: string
    readonly stderr: string
  }> {
    const service = this.resolveSubprocess()
    if (
      !service ||
      typeof service.resolveExecutable !== 'function' ||
      typeof service.spawn !== 'function'
    ) {
      throw new HandoffFailure('CAPABILITY_MISSING', 'The Host exposes no subprocess service for ssh.')
    }
    const runAbort = new AbortController()
    let abortCause: SshAbortCause | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    let externalListener: (() => void) | undefined
    let handle: any
    const failureForAbort = (): HandoffFailure => {
      if (abortCause === 'timeout') {
        return new HandoffFailure('SSH_COMMAND_TIMEOUT', `The SSH command exceeded ${timeoutMs} ms.`)
      }
      if (abortCause === 'closed') {
        return new HandoffFailure('SSH_CANCELLED', 'The SSH runner closed while the command was running.')
      }
      return new HandoffFailure('SSH_CANCELLED', 'The SSH command was cancelled.')
    }
    const abortWith = (cause: SshAbortCause): void => {
      if (abortCause !== null) return
      abortCause = cause
      runAbort.abort()
    }
    this.runs.set(runAbort, abortWith)
    timer = setTimeout(() => abortWith('timeout'), timeoutMs)
    try {
      if (signal && typeof signal.addEventListener === 'function') {
        externalListener = () => abortWith('cancelled')
        signal.addEventListener('abort', externalListener, { once: true })
        if (signal.aborted) externalListener()
      }
      if (abortCause !== null) throw failureForAbort()
      const abortedPromise = new Promise<{ kind: 'aborted' }>((resolve) => {
        if (runAbort.signal.aborted) resolve({ kind: 'aborted' })
        else runAbort.signal.addEventListener('abort', () => resolve({ kind: 'aborted' }), { once: true })
      })
      const lookup = Promise.resolve()
        .then(() => service.resolveExecutable('ssh', undefined, runAbort.signal))
        .then(
          (executable: string) => ({ kind: 'resolved' as const, executable }),
          (error: unknown) => ({ kind: 'error' as const, error }),
        )
      const lookupSettled = await Promise.race([lookup, abortedPromise])
      if (lookupSettled.kind === 'aborted') throw failureForAbort()
      if (lookupSettled.kind === 'error') {
        if (abortCause !== null) throw failureForAbort()
        const error: any = lookupSettled.error
        const code = typeof error?.code === 'string' ? error.code : ''
        const message =
          code === 'SUBPROCESS_EXECUTABLE_NOT_FOUND' || code === 'ENOENT'
            ? 'The ssh executable could not be resolved in the Host execution world.'
            : 'The ssh executable could not be resolved; the SSH transport cannot start.'
        throw new HandoffFailure('SSH_EXECUTABLE_NOT_FOUND', message)
      }
      const executable = lookupSettled.executable
      if (abortCause !== null) throw failureForAbort()
      if (typeof executable !== 'string' || executable.trim().length === 0) {
        throw new HandoffFailure('SSH_EXECUTABLE_NOT_FOUND', 'The Host resolved no ssh executable.')
      }
      const spec = {
        argv: argvFor(executable),
        cwd: this.options.cwd,
        stdio: {
          stdin: 'ignore' as const,
          stdout: { maxBytes: outputLimitBytes },
          stderr: { maxBytes: outputLimitBytes },
        },
        graceMs: this.options.graceMs,
        signal: runAbort.signal,
      }
      try {
        handle = service.spawn(spec)
      } catch (error: any) {
        if (abortCause !== null) throw failureForAbort()
        const code = typeof error?.code === 'string' ? error.code : ''
        if (code === 'ENOENT' || error?.name === 'AbortError') {
          if (error?.name === 'AbortError') throw failureForAbort()
          throw new HandoffFailure('SSH_EXECUTABLE_NOT_FOUND', 'The ssh executable disappeared before it could start.')
        }
        throw new HandoffFailure('SSH_CONNECT_FAILED', 'The ssh process could not be started.')
      }
      if (!handle || typeof handle.done?.then !== 'function') {
        try {
          handle?.terminate?.()
        } catch {
          /* best-effort cleanup */
        }
        throw new HandoffFailure('CAPABILITY_MISSING', 'The subprocess service returned no managed ssh process handle.')
      }
      this.activeHandles.add(handle)
      const done = Promise.resolve(handle.done).then(
        (outcome: any) => ({ kind: 'done' as const, outcome }),
        (error: unknown) => ({ kind: 'error' as const, error }),
      )
      const settled = await Promise.race([done, abortedPromise])
      if (settled.kind === 'aborted') {
        try {
          handle.terminate?.()
        } catch {
          /* best-effort termination */
        }
        throw failureForAbort()
      }
      if (settled.kind === 'error') {
        if (abortCause !== null) throw failureForAbort()
        const error: any = settled.error
        const code = typeof error?.code === 'string' ? error.code : ''
        if (code === 'ENOENT') {
          throw new HandoffFailure('SSH_EXECUTABLE_NOT_FOUND', 'The ssh executable could not be started.')
        }
        throw new HandoffFailure('SSH_CONNECT_FAILED', 'The ssh process failed before it could complete.')
      }
      const outcome: any = settled.outcome
      const stdout = this.readStream(handle, 'stdout', outputLimitBytes)
      const stderr = this.readStream(handle, 'stderr', outputLimitBytes)
      if (stdout.overflow || stderr.overflow) {
        throw new HandoffFailure(
          'SSH_OUTPUT_LIMIT',
          `The ssh command produced more than ${outputLimitBytes} bytes of output.`,
        )
      }
      const exitCode = typeof outcome?.exitCode === 'number' ? outcome.exitCode : null
      const exitSignal = outcome?.signal == null ? null : String(outcome.signal)
      return { exitCode, exitSignal, stdout: stdout.text, stderr: stderr.text }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (signal && externalListener && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', externalListener)
      }
      this.runs.delete(runAbort)
      if (handle) this.activeHandles.delete(handle)
    }
  }
  async close(): Promise<void> {
    this.closed = true
    for (const abortWith of [...this.runs.values()]) {
      try {
        abortWith('closed')
      } catch {
        /* continue closing the remaining runs */
      }
    }
    const handles = [...this.activeHandles]
    const waits: Promise<unknown>[] = []
    for (const handle of handles) {
      try {
        handle.terminate?.()
      } catch {
        /* best-effort termination */
      }
      waits.push(Promise.resolve(handle.done).catch(() => undefined))
      if (typeof handle.waitForExit === 'function') {
        try {
          waits.push(Promise.resolve(handle.waitForExit()).catch(() => undefined))
        } catch {
          /* provider observation failed; termination already requested */
        }
      }
    }
    await Promise.allSettled(waits)
    this.runs.clear()
    this.activeHandles.clear()
  }
}

export function createSshRunner(alias: string, options: SshRunnerOptions = {}): SshRunner {
  return new SshRunner(alias, options)
}
