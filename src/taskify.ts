/**
 * Taskify quest board.
 *
 * Polls Taskify's public feed and keeps one post per task in the quest channel:
 * posted while the task takes entries, then edited in place as it moves to judging,
 * paid out, cancelled or expired. New community tasks ping the Taskify role, which
 * members give themselves with `/taskify subscribe`.
 *
 * State is the taskify_posts table (migrations/2026-12-07_taskify_posts.sql). The
 * position in the feed is kept in memory only: every start reads the whole feed once,
 * which is what catches up on anything missed while the bot was down.
 */
import {
  PermissionFlagsBits,
  type Client,
  type Guild,
  type GuildTextBasedChannel,
  type Role,
} from "discord.js";
import { config } from "./config.js";
import { supabase } from "./db.js";
import {
  buildTaskPost,
  parseTaskifyPage,
  postHash,
  shouldAnnounce,
  shouldPing,
  type TaskifyTask,
} from "./taskifyFormat.js";

const REQUEST_TIMEOUT_MS = 15_000;
/** Taskify's suggested overlap between polls, against clock differences between its servers. */
const OVERLAP_SECONDS = 120;
const MAX_PAGES = 25;
const UNKNOWN_MESSAGE = 10008;

type PostRow = {
  task_id: number;
  channel_id: string;
  message_id: string | null;
  posted_hash: string | null;
  suppressed: boolean;
};

/** A role handed out by a slash command must not carry any of these. */
const UNSAFE_ROLE_PERMISSIONS = [
  PermissionFlagsBits.Administrator,
  PermissionFlagsBits.ManageGuild,
  PermissionFlagsBits.ManageRoles,
  PermissionFlagsBits.ManageChannels,
  PermissionFlagsBits.ManageMessages,
  PermissionFlagsBits.ManageWebhooks,
  PermissionFlagsBits.ManageThreads,
  PermissionFlagsBits.ManageNicknames,
  PermissionFlagsBits.KickMembers,
  PermissionFlagsBits.BanMembers,
  PermissionFlagsBits.ModerateMembers,
  PermissionFlagsBits.MentionEveryone,
  PermissionFlagsBits.ViewAuditLog,
];

