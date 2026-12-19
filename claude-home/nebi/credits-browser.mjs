// credits-browser: reads a balance that only a signed-in web page can see, for credits.mjs.
// Some plans have no balance API for a key, but their dashboard fetches the number for the signed-in owner.
// This opens a hidden tab in the project's agent Chrome (agent-chrome.mjs) on a tiny page of that site, runs
// one read-only script there and closes the tab. The login stays in the browser: a script returns balance
// fields only, never a cookie or token. Signed out, or Chrome down, is a failed check with a plain reason.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const registryFile = () => path.join(process.env.NEBI_AGENT_CHROME_HOME || path.join(os.homedir(), '.agents', 'nebi', 'agent-chrome'), 'agents.json');

/** The DevTools port of an agent browser by name, or of the default one. */
export function browserPort(name, file = registryFile()) {
  let registry;
  try { registry = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw new Error('no agent Chrome is set up'); }
  const entry = registry.browsers?.[name ?? registry.default];
  if (!entry?.port) throw new Error(`no agent Chrome named ${name ?? registry.default}`);
  return entry.port;
}

/**
 * What runs inside the page, by name. Each is a self-contained async function (it is sent as source), and
 * `page` is a small page on the same site, so its own calls carry the login without loading the whole app.
 */
export const PAGES = {
  // Every Console organisation this login can read, with its credit grants.
  'claude-console': {
    page: 'https://platform.claude.com/robots.txt',
    run: async () => {
      const get = async (url) => {
        const res = await fetch(url, { headers: { accept: 'application/json' } });
        return res.ok ? res.json() : null;
      };
      const orgs = await get('/api/organizations');
      if (!Array.isArray(orgs)) throw new Error('signed out of platform.claude.com');
      const grant = (g) => ({
        program: g.program_id ?? null, currency: g.currency, status: g.status ?? null,
        left: g.remaining_amount_minor_units ?? g.unused_amount_minor_units ?? null, granted: g.granted_amount_minor_units ?? null,
        expiresAt: g.shown_expires_at ?? g.expires_at ?? null,
      });
      const api = orgs.filter((o) => (o.capabilities || []).includes('api'));
      const read = await Promise.all(api.map(async (o) => {
        const c = await get(`/api/organizations/${o.uuid}/prepaid/credits?include_past_credits=true`);
        return c && { org: o.name, promo: (c.promo_tranches || []).map(grant), bought: (c.tranches || []).map(grant), past: (c.past_credits?.credits || []).map(grant) };
      }));
      return { orgs: read.filter(Boolean) };
    },
  },
  // Mistral renders both monthly budgets into the subscription page's own data.
  mistral: {
    // (robots.txt sends a visitor to the login host since 19 Dec 2026, signed in or not.)
    page: 'https://admin.mistral.ai/favicon.ico',
    run: async () => {
      const html = (await (await fetch('/subscription', { headers: { accept: 'text/html' } })).text()).replaceAll('\\"', '"');
      const budgets = {};
      for (const [, name, body] of html.matchAll(/"(api|vibe)_budget":(\{[^{}]*\})/g)) budgets[name] = JSON.parse(body);
      if (!budgets.api && !budgets.vibe) throw new Error('signed out of admin.mistral.ai');
      return budgets;
    },
  },
  // Plan credits used this month, and bought credits, which never expire.
  runway: {
    page: 'https://app.runwayml.com/robots.txt',
    run: async () => {
      const token = (localStorage.getItem('RW_USER_TOKEN') || '').replace(/^"|"$/g, '');
      if (!token) throw new Error('signed out of app.runwayml.com');
      const get = async (url, extra = {}) => {
        const res = await fetch(`https://api.runwayml.com/v1/${url}`, { headers: { accept: 'application/json', authorization: `Bearer ${token}`, ...extra } });
        if (!res.ok) throw new Error(res.status === 401 ? 'signed out of app.runwayml.com' : `Runway answered HTTP ${res.status}`);
        return res.json();
      };
      const team = (await get('teams')).teams?.[0];
      const f = await get('profile/features', team ? { 'x-runway-workspace': String(team.id) } : {});
      return { limit: f.features?.permitted?.numPlanCredits, used: f.features?.used?.numPlanCredits, resetsAt: f.planCreditsResetAt, bought: team?.gpuCredits };
    },
  },
};

// Google signs each call AI Studio makes, so this reads the answer the billing page itself asks for. One row per
// monthly grant: name, account, granted, used, left, id, kind, from, until; money is [currency, units, nanos].
// The Google login that owns the credit is private, so it comes from local.json (`check.authuser`).
PAGES['google-credits'] = { page: 'https://aistudio.google.com/billing', answer: 'MakerSuiteService/BatchGetCredits' };

