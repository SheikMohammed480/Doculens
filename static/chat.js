// DocuLens — chat (threads, memory, streaming, export), multi-file upload, and document viewer.
// Loaded after app.js; shares its globals (authFetch, showToast, escapeHtml, currentUserInfo, ...).

// =====================================================================
// CHAT: threads, memory, streaming, copy / export
// =====================================================================
const chatState = { chats: [], activeId: null, abort: null, streaming: false };
const evidenceIndex = {};            // "doc|page" -> passage text (for viewer highlighting)
const drawerState = { filename: '', page: 1 };

function chatStorageKey() { return 'doculens_chats_' + ((currentUserInfo && currentUserInfo.id) || 'anon'); }
function loadChats() {
    try { chatState.chats = JSON.parse(localStorage.getItem(chatStorageKey()) || '[]'); } catch (e) { chatState.chats = []; }
    chatState.activeId = null;
}
function saveChats() {
    chatState.chats = chatState.chats.slice(0, 30);
    try { localStorage.setItem(chatStorageKey(), JSON.stringify(chatState.chats)); } catch (e) { /* storage full */ }
}
function activeChat() { return chatState.chats.find(c => c.id === chatState.activeId) || null; }

function newChat() {
    if (chatState.streaming) return;
    chatState.activeId = null;
    renderChat();
    renderHistory();
    switchTab('copilot');
    const input = document.getElementById('mainQueryInput');
    if (input) input.focus();
}
function openChat(id) {
    if (chatState.streaming) return;
    chatState.activeId = id;
    renderChat();
    renderHistory();
    switchTab('copilot');
}
function deleteChat(id) {
    if (chatState.streaming) return;
    chatState.chats = chatState.chats.filter(c => c.id !== id);
    if (chatState.activeId === id) chatState.activeId = null;
    saveChats();
    renderChat();
    renderHistory();
}

function renderHistory() {
    const list = document.getElementById('chatHistoryList');
    if (!list) return;
    if (!chatState.chats.length) {
        list.innerHTML = '<div class="text-[11px] text-slate-500 font-mono px-1">No saved chats yet.</div>';
        return;
    }
    list.innerHTML = '';
    chatState.chats.forEach(c => {
        const row = document.createElement('div');
        const active = c.id === chatState.activeId;
        row.className = `group flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg cursor-pointer text-[11px] border ${active ? 'bg-sky-500/10 border-sky-500/30 text-sky-300' : 'bg-slate-900/50 border-transparent hover:bg-slate-800/80 text-slate-300'}`;
        row.innerHTML = `<span class="truncate" title="${escapeHtml(c.title)}">💬 ${escapeHtml(c.title)}</span>
            <button type="button" class="chat-del opacity-0 group-hover:opacity-100 text-slate-500 hover:text-rose-400" title="Delete chat">✕</button>`;
        row.addEventListener('click', () => openChat(c.id));
        row.querySelector('.chat-del').addEventListener('click', (ev) => { ev.stopPropagation(); deleteChat(c.id); });
        list.appendChild(row);
    });
}

function formatAnswerHtml(text) {
    let html = escapeHtml(text || '');
    html = html.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/\[(?:Doc:\s*)?([^,\]]+),\s*Page:\s*(\d+)(?:,\s*Section:[^\]]*)?\]/g, (m, doc, page) => {
        const d = doc.trim(), p = page.trim();
        return `<button type="button" class="inline-citation inline-flex items-center gap-1 px-2 py-0.5 rounded bg-sky-950 border border-sky-800 text-sky-300 font-mono text-[11px] hover:bg-sky-900 transition" data-doc="${d}" data-page="${p}">📑 ${d} • p.${p}</button>`;
    });
    return html;
}

function badgeHtml(discrepancy) {
    return discrepancy
        ? '<span class="text-[10px] font-extrabold px-3 py-1 rounded-full uppercase tracking-wider bg-rose-500/20 text-rose-400 border border-rose-500/30">🚨 Discrepancy / non-compliance</span>'
        : '<span class="text-[10px] font-extrabold px-3 py-1 rounded-full uppercase tracking-wider bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">✅ Grounded</span>';
}

