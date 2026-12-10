import type { Server } from 'node:http';

/**
 * Stop accepting connections, let in-flight requests finish, then wait for the
 * given flushes (pending store writes) to reach disk.
 */
export async function shutdown(server: Server, flushes: Array<() => Promise<void>>): Promise<void> {
  const closed = new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
  server.closeIdleConnections();
  await closed;
  await Promise.all(flushes.map((flush) => flush()));
}
