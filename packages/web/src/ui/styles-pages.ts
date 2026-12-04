/** Page-specific styles for Home, Spaces, Work, Tasks, Skills, Integrations, Ops, Learning, and Setup. */
export const PAGES_CSS = `
  /* utility spacing */
  .mt-0 { margin-top:0 !important; }
  .mt-2 { margin-top:8px; }
  .mt-3 { margin-top:12px; }
  .mt-4 { margin-top:16px; }
  .mb-2 { margin-bottom:8px; }
  .mb-3 { margin-bottom:14px; }
  .pre-wrap { white-space:pre-wrap; overflow-wrap:anywhere; }
  .table-scroll { overflow-x:auto; }

  /* segmented filter */
  .ui-segmented {
    display:inline-flex;
    align-items:center;
    gap:2px;
    padding:3px;
    margin:0 0 14px;
    background:var(--sidebar);
    border:1px solid var(--line);
    border-radius:var(--r-control);
  }
  .ui-segmented a {
    display:inline-flex;
    align-items:center;
    min-height:30px;
    padding:4px 12px;
    border-radius:6px;
    color:var(--ink-2);
    font-size:var(--fs-sm);
    font-weight:600;
  }
  .ui-segmented a:hover { color:var(--ink); text-decoration:none; }
  .ui-segmented a.active {
    background:var(--surface);
    color:var(--ink);
    box-shadow:var(--shadow-sm);
  }
  .btn-ghost-danger {
    background:transparent;
    color:var(--danger);
    border:1px solid transparent;
  }
  .btn-ghost-danger:hover {
    background:var(--danger-soft);
    border-color:transparent;
    filter:none;
  }

  /* home */
  .home-section { margin:0 0 24px; }
  .home-section-head { display:flex; align-items:baseline; justify-content:space-between; gap:12px; margin:0 0 10px; }
  .home-section-head h2 { margin:0; }
  .home-section-more { font-size:var(--fs-sm); color:var(--ink-2); }
  .home-section-more:hover { color:var(--accent); }
  .home-list {
    list-style:none;
    margin:0;
    padding:0;
    background:var(--surface);
    border:1px solid var(--line);
    border-radius:var(--r-box);
    overflow:hidden;
  }
  .home-list > li + li { border-top:1px solid var(--line); }
  .home-decision {
    display:grid;
    grid-template-columns:auto minmax(0,1fr) auto;
    align-items:center;
    gap:12px;
    padding:12px 16px;
    color:var(--ink);
    overflow-wrap:anywhere;
  }
  .home-decision:hover { background:var(--surface-2); text-decoration:none; }
  .home-decision:hover .home-action { text-decoration:underline; }
  .home-decision .work-action-state { justify-self:start; margin:0; }
  .home-subject strong, .home-subject small { display:block; }
  .home-subject small { margin-top:2px; color:var(--ink-2); font-size:var(--fs-sm); }
  .home-action { color:var(--accent); font-size:var(--fs-sm); font-weight:600; white-space:nowrap; }
  .home-item {
    display:flex;
    align-items:center;
    flex-wrap:wrap;
    gap:4px 16px;
    justify-content:space-between;
    padding:12px 16px;
    color:var(--ink);
    overflow-wrap:anywhere;
  }
  .home-item:hover { background:var(--surface-2); text-decoration:none; }
  .home-item:hover strong { color:var(--accent); }
  .home-item > span { color:var(--ink-2); font-size:var(--fs-sm); font-variant-numeric:tabular-nums; }
  .home-space-row { display:flex; align-items:center; gap:8px; padding-right:10px; }
  .home-space-row .home-item { flex:1; min-width:0; }
  .home-space-quick { flex:none; }
  .home-more { margin-top:8px; }
  .home-more summary { cursor:pointer; padding:6px 0; color:var(--ink-2); font-size:var(--fs-sm); font-weight:600; }
  .home-more .home-list { margin-top:8px; }
  .home-pending { margin:12px 0 0; font-size:var(--fs-sm); color:var(--ink-2); overflow-wrap:anywhere; }
  .home-start { background:var(--surface); border:1px solid var(--line); border-radius:var(--r-box); padding:22px 24px; }
  .home-start h2 { margin:0 0 12px; }
  .home-start h3 { margin:14px 0 4px; font-size:var(--fs-md); color:var(--ink); }
  .home-start p { margin:4px 0 12px; color:var(--ink-2); overflow-wrap:anywhere; }

  /* knowledge space detail, search, page, raw, ask */
  .space-detail { overflow-wrap:anywhere; }
  .space-status, .space-controls, .space-related, .space-agent-picker {
    display:flex;
    gap:8px 14px;
    align-items:center;
    flex-wrap:wrap;
  }
  .space-status { color:var(--ink-2); font-size:var(--fs-sm); margin:4px 0 16px; font-variant-numeric:tabular-nums; }
  .space-status .has-failures { color:var(--warn); font-weight:600; }
  .space-controls { gap:8px; align-items:flex-start; margin:0 0 16px; }
  .space-controls > details[open] { flex:1 0 100%; min-width:0; }
  .space-controls summary, .space-maintenance > summary, .space-file-help > summary { cursor:pointer; }
  .space-controls > details > summary::after { content:"▾"; margin-left:6px; font-size:11px; }
  .space-controls > details[open] > summary::after { content:"▴"; }
  .space-controls > details > summary::-webkit-details-marker { display:none; }
  .space-upload { margin:10px 0 0; }
  .space-file-help { margin:8px 0 0; color:var(--ink-2); font-size:var(--fs-sm); }
  .space-file-help p { margin:6px 0; }
  .space-catalog {
    padding:0;
    margin:0;
    list-style:none;
    border:1px solid var(--line);
    background:var(--surface);
    border-radius:var(--r-box);
    overflow:hidden;
  }
  .space-catalog li { display:flex; align-items:baseline; justify-content:space-between; gap:14px; padding:12px 16px; }
  .space-catalog li + li { border-top:1px solid var(--line); }
  .space-catalog a { font-weight:600; color:var(--ink); }
  .space-catalog a:hover { color:var(--accent); }
  .space-catalog p { color:var(--ink-2); font-size:var(--fs-sm); margin:3px 0 0; }
  .space-page-kind { flex:none; color:var(--ink-2); font-size:var(--fs-xs); white-space:nowrap; }
  .space-maintenance { margin:24px 0 0; padding-top:14px; border-top:1px solid var(--line); }
  .space-maintenance > summary { font-weight:600; color:var(--ink-2); padding:6px 0; }
  .space-maintenance > summary:hover { color:var(--ink); }
  .space-related, .space-agent-picker { margin:12px 0; }
  .space-agent-picker select { width:auto; max-width:100%; }

  .space-search-form { display:flex; gap:8px; margin:12px 0 16px; }
  .space-search-form input { flex:1; min-width:0; }
  .space-search-form button { flex:none; white-space:nowrap; }
  .space-search-hit { overflow-wrap:anywhere; }
  .space-search-hit p { margin:4px 0; color:var(--ink-2); font-size:var(--fs-sm); }

  .knowledge-reading { max-width:78ch; line-height:1.75; overflow-wrap:anywhere; }
  .knowledge-reading > :first-child { margin-top:0; }
  .knowledge-reading > :last-child { margin-bottom:0; }
  .knowledge-reading blockquote { margin-left:0; padding-left:1em; border-left:3px solid var(--line-strong); color:var(--ink-2); }
  .knowledge-reading pre, .knowledge-scroll { max-width:100%; overflow-x:auto; }
  .knowledge-reading pre { padding:12px; background:var(--surface-2); color:var(--ink); border:1px solid var(--line); }
  .knowledge-body { overflow-x:auto; }
  .knowledge-details { overflow-wrap:anywhere; }
  .knowledge-details > summary { cursor:pointer; font-weight:600; }
  .knowledge-details[open] > summary { margin-bottom:12px; }
  .page-correct-form { margin-top:18px; }

  .raw-history { table-layout:fixed; width:100%; margin-top:14px; }
  .raw-history .raw-source { width:7em; }
  .raw-history .raw-state { width:7.5em; }
  .raw-history .raw-time { width:12em; }
  .raw-history td { vertical-align:top; }
  .raw-history .raw-main { position:relative; }
  .raw-history .raw-title { font-weight:600; color:var(--ink); overflow-wrap:anywhere; }
  .raw-history .raw-title:hover { color:var(--accent); }
  .raw-history .raw-title::after { content:""; position:absolute; inset:0; }
  .raw-history .raw-summary { color:var(--ink-2); font-size:var(--fs-sm); line-height:1.5; margin:3px 0 0; overflow-wrap:anywhere; }
  .raw-history .raw-time, .raw-history .raw-source { color:var(--ink-2); font-size:var(--fs-sm); }
  .raw-history .raw-status {
    display:inline-flex;
    align-items:center;
    padding:2px 8px;
    border-radius:999px;
    background:var(--sidebar);
    color:var(--ink-2);
    font-size:var(--fs-xs);
    font-weight:600;
  }
  .raw-history .raw-pending, .raw-history .raw-held { background:var(--warn-soft); color:var(--warn); }
  .raw-history .raw-ingested { background:var(--ok-soft); color:var(--ok); }
  .raw-history .raw-excluded { background:var(--danger-soft); color:var(--danger); }
  .raw-history-pages { display:flex; flex-wrap:wrap; align-items:center; gap:16px; margin-top:16px; }
  .raw-history-pages a { display:inline-flex; align-items:center; min-height:36px; font-weight:600; }

  .ask-answer { margin-top:10px; line-height:1.75; overflow-wrap:anywhere; }
  .ask-answer > :first-child { margin-top:0; }
  .ask-answer > :last-child { margin-bottom:0; }
  .ask-answer pre { background:var(--surface-2); color:var(--ink); border:1px solid var(--line); border-radius:var(--r-control); padding:12px; overflow:auto; font-size:var(--fs-sm); }
  .ask-answer code { font-family:var(--mono); font-size:var(--fs-sm); }
  .ask-answer blockquote { margin:10px 0; padding:6px 12px; border-left:3px solid var(--line-strong); color:var(--ink-2); }
  .ask-cites { margin-top:12px; padding-top:10px; border-top:1px solid var(--line); }
  .ask-feedback { margin-top:14px; padding-top:12px; border-top:1px solid var(--line); }
  .ask-feedback-actions { margin-top:8px; }

  /* work, tasks, runs, reminders */
  .form-narrow { max-width:720px; }
  .dot.is-off { background:var(--line-strong); }
  .work-runbook-input { min-height:150px; }
  .work-detail { overflow-wrap:anywhere; }
  .work-detail .work-primary { margin-bottom:18px; }
  .work-detail .work-primary h2 { margin:0 0 10px; font-size:var(--fs-lg); }
  .work-detail .work-primary p { white-space:pre-wrap; }
  .work-detail .work-primary > .work-acceptance { margin:0; }
  .work-detail .work-primary[data-work-attention="blocked"] { border-left:3px solid var(--danger); }
  .work-detail .work-blockers { margin:8px 0; padding-left:20px; }
  .work-detail .work-fold > summary { font-weight:600; }
  .work-detail summary { cursor:pointer; }
  .work-detail .work-fold[open] > summary { margin-bottom:14px; }
  .work-detail .work-fold > .work-editor { border:0; padding:0; margin:0; }
  .work-detail .work-acceptance-actions > form { min-width:0; }
  .work-detail .work-reject-form textarea { min-height:60px; }
  .work-detail .work-acceptance, #work-next-action, #work-blockers { scroll-margin-top:72px; }
  .work-detail .work-report-audit { margin-top:14px; }
  .work-detail .work-report-result { margin-top:12px; }
  .work-detail .work-control-row:empty { display:none; }
  .task-advanced { margin:10px 0 14px; }
  .task-advanced summary { cursor:pointer; color:var(--ink-2); font-size:var(--fs-sm); font-weight:600; }
  .task-advanced .field { margin-top:10px; margin-bottom:0; }

  .task-overview { overflow-wrap:anywhere; }
  .task-overview header { display:flex; align-items:flex-start; justify-content:space-between; gap:16px; margin-bottom:20px; }
  .task-overview h1 { font-size:var(--fs-2xl); line-height:1.25; }
  .task-overview header .btn { flex:none; }
  .task-context { display:flex; flex-wrap:wrap; gap:4px 16px; margin:6px 0 0; color:var(--ink-2); font-size:var(--fs-sm); }
  .task-topic-card h2, .task-history h2 { margin:0; }
  .task-topic-text { white-space:pre-wrap; margin:12px 0 18px; line-height:1.65; }
  .task-topic-card form { margin:0; }
  .task-latest { border-bottom:1px solid var(--line); padding:4px 0 12px; }
  .task-latest h2 { margin:10px 0; }
  .task-latest p { margin:6px 0; white-space:pre-wrap; }
  .task-history { margin-top:24px; }
  .task-history ul {
    list-style:none;
    padding:0;
    margin:10px 0 0;
    background:var(--surface);
    border:1px solid var(--line);
    border-radius:var(--r-box);
    overflow:hidden;
  }
  .task-history li {
    display:flex;
    align-items:center;
    flex-wrap:wrap;
    justify-content:space-between;
    gap:4px 14px;
    padding:10px 14px;
    border-bottom:1px solid var(--line);
  }
  .task-history li:last-child { border-bottom:0; }
  .task-history a { display:inline-flex; align-items:center; min-height:36px; gap:10px; }
  .task-history .muted { font-size:var(--fs-sm); }

  .task-run-detail { min-width:0; overflow-wrap:anywhere; }
  .task-run-detail .card { display:grid; gap:10px; min-width:0; }
  .task-run-detail h2 { margin:0; }
  .task-run-detail .task-run-text { white-space:pre-wrap; line-height:1.7; }
  .task-run-detail p.muted { margin:0; }
  .task-run-detail summary { cursor:pointer; font-weight:600; }
  .task-run-detail .task-run-facts { display:grid; gap:10px; margin-top:14px; }
  .task-run-detail .task-run-actions { flex-wrap:wrap; }
  .task-run-detail .task-run-result { border-left:3px solid var(--accent); }
  .task-run-detail [data-task-run-status="succeeded"] { border-left-color:var(--ok); }
  .task-run-detail [data-task-run-status="failed"], .task-run-detail [data-task-run-status="timed_out"] { border-left-color:var(--danger); }
  .task-run-detail [data-task-run-status="awaiting_approval"] { border-left-color:var(--warn); }

  #live-run { min-width:0; overflow-wrap:anywhere; }
  #live-run h2 { font-size:var(--fs-lg); margin:0 0 6px; }
  #live-run summary { cursor:pointer; font-weight:600; }
  #chat-run-overview { display:grid; gap:16px; }
  .chat-run-states { display:flex; flex-wrap:wrap; align-items:baseline; gap:6px 18px; font-size:var(--fs-md); }
  .chat-run-states .badge { margin-left:5px; }
  .chat-run-text, #live-run-answer { white-space:pre-wrap; line-height:1.7; }
  .chat-run-response { border-top:1px solid var(--line); padding-top:14px; }
  #chat-run-overview details > summary { font-weight:400; }
  #chat-run-overview .chat-run-full-label { color:var(--accent); font-size:var(--fs-sm); }
  #chat-run-overview details[open] .chat-run-preview { display:none; }
  #chat-run-overview details[open] .chat-run-text { margin-top:5px; }
  #chat-run-actions:empty { display:none; }
  .chat-run-facts { display:grid; gap:10px; margin-top:14px; }
  #live-run-events { list-style:none; margin:16px 0 0 5px; padding:0 0 0 20px; border-left:2px solid var(--line); }
  #live-run-events li { position:relative; padding:0 0 16px; overflow-wrap:anywhere; }
  #live-run-events li::before { content:""; position:absolute; left:-25px; top:7px; width:8px; height:8px; background:var(--line-strong); border-radius:50%; }
  #live-run-events .run-note { white-space:pre-wrap; line-height:1.75; }
  #live-run-events .run-note::before { background:var(--accent); }
  #live-run-events .run-tool, #live-run-events .run-status { color:var(--ink-2); font-size:var(--fs-sm); }
  #live-run-events .run-tool-failed { color:var(--danger); }

  .reminders-page { min-width:0; overflow-wrap:anywhere; }
  .reminders-heading { display:flex; align-items:baseline; flex-wrap:wrap; justify-content:space-between; gap:0 12px; margin-bottom:10px; }
  .reminders-heading h2 { margin:0; }
  .reminder-list {
    padding:0;
    margin:0;
    list-style:none;
    background:var(--surface);
    border:1px solid var(--line);
    border-radius:var(--r-box);
    overflow:hidden;
  }
  .reminder-list li {
    display:grid;
    grid-template-columns:minmax(0,1fr) auto;
    gap:4px 18px;
    align-items:start;
    padding:14px 16px;
    border-bottom:1px solid var(--line);
  }
  .reminder-list li:last-child { border-bottom:0; }
  .reminder-title { margin:0; white-space:pre-wrap; font-size:var(--fs-lg); font-weight:600; line-height:1.5; }
  .reminder-list li:has(> .reminder-meta:not([open])) .reminder-title {
    display:-webkit-box;
    -webkit-line-clamp:3;
    -webkit-box-orient:vertical;
    overflow:hidden;
  }
  .reminder-timing { display:flex; flex-wrap:wrap; align-items:baseline; gap:2px 14px; font-size:var(--fs-sm); color:var(--ink-2); margin-top:4px; }
  .reminder-timing time { font-variant-numeric:tabular-nums; color:var(--ink); font-weight:600; }
  .reminder-actions { align-self:center; flex-wrap:wrap; }
  .reminder-actions .reminder-cancel { color:var(--ink-2); background:transparent; border-color:transparent; }
  .reminder-actions .reminder-cancel:hover { background:rgba(31,35,40,.05); color:var(--ink); }
  .reminder-meta { grid-column:1 / -1; color:var(--ink-2); font-size:var(--fs-sm); }
  .reminders-page summary { cursor:pointer; }
  .reminder-meta summary { width:fit-content; padding:3px 0; }
  .reminder-meta dl { display:grid; grid-template-columns:auto minmax(0,1fr); gap:4px 16px; margin:6px 0; }
  .reminder-meta dd { margin:0; color:var(--ink); }
  #reminders-history { margin-top:24px; }
  #reminders-history > summary { font-weight:600; color:var(--ink-2); padding:8px 0; }
  #reminders-history > summary:hover { color:var(--ink); }
  #reminders-history .reminder-list { margin-top:8px; }

  /* shared skills inventory */
  .skill-inventory { color:var(--ink); }
  .skill-visually-hidden {
    position:absolute;
    width:1px;
    height:1px;
    padding:0;
    margin:-1px;
    overflow:hidden;
    clip:rect(0,0,0,0);
    white-space:nowrap;
    border:0;
  }
  .skill-controls { display:grid; grid-template-columns:minmax(220px,1fr) 180px; gap:10px; margin:16px 0 12px; }
  .skill-ledger { overflow:hidden; border:1px solid var(--line); border-radius:var(--r-box); background:var(--surface); }
  .skill-ledger-head {
    display:grid;
    grid-template-columns:minmax(220px,1.5fr) minmax(160px,1fr) 110px;
    gap:14px;
    padding:9px 16px;
    border-bottom:1px solid var(--line);
    background:var(--surface-2);
    color:var(--ink-2);
    font-size:var(--fs-xs);
    font-weight:600;
  }
  .skill-row {
    display:grid;
    grid-template-columns:minmax(220px,1.5fr) minmax(160px,1fr) 110px;
    gap:10px 14px;
    align-items:start;
    padding:12px 16px;
    border-bottom:1px solid var(--line);
  }
  .skill-row:last-child { border-bottom:0; }
  .skill-row:hover { background:var(--surface-2); }
  .skill-name { min-width:0; }
  .skill-name strong { display:block; overflow-wrap:anywhere; font-size:var(--fs-md); color:var(--ink); }
  .skill-name p {
    margin:3px 0 0;
    color:var(--ink-2);
    font-size:var(--fs-xs);
    display:-webkit-box;
    -webkit-box-orient:vertical;
    -webkit-line-clamp:2;
    overflow:hidden;
  }
  .skill-source-list { display:grid; gap:3px; min-width:0; color:var(--ink-2); font-size:var(--fs-xs); overflow-wrap:anywhere; }
  .skill-used { grid-column:1 / -1; display:flex; align-items:center; flex-wrap:wrap; gap:6px; color:var(--ink-2); font-size:var(--fs-xs); }
  .skill-agent-link {
    display:inline-flex;
    gap:5px;
    align-items:center;
    padding:2px 8px;
    border:1px solid var(--line);
    border-radius:999px;
    background:var(--surface-2);
    color:var(--ink);
  }
  .skill-agent-link:hover { border-color:var(--accent); color:var(--accent); text-decoration:none; }
  .skill-agent-link small { color:var(--ink-2); }
  .skill-diagnostics { grid-column:1 / -1; color:var(--warn); font-size:var(--fs-xs); }
  .skill-diagnostics summary { cursor:pointer; }
  .skill-diagnostics p { margin:4px 0 0; overflow-wrap:anywhere; }
  .skill-more-group { margin-top:14px; }
  .skill-more-group > summary { cursor:pointer; padding:8px 0; color:var(--ink-2); font-size:var(--fs-sm); font-weight:600; }
  .skill-more-group > summary:hover { color:var(--ink); }
  .skill-more-group .skill-ledger { margin-top:8px; }
  .skill-catalog-diagnostics {
    margin-top:12px;
    padding:10px 14px;
    border:1px solid #e6c68a;
    border-radius:var(--r-box);
    background:var(--warn-soft);
    color:var(--warn);
    font-size:var(--fs-xs);
  }
  .skill-catalog-diagnostics summary { cursor:pointer; font-weight:600; }
  .skill-catalog-diagnostics p { margin:5px 0 0; overflow-wrap:anywhere; }
  .skill-foot { margin-top:14px; }

  /* feishu integrations */
  .integration-console { color:var(--ink); }
  .integration-console .console-head {
    display:flex;
    justify-content:space-between;
    gap:16px;
    align-items:flex-end;
    margin:20px 0 12px;
  }
  .integration-console .console-head h2 { margin:0; }
  .integration-console .console-head .subtitle { margin:4px 0 0; }
  .integration-step-kicker {
    font-size:var(--fs-xs);
    font-weight:600;
    color:var(--accent);
    margin-bottom:4px;
  }
  .integration-console .bot-console { background:var(--surface); border-color:var(--line); padding:0; overflow:hidden; }
  .integration-console .integration-progress {
    display:flex;
    justify-content:space-between;
    align-items:center;
    gap:18px;
    border:1px solid var(--line-strong);
    border-left:4px solid var(--accent);
    background:var(--accent-soft);
  }
  .integration-console .bot-title { display:flex; align-items:center; gap:12px; }
  .integration-console .bot-mark {
    width:38px;
    height:38px;
    display:grid;
    place-items:center;
    border-radius:var(--r-box);
    background:var(--accent);
    color:#fff;
    font-weight:700;
    flex:none;
  }
  .integration-console .console-facts { display:flex; flex-wrap:wrap; gap:8px; margin-top:10px; }
  .integration-console .group-grid { display:grid; gap:12px; }
  .integration-console .group-card { border-color:var(--line); background:var(--surface); }
  .integration-console .group-head { display:flex; justify-content:space-between; gap:16px; align-items:flex-start; }
  .integration-console .group-summary { display:flex; flex-wrap:wrap; gap:7px; margin-top:7px; color:var(--ink-2); font-size:var(--fs-xs); }
  .integration-console .group-summary span {
    padding:2px 8px;
    border:1px solid var(--line);
    border-radius:999px;
    background:var(--surface-2);
  }
  .integration-console details.policy-details { border-top:1px solid var(--line); margin-top:14px; padding-top:12px; }
  .integration-console details.policy-details summary { cursor:pointer; color:var(--ink-2); font-weight:600; font-size:var(--fs-sm); }
  .integration-console details.policy-details summary:hover { color:var(--ink); }
  .integration-console .degraded-note, .integration-card .degraded-note {
    margin:12px 20px 0;
    padding:10px 12px;
    background:var(--warn-soft);
    border:1px solid rgba(181,116,13,.28);
    border-radius:var(--r-control);
    color:var(--warn);
    font-size:var(--fs-sm);
  }
  .integration-console > .degraded-note,
  .group-card .degraded-note { margin:12px 0 0; }
  .integration-console .integration-empty { border:1px dashed var(--line-strong); border-radius:var(--r-box); background:var(--surface); }
  .integration-group-title { font-weight:600; color:var(--ink); }
  .integration-disclosure {
    margin:0;
    padding:12px 20px;
    border-top:1px solid var(--line);
  }
  .integration-disclosure .integration-row { padding:10px 0 0; }
  .integration-disclosure .integration-row:first-child { padding-top:0; }
  .integration-more > summary { cursor:pointer; font-weight:600; color:var(--ink); }
  .integration-more-note { margin:10px 0 12px; }

  /* ops: quality, logs, health, dream runs */
  .quality-question { margin:14px 0 8px; font-size:var(--fs-lg); }
  .quality-promoted { margin-top:14px; background:var(--accent-soft); border-color:var(--line); }
  .log-day { margin:0 0 20px; }
  .log-day-head { display:flex; align-items:baseline; justify-content:space-between; gap:12px; margin:0 0 8px; }
  .log-day-head h2 { margin:0; }

  .health-page { min-width:0; overflow-wrap:anywhere; }
  #health-overview { border-left:4px solid var(--ok); }
  #health-overview[data-ready="false"] { border-left-color:var(--danger); }
  #health-overview h2 { margin:0 0 6px; font-size:var(--fs-xl); }
  .health-facts, .health-service-controls {
    display:flex;
    align-items:baseline;
    flex-wrap:wrap;
    gap:4px 18px;
    color:var(--ink-2);
    font-size:var(--fs-md);
  }
  .health-facts .badge { margin-left:4px; }
  #health-issues h2 { margin:20px 0 8px; font-size:var(--fs-lg); }
  .health-list {
    background:var(--surface);
    border:1px solid var(--line);
    border-radius:var(--r-box);
    overflow:hidden;
  }
  .health-component { padding:12px 16px; border-bottom:1px solid var(--line); scroll-margin-top:16px; }
  .health-component:last-child { border-bottom:0; }
  .health-component-heading { display:flex; align-items:center; flex-wrap:wrap; gap:6px 10px; }
  .health-dot { width:8px; height:8px; border-radius:50%; flex:none; background:var(--ink-3); }
  .health-dot.ok { background:var(--ok); }
  .health-dot.degraded { background:var(--warn); }
  .health-dot.down { background:var(--danger); }
  .health-reason { display:block; margin-top:4px; color:var(--ink-2); font-size:var(--fs-sm); line-height:1.55; }
  details.health-component > summary { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:baseline; column-gap:12px; }
  details.health-component > summary::-webkit-details-marker { display:none; }
  details.health-component .health-reason { grid-column:1; }
  .health-page summary { cursor:pointer; }
  .health-detail-label { grid-column:2; grid-row:1; font-size:var(--fs-sm); color:var(--accent); font-weight:600; }
  .health-detail-label::after { content:" ▾"; }
  .health-detail-label .health-hide, .health-component[open] > summary .health-show { display:none; }
  .health-component[open] > summary .health-hide { display:inline; }
  .health-component[open] .health-detail-label::after { content:" ▴"; }
  .health-component-body { margin-top:10px; }
  .health-component-body p { margin:0 0 8px; font-size:var(--fs-sm); color:var(--ink-2); }
  .health-component-body pre {
    padding:12px;
    margin:6px 0 0;
    border-radius:var(--r-control);
    background:var(--surface-2);
    color:var(--ink);
    border:1px solid var(--line);
    max-width:100%;
    white-space:pre-wrap;
    overflow-wrap:anywhere;
    font-size:var(--fs-sm);
  }
  .health-raw { margin-top:8px; }
  .health-raw > summary { width:fit-content; color:var(--ink-2); font-size:var(--fs-sm); }
  #health-healthy { margin:16px 0; }
  #health-healthy > summary { padding:10px 0; font-weight:600; color:var(--ink-2); }
  #health-healthy > summary:hover { color:var(--ink); }
  #health-healthy .health-list { margin-top:8px; }

  #dream-runs { margin:24px 0 32px; scroll-margin-top:20px; }
  .dream-panel-head { display:flex; gap:20px; align-items:center; justify-content:space-between; }
  .dream-panel-head h2 { font-size:var(--fs-xl); margin:0; }
  .dream-panel-head p { max-width:570px; margin:6px 0; }
  .dream-panel-head .btn { white-space:nowrap; }
  .dream-summary { display:flex; flex-wrap:wrap; gap:8px 20px; justify-content:space-between; padding:12px 0; }
  .dream-history > summary { cursor:pointer; font-weight:600; padding:14px 0; color:var(--ink-2); }
  .dream-run { background:var(--surface); border:1px solid var(--line); padding:20px; margin:0 0 14px; border-radius:var(--r-box); }
  .dream-active { border-left:4px solid var(--accent); padding-left:17px; }
  .dream-run-head { display:flex; justify-content:space-between; align-items:center; gap:12px; }
  .dream-trigger { font-size:var(--fs-xs); font-weight:600; color:var(--ink-2); }
  .dream-run h3 { margin:3px 0 15px; font-size:var(--fs-lg); overflow-wrap:anywhere; }
  .dream-stage { display:flex; align-items:center; gap:8px; margin:2px 0 12px; }
  .dream-stage-mark { width:8px; height:8px; background:var(--ink-3); border-radius:50%; flex-shrink:0; }
  .dream-active .dream-stage-mark { background:var(--accent); }
  .dream-current { margin:5px 0; font-size:var(--fs-md); overflow-wrap:anywhere; }
  .dream-wait { background:var(--accent-soft); color:var(--ink); padding:10px 12px; border-radius:var(--r-control); font-size:var(--fs-sm); }
  .dream-metrics { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:16px; margin:18px 0 10px; }
  .dream-metrics dt { font-size:var(--fs-xs); color:var(--ink-2); }
  .dream-metrics dd { margin:4px 0; font-weight:600; font-size:var(--fs-lg); font-variant-numeric:tabular-nums; }
  .dream-metrics small { font-weight:400; font-size:var(--fs-xs); color:var(--ink-2); }
  .dream-progress { display:block; width:100%; height:5px; accent-color:var(--accent); margin:12px 0; }
  .dream-times { margin:10px 0; }
  .dream-run details { border-top:1px solid var(--line); padding-top:12px; margin-top:14px; }
  .dream-run summary { cursor:pointer; font-size:var(--fs-sm); }
  .dream-sources { list-style:none; padding:0; margin:8px 0 0; max-height:230px; overflow:auto; }
  .dream-sources li { display:flex; flex-direction:column; padding:7px 0; overflow-wrap:anywhere; font-size:var(--fs-md); }
  .dream-sources .muted { font-size:var(--fs-xs); }
  .dream-error { color:var(--danger); font-size:var(--fs-sm); }

  /* settings anchor nav & sticky bar */
  .settings-nav {
    display:flex;
    flex-wrap:wrap;
    gap:6px;
    margin:0 0 18px;
  }
  .settings-nav a {
    display:inline-flex;
    align-items:center;
    min-height:32px;
    padding:4px 11px;
    border:1px solid var(--line);
    border-radius:999px;
    background:var(--surface);
    color:var(--ink-2);
    font-size:var(--fs-sm);
    font-weight:500;
  }
  .settings-nav a:hover { border-color:var(--line-strong); color:var(--ink); text-decoration:none; }
  .settings-section { scroll-margin-top:20px; }
  .settings-dirty-hint { margin-right:auto; }

  /* learning map */
  .learning-studio { color:var(--ink); }
  .learning-studio * { box-sizing:border-box; }
  .learning-studio .learning-layout {
    display:grid;
    grid-template-columns:228px minmax(0,1fr);
    gap:20px;
    align-items:start;
  }
  .learning-studio .plan-index { position:sticky; top:18px; display:grid; gap:8px; }
  .learning-studio .plan-tab {
    display:block;
    color:var(--ink);
    padding:12px 14px;
    border:1px solid var(--line);
    border-radius:var(--r-box);
    background:var(--surface);
    transition:border-color .15s ease, background .15s ease;
  }
  .learning-studio .plan-tab:hover { border-color:var(--line-strong); background:var(--surface-2); text-decoration:none; }
  .learning-studio .plan-tab.active {
    background:var(--accent-soft);
    border-color:var(--accent);
    color:var(--accent);
  }
  .learning-studio .plan-tab strong { display:block; font-size:var(--fs-md); font-weight:600; color:inherit; }
  .learning-studio .plan-tab small { display:block; color:var(--ink-2); font-size:var(--fs-xs); margin-top:4px; line-height:1.45; }
  .learning-studio .plan-tab.active small { color:var(--accent); opacity:.85; }
  .learning-studio .learning-map {
    position:relative;
    overflow:hidden;
    border:1px solid var(--line);
    border-radius:var(--r-box);
    background:var(--surface);
  }
  .learning-studio .map-hero {
    display:grid;
    grid-template-columns:minmax(0,1fr) auto;
    gap:24px;
    align-items:center;
    padding:24px 26px 20px;
  }
  .learning-studio .map-eyebrow { display:flex; flex-wrap:wrap; gap:6px; margin-bottom:10px; }
  .learning-studio .map-pill {
    display:inline-flex;
    align-items:center;
    gap:5px;
    border:1px solid var(--line);
    border-radius:999px;
    padding:2px 9px;
    color:var(--ink-2);
    background:var(--surface-2);
    font-size:var(--fs-xs);
    font-weight:600;
  }
  .learning-studio .map-pill.live { background:var(--accent-soft); color:var(--accent); border-color:transparent; }
  .learning-studio .map-name {
    font-size:var(--fs-2xl);
    line-height:1.25;
    margin:0 0 8px;
    max-width:560px;
    letter-spacing:-.02em;
    color:var(--ink);
  }
  .learning-studio .map-topic { color:var(--ink-2); margin:0; max-width:570px; font-size:var(--fs-md); }
  .learning-studio .progress-dial {
    position:relative;
    width:96px;
    height:96px;
    display:grid;
    place-items:center;
    flex:none;
  }
  .learning-studio .progress-ring {
    position:absolute;
    inset:0;
    width:100%;
    height:100%;
    transform:rotate(-90deg);
  }
  .learning-studio .progress-ring-track {
    fill:none;
    stroke:var(--line);
    stroke-width:6;
  }
  .learning-studio .progress-ring-bar {
    fill:none;
    stroke:var(--accent);
    stroke-width:6;
    stroke-linecap:round;
  }
  .learning-studio .progress-value {
    position:relative;
    text-align:center;
    font-size:22px;
    font-weight:700;
    line-height:1;
    color:var(--ink);
    font-variant-numeric:tabular-nums;
  }
  .learning-studio .progress-value small {
    display:block;
    margin-top:4px;
    font-size:11px;
    font-weight:500;
    color:var(--ink-2);
  }
  .learning-studio .map-ribbon {
    display:grid;
    grid-template-columns:repeat(4,minmax(0,1fr));
    border-top:1px solid var(--line);
    border-bottom:1px solid var(--line);
    background:var(--surface-2);
  }
  .learning-studio .ribbon-stat { padding:12px 16px; min-width:0; }
  .learning-studio .ribbon-stat + .ribbon-stat { border-left:1px solid var(--line); }
  .learning-studio .ribbon-stat span { display:block; color:var(--ink-2); font-size:var(--fs-xs); }
  .learning-studio .ribbon-stat strong {
    display:block;
    margin-top:3px;
    font-size:var(--fs-md);
    color:var(--ink);
    white-space:nowrap;
    overflow:hidden;
    text-overflow:ellipsis;
    font-variant-numeric:tabular-nums;
  }
  .learning-studio .map-body { padding:22px 26px 26px; }
  .learning-studio .section-label {
    display:flex;
    align-items:center;
    gap:10px;
    margin:20px 0 12px;
    font-size:var(--fs-xs);
    font-weight:700;
    color:var(--ink-2);
  }
  .learning-studio .map-body > section:first-child .section-label { margin-top:0; }
  .learning-studio .section-label::after { content:""; height:1px; flex:1; background:var(--line); }
  .learning-studio .assessment-card {
    padding:18px 20px;
    border:1px solid var(--line);
    border-left:4px solid var(--accent);
    background:var(--accent-soft);
    border-radius:var(--r-box);
    margin-bottom:20px;
  }
  .learning-studio .assessment-kicker { font-size:var(--fs-xs); font-weight:700; color:var(--accent); margin-bottom:4px; }
  .learning-studio .assessment-card h3 { margin:0 0 6px; font-size:var(--fs-lg); }
  .learning-studio .question-list { margin:10px 0 0; padding-left:20px; }
  .learning-studio .question-list li { margin:6px 0; }
  .learning-studio .profile-grid { display:grid; grid-template-columns:1.1fr .9fr; gap:12px; margin-bottom:20px; }
  .learning-studio .profile-card {
    padding:16px 18px;
    border:1px solid var(--line);
    background:var(--surface-2);
    border-radius:var(--r-box);
  }
  .learning-studio .profile-card.level {
    grid-row:span 2;
    background:var(--surface);
    border-left:4px solid var(--accent);
  }
  .learning-studio .profile-card h3 { font-size:var(--fs-md); margin:0 0 8px; color:var(--ink); }
  .learning-studio .profile-card p { margin:0; font-size:var(--fs-sm); color:var(--ink-2); }
  .learning-studio .profile-level {
    font-size:32px;
    font-weight:700;
    line-height:1.15;
    margin:6px 0 8px;
    color:var(--accent);
    font-variant-numeric:tabular-nums;
  }
  .learning-studio .profile-meta { margin-top:14px; display:flex; gap:6px; flex-wrap:wrap; }
  .learning-studio .profile-meta span {
    padding:2px 8px;
    border:1px solid var(--line);
    border-radius:999px;
    background:var(--surface-2);
    color:var(--ink-2);
    font-size:var(--fs-xs);
  }
  .learning-studio .chip-cloud { display:flex; flex-wrap:wrap; gap:6px; }
  .learning-studio .knowledge-chip {
    padding:2px 8px;
    border-radius:999px;
    font-size:var(--fs-xs);
    font-weight:600;
    background:var(--accent-soft);
    color:var(--accent);
  }
  .learning-studio .knowledge-chip.gap { background:var(--warn-soft); color:var(--warn); }
  .learning-studio .route-note {
    border-left:3px solid var(--accent);
    padding:10px 14px;
    background:var(--accent-soft);
    border-radius:0 var(--r-control) var(--r-control) 0;
    margin-bottom:16px;
    font-size:var(--fs-sm);
    color:var(--ink);
  }
  .learning-studio .route-note strong { display:block; color:var(--accent); margin-bottom:2px; }
  .learning-studio .route-trail { position:relative; margin:0 0 22px; }
  .learning-studio .route-step { display:grid; grid-template-columns:30px minmax(0,1fr) auto; gap:12px; position:relative; padding:0 0 16px; }
  .learning-studio .route-step:last-child { padding-bottom:0; }
  .learning-studio .route-step:not(:last-child)::before {
    content:"";
    position:absolute;
    left:14px;
    top:30px;
    bottom:0;
    width:1px;
    background:var(--line);
  }
  .learning-studio .step-marker {
    width:30px;
    height:30px;
    border-radius:50%;
    display:grid;
    place-items:center;
    z-index:1;
    border:1px solid var(--line-strong);
    background:var(--surface);
    color:var(--ink-2);
    font-size:11px;
    font-weight:700;
  }
  .learning-studio .route-step.active .step-marker {
    background:var(--accent);
    color:#fff;
    border-color:var(--accent);
    box-shadow:0 0 0 4px var(--accent-soft);
  }
  .learning-studio .route-step.completed .step-marker { background:var(--ok); color:#fff; border-color:var(--ok); }
  .learning-studio .step-copy { padding-top:2px; min-width:0; }
  .learning-studio .step-copy strong { display:block; font-size:var(--fs-md); color:var(--ink); }
  .learning-studio .step-copy p { margin:3px 0 0; color:var(--ink-2); font-size:var(--fs-sm); }
  .learning-studio .step-attempts { color:var(--ink-2); font-size:var(--fs-xs); padding-top:5px; white-space:nowrap; font-variant-numeric:tabular-nums; }
  .learning-studio .current-card {
    display:grid;
    grid-template-columns:minmax(0,1fr) auto;
    gap:14px;
    border:1px solid var(--line);
    border-left:3px solid var(--accent);
    background:var(--surface-2);
    padding:14px 16px;
    border-radius:var(--r-box);
    margin-bottom:12px;
  }
  .learning-studio .current-card h3 { margin:0 0 4px; font-size:var(--fs-lg); }
  .learning-studio .current-card p { margin:0; color:var(--ink-2); font-size:var(--fs-sm); }
  .learning-studio .follow-count { align-self:center; color:var(--accent); font-size:var(--fs-xs); font-weight:600; }
  .learning-studio .lesson-sheet {
    overflow:hidden;
    margin:0 0 22px;
    border:1px solid var(--line);
    border-radius:var(--r-box);
    background:var(--surface);
  }
  .learning-studio .lesson-mast {
    display:flex;
    align-items:center;
    justify-content:space-between;
    gap:12px;
    padding:10px 18px;
    border-bottom:1px solid var(--line);
    background:var(--surface-2);
    color:var(--ink-2);
    font-size:var(--fs-xs);
  }
  .learning-studio .lesson-mast strong { color:var(--ink); font-size:var(--fs-sm); }
  .learning-studio .lesson-sequence { color:var(--accent); font-weight:700; }
  .learning-studio .lesson-content { padding:20px 22px 16px; color:var(--ink); font-size:var(--fs-md); line-height:1.75; }
  .learning-studio .lesson-content > :first-child { margin-top:0; padding-top:0; border-top:0; }
  .learning-studio .lesson-content > :last-child { margin-bottom:0; }
  .learning-studio .lesson-content h1,
  .learning-studio .lesson-content h2,
  .learning-studio .lesson-content h3,
  .learning-studio .lesson-content h4 { color:var(--ink); line-height:1.3; }
  .learning-studio .lesson-content h1 { margin:0 0 14px; font-size:var(--fs-xl); }
  .learning-studio .lesson-content h2 { margin:24px 0 8px; padding-top:16px; border-top:1px solid var(--line); font-size:var(--fs-lg); }
  .learning-studio .lesson-content h3 { margin:18px 0 6px; font-size:var(--fs-md); }
  .learning-studio .lesson-content h4 { margin:14px 0 6px; font-size:var(--fs-md); }
  .learning-studio .lesson-content p { margin:0 0 12px; }
  .learning-studio .lesson-content ul,
  .learning-studio .lesson-content ol { margin:6px 0 14px; padding-left:22px; }
  .learning-studio .lesson-content li { margin:4px 0; }
  .learning-studio .lesson-content blockquote {
    margin:14px 0;
    padding:10px 14px;
    border-left:3px solid var(--accent);
    background:var(--accent-soft);
    color:var(--ink);
  }
  .learning-studio .lesson-content blockquote p { margin:0; }
  .learning-studio .lesson-content code,
  .learning-studio .history-copy code {
    padding:1px 5px;
    border-radius:4px;
    background:var(--sidebar);
    font-family:var(--mono);
    font-size:var(--fs-xs);
  }
  .learning-studio .lesson-content pre {
    margin:12px 0 16px;
    padding:14px 16px;
    border-radius:var(--r-control);
    background:var(--surface-2);
    color:var(--ink);
    border:1px solid var(--line);
    overflow:auto;
    font-size:var(--fs-xs);
    line-height:1.6;
  }
  .learning-studio .lesson-content pre code { padding:0; background:transparent; color:inherit; }
  .learning-studio .lesson-content a { color:var(--accent); font-weight:600; text-decoration:underline; text-underline-offset:3px; }
  .learning-studio .lesson-answer {
    display:flex;
    align-items:center;
    justify-content:space-between;
    flex-wrap:wrap;
    gap:10px 14px;
    padding:12px 18px;
    border-top:1px solid var(--line);
    background:var(--surface-2);
    color:var(--ink-2);
    font-size:var(--fs-xs);
  }
  .learning-studio .lesson-answer code { white-space:nowrap; color:var(--accent); }
  .learning-studio .history-stack { display:grid; gap:10px; }
  .learning-studio .history-note {
    border:1px solid var(--line);
    background:var(--surface-2);
    padding:12px 14px;
    border-radius:var(--r-box);
  }
  .learning-studio .history-head { display:flex; justify-content:space-between; gap:10px; font-size:var(--fs-sm); color:var(--ink); }
  .learning-studio .history-head span { color:var(--ink-2); font-size:var(--fs-xs); }
  .learning-studio .history-note p { color:var(--ink-2); font-size:var(--fs-sm); margin:6px 0 0; white-space:pre-wrap; }
  .learning-studio .history-copy { margin-top:8px; color:var(--ink-2); font-size:var(--fs-sm); line-height:1.65; }
  .learning-studio .history-copy h1,
  .learning-studio .history-copy h2,
  .learning-studio .history-copy h3,
  .learning-studio .history-copy h4 { margin:10px 0 4px; color:var(--ink); font-size:var(--fs-md); }
  .learning-studio .history-copy p { margin:4px 0 0; white-space:normal; }
  .learning-studio .history-copy ul,
  .learning-studio .history-copy ol { margin:6px 0 0; padding-left:20px; }
  .learning-studio .history-copy blockquote { margin:6px 0; padding-left:10px; border-left:3px solid var(--accent); }
  .learning-studio .history-copy pre { margin:6px 0; padding:10px; font-size:var(--fs-xs); }
  .learning-studio .material-strip { display:flex; gap:8px; flex-wrap:wrap; margin-bottom:20px; }
  .learning-studio .material-card {
    padding:8px 12px;
    border:1px solid var(--line);
    background:var(--surface-2);
    border-radius:var(--r-control);
    font-size:var(--fs-xs);
    color:var(--ink-2);
  }
  .learning-studio .material-card strong { color:var(--ink); }
  .learning-studio .online-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:10px; margin-bottom:20px; }
  .learning-studio .online-card {
    display:block;
    padding:14px 16px;
    border:1px solid var(--line);
    background:var(--surface-2);
    border-radius:var(--r-box);
    color:var(--ink);
    transition:border-color .15s ease, background .15s ease;
  }
  .learning-studio .online-card:hover { border-color:var(--accent); background:var(--surface); text-decoration:none; }
  .learning-studio .online-meta { display:flex; justify-content:space-between; gap:8px; color:var(--accent); font-size:11px; font-weight:600; }
  .learning-studio .online-card h4 { margin:6px 0 4px; font-size:var(--fs-md); color:var(--ink); }
  .learning-studio .online-card p { margin:0; color:var(--ink-2); font-size:var(--fs-xs); line-height:1.55; }
  .learning-studio .research-query { color:var(--ink-2); font-size:var(--fs-xs); margin:-4px 0 10px; }
  .learning-studio details.plan-settings { margin-top:20px; border-top:1px solid var(--line); padding-top:14px; }
  .learning-studio details.plan-settings summary { cursor:pointer; color:var(--ink-2); font-size:var(--fs-sm); font-weight:600; }
  .learning-studio details.plan-settings summary:hover { color:var(--ink); }
  .learning-studio .settings-sheet {
    margin-top:12px;
    padding:16px;
    border:1px solid var(--line);
    background:var(--surface-2);
    border-radius:var(--r-box);
  }
  .learning-studio .settings-facts {
    display:grid;
    grid-template-columns:repeat(3,minmax(0,1fr));
    gap:8px;
    margin-bottom:14px;
    color:var(--ink-2);
    font-size:var(--fs-xs);
  }

  /* first-run setup (/setup) */
  body.setup-page {
    display:block;
    margin:0;
    min-height:100vh;
    color:var(--ink);
    background:
      radial-gradient(circle at 74% 38%, rgba(196,95,67,.09), transparent 28rem),
      radial-gradient(circle at 86% 18%, rgba(244,201,101,.14), transparent 24rem),
      var(--bg);
  }
  body.setup-page a { color:var(--accent); }
  body.setup-page .shell {
    position:relative;
    width:min(1040px,calc(100% - 36px));
    min-height:100vh;
    margin:auto;
    display:grid;
    grid-template-columns:240px minmax(0,680px);
    gap:64px;
    align-items:center;
    padding:54px 0;
  }
  body.setup-page .brand {
    position:absolute;
    top:28px;
    left:0;
    display:flex;
    align-items:center;
    gap:10px;
    color:var(--ink);
    font-weight:700;
    letter-spacing:-.01em;
    text-decoration:none;
  }
  body.setup-page .brand:hover { text-decoration:none; }
  body.setup-page .brand .homeagent-brand-mark { flex:0 0 auto; }
  body.setup-page .progress { align-self:center; }
  body.setup-page .progress-kicker {
    color:var(--accent);
    font-size:var(--fs-xs);
    font-weight:700;
    margin-bottom:22px;
  }
  body.setup-page .step {
    position:relative;
    display:grid;
    grid-template-columns:28px 1fr;
    gap:12px;
    min-height:56px;
    color:var(--ink-2);
    font-size:var(--fs-sm);
  }
  body.setup-page .step:not(:last-child)::after {
    content:"";
    position:absolute;
    left:13px;
    top:28px;
    bottom:-2px;
    width:1px;
    background:var(--line);
  }
  body.setup-page .node {
    position:relative;
    z-index:1;
    width:28px;
    height:28px;
    display:grid;
    place-items:center;
    border:1px solid var(--line-strong);
    border-radius:50%;
    background:var(--surface);
    color:var(--ink-2);
    font-size:var(--fs-xs);
    font-weight:600;
  }
  body.setup-page .step.done .node { background:var(--accent); color:#fff; border-color:var(--accent); }
  body.setup-page .step.current { color:var(--ink); font-weight:600; }
  body.setup-page .step.current .node {
    border-color:var(--brand-gold);
    background:var(--surface);
    color:var(--accent);
    box-shadow:0 0 0 5px rgba(244,201,101,.32);
  }
  body.setup-page .step-label { padding-top:4px; }
  body.setup-page .stage {
    position:relative;
    background:var(--surface);
    border:1px solid var(--line);
    border-radius:20px;
    padding:clamp(28px,4.5vw,52px);
    box-shadow:0 18px 48px rgba(31,35,40,.07);
    animation:setup-arrive .32s ease-out both;
  }
  body.setup-page .eyebrow {
    color:var(--accent);
    font-size:var(--fs-xs);
    font-weight:700;
    margin-bottom:14px;
  }
  body.setup-page .setup-title {
    margin:0;
    max-width:600px;
    font-size:clamp(2rem,4.4vw,3.3rem);
    line-height:1.12;
    letter-spacing:-.03em;
    font-weight:700;
    color:var(--ink);
  }
  body.setup-page .lede { max-width:560px; margin:18px 0 26px; color:var(--ink-2); font-size:15px; line-height:1.72; }
  body.setup-page .flash {
    padding:10px 14px;
    border-radius:var(--r-box);
    background:var(--accent-soft);
    border:1px solid rgba(169,78,54,.2);
    color:var(--accent);
    font-size:var(--fs-sm);
    margin-bottom:20px;
  }
  body.setup-page .field { display:flex; flex-direction:column; gap:6px; margin:0 0 16px; }
  body.setup-page .field label { font-size:var(--fs-sm); font-weight:600; }
  body.setup-page button,
  body.setup-page .button {
    appearance:none;
    display:inline-flex;
    align-items:center;
    justify-content:center;
    gap:8px;
    min-height:42px;
    border:1px solid transparent;
    border-radius:999px;
    padding:10px 20px;
    font-size:var(--fs-md);
    font-weight:600;
    line-height:1.2;
    cursor:pointer;
    text-decoration:none;
    transition:background .15s ease, border-color .15s ease;
  }
  body.setup-page button:hover,
  body.setup-page .button:hover { text-decoration:none; }
  body.setup-page .primary-action { background:var(--accent); color:#fff; }
  body.setup-page .primary-action:hover { background:var(--accent-hover); filter:none; }
  body.setup-page .secondary-action { color:var(--ink); background:var(--surface); border-color:var(--line-strong); }
  body.setup-page .secondary-action:hover { background:var(--surface-2); filter:none; }
  body.setup-page .actions { display:flex; align-items:center; flex-wrap:wrap; gap:10px; margin-top:22px; }
  body.setup-page .choice-grid { display:grid; grid-template-columns:1fr 1fr; gap:12px; margin:20px 0; }
  body.setup-page .choice { border:1px solid var(--line); border-radius:var(--r-box); padding:16px; background:var(--surface-2); }
  body.setup-page .choice strong { display:block; margin-bottom:4px; }
  body.setup-page .choice small,
  body.setup-page .muted { color:var(--ink-2); font-size:var(--fs-xs); }
  body.setup-page .consent {
    display:grid;
    grid-template-columns:20px 1fr;
    gap:10px;
    align-items:start;
    color:var(--ink-2);
    font-size:var(--fs-xs);
    line-height:1.6;
    margin-bottom:10px;
  }
  body.setup-page .consent input { width:16px; height:16px; margin:2px 0 0; accent-color:var(--accent); }
  body.setup-page .command {
    margin-top:10px;
    padding:10px 12px;
    border-radius:var(--r-control);
    background:#1c2128;
    color:#e6edf3;
    overflow:auto;
    font:12px/1.5 var(--mono);
    user-select:all;
  }
  body.setup-page .path-card {
    margin:20px 0;
    padding:14px 16px;
    border:1px solid var(--line);
    border-radius:var(--r-box);
    background:var(--surface-2);
  }
  body.setup-page .path-label {
    display:block;
    margin-bottom:6px;
    color:var(--accent);
    font-size:var(--fs-xs);
    font-weight:700;
  }
  body.setup-page .path-value {
    display:block;
    overflow-wrap:anywhere;
    font:13px/1.6 var(--mono);
    color:var(--ink);
  }
  body.setup-page .storage-note {
    margin:18px 0 0;
    padding-left:14px;
    border-left:2px solid var(--brand-gold);
    color:var(--ink-2);
    font-size:var(--fs-xs);
    line-height:1.65;
  }
  body.setup-page details { margin-top:24px; padding-top:16px; border-top:1px solid var(--line); }
  body.setup-page summary { cursor:pointer; color:var(--ink-2); font-size:var(--fs-sm); font-weight:600; }
  body.setup-page summary:hover { color:var(--ink); }
  body.setup-page .waiting {
    padding:16px 18px;
    border-radius:var(--r-box);
    background:var(--accent-soft);
    border:1px solid rgba(169,78,54,.2);
  }
  body.setup-page .waiting strong { display:block; margin-bottom:4px; color:var(--ink); }
  body.setup-page .status-list { display:grid; gap:6px; margin:18px 0; }
  body.setup-page .status-row {
    display:flex;
    justify-content:space-between;
    gap:18px;
    padding:10px 0;
    border-bottom:1px solid var(--line);
    font-size:var(--fs-md);
  }
  body.setup-page .status-row span:last-child { color:var(--ink-2); font-size:var(--fs-sm); text-align:right; }
  body.setup-page .trial-examples { padding-left:20px; line-height:1.65; }
  body.setup-page .trial-examples li { margin:10px 0; }
  body.setup-page .trial-examples span { user-select:all; }
  body.setup-page .trial-examples button { min-height:30px; padding:5px 12px; font-size:var(--fs-xs); margin-left:6px; }
  @keyframes setup-arrive { from { opacity:0; transform:translateY(10px); } to { opacity:1; transform:none; } }

  @media (max-width:850px) {
    .learning-studio .learning-layout { grid-template-columns:1fr; }
    .learning-studio .plan-index { position:static; display:flex; overflow:auto; gap:8px; padding-bottom:4px; }
    .learning-studio .plan-tab { min-width:190px; }
  }
  @media (max-width:760px) {
    body.setup-page .shell { display:block; width:min(100% - 24px,680px); padding:82px 0 24px; }
    body.setup-page .progress { margin-bottom:20px; padding:6px 4px; display:flex; overflow:auto; gap:6px; }
    body.setup-page .progress-kicker { display:none; }
    body.setup-page .step { min-height:0; display:flex; align-items:center; white-space:nowrap; }
    body.setup-page .step:not(:last-child)::after { display:none; }
    body.setup-page .step-label { display:none; }
    body.setup-page .step.current .step-label { display:block; padding:0 8px 0 0; }
    body.setup-page .stage { border-radius:16px; }
    body.setup-page .choice-grid { grid-template-columns:1fr; }
  }
  @media (max-width:620px) {
    .learning-studio .map-hero { grid-template-columns:1fr; padding:20px 18px 16px; }
    .learning-studio .progress-dial { width:84px; height:84px; }
    .learning-studio .map-ribbon { grid-template-columns:1fr 1fr; }
    .learning-studio .ribbon-stat:nth-child(3) { border-left:0; border-top:1px solid var(--line); }
    .learning-studio .ribbon-stat:nth-child(4) { border-top:1px solid var(--line); }
    .learning-studio .map-body { padding:18px 16px 22px; }
    .learning-studio .profile-grid,
    .learning-studio .online-grid,
    .learning-studio .settings-facts { grid-template-columns:1fr; }
    .learning-studio .profile-card.level { grid-row:auto; }
    .learning-studio .lesson-content { padding:18px 16px 14px; }
    .learning-studio .lesson-mast,
    .learning-studio .lesson-answer { align-items:flex-start; flex-direction:column; padding-left:16px; padding-right:16px; }
    .learning-studio .lesson-answer code { white-space:normal; }
  }

  @media (max-width:720px) {
    .integration-console .console-head, .integration-console .group-head, .integration-console .integration-progress {
      align-items:flex-start;
      flex-direction:column;
    }
    .dream-metrics { grid-template-columns:repeat(2,minmax(0,1fr)); }
    .dream-run { padding:14px; }
    details.health-component .health-reason { grid-column:1 / -1; }
    .skill-controls { grid-template-columns:1fr; }
    .skill-ledger-head { display:none; }
    .skill-row { grid-template-columns:1fr; gap:8px; }
    .skill-used, .skill-diagnostics { grid-column:1; }
    .task-overview header { gap:8px; margin-bottom:14px; }
    .task-context { gap:4px 12px; }
    .task-history a { min-height:44px; }
    .reminder-list li { grid-template-columns:minmax(0,1fr); gap:6px; }
    .reminder-actions button { min-height:44px; }
    .home-item { align-items:flex-start; flex-direction:column; }
    .home-space-row { flex-wrap:wrap; padding-right:0; }
    .home-space-quick { margin:0 0 10px 16px; }
    .raw-space-name { display:none; }
    .raw-history, .raw-history tbody { display:block; }
    .raw-history thead { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%); }
    .raw-history tbody tr {
      display:grid;
      grid-template-columns:minmax(0,1fr) auto;
      grid-template-areas:"source state" "main main" "time time";
      align-items:center;
      gap:4px 12px;
      padding:12px 14px;
      border-bottom:1px solid var(--line);
    }
    .raw-history tbody tr:last-child { border-bottom:0; }
    .raw-history td { display:block; border:0; padding:0; min-width:0; }
    .raw-history .raw-main { grid-area:main; min-height:44px; }
    .raw-history .raw-source, .raw-history .raw-state, .raw-history .raw-time { width:auto; font-size:var(--fs-xs); }
    .raw-history .raw-source { grid-area:source; }
    .raw-history .raw-state { grid-area:state; justify-self:end; }
    .raw-history .raw-time { grid-area:time; margin-top:4px; }
    .raw-history .raw-title { display:flex; align-items:center; min-height:32px; color:var(--ink); font-size:var(--fs-lg); line-height:1.45; }
    .raw-history .raw-summary { margin:0; font-size:var(--fs-md); }
    .raw-history-pages a { min-height:44px; }
  }
`;
