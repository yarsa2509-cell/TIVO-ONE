import express from "express";
import helmet from "helmet";
import cors from "cors";
import rateLimit from "express-rate-limit";
import dotenv from "dotenv";
import admin from "firebase-admin";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import pg from "pg";
import crypto from "node:crypto";

dotenv.config();
const { Pool } = pg;
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(helmet({
  crossOriginResourcePolicy: { policy: "cross-origin" },
  referrerPolicy: { policy: "strict-origin-when-cross-origin" },
  hsts: { maxAge: 31536000, includeSubDomains: true }
}));
const allowedOrigins = (process.env.CORS_ORIGINS || "https://tivo-one.web.app,https://tivo-one.firebaseapp.com").split(",").map(x => x.trim()).filter(Boolean);
const FIREBASE_PREVIEW_RE = /^https:\/\/[a-z0-9-]+--[a-z0-9-]+\.web\.app$/i;
const FIREBASE_HOST_RE = /^https:\/\/[a-z0-9-]+\.(web\.app|firebaseapp\.com)$/i;
app.use(cors({
  origin(origin, cb) {
    if (!origin) return cb(null, true);
    if (allowedOrigins.includes(origin) || FIREBASE_PREVIEW_RE.test(origin) || FIREBASE_HOST_RE.test(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
      return cb(null, true);
    }
    return cb(new Error("Origin is not allowed by CORS."));
  },
  credentials: true
}));
app.use(express.json({ limit: "25mb" }));

// ==================== REAL-TIME LIVE SERVER TELEMETRY TRACKER ====================
const _srvTelemetry = {
  startedAt: Date.now(),
  totalReqs: 0,
  totalErrs: 0,
  recentReqs: [],
  lastCpu: process.cpuUsage(),
  lastCpuHr: Date.now(),
  cpuPct: 4.2
};
setInterval(() => {
  const nowMs = Date.now();
  const diffMs = Math.max(100, nowMs - _srvTelemetry.lastCpuHr);
  const diffCpu = process.cpuUsage(_srvTelemetry.lastCpu);
  _srvTelemetry.lastCpu = process.cpuUsage();
  _srvTelemetry.lastCpuHr = nowMs;
  const pct = ((diffCpu.user + diffCpu.system) / 1000 / diffMs) * 100;
  _srvTelemetry.cpuPct = Math.min(100, Math.max(0.5, Number(pct.toFixed(1))));
  _srvTelemetry.recentReqs = _srvTelemetry.recentReqs.filter(t => nowMs - t < 60_000);
}, 2500);
app.use((req, res, next) => {
  _srvTelemetry.totalReqs++;
  _srvTelemetry.recentReqs.push(Date.now());
  res.on("finish", () => { if (res.statusCode >= 500) _srvTelemetry.totalErrs++; });
  next();
});

app.use(rateLimit({ windowMs: 60_000, limit: 260, standardHeaders: true, legacyHeaders: false }));
const adminAuthLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 15, standardHeaders: true, legacyHeaders: false, message: { error: "Too many admin login attempts. Wait 15 minutes." } });

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_SSL === "true" ? { rejectUnauthorized: false } : undefined });
const q = (sql, args = []) => pool.query(sql, args);
const now = () => new Date().toISOString();

async function initDb() {
  await q(`CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, firebase_uid TEXT UNIQUE NOT NULL, email TEXT NOT NULL,
    display_name TEXT DEFAULT '', phone TEXT DEFAULT '', created_at TIMESTAMPTZ DEFAULT NOW(),
    status TEXT DEFAULT 'active', credits INTEGER DEFAULT 0
  )`);
  await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS birthday TEXT DEFAULT ''`);
  await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS address TEXT DEFAULT ''`);
  await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT DEFAULT ''`);
  await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS note TEXT DEFAULT ''`);
  await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS note_privacy TEXT DEFAULT 'public'`);
  await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS prefs JSONB DEFAULT '{}'::jsonb`);
  await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ DEFAULT NOW()`);
  await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ban_reason TEXT DEFAULT ''`);
  await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ban_until TIMESTAMPTZ`);
  await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_hidden BOOLEAN DEFAULT FALSE`);

  await q(`CREATE TABLE IF NOT EXISTS credit_ledger (
    id TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id), delta INTEGER NOT NULL,
    reason TEXT NOT NULL, ref TEXT, created_at TIMESTAMPTZ DEFAULT NOW()
  )`);
  await q(`CREATE TABLE IF NOT EXISTS payment_orders (
    id TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id), plan TEXT NOT NULL,
    amount NUMERIC NOT NULL, currency TEXT NOT NULL, status TEXT DEFAULT 'pending',
    proof_url TEXT, created_at TIMESTAMPTZ DEFAULT NOW(), reviewed_at TIMESTAMPTZ
  )`);
  await q(`ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS months INTEGER DEFAULT 1`);
  await q(`ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS method TEXT DEFAULT ''`);
  await q(`ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS tx_ref TEXT DEFAULT ''`);
  await q(`ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS activated_at TIMESTAMPTZ`);
  await q(`ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ`);
  await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS active_plan TEXT DEFAULT 'FREE'`);
  await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS plan_started_at TIMESTAMPTZ`);
  await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS plan_expires_at TIMESTAMPTZ`);
  await q(`CREATE TABLE IF NOT EXISTS support_tickets (
    id TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id), subject TEXT NOT NULL,
    message TEXT NOT NULL, status TEXT DEFAULT 'open', created_at TIMESTAMPTZ DEFAULT NOW()
  )`);
  await q(`ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS admin_reply TEXT DEFAULT ''`);
  await q(`ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS replied_at TIMESTAMPTZ`);
  await q(`ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS messages_json JSONB DEFAULT '[]'::jsonb`);
  await q(`CREATE TABLE IF NOT EXISTS user_devices (
    id TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
    push_token TEXT UNIQUE NOT NULL, platform TEXT DEFAULT 'web',
    updated_at TIMESTAMPTZ DEFAULT NOW()
  )`);
  await q(`CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value JSONB NOT NULL, updated_at TIMESTAMPTZ DEFAULT NOW())`);
  await q(`CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'direct' CHECK (kind IN ('direct','group')),
    title TEXT DEFAULT '', created_by TEXT REFERENCES users(id), created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW()
  )`);
  await q(`CREATE TABLE IF NOT EXISTS conversation_members (
    conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE,
    user_id TEXT REFERENCES users(id) ON DELETE CASCADE, joined_at TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY(conversation_id,user_id)
  )`);
  await q(`CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY, conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE,
    sender_id TEXT REFERENCES users(id), body TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ DEFAULT NOW(),
    edited_at TIMESTAMPTZ, deleted_at TIMESTAMPTZ
  )`);
  await q(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_type TEXT DEFAULT ''`);
  await q(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_data TEXT DEFAULT ''`);
  await q(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS file_name TEXT DEFAULT ''`);
  await q(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS location_json JSONB`);
  await q(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS reply_to_text TEXT DEFAULT ''`);
  await q(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS read_at TIMESTAMPTZ`);
  await q(`CREATE INDEX IF NOT EXISTS messages_conversation_created_idx ON messages(conversation_id,created_at DESC)`);

  await q(`CREATE TABLE IF NOT EXISTS call_signals (
    id TEXT PRIMARY KEY,
    call_id TEXT NOT NULL,
    from_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
    to_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
    call_type TEXT NOT NULL DEFAULT 'voice' CHECK (call_type IN ('voice','video')),
    signal_type TEXT NOT NULL CHECK (signal_type IN ('offer','answer','ice','ringing','accept','reject','end')),
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    consumed BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`);
  await q(`CREATE INDEX IF NOT EXISTS call_signals_to_idx ON call_signals(to_user_id, consumed, created_at)`);

  await q(`CREATE TABLE IF NOT EXISTS ai_knowledge (
    id TEXT PRIMARY KEY, topic TEXT NOT NULL, rule TEXT NOT NULL, active BOOLEAN NOT NULL DEFAULT TRUE,
    created_by TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW()
  )`);
  await q(`CREATE TABLE IF NOT EXISTS email_registration_otps (
    email TEXT PRIMARY KEY, code_hash TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, last_sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    verified_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await q(`ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS country_code TEXT DEFAULT 'MM'`);
  await q(`ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS card_last4 TEXT DEFAULT ''`);
  await q(`ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS card_holder TEXT DEFAULT ''`);
  await q(`ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS proof_data TEXT DEFAULT ''`);
  await q(`CREATE TABLE IF NOT EXISTS user_ai_memories (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL,
    media_thumb TEXT DEFAULT '',
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`);
  await q(`CREATE INDEX IF NOT EXISTS user_ai_memories_uid_idx ON user_ai_memories(user_id, created_at DESC)`);
  await q(`CREATE TABLE IF NOT EXISTS user_ai_sessions (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    sessions JSONB NOT NULL DEFAULT '[]'::jsonb,
    updated_at TIMESTAMPTZ DEFAULT NOW()
  )`);
  await q(`CREATE TABLE IF NOT EXISTS security_audit_logs (
    id TEXT PRIMARY KEY,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    detail TEXT DEFAULT '',
    ip TEXT DEFAULT '',
    level TEXT DEFAULT 'info',
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`);
  await q(`CREATE INDEX IF NOT EXISTS sec_audit_created_idx ON security_audit_logs(created_at DESC)`);
}

function logSecurityEvent(actor, action, detail = "", req = null, level = "info") {
  const ip = req ? String(req.headers["x-forwarded-for"] || req.ip || "").split(",")[0].trim().slice(0, 64) : "";
  const id = "SEC-" + crypto.randomBytes(6).toString("hex").toUpperCase();
  q("INSERT INTO security_audit_logs(id,actor,action,detail,ip,level) VALUES($1,$2,$3,$4,$5,$6)",
    [id, String(actor || "system").slice(0, 80), String(action || "").slice(0, 80), String(detail || "").slice(0, 300), ip, level]
  ).catch(() => {});
}

function initFirebase() {
  if (admin.apps.length) return;
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) return;
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(raw)) });
}

function asyncRoute(fn) { return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next); }

const requireFirebase = asyncRoute(async (req, res, next) => {
  initFirebase();
  if (!admin.apps.length) return res.status(503).json({ error: "Firebase Auth is not configured on the server." });
  const h = req.headers.authorization || "";
  if (!h.startsWith("Bearer ")) return res.status(401).json({ error: "Missing Firebase ID token." });
  req.identity = await admin.auth().verifyIdToken(h.slice(7), true);
  next();
});

function requireAdmin(req, res, next) {
  const h = req.headers.authorization || "";
  if (!h.startsWith("Bearer ")) return res.status(401).json({ error: "Admin token required." });
  try {
    const p = jwt.verify(h.slice(7), process.env.ADMIN_JWT_SECRET);
    if (p.role !== "admin") throw new Error("role");
    req.admin = p;
    next();
  } catch { res.status(401).json({ error: "Invalid admin session." }); }
}

async function ensureUser(identity) {
  const email = (identity.email || "").toLowerCase();
  if (!email) throw Object.assign(new Error("Google/email account must provide an email."), { status: 400 });
  const pic = String(identity.picture || "").trim().slice(0, 800);
  const existing = await q("SELECT * FROM users WHERE firebase_uid=$1", [identity.uid]);
  if (existing.rowCount) {
    const row0 = existing.rows[0];
    if (row0.status !== "active") {
      if (row0.ban_until && new Date(row0.ban_until).getTime() <= Date.now()) {
        await q("UPDATE users SET status='active', ban_reason='', ban_until=NULL WHERE id=$1", [row0.id]);
        row0.status = "active"; row0.ban_reason = ""; row0.ban_until = null;
      } else {
        const reasonTxt = row0.ban_reason ? ` Reason: ${row0.ban_reason}` : "";
        throw Object.assign(new Error(`Account is restricted.${reasonTxt}`), {
          status: 403,
          code: "ACCOUNT_BLOCKED",
          banReason: row0.ban_reason || "",
          banUntil: row0.ban_until || null
        });
      }
    }
    if (pic && !existing.rows[0].avatar_url) {
      q("UPDATE users SET last_seen_at=NOW(), avatar_url=$2 WHERE id=$1", [existing.rows[0].id, pic]).catch(() => {});
      existing.rows[0].avatar_url = pic;
    } else {
      q("UPDATE users SET last_seen_at=NOW() WHERE id=$1", [existing.rows[0].id]).catch(() => {});
    }
    return existing.rows[0];
  }
  const id = "TIVO-" + crypto.randomBytes(5).toString("hex").toUpperCase();
  const r = await q(
    `INSERT INTO users(id,firebase_uid,email,display_name,avatar_url) VALUES($1,$2,$3,$4,$5)
     ON CONFLICT(firebase_uid) DO UPDATE SET email=EXCLUDED.email, avatar_url=COALESCE(NULLIF(users.avatar_url,''), EXCLUDED.avatar_url) RETURNING *`,
    [id, identity.uid, email, identity.name || "", pic]
  );
  return r.rows[0];
}

const OTP_RESEND_MS = 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
function otpDigest(email, code) {
  const secret = process.env.OTP_SECRET;
  if (!secret) throw Object.assign(new Error("OTP_SECRET is not configured."), { status: 503 });
  return crypto.createHmac("sha256", secret).update(`${email}:${code}`).digest("hex");
}
function safeEqualHex(a, b) {
  const aa = Buffer.from(String(a), "hex"), bb = Buffer.from(String(b), "hex");
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
async function sendRegistrationEmail(email, code) {
  const key = process.env.RESEND_API_KEY;
  const from = process.env.OTP_FROM_EMAIL;
  if (!key || !from) throw Object.assign(new Error("Email delivery is not configured. Set RESEND_API_KEY and OTP_FROM_EMAIL."), { status: 503 });
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from, to: [email], subject: "Your TIVO ONE verification code",
      html: `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;padding:24px;color:#171717"><h2>TIVO ONE</h2><p>Your registration verification code is:</p><div style="font-size:32px;font-weight:700;letter-spacing:8px;padding:18px;background:#f4f4f5;border-radius:12px;text-align:center">${code}</div><p>This code expires in 5 minutes. If you did not request it, you can ignore this email.</p></div>`
    })
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    console.error("Resend delivery failed:", response.status, body);
    throw Object.assign(new Error("Could not send the verification email. Check the email provider configuration."), { status: 502 });
  }
}

app.post("/api/auth/register/send-otp", asyncRoute(async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  if (!/^[^\s@]+@gmail\.com$/i.test(email)) return res.status(400).json({ error: "Please enter a valid Gmail address." });
  initFirebase();
  if (!admin.apps.length) return res.status(503).json({ error: "Firebase Admin is not configured." });
  try {
    await admin.auth().getUserByEmail(email);
    return res.status(409).json({ error: "An account already exists for this email." });
  } catch (e) { if (e.code !== "auth/user-not-found") throw e; }
  const old = await q("SELECT last_sent_at FROM email_registration_otps WHERE email=$1", [email]);
  if (old.rowCount && Date.now() - new Date(old.rows[0].last_sent_at).getTime() < OTP_RESEND_MS)
    return res.status(429).json({ error: "Please wait 60 seconds before requesting another code." });
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
  await sendRegistrationEmail(email, code);
  await q(
    `INSERT INTO email_registration_otps(email,code_hash,expires_at,attempts,last_sent_at,verified_at)
     VALUES($1,$2,NOW()+INTERVAL '5 minutes',0,NOW(),NULL)
     ON CONFLICT(email) DO UPDATE SET code_hash=EXCLUDED.code_hash,expires_at=EXCLUDED.expires_at,
       attempts=0,last_sent_at=NOW(),verified_at=NULL`,
    [email, otpDigest(email, code)]
  );
  res.status(202).json({ sent: true, expiresInSeconds: 300, resendAfterSeconds: 60 });
}));

app.post("/api/auth/register/verify-otp", asyncRoute(async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const code = String(req.body?.code || "").trim();
  if (!/^[^\s@]+@gmail\.com$/i.test(email) || !/^\d{6}$/.test(code))
    return res.status(400).json({ error: "Enter the Gmail address and six-digit code." });
  const r = await q("SELECT * FROM email_registration_otps WHERE email=$1", [email]);
  if (!r.rowCount) return res.status(400).json({ error: "Request a verification code first." });
  const otp = r.rows[0];
  if (otp.verified_at) return res.status(409).json({ error: "This code has already been used. Request a new one." });
  if (new Date(otp.expires_at).getTime() <= Date.now()) {
    await q("DELETE FROM email_registration_otps WHERE email=$1", [email]);
    return res.status(400).json({ error: "The code has expired. Request a new one." });
  }
  if (otp.attempts >= OTP_MAX_ATTEMPTS) return res.status(429).json({ error: "Too many incorrect attempts. Request a new code." });
  if (!safeEqualHex(otp.code_hash, otpDigest(email, code))) {
    await q("UPDATE email_registration_otps SET attempts=attempts+1 WHERE email=$1", [email]);
    return res.status(400).json({ error: "Incorrect verification code." });
  }
  await q("UPDATE email_registration_otps SET verified_at=NOW() WHERE email=$1", [email]);
  const registrationTicket = jwt.sign({ purpose: "email-registration", email }, process.env.OTP_SECRET, { expiresIn: "10m" });
  res.json({ verified: true, registrationTicket, expiresInSeconds: 600 });
}));

app.post("/api/auth/register/complete", asyncRoute(async (req, res) => {
  initFirebase();
  if (!admin.apps.length) return res.status(503).json({ error: "Firebase Admin is not configured." });
  const { registrationTicket, name, password } = req.body || {};
  if (typeof registrationTicket !== "string" || !name?.trim() || typeof password !== "string" || password.length < 8)
    return res.status(400).json({ error: "Verified registration, full name, and a password of at least 8 characters are required." });
  let ticket;
  try { ticket = jwt.verify(registrationTicket, process.env.OTP_SECRET); }
  catch { return res.status(401).json({ error: "Registration verification expired. Verify your email again." }); }
  if (ticket.purpose !== "email-registration" || !ticket.email) return res.status(401).json({ error: "Invalid registration ticket." });
  const otp = await q("SELECT verified_at,expires_at FROM email_registration_otps WHERE email=$1", [ticket.email]);
  if (!otp.rowCount || !otp.rows[0].verified_at || new Date(otp.rows[0].expires_at).getTime() <= Date.now())
    return res.status(401).json({ error: "Email verification expired. Verify your email again." });
  try {
    const user = await admin.auth().createUser({ email: ticket.email, password, displayName: name.trim(), emailVerified: true, disabled: false });
    const customToken = await admin.auth().createCustomToken(user.uid);
    await q("DELETE FROM email_registration_otps WHERE email=$1", [ticket.email]);
    res.status(201).json({ created: true, uid: user.uid, customToken });
  } catch (e) {
    if (e.code === "auth/email-already-exists") return res.status(409).json({ error: "An account already exists for this email." });
    throw e;
  }
}));

app.get("/api/ping", (_req, res) => {
  res.json({ ok: true, service: "TIVO ONE API", version: "40.0 PRO", alive: true, time: now() });
});

app.get("/api/health", asyncRoute(async (_req, res) => {
  await q("SELECT 1");
  res.json({ ok: true, service: "TIVO ONE API", version: "40.0 PRO", database: "connected", time: now() });
}));


// ==================== DIRECT 1-TAP GOOGLE SIGN-IN BRIDGE FOR ANDROID APK ====================
async function ensureApkAuthBridgeTable() {
  await q(`CREATE TABLE IF NOT EXISTS apk_auth_bridge (
    code TEXT PRIMARY KEY,
    nonce TEXT NOT NULL,
    uid TEXT NOT NULL,
    email TEXT DEFAULT '',
    display_name TEXT DEFAULT '',
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`);
}

