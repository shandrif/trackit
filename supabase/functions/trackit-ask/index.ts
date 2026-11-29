import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

// ---------- Google Gemini ----------
function geminiKey(): string | null {
  const env = Deno.env.toObject();
  for (const n of ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GEMINI_API_KEY", "GEMINI_KEY"]) {
    const v = (env[n] || "").trim(); if (v) return v;
  }
  for (const [k, v] of Object.entries(env)) if (/gemini|google.?ai/i.test(k) && (v || "").trim()) return v.trim();
  for (const v of Object.values(env)) if ((v || "").trim().startsWith("AIza")) return v.trim();
  return null;
}
let gemModels: string[] | null = null;
let gemAt = 0;
async function geminiModels(key: string): Promise<string[]> {
  if (gemModels && Date.now() - gemAt < 3600_000) return gemModels;
  gemAt = Date.now();
  const fallback = ["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.0-flash"];
  try {
    const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200", { headers: { "x-goog-api-key": key }, signal: AbortSignal.timeout(10000) });
    const j = await r.json();
    const ids: string[] = (j.models || [])
      .filter((m: any) => (m.supportedGenerationMethods || []).includes("generateContent"))
      .map((m: any) => String(m.name).replace(/^models\//, ""))
      .filter((id: string) => /^gemini-[\d.]+-flash/.test(id) && !/image|tts|audio|live|thinking|exp|embed|native/i.test(id));
    const ver = (id: string) => parseFloat((id.match(/gemini-([\d.]+)/) || [])[1] || "0");
    const score = (id: string) => ver(id) * 10 - (/lite/.test(id) ? 3 : 0) - (/preview/.test(id) ? 1 : 0) - (/-\d{3,}$|-\d{2}-\d{4}$/.test(id) ? 0.5 : 0);
    ids.sort((x, y) => score(y) - score(x));
    gemModels = ids.length ? ids.slice(0, 5) : fallback;
  } catch { gemModels = fallback; }
  return gemModels;
}
// Edge functions are stopped at ~150 s wall clock, which the caller sees as a raw 5xx. Stop trying Gemini
// well before that and send the normal "busy" answer instead. Measured from the start of the request.
const BUDGET_MS = 110_000;
const MIN_TRY_MS = 5_000; // don't start a Gemini call with less time than this left
const busyUntil = new Map<string, number>(); // models that said "high demand" are skipped for a few minutes
const noThinkCfg = new Set<string>();         // models that don't accept the "think briefly" setting
async function askGemini(key: string, model: string, system: string, turns: { role: string; content: string }[], deadline: number): Promise<{ answer?: string; status: number; body?: string }> {
  const call = (thinking: boolean) => fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: turns.map((t) => ({ role: t.role === "assistant" ? "model" : "user", parts: [{ text: t.content }] })),
      generationConfig: { temperature: 0.2, maxOutputTokens: 4096, ...(thinking ? { thinkingConfig: /gemini-2\./.test(model) ? { thinkingBudget: 0 } : { thinkingLevel: "low" } } : {}) },
    }),
    signal: AbortSignal.timeout(Math.max(1000, Math.min(15000, deadline - Date.now()))), // 15 s, or less near the deadline
  });
  let r = await call(!noThinkCfg.has(model));
  if (r.status === 400 && !noThinkCfg.has(model)) {
    const b = await r.text();
    if (/think/i.test(b)) { noThinkCfg.add(model); if (deadline - Date.now() < MIN_TRY_MS) return { status: 0, body: "out of time" }; r = await call(false); }
    else return { status: 400, body: b.slice(0, 300) };
  }
  if (r.status === 503 || r.status === 429) busyUntil.set(model, Date.now() + 5 * 60_000);
  if (!r.ok) return { status: r.status, body: (await r.text()).slice(0, 300) };
  const j = await r.json().catch(() => ({}));
  const parts = j.candidates?.[0]?.content?.parts || [];
  const answer = parts.filter((p: any) => !p.thought && p.text).map((p: any) => p.text).join("").trim();
  return answer ? { answer, status: 200 } : { status: 200, body: "empty answer (" + (j.candidates?.[0]?.finishReason || "no reason") + ")" };
}

// ---------- store → area manager / ROM / city / region (same matching as the app) ----------
const SYN = [[/\bMEDINA\b|\bMADINA\b/g, "MADINAH"], [/\bJED\b/g, "JEDDAH"], [/\bRIY\b/g, "RIYADH"], [/\bJ ?WALK\b/g, "JWALK"], [/\bJ ?VIEW\b/g, "JVIEW"],
  [/\bAZIZIYAH\b/g, "AZIZIYA"], [/\bMUSHAIT\b/g, ""], [/\bHIJRAH\b|\bHIGRAH\b/g, "HIJRA"], [/\bWALY\b/g, "WALI"], [/\bAHD\b/g, "AHAD"],
  [/\bBOULEVARD\b/g, "BLVD"], [/\bJ ?VISION\b/g, "JEDDAH VISION"], [/\bSEVEN\b/g, "7"]];
