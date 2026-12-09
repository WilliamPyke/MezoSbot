// First: it wraps fetch before any module captures it.
import "./egress.js";
import { rejectLongRateLimit, watchDiscordRateLimits } from "./discordRateLimits.js";
import { discordApiBase, discordRestHeaders, discordRestOptions, readDiscordRestProxy } from "./discordRest.js";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  MessageFlags,
  Partials,
  REST,
  Routes,
  type ChatInputCommandInteraction,
  type ButtonInteraction,
  type Interaction,
  type TextChannel,
  type Message,
} from "discord.js";
import { setDefaultResultOrder } from "node:dns";
import { config } from "./config.js";
import { startTaskifyPoller } from "./taskify.js";
import { formatSats } from "./format.js";
import { formatTokenAmount } from "./tokens.js";
import { initEVM, startDepositPoller, registerDepositAddress, recoverPendingWithdrawals, warnIfSatsUnderbacked } from "./evm.js";
import { initCustody } from "./custody/state.js";
import { startCustodyWatchdog } from "./custody/watchdog.js";
import { recoverPendingSwaps, startSwapRecoveryWorker } from "./swap/service.js";
import { startSwapRebalanceWorker } from "./swap/rebalance.js";
import { handleSwapInteraction, isSwapInteraction } from "./commands/swap.js";
import { bindLedgerClient, recordLedgerEntry } from "./ledger.js";
import { commands, commandsData } from "./commands/index.js";
import { handleQuestBuilderInteraction, isQuestBuilderInteraction, handleQuestEditInteraction, isQuestEditInteraction } from "./commands/quest.js";
import { handleRainBanInteraction, isRainBanInteraction } from "./commands/rainban.js";
import { handleAdminInteraction, isAdminInteraction, handleAdminModalTriggers } from "./commands/admin.js";
import type { GBButton, RoundResult } from "./emulator.js";
import { getBalance, subtractBalances } from "./balance.js";
import {
  processClaim,
  buildDropEmbed,
  buildClaimButton,
  getClaimants,
  type Drop,
} from "./drops.js";
import { supabase } from "./db.js";
import { extractProfile, updateUserProfile } from "./profile.js";
import { sendTransferReceivedDm } from "./notifications.js";
import { updateUserBadges } from "./badges.js";
import {
  handleArcadeInteraction,
  isArcadeInteraction,
  updateMatchFeed,
} from "./arcade/interactions.js";
import {
  handleEventQuestScheduledEventUpdate,
  handleEventQuestScheduledEventUserChange,
  handleQuestVoiceStateUpdate,
  startEventQuestSweeper,
} from "./eventQuests.js";
import {
  handleMultiStepQuestMessage,
  handleMultiStepScheduledEventUpdate,
  handleMultiStepQuestVoiceStateUpdate,
  startMultiStepQuestSweeper,
} from "./quests/runtime.js";
import { setMatchSettledHandler } from "./arcade/notify.js";
import { setDisplayNameResolver } from "./arcade/spectate.js";
import { getMatch as getArcadeMatch } from "./arcade/db.js";
import { expireStaleQueueEntries } from "./arcade/matchmaking.js";
import { handleGenerationInteraction, isGenerationInteraction } from "./imgnai/interactions.js";
import { startImgnaiWorker } from "./imgnai/service.js";
import { refreshKatanaModels } from "./imgnai/catalog.js";
import { handleDeveloperRelayMessage } from "./developerRelay.js";
import { startBotHealth } from "./health.js";
import { discordIdempotencyKey, isRemoteArcadeMatch, sendEmulatorVote, sendSatscapeCommand, serviceErrorMessage } from "./serviceClient.js";
import type { SatscapeCommand } from "@mezosbot/contracts";
import { startIntegrationEventConsumer } from "./integrationEvents.js";
import { metric, telemetrySnapshot } from "./telemetry.js";

const BUTTONS = ["A", "B", "UP", "DOWN", "LEFT", "RIGHT", "START", "SELECT"] as const;
const BUTTON_EMOJI: Record<GBButton, string> = {
  A: "🅰️", B: "🅱️", UP: "⬆️", DOWN: "⬇️", LEFT: "⬅️", RIGHT: "➡️", START: "▶️", SELECT: "⏸️",
};
function getButtonEmoji(button: GBButton): string { return BUTTON_EMOJI[button]; }

process.on("unhandledRejection", (err) => {
  console.error("Unhandled rejection:", (err as Error)?.message ?? err);
});

process.on("uncaughtException", (err) => {
  console.error("Uncaught exception:", (err as Error)?.message ?? err);
});

setDefaultResultOrder("ipv4first");
console.log("[Network] DNS result order set to ipv4first");

const intents = [
  GatewayIntentBits.Guilds,
  GatewayIntentBits.GuildScheduledEvents,
  GatewayIntentBits.GuildVoiceStates,
  // Required so MessageCreate fires for first-link quest matching. Reading
  // message.content additionally needs the privileged MessageContent intent
  // (added below); without it, the runtime falls back to embed URLs.
  GatewayIntentBits.GuildMessages,
  GatewayIntentBits.DirectMessages,
];

if (config.discord.guildMembersIntent) {
  intents.push(GatewayIntentBits.GuildMembers);
}

if (config.discord.messageContentIntent) {
  intents.push(GatewayIntentBits.MessageContent);
}

console.log(`[Discord] Gateway intents: ${intents.join(", ")}`);

let discordState = "not_started";

const discordRestProxy = readDiscordRestProxy();
console.log(`[Discord] REST via ${discordRestProxy ? `proxy ${discordRestProxy.url}` : "discord.com directly"}`);

const client = new Client({
  intents,
  partials: [Partials.Channel],
  rest: { ...discordRestOptions(discordRestProxy), rejectOnRateLimit: rejectLongRateLimit },
});
watchDiscordRateLimits(client);

