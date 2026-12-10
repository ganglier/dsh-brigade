/**
 * The Web UI data channel for the brigade panel.
 *
 * The right-sidebar tab is a client plugin; browsers cannot read the filesystem,
 * so the host exposes three loopback routes on the same origin as the GUI:
 *
 * - `GET  /brigade/panel?root=<abs path>` — the same snapshot `renderPanel` prints;
 * - `POST /brigade/approve`               — a human clicking Approve in the panel;
 * - `GET  /brigade/roots`                 — repositories this session has touched.
 *
 * Approve is the only mutating route, and it writes exactly what `/brigade approve`
 * writes (`approveSteps`), so the button and the command cannot diverge.
 * Routes are optional: without a `webServer` service the text panel still works.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { statSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { approveSteps } from './approve.js';
import { withRepoWrite } from './coordinator.js';
import { panelSnapshot, renderPanel } from './panel.js';

/** Repositories seen this process: the HTTP request carries no session context. */
const known = { roots: new Set(), last: undefined };

/** Record the main root of a tool call so the route can resolve a repository. */
export function noteRoot(root) {
  if (typeof root !== 'string' || root === '') return;
  known.roots.add(root);
  known.last = root;
}

/** Only roots that actually contain a brigade layout are addressable. */
function isbrigadeRoot(root) {
  if (typeof root !== 'string' || root === '' || !isAbsolute(root)) return false;
  try {
    return statSync(join(root, 'brigade', 'registry')).isDirectory();
  } catch {
    return false;
  }
}

function resolveRoot(requested) {
  // An explicit root is authoritative: never silently swap in another repository
  // when the caller named one (a wrong path must be a 404, not someone else's tree).
  if (typeof requested === 'string' && requested !== '') return isbrigadeRoot(requested) ? requested : undefined;
  if (isbrigadeRoot(known.last)) return known.last;
  for (const root of known.roots) if (isbrigadeRoot(root)) return root;
  return undefined;
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(payload));
}

/**
 * A human approval must not be writable by a web page or another local script.
 * The panel is served from the loopback GUI origin, so the browser sends
 * `Origin` equal to `Host` for the same-origin POST; a cross-site page gets a
 * preflight it cannot pass (or a 403 here). The token is handed out only with
 * the panel body, which a cross-origin page cannot read.
 *
 * Residual risk (documented, not solved): a local process that can read this
 * process's panel endpoint can also scrape the token. Loopback means "same
 * machine", not "same user".
 */
function isLoopbackHost(host) {
  return /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(String(host ?? ''));
}

/** Loopback by ADDRESS too: a spoofed Host header is not a local connection. */
function isLoopbackPeer(req) {
  const address = String(req.socket?.remoteAddress ?? '');
  return address === '' || address === '::1' || address === '127.0.0.1' || address.startsWith('::ffff:127.') || address === '::ffff:127.0.0.1';
}

function tokenMatches(actual, expected) {
  const a = Buffer.from(String(actual ?? ''));
  const b = Buffer.from(String(expected ?? ''));
  return a.length === b.length && timingSafeEqual(a, b);
}

function sameOrigin(req) {
  const host = req.headers?.host;
  const origin = req.headers?.origin;
  if (origin === undefined) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

async function readBody(req, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const error = new Error('request body too large');
      error.code = 'E_BODY_TOO_LARGE';
      throw error;
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.trim() === '') return {};
  return JSON.parse(text);
}

/**
 * Register the routes on the host web server.
 * @returns {() => void} dispose
 */
