#!/usr/bin/env node
/**
 * Hook Emitter ultraleve para o Antigravity Agent Office.
 * - Zero dependências externas
 * - Fail-open absoluto (sempre retorna {} em stdout e exit 0)
 * - Timeout curto (900ms) para nunca atrasar nenhum agente
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const eventArg = process.argv[2] || '';
const port = Number(process.env.AGENT_OFFICE_PORT || 4789);
const fallbackDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agent-office', '.data');
const fallbackFile = path.join(fallbackDir, 'pending-hooks.jsonl');

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  if (raw.length < 256_000) raw += chunk;
});

process.stdin.on('end', () => {
  let payload = {};
  try {
    payload = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    payload = {};
  }

  const enriched = {
    ...payload,
    event: eventArg || payload.hookEventName || payload.event || payload.hook_event_name || 'Sync',
    conversationId: payload.conversationId || payload.conversation_id || process.env.ANTIGRAVITY_CONVERSATION_ID || undefined,
    projectId: payload.projectId || (Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : undefined) || process.env.ANTIGRAVITY_PROJECT_ID || undefined,
    modelName: payload.modelName || payload.model || undefined,
    cwd: payload.cwd || process.cwd(),
    ts: Date.now(),
  };

  const body = JSON.stringify(enriched);

  const req = http.request(
    {
      hostname: '127.0.0.1',
      port,
      path: '/api/hooks',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
      timeout: 900,
    },
    (res) => {
      res.resume();
      finish();
    },
  );

  req.on('timeout', () => {
    req.destroy();
    writeFallback(body);
    finish();
  });

  req.on('error', () => {
    writeFallback(body);
    finish();
  });

  req.write(body);
  req.end();
});

function writeFallback(line) {
  try {
    fs.mkdirSync(fallbackDir, { recursive: true });
    let size = 0;
    try {
      size = fs.statSync(fallbackFile).size;
    } catch {
      size = 0;
    }
    // Limita fallback a 512 KB para nunca crescer sem controle
    if (size < 512_000) {
      fs.appendFileSync(fallbackFile, `${line}\n`, { mode: 0o600 });
    }
  } catch {
    // ignore
  }
}

let done = false;
function finish() {
  if (done) return;
  done = true;
  process.stdout.write('{}\n');
  process.exit(0);
}
