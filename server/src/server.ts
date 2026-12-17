// Production HTTP entrypoint for the NamBox container (ticket F2, #71).
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { listen } from './web/listen.js';

export function parseAllowedHosts(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const hosts: string[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed.includes('://') ? trimmed : `http://${trimmed}`);
      if (parsed.hostname) hosts.push(parsed.hostname.toLowerCase());
    } catch {
      hosts.push(trimmed.toLowerCase());
    }
  }
  return hosts.length > 0 ? [...new Set(hosts)] : undefined;
}

export async function startServer(env: NodeJS.ProcessEnv = process.env) {
  const port = Number(env.PORT || '3000');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError(`Invalid PORT: ${env.PORT}`);
  }
  const host = env.HOST || '0.0.0.0';
  const staticDir = env.NAMBOX_STATIC_DIR || undefined;
  const configuredHosts = parseAllowedHosts(env.NAMBOX_ALLOWED_HOSTS);

  if (env.NODE_ENV === 'production' && !configuredHosts) {
    throw new Error('NAMBOX_ALLOWED_HOSTS must be set in production');
  }

  // Always include loopback alongside configured hosts so local Docker HEALTHCHECK
  // (`http://127.0.0.1:<port>/health`) succeeds without weakening external Host validation.
  const allowedHosts = configuredHosts
    ? [...new Set([...configuredHosts, '127.0.0.1', 'localhost'])]
    : undefined;

  const app = createApp(staticDir ? { staticDir } : {});
  const running = await listen(app, {
    host,
    port,
    ...(allowedHosts ? { allowedHosts } : {}),
  });

  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    running.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  return {
    ...running,
    close: async () => {
      process.off('SIGINT', shutdown);
      process.off('SIGTERM', shutdown);
      await running.close();
    },
  };
}

const isMain = Boolean(process.argv[1]) && fileURLToPath(import.meta.url) === resolve(process.argv[1]!);
if (isMain) {
  startServer().catch((err) => {
    console.error('[nambox] failed to start:', err instanceof Error ? err.message : 'unknown error');
    process.exit(1);
  });
}
