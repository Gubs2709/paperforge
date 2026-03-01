/* ═══════════════════════════════════════════════════════════════
   PaperForge v2 — app.js
   Full-featured research paper editor with IEEE-style preview
   ═══════════════════════════════════════════════════════════════ */

// ─── State ───
const state = {
    blocks: [],
    dragIndex: null,
    meta: {
        title: '',
        authors: '',
        affiliation: '',
        corresponding: '',
        keywords: '',
        abstract: ''
    },
    style: {
        template: 'ieee',
        columns: 2,
        bodyFont: "'Times New Roman', Times, serif",
        headingFont: "Arial, Helvetica, sans-serif",
        bodySize: '10px',
        accentColor: '#1DAF49',
        textColor: '#000000',
        subheadColor: '#58595B',
        numbering: 'roman',
        dropCap: true,
        justify: true
    },
    zoom: 100
};

const API_BASE = window.location.port === '5000' ? '' : 'http://localhost:5000';

// ═══════════════════════════════════════════════════════════════
//  PERFORMANCE — debounce / throttle / requestAnimationFrame
// ═══════════════════════════════════════════════════════════════

function debounce(fn, ms) {
    let timer;
    return function (...args) {
        clearTimeout(timer);
        timer = setTimeout(() => fn.apply(this, args), ms);
    };
}

function throttleRAF(fn) {
    let queued = false;
    return function (...args) {
        if (queued) return;
        queued = true;
        requestAnimationFrame(() => { queued = false; fn.apply(this, args); });
    };
}

// Debounced version of renderPreview — use for typing, slider, etc.
let _renderQueued = false;
function schedulePreviewRender() {
    if (_renderQueued) return;
    _renderQueued = true;
    requestAnimationFrame(() => { _renderQueued = false; renderPreview(); });
}

const debouncedPreview = debounce(() => renderPreview(), 150);

// ═══════════════════════════════════════════════════════════════
//  COMPILE-ON-DEMAND — no auto-render, user presses Compile
// ═══════════════════════════════════════════════════════════════

let _previewStale = false;
function markPreviewStale() {
    if (_previewStale) return;
    _previewStale = true;
    const badge = document.getElementById('staleBadge');
    if (badge) badge.style.display = '';
    const btn = document.getElementById('compilePreviewBtn');
    if (btn) btn.classList.add('pulse-compile');
}
function clearPreviewStale() {
    _previewStale = false;
    const badge = document.getElementById('staleBadge');
    if (badge) badge.style.display = 'none';
    const btn = document.getElementById('compilePreviewBtn');
    if (btn) btn.classList.remove('pulse-compile');
}
function compilePreview() {
    renderPreview();
    clearPreviewStale();
    showStatus('Preview compiled', 'success', 1200);
}

// ═══════════════════════════════════════════════════════════════
//  RENDER CACHES — avoid re-computing unchanged blocks
// ═══════════════════════════════════════════════════════════════

/** Blob-URL cache for base64 images — decode once, reuse forever */
const _blobUrls = new Map();
function imageBlobUrl(base64) {
    if (!base64) return '';
    let url = _blobUrls.get(base64);
    if (url) return url;
    try {
        const bin = atob(base64);
        const arr = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        url = URL.createObjectURL(new Blob([arr], { type: 'image/png' }));
    } catch {
        url = `data:image/png;base64,${base64}`;
    }
    _blobUrls.set(base64, url);
    return url;
}

/** Markdown parse cache — same content string → same HTML */
const _mdCache = new Map();
function cachedParse(md) {
    if (!md) return '';
    let html = _mdCache.get(md);
    if (html === undefined) {
        html = marked.parse(md);
        _mdCache.set(md, html);
        if (_mdCache.size > 500) _mdCache.delete(_mdCache.keys().next().value);
    }
    return html;
}

/** KaTeX render cache — same LaTeX → same HTML string */
const _katexCache = new Map();
function cachedKatex(latex) {
    if (!latex) return '';
    let html = _katexCache.get(latex);
    if (html === undefined) {
        try { html = katex.renderToString(latex, { displayMode: true, throwOnError: false }); }
        catch { html = esc(latex); }
        _katexCache.set(latex, html);
        if (_katexCache.size > 200) _katexCache.delete(_katexCache.keys().next().value);
    }
    return html;
}

// ═══════════════════════════════════════════════════════════════
//  UNDO / REDO  — tracks blocks, meta, and style
// ═══════════════════════════════════════════════════════════════

const MAX_HISTORY = 100;
const history = [];    // array of snapshots
let historyIndex = -1; // points to current snapshot
let _skipSnapshot = false; // flag to avoid recursive snapshots during restore

/** Shallow-clone state — block properties are all primitives (strings/numbers/bools)
 *  so spread is a correct deep-enough clone.  Avoids serialising megabytes of base64. */
function _cloneState() {
    return {
        blocks: state.blocks.map(b => ({ ...b })),
        meta: { ...state.meta },
        style: { ...state.style }
    };
}

/** Call BEFORE any mutation to save the current state */
function saveSnapshot() {
    if (_skipSnapshot) return;
    // Discard any redo-future beyond current pointer
    history.length = historyIndex + 1;
    history.push(_cloneState());
    if (history.length > MAX_HISTORY) history.shift();
    historyIndex = history.length - 1;
    _updateUndoRedoButtons();
}

/** Restore state from a history snapshot */
function _restoreSnapshot(snapshot) {
    _skipSnapshot = true;
    state.blocks = snapshot.blocks.map(b => ({ ...b }));
    state.meta = { ...snapshot.meta };
    state.style = { ...snapshot.style };
    hydrateMetaInputs();
    hydrateStyleInputs();
    syncStyleFromInputs();
    renderBlocks();
    renderPreview();
    clearPreviewStale();
    _skipSnapshot = false;
}

function undo() {
    if (historyIndex <= 0) { showStatus('Nothing to undo', 'error', 1500); return; }
    historyIndex--;
    _restoreSnapshot(history[historyIndex]);
    _updateUndoRedoButtons();
    showStatus('Undo', 'success', 1200);
}

function redo() {
    if (historyIndex >= history.length - 1) { showStatus('Nothing to redo', 'error', 1500); return; }
    historyIndex++;
    _restoreSnapshot(history[historyIndex]);
    _updateUndoRedoButtons();
    showStatus('Redo', 'success', 1200);
}

function _updateUndoRedoButtons() {
    const undoBtn = document.getElementById('undoBtn');
    const redoBtn = document.getElementById('redoBtn');
    if (undoBtn) undoBtn.disabled = historyIndex <= 0;
    if (redoBtn) redoBtn.disabled = historyIndex >= history.length - 1;
    const badge = document.getElementById('undoCount');
    if (badge) badge.textContent = historyIndex > 0 ? `${historyIndex}` : '';
}

// Keyboard shortcuts: Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z
document.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
    else if (mod && (e.key === 'y' || (e.key === 'z' && e.shiftKey))) { e.preventDefault(); redo(); }
});

// Save initial empty state
history.push(_cloneState());
historyIndex = 0;

// ─── DOM refs ───
const $ = (id) => document.getElementById(id);
const ipynbInput = $('ipynbInput');
const fileDrop = $('fileDrop');
const projectInput = $('projectInput');
const uploadProjectBtn = $('uploadProjectBtn');
const autoStructureBtn = $('autoStructureBtn');
const addBlockBtn = $('addBlockBtn');
const downloadLatexBtn = $('downloadLatexBtn');
const downloadPdfBtn = $('downloadPdfBtn');
const compileLatexBtn = $('compileLatexBtn');
const downloadProjectBtn = $('downloadProjectBtn');
const blocksContainer = $('blocksContainer');
const blockTemplate = $('blockTemplate');
const blockCount = $('blockCount');
const paperPreview = $('paperPreview');
const statusText = $('statusText');
const zoomLevel = $('zoomLevel');

// Metadata inputs
const metaInputs = {
    title: $('paperTitle'),
    authors: $('paperAuthors'),
    affiliation: $('paperAffiliation'),
    corresponding: $('paperCorresponding'),
    keywords: $('paperKeywords'),
    abstract: $('paperAbstract')
};

// Style inputs
const styleInputs = {
    template: $('templateSelect'),
    columns: $('columnsSelect'),
    bodyFont: $('bodyFontSelect'),
    headingFont: $('headingFontSelect'),
    bodySize: $('bodySizeSelect'),
    accentColor: $('accentColor'),
    textColor: $('textColor'),
    subheadColor: $('subheadColor'),
    numbering: $('numberingStyle'),
    dropCap: $('dropCapCheck'),
    justify: $('justifyCheck')
};

// ─── Wire metadata inputs (with undo snapshots) ───
Object.keys(metaInputs).forEach((key) => {
    const el = metaInputs[key];
    if (!el) return;
    el.addEventListener('focus', () => { saveSnapshot(); });
    el.addEventListener('input', () => {
        state.meta[key] = el.value;
        markPreviewStale();
    });
});

// ─── Wire style inputs ───
function syncStyleFromInputs() {
    state.style.template = styleInputs.template.value;
    state.style.columns = Number(styleInputs.columns.value);
    state.style.bodyFont = styleInputs.bodyFont.value;
    state.style.headingFont = styleInputs.headingFont.value;
    state.style.bodySize = styleInputs.bodySize.value;
    state.style.accentColor = styleInputs.accentColor.value;
    state.style.textColor = styleInputs.textColor.value;
    state.style.subheadColor = styleInputs.subheadColor.value;
    state.style.numbering = styleInputs.numbering.value;
    state.style.dropCap = styleInputs.dropCap.checked;
    state.style.justify = styleInputs.justify.checked;
}