const commandMap = new Map(commands.map((c) => [c.data.name, c.execute]));
const autocompleteMap = new Map(
  commands
    .filter((c): c is typeof c & { autocomplete: (interaction: import("discord.js").AutocompleteInteraction) => Promise<void> } =>
      "autocomplete" in c && typeof c.autocomplete === "function"
    )
    .map((c) => [c.data.name, c.autocomplete])
);
const STALE_INTERACTION_SKIP_MS = 2_800;

client.on("error", (err) => {
  discordState = "client_error";
  console.error("[Discord] Client error:", (err as Error)?.message ?? err);
});

client.on("warn", (message) => {
  console.warn("[Discord] Warning:", message);
});

client.on("shardError", (err, shardId) => {
  discordState = "shard_error";
  console.error(`[Discord] Shard ${shardId} error:`, (err as Error)?.message ?? err);
});

client.on("shardDisconnect", (event, shardId) => {
  discordState = "disconnected";
  console.warn(`[Discord] Shard ${shardId} disconnected: code=${event.code} reason=${event.reason || "(none)"}`);
});

client.on("shardReady", (shardId) => {
  discordState = "shard_ready";
  console.log(`[Discord] Shard ${shardId} ready`);
});

client.on("invalidated", () => {
  discordState = "invalidated";
  console.error("[Discord] Session invalidated");
});

/* ── Process-level diagnostics ────────────────────────────────────── */

// Event-loop lag: fires a setImmediate every 1s and measures how late it
// runs. >100ms = the loop is starved (heavy sync work is blocking, or CPU
// is throttled). This is the smoking gun for gateway heartbeat failures.
{
  const SAMPLE_MS = 1000;
  const WARN_LAG_MS = 200;
  let lastTick = Date.now();
  setInterval(() => {
    const now = Date.now();
    const lag = now - lastTick - SAMPLE_MS;
    lastTick = now;
    if (lag > WARN_LAG_MS) {
      console.warn(`[Diag] Event loop lag ${lag}ms (sample=${SAMPLE_MS}ms) — process is CPU-starved`);
    }
  }, SAMPLE_MS);
}

// Gateway ping: log every 30s. Healthy is ~50–200ms; >500ms or "-1" means
// heartbeat acks are missing and the connection is on its way to dropping.
setInterval(() => {
  if (!client.isReady()) return;
  const ping = client.ws.ping;
  if (ping < 0) {
    console.warn("[Diag] Gateway ping unavailable (no recent heartbeat ack) — gateway likely reconnecting");
  } else if (ping > 500) {
    console.warn(`[Diag] Gateway ping ${ping}ms — heartbeat is slow, interactions may time out`);
  } else {
    console.log(`[Diag] Gateway ping ${ping}ms (healthy)`);
  }
}, 30_000);

