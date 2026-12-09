import "dotenv/config";

function required(key: string): string {
  const val = process.env[key];
  if (!val) throw new Error(`Missing required env: ${key}`);
  return val;
}

function optional(key: string, def: string): string {
  return process.env[key] ?? def;
}

/** A number from env; an unparseable value falls back to the default instead of becoming NaN. */
function optionalNumber(key: string, def: number): number {
  const parsed = parseFloat(process.env[key] ?? "");
  return Number.isFinite(parsed) ? parsed : def;
}

/** Mezo's public RPC refuses eth_getLogs over more than 10,000 blocks. */
const MAX_LOG_RANGE_BLOCKS = 10_000;

function optionalBool(key: string, def: boolean): boolean {
  const val = process.env[key];
  if (val === undefined) return def;
  return val === "1" || val.toLowerCase() === "true";
}

/**
 * Secret that must be present (and non-empty) when `enabled` is true. There is
 * deliberately no shared fallback: the Worker and the emulator each verify
 * with their own secret, so a leak of one cannot forge requests to the other.
 */
function requiredWhen(enabled: boolean, key: string, because: string): string {
  const val = (process.env[key] ?? "").trim();
  if (enabled && !val) throw new Error(`Missing required env: ${key} (required because ${because})`);
  return val;
}

function runtimeRole(): "legacy" | "bot" {
  const role = optional("MEZOSBOT_RUNTIME_ROLE", "legacy").trim().toLowerCase();
  if (role !== "legacy" && role !== "bot") {
    throw new Error(`Invalid MEZOSBOT_RUNTIME_ROLE "${role}" (expected "legacy" or "bot")`);
  }
  return role;
}

// Remote feature flags are read once at boot. Flipping one is a redeploy
// (restart), never a live toggle, so a process only ever runs one path per
// feature. See deploy/README.md "Feature flags".
const arcadeRemote = optionalBool("ARCADE_REMOTE_ENABLED", false);
const satscapeRemote = optionalBool("SATSCAPE_REMOTE_ENABLED", false);
const emulatorRemote = optionalBool("EMULATOR_REMOTE_ENABLED", false);
const gamesSigningSecret = requiredWhen(
  arcadeRemote || satscapeRemote,
  "GAMES_SIGNING_SECRET",
  "ARCADE_REMOTE_ENABLED or SATSCAPE_REMOTE_ENABLED is on",
);
const emulatorSigningSecret = requiredWhen(emulatorRemote, "EMULATOR_SIGNING_SECRET", "EMULATOR_REMOTE_ENABLED is on");
if (gamesSigningSecret && emulatorSigningSecret && gamesSigningSecret === emulatorSigningSecret) {
  throw new Error("GAMES_SIGNING_SECRET and EMULATOR_SIGNING_SECRET must be different secrets");
}

function publicBaseUrl(): string {
  const fallback = `http://localhost:${process.env.STREAM_PORT ?? process.env.PORT ?? "8787"}`;
  const raw = (process.env.PUBLIC_BASE_URL ?? fallback).trim().replace(/\/+$/, "");
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return raw;

  const host = raw.split("/")[0].toLowerCase();
  const local = host === "localhost" || host.startsWith("localhost:") ||
    host === "127.0.0.1" || host.startsWith("127.0.0.1:") ||
    host === "0.0.0.0" || host.startsWith("0.0.0.0:");
  return `${local ? "http" : "https"}://${raw}`;
}

