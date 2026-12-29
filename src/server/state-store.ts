import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  AgentNode,
  AgentRole,
  AgentStatus,
  ContextHealth,
  EfficiencySummary,
  ModelTier,
  OfficeSettings,
  OfficeSnapshot,
  RoomState,
  TimelineEvent,
} from '../shared/types.js';
import type { GlobalTokenUsage } from './token-reader.js';

const MAX_RECENT_EVENTS = 180;
const MAX_TOUCHED_FILES = 24;
const STALE_ACTIVE_MS = 45 * 1000; // 45s sem evento -> volta para idle (não fica preso em "Analisando")
const IDLE_DIM_MS = 3 * 60 * 1000; // 3 min ocioso -> vai para o Lounge e apaga a luz da sala
const STALE_ROOM_MS = 4 * 60 * 60 * 1000;

export interface RawHookPayload {
  event?: string;
  hookEventName?: string;
  hook_event_name?: string;
  conversationId?: string;
  conversation_id?: string;
  sessionId?: string;
  session_id?: string;
  parentConversationId?: string;
  rootConversationId?: string;
  projectId?: string;
  workspacePath?: string;
  workspacePaths?: string[];
  cwd?: string;
  model?: string;
  modelName?: string;
  transcriptPath?: string;
  toolCall?: { name?: string; args?: Record<string, unknown> };
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  result?: unknown;
  tool_response?: unknown;
  isError?: boolean;
  error?: string;
  ts?: number;
}

export interface SyncedConversation {
  id: string;
  title: string;
  projectId: string;
  parentConversationId?: string;
  rootConversationId?: string;
  runState?: string;
  updatedAt: number;
  createdAt: number;
  pinned?: boolean;
  starred?: boolean;
  archived?: boolean;
  tags?: string[];
}

