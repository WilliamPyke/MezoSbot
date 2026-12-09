/**
 * Taskify's public task feed (https://www.taskifybounties.com/api/public/v1/tasks)
 * turned into Discord messages. Pure functions: no network, no config, no database.
 *
 * Everything in the feed is written by Taskify users, so it is treated as untrusted:
 * fields are type-checked, text is markdown-escaped and length-capped, and links are
 * built here from the task id rather than taken from the feed.
 */
import { createHash } from "node:crypto";
import { escapeMarkdown, type APIActionRowComponent, type APIButtonComponent, type APIEmbed } from "discord.js";

export const TASKIFY_SITE = "https://www.taskifybounties.com";
const PAYOUT_EXPLORER_PREFIX = "https://explorer.mezo.org/tx/0x";

export type TaskifyTask = {
  id: number;
  title: string | null;
  kind: "community" | "development";
  status: string;
  listed: boolean;
  funded: boolean;
  acceptingEntries: boolean;
  rewardNet: string | null;
  rewardPerWinner: string | null;
  token: string | null;
  winners: number | null;
  deadline: number | null;
  updatedAt: number;
  creator: string | null;
  snippet: string | null;
  paidTo: string[] | null;
  paidEach: string | null;
  payoutTx: string | null;
};

export type TaskifyPage = { tasks: TaskifyTask[]; nextCursor: string | null };

export type TaskifyPhase = "open" | "judging" | "in_progress" | "paid" | "cancelled" | "expired" | "closed" | "unlisted";

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
const amount = (value: unknown): string | null => (typeof value === "string" && /^\d{1,30}(\.\d{1,30})?$/.test(value) ? value : null);
const unix = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value < 1e11 ? value : null;

function parseTask(raw: unknown): TaskifyTask | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "number" || !Number.isSafeInteger(r.id) || r.id <= 0) return null;
  const status = text(r.status);
  if (!status) return null;
  const paidTo = Array.isArray(r.paidTo) ? r.paidTo.map(text).filter((name): name is string => name !== null) : [];
  const payoutTx = text(r.payoutTx);
  return {
    id: r.id,
    title: text(r.title),
    kind: r.kind === "development" ? "development" : "community",
    status: status.toUpperCase(),
    listed: r.listed === true,
    funded: r.funded === true,
    acceptingEntries: r.acceptingEntries === true,
    rewardNet: amount(r.rewardNet),
    rewardPerWinner: amount(r.rewardPerWinner),
    token: typeof r.token === "string" && /^[A-Za-z0-9]{1,12}$/.test(r.token) ? r.token : null,
    winners: typeof r.winners === "number" && Number.isSafeInteger(r.winners) && r.winners > 0 ? r.winners : null,
    deadline: unix(r.deadline),
    updatedAt: unix(r.updatedAt) ?? 0,
    creator: text(r.creator),
    snippet: text(r.snippet),
    paidTo: paidTo.length > 0 ? paidTo : null,
    paidEach: amount(r.paidEach),
    payoutTx: payoutTx && payoutTx.startsWith(PAYOUT_EXPLORER_PREFIX) && /^[\w:/.]+$/.test(payoutTx) ? payoutTx : null,
  };
}

/** Reads one feed response. Tasks that do not have the documented shape are dropped. */
export function parseTaskifyPage(json: unknown): TaskifyPage {
  if (!json || typeof json !== "object" || !Array.isArray((json as { tasks?: unknown }).tasks)) {
    throw new Error("Taskify response has no tasks array");
  }
  const body = json as { tasks: unknown[]; nextCursor?: unknown };
  return {
    tasks: body.tasks.map(parseTask).filter((task): task is TaskifyTask => task !== null),
    nextCursor: typeof body.nextCursor === "string" && body.nextCursor ? body.nextCursor : null,
  };
}

export function taskifyPhase(task: TaskifyTask): TaskifyPhase {
  if (!task.listed) return "unlisted";
  switch (task.status) {
    case "FUNDS_RELEASED":
      return "paid";
    case "CANCELLED":
      return "cancelled";
    case "EXPIRED":
      return "expired";
    case "ASSIGNED":
    case "IN_PROGRESS":
    case "SUBMITTED":
      return "in_progress";
    case "OPEN":
      if (task.funded && task.acceptingEntries) return "open";
      return task.kind === "community" ? "judging" : "closed";
    default:
      return "closed";
  }
}

/** A task gets its first post only while people can still enter it. */
export function shouldAnnounce(task: TaskifyTask): boolean {
  return taskifyPhase(task) === "open";
}

/** Subscribers are pinged for tasks anyone can enter, not for single-contributor development tasks. */
export function shouldPing(task: TaskifyTask): boolean {
  return task.kind === "community";
}

export function taskUrl(task: Pick<TaskifyTask, "id">): string {
  return `${TASKIFY_SITE}/tasks/${task.id}`;
}

/** Escapes markdown (masked links included, so a link always shows where it goes) and caps the length. */
export function cleanText(value: string, max: number): string {
  const flat = value.replace(/\s+/g, " ").trim();
  const cut = flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
  return escapeMarkdown(cut, { maskedLink: true, heading: true, bulletedList: true, numberedList: true });
}

