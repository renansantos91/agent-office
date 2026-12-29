import type { AgentNode, CreateRoomRequest, OfficeSnapshot, RoomState } from '../shared/types.js';
import { createTransport } from './transport.js';
import { OfficeCanvasEngine } from './office-engine.js';

const transport = createTransport();
const canvas = document.getElementById('officeCanvas') as HTMLCanvasElement;
const drawer = document.getElementById('drawer') as HTMLElement;
const drawerBody = document.getElementById('drawerBody') as HTMLElement;
const leftPanel = document.getElementById('leftPanel') as HTMLElement;
const leftBody = document.getElementById('leftBody') as HTMLElement;
const activityDock = document.getElementById('activityDock') as HTMLElement;
const activityList = document.getElementById('activityList') as HTMLElement;
const searchInput = document.getElementById('searchInput') as HTMLInputElement;

let snapshot: OfficeSnapshot | null = null;
let selectedAgentId: string | null = null;
let selectedRoomId: string | null = null;
let activeTab: 'details' | 'tokens' | 'projects' = 'details';
let searchQuery = '';
let lastAttentionCount = 0;

function esc(str: string): string {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function displayName(a: AgentNode): string {
  return a.customName || a.specialty || a.name;
}

function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function renderSegBar(el: HTMLElement, pct: number): void {
  const filled = Math.round((Math.min(100, Math.max(0, pct)) / 100) * 10);
  const cls = pct >= 85 ? 'danger' : pct >= 60 ? 'warn' : '';
  let html = '';
  for (let i = 0; i < 10; i++) {
    html += `<span class="seg ${i < filled ? `on ${cls}` : ''}"></span>`;
  }
  el.innerHTML = html;
}

function playSoftBeep(): void {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = 660;
    gain.gain.value = 0.05;
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.14);
  } catch {
    // ignore
  }
}

const engine = new OfficeCanvasEngine(canvas, {
  onSelectAgent: (agent) => {
    selectedAgentId = agent.id;
    selectedRoomId = agent.roomId;
    activeTab = 'details';
    drawer.classList.remove('collapsed');
    renderDrawer();
    renderLeftPanel();
    syncTabButtons();
  },
  onSelectRoom: (room) => {
    selectedRoomId = room.id;
    selectedAgentId = null;
    activeTab = 'details';
    drawer.classList.remove('collapsed');
    renderDrawer();
    syncTabButtons();
  },
});

function syncTabButtons(): void {
  document.querySelectorAll<HTMLButtonElement>('.tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === activeTab);
  });
}

function renderTopbar(): void {
  if (!snapshot) return;
  const eff = snapshot.efficiency;
  const ru = eff.realUsage;

  (document.getElementById('cRooms') as HTMLElement).textContent = String(eff.devRoomsCount);
  (document.getElementById('cAgents') as HTMLElement).textContent = String(snapshot.agents.length);
  (document.getElementById('cWorking') as HTMLElement).textContent = String(eff.activeAgents);
  (document.getElementById('cSubs') as HTMLElement).textContent = String(eff.subagentsCount);
  (document.getElementById('cShells') as HTMLElement).textContent = String(eff.activeShells);
  (document.getElementById('cWaiting') as HTMLElement).textContent = String(eff.waitingAgents);

  document.getElementById('cShellsBox')?.classList.toggle('active', eff.activeShells > 0);
  document.getElementById('cWaitBox')?.classList.toggle('active', eff.waitingAgents > 0);

  // Barras segmentadas 5h e Sem. com % real
  const tot5h = ru.last5h.input + ru.last5h.output;
  const tot7d = ru.last7d.input + ru.last7d.output;

  renderSegBar(document.getElementById('seg5h') as HTMLElement, eff.pct5h);
  renderSegBar(document.getElementById('seg7d') as HTMLElement, eff.pct7d);

  const p5 = document.getElementById('pct5h') as HTMLElement;
  p5.textContent = `${eff.pct5h}%`;
  p5.className = `u-pct ${eff.pct5h >= 85 ? 'danger' : eff.pct5h >= 60 ? 'warn' : ''}`;
  (document.getElementById('tok5h') as HTMLElement).textContent = formatTokens(tot5h);

  const p7 = document.getElementById('pct7d') as HTMLElement;
  p7.textContent = `${eff.pct7d}%`;
  p7.className = `u-pct ${eff.pct7d >= 85 ? 'danger' : eff.pct7d >= 60 ? 'warn' : ''}`;
  (document.getElementById('tok7d') as HTMLElement).textContent = formatTokens(tot7d);

  const btnDemo = document.getElementById('btnDemo') as HTMLButtonElement;
  btnDemo.textContent = snapshot.demoMode ? 'Sair Teste' : 'Testar';
  btnDemo.classList.toggle('primary', snapshot.demoMode);

  const btnSound = document.getElementById('btnSound') as HTMLButtonElement;
  btnSound.textContent = snapshot.settings.soundAlerts ? '🔔' : '🔇';

  const modeBadge = document.getElementById('modeBadge') as HTMLElement;
  modeBadge.textContent = snapshot.demoMode ? 'Simulação' : transport.mode === 'mcp-app' ? 'Ao Vivo' : 'Web/PWA';

  if (eff.waitingAgents > lastAttentionCount && snapshot.settings.soundAlerts) playSoftBeep();
  lastAttentionCount = eff.waitingAgents;
}

