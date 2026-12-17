import { useEffect, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { st, urlLabel, isHttpUrl } from "../lib/st.js";
import { ctxTypes } from "../lib/data.js";
import { riskBadge, dimColor } from "../lib/badges.js";
import { useApp } from "../store.jsx";

// ── Annotated text: highlight violation claims inline ────────────────────────
const SEV_COLOR = { high: "#c0392b", medium: "#c47d0a" };
const SEV_BG    = { high: "rgba(192,57,43,.10)", medium: "rgba(196,125,10,.10)" };
const SEV_BORDER= { high: "#e8b4b0", medium: "#e8d0a0" };

function AnnotatedText({ text, violations, activeIdx, onHover }) {
  if (!text) return <span style={st("color:#9aa8a1;font-style:italic;")}>—</span>;
  // Build segments by finding each claim substring in order
  let segments = [{ text, vIdx: null }];
  violations.forEach((v, idx) => {
    if (!v.claim) return;
    const next = [];
    for (const seg of segments) {
      if (seg.vIdx !== null) { next.push(seg); continue; }
      const pos = seg.text.indexOf(v.claim);
      if (pos === -1) { next.push(seg); continue; }
      if (pos > 0) next.push({ text: seg.text.slice(0, pos), vIdx: null });
      next.push({ text: v.claim, vIdx: idx });
      const after = seg.text.slice(pos + v.claim.length);
      if (after) next.push({ text: after, vIdx: null });
    }
    segments = next;
  });
  return (
    <>
      {segments.map((seg, i) => {
        if (seg.vIdx === null) return <span key={i}>{seg.text}</span>;
        const v = violations[seg.vIdx];
        const n = seg.vIdx + 1;
        const isActive = activeIdx === seg.vIdx;
        const color = SEV_COLOR[v.severity] || SEV_COLOR.medium;
        const bg = isActive ? (v.severity === "high" ? "rgba(192,57,43,.18)" : "rgba(196,125,10,.18)") : (SEV_BG[v.severity] || SEV_BG.medium);
        const border = SEV_BORDER[v.severity] || SEV_BORDER.medium;
        return (
          <mark key={i}
            onMouseEnter={() => onHover(seg.vIdx)}
            onMouseLeave={() => onHover(null)}
            style={{ background: bg, border: `1px solid ${border}`, borderRadius: "3px", padding: "1px 2px", cursor: "pointer", transition: "background .15s", position: "relative" }}>
            {seg.text}
            <sup style={{ background: color, color: "#fff", fontSize: "9px", fontWeight: 700, padding: "1px 5px", borderRadius: "3px", marginLeft: "3px", verticalAlign: "super", lineHeight: 1, whiteSpace: "nowrap" }}>{n}</sup>
          </mark>
        );
      })}
    </>
  );
}

// ── Annotated screenshot: show page screenshot with floating badges ───────────
function AnnotatedScreenshot({ screenshotUrl, violations, activeIdx, onHover }) {
  const [loaded, setLoaded] = useState(false);
  return (
    <div style={{ position: "relative", borderRadius: "10px", overflow: "hidden", border: "1px solid #e2e9e5", background: "#f7faf8" }}>
      <img src={screenshotUrl} alt="หน้าเว็บที่ตรวจสอบ" onLoad={() => setLoaded(true)}
        style={{ width: "100%", display: "block", opacity: loaded ? 1 : 0, transition: "opacity .3s" }} />
      {!loaded && <div style={st("height:220px;display:flex;align-items:center;justify-content:center;font-size:12px;color:#9aa8a1;")}>กำลังโหลดภาพ...</div>}
      {loaded && violations.map((v, i) => {
        const yPct = Math.min(90, Math.max(5, typeof v.yPct === "number" ? v.yPct : 15 + i * 15));
        const isActive = activeIdx === i;
        const color = SEV_COLOR[v.severity] || SEV_COLOR.medium;
        return (
          <div key={i}
            onMouseEnter={() => onHover(i)} onMouseLeave={() => onHover(null)}
            style={{ position: "absolute", top: yPct + "%", left: "10px", transform: "translateY(-50%)", cursor: "pointer", zIndex: 10, transition: "transform .15s", ...(isActive ? { transform: "translateY(-50%) scale(1.2)" } : {}) }}>
            <div style={{ background: color, color: "#fff", fontFamily: "'IBM Plex Mono',monospace", fontSize: "11px", fontWeight: 700, width: "22px", height: "22px", borderRadius: "50%", display: "flex", alignItems: "center", justifyContent: "center", boxShadow: `0 2px 8px ${color}80`, border: "2px solid #fff" }}>
              {i + 1}
            </div>
            {isActive && (
              <div style={{ position: "absolute", left: "28px", top: "50%", transform: "translateY(-50%)", background: "#0f3026", color: "#fff", fontSize: "11px", padding: "5px 10px", borderRadius: "7px", whiteSpace: "nowrap", maxWidth: "220px", lineHeight: 1.4, boxShadow: "0 4px 12px rgba(0,0,0,.25)" }}>
                <div style={{ fontWeight: 700, marginBottom: "2px" }}>⚠ {v.tag}</div>
                <div style={{ opacity: 0.85, overflow: "hidden", textOverflow: "ellipsis" }}>{v.claim?.slice(0, 60)}{v.claim?.length > 60 ? "…" : ""}</div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// Extracts the law/act name portion before "มาตรา N" so it can be matched
// against context-item titles/bodies (e.g. "พ.ร.บ.อาหาร พ.ศ. 2522 มาตรา 41 ..."
// -> "พ.ร.บ.อาหาร พ.ศ. 2522").
function lawPrefix(law = "") {
  const i = law.indexOf("มาตรา");
  return (i > 0 ? law.slice(0, i) : law).trim();
}
function findLawContext(items, law) {
  const norm = (s) => (s || "").replace(/\s+/g, "");
  const target = norm(lawPrefix(law));
  if (!target) return null;
  return items.find((c) => norm(c.title).includes(target) || norm(c.body).includes(target)) || null;
}

// Rough cost estimate (USD per 1M tokens) keyed by model substring
const COST_MAP = [
  { key: "opus-4",    input: 15,  output: 75  },
  { key: "opus",      input: 15,  output: 75  },
  { key: "sonnet-4",  input: 3,   output: 15  },
  { key: "sonnet",    input: 3,   output: 15  },
  { key: "haiku",     input: 0.8, output: 4   },
];
function estimateCost(model = "", promptTokens, completionTokens) {
  if (!promptTokens && !completionTokens) return null;
  const rate = COST_MAP.find((r) => model.toLowerCase().includes(r.key)) || { input: 10, output: 30 };
  const usd = ((promptTokens || 0) * rate.input + (completionTokens || 0) * rate.output) / 1_000_000;
  return usd < 0.001 ? "<$0.001" : "$" + usd.toFixed(4);
}

const RISK_OPTIONS = [
  { value: "high",   label: "เสี่ยงสูง",   color: "#d64545" },
  { value: "medium", label: "ปานกลาง",     color: "#e0a92e" },
  { value: "low",    label: "เสี่ยงต่ำ",   color: "#2f9e6a" },
  { value: "clear",  label: "ไม่พบความผิด", color: "#6b7d75" },
];
const VERDICT_OPTIONS = [
  { value: "confirmed",  label: "✓ ยืนยันผล AI",       color: "#157347" },
  { value: "partial",    label: "~ แก้ไขบางส่วน",       color: "#e0a92e" },
  { value: "overturned", label: "✕ พลิกผล (ไม่เห็นด้วย)", color: "#c0392b" },
];

const sevHigh = "display:inline-flex;align-items:center;font-size:11px;font-weight:700;padding:3px 11px;border-radius:20px;background:#fdecea;color:#c0392b;border:1px solid #f5c6bf;";
const sevMed = "display:inline-flex;align-items:center;font-size:11px;font-weight:700;padding:3px 11px;border-radius:20px;background:#fdf4e3;color:#a9760e;border:1px solid #f3e0b5;";
const numHigh = "width:34px;height:34px;border-radius:9px;background:#fdecea;color:#c0392b;display:flex;align-items:center;justify-content:center;font-size:16px;font-weight:700;font-family:'IBM Plex Mono',monospace;";
const numMed = "width:34px;height:34px;border-radius:9px;background:#fdf4e3;color:#a9760e;display:flex;align-items:center;justify-content:center;font-size:16px;font-weight:700;font-family:'IBM Plex Mono',monospace;";


export default function Result() {
  const { state, go, ensureCase, setVerdict, set } = useApp();
  const { id } = useParams();
  const contentRef = useRef(null);
  const [activeViolation, setActiveViolation] = useState(null);

  // Hooks must be at top level — before any early returns
  const ai = state.viewAnalysis || null;
  const [lawModal, setLawModal] = useState(null);
  const [vForm, setVForm] = useState({
    expertRiskLevel: ai?.expertRiskLevel || "",
    expertVerdict: ai?.expertVerdict || "",
    officerOverride: ai?.officerOverride || false,
    expertViolationCount: ai?.expertViolationCount ?? "",
  });
  const [vSaved, setVSaved] = useState(!!ai?.expertVerdict);

  useEffect(() => {
    if (id && (state.selectedId !== id || !state.viewAnalysis)) ensureCase(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  // Sync verdict form when analysis loads (e.g. deep-link)
  useEffect(() => {
    if (ai) {
      setVForm({ expertRiskLevel: ai.expertRiskLevel || "", expertVerdict: ai.expertVerdict || "", officerOverride: !!ai.officerOverride, expertViolationCount: ai.expertViolationCount ?? "" });
      setVSaved(!!ai.expertVerdict);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.selectedId]);

  // Loading skeleton
  if (state.loadingCase) {
    return (
      <div style={st("max-width:1180px;margin:0 auto;animation:fadeUp .4s ease;")}>
        <div style={st("background:#fff;border:1px solid #e2e9e5;border-radius:14px;padding:20px 22px;margin-bottom:16px;")}>
          <div style={st("height:16px;background:#eef2f0;border-radius:6px;width:30%;margin-bottom:12px;animation:pulse 1.2s ease infinite;")}></div>
          <div style={st("height:24px;background:#eef2f0;border-radius:6px;width:60%;margin-bottom:10px;animation:pulse 1.2s ease infinite;")}></div>
          <div style={st("height:14px;background:#eef2f0;border-radius:6px;width:45%;animation:pulse 1.2s ease infinite;")}></div>
        </div>
        <div style={st("background:#fff;border:1px solid #e2e9e5;border-radius:13px;padding:48px;text-align:center;color:#7d8e86;font-size:14px;")}>
          กำลังโหลดข้อมูลเคส…
        </div>
      </div>
    );
  }

  const base = state.cases.find((c) => c.id === state.selectedId) || state.cases[0] || {};

  // No-analysis state: case exists in DB but has no AI analysis yet
  if (!ai && state.selectedId && !state.loadingCase) {
    const caseId = state.selectedId;
    return (
      <div style={st("max-width:1180px;margin:0 auto;animation:fadeUp .4s ease;")}>
        <div style={st("background:#fff;border:1px solid #e2e9e5;border-radius:14px;padding:20px 22px;margin-bottom:16px;display:flex;align-items:center;gap:12px;")}>
          <span style={st("font-family:'IBM Plex Mono',monospace;font-size:12px;color:#7d8e86;background:#f1f5f3;padding:2px 9px;border-radius:6px;")}>{caseId}</span>
          {base.riskTh && <span style={st("font-size:12px;color:#7d8e86;")}>{base.riskTh}</span>}
          {base.title && <span style={st("font-size:15px;font-weight:600;color:#16241d;")}>{base.title}</span>}
        </div>
        <div style={st("background:#fff;border:1px solid #e2e9e5;border-radius:13px;padding:56px;text-align:center;")}>
          <div style={st("font-size:40px;margin-bottom:16px;")}>📋</div>
          <div style={st("font-size:16px;font-weight:600;color:#16241d;margin-bottom:8px;")}>ยังไม่มีผลวิเคราะห์ AI</div>
          <div style={st("font-size:13.5px;color:#7d8e86;line-height:1.7;max-width:420px;margin:0 auto 24px;")}>เคสนี้ยังไม่ผ่านการตรวจสอบด้วย AI กดปุ่มด้านล่างเพื่อเริ่มวิเคราะห์ใหม่</div>
          <div style={st("display:flex;gap:10px;justify-content:center;")}>
            <button onClick={() => go("upload")} style={st("background:#157347;color:#fff;border:none;border-radius:9px;padding:11px 22px;font-family:inherit;font-size:13px;font-weight:600;cursor:pointer;")}>＋ ตรวจสอบใหม่</button>
            <button onClick={() => go("cases")} style={st("background:#fff;border:1px solid #d8e2dc;border-radius:9px;padding:11px 22px;font-family:inherit;font-size:13px;font-weight:600;color:#39473f;cursor:pointer;")}>← กลับฐานข้อมูลเคส</button>
          </div>
        </div>
      </div>
    );
  }
  const caseModel = ai.model || state.cases.find((c) => c.id === state.selectedId)?.model || null;
  const totalTokens = (ai.promptTokens || 0) + (ai.completionTokens || 0);
  const costEst = estimateCost(caseModel, ai.promptTokens, ai.completionTokens);
  const handleSaveVerdict = async () => {
    await setVerdict(state.selectedId, vForm);
    setVSaved(true);
  };

  const rc = { id: state.selectedId || "AI-LIVE", risk: ai.riskLevel, riskTh: ai.riskTh, title: ai.title, source: ai.source, channel: ai.channel, score: ai.riskScore, date: "วันนี้" };
  const catVal = ai.category;
  const confidence = ai.confidence;
  const verdictTitle = ai.verdictTitle;
  const verdictSummary = ai.verdictSummary;
  const ringColor = dimColor(rc.score || 0);

  const handleExportPdf = () => {
    const prev = document.title;
    document.title = `AdGuard-${rc.id || "report"}-${new Date().toISOString().slice(0, 10)}`;
    const restore = () => { document.title = prev; window.removeEventListener("afterprint", restore); };
    window.addEventListener("afterprint", restore);
    window.print();
  };
  const scoreRing = "position:absolute;inset:0;border-radius:50%;background:conic-gradient(" + ringColor + " 0 " + (rc.score || 0) + "%, #f0e3e1 " + (rc.score || 0) + "% 100%);";

  // Defensive: a small number of legacy/older cases were saved before the AI
  // response shape was validated server-side and may be missing these
  // arrays — fall back to empty rather than crashing the whole page.
  const riskDims = (Array.isArray(ai.riskDims) ? ai.riskDims : []).map((r) => ({ name: r.name, pct: r.pct, label: r.label, color: dimColor(r.pct) }));
  const findings = Array.isArray(ai.findings) ? ai.findings : [];
  const violations = (Array.isArray(ai.violations) ? ai.violations : []).map((v, i) => ({ n: i + 1, sev: v.severity, tag: v.tag, claim: v.claim, reason: v.reason, advice: v.advice, laws: Array.isArray(v.laws) ? v.laws : [], videoTimestamp: v.videoTimestamp || "", transcriptSnippet: v.transcriptSnippet || "" }));

  const today = new Date().toLocaleDateString("th-TH", { year: "numeric", month: "long", day: "numeric" });

  return (
    <div ref={contentRef} style={st("max-width:1180px;margin:0 auto;animation:fadeUp .4s ease;")}>
      {/* PRINT-ONLY HEADER */}
      <div className="print-header" style={st("display:none;")}>
        <div style={st("display:flex;align-items:center;gap:16px;padding-bottom:14px;border-bottom:2px solid #157347;margin-bottom:18px;")}>
          <img src="/logo.png" alt="กระทรวงสาธารณสุข" style={st("width:72px;height:72px;object-fit:contain;border-radius:50%;border:2px solid #c8d8cc;background:#fff;padding:4px;flex-shrink:0;")} />
          <div style={st("flex:1;")}>
            <div style={st("font-size:15px;font-weight:700;color:#0f3026;")}>กระทรวงสาธารณสุข · Ministry of Public Health</div>
            <div style={st("font-size:13px;color:#39473f;font-weight:600;margin-top:2px;")}>รายงานผลการตรวจสอบโฆษณาผลิตภัณฑ์สุขภาพ</div>
            <div style={st("font-size:11px;color:#7d8e86;font-family:'IBM Plex Mono',monospace;margin-top:3px;")}>AdGuard False-Ad Detection System · ระบบตรวจจับโฆษณาเกินจริงด้วย AI</div>
          </div>
          <div style={st("text-align:right;font-size:11px;color:#7d8e86;font-family:'IBM Plex Mono',monospace;")}>
            <div>เลขที่เคส: {rc.id}</div>
            <div>วันที่พิมพ์: {today}</div>
            <div>ระดับความเสี่ยง: {rc.riskTh}</div>
          </div>
        </div>
      </div>
      {/* CASE HEADER */}
      <div className="result-head" style={st("background:#fff;border:1px solid #e2e9e5;border-radius:14px;padding:20px 22px;margin-bottom:16px;display:flex;align-items:center;gap:22px;")}>
        <div style={st("flex:1;min-width:0;")}>
          <div style={st("display:flex;align-items:center;gap:9px;margin-bottom:7px;")}>
            <span style={st("font-family:'IBM Plex Mono',monospace;font-size:12px;color:#7d8e86;background:#f1f5f3;padding:2px 9px;border-radius:6px;")}>{rc.id}</span>
            <span style={st(riskBadge(rc.risk))}>⚠ {rc.riskTh}</span>
            <span style={st("font-size:11px;color:#9aa8a1;")}>· วิเคราะห์เมื่อ {rc.date} 2026 น.</span>
          </div>
          <div style={st("font-size:19px;font-weight:700;color:#16241d;margin-bottom:6px;")}>{rc.title}</div>
          <div style={st("display:flex;align-items:center;gap:8px;flex-wrap:wrap;")}>
            {rc.source && isHttpUrl(rc.source) ? (
              <a href={rc.source} target="_blank" rel="noreferrer"
                style={st("font-family:'IBM Plex Mono',monospace;font-size:12px;color:#2563a8;text-decoration:none;word-break:break-all;")}
                title={rc.source}>
                🔗 {urlLabel(rc.source, 80)}
              </a>
            ) : rc.source ? (
              <span style={st("font-family:'IBM Plex Mono',monospace;font-size:12px;color:#3d6b54;")}>🔗 {rc.source}</span>
            ) : null}
            <span style={st("font-size:11px;color:#7d8e86;background:#eef4f1;border:1px solid #dce6e0;padding:2px 9px;border-radius:6px;")}>{rc.channel}</span>
            <span style={st("font-size:11px;color:#7d8e86;background:#eef4f1;border:1px solid #dce6e0;padding:2px 9px;border-radius:6px;")}>หมวด: {catVal}</span>
            {caseModel && (
              <span style={st("font-size:11px;color:#4a3b7a;background:#f0ecfa;border:1px solid #d8ceee;padding:2px 9px;border-radius:6px;font-family:'IBM Plex Mono',monospace;")} title="AI model ที่ใช้วิเคราะห์">🤖 {caseModel}</span>
            )}
          </div>
        </div>
        <div className="result-ring" style={st("position:relative;width:104px;height:104px;flex-shrink:0;")}>
          <div style={st(scoreRing)}></div>
          <div style={st("position:absolute;inset:9px;background:#fff;border-radius:50%;display:flex;flex-direction:column;align-items:center;justify-content:center;")}>
            <div style={st("font-size:30px;font-weight:700;color:#c0392b;font-family:'IBM Plex Mono',monospace;line-height:1;")}>{rc.score}</div>
            <div style={st("font-size:9px;color:#9aa8a1;font-family:'IBM Plex Mono',monospace;letter-spacing:.5px;")}>RISK SCORE</div>
          </div>
        </div>
        <div className="result-actions" style={st("display:flex;flex-direction:column;gap:8px;flex-shrink:0;")}>
          <button className="h-dark" onClick={() => go("handoff")} style={st("display:flex;align-items:center;justify-content:center;gap:7px;background:#157347;color:#fff;border:none;border-radius:9px;padding:11px 18px;font-family:inherit;font-size:13px;font-weight:600;cursor:pointer;white-space:nowrap;box-shadow:0 2px 6px rgba(21,115,71,.3);")}>➤ ส่งต่อหน่วยงาน</button>
          <div style={st("display:flex;gap:8px;")}>
            <button className="h-soft" style={st("flex:1;background:#fff;border:1px solid #d8e2dc;border-radius:9px;padding:9px 12px;font-family:inherit;font-size:12px;font-weight:600;color:#39473f;cursor:pointer;")}>💾 บันทึก</button>
            <button className="h-soft" onClick={handleExportPdf} style={st("flex:1;background:#fff;border:1px solid #d8e2dc;border-radius:9px;padding:9px 12px;font-family:inherit;font-size:12px;font-weight:600;color:#39473f;cursor:pointer;")}>⤓ PDF</button>
          </div>
        </div>
      </div>

      {/* PERFORMANCE STRIP */}
      {(ai.latencyMs || totalTokens > 0) && (
        <div style={st("display:flex;align-items:center;gap:16px;flex-wrap:wrap;background:#f7faf8;border:1px solid #e2e9e5;border-radius:10px;padding:10px 16px;margin-bottom:16px;font-family:'IBM Plex Mono',monospace;font-size:11.5px;color:#5a6b63;")}>
          <span style={st("font-size:10px;font-weight:700;color:#9aa8a1;letter-spacing:.8px;")}>AI METADATA</span>
          {ai.latencyMs && <span>⏱ {(ai.latencyMs / 1000).toFixed(1)}s</span>}
          {ai.promptTokens && <span>↑ {ai.promptTokens.toLocaleString()} tokens in</span>}
          {ai.completionTokens && <span>↓ {ai.completionTokens.toLocaleString()} tokens out</span>}
          {totalTokens > 0 && <span style={st("color:#7d8e86;")}>{totalTokens.toLocaleString()} total</span>}
          {costEst && <span style={st("color:#6b39b8;font-weight:600;")}>~{costEst}</span>}
          {ai.inputHash && <span style={st("color:#9aa8a1;")} title="input hash — เคสที่มี hash เดียวกันใช้ input เดียวกัน">#{ai.inputHash}</span>}
        </div>
      )}

      {/* VERDICT BANNER */}
      <div style={st("background:linear-gradient(100deg,#fdecea,#fdf4f2);border:1px solid #f5c6bf;border-radius:13px;padding:18px 22px;margin-bottom:16px;display:flex;align-items:flex-start;gap:15px;")}>
        <div style={st("width:40px;height:40px;border-radius:10px;background:#c0392b;display:flex;align-items:center;justify-content:center;color:#fff;font-size:20px;flex-shrink:0;")}>⚠</div>
        <div style={st("flex:1;")}>
          <div style={st("font-size:15px;font-weight:700;color:#9e2b1e;margin-bottom:4px;")}>{verdictTitle}</div>
          <div style={st("font-size:13px;color:#7a3329;line-height:1.6;")}>{verdictSummary}</div>
        </div>
        <div style={st("text-align:center;flex-shrink:0;padding-left:12px;border-left:1px solid #f0cbc4;")}>
          <div style={st("font-size:12px;color:#9aa8a1;")}>ความเชื่อมั่น AI</div>
          <div style={st("font-size:24px;font-weight:700;color:#16241d;font-family:'IBM Plex Mono',monospace;")}>{confidence}%</div>
        </div>
      </div>

      {/* MAIN GRID */}
      <div style={st("display:grid;grid-template-columns:1.45fr 1fr;gap:16px;margin-bottom:16px;")}>
        <div style={st("background:#fff;border:1px solid #e2e9e5;border-radius:13px;padding:20px;")}>
          <div style={st("font-size:13.5px;font-weight:600;color:#16241d;margin-bottom:3px;")}>เนื้อหาที่ตรวจสอบ · Analyzed content</div>
          <div style={st("font-size:11px;color:#7d8e86;font-family:'IBM Plex Mono',monospace;margin-bottom:14px;")}>Vision AI · OCR + claim extraction</div>

          {/* Screenshot with badges (URL mode + Firecrawl) */}
          {ai.screenshotUrl ? (
            <div style={st("margin-bottom:14px;")}>
              <div style={st("font-size:11px;color:#7d8e86;font-weight:600;margin-bottom:6px;display:flex;align-items:center;gap:6px;")}>
                📸 ภาพหน้าเว็บที่ตรวจสอบ
                <span style={st("font-size:10px;color:#9aa8a1;font-family:'IBM Plex Mono',monospace;")}>hover ที่หมายเลขเพื่อดูรายละเอียด</span>
              </div>
              <AnnotatedScreenshot
                screenshotUrl={ai.screenshotUrl}
                violations={violations}
                activeIdx={activeViolation}
                onHover={setActiveViolation}
              />
            </div>
          ) : ai.type === "link" ? (
            <div style={st("margin-bottom:14px;padding:10px 14px;background:#f7faf8;border:1px dashed #c8d8d0;border-radius:8px;display:flex;align-items:center;gap:8px;")}>
              <span style={st("font-size:14px;")}>📷</span>
              <span style={st("font-size:11.5px;color:#7d8e86;")}>ไม่มีภาพ screenshot — ตั้งค่า <code style={st("font-family:'IBM Plex Mono',monospace;background:#eef2f0;padding:1px 5px;border-radius:3px;")}>FIRECRAWL_API_KEY</code> บน Render เพื่อเปิดใช้งาน</span>
            </div>
          ) : null}

          {/* Annotated extracted text — always shown */}
          <div style={st("font-size:11px;color:#7d8e86;font-weight:600;margin-bottom:8px;display:flex;align-items:center;gap:10px;")}>
            ข้อความที่สกัดได้ · Extracted copy
            {violations.length > 0 && (
              <span style={st("font-size:10px;color:#7d8e86;font-family:'IBM Plex Mono',monospace;background:#f1f5f3;padding:2px 8px;border-radius:5px;")}>
                ตัวเลข = จุดผิด · hover เพื่อดู
              </span>
            )}
          </div>
          <div style={st("font-size:13.5px;line-height:2.1;color:#39473f;background:#f9fbfa;border:1px solid #eef2f0;border-radius:10px;padding:16px;")}>
            <AnnotatedText
              text={ai.extractedText}
              violations={violations}
              activeIdx={activeViolation}
              onHover={setActiveViolation}
            />
          </div>

          {/* Violation legend chips */}
          {violations.length > 0 && (
            <div style={st("display:flex;flex-wrap:wrap;gap:6px;margin-top:12px;")}>
              {violations.map((v, i) => (
                <div key={i}
                  onMouseEnter={() => setActiveViolation(i)}
                  onMouseLeave={() => setActiveViolation(null)}
                  style={{ display: "flex", alignItems: "center", gap: "5px", background: activeViolation === i ? (v.severity === "high" ? "#fdecea" : "#fdf4e3") : "#f7faf8", border: `1px solid ${SEV_BORDER[v.severity] || "#e2e9e5"}`, borderRadius: "7px", padding: "4px 9px", cursor: "pointer", transition: "background .15s", fontSize: "11px", color: "#39473f" }}>
                  <span style={{ background: SEV_COLOR[v.severity] || "#7d8e86", color: "#fff", fontWeight: 700, fontSize: "9px", width: "16px", height: "16px", borderRadius: "50%", display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>{i + 1}</span>
                  {v.tag}
                </div>
              ))}
            </div>
          )}
        </div>

        <div style={st("display:flex;flex-direction:column;gap:16px;")}>
          <div style={st("background:#fff;border:1px solid #e2e9e5;border-radius:13px;padding:20px;")}>
            <div style={st("font-size:13.5px;font-weight:600;color:#16241d;margin-bottom:14px;")}>มิติความเสี่ยง · Risk breakdown</div>
            <div style={st("display:flex;flex-direction:column;gap:13px;")}>
              {riskDims.map((r, i) => (
                <div key={i}>
                  <div style={st("display:flex;justify-content:space-between;font-size:12.5px;margin-bottom:5px;")}>
                    <span style={st("color:#39473f;")}>{r.name}</span>
                    <span style={st("color:" + r.color + ";font-weight:600;font-family:'IBM Plex Mono',monospace;")}>{r.label}</span>
                  </div>
                  <div style={st("height:7px;background:#eef2f0;border-radius:4px;overflow:hidden;")}>
                    <div style={st("width:" + r.pct + "%;height:100%;background:" + r.color + ";border-radius:4px;animation:barGrow .7s ease;")}></div>
                  </div>
                </div>
              ))}
            </div>
          </div>
          <div style={st("background:#fff;border:1px solid #e2e9e5;border-radius:13px;padding:20px;flex:1;")}>
            <div style={st("font-size:13.5px;font-weight:600;color:#16241d;margin-bottom:13px;")}>สรุปประเด็น · Key findings</div>
            <div style={st("display:flex;flex-direction:column;gap:11px;")}>
              {findings.map((f, i) => (
                <div key={i} style={st("display:flex;gap:10px;align-items:flex-start;")}>
                  <span style={st("color:#c0392b;font-size:14px;flex-shrink:0;line-height:1.5;")}>●</span>
                  <span style={st("font-size:12.5px;color:#39473f;line-height:1.55;")}>{f}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* VIOLATIONS */}
      <div style={st("background:#fff;border:1px solid #e2e9e5;border-radius:13px;overflow:hidden;")}>
        <div style={st("padding:18px 22px;border-bottom:1px solid #eef2f0;display:flex;align-items:center;gap:10px;")}>
          <span style={st("font-size:15px;font-weight:600;color:#16241d;")}>รายการความผิดที่ตรวจพบ</span>
          <span style={st("background:#fdecea;color:#c0392b;font-size:12px;font-weight:600;padding:2px 10px;border-radius:20px;")}>{violations.length} รายการ</span>
        </div>
        {violations.map((v) => (
          <div key={v.n}
            onMouseEnter={() => setActiveViolation(v.n - 1)}
            onMouseLeave={() => setActiveViolation(null)}
            style={st("padding:20px 22px;border-bottom:1px solid #f3f6f4;display:grid;grid-template-columns:34px 1fr;gap:16px;" + (activeViolation === v.n - 1 ? "background:#fffaf9;" : ""))}>
            <div style={st(v.sev === "high" ? numHigh : numMed)}>{v.n}</div>
            <div>
              <div style={st("display:flex;align-items:center;gap:10px;margin-bottom:10px;flex-wrap:wrap;")}>
                <span style={st(v.sev === "high" ? sevHigh : sevMed)}>{v.sev === "high" ? "ความผิดร้ายแรง · HIGH" : "ควรแก้ไข · MEDIUM"}</span>
                <span style={st("font-size:12px;color:#9aa8a1;")}>{v.tag}</span>
              </div>
              <div style={st("background:#fdf4f2;border-left:3px solid #d64545;border-radius:0 8px 8px 0;padding:11px 14px;margin-bottom:13px;")}>
                <div style={st("font-size:10.5px;color:#a9760e;font-weight:600;margin-bottom:3px;")}>ข้อความที่พบ</div>
                <div style={st("font-size:14px;color:#16241d;font-weight:600;font-style:italic;")}>&ldquo;{v.claim}&rdquo;</div>
              </div>
              {/* Video timestamp + transcript snippet */}
              {v.videoTimestamp && (
                <div style={st("background:#f0f7ff;border:1px solid #c5dcf5;border-radius:8px;padding:12px 14px;margin-bottom:13px;")}>
                  <div style={st("display:flex;align-items:center;gap:8px;margin-bottom:8px;")}>
                    <span style={st("font-size:13px;")}>🎬</span>
                    <span style={st("font-size:11px;color:#2c5a8a;font-weight:600;")}>พบในคลิปวิดีโอ</span>
                    <a
                      href={ai.source && /youtube|youtu\.be/i.test(ai.source)
                        ? ai.source.replace(/[?&]t=\d+/, "") + (ai.source.includes("?") ? "&" : "?") + "t=" + (() => { const [m,s] = v.videoTimestamp.split(":"); return (+m)*60+(+s||0); })()
                        : ai.source || "#"}
                      target="_blank" rel="noopener noreferrer"
                      style={st("display:inline-flex;align-items:center;gap:4px;font-size:12px;font-weight:700;color:#fff;background:#e53935;padding:3px 10px;border-radius:12px;text-decoration:none;font-family:'IBM Plex Mono',monospace;")}>
                      ▶ {v.videoTimestamp}
                    </a>
                  </div>
                  {v.transcriptSnippet && (
                    <div style={st("font-size:12.5px;color:#39473f;line-height:1.65;background:#fff;border-radius:5px;padding:8px 10px;")}>
                      {v.transcriptSnippet.split(new RegExp(`(${v.claim.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "i")).map((part, pi) =>
                        part.toLowerCase() === v.claim.toLowerCase()
                          ? <mark key={pi} style={st("background:#ffe082;color:#7d4e00;font-weight:600;border-radius:3px;padding:0 2px;")}>{part}</mark>
                          : <span key={pi}>{part}</span>
                      )}
                    </div>
                  )}
                </div>
              )}
              <div style={st("display:grid;grid-template-columns:1fr 1fr;gap:16px;")}>
                <div>
                  <div style={st("font-size:11px;color:#7d8e86;font-weight:600;margin-bottom:5px;")}>⚖ เหตุผล / ความผิด</div>
                  <div style={st("font-size:13px;color:#39473f;line-height:1.6;")}>{v.reason}</div>
                </div>
                <div>
                  <div style={st("font-size:11px;color:#7d8e86;font-weight:600;margin-bottom:5px;")}>💡 คำแนะนำ</div>
                  <div style={st("font-size:13px;color:#39473f;line-height:1.6;")}>{v.advice}</div>
                </div>
              </div>
              <div style={st("margin-top:13px;display:flex;gap:8px;flex-wrap:wrap;align-items:center;")}>
                <span style={st("font-size:11px;color:#7d8e86;font-weight:600;")}>มาตราที่เกี่ยวข้อง:</span>
                {v.laws.map((law, i) => (
                  <button key={i} onClick={() => setLawModal(law)}
                    style={st("display:inline-flex;align-items:center;gap:5px;font-size:11.5px;color:#2c5a8a;background:#e7f0fb;border:1px solid #cfe0f5;padding:4px 11px;border-radius:7px;font-family:inherit;cursor:pointer;")}>
                    § {law}
                  </button>
                ))}
              </div>
            </div>
          </div>
        ))}
      </div>

      {/* VIDEO TRANSCRIPT */}
      {ai.videoTranscript && (
        <div style={st("background:#fff;border:1px solid #e2e9e5;border-radius:13px;overflow:hidden;margin-top:16px;")}>
          <div style={st("padding:16px 22px;border-bottom:1px solid #eef2f0;display:flex;align-items:center;gap:10px;")}>
            <span style={st("font-size:15px;")}>🎬</span>
            <span style={st("font-size:14px;font-weight:600;color:#16241d;")}>คำพูดในคลิปวิดีโอ · Video Transcript</span>
            <span style={st("font-size:11px;color:#7d8e86;font-family:'IBM Plex Mono',monospace;padding:2px 8px;border:1px solid #d8e2dc;border-radius:9px;")}>
              {ai.videoTranscriptMethod === "whisper" ? "Whisper AI" : "auto-caption"}
            </span>
          </div>
          <div style={st("padding:18px 22px;")}>
            <p style={st("font-size:13px;color:#39473f;line-height:1.75;white-space:pre-wrap;margin:0;")}>{ai.videoTranscript}</p>
          </div>
        </div>
      )}

      {/* EXPERT VERDICT */}
      <div style={st("background:#fff;border:1px solid #e2e9e5;border-radius:13px;padding:20px 22px;margin-top:16px;")}>
        <div style={st("display:flex;align-items:center;gap:10px;margin-bottom:16px;")}>
          <span style={st("font-size:15px;font-weight:600;color:#16241d;")}>ผลตรวจสอบของผู้เชี่ยวชาญ</span>
          <span style={st("font-size:11px;color:#7d8e86;font-family:'IBM Plex Mono',monospace;")}>Expert Ground Truth</span>
          {vSaved && <span style={st("margin-left:auto;font-size:11px;color:#157347;background:#eaf5ee;border:1px solid #c3e6cb;padding:2px 10px;border-radius:20px;font-weight:600;")}>✓ บันทึกแล้ว</span>}
        </div>

        <div style={st("display:grid;grid-template-columns:1fr 1fr;gap:20px;margin-bottom:18px;")}>
          {/* Expert risk level */}
          <div>
            <div style={st("font-size:11px;font-weight:600;color:#7d8e86;margin-bottom:8px;")}>ระดับเสี่ยงตามผู้เชี่ยวชาญ</div>
            <div style={st("display:flex;flex-direction:column;gap:6px;")}>
              {RISK_OPTIONS.map((o) => {
                const on = vForm.expertRiskLevel === o.value;
                return (
                  <button key={o.value} onClick={() => setVForm((f) => ({ ...f, expertRiskLevel: o.value }))}
                    style={st("display:flex;align-items:center;gap:8px;padding:8px 12px;border-radius:8px;border:1.5px solid " + (on ? o.color : "#e2e9e5") + ";background:" + (on ? o.color + "14" : "#fff") + ";font-family:inherit;font-size:13px;cursor:pointer;text-align:left;")}>
                    <span style={st("width:10px;height:10px;border-radius:50%;background:" + o.color + ";flex-shrink:0;")}></span>
                    <span style={st("font-weight:" + (on ? "600" : "400") + ";color:#16241d;")}>{o.label}</span>
                    {on && <span style={st("margin-left:auto;font-size:12px;color:" + o.color + ";")}>●</span>}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Expert verdict */}
          <div>
            <div style={st("font-size:11px;font-weight:600;color:#7d8e86;margin-bottom:8px;")}>ผลสรุปเทียบ AI</div>
            <div style={st("display:flex;flex-direction:column;gap:6px;")}>
              {VERDICT_OPTIONS.map((o) => {
                const on = vForm.expertVerdict === o.value;
                return (
                  <button key={o.value} onClick={() => setVForm((f) => ({ ...f, expertVerdict: o.value }))}
                    style={st("display:flex;align-items:center;gap:8px;padding:8px 12px;border-radius:8px;border:1.5px solid " + (on ? o.color : "#e2e9e5") + ";background:" + (on ? o.color + "14" : "#fff") + ";font-family:inherit;font-size:13px;cursor:pointer;text-align:left;")}>
                    <span style={st("font-weight:" + (on ? "600" : "400") + ";color:#16241d;")}>{o.label}</span>
                    {on && <span style={st("margin-left:auto;font-size:12px;color:" + o.color + ";")}>●</span>}
                  </button>
                );
              })}
            </div>

            <div style={st("margin-top:14px;")}>
              <label style={st("display:flex;align-items:center;gap:9px;cursor:pointer;padding:10px 12px;border-radius:8px;border:1.5px solid " + (vForm.officerOverride ? "#e0a92e" : "#e2e9e5") + ";background:" + (vForm.officerOverride ? "#fdf4e3" : "#fff") + ";")}>
                <input type="checkbox" checked={vForm.officerOverride} onChange={(e) => setVForm((f) => ({ ...f, officerOverride: e.target.checked }))}
                  style={st("width:16px;height:16px;accent-color:#e0a92e;cursor:pointer;")} />
                <span style={st("font-size:13px;color:#16241d;font-family:inherit;")}>เจ้าหน้าที่แก้ไขผล (Officer Override)</span>
              </label>
            </div>

            <div style={st("margin-top:10px;")}>
              <div style={st("font-size:11px;font-weight:600;color:#7d8e86;margin-bottom:6px;")}>
                จำนวน violations ที่ถูกต้องจริง
                <span style={st("font-weight:400;margin-left:4px;")}>(AI พบ {violations.length} จุด)</span>
              </div>
              <div style={st("display:flex;align-items:center;gap:10px;")}>
                <input
                  type="number" min="0" max={violations.length + 10}
                  value={vForm.expertViolationCount}
                  onChange={(e) => setVForm((f) => ({ ...f, expertViolationCount: e.target.value }))}
                  placeholder="0"
                  className="fc"
                  style={st("width:80px;border:1.5px solid #d8e2dc;border-radius:8px;padding:8px 10px;font-family:'IBM Plex Mono',monospace;font-size:14px;color:#16241d;outline:none;text-align:center;")}
                />
                <span style={st("font-size:12px;color:#7d8e86;")}>จุดที่ expert ยืนยัน</span>
                {vForm.expertViolationCount !== "" && violations.length > 0 && (
                  <span style={st("font-size:12px;font-weight:600;color:" + (Number(vForm.expertViolationCount) === violations.length ? "#157347" : "#c0392b") + ";")}>
                    {Math.round((Number(vForm.expertViolationCount) / violations.length) * 100)}% precision
                  </span>
                )}
              </div>
            </div>
          </div>
        </div>

        <div style={st("display:flex;align-items:center;gap:10px;padding-top:16px;border-top:1px solid #eef2f0;")}>
          <div style={st("flex:1;font-size:12px;color:#9aa8a1;")}>
            AI ให้: <strong style={st("color:#16241d;")}>{rc.riskTh}</strong>
            {vForm.expertRiskLevel && vForm.expertRiskLevel !== ai.riskLevel && (
              <span style={st("color:#c0392b;")}> → ผู้เชี่ยวชาญให้: <strong>{RISK_OPTIONS.find((o) => o.value === vForm.expertRiskLevel)?.label}</strong></span>
            )}
          </div>
          <button onClick={handleSaveVerdict}
            disabled={!vForm.expertRiskLevel || !vForm.expertVerdict}
            className={(!vForm.expertRiskLevel || !vForm.expertVerdict) ? "" : "h-dark"}
            style={st("background:" + (!vForm.expertRiskLevel || !vForm.expertVerdict ? "#c8d8cc" : "#157347") + ";color:#fff;border:none;border-radius:9px;padding:10px 22px;font-family:inherit;font-size:13.5px;font-weight:600;cursor:" + (!vForm.expertRiskLevel || !vForm.expertVerdict ? "not-allowed" : "pointer") + ";")}>
            บันทึกผลผู้เชี่ยวชาญ
          </button>
        </div>
      </div>

      {lawModal && (() => {
        const match = findLawContext(state.contextItems, lawModal);
        const tp = match ? (ctxTypes[match.type] || ctxTypes.law) : null;
        return (
          <div onClick={() => setLawModal(null)} style={st("position:fixed;inset:0;background:rgba(10,30,22,.55);backdrop-filter:blur(3px);display:flex;align-items:center;justify-content:center;z-index:70;padding:24px;")}>
            <div onClick={(e) => e.stopPropagation()} style={st("background:#fff;border-radius:16px;width:600px;max-width:100%;max-height:86vh;display:flex;flex-direction:column;box-shadow:0 24px 60px rgba(0,0,0,.3);animation:fadeUp .3s ease;")}>
              <div style={st("padding:20px 24px;border-bottom:1px solid #eef2f0;display:flex;align-items:flex-start;gap:12px;")}>
                <div style={st("width:38px;height:38px;border-radius:10px;flex-shrink:0;display:flex;align-items:center;justify-content:center;font-size:18px;background:" + (tp ? tp.bg : "#fdecea") + ";color:" + (tp ? tp.color : "#c0392b") + ";")}>{tp ? tp.icon : "?"}</div>
                <div style={st("flex:1;min-width:0;")}>
                  <div style={st("font-size:11px;color:#9aa8a1;font-weight:600;margin-bottom:3px;")}>มาตราที่เกี่ยวข้อง</div>
                  <div style={st("font-size:14.5px;font-weight:700;color:#16241d;line-height:1.4;")}>{lawModal}</div>
                </div>
                <button onClick={() => setLawModal(null)} style={st("background:none;border:none;font-size:22px;color:#9aa8a1;cursor:pointer;line-height:1;")}>×</button>
              </div>
              <div style={st("padding:20px 24px;overflow-y:auto;")}>
                {match ? (
                  <>
                    <div style={st("font-size:13.5px;font-weight:600;color:#16241d;margin-bottom:8px;")}>{match.title}</div>
                    <div style={st("white-space:pre-wrap;font-size:13px;line-height:1.75;color:#39473f;")}>{match.body}</div>
                    <div style={st("font-size:11px;color:#9aa8a1;font-family:'IBM Plex Mono',monospace;margin-top:14px;")}>{match.meta}</div>
                  </>
                ) : (
                  <>
                    <div style={st("font-size:13px;color:#7d8e86;line-height:1.7;margin-bottom:16px;")}>ยังไม่พบเอกสารฉบับนี้ในฐานความรู้ AI — เพิ่มเข้าระบบเพื่อให้ AI และเจ้าหน้าที่อ้างอิงได้ในครั้งถัดไป</div>
                    <button
                      onClick={() => { setLawModal(null); set({ draftType: "law", draftTitle: lawPrefix(lawModal) || lawModal, draftBody: lawModal, draftFile: null, draftFileError: "", showAddContext: true }); }}
                      style={st("background:#157347;color:#fff;border:none;border-radius:9px;padding:11px 20px;font-family:inherit;font-size:13px;font-weight:600;cursor:pointer;")}>
                      + เพิ่มบริบทนี้
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
