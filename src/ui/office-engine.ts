import type { AgentNode, OfficeSnapshot, RoomState } from '../shared/types.js';

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface RoomLayout {
  room: RoomState;
  rect: Rect;
}

type IdleActivity = 'coffee' | 'sofa' | 'arcade' | 'chat' | 'pingpong';

interface AgentVisual {
  id: string;
  x: number;
  y: number;
  tx: number;
  ty: number;
  node: AgentNode;
  idleActivity: IdleActivity;
  nextIdleSwitchAt: number;
}

const SHIRT_PALETTE = ['#3b82f6', '#ec4899', '#10b981', '#f97316', '#8b5cf6', '#06b6d4', '#eab308'];
const SKIN_TONES = ['#f5d0b5', '#e8b490', '#d49a73', '#f2c6a0', '#a96b45'];
const HAIR_COLORS = ['#1e293b', '#451a03', '#b45309', '#334155', '#7c2d12', '#d1d5db'];
const IDLE_ACTIVITIES: IdleActivity[] = ['coffee', 'sofa', 'arcade', 'chat', 'pingpong'];

const IDLE_LABELS: Record<IdleActivity, string> = {
  coffee: '☕ Pegando café',
  sofa: '😌 Descansando',
  arcade: '🎮 Jogando',
  chat: '💬 Batendo papo',
  pingpong: '🏓 Ping-pong',
};

const HEALTH_COLOR = {
  green: '#22c55e',
  yellow: '#f59e0b',
  red: '#ef4444',
};

function hashCode(str: string): number {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0;
  return Math.abs(h);
}

function displayName(a: AgentNode): string {
  return a.customName || a.specialty || a.name;
}

function actionIcon(a: AgentNode): string {
  if (a.status === 'delivering') return '📦 ';
  if (a.status === 'testing') return '🧪 ';
  if (a.status === 'coding') return '💻 ';
  if (a.status === 'reading') return '🔍 ';
  if (a.status === 'running_command') return '⚙️ ';
  if (a.status === 'waiting_user') return '✋ ';
  if (a.status === 'delegating') return '🧭 ';
  if (a.status === 'error') return '⚠️ ';
  return '💭 ';
}

export class OfficeCanvasEngine {
  private ctx: CanvasRenderingContext2D;
  private snapshot: OfficeSnapshot | null = null;
  private roomLayouts: RoomLayout[] = [];
  private visuals = new Map<string, AgentVisual>();
  private userPos = { x: 260, y: 120, tx: 260, ty: 120 };
  private selectedAgentId: string | null = null;
  private selectedRoomId: string | null = null;

  private camX = 24;
  private camY = 24;
  private zoom = 1.1;
  private userAdjustedCamera = false;
  private dragging = false;
  private dragStartX = 0;
  private dragStartY = 0;
  private dragMoved = false;