const LOAD_POLL_MS = 100;

/** Reads one PAGES entry in a hidden tab and returns its value. Throws with a short reason. */
export async function readPage(name, { browser, authuser, timeoutMs = 12_000 } = {}) {
  const spec = PAGES[name];
  if (!spec) throw new Error(`no page script named ${name}`);
  const port = browserPort(browser);
  let version;
  try {
    version = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) })).json();
  } catch { throw new Error('the agent Chrome is not running'); }
  return withBrowser(version.webSocketDebuggerUrl, timeoutMs, async (send, once) => {
    // Hidden tabs never show in the tab strip and die with this connection, so a crash leaves nothing open.
    const { targetId } = await send('Target.createTarget', { url: spec.answer ? 'about:blank' : spec.page, hidden: true });
    try {
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      if (spec.answer) {
        const { host } = new URL(spec.page);
        await Promise.all([send('Network.enable', {}, sessionId), send('Page.enable', {}, sessionId)]);
        // Whichever comes first: the answer, or the page a login without this account lands on.
        const answered = once((m) => m.method === 'Network.responseReceived' && m.params.type !== 'Preflight' && m.params.response.url.includes(spec.answer));
        // (A tab's main frame carries the tab's own id; Google embeds sign-in frames in pages that are signed in.)
        const signedOut = once(({ method, params: { frame, frameId = frame?.id, url = frame?.url } }) => method.startsWith('Page.') && frameId === targetId && /\/(signin|onboarding)\b/.test(url));
        const finished = [];
        once((m) => { if (m.method === 'Network.loadingFinished') finished.push(m.params.requestId); return false; });
        await send('Page.navigate', { url: spec.page + (authuser ? `?authuser=${encodeURIComponent(authuser)}` : '') }, sessionId);
        const first = await Promise.race([answered, signedOut]);
        if (first.method.startsWith('Page.')) throw new Error(`signed out of ${host}`);
        const { requestId } = first.params;
        if (!finished.includes(requestId)) await once((m) => m.method === 'Network.loadingFinished' && m.params.requestId === requestId);
        const { body, base64Encoded } = await send('Network.getResponseBody', { requestId }, sessionId);
        return JSON.parse(base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body);
      }
      const evaluate = async (expression) => {
        const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
        if (exceptionDetails) throw new Error((exceptionDetails.exception?.description || exceptionDetails.text || 'page script failed').split('\n')[0].replace(/^Error: /, ''));
        return result.value;
      };
      // A fresh tab answers for about:blank until the site loads; a signed-out site may land on a login host.
      const { origin, host } = new URL(spec.page);
      let at;
      const loaded = () => evaluate("document.readyState === 'complete' && location.protocol === 'https:' && location.origin")
        .catch((err) => { if (/context|navigat/i.test(err.message)) return false; throw err; });
      while (!(at = await loaded())) {
        await new Promise((r) => { setTimeout(r, LOAD_POLL_MS); });
      }
      if (at !== origin) throw new Error(`signed out of ${host}`);
      return await evaluate(`(${spec.run})()`);
    } finally {
      await send('Target.closeTarget', { targetId }).catch(() => {});
    }
  });
}

/** One DevTools connection to the whole browser; `work` gets send(method, params, sessionId) and once(test) for the next matching event. */
async function withBrowser(url, timeoutMs, work) {
  const socket = new WebSocket(url);
  const pending = new Map();
  const listeners = new Set();
  const once = (test) => new Promise((resolve) => { listeners.add({ test, resolve }); });
  let next = 0;
  let timer;
  const fail = (reason) => { for (const p of pending.values()) p.reject(new Error(reason)); pending.clear(); };
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.method) {
      for (const listener of listeners) if (listener.test(message)) { listeners.delete(listener); listener.resolve(message); }
      return;
    }
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message));
    else waiter.resolve(message.result);
  };
  socket.onclose = () => fail('Chrome closed the connection');
  const send = (method, params = {}, sessionId = undefined) => new Promise((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) { reject(new Error('Chrome closed the connection')); return; }
    const id = next += 1;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });
  const opened = new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error('cannot connect to the agent Chrome'));
  });
  const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs / 1000}s`)), timeoutMs); });
  try {
    return await Promise.race([opened.then(() => work(send, once)), deadline]);
  } finally {
    clearTimeout(timer);
    socket.close();
  }
}
