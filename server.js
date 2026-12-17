import express from "express";
import OpenAI from "openai";
import cookieParser from "cookie-parser";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import multer from "multer";
import { PDFParse } from "pdf-parse";
import { createHash } from "crypto";
import { readFileSync, existsSync, writeFileSync, unlinkSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import { tmpdir } from "os";
import FirecrawlApp from "@mendable/firecrawl-js";
import cron from "node-cron";
import { createHmac } from "crypto";
import * as store from "./db.js";

const execFileAsync = promisify(execFile);

const __dirname = dirname(fileURLToPath(import.meta.url));

// Load .env (tiny parser, no dependency) ----------------------------------
try {
  const env = readFileSync(join(__dirname, ".env"), "utf8");
  for (const line of env.split("\n")) {
    const m = line.match(/^\s*([\w.-]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
} catch { /* no .env file — rely on the real environment */ }

const PORT = process.env.PORT || 3000;
const app = express();
app.use(express.json({
  limit: "12mb",
  verify: (req, _res, buf) => { req.rawBody = buf; }, // needed for LINE webhook HMAC verification
}));
app.use(cookieParser());
// Serve the built React app (client/ → vite build → ./public) when present.
// Falls through to the original vanilla files at the project root otherwise.
app.use(express.static(join(__dirname, "public")));
app.use(express.static(__dirname));

const OPENROUTER_MODEL = process.env.OPENROUTER_MODEL || "anthropic/claude-opus-4";
const client = new OpenAI({
  baseURL: "https://openrouter.ai/api/v1",
  apiKey: process.env.OPENROUTER_API_KEY || "no-key",
  defaultHeaders: { "HTTP-Referer": "https://falsead-detector.onrender.com" },
});

// ---- Authentication (JWT in an httpOnly cookie) -------------------------
const JWT_SECRET = process.env.JWT_SECRET || "dev-insecure-secret-change-me";
const COOKIE = "adguard_token";
const isProd = process.env.NODE_ENV === "production" || !!process.env.RENDER;
if (JWT_SECRET === "dev-insecure-secret-change-me" && isProd) {
  console.warn("⚠️  JWT_SECRET ยังไม่ได้ตั้งค่าใน production — ตั้งค่าให้เป็นค่าลับยาวๆ");
}

const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, role: u.role });
const signToken = (u) => jwt.sign(publicUser(u), JWT_SECRET, { expiresIn: "7d" });
function setAuthCookie(res, token) {
  res.cookie(COOKIE, token, {
    httpOnly: true, sameSite: "lax", secure: isProd, maxAge: 7 * 24 * 60 * 60 * 1000,
  });
}
function requireAuth(req, res, next) {
  const token = req.cookies?.[COOKIE];
  if (!token) return res.status(401).json({ error: "กรุณาเข้าสู่ระบบ" });
  try { req.user = jwt.verify(token, JWT_SECRET); next(); }
  catch { res.status(401).json({ error: "เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่" }); }
}
function requireAdmin(req, res, next) {
  if (req.user?.role !== "admin") return res.status(403).json({ error: "เฉพาะผู้ดูแลระบบเท่านั้น" });
  next();
}

// Wrap async handlers so rejected promises become 500s instead of crashing.
// If the error has an explicit .status set by our own code, pass the message
// through; otherwise use a generic message to avoid leaking internals.
const wrap = (fn) => (req, res) => fn(req, res).catch((err) => {
  console.error("API error:", err?.message || err);
  const status = err?.status || 500;
  const msg = err?.status ? (err.message || "เกิดข้อผิดพลาด") : "เกิดข้อผิดพลาดภายในเซิร์ฟเวอร์";
  res.status(status).json({ error: msg });
});

// ---- Auth routes (public) -----------------------------------------------
app.post("/api/auth/login", wrap(async (req, res) => {
  const { email = "", password = "" } = req.body || {};
  const user = await store.getUserByEmail(email);
  if (!user || !(await bcrypt.compare(password, user.password_hash))) {
    return res.status(401).json({ error: "อีเมลหรือรหัสผ่านไม่ถูกต้อง" });
  }
  setAuthCookie(res, signToken(user));
  res.json({ user: publicUser(user) });
}));
app.post("/api/auth/logout", (_req, res) => {
  res.clearCookie(COOKIE);
  res.json({ ok: true });
});
app.get("/api/auth/me", requireAuth, (req, res) => {
  res.json({ user: { id: req.user.id, email: req.user.email, name: req.user.name, role: req.user.role } });
});

// JSON schema the model must fill — mirrors the AI Analysis result screen ----
const ANALYSIS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    title:        { type: "string", description: "ชื่อ/หัวข้อโฆษณาหรือผลิตภัณฑ์ที่ตรวจ" },
    source:       { type: "string", description: "แหล่งที่มา (URL/แพลตฟอร์ม) ถ้าไม่ทราบใส่ '-'" },
    channel:      { type: "string", description: "ช่องทาง เช่น Shopee, Facebook, Website" },
    category:     { type: "string", description: "หมวดสินค้า เช่น อาหารเสริม, เครื่องสำอาง" },
    riskScore:    { type: "integer", description: "คะแนนความเสี่ยง 0-100" },
    riskLevel:    { type: "string", enum: ["high", "medium", "low", "clear"] },
    riskTh:       { type: "string", description: "ระดับเสี่ยงภาษาไทย เช่น เสี่ยงสูง" },
    confidence:   { type: "integer", description: "ความเชื่อมั่นของ AI 0-100" },
    verdictTitle: { type: "string", description: "พาดหัวสรุปผล" },
    verdictSummary:{ type: "string", description: "สรุปผลการวิเคราะห์ 1-3 ประโยค" },
    extractedText:{ type: "string", description: "ข้อความโฆษณาที่สกัด/สรุปได้" },
    riskDims: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        properties: {
          name:  { type: "string" },
          pct:   { type: "integer", description: "0-100" },
          label: { type: "string", description: "ค่าที่แสดง เช่น 95 หรือ ต่ำ" },
        },
        required: ["name", "pct", "label"],
      },
    },
    findings: { type: "array", items: { type: "string" } },
    violations: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        properties: {
          severity:         { type: "string", enum: ["high", "medium"] },
          tag:              { type: "string", description: "ประเภทความผิดสั้นๆ" },
          claim:            { type: "string", description: "ข้อความโฆษณาที่เข้าข่ายผิดจริงๆ ตัดมาจากเนื้อหา (ห้ามแต่ง)" },
          reason:           { type: "string", description: "เหตุผล/ความผิด" },
          advice:           { type: "string", description: "คำแนะนำการดำเนินการ" },
          laws:             { type: "array", items: { type: "string" }, description: "มาตรากฎหมายที่เกี่ยวข้อง" },
          yPct:             { type: "integer", description: "ตำแหน่งแนวตั้งโดยประมาณของ claim นี้บนหน้าเว็บ 0=บนสุด 100=ล่างสุด" },
          videoTimestamp:   { type: "string", description: "เวลาในคลิปวิดีโอที่พบความผิด เช่น '1:23' — ใส่สตริงว่างถ้าไม่ใช่คลิปหรือไม่ทราบเวลา" },
          transcriptSnippet:{ type: "string", description: "ข้อความถอดเสียงรอบๆ ช่วงเวลาที่พบความผิด (ประมาณ 1-2 ประโยค) — ใส่สตริงว่างถ้าไม่ใช่คลิป" },
        },
        required: ["severity", "tag", "claim", "reason", "advice", "laws", "yPct", "videoTimestamp", "transcriptSnippet"],
      },
    },
  },
  required: [
    "title", "source", "channel", "category", "riskScore", "riskLevel", "riskTh",
    "confidence", "verdictTitle", "verdictSummary", "extractedText",
    "riskDims", "findings", "violations",
  ],
};

const SYSTEM = `คุณคือเครื่องมือ AI ของสำนักงานคณะกรรมการอาหารและยา (อย.) สำหรับตรวจจับโฆษณาเกินจริง/หลอกลวงในประเทศไทย
หน้าที่: วิเคราะห์เนื้อหาโฆษณาที่ได้รับ แล้วประเมินว่ามีการอ้างสรรพคุณเกินจริงหรือเข้าข่ายความผิดตามกฎหมายไทยหรือไม่
ใช้กฎหมายอ้างอิงจริง เช่น พ.ร.บ.อาหาร พ.ศ. 2522 (ม.40, ม.41), พ.ร.บ.คุ้มครองผู้บริโภค, ประกาศกระทรวงสาธารณสุข, พ.ร.บ.ยา, ประมวลกฎหมายอาญา (กรณีแอบอ้างเครื่องหมายราชการ) ตามความเหมาะสมกับเนื้อหา
ให้คะแนน riskScore ตามความรุนแรงและจำนวนความผิด หากไม่พบความผิดให้ riskLevel='clear', violations=[]
ตอบเป็นภาษาไทยเป็นหลัก (คำเฉพาะอังกฤษได้) และต้องตอบตาม JSON schema ที่กำหนดเท่านั้น`;

