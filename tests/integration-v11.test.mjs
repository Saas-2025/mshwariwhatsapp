// v1.1 integration tests with a REAL WhatsAppEngine on a FAKE Baileys socket, an offline Groq/Whisper
// stub, real HTTP, real (throwaway) MongoDB + GridFS:
// media capture + download, transcript, sentiment, aiHandled, message.out (ai/phone/campaign/dashboard,
// never for API sends), conversation.handoff (tags, categories, reasons, negative streak, once per
// window, pause until resumed), bot pause/resume API, sentiment API, agent hand-off settings,
// audio → OGG/Opus voice note, enriched conversation messages, media expiry, legacy webhook unchanged.
//
//   TEST_MONGO_URI=mongodb://127.0.0.1:27099/wa_v11test node --test tests/integration-v11.test.mjs
// NEVER point TEST_MONGO_URI at production: the database is dropped.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac, randomUUID } from 'node:crypto';
import { attachFakeSocket, installFakeAI, inboundText, inboundImage, inboundVoice, phoneReply, makeAudio } from './support/fakes.mjs';

// Each test file gets its own database (node --test runs files in parallel and each one drops its DB)
const withDbSuffix = (uri, suffix) => { const u = new URL(uri); u.pathname = '/' + (u.pathname.slice(1) || 'test') + suffix; return u.toString(); };
const MONGO = process.env.TEST_MONGO_URI ? withDbSuffix(process.env.TEST_MONGO_URI, '_v11') : undefined;
const skip = !MONGO ? 'TEST_MONGO_URI not set' : false;

let ai, api, base, hookSrv, legacySrv, mongoose, models, SessionService, mediaStore, engine, device, apiKey, sends;
const SECRET = 'v11-secret-' + randomUUID();
const hooks = [];
const legacy = [];
const C1 = '966501111111', C2 = '966502222222', C3 = '966503333333', C4 = '966504444444';

const waitFor = async (pred, ms = 5000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { const v = pred(); if (v) return v; await new Promise(r => setTimeout(r, 40)); }
    return null;
};
const call = async (method, path, body, key = apiKey) => {
    const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(key ? { 'X-API-Key': key } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const ct = res.headers.get('content-type') || '';
    return { status: res.status, headers: res.headers, json: ct.includes('json') ? await res.json() : null, buf: ct.includes('json') ? null : Buffer.from(await res.arrayBuffer()) };
};
const ofEvent = (ev, pred = () => true) => hooks.filter(h => h.event === ev && pred(h.body.data));

before(async () => {
    if (skip) return;
    process.env.MONGO_URI = MONGO;
    process.env.ENGINE_DELAY_SCALE = '0';
    process.env.GROQ_API_KEY = 'gsk_test_offline';
    process.env.INTEGRATION_ALLOW_PRIVATE_URLS = 'true';
    process.env.INTEGRATION_WEBHOOK_RETRY_DELAYS_MS = '0,200,400';
    ai = installFakeAI();

    const express = (await import('express')).default;
    mongoose = (await import('mongoose')).default;
    const { storage } = await import('../dist-server/services/storage.js');
    await storage.init();
    await mongoose.connection.db.dropDatabase();
    models = await import('../dist-server/models/index.js');
    mediaStore = await import('../dist-server/services/mediaStore.js');
    ({ SessionService } = await import('../dist-server/services/sessionService.js'));
    const { createIntegrationRouter, integrationErrorHandler } = await import('../dist-server/services/integrationApi.js');

    apiKey = 'ak_' + randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '');
    const user = await models.User.create({ name: 'V11 Co', username: `v11_${Date.now()}@t.test`, role: 'user', apiKey, isActive: true });
    await SessionService.loadSessions();
    const id = await SessionService.createSession(String(user._id), 'support line');
    device = SessionService.getSession(id);
    engine = device.engine;
    sends = attachFakeSocket(engine);
    await models.AIAgent.create({ userId: String(user._id), sessionId: id, isActive: true, systemPrompt: 'أنت مساعد الدعم.', knowledgeBase: [{ id: 'k1', question: 'متى يبدأ الدوام', answer: '7:30' }] });

    hookSrv = http.createServer((req, res) => {
        let raw = ''; req.on('data', c => raw += c); req.on('end', () => {
            const tsH = req.headers['x-mshwari-timestamp'];
            const ok = req.headers['x-mshwari-signature'] === 'sha256=' + createHmac('sha256', SECRET).update(`${tsH}.${raw}`).digest('hex');
            hooks.push({ event: req.headers['x-mshwari-event'], valid: ok, body: JSON.parse(raw) });
            res.writeHead(200); res.end('ok');
        });
    });
    await new Promise(r => hookSrv.listen(0, '127.0.0.1', r));
    legacySrv = http.createServer((req, res) => { let raw = ''; req.on('data', c => raw += c); req.on('end', () => { legacy.push(JSON.parse(raw)); res.writeHead(200); res.end(); }); });
    await new Promise(r => legacySrv.listen(0, '127.0.0.1', r));
    await models.Session.updateOne({ id }, { $set: { webhooks: [{ name: 'n8n', url: `http://127.0.0.1:${legacySrv.address().port}/n8n` }] } });

    const app = express();
    app.use(express.json({ limit: '50mb' }));
    app.use('/api/integration/v1', createIntegrationRouter());
    app.use('/api/integration/v1', integrationErrorHandler);
    api = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    base = `http://127.0.0.1:${api.address().port}/api/integration/v1`;
});

