// v1.1 pure unit tests: hand-off tags, sentiment normalisation, audio conversion with REAL samples.
//   node --test tests/unit-v11.test.mjs   (after npm run build:server)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { makeAudio } from './support/fakes.mjs';

const require = createRequire(import.meta.url);
const H = await import('../dist-server/services/handoff.js');
const { transcodeToOggOpus, isOggOpus } = await import('../dist-server/services/audio.js');
const { normalizeSentiment } = await import('../dist-server/services/aiService.js');
const { buildMessageContent } = await import('../dist-server/services/messagePayload.js');

test('hand-off tags: detection, category, stripping', () => {
    for (const t of ['x [HUMAN_TAKEOVER]', 'x [HUMAN TAKEOVER]', '[HANDOFF]', 'حاضر [HANDOFF:support]', '[handoff: change_request]', '[HANDOFF:complaint] نعتذر']) {
        assert.ok(H.HANDOFF_TAG_RE.test(t), t);
    }
    assert.equal(H.HANDOFF_TAG_RE.test('لا يوجد وسم هنا'), false);
    assert.equal(H.parseHandoffCategory('ok [HANDOFF:change_request]'), 'change_request');
    assert.equal(H.parseHandoffCategory('ok [HANDOFF: complaint]'), 'complaint');
    assert.equal(H.parseHandoffCategory('ok [HANDOFF:inquiry]'), 'inquiry');
    assert.equal(H.parseHandoffCategory('ok [HANDOFF:weird]'), 'support');
    assert.equal(H.parseHandoffCategory('ok [HUMAN_TAKEOVER]'), 'support');
    assert.equal(H.stripHandoffTags('سيتم تحويلك [HANDOFF:support] [HUMAN_TAKEOVER]'), 'سيتم تحويلك');
    assert.ok(H.HUMAN_REQUEST_RE.test('ابي اكلم موظف لو سمحت'));
    assert.equal(H.HUMAN_REQUEST_RE.test('متى يبدأ الدوام'), false);
    assert.equal(H.isUntilResumed(H.UNTIL_RESUMED), true);
    assert.equal(H.isUntilResumed(new Date(Date.now() + 3600e3)), false);
    assert.equal(H.holdingText({ handoffMessage: '  رسالة مخصصة ' }), 'رسالة مخصصة');
    assert.equal(H.holdingText({}), H.DEFAULT_HANDOFF_MESSAGE);
});

test('normalizeSentiment validates and clamps', () => {
    assert.deepEqual(normalizeSentiment({ label: 'NEGATIVE', score: -3, emotion: 'Angry' }), { label: 'negative', score: -1, emotion: 'angry' });
    assert.deepEqual(normalizeSentiment({ label: 'positive', score: 'x' }), { label: 'positive', score: 0.6, emotion: 'satisfied' });
    assert.deepEqual(normalizeSentiment({ label: 'neutral', score: 0.123456, emotion: 'bored' }), { label: 'neutral', score: 0.12, emotion: 'neutral' });
    assert.equal(normalizeSentiment({ label: 'mixed' }), null);
    assert.equal(normalizeSentiment(null), null);
});

for (const fmt of ['webm', 'ogg', 'mp3', 'wav']) {
    test(`audio: real ${fmt} sample → OGG/Opus voice note`, async () => {
        const src = makeAudio(fmt);
        assert.ok(src.length > 100);
        const out = await transcodeToOggOpus(src);
        assert.equal(isOggOpus(out), true, 'output is Ogg/Opus');
    });
}

test('audio: MP4/M4A with the index at the end (not streamable) → temp-file fallback works', async () => {
    const ffmpeg = require('ffmpeg-static');
    const f = path.join(os.tmpdir(), `wa-test-${Date.now()}.m4a`);
    const r = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'aac', '-y', f]);
    assert.equal(r.status, 0, r.stderr?.toString());
    const src = fs.readFileSync(f);
    fs.rmSync(f, { force: true });
    const out = await transcodeToOggOpus(src);
    assert.equal(isOggOpus(out), true);
});

test('audio: garbage input → rejected (caller maps to AUDIO_CONVERSION_FAILED)', async () => {
    await assert.rejects(() => transcodeToOggOpus(Buffer.from('definitely not audio')));
});

test('buildMessageContent: audio ptt flag', () => {
    const b64 = Buffer.from('x').toString('base64');
    assert.equal(buildMessageContent('audio', 'data:audio/ogg;base64,' + b64, undefined, { ptt: false, mimeType: 'audio/ogg; codecs=opus' }).ptt, false);
    assert.equal(buildMessageContent('audio', 'data:audio/ogg;base64,' + b64, undefined, { mimeType: 'audio/ogg; codecs=opus' }).ptt, true);
    assert.equal(buildMessageContent('audio', 'https://x.test/a.ogg').ptt, true); // legacy
});
