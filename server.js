/**
 * Render Presence + Admin Panel (single-file)
 * - Receives heartbeats from Roblox servers (your game)
 * - Shows live servers + players + totals on a web UI
 * - Admin can queue KICK / TELEPORT commands for a given userId (server executes)
 *
 * Deploy on Render as a Web Service:
 *   Build Command: npm install
 *   Start Command: node server.js
 *
 * ENV:
 *   ADMIN_TOKEN = (required) admin secret token for dashboard + admin APIs
 *   INGEST_TOKEN = (required) secret token Roblox servers use to post heartbeats/poll commands
 *   PORT = Render sets automatically (fallback 3000)
 */

const express = require("express");
const crypto = require("crypto");

const app = express();
app.use(express.json({ limit: "1mb" }));

const PORT = process.env.PORT || 3000;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "";
const INGEST_TOKEN = process.env.INGEST_TOKEN || "";

if (!ADMIN_TOKEN || !INGEST_TOKEN) {
  console.error("Missing ENV. Set ADMIN_TOKEN and INGEST_TOKEN.");
  // Still start so Render shows logs, but endpoints will reject requests.
}

/** =========================
 * In-memory storage (simple)
 * =========================
 * For production: swap to Redis/Postgres.
 * Here we keep it in RAM so it's 1-file and painless.
 */

// jobId => { placeId, jobId, updatedAt, serverId, players: Map(userId -> {userId,name,joinedAt,lastSeen}) }
const servers = new Map();

// userId => command queue array
// command: { id, type: "kick"|"teleport", reason?, placeId?, jobId?, createdAt }
const commandQueue = new Map();

// counters
let totalHeartbeats = 0;

// TTLs
const SERVER_TTL_MS = 60_000; // if no heartbeat for 60s, server disappears
const PLAYER_TTL_MS = 45_000; // if player not seen for 45s, removed
const COMMAND_TTL_MS = 5 * 60_000; // commands expire after 5 minutes

function now() {
  return Date.now();
}

function safeStr(x, max = 64) {
  if (typeof x !== "string") x = String(x ?? "");
  x = x.trim();
  if (x.length > max) x = x.slice(0, max);
  return x;
}

function requireToken(headerName, expected) {
  return (req, res, next) => {
    const got = req.headers[headerName] || "";
    if (!expected || got !== expected) {
      return res.status(401).json({ ok: false, error: "unauthorized" });
    }
    next();
  };
}

// cleanup loop
setInterval(() => {
  const t = now();

  // cleanup servers + players
  for (const [jobId, s] of servers) {
    if (t - s.updatedAt > SERVER_TTL_MS) {
      servers.delete(jobId);
      continue;
    }
    for (const [uid, p] of s.players) {
      if (t - p.lastSeen > PLAYER_TTL_MS) s.players.delete(uid);
    }
  }

  // cleanup commands
  for (const [uid, q] of commandQueue) {
    const kept = q.filter((c) => t - c.createdAt <= COMMAND_TTL_MS);
    if (kept.length) commandQueue.set(uid, kept);
    else commandQueue.delete(uid);
  }
}, 5000);

/** =========================
 * Roblox -> API (ingest)
 * =========================
 * Roblox servers post heartbeats with player list
 */

app.post("/api/v1/heartbeat", requireToken("x-ingest-token", INGEST_TOKEN), (req, res) => {
  totalHeartbeats++;

  const placeId = Number(req.body.placeId);
  const jobId = safeStr(req.body.jobId, 128);
  const serverId = safeStr(req.body.serverId || "", 128) || jobId; // optional stable id
  const players = Array.isArray(req.body.players) ? req.body.players : [];

  if (!placeId || !jobId) {
    return res.status(400).json({ ok: false, error: "missing placeId/jobId" });
  }

  let s = servers.get(jobId);
  if (!s) {
    s = {
      placeId,
      jobId,
      serverId,
      createdAt: now(),
      updatedAt: now(),
      players: new Map(),
    };
    servers.set(jobId, s);
  } else {
    s.placeId = placeId;
    s.serverId = serverId;
    s.updatedAt = now();
  }

  const t = now();
  for (const pl of players) {
    const userId = Number(pl.userId);
    const name = safeStr(pl.name, 32);

    if (!userId || !name) continue;

    const existing = s.players.get(userId);
    if (!existing) {
      s.players.set(userId, {
        userId,
        name,
        joinedAt: t,
        lastSeen: t,
      });
    } else {
      existing.name = name;
      existing.lastSeen = t;
    }
  }

  return res.json({ ok: true });
});

/**
 * Roblox server polls commands for players currently in that server.
 * Body: { jobId, playerUserIds: [..] }
 * Returns: { ok:true, commandsByUserId: { "123":[...], "456":[...] } }
 */
