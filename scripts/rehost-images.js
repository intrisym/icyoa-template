// Shared local image-export helpers. Authenticated CI rehosting has been removed.
const dns = require('node:dns/promises');
const net = require('node:net');
const https = require('node:https');
const { randomUUID } = require('node:crypto');
const { imageSlots } = require('../imageMaintenance');
const { productionURL } = require('../imageVerification');

const ENVIRONMENT = 'image-rehosting';
const OWNER = 'intrisym';
// Use decimal MB conservatively so files fit a 20 MB limit under either unit convention.
const MAX_BYTES = 20_000_000;
// https://imgchest.com/docs/api/1.0/general/rate-limits
// Standard accounts: 60 requests/minute, 20 files/request, 20 MB/file.
const REQUEST_INTERVAL_MS = 61000;
const RATE_WINDOW_MS = 61000;
const MAX_REQUESTS = 60;
const BATCH_SIZE = 20;

function rateLimitError(message) {
    const error = new Error(message);
    error.stopUploads = true;
    return error;
}

function createImgChestRequest({ request = fetch, now = () => performance.now(), wallNow = Date.now,
    timeoutSignal = milliseconds => AbortSignal.timeout(milliseconds), signal, onWait = console.log,
    maxRateLimitRetries = 5, loadState, saveState,
    sleep = (milliseconds, abortSignal) => require('node:timers/promises').setTimeout(milliseconds, undefined, { signal: abortSignal }) } = {}) {
    let nextRequest = now() + REQUEST_INTERVAL_MS;
    let blockedUntil = 0;
    let limit = MAX_REQUESTS;
    let starts = [];
    let queue = Promise.resolve();
    let stopped;
    let initialized = false;
    const persist = async () => {
        if (saveState) await saveState({ schemaVersion: 1, nextAllowedAt: wallNow() + Math.max(0, Math.max(nextRequest, blockedUntil) - now()) });
    };
    const header = (response, name) => response.headers?.get(name);
    const cooldown = (response, fallback) => {
        const delays = [];
        const retryAfter = header(response, 'retry-after');
        const serverDate = Date.parse(header(response, 'date'));
        const clock = Number.isFinite(serverDate) ? serverDate : wallNow();
        if (retryAfter != null && retryAfter.trim()) {
            const value = retryAfter.trim();
            const delay = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - clock;
            if (Number.isFinite(delay)) delays.push(Math.max(0, delay));
        }
        // Not promised by ImgChest's docs, but honor a reset header if supplied.
        const reset = header(response, 'x-ratelimit-reset');
        if (reset != null && /^\d+(?:\.\d+)?$/.test(reset.trim())) {
            const timestamp = Number(reset) * 1000;
            if (Number.isFinite(timestamp) && timestamp >= clock) delays.push(timestamp - clock);
        }
        return (delays.length ? Math.max(...delays) : fallback) + 1000;
    };
    const send = async (url, options) => {
        const callerSignal = options.signal && signal ? AbortSignal.any([options.signal, signal]) : options.signal || signal;
        const isRead = !options.method || options.method.toUpperCase() === 'GET';
        let readRetries = 0;
        if (!initialized) {
            const state = await loadState?.();
            if (state) {
                if (state.schemaVersion !== 1 || !Number.isFinite(state.nextAllowedAt) || state.nextAllowedAt < 0) throw new Error('Invalid saved ImgChest quota state; inspect reports/imgchest-quota.json before continuing.');
                blockedUntil = now() + Math.max(0, state.nextAllowedAt - wallNow());
            }
            initialized = true;
        }
        for (let retry = 0; ;) {
            if (stopped) throw rateLimitError(stopped);
            callerSignal?.throwIfAborted();
            starts = starts.filter(time => now() - time < RATE_WINDOW_MS);
            const deadline = Math.max(nextRequest, blockedUntil,
                starts.length >= limit ? starts[starts.length - limit] + RATE_WINDOW_MS : 0);
            while (deadline > now()) {
                const delay = Math.min(30000, deadline - now());
                // Short waits keep cancellation responsive; long cooldowns show progress.
                if (deadline - now() >= 2000) onWait(`ImgChest quota: waiting ${Math.ceil((deadline - now()) / 1000)} seconds before the next API request. Ctrl+C stops safely; keep the export cache to resume.`);
                await sleep(delay, callerSignal);
                callerSignal?.throwIfAborted();
            }
            starts = starts.filter(time => now() - time < RATE_WINDOW_MS);
            starts.push(now());
            nextRequest = now() + Math.max(REQUEST_INTERVAL_MS, Math.ceil(RATE_WINDOW_MS / limit));
            await persist();
            // Start the network timeout after quota waiting, not before it.
            const timeout = timeoutSignal(options.method === 'POST' ? 300000 : 60000);
            let response;
            try { response = await request(url, { ...options, signal: callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout }); }
            catch (error) {
                error.requestSent = true;
                if (callerSignal?.aborted) throw error;
                if (isRead && readRetries < 2 && (/timeout|timed out|socket|reset/i.test(error.message) || ['ETIMEDOUT', 'ECONNRESET'].includes(error.cause?.code))) {
                    onWait(`Retrying read-only ImgChest lookup after a temporary network failure (${++readRetries}/2); uploads are not repeated.`);
                    continue;
                }
                throw error;
            }
            const advertisedLimit = header(response, 'x-ratelimit-limit');
            if (/^\d+$/.test(advertisedLimit || '') && Number(advertisedLimit) > 0) {
                limit = Math.min(MAX_REQUESTS, Number(advertisedLimit));
                nextRequest = Math.max(nextRequest, now() + Math.ceil(RATE_WINDOW_MS / limit));
            }
            const remaining = header(response, 'x-ratelimit-remaining');
            if (remaining != null && /^0+$/.test(remaining.trim())) {
                blockedUntil = Math.max(blockedUntil, now() + cooldown(response, RATE_WINDOW_MS));
            }
            if (isRead && response.status >= 500 && readRetries < 2) {
                await response.body?.cancel();
                onWait(`Retrying read-only ImgChest lookup after HTTP ${response.status} (${++readRetries}/2).`);
                continue;
            }
            if (response.status !== 429) {
                try { await persist(); }
                catch {
                    // Return a successful upload so its URLs can be cached, but
                    // prevent any later API call if quota persistence failed.
                    stopped = 'Could not save ImgChest quota state. Further API calls are stopped; completed uploads remain resumable.';
                    onWait(stopped);
                }
                return response;
            }
            await response.body?.cancel();
            blockedUntil = Math.max(blockedUntil, now() + cooldown(response, RATE_WINDOW_MS * 2 ** retry));
            await persist();
            if (retry >= maxRateLimitRetries) {
                stopped = `ImgChest still returned HTTP 429 after ${maxRateLimitRetries} cooldown retries. Further uploads are stopped. Keep the export cache and retry later.`;
                throw rateLimitError(stopped);
            }
            // A 429 explicitly rejects the request. Network errors and 5xx responses
            // remain unretried because an upload may already have been created.
            onWait(`ImgChest returned HTTP 429; retaining this batch and retrying after the server cooldown (${retry + 1}/${maxRateLimitRetries}).`);
            retry++;
        }
    };
    // Serialize concurrent callers as well as normal sequential exporter batches.
    return (url, options = {}) => {
        const result = queue.then(() => send(url, options));
        queue = result.catch(() => {});
        return result;
    };
}

