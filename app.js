'use strict';
// ---------- pure helpers (no DOM) ----------
const PDF = 'application/pdf';
const BIG_FILE = 20e6;        // above this, warn and send page images in batches
const MAX_PDF_PAGES = 100;    // above this, send page images in batches
const PAGE_BATCH = 5;         // pages per request when sending images
const LONG_SIDE = 2048;       // px, longest side of rendered page images

const PRESETS = {
  stock: `# Snapshot = one row per security. Price History = one row per date in the price table.
Snapshot: Ticker, Company, Exchange, Currency, Last Price, Change, Change %, Volume, 52 Wk High, 52 Wk Low, Market Cap, Shares Outstanding, P/E, Dividend Yield, Sector, Industry, ISIN, Employees, Screen Date
Price History: Ticker, Date, Last Price, Bid Price`,
  invoices: `# Invoices = one row per invoice or slip. Line Items = one row per item line.
Invoices: Invoice No, Invoice Date, Vendor, Vendor GSTIN, Customer, Subtotal, CGST, SGST, IGST, Total Amount, Payment Mode, Reference No
Line Items: Invoice No, Description, HSN/SAC, Qty, Rate, Amount`,
  auto: `# Auto-detect: choose the tables and columns yourself based on what the document contains.
# Use short, clear column names, and the same names for similar documents.`,
};

function parseSchema(text) {
  const tables = [], notes = [], bad = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#')) { const n = line.replace(/^#+\s*/, ''); if (n) notes.push(n); continue; }
    const i = line.indexOf(':');
    const name = line.slice(0, Math.max(i, 0)).trim();
    const columns = [...new Set(line.slice(i + 1).split(',').map(c => c.trim()).filter(Boolean))];
    if (i < 1 || !name || !columns.length) bad.push(line); else tables.push({name, columns});
  }
  return {tables, notes, bad};
}

function buildPrompt(schema) {
  const fixed = schema.tables.length > 0;
  const L = ['Extract data from the attached document into tables.', ''];
  if (fixed) {
    L.push('Tables and their columns (use these exact table names and column keys):');
    for (const t of schema.tables) L.push(`- ${JSON.stringify(t.name)}: ${JSON.stringify(t.columns)}`);
  } else {
    L.push('Decide yourself which tables and columns best capture the data in the document. Use short, clear table and column names. Every row in a table must use the same keys.');
  }
  if (schema.notes.length) L.push('', 'Instructions from the user:', ...schema.notes.map(n => '- ' + n));
  L.push('', 'Rules:',
    '- Return ONLY JSON, no markdown, in exactly this shape: {"tables":[{"name":"<table name>","rows":[{"<column>":"<value>"}]}]}');
  if (fixed) L.push('- Include every table listed above (use "rows": [] if the document has no data for it). Every row must have every column key.');
  L.push('- All values are strings. Copy values exactly as printed: keep signs, %, commas, currency symbols and units such as K, M, B.',
    '- Use "" for a field that is missing or unreadable. Never guess, calculate or invent values.',
    '- Keep dates exactly as printed.',
    '- If you receive several page images, they are consecutive pages of one document.');
  return L.join('\n');
}

function parseModelJSON(text) {
  const s = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b < a) throw new Error('no JSON object in the reply');
  const j = JSON.parse(s.slice(a, b + 1));
  if (!Array.isArray(j.tables)) throw new Error('reply has no "tables" array');
  return j.tables.map((t, i) => ({
    name: String(t?.name ?? `Table ${i + 1}`).trim() || `Table ${i + 1}`,
    rows: (Array.isArray(t?.rows) ? t.rows : []).filter(r => r && typeof r === 'object' && !Array.isArray(r)),
  }));
}

// Model tables -> {tableName: [row]}. With a fixed schema, keys are forced to the user's columns.
function toResult(tables, schema) {
  const norm = s => String(s).toLowerCase().replace(/[^a-z0-9%]/g, '');
  const str = v => v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v).trim();
  const out = {};
  if (schema.tables.length) {
    for (const t of schema.tables) {
      out[t.name] = tables.filter(x => norm(x.name) === norm(t.name)).flatMap(x => x.rows).map(r => {
        const byNorm = Object.fromEntries(Object.entries(r).map(([k, v]) => [norm(k), v]));
        return Object.fromEntries(t.columns.map(c => [c, str(c in r ? r[c] : byNorm[norm(c)])]));
      }).filter(r => Object.values(r).some(v => v !== ''));
    }
  } else {
    for (const x of tables) (out[x.name] ||= []).push(...x.rows.map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k.trim(), str(v)]))));
  }
  return out;
}

