import {
  escapeHtml,
  formatRelativeTime,
  memberLastPostSeq,
  normalizeStatus,
  statusLabel,
} from '../lib/format.js';

const STATUS_ORDER = {
  working: 0,
  waiting: 1,
  stopped: 2,
  killed: 3,
};

export function createMembersView({
  container,
  onOpenAddWorker,
  onOpenSwitchModel,
  onKillWorker,
  onInspectTranscript,
  onJumpSeq,
}) {
  let showKilled = false;

  function sortMembers(members) {
    return [...members].sort((a, b) => {
      const sa = STATUS_ORDER[normalizeStatus(a)] ?? 9;
      const sb = STATUS_ORDER[normalizeStatus(b)] ?? 9;
      if (sa !== sb) return sa - sb;
      if (a.role === 'coordinator' && b.role !== 'coordinator') return -1;
      if (b.role === 'coordinator' && a.role !== 'coordinator') return 1;
      return String(a.name).localeCompare(String(b.name));
    });
  }

  function render(snapshot) {
    const allMembers = sortMembers(Array.isArray(snapshot.members) ? snapshot.members : []);
    const messages = Array.isArray(snapshot.messages) ? snapshot.messages : [];
    const killedMembers = allMembers.filter((m) => normalizeStatus(m) === 'killed');
    const visibleMembers = showKilled ? allMembers : allMembers.filter((m) => normalizeStatus(m) !== 'killed');

    const activeCount = allMembers.filter((m) => normalizeStatus(m) === 'working').length;
    const waitingCount = allMembers.filter((m) => normalizeStatus(m) === 'waiting').length;
    const stoppedCount = allMembers.filter((m) => normalizeStatus(m) === 'stopped').length;

    container.innerHTML = `
      <div class="members-container">
        <div class="members-toolbar">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
            <span class="status-badge working"><span class="status-dot working"></span> ${activeCount} Active</span>
            <span class="status-badge waiting"><span class="status-dot waiting"></span> ${waitingCount} Waiting</span>
            ${stoppedCount > 0 ? `<span class="status-badge stopped"><span class="status-dot stopped"></span> ${stoppedCount} Stopped</span>` : ''}
            ${
              killedMembers.length > 0
                ? `<button type="button" class="btn btn-ghost btn-xs" id="btn-toggle-killed" data-testid="swarm-members-show-killed">
                    ${showKilled ? 'Hide' : 'Show'} killed (${killedMembers.length})
                  </button>`
                : ''
            }
          </div>
          <div style="display:flex;align-items:center;gap:8px;">
            <button type="button" class="btn btn-primary btn-sm" id="btn-add-worker" data-testid="members-add-btn">+ Add Worker</button>
          </div>
        </div>

        ${
          visibleMembers.length === 0
            ? `<div class="card muted">No live members in this swarm.</div>`
            : `
          <div class="members-grid">
            ${visibleMembers
              .map((m) => {
                const st = normalizeStatus(m);
                const lastSeq = memberLastPostSeq(m, messages);
                const channels = Array.isArray(m.channels) && m.channels.length > 0 ? m.channels : ['main'];
                const canControl = m.role !== 'coordinator' && st !== 'killed';
                const canSwitchModel = st !== 'killed';
                const wsMode = m.workspace_mode || 'inherit';
                const wsPath = m.workspace || '—';
                const wakeInfo =
                  st === 'waiting' && m.wake_mode
                    ? `${m.wake_mode} after #${m.wait_since ?? 0}`
                    : m.activity || '—';

                return `
                <article class="card member-card ${st === 'killed' ? 'is-killed' : ''}" data-member="${escapeHtml(m.name)}">
                  <div class="member-top">
                    <div class="member-name-row">
                      <span class="status-dot ${st}"></span>
                      <span class="member-name">${escapeHtml(m.name)}</span>
                      <span class="role-pill ${escapeHtml(m.role || 'worker')}">${escapeHtml(m.role || 'worker')}</span>
                    </div>
                    <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;justify-content:flex-end;">
                      <span class="status-badge ${st}">${escapeHtml(statusLabel(st))}</span>
                      ${m.quota_paused ? `<span class="status-badge blocked" title="${escapeHtml(m.quota_error || 'Quota exhausted')}">Quota Paused</span>` : ''}
                    </div>
                  </div>

                  <div class="member-kv">
                    <span class="member-k">Model</span>
                    <span class="member-v mono" title="${escapeHtml(m.model || '—')}">${escapeHtml(m.model || '—')}</span>

                    <span class="member-k">Channels</span>
                    <span class="member-v mono">${escapeHtml(channels.map((c) => (c === '*' ? '*' : `#${c}`)).join(', '))}</span>

                    <span class="member-k">Workspace</span>
                    <span class="member-v mono" title="${escapeHtml(wsPath)}">
                      <span class="role-pill" style="margin-right:5px;">${escapeHtml(wsMode)}</span>${escapeHtml(wsPath)}
                    </span>

                    <span class="member-k">Cursors</span>
                    <span class="member-v mono">
                      read #${m.last_read_seq ?? 0} &middot; last post ${
                        lastSeq
                          ? `<a href="#seq-${lastSeq}" class="seq-pill" data-jump-seq="${lastSeq}">#${lastSeq}</a>`
                          : '—'
                      }${m.lastPostTime ? ` (${escapeHtml(formatRelativeTime(m.lastPostTime))})` : ''}
                    </span>

                    <span class="member-k">Activity</span>
                    <span class="member-v" title="${escapeHtml(wakeInfo)}">
                      ${escapeHtml(wakeInfo)}${m.unread > 0 ? ` &middot; ${m.unread} unread` : ''}${m.posts > 0 ? ` &middot; ${m.posts} posts` : ''}
                    </span>
                  </div>

                  <div class="member-actions">
                    <button type="button" class="btn btn-ghost btn-xs" data-action-transcript="${escapeHtml(m.name)}">Transcript</button>
                    ${
                      canSwitchModel
                        ? `<button type="button" class="btn btn-secondary btn-xs" data-action-model="${escapeHtml(m.name)}" data-current-model="${escapeHtml(m.model || '')}">Switch Model</button>`
                        : ''
                    }
                    ${
                      canControl
                        ? `<button type="button" class="btn btn-danger btn-xs" data-action-kill="${escapeHtml(m.name)}">Kill</button>`
                        : ''
                    }
                  </div>
                </article>
              `;
              })
              .join('')}
          </div>
        `
        }
      </div>
    `;

    container.querySelector('#btn-toggle-killed')?.addEventListener('click', () => {
      showKilled = !showKilled;
      render(snapshot);
    });

    container.querySelector('#btn-add-worker')?.addEventListener('click', () => {
      onOpenAddWorker?.(snapshot);
    });

    container.querySelectorAll('[data-action-model]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const name = btn.getAttribute('data-action-model');
        const currentModel = btn.getAttribute('data-current-model') || '';
        onOpenSwitchModel?.(name, currentModel, snapshot);
      });
    });

    container.querySelectorAll('[data-action-kill]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const name = btn.getAttribute('data-action-kill');
        if (name) onKillWorker?.(name);
      });
    });

    container.querySelectorAll('[data-action-transcript]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const name = btn.getAttribute('data-action-transcript');
        if (name) onInspectTranscript?.(name);
      });
    });

    container.querySelectorAll('[data-jump-seq]').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.preventDefault();
        const seq = Number(el.getAttribute('data-jump-seq'));
        if (Number.isInteger(seq) && seq > 0) onJumpSeq?.(seq);
      });
    });
  }

  return { render };
}
