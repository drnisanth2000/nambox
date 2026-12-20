// V2-06: HTTP routes for Email + Password + Authenticator TOTP sign-in and setup.
import type { Context, Hono } from 'hono';
import { AuthError, type AuthService } from './AuthService.js';
import { buildSessionCookie, readSessionCookie } from './cookies.js';

export const PUBLIC_PASSWORD_AUTH_SUFFIXES = [
  '/auth/password/setup/begin',
  '/auth/password/setup/finish',
  '/auth/password/login',
] as const;

export function mountPasswordAuthRoutes(
  api: Hono,
  auth: AuthService | undefined,
  opts: {
    secureCookies: boolean;
    readJsonObject: (c: Context) => Promise<Record<string, unknown>>;
    notBuiltResponse: (c: Context) => Response | Promise<Response>;
  },
): void {
  api.post('/auth/password/setup/begin', async (c) => {
    if (!auth) return opts.notBuiltResponse(c);
    const body = await opts.readJsonObject(c);
    if (typeof body.email !== 'string' || typeof body.password !== 'string') {
      throw new AuthError(400, 'invalid_params', 'Email and password are required');
    }
    const token = readSessionCookie(c.req.header('cookie'));
    const bootstrapToken = typeof body.bootstrapToken === 'string'
      ? body.bootstrapToken
      : (c.req.header('x-nambox-bootstrap-token') ?? null);
    const result = await auth.beginPasswordSetup({
      email: body.email,
      password: body.password,
      ...(typeof body.deviceName === 'string' ? { deviceName: body.deviceName } : {}),
      rawSessionToken: token,
      bootstrapToken,
    });
    return c.json(result);
  });

  api.post('/auth/password/setup/finish', async (c) => {
    if (!auth) return opts.notBuiltResponse(c);
    const body = await opts.readJsonObject(c);
    if (typeof body.challengeId !== 'string' || typeof body.totpCode !== 'string') {
      throw new AuthError(400, 'invalid_params', 'Setup challenge and 6-digit authenticator code are required');
    }
    const token = readSessionCookie(c.req.header('cookie'));
    const bootstrapToken = typeof body.bootstrapToken === 'string'
      ? body.bootstrapToken
      : (c.req.header('x-nambox-bootstrap-token') ?? null);
    const result = await auth.finishPasswordSetup({
      challengeId: body.challengeId,
      totpCode: body.totpCode,
      rawSessionToken: token,
      bootstrapToken,
    });
    c.header('Set-Cookie', buildSessionCookie(result.sessionToken, {
      maxAgeSeconds: auth.sessionMaxAgeSeconds,
      secure: opts.secureCookies,
    }));
    return c.json({ device: result.device, session: result.session });
  });

  api.post('/auth/password/login', async (c) => {
    if (!auth) return opts.notBuiltResponse(c);
    const body = await opts.readJsonObject(c);
    if (
      typeof body.email !== 'string'
      || typeof body.password !== 'string'
      || typeof body.totpCode !== 'string'
    ) {
      throw new AuthError(400, 'invalid_params', 'Email, password, and 6-digit authenticator code are required');
    }
    const result = await auth.loginWithPasswordTotp({
      email: body.email,
      password: body.password,
      totpCode: body.totpCode,
    });
    c.header('Set-Cookie', buildSessionCookie(result.sessionToken, {
      maxAgeSeconds: auth.sessionMaxAgeSeconds,
      secure: opts.secureCookies,
    }));
    return c.json({ session: result.session });
  });
}
