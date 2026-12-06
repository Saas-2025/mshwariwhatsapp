// Pure unit tests (no DB, no WhatsApp). Run after `npm run build:server`:
//   node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

process.env.INTEGRATION_ALLOW_PRIVATE_URLS = 'false';
const { normalizePhone, toUserJid } = await import('../dist-server/services/phone.js');
const { buildMessageContent, mapWaStatus, isStatusProgress, base64Bytes, detectIncomingType, guessMime } = await import('../dist-server/services/messagePayload.js');
const { signWebhook, isPublicHttpUrl } = await import('../dist-server/services/integrationWebhooks.js');

test('normalizePhone: Saudi, Egypt and international formats', () => {
    const cases = [
        ['0501234567', '966501234567'],          // Saudi local mobile
        ['501234567', '966501234567'],           // Saudi bare 9 digits
        ['+966501234567', '966501234567'],
        ['00966501234567', '966501234567'],      // 00 prefix
        ['966 50 123 4567', '966501234567'],
        ['+966 050 123 4567', '966501234567'],   // trunk 0 after country code
        ['05-0123-4567', '966501234567'],
        ['01012345678', '201012345678'],         // Egypt local (pre-existing rule)
        ['+20 10 1234 5678', '201012345678'],
        ['002001012345678', '201012345678'],     // 00 + 20 + trunk 0
        ['201012345678', '201012345678'],
        ['447911123456', '447911123456'],        // UK, untouched
        ['14155552671', '14155552671'],          // US
    ];
    for (const [input, expected] of cases) assert.equal(normalizePhone(input), expected, `input ${input}`);
});

test('normalizePhone: invalid input → null', () => {
    for (const bad of ['', null, undefined, 'abc', '12345', '0123', '0000000000', '1234567890123456', '05012345']) {
        assert.equal(normalizePhone(bad), null, `input ${bad}`);
    }
});

test('toUserJid: numbers normalized, JIDs untouched', () => {
    assert.equal(toUserJid('0501234567'), '966501234567@s.whatsapp.net');
    assert.equal(toUserJid('201012345678'), '201012345678@s.whatsapp.net');
    assert.equal(toUserJid('123456789012345@lid'), '123456789012345@lid');
    assert.equal(toUserJid('966501234567@s.whatsapp.net'), '966501234567@s.whatsapp.net');
});

test('buildMessageContent: legacy behaviour unchanged when no options are passed', () => {
    assert.deepEqual(buildMessageContent('text', 'hi'), { text: 'hi' });
    assert.deepEqual(buildMessageContent('image', 'https://x.test/a.png', 'cap'), { image: { url: 'https://x.test/a.png' }, caption: 'cap' });
    assert.deepEqual(buildMessageContent('audio', 'https://x.test/a.ogg'), { audio: { url: 'https://x.test/a.ogg' }, ptt: true });
    assert.deepEqual(buildMessageContent('document', 'https://x.test/files/report.pdf'),
        { document: { url: 'https://x.test/files/report.pdf' }, mimetype: 'application/pdf', fileName: 'report.pdf' });
    assert.deepEqual(buildMessageContent('document', 'https://x.test/files/report.pdf', 'Name.pdf'),
        { document: { url: 'https://x.test/files/report.pdf' }, mimetype: 'application/pdf', fileName: 'Name.pdf' });
    const b64 = Buffer.from('hello').toString('base64');
    const doc = buildMessageContent('document', 'data:application/pdf;base64,' + b64);
    assert.equal(doc.mimetype, 'application/pdf');
    assert.equal(doc.fileName, 'file.pdf');
    assert.equal(Buffer.from(doc.document).toString(), 'hello');
    assert.throws(() => buildMessageContent('image', ''), /Base64 data missing/);
});

