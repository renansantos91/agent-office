#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { OfficeStateStore, type RawHookPayload } from './state-store.js';
import { AntigravityApiClient } from './antigravity-api.js';
import { OfficeHttpHub } from './http-hub.js';
import { startMcpServer } from './mcp-server.js';
import { RealTokenReader } from './token-reader.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArg(prefix: string): string | undefined {
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : undefined;
}

const standalone = process.argv.includes('--standalone');
const dataDir =
  parseArg('--data_dir=') ||
  process.env.AGENT_OFFICE_DATA_DIR ||
  path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agent-office', '.data');

const htmlPath =
  process.env.AGENT_OFFICE_HTML ||
  (fs.existsSync(path.resolve(__dirname, '../ui/office-app.html'))
    ? path.resolve(__dirname, '../ui/office-app.html')
    : path.resolve(__dirname, './ui/index.html'));

const store = new OfficeStateStore(dataDir);
const api = new AntigravityApiClient();
const tokenReader = new RealTokenReader();
store.setRuntimeMeta({ conversationServiceAvailable: api.isConfigured() });

// Drena eventos pendentes gravados pelo hook-emitter antes do hub subir
function drainPendingHooks(): void {
  const pendingFile = path.join(dataDir, 'pending-hooks.jsonl');
  try {
    if (!fs.existsSync(pendingFile)) return;
    const content = fs.readFileSync(pendingFile, 'utf8');
    fs.unlinkSync(pendingFile);
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        store.ingestHook(JSON.parse(trimmed) as RawHookPayload);
      } catch {
        // ignore bad line
      }
    }
  } catch {
    // ignore
  }
}

drainPendingHooks();
// Carrega tokens reais imediatamente antes de abrir o servidor (sem esperar rede)
store.applyRealTokenUsage(tokenReader.collect((id) => store.getAgentDisplayName(id)));

const hub = new OfficeHttpHub(store, api, htmlPath);
const hubStarted = await hub.start();

// Sync leve com ConversationService + leitura incremental de tokens reais (a cada 6s)
async function syncOnce(): Promise<void> {
  store.applyRealTokenUsage(tokenReader.collect((id) => store.getAgentDisplayName(id)));
  if (api.isConfigured()) {
    const list = await api.listConversations(30);
    if (list) {
      store.setRuntimeMeta({ conversationServiceAvailable: true });
      store.syncConversations(list);
      store.applyRealTokenUsage(tokenReader.collect((id) => store.getAgentDisplayName(id)));
    }
  }
}

await syncOnce();
const syncTimer = setInterval(() => {
  drainPendingHooks();
  void syncOnce();
}, 3000);
syncTimer.unref?.();

if (standalone) {
  const s = store.getSettings();
  console.error(
    `[Agent Office] Standalone ativo em http://localhost:${s.port} (LAN: ${s.lanEnabled ? 'ON' : 'OFF'}, PIN: ${s.lanPin})`,
  );
  // Mantém vivo em modo standalone
  process.on('SIGINT', async () => {
    await hub.stop();
    process.exit(0);
  });
} else {
  if (!hubStarted) {
    // Porta já ocupada por outro hub ativo — MCP ainda funciona normalmente
  }
  await startMcpServer(store, api, hub, htmlPath);
}
