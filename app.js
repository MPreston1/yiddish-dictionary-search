'use strict';

// Core of the Yiddish Dictionary Search app. Load order (see index.html):
//   app.js (this file) -> ycd.js -> jnw.js -> relay.js -> ceyd.js
// This file holds what the dictionaries share (small helpers, text normalization,
// highlighting, the dictionary toggles/tabs, the search entry point, Settings shell,
// Yiddish keyboard). Each dictionary lives in its own file and plugs in through
// registerDict(). These are plain scripts, so top-level names are shared between
// the files, and onclick="..." handlers in index.html can still reach them.

// ── Small shared helpers ─────────────────────────────────────────────────────
// Used by every file (plain scripts share their top-level names).

// Shorthand for document.getElementById.
const $ = id => document.getElementById(id);

// The GitHub Pages copy hides the controls marked "pi-only" in index.html (importing
// dictionaries, exporting JNW). Anywhere else, such as the Pi, shows them.
const ON_PAGES = location.hostname.endsWith('.github.io');
if (ON_PAGES) document.querySelectorAll('.pi-only').forEach(el => el.style.display = 'none');

// localStorage that never throws. It can be unavailable or full (private browsing,
// storage turned off), and nothing kept in it is worth failing over.
const store = {
    get(key) {
        try {
            return localStorage.getItem(key);
        } catch (e) {
            return null;
        }
    },
    set(key, value) {
        try {
            localStorage.setItem(key, value);
        } catch (e) {
        }
    },
    setJSON(key, value) {
        try {
            localStorage.setItem(key, JSON.stringify(value));
        } catch (e) {
        }
    },
    remove(key) {
        try {
            localStorage.removeItem(key);
        } catch (e) {
        }
    },
};

// Messages the dictionaries show in their results area, and a helper to show one.
// `spinner` puts the "searching" spinner in front of the text.
const MSG_PROMPT = 'Type a word and tap Search.';
const MSG_NO_MATCHES = 'No matches found.';

function showMessage(container, text, {spinner = false} = {}) {
    container.innerHTML = `<p class="message">${spinner ? '<span class="spinner"></span> ' : ''}${escapeHTML(text)}</p>`;
}

// The count line shown above a dictionary's results: 1,234 matches for "word".
function matchCountText(n, query) {
    return `${n.toLocaleString()} match${n !== 1 ? 'es' : ''} for "${query}"`;
}