after(async () => {
    if (skip) return;
    ai?.restore(); api?.close(); hookSrv?.close(); legacySrv?.close();
    await mongoose.connection.db.dropDatabase().catch(() => { });
    await mongoose.disconnect();
});

test('without an integration webhook nothing new happens (no media stored, no sentiment call)', { skip }, async () => {
    const before = ai.calls.sentiment;
    await engine.processMessage(inboundImage(C4, Buffer.from('jpegbytes'), { caption: 'صورة' }), 'notify');
    assert.equal(await mediaStore.IntegrationMedia.countDocuments({}), 0);
    assert.equal(ai.calls.sentiment, before);
    // the legacy/n8n webhook still gets its old payload, unchanged
    const l = await waitFor(() => legacy.find(x => x.from === C4));
    assert.ok(l);
    assert.deepEqual(Object.keys(l).sort(), ['content', 'event', 'from', 'full_message', 'pushName', 'session_id', 'timestamp', 'type']);
    assert.equal(l.event, 'message.received');
});

test('subscribe to all five events', { skip }, async () => {
    const r = await call('PUT', `/devices/${device.id}/webhook`, { url: `http://127.0.0.1:${hookSrv.address().port}/wh`, secret: SECRET, events: ['message.in', 'message.status', 'device.status', 'message.out', 'conversation.handoff'] });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.data.events.length, 5);
    const bad = await call('PUT', `/devices/${device.id}/webhook`, { url: `http://127.0.0.1:${hookSrv.address().port}/wh`, secret: SECRET, events: ['message.out', 'nope'] });
    assert.equal(bad.status, 422);
});

test('text in → AI reply: message.out(ai) + message.in(aiHandled, sentiment)', { skip }, async () => {
    hooks.length = 0;
    await engine.processMessage(inboundText(C1, 'متى يبدأ الدوام؟', { id: 'T1', pushName: 'أحمد' }), 'notify');
    const out = await waitFor(() => ofEvent('message.out')[0]);
    assert.ok(out, 'message.out');
    assert.equal(out.body.data.source, 'ai');
    assert.equal(out.body.data.to, C1);
    assert.match(out.body.data.text, /7:30/);
    assert.equal(out.valid, true);
    const inn = await waitFor(() => ofEvent('message.in', d => d.messageId === 'T1')[0]);
    assert.equal(inn.body.data.aiHandled, true);
    assert.deepEqual(inn.body.data.sentiment, { label: 'neutral', score: 0, emotion: 'neutral' });
    assert.equal(sends.at(-1).to, C1);
});

test('image in → stored in GridFS, media in message.in, downloadable with type + name', { skip }, async () => {
    hooks.length = 0;
    const img = Buffer.from('\xff\xd8\xff\xe0fake-jpeg-bytes-' + randomUUID(), 'latin1');
    await engine.processMessage(inboundImage(C1, img, { id: 'IMG1', caption: 'صورة العطل' }), 'notify');
    const inn = await waitFor(() => ofEvent('message.in', d => d.messageId === 'IMG1')[0]);
    const m = inn.body.data.media;
    assert.ok(m?.mediaId?.startsWith('med_'), JSON.stringify(m));
    assert.equal(m.mimeType, 'image/jpeg');
    assert.equal(m.size, img.length);
    assert.equal(m.caption, 'صورة العطل');
    assert.equal(inn.body.data.type, 'image');
    assert.equal(inn.body.data.text, 'صورة العطل');
    const g = await call('GET', `/devices/${device.id}/media/${m.mediaId}`);
    assert.equal(g.status, 200);
    assert.equal(g.headers.get('content-type'), 'image/jpeg');
    assert.ok(g.buf.equals(img));
    assert.equal((await call('GET', `/devices/${device.id}/media/med_${'0'.repeat(32)}`)).json.error_code, 'MEDIA_NOT_FOUND');
    // other tenant can't fetch it
    const other = 'ak_' + randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '');
    await models.User.create({ name: 'Other', username: `o_${Date.now()}@t.test`, role: 'user', apiKey: other, isActive: true });
    assert.equal((await call('GET', `/devices/${device.id}/media/${m.mediaId}`, undefined, other)).status, 404);
});