function requireApproval(reviews, login = OWNER, attempt = 1) {
    if (Number(attempt) !== 1) throw new Error('Start a new repair run for fresh approval; privileged reruns are disabled.');
    const relevant = reviews.filter(review => review.environments?.some(env => env.name === ENVIRONMENT));
    const latest = relevant.at(-1);
    if (latest?.state !== 'approved' || latest.user?.login?.toLowerCase() !== login.toLowerCase()) {
        throw new Error(`This run needs explicit ${login} approval of ${ENVIRONMENT}; no uploads or repository writes are permitted.`);
    }
}

function replaceImages(documents, replacements) {
    const changes = [];
    for (const document of documents) {
        let changed = false;
        for (const slot of imageSlots(document)) {
            let canonical;
            try { canonical = new URL(slot.url).href; } catch {}
            const replacement = replacements.get(slot.url) || replacements.get(canonical);
            if (!replacement) continue;
            slot.node[slot.field] = replacement;
            changes.push({ file: slot.file, id: slot.id, label: slot.label, before: slot.url, after: replacement });
            changed = true;
        }
        document.changed = changed;
    }
    return changes;
}

function imageType(bytes) {
    if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return 'image/jpeg';
    if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
    if (/^GIF8[79]a/.test(bytes.subarray(0, 6).toString())) return 'image/gif';
    if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
    throw new Error('Source is not a supported image file (possibly an HTML challenge).');
}

