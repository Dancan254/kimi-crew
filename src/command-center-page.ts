import { COMMAND_CENTER_CSS, COMMAND_CENTER_HTML } from "./command-center-shell.js";

export { COMMAND_CENTER_CSS, COMMAND_CENTER_HTML };

export const COMMAND_CENTER_JS = `"use strict";

(() => {
  const byId = (id) => document.getElementById(id);
  let bearerToken = "";
  let tasks = [];
  let approvals = [];
  let workers = [];
  let selectedTaskId = "";
  let selectedTaskDetails = undefined;
  let selectedWorkerId = "";
  let selectedApprovalId = "";
  let eventAbort = undefined;
  let eventReconnect = undefined;
  let refreshTimer = undefined;
  let refreshSequence = 0;
  let selectionSequence = 0;
  let approvalDraftKey = "";
  let toastTimer = undefined;
  let room = undefined;
  let webSocketVoice = undefined;
  let voiceSession = undefined;
  let shouldAutoConnectVoice = true;
  let localAudioTrack = undefined;
  let talking = false;
  let startOperation = undefined;
  let activeTurnId = "";
  let currentVoiceExchangeId = "";
  const archivedVoiceExchanges = new Map();
  let latestUtteranceId = "";
  let latestGeneration = 0;
  const playbackElements = new Set();
  const VOICE_TEXT_TOPIC = "kimi-crew.voice.text";
  const initialTranscript = "Your live transcript will appear here.";
  const initialResponse = "I’m ready when you are. Tell me what you want to build.";

  function setText(id, value) {
    const element = byId(id);
    if (element) element.textContent = value;
  }

  function setStatus(id, value) {
    setText(id, value);
  }

  function errorMessage(error) {
    return error instanceof Error ? error.message : "The request could not be completed";
  }

  function humanState(state) {
    const labels = {
      INTAKE: "Intake",
      SPECIFYING: "Defining specification",
      AWAITING_SPEC_APPROVAL: "Specification approval",
      READY: "Ready",
      BASELINING: "Establishing baseline",
      RUNNING: "Running",
      VERIFYING: "Verifying",
      INDEPENDENT_REVIEW: "Independent review",
      AWAITING_HUMAN: "Awaiting you",
      BLOCKED: "Blocked",
      COMPLETED: "Completed",
      FAILED: "Failed",
      CANCELLED: "Cancelled",
    };
    return labels[state] || String(state).toLowerCase().replaceAll("_", " ");
  }

  function humanKind(kind) {
    return String(kind).replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().replaceAll("_", " ").replace(/^./, (letter) => letter.toUpperCase());
  }

  function relativeTime(value) {
    const timestamp = Date.parse(value);
    if (!Number.isFinite(timestamp)) return "";
    const seconds = Math.round((timestamp - Date.now()) / 1000);
    const formatter = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
    if (Math.abs(seconds) < 60) return formatter.format(seconds, "second");
    const minutes = Math.round(seconds / 60);
    if (Math.abs(minutes) < 60) return formatter.format(minutes, "minute");
    const hours = Math.round(minutes / 60);
    if (Math.abs(hours) < 24) return formatter.format(hours, "hour");
    return formatter.format(Math.round(hours / 24), "day");
  }

  function fullTime(value) {
    const timestamp = Date.parse(value);
    return Number.isFinite(timestamp) ? new Date(timestamp).toLocaleString() : value;
  }

  function workerRole(role) {
    const labels = {
      specifier: "Specifier",
      reproduction: "Reproduction worker",
      implementation: "Implementation worker",
      review: "Independent reviewer",
      verification: "Verification worker",
    };
    return labels[role] || humanKind(role) + " worker";
  }

  function workerStatusLabel(status) {
    return status === "RUNNING" ? "Working now" : status === "COMPLETED" ? "Completed" : status === "FAILED" ? "Failed" : status === "CANCELLED" ? "Cancelled" : "Pending";
  }

  function workerIsActive(worker) {
    return worker.assignment.status === "RUNNING";
  }

  function originLabel(origin) {
    const labels = { command_center: "Web", voice: "Voice", telegram: "Telegram", github: "GitHub", cli: "CLI", routine: "Routine" };
    return labels[origin] || humanKind(origin);
  }

  function workerLatestActivity(worker) {
    return worker.activities?.at(-1)?.summary || worker.result?.summary || "Assignment registered";
  }

  function workerTask(worker) {
    return tasks.find((task) => task.id === worker.assignment.taskId);
  }

  function formatDuration(startedAt, completedAt) {
    const started = Date.parse(startedAt);
    const ended = completedAt ? Date.parse(completedAt) : Date.now();
    if (!Number.isFinite(started) || !Number.isFinite(ended)) return "—";
    const seconds = Math.max(0, Math.floor((ended - started) / 1000));
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const remainder = seconds % 60;
    return hours ? hours + ":" + String(minutes).padStart(2, "0") + ":" + String(remainder).padStart(2, "0") : minutes + ":" + String(remainder).padStart(2, "0");
  }

  function makeListSection(title, entries, className = "") {
    if (!entries?.length) return undefined;
    const section = makeElement("section", "result-subsection " + className);
    section.append(makeElement("h4", "", title));
    const list = document.createElement("ul");
    for (const entry of entries) list.append(makeItem(entry));
    section.append(list);
    return section;
  }

  function showToast(message) {
    clearTimeout(toastTimer);
    setText("toast", message);
    byId("toast").hidden = false;
    toastTimer = setTimeout(() => {
      byId("toast").hidden = true;
    }, 4200);
  }

  async function api(path, options = {}) {
    if (!bearerToken) throw new Error("Connect with a bearer token first");
    const headers = new Headers(options.headers || {});
    headers.set("Authorization", "Bearer " + bearerToken);
    headers.set("Accept", "application/json");
    if (options.body !== undefined) headers.set("Content-Type", "application/json");
    const response = await fetch(path, { ...options, headers, credentials: "omit" });
    const contentType = response.headers.get("content-type") || "";
    const value = contentType.includes("json") ? await response.json() : undefined;
    if (!response.ok) {
      const detail = value && typeof value.detail === "string" ? value.detail : "Request failed with status " + response.status;
      const error = new Error(detail);
      error.status = response.status;
      throw error;
    }
    return value;
  }

  function makeElement(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function makeItem(label, className) {
    return makeElement("li", className, label);
  }

  function taskCategory(task) {
    if (["COMPLETED", "FAILED", "CANCELLED"].includes(task.state)) return "recent";
    if (task.state === "BLOCKED") return "blocked";
    if (task.state.startsWith("AWAITING_")) return "awaiting";
    return "active";
  }

  function taskButton(task) {
    const item = document.createElement("li");
    const button = makeElement("button", "task-button");
    button.type = "button";
    button.dataset.taskId = task.id;
    button.setAttribute("aria-pressed", String(task.id === selectedTaskId));
    button.setAttribute("aria-label", "Inspect task: " + task.objective + ", state " + humanState(task.state));
    const top = makeElement("span", "task-button-top");
    top.append(makeElement("span", "task-objective", task.objective), makeElement("span", "task-origin", originLabel(task.origin.interface)));
    const bottom = makeElement("span", "task-button-bottom");
    bottom.append(makeElement("span", "task-state " + task.state.toLowerCase(), humanState(task.state)), makeElement("time", "task-time", relativeTime(task.updatedAt)));
    button.append(top, bottom);
    button.addEventListener("click", () => {
      void selectTask(task.id).then(() => {
        if (window.innerWidth < 920) byId("task-inspector").scrollIntoView({ behavior: "smooth", block: "start" });
      });
    });
    item.append(button);
    return item;
  }

  function renderTaskGroup(id, group, emptyText) {
    const list = byId(id);
    list.replaceChildren();
    if (!group.length) {
      list.append(makeItem(emptyText, "empty"));
      return;
    }
    for (const task of group) list.append(taskButton(task));
  }

  function renderTasks() {
    const query = byId("task-search").value.trim().toLowerCase();
    const filter = byId("task-filter").value;
    const groups = {
      active: tasks.filter((task) => taskCategory(task) === "active"),
      awaiting: tasks.filter((task) => taskCategory(task) === "awaiting"),
      blocked: tasks.filter((task) => taskCategory(task) === "blocked"),
      recent: tasks.filter((task) => taskCategory(task) === "recent").sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)),
    };
    setText("nav-task-count", String(groups.active.length + groups.awaiting.length + groups.blocked.length));
    setText("metric-active", String(groups.active.length));
    setText("metric-awaiting", String(groups.awaiting.length));
    setText("metric-blocked", String(groups.blocked.length));
    setText("metric-completed", String(tasks.filter((task) => task.state === "COMPLETED").length));
    const targetCategory = filter === "completed" ? "recent" : filter;
    let visibleCount = 0;
    for (const [category, group] of Object.entries(groups)) {
      const filtered = group.filter((task) => (filter !== "completed" || task.state === "COMPLETED") && (!query || (task.objective + " " + humanState(task.state) + " " + task.repository.id).toLowerCase().includes(query)));
      const categoryVisible = filter === "all" || targetCategory === category;
      byId(category + "-tasks").closest("[data-task-group]").hidden = !categoryVisible;
      setText(category + "-group-count", String(filtered.length));
      renderTaskGroup(category + "-tasks", filtered, query ? "No matching tasks" : category === "awaiting" ? "You’re all clear" : category === "recent" ? "No recently finished tasks" : "No " + category + " tasks");
      if (categoryVisible) visibleCount += filtered.length;
    }
    byId("task-search-empty").hidden = visibleCount > 0 || tasks.length === 0;
  }

  function agentCard(worker) {
    const assignment = worker.assignment;
    const task = workerTask(worker);
    const active = workerIsActive(worker);
    const item = makeElement("li", "agent-card " + (active ? "running" : "finished") + (assignment.id === selectedWorkerId ? " selected" : ""));
    const button = makeElement("button", "agent-card-button");
    button.type = "button";
    button.dataset.workerId = assignment.id;
    button.setAttribute("aria-pressed", String(assignment.id === selectedWorkerId));
    button.setAttribute("aria-label", "Inspect " + workerRole(assignment.role) + " for " + (task?.objective || assignment.objective));
    const avatar = makeElement("span", "agent-avatar", assignment.role.charAt(0));
    avatar.dataset.role = assignment.role;
    avatar.setAttribute("aria-hidden", "true");
    const copy = makeElement("span", "agent-card-copy");
    const top = makeElement("span", "agent-card-top");
    const status = makeElement("span", "worker-status", workerStatusLabel(assignment.status));
    status.dataset.status = assignment.status;
    top.append(makeElement("strong", "", workerRole(assignment.role)), status);
    copy.append(top, makeElement("p", "agent-task-name", task?.objective || assignment.objective), makeElement("p", "", workerLatestActivity(worker)));
    const meta = makeElement("span", "agent-card-meta");
    const elapsed = makeElement("time", "", formatDuration(worker.registeredAt, worker.completedAt));
    elapsed.dataset.workerClock = "true";
    elapsed.dataset.started = worker.registeredAt;
    if (worker.completedAt) elapsed.dataset.ended = worker.completedAt;
    meta.append(makeElement("span", "", "Attempt " + assignment.attempt), elapsed);
    copy.append(meta);
    button.append(avatar, copy);
    button.addEventListener("click", () => selectWorker(assignment.id));
    item.append(button);
    return item;
  }

  function renderAgents() {
    const active = workers.filter(workerIsActive);
    const implementation = active.filter((worker) => worker.assignment.role === "implementation");
    const reviewing = active.filter((worker) => worker.assignment.role === "review");
    setText("nav-agent-count", String(active.length));
    byId("nav-agent-count").classList.toggle("has-items", active.length > 0);
    setText("metric-agents-active", String(active.length));
    setText("metric-agents-implementation", String(implementation.length));
    setText("metric-agents-review", String(reviewing.length));
    setText("metric-agents-finished", String(workers.filter((worker) => ["COMPLETED", "FAILED", "CANCELLED"].includes(worker.assignment.status)).length));
    if (selectedWorkerId && !workers.some((worker) => worker.assignment.id === selectedWorkerId)) selectedWorkerId = "";
    if (!selectedWorkerId && workers.length) selectedWorkerId = (active[0] || workers[0]).assignment.id;
    const query = byId("agent-search").value.trim().toLowerCase();
    const filter = byId("agent-filter").value;
    const visible = workers
      .filter((worker) => filter === "all" || (filter === "active" ? workerIsActive(worker) : !workerIsActive(worker)))
      .filter((worker) => {
        const task = workerTask(worker);
        return !query || (workerRole(worker.assignment.role) + " " + worker.assignment.objective + " " + (task?.objective || "") + " " + workerLatestActivity(worker)).toLowerCase().includes(query);
      })
      .sort((left, right) => Number(workerIsActive(right)) - Number(workerIsActive(left)) || right.updatedAt.localeCompare(left.updatedAt));
    setText("agent-list-count", String(visible.length));
    const list = byId("agent-list");
    list.replaceChildren();
    if (!visible.length) list.append(makeItem(workers.length ? "No agents match this view." : "No agents have started yet. Activity appears when orchestration begins.", "large-empty"));
    else for (const worker of visible) list.append(agentCard(worker));
    byId("agent-search-empty").hidden = visible.length > 0 || workers.length === 0;
    renderAgentDetail();
  }

  function renderAgentDetail() {
    const worker = workers.find((candidate) => candidate.assignment.id === selectedWorkerId);
    byId("agent-detail-empty").hidden = Boolean(worker);
    byId("agent-detail-content").hidden = !worker;
    if (!worker) return;
    const assignment = worker.assignment;
    const task = workerTask(worker);
    setText("agent-detail-heading", workerRole(assignment.role));
    setText("agent-detail-status", workerStatusLabel(assignment.status));
    byId("agent-detail-status").dataset.status = assignment.status;
    setText("agent-detail-avatar", assignment.role.charAt(0));
    byId("agent-detail-avatar").dataset.role = assignment.role;
    setText("agent-elapsed", formatDuration(worker.registeredAt, worker.completedAt));
    byId("agent-elapsed").dataset.workerClock = "true";
    byId("agent-elapsed").dataset.started = worker.registeredAt;
    if (worker.completedAt) byId("agent-elapsed").dataset.ended = worker.completedAt;
    else delete byId("agent-elapsed").dataset.ended;
    setText("agent-objective", assignment.objective);
    setText("agent-task-objective", task?.objective || "Related task");
    const meta = byId("agent-meta");
    meta.replaceChildren();
    addDetail(meta, "Status", workerStatusLabel(assignment.status));
    addDetail(meta, "Attempt", String(assignment.attempt));
    addDetail(meta, "Branch", assignment.branch || "Not assigned");
    addDetail(meta, "Updated", relativeTime(worker.updatedAt));
    addDetail(meta, "Writable scope", assignment.writableScope.length ? assignment.writableScope.join(", ") : "Read-only");
    addDetail(meta, "Timeout", Math.round(assignment.timeoutMs / 1000) + " seconds");
    const activity = byId("agent-activity");
    activity.replaceChildren();
    const entries = worker.activities || [];
    setText("agent-activity-count", entries.length + " update" + (entries.length === 1 ? "" : "s"));
    if (!entries.length) activity.append(makeItem("Waiting for the first worker update.", "muted"));
    for (const [index, entry] of entries.entries()) {
      const item = makeElement("li", index === entries.length - 1 ? "latest" : "");
      item.dataset.kind = entry.kind;
      item.append(makeElement("strong", "", entry.summary));
      if (entry.detail) item.append(makeElement("p", "activity-detail", entry.detail));
      item.append(makeElement("time", "", fullTime(entry.at)));
      activity.append(item);
    }
    const resultSection = byId("agent-result-section");
    resultSection.hidden = !worker.result;
    const resultDetails = byId("agent-result-details");
    resultDetails.replaceChildren();
    if (worker.result) {
      setText("agent-result-summary", worker.result.summary || "Worker returned a structured result.");
      for (const section of [
        makeListSection("Agent claims", worker.result.claims),
        makeListSection("Observations", worker.result.observations),
        makeListSection("Blockers", worker.result.blockers),
        makeListSection("Limitations", worker.result.limitations),
      ]) if (section) resultDetails.append(section);
      if (worker.result.changedFiles.length) {
        const section = makeElement("section", "result-subsection");
        section.append(makeElement("h4", "", "Changed files"));
        const files = makeElement("div", "file-chips");
        for (const file of worker.result.changedFiles) files.append(makeElement("span", "", file));
        section.append(files);
        resultDetails.append(section);
      }
      if (worker.result.verification.length) {
        const section = makeElement("section", "result-subsection");
        section.append(makeElement("h4", "", "Worker-reported verification"));
        const commands = makeElement("div", "verification-claims");
        for (const command of worker.result.verification) {
          const card = makeElement("div", "verification-claim");
          card.append(makeElement("strong", "", command.argv.join(" ")), makeElement("span", "", (command.timedOut ? "Timed out" : "Exit " + command.exitCode) + " · " + command.durationMs + " ms · independently rerun by orchestration when configured"));
          commands.append(card);
        }
        section.append(commands);
        resultDetails.append(section);
      }
    }
    const technical = byId("agent-technical-details");
    technical.replaceChildren();
    addDetail(technical, "Assignment ID", assignment.id, "mono");
    addDetail(technical, "Task ID", assignment.taskId, "mono");
    addDetail(technical, "Worktree", assignment.worktreePath || "Not assigned", "mono");
    addDetail(technical, "Session ID", assignment.sessionId || "Managed by worker adapter", "mono");
    addDetail(technical, "Started", fullTime(worker.registeredAt));
    if (worker.completedAt) addDetail(technical, "Finished", fullTime(worker.completedAt));
  }

  function selectWorker(workerId) {
    selectedWorkerId = workerId;
    renderAgents();
    if (window.innerWidth < 920) byId("agent-detail").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function openSelectedWorker() {
    showView("agents");
    renderAgents();
  }

  function renderTaskWorkers(details) {
    const container = byId("task-workers");
    container.replaceChildren();
    const assignedById = new Map(workers.filter((worker) => worker.assignment.taskId === details.task.id).map((worker) => [worker.assignment.id, worker]));
    for (const worker of details?.workers || []) assignedById.set(worker.assignment.id, worker);
    const assigned = [...assignedById.values()];
    if (!assigned.length) {
      container.append(makeElement("p", "muted", "No workers have started for this task."));
      return;
    }
    for (const worker of assigned) {
      const button = makeElement("button", "task-worker-button");
      button.type = "button";
      const avatar = makeElement("span", "agent-avatar", worker.assignment.role.charAt(0));
      avatar.dataset.role = worker.assignment.role;
      const copy = document.createElement("span");
      copy.append(makeElement("strong", "", workerRole(worker.assignment.role)), makeElement("small", "", workerLatestActivity(worker)));
      const status = makeElement("span", "worker-status", workerStatusLabel(worker.assignment.status));
      status.dataset.status = worker.assignment.status;
      button.append(avatar, copy, status);
      button.addEventListener("click", () => {
        selectedWorkerId = worker.assignment.id;
        if (!workers.some((candidate) => candidate.assignment.id === worker.assignment.id)) workers = [...workers, worker];
        openSelectedWorker();
      });
      container.append(button);
    }
  }

  function updateWorkerClocks() {
    for (const clock of document.querySelectorAll("[data-worker-clock]")) {
      clock.textContent = formatDuration(clock.dataset.started, clock.dataset.ended);
    }
  }

  function addDetail(list, term, value, className = "") {
    const row = document.createElement("div");
    row.append(makeElement("dt", "", term), makeElement("dd", className, value));
    list.append(row);
  }

  function addLinkDetail(list, term, value, url) {
    const row = document.createElement("div");
    const link = makeElement("a", "", value);
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    const description = document.createElement("dd");
    description.append(link);
    row.append(makeElement("dt", "", term), description);
    list.append(row);
  }

  function renderConversationContext() {
    const task = tasks.find((candidate) => candidate.id === selectedTaskId);
    byId("composer-context").hidden = !task;
    byId("quick-prompts").hidden = Boolean(task) || byId("conversation-history").children.length > 0;
    if (!currentVoiceExchangeId) setText("voice-response", task ? "This task is selected. Send a correction, ask for status, or review the next step." : initialResponse);
    byId("open-selected-task").disabled = !task;
    byId("conversation-journey").hidden = !task;
    setText("context-state", task ? humanState(task.state) : "New task");
    byId("context-state").dataset.state = task?.state || "";
    setText("conversation-task-summary", task ? task.objective : "A fresh piece of work");
    setText("conversation-task-detail", task ? "Messages and voice instructions steer this task. Progress and your next decision appear here." : "Your next message will create a task. Select existing work to steer it instead.");
    byId("task-objective").placeholder = task ? "Message Java Guy about this task…" : "Describe an outcome, a bug, or an idea…";
    setText("create-task-label", task ? "Send instruction" : "Send to crew");
    renderConversationJourney(task);
    renderConversationNextAction(task);
    renderConversationAgents(task);
  }

  function renderConversationJourney(task) {
    const stages = {
      specification: task ? task.specification && !["INTAKE", "SPECIFYING", "AWAITING_SPEC_APPROVAL"].includes(task.state) ? "complete" : "active" : "",
      implementation: task ? task.candidate || ["VERIFYING", "INDEPENDENT_REVIEW", "AWAITING_HUMAN", "COMPLETED"].includes(task.state) ? "complete" : ["READY", "BASELINING", "RUNNING"].includes(task.state) ? "active" : "" : "",
      verification: task ? task.candidate || task.state === "COMPLETED" ? "complete" : ["VERIFYING", "INDEPENDENT_REVIEW"].includes(task.state) ? "active" : "" : "",
      delivery: task ? task.pullRequest || task.state === "COMPLETED" ? "complete" : task.candidate && task.state === "AWAITING_HUMAN" ? "active" : "" : "",
    };
    for (const item of byId("conversation-journey").querySelectorAll("li")) {
      item.classList.toggle("active", stages[item.dataset.journey] === "active");
      item.classList.toggle("complete", stages[item.dataset.journey] === "complete");
    }
  }

  function renderConversationNextAction(task) {
    const approval = task ? approvals.find((candidate) => candidate.taskId === task.id && candidate.status === "PENDING") : undefined;
    const card = byId("conversation-next-card");
    const button = byId("conversation-next-button");
    delete button.dataset.approvalId;
    delete button.dataset.pullRequestUrl;
    delete button.dataset.taskDetails;
    card.hidden = !approval && !task?.pullRequest && !(task?.state === "BLOCKED" || task?.blockers.length);
    if (approval) {
      const titles = { SPECIFICATION: "Review the specification", COMMIT: "Approve the verified commit", PULL_REQUEST: "Approve the pull request" };
      const details = {
        SPECIFICATION: (approval.context?.acceptanceCriteria?.length || 0) + " acceptance criteria and the verification plan are ready for your decision.",
        COMMIT: "Review the exact patch, changed files, and verification evidence before committing.",
        PULL_REQUEST: "Review the repository, branches, and exact commit before publishing the pull request.",
      };
      setText("conversation-next-title", titles[approval.kind] || humanKind(approval.kind) + " approval");
      setText("conversation-next-detail", details[approval.kind] || approval.reason || "Review the exact action before making a decision.");
      button.dataset.approvalId = approval.id;
      setText("conversation-next-button", "Review request →");
      return;
    }
    if (task?.pullRequest) {
      setText("conversation-next-title", "Your pull request is ready");
      setText("conversation-next-detail", "Pull request #" + task.pullRequest.number + " is open. GitHub checks and human review remain authoritative.");
      button.dataset.pullRequestUrl = task.pullRequest.url;
      setText("conversation-next-button", "Open pull request →");
      return;
    }
    if (task?.state === "BLOCKED" || task?.blockers.length) {
      setText("conversation-next-title", "This task needs your attention");
      setText("conversation-next-detail", task.blockers.join(" ") || "Inspect the failure and recovery options in the task timeline.");
      button.dataset.taskDetails = "true";
      setText("conversation-next-button", "Inspect blocker →");
    }
  }

  function renderConversationAgents(task) {
    const card = byId("conversation-agents-card");
    const container = byId("conversation-agents");
    container.replaceChildren();
    if (!task) {
      card.hidden = true;
      return;
    }
    const assigned = new Map(workers.filter((worker) => worker.assignment.taskId === task.id).map((worker) => [worker.assignment.id, worker]));
    if (selectedTaskDetails?.task.id === task.id) {
      for (const worker of selectedTaskDetails.workers || []) assigned.set(worker.assignment.id, worker);
    }
    const visible = [...assigned.values()].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)).slice(0, 4);
    card.hidden = visible.length === 0;
    for (const worker of visible) {
      const button = makeElement("button", "conversation-agent");
      button.type = "button";
      const avatar = makeElement("span", "agent-avatar", worker.assignment.role.charAt(0));
      avatar.dataset.role = worker.assignment.role;
      const copy = document.createElement("span");
      copy.append(makeElement("strong", "", workerRole(worker.assignment.role) + " · " + workerStatusLabel(worker.assignment.status)), makeElement("small", "", workerLatestActivity(worker)));
      button.append(avatar, copy);
      button.addEventListener("click", () => {
        selectedWorkerId = worker.assignment.id;
        if (!workers.some((candidate) => candidate.assignment.id === worker.assignment.id)) workers = [...workers, worker];
        openSelectedWorker();
      });
      container.append(button);
    }
  }

  function renderConversationEvents(details) {
    const container = byId("conversation-task-events");
    container.replaceChildren();
    if (!details?.task || details.task.id !== selectedTaskId) return;
    const transitions = (details.transitions || []).filter((entry) => entry.toState !== "INTAKE").slice(-3);
    for (const transition of transitions) {
      const article = makeElement("article", "message crew-message task-event");
      const meta = makeElement("div", "message-meta");
      meta.append(makeElement("span", "crew-glyph", "K"), makeElement("span", "", "Java Guy"), makeElement("span", "message-time", relativeTime(transition.at)));
      article.append(meta, makeElement("p", "voice-response", transition.reason || humanState(transition.toState)));
      container.append(article);
    }
  }

  function renderTaskSpecification(task) {
    const container = byId("task-specification");
    container.replaceChildren();
    if (!task.specification) {
      container.append(makeElement("p", "muted", "No specification has been submitted yet."));
      return;
    }
    container.append(makeElement("p", "spec-outcome", task.specification.outcome));
    container.append(makeElement("p", "spec-problem", task.specification.problem));
    for (const [title, entries] of [["Non-goals", task.specification.non_goals], ["Constraints", task.specification.constraints], ["Risk areas", task.specification.risk?.areas]]) {
      const section = makeListSection(title, entries);
      if (section) container.append(section);
    }
    if (task.specification.risk?.level) container.append(makeElement("p", "muted", "Risk: " + task.specification.risk.level + (task.specification.risk.rollback ? " · Rollback: " + task.specification.risk.rollback : "")));
    const criteria = makeElement("ul", "criteria-list");
    for (const criterion of task.specification.acceptance_criteria || []) {
      const item = document.createElement("li");
      item.append(makeElement("strong", "", criterion.id), makeElement("span", "", criterion.statement));
      if (criterion.verification?.length) item.append(makeElement("small", "", "Verify: " + criterion.verification.join(" · ")));
      criteria.append(item);
    }
    container.append(criteria);
    if (task.executionPlan) {
      const plan = makeElement("details", "execution-plan");
      plan.append(makeElement("summary", "", "Execution plan · " + (task.executionPlan.kind === "bug" ? "Bug fix" : "Feature")));
      const commands = makeElement("div", "verification-claims");
      for (const check of task.executionPlan.acceptanceChecks) {
        const command = makeElement("div", "verification-claim");
        command.append(makeElement("strong", "", check.criterionId + " · " + check.argv.join(" ")), makeElement("span", "", (check.cwd || ".") + " · independently rerun before and after implementation"));
        commands.append(command);
      }
      plan.append(commands, makeElement("p", "muted", "Proposed commit: " + task.executionPlan.commitMessage));
      container.append(plan);
    }
  }

  function renderTaskTimeline(details) {
    const timeline = byId("task-timeline");
    timeline.replaceChildren();
    const transitions = (details?.transitions || []).map((entry) => ({
      title: humanState(entry.toState),
      detail: entry.reason,
      actor: entry.actor,
      at: entry.at,
    }));
    const steering = (details?.steering || []).map((entry) => ({
      title: entry.intent === "status" ? "Status requested" : entry.intent === "cancel" ? "Cancellation requested" : entry.intent === "queue" ? "Instruction queued" : "Steering " + entry.status.toLowerCase(),
      detail: entry.instruction,
      actor: entry.actor,
      at: entry.receivedAt,
    }));
    const entries = [...transitions, ...steering].sort((left, right) => left.at.localeCompare(right.at));
    if (!entries.length) {
      timeline.append(makeItem("No activity recorded.", "muted"));
      return;
    }
    for (const entry of entries) {
      const item = document.createElement("li");
      item.append(makeElement("strong", "", entry.title), makeElement("p", "", entry.detail), makeElement("time", "", entry.actor + " · " + fullTime(entry.at)));
      timeline.append(item);
    }
  }

  function renderTaskEvidence(details) {
    const list = byId("task-evidence");
    list.replaceChildren();
    const evidence = details?.evidence || [];
    if (!evidence.length) {
      list.append(makeItem("No evidence recorded yet.", "muted"));
      return;
    }
    for (const record of evidence) {
      const item = document.createElement("li");
      item.dataset.result = record.result;
      item.append(makeElement("span", "evidence-result", record.result), makeElement("strong", "", (record.criterionId ? record.criterionId + " · " : "") + record.summary), makeElement("p", "", record.classification.toLowerCase().replaceAll("_", " ") + " · " + record.source + " · " + fullTime(record.timestamp)));
      if (record.command) item.append(makeElement("p", "evidence-command", record.command.argv.join(" ") + " · exit " + record.command.exitCode + " · " + record.command.durationMs + " ms"));
      if (record.limitations?.length) item.append(makeElement("p", "", "Limitations: " + record.limitations.join(" ")));
      if (record.artifactReference) {
        const link = makeElement("a", "text-link", "Open artifact →");
        link.href = record.artifactReference;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        item.append(link);
      }
      list.append(item);
    }
  }

  function renderCompletionReport(report) {
    const section = byId("task-completion-section");
    const container = byId("task-completion");
    container.replaceChildren();
    section.hidden = !report;
    if (!report) return;
    for (const [title, entries] of [["Built", report.built], ["Verified", report.verified], ["Blocked", report.blocked], ["Limitations", report.limitations]]) {
      const part = makeListSection(title, entries);
      if (part) container.append(part);
    }
  }

  function renderTaskDetails(details) {
    if (details.task.id !== selectedTaskId) return;
    if (selectedTaskDetails?.task.id === details.task.id && details.task.version < selectedTaskDetails.task.version) return;
    selectedTaskDetails = details;
    const task = details.task;
    byId("task-inspector-empty").hidden = true;
    byId("task-inspector-content").hidden = false;
    byId("steering-task-id").value = task.id;
    setText("selected-task-summary", task.objective);
    setText("selected-task-state", humanState(task.state));
    byId("selected-task-state").dataset.state = task.state;
    const terminal = ["COMPLETED", "FAILED", "CANCELLED"].includes(task.state);
    byId("quick-cancel").disabled = terminal;
    byId("send-steering").disabled = terminal;
    const detailsList = byId("task-details");
    detailsList.replaceChildren();
    addDetail(detailsList, "State", humanState(task.state));
    addDetail(detailsList, "Updated", relativeTime(task.updatedAt));
    addDetail(detailsList, "Repository", task.repository.id);
    addDetail(detailsList, "Origin", originLabel(task.origin.interface));
    if (task.pullRequest) addLinkDetail(detailsList, "Pull request", "#" + task.pullRequest.number + " · " + task.pullRequest.url, task.pullRequest.url);
    if (task.blockers.length) addDetail(detailsList, "Blockers", task.blockers.join("\\n"));
    if (task.limitations.length) addDetail(detailsList, "Limitations", task.limitations.join("\\n"));
    const technical = byId("task-technical-details");
    technical.replaceChildren();
    addDetail(technical, "Task ID", task.id, "mono");
    addDetail(technical, "Correlation", task.correlationId, "mono");
    addDetail(technical, "Repository root", task.repository.root, "mono");
    addDetail(technical, "Default branch", task.repository.defaultBranch);
    addDetail(technical, "Writable paths", task.repository.writablePaths.join(", "));
    addDetail(technical, "Created", fullTime(task.createdAt));
    renderTaskSpecification(task);
    renderTaskWorkers(details);
    renderTaskTimeline(details);
    renderTaskEvidence(details);
    renderCompletionReport(details.completionReport);
    renderConversationEvents(details);
    renderTasks();
    renderConversationContext();
  }

  function clearTaskDetails() {
    selectedTaskDetails = undefined;
    byId("task-inspector-empty").hidden = false;
    byId("task-inspector-content").hidden = true;
    byId("steering-task-id").value = "";
  }

  async function syncVoiceTask() {
    if (voiceSession) {
      if (selectedTaskId) voiceSession.taskId = selectedTaskId;
      else delete voiceSession.taskId;
    }
    if (!webSocketVoice && !room) return;
    try {
      if (selectedTaskId) await performVoiceRpc("select_task", latestUtteranceId || crypto.randomUUID(), selectedTaskId);
      else await performVoiceRpc("clear_task", latestUtteranceId || crypto.randomUUID());
    } catch (error) {
      showToast("Task selected, but voice context will update on the next turn: " + errorMessage(error));
    }
  }

  async function selectTask(taskId, showTaskView = false) {
    const generation = ++selectionSequence;
    selectedTaskId = taskId;
    clearTaskDetails();
    byId("conversation-task-events").replaceChildren();
    renderTasks();
    renderConversationContext();
    void syncVoiceTask();
    try {
      const result = await api("/v1/tasks/" + encodeURIComponent(taskId));
      if (generation !== selectionSequence || selectedTaskId !== taskId) return;
      renderTaskDetails({ transitions: [], steering: [], approvals: [], evidence: [], workers: [], ...result });
      if (showTaskView) showView("tasks");
    } catch (error) {
      if (generation !== selectionSequence) return;
      setStatus("steering-status", errorMessage(error));
      showToast(errorMessage(error));
    }
  }

  function clearTaskSelection() {
    selectionSequence += 1;
    selectedTaskId = "";
    clearTaskDetails();
    byId("conversation-task-events").replaceChildren();
    renderTasks();
    renderConversationContext();
    void syncVoiceTask();
  }

  function approvalTitle(approval) {
    const context = approval.context || {};
    if (approval.kind === "SPECIFICATION" && typeof context.title === "string") return context.title;
    if (approval.kind === "COMMIT") return typeof context.commitMessage === "string" ? context.commitMessage : "Commit verified changes";
    if (approval.kind === "PULL_REQUEST") return typeof context.title === "string" ? context.title : "Open pull request";
    if (approval.kind === "LEARNING" && typeof context.title === "string") return context.title;
    if (approval.kind === "POLICY" && typeof context.title === "string") return context.title;
    if (approval.kind === "MERGE") return "Merge approved changes";
    if (approval.kind === "DEPLOYMENT") return "Deploy approved changes";
    const task = tasks.find((candidate) => candidate.id === approval.taskId);
    return task?.objective || humanKind(approval.kind) + " request";
  }

  function approvalCard(approval) {
    const item = makeElement("li", "approval-card " + (approval.status === "PENDING" ? "pending" : "decided") + (approval.id === selectedApprovalId ? " selected" : ""));
    const button = makeElement("button", "approval-card-button");
    button.type = "button";
    button.setAttribute("aria-label", (approval.status === "PENDING" ? "Review " : "Inspect ") + humanKind(approval.kind) + " request for " + approvalTitle(approval));
    const top = makeElement("span", "approval-card-top");
    top.append(makeElement("span", "approval-kind", humanKind(approval.kind)), makeElement("span", "approval-status-label", approval.status === "PENDING" ? relativeTime(approval.requestedAt) : humanState(approval.status)));
    button.append(top, makeElement("h3", "", approvalTitle(approval)), makeElement("p", "", approval.status === "PENDING" ? "Review action and context →" : "Decided " + relativeTime(approval.decidedAt || approval.requestedAt)));
    button.addEventListener("click", () => selectApproval(approval.id));
    item.append(button);
    return item;
  }

  function renderApprovals() {
    const pending = approvals.filter((approval) => approval.status === "PENDING").sort((left, right) => right.requestedAt.localeCompare(left.requestedAt));
    const history = approvals.filter((approval) => approval.status !== "PENDING").sort((left, right) => (right.decidedAt || right.requestedAt).localeCompare(left.decidedAt || left.requestedAt));
    setText("nav-approval-count", String(pending.length));
    byId("nav-approval-count").classList.toggle("has-items", pending.length > 0);
    setText("pending-approval-count", String(pending.length));
    setText("approval-history-count", String(history.length));
    const pendingList = byId("pending-approvals");
    pendingList.replaceChildren();
    if (!pending.length) pendingList.append(makeItem("Nothing needs your decision.", "large-empty"));
    else for (const approval of pending) pendingList.append(approvalCard(approval));
    const historyList = byId("approval-history");
    historyList.replaceChildren();
    if (!history.length) historyList.append(makeItem("No previous decisions", "empty"));
    else for (const approval of history) historyList.append(approvalCard(approval));
    if (selectedApprovalId && !approvals.some((approval) => approval.id === selectedApprovalId)) selectedApprovalId = "";
    if (!selectedApprovalId && pending.length) selectedApprovalId = pending[0].id;
    renderApprovalDetail();
  }

  function selectApproval(approvalId) {
    if (selectedApprovalId !== approvalId) byId("approval-detail").scrollTop = 0;
    selectedApprovalId = approvalId;
    renderApprovals();
    if (window.innerWidth < 920) byId("approval-detail").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function setApprovalDecision(decision) {
    byId("approval-decision").value = decision;
    byId("choose-approve").setAttribute("aria-pressed", String(decision === "APPROVED"));
    byId("choose-reject").setAttribute("aria-pressed", String(decision === "REJECTED"));
    const submit = byId("submit-approval");
    submit.classList.toggle("approve", decision === "APPROVED");
    submit.classList.toggle("reject", decision === "REJECTED");
    submit.textContent = decision === "APPROVED" ? "Confirm approval" : "Confirm rejection";
    setStatus("approval-status", "");
  }

  function appendApprovalValue(list, key, value) {
    if (!Array.isArray(value)) {
      addDetail(list, humanKind(key), typeof value === "string" ? value : JSON.stringify(value));
      return;
    }
    const row = document.createElement("div");
    const description = document.createElement("dd");
    const values = makeElement("ul", "approval-value-list");
    for (const entry of value) {
      const item = document.createElement("li");
      if (typeof entry === "string") item.textContent = entry;
      else if (entry && typeof entry === "object" && typeof entry.statement === "string") {
        item.append(makeElement("strong", "", entry.id || "Acceptance criterion"), makeElement("span", "", entry.statement));
      } else if (entry && typeof entry === "object" && Array.isArray(entry.argv)) {
        item.append(makeElement("strong", "", entry.criterionId || "Verification"), makeElement("span", "", entry.argv.join(" ")), makeElement("small", "", (entry.cwd || ".") + " · independently rerun"));
      } else item.textContent = JSON.stringify(entry);
      values.append(item);
    }
    description.append(values);
    row.append(makeElement("dt", "", humanKind(key)), description);
    list.append(row);
  }

  function renderApprovalDetail() {
    const approval = approvals.find((candidate) => candidate.id === selectedApprovalId);
    byId("approval-detail-empty").hidden = Boolean(approval);
    byId("approval-detail-content").hidden = !approval;
    if (!approval) {
      approvalDraftKey = "";
      return;
    }
    setText("approval-kind", humanKind(approval.kind));
    setText("approval-requested", relativeTime(approval.requestedAt));
    setText("approval-title", (approval.status === "PENDING" ? "Review " : "") + humanKind(approval.kind).toLowerCase() + " request");
    setText("approval-task-objective", approvalTitle(approval));
    setText("approval-requested-by", approval.requestedBy);
    setText("approval-action-digest", approval.actionDigest);
    setText("approval-technical-id", approval.id);
    byId("approval-id").value = approval.id;
    byId("approval-form").hidden = approval.status !== "PENDING";
    const contextList = byId("approval-context-list");
    contextList.replaceChildren();
    const entries = Object.entries(approval.context || {});
    if (!entries.length) addDetail(contextList, "Context", "No additional context supplied");
    for (const [key, value] of entries) appendApprovalValue(contextList, key, value);
    byId("approval-context").hidden = true;
    const nextDraftKey = approval.id + ":" + approval.actionDigest;
    if (approvalDraftKey !== nextDraftKey) {
      approvalDraftKey = nextDraftKey;
      byId("approval-note").value = "";
      setApprovalDecision("APPROVED");
    }
  }

  function showView(view, updateHash = true) {
    if (!["conversation", "tasks", "agents", "approvals"].includes(view)) view = "conversation";
    document.body.dataset.view = view;
    for (const section of document.querySelectorAll(".app-view")) section.hidden = section.id !== view;
    for (const button of document.querySelectorAll("[data-view-target]")) {
      const active = button.dataset.viewTarget === view;
      button.classList.toggle("active", active);
      if (button.classList.contains("nav-link")) {
        if (active) button.setAttribute("aria-current", "page");
        else button.removeAttribute("aria-current");
      }
    }
    if (updateHash && window.location.hash !== "#" + view) history.pushState(undefined, "", "#" + view);
    document.title = (view === "conversation" ? "Kimi Crew" : humanKind(view) + " · Kimi Crew");
    window.scrollTo({ top: 0, behavior: "smooth" });
    if (view === "tasks" && !selectedTaskId && tasks.length) void selectTask(tasks[0].id);
    if (view === "approvals") renderApprovals();
  }

  async function refreshWorkspace() {
    if (!bearerToken) {
      setStatus("connection-status", "Connect your workspace");
      return;
    }
    const sequence = ++refreshSequence;
    try {
      const [taskResult, approvalResult, repositoryResult, workerResult] = await Promise.all([
        api("/v1/tasks"),
        api("/v1/approvals"),
        api("/v1/repositories").catch(() => ({ repositories: [] })),
        api("/v1/workers").catch(() => undefined),
      ]);
      if (sequence !== refreshSequence) return;
      const repository = repositoryResult.repositories[0];
      if (repository && !byId("repository-id").value) {
        byId("repository-id").value = repository.id;
        byId("repository-root").value = repository.root;
        byId("repository-branch").value = repository.defaultBranch;
        byId("repository-paths").value = repository.writablePaths.join(", ");
      }
      tasks = [...taskResult.tasks].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
      approvals = [...approvalResult.approvals];
      if (workerResult) workers = [...workerResult.workers];
      if (selectedTaskId && !tasks.some((task) => task.id === selectedTaskId)) {
        selectedTaskId = "";
        clearTaskDetails();
      }
      renderTasks();
      renderAgents();
      renderApprovals();
      renderConversationContext();
      setStatus("connection-status", "Workspace connected");
      byId("connection-status").dataset.state = "connected";
      byId("connection-panel").hidden = true;
      if (selectedTaskId) {
        try {
          const result = await api("/v1/tasks/" + encodeURIComponent(selectedTaskId));
          if (sequence === refreshSequence && selectedTaskId === result.task.id) renderTaskDetails({ transitions: [], steering: [], approvals: [], evidence: [], workers: [], ...result });
        } catch (error) {
          if (sequence === refreshSequence) setStatus("steering-status", "Task details could not be refreshed: " + errorMessage(error));
        }
      }
      if (shouldAutoConnectVoice && !voiceConnected() && !byId("connect-voice").disabled) void connectVoiceSession();
    } catch (error) {
      if (sequence !== refreshSequence) return;
      setStatus("connection-status", error?.status === 401 ? errorMessage(error) : "Workspace update failed · showing last known state");
      byId("connection-status").dataset.state = "error";
      if (error?.status === 401) {
        sessionStorage.removeItem("kimi-crew.workspace-token");
        byId("connection-panel").hidden = false;
      }
    }
  }

  function scheduleRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => void refreshWorkspace(), 100);
  }

  function parseEventBlock(block) {
    let eventType = "message";
    const data = [];
    for (const line of block.split("\\n")) {
      if (line.startsWith("event:")) eventType = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
    }
    return { eventType, data: data.join("\\n") };
  }

  async function listenForEvents() {
    clearTimeout(eventReconnect);
    eventAbort = new AbortController();
    const controller = eventAbort;
    try {
      const response = await fetch("/v1/events", { headers: { Authorization: "Bearer " + bearerToken, Accept: "text/event-stream" }, credentials: "omit", signal: controller.signal });
      if (!response.ok || !response.body) throw new Error("Event stream failed with status " + response.status);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        buffer += decoder.decode(part.value, { stream: true }).replace(/\\r\\n/g, "\\n");
        const blocks = buffer.split("\\n\\n");
        buffer = blocks.pop() || "";
        for (const block of blocks) {
          const event = parseEventBlock(block);
          if (event.eventType === "ready" || event.data) scheduleRefresh();
        }
      }
      if (!controller.signal.aborted) throw new Error("Event stream ended");
    } catch (error) {
      if (!controller.signal.aborted && bearerToken) {
        setStatus("connection-status", "Reconnecting live updates…");
        byId("connection-status").dataset.state = "error";
        eventReconnect = setTimeout(() => void listenForEvents(), 1500);
      }
    }
  }

  function startNewTask() {
    clearTaskSelection();
    showView("conversation");
    byId("task-objective").focus();
  }

  for (const button of document.querySelectorAll("[data-view-target]")) button.addEventListener("click", () => showView(button.dataset.viewTarget));
  window.addEventListener("hashchange", () => showView(window.location.hash.slice(1), false));
  showView(window.location.hash.slice(1) || "conversation", false);
  byId("new-task-button").addEventListener("click", startNewTask);
  byId("topbar-new-task").addEventListener("click", startNewTask);
  byId("tasks-new-task").addEventListener("click", startNewTask);
  byId("clear-task-selection").addEventListener("click", clearTaskSelection);
  byId("open-selected-task").addEventListener("click", () => {
    showView("tasks");
    if (window.innerWidth < 920) byId("task-inspector").scrollIntoView({ behavior: "smooth", block: "start" });
  });
  byId("conversation-next-button").addEventListener("click", () => {
    const button = byId("conversation-next-button");
    if (button.dataset.pullRequestUrl) {
      window.open(button.dataset.pullRequestUrl, "_blank", "noopener,noreferrer");
      return;
    }
    if (button.dataset.taskDetails) {
      showView("tasks");
      return;
    }
    const approvalId = button.dataset.approvalId;
    if (!approvalId) return;
    selectApproval(approvalId);
    showView("approvals");
  });
  byId("talk-to-task").addEventListener("click", () => {
    showView("conversation");
    if (voiceConnected() && !talking) void beginTalking();
  });
  byId("task-search").addEventListener("input", renderTasks);
  byId("task-filter").addEventListener("change", renderTasks);
  byId("agent-search").addEventListener("input", renderAgents);
  byId("agent-filter").addEventListener("change", renderAgents);
  byId("task-view-agents").addEventListener("click", () => {
    const assigned = workers.filter((worker) => worker.assignment.taskId === selectedTaskId);
    if (assigned.length) selectedWorkerId = (assigned.find(workerIsActive) || assigned[0]).assignment.id;
    openSelectedWorker();
  });
  byId("agent-open-task").addEventListener("click", () => {
    const worker = workers.find((candidate) => candidate.assignment.id === selectedWorkerId);
    if (worker) void selectTask(worker.assignment.taskId, true);
  });
  setInterval(updateWorkerClocks, 1000);
  for (const button of document.querySelectorAll("[data-prompt]")) button.addEventListener("click", () => {
    clearTaskSelection();
    byId("task-objective").value = button.dataset.prompt;
    byId("task-objective").focus();
  });

  byId("connection-form").addEventListener("submit", (event) => {
    event.preventDefault();
    bearerToken = byId("bearer-token").value;
    byId("bearer-token").value = "";
    if (!bearerToken) return;
    if (byId("remember-workspace").checked) sessionStorage.setItem("kimi-crew.workspace-token", bearerToken);
    else sessionStorage.removeItem("kimi-crew.workspace-token");
    eventAbort?.abort();
    shouldAutoConnectVoice = true;
    setStatus("connection-status", "Connecting workspace…");
    void refreshWorkspace();
    void listenForEvents();
  });
  byId("refresh-workspace").addEventListener("click", () => void refreshWorkspace());
  function openWorkspaceSettings() {
    byId("connection-panel").hidden = false;
    byId("bearer-token").focus();
  }
  byId("workspace-settings").addEventListener("click", openWorkspaceSettings);
  byId("topbar-workspace-settings").addEventListener("click", openWorkspaceSettings);
  byId("task-objective").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      byId("task-form").requestSubmit();
    }
  });

  byId("task-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const submit = byId("create-task");
    const objective = byId("task-objective").value.trim();
    if (!objective) return;
    submit.disabled = true;
    setStatus("task-intake-status", selectedTaskId ? "Sending instruction…" : "Creating task…");
    try {
      const conversation = await api("/v1/conversation", {
        method: "POST",
        body: JSON.stringify({ message: objective, ...(selectedTaskId ? { taskId: selectedTaskId } : {}) }),
      });
      if (conversation.handled) {
        appendExchange(objective, conversation.text);
        byId("task-objective").value = "";
        setStatus("task-intake-status", "");
        return;
      }
      if (selectedTaskId) {
        await api("/v1/tasks/" + encodeURIComponent(selectedTaskId) + "/steering", {
          method: "POST",
          headers: { "Idempotency-Key": crypto.randomUUID() },
          body: JSON.stringify({ intent: "steer", instruction: objective }),
        });
        appendExchange(objective, "Got it. Your instruction is attached to this task’s timeline.");
        setStatus("task-intake-status", "Instruction sent to the crew.");
      } else {
        const result = await api("/v1/tasks", {
          method: "POST",
          headers: { "Idempotency-Key": crypto.randomUUID() },
          body: JSON.stringify({ objective, repository: { id: byId("repository-id").value, root: byId("repository-root").value, defaultBranch: byId("repository-branch").value, writablePaths: byId("repository-paths").value.split(",").map((path) => path.trim()).filter(Boolean) } }),
        });
        appendExchange(objective, "Task created. Kimi is preparing a specification for your approval.");
        selectedTaskId = result.task.id;
        selectionSequence += 1;
        tasks = [result.task, ...tasks.filter((task) => task.id !== result.task.id)];
        clearTaskDetails();
        renderTasks();
        renderConversationContext();
        void syncVoiceTask();
        setStatus("task-intake-status", "Task created. Kimi is preparing the specification.");
      }
      byId("task-objective").value = "";
      await refreshWorkspace();
    } catch (error) {
      setStatus("task-intake-status", errorMessage(error));
    } finally {
      submit.disabled = false;
    }
  });

  function setSteeringIntent(intent) {
    byId("steering-intent").value = intent;
    for (const button of document.querySelectorAll("[data-steering-intent]")) button.classList.toggle("selected", button.dataset.steeringIntent === intent);
    byId("steering-instruction").disabled = intent === "status";
    byId("steering-instruction").placeholder = intent === "queue" ? "What should happen after the current turn?" : "What should Java Guy do differently?";
    setText("send-steering", intent === "status" ? "Request status" : intent === "queue" ? "Queue instruction" : "Send instruction");
  }

  for (const button of document.querySelectorAll("[data-steering-intent]")) button.addEventListener("click", () => setSteeringIntent(button.dataset.steeringIntent));
  byId("steering-intent").addEventListener("change", () => setSteeringIntent(byId("steering-intent").value));

  async function submitSteering(intent, supplied) {
    if (!selectedTaskId) return;
    const instruction = supplied || (intent === "cancel" ? "Cancel requested from command center" : "Status requested from command center");
    setStatus("steering-status", "Sending " + intent + " command…");
    try {
      await api("/v1/tasks/" + encodeURIComponent(selectedTaskId) + "/steering", { method: "POST", headers: { "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify({ intent, instruction }) });
      byId("steering-instruction").value = "";
      setStatus("steering-status", intent === "status" ? "Status refreshed." : intent === "cancel" ? "Task cancelled." : "Command added to the task timeline.");
      showToast(intent === "cancel" ? "Task cancelled" : "Instruction sent");
      await refreshWorkspace();
    } catch (error) {
      setStatus("steering-status", errorMessage(error));
    }
  }

  byId("steering-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const intent = byId("steering-intent").value;
    const instruction = byId("steering-instruction").value.trim();
    if ((intent === "steer" || intent === "queue") && !instruction) {
      setStatus("steering-status", "Add an instruction first.");
      byId("steering-instruction").focus();
      return;
    }
    void submitSteering(intent, instruction);
  });
  byId("quick-status").addEventListener("click", () => void submitSteering("status", ""));
  byId("quick-cancel").addEventListener("click", () => {
    if (selectedTaskId && window.confirm("Cancel this task? Active work will be stopped and the decision will be recorded.")) void submitSteering("cancel", "Cancel requested from task details");
  });
  byId("approval-open-task").addEventListener("click", () => {
    const approval = approvals.find((candidate) => candidate.id === selectedApprovalId);
    if (approval) void selectTask(approval.taskId, true);
  });
  for (const button of document.querySelectorAll("[data-approval-choice]")) button.addEventListener("click", () => setApprovalDecision(button.dataset.approvalChoice));
  byId("approval-detail-content").insertBefore(byId("approval-form"), document.querySelector(".approval-context-section"));
  byId("approval-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const approvalId = byId("approval-id").value;
    const note = byId("approval-note").value.trim();
    const decision = byId("approval-decision").value;
    const submit = byId("submit-approval");
    submit.disabled = true;
    setStatus("approval-status", "Recording your decision…");
    try {
      const result = await api("/v1/approvals/" + encodeURIComponent(approvalId) + "/decision", { method: "POST", body: JSON.stringify({ decision, ...(note ? { note } : {}) }) });
      approvals = approvals.map((approval) => approval.id === result.approval.id ? result.approval : approval);
      selectedApprovalId = "";
      byId("approval-id").value = "";
      byId("approval-note").value = "";
      renderApprovals();
      renderConversationContext();
      showToast(decision === "APPROVED" ? "Approval recorded" : "Rejection recorded");
      setStatus("approval-status", "Decision recorded.");
      await refreshWorkspace();
    } catch (error) {
      setStatus("approval-status", errorMessage(error));
    } finally {
      submit.disabled = false;
    }
  });

  function appendMessage(role, text) {
    const article = makeElement("article", "message " + (role === "user" ? "user-message" : "crew-message"));
    const meta = makeElement("div", "message-meta");
    if (role === "crew") meta.append(makeElement("span", "crew-glyph", "K"));
    meta.append(makeElement("span", "", role === "crew" ? "Java Guy" : "You"));
    if (role === "crew") meta.append(makeElement("span", "message-badge", "Crew"));
    meta.append(makeElement("span", "message-time", "Just now"));
    article.append(meta, makeElement("p", role === "crew" ? "voice-response" : "final-transcript", text));
    return article;
  }

  function appendExchange(userText, crewText) {
    const history = byId("conversation-history");
    history.append(appendMessage("user", userText), appendMessage("crew", crewText));
    byId("quick-prompts").hidden = true;
    requestAnimationFrame(() => {
      byId("conversation-scroll").scrollTop = byId("conversation-scroll").scrollHeight;
    });
  }

  function archiveVoiceExchange(utteranceId = currentVoiceExchangeId) {
    const finalTranscript = byId("final-transcript").textContent.trim();
    const interim = byId("interim-transcript").textContent.trim();
    const response = byId("voice-response").textContent.trim();
    const userText = finalTranscript || (interim !== initialTranscript ? interim : "");
    if (utteranceId && userText) {
      const user = appendMessage("user", userText);
      const crew = appendMessage("crew", response && response !== initialResponse ? response : "Waiting for the crew’s response…");
      byId("conversation-history").append(user, crew);
      archivedVoiceExchanges.set(utteranceId, { user, crew });
      byId("quick-prompts").hidden = true;
    }
    setText("final-transcript", "");
    setText("interim-transcript", initialTranscript);
    setText("voice-response", initialResponse);
    byId("current-user-message").hidden = true;
  }

  function prepareVoiceExchange(utteranceId) {
    if (currentVoiceExchangeId === utteranceId) return;
    if (currentVoiceExchangeId) archiveVoiceExchange(currentVoiceExchangeId);
    archivedVoiceExchanges.delete(utteranceId);
    currentVoiceExchangeId = utteranceId;
    setText("final-transcript", "");
    setText("interim-transcript", initialTranscript);
    setText("voice-response", initialResponse);
    byId("current-user-message").hidden = true;
  }

  function voiceResponseElement(utteranceId) {
    if (utteranceId === currentVoiceExchangeId) return byId("voice-response");
    return archivedVoiceExchanges.get(utteranceId)?.crew.querySelector(".voice-response") || undefined;
  }

  function setLatency(stage, state, detail) {
    for (const item of byId("latency-stages").querySelectorAll("li")) if (item.dataset.stage === stage) item.querySelector("strong").textContent = state;
    if (detail) setText("latency-detail", detail);
  }

  function resetLatency() {
    for (const item of byId("latency-stages").querySelectorAll("li")) item.querySelector("strong").textContent = "Idle";
    setText("latency-detail", "No voice activity");
  }

  function currentVoiceTaskId() {
    return byId("voice-task-id").value.trim() || selectedTaskId || voiceSession?.taskId || "";
  }

  function manualTurnsEnabled() {
    return voiceSession?.turnDetection === "manual";
  }

  function defaultVoiceStatus() {
    if (!voiceConnected()) return "Voice disconnected. Connect whenever you’re ready.";
    if (talking && !manualTurnsEnabled()) return "Listening… speak naturally, or click the orb to stop.";
    return manualTurnsEnabled() ? "Voice connected. Hold to talk." : "Voice ready. Click the orb and start speaking.";
  }

  function setVoiceState(state, detail) {
    document.body.dataset.voiceState = state;
    let label = "Start talking";
    if (manualTurnsEnabled()) label = "Hold to talk";
    if (state === "listening") label = manualTurnsEnabled() ? "Listening…" : "Listening · stop";
    if (state === "processing") label = "Working…";
    if (state === "speaking") label = "Speaking…";
    setText("push-to-talk-label", label);
    byId("composer-voice").setAttribute("aria-label", state === "listening" ? "End live voice conversation" : "Start live voice conversation");
    byId("composer-voice").title = state === "listening" ? "End live voice conversation" : "Start live voice conversation";
    setStatus("voice-status", detail || defaultVoiceStatus());
    byId("push-to-talk").setAttribute("aria-pressed", String(talking));
  }

  function renderTurnDetection() {
    const mode = voiceSession?.turnDetection ?? "vad";
    setText("voice-turn-mode", mode === "manual" ? "Push-to-talk" : mode === "stt" ? "Live transcription" : "Hands-free conversation");
    setText("push-help", mode === "manual" ? "Hold the button or V while you speak. Release when you’re done." : "Click once, then speak naturally. Click again to end the conversation.");
    setVoiceState(voiceConnected() ? talking ? "listening" : "ready" : "disconnected");
  }

  function voiceConnected() {
    return Boolean(room || webSocketVoice);
  }

  function voiceAgentIdentity() {
    const configured = byId("voice-agent-identity").value.trim();
    if (configured) return configured;
    if (room) for (const participant of room.remoteParticipants.values()) if (participant.isAgent) return participant.identity;
    throw new Error("The LiveKit voice agent is not available. Reconnect when the agent has joined.");
  }

  async function performVoiceRpc(method, utteranceId, taskOverride) {
    if (!voiceConnected()) throw new Error("Connect voice before sending a manual operation");
    if (!utteranceId) throw new Error("A stable utterance ID is required for " + method);
    const taskId = taskOverride === undefined ? currentVoiceTaskId() : taskOverride;
    const payload = { utteranceId, ...(taskId ? { taskId } : {}) };
    if (webSocketVoice) return await webSocketVoice.request(method, payload);
    return await room.localParticipant.performRpc({ destinationIdentity: voiceAgentIdentity(), method, payload: JSON.stringify(payload) });
  }

  function clearPlayback() {
    webSocketVoice?.clearPlayback();
    for (const element of playbackElements) {
      element.pause();
      element.removeAttribute("src");
      element.remove();
    }
    playbackElements.clear();
    byId("voice-playback").replaceChildren();
  }

  function resetVoiceRuntimeState() {
    latestGeneration = 0;
    latestUtteranceId = "";
    activeTurnId = "";
    currentVoiceExchangeId = "";
    archivedVoiceExchanges.clear();
    clearPlayback();
    setText("interim-transcript", initialTranscript);
    setText("final-transcript", "");
    setText("voice-response", initialResponse);
    byId("current-user-message").hidden = true;
    resetLatency();
  }

  function stopPlayback() {
    clearPlayback();
    setLatency("playback", "Interrupted", "Playback interrupted; the text response remains visible");
  }

  function visualResponse(text, reason, utteranceId = currentVoiceExchangeId) {
    const target = voiceResponseElement(utteranceId);
    if (target) target.textContent = text || "No response text was supplied.";
    setLatency("response", "Received", reason || "Response received");
  }

  function discloseProvider(provider) {
    if (!provider || typeof provider.sttProvider !== "string" || typeof provider.sttModel !== "string") return;
    const transport = provider.transport === "websocket" ? "WebSocket voice server" : "LiveKit agent";
    setText("stt-provider-disclosure", "Speech-to-text provider: " + provider.sttProvider + " / " + provider.sttModel + ", run by the Kimi Crew " + transport + ". This browser does not transcribe audio.");
  }

  function renderLatencyStages(stages) {
    if (!stages || typeof stages !== "object") return;
    const labels = [["endpointingMs", "capture", "Endpointing"], ["transcriptionMs", "transcript", "Transcription"], ["steeringMs", "crew", "Steering"], ["responseMs", "response", "Response"], ["endToEndAcknowledgmentMs", "response", "End to end"], ["ttsMs", "playback", "TTS"], ["playbackStopMs", "playback", "Stop"]];
    for (const [key, stage, label] of labels) {
      const value = stages[key];
      if (typeof value === "number" && Number.isFinite(value)) setLatency(stage, value.toFixed(0) + " ms", label + " latency: " + value.toFixed(0) + " ms");
    }
  }

  function isStaleVisualEvent(event) {
    return (event.type === "RESPONSE_READY" || event.type === "FALLBACK_ACTIVATED") && typeof event.generation === "number" && event.generation < latestGeneration;
  }

  function handleVoiceEvent(event) {
    if (!event || typeof event.type !== "string" || typeof event.utteranceId !== "string") throw new Error("Invalid voice runtime event");
    if (isStaleVisualEvent(event)) return;
    const data = event.data && typeof event.data === "object" ? event.data : {};
    const type = event.type;
    if (["SPEECH_STARTED", "MANUAL_TURN_STARTED", "TRANSCRIPT_INTERIM", "TRANSCRIPT_FINAL"].includes(type)) prepareVoiceExchange(event.utteranceId);
    if (["RESPONSE_READY", "FALLBACK_ACTIVATED"].includes(type) && currentVoiceExchangeId !== event.utteranceId && !archivedVoiceExchanges.has(event.utteranceId)) prepareVoiceExchange(event.utteranceId);
    latestUtteranceId = currentVoiceExchangeId || event.utteranceId;
    if (typeof event.generation === "number") latestGeneration = Math.max(latestGeneration, event.generation);
    discloseProvider(data.provider);
    renderLatencyStages(data.stages);
    switch (type) {
      case "PROVIDER_CONFIGURED":
        break;
      case "SPEECH_STARTED":
      case "MANUAL_TURN_STARTED":
        byId("current-user-message").hidden = false;
        setText("interim-transcript", "Listening to you…");
        setLatency("capture", "Listening", "Speech capture started");
        setVoiceState("listening", "Listening…");
        break;
      case "ENDPOINT_DETECTED":
        setLatency("capture", "Ended", "Speech endpoint detected");
        setVoiceState("processing", "Got it. Transcribing your instruction…");
        break;
      case "TRANSCRIPTION_STARTED":
        setLatency("transcript", "Started", "OpenAI STT transcription started in the agent");
        break;
      case "TRANSCRIPT_INTERIM":
        byId("current-user-message").hidden = false;
        setText("interim-transcript", typeof data.transcript === "string" ? data.transcript : "");
        setLatency("transcript", "Interim", "Receiving the agent's OpenAI STT interim transcript");
        break;
      case "TRANSCRIPT_FINAL":
        byId("current-user-message").hidden = false;
        setText("final-transcript", typeof data.transcript === "string" ? data.transcript : "");
        setText("interim-transcript", "");
        setText("voice-response", "Working on that…");
        setLatency("transcript", "Final", "OpenAI STT final transcript received before agent submission");
        setVoiceState("processing", "Got it. Working on that…");
        byId("quick-prompts").hidden = true;
        break;
      case "STEERING_SUBMITTED":
        setLatency("crew", "Submitted", "The agent submitted the final transcript");
        break;
      case "STEERING_ACCEPTED":
        setLatency("crew", "Accepted", "The crew accepted the submitted transcript");
        break;
      case "RESPONSE_READY":
        visualResponse(typeof data.text === "string" ? data.text : "", "", event.utteranceId);
        if (data.intent === "task" && event.taskId && event.utteranceId === currentVoiceExchangeId) {
          selectedTaskId = event.taskId;
          void selectTask(event.taskId);
        }
        if (event.utteranceId === currentVoiceExchangeId) setVoiceState(data.visualOnly ? talking ? "listening" : "ready" : "speaking", data.visualOnly ? "Response shown below. " + defaultVoiceStatus() : "Java Guy is responding…");
        scheduleRefresh();
        break;
      case "TTS_STARTED":
        setLatency("playback", "Preparing", "Speech output started; the text response remains visible");
        break;
      case "PLAYBACK_STARTED":
        setLatency("playback", "Playing", "Agent playback started");
        setVoiceState("speaking", "Java Guy is speaking. Start talking to interrupt.");
        break;
      case "PLAYBACK_STOPPED":
        clearPlayback();
        setLatency("playback", "Stopped", "Agent playback stopped");
        setVoiceState(talking ? "listening" : "ready");
        break;
      case "FALLBACK_ACTIVATED":
        visualResponse(typeof data.text === "string" ? data.text : "", "Speech output unavailable", event.utteranceId);
        setLatency("playback", "Visual only", "Voice-in visual-out fallback activated");
        setVoiceState(talking ? "listening" : "ready", "Spoken output is unavailable. Your answer is shown below.");
        break;
      case "STALE_RESPONSE_SUPPRESSED":
        setLatency("response", "Suppressed", "A stale response was suppressed");
        setStatus("voice-status", "An older response was discarded. " + defaultVoiceStatus());
        break;
      case "ERROR":
        void failVoice(new Error(typeof data.error === "string" ? data.error : "The voice runtime reported an error"), "crew");
        break;
    }
  }

  function onVoiceData(payload, participant, kind, topic) {
    if (topic !== VOICE_TEXT_TOPIC) return;
    try {
      handleVoiceEvent(JSON.parse(new TextDecoder().decode(payload)));
    } catch (error) {
      setStatus("voice-status", "Ignored an invalid voice runtime event: " + errorMessage(error));
    }
  }

  async function stopMicrophone() {
    const track = localAudioTrack;
    localAudioTrack = undefined;
    if (!track) return;
    try { await track.mute(); } catch {}
    try { if (room) await room.localParticipant.unpublishTrack(track, false); } catch {}
    track.stop();
  }

  function resetTurnControls() {
    byId("push-to-talk").setAttribute("aria-pressed", "false");
    byId("cancel-turn").disabled = true;
  }

  async function failVoice(error, stage) {
    talking = false;
    activeTurnId = "";
    await stopMicrophone();
    resetTurnControls();
    byId("push-to-talk").disabled = !voiceConnected();
    setVoiceState("error", errorMessage(error) + (voiceConnected() ? " Tap the orb to retry." : " Reconnect voice before retrying."));
    setLatency(stage, "Failed", "Voice operation failed and all local microphone tracks were stopped");
  }

  async function ensureMicrophone() {
    if (localAudioTrack) return localAudioTrack;
    if (webSocketVoice) {
      localAudioTrack = await webSocketVoice.microphoneTrack();
      return localAudioTrack;
    }
    if (!room || !window.LivekitClient) throw new Error("LiveKit is not connected");
    const tracks = await window.LivekitClient.createLocalTracks({ audio: { echoCancellation: true, noiseSuppression: true }, video: false });
    localAudioTrack = tracks.find((track) => track.kind === window.LivekitClient.Track.Kind.Audio);
    if (!localAudioTrack) {
      for (const track of tracks) track.stop();
      throw new Error("No microphone track was captured");
    }
    try {
      await room.localParticipant.publishTrack(localAudioTrack);
      await localAudioTrack.mute();
      return localAudioTrack;
    } catch (error) {
      await stopMicrophone();
      throw error;
    }
  }

  async function beginTalking(event) {
    event?.preventDefault();
    if (!manualTurnsEnabled() && talking) {
      await endConversation();
      return;
    }
    if (talking || startOperation || !voiceConnected()) return;
    talking = true;
    activeTurnId = crypto.randomUUID();
    latestUtteranceId = activeTurnId;
    setText("interim-transcript", "Listening to you…");
    setLatency("capture", "Starting", "Preparing microphone capture");
    setVoiceState("listening", manualTurnsEnabled() ? "Listening… release when you’re done." : "Starting your hands-free conversation…");
    const operation = (async () => {
      try {
        const track = await ensureMicrophone();
        if (!talking) {
          await stopMicrophone();
          activeTurnId = "";
          return;
        }
        if (manualTurnsEnabled()) await performVoiceRpc("start_turn", activeTurnId);
        else if (webSocketVoice) await performVoiceRpc("start_stream", activeTurnId);
        if (!talking) {
          await track.mute();
          return;
        }
        await track.unmute();
        byId("cancel-turn").disabled = false;
        setLatency("capture", "Listening", "Microphone capture active");
        setVoiceState("listening", manualTurnsEnabled() ? "Listening… release when you’re done." : "Listening… speak naturally, or click the orb to stop.");
      } catch (error) {
        await failVoice(error, "capture");
      }
    })();
    startOperation = operation;
    await operation;
    if (startOperation === operation) startOperation = undefined;
  }

  async function endTalking() {
    if (!manualTurnsEnabled()) {
      await endConversation();
      return;
    }
    if (!talking && !startOperation) return;
    talking = false;
    resetTurnControls();
    const pending = startOperation;
    if (pending) await pending;
    const utteranceId = activeTurnId;
    activeTurnId = "";
    if (!utteranceId && !localAudioTrack) return;
    try {
      if (localAudioTrack) await localAudioTrack.mute();
      if (utteranceId) await performVoiceRpc("end_turn", utteranceId);
      setLatency("capture", "Stopped", "Microphone capture stopped");
      setVoiceState("processing", "Thinking…");
    } catch (error) {
      await failVoice(error, "capture");
    }
  }

  async function endConversation() {
    if (manualTurnsEnabled()) return;
    talking = false;
    resetTurnControls();
    const pending = startOperation;
    if (pending) await pending;
    const utteranceId = activeTurnId;
    activeTurnId = "";
    try {
      if (localAudioTrack) await localAudioTrack.mute();
      if (utteranceId && webSocketVoice) await performVoiceRpc("end_stream", utteranceId);
      await stopMicrophone();
      setLatency("capture", "Stopped", "Hands-free conversation ended");
      setVoiceState("ready", "Conversation paused. Click the orb when you want to talk again.");
    } catch (error) {
      await failVoice(error, "capture");
    }
  }

  async function cancelTalking() {
    if (!talking && !startOperation && !activeTurnId) return;
    const wasHandsFree = !manualTurnsEnabled();
    talking = false;
    resetTurnControls();
    const pending = startOperation;
    if (pending) await pending;
    const utteranceId = activeTurnId;
    activeTurnId = "";
    await stopMicrophone();
    try {
      if (utteranceId && wasHandsFree && webSocketVoice) await performVoiceRpc("cancel_stream", utteranceId);
      else if (utteranceId && manualTurnsEnabled()) await performVoiceRpc("cancel_turn", utteranceId);
      setLatency("capture", "Cancelled", "Turn cancelled");
      setText("voice-response", "Turn cancelled. No instruction was submitted.");
      byId("push-to-talk").disabled = !voiceConnected();
      setVoiceState("ready", "Turn cancelled. " + defaultVoiceStatus());
    } catch (error) {
      await failVoice(error, "capture");
    }
  }

  function isEditable(target) {
    return target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
  }

  byId("composer-voice").addEventListener("click", async (event) => {
    if (!voiceConnected()) await connectVoiceSession();
    if (manualTurnsEnabled() && talking) await endTalking();
    else await beginTalking(event);
  });
  byId("push-to-talk").setAttribute("aria-pressed", "false");
  byId("push-to-talk").addEventListener("pointerdown", (event) => {
    if (!voiceSession || !manualTurnsEnabled()) return;
    byId("push-to-talk").setPointerCapture(event.pointerId);
    void beginTalking(event);
  });
  byId("push-to-talk").addEventListener("pointerup", () => {
    if (manualTurnsEnabled()) void endTalking();
  });
  byId("push-to-talk").addEventListener("pointercancel", () => {
    if (manualTurnsEnabled()) void cancelTalking();
  });
  byId("push-to-talk").addEventListener("lostpointercapture", () => {
    if (manualTurnsEnabled() && talking) void cancelTalking();
  });
  byId("push-to-talk").addEventListener("click", (event) => {
    if (voiceSession && !manualTurnsEnabled()) void beginTalking(event);
  });
  byId("push-to-talk").addEventListener("keydown", (event) => {
    if ((event.code === "Space" || event.key.toLowerCase() === "v") && !event.repeat) void beginTalking(event);
  });
  byId("push-to-talk").addEventListener("keyup", (event) => {
    if (manualTurnsEnabled() && (event.code === "Space" || event.key.toLowerCase() === "v")) {
      event.preventDefault();
      void endTalking();
    }
  });
  byId("push-to-talk").addEventListener("blur", () => {
    if (manualTurnsEnabled() && talking) void cancelTalking();
  });
  byId("cancel-turn").addEventListener("click", () => void cancelTalking());
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && (talking || startOperation || activeTurnId)) {
      event.preventDefault();
      void cancelTalking();
      return;
    }
    if (event.key.toLowerCase() === "v" && !event.repeat && !isEditable(event.target) && event.target !== byId("push-to-talk")) void beginTalking(event);
  });
  document.addEventListener("keyup", (event) => {
    if (manualTurnsEnabled() && event.key.toLowerCase() === "v" && !isEditable(event.target) && event.target !== byId("push-to-talk")) {
      event.preventDefault();
      void endTalking();
    }
  });

  async function handleVoiceDisconnected() {
    talking = false;
    activeTurnId = "";
    await stopMicrophone();
    resetTurnControls();
    room = undefined;
    webSocketVoice?.dispose();
    webSocketVoice = undefined;
    voiceSession = undefined;
    resetVoiceRuntimeState();
    byId("connect-voice").disabled = false;
    byId("push-to-talk").disabled = true;
    byId("disconnect-voice").disabled = true;
    byId("interrupt-playback").disabled = true;
    setText("voice-transport", "Not connected");
    renderTurnDetection();
    setVoiceState("disconnected", "Voice disconnected. Connect whenever you’re ready.");
  }

  function onBrowserPlayback(state, detail) {
    setLatency("playback", state, detail);
    if (state === "Playing") setVoiceState("speaking", "Java Guy is speaking. Start talking to interrupt.");
    if (state === "Ended" || state === "Visual only") setVoiceState(talking ? "listening" : "ready");
  }

  async function connectVoiceSession() {
    if (voiceConnected()) return;
    const button = byId("connect-voice");
    button.disabled = true;
    voiceSession = undefined;
    resetVoiceRuntimeState();
    setVoiceState("processing", "Connecting your voice session…");
    try {
      const taskId = byId("voice-task-id").value.trim() || selectedTaskId;
      voiceSession = await api("/v1/voice/session", { method: "POST", body: JSON.stringify(taskId ? { taskId } : {}) });
      if (voiceSession.transport === "websocket") {
        if (!window.CrewWebSocketVoice) throw new Error("WebSocket voice client did not load");
        byId("livekit-agent-field").hidden = true;
        const socketVoice = new window.CrewWebSocketVoice({ onEvent: handleVoiceEvent, onDisconnect: () => {
          if (webSocketVoice === socketVoice) void handleVoiceDisconnected();
        }, onError: (error) => void failVoice(error, "crew"), visualOutput: () => byId("visual-output-mode").checked, onPlayback: onBrowserPlayback });
        webSocketVoice = socketVoice;
        await socketVoice.connect(voiceSession);
        setText("voice-transport", "WebSocket");
        setText("voice-url", voiceSession.wsUrl);
        setText("voice-room", voiceSession.sessionId);
        setText("voice-identity", voiceSession.identity);
        byId("push-to-talk").disabled = false;
        byId("disconnect-voice").disabled = false;
        byId("interrupt-playback").disabled = false;
        resetLatency();
        renderTurnDetection();
        return;
      }
      if (!window.LivekitClient) throw new Error("LiveKit client did not load");
      byId("livekit-agent-field").hidden = false;
      room = new window.LivekitClient.Room({ audioCaptureDefaults: { echoCancellation: true, noiseSuppression: true } });
      const events = window.LivekitClient.RoomEvent;
      room.on(events.DataReceived, onVoiceData);
      room.on(events.TrackSubscribed, (track) => {
        if (track.kind !== window.LivekitClient.Track.Kind.Audio) return;
        if (byId("visual-output-mode").checked) {
          setStatus("voice-status", "Voice-in visual-out mode is active; remote audio was not played.");
          return;
        }
        const element = track.attach();
        element.setAttribute("aria-label", "Crew spoken response");
        playbackElements.add(element);
        byId("voice-playback").append(element);
        setLatency("playback", "Playing", "Remote audio playing; interrupt remains available");
        setVoiceState("speaking", "Java Guy is speaking. Start talking to interrupt.");
      });
      room.on(events.TrackUnsubscribed, () => {
        setLatency("playback", "Ended", "Remote audio ended");
        setVoiceState(talking ? "listening" : "ready");
      });
      room.on(events.Disconnected, () => void handleVoiceDisconnected());
      await room.connect(voiceSession.wsUrl, voiceSession.token);
      setText("voice-transport", "LiveKit");
      setText("voice-url", voiceSession.wsUrl);
      setText("voice-room", voiceSession.roomName);
      setText("voice-identity", voiceSession.identity);
      byId("push-to-talk").disabled = false;
      byId("disconnect-voice").disabled = false;
      byId("interrupt-playback").disabled = false;
      resetLatency();
      renderTurnDetection();
    } catch (error) {
      talking = false;
      activeTurnId = "";
      await stopMicrophone();
      resetTurnControls();
      webSocketVoice?.dispose();
      webSocketVoice = undefined;
      voiceSession = undefined;
      if (room) {
        room.removeAllListeners();
        await room.disconnect();
        room = undefined;
      }
      resetVoiceRuntimeState();
      byId("push-to-talk").disabled = true;
      byId("disconnect-voice").disabled = true;
      byId("interrupt-playback").disabled = true;
      renderTurnDetection();
      setVoiceState("error", errorMessage(error) + " Microphone capture is stopped.");
    } finally {
      button.disabled = voiceConnected();
    }
  }

  byId("connect-voice").addEventListener("click", () => {
    shouldAutoConnectVoice = true;
    void connectVoiceSession();
  });
  byId("disconnect-voice").addEventListener("click", async () => {
    shouldAutoConnectVoice = false;
    if (talking || startOperation || activeTurnId) await cancelTalking();
    stopPlayback();
    await stopMicrophone();
    webSocketVoice?.dispose();
    if (room) {
      room.removeAllListeners();
      await room.disconnect();
    }
    await handleVoiceDisconnected();
    setText("voice-url", "Not connected");
    setText("voice-room", "Not connected");
    setText("voice-identity", "Not connected");
    resetLatency();
  });

  async function interruptPlayback() {
    if (!voiceConnected()) return;
    const utteranceId = (webSocketVoice && latestUtteranceId) || activeTurnId || latestUtteranceId || crypto.randomUUID();
    latestUtteranceId = utteranceId;
    stopPlayback();
    try {
      await performVoiceRpc("interrupt", utteranceId);
      setVoiceState(talking ? "listening" : "ready", "Playback interrupted. Your text response is still here.");
    } catch (error) {
      await failVoice(error, "playback");
    }
  }

  byId("visual-output-mode").addEventListener("change", () => {
    if (byId("visual-output-mode").checked) {
      setVoiceState(talking ? "listening" : "ready", "Voice-in visual-out mode enabled. Responses will appear as text.");
      setLatency("playback", "Visual only", "Spoken playback disabled by visual-output mode");
      void interruptPlayback();
    } else setVoiceState(talking ? "listening" : "ready", "Spoken playback enabled for subsequent responses.");
  });
  byId("interrupt-playback").addEventListener("click", () => void interruptPlayback());
  const rememberedWorkspaceToken = sessionStorage.getItem("kimi-crew.workspace-token");
  if (rememberedWorkspaceToken) {
    bearerToken = rememberedWorkspaceToken;
    setStatus("connection-status", "Reconnecting your workspace…");
    void refreshWorkspace();
    void listenForEvents();
  }
  window.addEventListener("beforeunload", () => {
    eventAbort?.abort();
    clearTimeout(eventReconnect);
    localAudioTrack?.stop();
    webSocketVoice?.dispose();
    room?.disconnect();
    bearerToken = "";
    voiceSession = undefined;
  });
})();
`;

export const commandCenterHtml = COMMAND_CENTER_HTML;
export const commandCenterCss = COMMAND_CENTER_CSS;
export const commandCenterJs = COMMAND_CENTER_JS;
