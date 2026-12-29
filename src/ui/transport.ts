import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import type { CreateRoomRequest, OfficeSnapshot } from '../shared/types.js';

export type TransportMode = 'mcp-app' | 'web';

export interface SettingsPatch {
  lanEnabled?: boolean;
  soundAlerts?: boolean;
  externalUrl?: string;
  userDisplayName?: string;
  hiddenProjects?: string[];
  warnLargeOutputBytes?: number;
  budget5hTokens?: number;
  budget7dTokens?: number;
}

export interface OfficeTransport {
  mode: TransportMode;
  canSendMessage: boolean;
  canOpenFile: boolean;
  connect(handlers: {
    onSnapshot: (snap: OfficeSnapshot) => void;
    onConnectionChange: (online: boolean) => void;
    onPinRequired: () => void;
  }): Promise<void>;
  createRoom(req: CreateRoomRequest): Promise<{ ok: boolean; error?: string; conversationId?: string }>;
  updateConversation(
    id: string,
    patch: { title?: string; archived?: boolean; pinned?: boolean; starred?: boolean },
  ): Promise<{ ok: boolean; error?: string }>;
  renameAgent(agentId: string, customName: string): Promise<void>;
  moveUser(roomId: string): Promise<void>;
  toggleDemo(enable?: boolean): Promise<void>;
  updateSettings(patch: SettingsPatch): Promise<void>;
  sendMessageToActiveChat(text: string): Promise<boolean>;
  openFileInAuxPane(filePath: string): Promise<boolean>;
  submitPin(pin: string): Promise<boolean>;
}

function isInIframe(): boolean {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

export function createTransport(): OfficeTransport {
  return isInIframe() ? new McpAppTransport() : new WebSseTransport();
}

class McpAppTransport implements OfficeTransport {
  public readonly mode: TransportMode = 'mcp-app';
  public canSendMessage = false;
  public canOpenFile = true;

  private app = new App({ name: 'Agent Office', version: '2.0.0' }, {});
  private pollTimer: number | null = null;
  private onSnapshotCb: ((s: OfficeSnapshot) => void) | null = null;
  private onConnCb: ((online: boolean) => void) | null = null;

  public async connect(handlers: {
    onSnapshot: (snap: OfficeSnapshot) => void;
    onConnectionChange: (online: boolean) => void;
    onPinRequired: () => void;
  }): Promise<void> {
    this.onSnapshotCb = handlers.onSnapshot;
    this.onConnCb = handlers.onConnectionChange;

    this.app.ontoolresult = (result) => {
      const sc = result?.structuredContent as unknown as OfficeSnapshot | undefined;
      if (sc && Array.isArray(sc.rooms)) handlers.onSnapshot(sc);
    };

    this.app.onhostcontextchanged = (ctx) => {
      if (ctx?.theme) {
        applyDocumentTheme(ctx.theme);
        document.documentElement.setAttribute('data-theme', ctx.theme);
      }
      if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    };

    await this.app.connect();
    const ctx = this.app.getHostContext();
    if (ctx?.theme) {
      applyDocumentTheme(ctx.theme);
      document.documentElement.setAttribute('data-theme', ctx.theme);
    }
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

    const caps = this.app.getHostCapabilities() as Record<string, unknown> | undefined;
    this.canSendMessage = Boolean(caps?.message);
    handlers.onConnectionChange(true);

    await this.refresh();
    this.pollTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void this.refresh();
    }, 1500);
  }

  private async refresh(): Promise<void> {
    try {
      const res = await this.app.callServerTool({ name: 'office_get_snapshot', arguments: {} });
      const sc = res?.structuredContent as unknown as OfficeSnapshot | undefined;
      if (sc && Array.isArray(sc.rooms)) {
        this.onSnapshotCb?.(sc);
        this.onConnCb?.(true);
      }
    } catch {
      this.onConnCb?.(false);
    }
  }

  public async createRoom(req: CreateRoomRequest): Promise<{ ok: boolean; error?: string; conversationId?: string }> {
    const res = await this.app.callServerTool({
      name: 'office_create_room',
      arguments: req as unknown as Record<string, unknown>,
    });
    const sc = res?.structuredContent as { ok?: boolean; error?: string; conversationId?: string } | undefined;
    await this.refresh();
    return { ok: Boolean(sc?.ok), error: sc?.error, conversationId: sc?.conversationId };
  }

  public async updateConversation(
    conversationId: string,
    patch: { title?: string; archived?: boolean; pinned?: boolean; starred?: boolean },
  ): Promise<{ ok: boolean; error?: string }> {
    const res = await this.app.callServerTool({
      name: 'office_update_conversation',
      arguments: { conversationId, ...patch },
    });
    const sc = res?.structuredContent as { ok?: boolean; error?: string } | undefined;
    await this.refresh();
    return { ok: Boolean(sc?.ok), error: sc?.error };
  }

  public async renameAgent(agentId: string, customName: string): Promise<void> {
    await this.app.callServerTool({ name: 'office_rename_agent', arguments: { agentId, customName } });
    await this.refresh();
  }

  public async moveUser(roomId: string): Promise<void> {
    await this.app.callServerTool({ name: 'office_move_user', arguments: { roomId } });
    await this.refresh();
  }

  public async toggleDemo(enable?: boolean): Promise<void> {
    await this.app.callServerTool({ name: 'office_toggle_demo', arguments: enable === undefined ? {} : { enable } });
    await this.refresh();
  }

  public async updateSettings(patch: SettingsPatch): Promise<void> {
    await this.app.callServerTool({ name: 'office_update_settings', arguments: patch as unknown as Record<string, unknown> });
    await this.refresh();
  }

  public async sendMessageToActiveChat(text: string): Promise<boolean> {
    if (!this.canSendMessage) return false;
    try {
      await this.app.sendMessage({ role: 'user', content: [{ type: 'text', text }] });
      return true;
    } catch {
      return false;
    }
  }

  public async openFileInAuxPane(filePath: string): Promise<boolean> {
    try {
      const uri = filePath.startsWith('file://') ? filePath : `file://${filePath}`;
      const res = await (this.app as unknown as {
        request: (req: unknown) => Promise<{ isError?: boolean }>;
      }).request({
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri },
      });
      return !res?.isError;
    } catch {
      return false;
    }
  }

  public async submitPin(): Promise<boolean> {
    return true;
  }
}

