type Lease = { owner: number; ready: boolean }

/** Main owns this gate; it is not a remote-control session or a general OS input lock. */
export class ConfirmationInputGate {
  private leases = new Map<string, Lease>()

  constructor(private readonly drain: () => Promise<boolean>) {}

  get blocked(): boolean { return this.leases.size !== 0 }

  async acquire(owner: number, id: string): Promise<boolean> {
    if (this.leases.has(id)) return false
    const lease = { owner, ready: false }
    // Install the block before the first await, including while old input drains.
    this.leases.set(id, lease)
    try {
      if (await this.drain() !== true || this.leases.get(id) !== lease) return false
      lease.ready = true
      return true
    } catch {
      return false
    }
  }

  isHeld(owner: number, id: string): boolean {
    const lease = this.leases.get(id)
    return lease?.owner === owner && lease.ready
  }

  release(owner: number, id: string): void {
    if (this.leases.get(id)?.owner === owner) this.leases.delete(id)
  }

  releaseOwner(owner: number): void {
    for (const [id, lease] of this.leases) {
      if (lease.owner === owner) this.leases.delete(id)
    }
  }
}