function timeoutAfter(ms: number, label: string): Promise<never> {
  return new Promise((_, reject) => {
    setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForDiscordReady(timeoutMs: number): Promise<void> {
  if (client.isReady()) return;

  await Promise.race([
    new Promise<void>((resolve) => {
      client.once(Events.ClientReady, () => resolve());
    }),
    timeoutAfter(timeoutMs, "Discord ready"),
  ]);
}

async function checkDiscordRestPreflight(): Promise<
  | { ok: true; sessionsRemaining: number | null; resetAfterMs: number | null }
  | { ok: false; status: number; retryAfterMs: number; bodyPreview: string }
> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch(`${discordApiBase(discordRestProxy)}/v10/gateway/bot`, {
      headers: { ...discordRestHeaders(discordRestProxy), Authorization: `Bot ${config.discord.token}` },
      signal: controller.signal,
    });
    const bodyText = await res.text().catch(() => "");
    if (!res.ok) {
      const retryAfterHeader = Number(res.headers.get("retry-after"));
      const retryAfterMs =
        Number.isFinite(retryAfterHeader) && retryAfterHeader > 0
          ? Math.ceil(retryAfterHeader * 1000)
          : 60_000;
      return { ok: false, status: res.status, retryAfterMs, bodyPreview: bodyText.slice(0, 300) };
    }
    const payload = JSON.parse(bodyText) as {
      url?: string;
      shards?: number;
      session_start_limit?: { remaining?: number; total?: number; reset_after?: number };
    };
    const ssl = payload.session_start_limit;
    console.log(
      `[Discord] REST preflight ok: gateway=${payload.url ?? "?"} shards=${payload.shards ?? "?"} sessions=${ssl?.remaining ?? "?"}/${ssl?.total ?? "?"} resetIn=${ssl?.reset_after != null ? Math.round(ssl.reset_after / 1000) + "s" : "?"}`
    );
    return {
      ok: true,
      sessionsRemaining: ssl?.remaining ?? null,
      resetAfterMs: ssl?.reset_after ?? null,
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function connectDiscordWithRetry(): Promise<void> {
  let attempt = 0;

  while (!client.isReady()) {
    attempt += 1;

    try {
      discordState = `preflight_${attempt}`;
      const preflight = await checkDiscordRestPreflight();
      if (!preflight.ok) {
        discordState = `preflight_failed_${preflight.status}`;
        console.error(
          `[Discord] REST preflight failed: HTTP ${preflight.status}. Body: ${preflight.bodyPreview}`
        );
        if (preflight.status === 401) {
          console.error("[Discord] 401 Unauthorized — DISCORD_TOKEN is invalid or revoked. Reset the bot token in the Developer Portal (Bot tab) and update DISCORD_TOKEN on Render.");
        }
        console.log(`[Discord] Backing off ${Math.round(preflight.retryAfterMs / 1000)}s before retry`);
        await sleep(preflight.retryAfterMs);
        continue;
      }
      if (preflight.sessionsRemaining != null && preflight.sessionsRemaining < 5) {
        const waitMs = (preflight.resetAfterMs ?? 60 * 60_000) + 60_000;
        discordState = "session_limit_low";
        console.error(
          `[Discord] Session start limit nearly exhausted (${preflight.sessionsRemaining} left). Sleeping ${Math.round(waitMs / 1000)}s to avoid lockout.`
        );
        await sleep(waitMs);
        continue;
      }

      discordState = `login_attempt_${attempt}`;
      console.log(`[Discord] Logging in as application ${config.discord.clientId}...`);
      await Promise.race([
        client.login(config.discord.token),
        timeoutAfter(120_000, "Discord login"),
      ]);
      discordState = "waiting_ready";
      console.log("[Discord] Login call completed; waiting for gateway ready...");
      await waitForDiscordReady(120_000);
      discordState = "ready";
      console.log("[Discord] Gateway ready confirmed");
      return;
    } catch (err) {
      discordState = "retry_wait";
      const message = (err as Error)?.message ?? String(err);
      const retryAfterMs = Math.min(5 * 60_000, 15_000 * attempt);
      console.error(`[Discord] Connection attempt ${attempt} failed:`, message);

      try {
        client.destroy();
      } catch {
        // no-op
      }

      console.log(`[Discord] Retrying connection in ${Math.round(retryAfterMs / 1000)}s`);
      await sleep(retryAfterMs);
    }
  }
}

/* ── Valid text inputs for the game channel ─────────────────────── */

const TEXT_INPUT_MAP = new Map<string, GBButton>();
for (const btn of BUTTONS) {
  TEXT_INPUT_MAP.set(btn.toLowerCase(), btn);
}
TEXT_INPUT_MAP.set("u", "UP");
TEXT_INPUT_MAP.set("d", "DOWN");
TEXT_INPUT_MAP.set("l", "LEFT");
TEXT_INPUT_MAP.set("r", "RIGHT");

/* ── Events ─────────────────────────────────────────────────────── */

client.once(Events.ClientReady, async (c) => {
  discordState = "ready";
  console.log(`Ready as ${c.user.tag}`);

  registerSlashCommands().catch((err) => {
    console.error("[Discord] Slash command registration failed:", (err as Error)?.message ?? err);
  });

  if (!config.gameboy.enabled) {
    console.log("[Pokemon] Disabled by POKEMON_ENABLED=false");
    return;
  }
  if (!config.gameboy.textInputEnabled) {
    console.log("[Pokemon] Text input disabled by POKEMON_TEXT_INPUT_ENABLED=false");
    return;
  }
  if (!config.discord.messageContentIntent) {
    console.log("[Pokemon] Text input disabled by DISCORD_MESSAGE_CONTENT_INTENT=false");
    return;
  }

  // Log game channel config for diagnostics
  const configuredChannelId = config.gameboy.gameChannelId;
  console.log(`[GB] Game channel ID configured: "${configuredChannelId || "(not set)"}"${!configuredChannelId ? " — text input will be DISABLED" : ""}`);

  // Pre-cache the game channel so we never fetch it during gameplay
  const gcId = config.gameboy.gameChannelId;
  if (gcId) {
    try {
      const ch = await client.channels.fetch(gcId);
      if (ch && "send" in ch) cachedGameChannel = ch as TextChannel;
    } catch { /* channel not found */ }
  }
});

/* ── Interactions and graceful shutdown ───────────────────────────── */

// Interactions still being handled. On SIGTERM (Render deploys, restarts and
// sleeps all send one) the bot takes no new interactions and lets these
// finish, so a command is never cut off between moving funds and replying.
const inFlightInteractions = new Set<Promise<void>>();
let shuttingDown = false;
const SHUTDOWN_DRAIN_MS = 20_000;

client.on(Events.InteractionCreate, (interaction) => {
  if (shuttingDown) {
    // Left unanswered on purpose: an instance that is starting up can still
    // take it, and nothing has been changed.
    console.warn(`[Shutdown] Ignoring interaction ${interaction.id} from ${interaction.user.tag} while shutting down`);
    return;
  }
  const run: Promise<void> = handleInteraction(interaction)
    .catch((err) => console.error("[Discord] Interaction handler failed:", (err as Error)?.message ?? err))
    .finally(() => inFlightInteractions.delete(run));
  inFlightInteractions.add(run);
});

async function handleInteraction(interaction: Interaction): Promise<void> {
  // Arrival latency = how long Discord took to deliver this to us. If this is
  // consistently >500ms, the gateway connection is unhealthy (we're behind on
  // events, often due to event-loop starvation or a recent reconnect).
  const arrivalLagMs = Date.now() - interaction.createdTimestamp;
  const startMs = Date.now();
  const tag = interaction.user.tag;
  metric("discord_arrival_ms", arrivalLagMs, { interactionType: interaction.type });

  if (arrivalLagMs >= STALE_INTERACTION_SKIP_MS) {
    const name =
      interaction.isChatInputCommand()
        ? `/${interaction.commandName}`
        : "customId" in interaction
          ? interaction.customId
          : interaction.type.toString();
    console.warn(
      `[Discord] Skipping stale interaction ${name} from ${tag} (arrivalLag=${arrivalLagMs}ms) — already near Discord's 3s response deadline`
    );
    return;
  }

  if (isArcadeInteraction(interaction)) {
    const cid = ("customId" in interaction && interaction.customId) || "";
    console.log(`[Discord] Arcade interaction ${cid} from ${tag} (arrivalLag=${arrivalLagMs}ms)`);
    await handleArcadeInteraction(interaction);
    console.log(`[Discord] Arcade ${cid} done in ${Date.now() - startMs}ms`);
    return;
  }

  const isSatscapeInteraction = "customId" in interaction && interaction.customId.startsWith("satscape:");
  if (isSatscapeInteraction) {
    const cid = ("customId" in interaction && interaction.customId) || "";
    console.log(`[Discord] SatScape interaction ${cid} from ${tag} (arrivalLag=${arrivalLagMs}ms)`);
    try {
      if (config.services.satscapeRemote) {
        await handleRemoteSatscapeInteraction(interaction, cid);
      } else {
        const { handleSatscapeInteraction } = await import("./satscape/interactions.js");
        await handleSatscapeInteraction(interaction);
      }
    } catch (err) {
      console.warn(`[SatScape] Interaction ${cid} failed:`, (err as Error)?.message ?? err);
    }
    console.log(`[Discord] SatScape ${cid} done in ${Date.now() - startMs}ms`);
    return;
  }

  if (isGenerationInteraction(interaction)) {
    const cid = ("customId" in interaction && interaction.customId) || "";
    console.log(`[Discord] imgnAI interaction ${cid} from ${tag} (arrivalLag=${arrivalLagMs}ms)`);
    try {
      await handleGenerationInteraction(interaction);
    } catch (err) {
      const message = (err as Error)?.message ?? String(err);
      console.warn(`[imgnAI] Interaction ${cid} failed:`, message);
      if ("followUp" in interaction && (interaction.deferred || interaction.replied)) {
        await interaction.followUp({ content: `Could not update image generation: ${message}`, flags: MessageFlags.Ephemeral }).catch(() => {});
      } else if ("reply" in interaction) {
        await interaction.reply({ content: `Could not update image generation: ${message}`, flags: MessageFlags.Ephemeral }).catch(() => {});
      }
    }
    return;
  }

  if (isQuestBuilderInteraction(interaction)) {
    const cid = ("customId" in interaction && interaction.customId) || "";
    console.log(`[Discord] Quest builder interaction ${cid} from ${tag} (arrivalLag=${arrivalLagMs}ms)`);
    try {
      await handleQuestBuilderInteraction(interaction);
    } catch (err) {
      const message = (err as Error)?.message ?? String(err);
      console.warn(`[Quest] Builder interaction ${cid} failed:`, message);
      if ("followUp" in interaction && (interaction.deferred || interaction.replied)) {
        await interaction.followUp({ content: `Could not update quest setup: ${message}`, flags: MessageFlags.Ephemeral }).catch(() => {});
      } else if ("reply" in interaction) {
        await interaction.reply({ content: `Could not update quest setup: ${message}`, flags: MessageFlags.Ephemeral }).catch(() => {});
      }
    }
    console.log(`[Discord] Quest builder ${cid} done in ${Date.now() - startMs}ms`);
    return;
  }

  if (isQuestEditInteraction(interaction)) {
    const cid = ("customId" in interaction && interaction.customId) || "";
    console.log(`[Discord] Quest edit interaction ${cid} from ${tag} (arrivalLag=${arrivalLagMs}ms)`);
    try {
      await handleQuestEditInteraction(interaction);
    } catch (err) {
      const message = (err as Error)?.message ?? String(err);
      console.warn(`[Quest] Edit interaction ${cid} failed:`, message);
      if ("followUp" in interaction && (interaction.deferred || interaction.replied)) {
        await interaction.followUp({ content: `Could not update quest links: ${message}`, flags: MessageFlags.Ephemeral }).catch(() => {});
      } else if ("reply" in interaction) {
        await interaction.reply({ content: `Could not update quest links: ${message}`, flags: MessageFlags.Ephemeral }).catch(() => {});
      }
    }
    console.log(`[Discord] Quest edit ${cid} done in ${Date.now() - startMs}ms`);
    return;
  }

  if (isAdminInteraction(interaction)) {
    const cid = ("customId" in interaction && interaction.customId) || "";
    console.log(`[Discord] Admin interaction ${cid} from ${tag} (arrivalLag=${arrivalLagMs}ms)`);
    try {
      if (interaction.isButton() && await handleAdminModalTriggers(interaction)) {
        console.log(`[Discord] Admin modal trigger ${cid} shown in ${Date.now() - startMs}ms`);
        return;
      }
      await handleAdminInteraction(interaction);
    } catch (err) {
      const message = (err as Error)?.message ?? String(err);
      console.warn(`[Admin] Interaction ${cid} failed:`, message);
      if ("followUp" in interaction && (interaction.deferred || interaction.replied)) {
        await interaction.followUp({ content: `Could not update admin settings: ${message}`, flags: MessageFlags.Ephemeral }).catch(() => {});
      } else if ("reply" in interaction) {
        await interaction.reply({ content: `Could not update admin settings: ${message}`, flags: MessageFlags.Ephemeral }).catch(() => {});
      }
    }
    console.log(`[Discord] Admin interaction ${cid} done in ${Date.now() - startMs}ms`);
    return;
  }

  if (isSwapInteraction(interaction)) {
    const cid = ("customId" in interaction && interaction.customId) || "";
    console.log(`[Discord] Swap interaction ${cid} from ${tag} (arrivalLag=${arrivalLagMs}ms)`);
    try {
      await handleSwapInteraction(interaction);
    } catch (err) {
      const message = (err as Error)?.message ?? String(err);
      console.warn(`[Swap] Interaction ${cid} failed:`, message);
      if ("followUp" in interaction && (interaction.deferred || interaction.replied)) {
        await interaction.followUp({ content: `Could not complete swap: ${message}`, flags: MessageFlags.Ephemeral }).catch(() => {});
      } else if ("reply" in interaction) {
        await interaction.reply({ content: `Could not complete swap: ${message}`, flags: MessageFlags.Ephemeral }).catch(() => {});
      }
    }
    console.log(`[Discord] Swap ${cid} done in ${Date.now() - startMs}ms`);
    return;
  }

  if (isRainBanInteraction(interaction)) {
    const cid = ("customId" in interaction && interaction.customId) || "";
    console.log(`[Discord] Rain ban interaction ${cid} from ${tag} (arrivalLag=${arrivalLagMs}ms)`);
    try {
      await handleRainBanInteraction(interaction);
    } catch (err) {
      const message = (err as Error)?.message ?? String(err);
      console.warn(`[Rain] Ban interaction ${cid} failed:`, message);
      if ("followUp" in interaction && (interaction.deferred || interaction.replied)) {
        await interaction.followUp({ content: `Could not update rain banned words: ${message}`, flags: MessageFlags.Ephemeral }).catch(() => {});
      } else if ("reply" in interaction) {
        await interaction.reply({ content: `Could not update rain banned words: ${message}`, flags: MessageFlags.Ephemeral }).catch(() => {});
      }
    }
    console.log(`[Discord] Rain ban ${cid} done in ${Date.now() - startMs}ms`);
    return;
  }

  if (interaction.isAutocomplete()) {
    const handler = autocompleteMap.get(interaction.commandName);
    if (!handler) {
      await interaction.respond([]).catch(() => {});
      return;
    }
    await handler(interaction).catch((err) => {
      console.warn(`[Discord] Autocomplete /${interaction.commandName} failed:`, (err as Error)?.message ?? err);
      interaction.respond([]).catch(() => {});
    });
    return;
  }

  if (interaction.isButton()) {
    console.log(`[Discord] Button interaction ${interaction.customId} from ${tag} (arrivalLag=${arrivalLagMs}ms)`);
    const customId = interaction.customId;
    if (customId.startsWith("claim_drop_")) {
      await handleDropButton(interaction as ButtonInteraction);
    }
    console.log(`[Discord] Button ${customId} done in ${Date.now() - startMs}ms`);
    return;
  }

  if (!interaction.isChatInputCommand()) return;
  console.log(`[Discord] Command /${interaction.commandName} from ${tag} (arrivalLag=${arrivalLagMs}ms)`);
  if (arrivalLagMs > 1500) {
    console.warn(`[Discord] HIGH ARRIVAL LAG ${arrivalLagMs}ms for /${interaction.commandName} — gateway is behind, expect "did not respond"`);
  }
  const handler = commandMap.get(interaction.commandName);
  if (!handler) {
    console.warn(`[Discord] No handler registered for /${interaction.commandName}`);
    await interaction.reply({ content: "This command is not available right now.", flags: MessageFlags.Ephemeral }).catch(() => {});
    return;
  }
  const { username, displayName, avatarUrl } = extractProfile(interaction as ChatInputCommandInteraction);
  updateUserProfile(interaction.user.id, username, displayName, avatarUrl).catch(() => {});
  try {
    await handler(interaction as ChatInputCommandInteraction);
    metric("discord_completion_ms", Date.now() - startMs, { command: interaction.commandName });
    console.log(`[Discord] /${interaction.commandName} done in ${Date.now() - startMs}ms (arrivalLag=${arrivalLagMs}ms)`);
  } catch (err) {
    if ((err as { code?: number })?.code === 10062) {
      console.warn(`[Discord] /${interaction.commandName} token expired (arrivalLag=${arrivalLagMs}ms, totalMs=${Date.now() - startMs}) — interaction was likely stale on arrival`);
      return;
    }
    console.error(`Command /${interaction.commandName} error:`, (err as Error)?.message || (err as Error)?.name || err);
    const msg = { content: "❌ Something went wrong.", flags: MessageFlags.Ephemeral as const };
    if (interaction.replied || interaction.deferred) {
      await interaction.followUp(msg).catch(() => {});
    } else {
      await interaction.reply(msg).catch(() => {});
    }
  }
}

client.on(Events.VoiceStateUpdate, async (oldState, newState) => {
  await handleQuestVoiceStateUpdate(client, oldState, newState).catch((err) =>
    console.warn("[Quest] Voice state handler failed:", (err as Error)?.message ?? err)
  );
  await handleMultiStepQuestVoiceStateUpdate(client, oldState, newState).catch((err) =>
    console.warn("[QuestEngine] Voice state handler failed:", (err as Error)?.message ?? err)
  );
});

client.on(Events.GuildScheduledEventUpdate, async (_oldEvent, newEvent) => {
  await handleEventQuestScheduledEventUpdate(client, newEvent).catch((err) =>
    console.warn("[Quest] Scheduled event sync failed:", (err as Error)?.message ?? err)
  );
  await handleMultiStepScheduledEventUpdate(client, newEvent).catch((err) =>
    console.warn("[QuestEngine] Scheduled event sync failed:", (err as Error)?.message ?? err)
  );
});

client.on(Events.GuildScheduledEventUserAdd, async (event) => {
  await handleEventQuestScheduledEventUserChange(client, event).catch((err) =>
    console.warn("[Quest] Scheduled event participant add sync failed:", (err as Error)?.message ?? err)
  );
});

client.on(Events.GuildScheduledEventUserRemove, async (event) => {
  await handleEventQuestScheduledEventUserChange(client, event).catch((err) =>
    console.warn("[Quest] Scheduled event participant remove sync failed:", (err as Error)?.message ?? err)
  );
});

/* ────────────────────────────────────────────────────────────────── */
/*  Game Boy text input listener                                      */
/* ────────────────────────────────────────────────────────────────── */

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;
  if (message.channel.isDMBased()) {
    await handleDeveloperRelayMessage(client, message).catch((err) =>
      console.warn("[DeveloperRelay] DM handler failed:", (err as Error)?.message ?? err)
    );
    return;
  }
  await handleMultiStepQuestMessage(client, message).catch((err) =>
    console.warn("[QuestEngine] Message handler failed:", (err as Error)?.message ?? err)
  );

  if (!config.gameboy.enabled) return;
  if (!config.gameboy.textInputEnabled) return;
  if (!config.discord.messageContentIntent) return;

  const gameChannelId = config.gameboy.gameChannelId;
  if (!gameChannelId || message.channelId !== gameChannelId) return;

  console.log(`[GB] Message in game channel: "${message.content}" from ${message.author.tag} (channel=${message.channelId})`);

  if (!message.content) {
    console.warn("[GB] message.content is empty — is the MESSAGE_CONTENT privileged intent enabled in the Discord Developer Portal?");
    return;
  }

  const parts = message.content.trim().toLowerCase().split(/\s+/);
  const button = TEXT_INPUT_MAP.get(parts[0]);
  if (!button) return; // not a valid input — ignore

  // Parse optional tip amount
  const minBid = config.gameboy.minBid;
  let amount = minBid;
  if (parts[1]) {
    const p = parseFloat(parts[1]);
    if (!isNaN(p) && p > 0) amount = Math.max(p, minBid);
  }

  // Check balance before accepting bid
  const balance = await getBalance(message.author.id);
  if (balance < amount) {
    return; // silent rejection — don't spam the channel
  }

  // Submit bid
  const result = config.services.emulatorRemote
    ? await sendEmulatorVote(
      { version: 1, domain: "emulator", actorId: message.author.id, button, amountSats: amount },
      discordIdempotencyKey(message.id, "emulator.vote"),
    )
    : await import("./emulator.js").then((module) => module.submitBid(message.author.id, button, amount));
  if (!result.ok) return;

  // Ensure user has a deposit address (fire-and-forget, first time only)
  registerDepositAddress(message.author.id).catch(() => {});
});

/* ────────────────────────────────────────────────────────────────── */
/*  Remote SatScape buttons                                           */
/*  With SATSCAPE_REMOTE_ENABLED the bot no longer mutates SatScape   */
/*  state. Old in-Discord buttons map to the matching browser view    */
/*  (the Worker supports open_map / open_shop / open_quests); every   */
/*  mutating action (buy, equip, accept/claim quest, travel, ...) is  */
/*  explicitly reported as web-only instead of silently executing.    */
/* ────────────────────────────────────────────────────────────────── */

const SATSCAPE_SHOP_ACTIONS = new Set(["shop", "shopclose", "buy", "equip", "invequip", "inventory"]);
const SATSCAPE_QUEST_ACTIONS = new Set(["quests", "qaccept", "qclaim", "qtribute"]);
const SATSCAPE_VIEW_ACTIONS = new Set(["map", "refresh", "open", "shop", "quests"]);

async function handleRemoteSatscapeInteraction(interaction: Interaction, cid: string) {
  if (!interaction.isButton() && !interaction.isStringSelectMenu() && !interaction.isModalSubmit()) return;
  const action = cid.split(":")[1] ?? "";
  if (!interaction.deferred && !interaction.replied) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  }
  const remoteAction: SatscapeCommand["action"] = SATSCAPE_SHOP_ACTIONS.has(action)
    ? "open_shop"
    : SATSCAPE_QUEST_ACTIONS.has(action) ? "open_quests" : "open_map";
  const result = await sendSatscapeCommand(
    { version: 1, domain: "satscape", action: remoteAction, actorId: interaction.user.id },
    discordIdempotencyKey(interaction.id, `satscape.${remoteAction}`),
  );
  if (!result.ok) {
    await interaction.editReply({ content: serviceErrorMessage(result.error), components: [] });
    return;
  }
  const note = SATSCAPE_VIEW_ACTIONS.has(action)
    ? "SatScape now runs in the browser."
    : "That SatScape action is web-only now — nothing was changed from Discord. Finish it in the browser:";
  await interaction.editReply({
    content: note,
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(result.value.playUrl).setLabel("Open SatScape"),
      ),
    ],
  });
}