// A count with its noun, singular or plural: countOf(1, 'entry', 'entries') is "1 entry".
function countOf(n, one, many) {
    return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

function entryCount(n) {
    return countOf(n, 'entry', 'entries');
}

// Today's date as YYYY-MM-DD in the user's local time zone. (new Date().toISOString()
// is UTC, which rolls over to "tomorrow" in the evening for anyone west of Greenwich.)
function localDateString() {
    const d = new Date();
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// ── Unicode normalization ───────────────────────────────────────────────────
// normalizeYiddishWithMap() is the single source of truth for the normalization
// rules. It walks the original text once, left to right, and for each "chunk" it
// consumes (1 original char that expands to 2, 2 original chars that collapse to 1,
// or an ordinary passthrough char) it records both the normalized-text range and the
// original-text range that chunk came from. Callers that only need the normalized
// string use normalizeYiddish() below; callers that need to highlight matches in the
// *original* text (see highlightTokens()) use the map to convert a match found in
// normalized coordinates back to original coordinates.
//
// Why FB1F is fully decomposed: the same word ("pasekh tsvey yudn") is encoded three
// ways depending on the source: the precomposed U+FB1F, a U+05F2 ligature followed by
// a combining patah, or two plain yuds + patah typed on a keyboard. The loop only
// checks the *original* text (it never re-scans its own output), so FB1F has to go
// straight to the primitive letters for all three to reduce to the same string.
//
// Pey + dagesh is intentionally left alone, because YCD includes that dagesh. Kof +
// dagesh is folded to plain kof because YCD does not. Yod + hiriq is folded to plain
// yod so a pointed search also finds entries spelled with a bare yod (the query and
// the entry text are both normalized). Like FB1F, that letter can be encoded as the
// precomposed U+FB1D or as a yod + a separate hiriq; both reduce to the same plain yod.
//
// The maqaf (U+05BE, the Hebrew-style hyphen) is folded to an ordinary hyphen, so a
// query typed with either one matches text written with either one (JNW's own
// normalized fields do the same).

// A single character that expands (or collapses) to something else.
const NORM_EXPAND = {
    '\u05F2': '\u05D9\u05D9',          // double yod             -> yod yod
    '\uFB1F': '\u05D9\u05D9\u05B7',    // yod-yod-patah          -> yod yod patah
    '\u05F0': '\u05D5\u05D5',          // double vov             -> vov vov
    '\u05F1': '\u05D5\u05D9',          // vov-yod                -> vov yod
    '\uFB1D': '\u05D9',                // yod-with-hiriq         -> yod
    '\u05BE': '-',                     // maqaf                  -> hyphen
};

// Base letter -> the combining mark that is dropped when it directly follows it.
const NORM_DROP_MARK = {
    '\u05D1': '\u05BF',                // vet: bet + rafe
    '\u05E4': '\u05BF',                // fey: pey + rafe
    '\u05D5': '\u05BC',                // vov + dagesh ("vov melupm")
    '\u05EA': '\u05BC',                // tav + dagesh
    '\u05DB': '\u05BC',                // kof + dagesh
    '\u05D9': '\u05B4',                // yod + hiriq
    '\u05E9': '\u05C2',                // shin + sin dot
};

function normalizeYiddishWithMap(text) {
    let normalized = '';
    const chunks = []; // { normStart, normEnd, origStart, origEnd }
    let i = 0;
    while (i < text.length) {
        const c = text[i];
        let out = NORM_EXPAND[c];
        let consumed = 1;
        if (out === undefined) {
            out = c;
            const mark = NORM_DROP_MARK[c];
            if (mark && text[i + 1] === mark) consumed = 2;   // (the `mark &&` guard matters at end-of-string)
        }

        const normStart = normalized.length;
        normalized += out;
        chunks.push({normStart, normEnd: normalized.length, origStart: i, origEnd: i + consumed});
        i += consumed;
    }
    return {normalized, chunks};
}

// The same rules as one pattern, for callers that only need the normalized text (searching
// does this for every entry): a lone expanding character, or a base letter followed by the
// mark that is dropped. Built from the two tables above, so the rules still live in one
// place; normalizeYiddishWithMap() above stays the reference these must agree with.
const NORM_PATTERN = new RegExp(
    '[' + Object.keys(NORM_EXPAND).join('') + ']|' +
    Object.entries(NORM_DROP_MARK).map(([base, mark]) => base + mark).join('|'),
    'g'
);

function normalizeYiddish(text) {
    return text.replace(NORM_PATTERN, m => NORM_EXPAND[m] || m[0]);
}

// ── Punctuation folding (used by "Exact phrase") ────────────────────────────
// Makes a phrase comparison ignore punctuation, so "שם דבֿר" matches "שם־דבֿר"
// (maqaf / hyphen) and "שם⸗דבֿר" (double oblique hyphen). Meant to run on text that has
// already been through normalizeYiddish() and lower-casing.
//   - Hyphens, dashes, slashes, commas, brackets etc. (anything in Unicode's punctuation
//     classes) and whitespace all count as a word separator; a run of them becomes one space.
//   - Apostrophes, quotation marks, geresh/gershayim and bidi marks are simply dropped,
//     since they sit inside words ("don't" -> "dont", ד״ר -> דר).
//   - Leading and trailing separators are trimmed.
//   - Parentheses that hug a word, marking optional letters ("ני(ש)ט", "word(s)"), are not
//     punctuation here: the text counts as spelled both ways (with the letters, without
//     them), and a phrase matches if it matches either. Parentheses set off by spaces
//     ("(of a person)") are ordinary punctuation.
// Combining marks (niqqud etc.) are untouched, so letters keep their diacritics.
const FOLD_DROP_RE = /['\u2018\u2019\u02BC`"\u201C\u201D\u201E\u05F3\u05F4\u200E\u200F]/u;
const FOLD_SEP_RE = /[\s\p{P}]/u;

// [start, end) ranges of "optional letters" groups: a parenthesis pair with no spaces or
// nested parentheses inside, directly attached to a letter on at least one side.
const OPT_LETTER_RE = /[\p{L}\p{M}\p{N}]/u;
function optionalGroups(text) {
    const groups = [];
    if (!text.includes('(')) return groups;
    for (const m of text.matchAll(/\([^()\s]+\)/g)) {
        const start = m.index, end = start + m[0].length;
        if ((start > 0 && OPT_LETTER_RE.test(text[start - 1])) ||
            (end < text.length && OPT_LETTER_RE.test(text[end]))) groups.push([start, end]);
    }
    return groups;
}

// Returns the folded text plus, for every character of it, the index in the *input* text it
// came from, so a match found in folded text can be mapped back (see highlightTokens()).
// Optional-letters groups keep their letters (parentheses dropped), or with skipOptional
// are left out entirely.
function foldPunctWithMap(text, skipOptional = false) {
    let folded = '';
    const map = [];
    let gap = -1;   // where the current run of separators began (-1: not in a run)
    const groups = optionalGroups(text);
    let g = 0;
    let i = 0;
    for (const ch of text) {
        while (g < groups.length && i >= groups[g][1]) g++;
        const grp = g < groups.length && i >= groups[g][0] ? groups[g] : null;
        if (grp && (skipOptional || i === grp[0] || i === grp[1] - 1)) {
            // optional letters left out, or just the group's own parentheses: dropped
        } else if (FOLD_DROP_RE.test(ch)) {
            // dropped
        } else if (FOLD_SEP_RE.test(ch)) {
            if (gap < 0) gap = i;
        } else {
            if (gap >= 0 && folded) {
                folded += ' ';
                map.push(gap);
            }
            gap = -1;
            for (let k = 0; k < ch.length; k++) {
                folded += ch[k];
                map.push(i + k);
            }
        }
        i += ch.length;
    }
    return {folded, map};
}

function foldPunct(text) {
    return foldPunctWithMap(text).folded;
}

// Every folded spelling of `text` (one, or two when it has optional letters in parentheses).
function foldVariants(text) {
    const a = foldPunct(text);
    if (!text.includes('(')) return [a];
    const b = foldPunctWithMap(text, true).folded;
    return a === b ? [a] : [a, b];
}

// Finds the chunk containing a given index into the normalized string
// (0 <= idx < chunks-covered length). Used to map a match found in
// normalized coordinates back to the original text's coordinates.
function findChunkForNormIndex(chunks, idx) {
    let lo = 0, hi = chunks.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const ch = chunks[mid];
        if (idx < ch.normStart) hi = mid - 1;
        else if (idx >= ch.normEnd) lo = mid + 1;
        else return ch;
    }
    return null;
}

// ── Persistence via IndexedDB ─────────────────────────────────────────────────
// IndexedDB is far more persistent than localStorage on iOS PWAs --
// Safari does not evict it the way it does localStorage.
const IDB_NAME = 'DictionaryApp';
const IDB_STORE = 'data';
const IDB_VERSION = 1;

function openDB() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(IDB_NAME, IDB_VERSION);
        req.onupgradeneeded = e => {
            e.target.result.createObjectStore(IDB_STORE);
        };
        req.onsuccess = e => resolve(e.target.result);
        req.onerror = e => reject(e.target.error);
    });
}