test('buildMessageContent: integration options (mime/fileName/caption)', () => {
    const d = buildMessageContent('document', 'https://x.test/dl?id=1', 'راتب أكتوبر', { fileName: 'payslip.xlsx' });
    assert.equal(d.fileName, 'payslip.xlsx');
    assert.equal(d.mimetype, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.equal(d.caption, 'راتب أكتوبر');
    const d2 = buildMessageContent('document', 'data:text/plain;base64,' + Buffer.from('x').toString('base64'), undefined, { fileName: 'a.bin' });
    assert.equal(d2.mimetype, 'text/plain');
    const d3 = buildMessageContent('document', 'https://x.test/files/contract.pdf', undefined, {});
    assert.equal(d3.fileName, 'contract.pdf');
    assert.equal(d3.mimetype, 'application/pdf');
    const a = buildMessageContent('audio', 'https://x.test/v.mp3', undefined, { mimeType: 'audio/mpeg' });
    assert.deepEqual(a, { audio: { url: 'https://x.test/v.mp3' }, ptt: true, mimetype: 'audio/mpeg' });
    assert.throws(() => buildMessageContent('sticker', 'x', undefined, {}), /Unsupported/);
    assert.equal(guessMime('a.DOCX'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
});

test('base64Bytes estimates decoded size', () => {
    const buf = Buffer.alloc(1000, 7);
    assert.equal(base64Bytes(buf.toString('base64')), 1000);
    assert.equal(base64Bytes('data:image/png;base64,' + buf.toString('base64')), 1000);
});

test('mapWaStatus / isStatusProgress', () => {
    assert.equal(mapWaStatus(0), 'failed');
    assert.equal(mapWaStatus(1), null);
    assert.equal(mapWaStatus(2), 'sent');
    assert.equal(mapWaStatus(3), 'delivered');
    assert.equal(mapWaStatus(4), 'read');
    assert.equal(mapWaStatus(5), 'read');
    assert.equal(isStatusProgress('sent', 'delivered'), true);
    assert.equal(isStatusProgress('delivered', 'read'), true);
    assert.equal(isStatusProgress('read', 'delivered'), false);
    assert.equal(isStatusProgress('delivered', 'delivered'), false);
    assert.equal(isStatusProgress('sent', 'failed'), true);
    assert.equal(isStatusProgress('read', 'failed'), false);
});

test('detectIncomingType', () => {
    assert.equal(detectIncomingType({ conversation: 'x' }), 'text');
    assert.equal(detectIncomingType({ extendedTextMessage: { text: 'x' } }), 'text');
    assert.equal(detectIncomingType({ imageMessage: {} }), 'image');
    assert.equal(detectIncomingType({ audioMessage: {} }), 'audio');
    assert.equal(detectIncomingType({ documentWithCaptionMessage: {} }), 'document');
    assert.equal(detectIncomingType({ protocolMessage: {} }), 'unknown');
});

test('signWebhook = sha256=HMAC(secret, ts + "." + body)', () => {
    const secret = 'whsec_test_0123456789abcdef', ts = 1793520000, body = '{"event":"message.in"}';
    const expected = 'sha256=' + createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
    assert.equal(signWebhook(secret, ts, body), expected);
    assert.notEqual(signWebhook('other-secret-0123456', ts, body), expected);
    assert.notEqual(signWebhook(secret, ts + 1, body), expected);
});

test('isPublicHttpUrl blocks internal targets', () => {
    assert.equal(isPublicHttpUrl('https://hr.example.com/api/v1/whatsapp/webhook.php?d=1'), true);
    assert.equal(isPublicHttpUrl('http://203.0.113.10/hook'), true);
    for (const bad of ['ftp://x.com/a', 'not a url', 'http://localhost:8080/', 'http://127.0.0.1/', 'http://10.0.0.5/', 'http://192.168.1.2/',
        'http://172.20.0.1/', 'http://169.254.169.254/latest/meta-data', 'http://[::1]/', 'http://db.internal/']) {
        assert.equal(isPublicHttpUrl(bad), false, bad);
    }
});