test('voice note in → transcript (STT) + ptt media + duration', { skip }, async () => {
    hooks.length = 0;
    const ogg = makeAudio('ogg');
    await engine.processMessage(inboundVoice(C1, ogg, { id: 'VN1', seconds: 3 }), 'notify');
    const inn = await waitFor(() => ofEvent('message.in', d => d.messageId === 'VN1')[0]);
    const d = inn.body.data;
    assert.equal(d.type, 'audio');
    assert.equal(d.transcript, 'أريد معرفة رصيد إجازاتي');
    assert.equal(d.text, 'أريد معرفة رصيد إجازاتي');
    assert.equal(d.media.ptt, true);
    assert.equal(d.media.durationSec, 3);
    const g = await call('GET', `/devices/${device.id}/media/${d.media.mediaId}`);
    assert.ok(g.buf.equals(ogg));
    assert.match(g.headers.get('content-disposition'), /inline/);
});

test('hand-off: customer asks for a person → short holding reply, conversation.handoff, paused until resumed, once', { skip }, async () => {
    hooks.length = 0;
    await engine.processMessage(inboundText(C2, 'لو سمحت ابي اكلم موظف', { id: 'H1', pushName: 'سارة' }), 'notify');
    const h = await waitFor(() => ofEvent('conversation.handoff')[0]);
    assert.ok(h, 'handoff webhook');
    assert.equal(h.valid, true);
    const d = h.body.data;
    assert.equal(d.number, C2);
    assert.equal(d.pushName, 'سارة');
    assert.equal(d.category, 'support');
    assert.equal(d.reason, 'customer_request');
    assert.match(d.summary, /العميل/);
    assert.equal(d.lastMessage, 'لو سمحت ابي اكلم موظف');
    assert.ok(d.sentiment);
    assert.deepEqual(Object.keys(d).sort(), ['category', 'lastMessage', 'number', 'pushName', 'reason', 'sentiment', 'summary', 'timestamp']);
    const reply = sends.filter(s => s.to === C2).at(-1).content.text;
    assert.match(reply, /سيتم تحويلك لفريق الدعم/);
    assert.ok(!/HANDOFF/.test(reply));
    const inn = await waitFor(() => ofEvent('message.in', x => x.messageId === 'H1')[0]);
    assert.equal(inn.body.data.handedOff, true);
    const bot = await call('GET', `/devices/${device.id}/chats/0502222222/bot`);
    assert.deepEqual(bot.json.data, { number: C2, paused: true, until: null });

    // while paused: no AI, no second hand-off, message.in still delivered (aiHandled false)
    const replies = ai.calls.reply, sent = sends.length;
    await engine.processMessage(inboundText(C2, 'أنا أنتظر موظف', { id: 'H2' }), 'notify');
    const inn2 = await waitFor(() => ofEvent('message.in', x => x.messageId === 'H2')[0]);
    assert.equal(inn2.body.data.aiHandled, false);
    assert.equal(ai.calls.reply, replies);
    assert.equal(sends.length, sent);
    await new Promise(r => setTimeout(r, 300));
    assert.equal(ofEvent('conversation.handoff').length, 1);
});

test('agent replying from the phone during a hand-off: message.out(phone), pause NOT shortened', { skip }, async () => {
    hooks.length = 0;
    await engine.processMessage(phoneReply(C2, 'أهلاً سارة، معك محمد من الدعم'), 'notify');
    const out = await waitFor(() => ofEvent('message.out', d => d.source === 'phone')[0]);
    assert.ok(out);
    assert.equal(out.body.data.to, C2);
    assert.equal(out.body.data.text, 'أهلاً سارة، معك محمد من الدعم');
    const bot = await call('GET', `/devices/${device.id}/chats/${C2}/bot`);
    assert.equal(bot.json.data.until, null, 'still paused until resumed');
});

