import {
  api,
  FEED_PAGE_SIZE,
  HIDDEN_POLL_MS,
  IDLE_POLL_MS,
  mergeDeltaSnapshot,
  POLL_MS,
} from './lib/api.js';
import { escapeHtml, normalizeStatus } from './lib/format.js';
import { createOverviewView } from './views/overview.js';
import { createFeedView } from './views/feed.js';
import { createMembersView } from './views/members.js';
import { createGraphView } from './views/graph.js';
import { createRawView } from './views/raw.js';

const TABS = ['overview', 'feed', 'members', 'graph', 'raw'];
const THEME_KEY = 'agswarm-theme';

const state = {
  view: 'loading', // 'loading' | 'board' | 'empty'
  activeTab: 'overview',
  swarms: [],
  models: [],
  swarmId: '',
  snapshot: null,
  lastOk: 0,
  sseConnected: false,
  pollTimer: null,
  sse: null,
  lightbox: { frames: [], index: 0, swarmId: '' },
};

const els = {
  swarmSelect: document.getElementById('swarm-select'),
  swarmTitle: document.getElementById('swarm-title'),
  swarmLive: document.getElementById('swarm-live'),
  swarmMeta: document.getElementById('swarm-meta'),
  btnRunDemo: document.getElementById('btn-run-demo'),
  btnEmptyDemo: document.getElementById('btn-empty-demo'),
  btnEmptyRefresh: document.getElementById('btn-empty-refresh'),
  btnTheme: document.getElementById('btn-theme'),
  tabButtons: Array.from(document.querySelectorAll('.tab-btn')),
  badgeOverview: document.getElementById('badge-overview'),
  countFeed: document.getElementById('count-feed'),
  countMembers: document.getElementById('count-members'),
  stateLoading: document.getElementById('state-loading'),
  stateEmpty: document.getElementById('state-empty'),
  stateBoard: document.getElementById('state-board'),
  panels: {
    overview: document.getElementById('panel-overview'),
    feed: document.getElementById('panel-feed'),
    members: document.getElementById('panel-members'),
    graph: document.getElementById('panel-graph'),
    raw: document.getElementById('panel-raw'),
  },
  lightbox: document.getElementById('lightbox'),
  lightboxImg: document.getElementById('lightbox-img'),
  lightboxSeq: document.getElementById('lightbox-seq'),
  lightboxCaption: document.getElementById('lightbox-caption'),
  lightboxCounter: document.getElementById('lightbox-counter'),
  lightboxPrev: document.getElementById('lightbox-prev'),
  lightboxNext: document.getElementById('lightbox-next'),
  lightboxClose: document.getElementById('lightbox-close'),
  actionModal: document.getElementById('action-modal'),
  actionModalTitle: document.getElementById('action-modal-title'),
  actionModalBody: document.getElementById('action-modal-body'),
  actionModalClose: document.getElementById('action-modal-close'),
  toastRoot: document.getElementById('toast-root'),
};

