'use strict';

// YCD: the Yiddish Cultural Dictionary. The one *local* dictionary: its entries are
// imported from a saved page (or downloaded from the site), parsed here, stored in
// IndexedDB, and searched in memory.
// Uses from app.js: $, store, showMessage/MSG_*, matchCountText, entryCount, normalizeYiddish*,
// highlightTokens, WB_PRE/WB_POST, escapeRegex, escapeHTML, idbGet/idbWrite, closeSettings,
// registerSettingsHooks.

// ── State ────────────────────────────────────────────────────────────────────
let appData = {source_name: null, download_date: '', entries: []};
let currentMatches = [];   // entries from last search

// ── Persistence via IndexedDB ─────────────────────────────────────────────────
// Removes the stored YCD data (and only that). The IndexedDB store is shared with the
// JNW offline backup, so this deletes the two YCD keys rather than clearing the store.
// Throws if IndexedDB fails; callers decide what to do then.
async function clearYCDFromDB() {
    await idbWrite(st => {
        st.delete('meta');
        st.delete('entries');
    });
}

async function saveData() {
    try {
        // Store metadata and entries separately so we can load metadata fast
        await idbWrite(st => {
            st.put({
                source_name: appData.source_name,
                download_date: appData.download_date,
                sync_hash: appData.sync_hash
            }, 'meta');
            st.put(appData.entries, 'entries');
        });
    } catch (e) {
        // Fall back to localStorage if IndexedDB fails
        store.setJSON('dict_backup', appData);
        console.warn('IndexedDB save failed:', e);
    }
}

async function loadData() {
    try {
        const [meta, entries] = await idbGet('meta', 'entries');
        if (meta && entries) {
            appData = {...meta, entries};
            return true;
        }
    } catch (e) {
        console.warn('IndexedDB load failed:', e);
    }
    // Try localStorage fallback
    const raw = store.get('dict_backup');
    if (raw) {
        try {
            appData = JSON.parse(raw);
            return true;
        } catch (_) {
        }
    }
    return false;
}

// ── HTML parsing (mirrors Python logic) ──────────────────────────────────────
const STOP_TERM = 'Notes, Abbreviations & Symbols';

