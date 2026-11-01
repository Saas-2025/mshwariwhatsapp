// Regression check: the dashboard's socket.io device flow still works after the
// SessionService refactor (create-session → start-session → session-qr → logout → delete-session).
//   GW=http://127.0.0.1:3099 node tests/e2e/socket-ui-smoke.mjs     (throwaway DB only)
import { io } from 'socket.io-client';

const GW = process.env.GW || 'http://127.0.0.1:3099';
const tok = (await (await fetch(`${GW}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: process.env.ADMIN_USER || 'admin@admin.com', password: process.env.ADMIN_PASS || 'admin123' }) })).json()).token;
const sock = io(GW, { auth: { token: tok }, transports: ['websocket'] });
const once = (ev, ms = 20000) => new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('timeout ' + ev)), ms); sock.once(ev, (d) => { clearTimeout(t); res(d); }); });
const out = [];
const check = (n, c, i = '') => { out.push(!!c); console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${i ? '  — ' + i : ''}`); };

await once('connect');
const created = await new Promise(r => sock.emit('create-session', { name: 'socket-ui-check' }, r));
check('create-session callback returns sessionId', !!created?.sessionId, JSON.stringify(created));
const statuses = [];
sock.on('session-status', s => s.sessionId === created.sessionId && statuses.push(s.status));
sock.emit('start-session', { sessionId: created.sessionId });
const qr = await once('session-qr');
await new Promise(r => setTimeout(r, 300));
check('session-qr emitted to the socket (legacy format)', qr.sessionId === created.sessionId && qr.qr.startsWith('data:image/png;base64,'));
check('session-status connecting → qr emitted', statuses.includes('connecting') && statuses.includes('qr'), statuses.join(','));
sock.emit('list-sessions');
const list = await once('sessions-list');
check('sessions-list shows the session as QR', list.find(s => s.id === created.sessionId)?.status === 'QR');
sock.emit('logout', { sessionId: created.sessionId });
await new Promise(r => setTimeout(r, 1500));
check('logout emits disconnected', statuses.includes('disconnected'), statuses.join(','));
sock.emit('delete-session', { sessionId: created.sessionId });
await once('sessions-updated');
sock.emit('list-sessions');
const list2 = await once('sessions-list');
check('delete-session removes it', !list2.some(s => s.id === created.sessionId));
sock.close();
console.log(`\n${out.filter(Boolean).length}/${out.length} checks passed`);
process.exit(out.every(Boolean) ? 0 : 1);
