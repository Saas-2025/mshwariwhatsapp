// End-to-end smoke test of /api/integration/v1 against a RUNNING gateway with a throwaway DB.
// Uses the real Baileys engine (a real QR is produced; nobody scans it).
//
//   GW=http://127.0.0.1:3099 ADMIN_USER=admin@admin.com ADMIN_PASS=admin123 \
//   TEST_MONGO_URI=mongodb://127.0.0.1:27099/wa_itest node tests/e2e/integration-smoke.mjs
//
// The gateway must run with INTEGRATION_ALLOW_PRIVATE_URLS=true (local webhook receiver).
// NEVER run against production: it creates users/devices and writes test rows.
import http from 'node:http';
import { createHmac, randomUUID } from 'node:crypto';

const GW = process.env.GW || 'http://127.0.0.1:3099';
const V1 = `${GW}/api/integration/v1`;
const results = [];
const check = (name, cond, info = '') => { results.push({ name, ok: !!cond, info }); console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${info ? '  — ' + info : ''}`); };
const j = async (method, url, body, headers = {}) => {
    const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) });
    let json = null; try { json = await res.json(); } catch { /* non-JSON */ }
    return { status: res.status, json, headers: res.headers };
};
const v1 = (key, method, path, body) => j(method, V1 + path, body, key ? { 'X-API-Key': key } : {});
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---- webhook receiver ----
const SECRET = 'smoke-' + randomUUID().replace(/-/g, '');
const hooks = [];
const recv = http.createServer((req, res) => {
    let raw = ''; req.on('data', c => raw += c); req.on('end', () => {
        const ts = req.headers['x-mshwari-timestamp'];
        const expected = 'sha256=' + createHmac('sha256', SECRET).update(`${ts}.${raw}`).digest('hex');
        hooks.push({ event: req.headers['x-mshwari-event'], valid: req.headers['x-mshwari-signature'] === expected, fresh: Math.abs(Date.now() / 1000 - Number(ts)) < 300, body: JSON.parse(raw || '{}') });
        res.writeHead(200); res.end('ok');
    });
});
await new Promise(r => recv.listen(0, '127.0.0.1', r));
const HOOK = `http://127.0.0.1:${recv.address().port}/api/v1/whatsapp/webhook.php`;

// ---- bootstrap tenants through the existing dashboard API ----
const login = async (u, p) => (await j('POST', `${GW}/api/auth/login`, { username: u, password: p })).json?.token;
const adminTok = await login(process.env.ADMIN_USER || 'admin@admin.com', process.env.ADMIN_PASS || 'admin123');
if (!adminTok) { console.error('admin login failed'); process.exit(1); }
const AH = { Authorization: `Bearer ${adminTok}` };
const stamp = Date.now();
const mkUser = async (tag) => {
    const username = `${tag}_${stamp}@smoke.test`;
    const r = await j('POST', `${GW}/api/auth/register`, { name: `Tenant ${tag}`, username, password: 'P@ss-' + stamp }, AH);
    const tok = await login(username, 'P@ss-' + stamp);
    const key = (await j('POST', `${GW}/api/account/api-key/regenerate`, {}, { Authorization: `Bearer ${tok}` })).json.apiKey;
    return { id: r.json.user.id, tok, key };
};
const A = await mkUser('a'), B = await mkUser('b'), C = await mkUser('c');
const plans = (await j('GET', `${GW}/api/plans/all`, undefined, AH)).json;
const freePlan = plans.find(p => Number(p.maxSessions) === 1);
await j('PUT', `${GW}/api/users/${A.id}`, { maxSessions: 2, isActive: true }, AH);
await j('PUT', `${GW}/api/users/${B.id}`, { planId: freePlan._id, isActive: true }, AH);
await j('PUT', `${GW}/api/users/${C.id}`, { isActive: false }, AH);

// ---- auth ----
let r = await v1(null, 'GET', '/ping');
check('no key → 401 UNAUTHORIZED', r.status === 401 && r.json?.error_code === 'UNAUTHORIZED' && r.json?.success === false);
r = await v1('ak_' + 'f'.repeat(64), 'GET', '/ping');
check('unknown key → 401 INVALID_API_KEY', r.status === 401 && r.json?.error_code === 'INVALID_API_KEY');
r = await j('GET', V1 + '/ping', undefined, { Authorization: `Bearer ${A.tok}` });
check('dashboard JWT is NOT accepted → 401', r.status === 401);
r = await j('GET', V1 + '/ping?api_key=' + A.key);
check('key in query string is NOT accepted → 401', r.status === 401);
r = await v1(C.key, 'GET', '/ping');
check('suspended account → 403 ACCOUNT_SUSPENDED', r.status === 403 && r.json?.error_code === 'ACCOUNT_SUSPENDED');
r = await j('GET', V1 + '/ping', undefined, { Authorization: `Bearer ${A.key}` });
check('Authorization: Bearer ak_ accepted', r.status === 200);

// ---- ping ----
r = await v1(A.key, 'GET', '/ping');
check('ping A: version + account + plan null + limit 2', r.status === 200 && r.json.data.version && r.json.data.account.id === A.id && r.json.data.account.plan === null && r.json.data.account.deviceLimit === 2, JSON.stringify(r.json.data));
r = await v1(B.key, 'GET', '/ping');
check('ping B: plan from subscription', r.json?.data?.account?.plan?.maxSessions === 1, JSON.stringify(r.json?.data?.account?.plan));

// ---- devices + plan limits ----
r = await v1(A.key, 'POST', '/devices', {});
check('create without name → 422', r.status === 422 && r.json.error_code === 'VALIDATION_ERROR');
const d1 = (await v1(A.key, 'POST', '/devices', { name: 'HR main' })).json.data;
await sleep(5); // device ids are time-based
const d2 = (await v1(A.key, 'POST', '/devices', { name: 'HR OTP' })).json.data;
check('create device returns contract shape', d1 && d1.id && d1.name === 'HR main' && d1.status === 'IDLE' && 'phone' in d1 && 'pushName' in d1 && 'lastSeenAt' in d1 && d1.webhookUrl === null, JSON.stringify(d1));
r = await v1(A.key, 'POST', '/devices', { name: 'third' });
check('A third device → 409 PLAN_LIMIT (maxSessions=2)', r.status === 409 && r.json.error_code === 'PLAN_LIMIT', r.json?.message);
const b1 = (await v1(B.key, 'POST', '/devices', { name: 'B dev' })).json.data;
r = await v1(B.key, 'POST', '/devices', { name: 'B second' });
check('B second device → 409 PLAN_LIMIT (plan maxSessions=1)', r.status === 409 && r.json.error_code === 'PLAN_LIMIT');
r = await v1(A.key, 'GET', '/devices');
check('A lists exactly its 2 devices', r.json.data.length === 2 && r.json.data.every(d => [d1.id, d2.id].includes(d.id)));

// ---- tenant isolation ----
const iso = [
    ['GET', `/devices/${d1.id}/status`], ['GET', `/devices/${d1.id}`], ['POST', `/devices/${d1.id}/connect`, { method: 'qr' }],
    ['POST', `/devices/${d1.id}/logout`], ['DELETE', `/devices/${d1.id}`], ['PUT', `/devices/${d1.id}/webhook`, { url: HOOK, secret: SECRET }],
    ['POST', `/devices/${d1.id}/messages`, { to: '0501234567', text: 'x' }], ['GET', `/devices/${d1.id}/conversations`],
    ['GET', `/devices/${d1.id}/analytics`], ['GET', `/devices/${d1.id}/agent`], ['POST', `/devices/${d1.id}/agent/knowledge`, { title: 't', content: 'c' }]
];
let isoOk = true;
for (const [m, p, b] of iso) { const x = await v1(B.key, m, p, b); if (x.status !== 404 || x.json?.error_code !== 'DEVICE_NOT_FOUND') { isoOk = false; console.log('   leak?', m, p, x.status); } }
check(`tenant isolation: B gets 404 DEVICE_NOT_FOUND on all ${iso.length} A-device endpoints`, isoOk);
r = await v1(B.key, 'GET', '/devices');
check('B list does not contain A devices', r.json.data.length === 1 && r.json.data[0].id === b1.id);
const adminKey = (await j('POST', `${GW}/api/account/api-key/regenerate`, {}, AH)).json.apiKey;
r = await v1(adminKey, 'GET', `/devices/${d1.id}/status`);
check('admin key also scoped to its OWN devices (404 on A device)', r.status === 404);

// ---- webhook config ----
r = await v1(A.key, 'PUT', `/devices/${d1.id}/webhook`, { url: 'ftp://x.test/h', secret: SECRET });
check('webhook ftp:// → 422 INVALID_URL', r.status === 422 && r.json.error_code === 'INVALID_URL');
r = await v1(A.key, 'PUT', `/devices/${d1.id}/webhook`, { url: HOOK, secret: 'short' });
check('webhook short secret → 422', r.status === 422);
r = await v1(A.key, 'PUT', `/devices/${d1.id}/webhook`, { url: HOOK, secret: SECRET, events: ['message.in', 'bogus'] });
check('webhook unknown event → 422', r.status === 422);
r = await v1(A.key, 'PUT', `/devices/${d1.id}/webhook?d=${d1.id}`, { url: HOOK + `?d=${d1.id}`, secret: SECRET, events: ['message.in', 'message.status', 'device.status'] });
check('webhook set → {url, events}', r.status === 200 && r.json.data.url.endsWith(`?d=${d1.id}`) && r.json.data.events.length === 3 && !JSON.stringify(r.json).includes(SECRET));
r = await v1(A.key, 'POST', `/devices/${d1.id}/webhook/test`);
await sleep(300);
const t = hooks.find(h => h.event === 'webhook.test');
check('webhook/test delivered, HMAC signature valid, timestamp fresh', r.json?.data?.ok === true && t?.valid && t?.fresh && t.body.deviceId === d1.id, JSON.stringify(r.json?.data));
r = await v1(A.key, 'GET', '/devices');
check('device list shows webhookUrl', r.json.data.find(d => d.id === d1.id).webhookUrl.startsWith(HOOK));

// ---- connect (QR) without any socket.io client ----
r = await v1(A.key, 'POST', `/devices/${d1.id}/connect`, { method: 'bogus' });
check('connect bad method → 422', r.status === 422);
r = await v1(A.key, 'POST', `/devices/${d2.id}/connect`, { method: 'pairing' });
check('pairing without phone → 422 INVALID_NUMBER', r.status === 422 && r.json.error_code === 'INVALID_NUMBER');
const t0 = Date.now();
r = await v1(A.key, 'POST', `/devices/${d1.id}/connect`, { method: 'qr' });
check('connect qr → status QR + PNG data URL (real Baileys QR)', r.status === 200 && r.json.data.status === 'QR' && /^data:image\/png;base64,/.test(r.json.data.qr || ''), `${r.json?.data?.status} in ${Date.now() - t0} ms`);
const qr1 = r.json?.data?.qr;
r = await v1(A.key, 'GET', `/devices/${d1.id}/status`);
check('status polling returns QR', r.json.data.status === 'QR' && !!r.json.data.qr && 'phone' in r.json.data && 'lastSeenAt' in r.json.data);
r = await v1(A.key, 'POST', `/devices/${d1.id}/connect`, { method: 'qr' });
check('connect again while QR → same flow, no new socket', r.json.data.status === 'QR' && !!r.json.data.qr);
await sleep(500);
const dsQr = hooks.find(h => h.event === 'device.status' && h.body.data.status === 'QR');
check('device.status QR webhook received & signed', dsQr?.valid === true, JSON.stringify(dsQr?.body?.data));

// ---- pairing code (unassigned country code +999, so no real person gets a prompt) ----
r = await v1(A.key, 'POST', `/devices/${d2.id}/connect`, { method: 'pairing', phone: '+999 123 456 789' });
check('connect pairing → PAIRING with 8-char code, or ERROR from WhatsApp', r.status === 200 && ((r.json.data.status === 'PAIRING' && /^[A-Z0-9]{8}$/.test(r.json.data.pairingCode || '')) || r.json.data.status === 'ERROR' || r.json.data.status === 'CONNECTING'), JSON.stringify(r.json.data));

// ---- send / check-numbers on a not-connected device ----
r = await v1(A.key, 'POST', `/devices/${d1.id}/messages`, { to: '0501234567', type: 'text', text: 'hi' });
check('send on unlinked device → 409 DEVICE_NOT_CONNECTED', r.status === 409 && r.json.error_code === 'DEVICE_NOT_CONNECTED');
r = await v1(A.key, 'POST', `/devices/${d1.id}/messages`, { to: '123', type: 'text', text: 'hi' });
check('send invalid number → 422 INVALID_NUMBER', r.status === 422 && r.json.error_code === 'INVALID_NUMBER');
r = await v1(A.key, 'POST', `/devices/${d1.id}/check-numbers`, { numbers: ['0501234567'] });
check('check-numbers on unlinked device → 409', r.status === 409);

// ---- AI agent / knowledge base / documents ----
r = await v1(A.key, 'GET', `/devices/${d1.id}/agent`);
check('agent defaults', r.status === 200 && r.json.data.enabled === false && Array.isArray(r.json.data.knowledge) && Array.isArray(r.json.data.documents));
r = await v1(A.key, 'PUT', `/devices/${d1.id}/agent`, { enabled: true, systemPrompt: 'أنت مساعد الموارد البشرية في الشركة.' });
check('agent update', r.json.data.enabled === true && r.json.data.systemPrompt.startsWith('أنت مساعد'));
r = await v1(A.key, 'PUT', `/devices/${d1.id}/agent`, { enabled: 'yes' });
check('agent bad enabled → 422', r.status === 422);
r = await v1(A.key, 'POST', `/devices/${d1.id}/agent/knowledge`, { title: 'كم رصيد الإجازة السنوية؟', content: '30 يوماً لمن أمضى 5 سنوات.' });
const kb = r.json.data;
check('KB create', r.status === 200 && kb.id && kb.title.startsWith('كم') && kb.type === 'text');
r = await v1(A.key, 'POST', `/devices/${d1.id}/agent/knowledge`, { title: 'x' });
check('KB create without content → 422', r.status === 422);
r = await v1(A.key, 'PUT', `/devices/${d1.id}/agent/knowledge/${kb.id}`, { content: '21 يوماً، و30 يوماً بعد 5 سنوات خدمة.' });
check('KB update', r.json.data.content.startsWith('21') && r.json.data.title === kb.title);
r = await j('GET', `${GW}/api/aiagent?sessionId=${d1.id}`, undefined, { Authorization: `Bearer ${A.tok}` });
check('dashboard /api/aiagent sees the same KB (shared logic)', r.json?.knowledgeBase?.some(e => e.id === kb.id && e.answer.startsWith('21')) && r.json.isActive === true);
const txt = Buffer.from('سياسة الحضور: يبدأ الدوام 7:30 صباحاً.\n\nالتأخير أكثر من 15 دقيقة يُحتسب.').toString('base64');
r = await v1(A.key, 'POST', `/devices/${d1.id}/agent/documents`, { fileName: 'attendance.txt', base64: txt, mimeType: 'text/plain' });
const doc = r.json?.data;
check('document upload (txt)', r.status === 200 && doc.id && doc.fileName === 'attendance.txt' && doc.size > 0 && !!doc.createdAt, JSON.stringify(doc));
r = await v1(A.key, 'POST', `/devices/${d1.id}/agent/documents`, { fileName: 'virus.exe', base64: txt });
check('document .exe → 422 UNSUPPORTED_FILE_TYPE', r.status === 422 && r.json.error_code === 'UNSUPPORTED_FILE_TYPE');
r = await v1(A.key, 'POST', `/devices/${d1.id}/agent/documents`, { fileName: 'empty.txt', base64: Buffer.from('   ').toString('base64') });
check('empty document → 422 DOCUMENT_EMPTY', r.status === 422 && r.json.error_code === 'DOCUMENT_EMPTY');
r = await v1(A.key, 'POST', `/devices/${d1.id}/agent/documents`, { fileName: 'broken.pdf', base64: Buffer.from('not a pdf').toString('base64') });
check('corrupt pdf → 422 DOCUMENT_UNREADABLE', r.status === 422 && r.json.error_code === 'DOCUMENT_UNREADABLE');
r = await v1(A.key, 'GET', `/devices/${d1.id}/agent`);
check('agent lists KB + document', r.json.data.knowledge.length === 1 && r.json.data.documents.length === 1);
r = await v1(A.key, 'DELETE', `/devices/${d1.id}/agent/documents/${doc.id}`);
check('document delete', r.json?.data?.deleted === true);
r = await v1(A.key, 'DELETE', `/devices/${d1.id}/agent/knowledge/${kb.id}`);
check('KB delete', r.json?.data?.deleted === true);
r = await v1(A.key, 'DELETE', `/devices/${d1.id}/agent/knowledge/${kb.id}`);
check('KB delete again → 404 ENTRY_NOT_FOUND', r.status === 404 && r.json.error_code === 'ENTRY_NOT_FOUND');

// ---- reads ----
r = await v1(A.key, 'GET', `/devices/${d1.id}/conversations?limit=500`);
check('conversations (empty device) → []', r.status === 200 && Array.isArray(r.json.data));
r = await v1(A.key, 'GET', `/devices/${d1.id}/conversations?before=garbage`);
check('conversations bad before → 422', r.status === 422);
r = await v1(A.key, 'GET', `/devices/${d1.id}/analytics`);
check('analytics default 14 days', r.status === 200 && r.json.data.daily.length === 14 && 'conversations' in r.json.data.totals);

// ---- misc envelope ----
r = await v1(A.key, 'GET', '/nope');
check('unknown path → 404 NOT_FOUND envelope', r.status === 404 && r.json?.error_code === 'NOT_FOUND');
r = await j('POST', V1 + '/devices', '{bad json', { 'X-API-Key': A.key });
check('invalid JSON → 400 INVALID_JSON', r.status === 400 && r.json?.error_code === 'INVALID_JSON');

// ---- logout / delete ----
hooks.length = 0;
r = await v1(A.key, 'POST', `/devices/${d1.id}/logout`);
check('logout → DISCONNECTED', r.json?.data?.status === 'DISCONNECTED');
r = await v1(A.key, 'GET', `/devices/${d1.id}/status`);
check('status after logout → DISCONNECTED, no QR', r.json.data.status === 'DISCONNECTED' && !r.json.data.qr);
await sleep(800);
check('device.status DISCONNECTED webhook', hooks.some(h => h.event === 'device.status' && h.body.data.status === 'DISCONNECTED' && h.valid));
r = await v1(A.key, 'DELETE', `/devices/${d2.id}`);
check('delete device', r.json?.data?.deleted === true);
r = await v1(A.key, 'GET', `/devices/${d2.id}/status`);
check('deleted device → 404', r.status === 404);
r = await v1(A.key, 'POST', '/devices', { name: 'replacement' });
check('slot freed after delete (create succeeds again)', r.status === 200);
await v1(A.key, 'DELETE', `/devices/${r.json?.data?.id}`);
await v1(A.key, 'DELETE', `/devices/${d1.id}`);
await v1(B.key, 'DELETE', `/devices/${b1.id}`);

// ---- legacy endpoint still works with the API key ----
r = await j('GET', `${GW}/api/sessions`, undefined, { 'X-API-Key': A.key });
check('legacy GET /api/sessions with ak_ still works', r.status === 200 && Array.isArray(r.json));

recv.close();
const failed = results.filter(x => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
