import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import { URL } from 'node:url';
import type { CreateRoomRequest, OfficeSettings } from '../shared/types.js';
import type { OfficeStateStore, RawHookPayload } from './state-store.js';
import type { AntigravityApiClient } from './antigravity-api.js';

const LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">
  <rect width="64" height="64" rx="16" fill="#0F172A"/>
  <rect x="10" y="12" width="20" height="18" rx="4" fill="#1E293B" stroke="#38BDF8" stroke-width="2"/>
  <rect x="34" y="12" width="20" height="18" rx="4" fill="#1E293B" stroke="#34D399" stroke-width="2"/>
  <rect x="10" y="34" width="44" height="18" rx="4" fill="#1E293B" stroke="#A78BFA" stroke-width="2"/>
  <circle cx="20" cy="21" r="4" fill="#38BDF8"/>
  <circle cx="44" cy="21" r="4" fill="#34D399"/>
  <circle cx="24" cy="43" r="4" fill="#A78BFA"/>
  <circle cx="40" cy="43" r="4" fill="#FBBF24"/>
</svg>`;

const SERVICE_WORKER_JS = `
const CACHE = 'agent-office-v1';
self.addEventListener('install', (e) => {
  self.skipWaiting();
});
self.addEventListener('activate', (e) => {
  e.waitUntil(self.clients.claim());
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.pathname.startsWith('/api/')) return;
  e.respondWith(
    fetch(e.request).catch(() => caches.match(e.request))
  );
});
`;

function isLoopback(remoteAddress?: string): boolean {
  if (!remoteAddress) return false;
  return remoteAddress === '127.0.0.1' || remoteAddress === '::1' || remoteAddress === '::ffff:127.0.0.1';
}

function getLanIpv4Addresses(): string[] {
  const nets = os.networkInterfaces();
  const ips: string[] = [];
  for (const list of Object.values(nets)) {
    if (!list) continue;
    for (const iface of list) {
      if (iface.family === 'IPv4' && !iface.internal) {
        ips.push(iface.address);
      }
    }
  }
  return ips;
}

function parseCookies(header?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return out;
}

async function readJsonBody<T>(req: http.IncomingMessage, maxBytes = 256_000): Promise<T | null> {
  return new Promise((resolve) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= maxBytes) chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? (JSON.parse(text) as T) : null);
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

export class OfficeHttpHub {
  private server: http.Server | null = null;
  private sseClients = new Set<http.ServerResponse>();
  private unsubscribeStore: (() => void) | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly store: OfficeStateStore,
    private readonly api: AntigravityApiClient,
    private readonly htmlPath: string,
  ) {}

  public hasWebClients(): boolean {
    return this.sseClients.size > 0;
  }

  public async start(): Promise<boolean> {
    const settings = this.store.getSettings();
    const host = settings.lanEnabled ? '0.0.0.0' : '127.0.0.1';
    const port = settings.port;

    const ips = settings.lanEnabled ? getLanIpv4Addresses() : [];
    const lanUrls = [
      `http://localhost:${port}`,
      ...ips.map((ip) => `http://${ip}:${port}`),
    ];
    this.store.setRuntimeMeta({ lanUrls });

    return new Promise((resolve) => {
      const srv = http.createServer((req, res) => {
        void this.handleRequest(req, res);
      });

      srv.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'EADDRINUSE') {
          // Outro processo do hub já está rodando na porta; seguimos apenas como cliente/MCP
          resolve(false);
          return;
        }
        resolve(false);
      });

      srv.listen(port, host, () => {
        this.server = srv;
        this.unsubscribeStore = this.store.subscribe(() => this.broadcastSnapshot());
        this.heartbeatTimer = setInterval(() => {
          for (const client of this.sseClients) {
            try {
              client.write(': ping\n\n');
            } catch {
              this.sseClients.delete(client);
            }
          }
        }, 25_000);
        this.heartbeatTimer.unref?.();
        resolve(true);
      });
    });
  }

  public async restart(): Promise<boolean> {
    await this.stop();
    return this.start();
  }

  public async stop(): Promise<void> {
    if (this.unsubscribeStore) {
      this.unsubscribeStore();
      this.unsubscribeStore = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const c of this.sseClients) {
      try {
        c.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((r) => srv.close(() => r()));
    }
  }

  private broadcastSnapshot(): void {
    if (this.sseClients.size === 0) return;
    const data = JSON.stringify(this.store.getSnapshot(false));
    for (const client of this.sseClients) {
      try {
        client.write(`data: ${data}\n\n`);
      } catch {
        this.sseClients.delete(client);
      }
    }
  }

  private isAuthorized(req: http.IncomingMessage, url: URL): boolean {
    if (isLoopback(req.socket.remoteAddress)) return true;
    const settings = this.store.getSettings();
    if (!settings.lanEnabled) return false;
    const pinHeader = req.headers['x-office-pin'];
    const pinQuery = url.searchParams.get('pin');
    const cookies = parseCookies(req.headers.cookie);
    const provided = (typeof pinHeader === 'string' ? pinHeader : '') || pinQuery || cookies['office_pin'] || '';
    return provided.toUpperCase() === settings.lanPin.toUpperCase();
  }

  private sendJson(res: http.ServerResponse, status: number, data: unknown): void {
    const body = JSON.stringify(data);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(body);
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = req.method || 'GET';
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;
    const local = isLoopback(req.socket.remoteAddress);

    // Endpoint interno de hooks: estritamente loopback
    if (method === 'POST' && pathname === '/api/hooks') {
      if (!local) {
        this.sendJson(res, 403, { error: 'Forbidden' });
        return;
      }
      const payload = await readJsonBody<RawHookPayload>(req);
      if (payload) this.store.ingestHook(payload);
      this.sendJson(res, 200, { ok: true });
      return;
    }

    // Assets PWA públicos (sem dados sensíveis)
    if (method === 'GET' && pathname === '/icon.svg') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
      res.end(LOGO_SVG);
      return;
    }

    if (method === 'GET' && pathname === '/manifest.webmanifest') {
      const manifest = {
        name: 'Agent Office — Antigravity',
        short_name: 'Agent Office',
        description: 'Escritório virtual 2D e painel de economia de tokens para agentes Antigravity',
        start_url: '/',
        display: 'standalone',
        background_color: '#0f172a',
        theme_color: '#0f172a',
        icons: [
          { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' },
        ],
      };
      res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8' });
      res.end(JSON.stringify(manifest));
      return;
    }

    if (method === 'GET' && pathname === '/sw.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(SERVICE_WORKER_JS);
      return;
    }

    // Se veio pela LAN com ?pin= correto, grava cookie HttpOnly para a sessão PWA
    const pinQuery = url.searchParams.get('pin');
    if (!local && pinQuery && pinQuery.toUpperCase() === this.store.getSettings().lanPin.toUpperCase()) {
      res.setHeader('Set-Cookie', `office_pin=${encodeURIComponent(pinQuery.toUpperCase())}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`);
    }

    // Página principal (HTML único)
    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      try {
        const html = fs.readFileSync(this.htmlPath, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(html);
      } catch {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('UI bundle não encontrado. Execute npm run build.');
      }
      return;
    }

    // Endpoints da API exigem autorização (local passa direto; LAN exige PIN)
    if (!this.isAuthorized(req, url)) {
      this.sendJson(res, 401, { error: 'PIN necessário para acesso na rede local', requiresPin: true });
      return;
    }

    if (method === 'GET' && pathname === '/api/snapshot') {
      this.sendJson(res, 200, this.store.getSnapshot(local));
      return;
    }

    if (method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`data: ${JSON.stringify(this.store.getSnapshot(local))}\n\n`);
      this.sseClients.add(res);
      req.on('close', () => {
        this.sseClients.delete(res);
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/rooms') {
      const body = await readJsonBody<CreateRoomRequest>(req);
      if (!body) {
        this.sendJson(res, 400, { error: 'Payload inválido' });
        return;
      }
      const result = await this.api.createConversation(body);
      if (result.ok && result.conversationId) {
        this.store.ingestHook({
          event: 'SessionStart',
          conversationId: result.conversationId,
          projectId: body.projectId || process.env.ANTIGRAVITY_PROJECT_ID || 'default',
          model: result.model,
        });
      }
      this.sendJson(res, result.ok ? 200 : 400, result);
      return;
    }

    if (method === 'PATCH' && pathname.startsWith('/api/conversations/')) {
      const id = decodeURIComponent(pathname.slice('/api/conversations/'.length));
      const body = await readJsonBody<{ title?: string; archived?: boolean; pinned?: boolean; starred?: boolean }>(req);
      if (!body) {
        this.sendJson(res, 400, { error: 'Payload inválido' });
        return;
      }
      const result = await this.api.updateConversation(id, body);
      this.sendJson(res, result.ok ? 200 : 400, result);
      return;
    }

    if (method === 'PATCH' && pathname.startsWith('/api/agents/') && pathname.endsWith('/nickname')) {
      const id = decodeURIComponent(pathname.slice('/api/agents/'.length, -'/nickname'.length));
      const body = await readJsonBody<{ customName?: string }>(req);
      this.store.setAgentNickname(id, body?.customName || '');
      this.sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'POST' && pathname === '/api/user/room') {
      const body = await readJsonBody<{ roomId?: string }>(req);
      this.store.setUserRoom(body?.roomId || 'room:meeting');
      this.sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'POST' && pathname === '/api/demo') {
      const body = await readJsonBody<{ enable?: boolean }>(req);
      const active = this.store.toggleDemoMode(body?.enable);
      this.sendJson(res, 200, { ok: true, demoMode: active });
      return;
    }

    if (method === 'PATCH' && pathname === '/api/settings') {
      if (!local) {
        this.sendJson(res, 403, { error: 'Configurações de rede só podem ser alteradas localmente no PC.' });
        return;
      }
      const body = await readJsonBody<Partial<OfficeSettings>>(req);
      if (!body) {
        this.sendJson(res, 400, { error: 'Payload inválido' });
        return;
      }
      const prev = this.store.getSettings();
      const next = this.store.updateSettings({
        lanEnabled: typeof body.lanEnabled === 'boolean' ? body.lanEnabled : prev.lanEnabled,
        soundAlerts: typeof body.soundAlerts === 'boolean' ? body.soundAlerts : prev.soundAlerts,
        externalUrl: typeof body.externalUrl === 'string' ? body.externalUrl.trim().slice(0, 200) : prev.externalUrl,
        userDisplayName:
          typeof body.userDisplayName === 'string' && body.userDisplayName.trim()
            ? body.userDisplayName.trim().slice(0, 32)
            : prev.userDisplayName,
        hiddenProjects: Array.isArray(body.hiddenProjects)
          ? body.hiddenProjects.filter((x): x is string => typeof x === 'string')
          : prev.hiddenProjects,
        warnLargeOutputBytes:
          typeof body.warnLargeOutputBytes === 'number' && body.warnLargeOutputBytes >= 8192
            ? body.warnLargeOutputBytes
            : prev.warnLargeOutputBytes,
        budget5hTokens:
          typeof body.budget5hTokens === 'number' && body.budget5hTokens >= 100_000
            ? body.budget5hTokens
            : prev.budget5hTokens,
        budget7dTokens:
          typeof body.budget7dTokens === 'number' && body.budget7dTokens >= 500_000
            ? body.budget7dTokens
            : prev.budget7dTokens,
      });
      if (next.lanEnabled !== prev.lanEnabled) {
        setTimeout(() => void this.restart(), 150);
      }
      this.sendJson(res, 200, { ok: true, settings: next });
      return;
    }

    this.sendJson(res, 404, { error: 'Not found' });
  }
}
