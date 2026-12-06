const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { randomUUID } = require('node:crypto');
const { parseEnv } = require('node:util');
const { readLocalEnv } = require('../localEnv');
const { createInterface } = require('node:readline/promises');
const { withCyoaWriteLock } = require('../cyoaWriteLock');
const { readDocuments, commitFiles, imageSlots } = require('../imageMaintenance');
const { replaceImages, uploadBatch, readImgChestPost, createImgChestRequest, checkoutAssetPath, imageType, MAX_BYTES, parsePostId, downloadImage } = require('./rehost-images');
const { testImageUrl } = require('./test-image-url');
const { createBrowserDownloader } = require('./browser-image-download');
const { reportPath, resolveReportInput, migrateLegacyReports } = require('./report-files');
const MAX_BATCH_BYTES = 40_000_000;

const HELP = `Local image export and URL replacement

  npm run images:export -- --report reports/image-check-report.json
  npm run images:export -- --host raregallery.art --host wallpapercrafter.com
  npm run images:export -- --series necromancer.json

The preview prints one unique source URL per line.
Add --apply to upload and update JSON files.
--report accepts checker diagnostics or a previous repair/export report.
--output <path> selects the resumable report (default reports/image-export-report.json).
--local-files <json> maps original URLs to downloaded image file paths.
--exclude-host <domain> skips that host and its subdomains; repeat as needed.
--list-series prints the keys to use in IMGCHEST_POST_IDS.
--series <key> selects all versions of that CYOA; repeat as needed.
--apply creates a separate hidden ImgChest album for a series with no album
or a saved album that returns 404. New IDs are saved in .env as IMGCHEST_POST_IDS.
Set IMGCHEST_API_TOKEN in .env or the environment before using --apply.
Existing cdn.imgchest.com images and repository assets are always skipped.
--all explicitly selects all external image URLs. --no-browser disables fallback.
--retry-uncertain explicitly permits resending uploads with unknown outcomes;
check the chest first, since an earlier timed-out upload may already exist.
Nothing commits or pushes.
`;

function parseArgs(args) {
    const options = { hosts: [], excludeHosts: [], files: [], series: [], browser: true };
    for (let index = 0; index < args.length; index++) {
        const flag = args[index];
        if (flag === '--apply') options.apply = true;
        else if (flag === '--all') options.all = true;
        else if (flag === '--no-browser') options.browser = false;
        else if (flag === '--retry-uncertain') options.retryUncertain = true;
        else if (flag === '--help') options.help = true;
        else if (flag === '--list-series') options.listSeries = true;
        else if (flag === '--post') throw new Error('Set a separate album for each series in IMGCHEST_POST_IDS instead of using --post.');
        else if (['--host', '--exclude-host', '--file', '--series', '--report', '--output', '--local-files'].includes(flag)) {
            const value = args[++index];
            if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
            if (flag === '--host' || flag === '--exclude-host') {
                if (!/^[a-zA-Z0-9.-]+$/.test(value)) throw new Error(`${flag} requires a hostname, such as raregallery.art`);
                (flag === '--host' ? options.hosts : options.excludeHosts).push(value.toLowerCase().replace(/\.$/, ''));
            } else if (flag === '--file') options.files.push(value);
            else if (flag === '--series') options.series.push(value);
            else if (flag === '--local-files') options.localFiles = value;
            else options[flag.slice(2)] = value;
        } else throw new Error(`Unknown argument: ${flag}`);
    }
    return options;
}

function canonical(value) { try { return new URL(value).href; } catch { return value; } }
const isUploadedURL = value => /^https:\/\/cdn\.imgchest\.com\/files\/[a-zA-Z0-9_.-]+$/.test(value || '');
const sourceKey = (seriesId, source) => JSON.stringify([seriesId, canonical(source)]);
const uploadKey = item => JSON.stringify([item.seriesId || '', item.postId || '', canonical(item.source)]);

function reportEntries(report) {
    return [
        ...(report.diagnostics || []), ...(report.failures || []),
        ...(report.unresolved || []), ...(report.pending || []), ...(report.uploads || [])
    ].filter(item => item.source || item.url);
}

function reportSources(report) {
    return new Set(reportEntries(report).map(item => canonical(item.source || item.url)));
}