function renderLeftPanel(): void {
  if (!snapshot) return;
  const q = searchQuery.toLowerCase();
  const filtered = snapshot.agents.filter((a) => {
    if (!q) return true;
    return (
      displayName(a).toLowerCase().includes(q) ||
      a.projectName.toLowerCase().includes(q) ||
      a.currentAction.toLowerCase().includes(q)
    );
  });

  (document.getElementById('leftTotal') as HTMLElement).textContent = String(filtered.length);

  if (filtered.length === 0) {
    leftBody.innerHTML = '<p class="hint">Nenhum agente ativo. Clique em <strong>Testar</strong> no topo ou abra um chat no Antigravity.</p>';
    return;
  }

  // Agrupa por projeto
  const byProj = new Map<string, AgentNode[]>();
  for (const a of filtered) {
    const key = a.projectName || 'Geral';
    const list = byProj.get(key) || [];
    list.push(a);
    byProj.set(key, list);
  }

  const colors = ['#38bdf8', '#a78bfa', '#34d399', '#f59e0b', '#ec4899'];
  let idx = 0;

  leftBody.innerHTML = Array.from(byProj.entries())
    .map(([projName, list]) => {
      const borderCol = colors[idx++ % colors.length];
      const rows = list
        .map((a) => {
          const isWorking = a.status !== 'idle' && a.status !== 'done';
          const bg = a.role === 'supervisor' ? '#a78bfa' : a.role === 'subagent' ? '#34d399' : '#38bdf8';
          const cmdBadge = a.activeCommand
            ? `<span class="badge blue">⏳ ${formatDuration(Date.now() - a.activeCommand.startedAt)}</span>`
            : '';
          return `
            <div class="agent-mini ${selectedAgentId === a.id ? 'selected' : ''}" data-agent-id="${esc(a.id)}">
              <div class="mini-av" style="background:${bg}">${esc(displayName(a).slice(0, 2).toUpperCase())}</div>
              <div style="flex:1; min-width:0;">
                <div style="display:flex; justify-content:space-between; gap:4px; align-items:center;">
                  <strong style="font-size:12px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${esc(displayName(a))}</strong>
                  <span style="font-size:10px; color:var(--fg-1);">${esc(a.role === 'supervisor' ? 'Sup' : a.role === 'subagent' ? 'Sub' : 'Princ.')}</span>
                </div>
                <div style="font-size:11px; color:var(--fg-1); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${esc(a.currentAction)} ${cmdBadge}</div>
              </div>
              <span class="status-sq ${a.needsAttention ? 'warn' : isWorking ? 'working' : ''}"></span>
            </div>
          `;
        })
        .join('');

      return `
        <div class="proj-group" style="border-left-color:${borderCol}">
          <div class="proj-group-head">
            <span>${esc(projName)}</span>
            <span class="badge blue">${list.length}</span>
          </div>
          ${rows}
        </div>
      `;
    })
    .join('');

  leftBody.querySelectorAll<HTMLElement>('[data-agent-id]').forEach((el) => {
    el.addEventListener('click', () => {
      const id = el.dataset.agentId || null;
      selectedAgentId = id;
      const found = snapshot?.agents.find((x) => x.id === id);
      selectedRoomId = found?.roomId ?? null;
      engine.setSelection(selectedAgentId, selectedRoomId);
      activeTab = 'details';
      drawer.classList.remove('collapsed');
      syncTabButtons();
      renderDrawer();
      renderLeftPanel();
    });
  });
}

