/**
 * Core design tokens, light sidebar shell, shared UI components (.ui-*),
 * and base element styles for the HomeAgent management backend.
 */
export const CORE_CSS = `
  :root {
    /* neutral surfaces & ink */
    --bg:#F6F6F4;
    --surface:#FFFFFF;
    --surface-2:#FAFAF8;
    --sidebar:#ECEBE7;
    --line:#E2E1DC;
    --line-strong:#CFCDC6;
    --ink:#1F2328;
    --ink-2:#5B616B;

    /* brand terracotta accent */
    --accent:#A94E36;
    --accent-hover:#8F412D;
    --accent-soft:#F7E8E2;
    --brand:#C45F43;
    --brand-gold:#F4C965;

    /* semantic status colors */
    --ok:#1F7A4D;     --ok-soft:#E5F3EB;
    --warn:#9A6200;   --warn-soft:#FBF0D9;
    --danger:#B42318; --danger-soft:#FDE8E6;
    --info:#2459A6;   --info-soft:#E6EEF9;

    /* typography */
    --font:-apple-system, "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", sans-serif;
    --mono:ui-monospace, "SFMono-Regular", Consolas, monospace;
    --fs-xs:12px;
    --fs-sm:13px;
    --fs-md:14px;
    --fs-lg:16px;
    --fs-xl:20px;
    --fs-2xl:24px;

    /* spacing, radii, elevation */
    --sp-1:4px;
    --sp-2:8px;
    --sp-3:12px;
    --sp-4:16px;
    --sp-6:24px;
    --sp-8:32px;
    --r-control:6px;
    --r-box:10px;
    --r-overlay:12px;
    --shadow-overlay:0 8px 24px rgba(31,35,40,.12);

    /* transitional aliases for legacy page markup */
    --fg:var(--ink);
    --muted:var(--ink-2);
    --card:var(--surface);
    --border:var(--line);
  }

  * { box-sizing:border-box; }
  [hidden] { display:none !important; }
  html { height:100%; }
  body {
    margin:0;
    min-height:100%;
    display:flex;
    font-family:var(--font);
    font-size:var(--fs-md);
    line-height:1.55;
    color:var(--ink);
    background:var(--bg);
    -webkit-font-smoothing:antialiased;
  }
  a { color:var(--accent); text-decoration:none; }
  a:hover { text-decoration:underline; }
  :where(a, button, summary, input, select, textarea):focus-visible {
    outline:2px solid var(--accent);
    outline-offset:2px;
  }

  /* light sidebar rail */
  nav.rail {
    position:sticky;
    top:0;
    align-self:flex-start;
    width:208px;
    min-width:208px;
    height:100vh;
    height:100dvh;
    display:flex;
    flex-direction:column;
    padding:14px 10px 12px;
    background:var(--sidebar);
    color:var(--ink-2);
    border-right:1px solid var(--line);
    overflow-y:auto;
    overscroll-behavior:contain;
    scrollbar-width:thin;
    scrollbar-color:var(--line-strong) transparent;
  }
  nav.rail .brand,
  nav.rail .nav-list,
  nav.rail .nav-divider,
  nav.rail .nav-health { flex:none; }
  nav.rail .brand {
    display:flex;
    align-items:center;
    gap:10px;
    padding:6px 10px 16px;
    color:var(--ink);
    font-size:var(--fs-lg);
    font-weight:600;
    letter-spacing:-.01em;
  }
  nav.rail .brand:hover { text-decoration:none; }
  nav.rail .nav-list { display:flex; flex-direction:column; gap:2px; }
  nav.rail a.nav-link {
    display:flex;
    align-items:center;
    gap:10px;
    min-height:36px;
    padding:7px 10px;
    border-radius:var(--r-control);
    color:var(--ink-2);
    font-size:var(--fs-md);
    font-weight:400;
  }
  nav.rail a.nav-link:hover {
    background:rgba(31,35,40,.05);
    color:var(--ink);
    text-decoration:none;
  }
  nav.rail a.nav-link.active {
    background:var(--accent-soft);
    color:var(--accent);
    font-weight:600;
    box-shadow:inset 3px 0 0 var(--accent);
  }
  nav.rail .ico { width:18px; height:18px; flex:none; }
  nav.rail .nav-label { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  nav.rail .nav-divider { height:1px; margin:10px 8px; background:var(--line); }
  nav.rail .spacer { flex:1; min-height:12px; }
  nav.rail .nav-health {
    display:flex;
    align-items:center;
    gap:8px;
    min-height:34px;
    padding:7px 10px;
    border-radius:var(--r-control);
    color:var(--ink-2);
    font-size:var(--fs-xs);
  }
  nav.rail .nav-health:hover {
    background:rgba(31,35,40,.05);
    color:var(--ink);
    text-decoration:none;
  }
  nav.rail .nav-health.is-degraded {
    background:var(--danger-soft);
    color:var(--danger);
    font-weight:600;
  }
  nav.rail .nav-health-dot {
    width:8px;
    height:8px;
    flex:none;
    border-radius:50%;
    background:var(--ok);
  }
  nav.rail .nav-health.is-degraded .nav-health-dot { background:var(--danger); }
  .mobile-bar, .nav-close, .nav-scrim { display:none; }

  /* medium viewport icon rail (901px-1180px) */
  @media (min-width:901px) and (max-width:1180px) {
    nav.rail { width:64px; min-width:64px; padding:14px 8px 12px; }
    nav.rail .brand { justify-content:center; padding:6px 0 16px; }
    nav.rail .brand-name,
    nav.rail .nav-label,
    nav.rail .nav-health-label { display:none; }
    nav.rail a.nav-link { justify-content:center; padding:8px; }
    nav.rail .nav-health { justify-content:center; padding:8px; }
    nav.rail .nav-divider { margin:10px 6px; }
  }

  /* content shell */
  .content { flex:1; min-width:0; }
  main { max-width:960px; margin:0; padding:28px 32px 64px; }
  .crumbs { color:var(--ink-2); font-size:var(--fs-sm); margin-bottom:12px; }
  .crumbs a { color:var(--ink-2); }
  .crumbs a:hover { color:var(--accent); }
  h1 { font-size:var(--fs-2xl); font-weight:600; line-height:1.25; letter-spacing:-.01em; margin:0 0 6px; color:var(--ink); }
  .subtitle { color:var(--ink-2); font-size:var(--fs-md); margin:0 0 20px; }
  h2 { font-size:var(--fs-lg); font-weight:600; line-height:1.35; margin:24px 0 10px; color:var(--ink); }

  /* shared UI components (.ui-*) */
  .ui-tabs {
    display:flex;
    align-items:center;
    gap:4px;
    margin:0 0 20px;
    border-bottom:1px solid var(--line);
    overflow-x:auto;
    scrollbar-width:none;
  }
  .ui-tabs::-webkit-scrollbar { display:none; }
  .ui-tab {
    position:relative;
    display:inline-flex;
    align-items:center;
    gap:6px;
    min-height:40px;
    padding:8px 12px;
    color:var(--ink-2);
    font-size:var(--fs-md);
    font-weight:400;
    white-space:nowrap;
  }
  .ui-tab:hover { color:var(--ink); text-decoration:none; }
  .ui-tab.active { color:var(--accent); font-weight:600; }
  .ui-tab.active::after {
    content:"";
    position:absolute;
    left:8px;
    right:8px;
    bottom:-1px;
    height:2px;
    border-radius:2px 2px 0 0;
    background:var(--accent);
  }
  .ui-tab-count {
    padding:1px 6px;
    border-radius:999px;
    background:var(--sidebar);
    color:var(--ink-2);
    font-size:var(--fs-xs);
    font-weight:600;
    font-variant-numeric:tabular-nums;
  }
  .ui-tab.active .ui-tab-count { background:var(--accent-soft); color:var(--accent); }

  .ui-page-header {
    display:flex;
    align-items:flex-start;
    justify-content:space-between;
    gap:16px;
    margin:0 0 20px;
  }
  .ui-page-header-main { min-width:0; }
  .ui-page-header-meta { margin:4px 0 0; color:var(--ink-2); font-size:var(--fs-sm); }
  .ui-page-header-actions { display:flex; align-items:center; gap:8px; flex:none; }

  .ui-pill {
    display:inline-flex;
    align-items:center;
    gap:6px;
    min-height:22px;
    padding:1px 8px;
    border-radius:999px;
    font-size:var(--fs-xs);
    font-weight:600;
    line-height:1.4;
    white-space:nowrap;
  }
  .ui-pill::before {
    content:"";
    width:6px;
    height:6px;
    border-radius:50%;
    flex:none;
    background:currentColor;
  }
  .ui-pill--ok { background:var(--ok-soft); color:var(--ok); }
  .ui-pill--warn { background:var(--warn-soft); color:var(--warn); }
  .ui-pill--danger { background:var(--danger-soft); color:var(--danger); }
  .ui-pill--info { background:var(--info-soft); color:var(--info); }
  .ui-pill--neutral { background:var(--sidebar); color:var(--ink-2); }

  .ui-btn {
    display:inline-flex;
    align-items:center;
    justify-content:center;
    gap:6px;
    min-height:36px;
    padding:7px 14px;
    border-radius:var(--r-control);
    border:1px solid transparent;
    font-family:inherit;
    font-size:var(--fs-md);
    font-weight:600;
    line-height:1.25;
    white-space:nowrap;
    cursor:pointer;
  }
  .ui-btn:hover { text-decoration:none; }
  .ui-btn--primary { background:var(--accent); color:#fff; }
  .ui-btn--primary:hover { background:var(--accent-hover); filter:none; }
  .ui-btn--secondary { background:var(--surface); color:var(--ink); border-color:var(--line-strong); }
  .ui-btn--secondary:hover { background:var(--surface-2); filter:none; }
  .ui-btn--ghost { background:transparent; color:var(--ink-2); }
  .ui-btn--ghost:hover { background:rgba(31,35,40,.05); color:var(--ink); filter:none; }
  .ui-btn--danger { background:var(--danger); color:#fff; }
  .ui-btn--danger:hover { filter:brightness(.93); }

  .ui-list {
    list-style:none;
    margin:0;
    padding:0;
    background:var(--surface);
    border:1px solid var(--line);
    border-radius:var(--r-box);
    overflow:hidden;
  }
  .ui-list-row {
    display:flex;
    align-items:center;
    justify-content:space-between;
    gap:16px;
    padding:12px 16px;
  }
  .ui-list-row + .ui-list-row { border-top:1px solid var(--line); }
  .ui-list-main { flex:1; min-width:0; }
  .ui-list-title { display:flex; align-items:center; gap:8px; flex-wrap:wrap; font-weight:600; color:var(--ink); }
  .ui-list-meta { margin-top:2px; color:var(--ink-2); font-size:var(--fs-sm); }
  .ui-list-note { margin:4px 0 0; color:var(--ink-2); font-size:var(--fs-sm); }
  .ui-list-actions { display:flex; align-items:center; gap:8px; flex:none; }

  .ui-empty {
    background:var(--surface);
    border:1px solid var(--line);
    border-radius:var(--r-box);
    padding:32px 24px;
    text-align:center;
  }
  .ui-empty h2 { margin:0 0 6px; font-size:var(--fs-lg); }
  .ui-empty p { margin:0 auto 16px; max-width:46ch; color:var(--ink-2); font-size:var(--fs-md); }

  .ui-form-section {
    background:var(--surface);
    border:1px solid var(--line);
    border-radius:var(--r-box);
    padding:20px;
    margin:0 0 16px;
  }
  .ui-form-section-title { margin:0 0 4px; font-size:var(--fs-lg); font-weight:600; color:var(--ink); }
  .ui-form-section-desc { margin:0 0 16px; color:var(--ink-2); font-size:var(--fs-sm); }

  .ui-disclosure { margin:12px 0; }
  .ui-disclosure > summary { cursor:pointer; color:var(--ink-2); font-size:var(--fs-sm); font-weight:600; }
  .ui-disclosure > summary:hover { color:var(--ink); }
  .ui-disclosure-body { margin-top:10px; }

  .ui-save-bar {
    position:sticky;
    bottom:0;
    z-index:20;
    display:flex;
    align-items:center;
    justify-content:flex-end;
    gap:8px;
    margin-top:16px;
    padding:12px 16px;
    background:rgba(246,246,244,.94);
    border-top:1px solid var(--line);
    backdrop-filter:blur(8px);
  }

  dialog.ui-drawer {
    margin:0 0 0 auto;
    padding:0;
    width:min(460px, 92vw);
    max-width:none;
    height:100vh;
    height:100dvh;
    max-height:none;
    border:0;
    border-left:1px solid var(--line);
    border-radius:var(--r-overlay) 0 0 var(--r-overlay);
    background:var(--surface);
    color:var(--ink);
    box-shadow:var(--shadow-overlay);
  }
  dialog.ui-drawer::backdrop { background:rgba(31,35,40,.32); }
  .ui-drawer-head {
    display:flex;
    align-items:center;
    justify-content:space-between;
    gap:12px;
    padding:16px 20px;
    border-bottom:1px solid var(--line);
  }
  .ui-drawer-head h2 { margin:0; font-size:var(--fs-lg); }
  .ui-drawer-body { padding:20px; overflow-y:auto; }

  /* tables */
  table {
    width:100%;
    border-collapse:collapse;
    background:var(--surface);
    border:1px solid var(--line);
    border-radius:var(--r-box);
    overflow:hidden;
    font-variant-numeric:tabular-nums;
  }
  th, td { text-align:left; padding:10px 14px; border-bottom:1px solid var(--line); font-size:var(--fs-md); vertical-align:top; }
  th { background:var(--surface-2); color:var(--ink-2); font-weight:600; font-size:var(--fs-sm); }
  tr:last-child td { border-bottom:none; }

  /* cards & legacy surfaces mapped to tokens */
  .card { background:var(--surface); border:1px solid var(--line); border-radius:var(--r-box); padding:16px 20px; margin-bottom:14px; }
  .row { display:flex; align-items:center; justify-content:space-between; gap:16px; }
  .row + .row { border-top:1px solid var(--line); padding-top:14px; margin-top:14px; }
  .integration-card { padding:0; overflow:hidden; }
  .integration-row { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:24px; align-items:center; padding:18px 20px; }
  .integration-row + .integration-row { border-top:1px solid var(--line); }
  .connection-pill {
    min-width:220px;
    display:flex;
    align-items:center;
    justify-content:space-between;
    gap:12px;
    padding:8px 12px;
    border:1px solid var(--line);
    border-radius:var(--r-control);
    background:var(--surface);
    color:var(--ink);
    font-size:var(--fs-sm);
  }
  .connection-pill .dot { flex:0 0 auto; margin-right:0; }
  .integration-actions { display:flex; align-items:center; justify-content:flex-end; flex-wrap:wrap; gap:8px; }
  .integration-detail { padding:0 20px 18px; }
  .muted { color:var(--ink-2); font-size:var(--fs-sm); }
  .tag { display:inline-block; background:var(--accent-soft); color:var(--accent); border-radius:var(--r-control); padding:1px 8px; font-size:var(--fs-xs); font-weight:600; margin-right:4px; }
  .dot { display:inline-block; width:8px; height:8px; border-radius:50%; background:var(--ok); margin-right:6px; vertical-align:middle; }
  pre { background:#1c2128; color:#e6edf3; padding:14px; border-radius:var(--r-box); overflow:auto; font-family:var(--mono); font-size:var(--fs-sm); }
  code { font-family:var(--mono); }
  .contentbox { background:var(--surface-2); color:var(--ink); border:1px solid var(--line); border-radius:var(--r-box); padding:14px 16px; white-space:pre-wrap; font-family:var(--mono); font-size:var(--fs-sm); }

  /* forms */
  .grid2 { display:grid; grid-template-columns:1fr 1fr; gap:14px 20px; }
  .field { display:flex; flex-direction:column; gap:5px; margin-bottom:14px; }
  .field label { font-size:var(--fs-sm); font-weight:600; color:var(--ink); }
  .field .hint { font-size:var(--fs-xs); color:var(--ink-2); font-weight:400; }
  input:not([type=checkbox]):not([type=radio]):not([type=file]):not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset]),
  select,
  textarea {
    width:100%;
    min-height:36px;
    padding:7px 11px;
    border:1px solid var(--line-strong);
    border-radius:var(--r-control);
    font-size:var(--fs-md);
    color:var(--ink);
    background:var(--surface);
    font-family:inherit;
  }
  textarea { min-height:96px; resize:vertical; }
  input:focus, select:focus, textarea:focus {
    outline:none;
    border-color:var(--accent);
    box-shadow:0 0 0 3px var(--accent-soft);
  }
  button, .btn {
    display:inline-flex;
    align-items:center;
    justify-content:center;
    gap:6px;
    min-height:36px;
    padding:7px 14px;
    border:1px solid transparent;
    border-radius:var(--r-control);
    background:var(--accent);
    color:#fff;
    font-family:inherit;
    font-size:var(--fs-md);
    font-weight:600;
    line-height:1.25;
    cursor:pointer;
  }
  button:hover, .btn:hover { background:var(--accent-hover); text-decoration:none; }
  button:disabled { cursor:not-allowed; opacity:.45; }
  button:disabled:hover { background:var(--accent); }
  button.secondary, .btn.secondary { background:var(--surface); color:var(--ink); border:1px solid var(--line-strong); }
  button.secondary:hover, .btn.secondary:hover { background:var(--surface-2); }
  button.danger { background:var(--danger); color:#fff; }
  button.danger:hover { filter:brightness(.93); background:var(--danger); }
  .actions { display:flex; gap:8px; align-items:center; }
  .actions > input:not([type=checkbox]):not([type=radio]):not([type=file]):not([type=hidden]) { flex:1 1 200px; min-width:0; }
  .actions > button, .actions > .btn { flex:0 0 auto; white-space:nowrap; }
  .inline-form { display:inline; }
  form.stack { display:block; }

  /* settings sections */
  .settings-form { display:grid; gap:16px; }
  .settings-section { margin:0; padding:18px 20px; border:1px solid var(--line); border-radius:var(--r-box); background:var(--surface); }
  .settings-section legend { float:left; width:100%; padding:0; margin:0 0 6px; font-size:var(--fs-lg); font-weight:600; color:var(--ink); }
  .settings-section legend + * { clear:both; }
  .settings-section-description { margin:0 0 16px; color:var(--ink-2); font-size:var(--fs-sm); }
  .settings-section .field { margin-bottom:0; }
  .field-help { min-height:18px; margin:0; color:var(--ink-2); font-size:var(--fs-xs); font-weight:400; }
  .field-error { margin:0; color:var(--danger); font-size:var(--fs-xs); font-weight:600; }
  [aria-invalid="true"] { border-color:var(--danger) !important; }
  .form-error-summary {
    padding:12px 14px;
    border:1px solid #f5c2be;
    border-radius:var(--r-control);
    background:var(--danger-soft);
    color:var(--danger);
    font-size:var(--fs-sm);
  }
  .form-error-summary:focus { outline:3px solid var(--danger-soft); outline-offset:2px; }
  .form-error-summary ul { margin:6px 0 0; padding-left:20px; }
  .form-error-summary a { color:var(--danger); text-decoration:underline; }
  .input-with-unit { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:stretch; }
  .input-with-unit input { border-radius:var(--r-control) 0 0 var(--r-control); }
  .input-unit {
    display:flex;
    align-items:center;
    padding:0 11px;
    border:1px solid var(--line-strong);
    border-left:0;
    border-radius:0 var(--r-control) var(--r-control) 0;
    background:var(--surface-2);
    color:var(--ink-2);
    font-size:var(--fs-xs);
    white-space:nowrap;
  }
  .field-label-row { min-height:20px; display:flex; align-items:center; justify-content:space-between; gap:8px; }
  .effect-badge {
    display:inline-flex;
    align-items:center;
    min-height:20px;
    padding:1px 8px;
    border-radius:999px;
    background:var(--warn-soft);
    color:var(--warn);
    font-size:11px;
    font-weight:600;
  }
  .settings-actions { justify-content:flex-end; padding-top:2px; }
  .data-directory-section { display:grid; gap:14px; }
  .data-directory-section legend { margin-bottom:0; }
  .data-directory-section .settings-section-description { margin-bottom:2px; }
  .path-value {
    display:block;
    padding:9px 11px;
    border:1px solid var(--line);
    border-radius:var(--r-control);
    background:var(--surface-2);
    overflow-wrap:anywhere;
    font-family:var(--mono);
    font-size:var(--fs-xs);
  }
  .checkbox-row { display:flex; align-items:flex-start; gap:8px; color:var(--ink); font-size:var(--fs-sm); }
  .checkbox-row input { margin-top:3px; flex:0 0 auto; accent-color:var(--accent); }

  /* local material intake (mapped to shared tokens) */
  .material-import { position:relative; overflow:hidden; margin-top:18px; border-color:var(--line); background:var(--surface); }
  .material-import-head { display:flex; align-items:flex-start; justify-content:space-between; gap:24px; }
  .material-import-head h2 { margin:2px 0 3px; font-size:var(--fs-lg); }
  .material-import-head p { margin:0; color:var(--ink-2); font-size:var(--fs-sm); }
  .material-kicker { color:var(--ink-2); font-size:var(--fs-xs); font-weight:600; }
  .material-flow { display:flex; flex:none; gap:6px; margin:1px 0 0; padding:0; list-style:none; }
  .material-flow li {
    display:flex;
    align-items:center;
    gap:5px;
    padding:3px 8px;
    border:1px solid var(--line);
    border-radius:999px;
    background:var(--surface-2);
    color:var(--ink-2);
    font-size:11px;
    white-space:nowrap;
  }
  .material-flow span {
    display:grid;
    place-items:center;
    width:15px;
    height:15px;
    border-radius:50%;
    background:var(--accent-soft);
    color:var(--accent);
    font-size:10px;
    font-weight:600;
  }
  .material-import-form { margin-top:16px; padding-top:15px; border-top:1px solid var(--line); }
  .material-file-input {
    width:100%;
    padding:9px;
    border:1px dashed var(--line-strong);
    border-radius:var(--r-control);
    background:var(--surface);
    color:var(--ink-2);
    font:var(--fs-sm) inherit;
    cursor:pointer;
  }
  .material-file-input::file-selector-button {
    margin-right:11px;
    padding:6px 11px;
    border:1px solid var(--line-strong);
    border-radius:var(--r-control);
    background:var(--surface-2);
    color:var(--ink);
    font:600 var(--fs-xs) inherit;
    cursor:pointer;
  }
  .material-file-input:focus { outline:none; border-color:var(--accent); box-shadow:0 0 0 3px var(--accent-soft); }
  .material-import-actions { display:flex; align-items:center; justify-content:space-between; gap:16px; }
  .material-import-actions small { display:block; margin-top:1px; color:var(--ink-2); font-size:11px; }

  /* two-pane lists & collections */
  .split { display:grid; grid-template-columns:240px 1fr; gap:20px; align-items:start; }
  .listcol .item { display:block; padding:10px 12px; border:1px solid var(--line); border-radius:var(--r-box); margin-bottom:8px; background:var(--surface); }
  .listcol .item.active { border-color:var(--accent); box-shadow:0 0 0 2px var(--accent-soft); }
  .listcol .item .name { font-weight:600; font-size:var(--fs-md); color:var(--ink); }
  .listcol .item .sub { font-size:var(--fs-xs); color:var(--ink-2); }
  .collection-heading { display:flex; align-items:center; justify-content:space-between; gap:12px; margin-bottom:18px; }
  .collection-heading h1 { margin:0; }
  .collection-list { list-style:none; padding:0; margin:0; border-top:1px solid var(--line); }
  .collection-list li {
    display:flex;
    align-items:center;
    justify-content:space-between;
    flex-wrap:wrap;
    gap:8px 24px;
    padding:14px 0;
    border-bottom:1px solid var(--line);
    overflow-wrap:anywhere;
  }
  .collection-list li > div { flex:1 1 180px; min-width:0; }
  .collection-list li > div a { font-weight:600; }
  .collection-meta, .collection-next { display:block; color:var(--ink-2); font-size:var(--fs-sm); }
  .collection-next { max-width:min(100%,36ch); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .work-list-heading .btn, .work-list-action { display:inline-flex; align-items:center; min-height:36px; }
  .work-list-section { margin:24px 0; }
  .work-list-section h2 { display:flex; align-items:baseline; gap:8px; margin:0 0 6px; }
  .work-list-section h2 span { color:var(--ink-2); font-size:var(--fs-sm); font-weight:400; font-variant-numeric:tabular-nums; }
  .work-list { list-style:none; padding:0; margin:0; border-top:1px solid var(--line); }
  .work-list li {
    display:grid;
    grid-template-columns:minmax(0, 1fr) auto;
    align-items:center;
    gap:6px 20px;
    padding:12px 0;
    border-bottom:1px solid var(--line);
    overflow-wrap:anywhere;
  }
  .work-list-main { display:block; min-width:0; min-height:44px; color:var(--ink); }
  .work-list-main:hover { text-decoration:none; }
  .work-list-main:hover .work-list-name { text-decoration:underline; }
  .work-list-title { display:flex; align-items:center; gap:8px; }
  .work-list-name { font-size:var(--fs-lg); font-weight:600; }
  .work-list .work-action-state { margin:0; padding:2px 8px; }
  .work-list .collection-meta { margin-top:4px; }
  .work-list-note {
    display:-webkit-box;
    -webkit-box-orient:vertical;
    -webkit-line-clamp:2;
    overflow:hidden;
    margin:4px 0 0;
    line-height:1.5;
    font-size:var(--fs-md);
  }
  .work-list-action { justify-self:end; font-size:var(--fs-md); white-space:nowrap; }

  /* work context (mapped to shared tokens) */
  .work-editor { position:relative; }
  .work-kicker { margin:0 0 8px; color:var(--ink-2); font-size:var(--fs-xs); font-weight:600; }
  .work-head { display:flex; align-items:flex-start; justify-content:space-between; gap:16px; margin-bottom:14px; }
  .work-head h2 { margin:0; font-size:var(--fs-lg); }
  .work-metrics { display:grid; grid-template-columns:repeat(4, minmax(0,1fr)); gap:8px; margin:14px 0 18px; }
  .work-metric { padding:9px 10px; border:1px solid var(--line); border-radius:var(--r-control); background:var(--surface-2); }
  .work-metric strong { display:block; font-size:18px; font-weight:600; line-height:1.2; font-variant-numeric:tabular-nums; }
  .work-metric span { color:var(--ink-2); font-size:var(--fs-xs); }
  .work-ref-group { margin-top:12px; }
  .work-ref-group > strong { display:block; margin-bottom:5px; font-size:var(--fs-xs); color:var(--ink); }
  .work-ref-group a {
    display:inline-block;
    margin:0 6px 6px 0;
    padding:3px 8px;
    border:1px solid var(--line);
    border-radius:var(--r-control);
    background:var(--surface);
    font:var(--fs-xs) var(--mono);
  }
  .work-current { color:var(--ok); font-weight:600; font-size:var(--fs-xs); }
  .work-continuation { border-color:var(--line); background:var(--surface); }
  .work-continuation-head { display:flex; align-items:flex-start; justify-content:space-between; gap:18px; }
  .work-continuation-head h2 { margin:0; font-size:var(--fs-lg); }
  .work-next-action { margin:8px 0 0; max-width:720px; font-size:15px; font-weight:600; color:var(--ink); }
  .work-action-state {
    flex:none;
    padding:3px 9px;
    border-radius:999px;
    background:var(--sidebar);
    color:var(--ink-2);
    font-size:var(--fs-xs);
    font-weight:600;
  }
  .work-action-state.running, .work-action-state.queued { background:var(--info-soft); color:var(--info); }
  .work-action-state.awaiting_approval, .work-action-state.awaiting_acceptance, .work-action-state.pending { background:var(--warn-soft); color:var(--warn); }
  .work-action-state.succeeded, .work-action-state.accepted { background:var(--ok-soft); color:var(--ok); }
  .work-action-state.rejected, .work-action-state.blocked { background:var(--danger-soft); color:var(--danger); }
  .work-control-row { display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-top:16px; }
  .work-control-row form { margin:0; }
  .work-auto-form { margin-left:auto !important; display:flex; align-items:center; gap:9px; padding-left:14px; border-left:1px solid var(--line); }
  .work-auto-form label { display:flex; align-items:center; gap:7px; font-size:var(--fs-sm); font-weight:600; }
  .work-auto-form input { width:auto; accent-color:var(--accent); }
  .work-action-timeline { margin-top:20px; padding-top:16px; border-top:1px solid var(--line); }
  .work-action-row { position:relative; display:grid; grid-template-columns:14px 1fr; gap:10px; padding:0 0 16px; }
  .work-action-row:not(:last-child)::before { content:""; position:absolute; left:6px; top:14px; bottom:0; width:1px; background:var(--line-strong); }
  .work-action-pin {
    position:relative;
    z-index:1;
    width:13px;
    height:13px;
    margin-top:3px;
    border:3px solid var(--surface);
    border-radius:50%;
    background:var(--ink-2);
    box-shadow:0 0 0 1px var(--ink-2);
  }
  .work-action-pin.succeeded { background:var(--ok); box-shadow:0 0 0 1px var(--ok); }
  .work-action-pin.blocked { background:var(--danger); box-shadow:0 0 0 1px var(--danger); }
  .work-action-pin.running, .work-action-pin.queued { background:var(--info); box-shadow:0 0 0 1px var(--info); }
  .work-action-pin.awaiting_acceptance { background:var(--warn); box-shadow:0 0 0 1px var(--warn); }
  .work-action-title { display:flex; flex-wrap:wrap; justify-content:space-between; gap:8px; }
  .work-action-title span { color:var(--ink-2); font:var(--fs-xs) var(--mono); }
  .work-action-row p { margin:5px 0 0; color:var(--ink-2); font-size:var(--fs-sm); }
  .work-action-row .work-action-error { color:var(--danger); }
  .work-run-links a { display:inline-block; margin:5px 6px 0 0; color:var(--ink-2); font:var(--fs-xs) var(--mono); }
  .work-acceptance { margin:18px 0 14px; padding:18px; border:1px solid #e6c68a; border-radius:var(--r-box); background:#fffcf4; }
  .work-acceptance.accepted { border-color:#a8dbb9; background:#f7fcf9; }
  .work-acceptance.rejected { border-color:#f0b5b0; background:#fff9f8; }
  .work-acceptance-head { display:flex; align-items:flex-start; justify-content:space-between; gap:16px; }
  .work-acceptance-head h3 { margin:0; font-size:var(--fs-lg); }
  .work-report-meta { display:flex; flex-wrap:wrap; gap:10px 24px; margin:14px 0; }
  .work-report-meta div { min-width:180px; }
  .work-report-meta dt { color:var(--ink-2); font-size:11px; }
  .work-report-meta dd { margin:3px 0 0; font-size:var(--fs-xs); overflow-wrap:anywhere; }
  .work-report-result { padding:12px 14px; border-left:3px solid var(--accent); background:var(--surface); }
  .work-report-result p { margin:6px 0 0; white-space:pre-wrap; }
  .work-report-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:18px; margin-top:14px; }
  .work-report-grid ul { margin:7px 0 0; padding-left:20px; }
  .work-report-grid li { margin:5px 0; overflow-wrap:anywhere; }
  .work-check { display:inline-block; min-width:42px; margin-right:5px; padding:1px 6px; border-radius:var(--r-control); font-size:11px; font-weight:600; text-align:center; }
  .work-check.passed { background:var(--ok-soft); color:var(--ok); }
  .work-check.failed { background:var(--danger-soft); color:var(--danger); }
  .work-check.not_run { background:var(--sidebar); color:var(--ink-2); }
  .work-acceptance-note { color:var(--warn); font-weight:600; }
  .work-acceptance-actions { display:grid; grid-template-columns:auto minmax(280px,1fr); align-items:start; gap:18px; margin-top:16px; }
  .work-reject-form { display:grid; gap:7px; }
  .work-reject-form textarea { min-height:82px; }
  .work-reject-form button { justify-self:start; }
  .work-decision { margin-top:14px; color:var(--ink-2); font-size:var(--fs-sm); }
  .work-decision p { color:var(--danger); }

  /* badges, notices, empty states */
  .badge { display:inline-flex; align-items:center; font-size:var(--fs-xs); font-weight:600; padding:2px 8px; border-radius:999px; }
  .badge.knowledge, .badge.ok { background:var(--ok-soft); color:var(--ok); }
  .badge.general, .badge.degraded { background:var(--warn-soft); color:var(--warn); }
  .badge.down { background:var(--danger-soft); color:var(--danger); }
  .empty { color:var(--ink-2); padding:22px; text-align:center; }
  .empty-state { background:var(--surface); border:1px solid var(--line); border-radius:var(--r-box); padding:32px 24px; text-align:center; }
  .empty-state h2 { margin:0 0 6px; font-size:var(--fs-lg); }
  .empty-state p { margin:0 auto 16px; max-width:46ch; color:var(--ink-2); font-size:var(--fs-md); }
  .empty-state .btn { display:inline-flex; align-items:center; }
  .governance-versions { margin:0 0 14px; }
  .governance-versions summary { cursor:pointer; }
  .governance-versions p { margin:8px 0 0; }
  .flash { background:var(--ok-soft); color:var(--ok); border:1px solid #b8dec8; border-radius:var(--r-control); padding:9px 13px; margin-bottom:16px; font-size:var(--fs-md); }
  .health-alert { background:var(--danger-soft); color:var(--danger); border:1px solid #f5c2be; border-radius:var(--r-control); padding:9px 13px; margin-bottom:16px; font-size:var(--fs-md); }
  .health-alert a { color:var(--danger); font-weight:600; text-decoration:underline; }

  /* toggle switch */
  .switch { position:relative; display:inline-block; width:40px; height:22px; }
  .switch input { opacity:0; width:0; height:0; }
  .switch .slider { position:absolute; cursor:pointer; inset:0; background:var(--line-strong); border-radius:22px; transition:.15s; }
  .switch .slider:before { content:""; position:absolute; height:16px; width:16px; left:3px; top:3px; background:#fff; border-radius:50%; transition:.15s; }
  .switch input:checked + .slider { background:var(--accent); }
  .switch input:checked + .slider:before { transform:translateX(18px); }
  .toggle-row { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:8px 0; }
  .task-switch-row { min-height:44px; cursor:pointer; }
  .task-switch-row .hint { display:block; }
  .task-switch-row .switch { flex-shrink:0; }
  .task-switch-row input:focus-visible + .slider { outline:2px solid var(--accent); outline-offset:3px; }

  /* mobile & narrow viewports */
  @media (max-width:900px) {
    body { display:block; overflow-x:hidden; }
    nav.rail { position:static; width:100%; min-width:0; height:auto; overflow-y:visible; border-right:0; border-bottom:1px solid var(--line); }
    html.js .mobile-bar {
      position:sticky;
      top:0;
      z-index:60;
      height:56px;
      min-height:56px;
      display:flex;
      align-items:center;
      justify-content:space-between;
      gap:16px;
      padding:8px 16px;
      background:var(--surface);
      color:var(--ink);
      border-bottom:1px solid var(--line);
    }
    .mobile-brand { display:flex; align-items:center; gap:8px; color:var(--ink); font-weight:600; }
    .mobile-nav-toggle {
      min-height:40px;
      padding:7px 12px;
      border:1px solid var(--line-strong);
      background:var(--surface);
      color:var(--ink);
    }
    .mobile-nav-toggle:hover { background:var(--surface-2); }
    html.js nav.rail {
      position:fixed;
      inset:0 auto 0 0;
      z-index:80;
      width:min(264px, 84vw);
      min-width:0;
      height:100vh;
      height:100dvh;
      min-height:100dvh;
      border-right:1px solid var(--line);
      border-bottom:0;
      transform:translateX(-100%);
      transition:transform .2s ease-out;
      overflow-y:auto;
      overscroll-behavior:contain;
    }
    html.js body.nav-open nav.rail { transform:translateX(0); box-shadow:var(--shadow-overlay); }
    html.js .nav-close {
      min-height:40px;
      display:block;
      margin:0 10px 12px;
      border:1px solid var(--line-strong);
      background:var(--surface);
      color:var(--ink);
    }
    html.js .nav-close:hover { background:var(--surface-2); }
    html.js .nav-scrim {
      position:fixed;
      inset:0;
      z-index:70;
      width:100%;
      height:100%;
      padding:0;
      border:0;
      border-radius:0;
      background:rgba(31,35,40,.32);
    }
    html.js .nav-scrim:not([hidden]) { display:block; }
    body.nav-open { overflow:hidden; }
    .content { width:100%; }
    main { width:100%; max-width:960px; padding:24px 20px 56px; }
  }
  @media (max-width:720px) {
    main { padding:20px 16px 48px; }
    .split, .grid2 { grid-template-columns:minmax(0,1fr); gap:16px; }
    .split > * { min-width:0; }
    .split .listcol { display:flex; gap:8px; overflow-x:auto; padding:3px 2px; }
    .listcol .item { flex:0 0 auto; max-width:80%; margin:0; overflow-wrap:anywhere; }
    .actions, .row { flex-wrap:wrap; }
    .actions > *, .row > * { min-width:0; max-width:100%; }
    .ui-page-header { flex-direction:column; align-items:stretch; }
    .ui-page-header-actions { flex-wrap:wrap; }
    .work-list li { column-gap:10px; }
    .work-list-title { align-items:baseline; flex-wrap:wrap; gap:4px 7px; }
    input:not([type=checkbox]):not([type=radio]):not([type=file]):not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset]),
    select,
    textarea,
    button,
    .btn,
    .ui-btn { min-height:44px; }
    .settings-section { padding:16px; }
    .settings-actions { display:grid; grid-template-columns:1fr 1fr; }
    .integration-row { grid-template-columns:1fr; gap:12px; }
    .integration-actions { justify-content:flex-start; }
    .connection-pill { min-width:0; width:100%; }
    .work-metrics { grid-template-columns:1fr 1fr; }
    .work-head { display:block; }
    .work-continuation-head { display:block; }
    .work-action-state { display:inline-block; margin-top:10px; }
    .work-auto-form { width:100%; margin-left:0 !important; padding:12px 0 0; border-left:0; border-top:1px solid var(--line); }
    .work-report-grid, .work-acceptance-actions { grid-template-columns:1fr; }
    .material-import-head { display:block; }
    .material-flow { margin-top:12px; flex-wrap:wrap; }
    .material-import-actions { align-items:stretch; flex-direction:column; }
    .material-import-actions button { width:100%; }
  }
  @media (prefers-reduced-motion:reduce) {
    html.js nav.rail,
    .switch .slider,
    .switch .slider:before { transition:none; }
  }
`;