// IDs, dates and codes stay text even when they look numeric.
const KEEP_TEXT = /\b(ticker|symbol|isin|cusip|sedol|gstin|pan|hsn|sac|ifsc|id|code|ref|reference|phone|mobile|pin|zip|postal|date|time)\b|\b(no|num|number)\.?$/i;
// Plain number: optional sign, western (1,234,567) or Indian (12,34,567) grouping, optional decimals. No leading zeros.
const PLAIN_NUM = /^[-+]?(0|[1-9]\d*|[1-9]\d{0,2}(,\d{3})+|[1-9]\d?(,\d{2})+,\d{3})(\.\d+)?$/;
function cellValue(col, v, convert) {
  if (!convert || KEEP_TEXT.test(col)) return v;
  const s = String(v).trim();
  return PLAIN_NUM.test(s) ? Number(s.replace(/,/g, '')) : v;
}

function pickDefault(ids, patterns) {
  for (const re of patterns) { const m = ids.filter(id => re.test(id)).sort().reverse()[0]; if (m) return m; }
  return '';
}

function sheetName(name, used) {
  const base = String(name).replace(/[\\/?*[\]:]/g, ' ').trim().slice(0, 31) || 'Sheet';
  let n = base;
  for (let i = 2; used.has(n.toLowerCase()); i++) n = base.slice(0, 31 - ` (${i})`.length) + ` (${i})`;
  used.add(n.toLowerCase());
  return n;
}

// Self-check: silent unless something is wrong (see browser console).
console.assert(cellValue('Volume', '53,799,762', true) === 53799762, 'num: western commas');
console.assert(cellValue('Amount', '1,23,456.00', true) === 123456, 'num: indian commas');
console.assert(cellValue('Last Price', '17.19', true) === 17.19 && cellValue('Change', '-0.38', true) === -0.38, 'num: decimals');
console.assert(['-0.38%', '1.2B', '53.8M', '12,34', '007', '$5'].every(v => cellValue('Value', v, true) === v), 'num: keep text');
console.assert(['ISIN', 'Ticker', 'Invoice No', 'Vendor GSTIN', 'HSN/SAC', 'Screen Date'].every(c => cellValue(c, '123456', true) === '123456'), 'num: ID columns');
console.assert(cellValue('Volume', '1,234', false) === '1,234', 'num: convert off');
console.assert(parseModelJSON('```json\n{"tables":[{"name":"A","rows":[{"x":"1"}]}]}\n```')[0].rows[0].x === '1', 'json: fences');
console.assert(parseSchema('# note\nA: x, y, x\nno colon here').tables[0].columns.length === 2 && parseSchema('bad').bad.length === 1, 'schema');
console.assert(toResult([{name: 'price history', rows: [{date: '1/2/24', 'Last Price': 5}]}], parseSchema('Price History: Date, Last Price, Bid Price'))['Price History'][0]['Bid Price'] === '', 'normalize');
console.assert(sheetName('A', new Set(['a'])) === 'A (2)' && sheetName('x'.repeat(40), new Set()).length === 31, 'sheet names');

// ---------- provider calls ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));

// fetch + JSON with backoff on 429/5xx. Errors carry .status and the provider's own message.
async function api(url, opts, onWait) {
  for (let attempt = 0; ; attempt++) {
    let res, text;
    try { res = await fetch(url, opts); text = await res.text(); }
    catch { throw new Error('Network error: could not reach the provider. Check your connection, or an ad/privacy blocker.'); }
    let j = null; try { j = JSON.parse(text); } catch {}
    const status = res.ok && j?.error ? (Number(j.error.code) || 500) : res.status; // OpenRouter can send errors with HTTP 200
    if (status < 300 && j) return j;
    const e = j?.error;
    const msg = (typeof e === 'string' ? e : e?.message) || j?.message || text.slice(0, 300) || res.statusText;
    // Daily / billing quota used up: retrying cannot succeed and only burns more requests.
    const quotaGone = status === 429 && /PerDay|per day|insufficient_quota|free-models-per-day/i.test(text);
    if ([429, 500, 502, 503, 504, 529].includes(status) && !quotaGone && attempt < 3) {
      // Gemini puts the wait in the body (RetryInfo); Retry-After is often hidden by CORS.
      const hint = Number(res.headers.get('retry-after')) || parseFloat(e?.details?.find?.(d => d?.retryDelay)?.retryDelay);
      const secs = Math.ceil(Math.min(120, hint || 5 * 3 ** attempt));
      onWait?.(`HTTP ${status}, retrying in ${secs}s (retry ${attempt + 1} of 3): ${msg.split('\n')[0].slice(0, 160)}`);
      await sleep(secs * 1000);
      continue;
    }
    throw Object.assign(new Error(`HTTP ${status}: ${msg}`), {status, quotaGone});
  }
}

