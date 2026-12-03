const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { randomUUID } = require('node:crypto');
const { readLocalEnv } = require('../localEnv');
const { createInterface } = require('node:readline/promises');
const { withCyoaWriteLock } = require('../cyoaWriteLock');
const { readDocuments, commitFiles, imageSlots } = require('../imageMaintenance');
const { replaceImages, uploadBatch, createImgChestRequest, checkoutAssetPath, imageType, MAX_BYTES, parsePostId, downloadImage } = require('./rehost-images');
const { testImageUrl } = require('./test-image-url');
const { createBrowserDownloader } = require('./browser-image-download');
const { reportPath, resolveReportInput, migrateLegacyReports } = require('./report-files');
// Per-checkout settings, independent of report/output choices; .env is Git-ignored.
const ENV_FILE = '.env';
const MAX_BATCH_BYTES = 40_000_000;

const HELP = `Local image export and URL replacement

  npm run images:export -- --report reports/image-check-report.json
  npm run images:export -- --host raregallery.art --host wallpapercrafter.com
  npm run images:export -- --file CYOAs/necromancer.json

The preview prints one unique source URL per line.
Add --apply to upload and update JSON files.
--report accepts checker diagnostics or a previous repair/export report.
--output <path> selects the resumable report (default reports/image-export-report.json).
--local-files <json> maps original URLs to downloaded image file paths.
--exclude-host <domain> skips that host and its subdomains; repeat as needed.
--post <id-or-url> selects and remembers your local chest in Git-ignored .env.
IMGCHEST_POST_ID and IMGCHEST_API_TOKEN may be set in .env or the environment.
Without a setting, reuse a cached chest or create one and remember it in .env.
Existing cdn.imgchest.com images and repository assets are always skipped.
--all explicitly selects all external image URLs. --no-browser disables fallback.
--retry-uncertain explicitly permits resending uploads with unknown outcomes;
check the chest first, since an earlier timed-out upload may already exist.
--apply requires IMGCHEST_API_TOKEN in the environment. Nothing commits or pushes.
`;

function parseArgs(args) {
    const options = { hosts: [], excludeHosts: [], files: [], browser: true };
    for (let index = 0; index < args.length; index++) {
        const flag = args[index];
        if (flag === '--apply') options.apply = true;
        else if (flag === '--all') options.all = true;
        else if (flag === '--no-browser') options.browser = false;
        else if (flag === '--retry-uncertain') options.retryUncertain = true;
        else if (flag === '--help') options.help = true;
        else if (['--host', '--exclude-host', '--file', '--report', '--output', '--local-files', '--post'].includes(flag)) {
            const value = args[++index];
            if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
            if (flag === '--host' || flag === '--exclude-host') {
                if (!/^[a-zA-Z0-9.-]+$/.test(value)) throw new Error(`${flag} requires a hostname, such as raregallery.art`);
                (flag === '--host' ? options.hosts : options.excludeHosts).push(value.toLowerCase().replace(/\.$/, ''));
            } else if (flag === '--file') options.files.push(value);
            else if (flag === '--post') options.post = parsePostId(value);
            else if (flag === '--local-files') options.localFiles = value;
            else options[flag.slice(2)] = value;
        } else throw new Error(`Unknown argument: ${flag}`);
    }
    return options;
}

function canonical(value) { try { return new URL(value).href; } catch { return value; } }
const isUploadedURL = value => /^https:\/\/cdn\.imgchest\.com\/files\/[a-zA-Z0-9_.-]+$/.test(value || '');

function reportSources(report) {
    return new Set([
        ...(report.diagnostics || []).map(item => item.url),
        ...(report.failures || []).map(item => item.url),
        ...(report.unresolved || []).map(item => item.source),
        ...(report.pending || []).map(item => item.source),
        ...(report.uploads || []).map(item => item.source)
    ].filter(Boolean).map(canonical));
}