const blocked = new net.BlockList();
for (const [address, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
    ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['192.0.0.0', 24], ['224.0.0.0', 3]]) blocked.addSubnet(address, prefix, 'ipv4');
async function publicURL(value, lookup = dns.lookup) {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) throw new Error('Only public HTTPS sources are eligible.');
    const addresses = await lookup(url.hostname, { all: true });
    const address = addresses.find(entry => entry.family === 4 && !blocked.check(entry.address, 'ipv4'));
    if (!address) throw new Error('Source needs a public IPv4 address.');
    return { url, address: address.address };
}

async function downloadImageOnce(value, { signal, timeout }) {
    for (let redirects = 0; redirects <= 5; redirects++) {
        const { url, address } = await publicURL(value);
        // Pin the approved address; redirects get a fresh public-address check.
        const response = await new Promise((resolve, reject) => {
            const deadline = AbortSignal.timeout(timeout);
            const request = https.get(url, { signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
                lookup: (_hostname, options, callback) => options.all
                    ? callback(null, [{ address, family: 4 }]) : callback(null, address, 4)
            }, resolve);
            request.on('error', reject);
        });
        if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
            response.destroy();
            value = new URL(response.headers.location, url).href;
            continue;
        }
        if (response.statusCode !== 200) { response.destroy(); throw new Error(`Cannot download source: HTTP ${response.statusCode}.`); }
        const chunks = [];
        let size = 0;
        for await (const chunk of response) {
            size += chunk.length;
            if (size > MAX_BYTES) throw new Error('Source exceeds ImgChest 20 MB limit.');
            chunks.push(chunk);
        }
        const bytes = Buffer.concat(chunks);
        return { bytes, type: imageType(bytes) };
    }
    throw new Error('Too many source redirects.');
}

async function downloadImage(value, { signal, timeout = 60000, retries = 2, attempt = downloadImageOnce,
    onRetry = console.log, sleep = (milliseconds, abortSignal) => require('node:timers/promises').setTimeout(milliseconds, undefined, { signal: abortSignal }) } = {}) {
    for (let index = 0; ; index++) {
        signal?.throwIfAborted();
        try { return await attempt(value, { signal, timeout }); }
        catch (error) {
            signal?.throwIfAborted();
            const timedOut = error.name === 'TimeoutError' || error.cause?.name === 'TimeoutError' || /timeout|timed out/i.test(error.message);
            const transient = timedOut || ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ABORT_ERR'].includes(error.code)
                || /HTTP (502|504)/.test(error.message);
            if (!transient || index >= retries) {
                if (timedOut) throw new Error(`Source download timed out after ${timeout} ms per attempt (${index + 1} attempts). Use --local-files with a browser-saved image if it persists.`, { cause: error });
                throw error;
            }
            const delay = 2000 * 2 ** index;
            onRetry(`Retrying source download after a temporary failure in ${delay} ms (${index + 1}/${retries}): ${value}`);
            await sleep(delay, signal);
        }
    }
}

function parsePostId(value) {
    if (/^[a-zA-Z0-9]+$/.test(value || '')) return value;
    try {
        const url = new URL(value);
        const match = url.pathname.match(/^\/p\/([a-zA-Z0-9]+)\/?$/);
        if (url.protocol === 'https:' && ['imgchest.com', 'www.imgchest.com'].includes(url.hostname) && !url.username && !url.password && match) return match[1];
    } catch {}
    throw new Error('Use an ImgChest post ID or https://imgchest.com/p/POST_ID URL.');
}

async function readImgChestPost(postId, token, request) {
    const headers = { Authorization: `Bearer ${token}` };
    const response = await request(`https://api.imgchest.com/v1/post/${parsePostId(postId)}`, { headers, redirect: 'error' });
    if (!response.ok) {
        const error = new Error(`Cannot read target ImgChest post: HTTP ${response.status}.`);
        error.postNotFound = response.status === 404;
        throw error;
    }
    const post = (await response.json()).data;
    if (post?.id !== postId || !Array.isArray(post.images)) throw new Error('ImgChest returned unexpected target post information.');
    return post;
}