const GEMINI = 'https://generativelanguage.googleapis.com/v1beta';
const anthropicHeaders = key => ({'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true'});

// OpenAI and OpenRouter share the chat-completions format.
async function chatCall(url, {key, model}, prompt, parts, onWait) {
  const content = [...parts.map(p => p.mime === PDF
    ? {type: 'file', file: {filename: p.name, file_data: `data:${PDF};base64,${p.data}`}}
    : {type: 'image_url', image_url: {url: `data:${p.mime};base64,${p.data}`, detail: 'high'}}), {type: 'text', text: prompt}];
  const j = await api(url, {method: 'POST', headers: {authorization: `Bearer ${key}`, 'content-type': 'application/json'},
    body: JSON.stringify({model, messages: [{role: 'user', content}], response_format: {type: 'json_object'}})}, onWait);
  const c = j.choices?.[0];
  return {text: c?.message?.content ?? c?.message?.refusal ?? '', truncated: c?.finish_reason === 'length', in: j.usage?.prompt_tokens, out: j.usage?.completion_tokens};
}

// list(key) -> [{id, images?, maxTokens?}]; call(ctx, prompt, parts, onWait) -> {text, truncated, in, out}
// perPage = rough input tokens per PDF page, only for the cost estimate.
const PROVIDERS = {
  gemini: {
    perPage: 260,
    defaults: [/^gemini-[\d.]+-flash$/, /^gemini-flash-latest$/, /flash/],
    async list(key) {
      const j = await api(`${GEMINI}/models?pageSize=1000`, {headers: {'x-goog-api-key': key}});
      return (j.models || []).filter(m => m.supportedGenerationMethods?.includes('generateContent') && /^models\/gemini/.test(m.name)
        && !/tts|embed|image|audio|live|robotics|computer-use/.test(m.name)).map(m => ({id: m.name.slice(7)}));
    },
    async call({key, model}, prompt, parts, onWait) {
      const body = {contents: [{role: 'user', parts: [...parts.map(p => ({inline_data: {mime_type: p.mime, data: p.data}})), {text: prompt}]}],
        generationConfig: {responseMimeType: 'application/json'}};
      const j = await api(`${GEMINI}/models/${encodeURIComponent(model.replace(/^models\//, ''))}:generateContent`,
        {method: 'POST', headers: {'x-goog-api-key': key, 'content-type': 'application/json'}, body: JSON.stringify(body)}, onWait);
      const c = j.candidates?.[0], u = j.usageMetadata || {};
      if (!c) throw new Error('The model returned no output' + (j.promptFeedback?.blockReason ? ` (blocked: ${j.promptFeedback.blockReason})` : ''));
      return {text: (c.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join(''), truncated: c.finishReason === 'MAX_TOKENS',
        in: u.promptTokenCount, out: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0)};
    },
  },
  openai: {
    perPage: 1000,
    defaults: [/^gpt-[\d.]+-mini$/, /mini/],
    async list(key) {
      const j = await api('https://api.openai.com/v1/models', {headers: {authorization: `Bearer ${key}`}});
      return (j.data || []).map(m => ({id: m.id})).filter(m => /^(gpt-4o|gpt-4\.1|gpt-[5-9]|o[1-9])/.test(m.id)
        && !/audio|realtime|tts|transcribe|search|image|codex|-pro|deep-research|embed/.test(m.id));
    },
    call: (...a) => chatCall('https://api.openai.com/v1/chat/completions', ...a),
  },
  anthropic: {
    perPage: 1600,
    defaults: [/haiku/],
    async list(key) {
      const j = await api('https://api.anthropic.com/v1/models?limit=1000', {headers: anthropicHeaders(key)});
      return (j.data || []).map(m => ({id: m.id, maxTokens: m.max_tokens}));
    },
    async call({key, model, info}, prompt, parts, onWait) {
      const content = [...parts.map(p => ({type: p.mime === PDF ? 'document' : 'image', source: {type: 'base64', media_type: p.mime, data: p.data}})), {type: 'text', text: prompt}];
      const j = await api('https://api.anthropic.com/v1/messages', {method: 'POST', headers: {...anthropicHeaders(key), 'content-type': 'application/json'},
        body: JSON.stringify({model, max_tokens: Math.min(16000, info.maxTokens || 16000), messages: [{role: 'user', content}]})}, onWait);
      if (j.stop_reason === 'refusal') throw new Error('The model declined this request.');
      return {text: (j.content || []).filter(b => b.type === 'text').map(b => b.text).join(''), truncated: j.stop_reason === 'max_tokens',
        in: j.usage?.input_tokens, out: j.usage?.output_tokens};
    },
  },
  openrouter: {
    perPage: 1000,
    defaults: [/^google\/gemini-[\d.]+-flash$/, /gemini.*flash/],
    async list(key) {
      const j = await api('https://openrouter.ai/api/v1/models', {headers: {authorization: `Bearer ${key}`}});
      return (j.data || []).filter(m => {
        const a = m.architecture || {};
        return (a.input_modalities || []).some(x => x === 'file' || x === 'image') && (a.output_modalities || ['text']).includes('text');
      }).map(m => ({id: m.id, images: !m.architecture.input_modalities.includes('file')}));
    },
    call: (...a) => chatCall('https://openrouter.ai/api/v1/chat/completions', ...a),
  },
};