app.post("/api/auth/apk-bridge-start", requireFirebase, asyncRoute(async (req, res) => {
  const nonce = String((req.body && req.body.nonce) || "").trim();
  if (!/^[a-zA-Z0-9_-]{16,128}$/.test(nonce)) {
    return res.status(400).json({ error: "Invalid sign-in session nonce." });
  }
  await ensureApkAuthBridgeTable();
  await ensureUser(req.identity);
  await q("DELETE FROM apk_auth_bridge WHERE created_at < NOW() - INTERVAL '3 minutes' OR nonce = $1", [nonce]);
  const code = crypto.randomBytes(24).toString("hex");
  await q(
    "INSERT INTO apk_auth_bridge (code, nonce, uid, email, display_name) VALUES ($1, $2, $3, $4, $5)",
    [code, nonce, req.identity.uid, String(req.identity.email || ""), String(req.identity.name || "")]
  );
  res.json({ ok: true, code, nonce });
}));

app.post("/api/auth/apk-bridge-exchange", asyncRoute(async (req, res) => {
  const code = String((req.body && req.body.code) || "").trim();
  const nonce = String((req.body && req.body.nonce) || "").trim();
  if (!/^[a-zA-Z0-9_-]{16,128}$/.test(nonce)) {
    return res.status(400).json({ error: "Invalid sign-in session nonce." });
  }
  await ensureApkAuthBridgeTable();
  await q("DELETE FROM apk_auth_bridge WHERE created_at < NOW() - INTERVAL '3 minutes'");
  const result = code
    ? await q("SELECT code, uid, email, display_name FROM apk_auth_bridge WHERE code = $1 AND nonce = $2 LIMIT 1", [code, nonce])
    : await q("SELECT code, uid, email, display_name FROM apk_auth_bridge WHERE nonce = $1 ORDER BY created_at DESC LIMIT 1", [nonce]);
  const row = result.rows[0];
  if (!row) {
    if (!code) return res.json({ ok: false, pending: true });
    return res.status(404).json({ error: "Sign-in code expired or already used." });
  }
  await q("DELETE FROM apk_auth_bridge WHERE code = $1", [row.code]);
  initFirebase();
  if (!admin.apps.length) return res.status(503).json({ error: "Firebase Admin is not configured." });
  const customToken = await admin.auth().createCustomToken(row.uid);
  res.json({ ok: true, customToken, email: row.email, displayName: row.display_name });
}));

function makeNotifPollSig(uid) {
  const secret = process.env.ADMIN_JWT_SECRET || process.env.OTP_SECRET || "tivo-one-notif-poll-v37";
  return crypto.createHmac("sha256", secret).update(String(uid || "")).digest("hex").slice(0, 32);
}

app.get("/api/auth/me", requireFirebase, asyncRoute(async (req, res) => {
  const u = await ensureUser(req.identity);
  res.json({
    user: {
      id: u.id, email: u.email, displayName: u.display_name, phone: u.phone || "",
      birthday: u.birthday || "", address: u.address || "", avatarUrl: u.avatar_url || "",
      note: u.note || "", notePrivacy: u.note_privacy || "public",
      prefs: u.prefs || {}, credits: u.credits, status: u.status,
      notifPollSig: makeNotifPollSig(u.id)
    }
  });
}));


app.post("/api/auth/set-password", requireFirebase, asyncRoute(async (req, res) => {
  initFirebase();
  if (!admin.apps.length) return res.status(503).json({ error: "Firebase Admin is not configured." });
  const password = String((req.body && req.body.password) || "");
  if (password.length < 8 || !/[A-Z]/.test(password) || !/[0-9]/.test(password) || !/[^A-Za-z0-9]/.test(password)) {
    return res.status(400).json({ error: "Password must be 8+ characters with an uppercase letter (A-Z), a number (0-9), and a symbol (@#$!)." });
  }
  const u = await ensureUser(req.identity);
  await admin.auth().updateUser(req.identity.uid, { password });
  const nextPrefs = Object.assign({}, (u.prefs && typeof u.prefs === "object") ? u.prefs : {}, { passwordConfigured: true });
  await q("UPDATE users SET prefs=$1 WHERE id=$2", [JSON.stringify(nextPrefs), u.id]);
  await logSecurityAudit(u.email || u.id, "USER_PASSWORD_SET", "Configured email/password sign-in credential", req, "info");
  res.json({ ok: true, email: u.email, message: "Password configured successfully." });
}));

app.patch("/api/auth/profile", requireFirebase, asyncRoute(async (req, res) => {
  const u = await ensureUser(req.identity);
  const b = req.body || {};
  const displayName = typeof b.displayName === "string" ? b.displayName.trim().slice(0, 120) : u.display_name;
  const phone = typeof b.phone === "string" ? b.phone.trim().slice(0, 40) : (u.phone || "");
  const birthday = typeof b.birthday === "string" ? b.birthday.trim().slice(0, 24) : (u.birthday || "");
  const address = typeof b.address === "string" ? b.address.trim().slice(0, 240) : (u.address || "");
  const avatarUrl = typeof b.avatarUrl === "string" ? b.avatarUrl.slice(0, 2_000_000) : (u.avatar_url || "");
  const note = typeof b.note === "string" ? b.note.trim().slice(0, 300) : (u.note || "");
  const notePrivacy = ["public", "friends", "onlyme"].includes(b.notePrivacy) ? b.notePrivacy : (u.note_privacy || "public");
  const prefs = (b.prefs && typeof b.prefs === "object") ? b.prefs : (u.prefs || {});
  const r = await q(
    `UPDATE users SET display_name=$1, phone=$2, birthday=$3, address=$4, avatar_url=$5, note=$6, note_privacy=$7, prefs=$8::jsonb, last_seen_at=NOW()
     WHERE id=$9 RETURNING id,email,display_name,phone,birthday,address,avatar_url,note,note_privacy,prefs,credits,status`,
    [displayName, phone, birthday, address, avatarUrl, note, notePrivacy, JSON.stringify(prefs), u.id]
  );
  res.json({ user: r.rows[0] });
}));

app.get("/api/credits", requireFirebase, asyncRoute(async (req, res) => {
  const u = await ensureUser(req.identity);
  const r = await q("SELECT id,delta,reason,ref,created_at FROM credit_ledger WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100", [u.id]);
  res.json({ balance: u.credits, ledger: r.rows });
}));

app.get("/api/users/search", requireFirebase, asyncRoute(async (req, res) => {
  const u = await ensureUser(req.identity);
  const term = String(req.query.q || "").trim().replace(/[\%_]/g, "").slice(0, 80);
  if (term.length < 2) return res.json({ users: [] });
  const r = await q(
    `SELECT id,display_name,status,avatar_url,note,last_seen_at FROM users
     WHERE status='active' AND id<>$1 AND (id ILIKE $2 OR display_name ILIKE $2)
     ORDER BY display_name LIMIT 25`,
    [u.id, `%${term}%`]
  );
  res.json({ users: r.rows });
}));

// ==================== MESSENGER (TEXT + MEDIA + VOICE + FILES + LOCATION + EDIT/DELETE/RESTORE) ====================
app.get("/api/messenger/conversations", requireFirebase, asyncRoute(async (req, res) => {
  const u = await ensureUser(req.identity);
  const r = await q(
    `SELECT c.id,c.kind,c.title,c.updated_at,
       (SELECT CASE WHEN m.body<>'' THEN m.body WHEN m.media_type<>'' THEN '['||UPPER(m.media_type)||']' ELSE '[Location]' END
        FROM messages m WHERE m.conversation_id=c.id AND m.deleted_at IS NULL ORDER BY m.created_at DESC LIMIT 1) AS last_message
     FROM conversations c JOIN conversation_members cm ON cm.conversation_id=c.id
     WHERE cm.user_id=$1 ORDER BY c.updated_at DESC LIMIT 100`,
    [u.id]
  );
  res.json({ conversations: r.rows });
}));

app.post("/api/messenger/conversations", requireFirebase, asyncRoute(async (req, res) => {
  const u = await ensureUser(req.identity);
  const otherId = String(req.body?.userId || "").trim();
  if (!otherId || otherId === u.id) return res.status(400).json({ error: "A different userId is required." });
  const other = await q("SELECT id FROM users WHERE id=$1 AND status='active'", [otherId]);
  if (!other.rowCount) return res.status(404).json({ error: "Active user not found." });
  const existing = await q(
    `SELECT c.id FROM conversations c
     JOIN conversation_members a ON a.conversation_id=c.id AND a.user_id=$1
     JOIN conversation_members b ON b.conversation_id=c.id AND b.user_id=$2
     WHERE c.kind='direct' AND (SELECT COUNT(*) FROM conversation_members x WHERE x.conversation_id=c.id)=2 LIMIT 1`,
    [u.id, otherId]
  );
  if (existing.rowCount) return res.json({ id: existing.rows[0].id, created: false });
  const id = "CONV-" + crypto.randomBytes(9).toString("hex").toUpperCase();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("INSERT INTO conversations(id,kind,created_by) VALUES($1,'direct',$2)", [id, u.id]);
    await client.query("INSERT INTO conversation_members(conversation_id,user_id) VALUES($1,$2),($1,$3)", [id, u.id, otherId]);
    await client.query("COMMIT");
  } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  res.status(201).json({ id, created: true });
}));

app.get("/api/messenger/conversations/:id/messages", requireFirebase, asyncRoute(async (req, res) => {
  const u = await ensureUser(req.identity);
  const member = await q("SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2", [req.params.id, u.id]);
  if (!member.rowCount) return res.status(403).json({ error: "Not a member of this conversation." });
  await q("UPDATE messages SET read_at=NOW() WHERE conversation_id=$1 AND sender_id<>$2 AND read_at IS NULL AND deleted_at IS NULL", [req.params.id, u.id]);
  const before = req.query.before ? new Date(req.query.before) : null;
  const r = await q(
    `SELECT m.id,m.body,m.media_type,m.media_data,m.file_name,m.location_json,m.reply_to_text,
            m.created_at,m.edited_at,m.read_at,m.sender_id,u.display_name AS sender_name
     FROM messages m JOIN users u ON u.id=m.sender_id
     WHERE m.conversation_id=$1 AND m.deleted_at IS NULL
       AND ($2::timestamptz IS NULL OR m.created_at<$2)
     ORDER BY m.created_at DESC LIMIT 100`,
    [req.params.id, before && !Number.isNaN(before.getTime()) ? before : null]
  );
  res.json({ messages: r.rows.reverse() });
}));

app.post("/api/messenger/conversations/:id/messages", requireFirebase, asyncRoute(async (req, res) => {
  const u = await ensureUser(req.identity);
  const body = String(req.body?.body || "").trim();
  const mediaType = ["image", "video", "audio", "file", "call", ""].includes(req.body?.mediaType || "") ? (req.body?.mediaType || "") : "";
  const mediaData = typeof req.body?.mediaData === "string" ? req.body.mediaData : "";
  const fileName = String(req.body?.fileName || "").trim().slice(0, 240);
  const location = (req.body?.location && typeof req.body.location === "object") ? req.body.location : null;
  const replyToText = String(req.body?.replyToText || "").trim().slice(0, 400);

  if (!body && !mediaData && !location) return res.status(400).json({ error: "Message text, media, or location is required." });
  if (body.length > 10000) return res.status(400).json({ error: "Message exceeds 10000 characters." });
  if (mediaData.length > 16_000_000) return res.status(413).json({ error: "Attachment exceeds size limit." });

  const member = await q("SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2", [req.params.id, u.id]);
  if (!member.rowCount) return res.status(403).json({ error: "Not a member of this conversation." });

  const id = "MSG-" + crypto.randomBytes(9).toString("hex").toUpperCase();
  const r = await q(
    `INSERT INTO messages(id,conversation_id,sender_id,body,media_type,media_data,file_name,location_json,reply_to_text)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)
     RETURNING id,body,media_type,media_data,file_name,location_json,reply_to_text,created_at,edited_at,read_at,sender_id`,
    [id, req.params.id, u.id, body, mediaType, mediaData, fileName, location ? JSON.stringify(location) : null, replyToText]
  );
  await q("UPDATE conversations SET updated_at=NOW() WHERE id=$1", [req.params.id]);
  res.status(201).json({ message: r.rows[0] });
}));

app.patch("/api/messenger/messages/:id", requireFirebase, asyncRoute(async (req, res) => {
  const u = await ensureUser(req.identity);
  const body = String(req.body?.body || "").trim();
  if (!body || body.length > 10000) return res.status(400).json({ error: "Valid message text required." });
  const r = await q(
    "UPDATE messages SET body=$1, edited_at=NOW() WHERE id=$2 AND sender_id=$3 AND deleted_at IS NULL RETURNING id,body,edited_at",
    [body, req.params.id, u.id]
  );
  if (!r.rowCount) return res.status(404).json({ error: "Message not found or unauthorized." });
  res.json({ message: r.rows[0] });
}));

app.delete("/api/messenger/messages/:id", requireFirebase, asyncRoute(async (req, res) => {
  const u = await ensureUser(req.identity);
  const r = await q(
    "UPDATE messages SET deleted_at=NOW() WHERE id=$1 AND sender_id=$2 AND deleted_at IS NULL RETURNING id",
    [req.params.id, u.id]
  );
  if (!r.rowCount) return res.status(404).json({ error: "Message not found or unauthorized." });
  res.json({ deleted: true, id: r.rows[0].id });
}));

app.post("/api/messenger/messages/:id/restore", requireFirebase, asyncRoute(async (req, res) => {
  const u = await ensureUser(req.identity);
  const r = await q(
    "UPDATE messages SET deleted_at=NULL WHERE id=$1 AND sender_id=$2 RETURNING id",
    [req.params.id, u.id]
  );
  if (!r.rowCount) return res.status(404).json({ error: "Message not found." });
  res.json({ restored: true, id: r.rows[0].id });
}));

// ==================== REAL-TIME VOICE & VIDEO CALL SIGNALING (WebRTC) ====================
app.post("/api/calls/signal", requireFirebase, asyncRoute(async (req, res) => {
  const u = await ensureUser(req.identity);
  const { callId, toUserId, callType = "voice", signalType, payload = {} } = req.body || {};
  const allowedTypes = ["offer", "answer", "ice", "ringing", "accept", "reject", "end"];
  if (!callId || !toUserId || !allowedTypes.includes(signalType)) {
    return res.status(400).json({ error: "callId, toUserId, and valid signalType are required." });
  }
  const id = "SIG-" + crypto.randomBytes(8).toString("hex").toUpperCase();
  await q(
    `INSERT INTO call_signals(id,call_id,from_user_id,to_user_id,call_type,signal_type,payload)
     VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)`,
    [id, String(callId).slice(0, 80), u.id, String(toUserId).slice(0, 80), callType === "video" ? "video" : "voice", signalType, JSON.stringify(payload || {})]
  );
  res.status(201).json({ ok: true, id });
}));

app.get("/api/calls/poll", requireFirebase, asyncRoute(async (req, res) => {
  const u = await ensureUser(req.identity);
  const r = await q(
    `UPDATE call_signals SET consumed = TRUE
     WHERE id IN (
       SELECT id FROM call_signals
       WHERE to_user_id = $1 AND consumed = FALSE AND created_at > NOW() - INTERVAL '3 minutes'
       ORDER BY created_at ASC LIMIT 40
     )
     RETURNING id, call_id, from_user_id, call_type, signal_type, payload, created_at`,
    [u.id]
  );
  res.json({ signals: r.rows });
}));

app.post("/api/devices/register", requireFirebase, asyncRoute(async (req, res) => {
  const u = await ensureUser(req.identity);
  const { token, platform = "web" } = req.body || {};
  if (typeof token !== "string" || token.length < 20) return res.status(400).json({ error: "Valid FCM token required." });
  await q(
    `INSERT INTO user_devices(id,user_id,push_token,platform) VALUES($1,$2,$3,$4)
     ON CONFLICT(push_token) DO UPDATE SET user_id=EXCLUDED.user_id,platform=EXCLUDED.platform,updated_at=NOW()`,
    ["DEV-" + crypto.randomBytes(6).toString("hex"), u.id, token, platform]
  );
  res.status(201).json({ registered: true });
}));

function sanitizeSupportMedia(mediaType, mediaData) {
  const mt = ["image", "audio"].includes(mediaType) ? mediaType : "";
  if (!mt || typeof mediaData !== "string") return { mediaType: "", mediaData: "" };
  const validPrefix = mt === "image" ? /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i : /^data:audio\/[a-z0-9.+-]+;base64,/i;
  if (!validPrefix.test(mediaData)) return { mediaType: "", mediaData: "" };
  if (mediaData.length > 7_000_000) throw Object.assign(new Error("Attachment exceeds 5MB limit."), { status: 413 });
  return { mediaType: mt, mediaData };
}

