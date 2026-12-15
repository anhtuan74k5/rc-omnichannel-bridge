const express = require('express');
const ragDb = require('../knowledge/rag/db');

const router = express.Router();
const DEFAULT_RC_URL = 'http://localhost:3000';

function resolveRocketChatUrl(raw = process.env.RC_ROOT_URL || process.env.ROCKETCHAT_URL) {
  const candidate = String(raw || '').trim();
  if (!candidate) return DEFAULT_RC_URL;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return DEFAULT_RC_URL;
    if (parsed.hostname.toLowerCase() === 'rocketchat') return DEFAULT_RC_URL;
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return DEFAULT_RC_URL;
  }
}

function escapeHtmlAttr(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

const ADMIN_HTML = `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Rocket.Chat Omnichannel — Kho Tài Liệu Doanh Nghiệp</title>
  <style>
    /* Rocket.Chat Fuselage-inspired design tokens */
    :root {
      --rc-sidebar-bg: #2f343d;
      --rc-sidebar-hover: #262a31;
      --rc-sidebar-active: #1f2329;
      --rc-sidebar-text: #cbced1;
      --rc-sidebar-muted: #9ea2a8;
      --rc-surface: #ffffff;
      --rc-surface-tint: #f7f8fa;
      --rc-surface-hover: #f2f3f5;
      --rc-border: #e4e7ea;
      --rc-border-strong: #cbced1;
      --rc-text: #2f343d;
      --rc-text-secondary: #6c727a;
      --rc-primary: #1d74f5;
      --rc-primary-hover: #175cc4;
      --rc-primary-soft: #eef4fe;
      --rc-red: #f5455c;
      --rc-danger: #ec0d2a;
      --rc-danger-hover: #c50b23;
      --rc-danger-soft: #ffebee;
      --rc-success: #15803d;
      --rc-success-bg: #d1fae5;
      --rc-success-dot: #2de0a5;
      --rc-warn: #92400e;
      --rc-warn-bg: #fef3c7;
      --rc-warn-dot: #ffd21f;
      --rc-radius: 4px;
    }
    * { box-sizing: border-box; }
    html, body { height: 100%; margin: 0; }
    body {
      font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      background: var(--rc-surface);
      color: var(--rc-text);
      font-size: 14px;
      line-height: 1.45;
      -webkit-font-smoothing: antialiased;
    }
    .hidden { display: none !important; }

    /* Rocket.Chat Auth Screen */
    .auth-page {
      min-height: 100vh;
      background: var(--rc-sidebar-bg);
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 24px;
    }
    .auth-brand {
      display: flex;
      align-items: center;
      gap: 10px;
      margin-bottom: 24px;
      color: #ffffff;
      font-size: 20px;
      font-weight: 700;
      letter-spacing: -0.01em;
    }
    .auth-card {
      width: 100%;
      max-width: 420px;
      background: var(--rc-surface);
      border-radius: var(--rc-radius);
      padding: 32px;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.25);
    }
    .auth-card h1 {
      margin: 0 0 6px;
      font-size: 20px;
      font-weight: 700;
      color: var(--rc-text);
    }
    .auth-card p {
      margin: 0 0 22px;
      font-size: 13px;
      color: var(--rc-text-secondary);
    }
    .field-label {
      display: block;
      font-size: 13px;
      font-weight: 600;
      color: var(--rc-text);
      margin-bottom: 6px;
    }
    .input-wrap { position: relative; display: flex; align-items: center; }
    .rc-input {
      width: 100%;
      height: 40px;
      padding: 8px 12px;
      border: 1px solid var(--rc-border-strong);
      border-radius: var(--rc-radius);
      background: var(--rc-surface);
      color: var(--rc-text);
      font-size: 14px;
      outline: none;
      transition: border-color 0.12s, box-shadow 0.12s;
    }
    .rc-input:focus {
      border-color: var(--rc-primary);
      box-shadow: 0 0 0 2px rgba(29, 116, 245, 0.2);
    }
    .rc-input.with-icon { padding-right: 40px; }
    .icon-btn {
      position: absolute; right: 6px;
      width: 30px; height: 30px;
      border: none; background: transparent; color: var(--rc-text-secondary);
      border-radius: var(--rc-radius); cursor: pointer;
      display: grid; place-items: center;
    }
    .icon-btn:hover { background: var(--rc-surface-hover); color: var(--rc-text); }

    /* Fuselage Buttons */
    .rc-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      height: 38px;
      padding: 0 14px;
      border-radius: var(--rc-radius);
      border: 1px solid transparent;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.12s, border-color 0.12s, color 0.12s;
      white-space: nowrap;
      text-decoration: none;
    }
    .rc-btn:disabled { opacity: 0.5; cursor: not-allowed; }
    .rc-btn-primary { background: var(--rc-primary); color: #fff; }
    .rc-btn-primary:hover:not(:disabled) { background: var(--rc-primary-hover); }
    .rc-btn-secondary { background: var(--rc-surface-tint); color: var(--rc-text); border-color: var(--rc-border-strong); }
    .rc-btn-secondary:hover:not(:disabled) { background: var(--rc-surface-hover); }
    .rc-btn-ghost { background: transparent; color: var(--rc-text-secondary); height: 32px; padding: 0 10px; font-size: 12.5px; }
    .rc-btn-ghost:hover:not(:disabled) { background: var(--rc-surface-hover); color: var(--rc-text); }
    .rc-btn-danger-ghost { background: transparent; color: var(--rc-danger); height: 32px; padding: 0 10px; font-size: 12.5px; }
    .rc-btn-danger-ghost:hover:not(:disabled) { background: var(--rc-danger-soft); }
    .rc-btn-danger { background: var(--rc-danger); color: #fff; }
    .rc-btn-danger:hover:not(:disabled) { background: var(--rc-danger-hover); }
    .rc-btn-full { width: 100%; height: 40px; margin-top: 16px; font-size: 14px; }

    .auth-err {
      margin-top: 12px;
      font-size: 13px;
      color: var(--rc-danger);
      min-height: 18px;
    }

    /* Rocket.Chat App Shell (Left Dark Sidebar + White Workspace) */
    .rc-shell {
      display: flex;
      min-height: 100vh;
      width: 100%;
    }
    .rc-sidebar {
      width: 256px;
      flex-shrink: 0;
      background: var(--rc-sidebar-bg);
      color: var(--rc-sidebar-text);
      display: flex;
      flex-direction: column;
      border-right: 1px solid #1f2329;
    }
    .rc-sidebar-head {
      height: 64px;
      padding: 0 16px;
      display: flex;
      align-items: center;
      gap: 10px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    }
    .rc-sidebar-title {
      font-size: 15px;
      font-weight: 700;
      color: #ffffff;
      line-height: 1.2;
    }
    .rc-sidebar-sub {
      font-size: 11.5px;
      color: var(--rc-sidebar-muted);
    }
    .rc-nav-section {
      padding: 16px 12px 6px;
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--rc-sidebar-muted);
    }
    .rc-nav {
      display: flex;
      flex-direction: column;
      padding: 0 8px;
      gap: 2px;
    }
    .rc-nav-item {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 9px 12px;
      border-radius: var(--rc-radius);
      border: none;
      background: transparent;
      color: var(--rc-sidebar-text);
      font-size: 13.5px;
      font-weight: 500;
      text-align: left;
      cursor: pointer;
      text-decoration: none;
      transition: background 0.12s, color 0.12s;
    }
    .rc-nav-item:hover { background: var(--rc-sidebar-hover); color: #fff; }
    .rc-nav-item.active {
      background: var(--rc-sidebar-active);
      color: #ffffff;
      font-weight: 600;
      box-shadow: inset 3px 0 0 var(--rc-primary);
    }
    .rc-nav-badge {
      margin-left: auto;
      background: rgba(255, 255, 255, 0.12);
      color: #fff;
      font-size: 11px;
      font-weight: 700;
      padding: 1px 7px;
      border-radius: 999px;
    }
    .rc-sidebar-foot {
      margin-top: auto;
      padding: 12px;
      border-top: 1px solid rgba(255, 255, 255, 0.08);
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .rc-status-row {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 8px;
      font-size: 12.5px;
      color: var(--rc-sidebar-text);
    }
    .rc-dot-online {
      width: 8px; height: 8px; border-radius: 50%; background: var(--rc-success-dot); flex-shrink: 0;
    }

    /* Main Workspace Area */
    .rc-main {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      background: var(--rc-surface);
    }
    .rc-page-header {
      height: 64px;
      padding: 0 24px;
      border-bottom: 1px solid var(--rc-border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      background: var(--rc-surface);
      position: sticky;
      top: 0;
      z-index: 10;
    }
    .rc-page-title {
      margin: 0;
      font-size: 18px;
      font-weight: 700;
      color: var(--rc-text);
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .rc-header-actions { display: flex; align-items: center; gap: 8px; }
    .rc-page-content {
      padding: 20px 24px 28px;
      flex: 1;
      display: flex;
      flex-direction: column;
      gap: 18px;
      max-width: 1160px;
      width: 100%;
    }

    /* Summary Strip */
    .rc-summary {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 12px;
    }
    .rc-metric {
      background: var(--rc-surface-tint);
      border: 1px solid var(--rc-border);
      border-radius: var(--rc-radius);
      padding: 12px 16px;
    }
    .rc-metric-label { font-size: 12px; color: var(--rc-text-secondary); font-weight: 500; }
    .rc-metric-val { font-size: 20px; font-weight: 700; margin-top: 2px; color: var(--rc-text); }
    .rc-metric-val.ok { color: var(--rc-success); }
    .rc-metric-val.warn { color: var(--rc-warn); }

    /* Upload Box (Rocket.Chat clean border) */
    .rc-dropzone {
      border: 1.5px dashed var(--rc-border-strong);
      border-radius: var(--rc-radius);
      background: var(--rc-surface-tint);
      padding: 18px 20px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      flex-wrap: wrap;
      cursor: pointer;
      transition: border-color 0.12s, background 0.12s;
    }
    .rc-dropzone:hover, .rc-dropzone.drag {
      border-color: var(--rc-primary);
      background: var(--rc-primary-soft);
    }
    .rc-dz-left { display: flex; align-items: center; gap: 14px; }
    .rc-dz-icon {
      width: 40px; height: 40px; border-radius: var(--rc-radius);
      background: var(--rc-surface); border: 1px solid var(--rc-border);
      color: var(--rc-primary); display: grid; place-items: center; flex-shrink: 0;
    }
    .rc-dz-title { font-weight: 600; font-size: 14px; color: var(--rc-text); }
    .rc-dz-sub { font-size: 12.5px; color: var(--rc-text-secondary); margin-top: 2px; }

    /* Filter Toolbar + Rocket.Chat Table */
    .rc-toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }
    .rc-search { width: 280px; max-width: 100%; }
    .rc-search .rc-input { height: 36px; font-size: 13.5px; }
    .rc-tabs {
      display: flex;
      gap: 4px;
      background: var(--rc-surface-tint);
      border: 1px solid var(--rc-border);
      border-radius: var(--rc-radius);
      padding: 3px;
    }
    .rc-tab {
      border: none;
      background: transparent;
      color: var(--rc-text-secondary);
      font-size: 12.5px;
      font-weight: 600;
      padding: 5px 10px;
      border-radius: 3px;
      cursor: pointer;
    }
    .rc-tab.active { background: var(--rc-surface); color: var(--rc-primary); box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08); }

    .rc-table-box {
      border: 1px solid var(--rc-border);
      border-radius: var(--rc-radius);
      overflow-x: auto;
      background: var(--rc-surface);
    }
    table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
    th {
      text-align: left;
      padding: 10px 14px;
      font-size: 12px;
      font-weight: 700;
      color: var(--rc-text-secondary);
      border-bottom: 1px solid var(--rc-border);
      background: var(--rc-surface-tint);
    }
    td {
      padding: 12px 14px;
      border-bottom: 1px solid var(--rc-border);
      vertical-align: middle;
    }
    tr:last-child td { border-bottom: none; }
    tbody tr:hover { background: var(--rc-surface-tint); }

    .file-row { display: flex; align-items: center; gap: 10px; }
    .file-ext {
      width: 32px; height: 32px; border-radius: var(--rc-radius);
      display: grid; place-items: center; font-size: 10.5px; font-weight: 700;
      text-transform: uppercase; flex-shrink: 0;
    }
    .ext-pdf { background: #ffebee; color: #c62828; }
    .ext-csv { background: #e8f5e9; color: #2e7d32; }
    .ext-doc { background: #e3f2fd; color: #1565c0; }
    .ext-txt { background: #eef0f3; color: #475569; }
    .file-title { font-weight: 600; color: var(--rc-text); word-break: break-word; }
    .file-sub { font-size: 12px; color: var(--rc-text-secondary); }

    .rc-tag {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 3px 9px; border-radius: var(--rc-radius);
      font-size: 12px; font-weight: 600;
    }
    .rc-tag-dot { width: 7px; height: 7px; border-radius: 50%; }
    .rc-tag.ready { background: var(--rc-success-bg); color: var(--rc-success); }
    .rc-tag.ready .rc-tag-dot { background: var(--rc-success-dot); }
    .rc-tag.pending { background: var(--rc-warn-bg); color: var(--rc-warn); }
    .rc-tag.pending .rc-tag-dot { background: var(--rc-warn-dot); }
    .rc-tag.failed { background: var(--rc-danger-soft); color: var(--rc-danger); }
    .rc-tag.failed .rc-tag-dot { background: var(--rc-danger); }
    .fail-desc { font-size: 12px; color: var(--rc-danger); margin-top: 4px; max-width: 260px; }

    .row-actions { display: flex; justify-content: flex-end; gap: 2px; flex-wrap: wrap; }
    .empty-box { padding: 40px 16px; text-align: center; color: var(--rc-text-secondary); }
    .empty-box strong { display: block; color: var(--rc-text); margin-bottom: 4px; font-size: 14.5px; }

    /* Rocket.Chat Room-style AI Test Tab */
    .rc-room {
      display: flex;
      flex-direction: column;
      height: calc(100vh - 64px);
      background: var(--rc-surface);
    }
    .rc-messages {
      flex: 1;
      overflow-y: auto;
      padding: 20px 24px;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    .rc-msg-empty {
      margin: auto;
      text-align: center;
      max-width: 420px;
      color: var(--rc-text-secondary);
    }
    .rc-msg-empty h3 { margin: 0 0 6px; font-size: 16px; color: var(--rc-text); }
    .rc-msg-empty p { margin: 0 0 14px; font-size: 13.5px; }
    .rc-quick-list { display: flex; flex-wrap: wrap; gap: 8px; justify-content: center; }
    .rc-quick {
      padding: 6px 12px; border-radius: var(--rc-radius);
      border: 1px solid var(--rc-border-strong); background: var(--rc-surface-tint);
      color: var(--rc-text); font-size: 12.5px; font-weight: 500; cursor: pointer;
    }
    .rc-quick:hover { border-color: var(--rc-primary); color: var(--rc-primary); background: var(--rc-primary-soft); }

    .rc-msg {
      display: flex;
      align-items: flex-start;
      gap: 12px;
      padding: 4px 8px;
      border-radius: var(--rc-radius);
    }
    .rc-msg:hover { background: var(--rc-surface-tint); }
    .rc-avatar {
      width: 36px; height: 36px; border-radius: var(--rc-radius); flex-shrink: 0;
      display: grid; place-items: center; font-weight: 700; font-size: 13px; color: #fff;
    }
    .rc-avatar.user { background: #1d74f5; }
    .rc-avatar.bot { background: #2f343d; }
    .rc-msg-body { flex: 1; min-width: 0; }
    .rc-msg-head { display: flex; align-items: baseline; gap: 8px; margin-bottom: 3px; }
    .rc-msg-author { font-weight: 700; font-size: 13.5px; color: var(--rc-text); }
    .rc-msg-role {
      font-size: 10.5px; font-weight: 700; padding: 1px 6px; border-radius: 3px;
      background: var(--rc-surface-hover); color: var(--rc-text-secondary);
      text-transform: uppercase;
    }
    .rc-msg-time { font-size: 11.5px; color: var(--rc-text-secondary); }
    .rc-msg-text { font-size: 14px; color: var(--rc-text); white-space: pre-wrap; word-break: break-word; }
    .rc-msg-handoff {
      display: inline-block;
      margin-top: 4px;
      padding: 6px 10px;
      border-radius: var(--rc-radius);
      background: var(--rc-warn-bg);
      color: var(--rc-warn);
      font-size: 13px;
      font-weight: 500;
    }
    .rc-refs {
      margin-top: 8px;
      border-left: 3px solid var(--rc-border-strong);
      padding-left: 10px;
      font-size: 12.5px;
    }
    .rc-refs summary { cursor: pointer; font-weight: 600; color: var(--rc-primary); }
    .rc-ref-item {
      margin-top: 8px;
      padding: 8px 10px;
      background: var(--rc-surface-tint);
      border: 1px solid var(--rc-border);
      border-radius: var(--rc-radius);
    }
    .rc-ref-head { font-weight: 700; font-size: 12px; color: var(--rc-text); margin-bottom: 3px; }
    .rc-ref-body { font-size: 12.5px; color: var(--rc-text-secondary); white-space: pre-wrap; }

    .rc-composer {
      padding: 14px 24px 18px;
      border-top: 1px solid var(--rc-border);
      background: var(--rc-surface);
      display: flex;
      gap: 10px;
      align-items: center;
    }
    .rc-composer .rc-input { flex: 1; height: 42px; }

    /* Modal & Toast (Fuselage style) */
    .rc-modal-bg {
      position: fixed; inset: 0; background: rgba(31, 35, 41, 0.6);
      display: grid; place-items: center; z-index: 40; padding: 16px;
    }
    .rc-modal {
      width: 100%; max-width: 440px; background: var(--rc-surface);
      border-radius: var(--rc-radius); padding: 24px;
      box-shadow: 0 12px 28px rgba(0, 0, 0, 0.25);
    }
    .rc-modal h3 { margin: 0 0 10px; font-size: 17px; font-weight: 700; }
    .rc-modal p { margin: 0 0 20px; font-size: 13.5px; color: var(--rc-text-secondary); }
    .rc-modal-foot { display: flex; justify-content: flex-end; gap: 8px; }

    .rc-toasts {
      position: fixed; right: 20px; top: 76px; z-index: 50;
      display: flex; flex-direction: column; gap: 8px; max-width: 360px;
    }
    .rc-toast {
      padding: 11px 14px; border-radius: var(--rc-radius);
      background: var(--rc-sidebar-bg); color: #fff;
      font-size: 13px; font-weight: 500;
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.2);
      border-left: 4px solid var(--rc-primary);
    }
    .rc-toast.ok { border-left-color: var(--rc-success-dot); }
    .rc-toast.err { border-left-color: var(--rc-red); }

    @media (max-width: 820px) {
      .rc-shell { flex-direction: column; }
      .rc-sidebar { width: 100%; border-right: none; border-bottom: 1px solid #1f2329; }
      .rc-sidebar-foot { display: none; }
      .rc-summary { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .rc-room { height: 70vh; }
    }
  </style>
</head>
<body>
  <!-- Rocket.Chat Style Login -->
  <section id="authView" class="auth-page">
    <div class="auth-brand">
      <svg width="28" height="28" viewBox="0 0 32 32" fill="none" aria-hidden="true">
        <circle cx="16" cy="16" r="15" fill="#f5455c"/>
        <path d="M9.5 16c0-3.5 3-6.2 6.8-6.2 3.8 0 6.8 2.7 6.8 6.2 0 3.5-3 6.2-6.8 6.2-1.1 0-2.2-.2-3.1-.7l-3.4 1 .9-2.8c-.7-1-1.2-2.3-1.2-3.7Z" fill="#fff"/>
        <circle cx="13.5" cy="16" r="1.1" fill="#f5455c"/>
        <circle cx="16.3" cy="16" r="1.1" fill="#f5455c"/>
        <circle cx="19.1" cy="16" r="1.1" fill="#f5455c"/>
      </svg>
      <span>Rocket.Chat Omnichannel</span>
    </div>
    <div class="auth-card">
      <h1>Quản trị Tài liệu AI</h1>
      <p>Đăng nhập bằng mã khóa quản trị để quản lý tài liệu chăm sóc khách hàng dùng chung.</p>
      <label class="field-label" for="apiKeyInput">Mã khóa quản trị</label>
      <div class="input-wrap">
        <input id="apiKeyInput" class="rc-input with-icon" type="password" placeholder="Nhập mã khóa..." autocomplete="off" />
        <button id="toggleKeyBtn" class="icon-btn" type="button" title="Hiện / ẩn mã khóa" aria-label="Hiện hoặc ẩn mã khóa">
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>
          </svg>
        </button>
      </div>
      <button id="loginBtn" class="rc-btn rc-btn-primary rc-btn-full" type="button">Đăng nhập</button>
      <div id="authMsg" class="auth-err"></div>
    </div>
  </section>

  <!-- Rocket.Chat App Shell -->
  <div id="appView" class="rc-shell hidden">
    <aside class="rc-sidebar">
      <div class="rc-sidebar-head">
        <svg width="26" height="26" viewBox="0 0 32 32" fill="none" aria-hidden="true">
          <circle cx="16" cy="16" r="15" fill="#f5455c"/>
          <path d="M9.5 16c0-3.5 3-6.2 6.8-6.2 3.8 0 6.8 2.7 6.8 6.2 0 3.5-3 6.2-6.8 6.2-1.1 0-2.2-.2-3.1-.7l-3.4 1 .9-2.8c-.7-1-1.2-2.3-1.2-3.7Z" fill="#fff"/>
          <circle cx="13.5" cy="16" r="1.1" fill="#f5455c"/>
          <circle cx="16.3" cy="16" r="1.1" fill="#f5455c"/>
          <circle cx="19.1" cy="16" r="1.1" fill="#f5455c"/>
        </svg>
        <div>
          <div class="rc-sidebar-title">Rocket.Chat</div>
          <div class="rc-sidebar-sub">Omnichannel Admin</div>
        </div>
      </div>

      <div class="rc-nav-section">Omnichannel</div>
      <nav class="rc-nav">
        <button id="navDocs" class="rc-nav-item active" type="button">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/>
          </svg>
          <span>Tài liệu trợ lý AI</span>
          <span id="navDocCount" class="rc-nav-badge">0</span>
        </button>
        <button id="navTest" class="rc-nav-item" type="button">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
          </svg>
          <span>Hỏi thử trợ lý AI</span>
        </button>
      </nav>

      <div class="rc-nav-section">Liên kết nhanh</div>
      <nav class="rc-nav">
        <a id="openRcLink" class="rc-nav-item" href="__RC_ROOT_URL__" target="_blank" rel="noopener noreferrer">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" x2="21" y1="14" y2="3"/>
          </svg>
          <span>Mở Rocket.Chat</span>
        </a>
      </nav>

      <div class="rc-sidebar-foot">
        <div class="rc-status-row">
          <span class="rc-dot-online"></span>
          <span>Trợ lý AI đang hoạt động</span>
        </div>
        <button id="logoutBtn" class="rc-nav-item" type="button">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" x2="9" y1="12" y2="12"/>
          </svg>
          <span>Đăng xuất</span>
        </button>
      </div>
    </aside>

    <main class="rc-main">
      <!-- Panel 1: Documents -->
      <div id="docsPanel">
        <header class="rc-page-header">
          <h1 class="rc-page-title">Tài liệu trợ lý AI</h1>
          <div class="rc-header-actions">
            <button id="refreshBtn" class="rc-btn rc-btn-secondary" type="button">Làm mới</button>
            <button id="uploadHeaderBtn" class="rc-btn rc-btn-primary" type="button">+ Tải tài liệu lên</button>
          </div>
        </header>

        <div class="rc-page-content">
          <section class="rc-summary">
            <div class="rc-metric">
              <div class="rc-metric-label">Tổng tài liệu</div>
              <div id="statTotal" class="rc-metric-val">0</div>
            </div>
            <div class="rc-metric">
              <div class="rc-metric-label">Đang áp dụng</div>
              <div id="statReady" class="rc-metric-val ok">0</div>
            </div>
            <div class="rc-metric">
              <div class="rc-metric-label">Đang đồng bộ</div>
              <div id="statPending" class="rc-metric-val warn">0</div>
            </div>
            <div class="rc-metric">
              <div class="rc-metric-label">Dung lượng</div>
              <div id="statSize" class="rc-metric-val">0 B</div>
            </div>
          </section>

          <div id="dropzone" class="rc-dropzone" tabindex="0" role="button" aria-label="Tải lên tài liệu doanh nghiệp">
            <div class="rc-dz-left">
              <div class="rc-dz-icon" aria-hidden="true">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" x2="12" y1="3" y2="15"/>
                </svg>
              </div>
              <div>
                <div class="rc-dz-title">Kéo thả tài liệu vào đây hoặc bấm để chọn tệp</div>
                <div class="rc-dz-sub">Hỗ trợ PDF, Word (.docx), bảng giá (.csv), Markdown (.md), văn bản (.txt) — áp dụng chung cho Telegram, Messenger và Zalo.</div>
              </div>
            </div>
            <span class="rc-btn rc-btn-secondary">Chọn tệp</span>
            <input id="fileInput" type="file" multiple accept=".pdf,.docx,.txt,.md,.csv,.tsv,.json" class="hidden" />
            <input id="replaceInput" type="file" accept=".pdf,.docx,.txt,.md,.csv,.tsv,.json" class="hidden" />
          </div>

          <div class="rc-toolbar">
            <div class="rc-search">
              <input id="searchInput" class="rc-input" type="text" placeholder="Tìm kiếm tên tài liệu..." />
            </div>
            <div class="rc-tabs" role="group" aria-label="Lọc trạng thái tài liệu">
              <button class="rc-tab active" type="button" data-filter="all">Tất cả</button>
              <button class="rc-tab" type="button" data-filter="ready">Đang áp dụng</button>
              <button class="rc-tab" type="button" data-filter="pending">Đang đồng bộ</button>
              <button class="rc-tab" type="button" data-filter="failed">Cần kiểm tra</button>
            </div>
          </div>

          <div class="rc-table-box">
            <table>
              <thead>
                <tr>
                  <th>Tên tài liệu</th>
                  <th>Trạng thái</th>
                  <th>Cập nhật lần cuối</th>
                  <th style="text-align:right;">Thao tác</th>
                </tr>
              </thead>
              <tbody id="docRows"></tbody>
            </table>
          </div>
        </div>
      </div>

      <!-- Panel 2: Rocket.Chat Room-style AI Test -->
      <div id="testPanel" class="hidden">
        <header class="rc-page-header">
          <h1 class="rc-page-title">Hỏi thử trợ lý AI</h1>
          <div class="rc-header-actions">
            <button id="clearChatBtn" class="rc-btn rc-btn-secondary" type="button">Xóa cuộc hội thoại thử</button>
          </div>
        </header>

        <div class="rc-room">
          <div id="chatFeed" class="rc-messages">
            <div class="rc-msg-empty">
              <h3>Kiểm tra câu trả lời của trợ lý AI</h3>
              <p>Nhập câu hỏi giống khách hàng để xem trợ lý trả lời từ các tài liệu đã tải lên.</p>
              <div class="rc-quick-list">
                <button class="rc-quick" type="button" data-q="Chính sách bảo hành và đổi trả như thế nào?">Bảo hành & đổi trả</button>
                <button class="rc-quick" type="button" data-q="Phí vận chuyển và thời gian giao hàng ra sao?">Phí vận chuyển</button>
                <button class="rc-quick" type="button" data-q="Cửa hàng mở cửa mấy giờ?">Giờ mở cửa</button>
              </div>
            </div>
          </div>
          <div class="rc-composer">
            <input id="queryInput" class="rc-input" type="text" placeholder="Nhắn câu hỏi thử cho trợ lý AI..." />
            <button id="askAiBtn" class="rc-btn rc-btn-primary" type="button">Gửi</button>
          </div>
        </div>
      </div>
    </main>
  </div>

  <!-- Delete Confirmation Modal -->
  <div id="deleteModal" class="rc-modal-bg hidden" role="dialog" aria-modal="true" aria-labelledby="deleteModalTitle">
    <div class="rc-modal">
      <h3 id="deleteModalTitle">Xóa tài liệu?</h3>
      <p id="deleteModalText"></p>
      <div class="rc-modal-foot">
        <button id="cancelDeleteBtn" class="rc-btn rc-btn-secondary" type="button">Hủy</button>
        <button id="confirmDeleteBtn" class="rc-btn rc-btn-danger" type="button">Xóa</button>
      </div>
    </div>
  </div>

  <!-- Duplicate Filename Replace Modal -->
  <div id="duplicateModal" class="rc-modal-bg hidden" role="dialog" aria-modal="true" aria-labelledby="duplicateModalTitle">
    <div class="rc-modal">
      <h3 id="duplicateModalTitle">Tài liệu cùng tên đã tồn tại</h3>
      <p id="duplicateModalText"></p>
      <div class="rc-modal-foot">
        <button id="dupSkipBtn" class="rc-btn rc-btn-ghost" type="button">Bỏ qua</button>
        <button id="dupKeepBtn" class="rc-btn rc-btn-secondary" type="button">Giữ cả 2 bản</button>
        <button id="dupReplaceBtn" class="rc-btn rc-btn-primary" type="button">Thay thế bản cũ</button>
      </div>
    </div>
  </div>

  <div id="toastStack" class="rc-toasts" aria-live="polite"></div>

  <script>
    const STORAGE_KEY = 'rc_rag_admin_api_key';
    const authView = document.getElementById('authView');
    const appView = document.getElementById('appView');
    const apiKeyInput = document.getElementById('apiKeyInput');
    const toggleKeyBtn = document.getElementById('toggleKeyBtn');
    const loginBtn = document.getElementById('loginBtn');
    const authMsg = document.getElementById('authMsg');
    const navDocs = document.getElementById('navDocs');
    const navTest = document.getElementById('navTest');
    const navDocCount = document.getElementById('navDocCount');
    const docsPanel = document.getElementById('docsPanel');
    const testPanel = document.getElementById('testPanel');
    const dropzone = document.getElementById('dropzone');
    const fileInput = document.getElementById('fileInput');
    const replaceInput = document.getElementById('replaceInput');
    const searchInput = document.getElementById('searchInput');
    const docRows = document.getElementById('docRows');
    const statTotal = document.getElementById('statTotal');
    const statReady = document.getElementById('statReady');
    const statPending = document.getElementById('statPending');
    const statSize = document.getElementById('statSize');
    const chatFeed = document.getElementById('chatFeed');
    const queryInput = document.getElementById('queryInput');
    const askAiBtn = document.getElementById('askAiBtn');
    const deleteModal = document.getElementById('deleteModal');
    const deleteModalText = document.getElementById('deleteModalText');
    const cancelDeleteBtn = document.getElementById('cancelDeleteBtn');
    const confirmDeleteBtn = document.getElementById('confirmDeleteBtn');
    const duplicateModal = document.getElementById('duplicateModal');
    const duplicateModalText = document.getElementById('duplicateModalText');
    const dupSkipBtn = document.getElementById('dupSkipBtn');
    const dupKeepBtn = document.getElementById('dupKeepBtn');
    const dupReplaceBtn = document.getElementById('dupReplaceBtn');
    const toastStack = document.getElementById('toastStack');

    const FAILURE_LABELS = {
      unreadable_file: 'Tệp không có văn bản đọc được (ví dụ PDF scan dạng ảnh).',
      extraction_timeout: 'Xử lý tệp quá thời gian cho phép.',
      extraction_failed: 'Không thể đọc nội dung từ tệp này.',
      invalid_file: 'Tệp bị lỗi trong quá trình tải lên.',
      retry_limit: 'Đồng bộ thất bại nhiều lần, vui lòng thử đồng bộ lại.',
      replacement_unavailable: 'Tài liệu gốc không còn tồn tại để thay thế.',
    };

    let allDocs = [];
    let currentFilter = 'all';
    let pollTimer = null;
    let pendingReplaceDoc = null;
    let pendingDeleteDoc = null;

    function getKey() { return sessionStorage.getItem(STORAGE_KEY) || ''; }

    function showToast(text, kind) {
      const el = document.createElement('div');
      el.className = 'rc-toast' + (kind ? ' ' + kind : '');
      el.textContent = text;
      toastStack.appendChild(el);
      setTimeout(() => { el.remove(); }, 4000);
    }

    function formatBytes(n) {
      if (!Number.isFinite(n) || n < 0) return '0 B';
      if (n < 1024) return n + ' B';
      if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
      return (n / (1024 * 1024)).toFixed(2) + ' MB';
    }

    function formatDate(iso) {
      if (!iso) return '-';
      try {
        return new Date(iso).toLocaleString('vi-VN', {
          day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
        });
      } catch { return iso; }
    }

    function nowTime() {
      return new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
    }

    function extMeta(filename) {
      const ext = (String(filename || '').split('.').pop() || '').toLowerCase();
      if (ext === 'pdf') return { label: 'PDF', cls: 'ext-pdf' };
      if (ext === 'csv' || ext === 'tsv') return { label: ext.toUpperCase(), cls: 'ext-csv' };
      if (ext === 'docx') return { label: 'DOC', cls: 'ext-doc' };
      return { label: (ext || 'TXT').slice(0, 4).toUpperCase(), cls: 'ext-txt' };
    }

    function statusGroup(doc) {
      if (doc.status === 'ready') return 'ready';
      if (doc.status === 'failed') return 'failed';
      return 'pending';
    }

    function buildStatusCell(doc) {
      const wrap = document.createElement('div');
      const tag = document.createElement('span');
      const dot = document.createElement('span');
      dot.className = 'rc-tag-dot';
      const label = document.createElement('span');
      if (doc.status === 'ready') {
        tag.className = 'rc-tag ready';
        label.textContent = 'Đang áp dụng';
      } else if (doc.status === 'failed') {
        tag.className = 'rc-tag failed';
        label.textContent = 'Cần kiểm tra';
      } else if (doc.status === 'deleting') {
        tag.className = 'rc-tag pending';
        label.textContent = 'Đang xóa';
      } else {
        tag.className = 'rc-tag pending';
        label.textContent = 'Đang đồng bộ';
      }
      tag.append(dot, label);
      wrap.appendChild(tag);
      if (doc.status === 'failed' && doc.failure_code) {
        const note = document.createElement('div');
        note.className = 'fail-desc';
        note.textContent = FAILURE_LABELS[doc.failure_code] || 'Không thể xử lý tệp này. Vui lòng thử tải lại.';
        wrap.appendChild(note);
      }
      return wrap;
    }

    function switchPanel(name) {
      const isDocs = name === 'docs';
      navDocs.classList.toggle('active', isDocs);
      navTest.classList.toggle('active', !isDocs);
      docsPanel.classList.toggle('hidden', !isDocs);
      testPanel.classList.toggle('hidden', isDocs);
      if (!isDocs) queryInput.focus();
    }

    async function apiFetch(url, opts) {
      const headers = Object.assign({ Authorization: 'Bearer ' + getKey() }, (opts && opts.headers) || {});
      return fetch(url, Object.assign({}, opts, { headers }));
    }

    function stopPolling() { if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; } }

    function renderStats() {
      const visible = allDocs.filter((d) => d.status !== 'deleting');
      const ready = visible.filter((d) => d.status === 'ready').length;
      const pending = visible.filter((d) => ['uploading', 'queued', 'indexing'].includes(d.status)).length;
      const totalBytes = visible.reduce((sum, d) => sum + (Number(d.bytes) || 0), 0);
      statTotal.textContent = String(visible.length);
      navDocCount.textContent = String(visible.length);
      statReady.textContent = String(ready);
      statPending.textContent = String(pending);
      statSize.textContent = formatBytes(totalBytes);
    }

    function renderTable() {
      const query = searchInput.value.trim().toLowerCase();
      const filtered = allDocs.filter((doc) => {
        if (currentFilter !== 'all' && statusGroup(doc) !== currentFilter) return false;
        if (query && !String(doc.filename || '').toLowerCase().includes(query)) return false;
        return true;
      });
      docRows.replaceChildren();
      if (!filtered.length) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = 4;
        const empty = document.createElement('div');
        empty.className = 'empty-box';
        const title = document.createElement('strong');
        title.textContent = allDocs.length ? 'Không tìm thấy tài liệu phù hợp' : 'Chưa có tài liệu nào';
        const desc = document.createElement('span');
        desc.textContent = allDocs.length
          ? 'Thử đổi từ khóa tìm kiếm hoặc chọn bộ lọc khác.'
          : 'Bấm "+ Tải tài liệu lên" hoặc kéo thả tệp vào khung phía trên.';
        empty.append(title, desc);
        td.appendChild(empty);
        tr.appendChild(td);
        docRows.appendChild(tr);
        return;
      }

      for (const doc of filtered) {
        const tr = document.createElement('tr');

        const tdFile = document.createElement('td');
        const row = document.createElement('div');
        row.className = 'file-row';
        const meta = extMeta(doc.filename);
        const ext = document.createElement('div');
        ext.className = 'file-ext ' + meta.cls;
        ext.textContent = meta.label;
        const info = document.createElement('div');
        const title = document.createElement('div');
        title.className = 'file-title';
        title.textContent = doc.filename;
        const sub = document.createElement('div');
        sub.className = 'file-sub';
        sub.textContent = formatBytes(doc.bytes);
        info.append(title, sub);
        row.append(ext, info);
        tdFile.appendChild(row);

        const tdStatus = document.createElement('td');
        tdStatus.appendChild(buildStatusCell(doc));

        const tdTime = document.createElement('td');
        tdTime.className = 'file-sub';
        tdTime.textContent = formatDate(doc.updated_at || doc.created_at);

        const tdAct = document.createElement('td');
        const act = document.createElement('div');
        act.className = 'row-actions';
        if (doc.status === 'ready') {
          const repBtn = document.createElement('button');
          repBtn.type = 'button';
          repBtn.className = 'rc-btn rc-btn-ghost';
          repBtn.textContent = 'Cập nhật bản mới';
          repBtn.onclick = () => { pendingReplaceDoc = doc; replaceInput.click(); };
          act.appendChild(repBtn);
        }
        if (doc.status === 'ready' || doc.status === 'failed') {
          const reBtn = document.createElement('button');
          reBtn.type = 'button';
          reBtn.className = 'rc-btn rc-btn-ghost';
          reBtn.textContent = 'Đồng bộ lại';
          reBtn.onclick = () => reindexDoc(doc);
          act.appendChild(reBtn);
        }
        if (doc.status !== 'uploading' && doc.status !== 'deleting') {
          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'rc-btn rc-btn-danger-ghost';
          delBtn.textContent = 'Xóa';
          delBtn.onclick = () => openDeleteModal(doc);
          act.appendChild(delBtn);
        }
        tdAct.appendChild(act);
        tr.append(tdFile, tdStatus, tdTime, tdAct);
        docRows.appendChild(tr);
      }
    }

    async function loadDocs() {
      stopPolling();
      const res = await apiFetch('/documents?scope=shared');
      if (res.status === 401 || res.status === 503) {
        const body = await res.json().catch(() => ({}));
        sessionStorage.removeItem(STORAGE_KEY);
        authView.classList.remove('hidden');
        appView.classList.add('hidden');
        authMsg.textContent = res.status === 401
          ? 'Mã khóa quản trị không đúng. Vui lòng thử lại.'
          : (body.error || 'Dịch vụ tài liệu chưa được kích hoạt.');
        return false;
      }
      const data = await res.json();
      if (!res.ok || !data.success) {
        showToast(data.error || 'Không tải được danh sách tài liệu.', 'err');
        return false;
      }
      authMsg.textContent = '';
      authView.classList.add('hidden');
      appView.classList.remove('hidden');
      allDocs = data.documents || [];
      renderStats();
      renderTable();
      if (allDocs.some((d) => ['uploading', 'queued', 'indexing', 'deleting'].includes(d.status))) {
        pollTimer = setTimeout(loadDocs, 2500);
      }
      return true;
    }

    function askDuplicateAction(existingDoc) {
      return new Promise((resolve) => {
        duplicateModalText.textContent = 'Tài liệu "' + existingDoc.filename + '" đã có trong kho. Chọn "Thay thế bản cũ" để cập nhật không gián đoạn (tránh trợ lý AI đọc nhầm 2 phiên bản cũ và mới).';
        duplicateModal.classList.remove('hidden');
        const finish = (choice) => {
          duplicateModal.classList.add('hidden');
          dupReplaceBtn.onclick = null;
          dupKeepBtn.onclick = null;
          dupSkipBtn.onclick = null;
          duplicateModal.onclick = null;
          resolve(choice);
        };
        dupReplaceBtn.onclick = () => finish('replace');
        dupKeepBtn.onclick = () => finish('keep');
        dupSkipBtn.onclick = () => finish('skip');
        duplicateModal.onclick = (e) => { if (e.target === duplicateModal) finish('skip'); };
      });
    }

    async function uploadFiles(fileList, replacesId) {
      const files = Array.from(fileList || []);
      if (!files.length) return;
      let uploadedCount = 0;
      let replacedCount = 0;
      for (const file of files) {
        let effectiveReplacesId = replacesId || null;
        if (!effectiveReplacesId) {
          const normalizedName = String(file.name || '').normalize('NFC').toLowerCase();
          const existing = allDocs.find(
            (d) => d.status === 'ready' && String(d.filename || '').normalize('NFC').toLowerCase() === normalizedName
          );
          if (existing) {
            const action = await askDuplicateAction(existing);
            if (action === 'skip') continue;
            if (action === 'replace') effectiveReplacesId = existing.id;
          }
        }
        showToast((effectiveReplacesId ? 'Đang cập nhật "' : 'Đang tải lên "') + file.name + '"...', '');
        const buf = await file.arrayBuffer();
        let url = '/documents/upload/file?scope=shared&filename=' + encodeURIComponent(file.name);
        if (effectiveReplacesId) url += '&replaces=' + encodeURIComponent(effectiveReplacesId);
        const res = await apiFetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: buf,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          showToast('Lỗi tải "' + file.name + '": ' + (data.error || ('HTTP ' + res.status)), 'err');
          await loadDocs();
          return;
        }
        uploadedCount += 1;
        if (effectiveReplacesId) replacedCount += 1;
      }
      if (!uploadedCount) return;
      showToast(replacedCount === uploadedCount
        ? 'Đã tải bản cập nhật. Bản cũ vẫn hoạt động tới khi bản mới sẵn sàng.'
        : ('Đã tải lên ' + uploadedCount + ' tài liệu vào hàng đợi đồng bộ.'), 'ok');
      await loadDocs();
    }

    async function reindexDoc(doc) {
      const res = await apiFetch('/documents/' + encodeURIComponent(doc.id) + '/reindex', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      showToast(res.ok ? ('Đang đồng bộ lại "' + doc.filename + '".') : (data.error || 'Không thể đồng bộ lại.'), res.ok ? 'ok' : 'err');
      await loadDocs();
    }

    function openDeleteModal(doc) {
      pendingDeleteDoc = doc;
      deleteModalText.textContent = 'Xóa tài liệu "' + doc.filename + '"? Trợ lý AI sẽ ngừng sử dụng tài liệu này ngay lập tức.';
      deleteModal.classList.remove('hidden');
    }

    function closeDeleteModal() {
      pendingDeleteDoc = null;
      deleteModal.classList.add('hidden');
    }

    async function confirmDelete() {
      const doc = pendingDeleteDoc;
      closeDeleteModal();
      if (!doc) return;
      const res = await apiFetch('/documents/' + encodeURIComponent(doc.id), { method: 'DELETE' });
      const data = await res.json().catch(() => ({}));
      showToast(res.ok ? ('Đã xóa "' + doc.filename + '".') : (data.error || 'Không thể xóa tài liệu.'), res.ok ? 'ok' : 'err');
      await loadDocs();
    }

    function createRcMessage(kind, author, roleTag, text) {
      const msg = document.createElement('div');
      msg.className = 'rc-msg';
      const avatar = document.createElement('div');
      avatar.className = 'rc-avatar ' + kind;
      avatar.textContent = kind === 'user' ? 'KH' : 'AI';
      const body = document.createElement('div');
      body.className = 'rc-msg-body';
      const head = document.createElement('div');
      head.className = 'rc-msg-head';
      const name = document.createElement('span');
      name.className = 'rc-msg-author';
      name.textContent = author;
      head.appendChild(name);
      if (roleTag) {
        const tag = document.createElement('span');
        tag.className = 'rc-msg-role';
        tag.textContent = roleTag;
        head.appendChild(tag);
      }
      const time = document.createElement('span');
      time.className = 'rc-msg-time';
      time.textContent = nowTime();
      head.appendChild(time);
      const textEl = document.createElement('div');
      textEl.className = 'rc-msg-text';
      textEl.textContent = text;
      body.append(head, textEl);
      msg.append(avatar, body);
      return { msg, body, textEl };
    }

    async function sendPreviewQuestion(rawQuestion) {
      const question = String(rawQuestion !== undefined ? rawQuestion : queryInput.value).trim();
      if (!question) return;
      queryInput.value = '';
      const empty = chatFeed.querySelector('.rc-msg-empty');
      if (empty) empty.remove();

      chatFeed.appendChild(createRcMessage('user', 'Khách hàng (thử nghiệm)', null, question).msg);
      const pending = createRcMessage('bot', 'Trợ lý AI', 'BOT', 'Đang tra cứu tài liệu...');
      pending.textEl.style.color = '#6c727a';
      chatFeed.appendChild(pending.msg);
      chatFeed.scrollTop = chatFeed.scrollHeight;

      askAiBtn.disabled = true;
      try {
        const res = await apiFetch('/documents/query', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ question, askAi: true }),
        });
        const data = await res.json().catch(() => ({}));
        pending.textEl.style.color = '';

        if (!res.ok || !data.success) {
          pending.textEl.textContent = '';
          const h = document.createElement('span');
          h.className = 'rc-msg-handoff';
          h.textContent = data.error || 'Không thể kiểm thử lúc này, vui lòng thử lại.';
          pending.body.appendChild(h);
          return;
        }

        if (data.ai && data.ai.error) {
          pending.textEl.textContent = '';
          const h = document.createElement('span');
          h.className = 'rc-msg-handoff';
          h.textContent = 'Trợ lý AI tạm thời không phản hồi được. Vui lòng thử lại sau.';
          pending.body.appendChild(h);
        } else if (data.ai && data.ai.handled && data.ai.reply) {
          pending.textEl.textContent = String(data.ai.reply).replace(/\\n\\n(?:• [^\\n]+(?:\\n|$))+$/, '').trim();
        } else {
          pending.textEl.textContent = '';
          const h = document.createElement('span');
          h.className = 'rc-msg-handoff';
          h.textContent = 'Trợ lý sẽ chuyển cuộc trò chuyện này cho nhân viên Omnichannel tiếp nhận.';
          pending.body.appendChild(h);
        }

        const excerpts = data.excerpts || [];
        if (excerpts.length > 0) {
          const details = document.createElement('details');
          details.className = 'rc-refs';
          const summary = document.createElement('summary');
          summary.textContent = 'Tài liệu tham chiếu (' + excerpts.length + ' đoạn)';
          details.appendChild(summary);
          excerpts.forEach((ex) => {
            const item = document.createElement('div');
            item.className = 'rc-ref-item';
            const head = document.createElement('div');
            head.className = 'rc-ref-head';
            head.textContent = ex.filename + (ex.page ? (' — Trang ' + ex.page) : '');
            const body = document.createElement('div');
            body.className = 'rc-ref-body';
            body.textContent = ex.text;
            item.append(head, body);
            details.appendChild(item);
          });
          pending.body.appendChild(details);
        }
      } catch {
        pending.textEl.textContent = '';
        const h = document.createElement('span');
        h.className = 'rc-msg-handoff';
        h.textContent = 'Mất kết nối tới máy chủ.';
        pending.body.appendChild(h);
      } finally {
        askAiBtn.disabled = false;
        chatFeed.scrollTop = chatFeed.scrollHeight;
      }
    }

    function resetChatFeed() {
      chatFeed.replaceChildren();
      const box = document.createElement('div');
      box.className = 'rc-msg-empty';
      const h3 = document.createElement('h3');
      h3.textContent = 'Kiểm tra câu trả lời của trợ lý AI';
      const p = document.createElement('p');
      p.textContent = 'Nhập câu hỏi giống khách hàng để xem trợ lý trả lời từ các tài liệu đã tải lên.';
      const list = document.createElement('div');
      list.className = 'rc-quick-list';
      [
        ['Bảo hành & đổi trả', 'Chính sách bảo hành và đổi trả như thế nào?'],
        ['Phí vận chuyển', 'Phí vận chuyển và thời gian giao hàng ra sao?'],
        ['Giờ mở cửa', 'Cửa hàng mở cửa mấy giờ?'],
      ].forEach(([label, q]) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'rc-quick';
        b.textContent = label;
        b.onclick = () => sendPreviewQuestion(q);
        list.appendChild(b);
      });
      box.append(h3, p, list);
      chatFeed.appendChild(box);
    }

    toggleKeyBtn.onclick = () => { apiKeyInput.type = apiKeyInput.type === 'password' ? 'text' : 'password'; };
    loginBtn.onclick = async () => {
      const key = apiKeyInput.value.trim();
      if (!key) { authMsg.textContent = 'Vui lòng nhập mã khóa quản trị.'; return; }
      sessionStorage.setItem(STORAGE_KEY, key);
      apiKeyInput.value = '';
      authMsg.textContent = '';
      loginBtn.disabled = true;
      loginBtn.textContent = 'Đang đăng nhập...';
      try {
        await loadDocs();
      } catch {
        authMsg.textContent = 'Không thể kết nối tới máy chủ.';
      } finally {
        loginBtn.disabled = false;
        loginBtn.textContent = 'Đăng nhập';
      }
    };
    apiKeyInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') loginBtn.click(); });

    navDocs.onclick = () => switchPanel('docs');
    navTest.onclick = () => switchPanel('test');
    document.getElementById('refreshBtn').onclick = () => { loadDocs(); showToast('Đã làm mới danh sách tài liệu.', ''); };
    document.getElementById('uploadHeaderBtn').onclick = () => fileInput.click();
    document.getElementById('logoutBtn').onclick = () => {
      stopPolling();
      sessionStorage.removeItem(STORAGE_KEY);
      appView.classList.add('hidden');
      authView.classList.remove('hidden');
      authMsg.textContent = '';
    };

    dropzone.onclick = () => fileInput.click();
    dropzone.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } });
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

    searchInput.addEventListener('input', renderTable);
    document.querySelectorAll('.rc-tab').forEach((tab) => {
      tab.onclick = () => {
        document.querySelectorAll('.rc-tab').forEach((t) => t.classList.remove('active'));
        tab.classList.add('active');
        currentFilter = tab.getAttribute('data-filter') || 'all';
        renderTable();
      };
    });

    cancelDeleteBtn.onclick = closeDeleteModal;
    confirmDeleteBtn.onclick = confirmDelete;
    deleteModal.onclick = (e) => { if (e.target === deleteModal) closeDeleteModal(); };

    askAiBtn.onclick = () => sendPreviewQuestion();
    queryInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendPreviewQuestion(); });
    document.querySelectorAll('.rc-quick').forEach((btn) => {
      btn.onclick = () => sendPreviewQuestion(btn.getAttribute('data-q'));
    });
    document.getElementById('clearChatBtn').onclick = resetChatFeed;

    if (getKey()) loadDocs();
  </script>
</body>
</html>
`;

const DISABLED_HTML = `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Rocket.Chat Omnichannel — Kho Tài Liệu Doanh Nghiệp</title>
</head>
<body style="margin:0;min-height:100vh;display:grid;place-items:center;font-family:Inter,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#2f343d;color:#2f343d;padding:24px;">
  <div style="max-width:440px;background:#fff;border-radius:4px;padding:28px;text-align:center;box-shadow:0 8px 24px rgba(0,0,0,.25);">
    <h1 style="margin:0 0 8px;font-size:18px;">Tài liệu trợ lý AI chưa được kích hoạt</h1>
    <p style="margin:0;color:#6c727a;font-size:13.5px;line-height:1.5;">Tính năng kho tài liệu AI hiện đang tắt trên hệ thống. Vui lòng liên hệ quản trị viên kỹ thuật để bật.</p>
  </div>
</body>
</html>`;

router.get('/admin/documents', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'"
  );
  const html = ragDb.enabled
    ? ADMIN_HTML.replace('__RC_ROOT_URL__', escapeHtmlAttr(resolveRocketChatUrl()))
    : DISABLED_HTML;
  res.type('html').send(html);
});

router.resolveRocketChatUrl = resolveRocketChatUrl;

module.exports = router;