// ---------- PDF handling ----------
if (window.pdfjsLib) pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
// isEvalSupported:false blocks the malicious-font code execution bug (CVE-2024-4367) in pdf.js 3.x.
const openPdf = async file => pdfjsLib.getDocument({data: new Uint8Array(await file.arrayBuffer()), isEvalSupported: false}).promise;
const toBase64 = blob => new Promise((ok, fail) => {
  const r = new FileReader(); r.onload = () => ok(r.result.split(',')[1]); r.onerror = () => fail(r.error); r.readAsDataURL(blob);
});

async function renderPages(doc, from, to, name) {
  const out = [];
  for (let i = from; i <= to; i++) {
    const page = await doc.getPage(i);
    const base = page.getViewport({scale: 1});
    const vp = page.getViewport({scale: LONG_SIDE / Math.max(base.width, base.height)});
    const c = Object.assign(document.createElement('canvas'), {width: Math.round(vp.width), height: Math.round(vp.height)});
    await page.render({canvasContext: c.getContext('2d'), viewport: vp}).promise;
    out.push({mime: 'image/jpeg', name: `${name} page ${i}`, data: c.toDataURL('image/jpeg', 0.92).split(',')[1]});
    page.cleanup(); c.width = c.height = 0;
  }
  return out;
}

// ---------- app state + UI ----------
const $ = id => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids.filter(k => k != null && k !== false && k !== '')); return e; };
const plural = (n, word) => n ? `${n} ${word}${n === 1 ? '' : 's'}` : '';
const fmt = n => n >= 1000 ? (n / 1000).toFixed(n >= 1e4 ? 0 : 1) + 'k' : String(n || 0);
const motion = !matchMedia('(prefers-reduced-motion: reduce)').matches;
const fx = (node, frames, ms = 220) => motion && node.animate ? node.animate(frames, {duration: ms, easing: 'cubic-bezier(.2,.8,.2,1)'}).finished : Promise.resolve();
const setText = (id, text, cls = '') => {
  const e = $(id); e.className = 'status ' + cls;
  if (e.textContent === text) return;
  e.textContent = text;
  if (text) fx(e, [{opacity: 0, transform: 'translateY(-3px)'}, {opacity: 1, transform: 'none'}]);
};
const setStatus = (text, cls) => setText('keyStatus', text, cls);
const prov = () => $('provider').value;
const CUSTOM = '__custom';

let files = [], running = false, lastSchema = null, activeTab = '', modelInfo = {}, listToken = 0, unsaved = false;

// Keys live in memory; localStorage only when "Remember" is checked.
const keys = {};
for (const p in PROVIDERS) keys[p] = localStorage.getItem('pdfx.key.' + p) || '';
$('remember').checked = localStorage.getItem('pdfx.remember') === '1';
$('provider').value = PROVIDERS[localStorage.getItem('pdfx.provider')] ? localStorage.getItem('pdfx.provider') : 'gemini';
$('key').value = keys[prov()];

