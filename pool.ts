export interface PoolRunContext {
  progress: (bytes: number) => void
  // The URL a response came from, once its body is read, so the pool can learn the protocol
  fetched?: (url: string) => void
}

export interface PoolTicket {
  setPriority(priority: number): void
  cancel(): void
  readonly started: boolean
}

export interface PoolClient {
  submit(priority: number, run: (context: PoolRunContext) => Promise<void>, onCancel?: () => void): PoolTicket
}
