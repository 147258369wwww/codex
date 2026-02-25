interface Env {
  OAUTH_KV: KVNamespace;
  OPENAI_CLIENT_ID: string;
  OPENAI_CLIENT_SECRET: string;
  OPENAI_REDIRECT_URI: string;
  OPENAI_OAUTH_AUTHORIZE_URL: string;
  OPENAI_OAUTH_TOKEN_URL: string;
  OPENAI_CODEX_API_BASE_URL: string;
  STATE_SIGNING_SECRET: string;
  COOKIE_DOMAIN?: string;
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  token_type?: string;
  scope?: string;
}

interface StoredSession {
  provider: 'openai';
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  scope?: string;
  createdAt: string;
}

const SESSION_COOKIE = 'codex_session';
const STATE_COOKIE = 'oauth_state';

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return json({ ok: true, service: 'codex-oauth-worker' });
    }

    if (url.pathname === '/auth/login' && request.method === 'GET') {
      return handleLogin(request, env);
    }

    if (url.pathname === '/auth/callback' && request.method === 'GET') {
      return handleCallback(request, env);
    }

    if (url.pathname === '/auth/logout' && request.method === 'POST') {
      return handleLogout(request, env);
    }

    if (url.pathname === '/session' && request.method === 'GET') {
      return handleSession(request, env);
    }

    if (url.pathname.startsWith('/api/codex/') && request.method !== 'OPTIONS') {
      return proxyToCodex(request, env, url.pathname.replace('/api/codex', ''));
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    return json(
      {
        message: 'Codex OAuth Worker',
        routes: ['/auth/login', '/auth/callback', '/session', '/api/codex/*']
      },
      200,
      corsHeaders(request)
    );
  }
} satisfies ExportedHandler<Env>;

async function handleLogin(request: Request, env: Env): Promise<Response> {
  const statePayload = `${crypto.randomUUID()}.${Date.now()}`;
  const signature = await sign(statePayload, env.STATE_SIGNING_SECRET);
  const state = `${statePayload}.${signature}`;

  const authUrl = new URL(env.OPENAI_OAUTH_AUTHORIZE_URL);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', env.OPENAI_CLIENT_ID);
  authUrl.searchParams.set('redirect_uri', env.OPENAI_REDIRECT_URI);
  authUrl.searchParams.set('scope', 'openid profile email offline_access');
  authUrl.searchParams.set('state', state);

  const headers = new Headers({ Location: authUrl.toString() });
  headers.append('Set-Cookie', cookie(STATE_COOKIE, state, request, { maxAge: 600 }));
  return new Response(null, { status: 302, headers });
}

async function handleCallback(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');

  if (!code || !state) {
    return json({ error: 'Missing code or state.' }, 400);
  }

  const cookies = parseCookies(request.headers.get('Cookie'));
  const stateCookie = cookies[STATE_COOKIE];

  if (!stateCookie || state !== stateCookie) {
    return json({ error: 'Invalid oauth state.' }, 400);
  }

  const [nonce, issuedAtRaw, signature] = state.split('.');
  if (!nonce || !issuedAtRaw || !signature) {
    return json({ error: 'Malformed oauth state.' }, 400);
  }

  const expectedSig = await sign(`${nonce}.${issuedAtRaw}`, env.STATE_SIGNING_SECRET);
  if (expectedSig !== signature) {
    return json({ error: 'Tampered oauth state.' }, 400);
  }

  const issuedAt = Number(issuedAtRaw);
  if (!Number.isFinite(issuedAt) || Date.now() - issuedAt > 10 * 60 * 1000) {
    return json({ error: 'State expired.' }, 400);
  }

  const token = await exchangeCodeForToken(code, env);
  const sessionId = crypto.randomUUID();

  const session: StoredSession = {
    provider: 'openai',
    accessToken: token.access_token,
    refreshToken: token.refresh_token,
    expiresAt: token.expires_in ? Date.now() + token.expires_in * 1000 : undefined,
    scope: token.scope,
    createdAt: new Date().toISOString()
  };

  await env.OAUTH_KV.put(`session:${sessionId}`, JSON.stringify(session), {
    expirationTtl: 60 * 60 * 24 * 30
  });

  const headers = new Headers({ 'Content-Type': 'text/html; charset=utf-8' });
  headers.append('Set-Cookie', cookie(SESSION_COOKIE, sessionId, request, { maxAge: 60 * 60 * 24 * 30 }));
  headers.append('Set-Cookie', cookie(STATE_COOKIE, '', request, { maxAge: 0 }));

  return new Response(
    `<html><body><h1>Codex 授权成功</h1><p>你现在可以使用 /api/codex/* 代理接口访问 OpenAI Codex API。</p></body></html>`,
    { status: 200, headers }
  );
}