let keyTimer;
$('key').oninput = () => {
  keys[prov()] = $('key').value.trim();
  if ($('remember').checked) localStorage.setItem('pdfx.key.' + prov(), keys[prov()]);
  clearTimeout(keyTimer); keyTimer = setTimeout(loadModels, 600);
};
$('remember').onchange = e => {
  if (e.target.checked) { localStorage.setItem('pdfx.remember', '1'); for (const p in keys) if (keys[p]) localStorage.setItem('pdfx.key.' + p, keys[p]); }
  else { localStorage.removeItem('pdfx.remember'); for (const p in keys) localStorage.removeItem('pdfx.key.' + p); }
};
$('forget').onclick = () => {
  keys[prov()] = ''; localStorage.removeItem('pdfx.key.' + prov()); $('key').value = '';
  loadModels(); setStatus('Key forgotten.');
};
$('provider').onchange = () => {
  localStorage.setItem('pdfx.provider', prov());
  $('key').value = keys[prov()];
  loadModels(); renderFiles();
};

const addOpt = (value, text) => $('model').add(new Option(text, value));
const syncCustom = () => { $('customWrap').hidden = $('model').value !== CUSTOM; };
$('model').onchange = syncCustom;
const currentModel = () => $('model').value === CUSTOM ? $('customModel').value.trim() : $('model').value;

async function loadModels() {
  const p = prov(), key = keys[p], my = ++listToken, wasCustom = $('model').value === CUSTOM && !!$('customModel').value.trim();
  $('model').replaceChildren(); modelInfo = {};
  if (!key) { addOpt('', 'Enter your API key to load models'); addOpt(CUSTOM, 'Other model ID…'); syncCustom(); setStatus(''); return; }
  addOpt('', 'Loading models…'); setStatus('Loading models…');
  try {
    const list = (await PROVIDERS[p].list(key)).sort((a, b) => a.id.localeCompare(b.id));
    if (my !== listToken) return;
    const def = pickDefault(list.map(m => m.id), PROVIDERS[p].defaults);
    $('model').replaceChildren();
    for (const m of list) { modelInfo[m.id] = m; addOpt(m.id, m.id + (m.id === def ? '  (default)' : '') + (m.images ? '  · images only' : '')); }
    addOpt(CUSTOM, 'Other model ID…');
    $('model').value = wasCustom ? CUSTOM : def || list[0]?.id || CUSTOM;
    setStatus(list.length ? `Loaded ${list.length} models that read PDFs or images.` : 'No PDF/image models found. Type a model ID instead.', list.length ? 'ok' : 'err');
  } catch (e) {
    if (my !== listToken) return;
    $('model').replaceChildren(); addOpt(CUSTOM, 'Other model ID…');
    setStatus(`Could not load models. ${e.message}`, 'err');
  }
  syncCustom();
}

function makeCtx() {
  const provider = prov(), key = keys[provider], model = currentModel();
  const fail = msg => { setStatus(msg, 'err'); if (phone.matches) menu(true); $('key').focus({preventScroll: true}); };
  if (!key) return fail('Paste your API key first.');
  if (!model) return fail('Pick a model, or choose "Other model ID…" and type one.');
  return {provider, key, model, info: modelInfo[model] || {}};
}

$('test').onclick = async () => {
  const ctx = makeCtx(); if (!ctx) return;
  setStatus(`Testing ${ctx.model}…`);
  try { await PROVIDERS[ctx.provider].call(ctx, 'Reply with this JSON object: {"ok": true}', []); setStatus(`✓ Key works with ${ctx.model}.`, 'ok'); }
  catch (e) { setStatus(`✗ ${e.message}`, 'err'); }
};

// ----- files -----
function addFiles(list) {
  for (const file of list) {
    if (file.type !== PDF && !/\.pdf$/i.test(file.name)) continue;
    if (files.some(f => f.name === file.name && f.size === file.size)) continue;
    const f = {file, name: file.name, size: file.size, pages: null, status: 'queued', error: '', note: '', usage: null, result: null, added: performance.now()};
    files.push(f);
    if (window.pdfjsLib) openPdf(file).then(d => { f.pages = d.numPages; d.destroy(); }, () => { f.pages = 0; }).finally(renderFiles);
  }
  renderFiles();
}
$('drop').onclick = () => $('fileInput').click();
$('fileInput').onchange = e => { addFiles(e.target.files); e.target.value = ''; };
// Whole window is a drop target, so a stray drop never navigates away and loses results.
addEventListener('dragover', e => { e.preventDefault(); $('drop').classList.add('over'); });
addEventListener('dragleave', e => { if (!e.relatedTarget) $('drop').classList.remove('over'); });
addEventListener('drop', e => { e.preventDefault(); $('drop').classList.remove('over'); addFiles(e.dataTransfer.files); });