function todayKey(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function inferTier(model?: string): ModelTier {
  if (!model) return 'unknown';
  const m = model.toLowerCase();
  if (m.includes('flash_lite') || m.includes('flash-lite') || m.includes('lite')) return 'flash_lite';
  if (m.includes('pro') || m.includes('opus') || m.includes('ultra')) return 'pro';
  if (m.includes('flash') || m.includes('sonnet') || m.includes('neon')) return 'flash';
  return 'unknown';
}

function projectDisplayName(projectId?: string, cwd?: string): string {
  if (cwd) {
    const base = path.basename(cwd.replace(/\/+$/, ''));
    if (base && base !== '/' && base !== '.') return base;
  }
  if (projectId && projectId !== 'default') {
    const cleaned = projectId.replace(/^file:\/\//, '').replace(/\/+$/, '');
    const base = path.basename(cleaned);
    if (base && base.length <= 36) return base;
    return projectId.slice(0, 18);
  }
  return 'Geral';
}

function isTestCommand(args?: Record<string, unknown>): boolean {
  const cmd = String(args?.CommandLine || args?.toolSummary || '').toLowerCase();
  return /\b(test|pytest|vitest|jest|playwright|flutter test|dart analyze|npm run lint|typecheck)\b/.test(cmd);
}

function classifyToolStatus(toolName?: string, args?: Record<string, unknown>): AgentStatus {
  if (!toolName) return 'thinking';
  const t = toolName.toLowerCase();
  if (t === 'ask_question') return 'waiting_user';
  if (t === 'invoke_subagent' || t === 'define_subagent' || t === 'send_message' || t === 'swarm') return 'delegating';
  if (t === 'run_command') return isTestCommand(args) ? 'testing' : 'running_command';
  if (t === 'manage_task') return 'running_command';
  if (t === 'edit_file' || t === 'write_file') return 'coding';
  if (t === 'read_file' || t === 'search_web' || t === 'list_resources' || t === 'read_resource') return 'reading';
  return 'coding';
}

function summarizeTool(toolName?: string, args?: Record<string, unknown>): { summary: string; filePath?: string } {
  if (!toolName) return { summary: 'Executando ação' };
  const a = args ?? {};
  const str = (k: string) => (typeof a[k] === 'string' ? (a[k] as string) : undefined);

  if (toolName === 'run_command') {
    const s = str('toolSummary') || str('CommandLine')?.slice(0, 56) || 'Comando no terminal';
    return { summary: s };
  }
  if (toolName === 'edit_file' || toolName === 'write_file' || toolName === 'read_file') {
    const p = str('Path') || str('path');
    const base = p ? path.basename(p) : 'arquivo';
    const verb = toolName === 'read_file' ? 'Lendo' : toolName === 'write_file' ? 'Criando' : 'Editando';
    return { summary: `${verb} ${base}`, filePath: p };
  }
  if (toolName === 'invoke_subagent') {
    const role = str('Role') || str('TypeName') || 'Subagente';
    return { summary: `Delegando para ${role}` };
  }
  if (toolName === 'swarm') {
    const action = str('action') || 'coordenação';
    return { summary: `Reunião Swarm (${action})` };
  }
  if (toolName === 'send_message') return { summary: 'Trocando mensagem entre agentes' };
  if (toolName === 'ask_question') return { summary: 'Aguardando sua resposta' };
  if (toolName === 'search_web') {
    const q = str('query')?.slice(0, 44) || 'pesquisa web';
    return { summary: `Pesquisando: ${q}` };
  }
  return { summary: `Usando ${toolName}` };
}

export class OfficeStateStore {
  private readonly dataDir: string;
  private readonly settingsPath: string;
  private readonly statePath: string;
  private readonly nicknamesPath: string;

  private version = 1;
  private agents = new Map<string, AgentNode>();
  private nicknames = new Map<string, string>();
  private recentEvents: TimelineEvent[] = [];
  private listeners = new Set<() => void>();
  private saveTimer: NodeJS.Timeout | null = null;
  private conversationServiceAvailable = false;
  private lanUrls: string[] = [];
  private demoMode = false;
  private userRoomId = 'room:meeting';

  private settings: OfficeSettings;
  private efficiency: EfficiencySummary;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.settingsPath = path.join(this.dataDir, 'settings.json');
    this.statePath = path.join(this.dataDir, 'state.json');
    this.nicknamesPath = path.join(this.dataDir, 'nicknames.json');

    this.settings = this.loadSettings();
    this.loadNicknames();
    this.efficiency = this.emptyEfficiency();
    this.loadPersistedState();
  }

  private emptyEfficiency(): EfficiencySummary {
    return {
      dateKey: todayKey(),
      hasRealTokenData: false,
      realUsage: {
        last5h: { input: 0, output: 0, cacheRead: 0, turns: 0 },
        today: { input: 0, output: 0, cacheRead: 0, turns: 0 },
        last7d: { input: 0, output: 0, cacheRead: 0, turns: 0 },
        daily7d: [],
        topChats: [],
      },
      invocationsByTier: { flash_lite: 0, flash: 0, pro: 0, unknown: 0 },
      totalInvocations: 0,
      totalToolCalls: 0,
      estimatedTokensToday: 0,
      loopsDetected: 0,
      roomsNeedingCompact: 0,
      largeOutputsFlagged: 0,
      activeAgents: 0,
      subagentsCount: 0,
      activeShells: 0,
      waitingAgents: 0,
      devRoomsCount: 0,
      budget5hTokens: 10_000_000,
      budget7dTokens: 50_000_000,
      pct5h: 0,
      pct7d: 0,
    };
  }

  private loadSettings(): OfficeSettings {
    const defaults: OfficeSettings = {
      lanEnabled: false,
      port: Number(process.env.AGENT_OFFICE_PORT || 4789),
      lanPin: crypto.randomBytes(3).toString('hex').toUpperCase(),
      externalUrl: '',
      userDisplayName: 'Você',
      hiddenProjects: [],
      soundAlerts: false,
      warnLargeOutputBytes: 32_768,
      compactYellowTurns: 18,
      compactRedTurns: 32,
      budget5hTokens: 10_000_000,
      budget7dTokens: 50_000_000,
    };
    try {
      if (fs.existsSync(this.settingsPath)) {
        const raw = JSON.parse(fs.readFileSync(this.settingsPath, 'utf8'));
        return { ...defaults, ...raw };
      }
    } catch {
      // ignore
    }
    try {
      fs.writeFileSync(this.settingsPath, JSON.stringify(defaults, null, 2), { mode: 0o600 });
    } catch {
      // ignore
    }
    return defaults;
  }

  private loadNicknames(): void {
    try {
      if (!fs.existsSync(this.nicknamesPath)) return;
      const raw = JSON.parse(fs.readFileSync(this.nicknamesPath, 'utf8')) as Record<string, string>;
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v === 'string' && v.trim()) this.nicknames.set(k, v.trim());
      }
    } catch {
      // ignore
    }
  }

  private saveNicknames(): void {
    try {
      const obj = Object.fromEntries(this.nicknames.entries());
      fs.writeFileSync(this.nicknamesPath, JSON.stringify(obj, null, 2), { mode: 0o600 });
    } catch {
      // ignore
    }
  }

  private loadPersistedState(): void {
    try {
      if (!fs.existsSync(this.statePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      if (raw?.efficiency?.dateKey === todayKey()) {
        this.efficiency = { ...this.emptyEfficiency(), ...raw.efficiency };
      }
      if (Array.isArray(raw?.agents)) {
        for (const a of raw.agents as AgentNode[]) {
          if (a?.id && !a.isDemo) {
            if (this.nicknames.has(a.id)) a.customName = this.nicknames.get(a.id);
            // Ao reiniciar, nenhum agente antigo deve ressuscitar preso em "thinking/coding"
            a.status = 'idle';
            a.currentAction = 'Em repouso';
            a.activeCommand = undefined;
            a.needsAttention = false;
            this.agents.set(a.id, a);
          }
        }
      }
      if (Array.isArray(raw?.recentEvents)) {
        this.recentEvents = (raw.recentEvents as TimelineEvent[]).slice(-MAX_RECENT_EVENTS);
      }
    } catch {
      // ignore
    }
  }

  private schedulePersist(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      try {
        const realAgents = Array.from(this.agents.values()).filter((a) => !a.isDemo).slice(0, 60);
        const payload = {
          efficiency: this.efficiency,
          agents: realAgents,
          recentEvents: this.recentEvents.slice(-MAX_RECENT_EVENTS),
        };
        fs.writeFileSync(this.statePath, JSON.stringify(payload), { mode: 0o600 });
      } catch {
        // ignore
      }
    }, 1500);
    this.saveTimer.unref?.();
  }

  public getAgentDisplayName(id: string): string | undefined {
    const nick = this.nicknames.get(id);
    if (nick) return nick;
    const a = this.agents.get(id);
    return a?.customName || a?.specialty || a?.name;
  }

  public setAgentNickname(id: string, customName: string): boolean {
    const clean = customName.trim().slice(0, 48);
    if (clean) {
      this.nicknames.set(id, clean);
    } else {
      this.nicknames.delete(id);
    }
    const agent = this.agents.get(id);
    if (agent) {
      agent.customName = clean || undefined;
    }
    this.saveNicknames();
    this.bump();
    return true;
  }

  public setUserRoom(roomId: string): void {
    this.userRoomId = roomId || 'room:meeting';
    this.bump();
  }

  public toggleDemoMode(enable?: boolean): boolean {
    const next = enable !== undefined ? enable : !this.demoMode;
    this.demoMode = next;
    // Remove agentes demo anteriores
    for (const [id, a] of Array.from(this.agents.entries())) {
      if (a.isDemo) this.agents.delete(id);
    }
    if (next) {
      const now = Date.now();
      const demoAgents: AgentNode[] = [
        {
          id: 'demo:sup',
          name: 'Arquiteto Chefe',
          customName: 'Atlas (Supervisor)',
          role: 'supervisor',
          projectId: 'demo-erp',
          projectName: 'Projeto Demo',
          roomId: 'room:meeting',
          status: 'delegating',
          modelTier: 'flash',
          modelName: 'gemini-4-neon-medium',
          currentAction: 'Alinhando sprint com você na reunião',
          startedAt: now - 180_000,
          lastActivityAt: now,
          invocations: 12,
          toolCalls: 28,
          realLastInputTokens: 34_200,
          realTotalInputTokens: 182_000,
          realTotalOutputTokens: 14_500,
          realCacheReadTokens: 145_000,
          estimatedContextChars: 136_000,
          estimatedContextTokens: 34_200,
          contextHealth: 'green',
          consecutiveFailures: 0,
          loopAlert: false,
          readOnlyStreak: 0,
          delegationHint: false,
          needsAttention: false,
          touchedFiles: ['src/api/orders.ts', 'src/db/schema.sql'],
          isDemo: true,
        },
        {
          id: 'demo:dev1',
          name: 'Dev Backend',
          customName: 'Nova (Backend)',
          role: 'agent',
          projectId: 'demo-erp',
          projectName: 'Projeto Demo',
          roomId: 'room:demo-erp',
          status: 'coding',
          modelTier: 'flash',
          modelName: 'gemini-4-neon-medium',
          currentAction: 'Editando checkout-service.ts',
          startedAt: now - 120_000,
          lastActivityAt: now,
          invocations: 20,
          toolCalls: 42,
          realLastInputTokens: 68_400,
          realTotalInputTokens: 410_000,
          realTotalOutputTokens: 29_100,
          realCacheReadTokens: 320_000,
          estimatedContextChars: 273_600,
          estimatedContextTokens: 68_400,
          contextHealth: 'yellow',
          consecutiveFailures: 0,
          loopAlert: false,
          readOnlyStreak: 0,
          delegationHint: false,
          needsAttention: false,
          touchedFiles: ['src/services/checkout-service.ts', 'src/routes/payments.ts'],
          isDemo: true,
        },
        {
          id: 'demo:sub-qa',
          name: 'QA & Testes',
          customName: 'Vega (QA)',
          role: 'subagent',
          specialty: 'QA Tester',
          parentId: 'demo:sup',
          rootId: 'demo:sup',
          projectId: 'demo-erp',
          projectName: 'Projeto Demo',
          roomId: 'room:qa',
          status: 'testing',
          modelTier: 'flash',
          modelName: 'gemini-4-neon-medium',
          currentAction: 'Rodando npm test (18/18 ok)',
          activeCommand: { id: 'cmd-1', summary: 'npm test -- --run', startedAt: now - 25_000 },
          startedAt: now - 60_000,
          lastActivityAt: now,
          invocations: 6,
          toolCalls: 11,
          realLastInputTokens: 19_500,
          realTotalInputTokens: 78_000,
          realTotalOutputTokens: 6_200,
          realCacheReadTokens: 54_000,
          estimatedContextChars: 78_000,
          estimatedContextTokens: 19_500,
          contextHealth: 'green',
          consecutiveFailures: 0,
          loopAlert: false,
          readOnlyStreak: 0,
          delegationHint: false,
          needsAttention: false,
          touchedFiles: ['tests/checkout.spec.ts'],
          isDemo: true,
        },
        {
          id: 'demo:sub-res',
          name: 'Pesquisador',
          customName: 'Orion (Pesquisa)',
          role: 'subagent',
          specialty: 'Researcher',
          parentId: 'demo:sup',
          rootId: 'demo:sup',
          projectId: 'demo-erp',
          projectName: 'Projeto Demo',
          roomId: 'room:meeting',
          status: 'delivering',
          modelTier: 'flash',
          modelName: 'gemini-4-neon-medium',
          currentAction: '📦 Entregando análise ao Supervisor',
          startedAt: now - 90_000,
          lastActivityAt: now,
          invocations: 4,
          toolCalls: 9,
          realLastInputTokens: 15_200,
          realTotalInputTokens: 48_000,
          realTotalOutputTokens: 4_100,
          realCacheReadTokens: 31_000,
          estimatedContextChars: 60_800,
          estimatedContextTokens: 15_200,
          contextHealth: 'green',
          consecutiveFailures: 0,
          loopAlert: false,
          readOnlyStreak: 0,
          delegationHint: false,
          needsAttention: false,
          touchedFiles: [],
          isDemo: true,
        },
        {
          id: 'demo:dev-ui',
          name: 'Dev Frontend',
          customName: 'Luna (UI)',
          role: 'agent',
          projectId: 'demo-mobile',
          projectName: 'App Mobile Demo',
          roomId: 'room:demo-mobile',
          status: 'waiting_user',
          modelTier: 'flash',
          modelName: 'gemini-4-neon-medium',
          currentAction: 'Aguardando sua confirmação de layout',
          startedAt: now - 240_000,
          lastActivityAt: now,
          invocations: 9,
          toolCalls: 19,
          realLastInputTokens: 28_000,
          realTotalInputTokens: 132_000,
          realTotalOutputTokens: 11_400,
          realCacheReadTokens: 98_000,
          estimatedContextChars: 112_000,
          estimatedContextTokens: 28_000,
          contextHealth: 'green',
          consecutiveFailures: 0,
          loopAlert: false,
          readOnlyStreak: 0,
          delegationHint: false,
          needsAttention: true,
          attentionReason: 'Pergunta pendente no chat (exemplo de alerta)',
          touchedFiles: ['src/screens/Home.tsx'],
          isDemo: true,
        },
      ];
      for (const a of demoAgents) this.agents.set(a.id, a);
      this.userRoomId = 'room:meeting';
    }
    this.bump();
    return this.demoMode;
  }

  public getSettings(): OfficeSettings {
    return { ...this.settings };
  }

  public updateSettings(patch: Partial<OfficeSettings>): OfficeSettings {
    this.settings = { ...this.settings, ...patch };
    try {
      fs.writeFileSync(this.settingsPath, JSON.stringify(this.settings, null, 2), { mode: 0o600 });
    } catch {
      // ignore
    }
    this.bump();
    return this.getSettings();
  }

  public setRuntimeMeta(meta: { conversationServiceAvailable?: boolean; lanUrls?: string[] }): void {
    let changed = false;
    if (meta.conversationServiceAvailable !== undefined && meta.conversationServiceAvailable !== this.conversationServiceAvailable) {
      this.conversationServiceAvailable = meta.conversationServiceAvailable;
      changed = true;
    }
    if (meta.lanUrls && JSON.stringify(meta.lanUrls) !== JSON.stringify(this.lanUrls)) {
      this.lanUrls = meta.lanUrls;
      changed = true;
    }
    if (changed) this.bump();
  }

  public subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private bump(): void {
    this.version += 1;
    this.schedulePersist();
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  }

  private ensureTodayEfficiency(): void {
    const key = todayKey();
    if (this.efficiency.dateKey !== key) this.efficiency = this.emptyEfficiency();
  }

  private computeContextHealth(agent: AgentNode): ContextHealth {
    if (agent.realLastInputTokens > 0) {
      if (agent.realLastInputTokens >= 120_000) return 'red';
      if (agent.realLastInputTokens >= 60_000) return 'yellow';
      return 'green';
    }
    const turns = agent.invocations;
    if (turns >= this.settings.compactRedTurns || agent.estimatedContextTokens >= 120_000) return 'red';
    if (turns >= this.settings.compactYellowTurns || agent.estimatedContextTokens >= 60_000) return 'yellow';
    return 'green';
  }

  private getOrCreateAgent(
    id: string,
    hints: {
      name?: string;
      projectId?: string;
      cwd?: string;
      parentId?: string;
      rootId?: string;
      model?: string;
      specialty?: string;
    } = {},
  ): AgentNode {
    const existing = this.agents.get(id);
    const now = Date.now();
    if (existing) {
      if (hints.name && (existing.name.startsWith('Chat ') || existing.name === id.slice(0, 8))) {
        existing.name = hints.name;
      }
      if (hints.projectId && existing.projectId === 'default') {
        existing.projectId = hints.projectId;
        existing.projectName = projectDisplayName(hints.projectId, hints.cwd);
      }
      if (hints.parentId && !existing.parentId) {
        existing.parentId = hints.parentId;
        existing.role = 'subagent';
      }
      if (hints.model) {
        existing.modelName = hints.model;
        const t = inferTier(hints.model);
        if (t !== 'unknown') existing.modelTier = t;
      }
      if (hints.specialty) existing.specialty = hints.specialty;
      if (this.nicknames.has(id)) existing.customName = this.nicknames.get(id);
      return existing;
    }

    const projectId = hints.projectId || (hints.cwd ? `dir:${hints.cwd}` : 'default');
    const projectName = projectDisplayName(projectId, hints.cwd);
    const role: AgentRole = hints.parentId ? 'subagent' : 'agent';
    const roomId = `room:${projectId}`;

    const created: AgentNode = {
      id,
      name: hints.name || `Chat ${id.slice(0, 6)}`,
      customName: this.nicknames.get(id),
      role,
      specialty: hints.specialty,
      projectId,
      projectName,
      roomId,
      parentId: hints.parentId,
      rootId: hints.rootId,
      status: 'idle',
      modelTier: inferTier(hints.model),
      modelName: hints.model,
      currentAction: 'Pronto na estação',
      startedAt: now,
      lastActivityAt: now,
      invocations: 0,
      toolCalls: 0,
      realLastInputTokens: 0,
      realTotalInputTokens: 0,
      realTotalOutputTokens: 0,
      realCacheReadTokens: 0,
      estimatedContextChars: 0,
      estimatedContextTokens: 0,
      contextHealth: 'green',
      consecutiveFailures: 0,
      loopAlert: false,
      readOnlyStreak: 0,
      delegationHint: false,
      needsAttention: false,
      touchedFiles: [],
    };
    this.agents.set(id, created);
    return created;
  }

  private pushEvent(ev: Omit<TimelineEvent, 'id'>): void {
    this.recentEvents.push({
      id: `${ev.ts}-${Math.random().toString(36).slice(2, 7)}`,
      ...ev,
    });
    if (this.recentEvents.length > MAX_RECENT_EVENTS) {
      this.recentEvents.splice(0, this.recentEvents.length - MAX_RECENT_EVENTS);
    }
  }

  public ingestHook(raw: RawHookPayload): void {
    this.ensureTodayEfficiency();
    const now = raw.ts || Date.now();
    const eventName = (raw.event || raw.hookEventName || raw.hook_event_name || 'Sync') as TimelineEvent['eventType'];
    const convId = raw.conversationId || raw.conversation_id || raw.sessionId || raw.session_id || 'local-session';
    const wsPath = raw.workspacePath || (Array.isArray(raw.workspacePaths) ? raw.workspacePaths[0] : undefined);

    const agent = this.getOrCreateAgent(convId, {
      projectId: raw.projectId || wsPath,
      cwd: raw.cwd || wsPath,
      parentId: raw.parentConversationId,
      rootId: raw.rootConversationId,
      model: raw.modelName || raw.model,
    });
    agent.lastActivityAt = now;

    if (agent.parentId) {
      const parent = this.agents.get(agent.parentId);
      if (parent && parent.role === 'agent') parent.role = 'supervisor';
    }

    const toolName = raw.toolCall?.name || raw.tool_name;
    const toolArgs = raw.toolCall?.args || raw.tool_input;

    if (eventName === 'SessionStart') {
      agent.status = 'thinking';
      agent.currentAction = 'Iniciando sessão';
      agent.needsAttention = false;
      this.pushEvent({ ts: now, conversationId: convId, eventType: 'SessionStart', summary: 'Sessão iniciada' });
    } else if (eventName === 'PreInvocation') {
      agent.status = 'thinking';
      agent.currentAction = 'Analisando e planejando';
      agent.invocations += 1;
      agent.needsAttention = false;
      agent.attentionReason = undefined;
      this.efficiency.totalInvocations += 1;
      this.efficiency.invocationsByTier[agent.modelTier] += 1;
      this.pushEvent({ ts: now, conversationId: convId, eventType: 'PreInvocation', summary: `Turno #${agent.invocations}` });
    } else if (eventName === 'PostInvocation') {
      const deltaChars = raw.result ? JSON.stringify(raw.result).length : 600;
      agent.estimatedContextChars += deltaChars;
      agent.estimatedContextTokens = Math.round(agent.estimatedContextChars / 4);
      agent.contextHealth = this.computeContextHealth(agent);
      this.efficiency.estimatedTokensToday += Math.round(deltaChars / 4);
    } else if (eventName === 'PostToolUse') {
      const responseObj = raw.result ?? raw.tool_response;
      const respStr = responseObj !== undefined ? (typeof responseObj === 'string' ? responseObj : JSON.stringify(responseObj)) : '';
      const bytesDelta = respStr.length;

      agent.toolCalls += 1;
      this.efficiency.totalToolCalls += 1;
      agent.currentTool = toolName;
      const { summary, filePath } = summarizeTool(toolName, toolArgs);
      agent.currentAction = summary;
      agent.status = classifyToolStatus(toolName, toolArgs);

      if (filePath && !agent.touchedFiles.includes(filePath)) {
        agent.touchedFiles.unshift(filePath);
        if (agent.touchedFiles.length > MAX_TOUCHED_FILES) agent.touchedFiles.pop();
      }
      if (toolName === 'invoke_subagent' || toolName === 'define_subagent' || toolName === 'swarm') {
        agent.role = 'supervisor';
        if (toolName === 'invoke_subagent') {
          const role = typeof toolArgs?.Role === 'string' ? toolArgs.Role : 'Subagente';
          const syntheticId = `sub:${convId.slice(0, 8)}:${now.toString(36)}`;
          const sub = this.getOrCreateAgent(syntheticId, {
            name: role,
            specialty: role,
            projectId: agent.projectId,
            parentId: agent.id,
            rootId: agent.rootId || agent.id,
            model: typeof toolArgs?.Model === 'string' ? toolArgs.Model : agent.modelName,
          });
          sub.role = 'subagent';
          sub.status = 'thinking';
          sub.currentAction = 'Trabalhando na tarefa';
          sub.roomId = agent.roomId;
        }
      }
      if (toolName === 'read_file' || toolName === 'search_web') {
        agent.readOnlyStreak += 1;
        if (agent.readOnlyStreak >= 7 && agent.role !== 'subagent') agent.delegationHint = true;
      } else {
        agent.readOnlyStreak = 0;
        agent.delegationHint = false;
      }

      this.pushEvent({
        ts: now,
        conversationId: convId,
        eventType: 'PostToolUse',
        toolName,
        summary,
        filePath,
        bytesDelta,
      });

      agent.estimatedContextChars += Math.min(bytesDelta, 120_000);
      agent.estimatedContextTokens = Math.round(agent.estimatedContextChars / 4);
      agent.contextHealth = this.computeContextHealth(agent);
      this.efficiency.estimatedTokensToday += Math.round(Math.min(bytesDelta, 120_000) / 4);

      if (toolName === 'run_command') agent.activeCommand = undefined;

      const failed = Boolean(raw.isError || raw.error || /exited with code [1-9]/i.test(respStr.slice(0, 300)));
      if (failed) {
        agent.consecutiveFailures += 1;
        agent.status = 'error';
        agent.currentAction = `Falha em ${toolName || 'ferramenta'}`;
        if (agent.consecutiveFailures >= 3) {
          if (!agent.loopAlert) this.efficiency.loopsDetected += 1;
          agent.loopAlert = true;
          agent.needsAttention = true;
          agent.attentionReason = `Possível loop de erro (${agent.consecutiveFailures} falhas seguidas)`;
          this.pushEvent({
            ts: now,
            conversationId: convId,
            eventType: 'Alert',
            toolName,
            summary: `Alerta de loop: ${agent.consecutiveFailures} falhas consecutivas`,
            isError: true,
          });
        }
      } else {
        agent.consecutiveFailures = 0;
        agent.loopAlert = false;
        if (agent.status === 'waiting_user' && toolName === 'ask_question') {
          agent.needsAttention = false;
          agent.attentionReason = undefined;
        }
      }

      if (bytesDelta >= this.settings.warnLargeOutputBytes) {
        this.efficiency.largeOutputsFlagged += 1;
        this.pushEvent({
          ts: now,
          conversationId: convId,
          eventType: 'Alert',
          toolName,
          summary: `Saída grande (${Math.round(bytesDelta / 1024)} KB) — considere filtrar/resumir`,
          bytesDelta,
        });
      }
    } else if (eventName === 'Stop') {
      agent.activeCommand = undefined;
      if (agent.role === 'subagent' && agent.parentId) {
        agent.status = 'delivering';
        agent.currentAction = '📦 Entregando resultado ao Supervisor';
      } else {
        agent.status = agent.needsAttention ? 'waiting_user' : 'done';
        agent.currentAction = agent.needsAttention ? agent.attentionReason || 'Aguardando você' : 'Turno concluído';
      }
      this.pushEvent({ ts: now, conversationId: convId, eventType: 'Stop', summary: 'Execução encerrada' });
    }

    this.bump();
  }

  public syncConversations(conversations: SyncedConversation[]): void {
    const now = Date.now();
    let changed = false;

    for (const c of conversations) {
      const existing = this.agents.get(c.id);
      const agent = this.getOrCreateAgent(c.id, {
        name: c.title,
        projectId: c.projectId,
        parentId: c.parentConversationId,
        rootId: c.rootConversationId,
      });

      if (c.title && agent.name !== c.title) {
        agent.name = c.title;
        changed = true;
      }
      if (agent.pinned !== c.pinned || agent.starred !== c.starred || agent.archived !== c.archived) {
        agent.pinned = c.pinned;
        agent.starred = c.starred;
        agent.archived = c.archived;
        changed = true;
      }
      if (c.updatedAt > agent.lastActivityAt) {
        agent.lastActivityAt = c.updatedAt;
        changed = true;
      }

      if (c.runState === 'RUN_STATE_RUNNING') {
        if (agent.status === 'idle' || agent.status === 'done') {
          agent.status = 'thinking';
          agent.currentAction = 'Trabalhando no Antigravity';
          changed = true;
        }
      } else if (c.runState === 'RUN_STATE_IDLE') {
        if (!existing || (agent.status !== 'waiting_user' && now - agent.lastActivityAt > 15_000)) {
          if (agent.status !== 'idle') {
            agent.status = 'idle';
            agent.currentAction = 'Em repouso';
            changed = true;
          }
        }
      }
    }

    for (const a of this.agents.values()) {
      if (a.parentId) {
        const parent = this.agents.get(a.parentId);
        if (parent && parent.role !== 'supervisor') {
          parent.role = 'supervisor';
          changed = true;
        }
      }
    }

    if (changed) this.bump();
  }

  public applyRealTokenUsage(usage: GlobalTokenUsage): void {
    this.ensureTodayEfficiency();
    let changed = false;

    const prevReal = JSON.stringify(this.efficiency.realUsage);
    this.efficiency.hasRealTokenData = usage.hasRealData;
    this.efficiency.realUsage = {
      last5h: usage.last5h,
      today: usage.today,
      last7d: usage.last7d,
      daily7d: usage.daily7d,
      topChats: usage.topChats,
    };
    if (prevReal !== JSON.stringify(this.efficiency.realUsage)) changed = true;

    for (const [convId, st] of usage.byConversation.entries()) {
      const agent = this.agents.get(convId);
      if (!agent || agent.isDemo) continue;
      if (
        agent.realLastInputTokens !== st.lastInputTokens ||
        agent.realTotalInputTokens !== st.totalInputTokens ||
        agent.realTotalOutputTokens !== st.totalOutputTokens ||
        agent.realCacheReadTokens !== st.totalCacheReadTokens ||
        (st.model && agent.modelName !== st.model)
      ) {
        agent.realLastInputTokens = st.lastInputTokens;
        agent.realTotalInputTokens = st.totalInputTokens;
        agent.realTotalOutputTokens = st.totalOutputTokens;
        agent.realCacheReadTokens = st.totalCacheReadTokens;
        if (st.turns > agent.invocations) agent.invocations = st.turns;
        if (st.model) {
          agent.modelName = st.model;
          const t = inferTier(st.model);
          if (t !== 'unknown') agent.modelTier = t;
        }
        agent.contextHealth = this.computeContextHealth(agent);
        changed = true;
      }
    }

    if (changed) this.bump();
  }

  public getSnapshot(includePin = false): OfficeSnapshot {
    this.ensureTodayEfficiency();
    const now = Date.now();
    const hiddenSet = new Set(this.settings.hiddenProjects || []);

    const projectCatalog = new Map<string, string>();
    const visibleAgents: AgentNode[] = [];

    for (const a of this.agents.values()) {
      if (a.archived) continue;
      if (a.id.startsWith('sub:') && now - a.lastActivityAt > 3 * 60 * 1000) continue;
      projectCatalog.set(a.projectId, a.projectName);
      if (!a.isDemo && hiddenSet.has(a.projectId)) continue;

      if (!a.isDemo) {
        const elapsed = now - a.lastActivityAt;
        // Auto-idle real: se passou 45s sem nenhum hook/atualização, não fica preso em "Analisando"
        if (
          (a.status === 'thinking' ||
            a.status === 'coding' ||
            a.status === 'reading' ||
            a.status === 'delegating' ||
            a.status === 'testing') &&
          !a.activeCommand &&
          !a.needsAttention &&
          elapsed > STALE_ACTIVE_MS
        ) {
          a.status = 'idle';
          a.currentAction = 'Em repouso';
        } else if ((a.status === 'done' || a.status === 'delivering') && elapsed > 20_000) {
          a.status = 'idle';
          a.currentAction = 'Em repouso';
        }
      }
      visibleAgents.push(a);
    }

    const roomMap = new Map<string, RoomState>();

    const lobby: RoomState = {
      id: 'room:lobby',
      name: 'Lobby & Elevadores',
      kind: 'lobby',
      lit: true,
      agentIds: [],
      activeCount: 0,
      attentionCount: 0,
      contextHealth: 'green',
      lastActivityAt: now,
    };
    const meeting: RoomState = {
      id: 'room:meeting',
      name: 'Sala de Reunião',
      kind: 'meeting',
      lit: false,
      agentIds: [],
      activeCount: 0,
      attentionCount: 0,
      contextHealth: 'green',
      lastActivityAt: 0,
    };
    const qaRoom: RoomState = {
      id: 'room:qa',
      name: 'Sala de QA & Testes',
      kind: 'qa',
      lit: false,
      agentIds: [],
      activeCount: 0,
      attentionCount: 0,
      contextHealth: 'green',
      lastActivityAt: 0,
    };
    const lounge: RoomState = {
      id: 'room:lounge',
      name: 'Lounge',
      kind: 'lounge',
      lit: true,
      agentIds: [],
      activeCount: 0,
      attentionCount: 0,
      contextHealth: 'green',
      lastActivityAt: now,
    };

    let activeAgents = 0;
    let waitingAgents = 0;
    let roomsNeedingCompact = 0;

    for (const agent of visibleAgents) {
      const isWorking = agent.status !== 'idle' && agent.status !== 'done';
      if (isWorking) activeAgents += 1;
      if (agent.needsAttention) waitingAgents += 1;

      // Sala de Reunião: supervisores coordenando ou subagentes entregando resultado
      const inMeeting =
        agent.status === 'delegating' ||
        agent.status === 'delivering' ||
        (agent.role === 'supervisor' && isWorking && visibleAgents.some((s) => s.parentId === agent.id && s.status !== 'idle'));

      if (inMeeting) {
        agent.roomId = 'room:meeting';
        meeting.agentIds.push(agent.id);
        meeting.lit = true;
        meeting.activeCount += 1;
        if (agent.needsAttention) meeting.attentionCount += 1;
        meeting.lastActivityAt = Math.max(meeting.lastActivityAt, agent.lastActivityAt);
        continue;
      }

      // Sala de QA & Testes
      if (agent.status === 'testing') {
        agent.roomId = 'room:qa';
        qaRoom.agentIds.push(agent.id);
        qaRoom.lit = true;
        qaRoom.activeCount += 1;
        qaRoom.lastActivityAt = Math.max(qaRoom.lastActivityAt, agent.lastActivityAt);
        continue;
      }

      // Lounge para ociosos
      if (!isWorking && !agent.needsAttention && !agent.isDemo && now - agent.lastActivityAt > IDLE_DIM_MS) {
        agent.roomId = 'room:lounge';
        lounge.agentIds.push(agent.id);
        continue;
      }

      // Sala de Desenvolvimento do projeto
      const roomKey = `room:${agent.projectId}`;
      agent.roomId = roomKey;
      let room = roomMap.get(roomKey);
      if (!room) {
        room = {
          id: roomKey,
          name: agent.projectName || 'Desenvolvimento',
          kind: 'dev',
          projectId: agent.projectId,
          lit: false,
          agentIds: [],
          activeCount: 0,
          attentionCount: 0,
          contextHealth: 'green',
          lastActivityAt: agent.lastActivityAt,
        };
        roomMap.set(roomKey, room);
      }
      room.agentIds.push(agent.id);
      if (isWorking || agent.needsAttention) {
        room.lit = true;
        room.activeCount += 1;
      }
      if (agent.needsAttention) room.attentionCount += 1;
      room.lastActivityAt = Math.max(room.lastActivityAt, agent.lastActivityAt);
      if (agent.contextHealth === 'red') room.contextHealth = 'red';
      else if (agent.contextHealth === 'yellow' && room.contextHealth === 'green') room.contextHealth = 'yellow';
    }

    const devRooms = Array.from(roomMap.values())
      .filter((r) => r.activeCount > 0 || now - r.lastActivityAt < STALE_ROOM_MS)
      .sort((a, b) => b.activeCount - a.activeCount || b.lastActivityAt - a.lastActivityAt);

    for (const r of devRooms) {
      if (r.contextHealth === 'red' || r.contextHealth === 'yellow') roomsNeedingCompact += 1;
    }

    // Você está sempre presente na Sala de Reunião quando ela está acesa (ou na sala escolhida)
    const effectiveUserRoom = meeting.lit ? 'room:meeting' : this.userRoomId;
    if (effectiveUserRoom === 'room:meeting') meeting.lit = true;

    const rooms: RoomState[] = [lobby, meeting, qaRoom, lounge, ...devRooms];

    this.efficiency.activeAgents = activeAgents;
    this.efficiency.subagentsCount = visibleAgents.filter((a) => a.role === 'subagent').length;
    this.efficiency.activeShells = visibleAgents.filter((a) => Boolean(a.activeCommand) || a.status === 'running_command' || a.status === 'testing').length;
    this.efficiency.waitingAgents = waitingAgents;
    this.efficiency.devRoomsCount = devRooms.length;
    this.efficiency.roomsNeedingCompact = roomsNeedingCompact;

    const b5 = Math.max(100_000, this.settings.budget5hTokens || 10_000_000);
    const b7 = Math.max(500_000, this.settings.budget7dTokens || 50_000_000);
    const used5h = this.efficiency.realUsage.last5h.input + this.efficiency.realUsage.last5h.output;
    const used7d = this.efficiency.realUsage.last7d.input + this.efficiency.realUsage.last7d.output;
    this.efficiency.budget5hTokens = b5;
    this.efficiency.budget7dTokens = b7;
    this.efficiency.pct5h = Math.min(100, Math.round((used5h / b5) * 100));
    this.efficiency.pct7d = Math.min(100, Math.round((used7d / b7) * 100));

    return {
      version: this.version,
      updatedAt: now,
      demoMode: this.demoMode,
      userPresence: {
        name: this.settings.userDisplayName || 'Você',
        roomId: effectiveUserRoom,
      },
      rooms,
      agents: visibleAgents.sort((a, b) => b.lastActivityAt - a.lastActivityAt),
      allProjects: Array.from(projectCatalog.entries()).map(([id, name]) => ({
        id,
        name,
        hidden: hiddenSet.has(id),
      })),
      recentEvents: this.recentEvents.slice(-80).reverse(),
      efficiency: { ...this.efficiency },
      settings: {
        lanEnabled: this.settings.lanEnabled,
        port: this.settings.port,
        lanUrls: this.lanUrls,
        externalUrl: this.settings.externalUrl || '',
        userDisplayName: this.settings.userDisplayName || 'Você',
        hiddenProjects: this.settings.hiddenProjects || [],
        ...(includePin ? { lanPin: this.settings.lanPin } : {}),
        soundAlerts: this.settings.soundAlerts,
        warnLargeOutputBytes: this.settings.warnLargeOutputBytes,
        budget5hTokens: this.settings.budget5hTokens || 10_000_000,
        budget7dTokens: this.settings.budget7dTokens || 50_000_000,
      },
      capabilities: {
        conversationServiceAvailable: this.conversationServiceAvailable,
      },
    };
  }
}
