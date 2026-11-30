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
app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
const allowedOrigins = (process.env.CORS_ORIGINS || "https://tivo-one.web.app,https://tivo-one.firebaseapp.com").split(",").map(x => x.trim()).filter(Boolean);
app.use(cors({ origin(origin, cb) { if (!origin || allowedOrigins.includes(origin)) return cb(null, true); return cb(new Error("Origin is not allowed by CORS.")); }, credentials: true }));
app.use(express.json({ limit: "2mb" }));
app.use(rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false }));

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_SSL === "true" ? { rejectUnauthorized: false } : undefined });
const q = (sql, args=[]) => pool.query(sql, args);
const now = () => new Date().toISOString();

async function initDb() {
  await q(`CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, firebase_uid TEXT UNIQUE NOT NULL, email TEXT NOT NULL,
    display_name TEXT DEFAULT '', phone TEXT DEFAULT '', created_at TIMESTAMPTZ DEFAULT NOW(),
    status TEXT DEFAULT 'active', credits INTEGER DEFAULT 0
  )`);
  await q(`CREATE TABLE IF NOT EXISTS credit_ledger (
    id TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id), delta INTEGER NOT NULL,
    reason TEXT NOT NULL, ref TEXT, created_at TIMESTAMPTZ DEFAULT NOW()
  )`);
  await q(`CREATE TABLE IF NOT EXISTS payment_orders (
    id TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id), plan TEXT NOT NULL,
    amount NUMERIC NOT NULL, currency TEXT NOT NULL, status TEXT DEFAULT 'pending',
    proof_url TEXT, created_at TIMESTAMPTZ DEFAULT NOW(), reviewed_at TIMESTAMPTZ
  )`);
  await q(`CREATE TABLE IF NOT EXISTS support_tickets (
    id TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id), subject TEXT NOT NULL,
    message TEXT NOT NULL, status TEXT DEFAULT 'open', created_at TIMESTAMPTZ DEFAULT NOW()
  )`);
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
    sender_id TEXT REFERENCES users(id), body TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW(),
    edited_at TIMESTAMPTZ, deleted_at TIMESTAMPTZ
  )`);
  await q(`CREATE INDEX IF NOT EXISTS messages_conversation_created_idx ON messages(conversation_id,created_at DESC)`);
  await q(`CREATE TABLE IF NOT EXISTS ai_knowledge (
    id TEXT PRIMARY KEY, topic TEXT NOT NULL, rule TEXT NOT NULL, active BOOLEAN NOT NULL DEFAULT TRUE,
    created_by TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW()
  )`);
  await q(`CREATE TABLE IF NOT EXISTS email_registration_otps (
    email TEXT PRIMARY KEY, code_hash TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, last_sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    verified_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
}
function initFirebase() {
  if (admin.apps.length) return;
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) return;
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(raw)) });
}
function asyncRoute(fn) { return (req,res,next) => Promise.resolve(fn(req,res,next)).catch(next); }
const requireFirebase = asyncRoute(async (req,res,next) => {
  initFirebase();
  if (!admin.apps.length) return res.status(503).json({ error: "Firebase Auth is not configured on the server." });
  const h = req.headers.authorization || "";
  if (!h.startsWith("Bearer ")) return res.status(401).json({ error: "Missing Firebase ID token." });
  req.identity = await admin.auth().verifyIdToken(h.slice(7), true);
  next();
});
function requireAdmin(req,res,next) {
  const h = req.headers.authorization || "";
  if (!h.startsWith("Bearer ")) return res.status(401).json({ error: "Admin token required." });
  try {
    const p = jwt.verify(h.slice(7), process.env.ADMIN_JWT_SECRET);
    if (p.role !== "admin") throw new Error("role");
    req.admin = p; next();
  } catch { res.status(401).json({ error: "Invalid admin session." }); }
}
async function ensureUser(identity) {
  const email = (identity.email || "").toLowerCase();
  if (!email) throw Object.assign(new Error("Google/email account must provide an email."), { status: 400 });
  const existing = await q("SELECT * FROM users WHERE firebase_uid=$1", [identity.uid]);
  if (existing.rowCount) {
    if (existing.rows[0].status !== "active") throw Object.assign(new Error("This account is suspended. Contact TIVO ONE support."), {status:403});
    return existing.rows[0];
  }
  const id = "TIVO-" + crypto.randomBytes(5).toString("hex").toUpperCase();
  const r = await q(`INSERT INTO users(id,firebase_uid,email,display_name) VALUES($1,$2,$3,$4)
    ON CONFLICT(firebase_uid) DO UPDATE SET email=EXCLUDED.email RETURNING *`,
    [id, identity.uid, email, identity.name || ""]);
  return r.rows[0];
}
// Registration-only Gmail OTP. OTPs are stored as keyed hashes, expire in five minutes,
// have a strict attempt limit, and are never returned to the browser.
const OTP_TTL_MS = 5 * 60 * 1000;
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
  await q(`INSERT INTO email_registration_otps(email,code_hash,expires_at,attempts,last_sent_at,verified_at)
    VALUES($1,$2,NOW()+INTERVAL '5 minutes',0,NOW(),NULL)
    ON CONFLICT(email) DO UPDATE SET code_hash=EXCLUDED.code_hash,expires_at=EXCLUDED.expires_at,
      attempts=0,last_sent_at=NOW(),verified_at=NULL`, [email, otpDigest(email, code)]);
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

