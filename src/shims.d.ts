/// <reference lib="dom" />

/**
 * The one module this plugin borrows from dsh-remote at run time. Its types stay minimal so the
 * package checks without installing dsh-remote; the run-time module is the real one.
 */
declare module 'dsh-remote/deck-bridge' {
  export class SystemOpenSshPool {
    constructor(config: Record<string, unknown>, options?: Record<string, unknown>)
    exec(command: string, options: { timeoutMs?: number; signal?: AbortSignal }): Promise<unknown>
    close(): Promise<void>
  }
}