function selectSources(documents, options, report) {
    const requested = report ? reportSources(report) : null;
    const result = new Map();
    for (const slot of documents.flatMap(imageSlots)) {
        if (options.files.length && !options.files.some(file => path.basename(file) === slot.filename)) continue;
        let url;
        try { url = new URL(slot.url); } catch { continue; }
        if (url.protocol !== 'https:' || url.username || url.password || checkoutAssetPath(url.href)) continue;
        const host = url.hostname.toLowerCase().replace(/\.$/, '');
        if (host === 'cdn.imgchest.com') continue;
        if ((options.excludeHosts || []).some(domain => host === domain || host.endsWith('.' + domain))) continue;
        if (requested && !requested.has(url.href)) continue;
        if (options.hosts.length && !options.hosts.some(host => url.hostname === host || url.hostname.endsWith('.' + host))) continue;
        if (!result.has(url.href)) result.set(url.href, { source: url.href, references: [] });
        result.get(url.href).references.push({ file: slot.file, id: slot.id, label: slot.label });
    }
    return [...result.values()];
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
        const changes = replaceImages(documents, replacements);
        await commitFiles(documents.filter(document => document.changed).map(document => ({
            file: path.join(directory, document.filename), original: document.original,
            body: JSON.stringify(document.data, null, 2) + '\n'
        })));
        return changes;
    });
}