  private rafId: number | null = null;
  private lastFrameTs = 0;
  private pulsePhase = 0;
  private carX = -120;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly callbacks: {
      onSelectAgent: (agent: AgentNode) => void;
      onSelectRoom: (room: RoomState) => void;
    },
  ) {
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('Canvas 2D indisponível');
    this.ctx = ctx;

    this.bindEvents();
    this.resize();
    this.startLoop();
  }

  public setSnapshot(snap: OfficeSnapshot): void {
    this.snapshot = snap;
    this.recomputeLayout();
    if (!this.userAdjustedCamera) this.fitToScreen();
    this.requestRedraw();
  }

  public setSelection(agentId: string | null, roomId: string | null): void {
    this.selectedAgentId = agentId;
    this.selectedRoomId = roomId;
    this.requestRedraw();
  }

  public zoomBy(factor: number): void {
    this.userAdjustedCamera = true;
    this.zoom = Math.max(0.45, Math.min(2.4, this.zoom * factor));
    this.requestRedraw();
  }

  public resetView(): void {
    this.userAdjustedCamera = false;
    this.fitToScreen();
    this.requestRedraw();
  }

  private fitToScreen(): void {
    if (this.roomLayouts.length === 0) return;
    const vw = this.canvas.clientWidth;
    const vh = this.canvas.clientHeight;
    if (vw < 50 || vh < 50) return;

    let maxX = 0;
    let maxY = 0;
    for (const rl of this.roomLayouts) {
      maxX = Math.max(maxX, rl.rect.x + rl.rect.w);
      maxY = Math.max(maxY, rl.rect.y + rl.rect.h);
    }

    const leftInset = vw > 820 ? 286 : 16;
    const availW = Math.max(200, vw - leftInset - 28);
    const availH = Math.max(200, vh - 80);
    const scaleX = availW / Math.max(1, maxX + 80);
    const scaleY = availH / Math.max(1, maxY + 120);
    this.zoom = Math.max(0.55, Math.min(1.42, Math.min(scaleX, scaleY)));
    this.camX = Math.round(leftInset + (availW - maxX * this.zoom) / 2);
    this.camY = Math.max(18, Math.round((availH - maxY * this.zoom) / 2));
  }

  private resize(): void {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = this.canvas.getBoundingClientRect();
    this.canvas.width = Math.max(1, Math.floor(rect.width * dpr));
    this.canvas.height = Math.max(1, Math.floor(rect.height * dpr));
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (!this.userAdjustedCamera) this.fitToScreen();
    this.requestRedraw();
  }

  private bindEvents(): void {
    window.addEventListener('resize', () => this.resize());
    if (typeof ResizeObserver !== 'undefined' && this.canvas.parentElement) {
      const ro = new ResizeObserver(() => this.resize());
      ro.observe(this.canvas.parentElement);
    }
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this.requestRedraw();
    });

    this.canvas.addEventListener('pointerdown', (e) => {
      this.dragging = true;
      this.dragMoved = false;
      this.dragStartX = e.clientX;
      this.dragStartY = e.clientY;
      this.canvas.setPointerCapture(e.pointerId);
    });

    this.canvas.addEventListener('pointermove', (e) => {
      if (!this.dragging) return;
      const dx = e.clientX - this.dragStartX;
      const dy = e.clientY - this.dragStartY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
        this.dragMoved = true;
        this.userAdjustedCamera = true;
      }
      this.camX += dx;
      this.camY += dy;
      this.dragStartX = e.clientX;
      this.dragStartY = e.clientY;
      this.requestRedraw();
    });

    this.canvas.addEventListener('pointerup', (e) => {
      this.dragging = false;
      if (!this.dragMoved) {
        const rect = this.canvas.getBoundingClientRect();
        const wx = (e.clientX - rect.left - this.camX) / this.zoom;
        const wy = (e.clientY - rect.top - this.camY) / this.zoom;
        this.handleClick(wx, wy);
      }
    });

    this.canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        this.zoomBy(e.deltaY < 0 ? 1.1 : 0.91);
      },
      { passive: false },
    );
  }

  private handleClick(wx: number, wy: number): void {
    for (const v of this.visuals.values()) {
      if (Math.hypot(wx - v.x, wy - v.y) <= 28) {
        this.selectedAgentId = v.id;
        this.selectedRoomId = v.node.roomId;
        this.callbacks.onSelectAgent(v.node);
        this.requestRedraw();
        return;
      }
    }
    for (const rl of this.roomLayouts) {
      const r = rl.rect;
      if (wx >= r.x && wx <= r.x + r.w && wy >= r.y && wy <= r.y + r.h) {
        this.selectedRoomId = rl.room.id;
        this.selectedAgentId = null;
        this.callbacks.onSelectRoom(rl.room);
        this.requestRedraw();
        return;
      }
    }
  }

  private loungeSpot(rect: Rect, act: IdleActivity, idx: number): { x: number; y: number } {
    const offset = ((idx % 3) - 1) * 26;
    switch (act) {
      case 'coffee':
        return { x: rect.x + rect.w - 64 + offset * 0.35, y: rect.y + 104 };
      case 'sofa':
        return { x: rect.x + 84 + offset * 0.8, y: rect.y + 178 };
      case 'arcade':
        return { x: rect.x + 62 + offset * 0.35, y: rect.y + 106 };
      case 'pingpong':
        return { x: rect.x + rect.w - 78 + (idx % 2 === 0 ? -28 : 28), y: rect.y + 178 };
      case 'chat':
      default:
        return { x: rect.x + rect.w / 2 + offset, y: rect.y + 138 };
    }
  }

  private recomputeLayout(): void {
    if (!this.snapshot) return;
    const rooms = this.snapshot.rooms;
    const lobby = rooms.find((r) => r.kind === 'lobby');
    const meeting = rooms.find((r) => r.kind === 'meeting');
    const qa = rooms.find((r) => r.kind === 'qa');
    const lounge = rooms.find((r) => r.kind === 'lounge');
    const devRooms = rooms.filter((r) => r.kind === 'dev');

    const layouts: RoomLayout[] = [];
    const gap = 14;
    const topH = 250;

    let cursorX = 0;
    if (lobby) {
      layouts.push({ room: lobby, rect: { x: cursorX, y: 0, w: 185, h: topH } });
      cursorX += 185 + gap;
    }
    if (meeting) {
      layouts.push({ room: meeting, rect: { x: cursorX, y: 0, w: 400, h: topH } });
      cursorX += 400 + gap;
    }
    if (qa) {
      layouts.push({ room: qa, rect: { x: cursorX, y: 0, w: 245, h: topH } });
      cursorX += 245 + gap;
    }
    if (lounge) {
      layouts.push({ room: lounge, rect: { x: cursorX, y: 0, w: 300, h: topH } });
    }

    const cols = 3;
    const devW = 380;
    const devH = 248;
    const startY = topH + 56;

    devRooms.forEach((room, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      layouts.push({
        room,
        rect: {
          x: col * (devW + gap),
          y: startY + row * (devH + gap),
          w: devW,
          h: devH,
        },
      });
    });

    this.roomLayouts = layouts;

    const userRoomLayout =
      layouts.find((l) => l.room.id === this.snapshot?.userPresence.roomId) ||
      layouts.find((l) => l.room.kind === 'meeting') ||
      layouts[0];

    if (userRoomLayout) {
      const r = userRoomLayout.rect;
      if (userRoomLayout.room.kind === 'meeting') {
        this.userPos.tx = r.x + 68;
        this.userPos.ty = r.y + 150;
      } else {
        this.userPos.tx = r.x + r.w - 58;
        this.userPos.ty = r.y + r.h - 56;
      }
    }

    const now = Date.now();
    const seen = new Set<string>();
    const byRoom = new Map<string, AgentNode[]>();
    for (const a of this.snapshot.agents) {
      const list = byRoom.get(a.roomId) || [];
      list.push(a);
      byRoom.set(a.roomId, list);
    }

    const meetingSeats = [
      { dx: 200, dy: 96 },
      { dx: 334, dy: 150 },
      { dx: 200, dy: 202 },
      { dx: 300, dy: 96 },
      { dx: 300, dy: 202 },
      { dx: 118, dy: 202 },
    ];

    // Estações da ilha de desenvolvimento (2 em cima, 2 embaixo + cantinho descanso)
    const devSeats = [
      { dx: 96, dy: 108 },
      { dx: 186, dy: 108 },
      { dx: 96, dy: 186 },
      { dx: 186, dy: 186 },
      { dx: 305, dy: 138 },
      { dx: 305, dy: 196 },
    ];

    for (const rl of layouts) {
      const agentsInRoom = byRoom.get(rl.room.id) || [];
      agentsInRoom.forEach((agent, idx) => {
        seen.add(agent.id);
        const prev = this.visuals.get(agent.id);
        const hVal = hashCode(agent.id);
        const idleActivity = prev ? prev.idleActivity : IDLE_ACTIVITIES[hVal % IDLE_ACTIVITIES.length];
        const nextIdleSwitchAt = prev ? prev.nextIdleSwitchAt : now + 12_000 + (hVal % 10) * 1500;

        let tx = rl.rect.x + rl.rect.w / 2;
        let ty = rl.rect.y + 138;

        if (rl.room.kind === 'meeting') {
          const seat = meetingSeats[idx % meetingSeats.length];
          tx = rl.rect.x + seat.dx;
          ty = rl.rect.y + seat.dy;
        } else if (rl.room.kind === 'qa') {
          const col = idx % 2;
          const row = Math.floor(idx / 2);
          tx = rl.rect.x + 76 + col * 98;
          ty = rl.rect.y + 128 + row * 72;
        } else if (rl.room.kind === 'lounge') {
          const spot = this.loungeSpot(rl.rect, idleActivity, idx);
          tx = spot.x;
          ty = spot.y;
        } else {
          const seat = devSeats[idx % devSeats.length];
          tx = rl.rect.x + seat.dx;
          ty = rl.rect.y + seat.dy;
        }

        if (prev) {
          prev.tx = tx;
          prev.ty = ty;
          prev.node = agent;
        } else {
          this.visuals.set(agent.id, {
            id: agent.id,
            x: 92,
            y: 120,
            tx,
            ty,
            node: agent,
            idleActivity,
            nextIdleSwitchAt,
          });
        }
      });
    }

    for (const id of Array.from(this.visuals.keys())) {
      if (!seen.has(id)) this.visuals.delete(id);
    }
  }

  private tickLoungeLife(now: number): void {
    const loungeLayout = this.roomLayouts.find((r) => r.room.kind === 'lounge');
    if (!loungeLayout) return;
    let idx = 0;
    for (const v of this.visuals.values()) {
      if (v.node.roomId !== 'room:lounge') continue;
      if (now >= v.nextIdleSwitchAt) {
        const curIdx = IDLE_ACTIVITIES.indexOf(v.idleActivity);
        v.idleActivity = IDLE_ACTIVITIES[(curIdx + 1 + Math.floor(Math.random() * 2)) % IDLE_ACTIVITIES.length];
        v.nextIdleSwitchAt = now + 14_000 + Math.floor(Math.random() * 10_000);
        const spot = this.loungeSpot(loungeLayout.rect, v.idleActivity, idx);
        v.tx = spot.x;
        v.ty = spot.y;
      }
      idx++;
    }
  }

  private isAnimating(): boolean {
    if (Math.hypot(this.userPos.tx - this.userPos.x, this.userPos.ty - this.userPos.y) > 0.8) return true;
    for (const v of this.visuals.values()) {
      if (Math.hypot(v.tx - v.x, v.ty - v.y) > 0.8) return true;
    }
    return false;
  }

  private requestRedraw(): void {
    this.lastFrameTs = 0;
  }

  private startLoop(): void {
    const tick = (ts: number) => {
      this.rafId = window.requestAnimationFrame(tick);
      if (document.visibilityState !== 'visible') return;

      this.tickLoungeLife(Date.now());
      const moving = this.isAnimating();
      const hasAgents = Boolean(this.snapshot && this.snapshot.agents.length > 0);
      const minInterval = moving ? 42 : hasAgents ? 130 : 1500;
      if (this.lastFrameTs !== 0 && ts - this.lastFrameTs < minInterval) return;
      this.lastFrameTs = ts;
      this.pulsePhase = (this.pulsePhase + (moving ? 0.22 : 0.32)) % (Math.PI * 2);
      this.carX += moving ? 3.2 : 5.5;
      if (this.carX > 1550) this.carX = -220;

      const udx = this.userPos.tx - this.userPos.x;
      const udy = this.userPos.ty - this.userPos.y;
      if (Math.hypot(udx, udy) > 0.6) {
        this.userPos.x += udx * 0.16;
        this.userPos.y += udy * 0.16;
      } else {
        this.userPos.x = this.userPos.tx;
        this.userPos.y = this.userPos.ty;
      }

      for (const v of this.visuals.values()) {
        const dx = v.tx - v.x;
        const dy = v.ty - v.y;
        if (Math.hypot(dx, dy) > 0.6) {
          v.x += dx * 0.15;
          v.y += dy * 0.15;
        } else {
          v.x = v.tx;
          v.y = v.ty;
        }
      }

      this.draw();
    };
    this.rafId = window.requestAnimationFrame(tick);
  }

  public destroy(): void {
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
  }

  private draw(): void {
    const ctx = this.ctx;
    const hour = new Date().getHours();
    const isNight = hour >= 19 || hour < 6;
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;

    // Limpa 100% do buffer interno do canvas (evita qualquer rastro ao abrir/fechar drawer)
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = isNight ? '#162820' : '#3d7a4a';
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.restore();

    ctx.save();
    ctx.translate(this.camX, this.camY);
    ctx.scale(this.zoom, this.zoom);

    // Calcula limites do prédio
    let maxX = 1172;
    let maxY = 300;
    for (const rl of this.roomLayouts) {
      maxX = Math.max(maxX, rl.rect.x + rl.rect.w);
      maxY = Math.max(maxY, rl.rect.y + rl.rect.h);
    }

    // Calçada de tijolinho + estrada asfaltada com faixa amarela e carrinho
    const roadY = maxY + 44;
    ctx.fillStyle = isNight ? '#574a3e' : '#c9a686';
    ctx.fillRect(-260, maxY + 14, maxX + 600, 28);
    // Calçada de entrada esquerda
    ctx.fillRect(-52, 240, 40, roadY - 240);

    // Estrada asfaltada
    ctx.fillStyle = isNight ? '#1f2937' : '#374151';
    ctx.fillRect(-260, roadY, maxX + 600, 54);
    ctx.strokeStyle = isNight ? '#a16207' : '#facc15';
    ctx.lineWidth = 2.5;
    ctx.setLineDash([18, 16]);
    ctx.beginPath();
    ctx.moveTo(-260, roadY + 27);
    ctx.lineTo(maxX + 340, roadY + 27);
    ctx.stroke();
    ctx.setLineDash([]);

    // Carrinho simpático passando na rua
    ctx.fillStyle = '#f59e0b';
    ctx.strokeStyle = '#1e293b';
    ctx.lineWidth = 1.4;
    this.roundRect(ctx, this.carX, roadY + 32, 34, 15, 4, true, true);
    ctx.fillStyle = '#bae6fd';
    this.roundRect(ctx, this.carX + 7, roadY + 34, 16, 11, 2, true, false);
    if (isNight) {
      ctx.fillStyle = 'rgba(254, 240, 138, 0.35)';
      ctx.beginPath();
      ctx.moveTo(this.carX + 34, roadY + 35);
      ctx.lineTo(this.carX + 68, roadY + 27);
      ctx.lineTo(this.carX + 68, roadY + 51);
      ctx.lineTo(this.carX + 34, roadY + 44);
      ctx.fill();
    }

    // Árvores / arbustos no jardim ao redor do prédio
    this.drawBush(ctx, -38, 60, isNight);
    this.drawBush(ctx, -90, 160, isNight);
    this.drawBush(ctx, -36, 360, isNight);
    this.drawBush(ctx, maxX + 36, 75, isNight);
    this.drawBush(ctx, maxX + 86, 195, isNight);
    this.drawBush(ctx, maxX + 42, 340, isNight);
    this.drawBush(ctx, 140, -34, isNight);
    this.drawBush(ctx, 560, -36, isNight);
    this.drawBush(ctx, 940, -32, isNight);

    // Moldura externa do prédio (paredes de concreto)
    ctx.fillStyle = '#334155';
    this.roundRect(ctx, -12, -12, maxX + 24, maxY + 24, 14, true, false);
    ctx.strokeStyle = '#1e293b';
    ctx.lineWidth = 3;
    this.roundRect(ctx, -12, -12, maxX + 24, maxY + 24, 14, false, true);

    // Corredor central de madeira acolhedora
    this.drawWoodHallway(ctx, 0, 256, maxX, 44, isNight);

    // Desenha todas as salas e móveis
    for (const rl of this.roomLayouts) {
      this.drawRoom(ctx, rl, isNight);
    }

    // Linhas sutis de hierarquia (Supervisor <-> Subagente)
    for (const v of this.visuals.values()) {
      if (v.node.parentId) {
        const parent = this.visuals.get(v.node.parentId);
        if (parent) {
          ctx.save();
          ctx.strokeStyle = v.node.status === 'delivering' ? '#10b981' : 'rgba(139, 92, 246, 0.65)';
          ctx.lineWidth = 2;
          ctx.setLineDash([5, 4]);
          ctx.beginPath();
          ctx.moveTo(parent.x, parent.y);
          ctx.lineTo(v.x, v.y);
          ctx.stroke();
          ctx.restore();
        }
      }
    }

    // Desenha Você + Agentes ordenados por Y (profundidade 2.5D natural!)
    const drawList: Array<{ y: number; fn: () => void }> = [];

    if (this.snapshot) {
      const uName = this.snapshot.userPresence.name;
      drawList.push({
        y: this.userPos.y,
        fn: () =>
          this.drawCharacter(ctx, {
            x: this.userPos.x,
            y: this.userPos.y,
            name: uName,
            badgeTag: 'VOCÊ',
            badgeColor: '#f59e0b',
            shirtColor: '#f59e0b',
            skinTone: '#f5d0b5',
            hairColor: '#1e293b',
            hasGlasses: false,
            isUser: true,
            isWorking: false,
            isTyping: false,
            isThinking: false,
            needsAttention: false,
            loopAlert: false,
            delivering: false,
            doneCheck: false,
            selected: false,
          }),
      });
    }

    for (const v of this.visuals.values()) {
      const a = v.node;
      const hVal = hashCode(a.id);
      const isWorking = a.status !== 'idle' && a.status !== 'done';
      const inLounge = a.roomId === 'room:lounge';

      let bubble: string | undefined;
      if (isWorking || a.needsAttention || a.loopAlert) {
        if (a.activeCommand && Date.now() - a.activeCommand.startedAt > 20_000) {
          bubble = `🍿 ${a.currentAction}`;
        } else {
          bubble = `${actionIcon(a)}${a.currentAction}`;
        }
      } else if (inLounge) {
        bubble = IDLE_LABELS[v.idleActivity];
      }

      drawList.push({
        y: v.y,
        fn: () =>
          this.drawCharacter(ctx, {
            x: v.x,
            y: v.y,
            name: displayName(a),
            badgeTag: a.role === 'supervisor' ? 'SUP' : a.role === 'subagent' ? 'SUB' : undefined,
            badgeColor: a.role === 'supervisor' ? '#8b5cf6' : a.role === 'subagent' ? '#10b981' : '#3b82f6',
            shirtColor: SHIRT_PALETTE[hVal % SHIRT_PALETTE.length],
            skinTone: SKIN_TONES[(hVal >> 1) % SKIN_TONES.length],
            hairColor: HAIR_COLORS[(hVal >> 3) % HAIR_COLORS.length],
            hasGlasses: hVal % 3 === 0,
            isUser: false,
            isWorking,
            isTyping: a.status === 'coding' || a.status === 'testing' || a.status === 'running_command',
            isThinking: a.status === 'thinking',
            needsAttention: a.needsAttention,
            loopAlert: a.loopAlert,
            delivering: a.status === 'delivering',
            doneCheck: a.status === 'done',
            idleProp: inLounge ? v.idleActivity : undefined,
            selected: this.selectedAgentId === a.id,
            bubble,
          }),
      });
    }

    drawList.sort((a, b) => a.y - b.y);
    for (const item of drawList) item.fn();

    ctx.restore();
  }

  private drawBush(ctx: CanvasRenderingContext2D, x: number, y: number, isNight: boolean): void {
    ctx.fillStyle = isNight ? '#1e462d' : '#2d6a3e';
    ctx.beginPath();
    ctx.arc(x, y, 16, 0, Math.PI * 2);
    ctx.arc(x - 10, y + 6, 12, 0, Math.PI * 2);
    ctx.arc(x + 11, y + 5, 13, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = isNight ? '#285e3c' : '#439657';
    ctx.beginPath();
    ctx.arc(x - 2, y - 4, 10, 0, Math.PI * 2);
    ctx.fill();
  }

  private drawWoodHallway(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, isNight: boolean): void {
    ctx.fillStyle = isNight ? '#5c4028' : '#c89b6e';
    this.roundRect(ctx, x, y, w, h, 4, true, false);
    ctx.strokeStyle = isNight ? 'rgba(0,0,0,0.25)' : 'rgba(120,72,32,0.22)';
    ctx.lineWidth = 1;
    for (let py = y + 11; py < y + h; py += 11) {
      ctx.beginPath();
      ctx.moveTo(x, py);
      ctx.lineTo(x + w, py);
      ctx.stroke();
    }
    ctx.fillStyle = isNight ? 'rgba(255,255,255,0.65)' : 'rgba(30,20,10,0.65)';
    ctx.font = '700 10px system-ui, sans-serif';
    ctx.fillText(
      `CORREDOR CENTRAL · ${isNight ? '🌙 NOITE' : '☀️ DIA'} · ${this.snapshot?.demoMode ? 'MODO TESTE' : 'AO VIVO'}`,
      x + 14,
      y + 26,
    );
  }

  private drawClock(ctx: CanvasRenderingContext2D, x: number, y: number): void {
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = '#1e293b';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(x, y, 7, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    const now = new Date();
    const minAng = (now.getMinutes() / 60) * Math.PI * 2 - Math.PI / 2;
    const hrAng = (((now.getHours() % 12) + now.getMinutes() / 60) / 12) * Math.PI * 2 - Math.PI / 2;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + Math.cos(hrAng) * 3.5, y + Math.sin(hrAng) * 3.5);
    ctx.moveTo(x, y);
    ctx.lineTo(x + Math.cos(minAng) * 5, y + Math.sin(minAng) * 5);
    ctx.stroke();
  }

  private drawBookshelf(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number): void {
    ctx.fillStyle = '#8b5a2b';
    ctx.strokeStyle = '#3f2812';
    ctx.lineWidth = 1.5;
    this.roundRect(ctx, x, y, w, h, 3, true, true);

    const colors = ['#ef4444', '#3b82f6', '#eab308', '#22c55e', '#a855f7', '#f97316'];
    const rows = Math.max(2, Math.floor(h / 14));
    for (let r = 0; r < rows; r++) {
      const sy = y + 4 + r * 12;
      if (sy + 8 > y + h - 2) break;
      ctx.fillStyle = '#5c3a1a';
      ctx.fillRect(x + 3, sy + 8, w - 6, 2);
      for (let bx = x + 4; bx < x + w - 7; bx += 5) {
        ctx.fillStyle = colors[(bx + r * 3) % colors.length];
        ctx.fillRect(bx, sy, 3.5, 8);
      }
    }
  }

  private drawKanbanBoard(ctx: CanvasRenderingContext2D, x: number, y: number): void {
    ctx.fillStyle = '#f8fafc';
    ctx.strokeStyle = '#475569';
    ctx.lineWidth = 1.5;
    this.roundRect(ctx, x, y, 56, 22, 3, true, true);
    const notes = ['#fde047', '#93c5fd', '#86efac', '#fda4af', '#fde047', '#c4b5fd'];
    notes.forEach((c, i) => {
      ctx.fillStyle = c;
      ctx.fillRect(x + 5 + (i % 3) * 16, y + 4 + Math.floor(i / 3) * 8, 10, 5);
    });
  }

  private drawPlantBig(ctx: CanvasRenderingContext2D, x: number, y: number): void {
    // Vaso
    ctx.fillStyle = '#b45309';
    ctx.strokeStyle = '#451a03';
    ctx.lineWidth = 1.2;
    this.roundRect(ctx, x - 7, y + 2, 14, 10, 3, true, true);
    // Folhas
    ctx.fillStyle = '#15803d';
    ctx.beginPath();
    ctx.arc(x, y - 3, 9, 0, Math.PI * 2);
    ctx.arc(x - 6, y, 6.5, 0, Math.PI * 2);
    ctx.arc(x + 6, y, 6.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#22c55e';
    ctx.beginPath();
    ctx.arc(x - 2, y - 5, 5, 0, Math.PI * 2);
    ctx.fill();
  }

  private drawPouf(ctx: CanvasRenderingContext2D, x: number, y: number, color: string): void {
    ctx.fillStyle = color;
    ctx.strokeStyle = '#1e293b';
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    ctx.arc(x, y, 9, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = 'rgba(255,255,255,0.22)';
    ctx.beginPath();
    ctx.arc(x - 2.5, y - 2.5, 3.5, 0, Math.PI * 2);
    ctx.fill();
  }

  private drawWorkstation(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    active: boolean,
    facingDown: boolean,
  ): void {
    const deskY = facingDown ? y + 10 : y - 28;
    const chairY = facingDown ? y - 6 : y + 10;

    // Cadeira azul estilo escritório
    ctx.fillStyle = '#3b82f6';
    ctx.strokeStyle = '#1e293b';
    ctx.lineWidth = 1.2;
    this.roundRect(ctx, x - 11, chairY, 22, 11, 5, true, true);

    // Mesa branca moderna com contorno
    ctx.fillStyle = '#f8fafc';
    ctx.strokeStyle = '#475569';
    ctx.lineWidth = 1.4;
    this.roundRect(ctx, x - 34, deskY, 68, 22, 4, true, true);

    // Monitor widescreen
    ctx.fillStyle = '#1e293b';
    this.roundRect(ctx, x - 16, deskY + 3, 32, 11, 2, true, false);
    if (active) {
      ctx.fillStyle = '#0f2942';
      this.roundRect(ctx, x - 14, deskY + 4.5, 28, 8, 1.5, true, false);
      const b1 = 7 + Math.round((Math.sin(this.pulsePhase * 2.2) + 1) * 6);
      const b2 = 9 + Math.round((Math.cos(this.pulsePhase * 2.2) + 1) * 5);
      ctx.fillStyle = '#38bdf8';
      ctx.fillRect(x - 12, deskY + 6.5, b1, 1.8);
      ctx.fillStyle = '#4ade80';
      ctx.fillRect(x - 12, deskY + 9.5, b2, 1.8);
    } else {
      ctx.fillStyle = '#334155';
      this.roundRect(ctx, x - 14, deskY + 4.5, 28, 8, 1.5, true, false);
    }

    // Teclado + mouse + caneca
    ctx.fillStyle = '#cbd5e1';
    this.roundRect(ctx, x - 10, deskY + 16, 16, 3.5, 1, true, false);
    ctx.fillStyle = '#94a3b8';
    ctx.beginPath();
    ctx.arc(x + 11, deskY + 17.5, 2, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#f59e0b';
    ctx.beginPath();
    ctx.arc(x - 24, deskY + 12, 3, 0, Math.PI * 2);
    ctx.fill();
  }

  private drawRoom(ctx: CanvasRenderingContext2D, rl: RoomLayout, isNight: boolean): void {
    const { room, rect } = rl;
    const selected = this.selectedRoomId === room.id;

    // Piso cerâmico claro quando aceso (estilo Habblaud!), mais escuro e aconchegante quando apagado
    const floorColor = room.lit ? (isNight ? '#dde4ee' : '#eef2f6') : '#1e293b';
    ctx.fillStyle = floorColor;
    ctx.strokeStyle = selected ? '#38bdf8' : room.attentionCount > 0 ? '#f59e0b' : '#334155';
    ctx.lineWidth = selected ? 3 : 2;
    this.roundRect(ctx, rect.x, rect.y, rect.w, rect.h, 8, true, true);

    // Linhas sutis de azulejo no piso
    ctx.strokeStyle = room.lit ? 'rgba(15,23,42,0.06)' : 'rgba(255,255,255,0.04)';
    ctx.lineWidth = 1;
    for (let gx = rect.x + 32; gx < rect.x + rect.w; gx += 32) {
      ctx.beginPath();
      ctx.moveTo(gx, rect.y + 34);
      ctx.lineTo(gx, rect.y + rect.h);
      ctx.stroke();
    }
    for (let gy = rect.y + 66; gy < rect.y + rect.h; gy += 32) {
      ctx.beginPath();
      ctx.moveTo(rect.x, gy);
      ctx.lineTo(rect.x + rect.w, gy);
      ctx.stroke();
    }

    // Parede superior arquitetônica (34px) com placa da sala, relógio e interruptor
    ctx.fillStyle = room.lit ? '#cbd5e1' : '#0f172a';
    this.roundRect(ctx, rect.x + 1, rect.y + 1, rect.w - 2, 34, 7, true, false);
    ctx.fillStyle = '#475569';
    ctx.fillRect(rect.x + 1, rect.y + 33, rect.w - 2, 2);

    // Placa escura com o nome da sala (igual ao Habblaud!)
    const title = room.name.length > 22 ? `${room.name.slice(0, 21)}…` : room.name;
    ctx.font = '700 11px system-ui, sans-serif';
    const tw = ctx.measureText(title).width;
    ctx.fillStyle = '#1e293b';
    this.roundRect(ctx, rect.x + 10, rect.y + 7, tw + 18, 20, 5, true, false);
    ctx.fillStyle = '#f8fafc';
    ctx.fillText(title, rect.x + 19, rect.y + 21);

    // Interruptor de luz na parede + relógio real
    ctx.fillStyle = room.lit ? '#f8fafc' : '#475569';
    ctx.strokeStyle = '#334155';
    ctx.lineWidth = 1;
    this.roundRect(ctx, rect.x + rect.w - 46, rect.y + 11, 8, 12, 2, true, true);
    this.drawClock(ctx, rect.x + rect.w - 22, rect.y + 17);

    // Semáforo de contexto / saúde nas salas de dev
    if (room.kind === 'dev') {
      ctx.fillStyle = HEALTH_COLOR[room.contextHealth];
      ctx.beginPath();
      ctx.arc(rect.x + 14 + tw + 18, rect.y + 17, 4.5, 0, Math.PI * 2);
      ctx.fill();
    }

    // Tapete de entrada na porta conectando ao corredor
    ctx.fillStyle = '#94a3b8';
    const doorX = rect.x + rect.w / 2 - 22;
    const doorY = room.kind === 'dev' ? rect.y + 1 : rect.y + rect.h - 10;
    this.roundRect(ctx, doorX, doorY, 44, 9, 2, true, false);

    // Mobília rica por tipo de sala
    if (room.kind === 'lobby') {
      ctx.fillStyle = '#64748b';
      ctx.strokeStyle = '#1e293b';
      ctx.lineWidth = 1.5;
      this.roundRect(ctx, rect.x + 18, rect.y + 44, 62, 42, 4, true, true);
      this.roundRect(ctx, rect.x + 98, rect.y + 44, 62, 42, 4, true, true);
      ctx.beginPath();
      ctx.moveTo(rect.x + 49, rect.y + 44);
      ctx.lineTo(rect.x + 49, rect.y + 86);
      ctx.moveTo(rect.x + 129, rect.y + 44);
      ctx.lineTo(rect.x + 129, rect.y + 86);
      ctx.stroke();

      ctx.fillStyle = '#8b5a2b';
      this.roundRect(ctx, rect.x + 26, rect.y + 158, 132, 28, 6, true, true);
      ctx.fillStyle = '#1e293b';
      ctx.font = '700 9px system-ui, sans-serif';
      ctx.fillText('▲▼ ELEVADORES', rect.x + 46, rect.y + 100);
      ctx.fillStyle = '#f8fafc';
      ctx.fillText('RECEPÇÃO', rect.x + 64, rect.y + 175);
      this.drawPlantBig(ctx, rect.x + 24, rect.y + 218);
      this.drawPlantBig(ctx, rect.x + rect.w - 24, rect.y + 218);
    } else if (room.kind === 'meeting') {
      // Tapete azulado
      ctx.fillStyle = room.lit ? '#dbeafe' : '#1e3a5f';
      ctx.strokeStyle = 'rgba(59,130,246,0.35)';
      ctx.lineWidth = 1.5;
      this.roundRect(ctx, rect.x + 40, rect.y + 72, rect.w - 80, 148, 14, true, true);

      this.drawKanbanBoard(ctx, rect.x + 172, rect.y + 40);
      this.drawBookshelf(ctx, rect.x + 20, rect.y + 42, 42, 34);

      // Mesa oval de madeira
      ctx.fillStyle = '#a16207';
      ctx.strokeStyle = '#451a03';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.ellipse(rect.x + 200, rect.y + 150, 88, 40, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = '#fef3c7';
      ctx.font = '700 9.5px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('MESA DE REUNIÃO', rect.x + 200, rect.y + 153);
      ctx.textAlign = 'left';

      this.drawPlantBig(ctx, rect.x + 24, rect.y + 220);
      this.drawPlantBig(ctx, rect.x + rect.w - 24, rect.y + 220);
    } else if (room.kind === 'qa') {
      ctx.fillStyle = room.lit ? '#dcfce7' : '#143528';
      this.roundRect(ctx, rect.x + 18, rect.y + 72, rect.w - 36, 122, 10, true, false);
      this.drawWorkstation(ctx, rect.x + 76, rect.y + 128, room.lit, false);
      this.drawWorkstation(ctx, rect.x + 174, rect.y + 128, room.lit, false);
      ctx.fillStyle = room.lit ? '#15803d' : '#475569';
      this.roundRect(ctx, rect.x + 20, rect.y + 206, rect.w - 40, 24, 6, true, false);
      ctx.fillStyle = '#f8fafc';
      ctx.font = '700 9.5px system-ui, sans-serif';
      ctx.fillText(room.lit ? '● TESTES EM EXECUÇÃO' : 'BANCADA QA PRONTA', rect.x + 36, rect.y + 221);
    } else if (room.kind === 'lounge') {
      // Tapete acolhedor
      ctx.fillStyle = room.lit ? '#fef3c7' : '#292524';
      this.roundRect(ctx, rect.x + 20, rect.y + 148, 124, 82, 10, true, false);

      // Arcade (esquerda topo)
      ctx.fillStyle = '#312e81';
      ctx.strokeStyle = '#1e1b4b';
      ctx.lineWidth = 1.5;
      this.roundRect(ctx, rect.x + 24, rect.y + 44, 56, 28, 5, true, true);
      ctx.fillStyle = '#38bdf8';
      this.roundRect(ctx, rect.x + 29, rect.y + 48, 46, 14, 2, true, false);

      // Máquina de café (direita topo) + vapor
      ctx.fillStyle = '#475569';
      this.roundRect(ctx, rect.x + rect.w - 64, rect.y + 44, 38, 24, 4, true, true);
      ctx.fillStyle = '#f59e0b';
      ctx.fillRect(rect.x + rect.w - 50, rect.y + 52, 10, 6);
      const steamY = (this.pulsePhase * 2.5) % 8;
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.7)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(rect.x + rect.w - 47, rect.y + 42 - steamY * 0.4);
      ctx.lineTo(rect.x + rect.w - 45, rect.y + 37 - steamY * 0.4);
      ctx.stroke();

      // Sofá azul + pufes coloridos
      ctx.fillStyle = '#3b82f6';
      ctx.strokeStyle = '#1e293b';
      this.roundRect(ctx, rect.x + 28, rect.y + 188, 106, 28, 7, true, true);
      this.drawPouf(ctx, rect.x + 48, rect.y + 166, '#ef4444');
      this.drawPouf(ctx, rect.x + 114, rect.y + 166, '#22c55e');

      // Mesa de Ping-Pong
      ctx.fillStyle = '#0f766e';
      ctx.strokeStyle = '#1e293b';
      this.roundRect(ctx, rect.x + rect.w - 118, rect.y + 164, 92, 48, 5, true, true);
      ctx.strokeStyle = 'rgba(255,255,255,0.75)';
      ctx.lineWidth = 1;
      ctx.strokeRect(rect.x + rect.w - 114, rect.y + 168, 84, 40);
      ctx.beginPath();
      ctx.moveTo(rect.x + rect.w - 72, rect.y + 164);
      ctx.lineTo(rect.x + rect.w - 72, rect.y + 212);
      ctx.stroke();
    } else if (room.kind === 'dev') {
      // Tapete sob a ilha de trabalho (esquerda)
      ctx.fillStyle = room.lit ? '#e2e8f0' : '#162033';
      ctx.strokeStyle = 'rgba(100,116,139,0.28)';
      ctx.lineWidth = 1;
      this.roundRect(ctx, rect.x + 18, rect.y + 70, 218, 146, 8, true, true);

      // Quadro Kanban + estante de livros no topo
      this.drawKanbanBoard(ctx, rect.x + 22, rect.y + 40);
      this.drawBookshelf(ctx, rect.x + 90, rect.y + 40, 48, 26);

      // 4 estações organizadas em ilha frente-a-frente
      this.drawWorkstation(ctx, rect.x + 96, rect.y + 108, room.activeCount >= 1, true);
      this.drawWorkstation(ctx, rect.x + 186, rect.y + 108, room.activeCount >= 2, true);
      this.drawWorkstation(ctx, rect.x + 96, rect.y + 186, room.activeCount >= 3, false);
      this.drawWorkstation(ctx, rect.x + 186, rect.y + 186, room.activeCount >= 4, false);

      // Cantinho lateral de descanso (tapete + pufes + mesa + planta) igual ao Habblaud!
      ctx.fillStyle = room.lit ? '#e0e7ff' : '#1b2438';
      this.roundRect(ctx, rect.x + 250, rect.y + 84, 112, 118, 8, true, false);
      this.drawPouf(ctx, rect.x + 276, rect.y + 182, '#22c55e');
      this.drawPouf(ctx, rect.x + 302, rect.y + 182, '#eab308');
      this.drawPouf(ctx, rect.x + 304, rect.y + 102, '#ef4444');
      ctx.fillStyle = '#8b5a2b';
      this.roundRect(ctx, rect.x + 274, rect.y + 128, 60, 24, 4, true, false);

      // Estante lateral + planta grande
      this.drawBookshelf(ctx, rect.x + 20, rect.y + 220, 46, 22);
      this.drawPlantBig(ctx, rect.x + rect.w - 22, rect.y + rect.h - 20);
    }

    // Véu noturno suave em salas apagadas
    if (!room.lit) {
      ctx.fillStyle = 'rgba(2, 6, 23, 0.35)';
      this.roundRect(ctx, rect.x, rect.y + 35, rect.w, rect.h - 35, 8, true, false);
    }
  }

  private drawCharacter(
    ctx: CanvasRenderingContext2D,
    opts: {
      x: number;
      y: number;
      name: string;
      badgeTag?: string;
      badgeColor: string;
      shirtColor: string;
      skinTone: string;
      hairColor: string;
      hasGlasses: boolean;
      isUser: boolean;
      isWorking: boolean;
      isTyping: boolean;
      isThinking: boolean;
      needsAttention: boolean;
      loopAlert: boolean;
      delivering: boolean;
      doneCheck: boolean;
      idleProp?: IdleActivity;
      selected: boolean;
      bubble?: string;
    },
  ): void {
    const { x, y } = opts;

    if (opts.needsAttention || opts.loopAlert || opts.selected) {
      const pulse = 0.5 + 0.5 * Math.sin(this.pulsePhase);
      ctx.beginPath();
      ctx.ellipse(x, y + 14, 20 + pulse * 3, 8 + pulse * 1.5, 0, 0, Math.PI * 2);
      ctx.strokeStyle = opts.loopAlert ? '#ef4444' : opts.needsAttention ? '#f59e0b' : '#38bdf8';
      ctx.lineWidth = 2.5;
      ctx.stroke();
    }

    const bounce =
      opts.isWorking || opts.idleProp === 'arcade' || opts.idleProp === 'pingpong'
        ? Math.sin(this.pulsePhase * 1.6) * 1.4
        : 0;

    ctx.save();
    ctx.translate(x, y + bounce);

    // Sombra
    ctx.fillStyle = 'rgba(0,0,0,0.24)';
    ctx.beginPath();
    ctx.ellipse(0, 14 - bounce, 13, 4.5, 0, 0, Math.PI * 2);
    ctx.fill();

    // Corpinho / Camisa com contorno escuro nítido (estilo ilustrado)
    ctx.fillStyle = opts.shirtColor;
    ctx.strokeStyle = '#1e293b';
    ctx.lineWidth = 1.6;
    this.roundRect(ctx, -11, -1, 22, 14, 6, true, true);

    // Braço / mãozinhas
    if (opts.needsAttention) {
      ctx.strokeStyle = '#1e293b';
      ctx.lineWidth = 5;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(10, 2);
      ctx.lineTo(16, -10);
      ctx.stroke();
      ctx.strokeStyle = opts.skinTone;
      ctx.lineWidth = 3;
      ctx.stroke();
    } else if (opts.isTyping) {
      const tap = Math.sin(this.pulsePhase * 4) * 2;
      ctx.fillStyle = opts.skinTone;
      ctx.strokeStyle = '#1e293b';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(-8, -2 + tap, 2.8, 0, Math.PI * 2);
      ctx.arc(8, -2 - tap, 2.8, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    } else if (opts.idleProp === 'coffee') {
      ctx.fillStyle = '#f59e0b';
      ctx.strokeStyle = '#1e293b';
      ctx.lineWidth = 1;
      this.roundRect(ctx, 9, 1, 6, 7, 1.5, true, true);
    }

    // Cabeça com contorno
    ctx.fillStyle = opts.skinTone;
    ctx.strokeStyle = '#1e293b';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(0, -10, 10.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // Cabelo
    ctx.fillStyle = opts.hairColor;
    ctx.beginPath();
    ctx.arc(0, -12, 10.6, Math.PI * 0.95, Math.PI * 0.05);
    ctx.fill();

    // Olhinhos (ou óculos)
    ctx.fillStyle = '#0f172a';
    ctx.beginPath();
    ctx.arc(-3.6, -9.5, 1.4, 0, Math.PI * 2);
    ctx.arc(3.6, -9.5, 1.4, 0, Math.PI * 2);
    ctx.fill();
    if (opts.hasGlasses) {
      ctx.strokeStyle = '#1e293b';
      ctx.lineWidth = 1.1;
      ctx.strokeRect(-6.5, -12, 5.2, 4.5);
      ctx.strokeRect(1.3, -12, 5.2, 4.5);
      ctx.beginPath();
      ctx.moveTo(-1.3, -10);
      ctx.lineTo(1.3, -10);
      ctx.stroke();
    }

    // Ícone de status especial (Estrela Você / Selo Check / Pacote)
    if (opts.isUser) {
      ctx.fillStyle = '#fbbf24';
      ctx.font = '800 12px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('★', 0, -24);
    } else if (opts.doneCheck) {
      ctx.fillStyle = '#22c55e';
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(11, -16, 6.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#ffffff';
      ctx.font = '800 9px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('✓', 11, -13);
    } else if (opts.delivering) {
      ctx.font = '13px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('📦', 15, 2);
    }

    ctx.restore();

    // Crachá estilo pílula escura igual ao Habblaud: [● Nome  SUB]
    const cleanName = opts.name.slice(0, 15);
    ctx.font = '700 9.5px system-ui, sans-serif';
    const nameW = ctx.measureText(cleanName).width;
    const tagW = opts.badgeTag ? ctx.measureText(opts.badgeTag).width + 8 : 0;
    const pillW = 14 + nameW + (tagW ? tagW + 4 : 0) + 6;
    const pillH = 16;
    const px = x - pillW / 2;
    const py = y + 17;

    ctx.fillStyle = 'rgba(15, 23, 42, 0.92)';
    this.roundRect(ctx, px, py, pillW, pillH, 8, true, false);

    // Bolinha colorida do papel
    ctx.fillStyle = opts.badgeColor;
    ctx.beginPath();
    ctx.arc(px + 8, py + pillH / 2, 3.2, 0, Math.PI * 2);
    ctx.fill();

    // Texto do nome
    ctx.fillStyle = '#f8fafc';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(cleanName, px + 15, py + pillH / 2 + 0.5);

    // Badge SUB / SUP / VOCÊ
    if (opts.badgeTag) {
      const tx = px + 15 + nameW + 4;
      ctx.fillStyle = opts.badgeColor;
      this.roundRect(ctx, tx, py + 2.5, tagW, 11, 4, true, false);
      ctx.fillStyle = '#0f172a';
      ctx.font = '800 7.5px system-ui, sans-serif';
      ctx.fillText(opts.badgeTag, tx + 4, py + pillH / 2 + 0.5);
    }

    // Balão de fala branco limpo com borda e pontinha (estilo Habblaud!)
    if (opts.bubble) {
      const dots = opts.isThinking ? '.'.repeat((Math.floor(this.pulsePhase) % 3) + 1) : '';
      const rawBubble = opts.isThinking ? `${opts.bubble.replace(/\.+$/, '')}${dots}` : opts.bubble;
      const bubbleText = rawBubble.length > 28 ? `${rawBubble.slice(0, 27)}…` : rawBubble;
      ctx.font = '600 9.5px system-ui, sans-serif';
      const tw = ctx.measureText(bubbleText).width;
      const bw = tw + 14;
      const bh = 19;
      const bx = x - bw / 2;
      const by = y - 48;

      ctx.fillStyle = opts.loopAlert ? '#fef2f2' : opts.needsAttention ? '#fffbeb' : '#ffffff';
      ctx.strokeStyle = opts.loopAlert ? '#ef4444' : opts.needsAttention ? '#f59e0b' : '#475569';
      ctx.lineWidth = 1.2;
      this.roundRect(ctx, bx, by, bw, bh, 6, true, true);

      // Pontinha do balão
      ctx.beginPath();
      ctx.moveTo(x - 4, by + bh);
      ctx.lineTo(x, by + bh + 5);
      ctx.lineTo(x + 4, by + bh);
      ctx.closePath();
      ctx.fill();

      ctx.fillStyle = opts.loopAlert ? '#991b1b' : opts.needsAttention ? '#92400e' : '#0f172a';
      ctx.textAlign = 'center';
      ctx.fillText(bubbleText, x, by + bh / 2 + 0.5);
    }

    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
  }

  private roundRect(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number,
    fill: boolean,
    stroke: boolean,
  ): void {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
    if (fill) ctx.fill();
    if (stroke) ctx.stroke();
  }
}
