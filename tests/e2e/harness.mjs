// Test harness: boots the REAL gateway (dist-server/server.js, same process) and adds a separate
// localhost-only control port to simulate what a scanned phone would do — mark a device as
// connected (mocked send/validate), and emit engine events (message.in / message.status / state)
// so the signed webhooks fire exactly as in production. Nothing here ships in the server build.
//
//   PORT=3099 MONGO_URI=mongodb://127.0.0.1:27099/wa_xtest JWT_SECRET=... INTEGRATION_ALLOW_PRIVATE_URLS=true \
//   CONTROL_PORT=3098 node tests/e2e/harness.mjs
// NEVER point MONGO_URI at production.
import http from 'node:http';
import { randomUUID } from 'node:crypto';

if (!/127\.0\.0\.1|localhost/.test(process.env.MONGO_URI || '')) {
    console.error('harness: refusing to run against a non-local MONGO_URI');
    process.exit(1);
}

await import('../../dist-server/server.js');
const { SessionService } = await import('../../dist-server/services/sessionService.js');
const models = await import('../../dist-server/models/index.js');

const sends = [];
const mocked = new Set();
let seq = 0;

const mockConnect = (s, phone, pushName) => {
    const e = s.engine;
    Object.defineProperty(e, 'currentStatus', { get: () => 'CONNECTED', configurable: true });
    e.validateNumber = async (n) => !String(n).endsWith('99');
    e.checkNumbers = async (nums) => Object.fromEntries(nums.map(n => [n, !String(n).endsWith('99')]));
    e.send = async (to, type, content, caption, opts) => {
        const messageId = `3EB0XTEST${String(++seq).padStart(6, '0')}`;
        sends.push({ deviceId: s.id, to, type, content: String(content).slice(0, 200), caption, opts, messageId, at: new Date().toISOString() });
        return { success: true, timestamp: Date.now(), messageId, jid: `${to}@s.whatsapp.net` };
    };
    // A real logout must also drop the mock so the device really reads DISCONNECTED afterwards
    if (!e.__origLogout) {
        e.__origLogout = e.logout.bind(e);
        e.logout = async () => { delete e.currentStatus; mocked.delete(s.id); return e.__origLogout(); };
    }
    const st = { ...e.liveState, status: 'CONNECTED', qr: null, pairingCode: null, phone, pushName, lastSeenAt: new Date(), updatedAt: new Date() };
    e.seedLiveState(st);
    e.events.emit('state', e.liveState);
    mocked.add(s.id);
};

const mockDisconnect = (s) => {
    const e = s.engine;
    delete e.currentStatus; // back to the prototype getter
    e.seedLiveState({ status: 'DISCONNECTED', qr: null, pairingCode: null });
    e.events.emit('state', e.liveState);
    mocked.delete(s.id);
};

const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };

http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', async () => {
        try {
            const body = raw ? JSON.parse(raw) : {};
            const url = new URL(req.url, 'http://x');
            if (req.method === 'POST' && url.pathname === '/account') {
                const apiKey = 'ak_' + randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '');
                const plan = body.maxSessions ? await models.Plan.create({ name: 'xtest', maxSessions: body.maxSessions, maxConversations: 0, maxCampaignMessages: 0 }) : null;
                const u = await models.User.create({ name: body.name || 'Mudawem xtest', username: `xtest_${Date.now()}@t.test`, role: 'user', apiKey, isActive: true, planId: plan ? String(plan._id) : '' });
                return json(res, 200, { userId: String(u._id), apiKey });
            }
            if (req.method === 'POST' && url.pathname === '/suspend') {
                await models.User.updateOne({ apiKey: body.apiKey }, { $set: { isActive: body.active === true } });
                return json(res, 200, { ok: true });
            }
            const s = body.deviceId ? SessionService.getSession(body.deviceId) : null;
            if (body.deviceId && !s) return json(res, 404, { error: 'device not found' });
            if (req.method === 'POST' && url.pathname === '/mock-connect') { mockConnect(s, body.phone || '966555000900', body.pushName || 'Mudawem HR'); return json(res, 200, { ok: true, live: s.engine.liveState }); }
            if (req.method === 'POST' && url.pathname === '/mock-disconnect') { mockDisconnect(s); return json(res, 200, { ok: true }); }
            if (req.method === 'POST' && url.pathname === '/emit') {
                const p = body.payload || {};
                if (body.event === 'message.in') {
                    s.engine.events.emit('message.in', { messageId: p.messageId || `IN${Date.now()}`, from: p.from, jid: `${p.from}@s.whatsapp.net`, pushName: p.pushName || null, type: p.type || 'text', text: p.text || '', timestamp: new Date() });
                } else if (body.event === 'message.status') {
                    s.engine.events.emit('message.status', { messageId: p.messageId, status: p.status, timestamp: new Date(), error: p.error });
                } else return json(res, 400, { error: 'event must be message.in | message.status' });
                return json(res, 200, { ok: true });
            }
            if (req.method === 'GET' && url.pathname === '/sends') return json(res, 200, sends);
            if (req.method === 'GET' && url.pathname === '/deliveries') {
                const { recentDeliveries } = await import('../../dist-server/services/integrationWebhooks.js');
                return json(res, 200, recentDeliveries(url.searchParams.get('deviceId') || ''));
            }
            json(res, 404, { error: 'unknown control route' });
        } catch (e) {
            json(res, 500, { error: e.message });
        }
    });
}).listen(Number(process.env.CONTROL_PORT || 3098), '127.0.0.1', () => console.log(`[harness] control on 127.0.0.1:${process.env.CONTROL_PORT || 3098}`));