function evidenceHtml(passages) {
    if (!passages || !passages.length) return '';
    const rows = passages.map((p, i) => {
        const doc = p.document_filename || p.document || '';
        const page = p.page_number || p.page || 1;
        const score = (p.rerank_score !== undefined && p.rerank_score !== null) ? Number(p.rerank_score).toFixed(3) : 'n/a';
        const text = p.content || p.child_content || p.parent_content || '';
        evidenceIndex[`${doc}|${page}`] = text;
        return `<div class="p-3 bg-slate-900/90 rounded-xl border border-slate-800 text-xs text-slate-300 space-y-1.5">
            <div class="flex justify-between items-center text-[10px] text-slate-400 font-mono gap-2">
                <span class="text-sky-400 font-semibold truncate">#${i + 1} • ${escapeHtml(doc)} (p.${page})</span>
                <span class="flex items-center gap-2 flex-shrink-0">
                    <span class="bg-slate-800 px-2 py-0.5 rounded text-amber-300">score ${score}</span>
                    <button type="button" class="open-viewer-btn text-sky-400 hover:text-sky-300 font-bold" data-doc="${escapeHtml(doc)}" data-page="${page}">open ↗</button>
                </span>
            </div>
            <div class="font-mono text-slate-200 text-[11px] leading-relaxed whitespace-pre-wrap">${escapeHtml(text)}</div>
        </div>`;
    }).join('');
    return `<details class="group pt-3 border-t border-slate-800/80">
        <summary class="flex justify-between items-center text-[11px] font-bold uppercase tracking-wider text-slate-400 cursor-pointer hover:text-white select-none">
            <span>📑 Ranked evidence (${passages.length} passages)</span><span class="group-open:rotate-180 transition-transform">▼</span>
        </summary><div class="mt-3 space-y-2.5">${rows}</div></details>`;
}

function citationPillsHtml(citations) {
    if (!citations || !citations.length) return '';
    const seen = new Set();
    const pills = citations.filter(c => { const k = c.document + '|' + c.page; if (seen.has(k)) return false; seen.add(k); return true; })
        .map(c => `<button type="button" class="citation-pill px-3 py-1.5 rounded-lg bg-sky-950/60 hover:bg-sky-900/80 border border-sky-800/80 text-sky-300 font-mono text-xs" data-doc="${escapeHtml(c.document)}" data-page="${c.page}">📑 ${escapeHtml(c.document)} (pg ${c.page})</button>`).join('');
    return `<div class="pt-3 border-t border-slate-800/80"><p class="text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-2">📌 Verified citations</p><div class="flex flex-wrap gap-2">${pills}</div></div>`;
}

function buildMessageEl(msg, index) {
    const el = document.createElement('div');
    el.className = 'msg-in';
    el.dataset.index = index;
    if (msg.role === 'user') {
        el.innerHTML = `<div class="flex justify-end"><div class="max-w-[85%] rounded-2xl rounded-tr-sm bg-sky-600/90 text-white text-sm px-4 py-2.5 shadow-lg whitespace-pre-wrap">${escapeHtml(msg.content)}</div></div>`;
        return el;
    }
    el.innerHTML = `<div class="glass-panel rounded-2xl rounded-tl-sm p-5 shadow-xl space-y-3">
        <div class="flex items-center justify-between gap-3">
            <div class="flex items-center gap-2 text-[11px] text-slate-400 font-mono"><span class="w-7 h-7 rounded-lg bg-sky-500/20 text-sky-400 flex items-center justify-center">✨</span><span class="msg-model"></span></div>
            <div class="msg-badge"></div>
        </div>
        <div class="answer-body text-slate-200 text-sm leading-relaxed whitespace-pre-line font-medium"></div>
        <div class="msg-extras space-y-3"></div>
        <div class="msg-actions flex items-center gap-2 pt-1"></div>
    </div>`;
    fillAssistantEl(el, msg, false);
    return el;
}