function showToast(message, kind = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${kind === 'error' ? 'toast-error' : kind === 'ok' ? 'toast-ok' : ''}`;
  el.textContent = message;
  els.toastRoot.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 3600);
}

function initTheme() {
  const saved = localStorage.getItem(THEME_KEY);
  const preferred = saved === 'light' || saved === 'dark' ? saved : 'dark';
  document.documentElement.setAttribute('data-theme', preferred);
}

function toggleTheme() {
  const current = document.documentElement.getAttribute('data-theme') || 'dark';
  const next = current === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem(THEME_KEY, next);
  overviewView.syncTheme();
}

function readUrlParams() {
  const qs = new URLSearchParams(window.location.search);
  const swarm = qs.get('swarm') || qs.get('conversationId') || '';
  const tab = qs.get('tab');
  if (swarm) state.swarmId = swarm;
  if (tab && TABS.includes(tab)) state.activeTab = tab;
}

function syncUrlParams() {
  const url = new URL(window.location.href);
  if (state.swarmId) url.searchParams.set('swarm', state.swarmId);
  else url.searchParams.delete('swarm');
  url.searchParams.set('tab', state.activeTab);
  window.history.replaceState({}, '', url.toString());
}

function setActiveTab(tab) {
  if (!TABS.includes(tab)) return;
  state.activeTab = tab;
  syncUrlParams();
  for (const btn of els.tabButtons) {
    const isActive = btn.dataset.tab === tab;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-selected', String(isActive));
  }
  for (const t of TABS) {
    els.panels[t].classList.toggle('hidden', t !== tab);
  }
  if (state.snapshot) {
    renderActiveTab();
  }
}

function jumpToSeq(seq) {
  setActiveTab('feed');
  feedView.jumpToSeq(seq);
}

// Views
const overviewView = createOverviewView({
  container: els.panels.overview,
  onJumpSeq: jumpToSeq,
  onOpenLightbox: openLightbox,
  onOpenFeed: () => setActiveTab('feed'),
  onToast: showToast,
});

const feedView = createFeedView({
  container: els.panels.feed,
  onPostMessage: async ({ agent, channel, text }) => {
    await api.postMessage({ swarm: state.swarmId, agent, channel, text });
    await pollOnce(true);
  },
  onLoadEarlier: async () => {
    const snap = state.snapshot;
    if (!snap || !(snap.messagesOffset > 0)) return;
    const firstMsg = snap.messages[0];
    const res = await api.fetchEarlierMessages({
      swarm: state.swarmId,
      before: snap.messagesOffset,
      beforeSeq: firstMsg?.seq,
      rosterKey: snap.rosterKey,
      limit: FEED_PAGE_SIZE,
    });
    if (res?.stale) {
      await pollOnce(true);
      return;
    }
    if (Array.isArray(res?.messages)) {
      const existingSeqs = new Set(snap.messages.map((m) => m.seq));
      const prepended = res.messages.filter((m) => !existingSeqs.has(m.seq));
      state.snapshot = {
        ...snap,
        messagesOffset: res.offset ?? 0,
        messages: [...prepended, ...snap.messages],
      };
      renderAllHeader();
      renderActiveTab();
    }
  },
  onOpenCreateChannel: () => openCreateChannelModal(),
  onToast: showToast,
});

const membersView = createMembersView({
  container: els.panels.members,
  onOpenAddWorker: (snap) => openAddWorkerModal(snap),
  onOpenSwitchModel: (name, currentModel) => openSwitchModelModal(name, currentModel),
  onKillWorker: async (name) => {
    if (!window.confirm(`Permanently kill worker "${name}"? Its workspace will be removed and its name cannot be reused.`)) {
      return;
    }
    try {
      await api.killWorker({ swarm: state.swarmId, name });
      showToast(`Killed worker ${name}`, 'ok');
      await pollOnce(true);
    } catch (err) {
      showToast(err.message || `Failed to kill ${name}`, 'error');
    }
  },
  onInspectTranscript: (name) => openTranscriptModal(name),
  onJumpSeq: jumpToSeq,
});

const graphView = createGraphView({
  container: els.panels.graph,
  onJumpSeq: jumpToSeq,
});

const rawView = createRawView({
  container: els.panels.raw,
  onToast: showToast,
});

// Lightbox
function openLightbox(frames, index, swarmId) {
  if (!Array.isArray(frames) || frames.length === 0) return;
  state.lightbox = { frames, index: Math.max(0, Math.min(index, frames.length - 1)), swarmId };
  renderLightbox();
  els.lightbox.classList.remove('hidden');
}

function renderLightbox() {
  const { frames, index, swarmId } = state.lightbox;
  const f = frames[index];
  if (!f) return;
  els.lightboxImg.src = api.frameUrl(swarmId, f.path);
  els.lightboxImg.alt = f.caption || f.path;
  els.lightboxSeq.textContent = `#${f.seq}`;
  els.lightboxCaption.textContent = f.caption || f.path;
  els.lightboxCounter.textContent = `${index + 1} / ${frames.length}`;
  els.lightboxPrev.disabled = index <= 0;
  els.lightboxNext.disabled = index >= frames.length - 1;
}

function closeLightbox() {
  els.lightbox.classList.add('hidden');
  els.lightboxImg.src = '';
}

