const fs = require("node:fs/promises");
const path = require("node:path");
const { readLocalEnv } = require("./localEnv");
const { withCyoaWriteLock } = require("./cyoaWriteLock");
const { readDocuments, imageSlots, commitFiles } = require("./imageMaintenance");
const { replaceImages, parsePostId, downloadImage } = require("./scripts/rehost-images");
const { testImageUrl } = require("./scripts/test-image-url");

const imgChestFile = /^https:\/\/cdn\.imgchest\.com\/files\/[a-zA-Z0-9_.-]+$/;
const issueKey = (seriesId, source) => JSON.stringify([seriesId, source]);

function imageUrl(value) {
    try {
        const url = new URL(value);
        if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password) return url.href;
    } catch {}
}

async function readJson(file) {
    try {
        const original = await fs.readFile(file, "utf8");
        return { original, data: JSON.parse(original) };
    } catch (error) {
        if (error.code === "ENOENT") return { original: null, data: null };
        throw error;
    }
}

async function latestCheckReport(directory) {
    const files = await fs.readdir(directory).catch(error => {
        if (error.code === "ENOENT") return [];
        throw error;
    });
    const candidates = await Promise.all(files.filter(file => /^image-check-report(?:-[a-f0-9]{7,40})?\.json$/.test(file))
        .map(async file => {
            const filename = path.join(directory, file);
            const stat = await fs.stat(filename).catch(error => {
                if (error.code !== "ENOENT") throw error;
            });
            return stat?.isFile() ? { filename, time: stat.mtimeMs } : null;
        }));
    return candidates.filter(Boolean).sort((a, b) => b.time - a.time)[0]?.filename;
}

function albumUrl(albums, seriesId) {
    if (!Object.hasOwn(albums, seriesId)) return null;
    try { return `https://imgchest.com/p/${parsePostId(albums[seriesId])}`; } catch { return null; }
}