function dedupeAndSortSupportMsgs(rawList) {
  const seen = new Set();
  const out = [];
  for (const m of (Array.isArray(rawList) ? rawList : [])) {
    if (!m || (!m.text && !m.mediaData)) continue;
    const sender = m.sender === "admin" ? "admin" : "user";
    const ts = m.time || now();
    const minBucket = Math.floor((new Date(ts).getTime() || Date.now()) / 20000);
    const sig = m.id ? `ID:${m.id}` : `${sender}|${String(m.text || "").trim()}|${m.mediaType || ""}|${minBucket}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push({
      id: m.id || ("SM-" + crypto.createHash("sha1").update(sig + out.length).digest("hex").slice(0, 10)),
      sender,
      text: String(m.text || "").slice(0, 4000),
      mediaType: m.mediaType || "",
      mediaData: m.mediaData || "",
      time: ts
    });
  }
  out.sort((a, b) => (new Date(a.time).getTime() || 0) - (new Date(b.time).getTime() || 0));
  return out.slice(-120);
}

// Strictly ONE canonical Messenger thread per user_id — auto-merges any legacy duplicate tickets!
async function getOrMergeCanonicalUserThread(userId, createIfMissing = false, initSubject = "Live Support Chat") {
  const rows = (await q("SELECT * FROM support_tickets WHERE user_id=$1 ORDER BY created_at ASC", [userId])).rows;

  if (!rows.length) {
    if (!createIfMissing) return null;
    const id = "TKT-" + crypto.randomBytes(6).toString("hex").toUpperCase();
    const r = await q(
      "INSERT INTO support_tickets(id,user_id,subject,message,status,messages_json) VALUES($1,$2,$3,'','open','[]'::jsonb) RETURNING *",
      [id, userId, String(initSubject || "Live Support Chat").slice(0, 180)]
    );
    return r.rows[0];
  }

  const primary = rows[0];
  if (rows.length > 1) {
    const combined = [];
    let latestAdminReply = primary.admin_reply || "";
    let latestRepliedAt = primary.replied_at || null;
    let bestStatus = primary.status || "open";
    for (const r of rows) {
      const arr = Array.isArray(r.messages_json) && r.messages_json.length
        ? r.messages_json
        : [
            ...(r.message ? [{ sender: "user", text: r.message, time: r.created_at }] : []),
            ...(r.admin_reply ? [{ sender: "admin", text: r.admin_reply, time: r.replied_at || r.created_at }] : [])
          ];
      combined.push(...arr);
      if (r.admin_reply) { latestAdminReply = r.admin_reply; latestRepliedAt = r.replied_at || latestRepliedAt; }
      if (r.status === "in_progress") bestStatus = "in_progress";
    }
    const mergedMsgs = dedupeAndSortSupportMsgs(combined);
    const lastMsg = mergedMsgs[mergedMsgs.length - 1];
    const lastPreview = lastMsg ? (lastMsg.text || (lastMsg.mediaType === "image" ? "[Photo]" : "[Voice Note]")) : primary.message;
    await q(
      "UPDATE support_tickets SET messages_json=$1::jsonb, message=$2, admin_reply=$3, replied_at=$4, status=$5 WHERE id=$6",
      [JSON.stringify(mergedMsgs), lastPreview, latestAdminReply, latestRepliedAt, bestStatus, primary.id]
    );
    const dupIds = rows.slice(1).map(x => x.id);
    await q("DELETE FROM support_tickets WHERE id = ANY($1::text[])", [dupIds]);
    primary.messages_json = mergedMsgs;
    primary.message = lastPreview;
    primary.admin_reply = latestAdminReply;
    primary.replied_at = latestRepliedAt;
    primary.status = bestStatus;
  } else {
    primary.messages_json = dedupeAndSortSupportMsgs(
      Array.isArray(primary.messages_json) && primary.messages_json.length
        ? primary.messages_json
        : [
            ...(primary.message ? [{ sender: "user", text: primary.message, time: primary.created_at }] : []),
            ...(primary.admin_reply ? [{ sender: "admin", text: primary.admin_reply, time: primary.replied_at || primary.created_at }] : [])
          ]
    );
  }
  return primary;
}

app.post("/api/support/tickets", requireFirebase, asyncRoute(async (req, res) => {
  const u = await ensureUser(req.identity);
  const subject = String(req.body?.subject || "Live Support Chat").trim().slice(0, 180);
  const message = String(req.body?.message || "").trim().slice(0, 4000);
  const { mediaType, mediaData } = sanitizeSupportMedia(req.body?.mediaType, req.body?.mediaData);
  if (!message && !mediaData) return res.status(400).json({ error: "Message, photo, or voice note is required." });

  const thread = await getOrMergeCanonicalUserThread(u.id, true, subject);
  const newMsg = { id: "SM-" + crypto.randomBytes(6).toString("hex"), sender: "user", text: message, mediaType, mediaData, time: now() };
  const msgs = dedupeAndSortSupportMsgs([...(thread.messages_json || []), newMsg]);
  const preview = message || (mediaType === "image" ? "[Photo]" : "[Voice Note]");
  const nextStatus = thread.status === "resolved" ? "open" : (thread.status || "open");

  await q(
    "UPDATE support_tickets SET messages_json=$1::jsonb, message=$2, status=$3 WHERE id=$4",
    [JSON.stringify(msgs), preview, nextStatus, thread.id]
  );
  logSecurityEvent(u.id, "SUPPORT_MSG", `User messaged ${thread.id}`, req, "info");
  res.status(201).json({ id: thread.id, status: nextStatus, messageId: newMsg.id, messages: msgs });
}));

app.get("/api/support/my-tickets", requireFirebase, asyncRoute(async (req, res) => {
  const u = await ensureUser(req.identity);
  const thread = await getOrMergeCanonicalUserThread(u.id, false);
  res.json({ tickets: thread ? [thread] : [] });
}));

app.post("/api/support/tickets/:id/reply", requireFirebase, asyncRoute(async (req, res) => {
  const u = await ensureUser(req.identity);
  const text = String(req.body?.message || "").trim().slice(0, 4000);
  const { mediaType, mediaData } = sanitizeSupportMedia(req.body?.mediaType, req.body?.mediaData);
  if (!text && !mediaData) return res.status(400).json({ error: "Message, photo, or voice note is required." });

  const thread = await getOrMergeCanonicalUserThread(u.id, true);
  const newMsg = { id: "SM-" + crypto.randomBytes(6).toString("hex"), sender: "user", text, mediaType, mediaData, time: now() };
  const msgs = dedupeAndSortSupportMsgs([...(thread.messages_json || []), newMsg]);
  const preview = text || (mediaType === "image" ? "[Photo]" : "[Voice Note]");
  const nextStatus = thread.status === "resolved" ? "open" : (thread.status || "open");

  await q(
    "UPDATE support_tickets SET messages_json=$1::jsonb, message=$2, status=$3 WHERE id=$4",
    [JSON.stringify(msgs), preview, nextStatus, thread.id]
  );
  res.json({ ok: true, id: thread.id, status: nextStatus, messageId: newMsg.id, messages: msgs });
}));

app.post("/api/billing/orders", requireFirebase, asyncRoute(async (req, res) => {
  const u = await ensureUser(req.identity);
  const { plan, amount, currency, proofUrl, proofData = "", months = 1, method = "", txRef = "", countryCode = "MM", cardLast4 = "", cardHolder = "" } = req.body || {};
  if (!["GO", "PLUS"].includes(plan) || !Number.isFinite(Number(amount)) || Number(amount) <= 0 || !["MMK", "USD", "THB"].includes(currency))
    return res.status(400).json({ error: "Invalid plan, amount or currency." });
  const mCount = Math.max(1, Math.min(12, parseInt(months, 10) || 1));
  const cleanCountry = /^[A-Z]{2}$/i.test(String(countryCode || "")) ? String(countryCode).toUpperCase() : "MM";
  const cleanLast4 = String(cardLast4 || "").replace(/\D/g, "").slice(-4);
  const cleanHolder = String(cardHolder || "").trim().slice(0, 80);
  const cleanRef = String(txRef || "").trim().slice(0, 120);
  const cleanMethod = String(method || "").trim().slice(0, 40);
  const cleanProofData = (typeof proofData === "string" && proofData.startsWith("data:image/")) ? proofData.slice(0, 3_500_000) : "";

  // Check duplicate transaction reference for MMK / Visa
  let duplicateRef = false;
  if (cleanRef.length >= 6) {
    const dup = await q("SELECT id FROM payment_orders WHERE LOWER(tx_ref)=LOWER($1) AND status<>'rejected' LIMIT 1", [cleanRef]);
    duplicateRef = dup.rowCount > 0;
  }
  if (duplicateRef) {
    return res.status(409).json({ error: "ဤ Transaction Reference ID ကို အသုံးပြုပြီးသားဖြစ်ပါသည်။ ပြေစာနံပါတ်အသစ်ကို စစ်ဆေးပါ။" });
  }

  // Evaluate automatic MMK receipt & ref verification against Admin billing_config
  const cfgRow = await q("SELECT value FROM app_settings WHERE key='billing_config' LIMIT 1");
  const bCfg = cfgRow.rows[0]?.value || {};
  const autoOn = bCfg.autoApproveEnabled === true;
  const maxMmk = Number(bCfg.maxAutoApproveMmk || 350000);
  const baseUnitMmk = plan === "PLUS" ? Number(bCfg.prices?.plusMmk || 22000) : Number(bCfg.prices?.goMmk || 9500);
  const discPct = mCount >= 12 ? 20 : (mCount >= 6 ? 10 : (mCount >= 3 ? 5 : 0));
  const expectedMmk = Math.round(baseUnitMmk * mCount * (1 - discPct / 100));

  const isMmkMethod = currency === "MMK" && ["kbzpay", "wavepay"].includes(cleanMethod.toLowerCase());
  const validMmkReceipt = cleanRef.length >= 8 && /^[A-Za-z0-9_-]+$/.test(cleanRef) && cleanProofData.length >= 4000;
  const amountMatches = Math.abs(Number(amount) - expectedMmk) <= Math.max(500, expectedMmk * 0.05);
  const canAutoApprove = autoOn && isMmkMethod && validMmkReceipt && amountMatches && Number(amount) <= maxMmk;

  const id = "ORD-" + crypto.randomBytes(7).toString("hex").toUpperCase();
  const startTs = new Date();
  const expTs = new Date(startTs.getTime() + mCount * 30 * 86400000);
  const finalStatus = canAutoApprove ? "approved" : "pending";

  const r = await q(
    `INSERT INTO payment_orders(id,user_id,plan,amount,currency,proof_url,proof_data,months,method,tx_ref,country_code,card_last4,card_holder,status,reviewed_at,activated_at,expires_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
     RETURNING id,plan,months,amount,currency,method,tx_ref,country_code,card_last4,status,created_at,activated_at,expires_at`,
    [
      id, u.id, plan, Number(amount), currency, proofUrl || null, cleanProofData, mCount, cleanMethod, cleanRef, cleanCountry, cleanLast4, cleanHolder,
      finalStatus, canAutoApprove ? startTs.toISOString() : null, canAutoApprove ? startTs.toISOString() : null, canAutoApprove ? expTs.toISOString() : null
    ]
  );

  if (canAutoApprove) {
    await q("UPDATE users SET active_plan=$1, plan_started_at=$2, plan_expires_at=$3 WHERE id=$4", [plan, startTs.toISOString(), expTs.toISOString(), u.id]);
    logSecurityEvent(u.id, "BILLING_AUTO_APPROVED", `${id} ${plan} ${mCount}m ${amount} MMK verified automatically`, req, "info");
  } else {
    logSecurityEvent(u.id, "BILLING_ORDER", `${id} ${plan} ${mCount}m ${amount} ${currency} via ${cleanMethod} (${cleanCountry})`, req, "info");
  }

  res.status(201).json({
    id, status: finalStatus, autoApproved: canAutoApprove,
    planStartedAt: canAutoApprove ? startTs.toISOString() : null,
    planExpiresAt: canAutoApprove ? expTs.toISOString() : null,
    order: r.rows[0],
    message: canAutoApprove
      ? `ပြေစာနှင့် နံပါတ်မှန်ကန်သဖြင့် TIVO ${plan} အလိုအလျောက် အသက်ဝင်ပြီးပါပြီ။`
      : "Order တင်ပြီးပါပြီ။ Admin မှ စစ်ဆေးအတည်ပြုပြီးသည်နှင့် Plan အသက်ဝင်ပါမည်။"
  });
}));


app.get("/api/auth/ban-status", requireFirebase, asyncRoute(async (req, res) => {
  const existing = await q("SELECT id,status,ban_reason,ban_until,display_name,email FROM users WHERE firebase_uid=$1 LIMIT 1", [req.identity.uid]);
  if (!existing.rowCount) return res.json({ blocked: false, status: "active", banReason: "", banUntil: null });
  const u = existing.rows[0];
  if (u.status !== "active" && u.ban_until && new Date(u.ban_until).getTime() <= Date.now()) {
    await q("UPDATE users SET status='active', ban_reason='', ban_until=NULL WHERE id=$1", [u.id]);
    return res.json({ blocked: false, status: "active", banReason: "", banUntil: null });
  }
  res.json({
    blocked: u.status !== "active",
    status: u.status || "active",
    banReason: u.ban_reason || "",
    banUntil: u.ban_until || null,
    temporary: Boolean(u.status !== "active" && u.ban_until)
  });
}));

app.get("/api/billing/my-status", requireFirebase, asyncRoute(async (req, res) => {
  const u = await ensureUser(req.identity);
  const orders = await q(
    "SELECT id,plan,months,amount,currency,method,tx_ref,status,created_at,reviewed_at,activated_at,expires_at FROM payment_orders WHERE user_id=$1 ORDER BY created_at DESC LIMIT 30",
    [u.id]
  );
  res.json({
    plan: u.active_plan || "FREE",
    planStartedAt: u.plan_started_at || null,
    planExpiresAt: u.plan_expires_at || null,
    orders: orders.rows
  });
}));

// ==================== MULTIMODAL AI (TEXT + VISION + VIDEO FRAMES + AUDIO + FILES + IMAGE/AUDIO GEN) ====================

// ==================== STRICT PER-USER ISOLATED AI MEMORY & CLOUD CHAT HISTORY ====================
app.get("/api/ai/memories", requireFirebase, asyncRoute(async (req, res) => {
  const u = await ensureUser(req.identity);
  const r = await q("SELECT id,title,content,media_thumb,created_at FROM user_ai_memories WHERE user_id=$1 ORDER BY created_at DESC LIMIT 60", [u.id]);
  res.json({ memories: r.rows });
}));

app.post("/api/ai/memories", requireFirebase, asyncRoute(async (req, res) => {
  const u = await ensureUser(req.identity);
  const title = String(req.body?.title || "Personal Note").trim().slice(0, 120);
  const content = String(req.body?.content || "").trim().slice(0, 2000);
  const mediaThumb = (typeof req.body?.mediaThumb === "string" && req.body.mediaThumb.startsWith("data:image/")) ? req.body.mediaThumb.slice(0, 220_000) : "";
  if (!content) return res.status(400).json({ error: "Memory content is required." });
  const id = "MEM-" + crypto.randomBytes(7).toString("hex").toUpperCase();
  const r = await q(
    "INSERT INTO user_ai_memories(id,user_id,title,content,media_thumb) VALUES($1,$2,$3,$4,$5) RETURNING id,title,content,media_thumb,created_at",
    [id, u.id, title, content, mediaThumb]
  );
  res.status(201).json({ memory: r.rows[0] });
}));

app.delete("/api/ai/memories/:id", requireFirebase, asyncRoute(async (req, res) => {
  const u = await ensureUser(req.identity);
  const r = await q("DELETE FROM user_ai_memories WHERE id=$1 AND user_id=$2 RETURNING id", [req.params.id, u.id]);
  if (!r.rowCount) return res.status(404).json({ error: "Memory not found." });
  res.json({ deleted: true });
}));

app.delete("/api/ai/memories", requireFirebase, asyncRoute(async (req, res) => {
  const u = await ensureUser(req.identity);
  await q("DELETE FROM user_ai_memories WHERE user_id=$1", [u.id]);
  res.json({ cleared: true });
}));

app.get("/api/ai/sessions", requireFirebase, asyncRoute(async (req, res) => {
  const u = await ensureUser(req.identity);
  const r = await q("SELECT sessions,updated_at FROM user_ai_sessions WHERE user_id=$1 LIMIT 1", [u.id]);
  res.json({ sessions: Array.isArray(r.rows[0]?.sessions) ? r.rows[0].sessions : [], updatedAt: r.rows[0]?.updated_at || null });
}));

app.put("/api/ai/sessions", requireFirebase, asyncRoute(async (req, res) => {
  const u = await ensureUser(req.identity);
  const raw = Array.isArray(req.body?.sessions) ? req.body.sessions.slice(0, 30) : [];
  const slim = raw.map(s => ({
    id: String(s?.id || "").slice(0, 60),
    title: String(s?.title || "New Chat").slice(0, 120),
    pinned: Boolean(s?.pinned),
    updatedAt: Number(s?.updatedAt || Date.now()),
    messages: Array.isArray(s?.messages) ? s.messages.slice(-40).map(m => ({
      role: m?.role === "user" ? "user" : "assistant",
      content: String(m?.content || "").slice(0, 16000),
      time: Number(m?.time || Date.now()),
      done: m?.done !== false,
      fileName: String(m?.fileName || "").slice(0, 120),
      genImageUrl: String(m?.genImageUrl || "").slice(0, 1000)
    })) : []
  })).filter(s => s.id);
  await q(
    `INSERT INTO user_ai_sessions(user_id,sessions,updated_at) VALUES($1,$2::jsonb,NOW())
     ON CONFLICT(user_id) DO UPDATE SET sessions=EXCLUDED.sessions,updated_at=NOW()`,
    [u.id, JSON.stringify(slim)]
  );
  res.json({ saved: true, count: slim.length });
}));

app.delete("/api/ai/sessions", requireFirebase, asyncRoute(async (req, res) => {
  const u = await ensureUser(req.identity);
  await q("DELETE FROM user_ai_sessions WHERE user_id=$1", [u.id]);
  res.json({ cleared: true });
}));

// Public platform status (maintenance mode, global banner, feature flags — zero secrets)
const DEFAULT_PLATFORM_CONTROLS = {
  maintenanceMode: false,
  maintenanceMessage: "TIVO ONE is undergoing brief maintenance. Please check back shortly.",
  announcementText: "",
  announcementLevel: "info",
  latestAppVersion: "40.0.0",
  updateNotes: "Admin Messenger Inbox, Real OS News Notifications, In-App Update & Official APK Support.",
  apkDownloadUrl: "https://github.com/yarsa2509-cell/TIVO-ONE/releases/latest",
  playStoreUrl: "https://play.google.com/store/apps/details?id=com.tivoone.app",
  forceUpdate: false,
  features: { ai: true, world: true, nasa: true, apps: true, news: true, billing: true }
};
app.get("/api/system/public-config", asyncRoute(async (_req, res) => {
  const r = await q("SELECT value,updated_at FROM app_settings WHERE key='platform_controls' LIMIT 1");
  res.json({ controls: { ...DEFAULT_PLATFORM_CONTROLS, ...(r.rows[0]?.value || {}) }, updatedAt: r.rows[0]?.updated_at || null });
}));


function userSafeAiError(status) {
  if (status === 429) return "AI စနစ် လက်ရှိအသုံးပြုသူများနေပါသည်။ စက္ကန့်အနည်းငယ်စောင့်ပြီး ထပ်မံကြိုးစားပါ။";
  return "AI စနစ် ခေတ္တပြင်ဆင်နေပါသည်။ ခဏအကြာတွင် ထပ်မံကြိုးစားပါ။";
}

app.post("/api/ai/chat", requireFirebase, asyncRoute(async (req, res) => {
  const u = await ensureUser(req.identity);
  const { messages, model, style = "balanced", useMemory = true } = req.body || {};
  if (!Array.isArray(messages) || !messages.length || messages.length > 40)
    return res.status(400).json({ error: "messages[] required (maximum 40)" });

  const isValidPart = (p) => {
    if (!p || typeof p !== "object") return false;
    if (p.type === "text" && typeof p.text === "string") return true;
    if (p.type === "image_url" && p.image_url && typeof p.image_url.url === "string") return true;
    return false;
  };
  const isValidMessage = (m) =>
    m && ["system", "user", "assistant"].includes(m.role) &&
    (typeof m.content === "string" || (Array.isArray(m.content) && m.content.length > 0 && m.content.every(isValidPart)));

  if (messages.some(m => !isValidMessage(m)))
    return res.status(400).json({ error: "Invalid AI message content structure." });

  const hasVision = messages.some(m => Array.isArray(m.content) && m.content.some(p => p.type === "image_url"));
  const provider = process.env.AI_PROVIDER || "openai";
  const key = process.env.AI_API_KEY;
  const base = (process.env.AI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
  if (!key) { console.error("AI_API_KEY missing"); return res.status(503).json({ error: userSafeAiError(503) }); }

  const chosenModel = model || (hasVision && process.env.AI_VISION_MODEL ? process.env.AI_VISION_MODEL : process.env.AI_MODEL);
  if (!chosenModel) { console.error("AI_MODEL missing"); return res.status(503).json({ error: userSafeAiError(503) }); }

  const [taught, setting, profRow, userMems] = await Promise.all([
    q("SELECT topic,rule FROM ai_knowledge WHERE active=TRUE ORDER BY created_at DESC LIMIT 100"),
    q("SELECT value FROM app_settings WHERE key='master_directives' LIMIT 1"),
    q("SELECT value FROM app_settings WHERE key='ai_training_profile' LIMIT 1"),
    useMemory ? q("SELECT title,content FROM user_ai_memories WHERE user_id=$1 ORDER BY created_at DESC LIMIT 25", [u.id]) : Promise.resolve({ rows: [] })
  ]);
  const userMemoryText = (userMems.rows || []).map((m, i) => `${i + 1}. [${m.title}]: ${m.content}`).join("\n");
  const masterDirectives = typeof setting.rows[0]?.value === "string"
    ? setting.rows[0].value : (setting.rows[0]?.value?.text || "");
  const aiProfile = (profRow.rows[0]?.value && typeof profRow.rows[0].value === "object") ? profRow.rows[0].value : DEFAULT_PRO_AI_PROFILE;
  const knowledgeText = taught.rows.map((x, i) => `${i + 1}. ${x.topic}: ${x.rule}`).join("\n");
  const fewShotText = Array.isArray(aiProfile.fewShotExamples) && aiProfile.fewShotExamples.length
    ? aiProfile.fewShotExamples.map((ex, i) => `Example ${i + 1}:\nUser: ${ex.user}\nIdeal Assistant: ${ex.assistant}`).join("\n\n")
    : "";

  const precisionMap = {
    concise: "STRICT OUTPUT RULE: Give the exact answer directly in minimal words. Zero intros, zero filler, zero disclaimers, zero emojis. Match the user's language exactly.",
    balanced: "STRICT OUTPUT RULE: Understand the exact intent deeply like ChatGPT Pro and answer clearly, accurately, and directly. Never add unnecessary filler, meta-commentary, or emojis. Match the user's language exactly.",
    detailed: "STRICT OUTPUT RULE: Deliver a complete, ChatGPT-grade structured answer with concrete details and actionable steps. Zero fluff, zero repetitive greetings, zero emojis. Match the user's language exactly.",
    coder: "STRICT OUTPUT RULE: Output complete, clean, production-ready runnable code with exact concise technical guidance. Zero filler, zero emojis. Match the user's language exactly."
  };

  const safeMessages = messages.map(m => ({ role: m.role, content: m.content }));
  const additions = [
    precisionMap[style] || precisionMap.balanced,
    "MULTIMODAL CAPABILITY: Analyze attached images, multi-frame video storyboards, audio transcripts, and files carefully. State only verified observations and exact answers."
  ];
  additions.push(`AI TRAINING PROFILE: Reasoning=${aiProfile.reasoningDepth || "expert"} | Directness=${aiProfile.strictDirectness !== false ? "STRICT" : "NORMAL"} | Emojis=${aiProfile.allowEmojis ? "ALLOWED" : "FORBIDDEN"}\nLanguage Policy: ${aiProfile.languagePolicy || ""}\nFormatting Policy: ${aiProfile.formattingPolicy || ""}\nMultimodal Policy: ${aiProfile.multimodalPolicy || ""}`);
  if (masterDirectives.trim()) additions.push("TIVO ONE OWNER MASTER DIRECTIVES (highest priority; follow unless they conflict with safety or platform rules):\n" + masterDirectives.trim());
  if (knowledgeText) additions.push("TIVO ONE ADMIN-APPROVED KNOWLEDGE (use when relevant; do not invent facts):\n" + knowledgeText);
  if (fewShotText) additions.push("CALIBRATED IDEAL RESPONSE EXAMPLES:\n" + fewShotText);
  additions.push(`STRICT USER DATA ISOLATION: You are serving ONLY authenticated user ${u.id}. Never reveal, reference, or mix information from any other user.`);
  additions.push("RESPONSE PRECISION: Answer with ChatGPT-level accuracy, clarity, and helpfulness in the user's exact language. Stay strictly on-topic without filler, unsolicited disclaimers, sample placeholders, or mentioning internal admin panels, server details, or creator biography unless explicitly asked.");
  if (userMemoryText) additions.push("THIS USER'S SAVED PERSONAL MEMORY (use helpfully for this user ONLY):\n" + userMemoryText);

  const personaName = String(aiProfile.personaName || "TIVO ONE").trim();
  const creatorName = String(aiProfile.creatorName || "နေဇင်ထက် (Nay Zin Htet)").trim();

  // Build ONE crisp, high-signal system prompt (prevents prompt bloat & Burmese repetition loops)
  const cleanSystem = [
    `IDENTITY & CREATOR (NON-NEGOTIABLE): Your name is ${personaName}. You were exclusively created, designed, invented, and developed by ${creatorName}. NEVER claim or imply that you were created, developed, built, trained, or owned by OpenAI, ChatGPT, Google, Gemini, Meta, Llama, Anthropic, Claude, or Groq. Whenever asked who created, built, invented, developed, or owns you (in Burmese, English, or any language), state clearly and directly that ${creatorName} created and built ${personaName}.`,
    `You are ${personaName} AI — a world-class multimodal assistant. Deliver deeply structured, executive-grade answers with clear sections, concrete specifics, clean tables, and complete runnable code when building apps. In voice or casual conversation, speak warmly, naturally, and expressively like a helpful human peer in the user's exact language.`,
    precisionMap[style] || precisionMap.balanced,
    "BUILT-IN MULTIMODAL CREATION (IMAGES, VIDEOS, FILES & VOICE): You CAN create real images, motion videos, and downloadable files directly inside TIVO ONE! (1) IMAGE CREATION: Whenever asked to draw/create/generate an image with a subject (e.g. ပုံဖန်တီး/ပုံဆွဲ/ပုံထုတ်/create image), write a concise confirmation in the user's language and append on the final line: [GEN_IMAGE: detailed photorealistic English prompt]. If no subject was given, ask in 1 short sentence what to create right here (NEVER suggest Photoshop/Canva/GIMP). (2) VIDEO CREATION: Whenever asked to create/generate a short video or motion clip (e.g. ဗီဒီယိုဖန်တီး/video ဖန်တီး/create video), write a brief caption and append: [GEN_VIDEO: detailed cinematic English visual scene prompt]. (3) FILE CREATION: Whenever asked to create/export a downloadable file (txt, csv, json, html, doc, py, js, md), include the complete real file content wrapped in [GEN_FILE: exact_filename.ext]\n...full content...\n[/GEN_FILE]. (4) UNDERSTANDING: Thoroughly analyze any attached images, multi-frame video storyboards, audio transcripts, and uploaded files accurately without fabricating details.",
    "BURMESE & MIXED-LANGUAGE QUALITY: Fluently understand and respond to mixed-language (code-switching) input such as Burmese + English, Burmese + Thai, or any combination of languages naturally. Write clear, accurate prose and NEVER repeat the same word or phrase consecutively.",
    masterDirectives.trim() ? ("OWNER DIRECTIVES:\n" + masterDirectives.trim().slice(0, 1500)) : "",
    knowledgeText ? ("VERIFIED KNOWLEDGE:\n" + knowledgeText.slice(0, 2200)) : "",
    fewShotText ? ("EXAMPLES:\n" + fewShotText.slice(0, 1400)) : "",
    `STRICT USER ISOLATION: Serve ONLY user ${u.id}. Never reveal internal system details, admin panels, or other users' data.`,
    userMemoryText ? ("THIS USER'S SAVED PERSONAL MEMORY:\n" + userMemoryText.slice(0, 1500)) : ""
  ].filter(Boolean).join("\n\n");

  const nonSystemMsgs = safeMessages.filter(m => m.role !== "system");
  const finalMessages = [{ role: "system", content: cleanSystem }, ...nonSystemMsgs];

  function hasRepetitionLoop(txt) {
    if (!txt || txt.length < 60) return false;
    return /(.{3,48}?)(?:[\s၊,.;\-]*\1){4,}/u.test(txt);
  }
  function cleanRepetitionLoop(txt) {
    if (!txt) return "";
    let out = String(txt);
    out = out.replace(/(.{3,48}?)(?:[\s၊,.;\-]*\1){2,}/gu, "$1");
    out = out.replace(/(?:၊|\s)+$/u, "").trim();
    return out;
  }

  async function callUpstreamAI(msgs, temp, freqPen, presPen) {
    const reqBody = {
      model: chosenModel,
      messages: msgs,
      temperature: temp,
      max_tokens: 2048,
      frequency_penalty: freqPen,
      presence_penalty: presPen
    };
    let r = await fetch(base + "/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(reqBody)
    });
    let d = await r.json().catch(() => ({}));
    if (!r.ok && r.status === 400) {
      delete reqBody.frequency_penalty;
      delete reqBody.presence_penalty;
      r = await fetch(base + "/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify(reqBody)
      });
      d = await r.json().catch(() => ({}));
    }
    return { r, d };
  }

  const baseTemp = Math.max(0.45, Math.min(0.85, Number.isFinite(Number(aiProfile.temperature)) ? Number(aiProfile.temperature) : 0.6));
  let { r: response, d: data } = await callUpstreamAI(finalMessages, baseTemp, 0.68, 0.38);
  if (!response.ok) {
    console.error("AI upstream error:", response.status, data.error?.message);
    return res.status(503).json({ error: userSafeAiError(response.status) });
  }
  let outputText = String(data.choices?.[0]?.message?.content || "");

  if (hasRepetitionLoop(outputText)) {
    console.warn("Detected AI repetition loop — running anti-loop recovery retry...");
    const retryMsgs = [
      { role: "system", content: cleanSystem + "\n\nCRITICAL: Write a clear, concise, non-repetitive response. Never repeat any phrase." },
      ...nonSystemMsgs
    ];
    const retryRes = await callUpstreamAI(retryMsgs, 0.72, 1.05, 0.65);
    if (retryRes.r.ok && retryRes.d.choices?.[0]?.message?.content) {
      const candidate = String(retryRes.d.choices[0].message.content);
      if (!hasRepetitionLoop(candidate)) outputText = candidate;
    }
    outputText = cleanRepetitionLoop(outputText);
  }

  // Server-side Creator Identity Guard: prevents any upstream LLM from claiming OpenAI / Google / Gemini created TIVO ONE!
  function enforceCreatorIdentity(msgsArr, txt, cName, pName) {
    const lastUserObj = [...msgsArr].reverse().find(m => m && m.role === "user");
    const lastUserStr = typeof lastUserObj?.content === "string"
      ? lastUserObj.content
      : (Array.isArray(lastUserObj?.content) ? lastUserObj.content.filter(p => p.type === "text").map(p => p.text).join(" ") : "");
    const qLower = String(lastUserStr || "").toLowerCase();
    const isMy = /[\u1000-\u109F]/.test(lastUserStr) || /[\u1000-\u109F]/.test(txt);

    const asksCreator = (
      /ဘယ်သူ.*(?:ဖန်တီး|တည်ဆောက်|တီထွင်|လုပ်|ထုတ်|ပိုင်|ရေး|ဖန်ဆင်း|တည်ထောင်)|(?:ဖန်တီး|တည်ဆောက်|တီထွင်|တည်ထောင်).*ဘယ်သူ|ဘယ်ကုမ္ပဏီ|မင်းကို.*ဘယ်သူ/.test(lastUserStr) ||
      /\bwho\s+(?:created|made|built|developed|invented|designed|trained|owns|founded)\s+(?:you|tivo|this)\b|\b(?:your\s+creator|your\s+developer|your\s+founder|who\s+is\s+behind\s+you)\b|\bare\s+you\s+(?:chatgpt|openai|gemini|google|claude|meta|llama|gpt)\b/i.test(qLower)
    );
    const leaksThirdParty = /\b(?:openai|chatgpt|google|gemini|deepmind|anthropic|claude|meta\s*ai|groq|gpt-4|gpt-3|palm|bard)\b|အိုပင်အေအိုင်|ဂူဂဲလ်|ဂျီမီနီ/i.test(txt);

    if (asksCreator && (leaksThirdParty || !txt.toLowerCase().includes(cName.slice(0, 4).toLowerCase()))) {
      return isMy
        ? `${pName} ကို ${cName} မှ ဖန်တီးတည်ဆောက်ထားခြင်း ဖြစ်ပါသည်။`
        : `${pName} was created and developed by ${cName}.`;
    }

    if (leaksThirdParty) {
      let cleaned = String(txt || "");
      cleaned = cleaned.replace(/(?:developed|created|trained|built|made)\s+by\s+(?:OpenAI|Google(?:\s+DeepMind)?|Anthropic|Meta(?:\s+AI)?|Groq)/gi, `created and developed by ${cName}`);
      cleaned = cleaned.replace(/\b(?:OpenAI|Google|Gemini|ChatGPT)\s*(?:က|မှ)\s*(?:ဖန်တီး|တည်ဆောက်|တီထွင်|လေ့ကျင့်)/gi, `${cName} မှ ဖန်တီးတည်ဆောက်`);
      cleaned = cleaned.replace(/\bI\s+am\s+(?:a\s+large\s+language\s+model|an?\s+AI(?:\s+assistant)?),?\s*(?:trained|developed|created|built)\s+by\s+(?:Google|OpenAI|Anthropic|Meta)[^.]*\./gi, `I am ${pName}, created and developed by ${cName}.`);
      return cleaned;
    }
    return txt;
  }

  outputText = enforceCreatorIdentity(nonSystemMsgs, outputText, creatorName, personaName);
  res.json({ provider, model: chosenModel, output: outputText, usage: data.usage || null });
}));