// Wraps one IDBRequest in a promise.
function idbRequest(req) {
    return new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

// Reads the values stored under `keys`, as an array in the same order (a key that was
// never stored comes back undefined). The connection is always closed, even on failure.
async function idbGet(...keys) {
    const db = await openDB();
    try {
        const st = db.transaction(IDB_STORE, 'readonly').objectStore(IDB_STORE);
        return await Promise.all(keys.map(k => idbRequest(st.get(k))));
    } finally {
        db.close();
    }
}

// Runs fn(store) in one readwrite transaction (queue the puts/deletes inside it) and
// waits until the data is really committed. All-or-nothing: if fn throws, nothing is
// written. Rejects if the transaction errors or is aborted (e.g. storage quota), and
// always closes the connection.
async function idbWrite(fn) {
    const db = await openDB();
    try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        try {
            fn(tx.objectStore(IDB_STORE));
        } catch (e) {
            try {
                tx.abort();
            } catch (_) {
                // already finished: nothing left to roll back, and the real error matters more
            }
            throw e;
        }
        await new Promise((resolve, reject) => {
            tx.oncomplete = resolve;
            tx.onerror = e => reject(e.target.error);
            tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
        });
    } finally {
        db.close();
    }
}

// Shared word-boundary definition: used by both the whole-word filters and
// the whole-word highlighter, so they can't disagree about what a "word" is.
// Uses Unicode property escapes (letters, combining marks, digits) rather than
// \w, which only covers ASCII and would treat accented Latin letters and IPA
// characters (e.g. í, ə) as word boundaries.
const WB_PRE = '(?<![\\p{L}\\p{M}\\p{N}_\u0590-\u05ff\ufb1d-\ufb4f])';
const WB_POST = '(?![\\p{L}\\p{M}\\p{N}_\u0590-\u05ff\ufb1d-\ufb4f])';

function escapeRegex(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Every non-overlapping occurrence of `needle` in `haystack`, as [start, end] pairs.
// An empty needle matches nothing (it would otherwise never advance).
function indexOfAll(haystack, needle) {
    const found = [];
    if (!needle) return found;
    for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + needle.length)) {
        found.push([i, i + needle.length]);
    }
    return found;
}

// ── Dictionaries: which are pressed, which are available ──────────────────────
// Which dictionaries exist is decided by the files that are loaded: each one
// calls registerDict() (see the bottom of ycd.js, jnw.js, ceyd.js). A dictionary
// may say it is not available right now (EYD, while the relay doesn't answer).
const DICTS = [];                // ids, in display order (filled by registerDict)
const dictModules = {};          // id -> {search, available?, local?, init?, onSettingsOpen?, onSettingsClose?}
let dictOn = {};                 // what the user has pressed