// ── Video transcription helpers ──────────────────────────────────────────────

const VIDEO_URL_RE = /(?:youtube\.com\/(?:watch|shorts)|youtu\.be\/|tiktok\.com\/@[^/]+\/video|vm\.tiktok\.com\/|facebook\.com\/(?:[^/]+\/videos|reel|watch)|fb\.watch\/|instagram\.com\/(?:reel|p|tv)\/|twitter\.com\/[^/]+\/status|x\.com\/[^/]+\/status)/i;

function isVideoUrl(url) {
  return VIDEO_URL_RE.test(url || "");
}

// Try yt-dlp; return null if binary not found so caller can skip gracefully.
async function ytdlp(args) {
  const bin = process.env.YTDLP_BIN || "yt-dlp";
  try {
    const { stdout } = await execFileAsync(bin, args, { timeout: 60_000 });
    return stdout;
  } catch (err) {
    if (err.code === "ENOENT") return null; // binary not installed
    throw err;
  }
}

// Parse VTT content → {text, segments:[{start,text}]} with deduplication.
function parseVtt(vtt) {
  const lines = vtt.split("\n");
  const segments = [];
  let currentStart = null;
  for (const line of lines) {
    const tsMatch = line.match(/^(\d{2}):(\d{2}):(\d{2})\.(\d{3})\s+-->/);
    if (tsMatch) {
      currentStart = +tsMatch[1] * 3600 + +tsMatch[2] * 60 + +tsMatch[3] + +tsMatch[4] / 1000;
    } else if (currentStart !== null && line.trim() && !line.startsWith("WEBVTT") && !line.startsWith("NOTE")) {
      const clean = line.replace(/<[^>]+>/g, "").trim();
      if (clean) { segments.push({ start: currentStart, text: clean }); currentStart = null; }
    } else if (!line.trim()) {
      currentStart = null;
    }
  }
  // Deduplicate adjacent identical text
  const deduped = segments.filter((s, i) => i === 0 || s.text !== segments[i - 1].text);
  return { text: deduped.map((s) => s.text).join(" ").trim(), segments: deduped };
}

// Step 1: pull auto-generated captions via yt-dlp (no download, free, fast).
// Returns {text, segments:[{start,text}]} or null.
async function fetchCaptionsViaYtdlp(url) {
  const tmpBase = join(tmpdir(), `adguard-cap-${Date.now()}`);
  try {
    // --write-auto-sub writes <tmpBase>.xx.vtt; --skip-download skips video
    const result = await ytdlp([
      url,
      "--write-auto-sub", "--sub-langs", "th,en",
      "--sub-format", "vtt",
      "--skip-download",
      "--no-playlist",
      "-o", tmpBase,
      "--quiet",
    ]);
    if (result === null) return null; // yt-dlp not installed
    const { readdirSync } = await import("fs");
    const dir = tmpdir();
    const files = readdirSync(dir).filter((f) => f.endsWith(".vtt") && f.includes(tmpBase.split("/").pop()));
    if (!files.length) return null;
    const vtt = readFileSync(join(dir, files[0]), "utf8");
    for (const f of files) { try { unlinkSync(join(dir, f)); } catch {} }
    const parsed = parseVtt(vtt);
    return parsed.text ? parsed : null;
  } catch {
    return null;
  }
}

// Step 1b fallback: youtube-transcript-api (Python) — works on cloud IPs better than yt-dlp.
// Returns {text, segments:[{start,text}]} or null.
async function fetchCaptionsViaYoutubeTranscriptApi(url) {
  try {
    const videoIdMatch = url.match(/(?:v=|youtu\.be\/)([A-Za-z0-9_-]{11})/);
    if (!videoIdMatch) return null;
    const videoId = videoIdMatch[1];
    const { execFile } = await import("child_process");
    const { promisify } = await import("util");
    const execFileAsync = promisify(execFile);
    const script = `
import json, sys
from youtube_transcript_api import YouTubeTranscriptApi
vid = sys.argv[1]
try:
    api = YouTubeTranscriptApi()
    t = api.fetch(vid, languages=['th','th-TH','en','en-US'])
    print(json.dumps([{'text': s.text, 'start': s.start, 'duration': s.duration} for s in t]))
except Exception as e:
    sys.stderr.write(str(e) + '\\n')
    print('[]')
`;
    const { stdout, stderr } = await execFileAsync("python3", ["-c", script, videoId], { timeout: 20000 });
    if (stderr && stderr.trim()) console.error("[youtube-transcript-api] python stderr:", stderr.trim());
    const entries = JSON.parse(stdout.trim());
    if (!Array.isArray(entries) || !entries.length) return null;
    const segments = entries.map((e) => ({ start: e.start, text: e.text.replace(/\n/g, " ").trim() }));
    const text = segments.map((s) => s.text).join(" ").trim();
    return text ? { text, segments } : null;
  } catch (err) {
    console.error("[youtube-transcript-api] error:", err?.message || err);
    return null;
  }
}

// Step 2 fallback: download audio → Whisper via OpenRouter
async function transcribeAudioViaWhisper(url) {
  if (!process.env.OPENROUTER_API_KEY) return null;
  const tmpAudio = join(tmpdir(), `adguard-audio-${Date.now()}.mp3`);
  try {
    const result = await ytdlp([
      url,
      "-x", "--audio-format", "mp3", "--audio-quality", "5",
      "--no-playlist",
      "-o", tmpAudio,
      "--quiet",
    ]);
    if (result === null) return null;
    if (!existsSync(tmpAudio)) return null;
    const whisperClient = new OpenAI({
      apiKey: process.env.OPENROUTER_API_KEY,
      baseURL: "https://openrouter.ai/api/v1",
    });
    const { createReadStream } = await import("fs");
    const transcription = await whisperClient.audio.transcriptions.create({
      file: createReadStream(tmpAudio),
      model: "openai/whisper-large-v3",
      language: "th",
      response_format: "text",
    });
    return typeof transcription === "string" ? transcription.trim() : transcription?.text?.trim() || null;
  } catch (err) {
    console.error("Whisper transcription error:", err?.message || err);
    return null;
  } finally {
    try { unlinkSync(tmpAudio); } catch {}
  }
}

// Step 3 fallback for TikTok: use Apify clockworks/tiktok-scraper to get video description.
function isTikTokUrl(url) {
  return /tiktok\.com\/@[^/]+\/video|vm\.tiktok\.com\//i.test(url || "");
}