function renderFiles() {
  const now = performance.now();
  $('fileList').replaceChildren(...files.map(f => {
    const meta = [f.size < 1e6 ? `${Math.ceil(f.size / 1e3)} KB` : `${(f.size / 1e6).toFixed(1)} MB`];
    if (f.pages) meta.push(`${f.pages} page${f.pages > 1 ? 's' : ''}`);
    if (f.usage?.in || f.usage?.out) meta.push(`${fmt(f.usage.in)} in / ${fmt(f.usage.out)} out tokens`);
    else if (f.pages && f.status !== 'failed') meta.push(`≈${fmt(f.pages * PROVIDERS[prov()].perPage + 600)} input tokens`);
    if (f.size > BIG_FILE || f.pages > MAX_PDF_PAGES) meta.push('large: will be sent as page images in batches');
    // Rows are rebuilt on every render; a negative delay lets a new row's slide-in continue instead of restarting.
    const age = now - f.added, msg = f.error || f.wait || f.note;
    return el('li', {className: `file ${f.status}${age < 400 ? ' new' : ''}`, style: age < 400 ? `animation-delay:-${Math.round(age)}ms` : ''},
      el('div', {className: 'ico', textContent: 'PDF', ariaHidden: 'true'}),
      el('div', {className: 'fname', textContent: f.name}),
      el('span', {className: 'badge ' + f.status, textContent: f.status}),
      el('button', {className: 'x', type: 'button', title: 'Remove file', ariaLabel: 'Remove ' + f.name, disabled: running, textContent: '×',
        onclick: () => { files.splice(files.indexOf(f), 1); renderFiles(); renderResults(); }}),
      el('div', {className: 'meta', textContent: meta.join(' · ')}),
      msg && el('div', {className: 'msg' + (f.error ? ' err' : ''), textContent: msg}));
  }));
  $('extract').disabled = $('reextract').disabled = running || !files.length;
  $('extract').classList.toggle('busy', running);
  $('navFiles').textContent = plural(files.length, 'file');
}

// ----- columns -----
const colsEl = $('columns');
colsEl.value = localStorage.getItem('pdfx.columns') ?? PRESETS.stock;
const syncPreset = () => { $('preset').value = Object.keys(PRESETS).find(k => PRESETS[k] === colsEl.value.trim()) || 'custom'; };
function showSchema() {
  const s = parseSchema(colsEl.value);
  $('navCols').textContent = s.bad.length ? 'fix' : plural(s.tables.length, 'sheet') || 'auto';
  if (s.bad.length) return setText('schemaInfo', `Fix these lines (format is "Table: Column 1, Column 2"): ${s.bad.join(' | ')}`, 'err');
  setText('schemaInfo', s.tables.length ? `${s.tables.length} sheet${s.tables.length > 1 ? 's' : ''}: ` + s.tables.map(t => `${t.name} (${t.columns.length} columns)`).join(', ')
    : 'Auto-detect: the model picks the tables and columns.');
}
function setColumns(text) { colsEl.value = text; localStorage.setItem('pdfx.columns', text); syncPreset(); showSchema(); }
colsEl.oninput = () => { localStorage.setItem('pdfx.columns', colsEl.value); syncPreset(); showSchema(); };
$('preset').onchange = e => {
  const k = e.target.value;
  if (k === 'custom') return;
  const isPreset = Object.values(PRESETS).includes(colsEl.value.trim()) || !colsEl.value.trim();
  if (!isPreset && !confirm('Replace your custom columns with this preset?')) return syncPreset();
  setColumns(PRESETS[k]);
};
$('useCols').onclick = () => {
  const keep = colsEl.value.split('\n').filter(l => l.trim().startsWith('#') && !PRESETS.auto.includes(l.trim()));
  const lines = tableNames().map(t => `${t.replace(/:/g, ' ')}: ${columnsFor(t).map(c => c.replace(/,/g, ' ')).join(', ')}`);
  setColumns([...keep, ...lines].join('\n'));
  colsEl.scrollIntoView({block: 'center', behavior: 'smooth'});
};

