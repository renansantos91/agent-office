#!/usr/bin/env node
/**
 * Empacota e instala o plugin pronto em ~/.gemini/config/plugins/agent-office/
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const pluginDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agent-office');

fs.mkdirSync(path.join(pluginDir, 'bin'), { recursive: true });
fs.mkdirSync(path.join(pluginDir, 'ui'), { recursive: true });
fs.mkdirSync(path.join(pluginDir, 'assets'), { recursive: true });

// 1. Copia artefatos compilados
fs.copyFileSync(path.join(rootDir, 'dist', 'office-server.mjs'), path.join(pluginDir, 'bin', 'office-server.mjs'));
fs.copyFileSync(path.join(rootDir, 'src', 'hooks', 'hook-emitter.mjs'), path.join(pluginDir, 'bin', 'hook-emitter.mjs'));
fs.chmodSync(path.join(pluginDir, 'bin', 'office-server.mjs'), 0o755);
fs.chmodSync(path.join(pluginDir, 'bin', 'hook-emitter.mjs'), 0o755);

fs.copyFileSync(path.join(rootDir, 'dist', 'ui', 'index.html'), path.join(pluginDir, 'ui', 'office-app.html'));
fs.copyFileSync(path.join(rootDir, 'assets', 'logo.svg'), path.join(pluginDir, 'assets', 'logo.svg'));

// 2. Linka node_modules do projeto para manter zero duplicação em disco
const targetNodeModules = path.join(pluginDir, 'node_modules');
try {
  fs.rmSync(targetNodeModules, { recursive: true, force: true });
} catch {
  // ignore
}
fs.symlinkSync(path.join(rootDir, 'node_modules'), targetNodeModules, 'dir');

// 3. plugin.json
const pluginJson = {
  name: 'agent-office',
  description:
    'Escritório virtual 2D leve e painel de economia de tokens para acompanhar supervisores, agentes e subagentes no Antigravity e no celular (PWA/Wi-Fi).',
  version: '1.0.0',
  logo: 'assets/logo.svg',
};
fs.writeFileSync(path.join(pluginDir, 'plugin.json'), JSON.stringify(pluginJson, null, 2));

// 4. mcp_config.json
const mcpConfig = {
  mcpServers: {
    office: {
      command: 'node',
      args: ['${PLUGIN_ROOT}/bin/office-server.mjs', '--data_dir=${PLUGIN_DATA}'],
    },
  },
};
fs.writeFileSync(path.join(pluginDir, 'mcp_config.json'), JSON.stringify(mcpConfig, null, 2));

// 5. hooks.json (apenas eventos observacionais — NUNCA usa PreToolUse para jamais bloquear ferramentas)
const emitterAbsPath = path.join(pluginDir, 'bin', 'hook-emitter.mjs').replace(/\\/g, '/');
const hookCmd = (event) => ({
  type: 'command',
  command: `node "${emitterAbsPath}" ${event}`,
  timeout: 3,
});

const hooksJson = {
  'agent-office-telemetry': {
    enabled: true,
    SessionStart: [hookCmd('SessionStart')],
    PreInvocation: [hookCmd('PreInvocation')],
    PostInvocation: [hookCmd('PostInvocation')],
    PostToolUse: [
      {
        matcher: '*',
        hooks: [hookCmd('PostToolUse')],
      },
    ],
    Stop: [hookCmd('Stop')],
  },
};
fs.writeFileSync(path.join(pluginDir, 'hooks.json'), JSON.stringify(hooksJson, null, 2));

console.log(`✅ Plugin instalado com sucesso em: ${pluginDir}`);