function selectSources(documents, options, report) {
    const requested = report && new Set(reportEntries(report).map(item => sourceKey(item.seriesId || '', item.source || item.url)));
    const result = new Map();
    for (const slot of documents.flatMap(imageSlots)) {
        const seriesId = slot.document.seriesId || slot.filename;
        if (options.series?.length && !options.series.includes(seriesId)) continue;
        if (options.files.length && !options.files.some(file => path.basename(file) === slot.filename)) continue;
        let url;
        try { url = new URL(slot.url); } catch { continue; }
        if (url.protocol !== 'https:' || url.username || url.password || checkoutAssetPath(url.href)) continue;
        const host = url.hostname.toLowerCase().replace(/\.$/, '');
        if (host === 'cdn.imgchest.com') continue;
        if ((options.excludeHosts || []).some(domain => host === domain || host.endsWith('.' + domain))) continue;
        const key = sourceKey(seriesId, url.href);
        if (requested && !requested.has(key) && !requested.has(sourceKey('', url.href))) continue;
        if (options.hosts.length && !options.hosts.some(host => url.hostname === host || url.hostname.endsWith('.' + host))) continue;
        if (!result.has(key)) result.set(key, { seriesId, source: url.href, references: [] });
        result.get(key).references.push({ file: slot.file, id: slot.id, label: slot.label });
    }
    return [...result.values()];
}

function parseDestinations(value) {
    let mapping;
    try { mapping = JSON.parse(value || '{}'); } catch {
        throw new Error('IMGCHEST_POST_IDS must be a JSON object mapping CYOA series to existing ImgChest posts.');
    }
    if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) {
        throw new Error('IMGCHEST_POST_IDS must be a JSON object mapping CYOA series to existing ImgChest posts.');
    }
    return mapping;
}

function destinationPosts(local) {
    const mapping = { ...parseDestinations(process.env.IMGCHEST_POST_IDS), ...parseDestinations(local) };
    const posts = new Map();
    const used = new Map();
    for (const [seriesId, value] of Object.entries(mapping)) {
        let postId;
        try {
            if (typeof value !== 'string') throw new Error();
            postId = parsePostId(value.trim());
        } catch {
            throw new Error(`IMGCHEST_POST_IDS has an invalid post ID or URL for ${seriesId}.`);
        }
        if (used.has(postId)) throw new Error(`Use distinct ImgChest posts for ${used.get(postId)} and ${seriesId} in IMGCHEST_POST_IDS.`);
        posts.set(seriesId, postId);
        used.set(postId, seriesId);
    }
    return posts;
}

async function persistPost(root, seriesId, postId, previousPostId) {
    const filename = path.join(root, '.env');
    const current = readLocalEnv(root);
    const mapping = parseDestinations(current.values.IMGCHEST_POST_IDS);
    const configured = destinationPosts(current.values.IMGCHEST_POST_IDS).get(seriesId);
    if (configured === postId) return;
    if (configured !== previousPostId) throw new Error(`The ImgChest destination for ${seriesId} changed during export. The created album ID is in the export report.`);
    const updated = JSON.stringify({ ...mapping, [seriesId]: postId }).replace(/'/g, '\\u0027');
    const assignment = `IMGCHEST_POST_IDS='${updated}'`;
    const line = /^IMGCHEST_POST_IDS='[^'\r\n]*'(?=\r?$)/gm;
    const appended = current.raw + (current.raw && !current.raw.endsWith('\n') ? '\n' : '') + assignment + '\n';
    let body = [...current.raw.matchAll(line)].length === 1 ? current.raw.replace(line, () => assignment) : appended;
    const preservesSettings = candidate => {
        const values = parseEnv(candidate);
        const expected = { ...current.values, IMGCHEST_POST_IDS: updated };
        return Object.keys(values).length === Object.keys(expected).length
            && Object.entries(expected).every(([key, value]) => values[key] === value);
    };
    if (!preservesSettings(body)) body = appended;
    if (!preservesSettings(body)) throw new Error('Cannot safely update IMGCHEST_POST_IDS in .env. The created album ID is in the export report.');
    const temporary = filename + '.' + randomUUID() + '.tmp';
    try {
        await fs.writeFile(temporary, body, { flag: 'wx', mode: 0o600 });
        if (readLocalEnv(root).raw !== current.raw) throw new Error('.env changed during export. The created album ID is in the export report.');
        await fs.rename(temporary, filename);
    } finally { await fs.rm(temporary, { force: true }); }
}