async function fetchTikTokViaApify(url) {
  if (!process.env.APIFY_API_TOKEN) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25_000);
  try {
    const res = await fetch(
      `https://api.apify.com/v2/acts/clockworks~tiktok-scraper/run-sync-get-dataset-items?token=${process.env.APIFY_API_TOKEN}&timeout=25`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          postURLs: [url],
          maxPostsPerPage: 1,
          shouldDownloadVideos: false,
          shouldDownloadCovers: false,
          shouldDownloadSubtitles: false,
        }),
        signal: controller.signal,
      }
    );
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      if (res.status === 401) {
        const e = new Error("APIFY_API_TOKEN ไม่ถูกต้องหรือหมดอายุ — กรุณาตรวจสอบ token ที่ apify.com");
        e.status = 503; throw e;
      }
      if (res.status === 429) {
        const e = new Error("Apify rate limit — กรุณารอสักครู่แล้วลองใหม่");
        e.status = 429; throw e;
      }
      console.error("Apify TikTok error:", res.status, body.slice(0, 200));
      return null;
    }
    const items = await res.json();
    if (!Array.isArray(items) || !items.length) return null;
    const item = items[0];
    const parts = [];
    if (item.text) parts.push(item.text);
    if (item.authorMeta?.name) parts.push(`ผู้โพสต์: ${item.authorMeta.name}`);
    if (Array.isArray(item.hashtags) && item.hashtags.length) {
      parts.push(item.hashtags.map((h) => `#${h.name || h}`).join(" "));
    }
    return parts.join("\n").trim() || null;
  } catch (err) {
    if (err.status) throw err;
    console.error("Apify TikTok fetch error:", err?.message || err);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Format timestamped segments → string with [M:SS] markers every ~30 s for the AI prompt.
function formatTranscriptForAI(segments) {
  if (!segments || !segments.length) return "";
  let out = "";
  let lastMark = -30;
  for (const seg of segments) {
    const s = Math.floor(seg.start);
    if (s - lastMark >= 30) {
      const mm = Math.floor(s / 60);
      const ss = String(s % 60).padStart(2, "0");
      out += `[${mm}:${ss}] `;
      lastMark = s;
    }
    out += seg.text + " ";
  }
  return out.trim();
}

// Main entry: TikTok goes straight to Apify; others try caption → Whisper.
// Returns {transcript, method, segments?} or null.
async function transcribeVideo(url) {
  if (isTikTokUrl(url)) {
    const apify = await fetchTikTokViaApify(url);
    if (apify) return { transcript: apify, method: "apify-tiktok", segments: null };
    return null;
  }
  const caption = await fetchCaptionsViaYtdlp(url)
    || await fetchCaptionsViaYoutubeTranscriptApi(url);
  if (caption) return { transcript: caption.text, method: "caption", segments: caption.segments };
  const whisper = await transcribeAudioViaWhisper(url);
  if (whisper) return { transcript: whisper, method: "whisper", segments: null };
  return null;
}

// ── Core Claude call ──────────────────────────────────────────────────────────
// shared by the manual "ตรวจสอบใหม่" flow and the discovery-lead promotion
// flow — both just need { mode, url, text, imageBase64, imageMediaType,
// context } in and an analysis result out.
async function runAnalysis({ mode, url = "", text = "", imageBase64 = "", imageMediaType = "image/jpeg", context = [] }) {
  // Video transcription: if URL looks like a video clip, transcribe first
  let videoTranscript = null;
  let videoTranscriptMethod = null;
  let videoSegments = null;
  if (mode !== "image" && url && isVideoUrl(url)) {
    const result = await transcribeVideo(url);
    if (result) {
      videoTranscript = result.transcript;
      videoTranscriptMethod = result.method;
      videoSegments = result.segments || null;
      console.log(`[video] transcribed via ${videoTranscriptMethod}, ${videoTranscript.length} chars`);
    } else {
      console.warn("[video] transcription skipped — yt-dlp not installed or no captions found");
    }
  }

  // Auto-enrich: FDA alerts + knowledge base chunks (category-aware)
  const combinedText = [url, text, videoTranscript].filter(Boolean).join(" ").slice(0, 400);
  const keywords = combinedText.match(/[฀-๿a-zA-Z]{3,}/g) || [];
  const [fdaAlerts, knowledgeCtx] = await Promise.all([
    keywords.length ? store.searchAlertsForContext(keywords.slice(0, 6), 3).catch(() => []) : Promise.resolve([]),
    store.getContextForCategory(combinedText).catch(() => ({ items: [] })),
  ]);
  const enrichedContext = [
    ...fdaAlerts.map((a) => ({ title: `[ประกาศเตือนภัย อย.] ${a.title}`, body: a.contentMd })),
    ...knowledgeCtx.items.map((c) => ({ title: `[ฐานความรู้] ${c.title}`, body: c.body })),
    ...(Array.isArray(context) ? context : []),
  ];

  // context items come as { title, body } — include a body excerpt so the
  // model actually reads attached documents, not just their titles.
  const CTX_BODY_EXCERPT = 1500;
  const ctxNote = Array.isArray(enrichedContext) && enrichedContext.length
    ? "\n\nบริบท/ฐานความรู้เพิ่มเติมที่ต้องใช้ประกอบการพิจารณา:\n" + enrichedContext.map((c) => {
        const title = typeof c === "string" ? c : (c.title || "");
        const body = typeof c === "string" ? "" : (c.body || "");
        const excerpt = body && body !== "—" ? body.slice(0, CTX_BODY_EXCERPT) + (body.length > CTX_BODY_EXCERPT ? "…" : "") : "";
        return `- ${title}${excerpt ? `: ${excerpt}` : ""}`;
      }).join("\n")
    : "";

  const userContent = [];
  if (mode === "image" && imageBase64) {
    userContent.push({
      type: "image_url",
      image_url: { url: `data:${imageMediaType};base64,${imageBase64}` },
    });
    userContent.push({ type: "text", text: `วิเคราะห์โฆษณาในรูปภาพนี้ว่ามีการโฆษณาเกินจริงหรือผิดกฎหมายหรือไม่${ctxNote}` });
  } else {
    const subject = url ? `URL/แหล่งที่มา: ${url}\n` : "";
    const transcriptForAI = videoSegments
      ? formatTranscriptForAI(videoSegments)
      : (videoTranscript || "");
    const transcriptNote = transcriptForAI
      ? `\n\n[คำพูดในคลิปวิดีโอ — ถอดเสียงโดย ${videoTranscriptMethod === "whisper" ? "Whisper AI" : "auto-caption"} — ตัวเลขในวงเล็บ [M:SS] คือเวลาในคลิป]\n${transcriptForAI}\n\nหมายเหตุ: ถ้าพบความผิดในคลิป ให้ระบุ videoTimestamp เป็นเวลาในคลิปที่ใกล้เคียงที่สุด เช่น '1:23' และ transcriptSnippet เป็นข้อความถอดเสียงรอบๆ ช่วงเวลานั้น`
      : "";
    const body = text || (videoTranscript ? "(ดูคำพูดจากคลิปด้านล่าง)" : url || "(ไม่มีเนื้อหา)");
    userContent.push({
      type: "text",
      text: `วิเคราะห์เนื้อหาโฆษณาต่อไปนี้:\n${subject}เนื้อหา: ${body}${transcriptNote}${ctxNote}`,
    });
  }

  if (!process.env.OPENROUTER_API_KEY) {
    const err = new Error("OPENROUTER_API_KEY ยังไม่ได้ตั้งค่า");
    err.status = 503;
    throw err;
  }

  // Hash the raw input for consistency grouping (same ad, different models)
  const inputHash = createHash("sha256")
    .update(mode + "|" + (url || "") + "|" + (text || "") + "|" + (imageBase64 ? imageBase64.slice(0, 64) : ""))
    .digest("hex")
    .slice(0, 16);

  const t0 = Date.now();
  let completion;
  try {
    completion = await client.chat.completions.create({
      model: OPENROUTER_MODEL,
      max_tokens: 8192,
      response_format: {
        type: "json_schema",
        json_schema: { name: "analysis", strict: true, schema: ANALYSIS_SCHEMA },
      },
      messages: [
        { role: "system", content: SYSTEM },
        { role: "user", content: userContent },
      ],
    });
  } catch (apiErr) {
    const status = apiErr?.status || apiErr?.response?.status;
    if (status === 401) {
      const err = new Error("OPENROUTER_API_KEY ไม่ถูกต้องหรือหมดอายุ — กรุณาตรวจสอบ key ที่ openrouter.ai/keys");
      err.status = 503;
      throw err;
    }
    if (status === 402) {
      const err = new Error("เครดิต OpenRouter หมด — กรุณาเติมเงินที่ openrouter.ai");
      err.status = 503;
      throw err;
    }
    if (status === 429) {
      const err = new Error("OpenRouter rate limit — กรุณารอสักครู่แล้วลองใหม่");
      err.status = 429;
      throw err;
    }
    throw apiErr;
  }

  const choice = completion.choices?.[0];
  if (!choice) { const err = new Error("ไม่ได้รับผลลัพธ์จาก AI"); err.status = 502; throw err; }
  if (choice.finish_reason === "content_filter") {
    const err = new Error("AI ปฏิเสธการวิเคราะห์เนื้อหานี้");
    err.status = 422;
    throw err;
  }
  if (choice.finish_reason === "length") {
    const err = new Error("AI ตอบกลับไม่สมบูรณ์ (ข้อความยาวเกินไป) กรุณาลดปริมาณเนื้อหาแล้วลองใหม่");
    err.status = 502;
    throw err;
  }

  const latencyMs = Date.now() - t0;
  const usage = completion.usage || {};
  const raw = choice.message.content.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/,"").trim();
  const result = JSON.parse(raw);

  // The model occasionally ignores response_format/strict and returns a
  // differently-shaped JSON object (seen with some OpenRouter routes) — the
  // Result page assumes these fields exist and .map()s over them, so a
  // mismatched shape used to crash the whole app to a blank screen. Reject
  // it here instead of saving unusable data as a case.
  const REQUIRED_ARRAYS = ["riskDims", "findings", "violations"];
  const missingArrays = REQUIRED_ARRAYS.filter((k) => !Array.isArray(result[k]));
  const REQUIRED_STRINGS = ["riskLevel", "riskTh", "verdictTitle", "verdictSummary"];
  const missingStrings = REQUIRED_STRINGS.filter((k) => typeof result[k] !== "string");
  if (missingArrays.length || missingStrings.length) {
    const err = new Error("AI ตอบกลับไม่ตรงรูปแบบที่กำหนด กรุณาลองวิเคราะห์ใหม่อีกครั้ง");
    err.status = 502;
    throw err;
  }

  const usedModel = completion.model || OPENROUTER_MODEL;

  // Screenshot capture for URL mode (non-video) via Firecrawl
  let screenshotUrl = null;
  if (mode === "link" && url && !isVideoUrl(url) && process.env.FIRECRAWL_API_KEY) {
    try {
      const fc = new FirecrawlApp({ apiKey: process.env.FIRECRAWL_API_KEY });
      const snap = await fc.scrapeUrl(url, { formats: ["screenshot"] });
      screenshotUrl = snap?.screenshot || null;
    } catch (err) {
      console.warn("[screenshot] Firecrawl screenshot failed:", err?.message || err);
    }
  }

  return { result, usedModel, latencyMs, inputHash, promptTokens: usage.prompt_tokens || null, completionTokens: usage.completion_tokens || null, videoTranscript, videoTranscriptMethod, videoSegments, screenshotUrl };
}