// Template presets
const PRESETS = {
    ieee: {
        columns: 2, bodyFont: "'Times New Roman', Times, serif",
        headingFont: "Arial, Helvetica, sans-serif", bodySize: '10px',
        accentColor: '#1DAF49', textColor: '#000000', subheadColor: '#58595B',
        numbering: 'roman', dropCap: true, justify: true
    },
    acm: {
        columns: 1, bodyFont: "'Palatino Linotype', Palatino, serif",
        headingFont: "'Palatino Linotype', Palatino, serif", bodySize: '11px',
        accentColor: '#1a1a1a', textColor: '#000000', subheadColor: '#333333',
        numbering: 'arabic', dropCap: false, justify: true
    },
    plain: {
        columns: 1, bodyFont: "'Times New Roman', Times, serif",
        headingFont: "'Times New Roman', Times, serif", bodySize: '12px',
        accentColor: '#000000', textColor: '#000000', subheadColor: '#000000',
        numbering: 'arabic', dropCap: false, justify: false
    }
};

styleInputs.template.addEventListener('change', () => {
    saveSnapshot();
    const preset = PRESETS[styleInputs.template.value];
    if (preset) {
        Object.assign(state.style, preset);
        hydrateStyleInputs();
    }
    syncStyleFromInputs();
    renderPreview();
    clearPreviewStale();
});

Object.values(styleInputs).forEach((el) => {
    if (!el || el === styleInputs.template) return;
    el.addEventListener('change', () => {
        saveSnapshot();
        styleInputs.template.value = 'custom';
        syncStyleFromInputs();
        markPreviewStale();
    });
    el.addEventListener('input', () => {
        styleInputs.template.value = 'custom';
        syncStyleFromInputs();
        markPreviewStale();
    });
});

function hydrateStyleInputs() {
    const s = state.style;
    styleInputs.columns.value = String(s.columns);
    styleInputs.bodyFont.value = s.bodyFont;
    styleInputs.headingFont.value = s.headingFont;
    styleInputs.bodySize.value = s.bodySize;
    styleInputs.accentColor.value = s.accentColor;
    styleInputs.textColor.value = s.textColor;
    styleInputs.subheadColor.value = s.subheadColor;
    styleInputs.numbering.value = s.numbering;
    styleInputs.dropCap.checked = s.dropCap;
    styleInputs.justify.checked = s.justify;
}

// ─── Zoom ───
$('zoomInBtn').addEventListener('click', () => { state.zoom = Math.min(200, state.zoom + 10); applyZoom(); });
$('zoomOutBtn').addEventListener('click', () => { state.zoom = Math.max(50, state.zoom - 10); applyZoom(); });

function applyZoom() {
    zoomLevel.textContent = `${state.zoom}%`;
    // Let _autoZoomPreview do the actual scaling so auto-fit and manual zoom combine
    _autoZoomPreview();
}

// ─── File drop ───
fileDrop.addEventListener('dragover', (e) => { e.preventDefault(); fileDrop.classList.add('dragover'); });
fileDrop.addEventListener('dragleave', () => { fileDrop.classList.remove('dragover'); });
fileDrop.addEventListener('drop', (e) => {
    e.preventDefault();
    fileDrop.classList.remove('dragover');
    const file = e.dataTransfer?.files?.[0];
    if (file && file.name.endsWith('.ipynb')) {
        handleNotebookFile(file);
    }
});

ipynbInput.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) handleNotebookFile(file);
});

async function handleNotebookFile(file) {
    saveSnapshot();
    // Try server
    try {
        showStatus('Uploading…', 'working');
        const form = new FormData();
        form.append('notebook', file);
        const resp = await fetch(`${API_BASE}/api/upload`, { method: 'POST', body: form });
        if (resp.ok) {
            const data = await resp.json();
            state.blocks = data.blocks;
            if (!state.meta.title) state.meta.title = data.meta.title || '';
            hydrateMetaInputs();
            renderBlocks();
            renderPreview();
            clearPreviewStale();
            showStatus('Notebook loaded — preview compiled', 'success', 2500);
            return;
        }
    } catch { /* fallback */ }

    // Client fallback
    try {
        const notebook = JSON.parse(await file.text());
        importNotebook(notebook, file.name.replace(/\.ipynb$/i, ''));
        showStatus('Notebook loaded (offline)', 'success', 2500);
    } catch {
        alert('Invalid notebook file.');
    }
}

// ─── Project save/load ───
uploadProjectBtn.addEventListener('click', () => projectInput.click());
projectInput.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    saveSnapshot();
    try {
        const data = JSON.parse(await file.text());
        state.blocks = data.blocks || [];
        state.meta = { ...state.meta, ...data.meta };
        if (data.style) { Object.assign(state.style, data.style); hydrateStyleInputs(); }
        hydrateMetaInputs();
        renderBlocks();
        renderPreview();
        clearPreviewStale();
        showStatus('Project loaded', 'success', 2000);
    } catch { alert('Invalid project file.'); }
});

downloadProjectBtn.addEventListener('click', () => {
    const payload = JSON.stringify({ meta: state.meta, blocks: state.blocks, style: state.style }, null, 2);
    downloadFile(`${safeName(state.meta.title || 'paperforge')}.pfproj.json`, payload, 'application/json');
});

// ─── Auto-structure ───
autoStructureBtn.addEventListener('click', () => {
    saveSnapshot();
    state.blocks = autoStructure(state.blocks);
    renderBlocks();
    markPreviewStale();
    showStatus('Sections restructured — press Compile', 'success', 2000);
});

// ─── Add block ───
addBlockBtn.addEventListener('click', () => {
    saveSnapshot();
    state.blocks.push({
        id: crypto.randomUUID(),
        title: 'New Section',
        type: 'text',
        content: '',
        sizePercent: 100
    });
    renderBlocks();
    markPreviewStale();
});

// ─── Compile Preview button ───
$('compilePreviewBtn')?.addEventListener('click', compilePreview);

// Keyboard shortcut: Ctrl+Enter to compile
document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        compilePreview();
    }
});

// ─── Undo / Redo buttons ───
$('undoBtn')?.addEventListener('click', undo);
$('redoBtn')?.addEventListener('click', redo);

// ─── LaTeX download ───
downloadLatexBtn.addEventListener('click', () => {
    const tex = buildLatex();
    downloadFile(`${safeName(state.meta.title || 'paper')}.tex`, tex, 'text/plain');
});

// ─── Shared compile helper — animated progress + error detail ─────────────
async function _compileToPdf(btn, tex, figures, filename) {
    btn.disabled = true;

    // Determine how many pdflatex passes the server will run (mirrors server logic)
    const hasCitations = /\\cite\{/.test(tex);
    const hasRefs = /\\(?:ref|label|eqref)\{/.test(tex);
    const passes = hasCitations ? 3 : (hasRefs ? 2 : 1);

    // Animated progress steps based on expected passes
    const steps = [
        { msg: 'Generating LaTeX\u2026', delay: 0 },
        { msg: 'Uploading to server\u2026', delay: 300 },
        { msg: 'Compiling (pass 1)\u2026', delay: 1200 },
        ...(passes >= 2 ? [{ msg: 'Resolving references\u2026', delay: 5000 }] : []),
        ...(passes >= 3 ? [{ msg: 'Finalising bibliography\u2026', delay: 9500 }] : []),
        { msg: 'Building PDF\u2026', delay: passes >= 3 ? 14000 : passes === 2 ? 9000 : 4500 },
    ];

    const timers = steps.map(s => setTimeout(() => showStatus(s.msg, 'working'), s.delay));

    try {
        const resp = await fetch(`${API_BASE}/api/compile-latex`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ tex, title: filename, figures }),
        });
        timers.forEach(clearTimeout);
        if (!resp.ok) {
            let errData = {};
            try { errData = await resp.json(); } catch { /* ignore */ }
            const msg = errData.error || `HTTP ${resp.status}`;
            const log = errData.log || errData.stdout || '';
            console.error('[PaperForge] LaTeX compile failed:', msg);
            if (log) console.error('[PaperForge] LaTeX errors:\n', log);
            console.info('[PaperForge] Generated .tex:\n', tex);
            throw new Error(msg + (log ? ' — see F12 console for LaTeX error details' : ''));
        }
        showStatus('Downloading PDF\u2026', 'working');
        triggerBlobDownload(await resp.blob(), `${safeName(filename)}.pdf`);
        showStatus(`\u2705 PDF ready!`, 'success', 4000);
    } catch (err) {
        timers.forEach(clearTimeout);
        showStatus(`PDF failed: ${err.message}`, 'error', 8000);
        console.error('[PaperForge] PDF error:', err);
    } finally {
        btn.disabled = false;
    }
}

function _gatherFigures() {
    const figures = {};
    state.blocks.forEach((b) => {
        if (b.type === 'figure' && b.imageData)
            figures[`fig_${(b.id || '').slice(0, 8)}.png`] = b.imageData;
    });
    return figures;
}

// ─── PDF Export (now via LaTeX compilation) ───
downloadPdfBtn.addEventListener('click', () => {
    _compileToPdf(downloadPdfBtn, buildLatex(), _gatherFigures(), state.meta.title || 'paper');
});

// ─── Compile LaTeX ───
compileLatexBtn.addEventListener('click', () => {
    _compileToPdf(compileLatexBtn, buildLatex(), _gatherFigures(), state.meta.title || 'paper');
});

// ═══════════════════════════════════════════════════════════════
//  NOTEBOOK IMPORT
// ═══════════════════════════════════════════════════════════════

function importNotebook(notebook, defaultTitle) {
    const cells = Array.isArray(notebook.cells) ? notebook.cells : [];
    state.meta.title = state.meta.title || titleCase(defaultTitle.replace(/[_-]+/g, ' '));
    state.blocks = cells.flatMap((cell, i) => convertCellToBlocks(cell, i));
    hydrateMetaInputs();
    renderBlocks();
    renderPreview();
    clearPreviewStale();
}

