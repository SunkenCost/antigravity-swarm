import {
  escapeHtml,
  extractEdgesFromMessages,
  normalizeStatus,
  statusLabel,
} from '../lib/format.js';

const NODE_COLORS = {
  working: 'var(--green)',
  waiting: 'var(--accent)',
  stopped: 'var(--amber)',
  killed: 'var(--text-muted)',
};

export function createGraphView({ container, onJumpSeq }) {
  const ui = {
    hideInactive: false,
    expandAll: false,
    replaySeq: null,
    playing: false,
    selectedNode: null,
    selectedEdgeKey: null,
  };

  let playTimer = null;
  let lastSnapshot = null;

  function stopPlayback() {
    ui.playing = false;
    if (playTimer) {
      clearInterval(playTimer);
      playTimer = null;
    }
  }

  function computeLayout(members, width, height) {
    const cx = width / 2;
    const cy = height / 2;
    const positions = new Map();
    const coord = members.find((m) => m.role === 'coordinator');
    const others = members.filter((m) => m !== coord);

    if (coord) {
      positions.set(coord.name, { x: cx, y: others.length <= 2 ? cy - 75 : cy });
    }

    const r = Math.max(110, Math.min(width, height) * 0.34);
    const n = others.length;
    others.forEach((m, i) => {
      const angle = (2 * Math.PI * i) / Math.max(1, n) - Math.PI / 2;
      positions.set(m.name, {
        x: cx + r * Math.cos(angle),
        y: cy + r * Math.sin(angle),
      });
    });

    return positions;
  }

  function edgePath(p1, p2, bidirectional) {
    const dx = p2.x - p1.x;
    const dy = p2.y - p1.y;
    const dist = Math.hypot(dx, dy) || 1;
    const padStart = 28;
    const padEnd = 34;
    const ux = dx / dist;
    const uy = dy / dist;
    const x1 = p1.x + ux * padStart;
    const y1 = p1.y + uy * padStart;
    const x2 = p2.x - ux * padEnd;
    const y2 = p2.y - uy * padEnd;

    const bend = bidirectional ? 26 : 12;
    const mx = (x1 + x2) / 2 - uy * bend;
    const my = (y1 + y2) / 2 + ux * bend;
    return {
      d: `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`,
      lx: (x1 + 2 * mx + x2) / 4,
      ly: (y1 + 2 * my + y2) / 4,
    };
  }

  function render(snapshot) {
    lastSnapshot = snapshot;
    const allMembers = Array.isArray(snapshot.members) ? snapshot.members : [];
    const messages = Array.isArray(snapshot.messages) ? snapshot.messages : [];
    const head = snapshot.head || (messages.length ? messages[messages.length - 1].seq : 0);
    const effectiveSeq = ui.replaySeq === null ? head : Math.min(ui.replaySeq, head);

    const visibleMembers = ui.hideInactive
      ? allMembers.filter((m) => normalizeStatus(m) !== 'killed')
      : allMembers;
    const visibleSet = new Set(visibleMembers.map((m) => m.name));

    const computedEdges = extractEdgesFromMessages(messages, allMembers, {
      expandAll: ui.expandAll,
      upToSeq: effectiveSeq,
    }).filter((e) => visibleSet.has(e.from) && visibleSet.has(e.to));

    const edgeSet = new Set(computedEdges.map((e) => `${e.from}=>${e.to}`));
    const width = 760;
    const height = 460;
    const positions = computeLayout(visibleMembers, width, height);
    const maxCount = Math.max(1, ...computedEdges.map((e) => e.count));

    const selectedEdge = computedEdges.find((e) => `${e.from}=>${e.to}` === ui.selectedEdgeKey) || null;
    const selectedMember = visibleMembers.find((m) => m.name === ui.selectedNode) || null;

    const inspectorHtml = buildInspector({
      selectedMember,
      selectedEdge,
      edges: computedEdges,
      messages,
      effectiveSeq,
    });

    container.classList.add('graph-panel');
    container.innerHTML = `
      <div class="graph-toolbar">
        <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap;">
          <label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;">
            <input type="checkbox" id="graph-hide-inactive" ${ui.hideInactive ? 'checked' : ''} />
            <span>Hide killed</span>
          </label>
          <label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;">
            <input type="checkbox" id="graph-expand-all" ${ui.expandAll ? 'checked' : ''} />
            <span>Expand @all</span>
          </label>
          <span class="muted" style="font-size:12px;">
            ${visibleMembers.length} nodes &middot; ${computedEdges.length} edges
          </span>
        </div>

        <div class="graph-replay">
          <button type="button" class="btn btn-secondary btn-xs" id="graph-play" ${head < 1 ? 'disabled' : ''}>
            ${ui.playing ? 'Pause' : 'Replay'}
          </button>
          <input type="range" id="graph-slider" min="0" max="${head}" value="${effectiveSeq}" ${head < 1 ? 'disabled' : ''} />
          <span class="mono muted" style="font-size:12px;min-width:68px;text-align:right;">#${effectiveSeq} / #${head}</span>
        </div>
      </div>

      <div class="graph-body">
        <div class="graph-stage">
          ${
            visibleMembers.length === 0
              ? `<div class="center-state"><p class="muted">No members to graph.</p></div>`
              : `
            <svg class="graph-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Swarm collaboration graph">
              <defs>
                <marker id="arrow-direct" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                  <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--accent)"></path>
                </marker>
                <marker id="arrow-channel" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                  <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--cyan)"></path>
                </marker>
                <marker id="arrow-all" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                  <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--purple)"></path>
                </marker>
              </defs>

              <g class="graph-edges">
                ${computedEdges
                  .map((edge) => {
                    const p1 = positions.get(edge.from);
                    const p2 = positions.get(edge.to);
                    if (!p1 || !p2) return '';
                    const key = `${edge.from}=>${edge.to}`;
                    const bidir = edgeSet.has(`${edge.to}=>${edge.from}`);
                    const { d, lx, ly } = edgePath(p1, p2, bidir);
                    const isAllOnly = edge.direct === 0 && edge.viaChannel === 0 && edge.viaAll > 0;
                    const isChannelDominant = edge.viaChannel > 0 && edge.direct === 0;
                    const stroke = isAllOnly ? 'var(--purple)' : isChannelDominant ? 'var(--cyan)' : 'var(--accent)';
                    const marker = isAllOnly ? 'url(#arrow-all)' : isChannelDominant ? 'url(#arrow-channel)' : 'url(#arrow-direct)';
                    const strokeWidth = (1.5 + (edge.count / maxCount) * 3).toFixed(1);
                    const isSelected = ui.selectedEdgeKey === key;
                    return `
                      <g class="graph-edge" data-edge-key="${escapeHtml(key)}" style="cursor:pointer;">
                        <path d="${d}" fill="none" stroke="${stroke}" stroke-width="${isSelected ? Number(strokeWidth) + 1.5 : strokeWidth}" stroke-opacity="${isSelected ? 1 : 0.72}" ${isAllOnly ? 'stroke-dasharray="5 4"' : ''} marker-end="${marker}"></path>
                        <circle cx="${lx.toFixed(1)}" cy="${ly.toFixed(1)}" r="10" fill="var(--bg-elevated)" stroke="${stroke}" stroke-width="1.2"></circle>
                        <text x="${lx.toFixed(1)}" y="${(ly + 3.5).toFixed(1)}" text-anchor="middle" font-size="10" font-family="var(--font-mono)" fill="var(--text)">${edge.count}</text>
                      </g>
                    `;
                  })
                  .join('')}
              </g>

              <g class="graph-nodes">
                ${visibleMembers
                  .map((m) => {
                    const pos = positions.get(m.name);
                    if (!pos) return '';
                    const st = normalizeStatus(m);
                    const color = NODE_COLORS[st] || 'var(--accent)';
                    const isCoord = m.role === 'coordinator';
                    const isSelected = ui.selectedNode === m.name;
                    const r = isCoord ? 26 : 21;
                    return `
                      <g class="graph-node" data-node-name="${escapeHtml(m.name)}" transform="translate(${pos.x.toFixed(1)}, ${pos.y.toFixed(1)})" style="cursor:pointer;">
                        ${isSelected ? `<circle r="${r + 6}" fill="none" stroke="var(--accent)" stroke-width="2" stroke-dasharray="3 3"></circle>` : ''}
                        <circle r="${r}" fill="var(--bg-elevated)" stroke="${color}" stroke-width="${isCoord ? 3 : 2.2}"></circle>
                        <circle cx="${r - 4}" cy="${-(r - 4)}" r="4.5" fill="${color}" stroke="var(--bg-elevated)" stroke-width="1.5"></circle>
                        <text y="4" text-anchor="middle" font-size="11" font-family="var(--font-mono)" font-weight="650" fill="var(--text)">${escapeHtml(m.name.slice(0, 12))}</text>
                        <text y="${r + 14}" text-anchor="middle" font-size="10" fill="var(--text-muted)">${escapeHtml(m.role || 'worker')}</text>
                      </g>
                    `;
                  })
                  .join('')}
              </g>
            </svg>
          `
          }
        </div>

        <aside class="graph-inspector" id="graph-inspector">
          ${inspectorHtml}
        </aside>
      </div>
    `;

    bindEvents(snapshot, head);
  }

  function buildInspector({ selectedMember, selectedEdge, edges, messages, effectiveSeq }) {
    if (selectedEdge) {
      const seqLinks = selectedEdge.seqs
        .slice(-10)
        .map((s) => `<a href="#seq-${s}" class="seq-pill" data-jump-seq="${s}">#${s}</a>`)
        .join(' ');
      return `
        <div>
          <h3 class="section-title" style="margin-bottom:6px;">Interaction Edge</h3>
          <div class="mono" style="font-size:13px;font-weight:650;">${escapeHtml(selectedEdge.from)} &rarr; ${escapeHtml(selectedEdge.to)}</div>
        </div>
        <div class="member-kv">
          <span class="member-k">Total</span><span class="member-v mono">${selectedEdge.count}</span>
          <span class="member-k">Direct @</span><span class="member-v mono">${selectedEdge.direct}</span>
          <span class="member-k">@#channel</span><span class="member-v mono">${selectedEdge.viaChannel}</span>
          <span class="member-k">@all</span><span class="member-v mono">${selectedEdge.viaAll}</span>
        </div>
        <div>
          <div class="muted" style="font-size:11.5px;margin-bottom:6px;">Referenced posts</div>
          <div style="display:flex;gap:5px;flex-wrap:wrap;">${seqLinks}</div>
        </div>
      `;
    }

    if (selectedMember) {
      const st = normalizeStatus(selectedMember);
      const outgoing = edges.filter((e) => e.from === selectedMember.name);
      const incoming = edges.filter((e) => e.to === selectedMember.name);
      const recentPosts = messages
        .filter((m) => !m.control && m.agent === selectedMember.name && m.seq <= effectiveSeq)
        .slice(-5)
        .reverse();
      return `
        <div>
          <h3 class="section-title" style="margin-bottom:6px;">Node Inspector</h3>
          <div style="display:flex;align-items:center;gap:7px;">
            <span class="status-dot ${st}"></span>
            <span class="mono" style="font-size:13.5px;font-weight:650;">${escapeHtml(selectedMember.name)}</span>
            <span class="status-badge ${st}">${escapeHtml(statusLabel(st))}</span>
          </div>
        </div>
        <div class="member-kv">
          <span class="member-k">Role</span><span class="member-v">${escapeHtml(selectedMember.role || 'worker')}</span>
          <span class="member-k">Model</span><span class="member-v mono">${escapeHtml(selectedMember.model || '—')}</span>
          <span class="member-k">Outgoing</span><span class="member-v mono">${outgoing.reduce((s, e) => s + e.count, 0)} mentions</span>
          <span class="member-k">Incoming</span><span class="member-v mono">${incoming.reduce((s, e) => s + e.count, 0)} mentions</span>
        </div>
        <div>
          <div class="muted" style="font-size:11.5px;margin-bottom:6px;">Recent posts</div>
          ${
            recentPosts.length === 0
              ? '<div class="muted" style="font-size:12px;">No posts yet.</div>'
              : recentPosts
                  .map(
                    (p) => `
                  <div style="padding:6px 8px;border:1px solid var(--border);border-radius:6px;margin-bottom:6px;background:var(--bg-subtle);font-size:12px;">
                    <a href="#seq-${p.seq}" class="seq-pill" data-jump-seq="${p.seq}">#${p.seq}</a>
                    <span class="muted" style="margin-left:6px;">${escapeHtml((p.text || '').slice(0, 72))}${(p.text || '').length > 72 ? '...' : ''}</span>
                  </div>
                `,
                  )
                  .join('')
          }
        </div>
      `;
    }

    return `
      <div>
        <h3 class="section-title" style="margin-bottom:6px;">Graph Inspector</h3>
        <p class="muted" style="margin:0;font-size:12.5px;">Click or hover any node or directed edge to inspect @mention, @#channel, and @all interactions.</p>
      </div>
      <div style="display:flex;flex-direction:column;gap:6px;font-size:12px;">
        <div style="display:flex;align-items:center;gap:8px;"><span class="status-dot working"></span> Active worker</div>
        <div style="display:flex;align-items:center;gap:8px;"><span class="status-dot waiting"></span> Waiting on board</div>
        <div style="display:flex;align-items:center;gap:8px;"><span class="status-dot stopped"></span> Stopped</div>
        <div style="display:flex;align-items:center;gap:8px;"><span class="status-dot killed"></span> Killed</div>
      </div>
    `;
  }

  function bindEvents(snapshot, head) {
    container.querySelector('#graph-hide-inactive')?.addEventListener('change', (e) => {
      ui.hideInactive = e.target.checked;
      render(snapshot);
    });

    container.querySelector('#graph-expand-all')?.addEventListener('change', (e) => {
      ui.expandAll = e.target.checked;
      render(snapshot);
    });

    container.querySelector('#graph-slider')?.addEventListener('input', (e) => {
      stopPlayback();
      const val = Number(e.target.value);
      ui.replaySeq = val >= head ? null : val;
      render(snapshot);
    });

    container.querySelector('#graph-play')?.addEventListener('click', () => {
      if (ui.playing) {
        stopPlayback();
        render(snapshot);
        return;
      }
      ui.playing = true;
      ui.replaySeq = 0;
      render(snapshot);
      playTimer = setInterval(() => {
        if (!lastSnapshot) return stopPlayback();
        const maxH = lastSnapshot.head || 0;
        if (ui.replaySeq === null || ui.replaySeq >= maxH) {
          ui.replaySeq = null;
          stopPlayback();
          render(lastSnapshot);
          return;
        }
        ui.replaySeq += 1;
        render(lastSnapshot);
      }, 450);
    });

    container.querySelectorAll('[data-node-name]').forEach((el) => {
      const select = () => {
        ui.selectedNode = el.getAttribute('data-node-name');
        ui.selectedEdgeKey = null;
        render(snapshot);
      };
      el.addEventListener('click', select);
      el.addEventListener('mouseenter', () => {
        if (!ui.selectedEdgeKey) {
          ui.selectedNode = el.getAttribute('data-node-name');
          const inspector = container.querySelector('#graph-inspector');
          if (inspector) {
            const allMembers = snapshot.members || [];
            const headNow = snapshot.head || 0;
            const effSeq = ui.replaySeq === null ? headNow : Math.min(ui.replaySeq, headNow);
            const edges = extractEdgesFromMessages(snapshot.messages || [], allMembers, {
              expandAll: ui.expandAll,
              upToSeq: effSeq,
            });
            inspector.innerHTML = buildInspector({
              selectedMember: allMembers.find((m) => m.name === ui.selectedNode) || null,
              selectedEdge: null,
              edges,
              messages: snapshot.messages || [],
              effectiveSeq: effSeq,
            });
            bindJumpLinks(inspector);
          }
        }
      });
    });

    container.querySelectorAll('[data-edge-key]').forEach((el) => {
      el.addEventListener('click', () => {
        ui.selectedEdgeKey = el.getAttribute('data-edge-key');
        ui.selectedNode = null;
        render(snapshot);
      });
    });

    bindJumpLinks(container);
  }

  function bindJumpLinks(root) {
    root.querySelectorAll('[data-jump-seq]').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.preventDefault();
        const seq = Number(el.getAttribute('data-jump-seq'));
        if (Number.isInteger(seq) && seq > 0) onJumpSeq?.(seq);
      });
    });
  }

  function destroy() {
    stopPlayback();
  }

  return { render, destroy };
}