function fillAssistantEl(el, msg, streaming) {
    const body = el.querySelector('.answer-body');
    body.innerHTML = msg.error
        ? `<span class="text-rose-400">${escapeHtml(msg.error)}</span>`
        : (msg.content ? formatAnswerHtml(msg.content) : (streaming ? '<span class="text-slate-400 font-mono text-xs">Searching authorized documents (hybrid BM25 + vectors → rerank)…</span>' : ''));
    body.classList.toggle('caret', !!streaming && !!msg.content);
    el.querySelector('.msg-model').textContent = msg.model || 'DocuLens';
    const unavailable = (msg.content || '').includes('Inference Unavailable');
    el.querySelector('.msg-badge').innerHTML = (streaming || msg.error || !msg.content) ? '' : (unavailable
        ? '<span class="text-[10px] font-extrabold px-3 py-1 rounded-full uppercase tracking-wider bg-amber-500/20 text-amber-400 border border-amber-500/30">⚠️ No AI model connected</span>'
        : badgeHtml(msg.discrepancy));
    el.querySelector('.msg-extras').innerHTML = (streaming ? '' : citationPillsHtml(msg.citations)) + evidenceHtml(msg.evidence);
    const actions = el.querySelector('.msg-actions');
    if (streaming) { actions.innerHTML = ''; return; }
    actions.innerHTML = `<button type="button" class="act-copy px-2.5 py-1 rounded-lg bg-slate-900/80 hover:bg-slate-800 border border-slate-700/80 text-[11px] text-slate-300">📋 Copy</button>
        <button type="button" class="act-regen px-2.5 py-1 rounded-lg bg-slate-900/80 hover:bg-slate-800 border border-slate-700/80 text-[11px] text-slate-300">↻ Regenerate</button>`;
    actions.querySelector('.act-copy').addEventListener('click', async (ev) => {
        const btn = ev.currentTarget;
        try { await navigator.clipboard.writeText(msg.content || ''); btn.textContent = '✅ Copied'; setTimeout(() => { btn.textContent = '📋 Copy'; }, 1500); }
        catch (e) { showToast('Copy failed — select the text manually.', false); }
    });
    actions.querySelector('.act-regen').addEventListener('click', () => regenerate(parseInt(el.dataset.index, 10)));
}

function renderChat() {
    const thread = document.getElementById('chatThread');
    const welcome = document.getElementById('chatWelcome');
    const title = document.getElementById('chatTitle');
    if (!thread) return;
    const chat = activeChat();
    thread.innerHTML = '';
    if (chat) chat.messages.forEach((m, i) => thread.appendChild(buildMessageEl(m, i)));
    if (welcome) welcome.classList.toggle('hidden', !!(chat && chat.messages.length));
    if (title) title.textContent = chat ? chat.title : 'New chat';
    const c = document.getElementById('chatStreamContainer');
    if (c) c.scrollTop = c.scrollHeight;
}

function setBusy(busy) {
    chatState.streaming = busy;
    const txt = document.getElementById('askBtnText');
    if (txt) txt.textContent = busy ? '■ Stop' : 'Ask Copilot';
}

function historyForRequest(messages) {
    return messages.filter(m => !m.error && m.content).slice(-6)
        .map(m => ({ role: m.role, content: m.role === 'assistant' ? m.content.replace(/\[Doc:[^\]]*\]/g, '').trim() : m.content }));
}

async function regenerate(assistantIndex) {
    const chat = activeChat();
    if (!chat || chatState.streaming) return;
    const userMsg = chat.messages[assistantIndex - 1];
    if (!userMsg || userMsg.role !== 'user') return;
    chat.messages.splice(assistantIndex - 1);     // drop old question+answer; re-ask cleanly
    await runQuery(userMsg.content);
}

async function executeAudit() {
    if (chatState.streaming) {            // the button doubles as "Stop"
        if (chatState.abort) chatState.abort.abort();
        return;
    }
    const input = document.getElementById('mainQueryInput');
    const query = input ? input.value.trim() : '';
    if (!query) { showToast('Please enter a question or pick a suggested inquiry.', false); return; }
    if (input) input.value = '';
    await runQuery(query);
}