export function registerbrigadeRoutes(webServer, config = {}) {
  const token = randomBytes(16).toString('hex');
  // TEST P0-2: one process-wide token handed to anonymous loopback callers made
  // self-approval a two-line script. Off by default; a human can opt in by
  // configuring `panelApproval: true` (still token-gated and same-origin).
  const allowPanelApprove = config.panelApproval === true;
  return webServer.register({
    kind: 'prefix',
    path: '/brigade',
    handler: async (req, res) => {
      const url = typeof req.url === 'string' ? req.url : '';
      const method = typeof req.method === 'string' ? req.method : 'GET';
      const [path = '', search = ''] = url.split('?');
      const params = new URLSearchParams(search);
      try {
        if (!isLoopbackHost(req.headers?.host) || !isLoopbackPeer(req)) {
          sendJson(res, 403, { ok: false, message: 'brigade routes are loopback-only' });
          return;
        }
        if (method === 'GET' && path === '/brigade/roots') {
          // Names only: the absolute path is already visible to the panel that
          // owns it, and the route is reachable by any local process.
          sendJson(res, 200, {
            ok: true,
            count: known.roots.size,
            last: known.last ? basename(known.last) : null,
          });
          return;
        }
        if (method === 'GET' && path === '/brigade/panel') {
          const root = resolveRoot(params.get('root') ?? undefined);
          if (!root) {
            sendJson(res, 404, { ok: false, message: 'no brigade repository yet — run brigade_plan in a session first' });
            return;
          }
          sendJson(res, 200, {
            ok: true,
            root,
            ...(allowPanelApprove ? { token } : {}),
            approval_enabled: allowPanelApprove,
            text: renderPanel(root, config),
            panel: panelSnapshot(root, config),
          });
          return;
        }
        if (method === 'POST' && path === '/brigade/approve') {
          if (!allowPanelApprove) {
            sendJson(res, 403, {
              ok: false,
              message: 'panel approval is disabled (config `panelApproval: true` enables it); a human runs /brigade approve',
            });
            return;
          }
          if (!sameOrigin(req)) {
            sendJson(res, 403, { ok: false, message: 'approve requires a same-origin request from the brigade panel' });
            return;
          }
          if (!tokenMatches(req.headers?.['x-brigade-token'], token)) {
            sendJson(res, 403, { ok: false, message: 'missing panel token — refresh the panel' });
            return;
          }
          if (!/^application\/json\b/i.test(String(req.headers?.['content-type'] ?? ''))) {
            sendJson(res, 415, { ok: false, message: 'approve body must be application/json' });
            return;
          }
          const body = await readBody(req).catch((error) => {
            if (error?.code === 'E_BODY_TOO_LARGE') return undefined;
            throw error;
          });
          if (body === undefined) {
            sendJson(res, 413, { ok: false, message: 'approve body is too large' });
            return;
          }
          // The panel must name its repository: falling back to "last touched"
          // would approve a node in a different repo than the one shown.
          const requestedRoot = body.root ?? params.get('root') ?? undefined;
          if (!requestedRoot) {
            sendJson(res, 400, { ok: false, message: 'approve needs the repository root (root)' });
            return;
          }
          const root = resolveRoot(requestedRoot);
          if (!root) {
            sendJson(res, 404, { ok: false, message: 'no brigade repository at that root — run brigade_plan in a session first' });
            return;
          }
          const ids = Array.isArray(body.ids) ? body.ids.filter((id) => typeof id === 'string' && id.startsWith('T-')) : [];
          const all = body.all === true;
          if (!all && ids.length === 0) {
            sendJson(res, 400, { ok: false, message: 'name the nodes to approve, or pass all:true' });
            return;
          }
          const { signed, notes } = await withRepoWrite(root, async () =>
            approveSteps(root, { all, ids, note: 'Web UI panel approve' }),
          );
          sendJson(res, 200, {
            ok: true,
            signed,
            message: notes.length > 0 ? notes.join('\n') : 'nothing to approve (only planned steps are approvable).',
            root,
            text: renderPanel(root, config),
            panel: panelSnapshot(root, config),
          });
          return;
        }
        sendJson(res, 404, { ok: false, message: `unknown brigade route: ${method} ${path}` });
      } catch (error) {
        sendJson(res, 500, { ok: false, message: error instanceof Error ? error.message : String(error) });
      }
    },
  });
}

/**
 * Wire the routes when the host offers a `webServer`.
 * Optional service by design: a missing web server must never block the tools.
 */
export function installPanelRoutes(ctx, config = {}) {
  const start = (scope) => {
    let server;
    try {
      server = scope.get?.('webServer');
    } catch {
      return;
    }
    if (!server || typeof server.register !== 'function') return;
    const dispose = registerbrigadeRoutes(server, config);
    scope.effect(() => () => dispose(), 'brigade: panel routes');
  };
  let available = false;
  try {
    available = Boolean(ctx.get?.('webServer'));
  } catch {
    available = false;
  }
  if (available) {
    start(ctx);
    return;
  }
  ctx.inject(['webServer'], (scoped) => start(scoped));
}
