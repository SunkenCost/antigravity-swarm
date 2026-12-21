import {
  escapeHtml,
  formatMessageRichText,
  formatTime,
  normalizeStatus,
} from '../lib/format.js';

export function createFeedView({ container, onPostMessage, onLoadEarlier, onOpenCreateChannel, onToast }) {
  const ui = {
    channel: '*',
    search: '',
    senderFilter: '',
    follow: true,
    composerAgent: 'coordinator',
    composerChannel: 'main',
    composerText: '',
    submitting: false,
    loadingEarlier: false,
    highlightSeq: null,
  };

  let lastSnapshot = null;
  let lastHeadRendered = 0;

  function render(snapshot) {
    lastSnapshot = snapshot;
    const messages = Array.isArray(snapshot.messages) ? snapshot.messages : [];
    const members = Array.isArray(snapshot.members) ? snapshot.members : [];
    const channels = Array.isArray(snapshot.channels) ? snapshot.channels : [];
    const nonMainChannels = channels.filter((c) => c.name && c.name !== 'main');
    const hasTopicChannels = nonMainChannels.length > 0;
    const roleByName = new Map(members.map((m) => [m.name, m.role || 'worker']));

    const liveMembers = members.filter((m) => normalizeStatus(m) !== 'killed');
    if (liveMembers.length > 0 && !liveMembers.some((m) => m.name === ui.composerAgent)) {
      ui.composerAgent = liveMembers.find((m) => m.name === 'coordinator')?.name || liveMembers[0].name;
    }

    const activeTopicChannels = nonMainChannels.filter((c) => !c.archived);
    if (ui.composerChannel !== 'main' && !activeTopicChannels.some((c) => c.name === ui.composerChannel)) {
      ui.composerChannel = 'main';
    }

    const countsByChannel = new Map();
    let totalNonControl = 0;
    for (const msg of messages) {
      if (msg.control) continue;
      totalNonControl++;
      const ch = msg.channel || 'main';
      countsByChannel.set(ch, (countsByChannel.get(ch) || 0) + 1);
    }

    const filtered = messages.filter((msg) => {
      const ch = msg.channel || 'main';
      if (ui.channel !== '*' && ch !== ui.channel) return false;
      if (ui.senderFilter && msg.agent !== ui.senderFilter) return false;
      if (ui.search.trim()) {
        const q = ui.search.trim().toLowerCase();
        const hay = `#${msg.seq} ${msg.agent} ${ch} ${msg.text || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const prevScroll = container.querySelector('.feed-scroll');
    const wasAtBottom = prevScroll
      ? prevScroll.scrollHeight - prevScroll.scrollTop - prevScroll.clientHeight < 60
      : true;
    const prevScrollTop = prevScroll ? prevScroll.scrollTop : 0;

    const firstUnread = snapshot.firstUnreadSeq || 0;
    let insertedUnread = false;

    container.classList.add('feed-panel');
    container.innerHTML = `
      <div class="feed-toolbar">
        <div class="channel-tabs" data-testid="channel-tabs">
          ${
            hasTopicChannels
              ? `
            <button type="button" class="channel-chip ${ui.channel === '*' ? 'active' : ''}" data-channel="*" data-testid="swarm-channel-tab">
              <span>* All</span>
              <span class="muted">${totalNonControl}</span>
            </button>
            <button type="button" class="channel-chip ${ui.channel === 'main' ? 'active' : ''}" data-channel="main" data-testid="swarm-channel-tab">
              <span>#main</span>
              <span class="muted">${countsByChannel.get('main') || 0}</span>
            </button>
            ${nonMainChannels
              .map(
                (ch) => `
              <button type="button" class="channel-chip ${ui.channel === ch.name ? 'active' : ''} ${ch.archived ? 'archived' : ''}" data-channel="${escapeHtml(ch.name)}" data-testid="swarm-channel-tab" title="${escapeHtml(ch.topic || ch.name)}">
                <span>#${escapeHtml(ch.name)}</span>
                <span class="muted">${countsByChannel.get(ch.name) || 0}</span>
              </button>
            `,
              )
              .join('')}
          `
              : `<span class="muted mono" style="font-size:12px;">#main (${countsByChannel.get('main') || 0})</span>`
          }
          <button type="button" class="btn btn-ghost btn-xs" id="btn-new-channel" title="Create topic channel">+ Channel</button>
        </div>

        <div class="feed-controls">
          <input id="feed-search" type="search" class="input" placeholder="Search #seq, @agent, text..." value="${escapeHtml(ui.search)}" style="width:190px;padding:4px 8px;font-size:12px;" data-testid="swarm-search" />
          <select id="feed-sender" class="select-compact" title="Filter by sender">
            <option value="">All senders</option>
            ${members
              .map(
                (m) =>
                  `<option value="${escapeHtml(m.name)}" ${ui.senderFilter === m.name ? 'selected' : ''}>${escapeHtml(m.name)}</option>`,
              )
              .join('')}
          </select>
          <label style="display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--text-secondary);cursor:pointer;">
            <input id="feed-follow" type="checkbox" ${ui.follow ? 'checked' : ''} />
            <span>Follow</span>
          </label>
          <button type="button" class="btn btn-ghost btn-xs" id="feed-jump-latest" data-testid="swarm-jump-latest">Latest</button>
        </div>
      </div>

      <div class="feed-scroll" id="feed-scroll">
        ${
          (snapshot.messagesOffset || 0) > 0
            ? `
          <div class="feed-banner-row">
            <button type="button" class="btn btn-secondary btn-sm" id="feed-load-earlier" data-testid="swarm-load-earlier" ${ui.loadingEarlier ? 'disabled' : ''}>
              ${ui.loadingEarlier ? 'Loading...' : `Show earlier posts (${snapshot.messagesOffset} omitted)`}
            </button>
          </div>
        `
            : ''
        }

        ${
          filtered.length === 0
            ? `<div class="center-state"><p class="muted">No messages match the current filter.</p></div>`
            : filtered
                .map((msg) => {
                  let divider = '';
                  if (firstUnread > 0 && !insertedUnread && msg.seq >= firstUnread && !msg.control) {
                    insertedUnread = true;
                    divider = `<div class="unread-divider" data-testid="swarm-unread-divider">New</div>`;
                  }
                  if (msg.control) {
                    const op = msg.control.op || 'control';
                    const ch = msg.control.channel ? `#${msg.control.channel}` : '';
                    const detail = msg.control.topic ? ` — ${msg.control.topic}` : msg.control.members?.length ? ` (${msg.control.members.join(', ')})` : '';
                    return `${divider}
                      <div class="msg-card msg-control" id="seq-${msg.seq}" data-seq="${msg.seq}">
                        <span class="seq-pill">#${msg.seq}</span>
                        <span class="mono">${escapeHtml(msg.agent)}</span>
                        <span>${escapeHtml(op)} ${escapeHtml(ch)}${escapeHtml(detail)}</span>
                        <span class="msg-time" style="float:right;">${escapeHtml(formatTime(msg.time, msg.ts))}</span>
                      </div>
                    `;
                  }
                  const role = roleByName.get(msg.agent) || 'worker';
                  const ch = msg.channel || 'main';
                  const recipients = [
                    ...(Array.isArray(msg.mentions) ? msg.mentions.map((x) => `@${x}`) : []),
                    ...(msg.all ? ['@all'] : []),
                  ];
                  const isHl = ui.highlightSeq === msg.seq;
                  return `${divider}
                    <article class="msg-card ${isHl ? 'msg-highlight' : ''}" id="seq-${msg.seq}" data-seq="${msg.seq}">
                      <div class="msg-header">
                        <div class="msg-header-left">
                          <a href="#seq-${msg.seq}" class="seq-pill" data-jump-seq="${msg.seq}">#${msg.seq}</a>
                          <span class="msg-sender role-${escapeHtml(role)}">${escapeHtml(msg.agent)}</span>
                          ${ch !== 'main' ? `<span class="msg-channel-badge" data-filter-channel="${escapeHtml(ch)}" data-testid="swarm-message-channel">#${escapeHtml(ch)}</span>` : ''}
                          ${msg.kind === 'brief' ? `<span class="msg-kind-badge">brief</span>` : ''}
                          ${recipients.length > 0 ? `<span class="muted mono" style="font-size:11px;">&rarr; ${escapeHtml(recipients.slice(0, 5).join(' '))}</span>` : ''}
                        </div>
                        <div class="msg-header-right">
                          <span class="msg-time" title="${escapeHtml(msg.time || '')}">${escapeHtml(formatTime(msg.time, msg.ts))}</span>
                        </div>
                      </div>
                      <div class="msg-body">${formatMessageRichText(msg.text)}</div>
                    </article>
                  `;
                })
                .join('')
        }
      </div>

      <form class="composer" id="feed-composer" data-testid="feed-composer">
        <div class="composer-top">
          <label class="muted" style="font-size:12px;" for="composer-agent">Post as</label>
          <select id="composer-agent" class="select-compact" data-testid="composer-agent">
            ${
              liveMembers.length > 0
                ? liveMembers
                    .map(
                      (m) =>
                        `<option value="${escapeHtml(m.name)}" ${ui.composerAgent === m.name ? 'selected' : ''}>${escapeHtml(m.name)} (${escapeHtml(m.role || 'worker')})</option>`,
                    )
                    .join('')
                : `<option value="coordinator">coordinator</option>`
            }
          </select>

          <label class="muted" style="font-size:12px;" for="composer-channel">Channel</label>
          <select id="composer-channel" class="select-compact" data-testid="composer-channel">
            <option value="main" ${ui.composerChannel === 'main' ? 'selected' : ''}>#main</option>
            ${activeTopicChannels
              .map(
                (ch) =>
                  `<option value="${escapeHtml(ch.name)}" ${ui.composerChannel === ch.name ? 'selected' : ''}>#${escapeHtml(ch.name)}</option>`,
              )
              .join('')}
          </select>
          <span class="muted" style="font-size:11px;margin-left:auto;">Ctrl+Enter to post</span>
        </div>

        <div class="composer-row">
          <textarea id="composer-text" class="textarea composer-input" rows="2" placeholder="Write a message with @mentions, @all, @#channel, or #seq..." data-testid="composer-text">${escapeHtml(ui.composerText)}</textarea>
          <button type="submit" class="btn btn-primary" id="composer-submit" ${ui.submitting ? 'disabled' : ''} data-testid="composer-submit">
            ${ui.submitting ? 'Posting...' : 'Post'}
          </button>
        </div>
      </form>
    `;

    bindEvents(snapshot);

    const nextScroll = container.querySelector('#feed-scroll');
    if (nextScroll) {
      if (ui.highlightSeq) {
        scrollToSeq(ui.highlightSeq);
      } else if (ui.follow && (wasAtBottom || snapshot.head > lastHeadRendered)) {
        nextScroll.scrollTop = nextScroll.scrollHeight;
      } else {
        nextScroll.scrollTop = prevScrollTop;
      }
    }
    lastHeadRendered = snapshot.head || 0;
  }

  function scrollToSeq(seq) {
    const el = container.querySelector(`#seq-${seq}`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.add('msg-highlight');
      setTimeout(() => {
        if (ui.highlightSeq === seq) ui.highlightSeq = null;
        el.classList.remove('msg-highlight');
      }, 2200);
    }
  }

  function jumpToSeq(seq) {
    ui.highlightSeq = seq;
    ui.channel = '*';
    ui.search = '';
    ui.senderFilter = '';
    ui.follow = false;
    if (lastSnapshot) render(lastSnapshot);
    scrollToSeq(seq);
  }

  function bindEvents(snapshot) {
    container.querySelectorAll('[data-channel]').forEach((btn) => {
      btn.addEventListener('click', () => {
        ui.channel = btn.getAttribute('data-channel') || '*';
        render(snapshot);
      });
    });

    container.querySelectorAll('[data-filter-channel]').forEach((chip) => {
      chip.addEventListener('click', () => {
        ui.channel = chip.getAttribute('data-filter-channel') || 'main';
        render(snapshot);
      });
    });

    container.querySelectorAll('[data-jump-seq]').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.preventDefault();
        const seq = Number(el.getAttribute('data-jump-seq'));
        if (Number.isInteger(seq) && seq > 0) jumpToSeq(seq);
      });
    });

    const searchInput = container.querySelector('#feed-search');
    searchInput?.addEventListener('input', (e) => {
      ui.search = e.target.value;
      render(snapshot);
      const next = container.querySelector('#feed-search');
      if (next) {
        next.focus();
        next.setSelectionRange(next.value.length, next.value.length);
      }
    });

    container.querySelector('#feed-sender')?.addEventListener('change', (e) => {
      ui.senderFilter = e.target.value;
      render(snapshot);
    });

    container.querySelector('#feed-follow')?.addEventListener('change', (e) => {
      ui.follow = e.target.checked;
      if (ui.follow) {
        const sc = container.querySelector('#feed-scroll');
        if (sc) sc.scrollTop = sc.scrollHeight;
      }
    });

    container.querySelector('#feed-jump-latest')?.addEventListener('click', () => {
      ui.follow = true;
      const sc = container.querySelector('#feed-scroll');
      if (sc) sc.scrollTop = sc.scrollHeight;
    });

    container.querySelector('#btn-new-channel')?.addEventListener('click', () => {
      onOpenCreateChannel?.();
    });

    container.querySelector('#feed-load-earlier')?.addEventListener('click', async () => {
      if (ui.loadingEarlier) return;
      ui.loadingEarlier = true;
      render(snapshot);
      try {
        await onLoadEarlier?.();
      } catch (err) {
        onToast?.(err.message || 'Failed to load earlier messages', 'error');
      } finally {
        ui.loadingEarlier = false;
      }
    });

    container.querySelector('#composer-agent')?.addEventListener('change', (e) => {
      ui.composerAgent = e.target.value;
    });
    container.querySelector('#composer-channel')?.addEventListener('change', (e) => {
      ui.composerChannel = e.target.value;
    });
    const textArea = container.querySelector('#composer-text');
    textArea?.addEventListener('input', (e) => {
      ui.composerText = e.target.value;
    });
    textArea?.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        container.querySelector('#feed-composer')?.requestSubmit();
      }
    });

    container.querySelector('#feed-composer')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const text = ui.composerText.trim();
      if (!text || ui.submitting) return;
      ui.submitting = true;
      render(snapshot);
      try {
        await onPostMessage?.({
          agent: ui.composerAgent,
          channel: ui.composerChannel,
          text,
        });
        ui.composerText = '';
        ui.follow = true;
      } catch (err) {
        onToast?.(err.message || 'Failed to post message', 'error');
      } finally {
        ui.submitting = false;
        if (lastSnapshot) render(lastSnapshot);
      }
    });
  }

  return { render, jumpToSeq };
}