test('resume → change request is handed off as change_request', { skip }, async () => {
    const r = await call('PUT', `/devices/${device.id}/chats/${C2}/bot`, { paused: false });
    assert.deepEqual(r.json.data, { number: C2, paused: false, until: null });
    hooks.length = 0;
    await engine.processMessage(inboundText(C2, 'أريد تعديل بيانات حسابي', { id: 'H3' }), 'notify');
    const h = await waitFor(() => ofEvent('conversation.handoff')[0]);
    assert.ok(h, 'resuming opens a new takeover window');
    assert.equal(h.body.data.category, 'change_request');
    assert.equal(h.body.data.reason, 'customer_request');
});

test('negative streak: 2 negative messages in a row → auto hand-off (negative_sentiment) without asking the AI', { skip }, async () => {
    let r = await call('PUT', `/devices/${device.id}/agent`, { negativeHandoffAfter: 2, handoffMessage: 'نعتذر، سنحوّلك الآن لأحد الموظفين.' });
    assert.equal(r.json.data.negativeHandoffAfter, 2);
    assert.equal(r.json.data.handoffEnabled, true);
    hooks.length = 0;
    await engine.processMessage(inboundText(C3, 'خدمتكم زفت', { id: 'N1' }), 'notify');
    const repliesBefore = ai.calls.reply;
    await engine.processMessage(inboundText(C3, 'تأخير وما أحد يرد', { id: 'N2' }), 'notify');
    const h = await waitFor(() => ofEvent('conversation.handoff', d => d.number === C3)[0]);
    assert.ok(h);
    assert.equal(h.body.data.reason, 'negative_sentiment');
    assert.equal(h.body.data.category, 'complaint');
    assert.equal(h.body.data.sentiment.label, 'negative');
    assert.equal(ai.calls.reply, repliesBefore, 'AI reply not called for the auto hand-off');
    assert.equal(sends.filter(s => s.to === C3).at(-1).content.text, 'نعتذر، سنحوّلك الآن لأحد الموظفين.');
    r = await call('PUT', `/devices/${device.id}/agent`, { negativeHandoffAfter: 99 });
    assert.equal(r.status, 422);
    r = await call('PUT', `/devices/${device.id}/agent`, { handoffEnabled: 'yes' });
    assert.equal(r.status, 422);
    const g = await call('GET', `/devices/${device.id}/agent`);
    assert.equal(g.json.data.handoffMessage, 'نعتذر، سنحوّلك الآن لأحد الموظفين.');
});

test('message.out sources: campaign + dashboard yes, integration API sends never', { skip }, async () => {
    hooks.length = 0;
    await engine.send(C4, 'text', 'تعميم: إجازة اليوم الوطني', undefined, undefined, { source: 'campaign' });
    await engine.send(C4, 'text', 'رد من لوحة التحكم');
    const r = await call('POST', `/devices/${device.id}/messages`, { to: C4, type: 'text', text: 'رسالة عبر واجهة التكامل' });
    assert.equal(r.status, 200);
    await waitFor(() => ofEvent('message.out').length >= 2);
    await new Promise(r => setTimeout(r, 400));
    const outs = ofEvent('message.out').map(h => `${h.body.data.source}:${h.body.data.text}`);
    assert.deepEqual(outs.sort(), ['campaign:تعميم: إجازة اليوم الوطني', 'dashboard:رد من لوحة التحكم']);
});

test('audio send: browser webm → OGG/Opus voice note (ptt), media kept for the conversation', { skip }, async () => {
    const webm = makeAudio('webm');
    const r = await call('POST', `/devices/${device.id}/messages`, { to: C4, type: 'audio', mediaBase64: 'data:audio/webm;base64,' + webm.toString('base64'), mimeType: 'audio/webm', validate: false });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const s = sends.at(-1);
    assert.equal(s.content.ptt, true);
    assert.match(s.content.mimetype, /ogg/);
    const { isOggOpus } = await import('../dist-server/services/audio.js');
    assert.ok(isOggOpus(Buffer.from(s.content.audio)), 'sent bytes are Ogg/Opus');
    const bad = await call('POST', `/devices/${device.id}/messages`, { to: C4, type: 'audio', mediaBase64: Buffer.from('nope nope nope').toString('base64'), validate: false });
    assert.equal(bad.status, 422);
    assert.equal(bad.json.error_code, 'AUDIO_CONVERSION_FAILED');
    const msgs = await call('GET', `/devices/${device.id}/conversations/${C4}/messages`);
    const voice = msgs.json.data.find(m => m.messageId === r.json.data.messageId);
    assert.ok(voice.media?.mediaId);
    assert.equal(voice.media.ptt, true);
    assert.equal(voice.source, 'api');
});

