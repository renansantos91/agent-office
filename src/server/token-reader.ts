import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { DailyTokenPoint, TopTokenChat } from '../shared/types.js';

export interface ConversationTokenStats {
  conversationId: string;
  model?: string;
  lastInputTokens: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  turns: number;
  lastTurnAt: number;
}

export interface GlobalTokenUsage {
  hasRealData: boolean;
  last5h: { input: number; output: number; cacheRead: number; turns: number };
  today: { input: number; output: number; cacheRead: number; turns: number };
  last7d: { input: number; output: number; cacheRead: number; turns: number };
  daily7d: DailyTokenPoint[];
  topChats: TopTokenChat[];
  byConversation: Map<string, ConversationTokenStats>;
}

interface CachedFile {
  mtimeMs: number;
  size: number;
  entries: Array<{
    ts: number;
    model?: string;
    input: number;
    output: number;
    cacheRead: number;
  }>;
}

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;

function dateKeyFromMs(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function buildLast7DaysBuckets(): Map<string, DailyTokenPoint> {
  const map = new Map<string, DailyTokenPoint>();
  const now = new Date();
  for (let i = 6; i >= 0; i--) {
    const d = new Date(now);
    d.setDate(now.getDate() - i);
    const key = dateKeyFromMs(d.getTime());
    const label = `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`;
    map.set(key, { dateKey: key, label, input: 0, output: 0, cacheRead: 0, turns: 0 });
  }
  return map;
}

export class RealTokenReader {
  private readonly brainDir: string;
  private cache = new Map<string, CachedFile>();

  constructor(brainDir?: string) {
    this.brainDir = brainDir || path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
  }

  private parseTranscriptFile(filePath: string): CachedFile | null {
    try {
      const stat = fs.statSync(filePath);
      const prev = this.cache.get(filePath);
      if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) {
        return prev;
      }
      if (Date.now() - stat.mtimeMs > SEVEN_DAYS_MS) return null;

      const raw = fs.readFileSync(filePath, 'utf8');
      const entries: CachedFile['entries'] = [];
      for (const line of raw.split('\n')) {
        if (!line.includes('"input_tokens"') && !line.includes('"output_tokens"')) continue;
        try {
          const obj = JSON.parse(line) as {
            created_at?: string;
            model?: string;
            input_tokens?: number;
            output_tokens?: number;
            cache_read_tokens?: number;
          };
          const input = Number(obj.input_tokens || 0);
          const output = Number(obj.output_tokens || 0);
          const cacheRead = Number(obj.cache_read_tokens || 0);
          if (input === 0 && output === 0 && cacheRead === 0) continue;
          const ts = obj.created_at ? Date.parse(obj.created_at) : stat.mtimeMs;
          entries.push({
            ts: Number.isFinite(ts) ? ts : stat.mtimeMs,
            model: typeof obj.model === 'string' ? obj.model : undefined,
            input,
            output,
            cacheRead,
          });
        } catch {
          // ignore
        }
      }

      const next: CachedFile = { mtimeMs: stat.mtimeMs, size: stat.size, entries };
      this.cache.set(filePath, next);
      return next;
    } catch {
      return null;
    }
  }

  public collect(nameLookup?: (convId: string) => string | undefined): GlobalTokenUsage {
    const now = Date.now();
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const todayMs = startOfToday.getTime();
    const fiveHoursAgo = now - FIVE_HOURS_MS;
    const sevenDaysAgo = now - SEVEN_DAYS_MS;

    const buckets = buildLast7DaysBuckets();

    const usage: GlobalTokenUsage = {
      hasRealData: false,
      last5h: { input: 0, output: 0, cacheRead: 0, turns: 0 },
      today: { input: 0, output: 0, cacheRead: 0, turns: 0 },
      last7d: { input: 0, output: 0, cacheRead: 0, turns: 0 },
      daily7d: [],
      topChats: [],
      byConversation: new Map(),
    };

    try {
      if (!fs.existsSync(this.brainDir)) {
        usage.daily7d = Array.from(buckets.values());
        return usage;
      }
      const dirs = fs.readdirSync(this.brainDir, { withFileTypes: true });
      for (const d of dirs) {
        if (!d.isDirectory()) continue;
        const convId = d.name;
        const tPath = path.join(this.brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
        const parsed = this.parseTranscriptFile(tPath);
        if (!parsed || parsed.entries.length === 0) continue;

        usage.hasRealData = true;
        const convStats: ConversationTokenStats = {
          conversationId: convId,
          lastInputTokens: 0,
          totalInputTokens: 0,
          totalOutputTokens: 0,
          totalCacheReadTokens: 0,
          turns: 0,
          lastTurnAt: 0,
        };

        for (const e of parsed.entries) {
          convStats.turns += 1;
          convStats.totalInputTokens += e.input;
          convStats.totalOutputTokens += e.output;
          convStats.totalCacheReadTokens += e.cacheRead;
          if (e.ts >= convStats.lastTurnAt) {
            convStats.lastTurnAt = e.ts;
            convStats.lastInputTokens = e.input;
            if (e.model) convStats.model = e.model;
          }

          const dk = dateKeyFromMs(e.ts);
          const b = buckets.get(dk);
          if (b) {
            b.input += e.input;
            b.output += e.output;
            b.cacheRead += e.cacheRead;
            b.turns += 1;
          }

          if (e.ts >= sevenDaysAgo) {
            usage.last7d.input += e.input;
            usage.last7d.output += e.output;
            usage.last7d.cacheRead += e.cacheRead;
            usage.last7d.turns += 1;
          }
          if (e.ts >= todayMs) {
            usage.today.input += e.input;
            usage.today.output += e.output;
            usage.today.cacheRead += e.cacheRead;
            usage.today.turns += 1;
          }
          if (e.ts >= fiveHoursAgo) {
            usage.last5h.input += e.input;
            usage.last5h.output += e.output;
            usage.last5h.cacheRead += e.cacheRead;
            usage.last5h.turns += 1;
          }
        }

        usage.byConversation.set(convId, convStats);
      }
    } catch {
      // ignore
    }

    usage.daily7d = Array.from(buckets.values());
    usage.topChats = Array.from(usage.byConversation.values())
      .sort((a, b) => b.totalInputTokens + b.totalOutputTokens - (a.totalInputTokens + a.totalOutputTokens))
      .slice(0, 8)
      .map((c) => ({
        conversationId: c.conversationId,
        name: nameLookup?.(c.conversationId) || `Chat ${c.conversationId.slice(0, 8)}`,
        model: c.model,
        input: c.totalInputTokens,
        output: c.totalOutputTokens,
        cacheRead: c.totalCacheReadTokens,
        turns: c.turns,
      }));

    return usage;
  }
}