app.post("/api/v1/poll-commands", requireToken("x-ingest-token", INGEST_TOKEN), (req, res) => {
  const jobId = safeStr(req.body.jobId, 128);
  const playerUserIds = Array.isArray(req.body.playerUserIds) ? req.body.playerUserIds : [];
  if (!jobId) return res.status(400).json({ ok: false, error: "missing jobId" });

  const s = servers.get(jobId);
  if (!s) return res.json({ ok: true, commandsByUserId: {} });

  const out = {};
  for (const uidRaw of playerUserIds) {
    const uid = Number(uidRaw);
    if (!uid) continue;
    const q = commandQueue.get(uid);
    if (!q || !q.length) continue;

    // deliver & clear (at-most-once)
    out[String(uid)] = q;
    commandQueue.delete(uid);
  }

  return res.json({ ok: true, commandsByUserId: out });
});

/** =========================
 * Admin APIs (queue actions)
 * ========================= */

function newCmdId() {
  return crypto.randomBytes(8).toString("hex");
}

// Queue kick
app.post("/admin/api/v1/kick", requireToken("x-admin-token", ADMIN_TOKEN), (req, res) => {
  const userId = Number(req.body.userId);
  const reason = safeStr(req.body.reason || "Removed by admin", 120);

  if (!userId) return res.status(400).json({ ok: false, error: "missing userId" });

  const cmd = { id: newCmdId(), type: "kick", reason, createdAt: now() };
  const q = commandQueue.get(userId) || [];
  q.push(cmd);
  commandQueue.set(userId, q);

  return res.json({ ok: true, cmd });
});

// Queue teleport to a specific server instance (jobId)
app.post("/admin/api/v1/teleport", requireToken("x-admin-token", ADMIN_TOKEN), (req, res) => {
  const userId = Number(req.body.userId);
  const placeId = Number(req.body.placeId);
  const jobId = safeStr(req.body.jobId, 128);

  if (!userId || !placeId || !jobId) {
    return res.status(400).json({ ok: false, error: "missing userId/placeId/jobId" });
  }

  const cmd = { id: newCmdId(), type: "teleport", placeId, jobId, createdAt: now() };
  const q = commandQueue.get(userId) || [];
  q.push(cmd);
  commandQueue.set(userId, q);

  return res.json({ ok: true, cmd });
});

/** =========================
 * Public read API (dashboard uses)
 * ========================= */

app.get("/api/v1/state", (req, res) => {
  // public read-only: shows servers + totals (no secrets)
  // If you want private only, just protect this with ADMIN_TOKEN.
  const list = [];
  let totalPlayers = 0;

  for (const s of servers.values()) {
    const players = [...s.players.values()].map((p) => ({
      userId: p.userId,
      name: p.name,
      lastSeen: p.lastSeen,
      joinedAt: p.joinedAt,
    }));
    totalPlayers += players.length;

    list.push({
      placeId: s.placeId,
      jobId: s.jobId,
      serverId: s.serverId,
      updatedAt: s.updatedAt,
      createdAt: s.createdAt,
      playerCount: players.length,
      players,
    });
  }

  // newest first
  list.sort((a, b) => b.updatedAt - a.updatedAt);

  res.json({
    ok: true,
    totals: {
      servers: list.length,
      players: totalPlayers,
      heartbeats: totalHeartbeats,
    },
    servers: list,
  });
});

/** =========================
 * Admin Dashboard (UI)
 * ========================= */