export const config = {
  runtime: {
    role: runtimeRole(),
  },
  services: {
    arcadeRemote,
    satscapeRemote,
    emulatorRemote,
    gamesBaseUrl: optional("GAMES_SERVICE_URL", "https://arcade.mallard.sh").replace(/\/+$/, ""),
    emulatorBaseUrl: optional("EMULATOR_SERVICE_URL", "https://emulator.mallard.sh").replace(/\/+$/, ""),
    gamesSigningSecret,
    emulatorSigningSecret,
    requestTimeoutMs: parseInt(optional("INTERNAL_REQUEST_TIMEOUT_MS", "5000"), 10),
  },
  discord: {
    token: required("DISCORD_TOKEN"),
    clientId: required("DISCORD_CLIENT_ID"),
    adminIds: (process.env.ADMIN_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    guildMembersIntent: optionalBool("DISCORD_GUILD_MEMBERS_INTENT", false),
    messageContentIntent: optionalBool("DISCORD_MESSAGE_CONTENT_INTENT", false),
  },
  supabase: {
    url: required("SUPABASE_URL"),
    serviceRoleKey: required("SUPABASE_SERVICE_ROLE_KEY"),
  },
  evm: {
    rpcUrl: required("RPC_URL"),
    chainId: parseInt(optional("CHAIN_ID", "31612"), 10),
    tokenContract: required("TOKEN_CONTRACT"),
    tokenDecimals: parseInt(optional("TOKEN_DECIMALS", "18"), 10),
    /** Legacy (v1) treasury hot key. Optional: custody v2 never signs with it. */
    treasuryPrivateKey: optional("TREASURY_PRIVATE_KEY", "").trim(),
    sweepGasSponsorPrivateKey: optional("SWEEP_GAS_SPONSOR_PRIVATE_KEY", ""),
    protocolGasReserveMinSats: parseFloat(optional("PROTOCOL_GAS_RESERVE_MIN_SATS", "1000")),
    explorerUrl: optional("EXPLORER_URL", "https://explorer.mezo.org"),
    skipWithdrawalMin: process.env.SKIP_WITHDRAWAL_MIN === "1" || process.env.SKIP_WITHDRAWAL_MIN === "true",
    tokens: {
      MUSD: {
        contractAddress: optional("MUSD_TOKEN_CONTRACT", "0xdD468A1DDc392dcdbEf6db6e34E89AA338F9F186"),
        decimals: parseInt(optional("MUSD_TOKEN_DECIMALS", "18"), 10),
      },
      MEZO: {
        contractAddress: optional("MEZO_TOKEN_CONTRACT", "0x7B7c000000000000000000000000000000000001"),
        decimals: parseInt(optional("MEZO_TOKEN_DECIMALS", "18"), 10),
      },
      MUSDC: {
        contractAddress: optional("MUSDC_TOKEN_CONTRACT", "0x04671C72Aab5AC02A03c1098314b1BB6B560c197"),
        decimals: parseInt(optional("MUSDC_TOKEN_DECIMALS", "6"), 10),
      },
    },
  },
  web: {
    mezoDefaultNetwork: optional(
      "MEZO_DEFAULT_NETWORK",
      optional("MEZO_NETWORK", optional("CHAIN_ID", "31612") === "31611" ? "testnet" : "mainnet")
    ),
    mainnetRpcUrl: optional("MEZO_MAINNET_RPC_URL", optional("RPC_URL", "https://rpc-http.mezo.boar.network")),
    testnetRpcUrl: optional("MEZO_TESTNET_RPC_URL", "https://rpc.test.mezo.org"),
    escrowContractAddress: optional("ESCROW_CONTRACT_ADDRESS", ""),
    escrowMainnetContractAddress: optional("ESCROW_MAINNET_CONTRACT_ADDRESS", ""),
    escrowTestnetContractAddress: optional("ESCROW_TESTNET_CONTRACT_ADDRESS", ""),
    escrowSettlerPrivateKey: optional("ESCROW_SETTLER_PRIVATE_KEY", ""),
    escrowTreasuryAddress: optional("ESCROW_TREASURY_ADDRESS", ""),
    escrowPlatformFeeBps: parseInt(optional("ESCROW_PLATFORM_FEE_BPS", "1000"), 10),
    walletConnectProjectId: optional("WALLETCONNECT_PROJECT_ID", ""),
    /** Read through hmacSecret(): never falls back to a wallet key. */
    sessionSecret: optional("WEB_SESSION_SECRET", ""),
    joinWindowSeconds: parseInt(optional("WEB_JOIN_WINDOW_SECONDS", "900"), 10),
    playWindowSeconds: parseInt(optional("WEB_PLAY_WINDOW_SECONDS", "180"), 10),
    settlementGraceSeconds: parseInt(optional("WEB_SETTLEMENT_GRACE_SECONDS", "30"), 10),
  },
  /**
   * Custody v2 (deploy/CUSTODY.md). Deposits go to keyless CREATE2 forwarders
   * that can only sweep to the vault, or straight into HotPayout when
   * DEPOSITS_TO_HOT_PAYOUT=true; withdrawals are paid from the capped HotPayout
   * by the operator key. src/custody/policy.ts decides the mode.
   */
  custody: {
    vaultAddress: optional("VAULT_ADDRESS", "").trim(),
    depositFactoryAddress: optional("DEPOSIT_FACTORY_ADDRESS", "").trim(),
    forwarderImplementation: optional("DEPOSIT_FORWARDER_IMPLEMENTATION", "").trim(),
    /** First block the Swept and Paid log scanners read (the factory deploy block). */
    depositFactoryStartBlock: optional("DEPOSIT_FACTORY_START_BLOCK", "").trim(),
    hotPayoutAddress: optional("HOT_PAYOUT_ADDRESS", "").trim(),
    /** true: the factory was deployed with HotPayout as its vault, so deposits refill payouts. */
    depositsToHotPayout: optional("DEPOSITS_TO_HOT_PAYOUT", "").trim(),
    payoutOperatorPrivateKey: optional("PAYOUT_OPERATOR_PRIVATE_KEY", "").trim(),
    /** Optional: lets the watchdog pause HotPayout on an anomaly. */
    payoutGuardianPrivateKey: optional("PAYOUT_GUARDIAN_PRIVATE_KEY", "").trim(),
    sweepGasPrivateKey: optional("SWEEP_GAS_PRIVATE_KEY", "").trim(),
    depositConfirmations: parseInt(optional("DEPOSIT_CONFIRMATIONS", "2"), 10),
    /** Native forwarder balance (sats) at which a non-admin deposit is swept. */
    minNativeDepositSats: parseFloat(optional("DEPOSIT_V2_MIN_NATIVE_SATS", "1000")),
    watchdogMs: parseInt(optional("CUSTODY_WATCHDOG_MS", "60000"), 10),
    /** Operator / sweep-gas native balance (sats) below which admins are alerted. */
    lowGasSats: parseFloat(optional("CUSTODY_LOW_GAS_SATS", "1000")),
    /** Block span of one eth_getLogs request (at most 10,000). */
    logChunkBlocks: Math.min(MAX_LOG_RANGE_BLOCKS, optionalNumber("CUSTODY_LOG_CHUNK_BLOCKS", 2000)),
    /** Every N scanner passes, re-read the last CUSTODY_DEEP_RESCAN_BLOCKS blocks (idempotent, at most 10,000). */
    deepRescanPasses: optionalNumber("CUSTODY_DEEP_RESCAN_PASSES", 60),
    deepRescanBlocks: Math.min(MAX_LOG_RANGE_BLOCKS, optionalNumber("CUSTODY_DEEP_RESCAN_BLOCKS", 5000)),
  },
  depositWebUrl: optional("DEPOSIT_WEB_URL", "https://deposit.mallard.sh/sbot"),
  withdrawals: {
    /** Default false while MezoSBOT account upgrades are in progress. */
    enabled: optionalBool("WITHDRAWALS_ENABLED", false),
    eta: optional("WITHDRAWALS_ETA", "soon"),
    /** Per-user rolling 24h cap on SATS withdrawals (0 = no cap). HotPayout caps apply on top. */
    userDailyMaxSats: optionalNumber("WITHDRAWAL_USER_DAILY_MAX_SATS", 100_000),
    /**
     * Allow SATS withdrawals while total backing is below liabilities. Each
     * payout is still simulated against HotPayout's float and caps first.
     */
    allowUnderbacked: optionalBool("WITHDRAWALS_ALLOW_UNDERBACKED", false),
  },
  /**
   * Public base URL of this bot's HTTP server (no trailing slash).
   * Used to build the Slice Arcade browser-play links posted in Discord.
   * Falls back to local dev address if unset.
   */
  publicBaseUrl: publicBaseUrl(),
  /** Read through hmacSecret(): never falls back to a wallet key. */
  arcadeTokenSecret: process.env.ARCADE_TOKEN_SECRET ?? "",
  depositAdminOnly: optionalBool("DEPOSIT_ADMIN_ONLY", true),
  deposits: {
    allowedRoleIds: optional(
      "DEPOSIT_ALLOWED_ROLE_IDS",
      "1234604312689381488,1234604340208205896,1227314810853523526",
    ).split(",").map((s) => s.trim()).filter(Boolean),
    pollMs: parseInt(optional("DEPOSIT_POLL_MS", "60000"), 10),
    addressRefreshMs: parseInt(optional("DEPOSIT_ADDRESS_REFRESH_MS", "900000"), 10),
    balanceConcurrency: parseInt(optional("DEPOSIT_BALANCE_CONCURRENCY", "8"), 10),
    balanceBatchSize: parseInt(optional("DEPOSIT_BALANCE_BATCH_SIZE", "25"), 10),
    rpcRequestsPerSecond: parseInt(optional("DEPOSIT_RPC_REQUESTS_PER_SECOND", "8"), 10),
    initialPollDelayMs: parseInt(optional("DEPOSIT_INITIAL_POLL_DELAY_MS", "15000"), 10),
    erc20SweepDelayMs: parseInt(optional("ERC20_SWEEP_DELAY_MS", "300000"), 10),
    minimums: {
      MUSD: optional("MUSD_MIN_DEPOSIT", "0.10"),
      MEZO: optional("MEZO_MIN_DEPOSIT", "1.00"),
      MUSDC: optional("MUSDC_MIN_DEPOSIT", "0.10"),
    },
  },
  imgnai: {
    baseUrl: optional("IMGNAI_BASE_URL", "https://kat.imgnai.com").replace(/\/+$/, ""),
    x402TargetMusd: optional("IMGNAI_X402_TARGET_MUSD", "1.00"),
    /** Dedicated x402 payer wallet holding a small MUSD float. Falls back to the treasury key (top-ups refused while it is compromised). */
    payerPrivateKey: optional("IMGNAI_PAYER_PRIVATE_KEY", "").trim(),
    /** Largest single x402 top-up, in MUSD. */
    x402MaxTopupMusd: optional("IMGNAI_X402_MAX_TOPUP_MUSD", "5"),
    /** Most MUSD the payer may top up per rolling 24h. */
    x402DailyMaxMusd: optional("IMGNAI_X402_DAILY_MAX_MUSD", "20"),
    /** Optional: the only address an x402 top-up may pay. Unset pins to the last completed top-up's payTo. */
    x402PayTo: optional("IMGNAI_X402_PAY_TO", "").trim(),
    modelCacheMs: parseInt(optional("IMGNAI_MODEL_CACHE_MS", "300000"), 10),
    imageTimeoutMs: parseInt(optional("IMGNAI_IMAGE_TIMEOUT_MS", "600000"), 10),
    promptMaxLength: parseInt(optional("IMGNAI_PROMPT_MAX_LENGTH", "2000"), 10),
  },
  walletVerification: {
    challengeSats: parseFloat(optional("WALLET_VERIFY_CHALLENGE_SATS", "10")),
    challengeHours: parseInt(optional("WALLET_VERIFY_CHALLENGE_HOURS", "24"), 10),
    scanBlocks: parseInt(optional("WALLET_VERIFY_SCAN_BLOCKS", "300"), 10),
  },
  gameboy: {
    enabled: optionalBool("POKEMON_ENABLED", true),
    textInputEnabled: optionalBool("POKEMON_TEXT_INPUT_ENABLED", false),
    /** Text channel where users type button names to play */
    gameChannelId: optional("GB_CHANNEL_ID", ""),
    romPath: optional("ROM_PATH", ""),
    /** Minimum sats to bid per input */
    minBid: parseFloat(optional("GB_MIN_BID", "0.001")),
    /** Democracy round duration in ms — votes collected, button with highest total sats wins */
    roundMs: parseInt(optional("GB_ROUND_MS", "500"), 10),
    /** Full snapshot auto-save interval in ms */
    snapshotIntervalMs: parseInt(optional("GB_SNAPSHOT_INTERVAL_MS", "300000"), 10),
  },
  quests: {
    /** Delete duplicate target-link posts in quest channels for N minutes after a claim (0 = off). */
    linkDuplicateDeleteMinutes: parseInt(optional("QUEST_LINK_DUPLICATE_DELETE_MINUTES", "5"), 10),
  },
  /** Taskify (taskifybounties.com) quest board: posts in a channel, `/taskify`. See src/taskify.ts. */
  taskify: {
    /** Turns the channel posts off; `/taskify list` keeps working. */
    enabled: optionalBool("TASKIFY_ENABLED", true),
    /** Channel the task posts go in. Empty = no posts. */
    channelId: optional("TASKIFY_CHANNEL_ID", "1275113826747944992").trim(),
    apiUrl: optional("TASKIFY_API_URL", "https://www.taskifybounties.com/api/public/v1/tasks").trim(),
    /** Taskify caches responses for about a minute; polling faster gains nothing. */
    pollMs: Math.max(60_000, optionalNumber("TASKIFY_POLL_MS", 120_000)),
    /** Role pinged for new community tasks. Empty = the role named `roleName`, created on first subscribe. */
    roleId: optional("TASKIFY_ROLE_ID", "").trim(),
    roleName: optional("TASKIFY_ROLE_NAME", "Taskify Pings").trim() || "Taskify Pings",
  },
  satscape: {
    /** Discord IDs allowed to toggle SatScape god/admin mode (CSV). Distinct from ADMIN_IDS. */
    adminIds: (process.env.SATSCAPE_ADMIN_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  },
  ledger: {
    guildId: optional("LEDGER_GUILD_ID", ""),
    channelId: optional("LEDGER_CHANNEL_ID", ""),
  },
  /**
   * Hybrid /swap: internal inventory when possible, Mezo Pools on-chain otherwise.
   * Gas for on-chain legs is reserved from the user's SATS balance.
   */
  swap: {
    /** Default false until migration is applied and ops are ready. */
    enabled: optionalBool("SWAP_ENABLED", false),
    routerAddress: optional("MEZO_POOLS_ROUTER", "0x16A76d3cd3C1e3CE843C6680d6B37E9116b5C706"),
    poolFactory: optional("MEZO_POOLS_FACTORY", "0x83FE469C636C4081b87bA5b3Ae9991c6Ed104248"),
    clRouterAddress: optional("MEZO_CL_ROUTER", "0x37cDd11919ec3860eaD9efB8673d7476E5326225"),
    clFactory: optional("MEZO_CL_FACTORY", "0xBB24AF5c6fB88F1d191FA76055e30BF881BeEb79"),
    /** Quote validity window (ms). */
    quoteTtlMs: parseInt(optional("SWAP_QUOTE_TTL_MS", "45000"), 10),
    /** Max slippage bps the user may request (hard cap). */
    maxSlippageBps: parseInt(optional("SWAP_MAX_SLIPPAGE_BPS", "500"), 10),
    /** Default slippage when user omits it (bps). */
    defaultSlippageBps: parseInt(optional("SWAP_DEFAULT_SLIPPAGE_BPS", "100"), 10),
    /** Internal fills use at most this fraction of free inventory. */
    maxInternalFraction: parseFloat(optional("SWAP_MAX_INTERNAL_FRACTION", "0.5")),
    /** Absolute cap on a single internal fill (token units of the *output*). */
    maxInternalOutSats: parseFloat(optional("SWAP_MAX_INTERNAL_OUT_SATS", "5000000")),
    maxInternalOutMusd: parseFloat(optional("SWAP_MAX_INTERNAL_OUT_MUSD", "500")),
    maxInternalOutMusdc: parseFloat(optional("SWAP_MAX_INTERNAL_OUT_MUSDC", "500")),
    maxInternalOutMezo: parseFloat(optional("SWAP_MAX_INTERNAL_OUT_MEZO", "0")),
    /** Haircut on internal mid quotes so inventory is not arbed (bps). */
    internalHaircutBps: parseInt(optional("SWAP_INTERNAL_HAIRCUT_BPS", "10"), 10),
    maxSwapsPerDay: parseInt(optional("SWAP_MAX_PER_DAY", "25"), 10),
    maxVolumeSatsPerDay: parseFloat(optional("SWAP_MAX_VOLUME_SATS_PER_DAY", "50000000")),
    minFromSats: parseFloat(optional("SWAP_MIN_FROM_SATS", "100")),
    minFromMusd: parseFloat(optional("SWAP_MIN_FROM_MUSD", "0.10")),
    minFromMusdc: parseFloat(optional("SWAP_MIN_FROM_MUSDC", "0.10")),
    minFromMezo: parseFloat(optional("SWAP_MIN_FROM_MEZO", "1")),
    /** Background rebalance when free inventory of a token drops below this. */
    rebalanceMinFreeSats: parseFloat(optional("SWAP_REBALANCE_MIN_FREE_SATS", "250000")),
    rebalanceMinFreeMusd: parseFloat(optional("SWAP_REBALANCE_MIN_FREE_MUSD", "50")),
    rebalanceMinFreeMusdc: parseFloat(optional("SWAP_REBALANCE_MIN_FREE_MUSDC", "50")),
    rebalanceMinFreeMezo: parseFloat(optional("SWAP_REBALANCE_MIN_FREE_MEZO", "1000")),
    rebalanceIntervalMs: parseInt(optional("SWAP_REBALANCE_INTERVAL_MS", "300000"), 10),
    rebalanceEnabled: optionalBool("SWAP_REBALANCE_ENABLED", true),
  },
  streaming: {
    port: parseInt(optional("STREAM_PORT", optional("PORT", "8787")), 10),
    targetFps: parseInt(optional("STREAM_TARGET_FPS", "30"), 10),
    minFps: parseInt(optional("STREAM_MIN_FPS", "20"), 10),
    maxFps: parseInt(optional("STREAM_MAX_FPS", "60"), 10),
    viewerScale: parseInt(optional("STREAM_VIEWER_SCALE", "4"), 10),
    autoTune: process.env.STREAM_AUTO_TUNE !== "0" && process.env.STREAM_AUTO_TUNE !== "false",
    stunServers: (process.env.STUN_SERVERS ?? "stun:stun.l.google.com:19302")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  },
};

/**
 * 1 BTC = 100,000,000 sats.
 * With 18-decimal BTC on EVM: 1 sat = 10^10 wei.
 * Preserves sub-sat precision (e.g. 0.5 sats, 0.0001 sats).
 */
export function tokenUnitsToSats(units: bigint): number {
  const decimals = BigInt(config.evm.tokenDecimals);
  if (decimals >= 8n) {
    const divisor = 10n ** (decimals - 8n); // 10^10 for 18 decimals
    const wholeSats = units / divisor;
    const remainder = units % divisor;
    return Number(wholeSats) + Number(remainder) / Number(divisor);
  }
  return Number(units * 10n ** (8n - decimals));
}

/**
 * Sats (number, supports floats like 0.5) to token units (bigint) for EVM transfers.
 * Uses string-based conversion to avoid floating-point drift at high precision.
 * With 18-decimal BTC: 1 sat = 10^10 wei.
 */
export function satsToTokenUnits(sats: number): bigint {
  if (sats <= 0) return 0n;
  // Convert to a fixed-point string with 10 decimal places (SATS_PRECISION)
  const satsFixed = sats.toFixed(10); // e.g. "0.5000000000"
  const [intStr, fracStr] = satsFixed.split(".");
  // Combine into a single scaled integer: sats * 10^10
  const scaledSats = BigInt(intStr + fracStr);
  // wei = sats * 10^(decimals - 8)
  // scaledSats = sats * 10^10
  // So: wei = scaledSats * 10^(decimals - 8 - 10) = scaledSats * 10^(decimals - 18)
  const exp = BigInt(config.evm.tokenDecimals) - 18n;
  if (exp >= 0n) return scaledSats * 10n ** exp;
  return scaledSats / 10n ** (-exp);
}
