import type { Server } from 'node:http';

/**
 * Stop accepting connections, let in-flight requests finish, then wait for the
 * given flushes (pending store writes) to reach disk. Rejects if any flush failed,
 * but only after every flush has settled.
 */
export async function shutdown(server: Server, flushes: Array<() => Promise<void>>): Promise<void> {
  const closed = new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
  server.closeIdleConnections();
  await closed;
  const results = await Promise.allSettled(flushes.map((flush) => flush()));
  const failures = results.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
  if (failures.length) throw new AggregateError(failures, 'failed to flush pending writes');
}
