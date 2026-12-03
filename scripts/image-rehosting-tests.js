require("./image-test-config");
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { requireApproval, replaceImages, imageType, publicURL, uploadBatch, createImgChestRequest, checkoutAssetPath, parsePostId, downloadImage } = require('./rehost-images');

const approved = [{ state: 'approved', user: { login: 'intrisym' }, environments: [{ name: 'image-rehosting' }] }];
test('requires explicit owner approval for this environment; fails closed for absent protection', () => {
    assert.doesNotThrow(() => requireApproval(approved));
    assert.throws(() => requireApproval(approved, 'intrisym', 2), /fresh approval/);
    for (const reviews of [[], [{ ...approved[0], state: 'rejected' }], [{ ...approved[0], user: { login: 'other' } }],
        [{ ...approved[0], environments: [{ name: 'production' }] }], [...approved, { ...approved[0], state: 'rejected' }]]) {
        assert.throws(() => requireApproval(reviews), /explicit/);
    }
});
test('changes only image fields across versions, retaining gameplay and labels', () => {
    const documents = ['v1.json', 'v1_1.json'].map(filename => ({ filename, data: [
        { type: 'headerImage', url: 'https://old/image' },
        { name: 'Weapons', options: [{ id: 'moved-id', image: 'https://old/image', cost: 3, description: 'https://old/image' }] }
    ] }));
    const changes = replaceImages(documents, new Map([['https://old/image', 'https://cdn.imgchest.com/files/new.jpg']]));
    assert.equal(changes.length, 4);
    assert.equal(documents[0].data[1].options[0].cost, 3);
    assert.equal(documents[0].data[1].options[0].description, 'https://old/image');
});
test('replacement keys account for canonical hostnames without changing URL path casing', () => {
    const documents = [{ filename: 'example.json', data: [{ options: [
        { id: 'one', image: 'https://EXAMPLE.com/Art.jpg' }, { id: 'two', image: 'https://example.com/art.jpg' }
    ] }] }];
    const changes = replaceImages(documents, new Map([['https://example.com/Art.jpg', 'https://cdn.imgchest.com/files/new.jpg']]));
    assert.equal(changes.length, 1);
    assert.equal(documents[0].data[0].options[1].image, 'https://example.com/art.jpg');
});
test('checkout assets resolve only inside the configured deployment directories', () => {
    assert.equal(checkoutAssetPath('images/banner.png'), 'images/banner.png');
    assert.equal(checkoutAssetPath('https://example.github.io/cyoa/images/banner.png'), 'images/banner.png');
    assert.equal(checkoutAssetPath('https://example.github.io/shared/banner.png'), null);
    assert.equal(checkoutAssetPath('https://external.test/image.png'), null);
    assert.equal(checkoutAssetPath('images/%2e%2e%2f%2e%2e%2fsecret'), null);
});
test('rejects challenge HTML before uploading', () => {
    assert.throws(() => imageType(Buffer.from('<html>challenge</html>')), /not a supported image/);
    assert.equal(imageType(Buffer.from([255, 216, 255, 0])), 'image/jpeg');
});
test('download destinations must be public HTTPS, with a pinnable IPv4 address', async () => {
    const lookup = async () => [{ family: 4, address: '127.0.0.1' }];
    for (const url of ['http://example.com/image', 'https://user:pass@example.com/image', 'https://example.com:8080/image', 'https://example.com/image']) {
        await assert.rejects(publicURL(url, lookup));
    }
    const publicLookup = async () => [{ family: 6, address: '::1' }, { family: 4, address: '8.8.8.8' }];
    assert.equal((await publicURL('https://example.com/image', publicLookup)).address, '8.8.8.8');
});
test('uploads hidden multipart files with bearer auth and validates response host', async () => {
    let calls = 0;
    const request = async (url, options) => {
        calls++;
        assert.equal(url, 'https://api.imgchest.com/v1/post');
        assert.equal(options.headers.Authorization, 'Bearer secret');
        assert.equal(options.body.get('privacy'), 'hidden');
        assert.ok(options.body.get('images[]') instanceof Blob);
        return { ok: true, json: async () => ({ data: { id: 'post', images: [{ position: 1, link: calls === 1 ? 'https://cdn.imgchest.com/files/new.jpg' : 'https://evil.example/new.jpg' }] } }) };
    };
    const images = [{ source: 'https://source/image', bytes: Buffer.from([255, 216, 255]), type: 'image/jpeg' }];
    assert.equal((await uploadBatch(images, 'secret', request))[0].postId, 'post');
    await assert.rejects(uploadBatch(images, 'secret', request), /unexpected/);
});

