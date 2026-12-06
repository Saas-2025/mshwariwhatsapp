// Test harness: boots the REAL gateway (dist-server/server.js, same process) and adds a separate
// localhost-only control port to play the phone's part for a client system (e.g. Mudawem):
//   - mark a device as linked (a fake Baileys socket: sends are captured, numbers ending 99 are
//     "not on WhatsApp"); the REAL engine code then runs for every send / reply / webhook
//   - inject inbound messages (text / image / voice note / document) through the real
//     WhatsAppEngine.processMessage() → media capture, STT, sentiment, AI reply, hand-off, webhooks
//   - simulate a reply typed on the phone, a campaign send, delivery receipts
//   - optional offline AI (HARNESS_FAKE_AI=1): Groq chat/Whisper answered locally and scriptable
// Nothing here ships in the server build.
//
//   PORT=3099 MONGO_URI=mongodb://127.0.0.1:27099/wa_xtest JWT_SECRET=... INTEGRATION_ALLOW_PRIVATE_URLS=true \
//   HARNESS_FAKE_AI=1 ENGINE_DELAY_SCALE=0 CONTROL_PORT=3098 node tests/e2e/harness.mjs
// NEVER point MONGO_URI at production.
//
// Control routes (JSON):
//   POST /account {name?, maxSessions?}                → {userId, apiKey}
//   POST /suspend {apiKey, active}
//   POST /mock-connect {deviceId, phone?, pushName?}   → fake linked phone
//   POST /mock-disconnect {deviceId}
//   POST /inbound {deviceId, from, text?, kind?: text|image|audio|document, base64?, mimeType?, fileName?, caption?, seconds?, pushName?, messageId?, declaredSize? (simulate >16 MB)}
//   POST /phone-reply {deviceId, to, text}
//   POST /campaign-send {deviceId, to, text}
//   POST /emit {deviceId, event: message.status, payload: {messageId, status}}   (also message.in for v1 tests)
//   POST /ai-script {reply?, sentiment?, transcript?, summary?}   (HARNESS_FAKE_AI only; null clears)
//   GET  /sends   GET /deliveries?deviceId=   GET /ai-calls
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { attachFakeSocket, installFakeAI, inboundText, inboundImage, inboundVoice, inboundDocument, phoneReply } from '../support/fakes.mjs';

if (!/127\.0\.0\.1|localhost/.test(process.env.MONGO_URI || '')) {
    console.error('harness: refusing to run against a non-local MONGO_URI');
    process.exit(1);
}
let fakeAI = null;
if (process.env.HARNESS_FAKE_AI === '1') {
    process.env.GROQ_API_KEY = process.env.GROQ_API_KEY || 'gsk_harness_offline';
    fakeAI = installFakeAI();
}

await import('../../dist-server/server.js');
const { SessionService } = await import('../../dist-server/services/sessionService.js');
const models = await import('../../dist-server/models/index.js');

const sendLists = new Map(); // deviceId → captured sends

const mockConnect = (s, phone, pushName) => {
    const list = attachFakeSocket(s.engine, { phone, pushName });
    sendLists.set(s.id, list);
};

const allSends = () => Array.from(sendLists.entries()).flatMap(([deviceId, list]) => list.map(x => ({
    deviceId, to: x.to, messageId: x.id, at: x.at,
    type: x.content.text !== undefined ? 'text' : Object.keys(x.content).find(k => ['image', 'video', 'audio', 'document'].includes(k)) || 'other',
    content: x.content.text ?? x.content.caption ?? `[${Object.keys(x.content)[0]}]`,
    ptt: x.content.ptt, mimetype: x.content.mimetype, fileName: x.content.fileName
})));

const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };

const control = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', async () => {
        try {
            const body = raw ? JSON.parse(raw) : {};
            const url = new URL(req.url, 'http://x');
            const route = `${req.method} ${url.pathname}`;
            if (route === 'POST /account') {
                const apiKey = 'ak_' + randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '');
                const plan = body.maxSessions ? await models.Plan.create({ name: 'xtest', maxSessions: body.maxSessions, maxConversations: 0, maxCampaignMessages: 0 }) : null;
                const u = await models.User.create({ name: body.name || 'Mudawem xtest', username: `xtest_${Date.now()}@t.test`, role: 'user', apiKey, isActive: true, planId: plan ? String(plan._id) : '' });
                return json(res, 200, { userId: String(u._id), apiKey });
            }
            if (route === 'POST /suspend') {
                await models.User.updateOne({ apiKey: body.apiKey }, { $set: { isActive: body.active === true } });
                return json(res, 200, { ok: true });
            }
            if (route === 'GET /sends') return json(res, 200, allSends());
            if (route === 'GET /ai-calls') return json(res, 200, fakeAI ? fakeAI.calls : null);
            if (route === 'POST /ai-script') {
                if (!fakeAI) return json(res, 400, { error: 'start the harness with HARNESS_FAKE_AI=1' });
                for (const k of ['reply', 'sentiment', 'transcript', 'summary']) if (k in body) fakeAI.script[k] = body[k] === null ? undefined : body[k];
                return json(res, 200, { ok: true, script: fakeAI.script });
            }
            if (route === 'GET /deliveries') {
                const { recentDeliveries } = await import('../../dist-server/services/integrationWebhooks.js');
                return json(res, 200, recentDeliveries(url.searchParams.get('deviceId') || ''));
            }

            const s = body.deviceId ? SessionService.getSession(body.deviceId) : null;
            if (!s) return json(res, 404, { error: 'device not found' });
            const e = s.engine;

            if (route === 'POST /mock-connect') { mockConnect(s, body.phone || '966555000900', body.pushName || 'Mudawem HR'); return json(res, 200, { ok: true, live: e.liveState }); }
            if (route === 'POST /mock-disconnect') { await e.logout(); return json(res, 200, { ok: true, live: e.liveState }); }
            if (route === 'POST /inbound') {
                const from = String(body.from || '').replace(/\D/g, '');
                const bytes = body.base64 ? Buffer.from(String(body.base64).replace(/^data:[^,]*,/, ''), 'base64') : null;
                const opts = { id: body.messageId, pushName: body.pushName || 'عميل', ...(body.declaredSize ? { fileLength: Number(body.declaredSize) } : {}) };
                const kind = body.kind || 'text';
                const msg = kind === 'image' ? inboundImage(from, bytes, { ...opts, caption: body.caption, mimetype: body.mimeType || 'image/jpeg' })
                    : kind === 'audio' ? inboundVoice(from, bytes, { ...opts, seconds: body.seconds || 2 })
                        : kind === 'document' ? inboundDocument(from, bytes, { ...opts, fileName: body.fileName || 'file.pdf', mimetype: body.mimeType || 'application/pdf', caption: body.caption })
                            : inboundText(from, String(body.text || ''), opts);
                await e.processMessage(msg, 'notify');
                return json(res, 200, { ok: true, messageId: msg.key.id });
            }
            if (route === 'POST /phone-reply') {
                const msg = phoneReply(String(body.to || '').replace(/\D/g, ''), String(body.text || ''));
                await e.processMessage(msg, 'notify');
                return json(res, 200, { ok: true, messageId: msg.key.id });
            }
            if (route === 'POST /campaign-send') {
                const r = await e.send(String(body.to), 'text', String(body.text || ''), undefined, undefined, { source: 'campaign' });
                return json(res, 200, { ok: true, messageId: r.messageId });
            }
            if (route === 'POST /emit') {
                const p = body.payload || {};
                if (body.event === 'message.status') {
                    e.events.emit('message.status', { messageId: p.messageId, status: p.status, timestamp: new Date(), error: p.error });
                } else if (body.event === 'message.in') {
                    e.events.emit('message.in', { messageId: p.messageId || `IN${Date.now()}`, from: p.from, jid: `${p.from}@s.whatsapp.net`, pushName: p.pushName || null, type: p.type || 'text', text: p.text || '', aiHandled: false, timestamp: new Date() });
                } else return json(res, 400, { error: 'event must be message.status | message.in' });
                return json(res, 200, { ok: true });
            }
            json(res, 404, { error: 'unknown control route' });
        } catch (err) {
            json(res, 500, { error: err.message });
        }
    });
});
// Long keep-alive: clients poll the DB between control calls; Node's 5 s default races with socket reuse (ECONNRESET).
control.keepAliveTimeout = 120000;
control.headersTimeout = 125000;
control.listen(Number(process.env.CONTROL_PORT || 3098), '127.0.0.1', () => console.log(`[harness] control on 127.0.0.1:${process.env.CONTROL_PORT || 3098}${fakeAI ? ' (offline AI)' : ''}`));
