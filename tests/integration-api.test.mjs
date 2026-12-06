// Integration-API tests with a MOCKED WhatsApp engine (a connected device without a real phone).
// Exercises send / rate limit / idempotency / check-numbers / message.status + message.in +
// device.status signed webhooks / webhook retries over real HTTP and a real (throwaway) MongoDB.
//
//   TEST_MONGO_URI=mongodb://127.0.0.1:27099/wa_mocktest node --test tests/
// Skipped when TEST_MONGO_URI is not set. NEVER point it at a production database: the DB is dropped.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac, randomUUID } from 'node:crypto';

// Each test file gets its own database (node --test runs files in parallel and each one drops its DB)
const withDbSuffix = (uri, suffix) => { const u = new URL(uri); u.pathname = '/' + (u.pathname.slice(1) || 'test') + suffix; return u.toString(); };
const MONGO = process.env.TEST_MONGO_URI ? withDbSuffix(process.env.TEST_MONGO_URI, '_v1') : undefined;
const skip = !MONGO ? 'TEST_MONGO_URI not set' : false;

let api, base, hookSrv, hookUrl, mongoose, models, SessionService, deliverWebhook, engine, device, apiKey;
let SECRET = 'mock-secret-' + randomUUID(); // the receiver always verifies with the CURRENT secret
const received = [];       // verified webhook deliveries
let hookFailuresLeft = 0;  // make the receiver fail N times (retry test)
const sendCalls = [];

const waitFor = async (pred, ms = 5000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { const v = pred(); if (v) return v; await new Promise(r => setTimeout(r, 50)); }
    return null;
};