function renderActivityFeed(): void {
  if (!snapshot) return;
  const events = snapshot.recentEvents.slice(0, 12);
  if (events.length === 0) {
    activityList.innerHTML = '<div class="hint" style="font-size:11px;">Aguardando atividades em tempo real...</div>';
    return;
  }
  activityList.innerHTML = events
    .map((ev) => {
      const t = new Date(ev.ts).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      const ag = snapshot?.agents.find((a) => a.id === ev.conversationId);
      const name = ag ? displayName(ag) : ev.conversationId.slice(0, 8);
      const proj = ag ? ag.projectName : 'Antigravity';
      return `
        <div class="act-row">
          <span class="act-ts">${t}</span>
          <span class="act-name">${esc(name)}</span>
          <span class="act-proj">${esc(proj)}</span>
          <span style="color:${ev.isError ? 'var(--danger)' : 'var(--fg-1)'}">${esc(ev.summary)}</span>
        </div>
      `;
    })
    .join('');
}

function renderTokensTab(): void {
  if (!snapshot) return;
  const eff = snapshot.efficiency;
  const ru = eff.realUsage;
  const daily = ru.daily7d || [];
  const maxVal = Math.max(1, ...daily.map((d) => d.input + d.output));
  const total7d = ru.last7d.input + ru.last7d.output;
  const cacheRatio =
    ru.last7d.cacheRead + ru.last7d.input > 0
      ? Math.round((ru.last7d.cacheRead / (ru.last7d.cacheRead + ru.last7d.input)) * 100)
      : 0;

  const barsSvg = daily
    .map((d, i) => {
      const val = d.input + d.output;
      const h = Math.max(3, Math.round((val / maxVal) * 76));
      const x = i * 38 + 8;
      const y = 84 - h;
      return `
        <g>
          <rect x="${x}" y="${y}" width="24" height="${h}" rx="4" fill="#38bdf8" opacity="0.9">
            <title>${d.label}: ${formatTokens(val)} tokens (${d.turns} turnos)</title>
          </rect>
          <text x="${x + 12}" y="98" text-anchor="middle" fill="#94a3b8" font-size="9">${d.label}</text>
        </g>
      `;
    })
    .join('');

  const topHtml =
    ru.topChats.length > 0
      ? ru.topChats
          .map(
            (c) => `
          <div class="meta-row" style="padding:4px 0; border-bottom:1px solid var(--border);">
            <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${esc(c.name)}</span>
            <strong style="flex-shrink:0;">${formatTokens(c.input + c.output)} (${c.turns}t)</strong>
          </div>
        `,
          )
          .join('')
      : '<p class="hint">Sem histórico recente.</p>';

  drawerBody.innerHTML = `
    <div class="card">
      <div class="card-title">Consumo Real + Porcentagem <span class="badge green">Logs reais</span></div>
      <div class="meta-row"><span>Últimas 5h (${eff.pct5h}%)</span><strong>${formatTokens(ru.last5h.input + ru.last5h.output)} / ${formatTokens(eff.budget5hTokens)}</strong></div>
      <div class="meta-row"><span>Hoje</span><strong>${formatTokens(ru.today.input + ru.today.output)} (${ru.today.turns} turnos)</strong></div>
      <div class="meta-row"><span>Últimos 7 dias (${eff.pct7d}%)</span><strong>${formatTokens(total7d)} / ${formatTokens(eff.budget7dTokens)}</strong></div>
      <div class="meta-row"><span>Economia por Cache (7d)</span><strong>⚡ ${formatTokens(ru.last7d.cacheRead)} (${cacheRatio}%)</strong></div>
    </div>

    <div class="card">
      <div class="card-title">Calibrar referência do % (em milhões)</div>
      <form id="formBudgets" style="display:flex; flex-direction:column; gap:6px;">
        <div style="display:flex; gap:6px;">
          <label style="flex:1; font-size:11px; color:var(--fg-1);">Meta 5h (M)
            <input type="number" id="inB5" min="1" max="500" step="1" value="${Math.round(eff.budget5hTokens / 1_000_000)}" />
          </label>
          <label style="flex:1; font-size:11px; color:var(--fg-1);">Meta Semanal (M)
            <input type="number" id="inB7" min="1" max="2000" step="5" value="${Math.round(eff.budget7dTokens / 1_000_000)}" />
          </label>
        </div>
        <button class="btn primary" type="submit">Salvar referência</button>
      </form>
    </div>

    <div class="card">
      <div class="card-title">Últimos 7 dias (entrada + saída)</div>
      <svg viewBox="0 0 278 106" style="width:100%; height:auto; display:block;">${barsSvg}</svg>
    </div>

    <div class="card">
      <div class="card-title">Chats que mais consumiram (7d)</div>
      ${topHtml}
    </div>
  `;

  document.getElementById('formBudgets')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const b5 = Math.max(1, Number((document.getElementById('inB5') as HTMLInputElement).value || 10)) * 1_000_000;
    const b7 = Math.max(1, Number((document.getElementById('inB7') as HTMLInputElement).value || 50)) * 1_000_000;
    await transport.updateSettings({ budget5hTokens: b5, budget7dTokens: b7 });
  });
}

