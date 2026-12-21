import { api } from '../lib/api.js';
import { escapeHtml } from '../lib/format.js';

const FILES = [
  { key: 'board', label: 'board.jsonl' },
  { key: 'members', label: 'members.json' },
  { key: 'plan', label: 'plan.json' },
  { key: 'view', label: 'view.json' },
];

export function createRawView({ container, onToast }) {
  const ui = {
    activeFile: 'board',
    search: '',
    loading: false,
    error: null,
    raw: null,
    loadedSwarm: null,
    loadedHead: -1,
  };

  async function ensureLoaded(snapshot, force = false) {
    const swarmId = snapshot.id || snapshot.swarm || '';
    const head = snapshot.head ?? 0;
    if (!force && ui.loadedSwarm === swarmId && ui.loadedHead === head && ui.raw) {
      render(snapshot);
      return;
    }
    ui.loading = true;
    ui.error = null;
    render(snapshot);
    try {
      const res = await api.fetchRaw(swarmId);
      ui.raw = res?.raw || {};
      ui.loadedSwarm = swarmId;
      ui.loadedHead = head;
    } catch (err) {
      ui.error = err.message || 'Failed to load raw swarm files';
    } finally {
      ui.loading = false;
      render(snapshot);
    }
  }

  function formatContent(key) {
    const val = ui.raw?.[key];
    if (val === undefined || val === null || val === '') return '';
    if (typeof val === 'string') return val;
    try {
      return JSON.stringify(val, null, 2);
    } catch {
      return String(val);
    }
  }

  function highlightText(text, query) {
    if (!query.trim()) return { html: escapeHtml(text), matches: 0 };
    const safe = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(safe, 'gi');
    let matches = 0;
    const html = escapeHtml(text).replace(re, (m) => {
      matches += 1;
      return `<mark class="raw-mark">${m}</mark>`;
    });
    return { html, matches };
  }

  function render(snapshot) {
    const content = formatContent(ui.activeFile);
    const { html, matches } = highlightText(content, ui.search);

    container.classList.add('raw-panel');
    container.innerHTML = `
      <div class="raw-toolbar">
        <div class="raw-tabs">
          ${FILES.map(
            (f) => `
            <button type="button" class="channel-chip ${ui.activeFile === f.key ? 'active' : ''}" data-raw-file="${f.key}">
              ${escapeHtml(f.label)}
            </button>
          `,
          ).join('')}
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <input id="raw-search" type="search" class="input" placeholder="Search raw..." value="${escapeHtml(ui.search)}" style="width:180px;padding:4px 8px;font-size:12px;" />
          ${ui.search.trim() ? `<span class="muted mono" style="font-size:11.5px;">${matches} match${matches === 1 ? '' : 'es'}</span>` : ''}
          <button type="button" class="btn btn-secondary btn-xs" id="raw-refresh">Refresh</button>
          <button type="button" class="btn btn-secondary btn-xs" id="raw-copy" data-testid="swarm-raw-copy" ${!content ? 'disabled' : ''}>Copy</button>
        </div>
      </div>

      <div class="raw-code-wrap">
        ${
          ui.loading
            ? `<div class="center-state"><div class="spinner"></div><p class="muted">Loading raw files...</p></div>`
            : ui.error
              ? `<div class="card" style="color:var(--red);">${escapeHtml(ui.error)}</div>`
              : !content
                ? `<div class="muted mono" style="font-size:12.5px;">(${escapeHtml(FILES.find((f) => f.key === ui.activeFile)?.label || ui.activeFile)} is empty or not present in this swarm)</div>`
                : `<pre class="raw-pre">${html}</pre>`
        }
      </div>
    `;

    container.querySelectorAll('[data-raw-file]').forEach((btn) => {
      btn.addEventListener('click', () => {
        ui.activeFile = btn.getAttribute('data-raw-file') || 'board';
        render(snapshot);
      });
    });

    container.querySelector('#raw-search')?.addEventListener('input', (e) => {
      ui.search = e.target.value;
      render(snapshot);
      const next = container.querySelector('#raw-search');
      if (next) {
        next.focus();
        next.setSelectionRange(next.value.length, next.value.length);
      }
    });

    container.querySelector('#raw-refresh')?.addEventListener('click', () => {
      ensureLoaded(snapshot, true);
    });

    container.querySelector('#raw-copy')?.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(content);
        onToast?.('Copied raw content to clipboard', 'ok');
      } catch {
        onToast?.('Copy failed — select text manually', 'error');
      }
    });
  }

  return { render, ensureLoaded };
}
