/**
 * Agent workbench (three-pane editor, overview, live activity, skill selector,
 * and local-execution confirmation) styles mapped strictly to shared design tokens.
 */
export const AGENTS_CSS = `
  main.agent-page {
    max-width:none;
    margin:0;
    padding:0;
    display:flex;
    flex-direction:column;
    height:100vh;
    height:100dvh;
    overflow:hidden;
  }
  main.agent-page > .ui-section-tabs {
    flex:none;
    margin:0;
    padding:0 20px;
    background:var(--surface);
    border-bottom:1px solid var(--line);
  }
  main.agent-page > .crumbs { display:none; }
  main.agent-page > #runtime-health-alert {
    position:fixed;
    z-index:80;
    top:12px;
    left:50%;
    transform:translateX(-50%);
    margin:0;
  }

  .agent-workbench {
    --agent-list-width:244px;
    --agent-inspector-width:324px;
    display:grid;
    grid-template-columns:var(--agent-list-width) minmax(420px, 1fr) var(--agent-inspector-width);
    flex:1;
    min-height:0;
    height:auto;
    overflow:hidden;
    background:var(--bg);
    color:var(--ink);
  }
  .agent-workbench.is-create { grid-template-columns:var(--agent-list-width) minmax(520px, 1fr); }
  .agent-workbench.is-overview { grid-template-columns:var(--agent-list-width) minmax(0,1fr); }

  /* agent overview */
  .overview-inner { max-width:960px; margin:0; padding:28px 32px 64px; overflow-wrap:anywhere; }
  .overview-header { display:flex; align-items:center; justify-content:space-between; gap:12px; }
  .overview-header h1 { color:var(--ink); font-size:var(--fs-2xl); line-height:1.25; margin:0; }
  .overview-version, .overview-muted { color:var(--ink-2); font-size:var(--fs-md); }
  .overview-version { margin:4px 0 0; }
  .overview-header .overview-edit {
    display:inline-flex;
    align-items:center;
    justify-content:center;
    flex:none;
    min-height:36px;
    padding:7px 14px;
    font-size:var(--fs-md);
    white-space:nowrap;
  }
  .overview-back { display:none; }
  .agent-overview h2 { margin:0 0 8px; font-size:var(--fs-lg); }
  .overview-responsibility { padding:20px 0; }
  .overview-responsibility p, .overview-facts p { margin:0 0 6px; }
  .overview-instruction { white-space:pre-wrap; line-height:1.65; }
  .overview-responsibility:has(details[open]) .overview-preview { display:none; }
  .agent-overview summary, .overview-activity > summary { cursor:pointer; padding:6px 0; }
  .overview-facts {
    display:grid;
    grid-template-columns:1fr 1fr;
    gap:24px;
    padding:20px 0;
    border-top:1px solid var(--line);
  }
  .overview-facts > section { min-width:0; }
  .overview-facts .agent-count { margin-left:4px; }
  .overview-space-list { list-style:none; margin:0; padding:0; }
  .overview-space-list li { display:flex; flex-wrap:wrap; align-items:baseline; gap:2px 8px; margin:5px 0; }
  .overview-space-list span { color:var(--ink-2); font-size:var(--fs-xs); }
  .overview-state { display:flex; align-items:baseline; gap:7px; }
  .overview-state::before { content:""; flex:0 0 8px; height:8px; border-radius:50%; background:var(--ink-2); }
  .overview-state.ready::before { background:var(--ok); }
  .overview-state.issue::before { background:var(--danger); }
  .overview-actions { display:flex; align-items:center; flex-wrap:wrap; gap:8px 16px; font-size:var(--fs-md); }
  .overview-actions:not(:empty) { margin-top:10px; }
  .overview-actions form { margin:0; }
  .overview-inner .agent-runs-heading h2 { font-size:var(--fs-lg); }
  .overview-activity { margin-top:20px; border-top:1px solid var(--line); padding-top:8px; }
  .overview-activity > summary { font-size:var(--fs-md); color:var(--ink-2); font-weight:600; }
  .overview-inner #agent-activity { margin:8px 0; }

  .agent-visually-hidden {
    position:absolute;
    width:1px;
    height:1px;
    padding:0;
    margin:-1px;
    overflow:hidden;
    clip:rect(0, 0, 0, 0);
    white-space:nowrap;
    border:0;
  }

  /* panes */
  .agent-pane { min-width:0; height:100%; overflow:auto; background:var(--surface); }
  .agent-list-pane, .agent-inspector-pane { background:var(--surface-2); }
  .agent-list-pane { position:relative; border-right:1px solid var(--line); }
  .agent-editor-pane { position:relative; background:var(--surface); }
  .agent-inspector-pane { position:relative; border-left:1px solid var(--line); }
  .agent-pane-header {
    position:sticky;
    top:0;
    z-index:10;
    display:flex;
    align-items:center;
    justify-content:space-between;
    min-height:54px;
    padding:0 18px;
    border-bottom:1px solid var(--line);
    background:rgba(255,255,255,.95);
    backdrop-filter:blur(10px);
  }
  .agent-list-pane .agent-pane-header,
  .agent-inspector-pane .agent-pane-header { background:rgba(250,250,248,.96); }
  .agent-pane-title { margin:0; font-size:var(--fs-md); line-height:1.25; font-weight:600; }
  .agent-count { color:var(--ink-2); font-size:var(--fs-xs); font-variant-numeric:tabular-nums; }
  .agent-icon-button {
    display:inline-flex;
    align-items:center;
    justify-content:center;
    width:30px;
    height:30px;
    min-height:30px;
    padding:0;
    border:1px solid var(--line-strong);
    border-radius:var(--r-control);
    background:var(--surface);
    color:var(--ink);
    font-size:18px;
    line-height:1;
  }
  .agent-icon-button:hover { background:var(--sidebar); text-decoration:none; }
  .agent-list { padding:8px; }
  .agent-list-item {
    display:block;
    margin:2px 0;
    padding:10px 10px;
    border:1px solid transparent;
    border-radius:var(--r-control);
    color:inherit;
  }
  .agent-list-item:hover { background:rgba(31,35,40,.04); text-decoration:none; }
  .agent-list-item.active {
    border-color:var(--line);
    background:var(--surface);
    box-shadow:inset 3px 0 0 var(--accent);
  }
  .agent-list-name-row { display:flex; align-items:center; gap:7px; min-width:0; }
  .agent-list-name {
    overflow:hidden;
    flex:1;
    color:var(--ink);
    font-size:var(--fs-sm);
    font-weight:600;
    text-overflow:ellipsis;
    white-space:nowrap;
  }
  .agent-status-mark { width:7px; height:7px; flex:0 0 auto; border-radius:50%; background:var(--line-strong); }
  .agent-status-mark.ready { background:var(--ok); }
  .agent-status-mark.caution, .agent-status-mark.queued { background:var(--warn); }
  .agent-status-mark.running { background:var(--info); box-shadow:0 0 0 3px var(--info-soft); }
  .agent-list-meta {
    display:flex;
    gap:5px;
    margin:4px 0 0 14px;
    overflow:hidden;
    color:var(--ink-2);
    font-size:var(--fs-xs);
    white-space:nowrap;
  }
  .agent-list-meta span { overflow:hidden; text-overflow:ellipsis; }
  .agent-list-item[data-agent-active="true"] [data-agent-status] { flex:0 0 auto; }
  .agent-list-meta span + span::before { content:"·"; margin-right:5px; color:var(--line-strong); }
  .agent-empty-list { padding:28px 18px; color:var(--ink-2); font-size:var(--fs-sm); text-align:center; }
  .agent-resizer { position:absolute; z-index:30; top:0; bottom:0; width:7px; cursor:col-resize; }
  .agent-resizer::after { position:absolute; top:0; bottom:0; left:3px; width:1px; background:transparent; content:""; }
  .agent-resizer:hover::after, .agent-resizer.dragging::after { background:var(--line-strong); }
  .agent-resizer-list { right:0; }
  .agent-resizer-inspector { left:0; }

  /* editor header & buttons */
  .agent-editor-header { padding:0 24px; }
  .agent-edit-bar { flex-wrap:wrap; gap:8px 14px; padding-block:10px; }
  .agent-edit-bar .agent-editor-heading, .agent-edit-bar .agent-editor-actions { flex-wrap:wrap; }
  .agent-edit-bar .agent-editor-actions { margin-left:auto; }
  .agent-editor-heading { display:flex; min-width:0; align-items:center; gap:10px; }
  .agent-mobile-back { display:none; color:var(--ink-2); font-size:var(--fs-sm); }
  .agent-title-text {
    max-width:min(440px, 42vw);
    overflow:hidden;
    font-size:var(--fs-md);
    font-weight:600;
    text-overflow:ellipsis;
    white-space:nowrap;
  }
  .agent-create-name-wrap, .agent-edit-name-wrap { min-width:0; width:min(420px, 44vw); }
  .agent-create-name, .agent-edit-name {
    width:100%;
    min-height:34px;
    border:1px solid transparent;
    border-radius:var(--r-control);
    padding:6px 9px;
    background:transparent;
    color:var(--ink);
    font-size:var(--fs-md);
    font-weight:600;
  }
  .agent-create-name:hover, .agent-edit-name:hover { border-color:var(--line); background:var(--surface-2); }
  .agent-create-name:focus, .agent-edit-name:focus {
    border-color:var(--accent);
    outline:0;
    background:var(--surface);
    box-shadow:0 0 0 3px var(--accent-soft);
  }
  .agent-create-name[aria-invalid="true"], .agent-edit-name[aria-invalid="true"] { border-color:var(--danger); }
  .agent-create-name-wrap .agent-field-error, .agent-edit-name-wrap .agent-field-error { margin:3px 9px 6px; }
  .agent-save-state {
    display:none;
    padding:2px 8px;
    border-radius:999px;
    background:var(--warn-soft);
    color:var(--warn);
    font-size:var(--fs-xs);
    font-weight:600;
  }
  .agent-save-state.visible { display:inline-block; }
  .agent-editor-actions { display:flex; align-items:center; gap:8px; }
  .agent-inspector-toggle { display:none; }
  .agent-primary, .agent-secondary, .agent-danger {
    min-height:34px;
    border-radius:var(--r-control);
    padding:6px 13px;
    font-size:var(--fs-sm);
    font-weight:600;
  }
  .agent-primary { background:var(--accent); color:#fff; border:1px solid transparent; }
  .agent-primary:hover { background:var(--accent-hover); filter:none; text-decoration:none; }
  .agent-secondary { border:1px solid var(--line-strong); background:var(--surface); color:var(--ink); }
  .agent-secondary:hover { background:var(--surface-2); filter:none; text-decoration:none; }
  .agent-danger { border:1px solid #f0b5b0; background:var(--surface); color:var(--danger); }
  .agent-danger:hover { background:var(--danger-soft); filter:none; }

  /* editor body */
  .agent-editor-scroll { max-width:820px; margin:0; padding:28px 36px 96px; }
  .agent-editor-context { max-width:920px; padding-top:26px; }
  .agent-context-section { padding-bottom:24px; }
  .agent-context-heading {
    display:flex;
    align-items:baseline;
    justify-content:space-between;
    gap:18px;
    margin-bottom:8px;
  }
  .agent-context-label { color:var(--ink); font-size:var(--fs-sm); font-weight:600; }
  .agent-context-form .agent-edit-name-wrap { display:grid; gap:6px; width:100%; margin-bottom:20px; }
  .agent-context-form .agent-edit-name { border:1px solid var(--line-strong); background:var(--surface); }
  .agent-context-heading .agent-field-hint { margin:0; }
  .agent-context-section .agent-field-control textarea { min-height:150px; }
  .is-create .agent-editor-scroll { max-width:960px; padding-top:24px; }
  .agent-create-intro { display:flex; align-items:flex-start; justify-content:space-between; gap:22px; }
  .agent-create-readiness {
    display:inline-flex;
    flex:0 0 auto;
    align-items:center;
    gap:7px;
    margin-top:2px;
    padding:4px 10px;
    border-radius:999px;
    background:var(--ok-soft);
    color:var(--ok);
    font-size:var(--fs-xs);
    font-weight:600;
  }
  .agent-create-readiness.unavailable { background:var(--warn-soft); color:var(--warn); }
  .agent-create-form { display:block; }
  .agent-create-instruction { margin-bottom:20px; }
  .agent-create-instruction .agent-field-control textarea { min-height:132px; }
  .agent-create-core-grid { display:grid; grid-template-columns:minmax(0, 1fr) minmax(0, 1fr); gap:16px 20px; }
  .agent-create-field { display:block; margin:0; }
  .agent-create-field .agent-field-label {
    display:flex;
    align-items:baseline;
    justify-content:space-between;
    gap:12px;
    margin:0 0 6px;
    padding:0;
  }
  .agent-create-field .agent-field-label small { display:inline; margin:0; text-align:right; }
  .agent-task-execution {
    margin-top:22px;
    overflow:hidden;
    border:1px solid var(--line);
    border-radius:var(--r-box);
    background:var(--surface-2);
  }
  .agent-task-execution summary {
    display:flex;
    align-items:center;
    justify-content:space-between;
    gap:18px;
    padding:12px 16px;
    cursor:pointer;
    color:var(--ink);
    font-size:var(--fs-sm);
    font-weight:600;
    list-style:none;
  }
  .agent-task-execution summary::-webkit-details-marker { display:none; }
  .agent-task-execution summary::after { content:"+"; color:var(--ink-2); font-size:18px; font-weight:400; }
  .agent-task-execution[open] summary::after { content:"−"; }
  .agent-task-summary-copy { display:flex; align-items:baseline; gap:9px; flex-wrap:wrap; }
  .agent-task-summary-copy small { color:var(--ink-2); font-size:var(--fs-xs); font-weight:400; }
  .agent-task-fields {
    display:grid;
    grid-template-columns:minmax(0, 1fr) minmax(0, 1fr);
    gap:16px 20px;
    padding:16px 16px 18px;
    border-top:1px solid var(--line);
    background:var(--surface);
  }
  .agent-task-fields .agent-create-field:last-child { grid-column:1 / -1; }
  .agent-form-intro { margin-bottom:24px; }
  .agent-form-intro h1 { margin:0; font-size:var(--fs-2xl); line-height:1.25; font-weight:600; }
  .agent-form-intro p { max-width:620px; margin:6px 0 0; color:var(--ink-2); font-size:var(--fs-sm); }
  .agent-form-section { padding:22px 0 24px; border-top:1px solid var(--line); }
  .agent-form-section:first-of-type { border-top:0; padding-top:0; }
  .agent-section-heading { margin:0 0 14px; font-size:var(--fs-sm); font-weight:600; color:var(--ink-2); }
  .agent-field { display:grid; grid-template-columns:164px minmax(0, 1fr); gap:24px; align-items:start; margin-bottom:16px; }
  .agent-field:last-child { margin-bottom:0; }
  .agent-field-label { padding-top:7px; color:var(--ink); font-size:var(--fs-sm); font-weight:600; }
  .agent-field-label small { display:block; margin-top:3px; color:var(--ink-2); font-size:var(--fs-xs); font-weight:400; line-height:1.35; }
  .agent-field-control input,
  .agent-field-control select,
  .agent-field-control textarea {
    width:100%;
    border:1px solid var(--line-strong);
    border-radius:var(--r-control);
    background:var(--surface);
    color:var(--ink);
    font-size:var(--fs-md);
  }
  .agent-field-control input, .agent-field-control select { min-height:36px; padding:7px 10px; }
  .agent-field-control textarea { min-height:200px; padding:12px; resize:vertical; line-height:1.65; }
  .agent-field-control input:focus,
  .agent-field-control select:focus,
  .agent-field-control textarea:focus {
    border-color:var(--accent);
    outline:0;
    box-shadow:0 0 0 3px var(--accent-soft);
  }
  .agent-field-control [aria-invalid="true"] { border-color:var(--danger); }
  .agent-field-hint { margin:5px 1px 0; color:var(--ink-2); font-size:var(--fs-xs); }
  .agent-field-error { margin:5px 1px 0; color:var(--danger); font-size:var(--fs-xs); font-weight:600; }
  .agent-form-alert {
    margin:0 0 18px;
    padding:10px 12px;
    border:1px solid #f5c2be;
    border-radius:var(--r-control);
    background:var(--danger-soft);
    color:var(--danger);
    font-size:var(--fs-sm);
  }
  .agent-flash {
    margin:0 0 18px;
    padding:10px 12px;
    border:1px solid #b8dec8;
    border-radius:var(--r-control);
    background:var(--ok-soft);
    color:var(--ok);
    font-size:var(--fs-sm);
  }
  .agent-empty-editor {
    display:flex;
    height:100%;
    min-height:420px;
    align-items:center;
    justify-content:center;
    padding:36px;
    text-align:center;
  }
  .agent-empty-editor h1 { margin:0 0 8px; font-size:var(--fs-xl); }
  .agent-empty-editor p { margin:0 0 18px; color:var(--ink-2); font-size:var(--fs-sm); }

  /* inspector */
  .agent-inspector-content { padding:6px 18px 34px; }
  .agent-inspector-section { padding:18px 0; border-bottom:1px solid var(--line); }
  .agent-inspector-section:last-child { border-bottom:0; }
  #agent-provider-status { scroll-margin-block-start:66px; }
  .agent-inspector-label {
    display:flex;
    align-items:center;
    justify-content:space-between;
    margin:0 0 10px;
    color:var(--ink-2);
    font-size:var(--fs-xs);
    font-weight:600;
  }
  .agent-provider-state { display:flex; align-items:flex-start; gap:10px; }
  .agent-provider-state .agent-status-mark { margin-top:6px; }
  .agent-provider-name { font-size:var(--fs-sm); font-weight:600; }
  .agent-provider-detail { margin-top:2px; color:var(--ink-2); font-size:var(--fs-xs); overflow-wrap:anywhere; }
  .agent-provider-recovery {
    margin-top:12px;
    border:1px solid #e6c68a;
    border-radius:var(--r-box);
    padding:12px;
    background:var(--warn-soft);
  }
  .agent-provider-recovery-title { color:var(--warn); font-size:var(--fs-xs); font-weight:600; }
  .agent-provider-recovery-copy { margin:5px 0 0; color:var(--ink); font-size:var(--fs-xs); line-height:1.55; }
  .agent-provider-command {
    display:block;
    margin-top:9px;
    border:1px solid var(--line);
    border-radius:var(--r-control);
    padding:7px 8px;
    background:var(--surface);
    color:var(--ink);
    font-family:var(--mono);
    font-size:11px;
    overflow-wrap:anywhere;
  }
  .agent-provider-recovery-actions { display:flex; align-items:center; flex-wrap:wrap; gap:9px; margin-top:10px; }
  .agent-provider-recovery-actions form { margin:0; }
  .agent-provider-recovery-link { color:var(--warn); font-size:var(--fs-xs); font-weight:600; }
  .agent-property-field { display:grid; gap:6px; margin:0 0 14px; }
  .agent-property-field:last-child { margin-bottom:0; }
  .agent-property-label {
    display:flex;
    align-items:baseline;
    justify-content:space-between;
    gap:8px;
    color:var(--ink);
    font-size:var(--fs-xs);
    font-weight:600;
  }
  .agent-property-hint { color:var(--ink-2); font-size:11px; font-weight:400; }
  .agent-property-control input,
  .agent-property-control select {
    width:100%;
    min-height:34px;
    border:1px solid var(--line-strong);
    border-radius:var(--r-control);
    padding:6px 9px;
    background:var(--surface);
    color:var(--ink);
    font-size:var(--fs-sm);
  }
  .agent-property-control input:focus,
  .agent-property-control select:focus {
    border-color:var(--accent);
    outline:0;
    box-shadow:0 0 0 3px var(--accent-soft);
  }
  .agent-property-control [aria-invalid="true"] { border-color:var(--danger); }
  .agent-property-control .agent-field-error { margin-top:5px; font-size:var(--fs-xs); }
  .agent-binding { display:block; margin:0 -8px 3px; padding:8px; border-radius:var(--r-control); color:inherit; }
  .agent-binding:hover { background:rgba(31,35,40,.04); text-decoration:none; }
  .agent-binding-title { color:var(--ink); font-size:var(--fs-sm); font-weight:600; }
  .agent-binding-meta { margin-top:2px; color:var(--ink-2); font-size:var(--fs-xs); line-height:1.4; overflow-wrap:anywhere; }

  /* recent runs & activity */
  .agent-recent-runs { padding-top:20px; border-top:1px solid var(--line); }
  .agent-runs-heading { display:flex; align-items:center; justify-content:space-between; margin-bottom:10px; }
  .agent-runs-heading h2 { display:flex; align-items:baseline; gap:7px; margin:0; color:var(--ink); font-size:var(--fs-md); font-weight:600; }
  .agent-run-list { overflow:hidden; border:1px solid var(--line); border-radius:var(--r-box); background:var(--surface); }
  .agent-run-item { display:flex; min-width:0; border-bottom:1px solid var(--line); }
  .agent-run-item:last-child { border-bottom:0; }
  .agent-run-link {
    display:grid;
    min-width:0;
    flex:1 1 auto;
    grid-template-columns:18px minmax(0, 1fr) auto 12px;
    align-items:center;
    gap:10px;
    padding:10px 12px;
    color:inherit;
  }
  .agent-run-link:hover { background:var(--surface-2); text-decoration:none; }
  .agent-run-link:focus-visible { position:relative; z-index:1; outline:2px solid var(--accent); outline-offset:-2px; }
  .agent-run-icon {
    display:inline-flex;
    width:16px;
    height:16px;
    align-items:center;
    justify-content:center;
    border:1px solid var(--line-strong);
    border-radius:50%;
    color:var(--ink-2);
    font-size:10px;
    font-weight:700;
  }
  .agent-run-item.succeeded .agent-run-icon { border-color:var(--ok); background:var(--ok-soft); color:var(--ok); }
  .agent-run-item.recorded .agent-run-icon { border-color:var(--info); background:var(--info-soft); color:var(--info); }
  .agent-run-item.running .agent-run-icon { border-color:var(--warn); background:var(--warn-soft); color:var(--warn); }
  .agent-run-item.failed .agent-run-icon,
  .agent-run-item.timed_out .agent-run-icon { border-color:var(--danger); background:var(--danger-soft); color:var(--danger); }
  .agent-run-copy { display:block; min-width:0; }
  .agent-run-primary, .agent-run-secondary { display:block; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .agent-run-primary { color:var(--ink); font-size:var(--fs-sm); font-weight:600; }
  .agent-run-item.failed .agent-run-primary,
  .agent-run-item.timed_out .agent-run-primary { color:var(--danger); }
  .agent-run-secondary { margin-top:2px; color:var(--ink-2); font-size:var(--fs-xs); }
  .agent-run-status-text { color:var(--ink-2); font-weight:600; }
  .agent-run-time { color:var(--ink-2); font-size:var(--fs-xs); white-space:nowrap; font-variant-numeric:tabular-nums; }
  .agent-run-open { color:var(--ink-2); font-size:11px; }
  .agent-run-item > form { display:flex; flex:0 0 auto; align-items:center; padding:7px 10px 7px 0; }
  .agent-run-retry {
    min-height:30px;
    padding:4px 9px;
    border:1px solid #f0b5b0;
    border-radius:var(--r-control);
    background:var(--surface);
    color:var(--danger);
    font-size:var(--fs-xs);
    font-weight:600;
  }
  .agent-run-retry:hover { background:var(--danger-soft); filter:none; }
  .agent-runs-empty {
    padding:18px;
    border:1px dashed var(--line-strong);
    border-radius:var(--r-box);
    color:var(--ink-2);
    font-size:var(--fs-sm);
    text-align:center;
  }
  .agent-load-more { display:block; margin-top:10px; padding:8px; color:var(--ink-2); font-size:var(--fs-xs); text-align:center; }
  .agent-load-more:hover { color:var(--ink); text-decoration:underline; }
  .agent-inspector-empty { padding:4px 0; color:var(--ink-2); font-size:var(--fs-xs); }
  .agent-delete-note { margin:0 0 10px; color:var(--ink-2); font-size:var(--fs-xs); }
  .agent-inspector-overlay { display:none; }

  #agent-activity {
    margin:18px 24px;
    padding:16px;
    border:1px solid var(--line);
    border-radius:var(--r-box);
    background:var(--surface-2);
  }
  #agent-activity h2 { margin:0 0 8px; font-size:var(--fs-md); }
  #agent-activity-summary { margin:0 0 6px; font-size:var(--fs-sm); color:var(--ink); }
  .agent-activity-runs { max-height:280px; overflow:auto; }
  .agent-activity-row {
    display:flex;
    gap:12px;
    align-items:center;
    padding:11px 4px;
    color:inherit;
    border-top:1px solid var(--line);
    min-width:0;
  }
  .agent-activity-row:hover { background:rgba(31,35,40,.04); text-decoration:none; }
  .agent-activity-state { flex-shrink:0; font-size:var(--fs-xs); font-weight:600; color:var(--ink-2); }
  .agent-activity-state.running { color:var(--info); }
  .agent-activity-state.awaiting_approval { color:var(--warn); }
  .agent-activity-state.failed, .agent-activity-state.timed_out { color:var(--danger); }
  .agent-activity-state.succeeded { color:var(--ok); }
  .agent-activity-copy { min-width:0; }
  .agent-activity-copy strong { display:block; font-size:var(--fs-sm); font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .agent-activity-copy small { display:block; margin-top:3px; font-size:var(--fs-xs); color:var(--ink-2); overflow-wrap:anywhere; }
  #agent-default-history { margin-top:10px; font-size:var(--fs-sm); }
  #agent-default-history summary { cursor:pointer; padding:6px 0; }

  /* agent skill selector inside editor */
  .agent-skill-selector {
    margin:18px 0;
    overflow:hidden;
    border:1px solid var(--line);
    border-radius:var(--r-box);
    background:var(--surface-2);
  }
  .agent-create-form > .agent-skill-selector { margin:8px 0 20px; }
  .agent-skill-summary {
    display:flex;
    align-items:center;
    gap:14px;
    padding:14px 16px;
    cursor:pointer;
    list-style:none;
  }
  .agent-skill-summary::-webkit-details-marker { display:none; }
  .agent-skill-summary:hover { background:rgba(31,35,40,.03); }
  .agent-skill-summary::after {
    width:7px;
    height:7px;
    flex:0 0 auto;
    border-right:1.5px solid var(--ink-2);
    border-bottom:1.5px solid var(--ink-2);
    content:"";
    transform:rotate(45deg) translate(-2px, 2px);
    transition:transform .16s ease;
  }
  .agent-skill-selector[open] > .agent-skill-summary::after { transform:rotate(225deg) translate(-1px, 1px); }
  .agent-skill-summary-copy { min-width:0; flex:1; }
  .agent-skill-summary h3 { margin:0; font-size:var(--fs-md); }
  .agent-skill-summary p { max-width:620px; margin:4px 0 0; color:var(--ink-2); font-size:var(--fs-xs); line-height:1.55; }
  .agent-skill-pinned-count {
    flex:0 0 auto;
    padding:2px 8px;
    border-radius:999px;
    background:var(--accent-soft);
    color:var(--accent);
    font-size:var(--fs-xs);
    font-weight:600;
    white-space:nowrap;
  }
  .agent-skill-panel { padding:0 16px 16px; border-top:1px solid var(--line); background:var(--surface); }
  .agent-skill-refresh {
    flex:0 0 auto;
    padding:6px 10px;
    border:1px solid var(--line-strong);
    border-radius:var(--r-control);
    background:var(--surface);
    color:var(--ink);
    font-size:var(--fs-xs);
  }
  .agent-skill-refresh:hover { background:var(--surface-2); }
  .agent-skill-toolbar { display:flex; align-items:center; gap:10px; margin-top:14px; }
  .agent-skill-toolbar input { min-width:0; flex:1; height:36px; border:1px solid var(--line-strong); border-radius:var(--r-control); background:var(--surface); }
  .agent-skill-toolbar > span { color:var(--ink-2); font-size:var(--fs-xs); white-space:nowrap; }
  .agent-skill-chips { display:flex; flex-wrap:wrap; gap:7px; margin:12px 0; }
  .agent-skill-chip {
    display:inline-flex;
    align-items:center;
    gap:6px;
    max-width:100%;
    padding:4px 8px;
    border:1px solid var(--line);
    border-radius:999px;
    background:var(--accent-soft);
    color:var(--accent);
    font-size:var(--fs-xs);
  }
  .agent-skill-chip.missing, .agent-skill-chip.legacy { border-color:#e6c68a; background:var(--warn-soft); color:var(--warn); }
  .agent-skill-chip.provider-native { border-color:var(--line); background:var(--sidebar); color:var(--ink-2); }
  .agent-skill-chip input { width:13px; height:13px; margin:0; accent-color:var(--accent); }
  .agent-skill-chip span { overflow:hidden; font-weight:600; text-overflow:ellipsis; white-space:nowrap; }
  .agent-skill-chip small { color:inherit; opacity:.75; }
  .agent-skill-chip button {
    width:20px;
    height:20px;
    min-height:20px;
    padding:0;
    border:0;
    border-radius:50%;
    background:transparent;
    color:inherit;
    font-size:15px;
    line-height:20px;
  }
  .agent-skill-chip button:hover { background:rgba(31,35,40,.08); }
  .agent-skill-list { max-height:310px; overflow:auto; border:1px solid var(--line); border-radius:var(--r-box); background:var(--surface); }
  .agent-skill-row {
    display:grid;
    grid-template-columns:18px minmax(0,1fr);
    gap:10px;
    padding:12px;
    border-bottom:1px solid var(--line);
    cursor:pointer;
  }
  .agent-skill-row:last-child { border-bottom:0; }
  .agent-skill-row:hover { background:var(--surface-2); }
  .agent-skill-row:has(input:focus-visible) { outline:2px solid var(--accent); outline-offset:-2px; }
  .agent-skill-row input { width:16px; height:16px; margin:2px 0 0; accent-color:var(--accent); }
  .agent-skill-row-copy { min-width:0; }
  .agent-skill-title-line { display:flex; align-items:center; gap:9px; min-width:0; }
  .agent-skill-title-line strong { overflow:hidden; color:var(--ink); font-size:var(--fs-sm); text-overflow:ellipsis; white-space:nowrap; }
  .agent-skill-status { margin-left:auto; color:var(--ok); font-size:var(--fs-xs); font-weight:600; white-space:nowrap; }
  .status-invalid .agent-skill-status,
  .status-incompatible .agent-skill-status,
  .status-shadowed .agent-skill-status { color:var(--warn); }
  .agent-skill-description {
    display:block;
    margin-top:3px;
    overflow:hidden;
    color:var(--ink-2);
    font-size:var(--fs-xs);
    line-height:1.45;
    text-overflow:ellipsis;
    white-space:nowrap;
  }
  .agent-skill-meta { display:flex; flex-wrap:wrap; gap:5px; margin-top:6px; align-items:center; }
  .agent-skill-meta code {
    max-width:100%;
    overflow:hidden;
    padding:2px 6px;
    border-radius:var(--r-control);
    background:var(--surface-2);
    color:var(--ink-2);
    font-size:11px;
    text-overflow:ellipsis;
    white-space:nowrap;
  }
  .agent-skill-row details, .agent-skill-scan-diagnostics { margin-top:8px; color:var(--ink-2); font-size:var(--fs-xs); }
  .agent-skill-row details p, .agent-skill-scan-diagnostics p { margin:5px 0; overflow-wrap:anywhere; }
  .agent-skill-empty, .agent-skill-empty-selection {
    display:flex;
    flex-direction:column;
    gap:4px;
    margin:0;
    padding:20px;
    color:var(--ink-2);
    font-size:var(--fs-xs);
    text-align:center;
  }
  .agent-skill-empty-selection { padding:11px 0; text-align:left; }

  /* The confirmation page uses document scrolling for long instructions. */
  main.agent-page:has(> .agent-consent) {
    height:auto;
    overflow:visible;
  }
  .agent-consent { max-width:760px; margin:24px 32px; line-height:1.65; }
  .agent-consent-note {
    border-left:4px solid var(--danger);
    padding:12px 16px;
    border-radius:0 var(--r-control) var(--r-control) 0;
    background:var(--danger-soft);
    color:var(--danger);
  }
  .agent-consent dl { display:grid; gap:6px; margin:14px 0; }
  .agent-consent dt { color:var(--ink-2); font-size:var(--fs-xs); font-weight:600; }
  .agent-consent dd { margin:0 0 8px; }

  @media (max-width:1179px) {
    .agent-workbench { grid-template-columns:var(--agent-list-width) minmax(420px, 1fr); }
    .agent-inspector-toggle { display:inline-flex; }
    .agent-inspector-pane {
      position:fixed;
      z-index:61;
      top:0;
      right:0;
      width:min(360px, calc(100vw - 40px));
      visibility:hidden;
      transform:translateX(102%);
      box-shadow:var(--shadow-overlay);
      transition:transform .18s ease;
    }
    .agent-inspector-pane.open { visibility:visible; transform:translateX(0); }
    .agent-inspector-overlay {
      position:fixed;
      z-index:60;
      inset:0;
      display:block;
      border:0;
      border-radius:0;
      background:rgba(31,35,40,.28);
      opacity:0;
      visibility:hidden;
      pointer-events:none;
      transition:opacity .18s ease;
    }
    .agent-inspector-overlay.open { opacity:1; visibility:visible; pointer-events:auto; }
    .agent-resizer-inspector { display:none; }
  }
  @media (max-width:900px) {
    main.agent-page { height:calc(100vh - 56px); height:calc(100dvh - 56px); }
    .agent-workbench { flex:1; min-height:0; height:auto; }
    .agent-consent { margin:20px 16px; }
  }
  @media (max-width:759px) {
    main.agent-page { display:block; height:auto; min-height:0; overflow:visible; }
    .agent-workbench { display:block; min-height:0; height:auto; overflow:visible; }
    .agent-pane { height:auto; min-height:0; overflow:visible; }
    .agent-inspector-pane { height:100vh; height:100dvh; min-height:0; overflow:auto; overscroll-behavior:contain; }
    .agent-workbench.has-editor .agent-list-pane { display:none; }
    .agent-workbench:not(.has-editor) .agent-editor-pane { display:none; }
    .agent-list-pane { border-right:0; }
    .overview-inner { padding:16px 16px 40px; }
    .overview-back { display:inline-flex; align-items:center; min-height:44px; font-size:var(--fs-md); margin-bottom:4px; }
    .overview-actions button { min-height:44px; }
    .overview-header { align-items:flex-start; }
    .overview-responsibility { padding:16px 0; }
    .overview-facts { grid-template-columns:minmax(0,1fr); gap:16px; padding:16px 0; }
    .overview-space-list a { padding:3px 0; }
    .agent-editor-header { flex-wrap:wrap; gap:6px 16px; padding:8px 14px; }
    .agent-editor-heading { flex:1 1 19rem; flex-wrap:wrap; }
    .agent-mobile-back { display:inline; }
    .agent-title-text { max-width:42vw; }
    .agent-editor-actions { flex-wrap:wrap; gap:6px; margin-left:auto; }
    .agent-editor-actions > :is(a,button) { display:inline-flex; align-items:center; min-height:44px; padding:6px 10px; }
    .agent-editor-scroll { padding:24px 16px 84px; }
    .agent-create-name-wrap, .agent-edit-name-wrap { flex:1 1 8rem; width:auto; }
    .agent-create-intro { display:block; }
    .agent-create-readiness { margin-top:14px; }
    .agent-create-core-grid, .agent-task-fields { grid-template-columns:1fr; }
    .agent-task-fields .agent-create-field:last-child { grid-column:auto; }
    .agent-field { grid-template-columns:1fr; gap:7px; }
    .agent-field-label { padding-top:0; }
    .agent-field-control textarea { min-height:190px; }
    .agent-context-section .agent-field-control textarea { min-height:140px; }
    .agent-run-link { min-height:44px; padding:10px 9px; }
    .agent-run-retry { min-height:40px; }
    .agent-resizer { display:none; }
    #agent-activity { margin:14px 12px; padding:12px; }
  }
  @media (max-width:540px) {
    .agent-title-text { max-width:28vw; }
    .agent-run-secondary { display:none; }
    .agent-run-link { grid-template-columns:18px minmax(0, 1fr) auto 12px; gap:8px; }
    .agent-skill-summary { align-items:flex-start; }
    .agent-skill-pinned-count { margin-left:auto; }
    .agent-skill-toolbar { align-items:stretch; flex-wrap:wrap; }
    .agent-skill-toolbar input { flex-basis:100%; }
    .agent-skill-status { display:block; margin-left:0; }
    .agent-skill-title-line { align-items:flex-start; flex-direction:column; gap:3px; }
  }
  @media (prefers-reduced-motion:reduce) {
    .agent-inspector-pane, .agent-inspector-overlay, .agent-skill-summary::after { transition:none; }
  }
`;