/* ────────────────────────────────────────────────────────────────── */
/*  Democracy round resolution                                        */
/*  Charges are fire-and-forget. Feed updates throttled to 1/sec.     */
/*  NOTHING here blocks the emulator or event loop.                   */
/* ────────────────────────────────────────────────────────────────── */

let cachedGameChannel: TextChannel | null = null;
let feedMsg: Message | null = null;
let feedBusy = false;
let lastFeedTime = 0;
const FEED_THROTTLE_MS = 1000; // max 1 Discord message edit per second

function setupGameBoyCallbacks(onRound: (callback: (result: RoundResult) => void) => void) {
  if (!config.gameboy.enabled) return;
  if (!config.gameboy.textInputEnabled) return;
  if (!config.discord.messageContentIntent) return;
  if (!config.gameboy.gameChannelId) return;

  onRound((result: RoundResult) => {
    const { winningButton, winners, winningSats, tally, totalBids } = result;

    // ── Charge all winning voters — fire and forget ──
    const totalDebited = winners.reduce((sum, bid) => sum + bid.amount, 0);
    subtractBalances(
      winners.map((bid) => ({ discordId: bid.userId, amountSats: bid.amount }))
    ).then(() => {
      if (totalDebited > 0) {
        recordLedgerEntry(client, {
          type: "gameboy_bid",
          amountSats: totalDebited,
          senderId: winners[0]?.userId ?? null,
          receiverId: "platform",
          guildId: cachedGameChannel?.guildId ?? null,
          metadata: {
            button: winningButton,
            voter_count: winners.length,
            winning_sats: winningSats,
          },
        });
      }
    }).catch(() => {});

    // ── Update feed message — throttled, non-blocking ──
    const now = Date.now();
    if (feedBusy || now - lastFeedTime < FEED_THROTTLE_MS) return;
    feedBusy = true;
    lastFeedTime = now;

    updateFeed(winningButton, winningSats, tally, totalBids)
      .catch(() => {})
      .finally(() => { feedBusy = false; });
  });
}