// ----- extraction -----
async function processFile(f, ctx) {
  f.status = 'processing'; f.usage = {in: 0, out: 0}; f.note = ''; renderFiles();
  const P = PROVIDERS[ctx.provider];
  const onWait = msg => { f.wait = msg; renderFiles(); };
  const ask = async parts => {
    for (let attempt = 0; ; attempt++) {
      const r = await P.call(ctx, ctx.prompt, parts, onWait);
      f.wait = '';
      f.usage.in += r.in || 0; f.usage.out += r.out || 0; renderFiles();
      try { return parseModelJSON(r.text); }
      catch (e) {
        if (r.truncated) throw Object.assign(new Error('The reply was cut off because it was too long.'), {truncated: true});
        if (attempt) throw new Error(`The model did not return valid JSON (${e.message}). Reply began: ${JSON.stringify(r.text.slice(0, 120))}`);
      }
    }
  };
  try {
    let tables, why = '';
    const big = f.size > BIG_FILE || f.pages > MAX_PDF_PAGES;
    if (!big && !ctx.info.images) {
      try {
        tables = await ask([{mime: PDF, name: f.name, data: await toBase64(f.file)}]);
      } catch (e) {
        const rejected = [400, 413, 415, 422].includes(e.status) && !/api.?key|auth|permission|credential/i.test(e.message);
        if (!window.pdfjsLib || !(rejected || (e.truncated && f.pages > PAGE_BATCH))) throw e;
        why = e.truncated ? 'reply too long for one request' : `PDF not accepted: ${e.message}`;
      }
    } else why = big ? 'large file' : 'model reads images only';
    if (!tables) {
      if (!window.pdfjsLib) throw new Error('Cannot render pages: pdf.js did not load (check your connection).');
      tables = [];
      const doc = await openPdf(f.file);
      try {
        for (let p = 1; p <= doc.numPages; p += PAGE_BATCH) {
          const to = Math.min(doc.numPages, p + PAGE_BATCH - 1);
          f.note = `Sending pages ${p}–${to} of ${doc.numPages} as images (${why})…`; renderFiles();
          tables.push(...await ask(await renderPages(doc, p, to, f.name)));
        }
      } finally { doc.destroy(); }
      f.note = `Sent as page images (${why}).`;
    }
    f.result = toResult(tables, ctx.schema);
    f.status = 'done';
    if (!Object.values(f.result).some(rows => rows.length)) f.note = (f.note ? f.note + ' ' : '') + 'No rows found.';
  } catch (e) {
    f.status = 'failed'; f.error = e.message || String(e);
    return e.quotaGone;
  } finally {
    renderFiles(); renderResults();
  }
}

async function run(all) {
  const ctx = makeCtx(); if (!ctx) return;
  const schema = parseSchema(colsEl.value);
  if (schema.bad.length) { showSchema(); return colsEl.focus(); }
  const queue = files.filter(f => all || f.status !== 'done');
  if (!queue.length) return setText('runStatus', 'All files are already extracted. Use "Re-extract all" to run them again.');
  ctx.schema = lastSchema = schema;
  ctx.prompt = buildPrompt(schema);
  for (const f of queue) Object.assign(f, {status: 'queued', error: '', note: '', wait: '', usage: null, result: null});
  running = true; setText('runStatus', `Extracting ${queue.length} file${queue.length > 1 ? 's' : ''} with ${ctx.model}…`);
  renderFiles(); renderResults();
  // One file at a time, to stay under rate limits. Stop early if the quota is gone: every next file would fail too.
  let quotaGone = false;
  for (const f of queue) if ((quotaGone = await processFile(f, ctx))) break;
  running = false; unsaved = true;
  renderFiles(); renderResults();
  const failed = files.filter(f => f.status === 'failed').length;
  if (quotaGone) return setText('runStatus', `Stopped: your quota for ${ctx.model} is used up (see the error above). Pick another model, wait for the quota to reset, or add billing, then click Extract to continue.`, 'err');
  setText('runStatus', failed ? `${failed} file${failed > 1 ? 's' : ''} failed. See the error under each file.` : 'Done. Check the results below, then download.', failed ? 'err' : 'ok');
}
$('extract').onclick = () => run(false);
$('reextract').onclick = () => run(true);

// ----- results -----
function tableNames() {
  const names = (lastSchema?.tables || []).map(t => t.name);
  for (const f of files) for (const t of Object.keys(f.result || {})) if (!names.includes(t)) names.push(t);
  return names;
}
function columnsFor(t) {
  const cols = [...(lastSchema?.tables.find(x => x.name === t)?.columns || [])];
  for (const f of files) for (const r of f.result?.[t] || []) for (const k of Object.keys(r)) if (!cols.includes(k)) cols.push(k);
  return cols;
}

