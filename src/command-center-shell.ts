export const COMMAND_CENTER_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark">
  <meta name="theme-color" content="#090a0c">
  <title>Kimi Crew — Engineering, together</title>
  <link rel="stylesheet" href="/assets/command-center.css">
  <script src="/vendor/livekit-client.js" defer></script>
  <script src="/assets/command-center-websocket.js" defer></script>
  <script src="/assets/command-center.js" defer></script>
</head>
<body data-view="conversation" data-voice-state="disconnected">
  <a class="skip-link" href="#main-content">Skip to workspace</a>
  <div class="background-field" aria-hidden="true"><span></span><span></span><span></span></div>

  <div class="app-shell">
    <aside class="sidebar" aria-label="Workspace navigation">
      <button class="brand" type="button" data-view-target="conversation" aria-label="Kimi Crew home">
        <span class="brand-mark" aria-hidden="true"><svg viewBox="0 0 32 32" fill="none"><path d="M8 7v18M24 7 10 21M15 15l10 10" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
        <span class="brand-copy"><strong>Kimi Crew</strong><small>Engineering, together</small></span>
      </button>

      <nav class="navigation" aria-label="Command center">
        <button class="nav-link active" type="button" data-view-target="conversation" aria-label="Conversation" aria-current="page">
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M20 15a3 3 0 0 1-3 3H9l-5 3V7a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3v8Z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="M8 9h8M8 13h5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>
          <span>Conversation</span>
        </button>
        <button class="nav-link" type="button" data-view-target="tasks" aria-label="Tasks">
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="4" y="3" width="16" height="18" rx="3" stroke="currentColor" stroke-width="1.7"/><path d="m8 9 1.5 1.5L12 8M14 10h3M8 15l1.5 1.5L12 14M14 16h3" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>
          <span>Tasks</span><output id="nav-task-count" class="nav-count" aria-label="Active tasks">0</output>
        </button>
        <button class="nav-link" type="button" data-view-target="agents" aria-label="Agents">
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="5" y="6" width="14" height="13" rx="4" stroke="currentColor" stroke-width="1.7"/><path d="M12 3v3M9 12h.01M15 12h.01M9 16h6M2 11v4M22 11v4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><circle cx="12" cy="3" r="1" fill="currentColor"/></svg>
          <span>Agents</span><output id="nav-agent-count" class="nav-count" aria-label="Running agents">0</output>
        </button>
        <button class="nav-link" type="button" data-view-target="approvals" aria-label="Approvals">
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3 4.5 6v5.5c0 4.6 3.2 7.8 7.5 9.5 4.3-1.7 7.5-4.9 7.5-9.5V6L12 3Z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="m8.5 12 2.2 2.2 4.8-5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>
          <span>Approvals</span><output id="nav-approval-count" class="nav-count attention" aria-label="Pending approvals">0</output>
        </button>
      </nav>

      <div class="sidebar-spacer"></div>
      <button id="new-task-button" class="new-task-button" type="button"><span aria-hidden="true">+</span>New task</button>
      <div class="local-card">
        <span class="presence-dot" aria-hidden="true"></span>
        <div><strong>Local workspace</strong><small>Private by design</small></div>
        <button id="workspace-settings" class="icon-button small" type="button" aria-label="Open workspace connection" title="Workspace connection"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z" stroke="currentColor" stroke-width="1.6"/><path d="M19 13.5v-3l-2-.7a7 7 0 0 0-.7-1.6l.9-1.9-2.1-2.1-1.9.9a7 7 0 0 0-1.7-.7L10.5 2h-3l-.7 2a7 7 0 0 0-1.6.7l-1.9-.9-2.1 2.1.9 1.9a7 7 0 0 0-.7 1.6l-2 .7v3l2 .7a7 7 0 0 0 .7 1.6l-.9 1.9 2.1 2.1 1.9-.9a7 7 0 0 0 1.6.7l.7 2h3l.7-2a7 7 0 0 0 1.7-.7l1.9.9 2.1-2.1-.9-1.9a7 7 0 0 0 .7-1.6l2-.7Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" transform="translate(3 0) scale(.75 1)"/></svg></button>
      </div>
      <p class="sidebar-foot">Independent community project</p>
    </aside>

    <div class="workspace">
      <header class="topbar">
        <div class="workspace-title"><span class="workspace-indicator" aria-hidden="true"></span><span>Java Guy workspace</span></div>
        <div class="topbar-actions">
          <p id="connection-status" class="connection-pill" role="status" aria-live="polite"><span class="status-dot" aria-hidden="true"></span>Connect your workspace</p>
          <button id="topbar-new-task" class="icon-button" type="button" aria-label="Create a new task" title="Create a new task"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 5v14M5 12h14" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg></button>
          <button id="topbar-workspace-settings" class="icon-button" type="button" aria-label="Workspace connection settings" title="Workspace connection settings"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="3" stroke="currentColor" stroke-width="1.6"/><path d="M19 13.5v-3l-2-.7a7 7 0 0 0-.7-1.6l.9-1.9-2.1-2.1-1.9.9a7 7 0 0 0-1.7-.7L10.5 2h-3l-.7 2a7 7 0 0 0-1.6.7l-1.9-.9-2.1 2.1.9 1.9a7 7 0 0 0-.7 1.6l-2 .7v3l2 .7a7 7 0 0 0 .7 1.6l-.9 1.9 2.1 2.1 1.9-.9a7 7 0 0 0 1.6.7l.7 2h3l.7-2a7 7 0 0 0 1.7-.7l1.9.9 2.1-2.1-.9-1.9a7 7 0 0 0 .7-1.6l2-.7Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" transform="translate(3 0) scale(.75 1)"/></svg></button>
          <button id="refresh-workspace" class="icon-button" type="button" aria-label="Refresh tasks and approvals" title="Refresh workspace"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/><path d="M6.1 8.1A7 7 0 0 1 18.8 10M5.2 14a7 7 0 0 0 12.7 1.9" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg></button>
        </div>
      </header>

      <main id="main-content">
        <section id="connection-panel" class="connection-panel" aria-labelledby="workspace-heading">
          <div class="connection-copy"><span class="section-kicker">Your machine. Your rules.</span><h2 id="workspace-heading">Connect to your crew</h2><p>Paste the local bearer token printed with your server configuration. It stays in this tab.</p><div class="remember-workspace"><input id="remember-workspace" type="checkbox" checked><label for="remember-workspace">Keep this tab connected on reload</label></div></div>
          <form id="connection-form" class="connection-form">
            <div class="field grow"><label for="bearer-token">Workspace bearer token</label><input id="bearer-token" name="bearerToken" type="password" autocomplete="off" required aria-describedby="token-help" placeholder="Paste your local token"><small id="token-help">Never added to the URL or persistent browser storage.</small></div>
            <button id="connect-workspace" class="primary-button" type="submit">Connect workspace<span aria-hidden="true">→</span></button>
          </form>
        </section>

        <section id="conversation" class="app-view conversation-view" aria-labelledby="conversation-heading">
          <div class="conversation-layout">
            <div class="conversation-main">
              <div class="hero-heading">
                <div class="hero-copy"><p class="section-kicker"><span class="tiny-spark" aria-hidden="true">✦</span>Your engineering crew</p><h1 id="conversation-heading">Let’s ship something great.</h1><p>Talk naturally. Java Guy will keep up with the work.</p></div>
                <output id="voice-turn-mode" class="mode-chip" aria-live="polite">Hands-free conversation</output>
              </div>

              <div id="quick-prompts" class="quick-prompts" aria-label="Suggested tasks">
                <button type="button" data-prompt="Investigate a bug and establish a failing baseline before fixing it."><span aria-hidden="true">⌁</span>Investigate a bug</button>
                <button type="button" data-prompt="Build a small, testable feature with clear acceptance criteria."><span aria-hidden="true">✦</span>Build a feature</button>
                <button type="button" data-prompt="Review the current change for correctness, scope, and missing verification."><span aria-hidden="true">✓</span>Review a change</button>
              </div>

              <div class="conversation-scroll" id="conversation-scroll">
                <div id="conversation-history" class="conversation-history" aria-label="Conversation history"></div>
                <div id="conversation-task-events" class="conversation-history task-events" aria-label="Task progress"></div>
                <div id="current-exchange" class="current-exchange">
                  <article id="current-user-message" class="message user-message current-user-message" hidden>
                    <div class="message-meta"><span>You</span><span class="message-time">Voice</span></div>
                    <p id="interim-transcript" class="interim-transcript" aria-live="polite">Your live transcript will appear here.</p>
                    <p id="final-transcript" class="final-transcript" aria-live="assertive"></p>
                  </article>
                  <article class="message crew-message current-crew-message">
                    <div class="message-meta"><span class="crew-glyph" aria-hidden="true">K</span><span>Java Guy</span><span class="message-badge">Crew</span></div>
                    <p id="voice-response" class="voice-response" aria-live="polite">I’m ready when you are. Tell me what you want to build.</p>
                  </article>
                </div>
                <div id="voice-playback" class="voice-playback" aria-label="Crew voice playback"></div>
              </div>

              <form id="task-form" class="task-composer">
                <div id="composer-context" class="composer-context" hidden><span><span class="presence-dot" aria-hidden="true"></span>Steering selected task</span><button id="clear-task-selection" type="button">Start a new task instead</button></div>
                <div class="composer-box"><label for="task-objective" class="sr-only">Describe a new task</label><textarea id="task-objective" name="objective" rows="2" required placeholder="Describe an outcome, a bug, or an idea…"></textarea><div class="composer-bottom"><span class="composer-hint">Enter to send · Shift + Enter for a new line</span><div class="composer-actions"><button id="composer-voice" class="composer-voice" type="button" aria-label="Start live voice conversation" title="Start live voice conversation"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="8" y="3" width="8" height="12" rx="4" stroke="currentColor" stroke-width="1.6"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3M9 21h6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg></button><button id="create-task" class="send-button" type="submit"><span id="create-task-label">Send to crew</span><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="m5 12 14-7-4 14-3-6-7-1Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg></button></div></div></div>
                <p id="task-intake-status" class="inline-status" role="status" aria-live="polite"></p>
                <details class="advanced-details"><summary>Repository scope</summary><div class="advanced-content"><p>The configured server allowlist remains authoritative.</p><div class="form-grid"><div class="field"><label for="repository-id">Repository ID</label><input id="repository-id" name="repositoryId" required autocomplete="off"></div><div class="field"><label for="repository-root">Repository root</label><input id="repository-root" name="repositoryRoot" required autocomplete="off" spellcheck="false"></div><div class="field"><label for="repository-branch">Default branch</label><input id="repository-branch" name="defaultBranch" required value="main" autocomplete="off"></div><div class="field"><label for="repository-paths">Writable paths</label><input id="repository-paths" name="writablePaths" required value="**" autocomplete="off" aria-describedby="paths-help"><small id="paths-help">Separate glob patterns with commas.</small></div></div></div></details>
              </form>
            </div>

            <aside class="conversation-rail" aria-label="Conversation context">
              <section class="rail-card active-work-card"><div class="rail-heading"><span class="section-kicker">Current work</span><span id="context-state" class="state-pill">New task</span></div><h2 id="conversation-task-summary">A fresh piece of work</h2><p id="conversation-task-detail">Your next message will create a task. Select existing work to steer it instead.</p><ol id="conversation-journey" class="journey-list" aria-label="Delivery progress"><li data-journey="specification"><span>1</span><div><strong>Define</strong><small>Outcome and acceptance criteria</small></div></li><li data-journey="implementation"><span>2</span><div><strong>Build</strong><small>Isolated Kimi implementation</small></div></li><li data-journey="verification"><span>3</span><div><strong>Verify</strong><small>Independent checks and review</small></div></li><li data-journey="delivery"><span>4</span><div><strong>Deliver</strong><small>Approved commit and pull request</small></div></li></ol><button id="open-selected-task" class="secondary-button full" type="button" disabled>Open task details<span aria-hidden="true">→</span></button></section>
              <section id="conversation-next-card" class="rail-card next-action-card" hidden><span class="section-kicker">Next step</span><h2 id="conversation-next-title">Your decision is needed</h2><p id="conversation-next-detail"></p><button id="conversation-next-button" class="primary-button full" type="button">Review request<span aria-hidden="true">→</span></button></section>
              <section id="conversation-agents-card" class="rail-card live-agents-card" hidden><div class="rail-heading"><span class="section-kicker">Crew activity</span><span class="live-label"><span class="presence-dot" aria-hidden="true"></span>Live</span></div><div id="conversation-agents" class="conversation-agents"></div></section>
              <section class="rail-card voice-card"><div class="rail-heading"><span class="section-kicker">Live conversation</span><span class="voice-ready-label">Voice + text</span></div><div class="voice-stage">
                <div class="orb-wrap">
                  <div class="orb-halo" aria-hidden="true"></div>
                  <div class="orb-ring ring-one" aria-hidden="true"></div>
                  <div class="orb-ring ring-two" aria-hidden="true"></div>
                  <button id="push-to-talk" class="voice-orb" type="button" disabled aria-keyshortcuts="Space V" aria-describedby="push-help">
                    <span class="orb-fluid" aria-hidden="true"></span><span class="orb-shine" aria-hidden="true"></span>
                    <svg class="mic-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="8" y="3" width="8" height="12" rx="4" stroke="currentColor" stroke-width="1.6"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3M9 21h6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
                    <span id="push-to-talk-label">Start talking</span>
                  </button>
                </div>
                <div class="voice-caption"><div class="voice-wave" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i><i></i></div><p id="voice-status" class="voice-status" role="status" aria-live="polite">Voice connects automatically with your workspace.</p></div>
                <p id="push-help" class="voice-help">Click once, then speak naturally. Click again to end the conversation.</p>
                <div class="voice-secondary-actions"><button id="connect-voice" class="text-button" type="button">Connect voice</button><button id="disconnect-voice" class="text-button" type="button" disabled>Disconnect</button><button id="cancel-turn" class="text-button" type="button" disabled>Cancel turn <kbd>esc</kbd></button><button id="interrupt-playback" class="text-button" type="button" disabled>Stop speaking</button></div>
              </div></section>
              <details class="rail-card diagnostics-card"><summary>Voice & diagnostics</summary><div class="advanced-content"><p id="stt-provider-disclosure">Speech-to-text provider: OpenAI, configured and run by Kimi Crew through the selected WebSocket or LiveKit transport.</p><div class="field"><label for="voice-task-id">Voice task ID</label><input id="voice-task-id" autocomplete="off" placeholder="Uses selected task when blank"></div><div class="field" id="livekit-agent-field"><label for="voice-agent-identity">LiveKit agent identity</label><input id="voice-agent-identity" autocomplete="off" placeholder="Auto-discover the agent" aria-describedby="agent-identity-help"><small id="agent-identity-help">Optional LiveKit RPC destination.</small></div><div class="field checkbox-field"><input id="visual-output-mode" type="checkbox"><label for="visual-output-mode">Voice in, visual out</label></div><dl class="details compact"><div><dt>Transport</dt><dd id="voice-transport">Not connected</dd></div><div><dt>Voice URL</dt><dd id="voice-url">Not connected</dd></div><div><dt>Session</dt><dd id="voice-room">Not connected</dd></div><div><dt>Identity</dt><dd id="voice-identity">Not connected</dd></div></dl><section class="latency-panel" aria-labelledby="latency-heading"><h3 id="latency-heading">Voice latency</h3><ol id="latency-stages"><li data-stage="capture"><span>Capture</span><strong>Idle</strong></li><li data-stage="transcript"><span>Transcript</span><strong>Idle</strong></li><li data-stage="crew"><span>Crew</span><strong>Idle</strong></li><li data-stage="response"><span>Response</span><strong>Idle</strong></li><li data-stage="playback"><span>Playback</span><strong>Idle</strong></li></ol><p id="latency-detail" class="inline-status" role="status" aria-live="polite">No voice activity</p></section></div></details>
            </aside>
          </div>
        </section>

        <section id="tasks" class="app-view" aria-labelledby="tasks-heading" hidden>
          <div class="page-heading"><div><p class="section-kicker">Work in progress</p><h1 id="tasks-heading">Tasks</h1><p>Inspect progress, steer active work, and review the evidence.</p></div><button id="tasks-new-task" class="primary-button" type="button">Create task<span aria-hidden="true">＋</span></button></div>
          <div class="metric-grid"><article><span>Active</span><strong id="metric-active">0</strong><small>Moving through the crew</small></article><article><span>Awaiting you</span><strong id="metric-awaiting">0</strong><small>Decisions or clarification</small></article><article><span>Blocked</span><strong id="metric-blocked">0</strong><small>Needs attention</small></article><article><span>Completed</span><strong id="metric-completed">0</strong><small>Finished work</small></article></div>
          <div class="toolbar"><div class="search-field"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="11" cy="11" r="6" stroke="currentColor" stroke-width="1.7"/><path d="m16 16 4 4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg><label for="task-search" class="sr-only">Search tasks</label><input id="task-search" type="search" placeholder="Search tasks…" autocomplete="off"></div><div class="field compact-field"><label for="task-filter" class="sr-only">Filter tasks</label><select id="task-filter"><option value="all">All tasks</option><option value="active">Active</option><option value="awaiting">Awaiting me</option><option value="blocked">Blocked</option><option value="completed">Completed</option></select></div></div>
          <div class="task-browser">
            <section class="task-collection" aria-label="Task list"><div class="task-groups"><section aria-labelledby="active-heading" class="task-group" data-task-group="active"><div class="group-heading"><h2 id="active-heading">Active</h2><span id="active-group-count">0</span></div><ul id="active-tasks" class="task-list" aria-live="polite"><li class="empty">No active tasks</li></ul></section><section aria-labelledby="awaiting-heading" class="task-group" data-task-group="awaiting"><div class="group-heading"><h2 id="awaiting-heading">Awaiting you</h2><span id="awaiting-group-count">0</span></div><ul id="awaiting-tasks" class="task-list" aria-live="polite"><li class="empty">You’re all clear</li></ul></section><section aria-labelledby="blocked-heading" class="task-group" data-task-group="blocked"><div class="group-heading"><h2 id="blocked-heading">Blocked</h2><span id="blocked-group-count">0</span></div><ul id="blocked-tasks" class="task-list" aria-live="polite"><li class="empty">No blocked tasks</li></ul></section><section aria-labelledby="recent-heading" class="task-group" data-task-group="recent"><div class="group-heading"><h2 id="recent-heading">Recently finished</h2><span id="recent-group-count">0</span></div><ul id="recent-tasks" class="task-list" aria-live="polite"><li class="empty">No recently finished tasks</li></ul></section></div><p id="task-search-empty" class="large-empty" hidden>No tasks match this search.</p></section>
            <section id="task-inspector" class="task-inspector" aria-labelledby="status-heading"><div id="task-inspector-empty" class="inspector-empty"><span class="empty-icon" aria-hidden="true">⌁</span><h2>Select a task</h2><p>Choose work from the list to see its state, specification, timeline, and evidence.</p></div><div id="task-inspector-content" hidden><div class="inspector-heading"><div><p id="selected-task-state" class="state-pill">Intake</p><h2 id="status-heading">Task details</h2></div><button id="talk-to-task" class="icon-button" type="button" aria-label="Talk about selected task" title="Talk about this task"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="8" y="3" width="8" height="12" rx="4" stroke="currentColor" stroke-width="1.6"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg></button></div><p id="selected-task-summary" class="selected-summary"></p><div class="task-quick-actions"><button id="quick-status" class="secondary-button" type="button">Refresh status</button><button id="quick-cancel" class="danger-button" type="button">Cancel task</button></div><dl id="task-details" class="details task-meta" aria-live="polite"></dl><section class="inspector-section"><div class="section-title-row"><h3>Agents</h3><button id="task-view-agents" class="text-link" type="button">View all<span aria-hidden="true">→</span></button></div><div id="task-workers" class="task-workers"><p class="muted">No workers have started for this task.</p></div></section><section class="inspector-section"><h3>Specification</h3><div id="task-specification"><p class="muted">No specification has been submitted yet.</p></div></section><section class="inspector-section"><h3>Activity</h3><ol id="task-timeline" class="timeline"><li class="muted">No activity recorded.</li></ol></section><section class="inspector-section"><h3>Evidence</h3><ul id="task-evidence" class="evidence-list"><li class="muted">No evidence recorded yet.</li></ul></section><section id="task-completion-section" class="inspector-section" hidden><h3>Completion report</h3><div id="task-completion"></div></section><details class="technical-details"><summary>Technical details</summary><dl id="task-technical-details" class="details"></dl></details><form id="steering-form" class="steering-form"><input id="steering-task-id" name="taskId" required readonly hidden><div class="steering-intents" role="group" aria-label="Steering command"><button type="button" data-steering-intent="steer" class="selected">Steer now</button><button type="button" data-steering-intent="queue">Queue</button><button type="button" data-steering-intent="status">Status</button></div><div class="field"><label for="steering-intent">Command</label><select id="steering-intent" name="intent" class="sr-only"><option value="steer">Steer now</option><option value="queue">Queue instruction</option><option value="status">Request status</option><option value="cancel">Cancel task</option></select></div><div class="field"><label for="steering-instruction">Instruction or reason</label><textarea id="steering-instruction" name="instruction" rows="3" aria-describedby="steering-help" placeholder="What should Java Guy do differently?"></textarea><small id="steering-help">Required for steer and queue. Status needs no instruction.</small></div><button id="send-steering" class="primary-button full" type="submit">Send instruction<span aria-hidden="true">→</span></button><p id="steering-status" class="inline-status" role="status" aria-live="polite"></p></form></div></section>
          </div>
        </section>

        <section id="agents" class="app-view" aria-labelledby="agents-heading" hidden>
          <div class="page-heading"><div><p class="section-kicker">Your crew at work</p><h1 id="agents-heading">Agents</h1><p>Follow each worker from assignment to verified result.</p></div><span class="live-chip"><span class="presence-dot" aria-hidden="true"></span>Live activity</span></div>
          <div class="metric-grid agent-metrics"><article><span>Working now</span><strong id="metric-agents-active">0</strong><small>Active isolated sessions</small></article><article><span>Implementing</span><strong id="metric-agents-implementation">0</strong><small>Building bounded changes</small></article><article><span>Reviewing</span><strong id="metric-agents-review">0</strong><small>Independent inspection</small></article><article><span>Finished</span><strong id="metric-agents-finished">0</strong><small>Results preserved</small></article></div>
          <div class="toolbar"><div class="search-field"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="11" cy="11" r="6" stroke="currentColor" stroke-width="1.7"/><path d="m16 16 4 4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg><label for="agent-search" class="sr-only">Search agents</label><input id="agent-search" type="search" placeholder="Search by task or role…" autocomplete="off"></div><div class="field compact-field"><label for="agent-filter" class="sr-only">Filter agents</label><select id="agent-filter"><option value="all">All agents</option><option value="active">Working now</option><option value="finished">Finished</option></select></div></div>
          <div class="agent-browser">
            <section class="agent-collection" aria-label="Worker list"><div class="group-heading"><h2>Worker sessions</h2><span id="agent-list-count">0</span></div><ul id="agent-list" class="agent-list" aria-live="polite"><li class="large-empty">No agents have started yet.</li></ul><p id="agent-search-empty" class="large-empty" hidden>No agents match this search.</p></section>
            <section id="agent-detail" class="agent-detail" aria-labelledby="agent-detail-heading"><div id="agent-detail-empty" class="inspector-empty"><span class="empty-icon" aria-hidden="true">◎</span><h2>See the crew in motion</h2><p>Worker sessions, current steps, tool activity, and results will appear here as orchestration runs.</p></div><div id="agent-detail-content" hidden><div class="agent-detail-heading"><div class="agent-identity"><span id="agent-detail-avatar" class="agent-avatar" aria-hidden="true">I</span><div><p id="agent-detail-status" class="worker-status">Running</p><h2 id="agent-detail-heading">Implementation worker</h2></div></div><span id="agent-elapsed" class="elapsed-chip">0:00</span></div><p id="agent-objective" class="selected-summary"></p><div class="agent-task-context"><span class="section-kicker">Working on</span><strong id="agent-task-objective"></strong><button id="agent-open-task" class="text-link" type="button">Open task<span aria-hidden="true">→</span></button></div><dl id="agent-meta" class="details task-meta"></dl><section class="inspector-section agent-activity-section"><div class="section-title-row"><h3>Live activity</h3><span id="agent-activity-count" class="muted"></span></div><ol id="agent-activity" class="timeline agent-activity"></ol></section><section id="agent-result-section" class="inspector-section" hidden><h3>Worker result</h3><p id="agent-result-summary" class="agent-result-summary"></p><div id="agent-result-details"></div></section><details class="technical-details"><summary>Technical details</summary><dl id="agent-technical-details" class="details"></dl></details></div></section>
          </div>
        </section>

        <section id="approvals" class="app-view" aria-labelledby="approvals-heading" hidden>
          <div class="page-heading"><div><p class="section-kicker">Human in control</p><h1 id="approvals-heading">Approvals</h1><p>Review the exact action and context before making a decision.</p></div><span class="security-chip"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="5" y="10" width="14" height="11" rx="3" stroke="currentColor" stroke-width="1.6"/><path d="M8 10V7a4 4 0 0 1 8 0v3" stroke="currentColor" stroke-width="1.6"/></svg>Typed decisions only</span></div>
          <div class="approval-browser"><section class="approval-collection"><div class="approval-section-heading"><h2>Waiting for you</h2><span id="pending-approval-count">0</span></div><ul id="pending-approvals" class="approval-list" aria-live="polite"><li class="large-empty">Nothing needs your decision.</li></ul><details class="approval-history-disclosure"><summary><span>Decision history</span><span id="approval-history-count">0</span></summary><ul id="approval-history" class="approval-list history-list"><li class="empty">No previous decisions</li></ul></details></section><section id="approval-detail" class="approval-detail"><div id="approval-detail-empty" class="inspector-empty"><span class="empty-icon shield" aria-hidden="true">✓</span><h2>Your call, with full context</h2><p>Select a pending request to inspect its task, action, and material details.</p></div><div id="approval-detail-content" hidden><div class="approval-detail-top"><span id="approval-kind" class="approval-kind">Specification</span><span id="approval-requested" class="muted"></span></div><h2 id="approval-title">Review request</h2><p id="approval-task-objective" class="selected-summary"></p><button id="approval-open-task" class="text-link" type="button">Open related task<span aria-hidden="true">→</span></button><section class="approval-context-section"><h3>Action context</h3><dl id="approval-context-list" class="details"></dl><pre id="approval-context" class="approval-context" hidden></pre></section><details class="technical-details"><summary>Verification details</summary><dl class="details"><div><dt>Requested by</dt><dd id="approval-requested-by"></dd></div><div><dt>Action digest</dt><dd id="approval-action-digest" class="mono"></dd></div><div><dt>Approval ID</dt><dd id="approval-technical-id" class="mono"></dd></div></dl></details><form id="approval-form" class="approval-form" hidden><input id="approval-id" name="approvalId" required readonly hidden><div class="decision-prompt"><strong>What’s your decision?</strong><p>Approval applies only to the action and digest shown above.</p></div><div class="decision-buttons"><button id="choose-approve" type="button" data-approval-choice="APPROVED" aria-pressed="true"><span aria-hidden="true">✓</span>Approve</button><button id="choose-reject" type="button" data-approval-choice="REJECTED" aria-pressed="false"><span aria-hidden="true">×</span>Reject</button></div><div class="field sr-only"><label for="approval-decision">Decision</label><select id="approval-decision" name="decision"><option value="APPROVED">Approve</option><option value="REJECTED">Reject</option></select></div><div class="field"><label for="approval-note">Decision note <span>Optional</span></label><textarea id="approval-note" name="note" rows="3" placeholder="Add reasoning for the audit trail"></textarea></div><button id="submit-approval" class="primary-button full approve" type="submit">Confirm approval</button><p id="approval-status" class="inline-status" role="status" aria-live="polite"></p></form></div></section></div>
        </section>
      </main>
      <footer><span class="presence-dot" aria-hidden="true"></span>Local-first<span>·</span>Evidence before done<span>·</span>Human approval for irreversible actions</footer>
    </div>
  </div>
  <div id="toast" class="toast" role="status" aria-live="polite" hidden></div>
