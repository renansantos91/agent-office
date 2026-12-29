import type { CreateRoomRequest } from '../shared/types.js';
import type { SyncedConversation } from './state-store.js';

interface RawConversation {
  id?: string;
  metadata?: {
    createTime?: string;
    projectId?: string;
    parentConversationId?: string;
    rootConversationId?: string;
    tags?: string[];
  };
  annotations?: {
    title?: string;
    tags?: string[];
    archived?: boolean;
    pinned?: boolean;
    starred?: boolean;
  };
  state?: {
    summary?: string;
    runState?: string;
    updateTime?: string;
  };
}

const DEMAND_TO_MODEL: Record<Exclude<CreateRoomRequest['demandProfile'], 'padrao'>, string> = {
  economico: 'flash_lite',
  desenvolvimento: 'flash',
  arquitetura: 'pro',
};

export class AntigravityApiClient {
  private readonly lsAddress?: string;
  private readonly csrfToken?: string;

  constructor() {
    this.lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS;
    this.csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  }

  public isConfigured(): boolean {
    return Boolean(this.lsAddress && this.csrfToken);
  }

  private async rpc<T>(method: string, body: Record<string, unknown>): Promise<T | null> {
    if (!this.lsAddress || !this.csrfToken) return null;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3500);
      const res = await fetch(`http://${this.lsAddress}/product.v1.ConversationService/${method}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': this.csrfToken,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      clearTimeout(timeout);
      if (!res.ok) return null;
      return (await res.json()) as T;
    } catch {
      return null;
    }
  }

  public async listConversations(pageSize = 30): Promise<SyncedConversation[] | null> {
    const data = await this.rpc<{ conversations?: RawConversation[] }>('ListConversations', {
      pageSize,
      includeArchived: false,
    });
    if (!data || !Array.isArray(data.conversations)) return null;

    return data.conversations
      .filter((c): c is RawConversation & { id: string } => typeof c.id === 'string' && c.id.length > 0)
      .map((c) => {
        const title = c.annotations?.title || c.state?.summary || `Chat ${c.id.slice(0, 6)}`;
        const updatedAt = c.state?.updateTime ? Date.parse(c.state.updateTime) : Date.now();
        const createdAt = c.metadata?.createTime ? Date.parse(c.metadata.createTime) : updatedAt;
        return {
          id: c.id,
          title,
          projectId: c.metadata?.projectId || 'default',
          parentConversationId: c.metadata?.parentConversationId || undefined,
          rootConversationId: c.metadata?.rootConversationId || undefined,
          runState: c.state?.runState,
          updatedAt: Number.isFinite(updatedAt) ? updatedAt : Date.now(),
          createdAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
          pinned: c.annotations?.pinned,
          starred: c.annotations?.starred,
          archived: c.annotations?.archived,
          tags: c.annotations?.tags ?? c.metadata?.tags,
        };
      });
  }

  public async createConversation(req: CreateRoomRequest): Promise<{ ok: boolean; conversationId?: string; model?: string; error?: string }> {
    if (!this.isConfigured()) {
      return { ok: false, error: 'ConversationService indisponível nesta execução (abra pelo Antigravity).' };
    }
    const model = req.demandProfile === 'padrao' ? undefined : DEMAND_TO_MODEL[req.demandProfile];
    const payload: Record<string, unknown> = {
      tags: req.tags?.length ? req.tags : [`perfil:${req.demandProfile}`],
    };
    if (model) payload.model = model;
    if (req.title?.trim()) payload.title = req.title.trim();
    if (req.projectId?.trim() && req.projectId !== 'default') payload.projectId = req.projectId.trim();
    else if (process.env.ANTIGRAVITY_PROJECT_ID) payload.projectId = process.env.ANTIGRAVITY_PROJECT_ID;
    if (req.prompt?.trim()) payload.prompt = [{ text: req.prompt.trim() }];

    const res = await this.rpc<{ conversation?: RawConversation }>('CreateConversation', payload);
    if (!res?.conversation?.id) {
      return { ok: false, error: 'Não foi possível criar a conversa via ConversationService.' };
    }
    return { ok: true, conversationId: res.conversation.id, model };
  }

  public async updateConversation(
    conversationId: string,
    annotations: { title?: string; archived?: boolean; pinned?: boolean; starred?: boolean },
  ): Promise<{ ok: boolean; error?: string }> {
    if (!this.isConfigured()) {
      return { ok: false, error: 'ConversationService indisponível.' };
    }
    const res = await this.rpc<{ conversation?: RawConversation }>('UpdateConversation', {
      conversationId,
      annotations,
    });
    return res ? { ok: true } : { ok: false, error: 'Falha ao atualizar conversa.' };
  }
}
