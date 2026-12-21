import type { Approval, Task, WorkerSnapshot } from "./contracts.js";
import type { CrewControl } from "./control-api.js";

export type ConversationQuery =
  | "tasks"
  | "approvals"
  | "agents"
  | "task_status"
  | "capabilities"
  | "greeting"
  | "thanks";

export function classifyConversationQuery(message: string, activeTaskId?: string): ConversationQuery | undefined {
  const normalized = message.trim().toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, " ");
  const text = normalized.replace(/[.!?]+$/g, "").trim();
  if (!text) return undefined;

  if (/^(?:(?:do|d) we have|are there)(?: any)? tasks$/.test(text)
    || /^(?:how many tasks(?: do we have)?|what tasks do (?:we|i) have|what are (?:my|our) tasks)$/.test(text)
    || /^(?:list|show)(?: me)?(?: all)?(?: my| our)? tasks$/.test(text)
    || /^(?:any active tasks|what's running|whats running|what are you working on)$/.test(text)) {
    return "tasks";
  }
  if (/^(?:(?:do|d) we have|are there)(?: any)?(?: pending)? approvals$/.test(text)
    || /^(?:any|pending) approvals$/.test(text)
    || /^(?:list|show)(?: me)?(?: pending)? approvals$/.test(text)
    || /^what needs(?: my)? approval$/.test(text)) {
    return "approvals";
  }
  if (/^(?:agent status|any active agents|what are the agents doing|who is working)$/.test(text)
    || /^(?:list|show)(?: me)? agents$/.test(text)) {
    return "agents";
  }
  if (activeTaskId?.trim() && (
    /^(?:status|progress|task status|task progress)$/.test(text)
    || /^(?:what's|whats|what is) the(?: task)?(?: status| progress)$/.test(text)
    || /^(?:how's|hows|how is) (?:it|the task|the work)(?: going)?$/.test(text)
    || /^(?:where are we|is it done|is the task done|why is the task blocked|what went wrong)$/.test(text)
  )) {
    return "task_status";
  }
  if (/^(?:help|what can you do|how can you help|what do you do)$/.test(text)) return "capabilities";
  if (/^(?:hi|hello|hey|good morning|good afternoon|good evening|how are you)(?: (?:java guy|crew|kimi crew))?$/.test(text)) return "greeting";
  if (/^(?:thanks|thank you|thx)$/.test(text)) return "thanks";
  return undefined;
}

export async function answerConversationQuery(
  control: CrewControl,
  query: ConversationQuery,
  activeTaskId?: string,
): Promise<string> {
  if (query === "greeting") return "Hi. What would you like to build or fix?";
  if (query === "thanks") return "You’re welcome.";
  if (query === "capabilities") return "Describe a bug or feature, or ask me about tasks, agents, and approvals.";
  if (query === "tasks") return taskAnswer(await control.listTasks());
  if (query === "approvals") return approvalAnswer(await control.listApprovals({ status: "PENDING" }));
  if (query === "agents") return agentAnswer(await control.listWorkers?.() ?? []);
  if (query === "task_status") {
    const task = activeTaskId ? await control.getTask(activeTaskId) : undefined;
    if (!task) return "I couldn’t find that task. Select it in Tasks and try again.";
    const state = humanState(task.state);
    const blocker = task.blockers[0];
    return blocker && task.state === "BLOCKED" ? `This task is blocked: ${blocker}` : `This task is ${state}.`;
  }
  return "Tell me what you would like to build or fix.";
}

function taskAnswer(tasks: readonly Task[]): string {
  if (!tasks.length) return "You don’t have any tasks yet.";
  const waiting = tasks.filter((task) => task.state === "AWAITING_HUMAN" || task.state === "AWAITING_SPEC_APPROVAL").length;
  const blocked = tasks.filter((task) => task.state === "BLOCKED").length;
  const finished = tasks.filter((task) => ["COMPLETED", "FAILED", "CANCELLED"].includes(task.state)).length;
  const active = tasks.length - waiting - blocked - finished;
  const details = [
    active ? `${active} active` : "",
    waiting ? `${waiting} waiting for you` : "",
    blocked ? `${blocked} blocked` : "",
    finished ? `${finished} finished` : "",
  ].filter(Boolean);
  return `You have ${tasks.length} ${plural(tasks.length, "task")}: ${join(details)}.`;
}

function approvalAnswer(approvals: readonly Approval[]): string {
  if (!approvals.length) return "You don’t have any pending approvals.";
  return `You have ${approvals.length} pending ${plural(approvals.length, "approval")}. Open Approvals to review ${approvals.length === 1 ? "it" : "them"}.`;
}

function agentAnswer(workers: readonly WorkerSnapshot[]): string {
  const active = workers.filter((worker) => worker.assignment.status === "PENDING" || worker.assignment.status === "RUNNING");
  if (!active.length) return "No agents are active right now.";
  const roles = active.map((worker) => worker.assignment.role.replaceAll("_", " "));
  return `${active.length} ${plural(active.length, "agent")} active: ${join([...new Set(roles)])}.`;
}

function humanState(state: Task["state"]): string {
  const labels: Partial<Record<Task["state"], string>> = {
    SPECIFYING: "defining its specification",
    AWAITING_SPEC_APPROVAL: "waiting for specification approval",
    BASELINING: "establishing its baseline",
    VERIFYING: "being verified",
    INDEPENDENT_REVIEW: "in independent review",
    AWAITING_HUMAN: "waiting for you",
  };
  return labels[state] ?? state.toLowerCase().replaceAll("_", " ");
}

function plural(count: number, word: string): string {
  return count === 1 ? word : `${word}s`;
}

function join(parts: string[]): string {
  if (parts.length < 2) return parts[0] ?? "";
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts.slice(0, -1).join(", ")}, and ${parts.at(-1)}`;
}
