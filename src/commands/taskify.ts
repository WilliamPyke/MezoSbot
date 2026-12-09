import { EmbedBuilder, MessageFlags, type ChatInputCommandInteraction } from "discord.js";
import { config } from "../config.js";
import { ensureTaskifyRole, fetchOpenTasks } from "../taskify.js";
import { TASKIFY_SITE, buildListLines } from "../taskifyFormat.js";

export const data = {
  name: "taskify",
  description: "Paid tasks on Taskify",
  options: [
    { name: "list", type: 1 as const, description: "Show the Taskify tasks open for entries right now" },
    { name: "subscribe", type: 1 as const, description: "Get pinged when a new Taskify task is posted" },
    { name: "unsubscribe", type: 1 as const, description: "Stop Taskify pings" },
  ],
};

export async function execute(interaction: ChatInputCommandInteraction) {
  const sub = interaction.options.getSubcommand();
  if (sub === "list") return list(interaction);
  return setSubscription(interaction, sub === "subscribe");
}

async function list(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  let lines: string[];
  try {
    lines = buildListLines(await fetchOpenTasks());
  } catch (err) {
    console.warn("[Taskify] /taskify list failed:", (err as Error)?.message ?? err);
    return interaction.editReply({ content: `Taskify isn't answering right now. Try again in a minute, or look at ${TASKIFY_SITE}/tasks.` });
  }

  const embed = new EmbedBuilder()
    .setTitle("Open Taskify tasks")
    .setURL(`${TASKIFY_SITE}/tasks`)
    .setColor(0x00cc6a)
    .setDescription(lines.length > 0 ? lines.join("\n\n").slice(0, 4000) : "No tasks are open for entries right now.")
    .setFooter({ text: "/taskify subscribe to get pinged for new tasks" });
  return interaction.editReply({ embeds: [embed], allowedMentions: { parse: [] } });
}

async function setSubscription(interaction: ChatInputCommandInteraction, subscribe: boolean) {
  if (!interaction.inCachedGuild()) {
    return interaction.reply({ content: "Taskify pings only work in a server.", flags: MessageFlags.Ephemeral });
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const role = await ensureTaskifyRole(interaction.guild).catch((err) => {
    console.warn("[Taskify] Could not find or create the role:", (err as Error)?.message ?? err);
    return null;
  });
  if (!role) {
    if (!subscribe) return interaction.editReply({ content: "You aren't subscribed to Taskify pings." });
    return interaction.editReply({
      content: `I couldn't set up the **${config.taskify.roleName}** role. A server admin needs to give me **Manage Roles**, or create a role with that exact name and no extra permissions.`,
    });
  }

  const has = interaction.member.roles.cache.has(role.id);
  if (subscribe === has) {
    return interaction.editReply({
      content: subscribe ? "You're already subscribed to Taskify pings." : "You aren't subscribed to Taskify pings.",
    });
  }

  try {
    if (subscribe) await interaction.member.roles.add(role, "/taskify subscribe");
    else await interaction.member.roles.remove(role, "/taskify unsubscribe");
  } catch (err) {
    console.warn(`[Taskify] Could not change role ${role.id} for ${interaction.user.id}:`, (err as Error)?.message ?? err);
    return interaction.editReply({
      content: `I couldn't change your roles. A server admin needs to give me **Manage Roles** and move my role above **${role.name}**.`,
    });
  }

  return interaction.editReply({
    content: subscribe
      ? `Subscribed. You'll be pinged in <#${config.taskify.channelId}> when a new community task is posted. \`/taskify unsubscribe\` stops it.`
      : "Unsubscribed. No more Taskify pings.",
  });
}