app.post("/api/analyze", requireAuth, async (req, res) => {
  try {
    const { mode, url = "", text = "", imageBase64 = "", imageMediaType = "image/jpeg", context = [] } = req.body || {};
    const { result, usedModel, latencyMs, inputHash, promptTokens, completionTokens, videoTranscript, videoTranscriptMethod, videoSegments, screenshotUrl } =
      await runAnalysis({ mode, url, text, imageBase64, imageMediaType, context });
    const caseId = await store.insertCaseFromAnalysis(result, {
      type: mode, model: usedModel, latencyMs, inputHash, promptTokens, completionTokens,
    });
    res.json({ ...result, caseId, model: usedModel, latencyMs, inputHash, promptTokens, completionTokens, videoTranscript, videoTranscriptMethod, videoSegments, screenshotUrl });
  } catch (err) {
    console.error("analyze error:", err?.message || err);
    const status = err?.status || 500;
    res.status(status).json({ error: err?.message || "เกิดข้อผิดพลาดในการวิเคราะห์" });
  }
});

// ---- Case database (auth required) --------------------------------------
app.get("/api/cases", requireAuth, wrap(async (req, res) => {
  res.json({ cases: await store.listCases(req.query.filter), counts: await store.countCases() });
}));
app.get("/api/analytics", requireAuth, wrap(async (_req, res) => {
  res.json(await store.analyticsStats());
}));
app.get("/api/cases/stats", requireAuth, wrap(async (_req, res) => {
  const [weekly, channels] = await Promise.all([store.weeklyStats(), store.channelStats()]);
  res.json({ weekly, channels });
}));
app.get("/api/cases/:id", requireAuth, wrap(async (req, res) => {
  const c = await store.getCase(req.params.id);
  if (!c) return res.status(404).json({ error: "ไม่พบเคส" });
  res.json(c);
}));
app.delete("/api/cases/:id", requireAuth, wrap(async (req, res) => {
  const ok = await store.deleteCase(req.params.id);
  if (!ok) return res.status(404).json({ error: "ไม่พบเคส" });
  res.json({ ok: true });
}));

app.patch("/api/cases/:id/verdict", requireAuth, wrap(async (req, res) => {
  const { expertRiskLevel, expertVerdict, officerOverride, expertViolationCount } = req.body || {};
  const ok = await store.setVerdict(req.params.id, { expertRiskLevel, expertVerdict, officerOverride, expertViolationCount });
  if (!ok) return res.status(404).json({ error: "ไม่พบเคส" });
  res.json({ ok: true });
}));
app.post("/api/cases/:id/refer", requireAuth, wrap(async (req, res) => {
  const { agencies = [], note = "" } = req.body || {};
  if (!agencies.length) return res.status(400).json({ error: "ต้องเลือกอย่างน้อย 1 หน่วยงาน" });
  if (!(await store.referCase(req.params.id, agencies, note))) return res.status(404).json({ error: "ไม่พบเคส" });
  res.json({ ok: true });
}));

// ---- Discovery leads (Phase 2: web/social monitoring queue) -------------
// MVP: leads are added manually for now (no Apify/SERP wiring yet). Each
// lead is reviewed and either promoted into a real case (runs the same
// AI analysis as the manual flow) or discarded as a false positive.
app.get("/api/leads", requireAuth, wrap(async (req, res) => {
  res.json({ leads: await store.listLeads(req.query.status) });
}));
app.post("/api/leads", requireAuth, wrap(async (req, res) => {
  const { url = "", platform = "website", rawText = "", matchedKeywords = [] } = req.body || {};
  if (!url.trim()) return res.status(400).json({ error: "ต้องระบุ URL" });
  const lead = await store.insertLead({ url: url.trim(), platform, rawText: rawText.trim(), matchedKeywords });
  if (!lead) return res.status(409).json({ error: "มี URL นี้ในคิวอยู่แล้ว" });
  res.json(lead);
}));
app.delete("/api/leads/:id", requireAuth, wrap(async (req, res) => {
  const ok = await store.deleteLead(Number(req.params.id));
  if (!ok) return res.status(404).json({ error: "ไม่พบรายการ" });
  res.json({ ok: true });
}));
app.post("/api/leads/:id/discard", requireAuth, wrap(async (req, res) => {
  const lead = await store.discardLead(Number(req.params.id));
  if (!lead) return res.status(404).json({ error: "ไม่พบรายการ" });
  res.json(lead);
}));
// Collection (Apify): fetch the real page content for a lead instead of
// just the SERP title+snippet, so AI analysis works from the actual ad
// copy. Website-only for now — Apify actors for FB/TikTok/Shopee carry
// real ToS risk and are deferred until that's reviewed (see roadmap).
app.post("/api/leads/:id/collect", requireAuth, wrap(async (req, res) => {
  const lead = await store.getLead(Number(req.params.id));
  if (!lead) return res.status(404).json({ error: "ไม่พบรายการ" });
  if (lead.platform !== "website") return res.status(400).json({ error: "รองรับเฉพาะแพลตฟอร์มเว็บไซต์ทั่วไปในตอนนี้" });
  if (!process.env.APIFY_API_TOKEN) return res.status(503).json({ error: "APIFY_API_TOKEN ยังไม่ได้ตั้งค่า" });

  const apifyUrl = "https://api.apify.com/v2/acts/apify~website-content-crawler/run-sync-get-dataset-items?"
    + new URLSearchParams({ token: process.env.APIFY_API_TOKEN });
  let items;
  try {
    const r = await fetch(apifyUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ startUrls: [{ url: lead.url }], maxCrawlPages: 1, crawlerType: "cheerio" }),
    });
    if (!r.ok) {
      const hint = r.status === 401 ? " — APIFY_API_TOKEN ไม่ถูกต้อง" : r.status === 429 ? " — rate limit" : "";
      return res.status(502).json({ error: `Apify ตอบกลับ HTTP ${r.status}${hint}` });
    }
    items = await r.json();
  } catch (err) {
    return res.status(502).json({ error: "เรียก Apify ไม่สำเร็จ: " + err.message });
  }

  const text = (items?.[0]?.text || "").trim();
  if (!text) return res.status(422).json({ error: "ไม่สามารถดึงเนื้อหาจากหน้านี้ได้ (อาจต้องใช้ JS render หรือหน้าบล็อกการเข้าถึง)" });

  const updated = await store.updateLeadRawText(lead.id, text.slice(0, 20000));
  res.json(updated);
}));

// Prescreen: match text against banned-keyword list from context_items type='banned'.
// Returns { passed, matchedBanned } — if passed=false the lead is likely irrelevant
// and we avoid a costly AI call.
async function prescreenLead(text) {
  const ctx = await store.listContext();
  const bannedItem = ctx.find((c) => c.type === "banned" && c.active);
  if (!bannedItem || !bannedItem.body) return { passed: true, matchedBanned: [] };
  // Body is bullet-delimited: "คำ1 · คำ2 · ..." or newline-separated
  const keywords = bannedItem.body
    .split(/[·\n,]/)
    .map((k) => k.replace(/^\s*[-•*]\s*/, "").trim())
    .filter((k) => k.length > 1);
  const norm = text.toLowerCase();
  const matchedBanned = keywords.filter((k) => norm.includes(k.toLowerCase()));
  // Must match at least 1 banned keyword to be worth sending to AI
  return { passed: matchedBanned.length > 0, matchedBanned };
}

app.post("/api/leads/:id/prescreen", requireAuth, wrap(async (req, res) => {
  const lead = await store.getLead(Number(req.params.id));
  if (!lead) return res.status(404).json({ error: "ไม่พบรายการ" });
  const text = [lead.url, lead.rawText, ...(lead.matchedKeywords || [])].filter(Boolean).join(" ");
  const result = await prescreenLead(text);
  res.json(result);
}));