function parseHTML(html) {
    // Pre-processing: remove malformed tags that cause false entry splits
    html = html.replace(/<p[^>]*><\/main><\/p>\s*/gi, '');
    html = html.replace(/<p[^>]*><main[^>]*><\/p>\s*/gi, '');
    // Remove <p> tags containing only an <img> -- they become false sentinels
    html = html.replace(/<p[^>]*>\s*(?:<a[^>]*>)?\s*<img[^>]*\/?>[^<]*(?:<\/a>)?\s*<\/p>\s*/gi, '');

    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');

    const firstMain = doc.querySelector('main');
    if (!firstMain) return [];

    const allParas = Array.from(doc.querySelectorAll('p'));
    const paras = [];
    for (const p of allParas) {
        const pos = firstMain.compareDocumentPosition(p);
        if (!(pos & 4) && !(pos & 16)) continue;
        let text = p.textContent;
        const stripped = text.replace(/\u00a0/g, '').replace(/&nbsp;/g, '').trim();
        if (stripped === '') {
            paras.push('');
        } else {
            text = text.replace(/\u00a0/g, ' ').replace(/&nbsp;/g, ' ').trim();
            paras.push(text);
        }
    }

    // Helper functions
    function startsWithLatin(text) {
        for (const c of text) {
            const cp = c.codePointAt(0);
            if ((cp >= 65 && cp <= 90) || (cp >= 97 && cp <= 122)) return true;
            if ((cp >= 0x0590 && cp <= 0x05ff) || (cp >= 0xfb1d && cp <= 0xfb4f)) return false;
        }
        return false;
    }

    function splitMixedPara(text) {
        // Split a paragraph that starts with a Latin term followed by Hebrew.
        // Does NOT split paragraphs that start with Hebrew (definitions with
        // transliteration in brackets should not be mistaken for terms).
        if (!startsWithLatin(text)) return null;
        let inLatin = false;
        for (let i = 0; i < text.length; i++) {
            const cp = text.codePointAt(i);
            if ((cp >= 65 && cp <= 90) || (cp >= 97 && cp <= 122)) inLatin = true;
            if (inLatin && ((cp >= 0x0590 && cp <= 0x05ff) || (cp >= 0xfb1d && cp <= 0xfb4f))) {
                let splitPos = i;
                while (splitPos > 0 && (text[splitPos - 1] === ' ' || text[splitPos - 1] === '\u00a0')) splitPos--;
                const termPart = text.slice(0, splitPos).trim();
                const defPart = text.slice(splitPos).trim();
                if (termPart && defPart) return [termPart, defPart];
            }
        }
        return null;
    }

    function cleanTerm(text) {
        // Strip leading non-Latin characters (e.g. stray Hebrew prefix chars like ך)
        for (let i = 0; i < text.length; i++) {
            const cp = text.codePointAt(i);
            if ((cp >= 65 && cp <= 90) || (cp >= 97 && cp <= 122)) return text.slice(i).trim();
        }
        return text.trim();
    }

    const entries = [];

    // Some source paragraphs contain an unbalanced term due to authoring
    // mistakes in the original HTML (see cleanTerm's note above about
    // stray leading characters) -- most commonly a missing closing
    // parenthesis, e.g. "advanced (academic level" with no ")". Rather
    // than silently leaving the term malformed, auto-append the missing
    // closing parenthes(es) and record a note on the entry so this is
    // visible (e.g. in the exported backup JSON) rather than silently
    // "fixed" and forgotten.
    function pushEntry(rawTerm, definition) {
        const term = cleanTerm(rawTerm);
        const opens = (term.match(/\(/g) || []).length;
        const closes = (term.match(/\)/g) || []).length;
        const missing = opens - closes;
        if (missing > 0) {
            entries.push({
                term: term + ')'.repeat(missing),
                definition,
                note: `Auto-added ${missing} closing parenthes${missing === 1 ? 'is' : 'es'} ` +
                    `(source term was unbalanced: "${term}")`
            });
        } else {
            entries.push({term, definition});
        }
    }

    let current = [];
    let i = 0;

    while (i < paras.length) {
        const para = paras[i];

        if (para === '') {
            if (current.length > 0) {
                // Lookahead: find next non-blank paragraph
                let j = i + 1;
                while (j < paras.length && paras[j] === '') j++;
                const nextPara = j < paras.length ? paras[j] : '';

                if (nextPara.trim() === STOP_TERM) {
                    if (current[0].trim() !== STOP_TERM)
                        pushEntry(current[0], current.slice(1));
                    break;
                }

                if (startsWithLatin(nextPara) || !nextPara) {
                    // Next para starts with Latin -> genuine end of entry
                    if (current[0].trim() !== STOP_TERM)
                        pushEntry(current[0], current.slice(1));
                    current = [];
                }
                // else: next para starts with Hebrew -> internal blank, keep going
            }
            i++;
            continue;
        }

        if (current.length === 0) {
            if (para.trim() === STOP_TERM) break;

            // Handle newline-separated term+definition (from <br/> in HTML)
            if (para.includes('\n')) {
                const parts = para.split('\n').map(p => p.trim()).filter(Boolean);
                if (parts.length > 1 && startsWithLatin(parts[0])) {
                    current.push(cleanTerm(parts[0]));
                    for (let k = 1; k < parts.length; k++) current.push(parts[k]);
                    i++;
                    continue;
                }
            }

            // Handle &nbsp;-separated term+definition in the same paragraph
            const split = splitMixedPara(para);
            if (split) {
                current.push(cleanTerm(split[0]));
                current.push(split[1]);
                i++;
                continue;
            }

            current.push(para);
        } else {
            current.push(para);
        }
        i++;
    }

    if (current.length > 0 && current[0].trim() !== STOP_TERM)
        pushEntry(current[0], current.slice(1));

    return entries;
}