app.get("/api/health", asyncRoute(async (_req,res) => {
  await q("SELECT 1");
  res.json({ ok:true, service:"TIVO ONE API", database:"connected", time:now() });
}));
app.get("/api/auth/me", requireFirebase, asyncRoute(async (req,res) => {
  const u = await ensureUser(req.identity);
  res.json({ user:{ id:u.id, email:u.email, displayName:u.display_name, credits:u.credits, status:u.status } });
}));
app.get("/api/credits", requireFirebase, asyncRoute(async (req,res) => {
  const u = await ensureUser(req.identity);
  const r = await q("SELECT id,delta,reason,ref,created_at FROM credit_ledger WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100",[u.id]);
  res.json({ balance:u.credits, ledger:r.rows });
}));
// User directory search: only active users; do not expose private email to other users.
app.get("/api/users/search", requireFirebase, asyncRoute(async (req,res) => {
  const u = await ensureUser(req.identity);
  const term = String(req.query.q || "").trim().replace(/[\%_]/g, "").slice(0,80);
  if (term.length < 2) return res.json({ users: [] });
  const r = await q(`SELECT id,display_name,status FROM users
    WHERE status='active' AND id<>$1 AND (id ILIKE $2 OR display_name ILIKE $2)
    ORDER BY display_name LIMIT 25`, [u.id, `%${term}%`]);
  res.json({ users:r.rows });
}));
app.get("/api/messenger/conversations", requireFirebase, asyncRoute(async (req,res) => {
  const u = await ensureUser(req.identity);
  const r = await q(`SELECT c.id,c.kind,c.title,c.updated_at,
    (SELECT body FROM messages m WHERE m.conversation_id=c.id AND m.deleted_at IS NULL ORDER BY m.created_at DESC LIMIT 1) AS last_message
    FROM conversations c JOIN conversation_members cm ON cm.conversation_id=c.id
    WHERE cm.user_id=$1 ORDER BY c.updated_at DESC LIMIT 100`, [u.id]);
  res.json({ conversations:r.rows });
}));
app.post("/api/messenger/conversations", requireFirebase, asyncRoute(async (req,res) => {
  const u = await ensureUser(req.identity);
  const otherId = String(req.body?.userId || "").trim();
  if (!otherId || otherId===u.id) return res.status(400).json({error:"A different userId is required."});
  const other = await q("SELECT id FROM users WHERE id=$1 AND status='active'",[otherId]);
  if (!other.rowCount) return res.status(404).json({error:"Active user not found."});
  const existing = await q(`SELECT c.id FROM conversations c
    JOIN conversation_members a ON a.conversation_id=c.id AND a.user_id=$1
    JOIN conversation_members b ON b.conversation_id=c.id AND b.user_id=$2
    WHERE c.kind='direct' AND (SELECT COUNT(*) FROM conversation_members x WHERE x.conversation_id=c.id)=2 LIMIT 1`,[u.id,otherId]);
  if (existing.rowCount) return res.json({id:existing.rows[0].id,created:false});
  const id="CONV-"+crypto.randomBytes(9).toString("hex").toUpperCase();
  const client=await pool.connect();
  try { await client.query("BEGIN"); await client.query("INSERT INTO conversations(id,kind,created_by) VALUES($1,'direct',$2)",[id,u.id]);
    await client.query("INSERT INTO conversation_members(conversation_id,user_id) VALUES($1,$2),($1,$3)",[id,u.id,otherId]); await client.query("COMMIT");
  } catch(e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  res.status(201).json({id,created:true});
}));
app.get("/api/messenger/conversations/:id/messages", requireFirebase, asyncRoute(async (req,res) => {
  const u=await ensureUser(req.identity);
  const member=await q("SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2",[req.params.id,u.id]);
  if (!member.rowCount) return res.status(403).json({error:"Not a member of this conversation."});
  const before=req.query.before ? new Date(req.query.before) : null;
  const r=await q(`SELECT m.id,m.body,m.created_at,m.sender_id,u.display_name AS sender_name
    FROM messages m JOIN users u ON u.id=m.sender_id WHERE m.conversation_id=$1 AND m.deleted_at IS NULL
    AND ($2::timestamptz IS NULL OR m.created_at<$2) ORDER BY m.created_at DESC LIMIT 100`,[req.params.id,before && !Number.isNaN(before.getTime()) ? before : null]);
  res.json({messages:r.rows.reverse()});
}));
app.post("/api/messenger/conversations/:id/messages", requireFirebase, asyncRoute(async (req,res) => {
  const u=await ensureUser(req.identity); const body=String(req.body?.body || "").trim();
  if (!body || body.length>10000) return res.status(400).json({error:"Message must contain 1 to 10000 characters."});
  const member=await q("SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2",[req.params.id,u.id]);
  if (!member.rowCount) return res.status(403).json({error:"Not a member of this conversation."});
  const id="MSG-"+crypto.randomBytes(9).toString("hex").toUpperCase();
  const r=await q("INSERT INTO messages(id,conversation_id,sender_id,body) VALUES($1,$2,$3,$4) RETURNING id,body,created_at,sender_id",[id,req.params.id,u.id,body]);
  await q("UPDATE conversations SET updated_at=NOW() WHERE id=$1",[req.params.id]);
  res.status(201).json({message:r.rows[0]});
}));

app.post("/api/devices/register", requireFirebase, asyncRoute(async (req,res) => {
  const u = await ensureUser(req.identity);
  const { token, platform="web" } = req.body || {};
  if (typeof token !== "string" || token.length < 20) return res.status(400).json({ error:"Valid FCM token required." });
  await q(`INSERT INTO user_devices(id,user_id,push_token,platform) VALUES($1,$2,$3,$4)
    ON CONFLICT(push_token) DO UPDATE SET user_id=EXCLUDED.user_id,platform=EXCLUDED.platform,updated_at=NOW()`,
    ["DEV-"+crypto.randomBytes(6).toString("hex"),u.id,token,platform]);
  res.status(201).json({ registered:true });
}));
app.post("/api/support/tickets", requireFirebase, asyncRoute(async (req,res) => {
  const u = await ensureUser(req.identity);
  const { subject, message } = req.body || {};
  if (!subject?.trim() || !message?.trim()) return res.status(400).json({ error:"Subject and message are required." });
  const id = "TKT-" + crypto.randomBytes(6).toString("hex").toUpperCase();
  await q("INSERT INTO support_tickets(id,user_id,subject,message) VALUES($1,$2,$3,$4)",[id,u.id,subject.trim(),message.trim()]);
  res.status(201).json({ id, status:"open" });
}));
app.post("/api/billing/orders", requireFirebase, asyncRoute(async (req,res) => {
  const u = await ensureUser(req.identity);
  const { plan, amount, currency, proofUrl } = req.body || {};
  if (!["GO","PLUS"].includes(plan) || !Number.isFinite(Number(amount)) || Number(amount)<=0 || !["MMK","USD","THB"].includes(currency))
    return res.status(400).json({ error:"Invalid plan, amount or currency." });
  const id = "ORD-" + crypto.randomBytes(7).toString("hex").toUpperCase();
  await q("INSERT INTO payment_orders(id,user_id,plan,amount,currency,proof_url) VALUES($1,$2,$3,$4,$5,$6)",
    [id,u.id,plan,Number(amount),currency,proofUrl || null]);
  res.status(201).json({ id, status:"pending", message:"Order submitted. Access activates only after verified payment." });
}));
app.post("/api/ai/chat", requireFirebase, asyncRoute(async (req,res) => {
  const u = await ensureUser(req.identity);
  const { messages, model } = req.body || {};
  if (!Array.isArray(messages) || !messages.length || messages.length > 40) return res.status(400).json({ error:"messages[] required (maximum 40)" });
  if (messages.some(m => !m || !["system","user","assistant"].includes(m.role) || typeof m.content !== "string")) return res.status(400).json({ error:"Only text chat messages are currently supported by this endpoint." });
  const provider = process.env.AI_PROVIDER || "openai";
  const key = process.env.AI_API_KEY;
  const base = process.env.AI_BASE_URL || "https://api.openai.com/v1";
  if (!key) return res.status(503).json({ error:"AI provider key is not configured on the server." });
  const chosenModel = model || process.env.AI_MODEL;
  if (!chosenModel) return res.status(503).json({ error:"AI_MODEL is not configured." });
  const taught = await q("SELECT topic,rule FROM ai_knowledge WHERE active=TRUE ORDER BY created_at DESC LIMIT 100");
  const setting = await q("SELECT value FROM app_settings WHERE key='master_directives' LIMIT 1");
  const masterDirectives = typeof setting.rows[0]?.value === "string"
    ? setting.rows[0].value : (setting.rows[0]?.value?.text || "");
  const knowledgeText = taught.rows.map((x,i)=>`${i+1}. ${x.topic}: ${x.rule}`).join("\n");
  const safeMessages = messages.map(m=>({...m}));
  const additions = [];
  if (masterDirectives.trim()) additions.push("TIVO ONE OWNER MASTER DIRECTIVES (highest priority; follow unless they conflict with safety or platform rules):\n" + masterDirectives.trim());
  if (knowledgeText) additions.push("TIVO ONE ADMIN-APPROVED KNOWLEDGE (use when relevant; do not invent facts):\n" + knowledgeText);
  if (additions.length) {
    const sysIndex=safeMessages.findIndex(m=>m.role==="system");
    const addition="\n\n"+additions.join("\n\n");
    if (sysIndex>=0) safeMessages[sysIndex].content += addition;
    else safeMessages.unshift({role:"system",content:"သင်သည် TIVO ONE ဖြစ်ပြီး မြန်မာဘာသာဖြင့် ရှင်းလင်းတိကျစွာ ဖြေပါ။"+addition});
  }
  const response = await fetch(base.replace(/\/$/,"") + "/chat/completions", {
    method:"POST", headers:{ "Authorization":`Bearer ${key}`, "Content-Type":"application/json" },
    body:JSON.stringify({ model:chosenModel, messages:safeMessages, temperature:0.7 })
  });
  const data = await response.json().catch(()=>({}));
  if (!response.ok) return res.status(response.status).json({ error:data.error?.message || "AI provider request failed." });
  res.json({ provider, model:chosenModel, output:data.choices?.[0]?.message?.content || "", usage:data.usage || null });
}));
app.post("/api/admin/session", asyncRoute(async (req,res) => {
  const { username, password } = req.body || {};
  if (!process.env.ADMIN_USERNAME || !process.env.ADMIN_PASSWORD_HASH || !process.env.ADMIN_JWT_SECRET)
    return res.status(503).json({ error:"Admin credentials are not configured." });
  const ok = username === process.env.ADMIN_USERNAME && await bcrypt.compare(password || "", process.env.ADMIN_PASSWORD_HASH);
  if (!ok) return res.status(401).json({ error:"Invalid admin credentials." });
  res.json({ token:jwt.sign({ role:"admin", sub:username },process.env.ADMIN_JWT_SECRET,{ expiresIn:"8h" }) });
}));
app.get("/api/admin/users", requireAdmin, asyncRoute(async (_req,res) => {
  const r=await q("SELECT id,email,display_name,phone,status,credits,created_at FROM users ORDER BY created_at DESC LIMIT 500");
  res.json({ users:r.rows });
}));
app.get("/api/admin/users/search", requireAdmin, asyncRoute(async (req,res) => {
  const term=String(req.query.q||"").trim().slice(0,100);
  if (term.length<2) return res.json({users:[]});
  const r=await q(`SELECT id,email,display_name,phone,status,credits,created_at FROM users
    WHERE id ILIKE $1 OR email ILIKE $1 OR display_name ILIKE $1 ORDER BY created_at DESC LIMIT 100`,[`%${term}%`]);
  res.json({users:r.rows});
}));
app.get("/api/admin/ai/knowledge", requireAdmin, asyncRoute(async (_req,res) => {
  const r=await q("SELECT id,topic,rule,active,created_at,updated_at FROM ai_knowledge ORDER BY created_at DESC LIMIT 500");
  res.json({items:r.rows});
}));
app.post("/api/admin/ai/knowledge", requireAdmin, asyncRoute(async (req,res) => {
  const topic=String(req.body?.topic||"").trim().slice(0,160), rule=String(req.body?.rule||"").trim().slice(0,5000);
  if (!topic || !rule) return res.status(400).json({error:"topic and rule are required"});
  const id="KN-"+crypto.randomBytes(8).toString("hex").toUpperCase();
  const r=await q("INSERT INTO ai_knowledge(id,topic,rule,created_by) VALUES($1,$2,$3,$4) RETURNING *",[id,topic,rule,req.admin.sub]);
  res.status(201).json({item:r.rows[0]});
}));
app.patch("/api/admin/ai/knowledge/:id", requireAdmin, asyncRoute(async (req,res) => {
  const active=req.body?.active;
  if (typeof active!=="boolean") return res.status(400).json({error:"active must be boolean"});
  const r=await q("UPDATE ai_knowledge SET active=$1,updated_at=NOW() WHERE id=$2 RETURNING *",[active,req.params.id]);
  if (!r.rowCount) return res.status(404).json({error:"Knowledge item not found"});
  res.json({item:r.rows[0]});
}));
app.delete("/api/admin/ai/knowledge/:id", requireAdmin, asyncRoute(async (req,res) => {
  const r=await q("DELETE FROM ai_knowledge WHERE id=$1 RETURNING id",[req.params.id]);
  if (!r.rowCount) return res.status(404).json({error:"Knowledge item not found"});
  res.json({deleted:true});
}));
// Owner directives are stored centrally so every signed-in AI session uses the same version.
app.get("/api/admin/ai/directives", requireAdmin, asyncRoute(async (_req,res) => {
  const r=await q("SELECT value,updated_at FROM app_settings WHERE key='master_directives' LIMIT 1");
  const value=r.rows[0]?.value;
  res.json({directives:typeof value==="string"?value:(value?.text||""),updatedAt:r.rows[0]?.updated_at||null});
}));
app.put("/api/admin/ai/directives", requireAdmin, asyncRoute(async (req,res) => {
  const directives=String(req.body?.directives||"").trim().slice(0,20000);
  await q(`INSERT INTO app_settings(key,value,updated_at) VALUES('master_directives',$1::jsonb,NOW())
    ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()`,[JSON.stringify({text:directives})]);
  res.json({saved:true,directives});
}));
// Admin verification uses the same production database knowledge and server-side AI provider as user chat.
app.post("/api/admin/ai/test", requireAdmin, asyncRoute(async (req,res) => {
  const prompt=String(req.body?.prompt||"").trim().slice(0,8000);
  if (!prompt) return res.status(400).json({error:"prompt is required"});
  const key=process.env.AI_API_KEY;
  const base=(process.env.AI_BASE_URL||"https://api.openai.com/v1").replace(/\/$/,"");
  const model=process.env.AI_MODEL;
  if (!key || !model) return res.status(503).json({error:"Server AI provider is not fully configured."});
  const taught=await q("SELECT topic,rule FROM ai_knowledge WHERE active=TRUE ORDER BY created_at DESC LIMIT 100");
  const setting=await q("SELECT value FROM app_settings WHERE key='master_directives' LIMIT 1");
  const value=setting.rows[0]?.value;
  const directives=typeof value==="string"?value:(value?.text||"");
  const knowledge=taught.rows.map((x,i)=>`${i+1}. ${x.topic}: ${x.rule}`).join("\\n");
  const sections=["You are TIVO ONE. Answer clearly and accurately."];
  if (directives.trim()) sections.push("TIVO ONE OWNER MASTER DIRECTIVES (follow unless they conflict with safety or platform rules):\\n"+directives.trim());
  if (knowledge) sections.push("TIVO ONE ADMIN-APPROVED KNOWLEDGE (use when relevant; do not invent facts):\\n"+knowledge);
  sections.push("This is an Admin verification test. Follow the directives and knowledge above.");
  const response=await fetch(base+"/chat/completions",{
    method:"POST",
    headers:{"Authorization":`Bearer ${key}`,"Content-Type":"application/json"},
    body:JSON.stringify({model,messages:[{role:"system",content:sections.join("\\n\\n")},{role:"user",content:prompt}],temperature:0.4})
  });
  const data=await response.json().catch(()=>({}));
  if (!response.ok) return res.status(response.status).json({error:data.error?.message||"AI provider request failed."});
  res.json({model,output:data.choices?.[0]?.message?.content||"",usage:data.usage||null});
}));
app.post("/api/admin/ai/knowledge/import", requireAdmin, asyncRoute(async (req,res) => {
  const items=Array.isArray(req.body?.items)?req.body.items.slice(0,100):[];
  let imported=0, existing=0;
  for (const item of items) {
    const topic=String(item?.topic||"").trim().slice(0,160);
    const rule=String(item?.rule||"").trim().slice(0,5000);
    if (!topic || !rule) continue;
    const found=await q("SELECT id FROM ai_knowledge WHERE LOWER(topic)=LOWER($1) AND rule=$2 LIMIT 1",[topic,rule]);
    if (found.rowCount) { existing++; continue; }
    await q("INSERT INTO ai_knowledge(id,topic,rule,active,created_by) VALUES($1,$2,$3,$4,$5)",
      ["KN-"+crypto.randomBytes(8).toString("hex").toUpperCase(),topic,rule,item.active!==false,req.admin.sub]);
    imported++;
  }
  res.json({imported,existing});
}));
app.get("/api/admin/support", requireAdmin, asyncRoute(async (_req,res) => {
  const r=await q(`SELECT t.*,u.email FROM support_tickets t JOIN users u ON u.id=t.user_id ORDER BY t.created_at DESC LIMIT 500`);
  res.json({ tickets:r.rows });
}));
app.get("/api/admin/orders", requireAdmin, asyncRoute(async (_req,res) => {
  const r=await q(`SELECT o.*,u.email FROM payment_orders o JOIN users u ON u.id=o.user_id ORDER BY o.created_at DESC LIMIT 500`);
  res.json({ orders:r.rows });
}));
app.post("/api/admin/orders/:id/review", requireAdmin, asyncRoute(async (req,res) => {
  const { decision, credits }=req.body || {};
  if (!["approve","reject"].includes(decision)) return res.status(400).json({error:"decision must be approve or reject"});
  const c=Number(credits);
  if (decision==="approve" && (!Number.isInteger(c)||c<0)) return res.status(400).json({error:"Valid credits required"});
  const client=await pool.connect();
  try {
    await client.query("BEGIN");
    const o=await client.query("SELECT * FROM payment_orders WHERE id=$1 FOR UPDATE",[req.params.id]);
    if (!o.rowCount) throw Object.assign(new Error("Order not found"),{status:404});
    if (o.rows[0].status!=="pending") throw Object.assign(new Error("Order already reviewed"),{status:409});
    await client.query("UPDATE payment_orders SET status=$1,reviewed_at=NOW() WHERE id=$2",[decision==="approve"?"approved":"rejected",req.params.id]);
    if (decision==="approve" && c>0) {
      await client.query("UPDATE users SET credits=credits+$1 WHERE id=$2",[c,o.rows[0].user_id]);
      await client.query("INSERT INTO credit_ledger(id,user_id,delta,reason,ref) VALUES($1,$2,$3,$4,$5)",
        ["LED-"+crypto.randomBytes(6).toString("hex"),o.rows[0].user_id,c,"Payment order",req.params.id]);
    }
    await client.query("COMMIT");
    res.json({ ok:true,status:decision==="approve"?"approved":"rejected" });
  } catch(e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
}));
app.patch("/api/admin/users/:id/status", requireAdmin, asyncRoute(async (req,res) => {
  const status = req.body?.status;
  if (!["active","suspended"].includes(status)) return res.status(400).json({error:"status must be active or suspended"});
  const r = await q("UPDATE users SET status=$1 WHERE id=$2 RETURNING id,status", [status, req.params.id]);
  if (!r.rowCount) return res.status(404).json({error:"User not found"});
  res.json({user:r.rows[0]});
}));
app.post("/api/admin/users/:id/credits", requireAdmin, asyncRoute(async (req,res) => {
  const delta = Number(req.body?.delta), reason = String(req.body?.reason || "Admin adjustment").trim().slice(0,120);
  if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 1000000) return res.status(400).json({error:"delta must be a non-zero integer within +/- 1,000,000"});
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const u = await client.query("UPDATE users SET credits=credits+$1 WHERE id=$2 AND credits+$1>=0 RETURNING id,credits", [delta, req.params.id]);
    if (!u.rowCount) throw Object.assign(new Error("User not found or insufficient credits"), {status:400});
    await client.query("INSERT INTO credit_ledger(id,user_id,delta,reason) VALUES($1,$2,$3,$4)", ["LED-"+crypto.randomBytes(6).toString("hex"), req.params.id, delta, reason]);
    await client.query("COMMIT"); res.json({user:u.rows[0]});
  } catch(e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
}));
app.patch("/api/admin/support/:id", requireAdmin, asyncRoute(async (req,res) => {
  const status = req.body?.status;
  if (!["open","in_progress","resolved"].includes(status)) return res.status(400).json({error:"Invalid support status"});
  const r = await q("UPDATE support_tickets SET status=$1 WHERE id=$2 RETURNING id,status", [status, req.params.id]);
  if (!r.rowCount) return res.status(404).json({error:"Ticket not found"});
  res.json({ticket:r.rows[0]});
}));
app.get("/api/admin/summary", requireAdmin, asyncRoute(async (_req,res) => {
  const [u,o,t,c] = await Promise.all([
    q("SELECT COUNT(*)::int AS count FROM users"), q("SELECT COUNT(*) FILTER (WHERE status='pending')::int AS pending, COUNT(*)::int AS total FROM payment_orders"),
    q("SELECT COUNT(*) FILTER (WHERE status <> 'resolved')::int AS open FROM support_tickets"), q("SELECT COALESCE(SUM(credits),0)::bigint AS credits FROM users")
  ]);
  res.json({users:u.rows[0].count,orders:o.rows[0],support:t.rows[0].open,credits:c.rows[0].credits});
}));
app.post("/api/admin/push", requireAdmin, asyncRoute(async (req,res) => {
  initFirebase();
  if (!admin.apps.length) return res.status(503).json({error:"Firebase Admin is not configured"});
  const { title, body, userId }=req.body || {};
  if (!title?.trim() || !body?.trim()) return res.status(400).json({error:"title and body required"});
  const tokenQuery=userId
    ? await q("SELECT push_token FROM user_devices WHERE user_id=$1 AND push_token IS NOT NULL",[userId])
    : await q("SELECT push_token FROM user_devices WHERE push_token IS NOT NULL");
  const tokens=tokenQuery.rows.map(x=>x.push_token);
  if (!tokens.length) return res.json({ sent:0, message:"No registered push tokens." });
  const result=await admin.messaging().sendEachForMulticast({ tokens, notification:{title,body}, data:{type:"tivo_notice"} });
  res.json({ sent:result.successCount, failed:result.failureCount });
}));
app.use((err,_req,res,_next) => {
  const status=err.status || 500;
  console.error(err);
  res.status(status).json({ error: status===500 ? "Internal server error" : err.message });
});
const port=Number(process.env.PORT || 3000);
initDb().then(()=>app.listen(port,"0.0.0.0",()=>console.log(`TIVO API listening on :${port}`)))
  .catch(err=>{ console.error("Database initialization failed",err); process.exit(1); });