// A dictionary file calls this once, at load time, to plug itself into the app.
//   search(query, opts)  runs a search and fills #results-<id> / #count-<id>
//   available()          optional; false hides the dictionary (default: always available)
//   local                optional; true if search() is synchronous and local (run after the remote ones)
//   init()               optional; called once at startup (may be async)
//   onSettingsOpen() / onSettingsClose()   optional; Settings dialog hooks
function registerDict(id, mod) {
    DICTS.push(id);
    dictModules[id] = mod;
    dictOn[id] = true;
    if (mod.onSettingsOpen || mod.onSettingsClose) {
        registerSettingsHooks({open: mod.onSettingsOpen, close: mod.onSettingsClose});
    }
}

function dictAvailable(d) {
    const m = dictModules[d];
    return !m.available || m.available();
}

// What is shown when nothing else is available: the local dictionary, which never
// depends on the network or the relay.
const FALLBACK_DICT = 'ycd';
let activeResultTab = FALLBACK_DICT;
let scopeSearchTimer = null;

function enabledDicts() {
    const on = DICTS.filter(d => dictOn[d] && dictAvailable(d));
    return on.length ? on : [FALLBACK_DICT];
}

function loadDictState() {
    try {
        const saved = JSON.parse(store.get('dictSet') || 'null');
        if (saved && typeof saved === 'object') {
            for (const d of DICTS) if (typeof saved[d] === 'boolean') dictOn[d] = saved[d];
        }
    } catch (e) {
    }
}

// Update columns, buttons and tabs to match the current state (no search).
function refreshDictUI() {
    if (!DICTS.some(d => dictOn[d] && dictAvailable(d))) dictOn[FALLBACK_DICT] = true;
    const enabled = enabledDicts();
    for (const d of DICTS) {
        $('col-' + d).classList.toggle('hidden-col', !enabled.includes(d));
    }
    store.setJSON('dictSet', dictOn);
    syncScopeUI();
}

function applyDictScope() {
    refreshDictUI();
    // Re-run the current search (if any) under the new selection. Wait until the
    // browser has painted the button/tab change first, so a press is acknowledged
    // before the (possibly slow) search starts. Rapid presses collapse into one search.
    clearTimeout(scopeSearchTimer);
    requestAnimationFrame(() => {
        scopeSearchTimer = setTimeout(doSearch, 0);
    });
}

// At least one available dictionary always stays pressed.
function toggleDict(which) {
    const next = {...dictOn, [which]: !dictOn[which]};
    if (!DICTS.some(d => next[d] && dictAvailable(d))) return;
    dictOn = next;
    applyDictScope();
}

function showResultTab(which) {
    activeResultTab = which;
    syncScopeUI();
}

// Reflect the selection in the buttons, and set up the phone tabs.
function syncScopeUI() {
    const enabled = enabledDicts();
    if (!enabled.includes(activeResultTab)) activeResultTab = enabled[0];
    $('results-columns').classList.toggle('tabs-on', enabled.length >= 2);
    for (const d of DICTS) {
        const on = enabled.includes(d);
        const isActive = activeResultTab === d;
        const toggle = $('toggle-' + d);
        toggle.hidden = !dictAvailable(d);
        toggle.setAttribute('aria-pressed', String(on));
        const tab = $('tab-' + d);
        tab.hidden = !on;
        tab.classList.toggle('active', isActive);
        tab.setAttribute('aria-selected', String(isActive));
        $('col-' + d).classList.toggle('active-tab', isActive);
    }
}

// Mirror each column's result count (just the number) into its phone tab.
function setupTabCounts() {
    for (const d of DICTS) {
        const src = $('count-' + d);
        const dst = $('tabcount-' + d);
        const update = () => {
            const m = /^([\d,]+)(?: of [\d,]+)? (?:fetched )?match/.exec(src.textContent.trim());
            dst.textContent = m ? m[1] : '';
        };
        new MutationObserver(update).observe(src, {childList: true, characterData: true, subtree: true});
        update();
    }
}

// ── Search ────────────────────────────────────────────────────────────────────
// Hands the query to every dictionary that is switched on. Remote dictionaries go
// first so their requests are under way while the (synchronous) local one runs.
function doSearch() {
    const query = $('search-input').value.trim();
    const opts = {
        wholeWord: $('whole-word').checked,
        exactPhrase: $('exact-phrase').checked,
        displayAll: $('jnw-display-all').checked,   // JNW only
    };
    const enabled = enabledDicts();
    const order = enabled.sort((a, b) => !!dictModules[a].local - !!dictModules[b].local);
    for (const d of order) dictModules[d].search(query, opts);
}

// ── Highlighting (used by YCD and JNW) ───────────────────────────────────────
// Compiled whole-word patterns, kept between calls: highlightTokens() runs once per
// paragraph with the same few tokens. (Global patterns carry a position, so it is reset
// each time one is handed out.)
const wholeWordRegexCache = new Map();