async function runQuery(query) {
    const scopeSelect = document.getElementById('docScopeSelect');
    const selectedScope = scopeSelect ? scopeSelect.value : 'All Documents';
    const targetDoc = selectedScope === 'All Documents' ? null : selectedScope;

    let chat = activeChat();
    if (!chat) {
        chat = { id: 'c' + Date.now(), title: query.length > 48 ? query.slice(0, 48) + '…' : query, messages: [] };
        chatState.chats.unshift(chat);
        chatState.activeId = chat.id;
    }
    const history = historyForRequest(chat.messages);
    chat.messages.push({ role: 'user', content: query });
    const aMsg = { role: 'assistant', content: '', citations: [], evidence: null, discrepancy: false, model: '' };
    chat.messages.push(aMsg);
    renderChat();
    renderHistory();

    const thread = document.getElementById('chatThread');
    const aEl = thread.lastElementChild;
    const scroller = document.getElementById('chatStreamContainer');
    fillAssistantEl(aEl, aMsg, true);
    scroller.scrollTop = scroller.scrollHeight;

    chatState.abort = new AbortController();
    setBusy(true);
    let aborted = false;

    try {
        const res = await authFetch('/api/query/stream', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query, target_document: targetDoc, top_k: 5, history }),
            signal: chatState.abort.signal
        });
        if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            if (res.status === 401) { exitStudio(); throw new Error('Session expired — please sign in again.'); }
            throw new Error(err.detail || `Request failed (${res.status})`);
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let finalData = null;
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let nl;
            while ((nl = buffer.indexOf('\n')) >= 0) {
                const line = buffer.slice(0, nl).trim();
                buffer = buffer.slice(nl + 1);
                if (!line) continue;
                const ev = JSON.parse(line);
                if (ev.type === 'meta') {
                    aMsg.evidence = (ev.retrieved_passages || []).map(p => ({
                        document_filename: p.document_filename, page_number: p.page_number,
                        rerank_score: p.rerank_score, content: (p.content || p.child_content || '').slice(0, 900)
                    }));
                    aMsg.model = ev.model_used || '';
                    fillAssistantEl(aEl, aMsg, true);
                } else if (ev.type === 'token') {
                    aMsg.content += ev.text;
                    const body = aEl.querySelector('.answer-body');
                    body.innerHTML = formatAnswerHtml(aMsg.content);
                    body.classList.add('caret');
                } else if (ev.type === 'done') {
                    finalData = ev;
                } else if (ev.type === 'error') {
                    throw new Error(ev.detail || 'Generation failed');
                }
                scroller.scrollTop = scroller.scrollHeight;
            }
        }
        if (finalData) {
            aMsg.content = finalData.answer || aMsg.content;
            aMsg.citations = finalData.citations || [];
            aMsg.discrepancy = !!finalData.has_discrepancy;
            aMsg.model = finalData.model_used || aMsg.model;
        }
        await tryLocalOllamaBridge(aMsg, query);
    } catch (err) {
        if (err.name === 'AbortError') { aborted = true; if (!aMsg.content) aMsg.error = 'Generation stopped.'; }
        else { aMsg.error = err.message; showToast(`Query failed: ${err.message}`, false); }
    } finally {
        setBusy(false);
        chatState.abort = null;
        if (aborted && aMsg.content) {
            aMsg.citations = [...aMsg.content.matchAll(/\[Doc:\s*([^,\]]+),\s*Page:\s*(\d+)/g)]
                .map(x => ({ document: x[1].trim(), page: parseInt(x[2], 10) }));
        }
        fillAssistantEl(aEl, aMsg, false);
        saveChats();
        renderHistory();
        scroller.scrollTop = scroller.scrollHeight;
    }
}

// Optional bridge: no server LLM, but the user connected Ollama on their own machine -> synthesize in the browser.
async function tryLocalOllamaBridge(aMsg, query) {
    if (localStorage.getItem('doculens_use_local_ollama') !== 'true') return;
    if (!aMsg.content.includes('AI Neural Model Inference Unavailable') || !aMsg.evidence || !aMsg.evidence.length) return;
    try {
        const model = localStorage.getItem('doculens_local_model_name') || 'qwen2.5:1.5b';
        const ctx = aMsg.evidence.slice(0, 4).map((p, i) => `--- EXCERPT ${i + 1} [Doc: ${p.document_filename}, Page: ${p.page_number}] ---\n${p.content}`).join('\n\n');
        const r = await fetch('http://localhost:11434/api/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model, stream: false, options: { temperature: 0.1, num_predict: 450 }, messages: [
                { role: 'system', content: 'You are an enterprise document assistant. Answer strictly from the excerpts, concisely, and end with [Doc: <file>, Page: <n>].' },
                { role: 'user', content: `${ctx}\n\nQUESTION: ${query}` }] })
        });
        if (r.ok) {
            const d = await r.json();
            if (d.message && d.message.content) {
                aMsg.content = d.message.content;
                aMsg.citations = [...aMsg.content.matchAll(/\[Doc:\s*([^,\]]+),\s*Page:\s*(\d+)/g)].map(x => ({ document: x[1].trim(), page: parseInt(x[2], 10) }));
                aMsg.model = 'Local Ollama: ' + model;
            }
        }
    } catch (e) { console.warn('Local Ollama bridge failed:', e); }
}

