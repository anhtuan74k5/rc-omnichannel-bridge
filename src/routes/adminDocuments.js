const express = require('express');
const ragDb = require('../knowledge/rag/db');

const router = express.Router();

const ADMIN_HTML = `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Quản trị Tài liệu Doanh nghiệp (RAG)</title>
  <style>
    :root {
      --bg: #0f172a; --card: #1e293b; --border: #334155; --text: #f1f5f9;
      --muted: #94a3b8; --accent: #38bdf8; --ok: #22c55e; --warn: #f59e0b; --err: #ef4444;
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: var(--bg); color: var(--text); line-height: 1.5; }
    .wrap { max-width: 980px; margin: 32px auto; padding: 0 16px; }
    h1 { font-size: 1.5rem; margin: 0 0 6px; }
    .sub { color: var(--muted); font-size: 0.92rem; margin: 0 0 20px; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 18px; margin-bottom: 18px; }
    .row { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
    input[type="password"], input[type="text"] {
      flex: 1; min-width: 240px; padding: 10px 12px; border-radius: 8px;
      border: 1px solid var(--border); background: #0b1220; color: var(--text); font-size: 0.95rem;
    }
    button {
      padding: 9px 14px; border-radius: 8px; border: 1px solid var(--border);
      background: #2563eb; color: #fff; font-weight: 600; cursor: pointer; font-size: 0.9rem;
    }
    button.secondary { background: transparent; color: var(--text); }
    button.danger { background: #dc2626; border-color: #b91c1c; }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    .dropzone {
      border: 2px dashed var(--border); border-radius: 10px; padding: 26px; text-align: center;
      cursor: pointer; transition: border-color .15s, background .15s;
    }
    .dropzone.drag { border-color: var(--accent); background: rgba(56, 189, 248, 0.08); }
    .dropzone p { margin: 4px 0; }
    .hint { color: var(--muted); font-size: 0.85rem; }
    .msg { margin-top: 10px; font-size: 0.9rem; min-height: 1.2em; }
    .msg.ok { color: var(--ok); }
    .msg.err { color: var(--err); }
    table { width: 100%; border-collapse: collapse; margin-top: 12px; font-size: 0.92rem; }
    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid var(--border); }
    th { color: var(--muted); font-weight: 600; font-size: 0.82rem; text-transform: uppercase; letter-spacing: 0.03em; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 0.8rem; font-weight: 600; }
    .badge.ready { background: rgba(34,197,94,.16); color: #86efac; }
    .badge.pending { background: rgba(245,158,11,.16); color: #fcd34d; }
    .badge.failed { background: rgba(239,68,68,.16); color: #fca5a5; }
    .actions { display: flex; gap: 6px; justify-content: flex-end; flex-wrap: wrap; }
    .actions button { padding: 5px 10px; font-size: 0.82rem; }
    .preview-box { margin-top: 12px; padding: 12px; border-radius: 8px; background: #0b1220; border: 1px solid var(--border); white-space: pre-wrap; font-size: 0.92rem; }
    .excerpt { margin-top: 8px; padding: 10px 12px; border-radius: 8px; background: #0b1220; border: 1px solid var(--border); font-size: 0.88rem; }
    .excerpt-head { color: var(--accent); font-weight: 600; margin-bottom: 4px; font-size: 0.83rem; }
    .hidden { display: none; }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>Kho Tài Liệu Doanh Nghiệp (Cloud RAG)</h1>
    <p class="sub">Quản lý tài liệu phạm vi <code>shared</code> dùng chung cho toàn bộ khách hàng trên Telegram, Messenger và Zalo.</p>

    <div id="authCard" class="card">
      <div class="row">
        <input id="apiKeyInput" type="password" placeholder="Nhập ADMIN_API_KEY..." autocomplete="off" />
        <button id="loginBtn" type="button">Kết nối</button>
      </div>
      <div id="authMsg" class="msg"></div>
    </div>

    <div id="appArea" class="hidden">
      <div class="card">
        <div class="row" style="justify-content: space-between; margin-bottom: 12px;">
          <strong>Tải lên tài liệu chính sách / bảng giá / FAQ</strong>
          <div class="row">
            <button id="refreshBtn" class="secondary" type="button">Làm mới</button>
            <button id="logoutBtn" class="secondary" type="button">Đăng xuất</button>
          </div>
        </div>
        <div id="dropzone" class="dropzone" tabindex="0">
          <p><strong>Kéo thả file vào đây</strong> hoặc bấm để chọn file</p>
          <p class="hint">Hỗ trợ: PDF, DOCX, TXT, MD, CSV, TSV, JSON (tối đa theo RAG_MAX_FILE_BYTES)</p>
          <input id="fileInput" type="file" multiple accept=".pdf,.docx,.txt,.md,.csv,.tsv,.json" class="hidden" />
          <input id="replaceInput" type="file" accept=".pdf,.docx,.txt,.md,.csv,.tsv,.json" class="hidden" />
        </div>
        <div id="uploadMsg" class="msg"></div>
      </div>

      <div class="card">
        <div class="row" style="justify-content: space-between;">
          <strong>Danh sách tài liệu (scope=shared)</strong>
          <span id="summaryText" class="hint"></span>
        </div>
        <table>
          <thead>
            <tr>
              <th>Tên file</th>
              <th>Kích thước</th>
              <th>Trạng thái</th>
              <th>Cập nhật</th>
              <th style="text-align:right;">Thao tác</th>
            </tr>
          </thead>
          <tbody id="docRows"></tbody>
        </table>
      </div>

      <div class="card">
        <div class="row" style="justify-content: space-between; margin-bottom: 10px;">
          <strong>Kiểm thử tìm kiếm & hỏi đáp RAG (scope=shared)</strong>
          <span id="queryMeta" class="hint"></span>
        </div>
        <div class="row">
          <input id="queryInput" type="text" placeholder="Nhập câu hỏi thử của khách hàng (vd: Chính sách đổi trả bao nhiêu ngày?)..." />
          <button id="searchOnlyBtn" class="secondary" type="button">Tìm đoạn liên quan</button>
          <button id="askAiBtn" type="button">Hỏi thử AI + RAG</button>
        </div>
        <div id="queryMsg" class="msg"></div>
        <div id="aiPreview" class="preview-box hidden"></div>
        <div id="excerptList"></div>
      </div>
    </div>
  </div>

  <script>
    const STORAGE_KEY = 'rc_rag_admin_api_key';
    const authCard = document.getElementById('authCard');
    const appArea = document.getElementById('appArea');
    const apiKeyInput = document.getElementById('apiKeyInput');
    const authMsg = document.getElementById('authMsg');
    const uploadMsg = document.getElementById('uploadMsg');
    const docRows = document.getElementById('docRows');
    const summaryText = document.getElementById('summaryText');
    const dropzone = document.getElementById('dropzone');
    const fileInput = document.getElementById('fileInput');
    const replaceInput = document.getElementById('replaceInput');
    const queryInput = document.getElementById('queryInput');
    const queryMsg = document.getElementById('queryMsg');
    const queryMeta = document.getElementById('queryMeta');
    const aiPreview = document.getElementById('aiPreview');
    const excerptList = document.getElementById('excerptList');
    let pollTimer = null;
    let pendingReplaceDoc = null;

    function getKey() { return sessionStorage.getItem(STORAGE_KEY) || ''; }
    function setMsg(el, text, cls) { el.textContent = text; el.className = 'msg' + (cls ? ' ' + cls : ''); }
    function formatBytes(n) {
      if (!Number.isFinite(n)) return '-';
      if (n < 1024) return n + ' B';
      if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
      return (n / (1024 * 1024)).toFixed(2) + ' MB';
    }
    function formatDate(iso) {
      if (!iso) return '-';
      try { return new Date(iso).toLocaleString('vi-VN'); } catch { return iso; }
    }
    function statusBadge(doc) {
      const span = document.createElement('span');
      if (doc.status === 'ready') { span.className = 'badge ready'; span.textContent = 'Sẵn sàng'; }
      else if (doc.status === 'failed') {
        span.className = 'badge failed';
        span.textContent = 'Lỗi' + (doc.failure_code ? ' (' + doc.failure_code + ')' : '');
      } else if (doc.status === 'deleting') { span.className = 'badge pending'; span.textContent = 'Đang xóa'; }
      else { span.className = 'badge pending'; span.textContent = 'Đang xử lý (' + doc.status + ')'; }
      return span;
    }

    async function apiFetch(url, opts) {
      const key = getKey();
      const headers = Object.assign({ Authorization: 'Bearer ' + key }, (opts && opts.headers) || {});
      return fetch(url, Object.assign({}, opts, { headers }));
    }

    function stopPolling() { if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; } }

    async function loadDocs() {
      stopPolling();
      const res = await apiFetch('/documents?scope=shared');
      if (res.status === 401 || res.status === 503) {
        const body = await res.json().catch(() => ({}));
        sessionStorage.removeItem(STORAGE_KEY);
        authCard.classList.remove('hidden');
        appArea.classList.add('hidden');
        setMsg(authMsg, body.error || 'ADMIN_API_KEY không hợp lệ.', 'err');
        return false;
      }
      const data = await res.json();
      if (!res.ok || !data.success) {
        setMsg(uploadMsg, data.error || 'Không tải được danh sách tài liệu.', 'err');
        return false;
      }
      authCard.classList.add('hidden');
      appArea.classList.remove('hidden');
      const docs = data.documents || [];
      summaryText.textContent = docs.length + ' tài liệu';
      docRows.replaceChildren();
      if (!docs.length) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = 5;
        td.className = 'hint';
        td.textContent = 'Chưa có tài liệu doanh nghiệp nào. Hãy tải lên file đầu tiên ở khung trên.';
        tr.appendChild(td);
        docRows.appendChild(tr);
      } else {
        for (const doc of docs) {
          const tr = document.createElement('tr');
          const tdName = document.createElement('td'); tdName.textContent = doc.filename;
          const tdSize = document.createElement('td'); tdSize.textContent = formatBytes(doc.bytes);
          const tdStatus = document.createElement('td'); tdStatus.appendChild(statusBadge(doc));
          const tdTime = document.createElement('td'); tdTime.textContent = formatDate(doc.updated_at || doc.created_at);
          const tdAct = document.createElement('td');
          const act = document.createElement('div'); act.className = 'actions';

          if (doc.status === 'ready') {
            const repBtn = document.createElement('button');
            repBtn.type = 'button'; repBtn.className = 'secondary'; repBtn.textContent = 'Thay thế';
            repBtn.onclick = () => { pendingReplaceDoc = doc; replaceInput.click(); };
            act.appendChild(repBtn);
          }
          if (doc.status === 'ready' || doc.status === 'failed') {
            const reBtn = document.createElement('button');
            reBtn.type = 'button'; reBtn.className = 'secondary'; reBtn.textContent = 'Đọc lại';
            reBtn.onclick = () => reindexDoc(doc);
            act.appendChild(reBtn);
          }
          if (doc.status !== 'uploading' && doc.status !== 'deleting') {
            const delBtn = document.createElement('button');
            delBtn.type = 'button'; delBtn.className = 'danger'; delBtn.textContent = 'Xóa';
            delBtn.onclick = () => deleteDoc(doc);
            act.appendChild(delBtn);
          }
          tdAct.appendChild(act);
          tr.append(tdName, tdSize, tdStatus, tdTime, tdAct);
          docRows.appendChild(tr);
        }
      }
      if (docs.some((d) => ['uploading', 'queued', 'indexing', 'deleting'].includes(d.status))) {
        pollTimer = setTimeout(loadDocs, 2500);
      }
      return true;
    }

    async function uploadFiles(fileList, replacesId) {
      const files = Array.from(fileList || []);
      if (!files.length) return;
      for (const file of files) {
        setMsg(uploadMsg, (replacesId ? 'Đang tải bản thay thế "' : 'Đang tải lên "') + file.name + '"...', '');
        const buf = await file.arrayBuffer();
        let url = '/documents/upload/file?scope=shared&filename=' + encodeURIComponent(file.name);
        if (replacesId) url += '&replaces=' + encodeURIComponent(replacesId);
        const res = await apiFetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: buf,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          setMsg(uploadMsg, 'Lỗi tải "' + file.name + '": ' + (data.error || ('HTTP ' + res.status)), 'err');
          await loadDocs();
          return;
        }
      }
      setMsg(uploadMsg, replacesId
        ? 'Đã xếp hàng bản thay thế (bản cũ vẫn phục vụ tới khi bản mới sẵn sàng).'
        : ('Đã đưa ' + files.length + ' file vào hàng đợi xử lý.'), 'ok');
      await loadDocs();
    }

    async function reindexDoc(doc) {
      const res = await apiFetch('/documents/' + encodeURIComponent(doc.id) + '/reindex', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      setMsg(uploadMsg, res.ok ? 'Đã xếp hàng đọc lại "' + doc.filename + '".' : (data.error || 'Không thể đọc lại file.'), res.ok ? 'ok' : 'err');
      await loadDocs();
    }

    async function deleteDoc(doc) {
      if (!confirm('Xóa tài liệu "' + doc.filename + '" khỏi kho tri thức dùng chung?')) return;
      const res = await apiFetch('/documents/' + encodeURIComponent(doc.id), { method: 'DELETE' });
      const data = await res.json().catch(() => ({}));
      setMsg(uploadMsg, res.ok ? 'Đang xóa "' + doc.filename + '"...' : (data.error || 'Không thể xóa file.'), res.ok ? 'ok' : 'err');
      await loadDocs();
    }

    async function runPreviewQuery(askAi) {
      const question = queryInput.value.trim();
      if (!question) { setMsg(queryMsg, 'Vui lòng nhập câu hỏi cần kiểm thử.', 'err'); return; }
      setMsg(queryMsg, askAi ? 'Đang tìm tài liệu và hỏi AI...' : 'Đang tìm đoạn tài liệu liên quan...', '');
      queryMeta.textContent = '';
      aiPreview.classList.add('hidden');
      excerptList.replaceChildren();
      const res = await apiFetch('/documents/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question, askAi }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        setMsg(queryMsg, data.error || ('HTTP ' + res.status), 'err');
        return;
      }
      const excerpts = data.excerpts || [];
      setMsg(queryMsg, 'Hoàn tất.', 'ok');
      queryMeta.textContent = (data.selectedDocument ? ('File chọn: ' + data.selectedDocument + ' • ') : '')
        + excerpts.length + ' đoạn khớp • ' + data.elapsedMs + ' ms';
      if (askAi && data.ai) {
        aiPreview.classList.remove('hidden');
        if (data.ai.error) {
          aiPreview.textContent = 'AI lỗi: ' + data.ai.error;
        } else if (data.ai.handled && data.ai.reply) {
          aiPreview.textContent = '🤖 Trả lời AI:\\n' + data.ai.reply;
        } else {
          aiPreview.textContent = '⚠️ AI quyết định chuyển nhân viên hỗ trợ (handled: false).';
        }
      }
      if (!excerpts.length) {
        const empty = document.createElement('div');
        empty.className = 'hint';
        empty.style.marginTop = '8px';
        empty.textContent = 'Không tìm thấy đoạn nào khớp trong kho shared.';
        excerptList.appendChild(empty);
      } else {
        excerpts.forEach((ex, i) => {
          const box = document.createElement('div');
          box.className = 'excerpt';
          const head = document.createElement('div');
          head.className = 'excerpt-head';
          head.textContent = '#' + (i + 1) + ' • ' + ex.filename + (ex.page ? (', trang ' + ex.page) : '');
          const body = document.createElement('div');
          body.style.whiteSpace = 'pre-wrap';
          body.textContent = ex.text;
          box.append(head, body);
          excerptList.appendChild(box);
        });
      }
    }

    document.getElementById('loginBtn').onclick = async () => {
      const key = apiKeyInput.value.trim();
      if (!key) { setMsg(authMsg, 'Vui lòng nhập ADMIN_API_KEY.', 'err'); return; }
      sessionStorage.setItem(STORAGE_KEY, key);
      apiKeyInput.value = '';
      setMsg(authMsg, 'Đang kiểm tra...', '');
      try {
        await loadDocs();
      } catch (err) {
        setMsg(authMsg, 'Không thể kết nối tới bridge: ' + (err && err.message ? err.message : 'lỗi mạng'), 'err');
      }
    };
    apiKeyInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') document.getElementById('loginBtn').click(); });
    document.getElementById('refreshBtn').onclick = () => loadDocs();
    document.getElementById('logoutBtn').onclick = () => {
      stopPolling();
      sessionStorage.removeItem(STORAGE_KEY);
      appArea.classList.add('hidden');
      authCard.classList.remove('hidden');
      setMsg(authMsg, 'Đã đăng xuất.', '');
    };
    dropzone.onclick = () => fileInput.click();
    dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('drag'); });
    dropzone.addEventListener('dragleave', () => dropzone.classList.remove('drag'));
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.classList.remove('drag');
      uploadFiles(e.dataTransfer.files);
    });
    fileInput.onchange = () => { uploadFiles(fileInput.files); fileInput.value = ''; };
    replaceInput.onchange = () => {
      const doc = pendingReplaceDoc;
      pendingReplaceDoc = null;
      if (doc && replaceInput.files && replaceInput.files.length) {
        uploadFiles([replaceInput.files[0]], doc.id);
      }
      replaceInput.value = '';
    };
    document.getElementById('searchOnlyBtn').onclick = () => runPreviewQuery(false);
    document.getElementById('askAiBtn').onclick = () => runPreviewQuery(true);
    queryInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') runPreviewQuery(true); });

    if (getKey()) loadDocs();
  </script>
</body>
</html>
`;

const DISABLED_HTML = `<!doctype html>
<html lang="vi">
<head><meta charset="utf-8" /><title>Cloud RAG đang tắt</title></head>
<body style="font-family:system-ui,sans-serif;background:#0f172a;color:#f1f5f9;padding:40px;max-width:680px;margin:0 auto;">
  <h1>Kho Tài Liệu Doanh Nghiệp (Cloud RAG)</h1>
  <p>Cloud RAG hiện đang tắt (<code>RAG_ENABLED=false</code>). Hãy bật <code>RAG_ENABLED=true</code> và cấu hình Supabase + Ollama trong <code>.env</code> để sử dụng trang quản trị này.</p>
</body>
</html>`;

router.get('/admin/documents', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'"
  );
  res.type('html').send(ragDb.enabled ? ADMIN_HTML : DISABLED_HTML);
});

module.exports = router;
