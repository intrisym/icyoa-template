require("./image-test-config");
const { beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { parseArgs, selectSources, exportImages } = require('./export-images');

const SOURCE = 'https://images.example/art.jpg';
const NEW = 'https://cdn.imgchest.com/files/replacement.jpg';
const BYTES = Buffer.from([255, 216, 255, 1]);
beforeEach(t => {
    const inherited = process.env.IMGCHEST_POST_IDS;
    delete process.env.IMGCHEST_POST_IDS;
    t.after(() => {
        if (inherited === undefined) delete process.env.IMGCHEST_POST_IDS;
        else process.env.IMGCHEST_POST_IDS = inherited;
    });
});

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'image-export-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const originalActions = process.env.GITHUB_ACTIONS;
    process.env.GITHUB_ACTIONS = 'false';
    t.after(() => { if (originalActions === undefined) delete process.env.GITHUB_ACTIONS; else process.env.GITHUB_ACTIONS = originalActions; });
    await fs.mkdir(path.join(root, 'CYOAs'));
    const data = [{ type: 'headerImage', url: SOURCE }, { name: 'Choices', options: [
        { id: 'one', image: SOURCE, cost: { Points: 3 }, description: SOURCE },
        { id: 'other', image: 'images/local.png' }
    ] }];
    await fs.writeFile(path.join(root, 'CYOAs/v1.json'), JSON.stringify(data));
    await fs.writeFile(path.join(root, 'CYOAs/v2.json'), JSON.stringify([
        ...data, { type: 'publication', seriesId: 'v1.json', status: 'published', version: '2' }
    ]));
    await fs.writeFile(path.join(root, '.env'), `IMGCHEST_POST_IDS='{"v1.json":"post","other.json":"otherpost"}'\n`);
    const counters = { downloads: 0, uploads: 0 };
    const dependencies = { root, token: 'fake', log: () => {}, readPost: async () => ({}),
        download: async () => { counters.downloads++; return { bytes: BYTES, type: 'image/jpeg' }; },
        upload: async (images, _token, _request, { postId }) => {
            counters.uploads++;
            return images.map(image => ({ source: image.source, url: NEW, postId: postId || 'createdpost' }));
        },
        verify: async () => ({ status: 'working' }) };
    return { root, data, counters, dependencies,
        read: name => fs.readFile(path.join(root, 'CYOAs', name), 'utf8').then(JSON.parse) };
}

