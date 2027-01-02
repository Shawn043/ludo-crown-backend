/**
 * Ludo Crown - Cloudflare Worker + D1 Backend
 *
 * Zero-dependency ES Module Worker migrating all existing Firebase Auth, Firestore,
 * and Cloud Functions operations without altering game rules or admin capabilities.
 *
 * Bindings expected in wrangler.toml / Cloudflare Dashboard:
 * - DB (D1 Database binding)
 * - JWT_SECRET (Secret: >= 32 random chars for HS256 session JWTs)
 * - GOOGLE_CLIENT_ID (Var/Secret: comma-separated Web/Android Google OAuth Client IDs)
 * - FIREBASE_PROJECT_ID (Var: default "gen-lang-client-0983345246")
 * - ADMIN_BOOTSTRAP_EMAIL (Var: default "mdm683535@gmail.com")
 * - ALLOW_ORIGINS (Var: comma-separated allowed Web Admin Panel origins, e.g. "https://admin.ludohero.fun"; ALLOWED_ORIGINS also supported as fallback)
 * - REQUIRE_ADMOB_SSV (Var: "true" | "false", defaults to "false" unless SSV callback URL is live)
 */

const DEFAULT_BOOTSTRAP_ADMIN = "mdm683535@gmail.com";
const DEFAULT_FIREBASE_PROJECT_ID = "gen-lang-client-0983345246";
const DEFAULT_FIREBASE_DATABASE_ID = "ai-studio-android-ludocrow-fd4f5d49-9414-4dc9-bf16-411739dc5c0c";
const FIRESTORE_OAUTH_SCOPE = "https://www.googleapis.com/auth/datastore";
const firestoreTokenCache = new Map();
const MAX_COINS = 10_000_000_000;
const MAX_GEMS = 10_000_000;
const MAX_ADMIN_COIN_DELTA = 1_000_000;
const MAX_ADMIN_GEM_DELTA = 100_000;

// Single canonical Level & XP constants matching Android ProfileComponents.kt
const XP_PER_WIN = 40;
const XP_PER_GAME = 15;
const XP_PER_LEVEL = 180;

const MAX_ENTRY_FEE_LIMIT = 100_000;

const EXACT_ENTRY_FEE_REWARDS = Object.freeze({
  500: Object.freeze({ winnerReward: 950, platformFee: 50 }),
  1_000: Object.freeze({ winnerReward: 1_900, platformFee: 100 }),
  5_000: Object.freeze({ winnerReward: 9_500, platformFee: 500 }),
  10_000: Object.freeze({ winnerReward: 19_000, platformFee: 1_000 }),
  50_000: Object.freeze({ winnerReward: 95_000, platformFee: 5_000 }),
  100_000: Object.freeze({ winnerReward: 190_000, platformFee: 10_000 }),
});

// 4-player zero-fee rank rewards (1st=70%, 2nd=15%, 3rd=10%, 4th=5% of 4*entryFee)
const EXACT_4P_RANK_REWARDS = Object.freeze({
  500: Object.freeze([1_400, 300, 200, 100]),
  1_000: Object.freeze([2_800, 600, 400, 200]),
  5_000: Object.freeze([14_000, 3_000, 2_000, 1_000]),
  10_000: Object.freeze([28_000, 6_000, 4_000, 2_000]),
  50_000: Object.freeze([140_000, 30_000, 20_000, 10_000]),
  100_000: Object.freeze([280_000, 60_000, 40_000, 20_000]),
});

const ALLOWED_ENTRY_FEES_SET = new Set([500, 1_000, 5_000, 10_000, 50_000, 100_000]);

function normalize4PShares(raw) {
  const arr = Array.isArray(raw) ? raw.map((v) => Number(v || 0)) : [];
  const isLegacy =
    (arr.length === 4 && arr[0] === 60 && arr[1] === 30 && arr[2] === 10 && arr[3] === 0) ||
    (arr.length === 4 && arr[0] === 55 && arr[1] === 30 && arr[2] === 15 && arr[3] === 0);
  if (arr.length === 4 && !isLegacy && arr.reduce((a, b) => a + b, 0) === 100) {
    return arr;
  }
  return [70, 15, 10, 5];
}

// Authoritative 6 Entry Fee Tiers: first 4 always unlocked; 2 locked at Levels 5 and 8
const DEFAULT_ENTRY_FEE_TIERS = Object.freeze([
  { tierId: "tier_lvl_1", requiredLevel: 1, entryFee: 500, winnerReward: 950, platformFee: 50, platformFeePercent: 5, winnerRewardPercent: 95, enabled: 1, sortOrder: 1 },
  { tierId: "tier_lvl_2", requiredLevel: 1, entryFee: 1_000, winnerReward: 1_900, platformFee: 100, platformFeePercent: 5, winnerRewardPercent: 95, enabled: 1, sortOrder: 2 },
  { tierId: "tier_lvl_3", requiredLevel: 1, entryFee: 5_000, winnerReward: 9_500, platformFee: 500, platformFeePercent: 5, winnerRewardPercent: 95, enabled: 1, sortOrder: 3 },
  { tierId: "tier_lvl_4", requiredLevel: 1, entryFee: 10_000, winnerReward: 19_000, platformFee: 1_000, platformFeePercent: 5, winnerRewardPercent: 95, enabled: 1, sortOrder: 4 },
  { tierId: "tier_lvl_5", requiredLevel: 5, entryFee: 50_000, winnerReward: 95_000, platformFee: 5_000, platformFeePercent: 5, winnerRewardPercent: 95, enabled: 1, sortOrder: 5 },
  { tierId: "tier_lvl_6", requiredLevel: 8, entryFee: 100_000, winnerReward: 190_000, platformFee: 10_000, platformFeePercent: 5, winnerRewardPercent: 95, enabled: 1, sortOrder: 6 },
]);

function computePlayerLevelProgress(userRow) {
  const wins = Math.max(0, Math.trunc(Number(userRow?.wins || 0)));
  const losses = Math.max(0, Math.trunc(Number(userRow?.losses || 0)));
  const gamesPlayed = Math.max(0, Math.trunc(Number(userRow?.games_played || 0)));
  const totalPlayed = Math.max(gamesPlayed, wins + losses);
  const totalXp = wins * XP_PER_WIN + totalPlayed * XP_PER_GAME;
  const level = 1 + Math.floor(totalXp / XP_PER_LEVEL);
  const xpInLevel = totalXp % XP_PER_LEVEL;
  return {
    level,
    totalXp,
    xpInLevel,
    xpForNextLevel: XP_PER_LEVEL,
    progressFraction: Math.min(1, Math.max(0, xpInLevel / XP_PER_LEVEL)),
  };
}

function serializeEntryFeeTier(row, playerLevel = null, playerCoins = null) {
  if (!row) return null;
  const entryFee = Number(row.entry_fee ?? row.entryFee ?? 0);
  const platformFeePercent = Number(row.platform_fee_percent ?? row.platformFeePercent ?? 5);
  const winnerRewardPercent = Number(row.winner_reward_percent ?? row.winnerRewardPercent ?? (100 - platformFeePercent));
  const totalPot2P = entryFee * 2;
  const exactSpec = EXACT_ENTRY_FEE_REWARDS[entryFee] || null;
  const platformFee = exactSpec
    ? exactSpec.platformFee
    : Number(row.platform_fee ?? row.platformFee ?? Math.floor((totalPot2P * platformFeePercent) / 100));
  const winnerReward = exactSpec
    ? exactSpec.winnerReward
    : Number(row.winner_reward ?? row.winnerReward ?? (totalPot2P - platformFee));
  const requiredLevel = Number(row.required_level ?? row.requiredLevel ?? 1);
  const enabled = Number(row.enabled ?? 1) === 1;
  const exact4P = EXACT_4P_RANK_REWARDS[entryFee] || null;
  const rankRewards4P = exact4P
    ? [...exact4P]
    : [70, 15, 10, 5].map((pct) => Math.floor((entryFee * 4 * pct) / 100));
  const out = {
    tierId: row.tier_id ?? row.tierId,
    requiredLevel,
    entryFee,
    winnerReward,
    platformFee,
    platformFeePercent,
    winnerRewardPercent,
    totalPot2P,
    rankRewards4P,
    enabled,
    sortOrder: Number(row.sort_order ?? row.sortOrder ?? 0),
    updatedBy: row.updated_by ?? row.updatedBy ?? "system",
    updatedAt: Number(row.updated_at ?? row.updatedAt ?? 0),
  };
  if (playerLevel !== null) {
    out.unlocked = enabled && playerLevel >= requiredLevel;
  }
  if (playerCoins !== null) {
    out.affordable = playerCoins >= entryFee;
  }
  return out;
}

const entryFeeSchemaReadyByDb = new WeakSet();

async function ensureEntryFeeSchema(db) {
  if (!db || entryFeeSchemaReadyByDb.has(db)) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS entry_fee_tiers (
        tier_id TEXT PRIMARY KEY,
        required_level INTEGER NOT NULL CHECK (required_level >= 1 AND required_level <= 100),
        entry_fee INTEGER NOT NULL UNIQUE CHECK (entry_fee > 0 AND entry_fee <= 1000000000),
        winner_reward INTEGER NOT NULL CHECK (winner_reward >= 0),
        platform_fee INTEGER NOT NULL CHECK (platform_fee >= 0),
        platform_fee_percent INTEGER NOT NULL DEFAULT 5 CHECK (platform_fee_percent >= 0 AND platform_fee_percent <= 50),
        winner_reward_percent INTEGER NOT NULL DEFAULT 95 CHECK (winner_reward_percent >= 50 AND winner_reward_percent <= 100),
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        sort_order INTEGER NOT NULL DEFAULT 0,
        updated_by TEXT NOT NULL DEFAULT 'system',
        updated_at INTEGER NOT NULL DEFAULT 0
      )`
    )
    .run();
  await db
    .prepare(
      "DELETE FROM entry_fee_tiers WHERE tier_id IN ('tier_lvl_7', 'tier_lvl_8', 'tier_lvl_9') OR entry_fee > ?"
    )
    .bind(MAX_ENTRY_FEE_LIMIT)
    .run();
  for (const t of DEFAULT_ENTRY_FEE_TIERS) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO entry_fee_tiers (
          tier_id, required_level, entry_fee, winner_reward, platform_fee,
          platform_fee_percent, winner_reward_percent, enabled, sort_order, updated_by, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'system', 0)`
      )
      .bind(
        t.tierId,
        t.requiredLevel,
        t.entryFee,
        t.winnerReward,
        t.platformFee,
        t.platformFeePercent,
        t.winnerRewardPercent,
        t.enabled,
        t.sortOrder
      )
      .run();
  }
  try {
    await db
      .prepare(
        "UPDATE game_settings SET rank_shares_4p_json = '[70,15,10,5]' WHERE rank_shares_4p_json IN ('[60,30,10,0]', '[55,30,15,0]')"
      )
      .run();
  } catch {
    // Ignore if game_settings table does not exist in isolated unit test mocks
  }
  try {
    const info = await db.prepare("PRAGMA table_info(rooms)").all();
    const cols = new Set((info.results || []).map((c) => c.name));
    if (!cols.has("tier_id")) {
      await db.prepare("ALTER TABLE rooms ADD COLUMN tier_id TEXT NOT NULL DEFAULT ''").run();
    }
    if (!cols.has("required_level")) {
      await db.prepare("ALTER TABLE rooms ADD COLUMN required_level INTEGER NOT NULL DEFAULT 1").run();
    }
    if (!cols.has("platform_fee_amount")) {
      await db.prepare("ALTER TABLE rooms ADD COLUMN platform_fee_amount INTEGER NOT NULL DEFAULT 0").run();
    }
  } catch {
    // Ignore if legacy test mock or column already exists
  }
  entryFeeSchemaReadyByDb.add(db);
}

async function getEntryFeeTiers(db, { includeDisabled = false } = {}) {
  await ensureEntryFeeSchema(db);
  const sql = includeDisabled
    ? "SELECT * FROM entry_fee_tiers ORDER BY sort_order ASC, required_level ASC, entry_fee ASC"
    : "SELECT * FROM entry_fee_tiers WHERE enabled = 1 ORDER BY sort_order ASC, required_level ASC, entry_fee ASC";
  const res = await db.prepare(sql).all();
  return res.results || [];
}

async function resolveValidatedEntryFeeTier(db, { tierId = "", entryFee = null, requireEnabled = true } = {}) {
  await ensureEntryFeeSchema(db);
  const cleanTierId = String(tierId || "").trim();
  let row = null;
  if (cleanTierId) {
    row = await db.prepare("SELECT * FROM entry_fee_tiers WHERE tier_id = ?").bind(cleanTierId).first();
  } else if (entryFee !== null && entryFee !== undefined) {
    const numFee = Number(entryFee);
    if (!Number.isInteger(numFee) || numFee <= 0) {
      throw new HttpError(400, "Custom or invalid Entry Fee is not allowed. Select a predefined tier.", "INVALID_ENTRY_FEE");
    }
    row = await db.prepare("SELECT * FROM entry_fee_tiers WHERE entry_fee = ?").bind(numFee).first();
  }
  if (!row) {
    throw new HttpError(400, "Entry Fee does not match any predefined system tier.", "INVALID_ENTRY_FEE");
  }
  if (requireEnabled && Number(row.enabled) !== 1) {
    throw new HttpError(403, "This Entry Fee tier is currently disabled.", "TIER_DISABLED");
  }
  return row;
}

// Exact parity with ShopCatalog.kt
const IAP_CATALOG = Object.freeze({
  ludo_coins_starter_pack: { type: "COINS", amount: 1000, title: "Starter Coin Pouch" },
  ludo_coins_basic_pack: { type: "COINS", amount: 2750, title: "Basic Coin Chest" },
  ludo_coins_popular_pack: { type: "COINS", amount: 7500, title: "Popular Coin Vault" },
  ludo_coins_premium_pack: { type: "COINS", amount: 19500, title: "Royal Coin Treasury" },
  ludo_coins_mega_pack: { type: "COINS", amount: 55000, title: "Mega Emperor Pile" },
  ludo_coins_ultimate_pack: { type: "COINS", amount: 150000, title: "Ultimate Crown Hoard" },
  ludo_diamonds_starter_pack: { type: "DIAMONDS", amount: 20, title: "Starter Sapphire" },
  ludo_diamonds_basic_pack: { type: "DIAMONDS", amount: 55, title: "Royal Diamond Bag" },
  ludo_diamonds_popular_pack: { type: "DIAMONDS", amount: 150, title: "Grand Crystal Box" },
  ludo_diamonds_premium_pack: { type: "DIAMONDS", amount: 390, title: "Sovereign Gem Chest" },
  ludo_diamonds_mega_pack: { type: "DIAMONDS", amount: 1000, title: "Imperial Diamond Vault" },
  ludo_diamonds_ultimate_pack: { type: "DIAMONDS", amount: 2500, title: "Crown Immortal Reserve" },
});

// Exact parity with RewardEconomyConfig.kt & functions/index.js
const AD_REWARD_CONFIG = Object.freeze({
  FREE_COINS: { currency: "COINS", amount: 200, dailyLimit: 4, kind: "AD_COIN_REWARD", label: "Free Coins Ad" },
  FREE_DIAMONDS: { currency: "DIAMONDS", amount: 3, dailyLimit: 5, kind: "AD_DIAMOND_REWARD", label: "Free Diamonds Ad" },
  DEAL_COINS: { currency: "COINS", amount: 500, dailyLimit: 1, kind: "AD_DEAL_REWARD", label: "Free Coins First Reward" },
  DEAL_DIAMONDS: { currency: "DIAMONDS", amount: 5, dailyLimit: 1, kind: "AD_DEAL_REWARD", label: "Daily Diamond Deal Ad" },
});

// Spin wheel & season reward server-side tables (exact parity with LudoHomeDialogs.kt & SocialAndEventScreens.kt)
const SPIN_REWARD_TABLE = Object.freeze({
  spin_50: { currency: "COINS", amount: 50 },
  spin_75: { currency: "COINS", amount: 75 },
  spin_100: { currency: "COINS", amount: 100 },
  spin_125: { currency: "COINS", amount: 125 },
  spin_150: { currency: "COINS", amount: 150 },
  spin_200: { currency: "COINS", amount: 200 },
  spin_250: { currency: "COINS", amount: 250 },
  spin_300: { currency: "COINS", amount: 300 },
  spin_400: { currency: "COINS", amount: 400 },
  spin_500: { currency: "COINS", amount: 500 },
  spin_600: { currency: "COINS", amount: 600 },
  spin_gem_3: { currency: "DIAMONDS", amount: 3 },
  spin_gem_5: { currency: "DIAMONDS", amount: 5 },
  spin_jackpot_1000: { currency: "COINS", amount: 1000 },
});

const EVENT_REWARD_TABLE = Object.freeze({
  season28_tier_1: { currency: "COINS", amount: 150 },
  season28_tier_2: { currency: "COINS", amount: 350 },
  season28_tier_3: { currency: "COINS", amount: 750 },
  season28_tier_4: { currency: "COINS", amount: 400 },
  season28_tier_5: { currency: "DIAMONDS", amount: 10 },
  season28_tier_6: { currency: "COINS", amount: 750 },
  goal_roll_5: { currency: "COINS", amount: 100 },
  goal_capture_1: { currency: "COINS", amount: 200 },
  goal_finish_1: { currency: "COINS", amount: 250 },
  goal_play_1: { currency: "COINS", amount: 75 },
  goal_win_1: { currency: "COINS", amount: 150 },
  goal_win_3: { currency: "DIAMONDS", amount: 4 },
  goal_online_1: { currency: "COINS", amount: 200 },
});

const CLOUD_BOARD_THEMES = Object.freeze(["CLASSIC", "ROYAL_EMERALD", "MIDNIGHT_GOLD", "CANDY_POP"]);
const CLOUD_TOKEN_STYLES = Object.freeze(["CLASSIC_PIN", "THUNDER_HAMMER", "NINJA_CREST", "CYBER_GUARDIAN"]);
const CLOUD_PLAYER_COLORS = Object.freeze(["RED", "GREEN", "YELLOW", "BLUE"]);
const CLOUD_FREE_AVATARS = Object.freeze([
  "crown_gold",
  "lion_king",
  "knight_blue",
  "dragon_red",
  "hero_prince",
  "hero_princess",
  "hero_ninja",
  "hero_astronaut",
  "hero_girl",
  "hero_mage",
  "phoenix_gold",
  "wizard_violet",
]);

const DEFAULT_AVATAR_CATALOG = Object.freeze([
  { id: "crown_gold", label: "Royal Crown", category: "CLASSIC", sort: 1 },
  { id: "lion_king", label: "Sovereign Lion", category: "CLASSIC", sort: 2 },
  { id: "knight_blue", label: "Azure Knight", category: "CLASSIC", sort: 3 },
  { id: "dragon_red", label: "Crimson Dragon", category: "CLASSIC", sort: 4 },
  { id: "hero_prince", label: "Royal Prince", category: "HERO", sort: 5 },
  { id: "hero_princess", label: "Royal Queen", category: "FEMALE", sort: 6 },
  { id: "hero_ninja", label: "Shadow Ninja", category: "HERO", sort: 7 },
  { id: "hero_astronaut", label: "Star Pilot", category: "HERO", sort: 8 },
  { id: "hero_girl", label: "Lucky Star", category: "FEMALE", sort: 9 },
  { id: "hero_mage", label: "Mystic Mage", category: "FEMALE", sort: 10 },
  { id: "phoenix_gold", label: "Solar Phoenix", category: "CLASSIC", sort: 11 },
  { id: "wizard_violet", label: "Arcane Sage", category: "HERO", sort: 12 },
]);

const DEFAULT_BOARD_CATALOG = Object.freeze([
  { id: "CLASSIC", title: "Classic Royal", subtitle: "Crisp Ludo King white track & bright yards", sort: 1 },
  { id: "ROYAL_EMERALD", title: "Nature Garden", subtitle: "Fresh mint track & botanical emerald frame", sort: 2 },
  { id: "MIDNIGHT_GOLD", title: "Egyptian Gold", subtitle: "Warm sandstone track & pharaoh gold border", sort: 3 },
  { id: "CANDY_POP", title: "Candy Pop", subtitle: "Soft pastel cream track & vivid arcade contrast", sort: 4 },
]);

const cloudSaveSchemaReadyByDb = new WeakSet();

async function ensureCloudSaveSchema(db) {
  if (!db || cloudSaveSchemaReadyByDb.has(db)) return;
  await db.batch([
    db.prepare(
      `CREATE TABLE IF NOT EXISTS avatar_catalog (
        avatar_id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'CLASSIC',
        currency TEXT NOT NULL DEFAULT 'FREE' CHECK (currency IN ('FREE', 'COINS', 'DIAMONDS')),
        price INTEGER NOT NULL DEFAULT 0 CHECK (price >= 0),
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        default_unlocked INTEGER NOT NULL DEFAULT 1 CHECK (default_unlocked IN (0, 1)),
        sort_order INTEGER NOT NULL DEFAULT 0
      )`
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS user_avatar_inventory (
        user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
        avatar_id TEXT NOT NULL,
        currency_spent TEXT NOT NULL DEFAULT 'FREE' CHECK (currency_spent IN ('FREE', 'COINS', 'DIAMONDS')),
        amount_spent INTEGER NOT NULL DEFAULT 0 CHECK (amount_spent >= 0),
        acquired_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, avatar_id)
      )`
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS board_catalog (
        board_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        subtitle TEXT NOT NULL DEFAULT '',
        currency TEXT NOT NULL DEFAULT 'FREE' CHECK (currency IN ('FREE', 'COINS', 'DIAMONDS')),
        price INTEGER NOT NULL DEFAULT 0 CHECK (price >= 0),
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        default_unlocked INTEGER NOT NULL DEFAULT 1 CHECK (default_unlocked IN (0, 1)),
        sort_order INTEGER NOT NULL DEFAULT 0
      )`
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS user_board_inventory (
        user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
        board_id TEXT NOT NULL,
        currency_spent TEXT NOT NULL DEFAULT 'FREE' CHECK (currency_spent IN ('FREE', 'COINS', 'DIAMONDS')),
        amount_spent INTEGER NOT NULL DEFAULT 0 CHECK (amount_spent >= 0),
        acquired_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, board_id)
      )`
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS user_cloud_saves (
        user_id TEXT PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
        selected_board_id TEXT NOT NULL DEFAULT 'CLASSIC',
        selected_token_style TEXT NOT NULL DEFAULT 'CLASSIC_PIN',
        preferred_color TEXT NOT NULL DEFAULT 'BLUE',
        online_player_count INTEGER NOT NULL DEFAULT 4 CHECK (online_player_count >= 2 AND online_player_count <= 4),
        online_entry_fee INTEGER NOT NULL DEFAULT 500 CHECK (online_entry_fee >= 1),
        online_rule_variant TEXT NOT NULL DEFAULT 'CLASSIC',
        daily_goals_epoch_day INTEGER NOT NULL DEFAULT 0,
        rolls_today INTEGER NOT NULL DEFAULT 0 CHECK (rolls_today >= 0),
        captures_today INTEGER NOT NULL DEFAULT 0 CHECK (captures_today >= 0),
        matches_today INTEGER NOT NULL DEFAULT 0 CHECK (matches_today >= 0),
        claimed_goal_ids_json TEXT NOT NULL DEFAULT '[]',
        claimed_season_tiers_json TEXT NOT NULL DEFAULT '[]',
        friend_user_ids_json TEXT NOT NULL DEFAULT '[]',
        save_version INTEGER NOT NULL DEFAULT 1 CHECK (save_version >= 1),
        updated_at INTEGER NOT NULL DEFAULT 0
      )`
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS user_settings (
        user_id TEXT PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
        master_sound_enabled INTEGER NOT NULL DEFAULT 1 CHECK (master_sound_enabled IN (0, 1)),
        sound_enabled INTEGER NOT NULL DEFAULT 1 CHECK (sound_enabled IN (0, 1)),
        music_enabled INTEGER NOT NULL DEFAULT 1 CHECK (music_enabled IN (0, 1)),
        master_volume REAL NOT NULL DEFAULT 1.0,
        sfx_volume REAL NOT NULL DEFAULT 1.0,
        music_volume REAL NOT NULL DEFAULT 0.85,
        preferred_reward_diamond INTEGER NOT NULL DEFAULT 0 CHECK (preferred_reward_diamond IN (0, 1)),
        updated_at INTEGER NOT NULL DEFAULT 0
      )`
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS iap_purchases (
        claim_key TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
        product_id TEXT NOT NULL,
        order_id TEXT NOT NULL DEFAULT '',
        purchase_token_hash TEXT NOT NULL,
        currency_granted TEXT NOT NULL CHECK (currency_granted IN ('COINS', 'DIAMONDS')),
        amount_granted INTEGER NOT NULL CHECK (amount_granted > 0),
        created_at INTEGER NOT NULL
      )`
    ),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_iap_purchases_user ON iap_purchases(user_id, created_at DESC)`),
  ]);

  const seedStmts = [];
  for (const a of DEFAULT_AVATAR_CATALOG) {
    seedStmts.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO avatar_catalog (avatar_id, label, category, currency, price, enabled, default_unlocked, sort_order)
           VALUES (?, ?, ?, 'FREE', 0, 1, 1, ?)`
        )
        .bind(a.id, a.label, a.category, a.sort)
    );
  }
  for (const b of DEFAULT_BOARD_CATALOG) {
    seedStmts.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO board_catalog (board_id, title, subtitle, currency, price, enabled, default_unlocked, sort_order)
           VALUES (?, ?, ?, 'FREE', 0, 1, 1, ?)`
        )
        .bind(b.id, b.title, b.subtitle, b.sort)
    );
  }
  if (seedStmts.length > 0) {
    await db.batch(seedStmts);
  }
  cloudSaveSchemaReadyByDb.add(db);
}

async function ensureUserCloudSaveRows(db, userId, now = Date.now()) {
  await ensureCloudSaveSchema(db);
  await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO user_cloud_saves (user_id, daily_goals_epoch_day, updated_at)
         VALUES (?, ?, ?)`
      )
      .bind(userId, utcEpochDay(now), now),
    db
      .prepare(
        `INSERT OR IGNORE INTO user_settings (user_id, updated_at)
         VALUES (?, ?)`
      )
      .bind(userId, now),
    db
      .prepare(
        `INSERT OR IGNORE INTO dice_inventory (user_id, dice_id, currency_spent, amount_spent, acquired_at)
         VALUES (?, 'classic_white', 'FREE', 0, ?)`
      )
      .bind(userId, now),
    db
      .prepare(
        `INSERT OR IGNORE INTO user_avatar_inventory (user_id, avatar_id, currency_spent, amount_spent, acquired_at)
         VALUES (?, 'crown_gold', 'FREE', 0, ?)`
      )
      .bind(userId, now),
    db
      .prepare(
        `INSERT OR IGNORE INTO user_board_inventory (user_id, board_id, currency_spent, amount_spent, acquired_at)
         VALUES (?, 'CLASSIC', 'FREE', 0, ?)`
      )
      .bind(userId, now),
  ]);
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// ---------------------------------------------------------------------------
// CRYPTO & ENCODING HELPERS
// ---------------------------------------------------------------------------
function base64UrlEncodeBytes(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlEncodeJson(obj) {
  return base64UrlEncodeBytes(textEncoder.encode(JSON.stringify(obj)));
}

function base64UrlDecodeToBytes(input) {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((input.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function base64UrlDecodeJson(input) {
  return JSON.parse(textDecoder.decode(base64UrlDecodeToBytes(input)));
}

async function sha256Hex(input) {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(String(input)));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function timingSafeEqualBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function signJwt(payload, secret, ttlSeconds = 86400 * 7) {
  if (!secret || secret.length < 16) {
    throw new HttpError(500, "Server configuration error: JWT_SECRET is not configured");
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const header = { alg: "HS256", typ: "JWT" };
  const fullPayload = { ...payload, iat: nowSec, exp: nowSec + ttlSeconds };
  const signingInput = `${base64UrlEncodeJson(header)}.${base64UrlEncodeJson(fullPayload)}`;
  const key = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, textEncoder.encode(signingInput)));
  return `${signingInput}.${base64UrlEncodeBytes(sig)}`;
}

async function verifyJwt(token, secret) {
  if (!secret || secret.length < 16) {
    throw new HttpError(500, "Server configuration error: JWT_SECRET is not configured");
  }
  const parts = String(token || "").split(".");
  if (parts.length !== 3) throw new HttpError(401, "Invalid session token format");
  const [headerB64, payloadB64, sigB64] = parts;
  const header = base64UrlDecodeJson(headerB64);
  if (header.alg !== "HS256") throw new HttpError(401, "Unsupported session token algorithm");

  const key = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const sigBytes = base64UrlDecodeToBytes(sigB64);
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    sigBytes,
    textEncoder.encode(`${headerB64}.${payloadB64}`)
  );
  if (!valid) throw new HttpError(401, "Invalid session token signature");

  const payload = base64UrlDecodeJson(payloadB64);
  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || payload.exp <= nowSec) {
    throw new HttpError(401, "Session token expired");
  }
  return payload;
}

// Google ID Token JWKS Cache & Verifier (RS256)
let cachedGoogleJwks = { keys: [], expiresAt: 0 };
async function getGoogleJwks() {
  if (cachedGoogleJwks.keys.length > 0 && Date.now() < cachedGoogleJwks.expiresAt) {
    return cachedGoogleJwks.keys;
  }
  const resp = await fetch("https://www.googleapis.com/oauth2/v3/certs");
  if (!resp.ok) throw new HttpError(502, "Failed to fetch Google JWKS certificates");
  const data = await resp.json();
  cachedGoogleJwks = {
    keys: Array.isArray(data.keys) ? data.keys : [],
    expiresAt: Date.now() + 60 * 60 * 1000,
  };
  return cachedGoogleJwks.keys;
}

async function verifyGoogleIdToken(idToken, env) {
  const parts = String(idToken || "").split(".");
  if (parts.length !== 3) throw new HttpError(401, "Invalid Google ID token");
  const [headerB64, payloadB64, sigB64] = parts;
  const header = base64UrlDecodeJson(headerB64);
  const payload = base64UrlDecodeJson(payloadB64);

  if (header.alg !== "RS256" || !header.kid) {
    throw new HttpError(401, "Unsupported Google ID token header");
  }
  const validIss =
    payload.iss === "https://accounts.google.com" || payload.iss === "accounts.google.com";
  if (!validIss) throw new HttpError(401, "Invalid Google token issuer");

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || payload.exp <= nowSec) {
    throw new HttpError(401, "Google ID token expired");
  }
  if (!payload.sub) throw new HttpError(401, "Google token missing subject");

  const allowedAudiences = String(env.GOOGLE_CLIENT_ID || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (allowedAudiences.length === 0) {
    throw new HttpError(500, "Server configuration error: GOOGLE_CLIENT_ID is not configured");
  }
  if (!allowedAudiences.includes(String(payload.aud || ""))) {
    throw new HttpError(401, "Google ID token audience mismatch");
  }

  const keys = await getGoogleJwks();
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) throw new HttpError(401, "Unknown Google signing key");

  const cryptoKey = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    base64UrlDecodeToBytes(sigB64),
    textEncoder.encode(`${headerB64}.${payloadB64}`)
  );
  if (!ok) throw new HttpError(401, "Invalid Google ID token signature");

  return {
    uid: `g_${String(payload.sub)}`,
    googleSub: String(payload.sub),
    email: String(payload.email || "").trim().toLowerCase(),
    emailVerified: payload.email_verified === true,
    name: String(payload.name || "").trim(),
    picture: String(payload.picture || "").trim(),
  };
}

// Firebase Auth ID Token JWKS Cache & Verifier (RS256 via Google SecureToken)
let cachedFirebaseJwks = { keys: [], expiresAt: 0 };
async function getFirebaseJwks() {
  if (cachedFirebaseJwks.keys.length > 0 && Date.now() < cachedFirebaseJwks.expiresAt) {
    return cachedFirebaseJwks.keys;
  }
  const resp = await fetch("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com");
  if (!resp.ok) throw new HttpError(502, "Failed to fetch Firebase SecureToken JWKS certificates");
  const data = await resp.json();
  cachedFirebaseJwks = {
    keys: Array.isArray(data.keys) ? data.keys : [],
    expiresAt: Date.now() + 60 * 60 * 1000,
  };
  return cachedFirebaseJwks.keys;
}

async function verifyFirebaseIdToken(idToken, env) {
  const parts = String(idToken || "").split(".");
  if (parts.length !== 3) throw new HttpError(401, "Invalid Firebase ID token");
  const [headerB64, payloadB64, sigB64] = parts;
  const header = base64UrlDecodeJson(headerB64);
  const payload = base64UrlDecodeJson(payloadB64);

  if (header.alg !== "RS256" || !header.kid) {
    throw new HttpError(401, "Unsupported Firebase ID token header");
  }
  const projectId = String(env.FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_PROJECT_ID).trim();
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) {
    throw new HttpError(401, "Invalid Firebase token issuer");
  }
  if (String(payload.aud || "") !== projectId) {
    throw new HttpError(401, "Firebase ID token audience mismatch");
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || payload.exp <= nowSec) {
    throw new HttpError(401, "Firebase ID token expired");
  }
  const sub = String(payload.sub || "").trim();
  if (!sub || sub.length > 128) throw new HttpError(401, "Firebase token missing valid subject");

  const keys = await getFirebaseJwks();
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) throw new HttpError(401, "Unknown Firebase signing key");

  const cryptoKey = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    base64UrlDecodeToBytes(sigB64),
    textEncoder.encode(`${headerB64}.${payloadB64}`)
  );
  if (!ok) throw new HttpError(401, "Invalid Firebase ID token signature");

  return {
    uid: sub,
    email: String(payload.email || "").trim().toLowerCase(),
    emailVerified: payload.email_verified === true,
    name: String(payload.name || "").trim(),
    picture: String(payload.picture || "").trim(),
  };
}

// Google AdMob SSV ECDSA-SHA256 verifier
let cachedAdMobKeys = { keys: [], expiresAt: 0 };
async function getAdMobKeys() {
  if (cachedAdMobKeys.keys.length > 0 && Date.now() < cachedAdMobKeys.expiresAt) {
    return cachedAdMobKeys.keys;
  }
  const resp = await fetch("https://www.gstatic.com/admob/reward/verifier-keys.json");
  if (!resp.ok) throw new HttpError(502, "Failed to load AdMob SSV verifier keys");
  const data = await resp.json();
  cachedAdMobKeys = {
    keys: Array.isArray(data.keys) ? data.keys : [],
    expiresAt: Date.now() + 60 * 60 * 1000,
  };
  return cachedAdMobKeys.keys;
}

function derEcdsaToP1363(derBytes, componentSize = 32) {
  if (derBytes.length < 8 || derBytes[0] !== 0x30) {
    throw new Error("Invalid DER ECDSA signature");
  }
  let offset = 2;
  if (derBytes[1] & 0x80) {
    const lenBytes = derBytes[1] & 0x7f;
    offset = 2 + lenBytes;
  }
  if (derBytes[offset] !== 0x02) throw new Error("Missing R integer");
  const rLen = derBytes[offset + 1];
  const rBytes = derBytes.slice(offset + 2, offset + 2 + rLen);
  offset = offset + 2 + rLen;

  if (derBytes[offset] !== 0x02) throw new Error("Missing S integer");
  const sLen = derBytes[offset + 1];
  const sBytes = derBytes.slice(offset + 2, offset + 2 + sLen);

  const out = new Uint8Array(componentSize * 2);
  const copyTrimmed = (src, dstOffset) => {
    let start = 0;
    while (start < src.length - 1 && src[start] === 0x00) start++;
    const slice = src.slice(start);
    if (slice.length > componentSize) throw new Error("ECDSA component overflow");
    out.set(slice, dstOffset + (componentSize - slice.length));
  };
  copyTrimmed(rBytes, 0);
  copyTrimmed(sBytes, componentSize);
  return out;
}

async function verifyAdMobSsvQuery(rawQuery) {
  const sigMarker = "&signature=";
  const sigIdx = rawQuery.indexOf(sigMarker);
  if (sigIdx < 0) return false;
  const signedPayload = rawQuery.slice(0, sigIdx);
  const params = new URLSearchParams(rawQuery);
  const keyId = Number(params.get("key_id"));
  const sigB64 = params.get("signature") || "";
  if (!keyId || !sigB64) return false;

  const keys = await getAdMobKeys();
  const keyEntry = keys.find((k) => Number(k.keyId) === keyId);
  if (!keyEntry || !keyEntry.pem) return false;

  const pemBody = keyEntry.pem
    .replace(/-----BEGIN PUBLIC KEY-----/g, "")
    .replace(/-----END PUBLIC KEY-----/g, "")
    .replace(/\s+/g, "");
  const spki = Uint8Array.from(atob(pemBody), (c) => c.charCodeAt(0));
  const cryptoKey = await crypto.subtle.importKey(
    "spki",
    spki,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"]
  );
  const p1363Sig = derEcdsaToP1363(base64UrlDecodeToBytes(sigB64), 32);
  return crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    cryptoKey,
    p1363Sig,
    textEncoder.encode(signedPayload)
  );
}

// ---------------------------------------------------------------------------
// HTTP / CORS / ERROR UTILITIES
// ---------------------------------------------------------------------------
class HttpError extends Error {
  constructor(status, message, code = "", extras = null) {
    super(message);
    this.status = status;
    this.code = code || `HTTP_${status}`;
    if (extras && typeof extras === "object") {
      Object.assign(this, extras);
    }
  }
}

const DEFAULT_ALLOWED_ORIGINS = Object.freeze([
  "https://admin.ludohero.fun",
]);

const CORS_ALLOWED_METHODS = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
const CORS_ALLOWED_HEADERS =
  "Authorization, Content-Type, Accept, Origin, X-Requested-With, X-App-Version-Code";
const CORS_EXPOSED_HEADERS =
  "Content-Length, Content-Disposition, X-Apk-Sha256, X-Apk-Version-Code";

function normalizeOrigin(raw) {
  let value = String(raw || "").trim();
  if (!value) return "";
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1).trim();
  }
  // Never emit wildcard CORS on authenticated endpoints.
  if (!value || value === "*") return "";
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
    return parsed.origin.toLowerCase();
  } catch {
    return "";
  }
}

function getAllowedOrigins(env = {}) {
  const allowed = new Set(DEFAULT_ALLOWED_ORIGINS);
  const rawSources = [env?.ALLOW_ORIGINS, env?.ALLOWED_ORIGINS];
  for (const source of rawSources) {
    if (!source) continue;
    for (const part of String(source).split(/[,\s;]+/)) {
      const normalized = normalizeOrigin(part);
      if (normalized) allowed.add(normalized);
    }
  }
  return allowed;
}

function resolveAllowedOrigin(request, env = {}) {
  if (!request?.headers) return "";
  const rawOrigin = request.headers.get("Origin");
  if (!rawOrigin) return "";
  const normalized = normalizeOrigin(rawOrigin);
  if (!normalized) return "";
  const allowed = getAllowedOrigins(env);
  return allowed.has(normalized) ? normalized : "";
}

function appendVaryHeader(headers, value) {
  const existing = headers.get("Vary") || "";
  const parts = existing
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const seen = new Set(parts.map((s) => s.toLowerCase()));
  for (const token of String(value).split(",").map((s) => s.trim()).filter(Boolean)) {
    const lower = token.toLowerCase();
    if (!seen.has(lower)) {
      parts.push(token);
      seen.add(lower);
    }
  }
  if (parts.length > 0) {
    headers.set("Vary", parts.join(", "));
  }
}

function getCorsHeaders(request, env = {}, isPreflight = false) {
  const allowedOrigin = resolveAllowedOrigin(request, env);
  if (!allowedOrigin) return {};
  return {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Access-Control-Allow-Methods": CORS_ALLOWED_METHODS,
    "Access-Control-Allow-Headers": CORS_ALLOWED_HEADERS,
    "Access-Control-Expose-Headers": CORS_EXPOSED_HEADERS,
    "Access-Control-Max-Age": "86400",
    Vary: isPreflight ? "Origin, Access-Control-Request-Headers" : "Origin",
  };
}

function applyCorsHeaders(response, request, env = {}) {
  if (!(response instanceof Response)) return response;
  const isPreflight = String(request?.method || "").toUpperCase() === "OPTIONS";
  const headers = new Headers(response.headers);
  const cors = getCorsHeaders(request, env, isPreflight);
  if (Object.keys(cors).length > 0) {
    for (const [key, value] of Object.entries(cors)) {
      if (key.toLowerCase() === "vary") {
        appendVaryHeader(headers, value);
      } else {
        headers.set(key, value);
      }
    }
  } else if (request?.headers?.get("Origin")) {
    appendVaryHeader(headers, "Origin");
  }
  const body = response.status === 204 || response.status === 304 ? null : response.body;
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function jsonResponse(data, status = 200, request = null, env = {}) {
  const cors = request ? getCorsHeaders(request, env) : {};
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...cors,
    },
  });
}

async function readJsonBody(request, maxBytes = 65536) {
  const raw = await request.text();
  if (raw.length > maxBytes) throw new HttpError(413, "Request payload too large");
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new HttpError(400, "JSON body must be an object");
    }
    return parsed;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, "Malformed JSON body");
  }
}

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, Math.trunc(Number(n) || 0)));
}

function utcEpochDay(nowMs = Date.now()) {
  return Math.floor(nowMs / 86_400_000);
}

function randomId(prefix = "id") {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;
}

function computeRoyalGems(userRow) {
  const wins = Number(userRow.wins || 0);
  const winStreak = Number(userRow.win_streak || 0);
  const bonusGems = Number(userRow.bonus_gems || 0);
  const spentGems = Number(userRow.spent_gems || 0);
  return clamp(100 + wins * 25 + winStreak * 10 + bonusGems - spentGems, 0, MAX_GEMS);
}

function sanitizeUsername(raw, fallback = "Player") {
  const clean = String(raw || "")
    .replace(/[\r\n\t]+/g, " ")
    .trim()
    .slice(0, 30);
  return clean.length >= 2 ? clean : fallback;
}

function serializeUser(row, walletRow = null) {
  if (!row) return null;
  const computedRoyal = computeRoyalGems(row);
  const walletDiamonds = walletRow ? Number(walletRow.diamonds) : computedRoyal;
  const effectiveDiamonds = Math.max(0, walletDiamonds);
  return {
    userId: row.user_id,
    username: row.username,
    email: row.email,
    photoUrl: row.photo_url,
    avatarId: row.avatar_id,
    countryCode: row.country_code,
    coins: Number(row.coins),
    diamonds: effectiveDiamonds,
    royalGems: effectiveDiamonds,
    bonusGems: Number(row.bonus_gems),
    spentGems: Number(row.spent_gems),
    wins: Number(row.wins),
    losses: Number(row.losses),
    gamesPlayed: Number(row.games_played),
    winStreak: Number(row.win_streak),
    ...(() => {
      const lp = computePlayerLevelProgress(row);
      return {
        level: lp.level,
        totalXp: lp.totalXp,
        xpInLevel: lp.xpInLevel,
        xpForNextLevel: lp.xpForNextLevel,
      };
    })(),
    banned: Number(row.banned) === 1,
    status: row.status,
    banReason: row.ban_reason,
    reviewStatus: row.review_status,
    bannedAt: Number(row.banned_at),
    bannedUntil: Number(row.banned_until),
    bannedBy: row.banned_by,
    banDurationLabel: row.ban_duration_label,
    onlineStatus: row.online_status,
    lastSeenAt: Number(row.last_seen_at),
    lastDailyClaimEpochDay: Number(row.last_daily_claim_epoch_day),
    adCoinClaimsToday: Number(row.ad_coin_claims_today),
    adCoinEpochDay: Number(row.ad_coin_epoch_day),
    adDiamondClaimsToday: Number(row.ad_diamond_claims_today),
    adDiamondEpochDay: Number(row.ad_diamond_epoch_day),
    dealCoinClaimEpochDay: Number(row.deal_coin_claim_epoch_day),
    dealDiamondClaimEpochDay: Number(row.deal_diamond_claim_epoch_day),
    equippedDiceId: row.equipped_dice_id,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function serializeWallet(walletRow, userRow = null) {
  if (!walletRow && !userRow) return null;
  const coins = walletRow ? Number(walletRow.coins) : Number(userRow.coins);
  const diamonds = walletRow ? Number(walletRow.diamonds) : computeRoyalGems(userRow);
  return {
    userId: walletRow ? walletRow.user_id : userRow.user_id,
    username: walletRow ? walletRow.username : userRow.username,
    coins,
    diamonds,
    gems: walletRow ? Number(walletRow.gems) : diamonds,
    royalGems: walletRow ? Number(walletRow.royal_gems) : diamonds,
    bonusGems: userRow ? Number(userRow.bonus_gems) : 0,
    spentGems: userRow ? Number(userRow.spent_gems) : 0,
    status: walletRow ? walletRow.status : userRow.status,
    updatedAt: walletRow ? Number(walletRow.updated_at) : Number(userRow.updated_at),
  };
}

function serializeRoom(row) {
  if (!row) return null;
  const resolvedStatus =
    Number(row.maintenance_interrupted) === 1 || row.status === "MAINTENANCE_INTERRUPTED"
      ? "MAINTENANCE_INTERRUPTED"
      : row.status;
  return {
    id: row.id,
    roomCode: row.room_code,
    hostUid: row.host_uid,
    visibility: row.visibility,
    status: resolvedStatus,
    maintenanceInterrupted: Number(row.maintenance_interrupted || 0) === 1,
    interruptedReason: String(row.interrupted_reason || ""),
    maxPlayers: Number(row.max_players),
    entryFee: Number(row.entry_fee),
    prizePool: Number(row.prize_pool),
    memberUids: JSON.parse(row.member_uids_json || "[]"),
    playerNames: JSON.parse(row.player_names_json || "{}"),
    playerColors: JSON.parse(row.player_colors_json || "{}"),
    playerAvatars: JSON.parse(row.player_avatars_json || "{}"),
    playerCountries: JSON.parse(row.player_countries_json || "{}"),
    playerCoins: JSON.parse(row.player_coins_json || "{}"),
    playerDiceSkins: JSON.parse(row.player_dice_skins_json || "{}"),
    tokensFlat: JSON.parse(row.tokens_flat_json || "[]"),
    currentTurnIndex: Number(row.current_turn_index),
    diceValue: Number(row.dice_value),
    consecutiveSixes: Number(row.consecutive_sixes),
    turnPhase: row.turn_phase,
    turnNumber: Number(row.turn_number),
    lastActionText: row.last_action_text,
    winnerUid: row.winner_uid,
    winnerName: row.winner_name,
    ruleVariant: row.rule_variant,
    commissionPercent: Number(row.commission_percent),
    tierId: String(row.tier_id || ""),
    requiredLevel: Number(row.required_level || 1),
    platformFeeAmount: Number(row.platform_fee_amount || 0),
    finishedUids: JSON.parse(row.finished_uids_json || "[]"),
    forfeitedUids: JSON.parse(row.forfeited_uids_json || "[]"),
    payoutShares: JSON.parse(row.payout_shares_json || "[]"),
    version: Number(row.version),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

// ---------------------------------------------------------------------------
// D1 BINDING RESOLUTION & AUTH MIDDLEWARE
// ---------------------------------------------------------------------------
function resolveDatabaseBinding(env) {
  if (env && env.DB && typeof env.DB.prepare === "function") {
    return { bindingName: "DB", db: env.DB };
  }
  const preferredNames = ["DATABASE", "D1", "LUDO_DB", "LUDO_CROWN_DB", "ludo_crown_db"];
  for (const name of preferredNames) {
    if (env && env[name] && typeof env[name].prepare === "function") {
      return { bindingName: name, db: env[name] };
    }
  }
  if (env && typeof env === "object") {
    for (const [key, val] of Object.entries(env)) {
      if (val && typeof val === "object" && typeof val.prepare === "function") {
        return { bindingName: key, db: val };
      }
    }
  }
  return { bindingName: null, db: null };
}

function requireDatabase(env) {
  const { db } = resolveDatabaseBinding(env);
  if (!db) {
    throw new HttpError(
      503,
      "D1 database binding 'DB' is not attached to this Cloudflare Worker. Bind D1 to 'DB' in wrangler.toml or Cloudflare Dashboard.",
      "D1_NOT_BOUND"
    );
  }
  return db;
}

async function resolveAdminStatus(db, uid, email, env) {
  const bootstrap = String(env.ADMIN_BOOTSTRAP_EMAIL || DEFAULT_BOOTSTRAP_ADMIN)
    .trim()
    .toLowerCase();
  if (email && bootstrap && email.toLowerCase() === bootstrap) {
    return { isAdmin: true, role: "super_admin" };
  }
  const adminRow = await db
    .prepare("SELECT role FROM admins WHERE user_id = ?")
    .bind(uid)
    .first();
  if (adminRow && (adminRow.role === "admin" || adminRow.role === "super_admin")) {
    return { isAdmin: true, role: adminRow.role };
  }
  return { isAdmin: false, role: "player" };
}

async function requireAuth(request, env) {
  const authHeader = request.headers.get("Authorization") || "";
  if (!authHeader.startsWith("Bearer ")) {
    throw new HttpError(401, "Missing Bearer authorization token");
  }
  const token = authHeader.slice(7).trim();
  const claims = await verifyJwt(token, env.JWT_SECRET);
  if (!claims.uid) throw new HttpError(401, "Invalid session claims");

  const db = requireDatabase(env);
  const user = await db.prepare("SELECT * FROM users WHERE user_id = ?")
    .bind(claims.uid)
    .first();
  if (!user) throw new HttpError(401, "User account not found");

  const adminInfo = await resolveAdminStatus(db, user.user_id, user.email, env);
  return { uid: user.user_id, email: user.email, user, ...adminInfo };
}

function assertNotRestricted(user) {
  if (!user) throw new HttpError(404, "User not found");
  const now = Date.now();
  const status = String(user.status || "active");
  const banned = Number(user.banned) === 1;
  const tempActive =
    (status === "suspended" || status === "temporary_ban") &&
    Number(user.banned_until) > now;
  const isBlocked =
    banned ||
    status === "banned" ||
    status === "permanent_ban" ||
    status === "under_review" ||
    tempActive ||
    ((status === "suspended" || status === "temporary_ban") && Number(user.banned_until) === 0);
  if (isBlocked) {
    throw new HttpError(403, `Account restricted (${status}): ${user.ban_reason || "Access denied"}`, "ACCOUNT_RESTRICTED");
  }
}

async function requireAdmin(request, env) {
  const auth = await requireAuth(request, env);
  if (!auth.isAdmin) {
    throw new HttpError(403, "Forbidden: Administrator privileges required");
  }
  return auth;
}

// ---------------------------------------------------------------------------
// CORE DATA HELPERS
// ---------------------------------------------------------------------------
const maintenanceSchemaReadyByDb = new WeakSet();

async function ensureMaintenanceSettingsSchema(db) {
  if (!db || maintenanceSchemaReadyByDb.has(db)) return;
  try {
    const info = await db.prepare("PRAGMA table_info(game_settings)").all();
    const cols = new Set((info.results || []).map((c) => String(c.name || "").toLowerCase()));
    if (cols.size > 0 && !cols.has("maintenance_estimated_minutes")) {
      await db.prepare("ALTER TABLE game_settings ADD COLUMN maintenance_estimated_minutes INTEGER NOT NULL DEFAULT 150").run();
    }
    if (cols.size > 0 && !cols.has("maintenance_message")) {
      await db.prepare("ALTER TABLE game_settings ADD COLUMN maintenance_message TEXT NOT NULL DEFAULT ''").run();
    }
    if (cols.size > 0 && !cols.has("maintenance_title")) {
      await db.prepare("ALTER TABLE game_settings ADD COLUMN maintenance_title TEXT NOT NULL DEFAULT 'SERVER MAINTENANCE'").run();
    }
    if (cols.size > 0 && !cols.has("maintenance_description")) {
      await db.prepare("ALTER TABLE game_settings ADD COLUMN maintenance_description TEXT NOT NULL DEFAULT ''").run();
    }
    if (cols.size > 0 && !cols.has("maintenance_started_at_epoch_ms")) {
      await db.prepare("ALTER TABLE game_settings ADD COLUMN maintenance_started_at_epoch_ms INTEGER NOT NULL DEFAULT 0").run();
    }
    if (cols.size > 0 && !cols.has("maintenance_end_epoch_ms")) {
      await db.prepare("ALTER TABLE game_settings ADD COLUMN maintenance_end_epoch_ms INTEGER NOT NULL DEFAULT 0").run();
    }
  } catch {
    // Ignore if legacy test mock or columns already exist
  }
  try {
    const roomInfo = await db.prepare("PRAGMA table_info(rooms)").all();
    const roomCols = new Set((roomInfo.results || []).map((c) => String(c.name || "").toLowerCase()));
    if (roomCols.size > 0 && !roomCols.has("maintenance_interrupted")) {
      await db.prepare("ALTER TABLE rooms ADD COLUMN maintenance_interrupted INTEGER NOT NULL DEFAULT 0").run();
    }
    if (roomCols.size > 0 && !roomCols.has("interrupted_reason")) {
      await db.prepare("ALTER TABLE rooms ADD COLUMN interrupted_reason TEXT NOT NULL DEFAULT ''").run();
    }
  } catch {
    // Ignore if legacy test mock or columns already exist
  }
  maintenanceSchemaReadyByDb.add(db);
}

async function getSettings(db) {
  await ensureMaintenanceSettingsSchema(db);
  const row = await db
    .prepare("SELECT * FROM game_settings WHERE config_id = 'gameSettings'")
    .first();
  if (row) return row;
  return {
    config_id: "gameSettings",
    starting_coins: 500,
    daily_reward_coins: 150,
    win_reward_coins: 250,
    entry_fee_default: 500,
    commission_percent: 5,
    rank_shares_3p_json: "[70,30,0]",
    rank_shares_4p_json: "[70,15,10,5]",
    maintenance_mode: 0,
    maintenance_estimated_minutes: 150,
    maintenance_message: "",
    maintenance_title: "SERVER MAINTENANCE",
    maintenance_description: "",
    maintenance_started_at_epoch_ms: 0,
    maintenance_end_epoch_ms: 0,
    updated_at: 0,
  };
}

function serializeMaintenanceState(settings, now = Date.now()) {
  const active = Number(settings?.maintenance_mode) === 1;
  const estimatedMinutes = clamp(settings?.maintenance_estimated_minutes ?? 150, 1, 43_200);
  const startedAtEpochMs = Math.max(0, Math.trunc(Number(settings?.maintenance_started_at_epoch_ms || 0)));
  let endEpochMs = Math.max(0, Math.trunc(Number(settings?.maintenance_end_epoch_ms || 0)));
  if (active && endEpochMs === 0 && startedAtEpochMs > 0) {
    endEpochMs = startedAtEpochMs + estimatedMinutes * 60_000;
  }
  return {
    active,
    maintenanceMode: active,
    title: String(settings?.maintenance_title || "").trim() || "SERVER MAINTENANCE",
    description: String(settings?.maintenance_description || ""),
    notice: String(settings?.maintenance_message || ""),
    message: String(settings?.maintenance_message || ""),
    startedAtEpochMs,
    endEpochMs,
    estimatedMinutes,
    serverTimeMs: now,
    updatedAt: Number(settings?.updated_at || 0),
  };
}

async function assertMaintenanceNotActive(db, auth = null) {
  if (auth?.isAdmin) return null;
  const settings = await getSettings(db);
  if (Number(settings.maintenance_mode) === 1) {
    const maintenance = serializeMaintenanceState(settings, Date.now());
    throw new HttpError(
      503,
      maintenance.description || maintenance.notice || "Servers are currently undergoing scheduled maintenance.",
      "SERVER_MAINTENANCE",
      { maintenance }
    );
  }
  return settings;
}

async function interruptRoomForMaintenanceInDb(db, room, now = Date.now(), reason = "Server maintenance started") {
  if (!room) return { interrupted: false, room: null };
  const currentStatus = String(room.status || "").toUpperCase();
  if (currentStatus === "FINISHED") {
    return { interrupted: false, room };
  }
  if (!["WAITING", "PLAYING"].includes(currentStatus) && Number(room.maintenance_interrupted) !== 1) {
    return { interrupted: false, room };
  }

  const safeReason = String(reason || "Server maintenance started").slice(0, 140);
  const actionText = "Match paused for server maintenance – entry refunded";
  if (["WAITING", "PLAYING"].includes(currentStatus)) {
    try {
      await db
        .prepare(
          `UPDATE rooms SET
            status = 'MAINTENANCE_INTERRUPTED',
            maintenance_interrupted = 1,
            interrupted_reason = ?,
            turn_phase = 'GAME_OVER',
            consecutive_sixes = 0,
            winner_uid = '',
            winner_name = '',
            last_action_text = ?,
            version = version + 1,
            updated_at = ?
           WHERE id = ? AND status IN ('WAITING', 'PLAYING')`
        )
        .bind(safeReason, actionText, now, room.id)
        .run();
    } catch {
      // Fallback for legacy D1 schemas whose CHECK constraint predates 'MAINTENANCE_INTERRUPTED'
      await db
        .prepare(
          `UPDATE rooms SET
            status = 'CANCELLED',
            maintenance_interrupted = 1,
            interrupted_reason = ?,
            turn_phase = 'GAME_OVER',
            consecutive_sixes = 0,
            winner_uid = '',
            winner_name = '',
            last_action_text = ?,
            version = version + 1,
            updated_at = ?
           WHERE id = ? AND status IN ('WAITING', 'PLAYING')`
        )
        .bind(safeReason, actionText, now, room.id)
        .run();
    }
  }

  const fee = Math.max(0, Math.trunc(Number(room.entry_fee || 0)));
  if (fee > 0) {
    const members = JSON.parse(room.member_uids_json || "[]");
    const forfeited = new Set(JSON.parse(room.forfeited_uids_json || "[]"));
    for (const uid of members) {
      if (forfeited.has(uid)) continue;
      const maintTxId = `maint_refund_${room.id}_${uid}`;
      const waitTxId = `refund_${room.id}_${uid}`;
      const existingRefund = await db
        .prepare("SELECT id FROM transactions WHERE id IN (?, ?) LIMIT 1")
        .bind(maintTxId, waitTxId)
        .first();
      if (existingRefund) continue;
      const entryTx = await db
        .prepare("SELECT id FROM transactions WHERE id = ? OR (reference_id = ? AND user_id = ? AND kind = 'MATCH_ENTRY') LIMIT 1")
        .bind(`entry_${room.id}_${uid}`, room.id, uid)
        .first();
      if (entryTx) {
        await applyAtomicEconomyUpdate(db, {
          userId: uid,
          coinDelta: fee,
          txId: maintTxId,
          txKind: "MATCH_REFUND",
          txCurrency: "COINS",
          txAmount: fee,
          txDescription: `Maintenance refund (Room #${room.room_code})`,
          referenceId: room.id,
        });
      }
    }
  }

  const updated = await db.prepare("SELECT * FROM rooms WHERE id = ?").bind(room.id).first();
  return { interrupted: true, room: updated };
}

async function ensureUserBootstrap(db, identity, settings) {
  const existing = await db
    .prepare("SELECT * FROM users WHERE user_id = ?")
    .bind(identity.uid)
    .first();
  const now = Date.now();

  if (existing) {
    // Keep Google email/photo fresh without ever altering balances or restriction flags
    const nextPhoto = identity.picture || existing.photo_url;
    const nextEmail = identity.email || existing.email;
    if (nextPhoto !== existing.photo_url || nextEmail !== existing.email) {
      await db
        .prepare("UPDATE users SET email = ?, photo_url = ?, online_status = 'online', last_seen_at = ?, updated_at = ? WHERE user_id = ?")
        .bind(nextEmail, nextPhoto, now, now, existing.user_id)
        .run();
    }
    const refreshed = await db.prepare("SELECT * FROM users WHERE user_id = ?").bind(identity.uid).first();
    const wallet = await db.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(identity.uid).first();
    return { user: refreshed, wallet, created: false };
  }

  const startCoins = clamp(settings.starting_coins ?? 500, 0, 100000);
  const startDiamonds = 100;
  const username = sanitizeUsername(identity.name || identity.email.split("@")[0], "LudoPlayer");
  const txId = `welcome_${identity.uid}`;

  await db.batch([
    db
      .prepare(
        `INSERT INTO users (
          user_id, username, email, photo_url, avatar_id, country_code,
          coins, wins, losses, games_played, win_streak,
          banned, status, online_status, last_seen_at,
          equipped_dice_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'crown_gold', 'BD', ?, 0, 0, 0, 0, 0, 'active', 'online', ?, 'classic_white', ?, ?)`
      )
      .bind(identity.uid, username, identity.email, identity.picture || "", startCoins, now, now, now),
    db
      .prepare(
        `INSERT INTO wallets (user_id, username, coins, diamonds, gems, royal_gems, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?)`
      )
      .bind(identity.uid, username, startCoins, startDiamonds, startDiamonds, startDiamonds, now),
    db
      .prepare(
        `INSERT INTO leaderboard (user_id, username, avatar_id, photo_url, country_code, coins, wins, losses, games_played, visibility, updated_at)
         VALUES (?, ?, 'crown_gold', ?, 'BD', ?, 0, 0, 0, 'PUBLIC', ?)`
      )
      .bind(identity.uid, username, identity.picture || "", startCoins, now),
    db
      .prepare(
        `INSERT OR IGNORE INTO dice_inventory (user_id, dice_id, currency_spent, amount_spent, acquired_at)
         VALUES (?, 'classic_white', 'FREE', 0, ?)`
      )
      .bind(identity.uid, now),
    db
      .prepare(
        `INSERT INTO notification_preferences (user_id, promo_enabled, events_enabled, tournaments_enabled, updates_enabled, system_permission_granted, updated_at)
         VALUES (?, 1, 1, 1, 1, 0, ?)`
      )
      .bind(identity.uid, now),
    db
      .prepare(
        `INSERT INTO transactions (id, user_id, amount, currency, kind, description, reference_id, created_at)
         VALUES (?, ?, ?, 'COINS', 'WELCOME_BONUS', 'Welcome Royal Bonus', ?, ?)`
      )
      .bind(txId, identity.uid, startCoins, identity.uid, now),
  ]);

  const user = await db.prepare("SELECT * FROM users WHERE user_id = ?").bind(identity.uid).first();
  const wallet = await db.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(identity.uid).first();
  return { user, wallet, created: true };
}

/**
 * Atomic balance update helper that keeps users, wallets, leaderboard, transactions,
 * and optional reward_claims completely synchronized in D1 using optimistic CAS guard.
 */
async function applyAtomicEconomyUpdate(db, {
  userId,
  coinDelta = 0,
  bonusGemDelta = 0,
  spentGemDelta = 0,
  winsDelta = 0,
  lossesDelta = 0,
  gamesPlayedDelta = 0,
  nextWinStreak = null,
  txId,
  txKind,
  txCurrency = "COINS",
  txAmount = 0,
  txDescription = "",
  referenceId = "",
  claimKey = null,
  claimType = null,
  extraStatements = [],
  extraUserSets = {},
}) {
  const user = await db.prepare("SELECT * FROM users WHERE user_id = ?").bind(userId).first();
  if (!user) throw new HttpError(404, "User not found");
  const wallet = await db.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(userId).first();

  const curCoins = Number(user.coins);
  const curBonusGems = Number(user.bonus_gems);
  const curSpentGems = Number(user.spent_gems);
  const curWins = Number(user.wins);
  const curLosses = Number(user.losses);
  const curGames = Number(user.games_played);

  const nextCoins = curCoins + Math.trunc(coinDelta);
  const nextBonusGems = curBonusGems + Math.trunc(bonusGemDelta);
  const nextSpentGems = curSpentGems + Math.trunc(spentGemDelta);
  const nextWins = curWins + Math.trunc(winsDelta);
  const nextLosses = curLosses + Math.trunc(lossesDelta);
  const nextGames = curGames + Math.trunc(gamesPlayedDelta);
  const finalStreak = nextWinStreak === null ? Number(user.win_streak) : Math.max(0, Math.trunc(nextWinStreak));

  if (nextCoins < 0 || nextCoins > MAX_COINS) {
    throw new HttpError(400, nextCoins < 0 ? "Insufficient coins balance" : "Coin limit exceeded", "INSUFFICIENT_COINS");
  }
  if (nextBonusGems < 0 || nextBonusGems > MAX_GEMS || nextSpentGems < 0 || nextSpentGems > MAX_GEMS) {
    throw new HttpError(400, "Invalid gem balance operation");
  }

  // Authoritative diamond calculation preserves existing wallet adjustment delta too
  const curComputedRoyal = computeRoyalGems(user);
  const curWalletDiamonds = wallet ? Number(wallet.diamonds) : curComputedRoyal;
  const adminOffset = curWalletDiamonds - curComputedRoyal;
  const nextComputedRoyal = clamp(
    100 + nextWins * 25 + finalStreak * 10 + nextBonusGems - nextSpentGems,
    0,
    MAX_GEMS
  );
  const nextDiamonds = nextComputedRoyal + adminOffset;
  if (nextDiamonds < 0 || nextDiamonds > MAX_GEMS) {
    throw new HttpError(400, nextDiamonds < 0 ? "Insufficient diamonds balance" : "Diamond limit exceeded", "INSUFFICIENT_DIAMONDS");
  }

  const now = Date.now();
  const extraSetSql = [];
  const extraSetVals = [];
  for (const [col, val] of Object.entries(extraUserSets)) {
    extraSetSql.push(`${col} = ?`);
    extraSetVals.push(val);
  }
  const extraSqlClause = extraSetSql.length ? `, ${extraSetSql.join(", ")}` : "";

  // Optimistic CAS check on prior coins/bonus_gems/spent_gems prevents double-spend/double-claim
  const userUpdateStmt = db
    .prepare(
      `UPDATE users
       SET coins = ?, bonus_gems = ?, spent_gems = ?,
           wins = ?, losses = ?, games_played = ?, win_streak = ?,
           updated_at = ? ${extraSqlClause}
       WHERE user_id = ? AND coins = ? AND bonus_gems = ? AND spent_gems = ?`
    )
    .bind(
      nextCoins,
      nextBonusGems,
      nextSpentGems,
      nextWins,
      nextLosses,
      nextGames,
      finalStreak,
      now,
      ...extraSetVals,
      userId,
      curCoins,
      curBonusGems,
      curSpentGems
    );

  // Run CAS update first so if concurrent request changed balance we abort cleanly before inserting ledger
  const updateRes = await userUpdateStmt.run();
  if (!updateRes.meta || updateRes.meta.changes !== 1) {
    throw new HttpError(409, "Concurrent balance update detected, please retry", "CONCURRENCY_CONFLICT");
  }

  const batch = [
    db
      .prepare(
        `INSERT INTO wallets (user_id, username, coins, diamonds, gems, royal_gems, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           coins = excluded.coins,
           diamonds = excluded.diamonds,
           gems = excluded.gems,
           royal_gems = excluded.royal_gems,
           updated_at = excluded.updated_at`
      )
      .bind(userId, user.username, nextCoins, nextDiamonds, nextDiamonds, nextDiamonds, user.status, now),
    db
      .prepare(
        `INSERT INTO leaderboard (user_id, username, avatar_id, photo_url, country_code, coins, wins, losses, games_played, visibility, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           username = excluded.username,
           avatar_id = excluded.avatar_id,
           photo_url = excluded.photo_url,
           country_code = excluded.country_code,
           coins = excluded.coins,
           wins = excluded.wins,
           losses = excluded.losses,
           games_played = excluded.games_played,
           visibility = excluded.visibility,
           updated_at = excluded.updated_at`
      )
      .bind(
        userId,
        user.username || "Player",
        user.avatar_id || "crown_gold",
        user.photo_url || "",
        user.country_code || "US",
        nextCoins,
        nextWins,
        nextLosses,
        nextGames,
        Number(user.banned) === 0 && String(user.status || "active").toLowerCase() === "active" ? "PUBLIC" : "HIDDEN",
        now
      ),
  ];

  if (txId) {
    batch.push(
      db
        .prepare(
          `INSERT INTO transactions (id, user_id, amount, currency, kind, description, reference_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(txId, userId, Math.trunc(txAmount), txCurrency, txKind, String(txDescription).slice(0, 240), referenceId, now)
    );
  }
  if (claimKey && claimType) {
    batch.push(
      db
        .prepare(
          `INSERT INTO reward_claims (claim_key, user_id, claim_type, currency, amount, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .bind(claimKey, userId, claimType, txCurrency === "DIAMONDS" ? "DIAMONDS" : "COINS", Math.abs(Math.trunc(txAmount)), now)
    );
  }
  for (const stmt of extraStatements) batch.push(stmt);

  const batchResults = await db.batch(batch);

  const freshUser = await db.prepare("SELECT * FROM users WHERE user_id = ?").bind(userId).first();
  const freshWallet = await db.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(userId).first();
  return { user: freshUser, wallet: freshWallet, batchResults };
}

// ---------------------------------------------------------------------------
// ROUTE HANDLERS
// ---------------------------------------------------------------------------

// 1. AUTHENTICATION
async function handleGoogleAuth(request, env) {
  const body = await readJsonBody(request);
  const idToken = String(body.idToken || "").trim();
  if (!idToken) throw new HttpError(400, "idToken is required");

  const googleUser = await verifyGoogleIdToken(idToken, env);
  if (!googleUser.emailVerified) {
    throw new HttpError(403, "Google account email must be verified");
  }
  const db = requireDatabase(env);
  const settings = await getSettings(db);
  const { user, wallet, created } = await ensureUserBootstrap(db, googleUser, settings);
  const adminInfo = await resolveAdminStatus(db, user.user_id, user.email, env);
  const token = await signJwt(
    { uid: user.user_id, email: user.email, role: adminInfo.role },
    env.JWT_SECRET
  );

  const now = Date.now();
  return jsonResponse(
    {
      token,
      created,
      isAdmin: adminInfo.isAdmin,
      role: adminInfo.role,
      serverTimeMs: now,
      maintenance: serializeMaintenanceState(settings, now),
      user: serializeUser(user, wallet),
      wallet: serializeWallet(wallet, user),
    },
    200,
    request,
    env
  );
}

async function handleFirebaseAuth(request, env) {
  const body = await readJsonBody(request);
  const idToken = String(body.idToken || "").trim();
  if (!idToken) throw new HttpError(400, "idToken is required");

  const fbUser = await verifyFirebaseIdToken(idToken, env);
  const db = requireDatabase(env);
  const settings = await getSettings(db);
  const { user, wallet, created } = await ensureUserBootstrap(db, fbUser, settings);
  const adminInfo = await resolveAdminStatus(db, user.user_id, user.email, env);
  const token = await signJwt(
    { uid: user.user_id, email: user.email, role: adminInfo.role },
    env.JWT_SECRET
  );

  const now = Date.now();
  return jsonResponse(
    {
      token,
      created,
      isAdmin: adminInfo.isAdmin,
      role: adminInfo.role,
      serverTimeMs: now,
      maintenance: serializeMaintenanceState(settings, now),
      user: serializeUser(user, wallet),
      wallet: serializeWallet(wallet, user),
    },
    200,
    request,
    env
  );
}

async function handleGetSession(request, env) {
  const auth = await requireAuth(request, env);
  const wallet = await env.DB.prepare("SELECT * FROM wallets WHERE user_id = ?")
    .bind(auth.uid)
    .first();
  const prefs = await env.DB.prepare("SELECT * FROM notification_preferences WHERE user_id = ?")
    .bind(auth.uid)
    .first();
  const settings = await getSettings(env.DB);
  const now = Date.now();

  return jsonResponse(
    {
      uid: auth.uid,
      isAdmin: auth.isAdmin,
      role: auth.role,
      serverTimeMs: now,
      maintenance: serializeMaintenanceState(settings, now),
      user: serializeUser(auth.user, wallet),
      wallet: serializeWallet(wallet, auth.user),
      notificationPreferences: prefs || null,
    },
    200,
    request,
    env
  );
}

// 2. USER PROFILE, WALLET & SELF MODERATION EXPIRY CHECK
async function handleUpdateProfile(request, env) {
  const auth = await requireAuth(request, env);
  assertNotRestricted(auth.user);
  const body = await readJsonBody(request);

  // Explicit reject if client attempts to inject wallet/status/privilege fields
  const forbiddenFields = ["coins", "diamonds", "gems", "royalGems", "bonusGems", "spentGems", "banned", "status", "wins", "losses", "role", "isAdmin"];
  for (const key of forbiddenFields) {
    if (key in body) {
      throw new HttpError(403, `Forbidden field in profile update: ${key}`);
    }
  }

  const username = body.username !== undefined ? sanitizeUsername(body.username, "") : auth.user.username;
  if (!username) throw new HttpError(400, "Username must be 2 to 30 characters");
  const countryCode = body.countryCode !== undefined
    ? String(body.countryCode).trim().toUpperCase().slice(0, 2) || auth.user.country_code
    : auth.user.country_code;
  const avatarId = body.avatarId !== undefined
    ? String(body.avatarId).trim().slice(0, 40) || auth.user.avatar_id
    : auth.user.avatar_id;

  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("UPDATE users SET username = ?, country_code = ?, avatar_id = ?, updated_at = ? WHERE user_id = ?")
      .bind(username, countryCode, avatarId, now, auth.uid),
    env.DB.prepare("UPDATE wallets SET username = ?, updated_at = ? WHERE user_id = ?")
      .bind(username, now, auth.uid),
    env.DB.prepare("UPDATE leaderboard SET username = ?, country_code = ?, avatar_id = ?, updated_at = ? WHERE user_id = ?")
      .bind(username, countryCode, avatarId, now, auth.uid),
  ]);

  const user = await env.DB.prepare("SELECT * FROM users WHERE user_id = ?").bind(auth.uid).first();
  const wallet = await env.DB.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(auth.uid).first();
  return jsonResponse({ user: serializeUser(user, wallet) }, 200, request, env);
}

async function handlePresence(request, env) {
  const auth = await requireAuth(request, env);
  const body = await readJsonBody(request);
  const onlineStatus = body.onlineStatus === "online" ? "online" : "offline";
  const now = Date.now();
  await env.DB.prepare("UPDATE users SET online_status = ?, last_seen_at = ?, updated_at = ? WHERE user_id = ?")
    .bind(onlineStatus, now, now, auth.uid)
    .run();
  return jsonResponse({ ok: true, onlineStatus, lastSeenAt: now }, 200, request, env);
}

async function handleSelfBanAutoRestore(request, env) {
  const auth = await requireAuth(request, env);
  const user = auth.user;
  const now = Date.now();
  const isTempSuspended = user.status === "suspended" || user.status === "temporary_ban";
  if (!isTempSuspended || Number(user.banned_until) <= 0 || Number(user.banned_until) > now) {
    throw new HttpError(400, "Temporary suspension has not expired or is not active");
  }

  const logId = randomId("banhist");
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE users SET banned = 0, status = 'active', ban_reason = '', review_status = '',
       banned_at = 0, banned_until = 0, banned_by = '', ban_duration_label = '', updated_at = ? WHERE user_id = ?`
    ).bind(now, auth.uid),
    env.DB.prepare("UPDATE wallets SET status = 'active', updated_at = ? WHERE user_id = ?").bind(now, auth.uid),
    env.DB.prepare("UPDATE leaderboard SET visibility = 'PUBLIC', updated_at = ? WHERE user_id = ?").bind(now, auth.uid),
    env.DB.prepare(
      `INSERT INTO ban_history (id, user_id, action, reason, duration_label, banned_until_epoch_ms, admin_uid, admin_email, created_at)
       VALUES (?, ?, 'EXPIRED_AUTO_RESTORE', 'Temporary suspension expired', '', ?, 'system', '', ?)`
    ).bind(logId, auth.uid, Number(user.banned_until), now),
  ]);

  const refreshed = await env.DB.prepare("SELECT * FROM users WHERE user_id = ?").bind(auth.uid).first();
  const wallet = await env.DB.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(auth.uid).first();
  return jsonResponse({ restored: true, user: serializeUser(refreshed, wallet) }, 200, request, env);
}

async function handleGetWalletAndHistory(request, env) {
  const auth = await requireAuth(request, env);
  const wallet = await env.DB.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(auth.uid).first();
  const txs = await env.DB.prepare("SELECT * FROM transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT 50")
    .bind(auth.uid)
    .all();
  const matches = await env.DB.prepare("SELECT * FROM user_match_history WHERE user_id = ? ORDER BY created_at DESC LIMIT 30")
    .bind(auth.uid)
    .all();
  const settings = await getSettings(env.DB);
  const now = Date.now();
  return jsonResponse(
    {
      serverTimeMs: now,
      maintenance: serializeMaintenanceState(settings, now),
      wallet: serializeWallet(wallet, auth.user),
      user: serializeUser(auth.user, wallet),
      transactions: txs.results || [],
      matches: matches.results || [],
    },
    200,
    request,
    env
  );
}

// 3. SERVER-AUTHORITATIVE REWARDS (DAILY, SPIN, EVENTS, ADMOB SSV & AD CLAIMS, IAP)
async function handleClaimDailyReward(request, env) {
  const auth = await requireAuth(request, env);
  assertNotRestricted(auth.user);
  await assertMaintenanceNotActive(env.DB, auth);
  await assertMinimumAppVersion(request, env, auth);
  const today = utcEpochDay();
  if (Number(auth.user.last_daily_claim_epoch_day) >= today) {
    throw new HttpError(409, "Daily reward already claimed today", "ALREADY_CLAIMED");
  }

  const settings = await getSettings(env.DB);
  const amount = clamp(settings.daily_reward_coins ?? 150, 1, 100_000);
  const claimKey = `daily_${today}_${auth.uid}`;

  const existingClaim = await env.DB.prepare("SELECT claim_key FROM reward_claims WHERE claim_key = ?")
    .bind(claimKey)
    .first();
  if (existingClaim) throw new HttpError(409, "Daily reward already claimed today", "ALREADY_CLAIMED");

  const result = await applyAtomicEconomyUpdate(env.DB, {
    userId: auth.uid,
    coinDelta: amount,
    txId: claimKey,
    txKind: "DAILY_REWARD",
    txCurrency: "COINS",
    txAmount: amount,
    txDescription: `Daily Login Reward (+${amount} Coins)`,
    referenceId: String(today),
    claimKey,
    claimType: "DAILY_REWARD",
    extraUserSets: { last_daily_claim_epoch_day: today },
  });

  await emitEventNotification(env, {
    userId: auth.uid,
    eventId: claimKey,
    title: "Daily Reward Claimed!",
    description: `You received +${amount.toLocaleString()} Coins from your Daily Login Bonus.`,
    category: "DAILY_BONUS",
    tabGroup: "REWARDS",
    ctaText: "Open Wallet",
    deepLinkTarget: "WALLET",
    rewardInfo: `+${amount} Coins`,
    priority: "NORMAL",
  });

  return jsonResponse(
    {
      claimed: true,
      amount,
      currency: "COINS",
      wallet: serializeWallet(result.wallet, result.user),
      user: serializeUser(result.user, result.wallet),
    },
    200,
    request,
    env
  );
}

async function handleClaimSpinReward(request, env) {
  const auth = await requireAuth(request, env);
  assertNotRestricted(auth.user);
  await assertMaintenanceNotActive(env.DB, auth);
  const body = await readJsonBody(request);
  let slotId = String(body.slotId || "").trim();
  if (!slotId && body.rewardAmount !== undefined) {
    const allowedSpinWedges = new Set([50, 75, 100, 125, 150, 200, 300, 500]);
    const numericAmt = Math.trunc(Number(body.rewardAmount));
    if (allowedSpinWedges.has(numericAmt)) {
      slotId = `spin_${numericAmt}`;
    }
  }
  const reward = SPIN_REWARD_TABLE[slotId];
  if (!reward) throw new HttpError(400, "Invalid spin reward slot");

  const today = utcEpochDay();
  const claimKey = `spin_${today}_${auth.uid}`;
  const existing = await env.DB.prepare("SELECT claim_key FROM reward_claims WHERE claim_key = ?")
    .bind(claimKey)
    .first();
  if (existing) throw new HttpError(409, "Daily spin already claimed today", "ALREADY_CLAIMED");

  const result = await applyAtomicEconomyUpdate(env.DB, {
    userId: auth.uid,
    coinDelta: reward.currency === "COINS" ? reward.amount : 0,
    bonusGemDelta: reward.currency === "DIAMONDS" ? reward.amount : 0,
    txId: claimKey,
    txKind: "SPIN_REWARD",
    txCurrency: reward.currency,
    txAmount: reward.amount,
    txDescription: `Royal Spin Wheel (${slotId})`,
    referenceId: slotId,
    claimKey,
    claimType: "SPIN_REWARD",
  });

  await emitEventNotification(env, {
    userId: auth.uid,
    eventId: claimKey,
    title: "Royal Spin Prize Won!",
    description: `Congratulations! You won +${reward.amount.toLocaleString()} ${reward.currency === "DIAMONDS" ? "Diamonds" : "Coins"} on the Spin Wheel.`,
    category: "SPECIAL_REWARDS",
    tabGroup: "REWARDS",
    ctaText: "Open Wallet",
    deepLinkTarget: "WALLET",
    rewardInfo: `+${reward.amount} ${reward.currency === "DIAMONDS" ? "Diamonds" : "Coins"}`,
    priority: "NORMAL",
  });

  return jsonResponse(
    {
      claimed: true,
      currency: reward.currency,
      amount: reward.amount,
      wallet: serializeWallet(result.wallet, result.user),
      user: serializeUser(result.user, result.wallet),
    },
    200,
    request,
    env
  );
}

async function handleClaimEventReward(request, env) {
  const auth = await requireAuth(request, env);
  assertNotRestricted(auth.user);
  await assertMaintenanceNotActive(env.DB, auth);
  const body = await readJsonBody(request);
  let rewardKey = String(body.rewardKey || "").trim();
  if (!rewardKey && body.tier !== undefined) {
    rewardKey = `season28_tier_${Math.trunc(Number(body.tier))}`;
  } else if (!rewardKey && body.goalId) {
    const cleanGoal = String(body.goalId).trim().replace(/^goal_/, "");
    rewardKey = `goal_${cleanGoal}`;
  }
  const reward = EVENT_REWARD_TABLE[rewardKey];
  if (!reward) throw new HttpError(400, "Invalid event reward key");

  const isGoal = rewardKey.startsWith("goal_");
  const today = utcEpochDay();
  const claimKey = isGoal ? `${rewardKey}_${today}_${auth.uid}` : `${rewardKey}_${auth.uid}`;
  const existing = await env.DB.prepare("SELECT claim_key FROM reward_claims WHERE claim_key = ?")
    .bind(claimKey)
    .first();
  if (existing) throw new HttpError(409, "Event reward already claimed", "ALREADY_CLAIMED");

  const result = await applyAtomicEconomyUpdate(env.DB, {
    userId: auth.uid,
    coinDelta: reward.currency === "COINS" ? reward.amount : 0,
    bonusGemDelta: reward.currency === "DIAMONDS" ? reward.amount : 0,
    txId: claimKey,
    txKind: isGoal ? "GOAL_REWARD" : "SEASON_REWARD",
    txCurrency: reward.currency,
    txAmount: reward.amount,
    txDescription: isGoal ? `Daily Goal Reward (${rewardKey})` : `Season 28 Tier Reward (${rewardKey})`,
    referenceId: rewardKey,
    claimKey,
    claimType: isGoal ? "GOAL_REWARD" : "SEASON_REWARD",
  });

  // Persist claimed season tiers / daily goals in user_cloud_saves for fast cross-device restore
  try {
    const now = Date.now();
    await ensureUserCloudSaveRows(env.DB, auth.uid, now);
    const saveRow = await env.DB.prepare("SELECT * FROM user_cloud_saves WHERE user_id = ?").bind(auth.uid).first();
    const curDay = Number(saveRow?.daily_goals_epoch_day || 0);
    if (isGoal) {
      const existingGoals = curDay === today ? safeJsonParse(saveRow?.claimed_goal_ids_json, []) : [];
      const cleanId = rewardKey.replace(/^goal_/, "");
      const nextGoals = Array.from(new Set([...existingGoals.map(String), cleanId]));
      await env.DB.prepare(
        `UPDATE user_cloud_saves
         SET daily_goals_epoch_day = ?, claimed_goal_ids_json = ?, save_version = save_version + 1, updated_at = ?
         WHERE user_id = ?`
      )
        .bind(today, JSON.stringify(nextGoals), now, auth.uid)
        .run();
    } else {
      const tierNum = Math.trunc(Number(rewardKey.replace("season28_tier_", "")));
      if (tierNum > 0) {
        const existingTiers = safeJsonParse(saveRow?.claimed_season_tiers_json, []).map(Number).filter((n) => n > 0);
        const nextTiers = Array.from(new Set([...existingTiers, tierNum])).sort((a, b) => a - b);
        await env.DB.prepare(
          `UPDATE user_cloud_saves
           SET claimed_season_tiers_json = ?, save_version = save_version + 1, updated_at = ?
           WHERE user_id = ?`
        )
          .bind(JSON.stringify(nextTiers), now, auth.uid)
          .run();
      }
    }
  } catch (err) {
    console.warn("Failed updating cloud save event arrays:", err?.message || err);
  }

  await emitEventNotification(env, {
    userId: auth.uid,
    eventId: claimKey,
    title: isGoal ? "Goal Reward Credited!" : "Season Reward Credited!",
    description: `You claimed +${reward.amount.toLocaleString()} ${reward.currency === "DIAMONDS" ? "Diamonds" : "Coins"} (${rewardKey}).`,
    category: "SPECIAL_REWARDS",
    tabGroup: "REWARDS",
    ctaText: "Open Wallet",
    deepLinkTarget: "WALLET",
    rewardInfo: `+${reward.amount} ${reward.currency === "DIAMONDS" ? "Diamonds" : "Coins"}`,
    priority: "NORMAL",
  });

  return jsonResponse(
    {
      claimed: true,
      currency: reward.currency,
      amount: reward.amount,
      wallet: serializeWallet(result.wallet, result.user),
      user: serializeUser(result.user, result.wallet),
    },
    200,
    request,
    env
  );
}

async function handleAdMobSsvCallback(request, env) {
  const url = new URL(request.url);
  const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : "";
  if (!rawQuery) throw new HttpError(400, "Missing SSV query parameters");

  const verified = await verifyAdMobSsvQuery(rawQuery);
  if (!verified) throw new HttpError(403, "Invalid AdMob SSV signature");

  const transactionId = String(url.searchParams.get("transaction_id") || "").trim();
  const userId = String(url.searchParams.get("user_id") || "").trim();
  const customData = String(url.searchParams.get("custom_data") || "").trim();
  const rewardAmount = clamp(url.searchParams.get("reward_amount") || 0, 0, 100000);
  const rewardItem = String(url.searchParams.get("reward_item") || "").trim();
  const adUnit = String(url.searchParams.get("ad_unit") || "").trim();
  if (!transactionId || !userId) throw new HttpError(400, "Missing transaction_id or user_id");

  await env.DB.prepare(
    `INSERT OR IGNORE INTO admob_ssv_verifications
     (transaction_id, user_id, custom_data, reward_amount, reward_item, ad_unit, verified, claimed, verified_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?)`
  )
    .bind(transactionId, userId, customData, rewardAmount, rewardItem, adUnit, Date.now())
    .run();

  return new Response("OK", { status: 200 });
}

async function handleClaimAdReward(request, env) {
  const auth = await requireAuth(request, env);
  assertNotRestricted(auth.user);
  await assertMaintenanceNotActive(env.DB, auth);
  const body = await readJsonBody(request);
  const rewardType = String(body.rewardType || "").trim();
  const clientClaimId = String(body.claimId || "").trim().slice(0, 96);
  const ssvTransactionId = String(body.ssvTransactionId || "").trim();
  const cfg = AD_REWARD_CONFIG[rewardType];
  if (!cfg) throw new HttpError(400, "Unsupported ad reward type");
  if (!clientClaimId) throw new HttpError(400, "claimId is required for idempotency");

  const claimKey = `ad_${rewardType}_${auth.uid}_${clientClaimId}`;
  const existing = await env.DB.prepare("SELECT claim_key FROM reward_claims WHERE claim_key = ?")
    .bind(claimKey)
    .first();
  if (existing) {
    const wallet = await env.DB.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(auth.uid).first();
    return jsonResponse(
      {
        claimed: true,
        duplicate: true,
        amount: cfg.amount,
        currency: cfg.currency,
        wallet: serializeWallet(wallet, auth.user),
        user: serializeUser(auth.user, wallet),
      },
      200,
      request,
      env
    );
  }

  const requireSsv = String(env.REQUIRE_ADMOB_SSV || "false").toLowerCase() === "true";
  const extraStatements = [];
  if (requireSsv) {
    if (!ssvTransactionId) throw new HttpError(400, "Verified AdMob SSV transactionId required");
    const ssvRow = await env.DB.prepare(
      "SELECT * FROM admob_ssv_verifications WHERE transaction_id = ? AND user_id = ? AND verified = 1 AND claimed = 0"
    )
      .bind(ssvTransactionId, auth.uid)
      .first();
    if (!ssvRow) throw new HttpError(403, "AdMob SSV receipt missing, invalid, or already used");
    extraStatements.push(
      env.DB.prepare("UPDATE admob_ssv_verifications SET claimed = 1 WHERE transaction_id = ? AND claimed = 0")
        .bind(ssvTransactionId)
    );
  }

  const today = utcEpochDay();
  const extraUserSets = {};
  if (rewardType === "FREE_COINS") {
    if (Number(auth.user.deal_coin_claim_epoch_day) < today) {
      throw new HttpError(409, "Claim the 500 Coins reward first to unlock 200 Coins");
    }
    const countToday = Number(auth.user.ad_coin_epoch_day) === today ? Number(auth.user.ad_coin_claims_today) : 0;
    if (countToday >= cfg.dailyLimit) throw new HttpError(429, "All 4 × 200 Coins rewards claimed today (4/day)");
    extraUserSets.ad_coin_epoch_day = today;
    extraUserSets.ad_coin_claims_today = countToday + 1;
  } else if (rewardType === "FREE_DIAMONDS") {
    const countToday = Number(auth.user.ad_diamond_epoch_day) === today ? Number(auth.user.ad_diamond_claims_today) : 0;
    if (countToday >= cfg.dailyLimit) throw new HttpError(429, "Daily free diamonds ad limit reached (5/day)");
    extraUserSets.ad_diamond_epoch_day = today;
    extraUserSets.ad_diamond_claims_today = countToday + 1;
  } else if (rewardType === "DEAL_COINS") {
    if (Number(auth.user.deal_coin_claim_epoch_day) === today) {
      throw new HttpError(429, "Daily coin deal ad already claimed today");
    }
    extraUserSets.deal_coin_claim_epoch_day = today;
  } else if (rewardType === "DEAL_DIAMONDS") {
    if (Number(auth.user.deal_diamond_claim_epoch_day) === today) {
      throw new HttpError(429, "Daily diamond deal ad already claimed today");
    }
    extraUserSets.deal_diamond_claim_epoch_day = today;
  }

  const result = await applyAtomicEconomyUpdate(env.DB, {
    userId: auth.uid,
    coinDelta: cfg.currency === "COINS" ? cfg.amount : 0,
    bonusGemDelta: cfg.currency === "DIAMONDS" ? cfg.amount : 0,
    txId: claimKey,
    txKind: cfg.kind,
    txCurrency: cfg.currency,
    txAmount: cfg.amount,
    txDescription: `${cfg.label} (+${cfg.amount} ${cfg.currency})`,
    referenceId: ssvTransactionId || clientClaimId,
    claimKey,
    claimType: rewardType,
    extraUserSets,
    extraStatements,
  });

  await emitEventNotification(env, {
    userId: auth.uid,
    eventId: claimKey,
    title: "Ad Reward Credited!",
    description: `${cfg.label}: +${cfg.amount.toLocaleString()} ${cfg.currency === "DIAMONDS" ? "Diamonds" : "Coins"} added to your wallet.`,
    category: "SPECIAL_REWARDS",
    tabGroup: "REWARDS",
    ctaText: "Open Wallet",
    deepLinkTarget: "WALLET",
    rewardInfo: `+${cfg.amount} ${cfg.currency === "DIAMONDS" ? "Diamonds" : "Coins"}`,
    priority: "NORMAL",
  });

  return jsonResponse(
    {
      claimed: true,
      duplicate: false,
      rewardType,
      amount: cfg.amount,
      currency: cfg.currency,
      wallet: serializeWallet(result.wallet, result.user),
      user: serializeUser(result.user, result.wallet),
    },
    200,
    request,
    env
  );
}

async function handleIapFulfill(request, env) {
  const auth = await requireAuth(request, env);
  assertNotRestricted(auth.user);
  await assertMaintenanceNotActive(env.DB, auth);
  const body = await readJsonBody(request);
  const productId = String(body.productId || "").trim();
  const purchaseToken = String(body.purchaseToken || "").trim();
  const orderId = String(body.orderId || "").trim().slice(0, 128);
  const pack = IAP_CATALOG[productId];
  if (!pack) throw new HttpError(400, "Unknown IAP productId");
  if (!purchaseToken || purchaseToken.length < 8) {
    throw new HttpError(400, "Valid Google Play purchaseToken is required");
  }

  const tokenHash = await sha256Hex(purchaseToken);
  const claimKey = `iap_${tokenHash.slice(0, 48)}`;
  const existing = await env.DB.prepare("SELECT claim_key FROM reward_claims WHERE claim_key = ?")
    .bind(claimKey)
    .first();
  if (existing) {
    const wallet = await env.DB.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(auth.uid).first();
    return jsonResponse(
      {
        fulfilled: true,
        duplicate: true,
        productId,
        wallet: serializeWallet(wallet, auth.user),
        user: serializeUser(auth.user, wallet),
      },
      200,
      request,
      env
    );
  }

  await ensureCloudSaveSchema(env.DB);
  const now = Date.now();
  const iapStmt = env.DB.prepare(
    `INSERT OR IGNORE INTO iap_purchases (claim_key, user_id, product_id, order_id, purchase_token_hash, currency_granted, amount_granted, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(claimKey, auth.uid, productId, orderId, tokenHash, pack.type, pack.amount, now);

  const result = await applyAtomicEconomyUpdate(env.DB, {
    userId: auth.uid,
    coinDelta: pack.type === "COINS" ? pack.amount : 0,
    bonusGemDelta: pack.type === "DIAMONDS" ? pack.amount : 0,
    txId: claimKey,
    txKind: pack.type === "COINS" ? "IAP_COIN_PURCHASE" : "IAP_DIAMOND_PURCHASE",
    txCurrency: pack.type,
    txAmount: pack.amount,
    txDescription: `Shop Pack: ${pack.title} (${orderId || productId})`,
    referenceId: orderId || productId,
    claimKey,
    claimType: "IAP",
    extraStatements: [iapStmt],
  });

  await emitEventNotification(env, {
    userId: auth.uid,
    eventId: claimKey,
    title: "Purchase Completed!",
    description: `${pack.title}: +${pack.amount.toLocaleString()} ${pack.type === "DIAMONDS" ? "Diamonds" : "Coins"} credited to your wallet.`,
    category: "WALLET_CREDIT",
    tabGroup: "WALLET",
    ctaText: "Open Wallet",
    deepLinkTarget: "WALLET",
    rewardInfo: `+${pack.amount} ${pack.type === "DIAMONDS" ? "Diamonds" : "Coins"}`,
    priority: "HIGH",
  });

  return jsonResponse(
    {
      fulfilled: true,
      duplicate: false,
      productId,
      currency: pack.type,
      amount: pack.amount,
      wallet: serializeWallet(result.wallet, result.user),
      user: serializeUser(result.user, result.wallet),
    },
    200,
    request,
    env
  );
}

// 4. 3D DICE STORE & INVENTORY
async function handleGetDiceCatalog(request, env) {
  const auth = await requireAuth(request, env);
  const catalogRows = await env.DB.prepare("SELECT * FROM dice_catalog ORDER BY sort_order ASC, dice_id ASC").all();
  const invRows = await env.DB.prepare("SELECT * FROM dice_inventory WHERE user_id = ?").bind(auth.uid).all();
  const invList = invRows.results || [];
  const ownedDiceIds = Array.from(new Set(["classic_white", ...invList.map((i) => i.dice_id)]));
  return jsonResponse(
    {
      catalog: (catalogRows.results || []).map((r) => ({
        diceId: r.dice_id,
        name: r.name,
        description: r.description,
        category: r.category,
        materialType: r.material_type,
        currency: r.currency,
        price: Number(r.price),
        enabled: Number(r.enabled) === 1,
        featured: Number(r.featured) === 1,
        defaultDice: Number(r.default_dice) === 1,
        sortOrder: Number(r.sort_order),
        rarityLabel: r.rarity_label,
        assetImageUrl: r.asset_image_url,
        primaryHex: r.primary_hex,
        secondaryHex: r.secondary_hex,
        accentHex: r.accent_hex,
        pipHex: r.pip_hex,
        updatedAt: Number(r.updated_at),
      })),
      inventory: invList.map((i) => ({
        userId: i.user_id,
        diceId: i.dice_id,
        currencySpent: i.currency_spent,
        amountSpent: Number(i.amount_spent),
        acquiredAt: Number(i.acquired_at),
      })),
      ownedDiceIds,
      equippedDiceId: auth.user.equipped_dice_id,
    },
    200,
    request,
    env
  );
}

async function handlePurchaseDice(request, env) {
  const auth = await requireAuth(request, env);
  assertNotRestricted(auth.user);
  await assertMaintenanceNotActive(env.DB, auth);
  const body = await readJsonBody(request);
  const diceId = String(body.diceId || "").trim();
  if (!diceId) throw new HttpError(400, "diceId is required");

  const skin = await env.DB.prepare("SELECT * FROM dice_catalog WHERE dice_id = ?").bind(diceId).first();
  if (!skin || Number(skin.enabled) !== 1) throw new HttpError(404, "Dice skin unavailable");

  const owned = await env.DB.prepare("SELECT * FROM dice_inventory WHERE user_id = ? AND dice_id = ?")
    .bind(auth.uid, diceId)
    .first();
  if (owned) throw new HttpError(409, "Dice skin already owned", "ALREADY_OWNED");

  const now = Date.now();
  const price = Math.max(0, Number(skin.price));
  const currency = skin.currency;
  const txId = `dice_buy_${diceId}_${auth.uid}`;

  const invStmt = env.DB.prepare(
    `INSERT INTO dice_inventory (user_id, dice_id, currency_spent, amount_spent, acquired_at)
     VALUES (?, ?, ?, ?, ?)`
  ).bind(auth.uid, diceId, currency, price, now);

  if (currency === "FREE" || price === 0) {
    await env.DB.batch([
      invStmt,
      env.DB.prepare("UPDATE users SET equipped_dice_id = ?, updated_at = ? WHERE user_id = ?")
        .bind(diceId, now, auth.uid),
    ]);
    const freshUser = await env.DB.prepare("SELECT * FROM users WHERE user_id = ?").bind(auth.uid).first();
    const wallet = await env.DB.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(auth.uid).first();
    return jsonResponse({ purchased: true, diceId, user: serializeUser(freshUser, wallet), wallet: serializeWallet(wallet, freshUser) }, 200, request, env);
  }

  const result = await applyAtomicEconomyUpdate(env.DB, {
    userId: auth.uid,
    coinDelta: currency === "COINS" ? -price : 0,
    spentGemDelta: currency === "DIAMONDS" ? price : 0,
    txId,
    txKind: "DICE_PURCHASE",
    txCurrency: currency,
    txAmount: -price,
    txDescription: `Purchased 3D Dice: ${skin.name}`,
    referenceId: diceId,
    extraUserSets: { equipped_dice_id: diceId },
    extraStatements: [invStmt],
  });

  return jsonResponse(
    {
      purchased: true,
      diceId,
      wallet: serializeWallet(result.wallet, result.user),
      user: serializeUser(result.user, result.wallet),
    },
    200,
    request,
    env
  );
}

async function handleEquipDice(request, env, unequip = false) {
  const auth = await requireAuth(request, env);
  assertNotRestricted(auth.user);
  await assertMaintenanceNotActive(env.DB, auth);
  let targetDice = "classic_white";
  if (!unequip) {
    const body = await readJsonBody(request);
    targetDice = String(body.diceId || "").trim();
    if (!targetDice) throw new HttpError(400, "diceId is required");
    if (targetDice !== "classic_white") {
      const owned = await env.DB.prepare("SELECT dice_id FROM dice_inventory WHERE user_id = ? AND dice_id = ?")
        .bind(auth.uid, targetDice)
        .first();
      if (!owned) throw new HttpError(403, "You do not own this dice skin");
    }
  }
  await env.DB.prepare("UPDATE users SET equipped_dice_id = ?, updated_at = ? WHERE user_id = ?")
    .bind(targetDice, Date.now(), auth.uid)
    .run();
  return jsonResponse({ equippedDiceId: targetDice }, 200, request, env);
}

// 4B. COMPLETE CLOUD SAVE SYSTEM (INVENTORY, SELECTIONS, SETTINGS, PROGRESS, IAP & RESTORE)
function safeJsonParse(raw, fallback = []) {
  if (!raw || typeof raw !== "string") return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function rejectCloudSaveTampering(body) {
  const forbidden = [
    "coins",
    "diamonds",
    "gems",
    "royalGems",
    "bonusGems",
    "spentGems",
    "wins",
    "losses",
    "gamesPlayed",
    "level",
    "totalXp",
    "banned",
    "status",
    "role",
    "isAdmin",
    "ownedDiceIds",
    "unlockedAvatarIds",
    "unlockedBoardIds",
  ];
  for (const field of forbidden) {
    if (field in body) {
      throw new HttpError(403, `Forbidden server-authoritative field: ${field}`, "FORBIDDEN_FIELD");
    }
  }
}

function clampVolume(value, fallback = 1.0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(Math.max(0, Math.min(1, n)) * 1000) / 1000;
}

async function handleGetCloudSave(request, env) {
  const auth = await requireAuth(request, env);
  const now = Date.now();
  const today = utcEpochDay(now);
  await ensureUserCloudSaveRows(env.DB, auth.uid, now);

  const [
    wallet,
    cloudSave,
    settings,
    diceRows,
    avatarRows,
    boardRows,
    iapRows,
    txRows,
    matchRows,
    rewardClaimRows,
  ] = await Promise.all([
    env.DB.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(auth.uid).first(),
    env.DB.prepare("SELECT * FROM user_cloud_saves WHERE user_id = ?").bind(auth.uid).first(),
    env.DB.prepare("SELECT * FROM user_settings WHERE user_id = ?").bind(auth.uid).first(),
    env.DB.prepare("SELECT dice_id FROM dice_inventory WHERE user_id = ?").bind(auth.uid).all(),
    env.DB.prepare("SELECT avatar_id FROM user_avatar_inventory WHERE user_id = ?").bind(auth.uid).all(),
    env.DB.prepare("SELECT board_id FROM user_board_inventory WHERE user_id = ?").bind(auth.uid).all(),
    env.DB.prepare("SELECT * FROM iap_purchases WHERE user_id = ? ORDER BY created_at DESC LIMIT 50").bind(auth.uid).all(),
    env.DB.prepare("SELECT * FROM transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT 50").bind(auth.uid).all(),
    env.DB.prepare("SELECT * FROM user_match_history WHERE user_id = ? ORDER BY created_at DESC LIMIT 30").bind(auth.uid).all(),
    env.DB.prepare("SELECT claim_key, claim_type FROM reward_claims WHERE user_id = ? AND claim_type IN ('SEASON_REWARD', 'GOAL_REWARD')").bind(auth.uid).all(),
  ]);

  const ownedDiceIds = Array.from(new Set(["classic_white", ...(diceRows.results || []).map((r) => r.dice_id)]));
  const unlockedAvatarIds = Array.from(
    new Set([...CLOUD_FREE_AVATARS, ...(avatarRows.results || []).map((r) => r.avatar_id)])
  );
  const unlockedBoardIds = Array.from(
    new Set([...CLOUD_BOARD_THEMES, ...(boardRows.results || []).map((r) => r.board_id)])
  );

  // Merge stored season tiers and today's daily goal claims with immutable reward_claims ledger
  const savedDay = Number(cloudSave?.daily_goals_epoch_day || 0);
  const seasonSet = new Set(safeJsonParse(cloudSave?.claimed_season_tiers_json, []).map(Number).filter((n) => n > 0));
  const goalSet = new Set(
    (savedDay === today ? safeJsonParse(cloudSave?.claimed_goal_ids_json, []) : []).map((s) =>
      String(s).replace(/^goal_/, "")
    )
  );
  for (const rc of rewardClaimRows.results || []) {
    const key = String(rc.claim_key || "");
    if (rc.claim_type === "SEASON_REWARD") {
      const m = key.match(/^season28_tier_(\d+)_/);
      if (m) seasonSet.add(Number(m[1]));
    } else if (rc.claim_type === "GOAL_REWARD") {
      const suffix = `_${today}_${auth.uid}`;
      if (key.endsWith(suffix)) {
        const rewardKey = key.slice(0, key.length - suffix.length);
        goalSet.add(rewardKey.replace(/^goal_/, ""));
      }
    }
  }

  return jsonResponse(
    {
      uid: auth.uid,
      serverTimeMs: now,
      user: serializeUser(auth.user, wallet),
      wallet: serializeWallet(wallet, auth.user),
      levelProgress: computePlayerLevelProgress(auth.user),
      inventory: {
        equippedDiceId: auth.user.equipped_dice_id || "classic_white",
        ownedDiceIds,
        unlockedAvatarIds,
        unlockedBoardIds,
        unlockedTokenStyles: [...CLOUD_TOKEN_STYLES],
      },
      selections: {
        equippedDiceId: auth.user.equipped_dice_id || "classic_white",
        avatarId: auth.user.avatar_id || "crown_gold",
        selectedBoardId: cloudSave?.selected_board_id || "CLASSIC",
        selectedTokenStyle: cloudSave?.selected_token_style || "CLASSIC_PIN",
        preferredColor: cloudSave?.preferred_color || "BLUE",
      },
      settings: {
        masterSoundEnabled: settings ? Number(settings.master_sound_enabled) === 1 : true,
        soundEnabled: settings ? Number(settings.sound_enabled) === 1 : true,
        musicEnabled: settings ? Number(settings.music_enabled) === 1 : true,
        masterVolume: settings ? Number(settings.master_volume) : 1.0,
        sfxVolume: settings ? Number(settings.sfx_volume) : 1.0,
        musicVolume: settings ? Number(settings.music_volume) : 0.85,
        preferredRewardDiamond: settings ? Number(settings.preferred_reward_diamond) === 1 : false,
      },
      progress: {
        dailyGoalsEpochDay: savedDay >= today ? savedDay : today,
        rollsToday: savedDay === today ? Number(cloudSave?.rolls_today || 0) : 0,
        capturesToday: savedDay === today ? Number(cloudSave?.captures_today || 0) : 0,
        matchesToday: savedDay === today ? Number(cloudSave?.matches_today || 0) : 0,
        claimedGoalIds: Array.from(goalSet),
        claimedSeasonTiers: Array.from(seasonSet).sort((a, b) => a - b),
        friendUserIds: safeJsonParse(cloudSave?.friend_user_ids_json, []).map(String),
        onlinePlayerCount: Number(cloudSave?.online_player_count || 4),
        onlineEntryFee: Number(cloudSave?.online_entry_fee || 500),
        onlineRuleVariant: cloudSave?.online_rule_variant || "CLASSIC",
        saveVersion: Number(cloudSave?.save_version || 1),
        updatedAt: Number(cloudSave?.updated_at || auth.user.updated_at),
      },
      iapPurchases: (iapRows.results || []).map((r) => ({
        claimKey: r.claim_key,
        productId: r.product_id,
        orderId: r.order_id,
        currencyGranted: r.currency_granted,
        amountGranted: Number(r.amount_granted),
        createdAt: Number(r.created_at),
      })),
      transactions: txRows.results || [],
      matches: matchRows.results || [],
    },
    200,
    request,
    env
  );
}

async function handleUpdateCloudSettings(request, env) {
  const auth = await requireAuth(request, env);
  assertNotRestricted(auth.user);
  const body = await readJsonBody(request);
  rejectCloudSaveTampering(body);

  const now = Date.now();
  await ensureUserCloudSaveRows(env.DB, auth.uid, now);
  const cur = await env.DB.prepare("SELECT * FROM user_settings WHERE user_id = ?").bind(auth.uid).first();

  const masterSoundEnabled = "masterSoundEnabled" in body ? Boolean(body.masterSoundEnabled) : Number(cur?.master_sound_enabled ?? 1) === 1;
  const soundEnabled = "soundEnabled" in body ? Boolean(body.soundEnabled) : Number(cur?.sound_enabled ?? 1) === 1;
  const musicEnabled = "musicEnabled" in body ? Boolean(body.musicEnabled) : Number(cur?.music_enabled ?? 1) === 1;
  const masterVolume = clampVolume("masterVolume" in body ? body.masterVolume : cur?.master_volume ?? 1.0, 1.0);
  const sfxVolume = clampVolume("sfxVolume" in body ? body.sfxVolume : cur?.sfx_volume ?? 1.0, 1.0);
  const musicVolume = clampVolume("musicVolume" in body ? body.musicVolume : cur?.music_volume ?? 0.85, 0.85);
  const preferredRewardDiamond = "preferredRewardDiamond" in body
    ? Boolean(body.preferredRewardDiamond)
    : Number(cur?.preferred_reward_diamond ?? 0) === 1;

  await env.DB.prepare(
    `INSERT INTO user_settings (
       user_id, master_sound_enabled, sound_enabled, music_enabled,
       master_volume, sfx_volume, music_volume, preferred_reward_diamond, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       master_sound_enabled = excluded.master_sound_enabled,
       sound_enabled = excluded.sound_enabled,
       music_enabled = excluded.music_enabled,
       master_volume = excluded.master_volume,
       sfx_volume = excluded.sfx_volume,
       music_volume = excluded.music_volume,
       preferred_reward_diamond = excluded.preferred_reward_diamond,
       updated_at = excluded.updated_at`
  )
    .bind(
      auth.uid,
      masterSoundEnabled ? 1 : 0,
      soundEnabled ? 1 : 0,
      musicEnabled ? 1 : 0,
      masterVolume,
      sfxVolume,
      musicVolume,
      preferredRewardDiamond ? 1 : 0,
      now
    )
    .run();

  return jsonResponse(
    {
      saved: true,
      settings: {
        masterSoundEnabled,
        soundEnabled,
        musicEnabled,
        masterVolume,
        sfxVolume,
        musicVolume,
        preferredRewardDiamond,
      },
    },
    200,
    request,
    env
  );
}

async function handleUpdateCloudSelection(request, env) {
  const auth = await requireAuth(request, env);
  assertNotRestricted(auth.user);
  const body = await readJsonBody(request);
  rejectCloudSaveTampering(body);

  const now = Date.now();
  await ensureUserCloudSaveRows(env.DB, auth.uid, now);
  const cur = await env.DB.prepare("SELECT * FROM user_cloud_saves WHERE user_id = ?").bind(auth.uid).first();

  let selectedBoard = null;
  if ("selectedBoardId" in body) {
    selectedBoard = String(body.selectedBoardId || "").trim().toUpperCase();
    if (!CLOUD_BOARD_THEMES.includes(selectedBoard)) {
      throw new HttpError(400, "Invalid board theme.", "INVALID_BOARD");
    }
    const boardCatalog = await env.DB.prepare("SELECT default_unlocked FROM board_catalog WHERE board_id = ?").bind(selectedBoard).first();
    const boardOwned = await env.DB.prepare("SELECT board_id FROM user_board_inventory WHERE user_id = ? AND board_id = ?")
      .bind(auth.uid, selectedBoard)
      .first();
    if (!boardOwned && Number(boardCatalog?.default_unlocked ?? 0) !== 1) {
      throw new HttpError(403, "Board theme is locked.", "BOARD_LOCKED");
    }
  }

  let selectedToken = null;
  if ("selectedTokenStyle" in body) {
    selectedToken = String(body.selectedTokenStyle || "").trim().toUpperCase();
    if (!CLOUD_TOKEN_STYLES.includes(selectedToken)) {
      throw new HttpError(400, "Invalid token style.", "INVALID_TOKEN_STYLE");
    }
  }

  let preferredColor = null;
  if ("preferredColor" in body) {
    preferredColor = String(body.preferredColor || "").trim().toUpperCase();
    if (!CLOUD_PLAYER_COLORS.includes(preferredColor)) {
      throw new HttpError(400, "Invalid player color.", "INVALID_COLOR");
    }
  }

  let avatarId = null;
  if ("avatarId" in body) {
    avatarId = String(body.avatarId || "").trim().slice(0, 40);
    if (!avatarId) throw new HttpError(400, "avatarId cannot be blank");
    const avatarOwned = await env.DB.prepare("SELECT avatar_id FROM user_avatar_inventory WHERE user_id = ? AND avatar_id = ?")
      .bind(auth.uid, avatarId)
      .first();
    if (!avatarOwned && !CLOUD_FREE_AVATARS.includes(avatarId)) {
      throw new HttpError(403, "Avatar is locked.", "AVATAR_LOCKED");
    }
  }

  let equippedDiceId = null;
  if ("equippedDiceId" in body) {
    equippedDiceId = String(body.equippedDiceId || "").trim();
    if (!equippedDiceId) throw new HttpError(400, "equippedDiceId cannot be blank");
    if (equippedDiceId !== "classic_white") {
      const diceOwned = await env.DB.prepare("SELECT dice_id FROM dice_inventory WHERE user_id = ? AND dice_id = ?")
        .bind(auth.uid, equippedDiceId)
        .first();
      if (!diceOwned) {
        throw new HttpError(403, "Dice skin not owned.", "DICE_NOT_OWNED");
      }
    }
  }

  const nextBoard = selectedBoard ?? cur?.selected_board_id ?? "CLASSIC";
  const nextToken = selectedToken ?? cur?.selected_token_style ?? "CLASSIC_PIN";
  const nextColor = preferredColor ?? cur?.preferred_color ?? "BLUE";
  const nextCount = "onlinePlayerCount" in body
    ? clamp(body.onlinePlayerCount, 2, 4)
    : Number(cur?.online_player_count ?? 4);
  const nextFee = "onlineEntryFee" in body
    ? clamp(body.onlineEntryFee, 1, 1_000_000_000)
    : Number(cur?.online_entry_fee ?? 500);
  const nextVariant = "onlineRuleVariant" in body
    ? String(body.onlineRuleVariant || "CLASSIC").trim().toUpperCase().slice(0, 32) || "CLASSIC"
    : String(cur?.online_rule_variant || "CLASSIC");

  const stmts = [
    env.DB.prepare(
      `UPDATE user_cloud_saves
       SET selected_board_id = ?, selected_token_style = ?, preferred_color = ?,
           online_player_count = ?, online_entry_fee = ?, online_rule_variant = ?,
           save_version = save_version + 1, updated_at = ?
       WHERE user_id = ?`
    ).bind(nextBoard, nextToken, nextColor, nextCount, nextFee, nextVariant, now, auth.uid),
  ];

  const finalAvatar = avatarId ?? auth.user.avatar_id ?? "crown_gold";
  const finalDice = equippedDiceId ?? auth.user.equipped_dice_id ?? "classic_white";
  if (avatarId !== null || equippedDiceId !== null) {
    stmts.push(
      env.DB.prepare("UPDATE users SET avatar_id = ?, equipped_dice_id = ?, updated_at = ? WHERE user_id = ?")
        .bind(finalAvatar, finalDice, now, auth.uid)
    );
    stmts.push(
      env.DB.prepare("UPDATE leaderboard SET avatar_id = ?, updated_at = ? WHERE user_id = ?")
        .bind(finalAvatar, now, auth.uid)
    );
  }
  await env.DB.batch(stmts);

  return jsonResponse(
    {
      saved: true,
      selections: {
        equippedDiceId: finalDice,
        avatarId: finalAvatar,
        selectedBoardId: nextBoard,
        selectedTokenStyle: nextToken,
        preferredColor: nextColor,
        onlinePlayerCount: nextCount,
        onlineEntryFee: nextFee,
        onlineRuleVariant: nextVariant,
      },
    },
    200,
    request,
    env
  );
}

async function handleUpdateCloudProgress(request, env) {
  const auth = await requireAuth(request, env);
  assertNotRestricted(auth.user);
  const body = await readJsonBody(request);
  rejectCloudSaveTampering(body);

  const now = Date.now();
  const today = utcEpochDay(now);
  await ensureUserCloudSaveRows(env.DB, auth.uid, now);
  const cur = await env.DB.prepare("SELECT * FROM user_cloud_saves WHERE user_id = ?").bind(auth.uid).first();

  let reqDay = Number(body.dailyGoalsEpochDay ?? today);
  if (!Number.isFinite(reqDay) || reqDay > today + 1) reqDay = today;
  reqDay = Math.trunc(reqDay);
  const curDay = Number(cur?.daily_goals_epoch_day || 0);

  const incomingRolls = clamp(body.rollsToday ?? 0, 0, 10_000);
  const incomingCaptures = clamp(body.capturesToday ?? 0, 0, 5_000);
  const incomingMatches = clamp(body.matchesToday ?? 0, 0, 1_000);

  let finalDay = curDay;
  let finalRolls = Number(cur?.rolls_today || 0);
  let finalCaptures = Number(cur?.captures_today || 0);
  let finalMatches = Number(cur?.matches_today || 0);

  if (reqDay > curDay) {
    finalDay = reqDay;
    finalRolls = incomingRolls;
    finalCaptures = incomingCaptures;
    finalMatches = incomingMatches;
  } else if (reqDay === curDay) {
    finalDay = curDay;
    finalRolls = Math.max(finalRolls, incomingRolls);
    finalCaptures = Math.max(finalCaptures, incomingCaptures);
    finalMatches = Math.max(finalMatches, incomingMatches);
  }

  const existingFriends = safeJsonParse(cur?.friend_user_ids_json, []).map(String);
  const finalFriends = Array.isArray(body.friendUserIds)
    ? Array.from(new Set(body.friendUserIds.map((v) => String(v || "").trim()).filter(Boolean))).slice(0, 200)
    : existingFriends;

  await env.DB.prepare(
    `UPDATE user_cloud_saves
     SET daily_goals_epoch_day = ?, rolls_today = ?, captures_today = ?, matches_today = ?,
         friend_user_ids_json = ?, save_version = save_version + 1, updated_at = ?
     WHERE user_id = ?`
  )
    .bind(finalDay, finalRolls, finalCaptures, finalMatches, JSON.stringify(finalFriends), now, auth.uid)
    .run();

  const saved = await env.DB.prepare("SELECT * FROM user_cloud_saves WHERE user_id = ?").bind(auth.uid).first();
  return jsonResponse(
    {
      saved: true,
      progress: {
        dailyGoalsEpochDay: Number(saved.daily_goals_epoch_day),
        rollsToday: Number(saved.rolls_today),
        capturesToday: Number(saved.captures_today),
        matchesToday: Number(saved.matches_today),
        friendUserIds: safeJsonParse(saved.friend_user_ids_json, []).map(String),
        saveVersion: Number(saved.save_version),
        updatedAt: Number(saved.updated_at),
      },
    },
    200,
    request,
    env
  );
}

async function handleUnlockAvatar(request, env) {
  const auth = await requireAuth(request, env);
  assertNotRestricted(auth.user);
  await assertMaintenanceNotActive(env.DB, auth);
  const body = await readJsonBody(request);
  const avatarId = String(body.avatarId || "").trim().slice(0, 40);
  const equip = Boolean(body.equip);
  if (!avatarId) throw new HttpError(400, "avatarId is required");

  const now = Date.now();
  await ensureUserCloudSaveRows(env.DB, auth.uid, now);
  const item = await env.DB.prepare("SELECT * FROM avatar_catalog WHERE avatar_id = ?").bind(avatarId).first();
  if (!item || Number(item.enabled) !== 1) throw new HttpError(404, "Avatar unavailable");

  const existing = await env.DB.prepare("SELECT avatar_id FROM user_avatar_inventory WHERE user_id = ? AND avatar_id = ?")
    .bind(auth.uid, avatarId)
    .first();
  if (existing) {
    if (equip) {
      await env.DB.batch([
        env.DB.prepare("UPDATE users SET avatar_id = ?, updated_at = ? WHERE user_id = ?").bind(avatarId, now, auth.uid),
        env.DB.prepare("UPDATE leaderboard SET avatar_id = ?, updated_at = ? WHERE user_id = ?").bind(avatarId, now, auth.uid),
      ]);
    }
    const freshUser = await env.DB.prepare("SELECT * FROM users WHERE user_id = ?").bind(auth.uid).first();
    const wallet = await env.DB.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(auth.uid).first();
    return jsonResponse(
      {
        unlocked: true,
        duplicate: true,
        avatarId,
        user: serializeUser(freshUser, wallet),
        wallet: serializeWallet(wallet, freshUser),
      },
      200,
      request,
      env
    );
  }

  const price = Math.max(0, Number(item.price || 0));
  const currency = String(item.currency || "FREE").toUpperCase();
  const invStmt = env.DB.prepare(
    `INSERT OR IGNORE INTO user_avatar_inventory (user_id, avatar_id, currency_spent, amount_spent, acquired_at)
     VALUES (?, ?, ?, ?, ?)`
  ).bind(auth.uid, avatarId, currency, price, now);

  if (currency === "FREE" || price === 0) {
    const stmts = [invStmt];
    if (equip) {
      stmts.push(env.DB.prepare("UPDATE users SET avatar_id = ?, updated_at = ? WHERE user_id = ?").bind(avatarId, now, auth.uid));
      stmts.push(env.DB.prepare("UPDATE leaderboard SET avatar_id = ?, updated_at = ? WHERE user_id = ?").bind(avatarId, now, auth.uid));
    }
    await env.DB.batch(stmts);
    const freshUser = await env.DB.prepare("SELECT * FROM users WHERE user_id = ?").bind(auth.uid).first();
    const wallet = await env.DB.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(auth.uid).first();
    return jsonResponse(
      {
        unlocked: true,
        duplicate: false,
        avatarId,
        user: serializeUser(freshUser, wallet),
        wallet: serializeWallet(wallet, freshUser),
      },
      200,
      request,
      env
    );
  }

  const result = await applyAtomicEconomyUpdate(env.DB, {
    userId: auth.uid,
    coinDelta: currency === "COINS" ? -price : 0,
    spentGemDelta: currency === "DIAMONDS" ? price : 0,
    txId: `avatar_buy_${avatarId}_${auth.uid}`,
    txKind: "DICE_PURCHASE",
    txCurrency: currency,
    txAmount: -price,
    txDescription: `Unlocked Avatar: ${item.label}`,
    referenceId: avatarId,
    extraUserSets: equip ? { avatar_id: avatarId } : {},
    extraStatements: [invStmt],
  });

  return jsonResponse(
    {
      unlocked: true,
      duplicate: false,
      avatarId,
      user: serializeUser(result.user, result.wallet),
      wallet: serializeWallet(result.wallet, result.user),
    },
    200,
    request,
    env
  );
}

async function handleUnlockBoard(request, env) {
  const auth = await requireAuth(request, env);
  assertNotRestricted(auth.user);
  await assertMaintenanceNotActive(env.DB, auth);
  const body = await readJsonBody(request);
  const boardId = String(body.boardId || "").trim().toUpperCase().slice(0, 40);
  const equip = Boolean(body.equip);
  if (!boardId) throw new HttpError(400, "boardId is required");

  const now = Date.now();
  await ensureUserCloudSaveRows(env.DB, auth.uid, now);
  const item = await env.DB.prepare("SELECT * FROM board_catalog WHERE board_id = ?").bind(boardId).first();
  if (!item || Number(item.enabled) !== 1) throw new HttpError(404, "Board unavailable");

  const existing = await env.DB.prepare("SELECT board_id FROM user_board_inventory WHERE user_id = ? AND board_id = ?")
    .bind(auth.uid, boardId)
    .first();
  if (existing) {
    if (equip) {
      await env.DB.prepare(
        "UPDATE user_cloud_saves SET selected_board_id = ?, save_version = save_version + 1, updated_at = ? WHERE user_id = ?"
      )
        .bind(boardId, now, auth.uid)
        .run();
    }
    const wallet = await env.DB.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(auth.uid).first();
    return jsonResponse(
      {
        unlocked: true,
        duplicate: true,
        boardId,
        user: serializeUser(auth.user, wallet),
        wallet: serializeWallet(wallet, auth.user),
      },
      200,
      request,
      env
    );
  }

  const price = Math.max(0, Number(item.price || 0));
  const currency = String(item.currency || "FREE").toUpperCase();
  const invStmt = env.DB.prepare(
    `INSERT OR IGNORE INTO user_board_inventory (user_id, board_id, currency_spent, amount_spent, acquired_at)
     VALUES (?, ?, ?, ?, ?)`
  ).bind(auth.uid, boardId, currency, price, now);

  if (currency === "FREE" || price === 0) {
    const stmts = [invStmt];
    if (equip) {
      stmts.push(
        env.DB.prepare(
          "UPDATE user_cloud_saves SET selected_board_id = ?, save_version = save_version + 1, updated_at = ? WHERE user_id = ?"
        ).bind(boardId, now, auth.uid)
      );
    }
    await env.DB.batch(stmts);
    const wallet = await env.DB.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(auth.uid).first();
    return jsonResponse(
      {
        unlocked: true,
        duplicate: false,
        boardId,
        user: serializeUser(auth.user, wallet),
        wallet: serializeWallet(wallet, auth.user),
      },
      200,
      request,
      env
    );
  }

  const extraStmts = [invStmt];
  if (equip) {
    extraStmts.push(
      env.DB.prepare(
        "UPDATE user_cloud_saves SET selected_board_id = ?, save_version = save_version + 1, updated_at = ? WHERE user_id = ?"
      ).bind(boardId, now, auth.uid)
    );
  }
  const result = await applyAtomicEconomyUpdate(env.DB, {
    userId: auth.uid,
    coinDelta: currency === "COINS" ? -price : 0,
    spentGemDelta: currency === "DIAMONDS" ? price : 0,
    txId: `board_buy_${boardId}_${auth.uid}`,
    txKind: "DICE_PURCHASE",
    txCurrency: currency,
    txAmount: -price,
    txDescription: `Unlocked Board: ${item.title}`,
    referenceId: boardId,
    extraStatements: extraStmts,
  });

  return jsonResponse(
    {
      unlocked: true,
      duplicate: false,
      boardId,
      user: serializeUser(result.user, result.wallet),
      wallet: serializeWallet(result.wallet, result.user),
    },
    200,
    request,
    env
  );
}

// 5. LEADERBOARD, GAME SETTINGS, REPORTS & TOURNAMENTS
function serializeLeaderboardRow(row) {
  if (!row) return null;
  const wins = Number(row.wins || 0);
  const losses = Number(row.losses || 0);
  const gamesPlayed = Number(row.games_played || 0);
  const winRate = gamesPlayed > 0 ? Math.round((wins / gamesPlayed) * 1000) / 10 : 0;
  return {
    rank: Number(row.rank_num || 0),
    userId: row.user_id,
    username: row.username || "Player",
    avatarId: row.avatar_id || "crown_gold",
    photoUrl: row.photo_url || "",
    countryCode: row.country_code || "US",
    coins: Number(row.coins || 0),
    wins,
    losses,
    gamesPlayed,
    winStreak: Number(row.win_streak || 0),
    winRate,
    visibility: row.visibility || "PUBLIC",
    updatedAt: Number(row.updated_at || 0),
  };
}

async function handleGetLeaderboard(request, env) {
  const auth = await requireAuth(request, env);
  const url = new URL(request.url);
  const limit = clamp(url.searchParams.get("limit") ?? 50, 1, 100);
  const offset = clamp(url.searchParams.get("offset") ?? 0, 0, 10_000);

  const rankedCte = `
    WITH ranked AS (
      SELECT
        u.user_id AS user_id,
        COALESCE(NULLIF(u.username, ''), NULLIF(l.username, ''), 'Player') AS username,
        COALESCE(NULLIF(u.avatar_id, ''), NULLIF(l.avatar_id, ''), 'crown_gold') AS avatar_id,
        COALESCE(NULLIF(u.photo_url, ''), NULLIF(l.photo_url, ''), '') AS photo_url,
        COALESCE(NULLIF(u.country_code, ''), NULLIF(l.country_code, ''), 'US') AS country_code,
        CAST(u.coins AS INTEGER) AS coins,
        CAST(u.wins AS INTEGER) AS wins,
        CAST(u.losses AS INTEGER) AS losses,
        CAST(u.games_played AS INTEGER) AS games_played,
        CAST(u.win_streak AS INTEGER) AS win_streak,
        COALESCE(l.visibility, 'PUBLIC') AS visibility,
        COALESCE(u.updated_at, l.updated_at, 0) AS updated_at,
        ROW_NUMBER() OVER (
          ORDER BY
            u.wins DESC,
            (CASE WHEN u.games_played > 0 THEN CAST(u.wins AS REAL) / u.games_played ELSE 0.0 END) DESC,
            u.games_played DESC,
            u.coins DESC,
            u.user_id ASC
        ) AS rank_num
      FROM users u
      LEFT JOIN leaderboard l ON l.user_id = u.user_id
      WHERE u.banned = 0
        AND LOWER(COALESCE(u.status, 'active')) = 'active'
        AND (l.visibility IS NULL OR l.visibility = 'PUBLIC')
    )
  `;

  const [rowsRes, countRow, myRow] = await Promise.all([
    env.DB.prepare(`${rankedCte} SELECT * FROM ranked ORDER BY rank_num ASC LIMIT ? OFFSET ?`)
      .bind(limit, offset)
      .all(),
    env.DB.prepare(`${rankedCte} SELECT COUNT(*) AS total_count FROM ranked`).first(),
    env.DB.prepare(`${rankedCte} SELECT * FROM ranked WHERE user_id = ?`).bind(auth.uid).first(),
  ]);

  const serialized = (rowsRes.results || []).map(serializeLeaderboardRow);
  const totalCount = Number(countRow?.total_count || serialized.length);
  const hasMore = offset + serialized.length < totalCount;
  const serializedMe = serializeLeaderboardRow(myRow);

  return jsonResponse(
    {
      entries: serialized,
      players: serialized,
      totalCount,
      limit,
      offset,
      hasMore,
      myRank: serializedMe ? serializedMe.rank : null,
      myEntry: serializedMe,
    },
    200,
    request,
    env
  );
}

async function handleGetMaintenanceStatus(request, env) {
  const db = requireDatabase(env);
  const settings = await getSettings(db);
  return jsonResponse(serializeMaintenanceState(settings, Date.now()), 200, request, env);
}

async function handleGetGameSettings(request, env, extraFields = {}) {
  const auth = await requireAuth(request, env);
  const settings = await getSettings(env.DB);
  const tierRows = await getEntryFeeTiers(env.DB, { includeDisabled: false });
  const levelProgress = computePlayerLevelProgress(auth.user);
  const now = Date.now();
  const maint = serializeMaintenanceState(settings, now);
  return jsonResponse(
    {
      startingCoins: Number(settings.starting_coins),
      dailyRewardCoins: Number(settings.daily_reward_coins),
      winRewardCoins: Number(settings.win_reward_coins),
      entryFeeDefault: Number(settings.entry_fee_default),
      commissionPercent: Number(settings.commission_percent),
      rankShares3P: JSON.parse(settings.rank_shares_3p_json || "[70,30,0]"),
      rankShares4P: normalize4PShares(JSON.parse(settings.rank_shares_4p_json || "[70,15,10,5]")),
      maintenanceMode: maint.maintenanceMode,
      maintenanceEstimatedMinutes: maint.estimatedMinutes,
      maintenanceMessage: maint.notice,
      maintenanceTitle: maint.title,
      maintenanceDescription: maint.description,
      maintenanceStartedAtEpochMs: maint.startedAtEpochMs,
      maintenanceEndEpochMs: maint.endEpochMs,
      maintenance: maint,
      serverTimeMs: now,
      entryFeeTiers: tierRows.map((r) => serializeEntryFeeTier(r, levelProgress.level, Number(auth.user.coins))),
      updatedAt: Number(settings.updated_at),
      ...extraFields,
    },
    200,
    request,
    env
  );
}

async function handleGetEntryFeeTiers(request, env) {
  const auth = await requireAuth(request, env);
  const tierRows = await getEntryFeeTiers(env.DB, { includeDisabled: false });
  const levelProgress = computePlayerLevelProgress(auth.user);
  const coins = Number(auth.user.coins);
  const serialized = tierRows.map((r) => serializeEntryFeeTier(r, levelProgress.level, coins));
  const nextUnlockTier = serialized.find((t) => !t.unlocked && t.enabled) || null;
  return jsonResponse(
    {
      tiers: serialized,
      playerProgress: levelProgress,
      playerCoins: coins,
      nextUnlockTier,
    },
    200,
    request,
    env
  );
}

async function handleAdminEntryFeeTiers(request, env, tierId = "") {
  const adminAuth = await requireAdmin(request, env);
  await ensureEntryFeeSchema(env.DB);

  if (request.method === "GET") {
    const tierRows = await getEntryFeeTiers(env.DB, { includeDisabled: true });
    const logsRes = await env.DB.prepare(
      "SELECT * FROM admin_logs WHERE action = 'UPDATE_ENTRY_FEE_TIER' ORDER BY created_at DESC LIMIT 40"
    ).all();
    return jsonResponse(
      {
        tiers: tierRows.map((r) => serializeEntryFeeTier(r)),
        logs: logsRes.results || [],
      },
      200,
      request,
      env
    );
  }

  const cleanTierId = String(tierId || "").trim();
  if (!cleanTierId) throw new HttpError(400, "tierId is required");
  const existing = await env.DB.prepare("SELECT * FROM entry_fee_tiers WHERE tier_id = ?")
    .bind(cleanTierId)
    .first();
  if (!existing) throw new HttpError(404, "Entry Fee tier not found");

  const body = await readJsonBody(request);
  const nextEnabled = body.enabled !== undefined ? (body.enabled ? 1 : 0) : Number(existing.enabled);
  const nextRequiredLevel = body.requiredLevel !== undefined
    ? clamp(body.requiredLevel, 1, 100)
    : Number(existing.required_level);
  const nextEntryFee = body.entryFee !== undefined
    ? Math.trunc(Number(body.entryFee))
    : Number(existing.entry_fee);
  if (!Number.isInteger(nextEntryFee) || nextEntryFee <= 0 || nextEntryFee > MAX_ENTRY_FEE_LIMIT) {
    throw new HttpError(400, `entryFee must be a positive integer between 1 and ${MAX_ENTRY_FEE_LIMIT.toLocaleString("en-US")}`, "INVALID_ENTRY_FEE");
  }
  if (nextEntryFee !== Number(existing.entry_fee)) {
    const conflict = await env.DB.prepare(
      "SELECT tier_id FROM entry_fee_tiers WHERE entry_fee = ? AND tier_id != ?"
    )
      .bind(nextEntryFee, cleanTierId)
      .first();
    if (conflict) {
      throw new HttpError(409, `Entry Fee ${nextEntryFee} is already assigned to tier ${conflict.tier_id}`, "DUPLICATE_ENTRY_FEE");
    }
  }
  const nextFeePct = body.platformFeePercent !== undefined
    ? clamp(body.platformFeePercent, 0, 50)
    : Number(existing.platform_fee_percent);
  const nextWinnerPct = 100 - nextFeePct;
  const totalPot2P = nextEntryFee * 2;
  const nextPlatformFee = Math.floor((totalPot2P * nextFeePct) / 100);
  const nextWinnerReward = totalPot2P - nextPlatformFee;
  const now = Date.now();

  await env.DB.prepare(
    `UPDATE entry_fee_tiers SET
      required_level = ?, entry_fee = ?, winner_reward = ?, platform_fee = ?,
      platform_fee_percent = ?, winner_reward_percent = ?, enabled = ?,
      updated_by = ?, updated_at = ?
     WHERE tier_id = ?`
  )
    .bind(
      nextRequiredLevel,
      nextEntryFee,
      nextWinnerReward,
      nextPlatformFee,
      nextFeePct,
      nextWinnerPct,
      nextEnabled,
      adminAuth.uid,
      now,
      cleanTierId
    )
    .run();

  await writeAdminAuditLog(
    env.DB,
    adminAuth,
    "UPDATE_ENTRY_FEE_TIER",
    cleanTierId,
    `Level ${nextRequiredLevel}`,
    `fee=${existing.entry_fee}->${nextEntryFee}, lvl=${existing.required_level}->${nextRequiredLevel}, feePct=${existing.platform_fee_percent}->${nextFeePct}%, enabled=${existing.enabled}->${nextEnabled}`
  );

  const updated = await env.DB.prepare("SELECT * FROM entry_fee_tiers WHERE tier_id = ?")
    .bind(cleanTierId)
    .first();
  return jsonResponse({ tier: serializeEntryFeeTier(updated) }, 200, request, env);
}

async function handleCreateReport(request, env) {
  const auth = await requireAuth(request, env);
  assertNotRestricted(auth.user);
  const body = await readJsonBody(request);
  const targetUid = String(body.targetUid || "").trim();
  const reason = String(body.reason || "").trim().slice(0, 80);
  const details = String(body.details || "").trim().slice(0, 400);
  const roomId = String(body.roomId || "").trim().slice(0, 64);
  if (!targetUid || !reason) throw new HttpError(400, "targetUid and reason are required");

  const target = await env.DB.prepare("SELECT username FROM users WHERE user_id = ?").bind(targetUid).first();
  const id = randomId("rep");
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO reports (id, reporter_uid, reporter_name, target_uid, target_name, room_id, reason, details, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)`
  )
    .bind(id, auth.uid, auth.user.username, targetUid, target ? target.username : String(body.targetName || ""), roomId, reason, details, now, now)
    .run();

  return jsonResponse({ id, status: "OPEN", createdAt: now }, 201, request, env);
}

async function handleListTournaments(request, env) {
  await requireAuth(request, env);
  const tournaments = await env.DB.prepare("SELECT * FROM tournaments ORDER BY starts_at_epoch_ms ASC").all();
  const participants = await env.DB.prepare("SELECT tournament_id, user_id FROM tournament_participants").all();
  const map = new Map();
  for (const p of participants.results || []) {
    if (!map.has(p.tournament_id)) map.set(p.tournament_id, []);
    map.get(p.tournament_id).push(p.user_id);
  }
  const items = (tournaments.results || []).map((t) => ({
    id: t.id,
    title: t.title,
    description: t.description,
    entryFee: Number(t.entry_fee),
    prizePool: Number(t.prize_pool),
    maxParticipants: Number(t.max_participants),
    participantUids: map.get(t.id) || [],
    status: t.status,
    startsAtEpochMs: Number(t.starts_at_epoch_ms),
    createdByUid: t.created_by_uid,
    createdAt: Number(t.created_at),
    updatedAt: Number(t.updated_at),
  }));
  return jsonResponse({ tournaments: items }, 200, request, env);
}

async function handleJoinTournament(request, env, tournamentId, join = true) {
  const auth = await requireAuth(request, env);
  assertNotRestricted(auth.user);
  await assertMaintenanceNotActive(env.DB, auth);
  const t = await env.DB.prepare("SELECT * FROM tournaments WHERE id = ?").bind(tournamentId).first();
  if (!t) throw new HttpError(404, "Tournament not found");
  if (t.status !== "UPCOMING" && t.status !== "ACTIVE") {
    throw new HttpError(400, "Tournament is not open");
  }

  const countRow = await env.DB.prepare("SELECT COUNT(*) as c FROM tournament_participants WHERE tournament_id = ?")
    .bind(tournamentId)
    .first();
  const count = Number(countRow ? countRow.c : 0);
  const already = await env.DB.prepare("SELECT user_id FROM tournament_participants WHERE tournament_id = ? AND user_id = ?")
    .bind(tournamentId, auth.uid)
    .first();

  const fee = Number(t.entry_fee);
  if (join) {
    if (already) return jsonResponse({ joined: true }, 200, request, env);
    if (count >= Number(t.max_participants)) throw new HttpError(409, "Tournament is full");

    const now = Date.now();
    const joinStmt = env.DB.prepare(
      "INSERT INTO tournament_participants (tournament_id, user_id, joined_at) VALUES (?, ?, ?)"
    ).bind(tournamentId, auth.uid, now);
    if (fee > 0) {
      await applyAtomicEconomyUpdate(env.DB, {
        userId: auth.uid,
        coinDelta: -fee,
        txId: `tjoin_${tournamentId}_${auth.uid}_${now}`,
        txKind: "TOURNAMENT_ENTRY",
        txCurrency: "COINS",
        txAmount: -fee,
        txDescription: `Joined tournament: ${t.title}`,
        referenceId: tournamentId,
        extraStatements: [joinStmt],
      });
    } else {
      await joinStmt.run();
    }
    return jsonResponse({ joined: true }, 200, request, env);
  } else {
    if (!already) return jsonResponse({ left: true }, 200, request, env);
    const now = Date.now();
    const leaveStmt = env.DB.prepare("DELETE FROM tournament_participants WHERE tournament_id = ? AND user_id = ?")
      .bind(tournamentId, auth.uid);
    if (fee > 0 && t.status === "UPCOMING") {
      await applyAtomicEconomyUpdate(env.DB, {
        userId: auth.uid,
        coinDelta: fee,
        txId: `tleave_${tournamentId}_${auth.uid}_${now}`,
        txKind: "MATCH_REFUND",
        txCurrency: "COINS",
        txAmount: fee,
        txDescription: `Left tournament refund: ${t.title}`,
        referenceId: tournamentId,
        extraStatements: [leaveStmt],
      });
    } else {
      await leaveStmt.run();
    }
    return jsonResponse({ left: true }, 200, request, env);
  }
}

// 6. ONLINE MULTIPLAYER ROOMS & MATCH SETTLEMENT
async function handleListRooms(request, env, mode) {
  const auth = await requireAuth(request, env);
  if (mode === "waiting") {
    const rows = await env.DB.prepare(
      "SELECT * FROM rooms WHERE visibility = 'PUBLIC' AND status = 'WAITING' ORDER BY updated_at DESC LIMIT 25"
    ).all();
    return jsonResponse({ rooms: (rows.results || []).map(serializeRoom) }, 200, request, env);
  }
  const likePattern = `%"${String(auth.uid || "").replace(/[%_\\]/g, "")}"%`;
  const rows = await env.DB.prepare(
    "SELECT * FROM rooms WHERE status IN ('WAITING', 'PLAYING') AND member_uids_json LIKE ? ORDER BY updated_at DESC LIMIT 40"
  )
    .bind(likePattern)
    .all();
  const mine = (rows.results || [])
    .filter((r) => {
      try {
        const members = JSON.parse(r.member_uids_json || "[]");
        return Array.isArray(members) && members.includes(auth.uid);
      } catch {
        return false;
      }
    })
    .map(serializeRoom);
  return jsonResponse({ rooms: mine }, 200, request, env);
}

async function handleGetRoom(request, env, roomId) {
  const auth = await requireAuth(request, env);
  const row = await env.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(roomId).first();
  if (!row) throw new HttpError(404, "Room not found");
  const members = JSON.parse(row.member_uids_json || "[]");
  if (row.visibility !== "PUBLIC" && !members.includes(auth.uid) && !auth.isAdmin) {
    throw new HttpError(403, "Private room access denied");
  }
  return jsonResponse({ room: serializeRoom(row) }, 200, request, env);
}

function generateRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let code = "";
  for (let i = 0; i < 6; i++) code += chars[bytes[i] % chars.length];
  return code;
}

async function handleCreateRoom(request, env) {
  const auth = await requireAuth(request, env);
  assertNotRestricted(auth.user);
  await assertMaintenanceNotActive(env.DB, auth);
  await assertMinimumAppVersion(request, env, auth);
  const body = await readJsonBody(request);
  const settings = await getSettings(env.DB);

  // STRICT SECURITY: Never allow client-submitted custom entry fees, reward overrides, or level claims
  if (
    body.customEntryFee !== undefined ||
    body.winnerReward !== undefined ||
    body.platformFee !== undefined ||
    body.requiredLevel !== undefined ||
    body.level !== undefined
  ) {
    throw new HttpError(400, "Custom Entry Fee or reward/level overrides are forbidden.", "CUSTOM_ENTRY_FEE_FORBIDDEN");
  }

  await ensureEntryFeeSchema(env.DB);
  const requestedTierId = String(body.tierId || "").trim();
  const hasExplicitEntryFee = body.entryFee !== undefined && body.entryFee !== null;
  const tier = await resolveValidatedEntryFeeTier(env.DB, {
    tierId: requestedTierId,
    entryFee: requestedTierId ? null : (hasExplicitEntryFee ? body.entryFee : settings.entry_fee_default),
    requireEnabled: true,
  });

  // If both tierId and entryFee were sent, reject any mismatch attempt
  if (requestedTierId && hasExplicitEntryFee && Number(body.entryFee) !== Number(tier.entry_fee)) {
    throw new HttpError(400, "Entry Fee does not match selected tier.", "INVALID_ENTRY_FEE");
  }

  const playerLevel = computePlayerLevelProgress(auth.user).level;
  const requiredLevel = Number(tier.required_level);
  if (playerLevel < requiredLevel) {
    throw new HttpError(
      403,
      `Level ${requiredLevel} required to play ${Number(tier.entry_fee).toLocaleString("en-US")} coin matches (Your level: ${playerLevel}).`,
      "LEVEL_LOCKED"
    );
  }

  const visibility = body.visibility === "PRIVATE" ? "PRIVATE" : "PUBLIC";
  const maxPlayers = [2, 3, 4].includes(Number(body.maxPlayers)) ? Number(body.maxPlayers) : 4;
  const entryFee = Number(tier.entry_fee);
  const commission = maxPlayers === 4
    ? 0
    : clamp(Number(tier.platform_fee_percent ?? settings.commission_percent ?? 5), 0, 50);
  const totalPot = entryFee * maxPlayers;
  const platformFeeAmount = maxPlayers === 4 ? 0 : Math.floor((totalPot * commission) / 100);
  const ruleVariant = ["CLASSIC", "RUSH", "ONE_KILL_WIN", "QUICK", "POPULAR", "MASK"].includes(body.ruleVariant)
    ? body.ruleVariant
    : "CLASSIC";

  const authCoins = Number(auth.user.coins || 0);
  if (authCoins < entryFee) {
    throw new HttpError(
      400,
      `Not enough coins for ${entryFee.toLocaleString("en-US")} entry fee (Balance: ${authCoins.toLocaleString("en-US")}).`,
      "INSUFFICIENT_COINS"
    );
  }

  const roomId = randomId("room");
  const roomCode = generateRoomCode();
  const now = Date.now();
  const colorSlot = 0;

  const insertRoomStmt = env.DB.prepare(
    `INSERT INTO rooms (
      id, room_code, host_uid, visibility, status, max_players, entry_fee, prize_pool,
      member_uids_json, player_names_json, player_colors_json, player_avatars_json,
      player_countries_json, player_coins_json, player_dice_skins_json,
      rule_variant, commission_percent, tier_id, required_level, platform_fee_amount,
      version, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'WAITING', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
  ).bind(
    roomId,
    roomCode,
    auth.uid,
    visibility,
    maxPlayers,
    entryFee,
    entryFee,
    JSON.stringify([auth.uid]),
    JSON.stringify({ [auth.uid]: auth.user.username }),
    JSON.stringify({ [auth.uid]: colorSlot }),
    JSON.stringify({ [auth.uid]: auth.user.avatar_id }),
    JSON.stringify({ [auth.uid]: auth.user.country_code }),
    JSON.stringify({ [auth.uid]: Math.max(0, authCoins - entryFee) }),
    JSON.stringify({ [auth.uid]: auth.user.equipped_dice_id }),
    ruleVariant,
    commission,
    tier.tier_id,
    requiredLevel,
    platformFeeAmount,
    now,
    now
  );

  const ecoRes = await applyAtomicEconomyUpdate(env.DB, {
    userId: auth.uid,
    coinDelta: -entryFee,
    txId: `entry_${roomId}_${auth.uid}`,
    txKind: "MATCH_ENTRY",
    txCurrency: "COINS",
    txAmount: -entryFee,
    txDescription: `Joined ${visibility} Room #${roomCode} (Lv.${requiredLevel} tier)`,
    referenceId: roomId,
    extraStatements: [insertRoomStmt],
  });

  const roomRow = await env.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(roomId).first();
  const postCoins = Number(ecoRes.user?.coins ?? Math.max(0, authCoins - entryFee));
  return jsonResponse(
    {
      room: serializeRoom(roomRow),
      tier: serializeEntryFeeTier(tier, playerLevel, postCoins),
      user: serializeUser(ecoRes.user, ecoRes.wallet),
      wallet: serializeWallet(ecoRes.wallet, ecoRes.user),
    },
    201,
    request,
    env
  );
}

async function handleJoinRoom(request, env) {
  const auth = await requireAuth(request, env);
  assertNotRestricted(auth.user);
  await assertMaintenanceNotActive(env.DB, auth);
  await assertMinimumAppVersion(request, env, auth);
  const body = await readJsonBody(request);
  const roomIdParam = String(body.roomId || "").trim();
  const roomCodeParam = String(body.roomCode || "").trim().toUpperCase();

  let room = null;
  if (roomIdParam) {
    room = await env.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(roomIdParam).first();
  } else if (roomCodeParam) {
    room = await env.DB.prepare("SELECT * FROM rooms WHERE room_code = ?").bind(roomCodeParam).first();
  }
  if (!room) throw new HttpError(404, "Room not found");
  if (room.status !== "WAITING") throw new HttpError(409, "Match already started or closed");

  const members = JSON.parse(room.member_uids_json || "[]");
  if (members.includes(auth.uid)) {
    const curWallet = await env.DB.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(auth.uid).first();
    return jsonResponse(
      {
        room: serializeRoom(room),
        user: serializeUser(auth.user, curWallet),
        wallet: serializeWallet(curWallet, auth.user),
      },
      200,
      request,
      env
    );
  }
  if (members.length >= Number(room.max_players)) throw new HttpError(409, "Room is full");

  const entryFee = Number(room.entry_fee);
  await ensureEntryFeeSchema(env.DB);
  let requiredLevel = Number(room.required_level || 1);
  if (entryFee > 0) {
    const matchedTier = room.tier_id
      ? await env.DB.prepare("SELECT * FROM entry_fee_tiers WHERE tier_id = ?").bind(room.tier_id).first()
      : await env.DB.prepare("SELECT * FROM entry_fee_tiers WHERE entry_fee = ?").bind(entryFee).first();
    if (matchedTier) {
      if (Number(matchedTier.enabled) !== 1) {
        throw new HttpError(403, "This Entry Fee tier is currently disabled.", "TIER_DISABLED");
      }
      requiredLevel = Math.max(requiredLevel, Number(matchedTier.required_level || 1));
    }
  }

  // Strictly enforce authenticated user's authoritative D1 level before joining
  const playerLevel = computePlayerLevelProgress(auth.user).level;
  if (playerLevel < requiredLevel) {
    throw new HttpError(
      403,
      `Level ${requiredLevel} required to join this room (Your level: ${playerLevel}).`,
      "LEVEL_LOCKED"
    );
  }

  const authCoins = Number(auth.user.coins || 0);
  if (entryFee > 0 && authCoins < entryFee) {
    throw new HttpError(
      400,
      `Not enough coins for ${entryFee.toLocaleString("en-US")} entry fee (Balance: ${authCoins.toLocaleString("en-US")}).`,
      "INSUFFICIENT_COINS"
    );
  }

  // Idempotency guard against concurrent duplicate entry deductions
  const txId = `entry_${room.id}_${auth.uid}`;
  const existingTx = entryFee > 0
    ? await env.DB.prepare("SELECT id FROM transactions WHERE id = ?").bind(txId).first()
    : null;
  if (existingTx) {
    const latestRoom = await env.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(room.id).first();
    const curWallet = await env.DB.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(auth.uid).first();
    return jsonResponse(
      {
        room: serializeRoom(latestRoom),
        duplicate: true,
        user: serializeUser(auth.user, curWallet),
        wallet: serializeWallet(curWallet, auth.user),
      },
      200,
      request,
      env
    );
  }

  const playerNames = JSON.parse(room.player_names_json || "{}");
  const playerColors = JSON.parse(room.player_colors_json || "{}");
  const playerAvatars = JSON.parse(room.player_avatars_json || "{}");
  const playerCountries = JSON.parse(room.player_countries_json || "{}");
  const playerCoins = JSON.parse(room.player_coins_json || "{}");
  const playerDiceSkins = JSON.parse(room.player_dice_skins_json || "{}");

  const usedColors = new Set(Object.values(playerColors).map(Number));
  const colorSlot = [0, 1, 2, 3].find((c) => !usedColors.has(c)) ?? members.length;

  members.push(auth.uid);
  playerNames[auth.uid] = auth.user.username;
  playerColors[auth.uid] = colorSlot;
  playerAvatars[auth.uid] = auth.user.avatar_id;
  playerCountries[auth.uid] = auth.user.country_code;
  playerCoins[auth.uid] = Math.max(0, authCoins - entryFee);
  playerDiceSkins[auth.uid] = auth.user.equipped_dice_id;

  const now = Date.now();
  const nextPrizePool = Number(room.prize_pool) + entryFee;
  const shouldAutoStart = body.autoStart === true && members.length >= Number(room.max_players);
  const nextStatus = shouldAutoStart ? "PLAYING" : "WAITING";
  const nextActionText = shouldAutoStart
    ? `${auth.user.username} joined! Match started.`
    : String(room.last_action_text || "");
  const updateRoomStmt = env.DB.prepare(
    `UPDATE rooms SET
      status = ?, prize_pool = ?, member_uids_json = ?, player_names_json = ?, player_colors_json = ?,
      player_avatars_json = ?, player_countries_json = ?, player_coins_json = ?,
      player_dice_skins_json = ?, last_action_text = ?, version = version + 1, updated_at = ?
     WHERE id = ? AND version = ? AND status = 'WAITING'`
  ).bind(
    nextStatus,
    nextPrizePool,
    JSON.stringify(members),
    JSON.stringify(playerNames),
    JSON.stringify(playerColors),
    JSON.stringify(playerAvatars),
    JSON.stringify(playerCountries),
    JSON.stringify(playerCoins),
    JSON.stringify(playerDiceSkins),
    nextActionText,
    now,
    room.id,
    Number(room.version)
  );

  let updatedUser = auth.user;
  let updatedWallet = null;
  if (entryFee > 0) {
    // Deduct FIRST with deterministic txId PK and execute conditional room update in same atomic batch
    let ecoRes;
    try {
      ecoRes = await applyAtomicEconomyUpdate(env.DB, {
        userId: auth.uid,
        coinDelta: -entryFee,
        txId,
        txKind: "MATCH_ENTRY",
        txCurrency: "COINS",
        txAmount: -entryFee,
        txDescription: `Joined Room #${room.room_code}`,
        referenceId: room.id,
        extraStatements: [updateRoomStmt],
      });
    } catch (err) {
      if (String(err?.message || "").includes("UNIQUE constraint")) {
        const latestRoom = await env.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(room.id).first();
        if (latestRoom && JSON.parse(latestRoom.member_uids_json || "[]").includes(auth.uid)) {
          const freshUser = await env.DB.prepare("SELECT * FROM users WHERE user_id = ?").bind(auth.uid).first();
          const freshWallet = await env.DB.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(auth.uid).first();
          return jsonResponse(
            {
              room: serializeRoom(latestRoom),
              duplicate: true,
              user: serializeUser(freshUser || auth.user, freshWallet),
              wallet: serializeWallet(freshWallet, freshUser || auth.user),
            },
            200,
            request,
            env
          );
        }
        throw new HttpError(409, "Entry fee already processed for this room", "DUPLICATE_ENTRY");
      }
      throw err;
    }
    updatedUser = ecoRes.user || auth.user;
    updatedWallet = ecoRes.wallet;
    const roomBatchResult = ecoRes.batchResults?.[ecoRes.batchResults.length - 1];
    if (!roomBatchResult?.meta || roomBatchResult.meta.changes !== 1) {
      // Room version changed concurrently — immediately refund atomically so coins are never lost
      await applyAtomicEconomyUpdate(env.DB, {
        userId: auth.uid,
        coinDelta: entryFee,
        txId: `refund_race_${room.id}_${auth.uid}_${now}`,
        txKind: "MATCH_REFUND",
        txCurrency: "COINS",
        txAmount: entryFee,
        txDescription: `Auto-refund: concurrent join conflict #${room.room_code}`,
        referenceId: room.id,
      });
      throw new HttpError(409, "Room updated concurrently, please retry", "ROOM_CONCURRENCY_CONFLICT");
    }
  } else {
    const res = await updateRoomStmt.run();
    if (!res.meta || res.meta.changes !== 1) {
      throw new HttpError(409, "Room updated concurrently, please retry", "ROOM_CONCURRENCY_CONFLICT");
    }
    updatedWallet = await env.DB.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(auth.uid).first();
  }

  const freshRoom = await env.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(room.id).first();
  return jsonResponse(
    {
      room: serializeRoom(freshRoom),
      user: serializeUser(updatedUser, updatedWallet),
      wallet: serializeWallet(updatedWallet, updatedUser),
    },
    200,
    request,
    env
  );
}

async function handleRoomStateUpdate(request, env, roomId, action) {
  const auth = await requireAuth(request, env);
  assertNotRestricted(auth.user);
  await assertMaintenanceNotActive(env.DB, auth);
  const body = await readJsonBody(request);
  const room = await env.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(roomId).first();
  if (!room) throw new HttpError(404, "Room not found");

  const members = JSON.parse(room.member_uids_json || "[]");
  if (!members.includes(auth.uid)) throw new HttpError(403, "Not a participant in this room");

  const now = Date.now();
  if (action === "start") {
    const canStartAsMember = room.host_uid === auth.uid || members.length >= Number(room.max_players || 2);
    if (!canStartAsMember) throw new HttpError(403, "Only host can start the room");
    if (room.status === "PLAYING" || room.status === "FINISHED") {
      const curWallet = await env.DB.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(auth.uid).first();
      return jsonResponse(
        {
          room: serializeRoom(room),
          user: serializeUser(auth.user, curWallet),
          wallet: serializeWallet(curWallet, auth.user),
        },
        200,
        request,
        env
      );
    }
    if (room.status !== "WAITING") throw new HttpError(409, "Room already started or closed");
    if (members.length < 2) throw new HttpError(400, "At least 2 players required");
    const actualPlayers = Math.max(2, Math.min(4, members.length));
    const commission = actualPlayers === 4 ? 0 : clamp(Number(room.commission_percent ?? 5), 0, 50);
    const totalPot = Number(room.entry_fee || 0) * actualPlayers;
    const platformFeeAmount = actualPlayers === 4 ? 0 : Math.floor((totalPot * commission) / 100);
    await env.DB.prepare(
      `UPDATE rooms SET
        status = 'PLAYING', max_players = ?, prize_pool = ?, commission_percent = ?,
        platform_fee_amount = ?, turn_phase = 'ROLL', last_action_text = 'Match started!',
        version = version + 1, updated_at = ?
       WHERE id = ? AND version = ?`
    )
      .bind(actualPlayers, totalPot, commission, platformFeeAmount, now, roomId, Number(room.version))
      .run();
  } else if (action === "finish") {
    if (room.status === "CANCELLED" || room.status === "MAINTENANCE_INTERRUPTED" || Number(room.maintenance_interrupted || 0) === 1) {
      throw new HttpError(409, "Cancelled or maintenance-interrupted room cannot finish", "ROOM_CLOSED");
    }
    if (members.length < 2) throw new HttpError(400, "At least 2 players required to finish match");
    if (room.status !== "FINISHED") {
      const existingFinished = JSON.parse(room.finished_uids_json || "[]");
      const existingForfeited = JSON.parse(room.forfeited_uids_json || "[]");
      const incomingFinished = Array.isArray(body.finishedUids)
        ? body.finishedUids.filter((u) => members.includes(u))
        : existingFinished;
      const incomingForfeited = Array.isArray(body.forfeitedUids)
        ? body.forfeitedUids.filter((u) => members.includes(u))
        : existingForfeited;
      const requestedWinner = String(body.winnerUid || incomingFinished[0] || room.winner_uid || "").trim();
      if (!requestedWinner || !members.includes(requestedWinner)) {
        throw new HttpError(400, "Valid winnerUid participant is required", "INVALID_WINNER");
      }
      if (incomingForfeited.includes(requestedWinner)) {
        throw new HttpError(403, "Forfeited player cannot be recorded as winner");
      }
      const names = JSON.parse(room.player_names_json || "{}");
      const winnerName = String(body.winnerName || names[requestedWinner] || room.winner_name || "Winner").slice(0, 40);
      const actualPlayers = clamp(Number(body.playerCount || members.length || room.max_players), 2, 4);
      const commission = actualPlayers === 4 ? 0 : clamp(Number(room.commission_percent ?? 5), 0, 50);
      const totalPot = Number(room.entry_fee || 0) * actualPlayers;
      const platformFeeAmount = actualPlayers === 4 ? 0 : Math.floor((totalPot * commission) / 100);
      const finalFinished = Array.from(new Set([requestedWinner, ...incomingFinished]));

      await env.DB.prepare(
        `UPDATE rooms SET
          status = 'FINISHED', max_players = ?, prize_pool = ?, commission_percent = ?, platform_fee_amount = ?,
          turn_phase = 'GAME_OVER', finished_uids_json = ?, forfeited_uids_json = ?,
          winner_uid = ?, winner_name = ?, last_action_text = ?,
          version = version + 1, updated_at = ?
         WHERE id = ? AND status IN ('WAITING', 'PLAYING')`
      )
        .bind(
          actualPlayers,
          totalPot,
          commission,
          platformFeeAmount,
          JSON.stringify(finalFinished),
          JSON.stringify(incomingForfeited),
          requestedWinner,
          winnerName,
          String(body.lastActionText || `${winnerName} wins the match!`).slice(0, 140),
          now,
          roomId
        )
        .run();
    }
  } else if (action === "roll") {
    if (room.status !== "PLAYING" || room.turn_phase !== "ROLL") {
      throw new HttpError(409, "Not in ROLL phase");
    }
    const currentTurnUid = members[Number(room.current_turn_index) % members.length];
    if (currentTurnUid !== auth.uid) throw new HttpError(403, "Not your turn");
    // Cryptographically fair server-side 1..6 dice roll!
    const buf = new Uint8Array(1);
    crypto.getRandomValues(buf);
    const diceValue = (buf[0] % 6) + 1;
    const nextSixes = diceValue === 6 ? Number(room.consecutive_sixes) + 1 : 0;
    let turnPhase = "MOVE";
    let nextTurnIndex = Number(room.current_turn_index);
    let nextActionText = `${auth.user.username} rolled ${diceValue}`;
    if (nextSixes >= 3) {
      turnPhase = "ROLL";
      nextTurnIndex = (nextTurnIndex + 1) % members.length;
      nextActionText = `${auth.user.username} rolled three 6s — turn forfeited!`;
    }
    const res = await env.DB.prepare(
      `UPDATE rooms SET dice_value = ?, consecutive_sixes = ?, turn_phase = ?, current_turn_index = ?,
       turn_number = turn_number + 1, last_action_text = ?, version = version + 1, updated_at = ?
       WHERE id = ? AND version = ?`
    )
      .bind(diceValue, nextSixes >= 3 ? 0 : nextSixes, turnPhase, nextTurnIndex, nextActionText, now, roomId, Number(room.version))
      .run();
    if (!res.meta || res.meta.changes !== 1) throw new HttpError(409, "Concurrent turn update");
  } else if (action === "move" || action === "timeout") {
    if (room.status !== "PLAYING") throw new HttpError(409, "Room is not in PLAYING status");
    const tokensFlat = Array.isArray(body.tokensFlat) && body.tokensFlat.length === 16
      ? body.tokensFlat.map((n) => clamp(n, -1, 57))
      : JSON.parse(room.tokens_flat_json || "[]");
    const nextTurnIndex = body.nextTurnIndex !== undefined
      ? clamp(body.nextTurnIndex, 0, Math.max(0, members.length - 1))
      : (Number(room.current_turn_index) + 1) % members.length;
    const turnPhase = ["ROLL", "MOVE", "GAME_OVER"].includes(body.turnPhase) ? body.turnPhase : "ROLL";
    const lastActionText = String(body.lastActionText || "").slice(0, 140);
    const finishedUids = Array.isArray(body.finishedUids) ? body.finishedUids : JSON.parse(room.finished_uids_json || "[]");
    const winnerUid = String(body.winnerUid || room.winner_uid || "");
    const winnerName = String(body.winnerName || room.winner_name || "");
    const nextStatus = turnPhase === "GAME_OVER" ? "FINISHED" : "PLAYING";

    const res = await env.DB.prepare(
      `UPDATE rooms SET tokens_flat_json = ?, current_turn_index = ?, turn_phase = ?, status = ?,
       finished_uids_json = ?, winner_uid = ?, winner_name = ?, last_action_text = ?,
       consecutive_sixes = ?, turn_number = turn_number + 1, version = version + 1, updated_at = ?
       WHERE id = ? AND version = ?`
    )
      .bind(
        JSON.stringify(tokensFlat),
        nextTurnIndex,
        turnPhase,
        nextStatus,
        JSON.stringify(finishedUids),
        winnerUid,
        winnerName,
        lastActionText,
        body.resetSixes ? 0 : Number(room.consecutive_sixes),
        now,
        roomId,
        Number(room.version)
      )
      .run();
    if (!res.meta || res.meta.changes !== 1) throw new HttpError(409, "Concurrent move conflict");
  }

  const fresh = await env.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(roomId).first();
  const freshUser = await env.DB.prepare("SELECT * FROM users WHERE user_id = ?").bind(auth.uid).first();
  const freshWallet = await env.DB.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(auth.uid).first();
  return jsonResponse(
    {
      room: serializeRoom(fresh),
      user: serializeUser(freshUser || auth.user, freshWallet),
      wallet: serializeWallet(freshWallet, freshUser || auth.user),
    },
    200,
    request,
    env
  );
}

async function handleLeaveRoom(request, env, roomId) {
  const auth = await requireAuth(request, env);
  const room = await env.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(roomId).first();
  if (!room) throw new HttpError(404, "Room not found");

  const members = JSON.parse(room.member_uids_json || "[]");
  if (!members.includes(auth.uid)) throw new HttpError(403, "Not in room");

  const now = Date.now();
  const fee = Number(room.entry_fee);

  if (room.status === "WAITING") {
    const remaining = members.filter((u) => u !== auth.uid);
    const nextStatus = remaining.length === 0 || room.host_uid === auth.uid ? "CANCELLED" : "WAITING";
    await env.DB.prepare(
      "UPDATE rooms SET member_uids_json = ?, status = ?, prize_pool = MAX(0, prize_pool - ?), version = version + 1, updated_at = ? WHERE id = ?"
    )
      .bind(JSON.stringify(remaining), nextStatus, fee, now, roomId)
      .run();

    // Refund leaving player, and if host cancelled, refund remaining waiting members safely
    const refundUids = nextStatus === "CANCELLED" ? members : [auth.uid];
    if (fee > 0) {
      for (const uid of refundUids) {
        const txId = `refund_${roomId}_${uid}`;
        const dup = await env.DB.prepare("SELECT id FROM transactions WHERE id = ?").bind(txId).first();
        if (!dup) {
          await applyAtomicEconomyUpdate(env.DB, {
            userId: uid,
            coinDelta: fee,
            txId,
            txKind: "MATCH_REFUND",
            txCurrency: "COINS",
            txAmount: fee,
            txDescription: `Refund from cancelled Room #${room.room_code}`,
            referenceId: roomId,
          });
        }
      }
    }
  } else if (room.status === "PLAYING") {
    let applied = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      const latest = attempt === 0
        ? room
        : await env.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(roomId).first();
      if (!latest || latest.status !== "PLAYING") {
        applied = true;
        break;
      }
      const curMembers = JSON.parse(latest.member_uids_json || "[]");
      if (!curMembers.includes(auth.uid)) throw new HttpError(403, "Not in room");
      const forfeited = JSON.parse(latest.forfeited_uids_json || "[]");
      const finished = JSON.parse(latest.finished_uids_json || "[]");
      if (forfeited.includes(auth.uid)) {
        applied = true;
        break;
      }
      const nextForfeited = Array.from(new Set([...forfeited, auth.uid]));
      const excluded = new Set([...finished, ...nextForfeited]);
      const active = curMembers.filter((u) => !excluded.has(u));
      const names = JSON.parse(latest.player_names_json || "{}");
      const leaverName = String(auth.user.username || names[auth.uid] || "Player").slice(0, 24);
      const curTurnIdx = Number(latest.current_turn_index || 0);
      const wasLeaverTurn = curMembers[curTurnIdx] === auth.uid;

      let res;
      if (active.length <= 1) {
        const finalFinished = Array.from(new Set([...finished, ...(active.length === 1 ? [active[0]] : [])]));
        const winnerUid = finalFinished[0] || "";
        const winnerName = String(names[winnerUid] || "Champion").slice(0, 40);
        const actionText = curMembers.length <= 2
          ? `${leaverName} left – ${winnerName} wins!`
          : `${leaverName} left – ${winnerName} is the last player standing!`;
        res = await env.DB.prepare(
          `UPDATE rooms SET forfeited_uids_json = ?, finished_uids_json = ?, status = 'FINISHED', turn_phase = 'GAME_OVER',
           dice_value = 0, consecutive_sixes = 0, winner_uid = ?, winner_name = ?, last_action_text = ?,
           turn_number = turn_number + 1, version = version + 1, updated_at = ?
           WHERE id = ? AND version = ? AND status = 'PLAYING'`
        )
          .bind(
            JSON.stringify(nextForfeited),
            JSON.stringify(finalFinished),
            winnerUid,
            winnerName,
            actionText.slice(0, 140),
            now,
            roomId,
            Number(latest.version)
          )
          .run();
      } else {
        let nextTurnIdx = curTurnIdx;
        if (wasLeaverTurn && curMembers.length > 0) {
          for (let step = 1; step <= curMembers.length; step++) {
            const candidateIdx = (curTurnIdx + step) % curMembers.length;
            if (!excluded.has(curMembers[candidateIdx])) {
              nextTurnIdx = candidateIdx;
              break;
            }
          }
        }
        const nextPhase = wasLeaverTurn ? "ROLL" : latest.turn_phase;
        const nextDice = wasLeaverTurn ? 0 : Number(latest.dice_value || 0);
        const nextSixes = wasLeaverTurn ? 0 : Number(latest.consecutive_sixes || 0);
        res = await env.DB.prepare(
          `UPDATE rooms SET forfeited_uids_json = ?, current_turn_index = ?, turn_phase = ?, dice_value = ?,
           consecutive_sixes = ?, last_action_text = ?, turn_number = turn_number + 1, version = version + 1, updated_at = ?
           WHERE id = ? AND version = ? AND status = 'PLAYING'`
        )
          .bind(
            JSON.stringify(nextForfeited),
            nextTurnIdx,
            nextPhase,
            nextDice,
            nextSixes,
            `${leaverName} left – match continues!`.slice(0, 140),
            now,
            roomId,
            Number(latest.version)
          )
          .run();
      }
      if (res && res.meta && res.meta.changes === 1) {
        applied = true;
        break;
      }
    }

    if (!applied) throw new HttpError(409, "Concurrent leave conflict — please retry");

    // Idempotent quitter loss & capped forfeit penalty recording (never double-deducts entry fee)
    const histId = `match_room_${roomId}_${auth.uid}`;
    const existingHist = await env.DB.prepare("SELECT id FROM user_match_history WHERE id = ? OR (room_id = ? AND user_id = ?) LIMIT 1")
      .bind(histId, roomId, auth.uid)
      .first();
    if (!existingHist) {
      const entryTx = await env.DB.prepare("SELECT id FROM transactions WHERE id = ? OR (reference_id = ? AND user_id = ? AND kind = 'MATCH_ENTRY') LIMIT 1")
        .bind(`entry_${roomId}_${auth.uid}`, roomId, auth.uid)
        .first();
      const penaltyCap = Math.max(0, fee);
      const userCoins = Math.max(0, Number(auth.user.coins || 0));
      const extraDeduction = (!entryTx && penaltyCap > 0) ? -Math.min(penaltyCap, userCoins) : 0;
      const recordedDelta = penaltyCap > 0 ? -penaltyCap : 0;
      const names = JSON.parse(room.player_names_json || "{}");
      const opps = members.filter((u) => u !== auth.uid).map((u) => names[u] || "Player").join(", ") || "Online Players";
      const mode = room.visibility === "PRIVATE" ? "ONLINE_PRIVATE" : "ONLINE_PUBLIC";
      const rank = clamp(members.length, 2, 4);

      const histStmt = env.DB.prepare(
        `INSERT OR IGNORE INTO user_match_history (id, match_id, user_id, room_id, mode, outcome, player_count, coins_delta, rank, opponents_summary, created_at)
         VALUES (?, ?, ?, ?, ?, 'LOSS', ?, ?, ?, ?, ?)`
      ).bind(histId, `room_${roomId}_${auth.uid}`, auth.uid, roomId, mode, rank, recordedDelta, rank, `Forfeited vs ${opps}`.slice(0, 120), now);

      await applyAtomicEconomyUpdate(env.DB, {
        userId: auth.uid,
        coinDelta: extraDeduction,
        lossesDelta: 1,
        gamesPlayedDelta: 1,
        nextWinStreak: 0,
        txId: extraDeduction < 0 ? `forfeit_${roomId}_${auth.uid}` : null,
        txKind: "MATCH_ENTRY",
        txCurrency: "COINS",
        txAmount: extraDeduction,
        txDescription: `Forfeit penalty (Room #${room.room_code})`,
        referenceId: roomId,
        extraStatements: [histStmt],
      });
    }
  }

  const fresh = await env.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(roomId).first();
  const freshUser = await env.DB.prepare("SELECT * FROM users WHERE user_id = ?").bind(auth.uid).first();
  const freshWallet = await env.DB.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(auth.uid).first();
  return jsonResponse(
    {
      room: serializeRoom(fresh),
      user: serializeUser(freshUser || auth.user, freshWallet),
      wallet: serializeWallet(freshWallet, freshUser || auth.user),
    },
    200,
    request,
    env
  );
}

async function handleMaintenanceInterruptRoom(request, env, roomId) {
  const auth = await requireAuth(request, env);
  const room = await env.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(roomId).first();
  if (!room) throw new HttpError(404, "Room not found");

  const members = JSON.parse(room.member_uids_json || "[]");
  if (!members.includes(auth.uid) && !auth.isAdmin) {
    throw new HttpError(403, "Not a participant in this room");
  }

  const settings = await getSettings(env.DB);
  if (Number(settings.maintenance_mode) !== 1 && !auth.isAdmin) {
    throw new HttpError(409, "Server maintenance is not currently active", "MAINTENANCE_NOT_ACTIVE");
  }

  const now = Date.now();
  const out = await interruptRoomForMaintenanceInDb(
    env.DB,
    room,
    now,
    "Server maintenance interrupted active match"
  );
  const freshUser = await env.DB.prepare("SELECT * FROM users WHERE user_id = ?").bind(auth.uid).first();
  const wallet = await env.DB.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(auth.uid).first();
  return jsonResponse(
    {
      interrupted: out.interrupted,
      room: serializeRoom(out.room || room),
      maintenance: serializeMaintenanceState(settings, now),
      user: serializeUser(freshUser || auth.user, wallet),
      wallet: serializeWallet(wallet, freshUser || auth.user),
    },
    200,
    request,
    env
  );
}

async function handleRecordMatchOutcome(request, env) {
  const auth = await requireAuth(request, env);
  assertNotRestricted(auth.user);
  const body = await readJsonBody(request);
  const matchId = String(body.matchId || "").trim();
  const matchStatus = String(body.matchStatus || body.status || "FINISHED").trim().toUpperCase();
  const rawOutcome = String(body.outcome || "").trim().toUpperCase();
  if (
    ["CANCELLED", "ABANDONED", "INCOMPLETE", "VOID", "WAITING", "MAINTENANCE_INTERRUPTED"].includes(matchStatus) ||
    ["CANCELLED", "ABANDONED", "INCOMPLETE", "VOID"].includes(rawOutcome)
  ) {
    throw new HttpError(400, "Cancelled or incomplete matches cannot be recorded", "UNVERIFIED_MATCH");
  }
  const mode = ["AI", "LOCAL", "ONLINE_PUBLIC", "ONLINE_PRIVATE", "TOURNAMENT"].includes(body.mode)
    ? body.mode
    : "AI";
  const outcome = body.outcome === "WIN" ? "WIN" : "LOSS";
  const playerCount = clamp(body.playerCount ?? 2, 2, 4);
  const rank = clamp(body.rank ?? (outcome === "WIN" ? 1 : 2), 1, 4);
  const roomId = String(body.roomId || "").trim();
  const opponentsSummary = String(body.opponentsSummary || "").slice(0, 120);
  if (!matchId) throw new HttpError(400, "matchId is required");

  // During maintenance, block new match outcome claims except when flushing a legitimately FINISHED online room.
  if (!auth.isAdmin) {
    let allowFinishedFlush = false;
    if ((mode === "ONLINE_PUBLIC" || mode === "ONLINE_PRIVATE") && roomId) {
      const checkRoom = await env.DB.prepare("SELECT status, maintenance_interrupted FROM rooms WHERE id = ?").bind(roomId).first();
      if (checkRoom && String(checkRoom.status || "").toUpperCase() === "FINISHED" && Number(checkRoom.maintenance_interrupted || 0) !== 1) {
        allowFinishedFlush = true;
      }
    }
    if (!allowFinishedFlush) {
      await assertMaintenanceNotActive(env.DB, auth);
    }
  }

  const histId = `match_${matchId}_${auth.uid}`;
  const existing = await env.DB.prepare("SELECT id FROM user_match_history WHERE id = ?").bind(histId).first();
  if (existing) {
    const wallet = await env.DB.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(auth.uid).first();
    return jsonResponse({ recorded: true, duplicate: true, wallet: serializeWallet(wallet, auth.user) }, 200, request, env);
  }
  if ((mode === "ONLINE_PUBLIC" || mode === "ONLINE_PRIVATE") && roomId) {
    const dupByRoom = await env.DB.prepare(
      "SELECT id FROM user_match_history WHERE room_id = ? AND user_id = ? LIMIT 1"
    )
      .bind(roomId, auth.uid)
      .first();
    if (dupByRoom) {
      const wallet = await env.DB.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(auth.uid).first();
      return jsonResponse({ recorded: true, duplicate: true, wallet: serializeWallet(wallet, auth.user) }, 200, request, env);
    }
  }

  const settings = await getSettings(env.DB);
  let coinsDelta = 0;
  if (mode === "ONLINE_PUBLIC" || mode === "ONLINE_PRIVATE") {
    if (!roomId) throw new HttpError(400, "roomId is required for online match outcomes");
    const room = await env.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(roomId).first();
    if (room) {
      if (String(room.status || "").toUpperCase() !== "FINISHED") {
        throw new HttpError(400, "Cannot record outcome for an unfinished or cancelled online room", "ROOM_NOT_FINISHED");
      }
      const members = JSON.parse(room.member_uids_json || "[]");
      if (!members.includes(auth.uid)) throw new HttpError(403, "User not in match room");
      const forfeited = JSON.parse(room.forfeited_uids_json || "[]");
      if (outcome === "WIN" && forfeited.includes(auth.uid)) {
        throw new HttpError(403, "Forfeited player cannot claim victory");
      }
      if (outcome === "WIN" && room.winner_uid && room.winner_uid !== auth.uid) {
        throw new HttpError(403, "User is not the recorded winner of this room");
      }
      const roomFee = Number(room.entry_fee || 0);
      const effectivePlayers = clamp(Number(room.max_players || playerCount), 2, 4);
      const didForfeit = forfeited.includes(auth.uid);
      if (didForfeit) {
        coinsDelta = 0;
      } else if (roomFee > 0) {
        const totalPool = roomFee * effectivePlayers;
        if (effectivePlayers === 2) {
          const commissionPct = clamp(Number(room.commission_percent ?? 5), 0, 50);
          const exactSpec = EXACT_ENTRY_FEE_REWARDS[roomFee] || null;
          if (rank === 1) {
            coinsDelta = (exactSpec && commissionPct === 5)
              ? exactSpec.winnerReward
              : totalPool - Math.floor((totalPool * commissionPct) / 100);
          } else {
            coinsDelta = 0;
          }
        } else if (effectivePlayers === 4) {
          // 4-player match: ZERO platform fee; full totalPool split across Ranks 1..4 (70% / 15% / 10% / 5%)
          const exact4P = EXACT_4P_RANK_REWARDS[roomFee] || null;
          if (exact4P) {
            coinsDelta = Number(exact4P[rank - 1] || 0);
          } else {
            const shares4P = normalize4PShares(JSON.parse(settings.rank_shares_4p_json || "[70,15,10,5]"));
            const rankPayouts = shares4P.map((pct) => Math.floor((totalPool * Number(pct || 0)) / 100));
            const allocated = rankPayouts.reduce((acc, v) => acc + v, 0);
            if (rankPayouts.length > 0 && allocated < totalPool) {
              rankPayouts[0] += totalPool - allocated;
            }
            coinsDelta = Number(rankPayouts[rank - 1] || 0);
          }
        } else {
          // 3-player match: standard commissionPercent + 3P rank shares (70% / 30% / 0%)
          const commissionPct = clamp(Number(room.commission_percent ?? settings.commission_percent ?? 5), 0, 50);
          const platformFee = Math.floor((totalPool * commissionPct) / 100);
          const netPool = totalPool - platformFee;
          const rawShares = JSON.parse(settings.rank_shares_3p_json || "[70,30,0]");
          const rankPayouts = [0, 1, 2].map((idx) => Math.floor((netPool * Number(rawShares[idx] || 0)) / 100));
          const allocated = rankPayouts.reduce((acc, v) => acc + v, 0);
          if (rankPayouts.length > 0 && allocated < netPool) {
            rankPayouts[0] += netPool - allocated;
          }
          coinsDelta = Number(rankPayouts[rank - 1] || 0);
        }
      } else {
        coinsDelta = outcome === "WIN" ? clamp(settings.win_reward_coins ?? 250, 0, 5000) : 0;
      }
    } else {
      // Firestore-mirrored online match room: reject if client flags forfeited & WIN, and cap payout cleanly
      if (body.forfeited === true && outcome === "WIN") {
        throw new HttpError(403, "Forfeited player cannot claim victory");
      }
      coinsDelta = outcome === "WIN" ? clamp(settings.win_reward_coins ?? 250, 0, 5000) : 0;
    }
  } else {
    // AI/LOCAL authoritative win reward from gameSettings (prevents arbitrary client payout claims)
    coinsDelta = outcome === "WIN" ? clamp(settings.win_reward_coins ?? 250, 0, 5000) : 0;
  }

  const now = Date.now();
  const nextStreak = outcome === "WIN" ? Number(auth.user.win_streak) + 1 : 0;
  const histStmt = env.DB.prepare(
    `INSERT INTO user_match_history (id, match_id, user_id, room_id, mode, outcome, player_count, coins_delta, rank, opponents_summary, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(histId, matchId, auth.uid, roomId, mode, outcome, playerCount, coinsDelta, rank, opponentsSummary, now);

  const topMatchStmt = env.DB.prepare(
    `INSERT OR IGNORE INTO matches (id, room_id, user_id, player_ids_json, member_uids_json, mode, outcome, player_count, coins_delta, rank, winner_uid, opponents_summary, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    matchId,
    roomId,
    auth.uid,
    JSON.stringify([auth.uid]),
    JSON.stringify([auth.uid]),
    mode,
    outcome,
    playerCount,
    coinsDelta,
    rank,
    outcome === "WIN" ? auth.uid : "",
    opponentsSummary,
    now
  );

  const result = await applyAtomicEconomyUpdate(env.DB, {
    userId: auth.uid,
    coinDelta: coinsDelta,
    winsDelta: outcome === "WIN" ? 1 : 0,
    lossesDelta: outcome === "LOSS" ? 1 : 0,
    gamesPlayedDelta: 1,
    nextWinStreak: nextStreak,
    txId: coinsDelta > 0 ? `payout_${matchId}_${auth.uid}` : null,
    txKind: "MATCH_WIN",
    txCurrency: "COINS",
    txAmount: coinsDelta,
    txDescription: `${mode} Match Rank #${rank}`,
    referenceId: roomId || matchId,
    extraStatements: [histStmt, topMatchStmt],
  });

  if (outcome === "WIN" && coinsDelta > 0) {
    await emitEventNotification(env, {
      userId: auth.uid,
      eventId: `match_win_${matchId}`,
      title: "Victory Bonus Credited!",
      description: `You won a ${mode} match (#${rank}) and earned +${coinsDelta.toLocaleString()} Coins.`,
      category: "MATCH_VICTORY",
      tabGroup: "GAME",
      ctaText: "View Ranks",
      deepLinkTarget: "LEADERBOARD",
      rewardInfo: `+${coinsDelta} Coins`,
      priority: "NORMAL",
    });
  }

  return jsonResponse(
    {
      recorded: true,
      coinsDelta,
      wallet: serializeWallet(result.wallet, result.user),
      user: serializeUser(result.user, result.wallet),
    },
    200,
    request,
    env
  );
}

// 7. FCM HTTP v1 ENGINE, NOTIFICATION SCHEMA GUARD, INBOX, PREFERENCES & TOKENS
const ALLOWED_DEEP_LINKS = new Set([
  "HOME",
  "TOURNAMENT",
  "WALLET",
  "EVENT_SCREEN",
  "MATCH_INVITATION",
  "INBOX",
  "SHOP_COINS",
  "SHOP_DIAMONDS",
  "DAILY_BONUS",
  "ONLINE_ROOMS",
  "SOCIAL",
  "LEADERBOARD",
  "PROFILE",
]);

const NON_SUPPRESSIBLE_CATEGORIES = new Set([
  "MAINTENANCE_ALERTS",
  "IMPORTANT_ACCOUNT",
  "SECURITY_ALERT",
  "ACCOUNT_STATUS",
]);

const FCM_BATCH_SIZE = 20;
const FCM_OAUTH_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const FCM_TOKEN_URL = "https://oauth2.googleapis.com/token";
const MAX_NOTIF_DATA_URI_LEN = 160_000;
const fcmTokenCache = new Map();
const fcmTokenInFlight = new Map();
const tokenRegisterRateMap = new Map();
const notificationSchemaReadyDbs = new WeakSet();
const claimableRewardsSchemaReadyDbs = new WeakSet();

function sanitizeDeepLinkTarget(raw) {
  const upper = String(raw || "").trim().toUpperCase();
  if (ALLOWED_DEEP_LINKS.has(upper)) return upper;
  return "INBOX";
}

function isPrivateOrUnsafeHostname(hostname) {
  const h = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || h === "localhost" || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (h === "::1" || h === "0.0.0.0") return true;
  if (/^127\./.test(h)) return true;
  if (/^10\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  if (/^169\.254\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(h)) return true;
  return false;
}

function sanitizeBannerUrl(raw, allowDataUri = true) {
  const clean = String(raw || "").trim();
  if (!clean) return "";
  if (/^preset:[a-z0-9_]{2,48}$/i.test(clean)) return clean;
  if (allowDataUri && /^data:image\/(jpeg|jpg|png|webp);base64,/i.test(clean)) {
    return clean.length <= MAX_NOTIF_DATA_URI_LEN ? clean : "";
  }
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== "https:") return "";
    if (isPrivateOrUnsafeHostname(parsed.hostname)) return "";
    return parsed.toString().slice(0, 500);
  } catch {
    return "";
  }
}

function sanitizeHttpsPushImageUrl(raw) {
  const clean = sanitizeBannerUrl(raw, false);
  return clean.startsWith("https://") ? clean : "";
}

function normalizeCampaignCategory(raw) {
  const c = String(raw || "").trim().toUpperCase();
  if (!c) return "NEW_GAME_UPDATES";
  if (["EVENT", "EVENTS", "EVENT_ANNOUNCEMENT", "EVENT_NOTIFICATION", "NEW_EVENT"].includes(c)) {
    return "NEW_EVENTS";
  }
  if (["TOURNAMENT", "TOURNAMENTS", "TOURNAMENT_UPDATE", "TOURNAMENT_NOTIFICATION"].includes(c)) {
    return "TOURNAMENT_ANNOUNCEMENTS";
  }
  if (["SYSTEM_UPDATE", "IMPORTANT_UPDATE", "IMPORTANT_SYSTEM_UPDATE", "SYSTEM", "MAINTENANCE", "MAINTENANCE_ALERT"].includes(c)) {
    return "MAINTENANCE_ALERTS";
  }
  if (["ANNOUNCEMENT", "ANNOUNCEMENTS", "GENERAL", "GENERAL_ANNOUNCEMENT", "CUSTOM", "CUSTOM_TEXT", "CUSTOM_MESSAGE", "UPDATE", "UPDATES"].includes(c)) {
    return "NEW_GAME_UPDATES";
  }
  return c;
}

function resolveTabGroupForCategory(category) {
  const c = normalizeCampaignCategory(category);
  if (["PROMOTIONAL_OFFERS", "FESTIVAL_OFFERS", "COIN_DIAMOND_OFFERS", "VIP_MEMBERSHIP_OFFERS"].includes(c)) return "PROMOTIONS";
  if (["DAILY_BONUS", "SPECIAL_REWARDS", "DAILY_LOGIN_REWARDS"].includes(c)) return "REWARDS";
  if (["WALLET_CREDIT", "WALLET_DEBIT"].includes(c)) return "WALLET";
  if (["MATCH_INVITATIONS", "MATCH_VICTORY", "GAME_ALERT"].includes(c)) return "GAME";
  if (["TOURNAMENT_ANNOUNCEMENTS", "NEW_EVENTS", "LEADERBOARD_UPDATES"].includes(c)) return "EVENTS";
  if (["NEW_GAME_UPDATES", "MAINTENANCE_ALERTS", "IMPORTANT_ACCOUNT", "SECURITY_ALERT", "ACCOUNT_STATUS"].includes(c)) return "ANNOUNCEMENTS";
  return "ANNOUNCEMENTS";
}

function normalizeInboxTabFilter(rawTab) {
  const t = String(rawTab || "").trim().toUpperCase();
  if (t === "SYSTEM") return "ANNOUNCEMENTS";
  return t;
}

const BROADCAST_HIGH_CHANNELS = new Set([
  "ludo_hero_general_v2",
  "ludo_hero_tournament_v2",
  "ludo_hero_promotions_v2",
]);

function resolveChannelIdForCategory(category) {
  const c = normalizeCampaignCategory(category);
  if (["WALLET_CREDIT", "WALLET_DEBIT"].includes(c)) return "ludo_crown_wallet";
  if (["DAILY_BONUS", "SPECIAL_REWARDS", "DAILY_LOGIN_REWARDS"].includes(c)) return "ludo_hero_rewards";
  if (["IMPORTANT_ACCOUNT", "SECURITY_ALERT", "ACCOUNT_STATUS", "MAINTENANCE_ALERTS"].includes(c)) return "ludo_crown_account";
  if (["MATCH_INVITATIONS", "MATCH_VICTORY", "GAME_ALERT"].includes(c)) return "ludo_hero_match_invites";
  if (["TOURNAMENT_ANNOUNCEMENTS", "NEW_EVENTS", "LEADERBOARD_UPDATES"].includes(c)) return "ludo_hero_tournament_v2";
  if (["PROMOTIONAL_OFFERS", "FESTIVAL_OFFERS", "COIN_DIAMOND_OFFERS", "VIP_MEMBERSHIP_OFFERS"].includes(c)) return "ludo_hero_promotions_v2";
  return "ludo_hero_general_v2";
}

function isCategoryOptedIn(category, prefsRow) {
  const c = normalizeCampaignCategory(category);
  if (NON_SUPPRESSIBLE_CATEGORIES.has(c)) return true;
  if (!prefsRow) return true;
  const flag = (k) => (prefsRow[k] === undefined || prefsRow[k] === null ? 1 : Number(prefsRow[k]));
  if (["PROMOTIONAL_OFFERS", "FESTIVAL_OFFERS", "COIN_DIAMOND_OFFERS", "VIP_MEMBERSHIP_OFFERS"].includes(c)) {
    return flag("promo_enabled") !== 0;
  }
  if (["TOURNAMENT_ANNOUNCEMENTS", "LEADERBOARD_UPDATES"].includes(c)) {
    return flag("tournaments_enabled") !== 0;
  }
  if (["NEW_EVENTS"].includes(c)) {
    return flag("events_enabled") !== 0;
  }
  if (["DAILY_BONUS", "SPECIAL_REWARDS", "DAILY_LOGIN_REWARDS"].includes(c)) {
    return flag("rewards_enabled") !== 0 && flag("updates_enabled") !== 0;
  }
  if (["MATCH_INVITATIONS", "MATCH_VICTORY", "GAME_ALERT"].includes(c)) {
    return flag("game_enabled") !== 0 && flag("events_enabled") !== 0;
  }
  if (["WALLET_CREDIT", "WALLET_DEBIT"].includes(c)) {
    return flag("wallet_enabled") !== 0;
  }
  if (["NEW_GAME_UPDATES"].includes(c)) {
    return flag("general_enabled") !== 0 && flag("updates_enabled") !== 0;
  }
  return true;
}

async function ensureNotificationSchema(db) {
  if (!db || notificationSchemaReadyDbs.has(db)) return;
  const alters = [
    ["notification_campaigns", "campaign_name", "TEXT NOT NULL DEFAULT ''"],
    ["notification_campaigns", "action_text", "TEXT NOT NULL DEFAULT ''"],
    ["notification_campaigns", "queued_count", "INTEGER NOT NULL DEFAULT 0"],
    ["notification_campaigns", "fcm_accepted_count", "INTEGER NOT NULL DEFAULT 0"],
    ["notification_campaigns", "invalid_token_count", "INTEGER NOT NULL DEFAULT 0"],
    ["notification_campaigns", "batch_cursor", "INTEGER NOT NULL DEFAULT 0"],
    ["notification_campaigns", "expires_at_epoch_ms", "INTEGER NOT NULL DEFAULT 0"],
    ["campaign_engagements", "fcm_accepted", "INTEGER NOT NULL DEFAULT 0"],
    ["campaign_engagements", "fcm_message_id", "TEXT NOT NULL DEFAULT ''"],
    ["campaign_engagements", "invalid_token", "INTEGER NOT NULL DEFAULT 0"],
    ["campaign_engagements", "last_error", "TEXT NOT NULL DEFAULT ''"],
    ["inbox_messages", "event_id", "TEXT NOT NULL DEFAULT ''"],
    ["inbox_messages", "action_text", "TEXT NOT NULL DEFAULT ''"],
    ["inbox_messages", "fcm_message_id", "TEXT NOT NULL DEFAULT ''"],
    ["inbox_messages", "deleted", "INTEGER NOT NULL DEFAULT 0"],
    ["notification_preferences", "general_enabled", "INTEGER NOT NULL DEFAULT 1"],
    ["notification_preferences", "rewards_enabled", "INTEGER NOT NULL DEFAULT 1"],
    ["notification_preferences", "wallet_enabled", "INTEGER NOT NULL DEFAULT 1"],
    ["notification_preferences", "game_enabled", "INTEGER NOT NULL DEFAULT 1"],
    ["notification_preferences", "sound_enabled", "INTEGER NOT NULL DEFAULT 1"],
    ["notification_preferences", "vibration_enabled", "INTEGER NOT NULL DEFAULT 1"],
    ["fcm_tokens", "device_id", "TEXT NOT NULL DEFAULT ''"],
    ["fcm_tokens", "last_error", "TEXT NOT NULL DEFAULT ''"],
    ["fcm_tokens", "last_success_at", "INTEGER NOT NULL DEFAULT 0"],
  ];
  const checked = new Map();
  for (const [table, col, def] of alters) {
    try {
      if (!checked.has(table)) {
        const info = await db.prepare(`PRAGMA table_info(${table})`).all();
        checked.set(table, new Set((info.results || []).map((r) => String(r.name || "").toLowerCase())));
      }
      const existing = checked.get(table);
      if (existing && existing.size > 0 && !existing.has(col.toLowerCase())) {
        await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`).run();
        existing.add(col.toLowerCase());
      }
    } catch {
      // Ignore if table doesn't exist yet or column already added concurrently
    }
  }
  try {
    await db
      .prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_inbox_user_event ON inbox_messages(user_id, event_id) WHERE event_id != ''")
      .run();
  } catch {
    // Best effort index creation
  }
  notificationSchemaReadyDbs.add(db);
}

function parseFcmServiceAccount(env) {
  const defaultProject = String(env.FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_PROJECT_ID).trim();
  const rawJson = String(env.FIREBASE_SERVICE_ACCOUNT_JSON || "").trim();
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson);
      const clientEmail = String(parsed.client_email || "").trim();
      const privateKey = String(parsed.private_key || "").replace(/\\n/g, "\n").trim();
      const projectId = String(parsed.project_id || defaultProject).trim();
      if (clientEmail && privateKey && projectId) {
        return { projectId, clientEmail, privateKey };
      }
    } catch {
      return null;
    }
  }
  const clientEmail = String(env.FCM_CLIENT_EMAIL || "").trim();
  const privateKey = String(env.FCM_PRIVATE_KEY || "").replace(/\\n/g, "\n").trim();
  if (clientEmail && privateKey && defaultProject) {
    return { projectId: defaultProject, clientEmail, privateKey };
  }
  return null;
}

function pemToPkcs8Bytes(pem) {
  const stripped = String(pem || "")
    .replace(/-----BEGIN [A-Z ]+-----/g, "")
    .replace(/-----END [A-Z ]+-----/g, "")
    .replace(/\s+/g, "");
  const binary = atob(stripped);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function importFcmPrivateKey(pem) {
  const der = pemToPkcs8Bytes(pem);
  return crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
}

async function getFcmAccessToken(env, { forceRefresh = false } = {}) {
  const sa = parseFcmServiceAccount(env);
  if (!sa) return null;
  const cacheKey = `${sa.projectId}:${sa.clientEmail}`;
  const nowMs = Date.now();
  const cached = fcmTokenCache.get(cacheKey);
  if (!forceRefresh && cached && cached.expiresAtMs - 60_000 > nowMs) {
    return { accessToken: cached.accessToken, projectId: sa.projectId };
  }

  if (!forceRefresh) {
    const inFlight = fcmTokenInFlight.get(cacheKey);
    if (inFlight) return inFlight;
  }

  const refreshPromise = (async () => {
    const fetchImpl = typeof env.__FCM_FETCH__ === "function" ? env.__FCM_FETCH__ : fetch;
    const iat = Math.floor(nowMs / 1000);
    const exp = iat + 3600;
    const header = { alg: "RS256", typ: "JWT" };
    const claim = {
      iss: sa.clientEmail,
      scope: FCM_OAUTH_SCOPE,
      aud: FCM_TOKEN_URL,
      iat,
      exp,
    };
    const signingInput = `${base64UrlEncodeJson(header)}.${base64UrlEncodeJson(claim)}`;
    const key = await importFcmPrivateKey(sa.privateKey);
    const sig = new Uint8Array(
      await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, textEncoder.encode(signingInput))
    );
    const assertion = `${signingInput}.${base64UrlEncodeBytes(sig)}`;

    const formBody = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }).toString();

    const resp = await fetchImpl(FCM_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.access_token) {
      const errMsg = data.error_description || data.error || `OAuth2 HTTP ${resp.status}`;
      throw new Error(`FCM OAuth2 token error: ${errMsg}`);
    }
    const expiresInSec = Number(data.expires_in || 3500);
    fcmTokenCache.set(cacheKey, {
      accessToken: data.access_token,
      expiresAtMs: Date.now() + Math.max(60, expiresInSec) * 1000,
    });
    return { accessToken: data.access_token, projectId: sa.projectId };
  })();

  if (!forceRefresh) {
    fcmTokenInFlight.set(cacheKey, refreshPromise);
  }
  try {
    return await refreshPromise;
  } finally {
    if (fcmTokenInFlight.get(cacheKey) === refreshPromise) {
      fcmTokenInFlight.delete(cacheKey);
    }
  }
}

function classifyBackendError(err, httpStatus = 0) {
  const msg = String(err?.message || err || "").toLowerCase();
  if (httpStatus === 401 || msg.includes("unauthenticated") || msg.includes("invalid token") || msg.includes("token expired")) {
    return "unauthenticated";
  }
  if (httpStatus === 403 || msg.includes("permission_denied") || msg.includes("permission-denied") || msg.includes("insufficient permission") || msg.includes("missing or insufficient")) {
    return "permission-denied";
  }
  if (httpStatus === 404 || msg.includes("not_found") || msg.includes("not-found") || msg.includes("not found")) {
    return "not-found";
  }
  if (httpStatus === 503 || httpStatus === 502 || httpStatus === 504 || msg.includes("unavailable") || msg.includes("timeout")) {
    return "unavailable";
  }
  if (msg.includes("network") || msg.includes("failed to fetch") || msg.includes("econn") || msg.includes("enotfound")) {
    return "network-error";
  }
  if (msg.includes("not configured") || msg.includes("missing") || msg.includes("invalid_grant") || msg.includes("invalid private key")) {
    return "invalid-configuration";
  }
  return "unknown";
}

async function getFirestoreAccessToken(env, { forceRefresh = false } = {}) {
  const sa = parseFcmServiceAccount(env);
  if (!sa) return null;
  const cacheKey = `${sa.projectId}:${sa.clientEmail}:datastore`;
  const nowMs = Date.now();
  const cached = firestoreTokenCache.get(cacheKey);
  if (!forceRefresh && cached && cached.expiresAtMs - 60_000 > nowMs) {
    return { accessToken: cached.accessToken, projectId: sa.projectId };
  }

  const fetchImpl = typeof env.__FIRESTORE_FETCH__ === "function" ? env.__FIRESTORE_FETCH__ : fetch;
  const iat = Math.floor(nowMs / 1000);
  const exp = iat + 3600;
  const header = { alg: "RS256", typ: "JWT" };
  const claim = {
    iss: sa.clientEmail,
    scope: FIRESTORE_OAUTH_SCOPE,
    aud: FCM_TOKEN_URL,
    iat,
    exp,
  };
  const signingInput = `${base64UrlEncodeJson(header)}.${base64UrlEncodeJson(claim)}`;
  const key = await importFcmPrivateKey(sa.privateKey);
  const sig = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, textEncoder.encode(signingInput))
  );
  const assertion = `${signingInput}.${base64UrlEncodeBytes(sig)}`;

  const formBody = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion,
  }).toString();

  const resp = await fetchImpl(FCM_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: formBody,
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.access_token) {
    const errMsg = data.error_description || data.error || `OAuth2 HTTP ${resp.status}`;
    const err = new Error(`Firestore OAuth2 token error: ${errMsg}`);
    err.httpStatus = resp.status;
    throw err;
  }
  const expiresInSec = Number(data.expires_in || 3500);
  firestoreTokenCache.set(cacheKey, {
    accessToken: data.access_token,
    expiresAtMs: nowMs + Math.max(60, expiresInSec) * 1000,
  });
  return { accessToken: data.access_token, projectId: sa.projectId };
}

function toFirestoreValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === "boolean") return { booleanValue: val };
  if (typeof val === "number") return { integerValue: String(Math.trunc(val)) };
  if (Array.isArray(val)) return { arrayValue: { values: val.map(toFirestoreValue) } };
  if (val && typeof val === "object" && val.__firestoreTimestampIso) {
    return { timestampValue: val.__firestoreTimestampIso };
  }
  return { stringValue: String(val) };
}

async function syncGameSettingsToFirestore(env, settingsRow) {
  const databaseId = String(env.FIREBASE_DATABASE_ID || DEFAULT_FIREBASE_DATABASE_ID).trim();
  const path = "config/gameSettings";
  const sa = parseFcmServiceAccount(env);
  if (!sa) {
    return {
      ok: false,
      configured: false,
      httpStatus: 0,
      code: "invalid-configuration",
      error: "FIREBASE_SERVICE_ACCOUNT_JSON secret not configured on Cloudflare Worker.",
      path,
      databaseId,
    };
  }
  const fetchImpl = typeof env.__FIRESTORE_FETCH__ === "function" ? env.__FIRESTORE_FETCH__ : fetch;
  try {
    const tokenInfo = await getFirestoreAccessToken(env);
    const projectId = tokenInfo.projectId || sa.projectId;
    const rank3 = (() => {
      try {
        const parsed = JSON.parse(settingsRow.rank_shares_3p_json || "[70,30,0]");
        return Array.isArray(parsed) && parsed.length === 3 ? parsed.map((n) => Math.trunc(Number(n) || 0)) : [70, 30, 0];
      } catch {
        return [70, 30, 0];
      }
    })();
    const rank4 = normalize4PShares(
      (() => {
        try {
          return JSON.parse(settingsRow.rank_shares_4p_json || "[70,15,10,5]");
        } catch {
          return [70, 15, 10, 5];
        }
      })()
    );
    const active = Number(settingsRow.maintenance_mode) === 1;
    const updatedIso = new Date(Number(settingsRow.updated_at || Date.now())).toISOString();
    const fields = {
      startingCoins: toFirestoreValue(clamp(settingsRow.starting_coins, 0, 100_000)),
      dailyRewardCoins: toFirestoreValue(clamp(settingsRow.daily_reward_coins, 0, 100_000)),
      winRewardCoins: toFirestoreValue(clamp(settingsRow.win_reward_coins, 0, 500_000)),
      entryFeeDefault: toFirestoreValue(clamp(settingsRow.entry_fee_default, 0, MAX_ENTRY_FEE_LIMIT)),
      commissionPercent: toFirestoreValue(clamp(settingsRow.commission_percent, 0, 50)),
      rankShares3P: toFirestoreValue(rank3),
      rankShares4P: toFirestoreValue(rank4),
      maintenanceMode: toFirestoreValue(active),
      maintenanceEstimatedMinutes: toFirestoreValue(clamp(settingsRow.maintenance_estimated_minutes ?? 150, 1, 43_200)),
      maintenanceMessage: toFirestoreValue(String(settingsRow.maintenance_message || "").trim().slice(0, 240)),
      maintenanceTitle: toFirestoreValue(String(settingsRow.maintenance_title || "").trim().slice(0, 80) || "SERVER MAINTENANCE"),
      maintenanceDescription: toFirestoreValue(String(settingsRow.maintenance_description || "").trim().slice(0, 240)),
      maintenanceStartedAtEpochMs: toFirestoreValue(active ? Math.max(0, Math.trunc(Number(settingsRow.maintenance_started_at_epoch_ms || 0))) : 0),
      maintenanceEndEpochMs: toFirestoreValue(active ? Math.max(0, Math.trunc(Number(settingsRow.maintenance_end_epoch_ms || 0))) : 0),
      updatedAt: toFirestoreValue({ __firestoreTimestampIso: updatedIso }),
    };
    const docUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents/${path}`;
    const resp = await fetchImpl(docUrl, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${tokenInfo.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ fields }),
    });
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const msg = body?.error?.message || `Firestore REST HTTP ${resp.status}`;
      return {
        ok: false,
        configured: true,
        httpStatus: resp.status,
        code: classifyBackendError(new Error(msg), resp.status),
        error: msg,
        path,
        projectId,
        databaseId,
      };
    }
    return {
      ok: true,
      configured: true,
      httpStatus: resp.status,
      code: "ok",
      path,
      projectId,
      databaseId,
    };
  } catch (err) {
    return {
      ok: false,
      configured: true,
      httpStatus: Number(err?.httpStatus || 0),
      code: classifyBackendError(err, Number(err?.httpStatus || 0)),
      error: String(err?.message || err),
      path,
      databaseId,
    };
  }
}

async function handleAdminDiagnostics(request, env) {
  const adminAuth = await requireAdmin(request, env);
  const projectId = String(env.FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_PROJECT_ID).trim();
  const databaseId = String(env.FIREBASE_DATABASE_ID || DEFAULT_FIREBASE_DATABASE_ID).trim();
  const sa = parseFcmServiceAccount(env);
  const dbCheck = await (async () => {
    try {
      const settings = await getSettings(env.DB);
      return {
        ok: true,
        code: "ok",
        maintenanceMode: Number(settings.maintenance_mode) === 1,
        updatedAt: Number(settings.updated_at || 0),
      };
    } catch (err) {
      return {
        ok: false,
        code: classifyBackendError(err),
        error: String(err?.message || err),
      };
    }
  })();

  let firestoreCheck;
  if (!sa) {
    firestoreCheck = {
      ok: false,
      configured: false,
      code: "invalid-configuration",
      error: "FIREBASE_SERVICE_ACCOUNT_JSON secret not configured on Worker.",
      path: "config/gameSettings",
      projectId,
      databaseId,
    };
  } else {
    const fetchImpl = typeof env.__FIRESTORE_FETCH__ === "function" ? env.__FIRESTORE_FETCH__ : fetch;
    try {
      const tokenInfo = await getFirestoreAccessToken(env);
      const docUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(tokenInfo.projectId || projectId)}/databases/${encodeURIComponent(databaseId)}/documents/config/gameSettings`;
      const resp = await fetchImpl(docUrl, {
        method: "GET",
        headers: { Authorization: `Bearer ${tokenInfo.accessToken}` },
      });
      const body = await resp.json().catch(() => ({}));
      if (resp.ok) {
        firestoreCheck = {
          ok: true,
          configured: true,
          httpStatus: resp.status,
          code: "ok",
          path: "config/gameSettings",
          projectId: tokenInfo.projectId || projectId,
          databaseId,
        };
      } else {
        const msg = body?.error?.message || `Firestore REST HTTP ${resp.status}`;
        firestoreCheck = {
          ok: false,
          configured: true,
          httpStatus: resp.status,
          code: classifyBackendError(new Error(msg), resp.status),
          error: msg,
          path: "config/gameSettings",
          projectId: tokenInfo.projectId || projectId,
          databaseId,
        };
      }
    } catch (err) {
      firestoreCheck = {
        ok: false,
        configured: true,
        httpStatus: Number(err?.httpStatus || 0),
        code: classifyBackendError(err, Number(err?.httpStatus || 0)),
        error: String(err?.message || err),
        path: "config/gameSettings",
        projectId,
        databaseId,
      };
    }
  }

  return jsonResponse(
    {
      ok: dbCheck.ok,
      service: "ludo-crown-backend",
      adminUid: adminAuth.uid,
      firebaseProjectId: projectId,
      firestoreDatabaseId: databaseId,
      serviceAccountConfigured: Boolean(sa),
      d1: dbCheck,
      firestore: firestoreCheck,
      serverTimeMs: Date.now(),
    },
    200,
    request,
    env
  );
}

function clearFcmTokenCache() {
  fcmTokenCache.clear();
  fcmTokenInFlight.clear();
  firestoreTokenCache.clear();
}

function delayMs(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractFcmErrorCode(errBody) {
  const details = Array.isArray(errBody?.error?.details) ? errBody.error.details : [];
  for (const d of details) {
    if (d?.errorCode) return String(d.errorCode).toUpperCase();
  }
  return String(errBody?.error?.status || "").toUpperCase();
}

async function sendFcmV1Message(env, payload) {
  const sa = parseFcmServiceAccount(env);
  if (!sa) {
    return { ok: false, skipped: true, reason: "FCM_NOT_CONFIGURED", invalidToken: false };
  }
  const fetchImpl = typeof env.__FCM_FETCH__ === "function" ? env.__FCM_FETCH__ : fetch;
  const baseRetryDelay = Number.isFinite(Number(env.__FCM_RETRY_DELAY_MS))
    ? Number(env.__FCM_RETRY_DELAY_MS)
    : 150;

  const category = String(payload.category || "NEW_GAME_UPDATES").toUpperCase();
  const channelId = payload.channelId || resolveChannelIdForCategory(category);
  const priority = String(payload.priority || "NORMAL").toUpperCase();
  const isHigh =
    priority === "HIGH" ||
    priority === "URGENT" ||
    NON_SUPPRESSIBLE_CATEGORIES.has(category) ||
    (BROADCAST_HIGH_CHANNELS.has(channelId) && priority !== "LOW");
  const deepLinkTarget = sanitizeDeepLinkTarget(payload.deepLinkTarget);
  const imageUrl = sanitizeHttpsPushImageUrl(payload.bannerImageUrl);
  const soundEnabled = payload.soundEnabled !== false;
  const vibrationEnabled = payload.vibrationEnabled !== false;

  const dataMap = {
    title: String(payload.title || "").slice(0, 120),
    description: String(payload.body || "").slice(0, 500),
    body: String(payload.body || "").slice(0, 500),
    category,
    channelId,
    deepLinkTarget,
    messageId: String(payload.messageId || ""),
    campaignId: String(payload.campaignId || ""),
    priority,
    actionText: String(payload.actionText || payload.ctaText || "").slice(0, 40),
    bannerImageUrl: imageUrl,
    roomCode: String(payload.roomCode || "").slice(0, 24),
    sentAtEpochMs: String(payload.sentAtEpochMs || Date.now()),
  };

  const isPrivateChannel =
    channelId === "ludo_crown_wallet" || channelId === "ludo_crown_account";
  const dedupTag = String(payload.messageId || payload.campaignId || "").slice(0, 64);

  const androidNotification = {
    channel_id: channelId,
    icon: "ic_notification_logo",
    color: "#D99600",
    default_sound: soundEnabled,
    default_vibrate_timings: vibrationEnabled,
    notification_priority: isHigh ? "PRIORITY_HIGH" : "PRIORITY_DEFAULT",
    visibility: isPrivateChannel ? "PRIVATE" : "PUBLIC",
  };
  if (soundEnabled) androidNotification.sound = "default";
  if (dedupTag) androidNotification.tag = dedupTag;
  if (imageUrl) androidNotification.image = imageUrl;

  const fcmBody = {
    message: {
      token: String(payload.token || ""),
      notification: {
        title: dataMap.title,
        body: dataMap.body,
        ...(imageUrl ? { image: imageUrl } : {}),
      },
      data: dataMap,
      android: {
        priority: isHigh ? "HIGH" : "NORMAL",
        ttl: "86400s",
        notification: androidNotification,
      },
    },
  };

  let authRefreshed = false;
  let lastError = "";
  const maxAttempts = 3;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let auth;
    try {
      auth = await getFcmAccessToken(env, { forceRefresh: authRefreshed });
    } catch (err) {
      return { ok: false, invalidToken: false, errorCode: "OAUTH_ERROR", error: String(err?.message || err) };
    }
    if (!auth) {
      return { ok: false, skipped: true, reason: "FCM_NOT_CONFIGURED", invalidToken: false };
    }

    const endpoint = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(auth.projectId)}/messages:send`;
    let resp;
    try {
      resp = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${auth.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(fcmBody),
      });
    } catch (netErr) {
      lastError = String(netErr?.message || netErr);
      if (attempt < maxAttempts) {
        await delayMs(baseRetryDelay * attempt);
        continue;
      }
      return { ok: false, invalidToken: false, errorCode: "NETWORK_ERROR", error: lastError };
    }

    const respJson = await resp.json().catch(() => ({}));
    if (resp.ok) {
      return {
        ok: true,
        fcmAccepted: true,
        fcmMessageId: String(respJson.name || ""),
        invalidToken: false,
      };
    }

    const errCode = extractFcmErrorCode(respJson);
    const errMsg = String(respJson?.error?.message || `FCM HTTP ${resp.status}`);
    lastError = `${errCode || resp.status}: ${errMsg}`.slice(0, 200);

    // 401: refresh cached Google OAuth2 token once and retry
    if (resp.status === 401 && !authRefreshed) {
      authRefreshed = true;
      continue;
    }

    // Invalid / unregistered / mismatched-project token: deactivate immediately, do not retry
    const isInvalidToken =
      resp.status === 404 ||
      errCode === "UNREGISTERED" ||
      errCode === "SENDER_ID_MISMATCH" ||
      (errCode === "INVALID_ARGUMENT" && /registration token|not a valid fcm|invalid.*token/i.test(errMsg));
    if (isInvalidToken) {
      return {
        ok: false,
        invalidToken: true,
        errorCode: errCode || "UNREGISTERED",
        error: lastError,
      };
    }

    // Transient / quota errors: bounded exponential backoff retry
    const isRetryable = resp.status === 429 || resp.status >= 500 || errCode === "UNAVAILABLE" || errCode === "INTERNAL" || errCode === "QUOTA_EXCEEDED";
    if (isRetryable && attempt < maxAttempts) {
      await delayMs(baseRetryDelay * attempt * attempt);
      continue;
    }

    return {
      ok: false,
      invalidToken: false,
      errorCode: errCode || `HTTP_${resp.status}`,
      error: lastError,
    };
  }

  return { ok: false, invalidToken: false, errorCode: "MAX_RETRIES", error: lastError };
}

async function emitEventNotification(env, event) {
  try {
    const db = env?.DB;
    if (!db || !event?.userId || !event?.eventId || !event?.title || !event?.description) return { ok: false, skipped: true };
    await ensureNotificationSchema(db);

    const now = Date.now();
    const userId = String(event.userId);
    const eventId = String(event.eventId).slice(0, 128);
    const category = String(event.category || "NEW_GAME_UPDATES").toUpperCase();
    const tabGroup = event.tabGroup || resolveTabGroupForCategory(category);
    const deepLinkTarget = sanitizeDeepLinkTarget(event.deepLinkTarget || "INBOX");
    const bannerImageUrl = sanitizeBannerUrl(event.bannerImageUrl || "", true);
    const ctaText = String(event.ctaText || "Open").slice(0, 40);
    const actionText = String(event.actionText || ctaText).slice(0, 40);
    const priority = String(event.priority || "NORMAL").toUpperCase();
    const msgId = `evt_${(await sha256Hex(`${userId}:${eventId}`)).slice(0, 24)}`;

    // Idempotent inbox creation (if event already processed for this user, do not send duplicate push)
    const insertRes = await db
      .prepare(
        `INSERT OR IGNORE INTO inbox_messages (
          message_id, user_id, campaign_id, event_id, sender_name, title, description,
          category, tab_group, banner_image_url, cta_text, action_text, deep_link_target,
          offer_label, reward_info, priority, visible_from_epoch_ms, expires_at_epoch_ms,
          event_ends_at_epoch_ms, created_at, updated_at
        ) VALUES (?, ?, '', ?, 'Ludo Crown', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        msgId,
        userId,
        eventId,
        String(event.title).slice(0, 120),
        String(event.description).slice(0, 500),
        category,
        tabGroup,
        bannerImageUrl,
        ctaText,
        actionText,
        deepLinkTarget,
        String(event.offerLabel || "").slice(0, 60),
        String(event.rewardInfo || "").slice(0, 120),
        priority,
        now,
        Number(event.expiresAtEpochMs || 0),
        Number(event.eventEndsAtEpochMs || 0),
        now,
        now
      )
      .run();

    if (!insertRes?.meta?.changes) {
      return { ok: true, duplicate: true, messageId: msgId };
    }

    const prefs = await db.prepare("SELECT * FROM notification_preferences WHERE user_id = ?").bind(userId).first();
    if (!isCategoryOptedIn(category, prefs)) {
      return { ok: true, messageId: msgId, optedOut: true, fcmAcceptedCount: 0 };
    }

    if (!parseFcmServiceAccount(env)) {
      return { ok: true, messageId: msgId, pushSkipped: "FCM_NOT_CONFIGURED", fcmAcceptedCount: 0 };
    }

    const tokenRows = await db
      .prepare("SELECT token_id, token FROM fcm_tokens WHERE user_id = ? AND enabled = 1 LIMIT 5")
      .bind(userId)
      .all();
    const tokens = tokenRows.results || [];
    if (tokens.length === 0) {
      return { ok: true, messageId: msgId, fcmAcceptedCount: 0 };
    }

    let fcmAcceptedCount = 0;
    let firstFcmId = "";
    const soundEnabled = prefs ? Number(prefs.sound_enabled ?? 1) !== 0 : true;
    const vibrationEnabled = prefs ? Number(prefs.vibration_enabled ?? 1) !== 0 : true;

    for (const row of tokens) {
      const sendRes = await sendFcmV1Message(env, {
        token: row.token,
        title: event.title,
        body: event.description,
        category,
        channelId: resolveChannelIdForCategory(category),
        priority,
        deepLinkTarget,
        messageId: msgId,
        campaignId: "",
        bannerImageUrl,
        actionText,
        soundEnabled,
        vibrationEnabled,
      });
      if (sendRes.ok) {
        fcmAcceptedCount++;
        if (!firstFcmId && sendRes.fcmMessageId) firstFcmId = sendRes.fcmMessageId;
        await db.prepare("UPDATE fcm_tokens SET last_success_at = ?, last_error = '', updated_at = ? WHERE token_id = ?")
          .bind(now, now, row.token_id)
          .run();
      } else if (sendRes.invalidToken) {
        await db.prepare("UPDATE fcm_tokens SET enabled = 0, disabled_reason = ?, last_error = ?, updated_at = ? WHERE token_id = ?")
          .bind(sendRes.errorCode || "UNREGISTERED", String(sendRes.error || "").slice(0, 200), now, row.token_id)
          .run();
      } else {
        await db.prepare("UPDATE fcm_tokens SET last_error = ?, updated_at = ? WHERE token_id = ?")
          .bind(String(sendRes.error || sendRes.errorCode || "SEND_FAILED").slice(0, 200), now, row.token_id)
          .run();
      }
    }

    await db.prepare("UPDATE inbox_messages SET push_attempted = 1, fcm_message_id = ?, updated_at = ? WHERE message_id = ?")
      .bind(firstFcmId, now, msgId)
      .run();

    return { ok: true, messageId: msgId, fcmAcceptedCount };
  } catch (err) {
    // CRITICAL: Notification failure must NEVER roll back or reject a committed wallet/match transaction.
    console.warn("emitEventNotification warning:", err?.message || err);
    return { ok: false, error: String(err?.message || err) };
  }
}

function serializePreferences(row, userId) {
  const flag = (k, def = true) => {
    if (!row || row[k] === undefined || row[k] === null) return def;
    return Number(row[k]) !== 0;
  };
  return {
    userId,
    generalEnabled: flag("general_enabled", true),
    rewardsEnabled: flag("rewards_enabled", true),
    walletEnabled: flag("wallet_enabled", true),
    gameEnabled: flag("game_enabled", true),
    promoEnabled: flag("promo_enabled", true),
    eventsEnabled: flag("events_enabled", true),
    tournamentsEnabled: flag("tournaments_enabled", true),
    updatesEnabled: flag("updates_enabled", true),
    soundEnabled: flag("sound_enabled", true),
    vibrationEnabled: flag("vibration_enabled", true),
    systemPermissionGranted: flag("system_permission_granted", false),
    updatedAt: Number(row?.updated_at || 0),
  };
}

function serializeInboxMessage(row) {
  const tabRaw = normalizeInboxTabFilter(row.tab_group);
  const now = Date.now();
  const rawRewardStatus = String(row.reward_status || "").toUpperCase();
  const rewardExpiresAt = Number(row.reward_expires_at || 0);
  const resolvedRewardStatus =
    rawRewardStatus === "PENDING" && rewardExpiresAt > 0 && now >= rewardExpiresAt
      ? "EXPIRED"
      : rawRewardStatus;
  const effectiveCtaText =
    resolvedRewardStatus === "CLAIMED"
      ? "CLAIMED"
      : resolvedRewardStatus === "EXPIRED"
        ? "EXPIRED"
        : row.cta_text || "";
  return {
    id: row.message_id,
    messageId: row.message_id,
    userId: row.user_id,
    campaignId: row.campaign_id || "",
    eventId: row.event_id || "",
    senderName: row.sender_name || "Ludo Crown",
    title: row.title || "",
    description: row.description || "",
    category: row.category || "NEW_GAME_UPDATES",
    tabGroup: tabRaw || resolveTabGroupForCategory(row.category),
    bannerImageUrl: row.banner_image_url || "",
    ctaText: effectiveCtaText,
    actionText: resolvedRewardStatus ? effectiveCtaText : (row.action_text || row.cta_text || ""),
    deepLinkTarget: row.deep_link_target || "INBOX",
    offerLabel: row.offer_label || "",
    rewardInfo: row.reward_info || "",
    rewardId: row.reward_id || "",
    rewardType: row.reward_type || "",
    rewardAmount: Number(row.reward_amount || 0),
    rewardStatus: resolvedRewardStatus,
    claimedAt: Number(row.reward_claimed_at || 0),
    transactionReference: row.reward_tx_ref || "",
    priority: row.priority || "NORMAL",
    fcmMessageId: row.fcm_message_id || "",
    read: Number(row.read || 0) !== 0,
    clicked: Number(row.clicked || 0) !== 0,
    ctaClicked: Number(row.cta_clicked || 0) !== 0,
    pushAttempted: Number(row.push_attempted || 0) !== 0,
    pushDelivered: Number(row.push_delivered || 0) !== 0,
    visibleFromEpochMs: Number(row.visible_from_epoch_ms || 0),
    expiresAtEpochMs: Number(row.expires_at_epoch_ms || 0),
    eventEndsAtEpochMs: Number(row.event_ends_at_epoch_ms || 0),
    readAt: Number(row.read_at || 0),
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
  };
}

async function handleGetInbox(request, env) {
  const auth = await requireAuth(request, env);
  await ensureNotificationSchema(env.DB);
  await ensureClaimableRewardsSchema(env.DB);
  const url = new URL(request.url);
  const now = Date.now();
  const limit = clamp(url.searchParams.get("limit") ?? 30, 1, 100);
  const offset = clamp(url.searchParams.get("offset") ?? 0, 0, 5000);
  const tabFilter = normalizeInboxTabFilter(url.searchParams.get("tab") || "");
  const categoryFilter = String(url.searchParams.get("category") || "").trim().toUpperCase();
  const unreadOnly = url.searchParams.get("unreadOnly") === "true" || tabFilter === "UNREAD";

  const whereParts = [
    "im.user_id = ?",
    "im.deleted = 0",
    "(im.visible_from_epoch_ms = 0 OR im.visible_from_epoch_ms <= ?)",
    "(im.expires_at_epoch_ms = 0 OR im.expires_at_epoch_ms > ?)",
  ];
  const binds = [auth.uid, now, now];

  if (unreadOnly) {
    whereParts.push("im.read = 0");
  }
  if (tabFilter && tabFilter !== "ALL" && tabFilter !== "UNREAD") {
    if (tabFilter === "ANNOUNCEMENTS") {
      whereParts.push("(im.tab_group = 'ANNOUNCEMENTS' OR im.tab_group = 'SYSTEM')");
    } else {
      whereParts.push("im.tab_group = ?");
      binds.push(tabFilter);
    }
  }
  if (categoryFilter) {
    whereParts.push("im.category = ?");
    binds.push(categoryFilter);
  }

  const whereSql = whereParts.join(" AND ");
  const rows = await env.DB.prepare(
    `SELECT im.*,
            cr.reward_id AS reward_id,
            cr.reward_type AS reward_type,
            cr.amount AS reward_amount,
            cr.status AS reward_status,
            cr.claimed_at AS reward_claimed_at,
            cr.expires_at AS reward_expires_at,
            cr.transaction_reference AS reward_tx_ref
     FROM inbox_messages im
     LEFT JOIN claimable_rewards cr
       ON cr.reward_id = im.event_id AND cr.user_id = im.user_id
     WHERE ${whereSql}
     ORDER BY im.created_at DESC
     LIMIT ? OFFSET ?`
  )
    .bind(...binds, limit + 1, offset)
    .all();

  const rawList = rows.results || [];
  const hasMore = rawList.length > limit;
  const pageRows = hasMore ? rawList.slice(0, limit) : rawList;

  const countRow = await env.DB.prepare(
    `SELECT
       COUNT(*) AS total_count,
       SUM(CASE WHEN read = 0 THEN 1 ELSE 0 END) AS unread_count
     FROM inbox_messages
     WHERE user_id = ? AND deleted = 0
       AND (visible_from_epoch_ms = 0 OR visible_from_epoch_ms <= ?)
       AND (expires_at_epoch_ms = 0 OR expires_at_epoch_ms > ?)`
  )
    .bind(auth.uid, now, now)
    .first();

  return jsonResponse(
    {
      messages: pageRows.map(serializeInboxMessage),
      totalCount: Number(countRow?.total_count || 0),
      unreadCount: Number(countRow?.unread_count || 0),
      hasMore,
      limit,
      offset,
    },
    200,
    request,
    env
  );
}

async function handleGetUnreadCount(request, env) {
  const auth = await requireAuth(request, env);
  await ensureNotificationSchema(env.DB);
  const now = Date.now();
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS unread_count FROM inbox_messages
     WHERE user_id = ? AND deleted = 0 AND read = 0
       AND (visible_from_epoch_ms = 0 OR visible_from_epoch_ms <= ?)
       AND (expires_at_epoch_ms = 0 OR expires_at_epoch_ms > ?)`
  )
    .bind(auth.uid, now, now)
    .first();
  return jsonResponse({ unreadCount: Number(row?.unread_count || 0) }, 200, request, env);
}

async function handleInboxAction(request, env, messageId, action) {
  const auth = await requireAuth(request, env);
  await ensureNotificationSchema(env.DB);
  const now = Date.now();
  if (action === "read_all") {
    const unreadCampRows = await env.DB.prepare(
      "SELECT DISTINCT campaign_id FROM inbox_messages WHERE user_id = ? AND deleted = 0 AND read = 0 AND campaign_id != ''"
    )
      .bind(auth.uid)
      .all();
    await env.DB.prepare(
      "UPDATE inbox_messages SET read = 1, read_at = COALESCE(NULLIF(read_at, 0), ?), updated_at = ? WHERE user_id = ? AND deleted = 0 AND read = 0"
    )
      .bind(now, now, auth.uid)
      .run();
    for (const r of unreadCampRows.results || []) {
      await env.DB.batch([
        env.DB.prepare("UPDATE campaign_engagements SET read = 1, read_at = COALESCE(NULLIF(read_at, 0), ?), updated_at = ? WHERE campaign_id = ? AND user_id = ? AND read = 0")
          .bind(now, now, r.campaign_id, auth.uid),
        env.DB.prepare("UPDATE notification_campaigns SET read_count = (SELECT COUNT(*) FROM campaign_engagements WHERE campaign_id = ? AND read = 1) WHERE campaign_id = ?")
          .bind(r.campaign_id, r.campaign_id),
      ]);
    }
    return jsonResponse({ ok: true, unreadCount: 0 }, 200, request, env);
  }
  if (action === "clear_all") {
    await env.DB.prepare("UPDATE inbox_messages SET deleted = 1, updated_at = ? WHERE user_id = ? AND deleted = 0")
      .bind(now, auth.uid)
      .run();
    return jsonResponse({ cleared: true, unreadCount: 0 }, 200, request, env);
  }
  const msg = await env.DB.prepare("SELECT * FROM inbox_messages WHERE message_id = ? AND user_id = ? AND deleted = 0")
    .bind(messageId, auth.uid)
    .first();
  if (!msg) throw new HttpError(404, "Inbox message not found");

  if (action === "delete") {
    await env.DB.prepare("UPDATE inbox_messages SET deleted = 1, updated_at = ? WHERE message_id = ? AND user_id = ?")
      .bind(now, messageId, auth.uid)
      .run();
    return jsonResponse({ deleted: true }, 200, request, env);
  }
  if (action === "delivered") {
    await env.DB.prepare("UPDATE inbox_messages SET push_delivered = 1, updated_at = ? WHERE message_id = ? AND user_id = ?")
      .bind(now, messageId, auth.uid)
      .run();
    if (msg.campaign_id && Number(msg.push_delivered) === 0) {
      await env.DB.batch([
        env.DB.prepare("UPDATE campaign_engagements SET push_delivered = 1, updated_at = ? WHERE campaign_id = ? AND user_id = ?")
          .bind(now, msg.campaign_id, auth.uid),
        env.DB.prepare("UPDATE notification_campaigns SET delivered_count = (SELECT COUNT(*) FROM campaign_engagements WHERE campaign_id = ? AND push_delivered = 1) WHERE campaign_id = ?")
          .bind(msg.campaign_id, msg.campaign_id),
      ]);
    }
    return jsonResponse({ ok: true, delivered: true }, 200, request, env);
  }
  if (action === "read") {
    await env.DB.prepare("UPDATE inbox_messages SET read = 1, read_at = ?, updated_at = ? WHERE message_id = ? AND user_id = ?")
      .bind(msg.read_at || now, now, messageId, auth.uid)
      .run();
    if (msg.campaign_id && Number(msg.read) === 0) {
      await env.DB.batch([
        env.DB.prepare("UPDATE campaign_engagements SET read = 1, read_at = ?, updated_at = ? WHERE campaign_id = ? AND user_id = ?")
          .bind(now, now, msg.campaign_id, auth.uid),
        env.DB.prepare("UPDATE notification_campaigns SET read_count = (SELECT COUNT(*) FROM campaign_engagements WHERE campaign_id = ? AND read = 1) WHERE campaign_id = ?")
          .bind(msg.campaign_id, msg.campaign_id),
      ]);
    }
  } else if (action === "cta") {
    await env.DB.prepare("UPDATE inbox_messages SET read = 1, clicked = 1, cta_clicked = 1, read_at = ?, updated_at = ? WHERE message_id = ? AND user_id = ?")
      .bind(msg.read_at || now, now, messageId, auth.uid)
      .run();
    if (msg.campaign_id) {
      await env.DB.batch([
        env.DB.prepare("UPDATE campaign_engagements SET read = 1, clicked = 1, cta_clicked = 1, read_at = COALESCE(NULLIF(read_at, 0), ?), updated_at = ? WHERE campaign_id = ? AND user_id = ?")
          .bind(now, now, msg.campaign_id, auth.uid),
        env.DB.prepare(
          `UPDATE notification_campaigns SET
             read_count = (SELECT COUNT(*) FROM campaign_engagements WHERE campaign_id = ? AND read = 1),
             click_through_count = (SELECT COUNT(*) FROM campaign_engagements WHERE campaign_id = ? AND clicked = 1),
             cta_click_count = (SELECT COUNT(*) FROM campaign_engagements WHERE campaign_id = ? AND cta_clicked = 1)
           WHERE campaign_id = ?`
        ).bind(msg.campaign_id, msg.campaign_id, msg.campaign_id, msg.campaign_id),
      ]);
    }
  }
  return jsonResponse({ ok: true }, 200, request, env);
}

async function handleNotificationPreferences(request, env) {
  const auth = await requireAuth(request, env);
  await ensureNotificationSchema(env.DB);
  if (request.method === "GET") {
    const row = await env.DB.prepare("SELECT * FROM notification_preferences WHERE user_id = ?")
      .bind(auth.uid)
      .first();
    return jsonResponse({ preferences: serializePreferences(row, auth.uid) }, 200, request, env);
  }
  const body = await readJsonBody(request);
  const existing = await env.DB.prepare("SELECT * FROM notification_preferences WHERE user_id = ?")
    .bind(auth.uid)
    .first();
  const pick = (field, col, def = true) => {
    if (typeof body[field] === "boolean") return body[field] ? 1 : 0;
    if (existing && existing[col] !== undefined && existing[col] !== null) return Number(existing[col]) !== 0 ? 1 : 0;
    return def ? 1 : 0;
  };
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO notification_preferences (
      user_id, general_enabled, rewards_enabled, wallet_enabled, game_enabled,
      promo_enabled, events_enabled, tournaments_enabled, updates_enabled,
      sound_enabled, vibration_enabled, system_permission_granted, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      general_enabled = excluded.general_enabled,
      rewards_enabled = excluded.rewards_enabled,
      wallet_enabled = excluded.wallet_enabled,
      game_enabled = excluded.game_enabled,
      promo_enabled = excluded.promo_enabled,
      events_enabled = excluded.events_enabled,
      tournaments_enabled = excluded.tournaments_enabled,
      updates_enabled = excluded.updates_enabled,
      sound_enabled = excluded.sound_enabled,
      vibration_enabled = excluded.vibration_enabled,
      system_permission_granted = excluded.system_permission_granted,
      updated_at = excluded.updated_at`
  )
    .bind(
      auth.uid,
      pick("generalEnabled", "general_enabled", true),
      pick("rewardsEnabled", "rewards_enabled", true),
      pick("walletEnabled", "wallet_enabled", true),
      pick("gameEnabled", "game_enabled", true),
      pick("promoEnabled", "promo_enabled", true),
      pick("eventsEnabled", "events_enabled", true),
      pick("tournamentsEnabled", "tournaments_enabled", true),
      pick("updatesEnabled", "updates_enabled", true),
      pick("soundEnabled", "sound_enabled", true),
      pick("vibrationEnabled", "vibration_enabled", true),
      pick("systemPermissionGranted", "system_permission_granted", false),
      now
    )
    .run();
  const updated = await env.DB.prepare("SELECT * FROM notification_preferences WHERE user_id = ?")
    .bind(auth.uid)
    .first();
  return jsonResponse({ saved: true, preferences: serializePreferences(updated, auth.uid) }, 200, request, env);
}

async function handleFcmToken(request, env) {
  const auth = await requireAuth(request, env);
  await ensureNotificationSchema(env.DB);
  const body = await readJsonBody(request);
  const token = String(body.token || "").trim();
  if (!token || token.length < 10 || token.length > 4096) {
    throw new HttpError(400, "Valid FCM token is required");
  }
  const now = Date.now();
  // Light per-user rate limit: max 20 token mutations per 60s
  const rlKey = `fcm_${auth.uid}`;
  const rl = tokenRegisterRateMap.get(rlKey);
  if (rl && now - rl.windowStart < 60_000) {
    if (rl.count >= 20) throw new HttpError(429, "Too many FCM token updates. Please retry shortly.");
    rl.count++;
  } else {
    tokenRegisterRateMap.set(rlKey, { windowStart: now, count: 1 });
  }

  const tokenId = (await sha256Hex(token)).slice(0, 32);
  if (request.method === "DELETE") {
    await env.DB.prepare(
      "UPDATE fcm_tokens SET enabled = 0, disabled_reason = 'USER_UNREGISTERED', updated_at = ? WHERE token_id = ? AND user_id = ?"
    )
      .bind(now, tokenId, auth.uid)
      .run();
    return jsonResponse({ unregistered: true, tokenId }, 200, request, env);
  }

  const previousToken = String(body.previousToken || "").trim();
  if (previousToken && previousToken !== token) {
    const prevId = (await sha256Hex(previousToken)).slice(0, 32);
    await env.DB.prepare(
      "UPDATE fcm_tokens SET enabled = 0, disabled_reason = 'TOKEN_ROTATED', updated_at = ? WHERE token_id = ? AND user_id = ?"
    )
      .bind(now, prevId, auth.uid)
      .run();
  }

  const platform = String(body.platform || "ANDROID").toUpperCase().slice(0, 16);
  const deviceId = String(body.deviceId || "").slice(0, 64);
  const appVersion = String(body.appVersion || "").slice(0, 32);
  await env.DB.prepare(
    `INSERT INTO fcm_tokens (token_id, user_id, token, platform, device_id, app_version, enabled, disabled_reason, last_error, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, '', '', ?)
     ON CONFLICT(token_id) DO UPDATE SET
       user_id = excluded.user_id,
       platform = excluded.platform,
       device_id = CASE WHEN excluded.device_id != '' THEN excluded.device_id ELSE fcm_tokens.device_id END,
       app_version = excluded.app_version,
       enabled = 1,
       disabled_reason = '',
       last_error = '',
       updated_at = excluded.updated_at`
  )
    .bind(tokenId, auth.uid, token, platform, deviceId, appVersion, now)
    .run();
  return jsonResponse({ registered: true, tokenId }, 200, request, env);
}

// 8. ADMIN PANEL ENDPOINTS (RBAC Protected via requireAdmin)
async function writeAdminAuditLog(db, adminAuth, action, targetUid, targetName, details) {
  await db
    .prepare(
      `INSERT INTO admin_logs (id, admin_uid, admin_email, action, target_uid, target_name, details, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      randomId("alog"),
      adminAuth.uid,
      adminAuth.email,
      action,
      String(targetUid || ""),
      String(targetName || ""),
      String(details || "").slice(0, 400),
      Date.now()
    )
    .run();
}

async function handleAdminListUsers(request, env) {
  await requireAdmin(request, env);
  const usersRes = await env.DB.prepare("SELECT * FROM users ORDER BY updated_at DESC LIMIT 100").all();
  const walletsRes = await env.DB.prepare("SELECT * FROM wallets ORDER BY updated_at DESC LIMIT 100").all();
  const walletMap = new Map((walletsRes.results || []).map((w) => [w.user_id, w]));
  return jsonResponse(
    {
      users: (usersRes.results || []).map((u) => serializeUser(u, walletMap.get(u.user_id))),
      wallets: (walletsRes.results || []).map((w) => serializeWallet(w)),
    },
    200,
    request,
    env
  );
}

async function handleAdminAdjustWallet(request, env, targetUid) {
  const adminAuth = await requireAdmin(request, env);
  await ensureNotificationSchema(env.DB);
  await ensureClaimableRewardsSchema(env.DB);
  const body = await readJsonBody(request);
  const targetUser = await env.DB.prepare("SELECT * FROM users WHERE user_id = ?").bind(targetUid).first();
  if (!targetUser) throw new HttpError(404, "Target user not found");
  const targetWallet = await env.DB.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(targetUid).first();

  const curCoins = Number(targetUser.coins);
  const curComputed = computeRoyalGems(targetUser);
  const curDiamonds = targetWallet ? Number(targetWallet.diamonds) : curComputed;

  let requestedCoins = curCoins;
  if (body.setCoins !== undefined) {
    requestedCoins = clamp(body.setCoins, 0, MAX_COINS);
  } else if (body.coinDelta !== undefined) {
    const delta = clamp(body.coinDelta, -MAX_ADMIN_COIN_DELTA, MAX_ADMIN_COIN_DELTA);
    requestedCoins = clamp(curCoins + delta, 0, MAX_COINS);
  }

  let requestedDiamonds = curDiamonds;
  if (body.setDiamonds !== undefined) {
    requestedDiamonds = clamp(body.setDiamonds, 0, MAX_GEMS);
  } else if (body.diamondDelta !== undefined) {
    const dDelta = clamp(body.diamondDelta, -MAX_ADMIN_GEM_DELTA, MAX_ADMIN_GEM_DELTA);
    requestedDiamonds = clamp(curDiamonds + dDelta, 0, MAX_GEMS);
  } else if (body.setBonusGems !== undefined) {
    const explicitBonusGems = clamp(body.setBonusGems, 0, MAX_GEMS);
    requestedDiamonds = computeRoyalGems({ ...targetUser, bonus_gems: explicitBonusGems });
  }

  const coinDiff = requestedCoins - curCoins;
  const diamondDiff = requestedDiamonds - curDiamonds;
  const reason = String(body.reason || "Admin Panel adjustment").slice(0, 140);
  const now = Date.now();
  const txEventBase = String(body.idempotencyKey || `${now}_${adminAuth.uid}`).trim().slice(0, 110);

  // CRITICAL: Positive Coin & Diamond sends must NEVER be credited directly to the wallet.
  // Convert every positive increase into a PENDING claimable_rewards record with a CLAIM Inbox notification.
  const pendingCoinCredit = coinDiff > 0 ? coinDiff : 0;
  const pendingDiamondCredit = diamondDiff > 0 ? diamondDiff : 0;
  const directCoinDebit = coinDiff < 0 ? coinDiff : 0;
  const directDiamondDebit = diamondDiff < 0 ? diamondDiff : 0;

  if (directCoinDebit !== 0 || directDiamondDebit !== 0) {
    const nextCoins = Math.max(0, curCoins + directCoinDebit);
    const nextDiamonds = Math.max(0, curDiamonds + directDiamondDebit);
    const nextBonusGemsVal = Math.max(0, Number(targetUser.bonus_gems) + directDiamondDebit);

    const stmts = [
      env.DB.prepare("UPDATE users SET coins = ?, bonus_gems = ?, updated_at = ? WHERE user_id = ?")
        .bind(nextCoins, nextBonusGemsVal, now, targetUid),
      env.DB.prepare(
        `INSERT INTO wallets (user_id, username, coins, diamonds, gems, royal_gems, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           coins = excluded.coins, diamonds = excluded.diamonds, gems = excluded.gems, royal_gems = excluded.royal_gems, updated_at = excluded.updated_at`
      ).bind(targetUid, targetUser.username, nextCoins, nextDiamonds, nextDiamonds, nextDiamonds, targetUser.status, now),
      env.DB.prepare("UPDATE leaderboard SET coins = ?, updated_at = ? WHERE user_id = ?")
        .bind(nextCoins, now, targetUid),
    ];

    if (directCoinDebit !== 0) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO transactions (id, user_id, amount, currency, kind, description, reference_id, created_at)
           VALUES (?, ?, ?, 'COINS', 'ADMIN_ADJUST', ?, ?, ?)`
        ).bind(randomId("admtx"), targetUid, clamp(directCoinDebit, -1_000_000, 1_000_000), reason, adminAuth.uid, now)
      );
    }
    if (directDiamondDebit !== 0) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO transactions (id, user_id, amount, currency, kind, description, reference_id, created_at)
           VALUES (?, ?, ?, 'DIAMONDS', 'ADMIN_ADJUST', ?, ?, ?)`
        ).bind(randomId("admtx"), targetUid, clamp(directDiamondDebit, -1_000_000, 1_000_000), reason, adminAuth.uid, now)
      );
    }

    await env.DB.batch(stmts);
    await writeAdminAuditLog(
      env.DB,
      adminAuth,
      "WALLET_ADJUST",
      targetUid,
      targetUser.username,
      `coinsDelta=${directCoinDebit}, diamondDelta=${directDiamondDebit}; ${reason}`
    );

    if (directCoinDebit !== 0) {
      const amtFmt = Math.abs(directCoinDebit).toLocaleString("en-US");
      await emitEventNotification(env, {
        userId: targetUid,
        eventId: `adm_wallet_coin_${txEventBase}_${directCoinDebit}`,
        title: "Wallet Balance Adjusted",
        description: `${amtFmt} Coins were deducted from your LUDO HERO wallet.`,
        category: "WALLET_DEBIT",
        tabGroup: "WALLET",
        ctaText: "Open Wallet",
        deepLinkTarget: "WALLET",
        rewardInfo: `-${amtFmt} Coins`,
        priority: "HIGH",
      });
    }
    if (directDiamondDebit !== 0) {
      const amtFmt = Math.abs(directDiamondDebit).toLocaleString("en-US");
      await emitEventNotification(env, {
        userId: targetUid,
        eventId: `adm_wallet_diamond_${txEventBase}_${directDiamondDebit}`,
        title: "Wallet Balance Adjusted",
        description: `${amtFmt} Diamonds were deducted from your LUDO HERO wallet.`,
        category: "WALLET_DEBIT",
        tabGroup: "WALLET",
        ctaText: "Open Wallet",
        deepLinkTarget: "WALLET",
        rewardInfo: `-${amtFmt} Diamonds`,
        priority: "HIGH",
      });
    }
  }

  const pendingRewards = [];
  const baseIdem = body.idempotencyKey ? String(body.idempotencyKey).trim().slice(0, 110) : "";
  if (pendingCoinCredit > 0) {
    const res = await createPendingClaimableReward(env, {
      adminAuth,
      targetUser,
      rewardType: "COIN",
      amount: pendingCoinCredit,
      idempotencyKey: baseIdem ? `${baseIdem}_COIN` : "",
      expiresAt: 0,
      now,
    });
    pendingRewards.push(res.reward);
  }
  if (pendingDiamondCredit > 0) {
    const res = await createPendingClaimableReward(env, {
      adminAuth,
      targetUser,
      rewardType: "DIAMOND",
      amount: pendingDiamondCredit,
      idempotencyKey: baseIdem ? `${baseIdem}_DIAMOND` : "",
      expiresAt: 0,
      now,
    });
    pendingRewards.push(res.reward);
  }

  const freshUser = await env.DB.prepare("SELECT * FROM users WHERE user_id = ?").bind(targetUid).first();
  const freshWallet = await env.DB.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(targetUid).first();
  return jsonResponse(
    {
      updated: true,
      pendingClaimRequired: pendingRewards.length > 0,
      pendingRewards,
      user: serializeUser(freshUser, freshWallet),
      wallet: serializeWallet(freshWallet, freshUser),
    },
    200,
    request,
    env
  );
}

// ---------------------------------------------------------------------------
// Claimable Coin & Diamond Reward System (Admin Send -> PENDING -> Atomic Claim)
// ---------------------------------------------------------------------------

async function ensureClaimableRewardsSchema(db) {
  if (!db || claimableRewardsSchemaReadyDbs.has(db)) return;
  try {
    await db
      .prepare(
        `CREATE TABLE IF NOT EXISTS claimable_rewards (
          reward_id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          user_name TEXT NOT NULL DEFAULT '',
          reward_type TEXT NOT NULL CHECK (reward_type IN ('COIN', 'DIAMOND')),
          amount INTEGER NOT NULL CHECK (amount > 0),
          status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'CLAIMED', 'EXPIRED')),
          created_at INTEGER NOT NULL,
          claimed_at INTEGER NOT NULL DEFAULT 0,
          expires_at INTEGER NOT NULL DEFAULT 0,
          transaction_reference TEXT NOT NULL DEFAULT '',
          created_by TEXT NOT NULL DEFAULT '',
          inbox_message_id TEXT NOT NULL DEFAULT '',
          idempotency_key TEXT NOT NULL DEFAULT ''
        )`
      )
      .run();
    await db
      .prepare("CREATE INDEX IF NOT EXISTS idx_claimable_rewards_user ON claimable_rewards(user_id, status, created_at DESC)")
      .run();
    await db
      .prepare("CREATE INDEX IF NOT EXISTS idx_claimable_rewards_status ON claimable_rewards(status, created_at DESC)")
      .run();
    await db
      .prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_claimable_rewards_idem ON claimable_rewards(created_by, idempotency_key) WHERE idempotency_key != ''")
      .run();
  } catch {
    // Best-effort idempotent DDL for older live D1 instances
  }
  claimableRewardsSchemaReadyDbs.add(db);
}

function normalizeClaimableRewardType(raw) {
  const clean = String(raw || "").trim().toUpperCase();
  if (clean === "COIN" || clean === "COINS") return "COIN";
  if (clean === "DIAMOND" || clean === "DIAMONDS" || clean === "GEM" || clean === "GEMS") return "DIAMOND";
  return "";
}

function serializeClaimableReward(row, nowMs = Date.now()) {
  const rawStatus = String(row?.status || "PENDING").toUpperCase();
  const expiresAt = Number(row?.expires_at || 0);
  const status = rawStatus === "PENDING" && expiresAt > 0 && nowMs >= expiresAt ? "EXPIRED" : rawStatus;
  return {
    rewardId: row.reward_id,
    userId: row.user_id,
    userName: row.user_name || "",
    rewardType: row.reward_type,
    amount: Number(row.amount || 0),
    status,
    createdAt: Number(row.created_at || 0),
    claimedAt: Number(row.claimed_at || 0),
    expiresAt,
    transactionReference: row.transaction_reference || "",
    createdBy: row.created_by || "",
    inboxMessageId: row.inbox_message_id || "",
  };
}

function buildRewardNotificationCopy(rewardType, amount) {
  const formatted = Number(amount).toLocaleString("en-US");
  if (rewardType === "DIAMOND") {
    return {
      title: "🎉 Congratulations!",
      description: `You've received ${formatted} Diamonds from LUDO HERO!`,
      rewardInfo: `+${formatted} Diamonds`,
      ctaText: "CLAIM",
    };
  }
  return {
    title: "🎉 Congratulations!",
    description: `You've received ${formatted} Coins from LUDO HERO!`,
    rewardInfo: `+${formatted} Coins`,
    ctaText: "CLAIM",
  };
}

async function createPendingClaimableReward(env, {
  adminAuth,
  targetUser,
  rewardType,
  amount,
  idempotencyKey = "",
  expiresAt = 0,
  now = Date.now(),
}) {
  const targetUid = targetUser.user_id;
  const cleanIdem = String(idempotencyKey || "").trim().slice(0, 128);

  // Check idempotency key so accidental double-clicks never create duplicate pending rewards
  if (cleanIdem) {
    const existing = await env.DB.prepare(
      "SELECT * FROM claimable_rewards WHERE created_by = ? AND idempotency_key = ?"
    )
      .bind(adminAuth.uid, cleanIdem)
      .first();
    if (existing) {
      return {
        created: false,
        duplicate: true,
        reward: serializeClaimableReward(existing, now),
        notification: { ok: true, duplicate: true, messageId: existing.inbox_message_id || "" },
      };
    }
  }

  const rewardId = randomId("rwd");
  const userName = String(targetUser.username || "Player").slice(0, 80);

  // Store strictly as PENDING — NEVER credit wallet here!
  await env.DB.prepare(
    `INSERT INTO claimable_rewards (
      reward_id, user_id, user_name, reward_type, amount, status,
      created_at, claimed_at, expires_at, transaction_reference,
      created_by, inbox_message_id, idempotency_key
    ) VALUES (?, ?, ?, ?, ?, 'PENDING', ?, 0, ?, '', ?, '', ?)`
  )
    .bind(rewardId, targetUid, userName, rewardType, amount, now, expiresAt, adminAuth.uid, cleanIdem)
    .run();

  await writeAdminAuditLog(
    env.DB,
    adminAuth,
    "REWARD_SENT",
    targetUid,
    userName,
    `rewardId=${rewardId}, type=${rewardType}, amount=${amount}, status=PENDING`
  );

  // Automatically create In-App Inbox message + dispatch FCM HTTP v1 push using rewardId for deduplication
  const copy = buildRewardNotificationCopy(rewardType, amount);
  const notifRes = await emitEventNotification(env, {
    userId: targetUid,
    eventId: rewardId,
    title: copy.title,
    description: copy.description,
    category: "WALLET_CREDIT",
    tabGroup: "WALLET",
    ctaText: copy.ctaText,
    actionText: copy.ctaText,
    deepLinkTarget: "INBOX",
    rewardInfo: copy.rewardInfo,
    priority: "HIGH",
    expiresAtEpochMs: expiresAt,
  });

  if (notifRes?.messageId) {
    await env.DB.prepare("UPDATE claimable_rewards SET inbox_message_id = ? WHERE reward_id = ?")
      .bind(notifRes.messageId, rewardId)
      .run();
  }

  const saved = await env.DB.prepare("SELECT * FROM claimable_rewards WHERE reward_id = ?").bind(rewardId).first();
  return {
    created: true,
    duplicate: false,
    reward: serializeClaimableReward(saved, now),
    notification: notifRes,
  };
}

async function handleAdminSendReward(request, env) {
  const adminAuth = await requireAdmin(request, env);
  await ensureNotificationSchema(env.DB);
  await ensureClaimableRewardsSchema(env.DB);
  const body = await readJsonBody(request);

  const targetUid = String(body.userId || body.targetUid || "").trim();
  if (!targetUid) throw new HttpError(400, "Target userId is required");

  const rewardType = normalizeClaimableRewardType(body.rewardType || body.currency || body.type);
  if (!rewardType) throw new HttpError(400, "Invalid rewardType. Must be COIN or DIAMOND.");

  const rawAmount = Number(body.amount);
  if (!Number.isFinite(rawAmount) || !Number.isInteger(rawAmount) || rawAmount <= 0) {
    throw new HttpError(400, "Reward amount must be a positive whole number.");
  }
  const maxAllowed = rewardType === "COIN" ? MAX_ADMIN_COIN_DELTA : MAX_ADMIN_GEM_DELTA;
  if (rawAmount > maxAllowed) {
    throw new HttpError(400, `Reward amount exceeds maximum allowed limit (${maxAllowed.toLocaleString("en-US")}).`);
  }

  const targetUser = await env.DB.prepare("SELECT * FROM users WHERE user_id = ?").bind(targetUid).first();
  if (!targetUser) throw new HttpError(404, "Target user not found");

  const now = Date.now();
  let expiresAt = 0;
  if (body.expiresAt !== undefined && Number(body.expiresAt) > 0) {
    const exp = Number(body.expiresAt);
    if (exp <= now) throw new HttpError(400, "expiresAt must be in the future.");
    expiresAt = Math.floor(exp);
  } else if (body.expiresInDays !== undefined && Number(body.expiresInDays) > 0) {
    const days = clamp(body.expiresInDays, 1, 365);
    expiresAt = now + days * 24 * 60 * 60 * 1000;
  }

  const result = await createPendingClaimableReward(env, {
    adminAuth,
    targetUser,
    rewardType,
    amount: rawAmount,
    idempotencyKey: body.idempotencyKey || "",
    expiresAt,
    now,
  });

  if (result.duplicate) {
    return jsonResponse(
      {
        created: false,
        duplicate: true,
        reward: result.reward,
        notification: result.notification,
      },
      200,
      request,
      env
    );
  }

  return jsonResponse(
    {
      created: true,
      reward: result.reward,
      notification: result.notification,
    },
    201,
    request,
    env
  );
}

async function handleAdminListRewards(request, env) {
  await requireAdmin(request, env);
  await ensureClaimableRewardsSchema(env.DB);
  const url = new URL(request.url);
  const now = Date.now();
  const limit = clamp(url.searchParams.get("limit") ?? 100, 1, 200);
  const statusFilter = String(url.searchParams.get("status") || "").trim().toUpperCase();
  const userIdFilter = String(url.searchParams.get("userId") || "").trim();

  // Lazily mark overdue PENDING rewards as EXPIRED so filters/counts are always accurate
  await env.DB.prepare(
    "UPDATE claimable_rewards SET status = 'EXPIRED' WHERE status = 'PENDING' AND expires_at > 0 AND expires_at <= ?"
  )
    .bind(now)
    .run();

  const whereParts = [];
  const binds = [];
  if (statusFilter && ["PENDING", "CLAIMED", "EXPIRED"].includes(statusFilter)) {
    whereParts.push("status = ?");
    binds.push(statusFilter);
  }
  if (userIdFilter) {
    whereParts.push("user_id = ?");
    binds.push(userIdFilter);
  }
  const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";

  const rows = await env.DB.prepare(
    `SELECT * FROM claimable_rewards ${whereSql} ORDER BY created_at DESC LIMIT ?`
  )
    .bind(...binds, limit)
    .all();

  const countRow = await env.DB.prepare(
    `SELECT
       COUNT(*) AS total_count,
       SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END) AS pending_count,
       SUM(CASE WHEN status = 'CLAIMED' THEN 1 ELSE 0 END) AS claimed_count,
       SUM(CASE WHEN status = 'EXPIRED' THEN 1 ELSE 0 END) AS expired_count
     FROM claimable_rewards`
  ).first();

  return jsonResponse(
    {
      rewards: (rows.results || []).map((r) => serializeClaimableReward(r, now)),
      counts: {
        all: Number(countRow?.total_count || 0),
        pending: Number(countRow?.pending_count || 0),
        claimed: Number(countRow?.claimed_count || 0),
        expired: Number(countRow?.expired_count || 0),
      },
    },
    200,
    request,
    env
  );
}

async function handleListMyRewards(request, env) {
  const auth = await requireAuth(request, env);
  await ensureClaimableRewardsSchema(env.DB);
  const now = Date.now();
  await env.DB.prepare(
    "UPDATE claimable_rewards SET status = 'EXPIRED' WHERE user_id = ? AND status = 'PENDING' AND expires_at > 0 AND expires_at <= ?"
  )
    .bind(auth.uid, now)
    .run();
  const rows = await env.DB.prepare(
    "SELECT * FROM claimable_rewards WHERE user_id = ? ORDER BY created_at DESC LIMIT 100"
  )
    .bind(auth.uid)
    .all();
  return jsonResponse(
    { rewards: (rows.results || []).map((r) => serializeClaimableReward(r, now)) },
    200,
    request,
    env
  );
}

async function handleClaimReward(request, env, rewardId) {
  const auth = await requireAuth(request, env);
  await ensureNotificationSchema(env.DB);
  await ensureClaimableRewardsSchema(env.DB);

  const cleanRewardId = String(rewardId || "").trim();
  if (!cleanRewardId) throw new HttpError(400, "rewardId is required");

  const reward = await env.DB.prepare("SELECT * FROM claimable_rewards WHERE reward_id = ?")
    .bind(cleanRewardId)
    .first();
  if (!reward) throw new HttpError(404, "Reward not found");
  if (reward.user_id !== auth.uid) {
    throw new HttpError(403, "You are not authorized to claim this reward.");
  }

  const now = Date.now();
  if (reward.status === "CLAIMED") {
    throw new HttpError(409, "Reward has already been claimed.");
  }
  if (reward.status === "EXPIRED") {
    throw new HttpError(410, "This reward has expired.");
  }
  if (Number(reward.expires_at || 0) > 0 && now >= Number(reward.expires_at)) {
    await env.DB.prepare(
      "UPDATE claimable_rewards SET status = 'EXPIRED' WHERE reward_id = ? AND status = 'PENDING'"
    )
      .bind(cleanRewardId)
      .run();
    throw new HttpError(410, "This reward has expired.");
  }

  const user = await env.DB.prepare("SELECT * FROM users WHERE user_id = ?").bind(auth.uid).first();
  if (!user) throw new HttpError(404, "User account not found");

  // Ensure wallets row exists for legacy users before atomic conditional UPDATE
  const initialRoyal = computeRoyalGems(user);
  await env.DB.prepare(
    `INSERT OR IGNORE INTO wallets (user_id, username, coins, diamonds, gems, royal_gems, status, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(auth.uid, user.username || "Player", Number(user.coins || 0), initialRoyal, initialRoyal, initialRoyal, user.status || "active", now)
    .run();

  const amount = Number(reward.amount || 0);
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new HttpError(400, "Invalid reward record amount.");
  }
  const rewardType = normalizeClaimableRewardType(reward.reward_type);
  if (!rewardType) {
    throw new HttpError(400, "Invalid reward record type.");
  }

  const txRef = randomId("rwtx");
  const txDesc = rewardType === "COIN"
    ? `Claimed +${amount.toLocaleString("en-US")} Coins from LUDO HERO`
    : `Claimed +${amount.toLocaleString("en-US")} Diamonds from LUDO HERO`;
  const currency = rewardType === "COIN" ? "COINS" : "DIAMONDS";

  // Single atomic SQLite/D1 transaction: every mutation is guarded by EXISTS(... status = 'PENDING' ...),
  // and the reward row is flipped to CLAIMED as the final statement so concurrent duplicate requests
  // can NEVER double-credit the wallet.
  const pendingGuardSql =
    "EXISTS (SELECT 1 FROM claimable_rewards WHERE reward_id = ? AND user_id = ? AND status = 'PENDING' AND (expires_at = 0 OR expires_at > ?))";
  const guardBinds = [cleanRewardId, auth.uid, now];

  const stmts = [];
  if (rewardType === "COIN") {
    stmts.push(
      env.DB.prepare(
        `UPDATE users SET coins = MIN(?, coins + ?), updated_at = ? WHERE user_id = ? AND ${pendingGuardSql}`
      ).bind(MAX_COINS, amount, now, auth.uid, ...guardBinds),
      env.DB.prepare(
        `UPDATE wallets SET coins = MIN(?, coins + ?), updated_at = ? WHERE user_id = ? AND ${pendingGuardSql}`
      ).bind(MAX_COINS, amount, now, auth.uid, ...guardBinds),
      env.DB.prepare(
        `UPDATE leaderboard SET coins = MIN(?, coins + ?), updated_at = ? WHERE user_id = ? AND ${pendingGuardSql}`
      ).bind(MAX_COINS, amount, now, auth.uid, ...guardBinds)
    );
  } else {
    stmts.push(
      env.DB.prepare(
        `UPDATE users SET bonus_gems = MIN(?, bonus_gems + ?), updated_at = ? WHERE user_id = ? AND ${pendingGuardSql}`
      ).bind(MAX_GEMS, amount, now, auth.uid, ...guardBinds),
      env.DB.prepare(
        `UPDATE wallets SET
           diamonds = MIN(?, diamonds + ?),
           gems = MIN(?, gems + ?),
           royal_gems = MIN(?, royal_gems + ?),
           updated_at = ?
         WHERE user_id = ? AND ${pendingGuardSql}`
      ).bind(MAX_GEMS, amount, MAX_GEMS, amount, MAX_GEMS, amount, now, auth.uid, ...guardBinds)
    );
  }

  stmts.push(
    env.DB.prepare(
      `INSERT INTO transactions (id, user_id, amount, currency, kind, description, reference_id, created_at)
       SELECT ?, ?, ?, ?, 'ADMIN_ADJUST', ?, ?, ?
       WHERE ${pendingGuardSql}`
    ).bind(txRef, auth.uid, amount, currency, txDesc, cleanRewardId, now, ...guardBinds),
    env.DB.prepare(
      `UPDATE inbox_messages SET
         cta_text = 'CLAIMED',
         action_text = 'CLAIMED',
         cta_clicked = 1,
         read = 1,
         read_at = COALESCE(NULLIF(read_at, 0), ?),
         updated_at = ?
       WHERE user_id = ? AND event_id = ? AND ${pendingGuardSql}`
    ).bind(now, now, auth.uid, cleanRewardId, ...guardBinds),
    env.DB.prepare(
      `UPDATE claimable_rewards SET
         status = 'CLAIMED',
         claimed_at = ?,
         transaction_reference = ?
       WHERE reward_id = ? AND user_id = ? AND status = 'PENDING' AND (expires_at = 0 OR expires_at > ?)`
    ).bind(now, txRef, cleanRewardId, auth.uid, now)
  );

  const batchRes = await env.DB.batch(stmts);
  const claimChanges = Number(batchRes[batchRes.length - 1]?.meta?.changes || 0);

  if (claimChanges !== 1) {
    const latest = await env.DB.prepare("SELECT status, expires_at FROM claimable_rewards WHERE reward_id = ?")
      .bind(cleanRewardId)
      .first();
    if (latest?.status === "EXPIRED" || (Number(latest?.expires_at || 0) > 0 && now >= Number(latest.expires_at))) {
      throw new HttpError(410, "This reward has expired.");
    }
    throw new HttpError(409, "Reward has already been claimed.");
  }

  const freshUser = await env.DB.prepare("SELECT * FROM users WHERE user_id = ?").bind(auth.uid).first();
  const freshWallet = await env.DB.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(auth.uid).first();
  const freshReward = await env.DB.prepare("SELECT * FROM claimable_rewards WHERE reward_id = ?").bind(cleanRewardId).first();

  return jsonResponse(
    {
      claimed: true,
      transactionReference: txRef,
      reward: serializeClaimableReward(freshReward, now),
      user: serializeUser(freshUser, freshWallet),
      wallet: serializeWallet(freshWallet, freshUser),
    },
    200,
    request,
    env
  );
}

async function handleAdminModerateUser(request, env, targetUid) {
  const adminAuth = await requireAdmin(request, env);
  const body = await readJsonBody(request);
  const action = String(body.action || "").toUpperCase();
  const reason = String(body.reason || "").trim().slice(0, 200);
  const durationMinutes = clamp(body.durationMinutes ?? 0, 0, 8760 * 60);
  const durationHours = clamp(body.durationHours ?? 0, 0, 8760);
  const customLabel = String(body.durationLabel || "").trim().slice(0, 40);
  const target = await env.DB.prepare("SELECT * FROM users WHERE user_id = ?").bind(targetUid).first();
  if (!target) throw new HttpError(404, "Target user not found");

  const now = Date.now();
  let banned = 0;
  let status = "active";
  let reviewStatus = "";
  let bannedUntil = 0;
  let durationLabel = "";
  let historyAction = "UNBAN";

  if (action === "BAN" || action === "PERMANENT_BAN") {
    banned = 1;
    status = "banned";
    durationLabel = "Permanent";
    historyAction = "BAN";
  } else if (action === "SUSPEND" || action === "TEMPORARY_BAN") {
    banned = 0;
    status = "suspended";
    const totalMs = durationMinutes > 0
      ? durationMinutes * 60_000
      : (durationHours > 0 ? durationHours * 3_600_000 : 24 * 3_600_000);
    bannedUntil = now + totalMs;
    durationLabel = customLabel || (durationMinutes > 0 ? `${durationMinutes}m` : (durationHours > 0 ? `${durationHours}h` : "24h"));
    historyAction = "SUSPEND";
  } else if (action === "UNDER_REVIEW") {
    banned = 0;
    status = "under_review";
    reviewStatus = "PENDING_REVIEW";
    durationLabel = "Under Review";
    historyAction = "UNDER_REVIEW";
  } else if (action === "UNBAN") {
    banned = 0;
    status = "active";
    historyAction = "UNBAN";
  } else {
    throw new HttpError(400, "Invalid moderation action");
  }

  await env.DB.batch([
    env.DB.prepare(
      `UPDATE users SET banned = ?, status = ?, ban_reason = ?, review_status = ?,
       banned_at = ?, banned_until = ?, banned_by = ?, ban_duration_label = ?, updated_at = ?
       WHERE user_id = ?`
    ).bind(
      banned,
      status,
      action === "UNBAN" ? "" : reason,
      reviewStatus,
      action === "UNBAN" ? 0 : now,
      bannedUntil,
      action === "UNBAN" ? "" : adminAuth.email || adminAuth.uid,
      durationLabel,
      now,
      targetUid
    ),
    env.DB.prepare("UPDATE wallets SET status = ?, updated_at = ? WHERE user_id = ?")
      .bind(status, now, targetUid),
    env.DB.prepare("UPDATE leaderboard SET visibility = ?, updated_at = ? WHERE user_id = ?")
      .bind(action === "UNBAN" ? "PUBLIC" : "HIDDEN", now, targetUid),
    env.DB.prepare(
      `INSERT INTO ban_history (id, user_id, action, reason, duration_label, banned_until_epoch_ms, admin_uid, admin_email, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(randomId("banhist"), targetUid, historyAction, reason, durationLabel, bannedUntil, adminAuth.uid, adminAuth.email, now),
  ]);

  await writeAdminAuditLog(env.DB, adminAuth, `MODERATE_${historyAction}`, targetUid, target.username, reason || durationLabel);
  const refreshed = await env.DB.prepare("SELECT * FROM users WHERE user_id = ?").bind(targetUid).first();
  const statusLabels = {
    BAN: "Account Permanently Restricted",
    SUSPEND: `Account Temporarily Suspended (${durationLabel})`,
    UNDER_REVIEW: "Account Placed Under Review",
    UNBAN: "Account Restored",
  };
  await emitEventNotification(env, {
    userId: targetUid,
    eventId: `mod_${historyAction}_${now}`,
    title: statusLabels[historyAction] || "Account Status Updated",
    description:
      historyAction === "UNBAN"
        ? "Your Ludo Crown account is active again. Welcome back!"
        : `Your account status changed to ${status}.${reason ? ` Reason: ${reason}` : ""}`,
    category: "IMPORTANT_ACCOUNT",
    tabGroup: "ANNOUNCEMENTS",
    ctaText: "Review Account",
    deepLinkTarget: "PROFILE",
    priority: "URGENT",
  });
  return jsonResponse({ user: serializeUser(refreshed) }, 200, request, env);
}

async function handleAdminGrantRole(request, env) {
  const adminAuth = await requireAdmin(request, env);
  const body = await readJsonBody(request);
  const targetUid = String(body.targetUid || "").trim();
  const grant = body.grant !== false;
  const role = body.role === "super_admin" ? "super_admin" : "admin";
  if (!targetUid) throw new HttpError(400, "targetUid is required");

  const target = await env.DB.prepare("SELECT email, username FROM users WHERE user_id = ?").bind(targetUid).first();
  const now = Date.now();
  if (grant) {
    await env.DB.prepare(
      `INSERT INTO admins (user_id, role, email, granted_by, granted_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET role = excluded.role, updated_at = excluded.updated_at`
    ).bind(targetUid, role, target ? target.email : "", adminAuth.uid, now, now).run();
  } else {
    if (targetUid === adminAuth.uid) throw new HttpError(400, "Cannot revoke your own admin access");
    await env.DB.prepare("DELETE FROM admins WHERE user_id = ?").bind(targetUid).run();
  }
  await writeAdminAuditLog(env.DB, adminAuth, grant ? "GRANT_ADMIN" : "REVOKE_ADMIN", targetUid, target ? target.username : "", `role=${role}`);
  return jsonResponse({ ok: true, targetUid, granted: grant, role }, 200, request, env);
}

async function handleAdminSettings(request, env, ctx = null) {
  const adminAuth = await requireAdmin(request, env);
  if (request.method === "GET") return handleGetGameSettings(request, env);

  const body = await readJsonBody(request);
  const current = await getSettings(env.DB);
  let nextDefaultFee = Number(current.entry_fee_default);
  if (body.entryFeeDefault !== undefined && body.entryFeeDefault !== null) {
    const validatedTier = await resolveValidatedEntryFeeTier(env.DB, {
      entryFee: body.entryFeeDefault,
      requireEnabled: false,
    });
    nextDefaultFee = Number(validatedTier.entry_fee);
  }
  const nextMaintMode = body.maintenanceMode ? 1 : 0;
  const wasMaintOn = Number(current.maintenance_mode) === 1;
  const now = Date.now();
  let emergencyOverrideUsed = false;
  let emergencyOverrideReason = "";

  if (wasMaintOn && nextMaintMode === 0) {
    const checklist = await computeReleaseReadyChecklist(env.DB, env);
    const hasPendingStagedRelease = checklist.hasPendingStagedRelease === true;
    const shouldEnforceChecklist = Boolean(body.verifyReleaseReady) || hasPendingStagedRelease;
    if (shouldEnforceChecklist && !checklist.allReady) {
      const overrideFlag = Boolean(body.emergencyOverride);
      const overrideReason = String(body.emergencyReason || "").trim();
      if (!overrideFlag || overrideReason.length < 8) {
        return jsonResponse(
          {
            error: "Release Ready verification failed. Complete pending release checks or provide an Emergency Override reason (min 8 chars).",
            code: "RELEASE_NOT_READY",
            checklist,
          },
          409,
          request,
          env
        );
      }
      emergencyOverrideUsed = true;
      emergencyOverrideReason = overrideReason.slice(0, 240);
    }
  }

  const nextMaintMessage =
    body.maintenanceMessage !== undefined && body.maintenanceMessage !== null
      ? String(body.maintenanceMessage).trim().slice(0, 240)
      : String(current.maintenance_message || "");
  const nextMaintTitle =
    body.maintenanceTitle !== undefined && body.maintenanceTitle !== null
      ? String(body.maintenanceTitle).trim().slice(0, 80) || "SERVER MAINTENANCE"
      : String(current.maintenance_title || "SERVER MAINTENANCE");
  const nextMaintDesc =
    body.maintenanceDescription !== undefined && body.maintenanceDescription !== null
      ? String(body.maintenanceDescription).trim().slice(0, 240)
      : String(current.maintenance_description || "");

  let nextStartedAt = 0;
  let nextEndEpochMs = 0;
  let nextMaintMins = clamp(
    body.maintenanceEstimatedMinutes ?? current.maintenance_estimated_minutes ?? 150,
    1,
    43_200
  );

  if (nextMaintMode === 1) {
    const reqStarted = Math.max(0, Math.trunc(Number(body.maintenanceStartedAtEpochMs || 0)));
    const curStarted = Math.max(0, Math.trunc(Number(current.maintenance_started_at_epoch_ms || 0)));
    nextStartedAt = reqStarted > 0 ? reqStarted : (Number(current.maintenance_mode) === 1 && curStarted > 0 ? curStarted : now);
    const reqEnd = Math.max(0, Math.trunc(Number(body.maintenanceEndEpochMs || 0)));
    if (reqEnd > 0) {
      nextEndEpochMs = reqEnd;
      if (reqEnd > nextStartedAt) {
        nextMaintMins = clamp(Math.ceil((reqEnd - nextStartedAt) / 60_000), 1, 43_200);
      }
    } else {
      nextEndEpochMs = nextStartedAt + nextMaintMins * 60_000;
    }
  } else {
    nextStartedAt = 0;
    nextEndEpochMs = 0;
  }

  let didTransitionMaintOn = false;
  if (!wasMaintOn && nextMaintMode === 1) {
    const maintClaimRes = await env.DB.prepare(
      `UPDATE game_settings
       SET maintenance_mode = 1, updated_at = ?
       WHERE config_id = 'gameSettings' AND maintenance_mode = 0`
    )
      .bind(now)
      .run();
    didTransitionMaintOn = Boolean(maintClaimRes?.meta?.changes);
  }

  await env.DB.prepare(
    `UPDATE game_settings SET
      starting_coins = ?, daily_reward_coins = ?, win_reward_coins = ?,
      entry_fee_default = ?, commission_percent = ?,
      rank_shares_3p_json = ?, rank_shares_4p_json = ?,
      maintenance_mode = ?, maintenance_estimated_minutes = ?, maintenance_message = ?,
      maintenance_title = ?, maintenance_description = ?,
      maintenance_started_at_epoch_ms = ?, maintenance_end_epoch_ms = ?, updated_at = ?
     WHERE config_id = 'gameSettings'`
  )
    .bind(
      clamp(body.startingCoins ?? current.starting_coins, 0, 100_000),
      clamp(body.dailyRewardCoins ?? current.daily_reward_coins, 0, 100_000),
      clamp(body.winRewardCoins ?? current.win_reward_coins, 0, 500_000),
      nextDefaultFee,
      clamp(body.commissionPercent ?? current.commission_percent, 0, 50),
      JSON.stringify(Array.isArray(body.rankShares3P) ? body.rankShares3P : JSON.parse(current.rank_shares_3p_json)),
      JSON.stringify(Array.isArray(body.rankShares4P) ? body.rankShares4P : JSON.parse(current.rank_shares_4p_json)),
      nextMaintMode,
      nextMaintMins,
      nextMaintMessage,
      nextMaintTitle,
      nextMaintDesc,
      nextStartedAt,
      nextEndEpochMs,
      now
    )
    .run();

  let interruptedRoomsCount = 0;
  if (nextMaintMode === 1) {
    try {
      const activeRoomsRes = await env.DB.prepare(
        "SELECT * FROM rooms WHERE status IN ('WAITING', 'PLAYING') LIMIT 100"
      ).all();
      for (const activeRoom of activeRoomsRes.results || []) {
        const res = await interruptRoomForMaintenanceInDb(
          env.DB,
          activeRoom,
          now,
          "Server maintenance activated by Admin"
        );
        if (res?.interrupted) interruptedRoomsCount += 1;
      }
    } catch (err) {
      console.warn("Maintenance active room interruption sweep warning:", err?.message || err);
    }
  }

  let notificationResult = null;
  if (didTransitionMaintOn && nextMaintMode === 1) {
    const maintCampaignId = `auto_maint_${nextStartedAt || now}`;
    notificationResult = await triggerSystemBroadcastCampaign(env, ctx, {
      campaignId: maintCampaignId,
      campaignName: "Auto: Maintenance Mode ON",
      adminUid: adminAuth.uid,
      excludeOptedOut: false,
      ...SYSTEM_MAINTENANCE_NOTIFICATION,
    });
  }

  const updatedSettings = await getSettings(env.DB);
  const firestoreSync = await syncGameSettingsToFirestore(env, updatedSettings);

  if (emergencyOverrideUsed) {
    await writeAdminAuditLog(
      env.DB,
      adminAuth,
      "EMERGENCY_MAINTENANCE_OFF_OVERRIDE",
      "gameSettings",
      "ReleaseReadyOverride",
      `Maintenance turned OFF with Emergency Override. Reason=${emergencyOverrideReason}`
    );
  }

  // Note: Turning maintenance OFF strictly preserves app_update_config.force_update and min_required_version_code.
  const appUpdateConfig = await getAppUpdateConfig(env.DB);

  const notifSummary = notificationResult
    ? (notificationResult.triggered ? notificationResult.status : notificationResult.duplicate ? "dup" : "err")
    : "none";

  await writeAdminAuditLog(
    env.DB,
    adminAuth,
    "UPDATE_GAME_SETTINGS",
    "gameSettings",
    "Config",
    `Updated global economy (defaultFee=${nextDefaultFee}, maint=${nextMaintMode}, mins=${nextMaintMins}, end=${nextEndEpochMs}, forceUpdatePreserved=${Number(appUpdateConfig.force_update) === 1}, fsSync=${firestoreSync.code}, notif=${notifSummary})`
  );
  return handleGetGameSettings(request, env, {
    interruptedRoomsCount,
    firestoreSync,
    emergencyOverrideUsed,
    forceUpdatePreserved: Number(appUpdateConfig.force_update) === 1,
    notificationResult,
  });
}

async function handleAdminDashboardQueries(request, env, section, paramId = "") {
  const adminAuth = await requireAdmin(request, env);
  if (section === "logs") {
    const rows = await env.DB.prepare("SELECT * FROM admin_logs ORDER BY created_at DESC LIMIT 60").all();
    return jsonResponse({ logs: rows.results || [] }, 200, request, env);
  }
  if (section === "matches") {
    const rows = await env.DB.prepare("SELECT * FROM matches ORDER BY created_at DESC LIMIT 60").all();
    return jsonResponse({ matches: rows.results || [] }, 200, request, env);
  }
  if (section === "ban_history") {
    const rows = await env.DB.prepare("SELECT * FROM ban_history WHERE user_id = ? ORDER BY created_at DESC LIMIT 40").bind(paramId).all();
    return jsonResponse({ history: rows.results || [] }, 200, request, env);
  }
  if (section === "rooms") {
    const rows = await env.DB.prepare("SELECT * FROM rooms ORDER BY updated_at DESC LIMIT 50").all();
    return jsonResponse({ rooms: (rows.results || []).map(serializeRoom) }, 200, request, env);
  }
  if (section === "cancel_room") {
    const room = await env.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(paramId).first();
    if (!room) throw new HttpError(404, "Room not found");
    const members = JSON.parse(room.member_uids_json || "[]");
    const fee = Number(room.entry_fee);
    await env.DB.prepare("UPDATE rooms SET status = 'CANCELLED', last_action_text = 'Cancelled by Admin', updated_at = ? WHERE id = ?")
      .bind(Date.now(), paramId)
      .run();
    if (fee > 0 && room.status === "WAITING") {
      for (const uid of members) {
        const txId = `refund_${paramId}_${uid}`;
        const dup = await env.DB.prepare("SELECT id FROM transactions WHERE id = ?").bind(txId).first();
        if (!dup) {
          await applyAtomicEconomyUpdate(env.DB, {
            userId: uid,
            coinDelta: fee,
            txId,
            txKind: "MATCH_REFUND",
            txCurrency: "COINS",
            txAmount: fee,
            txDescription: `Admin cancelled room #${room.room_code}`,
            referenceId: paramId,
          });
        }
      }
    }
    await writeAdminAuditLog(env.DB, adminAuth, "CANCEL_ROOM", paramId, room.room_code, `Refunded=${room.status === "WAITING"}`);
    return jsonResponse({ cancelled: true }, 200, request, env);
  }
  if (section === "reports") {
    const rows = await env.DB.prepare("SELECT * FROM reports ORDER BY created_at DESC LIMIT 60").all();
    return jsonResponse({ reports: rows.results || [] }, 200, request, env);
  }
  if (section === "resolve_report") {
    const body = await readJsonBody(request);
    const status = ["REVIEWED", "ACTION_TAKEN", "RESOLVED", "DISMISSED"].includes(body.status) ? body.status : "RESOLVED";
    const note = String(body.resolutionNote || "").slice(0, 300);
    await env.DB.prepare("UPDATE reports SET status = ?, resolved_by_uid = ?, resolution_note = ?, updated_at = ? WHERE id = ?")
      .bind(status, adminAuth.uid, note, Date.now(), paramId)
      .run();
    await writeAdminAuditLog(env.DB, adminAuth, "RESOLVE_REPORT", paramId, status, note);
    return jsonResponse({ ok: true, status }, 200, request, env);
  }
  throw new HttpError(404, "Unknown admin section");
}

async function handleAdminTournaments(request, env, tournamentId = "") {
  const adminAuth = await requireAdmin(request, env);
  const body = await readJsonBody(request);
  const now = Date.now();
  const id = tournamentId || String(body.id || "").trim() || randomId("tourn");
  const title = sanitizeUsername(body.title, "Royal Cup");
  const description = String(body.description || "").slice(0, 400);
  const entryFee = clamp(body.entryFee ?? 50, 0, 100_000);
  const prizePool = clamp(body.prizePool ?? 500, 0, 10_000_000);
  const maxParticipants = clamp(body.maxParticipants ?? 16, 2, 256);
  const status = ["UPCOMING", "ACTIVE", "COMPLETED", "CANCELLED"].includes(body.status) ? body.status : "UPCOMING";
  const startsAt = clamp(body.startsAtEpochMs ?? now, 0, 9_999_999_999_999);

  await env.DB.prepare(
    `INSERT INTO tournaments (id, title, description, entry_fee, prize_pool, max_participants, status, starts_at_epoch_ms, created_by_uid, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       title = excluded.title, description = excluded.description, entry_fee = excluded.entry_fee,
       prize_pool = excluded.prize_pool, max_participants = excluded.max_participants,
       status = excluded.status, starts_at_epoch_ms = excluded.starts_at_epoch_ms, updated_at = excluded.updated_at`
  )
    .bind(id, title, description, entryFee, prizePool, maxParticipants, status, startsAt, adminAuth.uid, now, now)
    .run();
  await writeAdminAuditLog(env.DB, adminAuth, "UPSERT_TOURNAMENT", id, title, `fee=${entryFee}, prize=${prizePool}`);
  if (body.announce === true && (status === "UPCOMING" || status === "ACTIVE")) {
    try {
      await ensureNotificationSchema(env.DB);
      const campId = `tourn_ann_${id}_${now}`;
      await env.DB.prepare(
        `INSERT OR IGNORE INTO notification_campaigns (
          campaign_id, campaign_name, created_by_uid, sender_name, title, description,
          category, tab_group, cta_text, action_text, deep_link_target, reward_info,
          priority, target_mode, schedule_type, status, start_at_epoch_ms, created_at, updated_at
        ) VALUES (?, ?, ?, 'Ludo Hero', ?, ?, 'TOURNAMENT_ANNOUNCEMENTS', 'EVENTS', 'Join Tournament', 'Join Tournament', 'TOURNAMENT', ?, 'HIGH', 'ALL', 'IMMEDIATE', 'SENDING', ?, ?, ?)`
      )
        .bind(
          campId,
          title,
          adminAuth.uid,
          `Tournament Open: ${title}`,
          `Entry: ${entryFee} Coins • Prize Pool: ${prizePool} Coins. ${description}`,
          `${prizePool} Coins Prize Pool`,
          now,
          now,
          now
        )
        .run();
      await dispatchCampaignNow(env.DB, campId, env);
    } catch (err) {
      console.warn("Tournament announcement failed:", err?.message || err);
    }
  }
  return jsonResponse({ id, title, status }, 200, request, env);
}

async function handleAdminDice(request, env, diceId) {
  const adminAuth = await requireAdmin(request, env);
  const body = await readJsonBody(request);
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO dice_catalog (
      dice_id, name, description, category, material_type, currency, price,
      enabled, featured, default_dice, sort_order, rarity_label,
      asset_image_url, primary_hex, secondary_hex, accent_hex, pip_hex, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(dice_id) DO UPDATE SET
      name = excluded.name, description = excluded.description, category = excluded.category,
      material_type = excluded.material_type, currency = excluded.currency, price = excluded.price,
      enabled = excluded.enabled, featured = excluded.featured, sort_order = excluded.sort_order,
      rarity_label = excluded.rarity_label, asset_image_url = excluded.asset_image_url,
      primary_hex = excluded.primary_hex, secondary_hex = excluded.secondary_hex,
      accent_hex = excluded.accent_hex, pip_hex = excluded.pip_hex, updated_at = excluded.updated_at`
  )
    .bind(
      diceId,
      String(body.name || diceId).slice(0, 60),
      String(body.description || "").slice(0, 240),
      ["CLASSIC", "ELEMENTAL", "COSMIC_NEON", "ROYAL_VIP"].includes(body.category) ? body.category : "CLASSIC",
      String(body.materialType || "GLOSSY").slice(0, 32),
      ["FREE", "COINS", "DIAMONDS"].includes(body.currency) ? body.currency : "COINS",
      clamp(body.price ?? 0, 0, 1_000_000),
      body.enabled === false ? 0 : 1,
      body.featured ? 1 : 0,
      body.defaultDice ? 1 : 0,
      clamp(body.sortOrder ?? 99, 0, 999),
      String(body.rarityLabel || "Rare").slice(0, 24),
      String(body.assetImageUrl || "").slice(0, 400),
      String(body.primaryHex || "#FFFFFF").slice(0, 16),
      String(body.secondaryHex || "#E0E0E0").slice(0, 16),
      String(body.accentHex || "#D4AF37").slice(0, 16),
      String(body.pipHex || "#1A1A1A").slice(0, 16),
      now
    )
    .run();
  await writeAdminAuditLog(env.DB, adminAuth, "UPSERT_DICE_SKU", diceId, String(body.name || diceId), `${body.currency} ${body.price}`);
  return jsonResponse({ diceId, saved: true }, 200, request, env);
}

// 9. ADMIN CAMPAIGN DISPATCHER (WITH FCM HTTP v1) + RESUMABLE CRON HANDLER
const ADMIN_CAMPAIGN_RATE_MAP = new Map();

function normalizeTargetMode(raw) {
  const m = String(raw || "ALL").trim().toUpperCase();
  if (m === "ALL_PLAYERS" || m === "ALL_USERS") return "ALL";
  return m;
}

function serializeCampaign(row) {
  const targetedCount = Number(row.targeted_count || 0);
  const queuedCount = Number(row.queued_count || 0);
  const fcmAcceptedCount = Number(row.fcm_accepted_count || 0);
  const pushFailedCount = Number(row.push_failed_count || 0);
  return {
    id: row.campaign_id,
    campaignId: row.campaign_id,
    campaignName: row.campaign_name || row.title || "",
    createdByUid: row.created_by_uid || "",
    senderName: row.sender_name || "Ludo Hero",
    title: row.title || "",
    description: row.description || "",
    category: row.category || "NEW_GAME_UPDATES",
    tabGroup: normalizeInboxTabFilter(row.tab_group || resolveTabGroupForCategory(row.category)),
    bannerImageUrl: row.banner_image_url || "",
    ctaText: row.cta_text || "",
    actionText: row.action_text || row.cta_text || "",
    deepLinkTarget: row.deep_link_target || "INBOX",
    offerLabel: row.offer_label || "",
    rewardInfo: row.reward_info || "",
    priority: row.priority || "HIGH",
    targetMode: normalizeTargetMode(row.target_mode),
    targetUserIds: (() => {
      try {
        const arr = JSON.parse(row.target_user_ids_json || "[]");
        return Array.isArray(arr) ? arr : [];
      } catch {
        return [];
      }
    })(),
    minLevel: Number(row.min_level || 0),
    maxLevel: Number(row.max_level || 0),
    inactiveDays: Number(row.inactive_days || 0),
    excludeOptedOut: Number(row.exclude_opted_out ?? 1) !== 0,
    scheduleType: row.schedule_type || "IMMEDIATE",
    status: row.status || "DRAFT",
    scheduledAtEpochMs: Number(row.scheduled_at_epoch_ms || 0),
    startAtEpochMs: Number(row.start_at_epoch_ms || 0),
    endAtEpochMs: Number(row.end_at_epoch_ms || 0),
    expiresAtEpochMs: Number(row.expires_at_epoch_ms || 0),
    eventEndsAtEpochMs: Number(row.event_ends_at_epoch_ms || 0),
    timezoneId: row.timezone_id || "UTC",
    targetedCount,
    totalTargetedUsers: targetedCount,
    queuedCount,
    pendingNotifications: queuedCount,
    fcmAcceptedCount,
    successfullySent: fcmAcceptedCount,
    deliveredCount: Number(row.delivered_count || 0),
    inboxCreatedCount: Number(row.inbox_created_count || 0),
    readCount: Number(row.read_count || 0),
    pushFailedCount,
    failedDeliveries: pushFailedCount,
    invalidTokenCount: Number(row.invalid_token_count || 0),
    clickThroughCount: Number(row.click_through_count || 0),
    ctaClickCount: Number(row.cta_click_count || 0),
    batchCursor: Number(row.batch_cursor || 0),
    lastDispatchedPeriod: String(row.last_dispatched_period || ""),
    lastErrorSummary: String(row.last_error_summary || ""),
    lastDispatchEpochMs: Number(row.last_dispatch_epoch_ms || 0),
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
  };
}

async function resolveTargetUsers(db, campaignSpec, now = Date.now()) {
  const targetMode = normalizeTargetMode(campaignSpec.target_mode ?? campaignSpec.targetMode ?? "ALL");
  let targetUserIds = [];
  if (Array.isArray(campaignSpec.targetUserIds)) {
    targetUserIds = campaignSpec.targetUserIds.map((x) => String(x || "").trim()).filter(Boolean);
  } else {
    try {
      const parsed = JSON.parse(campaignSpec.target_user_ids_json || "[]");
      if (Array.isArray(parsed)) targetUserIds = parsed.map((x) => String(x || "").trim()).filter(Boolean);
    } catch {
      targetUserIds = [];
    }
  }

  let users = [];
  if ((targetMode === "SPECIFIC_USER" || targetMode === "MULTI_USERS") && targetUserIds.length > 0) {
    const chunkSize = 100;
    for (let i = 0; i < targetUserIds.length; i += chunkSize) {
      const chunk = targetUserIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => "?").join(",");
      const res = await db
        .prepare(
          `SELECT user_id, coins, bonus_gems, wins, games_played, created_at, last_seen_at, banned, status
           FROM users WHERE user_id IN (${placeholders}) AND banned = 0`
        )
        .bind(...chunk)
        .all();
      users.push(...(res.results || []));
    }
  } else {
    const pageSize = 500;
    const maxUsers = 50_000;
    let offset = 0;
    while (offset < maxUsers) {
      const res = await db
        .prepare(
          `SELECT user_id, coins, bonus_gems, wins, games_played, created_at, last_seen_at, banned, status
           FROM users WHERE banned = 0 ORDER BY user_id ASC LIMIT ? OFFSET ?`
        )
        .bind(pageSize, offset)
        .all();
      const page = res.results || [];
      users.push(...page);
      if (page.length < pageSize) break;
      offset += pageSize;
    }
  }

  const dayMs = 86_400_000;
  const minLevel = Number(campaignSpec.min_level ?? campaignSpec.minLevel ?? 0);
  const maxLevel = Number(campaignSpec.max_level ?? campaignSpec.maxLevel ?? 0);
  const inactiveDays = Number(campaignSpec.inactive_days ?? campaignSpec.inactiveDays ?? 7);
  const excludeOptedOut =
    campaignSpec.exclude_opted_out !== undefined
      ? Number(campaignSpec.exclude_opted_out) !== 0
      : campaignSpec.excludeOptedOut !== false;
  const category = normalizeCampaignCategory(campaignSpec.category || "NEW_GAME_UPDATES");

  const prefsMap = new Map();
  if (excludeOptedOut && !NON_SUPPRESSIBLE_CATEGORIES.has(category)) {
    const prefRows = await db.prepare("SELECT * FROM notification_preferences").all();
    for (const pr of prefRows.results || []) {
      prefsMap.set(pr.user_id, pr);
    }
  }

  return users.filter((u) => {
    const gamesPlayed = Number(u.games_played || 0);
    const wins = Number(u.wins || 0);
    const coins = Number(u.coins || 0);
    const gems = 100 + Number(u.bonus_gems || 0);
    const level = 1 + Math.floor((wins * 2 + gamesPlayed) / 5);
    const lastSeen = Number(u.last_seen_at || u.created_at || now);
    const createdAt = Number(u.created_at || now);

    if (excludeOptedOut && !NON_SUPPRESSIBLE_CATEGORIES.has(category)) {
      if (!isCategoryOptedIn(category, prefsMap.get(u.user_id))) return false;
    }

    switch (targetMode) {
      case "NEW_USERS":
        return now - createdAt <= 7 * dayMs || gamesPlayed <= 3;
      case "ACTIVE_USERS":
        return now - lastSeen <= 7 * dayMs;
      case "INACTIVE_USERS":
        return now - lastSeen >= clamp(inactiveDays, 1, 3650) * dayMs;
      case "VIP_USERS":
        return wins >= 10 || gems >= 400 || coins >= 5000;
      case "LEVEL_RANGE": {
        const lo = minLevel > 0 ? minLevel : 1;
        const hi = maxLevel > 0 ? maxLevel : 9999;
        return level >= Math.min(lo, hi) && level <= Math.max(lo, hi);
      }
      case "SPECIFIC_USER":
      case "MULTI_USERS":
        return targetUserIds.includes(u.user_id);
      case "ALL":
      default:
        return true;
    }
  });
}

async function markCampaignExpired(db, campaignId, now) {
  try {
    await db.prepare("UPDATE notification_campaigns SET status = 'EXPIRED', last_error_summary = 'Campaign expired before dispatch', updated_at = ? WHERE campaign_id = ?")
      .bind(now, campaignId)
      .run();
  } catch {
    // Fallback for legacy DBs whose CHECK constraint lacks 'EXPIRED'
    await db.prepare("UPDATE notification_campaigns SET status = 'CANCELLED', last_error_summary = 'EXPIRED', updated_at = ? WHERE campaign_id = ?")
      .bind(now, campaignId)
      .run();
  }
}

async function runWithConcurrency(items, concurrency, fn) {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  let index = 0;
  const workers = Array.from({ length: limit }, async () => {
    while (index < items.length) {
      const current = items[index++];
      await fn(current);
    }
  });
  await Promise.all(workers);
}

async function dispatchCampaignNow(db, campaignId, env = null, { batchSize = FCM_BATCH_SIZE, concurrency = 5 } = {}) {
  await ensureNotificationSchema(db);
  const campaign = await db.prepare("SELECT * FROM notification_campaigns WHERE campaign_id = ?").bind(campaignId).first();
  if (!campaign) throw new HttpError(404, "Campaign not found");
  if (campaign.status === "CANCELLED" || campaign.status === "EXPIRED") {
    return {
      targetedCount: Number(campaign.targeted_count || 0),
      totalTargetedUsers: Number(campaign.targeted_count || 0),
      inboxCreatedCount: Number(campaign.inbox_created_count || 0),
      fcmAcceptedCount: Number(campaign.fcm_accepted_count || 0),
      successfullySent: Number(campaign.fcm_accepted_count || 0),
      pushFailedCount: Number(campaign.push_failed_count || 0),
      failedDeliveries: Number(campaign.push_failed_count || 0),
      invalidTokenCount: Number(campaign.invalid_token_count || 0),
      remainingQueued: 0,
      pendingNotifications: 0,
      fcmConfigured: Boolean(env && parseFcmServiceAccount(env)),
      lastErrorSummary: String(campaign.last_error_summary || ""),
      status: campaign.status,
    };
  }

  const now = Date.now();
  const expiryMs = Number(campaign.end_at_epoch_ms || 0) || Number(campaign.expires_at_epoch_ms || 0);
  if (expiryMs > 0 && now >= expiryMs) {
    await markCampaignExpired(db, campaignId, now);
    return {
      targetedCount: 0,
      totalTargetedUsers: 0,
      inboxCreatedCount: 0,
      fcmAcceptedCount: 0,
      successfullySent: 0,
      pushFailedCount: 0,
      failedDeliveries: 0,
      invalidTokenCount: 0,
      remainingQueued: 0,
      pendingNotifications: 0,
      fcmConfigured: Boolean(env && parseFcmServiceAccount(env)),
      lastErrorSummary: "Campaign expired before dispatch",
      status: "EXPIRED",
    };
  }

  const canonicalCategory = normalizeCampaignCategory(campaign.category);
  const normalizedCampaign = { ...campaign, category: canonicalCategory };
  const allTargets = await resolveTargetUsers(db, normalizedCampaign, now);
  const totalTargeted = allTargets.length;

  // Deterministic period index for recurring campaigns to prevent duplicate sends in the same period
  const schedType = String(campaign.schedule_type || "IMMEDIATE").toUpperCase();
  const anchor = Number(campaign.start_at_epoch_ms || campaign.scheduled_at_epoch_ms || now);
  const periodIdx =
    schedType === "RECURRING_DAILY"
      ? String(Math.floor(Math.max(0, now - anchor) / 86_400_000))
      : schedType === "RECURRING_WEEKLY"
        ? String(Math.floor(Math.max(0, now - anchor) / (7 * 86_400_000)))
        : "0";

  const fcmConfigured = Boolean(env && parseFcmServiceAccount(env));
  const rawCampaignPriority = String(campaign.priority || "HIGH").toUpperCase();
  const targetPriority = rawCampaignPriority === "LOW" ? "LOW" : "HIGH";
  const channelId = resolveChannelIdForCategory(canonicalCategory);
  const tabGroup = normalizeInboxTabFilter(campaign.tab_group || resolveTabGroupForCategory(canonicalCategory));

  // Determine which users still need processing using durable DB records (never fragile offset slicing!).
  const completedUserIds = new Set();
  if (periodIdx === "0") {
    const doneRows = await db
      .prepare(
        fcmConfigured
          ? `SELECT user_id FROM campaign_engagements
             WHERE campaign_id = ? AND (push_attempted = 1 OR fcm_accepted = 1)`
          : `SELECT user_id FROM campaign_engagements
             WHERE campaign_id = ? AND inbox_created = 1`
      )
      .bind(campaignId)
      .all();
    for (const r of doneRows.results || []) completedUserIds.add(r.user_id);
  } else {
    const prefix = `camp_${campaignId}_p${periodIdx}_%`;
    const doneRows = await db
      .prepare(
        fcmConfigured
          ? `SELECT user_id FROM inbox_messages WHERE message_id LIKE ? AND push_attempted = 1`
          : `SELECT user_id FROM inbox_messages WHERE message_id LIKE ?`
      )
      .bind(prefix)
      .all();
    for (const r of doneRows.results || []) completedUserIds.add(r.user_id);
  }

  const pendingTargets = allTargets.filter((u) => !completedUserIds.has(u.user_id));
  const effectiveTargets = pendingTargets.slice(0, Math.max(1, batchSize));
  const remainingAfterBatch = Math.max(0, pendingTargets.length - effectiveTargets.length);

  let inboxCreated = 0;
  let fcmAccepted = 0;
  let pushFailed = 0;
  let invalidTokens = 0;
  let lastError = "";

  await runWithConcurrency(effectiveTargets, concurrency, async (u) => {
    const msgId =
      periodIdx === "0"
        ? `camp_${campaignId}_${u.user_id}`
        : `camp_${campaignId}_p${periodIdx}_${u.user_id}`;

    const insInbox = await db
      .prepare(
        `INSERT OR IGNORE INTO inbox_messages (
          message_id, user_id, campaign_id, sender_name, title, description,
          category, tab_group, banner_image_url, cta_text, action_text, deep_link_target,
          offer_label, reward_info, priority, visible_from_epoch_ms,
          expires_at_epoch_ms, event_ends_at_epoch_ms, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        msgId,
        u.user_id,
        campaignId,
        campaign.sender_name || "Ludo Hero",
        campaign.title,
        campaign.description,
        canonicalCategory,
        tabGroup,
        campaign.banner_image_url || "",
        campaign.cta_text || "Open",
        campaign.action_text || campaign.cta_text || "Open",
        sanitizeDeepLinkTarget(campaign.deep_link_target),
        campaign.offer_label || "",
        campaign.reward_info || "",
        targetPriority,
        now,
        Number(campaign.end_at_epoch_ms || campaign.expires_at_epoch_ms || 0),
        Number(campaign.event_ends_at_epoch_ms || 0),
        now,
        now
      )
      .run();

    const wasNewInbox = Boolean(insInbox?.meta?.changes);
    if (wasNewInbox) inboxCreated++;

    // Retry-safe push check: send FCM for new inbox rows OR previously saved inbox rows where push was never attempted yet!
    let needsPush = wasNewInbox;
    if (!needsPush && fcmConfigured) {
      const existingMsg = await db
        .prepare("SELECT push_attempted FROM inbox_messages WHERE message_id = ?")
        .bind(msgId)
        .first();
      needsPush = Boolean(existingMsg && Number(existingMsg.push_attempted || 0) === 0);
    }

    let userFcmAccepted = 0;
    let userPushFailed = 0;
    let userInvalidToken = 0;
    let userPushAttempted = 0;
    let userFcmId = "";
    let userLastErr = "";

    if (needsPush && fcmConfigured) {
      const prefs = await db.prepare("SELECT * FROM notification_preferences WHERE user_id = ?").bind(u.user_id).first();
      const soundEnabled = prefs ? Number(prefs.sound_enabled ?? 1) !== 0 : true;
      const vibrationEnabled = prefs ? Number(prefs.vibration_enabled ?? 1) !== 0 : true;
      // Fetch newest registered active devices first (matching Coin Send's 5-device cap).
      const tokenRows = await db
        .prepare("SELECT token_id, token FROM fcm_tokens WHERE user_id = ? AND enabled = 1 ORDER BY updated_at DESC LIMIT 5")
        .bind(u.user_id)
        .all();
      const tokens = tokenRows.results || [];

      for (const tk of tokens) {
        userPushAttempted = 1;
        const sendRes = await sendFcmV1Message(env, {
          token: tk.token,
          title: campaign.title,
          body: campaign.description,
          category: canonicalCategory,
          channelId,
          priority: targetPriority,
          deepLinkTarget: campaign.deep_link_target,
          messageId: msgId,
          campaignId,
          bannerImageUrl: campaign.banner_image_url,
          actionText: campaign.action_text || campaign.cta_text,
          soundEnabled,
          vibrationEnabled,
          sentAtEpochMs: now,
        });
        if (sendRes.ok) {
          userFcmAccepted = 1;
          fcmAccepted++;
          if (!userFcmId && sendRes.fcmMessageId) userFcmId = sendRes.fcmMessageId;
          await db.prepare("UPDATE fcm_tokens SET last_success_at = ?, last_error = '', updated_at = ? WHERE token_id = ?")
            .bind(now, now, tk.token_id)
            .run();
        } else if (sendRes.invalidToken) {
          userInvalidToken = 1;
          userPushFailed = 1;
          invalidTokens++;
          pushFailed++;
          userLastErr = sendRes.error || sendRes.errorCode || "UNREGISTERED";
          lastError = userLastErr;
          await db.prepare("UPDATE fcm_tokens SET enabled = 0, disabled_reason = ?, last_error = ?, updated_at = ? WHERE token_id = ?")
            .bind(sendRes.errorCode || "UNREGISTERED", userLastErr.slice(0, 200), now, tk.token_id)
            .run();
        } else if (!sendRes.skipped) {
          userPushFailed = 1;
          pushFailed++;
          userLastErr = sendRes.error || sendRes.errorCode || "SEND_FAILED";
          lastError = userLastErr;
          await db.prepare("UPDATE fcm_tokens SET last_error = ?, updated_at = ? WHERE token_id = ?")
            .bind(userLastErr.slice(0, 200), now, tk.token_id)
            .run();
        }
      }

      if (userPushAttempted) {
        await db.prepare("UPDATE inbox_messages SET push_attempted = 1, fcm_message_id = ?, updated_at = ? WHERE message_id = ?")
          .bind(userFcmId, now, msgId)
          .run();
      }
    }

    await db
      .prepare(
        `INSERT INTO campaign_engagements (
          campaign_id, user_id, inbox_created, push_attempted, fcm_accepted,
          fcm_message_id, push_failed, invalid_token, last_error, created_at, updated_at
        ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(campaign_id, user_id) DO UPDATE SET
          push_attempted = MAX(campaign_engagements.push_attempted, excluded.push_attempted),
          fcm_accepted = MAX(campaign_engagements.fcm_accepted, excluded.fcm_accepted),
          fcm_message_id = CASE WHEN excluded.fcm_message_id != '' THEN excluded.fcm_message_id ELSE campaign_engagements.fcm_message_id END,
          push_failed = CASE WHEN excluded.fcm_accepted = 1 THEN 0 ELSE MAX(campaign_engagements.push_failed, excluded.push_failed) END,
          invalid_token = MAX(campaign_engagements.invalid_token, excluded.invalid_token),
          last_error = CASE WHEN excluded.last_error != '' THEN excluded.last_error ELSE campaign_engagements.last_error END,
          updated_at = excluded.updated_at`
      )
      .bind(
        campaignId,
        u.user_id,
        userPushAttempted,
        userFcmAccepted,
        userFcmId,
        userFcmFailedFlag(userFcmAccepted, userPushFailed),
        userInvalidToken,
        userLastErr.slice(0, 200),
        now,
        now
      )
      .run();
  });

  // Compute accurate cumulative stats directly from campaign_engagements (no drift on retries!)
  const engTotals = await db
    .prepare(
      `SELECT
         COALESCE(SUM(inbox_created), 0) AS total_inbox,
         COALESCE(SUM(push_attempted), 0) AS total_attempted,
         COALESCE(SUM(fcm_accepted), 0) AS total_accepted,
         COALESCE(SUM(push_failed), 0) AS total_failed,
         COALESCE(SUM(invalid_token), 0) AS total_invalid
       FROM campaign_engagements WHERE campaign_id = ?`
    )
    .bind(campaignId)
    .first();

  const isRecurring = periodIdx !== "0";
  const totalInboxCreated = isRecurring
    ? Number(campaign.inbox_created_count || 0) + inboxCreated
    : Number(engTotals?.total_inbox || 0);
  const totalFcmAccepted = isRecurring
    ? Number(campaign.fcm_accepted_count || 0) + fcmAccepted
    : Number(engTotals?.total_accepted || 0);
  const totalPushFailed = isRecurring
    ? Number(campaign.push_failed_count || 0) + pushFailed
    : Number(engTotals?.total_failed || 0);
  const totalInvalidTokens = isRecurring
    ? Number(campaign.invalid_token_count || 0) + invalidTokens
    : Number(engTotals?.total_invalid || 0);
  const totalAttempted = Number(engTotals?.total_attempted || 0);
  const finalErrorSummary = (lastError || String(campaign.last_error_summary || "")).slice(0, 240);

  let nextStatus = remainingAfterBatch > 0 ? "SENDING" : "SENT";
  if (remainingAfterBatch === 0 && fcmConfigured && totalAttempted > 0 && totalFcmAccepted === 0 && totalPushFailed > 0) {
    nextStatus = "FAILED";
  }
  let nextScheduledMs = Number(campaign.scheduled_at_epoch_ms || 0);
  if (remainingAfterBatch === 0 && schedType === "RECURRING_DAILY") {
    nextStatus = "SCHEDULED";
    nextScheduledMs = now + 86_400_000;
    if (expiryMs > 0 && nextScheduledMs >= expiryMs) nextStatus = "SENT";
  } else if (remainingAfterBatch === 0 && schedType === "RECURRING_WEEKLY") {
    nextStatus = "SCHEDULED";
    nextScheduledMs = now + 7 * 86_400_000;
    if (expiryMs > 0 && nextScheduledMs >= expiryMs) nextStatus = "SENT";
  }

  const processedCursor = Math.max(0, totalTargeted - remainingAfterBatch);
  await db
    .prepare(
      `UPDATE notification_campaigns SET
         status = ?,
         targeted_count = ?,
         queued_count = ?,
         inbox_created_count = ?,
         fcm_accepted_count = ?,
         push_failed_count = ?,
         invalid_token_count = ?,
         batch_cursor = ?,
         scheduled_at_epoch_ms = ?,
         last_dispatched_period = ?,
         last_error_summary = ?,
         last_dispatch_epoch_ms = ?,
         updated_at = ?
       WHERE campaign_id = ?`
    )
    .bind(
      nextStatus,
      totalTargeted,
      remainingAfterBatch,
      totalInboxCreated,
      totalFcmAccepted,
      totalPushFailed,
      totalInvalidTokens,
      remainingAfterBatch > 0 ? processedCursor : 0,
      nextScheduledMs,
      periodIdx,
      finalErrorSummary,
      now,
      now,
      campaignId
    )
    .run();

  return {
    status: nextStatus,
    targetedCount: totalTargeted,
    totalTargetedUsers: totalTargeted,
    processedInBatch: effectiveTargets.length,
    remainingQueued: remainingAfterBatch,
    pendingNotifications: remainingAfterBatch,
    inboxCreatedCount: inboxCreated,
    totalInboxCreated,
    fcmAcceptedCount: totalFcmAccepted,
    successfullySent: totalFcmAccepted,
    pushFailedCount: totalPushFailed,
    failedDeliveries: totalPushFailed,
    invalidTokenCount: totalInvalidTokens,
    fcmConfigured,
    lastErrorSummary: finalErrorSummary,
  };
}

function scheduleRemainingCampaignBatches(ctx, db, campaignId, env, maxExtraBatches = 5) {
  if (!ctx || typeof ctx.waitUntil !== "function") return;
  ctx.waitUntil(
    (async () => {
      for (let i = 0; i < maxExtraBatches; i++) {
        const res = await dispatchCampaignNow(db, campaignId, env, { batchSize: FCM_BATCH_SIZE }).catch(() => null);
        if (!res || res.remainingQueued <= 0 || res.processedInBatch === 0) break;
      }
    })()
  );
}

const SYSTEM_MAINTENANCE_NOTIFICATION = {
  title: "Scheduled Maintenance",
  description: "LUDO HERO is temporarily under maintenance. Please check back soon!",
  category: "MAINTENANCE_ALERTS",
  tabGroup: "ANNOUNCEMENTS",
  deepLinkTarget: "HOME",
  priority: "URGENT",
  ctaText: "Check Status",
};

const SYSTEM_APP_UPDATE_NOTIFICATION = {
  title: "New Update Available!",
  description: "A new version of LUDO HERO is available. Update now to enjoy the latest features and improvements!",
  category: "NEW_GAME_UPDATES",
  tabGroup: "ANNOUNCEMENTS",
  deepLinkTarget: "HOME",
  priority: "HIGH",
  ctaText: "Update Now",
};

async function triggerSystemBroadcastCampaign(env, ctx, spec) {
  const campaignId = String(spec?.campaignId || "").trim().slice(0, 120);
  const title = String(spec?.title || "").trim().slice(0, 120);
  const description = String(spec?.description || "").trim().slice(0, 500);
  if (!campaignId || !title || !description || !env?.DB) {
    return { triggered: false, skipped: true, reason: "INVALID_SPEC", campaignId };
  }
  try {
    await ensureNotificationSchema(env.DB);
    const now = Date.now();
    const category = normalizeCampaignCategory(spec.category || "NEW_GAME_UPDATES");
    const tabGroup = normalizeInboxTabFilter(spec.tabGroup || resolveTabGroupForCategory(category));
    const deepLinkTarget = sanitizeDeepLinkTarget(spec.deepLinkTarget || "HOME");
    const rawPriority = String(spec.priority || "HIGH").trim().toUpperCase();
    const priority = ["LOW", "NORMAL", "HIGH", "URGENT"].includes(rawPriority) ? rawPriority : "HIGH";
    const ctaText = String(spec.ctaText || "Open").trim().slice(0, 40) || "Open";
    const actionText = String(spec.actionText || ctaText).trim().slice(0, 40) || ctaText;
    const excludeOptedOut = spec.excludeOptedOut === true ? 1 : 0;
    const adminUid = String(spec.adminUid || "").slice(0, 120);
    const campaignName = String(spec.campaignName || title).slice(0, 80);

    const insRes = await env.DB.prepare(
      `INSERT OR IGNORE INTO notification_campaigns (
        campaign_id, campaign_name, created_by_uid, sender_name, title, description,
        category, tab_group, banner_image_url, cta_text, action_text, deep_link_target,
        offer_label, reward_info, priority, target_mode, target_user_ids_json,
        min_level, max_level, inactive_days, exclude_opted_out, schedule_type, status,
        scheduled_at_epoch_ms, start_at_epoch_ms, end_at_epoch_ms, expires_at_epoch_ms,
        event_ends_at_epoch_ms, timezone_id, created_at, updated_at
      ) VALUES (?, ?, ?, 'Ludo Hero', ?, ?, ?, ?, '', ?, ?, ?, '', '', ?, 'ALL', '[]', 0, 0, 0, ?, 'IMMEDIATE', 'SENDING', 0, ?, 0, 0, 0, 'UTC', ?, ?)`
    )
      .bind(
        campaignId,
        campaignName,
        adminUid,
        title,
        description,
        category,
        tabGroup,
        ctaText,
        actionText,
        deepLinkTarget,
        priority,
        excludeOptedOut,
        now,
        now,
        now
      )
      .run();

    if (!insRes?.meta?.changes) {
      return {
        triggered: false,
        skipped: true,
        duplicate: true,
        campaignId,
        title,
        description,
        category,
      };
    }

    const dispatchStats = await dispatchCampaignNow(env.DB, campaignId, env, { batchSize: FCM_BATCH_SIZE });
    if (dispatchStats.remainingQueued > 0) {
      scheduleRemainingCampaignBatches(ctx, env.DB, campaignId, env);
    }

    return {
      triggered: true,
      skipped: false,
      duplicate: false,
      campaignId,
      title,
      description,
      category,
      status: dispatchStats.status || "SENT",
      fcmConfigured: Boolean(dispatchStats.fcmConfigured),
      dispatchStats,
    };
  } catch (err) {
    console.warn(`System broadcast campaign failed (${campaignId}):`, err?.message || err);
    return {
      triggered: false,
      skipped: false,
      duplicate: false,
      campaignId,
      title,
      description,
      error: String(err?.message || err).slice(0, 200),
    };
  }
}

function userFcmFailedFlag(accepted, failed) {
  return accepted ? 0 : failed ? 1 : 0;
}

async function processScheduledCampaigns(env) {
  const db = requireDatabase(env);
  await ensureNotificationSchema(db);
  const now = Date.now();
  const due = await db
    .prepare(
      `SELECT campaign_id FROM notification_campaigns
       WHERE (status = 'SCHEDULED' AND scheduled_at_epoch_ms <= ?)
          OR status = 'SENDING'
       ORDER BY scheduled_at_epoch_ms ASC
       LIMIT 10`
    )
    .bind(now)
    .all();

  const results = [];
  for (const row of due.results || []) {
    try {
      const stats = await dispatchCampaignNow(db, row.campaign_id, env, { batchSize: FCM_BATCH_SIZE });
      results.push({ campaignId: row.campaign_id, ...stats });
    } catch (err) {
      results.push({ campaignId: row.campaign_id, error: String(err?.message || err) });
    }
  }
  return { processedCount: results.length, results };
}

async function handleAdminCampaigns(request, env, campaignId = "", subAction = "", ctx = null) {
  const adminAuth = await requireAdmin(request, env);
  await ensureNotificationSchema(env.DB);
  const method = request.method.toUpperCase();

  if (subAction === "estimate" && method === "POST") {
    const body = await readJsonBody(request);
    const targets = await resolveTargetUsers(env.DB, {
      targetMode: body.targetMode || "ALL",
      targetUserIds: body.targetUserIds || [],
      minLevel: body.minLevel ?? 0,
      maxLevel: body.maxLevel ?? 0,
      inactiveDays: body.inactiveDays ?? 7,
      excludeOptedOut: body.excludeOptedOut !== false,
      category: normalizeCampaignCategory(body.category || "NEW_GAME_UPDATES"),
    });
    let activeTokenCount = 0;
    if (targets.length > 0) {
      for (let i = 0; i < targets.length; i += 100) {
        const ids = targets.slice(i, i + 100).map((t) => t.user_id);
        const placeholders = ids.map(() => "?").join(",");
        const tkRow = await env.DB.prepare(
          `SELECT COUNT(*) AS cnt FROM fcm_tokens WHERE enabled = 1 AND user_id IN (${placeholders})`
        )
          .bind(...ids)
          .first();
        activeTokenCount += Number(tkRow?.cnt || 0);
      }
    }
    return jsonResponse(
      {
        estimatedRecipients: targets.length,
        activeDeviceTokens: activeTokenCount,
        fcmConfigured: Boolean(parseFcmServiceAccount(env)),
      },
      200,
      request,
      env
    );
  }

  if (method === "GET") {
    if (campaignId && subAction === "engagements") {
      const rows = await env.DB.prepare("SELECT * FROM campaign_engagements WHERE campaign_id = ? LIMIT 200").bind(campaignId).all();
      return jsonResponse({ engagements: rows.results || [] }, 200, request, env);
    }
    if (campaignId && subAction === "stats") {
      const row = await env.DB.prepare("SELECT * FROM notification_campaigns WHERE campaign_id = ?").bind(campaignId).first();
      if (!row) throw new HttpError(404, "Campaign not found");
      const engSummary = await env.DB.prepare(
        `SELECT
           COUNT(*) AS eng_total,
           SUM(inbox_created) AS inbox_created,
           SUM(fcm_accepted) AS fcm_accepted,
           SUM(push_delivered) AS delivered,
           SUM(push_failed) AS failed,
           SUM(invalid_token) AS invalid_tokens,
           SUM(read) AS read_count,
           SUM(clicked) AS clicked_count,
           SUM(cta_clicked) AS cta_count
         FROM campaign_engagements WHERE campaign_id = ?`
      )
        .bind(campaignId)
        .first();
      const campaign = serializeCampaign(row);
      const inboxCreated = Math.max(campaign.inboxCreatedCount, Number(engSummary?.inbox_created || 0));
      const fcmAccepted = Math.max(campaign.fcmAcceptedCount, Number(engSummary?.fcm_accepted || 0));
      const pushFailed = Math.max(campaign.pushFailedCount, Number(engSummary?.failed || 0));
      const invalidTokens = Math.max(campaign.invalidTokenCount, Number(engSummary?.invalid_tokens || 0));
      return jsonResponse(
        {
          campaign,
          analytics: {
            campaignId,
            targetedUsers: campaign.targetedCount,
            totalTargetedUsers: campaign.targetedCount,
            queuedCount: campaign.queuedCount,
            pendingNotifications: campaign.queuedCount,
            inboxCreated,
            fcmAccepted,
            successfullySent: fcmAccepted,
            pushDelivered: Math.max(campaign.deliveredCount, Number(engSummary?.delivered || 0)),
            pushFailed,
            failedDeliveries: pushFailed,
            invalidTokens,
            readCount: Number(engSummary?.read_count || campaign.readCount),
            clickThroughs: Number(engSummary?.clicked_count || campaign.clickThroughCount),
            ctaClicks: Number(engSummary?.cta_count || campaign.ctaClickCount),
            lastErrorSummary: campaign.lastErrorSummary,
          },
          fcmConfigured: Boolean(parseFcmServiceAccount(env)),
        },
        200,
        request,
        env
      );
    }
    if (campaignId) {
      const row = await env.DB.prepare("SELECT * FROM notification_campaigns WHERE campaign_id = ?").bind(campaignId).first();
      if (!row) throw new HttpError(404, "Campaign not found");
      return jsonResponse({ campaign: serializeCampaign(row) }, 200, request, env);
    }
    const rows = await env.DB.prepare("SELECT * FROM notification_campaigns ORDER BY created_at DESC LIMIT 60").all();
    return jsonResponse(
      {
        campaigns: (rows.results || []).map(serializeCampaign),
        fcmConfigured: Boolean(parseFcmServiceAccount(env)),
      },
      200,
      request,
      env
    );
  }

  if (subAction === "cancel") {
    await env.DB.prepare("UPDATE notification_campaigns SET status = 'CANCELLED', updated_at = ? WHERE campaign_id = ?")
      .bind(Date.now(), campaignId)
      .run();
    await writeAdminAuditLog(env.DB, adminAuth, "CANCEL_CAMPAIGN", campaignId, "", "");
    return jsonResponse({ cancelled: true, status: "CANCELLED" }, 200, request, env);
  }

  if (subAction === "dispatch" || subAction === "send") {
    const stats = await dispatchCampaignNow(env.DB, campaignId, env, { batchSize: FCM_BATCH_SIZE });
    if (stats.remainingQueued > 0) {
      scheduleRemainingCampaignBatches(ctx, env.DB, campaignId, env);
    }
    await writeAdminAuditLog(env.DB, adminAuth, "DISPATCH_CAMPAIGN", campaignId, "", JSON.stringify(stats));
    return jsonResponse({ dispatched: true, ...stats }, 200, request, env);
  }

  if (subAction === "schedule") {
    const body = await readJsonBody(request);
    const scheduledAt = clamp(body.scheduledAtEpochMs ?? 0, 0, 9_999_999_999_999);
    if (scheduledAt <= 0) throw new HttpError(400, "scheduledAtEpochMs is required");
    const expiresAt = clamp(body.expiresAtEpochMs ?? body.endAtEpochMs ?? 0, 0, 9_999_999_999_999);
    await env.DB.prepare(
      `UPDATE notification_campaigns SET
         status = 'SCHEDULED', schedule_type = ?, scheduled_at_epoch_ms = ?, end_at_epoch_ms = ?,
         expires_at_epoch_ms = ?, updated_at = ?
       WHERE campaign_id = ?`
    )
      .bind(String(body.scheduleType || "ONCE").toUpperCase(), scheduledAt, expiresAt, expiresAt, Date.now(), campaignId)
      .run();
    await writeAdminAuditLog(env.DB, adminAuth, "SCHEDULE_CAMPAIGN", campaignId, "", `scheduledAt=${scheduledAt}`);
    return jsonResponse({ scheduled: true, status: "SCHEDULED", scheduledAtEpochMs: scheduledAt }, 200, request, env);
  }

  if (method === "PATCH" && campaignId) {
    const existing = await env.DB.prepare("SELECT * FROM notification_campaigns WHERE campaign_id = ?").bind(campaignId).first();
    if (!existing) throw new HttpError(404, "Campaign not found");
    if (existing.status !== "DRAFT" && existing.status !== "SCHEDULED") {
      throw new HttpError(409, "Only DRAFT or SCHEDULED campaigns can be edited");
    }
    const body = await readJsonBody(request);
    const title = body.title !== undefined ? String(body.title).trim().slice(0, 120) : existing.title;
    const rawDesc = body.description !== undefined ? body.description : (body.message !== undefined ? body.message : body.body);
    const description = rawDesc !== undefined ? String(rawDesc).trim().slice(0, 500) : existing.description;
    if (!title || !description) throw new HttpError(400, "title and description are required");
    const category = body.category ? normalizeCampaignCategory(body.category) : existing.category;
    const tabGroup = normalizeInboxTabFilter(body.tabGroup || resolveTabGroupForCategory(category));
    const rawBanner = body.bannerImageUrl !== undefined ? body.bannerImageUrl : (body.imageUrl !== undefined ? body.imageUrl : body.image);
    const banner = rawBanner !== undefined ? sanitizeBannerUrl(rawBanner, true) : existing.banner_image_url;
    const deepLink = body.deepLinkTarget ? sanitizeDeepLinkTarget(body.deepLinkTarget) : existing.deep_link_target;
    const now = Date.now();
    await env.DB.prepare(
      `UPDATE notification_campaigns SET
         campaign_name = ?, title = ?, description = ?, category = ?, tab_group = ?,
         banner_image_url = ?, cta_text = ?, action_text = ?, deep_link_target = ?,
         offer_label = ?, reward_info = ?, priority = ?, target_mode = ?,
         target_user_ids_json = ?, min_level = ?, max_level = ?, inactive_days = ?,
         exclude_opted_out = ?, schedule_type = ?, scheduled_at_epoch_ms = ?,
         end_at_epoch_ms = ?, expires_at_epoch_ms = ?, updated_at = ?
       WHERE campaign_id = ?`
    )
      .bind(
        String(body.campaignName ?? existing.campaign_name ?? title).slice(0, 80),
        title,
        description,
        category,
        tabGroup,
        banner,
        String(body.ctaText ?? existing.cta_text ?? "Open").slice(0, 40),
        String(body.actionText ?? body.ctaText ?? existing.action_text ?? "Open").slice(0, 40),
        deepLink,
        String(body.offerLabel ?? existing.offer_label ?? "").slice(0, 60),
        String(body.rewardInfo ?? existing.reward_info ?? "").slice(0, 120),
        String(body.priority ?? existing.priority ?? "NORMAL").toUpperCase(),
        normalizeTargetMode(body.targetMode ?? existing.target_mode),
        Array.isArray(body.targetUserIds) ? JSON.stringify(body.targetUserIds) : existing.target_user_ids_json,
        clamp(body.minLevel ?? existing.min_level ?? 0, 0, 1000),
        clamp(body.maxLevel ?? existing.max_level ?? 0, 0, 1000),
        clamp(body.inactiveDays ?? existing.inactive_days ?? 0, 0, 3650),
        body.excludeOptedOut === undefined ? existing.exclude_opted_out : (body.excludeOptedOut === false ? 0 : 1),
        String(body.scheduleType ?? existing.schedule_type ?? "IMMEDIATE").toUpperCase(),
        clamp(body.scheduledAtEpochMs ?? existing.scheduled_at_epoch_ms ?? 0, 0, 9_999_999_999_999),
        clamp(body.endAtEpochMs ?? body.expiresAtEpochMs ?? existing.end_at_epoch_ms ?? 0, 0, 9_999_999_999_999),
        clamp(body.expiresAtEpochMs ?? body.endAtEpochMs ?? existing.expires_at_epoch_ms ?? 0, 0, 9_999_999_999_999),
        now,
        campaignId
      )
      .run();
    const updated = await env.DB.prepare("SELECT * FROM notification_campaigns WHERE campaign_id = ?").bind(campaignId).first();
    await writeAdminAuditLog(env.DB, adminAuth, "EDIT_CAMPAIGN", campaignId, title, "");
    return jsonResponse({ updated: true, campaign: serializeCampaign(updated) }, 200, request, env);
  }

  // Light admin send rate limit: max 15 campaigns per 60s
  const rlKey = adminAuth.uid;
  const now = Date.now();
  const rl = ADMIN_CAMPAIGN_RATE_MAP.get(rlKey);
  if (rl && now - rl.windowStart < 60_000) {
    if (rl.count >= 15) throw new HttpError(429, "Campaign rate limit exceeded. Wait a moment before sending more.");
    rl.count++;
  } else {
    ADMIN_CAMPAIGN_RATE_MAP.set(rlKey, { windowStart: now, count: 1 });
  }

  const body = await readJsonBody(request);
  const id = randomId("camp");
  const title = String(body.title || "").trim().slice(0, 120);
  const description = String(body.description ?? body.message ?? body.body ?? "").trim().slice(0, 500);
  if (!title || !description) throw new HttpError(400, "title and description are required");

  const saveAsDraft = body.saveAsDraft === true || String(body.status || "").toUpperCase() === "DRAFT";
  const rawSchedule = String(body.scheduleType || "IMMEDIATE").toUpperCase();
  const scheduleType = rawSchedule === "SEND_NOW" ? "IMMEDIATE" : rawSchedule;
  const initialStatus = saveAsDraft ? "DRAFT" : (scheduleType === "IMMEDIATE" ? "SENDING" : "SCHEDULED");
  const category = normalizeCampaignCategory(body.category || "NEW_GAME_UPDATES");
  const tabGroup = normalizeInboxTabFilter(body.tabGroup || resolveTabGroupForCategory(category));
  const bannerImageUrl = sanitizeBannerUrl(body.bannerImageUrl ?? body.imageUrl ?? body.image ?? "", true);
  const deepLinkTarget = sanitizeDeepLinkTarget(body.deepLinkTarget || (category === "NEW_EVENTS" ? "EVENT_SCREEN" : category === "TOURNAMENT_ANNOUNCEMENTS" ? "TOURNAMENT" : "INBOX"));
  const endAtMs = clamp(body.endAtEpochMs ?? body.expiresAtEpochMs ?? 0, 0, 9_999_999_999_999);
  const rawPriority = String(body.priority || "HIGH").trim().toUpperCase();
  const priority = ["LOW", "NORMAL", "HIGH", "URGENT"].includes(rawPriority) ? rawPriority : "HIGH";

  await env.DB.prepare(
    `INSERT INTO notification_campaigns (
      campaign_id, campaign_name, created_by_uid, sender_name, title, description, category, tab_group,
      banner_image_url, cta_text, action_text, deep_link_target, offer_label, reward_info, priority,
      target_mode, target_user_ids_json, min_level, max_level, inactive_days, exclude_opted_out,
      schedule_type, status, scheduled_at_epoch_ms, start_at_epoch_ms, end_at_epoch_ms,
      expires_at_epoch_ms, event_ends_at_epoch_ms, timezone_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      id,
      String(body.campaignName || title).slice(0, 80),
      adminAuth.uid,
      String(body.senderName || "Ludo Hero").slice(0, 60),
      title,
      description,
      category,
      tabGroup,
      bannerImageUrl,
      String(body.ctaText || "Open").slice(0, 40),
      String(body.actionText || body.ctaText || "Open").slice(0, 40),
      deepLinkTarget,
      String(body.offerLabel || "").slice(0, 60),
      String(body.rewardInfo || "").slice(0, 120),
      priority,
      normalizeTargetMode(body.targetMode || "ALL"),
      JSON.stringify(Array.isArray(body.targetUserIds) ? body.targetUserIds : []),
      clamp(body.minLevel ?? 0, 0, 1000),
      clamp(body.maxLevel ?? 0, 0, 1000),
      clamp(body.inactiveDays ?? 0, 0, 3650),
      body.excludeOptedOut === false ? 0 : 1,
      scheduleType,
      initialStatus,
      clamp(body.scheduledAtEpochMs ?? 0, 0, 9_999_999_999_999),
      clamp(body.startAtEpochMs ?? now, 0, 9_999_999_999_999),
      endAtMs,
      endAtMs,
      clamp(body.eventEndsAtEpochMs ?? 0, 0, 9_999_999_999_999),
      String(body.timezoneId || "UTC").slice(0, 40),
      now,
      now
    )
    .run();

  let dispatchStats = null;
  let finalStatus = initialStatus;
  if (!saveAsDraft && scheduleType === "IMMEDIATE") {
    dispatchStats = await dispatchCampaignNow(env.DB, id, env, { batchSize: FCM_BATCH_SIZE });
    finalStatus = dispatchStats.status || "SENT";
    if (dispatchStats.remainingQueued > 0) {
      scheduleRemainingCampaignBatches(ctx, env.DB, id, env);
    }
  }
  await writeAdminAuditLog(env.DB, adminAuth, saveAsDraft ? "SAVE_DRAFT_CAMPAIGN" : "CREATE_CAMPAIGN", id, title, `schedule=${scheduleType}, status=${finalStatus}`);
  return jsonResponse({ campaignId: id, status: finalStatus, dispatchStats, fcmConfigured: Boolean(parseFcmServiceAccount(env)) }, 201, request, env);
}

// ---------------------------------------------------------------------------
// HEALTH & WORKER ROUTER & CRON ENTRYPOINTS
// ---------------------------------------------------------------------------
async function handleHealth(request, env) {
  const { bindingName, db } = resolveDatabaseBinding(env);
  if (!db) {
    return jsonResponse(
      {
        ok: false,
        status: "degraded",
        service: "ludo-crown-backend",
        error: "D1 database binding 'DB' is not configured on this Worker.",
        database: {
          bound: false,
          expectedBinding: "DB",
          connected: false,
          schemaReady: false,
        },
        timestamp: Date.now(),
      },
      503,
      request,
      env
    );
  }

  try {
    await db.prepare("SELECT 1 AS alive").first();
    const tablesRes = await db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('users', 'wallets', 'transactions', 'game_settings')"
      )
      .all();
    const foundTables = (tablesRes.results || []).map((r) => r.name);
    const required = ["users", "wallets", "transactions", "game_settings"];
    const missingTables = required.filter((t) => !foundTables.includes(t));
    const schemaReady = missingTables.length === 0;

    return jsonResponse(
      {
        ok: true,
        status: schemaReady ? "healthy" : "schema_pending",
        service: "ludo-crown-backend",
        database: {
          bound: true,
          binding: bindingName,
          connected: true,
          schemaReady,
          missingTables,
        },
        authConfigured: Boolean(env.JWT_SECRET && String(env.JWT_SECRET).length >= 16),
        timestamp: Date.now(),
      },
      200,
      request,
      env
    );
  } catch (err) {
    return jsonResponse(
      {
        ok: false,
        status: "unhealthy",
        service: "ludo-crown-backend",
        error: String(err?.message || "D1 query failed"),
        database: {
          bound: true,
          binding: bindingName,
          connected: false,
          schemaReady: false,
        },
        timestamp: Date.now(),
      },
      503,
      request,
      env
    );
  }
}

// ---------------------------------------------------------------------------
// 9. APP UPDATE, CLOUDFLARE R2 APK HOSTING & RELEASE READY SYSTEM
// ---------------------------------------------------------------------------
const DEFAULT_APP_PACKAGE_NAME = "com.aistudio.ludocrown.qrmvtx";
const APP_UPDATE_RATE_MAP = new Map();
const appUpdateSchemaReadyByDb = new WeakSet();

function resolveApkBucket(env) {
  if (env && env.APK_BUCKET && typeof env.APK_BUCKET.get === "function" && typeof env.APK_BUCKET.put === "function") {
    return env.APK_BUCKET;
  }
  if (env && typeof env === "object") {
    for (const val of Object.values(env)) {
      if (val && typeof val === "object" && typeof val.get === "function" && typeof val.put === "function" && typeof val.head === "function") {
        return val;
      }
    }
  }
  return null;
}

function enforceAppUpdateRateLimit(key, maxRequests = 60, windowMs = 60_000) {
  const now = Date.now();
  const entry = APP_UPDATE_RATE_MAP.get(key);
  if (entry && now - entry.windowStart < windowMs) {
    if (entry.count >= maxRequests) {
      throw new HttpError(429, "Too many update requests. Please wait a moment.", "RATE_LIMITED");
    }
    entry.count += 1;
  } else {
    APP_UPDATE_RATE_MAP.set(key, { windowStart: now, count: 1 });
  }
}

async function sha256HexBytes(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function normalizeCertSha256(raw) {
  return String(raw || "")
    .trim()
    .replace(/:/g, "")
    .replace(/\s+/g, "")
    .toLowerCase();
}

function inspectZipApkBytes(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const errors = [];
  if (u8.length < 128) {
    errors.push("Uploaded file is too small to be a valid Android APK.");
    return { valid: false, errors, hasManifest: false, hasDex: false, hasSignature: false, entryCount: 0 };
  }
  // Must start with ZIP local file header PK\x03\x04
  if (!(u8[0] === 0x50 && u8[1] === 0x4b && u8[2] === 0x03 && u8[3] === 0x04)) {
    errors.push("Invalid APK signature: file is not a valid ZIP/APK archive.");
    return { valid: false, errors, hasManifest: false, hasDex: false, hasSignature: false, entryCount: 0 };
  }

  // Locate ZIP End of Central Directory (PK\x05\x06) searching backwards from end (up to 65KB + 22)
  let eocdOffset = -1;
  const minScan = Math.max(0, u8.length - 65_557);
  for (let i = u8.length - 22; i >= minScan; i -= 1) {
    if (u8[i] === 0x50 && u8[i + 1] === 0x4b && u8[i + 2] === 0x05 && u8[i + 3] === 0x06) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    errors.push("Corrupt APK archive: ZIP End of Central Directory missing.");
    return { valid: false, errors, hasManifest: false, hasDex: false, hasSignature: false, entryCount: 0 };
  }

  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const entryCount = dv.getUint16(eocdOffset + 10, true);
  const cdSize = dv.getUint32(eocdOffset + 12, true);
  const cdOffset = dv.getUint32(eocdOffset + 16, true);

  let hasManifest = false;
  let hasDex = false;
  let hasV1Signature = false;
  let hasResources = false;
  const scannedNames = [];

  if (cdOffset + cdSize <= u8.length && cdOffset < eocdOffset) {
    let pos = cdOffset;
    let count = 0;
    while (pos + 46 <= cdOffset + cdSize && count < 20000) {
      if (!(u8[pos] === 0x50 && u8[pos + 1] === 0x4b && u8[pos + 2] === 0x01 && u8[pos + 3] === 0x02)) {
        break;
      }
      const nameLen = dv.getUint16(pos + 28, true);
      const extraLen = dv.getUint16(pos + 30, true);
      const commentLen = dv.getUint16(pos + 32, true);
      const nameStart = pos + 46;
      const nameEnd = nameStart + nameLen;
      if (nameEnd > u8.length) break;
      const name = textDecoder.decode(u8.subarray(nameStart, nameEnd));
      if (scannedNames.length < 40) scannedNames.push(name);
      if (name === "AndroidManifest.xml") hasManifest = true;
      if (/^classes\d*\.dex$/.test(name)) hasDex = true;
      if (name === "resources.arsc") hasResources = true;
      if (/^META-INF\/.*\.(RSA|DSA|EC|SF)$/i.test(name)) hasV1Signature = true;
      pos = nameEnd + extraLen + commentLen;
      count += 1;
    }
  }

  // Check APK Signature Scheme v2/v3 magic "APK Sig Block 42" before central directory
  let hasApkSigBlockV2 = false;
  const sigMagic = [0x41, 0x50, 0x4b, 0x20, 0x53, 0x69, 0x67, 0x20, 0x42, 0x6c, 0x6f, 0x63, 0x6b, 0x20, 0x34, 0x32];
  if (cdOffset >= 16) {
    let match = true;
    const magicStart = cdOffset - 16;
    for (let j = 0; j < 16; j += 1) {
      if (u8[magicStart + j] !== sigMagic[j]) {
        match = false;
        break;
      }
    }
    if (match) hasApkSigBlockV2 = true;
  }

  const hasSignature = hasV1Signature || hasApkSigBlockV2;
  if (!hasManifest) errors.push("APK is missing AndroidManifest.xml.");
  if (!hasDex) errors.push("APK is missing classes.dex bytecode.");
  if (!hasSignature) errors.push("Unsigned APK rejected: missing v1 (META-INF) or v2/v3 APK Signature Block.");

  return {
    valid: errors.length === 0,
    errors,
    hasManifest,
    hasDex,
    hasResources,
    hasV1Signature,
    hasApkSigBlockV2,
    hasSignature,
    entryCount,
  };
}

async function ensureAppUpdateSchema(db) {
  if (!db || appUpdateSchemaReadyByDb.has(db)) return;
  await db.batch([
    db.prepare(
      `CREATE TABLE IF NOT EXISTS app_update_config (
        config_id TEXT PRIMARY KEY,
        distribution_provider TEXT NOT NULL DEFAULT 'CLOUDFLARE_R2' CHECK (distribution_provider IN ('CLOUDFLARE_R2', 'GOOGLE_PLAY')),
        package_name TEXT NOT NULL DEFAULT 'com.aistudio.ludocrown.qrmvtx',
        allowed_signing_cert_sha256 TEXT NOT NULL DEFAULT '',
        active_release_id TEXT NOT NULL DEFAULT '',
        latest_version_name TEXT NOT NULL DEFAULT '',
        latest_version_code INTEGER NOT NULL DEFAULT 0 CHECK (latest_version_code >= 0),
        min_required_version_code INTEGER NOT NULL DEFAULT 0 CHECK (min_required_version_code >= 0),
        force_update INTEGER NOT NULL DEFAULT 0 CHECK (force_update IN (0, 1)),
        optional_update INTEGER NOT NULL DEFAULT 1 CHECK (optional_update IN (0, 1)),
        release_notes TEXT NOT NULL DEFAULT '',
        apk_url TEXT NOT NULL DEFAULT '',
        r2_object_key TEXT NOT NULL DEFAULT '',
        apk_sha256 TEXT NOT NULL DEFAULT '',
        apk_file_size INTEGER NOT NULL DEFAULT 0 CHECK (apk_file_size >= 0),
        play_store_url TEXT NOT NULL DEFAULT '',
        updated_by_uid TEXT NOT NULL DEFAULT '',
        updated_by_email TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL DEFAULT 0
      )`
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS app_releases (
        release_id TEXT PRIMARY KEY,
        package_name TEXT NOT NULL,
        version_name TEXT NOT NULL,
        version_code INTEGER NOT NULL CHECK (version_code >= 1),
        min_required_version_code INTEGER NOT NULL DEFAULT 1 CHECK (min_required_version_code >= 1),
        r2_object_key TEXT NOT NULL UNIQUE,
        apk_url TEXT NOT NULL DEFAULT '',
        apk_sha256 TEXT NOT NULL,
        apk_file_size INTEGER NOT NULL CHECK (apk_file_size > 0),
        signing_cert_sha256 TEXT NOT NULL DEFAULT '',
        release_notes TEXT NOT NULL DEFAULT '',
        validation_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (validation_status IN ('PENDING', 'PASSED', 'FAILED')),
        validation_errors_json TEXT NOT NULL DEFAULT '[]',
        validation_details_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'UPLOADED' CHECK (status IN ('UPLOADED', 'VALIDATED', 'PUBLISHED', 'UNPUBLISHED', 'ROLLED_BACK')),
        force_update INTEGER NOT NULL DEFAULT 0 CHECK (force_update IN (0, 1)),
        optional_update INTEGER NOT NULL DEFAULT 1 CHECK (optional_update IN (0, 1)),
        install_tested INTEGER NOT NULL DEFAULT 0 CHECK (install_tested IN (0, 1)),
        download_count INTEGER NOT NULL DEFAULT 0 CHECK (download_count >= 0),
        install_started_count INTEGER NOT NULL DEFAULT 0 CHECK (install_started_count >= 0),
        install_completed_count INTEGER NOT NULL DEFAULT 0 CHECK (install_completed_count >= 0),
        install_failed_count INTEGER NOT NULL DEFAULT 0 CHECK (install_failed_count >= 0),
        uploaded_by_uid TEXT NOT NULL DEFAULT '',
        uploaded_by_email TEXT NOT NULL DEFAULT '',
        published_by_uid TEXT NOT NULL DEFAULT '',
        published_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS app_update_events (
        id TEXT PRIMARY KEY,
        release_id TEXT NOT NULL DEFAULT '',
        user_id TEXT NOT NULL DEFAULT '',
        from_version_code INTEGER NOT NULL DEFAULT 0,
        to_version_code INTEGER NOT NULL DEFAULT 0,
        event_type TEXT NOT NULL,
        details TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      )`
    ),
    db.prepare(
      `INSERT OR IGNORE INTO app_update_config (
        config_id, distribution_provider, package_name, latest_version_name,
        latest_version_code, min_required_version_code, force_update, optional_update, updated_at
      ) VALUES ('appUpdate', 'CLOUDFLARE_R2', 'com.aistudio.ludocrown.qrmvtx', '4.7', 38, 1, 0, 1, 0)`
    ),
  ]);
  appUpdateSchemaReadyByDb.add(db);
}

async function getAppUpdateConfig(db) {
  await ensureAppUpdateSchema(db);
  const row = await db.prepare("SELECT * FROM app_update_config WHERE config_id = 'appUpdate'").first();
  if (row) return row;
  return {
    config_id: "appUpdate",
    distribution_provider: "CLOUDFLARE_R2",
    package_name: DEFAULT_APP_PACKAGE_NAME,
    allowed_signing_cert_sha256: "",
    active_release_id: "",
    latest_version_name: "4.7",
    latest_version_code: 38,
    min_required_version_code: 1,
    force_update: 0,
    optional_update: 1,
    release_notes: "",
    apk_url: "",
    r2_object_key: "",
    apk_sha256: "",
    apk_file_size: 0,
    play_store_url: "",
    updated_by_uid: "",
    updated_by_email: "",
    updated_at: 0,
  };
}

function resolveHttpsApkUrl(requestUrl, env, releaseOrConfig) {
  const customDomain = String(env?.APK_PUBLIC_BASE_URL || "").trim().replace(/\/+$/, "");
  const r2Key = String(releaseOrConfig?.r2_object_key || "").trim().replace(/^\/+/, "");
  if (customDomain.startsWith("https://") && r2Key) {
    return `${customDomain}/${r2Key}`;
  }
  const explicitUrl = String(releaseOrConfig?.apk_url || "").trim();
  if (explicitUrl.startsWith("https://")) {
    return explicitUrl;
  }
  const releaseId = String(releaseOrConfig?.release_id || releaseOrConfig?.active_release_id || "").trim();
  if (!releaseId) return "";
  try {
    const parsed = new URL(requestUrl);
    const origin = parsed.protocol === "https:" || parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1"
      ? parsed.origin
      : `https://${parsed.host}`;
    return `${origin}/api/app/download/${encodeURIComponent(releaseId)}`;
  } catch {
    return `/api/app/download/${encodeURIComponent(releaseId)}`;
  }
}

function serializeAppRelease(row, requestUrl = "", env = {}) {
  if (!row) return null;
  let validationErrors = [];
  let validationDetails = {};
  try {
    validationErrors = JSON.parse(row.validation_errors_json || "[]");
  } catch {
    validationErrors = [];
  }
  try {
    validationDetails = JSON.parse(row.validation_details_json || "{}");
  } catch {
    validationDetails = {};
  }
  return {
    releaseId: row.release_id,
    packageName: row.package_name,
    versionName: row.version_name,
    versionCode: Number(row.version_code || 0),
    minRequiredVersionCode: Number(row.min_required_version_code || 1),
    r2ObjectKey: row.r2_object_key || "",
    apkUrl: resolveHttpsApkUrl(requestUrl, env, row),
    apkSha256: row.apk_sha256 || "",
    apkFileSize: Number(row.apk_file_size || 0),
    signingCertSha256: row.signing_cert_sha256 || "",
    releaseNotes: row.release_notes || "",
    validationStatus: row.validation_status || "PENDING",
    validationErrors,
    validationDetails,
    status: row.status || "UPLOADED",
    forceUpdate: Number(row.force_update || 0) === 1,
    optionalUpdate: Number(row.optional_update ?? 1) === 1,
    installTested: Number(row.install_tested || 0) === 1,
    downloadCount: Number(row.download_count || 0),
    installStartedCount: Number(row.install_started_count || 0),
    installCompletedCount: Number(row.install_completed_count || 0),
    installFailedCount: Number(row.install_failed_count || 0),
    uploadedByUid: row.uploaded_by_uid || "",
    uploadedByEmail: row.uploaded_by_email || "",
    publishedByUid: row.published_by_uid || "",
    publishedAt: Number(row.published_at || 0),
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
  };
}

function serializeAppUpdateConfig(cfg, requestUrl = "", env = {}) {
  const pkg = String(cfg?.package_name || env?.APP_PACKAGE_NAME || DEFAULT_APP_PACKAGE_NAME).trim();
  const provider = String(cfg?.distribution_provider || env?.DISTRIBUTION_PROVIDER || "CLOUDFLARE_R2").toUpperCase();
  return {
    distributionProvider: provider === "GOOGLE_PLAY" ? "GOOGLE_PLAY" : "CLOUDFLARE_R2",
    packageName: pkg,
    allowedSigningCertSha256: normalizeCertSha256(cfg?.allowed_signing_cert_sha256 || env?.APP_SIGNING_CERT_SHA256 || ""),
    activeReleaseId: String(cfg?.active_release_id || ""),
    latestVersionName: String(cfg?.latest_version_name || ""),
    latestVersionCode: Number(cfg?.latest_version_code || 0),
    minRequiredVersionCode: Number(cfg?.min_required_version_code || 1),
    forceUpdate: Number(cfg?.force_update || 0) === 1,
    optionalUpdate: Number(cfg?.optional_update ?? 1) === 1,
    releaseNotes: String(cfg?.release_notes || ""),
    apkUrl: resolveHttpsApkUrl(requestUrl, env, cfg),
    r2ObjectKey: String(cfg?.r2_object_key || ""),
    apkSha256: String(cfg?.apk_sha256 || ""),
    apkFileSize: Number(cfg?.apk_file_size || 0),
    playStoreUrl: String(cfg?.play_store_url || ""),
    updatedByUid: String(cfg?.updated_by_uid || ""),
    updatedByEmail: String(cfg?.updated_by_email || ""),
    updatedAt: Number(cfg?.updated_at || 0),
  };
}

function evaluateVersionUpdateRequirement(config, installedVersionCode) {
  const currentVc = Math.max(0, Math.trunc(Number(installedVersionCode || 0)));
  const latestVc = Math.max(0, Math.trunc(Number(config?.latest_version_code || 0)));
  const minRequiredVc = Math.max(0, Math.trunc(Number(config?.min_required_version_code || 0)));
  const forceFlag = Number(config?.force_update || 0) === 1;
  const optionalFlag = Number(config?.optional_update ?? 1) === 1;
  const hasDownloadableOrPlayTarget =
    Boolean(config?.active_release_id) ||
    Boolean(config?.apk_url) ||
    Boolean(config?.play_store_url && String(config?.distribution_provider).toUpperCase() === "GOOGLE_PLAY");

  const belowMinimum = minRequiredVc > 0 && currentVc > 0 && currentVc < minRequiredVc;
  const newerExists = latestVc > 0 && currentVc > 0 && currentVc < latestVc && hasDownloadableOrPlayTarget;

  if (belowMinimum || (forceFlag && newerExists)) {
    return {
      updateAvailable: true,
      updateType: "MANDATORY",
      forceUpdate: true,
      optionalUpdate: false,
      belowMinimum,
    };
  }
  if (newerExists && optionalFlag) {
    return {
      updateAvailable: true,
      updateType: "OPTIONAL",
      forceUpdate: false,
      optionalUpdate: true,
      belowMinimum: false,
    };
  }
  return {
    updateAvailable: false,
    updateType: "NONE",
    forceUpdate: false,
    optionalUpdate: false,
    belowMinimum: false,
  };
}

async function assertMinimumAppVersion(request, env, auth = null) {
  if (auth?.isAdmin) return null;
  const rawHeader = request.headers.get("X-App-Version-Code");
  if (!rawHeader) return null;
  const clientVc = Math.trunc(Number(rawHeader));
  if (!Number.isFinite(clientVc) || clientVc <= 0) return null;
  const cfg = await getAppUpdateConfig(env.DB);
  const evalRes = evaluateVersionUpdateRequirement(cfg, clientVc);
  if (evalRes.updateType === "MANDATORY") {
    throw new HttpError(
      426,
      `Your LUDO HERO version (${clientVc}) is outdated. Please update to v${cfg.latest_version_name || cfg.latest_version_code} to continue.`,
      "APP_UPDATE_REQUIRED",
      {
        appUpdate: {
          ...serializeAppUpdateConfig(cfg, request.url, env),
          ...evalRes,
          installedVersionCode: clientVc,
        },
      }
    );
  }
  return cfg;
}

async function computeReleaseReadyChecklist(db, env) {
  const cfg = await getAppUpdateConfig(db);
  const activeRelease = cfg.active_release_id
    ? await db.prepare("SELECT * FROM app_releases WHERE release_id = ?").bind(cfg.active_release_id).first()
    : null;
  const allReleasesRes = await db
    .prepare("SELECT * FROM app_releases ORDER BY version_code DESC, created_at DESC LIMIT 25")
    .all();
  const releases = allReleasesRes.results || [];
  const hasPendingStagedRelease = releases.some(
    (r) =>
      (r.status === "UPLOADED" || r.status === "VALIDATED") &&
      Number(r.version_code || 0) > Number(cfg.latest_version_code || 0)
  );
  const priorReleases = releases.filter((r) => r.release_id !== cfg.active_release_id);
  const maxPriorVc = priorReleases.reduce((mx, r) => Math.max(mx, Number(r.version_code || 0)), 0);

  const bucket = resolveApkBucket(env);
  let r2Exists = false;
  let r2HeadSize = 0;
  if (bucket && activeRelease?.r2_object_key) {
    try {
      const headObj = await bucket.head(activeRelease.r2_object_key);
      if (headObj) {
        r2Exists = true;
        r2HeadSize = Number(headObj.size || activeRelease.apk_file_size || 0);
      }
    } catch {
      r2Exists = false;
    }
  }

  const publishedReleaseExists = Boolean(activeRelease && activeRelease.status === "PUBLISHED");
  const sha256Verified = Boolean(
    activeRelease &&
      /^[a-f0-9]{64}$/i.test(String(activeRelease.apk_sha256 || "")) &&
      Number(activeRelease.apk_file_size || 0) > 0 &&
      activeRelease.validation_status === "PASSED"
  );
  const expectedCert = normalizeCertSha256(cfg.allowed_signing_cert_sha256 || env?.APP_SIGNING_CERT_SHA256 || "");
  const releaseCert = normalizeCertSha256(activeRelease?.signing_cert_sha256 || "");
  const signingCertVerified = Boolean(
    publishedReleaseExists &&
      releaseCert.length === 64 &&
      (!expectedCert || expectedCert === releaseCert)
  );
  const versionCodeGreater = Boolean(
    publishedReleaseExists &&
      Number(activeRelease.version_code || 0) >= 1 &&
      (maxPriorVc === 0 || Number(activeRelease.version_code) > maxPriorVc)
  );
  const releaseNotesPresent = Boolean(
    String(cfg.release_notes || activeRelease?.release_notes || "").trim().length >= 5
  );
  const versionCheckHealthy = Boolean(
    publishedReleaseExists &&
      Number(cfg.latest_version_code || 0) === Number(activeRelease?.version_code || 0) &&
      String(cfg.apk_sha256 || "") === String(activeRelease?.apk_sha256 || "")
  );
  const adminTestInstallVerified = Boolean(activeRelease && Number(activeRelease.install_tested || 0) === 1);
  const forceAndMinValid =
    Number(cfg.min_required_version_code || 1) >= 1 &&
    Number(cfg.min_required_version_code || 1) <= Math.max(1, Number(cfg.latest_version_code || 1));

  const items = [
    {
      key: "publishedReleaseExists",
      label: "New APK uploaded & published",
      passed: publishedReleaseExists,
      detail: publishedReleaseExists ? `v${activeRelease.version_name} (${activeRelease.version_code}) is PUBLISHED` : "No published APK active",
    },
    {
      key: "r2ObjectVerified",
      label: "APK stored & accessible in Cloudflare R2",
      passed: Boolean(publishedReleaseExists && r2Exists && (!r2HeadSize || r2HeadSize === Number(activeRelease.apk_file_size))),
      detail: r2Exists ? `R2 verified (${activeRelease?.r2_object_key})` : (bucket ? "R2 object missing" : "R2 APK_BUCKET not bound"),
    },
    {
      key: "sha256Verified",
      label: "APK SHA-256 & binary validation passed",
      passed: sha256Verified,
      detail: sha256Verified ? `SHA-256 ${String(activeRelease.apk_sha256).slice(0, 12)}...` : "Validation or SHA-256 incomplete",
    },
    {
      key: "signingCertVerified",
      label: "Signing certificate matches production key",
      passed: signingCertVerified,
      detail: signingCertVerified ? `Cert ${releaseCert.slice(0, 12)}... verified` : "Signing certificate mismatch or missing",
    },
    {
      key: "versionCodeGreater",
      label: "Version Code strictly greater than prior release",
      passed: versionCodeGreater,
      detail: activeRelease ? `Active VC=${activeRelease.version_code}, Prior Max=${maxPriorVc}` : "No active version code",
    },
    {
      key: "releaseNotesPresent",
      label: "Release Notes filled in",
      passed: releaseNotesPresent,
      detail: releaseNotesPresent ? "Release notes ready" : "Add at least 5 characters of release notes",
    },
    {
      key: "versionCheckHealthy",
      label: "Version Check config synchronized",
      passed: versionCheckHealthy,
      detail: versionCheckHealthy ? "Active config synced with release" : "Active config mismatch",
    },
    {
      key: "adminTestInstallVerified",
      label: "Admin test download & install verified",
      passed: adminTestInstallVerified,
      detail: adminTestInstallVerified ? "Marked install-tested by Admin" : "Run test download/install and tap 'Mark Install Tested'",
    },
    {
      key: "forceAndMinValid",
      label: "Force / Optional & Min Version rules valid",
      passed: forceAndMinValid,
      detail: `minVC=${cfg.min_required_version_code}, force=${Number(cfg.force_update) === 1 ? "ON" : "OFF"}, optional=${Number(cfg.optional_update) === 1 ? "ON" : "OFF"}`,
    },
  ];

  const allReady = items.every((item) => item.passed);
  return {
    allReady,
    readyCount: items.filter((i) => i.passed).length,
    totalCount: items.length,
    hasPendingStagedRelease,
    items,
  };
}

async function handlePublicVersionCheck(request, env) {
  const ip = request.headers.get("CF-Connecting-IP") || "client";
  enforceAppUpdateRateLimit(`vc_${ip}`, 120, 60_000);
  const url = new URL(request.url);
  const qVersionCode = url.searchParams.get("versionCode") || request.headers.get("X-App-Version-Code") || "0";
  const clientVersionCode = Math.max(0, Math.trunc(Number(qVersionCode) || 0));
  const pkgParam = String(url.searchParams.get("packageName") || "").trim();

  const cfg = await getAppUpdateConfig(env.DB);
  const settings = await getSettings(env.DB);
  const evalRes = evaluateVersionUpdateRequirement(cfg, clientVersionCode);
  const serializedCfg = serializeAppUpdateConfig(cfg, request.url, env);
  if (pkgParam && serializedCfg.packageName && pkgParam !== serializedCfg.packageName) {
    throw new HttpError(400, "Package name mismatch", "PACKAGE_MISMATCH");
  }

  let downloadToken = "";
  if (cfg.active_release_id && evalRes.updateAvailable && env.JWT_SECRET && String(env.JWT_SECRET).length >= 16) {
    try {
      downloadToken = await signJwt(
        { purpose: "apk_download", releaseId: cfg.active_release_id, vc: clientVersionCode },
        env.JWT_SECRET,
        900
      );
    } catch {
      downloadToken = "";
    }
  }

  const now = Date.now();
  return jsonResponse(
    {
      ...serializedCfg,
      ...evalRes,
      installedVersionCode: clientVersionCode,
      downloadToken,
      authorizedDownloadUrl: downloadToken && serializedCfg.apkUrl
        ? (serializedCfg.apkUrl.includes("?") ? `${serializedCfg.apkUrl}&token=${encodeURIComponent(downloadToken)}` : `${serializedCfg.apkUrl}?token=${encodeURIComponent(downloadToken)}`)
        : serializedCfg.apkUrl,
      maintenance: serializeMaintenanceState(settings, now),
      serverTimeMs: now,
    },
    200,
    request,
    env
  );
}

async function handlePublicUpdateConfig(request, env) {
  const cfg = await getAppUpdateConfig(env.DB);
  const settings = await getSettings(env.DB);
  const now = Date.now();
  return jsonResponse(
    {
      config: serializeAppUpdateConfig(cfg, request.url, env),
      maintenance: serializeMaintenanceState(settings, now),
      serverTimeMs: now,
    },
    200,
    request,
    env
  );
}

async function handleRequestDownloadToken(request, env) {
  const auth = await requireAuth(request, env);
  enforceAppUpdateRateLimit(`dltok_${auth.uid}`, 30, 60_000);
  const body = await readJsonBody(request);
  const cfg = await getAppUpdateConfig(env.DB);
  const releaseId = String(body.releaseId || cfg.active_release_id || "").trim();
  if (!releaseId) {
    throw new HttpError(404, "No downloadable release is currently active.", "NO_ACTIVE_RELEASE");
  }
  const release = await env.DB.prepare("SELECT * FROM app_releases WHERE release_id = ?").bind(releaseId).first();
  if (!release || release.status !== "PUBLISHED") {
    throw new HttpError(404, "Release is not published for download.", "RELEASE_NOT_PUBLISHED");
  }
  const token = await signJwt(
    { purpose: "apk_download", releaseId: release.release_id, uid: auth.uid },
    env.JWT_SECRET,
    900
  );
  const baseUrl = resolveHttpsApkUrl(request.url, env, release);
  const separator = baseUrl.includes("?") ? "&" : "?";
  return jsonResponse(
    {
      releaseId: release.release_id,
      downloadToken: token,
      downloadUrl: `${baseUrl}${separator}token=${encodeURIComponent(token)}`,
      apkSha256: release.apk_sha256,
      apkFileSize: Number(release.apk_file_size || 0),
      signingCertSha256: release.signing_cert_sha256 || cfg.allowed_signing_cert_sha256 || "",
    },
    200,
    request,
    env
  );
}

async function handleDownloadReleaseApk(request, env, releaseId) {
  const ip = request.headers.get("CF-Connecting-IP") || "client";
  enforceAppUpdateRateLimit(`dl_${ip}_${releaseId}`, 40, 60_000);
  await ensureAppUpdateSchema(env.DB);

  const url = new URL(request.url);
  const queryToken = String(url.searchParams.get("token") || "").trim();
  const authHeader = String(request.headers.get("Authorization") || "");
  let callerUid = "";
  let isAdminDownload = false;

  if (queryToken && env.JWT_SECRET && String(env.JWT_SECRET).length >= 16) {
    const claims = await verifyJwt(queryToken, env.JWT_SECRET);
    if (claims.purpose !== "apk_download" || (claims.releaseId && claims.releaseId !== releaseId)) {
      throw new HttpError(403, "Invalid download authorization token.", "INVALID_DOWNLOAD_TOKEN");
    }
    callerUid = String(claims.uid || "");
  } else if (authHeader.startsWith("Bearer ")) {
    const auth = await requireAuth(request, env);
    callerUid = auth.uid;
    isAdminDownload = auth.isAdmin;
  }

  const release = await env.DB.prepare("SELECT * FROM app_releases WHERE release_id = ?").bind(releaseId).first();
  if (!release) {
    throw new HttpError(404, "Requested APK release was not found.", "RELEASE_NOT_FOUND");
  }
  if (release.status !== "PUBLISHED" && !isAdminDownload) {
    throw new HttpError(403, "This APK release is not currently published.", "RELEASE_UNPUBLISHED");
  }

  const bucket = resolveApkBucket(env);
  if (!bucket) {
    throw new HttpError(503, "Cloudflare R2 APK_BUCKET binding is not configured.", "R2_NOT_BOUND");
  }
  const object = await bucket.get(release.r2_object_key);
  if (!object) {
    throw new HttpError(404, "APK binary missing from Cloudflare R2 storage.", "R2_OBJECT_MISSING");
  }

  const now = Date.now();
  await env.DB.prepare(
    "UPDATE app_releases SET download_count = download_count + 1, updated_at = ? WHERE release_id = ?"
  )
    .bind(now, release.release_id)
    .run();

  if (callerUid) {
    await env.DB.prepare(
      `INSERT INTO app_update_events (id, release_id, user_id, to_version_code, event_type, details, created_at)
       VALUES (?, ?, ?, ?, 'DOWNLOAD_AUTHORIZED', ?, ?)`
    )
      .bind(randomId("updev"), release.release_id, callerUid, Number(release.version_code || 0), release.r2_object_key, now)
      .run();
  }

  const fileName = `ludo-hero-v${release.version_name}-vc${release.version_code}.apk`.replace(/[^a-zA-Z0-9._-]/g, "_");
  const cors = getCorsHeaders(request, env);
  return new Response(object.body, {
    status: 200,
    headers: {
      "Content-Type": "application/vnd.android.package-archive",
      "Content-Disposition": `attachment; filename="${fileName}"`,
      "Content-Length": String(object.size ?? release.apk_file_size),
      "X-Apk-Sha256": String(release.apk_sha256 || ""),
      "X-Apk-Version-Code": String(release.version_code || 0),
      "Cache-Control": "public, max-age=300",
      ...cors,
    },
  });
}

async function handleAppUpdateTelemetry(request, env) {
  await ensureAppUpdateSchema(env.DB);
  let callerUid = "";
  const authHeader = String(request.headers.get("Authorization") || "");
  if (authHeader.startsWith("Bearer ")) {
    try {
      const auth = await requireAuth(request, env);
      callerUid = auth.uid;
    } catch {
      callerUid = "";
    }
  }
  const body = await readJsonBody(request);
  const eventType = String(body.eventType || "").trim().toUpperCase().slice(0, 48);
  const allowedEvents = new Set([
    "DOWNLOAD_STARTED",
    "DOWNLOAD_COMPLETED",
    "DOWNLOAD_FAILED",
    "SHA256_MISMATCH",
    "CERT_MISMATCH",
    "INSTALL_STARTED",
    "INSTALL_SUCCESS",
    "INSTALL_CANCELLED",
    "INSTALL_FAILED",
  ]);
  if (!allowedEvents.has(eventType)) {
    throw new HttpError(400, "Invalid update telemetry eventType");
  }
  const releaseId = String(body.releaseId || "").trim().slice(0, 80);
  const fromVc = Math.max(0, Math.trunc(Number(body.fromVersionCode || 0)));
  const toVc = Math.max(0, Math.trunc(Number(body.toVersionCode || 0)));
  const details = String(body.details || "").trim().slice(0, 300);
  const now = Date.now();

  await env.DB.prepare(
    `INSERT INTO app_update_events (id, release_id, user_id, from_version_code, to_version_code, event_type, details, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(randomId("updev"), releaseId, callerUid, fromVc, toVc, eventType, details, now)
    .run();

  if (releaseId) {
    if (eventType === "INSTALL_STARTED") {
      await env.DB.prepare("UPDATE app_releases SET install_started_count = install_started_count + 1, updated_at = ? WHERE release_id = ?")
        .bind(now, releaseId)
        .run();
    } else if (eventType === "INSTALL_SUCCESS") {
      await env.DB.prepare("UPDATE app_releases SET install_completed_count = install_completed_count + 1, updated_at = ? WHERE release_id = ?")
        .bind(now, releaseId)
        .run();
    } else if (eventType === "INSTALL_FAILED" || eventType === "SHA256_MISMATCH" || eventType === "CERT_MISMATCH" || eventType === "DOWNLOAD_FAILED") {
      await env.DB.prepare("UPDATE app_releases SET install_failed_count = install_failed_count + 1, updated_at = ? WHERE release_id = ?")
        .bind(now, releaseId)
        .run();
    }
  }

  return jsonResponse({ recorded: true, eventType }, 200, request, env);
}

async function handleAdminGetAppUpdatesState(request, env) {
  await requireAdmin(request, env);
  const cfg = await getAppUpdateConfig(env.DB);
  const settings = await getSettings(env.DB);
  const releasesRes = await env.DB.prepare(
    "SELECT * FROM app_releases ORDER BY version_code DESC, created_at DESC LIMIT 40"
  ).all();
  const releases = (releasesRes.results || []).map((r) => serializeAppRelease(r, request.url, env));
  const statsRow = await env.DB.prepare(
    `SELECT
       COALESCE(SUM(download_count), 0) AS totalDownloads,
       COALESCE(SUM(install_started_count), 0) AS totalInstallStarted,
       COALESCE(SUM(install_completed_count), 0) AS totalInstallCompleted,
       COALESCE(SUM(install_failed_count), 0) AS totalInstallFailed
     FROM app_releases`
  ).first();
  const activeUsersRow = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM users").first();
  const logsRes = await env.DB.prepare(
    `SELECT * FROM admin_logs
     WHERE action LIKE '%APP_%' OR action LIKE '%RELEASE%' OR action LIKE '%MAINTENANCE%'
     ORDER BY created_at DESC LIMIT 40`
  ).all();
  const checklist = await computeReleaseReadyChecklist(env.DB, env);
  const now = Date.now();

  return jsonResponse(
    {
      config: serializeAppUpdateConfig(cfg, request.url, env),
      releases,
      checklist,
      maintenance: serializeMaintenanceState(settings, now),
      statistics: {
        totalDownloads: Number(statsRow?.totalDownloads || 0),
        totalInstallStarted: Number(statsRow?.totalInstallStarted || 0),
        totalInstallCompleted: Number(statsRow?.totalInstallCompleted || 0),
        totalInstallFailed: Number(statsRow?.totalInstallFailed || 0),
        totalRegisteredPlayers: Number(activeUsersRow?.cnt || 0),
      },
      auditLogs: logsRes.results || [],
      r2Configured: Boolean(resolveApkBucket(env)),
      serverTimeMs: now,
    },
    200,
    request,
    env
  );
}

async function handleAdminUploadApk(request, env) {
  const adminAuth = await requireAdmin(request, env);
  await ensureAppUpdateSchema(env.DB);
  const bucket = resolveApkBucket(env);
  if (!bucket) {
    throw new HttpError(503, "Cloudflare R2 APK_BUCKET binding is not configured on this Worker.", "R2_NOT_BOUND");
  }

  const contentType = String(request.headers.get("Content-Type") || "").toLowerCase();
  let versionName = "";
  let versionCode = 0;
  let minRequiredVersionCode = 1;
  let packageName = "";
  let signingCertSha256 = "";
  let releaseNotes = "";
  let apkBytes = null;
  let originalFileName = "ludo-hero-release.apk";

  if (contentType.includes("multipart/form-data")) {
    const form = await request.formData();
    const fileField = form.get("apk");
    if (!fileField || typeof fileField.arrayBuffer !== "function") {
      throw new HttpError(400, "APK file field ('apk') is required.", "MISSING_APK_FILE");
    }
    const buf = await fileField.arrayBuffer();
    apkBytes = new Uint8Array(buf);
    originalFileName = String(fileField.name || "ludo-hero-release.apk").slice(0, 120);
    versionName = String(form.get("versionName") || "").trim();
    versionCode = Math.trunc(Number(form.get("versionCode") || 0));
    minRequiredVersionCode = Math.max(1, Math.trunc(Number(form.get("minRequiredVersionCode") || 1)));
    packageName = String(form.get("packageName") || "").trim();
    signingCertSha256 = normalizeCertSha256(form.get("signingCertSha256") || "");
    releaseNotes = String(form.get("releaseNotes") || "").trim().slice(0, 2000);
  } else {
    const body = await readJsonBody(request, 25 * 1024 * 1024);
    const b64 = String(body.apkBase64 || "").trim();
    if (!b64) {
      throw new HttpError(400, "Multipart 'apk' file or JSON 'apkBase64' is required.", "MISSING_APK_FILE");
    }
    const bin = atob(b64);
    apkBytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) apkBytes[i] = bin.charCodeAt(i);
    versionName = String(body.versionName || "").trim();
    versionCode = Math.trunc(Number(body.versionCode || 0));
    minRequiredVersionCode = Math.max(1, Math.trunc(Number(body.minRequiredVersionCode || 1)));
    packageName = String(body.packageName || "").trim();
    signingCertSha256 = normalizeCertSha256(body.signingCertSha256 || "");
    releaseNotes = String(body.releaseNotes || "").trim().slice(0, 2000);
  }

  if (!versionName || !Number.isInteger(versionCode) || versionCode < 1) {
    throw new HttpError(400, "Valid versionName and versionCode (>= 1) are required.", "INVALID_VERSION_METADATA");
  }

  const cfg = await getAppUpdateConfig(env.DB);
  const expectedPkg = String(cfg.package_name || env.APP_PACKAGE_NAME || DEFAULT_APP_PACKAGE_NAME).trim();
  const resolvedPkg = packageName || expectedPkg;

  const zipInspection = inspectZipApkBytes(apkBytes);
  const validationErrors = [...zipInspection.errors];
  if (resolvedPkg !== expectedPkg) {
    validationErrors.push(`Package name mismatch: expected ${expectedPkg}, got ${resolvedPkg}.`);
  }
  const pinnedCert = normalizeCertSha256(cfg.allowed_signing_cert_sha256 || env.APP_SIGNING_CERT_SHA256 || "");
  if (pinnedCert && signingCertSha256 && pinnedCert !== signingCertSha256) {
    validationErrors.push(`Signing certificate mismatch: uploaded APK will fail Android in-place upgrade.`);
  }
  if (minRequiredVersionCode > versionCode) {
    validationErrors.push(`Min Required Version Code (${minRequiredVersionCode}) cannot exceed uploaded Version Code (${versionCode}).`);
  }

  const computedSha256 = await sha256HexBytes(apkBytes);
  const fileSize = apkBytes.byteLength;
  const safeVersionSlug = versionName.replace(/[^a-zA-Z0-9._-]/g, "_");
  const releaseId = randomId(`rel_vc${versionCode}`);
  const r2Key = `releases/ludo-hero-v${safeVersionSlug}-vc${versionCode}-${releaseId.slice(-6)}.apk`;

  if (validationErrors.length > 0) {
    const nowErr = Date.now();
    await writeAdminAuditLog(
      env.DB,
      adminAuth,
      "APP_APK_UPLOAD_REJECTED",
      releaseId,
      `${versionName} (${versionCode})`,
      validationErrors.join(" | ")
    );
    return jsonResponse(
      {
        uploaded: false,
        validationStatus: "FAILED",
        errors: validationErrors,
        inspection: zipInspection,
        apkSha256: computedSha256,
        apkFileSize: fileSize,
      },
      400,
      request,
      env
    );
  }

  // Upload binary to Cloudflare R2 & verify via head()
  await bucket.put(r2Key, apkBytes, {
    httpMetadata: { contentType: "application/vnd.android.package-archive" },
    customMetadata: {
      releaseId,
      packageName: resolvedPkg,
      versionName,
      versionCode: String(versionCode),
      sha256: computedSha256,
      signingCertSha256,
      uploadedBy: adminAuth.email,
    },
  });

  const headCheck = await bucket.head(r2Key);
  if (!headCheck) {
    throw new HttpError(500, "R2 upload verification failed: uploaded object not readable via head().", "R2_VERIFY_FAILED");
  }

  const now = Date.now();
  const resolvedUrl = resolveHttpsApkUrl(request.url, env, { release_id: releaseId, r2_object_key: r2Key });
  await env.DB.prepare(
    `INSERT INTO app_releases (
      release_id, package_name, version_name, version_code, min_required_version_code,
      r2_object_key, apk_url, apk_sha256, apk_file_size, signing_cert_sha256, release_notes,
      validation_status, validation_errors_json, validation_details_json, status,
      force_update, optional_update, install_tested, uploaded_by_uid, uploaded_by_email,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PASSED', '[]', ?, 'VALIDATED', 0, 1, 0, ?, ?, ?, ?)`
  )
    .bind(
      releaseId,
      resolvedPkg,
      versionName,
      versionCode,
      minRequiredVersionCode,
      r2Key,
      resolvedUrl,
      computedSha256,
      fileSize,
      signingCertSha256,
      releaseNotes,
      JSON.stringify({ ...zipInspection, originalFileName }),
      adminAuth.uid,
      adminAuth.email,
      now,
      now
    )
    .run();

  await writeAdminAuditLog(
    env.DB,
    adminAuth,
    "APP_APK_UPLOADED",
    releaseId,
    `v${versionName} (${versionCode})`,
    `key=${r2Key}, size=${fileSize}, sha256=${computedSha256.slice(0, 16)}...`
  );

  const row = await env.DB.prepare("SELECT * FROM app_releases WHERE release_id = ?").bind(releaseId).first();
  const checklist = await computeReleaseReadyChecklist(env.DB, env);
  return jsonResponse(
    {
      uploaded: true,
      release: serializeAppRelease(row, request.url, env),
      checklist,
    },
    201,
    request,
    env
  );
}

async function handleAdminPublishRelease(request, env, ctx = null) {
  const adminAuth = await requireAdmin(request, env);
  await ensureAppUpdateSchema(env.DB);
  const body = await readJsonBody(request);
  const releaseId = String(body.releaseId || "").trim();
  if (!releaseId) throw new HttpError(400, "releaseId is required");

  const release = await env.DB.prepare("SELECT * FROM app_releases WHERE release_id = ?").bind(releaseId).first();
  if (!release) throw new HttpError(404, "Release not found");
  if (release.validation_status !== "PASSED") {
    throw new HttpError(400, "Cannot publish an APK release that has not passed validation.", "APK_VALIDATION_FAILED");
  }

  const bucket = resolveApkBucket(env);
  if (bucket) {
    const headObj = await bucket.head(release.r2_object_key);
    if (!headObj) {
      throw new HttpError(409, "Cannot publish: R2 object is missing.", "R2_OBJECT_MISSING");
    }
  }

  const cfg = await getAppUpdateConfig(env.DB);
  const forceUpdate = body.forceUpdate !== undefined ? (body.forceUpdate ? 1 : 0) : Number(cfg.force_update || 0);
  const optionalUpdate = body.optionalUpdate !== undefined ? (body.optionalUpdate ? 1 : 0) : 1;
  const minRequiredVc = clamp(
    body.minRequiredVersionCode ?? release.min_required_version_code ?? cfg.min_required_version_code ?? 1,
    1,
    Number(release.version_code)
  );
  const releaseNotes = body.releaseNotes !== undefined
    ? String(body.releaseNotes || "").trim().slice(0, 2000)
    : String(release.release_notes || "").trim();
  const provider = String(body.distributionProvider || cfg.distribution_provider || "CLOUDFLARE_R2").toUpperCase() === "GOOGLE_PLAY"
    ? "GOOGLE_PLAY"
    : "CLOUDFLARE_R2";
  const playStoreUrl = body.playStoreUrl !== undefined ? String(body.playStoreUrl || "").trim() : String(cfg.play_store_url || "");
  const pinnedCert = normalizeCertSha256(cfg.allowed_signing_cert_sha256 || release.signing_cert_sha256 || "");
  const resolvedUrl = resolveHttpsApkUrl(request.url, env, release);
  const wasAlreadyPublished = String(release.status || "").toUpperCase() === "PUBLISHED";
  const now = Date.now();

  await env.DB.batch([
    env.DB.prepare(
      `UPDATE app_releases SET status = 'ROLLED_BACK', updated_at = ?
       WHERE status = 'PUBLISHED' AND release_id != ?`
    ).bind(now, releaseId),
    env.DB.prepare(
      `UPDATE app_releases SET
         status = 'PUBLISHED',
         min_required_version_code = ?,
         release_notes = ?,
         force_update = ?,
         optional_update = ?,
         apk_url = ?,
         published_by_uid = ?,
         published_at = ?,
         updated_at = ?
       WHERE release_id = ?`
    ).bind(minRequiredVc, releaseNotes, forceUpdate, optionalUpdate, resolvedUrl, adminAuth.uid, now, now, releaseId),
    env.DB.prepare(
      `UPDATE app_update_config SET
         distribution_provider = ?,
         package_name = ?,
         allowed_signing_cert_sha256 = ?,
         active_release_id = ?,
         latest_version_name = ?,
         latest_version_code = ?,
         min_required_version_code = ?,
         force_update = ?,
         optional_update = ?,
         release_notes = ?,
         apk_url = ?,
         r2_object_key = ?,
         apk_sha256 = ?,
         apk_file_size = ?,
         play_store_url = ?,
         updated_by_uid = ?,
         updated_by_email = ?,
         updated_at = ?
       WHERE config_id = 'appUpdate'`
    ).bind(
      provider,
      release.package_name,
      pinnedCert,
      release.release_id,
      release.version_name,
      Number(release.version_code),
      minRequiredVc,
      forceUpdate,
      optionalUpdate,
      releaseNotes,
      resolvedUrl,
      release.r2_object_key,
      release.apk_sha256,
      Number(release.apk_file_size),
      playStoreUrl,
      adminAuth.uid,
      adminAuth.email,
      now
    ),
  ]);

  let notificationResult = null;
  if (!wasAlreadyPublished) {
    notificationResult = await triggerSystemBroadcastCampaign(env, ctx, {
      campaignId: `auto_release_${release.release_id}`,
      campaignName: `Auto: APK Release v${release.version_name} (${release.version_code})`,
      adminUid: adminAuth.uid,
      excludeOptedOut: false,
      ...SYSTEM_APP_UPDATE_NOTIFICATION,
    });
  }

  const notifSummary = notificationResult
    ? (notificationResult.triggered ? notificationResult.status : notificationResult.duplicate ? "dup" : "err")
    : "none";

  await writeAdminAuditLog(
    env.DB,
    adminAuth,
    "APP_RELEASE_PUBLISHED",
    release.release_id,
    `v${release.version_name} (${release.version_code})`,
    `force=${forceUpdate}, optional=${optionalUpdate}, minVC=${minRequiredVc}, provider=${provider}, notif=${notifSummary}`
  );

  const updatedCfg = await getAppUpdateConfig(env.DB);
  const updatedRelease = await env.DB.prepare("SELECT * FROM app_releases WHERE release_id = ?").bind(releaseId).first();
  const checklist = await computeReleaseReadyChecklist(env.DB, env);
  return jsonResponse(
    {
      published: true,
      config: serializeAppUpdateConfig(updatedCfg, request.url, env),
      release: serializeAppRelease(updatedRelease, request.url, env),
      checklist,
      notificationResult,
    },
    200,
    request,
    env
  );
}

async function handleAdminUpdateAppConfig(request, env) {
  const adminAuth = await requireAdmin(request, env);
  const cfg = await getAppUpdateConfig(env.DB);
  const body = await readJsonBody(request);
  const now = Date.now();

  const latestVc = body.latestVersionCode !== undefined
    ? Math.max(0, Math.trunc(Number(body.latestVersionCode || 0)))
    : Number(cfg.latest_version_code || 0);
  const latestName = body.latestVersionName !== undefined
    ? String(body.latestVersionName || "").trim().slice(0, 40)
    : String(cfg.latest_version_name || "");
  const minVc = body.minRequiredVersionCode !== undefined
    ? clamp(body.minRequiredVersionCode, 1, Math.max(1, latestVc || 999999))
    : Number(cfg.min_required_version_code || 1);
  const forceUpdate = body.forceUpdate !== undefined ? (body.forceUpdate ? 1 : 0) : Number(cfg.force_update || 0);
  const optionalUpdate = body.optionalUpdate !== undefined ? (body.optionalUpdate ? 1 : 0) : Number(cfg.optional_update ?? 1);
  const releaseNotes = body.releaseNotes !== undefined
    ? String(body.releaseNotes || "").trim().slice(0, 2000)
    : String(cfg.release_notes || "");
  const provider = body.distributionProvider !== undefined
    ? (String(body.distributionProvider).toUpperCase() === "GOOGLE_PLAY" ? "GOOGLE_PLAY" : "CLOUDFLARE_R2")
    : String(cfg.distribution_provider || "CLOUDFLARE_R2");
  const playStoreUrl = body.playStoreUrl !== undefined
    ? String(body.playStoreUrl || "").trim().slice(0, 300)
    : String(cfg.play_store_url || "");
  const allowedCert = body.allowedSigningCertSha256 !== undefined
    ? normalizeCertSha256(body.allowedSigningCertSha256)
    : String(cfg.allowed_signing_cert_sha256 || "");

  await env.DB.prepare(
    `UPDATE app_update_config SET
       distribution_provider = ?,
       allowed_signing_cert_sha256 = ?,
       latest_version_name = ?,
       latest_version_code = ?,
       min_required_version_code = ?,
       force_update = ?,
       optional_update = ?,
       release_notes = ?,
       play_store_url = ?,
       updated_by_uid = ?,
       updated_by_email = ?,
       updated_at = ?
     WHERE config_id = 'appUpdate'`
  )
    .bind(
      provider,
      allowedCert,
      latestName,
      latestVc,
      minVc,
      forceUpdate,
      optionalUpdate,
      releaseNotes,
      playStoreUrl,
      adminAuth.uid,
      adminAuth.email,
      now
    )
    .run();

  if (cfg.active_release_id) {
    await env.DB.prepare(
      `UPDATE app_releases SET min_required_version_code = ?, force_update = ?, optional_update = ?, release_notes = ?, updated_at = ?
       WHERE release_id = ?`
    )
      .bind(minVc, forceUpdate, optionalUpdate, releaseNotes, now, cfg.active_release_id)
      .run();
  }

  await writeAdminAuditLog(
    env.DB,
    adminAuth,
    "APP_UPDATE_CONFIG_CHANGED",
    "appUpdate",
    `v${latestName} (${latestVc})`,
    `force=${forceUpdate}, optional=${optionalUpdate}, minVC=${minVc}, provider=${provider}`
  );

  const updatedCfg = await getAppUpdateConfig(env.DB);
  const checklist = await computeReleaseReadyChecklist(env.DB, env);
  return jsonResponse(
    {
      updated: true,
      config: serializeAppUpdateConfig(updatedCfg, request.url, env),
      checklist,
    },
    200,
    request,
    env
  );
}

async function handleAdminUnpublishRelease(request, env) {
  const adminAuth = await requireAdmin(request, env);
  const cfg = await getAppUpdateConfig(env.DB);
  const body = await readJsonBody(request);
  const releaseId = String(body.releaseId || cfg.active_release_id || "").trim();
  const now = Date.now();

  if (releaseId) {
    await env.DB.prepare(
      "UPDATE app_releases SET status = 'UNPUBLISHED', updated_at = ? WHERE release_id = ?"
    )
      .bind(now, releaseId)
      .run();
  }
  if (!releaseId || releaseId === cfg.active_release_id) {
    await env.DB.prepare(
      `UPDATE app_update_config SET
         active_release_id = '',
         apk_url = '',
         r2_object_key = '',
         apk_sha256 = '',
         apk_file_size = 0,
         updated_by_uid = ?,
         updated_by_email = ?,
         updated_at = ?
       WHERE config_id = 'appUpdate'`
    )
      .bind(adminAuth.uid, adminAuth.email, now)
      .run();
  }

  await writeAdminAuditLog(
    env.DB,
    adminAuth,
    "APP_RELEASE_UNPUBLISHED",
    releaseId || "appUpdate",
    `v${cfg.latest_version_name} (${cfg.latest_version_code})`,
    "Unpublished active update release without deleting historical R2 artifact"
  );

  const updatedCfg = await getAppUpdateConfig(env.DB);
  return jsonResponse({ unpublished: true, config: serializeAppUpdateConfig(updatedCfg, request.url, env) }, 200, request, env);
}

async function handleAdminRollbackRelease(request, env) {
  const adminAuth = await requireAdmin(request, env);
  const body = await readJsonBody(request);
  const targetReleaseId = String(body.releaseId || "").trim();
  if (!targetReleaseId) throw new HttpError(400, "Target releaseId is required for rollback");

  const target = await env.DB.prepare("SELECT * FROM app_releases WHERE release_id = ?").bind(targetReleaseId).first();
  if (!target) throw new HttpError(404, "Target release not found");
  if (target.validation_status !== "PASSED") {
    throw new HttpError(400, "Target rollback release did not pass validation");
  }

  const cfg = await getAppUpdateConfig(env.DB);
  const minRequiredVc = clamp(
    body.minRequiredVersionCode ?? Math.min(Number(cfg.min_required_version_code || 1), Number(target.version_code)),
    1,
    Number(target.version_code)
  );
  const forceUpdate = body.forceUpdate !== undefined ? (body.forceUpdate ? 1 : 0) : Number(target.force_update || 0);
  const optionalUpdate = body.optionalUpdate !== undefined ? (body.optionalUpdate ? 1 : 0) : Number(target.optional_update ?? 1);
  const resolvedUrl = resolveHttpsApkUrl(request.url, env, target);
  const now = Date.now();

  await env.DB.batch([
    env.DB.prepare(
      "UPDATE app_releases SET status = 'ROLLED_BACK', updated_at = ? WHERE status = 'PUBLISHED' AND release_id != ?"
    ).bind(now, targetReleaseId),
    env.DB.prepare(
      "UPDATE app_releases SET status = 'PUBLISHED', force_update = ?, optional_update = ?, min_required_version_code = ?, updated_at = ? WHERE release_id = ?"
    ).bind(forceUpdate, optionalUpdate, minRequiredVc, now, targetReleaseId),
    env.DB.prepare(
      `UPDATE app_update_config SET
         active_release_id = ?,
         latest_version_name = ?,
         latest_version_code = ?,
         min_required_version_code = ?,
         force_update = ?,
         optional_update = ?,
         release_notes = ?,
         apk_url = ?,
         r2_object_key = ?,
         apk_sha256 = ?,
         apk_file_size = ?,
         updated_by_uid = ?,
         updated_by_email = ?,
         updated_at = ?
       WHERE config_id = 'appUpdate'`
    ).bind(
      target.release_id,
      target.version_name,
      Number(target.version_code),
      minRequiredVc,
      forceUpdate,
      optionalUpdate,
      target.release_notes || "",
      resolvedUrl,
      target.r2_object_key,
      target.apk_sha256,
      Number(target.apk_file_size),
      adminAuth.uid,
      adminAuth.email,
      now
    ),
  ]);

  await writeAdminAuditLog(
    env.DB,
    adminAuth,
    "APP_RELEASE_ROLLBACK",
    target.release_id,
    `v${target.version_name} (${target.version_code})`,
    `Rolled back from active=${cfg.active_release_id} to ${target.release_id}`
  );

  const updatedCfg = await getAppUpdateConfig(env.DB);
  const checklist = await computeReleaseReadyChecklist(env.DB, env);
  return jsonResponse(
    {
      rolledBack: true,
      config: serializeAppUpdateConfig(updatedCfg, request.url, env),
      checklist,
    },
    200,
    request,
    env
  );
}

async function handleAdminMarkReleaseTested(request, env) {
  const adminAuth = await requireAdmin(request, env);
  const body = await readJsonBody(request);
  const cfg = await getAppUpdateConfig(env.DB);
  const releaseId = String(body.releaseId || cfg.active_release_id || "").trim();
  if (!releaseId) throw new HttpError(404, "No releaseId provided or active");
  const tested = body.tested !== false ? 1 : 0;
  const now = Date.now();
  await env.DB.prepare("UPDATE app_releases SET install_tested = ?, updated_at = ? WHERE release_id = ?")
    .bind(tested, now, releaseId)
    .run();
  await writeAdminAuditLog(
    env.DB,
    adminAuth,
    "APP_RELEASE_MARK_TESTED",
    releaseId,
    tested === 1 ? "TESTED" : "UNVERIFIED",
    `Admin marked release install_tested=${tested}`
  );
  const checklist = await computeReleaseReadyChecklist(env.DB, env);
  return jsonResponse({ releaseId, installTested: tested === 1, checklist }, 200, request, env);
}

async function handleAdminReleaseReady(request, env) {
  await requireAdmin(request, env);
  const checklist = await computeReleaseReadyChecklist(env.DB, env);
  return jsonResponse({ checklist }, 200, request, env);
}

async function routeRequest(request, env, ctx = null) {
  if (String(request.method || "").toUpperCase() === "OPTIONS") {
    const originHeader = request.headers.get("Origin");
    const cors = getCorsHeaders(request, env, true);
    if (originHeader && Object.keys(cors).length === 0) {
      return jsonResponse(
        { error: "CORS origin not allowed", code: "CORS_ORIGIN_NOT_ALLOWED" },
        403,
        request,
        env
      );
    }
    return new Response(null, {
      status: 204,
      headers: {
        Allow: CORS_ALLOWED_METHODS,
        ...cors,
      },
    });
  }

  // Normalize duplicate slashes and trailing slashes for reliable routing
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+/g, "/").replace(/\/+$/, "") || "/";
  const method = request.method.toUpperCase();

  // Root & Health routes (always valid JSON)
  if ((method === "GET" || method === "HEAD") && (path === "/api/health" || path === "/health")) {
    return handleHealth(request, env);
  }
  if (method === "GET" && path === "/") {
    return jsonResponse(
      {
        ok: true,
        service: "ludo-crown-backend",
        version: "1.1.0",
        health: "/api/health",
        endpoints: [
          "/api/health",
          "/api/auth/google",
          "/api/auth/firebase",
          "/api/auth/session",
          "/api/me",
          "/api/me/wallet",
          "/api/rewards/daily",
          "/api/rewards/spin",
          "/api/rewards/event",
          "/api/rewards/ad",
          "/api/shop/iap/fulfill",
          "/api/matches/outcome",
          "/api/admin/users",
        ],
      },
      200,
      request,
      env
    );
  }

  // Attach resolved D1 handle to `env.DB` for downstream handlers if named differently in dashboard
  const resolved = resolveDatabaseBinding(env);
  const runtimeEnv = resolved.db && env.DB !== resolved.db ? { ...env, DB: resolved.db } : env;

  if (method === "GET" && path === "/api/admob/ssv") {
    requireDatabase(runtimeEnv);
    return handleAdMobSsvCallback(request, runtimeEnv);
  }

  // Authentication
  if (method === "POST" && path === "/api/auth/google") return handleGoogleAuth(request, runtimeEnv);
  if (method === "POST" && path === "/api/auth/firebase") return handleFirebaseAuth(request, runtimeEnv);
  if (method === "GET" && path === "/api/auth/session") return handleGetSession(request, runtimeEnv);

  // Player Profile & Wallet
  if (method === "GET" && path === "/api/me") return handleGetSession(request, runtimeEnv);
  if (method === "PATCH" && path === "/api/me/profile") return handleUpdateProfile(request, runtimeEnv);
  if (method === "POST" && path === "/api/me/presence") return handlePresence(request, runtimeEnv);
  if (method === "POST" && path === "/api/me/ban-restore") return handleSelfBanAutoRestore(request, runtimeEnv);
  if (method === "GET" && path === "/api/me/wallet") return handleGetWalletAndHistory(request, runtimeEnv);

  // Economy Rewards & IAP
  if (method === "POST" && path === "/api/rewards/daily") return handleClaimDailyReward(request, runtimeEnv);
  if (method === "POST" && path === "/api/rewards/spin") return handleClaimSpinReward(request, runtimeEnv);
  if (method === "POST" && path === "/api/rewards/event") return handleClaimEventReward(request, runtimeEnv);
  if (method === "POST" && path === "/api/rewards/ad") return handleClaimAdReward(request, runtimeEnv);
  if (method === "POST" && path === "/api/shop/iap/fulfill") return handleIapFulfill(request, runtimeEnv);

  // Complete Cloud Save System
  if (method === "GET" && path === "/api/cloud-save") return handleGetCloudSave(request, runtimeEnv);
  if (method === "PUT" && path === "/api/cloud-save/settings") return handleUpdateCloudSettings(request, runtimeEnv);
  if (method === "PUT" && path === "/api/cloud-save/selection") return handleUpdateCloudSelection(request, runtimeEnv);
  if (method === "PUT" && path === "/api/cloud-save/progress") return handleUpdateCloudProgress(request, runtimeEnv);

  // 3D Dice, Avatars & Boards Store
  if (method === "GET" && path === "/api/dice/catalog") return handleGetDiceCatalog(request, runtimeEnv);
  if (method === "POST" && path === "/api/dice/purchase") return handlePurchaseDice(request, runtimeEnv);
  if (method === "POST" && path === "/api/dice/equip") return handleEquipDice(request, runtimeEnv, false);
  if (method === "POST" && path === "/api/dice/unequip") return handleEquipDice(request, runtimeEnv, true);
  if (method === "POST" && path === "/api/avatars/unlock") return handleUnlockAvatar(request, runtimeEnv);
  if (method === "POST" && path === "/api/boards/unlock") return handleUnlockBoard(request, runtimeEnv);

  // Leaderboard, Config, Maintenance Status, Reports, Tournaments
  if (method === "GET" && path === "/api/maintenance/status") {
    return handleGetMaintenanceStatus(request, runtimeEnv);
  }
  if (method === "GET" && path === "/api/leaderboard") return handleGetLeaderboard(request, runtimeEnv);
  if (method === "GET" && (path === "/api/config/settings" || path === "/api/settings")) {
    return handleGetGameSettings(request, runtimeEnv);
  }
  if (method === "POST" && path === "/api/reports") return handleCreateReport(request, runtimeEnv);
  if (method === "GET" && path === "/api/tournaments") return handleListTournaments(request, runtimeEnv);

  let m;
  if ((m = path.match(/^\/api\/tournaments\/([^/]+)\/(join|leave)$/)) && method === "POST") {
    return handleJoinTournament(request, runtimeEnv, m[1], m[2] === "join");
  }

  // Entry Fee Tiers (Level-Based Unlock System)
  if (method === "GET" && path === "/api/entry-fee-tiers") return handleGetEntryFeeTiers(request, runtimeEnv);

  // Online Rooms & Matches
  if (method === "GET" && path === "/api/rooms/waiting") return handleListRooms(request, runtimeEnv, "waiting");
  if (method === "GET" && path === "/api/rooms/mine") return handleListRooms(request, runtimeEnv, "mine");
  if (method === "POST" && path === "/api/rooms") return handleCreateRoom(request, runtimeEnv);
  if (method === "POST" && path === "/api/rooms/join") return handleJoinRoom(request, runtimeEnv);
  if ((m = path.match(/^\/api\/rooms\/([^/]+)$/)) && method === "GET") return handleGetRoom(request, runtimeEnv, m[1]);
  if ((m = path.match(/^\/api\/rooms\/([^/]+)\/(start|roll|move|timeout|finish)$/)) && method === "POST") {
    return handleRoomStateUpdate(request, runtimeEnv, m[1], m[2]);
  }
  if ((m = path.match(/^\/api\/rooms\/([^/]+)\/maintenance-interrupt$/)) && method === "POST") {
    return handleMaintenanceInterruptRoom(request, runtimeEnv, m[1]);
  }
  if ((m = path.match(/^\/api\/rooms\/([^/]+)\/leave$/)) && method === "POST") {
    return handleLeaveRoom(request, runtimeEnv, m[1]);
  }
  if (method === "POST" && path === "/api/matches/outcome") return handleRecordMatchOutcome(request, runtimeEnv);

  // Inbox, Preferences, FCM Tokens
  if (method === "GET" && path === "/api/inbox") return handleGetInbox(request, runtimeEnv);
  if (method === "GET" && path === "/api/inbox/unread-count") return handleGetUnreadCount(request, runtimeEnv);
  if (method === "POST" && path === "/api/inbox/read-all") return handleInboxAction(request, runtimeEnv, "", "read_all");
  if (method === "DELETE" && path === "/api/inbox") return handleInboxAction(request, runtimeEnv, "", "clear_all");
  if ((m = path.match(/^\/api\/inbox\/([^/]+)\/(read|cta|delivered)$/)) && method === "POST") {
    return handleInboxAction(request, runtimeEnv, m[1], m[2]);
  }
  if ((m = path.match(/^\/api\/inbox\/([^/]+)$/)) && method === "DELETE") {
    return handleInboxAction(request, runtimeEnv, m[1], "delete");
  }
  if (path === "/api/preferences/notifications" && (method === "GET" || method === "PUT")) {
    return handleNotificationPreferences(request, runtimeEnv);
  }
  if (path === "/api/fcm-tokens" && (method === "POST" || method === "DELETE")) {
    return handleFcmToken(request, runtimeEnv);
  }

  // Claimable Rewards (User)
  if (method === "GET" && path === "/api/rewards") return handleListMyRewards(request, runtimeEnv);
  if ((m = path.match(/^\/api\/rewards\/([^/]+)\/claim$/)) && method === "POST") {
    return handleClaimReward(request, runtimeEnv, decodeURIComponent(m[1]));
  }

  // Admin Console Routes
  if (method === "GET" && path === "/api/admin/users") return handleAdminListUsers(request, runtimeEnv);
  if (method === "POST" && path === "/api/admin/rewards/send") return handleAdminSendReward(request, runtimeEnv);
  if (method === "GET" && path === "/api/admin/rewards") return handleAdminListRewards(request, runtimeEnv);
  if ((m = path.match(/^\/api\/admin\/users\/([^/]+)\/wallet$/)) && method === "POST") {
    return handleAdminAdjustWallet(request, runtimeEnv, m[1]);
  }
  if ((m = path.match(/^\/api\/admin\/users\/([^/]+)\/moderate$/)) && method === "POST") {
    return handleAdminModerateUser(request, runtimeEnv, m[1]);
  }
  if ((m = path.match(/^\/api\/admin\/users\/([^/]+)\/ban-history$/)) && method === "GET") {
    return handleAdminDashboardQueries(request, runtimeEnv, "ban_history", m[1]);
  }
  if (method === "POST" && path === "/api/admin/claims") return handleAdminGrantRole(request, runtimeEnv);
  if ((m = path.match(/^\/api\/admin\/entry-fee-tiers\/([^/]+)$/)) && method === "PUT") {
    return handleAdminEntryFeeTiers(request, runtimeEnv, m[1]);
  }
  if (method === "GET" && path === "/api/admin/entry-fee-tiers") {
    return handleAdminEntryFeeTiers(request, runtimeEnv);
  }
  if ((method === "GET" || method === "PUT") && path === "/api/admin/settings") return handleAdminSettings(request, runtimeEnv, ctx);
  if (method === "GET" && path === "/api/admin/diagnostics") return handleAdminDiagnostics(request, runtimeEnv);
  if (method === "GET" && path === "/api/admin/logs") return handleAdminDashboardQueries(request, runtimeEnv, "logs");
  if (method === "GET" && path === "/api/admin/matches") return handleAdminDashboardQueries(request, runtimeEnv, "matches");
  if (method === "GET" && path === "/api/admin/rooms") return handleAdminDashboardQueries(request, runtimeEnv, "rooms");
  if ((m = path.match(/^\/api\/admin\/rooms\/([^/]+)\/cancel$/)) && method === "POST") {
    return handleAdminDashboardQueries(request, runtimeEnv, "cancel_room", m[1]);
  }
  if (method === "GET" && path === "/api/admin/reports") return handleAdminDashboardQueries(request, runtimeEnv, "reports");
  if ((m = path.match(/^\/api\/admin\/reports\/([^/]+)\/resolve$/)) && method === "POST") {
    return handleAdminDashboardQueries(request, runtimeEnv, "resolve_report", m[1]);
  }
  if (method === "POST" && path === "/api/admin/tournaments") return handleAdminTournaments(request, runtimeEnv);
  if ((m = path.match(/^\/api\/admin\/tournaments\/([^/]+)$/)) && method === "PUT") {
    return handleAdminTournaments(request, runtimeEnv, m[1]);
  }
  if ((m = path.match(/^\/api\/admin\/dice\/([^/]+)$/)) && method === "PUT") {
    return handleAdminDice(request, runtimeEnv, m[1]);
  }
  if (path === "/api/admin/campaigns" && (method === "GET" || method === "POST")) {
    return handleAdminCampaigns(request, runtimeEnv, "", "", ctx);
  }
  if (path === "/api/admin/campaigns/estimate" && method === "POST") {
    return handleAdminCampaigns(request, runtimeEnv, "", "estimate", ctx);
  }
  if (path === "/api/admin/notifications/process-scheduled" && method === "POST") {
    await requireAdmin(request, runtimeEnv);
    const out = await processScheduledCampaigns(runtimeEnv);
    return jsonResponse(out, 200, request, runtimeEnv);
  }
  if ((m = path.match(/^\/api\/admin\/campaigns\/([^/]+)$/)) && (method === "GET" || method === "PATCH")) {
    return handleAdminCampaigns(request, runtimeEnv, m[1], "");
  }
  // App Update, Cloudflare R2 APK Downloads & Release Management
  if (method === "GET" && path === "/api/app/version-check") {
    return handlePublicVersionCheck(request, runtimeEnv);
  }
  if (method === "GET" && path === "/api/app/update-config") {
    return handlePublicUpdateConfig(request, runtimeEnv);
  }
  if (method === "POST" && path === "/api/app/download-token") {
    return handleRequestDownloadToken(request, runtimeEnv);
  }
  if ((m = path.match(/^\/api\/app\/download\/([^/]+)$/)) && method === "GET") {
    return handleDownloadReleaseApk(request, runtimeEnv, decodeURIComponent(m[1]));
  }
  if (method === "POST" && path === "/api/app/update-telemetry") {
    return handleAppUpdateTelemetry(request, runtimeEnv);
  }
  if (method === "GET" && path === "/api/admin/app-updates/state") {
    return handleAdminGetAppUpdatesState(request, runtimeEnv);
  }
  if (method === "POST" && path === "/api/admin/app-updates/upload") {
    return handleAdminUploadApk(request, runtimeEnv);
  }
  if (method === "POST" && path === "/api/admin/app-updates/publish") {
    return handleAdminPublishRelease(request, runtimeEnv, ctx);
  }
  if ((method === "PUT" || method === "POST") && path === "/api/admin/app-updates/config") {
    return handleAdminUpdateAppConfig(request, runtimeEnv);
  }
  if (method === "POST" && path === "/api/admin/app-updates/unpublish") {
    return handleAdminUnpublishRelease(request, runtimeEnv);
  }
  if (method === "POST" && path === "/api/admin/app-updates/rollback") {
    return handleAdminRollbackRelease(request, runtimeEnv);
  }
  if (method === "POST" && path === "/api/admin/app-updates/mark-tested") {
    return handleAdminMarkReleaseTested(request, runtimeEnv);
  }
  if (method === "GET" && path === "/api/admin/app-updates/release-ready") {
    return handleAdminReleaseReady(request, runtimeEnv);
  }

  if ((m = path.match(/^\/api\/admin\/campaigns\/([^/]+)\/(engagements|stats|cancel|dispatch|send|schedule)$/)) && (method === "GET" || method === "POST")) {
    return handleAdminCampaigns(request, runtimeEnv, m[1], m[2], ctx);
  }

  throw new HttpError(404, `Route not found: ${method} ${path}`);
}

export default {
  async fetch(request, env = {}, ctx = null) {
    let response;
    try {
      response = await routeRequest(request, env, ctx);
    } catch (err) {
      if (err instanceof HttpError) {
        const body = { error: err.message, code: err.code };
        if (err.maintenance) body.maintenance = err.maintenance;
        response = jsonResponse(body, err.status, request, env);
      } else {
        console.error("Unhandled Worker Error:", err?.stack || err?.message || err);
        response = jsonResponse({ error: "Internal server error", code: "INTERNAL_ERROR" }, 500, request, env);
      }
    }
    return applyCorsHeaders(response, request, env);
  },

  async scheduled(_event, env) {
    await processScheduledCampaigns(env);
  },
};

export {
  IAP_CATALOG,
  AD_REWARD_CONFIG,
  DEFAULT_ENTRY_FEE_TIERS,
  computePlayerLevelProgress,
  serializeEntryFeeTier,
  serializeMaintenanceState,
  signJwt,
  verifyJwt,
  computeRoyalGems,
  derEcdsaToP1363,
  resolveDatabaseBinding,
  sendFcmV1Message,
  clearFcmTokenCache,
  sanitizeBannerUrl,
  sanitizeDeepLinkTarget,
  resolveChannelIdForCategory,
  normalizeCampaignCategory,
  isCategoryOptedIn,
  processScheduledCampaigns,
  inspectZipApkBytes,
  evaluateVersionUpdateRequirement,
  computeReleaseReadyChecklist,
  DEFAULT_ALLOWED_ORIGINS,
  normalizeOrigin,
  getAllowedOrigins,
  getCorsHeaders,
  applyCorsHeaders,
};