// ── Bidi term display (mirrors Python logic) ──────────────────────────────────
const MIRROR = {'(': ')', ')': '(', '[': ']', ']': '[', '{': '}', '}': '{', '<': '>', '>': '<'};

function mirrorChar(c) {
    return MIRROR[c] || c;
}

function bidiTermDisplay(text) {
    if (!text) return text;
    // Find first strong LTR character
    let first = -1;
    for (let i = 0; i < text.length; i++) {
        const cp = text.codePointAt(i);
        // Latin, Greek, Cyrillic, digits etc — not Hebrew (0x0590–0x05FF)
        if ((cp >= 0x41 && cp <= 0x5A) || (cp >= 0x61 && cp <= 0x7A) ||
            (cp >= 0x30 && cp <= 0x39) || (cp >= 0xC0 && cp <= 0x2AF) ||
            (cp >= 0x370 && cp <= 0x52F)) {
            first = i;
            break;
        }
    }
    if (first <= 0) return text;
    const leading = text.slice(0, first);
    const rest = text.slice(first);
    return rest + [...leading].reverse().map(mirrorChar).join('');
}

// ── Search ────────────────────────────────────────────────────────────────────
// What a search looks at for each entry: its term and its definition, lower-cased and
// normalized. Worked out once per entry (on the first search after loading) instead of on
// every search. It lives in a WeakMap keyed by the entry, so nothing extra is added to the
// entries themselves (they are saved to IndexedDB and written into backups), and a
// replaced dictionary takes its cache with it.
const searchTextCache = new WeakMap();

function searchTextOf(entry) {
    let text = searchTextCache.get(entry);
    if (!text) {
        text = {
            t: normalizeYiddish(entry.term.toLowerCase()),
            d: normalizeYiddish(entry.definition.join(' ').toLowerCase()),
            // Punctuation-folded copies, for "Exact phrase" only: worked out on first use.
            _tp: null,
            _dp: null,
            get tp() { return this._tp ??= foldVariants(this.t); },
            get dp() { return this._dp ??= foldVariants(this.d); },
        };
        searchTextCache.set(entry, text);
    }
    return text;
}

function searchYCD(query, {wholeWord = false, exactPhrase = false} = {}) {
    const entries = appData.entries;
    const results = $('results-ycd');
    const countEl = $('count-ycd');

    if (!entries.length) {
        showMessage(results, ON_PAGES ? 'The YCD dictionary has not loaded yet. Check your connection, then reopen the app.'
            : 'No dictionary loaded. To load the YCD dictionary, open Settings and import the dictionary from the website or from a file.');
        countEl.textContent = '';
        return;
    }
    if (!query) {
        showMessage(results, MSG_PROMPT);
        countEl.textContent = `${entryCount(entries.length)} loaded`;
        return;
    }

    // Normalize so U+FB1F matches keyboard-typed U+05F2+U+05B7
    const qNorm = normalizeYiddish(query.toLowerCase());
    const tokens = qNorm.split(/\s+/).filter(Boolean);

    // "Exact phrase" ignores punctuation: hyphens, maqaf, ⸗ and the like count as spaces, so
    // "שם דבֿר" finds "שם־דבֿר". (A query that is only punctuation is compared literally.)
    const qFold = exactPhrase ? foldPunct(qNorm) : '';
    const ignorePunct = qFold !== '';
    const qPhrase = ignorePunct ? qFold : qNorm;

    // Built once per search, not once per entry
    const phraseRe = exactPhrase && wholeWord
        ? new RegExp(WB_PRE + escapeRegex(qPhrase) + WB_POST, 'u')
        : null;
    const tokenTests = tokens.map(token => {
        if (!wholeWord) return hay => hay.includes(token);
        const re = new RegExp(WB_PRE + escapeRegex(token) + WB_POST, 'u');
        return hay => re.test(hay);
    });

    function entryMatches(entry) {
        const text = searchTextOf(entry);
        if (exactPhrase) {
            // (text spelled with and without its optional "(letters)" counts as two spellings)
            const spellings = ignorePunct ? [...text.tp, ...text.dp] : [text.t, text.d];
            if (phraseRe) {
                // Both conditions together: the whole phrase, adjacent/in-order,
                // AND bounded by word boundaries at its start and end (so it can't
                // be embedded inside a longer word).
                return spellings.some(s => phraseRe.test(s));
            }
            return spellings.some(s => s.includes(qPhrase));
        }
        return tokenTests.every(test => test(text.t) || test(text.d));
    }

    currentMatches = entries.filter(entryMatches);
    const count = currentMatches.length;
    countEl.textContent = matchCountText(count, query);

    // For exact-phrase mode, highlight only the full phrase as one unit.
    // For normal mode, highlight each individual token.
    const hlTokens = exactPhrase ? [qNorm] : tokens;
    renderResults(currentMatches, hlTokens, wholeWord, exactPhrase);
}