test('matches batched uploads by position even when response order differs', async () => {
    const images = ['first', 'second'].map(source => ({ source, bytes: Buffer.from([255, 216, 255]), type: 'image/jpeg' }));
    const result = await uploadBatch(images, 'secret', async (_url, options) => {
        assert.equal(options.body.getAll('images[]').length, 2);
        return { ok: true, json: async () => ({ data: { id: 'post', images: [
            { position: 2, link: 'https://cdn.imgchest.com/files/second.jpg' },
            { position: 1, link: 'https://cdn.imgchest.com/files/first.jpg' }
        ] } }) };
    });
    assert.deepEqual(result.map(image => [image.source, image.url]), [
        ['first', 'https://cdn.imgchest.com/files/first.jpg'], ['second', 'https://cdn.imgchest.com/files/second.jpg']
    ]);
    await assert.rejects(uploadBatch(Array(21).fill(images[0]), 'secret', () => assert.fail('must not call API')), /1–20/);
});

function clockedRequest(responses, extra = {}) {
    let time = 0;
    const calls = [];
    const waits = [];
    const epoch = Date.parse('2026-11-28T12:00:00Z');
    const send = createImgChestRequest({ now: () => time, wallNow: () => epoch + time,
        sleep: async (milliseconds, signal) => { signal?.throwIfAborted(); time += milliseconds; },
        onWait: message => waits.push(message),
        request: async (_url, options) => {
            calls.push({ time, options });
            return typeof responses === 'function' ? responses(calls.length, time) : responses;
        }, ...extra });
    return { calls, waits, send, epoch };
}
test('existing chest uploads use the add endpoint and map only new images, including global positions', async () => {
    const images = ['first', 'second'].map(source => ({ source, bytes: Buffer.from([255, 216, 255]), type: 'image/jpeg' }));
    const old = { position: 1, link: 'https://cdn.imgchest.com/files/old.jpg' };
    const calls = [];
    const result = await uploadBatch(images, 'fake', async (url, options) => {
        calls.push(url);
        if (!options.method) return { ok: true, json: async () => ({ data: { id: 'shared', images: [old] } }) };
        assert.equal(options.body.get('privacy'), null);
        const files = options.body.getAll('images[]');
        return { ok: true, json: async () => ({ data: { id: 'shared', images: [
            { position: 3, link: 'https://cdn.imgchest.com/files/second.jpg', original_name: files[1].name }, old,
            { position: 2, link: 'https://cdn.imgchest.com/files/first.jpg', original_name: files[0].name }
        ] } }) };
    }, { postId: 'shared' });
    assert.deepEqual(calls, ['https://api.imgchest.com/v1/post/shared', 'https://api.imgchest.com/v1/post/shared/add']);
    assert.deepEqual(result.map(image => image.url), ['https://cdn.imgchest.com/files/first.jpg', 'https://cdn.imgchest.com/files/second.jpg']);
});
test('post selection accepts IDs and post URLs but rejects unrelated hosts and path injection', () => {
    assert.equal(parsePostId('abc123'), 'abc123');
    assert.equal(parsePostId('https://imgchest.com/p/abc123'), 'abc123');
    for (const value of ['../post', 'https://evil.test/p/abc123', 'https://imgchest.com/p/a/b', '']) assert.throws(() => parsePostId(value), /post ID/);
});
test('an unavailable target never falls back to creating another chest', async () => {
    let requests = 0;
    await assert.rejects(uploadBatch([{ bytes: Buffer.from([255, 216, 255]), type: 'image/jpeg' }], 'fake', async () => {
        requests++; return { ok: false, status: 404 };
    }, { postId: 'missing' }), /No new post was created/);
    assert.equal(requests, 1);
});
test('append without filenames uses new-image positions and rejects ambiguous concurrent additions', async () => {
    for (const concurrent of [false, true]) {
        const old = { position: 1, link: 'https://cdn.imgchest.com/files/old.jpg' };
        const promise = uploadBatch([{ source: 'one', bytes: Buffer.from([255, 216, 255]), type: 'image/jpeg' }], 'fake', async (_url, options) => ({
            ok: true, json: async () => ({ data: { id: 'shared', images: !options.method ? [old] : [old,
                { position: 2, link: 'https://cdn.imgchest.com/files/new.jpg' },
                ...(concurrent ? [{ position: 3, link: 'https://cdn.imgchest.com/files/unrelated.jpg' }] : [])] } })
        }), { postId: 'shared' });
        if (concurrent) await assert.rejects(promise, /concurrently/);
        else assert.equal((await promise)[0].url, 'https://cdn.imgchest.com/files/new.jpg');
    }
});
const ok = () => ({ status: 200, headers: new Headers() });
test('spaces requests below 60/minute and continues beyond 60 total requests', async () => {
    const fake = clockedRequest(ok());
    for (let i = 0; i < 125; i++) await fake.send();
    assert.equal(fake.calls[0].time, 61000);
    assert.equal(fake.calls.length, 125);
    for (let index = 1; index < fake.calls.length; index++) {
        assert(fake.calls[index].time - fake.calls[index - 1].time >= 61000);
        assert(fake.calls.filter(call => call.time <= fake.calls[index].time && call.time > fake.calls[index].time - 60000).length <= 60);
    }
});
test('concurrent callers are serialized through the same quota limiter', async () => {
    const fake = clockedRequest(ok());
    await Promise.all(Array.from({ length: 10 }, () => fake.send()));
    assert.deepEqual(fake.calls.map(call => call.time), Array.from({ length: 10 }, (_, index) => (index + 1) * 61000));
});
test('a lower advertised limit reduces request frequency', async () => {
    const fake = clockedRequest({ status: 200, headers: new Headers({ 'X-RateLimit-Limit': '2' }) });
    for (let index = 0; index < 5; index++) await fake.send();
    for (let index = 1; index < fake.calls.length; index++) assert(fake.calls[index].time - fake.calls[index - 1].time >= 30500);
});
test('upload timeout starts after quota waiting, with a fresh timeout on every retry', async () => {
    const created = [];
    const fake = clockedRequest(count => count === 1 ? { status: 429, headers: new Headers({ 'Retry-After': '120' }) } : ok(), {
        timeoutSignal: duration => { const signal = new AbortController().signal; created.push({ duration, signal }); return signal; }
    });
    await fake.send();
    assert.equal(created.length, 2);
    assert(created.every(item => item.duration === 60000));
    assert.equal(fake.calls[0].options.signal, created[0].signal);
    assert.equal(fake.calls[1].options.signal, created[1].signal);
    assert(fake.calls[1].time - fake.calls[0].time >= 121000);
});
test('429 honors Retry-After and retries the rejected multipart batch unchanged', async () => {
    let cancelled = 0;
    const fake = clockedRequest(count => count === 1
        ? { status: 429, headers: new Headers({ 'Retry-After': '90' }), body: { cancel: async () => { cancelled++; } } } : ok());
    const body = new FormData(); body.set('images[]', new Blob(['image']));
    assert.equal((await fake.send('https://api.imgchest.com/v1/post', { method: 'POST', body })).status, 200);
    assert.equal(fake.calls.length, 2);
    assert(fake.calls[1].time - fake.calls[0].time >= 91000);
    assert.equal(fake.calls[0].options.body, body);
    assert.equal(fake.calls[1].options.body, body);
    assert.equal(cancelled, 1);
    assert(fake.waits.some(message => message.includes('retaining this batch')));
});
test('HTTP-date cooldowns honor server clock skew', async () => {
    const fake = clockedRequest(count => count === 1 ? { status: 429, headers: new Headers({
        Date: 'Sat, 28 Nov 2026 11:00:00 GMT', 'Retry-After': 'Sat, 28 Nov 2026 11:02:00 GMT'
    }) } : ok());
    await fake.send();
    assert(fake.calls[1].time - fake.calls[0].time >= 121000);
});
test('zero remaining saves a successful response and waits for reset before sending more', async () => {
    const epoch = Date.parse('2026-11-28T12:00:00Z');
    const fake = clockedRequest(count => count === 1 ? { status: 200, headers: new Headers({
        'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String((epoch + 180000) / 1000)
    }) } : ok());
    assert.equal((await fake.send()).status, 200);
    assert.equal(fake.calls.length, 1);
    await fake.send();
    assert(fake.calls[1].time >= 181000);
});
test('missing or invalid cooldown headers use increasing bounded retries instead of rapid retries', async () => {
    for (const headers of [new Headers(), new Headers({ 'Retry-After': 'invalid', 'X-RateLimit-Reset': 'invalid' })]) {
        const fake = clockedRequest({ status: 429, headers }, { maxRateLimitRetries: 2 });
        await assert.rejects(fake.send(), error => error.stopUploads && /after 2 cooldown retries/.test(error.message));
        assert.equal(fake.calls.length, 3);
        assert(fake.calls[1].time - fake.calls[0].time >= 62000);
        assert(fake.calls[2].time - fake.calls[1].time >= 123000);
        await assert.rejects(fake.send(), error => error.stopUploads);
        assert.equal(fake.calls.length, 3);
    }
});
test('cancellation during a long cooldown sends no further API requests', async () => {
    const controller = new AbortController();
    let time = 0;
    let calls = 0;
    const send = createImgChestRequest({ now: () => time, signal: controller.signal, onWait: () => {},
        sleep: async milliseconds => { time += milliseconds; if (calls) controller.abort(); },
        request: async () => { calls++; return { status: 429, headers: new Headers({ 'Retry-After': '3600' }) }; }
    });
    await assert.rejects(send(), /abort/i);
    assert.equal(calls, 1);
});
test('ambiguous network failures and server errors are not retried as new uploads', async () => {
    let calls = 0;
    const fake = clockedRequest(() => { calls++; throw new Error('Socket reset'); });
    await assert.rejects(fake.send('https://api.imgchest.com/v1/post', { method: 'POST' }), /Socket reset/);
    assert.equal(calls, 1);
    const server = clockedRequest({ status: 503, headers: new Headers() });
    assert.equal((await server.send('https://api.imgchest.com/v1/post', { method: 'POST' })).status, 503);
    assert.equal(server.calls.length, 1);
});
test('file size and MIME limits are validated before contacting ImgChest', async () => {
    for (const image of [
        { bytes: Buffer.alloc(0), type: 'image/jpeg' },
        { bytes: Buffer.alloc(20_000_001), type: 'image/jpeg' },
        { bytes: Buffer.from([255, 216, 255]), type: 'image/png' }
    ]) await assert.rejects(uploadBatch([image], 'fake', () => assert.fail('must not call API')), /20 MB|MIME type/);
});
test('saved cooldowns survive process restarts without storing a token', async () => {
    let time = 0;
    let saved;
    const clock = { now: () => time, wallNow: () => 100000000 + time,
        sleep: async delay => { time += delay; }, onWait: () => {},
        saveState: async state => { saved = structuredClone(state); }
    };
    const first = createImgChestRequest({ ...clock, maxRateLimitRetries: 0,
        request: async () => ({ status: 429, headers: new Headers({ 'Retry-After': '3600' }) }) });
    await assert.rejects(first(), /429/);
    const deadline = saved.nextAllowedAt;
    assert.deepEqual(Object.keys(saved).sort(), ['nextAllowedAt', 'schemaVersion']);
    const second = createImgChestRequest({ ...clock, loadState: async () => saved, request: async () => {
        assert(clock.wallNow() >= deadline); return ok();
    } });
    await second();
});
test('quota persistence failure preserves a successful response but stops later requests', async () => {
    let time = 0;
    let saves = 0;
    let requests = 0;
    const send = createImgChestRequest({ now: () => time, sleep: async delay => { time += delay; }, onWait: () => {},
        saveState: async () => { if (++saves > 1) throw new Error('Disk full'); },
        request: async () => { requests++; return ok(); }
    });
    assert.equal((await send()).status, 200);
    await assert.rejects(send(), /quota state/);
    assert.equal(requests, 1);
});
test('upload requests receive five minutes after quota waiting', async () => {
    const durations = [];
    const fake = clockedRequest(ok(), { timeoutSignal: duration => { durations.push(duration); return new AbortController().signal; } });
    await fake.send('https://api.imgchest.com/v1/post', { method: 'POST' });
    assert.deepEqual(durations, [300000]);
});
test('source GET timeouts retry safely with longer deadlines, while permanent failures and cancellation do not', async () => {
    let calls = 0;
    const waits = [];
    const result = await downloadImage('https://images.test/a.jpg', { onRetry: () => {}, sleep: async delay => waits.push(delay),
        attempt: async (_url, options) => {
            assert.equal(options.timeout, 60000);
            if (++calls < 3) throw new Error('The operation was aborted due to timeout');
            return { bytes: Buffer.from([255, 216, 255]) };
        }
    });
    assert.equal(result.bytes.length, 3);
    assert.deepEqual(waits, [2000, 4000]);
    calls = 0;
    await assert.rejects(downloadImage('https://images.test/a.jpg', { attempt: async () => { calls++; throw new Error('HTTP 404'); } }), /404/);
    assert.equal(calls, 1);
    const controller = new AbortController();
    await assert.rejects(downloadImage('https://images.test/a.jpg', { signal: controller.signal,
        attempt: async () => { controller.abort(); throw new Error('timeout'); }
    }), /abort/i);
});
test('read-only ImgChest lookup failures retry without repeating POST uploads', async () => {
    const fake = clockedRequest(count => { if (count < 3) throw new Error('The operation was aborted due to timeout'); return ok(); });
    assert.equal((await fake.send('https://api.imgchest.com/v1/post/shared')).status, 200);
    assert.equal(fake.calls.length, 3);
});
test('a sent upload with a missing response is marked uncertain instead of being blindly resent', async () => {
    const fake = clockedRequest(() => { throw new Error('Socket reset'); });
    await assert.rejects(uploadBatch([{ source: 'one', bytes: Buffer.from([255, 216, 255]), type: 'image/jpeg' }], 'fake', fake.send),
        error => error.uploadUncertain && /Socket reset/.test(error.message));
    assert.equal(fake.calls.length, 1);
    await assert.rejects(uploadBatch([{ source: 'one', bytes: Buffer.from([255, 216, 255]), type: 'image/jpeg' }], 'fake', async () => ({
        ok: true, json: async () => { throw new Error('response body timeout'); }
    })), error => error.uploadUncertain && /response body timeout/.test(error.message));
});