test('conversation messages expose source / media / transcript / sentiment', { skip }, async () => {
    const r = await call('GET', `/devices/${device.id}/conversations/${C1}/messages?limit=50`);
    const byId = Object.fromEntries(r.json.data.map(m => [m.messageId, m]));
    assert.equal(byId.T1.source, 'customer');
    assert.equal(byId.T1.sentiment.label, 'neutral');
    assert.equal(byId.IMG1.media.mimeType, 'image/jpeg');
    assert.equal(byId.VN1.transcript, 'أريد معرفة رصيد إجازاتي');
    assert.ok(r.json.data.some(m => m.direction === 'out' && m.source === 'ai'));
    const c2 = await call('GET', `/devices/${device.id}/conversations/${C2}/messages?limit=50`);
    assert.ok(c2.json.data.some(m => m.source === 'phone'));
});

test('bot pause API: minutes, resume, validation', { skip }, async () => {
    let r = await call('PUT', `/devices/${device.id}/chats/0501111111/bot`, { paused: true, minutes: 30 });
    assert.equal(r.json.data.paused, true);
    assert.ok(Date.parse(r.json.data.until) > Date.now() + 29 * 60000);
    r = await call('PUT', `/devices/${device.id}/chats/${C1}/bot`, { paused: false });
    assert.equal(r.json.data.paused, false);
    assert.equal((await call('PUT', `/devices/${device.id}/chats/${C1}/bot`, { paused: 'x' })).status, 422);
    assert.equal((await call('GET', `/devices/${device.id}/chats/12/bot`)).status, 422);
});

test('sentiment API: batch in one call; 503 AI_UNAVAILABLE without a key', { skip }, async () => {
    const before = ai.calls.sentiment;
    let r = await call('POST', `/devices/${device.id}/sentiment`, { texts: ['شكراً خدمة ممتازة', 'الخدمة سيئة جداً', 'كم الساعة؟'] });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.json.data.map(x => x.label), ['positive', 'negative', 'neutral']);
    assert.equal(ai.calls.sentiment, before + 1, 'one AI call for the batch');
    assert.equal((await call('POST', `/devices/${device.id}/sentiment`, { texts: Array(21).fill('x') })).status, 422);
    const saved = process.env.GROQ_API_KEY; delete process.env.GROQ_API_KEY;
    r = await call('POST', `/devices/${device.id}/sentiment`, { texts: ['x'] });
    process.env.GROQ_API_KEY = saved;
    assert.equal(r.status, 503);
    assert.equal(r.json.error_code, 'AI_UNAVAILABLE');
});

test('media retention: expired bytes are purged → 410 MEDIA_EXPIRED', { skip }, async () => {
    const doc = await mediaStore.IntegrationMedia.findOne({ sessionId: device.id, mimeType: 'image/jpeg' }).lean();
    await mediaStore.IntegrationMedia.updateOne({ _id: doc._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    const n = await mediaStore.purgeExpiredMedia();
    assert.ok(n >= 1);
    const g = await call('GET', `/devices/${device.id}/media/${doc.mediaId}`);
    assert.equal(g.status, 410);
    assert.equal(g.json.error_code, 'MEDIA_EXPIRED');
    const files = await mongoose.connection.db.collection('integration_media.files').countDocuments({ _id: doc.gridId });
    assert.equal(files, 0, 'GridFS bytes deleted');
});

test('#bot (customer or staff on the phone) resumes the bot AND is reported (message.in / message.out phone)', { skip }, async () => {
    // found in the Mudawem cross-test: the command used to return before any event was emitted
    await call('PUT', `/devices/${device.id}/chats/${C3}/bot`, { paused: true });
    hooks.length = 0;
    await engine.processMessage(inboundText(C3, '#bot', { id: 'BOT-IN' }), 'notify');
    const inn = await waitFor(() => ofEvent('message.in', d => d.messageId === 'BOT-IN')[0]);
    assert.ok(inn, 'message.in for #bot');
    assert.equal(inn.body.data.text, '#bot');
    assert.equal(inn.body.data.aiHandled, false);
    assert.equal((await call('GET', `/devices/${device.id}/chats/${C3}/bot`)).json.data.paused, false);

    await call('PUT', `/devices/${device.id}/chats/${C3}/bot`, { paused: true });
    await engine.processMessage(phoneReply(C3, '#bot', { id: 'BOT-PHONE' }), 'notify');
    const out = await waitFor(() => ofEvent('message.out', d => d.messageId === 'BOT-PHONE')[0]);
    assert.ok(out, 'message.out for staff #bot');
    assert.equal(out.body.data.source, 'phone');
    assert.equal((await call('GET', `/devices/${device.id}/chats/${C3}/bot`)).json.data.paused, false);
});