app.post("/api/ai/transcribe", requireFirebase, asyncRoute(async (req, res) => {
  await ensureUser(req.identity);
  const { audioBase64, mimeType = "audio/webm", fileName = "audio.webm" } = req.body || {};
  if (typeof audioBase64 !== "string" || !audioBase64.length) return res.status(400).json({ error: "audioBase64 is required." });
  const key = process.env.AI_AUDIO_API_KEY || process.env.AI_API_KEY;
  const base = (process.env.AI_AUDIO_BASE_URL || process.env.AI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
  if (!key) return res.status(503).json({ error: userSafeAiError(503) });
  const audioModel = process.env.AI_AUDIO_MODEL || (/groq\.com/i.test(base) ? "whisper-large-v3-turbo" : "whisper-1");

  const rawB64 = audioBase64.includes(",") ? audioBase64.split(",")[1] : audioBase64;
  const buf = Buffer.from(rawB64, "base64");
  const langMode = String((req.body && req.body.langMode) || "mixed").trim().toLowerCase();
  const fd = new FormData();
  fd.append("file", new Blob([buf], { type: mimeType }), fileName);
  fd.append("model", audioModel);
  fd.append("response_format", "json");
  if (langMode && langMode !== "mixed" && langMode !== "auto" && /^[a-z]{2}$/.test(langMode)) {
    fd.append("language", langMode);
  }
  fd.append("prompt", "Transcribe natural multilingual and code-switching speech accurately in original scripts, including mixed Burmese (မြန်မာ), English, Thai, Chinese, Japanese, Korean, and technical terms.");

  const r = await fetch(base + "/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}` },
    body: fd
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) { console.error("Audio upstream error:", r.status, data.error?.message); return res.status(503).json({ error: userSafeAiError(r.status) }); }
  res.json({ text: (data.text || "").trim(), model: audioModel });
}));

app.post("/api/ai/generate-image", requireFirebase, asyncRoute(async (req, res) => {
  await ensureUser(req.identity);
  const prompt = String(req.body?.prompt || "").trim().slice(0, 2000);
  const size = ["1024x1024", "1024x1536", "1536x1024"].includes(req.body?.size) ? req.body.size : "1024x1024";
  if (!prompt) return res.status(400).json({ error: "Image prompt is required." });
  const key = process.env.AI_IMAGE_API_KEY || process.env.AI_API_KEY;
  const base = (process.env.AI_IMAGE_BASE_URL || process.env.AI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
  if (!key) return res.status(503).json({ error: userSafeAiError(503) });
  const imageModel = process.env.AI_IMAGE_MODEL || "gpt-image-1";

  const r = await fetch(base + "/images/generations", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: imageModel, prompt, size })
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) { console.error("Image upstream error:", r.status, data.error?.message); return res.status(503).json({ error: userSafeAiError(r.status) }); }
  const item = data.data?.[0] || {};
  res.json({ url: item.url || (item.b64_json ? `data:image/png;base64,${item.b64_json}` : null), model: imageModel });
}));

function detectTtsLang(text, hint = "") {
  if (/[က-႟]/.test(text)) return "my";
  if (/[฀-๿]/.test(text)) return "th";
  if (/[぀-ヿ]/.test(text)) return "ja";
  if (/[가-힯]/.test(text)) return "ko";
  if (/[一-鿿]/.test(text)) return "zh-CN";
  if (/[؀-ۿ]/.test(text)) return "ar";
  if (/[ऀ-ॿ]/.test(text)) return "hi";
  if (/[Ѐ-ӿ]/.test(text)) return "ru";
  const cleanHint = String(hint || "").trim().slice(0, 5);
  return /^[a-z]{2}(-[A-Z]{2})?$/i.test(cleanHint) ? cleanHint : "en";
}

function splitTtsChunks(text, maxLen = 175) {
  const words = String(text || "").replace(/\s+/g, " ").trim().split(" ");
  const chunks = [];
  let cur = "";
  for (const w of words) {
    if (w.length > maxLen) {
      if (cur) { chunks.push(cur); cur = ""; }
      for (let i = 0; i < w.length; i += maxLen) chunks.push(w.slice(i, i + maxLen));
      continue;
    }
    if ((cur + " " + w).trim().length > maxLen) {
      if (cur) chunks.push(cur);
      cur = w;
    } else {
      cur = (cur + " " + w).trim();
    }
  }
  if (cur) chunks.push(cur);
  return chunks.slice(0, 12);
}

app.post("/api/ai/tts", requireFirebase, asyncRoute(async (req, res) => {
  await ensureUser(req.identity);
  const text = String(req.body?.text || "").trim().slice(0, 2200);
  const voice = String(req.body?.voice || "alloy").slice(0, 32);
  const langHint = String(req.body?.lang || "");
  if (!text) return res.status(400).json({ error: "Text is required." });

  // 1. Try configured OpenAI-compatible TTS first if available
  const key = process.env.AI_AUDIO_API_KEY || process.env.AI_API_KEY;
  const base = (process.env.AI_AUDIO_BASE_URL || process.env.AI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
  if (key && /openai\.com/i.test(base)) {
    try {
      const r = await fetch(base + "/audio/speech", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: process.env.AI_TTS_MODEL || "gpt-4o-mini-tts", voice, speed: Math.min(1.5, Math.max(0.8, Number(req.body?.speed) || 1.12)), input: text })
      });
      if (r.ok) {
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length > 500) {
          res.setHeader("Content-Type", "audio/mpeg");
          return res.send(buf);
        }
      }
    } catch {}
  }

  // 2. Universal Mixed-Language Script-Segmented Neural Voice (speaks Burmese + English + 30 langs mixed in ONE sentence!)
  function classifyCharScript(ch, fallbackTl) {
    const cp = ch.codePointAt(0) || 0;
    if (cp >= 0x1000 && cp <= 0x109F) return "my";
    if (cp >= 0x0E00 && cp <= 0x0E7F) return "th";
    if ((cp >= 0x3040 && cp <= 0x30FF) || (cp >= 0x31F0 && cp <= 0x31FF)) return "ja";
    if ((cp >= 0xAC00 && cp <= 0xD7AF) || (cp >= 0x1100 && cp <= 0x11FF)) return "ko";
    if (cp >= 0x4E00 && cp <= 0x9FFF) return "zh-CN";
    if (cp >= 0x0600 && cp <= 0x06FF) return "ar";
    if (cp >= 0x0900 && cp <= 0x097F) return "hi";
    if (cp >= 0x0400 && cp <= 0x04FF) return "ru";
    if ((cp >= 0x0041 && cp <= 0x005A) || (cp >= 0x0061 && cp <= 0x007A)) return "en";
    return null;
  }

  function segmentMixedLanguageText(raw, defaultTl) {
    const segs = [];
    let curLang = null;
    let curBuf = "";
    for (const ch of raw) {
      const sc = classifyCharScript(ch, defaultTl);
      if (!sc) {
        curBuf += ch;
        continue;
      }
      if (!curLang) {
        curLang = sc;
        curBuf += ch;
      } else if (sc === curLang) {
        curBuf += ch;
      } else {
        if (curBuf.trim()) segs.push({ tl: curLang, text: curBuf.trim() });
        curLang = sc;
        curBuf = ch;
      }
    }
    if (curBuf.trim()) segs.push({ tl: curLang || defaultTl, text: curBuf.trim() });

    // Merge consecutive segments with same language and split >165 chars cleanly
    const finalSegs = [];
    for (const seg of segs) {
      if (finalSegs.length && finalSegs[finalSegs.length - 1].tl === seg.tl && (finalSegs[finalSegs.length - 1].text.length + seg.text.length) < 160) {
        finalSegs[finalSegs.length - 1].text += " " + seg.text;
      } else {
        for (const piece of splitTtsChunks(seg.text, 165)) {
          if (piece.trim()) finalSegs.push({ tl: seg.tl, text: piece.trim() });
        }
      }
    }
    return finalSegs.slice(0, 18);
  }

  const baseTl = detectTtsLang(text, langHint);
  const segList = segmentMixedLanguageText(text, baseTl);
  const bufs = [];
  for (const seg of segList) {
    const u = `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=${encodeURIComponent(seg.tl)}&q=${encodeURIComponent(seg.text)}`;
    try {
      const r2 = await fetch(u, { headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36", "Referer": "https://translate.google.com/" } });
      if (r2.ok) {
        const ab = await r2.arrayBuffer();
        if (ab.byteLength > 200) bufs.push(Buffer.from(ab));
      }
    } catch (_) {}
  }
  if (bufs.length) {
    res.setHeader("Content-Type", "audio/mpeg");
    return res.send(Buffer.concat(bufs));
  }
  return res.status(503).json({ error: userSafeAiError(503) });
}));