// ── Rendering ─────────────────────────────────────────────────────────────────
function renderResults(entries, tokens, wholeWord = false, ignorePunct = false) {
    const container = $('results-ycd');
    if (!entries.length) {
        showMessage(container, MSG_NO_MATCHES);
        return;
    }

    const frag = document.createDocumentFragment();
    for (const entry of entries) {
        const div = document.createElement('div');
        div.className = 'entry';

        // Term
        const termDiv = document.createElement('div');
        termDiv.className = 'term';
        termDiv.innerHTML = highlightTokens(bidiTermDisplay(entry.term), tokens, wholeWord, ignorePunct);
        div.appendChild(termDiv);

        // Definition paragraphs
        for (const para of entry.definition) {
            const p = document.createElement('div');
            p.className = 'defpara';
            p.innerHTML = highlightTokens(para, tokens, wholeWord, ignorePunct);
            div.appendChild(p);
        }

        frag.appendChild(div);
    }
    container.innerHTML = '';
    container.appendChild(frag);
}

function downloadYCDBackup() {
    const entries = appData.entries || [];
    if (!entries.length) return;
    const dateStr = appData.download_date || localDateString();
    const payload = {
        source_name: appData.source_name || 'yiddishculturaldictionary.org (YCD)',
        download_date: dateStr,
        entry_count: entries.length,
        entries
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {type: 'application/json'});
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ycd_backup_${dateStr}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
}

// ── Status bar ────────────────────────────────────────────────────────────────
function refreshStatus() {
    const el = $('ycd-status');
    const n = appData.entries.length;
    const name = appData.source_name || '--';
    const dl = appData.download_date;
    if (n) {
        el.textContent = `${appData.sync_hash ? 'Synched' : 'Loaded'}: ${name}  |  ${entryCount(n)}` +
            (dl ? `  |  Downloaded: ${dl}` : '');
    } else {
        el.textContent = 'No dictionary loaded.';
    }
    $('ycd-backup-download').disabled = !n;
}

// ── File import ───────────────────────────────────────────────────────────────
function importFile() {
    $('file-input').click();
}

function handleFile(input) {
    const file = input.files[0];
    if (!file) return;
    closeSettings();
    const reader = new FileReader();
    reader.onload = e => {
        const text = e.target.result;
        // A JSON file is a backup made with "Download JSON"; anything else is an HTML page.
        if (looksLikeJSON(file.name, text)) importBackupJSON(text, file.name);
        else finishImport(text, file.name, '');
    };
    reader.readAsText(file, 'utf-8');
    input.value = '';
}