test('CLI supports report, host and file selection and rejects unknown/missing flags', () => {
    assert.equal(parseArgs(['--host', 'EXAMPLE.com', '--apply']).hosts[0], 'example.com');
    assert.equal(parseArgs(['--no-browser']).browser, false);
    assert.deepEqual(parseArgs(['--series', 'v1.json']).series, ['v1.json']);
    assert.equal(parseArgs(['--list-series']).listSeries, true);
    assert.throws(() => parseArgs(['--post', 'shared']), /IMGCHEST_POST_IDS/);
    assert.deepEqual(parseArgs(['--exclude-host', 'PINIMG.COM', '--exclude-host', 'Pinterest.com.']).excludeHosts, ['pinimg.com', 'pinterest.com']);
    assert.throws(() => parseArgs(['--host']), /Missing/);
    assert.throws(() => parseArgs(['--host', 'https://example.com']), /hostname/);
    assert.throws(() => parseArgs(['--unknown']), /Unknown/);
    assert.throws(() => parseArgs(['--exclude-host']), /Missing/);
    assert.throws(() => parseArgs(['--exclude-host', 'https://pinimg.com']), /hostname/);
});
test('bulk selection preserves existing ImgChest and repository images and excludes only matching host boundaries', () => {
    const urls = [SOURCE, NEW, 'https://CDN.IMGCHEST.COM./files/image.jpg?download=1', 'images/local.png',
        'https://i.pinimg.com/a.jpg', 'https://pinterest.com/a.jpg', 'https://cdn.pinterest.com/a.jpg',
        'https://notpinimg.com/a.jpg', 'https://pinimg.com.example.org/a.jpg'];
    const docs = [{ filename: 'story.json', file: 'CYOAs/story.json', data: [{ options: urls.map((image, index) => ({ id: String(index), image })) }] }];
    const options = parseArgs(['--all', '--exclude-host', 'pinimg.com', '--exclude-host', 'pinterest.com']);
    assert.deepEqual(selectSources(docs, options).map(item => item.source), [SOURCE, 'https://notpinimg.com/a.jpg', 'https://pinimg.com.example.org/a.jpg']);
});
test('apply migrates other hosts without uploading or rewriting excluded Pinterest or existing ImgChest images', async t => {
    const f = await fixture(t);
    const data = await f.read('v1.json');
    data[1].options.push({ id: 'pinterest', image: 'https://i.pinimg.com/originals/art.jpg' }, { id: 'imgchest', image: NEW });
    await fs.writeFile(path.join(f.root, 'CYOAs/v1.json'), JSON.stringify(data));
    await exportImages(parseArgs(['--all', '--exclude-host', 'pinimg.com', '--apply']), f.dependencies);
    assert.deepEqual(f.counters, { downloads: 1, uploads: 1 });
    const actual = await f.read('v1.json');
    assert.equal(actual[1].options.at(-2).image, 'https://i.pinimg.com/originals/art.jpg');
    assert.equal(actual[1].options.at(-1).image, NEW);
});
test('preview logs only deduplicated URLs without downloads, uploads or CYOA writes', async t => {
    const f = await fixture(t);
    const output = [];
    const result = await exportImages(parseArgs(['--host', 'images.example']), { ...f.dependencies, token: null, log: line => output.push(line) });
    assert.equal(result.sources.length, 1);
    assert.equal(result.sources[0].references.length, 4);
    assert.deepEqual(output, [SOURCE]);
    assert.deepEqual(f.counters, { downloads: 0, uploads: 0 });
    assert.deepEqual(await f.read('v1.json'), f.data);
});
test('one chest is reused across batches and resumed exports', async t => {
    const f = await fixture(t);
    const data = [{ options: Array.from({ length: 21 }, (_, index) => ({ id: String(index), image: `https://images.example/${index}.jpg` })) }];
    await fs.writeFile(path.join(f.root, 'CYOAs/v1.json'), JSON.stringify(data));
    const targets = [];
    const dependencies = { ...f.dependencies,
        download: async source => ({ bytes: Buffer.from([255, 216, 255, Number(source.match(/\/(\d+)\.jpg$/)?.[1] || 100)]) }),
        upload: async (images, _token, _request, { postId }) => {
            targets.push(postId);
            return images.map((image, index) => ({ source: image.source, url: `https://cdn.imgchest.com/files/new${targets.length}_${index}.jpg`, postId: postId || 'shared' }));
        }
    };
    const first = await exportImages(parseArgs(['--all', '--apply']), dependencies);
    assert.deepEqual(targets, ['post', 'post']);
    assert.deepEqual(first.postIds, { 'v1.json': 'post' });
    const current = await f.read('v1.json');
    current[0].options.push({ id: 'extra', image: 'https://images.example/22.jpg' });
    await fs.writeFile(path.join(f.root, 'CYOAs/v1.json'), JSON.stringify(current));
    await exportImages(parseArgs(['--all', '--apply']), dependencies);
    assert.deepEqual(targets, ['post', 'post', 'post']);
});
test('cached destinations and the legacy single-album setting cannot select an album', async t => {
    const f = await fixture(t);
    await fs.mkdir(path.join(f.root, 'reports'));
    await fs.writeFile(path.join(f.root, 'reports/image-export-report.json'), JSON.stringify({
        kind: 'local-image-export', postId: 'legacy', uploads: [{ source: SOURCE, url: NEW, postId: 'legacy' }]
    }));
    await fs.writeFile(path.join(f.root, '.env'), 'IMGCHEST_POST_ID=legacy\n');
    const report = await exportImages(parseArgs(['--all', '--apply']), f.dependencies);
    assert.deepEqual(report.postIds, { 'v1.json': 'createdpost' });
    assert.equal(report.uploads.at(-1).postId, 'createdpost');
    assert.match(await fs.readFile(path.join(f.root, '.env'), 'utf8'), /IMGCHEST_POST_IDS='{"v1.json":"createdpost"}'/);
    assert.deepEqual(f.counters, { downloads: 1, uploads: 1 });
});
test('local album configuration survives cache removal and different output reports', async t => {
    const f = await fixture(t);
    const configured = `IMGCHEST_POST_IDS='{"v1.json":"mychest"}'\n`;
    await fs.writeFile(path.join(f.root, '.env'), configured);
    const dependencies = { ...f.dependencies, verify: async () => ({ status: 'inconclusive' }) };
    const first = await exportImages(parseArgs(['--all', '--apply']), dependencies);
    await fs.unlink(path.join(f.root, 'reports/image-export-report.json'));
    const second = await exportImages(parseArgs(['--all', '--apply', '--output', 'reports/another-report.json']), dependencies);
    assert.equal(first.uploads[0].postId, 'mychest');
    assert.equal(second.uploads[0].postId, 'mychest');
    assert.equal(await fs.readFile(path.join(f.root, '.env'), 'utf8'), configured);
    const other = await fixture(t);
    const result = await exportImages(parseArgs(['--all', '--apply']), other.dependencies);
    assert.equal(result.uploads[0].postId, 'post');
});
test('output cannot overwrite destination settings, and invalid or shared albums stop before downloads', async t => {
    const f = await fixture(t);
    const options = parseArgs(['--all', '--apply']);
    await assert.rejects(exportImages(parseArgs(['--all', '--apply', '--output', '.env']), f.dependencies), /cannot overwrite/);
    for (const [setting, expected] of [
        ['invalid', /JSON object/],
        ['[]', /JSON object/],
        ['{"v1.json":"invalid/id"}', /invalid post ID/],
        ['{"v1.json":"post","other.json":"https://imgchest.com/p/post"}', /distinct ImgChest posts/]
    ]) {
        await fs.writeFile(path.join(f.root, '.env'), `IMGCHEST_POST_IDS='${setting}'\n`);
        await assert.rejects(exportImages(options, f.dependencies), expected);
    }
    assert.deepEqual(f.counters, { downloads: 0, uploads: 0 });
    await assert.rejects(fs.stat(path.join(f.root, '.image-export.lock')), { code: 'ENOENT' });
});
test('.env supplies a local token and album without rewriting settings or exporting secrets', async t => {
    const f = await fixture(t);
    const original = `# Keep this comment
IMGCHEST_API_TOKEN="fake-local-token"
OTHER="line one
IMGCHEST_POST_IDS=inside-multiline
line three"
IMGCHEST_POST_IDS='{"v1.json":"selected"}'
`;
    await fs.writeFile(path.join(f.root, '.env'), original);
    const inheritedToken = process.env.IMGCHEST_API_TOKEN;
    delete process.env.IMGCHEST_API_TOKEN;
    t.after(() => {
        if (inheritedToken === undefined) delete process.env.IMGCHEST_API_TOKEN; else process.env.IMGCHEST_API_TOKEN = inheritedToken;
    });
    await exportImages(parseArgs(['--all', '--apply']), { ...f.dependencies, token: undefined,
        upload: async (images, token, _request, { postId }) => {
            assert.equal(token, 'fake-local-token'); assert.equal(postId, 'selected');
            return images.map(image => ({ source: image.source, url: NEW, postId }));
        }
    });
    assert.equal(await fs.readFile(path.join(f.root, '.env'), 'utf8'), original);
    assert.equal(process.env.IMGCHEST_API_TOKEN, undefined);
});
test('exported token overrides .env and saved albums take precedence over exported album defaults', async t => {
    const f = await fixture(t);
    await fs.writeFile(path.join(f.root, '.env'), `IMGCHEST_API_TOKEN=file-token\nIMGCHEST_POST_IDS='{"v1.json":"filepost"}'\n`);
    const previousToken = process.env.IMGCHEST_API_TOKEN;
    process.env.IMGCHEST_API_TOKEN = 'exported-token';
    process.env.IMGCHEST_POST_IDS = '{"v1.json":"exportedpost"}';
    t.after(() => {
        if (previousToken === undefined) delete process.env.IMGCHEST_API_TOKEN; else process.env.IMGCHEST_API_TOKEN = previousToken;
    });
    await exportImages(parseArgs(['--all', '--apply']), { ...f.dependencies, token: undefined,
        upload: async (images, token, _request, { postId }) => {
            assert.equal(token, 'exported-token'); assert.equal(postId, 'filepost');
            return images.map(image => ({ source: image.source, url: NEW, postId }));
        }
    });
});
test('local file mappings upload saved bytes without requesting the blocked source and update all versions', async t => {
    const f = await fixture(t);
    await fs.writeFile(path.join(f.root, 'saved.jpg'), BYTES);
    await fs.writeFile(path.join(f.root, 'files.json'), JSON.stringify({ [SOURCE]: 'saved.jpg', 'https://unrelated.test/unused.jpg': 'missing.jpg' }));
    const report = await exportImages(parseArgs(['--local-files', 'files.json', '--apply']), f.dependencies);
    assert.equal(f.counters.downloads, 0);
    assert.equal(f.counters.uploads, 1);
    assert.equal(report.changes.length, 4);
    assert.equal((await f.read('v1.json'))[0].url, NEW);
});
test('local HTML files are rejected without uploading or changing images', async t => {
    const f = await fixture(t);
    await fs.writeFile(path.join(f.root, 'saved.jpg'), '<html>challenge</html>');
    await fs.writeFile(path.join(f.root, 'files.json'), JSON.stringify({ [SOURCE]: 'saved.jpg' }));
    const report = await exportImages(parseArgs(['--local-files', 'files.json', '--apply']), f.dependencies);
    assert.equal(f.counters.uploads, 0);
    assert.match(report.unresolved[0].error, /HTML challenge/);
    assert.deepEqual(await f.read('v1.json'), f.data);
});
test('report selection includes inconclusive and manually verified results, deduplicating both browser profiles', () => {
    const docs = [{ filename: 'v1.json', data: [{ options: [{ id: 'a', image: SOURCE }, { id: 'b', image: 'https://unselected.test/x.png' }] }] }];
    const report = { diagnostics: [{ url: SOURCE, classification: 'inconclusive', manuallyVerified: true }, { url: SOURCE, classification: 'inconclusive' }] };
    assert.equal(selectSources(docs, parseArgs(['--report', 'report.json']), report).length, 1);
    assert.equal(selectSources(docs, parseArgs(['--host', 'images.example.evil']), report).length, 0);
});
test('apply uploads once and rewrites image fields in every version, preserving gameplay', async t => {
    const f = await fixture(t);
    const result = await exportImages(parseArgs(['--file', 'CYOAs/v1.json', '--apply']), f.dependencies);
    assert.equal(result.changes.length, 4);
    assert.deepEqual(f.counters, { downloads: 1, uploads: 1 });
    for (const name of ['v1.json', 'v2.json']) {
        const value = await f.read(name);
        assert.equal(value[0].url, NEW);
        assert.equal(value[1].options[0].image, NEW);
        assert.equal(value[1].options[0].description, SOURCE);
        assert.equal(value[1].options[0].cost.Points, 3);
        assert.equal(value[1].options[1].image, 'images/local.png');
    }
});
test('a shared source and identical bytes stay isolated between series and their resume reports', async t => {
    const f = await fixture(t);
    await fs.writeFile(path.join(f.root, 'CYOAs/other.json'), JSON.stringify([{ type: 'headerImage', url: SOURCE }]));
    const targets = [];
    const dependencies = { ...f.dependencies, upload: async (images, _token, _request, { postId }) => {
        targets.push(postId);
        return images.map(image => ({ source: image.source, url: `https://cdn.imgchest.com/files/${postId}.jpg`, postId }));
    } };
    const preview = [];
    await exportImages(parseArgs(['--all']), { ...dependencies, log: line => preview.push(line) });
    assert.deepEqual(preview, [SOURCE]);
    const series = [];
    await exportImages(parseArgs(['--list-series']), { ...dependencies, log: line => series.push(line) });
    assert.deepEqual(series, ['other.json', 'v1.json']);

    const partial = await exportImages(parseArgs(['--series', 'v1.json', '--apply']), {
        ...dependencies, verify: async () => ({ status: 'inconclusive' })
    });
    assert.deepEqual(targets, ['post']);
    assert.equal(partial.unresolved[0].seriesId, 'v1.json');
    assert.equal((await f.read('other.json'))[0].url, SOURCE);

    const resume = await exportImages(parseArgs(['--report', 'image-export-report.json', '--apply']), dependencies);
    assert.deepEqual(targets, ['post']);
    assert.equal(resume.changes.length, 4);
    assert.equal((await f.read('v1.json'))[0].url, 'https://cdn.imgchest.com/files/post.jpg');
    assert.equal((await f.read('v2.json'))[0].url, 'https://cdn.imgchest.com/files/post.jpg');
    assert.equal((await f.read('other.json'))[0].url, SOURCE);

    await exportImages(parseArgs(['--all', '--apply']), dependencies);
    assert.deepEqual(targets, ['post', 'otherpost']);
    assert.equal((await f.read('other.json'))[0].url, 'https://cdn.imgchest.com/files/otherpost.jpg');
});
test('the first batch creates and saves a distinct album for each unconfigured series', async t => {
    const f = await fixture(t);
    const filename = path.join(f.root, '.env');
    const dotenv = `# Keep this comment
OTHER="line one
IMGCHEST_POST_IDS='{"leave":"alone"}'
line three"
IMGCHEST_POST_IDS='{}'
`;
    await fs.writeFile(filename, dotenv);
    await fs.writeFile(path.join(f.root, 'CYOAs/other.json'), JSON.stringify([
        { type: 'title', text: 'Other CYOA' }, { type: 'headerImage', url: SOURCE }
    ]));
    const { uploadBatch } = require('./rehost-images');
    const targets = new Map([['v1.json', 'first'], ['Other CYOA', 'second']]);
    const requests = [];
    const report = await exportImages(parseArgs(['--all', '--apply']), {
        ...f.dependencies, upload: uploadBatch, request: async (url, options) => {
            assert.equal(url, 'https://api.imgchest.com/v1/post');
            assert.equal(options.method, 'POST');
            assert.equal(options.body.get('privacy'), 'hidden');
            const title = options.body.get('title');
            requests.push(title);
            const id = targets.get(title);
            return { ok: true, json: async () => ({ data: { id, images: [{ position: 1, link: `https://cdn.imgchest.com/files/${id}.jpg` }] } }) };
        }
    });
    assert.deepEqual(requests, ['Other CYOA', 'v1.json']);
    assert.deepEqual(report.postIds, { 'other.json': 'second', 'v1.json': 'first' });
    const updated = require('node:util').parseEnv(await fs.readFile(filename, 'utf8'));
    assert.equal(updated.OTHER, require('node:util').parseEnv(dotenv).OTHER);
    assert.deepEqual(JSON.parse(updated.IMGCHEST_POST_IDS), report.postIds);
    assert.equal((await f.read('v2.json'))[0].url, 'https://cdn.imgchest.com/files/first.jpg');
    assert.equal((await f.read('other.json'))[1].url, 'https://cdn.imgchest.com/files/second.jpg');

    const fresh = await f.read('v1.json');
    fresh[0].url = 'https://images.example/fresh.jpg';
    await fs.writeFile(path.join(f.root, 'CYOAs/v1.json'), JSON.stringify(fresh));
    const resumed = await exportImages(parseArgs(['--series', 'v1.json', '--apply']), f.dependencies);
    assert.equal(resumed.uploads.at(-1).postId, 'first');
});
test('a 404 creates a replacement album without reusing the old album cache', async t => {
    const f = await fixture(t);
    const { uploadBatch, readImgChestPost } = require('./rehost-images');
    await fs.mkdir(path.join(f.root, 'reports'));
    await fs.writeFile(path.join(f.root, 'reports/image-export-report.json'), JSON.stringify({
        kind: 'local-image-export', uploads: [{ source: SOURCE, url: NEW, postId: 'post', seriesId: 'v1.json' }]
    }));
    const requests = [];
    const url = 'https://cdn.imgchest.com/files/fresh.jpg';
    const report = await exportImages(parseArgs(['--all', '--apply']), { ...f.dependencies, upload: uploadBatch, readPost: readImgChestPost,
        request: async (endpoint, options) => {
            requests.push([endpoint, options.method || 'GET']);
            if (!options.method) return { ok: false, status: 404 };
            return { ok: true, json: async () => ({ data: { id: 'newpost', images: [{ position: 1, link: url }] } }) };
        }
    });
    assert.deepEqual(requests, [
        ['https://api.imgchest.com/v1/post/post', 'GET'], ['https://api.imgchest.com/v1/post', 'POST']
    ]);
    assert.equal(report.changes.length, 4);
    assert.equal((await f.read('v1.json'))[0].url, url);
    assert.deepEqual(JSON.parse(require('node:util').parseEnv(await fs.readFile(path.join(f.root, '.env'), 'utf8')).IMGCHEST_POST_IDS),
        { 'v1.json': 'newpost', 'other.json': 'otherpost' });
});
test('an unavailable album with a non-404 status leaves the album, sources, and cache untouched', async t => {
    const f = await fixture(t);
    const { uploadBatch, readImgChestPost } = require('./rehost-images');
    const filename = path.join(f.root, '.env');
    const original = await fs.readFile(filename, 'utf8');
    for (const status of [403, 503]) {
        const report = await exportImages(parseArgs(['--all', '--apply']), {
            ...f.dependencies, upload: uploadBatch, readPost: readImgChestPost, request: async (endpoint, options) => {
                assert.equal(endpoint, 'https://api.imgchest.com/v1/post/post');
                assert.equal(options.method, undefined);
                return { ok: false, status };
            }
        });
        assert.match(report.unresolved[0].error, new RegExp(`HTTP ${status}`));
        assert.deepEqual(await f.read('v1.json'), f.data);
        assert.equal(await fs.readFile(filename, 'utf8'), original);
    }
    assert.deepEqual(f.counters, { downloads: 0, uploads: 0 });
});
test('a saved creation report recovers the album if persisting .env was interrupted', async t => {
    const f = await fixture(t);
    const filename = path.join(f.root, '.env');
    await fs.writeFile(filename, "IMGCHEST_POST_IDS='{}'\n");
    await fs.mkdir(path.join(f.root, 'reports'));
    await fs.writeFile(path.join(f.root, 'reports/image-export-report.json'), JSON.stringify({
        kind: 'local-image-export',
        createdPosts: { 'v1.json': { postId: 'recovered', previousPostId: null } },
        uploads: [{ seriesId: 'v1.json', postId: 'recovered', source: SOURCE, url: NEW }]
    }));
    await exportImages(parseArgs(['--all', '--apply']), { ...f.dependencies,
        readPost: async postId => assert.equal(postId, 'recovered')
    });
    assert.deepEqual(f.counters, { downloads: 0, uploads: 0 });
    assert.equal((await f.read('v1.json'))[0].url, NEW);
    assert.equal(await fs.readFile(filename, 'utf8'), `IMGCHEST_POST_IDS='{"v1.json":"recovered"}'\n`);
});
test('an uncertain album creation blocks a second creation even if the selected source changes', async t => {
    const f = await fixture(t);
    const filename = path.join(f.root, '.env');
    await fs.writeFile(filename, "IMGCHEST_POST_IDS='{}'\n");
    const first = await exportImages(parseArgs(['--all', '--apply']), { ...f.dependencies,
        upload: async () => { throw Object.assign(new Error('Lost response'), { uploadUncertain: true }); }
    });
    assert.equal(first.unresolved[0].albumCreationUncertain, true);
    const data = await f.read('v1.json');
    data[0].url = 'https://images.example/new.jpg';
    await fs.writeFile(path.join(f.root, 'CYOAs/v1.json'), JSON.stringify(data));
    const next = await exportImages(parseArgs(['--all', '--apply']), f.dependencies);
    assert.match(next.unresolved[0].error, /earlier attempt to create an album/);
    assert.deepEqual(f.counters, { downloads: 1, uploads: 0 });
    assert.equal(await fs.readFile(filename, 'utf8'), "IMGCHEST_POST_IDS='{}'\n");
});
test('fresh file reads preserve gameplay edits made during downloads', async t => {
    const f = await fixture(t);
    f.dependencies.download = async () => {
        const data = await f.read('v1.json'); data[1].options[0].cost.Points = 17;
        await fs.writeFile(path.join(f.root, 'CYOAs/v1.json'), JSON.stringify(data));
        return { bytes: BYTES };
    };
    await exportImages(parseArgs(['--host', 'images.example', '--apply']), f.dependencies);
    assert.equal((await f.read('v1.json'))[1].options[0].cost.Points, 17);
});
test('different URLs with identical image bytes upload once', async t => {
    const f = await fixture(t);
    const data = await f.read('v1.json'); data[0].url = 'https://images.example/other.jpg';
    await fs.writeFile(path.join(f.root, 'CYOAs/v1.json'), JSON.stringify(data));
    await exportImages(parseArgs(['--host', 'images.example', '--apply']), f.dependencies);
    assert.equal(f.counters.uploads, 1);
    assert.equal((await f.read('v1.json'))[0].url, NEW);
});
test('identical bytes are not uploaded again when the first replacement remains inconclusive', async t => {
    const f = await fixture(t);
    const data = await f.read('v1.json'); data[0].url = 'https://images.example/other.jpg';
    await fs.writeFile(path.join(f.root, 'CYOAs/v1.json'), JSON.stringify(data));
    const result = await exportImages(parseArgs(['--host', 'images.example', '--apply']), {
        ...f.dependencies, verify: async () => ({ status: 'inconclusive' })
    });
    assert.equal(f.counters.uploads, 1);
    assert.equal(result.changes.length, 0);
    assert.equal(result.unresolved.length, 2);
});
test('completed CI uploads are reverified and reused without downloading or uploading again', async t => {
    const f = await fixture(t);
    await fs.writeFile(path.join(f.root, 'ci-report.json'), JSON.stringify({ uploads: [{ source: SOURCE, url: NEW, postId: 'post' }], unresolved: [] }));
    await exportImages(parseArgs(['--report', 'ci-report.json', '--apply']), f.dependencies);
    assert.deepEqual(f.counters, { downloads: 0, uploads: 0 });
    assert.equal((await f.read('v1.json'))[0].url, NEW);
});
test('a legacy root cache is migrated and reused by the default reports output', async t => {
    const f = await fixture(t);
    await fs.writeFile(path.join(f.root, 'image-export-report.json'), JSON.stringify({ kind: 'local-image-export', uploads: [{ source: SOURCE, url: NEW, postId: 'post' }] }));
    await exportImages(parseArgs(['--all', '--apply']), f.dependencies);
    assert.equal(f.counters.uploads, 0);
    await assert.rejects(fs.stat(path.join(f.root, 'image-export-report.json')), { code: 'ENOENT' });
    assert.ok((await fs.stat(path.join(f.root, 'reports/image-export-report.json'))).isFile());
});
test('unverified uploaded URLs remain unapplied and can be resumed without reuploading', async t => {
    const f = await fixture(t);
    const options = parseArgs(['--host', 'images.example', '--apply']);
    const first = await exportImages(options, { ...f.dependencies, verify: async () => ({ status: 'inconclusive' }) });
    assert.equal(first.changes.length, 0);
    assert.equal((await f.read('v1.json'))[0].url, SOURCE);
    await exportImages(options, f.dependencies);
    assert.equal(f.counters.uploads, 1);
    assert.equal((await f.read('v1.json'))[0].url, NEW);
});
test('repeated inconclusive verification preserves cached uploads without new downloads or uploads', async t => {
    const f = await fixture(t);
    const options = parseArgs(['--all', '--apply']);
    for (let run = 0; run < 3; run++) {
        const report = await exportImages(options, { ...f.dependencies, verify: async () => ({ status: 'inconclusive' }) });
        assert.equal(report.changes.length, 0);
        assert.equal(report.unresolved.length, 1);
        assert.equal(report.uploads.length, 1);
    }
    assert.deepEqual(f.counters, { downloads: 1, uploads: 1 });
    await exportImages(options, f.dependencies);
    assert.deepEqual(f.counters, { downloads: 1, uploads: 1 });
    assert.equal((await f.read('v1.json'))[0].url, NEW);
});
test('input-report uploads survive inconclusive verification and verifier errors in the resume cache', async t => {
    const f = await fixture(t);
    await fs.writeFile(path.join(f.root, 'ci-report.json'), JSON.stringify({ uploads: [{ source: SOURCE, url: NEW, postId: 'post' }] }));
    const report = await exportImages(parseArgs(['--report', 'ci-report.json', '--apply']), {
        ...f.dependencies, verify: async () => { throw new Error('Browser unavailable'); }
    });
    assert.equal(report.uploads[0].url, NEW);
    assert.equal(report.unresolved.length, 1);
    await exportImages(parseArgs(['--all', '--apply']), f.dependencies);
    assert.deepEqual(f.counters, { downloads: 0, uploads: 0 });
});
test('cached identical bytes with inconclusive verification are retained for another source without reuploading', async t => {
    const f = await fixture(t);
    const digest = require('node:crypto').createHash('sha256').update(BYTES).digest('hex');
    await fs.mkdir(path.join(f.root, 'reports'));
    await fs.writeFile(path.join(f.root, 'reports/image-export-report.json'), JSON.stringify({ kind: 'local-image-export', uploads: [{ source: 'https://old.example/image.jpg', url: NEW, digest, postId: 'post' }] }));
    const result = await exportImages(parseArgs(['--all', '--apply']), { ...f.dependencies, verify: async () => ({ status: 'inconclusive' }) });
    assert.equal(result.unresolved.length, 1);
    assert.ok(result.uploads.some(entry => entry.source === SOURCE && entry.url === NEW));
    await exportImages(parseArgs(['--all', '--apply']), f.dependencies);
    assert.deepEqual(f.counters, { downloads: 1, uploads: 0 });
});
test('confirmed broken cached uploads can be replaced and the newest replacement is reused', async t => {
    const f = await fixture(t);
    const old = 'https://cdn.imgchest.com/files/broken.jpg';
    await fs.mkdir(path.join(f.root, 'reports'));
    await fs.writeFile(path.join(f.root, 'reports/image-export-report.json'), JSON.stringify({ kind: 'local-image-export', uploads: [{ source: SOURCE, url: old, postId: 'post' }] }));
    const options = parseArgs(['--all', '--apply']);
    const result = await exportImages(options, { ...f.dependencies, verify: async url => ({ status: url === old ? 'broken' : 'inconclusive' }) });
    assert.equal(result.uploads.length, 2);
    await exportImages(options, f.dependencies);
    assert.deepEqual(f.counters, { downloads: 1, uploads: 1 });
    assert.equal((await f.read('v1.json'))[0].url, NEW);
});
test('missing token and CI execution are rejected before uploads', async t => {
    const f = await fixture(t);
    await assert.rejects(exportImages(parseArgs(['--all', '--apply']), { ...f.dependencies, token: null }), /IMGCHEST_API_TOKEN/);
    process.env.GITHUB_ACTIONS = 'true';
    await assert.rejects(exportImages(parseArgs(['--all', '--apply']), f.dependencies), /local only/);
    assert.equal(f.counters.uploads, 0);
});
test('HTTP 429 leaves original URLs untouched and writes an actionable report', async t => {
    const f = await fixture(t);
    f.dependencies.upload = async () => { const error = new Error('HTTP 429'); error.stopUploads = true; throw error; };
    const report = await exportImages(parseArgs(['--all', '--apply']), f.dependencies);
    assert.equal(report.changes.length, 0);
    assert.match(report.unresolved[0].error, /429/);
    assert.deepEqual(await f.read('v1.json'), f.data);
    await assert.rejects(fs.stat(path.join(f.root, '.image-export.lock')), { code: 'ENOENT' });
});
test('an upload failure reports only its failed batch and leaves later images pending, not falsely failed', async t => {
    const f = await fixture(t);
    const data = [{ name: 'Choices', options: Array.from({ length: 25 }, (_, index) => ({ id: String(index), image: `https://images.example/${index}.jpg` })) }];
    await fs.writeFile(path.join(f.root, 'CYOAs/v1.json'), JSON.stringify(data));
    let downloads = 0;
    const report = await exportImages(parseArgs(['--file', 'v1.json', '--apply']), { ...f.dependencies,
        download: async () => ({ bytes: Buffer.from([255, 216, 255, downloads++]) }),
        upload: async () => { throw new Error('The operation was aborted due to timeout'); }
    });
    assert.equal(downloads, 20);
    assert.equal(report.unresolved.length, 20);
    assert(report.unresolved.every(entry => entry.stage === 'imgchest-upload'));
    assert.equal(report.pending.length, 5);
    assert(report.pending.every(entry => entry.stage === 'not-attempted'));
    assert.equal(require('./export-images').reportSources(report).size, 25);
});
test('large images are uploaded in smaller byte-bounded batches', async t => {
    const f = await fixture(t);
    await fs.writeFile(path.join(f.root, 'CYOAs/v1.json'), JSON.stringify([{ options: Array.from({ length: 4 }, (_, index) => ({ id: String(index), image: `https://images.example/${index}.jpg` })) }]));
    const sizes = [];
    await exportImages(parseArgs(['--file', 'v1.json', '--apply']), { ...f.dependencies,
        download: async source => {
            const bytes = Buffer.alloc(12_000_000, Number(source.match(/\/(\d+)\.jpg$/)[1]));
            bytes.set([255, 216, 255]); return { bytes };
        },
        upload: async images => {
            sizes.push(images.reduce((sum, image) => sum + image.bytes.length, 0));
            return images.map(image => ({ source: image.source, url: NEW, postId: 'post' }));
        }
    });
    assert.deepEqual(sizes, [36_000_000, 12_000_000]);
});
test('unknown upload outcomes require explicit review before resending on a later run', async t => {
    const f = await fixture(t);
    await fs.mkdir(path.join(f.root, 'reports'));
    await fs.writeFile(path.join(f.root, 'reports/image-export-report.json'), JSON.stringify({ kind: 'local-image-export', uploads: [],
        unresolved: [{ source: SOURCE, requiresReview: true, stage: 'imgchest-upload', error: 'Upload timeout' }] }));
    const report = await exportImages(parseArgs(['--all', '--apply']), f.dependencies);
    assert.equal(f.counters.downloads, 0);
    assert.equal(report.unresolved[0].stage, 'previous-upload-review');
    assert.equal(report.unresolved[0].requiresReview, true);
    await exportImages(parseArgs(['--all', '--apply', '--retry-uncertain']), f.dependencies);
    assert.equal(f.counters.uploads, 1);
});
test('a scoped export preserves an ambiguous upload outside the selection', async t => {
    const f = await fixture(t);
    const reportFile = path.join(f.root, 'reports/image-export-report.json');
    await fs.mkdir(path.dirname(reportFile));
    const uncertain = { source: SOURCE, requiresReview: true, stage: 'imgchest-upload', error: 'Upload timeout' };
    await fs.writeFile(reportFile, JSON.stringify({ kind: 'local-image-export', unresolved: [uncertain] }));
    const other = 'https://other.example/image.jpg';
    await fs.writeFile(path.join(f.root, 'CYOAs/other.json'), JSON.stringify([{type: 'headerImage', url: other}]));

    const scoped = await exportImages(parseArgs(['--host', 'other.example', '--apply']), f.dependencies);
    assert.equal(scoped.unresolved.length, 0);
    assert.deepEqual(JSON.parse(await fs.readFile(reportFile, 'utf8')).unresolved, [uncertain]);
    const resume = await exportImages(parseArgs(['--all', '--apply']), f.dependencies);
    assert.equal(resume.unresolved[0].stage, 'previous-upload-review');
    assert.equal(f.counters.uploads, 1);
});
test('an hourly 429 cooldown resumes the same upload batch and applies replacements once', async t => {
    const f = await fixture(t);
    const { createImgChestRequest, uploadBatch } = require('./rehost-images');
    let time = 0;
    let requests = 0;
    const request = createImgChestRequest({ now: () => time, onWait: () => {},
        sleep: async delay => { time += delay; }, request: async (_url, options) => {
            if (!options.method) return { status: 200, ok: true, headers: new Headers(), json: async () => ({ data: { id: 'post', images: [] } }) };
            requests++;
            assert.equal(options.body.getAll('images[]').length, 1);
            if (requests === 1) return { status: 429, headers: new Headers({ 'Retry-After': '3600' }) };
            return { status: 200, ok: true, headers: new Headers(), json: async () => ({ data: {
                id: 'post', images: [{ position: 1, link: NEW }]
            } }) };
        }
    });
    const report = await exportImages(parseArgs(['--all', '--apply']), { ...f.dependencies, upload: uploadBatch, request });
    assert.equal(requests, 2);
    assert(time >= 3601000);
    assert.equal(report.uploads.length, 1);
    assert.equal(report.changes.length, 4);
    assert.equal(report.unresolved.length, 0);
    assert.equal(f.counters.downloads, 1);
    assert.equal((await f.read('v1.json'))[0].url, NEW);
});
test('cancellation during quota waiting preserves the report and releases the exporter lock', async t => {
    const f = await fixture(t);
    const { createImgChestRequest, uploadBatch } = require('./rehost-images');
    const controller = new AbortController();
    let time = 0;
    let requests = 0;
    const request = createImgChestRequest({ now: () => time, signal: controller.signal, onWait: () => {},
        sleep: async delay => { time += delay; if (requests) controller.abort(); },
        request: async (_url, options) => {
            if (!options.method) return { status: 200, ok: true, headers: new Headers(), json: async () => ({ data: { id: 'post', images: [] } }) };
            requests++;
            return { status: 429, headers: new Headers({ 'Retry-After': '3600' }) };
        }
    });
    await assert.rejects(exportImages(parseArgs(['--all', '--apply']), {
        ...f.dependencies, upload: uploadBatch, request, signal: controller.signal
    }), /abort/i);
    assert.equal(requests, 1);
    assert.deepEqual(await f.read('v1.json'), f.data);
    const report = JSON.parse(await fs.readFile(path.join(f.root, 'reports/image-export-report.json'), 'utf8'));
    assert.equal(report.unresolved.length, 1);
    await assert.rejects(fs.stat(path.join(f.root, '.image-export.lock')), { code: 'ENOENT' });
});
test('cancellation during preparation prevents uploads and releases the exporter lock', async t => {
    const f = await fixture(t);
    const controller = new AbortController();
    f.dependencies.download = async () => { controller.abort(); return { bytes: BYTES }; };
    await assert.rejects(exportImages(parseArgs(['--all', '--apply']), { ...f.dependencies, signal: controller.signal }), /abort/i);
    assert.equal(f.counters.uploads, 0);
    assert.deepEqual(await f.read('v1.json'), f.data);
    await assert.rejects(fs.stat(path.join(f.root, '.image-export.lock')), { code: 'ENOENT' });
});
test('output cannot overwrite unrelated JSON or an active exporter report', async t => {
    const f = await fixture(t);
    await fs.writeFile(path.join(f.root, 'package.json'), '{"name":"keep"}');
    await assert.rejects(exportImages(parseArgs(['--all', '--apply', '--output', 'package.json']), f.dependencies), /not a local export report/);
    assert.equal(await fs.readFile(path.join(f.root, 'package.json'), 'utf8'), '{"name":"keep"}');
    await assert.rejects(fs.stat(path.join(f.root, '.image-export.lock')), { code: 'ENOENT' });
    await fs.mkdir(path.join(f.root, '.image-export.lock'));
    await assert.rejects(exportImages(parseArgs(['--all', '--apply']), f.dependencies), /Another local image export/);
    assert.equal(f.counters.uploads, 0);
});