// ---------------- Export ----------------
function chatToMarkdown(chat) {
    const lines = [`# ${chat.title}`, '', `_Exported from DocuLens on ${new Date().toLocaleString()}_`, ''];
    chat.messages.forEach(m => {
        if (m.role === 'user') { lines.push('## 🧑 Question', '', m.content, ''); }
        else {
            lines.push(`## 🤖 Answer${m.model ? ` (${m.model})` : ''}`, '', m.error ? `> ⚠️ ${m.error}` : m.content, '');
            if (m.discrepancy) lines.push('**⚠️ Discrepancy / non-compliance flagged**', '');
            if (m.citations && m.citations.length) lines.push('**Sources:** ' + [...new Set(m.citations.map(c => `${c.document} p.${c.page}`))].join('; '), '');
        }
    });
    return lines.join('\n');
}
function downloadText(filename, text, mime) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: mime }));
    a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function exportChatMarkdown() {
    const chat = activeChat();
    if (!chat || !chat.messages.length) { showToast('Nothing to export yet — ask a question first.', false); return; }
    downloadText(`${chat.title.replace(/[^\w\- ]+/g, '').trim().slice(0, 40) || 'chat'}.md`, chatToMarkdown(chat), 'text/markdown');
    showToast('Chat exported as Markdown.', true);
}
function exportChatPdf() {
    const chat = activeChat();
    if (!chat || !chat.messages.length) { showToast('Nothing to export yet — ask a question first.', false); return; }
    const body = chat.messages.map(m => m.role === 'user'
        ? `<h3>Question</h3><p>${escapeHtml(m.content)}</p>`
        : `<h3>Answer${m.model ? ' <small>(' + escapeHtml(m.model) + ')</small>' : ''}</h3><p>${escapeHtml(m.error || m.content).replace(/\n/g, '<br>')}</p>` +
          (m.discrepancy ? '<p><b>⚠ Discrepancy / non-compliance flagged</b></p>' : '') +
          (m.citations && m.citations.length ? `<p class="src">Sources: ${escapeHtml([...new Set(m.citations.map(c => c.document + ' p.' + c.page))].join('; '))}</p>` : '')).join('');
    const w = window.open('', '_blank');
    if (!w) { showToast('Pop-up blocked — allow pop-ups to print.', false); return; }
    w.document.write(`<!doctype html><title>${escapeHtml(chat.title)}</title><style>body{font:14px/1.55 system-ui,sans-serif;max-width:760px;margin:30px auto;color:#111}h1{font-size:20px}h3{margin:18px 0 4px;color:#0369a1}p{margin:0 0 6px}.src{color:#555;font-size:12px}</style><h1>${escapeHtml(chat.title)}</h1><p class="src">DocuLens export • ${new Date().toLocaleString()}</p>${body}`);
    w.document.close(); w.focus(); setTimeout(() => w.print(), 300);
}

// =====================================================================
// UPLOAD: multi-file, drag & drop, per-file progress
// =====================================================================
function uploadOne(file, row) {
    return new Promise((resolve) => {
        const bar = row.querySelector('.up-bar'), status = row.querySelector('.up-status');
        if (!file.name.toLowerCase().endsWith('.pdf')) { status.textContent = '✗ not a PDF'; status.className = 'up-status text-rose-400'; return resolve(null); }
        const xhr = new XMLHttpRequest();
        xhr.open('POST', '/api/upload');
        if (currentAuthToken) xhr.setRequestHeader('Authorization', `Bearer ${currentAuthToken}`);
        xhr.upload.onprogress = (e) => {
            if (e.lengthComputable) { const pct = Math.round(e.loaded / e.total * 100); bar.style.width = pct + '%'; status.textContent = pct < 100 ? pct + '%' : 'indexing…'; }
        };
        xhr.onload = () => {
            let data = {}; try { data = JSON.parse(xhr.responseText); } catch (e) { /* ignore */ }
            if (xhr.status >= 200 && xhr.status < 300) {
                bar.style.width = '100%'; bar.className = 'up-bar h-full bg-emerald-500 transition-all';
                status.textContent = `✓ ${data.pages} pg • ${data.chunks} chunks`; status.className = 'up-status text-emerald-400';
                resolve(data);
            } else {
                bar.className = 'up-bar h-full bg-rose-500 transition-all'; bar.style.width = '100%';
                status.textContent = '✗ ' + (data.detail || 'failed'); status.className = 'up-status text-rose-400';
                resolve(null);
            }
        };
        xhr.onerror = () => { status.textContent = '✗ network error'; status.className = 'up-status text-rose-400'; resolve(null); };
        const fd = new FormData(); fd.append('file', file);
        xhr.send(fd);
    });
}