// Modals
function openModal(title, html) {
  els.actionModalTitle.textContent = title;
  els.actionModalBody.innerHTML = html;
  els.actionModal.classList.remove('hidden');
}

function closeModal() {
  els.actionModal.classList.add('hidden');
  els.actionModalBody.innerHTML = '';
}

function openAddWorkerModal(snapshot) {
  const channels = (snapshot?.channels || []).filter((c) => c.name !== 'main' && !c.archived);
  const members = snapshot?.members || [];
  openModal(
    'Add Worker',
    `
    <form id="form-add-worker" class="form-grid">
      <div class="form-row-2">
        <div class="form-field">
          <label for="aw-name">Worker name *</label>
          <input id="aw-name" class="input mono" required pattern="^[a-z0-9][a-z0-9_-]{0,23}$" placeholder="e.g. parser" />
        </div>
        <div class="form-field">
          <label for="aw-workspace">Workspace mode</label>
          <select id="aw-workspace" class="select">
            <option value="inherit">inherit (shared copy)</option>
            <option value="share">share (git worktree)</option>
            <option value="branch">branch (isolated clone)</option>
          </select>
        </div>
      </div>
      <div class="form-row-2">
        <div class="form-field">
          <label for="aw-model">Model (optional)</label>
          <input id="aw-model" class="input mono" list="swarm-models-list" placeholder="inherit coordinator model" />
        </div>
        <div class="form-field">
          <label for="aw-fork">Fork from (optional)</label>
          <select id="aw-fork" class="select">
            <option value="">Start fresh</option>
            ${members.map((m) => `<option value="${escapeHtml(m.name)}">${escapeHtml(m.name)}</option>`).join('')}
          </select>
        </div>
      </div>
      ${renderModelsDatalist()}
      ${
        channels.length > 0
          ? `
        <div class="form-field">
          <label>Channels (optional)</label>
          <div style="display:flex;gap:10px;flex-wrap:wrap;">
            ${channels
              .map(
                (c) => `
              <label style="display:inline-flex;align-items:center;gap:4px;font-weight:400;">
                <input type="checkbox" name="aw-ch" value="${escapeHtml(c.name)}" /> #${escapeHtml(c.name)}
              </label>
            `,
              )
              .join('')}
          </div>
        </div>
      `
          : ''
      }
      <div class="form-field">
        <label for="aw-brief">Assignment brief *</label>
        <textarea id="aw-brief" class="textarea" required rows="4" placeholder="What this worker owns and what done looks like..."></textarea>
      </div>
      <div class="form-actions">
        <button type="button" class="btn btn-ghost" data-cancel-modal>Cancel</button>
        <button type="submit" class="btn btn-primary">Spawn Worker</button>
      </div>
    </form>
  `,
  );

  els.actionModalBody.querySelector('[data-cancel-modal]')?.addEventListener('click', closeModal);
  els.actionModalBody.querySelector('#form-add-worker')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = els.actionModalBody.querySelector('#aw-name').value.trim();
    const brief = els.actionModalBody.querySelector('#aw-brief').value.trim();
    const workspace = els.actionModalBody.querySelector('#aw-workspace').value;
    const model = els.actionModalBody.querySelector('#aw-model').value.trim();
    const fork = els.actionModalBody.querySelector('#aw-fork').value;
    const selectedChannels = Array.from(els.actionModalBody.querySelectorAll('input[name="aw-ch"]:checked')).map(
      (i) => i.value,
    );
    try {
      await api.addWorker({
        swarm: state.swarmId,
        name,
        brief,
        workspace,
        model: model || undefined,
        fork: fork || undefined,
        channels: selectedChannels.length ? selectedChannels : undefined,
      });
      closeModal();
      showToast(`Spawned worker @${name}`, 'ok');
      await pollOnce(true);
    } catch (err) {
      showToast(err.message || 'Failed to add worker', 'error');
    }
  });
}