function renderProjectsTab(): void {
  if (!snapshot) return;
  if (snapshot.allProjects.length === 0) {
    drawerBody.innerHTML = '<p class="hint">Nenhum projeto detectado ainda.</p>';
    return;
  }
  drawerBody.innerHTML = `
    <div class="card">
      <div class="card-title">Escolher projetos visíveis no escritório</div>
      <p class="hint">Oculte projetos que você não quer ver agora sem precisar desligar o plugin.</p>
      <div style="display:flex; flex-direction:column; gap:6px; margin-top:4px;">
        ${snapshot.allProjects
          .map(
            (p) => `
          <button class="btn" data-toggle-proj="${esc(p.id)}" style="text-align:left; opacity:${p.hidden ? '0.5' : '1'}">
            ${p.hidden ? '🙈 Oculto:' : '👁️ Visível:'} ${esc(p.name)}
          </button>
        `,
          )
          .join('')}
      </div>
    </div>
  `;
  drawerBody.querySelectorAll<HTMLElement>('[data-toggle-proj]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const pid = btn.dataset.toggleProj;
      if (!pid || !snapshot) return;
      const hidden = new Set(snapshot.settings.hiddenProjects || []);
      if (hidden.has(pid)) hidden.delete(pid);
      else hidden.add(pid);
      void transport.updateSettings({ hiddenProjects: Array.from(hidden) });
    });
  });
}

function renderDrawer(): void {
  if (!snapshot) return;
  if (activeTab === 'tokens') {
    renderTokensTab();
    return;
  }
  if (activeTab === 'projects') {
    renderProjectsTab();
    return;
  }

  const agent = selectedAgentId ? snapshot.agents.find((a) => a.id === selectedAgentId) : null;
  if (agent) {
    renderAgentDetails(agent);
    return;
  }
  const room = selectedRoomId ? snapshot.rooms.find((r) => r.id === selectedRoomId) : null;
  if (room) {
    renderRoomDetails(room);
    return;
  }
  drawerBody.innerHTML = '<p class="hint">Clique em qualquer personagem ou sala no mapa para ver detalhes, dar nome ou interagir.</p>';
}