app.post("/api/leads/:id/promote", requireAuth, wrap(async (req, res) => {
  const lead = await store.getLead(Number(req.params.id));
  if (!lead) return res.status(404).json({ error: "ไม่พบรายการ" });

  // Prescreen before sending to AI (skip if force=true from UI)
  if (!req.body?.force) {
    const text = [lead.url, lead.rawText, ...(lead.matchedKeywords || [])].filter(Boolean).join(" ");
    const { passed, matchedBanned } = await prescreenLead(text);
    if (!passed) {
      return res.status(422).json({
        error: "ไม่พบคำต้องสงสัยในเนื้อหา อาจไม่ใช่โฆษณาเกินจริง",
        matchedBanned,
        hint: "ส่ง force=true หากต้องการวิเคราะห์ต่อ",
      });
    }
  }

  const context = (await store.listContext()).filter((c) => c.active).map((c) => ({ title: c.title, body: c.body }));
  let analysis;
  try {
    analysis = await runAnalysis({ mode: "link", url: lead.url, text: lead.rawText || "", context });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message || "วิเคราะห์ไม่สำเร็จ" });
  }
  const { result, usedModel, latencyMs, inputHash, promptTokens, completionTokens } = analysis;
  const caseId = await store.insertCaseFromAnalysis(result, {
    type: "link", model: usedModel, latencyMs, inputHash, promptTokens, completionTokens,
  });
  const updatedLead = await store.markLeadPromoted(lead.id, caseId);
  res.json({ lead: updatedLead, caseId });
}));

// ---- Discovery: SERP API (SerpApi.com) — finds candidate URLs on the open
// web, queues them as leads. This is "Discovery" only (search-index results:
// title + snippet); deep social scraping (Apify) is a later step. Query
// templates pair an excessive-claim phrase with a product category so
// results skew toward food/drug ad pages rather than news/forum mentions.
const DISCOVERY_QUERIES = [
  { q: '"อาหารเสริม" "ลดน้ำหนัก" "เห็นผล 100%"', keyword: "เห็นผล 100%" },
  { q: '"อาหารเสริม" "รักษาหายขาด"', keyword: "รักษาหายขาด" },
  { q: '"ลดน้ำหนัก" "การันตีผล" "ไม่ต้องคุมอาหาร"', keyword: "การันตีผล" },
  { q: '"สมุนไพร" "รักษามะเร็ง" OR "รักษาเบาหวาน"', keyword: "รักษามะเร็ง/เบาหวาน" },
  { q: '"ยา" "หายขาด" "ไม่ต้องผ่าตัด"', keyword: "ไม่ต้องผ่าตัด" },
  { q: '"อาหารเสริม" "อย. รับรอง" "ปลอดภัยไร้ผลข้างเคียง"', keyword: "ปลอดภัยไร้ผลข้างเคียง" },
];

app.get("/api/discovery/queries", requireAuth, wrap(async (_req, res) => {
  res.json({ queries: DISCOVERY_QUERIES, configured: !!process.env.SERPAPI_API_KEY });
}));

app.post("/api/discovery/run", requireAuth, wrap(async (req, res) => {
  if (!process.env.SERPAPI_API_KEY) return res.status(503).json({ error: "SERPAPI_API_KEY ยังไม่ได้ตั้งค่า" });

  const queries = Array.isArray(req.body?.queries) && req.body.queries.length
    ? req.body.queries.map((q) => (typeof q === "string" ? { q, keyword: q } : q))
    : DISCOVERY_QUERIES;

  let found = 0, queued = 0, skipped = 0;
  const errors = [];
  for (const { q, keyword } of queries) {
    try {
      const url = "https://serpapi.com/search.json?" + new URLSearchParams({
        engine: "google", q, gl: "th", hl: "th", num: "10", api_key: process.env.SERPAPI_API_KEY,
      });
      const r = await fetch(url);
      if (!r.ok) {
        const hint = r.status === 401 ? " (SERPAPI_API_KEY ไม่ถูกต้อง)" : r.status === 429 ? " (rate limit)" : "";
        errors.push(`"${q}": HTTP ${r.status}${hint}`); continue;
      }
      const data = await r.json();
      for (const item of data.organic_results || []) {
        if (!item.link) continue;
        found++;
        const lead = await store.insertLead({
          url: item.link,
          platform: "website",
          rawText: [item.title, item.snippet].filter(Boolean).join(" — "),
          matchedKeywords: [keyword],
        });
        if (lead) queued++; else skipped++;
      }
    } catch (err) {
      errors.push(`"${q}": ${err.message}`);
    }
  }
  res.json({ found, queued, skipped, errors, queriesRun: queries.length });
}));

// ---- AI context / knowledge base (auth required) ------------------------
app.get("/api/knowledge/context", requireAuth, wrap(async (_req, res) => res.json({ items: await store.listContext() })));
app.post("/api/knowledge/context", requireAuth, wrap(async (req, res) => {
  const { type = "law", title = "", body = "", meta = "" } = req.body || {};
  if (!title.trim()) return res.status(400).json({ error: "ต้องระบุหัวข้อ" });
  res.json(await store.insertContext({ type, title: title.trim(), body: body.trim() || "—", meta }));
}));

// Extracts full text from an uploaded PDF/TXT/MD/CSV file, used by both the
// "new context item" and "attach file to existing item" routes below.
async function extractFileText(file) {
  const name = file.originalname || "เอกสาร";
  const ext = (name.split(".").pop() || "").toLowerCase();

  if (ext === "pdf" || file.mimetype === "application/pdf") {
    const parser = new PDFParse({ data: file.buffer });
    const data = await parser.getText();
    await parser.destroy();
    const text = (data.text || "").trim();
    return { text, meta: `PDF · ${data.total || "?"} หน้า · ${name}`, name };
  }
  if (["txt", "md", "csv"].includes(ext) || file.mimetype?.startsWith("text/")) {
    const text = file.buffer.toString("utf8").trim();
    return { text, meta: `${ext.toUpperCase() || "TXT"} · ${(file.size / 1024).toFixed(0)} KB · ${name}`, name };
  }
  return null;
}

// File-upload variant: extracts full text from PDF/TXT/MD/CSV and stores it
// as the context item's body, so the complete document lives in the DB
// (not just a short summary).
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });
app.post("/api/knowledge/context/upload", requireAuth, upload.single("file"), wrap(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "ไม่พบไฟล์ที่อัปโหลด" });
  const { type = "doc", title = "" } = req.body || {};
  const extracted = await extractFileText(req.file);
  if (!extracted) return res.status(400).json({ error: "รองรับเฉพาะไฟล์ PDF, TXT, MD, CSV" });
  if (!extracted.text) return res.status(400).json({ error: "ไม่สามารถสกัดข้อความจากไฟล์นี้ได้" });

  const item = await store.insertContext({
    type,
    title: (title.trim() || extracted.name.replace(/\.[^.]+$/, "")).slice(0, 200),
    body: extracted.text.slice(0, 100000),
    meta: extracted.meta,
  });
  res.json(item);
}));

// Attach/replace a real document on an *existing* context item — for legacy
// entries that only ever had a short seed description, not a full document.
app.patch("/api/knowledge/context/:id/upload", requireAuth, upload.single("file"), wrap(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "ไม่พบไฟล์ที่อัปโหลด" });
  const extracted = await extractFileText(req.file);
  if (!extracted) return res.status(400).json({ error: "รองรับเฉพาะไฟล์ PDF, TXT, MD, CSV" });
  if (!extracted.text) return res.status(400).json({ error: "ไม่สามารถสกัดข้อความจากไฟล์นี้ได้" });

  const item = await store.attachContextFile(Number(req.params.id), { body: extracted.text.slice(0, 100000), meta: extracted.meta });
  if (!item) return res.status(404).json({ error: "ไม่พบบริบท" });
  res.json(item);
}));
app.patch("/api/knowledge/context/:id/toggle", requireAuth, wrap(async (req, res) => {
  const c = await store.toggleContext(Number(req.params.id));
  if (!c) return res.status(404).json({ error: "ไม่พบบริบท" });
  res.json(c);
}));
app.delete("/api/knowledge/context/:id", requireAuth, wrap(async (req, res) => {
  const ok = await store.deleteContext(Number(req.params.id));
  if (!ok) return res.status(404).json({ error: "ไม่พบบริบท" });
  res.json({ ok: true });
}));

// User management (admin only)
app.get("/api/users", requireAuth, requireAdmin, wrap(async (_req, res) => {
  res.json({ users: await store.listUsers() });
}));
app.post("/api/users", requireAuth, requireAdmin, wrap(async (req, res) => {
  const { email = "", password = "", name = "", role = "officer" } = req.body || {};
  if (!email.trim() || !password) return res.status(400).json({ error: "ต้องระบุอีเมลและรหัสผ่าน" });
  if (await store.getUserByEmail(email.trim())) return res.status(409).json({ error: "อีเมลนี้มีในระบบแล้ว" });
  const hash = await bcrypt.hash(password, 10);
  const user = await store.createUser({ email: email.trim(), passwordHash: hash, name: name.trim() || email.trim(), role });
  const { password_hash: _, ...safe } = user;
  res.json(safe);
}));
app.patch("/api/users/:id", requireAuth, requireAdmin, wrap(async (req, res) => {
  const { name, role } = req.body || {};
  const updated = await store.updateUser(req.params.id, { name, role });
  if (!updated) return res.status(404).json({ error: "ไม่พบผู้ใช้" });
  res.json(updated);
}));
app.delete("/api/users/:id", requireAuth, requireAdmin, wrap(async (req, res) => {
  if (String(req.params.id) === String(req.user.id)) return res.status(400).json({ error: "ไม่สามารถลบบัญชีตัวเองได้" });
  const ok = await store.deleteUser(req.params.id);
  if (!ok) return res.status(404).json({ error: "ไม่พบผู้ใช้" });
  res.json({ ok: true });
}));
app.patch("/api/users/:id/password", requireAuth, requireAdmin, wrap(async (req, res) => {
  const { password } = req.body || {};
  if (!password || password.length < 6) return res.status(400).json({ error: "รหัสผ่านต้องมีอย่างน้อย 6 ตัวอักษร" });
  const hash = await bcrypt.hash(password, 10);
  const ok = await store.resetPassword(req.params.id, hash);
  if (!ok) return res.status(404).json({ error: "ไม่พบผู้ใช้" });
  res.json({ ok: true });
}));