class WebSseTransport implements OfficeTransport {
  public readonly mode: TransportMode = 'web';
  public canSendMessage = false;
  public canOpenFile = false;

  private pin = '';
  private sse: EventSource | null = null;
  private handlers?: {
    onSnapshot: (snap: OfficeSnapshot) => void;
    onConnectionChange: (online: boolean) => void;
    onPinRequired: () => void;
  };

  public async connect(handlers: {
    onSnapshot: (snap: OfficeSnapshot) => void;
    onConnectionChange: (online: boolean) => void;
    onPinRequired: () => void;
  }): Promise<void> {
    this.handlers = handlers;
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
    const urlPin = new URLSearchParams(window.location.search).get('pin');
    if (urlPin) this.pin = urlPin.toUpperCase();
    const ok = await this.fetchInitial();
    if (ok) this.openSse();
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.pin) h['x-office-pin'] = this.pin;
    return h;
  }

  private async fetchInitial(): Promise<boolean> {
    try {
      const res = await fetch('/api/snapshot', { headers: this.headers() });
      if (res.status === 401) {
        this.handlers?.onPinRequired();
        return false;
      }
      if (!res.ok) {
        this.handlers?.onConnectionChange(false);
        return false;
      }
      const snap = (await res.json()) as OfficeSnapshot;
      this.handlers?.onSnapshot(snap);
      this.handlers?.onConnectionChange(true);
      return true;
    } catch {
      this.handlers?.onConnectionChange(false);
      return false;
    }
  }

  private openSse(): void {
    if (this.sse) this.sse.close();
    const qs = this.pin ? `?pin=${encodeURIComponent(this.pin)}` : '';
    const es = new EventSource(`/api/events${qs}`);
    this.sse = es;
    es.onmessage = (ev) => {
      try {
        const snap = JSON.parse(ev.data) as OfficeSnapshot;
        this.handlers?.onSnapshot(snap);
        this.handlers?.onConnectionChange(true);
      } catch {
        // ignore
      }
    };
    es.onerror = () => this.handlers?.onConnectionChange(false);
  }

  public async submitPin(pin: string): Promise<boolean> {
    this.pin = pin.trim().toUpperCase();
    const ok = await this.fetchInitial();
    if (ok) this.openSse();
    return ok;
  }

  public async createRoom(req: CreateRoomRequest): Promise<{ ok: boolean; error?: string; conversationId?: string }> {
    const res = await fetch('/api/rooms', { method: 'POST', headers: this.headers(), body: JSON.stringify(req) });
    return (await res.json()) as { ok: boolean; error?: string; conversationId?: string };
  }

  public async updateConversation(
    id: string,
    patch: { title?: string; archived?: boolean; pinned?: boolean; starred?: boolean },
  ): Promise<{ ok: boolean; error?: string }> {
    const res = await fetch(`/api/conversations/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: this.headers(),
      body: JSON.stringify(patch),
    });
    return (await res.json()) as { ok: boolean; error?: string };
  }

  public async renameAgent(agentId: string, customName: string): Promise<void> {
    await fetch(`/api/agents/${encodeURIComponent(agentId)}/nickname`, {
      method: 'PATCH',
      headers: this.headers(),
      body: JSON.stringify({ customName }),
    });
  }

  public async moveUser(roomId: string): Promise<void> {
    await fetch('/api/user/room', {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ roomId }),
    });
  }

  public async toggleDemo(enable?: boolean): Promise<void> {
    await fetch('/api/demo', {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(enable === undefined ? {} : { enable }),
    });
  }

  public async updateSettings(patch: SettingsPatch): Promise<void> {
    await fetch('/api/settings', { method: 'PATCH', headers: this.headers(), body: JSON.stringify(patch) });
  }

  public async sendMessageToActiveChat(): Promise<boolean> {
    return false;
  }

  public async openFileInAuxPane(): Promise<boolean> {
    return false;
  }
}