function renderAgentDetails(a: AgentNode): void {
  const subs = snapshot?.agents.filter((x) => x.parentId === a.id) ?? [];
  const healthLabel = a.contextHealth === 'red' ? 'Alto (/compact)' : a.contextHealth === 'yellow' ? 'Moderado' : 'Enxuto';

  const alerts: string[] = [];
  if (a.loopAlert) alerts.push(`<div class="alert-box danger"><strong>Loop de erro:</strong> ${a.consecutiveFailures} falhas seguidas.</div>`);
  if (a.needsAttention && !a.loopAlert) alerts.push(`<div class="alert-box"><strong>Precisa de você:</strong> ${esc(a.attentionReason || 'Aguardando resposta')}</div>`);

  const filesHtml = a.touchedFiles.length
    ? `<div class="card"><div class="card-title">Arquivos tocados (${a.touchedFiles.length})</div><div>${a.touchedFiles
        .slice(0, 12)
        .map((f) => `<span class="file-chip" data-file="${esc(f)}">${esc(f.split('/').pop() || f)}</span>`)
        .join('')}</div></div>`
    : '';

  const subsHtml = subs.length
    ? `<div class="card"><div class="card-title">Subagentes (${subs.length})</div>${subs
        .map((s) => `<div class="meta-row"><span>${esc(displayName(s))}</span><strong>${esc(s.currentAction)}</strong></div>`)
        .join('')}</div>`
    : '';

  drawerBody.innerHTML = `
    ${alerts.join('')}
    <div class="card">
      <div class="card-title">
        <span>${esc(displayName(a))}</span>
        <span class="badge ${a.role === 'supervisor' ? 'purple' : a.role === 'subagent' ? 'green' : 'blue'}">${esc(a.role)}</span>
      </div>
      <form id="formRenameAgent" style="display:flex; gap:6px;">
        <input type="text" id="inputAgentNick" value="${esc(a.customName || '')}" placeholder="Dar nome ao agente..." maxlength="48" />
        <button class="btn" type="submit">Salvar</button>
      </form>
      <div class="meta-row"><span>Projeto / Sala</span><strong>${esc(a.projectName)}</strong></div>
      <div class="meta-row"><span>Atividade</span><strong>${esc(a.currentAction)}</strong></div>
      <div class="meta-row"><span>Modelo</span><strong>${esc(a.modelName || a.modelTier)}</strong></div>
      <div class="meta-row"><span>Contexto atual</span><span class="badge ${a.contextHealth}">${healthLabel} (${formatTokens(a.realLastInputTokens || a.estimatedContextTokens)})</span></div>
      ${
        a.realTotalInputTokens > 0 || a.realTotalOutputTokens > 0
          ? `<div class="meta-row"><span>Tokens reais do chat</span><strong>In ${formatTokens(a.realTotalInputTokens)} · Out ${formatTokens(a.realTotalOutputTokens)} · ⚡${formatTokens(a.realCacheReadTokens)}</strong></div>`
          : ''
      }
      <div class="action-row" style="margin-top:4px;">
        <button class="btn" id="btnGoToAgentRoom">Ir para esta sala ★</button>
        ${!a.isDemo ? `<button class="btn" id="btnPinChat">${a.pinned ? 'Desafixar' : 'Fixar'}</button><button class="btn" id="btnArchiveChat">Arquivar</button>` : ''}
      </div>
    </div>
    ${subsHtml}
    ${filesHtml}
    <div class="card">
      <div class="card-title">${transport.canSendMessage ? 'Conversar na aba ativa' : 'Enviar instrução neste projeto'}</div>
      <form id="formQuickMsg" style="display:flex; gap:6px;">
        <input type="text" id="inputQuickMsg" placeholder="Digite uma instrução ou /compact..." />
        <button class="btn primary" type="submit">Enviar</button>
      </form>
      <div id="quickMsgFeedback" class="hint" style="font-size:11px;">${
        transport.canSendMessage ? 'Envia direto na conversa aberta.' : 'Inicia nova tarefa no projeto mantendo seu modelo padrão.'
      }</div>
    </div>
  `;

  document.getElementById('formRenameAgent')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const val = (document.getElementById('inputAgentNick') as HTMLInputElement).value;
    await transport.renameAgent(a.id, val);
  });
  document.getElementById('btnGoToAgentRoom')?.addEventListener('click', () => void transport.moveUser(a.roomId));
  drawerBody.querySelectorAll<HTMLElement>('[data-file]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const fp = chip.dataset.file;
      if (fp && transport.canOpenFile) void transport.openFileInAuxPane(fp);
    });
  });
  document.getElementById('btnPinChat')?.addEventListener('click', () => void transport.updateConversation(a.id, { pinned: !a.pinned }));
  document.getElementById('btnArchiveChat')?.addEventListener('click', () => void transport.updateConversation(a.id, { archived: true }));
  document.getElementById('formQuickMsg')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = document.getElementById('inputQuickMsg') as HTMLInputElement;
    const fb = document.getElementById('quickMsgFeedback');
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    if (transport.canSendMessage) {
      const ok = await transport.sendMessageToActiveChat(text);
      if (fb) fb.textContent = ok ? 'Mensagem enviada!' : 'Falha ao enviar.';
    } else {
      const res = await transport.createRoom({
        title: `${displayName(a)}: ${text.slice(0, 32)}`,
        projectId: a.isDemo ? undefined : a.projectId,
        demandProfile: 'padrao',
        prompt: text,
      });
      if (fb) fb.textContent = res.ok ? 'Tarefa enviada no Antigravity!' : res.error || 'Erro ao enviar.';
    }
  });
}

