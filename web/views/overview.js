import { api } from '../lib/api.js';
import {
  briefSummaryOf,
  deriveThreadState,
  deriveWorkerState,
  escapeHtml,
  formatRelativeTime,
  isSwarmFinished,
  memberLastPostSeq,
  normalizeStatus,
} from '../lib/format.js';

const NARRATOR_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'";

const THREAD_ORDER = {
  blocked: 0,
  failed: 1,
  active: 2,
  review: 3,
  queued: 4,
  stopped: 5,
  done: 6,
};

export function createOverviewView({ container, onJumpSeq, onOpenLightbox, onOpenFeed, onToast }) {
  let showSingleFrame = false;
  let showNarrator = true;
  let lastViewHtml = null;
  let narratorIframe = null;
  let narratorReady = false;
  let narratorError = null;
  let narratorWatchdog = null;
  let lastSnapshot = null;

  function currentThemeTokens() {
    const style = getComputedStyle(document.documentElement);
    const scheme = document.documentElement.getAttribute('data-theme') || 'dark';
    const keys = ['--bg', '--bg-elevated', '--bg-surface', '--border', '--text', '--text-secondary', '--text-muted', '--accent', '--green', '--amber', '--red'];
    const tokens = {};
    for (const k of keys) tokens[k] = style.getPropertyValue(k).trim();
    return { scheme, tokens };
  }

  function postToNarrator(msg) {
    if (!narratorIframe || !narratorIframe.contentWindow) return;
    try {
      narratorIframe.contentWindow.postMessage(msg, '*');
    } catch {
      // Ignore cross-frame postMessage errors if detached
    }
  }

  function handleFrameMessage(event) {
    if (!narratorIframe || event.source !== narratorIframe.contentWindow) return;
    const raw = event.data;
    if (!raw || typeof raw !== 'object') return;
    try {
      if (JSON.stringify(raw).length > 8192) return;
    } catch {
      return;
    }

    if (raw.type === 'READY') {
      narratorReady = true;
      clearTimeout(narratorWatchdog);
      postToNarrator({ type: 'THEME', ...currentThemeTokens() });
      if (lastSnapshot) {
        postToNarrator({
          type: 'DATA_UPDATE',
          view: lastSnapshot.view?.json || lastSnapshot.view || null,
          meta: { swarm: lastSnapshot.id || lastSnapshot.swarm, head: lastSnapshot.head },
        });
      }
    } else if (raw.type === 'RENDERED') {
      clearTimeout(narratorWatchdog);
      const h = Number(raw.height);
      if (Number.isFinite(h) && h >= 120 && h <= 20000 && narratorIframe) {
        narratorIframe.style.height = `${Math.round(h)}px`;
      }
    } else if (raw.type === 'ERROR') {
      clearTimeout(narratorWatchdog);
      narratorError = String(raw.message || 'Narrator view error');
      if (lastSnapshot) render(lastSnapshot);
    } else if (raw.type === 'NAVIGATE' && raw.action) {
      if (raw.action.type === 'board_post' && raw.action.target) {
        const seq = Number(String(raw.action.target).replace(/^#/, ''));
        if (Number.isInteger(seq) && seq > 0) onJumpSeq(seq);
      }
    } else if (raw.type === 'FEEDBACK_INTENT' && typeof raw.target_id === 'string') {
      if (/^[a-z0-9-]{1,40}$/.test(raw.target_id)) {
        const text = `user feedback on card ${raw.target_id}: `;
        navigator.clipboard?.writeText(text).catch(() => {});
        onToast?.(`Copied feedback prefix for ${raw.target_id}`, 'ok');
      }
    }
  }

  window.addEventListener('message', handleFrameMessage);

  function buildSrcDoc(html) {
    const cspTag = `<meta http-equiv="Content-Security-Policy" content="${NARRATOR_CSP}">`;
    if (/<head[\s>]/i.test(html)) {
      return html.replace(/<head([^>]*)>/i, `<head$1>${cspTag}`);
    }
    return `<!doctype html><html><head>${cspTag}</head><body>${html}</body></html>`;
  }

  function buildThreads(snapshot) {
    const plan = snapshot.plan || null;
    const members = snapshot.members || [];
    const messages = snapshot.messages || [];
    const memberByName = new Map(members.map((m) => [m.name, m]));
    const closed = isSwarmFinished(snapshot);

    if (plan && Array.isArray(plan.threads) && plan.threads.length > 0) {
      const threads = plan.threads.slice(0, 12).map((t, idx) => {
        const taskNames = Array.isArray(t.tasks) ? t.tasks : [];
        const items = taskNames.map((workerName) => {
          const m = memberByName.get(workerName);
          const state = deriveWorkerState(m, messages, closed);
          const desc = (plan.tasks && plan.tasks[workerName]) || briefSummaryOf(workerName, messages) || 'Assigned task';
          const lastSeq = memberLastPostSeq(m, messages);
          return { workerName, member: m, state, desc, lastSeq };
        });
        const threadState = deriveThreadState(items.map((x) => x.state));
        return {
          id: t.id || `t${idx + 1}`,
          title: t.title || `Workstream ${idx + 1}`,
          goal: t.goal || '',
          state: threadState,
          items,
        };
      });
      threads.sort((a, b) => (THREAD_ORDER[a.state] ?? 9) - (THREAD_ORDER[b.state] ?? 9));
      return threads;
    }

    const workers = members.filter((m) => m.role !== 'coordinator' && m.role !== 'monitor' && m.role !== 'narrator');
    if (workers.length === 0) return [];
    const items = workers.map((m) => ({
      workerName: m.name,
      member: m,
      state: deriveWorkerState(m, messages, closed),
      desc: (plan?.tasks && plan.tasks[m.name]) || briefSummaryOf(m.name, messages) || 'Active swarm worker',
      lastSeq: memberLastPostSeq(m, messages),
    }));
    return [
      {
        id: 'default-team',
        title: 'Active Workers',
        goal: 'Live task status derived from roster and message board.',
        state: deriveThreadState(items.map((x) => x.state)),
        items,
      },
    ];
  }

  function render(snapshot) {
    lastSnapshot = snapshot;
    const swarmId = snapshot.id || snapshot.swarm || '';
    const plan = snapshot.plan || null;
    const members = snapshot.members || [];
    const messages = snapshot.messages || [];
    const frames = Array.isArray(snapshot.frames) ? snapshot.frames : [];
    const closed = isSwarmFinished(snapshot);

    const activeCount = members.filter((m) => normalizeStatus(m) === 'working').length;
    const waitingCount = members.filter((m) => normalizeStatus(m) === 'waiting').length;
    const nonControlCount = messages.filter((m) => !m.control).length + (snapshot.messagesOffset || 0);

    const attention = [
      ...(Array.isArray(snapshot.systemAttention) ? snapshot.systemAttention : []),
      ...(Array.isArray(snapshot.view?.json?.attention) ? snapshot.view.json.attention : []),
    ];

    const narratorHtml =
      typeof snapshot.view?.html === 'string' && snapshot.view.html.trim().length > 0
        ? snapshot.view.html
        : typeof snapshot.viewHtml === 'string' && snapshot.viewHtml.trim().length > 0
          ? snapshot.viewHtml
          : null;

    const goalTitle = plan?.goal?.title || snapshot.title || 'Swarm Overview';
    const goalLine =
      plan?.goal?.line ||
      (closed
        ? 'Coordinator marked this swarm complete.'
        : 'Live coordination status derived from board messages and worker states.');

    const threads = buildThreads(snapshot);
    const shouldShowReel = frames.length >= 2 || (frames.length === 1 && showSingleFrame);

    container.innerHTML = `
      <div class="overview-container">
        <div class="card goal-card">
          <div>
            <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px;">
              <h2 class="goal-title">${escapeHtml(goalTitle)}</h2>
              ${closed ? '<span class="status-badge done">Finished</span>' : ''}
            </div>
            <p class="goal-line">${escapeHtml(goalLine)}</p>
          </div>
          <div class="goal-kpis">
            <div class="kpi-box">
              <div class="kpi-val">${activeCount}</div>
              <div class="kpi-lbl">Active</div>
            </div>
            <div class="kpi-box">
              <div class="kpi-val">${waitingCount}</div>
              <div class="kpi-lbl">Waiting</div>
            </div>
            <div class="kpi-box">
              <div class="kpi-val">${nonControlCount}</div>
              <div class="kpi-lbl">Posts</div>
            </div>
            <div class="kpi-box">
              <div class="kpi-val">#${snapshot.head || 0}</div>
              <div class="kpi-lbl">Head</div>
            </div>
          </div>
        </div>

        ${
          attention.length > 0
            ? `
          <section>
            <div class="section-header">
              <h3 class="section-title">Needs Attention (${attention.length})</h3>
            </div>
            <div class="attention-list">
              ${attention
                .map(
                  (item) => `
                <div class="attention-item ${item.severity === 'high' ? 'sev-high' : ''}">
                  <div>
                    <div class="attention-title">${escapeHtml(item.title || item.kind || 'Attention')}</div>
                    ${item.why ? `<div class="attention-why">${escapeHtml(item.why)}</div>` : ''}
                  </div>
                  <span class="role-pill">${escapeHtml(item.kind || 'notice')}</span>
                </div>
              `,
                )
                .join('')}
            </div>
          </section>
        `
            : ''
        }

        ${
          narratorHtml
            ? `
          <section class="card narrator-card">
            <div class="narrator-bar">
              <div style="display:flex;align-items:center;gap:8px;">
                <span class="section-title">Narrator View (Sandboxed)</span>
                ${narratorError ? `<span class="status-badge failed">${escapeHtml(narratorError)}</span>` : ''}
              </div>
              <button type="button" class="btn btn-ghost btn-xs" data-toggle-narrator>
                ${showNarrator ? 'Hide' : 'Show'}
              </button>
            </div>
            ${showNarrator ? '<div id="narrator-host"></div>' : ''}
          </section>
        `
            : ''
        }

        <section>
          <div class="section-header">
            <h3 class="section-title">Workstreams (${threads.length})</h3>
            <button type="button" class="btn btn-ghost btn-xs" data-open-feed>Open Board Feed &rarr;</button>
          </div>
          ${
            threads.length === 0
              ? `<div class="card muted">No workers or plan threads yet. Add a worker in the Members tab or run the Live Demo.</div>`
              : `
            <div class="threads-grid">
              ${threads
                .map(
                  (thread) => `
                <article class="card thread-card">
                  <div class="thread-head">
                    <div>
                      <h4 class="thread-title">${escapeHtml(thread.title)}</h4>
                      ${thread.goal ? `<p class="thread-goal">${escapeHtml(thread.goal)}</p>` : ''}
                    </div>
                    <span class="status-badge ${escapeHtml(thread.state)}">${escapeHtml(thread.state)}</span>
                  </div>
                  <div class="task-list">
                    ${thread.items
                      .map((item) => {
                        const rawSt = normalizeStatus(item.member);
                        const lastTime = item.member?.lastPostTime ? formatRelativeTime(item.member.lastPostTime) : '';
                        return `
                        <div class="task-row">
                          <div class="task-main">
                            <div class="task-top">
                              <span class="status-dot ${rawSt}"></span>
                              <span class="task-worker">${escapeHtml(item.workerName)}</span>
                              ${item.member?.model ? `<span class="muted mono" style="font-size:11px;">${escapeHtml(item.member.model)}</span>` : ''}
                            </div>
                            <div class="task-desc">${escapeHtml(item.desc)}</div>
                          </div>
                          <div class="task-meta">
                            <span class="status-badge ${escapeHtml(item.state)}">${escapeHtml(item.state)}</span>
                            ${
                              item.lastSeq
                                ? `<a href="#seq-${item.lastSeq}" class="seq-pill" data-jump-seq="${item.lastSeq}" title="Jump to #${item.lastSeq} ${escapeHtml(lastTime)}">#${item.lastSeq}</a>`
                                : ''
                            }
                          </div>
                        </div>
                      `;
                      })
                      .join('')}
                  </div>
                </article>
              `,
                )
                .join('')}
            </div>
          `
          }
        </section>

        ${
          frames.length > 0
            ? `
          <section class="card">
            <div class="section-header" style="margin-bottom:${shouldShowReel ? '12px' : '0'};">
              <h3 class="section-title">Screenshot Timeline (${frames.length})</h3>
              ${
                frames.length === 1
                  ? `<button type="button" class="btn btn-ghost btn-xs" data-toggle-single-frame>${showSingleFrame ? 'Hide' : 'Show frame'}</button>`
                  : '<span class="muted" style="font-size:12px;">Click any frame to inspect</span>'
              }
            </div>
            ${
              shouldShowReel
                ? `
              <div class="reel-grid">
                ${frames
                  .map((frame, idx) => {
                    const url = api.frameUrl(swarmId, frame.path);
                    return `
                    <div class="reel-item" data-frame-idx="${idx}" tabindex="0" role="button" aria-label="Open screenshot ${idx + 1}">
                      <img class="reel-thumb" src="${escapeHtml(url)}" alt="${escapeHtml(frame.caption || `Frame #${frame.seq}`)}" loading="lazy" />
                      <div class="reel-meta">
                        <div class="reel-caption" title="${escapeHtml(frame.caption || frame.path)}">${escapeHtml(frame.caption || frame.path.split(/[\\/]/).pop())}</div>
                        <div class="reel-foot">
                          <span>${escapeHtml(frame.agent || 'worker')}</span>
                          <a href="#seq-${frame.seq}" class="seq-pill" data-jump-seq="${frame.seq}">#${frame.seq}</a>
                        </div>
                      </div>
                    </div>
                  `;
                  })
                  .join('')}
              </div>
            `
                : ''
            }
          </section>
        `
            : ''
        }
      </div>
    `;

    container.querySelector('[data-open-feed]')?.addEventListener('click', () => onOpenFeed?.());
    container.querySelector('[data-toggle-single-frame]')?.addEventListener('click', () => {
      showSingleFrame = !showSingleFrame;
      render(snapshot);
    });
    container.querySelector('[data-toggle-narrator]')?.addEventListener('click', () => {
      showNarrator = !showNarrator;
      render(snapshot);
    });

    container.querySelectorAll('[data-jump-seq]').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const seq = Number(el.getAttribute('data-jump-seq'));
        if (Number.isInteger(seq) && seq > 0) onJumpSeq?.(seq);
      });
    });

    container.querySelectorAll('[data-frame-idx]').forEach((el) => {
      const open = () => {
        const idx = Number(el.getAttribute('data-frame-idx'));
        onOpenLightbox?.(frames, idx, swarmId);
      };
      el.addEventListener('click', open);
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          open();
        }
      });
    });

    if (narratorHtml && showNarrator) {
      const host = container.querySelector('#narrator-host');
      if (host) {
        if (!narratorIframe || lastViewHtml !== narratorHtml) {
          lastViewHtml = narratorHtml;
          narratorReady = false;
          narratorError = null;
          narratorIframe = document.createElement('iframe');
          narratorIframe.className = 'narrator-iframe';
          narratorIframe.setAttribute('sandbox', 'allow-scripts');
          narratorIframe.setAttribute('title', 'Narrator Overview');
          narratorIframe.srcdoc = buildSrcDoc(narratorHtml);
          clearTimeout(narratorWatchdog);
          narratorWatchdog = setTimeout(() => {
            if (!narratorReady) {
              narratorError = 'Narrator frame timed out (3s)';
            }
          }, 3000);
        }
        host.appendChild(narratorIframe);
        if (narratorReady) {
          postToNarrator({
            type: 'DATA_UPDATE',
            view: snapshot.view?.json || snapshot.view || null,
            meta: { swarm: swarmId, head: snapshot.head },
          });
        }
      }
    }
  }

  function syncTheme() {
    if (narratorReady) {
      postToNarrator({ type: 'THEME', ...currentThemeTokens() });
    }
  }

  function destroy() {
    window.removeEventListener('message', handleFrameMessage);
    clearTimeout(narratorWatchdog);
  }

  return { render, syncTheme, destroy };
}