async function readReport(filename) {
    try { return JSON.parse(await fs.readFile(filename, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function saveJson(filename, value) {
    await fs.mkdir(path.dirname(filename), { recursive: true });
    const temporary = filename + '.' + randomUUID() + '.tmp';
    try {
        await fs.writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        await fs.rename(temporary, filename);
    } finally { await fs.rm(temporary, { force: true }); }
}

async function applyReplacements(root, replacements) {
    const directory = path.join(root, 'CYOAs');
    return withCyoaWriteLock(directory, async () => {
        // Re-read now: never save stale gameplay data collected before downloads.
        const documents = await readDocuments(directory);
        const changes = documents.flatMap(document => {
            const seriesReplacements = replacements.get(document.seriesId);
            return seriesReplacements ? replaceImages([document], seriesReplacements) : [];
        });
        await commitFiles(documents.filter(document => document.changed).map(document => ({
            file: path.join(directory, document.filename), original: document.original,
            body: JSON.stringify(document.data, null, 2) + '\n'
        })));
        return changes;
    });
}

async function exportImages(options, { root = path.resolve(__dirname, '..'), token = process.env.IMGCHEST_API_TOKEN,
    download, upload = uploadBatch, readPost = readImgChestPost, verify = testImageUrl, request, signal, log = console.log } = {}) {
    if (process.env.GITHUB_ACTIONS === 'true') throw new Error('This command is local only. Authenticated image uploads are disabled in GitHub Actions.');
    const documents = await readDocuments(path.join(root, 'CYOAs'));
    const seriesIds = new Set(documents.map(document => document.seriesId));
    if (options.listSeries) {
        if (options.apply) throw new Error('--list-series cannot be used with --apply.');
        for (const seriesId of [...seriesIds].sort()) log(seriesId);
        return { preview: true };
    }
    const selectedSeries = options.series || [];
    const unknown = selectedSeries.filter(seriesId => !seriesIds.has(seriesId));
    if (unknown.length) throw new Error(`Unknown CYOA series: ${unknown.join(', ')}. Use --list-series to see the keys.`);
    const hasSelection = options.all || options.hosts.length || options.files.length || selectedSeries.length;
    if (!hasSelection && !options.report && !options.localFiles) throw new Error('Select --report, --host, --file, --series, --local-files or --all. Use --help for examples.');
    const localFilesPath = options.localFiles && resolveReportInput(root, options.localFiles);
    const localFiles = new Map();
    if (localFilesPath) {
        const supplied = await readReport(localFilesPath);
        if (!supplied || Array.isArray(supplied) || typeof supplied !== 'object') throw new Error('--local-files needs a JSON object mapping source URLs to image file paths.');
        for (const [url, filename] of Object.entries(supplied)) {
            if (typeof filename !== 'string' || !filename.trim()) throw new Error('Each local image path must be a nonempty string.');
            localFiles.set(canonical(url), path.resolve(path.dirname(localFilesPath), filename));
        }
    }
    const input = options.report ? await readReport(resolveReportInput(root, options.report))
        : localFilesPath && !hasSelection
            ? { unresolved: [...localFiles.keys()].map(source => ({ source })) } : null;
    if (options.report && !input) throw new Error('Input report not found.');
    const sources = selectSources(documents, options, input);
    if (!options.apply) {
        for (const url of [...new Set(sources.map(item => item.source))].sort()) log(url);
        return { preview: true, sources };
    }
    if (!sources.length) return { preview: true, sources };
    const { values } = readLocalEnv(root);
    if (token === undefined) token = values.IMGCHEST_API_TOKEN;
    if (!token) throw new Error('Set IMGCHEST_API_TOKEN in your local environment before using --apply. Do not put it in a tracked file.');
    const activeSeries = [...new Set(sources.map(item => item.seriesId))];
    sources.sort((left, right) => left.seriesId.localeCompare(right.seriesId));
    log(`${sources.length} source URL selection(s) across ${activeSeries.length} CYOA series. Matching URLs in each selected series will be updated across versions.`);
    for (const item of sources) log(`${item.source}\n  ${item.references.map(ref => `${ref.file} / ${ref.id}`).join('\n  ')}`);
    if (!options.output) migrateLegacyReports(root);
    const output = options.output ? path.resolve(root, options.output) : reportPath(root, 'image-export-report.json');
    const quotaFile = reportPath(root, 'imgchest-quota.json');
    if (output === path.join(root, '.env')) throw new Error('--output cannot overwrite the local ImgChest destination setting.');
    if (output === quotaFile) throw new Error('--output cannot overwrite the ImgChest quota state.');
    if (output.startsWith(path.join(root, 'CYOAs') + path.sep)) throw new Error('--output must be outside CYOAs.');
    // Separate from the short CYOA write lock: the editor may keep working while
    // the download/browser session runs, but two local exporters cannot overlap.
    const lock = path.join(root, '.image-export.lock');
    try { await fs.mkdir(lock); }
    catch (error) { if (error.code !== 'EEXIST') throw error; throw new Error('Another local image export is running. If it crashed, stop all exporters before removing .image-export.lock.'); }
    let save;
    try {
        await fs.writeFile(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid }));
        const previous = await readReport(output);
        if (previous && previous.kind !== 'local-image-export') throw new Error('--output already exists and is not a local export report. Use --report to read a CI report.');
        const configuredPosts = destinationPosts(readLocalEnv(root).values.IMGCHEST_POST_IDS);
        const itemsBySeries = Map.groupBy(sources, item => item.seriesId);
        const titles = new Map(documents.map(document => [document.seriesId, document.data.find(entry => entry.type === 'title')?.text || document.seriesId]));
        for (const item of sources) item.postId = configuredPosts.get(item.seriesId);
        const completed = [...(input?.uploads || []), ...(previous?.uploads || [])];
        await fs.mkdir(path.dirname(output), { recursive: true });
        const reviewEntries = new Map([
            ...(previous?.pending || []), ...(input?.pending || []),
            ...(previous?.unresolved || []), ...(input?.unresolved || [])
        ]
            .filter(entry => entry.source && entry.requiresReview)
            .map(entry => [uploadKey(entry), entry]));
        const report = { kind: 'local-image-export', schemaVersion: 2,
            postIds: Object.fromEntries(activeSeries.map(seriesId => [seriesId, configuredPosts.get(seriesId)])),
            createdPosts: { ...previous?.createdPosts },
            uploads: [...(previous?.uploads || [])], unresolved: [], pending: [], changes: [] };
        save = () => saveJson(output, {
            ...report,
            unresolved: [...reviewEntries.values(), ...report.unresolved.filter(entry => !entry.requiresReview)]
        });
        request ||= createImgChestRequest({ signal, onWait: log,
            loadState: () => readReport(quotaFile), saveState: state => saveJson(quotaFile, state) });
        const replacements = new Map();
        const digests = new Map();
        const reviewKeys = item => [uploadKey(item), uploadKey({ ...item, seriesId: '' }), uploadKey({ source: item.source })];
        const requiresReview = item => reviewKeys(item).some(key => reviewEntries.has(key));
        const sameAlbum = (entry, item) => item.postId && entry.postId === item.postId && (!entry.seriesId || entry.seriesId === item.seriesId);
        const digestKey = (item, digest) => JSON.stringify([item.postId, digest]);
        const replace = (item, url) => {
            if (!replacements.has(item.seriesId)) replacements.set(item.seriesId, new Map());
            replacements.get(item.seriesId).set(item.source, url);
        };
        const checked = new Map();
        const verificationStatus = async url => {
            if (!checked.has(url)) {
                try { checked.set(url, (await verify(url)).status); }
                catch { checked.set(url, 'inconclusive'); }
            }
            return checked.get(url);
        };
        let stopped;
        let batch = [];
        const setPost = (seriesId, postId) => {
            report.postIds[seriesId] = postId;
            for (const item of itemsBySeries.get(seriesId)) item.postId = postId;
        };
        const fail = (item, error, stage) => {
            const entry = { seriesId: item.seriesId, postId: item.postId, source: item.source,
                stage, requiresReview: Boolean(error.uploadUncertain), references: item.references, error: error.message };
            if (error.albumCreationUncertain) entry.albumCreationUncertain = true;
            report.unresolved.push(entry);
            if (entry.requiresReview && !requiresReview(item)) reviewEntries.set(uploadKey(item), entry);
            log(`UNRESOLVED [${stage}] ${item.source}: ${error.message}`);
        };
        const markPending = index => {
            report.pending.push(...sources.slice(index).map(item => ({
                ...item,
                stage: 'not-attempted',
                reason: 'A previous ImgChest upload failed; these sources were not processed.',
                ...(requiresReview(item) ? { requiresReview: true } : {})
            })));
        };
        async function preparePost(item) {
            const { seriesId, postId } = item;
            const recorded = Object.hasOwn(report.createdPosts, seriesId) ? report.createdPosts[seriesId] : undefined;
            const candidate = recorded && recorded.previousPostId === (postId ?? null)
                ? parsePostId(recorded.postId) : postId;
            if (candidate) {
                const found = await readPost(candidate, token, request).then(() => true, error => {
                    if (!error.postNotFound) throw error;
                    return false;
                });
                if (found) {
                    if (candidate !== postId) {
                        await persistPost(root, seriesId, candidate, postId);
                        setPost(seriesId, candidate);
                    }
                    return;
                }
                log(`ImgChest album for ${seriesId} was not found. The first upload batch will create a replacement.`);
                setPost(seriesId, undefined);
            }
            const ambiguous = [...reviewEntries.values()].some(entry => entry.seriesId === seriesId && entry.albumCreationUncertain);
            if (ambiguous && !options.retryUncertain) {
                throw new Error(`An earlier attempt to create an album for ${seriesId} may have succeeded. Check ImgChest and configure its ID, or use --retry-uncertain to retry creation.`);
            }
        }
        async function flush() {
            signal?.throwIfAborted();
            if (!batch.length) return;
            const current = batch; batch = [];
            const { seriesId, postId } = current[0];
            let uploaded;
            log(`Uploading ${current.length} unique image(s). The API limiter will wait for available quota and report any cooldowns.`);
            try { uploaded = await upload(current, token, request, { postId, title: titles.get(seriesId) }); }
            catch (error) {
                if (!postId && error.uploadUncertain) error.albumCreationUncertain = true;
                current.forEach(item => fail(item, error, 'imgchest-upload'));
                stopped = error;
                await save();
                return;
            }
            const destination = postId || parsePostId(uploaded[0]?.postId);
            if (!postId) {
                const previousPostId = configuredPosts.get(seriesId);
                report.createdPosts[seriesId] = { postId: destination, previousPostId: previousPostId ?? null };
                setPost(seriesId, destination);
                for (const image of current) image.postId = destination;
                for (const [key, entry] of reviewEntries) {
                    if (entry.seriesId === seriesId && entry.albumCreationUncertain) reviewEntries.delete(key);
                }
            }
            for (const item of uploaded) {
                const { seriesId, postId, digest } = current.find(image => image.source === item.source);
                report.uploads.push({ ...item, seriesId, postId, digest });
                digests.set(digestKey({ postId }, digest), item.url);
            }
            // Save before verification/applying, so interrupted runs can reuse uploads.
            await save();
            if (!postId) {
                try { await persistPost(root, seriesId, destination, configuredPosts.get(seriesId)); }
                catch (error) {
                    current.forEach(item => fail(item, error, 'album-settings'));
                    stopped = error;
                    return;
                }
                log(`Saved the new ImgChest album for ${seriesId} in .env.`);
            }
            for (const item of uploaded) {
                const source = current.find(image => image.source === item.source);
                try {
                    log(`Checking replacement: ${item.url}`);
                    if (await verificationStatus(item.url) !== 'working') throw new Error('ImgChest URL did not pass both browser-origin checks.');
                    replace(source, item.url);
                } catch (error) { fail(source, error, 'replacement-verification'); }
            }
        }
        await save();
        let activeSeriesId;
        for (const [index, item] of sources.entries()) {
            signal?.throwIfAborted();
            if (batch.length && activeSeriesId !== item.seriesId) await flush();
            if (stopped) {
                markPending(index);
                break;
            }
            if (activeSeriesId !== item.seriesId) {
                activeSeriesId = item.seriesId;
                try { await preparePost(item); }
                catch (error) {
                    fail(item, error, 'imgchest-album');
                    markPending(index + 1);
                    break;
                }
            }
            let stage = 'cached-verification';
            try {
                const cached = completed.findLast(entry => sameAlbum(entry, item) && canonical(entry.source) === item.source && isUploadedURL(entry.url));
                if (cached && await verificationStatus(cached.url) !== 'broken') {
                    // Persist input-report uploads even when verification is
                    // inconclusive, so future runs never duplicate them.
                    if (!report.uploads.some(entry => sameAlbum(entry, item) && entry.source === item.source && entry.url === cached.url)) {
                        report.uploads.push({ ...cached, seriesId: item.seriesId });
                    }
                    await save();
                    if (await verificationStatus(cached.url) !== 'working') throw new Error('Cached ImgChest verification is inconclusive; upload retained for a later verification attempt.');
                    log(`Reusing completed upload: ${item.source} -> ${cached.url}`);
                    replace(item, cached.url);
                    if (cached.digest) digests.set(digestKey(item, cached.digest), cached.url);
                    continue;
                }
                if (stopped) throw stopped;
                if (requiresReview(item) && !options.retryUncertain) {
                    stage = 'previous-upload-review';
                    const error = new Error('An earlier ImgChest upload may have succeeded before its response failed. Check the destination chest; use --retry-uncertain only if you accept resending it.');
                    error.uploadUncertain = true;
                    throw error;
                }
                stage = 'source-download';
                log(`Downloading: ${item.source}`);
                let image;
                if (localFiles.has(item.source)) {
                    const filename = localFiles.get(item.source);
                    const stat = await fs.stat(filename);
                    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('Local image must be a regular file up to 20 MB.');
                    image = { bytes: await fs.readFile(filename) };
                } else image = await download(item.source);
                if (image.bytes.length > MAX_BYTES) throw new Error('Image exceeds 20 MB');
                image.type = imageType(image.bytes);
                stage = 'upload-preparation';
                if (batch.length && batch.reduce((sum, image) => sum + image.bytes.length, 0) + image.bytes.length > MAX_BATCH_BYTES) await flush();
                const digest = createHash('sha256').update(image.bytes).digest('hex');
                if (batch.some(pending => pending.digest === digest)) await flush();
                if (stopped) throw stopped;
                const key = digestKey(item, digest);
                if (!digests.has(key)) {
                    const sameBytes = completed.findLast(entry => sameAlbum(entry, item) && entry.digest === digest && isUploadedURL(entry.url));
                    if (sameBytes && await verificationStatus(sameBytes.url) !== 'broken') digests.set(key, sameBytes.url);
                }
                if (digests.has(key)) {
                    const url = digests.get(key);
                    report.uploads.push({ seriesId: item.seriesId, postId: item.postId, source: item.source, url, digest });
                    await save();
                    if (await verificationStatus(url) !== 'working') throw new Error('ImgChest URL did not pass both browser-origin checks.');
                    replace(item, url); continue;
                }
                batch.push({ ...item, digest, ...image });
                if (batch.length === 20) await flush();
            } catch (error) {
                if (stopped) {
                    markPending(index);
                    break;
                }
                fail(item, error, stage); await save();
            }
        }
        await flush();
        signal?.throwIfAborted();
        report.changes = await applyReplacements(root, replacements);
        for (const item of sources) {
            if (replacements.get(item.seriesId)?.has(item.source)) {
                for (const key of reviewKeys(item)) reviewEntries.delete(key);
            }
        }
        await save();
        log(`Updated ${report.changes.length} image reference(s); ${report.unresolved.length} unresolved; ${report.pending.length} not attempted. Report: ${output}`);
        return report;
    } finally { try { if (save) await save(); } finally { await fs.rm(lock, { recursive: true, force: true }); } }
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    if (options.help || process.argv.length === 2) return console.log(HELP);
    let terminal;
    const controller = new AbortController();
    const downloader = createBrowserDownloader({ prompt: options.browser && process.stdin.isTTY ? async message => {
        if (!terminal) {
            terminal = createInterface({ input: process.stdin, output: process.stdout });
            terminal.on('SIGINT', () => void interrupt());
        }
        await terminal.question(message + '\n', { signal: controller.signal });
    } : null, direct: value => downloadImage(value, { signal: controller.signal }) });
    const root = path.resolve(__dirname, '..');
    const close = async () => { terminal?.close(); await downloader.close(); };
    let stopping = false;
    const interrupt = async () => {
        if (stopping) return;
        stopping = true;
        controller.abort();
        process.exitCode = 130;
        // Let exportImages record interrupted uploads and release its own lock.
        await close();
    };
    process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt);
    try {
        const result = await exportImages(options, { download: downloader.download, signal: controller.signal });
        if ((result.unresolved?.length || result.pending?.length) && process.exitCode !== 130) process.exitCode = 1;
    } finally { process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt); await close(); }
}

if (require.main === module) main().catch(error => { console.error(error.message); if (process.exitCode !== 130) process.exitCode = 1; });
module.exports = { parseArgs, selectSources, reportSources, applyReplacements, exportImages };