async function fetchPage(params: Record<string, string>): Promise<ReturnType<typeof parseTaskifyPage>> {
  const url = new URL(config.taskify.apiUrl);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const res = await fetch(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Taskify returned HTTP ${res.status}`);
  return parseTaskifyPage(await res.json());
}

/** Tasks open for entries right now, for `/taskify list`. */
export async function fetchOpenTasks(): Promise<TaskifyTask[]> {
  const page = await fetchPage({ status: "open", limit: "100" });
  return page.tasks.filter(shouldAnnounce);
}

/** Every task that changed after `since` (unix seconds), oldest change first. */
async function fetchChangedTasks(since: number): Promise<TaskifyTask[]> {
  const tasks: TaskifyTask[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await fetchPage({
      updated_since: String(since),
      limit: "200",
      ...(cursor ? { cursor } : {}),
    });
    tasks.push(...result.tasks);
    cursor = result.nextCursor;
    if (!cursor) return tasks;
  }
  console.warn(`[Taskify] Feed has more than ${MAX_PAGES} pages after ${since}; the rest waits for the next poll`);
  return tasks;
}

/**
 * The role `/taskify subscribe` hands out and new-task posts ping: TASKIFY_ROLE_ID
 * when set, otherwise the role named TASKIFY_ROLE_NAME. A role with moderation or
 * management permissions is never used, whoever created it.
 */
export function findTaskifyRole(guild: Guild): Role | null {
  const role = config.taskify.roleId
    ? guild.roles.cache.get(config.taskify.roleId)
    : guild.roles.cache.find((candidate) => candidate.name === config.taskify.roleName && !candidate.managed);
  if (!role) return null;
  if (UNSAFE_ROLE_PERMISSIONS.some((permission) => role.permissions.has(permission))) {
    console.warn(`[Taskify] Role ${role.id} has moderation or management permissions; not using it`);
    return null;
  }
  return role;
}

/** Finds the Taskify role, creating it (no permissions) when the bot may manage roles. Null if it cannot. */
export async function ensureTaskifyRole(guild: Guild): Promise<Role | null> {
  await guild.roles.fetch();
  const existing = findTaskifyRole(guild);
  if (existing || config.taskify.roleId) return existing;
  if (guild.roles.cache.some((role) => role.name === config.taskify.roleName && !role.managed)) return null;

  const me = guild.members.me ?? (await guild.members.fetchMe());
  if (!me.permissions.has(PermissionFlagsBits.ManageRoles)) return null;
  return guild.roles.create({
    name: config.taskify.roleName,
    permissions: [],
    // A bot can only ping a non-mentionable role if it may mention every role.
    mentionable: !me.permissions.has(PermissionFlagsBits.MentionEveryone),
    reason: "Taskify new-task notifications (/taskify subscribe)",
  });
}

async function resolveChannel(client: Client): Promise<GuildTextBasedChannel | null> {
  const channel = await client.channels.fetch(config.taskify.channelId).catch(() => null);
  if (!channel || channel.isDMBased() || !channel.isTextBased()) return null;
  return channel;
}

/** Posts, edits or leaves alone the message for one task. Throws when Discord or the database fails. */
async function syncTask(channel: GuildTextBasedChannel, task: TaskifyTask, row: PostRow | undefined): Promise<void> {
  if (row?.suppressed) return;
  const post = buildTaskPost(task);
  const hash = postHash(post);

  if (!row?.message_id) {
    if (!shouldAnnounce(task)) return;
    const role = shouldPing(task) ? findTaskifyRole(channel.guild) : null;
    const message = await channel.send({
      content: role ? `<@&${role.id}> New task on Taskify` : undefined,
      embeds: post.embeds,
      components: post.components,
      allowedMentions: { parse: [], roles: role ? [role.id] : [] },
      // If the row below fails to save, the retry within a few minutes gets this same message back.
      nonce: `taskify-${task.id}`,
      enforceNonce: true,
    });
    const { error } = await supabase.from("taskify_posts").upsert({
      task_id: task.id,
      channel_id: channel.id,
      message_id: message.id,
      posted_hash: hash,
      updated_at: new Date().toISOString(),
    });
    if (error) throw new Error(`could not record the post for task ${task.id}: ${error.message}`);
    console.log(`[Taskify] Posted task ${task.id}${role ? " (pinged subscribers)" : ""}`);
    return;
  }

  if (row.posted_hash === hash) return;

  const update: Partial<PostRow> & { updated_at: string } = { posted_hash: hash, updated_at: new Date().toISOString() };
  try {
    const target = row.channel_id === channel.id ? channel : await channel.client.channels.fetch(row.channel_id);
    if (!target?.isTextBased()) throw new Error(`channel ${row.channel_id} is not a text channel`);
    // The ping line belongs to the announcement only; an edit never pings.
    await target.messages.edit(row.message_id, {
      content: null,
      embeds: post.embeds,
      components: post.components,
      allowedMentions: { parse: [] },
    });
  } catch (err) {
    if ((err as { code?: number })?.code !== UNKNOWN_MESSAGE) throw err;
    // Someone deleted the post. Leave it deleted.
    update.message_id = null;
    update.suppressed = true;
    console.log(`[Taskify] Post for task ${task.id} was deleted; not posting it again`);
  }
  const { error } = await supabase.from("taskify_posts").update(update).eq("task_id", task.id);
  if (error) throw new Error(`could not update the post record for task ${task.id}: ${error.message}`);
  if (!update.suppressed) console.log(`[Taskify] Updated task ${task.id} (${task.status})`);
}

/** Largest `updatedAt` fully handled so far; null until the first full read of the feed succeeds. */
let feedPosition: number | null = null;
let polling = false;

async function pollOnce(client: Client): Promise<void> {
  const since = feedPosition === null ? 0 : Math.max(0, feedPosition - OVERLAP_SECONDS);
  const tasks = await fetchChangedTasks(since);
  if (tasks.length === 0) {
    feedPosition ??= 0;
    return;
  }

  // Read before posting: if the table is missing or unreachable, nothing is announced.
  const { data, error } = await supabase
    .from("taskify_posts")
    .select("task_id, channel_id, message_id, posted_hash, suppressed")
    .in("task_id", tasks.map((task) => task.id));
  if (error) throw new Error(`could not read taskify_posts: ${error.message}`);
  const rows = new Map((data as PostRow[]).map((row) => [Number(row.task_id), row]));

  const channel = await resolveChannel(client);
  if (!channel) throw new Error(`channel ${config.taskify.channelId} is missing or not a server text channel`);

  let newest = feedPosition ?? 0;
  let oldestFailure: number | null = null;
  for (const task of tasks) {
    try {
      await syncTask(channel, task, rows.get(task.id));
      newest = Math.max(newest, task.updatedAt);
    } catch (err) {
      oldestFailure = Math.min(oldestFailure ?? Infinity, task.updatedAt);
      console.warn(`[Taskify] Task ${task.id} failed:`, (err as Error)?.message ?? err);
    }
  }
  // A failed task holds the position back so the next poll returns it again.
  feedPosition = oldestFailure === null ? newest : Math.max(0, Math.min(newest, oldestFailure - 1));
}

export function startTaskifyPoller(client: Client): void {
  if (!config.taskify.enabled || !config.taskify.channelId) {
    console.log("[Taskify] Channel posts are off (TASKIFY_ENABLED=false or no TASKIFY_CHANNEL_ID)");
    return;
  }
  const tick = () => {
    if (polling || !client.isReady()) return;
    polling = true;
    pollOnce(client)
      .catch((err) => console.warn("[Taskify] Poll failed:", (err as Error)?.message ?? err))
      .finally(() => { polling = false; });
  };
  setInterval(tick, config.taskify.pollMs);
  setTimeout(tick, 15_000);
  console.log(`[Taskify] Posting tasks to channel ${config.taskify.channelId} every ${Math.round(config.taskify.pollMs / 1000)}s`);
}
