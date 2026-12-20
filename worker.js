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
 * - ALLOWED_ORIGINS (Var: comma-separated allowed Web Admin Panel origins, e.g. "https://admin.example.com")
 * - REQUIRE_ADMOB_SSV (Var: "true" | "false", defaults to "false" unless SSV callback URL is live)
 */

const DEFAULT_BOOTSTRAP_ADMIN = "mdm683535@gmail.com";
const DEFAULT_FIREBASE_PROJECT_ID = "gen-lang-client-0983345246";
const MAX_COINS = 10_000_000;
const MAX_GEMS = 10_000_000;
const MAX_ADMIN_COIN_DELTA = 1_000_000;
const MAX_ADMIN_GEM_DELTA = 100_000;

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
  FREE_COINS: { currency: "COINS", amount: 200, dailyLimit: 5, kind: "AD_COIN_REWARD", label: "Free Coins Ad" },
  FREE_DIAMONDS: { currency: "DIAMONDS", amount: 3, dailyLimit: 5, kind: "AD_DIAMOND_REWARD", label: "Free Diamonds Ad" },
  DEAL_COINS: { currency: "COINS", amount: 500, dailyLimit: 1, kind: "AD_DEAL_REWARD", label: "Daily Coin Deal Ad" },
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
  constructor(status, message, code = "") {
    super(message);
    this.status = status;
    this.code = code || `HTTP_${status}`;
  }
}

function getCorsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return {};
  const allowed = String(env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!allowed.includes(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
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
    status: walletRow ? walletRow.status : userRow.status,
    updatedAt: walletRow ? Number(walletRow.updated_at) : Number(userRow.updated_at),
  };
}

