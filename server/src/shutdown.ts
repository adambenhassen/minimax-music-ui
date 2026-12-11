import type { Server } from 'node:http';

/** How long open responses may hold up shutdown before their connections are cut. */
const CLOSE_GRACE_MS = 5000;

/** A store with pending writes that must reach disk before the process exits. */
export interface Flushable {
  /** Refuse further writes, so a handler that outlives the server cannot write after the flush. */
  close(): void;
  /** Resolve once every write already issued has finished. */
  flush(): Promise<void>;
}

export interface ShutdownOptions {
  /** How long open responses may hold up shutdown before their connections are cut. */
  graceMs?: number;
  /**
   * Runs first, before the server stops accepting connections, so no new work starts while
   * in-flight requests drain.
   */
  begin?: () => void;
  /**
   * Runs after the server has stopped and before any store closes, so writes it started (a render
   * finishing, say) are issued before the stores refuse new ones.
   */
  quiesce?: () => Promise<void>;
}

/**
 * Stop accepting connections and let in-flight requests finish (cutting any still open after
 * `graceMs`). Then run `quiesce`, close every store so later writes are refused, and wait for the
 * writes already issued to reach disk. Rejects if any flush failed, but only after every flush has settled.
 */
export async function shutdown(
  server: Server,
  stores: Flushable[],
  { graceMs = CLOSE_GRACE_MS, begin = () => {}, quiesce = async () => {} }: ShutdownOptions = {},
): Promise<void> {
  begin();
  if (server.listening) {
    const closed = new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    server.closeIdleConnections();
    const cut = setTimeout(() => server.closeAllConnections(), graceMs);
    try {
      await closed;
    } finally {
      clearTimeout(cut);
    }
  }
  await quiesce();
  for (const store of stores) store.close();
  const results = await Promise.allSettled(stores.map((store) => store.flush()));
  const failures = results.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
  if (failures.length) throw new AggregateError(failures, 'failed to flush pending writes');
}

/** The stores that can hold pending writes. Add a store here so shutdown closes and waits for it. */
export function pendingStores(stores: { library: Flushable; templates: Flushable; settings: Flushable }): Flushable[] {
  return [stores.library, stores.templates, stores.settings];
}

const SIGNALS = ['SIGINT', 'SIGTERM'] as const;

export interface InstalledShutdown {
  /** Removes the signal listeners. */
  dispose(): void;
  /** True once a signal has started shutdown. */
  stopping(): boolean;
}

/**
 * On SIGINT or SIGTERM, run `shutdown` and call `exit` with 0, or with 1 if it failed.
 * A signal that arrives while shutdown is still waiting calls `exit(1)` at once.
 * Install it before any startup work that writes, so a signal during that work drains it too.
 */
export function installShutdown(
  server: Server,
  stores: Flushable[],
  exit: (code: number) => void,
  options: Pick<ShutdownOptions, 'begin' | 'quiesce'> = {},
): InstalledShutdown {
  let shuttingDown = false;
  const onSignal = (sig: NodeJS.Signals) => {
    if (shuttingDown) {
      console.error(`${sig} received during shutdown; exiting now`);
      exit(1);
      return;
    }
    shuttingDown = true;
    shutdown(server, stores, options).then(
      () => exit(0),
      (err) => {
        console.error('shutdown failed:', err);
        exit(1);
      },
    );
  };
  const listeners = SIGNALS.map((sig) => {
    const listener = () => onSignal(sig);
    process.on(sig, listener);
    return [sig, listener] as const;
  });
  return {
    dispose: () => {
      for (const [sig, listener] of listeners) process.off(sig, listener);
    },
    stopping: () => shuttingDown,
  };
}