async function handleSession(request: Request, env: Env): Promise<Response> {
  const session = await readSession(request, env);
  if (!session) {
    return json({ authenticated: false }, 401, corsHeaders(request));
  }

  return json(
    {
      authenticated: true,
      provider: session.provider,
      expiresAt: session.expiresAt,
      scope: session.scope,
      createdAt: session.createdAt
    },
    200,
    corsHeaders(request)
  );
}

async function proxyToCodex(request: Request, env: Env, path: string): Promise<Response> {
  const session = await readSession(request, env);
  if (!session) {
    return json({ error: 'Unauthorized. Please login first.' }, 401, corsHeaders(request));
  }

  if (session.expiresAt && Date.now() >= session.expiresAt) {
    return json({ error: 'Access token expired. Please login again.' }, 401, corsHeaders(request));
  }

  const incomingUrl = new URL(request.url);
  const upstreamUrl = new URL(`${env.OPENAI_CODEX_API_BASE_URL}${path}`);
  incomingUrl.searchParams.forEach((value, key) => upstreamUrl.searchParams.set(key, value));

  const headers = new Headers(request.headers);
  headers.set('Authorization', `Bearer ${session.accessToken}`);
  headers.delete('Host');
  headers.delete('Cookie');

  const upstreamResponse = await fetch(upstreamUrl.toString(), {
    method: request.method,
    headers,
    body: request.body,
    redirect: 'manual'
  });

  const responseHeaders = new Headers(upstreamResponse.headers);
  responseHeaders.delete('set-cookie');
  mergeCorsHeaders(responseHeaders, request);

  return new Response(upstreamResponse.body, {
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
    headers: responseHeaders
  });
}

async function handleLogout(request: Request, env: Env): Promise<Response> {
  const cookies = parseCookies(request.headers.get('Cookie'));
  const sessionId = cookies[SESSION_COOKIE];
  if (sessionId) {
    await env.OAUTH_KV.delete(`session:${sessionId}`);
  }

  const headers = new Headers(corsHeaders(request));
  headers.append('Set-Cookie', cookie(SESSION_COOKIE, '', request, { maxAge: 0 }));
  return new Response(null, { status: 204, headers });
}

async function readSession(request: Request, env: Env): Promise<StoredSession | null> {
  const cookies = parseCookies(request.headers.get('Cookie'));
  const sessionId = cookies[SESSION_COOKIE];
  if (!sessionId) return null;

  const raw = await env.OAUTH_KV.get(`session:${sessionId}`);
  if (!raw) return null;

  return JSON.parse(raw) as StoredSession;
}

async function exchangeCodeForToken(code: string, env: Env): Promise<TokenResponse> {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: env.OPENAI_REDIRECT_URI,
    client_id: env.OPENAI_CLIENT_ID,
    client_secret: env.OPENAI_CLIENT_SECRET
  });

  const response = await fetch(env.OPENAI_OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`Token exchange failed (${response.status}): ${err}`);
  }

  return (await response.json()) as TokenResponse;
}

function parseCookies(cookieHeader: string | null): Record<string, string> {
  if (!cookieHeader) return {};

  return cookieHeader.split(';').reduce<Record<string, string>>((acc, part) => {
    const [rawKey, ...valueParts] = part.trim().split('=');
    if (!rawKey) return acc;
    acc[rawKey] = decodeURIComponent(valueParts.join('='));
    return acc;
  }, {});
}

function cookie(name: string, value: string, request: Request, options?: { maxAge?: number }): string {
  const url = new URL(request.url);
  const attributes = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'Secure',
    'SameSite=Lax'
  ];

  if (options?.maxAge !== undefined) {
    attributes.push(`Max-Age=${options.maxAge}`);
  }

  if (url.hostname !== 'localhost') {
    attributes.push(`Domain=${url.hostname}`);
  }

  return attributes.join('; ');
}

async function sign(payload: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  return toBase64Url(new Uint8Array(signature));
}

function toBase64Url(data: Uint8Array): string {
  let str = '';
  data.forEach((b) => {
    str += String.fromCharCode(b);
  });
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function json(payload: unknown, status = 200, extraHeaders?: HeadersInit): Response {
  const headers = new Headers(extraHeaders);
  if (!headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json; charset=utf-8');
  }
  return new Response(JSON.stringify(payload, null, 2), { status, headers });
}

function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get('Origin') ?? '*';
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    'Access-Control-Allow-Credentials': 'true',
    Vary: 'Origin'
  };
}

function mergeCorsHeaders(headers: Headers, request: Request): void {
  const cors = corsHeaders(request);
  Object.entries(cors).forEach(([key, value]) => headers.set(key, value));
}