async function exportImages(options, { root = path.resolve(__dirname, '..'), token = process.env.IMGCHEST_API_TOKEN,
    download, upload = uploadBatch, verify = testImageUrl, request, signal, log = console.log } = {}) {
    if (process.env.GITHUB_ACTIONS === 'true') throw new Error('This command is local only. Authenticated image uploads are disabled in GitHub Actions.');
    if (!options.all && !options.hosts.length && !options.files.length && !options.report && !options.localFiles) throw new Error('Select --report, --host, --file, --local-files or --all. Use --help for examples.');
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
        : localFilesPath && !options.all && !options.hosts.length && !options.files.length
            ? { unresolved: [...localFiles.keys()].map(source => ({ source })) } : null;
    if (options.report && !input) throw new Error('Input report not found.');
    const documents = await readDocuments(path.join(root, 'CYOAs'));
    const sources = selectSources(documents, options, input);
    if (!options.apply) {
        for (const url of sources.map(item => item.source).sort()) log(url);
        return { preview: true, sources };
    }
    log(`${sources.length} unique source URL(s) selected. Matching URLs across all CYOAs/versions will be updated.`);
    for (const item of sources) log(`${item.source}\n  ${item.references.map(ref => `${ref.file} / ${ref.id}`).join('\n  ')}`);
    if (!sources.length) return { preview: true, sources };
    if (token === undefined) token = (await readLocalEnv(root)).values.IMGCHEST_API_TOKEN;
    if (!token) throw new Error('Set IMGCHEST_API_TOKEN in your local environment before using --apply. Do not put it in a tracked file.');
    if (!options.output) migrateLegacyReports(root);
    const output = options.output ? path.resolve(root, options.output) : reportPath(root, 'image-export-report.json');
    const destinationFile = path.join(root, ENV_FILE);
    const quotaFile = reportPath(root, 'imgchest-quota.json');
    if (output === destinationFile) throw new Error('--output cannot overwrite the local ImgChest destination setting.');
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
        const completed = [...(previous?.uploads || []), ...(input?.uploads || [])];
        if (previous && previous.kind !== 'local-image-export') throw new Error('--output already exists and is not a local export report. Use --report to read a CI report.');
        await fs.mkdir(path.dirname(output), { recursive: true });
        const destination = await readLocalEnv(root);
        const selectedPost = options.post || process.env.IMGCHEST_POST_ID || destination.values.IMGCHEST_POST_ID
            || previous?.postId || input?.postId || completed.findLast(entry => entry.postId)?.postId;
        const reviewEntries = new Map([
            ...(previous?.pending || []), ...(input?.pending || []),
            ...(previous?.unresolved || []), ...(input?.unresolved || [])
        ]
            .filter(entry => entry.source && entry.requiresReview)
            .map(entry => [canonical(entry.source), entry]));
        const report = { kind: 'local-image-export', schemaVersion: 1, postId: selectedPost ? parsePostId(selectedPost) : null,
            uploads: [...(previous?.uploads || [])], unresolved: [], pending: [], changes: [] };
        const saveDestination = async postId => {
            if (!postId) return;
            postId = parsePostId(postId);
            const current = await readLocalEnv(root);
            if (current.values.IMGCHEST_POST_ID === postId) return;
            const temporary = destinationFile + '.' + randomUUID() + '.tmp';
            try {
                // Node's .env parser uses the last assignment. Append rather than
                // rewriting existing lines, preserving comments and multiline secrets.
                const body = current.raw + (current.raw && !current.raw.endsWith('\n') ? '\n' : '') + `IMGCHEST_POST_ID=${postId}\n`;
                await fs.writeFile(temporary, body, { flag: 'wx', mode: 0o600 });
                await fs.rename(temporary, destinationFile);
            } finally { await fs.rm(temporary, { force: true }); }
        };
        await saveDestination(report.postId);
        save = () => saveJson(output, {
            ...report,
            unresolved: [...reviewEntries.values(), ...report.unresolved.filter(entry => !entry.requiresReview)]
        });
        request ||= createImgChestRequest({ signal, onWait: log,
            loadState: () => readReport(quotaFile), saveState: state => saveJson(quotaFile, state) });
        const replacements = new Map();
        const digests = new Map();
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
        const fail = (item, error, stage) => {
            const entry = { ...item, stage, requiresReview: Boolean(error.uploadUncertain), references: sources.find(source => source.source === item.source)?.references || [], error: error.message };
            report.unresolved.push(entry);
            if (entry.requiresReview) reviewEntries.set(item.source, entry);
            log(`UNRESOLVED [${stage}] ${item.source}: ${error.message}`);
        };
        const markPending = index => {
            report.pending.push(...sources.slice(index).map(item => ({
                ...item,
                stage: 'not-attempted',
                reason: 'A previous ImgChest upload failed; these sources were not processed.',
                ...(reviewEntries.has(item.source) ? { requiresReview: true } : {})
            })));
        };
        async function flush() {
            signal?.throwIfAborted();
            if (!batch.length) return;
            const current = batch; batch = [];
            let uploaded;
            log(`Uploading ${current.length} unique image(s). The API limiter will wait for available quota and report any cooldowns.`);
            try { uploaded = await upload(current, token, request, { postId: report.postId }); }
            catch (error) { current.forEach(item => fail({ source: item.source }, error, 'imgchest-upload')); stopped = error; await save(); return; }
            report.postId = uploaded[0]?.postId || report.postId;
            for (const item of uploaded) {
                const digest = current.find(image => image.source === item.source).digest;
                report.uploads.push({ ...item, digest });
                digests.set(digest, item.url);
            }
            // Save before verification/applying, so interrupted runs can reuse uploads.
            await save();
            await saveDestination(report.postId);
            for (const item of uploaded) {
                try {
                    log(`Checking replacement: ${item.url}`);
                    if (await verificationStatus(item.url) !== 'working') throw new Error('ImgChest URL did not pass both browser-origin checks.');
                    replacements.set(item.source, item.url);
                } catch (error) { fail({ source: item.source }, error, 'replacement-verification'); }
            }
        }
        await save();
        for (const [index, item] of sources.entries()) {
            signal?.throwIfAborted();
            if (stopped) {
                markPending(index);
                break;
            }
            let stage = 'cached-verification';
            try {
                const cached = completed.findLast(entry => canonical(entry.source) === item.source && isUploadedURL(entry.url));
                if (cached && await verificationStatus(cached.url) !== 'broken') {
                    // Persist input-report uploads even when verification is
                    // inconclusive, so future runs never duplicate them.
                    if (!report.uploads.some(entry => entry.source === item.source && entry.url === cached.url)) report.uploads.push(cached);
                    await save();
                    if (await verificationStatus(cached.url) !== 'working') throw new Error('Cached ImgChest verification is inconclusive; upload retained for a later verification attempt.');
                    log(`Reusing completed upload: ${item.source} -> ${cached.url}`);
                    replacements.set(item.source, cached.url);
                    if (cached.digest) digests.set(cached.digest, cached.url);
                    continue;
                }
                if (stopped) throw stopped;
                if (reviewEntries.has(item.source) && !options.retryUncertain) {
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
                if (!digests.has(digest)) {
                    const sameBytes = completed.findLast(entry => entry.digest === digest && isUploadedURL(entry.url));
                    if (sameBytes && await verificationStatus(sameBytes.url) !== 'broken') digests.set(digest, sameBytes.url);
                }
                if (digests.has(digest)) {
                    const url = digests.get(digest);
                    report.uploads.push({ source: item.source, url, digest }); await save();
                    if (await verificationStatus(url) !== 'working') throw new Error('ImgChest URL did not pass both browser-origin checks.');
                    replacements.set(item.source, url); continue;
                }
                if (stopped) throw stopped;
                batch.push({ source: item.source, digest, ...image });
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
        for (const source of replacements.keys()) reviewEntries.delete(source);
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