function renderModelsDatalist() {
  if (!state.models.length) return '';
  return `<datalist id="swarm-models-list">${state.models
    .map((m) => {
      const id = typeof m === 'string' ? m : m.id;
      const label = typeof m === 'string' ? m : `${m.display_name || m.id}${m.provider ? ` (${m.provider})` : ''}`;
      return `<option value="${escapeHtml(id)}">${escapeHtml(label)}</option>`;
    })
    .join('')}</datalist>`;
}

function openSwitchModelModal(name, currentModel) {
  openModal(
    `Switch Model — ${name}`,
    `
    <form id="form-switch-model" class="form-grid">
      <div class="form-field">
        <label for="sm-model">Target model ID *</label>
        <input id="sm-model" class="input mono" list="swarm-models-list" required value="${escapeHtml(currentModel)}" placeholder="e.g. claude-sonnet-4, gpt-4o, gemini-2.5-pro" />
      </div>
      ${renderModelsDatalist()}
      <div class="form-actions">
        <button type="button" class="btn btn-ghost" data-cancel-modal>Cancel</button>
        <button type="submit" class="btn btn-primary">Switch Model</button>
      </div>
    </form>
  `,
  );

  els.actionModalBody.querySelector('[data-cancel-modal]')?.addEventListener('click', closeModal);
  els.actionModalBody.querySelector('#form-switch-model')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const model = els.actionModalBody.querySelector('#sm-model').value.trim();
    if (!model) return;
    try {
      await api.switchModel({ swarm: state.swarmId, name, model });
      closeModal();
      showToast(`Switched ${name} to ${model}`, 'ok');
      await pollOnce(true);
    } catch (err) {
      showToast(err.message || 'Failed to switch model', 'error');
    }
  });
}

function openCreateChannelModal() {
  openModal(
    'Create Topic Channel',
    `
    <form id="form-create-channel" class="form-grid">
      <div class="form-field">
        <label for="cc-name">Channel name *</label>
        <input id="cc-name" class="input mono" required pattern="^[a-z][a-z0-9-]{0,23}$" placeholder="e.g. backend, review" />
      </div>
      <div class="form-field">
        <label for="cc-topic">Topic (optional)</label>
        <input id="cc-topic" class="input" placeholder="Short description of this channel" />
      </div>
      <div class="form-actions">
        <button type="button" class="btn btn-ghost" data-cancel-modal>Cancel</button>
        <button type="submit" class="btn btn-primary">Create Channel</button>
      </div>
    </form>
  `,
  );

  els.actionModalBody.querySelector('[data-cancel-modal]')?.addEventListener('click', closeModal);
  els.actionModalBody.querySelector('#form-create-channel')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const channel = els.actionModalBody.querySelector('#cc-name').value.trim();
    const topic = els.actionModalBody.querySelector('#cc-topic').value.trim();
    try {
      await api.channelAction({ swarm: state.swarmId, op: 'create', channel, topic });
      closeModal();
      showToast(`Created #${channel}`, 'ok');
      await pollOnce(true);
    } catch (err) {
      showToast(err.message || 'Failed to create channel', 'error');
    }
  });
}

async function openTranscriptModal(name) {
  openModal(`Transcript — ${name}`, `<div class="center-state"><div class="spinner"></div><p class="muted">Loading transcript...</p></div>`);
  try {
    const res = await api.fetchConversation(name, state.swarmId);
    const steps = Array.isArray(res?.steps) ? res.steps : [];
    if (steps.length === 0) {
      els.actionModalBody.innerHTML = `<p class="muted">No conversation steps recorded yet for ${escapeHtml(name)}.</p>`;
      return;
    }
    els.actionModalBody.innerHTML = `
      <div style="max-height:60vh;overflow-y:auto;display:flex;flex-direction:column;gap:8px;">
        ${steps
          .map(
            (s, i) => `
          <div style="padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg-subtle);font-size:12px;">
            <div style="display:flex;justify-content:space-between;margin-bottom:4px;">
              <span class="mono" style="font-weight:600;">#${i + 1} ${escapeHtml(s.role || s.type || 'step')}</span>
              <span class="muted mono">${escapeHtml(s.time || s.ts || '')}</span>
            </div>
            <pre class="raw-pre" style="font-size:11.5px;">${escapeHtml(typeof s.content === 'string' ? s.content : JSON.stringify(s, null, 2))}</pre>
          </div>
        `,
          )
          .join('')}
      </div>
    `;
  } catch (err) {
    els.actionModalBody.innerHTML = `<p style="color:var(--red);">${escapeHtml(err.message || 'Failed to load transcript')}</p>`;
  }
}