async function updateFeed(
  button: GBButton,
  sats: number,
  tally: RoundResult["tally"],
  totalBids: number,
) {
  if (!cachedGameChannel) return;

  const emoji = getButtonEmoji(button);
  let content = `${emoji} **${button}** — **${formatSats(sats)}** from ${totalBids} vote${totalBids !== 1 ? "s" : ""}`;

  if (tally.length > 1) {
    const breakdown = tally
      .map((v) => `${getButtonEmoji(v.button)} ${formatSats(v.totalSats)} (${v.voters.length})`)
      .join("  ");
    content += `\n${breakdown}`;
  }

  try {
    if (feedMsg) {
      await feedMsg.edit({ content, allowedMentions: { parse: [] } });
    } else {
      feedMsg = await cachedGameChannel.send({ content, allowedMentions: { parse: [] } });
    }
  } catch {
    // Message was deleted or errored — will create a new one next update
    feedMsg = null;
  }
}

async function updateRemoteFeed(button: GBButton, sats: number, winnerCount: number) {
  if (!cachedGameChannel && config.gameboy.gameChannelId) {
    const ch = await client.channels.fetch(config.gameboy.gameChannelId).catch(() => null);
    if (ch && "send" in ch) cachedGameChannel = ch as TextChannel;
  }
  if (!cachedGameChannel) return;
  const content = `${getButtonEmoji(button)} **${button}** — **${formatSats(sats)}** from ${winnerCount} winning vote${winnerCount === 1 ? "" : "s"}`;
  try {
    if (feedMsg) {
      await feedMsg.edit({ content, allowedMentions: { parse: [] } });
    } else {
      feedMsg = await cachedGameChannel.send({ content, allowedMentions: { parse: [] } });
    }
  } catch {
    feedMsg = null;
  }
}