// spelling-tolerant word key: keep the first letter, drop vowels, a final H and doubled letters ("SOUDAH" = "SOUDA", "SHOWQIA" = "SHAWQIYAH")
const wkey = (w: string) => /^\d+$/.test(w) ? w : (w[0] + w.slice(1).replace(/[AEIOUY]/g, "")).replace(/H$/, "").replace(/(.)\1+/g, "$1");
const STOP = new Set(["AL", "HM", "BR", "BRANCH", "STORE", "THE", "S"]);
function normStore(s: unknown): string[] {
  let t = String(s || "").toUpperCase().replace(/&/g, " AND ").replace(/[^A-Z0-9]+/g, " ");
  for (const [re, to] of SYN) t = t.replace(re as RegExp, to as string);
  return t.split(" ").filter(w => w && !STOP.has(w)).map(wkey);
}
function matchStore(store: string, MAP: Record<string, any>, ALIAS: Record<string, string>): any {
  const key = String(store || "").trim().toUpperCase(); if (!key) return null;
  if (ALIAS[key] && MAP[ALIAS[key]]) return { ...MAP[ALIAS[key]], how: "linked" };
  const code = (key.match(/\bB0*(\d{1,3})\b/) || [])[1];
  if (code) { const hit = Object.values(MAP).find((m: any) => m.code.replace(/^B0*/, "B") === "B" + code); if (hit) return { ...hit, how: "auto" }; }
  const st = normStore(key), sset = new Set(st); if (!st.length) return null;
  const num = st.filter(w => /^\d+$/.test(w)).join(" ");
  let best: any = null, bestScore = 0, tie = false;
  for (const m of Object.values(MAP) as any[]) {
    const bt = normStore(m.branch); if (num !== bt.filter(w => /^\d+$/.test(w)).join(" ")) continue;   // "AL AHSA" is not "AL AHSA 2"
    const inter = bt.filter(w => sset.has(w)).length; if (!inter) continue;
    // full overlap scores highest; a shorter store name inside a longer branch name ("ATYAF MALL" → "ATYAF MALL KHOBAR") is fine,
    // but a store name with extra words is NOT matched to a shorter branch ("TAIF AL JAWAHRA" ≠ "AL TAIF")
    const jac = inter / new Set([...st, ...bt]).size, storeInside = st.every(w => bt.includes(w));
    const score = jac >= 0.6 ? jac + (storeInside ? 0.3 : 0) : storeInside && jac >= 0.5 ? jac + 0.3 : 0;
    if (!score) continue;
    if (score > bestScore + 1e-9) { best = m; bestScore = score; tie = false; } else if (Math.abs(score - bestScore) < 1e-9) tie = true;
  }
  return best && !tie && bestScore >= 0.6 ? { ...best, how: "auto" } : null;
}