const call = async (method, path, body, key = apiKey) => {
    const res = await fetch(base + path, {
        method,
        headers: { 'Content-Type': 'application/json', ...(key ? { 'X-API-Key': key } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: res.status, headers: res.headers, json: await res.json().catch(() => null) };
};

before(async () => {
    if (skip) return;
    process.env.MONGO_URI = MONGO;
    process.env.INTEGRATION_RATE_PER_MIN = '5';
    process.env.INTEGRATION_ALLOW_PRIVATE_URLS = 'true';
    process.env.INTEGRATION_WEBHOOK_RETRY_DELAYS_MS = '0,200,400';
    process.env.INTEGRATION_MAX_MEDIA_MB = '1';

    const express = (await import('express')).default;
    mongoose = (await import('mongoose')).default;
    const { storage } = await import('../dist-server/services/storage.js');
    await storage.init();
    await mongoose.connection.db.dropDatabase();
    models = await import('../dist-server/models/index.js');
    ({ SessionService } = await import('../dist-server/services/sessionService.js'));
    ({ deliverWebhook } = await import('../dist-server/services/integrationWebhooks.js'));
    const { createIntegrationRouter, integrationErrorHandler } = await import('../dist-server/services/integrationApi.js');

    // Tenant + API key
    apiKey = 'ak_' + randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '');
    const user = await models.User.create({ name: 'Mock Co', username: `mock_${Date.now()}@t.test`, role: 'user', apiKey, isActive: true });
    await SessionService.loadSessions();
    const id = await SessionService.createSession(String(user._id), 'mock device');
    device = SessionService.getSession(id);
    engine = device.engine;

    // ---- Mock a CONNECTED engine ----
    Object.defineProperty(engine, 'currentStatus', { get: () => 'CONNECTED' });
    engine.validateNumber = async (n) => n !== '966500000099';
    let seq = 0;
    engine.send = async (to, type, content, caption, opts) => {
        sendCalls.push({ to, type, content, caption, opts });
        return { success: true, timestamp: Date.now(), messageId: `MOCK${++seq}`, jid: `${to}@s.whatsapp.net` };
    };
    engine.checkNumbers = async (nums) => Object.fromEntries(nums.map(n => [n, n.endsWith('7')]));

    // ---- Webhook receiver that verifies the signature ----
    hookSrv = http.createServer((req, res) => {
        let raw = '';
        req.on('data', c => raw += c);
        req.on('end', () => {
            const ts = req.headers['x-mshwari-timestamp'];
            const sig = req.headers['x-mshwari-signature'];
            const expected = 'sha256=' + createHmac('sha256', SECRET).update(`${ts}.${raw}`).digest('hex');
            const fresh = Math.abs(Date.now() / 1000 - Number(ts)) < 300;
            if (hookFailuresLeft > 0) { hookFailuresLeft--; res.writeHead(500); return res.end('fail'); }
            received.push({ event: req.headers['x-mshwari-event'], valid: sig === expected && fresh, body: JSON.parse(raw) });
            res.writeHead(200); res.end('ok');
        });
    });
    await new Promise(r => hookSrv.listen(0, '127.0.0.1', r));
    hookUrl = `http://127.0.0.1:${hookSrv.address().port}/webhook.php?d=${id}`;

    const app = express();
    app.use(express.json({ limit: '50mb' }));
    app.use('/api/integration/v1', createIntegrationRouter());
    app.use('/api/integration/v1', integrationErrorHandler);
    api = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    base = `http://127.0.0.1:${api.address().port}/api/integration/v1`;
});

after(async () => {
    if (skip) return;
    api?.close(); hookSrv?.close();
    await mongoose.connection.db.dropDatabase().catch(() => {});
    await mongoose.disconnect();
});

test('webhook configured; secret never returned', { skip }, async () => {
    const r = await call('PUT', `/devices/${device.id}/webhook`, { url: hookUrl, secret: SECRET, events: ['message.in', 'message.status', 'device.status'] });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.data, { url: hookUrl, events: ['message.in', 'message.status', 'device.status'] });
    const g = await call('GET', `/devices/${device.id}/webhook`);
    assert.equal(g.json.data.hasSecret, true);
    assert.equal(JSON.stringify(g.json).includes(SECRET), false);
    const d = await call('GET', '/devices');
    assert.equal(d.json.data[0].webhookUrl, hookUrl);
    assert.equal(JSON.stringify(d.json).includes(SECRET), false);
});

test('send text: real message id, Saudi local number normalized, tracking rows written', { skip }, async () => {
    const r = await call('POST', `/devices/${device.id}/messages`, { to: '0501234567', type: 'text', text: 'مرحبا أحمد', clientRef: 'leave-123' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.data.messageId, 'MOCK1');
    assert.equal(r.json.data.to, '966501234567');
    assert.equal(r.json.data.status, 'sent');
    assert.ok(Date.parse(r.json.data.timestamp));
    assert.deepEqual(sendCalls.at(-1), { to: '966501234567', type: 'text', content: 'مرحبا أحمد', caption: undefined, opts: { mimeType: undefined, fileName: undefined } });
    const row = await models.ApiMessage.findOne({ sessionId: device.id, messageId: 'MOCK1' }).lean();
    assert.equal(row.clientRef, 'leave-123');
    const log = await models.ChatLog.findOne({ sessionId: device.id, messageId: 'MOCK1' }).lean();
    assert.equal(log.role, 'assistant');
    assert.equal(log.source, 'api');
});

test('send: clientRef makes retries idempotent (no second WhatsApp send)', { skip }, async () => {
    const n = sendCalls.length;
    const r = await call('POST', `/devices/${device.id}/messages`, { to: '0501234567', type: 'text', text: 'مرحبا أحمد', clientRef: 'leave-123' });
    assert.equal(r.status, 200);
    assert.equal(r.json.data.messageId, 'MOCK1');
    assert.equal(r.json.data.duplicate, true);
    assert.equal(sendCalls.length, n);
});

test('send document by URL with fileName + caption', { skip }, async () => {
    const r = await call('POST', `/devices/${device.id}/messages`, { to: '966501234567', type: 'document', mediaUrl: 'https://files.example.com/p.pdf', fileName: 'payslip-10.pdf', caption: 'مسير أكتوبر' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const c = sendCalls.at(-1);
    assert.equal(c.type, 'document');
    assert.equal(c.content, 'https://files.example.com/p.pdf');
    assert.equal(c.caption, 'مسير أكتوبر');
    assert.deepEqual(c.opts, { mimeType: undefined, fileName: 'payslip-10.pdf' });
});

test('send validation errors', { skip }, async () => {
    let r = await call('POST', `/devices/${device.id}/messages`, { to: '12', type: 'text', text: 'x' });
    assert.equal(r.status, 422); assert.equal(r.json.error_code, 'INVALID_NUMBER'); assert.equal(r.json.success, false);
    r = await call('POST', `/devices/${device.id}/messages`, { to: '0501234567', type: 'sticker', text: 'x' });
    assert.equal(r.status, 422); assert.equal(r.json.error_code, 'VALIDATION_ERROR');
    r = await call('POST', `/devices/${device.id}/messages`, { to: '0501234567', type: 'text' });
    assert.equal(r.status, 422);
    r = await call('POST', `/devices/${device.id}/messages`, { to: '0501234567', type: 'image' });
    assert.equal(r.status, 422);
    r = await call('POST', `/devices/${device.id}/messages`, { to: '0501234567', type: 'image', mediaUrl: 'ftp://x.test/a.png' });
    assert.equal(r.status, 422); assert.equal(r.json.error_code, 'INVALID_URL');
    const big = Buffer.alloc(1.5 * 1024 * 1024, 1).toString('base64');
    r = await call('POST', `/devices/${device.id}/messages`, { to: '0501234567', type: 'image', mediaBase64: big });
    assert.equal(r.status, 422); assert.equal(r.json.error_code, 'MEDIA_TOO_LARGE');
});

test('send: NUMBER_NOT_REGISTERED unless validate=false', { skip }, async () => {
    let r = await call('POST', `/devices/${device.id}/messages`, { to: '966500000099', type: 'text', text: 'x' });
    assert.equal(r.status, 422); assert.equal(r.json.error_code, 'NUMBER_NOT_REGISTERED');
    r = await call('POST', `/devices/${device.id}/messages`, { to: '966500000099', type: 'text', text: 'x', validate: false });
    assert.equal(r.status, 200);
});

// Slots used so far: 4 of 5 (validation failures and idempotent retries do not consume a slot).
test('rate limit → 429 RATE_LIMITED with Retry-After', { skip }, async () => {
    let last;
    for (let i = 0; i < 8; i++) {
        last = await call('POST', `/devices/${device.id}/messages`, { to: '966501234567', type: 'text', text: 'burst ' + i, validate: false });
        if (last.status === 429) break;
    }
    assert.equal(last.status, 429);
    assert.equal(last.json.error_code, 'RATE_LIMITED');
    assert.ok(Number(last.headers.get('retry-after')) >= 1);
    assert.ok(last.json.retryAfter >= 1);
});

test('check-numbers: normalizes and reports existence', { skip }, async () => {
    const r = await call('POST', `/devices/${device.id}/check-numbers`, { numbers: ['0501234567', '966501234560', 'bad'] });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.json.data, [
        { input: '0501234567', number: '966501234567', exists: true },
        { input: '966501234560', number: '966501234560', exists: false },
        { input: 'bad', number: null, exists: false }
    ]);
    const tooMany = await call('POST', `/devices/${device.id}/check-numbers`, { numbers: Array.from({ length: 51 }, (_, i) => '9665000000' + String(i).padStart(2, '0')) });
    assert.equal(tooMany.status, 422);
});

test('message.status webhooks: forward-only transitions, signed', { skip }, async () => {
    received.length = 0;
    engine.events.emit('message.status', { messageId: 'MOCK1', status: 'delivered', timestamp: new Date() });
    const d = await waitFor(() => received.find(x => x.event === 'message.status' && x.body.data.status === 'delivered'));
    assert.ok(d, 'delivered webhook');
    assert.equal(d.valid, true);
    assert.equal(d.body.deviceId, device.id);
    assert.deepEqual(Object.keys(d.body).sort(), ['data', 'deviceId', 'event', 'timestamp']);
    assert.equal(d.body.data.messageId, 'MOCK1');
    assert.equal(d.body.data.to, '966501234567');

    engine.events.emit('message.status', { messageId: 'MOCK1', status: 'delivered', timestamp: new Date() }); // duplicate
    engine.events.emit('message.status', { messageId: 'MOCK1', status: 'read', timestamp: new Date() });
    const rd = await waitFor(() => received.find(x => x.body.data.status === 'read'));
    assert.ok(rd); assert.equal(rd.valid, true);
    engine.events.emit('message.status', { messageId: 'MOCK1', status: 'delivered', timestamp: new Date() }); // backwards
    engine.events.emit('message.status', { messageId: 'NOT_AN_API_MSG', status: 'read', timestamp: new Date() });
    await new Promise(r => setTimeout(r, 2600));
    assert.equal(received.filter(x => x.event === 'message.status').length, 2);
    const row = await models.ApiMessage.findOne({ sessionId: device.id, messageId: 'MOCK1' }).lean();
    assert.equal(row.status, 'read');
    assert.ok(row.deliveredAt && row.readAt);

    const msgs = await call('GET', `/devices/${device.id}/conversations/0501234567/messages`);
    assert.equal(msgs.status, 200);
    assert.equal(msgs.json.data.find(m => m.messageId === 'MOCK1').status, 'read');
});

test('message.in and device.status webhooks (deduplicated)', { skip }, async () => {
    received.length = 0;
    engine.events.emit('message.in', { messageId: 'IN1', from: '966501234567', jid: '966501234567@s.whatsapp.net', pushName: 'أحمد', type: 'text', text: 'رصيد إجازاتي؟', timestamp: new Date() });
    const m = await waitFor(() => received.find(x => x.event === 'message.in'));
    assert.ok(m); assert.equal(m.valid, true);
    assert.deepEqual(Object.keys(m.body.data).sort(), ['aiHandled', 'from', 'messageId', 'pushName', 'text', 'timestamp', 'type']);
    assert.equal(m.body.data.text, 'رصيد إجازاتي؟');

    const st = { status: 'CONNECTED', qr: null, pairingCode: null, phone: '966555555555', pushName: 'HR', lastSeenAt: new Date(), lastError: null, updatedAt: new Date() };
    engine.events.emit('state', st);
    engine.events.emit('state', { ...st, updatedAt: new Date() }); // same status → no second webhook
    engine.events.emit('state', { ...st, status: 'CONNECTING' });  // not notified
    await waitFor(() => received.find(x => x.event === 'device.status'));
    await new Promise(r => setTimeout(r, 300));
    const ds = received.filter(x => x.event === 'device.status');
    assert.equal(ds.length, 1);
    assert.deepEqual(ds[0].body.data, { status: 'CONNECTED', phone: '966555555555', pushName: 'HR' });
    assert.equal(ds[0].valid, true);
    const doc = await models.Session.findOne({ id: device.id }).lean();
    assert.equal(doc.phone, '966555555555'); // persisted on CONNECTED
});

test('webhook retries: 2 failures then success → 3 attempts', { skip }, async () => {
    hookFailuresLeft = 2;
    const rec = await deliverWebhook(device.id, { url: hookUrl, secret: SECRET, events: ['message.in'] }, 'message.in', { messageId: 'R1' });
    assert.equal(rec.ok, true);
    assert.equal(rec.attempts, 3);
    hookFailuresLeft = 5;
    const rec2 = await deliverWebhook(device.id, { url: hookUrl, secret: SECRET, events: ['message.in'] }, 'message.in', { messageId: 'R2' });
    assert.equal(rec2.ok, false);
    assert.equal(rec2.attempts, 3);
    assert.equal(rec2.httpStatus, 500);
    hookFailuresLeft = 0;
    const off = await deliverWebhook(device.id, { url: hookUrl, secret: SECRET, events: ['device.status'] }, 'message.in', {});
    assert.equal(off, null); // event not subscribed
});

test('retries use the CURRENT webhook config (secret rotated / webhook removed mid-retry)', { skip }, async () => {
    const live = { url: hookUrl, secret: SECRET, events: ['message.in'] };
    received.length = 0;
    hookFailuresLeft = 1;
    const p = deliverWebhook(device.id, () => live, 'message.in', { messageId: 'ROT1' });
    await new Promise(r => setTimeout(r, 100));          // 1st attempt failed (500)
    SECRET = live.secret = 'rotated-' + randomUUID();     // customer rotates the secret
    const rec = await p;
    assert.equal(rec.ok, true);
    assert.equal(rec.attempts, 2);
    assert.equal(received.at(-1).valid, true);             // signed with the NEW secret
    hookFailuresLeft = 1;
    let cfg = { ...live };
    const p2 = deliverWebhook(device.id, () => cfg, 'message.in', { messageId: 'ROT2' });
    await new Promise(r => setTimeout(r, 100));
    cfg = null;                                            // webhook removed
    const rec2 = await p2;
    assert.equal(rec2.ok, false);
    assert.equal(rec2.attempts, 1);
    assert.match(rec2.error, /removed/);
    hookFailuresLeft = 0;
});

test('conversations + analytics map ChatLog rows', { skip }, async () => {
    const now = Math.floor(Date.now() / 1000);
    await models.ChatLog.create([
        { sessionId: device.id, remoteJid: '966501234567@s.whatsapp.net', role: 'user', text: 'سؤال 1', pushName: 'أحمد', timestamp: now + 1, messageId: 'IN-A' },
        { sessionId: device.id, remoteJid: '966501234567@s.whatsapp.net', role: 'user', text: 'سؤال 2', pushName: 'أحمد', timestamp: now + 2, messageId: 'IN-B' }
    ]);
    const c = await call('GET', `/devices/${device.id}/conversations?limit=10`);
    assert.equal(c.status, 200);
    const conv = c.json.data.find(x => x.number === '966501234567');
    assert.ok(conv, JSON.stringify(c.json.data));
    assert.equal(conv.lastMessage, 'سؤال 2');
    assert.equal(conv.unread, 2);
    assert.equal(conv.name, 'أحمد');
    const m = await call('GET', `/devices/${device.id}/conversations/966501234567/messages?limit=2`);
    assert.deepEqual(m.json.data.map(x => [x.direction, x.text]), [['in', 'سؤال 1'], ['in', 'سؤال 2']]);
    const older = await call('GET', `/devices/${device.id}/conversations/966501234567/messages?limit=50&before=${now + 1}`);
    assert.ok(older.json.data.every(x => Date.parse(x.timestamp) < (now + 1) * 1000));
    const a = await call('GET', `/devices/${device.id}/analytics?days=7`);
    assert.equal(a.status, 200);
    assert.equal(a.json.data.daily.length, 7);
    assert.ok(a.json.data.totals.in >= 2);
    assert.ok(a.json.data.totals.out >= 3);
    assert.equal(a.json.data.apiDelivery.read, 1);
});