// Rendering
function setViewState(view) {
  state.view = view;
  els.stateLoading.classList.toggle('hidden', view !== 'loading');
  els.stateEmpty.classList.toggle('hidden', view !== 'empty');
  els.stateBoard.classList.toggle('hidden', view !== 'board');
}

function renderSwarmSwitcher() {
  if (state.swarms.length === 0) {
    els.swarmSelect.innerHTML = `<option value="">No swarms</option>`;
    return;
  }
  els.swarmSelect.innerHTML = state.swarms
    .map(
      (s) =>
        `<option value="${escapeHtml(s.swarm_id)}" ${s.swarm_id === state.swarmId ? 'selected' : ''}>${escapeHtml(s.title || s.swarm_id)} (#${s.head ?? 0})</option>`,
    )
    .join('');
}

function updateLiveIndicator() {
  const pill = els.swarmLive;
  const label = pill.querySelector('.live-label');
  const staleThreshold = POLL_MS * 4;
  const age = state.lastOk ? Date.now() - state.lastOk : Infinity;

  pill.classList.remove('live-ok', 'live-stale', 'live-connecting');
  if (state.sseConnected) {
    pill.classList.add('live-ok');
    label.textContent = 'Live · SSE';
  } else if (age <= staleThreshold) {
    pill.classList.add('live-ok');
    label.textContent = 'Live';
  } else if (state.lastOk > 0) {
    pill.classList.add('live-stale');
    label.textContent = 'Stale';
  } else {
    pill.classList.add('live-connecting');
    label.textContent = 'Connecting';
  }
}

function renderAllHeader() {
  const snap = state.snapshot;
  if (!snap) return;
  const members = snap.members || [];
  const active = members.filter((m) => normalizeStatus(m) === 'working').length;
  const waiting = members.filter((m) => normalizeStatus(m) === 'waiting').length;
  const killed = members.filter((m) => normalizeStatus(m) === 'killed').length;
  const liveCount = members.length - killed;
  const msgCount = (snap.messages || []).filter((m) => !m.control).length + (snap.messagesOffset || 0);
  const attnCount = (snap.systemAttention || []).length + (snap.view?.json?.attention || []).length;

  els.swarmTitle.textContent = snap.title || snap.id || 'Antigravity Swarm';
  document.title = `${snap.title || 'Swarm'} — Antigravity Swarm`;

  els.swarmMeta.innerHTML = `
    <span class="meta-stat"><span class="status-dot working"></span> ${active} active</span>
    <span class="meta-stat"><span class="status-dot waiting"></span> ${waiting} waiting</span>
    ${killed > 0 ? `<span class="meta-stat muted">${killed} killed</span>` : ''}
    <span class="meta-stat mono muted">#${snap.head || 0}</span>
  `;

  els.countFeed.textContent = String(msgCount);
  els.countMembers.textContent = String(liveCount);
  els.badgeOverview.textContent = String(attnCount);
  els.badgeOverview.classList.toggle('hidden', attnCount === 0);

  updateLiveIndicator();
}

function renderActiveTab() {
  const snap = state.snapshot;
  if (!snap) return;
  if (state.activeTab === 'overview') overviewView.render(snap);
  else if (state.activeTab === 'feed') feedView.render(snap);
  else if (state.activeTab === 'members') membersView.render(snap);
  else if (state.activeTab === 'graph') graphView.render(snap);
  else if (state.activeTab === 'raw') rawView.ensureLoaded(snap);
}

// Dual Transport: ETag + Delta Polling + SSE
function closeSse() {
  if (state.sse) {
    state.sse.close();
    state.sse = null;
  }
  state.sseConnected = false;
}

