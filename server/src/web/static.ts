// A4: serves the built React web client (web/dist) on the same origin as /api/v1 (147).
import { existsSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Hono } from 'hono';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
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

/** Resolves symlinks and confirms the target is a regular file strictly inside `realRoot`. */
async function resolveConfinedFile(realRoot: string, candidate: string): Promise<string | null> {
  try {
    const realCandidate = await realpath(candidate);
    if (!realCandidate.startsWith(realRoot + sep)) return null;
    return (await stat(realCandidate)).isFile() ? realCandidate : null;
  } catch {
    return null;
  }
}

/**
 * Mounts static asset serving and SPA history fallback for `staticDir`.
 * API routes (/api/*) and /health must be registered before this.
 */
export function mountStaticClient(app: Hono, staticDir: string): void {
  const root = resolve(staticDir);
  let realRootPromise: Promise<string> | null = null;
  const getRealRoot = () => {
    realRootPromise ??= realpath(root).catch(() => root);
    return realRootPromise;
  };

  app.get('*', async (c, next) => {
    const reqPath = c.req.path;
    if (reqPath === '/health' || reqPath === '/api' || reqPath.startsWith('/api/')) {
      return next();
    }

    const realRoot = await getRealRoot();
    const candidate = safeResolve(root, reqPath === '/' ? '/index.html' : reqPath);
    const confined = candidate ? await resolveConfinedFile(realRoot, candidate) : null;
    if (confined) {
      const body = await readFile(confined);
      const isHtml = extname(confined).toLowerCase() === '.html';
      const cacheControl = reqPath.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': contentTypeFor(confined),
          'Cache-Control': isHtml ? 'no-cache' : cacheControl,
        },
      });
    }

    // SPA route fallback (e.g. /today, /inbox, /setup): only for extensionless non-asset paths.
    if (!reqPath.startsWith('/assets/') && extname(reqPath) === '') {
      const confinedIndex = await resolveConfinedFile(realRoot, join(root, 'index.html'));
      if (confinedIndex) {
        const body = await readFile(confinedIndex);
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