function serializeRoom(row) {
  if (!row) return null;
  return {
    id: row.id,
    roomCode: row.room_code,
    hostUid: row.host_uid,
    visibility: row.visibility,
    status: row.status,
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
async function getSettings(db) {
  const row = await db
    .prepare("SELECT * FROM game_settings WHERE config_id = 'gameSettings'")
    .first();
  if (row) return row;
  return {
    config_id: "gameSettings",
    starting_coins: 500,
    daily_reward_coins: 150,
    win_reward_coins: 250,
    entry_fee_default: 50,
    commission_percent: 5,
    rank_shares_3p_json: "[70,30,0]",
    rank_shares_4p_json: "[60,30,10,0]",
    maintenance_mode: 0,
    updated_at: 0,
  };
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
        `UPDATE leaderboard SET coins = ?, wins = ?, losses = ?, games_played = ?, updated_at = ? WHERE user_id = ?`
      )
      .bind(nextCoins, nextWins, nextLosses, nextGames, now, userId),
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

  await db.batch(batch);

  const freshUser = await db.prepare("SELECT * FROM users WHERE user_id = ?").bind(userId).first();
  const freshWallet = await db.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(userId).first();
  return { user: freshUser, wallet: freshWallet };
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

  return jsonResponse(
    {
      token,
      created,
      isAdmin: adminInfo.isAdmin,
      role: adminInfo.role,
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

  return jsonResponse(
    {
      token,
      created,
      isAdmin: adminInfo.isAdmin,
      role: adminInfo.role,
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

  return jsonResponse(
    {
      uid: auth.uid,
      isAdmin: auth.isAdmin,
      role: auth.role,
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
  return jsonResponse(
    {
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
    const countToday = Number(auth.user.ad_coin_epoch_day) === today ? Number(auth.user.ad_coin_claims_today) : 0;
    if (countToday >= cfg.dailyLimit) throw new HttpError(429, "Daily free coins ad limit reached (5/day)");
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
      inventory: (invRows.results || []).map((i) => ({
        userId: i.user_id,
        diceId: i.dice_id,
        currencySpent: i.currency_spent,
        amountSpent: Number(i.amount_spent),
        acquiredAt: Number(i.acquired_at),
      })),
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

// 5. LEADERBOARD, GAME SETTINGS, REPORTS & TOURNAMENTS
async function handleGetLeaderboard(request, env) {
  await requireAuth(request, env);
  const rows = await env.DB.prepare(
    "SELECT * FROM leaderboard WHERE visibility = 'PUBLIC' ORDER BY wins DESC, coins DESC LIMIT 50"
  ).all();
  return jsonResponse({ entries: rows.results || [] }, 200, request, env);
}

async function handleGetGameSettings(request, env) {
  await requireAuth(request, env);
  const settings = await getSettings(env.DB);
  return jsonResponse(
    {
      startingCoins: Number(settings.starting_coins),
      dailyRewardCoins: Number(settings.daily_reward_coins),
      winRewardCoins: Number(settings.win_reward_coins),
      entryFeeDefault: Number(settings.entry_fee_default),
      commissionPercent: Number(settings.commission_percent),
      rankShares3P: JSON.parse(settings.rank_shares_3p_json || "[70,30,0]"),
      rankShares4P: JSON.parse(settings.rank_shares_4p_json || "[60,30,10,0]"),
      maintenanceMode: Number(settings.maintenance_mode) === 1,
      updatedAt: Number(settings.updated_at),
    },
    200,
    request,
    env
  );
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
  const rows = await env.DB.prepare(
    "SELECT * FROM rooms WHERE status IN ('WAITING', 'PLAYING') ORDER BY updated_at DESC LIMIT 40"
  ).all();
  const mine = (rows.results || [])
    .filter((r) => JSON.parse(r.member_uids_json || "[]").includes(auth.uid))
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
  const body = await readJsonBody(request);
  const settings = await getSettings(env.DB);
  if (Number(settings.maintenance_mode) === 1 && !auth.isAdmin) {
    throw new HttpError(503, "Servers are currently in maintenance mode");
  }

  const visibility = body.visibility === "PRIVATE" ? "PRIVATE" : "PUBLIC";
  const maxPlayers = [2, 3, 4].includes(Number(body.maxPlayers)) ? Number(body.maxPlayers) : 4;
  const entryFee = clamp(body.entryFee ?? settings.entry_fee_default, 0, 100_000);
  const ruleVariant = ["CLASSIC", "RUSH", "ONE_KILL_WIN", "QUICK", "POPULAR", "MASK"].includes(body.ruleVariant)
    ? body.ruleVariant
    : "CLASSIC";

  const roomId = randomId("room");
  const roomCode = generateRoomCode();
  const now = Date.now();
  const colorSlot = 0;
  const commission = clamp(settings.commission_percent ?? 5, 0, 50);

  const insertRoomStmt = env.DB.prepare(
    `INSERT INTO rooms (
      id, room_code, host_uid, visibility, status, max_players, entry_fee, prize_pool,
      member_uids_json, player_names_json, player_colors_json, player_avatars_json,
      player_countries_json, player_coins_json, player_dice_skins_json,
      rule_variant, commission_percent, version, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'WAITING', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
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
    JSON.stringify({ [auth.uid]: Number(auth.user.coins) - entryFee }),
    JSON.stringify({ [auth.uid]: auth.user.equipped_dice_id }),
    ruleVariant,
    commission,
    now,
    now
  );

  if (entryFee > 0) {
    await applyAtomicEconomyUpdate(env.DB, {
      userId: auth.uid,
      coinDelta: -entryFee,
      txId: `entry_${roomId}_${auth.uid}`,
      txKind: "MATCH_ENTRY",
      txCurrency: "COINS",
      txAmount: -entryFee,
      txDescription: `Joined ${visibility} Room #${roomCode}`,
      referenceId: roomId,
      extraStatements: [insertRoomStmt],
    });
  } else {
    await insertRoomStmt.run();
  }

  const roomRow = await env.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(roomId).first();
  return jsonResponse({ room: serializeRoom(roomRow) }, 201, request, env);
}

async function handleJoinRoom(request, env) {
  const auth = await requireAuth(request, env);
  assertNotRestricted(auth.user);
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
    return jsonResponse({ room: serializeRoom(room) }, 200, request, env);
  }
  if (members.length >= Number(room.max_players)) throw new HttpError(409, "Room is full");

  const entryFee = Number(room.entry_fee);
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
  playerCoins[auth.uid] = Math.max(0, Number(auth.user.coins) - entryFee);
  playerDiceSkins[auth.uid] = auth.user.equipped_dice_id;

  const now = Date.now();
  const nextPrizePool = Number(room.prize_pool) + entryFee;

  const updateRoom = async () => {
    const res = await env.DB.prepare(
      `UPDATE rooms SET
        prize_pool = ?, member_uids_json = ?, player_names_json = ?, player_colors_json = ?,
        player_avatars_json = ?, player_countries_json = ?, player_coins_json = ?,
        player_dice_skins_json = ?, version = version + 1, updated_at = ?
       WHERE id = ? AND version = ? AND status = 'WAITING'`
    )
      .bind(
        nextPrizePool,
        JSON.stringify(members),
        JSON.stringify(playerNames),
        JSON.stringify(playerColors),
        JSON.stringify(playerAvatars),
        JSON.stringify(playerCountries),
        JSON.stringify(playerCoins),
        JSON.stringify(playerDiceSkins),
        now,
        room.id,
        Number(room.version)
      )
      .run();
    if (!res.meta || res.meta.changes !== 1) {
      throw new HttpError(409, "Room updated concurrently, please retry");
    }
  };

  await updateRoom();
  if (entryFee > 0) {
    await applyAtomicEconomyUpdate(env.DB, {
      userId: auth.uid,
      coinDelta: -entryFee,
      txId: `entry_${room.id}_${auth.uid}`,
      txKind: "MATCH_ENTRY",
      txCurrency: "COINS",
      txAmount: -entryFee,
      txDescription: `Joined Room #${room.room_code}`,
      referenceId: room.id,
    });
  }

  const freshRoom = await env.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(room.id).first();
  return jsonResponse({ room: serializeRoom(freshRoom) }, 200, request, env);
}

async function handleRoomStateUpdate(request, env, roomId, action) {
  const auth = await requireAuth(request, env);
  assertNotRestricted(auth.user);
  const body = await readJsonBody(request);
  const room = await env.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(roomId).first();
  if (!room) throw new HttpError(404, "Room not found");

  const members = JSON.parse(room.member_uids_json || "[]");
  if (!members.includes(auth.uid)) throw new HttpError(403, "Not a participant in this room");

  const now = Date.now();
  if (action === "start") {
    if (room.host_uid !== auth.uid) throw new HttpError(403, "Only host can start the room");
    if (room.status !== "WAITING") throw new HttpError(409, "Room already started");
    if (members.length < 2) throw new HttpError(400, "At least 2 players required");
    await env.DB.prepare(
      "UPDATE rooms SET status = 'PLAYING', turn_phase = 'ROLL', last_action_text = 'Match started!', version = version + 1, updated_at = ? WHERE id = ? AND version = ?"
    )
      .bind(now, roomId, Number(room.version))
      .run();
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
  return jsonResponse({ room: serializeRoom(fresh) }, 200, request, env);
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
    const forfeited = JSON.parse(room.forfeited_uids_json || "[]");
    if (!forfeited.includes(auth.uid)) forfeited.push(auth.uid);
    const active = members.filter((u) => !forfeited.includes(u));
    const names = JSON.parse(room.player_names_json || "{}");

    if (active.length <= 1) {
      const winnerUid = active[0] || "";
      const winnerName = names[winnerUid] || "";
      await env.DB.prepare(
        `UPDATE rooms SET forfeited_uids_json = ?, status = 'FINISHED', turn_phase = 'GAME_OVER',
         winner_uid = ?, winner_name = ?, last_action_text = ?, version = version + 1, updated_at = ? WHERE id = ?`
      )
        .bind(JSON.stringify(forfeited), winnerUid, winnerName, `${auth.user.username} forfeited`, now, roomId)
        .run();
    } else {
      await env.DB.prepare(
        "UPDATE rooms SET forfeited_uids_json = ?, last_action_text = ?, version = version + 1, updated_at = ? WHERE id = ?"
      )
        .bind(JSON.stringify(forfeited), `${auth.user.username} left match`, now, roomId)
        .run();
    }
  }

  const fresh = await env.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(roomId).first();
  return jsonResponse({ room: serializeRoom(fresh) }, 200, request, env);
}

async function handleRecordMatchOutcome(request, env) {
  const auth = await requireAuth(request, env);
  assertNotRestricted(auth.user);
  const body = await readJsonBody(request);
  const matchId = String(body.matchId || "").trim();
  const mode = ["AI", "LOCAL", "ONLINE_PUBLIC", "ONLINE_PRIVATE", "TOURNAMENT"].includes(body.mode)
    ? body.mode
    : "AI";
  const outcome = body.outcome === "WIN" ? "WIN" : "LOSS";
  const playerCount = clamp(body.playerCount ?? 2, 2, 4);
  const rank = clamp(body.rank ?? (outcome === "WIN" ? 1 : 2), 1, 4);
  const roomId = String(body.roomId || "").trim();
  const opponentsSummary = String(body.opponentsSummary || "").slice(0, 120);
  if (!matchId) throw new HttpError(400, "matchId is required");

  const histId = `match_${matchId}_${auth.uid}`;
  const existing = await env.DB.prepare("SELECT id FROM user_match_history WHERE id = ?").bind(histId).first();
  if (existing) {
    const wallet = await env.DB.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(auth.uid).first();
    return jsonResponse({ recorded: true, duplicate: true, wallet: serializeWallet(wallet, auth.user) }, 200, request, env);
  }

  const settings = await getSettings(env.DB);
  let coinsDelta = 0;
  if (mode === "ONLINE_PUBLIC" || mode === "ONLINE_PRIVATE") {
    const room = await env.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(roomId).first();
    if (!room) throw new HttpError(404, "Referenced online room not found");
    const members = JSON.parse(room.member_uids_json || "[]");
    if (!members.includes(auth.uid)) throw new HttpError(403, "User not in match room");
    if (outcome === "WIN" && room.winner_uid && room.winner_uid !== auth.uid) {
      throw new HttpError(403, "User is not the recorded winner of this room");
    }
    const netPool = Math.floor((Number(room.prize_pool) * (100 - Number(room.commission_percent))) / 100);
    const shares = playerCount >= 4
      ? JSON.parse(settings.rank_shares_4p_json || "[60,30,10,0]")
      : playerCount === 3
        ? JSON.parse(settings.rank_shares_3p_json || "[70,30,0]")
        : [100, 0];
    const pct = Number(shares[rank - 1] || 0);
    coinsDelta = Math.floor((netPool * pct) / 100);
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

// 7. USER NOTIFICATIONS, INBOX, PREFERENCES & FCM TOKENS
async function handleGetInbox(request, env) {
  const auth = await requireAuth(request, env);
  const now = Date.now();
  const rows = await env.DB.prepare(
    `SELECT * FROM inbox_messages
     WHERE user_id = ? AND (visible_from_epoch_ms = 0 OR visible_from_epoch_ms <= ?)
     ORDER BY created_at DESC LIMIT 60`
  )
    .bind(auth.uid, now)
    .all();
  return jsonResponse({ messages: rows.results || [] }, 200, request, env);
}

async function handleInboxAction(request, env, messageId, action) {
  const auth = await requireAuth(request, env);
  const now = Date.now();
  if (action === "read_all") {
    await env.DB.prepare("UPDATE inbox_messages SET read = 1, read_at = ?, updated_at = ? WHERE user_id = ? AND read = 0")
      .bind(now, now, auth.uid)
      .run();
    return jsonResponse({ ok: true }, 200, request, env);
  }
  const msg = await env.DB.prepare("SELECT * FROM inbox_messages WHERE message_id = ? AND user_id = ?")
    .bind(messageId, auth.uid)
    .first();
  if (!msg) throw new HttpError(404, "Inbox message not found");

  if (action === "delete") {
    await env.DB.prepare("DELETE FROM inbox_messages WHERE message_id = ? AND user_id = ?")
      .bind(messageId, auth.uid)
      .run();
    return jsonResponse({ deleted: true }, 200, request, env);
  }
  if (action === "read") {
    await env.DB.prepare("UPDATE inbox_messages SET read = 1, read_at = ?, updated_at = ? WHERE message_id = ?")
      .bind(msg.read_at || now, now, messageId)
      .run();
    if (msg.campaign_id && Number(msg.read) === 0) {
      await env.DB.batch([
        env.DB.prepare("UPDATE campaign_engagements SET read = 1, read_at = ?, updated_at = ? WHERE campaign_id = ? AND user_id = ?")
          .bind(now, now, msg.campaign_id, auth.uid),
        env.DB.prepare("UPDATE notification_campaigns SET read_count = read_count + 1 WHERE campaign_id = ?")
          .bind(msg.campaign_id),
      ]);
    }
  } else if (action === "cta") {
    await env.DB.prepare("UPDATE inbox_messages SET read = 1, clicked = 1, cta_clicked = 1, read_at = ?, updated_at = ? WHERE message_id = ?")
      .bind(msg.read_at || now, now, messageId)
      .run();
    if (msg.campaign_id) {
      await env.DB.batch([
        env.DB.prepare("UPDATE campaign_engagements SET read = 1, clicked = 1, cta_clicked = 1, updated_at = ? WHERE campaign_id = ? AND user_id = ?")
          .bind(now, msg.campaign_id, auth.uid),
        env.DB.prepare("UPDATE notification_campaigns SET click_through_count = click_through_count + 1, cta_click_count = cta_click_count + 1 WHERE campaign_id = ?")
          .bind(msg.campaign_id),
      ]);
    }
  }
  return jsonResponse({ ok: true }, 200, request, env);
}

async function handleNotificationPreferences(request, env) {
  const auth = await requireAuth(request, env);
  if (request.method === "GET") {
    const row = await env.DB.prepare("SELECT * FROM notification_preferences WHERE user_id = ?")
      .bind(auth.uid)
      .first();
    return jsonResponse({ preferences: row }, 200, request, env);
  }
  const body = await readJsonBody(request);
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO notification_preferences (user_id, promo_enabled, events_enabled, tournaments_enabled, updates_enabled, system_permission_granted, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       promo_enabled = excluded.promo_enabled,
       events_enabled = excluded.events_enabled,
       tournaments_enabled = excluded.tournaments_enabled,
       updates_enabled = excluded.updates_enabled,
       system_permission_granted = excluded.system_permission_granted,
       updated_at = excluded.updated_at`
  )
    .bind(
      auth.uid,
      body.promoEnabled === false ? 0 : 1,
      body.eventsEnabled === false ? 0 : 1,
      body.tournamentsEnabled === false ? 0 : 1,
      body.updatesEnabled === false ? 0 : 1,
      body.systemPermissionGranted ? 1 : 0,
      now
    )
    .run();
  return jsonResponse({ saved: true }, 200, request, env);
}

async function handleFcmToken(request, env) {
  const auth = await requireAuth(request, env);
  const body = await readJsonBody(request);
  const token = String(body.token || "").trim();
  if (!token) throw new HttpError(400, "FCM token is required");
  const tokenId = (await sha256Hex(token)).slice(0, 32);
  const now = Date.now();
  if (request.method === "DELETE") {
    await env.DB.prepare("UPDATE fcm_tokens SET enabled = 0, disabled_reason = 'USER_UNREGISTERED', updated_at = ? WHERE token_id = ? AND user_id = ?")
      .bind(now, tokenId, auth.uid)
      .run();
    return jsonResponse({ unregistered: true }, 200, request, env);
  }
  await env.DB.prepare(
    `INSERT INTO fcm_tokens (token_id, user_id, token, platform, app_version, enabled, disabled_reason, updated_at)
     VALUES (?, ?, ?, 'ANDROID', ?, 1, '', ?)
     ON CONFLICT(token_id) DO UPDATE SET user_id = excluded.user_id, enabled = 1, disabled_reason = '', app_version = excluded.app_version, updated_at = excluded.updated_at`
  )
    .bind(tokenId, auth.uid, token, String(body.appVersion || "").slice(0, 32), now)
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
  const body = await readJsonBody(request);
  const targetUser = await env.DB.prepare("SELECT * FROM users WHERE user_id = ?").bind(targetUid).first();
  if (!targetUser) throw new HttpError(404, "Target user not found");
  const targetWallet = await env.DB.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(targetUid).first();

  const curCoins = Number(targetUser.coins);
  const curComputed = computeRoyalGems(targetUser);
  const curDiamonds = targetWallet ? Number(targetWallet.diamonds) : curComputed;

  let nextCoins = curCoins;
  if (body.setCoins !== undefined) {
    nextCoins = clamp(body.setCoins, 0, MAX_COINS);
  } else if (body.coinDelta !== undefined) {
    const delta = clamp(body.coinDelta, -MAX_ADMIN_COIN_DELTA, MAX_ADMIN_COIN_DELTA);
    nextCoins = clamp(curCoins + delta, 0, MAX_COINS);
  }

  let nextDiamonds = curDiamonds;
  let explicitBonusGems = null;
  if (body.setDiamonds !== undefined) {
    nextDiamonds = clamp(body.setDiamonds, 0, MAX_GEMS);
  } else if (body.diamondDelta !== undefined) {
    const dDelta = clamp(body.diamondDelta, -MAX_ADMIN_GEM_DELTA, MAX_ADMIN_GEM_DELTA);
    nextDiamonds = clamp(curDiamonds + dDelta, 0, MAX_GEMS);
  } else if (body.setBonusGems !== undefined) {
    explicitBonusGems = clamp(body.setBonusGems, 0, MAX_GEMS);
    nextDiamonds = computeRoyalGems({ ...targetUser, bonus_gems: explicitBonusGems });
  }

  const coinDiff = nextCoins - curCoins;
  const diamondDiff = nextDiamonds - curDiamonds;
  const nextBonusGemsVal = explicitBonusGems !== null
    ? explicitBonusGems
    : Math.max(0, Number(targetUser.bonus_gems) + diamondDiff);
  const reason = String(body.reason || "Admin Panel adjustment").slice(0, 140);
  const now = Date.now();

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

  if (coinDiff !== 0) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO transactions (id, user_id, amount, currency, kind, description, reference_id, created_at)
         VALUES (?, ?, ?, 'COINS', 'ADMIN_ADJUST', ?, ?, ?)`
      ).bind(randomId("admtx"), targetUid, clamp(coinDiff, -1_000_000, 1_000_000), reason, adminAuth.uid, now)
    );
  }
  if (diamondDiff !== 0) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO transactions (id, user_id, amount, currency, kind, description, reference_id, created_at)
         VALUES (?, ?, ?, 'DIAMONDS', 'ADMIN_ADJUST', ?, ?, ?)`
      ).bind(randomId("admtx"), targetUid, clamp(diamondDiff, -1_000_000, 1_000_000), reason, adminAuth.uid, now)
    );
  }

  await env.DB.batch(stmts);
  await writeAdminAuditLog(
    env.DB,
    adminAuth,
    "WALLET_ADJUST",
    targetUid,
    targetUser.username,
    `coinsDelta=${coinDiff}, diamondDelta=${diamondDiff}; ${reason}`
  );

  const freshUser = await env.DB.prepare("SELECT * FROM users WHERE user_id = ?").bind(targetUid).first();
  const freshWallet = await env.DB.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(targetUid).first();
  return jsonResponse(
    {
      updated: true,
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

async function handleAdminSettings(request, env) {
  const adminAuth = await requireAdmin(request, env);
  if (request.method === "GET") return handleGetGameSettings(request, env);

  const body = await readJsonBody(request);
  const current = await getSettings(env.DB);
  const now = Date.now();
  await env.DB.prepare(
    `UPDATE game_settings SET
      starting_coins = ?, daily_reward_coins = ?, win_reward_coins = ?,
      entry_fee_default = ?, commission_percent = ?,
      rank_shares_3p_json = ?, rank_shares_4p_json = ?,
      maintenance_mode = ?, updated_at = ?
     WHERE config_id = 'gameSettings'`
  )
    .bind(
      clamp(body.startingCoins ?? current.starting_coins, 0, 100_000),
      clamp(body.dailyRewardCoins ?? current.daily_reward_coins, 0, 100_000),
      clamp(body.winRewardCoins ?? current.win_reward_coins, 0, 500_000),
      clamp(body.entryFeeDefault ?? current.entry_fee_default, 0, 100_000),
      clamp(body.commissionPercent ?? current.commission_percent, 0, 50),
      JSON.stringify(Array.isArray(body.rankShares3P) ? body.rankShares3P : JSON.parse(current.rank_shares_3p_json)),
      JSON.stringify(Array.isArray(body.rankShares4P) ? body.rankShares4P : JSON.parse(current.rank_shares_4p_json)),
      body.maintenanceMode ? 1 : 0,
      now
    )
    .run();
  await writeAdminAuditLog(env.DB, adminAuth, "UPDATE_GAME_SETTINGS", "gameSettings", "Config", "Updated global economy & room settings");
  return handleGetGameSettings(request, env);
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

// 9. ADMIN CAMPAIGN DISPATCHER + CRON SCHEDULED HANDLER
async function dispatchCampaignNow(db, campaignId) {
  const campaign = await db.prepare("SELECT * FROM notification_campaigns WHERE campaign_id = ?").bind(campaignId).first();
  if (!campaign) throw new HttpError(404, "Campaign not found");
  if (campaign.status === "CANCELLED") return { dispatched: 0 };

  const now = Date.now();
  const targetUserIds = JSON.parse(campaign.target_user_ids_json || "[]");
  let users = [];
  if (campaign.target_mode === "SPECIFIC_USER" && targetUserIds.length > 0) {
    const placeholders = targetUserIds.map(() => "?").join(",");
    const res = await db.prepare(`SELECT user_id, games_played, last_seen_at, status FROM users WHERE user_id IN (${placeholders})`)
      .bind(...targetUserIds)
      .all();
    users = res.results || [];
  } else {
    const res = await db.prepare("SELECT user_id, games_played, last_seen_at, status FROM users WHERE banned = 0 LIMIT 500").all();
    users = res.results || [];
  }

  let inboxCount = 0;
  const stmts = [];
  for (const u of users) {
    const level = Math.floor(Number(u.games_played || 0) / 5) + 1;
    if (Number(campaign.min_level) > 0 && level < Number(campaign.min_level)) continue;
    if (Number(campaign.max_level) > 0 && level > Number(campaign.max_level)) continue;

    const msgId = `camp_${campaignId}_${u.user_id}`;
    stmts.push(
      db.prepare(
        `INSERT OR IGNORE INTO inbox_messages (
          message_id, user_id, campaign_id, sender_name, title, description,
          category, tab_group, banner_image_url, cta_text, deep_link_target,
          offer_label, reward_info, priority, visible_from_epoch_ms,
          expires_at_epoch_ms, event_ends_at_epoch_ms, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        msgId,
        u.user_id,
        campaignId,
        campaign.sender_name,
        campaign.title,
        campaign.description,
        campaign.category,
        campaign.tab_group,
        campaign.banner_image_url,
        campaign.cta_text,
        campaign.deep_link_target,
        campaign.offer_label,
        campaign.reward_info,
        campaign.priority,
        Number(campaign.start_at_epoch_ms) || now,
        Number(campaign.end_at_epoch_ms) || 0,
        Number(campaign.event_ends_at_epoch_ms) || 0,
        now,
        now
      ),
      db.prepare(
        `INSERT OR IGNORE INTO campaign_engagements (campaign_id, user_id, inbox_created, created_at, updated_at)
         VALUES (?, ?, 1, ?, ?)`
      ).bind(campaignId, u.user_id, now, now)
    );
    inboxCount++;
  }

  stmts.push(
    db.prepare(
      `UPDATE notification_campaigns
       SET status = 'SENT', targeted_count = ?, inbox_created_count = inbox_created_count + ?,
           last_dispatch_epoch_ms = ?, updated_at = ?
       WHERE campaign_id = ?`
    ).bind(inboxCount, inboxCount, now, now, campaignId)
  );
  await db.batch(stmts);
  return { targetedCount: inboxCount, inboxCreatedCount: inboxCount };
}

async function handleAdminCampaigns(request, env, campaignId = "", subAction = "") {
  const adminAuth = await requireAdmin(request, env);
  if (request.method === "GET") {
    if (campaignId && subAction === "engagements") {
      const rows = await env.DB.prepare("SELECT * FROM campaign_engagements WHERE campaign_id = ? LIMIT 100").bind(campaignId).all();
      return jsonResponse({ engagements: rows.results || [] }, 200, request, env);
    }
    const rows = await env.DB.prepare("SELECT * FROM notification_campaigns ORDER BY created_at DESC LIMIT 50").all();
    return jsonResponse({ campaigns: rows.results || [] }, 200, request, env);
  }
  if (subAction === "cancel") {
    await env.DB.prepare("UPDATE notification_campaigns SET status = 'CANCELLED', updated_at = ? WHERE campaign_id = ?")
      .bind(Date.now(), campaignId)
      .run();
    return jsonResponse({ cancelled: true }, 200, request, env);
  }
  if (subAction === "dispatch") {
    const stats = await dispatchCampaignNow(env.DB, campaignId);
    await writeAdminAuditLog(env.DB, adminAuth, "DISPATCH_CAMPAIGN", campaignId, "", JSON.stringify(stats));
    return jsonResponse({ dispatched: true, ...stats }, 200, request, env);
  }

  const body = await readJsonBody(request);
  const id = randomId("camp");
  const now = Date.now();
  const title = String(body.title || "").trim().slice(0, 100);
  const description = String(body.description || "").trim().slice(0, 500);
  if (!title || !description) throw new HttpError(400, "title and description are required");
  const scheduleType = String(body.scheduleType || "SEND_NOW");
  const initialStatus = scheduleType === "SEND_NOW" ? "SENDING" : "SCHEDULED";

  await env.DB.prepare(
    `INSERT INTO notification_campaigns (
      campaign_id, created_by_uid, sender_name, title, description, category, tab_group,
      banner_image_url, cta_text, deep_link_target, offer_label, reward_info, priority,
      target_mode, target_user_ids_json, min_level, max_level, inactive_days, exclude_opted_out,
      schedule_type, status, scheduled_at_epoch_ms, start_at_epoch_ms, end_at_epoch_ms,
      event_ends_at_epoch_ms, timezone_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      id,
      adminAuth.uid,
      String(body.senderName || "Ludo Crown Team").slice(0, 60),
      title,
      description,
      String(body.category || "SYSTEM_NOTICE"),
      String(body.tabGroup || "SYSTEM"),
      String(body.bannerImageUrl || "").slice(0, 400),
      String(body.ctaText || "Open").slice(0, 40),
      String(body.deepLinkTarget || "HOME").slice(0, 40),
      String(body.offerLabel || "").slice(0, 40),
      String(body.rewardInfo || "").slice(0, 120),
      String(body.priority || "NORMAL"),
      String(body.targetMode || "ALL_PLAYERS"),
      JSON.stringify(Array.isArray(body.targetUserIds) ? body.targetUserIds : []),
      clamp(body.minLevel ?? 0, 0, 1000),
      clamp(body.maxLevel ?? 0, 0, 1000),
      clamp(body.inactiveDays ?? 0, 0, 3650),
      body.excludeOptedOut === false ? 0 : 1,
      scheduleType,
      initialStatus,
      clamp(body.scheduledAtEpochMs ?? 0, 0, 9_999_999_999_999),
      clamp(body.startAtEpochMs ?? now, 0, 9_999_999_999_999),
      clamp(body.endAtEpochMs ?? 0, 0, 9_999_999_999_999),
      clamp(body.eventEndsAtEpochMs ?? 0, 0, 9_999_999_999_999),
      String(body.timezoneId || "UTC").slice(0, 40),
      now,
      now
    )
    .run();

  let dispatchStats = null;
  if (scheduleType === "SEND_NOW") {
    dispatchStats = await dispatchCampaignNow(env.DB, id);
  }
  await writeAdminAuditLog(env.DB, adminAuth, "CREATE_CAMPAIGN", id, title, `schedule=${scheduleType}`);
  return jsonResponse({ campaignId: id, status: scheduleType === "SEND_NOW" ? "SENT" : "SCHEDULED", dispatchStats }, 201, request, env);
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

async function routeRequest(request, env) {
  if (request.method === "OPTIONS") {
    const cors = getCorsHeaders(request, env);
    if (request.headers.get("Origin") && Object.keys(cors).length === 0) {
      return new Response("CORS origin not allowed", { status: 403 });
    }
    return new Response(null, { status: 204, headers: cors });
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

  // 3D Dice Store
  if (method === "GET" && path === "/api/dice/catalog") return handleGetDiceCatalog(request, runtimeEnv);
  if (method === "POST" && path === "/api/dice/purchase") return handlePurchaseDice(request, runtimeEnv);
  if (method === "POST" && path === "/api/dice/equip") return handleEquipDice(request, runtimeEnv, false);
  if (method === "POST" && path === "/api/dice/unequip") return handleEquipDice(request, runtimeEnv, true);

  // Leaderboard, Config, Reports, Tournaments
  if (method === "GET" && path === "/api/leaderboard") return handleGetLeaderboard(request, runtimeEnv);
  if (method === "GET" && path === "/api/config/settings") return handleGetGameSettings(request, runtimeEnv);
  if (method === "POST" && path === "/api/reports") return handleCreateReport(request, runtimeEnv);
  if (method === "GET" && path === "/api/tournaments") return handleListTournaments(request, runtimeEnv);

  let m;
  if ((m = path.match(/^\/api\/tournaments\/([^/]+)\/(join|leave)$/)) && method === "POST") {
    return handleJoinTournament(request, runtimeEnv, m[1], m[2] === "join");
  }

  // Online Rooms & Matches
  if (method === "GET" && path === "/api/rooms/waiting") return handleListRooms(request, runtimeEnv, "waiting");
  if (method === "GET" && path === "/api/rooms/mine") return handleListRooms(request, runtimeEnv, "mine");
  if (method === "POST" && path === "/api/rooms") return handleCreateRoom(request, runtimeEnv);
  if (method === "POST" && path === "/api/rooms/join") return handleJoinRoom(request, runtimeEnv);
  if ((m = path.match(/^\/api\/rooms\/([^/]+)$/)) && method === "GET") return handleGetRoom(request, runtimeEnv, m[1]);
  if ((m = path.match(/^\/api\/rooms\/([^/]+)\/(start|roll|move|timeout)$/)) && method === "POST") {
    return handleRoomStateUpdate(request, runtimeEnv, m[1], m[2]);
  }
  if ((m = path.match(/^\/api\/rooms\/([^/]+)\/leave$/)) && method === "POST") {
    return handleLeaveRoom(request, runtimeEnv, m[1]);
  }
  if (method === "POST" && path === "/api/matches/outcome") return handleRecordMatchOutcome(request, runtimeEnv);

  // Inbox, Preferences, FCM Tokens
  if (method === "GET" && path === "/api/inbox") return handleGetInbox(request, runtimeEnv);
  if (method === "POST" && path === "/api/inbox/read-all") return handleInboxAction(request, runtimeEnv, "", "read_all");
  if ((m = path.match(/^\/api\/inbox\/([^/]+)\/(read|cta)$/)) && method === "POST") {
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

  // Admin Console Routes
  if (method === "GET" && path === "/api/admin/users") return handleAdminListUsers(request, runtimeEnv);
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
  if ((method === "GET" || method === "PUT") && path === "/api/admin/settings") return handleAdminSettings(request, runtimeEnv);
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
    return handleAdminCampaigns(request, runtimeEnv);
  }
  if ((m = path.match(/^\/api\/admin\/campaigns\/([^/]+)\/(engagements|cancel|dispatch)$/)) && (method === "GET" || method === "POST")) {
    return handleAdminCampaigns(request, runtimeEnv, m[1], m[2]);
  }

  throw new HttpError(404, `Route not found: ${method} ${path}`);
}

export default {
  async fetch(request, env) {
    try {
      return await routeRequest(request, env);
    } catch (err) {
      if (err instanceof HttpError) {
        return jsonResponse({ error: err.message, code: err.code }, err.status, request, env);
      }
      console.error("Unhandled Worker Error:", err?.stack || err?.message || err);
      return jsonResponse({ error: "Internal server error", code: "INTERNAL_ERROR" }, 500, request, env);
    }
  },

  async scheduled(_event, env) {
    const db = requireDatabase(env);
    const now = Date.now();
    const due = await db.prepare(
      "SELECT campaign_id FROM notification_campaigns WHERE status = 'SCHEDULED' AND scheduled_at_epoch_ms <= ? LIMIT 20"
    )
      .bind(now)
      .all();
    for (const row of due.results || []) {
      await dispatchCampaignNow(db, row.campaign_id);
    }
  },
};

export {
  IAP_CATALOG,
  AD_REWARD_CONFIG,
  signJwt,
  verifyJwt,
  computeRoyalGems,
  derEcdsaToP1363,
  resolveDatabaseBinding,
};