function wholeWordRegex(token) {
    let re = wholeWordRegexCache.get(token);
    if (!re) {
        if (wholeWordRegexCache.size >= 200) wholeWordRegexCache.clear();
        re = new RegExp(WB_PRE + escapeRegex(token) + WB_POST, 'gu');
        wholeWordRegexCache.set(token, re);
    }
    re.lastIndex = 0;
    return re;
}

// `ignorePunct` (the "Exact phrase" mode) matches the tokens against punctuation-folded text,
// see foldPunctWithMap(); the marks are still placed on the original characters.
function highlightTokens(text, tokens, wholeWord = false, ignorePunct = false) {
    if (!tokens || !tokens.length) return escapeHTML(text);

    // Find match positions against the normalized text (so e.g. ײ/יי and
    // בֿ/ב are treated as equivalent when matching), but keep a map back to
    // the original text so the HTML we build preserves whatever the
    // original characters actually were (e.g. a rafe diacritic that
    // normalization would otherwise have discarded).
    const normalized = normalizeYiddish(text);
    const lower = normalized.toLowerCase();
    // A few characters (the Turkish dotted İ) get longer when lower-cased, which would push every
    // match position out of line with the map back to the original text: the wrong letters would
    // be marked, or the lookup below would fail. Leave such a paragraph unmarked instead.
    if (lower.length !== normalized.length) return escapeHTML(text);
    // With ignorePunct the search runs over punctuation-folded text; foldMap turns a position in
    // that text back into a position in `lower` (so the chunk map below still applies). A query
    // that is nothing but punctuation can't be folded, so it is searched literally, as before.
    let views = [{haystack: lower, map: null}];
    if (ignorePunct) {
        const folded = tokens.map(foldPunct).filter(Boolean);
        if (folded.length) {
            tokens = folded;
            const a = foldPunctWithMap(lower);
            views = [{haystack: a.folded, map: a.map}];
            if (lower.includes('(')) {
                const b = foldPunctWithMap(lower, true);   // optional letters left out
                if (b.folded !== a.folded) views.push({haystack: b.folded, map: b.map});
            }
        }
    }
    const ranges = [];
    for (const {haystack, map} of views) {
        const found = [];
        for (const token of tokens) {
            if (wholeWord) {
                // Only highlight occurrences bounded by non-word characters, matching
                // the whole-word filter used when selecting results.
                const re = wholeWordRegex(token);
                let m;
                while ((m = re.exec(haystack)) !== null) {
                    found.push([m.index, m.index + m[0].length]);
                    if (m[0].length === 0) re.lastIndex++;
                }
            } else {
                for (const r of indexOfAll(haystack, token)) found.push(r);
            }
        }
        for (const [s, e] of found) ranges.push(map ? [map[s], map[e - 1] + 1] : [s, e]);
    }
    if (!ranges.length) return escapeHTML(text);

    // Only a paragraph that really has matches needs the character-by-character map back
    // to the original text, and building it is the costly part.
    const {chunks} = normalizeYiddishWithMap(text);

    // Map each normalized-coordinate range to original-text coordinates.
    // If a match only partially overlaps a chunk (e.g. it lands on just one
    // of the two characters an expanded ligature produced), we round
    // outward to the whole original character(s) that chunk came from,
    // since a single original character can't be half-highlighted.
    const origRanges = ranges.map(([s, e]) => {
        const startChunk = findChunkForNormIndex(chunks, s);
        const endChunk = findChunkForNormIndex(chunks, e - 1);
        return [startChunk.origStart, endChunk.origEnd];
    });

    // Merge overlapping ranges (now in original-text coordinates; rounding
    // outward above can occasionally cause new overlaps)
    origRanges.sort((a, b) => a[0] - b[0]);
    const merged = [origRanges[0]];
    for (const [s, e] of origRanges.slice(1)) {
        if (s <= merged[merged.length - 1][1])
            merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], e);
        else merged.push([s, e]);
    }

    // Build HTML from the ORIGINAL text, not the normalized text
    let html = '', pos = 0;
    for (const [s, e] of merged) {
        if (s > pos) html += escapeHTML(text.slice(pos, s));
        html += `<mark>${escapeHTML(text.slice(s, e))}</mark>`;
        pos = e;
    }
    if (pos < text.length) html += escapeHTML(text.slice(pos));
    return html;
}

