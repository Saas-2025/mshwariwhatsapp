// End-to-end smoke of the v1.1 additions against a RUNNING harness (tests/e2e/harness.mjs started with
// HARNESS_FAKE_AI=1 ENGINE_DELAY_SCALE=0 INTEGRATION_ALLOW_PRIVATE_URLS=true on a throwaway DB).
//   GW=http://127.0.0.1:3099 CTL=http://127.0.0.1:3098 node tests/e2e/integration-v11-smoke.mjs
import http from 'node:http';
import { createHmac, randomUUID } from 'node:crypto';
import { makeAudio } from '../support/fakes.mjs';

const GW = process.env.GW || 'http://127.0.0.1:3099';
const CTL = process.env.CTL || 'http://127.0.0.1:3098';
const V1 = `${GW}/api/integration/v1`;
const results = [];
const check = (name, cond, info = '') => { results.push({ name, ok: !!cond }); console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${info ? '  — ' + String(info).slice(0, 260) : ''}`); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const ctl = async (path, body) => (await fetch(CTL + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json();
let KEY = '';
const v1 = async (method, path, body, key = KEY) => {
    const res = await fetch(V1 + path, { method, headers: { 'Content-Type': 'application/json', 'X-API-Key': key }, body: body === undefined ? undefined : JSON.stringify(body) });
    const ct = res.headers.get('content-type') || '';
    return { status: res.status, headers: res.headers, json: ct.includes('json') ? await res.json() : null, buf: ct.includes('json') ? null : Buffer.from(await res.arrayBuffer()) };
};
const waitFor = async (pred, ms = 6000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = pred(); if (v) return v; await sleep(50); } return null; };

const SECRET = 'smoke11-' + randomUUID().replace(/-/g, '');
const hooks = [];
const recv = http.createServer((req, res) => {
    let raw = ''; req.on('data', c => raw += c); req.on('end', () => {
        const ts = req.headers['x-mshwari-timestamp'];
        hooks.push({ event: req.headers['x-mshwari-event'], valid: req.headers['x-mshwari-signature'] === 'sha256=' + createHmac('sha256', SECRET).update(`${ts}.${raw}`).digest('hex'), data: JSON.parse(raw).data });
        res.writeHead(200); res.end('ok');
    });
});
await new Promise(r => recv.listen(0, '127.0.0.1', r));
const ev = (name, pred = () => true) => hooks.filter(h => h.event === name && pred(h.data));

const acct = await ctl('/account', { maxSessions: 2 });
KEY = acct.apiKey;
const dev = (await v1('POST', '/devices', { name: 'v1.1 support' })).json.data;
await ctl('/mock-connect', { deviceId: dev.id, phone: '966555000901' });
let r = await v1('PUT', `/devices/${dev.id}/webhook`, { url: `http://127.0.0.1:${recv.address().port}/wh`, secret: SECRET, events: ['message.in', 'message.status', 'device.status', 'message.out', 'conversation.handoff'] });
check('subscribe to the 5 events', r.status === 200 && r.json.data.events.length === 5);
r = await v1('PUT', `/devices/${dev.id}/agent`, { enabled: true, systemPrompt: 'أنت مساعد الدعم في الشركة.', handoffEnabled: true, handoffMessage: '', negativeHandoffAfter: 3 });
check('agent hand-off settings saved', r.json?.data?.negativeHandoffAfter === 3 && r.json.data.handoffEnabled === true, JSON.stringify(r.json?.data).slice(0, 200));

// text → AI reply
await ctl('/inbound', { deviceId: dev.id, from: '966501230001', text: 'متى يبدأ الدوام؟', messageId: 'S-T1', pushName: 'خالد' });
const inT = await waitFor(() => ev('message.in', d => d.messageId === 'S-T1')[0]);
check('message.in: aiHandled + sentiment, signed', inT?.valid && inT.data.aiHandled === true && inT.data.sentiment?.label === 'neutral', JSON.stringify(inT?.data));
const outAi = await waitFor(() => ev('message.out', d => d.source === 'ai')[0]);
check('message.out source=ai for the AI reply', outAi?.valid && outAi.data.to === '966501230001' && /7:30/.test(outAi.data.text), JSON.stringify(outAi?.data));

// image
const img = Buffer.from('\xff\xd8\xff\xe0smoke-image-' + randomUUID(), 'latin1');
await ctl('/inbound', { deviceId: dev.id, from: '966501230001', kind: 'image', base64: img.toString('base64'), caption: 'صورة الشاشة', messageId: 'S-IMG' });
const inI = await waitFor(() => ev('message.in', d => d.messageId === 'S-IMG')[0]);
const mid = inI?.data?.media?.mediaId;
check('message.in image → media {mediaId, mimeType, size, caption}', mid && inI.data.media.mimeType === 'image/jpeg' && inI.data.media.size === img.length && inI.data.media.caption === 'صورة الشاشة', JSON.stringify(inI?.data?.media));
r = await v1('GET', `/devices/${dev.id}/media/${mid}`);
check('GET media → same bytes, Content-Type image/jpeg', r.status === 200 && r.buf?.equals(img) && r.headers.get('content-type') === 'image/jpeg');
const other = await ctl('/account', {});
r = await v1('GET', `/devices/${dev.id}/media/${mid}`, undefined, other.apiKey);
check('other tenant → 404 DEVICE_NOT_FOUND', r.status === 404);
r = await v1('GET', `/devices/${dev.id}/media/med_${'a'.repeat(32)}`);
check('unknown media → 404 MEDIA_NOT_FOUND', r.status === 404 && r.json.error_code === 'MEDIA_NOT_FOUND');

// voice note
const ogg = makeAudio('ogg');
await ctl('/inbound', { deviceId: dev.id, from: '966501230001', kind: 'audio', base64: ogg.toString('base64'), seconds: 4, messageId: 'S-VN' });
const inV = await waitFor(() => ev('message.in', d => d.messageId === 'S-VN')[0]);
check('voice note → transcript + media.ptt + durationSec', inV?.data?.transcript && inV.data.media?.ptt === true && inV.data.media.durationSec === 4, JSON.stringify(inV?.data).slice(0, 260));
r = await v1('GET', `/devices/${dev.id}/media/${inV?.data?.media?.mediaId}`);
check('voice note playable: audio/ogg bytes', r.status === 200 && r.buf?.equals(ogg) && /audio\/ogg/.test(r.headers.get('content-type')));

// hand-off
await ctl('/inbound', { deviceId: dev.id, from: '966501230002', text: 'عندي شكوى على التأخير', messageId: 'S-H1', pushName: 'منى' });
const ho = await waitFor(() => ev('conversation.handoff')[0]);
check('conversation.handoff (complaint) signed with summary', ho?.valid && ho.data.category === 'complaint' && ho.data.reason === 'complaint' && ho.data.number === '966501230002' && ho.data.summary, JSON.stringify(ho?.data));
const sends = await ctl('/sends');
check('customer got the short holding reply (no tag)', sends.filter(s => s.to === '966501230002').some(s => /سيتم تحويلك/.test(s.content) && !/HANDOFF/.test(s.content)));
r = await v1('GET', `/devices/${dev.id}/chats/0501230002/bot`);
check('bot paused until resumed', r.json?.data?.paused === true && r.json.data.until === null, JSON.stringify(r.json?.data));
await ctl('/inbound', { deviceId: dev.id, from: '966501230002', text: 'متى يردون علي؟', messageId: 'S-H2' });
const h2 = await waitFor(() => ev('message.in', d => d.messageId === 'S-H2')[0]);
check('while paused: message.in delivered, aiHandled=false, no 2nd hand-off', h2?.data?.aiHandled === false && ev('conversation.handoff').length === 1);
await ctl('/phone-reply', { deviceId: dev.id, to: '966501230002', text: 'معك فريق الدعم، تذكرتك رقم 1234' });
const outPhone = await waitFor(() => ev('message.out', d => d.source === 'phone')[0]);
check('reply typed on the phone → message.out source=phone', outPhone?.data?.text?.includes('1234'));
r = await v1('PUT', `/devices/${dev.id}/chats/0501230002/bot`, { paused: false });
check('resume bot', r.json?.data?.paused === false);
r = await v1('PUT', `/devices/${dev.id}/chats/0501230002/bot`, { paused: true, minutes: 15 });
check('pause for 15 minutes → until set', r.json?.data?.paused === true && Date.parse(r.json.data.until) > Date.now());
await v1('PUT', `/devices/${dev.id}/chats/0501230002/bot`, { paused: false });

// campaign / dashboard / API sends
await ctl('/campaign-send', { deviceId: dev.id, to: '966501230003', text: 'تعميم: موعد الاجتماع' });
const outC = await waitFor(() => ev('message.out', d => d.source === 'campaign')[0]);
check('campaign send → message.out source=campaign', !!outC);
const nOut = ev('message.out').length;
r = await v1('POST', `/devices/${dev.id}/messages`, { to: '0501230003', type: 'text', text: 'رسالة عبر API' });
await sleep(600);
check('API send → NO message.out', r.status === 200 && ev('message.out').length === nOut);

// audio send
const webm = makeAudio('webm');
r = await v1('POST', `/devices/${dev.id}/messages`, { to: '0501230003', type: 'audio', ptt: true, mediaBase64: webm.toString('base64'), mimeType: 'audio/webm' });
const last = (await ctl('/sends')).at(-1);
check('audio webm → sent as OGG/Opus voice note', r.status === 200 && last.ptt === true && /ogg/.test(last.mimetype || ''), JSON.stringify(last));

// sentiment
r = await v1('POST', `/devices/${dev.id}/sentiment`, { texts: ['شكراً لكم', 'خدمة سيئة'] });
check('POST sentiment batch', r.status === 200 && r.json.data[0].label === 'positive' && r.json.data[1].label === 'negative', JSON.stringify(r.json?.data));

// conversation view
r = await v1('GET', `/devices/${dev.id}/conversations/0501230001/messages?limit=50`);
const msgs = r.json?.data || [];
check('conversation messages: customer/ai sources, media, transcript, sentiment',
    msgs.some(m => m.source === 'customer' && m.sentiment) && msgs.some(m => m.source === 'ai') && msgs.some(m => m.media?.mediaId === mid) && msgs.some(m => m.transcript),
    JSON.stringify(msgs.map(m => [m.direction, m.source, m.type, !!m.media, !!m.transcript])));

await v1('DELETE', `/devices/${dev.id}`);
r = await v1('GET', `/devices/${dev.id}/media/${mid}`);
check('device deleted → its media gone (404)', r.status === 404);
check('every webhook signature valid', hooks.length > 0 && hooks.every(h => h.valid), `${hooks.length} deliveries`);

recv.close();
const failed = results.filter(x => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
