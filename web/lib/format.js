export const STATUS_LABELS = {
  working: 'Active',
  waiting: 'Waiting',
  stopped: 'Stopped',
  killed: 'Killed',
};

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function normalizeStatus(member) {
  if (!member) return 'waiting';
  if (member.killed) return 'killed';
  const raw = String(member.status || member.state || 'waiting').toLowerCase();
  if (raw === 'working' || raw === 'active') return 'working';
  if (raw === 'stopped') return 'stopped';
  if (raw === 'killed') return 'killed';
  return 'waiting';
}

export function statusLabel(status) {
  return STATUS_LABELS[status] || 'Waiting';
}

export function memberLastPostSeq(member, messages = []) {
  if (!member) return null;
  if (Number.isInteger(member.last_post_seq) && member.last_post_seq > 0) return member.last_post_seq;
  if (Number.isInteger(member.lastPostSeq) && member.lastPostSeq > 0) return member.lastPostSeq;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && !m.control && m.agent === member.name) return m.seq;
  }
  return null;
}

export function formatTime(timeStr, ts) {
  const date = ts ? new Date(ts) : timeStr ? new Date(timeStr.includes('T') ? timeStr : timeStr.replace(' ', 'T')) : null;
  if (!date || Number.isNaN(date.getTime())) return String(timeStr || '');
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function formatRelativeTime(timeStr, ts) {
  const date = ts ? new Date(ts) : timeStr ? new Date(timeStr.includes('T') ? timeStr : timeStr.replace(' ', 'T')) : null;
  if (!date || Number.isNaN(date.getTime())) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
  if (diffSec < 10) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

export function formatMessageRichText(text) {
  const src = String(text ?? '');
  const parts = src.split(/(```[\s\S]*?```)/g);
  return parts.map((segment) => {
    if (segment.startsWith('```') && segment.endsWith('```') && segment.length >= 6) {
      const inner = segment.slice(3, -3).replace(/^[a-zA-Z0-9_-]+\r?\n/, '');
      return `<pre><code>${escapeHtml(inner)}</code></pre>`;
    }
    return formatInlineSegment(segment);
  }).join('');
}

function formatInlineSegment(segment) {
  const inlineParts = segment.split(/(`[^`\n]+`)/g);
  return inlineParts.map((part) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
      return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
    }
    let html = escapeHtml(part);
    html = html.replace(/\[done\]/gi, '<span class="tok-done">[done]</span>');
    html = html.replace(/\[stall\]/gi, '<span class="tok-stall">[stall]</span>');
    html = html.replace(/(^|[^a-zA-Z0-9_-])@#([a-z][a-z0-9-]{0,23})\b/g, '$1<span class="tok-mention tok-channel">@#$2</span>');
    html = html.replace(/(^|[^a-zA-Z0-9_-])@all\b/gi, '$1<span class="tok-mention tok-all">@all</span>');
    html = html.replace(/(^|[^a-zA-Z0-9_-])@([a-z0-9][a-z0-9_-]{0,23})\b/gi, '$1<span class="tok-mention">@$2</span>');
    html = html.replace(/(^|[^a-zA-Z0-9_#])#(\d+)\b/g, '$1<a href="#seq-$2" class="seq-pill" data-jump-seq="$2">#$2</a>');
    return html;
  }).join('');
}

export function deriveWorkerState(member, messages, isSwarmClosed) {
  if (!member) return 'queued';
  const st = normalizeStatus(member);
  const lastPost = [...messages].reverse().find((m) => !m.control && m.agent === member.name);
  const hasDone = lastPost && /\[done\]/i.test(lastPost.text || '');
  const hasTrouble = Boolean(member.quota_paused || member.failure);

  if (st === 'killed') return (hasTrouble || !lastPost) ? 'stopped' : 'done';
  if (hasTrouble) return 'blocked';
  if (st === 'working') return 'active';
  if (st === 'stopped') return 'blocked';
  if (lastPost) return (isSwarmClosed || hasDone) ? 'done' : 'review';
  return 'queued';
}

export function isSwarmFinished(snapshot) {
  const members = snapshot?.members || [];
  const messages = (snapshot?.messages || []).filter((m) => !m.control);
  const anyWorking = members.some((m) => normalizeStatus(m) === 'working' && m.role !== 'monitor' && m.role !== 'narrator');
  if (anyWorking) return false;
  if ((snapshot?.systemAttention || []).length > 0) return false;
  const lastTeamPost = [...messages].reverse().find((m) => m.agent !== 'monitor' && m.agent !== 'narrator');
  return Boolean(lastTeamPost && lastTeamPost.agent === 'coordinator' && /^\s*\[done\]/i.test(lastTeamPost.text || ''));
}

export function deriveThreadState(memberStates) {
  const priority = ['blocked', 'failed', 'active', 'review', 'queued', 'stopped', 'done'];
  for (const p of priority) {
    if (memberStates.includes(p)) return p;
  }
  return 'queued';
}

export function extractEdgesFromMessages(messages, members, options = {}) {
  const { expandAll = false, upToSeq = Infinity } = options;
  const memberNames = new Set((members || []).map((m) => m.name));
  const edgeMap = new Map();

  const bump = (from, to, kind, seq) => {
    if (!from || !to || from === to) return;
    const key = `${from}=>${to}`;
    const prev = edgeMap.get(key) || { from, to, count: 0, direct: 0, viaAll: 0, viaChannel: 0, seqs: [] };
    prev.count += 1;
    if (kind === 'all') prev.viaAll += 1;
    else if (kind === 'channel') prev.viaChannel += 1;
    else prev.direct += 1;
    prev.seqs.push(seq);
    edgeMap.set(key, prev);
  };

  for (const msg of messages || []) {
    if (!msg || msg.control || msg.seq > upToSeq) continue;
    const from = msg.agent;
    const directTargets = Array.isArray(msg.mentions) ? msg.mentions : [];
    const seen = new Set();

    for (const target of directTargets) {
      if (memberNames.has(target) && !seen.has(target)) {
        seen.add(target);
        bump(from, target, 'direct', msg.seq);
      }
    }

    const viaCh = Array.isArray(msg.via_channel) ? msg.via_channel : [];
    for (const target of viaCh) {
      if (memberNames.has(target) && !seen.has(target)) {
        seen.add(target);
        bump(from, target, 'channel', msg.seq);
      }
    }

    if (msg.all && expandAll) {
      for (const target of memberNames) {
        if (target !== from && !seen.has(target)) {
          seen.add(target);
          bump(from, target, 'all', msg.seq);
        }
      }
    }

    if (directTargets.length === 0 && viaCh.length === 0 && !msg.all && typeof msg.text === 'string') {
      const text = msg.text.replace(/```[\s\S]*?```/g, ' ');
      const re = /(?:^|[^a-zA-Z0-9_-])@([a-z0-9][a-z0-9_-]{0,23})\b/gi;
      let m;
      while ((m = re.exec(text)) !== null) {
        const tok = m[1].toLowerCase();
        if (tok === 'all') {
          if (expandAll) {
            for (const target of memberNames) {
              if (target !== from && !seen.has(target)) {
                seen.add(target);
                bump(from, target, 'all', msg.seq);
              }
            }
          }
          continue;
        }
        if (memberNames.has(tok) && !seen.has(tok)) {
          seen.add(tok);
          bump(from, tok, 'direct', msg.seq);
        }
      }
    }
  }

  return Array.from(edgeMap.values());
}

export function briefSummaryOf(memberName, messages = []) {
  const brief = messages.find((m) => m && m.kind === 'brief' && (m.mentions?.includes(memberName) || (m.text || '').toLowerCase().startsWith(`@${memberName.toLowerCase()}`)));
  if (!brief) return '';
  const cleaned = String(brief.text || '')
    .replace(new RegExp(`^@${memberName}\\s+`, 'i'), '')
    .replace(/\s+/g, ' ')
    .trim();
  const words = cleaned.split(' ').slice(0, 16);
  return words.join(' ') + (cleaned.split(' ').length > 16 ? '...' : '');
}
