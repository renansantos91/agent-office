import fs from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import type { OfficeStateStore } from './state-store.js';
import type { AntigravityApiClient } from './antigravity-api.js';
import type { OfficeHttpHub } from './http-hub.js';

const APP_URI = 'ui://agent-office/app.html';

export async function startMcpServer(
  store: OfficeStateStore,
  api: AntigravityApiClient,
  hub: OfficeHttpHub,
  htmlPath: string,
): Promise<void> {
  const server = new McpServer({
    name: 'agent-office',
    version: '1.0.0',
  });

  // Resource HTML único servido para o MCP App (painel lateral e tela cheia)
  server.registerResource(
    'agent-office-ui',
    APP_URI,
    {
      title: 'Agent Office UI',
      description: 'Escritório virtual 2D e painel de economia de tokens',
      mimeType: 'text/html;profile=mcp-app',
    },
    async () => {
      const html = fs.readFileSync(htmlPath, 'utf8');
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: 'text/html;profile=mcp-app',
            text: html,
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      };
    },
  );

  // ÚNICA tool visível ao modelo (descrição enxuta = custo mínimo de tokens)
  server.registerTool(
    'open_office',
    {
      title: 'Agent Office',
      description: 'Abre o escritório virtual 2D de agentes e painel de economia de tokens.',
      inputSchema: {},
      _meta: {
        ui: { resourceUri: APP_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Agent Office' },
            { type: 'global', title: 'Agent Office' },
          ],
        },
      },
    },
    async () => {
      const snap = store.getSnapshot(true);
      return {
        content: [
          {
            type: 'text',
            text: `Agent Office aberto (${snap.agents.length} agentes, ${snap.rooms.length} salas).`,
          },
        ],
        structuredContent: snap as unknown as Record<string, unknown>,
      };
    },
  );

  // Tools exclusivas do App (visibility: ["app"] -> ZERO tokens no contexto do modelo!)
  server.registerTool(
    'office_get_snapshot',
    {
      title: 'Snapshot do escritório',
      description: 'Retorna estado atual das salas, agentes e eficiência.',
      inputSchema: {},
      _meta: { ui: { visibility: ['app'] } },
    },
    async () => {
      const snap = store.getSnapshot(true);
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: snap as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'office_create_room',
    {
      title: 'Criar nova sala/chat',
      description: 'Cria uma nova conversa no Antigravity com perfil de demanda econômico.',
      inputSchema: {
        title: z.string().optional(),
        projectId: z.string().optional(),
        demandProfile: z.enum(['padrao', 'economico', 'desenvolvimento', 'arquitetura']).default('padrao'),
        prompt: z.string().optional(),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args) => {
      const result = await api.createConversation(args);
      if (result.ok && result.conversationId) {
        store.ingestHook({
          event: 'SessionStart',
          conversationId: result.conversationId,
          projectId: args.projectId || process.env.ANTIGRAVITY_PROJECT_ID || 'default',
          model: result.model,
        });
      }
      return {
        content: [{ type: 'text', text: result.ok ? 'Sala criada' : result.error || 'Erro' }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'office_update_conversation',
    {
      title: 'Atualizar conversa',
      description: 'Renomeia, fixa, favorita ou arquiva uma conversa.',
      inputSchema: {
        conversationId: z.string(),
        title: z.string().optional(),
        pinned: z.boolean().optional(),
        starred: z.boolean().optional(),
        archived: z.boolean().optional(),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async ({ conversationId, ...annotations }) => {
      const result = await api.updateConversation(conversationId, annotations);
      return {
        content: [{ type: 'text', text: result.ok ? 'Atualizado' : result.error || 'Erro' }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'office_rename_agent',
    {
      title: 'Renomear agente',
      description: 'Define um apelido personalizado para um agente.',
      inputSchema: {
        agentId: z.string(),
        customName: z.string().max(48),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async ({ agentId, customName }) => {
      store.setAgentNickname(agentId, customName);
      return {
        content: [{ type: 'text', text: 'Apelido salvo' }],
        structuredContent: { ok: true, snapshot: store.getSnapshot(true) } as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'office_move_user',
    {
      title: 'Mover avatar do usuário',
      description: 'Move o seu avatar para a Sala de Reunião ou outra sala.',
      inputSchema: {
        roomId: z.string(),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async ({ roomId }) => {
      store.setUserRoom(roomId);
      return {
        content: [{ type: 'text', text: 'Posição atualizada' }],
        structuredContent: { ok: true, snapshot: store.getSnapshot(true) } as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'office_toggle_demo',
    {
      title: 'Alternar modo teste',
      description: 'Ativa ou desativa a simulação completa do escritório para testes.',
      inputSchema: {
        enable: z.boolean().optional(),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async ({ enable }) => {
      const demoMode = store.toggleDemoMode(enable);
      return {
        content: [{ type: 'text', text: demoMode ? 'Modo teste ativo' : 'Modo teste desativado' }],
        structuredContent: { ok: true, demoMode, snapshot: store.getSnapshot(true) } as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'office_update_settings',
    {
      title: 'Atualizar configurações',
      description: 'Altera modo LAN Wi-Fi, URL externa, nome do usuário, projetos ocultos e alertas.',
      inputSchema: {
        lanEnabled: z.boolean().optional(),
        soundAlerts: z.boolean().optional(),
        externalUrl: z.string().optional(),
        userDisplayName: z.string().optional(),
        hiddenProjects: z.array(z.string()).optional(),
        warnLargeOutputBytes: z.number().int().min(8192).max(512000).optional(),
        budget5hTokens: z.number().int().min(100000).max(500000000).optional(),
        budget7dTokens: z.number().int().min(500000).max(2000000000).optional(),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args) => {
      const prev = store.getSettings();
      const next = store.updateSettings(args);
      if (next.lanEnabled !== prev.lanEnabled) {
        await hub.restart();
      }
      return {
        content: [{ type: 'text', text: 'Configurações salvas' }],
        structuredContent: { ok: true, snapshot: store.getSnapshot(true) } as unknown as Record<string, unknown>,
      };
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
}