/** At most four decimals, without trailing zeros: "2.00014" becomes "2.0001". */
export function formatAmount(value: string | null): string | null {
  if (!value) return null;
  const [whole, fraction = ""] = value.split(".");
  const kept = fraction.slice(0, 4).replace(/0+$/, "");
  return kept ? `${whole}.${kept}` : whole;
}

export function rewardLine(task: TaskifyTask): string {
  const token = task.token ?? "tokens";
  const total = formatAmount(task.rewardNet);
  const each = formatAmount(task.rewardPerWinner);
  if (task.kind === "community" && each && task.winners && task.winners > 1) {
    return `**${each} ${token}** each for up to ${task.winners} winners`;
  }
  return total ? `**${total} ${token}**` : "See the task";
}

const PHASE_LABEL: Record<TaskifyPhase, string> = {
  open: "🟢 Open for entries",
  judging: "⚖️ Entries closed, judging",
  in_progress: "🛠️ In progress",
  paid: "✅ Paid out",
  cancelled: "Cancelled",
  expired: "Expired",
  closed: "Closed",
  unlisted: "No longer listed",
};

const PHASE_COLOR: Record<TaskifyPhase, number> = {
  open: 0x00cc6a,
  judging: 0xf0b232,
  in_progress: 0x3498db,
  paid: 0x9b59b6,
  cancelled: 0x808080,
  expired: 0x808080,
  closed: 0x808080,
  unlisted: 0x808080,
};

function payoutValue(task: TaskifyTask): string {
  if (!task.paidTo) return "This task has been paid out.";
  const names = task.paidTo.slice(0, 20).map((name) => cleanText(name, 40)).join(", ");
  const more = task.paidTo.length > 20 ? ` and ${task.paidTo.length - 20} more` : "";
  const each = formatAmount(task.paidEach);
  const paid = each ? ` received **${each} ${task.token ?? "tokens"}**${task.paidTo.length > 1 ? " each" : ""}` : "";
  const tx = task.payoutTx ? `\n[Payout transaction](${task.payoutTx})` : "";
  return `${names}${more}${paid}${tx}`.slice(0, 1024);
}

export type TaskifyPost = {
  embeds: APIEmbed[];
  components: APIActionRowComponent<APIButtonComponent>[];
};

/** The quest-channel post for a task in its current state. */
export function buildTaskPost(task: TaskifyTask): TaskifyPost {
  const phase = taskifyPhase(task);
  const footer = { text: `Taskify · Task #${task.id}` };

  if (phase === "unlisted") {
    return {
      embeds: [{
        author: { name: PHASE_LABEL.unlisted },
        title: `Task #${task.id}`,
        description: "This task is no longer listed on Taskify.",
        color: PHASE_COLOR.unlisted,
        footer,
      }],
      components: [],
    };
  }

  const fields: NonNullable<APIEmbed["fields"]> = [
    { name: "Reward", value: rewardLine(task), inline: true },
    {
      name: "Type",
      value: task.kind === "community" ? "Community (anyone can enter)" : "Development (one contributor, by application)",
      inline: true,
    },
  ];
  if (task.deadline && (phase === "open" || phase === "in_progress")) {
    fields.push({ name: "Deadline", value: `<t:${task.deadline}:F> (<t:${task.deadline}:R>)`, inline: false });
  }
  if (phase === "paid") fields.push({ name: "Winners", value: payoutValue(task), inline: false });
  if (task.creator) fields.push({ name: "Posted by", value: cleanText(task.creator, 60), inline: true });

  return {
    embeds: [{
      author: { name: PHASE_LABEL[phase] },
      title: cleanText(task.title ?? `Task #${task.id}`, 200).slice(0, 256),
      url: taskUrl(task),
      description: task.snippet ? cleanText(task.snippet, 300) : undefined,
      color: PHASE_COLOR[phase],
      fields,
      footer,
    }],
    components: [{
      type: 1,
      components: [{ type: 2, style: 5, label: phase === "open" ? "Enter on Taskify" : "View on Taskify", url: taskUrl(task) }],
    }],
  };
}

/** Changes exactly when the post would look different, so unchanged tasks are never re-edited. */
export function postHash(post: TaskifyPost): string {
  return createHash("sha256").update(JSON.stringify(post)).digest("hex");
}

/** One line per open task, for `/taskify list`. */
export function buildListLines(tasks: TaskifyTask[], max = 10): string[] {
  const open = tasks
    .filter(shouldAnnounce)
    .sort((a, b) => (a.deadline ?? Infinity) - (b.deadline ?? Infinity));
  const lines = open.slice(0, max).map((task) => {
    const kind = task.kind === "community" ? "Community" : "Development";
    const ends = task.deadline ? ` · ends <t:${task.deadline}:R>` : "";
    return `**[${cleanText(task.title ?? `Task #${task.id}`, 90)}](${taskUrl(task)})**\n${rewardLine(task)} · ${kind}${ends}`;
  });
  if (open.length > max) lines.push(`…and ${open.length - max} more on [Taskify](${TASKIFY_SITE}/tasks).`);
  return lines;
}