/* ── Drop claim button handler ────────────────────────────────── */

async function handleDropButton(interaction: ButtonInteraction) {
  const dropId = parseInt(interaction.customId.replace("claim_drop_", ""), 10);
  if (isNaN(dropId)) return;

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const member = interaction.guild
    ? await interaction.guild.members.fetch(interaction.user.id).catch(() => null)
    : null;
  const claimantRoleIds = member ? [...member.roles.cache.keys()] : [];

  const result = await processClaim(
    dropId,
    interaction.user.id,
    claimantRoleIds,
    interaction.client,
    interaction.guildId,
  );

  if (!result.ok) {
    await interaction.editReply({ content: `❌ ${result.error}` });
    return;
  }

  if (result.creatorId && typeof result.amountSats === "number") {
    await sendTransferReceivedDm({
      client: interaction.client,
      recipientId: interaction.user.id,
      senderId: result.creatorId,
      amountSats: result.amountSats,
      token: result.token,
      kind: "drop",
    });

    // Update drop creator's badge roles in Discord (since their rained total increased)
    if (interaction.guildId) {
      updateUserBadges(interaction.client, interaction.guildId, result.creatorId).catch((err) => {
        console.error("[Badges] Error updating drop creator badges after button claim:", err);
      });
    }
  }


  const { data: drop } = await supabase
    .from("drops")
    .select("*")
    .eq("id", dropId)
    .single();

  if (drop) {
    const claimEmbed = new EmbedBuilder()
      .setColor(0x00cc6a)
      .setTitle("🎉 Claimed!")
      .addFields(
        { name: "Amount", value: `**${formatTokenAmount(result.amountSats ?? drop.per_claim_sats, result.token ?? "SATS")}**`, inline: true },
        { name: "Remaining", value: `**${result.remaining}**`, inline: true },
      );

    await interaction.editReply({ embeds: [claimEmbed] });

    try {
      const claimedBy = await getClaimants(dropId);
      const embed = buildDropEmbed(drop as Drop, claimedBy);
      const row = buildClaimButton(dropId, result.completed);
      await interaction.message.edit({ embeds: [embed], components: [row], allowedMentions: { parse: [] } });
    } catch (err) {
      console.error("Failed to update drop message:", (err as Error)?.message ?? err);
    }
  } else {
    const fallbackEmbed = new EmbedBuilder()
      .setColor(0x00cc6a)
      .setTitle("🎉 Claimed!")
      .setDescription(`${result.remaining} claim${result.remaining === 1 ? "" : "s"} left`);

    await interaction.editReply({ embeds: [fallbackEmbed] });
  }
}

