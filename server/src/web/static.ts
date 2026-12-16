// A4: serves the built React web client (web/dist) on the same origin as /api/v1 (147).
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Hono } from 'hono';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

/** Locates web/dist from either server/src/web or server/dist/server/src/web. */
export function defaultStaticDir(): string {
  return [
    fileURLToPath(new URL('../../../web/dist', import.meta.url)),
    fileURLToPath(new URL('../../../../../web/dist', import.meta.url)),
  ].find((dir) => existsSync(join(dir, 'index.html')))
    ?? fileURLToPath(new URL('../../../web/dist', import.meta.url));
}

function contentTypeFor(filePath: string): string {
  return MIME_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

function safeResolve(root: string, urlPath: string): string | null {
  if (urlPath.includes('\0')) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const relative = decoded.replace(/^\/+/, '');
  const resolved = resolve(root, relative);
  if (resolved !== root && !resolved.startsWith(root + sep)) return null;
  return resolved;
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * Mounts static asset serving and SPA history fallback for `staticDir`.
 * API routes (/api/*) and /health must be registered before this.
 */
export function mountStaticClient(app: Hono, staticDir: string): void {
  const root = resolve(staticDir);

  app.get('*', async (c, next) => {
    const reqPath = c.req.path;
    if (reqPath === '/health' || reqPath === '/api' || reqPath.startsWith('/api/')) {
      return next();
    }

    const candidate = safeResolve(root, reqPath === '/' ? '/index.html' : reqPath);
    if (candidate && (await isFile(candidate))) {
      const body = await readFile(candidate);
      const isHtml = extname(candidate).toLowerCase() === '.html';
      const cacheControl = reqPath.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': contentTypeFor(candidate),
          'Cache-Control': isHtml ? 'no-cache' : cacheControl,
        },
      });
    }

    // SPA route fallback (e.g. /today, /inbox, /setup): only for extensionless non-asset paths.
    if (!reqPath.startsWith('/assets/') && extname(reqPath) === '') {
      const indexFile = join(root, 'index.html');
      if (await isFile(indexFile)) {
        const body = await readFile(indexFile);
        return new Response(body, {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-cache',
          },
        });
      }
    }

    return next();
  });
}