test('preview ignores an active exporter lock and never reads or writes its output', async t => {
    const f = await fixture(t);
    await fs.mkdir(path.join(f.root, '.image-export.lock'));
    const result = await exportImages(parseArgs(['--all', '--output', 'missing/report.json']), f.dependencies);
    assert.equal(result.preview, true);
    await assert.rejects(fs.stat(path.join(f.root, 'missing')), { code: 'ENOENT' });
    assert.ok((await fs.stat(path.join(f.root, '.image-export.lock'))).isDirectory());
});

test('resume cache is read only while holding the exporter lock', async t => {
    const f = await fixture(t);
    const output = path.join(f.root, 'reports/image-export-report.json');
    const originalRead = fs.readFile.bind(fs);
    let reads = 0;
    t.mock.method(fs, 'readFile', async (filename, ...args) => {
        if (filename === output) {
            const owner = JSON.parse(await originalRead(path.join(f.root, '.image-export.lock/owner.json'), 'utf8'));
            assert.equal(owner.pid, process.pid);
            reads++;
            // Simulate a cache completed by the previous lock holder just
            // before this exporter acquired the lock.
            return JSON.stringify({ kind: 'local-image-export', uploads: [{ source: SOURCE, url: NEW, postId: 'post' }] });
        }
        return originalRead(filename, ...args);
    });
    await exportImages(parseArgs(['--all', '--apply']), f.dependencies);
    assert.equal(reads, 1);
    assert.deepEqual(f.counters, { downloads: 0, uploads: 0 });
    assert.equal((await f.read('v1.json'))[0].url, NEW);
    await assert.rejects(fs.stat(path.join(f.root, '.image-export.lock')), { code: 'ENOENT' });
});