function createImageDashboard({ root = __dirname, verify = testImageUrl, download = downloadImage } = {}) {
    const directory = path.join(root, "CYOAs");
    const reports = path.join(root, "reports");
    const exportFile = path.join(reports, "image-export-report.json");
    const historyFile = path.join(reports, "manual-image-replacements.json");

    async function load() {
        const [documents, exported, history, checkFile] = await Promise.all([
            readDocuments(directory), readJson(exportFile), readJson(historyFile), latestCheckReport(reports)
        ]);
        const checked = checkFile ? (await readJson(checkFile)).data : null;
        const uploadIssues = new Map();
        for (const row of [...(exported.data?.unresolved || []), ...(exported.data?.pending || [])]) {
            const source = imageUrl(row.source);
            if (!source) continue;
            const key = issueKey(row.seriesId || "", source);
            if (row.requiresReview || !uploadIssues.has(key)) uploadIssues.set(key, row);
        }
        const checkIssues = new Map();
        for (const failure of checked?.failures || []) {
            const source = imageUrl(failure.url);
            if (!source || !/(^|\.)imgchest\.com$/i.test(new URL(source).hostname) || failure.manuallyVerified) continue;
            const references = checkIssues.get(source) || new Set();
            for (const reference of failure.references || []) {
                references.add(JSON.stringify([reference.filename || reference.file?.replace(/^CYOAs\//, ""), reference.id]));
            }
            checkIssues.set(source, references);
        }
        const { values } = readLocalEnv(root);
        const albums = {
            ...JSON.parse(process.env.IMGCHEST_POST_IDS || "{}"),
            ...JSON.parse(values.IMGCHEST_POST_IDS || "{}")
        };
        const queue = new Map();
        const referencesByIssue = new Map();
        for (const slot of documents.flatMap(imageSlots)) {
            const source = imageUrl(slot.url);
            if (!source) continue;
            const { seriesId } = slot.document;
            const key = issueKey(seriesId, source);
            if (!referencesByIssue.has(key)) referencesByIssue.set(key, []);
            const references = referencesByIssue.get(key);
            references.push({ file: slot.filename, id: slot.id, label: slot.label });
            const upload = uploadIssues.get(key) || uploadIssues.get(issueKey("", source));
            const failedCheck = checkIssues.get(source)?.has(JSON.stringify([slot.filename, slot.id]));
            if (!upload && !failedCheck) continue;
            if (!queue.has(key)) queue.set(key, {
                seriesId, source, album: albumUrl(albums, seriesId), references, reasons: []
            });
            const row = queue.get(key);
            if (upload) {
                const reason = upload.requiresReview ? "Upload needs review"
                    : upload.stage === "not-attempted" ? "Upload pending" : "Automatic upload incomplete";
                if (!row.reasons.includes(reason)) row.reasons.push(reason);
            }
            if (failedCheck && !row.reasons.includes("ImgChest loading check failed")) row.reasons.push("ImgChest loading check failed");
        }
        return { documents, queue, history, albums, hasReport: !!(exported.data || checked) };
    }

    function requireIssue(queue, key) {
        const issue = queue.get(key);
        if (!issue) throw Object.assign(new Error("This image is no longer in the queue. Refresh the dashboard."), { status: 409 });
        return issue;
    }

    function parseUpdate({ seriesId, source, replacement } = {}) {
        if (typeof seriesId !== "string" || typeof source !== "string" || typeof replacement !== "string") {
            throw new Error("Choose an image and enter its new ImgChest URL.");
        }
        replacement = replacement.trim();
        if (!imgChestFile.test(replacement)) throw new Error("Paste a direct ImgChest image URL starting with https://cdn.imgchest.com/files/.");
        if (replacement === source) throw new Error("Enter a different ImgChest image URL.");
        return { seriesId, source, replacement, key: issueKey(seriesId, source) };
    }

    return {
        async inspect() {
            const { documents, queue, history, albums, hasReport } = await load();
            const resolved = (history.data?.entries || []).filter(row => !queue.has(issueKey(row.seriesId, row.source)));
            const groups = Map.groupBy(documents, document => document.seriesId);
            for (const { seriesId } of resolved) {
                if (!groups.has(seriesId)) groups.set(seriesId, []);
            }
            const series = [...groups].map(([id, versions]) => {
                const base = versions.find(document => document.filename === id) || versions[0];
                return {
                    id, title: base?.data.find(entry => entry.type === "title")?.text || id,
                    album: albumUrl(albums, id), files: versions.map(document => document.filename)
                };
            });
            return {
                hasReport, series, resolved,
                unresolved: [...queue.values()].sort((a, b) => a.seriesId.localeCompare(b.seriesId) || a.source.localeCompare(b.source)),
            };
        },
        async compare(update) {
            const { source, replacement, key } = parseUpdate(update);
            requireIssue((await load()).queue, key);
            const signal = AbortSignal.timeout(12_000);
            const [original, target] = await Promise.allSettled([source, replacement]
                .map(url => download(url, { signal, timeout: 10_000, retries: 0 })));
            const unavailable = [
                ...(original.status === "rejected" ? ["original"] : []),
                ...(target.status === "rejected" ? ["replacement"] : [])
            ];
            if (unavailable.length) return { match: "unavailable", unavailable };
            return { match: original.value.bytes.equals(target.value.bytes) ? "identical" : "different" };
        },
        async resolve(update) {
            const { seriesId, source, replacement, key } = parseUpdate(update);
            requireIssue((await load()).queue, key);
            const result = await verify(replacement);
            if (result.status !== "working") {
                throw new Error(result.status === "broken"
                    ? "The replacement image failed its loading checks."
                    : "The replacement image could not be verified from both player origins. Try again after checking the link.");
            }

            return withCyoaWriteLock(directory, async () => {
                const { documents, queue, history } = await load();
                const issue = requireIssue(queue, key);
                const scope = documents.filter(document => document.seriesId === seriesId);
                const edits = replaceImages(scope, new Map([[source, replacement]]));
                const receipt = {
                    ...issue, replacement, resolvedAt: new Date().toISOString(),
                    references: edits.map(({ file, id, label }) => ({ file: path.basename(file), id, label }))
                };
                const entries = [receipt, ...(history.data?.entries || []).filter(row => issueKey(row.seriesId, row.source) !== key)];
                const pending = scope.filter(document => document.changed).map(document => ({
                    file: path.join(directory, document.filename), original: document.original,
                    body: JSON.stringify(document.data, null, 2) + "\n"
                }));
                await fs.mkdir(reports, { recursive: true });
                await commitFiles([...pending, {
                    file: historyFile, original: history.original,
                    body: JSON.stringify({ entries }, null, 2) + "\n"
                }]);
                return receipt;
            });
        }
    };
}

module.exports = { createImageDashboard };