const DAY = 86400000;
const DUE = 45;
function status(exp: string, today: number) {
  const d = Math.round((Date.parse(exp) - today) / DAY);
  return d < 0 ? `EXPIRED ${-d} days ago` : d <= DUE ? `due in ${d} days` : `ok (${d} days)`;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const deadline = Date.now() + BUDGET_MS;
  try {
    const gkey = geminiKey();
    if (!gkey) return json({ error: "The AI key hasn't been added yet. Ask the admin to add GEMINI_API_KEY in Supabase." }, 503);
    const auth = req.headers.get("Authorization") || "";
    const service = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
    const testToken = req.headers.get("x-trackit-token") || "";
    let isTest = false;
    let scope = { kind: "all", value: "" };
    if (testToken) {
      const { data: st } = await service.from("trackit_settings").select("cron_token").eq("id", 1).single();
      if (!st || st.cron_token !== testToken) return json({ error: "Not allowed" }, 401);
      isTest = true;
    } else {
      const { data: u } = await service.auth.getUser(auth.replace("Bearer ", ""));
      if (!u?.user) return json({ error: "Not signed in" }, 401);
      const { data: me } = await service.from("trackit_profiles").select("id,role,scope_kind,scope_value").eq("id", u.user.id).maybeSingle();
      if (!me) return json({ error: "Your login hasn't been added to Trackit yet." }, 403);
      if (me.role !== "admin") return json({ error: "The AI Assistant is only for admins." }, 403);
    }
    const { question, history } = await req.json();
    if (!question || String(question).length > 600) return json({ error: "Please ask a shorter question." }, 400);

    const rows: any[] = [];
    for (let from = 0; ; from += 1000) {
      // Only names, stores, dates and remarks — never Iqama or mobile numbers
      const { data, error } = await service.from("trackit_staff")
        .select("name,store,nationality,expiry,expiry_note,remarks,card_status,unit_kind,unit,verified_at,job_role")
        .is("left_at", null).order("expiry", { nullsFirst: true }).order("id").range(from, from + 999);
      if (error) return json({ error: error.message }, 400);
      rows.push(...(data || []));
      if (!data || data.length < 1000) break;
    }
    const MAP: Record<string, any> = {}, ALIAS: Record<string, string> = {};
    const [{ data: mp }, { data: al }] = await Promise.all([service.from("trackit_store_map").select("code,branch,area_manager,rom,city,region"), service.from("trackit_store_alias").select("store,code")]);
    for (const m of mp || []) MAP[m.code] = m;
    // each login only hears about its own store, department or area
    const visible = (r: any) => scope.kind === "all" || (scope.kind === "store" && r.unit_kind === "store" && r.unit === scope.value)
      || (scope.kind === "dept" && r.unit_kind === "dept" && r.unit === scope.value) || (scope.kind === "am" && r.unit_kind === "store" && MAP[r.unit]?.area_manager === scope.value);
    const mine = rows.filter(visible);
    const place = (r: any) => r.unit_kind === "unassigned" ? "Unassigned" : (r.store || r.unit || "Unassigned");
    for (const x of al || []) ALIAS[x.store] = x.code;
    const mcache = new Map<string, any>();
    const mapOf = (s: string) => { if (!mcache.has(s)) mcache.set(s, Object.keys(MAP).length ? matchStore(s, MAP, ALIAS) : null); return mcache.get(s); };
    const mapRow = (r: any) => r.unit_kind === "store" ? (MAP[r.unit] || null) : r.unit_kind ? null : mapOf(r.store || "");
    const geo = (r: any, k: string) => { const m = mapRow(r); return m ? m[k] : r.unit_kind === "dept" ? `${r.unit} (department)` : "Unassigned"; };
    const now = new Date(); const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const todayStr = new Date(today).toISOString().slice(0, 10);
    type G = { total: number; unverified: number; expired: number; due: number; missing: number };
    const add = (m: Record<string, G>, k: string) => (m[k] ??= { total: 0, unverified: 0, expired: 0, due: 0, missing: 0 });
    let expired = 0, due = 0, ok = 0, missing = 0, unverified = 0;
    const byStore: Record<string, G> = {}, byAM: Record<string, G> = {}, byROM: Record<string, G> = {}, byCity: Record<string, G> = {}, byRegion: Record<string, G> = {};
    const urgent: string[] = [];
    const cardCount: Record<string, number> = {};
    for (const r of mine) {
      const gs = [add(byStore, place(r)), add(byAM, geo(r, "area_manager")), add(byROM, geo(r, "rom")), add(byCity, geo(r, "city")), add(byRegion, geo(r, "region"))];
      let st: string;
      // only dates confirmed on the Balady website count
      if (!r.verified_at) { unverified++; st = "unverified"; }
      else if (!r.expiry) { missing++; st = "missing"; } else { const d = Math.round((Date.parse(r.expiry) - today) / DAY); st = d < 0 ? "expired" : d <= DUE ? "due" : "ok"; }
      if (st === "expired") expired++; else if (st === "due") due++; else if (st === "ok") ok++;
      for (const g of gs) { g.total++; if (st !== "ok") (g as any)[st]++; }
      if (r.card_status) cardCount[r.card_status] = (cardCount[r.card_status] || 0) + 1;
      if (st !== "unverified" && (st !== "ok" || r.card_status) && urgent.length < 400) {
        urgent.push(`${r.name} | ${place(r)} | ${r.expiry ? `expiry ${r.expiry}, ${status(r.expiry, today)}` : `NO DATE (file said: ${r.expiry_note || "blank"})`}${r.card_status ? " | card status: " + String(r.card_status).slice(0, 80) : ""}${r.remarks ? " | AM remark: " + String(r.remarks).slice(0, 80) : ""}`);
      }
    }
    const fmt = (m: Record<string, G>, n: number) => Object.entries(m).sort((a, b) => (b[1].expired + b[1].due + b[1].missing) - (a[1].expired + a[1].due + a[1].missing)).slice(0, n)
      .map(([k, v]) => { return `${k}: ${v.total} staff, ${v.total - v.unverified} verified on Balady, ${v.expired} expired, ${v.due} due in ${DUE} days, ${v.missing} no date`; }).join("\n");
    const seen = new Set<string>(); const storeInfo = mine.filter((r) => r.unit_kind === "store" && MAP[r.unit] && !seen.has(r.unit) && seen.add(r.unit)).map((r) => { const m = MAP[r.unit]; return `${m.branch} (${m.code}) → area manager ${m.area_manager}, ROM ${m.rom}, ${m.city}, ${m.region}`; }).join("\n");
    const who = scope.kind === "all" ? "the whole company" : scope.kind === "store" ? `store ${MAP[scope.value]?.branch || scope.value} only` : scope.kind === "dept" ? `the ${scope.value} department only` : `area manager ${scope.value}'s stores only`;
    const context = `Today is ${todayStr}. This user sees ${who}. Staff records: ${mine.length}. Verified on the Balady website: ${mine.length - unverified}. Not verified yet: ${unverified} (their dates are unconfirmed, so they are NOT counted as expired or due). Among verified staff — Expired: ${expired}. Due within ${DUE} days: ${due}. No date on Balady: ${missing}. OK: ${ok}.

Card status counts (where people are in the renewal process): ${Object.entries(cardCount).map(([k, n]) => `${k}: ${n}`).join("; ") || "none recorded"}.

By region:\n${fmt(byRegion, 30)}\n\nBy city:\n${fmt(byCity, 60)}\n\nBy ROM (regional manager):\n${fmt(byROM, 30)}\n\nBy area manager:\n${fmt(byAM, 60)}\n\nBy store:\n${fmt(byStore, 150)}\n\nWhich area manager, ROM, city and region each store belongs to:\n${storeInfo || "none"}\n\nVerified staff who are expired, due within ${DUE} days, with no date, or with a card status (most overdue first):\n${urgent.join("\n") || "none"}`;

    const messages = [
      { role: "system", content: "You are Trackit's assistant for Half Million Coffee. You help the team keep staff Baladiya (municipality) health cards renewed. Answer ONLY from the data provided. Be brief and practical. Use plain sentences or short '-' lists. Do not use markdown bold, tables or headings. Status rules: only staff verified on the Balady website count; expiry date before today = expired; within 45 days = due soon; verified with no date = not on Balady; otherwise OK. People not verified yet need their store to check them on the Balady website (Verify page in Trackit). If the data does not answer the question, say so. Reply in the same language the user writes in (English or Arabic or Hindi)." },
      { role: "system", content: "DATA:\n" + context },
      ...((Array.isArray(history) ? history : []).slice(-6).map((m: any) => ({ role: m.role === "assistant" ? "assistant" : "user", content: String(m.content).slice(0, 1500) }))),
      { role: "user", content: String(question) },
    ];

    const fails: string[] = [];
    const t0 = Date.now();
    const turns = messages.filter((m) => m.role !== "system") as { role: string; content: string }[];
    while (turns.length > 1 && turns[0].role === "assistant") turns.shift(); // Gemini wants the chat to start with the user
    const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
    const all = await geminiModels(gkey);
    const ready = all.filter((m) => (busyUntil.get(m) || 0) < Date.now());
    const order = ready.length ? ready : all;
    let quota = false;
    const hung = new Set<string>();
    const left = () => deadline - Date.now();
    tries: for (let round = 0; round < 2; round++) {
      if (round === 1) {
        if (left() < 2000 + MIN_TRY_MS) break;
        await new Promise((r) => setTimeout(r, 2000)); // everything busy: wait a moment, try once more
      }
      for (const model of order) {
        if (round === 1 && hung.has(model)) continue;
        if (left() < MIN_TRY_MS) { fails.push("stopped: out of time"); break tries; } // answer "busy" before the platform cuts us off
        let res: { answer?: string; status: number; body?: string };
        try { res = await askGemini(gkey, model, system, turns, deadline); } catch (err) {
          res = { status: 0, body: String(err) };
          if (left() > 0) { busyUntil.set(model, Date.now() + 10 * 60_000); hung.add(model); } // a model that hangs is skipped for 10 minutes (not when we cut it short)
        }
        if (res.answer) return json({ answer: res.answer, ...(isTest ? { model, ms: Date.now() - t0, models: order } : {}) });
        fails.push(`${model}: ${res.status} ${res.body || ""}`.slice(0, 200));
        console.log("gemini fail", model, res.status, res.body);
        if ((res.status === 400 || res.status === 401 || res.status === 403) && /api.?key|permission|unauthenticated|forbidden/i.test(res.body || ""))
          return json({ error: "Google rejected the Gemini key. Ask the admin to check GEMINI_API_KEY in Supabase.", ...(isTest ? { fails } : {}) }, 502);
        if (res.status === 429 && /quota|per day|daily|limit/i.test(res.body || "")) quota = true;
      }
    }
    if (quota) return json({ error: "Today's free Gemini limit has been reached. It resets tomorrow.", ...(isTest ? { fails } : {}) }, 503);
    return json({ error: "The AI is busy right now. Please try again in a minute.", ...(isTest ? { fails } : {}) }, 503);
  } catch (e) {
    return json({ error: String((e as any)?.message || e) }, 500);
  }
});