async function handleFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    const queue = document.getElementById('uploadQueue');
    const uploaded = [];
    for (const file of files) {
        const row = document.createElement('div');
        row.className = 'text-[10px] font-mono text-slate-300 bg-slate-900/60 border border-slate-800 rounded-lg p-1.5';
        row.innerHTML = `<div class="flex justify-between gap-2"><span class="truncate">${escapeHtml(file.name)}</span><span class="up-status text-slate-400">0%</span></div>
            <div class="mt-1 h-1 rounded bg-slate-800 overflow-hidden"><div class="up-bar h-full bg-sky-500 transition-all" style="width:0%"></div></div>`;
        queue.appendChild(row);
        const data = await uploadOne(file, row);
        if (data) uploaded.push(data);
        setTimeout(() => row.remove(), data ? 5000 : 9000);
    }
    if (uploaded.length) {
        await fetchDocuments();
        showToast(`Indexed ${uploaded.length} document${uploaded.length > 1 ? 's' : ''}.`, true);
        const select = document.getElementById('docScopeSelect');
        if (select && uploaded.length === 1) select.value = uploaded[0].filename;
    } else {
        showToast('No documents were indexed — see the upload list for details.', false);
    }
}
async function handleFileUpload(file) { if (file) await handleFiles([file]); }

// =====================================================================
// DOCUMENT VIEWER (PDF + extracted text with highlighted evidence)
// =====================================================================
const viewerState = { blobUrl: null };

function normWs(t) { return (t || '').replace(/\s+/g, ' ').trim(); }

function highlightedPageHtml(content, highlight) {
    const text = content || '';
    if (!highlight) return escapeHtml(text);
    const flat = text.replace(/\s+/g, ' ');
    const hl = normWs(highlight);
    const idx = hl ? flat.toLowerCase().indexOf(hl.slice(0, 160).toLowerCase()) : -1;
    if (idx < 0) return escapeHtml(text);
    const hitLen = Math.min(hl.length, flat.length - idx);
    return escapeHtml(flat.slice(0, idx)) + '<mark class="ev-hit">' + escapeHtml(flat.slice(idx, idx + hitLen)) + '</mark>' + escapeHtml(flat.slice(idx + hitLen));
}

function setViewerTab(tab) {
    const frame = document.getElementById('viewerFrame'), text = document.getElementById('viewerText');
    const on = 'px-3 py-1.5 rounded-lg text-[11px] font-bold bg-sky-500/10 text-sky-400 border border-sky-500/30';
    const off = 'px-3 py-1.5 rounded-lg text-[11px] font-bold text-slate-400 hover:text-white hover:bg-slate-800/50';
    document.getElementById('viewerTabPdf').className = tab === 'pdf' ? on : off;
    document.getElementById('viewerTabText').className = tab === 'text' ? on : off;
    frame.classList.toggle('hidden', tab !== 'pdf');
    text.classList.toggle('hidden', tab !== 'text');
    if (tab === 'text') { const t = text.querySelector('[data-target="1"]'); if (t) t.scrollIntoView({ block: 'start' }); }
}

