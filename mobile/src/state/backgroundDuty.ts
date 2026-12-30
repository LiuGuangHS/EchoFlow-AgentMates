/** One computer the Android foreground service pulls alerts from. */
export type DutyHost = {
  hostId: string
  hostName: string
  /** Request origin, e.g. `http://192.168.1.8:3456`. */
  origin: string
  /** The same authentication the app's own requests carry. */
  headers: Record<string, string>
  /** The pull token this phone registered with that computer. */
  token: string
}

/** `modules/agentmates-duty`; absent on iOS, web and builds without the module. */
export type DutyNative = {
  retireAddress?(hostId: string, origin: string, proof: string, credential: string): void
  setHost(json: string): boolean | void
  removeHost(hostId: string): void
  retainHosts(json: string): void
  setAppActive(active: boolean): void
}

/**
 * The native service keeps its own list of computers, so it can run while the
 * app is gone. This only reports per-computer facts, never a whole list: at
 * launch the app knows nothing yet, and a computer that is offline then must not
 * drop out of background pulling.
 */
export class BackgroundDuty {
  private active = false
  private readonly deferredRetirements = new Map<string, { proof: string; retry(): void }>()
  private pendingRetention?: string[]

  constructor(private native: DutyNative | null) {}

  /**
   * A registration result for one computer. Sent on every registration, changed
   * or not: the service drops a computer that answered 404, and the next
   * registration restores it. Unchanged hosts keep their connection.
   */
  set(hostId: string, host: DutyHost | undefined): boolean {
    return this.update(hostId, host) === undefined
  }

  update(hostId: string, host?: DutyHost): 'storage' | 'deviceUnavailable' | undefined {
    try {
      if (host) {
        // Older bridges return void on success. A refused service start is retryable locally.
        if (!this.native || this.native.setHost(JSON.stringify(host)) === false) return 'deviceUnavailable'
      } else {
        this.native?.removeHost(hostId)
        this.deferredRetirements.delete(hostId)
      }
    } catch {
      return 'storage'
    }
  }

  retirementPending(hostId: string, proof: string) {
    return this.deferredRetirements.get(hostId)?.proof === proof
  }

  /** A move can commit while backgrounded. Only the native binding check may retire it on return. */
  retireAddress(hostId: string, origin: string, proof: string, credential: string, pairing: AbortSignal) {
    const retire = () => {
      try {
        if (!pairing.aborted) this.native?.retireAddress?.(hostId, origin, proof, credential)
        this.deferredRetirements.delete(hostId)
      } catch {
        // Retry the exact binding on the next foreground transition.
      }
    }
    this.deferredRetirements.set(hostId, { proof, retry: retire })
    if (this.active) retire()
  }

  /** Forget computers this phone no longer has, e.g. removed while the module was unavailable. */
  retain(hostIds: string[]) {
    try {
      this.native?.retainHosts(JSON.stringify(hostIds))
      this.pendingRetention = undefined
    } catch {
      this.pendingRetention = hostIds
    }
  }

  setAppActive(active: boolean) {
    this.active = active
    if (active) {
      if (this.pendingRetention) this.retain(this.pendingRetention)
      for (const { retry } of this.deferredRetirements.values()) retry()
    }
    try {
      this.native?.setAppActive(active)
    } catch {}
  }
}
