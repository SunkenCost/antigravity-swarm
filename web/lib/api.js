export const POLL_MS = 1500;
export const IDLE_POLL_MS = 3000;
export const HIDDEN_POLL_MS = 60000;
export const FEED_PAGE_SIZE = 200;

async function requestJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { ok: false, error: text || `HTTP ${res.status}` };
  }
  if (!res.ok || (data && data.ok === false)) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.code = data?.code;
    err.data = data;
    throw err;
  }
  return data;
}

export const api = {
  async listSwarms() {
    const data = await requestJson('/api/swarms');
    if (Array.isArray(data)) {
      return { swarms: data, default_swarm_id: data[0]?.swarm_id || '' };
    }
    return {
      swarms: Array.isArray(data?.swarms) ? data.swarms : [],
      default_swarm_id: data?.default_swarm_id || data?.default_swarm || data?.swarms?.[0]?.swarm_id || '',
    };
  },

  async listModels(all = true) {
    const data = await requestJson(`/api/models${all ? '?all=1' : ''}`);
    return Array.isArray(data?.models) ? data.models : Array.isArray(data) ? data : [];
  },

  async fetchSnapshot({ swarm, etag, since, known, rosterKey, viewKey, tail = FEED_PAGE_SIZE, omitRaw = true } = {}) {
    const qs = new URLSearchParams();
    if (swarm) qs.set('swarm', swarm);
    if (etag) qs.set('etag', etag);
    if (omitRaw) qs.set('omitRaw', '1');
    if (tail) qs.set('tail', String(tail));
    if (rosterKey && Number.isInteger(since) && Number.isInteger(known) && known > 0) {
      qs.set('since', String(since));
      qs.set('known', String(known));
      qs.set('rosterKey', rosterKey);
    }
    if (viewKey) qs.set('viewKey', viewKey);
    return requestJson(`/api/swarm?${qs.toString()}`, {
      headers: { 'X-Sidecar-Background-Poll': '1' },
    });
  },

  async fetchEarlierMessages({ swarm, before, beforeSeq, rosterKey, limit = FEED_PAGE_SIZE, fromSeq } = {}) {
    const qs = new URLSearchParams();
    if (swarm) qs.set('swarm', swarm);
    if (Number.isInteger(before)) qs.set('before', String(before));
    if (Number.isInteger(beforeSeq)) qs.set('beforeSeq', String(beforeSeq));
    if (rosterKey) qs.set('rosterKey', rosterKey);
    if (limit) qs.set('limit', String(limit));
    if (Number.isInteger(fromSeq)) qs.set('fromSeq', String(fromSeq));
    return requestJson(`/api/swarm/messages?${qs.toString()}`);
  },

  async fetchRaw(swarm) {
    const qs = swarm ? `?swarm=${encodeURIComponent(swarm)}` : '';
    return requestJson(`/api/swarm/raw${qs}`);
  },

  async fetchConversation(name, swarm) {
    const qs = swarm ? `?swarm=${encodeURIComponent(swarm)}` : '';
    return requestJson(`/api/swarm/conversations/${encodeURIComponent(name)}${qs}`);
  },

  frameUrl(swarm, path) {
    const qs = new URLSearchParams();
    if (swarm) qs.set('swarm', swarm);
    qs.set('path', path);
    return `/api/frame?${qs.toString()}`;
  },

  async postMessage({ swarm, agent, text, channel, request_id }) {
    return requestJson('/api/actions/post', {
      method: 'POST',
      body: JSON.stringify({
        ...(swarm ? { swarm } : {}),
        agent: agent || 'coordinator',
        text,
        ...(channel && channel !== 'main' ? { channel } : {}),
        ...(request_id ? { request_id } : {}),
      }),
    });
  },

  async addWorker({ swarm, caller = 'coordinator', name, brief, model, workspace = 'inherit', channels, n, tasks, fork }) {
    const payload = {
      ...(swarm ? { swarm } : {}),
      caller,
      name,
      brief,
      workspace,
    };
    if (model) payload.model = model;
    if (Array.isArray(channels) && channels.length) payload.channels = channels;
    if (Number.isInteger(n) && n > 1) payload.n = n;
    if (Array.isArray(tasks) && tasks.length) payload.tasks = tasks;
    if (fork) payload.fork = fork;
    return requestJson('/api/actions/add', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async killWorker({ swarm, caller = 'coordinator', name }) {
    return requestJson('/api/actions/kill', {
      method: 'POST',
      body: JSON.stringify({
        ...(swarm ? { swarm } : {}),
        caller,
        name,
      }),
    });
  },

  async switchModel({ swarm, caller = 'coordinator', name, model }) {
    return requestJson('/api/actions/model', {
      method: 'POST',
      body: JSON.stringify({
        ...(swarm ? { swarm } : {}),
        caller,
        ...(name ? { name } : {}),
        model,
      }),
    });
  },

  async channelAction({ swarm, caller = 'coordinator', op, channel, topic, name }) {
    return requestJson('/api/actions/channel', {
      method: 'POST',
      body: JSON.stringify({
        ...(swarm ? { swarm } : {}),
        caller,
        op,
        ...(channel ? { channel } : {}),
        ...(topic ? { topic } : {}),
        ...(name ? { name } : {}),
      }),
    });
  },

  async setTitle({ swarm, caller = 'coordinator', title }) {
    return requestJson('/api/actions/title', {
      method: 'POST',
      body: JSON.stringify({
        ...(swarm ? { swarm } : {}),
        caller,
        title,
      }),
    });
  },

  async runDemo({ swarm, title, sync = false } = {}) {
    return requestJson('/api/actions/demo', {
      method: 'POST',
      body: JSON.stringify({
        ...(swarm ? { swarm } : {}),
        ...(title ? { title } : {}),
        sync,
      }),
    });
  },

  openEvents(swarm, since) {
    if (typeof EventSource === 'undefined') return null;
    const qs = new URLSearchParams();
    if (swarm) qs.set('swarm', swarm);
    if (Number.isInteger(since) && since >= 0) qs.set('since', String(since));
    return new EventSource(`/api/swarm/events?${qs.toString()}`);
  },
};

export function mergeDeltaSnapshot(current, incoming) {
  if (!incoming || incoming.unchanged) return current;
  if (!current || !incoming.delta) {
    return {
      ...incoming,
      messagesOffset: Number.isInteger(incoming.messagesOffset) ? incoming.messagesOffset : 0,
      messages: Array.isArray(incoming.messages) ? incoming.messages : [],
      members: Array.isArray(incoming.members) ? incoming.members : [],
      channels: Array.isArray(incoming.channels) ? incoming.channels : [],
      edges: Array.isArray(incoming.edges) ? incoming.edges : [],
      frames: Array.isArray(incoming.frames) ? incoming.frames : [],
      systemAttention: Array.isArray(incoming.systemAttention) ? incoming.systemAttention : [],
    };
  }

  const existing = Array.isArray(current.messages) ? current.messages : [];
  const existingSeqs = new Set(existing.map((m) => m.seq));
  const appended = (incoming.messages || []).filter((m) => !existingSeqs.has(m.seq));
  return {
    ...current,
    ...incoming,
    delta: false,
    messagesOffset: Number.isInteger(incoming.messagesOffset) ? incoming.messagesOffset : (current.messagesOffset || 0),
    messages: [...existing, ...appended],
    pinnedMessages: incoming.pinnedMessages || current.pinnedMessages,
  };
}