// ---- Knowledge base: documents (PDF chunks) --------------------------------
app.get("/api/knowledge/docs", requireAuth, wrap(async (req, res) => {
  res.json({ docs: await store.listKnowledgeDocs(req.query.category ? { category: req.query.category } : {}) });
}));
app.post("/api/knowledge/docs/upload", requireAuth, requireAdmin, upload.single("file"), wrap(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "ไม่พบไฟล์ที่อัปโหลด" });
  const extracted = await extractFileText(req.file);
  if (!extracted) return res.status(400).json({ error: "รองรับเฉพาะไฟล์ PDF, TXT, MD, CSV" });
  if (!extracted.text) return res.status(400).json({ error: "ไม่สามารถสกัดข้อความจากไฟล์นี้ได้" });

  const category = (req.body?.category || "general").trim();
  const title = (req.body?.title || extracted.name.replace(/\.[^.]+$/, "")).slice(0, 200).trim();

  const CHUNK_SIZE = 1000;
  const text = extracted.text.slice(0, 500000);
  const chunks = [];
  for (let i = 0; i < text.length; i += CHUNK_SIZE) chunks.push(text.slice(i, i + CHUNK_SIZE));

  const doc = await store.insertKnowledgeDoc({ category, docType: "uploaded", title, sourceFile: extracted.name });
  await store.insertKnowledgeChunks(doc.id, chunks);

  const updated = { ...doc, chunkCount: chunks.length };
  res.json(updated);
}));
app.patch("/api/knowledge/docs/:id/toggle", requireAuth, requireAdmin, wrap(async (req, res) => {
  const doc = await store.toggleKnowledgeDoc(Number(req.params.id));
  if (!doc) return res.status(404).json({ error: "ไม่พบเอกสาร" });
  res.json(doc);
}));
app.patch("/api/knowledge/docs/:id", requireAuth, requireAdmin, wrap(async (req, res) => {
  const { title, category } = req.body || {};
  const doc = await store.updateKnowledgeDoc(Number(req.params.id), { title, category });
  if (!doc) return res.status(404).json({ error: "ไม่พบเอกสาร" });
  res.json(doc);
}));
app.delete("/api/knowledge/docs/:id", requireAuth, requireAdmin, wrap(async (req, res) => {
  const ok = await store.deleteKnowledgeDoc(Number(req.params.id));
  if (!ok) return res.status(404).json({ error: "ไม่พบเอกสาร" });
  res.json({ ok: true });
}));
app.get("/api/knowledge/docs/:id/chunks", requireAuth, wrap(async (req, res) => {
  const chunks = await store.getDocChunks(Number(req.params.id));
  res.json({ chunks });
}));

// ---- Knowledge base: categories (dynamic, DB-backed) ---------------------
app.get("/api/knowledge/categories", requireAuth, wrap(async (_req, res) => {
  res.json({ categories: await store.listCategories() });
}));
app.post("/api/knowledge/categories", requireAuth, requireAdmin, wrap(async (req, res) => {
  const { label = "", parentId, color, bgColor } = req.body || {};
  if (!label.trim()) return res.status(400).json({ error: "ต้องระบุชื่อหมวดหมู่" });
  res.json(await store.createCategory({ label: label.trim(), parentId, color, bgColor }));
}));
app.patch("/api/knowledge/categories/:id", requireAuth, requireAdmin, wrap(async (req, res) => {
  const { label, color, bgColor, parentId, sortOrder } = req.body || {};
  const cat = await store.updateCategory(Number(req.params.id), { label, color, bgColor, parentId, sortOrder });
  if (!cat) return res.status(404).json({ error: "ไม่พบหมวดหมู่" });
  res.json(cat);
}));
app.delete("/api/knowledge/categories/:id", requireAuth, requireAdmin, wrap(async (req, res) => {
  const ok = await store.deleteCategory(Number(req.params.id));
  if (!ok) return res.status(404).json({ error: "ไม่พบหมวดหมู่" });
  res.json({ ok: true });
}));

// ---- Knowledge base (FDA alerts via Firecrawl) --------------------------
// In-memory crawl job state (single-process; resets on restart)
const crawlJobs = new Map(); // jobId → { status, total, done, errors, startedAt }

app.get("/api/knowledge/alerts", requireAuth, wrap(async (req, res) => {
  const { q = "", limit = "50", offset = "0" } = req.query;
  const result = await store.listAlerts({ q, limit: +limit, offset: +offset });
  res.json(result);
}));

app.delete("/api/knowledge/alerts/:id", requireAuth, requireAdmin, wrap(async (req, res) => {
  const ok = await store.deleteAlert(+req.params.id);
  res.json({ ok });
}));

app.post("/api/knowledge/crawl", requireAuth, requireAdmin, wrap(async (req, res) => {
  const key = process.env.FIRECRAWL_API_KEY;
  if (!key) return res.status(503).json({ error: "FIRECRAWL_API_KEY ยังไม่ได้ตั้งค่า" });

  const { url = "https://safetyalert.fda.moph.go.th/", limit: pageLimit = 200 } = req.body || {};
  const fc = new FirecrawlApp({ apiKey: key });

  // Start an async crawl job (Firecrawl returns a job ID)
  let crawlResp;
  try {
    crawlResp = await fc.asyncCrawlUrl(url, {
      limit: pageLimit,
      scrapeOptions: { formats: ["markdown"], onlyMainContent: true },
      excludePaths: ["/wp-content/", "/wp-admin/"],
    });
  } catch (err) {
    console.error("Firecrawl start error:", err?.message || err);
    return res.status(502).json({ error: "เริ่มต้นการค้นหาเว็บไม่สำเร็จ กรุณาตรวจสอบ Firecrawl API key" });
  }

  if (!crawlResp?.success || !crawlResp?.id) {
    return res.status(502).json({ error: "Firecrawl ไม่ตอบสนอง" });
  }

  const jobId = crawlResp.id;
  crawlJobs.set(jobId, { status: "scraping", total: 0, done: 0, imported: 0, errors: 0, startedAt: Date.now() });
  res.json({ jobId, status: "scraping" });

  // Background: poll Firecrawl every 5s, import pages as they complete
  (async () => {
    const job = crawlJobs.get(jobId);
    const seen = new Set();
    let polls = 0;
    while (polls < 120) { // max 10 min
      await new Promise((r) => setTimeout(r, 5000));
      polls++;
      try {
        const status = await fc.checkCrawlStatus(jobId);
        job.total = status.total || 0;
        job.status = status.status; // "scraping" | "completed" | "failed"

        // Import any new pages
        for (const page of status.data || []) {
          const src = page.metadata?.sourceURL || "";
          if (!src || seen.has(src)) continue;
          // Skip non-alert pages (sitemap, rss, search, etc.)
          if (/sitemap|rss|\/search|\/tag\/|\/category\//.test(src)) continue;
          seen.add(src);
          try {
            const md = page.markdown || "";
            const title = extractFdaTitle(md, src) || page.metadata.title || src;
            // Skip pages with no real alert title
            if (!title || title === "Safety Alert" || title === "แชร์ข่าวสาร​" || title === "ค้นหาข้อมูลการแจ้งเตือน" || title === "ลิงก์จากเว็บไซต์ภายใน อย.") { job.done++; continue; }
            await store.upsertAlert({
              url: src,
              title,
              contentMd: md,
              category: extractCategory(page.metadata.sourceURL),
              publishedAt: extractFdaDate(md) || page.metadata.publishedAt || page.metadata.ogDate || "",
            });
            job.imported++;
          } catch (e) {
            job.errors++;
          }
          job.done++;
        }
        if (status.status === "completed" || status.status === "failed") break;
      } catch (e) {
        console.error("Firecrawl poll error:", e?.message || e);
        job.errors++;
      }
    }
    if (crawlJobs.get(jobId)?.status === "scraping") {
      crawlJobs.get(jobId).status = "completed";
    }
  })();
}));

app.get("/api/knowledge/crawl/:jobId", requireAuth, wrap(async (req, res) => {
  const job = crawlJobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: "ไม่พบงานนี้" });
  res.json(job);
}));

