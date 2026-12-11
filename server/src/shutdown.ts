import type { Server } from 'node:http';

/** How long open responses may hold up shutdown before their connections are cut. */
const CLOSE_GRACE_MS = 5000;

/**
 * Stop accepting connections, let in-flight requests finish (cutting any still open after
 * `graceMs`), then wait for the given flushes (pending store writes) to reach disk. Rejects if
 * any flush failed, but only after every flush has settled.
 */
export async function shutdown(
  server: Server,
  flushes: Array<() => Promise<void>>,
  graceMs = CLOSE_GRACE_MS,
): Promise<void> {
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
  const results = await Promise.allSettled(flushes.map((flush) => flush()));
  const failures = results.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
  if (failures.length) throw new AggregateError(failures, 'failed to flush pending writes');
}

/** A store with pending writes that must reach disk before the process exits. */
export interface Flushable {
  flush(): Promise<void>;
}

/** The flushes for every store that can hold pending writes. Add a store here so shutdown waits for it. */
export function storeFlushes(stores: { library: Flushable; templates: Flushable; settings: Flushable }): Array<() => Promise<void>> {
  return [stores.library, stores.templates, stores.settings].map((store) => () => store.flush());
}

const SIGNALS = ['SIGINT', 'SIGTERM'] as const;

/**
 * On SIGINT or SIGTERM, run `shutdown` and call `exit` with 0, or with 1 if it failed.
 * A signal that arrives while shutdown is still waiting calls `exit(1)` at once.
 * Returns a function that removes the signal listeners.
 */
export function installShutdown(
  server: Server,
  flushes: Array<() => Promise<void>>,
  exit: (code: number) => void,
): () => void {
  let shuttingDown = false;
  const onSignal = (sig: NodeJS.Signals) => {
    if (shuttingDown) {
      console.error(`${sig} received during shutdown; exiting now`);
      exit(1);
      return;
    }
    shuttingDown = true;
    shutdown(server, flushes).then(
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
  return () => {
    for (const [sig, listener] of listeners) process.off(sig, listener);
  };
}
