(() => {
    const list = document.getElementById("imageQueue");
    const template = document.getElementById("imageUpdateTemplate");
    const status = document.getElementById("queueStatus");
    const unresolvedButton = document.getElementById("showUnresolved");
    const resolvedButton = document.getElementById("showResolved");
    const refresh = document.getElementById("refreshQueue");
    const seriesMenu = document.getElementById("seriesMenu");
    const workspace = document.getElementById("seriesWorkspace");
    const seriesTitle = document.getElementById("activeSeriesTitle");
    const seriesKey = document.getElementById("activeSeriesKey");
    const albumLink = document.getElementById("destinationAlbum");
    const albumDescription = document.getElementById("albumDescription");
    const search = document.getElementById("imageSearch");
    const params = new URLSearchParams(location.search);
    const editorFile = params.get("cyoa");
    if (editorFile) document.getElementById("backToEditor").search = new URLSearchParams({ cyoa: editorFile });
    const storedTheme = localStorage.getItem("cyoa-editor-theme");
    document.documentElement.dataset.theme = storedTheme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");

    const entryKey = entry => JSON.stringify([entry.seriesId, entry.source]);
    const labelText = (label = "") => label.replace(/\[\/?(?:color|size|weight|outline)(?:=[^\]]+)?\]/gi, "")
        .replace(/\*{1,3}/g, "").trim();
    let data = { series: [], unresolved: [], resolved: [], hasReport: false };
    let selectedSeries = params.get("series") || "";
    let initialized = false;
    let view = "unresolved";
    let loading = false;
    let loadError = "";
    const drafts = new Map();
    const saving = new Set();
    const errors = new Map();

    async function apiRequest(options, action = "") {
        const response = await fetch(`/api/image-dashboard${action}`, { cache: "no-store", ...options });
        const result = await response.json().catch(() => null);
        if (!response.ok || !result) {
            const fallback = response.status === 404
                ? "The running editor server could not find the dashboard API. Restart the server, then refresh this page."
                : "Open this dashboard from the local CYOA editor server.";
            throw new Error(result?.error || fallback);
        }
        return result;
    }

    function showFeedback(row, message, error = false) {
        const feedback = row.querySelector(".image-feedback");
        feedback.textContent = message;
        feedback.dataset.error = String(error);
        feedback.hidden = !message;
    }

    function setupComparison(row, entry, input, compare) {
        const panel = row.querySelector(".image-comparison");
        const result = panel.querySelector(".comparison-status");
        let request;
        function preview(img, url) {
            const caption = img.parentElement.querySelector(".preview-status");
            img.hidden = true;
            caption.textContent = "Loading preview…";
            img.onload = () => {
                img.hidden = false;
                caption.textContent = `${img.naturalWidth} × ${img.naturalHeight}`;
            };
            img.onerror = () => { caption.textContent = "Preview unavailable."; };
            img.src = url;
        }
        input.addEventListener("input", () => {
            request?.abort();
            request = null;
            compare.disabled = false;
            panel.hidden = true;
        });
        compare.addEventListener("click", async () => {
            if (!input.reportValidity()) return;
            const replacement = input.value.trim();
            if (!/^https:\/\/cdn\.imgchest\.com\/files\/[a-zA-Z0-9_.-]+$/.test(replacement)) {
                showFeedback(row, "Paste a direct ImgChest image URL to compare.", true);
                return;
            }
            const controller = new AbortController();
            request = controller;
            compare.disabled = true;
            panel.hidden = false;
            result.textContent = "Comparing the original and replacement files…";
            delete result.dataset.match;
            showFeedback(row, "");
            preview(panel.querySelector(".preview-original"), entry.source);
            preview(panel.querySelector(".preview-replacement"), replacement);
            try {
                const comparison = await apiRequest({
                    method: "POST", headers: { "Content-Type": "application/json" }, signal: controller.signal,
                    body: JSON.stringify({ seriesId: entry.seriesId, source: entry.source, replacement })
                }, "/compare");
                if (request !== controller) return;
                result.dataset.match = comparison.match;
                if (comparison.match === "identical") {
                    result.textContent = "Exact match. The two image files are byte-for-byte identical.";
                } else if (comparison.match === "different") {
                    result.textContent = "The files differ. Re-encoding or metadata changes can cause this. Review the previews before saving.";
                } else {
                    result.textContent = `Exact comparison unavailable. The server could not read the ${comparison.unavailable.join(" and ")} image file.`;
                }
            } catch (error) {
                if (request === controller) result.textContent = error.message;
            } finally {
                if (request === controller) {
                    request = null;
                    compare.disabled = false;
                }
            }
        });
    }

    function renderEntry(entry, index) {
        const row = template.content.firstElementChild.cloneNode(true);
        const key = entryKey(entry);
        const name = labelText(entry.references[0]?.label) || "Image";
        row.querySelector(".image-label").textContent = name;
        const reason = row.querySelector(".image-reason");
        reason.textContent = entry.resolvedAt ? `Saved ${new Date(entry.resolvedAt).toLocaleString()}` : entry.reasons.join(" · ");

        const source = row.querySelector(".image-source");
        source.id = `image-source-${index}`;
        row.querySelector(".dashboard-fields label").htmlFor = source.id;
        source.value = entry.source;
        const copy = row.querySelector(".copy-source");
        copy.setAttribute("aria-label", `Copy URL for ${name}`);
        copy.addEventListener("click", async () => {
            try {
                await navigator.clipboard.writeText(entry.source);
                showFeedback(row, "URL copied.");
            } catch {
                source.focus();
                source.select();
                showFeedback(row, "URL selected. Press Ctrl+C or Command+C to copy.");
            }
        });

        const details = row.querySelector(".image-references");
        details.querySelector("summary").textContent = `Used in ${entry.references.length} image field${entry.references.length === 1 ? "" : "s"}`;
        for (const reference of entry.references) {
            const item = document.createElement("li");
            item.textContent = `${reference.file} · ${labelText(reference.label) || reference.id}`;
            details.querySelector("ul").append(item);
        }

        const form = row.querySelector(".image-replace-form");
        const input = form.querySelector(".image-replacement");
        const save = form.querySelector(".save-replacement");
        const compare = form.querySelector(".compare-images");
        input.id = `image-replacement-${index}`;
        form.querySelector("label").htmlFor = input.id;
        input.value = entry.replacement || drafts.get(key) || "";
        if (entry.resolvedAt) {
            input.readOnly = true;
            save.hidden = true;
            compare.hidden = true;
            row.querySelector(".dashboard-fields label").textContent = "Previous URL";
            form.querySelector("label").textContent = "Saved ImgChest URL";
        } else {
            const pending = saving.has(key);
            input.disabled = save.disabled = pending;
            if (pending || errors.has(key)) showFeedback(row, pending ? "Checking the replacement…" : errors.get(key), !pending);
            setupComparison(row, entry, input, compare);
            input.addEventListener("input", () => drafts.set(key, input.value));
            form.addEventListener("submit", async event => {
                event.preventDefault();
                if (saving.has(key)) return;
                saving.add(key);
                refresh.disabled = true;
                input.disabled = save.disabled = true;
                showFeedback(row, "Checking the replacement…");
                let receipt;
                try {
                    receipt = await apiRequest({
                        method: "POST", headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ seriesId: entry.seriesId, source: entry.source, replacement: input.value.trim() })
                    });
                    data.unresolved = data.unresolved.filter(image => entryKey(image) !== key);
                    data.resolved = [receipt, ...data.resolved.filter(image => entryKey(image) !== key)];
                    sessionStorage.setItem("cyoa-image-dashboard-update", receipt.resolvedAt);
                    drafts.delete(key);
                    errors.delete(key);
                } catch (error) {
                    errors.set(key, error.message);
                } finally {
                    saving.delete(key);
                    refresh.disabled = loading || Boolean(saving.size);
                }
                if (receipt) {
                    const stillSelected = selectedSeries === entry.seriesId;
                    render(stillSelected ? `Saved ${name} in ${receipt.references.length} image fields.` : "");
                    if (stillSelected) unresolvedButton.focus();
                } else {
                    const visibleRow = [...list.children].find(card => card.dataset.entryKey === key);
                    if (visibleRow) {
                        const replacement = visibleRow.querySelector(".image-replacement");
                        replacement.disabled = visibleRow.querySelector(".save-replacement").disabled = false;
                        showFeedback(visibleRow, errors.get(key), true);
                        if (visibleRow === row) replacement.focus();
                    }
                }
            });
        }
        row.dataset.entryKey = key;
        return row;
    }

    function chooseSeries(id) {
        if (selectedSeries === id) return;
        selectedSeries = id;
        view = "unresolved";
        search.value = "";
        const url = new URL(location.href);
        url.searchParams.set("series", id);
        history.replaceState(null, "", url);
        render();
        workspace.scrollIntoView({ block: "start" });
        seriesTitle.focus({ preventScroll: true });
    }

    function render(message = "") {
        const unresolved = Map.groupBy(data.unresolved, entry => entry.seriesId);
        const resolved = Map.groupBy(data.resolved, entry => entry.seriesId);
        const choices = data.series.filter(item => item.id === selectedSeries || unresolved.has(item.id) || resolved.has(item.id))
            .sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
        seriesMenu.replaceChildren(...choices.map(item => {
            const option = document.createElement("li");
            const button = document.createElement("button");
            button.type = "button";
            button.className = "series-choice button-subtle";
            button.setAttribute("aria-current", String(item.id === selectedSeries));
            const title = document.createElement("span");
            title.textContent = labelText(item.title) || item.id;
            const count = document.createElement("span");
            count.className = "series-count";
            const remaining = unresolved.get(item.id)?.length || 0;
            count.textContent = remaining;
            count.setAttribute("aria-label", `${remaining} unresolved`);
            button.append(title, count);
            button.addEventListener("click", () => chooseSeries(item.id));
            option.append(button);
            return option;
        }));
        const active = choices.find(item => item.id === selectedSeries);
        workspace.hidden = !active;
        if (!active) {
            list.replaceChildren();
            status.textContent = loading ? "Loading the image queue…" : loadError
                || (choices.length ? "Select a CYOA to see its images and destination album."
                    : data.hasReport ? "No unresolved images in the current reports."
                    : "Run the local image exporter or image check to populate the queue.");
            return;
        }

        seriesTitle.textContent = labelText(active.title) || active.id;
        seriesKey.textContent = active.id;
        albumLink.hidden = !active.album;
        if (active.album) {
            albumLink.href = active.album;
            albumLink.textContent = "Open album ↗";
            albumLink.setAttribute("aria-label", `Open ImgChest album for ${seriesTitle.textContent}`);
            albumDescription.textContent = `ImgChest album · ${new URL(active.album).pathname.split("/").at(-1)}`;
        } else {
            albumLink.removeAttribute("href");
            albumDescription.textContent = "Album setup needed in .env";
        }
        const unresolvedImages = unresolved.get(active.id) || [];
        const resolvedImages = resolved.get(active.id) || [];
        unresolvedButton.textContent = `Unresolved (${unresolvedImages.length})`;
        resolvedButton.textContent = `Resolved (${resolvedImages.length})`;
        unresolvedButton.setAttribute("aria-pressed", String(view === "unresolved"));
        resolvedButton.setAttribute("aria-pressed", String(view === "resolved"));
        const images = view === "resolved" ? resolvedImages : unresolvedImages;
        const query = search.value.trim().toLowerCase();
        const visible = images.filter(entry => !query || [entry.source, entry.replacement,
                ...entry.references.flatMap(ref => [ref.file, ref.label, ref.id])]
                .some(value => value?.toLowerCase().includes(query)));
        list.replaceChildren(...visible.map(renderEntry));
        const summary = loading ? "Loading the image queue…"
            : loadError || (visible.length ? `Showing ${visible.length} of ${images.length} ${view} images.`
            : images.length ? "No images match this search."
            : view === "resolved" ? "No replacements saved for this CYOA yet."
            : "No unresolved images for this CYOA.");
        status.textContent = [message, summary].filter(Boolean).join(" ");
    }

    async function load() {
        loading = refresh.disabled = true;
        status.textContent = "Loading the image queue…";
        try {
            data = await apiRequest();
            data.series ||= [...Map.groupBy([...data.unresolved, ...data.resolved], entry => entry.seriesId)]
                .map(([id, entries]) => ({
                    id, title: id, album: entries[0].album,
                    files: entries.flatMap(entry => entry.references.map(reference => reference.file))
                }));
            if (!initialized && !data.series.some(item => item.id === selectedSeries)) {
                const editorSeries = data.series.find(item => item.files.includes(editorFile));
                if (editorSeries && [...data.unresolved, ...data.resolved].some(entry => entry.seriesId === editorSeries.id)) {
                    selectedSeries = editorSeries.id;
                }
            }
            initialized = true;
            loadError = "";
        } catch (error) {
            loadError = error.message;
        } finally {
            loading = false;
            refresh.disabled = Boolean(saving.size);
            render();
        }
    }

    unresolvedButton.addEventListener("click", () => { view = "unresolved"; render(); });
    resolvedButton.addEventListener("click", () => { view = "resolved"; render(); });
    search.addEventListener("input", () => render());
    refresh.addEventListener("click", load);
    document.getElementById("changeSeries").addEventListener("click", () => {
        const heading = document.getElementById("seriesMenuTitle");
        heading.scrollIntoView({ block: "start" });
        heading.focus({ preventScroll: true });
    });
    void load();
})();