function extractCategory(url) {
  const m = url.match(/\/(\w+)\//);
  return m ? m[1] : "general";
}

// Generic titles that need a URL-derived suffix to be distinguishable
const GENERIC_TITLES = new Set([
  "เตือนภัย!! ผลิตภัณฑ์สุขภาพ(ยา)ที่ไม่ได้รับอนุญาต",
  "เตือนภัย!! ผลิตภัณฑ์สุขภาพ(เครื่องมือแพทย์)ที่ไม่ได้รับอนุญาต",
  "เตือนภัย!! ผลิตภัณฑ์สุขภาพ(เครื่องสำอาง) ที่ไม่ได้รับอนุญาต (ถูกเพิกถอน)",
]);

// Map generic FDA title → short product category label
const TITLE_CATEGORY = {
  "เตือนภัย!! ผลิตภัณฑ์สุขภาพ(ยา)ที่ไม่ได้รับอนุญาต": "ยา",
  "เตือนภัย!! ผลิตภัณฑ์สุขภาพ(เครื่องมือแพทย์)ที่ไม่ได้รับอนุญาต": "เครื่องมือแพทย์",
  "เตือนภัย!! ผลิตภัณฑ์สุขภาพ(เครื่องสำอาง) ที่ไม่ได้รับอนุญาต (ถูกเพิกถอน)": "เครื่องสำอาง",
};

// Extract the actual alert title from breadcrumb pattern.
// If the title is generic (product name is in an infographic image and
// not extractable as text), append the URL slug so entries are distinguishable.
function extractFdaTitle(md, url = "") {
  // Last breadcrumb item that is plain text (not a link)
  const crumbMatch = md.match(/- \[ประกาศ[^\]]+\]\([^)]+\)\n- ([^\n\[]+)/);
  const raw = crumbMatch ? crumbMatch[1].trim() : "";
  if (raw && !GENERIC_TITLES.has(raw)) return raw; // specific enough already

  // Fallback: first heading
  const h2 = md.match(/^#{1,3} (.+)$/m);
  const fromHeading = h2 ? h2[1].trim() : "";
  if (fromHeading && !GENERIC_TITLES.has(fromHeading)) return fromHeading;

  const base = raw || fromHeading;
  if (!base) return "";

  // Generic title — append slug-based number for disambiguation
  // e.g. /notification/non18/ → "ยา (ฉบับที่ 18)"
  const slugMatch = url.match(/non(\d+)/i) || url.match(/g-(\d[\d/-]+)/i);
  const cat = TITLE_CATEGORY[base] || "ผลิตภัณฑ์สุขภาพ";
  if (slugMatch) {
    const num = slugMatch[1].replace(/\//g, "-");
    return `เตือนภัย!! ${cat}ที่ไม่ได้รับอนุญาต · ฉบับที่ ${num}`;
  }
  return base;
}

// Extract Thai date from content
function extractFdaDate(md) {
  const m = md.match(/(\d{1,2}\s+(?:มกราคม|กุมภาพันธ์|มีนาคม|เมษายน|พฤษภาคม|มิถุนายน|กรกฎาคม|สิงหาคม|กันยายน|ตุลาคม|พฤศจิกายน|ธันวาคม)\s+\d{4})/);
  return m ? m[1] : "";
}

// ---- LINE Messaging API webhook ------------------------------------------
// Receives reports from LINE users: send a URL → creates a lead ticket
// and auto-replies with a reference number.
// Webhook URL to set in LINE Developers: https://<host>/api/line/webhook

function lineVerifySignature(secret, body, signature) {
  const digest = createHmac("sha256", secret).update(body).digest("base64");
  return digest === signature;
}

async function lineReply(replyToken, messages) {
  const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!token) return;
  await fetch("https://api.line.me/v2/bot/message/reply", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ replyToken, messages }),
  });
}

app.post("/api/line/webhook", async (req, res) => {
    const secret = process.env.LINE_CHANNEL_SECRET;
    const sig = req.headers["x-line-signature"];
    // req.rawBody is captured by the verify callback in express.json()
    if (!secret || !sig || !lineVerifySignature(secret, req.rawBody, sig)) {
      return res.status(401).json({ error: "Invalid signature" });
    }

    const body = req.body; // already parsed by express.json()
    res.status(200).json({ ok: true }); // respond immediately to LINE

    for (const event of body.events || []) {
      if (event.type !== "message" || event.message.type !== "text") continue;
      const text = (event.message.text || "").trim();
      const replyToken = event.replyToken;

      // Detect URL in message
      const urlMatch = text.match(/https?:\/\/[^\s]+/);
      if (!urlMatch) {
        await lineReply(replyToken, [{
          type: "text",
          text: "🙏 ขอบคุณที่แจ้งเบาะแสครับ\n\nกรุณาส่ง URL ของโฆษณาที่ต้องการแจ้ง เช่น\nhttps://www.example.com/product",
        }]);
        continue;
      }

      const url = urlMatch[0];
      // Extract any non-URL text as description
      const description = text.replace(urlMatch[0], "").trim();

      // Create lead ticket
      const lead = await store.insertLead({
        url,
        platform: "line_report",
        rawText: description || `รายงานจาก LINE: ${url}`,
        matchedKeywords: ["line_report"],
      });

      if (!lead) {
        // URL already in queue
        await lineReply(replyToken, [{
          type: "text",
          text: `✅ ขอบคุณครับ URL นี้อยู่ในระบบตรวจสอบแล้ว\n🔗 ${url}\n\nเจ้าหน้าที่กำลังดำเนินการ`,
        }]);
        continue;
      }

      await lineReply(replyToken, [{
        type: "text",
        text: `✅ รับเรื่องแล้วครับ!\n\n📋 หมายเลขอ้างอิง: LEAD-${lead.id}\n🔗 ${url}\n\nเจ้าหน้าที่ อย. จะตรวจสอบและดำเนินการต่อไป ขอบคุณที่ช่วยแจ้งเบาะแสครับ 🙏`,
      }]);
    }
  }
);

// ---- Public check endpoint (no auth — for ผู้ประกอบการ) ------------------
// POST /api/public/check — checks URL/product against existing cases + FDA alerts
// then runs AI analysis if not found. Rate-limited to 10 req/min per IP.
const publicCheckCounts = new Map(); // ip → { count, resetAt }
function rateLimit(req) {
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  const now = Date.now();
  const entry = publicCheckCounts.get(ip) || { count: 0, resetAt: now + 60_000 };
  if (now > entry.resetAt) { entry.count = 0; entry.resetAt = now + 60_000; }
  entry.count++;
  publicCheckCounts.set(ip, entry);
  return entry.count > 10; // true = rate limited
}

app.post("/api/public/check", wrap(async (req, res) => {
  if (rateLimit(req)) return res.status(429).json({ error: "ส่งคำขอบ่อยเกินไป กรุณารอสักครู่" });

  const { url = "", productName = "" } = req.body || {};
  const query = (url || productName).trim();
  if (!query) return res.status(400).json({ error: "กรุณาระบุ URL หรือชื่อผลิตภัณฑ์" });

  // 1. Check existing cases in DB first (no AI cost)
  const { rows: cases } = await (async () => {
    try {
      const pg = await store.init();
      return pg.query(
        `SELECT id, title, source, risk, risk_th, status, status_th, score, analysis_json
         FROM cases WHERE source ILIKE $1 OR title ILIKE $1 ORDER BY created_at DESC LIMIT 3`,
        [`%${query}%`]
      );
    } catch { return { rows: [] }; }
  })();

  // 2. Check FDA alerts knowledge base
  const alerts = await store.searchAlertsForContext([query], 3).catch(() => []);

  if (cases.length > 0 || alerts.length > 0) {
    // Found in existing data — return without AI call
    return res.json({
      source: "database",
      cases: cases.map((c) => ({
        id: c.id, title: c.title, risk: c.risk, riskTh: c.risk_th,
        status: c.status, statusTh: c.status_th, score: c.score,
        verdict: c.analysis_json?.verdictTitle || null,
      })),
      alerts: alerts.map((a) => ({ title: a.title, url: a.url, publishedAt: a.publishedAt })),
      checkedAt: new Date().toISOString(),
    });
  }

  // 3. Not found — run AI analysis (costs tokens, rate-limited above)
  if (!process.env.OPENROUTER_API_KEY) {
    return res.json({ source: "not_found", cases: [], alerts: [], checkedAt: new Date().toISOString() });
  }

  try {
    const context = (await store.listContext()).filter((c) => c.active).map((c) => ({ title: c.title, body: c.body }));
    const { result } = await runAnalysis({ mode: "link", url: url || "", text: productName || "", context });
    return res.json({
      source: "ai_analysis",
      riskLevel: result.riskLevel,
      riskTh: result.riskTh,
      riskScore: result.riskScore,
      verdictTitle: result.verdictTitle,
      verdictSummary: result.verdictSummary,
      violations: (result.violations || []).length,
      cases: [],
      alerts: [],
      checkedAt: new Date().toISOString(),
    });
  } catch (err) {
    return res.status(502).json({ error: "วิเคราะห์ไม่สำเร็จในขณะนี้ กรุณาลองใหม่ภายหลัง" });
  }
}));

