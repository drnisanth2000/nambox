// Production HTTP entrypoint for the NamBox container (ticket F2, #71).
import { createApp } from './app.js';
import { listen } from './web/listen.js';

export function parseAllowedHosts(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const hosts = raw.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  return hosts.length > 0 ? hosts : undefined;
}

export async function startServer(env: NodeJS.ProcessEnv = process.env) {
  const port = Number(env.PORT || '3000');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError(`Invalid PORT: ${env.PORT}`);
  }
  const host = env.HOST || '0.0.0.0';
  const staticDir = env.NAMBOX_STATIC_DIR || undefined;
  const allowedHosts = parseAllowedHosts(env.NAMBOX_ALLOWED_HOSTS);

  const app = createApp(staticDir ? { staticDir } : {});
  const running = await listen(app, {
    host,
    port,
    ...(allowedHosts ? { allowedHosts } : {}),
  });

  const shutdown = () => {
    void running.close().finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  return running;
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));
if (isMain) {
  startServer().catch((err) => {
    console.error('[nambox] failed to start:', err instanceof Error ? err.message : 'unknown error');
    process.exit(1);
  });
}