/* ── Main ─────────────────────────────────────────────────────── */

async function main() {
  bindLedgerClient(client);

  // ── Web canvas server (start first — Render needs an open port quickly) ──
  const fullyRemote = config.services.arcadeRemote && config.services.satscapeRemote && config.services.emulatorRemote;
  if (config.runtime.role === "bot" && fullyRemote) {
    await startBotHealth(config.streaming.port, () => ({
      status: client.isReady() ? "ok" : "starting",
      discordReady: client.isReady(),
      discordState,
      ...telemetrySnapshot(),
    }));
  } else {
    const stream = await import("./stream.js");
    stream.setHealthStatusProvider(() => ({
      status: client.isReady() ? "ok" : "starting",
      discordReady: client.isReady(),
      discordState,
    }));
    await stream.startStream();
  }

  // Slice Arcade browser flow needs a public HTTPS URL to put in Discord
  // Link buttons. Surface a loud warning on startup if the operator hasn't
  // set PUBLIC_BASE_URL — otherwise /arcade practice will look broken.
  try {
    const u = new URL(config.publicBaseUrl);
    const localish = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "0.0.0.0";
    if (u.protocol !== "https:" || localish) {
      console.warn(
        `[Arcade] PUBLIC_BASE_URL is "${config.publicBaseUrl}" — Discord Link buttons require https:// and a public host. ` +
          `Set PUBLIC_BASE_URL on the host (e.g. https://your-bot.example.com) and redeploy.`
      );
    } else {
      console.log(`[Arcade] PUBLIC_BASE_URL = ${config.publicBaseUrl}`);
    }
  } catch {
    console.warn(`[Arcade] PUBLIC_BASE_URL is not a valid URL: "${config.publicBaseUrl}"`);
  }

  // When a Slice Arcade match settles via the browser flow, refresh the
  // public match card in Discord so spectators see the result.
  setMatchSettledHandler(async (matchId) => {
    const match = await getArcadeMatch(matchId);
    if (match) await updateMatchFeed(client, match);
  });

  // Resolve discord display names for spectator panels.
  setDisplayNameResolver(async (userId) => {
    try {
      const user = await client.users.fetch(userId);
      return user.globalName ?? user.username ?? null;
    } catch {
      return null;
    }
  });

  // Sweep stale matchmaking-queue entries. Pairing happens on enqueue, so
  // this only handles expiry of waiting entries whose owners walked away.
  setInterval(() => {
    expireStaleQueueEntries().catch((err) =>
      console.warn("[Arcade] queue sweeper failed:", (err as Error)?.message ?? err)
    );
  }, 60_000);

  startEventQuestSweeper(client);
  startMultiStepQuestSweeper(client);
  startTaskifyPoller(client);

  initEVM();
  // Decides custody v2 / legacy / paused (deploy/CUSTODY.md) in the
  // background, so Discord connects without waiting on the chain. Never
  // throws; custody stays paused (deposits and withdrawals off) until decided.
  initCustody()
    .then(() => warnIfSatsUnderbacked())
    .catch((err) => console.warn("[Custody] Startup check failed:", (err as Error)?.message ?? err));

  // Resolve any withdrawals left pending from a previous session
  recoverPendingWithdrawals().catch((err) =>
    console.error("[Recovery] Failed:", (err as Error)?.message ?? err)
  );
  recoverPendingSwaps().catch((err) =>
    console.error("[Swap recovery] Failed:", (err as Error)?.message ?? err)
  );
  startSwapRecoveryWorker(60_000);
  startSwapRebalanceWorker();

  await connectDiscordWithRetry();

  // The bot role keeps consuming after a flag is rolled back so remote matches
  // that outlive the flip still get their final feed update.
  if (config.runtime.role === "bot" || config.services.arcadeRemote || config.services.emulatorRemote) {
    // Events are display-only (settlement already happened in the RPC that
    // emitted them). Only react to events the remote runtime owns: arcade
    // events for runtime='remote' matches (which can outlive a flag flip),
    // emulator events only while the emulator is remote so the legacy local
    // feed never gets a second writer. Ignored events are acked, not retried.
    startIntegrationEventConsumer(async (event) => {
      if (event.type === "arcade.match_settled") {
        const match = await getArcadeMatch(event.matchId);
        if (match && isRemoteArcadeMatch(match)) await updateMatchFeed(client, match);
        return;
      }
      if (!config.services.emulatorRemote) return;
      // Remote emulator rounds resolve ~2/s. Mirror the legacy feed: edit a
      // single status message at most once per FEED_THROTTLE_MS and drop the
      // rest (the event is still acked — the feed is best-effort display).
      if (!config.gameboy.gameChannelId) return;
      const now = Date.now();
      if (feedBusy || now - lastFeedTime < FEED_THROTTLE_MS) return;
      feedBusy = true;
      lastFeedTime = now;
      void updateRemoteFeed(event.winningButton, event.winningSats, event.winnerIds.length)
        .catch(() => {})
        .finally(() => { feedBusy = false; });
    });
  }

  // Custody v2 watchdog: DMs every ADMIN_IDS user when it freezes custody, a
  // custody gas wallet runs low or HotPayout's daily limit is nearly used;
  // deposit review alerts go through the same notifier as a digest.
  startCustodyWatchdog(async (message) => {
    for (const adminId of config.discord.adminIds) {
      await client.users.fetch(adminId).then((user) => user.send(message)).catch((err) =>
        console.warn(`[Watchdog] Could not DM admin ${adminId}:`, (err as Error)?.message ?? err)
      );
    }
  });

  refreshKatanaModels(true).catch((err) =>
    console.warn("[imgnAI] Initial model refresh failed:", (err as Error)?.message ?? err)
  );
  startImgnaiWorker(client);

  startDepositPoller((discordId, amountSats, gasSats, txHash, token, options) => {
    console.log(`Auto-deposit: ${formatTokenAmount(amountSats, token)} for ${discordId}`);
    recordLedgerEntry(client, {
      type: "deposit",
      amountSats,
      token,
      senderId: "treasury",
      receiverId: discordId,
      referenceType: "deposits",
      referenceId: txHash,
      metadata: gasSats > 0 ? { gas_sats: gasSats } : {},
    });
    // Credits below the token's deposit minimum are recorded without a DM.
    if (options?.notifyUser === false) return;
    client.users.fetch(discordId).then((u) => {
      const embed = new EmbedBuilder()
        .setColor(0x00cc6a)
        .setTitle("✅ Deposit Received!")
        .addFields(
          { name: "Credited", value: `**${formatTokenAmount(amountSats, token)}**`, inline: true },
        );

      if (gasSats > 0) {
        embed.addFields(
          { name: "Gas Deducted", value: `~${formatSats(gasSats)}`, inline: true },
        );
      }

      embed.setFooter({ text: "Use /balance to check your total" });
      embed.setTimestamp();

      u.send({ embeds: [embed] }).catch(() => {});
    }).catch(() => {});
  });

  if (!config.gameboy.enabled || config.services.emulatorRemote) {
    console.log(`[Pokemon] emulator disabled (${!config.gameboy.enabled ? "POKEMON_ENABLED=false" : "remote service enabled"})`);
    return;
  }

  // ── Game Boy emulator ──
  const { romPath } = config.gameboy;
  if (romPath) {
    try {
      const emulator = await import("./emulator.js");
      await emulator.startEmulator(romPath);
      setupGameBoyCallbacks(emulator.onRound);
    } catch (err) {
      console.error("[GameBoy] Failed to start:", (err as Error)?.message ?? err);
    }
  } else {
    console.log("[GameBoy] ROM_PATH not set — emulator disabled");
  }
}

// Graceful shutdown: finish interactions in progress, save game state, exit.
async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[Shutdown] Received ${signal}; finishing ${inFlightInteractions.size} interaction(s) in progress`);
  const drained = await Promise.race([
    Promise.allSettled([...inFlightInteractions]).then(() => true),
    sleep(SHUTDOWN_DRAIN_MS).then(() => false),
  ]);
  if (!drained) {
    console.error(
      `[Shutdown] ${inFlightInteractions.size} interaction(s) still running after ${SHUTDOWN_DRAIN_MS}ms; exiting anyway`,
    );
  }
  try {
    if (!config.services.emulatorRemote) {
      await import("./emulator.js").then((module) => module.stopEmulator());
    }
    await client.destroy();
  } catch (err) {
    console.warn("[Shutdown] Cleanup failed:", (err as Error)?.message ?? err);
  }
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

async function registerSlashCommands() {
  const rest = new REST(discordRestOptions(discordRestProxy)).setToken(config.discord.token);
  await rest.put(
    Routes.applicationCommands(config.discord.clientId),
    { body: commandsData },
  );
  console.log(`Slash commands registered (${commandsData.length} commands)`);
}