function escapeHTML(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// ── Links to the dictionaries' own sites ─────────────────────────────────────
// The YCD / JNW title links can't work without a connection, so grey them out.
function updateDictLinks() {
    const offline = navigator.onLine === false;
    document.querySelectorAll('a.dict-link').forEach(a => {
        a.style.pointerEvents = offline ? 'none' : '';
        a.style.opacity = offline ? '.45' : '';
        if (offline) a.setAttribute('aria-disabled', 'true'); else a.removeAttribute('aria-disabled');
    });
}

window.addEventListener('online', updateDictLinks);
window.addEventListener('offline', updateDictLinks);
updateDictLinks();

// ── Settings dialog ───────────────────────────────────────────────────────────
// Each part with its own Settings section (the dictionaries, the relay) fills it in
// and shuts it down through hooks: registerSettingsHooks({open, close}), both optional.
// registerDict() does this for a dictionary's onSettingsOpen / onSettingsClose.
const settingsHooks = [];

function registerSettingsHooks(hooks) {
    settingsHooks.push(hooks);
}

function openSettings() {
    $('settings-overlay').classList.add('open');
    for (const h of settingsHooks) if (h.open) h.open();
}

function closeSettings() {
    for (const h of settingsHooks) if (h.close) h.close();
    $('settings-overlay').classList.remove('open');
}

// Esc closes the Settings dialog
document.addEventListener('keydown', e => {
    if (e.key === 'Escape' &&
        $('settings-overlay').classList.contains('open')) {
        e.preventDefault();
        closeSettings();
    }
});

// ── Enter key on search ───────────────────────────────────────────────────────
$('search-input').addEventListener('keydown', e => {
    if (e.key === 'Enter') doSearch();
});

// ── Yiddish typing mode (Yiddish Klal layout) ─────────────────────────────────
// Maps physical keys (event.code) to the Yiddish Klal Mac layout:
// [plain, shift, option, shift+option]. Keys not listed here type normally.
const YK_MAP = {
    KeyA: ['אַ', 'א'],
    KeyS: ['ס', 'ת'],
    KeyD: ['ד', 'דזש'],
    KeyF: ['פֿ', 'ף'],
    KeyG: ['ג', 'דזש'],
    KeyH: ['ה', 'ח'],
    KeyJ: ['ײ', 'דזש'],
    KeyK: ['ק', 'כּ'],
    KeyL: ['ל', 'ל'],
    KeyQ: ['ק', 'כּ'],
    KeyW: ['ש', 'שׂ'],
    KeyE: ['ע', 'ײ'],
    KeyR: ['ר', 'טש'],
    KeyT: ['ט', 'תּ', 'תֿ'],
    KeyY: ['ײַ', 'ױ'],
    KeyU: ['ו', 'וּ'],
    KeyI: ['י', 'יִ'],
    KeyO: ['אָ', 'ױ'],
    KeyP: ['פּ', 'פ'],
    KeyZ: ['ז', 'זש'],
    KeyX: ['כ', 'ך', 'כֿ'],
    KeyC: ['צ', 'ץ'],
    KeyV: ['װ', 'בֿ'],
    KeyB: ['ב', 'בּ'],
    KeyN: ['נ', 'ן'],
    KeyM: ['מ', 'ם'],
    Minus: ['־', '-', '–', '—'],
    Equal: ['=', '+', '⸗'],
    BracketLeft: ['[', '„', '{', '’'],
    BracketRight: [']', '“', '}', '”'],
    Backslash: ['\\', '|', '׳', '״'],
    Quote: ["'", '"', '′', '″'],
    Semicolon: [';', ':', '…']
};

let yiddishOn = store.get('yiddishTyping') === '1';
let yidLastWasTilde = false;
// Pressing one of these alone types nothing and doesn't break a "~~" pair.
const YK_MODIFIER_KEYS = new Set(['Shift', 'Alt', 'Control', 'Meta', 'CapsLock']);

// The button that switches the Yiddish keyboard on and off.
const yidBtn = $('yid-toggle');

function updateYiddishUI() {
    yidBtn.textContent = yiddishOn ? 'א' : 'A';
    yidBtn.classList.toggle('on', yiddishOn);
    yidBtn.setAttribute('aria-pressed', yiddishOn ? 'true' : 'false');
    $('search-input').classList.toggle('yid-on', yiddishOn);
    const kt = $('kb-yid-toggle');
    if (kt) {
        kt.textContent = 'Yiddish typing: ' + (yiddishOn ? 'on' : 'off');
        kt.setAttribute('aria-pressed', yiddishOn ? 'true' : 'false');
    }
    const kov = $('kb-overlay');
    if (kov && kov.classList.contains('open')) kbRender();
}

function setYiddish(on) {
    yiddishOn = on;
    store.set('yiddishTyping', on ? '1' : '0');
    updateYiddishUI();
}

function insertAtCursor(el, text) {
    let ok = false;
    try {
        ok = document.execCommand('insertText', false, text);
    } catch (e) {
    }
    if (!ok) {
        const start = el.selectionStart == null ? el.value.length : el.selectionStart;
        const end = el.selectionEnd == null ? start : el.selectionEnd;
        el.setRangeText(text, start, end, 'end');
        el.dispatchEvent(new Event('input', {bubbles: true}));
    }
}

function yiddishKeydown(e) {
    if (e.isComposing || e.ctrlKey || e.metaKey) return;

    // "~" toggles the mode; "~~" types a literal "~" and leaves the mode unchanged.
    if (e.key === '~') {
        e.preventDefault();
        if (e.repeat) return;
        setYiddish(!yiddishOn);
        if (yidLastWasTilde) insertAtCursor(e.target, '~');
        yidLastWasTilde = !yidLastWasTilde;
        return;
    }

    if (YK_MODIFIER_KEYS.has(e.key)) return;
    yidLastWasTilde = false;

    // Caps Lock types plain Latin, as in the Mac layout.
    if (!yiddishOn || e.getModifierState('CapsLock')) return;

    const m = YK_MAP[e.code];
    if (!m) return;
    const out = m[(e.altKey ? 2 : 0) + (e.shiftKey ? 1 : 0)];
    if (!out) return;
    e.preventDefault();
    insertAtCursor(e.target, out);
}

$('search-input').addEventListener('keydown', yiddishKeydown);

yidBtn.addEventListener('mousedown', e => e.preventDefault()); // keep focus in the box
yidBtn.addEventListener('click', () => {
    setYiddish(!yiddishOn);
    $('search-input').focus();
});
updateYiddishUI();

// ── Yiddish keyboard layout viewer ────────────────────────────────────────────
// A picture of the Yiddish Klal layout, drawn straight from YK_MAP so it can never
// drift out of sync with what the keyboard actually types. Shift and Alt/Option
// can be toggled on screen (or held on a real keyboard while it is open), and a
// tap on a key types its letter into the search box.
const KB_ROWS = [
    ['Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9', 'Digit0', 'Minus', 'Equal'],
    ['KeyQ', 'KeyW', 'KeyE', 'KeyR', 'KeyT', 'KeyY', 'KeyU', 'KeyI', 'KeyO', 'KeyP', 'BracketLeft', 'BracketRight', 'Backslash'],
    ['KeyA', 'KeyS', 'KeyD', 'KeyF', 'KeyG', 'KeyH', 'KeyJ', 'KeyK', 'KeyL', 'Semicolon', 'Quote'],
    ['KeyZ', 'KeyX', 'KeyC', 'KeyV', 'KeyB', 'KeyN', 'KeyM']
];
const KB_ROW_INDENT = ['0', '3%', '6%', '10%'];
const KB_LATIN = {
    Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']',
    Backslash: '\\', Semicolon: ';', Quote: "'"
};
const KB_SHIFT_DIGITS = ')!@#$%^&*(';
let kbShift = false, kbAlt = false, kbBuilt = false;

function kbLatinLabel(code) {
    if (code.startsWith('Key')) return code.slice(3);
    if (code.startsWith('Digit')) return code.slice(5);
    return KB_LATIN[code] || '';
}

// Standard US layout for the non-letter keys: [plain, shift].
const KB_LATIN_PUNCT = {
    Minus: ['-', '_'], Equal: ['=', '+'], BracketLeft: ['[', '{'], BracketRight: [']', '}'],
    Backslash: ['\\', '|'], Semicolon: [';', ':'], Quote: ["'", '"']
};

// What a key types with the current Shift/Alt state: {text, yid}. With Yiddish typing
// off it is the standard English layout. With it on, keys with no Yiddish entry type
// plain Latin, exactly as yiddishKeydown() lets them through.
function kbOutput(code) {
    if (yiddishOn) {
        const m = YK_MAP[code];
        const out = m && m[(kbAlt ? 2 : 0) + (kbShift ? 1 : 0)];
        if (out) return {text: out, yid: true};
        if (kbAlt) return {text: '', yid: false};
    }
    if (code.startsWith('Key')) {
        const c = code.slice(3);
        return {text: kbShift ? c : c.toLowerCase(), yid: false};
    }
    if (code.startsWith('Digit')) {
        const d = Number(code.slice(5));
        return {text: kbShift ? KB_SHIFT_DIGITS[d] : String(d), yid: false};
    }
    const p = KB_LATIN_PUNCT[code];
    return {text: p ? p[kbShift ? 1 : 0] : '', yid: false};
}

function kbBuild() {
    const host = $('kb-rows');
    host.textContent = '';
    KB_ROWS.forEach((codes, i) => {
        const row = document.createElement('div');
        row.className = 'kb-row';
        row.style.paddingLeft = KB_ROW_INDENT[i];
        for (const code of codes) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'kb-key';
            btn.dataset.code = code;
            const latin = document.createElement('span');
            latin.className = 'kb-latin';
            latin.textContent = kbLatinLabel(code);
            const glyph = document.createElement('span');
            glyph.className = 'kb-glyph';
            glyph.dir = 'rtl';
            glyph.lang = 'yi';
            btn.append(latin, glyph);
            row.appendChild(btn);
        }
        host.appendChild(row);
    });
    kbBuilt = true;
}