// Lightweight health check for uptime pings (UptimeRobot etc.) — no DB hit,
// keeps a free-tier host awake without loading the database.
app.get("/healthz", (_req, res) => res.type("text/plain").send("ok"));

// SPA fallback: serve the React build's index.html for client-side routes
// (e.g. /result/AD-2026-0481 on refresh). Only when a build exists; API and
// asset requests are already handled by the routes/static middleware above.
const spaIndex = join(__dirname, "public", "index.html");
app.get("*", (req, res, next) => {
  if (req.method !== "GET" || req.path.startsWith("/api/")) return next();
  if (existsSync(spaIndex)) return res.sendFile(spaIndex, { headers: { "Cache-Control": "no-cache" } });
  next();
});

// Start the server only when run directly (`node server.js`), not when imported
// by tests via supertest.
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  if (!process.env.DATABASE_URL && !process.env.PGHOST) {
    console.error("✗ ยังไม่ได้ตั้งค่าฐานข้อมูล — ใส่ DATABASE_URL หรือ PGHOST/PGPASSWORD/... ใน .env ก่อน (ดู .env.example)");
    process.exit(1);
  }
  try {
    await store.init();
  } catch (err) {
    console.error("✗ เชื่อมต่อฐานข้อมูลไม่สำเร็จ:", err?.message || err);
    process.exit(1);
  }
  app.listen(PORT, () => {
    console.log(`AdGuard running → http://localhost:${PORT}`);
    console.log("✓ เชื่อมต่อ Postgres สำเร็จ");
    if (!process.env.OPENROUTER_API_KEY) {
      console.warn("⚠️  OPENROUTER_API_KEY ยังไม่ได้ตั้งค่า — /api/analyze จะใช้งานไม่ได้");
    } else {
      console.log(`✓ OpenRouter model: ${OPENROUTER_MODEL}`);
    }
    startSchedules().catch((e) => console.error("schedule init error:", e?.message || e));
  });
}

// ---- Scheduled jobs ---------------------------------------------------------
// Auto-discovery: ค้นหาเว็บต้องสงสัยทุกวัน เวลา 08:00 น. (Asia/Bangkok)
// Auto-crawl FDA: ดึงข้อมูล safetyalert.fda.moph.go.th ทุกวันอาทิตย์ เวลา 02:00 น.

const DEFAULT_DISCOVERY_SCHEDULE = { enabled: true, hour: 8, minute: 0, days: [0,1,2,3,4,5,6] };
let _discoveryTask = null;

function buildCronExpr({ hour, minute, days }) {
  // days: array of 0–6 (0=Sun), all 7 → "*"
  const dayExpr = days.length === 7 ? "*" : days.join(",");
  return `${minute} ${hour} * * ${dayExpr}`;
}

async function applyDiscoverySchedule(schedule) {
  if (_discoveryTask) { _discoveryTask.destroy(); _discoveryTask = null; }
  if (!schedule.enabled || !process.env.SERPAPI_API_KEY) return;
  const expr = buildCronExpr(schedule);
  _discoveryTask = cron.schedule(expr, runScheduledDiscovery, { timezone: "Asia/Bangkok" });
  console.log(`✓ กำหนดการค้นหาเว็บอัตโนมัติ: ${expr} (Asia/Bangkok)`);
}

async function startSchedules() {
  if (process.env.DISABLE_SCHEDULES === "true") return;

  // Load persisted discovery schedule (fall back to default)
  const saved = await store.getSetting("discovery_schedule", DEFAULT_DISCOVERY_SCHEDULE).catch(() => DEFAULT_DISCOVERY_SCHEDULE);
  await applyDiscoverySchedule(saved);

  // Weekly FDA crawl on Sunday 02:00 ICT
  if (process.env.FIRECRAWL_API_KEY) {
    cron.schedule("0 2 * * 0", runScheduledFdaCrawl, { timezone: "Asia/Bangkok" });
    console.log("✓ กำหนดการอัปเดตคลังความรู้ อย.: ทุกวันอาทิตย์ 02:00 น.");
  }
}

// GET current schedule + PUT to update
app.get("/api/discovery/schedule", requireAuth, wrap(async (_req, res) => {
  const schedule = await store.getSetting("discovery_schedule", DEFAULT_DISCOVERY_SCHEDULE);
  res.json({ schedule, hasSerpApi: !!process.env.SERPAPI_API_KEY });
}));

app.put("/api/discovery/schedule", requireAuth, requireAdmin, wrap(async (req, res) => {
  const { enabled, hour, minute, days } = req.body || {};
  if (typeof hour !== "number" || hour < 0 || hour > 23) return res.status(400).json({ error: "hour ต้องเป็น 0–23" });
  if (typeof minute !== "number" || ![0,15,30,45].includes(minute)) return res.status(400).json({ error: "minute ต้องเป็น 0, 15, 30, หรือ 45" });
  if (!Array.isArray(days) || days.length === 0 || days.some((d) => d < 0 || d > 6)) return res.status(400).json({ error: "days ต้องมีค่า 0–6 อย่างน้อย 1 วัน" });
  const schedule = { enabled: !!enabled, hour, minute, days: [...new Set(days)].sort() };
  await store.setSetting("discovery_schedule", schedule);
  await applyDiscoverySchedule(schedule);
  res.json({ schedule });
}));

async function runScheduledDiscovery() {
  console.log("[schedule] เริ่มค้นหาเว็บต้องสงสัยอัตโนมัติ…");
  try {
    let queued = 0, skipped = 0;
    for (const { q, keyword } of DISCOVERY_QUERIES) {
      const url = "https://serpapi.com/search.json?" + new URLSearchParams({
        engine: "google", q, gl: "th", hl: "th", num: "10",
        api_key: process.env.SERPAPI_API_KEY,
      });
      const r = await fetch(url);
      if (!r.ok) { console.warn(`[schedule] SERP error for "${q}": ${r.status}`); continue; }
      const data = await r.json();
      for (const item of data.organic_results || []) {
        if (!item.link) continue;
        const lead = await store.insertLead({
          url: item.link, platform: "website",
          rawText: [item.title, item.snippet].filter(Boolean).join(" — "),
          matchedKeywords: [keyword],
        });
        if (lead) queued++; else skipped++;
      }
    }
    console.log(`[schedule] ค้นพบ leads ใหม่ ${queued} รายการ (ซ้ำ ${skipped})`);
  } catch (e) {
    console.error("[schedule] discovery error:", e?.message || e);
  }
}

async function runScheduledFdaCrawl() {
  const key = process.env.FIRECRAWL_API_KEY;
  if (!key) return;
  console.log("[schedule] เริ่มอัปเดตคลังความรู้ อย.…");
  try {
    const fc = new FirecrawlApp({ apiKey: key });
    const crawlResp = await fc.asyncCrawlUrl("https://safetyalert.fda.moph.go.th/", {
      limit: 200,
      scrapeOptions: { formats: ["markdown"], onlyMainContent: true },
      excludePaths: ["/wp-content/", "/wp-admin/"],
    });
    if (!crawlResp?.success || !crawlResp?.id) {
      console.error("[schedule] Firecrawl ไม่ตอบสนอง");
      return;
    }
    // Poll to completion, upsert pages
    const seen = new Set();
    let imported = 0, polls = 0;
    while (polls < 120) {
      await new Promise((r) => setTimeout(r, 5000));
      polls++;
      const status = await fc.checkCrawlStatus(crawlResp.id).catch(() => null);
      if (!status) continue;
      for (const page of status.data || []) {
        const src = page.metadata?.sourceURL || "";
        if (!src || seen.has(src) || /sitemap|rss|\/search/.test(src)) continue;
        seen.add(src);
        const md = page.markdown || "";
        const title = extractFdaTitle(md) || page.metadata.title || src;
        if (!title || ["Safety Alert", "แชร์ข่าวสาร​", "ค้นหาข้อมูลการแจ้งเตือน", "ลิงก์จากเว็บไซต์ภายใน อย."].includes(title)) continue;
        await store.upsertAlert({
          url: src, title,
          contentMd: md,
          category: extractCategory(src),
          publishedAt: extractFdaDate(md) || "",
        }).catch(() => {});
        imported++;
      }
      if (status.status === "completed" || status.status === "failed") break;
    }
    console.log(`[schedule] อัปเดตคลังความรู้ อย. สำเร็จ — ${imported} รายการ`);
  } catch (e) {
    console.error("[schedule] FDA crawl error:", e?.message || e);
  }
}

export { app };