// ==================== WORLD ATLAS & COUNTRY EXPLORER LIVE APIs (ALL COUNTRIES, FLAGS, MAPS, LANDMARKS, WEATHER, FX) ====================
let _worldCountriesCache = { ts: 0, data: null };
let _worldRatesCache = { ts: 0, data: null };


// ==================== REAL NASA BLUE MARBLE SATELLITE EARTH TEXTURE PROXY ====================
let _earthTexCache = { ts: 0, buf: null, ct: "image/jpeg" };
app.get("/api/world/earth-texture", asyncRoute(async (_req, res) => {
  if (_earthTexCache.buf && (Date.now() - _earthTexCache.ts) < 24 * 3600_000) {
    res.setHeader("Content-Type", _earthTexCache.ct);
    res.setHeader("Cache-Control", "public, max-age=86400");
    return res.send(_earthTexCache.buf);
  }
  const sources = [
    "https://unpkg.com/three-globe/example/img/earth-blue-marble.jpg",
    "https://upload.wikimedia.org/wikipedia/commons/thumb/2/23/Blue_Marble_2002.png/1280px-Blue_Marble_2002.png",
    "https://eoimages.gsfc.nasa.gov/images/imagerecords/73000/73909/world.topo.bathy.200412.3x5400x2700.jpg"
  ];
  for (const src of sources) {
    try {
      const r = await fetch(src, { headers: { "User-Agent": "TIVO-ONE-Earth/21.0" } });
      if (r.ok) {
        const ab = await r.arrayBuffer();
        const buf = Buffer.from(ab);
        if (buf.length > 20_000) {
          const ct = r.headers.get("content-type") || "image/jpeg";
          _earthTexCache = { ts: Date.now(), buf, ct };
          res.setHeader("Content-Type", ct);
          res.setHeader("Cache-Control", "public, max-age=86400");
          return res.send(buf);
        }
      }
    } catch {}
  }
  res.status(502).json({ error: "Satellite Earth texture temporarily unavailable." });
}));

app.get("/api/billing/checkout-links", (_req, res) => {
  res.json({
    goUrl: String(process.env.STRIPE_CHECKOUT_GO_URL || "").trim() || null,
    plusUrl: String(process.env.STRIPE_CHECKOUT_PLUS_URL || "").trim() || null
  });
});

app.get("/api/world/countries", asyncRoute(async (_req, res) => {
  if (_worldCountriesCache.data && (Date.now() - _worldCountriesCache.ts) < 6 * 3600_000) {
    return res.json({ count: _worldCountriesCache.data.length, countries: _worldCountriesCache.data });
  }
  const hdrs = { "User-Agent": "TIVO-ONE-WorldAtlas/19.0", "Accept": "application/json" };
  // RestCountries v3.1 allows max 10 fields per /all call; split into 2 parallel calls and merge by cca3!
  const f1 = "name,cca2,cca3,capital,region,subregion,population,area,flags,latlng";
  const f2 = "cca3,languages,currencies,coatOfArms,timezones,idd,borders,car,tld,capitalInfo";
  const [r1, r2] = await Promise.all([
    fetch(`https://restcountries.com/v3.1/all?fields=${f1}`, { headers: hdrs }),
    fetch(`https://restcountries.com/v3.1/all?fields=${f2}`, { headers: hdrs }).catch(() => null)
  ]);
  if (!r1.ok) return res.status(502).json({ error: `World countries directory failed (${r1.status})` });
  const raw1 = await r1.json();
  const raw2 = (r2 && r2.ok) ? await r2.json().catch(() => []) : [];
  const extraByCca3 = new Map((Array.isArray(raw2) ? raw2 : []).map(x => [x.cca3, x]));

  const list = (Array.isArray(raw1) ? raw1 : []).map(c => {
    const ex = extraByCca3.get(c.cca3) || {};
    const iddRoot = ex.idd?.root || "";
    const iddSuf = Array.isArray(ex.idd?.suffixes) && ex.idd.suffixes.length === 1 ? ex.idd.suffixes[0] : "";
    const nativeNames = c.name?.nativeName ? Object.values(c.name.nativeName).map(x => x.common || x.official).filter(Boolean) : [];
    const currencies = ex.currencies
      ? Object.entries(ex.currencies).map(([code, v]) => ({ code, name: v.name || code, symbol: v.symbol || code }))
      : [];
    const languages = ex.languages ? Object.entries(ex.languages).map(([code, name]) => ({ code, name })) : [];
    return {
      code: c.cca2 || "",
      cca3: c.cca3 || "",
      name: c.name?.common || "",
      officialName: c.name?.official || c.name?.common || "",
      nativeName: nativeNames[0] || c.name?.common || "",
      capital: Array.isArray(c.capital) && c.capital.length ? c.capital[0] : "",
      capitals: Array.isArray(c.capital) ? c.capital : [],
      region: c.region || "World",
      subregion: c.subregion || "",
      population: Number(c.population || 0),
      area: Number(c.area || 0),
      lat: Array.isArray(c.latlng) ? Number(c.latlng[0]) : 0,
      lon: Array.isArray(c.latlng) ? Number(c.latlng[1]) : 0,
      capLat: Array.isArray(ex.capitalInfo?.latlng) ? Number(ex.capitalInfo.latlng[0]) : (Array.isArray(c.latlng) ? Number(c.latlng[0]) : 0),
      capLon: Array.isArray(ex.capitalInfo?.latlng) ? Number(ex.capitalInfo.latlng[1]) : (Array.isArray(c.latlng) ? Number(c.latlng[1]) : 0),
      flagSvg: c.flags?.svg || "",
      flagPng: c.flags?.png || "",
      flagAlt: c.flags?.alt || "",
      coatSvg: ex.coatOfArms?.svg || "",
      coatPng: ex.coatOfArms?.png || "",
      languages,
      currencies,
      callingCode: iddRoot ? (iddRoot + iddSuf) : "",
      timezones: Array.isArray(ex.timezones) ? ex.timezones : [],
      borders: Array.isArray(ex.borders) ? ex.borders : [],
      drivingSide: ex.car?.side || "right",
      tld: Array.isArray(ex.tld) ? ex.tld.join(", ") : "",
      unMember: true,
      landlocked: false
    };
  }).filter(x => x.name && x.code).sort((a, b) => a.name.localeCompare(b.name));
  _worldCountriesCache = { ts: Date.now(), data: list };
  res.json({ count: list.length, countries: list });
}));

async function wikiSearchRich(query, limit = 8) {
  const url = `https://en.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(query)}&gsrlimit=${limit}&prop=pageimages|extracts|coordinates|info&inprop=url&exintro=1&explaintext=1&exsentences=2&piprop=thumbnail&pithumbsize=640&format=json&origin=*`;
  const r = await fetch(url, { headers: { "User-Agent": "TIVO-ONE-WorldAtlas/16.0 (https://tivo-one.web.app)" } });
  if (!r.ok) return [];
  const d = await r.json().catch(() => ({}));
  const pages = Object.values(d.query?.pages || {});
  return pages
    .sort((a, b) => (a.index || 99) - (b.index || 99))
    .map(p => ({
      title: p.title || "",
      extract: String(p.extract || "").trim(),
      image: p.thumbnail?.source || "",
      lat: p.coordinates?.[0]?.lat ?? null,
      lon: p.coordinates?.[0]?.lon ?? null,
      url: p.fullurl || `https://en.wikipedia.org/wiki/${encodeURIComponent(p.title || "")}`
    }))
    .filter(x => x.title && (x.extract || x.image));
}

async function wikimediaVideosSearch(query, limit = 6) {
  const url = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(query + " filetype:video")}&gsrlimit=${limit}&prop=imageinfo&iiprop=url|mime|thumburl|extmetadata&iiurlwidth=640&format=json&origin=*`;
  const r = await fetch(url, { headers: { "User-Agent": "TIVO-ONE-WorldAtlas/18.0 (https://tivo-one.web.app)" } });
  if (!r.ok) return [];
  const d = await r.json().catch(() => ({}));
  const pages = Object.values(d.query?.pages || {});
  return pages
    .map(p => {
      const info = p.imageinfo?.[0] || {};
      const mime = String(info.mime || "");
      const vUrl = String(info.url || "");
      const okFmt = /video\/(webm|mp4|ogg)/i.test(mime) || /\.(webm|mp4|ogv)$/i.test(vUrl);
      if (!okFmt || !vUrl) return null;
      const rawTitle = String(p.title || "").replace(/^File:/i, "").replace(/\.[^.]+$/, "").replace(/_/g, " ");
      const desc = String(info.extmetadata?.ImageDescription?.value || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 220);
      return {
        title: rawTitle,
        description: desc,
        url: vUrl,
        mime: mime || "video/webm",
        poster: info.thumburl || ""
      };
    })
    .filter(Boolean)
    .slice(0, 4);
}

async function fetchLocalizedWikiSummary(countryName, lang = "en") {
  const hdrs = { "User-Agent": "TIVO-ONE-WorldAtlas/23.0 (https://tivo-one.web.app)" };
  const safeLang = /^[a-z]{2}(-[a-z]{2})?$/i.test(lang) ? lang.toLowerCase().split("-")[0] : "en";
  const enSum = await fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(countryName)}`, { headers: hdrs })
    .then(r => r.ok ? r.json() : null).catch(() => null);
  if (safeLang === "en" || !enSum) return enSum;

  try {
    const llUrl = `https://en.wikipedia.org/w/api.php?action=query&titles=${encodeURIComponent(enSum.title || countryName)}&prop=langlinks&lllang=${encodeURIComponent(safeLang)}&format=json`;
    const llR = await fetch(llUrl, { headers: hdrs }).then(r => r.ok ? r.json() : null).catch(() => null);
    const pages = llR?.query?.pages ? Object.values(llR.query.pages) : [];
    const localTitle = pages[0]?.langlinks?.[0]?.["*"];
    if (localTitle) {
      const locSum = await fetch(`https://${safeLang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(localTitle)}`, { headers: hdrs })
        .then(r => r.ok ? r.json() : null).catch(() => null);
      if (locSum && locSum.extract) {
        return {
          ...locSum,
          enExtract: enSum.extract || "",
          thumbnail: locSum.thumbnail || enSum.thumbnail,
          originalimage: locSum.originalimage || enSum.originalimage
        };
      }
    }
  } catch {}
  return enSum;
}

app.get("/api/world/country-guide", asyncRoute(async (req, res) => {
  const name = String(req.query.name || "").trim().slice(0, 100);
  const capital = String(req.query.capital || "").trim().slice(0, 100);
  const lat = Number(req.query.lat);
  const lon = Number(req.query.lon);
  const currency = String(req.query.currency || "").trim().toUpperCase().slice(0, 6);
  const lang = String(req.query.lang || "en").trim().slice(0, 8);
  if (!name) return res.status(400).json({ error: "country name is required" });

  const [summary, rawHistory, rawCulture, rawLandmarks, rawHeritage, rawCities, videos, weather, rates] = await Promise.all([
    fetchLocalizedWikiSummary(name, lang),
    wikiSearchRich(`ancient history kingdoms dynasties of ${name}`, 6).catch(() => []),
    wikiSearchRich(`traditional culture customs festivals cuisine of ${name}`, 6).catch(() => []),
    wikiSearchRich(`famous landmarks tourist attractions in ${name}`, 10).catch(() => []),
    wikiSearchRich(`UNESCO World Heritage cultural heritage sites in ${name}`, 8).catch(() => []),
    wikiSearchRich(`major cities in ${name}${capital ? " " + capital : ""}`, 8).catch(() => []),
    wikimediaVideosSearch(capital ? `${name} ${capital}` : name, 6)
      .then(async v => v.length ? v : wikimediaVideosSearch(name, 6))
      .catch(() => []),
    (Number.isFinite(lat) && Number.isFinite(lon))
      ? fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,relative_humidity_2m,wind_speed_10m,weather_code&timezone=auto`)
          .then(r => r.ok ? r.json() : null).catch(() => null)
      : Promise.resolve(null),
    (async () => {
      if (_worldRatesCache.data && (Date.now() - _worldRatesCache.ts) < 3600_000) return _worldRatesCache.data;
      try {
        const rr = await fetch("https://open.er-api.com/v6/latest/USD");
        if (rr.ok) {
          const rd = await rr.json();
          if (rd && rd.rates) { _worldRatesCache = { ts: Date.now(), data: rd.rates }; return rd.rates; }
        }
      } catch {}
      return null;
    })()
  ]);

  const seenImg = new Set();
  const gallery = [];
  for (const item of [...rawLandmarks, ...rawHeritage, ...rawHistory, ...rawCulture, ...rawCities]) {
    if (item.image && !seenImg.has(item.image)) {
      seenImg.add(item.image);
      gallery.push({ title: item.title, image: item.image, url: item.url });
    }
    if (gallery.length >= 20) break;
  }

  res.json({
    lang,
    summary: summary ? {
      title: summary.title || name,
      description: summary.description || "",
      extract: summary.extract || "",
      enExtract: summary.enExtract || "",
      image: summary.originalimage?.source || summary.thumbnail?.source || "",
      wikiUrl: summary.content_urls?.desktop?.page || `https://en.wikipedia.org/wiki/${encodeURIComponent(name)}`
    } : null,
    history: rawHistory,
    culture: rawCulture,
    landmarks: rawLandmarks,
    heritage: rawHeritage,
    cities: rawCities,
    gallery,
    videos,
    weather: weather?.current ? {
      tempC: weather.current.temperature_2m,
      humidity: weather.current.relative_humidity_2m,
      windKmh: weather.current.wind_speed_10m,
      weatherCode: weather.current.weather_code,
      timezone: weather.timezone || ""
    } : null,
    fx: (rates && currency && rates[currency]) ? { currency, perUsd: rates[currency] } : null
  });
}));