function kbRender() {
    $('kb-shift').setAttribute('aria-pressed', String(kbShift));
    $('kb-alt').setAttribute('aria-pressed', String(kbAlt && yiddishOn));
    $('kb-alt').disabled = !yiddishOn;
    $('kb-rows').classList.toggle('latin', !yiddishOn);
    $('kb-title').textContent = (yiddishOn ? 'Yiddish' : 'English') + ' keyboard layout';
    for (const btn of $('kb-rows').querySelectorAll('.kb-key')) {
        const o = kbOutput(btn.dataset.code);
        const g = btn.querySelector('.kb-glyph');
        g.textContent = o.text;
        g.dir = yiddishOn ? 'rtl' : 'ltr';
        g.lang = yiddishOn ? 'yi' : 'en';
        btn.classList.toggle('dim', yiddishOn && !o.yid);
        btn.classList.toggle('empty', !o.text);
        btn.dataset.out = o.text;
    }
}

// The pop-up has its own text box that mirrors the search box, so typing works
// while it is open (the pop-up covers the real one).
const kbInput = $('kb-input');
const kbFinePointer = () => window.matchMedia && matchMedia('(pointer: fine)').matches;

function kbSyncToSearch() {
    const el = $('search-input');
    el.value = kbInput.value;
    el.dispatchEvent(new Event('input', {bubbles: true}));
}

