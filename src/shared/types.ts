export type AgentRole = 'supervisor' | 'agent' | 'subagent';

export type AgentStatus =
  | 'idle'
  | 'thinking'
  | 'coding'
  | 'reading'
  | 'testing'
  | 'running_command'
  | 'waiting_user'
  | 'delegating'
  | 'delivering'
  | 'done'
  | 'error';

export type RoomKind = 'dev' | 'meeting' | 'qa' | 'research' | 'lobby' | 'lounge';

export type ModelTier = 'flash_lite' | 'flash' | 'pro' | 'unknown';

export type ContextHealth = 'green' | 'yellow' | 'red';

export interface ActiveCommand {
  id: string;
  summary: string;
  commandLine?: string;
  startedAt: number;
}

export interface TimelineEvent {
  id: string;
  ts: number;
  conversationId: string;
  eventType:
    | 'SessionStart'
    | 'PreInvocation'
    | 'PostInvocation'
    | 'PreToolUse'
    | 'PostToolUse'
    | 'Stop'
    | 'Sync'
    | 'Alert';
  toolName?: string;
  summary: string;
  filePath?: string;
  isError?: boolean;
  bytesDelta?: number;
}

export interface AgentNode {
  id: string;
  name: string;
  customName?: string;
  role: AgentRole;
  specialty?: string;
  projectId: string;
  projectName: string;
  roomId: string;
  parentId?: string;
  rootId?: string;
  status: AgentStatus;
  modelTier: ModelTier;
  modelName?: string;
  currentAction: string;
  currentTool?: string;
  activeCommand?: ActiveCommand;
  startedAt: number;
  lastActivityAt: number;
  invocations: number;
  toolCalls: number;
  realLastInputTokens: number;
  realTotalInputTokens: number;
  realTotalOutputTokens: number;
  realCacheReadTokens: number;
  estimatedContextChars: number;
  estimatedContextTokens: number;
  contextHealth: ContextHealth;
  consecutiveFailures: number;
  loopAlert: boolean;
  readOnlyStreak: number;
  delegationHint: boolean;
  needsAttention: boolean;
  attentionReason?: string;
  touchedFiles: string[];
  pinned?: boolean;
  starred?: boolean;
  archived?: boolean;
  isDemo?: boolean;
}

export interface RoomState {
  id: string;
  name: string;
  kind: RoomKind;
  projectId?: string;
  lit: boolean;
  agentIds: string[];
  activeCount: number;
  attentionCount: number;
  contextHealth: ContextHealth;
  lastActivityAt: number;
}

export interface TokenWindowStats {
  input: number;
  output: number;
  cacheRead: number;
  turns: number;
}

export interface DailyTokenPoint {
  dateKey: string; // YYYY-MM-DD
  label: string; // DD/MM
  input: number;
  output: number;
  cacheRead: number;
  turns: number;
}

export interface TopTokenChat {
  conversationId: string;
  name: string;
  model?: string;
  input: number;
  output: number;
  cacheRead: number;
  turns: number;
}

export interface EfficiencySummary {
  dateKey: string;
  hasRealTokenData: boolean;
  realUsage: {
    last5h: TokenWindowStats;
    today: TokenWindowStats;
    last7d: TokenWindowStats;
    daily7d: DailyTokenPoint[];
    topChats: TopTokenChat[];
  };
  invocationsByTier: Record<ModelTier, number>;
  totalInvocations: number;
  totalToolCalls: number;
  estimatedTokensToday: number;
  loopsDetected: number;
  roomsNeedingCompact: number;
  largeOutputsFlagged: number;
  activeAgents: number;
  subagentsCount: number;
  activeShells: number;
  waitingAgents: number;
  devRoomsCount: number;
  budget5hTokens: number;
  budget7dTokens: number;
  pct5h: number;
  pct7d: number;
}

export interface OfficeSettings {
  lanEnabled: boolean;
  port: number;
  lanPin: string;
  externalUrl: string;
  userDisplayName: string;
  hiddenProjects: string[];
  soundAlerts: boolean;
  warnLargeOutputBytes: number;
  compactYellowTurns: number;
  compactRedTurns: number;
  budget5hTokens: number;
  budget7dTokens: number;
}

export interface OfficeSnapshot {
  version: number;
  updatedAt: number;
  demoMode: boolean;
  userPresence: {
    name: string;
    roomId: string;
  };
  rooms: RoomState[];
  agents: AgentNode[];
  allProjects: Array<{ id: string; name: string; hidden: boolean }>;
  recentEvents: TimelineEvent[];
  efficiency: EfficiencySummary;
  settings: {
    lanEnabled: boolean;
    port: number;
    lanUrls: string[];
    externalUrl: string;
    userDisplayName: string;
    hiddenProjects: string[];
    lanPin?: string;
    soundAlerts: boolean;
    warnLargeOutputBytes: number;
    budget5hTokens: number;
    budget7dTokens: number;
  };
  capabilities: {
    conversationServiceAvailable: boolean;
  };
}

export interface CreateRoomRequest {
  title?: string;
  projectId?: string;
  demandProfile: 'padrao' | 'economico' | 'desenvolvimento' | 'arquitetura';
  prompt?: string;
  tags?: string[];
}