async function openViewer(filename, page, highlight) {
    const modal = document.getElementById('viewerModal');
    const frame = document.getElementById('viewerFrame');
    const textBox = document.getElementById('viewerText');
    const msg = document.getElementById('viewerMsg');
    page = page || 1;
    highlight = highlight || evidenceIndex[`${filename}|${page}`] || '';
    document.getElementById('viewerTitle').textContent = filename;
    document.getElementById('viewerSub').textContent = `Page ${page}`;
    modal.classList.remove('hidden');
    msg.classList.remove('hidden'); msg.textContent = 'Loading document…';
    textBox.innerHTML = ''; frame.removeAttribute('src');
    if (viewerState.blobUrl) { URL.revokeObjectURL(viewerState.blobUrl); viewerState.blobUrl = null; }

    try {
        const r = await authFetch(`/api/documents/${encodeURIComponent(filename)}/pages`);
        const d = await r.json();
        if (!r.ok) throw new Error(d.detail || 'Access denied');
        textBox.innerHTML = d.pages.map(p => `<div ${p.page === page ? 'data-target="1"' : ''} class="p-4 rounded-xl border ${p.page === page ? 'border-sky-500/60 bg-sky-500/5' : 'border-slate-800 bg-slate-900/60'}">
            <div class="text-[10px] font-mono text-sky-400 mb-2">PAGE ${p.page}${p.section ? ' • ' + escapeHtml(p.section) : ''}</div>
            <div class="text-xs text-slate-200 font-mono leading-relaxed whitespace-pre-wrap">${p.page === page ? highlightedPageHtml(p.content, highlight) : escapeHtml(p.content)}</div></div>`).join('');
    } catch (e) {
        msg.textContent = '🔒 ' + e.message;
        return;
    }

    // The original PDF needs the Bearer token, so fetch it as a blob instead of pointing the iframe at the URL.
    try {
        const r = await authFetch(`/api/documents/${encodeURIComponent(filename)}/file`);
        if (!r.ok) throw new Error('Original PDF not available');
        viewerState.blobUrl = URL.createObjectURL(await r.blob());
        frame.src = `${viewerState.blobUrl}#page=${page}`;
        msg.classList.add('hidden');
        setViewerTab('pdf');
    } catch (e) {
        msg.classList.add('hidden');
        setViewerTab('text');
        showToast('Original PDF unavailable — showing extracted text.', false);
    }
}

function closeViewer() {
    const modal = document.getElementById('viewerModal');
    if (!modal || modal.classList.contains('hidden')) return;
    modal.classList.add('hidden');
    document.getElementById('viewerFrame').removeAttribute('src');
    if (viewerState.blobUrl) { URL.revokeObjectURL(viewerState.blobUrl); viewerState.blobUrl = null; }
}

function applyDocFilter() {
    const input = document.getElementById('docFilterInput');
    const q = input ? input.value.trim().toLowerCase() : '';
    document.querySelectorAll('#documentListContainer [data-name]').forEach(el => {
        el.classList.toggle('hidden', !!q && !el.dataset.name.includes(q));
    });
}

// One-time bindings for the new controls (called from app.js on DOMContentLoaded)
function bindNewControls() {
    const on = (id, ev, fn) => { const el = document.getElementById(id); if (el) el.addEventListener(ev, fn); };
    on('newChatBtn', 'click', newChat);
    on('newChatSideBtn', 'click', newChat);
    on('exportMdBtn', 'click', exportChatMarkdown);
    on('exportPdfBtn', 'click', exportChatPdf);
    on('docFilterInput', 'input', applyDocFilter);
    on('viewerClose', 'click', closeViewer);
    on('viewerTabPdf', 'click', () => setViewerTab('pdf'));
    on('viewerTabText', 'click', () => setViewerTab('text'));
    on('drawerOpenViewerBtn', 'click', () => { closeDrawer(); openViewer(drawerState.filename, drawerState.page); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeViewer(); closeDrawer(); } });

    const drop = document.getElementById('dropZone');
    const rail = drop ? drop.closest('aside') : null;
    const hi = (v) => drop.classList.toggle('border-sky-500', v);
    if (drop && rail) {
        ['dragenter', 'dragover'].forEach(t => rail.addEventListener(t, (e) => { e.preventDefault(); hi(true); }));
        rail.addEventListener('dragleave', (e) => { if (e.target === rail) hi(false); });
        rail.addEventListener('drop', (e) => { e.preventDefault(); hi(false); handleFiles(e.dataTransfer.files); });
    }
    // Delegated, because messages are created dynamically
    document.addEventListener('click', (e) => {
        const b = e.target.closest('.open-viewer-btn');
        if (b) openViewer(b.getAttribute('data-doc'), parseInt(b.getAttribute('data-page'), 10) || 1);
    });
}