function connectSse() {
  closeSse();
  if (!state.swarmId) return;
  const es = api.openEvents(state.swarmId, state.snapshot?.head ?? 0);
  if (!es) return;
  state.sse = es;

  es.onopen = () => {
    state.sseConnected = true;
    state.lastOk = Date.now();
    updateLiveIndicator();
  };

  es.onmessage = (ev) => {
    state.lastOk = Date.now();
    state.sseConnected = true;
    updateLiveIndicator();
    try {
      const payload = JSON.parse(ev.data);
      handleSseEvent(payload);
    } catch {
      // Ignore non-JSON heartbeat
    }
  };

  es.onerror = () => {
    state.sseConnected = false;
    updateLiveIndicator();
  };
}

function handleSseEvent(ev) {
  if (!ev || typeof ev !== 'object') return;
  if (ev.type === 'heartbeat') return;
  if (ev.type === 'snapshot' && ev.data) {
    applySnapshot(ev.data);
    return;
  }
  if (ev.type === 'message' && ev.message && state.snapshot) {
    const exists = state.snapshot.messages.some((m) => m.seq === ev.message.seq);
    if (!exists) {
      state.snapshot = {
        ...state.snapshot,
        head: Math.max(state.snapshot.head || 0, ev.message.seq),
        messages: [...state.snapshot.messages, ev.message],
      };
      renderAllHeader();
      renderActiveTab();
    }
    pollOnce(false);
    return;
  }
  if (ev.type === 'title_update' && state.snapshot && typeof ev.title === 'string') {
    state.snapshot = { ...state.snapshot, title: ev.title };
    renderAllHeader();
    return;
  }
  if (ev.type === 'plan_update' && state.snapshot) {
    state.snapshot = { ...state.snapshot, plan: ev.plan };
    if (state.activeTab === 'overview') renderActiveTab();
    return;
  }
  pollOnce(false);
}

function applySnapshot(incoming) {
  state.lastOk = Date.now();
  if (!incoming || incoming.swarm === null) {
    state.snapshot = null;
    setViewState('empty');
    updateLiveIndicator();
    return;
  }
  if (incoming.unchanged) {
    updateLiveIndicator();
    return;
  }
  const prevSwarmId = state.swarmId;
  state.snapshot = mergeDeltaSnapshot(state.snapshot, incoming);
  state.swarmId = state.snapshot.id || state.snapshot.swarm || state.swarmId;
  setViewState('board');
  renderAllHeader();
  renderActiveTab();
  if (state.swarmId && state.swarmId !== prevSwarmId) {
    syncUrlParams();
    connectSse();
  }
}

async function refreshSwarmsList() {
  try {
    const { swarms, default_swarm_id } = await api.listSwarms();
    state.swarms = swarms;
    if (!state.swarmId && default_swarm_id) {
      state.swarmId = default_swarm_id;
    } else if (state.swarmId && swarms.length > 0 && !swarms.some((s) => s.swarm_id === state.swarmId)) {
      state.swarmId = default_swarm_id || swarms[0].swarm_id;
    }
    renderSwarmSwitcher();
  } catch {
    // Keep existing list on transient error
  }
}

async function pollOnce(forceFull = false) {
  try {
    const snap = state.snapshot;
    const known = snap ? (snap.messagesOffset || 0) + (snap.messages?.length || 0) : 0;
    const incoming = await api.fetchSnapshot({
      swarm: state.swarmId || undefined,
      etag: forceFull ? undefined : snap?.etag,
      since: forceFull ? undefined : snap?.head,
      known: forceFull ? undefined : known,
      rosterKey: forceFull ? undefined : snap?.rosterKey,
      viewKey: forceFull ? undefined : snap?.viewKey,
      tail: FEED_PAGE_SIZE,
      omitRaw: true,
    });
    applySnapshot(incoming);
    if (!state.sse && state.swarmId) {
      connectSse();
    }
  } catch {
    updateLiveIndicator();
  }
}

function scheduleNextPoll() {
  clearTimeout(state.pollTimer);
  const delay = document.hidden
    ? HIDDEN_POLL_MS
    : state.view === 'board'
      ? POLL_MS
      : IDLE_POLL_MS;
  state.pollTimer = setTimeout(async () => {
    await pollOnce(false);
    if (state.view !== 'board' || state.swarms.length === 0) {
      await refreshSwarmsList();
    }
    scheduleNextPoll();
  }, delay);
}