function looksLikeJSON(fileName, text) {
    return /\.json$/i.test(fileName) || /^\s*[\[{]/.test(text);   // (\s also covers a byte-order mark)
}

// An entry as parseHTML() makes them: a term plus a list of definition paragraphs
// (an optional "note" is allowed too). Used to check a backup file before trusting it.
function isYCDEntry(e) {
    return !!e && typeof e.term === 'string' && e.term.trim() !== '' &&
        Array.isArray(e.definition) && e.definition.every(p => typeof p === 'string');
}

// Restores a dictionary from the JSON that "Download JSON" writes: an object with an
// "entries" list (and the source name and download date), or just a bare list of entries.
// Nothing is touched unless the file holds at least one valid entry.
async function importBackupJSON(text, fileName) {
    let data;
    try {
        data = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch (e) {
        alert('Could not read that file as JSON: ' + e.message);
        return;
    }
    const meta = Array.isArray(data) || !data ? {} : data;
    const list = Array.isArray(data) ? data : meta.entries;
    const entries = Array.isArray(list) ? list.filter(isYCDEntry) : [];
    if (!entries.length) {
        alert('That JSON file doesn\'t look like a YCD backup (expected entries that each have a "term" ' +
            'and a "definition" list). A JNW backup goes under "Import Backup File…" in the JNW settings.');
        return;
    }
    const skipped = list.length - entries.length;
    await loadEntries(
        entries,
        (typeof meta.source_name === 'string' && meta.source_name) || fileName,
        typeof meta.download_date === 'string' ? meta.download_date : '',
        skipped ? ` (${skipped.toLocaleString()} invalid entr${skipped === 1 ? 'y' : 'ies'} skipped)` : ''
    );
}

async function finishImport(html, sourceName, downloadDate) {
    const entries = parseHTML(html);
    if (!entries.length) {
        alert('No entries found. Make sure the file is a JSON file or an HTML file with a <main> tag and entries separated by blank paragraphs.');
        return;
    }
    await loadEntries(entries, sourceName, downloadDate);
}

// Replaces the loaded dictionary with `entries`, saves it, and reports back.
async function loadEntries(entries, sourceName, downloadDate, note = '') {
    // Explicitly free old data from memory and storage before loading new data,
    // so we don't briefly hold both old and new entries in memory at once.
    appData = {source_name: null, download_date: '', entries: []};
    currentMatches = [];
    try {
        await clearYCDFromDB();
    } catch (e) {
    }

    // Now load the new data
    appData = {source_name: sourceName, download_date: downloadDate, entries};
    await saveData();
    refreshStatus();
    showMessage($('results-ycd'), 'Dictionary loaded. ' + MSG_PROMPT);
    $('count-ycd').textContent = '';
    alert(`Imported ${entryCount(entries.length)} from ${sourceName}${note}`);
}

// ── Automatic update from data/ ──────────────────────────────────────────────
// ycd_sync.py publishes data/ycd.json and data/ycd-version.json next to the app. The paths
// are relative, so GitHub Pages and the Pi each serve their own copy. Any failure (offline,
// no data folder, a bad file) leaves the saved dictionary as it is.
async function syncYCD() {
    const before = appData;
    try {
        const resp = await fetch('data/ycd-version.json', {cache: 'no-store'});
        if (!resp.ok) return;
        const {sha256, date} = await resp.json();
        if (!sha256 || (appData.sync_hash === sha256 && appData.entries.length)) return;

        if (!appData.entries.length) showMessage($('results-ycd'), 'Loading the dictionary…', {spinner: true});
        // The hash in the address keeps a cached older file from being used
        const file = await fetch(`data/ycd.json?v=${sha256}`);
        if (!file.ok) throw new Error(`HTTP ${file.status}`);
        const {entries} = await file.json();
        if (!Array.isArray(entries) || !entries.length || !entries.every(isYCDEntry)) throw new Error('not a YCD JSON file');
        if (appData !== before) return;   // imported or cleared by hand in the meantime

        appData = {source_name: 'yiddishculturaldictionary.org', download_date: date, sync_hash: sha256, entries};
        currentMatches = [];
        await saveData();
        refreshStatus();
        if ($('search-input').value.trim()) doSearch();
        else {
            showMessage($('results-ycd'), MSG_PROMPT);
            $('count-ycd').textContent = `${entryCount(entries.length)} loaded`;
        }
    } catch (e) {
        console.warn('YCD update failed:', e);
        if (!appData.entries.length) showMessage($('results-ycd'), MSG_PROMPT);
    }
}

// ── Web import ────────────────────────────────────────────────────────────────

// How many downloads are running. While one is, the status line in Settings is still current;
// once none is and Settings is closed, an old "Error: …" must not greet the next visit.
let webImportsRunning = 0;

registerSettingsHooks({
    close() {
        if (!webImportsRunning) $('modal-progress').textContent = '';
    },
});

async function startWebImport() {
    const url = $('url-input').value.trim();
    if (!url) return;
    const progress = $('modal-progress');
    webImportsRunning++;
    progress.innerHTML = '<span class="spinner"></span> Downloading…';

    try {
        // Use a CORS proxy since the iPhone can't do cross-origin requests directly
        // Try direct fetch first; fall back to proxy.
        let html;
        try {
            const resp = await fetch(url, {headers: {'Accept': 'text/html'}});
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            html = await resp.text();
        } catch (corsErr) {
            // Try allorigins CORS proxy
            const proxyUrl = `https://api.allorigins.win/get?url=${encodeURIComponent(url)}`;
            const resp2 = await fetch(proxyUrl);
            if (!resp2.ok) throw new Error(`Proxy HTTP ${resp2.status}`);
            const data2 = await resp2.json();
            html = data2.contents;
        }

        const today = localDateString();
        progress.textContent = '';   // the download is done: don't leave "Downloading…" showing in Settings
        closeSettings();
        finishImport(html, url, today);

        // Also offer to save as file on supported browsers
        if (window.showSaveFilePicker) {
            try {
                const fh = await window.showSaveFilePicker({
                    suggestedName: `downloaded_dictionary_${today}.html`,
                    types: [{description: 'HTML file', accept: {'text/html': ['.html']}}],
                });
                const writable = await fh.createWritable();
                await writable.write(html);
                await writable.close();
            } catch (e) { /* user cancelled save dialog -- fine */
            }
        }
    } catch (err) {
        progress.textContent = `Error: ${err.message}`;
    } finally {
        webImportsRunning--;
    }
}

// ── Clear ─────────────────────────────────────────────────────────────────────
async function clearDictionary() {
    if (!appData.entries.length) {
        alert('No dictionary is currently loaded.');
        return;
    }
    if (!confirm('Remove the stored dictionary so you can import a new one?')) return;

    // Clear all in-memory references so the JS engine can garbage-collect
    // the entry objects immediately.
    appData = {source_name: null, download_date: '', entries: []};
    currentMatches = [];

    // Await the async delete so IndexedDB is fully cleared before we return.
    // We explicitly delete the YCD records (not just overwrite them with empty
    // arrays) to ensure the storage is fully released. The JNW backup, which shares
    // the same store, is left alone.
    try {
        await clearYCDFromDB();
    } catch (e) {
        // Fallback: write empty data
        await saveData();
    }
    // Also clear localStorage fallback
    store.remove('dict_backup');

    refreshStatus();
    showMessage($('results-ycd'), 'Dictionary cleared.');
    $('count-ycd').textContent = '';
    $('search-input').value = '';
}

// ── Plug into the app ─────────────────────────────────────────────────────────
registerDict('ycd', {
    local: true,
    search: (query, opts) => searchYCD(query, opts),
    onSettingsOpen: refreshStatus,
    async init() {
        // loadData is async (IndexedDB), so wait for it before refreshing the UI.
        const loaded = await loadData();
        refreshStatus();
        if (appData.entries.length) {
            $('count-ycd').textContent = `${entryCount(appData.entries.length)} loaded`;
        }
        if (!loaded) {
            showMessage($('results-ycd'), MSG_PROMPT);
        }
        await syncYCD();
    },
});