function renderRoomDetails(room: RoomState): void {
  const members = snapshot?.agents.filter((a) => a.roomId === room.id) ?? [];
  const isHere = snapshot?.userPresence.roomId === room.id;
  drawerBody.innerHTML = `
    <div class="card">
      <div class="card-title">
        <span>${esc(room.name)}</span>
        <span class="badge ${room.contextHealth}">${room.lit ? 'Ativa' : 'Ociosa'}</span>
      </div>
      <div class="meta-row"><span>Agentes na sala</span><strong>${members.length} (${room.activeCount} ativos)</strong></div>
      <button class="btn ${isHere ? '' : 'primary'}" id="btnMoveUserHere">${isHere ? 'Você está aqui ★' : 'Entrar nesta sala ★'}</button>
    </div>
  `;
  document.getElementById('btnMoveUserHere')?.addEventListener('click', () => void transport.moveUser(room.id));
}

function renderWifiModal(): void {
  const body = document.getElementById('wifiModalBody') as HTMLElement;
  if (!snapshot) return;
  const s = snapshot.settings;
  const baseUrl = s.externalUrl
    ? s.externalUrl.replace(/\/+$/, '')
    : s.lanUrls.find((u) => !u.includes('localhost')) || s.lanUrls[0] || `http://localhost:${s.port}`;
  const fullLink = s.lanPin ? `${baseUrl}/?pin=${s.lanPin}` : baseUrl;

  body.innerHTML = `
    <div class="card">
      <div class="card-title">
        <span>Acesso em Rede / Tailscale / PWA</span>
        <button class="btn ${s.lanEnabled ? 'primary' : ''}" id="btnToggleLan">${s.lanEnabled ? 'Ativado' : 'Desativado'}</button>
      </div>
      <form id="formExtUrl" style="display:flex; gap:6px;">
        <input type="text" id="inputExtUrl" value="${esc(s.externalUrl || '')}" placeholder="URL HTTPS externa / Tailscale (opcional)" />
        <button class="btn" type="submit">Salvar</button>
      </form>
      <div class="meta-row"><span>PIN</span><strong>${esc(s.lanPin || '—')}</strong></div>
      <div class="code-box">${esc(fullLink)}</div>
      <button class="btn primary" id="btnCopyLan">Copiar link com PIN</button>
    </div>
    <div class="card">
      <div class="card-title">Seu nome no escritório</div>
      <form id="formUserName" style="display:flex; gap:6px;">
        <input type="text" id="inputUserName" value="${esc(s.userDisplayName || 'Você')}" maxlength="32" />
        <button class="btn" type="submit">Salvar</button>
      </form>
    </div>
  `;

  document.getElementById('btnToggleLan')?.addEventListener('click', async () => {
    await transport.updateSettings({ lanEnabled: !s.lanEnabled });
    setTimeout(() => renderWifiModal(), 350);
  });
  document.getElementById('formExtUrl')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    await transport.updateSettings({ externalUrl: (document.getElementById('inputExtUrl') as HTMLInputElement).value });
    setTimeout(() => renderWifiModal(), 250);
  });
  document.getElementById('formUserName')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    await transport.updateSettings({ userDisplayName: (document.getElementById('inputUserName') as HTMLInputElement).value });
    setTimeout(() => renderWifiModal(), 250);
  });
  document.getElementById('btnCopyLan')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(fullLink);
      (document.getElementById('btnCopyLan') as HTMLButtonElement).textContent = 'Copiado!';
    } catch {
      // ignore
    }
  });
}