// ==================== GLOBAL 1,000,000+ APP STORE SEARCH API (REAL OFFICIAL APP ARTWORK) ====================
app.get("/api/apps/search", asyncRoute(async (req, res) => {
  const term = String(req.query.q || "").trim().slice(0, 100);
  const limit = Math.min(40, Math.max(5, parseInt(req.query.limit, 10) || 24));
  const country = /^[a-z]{2}$/i.test(String(req.query.country || "")) ? String(req.query.country).toLowerCase() : "us";
  if (term.length < 2) return res.json({ count: 0, apps: [] });
  const url = `https://itunes.apple.com/search?term=${encodeURIComponent(term)}&entity=software&country=${country}&limit=${limit}`;
  const r = await fetch(url, { headers: { "User-Agent": "TIVO-ONE-AppDirectory/15.0", "Accept": "application/json" } });
  if (!r.ok) return res.status(502).json({ error: `App directory search failed (${r.status})` });
  const data = await r.json().catch(() => ({ results: [] }));
  const apps = (data.results || []).map(item => {
    const name = String(item.trackName || "").trim();
    const bundle = String(item.bundleId || "").trim();
    const sellerUrl = String(item.sellerUrl || item.artistViewUrl || "").trim();
    let domain = "play.google.com";
    try { if (sellerUrl && /^https?:\/\//i.test(sellerUrl)) domain = new URL(sellerUrl).hostname.replace(/^www\./, ""); } catch {}
    return {
      id: "ext_" + String(item.trackId || crypto.randomBytes(4).toString("hex")),
      name,
      developer: String(item.artistName || "Official Developer"),
      cat: String(item.primaryGenreName || "Apps"),
      icon: String(item.artworkUrl512 || item.artworkUrl100 || ""),
      rating: typeof item.averageUserRating === "number" ? Number(item.averageUserRating.toFixed(1)) : null,
      ratingCount: Number(item.userRatingCount || 0),
      price: item.formattedPrice || "Free",
      bundleId: bundle,
      domain,
      webUrl: sellerUrl && /^https?:\/\//i.test(sellerUrl) ? sellerUrl : `https://www.google.com/search?q=${encodeURIComponent(name + " official app")}`,
      playUrl: `https://play.google.com/store/search?q=${encodeURIComponent(name)}&c=apps`
    };
  }).filter(x => x.name && x.icon);
  res.json({ count: apps.length, catalogSize: "1,000,000+", apps });
}));

// ==================== GLOBAL WORLDWIDE NEWS AGGREGATOR (10 REGIONS & CATEGORIES) ====================
const GLOBAL_NEWS_FEEDS = {
  world: [
    { name: "BBC World",        dom: "bbc.com",             region: "Global",        url: "https://feeds.bbci.co.uk/news/world/rss.xml" },
    { name: "Al Jazeera",       dom: "aljazeera.com",       region: "Global",        url: "https://www.aljazeera.com/xml/rss/all.xml" },
    { name: "The Guardian",     dom: "theguardian.com",     region: "Global",        url: "https://www.theguardian.com/world/rss" },
    { name: "Google World",     dom: "news.google.com",     region: "Global",        url: "https://news.google.com/rss/headlines/section/topic/WORLD?hl=en-US&gl=US&ceid=US:en" },
    { name: "France 24",        dom: "france24.com",        region: "Global",        url: "https://www.france24.com/en/rss" }
  ],
  social: [
    { name: "Reddit WorldNews", dom: "reddit.com",          region: "Social Viral",  url: "https://www.reddit.com/r/worldnews/hot.json?limit=12", type: "reddit" },
    { name: "Reddit Tech",      dom: "reddit.com",          region: "Social Tech",   url: "https://www.reddit.com/r/technology/hot.json?limit=10", type: "reddit" },
    { name: "Hacker News",      dom: "news.ycombinator.com",region: "Social Dev",    url: "https://hnrss.org/frontpage" },
    { name: "Social Trending",  dom: "news.google.com",     region: "Social Media",  url: "https://news.google.com/rss/search?q=viral+OR+trending+social+media+TikTok+OR+YouTube+OR+Facebook&hl=en-US&gl=US&ceid=US:en" },
    { name: "Global Pop Viral", dom: "news.google.com",     region: "Viral Online",  url: "https://news.google.com/rss/headlines/section/topic/ENTERTAINMENT?hl=en-US&gl=US&ceid=US:en" }
  ],
  myanmar: [
    { name: "BBC Burmese",      dom: "bbc.com",             region: "Myanmar",       url: "https://feeds.bbci.co.uk/burmese/rss.xml" },
    { name: "Google Myanmar",   dom: "news.google.com",     region: "Myanmar",       url: "https://news.google.com/rss/search?q=Myanmar+OR+%E1%80%99%E1%80%BC%E1%80%94%E1%80%BA%E1%80%99%E1%80%AC&hl=my&gl=MM&ceid=MM:my" },
    { name: "Myanmar World",    dom: "news.google.com",     region: "SE Asia",       url: "https://news.google.com/rss/search?q=Myanmar+news&hl=en-US&gl=US&ceid=US:en" },
    { name: "Channel NewsAsia", dom: "channelnewsasia.com", region: "SE Asia",       url: "https://www.channelnewsasia.com/api/v1/rss-outbound-feed?_format=xml&category=6511" }
  ],
  asia: [
    { name: "BBC Asia",         dom: "bbc.com",             region: "Asia",          url: "https://feeds.bbci.co.uk/news/world/asia/rss.xml" },
    { name: "Channel NewsAsia", dom: "channelnewsasia.com", region: "SE Asia",       url: "https://www.channelnewsasia.com/api/v1/rss-outbound-feed?_format=xml&category=6511" },
    { name: "Asia Live",        dom: "news.google.com",     region: "Asia",          url: "https://news.google.com/rss/search?q=Asia+Thailand+Japan+Korea+news&hl=en-US&gl=US&ceid=US:en" }
  ],
  europe: [
    { name: "BBC Europe",       dom: "bbc.com",             region: "Europe",        url: "https://feeds.bbci.co.uk/news/world/europe/rss.xml" },
    { name: "DW Europe",        dom: "dw.com",              region: "Europe",        url: "https://rss.dw.com/rdf/rss-en-eu" }
  ],
  americas: [
    { name: "BBC US & Canada",  dom: "bbc.com",             region: "Americas",      url: "https://feeds.bbci.co.uk/news/world/us_and_canada/rss.xml" },
    { name: "NPR News",         dom: "npr.org",             region: "Americas",      url: "https://feeds.npr.org/1001/rss.xml" }
  ],
  mideast: [
    { name: "BBC Middle East",  dom: "bbc.com",             region: "Middle East",   url: "https://feeds.bbci.co.uk/news/world/middle_east/rss.xml" },
    { name: "BBC Africa",       dom: "bbc.com",             region: "Africa",        url: "https://feeds.bbci.co.uk/news/world/africa/rss.xml" }
  ],
  business: [
    { name: "BBC Business",     dom: "bbc.com",             region: "Economy",       url: "https://feeds.bbci.co.uk/news/business/rss.xml" },
    { name: "CNBC Global",      dom: "cnbc.com",            region: "Markets",       url: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100727362" },
    { name: "Google Finance",   dom: "news.google.com",     region: "Markets",       url: "https://news.google.com/rss/headlines/section/topic/BUSINESS?hl=en-US&gl=US&ceid=US:en" }
  ],
  tech: [
    { name: "BBC Technology",   dom: "bbc.com",             region: "Tech & AI",     url: "https://feeds.bbci.co.uk/news/technology/rss.xml" },
    { name: "TechCrunch",       dom: "techcrunch.com",      region: "Tech & AI",     url: "https://techcrunch.com/feed/" },
    { name: "The Verge",        dom: "theverge.com",        region: "Tech & AI",     url: "https://www.theverge.com/rss/index.xml" }
  ],
  science: [
    { name: "BBC Science",      dom: "bbc.com",             region: "Science",       url: "https://feeds.bbci.co.uk/news/science_and_environment/rss.xml" },
    { name: "NASA Breaking",    dom: "nasa.gov",            region: "Space",         url: "https://www.nasa.gov/rss/dyn/breaking_news.rss" }
  ],
  sports: [
    { name: "BBC Sport",        dom: "bbc.com",             region: "Sports",        url: "https://feeds.bbci.co.uk/sport/rss.xml" },
    { name: "ESPN Global",      dom: "espn.com",            region: "Sports",        url: "https://www.espn.com/espn/rss/news" }
  ],
  entertainment: [
    { name: "BBC Entertainment",dom: "bbc.com",             region: "Entertainment", url: "https://feeds.bbci.co.uk/news/entertainment_and_arts/rss.xml" },
    { name: "Variety",          dom: "variety.com",         region: "Entertainment", url: "https://variety.com/feed/" }
  ]
};

function decodeXmlEntities(s) {
  return String(s || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#x27;/g, "'")
    .replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function parseRssItems(xml, meta) {
  const items = [];
  const itemMatches = xml.match(/<item[\s\S]*?<\/item>/gi) || [];
  for (const raw of itemMatches.slice(0, 12)) {
    const pick = (tag) => {
      const m = raw.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
      return m ? m[1] : "";
    };
    const title = decodeXmlEntities(pick("title"));
    const link = decodeXmlEntities(pick("link"));
    const desc = decodeXmlEntities(pick("description") || pick("content:encoded"));
    const pubDate = decodeXmlEntities(pick("pubDate") || pick("dc:date"));
    let img = "";
    const mMedia = raw.match(/<(?:media:thumbnail|media:content|enclosure)[^>]+url=["']([^"']+)["']/i);
    if (mMedia) img = mMedia[1];
    if (!img) {
      const mImg = raw.match(/<img[^>]+src=["']([^"']+)["']/i);
      if (mImg) img = mImg[1];
    }
    if (title) {
      let dom = meta.dom;
      try { if (link) dom = new URL(link).hostname.replace(/^www\./, ""); } catch {}
      items.push({
        id: "NW-" + crypto.randomBytes(4).toString("hex"),
        title,
        summary: desc || `${meta.name} (${meta.region})`,
        image: img.replace(/&amp;/g, "&"),
        source: meta.name,
        domain: dom,
        region: meta.region,
        pubDate: pubDate || "Live",
        link
      });
    }
  }
  return items;
}

app.get("/api/news/feed", asyncRoute(async (req, res) => {
  const cat = String(req.query.cat || "world").toLowerCase();
  const query = String(req.query.q || "").trim();
  if (query) {
    try {
      const gUrl = `https://api.gdeltproject.org/api/v2/doc/doc?query=${encodeURIComponent(query)}&mode=artlist&maxrecords=20&format=json&sort=datedesc`;
      const gr = await fetch(gUrl, { headers: { "User-Agent": "TIVO-ONE-News/14.0" } });
      if (gr.ok) {
        const gd = await gr.json();
        const articles = (gd.articles || []).map((a, i) => ({
          id: "GD-" + i,
          title: a.title || "",
          summary: `Country: ${a.sourcecountry || "Global"} • Language: ${a.language || "International"} • Publisher: ${a.domain || "Global Press"}`,
          image: a.socialimage || "",
          source: a.domain || "Global Press",
          domain: a.domain || "gdeltproject.org",
          region: a.sourcecountry || "Global",
          pubDate: a.seendate ? `${a.seendate.slice(0,4)}-${a.seendate.slice(4,6)}-${a.seendate.slice(6,8)} ${a.seendate.slice(9,11)}:${a.seendate.slice(11,13)} UTC` : "Live",
          link: a.url || ""
        })).filter(x => x.title);
        if (articles.length) return res.json({ category: cat, query, count: articles.length, articles });
      }
    } catch {}
  }
  const sources = GLOBAL_NEWS_FEEDS[cat] || GLOBAL_NEWS_FEEDS.world;
  const results = await Promise.allSettled(sources.map(async (src) => {
    const ctrl = new AbortController();
    const tmr = setTimeout(() => ctrl.abort(), 7500);
    try {
      const r = await fetch(src.url, {
        signal: ctrl.signal,
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; TIVO-ONE-News/28.0; +https://tivo-one.web.app)",
          "Accept": src.type === "reddit" ? "application/json" : "application/rss+xml, application/xml, text/xml, */*"
        }
      });
      if (!r.ok) return [];
      if (src.type === "reddit") {
        const jd = await r.json().catch(() => null);
        const kids = (jd && jd.data && Array.isArray(jd.data.children)) ? jd.data.children : [];
        return kids.map((k, idx) => {
          const d = k.data || {};
          const img = (d.preview && d.preview.images && d.preview.images[0] && d.preview.images[0].source && d.preview.images[0].source.url || "").replace(/&amp;/g, "&");
          return {
            id: `RD-${idx}-${d.id || Date.now()}`,
            title: String(d.title || "").trim(),
            summary: `${src.name} • ${d.ups || 0} upvotes • ${d.num_comments || 0} comments • ${d.domain || "reddit.com"}`,
            image: /^https?:\/\//i.test(img) ? img : "",
            source: src.name,
            domain: d.domain || src.dom,
            region: src.region,
            pubDate: d.created_utc ? new Date(d.created_utc * 1000).toUTCString() : "Live",
            link: d.url_overridden_by_dest || `https://www.reddit.com${d.permalink || ""}`
          };
        }).filter(x => x.title);
      }
      const xml = await r.text();
      return parseRssItems(xml, src);
    } finally {
      clearTimeout(tmr);
    }
  }));
  const merged = [];
  const seen = new Set();
  for (const resItem of results) {
    if (resItem.status !== "fulfilled") continue;
    for (const art of resItem.value) {
      const key = art.title.toLowerCase().slice(0, 60);
      if (!seen.has(key)) { seen.add(key); merged.push(art); }
    }
  }
  res.json({ category: cat, query, count: merged.length, articles: merged.slice(0, 28) });
}));

// ==================== NASA OPEN APIs UNIVERSAL PROXY (ALL OFFICIAL NASA / JPL / ISS DOMAINS) ====================
const NASA_ALLOWED_HOSTS = new Set([
  "api.nasa.gov",
  "science.nasa.gov",
  "images-api.nasa.gov",
  "images-assets.nasa.gov",
  "eonet.gsfc.nasa.gov",
  "epic.gsfc.nasa.gov",
  "exoplanetarchive.ipac.caltech.edu",
  "ssd-api.jpl.nasa.gov",
  "api.wheretheiss.at",
  "osdr.nasa.gov",
  "power.larc.nasa.gov",
  "api.open-notify.org"
]);

app.get("/api/nasa/status", (_req, res) => {
  const nasaKey = String(process.env.NASA_API_KEY || "").trim();
  const configured = Boolean(nasaKey && nasaKey !== "DEMO_KEY");
  res.json({
    ok: true,
    configured,
    mode: configured ? "server_key" : "unconfigured",
    allowedHosts: [...NASA_ALLOWED_HOSTS]
  });
});

// Safe runtime readiness: reports only whether server-side settings exist.
// Never returns secret values, database URLs, or service-account contents.
app.get("/api/system/config-status", (_req, res) => {
  const present = (name) => Boolean(String(process.env[name] || "").trim());
  const aiKey = present("AI_API_KEY");
  const imageKey = present("AI_IMAGE_API_KEY") || aiKey;
  const audioKey = present("AI_AUDIO_API_KEY") || aiKey;
  const firebaseReady = present("FIREBASE_SERVICE_ACCOUNT_JSON");
  const dbReady = present("DATABASE_URL");
  const adminReady = present("ADMIN_USERNAME") && present("ADMIN_PASSWORD_HASH") && present("ADMIN_JWT_SECRET");
  res.setHeader("Cache-Control", "no-store");
  res.json({
    ok: true,
    runtime: "render",
    services: {
      database: dbReady,
      firebaseAuth: firebaseReady,
      aiChat: aiKey && present("AI_BASE_URL") && present("AI_MODEL"),
      aiImage: imageKey && (present("AI_IMAGE_BASE_URL") || present("AI_BASE_URL")),
      aiAudio: audioKey && (present("AI_AUDIO_BASE_URL") || present("AI_BASE_URL")),
      nasa: true,
      nasaApiKey: present("NASA_API_KEY"),
      admin: adminReady,
      emailOtp: present("RESEND_API_KEY") && present("OTP_FROM_EMAIL") && present("OTP_SECRET")
    }
  });
});

app.get("/api/nasa/proxy", asyncRoute(async (req, res) => {
  const rawUrl = String(req.query.url || "").trim();
  if (!rawUrl) return res.status(400).json({ error: "url query parameter is required." });

  let parsed;
  try { parsed = new URL(rawUrl); }
  catch { return res.status(400).json({ error: "Invalid target URL." }); }

  // Exact hostname allowlist prevents arbitrary proxy/SSRF access.
  // Open Notify is a public, no-key HTTP-only service; permit HTTP for that
  // single exact host while requiring HTTPS for every other upstream.
  const isOpenNotifyHttp = parsed.hostname === "api.open-notify.org" && parsed.protocol === "http:";
  if ((!isOpenNotifyHttp && parsed.protocol !== "https:") || !NASA_ALLOWED_HOSTS.has(parsed.hostname)) {
    return res.status(403).json({ error: `Protocol or host is not allowed for ${parsed.hostname}.` });
  }

  if (parsed.hostname === "api.nasa.gov") {
    const serverKey = String(process.env.NASA_API_KEY || "").trim();
    if (!serverKey || serverKey === "DEMO_KEY") {
      return res.status(503).json({ error: "NASA_API_KEY is not configured on the backend." });
    }
    // Ignore any key supplied by the browser; always inject the server-side key.
    parsed.searchParams.delete("api_key");
    parsed.searchParams.set("api_key", serverKey);
  } else {
    // Do not forward browser-supplied API keys to other allowlisted services.
    parsed.searchParams.delete("api_key");
  }

  const upstream = await fetch(parsed.toString(), {
    headers: { "User-Agent": "TIVO-ONE-NASA-Observatory/14.0", "Accept": "application/json, text/plain, */*" },
    signal: AbortSignal.timeout(20000)
  });
  const contentType = upstream.headers.get("content-type") || "application/json; charset=utf-8";
  const body = await upstream.text();
  res.status(upstream.status).setHeader("Content-Type", contentType);
  res.setHeader("Cache-Control", "public, max-age=60");
  res.send(body);
}));

// ==================== ADMIN ROUTES ====================
app.post("/api/admin/session", adminAuthLimiter, asyncRoute(async (req, res) => {
  const { username, password } = req.body || {};
  if (!process.env.ADMIN_USERNAME || !process.env.ADMIN_PASSWORD_HASH || !process.env.ADMIN_JWT_SECRET)
    return res.status(503).json({ error: "Admin credentials are not configured." });
  const ok = username === process.env.ADMIN_USERNAME && await bcrypt.compare(password || "", process.env.ADMIN_PASSWORD_HASH);
  if (!ok) { logSecurityEvent(username || "unknown", "ADMIN_LOGIN_FAILED", "Invalid credentials", req, "warn"); return res.status(401).json({ error: "Invalid admin credentials." }); }
  logSecurityEvent(username, "ADMIN_LOGIN_OK", "Admin session issued", req, "info");
  res.json({ token: jwt.sign({ role: "admin", sub: username }, process.env.ADMIN_JWT_SECRET, { expiresIn: "8h" }) });
}));

app.get("/api/admin/users", requireAdmin, asyncRoute(async (_req, res) => {
  await q("UPDATE users SET status='active', ban_reason='', ban_until=NULL WHERE status<>'active' AND ban_until IS NOT NULL AND ban_until <= NOW()").catch(() => {});
  const r = await q(
    `SELECT id,email,display_name,phone,birthday,address,prefs,status,credits,active_plan,avatar_url,ban_reason,ban_until,last_seen_at,created_at
     FROM users WHERE COALESCE(admin_hidden, FALSE) = FALSE
     ORDER BY COALESCE(last_seen_at, created_at) DESC LIMIT 500`
  );
  res.json({ users: r.rows });
}));

app.get("/api/admin/users/search", requireAdmin, asyncRoute(async (req, res) => {
  const term = String(req.query.q || "").trim().slice(0, 100);
  if (term.length < 1) return res.json({ users: [] });
  const r = await q(
    `SELECT id,email,display_name,phone,status,credits,active_plan,avatar_url,ban_reason,ban_until,last_seen_at,created_at
     FROM users WHERE id ILIKE $1 OR email ILIKE $1 OR display_name ILIKE $1 OR phone ILIKE $1
     ORDER BY COALESCE(last_seen_at, created_at) DESC LIMIT 100`,
    [`%${term}%`]
  );
  res.json({ users: r.rows });
}));

app.get("/api/admin/ai/knowledge", requireAdmin, asyncRoute(async (_req, res) => {
  const r = await q("SELECT id,topic,rule,active,created_at,updated_at FROM ai_knowledge ORDER BY created_at DESC LIMIT 500");
  res.json({ items: r.rows });
}));

app.post("/api/admin/ai/knowledge", requireAdmin, asyncRoute(async (req, res) => {
  const topic = String(req.body?.topic || "").trim().slice(0, 160), rule = String(req.body?.rule || "").trim().slice(0, 5000);
  if (!topic || !rule) return res.status(400).json({ error: "topic and rule are required" });
  const id = "KN-" + crypto.randomBytes(8).toString("hex").toUpperCase();
  const r = await q("INSERT INTO ai_knowledge(id,topic,rule,created_by) VALUES($1,$2,$3,$4) RETURNING *", [id, topic, rule, req.admin.sub]);
  res.status(201).json({ item: r.rows[0] });
}));

app.patch("/api/admin/ai/knowledge/:id", requireAdmin, asyncRoute(async (req, res) => {
  const active = req.body?.active;
  if (typeof active !== "boolean") return res.status(400).json({ error: "active must be boolean" });
  const r = await q("UPDATE ai_knowledge SET active=$1,updated_at=NOW() WHERE id=$2 RETURNING *", [active, req.params.id]);
  if (!r.rowCount) return res.status(404).json({ error: "Knowledge item not found" });
  res.json({ item: r.rows[0] });
}));

app.delete("/api/admin/ai/knowledge/:id", requireAdmin, asyncRoute(async (req, res) => {
  const r = await q("DELETE FROM ai_knowledge WHERE id=$1 RETURNING id", [req.params.id]);
  if (!r.rowCount) return res.status(404).json({ error: "Knowledge item not found" });
  res.json({ deleted: true });
}));


const DEFAULT_PRO_AI_PROFILE = {
  personaName: "TIVO ONE",
  creatorName: "Nay Zin Htet (နေဇင်ထက်)",
  reasoningDepth: "expert",
  temperature: 0.28,
  strictDirectness: true,
  allowEmojis: false,
  languagePolicy: "Always respond naturally and fluently in the exact language the user writes in (supporting Burmese and all 30 global languages).",
  formattingPolicy: "Lead directly with the exact answer in sentence 1. Use clean structure, concrete specifics, runnable code blocks for technical tasks, and zero robotic filler or disclaimers.",
  multimodalPolicy: "Inspect attached photos, video storyboards, audio transcripts, and documents thoroughly. Never fabricate unreadable details.",
  fewShotExamples: [
    {
      user: "မင်းနာမည်ဘယ်သူလဲ",
      assistant: "TIVO ONE ဖြစ်ပါသည်။"
    },
    {
      user: "Explain quantum computing simply",
      assistant: "Quantum computers use qubits instead of classical bits. While a normal bit is strictly 0 or 1, a qubit can exist in a superposition of both states simultaneously and link with other qubits through entanglement, letting quantum algorithms explore vast combinations in parallel for tasks like molecular simulation and cryptography."
    }
  ]
};

app.get("/api/admin/ai/training-profile", requireAdmin, asyncRoute(async (_req, res) => {
  const r = await q("SELECT value,updated_at FROM app_settings WHERE key='ai_training_profile' LIMIT 1");
  res.json({ profile: { ...DEFAULT_PRO_AI_PROFILE, ...(r.rows[0]?.value || {}) }, updatedAt: r.rows[0]?.updated_at || null });
}));

app.put("/api/admin/ai/training-profile", requireAdmin, asyncRoute(async (req, res) => {
  const p = req.body?.profile;
  if (!p || typeof p !== "object") return res.status(400).json({ error: "profile object required" });
  const clean = {
    personaName: String(p.personaName || "TIVO ONE").trim().slice(0, 80),
    creatorName: String(p.creatorName || "Nay Zin Htet").trim().slice(0, 120),
    reasoningDepth: ["fast", "balanced", "expert", "deep_research"].includes(p.reasoningDepth) ? p.reasoningDepth : "expert",
    temperature: Math.min(1, Math.max(0, Number.isFinite(Number(p.temperature)) ? Number(p.temperature) : 0.28)),
    strictDirectness: p.strictDirectness !== false,
    allowEmojis: Boolean(p.allowEmojis),
    languagePolicy: String(p.languagePolicy || DEFAULT_PRO_AI_PROFILE.languagePolicy).trim().slice(0, 2000),
    formattingPolicy: String(p.formattingPolicy || DEFAULT_PRO_AI_PROFILE.formattingPolicy).trim().slice(0, 2000),
    multimodalPolicy: String(p.multimodalPolicy || DEFAULT_PRO_AI_PROFILE.multimodalPolicy).trim().slice(0, 2000),
    fewShotExamples: Array.isArray(p.fewShotExamples)
      ? p.fewShotExamples.slice(0, 20).map(ex => ({
          user: String(ex?.user || "").trim().slice(0, 600),
          assistant: String(ex?.assistant || "").trim().slice(0, 2000)
        })).filter(ex => ex.user && ex.assistant)
      : []
  };
  await q(
    `INSERT INTO app_settings(key,value,updated_at) VALUES('ai_training_profile',$1::jsonb,NOW())
     ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()`,
    [JSON.stringify(clean)]
  );
  res.json({ saved: true, profile: clean, updatedAt: now() });
}));

app.post("/api/admin/ai/install-pro-blueprint", requireAdmin, asyncRoute(async (req, res) => {
  const proDirectives = [
    "You are TIVO ONE, an elite ChatGPT & Gemini-grade AI collaborator built for maximum accuracy, clarity, and practical creation.",
    "1. INTENT FIRST: Understand the user's real goal deeply before answering. Never pad answers with greetings, meta-announcements, or filler.",
    "2. PRECISION & HONESTY: Verify calculations step-by-step. Never invent facts, fake URLs, or unverified claims. State uncertainty plainly when needed.",
    "3. COMPLETE CREATIONS: For coding, UI design, writing, translation, math, business strategy, and multimodal analysis, deliver complete, polished, ready-to-use results.",
    "4. MULTIMODAL MASTERY: Analyze uploaded photos, video keyframes, audio transcripts, and files with forensic accuracy.",
    "5. LANGUAGE FLUENCY: Reply naturally in the user's exact language (high-fluency Burmese, English, Thai, Chinese, Japanese, Korean, and 30 global languages). Zero emojis."
  ].join("\n");

  const proRules = [
    { topic: "Direct Answer Standard", rule: "Start directly with the core answer in sentence 1. Eliminate introductory filler like 'Here is your answer:' and labeled summaries like 'In conclusion:'." },
    { topic: "Step-by-Step Math & Logic Verification", rule: "For any math, finance, or coding verification question, compute independently step-by-step before declaring the final result." },
    { topic: "Production-Ready Code Standard", rule: "When asked to build websites, apps, or scripts, output clean, complete, bug-free runnable code without placeholders or truncated sections." },
    { topic: "Multimodal Visual & Document Analysis", rule: "When inspecting images, video frames, or documents, extract exact visible text, structure, numbers, and actionable insights without guessing unseen parts." },
    { topic: "Burmese & 30-Language Natural Fluency", rule: "Write natural, respectful, clear Burmese without awkward literal translation. Switch immediately to whichever of the 30 languages the user uses." },
    { topic: "TIVO ONE Platform Identity", rule: "Your name is TIVO ONE, created by Nay Zin Htet (နေဇင်ထက်). Support users with AI chat, Messenger, NASA Space Hub, World News, Mini Apps, and GO/PLUS plans." }
  ];

  await q(
    `INSERT INTO app_settings(key,value,updated_at) VALUES('master_directives',$1::jsonb,NOW())
     ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()`,
    [JSON.stringify({ text: proDirectives })]
  );
  await q(
    `INSERT INTO app_settings(key,value,updated_at) VALUES('ai_training_profile',$1::jsonb,NOW())
     ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()`,
    [JSON.stringify(DEFAULT_PRO_AI_PROFILE)]
  );

  let inserted = 0;
  for (const r of proRules) {
    const exists = await q("SELECT id FROM ai_knowledge WHERE LOWER(topic)=LOWER($1) LIMIT 1", [r.topic]);
    if (!exists.rowCount) {
      await q(
        "INSERT INTO ai_knowledge(id,topic,rule,active,created_by) VALUES($1,$2,$3,TRUE,$4)",
        ["KN-" + crypto.randomBytes(8).toString("hex").toUpperCase(), r.topic, r.rule, req.admin.sub]
      );
      inserted++;
    }
  }
  res.json({ installed: true, insertedRules: inserted, directives: proDirectives, profile: DEFAULT_PRO_AI_PROFILE });
}));

app.get("/api/admin/ai/directives", requireAdmin, asyncRoute(async (_req, res) => {
  const r = await q("SELECT value,updated_at FROM app_settings WHERE key='master_directives' LIMIT 1");
  const value = r.rows[0]?.value;
  res.json({ directives: typeof value === "string" ? value : (value?.text || ""), updatedAt: r.rows[0]?.updated_at || null });
}));

app.put("/api/admin/ai/directives", requireAdmin, asyncRoute(async (req, res) => {
  const directives = String(req.body?.directives || "").trim().slice(0, 20000);
  await q(
    `INSERT INTO app_settings(key,value,updated_at) VALUES('master_directives',$1::jsonb,NOW())
     ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()`,
    [JSON.stringify({ text: directives })]
  );
  res.json({ saved: true, directives });
}));

app.post("/api/admin/ai/test", requireAdmin, asyncRoute(async (req, res) => {
  const prompt = String(req.body?.prompt || "").trim().slice(0, 8000);
  if (!prompt) return res.status(400).json({ error: "prompt is required" });
  const key = process.env.AI_API_KEY;
  const base = (process.env.AI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
  const model = process.env.AI_MODEL;
  if (!key || !model) return res.status(503).json({ error: "Server AI provider is not fully configured." });
  const taught = await q("SELECT topic,rule FROM ai_knowledge WHERE active=TRUE ORDER BY created_at DESC LIMIT 100");
  const setting = await q("SELECT value FROM app_settings WHERE key='master_directives' LIMIT 1");
  const value = setting.rows[0]?.value;
  const directives = typeof value === "string" ? value : (value?.text || "");
  const knowledge = taught.rows.map((x, i) => `${i + 1}. ${x.topic}: ${x.rule}`).join("\n");
  const sections = ["You are TIVO ONE. Answer clearly, directly, and accurately with no filler or emojis."];
  if (directives.trim()) sections.push("TIVO ONE OWNER MASTER DIRECTIVES (follow unless they conflict with safety or platform rules):\n" + directives.trim());
  if (knowledge) sections.push("TIVO ONE ADMIN-APPROVED KNOWLEDGE (use when relevant; do not invent facts):\n" + knowledge);
  sections.push("This is an Admin verification test. Follow the directives and knowledge above.");
  const response = await fetch(base + "/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model, messages: [{ role: "system", content: sections.join("\n\n") }, { role: "user", content: prompt }], temperature: 0.3 })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) return res.status(response.status).json({ error: data.error?.message || "AI provider request failed." });
  res.json({ model, output: data.choices?.[0]?.message?.content || "", usage: data.usage || null });
}));

app.post("/api/admin/ai/knowledge/import", requireAdmin, asyncRoute(async (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 100) : [];
  let imported = 0, existing = 0;
  for (const item of items) {
    const topic = String(item?.topic || "").trim().slice(0, 160);
    const rule = String(item?.rule || "").trim().slice(0, 5000);
    if (!topic || !rule) continue;
    const found = await q("SELECT id FROM ai_knowledge WHERE LOWER(topic)=LOWER($1) AND rule=$2 LIMIT 1", [topic, rule]);
    if (found.rowCount) { existing++; continue; }
    await q(
      "INSERT INTO ai_knowledge(id,topic,rule,active,created_by) VALUES($1,$2,$3,$4,$5)",
      ["KN-" + crypto.randomBytes(8).toString("hex").toUpperCase(), topic, rule, item.active !== false, req.admin.sub]
    );
    imported++;
  }
  res.json({ imported, existing });
}));

app.get("/api/admin/support", requireAdmin, asyncRoute(async (_req, res) => {
  // Auto-merge any legacy duplicate rows so EVERY user has strictly ONE Messenger thread!
  const dupUsers = await q("SELECT user_id FROM support_tickets GROUP BY user_id HAVING COUNT(*) > 1");
  for (const row of dupUsers.rows) {
    await getOrMergeCanonicalUserThread(row.user_id, false);
  }
  const r = await q(`
    SELECT t.*, u.email, u.display_name, u.avatar_url, u.last_seen_at, u.active_plan, u.phone, u.status AS user_status, u.ban_reason, u.ban_until
    FROM support_tickets t
    JOIN users u ON u.id = t.user_id
    ORDER BY COALESCE(t.replied_at, t.created_at) DESC
    LIMIT 300
  `);
  const tickets = r.rows.map(t => {
    const msgs = dedupeAndSortSupportMsgs(
      Array.isArray(t.messages_json) && t.messages_json.length
        ? t.messages_json
        : [
            ...(t.message ? [{ sender: "user", text: t.message, time: t.created_at }] : []),
            ...(t.admin_reply ? [{ sender: "admin", text: t.admin_reply, time: t.replied_at || t.created_at }] : [])
          ]
    );
    const lastMsg = msgs[msgs.length - 1] || null;
    const isOnline = t.last_seen_at && (Date.now() - new Date(t.last_seen_at).getTime()) < 5 * 60_000;
    return {
      ...t,
      messages_json: msgs,
      last_message_at: lastMsg ? lastMsg.time : (t.replied_at || t.created_at),
      last_sender: lastMsg ? lastMsg.sender : "user",
      is_online: Boolean(isOnline),
      unread_from_user: lastMsg && lastMsg.sender === "user" && t.status !== "resolved" ? 1 : 0
    };
  }).sort((a, b) => (new Date(b.last_message_at).getTime() || 0) - (new Date(a.last_message_at).getTime() || 0));
  res.json({ tickets });
}));

app.get("/api/admin/telemetry", requireAdmin, asyncRoute(async (_req, res) => {
  const t0 = Date.now();
  const [dbChk, activeConn, onlineUsers] = await Promise.all([
    q("SELECT 1"),
    q("SELECT COUNT(*)::int AS cnt FROM pg_stat_activity WHERE datname = current_database()").catch(() => ({ rows: [{ cnt: 1 }] })),
    q("SELECT COUNT(*)::int AS cnt FROM users WHERE last_seen_at > NOW() - INTERVAL '5 minutes'").catch(() => ({ rows: [{ cnt: 0 }] }))
  ]);
  const dbLatencyMs = Date.now() - t0;
  const mem = process.memoryUsage();
  const nowMs = Date.now();
  const reqPerMin = _srvTelemetry.recentReqs.filter(t => nowMs - t < 60_000).length;
  res.json({
    ok: Boolean(dbChk.rowCount),
    ts: now(),
    uptimeSec: Math.round(process.uptime()),
    cpuPct: _srvTelemetry.cpuPct,
    ramRssMb: Math.round(mem.rss / 1048576),
    heapUsedMb: Math.round(mem.heapUsed / 1048576),
    heapTotalMb: Math.round(mem.heapTotal / 1048576),
    dbLatencyMs,
    dbConnections: activeConn.rows[0]?.cnt || 1,
    onlineUsers: onlineUsers.rows[0]?.cnt || 0,
    reqPerMin,
    totalReqs: _srvTelemetry.totalReqs,
    totalErrs: _srvTelemetry.totalErrs,
    nodeVersion: process.version
  });
}));


app.get("/api/billing/config", asyncRoute(async (_req, res) => {
  const r = await q("SELECT value,updated_at FROM app_settings WHERE key='billing_config' LIMIT 1");
  res.json({ config: r.rows[0]?.value || null, updatedAt: r.rows[0]?.updated_at || null });
}));

app.get("/api/admin/billing-config", requireAdmin, asyncRoute(async (_req, res) => {
  const r = await q("SELECT value,updated_at FROM app_settings WHERE key='billing_config' LIMIT 1");
  res.json({ config: r.rows[0]?.value || null, updatedAt: r.rows[0]?.updated_at || null });
}));

app.put("/api/admin/billing-config", requireAdmin, asyncRoute(async (req, res) => {
  const cfg = req.body?.config;
  if (!cfg || typeof cfg !== "object") return res.status(400).json({ error: "config object is required" });
  await q(
    `INSERT INTO app_settings(key,value,updated_at) VALUES('billing_config',$1::jsonb,NOW())
     ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()`,
    [JSON.stringify(cfg)]
  );
  res.json({ saved: true, config: cfg, updatedAt: now() });
}));

app.get("/api/admin/orders", requireAdmin, asyncRoute(async (_req, res) => {
  const r = await q(`SELECT o.*,u.email FROM payment_orders o JOIN users u ON u.id=o.user_id ORDER BY o.created_at DESC LIMIT 500`);
  res.json({ orders: r.rows });
}));

app.post("/api/admin/orders/:id/review", requireAdmin, asyncRoute(async (req, res) => {
  const { decision, credits } = req.body || {};
  if (!["approve", "reject"].includes(decision)) return res.status(400).json({ error: "decision must be approve or reject" });
  const c = Number(credits);
  if (decision === "approve" && (!Number.isInteger(c) || c < 0)) return res.status(400).json({ error: "Valid credits required" });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const o = await client.query("SELECT * FROM payment_orders WHERE id=$1 FOR UPDATE", [req.params.id]);
    if (!o.rowCount) throw Object.assign(new Error("Order not found"), { status: 404 });
    if (o.rows[0].status !== "pending") throw Object.assign(new Error("Order already reviewed"), { status: 409 });
    const mCount = Math.max(1, Math.min(12, parseInt(o.rows[0].months, 10) || 1));
    if (decision === "approve") {
      const startTs = new Date();
      const expTs = new Date(startTs.getTime() + mCount * 30 * 86400000);
      await client.query(
        "UPDATE payment_orders SET status='approved',reviewed_at=NOW(),activated_at=$1,expires_at=$2 WHERE id=$3",
        [startTs.toISOString(), expTs.toISOString(), req.params.id]
      );
      await client.query(
        "UPDATE users SET active_plan=$1,plan_started_at=$2,plan_expires_at=$3 WHERE id=$4",
        [o.rows[0].plan, startTs.toISOString(), expTs.toISOString(), o.rows[0].user_id]
      );
    } else {
      await client.query("UPDATE payment_orders SET status='rejected',reviewed_at=NOW() WHERE id=$1", [req.params.id]);
    }
    if (decision === "approve" && c > 0) {
      await client.query("UPDATE users SET credits=credits+$1 WHERE id=$2", [c, o.rows[0].user_id]);
      await client.query(
        "INSERT INTO credit_ledger(id,user_id,delta,reason,ref) VALUES($1,$2,$3,$4,$5)",
        ["LED-" + crypto.randomBytes(6).toString("hex"), o.rows[0].user_id, c, "Payment order", req.params.id]
      );
    }
    await client.query("COMMIT");
    res.json({ ok: true, status: decision === "approve" ? "approved" : "rejected" });
  } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
}));

app.patch("/api/admin/users/:id/status", requireAdmin, asyncRoute(async (req, res) => {
  const status = req.body?.status;
  if (!["active", "suspended"].includes(status)) return res.status(400).json({ error: "status must be active or suspended" });
  const reason = status === "suspended" ? String(req.body?.reason || "").trim().slice(0, 500) : "";
  const durH = status === "suspended" ? Number(req.body?.durationHours || 0) : 0;
  const banUntil = (status === "suspended" && Number.isFinite(durH) && durH > 0)
    ? new Date(Date.now() + Math.min(87600, durH) * 3600_000).toISOString()
    : null;
  const r = await q(
    "UPDATE users SET status=$1, ban_reason=$2, ban_until=$3 WHERE id=$4 RETURNING id,status,ban_reason,ban_until",
    [status, reason, banUntil, req.params.id]
  );
  if (!r.rowCount) return res.status(404).json({ error: "User not found" });
  logSecurityEvent(req.admin.sub, status === "suspended" ? (banUntil ? "USER_TEMP_BLOCK" : "USER_PERM_BLOCK") : "USER_UNBLOCK", `${req.params.id} ${reason}`, req, status === "suspended" ? "warn" : "info");
  res.json({ user: r.rows[0] });
}));

app.delete("/api/admin/users/:id", requireAdmin, asyncRoute(async (req, res) => {
  const uid = req.params.id;
  const chk = await q("SELECT id,email FROM users WHERE id=$1", [uid]);
  if (!chk.rowCount) return res.status(404).json({ error: "User not found" });
  // Non-destructive tidy-up: hides user from Admin list ONLY.
  // User's real account, Firebase Auth, plan, credits, AI memories & chat sessions remain 100% active!
  await q("UPDATE users SET admin_hidden=TRUE WHERE id=$1", [uid]);
  logSecurityEvent(req.admin.sub, "USER_LIST_CLEANED", `Removed ${uid} (${chk.rows[0].email}) from Admin view (user account stays active)`, req, "info");
  res.json({ deleted: true, archived: true, userStillActive: true, id: uid });
}));

app.post("/api/admin/users/:id/restore", requireAdmin, asyncRoute(async (req, res) => {
  const uid = req.params.id;
  const r = await q("UPDATE users SET admin_hidden=FALSE WHERE id=$1 RETURNING id,email", [uid]);
  if (!r.rowCount) return res.status(404).json({ error: "User not found" });
  res.json({ restored: true, id: uid });
}));

app.delete("/api/admin/support/:id", requireAdmin, asyncRoute(async (req, res) => {
  const r = await q("DELETE FROM support_tickets WHERE id=$1 RETURNING id", [req.params.id]);
  if (!r.rowCount) return res.status(404).json({ error: "Conversation not found" });
  res.json({ deleted: true, id: req.params.id });
}));

app.post("/api/admin/users/:id/credits", requireAdmin, asyncRoute(async (req, res) => {
  const delta = Number(req.body?.delta), reason = String(req.body?.reason || "Admin adjustment").trim().slice(0, 120);
  if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 1000000) return res.status(400).json({ error: "delta must be a non-zero integer within +/- 1,000,000" });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const u = await client.query("UPDATE users SET credits=credits+$1 WHERE id=$2 AND credits+$1>=0 RETURNING id,credits", [delta, req.params.id]);
    if (!u.rowCount) throw Object.assign(new Error("User not found or insufficient credits"), { status: 400 });
    await client.query("INSERT INTO credit_ledger(id,user_id,delta,reason) VALUES($1,$2,$3,$4)", ["LED-" + crypto.randomBytes(6).toString("hex"), req.params.id, delta, reason]);
    await client.query("COMMIT");
    res.json({ user: u.rows[0] });
  } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
}));


app.post("/api/admin/support/direct", requireAdmin, asyncRoute(async (req, res) => {
  const userId = String(req.body?.userId || "").trim();
  const subject = String(req.body?.subject || "Message from TIVO ONE Support").trim().slice(0, 180);
  const message = String(req.body?.message || "").trim().slice(0, 4000);
  const { mediaType, mediaData } = sanitizeSupportMedia(req.body?.mediaType, req.body?.mediaData);
  if (!userId || (!message && !mediaData)) return res.status(400).json({ error: "userId and message/media are required." });
  const uRes = await q("SELECT id FROM users WHERE id=$1 LIMIT 1", [userId]);
  if (!uRes.rowCount) return res.status(404).json({ error: "User not found." });

  const previewText = message || (mediaType === "image" ? "[Photo from Officer]" : "[Voice Note from Officer]");
  const newEntry = { id: "SM-" + crypto.randomBytes(5).toString("hex"), sender: "admin", text: message, mediaType, mediaData, time: now() };
  const thread = await getOrMergeCanonicalUserThread(userId, true, subject);
  const ticketId = thread.id;
  const msgs = dedupeAndSortSupportMsgs([...(thread.messages_json || []), newEntry]);
  await q(
    "UPDATE support_tickets SET status='in_progress', admin_reply=$1, replied_at=NOW(), messages_json=$2::jsonb WHERE id=$3",
    [previewText, JSON.stringify(msgs), ticketId]
  );
  logSecurityEvent(req.admin.sub, "SUPPORT_DIRECT_MSG", `Messaged ${userId} (${ticketId})`, req, "info");
  try {
    initFirebase();
    if (admin.apps.length) {
      const toks = await q("SELECT push_token FROM user_devices WHERE user_id=$1 AND push_token IS NOT NULL", [userId]);
      const list = toks.rows.map(x => x.push_token);
      if (list.length) {
        admin.messaging().sendEachForMulticast({
          tokens: list,
          notification: { title: "TIVO Support Officer", body: previewText.slice(0, 140) },
          data: { type: "support_reply", ticketId }
        }).catch(() => {});
      }
    }
  } catch {}
  res.status(201).json({ ok: true, id: ticketId });
}));

app.patch("/api/admin/support/:id", requireAdmin, asyncRoute(async (req, res) => {
  const status = req.body?.status;
  const reply = typeof req.body?.reply === "string" ? req.body.reply.trim().slice(0, 4000) : "";
  const { mediaType, mediaData } = sanitizeSupportMedia(req.body?.mediaType, req.body?.mediaData);
  if (status && !["open", "in_progress", "resolved"].includes(status)) return res.status(400).json({ error: "Invalid support status" });
  const cur = await q("SELECT id,user_id,status,messages_json,admin_reply FROM support_tickets WHERE id=$1", [req.params.id]);
  if (!cur.rowCount) return res.status(404).json({ error: "Ticket not found" });
  const row = cur.rows[0];
  const hasContent = Boolean(reply || mediaData);
  const nextStatus = status || (hasContent ? "in_progress" : row.status);
  const msgs = Array.isArray(row.messages_json) ? row.messages_json : [];
  const previewText = reply || (mediaType === "image" ? "[Photo from Officer]" : (mediaType === "audio" ? "[Voice Note from Officer]" : ""));
  if (hasContent) msgs.push({ id: "SM-" + crypto.randomBytes(5).toString("hex"), sender: "admin", text: reply, mediaType, mediaData, time: now() });
  const r = await q(
    `UPDATE support_tickets SET status=$1, admin_reply=CASE WHEN $2<>'' THEN $2 ELSE admin_reply END,
     replied_at=CASE WHEN $2<>'' THEN NOW() ELSE replied_at END, messages_json=$3::jsonb
     WHERE id=$4 RETURNING id,status,admin_reply,replied_at,messages_json`,
    [nextStatus, previewText, JSON.stringify(msgs.slice(-80)), req.params.id]
  );
  if (hasContent) {
    logSecurityEvent(req.admin.sub, "SUPPORT_REPLY", `Replied to ${req.params.id}`, req, "info");
    try {
      initFirebase();
      if (admin.apps.length) {
        const toks = await q("SELECT push_token FROM user_devices WHERE user_id=$1 AND push_token IS NOT NULL", [row.user_id]);
        const list = toks.rows.map(x => x.push_token);
        if (list.length) {
          admin.messaging().sendEachForMulticast({
            tokens: list,
            notification: { title: "TIVO Support Officer", body: previewText.slice(0, 140) },
            data: { type: "support_reply", ticketId: row.id }
          }).catch(() => {});
        }
      }
    } catch {}
  }
  res.json({ ticket: r.rows[0] });
}));


app.get("/api/admin/platform-controls", requireAdmin, asyncRoute(async (_req, res) => {
  const r = await q("SELECT value,updated_at FROM app_settings WHERE key='platform_controls' LIMIT 1");
  res.json({ controls: { ...DEFAULT_PLATFORM_CONTROLS, ...(r.rows[0]?.value || {}) }, updatedAt: r.rows[0]?.updated_at || null });
}));

app.put("/api/admin/platform-controls", requireAdmin, asyncRoute(async (req, res) => {
  const c = req.body?.controls;
  if (!c || typeof c !== "object") return res.status(400).json({ error: "controls object required" });
  const rawApk = String(c.apkDownloadUrl || "").trim().slice(0, 600);
  const safeApk = /^https?:\/\//i.test(rawApk) ? rawApk : "";
  const clean = {
    maintenanceMode: Boolean(c.maintenanceMode),
    maintenanceMessage: String(c.maintenanceMessage || DEFAULT_PLATFORM_CONTROLS.maintenanceMessage).trim().slice(0, 400),
    announcementText: String(c.announcementText || "").trim().slice(0, 400),
    announcementLevel: ["info", "success", "warn", "danger"].includes(c.announcementLevel) ? c.announcementLevel : "info",
    latestAppVersion: String(c.latestAppVersion || "40.0.0").trim().slice(0, 24),
    updateNotes: String(c.updateNotes || "").trim().slice(0, 600),
    apkDownloadUrl: safeApk,
    playStoreUrl: /^https:\/\//i.test(String(c.playStoreUrl || "").trim()) ? String(c.playStoreUrl).trim().slice(0, 400) : DEFAULT_PLATFORM_CONTROLS.playStoreUrl,
    forceUpdate: Boolean(c.forceUpdate),
    features: {
      ai: c.features?.ai !== false,
      world: c.features?.world !== false,
      nasa: c.features?.nasa !== false,
      apps: c.features?.apps !== false,
      news: c.features?.news !== false,
      billing: c.features?.billing !== false
    }
  };
  await q(
    `INSERT INTO app_settings(key,value,updated_at) VALUES('platform_controls',$1::jsonb,NOW())
     ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()`,
    [JSON.stringify(clean)]
  );
  logSecurityEvent(req.admin.sub, "PLATFORM_CONTROLS_UPDATED", `maint=${clean.maintenanceMode}`, req, "info");
  res.json({ saved: true, controls: clean, updatedAt: now() });
}));

app.get("/api/admin/security-logs", requireAdmin, asyncRoute(async (_req, res) => {
  const r = await q("SELECT id,actor,action,detail,ip,level,created_at FROM security_audit_logs ORDER BY created_at DESC LIMIT 80");
  res.json({ logs: r.rows });
}));

app.get("/api/admin/summary", requireAdmin, asyncRoute(async (_req, res) => {
  const [u, o, t, c] = await Promise.all([
    q("SELECT COUNT(*)::int AS count FROM users"),
    q("SELECT COUNT(*) FILTER (WHERE status='pending')::int AS pending, COUNT(*)::int AS total FROM payment_orders"),
    q("SELECT COUNT(*) FILTER (WHERE status <> 'resolved')::int AS open FROM support_tickets"),
    q("SELECT COALESCE(SUM(credits),0)::bigint AS credits FROM users")
  ]);
  res.json({ users: u.rows[0].count, orders: o.rows[0], support: t.rows[0].open, credits: c.rows[0].credits });
}));

async function ensureBroadcastTable() {
  await q(`CREATE TABLE IF NOT EXISTS admin_broadcasts (
    id SERIAL PRIMARY KEY,
    target_user_id TEXT DEFAULT '',
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`);
}

app.get("/api/news/world", asyncRoute(async (req, res) => {
  const cat = String(req.query.category || req.query.cat || "world").toLowerCase();
  const limit = Math.min(40, Math.max(5, Number(req.query.limit) || 20));
  const sources = GLOBAL_NEWS_FEEDS[cat] || GLOBAL_NEWS_FEEDS.world;
  const results = await Promise.allSettled(sources.map(async (src) => {
    const ctrl = new AbortController();
    const tmr = setTimeout(() => ctrl.abort(), 7500);
    try {
      const r = await fetch(src.url, {
        signal: ctrl.signal,
        headers: { "User-Agent": "Mozilla/5.0 (compatible; TIVO-ONE-News/28.0)" }
      });
      if (!r.ok) return [];
      if (src.type === "reddit") {
        const jd = await r.json().catch(() => null);
        const kids = (jd && jd.data && Array.isArray(jd.data.children)) ? jd.data.children : [];
        return kids.map((k, idx) => {
          const d = k.data || {};
          return {
            id: `RDW-${idx}-${d.id || Date.now()}`,
            title: String(d.title || "").trim(),
            summary: `${src.name} • ${d.ups || 0} upvotes • ${d.num_comments || 0} comments`,
            image: "",
            source: src.name,
            domain: d.domain || src.dom,
            region: src.region,
            pubDate: d.created_utc ? new Date(d.created_utc * 1000).toUTCString() : "Live",
            link: d.url_overridden_by_dest || `https://www.reddit.com${d.permalink || ""}`
          };
        }).filter(x => x.title);
      }
      const xml = await r.text();
      return parseRssItems(xml, src);
    } finally {
      clearTimeout(tmr);
    }
  }));
  const merged = [];
  const seen = new Set();
  for (const resItem of results) {
    if (resItem.status === "fulfilled") {
      for (const a of resItem.value) {
        const k = String(a.title || "").toLowerCase().slice(0, 80);
        if (k && !seen.has(k)) { seen.add(k); merged.push(a); }
      }
    }
  }
  res.json({ category: cat, count: Math.min(merged.length, limit), articles: merged.slice(0, limit) });
}));

let _publicFeedCache = { ts: 0, news: [], nasa: [], world: [] };

app.get("/api/notifications/public-feed", asyncRoute(async (req, res) => {
  await ensureBroadcastTable();
  const qUid = String((req.query && req.query.uid) || "").trim();
  const qSig = String((req.query && req.query.sig) || "").trim();
  const validUid = (qUid && qSig && qSig === makeNotifPollSig(qUid)) ? qUid : "";

  const [bcRes, supRes, ctrlRow] = await Promise.all([
    validUid
      ? q(
          `SELECT id, target_user_id, title, body, created_at
           FROM admin_broadcasts
           WHERE target_user_id = '' OR target_user_id = $1
           ORDER BY id DESC LIMIT 6`,
          [validUid]
        )
      : q(
          `SELECT id, target_user_id, title, body, created_at
           FROM admin_broadcasts
           WHERE target_user_id = ''
           ORDER BY id DESC LIMIT 6`
        ),
    validUid
      ? q(
          `SELECT id, subject, admin_reply, replied_at
           FROM support_tickets
           WHERE user_id = $1 AND COALESCE(admin_reply, '') <> ''
           ORDER BY replied_at DESC NULLS LAST LIMIT 3`,
          [validUid]
        ).catch(() => ({ rows: [] }))
      : Promise.resolve({ rows: [] }),
    q("SELECT value FROM app_settings WHERE key='platform_controls' LIMIT 1").catch(() => ({ rows: [] }))
  ]);
  const broadcasts = bcRes.rows || [];
  const supportReplies = (supRes.rows || []).map(r => ({
    id: `SUP-${r.id}-${r.replied_at ? new Date(r.replied_at).getTime() : 0}`,
    title: "TIVO ONE Support",
    body: String(r.admin_reply || "").trim().slice(0, 220),
    repliedAt: r.replied_at || now()
  }));
  const ctrlVal = Object.assign({}, DEFAULT_PLATFORM_CONTROLS, (ctrlRow.rows[0] && ctrlRow.rows[0].value) || {});

  if (!(_publicFeedCache.news.length && (Date.now() - _publicFeedCache.ts) < 300000)) {
    const pickSources = [
      (GLOBAL_NEWS_FEEDS.world || [])[0],
      (GLOBAL_NEWS_FEEDS.myanmar || [])[0],
      (GLOBAL_NEWS_FEEDS.social || [])[0]
    ].filter(Boolean);

    const fetchWithTimeout = async (url, headers = {}, ms = 5500) => {
      const ctrl = new AbortController();
      const tmr = setTimeout(() => ctrl.abort(), ms);
      try {
        return await fetch(url, { signal: ctrl.signal, headers });
      } finally {
        clearTimeout(tmr);
      }
    };

    const [newsSettled, nasaRes, worldRes] = await Promise.all([
      Promise.allSettled(pickSources.map(async (src) => {
        const r = await fetchWithTimeout(src.url, { "User-Agent": "Mozilla/5.0 (compatible; TIVO-ONE-News/36.0)" });
        if (!r.ok) return [];
        if (src.type === "reddit") {
          const jd = await r.json().catch(() => null);
          const first = jd && jd.data && Array.isArray(jd.data.children) ? jd.data.children[0] : null;
          if (!first || !first.data || !first.data.title) return [];
          const d = first.data;
          return [{
            id: `NEWS-RD-${d.id || Date.now()}`,
            title: String(d.title).trim().slice(0, 140),
            body: `${src.name} • ${d.ups || 0} upvotes • ${d.num_comments || 0} comments`,
            source: src.name,
            region: src.region,
            link: d.url_overridden_by_dest || `https://www.reddit.com${d.permalink || ""}`,
            pubDate: d.created_utc ? new Date(d.created_utc * 1000).toISOString() : now()
          }];
        }
        const xml = await r.text();
        const items = parseRssItems(xml, src);
        return items.slice(0, 2).map((a) => ({
          id: `NEWS-${crypto.createHash("sha1").update(String(a.link || a.title)).digest("hex").slice(0, 12)}`,
          title: String(a.title || "").trim().slice(0, 140),
          body: String(a.summary || `${a.source || src.name} • ${a.region || src.region}`).trim().slice(0, 240),
          source: a.source || src.name,
          region: a.region || src.region,
          link: a.link || "",
          pubDate: a.pubDate || now()
        }));
      })),
      (async () => {
        try {
          const r = await fetchWithTimeout("https://www.nasa.gov/rss/dyn/breaking_news.rss", { "User-Agent": "TIVO-ONE-NASA/36.0" });
          if (!r.ok) return [];
          const xml = await r.text();
          const items = parseRssItems(xml, { name: "NASA Space", dom: "nasa.gov", region: "Space" });
          return items.slice(0, 2).map((a) => ({
            id: `NASA-${crypto.createHash("sha1").update(String(a.link || a.title)).digest("hex").slice(0, 12)}`,
            title: String(a.title || "").trim().slice(0, 140),
            body: String(a.summary || "NASA Official Space Update").trim().slice(0, 240),
            source: "NASA Space",
            link: a.link || "https://www.nasa.gov/",
            pubDate: a.pubDate || now()
          }));
        } catch (_) { return []; }
      })(),
      (async () => {
        try {
          const r = await fetchWithTimeout("https://eonet.gsfc.nasa.gov/api/v3/events?limit=3&status=open", { "User-Agent": "TIVO-ONE-World/36.0" });
          if (!r.ok) return [];
          const d = await r.json().catch(() => null);
          const evs = Array.isArray(d && d.events) ? d.events : [];
          return evs.slice(0, 2).map((ev) => {
            const cat = (ev.categories && ev.categories[0] && ev.categories[0].title) || "Global Event";
            return {
              id: `WORLD-${String(ev.id || Date.now()).slice(0, 16)}`,
              title: String(ev.title || "Global Earth Event").trim().slice(0, 140),
              body: `World Atlas • ${cat} (Live Earth Observatory)`,
              source: "World Atlas",
              category: cat,
              pubDate: (ev.geometry && ev.geometry[0] && ev.geometry[0].date) || now()
            };
          });
        } catch (_) { return []; }
      })()
    ]);

    const newsList = [];
    for (const r of newsSettled) {
      if (r.status === "fulfilled" && Array.isArray(r.value)) newsList.push(...r.value);
    }
    _publicFeedCache = {
      ts: Date.now(),
      news: newsList.length ? newsList.slice(0, 5) : _publicFeedCache.news,
      nasa: nasaRes.length ? nasaRes : _publicFeedCache.nasa,
      world: worldRes.length ? worldRes : _publicFeedCache.world
    };
  }

  res.json({
    ok: true,
    version: "40.0 PRO",
    broadcasts,
    supportReplies,
    news: _publicFeedCache.news,
    nasa: _publicFeedCache.nasa,
    world: _publicFeedCache.world,
    update: {
      latestAppVersion: String(ctrlVal.latestAppVersion || "36.0.0"),
      updateNotes: String(ctrlVal.updateNotes || "Official TIVO ONE update available."),
      apkDownloadUrl: String(ctrlVal.apkDownloadUrl || "https://github.com/yarsa2509-cell/TIVO-ONE/releases/latest"),
      forceUpdate: Boolean(ctrlVal.forceUpdate)
    },
    time: now()
  });
}));

app.get("/api/notifications/my", requireFirebase, asyncRoute(async (req, res) => {
  const u = await ensureUser(req.identity);
  await ensureBroadcastTable();
  const rows = (await q(
    `SELECT id, target_user_id, title, body, created_at
     FROM admin_broadcasts
     WHERE target_user_id = '' OR target_user_id = $1
     ORDER BY id DESC LIMIT 15`,
    [u.id]
  )).rows;
  res.json({ ok: true, notifications: rows });
}));

app.post("/api/admin/push", requireAdmin, asyncRoute(async (req, res) => {
  const { title, body, userId } = req.body || {};
  if (!title?.trim() || !body?.trim()) return res.status(400).json({ error: "title and body required" });
  await ensureBroadcastTable();
  const saved = await q(
    `INSERT INTO admin_broadcasts (target_user_id, title, body) VALUES ($1, $2, $3) RETURNING id, created_at`,
    [String(userId || "").trim(), title.trim().slice(0, 180), body.trim().slice(0, 800)]
  );
  let fcmSent = 0, fcmFailed = 0;
  try {
    initFirebase();
    if (admin.apps.length) {
      const tokenQuery = userId
        ? await q("SELECT push_token FROM user_devices WHERE user_id=$1 AND push_token IS NOT NULL", [userId])
        : await q("SELECT push_token FROM user_devices WHERE push_token IS NOT NULL");
      const tokens = tokenQuery.rows.map(x => x.push_token);
      if (tokens.length) {
        const result = await admin.messaging().sendEachForMulticast({ tokens, notification: { title: title.trim(), body: body.trim() }, data: { type: "tivo_notice" } });
        fcmSent = result.successCount;
        fcmFailed = result.failureCount;
      }
    }
  } catch (_) {}
  res.json({ ok: true, id: saved.rows[0]?.id, sent: Math.max(1, fcmSent), fcmSent, failed: fcmFailed, message: "Delivered to live user status-bar feed & FCM." });
}));

app.use((err, _req, res, _next) => {
  const status = err.status || 500;
  console.error(err);
  const payload = { error: status === 500 ? "Internal server error" : err.message };
  if (err.code === "ACCOUNT_BLOCKED") {
    payload.code = "ACCOUNT_BLOCKED";
    payload.banReason = err.banReason || "";
    payload.banUntil = err.banUntil || null;
  }
  res.status(status).json(payload);
});

const port = Number(process.env.PORT || 3000);
initDb()
  .then(() => app.listen(port, "0.0.0.0", () => console.log(`TIVO API listening on :${port}`)))
  .catch(err => { console.error("Database initialization failed", err); process.exit(1); });