async function uploadBatch(images, token, request, { postId, title = 'CYOA images' } = {}) {
    if (!images.length || images.length > BATCH_SIZE) throw new Error('ImgChest batches must contain 1–20 images.');
    if (postId) postId = parsePostId(postId);
    const form = new FormData();
    if (!postId) { form.set('title', title); form.set('privacy', 'hidden'); }
    const filenames = [];
    const batchId = randomUUID();
    for (const [index, { bytes, type }] of images.entries()) {
        if (!bytes?.length || bytes.length > MAX_BYTES) throw new Error('ImgChest image files must contain 1 byte to 20 MB.');
        if (imageType(bytes) !== type) throw new Error('Image MIME type does not match its file contents.');
        const filename = `${batchId}-${index + 1}.${type.split('/')[1]}`;
        filenames.push(filename);
        form.append('images[]', new Blob([bytes], { type }), filename);
    }
    const headers = { Authorization: `Bearer ${token}` };
    const existingLinks = new Set();
    if (postId) {
        const post = await readImgChestPost(postId, token, request);
        for (const image of post.images) existingLinks.add(image.link);
    }
    // Only explicit HTTP 429 rejections are retried by the quota-aware requester.
    let response;
    try {
        response = await request(`https://api.imgchest.com/v1/post${postId ? `/${postId}/add` : ''}`, { method: 'POST', body: form,
            headers, redirect: 'error' });
    } catch (error) {
        if (error.requestSent) error.uploadUncertain = true;
        throw error;
    }
    if (!response.ok) {
        const error = new Error(`ImgChest upload failed: HTTP ${response.status}.`);
        error.uploadUncertain = response.status >= 500;
        throw error;
    }
    let post;
    try { post = (await response.json()).data; }
    catch (error) { error.uploadUncertain = true; throw error; }
    try {
        if (!/^[a-zA-Z0-9]+$/.test(post?.id || '') || postId && post.id !== postId || !Array.isArray(post?.images)) throw new Error('ImgChest returned unexpected post information.');
        // The add endpoint returns the whole post. Never map old images to new sources.
        const added = post.images.filter(image => !existingLinks.has(image.link));
        const named = filenames.map(filename => added.filter(image => image.original_name === filename));
        const ordered = named.every(matches => matches.length === 1) ? named.map(matches => matches[0])
            : [...added].sort((left, right) => left.position - right.position);
        if (ordered.length !== images.length) throw new Error('ImgChest returned an unexpected new-image count; the post may have changed concurrently.');
        return images.map((image, index) => {
            const uploaded = ordered[index];
            if (!Number.isInteger(uploaded.position) || uploaded.position < 1 || ordered.some((other, otherIndex) => otherIndex !== index && other.position === uploaded.position)
                || !postId && uploaded.position !== index + 1 || !/^https:\/\/cdn\.imgchest\.com\/files\/[a-zA-Z0-9_.-]+$/.test(uploaded.link || '')) throw new Error('ImgChest returned an unexpected image URL or position.');
            return { source: image.source, url: uploaded.link, postId: post.id };
        });
    } catch (error) { error.uploadUncertain = true; throw error; }
}

function checkoutAssetPath(value) {
    for (const base of ['http://localhost:8000/', productionURL()]) {
        const url = new URL(value, base);
        const directory = new URL(base);
        if (url.origin !== directory.origin || !url.pathname.startsWith(directory.pathname)) continue;
        const relative = decodeURIComponent(url.pathname.slice(directory.pathname.length));
        if (relative && !relative.includes('\\') && !relative.split('/').some(part => part === '.' || part === '..') && !relative.includes('\0')) return relative;
    }
    return null;
}

if (require.main === module) {
    console.error('Automatic CI rehosting was removed. Run npm run images:export locally.');
    process.exitCode = 1;
}

module.exports = { requireApproval, replaceImages, imageType, publicURL, uploadBatch, readImgChestPost, createImgChestRequest, checkoutAssetPath, downloadImage, MAX_BYTES, parsePostId };