async function handleRunDemo() {
  els.btnRunDemo.disabled = true;
  if (els.btnEmptyDemo) els.btnEmptyDemo.disabled = true;
  try {
    const res = await api.runDemo({});
    showToast(`Live demo started: ${res.title || res.swarm_id}`, 'ok');
    if (res.swarm_id) {
      state.swarmId = res.swarm_id;
      state.snapshot = null;
      syncUrlParams();
      closeSse();
    }
    await refreshSwarmsList();
    await pollOnce(true);
    connectSse();
  } catch (err) {
    showToast(err.message || 'Failed to launch demo swarm', 'error');
  } finally {
    els.btnRunDemo.disabled = false;
    if (els.btnEmptyDemo) els.btnEmptyDemo.disabled = false;
  }
}

// Event Listeners
function bindGlobalEvents() {
  els.btnTheme.addEventListener('click', toggleTheme);
  els.btnRunDemo.addEventListener('click', handleRunDemo);
  els.btnEmptyDemo?.addEventListener('click', handleRunDemo);
  els.btnEmptyRefresh?.addEventListener('click', async () => {
    await refreshSwarmsList();
    await pollOnce(true);
  });

  els.swarmSelect.addEventListener('change', async (e) => {
    const nextId = e.target.value;
    if (!nextId || nextId === state.swarmId) return;
    state.swarmId = nextId;
    state.snapshot = null;
    syncUrlParams();
    closeSse();
    setViewState('loading');
    await pollOnce(true);
    connectSse();
  });

  els.tabButtons.forEach((btn, idx) => {
    btn.addEventListener('click', () => setActiveTab(btn.dataset.tab));
    btn.addEventListener('keydown', (e) => {
      let nextIdx = -1;
      if (e.key === 'ArrowRight') nextIdx = (idx + 1) % els.tabButtons.length;
      else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + els.tabButtons.length) % els.tabButtons.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = els.tabButtons.length - 1;
      if (nextIdx >= 0) {
        e.preventDefault();
        els.tabButtons[nextIdx].focus();
        setActiveTab(els.tabButtons[nextIdx].dataset.tab);
      }
    });
  });

  els.lightboxPrev.addEventListener('click', () => {
    if (state.lightbox.index > 0) {
      state.lightbox.index -= 1;
      renderLightbox();
    }
  });
  els.lightboxNext.addEventListener('click', () => {
    if (state.lightbox.index < state.lightbox.frames.length - 1) {
      state.lightbox.index += 1;
      renderLightbox();
    }
  });
  els.lightboxClose.addEventListener('click', closeLightbox);
  els.lightbox.addEventListener('click', (e) => {
    if (e.target === els.lightbox) closeLightbox();
  });

  els.actionModalClose.addEventListener('click', closeModal);
  els.actionModal.addEventListener('click', (e) => {
    if (e.target === els.actionModal) closeModal();
  });

  document.addEventListener('keydown', (e) => {
    if (!els.lightbox.classList.contains('hidden')) {
      if (e.key === 'Escape') closeLightbox();
      else if (e.key === 'ArrowLeft' && state.lightbox.index > 0) {
        state.lightbox.index -= 1;
        renderLightbox();
      } else if (e.key === 'ArrowRight' && state.lightbox.index < state.lightbox.frames.length - 1) {
        state.lightbox.index += 1;
        renderLightbox();
      }
    } else if (!els.actionModal.classList.contains('hidden') && e.key === 'Escape') {
      closeModal();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      pollOnce(false);
    }
    scheduleNextPoll();
  });
}

async function boot() {
  initTheme();
  readUrlParams();
  bindGlobalEvents();
  setActiveTab(state.activeTab);
  api.listModels(true).then((models) => {
    state.models = models;
  }).catch(() => {});
  await refreshSwarmsList();
  await pollOnce(true);
  scheduleNextPoll();
}

boot();