</body>
</html>
`;

export const COMMAND_CENTER_CSS = `
:root {
  color-scheme: dark;
  --bg: #090a0c;
  --sidebar: rgba(12, 13, 16, .9);
  --surface: rgba(20, 22, 27, .76);
  --surface-solid: #14161b;
  --surface-raised: #1a1d23;
  --text: #f4f5f2;
  --muted: #9a9da6;
  --faint: #666b75;
  --line: rgba(255, 255, 255, .075);
  --line-strong: rgba(255, 255, 255, .14);
  --accent: #c6f6a1;
  --accent-strong: #a8e977;
  --accent-ink: #15200d;
  --violet: #ab9bf8;
  --blue: #8cb7ff;
  --danger: #ff9e9e;
  --warning: #f4cb7c;
  --focus: #d8ffb9;
  --radius-xl: 28px;
  --radius-lg: 22px;
  --radius-md: 16px;
  --radius-sm: 12px;
  font-family: Inter, ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-synthesis: none;
  line-height: 1.5;
}
* { box-sizing: border-box; }
html { scroll-behavior: smooth; }
body { margin: 0; min-width: 320px; min-height: 100vh; background: var(--bg); color: var(--text); -webkit-font-smoothing: antialiased; }
button, input, textarea, select { font: inherit; }
button, a, input, textarea, select, summary { -webkit-tap-highlight-color: transparent; }
button { cursor: pointer; }
button:disabled { cursor: not-allowed; opacity: .38; }
a { color: inherit; text-decoration: none; }
button, input, textarea, select { min-height: 44px; }
:focus-visible { outline: 2px solid var(--focus); outline-offset: 3px; }
::selection { background: rgba(198, 246, 161, .24); }
[hidden] { display: none !important; }
.sr-only { position: absolute !important; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
.skip-link { position: fixed; left: 1rem; top: -5rem; z-index: 100; padding: .8rem 1rem; border-radius: 10px; background: var(--accent); color: var(--accent-ink); }
.skip-link:focus { top: 1rem; }
.background-field { position: fixed; inset: 0; overflow: hidden; pointer-events: none; z-index: -1; background-image: linear-gradient(rgba(255,255,255,.012) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,.012) 1px, transparent 1px); background-size: 64px 64px; mask-image: linear-gradient(to bottom, black, transparent 80%); }
.background-field span { position: absolute; border-radius: 50%; filter: blur(120px); opacity: .11; animation: ambient-drift 18s ease-in-out infinite alternate; }
.background-field span:nth-child(1) { width: 46rem; height: 46rem; top: -28rem; right: -4rem; background: #9b7bff; }
.background-field span:nth-child(2) { width: 32rem; height: 32rem; bottom: -22rem; left: 25%; background: #7edb9a; animation-delay: -6s; }
.background-field span:nth-child(3) { width: 24rem; height: 24rem; top: 35%; left: 20%; background: #598cff; opacity: .035; animation-delay: -12s; }
.app-shell { display: grid; grid-template-columns: 238px minmax(0, 1fr); min-height: 100vh; }
.sidebar { position: sticky; top: 0; height: 100vh; display: flex; flex-direction: column; padding: 26px 16px 20px; background: var(--sidebar); border-right: 1px solid var(--line); backdrop-filter: blur(26px); z-index: 5; }
.brand { display: flex; align-items: center; gap: 12px; width: 100%; min-height: 52px; padding: 0 8px; margin-bottom: 32px; border: 0; background: transparent; color: var(--text); text-align: left; }
.brand-mark { display: grid; place-items: center; flex: 0 0 auto; width: 38px; height: 38px; border-radius: 12px; background: var(--accent); color: var(--accent-ink); box-shadow: 0 8px 32px rgba(178, 238, 131, .13); }
.brand-mark svg { width: 25px; height: 25px; }
.brand-copy strong, .brand-copy small { display: block; }
.brand-copy strong { font-size: 15px; letter-spacing: -.025em; }
.brand-copy small { margin-top: 1px; color: var(--faint); font-size: 10px; }
.navigation { display: grid; gap: 5px; }
.nav-link { display: flex; align-items: center; gap: 12px; width: 100%; min-height: 46px; padding: 0 12px; border: 1px solid transparent; border-radius: 12px; background: transparent; color: var(--muted); font-size: 12px; font-weight: 560; text-align: left; transition: color .2s, background .2s, border-color .2s, transform .2s; }
.nav-link > svg { width: 19px; height: 19px; flex: 0 0 auto; color: var(--faint); transition: color .2s; }
.nav-link:hover { color: var(--text); background: rgba(255,255,255,.035); transform: translateX(2px); }
.nav-link.active { border-color: rgba(198,246,161,.12); background: linear-gradient(90deg, rgba(198,246,161,.09), rgba(198,246,161,.035)); color: var(--accent); }
.nav-link.active > svg { color: var(--accent); }
.nav-count { min-width: 22px; margin-left: auto; padding: 1px 6px; border-radius: 999px; background: rgba(255,255,255,.06); color: var(--muted); font-size: 9px; text-align: center; }
.nav-count.attention:not(:empty) { color: var(--text); }
.nav-count.attention.has-items { background: var(--accent); color: var(--accent-ink); }
.sidebar-spacer { flex: 1; }
.new-task-button { display: flex; align-items: center; justify-content: center; gap: 9px; min-height: 42px; margin: 0 4px 14px; border: 1px solid var(--line-strong); border-radius: 12px; background: rgba(255,255,255,.035); color: var(--text); font-size: 11px; font-weight: 600; transition: .2s; }
.new-task-button span { color: var(--accent); font-size: 18px; font-weight: 400; }
.new-task-button:hover { border-color: rgba(198,246,161,.3); background: rgba(198,246,161,.06); }
.local-card { display: flex; align-items: center; gap: 9px; padding: 12px 10px; border: 1px solid var(--line); border-radius: 13px; background: rgba(255,255,255,.02); }
.local-card > div { min-width: 0; flex: 1; }
.local-card strong, .local-card small { display: block; }
.local-card strong { font-size: 11px; font-weight: 600; }
.local-card small { margin-top: 2px; color: var(--faint); font-size: 9px; }
.presence-dot, .status-dot { display: inline-block; flex: 0 0 auto; width: 6px; height: 6px; border-radius: 50%; background: var(--accent); box-shadow: 0 0 12px rgba(198,246,161,.4); }
.sidebar-foot { margin: 12px 8px 0; color: var(--faint); font-size: 9px; }
.workspace { min-width: 0; }
.topbar { position: sticky; top: 0; z-index: 4; display: flex; justify-content: space-between; align-items: center; min-height: 64px; padding: 0 clamp(20px, 3vw, 44px); border-bottom: 1px solid var(--line); background: rgba(9,10,12,.72); backdrop-filter: blur(24px); }
.workspace-title { display: flex; align-items: center; gap: 9px; color: var(--muted); font-size: 11px; font-weight: 550; }
.workspace-indicator { width: 7px; height: 7px; border: 1px solid var(--faint); border-radius: 2px; transform: rotate(45deg); }
.topbar-actions { display: flex; align-items: center; gap: 10px; }
.connection-pill { display: flex; align-items: center; gap: 8px; margin: 0 8px 0 0; color: var(--muted); font-size: 10px; }
.connection-pill .status-dot { width: 5px; height: 5px; background: var(--faint); box-shadow: none; }
.connection-pill[data-state="connected"] { color: var(--accent); }
.connection-pill[data-state="connected"] .status-dot { background: var(--accent); box-shadow: 0 0 12px rgba(198,246,161,.45); }
.connection-pill[data-state="error"] { color: var(--danger); }
.icon-button { display: grid; place-items: center; width: 38px; min-height: 38px; padding: 0; border: 1px solid var(--line); border-radius: 11px; background: rgba(255,255,255,.018); color: var(--muted); transition: .2s; }
.icon-button svg { width: 17px; height: 17px; }
.icon-button.small { width: 28px; min-height: 28px; border: 0; background: transparent; }
.icon-button.small svg { width: 15px; height: 15px; }
.icon-button:hover { border-color: var(--line-strong); background: rgba(255,255,255,.05); color: var(--text); }
main { width: min(100%, 1500px); margin: 0 auto; padding: 30px clamp(20px, 3vw, 44px) 44px; }
.connection-panel { display: flex; align-items: center; gap: 28px; margin-bottom: 24px; padding: 20px 22px; border: 1px solid rgba(198,246,161,.17); border-radius: var(--radius-md); background: linear-gradient(110deg, rgba(198,246,161,.065), rgba(171,155,248,.035)); animation: view-in .4s ease both; }
.connection-copy { max-width: 360px; }
.connection-copy h2 { margin: 5px 0; font-size: 17px; letter-spacing: -.025em; }
.connection-copy p { margin: 0; color: var(--muted); font-size: 11px; }
.remember-workspace { display: flex; align-items: center; gap: 7px; margin-top: 10px; }
.remember-workspace input { width: 14px; min-height: 14px; margin: 0; accent-color: var(--accent); }
.remember-workspace label { font-size: 10px; }
.connection-form { display: flex; flex: 1; align-items: flex-end; gap: 12px; }
.app-view { animation: view-in .35s cubic-bezier(.2,.75,.25,1) both; }
.section-kicker { margin: 0; color: var(--accent); font-size: 9px; font-weight: 700; letter-spacing: .16em; text-transform: uppercase; }
.tiny-spark { margin-right: 5px; }
.conversation-layout { display: grid; grid-template-columns: minmax(0, 1fr) 280px; gap: 22px; align-items: start; }
.conversation-main { position: relative; min-width: 0; overflow: hidden; border: 1px solid var(--line); border-radius: var(--radius-xl); background: linear-gradient(145deg, rgba(23,25,32,.82), rgba(14,16,20,.86)); box-shadow: 0 30px 100px rgba(0,0,0,.16); backdrop-filter: blur(20px); }
.conversation-main::before { content: ""; position: absolute; width: 70%; height: 220px; left: 15%; top: 80px; background: radial-gradient(ellipse, rgba(143,116,226,.09), transparent 68%); pointer-events: none; }
.hero-heading { position: relative; display: flex; justify-content: space-between; gap: 20px; padding: 30px 34px 0; }
.hero-copy h1, .page-heading h1 { margin: 8px 0 6px; font-size: clamp(28px, 3vw, 42px); font-weight: 570; letter-spacing: -.045em; line-height: 1.1; }
.hero-copy > p:last-child, .page-heading > div > p:last-child { margin: 0; color: var(--muted); font-size: 12px; }
.mode-chip, .security-chip { align-self: flex-start; display: inline-flex; align-items: center; gap: 7px; padding: 6px 10px; border: 1px solid var(--line); border-radius: 999px; color: var(--muted); background: rgba(255,255,255,.025); font-size: 9px; white-space: nowrap; }
.mode-chip::before { content: ""; width: 5px; height: 5px; border-radius: 50%; background: var(--violet); box-shadow: 0 0 9px rgba(171,155,248,.4); }
.quick-prompts { position: relative; display: flex; flex-wrap: wrap; gap: 8px; padding: 20px 34px 0; }
.quick-prompts button { display: flex; align-items: center; gap: 7px; min-height: 32px; padding: 0 11px; border: 1px solid var(--line); border-radius: 9px; background: rgba(255,255,255,.022); color: var(--muted); font-size: 10px; transition: .2s; }
.quick-prompts button span { color: var(--faint); }
.quick-prompts button:hover { border-color: var(--line-strong); background: rgba(255,255,255,.05); color: var(--text); transform: translateY(-1px); }
.voice-stage { position: relative; display: grid; justify-items: center; padding: 8px 24px 18px; }
.orb-wrap { position: relative; display: grid; place-items: center; width: 218px; height: 218px; margin-top: 4px; }
.orb-halo { position: absolute; inset: 35px; border-radius: 50%; background: rgba(139,112,224,.2); filter: blur(32px); transition: .5s; }
.orb-ring { position: absolute; border: 1px solid rgba(171,155,248,.11); border-radius: 50%; pointer-events: none; transition: .4s ease; }
.ring-one { inset: 15px; }
.ring-two { inset: 0; border-color: rgba(171,155,248,.045); }
.voice-orb { position: relative; isolation: isolate; display: grid; place-items: center; align-content: center; gap: 10px; width: 142px; height: 142px; min-height: 142px; padding: 20px; overflow: hidden; border: 1px solid rgba(255,255,255,.24); border-radius: 50%; background: #7160b7; color: #fff; box-shadow: inset 0 1px 2px rgba(255,255,255,.42), inset 0 -20px 35px rgba(23,12,58,.3), 0 20px 65px rgba(105,79,186,.22); transition: transform .3s cubic-bezier(.2,.8,.2,1), box-shadow .3s, filter .3s; }
.orb-fluid { position: absolute; z-index: -2; inset: -35%; background: conic-gradient(from 40deg, #4e3b89, #a898f0, #d7ceff, #8070ca, #504086, #a898f0, #4e3b89); animation: orb-turn 12s linear infinite; }
.orb-shine { position: absolute; z-index: -1; width: 110%; height: 75%; top: -40%; left: -5%; border-radius: 50%; background: rgba(255,255,255,.24); filter: blur(16px); }
.voice-orb:hover:not(:disabled) { transform: translateY(-3px) scale(1.025); box-shadow: inset 0 1px 2px rgba(255,255,255,.5), 0 25px 80px rgba(126,97,218,.32); }
.voice-orb:active:not(:disabled) { transform: scale(.97); }
.voice-orb:disabled { filter: saturate(.35); opacity: .55; }
.mic-icon { width: 31px; height: 31px; filter: drop-shadow(0 2px 5px rgba(0,0,0,.12)); }
#push-to-talk-label { font-size: 10px; font-weight: 650; letter-spacing: -.01em; }
.voice-caption { display: flex; flex-direction: column; align-items: center; min-height: 45px; }
.voice-wave { display: flex; align-items: center; justify-content: center; gap: 3px; height: 20px; opacity: 0; transition: opacity .25s; }
.voice-wave i { width: 2px; height: 5px; border-radius: 4px; background: var(--accent); animation: waveform .85s ease-in-out infinite alternate; }
.voice-wave i:nth-child(2), .voice-wave i:nth-child(6) { animation-delay: -.3s; }
.voice-wave i:nth-child(3), .voice-wave i:nth-child(5) { animation-delay: -.55s; }
.voice-wave i:nth-child(4) { animation-delay: -.15s; }
.voice-status { max-width: 500px; min-height: 20px; margin: 2px 0 0; color: var(--text); font-size: 11px; text-align: center; }
.voice-help { margin: 4px 0 0; color: var(--faint); font-size: 9px; text-align: center; }
kbd { padding: 1px 4px; border: 1px solid var(--line-strong); border-radius: 4px; background: rgba(255,255,255,.035); color: var(--muted); font-family: inherit; font-size: .85em; }
.voice-secondary-actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px 16px; min-height: 28px; margin-top: 6px; }
.text-button, .text-link { min-height: 28px; padding: 0; border: 0; background: transparent; color: var(--muted); font-size: 10px; }
.text-button:hover:not(:disabled), .text-link:hover { color: var(--accent); }
.text-link { display: inline-flex; align-items: center; gap: 8px; color: var(--accent); }
body[data-voice-state="listening"] .orb-halo { background: rgba(166,229,117,.28); transform: scale(1.35); }
body[data-voice-state="listening"] .orb-fluid { background: conic-gradient(from 40deg, #385c2c, #a8e977, #e1ffca, #77ae55, #3b6530, #a8e977, #385c2c); animation-duration: 5s; }
body[data-voice-state="listening"] .voice-orb { color: #17220f; box-shadow: 0 0 0 8px rgba(198,246,161,.045), 0 20px 80px rgba(153,222,107,.25); }
body[data-voice-state="listening"] .ring-one { animation: voice-pulse 1.8s ease-out infinite; border-color: rgba(198,246,161,.35); }
body[data-voice-state="listening"] .ring-two { animation: voice-pulse 1.8s .5s ease-out infinite; border-color: rgba(198,246,161,.2); }
body[data-voice-state="listening"] .voice-wave, body[data-voice-state="speaking"] .voice-wave { opacity: 1; }
body[data-voice-state="processing"] .orb-fluid { animation-duration: 1.8s; }
body[data-voice-state="processing"] .orb-halo { background: rgba(140,183,255,.25); }
body[data-voice-state="speaking"] .orb-halo { background: rgba(171,155,248,.35); transform: scale(1.3); }
body[data-voice-state="speaking"] .orb-fluid { animation-duration: 3s; }
body[data-voice-state="speaking"] .voice-wave i { background: var(--violet); }
body[data-voice-state="error"] .mode-chip::before { background: var(--danger); }
.conversation-scroll { position: relative; max-height: 360px; overflow-y: auto; padding: 4px 34px 14px; scrollbar-width: thin; scrollbar-color: var(--line-strong) transparent; }
.conversation-history, .current-exchange { display: grid; gap: 10px; }
.conversation-history { margin-bottom: 10px; }
.current-user-message:has(.final-transcript:empty):has(.interim-transcript) { opacity: .82; }
.message { padding: 14px 16px; border: 1px solid var(--line); border-radius: 15px; animation: message-in .3s ease both; }
.user-message { margin-left: clamp(0px, 5vw, 62px); background: rgba(255,255,255,.025); border-top-right-radius: 5px; }
.crew-message { margin-right: clamp(0px, 5vw, 62px); background: linear-gradient(120deg, rgba(198,246,161,.045), rgba(255,255,255,.018)); border-top-left-radius: 5px; }
.message-meta { display: flex; align-items: center; gap: 7px; color: var(--muted); font-size: 9px; font-weight: 600; }
.message-time { margin-left: auto; color: var(--faint); font-weight: 450; }
.crew-glyph { display: grid; place-items: center; width: 20px; height: 20px; border-radius: 6px; background: var(--accent); color: var(--accent-ink); font-size: 9px; font-weight: 800; }
.message-badge { padding: 1px 5px; border-radius: 4px; background: rgba(198,246,161,.07); color: var(--accent); font-size: 8px; text-transform: uppercase; letter-spacing: .08em; }
.message p { margin: 8px 0 0; overflow-wrap: anywhere; white-space: pre-wrap; }
.interim-transcript { color: var(--muted); font-size: 11px; }
.interim-transcript:empty { display: none; }
.final-transcript { font-size: 12px; }
.final-transcript:empty { display: none; }
.voice-response { min-height: 20px; font-size: 12px; line-height: 1.6; }
.voice-playback { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0,0,0,0); }
.voice-playback audio { width: 1px; height: 1px; }
.task-composer { position: relative; padding: 8px 34px 24px; }
.composer-context { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 8px; color: var(--muted); font-size: 9px; }
.composer-context > span { display: flex; align-items: center; gap: 7px; }
.composer-context button { min-height: 26px; padding: 0; border: 0; background: none; color: var(--accent); font-size: 9px; }
.composer-box { padding: 13px 14px 10px; border: 1px solid var(--line-strong); border-radius: 16px; background: rgba(7,9,12,.58); transition: border-color .2s, box-shadow .2s; }
.composer-box:focus-within { border-color: rgba(198,246,161,.34); box-shadow: 0 0 0 3px rgba(198,246,161,.035); }
.composer-box textarea { min-height: 46px; padding: 0; border: 0; background: transparent; resize: none; }
.composer-box textarea:focus { outline: none; }
.composer-bottom { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.composer-actions { display: flex; align-items: center; gap: 8px; }
.composer-voice { display: grid; place-items: center; width: 36px; min-height: 36px; padding: 0; border: 1px solid var(--line-strong); border-radius: 10px; background: rgba(255,255,255,.03); color: var(--muted); }
.composer-voice svg { width: 17px; height: 17px; }
.composer-voice:hover { border-color: rgba(198,246,161,.3); color: var(--accent); }
body[data-voice-state="listening"] .composer-voice { border-color: rgba(198,246,161,.4); background: rgba(198,246,161,.1); color: var(--accent); box-shadow: 0 0 0 4px rgba(198,246,161,.04); }
body[data-voice-state="speaking"] .composer-voice { color: var(--violet); }
.composer-hint { color: var(--faint); font-size: 9px; }
.send-button { display: flex; align-items: center; gap: 9px; min-height: 34px; padding: 0 12px; border: 0; border-radius: 10px; background: var(--accent); color: var(--accent-ink); font-size: 10px; font-weight: 650; transition: .2s; }
.send-button svg { width: 14px; height: 14px; }
.send-button:hover:not(:disabled), .primary-button:hover:not(:disabled) { transform: translateY(-1px); background: #d5ffb7; box-shadow: 0 8px 22px rgba(198,246,161,.1); }
.inline-status { min-height: 16px; margin: 6px 2px 0; color: var(--muted); font-size: 10px; overflow-wrap: anywhere; }
.conversation-rail { display: grid; gap: 14px; }
.rail-card { padding: 20px; border: 1px solid var(--line); border-radius: var(--radius-md); background: rgba(18,20,25,.62); backdrop-filter: blur(18px); }
.rail-heading { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.state-pill { display: inline-flex; align-items: center; width: fit-content; padding: 3px 8px; border: 1px solid var(--line); border-radius: 999px; background: rgba(255,255,255,.025); color: var(--muted); font-size: 8px; font-weight: 650; letter-spacing: .04em; text-transform: uppercase; }
.state-pill[data-state="RUNNING"], .state-pill[data-state="READY"] { border-color: rgba(198,246,161,.18); color: var(--accent); }
.state-pill[data-state="BLOCKED"], .state-pill[data-state="FAILED"] { color: var(--danger); }
.active-work-card h2 { margin: 17px 0 7px; font-size: 15px; font-weight: 580; letter-spacing: -.025em; overflow-wrap: anywhere; }
.active-work-card > p { margin: 0 0 18px; color: var(--muted); font-size: 10px; line-height: 1.65; }
.crew-principles ol { display: grid; gap: 16px; list-style: none; padding: 0; margin: 18px 0 0; }
.crew-principles li { display: flex; gap: 11px; }
.crew-principles li > span { color: var(--faint); font-family: ui-monospace, monospace; font-size: 9px; }
.crew-principles strong { display: block; font-size: 10px; font-weight: 600; }
.crew-principles p { margin: 3px 0 0; color: var(--faint); font-size: 9px; }
.diagnostics-card { padding-top: 14px; padding-bottom: 14px; }
summary { cursor: pointer; color: var(--muted); font-size: 11px; }
.page-heading { display: flex; justify-content: space-between; align-items: flex-start; gap: 20px; margin: 5px 0 26px; }
.page-heading h1 { font-size: 36px; }
.primary-button, .secondary-button, .danger-button { display: inline-flex; align-items: center; justify-content: center; gap: 10px; border-radius: 11px; font-weight: 620; transition: transform .18s, background .18s, border-color .18s, box-shadow .18s; }
.primary-button { min-height: 40px; padding: 0 15px; border: 0; background: var(--accent); color: var(--accent-ink); font-size: 11px; white-space: nowrap; }
.secondary-button { min-height: 36px; padding: 0 12px; border: 1px solid var(--line-strong); background: rgba(255,255,255,.035); color: var(--text); font-size: 10px; }
.secondary-button:hover:not(:disabled) { background: rgba(255,255,255,.075); }
.danger-button { min-height: 36px; padding: 0 12px; border: 1px solid rgba(255,158,158,.15); background: rgba(255,158,158,.035); color: var(--danger); font-size: 10px; }
.danger-button:hover { background: rgba(255,158,158,.08); }
.full { width: 100%; }
.metric-grid { display: grid; grid-template-columns: repeat(4, minmax(0,1fr)); gap: 12px; margin-bottom: 18px; }
.metric-grid article { padding: 17px 18px; border: 1px solid var(--line); border-radius: var(--radius-md); background: rgba(20,22,27,.55); }
.metric-grid article > span { color: var(--muted); font-size: 10px; }
.metric-grid strong { display: block; margin: 6px 0 2px; font-size: 27px; font-weight: 530; letter-spacing: -.04em; }
.metric-grid small { color: var(--faint); font-size: 9px; }
.toolbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 16px; }
.search-field { position: relative; flex: 1; max-width: 460px; }
.search-field svg { position: absolute; left: 13px; top: 13px; width: 17px; height: 17px; color: var(--faint); }
.search-field input { padding-left: 40px; }
.compact-field { width: 155px; margin: 0; }
.task-browser, .approval-browser, .agent-browser { display: grid; grid-template-columns: minmax(330px,.85fr) minmax(0,1.15fr); gap: 18px; align-items: start; }
.task-collection, .task-inspector, .approval-collection, .approval-detail, .agent-collection, .agent-detail { border: 1px solid var(--line); border-radius: var(--radius-lg); background: rgba(18,20,25,.68); backdrop-filter: blur(18px); }
.task-collection, .approval-collection, .agent-collection { padding: 19px; }
.task-groups { display: grid; gap: 22px; }
.group-heading, .approval-section-heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 9px; }
.group-heading h2, .approval-section-heading h2 { margin: 0; color: var(--faint); font-size: 9px; font-weight: 650; letter-spacing: .12em; text-transform: uppercase; }
.group-heading > span, .approval-section-heading > span { display: grid; place-items: center; min-width: 20px; height: 20px; border-radius: 7px; background: rgba(255,255,255,.04); color: var(--muted); font-size: 9px; }
.task-list, .approval-list { display: grid; gap: 7px; list-style: none; padding: 0; margin: 0; }
.task-button { display: block; width: 100%; min-height: 0; padding: 13px; border: 1px solid transparent; border-radius: 12px; background: rgba(255,255,255,.023); color: var(--text); text-align: left; transition: .18s; }
.task-button:hover { background: rgba(255,255,255,.05); transform: translateY(-1px); }
.task-button[aria-pressed="true"] { border-color: rgba(198,246,161,.25); background: linear-gradient(100deg, rgba(198,246,161,.075), rgba(198,246,161,.025)); }
.task-button-top { display: flex; align-items: flex-start; gap: 8px; }
.task-button .task-objective { display: -webkit-box; flex: 1; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 2; font-size: 11px; font-weight: 560; line-height: 1.5; }
.task-origin { color: var(--faint); font-size: 9px; }
.task-button-bottom { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 8px; }
.task-state { display: flex; align-items: center; gap: 5px; color: var(--muted); font-size: 8px; font-weight: 600; }
.task-state::before { content: ""; width: 5px; height: 5px; border-radius: 50%; background: var(--accent); }
.task-state.blocked::before, .task-state.failed::before { background: var(--danger); }
.task-state.cancelled::before { background: var(--faint); }
.task-time { color: var(--faint); font-size: 8px; }
.empty { padding: 9px 0; color: var(--faint); font-size: 10px; }
.large-empty { padding: 30px 15px; color: var(--faint); font-size: 11px; text-align: center; list-style: none; }
.task-inspector, .approval-detail, .agent-detail { position: sticky; top: 82px; max-height: calc(100vh - 104px); overflow-y: auto; padding: 24px; scrollbar-width: thin; scrollbar-color: var(--line-strong) transparent; }
.inspector-empty { display: grid; justify-items: center; align-content: center; min-height: 340px; padding: 35px; text-align: center; }
.empty-icon { display: grid; place-items: center; width: 50px; height: 50px; margin-bottom: 17px; border: 1px solid var(--line); border-radius: 16px; background: rgba(255,255,255,.025); color: var(--accent); font-size: 24px; }
.inspector-empty h2 { margin: 0 0 8px; font-size: 17px; font-weight: 570; }
.inspector-empty p { max-width: 320px; margin: 0; color: var(--muted); font-size: 11px; }
.inspector-heading { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.inspector-heading h2 { margin: 10px 0 0; font-size: 18px; font-weight: 580; }
.selected-summary { margin: 14px 0; color: var(--text); font-size: 13px; line-height: 1.6; overflow-wrap: anywhere; }
.task-quick-actions { display: flex; gap: 8px; margin-bottom: 18px; }
.details { display: grid; margin: 0 0 18px; }
.details > div { display: grid; grid-template-columns: 100px minmax(0,1fr); gap: 12px; padding: 8px 0; border-bottom: 1px solid var(--line); font-size: 10px; }
.details dt { color: var(--faint); }
.details dd { margin: 0; overflow-wrap: anywhere; white-space: pre-wrap; }
.task-meta { grid-template-columns: repeat(2,minmax(0,1fr)); gap: 0 18px; }
.inspector-section { padding: 17px 0; border-top: 1px solid var(--line); }
.inspector-section h3, .approval-context-section h3 { margin: 0 0 12px; font-size: 10px; font-weight: 620; }
.muted { color: var(--muted); font-size: 10px; }
.spec-outcome { margin: 0 0 12px; color: var(--muted); font-size: 11px; }
.criteria-list { display: grid; gap: 8px; list-style: none; padding: 0; margin: 0; }
.criteria-list li { padding: 10px; border-radius: 9px; background: rgba(255,255,255,.025); color: var(--muted); font-size: 10px; }
.criteria-list strong { display: block; margin-bottom: 4px; color: var(--accent); font-size: 8px; }
.execution-plan { margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--line); }
.execution-plan .verification-claims { margin-top: 12px; }
.timeline { position: relative; display: grid; gap: 0; list-style: none; padding: 0; margin: 0; }
.timeline li { position: relative; padding: 0 0 16px 19px; border-left: 1px solid var(--line); }
.timeline li::before { content: ""; position: absolute; width: 7px; height: 7px; left: -4px; top: 4px; border-radius: 50%; background: var(--surface-solid); border: 1px solid var(--accent); }
.timeline li:last-child { padding-bottom: 0; }
.timeline strong { display: block; font-size: 10px; font-weight: 570; }
.timeline p { margin: 3px 0; color: var(--muted); font-size: 9px; }
.timeline time { color: var(--faint); font-size: 8px; }
.evidence-list { display: grid; gap: 7px; list-style: none; padding: 0; margin: 0; }
.evidence-list li { padding: 10px; border: 1px solid var(--line); border-radius: 9px; }
.evidence-list strong { display: block; font-size: 9px; font-weight: 600; }
.evidence-list p { margin: 4px 0 0; color: var(--muted); font-size: 9px; }
.evidence-result { float: right; color: var(--accent); font-size: 8px; }
.technical-details { padding: 12px 0; border-top: 1px solid var(--line); }
.technical-details .details { margin: 14px 0 0; }
.mono { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 9px; }
.steering-form { padding-top: 17px; border-top: 1px solid var(--line); }
.steering-intents { display: grid; grid-template-columns: repeat(3,1fr); gap: 4px; margin-bottom: 14px; padding: 4px; border-radius: 11px; background: rgba(0,0,0,.22); }
.steering-intents button { min-height: 32px; border: 0; border-radius: 8px; background: transparent; color: var(--muted); font-size: 9px; }
.steering-intents button.selected { background: var(--surface-raised); color: var(--text); box-shadow: 0 2px 8px rgba(0,0,0,.15); }
.field { display: grid; gap: 6px; min-width: 0; margin-bottom: 12px; }
.grow { flex: 1; }
label, legend { color: var(--muted); font-size: 10px; font-weight: 550; }
label > span { color: var(--faint); font-weight: 400; }
input, textarea, select { width: 100%; padding: 10px 12px; border: 1px solid var(--line); border-radius: 10px; background: rgba(7,9,13,.44); color: var(--text); font-size: 11px; transition: border-color .18s, background .18s; }
input::placeholder, textarea::placeholder { color: var(--faint); }
input:hover, textarea:hover, select:hover { border-color: var(--line-strong); }
input:focus, textarea:focus, select:focus { border-color: rgba(198,246,161,.32); outline: none; }
input[readonly] { color: var(--faint); background: rgba(255,255,255,.018); }
textarea { resize: vertical; }
small { color: var(--faint); font-size: 9px; }
.form-grid { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 0 14px; }
.advanced-details { margin-top: 5px; }
.advanced-content { padding-top: 16px; }
.advanced-content > p { color: var(--faint); font-size: 9px; }
.checkbox-field { grid-template-columns: 16px 1fr; align-items: center; }
.checkbox-field input { width: 15px; min-height: 15px; margin: 0; accent-color: var(--accent); }
.compact > div { grid-template-columns: 70px 1fr; font-size: 9px; }
.latency-panel { margin-top: 15px; }
.latency-panel h3 { margin: 0 0 8px; font-size: 9px; }
.latency-panel ol { list-style: none; padding: 0; margin: 0; }
.latency-panel li { display: flex; justify-content: space-between; gap: 10px; padding: 5px 0; border-bottom: 1px solid var(--line); color: var(--faint); font-size: 9px; }
.latency-panel strong { color: var(--muted); font-weight: 550; }
.live-chip, .elapsed-chip { display: inline-flex; align-items: center; gap: 7px; padding: 7px 11px; border: 1px solid rgba(198,246,161,.13); border-radius: 999px; background: rgba(198,246,161,.045); color: var(--accent); font-size: 9px; font-weight: 600; }
.live-chip .presence-dot { width: 6px; height: 6px; box-shadow: 0 0 10px rgba(198,246,161,.45); }
.agent-browser { grid-template-columns: minmax(320px,.78fr) minmax(0,1.22fr); }
.agent-list { display: grid; gap: 8px; list-style: none; padding: 0; margin: 0; }
.agent-card { position: relative; border: 1px solid var(--line); border-radius: 13px; background: rgba(255,255,255,.022); transition: .18s; }
.agent-card:hover { background: rgba(255,255,255,.045); transform: translateY(-1px); }
.agent-card.selected { border-color: rgba(198,246,161,.27); background: linear-gradient(105deg, rgba(198,246,161,.07), rgba(198,246,161,.018)); }
.agent-card.running::after { content: ""; position: absolute; top: 15px; right: 14px; width: 6px; height: 6px; border-radius: 50%; background: var(--accent); box-shadow: 0 0 0 4px rgba(198,246,161,.07); animation: agent-pulse 2s ease-in-out infinite; }
.agent-card-button { display: grid; grid-template-columns: auto minmax(0,1fr); gap: 11px; width: 100%; min-height: 0; padding: 14px; border: 0; background: transparent; color: var(--text); text-align: left; }
.agent-avatar { display: grid; place-items: center; flex: 0 0 auto; width: 34px; height: 34px; border: 1px solid rgba(198,246,161,.17); border-radius: 11px; background: linear-gradient(145deg, rgba(198,246,161,.13), rgba(198,246,161,.035)); color: var(--accent); font-size: 11px; font-weight: 700; text-transform: uppercase; }
.agent-avatar[data-role="review"] { border-color: rgba(171,155,248,.2); background: rgba(171,155,248,.09); color: var(--violet); }
.agent-avatar[data-role="verification"], .agent-avatar[data-role="reproduction"] { border-color: rgba(140,183,255,.2); background: rgba(140,183,255,.08); color: var(--blue); }
.agent-card-copy { min-width: 0; padding-right: 7px; }
.agent-card-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.agent-card-top strong { font-size: 11px; font-weight: 620; }
.agent-card-copy > p { margin: 5px 0 0; overflow: hidden; color: var(--muted); font-size: 9px; text-overflow: ellipsis; white-space: nowrap; }
.agent-card-copy .agent-task-name { color: var(--faint); }
.agent-card-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 9px; color: var(--faint); font-size: 8px; }
.worker-status { display: inline-flex; align-items: center; gap: 5px; margin: 0; color: var(--muted); font-size: 8px; font-weight: 650; letter-spacing: .06em; text-transform: uppercase; }
.worker-status::before { content: ""; width: 5px; height: 5px; border-radius: 50%; background: var(--faint); }
.worker-status[data-status="RUNNING"] { color: var(--accent); }
.worker-status[data-status="RUNNING"]::before { background: var(--accent); }
.worker-status[data-status="COMPLETED"]::before { background: var(--blue); }
.worker-status[data-status="FAILED"] { color: var(--danger); }
.worker-status[data-status="FAILED"]::before { background: var(--danger); }
.agent-detail-heading { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
.agent-identity { display: flex; align-items: center; gap: 12px; }
.agent-identity .agent-avatar { width: 44px; height: 44px; border-radius: 14px; font-size: 14px; }
.agent-identity h2 { margin: 5px 0 0; font-size: 20px; font-weight: 580; letter-spacing: -.025em; }
.elapsed-chip { flex: 0 0 auto; border-color: var(--line); background: rgba(255,255,255,.025); color: var(--muted); font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
.agent-task-context { display: grid; gap: 5px; margin: 18px 0; padding: 13px 14px; border: 1px solid var(--line); border-radius: 12px; background: rgba(255,255,255,.022); }
.agent-task-context strong { font-size: 11px; font-weight: 560; line-height: 1.5; }
.agent-task-context .text-link { justify-self: start; margin-top: 3px; }
.section-title-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 12px; }
.section-title-row h3 { margin: 0; }
.text-link { min-height: 26px; padding: 0; border: 0; background: transparent; color: var(--accent); font-size: 9px; }
.text-link span { margin-left: 5px; }
.agent-activity { max-height: 330px; overflow-y: auto; padding-right: 5px; scrollbar-width: thin; }
.agent-activity li::before { border-color: var(--faint); }
.agent-activity li.latest::before { border-color: var(--accent); background: var(--accent); box-shadow: 0 0 0 4px rgba(198,246,161,.06); }
.agent-activity li[data-kind="FAILED"]::before { border-color: var(--danger); }
.agent-activity time { display: block; margin-top: 4px; }
.agent-activity .activity-detail { color: var(--faint); overflow-wrap: anywhere; white-space: pre-wrap; }
.agent-result-summary { padding: 12px; border: 1px solid var(--line); border-radius: 10px; background: rgba(255,255,255,.022); color: var(--text); font-size: 11px; line-height: 1.6; }
.result-subsection { margin-top: 14px; }
.result-subsection h4 { margin: 0 0 7px; color: var(--faint); font-size: 9px; font-weight: 650; letter-spacing: .08em; text-transform: uppercase; }
.result-subsection ul { display: grid; gap: 5px; margin: 0; padding-left: 17px; color: var(--muted); font-size: 10px; }
.file-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.file-chips span { max-width: 100%; padding: 4px 7px; border-radius: 6px; background: rgba(140,183,255,.07); color: var(--blue); font-family: ui-monospace, monospace; font-size: 8px; overflow-wrap: anywhere; }
.verification-claims { display: grid; gap: 6px; }
.verification-claim { padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; }
.verification-claim strong { display: block; font-family: ui-monospace, monospace; font-size: 9px; font-weight: 500; overflow-wrap: anywhere; }
.verification-claim span { color: var(--faint); font-size: 8px; }
.task-workers { display: grid; gap: 6px; }
.task-worker-button { display: flex; align-items: center; gap: 9px; width: 100%; min-height: 0; padding: 9px; border: 1px solid var(--line); border-radius: 9px; background: rgba(255,255,255,.02); color: var(--text); text-align: left; }
.task-worker-button .agent-avatar { width: 28px; height: 28px; border-radius: 8px; font-size: 9px; }
.task-worker-button > span:nth-child(2) { display: grid; flex: 1; gap: 2px; }
.task-worker-button strong { font-size: 9px; font-weight: 600; }
.task-worker-button small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.task-worker-button .worker-status { font-size: 7px; }
.conversation-main { display: flex; flex-direction: column; min-height: calc(100vh - 140px); }
.hero-heading { padding-top: 26px; }
.hero-copy h1 { font-size: clamp(26px, 2.4vw, 36px); }
.quick-prompts { padding-top: 15px; }
.conversation-scroll { display: flex; flex: 1; flex-direction: column; justify-content: flex-end; min-height: 360px; max-height: none; padding-top: 28px; padding-bottom: 20px; }
.conversation-history:empty { display: none; }
.current-exchange { margin-top: auto; }
.message { padding: 16px 18px; }
.message p, .final-transcript, .voice-response { font-size: 14px; line-height: 1.65; }
.message-meta { font-size: 10px; }
.interim-transcript { font-size: 13px; }
.task-composer { padding-top: 4px; }
.composer-box textarea { min-height: 58px; font-size: 14px; }
.composer-hint, .send-button { font-size: 11px; }
.conversation-rail { align-content: start; }
.active-work-card h2 { margin-top: 13px; font-size: 17px; line-height: 1.4; }
.active-work-card > p { margin-bottom: 15px; font-size: 11px; }
.journey-list { display: grid; gap: 0; list-style: none; margin: 0 0 18px; padding: 0; }
.journey-list li { position: relative; display: flex; gap: 11px; padding: 0 0 15px; color: var(--faint); }
.journey-list li:last-child { padding-bottom: 0; }
.journey-list li::after { content: ""; position: absolute; left: 11px; top: 25px; bottom: 2px; width: 1px; background: var(--line); }
.journey-list li:last-child::after { display: none; }
.journey-list li > span { position: relative; z-index: 1; display: grid; place-items: center; flex: 0 0 auto; width: 23px; height: 23px; border: 1px solid var(--line-strong); border-radius: 50%; background: var(--surface-solid); font-size: 9px; }
.journey-list strong, .journey-list small { display: block; }
.journey-list strong { color: var(--muted); font-size: 11px; font-weight: 600; }
.journey-list small { margin-top: 1px; font-size: 9px; }
.journey-list li.active > span { border-color: var(--accent); color: var(--accent-ink); background: var(--accent); box-shadow: 0 0 0 4px rgba(198,246,161,.07); }
.journey-list li.active strong { color: var(--text); }
.journey-list li.complete > span { border-color: rgba(198,246,161,.25); color: var(--accent); background: rgba(198,246,161,.07); }
.journey-list li.complete > span { font-size: 0; }
.journey-list li.complete > span::after { content: "✓"; font-size: 10px; }
.journey-list li.complete strong { color: var(--accent); }
.next-action-card { border-color: rgba(198,246,161,.24); background: linear-gradient(145deg, rgba(198,246,161,.075), rgba(18,20,25,.78)); }
.next-action-card h2 { margin: 10px 0 6px; font-size: 16px; letter-spacing: -.02em; }
.next-action-card p { margin: 0 0 15px; color: var(--muted); font-size: 11px; line-height: 1.6; }
.live-label, .voice-ready-label { display: inline-flex; align-items: center; gap: 5px; color: var(--muted); font-size: 9px; }
.live-label .presence-dot { width: 5px; height: 5px; }
.conversation-agents { display: grid; gap: 9px; margin-top: 13px; }
.conversation-agent { display: grid; grid-template-columns: auto minmax(0,1fr); gap: 9px; width: 100%; min-height: 0; padding: 0; border: 0; background: transparent; color: var(--text); text-align: left; }
.conversation-agent .agent-avatar { width: 29px; height: 29px; border-radius: 9px; font-size: 9px; }
.conversation-agent strong, .conversation-agent small { display: block; }
.conversation-agent strong { font-size: 10px; }
.conversation-agent small { margin-top: 2px; overflow: hidden; color: var(--muted); font-size: 9px; text-overflow: ellipsis; white-space: nowrap; }
.voice-card { padding: 16px 18px; }
.voice-card .voice-stage { grid-template-columns: 76px minmax(0,1fr); align-items: center; justify-items: start; gap: 0 12px; padding: 12px 0 0; }
.voice-card .orb-wrap { grid-row: 1 / 4; width: 72px; height: 72px; margin: 0; }
.voice-card .voice-orb { width: 60px; height: 60px; min-height: 60px; padding: 12px; border-radius: 20px; }
.voice-card .orb-halo { inset: 12px; filter: blur(20px); }
.voice-card .ring-one { inset: 3px; border-radius: 24px; }
.voice-card .ring-two { inset: -3px; border-radius: 27px; }
.voice-card .mic-icon { width: 24px; height: 24px; }
.voice-card #push-to-talk-label { display: none; }
.voice-card .voice-caption { align-items: flex-start; min-height: 0; }
.voice-card .voice-wave { display: none; }
.voice-card .voice-status { min-height: 0; max-width: none; margin: 0; font-size: 10px; line-height: 1.45; text-align: left; }
.voice-card .voice-help { grid-column: 2; margin: 4px 0 0; font-size: 9px; line-height: 1.4; text-align: left; }
.voice-card .voice-secondary-actions { grid-column: 1 / -1; justify-content: flex-start; gap: 4px 12px; margin-top: 9px; }
.voice-card .text-button { min-height: 24px; font-size: 9px; }
.voice-card #connect-voice { display: none; }
body[data-voice-state="disconnected"] .voice-card #connect-voice, body[data-voice-state="error"] .voice-card #connect-voice { display: inline-flex; }
.approval-context-section .details > div { display: block; min-width: 0; padding: 13px 0; font-size: 12px; }
.approval-context-section .details dt { margin-bottom: 8px; color: var(--muted); font-size: 10px; font-weight: 600; }
.approval-context-section .details dd { min-width: 0; }
.approval-value-list { display: grid; gap: 8px; margin: 0; padding: 0; list-style: none; }
.approval-value-list li { min-width: 0; padding: 12px 14px; border: 1px solid var(--line); border-radius: 10px; background: #0d0f13; color: var(--text); font-size: 12px; line-height: 1.6; white-space: normal; overflow-wrap: anywhere; }
.approval-value-list li span { display: block; min-width: 0; overflow-wrap: anywhere; }
.approval-value-list strong { display: block; margin-bottom: 3px; color: var(--accent); font-size: 10px; }
.approval-value-list small { display: block; margin-top: 4px; font-family: ui-monospace, monospace; font-size: 9px; }
.spec-problem { color: var(--text); font-size: 12px; line-height: 1.6; }
.criteria-list li { font-size: 12px; line-height: 1.55; }
.criteria-list small { display: block; margin-top: 7px; font-size: 10px; }
.evidence-list li[data-result="FAILED"], .evidence-list li[data-result="BLOCKED"] { border-color: rgba(255,158,158,.22); }
.evidence-list li[data-result="FAILED"] .evidence-result, .evidence-list li[data-result="BLOCKED"] .evidence-result { color: var(--danger); }
.evidence-list li[data-result="INFORMATIONAL"] .evidence-result { color: var(--blue); }
.evidence-command { font-family: ui-monospace, monospace; overflow-wrap: anywhere; }
@keyframes agent-pulse { 0%, 100% { opacity: 1; } 50% { opacity: .35; } }
.security-chip { padding: 8px 12px; }
.security-chip svg { width: 14px; height: 14px; color: var(--accent); }
.approval-browser { grid-template-columns: 350px minmax(0,1fr); gap: 20px; isolation: isolate; }
.approval-collection { position: sticky; top: 82px; min-width: 0; max-height: calc(100vh - 104px); overflow-y: auto; padding: 12px; background: #101216; scrollbar-width: thin; scrollbar-color: var(--line-strong) transparent; }
.approval-collection .approval-section-heading { margin: 0; padding: 7px 7px 12px; }
.approval-list { min-width: 0; gap: 8px; }
.approval-card { min-width: 0; overflow: hidden; border: 1px solid transparent; border-radius: 13px; background: rgba(255,255,255,.025); transition: border-color .18s, background .18s, transform .18s; }
.approval-card.pending { border-color: var(--line); }
.approval-card:hover { border-color: var(--line-strong); background: rgba(255,255,255,.045); transform: translateY(-1px); }
.approval-card.selected { border-color: rgba(198,246,161,.38); background: linear-gradient(105deg, rgba(198,246,161,.1), rgba(198,246,161,.035)); box-shadow: inset 3px 0 0 var(--accent); }
.approval-card-button { display: block; width: 100%; min-width: 0; min-height: 0; padding: 14px; overflow: hidden; border: 0; background: transparent; color: var(--text); text-align: left; }
.approval-card-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; }
.approval-kind { display: inline-flex; flex: 0 0 auto; padding: 3px 7px; border: 1px solid rgba(198,246,161,.1); border-radius: 6px; background: rgba(198,246,161,.07); color: var(--accent); font-size: 8px; font-weight: 700; text-transform: uppercase; letter-spacing: .08em; }
.approval-card h3 { display: -webkit-box; margin: 10px 0 6px; overflow: hidden; overflow-wrap: anywhere; -webkit-box-orient: vertical; -webkit-line-clamp: 2; font-size: 12px; font-weight: 580; line-height: 1.5; }
.approval-card p { margin: 0; color: var(--faint); font-size: 9px; }
.approval-status-label { flex: 0 0 auto; color: var(--muted); font-size: 8px; text-transform: capitalize; white-space: nowrap; }
.approval-history-disclosure { margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--line); }
.approval-history-disclosure > summary { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-height: 38px; padding: 0 7px; color: var(--faint); font-size: 9px; font-weight: 650; letter-spacing: .1em; text-transform: uppercase; list-style: none; }
.approval-history-disclosure > summary::-webkit-details-marker { display: none; }
.approval-history-disclosure > summary::after { content: "+"; order: 3; color: var(--muted); font-size: 15px; font-weight: 400; }
.approval-history-disclosure[open] > summary::after { content: "−"; }
#approval-history-count { margin-left: auto; color: var(--muted); }
.history-list { max-height: 330px; overflow-y: auto; padding: 4px 0 2px; scrollbar-width: thin; }
.history-list .approval-card { opacity: .62; }
.history-list .approval-card:hover, .history-list .approval-card.selected { opacity: 1; }
.approval-detail { min-width: 0; padding: 28px; overflow-x: hidden; background: #111318; }
#approval-detail-content { width: min(100%, 900px); min-width: 0; margin: 0 auto; }
.approval-detail-top { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.approval-detail > div > h2, #approval-detail-content > h2 { margin: 16px 0 0; overflow-wrap: anywhere; font-size: 25px; font-weight: 570; letter-spacing: -.035em; }
#approval-task-objective { margin: 16px 0 8px; padding: 14px 16px; border: 1px solid var(--line); border-radius: 12px; background: rgba(255,255,255,.022); color: var(--text); font-size: 13px; line-height: 1.6; }
.approval-context-section { min-width: 0; margin-top: 22px; padding-top: 20px; border-top: 1px solid var(--line); }
.approval-context { max-height: 220px; overflow: auto; padding: 12px; border-radius: 10px; background: rgba(0,0,0,.22); color: var(--muted); font-size: 9px; white-space: pre-wrap; overflow-wrap: anywhere; }
.approval-form { margin: 20px 0 4px; padding: 18px; border: 1px solid rgba(198,246,161,.14); border-radius: 15px; background: linear-gradient(120deg, rgba(198,246,161,.055), rgba(255,255,255,.018)); }
.decision-prompt strong { font-size: 13px; }
.decision-prompt p { margin: 4px 0 13px; color: var(--muted); font-size: 10px; }
.decision-buttons { display: grid; grid-template-columns: repeat(2,1fr); gap: 9px; margin-bottom: 15px; }
.decision-buttons button { min-height: 42px; border: 1px solid var(--line); border-radius: 11px; background: rgba(255,255,255,.025); color: var(--muted); font-size: 11px; }
.decision-buttons button span { margin-right: 7px; }
#choose-approve[aria-pressed="true"] { border-color: rgba(198,246,161,.35); background: rgba(198,246,161,.08); color: var(--accent); }
#choose-reject[aria-pressed="true"] { border-color: rgba(255,158,158,.3); background: rgba(255,158,158,.065); color: var(--danger); }
.primary-button.reject { background: var(--danger); color: #2b1010; }
.primary-button.reject:hover { background: #ffb4b4; }
footer { display: flex; align-items: center; justify-content: center; gap: 8px; padding: 0 20px 24px; color: var(--faint); font-size: 9px; text-align: center; }
footer .presence-dot { width: 5px; height: 5px; }
.toast { position: fixed; right: 24px; bottom: 24px; z-index: 50; max-width: min(380px, calc(100vw - 32px)); padding: 13px 16px; border: 1px solid var(--line-strong); border-radius: 13px; background: rgba(28,31,38,.96); box-shadow: 0 18px 60px rgba(0,0,0,.35); color: var(--text); font-size: 11px; animation: toast-in .25s ease both; backdrop-filter: blur(20px); }
@keyframes view-in { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }
@keyframes message-in { from { opacity: 0; transform: translateY(5px) scale(.99); } to { opacity: 1; transform: translateY(0) scale(1); } }
@keyframes toast-in { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }
@keyframes orb-turn { to { transform: rotate(360deg); } }
@keyframes ambient-drift { to { transform: translate3d(40px,30px,0) scale(1.1); } }
@keyframes voice-pulse { 0% { transform: scale(.85); opacity: 0; } 35% { opacity: 1; } 100% { transform: scale(1.18); opacity: 0; } }
@keyframes waveform { from { height: 4px; } to { height: 17px; } }
@media (min-width: 1500px) { .conversation-layout { grid-template-columns: minmax(0,1fr) 300px; } }
@media (max-width: 1160px) { .app-shell { grid-template-columns: 78px minmax(0,1fr); } .sidebar { padding-inline: 12px; } .brand { justify-content: center; padding-inline: 0; } .brand-copy, .nav-link > span, .nav-count, .new-task-button, .local-card > div, .local-card .icon-button, .sidebar-foot { display: none; } .nav-link { justify-content: center; padding: 0; } .nav-link > svg { width: 20px; height: 20px; } .local-card { justify-content: center; padding: 14px 0; } .conversation-layout { grid-template-columns: minmax(0,1fr) 250px; gap: 16px; } main { padding-inline: 20px; } .hero-heading, .quick-prompts, .conversation-scroll, .task-composer { padding-left: 25px; padding-right: 25px; } }
@media (max-width: 920px) { .conversation-layout { grid-template-columns: 1fr; } .conversation-rail { grid-template-columns: repeat(2,minmax(0,1fr)); } .diagnostics-card { grid-column: 1 / -1; } .metric-grid { grid-template-columns: repeat(2,minmax(0,1fr)); } .task-browser, .approval-browser, .agent-browser { grid-template-columns: 1fr; } .approval-collection { position: static; max-height: none; } .task-inspector, .approval-detail, .agent-detail { position: static; max-height: none; } .connection-panel { align-items: flex-start; flex-direction: column; } .connection-copy { max-width: none; } .connection-form { width: 100%; } }
@media (max-width: 620px) { .app-shell { display: block; } .sidebar { position: sticky; top: 0; display: grid; grid-template-columns: auto 1fr; align-items: center; width: 100%; height: 62px; padding: 9px 14px; border-right: 0; border-bottom: 1px solid var(--line); } .brand { width: auto; min-height: 40px; margin: 0; padding: 0; } .brand-mark { width: 34px; height: 34px; border-radius: 10px; } .brand-mark svg { width: 22px; height: 22px; } .brand-copy { display: block; } .brand-copy small { display: none; } .navigation { display: flex; justify-content: flex-end; gap: 4px; } .nav-link { position: relative; width: 42px; min-height: 40px; } .sidebar-spacer, .local-card { display: none; } .topbar { position: static; min-height: 48px; padding: 0 16px; } .workspace-title { display: none; } .topbar-actions { width: 100%; justify-content: space-between; } .connection-pill { margin-right: auto; } main { padding: 16px 12px 32px; } .connection-panel { padding: 18px; gap: 16px; } .connection-form { display: grid; } .conversation-main { border-radius: 22px; } .hero-heading { display: block; padding: 24px 19px 0; } .hero-copy h1 { font-size: 30px; } .mode-chip { display: inline-flex; margin-top: 14px; } .quick-prompts { flex-wrap: nowrap; overflow-x: auto; padding: 17px 19px 0; scrollbar-width: none; } .quick-prompts button { flex: 0 0 auto; } .voice-stage { padding-inline: 14px; } .orb-wrap { width: 204px; height: 204px; } .voice-orb { width: 136px; height: 136px; min-height: 136px; } .conversation-scroll, .task-composer { padding-left: 16px; padding-right: 16px; } .user-message, .crew-message { margin-left: 0; margin-right: 0; } .composer-hint { display: none; } .composer-bottom { justify-content: flex-end; } .conversation-rail { grid-template-columns: 1fr; } .diagnostics-card { grid-column: auto; } .page-heading { align-items: center; } .page-heading h1 { font-size: 31px; } .page-heading > div > p:last-child { max-width: 240px; } .security-chip { display: none; } .metric-grid { gap: 8px; } .metric-grid article { padding: 14px; } .metric-grid small { display: none; } .toolbar { align-items: stretch; } .compact-field { width: 125px; } .task-browser, .approval-browser, .agent-browser { grid-template-columns: minmax(0,1fr); } .task-collection, .approval-collection, .task-inspector, .approval-detail, .agent-collection, .agent-detail { padding: 17px; border-radius: 18px; } .task-meta { grid-template-columns: 1fr; } .form-grid { grid-template-columns: 1fr; } .details > div { grid-template-columns: 84px 1fr; } .inspector-empty { min-height: 250px; padding: 22px; } .voice-secondary-actions { gap: 6px 12px; } footer { flex-wrap: wrap; line-height: 1.6; } .toast { right: 16px; bottom: 16px; } }
@media (max-width: 1160px) { .new-task-button { display: grid; place-items: center; width: 46px; min-height: 42px; margin: 0 auto 14px; padding: 0; font-size: 0; } .new-task-button span { font-size: 19px; } }
@media (max-width: 620px) { .new-task-button { display: none; } .conversation-main { min-height: calc(100vh - 150px); } .conversation-scroll { min-height: 320px; } .message p, .final-transcript, .voice-response { font-size: 14px; } .hero-copy h1 { font-size: 29px; } .voice-card .voice-stage { grid-template-columns: 70px minmax(0,1fr); } .voice-card .orb-wrap { width: 66px; height: 66px; } .voice-card .voice-orb { width: 56px; height: 56px; min-height: 56px; } }
@media (prefers-reduced-motion: reduce) { *, *::before, *::after { scroll-behavior: auto !important; animation-duration: .01ms !important; animation-iteration-count: 1 !important; transition-duration: .01ms !important; } }
`;
