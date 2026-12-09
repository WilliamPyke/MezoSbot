import type { RESTPostAPIChatInputApplicationCommandsJSONBody } from "discord.js";
import * as link from "./link.js";
import * as deposit from "./deposit.js";
import * as balance from "./balance.js";
import * as withdraw from "./withdraw.js";
import * as tip from "./tip.js";
import * as distribute from "./distribute.js";
import * as drop from "./drop.js";
import * as claim from "./claim.js";
import * as leaderboard from "./leaderboard.js";
import * as rain from "./rain.js";
import * as rainban from "./rainban.js";
import * as admin from "./admin.js";
import * as profile from "./profile.js";
import * as history from "./history.js";
import * as treasury from "./treasury.js";
import * as custody from "./custody.js";
import * as backfill from "./backfill.js";
import * as credit from "./credit.js";
import * as sweep from "./sweep.js";
import * as arcade from "./arcade.js";
import * as quest from "./quest.js";
import * as wallet from "./wallet.js";
import * as satscape from "./satscape.js";
import * as multi from "./multi.js";
import * as generate from "./generate.js";
import * as developerRelay from "./developerRelay.js";
import * as swap from "./swap.js";
import * as taskify from "./taskify.js";
import { gameboyCommands } from "./gameboy.js";
import { config } from "../config.js";

const baseCommands = [
  link,
  deposit,
  balance,
  withdraw,
  swap,
  tip,
  distribute,
  drop,
  claim,
  leaderboard,
  rain,
  rainban,
  admin,
  profile,
  history,
  treasury,
  custody,
  backfill,
  credit,
  sweep,
  arcade,
  quest,
  wallet,
  satscape,
  multi,
  generate,
  developerRelay,
  taskify,
];

// Merge base commands + gameboy button commands into a single list
export const commands = [
  ...baseCommands,
  ...(config.gameboy.enabled ? gameboyCommands : []),
];

export const commandsData: RESTPostAPIChatInputApplicationCommandsJSONBody[] = commands.map(
  (c) => c.data as RESTPostAPIChatInputApplicationCommandsJSONBody
);