function convertCellToBlocks(cell, idx) {
    const src = normSource(cell.source);
    if (cell.cell_type === 'markdown') {
        const h = src.match(/^#+\s+(.+)$/m);
        return [{ id: uid(), title: h ? h[1].trim() : `Section ${idx + 1}`, type: 'text', content: src }];
    }
    if (cell.cell_type === 'code') {
        const blks = [{ id: uid(), title: `Code ${idx + 1}`, type: 'code', content: src }];
        (cell.outputs || []).forEach((out, oi) => {
            const img = out?.data?.['image/png'];
            if (img) {
                blks.push({ id: uid(), title: `Figure ${idx + 1}.${oi + 1}`, type: 'figure', content: '', imageData: normSource(img), caption: `Output of cell ${idx + 1}`, fixedPlacement: true });
                return;
            }
            const txt = normOutputText(out);
            if (txt) blks.push({ id: uid(), title: `Output ${idx + 1}.${oi + 1}`, type: 'code', content: txt });
        });
        return blks;
    }
    return [];
}

function normSource(s) { return Array.isArray(s) ? s.join('') : String(s || ''); }
function normOutputText(o) {
    if (!o) return '';
    const t = o.text;
    if (Array.isArray(t)) return t.join('');
    if (typeof t === 'string') return t;
    const p = o?.data?.['text/plain'];
    if (Array.isArray(p)) return p.join('');
    if (typeof p === 'string') return p;
    return '';
}

function uid() { return crypto.randomUUID(); }

function hydrateMetaInputs() {
    Object.keys(metaInputs).forEach((k) => {
        if (metaInputs[k]) metaInputs[k].value = state.meta[k] || '';
    });
}

// ═══════════════════════════════════════════════════════════════
//  BLOCK EDITOR
// ═══════════════════════════════════════════════════════════════

function renderBlocks() {
    blocksContainer.innerHTML = '';
    state.blocks.forEach((block, index) => {
        const frag = blockTemplate.content.cloneNode(true);
        const card = frag.querySelector('.block');
        const titleIn = frag.querySelector('.block-title');
        const typeSelect = frag.querySelector('.block-type');
        const removeBtn = frag.querySelector('.remove-btn');
        const moveUpBtn = frag.querySelector('.move-up-btn');
        const moveDownBtn = frag.querySelector('.move-down-btn');
        const body = frag.querySelector('.block-body');

        card.dataset.index = String(index);
        titleIn.value = block.title;
        typeSelect.value = block.type;

        titleIn.addEventListener('focus', () => { saveSnapshot(); });
        titleIn.addEventListener('input', () => { block.title = titleIn.value; markPreviewStale(); });
        typeSelect.addEventListener('change', () => { saveSnapshot(); block.type = typeSelect.value; renderBlocks(); markPreviewStale(); });
        removeBtn.addEventListener('click', () => { saveSnapshot(); state.blocks.splice(index, 1); renderBlocks(); markPreviewStale(); });

        moveUpBtn.addEventListener('click', () => {
            if (index > 0) { saveSnapshot();[state.blocks[index - 1], state.blocks[index]] = [state.blocks[index], state.blocks[index - 1]]; renderBlocks(); markPreviewStale(); }
        });
        moveDownBtn.addEventListener('click', () => {
            if (index < state.blocks.length - 1) { saveSnapshot();[state.blocks[index], state.blocks[index + 1]] = [state.blocks[index + 1], state.blocks[index]]; renderBlocks(); markPreviewStale(); }
        });

        attachBodyEditor(body, block);
        attachDragAndDrop(card, index);

        // ── Resize bar ──
        const resizeBar = card.querySelector('.block-resize-bar');
        const slider = card.querySelector('.block-size-slider');
        const resizeVal = card.querySelector('.resize-value');
        const resetBtn = card.querySelector('.resize-reset-btn');
        const fullwidthCb = card.querySelector('.block-fullwidth-cb');
        // Show resize bar for types that benefit from resizing
        if (['figure', 'text', 'heading', 'code', 'table', 'equation', 'references'].includes(block.type)) {
            resizeBar.style.display = '';
            const defaultSize = block.type === 'figure' ? 100 : 100;
            const pct = block.sizePercent ?? defaultSize;
            slider.value = pct;
            resizeVal.textContent = pct + '%';
            fullwidthCb.checked = !!block.fullWidth;
            if (block.type === 'figure') {
                slider.min = '10'; slider.max = '200';
            } else {
                slider.min = '50'; slider.max = '200';
            }
            slider.addEventListener('input', () => {
                const v = Number(slider.value);
                resizeVal.textContent = v + '%';
                block.sizePercent = v;
                _patchPreviewBlockSize(index, block);   // lightweight patch only
            });
            slider.addEventListener('change', () => {
                markPreviewStale();   // full compile needed for perfect render
            });
            slider.addEventListener('mousedown', () => { saveSnapshot(); });
            fullwidthCb.addEventListener('change', () => {
                saveSnapshot();
                block.fullWidth = fullwidthCb.checked;
                markPreviewStale();
            });
            resetBtn.addEventListener('click', () => {
                saveSnapshot();
                delete block.sizePercent;
                slider.value = defaultSize;
                resizeVal.textContent = defaultSize + '%';
                markPreviewStale();
            });
        }

        // ── Per-block font size & color ──
        const fontSizeInput = card.querySelector('.block-font-size-input');
        const colorInput = card.querySelector('.block-color-input');
        const colorResetBtn = card.querySelector('.color-reset-btn');

        if (fontSizeInput) {
            fontSizeInput.value = block.blockFontSize || '';
            fontSizeInput.addEventListener('focus', () => { saveSnapshot(); });
            fontSizeInput.addEventListener('input', () => {
                const v = fontSizeInput.value ? Number(fontSizeInput.value) : null;
                block.blockFontSize = v;
                markPreviewStale();
            });
        }
        if (colorInput) {
            colorInput.value = block.blockColor || '#000000';
            colorInput.addEventListener('input', () => {
                block.blockColor = colorInput.value;
                markPreviewStale();
            });
            colorInput.addEventListener('focus', () => { saveSnapshot(); });
        }
        if (colorResetBtn) {
            colorResetBtn.addEventListener('click', () => {
                saveSnapshot();
                delete block.blockColor;
                if (colorInput) colorInput.value = '#000000';
                markPreviewStale();
            });
        }

        blocksContainer.appendChild(frag);
    });
    blockCount.textContent = `${state.blocks.length} blocks`;
}

function attachBodyEditor(container, block) {
    container.innerHTML = '';

    if (block.type === 'figure') {
        if (block.imageData) {
            const img = document.createElement('img');
            img.className = 'block-image';
            img.src = imageBlobUrl(block.imageData);
            container.appendChild(img);
        }
        // Allow uploading a new image
        const fileBtn = document.createElement('input');
        fileBtn.type = 'file';
        fileBtn.accept = 'image/*';
        fileBtn.style.fontSize = '0.8rem';
        fileBtn.addEventListener('change', async (e) => {
            const f = e.target.files?.[0];
            if (!f) return;
            saveSnapshot();
            const reader = new FileReader();
            reader.onload = () => {
                block.imageData = reader.result.split(',')[1]; // base64
                renderBlocks();
                markPreviewStale();
            };
            reader.readAsDataURL(f);
        });
        container.appendChild(fileBtn);

        const caption = document.createElement('textarea');
        caption.placeholder = 'Figure caption…';
        caption.value = block.caption || '';
        caption.rows = 2;
        caption.addEventListener('focus', () => { saveSnapshot(); });
        caption.addEventListener('input', () => { block.caption = caption.value; markPreviewStale(); });
        container.appendChild(caption);
        return;
    }

    if (block.type === 'equation') {
        const area = document.createElement('textarea');
        area.placeholder = 'LaTeX equation, e.g. E = mc^2';
        area.value = block.content || '';
        area.rows = 2;
        area.addEventListener('focus', () => { saveSnapshot(); });
        area.addEventListener('input', () => { block.content = area.value; markPreviewStale(); });
        container.appendChild(area);

        // Live KaTeX preview
        const preview = document.createElement('div');
        preview.style.cssText = 'padding:6px;background:#f9fafb;border-radius:4px;margin-top:4px;min-height:24px;font-size:0.9rem;';
        try { if (typeof katex !== 'undefined' && block.content) katex.render(block.content, preview, { displayMode: true, throwOnError: false }); }
        catch { preview.textContent = block.content; }
        container.appendChild(preview);
        return;
    }

    if (block.type === 'references') {
        const area = document.createElement('textarea');
        area.placeholder = '[1] Author, "Title," Journal, vol. X, pp. Y-Z, Year.\n[2] …';
        area.value = block.content || '';
        area.rows = 6;
        area.style.fontFamily = "'Times New Roman', Times, serif";
        area.style.fontSize = '0.82rem';
        area.addEventListener('focus', () => { saveSnapshot(); });
        area.addEventListener('input', () => { block.content = area.value; markPreviewStale(); });
        container.appendChild(area);
        return;
    }

    const area = document.createElement('textarea');
    area.value = block.content || '';
    // Size textarea to content type
    if (block.type === 'code' || block.type === 'table') {
        const lineCount = (block.content || '').split('\n').length;
        area.rows = Math.max(6, Math.min(20, lineCount + 2));
        area.style.fontFamily = "'Consolas','Monaco',monospace";
        area.style.fontSize = '0.8rem';
        area.style.lineHeight = '1.5';
    } else {
        area.rows = 5;
    }
    // Auto-grow textarea on input
    const _resize = () => { area.style.height = 'auto'; area.style.height = area.scrollHeight + 'px'; };
    area.addEventListener('focus', () => { saveSnapshot(); _resize(); });
    area.addEventListener('input', () => { block.content = area.value; markPreviewStale(); _resize(); });
    requestAnimationFrame(_resize);
    container.appendChild(area);
}

// ─── Drag & Drop (editor) ───

function attachDragAndDrop(card, index) {
    card.addEventListener('dragstart', (e) => {
        state.dragIndex = index;
        card.classList.add('dragging');
        e.dataTransfer.effectAllowed = 'move';
        saveSnapshot(); // snapshot before drag reorder
    });
    card.addEventListener('dragend', () => { card.classList.remove('dragging'); clearDragOver(); });
    card.addEventListener('dragover', (e) => {
        e.preventDefault();
        clearDragOver();
        card.classList.add('drag-over');
    });
    card.addEventListener('dragleave', () => { card.classList.remove('drag-over'); });
    card.addEventListener('drop', (e) => {
        e.preventDefault();
        card.classList.remove('drag-over');
        const target = Number(card.dataset.index);
        if (isNaN(target) || state.dragIndex === null || state.dragIndex === target) return;
        const [moved] = state.blocks.splice(state.dragIndex, 1);
        state.blocks.splice(target, 0, moved);
        state.dragIndex = null;
        renderBlocks();
        markPreviewStale();
    });
}

function clearDragOver() {
    blocksContainer.querySelectorAll('.drag-over').forEach((el) => el.classList.remove('drag-over'));
}

// ═══════════════════════════════════════════════════════════════
//  IEEE-STYLE PREVIEW
// ═══════════════════════════════════════════════════════════════

function renderPreview() {
    const s = state.style;
    const pp = paperPreview;

    // Reset from previous multi-page render
    pp.style.display = '';
    pp.style.minHeight = '';
    pp.style.height = '';
    pp.style.transform = '';
    pp.style.marginBottom = '';
    pp.classList.remove('paper-page-single');
    // Remove old page sheets
    const scroll = document.getElementById('previewScroll');
    if (scroll) {
        scroll.querySelectorAll('.paper-page').forEach(el => el.remove());
        scroll.querySelectorAll('.page-gap').forEach(el => el.remove());
    }

    // Apply CSS vars
    pp.style.setProperty('--pp-body-font', s.bodyFont);
    pp.style.setProperty('--pp-heading-font', s.headingFont);
    pp.style.setProperty('--pp-body-size', s.bodySize);
    pp.style.setProperty('--pp-text-color', s.textColor);
    pp.style.setProperty('--pp-accent', s.accentColor);
    pp.style.setProperty('--pp-subhead', s.subheadColor);
    pp.style.setProperty('--pp-columns', String(s.columns));
    pp.style.setProperty('--pp-justify', s.justify ? 'justify' : 'left');

    const title = esc(state.meta.title || 'Untitled Research Paper');
    const authors = esc(state.meta.authors || '');
    const affiliation = esc(state.meta.affiliation || '');
    const corresponding = esc(state.meta.corresponding || '');
    const keywords = esc(state.meta.keywords || '');
    const abstract = state.meta.abstract || '';

    let html = '';

    // Title
    html += `<div class="pp-title">${title}</div>`;

    // Authors
    if (authors) html += `<div class="pp-authors">${authors}</div>`;
    if (affiliation) html += `<div class="pp-affiliation">${affiliation}</div>`;
    if (corresponding) html += `<div class="pp-corresponding">Corresponding author: ${corresponding}</div>`;

    // Abstract (full width, not in columns)
    if (abstract.trim()) {
        html += `<div class="pp-abstract"><span class="pp-abstract-label">Abstract</span>${esc(abstract)}</div>`;
    }

    // Keywords / Index Terms
    if (keywords.trim()) {
        html += `<div class="pp-keywords"><span class="pp-keywords-label">Index Terms</span>${esc(keywords)}</div>`;
    }

    html += `<hr class="pp-divider" />`;

    // Body (columned)
    html += `<div class="pp-body${s.columns === 1 ? ' single-col' : ''}">`;

    let sectionNum = 0;
    let figureNum = 0;
    let tableNum = 0;
    let equationNum = 0;
    let isFirstTextBlock = true;
    const isTwoCol = s.columns === 2;

    state.blocks.forEach((block, blockIdx) => {
        const blockId = `ppb-${blockIdx}`;
        // Determine if this block should span full width (column-span: all)
        const wantFullWidth = block.fullWidth || (isTwoCol && block.type === 'figure' && (block.sizePercent || 0) > 100);
        const spanStyle = wantFullWidth ? 'column-span:all;' : '';
        // Per-block custom font size & color
        const customFontSize = block.blockFontSize ? `font-size:${block.blockFontSize}px;` : '';
        const customColor = block.blockColor ? `color:${block.blockColor};` : '';
        const blockInline = `${spanStyle}${customFontSize}${customColor}`;

        if (block.type === 'heading' || (block.type === 'text' && isHeadingBlock(block))) {
            sectionNum++;
            const num = formatSectionNumber(sectionNum, s.numbering);
            const headStyle = block.sizePercent ? ` style="${blockInline}font-size:${block.blockFontSize || block.sizePercent}${block.blockFontSize ? 'px' : '%'};"` : (blockInline ? ` style="${blockInline}"` : '');
            html += `<div class="pp-section-heading" id="${blockId}" draggable="true" data-block-index="${blockIdx}"${headStyle}>${num} ${esc(block.title || 'Section').toUpperCase()}</div>`;
            if (block.type === 'heading') return;
        }

        if (block.type === 'text') {
            let content = cachedParse(block.content || '');
            const textScale = block.sizePercent && !block.blockFontSize ? `font-size:${block.sizePercent}%;` : '';
            // Drop cap on first text block
            if (s.dropCap && isFirstTextBlock && block.content.trim().length > 0) {
                content = applyDropCap(content);
                isFirstTextBlock = false;
            } else {
                isFirstTextBlock = false;
            }
            html += `<div class="pp-text${wantFullWidth ? ' pp-full-width' : ''}" id="${blockId}" draggable="true" data-block-index="${blockIdx}" style="${blockInline}${textScale}">${content}</div>`;
        } else if (block.type === 'figure') {
            figureNum++;
            const figWidth = block.sizePercent ? `max-width:${block.sizePercent}%;` : 'max-width:100%;';
            html += `<div class="pp-figure${wantFullWidth ? ' pp-full-width' : ''}" id="${blockId}" draggable="true" data-block-index="${blockIdx}" style="${blockInline}">`;
            if (block.imageData) html += `<img src="${imageBlobUrl(block.imageData)}" alt="Figure ${figureNum}" style="${figWidth}" />`;
            html += `<div class="pp-figure-caption"><span class="pp-figure-label">FIGURE ${figureNum}.</span> ${esc(block.caption || block.title || '')}</div>`;
            html += `</div>`;
        } else if (block.type === 'table') {
            tableNum++;
            const tblScale = block.sizePercent && !block.blockFontSize ? `font-size:${block.sizePercent}%;` : '';
            html += `<div class="pp-table-block${wantFullWidth ? ' pp-full-width' : ''}" id="${blockId}" draggable="true" data-block-index="${blockIdx}" style="${blockInline}${tblScale}">`;
            html += `<div class="pp-table-caption"><span class="pp-table-label">TABLE ${tableNum}.</span> ${esc(block.title || '')}</div>`;
            html += `<div class="pp-table-content"><pre>${esc(block.content || '')}</pre></div>`;
            html += `</div>`;
        } else if (block.type === 'code') {
            const codeScale = block.sizePercent && !block.blockFontSize ? `font-size:${(7.5 * block.sizePercent / 100).toFixed(1)}px;` : '';
            html += `<div class="pp-code-block${wantFullWidth ? ' pp-full-width' : ''}" id="${blockId}" draggable="true" data-block-index="${blockIdx}" style="${blockInline}${codeScale}">${esc(block.content || '')}</div>`;
        } else if (block.type === 'equation') {
            equationNum++;
            let rendered = (typeof katex !== 'undefined' && block.content) ? cachedKatex(block.content) : esc(block.content || '');
            html += `<div class="pp-equation${wantFullWidth ? ' pp-full-width' : ''}" id="${blockId}" draggable="true" data-block-index="${blockIdx}" style="${blockInline}"><div class="pp-equation-body">${rendered}</div><div class="pp-equation-number">(${equationNum})</div></div>`;
        } else if (block.type === 'references') {
            html += `<div class="pp-section-heading" style="${customColor}">REFERENCES</div>`;
            html += `<div class="pp-references" id="${blockId}" draggable="true" data-block-index="${blockIdx}" style="${blockInline}">`;
            (block.content || '').split('\n').filter(l => l.trim()).forEach((line) => {
                html += `<div class="pp-ref-item">${esc(line)}</div>`;
            });
            html += `</div>`;
        } else if (block.type === 'heading') {
            // heading-only blocks: style already applied above
        }
    });

    html += `</div>`; // close pp-body

    pp.innerHTML = html;
    // No per-element listener setup needed — we use event delegation below

    // Inject page-break indicators after render
    requestAnimationFrame(() => _injectPageBreaks());
}

function isHeadingBlock(block) {
    return /^\s*#\s/.test(block.content || '');
}

function formatSectionNumber(n, style) {
    if (style === 'none') return '';
    if (style === 'arabic') return `${n}.`;
    const romans = ['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X',
        'XI', 'XII', 'XIII', 'XIV', 'XV', 'XVI', 'XVII', 'XVIII', 'XIX', 'XX'];
    return `${romans[n] || n}.`;
}

function applyDropCap(html) {
    return html.replace(
        /(<p[^>]*>|^)\s*([A-Za-z])/,
        (match, prefix, letter) => `${prefix}<span class="pp-dropcap">${letter.toUpperCase()}</span>`
    );
}

// ═══════════════════════════════════════════════════════════════
//  LIGHTWEIGHT SLIDER PATCH — update one element without full rebuild
// ═══════════════════════════════════════════════════════════════
function _patchPreviewBlockSize(blockIdx, block) {
    const el = document.getElementById(`ppb-${blockIdx}`);
    if (!el) return;
    const pct = block.sizePercent ?? 100;
    if (block.type === 'figure') {
        const img = el.querySelector('img');
        if (img) img.style.maxWidth = pct + '%';
    } else if (block.type === 'code') {
        el.style.fontSize = (7.5 * pct / 100).toFixed(1) + 'px';
    } else {
        el.style.fontSize = pct + '%';
    }
    // Also patch section headings for heading/text blocks
    if (block.type === 'heading' || (block.type === 'text' && isHeadingBlock(block))) {
        // The heading div may have this blockIdx as its id
        const hd = document.getElementById(`ppb-${blockIdx}`);
        if (hd && hd.classList.contains('pp-section-heading')) hd.style.fontSize = pct + '%';
    }
}

// ─── Drag-and-drop within preview (EVENT DELEGATION — one listener, not N) ───
paperPreview.addEventListener('dragstart', (e) => {
    const el = e.target.closest('[data-block-index]');
    if (!el) return;
    e.dataTransfer.effectAllowed = 'move';
    el.classList.add('pp-dragging');
    state.dragIndex = Number(el.dataset.blockIndex);
    saveSnapshot();
});
paperPreview.addEventListener('dragend', (e) => {
    const el = e.target.closest('[data-block-index]');
    if (el) el.classList.remove('pp-dragging');
});
paperPreview.addEventListener('dragover', (e) => {
    if (e.target.closest('[data-block-index]')) e.preventDefault();
});
paperPreview.addEventListener('drop', (e) => {
    const el = e.target.closest('[data-block-index]');
    if (!el) return;
    e.preventDefault();
    const target = Number(el.dataset.blockIndex);
    if (isNaN(target) || state.dragIndex === null || state.dragIndex === target) return;
    const [moved] = state.blocks.splice(state.dragIndex, 1);
    state.blocks.splice(target, 0, moved);
    state.dragIndex = null;
    renderBlocks();
    markPreviewStale();
});

// ═══════════════════════════════════════════════════════════════
//  AUTO-STRUCTURE
// ═══════════════════════════════════════════════════════════════

function autoStructure(blocks) {
    const keywords = [
        ['introduction', 'Introduction'],
        ['related work', 'Related Work'],
        ['literature', 'Literature Review'],
        ['background', 'Background'],
        ['method', 'Methodology'],
        ['proposed', 'Proposed Approach'],
        ['experiment', 'Experiments'],
        ['result', 'Results'],
        ['discussion', 'Discussion'],
        ['conclusion', 'Conclusion'],
        ['future work', 'Future Work'],
        ['acknowledge', 'Acknowledgment'],
        ['appendix', 'Appendix']
    ];

    return blocks.map((b) => {
        if (b.type !== 'text') return b;
        const lower = `${b.title} ${b.content}`.toLowerCase();
        const match = keywords.find(([kw]) => lower.includes(kw));
        if (match) return { ...b, title: match[1] };
        return b;
    });
}

// ═══════════════════════════════════════════════════════════════
//  BUILD PDF HTML (for Playwright)
// ═══════════════════════════════════════════════════════════════

function buildPdfHtml() {
    const s = state.style;
    const isTwoCol = s.columns === 2;
    const cols = isTwoCol ? 'column-count:2;column-gap:0.25in;' : '';

    let body = '';
    body += `<div style="font-family:${s.headingFont};font-size:20px;font-weight:700;color:${s.accentColor};text-align:center;margin-bottom:10px;">${esc(state.meta.title || 'Untitled')}</div>`;
    if (state.meta.authors) body += `<div style="text-align:center;font-family:${s.headingFont};font-size:9px;font-weight:700;text-transform:uppercase;margin-bottom:3px;">${esc(state.meta.authors)}</div>`;
    if (state.meta.affiliation) body += `<div style="text-align:center;font-family:${s.headingFont};font-size:7px;margin-bottom:2px;">${esc(state.meta.affiliation)}</div>`;
    if (state.meta.corresponding) body += `<div style="text-align:center;font-family:${s.headingFont};font-size:7px;margin-bottom:12px;">Corresponding author: ${esc(state.meta.corresponding)}</div>`;

    if (state.meta.abstract?.trim()) {
        body += `<div style="padding:0 0.15in;margin-bottom:8px;font-family:${s.bodyFont};font-size:${s.bodySize};line-height:1.3;text-align:${s.justify ? 'justify' : 'left'};"><span style="font-family:${s.headingFont};font-weight:700;font-size:9px;color:${s.accentColor};text-transform:uppercase;margin-right:6px;">ABSTRACT</span>${esc(state.meta.abstract)}</div>`;
    }
    if (state.meta.keywords?.trim()) {
        body += `<div style="padding:0 0.15in;margin-bottom:12px;font-family:${s.bodyFont};font-size:${s.bodySize};line-height:1.3;"><span style="font-family:${s.headingFont};font-weight:700;font-size:9px;color:${s.accentColor};text-transform:uppercase;margin-right:6px;">INDEX TERMS</span>${esc(state.meta.keywords)}</div>`;
    }

    body += '<hr style="border:none;border-top:1px solid #ccc;margin:10px 0;" />';
    body += `<div style="${cols}font-family:${s.bodyFont};font-size:${s.bodySize};color:${s.textColor};line-height:1.25;text-align:${s.justify ? 'justify' : 'left'};">`;

    let secNum = 0, figNum = 0, tblNum = 0, eqNum = 0;
    state.blocks.forEach((block) => {
        const wantFull = block.fullWidth || (isTwoCol && block.type === 'figure' && (block.sizePercent || 0) > 100);
        const spanCss = wantFull ? 'column-span:all;' : '';
        const bFS = block.blockFontSize ? `font-size:${block.blockFontSize}px;` : '';
        const bFC = block.blockColor ? `color:${block.blockColor};` : '';
        const bStyle = `${bFS}${bFC}`;
        if (block.type === 'heading' || (block.type === 'text' && isHeadingBlock(block))) {
            secNum++;
            const n = formatSectionNumber(secNum, s.numbering);
            const hSz = block.blockFontSize ? `font-size:${block.blockFontSize}px;` : (block.sizePercent ? `font-size:${(9 * block.sizePercent / 100).toFixed(1)}px;` : '');
            body += `<div style="font-family:${s.headingFont};font-weight:700;font-size:9px;color:${block.blockColor || s.accentColor};text-transform:uppercase;margin:12px 0 4px;${spanCss}${hSz}">${n} ${esc(block.title || '').toUpperCase()}</div>`;
            if (block.type === 'heading') return;
        }
        if (block.type === 'text') {
            const tSz = block.blockFontSize ? '' : (block.sizePercent ? `font-size:${block.sizePercent}%;` : '');
            body += `<div style="margin-bottom:6px;text-indent:10px;${spanCss}${bStyle}${tSz}">${cachedParse(block.content || '')}</div>`;
        } else if (block.type === 'figure') {
            figNum++;
            const fW = block.sizePercent ? `max-width:${block.sizePercent}%;` : 'max-width:100%;';
            body += `<div style="break-inside:avoid;margin:10px 0;text-align:center;${spanCss}">`;
            if (block.imageData) body += `<img src="data:image/png;base64,${block.imageData}" style="${fW}" />`;
            body += `<div style="font-family:${s.headingFont};font-size:8px;font-weight:700;margin-top:4px;text-align:left;"><span style="color:${s.accentColor};font-size:7px;text-transform:uppercase;">FIGURE ${figNum}.</span> ${esc(block.caption || block.title || '')}</div></div>`;
        } else if (block.type === 'table') {
            tblNum++;
            body += `<div style="break-inside:avoid;margin:10px 0;${spanCss}"><div style="font-family:${s.headingFont};font-size:8px;font-weight:700;margin-bottom:4px;"><span style="color:${s.accentColor};font-size:7px;text-transform:uppercase;">TABLE ${tblNum}.</span> ${esc(block.title || '')}</div><pre style="font-size:${block.sizePercent ? (7.5 * block.sizePercent / 100).toFixed(1) : '7.5'}px;background:#f8f9fa;border-top:1.5px solid #000;border-bottom:1.5px solid #000;padding:6px;white-space:pre-wrap;">${esc(block.content || '')}</pre></div>`;
        } else if (block.type === 'code') {
            const cSz = block.sizePercent ? (7.5 * block.sizePercent / 100).toFixed(1) : '7.5';
            body += `<pre style="font-family:Consolas,monospace;font-size:${cSz}px;background:#f7f8fa;border:1px solid #e2e6ea;border-radius:3px;padding:6px 8px;margin:8px 0;white-space:pre-wrap;${spanCss}">${esc(block.content || '')}</pre>`;
        } else if (block.type === 'equation') {
            eqNum++;
            body += `<div style="display:flex;align-items:center;margin:8px 0;${spanCss}"><div style="flex:1;text-align:center;font-style:italic;">${esc(block.content || '')}</div><div style="min-width:30px;text-align:right;">(${eqNum})</div></div>`;
        } else if (block.type === 'references') {
            body += `<div style="font-family:${s.headingFont};font-weight:700;font-size:9px;color:${s.accentColor};text-transform:uppercase;margin:12px 0 4px;${spanCss}">REFERENCES</div>`;
            (block.content || '').split('\n').filter(l => l.trim()).forEach(line => {
                body += `<div style="font-size:7.5px;line-height:1.35;margin-bottom:3px;padding-left:18px;text-indent:-18px;">${esc(line)}</div>`;
            });
        }
    });

    body += '</div>';

    return `<!DOCTYPE html><html><head><meta charset="utf-8"/><style>body{margin:0.45in 0.63in;color:${s.textColor};}img{max-width:100%;}p{margin:0 0 4px;}</style></head><body>${body}</body></html>`;
}

// ═══════════════════════════════════════════════════════════════
//  LAYOUT PREPROCESSING ENGINE
//  Classifies blocks, predicts rendered heights, assigns smart
//  float-placement and column-break hints before LaTeX generation.
// ═══════════════════════════════════════════════════════════════

// Height constants (column-lines at IEEEtran conference 10pt)
const _TEXT_LINE_H = 1.35;   // rendered lines per source text line
const _CODE_LINE_H = 1.10;   // rendered lines per code line
const _TABLE_ROW_H = 1.45;   // rendered lines per table row
const _FIG_DEF_H = 16.0;   // fallback figure height (no image data)
const _SEC_HEAD_H = 2.8;    // section heading height
const _LISTING_OH = 4.5;    // lstlisting caption + frame overhead
const _FLOAT_OH = 4.0;    // float environment overhead
const _EQ_OH = 2.0;    // equation environment overhead
const _COL_CAP_2 = 52.0;   // usable column-lines in 2-column IEEEtran
const _COL_CAP_1 = 112.0;  // usable column-lines in 1-column IEEEtran
const _HEADER_CONS = 12.0;   // col-lines consumed by title/abstract/keywords
const _COL_LINE_IN = 0.167;  // inches per column-line (~12pt baseline at IEEEtran 10pt)
const _MIN_FIG_IN_2 = 1.5;    // minimum usable figure height in 2-column mode (inches)
const _MIN_FIG_IN_1 = 2.5;    // minimum usable figure height in 1-column mode (inches)

const _INTRO_KW = ['intro', 'introduction', 'background', 'overview', 'motivation', 'related work'];
const _METHOD_KW = ['method', 'approach', 'algorithm', 'model', 'architecture', 'implementation',
    'training', 'procedure', 'framework', 'design', 'proposed'];
const _RESULT_KW = ['result', 'evaluation', 'experiment', 'accuracy', 'loss', 'score', 'metric',
    'performance', 'comparison', 'ablation', 'analysis', 'discussion', 'conclusion'];
const _VISUAL_KW = ['figure', 'plot', 'graph', 'chart', 'image', 'visualization', 'diagram', 'heatmap'];

function classifyBlock(block) {
    const btype = block.type || 'text';
    if (btype === 'figure') return 'VISUAL';
    if (btype === 'references') return 'SUPPORT';
    if (btype === 'heading') return 'SUPPORT';
    if (btype === 'equation') return 'METHOD';
    if (btype === 'code') return 'METHOD';
    if (btype === 'table') return 'RESULT';
    const combined = ((block.title || '') + ' ' + (block.content || '').slice(0, 200)).toLowerCase();
    for (const kw of _RESULT_KW) { if (combined.includes(kw)) return 'RESULT'; }
    for (const kw of _METHOD_KW) { if (combined.includes(kw)) return 'METHOD'; }
    for (const kw of _INTRO_KW) { if (combined.includes(kw)) return 'INTRO'; }
    for (const kw of _VISUAL_KW) { if (combined.includes(kw)) return 'VISUAL'; }
    return 'INTRO';
}

function predictBlockHeight(block, columns) {
    const btype = block.type || 'text';
    const content = block.content || '';
    const lines = content.split('\n');
    const n = lines.length;
    const cpc = columns === 2 ? 42 : 85;   // chars per rendered column-line

    if (btype === 'text') {
        let h = 0;
        for (const ln of lines) {
            if (!ln.trim()) h += 0.5;
            else if (ln.trimStart().startsWith('#')) h += _SEC_HEAD_H;
            else h += Math.max(1, ln.length / cpc) * _TEXT_LINE_H;
        }
        return Math.max(3.0, h);
    }
    if (btype === 'code') return n * _CODE_LINE_H + _LISTING_OH;
    if (btype === 'table') return Math.max(1, n) * _TABLE_ROW_H + _FLOAT_OH + 2.0;
    if (btype === 'figure') {
        const b64len = (block.imageData || '').length;
        const h = b64len > 0 ? Math.max(8, Math.min(35, (b64len / 5120) * 8)) : _FIG_DEF_H;
        return h + _FLOAT_OH;
    }
    if (btype === 'equation') return n * 1.8 + _EQ_OH;
    if (btype === 'heading') return _SEC_HEAD_H;
    if (btype === 'references') {
        const refs = lines.filter(l => l.trim()).length;
        return Math.max(1, refs) * 1.3 + 2.0;
    }
    return 4.0;
}

function _findSplitPoint(lines, target) {
    if (target >= lines.length) return null;
    for (let d = 0; d < 6; d++) {
        for (const i of [target - d, target + d]) {
            if (i >= 0 && i < lines.length && !lines[i].trim()) return i;
        }
    }
    return target;
}

/** Simulate column fill and return per-block layout hints. */
function layoutPreprocess(blocks, columns) {
    const cap = columns === 2 ? _COL_CAP_2 : _COL_CAP_1;
    let fill = _HEADER_CONS;
    const hints = {};

    for (const block of blocks) {
        const bid = block.id || String(Math.random());
        const btype = block.type || 'text';
        const role = classifyBlock(block);
        const h = predictBlockHeight(block, columns);
        const rem = cap - (fill % cap);

        const hint = {
            role,
            height: Math.round(h * 100) / 100,
            float_spec: '!htb',
            full_width: !!(block.fullWidth),
            page_break: false,
            col_break: false,
            split_at: null,
            img_height_in: null,   // non-null → constrains \\includegraphics height
        };

        if (btype === 'figure') {
            const minFigIn = columns === 2 ? _MIN_FIG_IN_2 : _MIN_FIG_IN_1;
            const availIn = rem * _COL_LINE_IN;

            if (h > rem) {
                // Figure overflows remaining column space
                if (availIn >= minFigIn) {
                    // Enough room to show at reduced size — reserve 20% for caption+padding
                    hint.img_height_in = Math.max(minFigIn, availIn * 0.80).toFixed(2);
                    hint.float_spec = '!htb';
                } else {
                    // Space too small to be legible — push whole figure to next page
                    hint.page_break = true;
                    hint.float_spec = '!t';
                }
            } else {
                // Fits naturally — apply normal float-placement rules
                if (h <= 12) hint.float_spec = '!htb';
                else if (h <= 22) hint.float_spec = rem < h * 0.5 ? '!t' : '!htb';
                else {
                    hint.float_spec = '!t';
                    if (h > 28 && columns === 2 && !hint.full_width) hint.full_width = true;
                }
            }
            fill += Math.min(h * 0.25, 8);   // floats contribute fraction to tracked fill

        } else if (btype === 'table') {
            if (h > 15) hint.float_spec = rem < h * 0.4 ? '!t' : '!htb';
            if (h > 28 && columns === 2) hint.full_width = true;
            fill += Math.min(h * 0.3, 10);

        } else if (btype === 'code') {
            // Push to next column if tiny sliver remains
            if (rem < 8 && h > rem) {
                if (columns === 2) hint.col_break = true;
                else hint.page_break = true;
            }
            // Split oversized listing at a natural blank-line boundary
            const maxLst = columns === 2 ? 38 : 80;
            if (h > maxLst) {
                const codeLines = (block.content || '').split('\n');
                const target = Math.max(10, Math.floor((rem - _LISTING_OH) / _CODE_LINE_H));
                hint.split_at = _findSplitPoint(codeLines, target);
            }
            fill += h;

        } else {
            // Text/equation/heading: avoid orphan segment at column top
            if (btype === 'text' && h > rem && (h - rem) > 4 && rem < 6) {
                if (columns === 2) hint.col_break = true;
                else hint.page_break = true;
            }
            fill += h;
        }

        hints[bid] = hint;
    }
    return hints;
}

// ═══════════════════════════════════════════════════════════════
//  BUILD LATEX — IEEE Conference (IEEEtran class)
// ═══════════════════════════════════════════════════════════════

function buildLatex() {
    const t = texEsc(state.meta.title || 'Untitled Research Paper');
    const ab = texEsc(state.meta.abstract || '');
    const kw = texEsc(state.meta.keywords || '');
    const corresponding = texEsc(state.meta.corresponding || '');

    // Build author block — IEEE style
    const authors = (state.meta.authors || 'Author').split(',').map(a => a.trim()).filter(Boolean);
    const affiliation = texEsc(state.meta.affiliation || '');
    let authorBlock = '';
    if (authors.length === 1) {
        authorBlock = `\\author{\\IEEEauthorblockN{${texEsc(authors[0])}}
\\IEEEauthorblockA{${affiliation}${corresponding ? '\\\\' + corresponding : ''}}}`;
    } else {
        const authorEntries = authors.map(a => `\\IEEEauthorblockN{${texEsc(a)}}`).join('\n\\and\n');
        authorBlock = `\\author{${authorEntries}
\\IEEEauthorblockA{${affiliation}${corresponding ? '\\\\' + corresponding : ''}}}`;
    }

    // Abstract block
    let abstractBlock = '';
    if (ab.trim()) {
        abstractBlock = `\\begin{abstract}\n${ab}\n\\end{abstract}`;
    }

    // Keywords / Index Terms
    let keywordsBlock = '';
    if (kw.trim()) {
        keywordsBlock = `\\begin{IEEEkeywords}\n${kw}\n\\end{IEEEkeywords}`;
    }

    // ── Layout preprocessing — assign float specs / break hints per block ──
    const _layoutCols = (state.style.columns || 2);
    const layoutHints = layoutPreprocess(state.blocks, _layoutCols);

    // Build body — track last markdown sentence for auto-caption
    let hasReferences = false;
    let lastMarkdownSentence = '';
    let bodyParts = [];
    state.blocks.forEach((block) => {
        if (block.type === 'references') hasReferences = true;
        const hint = layoutHints[block.id] || null;
        const latex = blockToLatex(block, lastMarkdownSentence, hint);
        if (block.type === 'text') {
            const sentences = (block.content || '').trim().split(/(?<=[.!?])\s+/).filter(Boolean);
            lastMarkdownSentence = sentences.length ? sentences[sentences.length - 1] : '';
        } else {
            lastMarkdownSentence = '';
        }
        if (latex) bodyParts.push(latex);
    });
    const body = bodyParts.join('\n\n');

    const footer = `\n\\vspace{4pt}\n{\\tiny\\color{gray}\\noindent\\rule{\\columnwidth}{0.3pt}\\\\\nGenerated from Jupyter Notebook\\,---\\,AutoPaper Engine}\n`;

    // Respect the columns setting: single-column uses [conference,onecolumn]
    const isSingleCol = (_layoutCols === 1);
    const docClassOpts = isSingleCol ? 'conference,onecolumn' : 'conference';
    const balanceCmd = isSingleCol ? '% single-column: balance not needed' : '\\balance';

    return `\\documentclass[${docClassOpts}]{IEEEtran}

% ── Fonts ─────────────────────────────────────────────────────────────────
\\usepackage{times}
\\usepackage{mathptmx}

% ── Encoding & Standard ───────────────────────────────────────────────────
\\usepackage[T1]{fontenc}
\\usepackage[utf8]{inputenc}
\\usepackage{graphicx}
\\usepackage{amsmath,amssymb}
\\usepackage{booktabs}
\\usepackage{hyperref}
\\usepackage{cite}
\\usepackage{balance}

% ── Code Listings ─────────────────────────────────────────────────────────
\\usepackage{listings}
\\usepackage{xcolor}

\\definecolor{codebg}{RGB}{245,245,245}
\\definecolor{codeframe}{RGB}{220,220,220}
\\definecolor{keywordcolor}{RGB}{0,0,180}
\\definecolor{commentcolor}{RGB}{0,120,0}
\\definecolor{stringcolor}{RGB}{163,21,21}
\\definecolor{PFGreen}{HTML}{1DAF49}

\\lstset{
  language=Python,
  backgroundcolor=\\color{codebg},
  frame=single,
  rulecolor=\\color{codeframe},
  basicstyle=\\ttfamily\\footnotesize,
  keywordstyle=\\color{keywordcolor}\\bfseries,
  commentstyle=\\color{commentcolor}\\itshape,
  stringstyle=\\color{stringcolor},
  numbers=none,
  breaklines=true,
  showstringspaces=false,
  tabsize=2,
  captionpos=b,
  aboveskip=6pt,
  belowskip=4pt,
}

% ── Float & Caption Spacing ───────────────────────────────────────────────
\\setlength{\\textfloatsep}{6pt plus 1pt minus 1pt}
\\setlength{\\floatsep}{5pt plus 1pt minus 1pt}
\\setlength{\\intextsep}{5pt plus 1pt minus 1pt}
\\setlength{\\abovecaptionskip}{4pt}
\\setlength{\\belowcaptionskip}{-2pt}

\\title{${t}}
${authorBlock}

\\begin{document}

\\maketitle

${abstractBlock}

${keywordsBlock}

${body}

${hasReferences ? '' : '% No references block found'}
${balanceCmd}
${footer}
\\end{document}`;
}

function blockToLatex(block, prevMarkdownSentence = '', hint = null) {
    hint = hint || {};
    const title = texEsc(block.title || 'Section');
    const content = block.content || '';

    // ── Layout break prefix (injected by layout preprocessor) ────────────
    const _prefix = hint.page_break ? '\\clearpage\n'
        : hint.col_break ? '\\columnbreak\n'
            : '';

    // ── Standalone heading ────────────────────────────────────────────────
    if (block.type === 'heading') {
        return _prefix + `\\section{\\textcolor{PFGreen}{${title}}}`;
    }

    // ── Markdown / text block ─────────────────────────────────────────────
    if (block.type === 'text') {
        const headingMatch = content.match(/^(#{1,3})\s+(.+)$/m);
        let sectionCmd;
        if (headingMatch) {
            const level = headingMatch[1].length;
            const hTitle = texEsc(headingMatch[2]);
            if (level === 1) sectionCmd = `\\section{\\textcolor{PFGreen}{${hTitle}}}`;
            else if (level === 2) sectionCmd = `\\subsection{\\textcolor{PFGreen}{${hTitle}}}`;
            else sectionCmd = `\\subsubsection{\\textcolor{PFGreen}{${hTitle}}}`;
        } else {
            sectionCmd = `\\section{\\textcolor{PFGreen}{${title}}}`;
        }
        const hex = latexHexColor(block.blockColor);
        const bodyText = mdToLatex(content);
        if (hex) return _prefix + `${sectionCmd}\n{\\color[HTML]{${hex}}\n${bodyText}\n}`;
        return _prefix + `${sectionCmd}\n${bodyText}`;
    }

    // ── Code listing — with optional column-split for oversized listings ──
    if (block.type === 'code') {
        const splitAt = hint.split_at != null ? hint.split_at : null;
        if (splitAt !== null) {
            const codeLines = content.split('\n');
            const part1 = codeLines.slice(0, splitAt).join('\n');
            const part2 = codeLines.slice(splitAt).join('\n');
            return _prefix
                + `\\begin{lstlisting}[caption={\\small ${title} (Part 1)}]\n${part1}\n\\end{lstlisting}\n`
                + `% ── listing continues next column ──\n\\vfill\n`
                + `\\begin{lstlisting}[caption={\\small ${title} (cont.)},nolol]\n${part2}\n\\end{lstlisting}`;
        }
        return _prefix + `\\begin{lstlisting}[caption={\\small ${title}}]\n${content}\n\\end{lstlisting}`;
    }

    // ── Output text / table block ─────────────────────────────────────────
    if (block.type === 'table') {
        if (/^Output\s+\d+\.\d+/i.test(block.title || '')) {
            // Notebook output text — small inline listing, no Python highlighting
            return _prefix + `\\begin{lstlisting}[caption={\\small ${title}},language={}]\n${content}\n\\end{lstlisting}`;
        }
        // Proper data table float — placement driven by layout hint
        const floatSpec = hint.float_spec || '!htb';
        const fullW = hint.full_width || false;
        const envName = fullW ? 'table*' : 'table';
        const colW = fullW ? '\\textwidth' : '\\columnwidth';
        return _prefix + `\\begin{${envName}}[${floatSpec}]\n\\centering\n\\caption{\\small ${title}}\n\\begin{tabular}{l}\n\\hline\n\\begin{minipage}{${colW}}\n\\begin{verbatim}\n${content}\n\\end{verbatim}\n\\end{minipage}\n\\hline\n\\end{tabular}\n\\end{${envName}}`;
    }

    // ── Equation ──────────────────────────────────────────────────────────
    if (block.type === 'equation') {
        return _prefix + `\\begin{equation}\n${content}\n\\end{equation}`;
    }

    // ── Figure float — placement & width driven by layout hint ───────────
    if (block.type === 'figure') {
        const fid = (block.id || '').slice(0, 8);
        let rawCap = block.caption || block.title || '';
        // Auto-caption: use last markdown sentence if caption is generic
        if (/^(Output of cell|Generated from output)/i.test(rawCap) && prevMarkdownSentence) {
            rawCap = prevMarkdownSentence;
        }
        const cap = texEsc(rawCap);
        const floatSpec = hint.float_spec || '!htb';
        const fullW = hint.full_width != null ? hint.full_width : !!block.fullWidth;
        const imgHIn = hint.img_height_in || null;  // height constraint in inches
        const envName = fullW ? 'figure*' : 'figure';
        const imgWidth = fullW ? '\\textwidth' : '\\columnwidth';
        if (block.imageData) {
            const igOpts = imgHIn
                ? `width=${imgWidth},height=${imgHIn}in,keepaspectratio`
                : `width=${imgWidth}`;
            return _prefix + `\\begin{${envName}}[${floatSpec}]\n  \\centering\n  \\includegraphics[${igOpts}]{fig_${fid}.png}\n  \\caption{\\small ${cap}}\n  \\label{fig:${fid}}\n\\end{${envName}}`;
        }
        return `% Figure: ${title} (no image data)`;
    }

    // ── References ────────────────────────────────────────────────────────
    if (block.type === 'references') {
        const lines = content.split('\n').filter(l => l.trim());
        if (lines.length === 0) return '';
        const items = lines.map((l, i) => `\\bibitem{ref${i + 1}} ${texEsc(l)}`).join('\n');
        return _prefix + `\\begin{thebibliography}{${lines.length}}\n${items}\n\\end{thebibliography}`;
    }

    return '';
}

function mdToLatex(md) {
    // Remove heading lines (already handled as section commands)
    let t = md.replace(/^#{1,3}\s+.+$/gm, '');
    t = texEsc(t);
    // Inline formatting
    t = t.replace(/\*\*(.+?)\*\*/g, '\\textbf{$1}');
    t = t.replace(/\*(.+?)\*/g, '\\textit{$1}');
    t = t.replace(/`([^`]+)`/g, '\\texttt{$1}');
    // Unordered lists — collect runs and wrap in itemize
    t = t.replace(/((?:^[-*]\s+.+$\n?)+)/gm, (block) => {
        const items = block.replace(/^[-*]\s+(.+)$/gm, '\\item $1');
        return '\\begin{itemize}\n' + items + '\\end{itemize}\n';
    });
    // Ordered lists — collect runs and wrap in enumerate
    t = t.replace(/((?:^\d+\.\s+.+$\n?)+)/gm, (block) => {
        const items = block.replace(/^\d+\.\s+(.+)$/gm, '\\item $1');
        return '\\begin{enumerate}\n' + items + '\\end{enumerate}\n';
    });
    // Clean up excessive blank lines
    t = t.replace(/\n{3,}/g, '\n\n');
    return t.trim();
}

function texEsc(s) {
    return String(s).replace(/\\/g, '\\textbackslash{}').replace(/([#$%&_{}])/g, '\\$1')
        .replace(/\^/g, '\\textasciicircum{}').replace(/~/g, '\\textasciitilde{}');
}

function latexHexColor(value) {
    const m = String(value || '').trim().match(/^#([0-9a-fA-F]{6})$/);
    return m ? m[1].toUpperCase() : '';
}

// ═══════════════════════════════════════════════════════════════
//  UTILITIES
// ═══════════════════════════════════════════════════════════════

function esc(text) {
    return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#039;');
}

function showStatus(msg, type, autoHideMs) {
    if (!statusText) return;
    statusText.textContent = msg;
    statusText.className = 'status-pill' + (type === 'success' ? ' success' : type === 'error' ? ' error' : '');
    statusText.style.display = 'inline-block';
    if (autoHideMs) setTimeout(() => { statusText.style.display = 'none'; }, autoHideMs);
}

function downloadFile(name, content, type) {
    const blob = new Blob([content], { type });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function triggerBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function safeName(v) { return String(v).trim().toLowerCase().replace(/\s+/g, '_').replace(/[^a-z0-9_-]/g, '') || 'file'; }
function titleCase(v) { return v.replace(/\w\S*/g, t => t.charAt(0).toUpperCase() + t.slice(1).toLowerCase()); }

// ─── Init ───
renderPreview();
clearPreviewStale();

// ═══════════════════════════════════════════════════════════════
//  MULTI-PAGE PAPER SHEETS + AUTO-ZOOM
// ═══════════════════════════════════════════════════════════════

function _injectPageBreaks() {
    const scroll = document.getElementById('previewScroll');
    const pp = document.getElementById('paperPreview');
    if (!scroll || !pp) return;
    // Remove old page sheets
    scroll.querySelectorAll('.paper-page').forEach(el => el.remove());
    scroll.querySelectorAll('.page-gap').forEach(el => el.remove());

    const ppStyle = getComputedStyle(pp);
    const padTop = parseFloat(ppStyle.paddingTop) || 0;
    const padBot = parseFloat(ppStyle.paddingBottom) || 0;
    const padLeft = parseFloat(ppStyle.paddingLeft) || 0;
    const padRight = parseFloat(ppStyle.paddingRight) || 0;
    const contentHeight = pp.scrollHeight;
    const pageHeight = 11 * 96; // 11in at 96dpi = 1056px
    const usablePerPage = pageHeight - padTop - padBot;
    const isTwoCol = String(state?.style?.columns || 2) === '2';

    // Important: vertical clipping of a two-column flowing document breaks
    // reading order (right column content can appear on later pages incorrectly).
    // Keep two-column preview continuous to preserve natural column flow.
    if (isTwoCol) {
        pp.style.display = '';
        pp.style.minHeight = '11in';
        pp.style.height = '';
        pp.classList.add('paper-page-single');
        _autoZoomPreview();
        return;
    }

    if (contentHeight <= pageHeight) {
        // Fits in one page — just style as a single page sheet
        pp.style.minHeight = '11in';
        pp.style.height = '';
        pp.classList.add('paper-page-single');
        _autoZoomPreview();
        return;
    }

    // Multiple pages: clone content into separate page divs
    const numPages = Math.ceil(contentHeight / usablePerPage);

    // Hide the original preview (keep it for measuring, but show pages instead)
    pp.style.display = 'none';

    for (let i = 0; i < numPages; i++) {
        if (i > 0) {
            const gap = document.createElement('div');
            gap.className = 'page-gap';
            gap.style.height = '20px';
            scroll.appendChild(gap);
        }
        const page = document.createElement('div');
        page.className = 'paper-page';
        // Clone the content and clip to this page's portion
        const inner = pp.cloneNode(true);
        inner.removeAttribute('id');
        inner.style.display = '';
        inner.style.width = '100%';
        inner.style.height = 'auto';
        inner.style.padding = '0';
        inner.style.margin = '0';
        inner.style.boxShadow = 'none';
        inner.style.background = 'none';
        inner.style.position = 'absolute';
        inner.style.top = `-${i * usablePerPage}px`;
        inner.style.left = '0';
        inner.style.right = '0';

        // Clip wrapper inside the page to show only one page's worth of content
        const clipWrapper = document.createElement('div');
        clipWrapper.style.position = 'relative';
        clipWrapper.style.width = '100%';
        clipWrapper.style.height = `${usablePerPage}px`;
        clipWrapper.style.overflow = 'hidden';
        clipWrapper.appendChild(inner);

        page.appendChild(clipWrapper);

        // Page number label
        const label = document.createElement('div');
        label.className = 'paper-page-label';
        label.textContent = `Page ${i + 1} of ${numPages}`;
        page.appendChild(label);

        scroll.appendChild(page);
    }

    _autoZoomPreview();
}

function _autoZoomPreview() {
    const scroll = document.getElementById('previewScroll');
    if (!scroll) return;
    const availableWidth = scroll.clientWidth - 40; // 20px padding each side
    if (availableWidth <= 0) return; // panel hidden / collapsed
    const paperWidthPx = 8.5 * 96; // 816px

    // Base scale to fit container, multiplied by manual zoom
    const baseScale = Math.min(1, availableWidth / paperWidthPx);
    const manualZoom = (state.zoom || 100) / 100;
    const scale = baseScale * manualZoom;

    // Apply to all page sheets
    const pages = scroll.querySelectorAll('.paper-page');
    const pp = document.getElementById('paperPreview');

    if (pages.length > 0) {
        pages.forEach(page => {
            page.style.transform = `scale(${scale})`;
            page.style.transformOrigin = 'top center';
            page.style.marginBottom = `-${(1 - scale) * 11 * 96}px`;
        });
    } else if (pp && pp.style.display !== 'none') {
        // Single page (includes two-column continuous), scale the paperPreview directly
        pp.style.transform = `scale(${scale})`;
        pp.style.transformOrigin = 'top center';
        pp.style.marginBottom = `-${(1 - scale) * pp.scrollHeight}px`;
    }
}

// ResizeObserver to auto-zoom when preview panel resizes
(function initPreviewAutoZoom() {
    const scroll = document.getElementById('previewScroll');
    if (!scroll || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(throttleRAF(() => _autoZoomPreview()));
    ro.observe(scroll);
})();

// ═══════════════════════════════════════════════════════════════
//  COLLAPSIBLE PANELS — redistribute grid space on collapse
// ═══════════════════════════════════════════════════════════════

function _updateGridForCollapse() {
    const layout = document.getElementById('mainLayout');
    if (!layout) return;
    const cp = document.getElementById('controlsPanel');
    const ep = document.getElementById('editorPanel');
    const pv = document.getElementById('previewPanel');
    const cCol = cp && cp.classList.contains('collapsed');
    const eCol = ep && ep.classList.contains('collapsed');
    const pCol = pv && pv.classList.contains('collapsed');
    // collapsed panel → 36px, its handle → 0px; open panels → 1fr (or 300px for controls if open)
    const c0 = cCol ? '36px' : '300px';
    const c1 = cCol ? '0px' : '6px';
    const c2 = eCol ? '36px' : '1fr';
    const c3 = (eCol || pCol) ? '0px' : '6px';
    const c4 = pCol ? '36px' : '1fr';
    layout.style.gridTemplateColumns = `${c0} ${c1} ${c2} ${c3} ${c4}`;
    // Auto-zoom preview after layout change
    requestAnimationFrame(() => _autoZoomPreview());
}

document.querySelectorAll('.panel-collapse-btn').forEach(btn => {
    btn.addEventListener('click', () => {
        const panelId = btn.dataset.panel;
        const panel = document.getElementById(panelId);
        if (!panel) return;
        const collapsed = panel.classList.toggle('collapsed');
        // Update arrow text
        if (panelId === 'controlsPanel') {
            btn.textContent = collapsed ? '▶' : '◀';
        } else if (panelId === 'editorPanel') {
            btn.textContent = collapsed ? '▶' : '◀';
        } else if (panelId === 'previewPanel') {
            btn.textContent = collapsed ? '◀' : '▶';
        }
        _updateGridForCollapse();
    });
});

// ═══════════════════════════════════════════════════════════════
//  RESIZABLE PANELS (drag handles)
// ═══════════════════════════════════════════════════════════════

(function initPanelResize() {
    const layout = document.getElementById('mainLayout');
    if (!layout) return;

    document.querySelectorAll('.panel-resize-handle').forEach(handle => {
        let startX = 0;
        let startCols = [];

        handle.addEventListener('mousedown', (e) => {
            e.preventDefault();
            startX = e.clientX;
            handle.classList.add('dragging');

            // Read current grid column sizes in px
            const cols = getComputedStyle(layout).gridTemplateColumns.split(/\s+/).map(parseFloat);
            startCols = cols;

            const side = handle.dataset.resize; // 'left' or 'right'

            function onMove(ev) {
                const dx = ev.clientX - startX;
                const newCols = [...startCols];

                if (side === 'left') {
                    // Columns: [controls, 6px handle, editor, 6px handle, preview]
                    // indices:  0          1           2       3            4
                    const minW = 180;
                    newCols[0] = Math.max(minW, startCols[0] + dx);
                    newCols[2] = Math.max(minW, startCols[2] - dx);
                } else {
                    // right handle
                    const minW = 180;
                    newCols[2] = Math.max(minW, startCols[2] + dx);
                    newCols[4] = Math.max(minW, startCols[4] - dx);
                }

                layout.style.gridTemplateColumns = newCols.map((v, i) =>
                    i === 1 || i === 3 ? '6px' : `${v}px`
                ).join(' ');
            }

            function onUp() {
                handle.classList.remove('dragging');
                document.removeEventListener('mousemove', onMove);
                document.removeEventListener('mouseup', onUp);
            }

            document.addEventListener('mousemove', onMove);
            document.addEventListener('mouseup', onUp);
        });
    });
})();