function renderResults() {
  const done = files.filter(f => f.result);
  $('resultsBody').hidden = !done.length; $('noResults').hidden = !!done.length;
  $('navRows').textContent = plural(done.reduce((n, f) => n + Object.values(f.result).reduce((m, rows) => m + rows.length, 0), 0), 'row');
  if (!done.length) { $('useCols').hidden = true; return; }
  const names = tableNames();
  if (!names.includes(activeTab)) activeTab = names[0];
  $('useCols').hidden = !!lastSchema?.tables.length || running;
  $('tabs').replaceChildren(...names.map(t => el('button', {
    type: 'button', role: 'tab', ariaSelected: String(t === activeTab), className: t === activeTab ? 'tab on' : 'tab',
    onclick: () => { activeTab = t; renderResults(); fx($('grid'), [{opacity: 0}, {opacity: 1}], 200); }},
    t, el('span', {className: 'count', textContent: done.reduce((n, f) => n + (f.result[t]?.length || 0), 0)}))));
  const t = activeTab, cols = columnsFor(t);
  const rows = done.flatMap(f => (f.result[t] || []).map(row => el('tr', {},
    ...cols.map(c => el('td', {contentEditable: 'true', textContent: row[c] ?? '',
      oninput: e => { row[c] = e.target.textContent; unsaved = true; },
      onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); } }})),
    el('td', {className: 'src', textContent: f.name}),
    el('td', {}, el('button', {className: 'x', type: 'button', title: 'Delete row', ariaLabel: 'Delete row', textContent: '×',
      onclick: e => fx(e.currentTarget.closest('tr'), [{opacity: 1}, {opacity: 0, transform: 'translateX(12px)'}], 180).then(() => {
        const i = f.result[t].indexOf(row);
        if (i >= 0) { f.result[t].splice(i, 1); unsaved = true; renderResults(); }
      })})))));
  $('grid').replaceChildren(
    el('thead', {}, el('tr', {}, ...cols.map(c => el('th', {textContent: c})), el('th', {textContent: 'Source file'}), el('th'))),
    el('tbody', {}, ...rows));
  $('empty').hidden = rows.length > 0;
}

$('download').onclick = () => {
  if (!window.XLSX) return alert('The Excel library did not load. Check your internet connection and reload the page.');
  const convert = $('convertNums').checked, wb = XLSX.utils.book_new(), used = new Set();
  const add = (name, cols, rows) => XLSX.utils.book_append_sheet(wb,
    XLSX.utils.aoa_to_sheet([cols, ...rows.map(r => cols.map(c => cellValue(c, r[c] ?? '', convert)))]), sheetName(name, used));
  const done = files.filter(f => f.result);
  if ($('perFile').checked) {
    for (const f of done) for (const t of tableNames()) if (f.result[t]?.length) add(`${f.name.replace(/\.pdf$/i, '')} - ${t}`, columnsFor(t), f.result[t]);
  } else {
    for (const t of tableNames()) add(t, [...columnsFor(t), 'Source file'], done.flatMap(f => (f.result[t] || []).map(r => ({...r, 'Source file': f.name}))));
  }
  if (!wb.SheetNames.length) return alert('There are no rows to export.');
  XLSX.writeFile(wb, `extracted-${new Date().toISOString().slice(0, 10)}.xlsx`);
  unsaved = false;
  $('download').textContent = 'Downloaded ✓';
  setTimeout(() => { $('download').textContent = 'Download Excel'; }, 1600);
};
addEventListener('beforeunload', e => { if (unsaved && files.some(f => f.result)) { e.preventDefault(); e.returnValue = ''; } });

// ----- sidebar: drawer on phones, highlight the section in view -----
const phone = matchMedia('(max-width: 900px)');
function menu(open) { $('side').classList.toggle('open', open); $('scrim').classList.toggle('on', open); $('menu').setAttribute('aria-expanded', open); }
$('menu').onclick = () => menu(!$('side').classList.contains('open'));
$('scrim').onclick = () => menu(false);
addEventListener('keydown', e => { if (e.key === 'Escape') menu(false); });
for (const a of document.querySelectorAll('.nav a')) a.addEventListener('click', () => menu(false));
function spy() {
  const secs = ['upload', 'cols', 'results'].map($);
  const atEnd = innerHeight + scrollY >= document.documentElement.scrollHeight - 4;
  const cur = atEnd ? secs.at(-1) : secs.filter(s => s.getBoundingClientRect().top < innerHeight * .4).at(-1) || secs[0];
  for (const a of document.querySelectorAll('.nav a')) a.classList.toggle('on', a.getAttribute('href') === '#' + cur.id);
}
addEventListener('scroll', spy, {passive: true});

// ----- start -----
syncPreset(); showSchema(); loadModels(); renderFiles(); renderResults(); spy();