// Eventos
document.getElementById('btnToggleLeft')?.addEventListener('click', () => {
  leftPanel.classList.toggle('hidden');
  activityDock.classList.toggle('left-closed', leftPanel.classList.contains('hidden'));
});

document.getElementById('activityHead')?.addEventListener('click', () => {
  activityDock.classList.toggle('minimized');
});

searchInput.addEventListener('input', () => {
  searchQuery = searchInput.value;
  renderLeftPanel();
});

document.getElementById('usageCard')?.addEventListener('click', () => {
  activeTab = 'tokens';
  drawer.classList.remove('collapsed');
  syncTabButtons();
  renderDrawer();
});

document.getElementById('btnOpenTokens')?.addEventListener('click', () => {
  activeTab = 'tokens';
  drawer.classList.remove('collapsed');
  syncTabButtons();
  renderDrawer();
});

document.querySelectorAll<HTMLButtonElement>('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    activeTab = (btn.dataset.tab as typeof activeTab) || 'details';
    syncTabButtons();
    renderDrawer();
  });
});

document.getElementById('btnCloseDrawer')?.addEventListener('click', () => drawer.classList.add('collapsed'));
document.getElementById('btnZoomIn')?.addEventListener('click', () => engine.zoomBy(1.15));
document.getElementById('btnZoomOut')?.addEventListener('click', () => engine.zoomBy(0.87));
document.getElementById('btnResetView')?.addEventListener('click', () => engine.resetView());
document.getElementById('btnDemo')?.addEventListener('click', () => void transport.toggleDemo());
document.getElementById('btnNewRoom')?.addEventListener('click', () => document.getElementById('modalNewRoom')?.classList.remove('hidden'));
document.getElementById('btnWifi')?.addEventListener('click', () => {
  renderWifiModal();
  document.getElementById('modalWifi')?.classList.remove('hidden');
});
document.getElementById('btnSound')?.addEventListener('click', () => {
  if (snapshot) void transport.updateSettings({ soundAlerts: !snapshot.settings.soundAlerts });
});

document.querySelectorAll<HTMLElement>('[data-close]').forEach((el) => {
  el.addEventListener('click', () => {
    const id = el.dataset.close;
    if (id) document.getElementById(id)?.classList.add('hidden');
  });
});

document.getElementById('formNewRoom')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target as HTMLFormElement;
  const fd = new FormData(form);
  const req: CreateRoomRequest = {
    demandProfile: (fd.get('demandProfile') as CreateRoomRequest['demandProfile']) || 'padrao',
    title: String(fd.get('title') || '').trim() || undefined,
    prompt: String(fd.get('prompt') || '').trim() || undefined,
  };
  const res = await transport.createRoom(req);
  if (res.ok) {
    form.reset();
    document.getElementById('modalNewRoom')?.classList.add('hidden');
  } else {
    alert(res.error || 'Não foi possível criar a sala.');
  }
});

document.getElementById('formPin')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const ok = await transport.submitPin((document.getElementById('inputPin') as HTMLInputElement).value);
  if (ok) {
    document.getElementById('modalPin')?.classList.add('hidden');
    document.getElementById('pinError')?.classList.add('hidden');
  } else {
    document.getElementById('pinError')?.classList.remove('hidden');
  }
});

void transport.connect({
  onSnapshot: (snap) => {
    snapshot = snap;
    engine.setSnapshot(snap);
    renderTopbar();
    renderLeftPanel();
    renderActivityFeed();
    if (!drawer.classList.contains('collapsed')) renderDrawer();
  },
  onConnectionChange: (online) => {
    document.getElementById('connDot')?.classList.toggle('offline', !online);
  },
  onPinRequired: () => {
    document.getElementById('modalPin')?.classList.remove('hidden');
  },
});