app.get("/", (req, res) => {
  // Admin token is kept in localStorage by the browser.
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.end(`<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Roblox Presence Panel</title>
  <style>
    :root{
      --bg:#0b0f14; --card:#101826; --muted:#8aa0b6; --text:#e6f0ff;
      --line:#1c2a3d; --accent:#58a6ff; --bad:#ff5a67; --ok:#3ddc97;
    }
    body{margin:0;background:var(--bg);color:var(--text);font:14px system-ui,-apple-system,Segoe UI,Roboto}
    header{position:sticky;top:0;background:rgba(11,15,20,.92);backdrop-filter: blur(8px); border-bottom:1px solid var(--line); z-index:10}
    .wrap{max-width:1200px;margin:0 auto;padding:14px 16px}
    h1{font-size:16px;margin:0;letter-spacing:.2px}
    .grid{display:grid;grid-template-columns: 360px 1fr; gap:12px; align-items:start}
    .card{background:var(--card); border:1px solid var(--line); border-radius:14px; overflow:hidden}
    .card h2{font-size:13px;margin:0;padding:12px 12px;border-bottom:1px solid var(--line); color:#cfe3ff}
    .card .body{padding:12px}
    .row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
    input,button,select,textarea{
      background:#0d1623; border:1px solid var(--line); color:var(--text);
      border-radius:10px; padding:10px 10px; outline:none;
    }
    input,textarea{width:100%}
    button{cursor:pointer}
    button.primary{border-color:rgba(88,166,255,.6)}
    button.danger{border-color:rgba(255,90,103,.6); color:#ffd6da}
    .pill{display:inline-flex;gap:6px;align-items:center;padding:6px 10px;border:1px solid var(--line);border-radius:999px;color:var(--muted)}
    .kpi{display:flex;gap:8px;flex-wrap:wrap}
    .kpi .pill strong{color:var(--text)}
    table{width:100%;border-collapse:collapse}
    th,td{padding:10px 10px;border-bottom:1px solid var(--line);text-align:left; vertical-align:top}
    th{font-size:12px;color:var(--muted);font-weight:600}
    tr:hover td{background:rgba(88,166,255,.05)}
    .muted{color:var(--muted)}
    .tiny{font-size:12px}
    .right{margin-left:auto}
    .split{display:grid;grid-template-columns:1fr 1fr; gap:10px}
    .mono{font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace}
    .okdot{width:8px;height:8px;border-radius:50%;background:var(--ok);display:inline-block}
    .baddot{width:8px;height:8px;border-radius:50%;background:var(--bad);display:inline-block}
    .footer{padding:10px 12px;color:var(--muted)}
  </style>
</head>
<body>
<header>
  <div class="wrap row">
    <h1>Presence Panel (because humans love dashboards)</h1>
    <span class="right pill"><span id="statusDot" class="baddot"></span><span id="statusText">disconnected</span></span>
  </div>
</header>

<div class="wrap grid">
  <div class="card">
    <h2>Admin</h2>
    <div class="body">
      <div class="row">
        <div style="flex:1">
          <div class="tiny muted">ADMIN_TOKEN (stored locally)</div>
          <input id="adminToken" type="password" placeholder="paste ADMIN_TOKEN here" />
        </div>
        <button class="primary" id="saveToken">Save</button>
      </div>

      <div style="height:10px"></div>

      <div class="split">
        <div>
          <div class="tiny muted">Find player by name contains</div>
          <input id="findName" placeholder="e.g. PMT" />
        </div>
        <div>
          <div class="tiny muted">Find player by UserId</div>
          <input id="findUid" placeholder="e.g. 123456789" />
        </div>
      </div>

      <div style="height:10px"></div>

      <div class="tiny muted">Selected UserId</div>
      <input id="selectedUid" class="mono" placeholder="click a player from the table" />

      <div style="height:10px"></div>

      <div class="tiny muted">Kick reason</div>
      <input id="kickReason" placeholder="e.g. Unsupported Game" value="Unsupported Game" />

      <div style="height:10px"></div>

      <div class="row">
        <button class="danger" id="btnKick">Kick</button>
        <button class="primary" id="btnTeleport">Teleport to Selected Server</button>
      </div>

      <div style="height:10px"></div>

      <div class="tiny muted">Teleport target (from selected server row)</div>
      <input id="tpPlace" class="mono" placeholder="placeId" />
      <input id="tpJob" class="mono" placeholder="jobId" style="margin-top:8px" />

      <div style="height:12px"></div>
      <div class="tiny muted" id="actionLog"></div>
    </div>
    <div class="footer tiny">Tip: this panel queues actions. Server executes them (no client-side nonsense).</div>
  </div>

  <div class="card">
    <h2>Live State</h2>
    <div class="body">
      <div class="kpi" id="kpi"></div>
      <div style="height:10px"></div>
      <div class="tiny muted">Servers + Players</div>
      <div style="height:8px"></div>
      <table id="tbl">
        <thead>
          <tr>
            <th>Server</th>
            <th>Players</th>
            <th>Updated</th>
          </tr>
        </thead>
        <tbody></tbody>
      </table>
    </div>
  </div>
</div>

<script>
  const $ = (id) => document.getElementById(id);
  const statusDot = $("statusDot");
  const statusText = $("statusText");
  const kpi = $("kpi");
  const tbody = $("tbl").querySelector("tbody");
  const actionLog = $("actionLog");

  const adminTokenInput = $("adminToken");
  const saved = localStorage.getItem("ADMIN_TOKEN") || "";
  adminTokenInput.value = saved;

  $("saveToken").onclick = () => {
    localStorage.setItem("ADMIN_TOKEN", adminTokenInput.value.trim());
    log("Saved token locally.");
  };

  function log(msg){
    actionLog.textContent = msg;
    setTimeout(()=>{ if(actionLog.textContent===msg) actionLog.textContent=""; }, 4000);
  }

  function fmtTime(ts){
    const d = new Date(ts);
    return d.toLocaleTimeString();
  }

  function setConn(ok){
    statusDot.className = ok ? "okdot" : "baddot";
    statusText.textContent = ok ? "connected" : "disconnected";
  }

  async function getState(){
    const r = await fetch("/api/v1/state", { cache:"no-store" });
    const j = await r.json();
    if(!j.ok) throw new Error("state not ok");
    return j;
  }

  function renderState(state){
    kpi.innerHTML = "";
    const pills = [
      ["Servers", state.totals.servers],
      ["Players", state.totals.players],
      ["Heartbeats", state.totals.heartbeats],
    ];
    for(const [k,v] of pills){
      const el = document.createElement("span");
      el.className = "pill";
      el.innerHTML = "<span class='muted'>"+k+":</span> <strong>"+v+"</strong>";
      kpi.appendChild(el);
    }

    const findName = $("findName").value.trim().toLowerCase();
    const findUid = $("findUid").value.trim();

    tbody.innerHTML = "";
    for(const s of state.servers){
      // filter by find
      let players = s.players || [];
      if(findName){
        players = players.filter(p => (p.name||"").toLowerCase().includes(findName));
        if(players.length === 0) continue;
      }
      if(findUid){
        players = players.filter(p => String(p.userId) === findUid);
        if(players.length === 0) continue;
      }

      const tr = document.createElement("tr");

      const serverCell = document.createElement("td");
      serverCell.innerHTML =
        "<div><span class='mono'>"+s.jobId+"</span></div>" +
        "<div class='tiny muted'>placeId: <span class='mono'>"+s.placeId+"</span></div>" +
        "<div class='tiny muted'>serverId: <span class='mono'>"+(s.serverId||"")+"</span></div>";

      const playerCell = document.createElement("td");
      if(players.length===0){
        playerCell.innerHTML = "<span class='muted'>0</span>";
      }else{
        const list = players.map(p =>
          "<div class='row' style='justify-content:space-between'>" +
          "<span>"+p.name+" <span class='muted tiny'>(<span class='mono'>"+p.userId+"</span>)</span></span>" +
          "<button class='primary tiny' data-uid='"+p.userId+"' data-place='"+s.placeId+"' data-job='"+s.jobId+"'>Select</button>" +
          "</div>"
        ).join("");
        playerCell.innerHTML = list;
      }

      const updCell = document.createElement("td");
      updCell.innerHTML =
        "<div>"+fmtTime(s.updatedAt)+"</div>" +
        "<div class='tiny muted'>players: "+(s.playerCount||0)+"</div>";

      tr.appendChild(serverCell);
      tr.appendChild(playerCell);
      tr.appendChild(updCell);
      tbody.appendChild(tr);
    }

    // bind select buttons
    tbody.querySelectorAll("button[data-uid]").forEach(btn=>{
      btn.onclick = () => {
        $("selectedUid").value = btn.getAttribute("data-uid");
        $("tpPlace").value = btn.getAttribute("data-place");
        $("tpJob").value = btn.getAttribute("data-job");
        log("Selected userId " + $("selectedUid").value);
      };
    });
  }

  async function adminPost(path, body){
    const tok = (localStorage.getItem("ADMIN_TOKEN") || "").trim();
    const r = await fetch(path, {
      method:"POST",
      headers:{
        "content-type":"application/json",
        "x-admin-token": tok
      },
      body: JSON.stringify(body)
    });
    const j = await r.json().catch(()=>({ok:false,error:"bad json"}));
    if(!r.ok || !j.ok) throw new Error(j.error || ("HTTP "+r.status));
    return j;
  }

  $("btnKick").onclick = async () => {
    const userId = Number($("selectedUid").value.trim());
    const reason = $("kickReason").value.trim() || "Removed by admin";
    if(!userId) return log("Pick a user first.");
    try{
      await adminPost("/admin/api/v1/kick", { userId, reason });
      log("Kick queued for " + userId);
    }catch(e){
      log("Kick failed: " + e.message);
    }
  };

  $("btnTeleport").onclick = async () => {
    const userId = Number($("selectedUid").value.trim());
    const placeId = Number($("tpPlace").value.trim());
    const jobId = $("tpJob").value.trim();
    if(!userId) return log("Pick a user first.");
    if(!placeId || !jobId) return log("Pick a server (Select button).");
    try{
      await adminPost("/admin/api/v1/teleport", { userId, placeId, jobId });
      log("Teleport queued for " + userId);
    }catch(e){
      log("Teleport failed: " + e.message);
    }
  };

  async function loop(){
    try{
      const st = await getState();
      setConn(true);
      renderState(st);
    }catch(e){
      setConn(false);
    }
  }

  loop();
  setInterval(loop, 2000);

  ["findName","findUid"].forEach(id => {
    $(id).addEventListener("input", ()=> loop());
  });
</script>
</body>
</html>`);
});

/** =========================
 * Start
 * ========================= */
app.listen(PORT, () => {
  console.log("Server listening on port", PORT);
});