function kbInsert(text) {
    const start = kbInput.selectionStart == null ? kbInput.value.length : kbInput.selectionStart;
    const end = kbInput.selectionEnd == null ? start : kbInput.selectionEnd;
    kbInput.setRangeText(text, start, end, 'end');
    kbInput.dispatchEvent(new Event('input', {bubbles: true}));
    if (kbFinePointer()) kbInput.focus();
}

function kbBackspace() {
    const start = kbInput.selectionStart == null ? kbInput.value.length : kbInput.selectionStart;
    const end = kbInput.selectionEnd == null ? start : kbInput.selectionEnd;
    if (start !== end) kbInput.setRangeText('', start, end, 'end');
    else if (start > 0) kbInput.setRangeText('', start - 1, start, 'end');
    kbInput.dispatchEvent(new Event('input', {bubbles: true}));
    if (kbFinePointer()) kbInput.focus();
}

function openKeyboardLayout() {
    if (!kbBuilt) kbBuild();
    kbRender();
    kbInput.value = $('search-input').value;
    $('kb-overlay').classList.add('open');
    // On a computer, start typing straight away; on a phone, don't pop up the system keyboard.
    if (kbFinePointer()) {
        kbInput.focus();
        kbInput.setSelectionRange(kbInput.value.length, kbInput.value.length);
    }
}

function closeKeyboardLayout() {
    $('kb-overlay').classList.remove('open');
    if (kbFinePointer()) $('search-input').focus();
}

kbInput.addEventListener('input', kbSyncToSearch);
kbInput.addEventListener('keydown', yiddishKeydown);   // same Yiddish typing as the search box
kbInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
        closeKeyboardLayout();
        doSearch();
    }
});
$('kb-yid-toggle').addEventListener('click', () => {
    setYiddish(!yiddishOn);
    if (kbFinePointer()) kbInput.focus();
});

$('kb-shift').addEventListener('click', () => {
    kbShift = !kbShift;
    kbRender();
});
$('kb-alt').addEventListener('click', () => {
    kbAlt = !kbAlt;
    kbRender();
});
$('kb-backspace').addEventListener('click', kbBackspace);
$('kb-rows').addEventListener('click', e => {
    const btn = e.target.closest('.kb-key');
    if (btn && btn.dataset.out) kbInsert(btn.dataset.out);
});
// Tapping the dimmed backdrop closes it.
$('kb-overlay').addEventListener('click', e => {
    if (e.target === $('kb-overlay')) closeKeyboardLayout();
});
// While it is open: Esc closes, and holding Shift / Alt on a real keyboard
// switches the picture to match.
function kbOnKey(e) {
    if (!$('kb-overlay').classList.contains('open')) return;
    if (e.type === 'keydown' && e.key === 'Escape') {
        e.preventDefault();
        closeKeyboardLayout();
        return;
    }
    if (e.key === 'Shift' || e.key === 'Alt') {
        kbShift = e.shiftKey;
        kbAlt = e.altKey;
        kbRender();
    }
}
document.addEventListener('keydown', kbOnKey);
document.addEventListener('keyup', kbOnKey);

// ── Init ──────────────────────────────────────────────────────────────────────
// Runs once every script has loaded (so every dictionary has registered). Restores
// the last-used dictionary selection and shows/hides columns accordingly, without
// triggering a search; then lets each dictionary load its own data.
function startApp() {
    loadDictState();
    refreshDictUI();
    setupTabCounts();
    for (const d of DICTS) {
        const m = dictModules[d];
        if (m.init) Promise.resolve(m.init()).catch(e => console.warn(d + ' init failed:', e));
    }
}
document.addEventListener('DOMContentLoaded', startApp);
