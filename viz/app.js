// The page holds no truth of its own: it draws what the API and the WebSocket say.
const el = (id) => document.getElementById(id);
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const phone = matchMedia("(max-width: 719px)");
// One [solid, tint] pair per database, shard 1 first.
const PAINT = [["#1f5fbf", "#e3ecfa"], ["#b5450b", "#fbe8da"], ["#3d7326", "#e6f0dd"], ["#6d3fa0", "#efe6f8"], ["#0d6b70", "#ddf0f0"]];
const IDLE_SLIP = "Nothing sorted yet.";
const WRITES = ["btnPostOne", "btnPostBulk", "btnByModulo", "btnByRing", "btnOpenBin", "btnEmpty"];
const READS = ["btnFind", "btnShowTen", "btnTally"];

let office = { strategy: "modulo", shard_count: 3, total_users: 0, writes_paused: false, migrating: false };
let bins = []; // latest GET /api/shards
let ring = null; // latest GET /api/ring
let lastKey = null; // { hash, vnode } of the last ring lookup
let move = null; // { old_formula, new_formula, total, moving } while rows are moving
let bulkRunning = false;
let switchingTo = null;
let online = false;
let flying = 0; // migration parcels in the air
let entries = [];

const num = (n) => Number(n ?? 0).toLocaleString("en-US");
const safe = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const paint = (shard) => PAINT[(shard - 1) % PAINT.length];
const binNode = (shard) => el("bins").querySelector(`[data-shard="${Number(shard)}"]`);

/* ----- paperwork ----- */

const receipt = (html) => { el("receipt").innerHTML = html; };
const slip = (...lines) => { el("slip").textContent = lines.join("\n"); };

// `tag` lets a running count overwrite its own line instead of filling the book.
function note(tone, word, rest, tag) {
  const time = new Date().toLocaleTimeString("en-GB");
  if (tag && entries.at(-1)?.tag === tag) entries.pop();
  entries = [...entries, { tone, word, rest, tag, time }].slice(-30);
  el("daybook").innerHTML = entries
    .map((e) => `<p class="entry ${e.tone}"><time>${e.time}</time><span><b>${safe(e.word)}</b> ${safe(e.rest)}</span></p>`)
    .join("");
  el("daybook").scrollTop = el("daybook").scrollHeight;
}

// A failed request and its operation_error event carry the same text; log it once.
let lastFailure = "";
function fail(message) {
  receipt(`<p class="fail-note">Error: ${safe(message)}</p>`);
  if (message === lastFailure) return;
  lastFailure = message;
  setTimeout(() => { lastFailure = ""; }, 1500);
  note("fail", "ERROR", message);
}

function userLabels(title, users) {
  const labels = users.map((u) => `<div class="label" style="--bin:${paint(u.shard_id)[0]}">
    <b>User #${safe(u.id)}</b> in shard ${safe(u.shard_id)}<br>${safe(u.name)}<br>${safe(u.email)}<br>
    Posted ${safe(String(u.created_at).replace("T", " ").slice(0, 19))} UTC</div>`);
  receipt(`<h3>${safe(title)}</h3>${labels.join("") || "<p>The bins are empty.</p>"}`);
}

function explain({ user_id, shard_id, type, calculation }) {
  slip(`Parcel: user ${user_id}`, `Job: ${type}`, "Sum:", calculation.text, `Bin: shard ${shard_id}`);
  if (calculation.hash != null) {
    lastKey = { hash: calculation.hash, vnode: calculation.vnode };
    drawDial();
  }
}

/* ----- the verdict board: how many rows changed bins ----- */

function verdict(count, line, percent, check) {
  el("movedNum").textContent = num(count);
  el("movedLine").textContent = line;
  el("movedMeter").value = percent;
  el("movedRules").textContent = move ? `Old: ${move.old_formula}\nNew: ${move.new_formula}` : el("movedRules").textContent;
  el("movedCheck").hidden = check === undefined;
  el("movedCheck").textContent = check ? "Verified: yes" : "Verified: NO";
  el("movedCheck").classList.toggle("is-bad", check === false);
}

function clearVerdict() {
  move = null;
  el("movedRules").textContent = "";
  verdict(0, "No re-sort yet. Fill the bins, then open one more.", 0);
}

/* ----- facts and buttons ----- */

function lockButtons() {
  const noWrites = office.writes_paused || office.migrating || bulkRunning || Boolean(switchingTo);
  const focused = document.activeElement;
  for (const id of WRITES) el(id).disabled = noWrites;
  for (const id of READS) el(id).disabled = bulkRunning; // reads stay open while rows move
  el("holdNotice").hidden = !office.writes_paused;
  let lostFocus = focused.disabled;
  if (noWrites) {
    lostFocus ||= el("emptyAsk").contains(focused);
    el("emptyAsk").hidden = true;
  }
  // A keyboard user must not be left on a control that can no longer be used.
  if (lostFocus) el("daybook").focus({ preventScroll: true });
}

function showStatus(next) {
  const changed = next.strategy !== office.strategy || next.shard_count !== office.shard_count;
  office = next;
  const byRing = office.strategy === "ring";
  el("factRule").textContent = byRing ? "hash ring" : "modulo";
  el("factBins").textContent = office.shard_count;
  el("factRows").textContent = num(office.total_users);
  el("factFormula").textContent = office.routing_formula;
  el("deskRule").textContent = `reads each address by ${byRing ? "hash ring" : "modulo"}`;
  el("dial").hidden = !byRing;
  el("btnByModulo").setAttribute("aria-pressed", !byRing);
  el("btnByRing").setAttribute("aria-pressed", byRing);
  lockButtons();
  if (byRing && (changed || !ring)) loadRing();
}

/* ----- bins ----- */

function makeBin(shard) {
  const node = document.createElement("article");
  node.className = "bin";
  node.dataset.shard = shard;
  node.style.cssText = `--bin:${paint(shard)[0]};--tint:${paint(shard)[1]}`;
  node.innerHTML = `<h3>Shard ${Number(shard)}</h3>
    <div class="bin-body">
      <p>PostgreSQL · <span data-part="status"></span></p>
      <p class="bin-count"><span data-part="count"></span><small>users</small></p>
      <div class="well"><i></i></div>
      <p data-part="percent"></p>
      <p data-part="queries"></p>
      <p class="bin-activity" data-part="activity"></p>
    </div>`;
  return node;
}

// Bins are updated in place, so the arrival animation plays only for a bin that is new.
function drawBins() {
  const box = el("bins");
  const open = box.children.length > 0;
  for (const node of [...box.children]) if (!bins.some((b) => b.shard_id === Number(node.dataset.shard))) node.remove();
  for (const b of bins) {
    let node = binNode(b.shard_id);
    if (!node) {
      node = makeBin(b.shard_id);
      if (open) {
        node.classList.add("is-new");
        node.addEventListener("animationend", () => node.classList.remove("is-new"), { once: true });
      }
      box.append(node); // shards only ever join at the end
    }
    const part = (name) => node.querySelector(`[data-part="${name}"]`);
    part("status").textContent = b.status === "online" ? "Online" : "Joining";
    part("count").textContent = num(b.user_count);
    part("percent").textContent = `${b.percent.toFixed(1)}% of rows`;
    part("queries").textContent = `queries: ${num(b.query_count)}`;
    part("activity").textContent = b.activity;
    part("activity").classList.toggle("is-idle", b.activity === "idle");
    node.style.setProperty("--fill", `${b.percent}%`);
    node.classList.toggle("is-joining", b.status !== "online");
  }
  drawShare();
}

// One stacked bar, with a tick wherever a perfectly even split would change colour.
function drawShare() {
  const total = bins.reduce((sum, b) => sum + b.user_count, 0);
  if (!total) {
    el("shareBar").innerHTML = "";
    el("shareNote").textContent = "No users yet";
    return;
  }
  const even = 100 / bins.length;
  const shares = bins.map((b) => (b.user_count / total) * 100);
  const slices = shares.map((pct, i) => `<span style="--bin:${paint(bins[i].shard_id)[0]};width:${pct}%"></span>`);
  const ticks = bins.slice(1).map((_, i) => `<i style="left:${(i + 1) * even}%"></i>`);
  el("shareBar").innerHTML = slices.join("") + ticks.join("");
  const worst = Math.max(...shares.map((pct) => Math.abs(pct - even)));
  el("shareNote").textContent = `Even split ${even.toFixed(1)}% each · furthest off by ${worst.toFixed(1)} pts`;
}

function mark(shard, name, on = true) {
  binNode(shard)?.classList.toggle(name, on);
}

const hitTimers = new Map();
function hit(shard) {
  mark(shard, "is-hit");
  clearTimeout(hitTimers.get(shard));
  hitTimers.set(shard, setTimeout(() => mark(shard, "is-hit", false), 1200));
}

/* ----- parcels ----- */

// Parcels follow the belt drawn by the stylesheet: across the top on wide screens, down the left on phones.
function route(from, to) {
  const hall = el("hall").getBoundingClientRect();
  const at = (node) => {
    const r = node.getBoundingClientRect();
    return { left: r.left - hall.left, top: r.top - hall.top, x: r.left - hall.left + r.width / 2, y: r.top - hall.top + r.height / 2, bottom: r.bottom - hall.top };
  };
  const a = at(from);
  const b = at(to);
  const fromDesk = from === el("desk");
  const belt = at(el("bins"));
  if (phone.matches) {
    const x = belt.left + 9;
    const start = fromDesk ? [[x, a.bottom]] : [[a.left, a.top + 21], [x, a.top + 21]];
    return [...start, [x, b.top + 21], [b.left + 20, b.top + 21]];
  }
  const y = belt.top + 3;
  return [[a.x, fromDesk ? a.bottom : a.top], [a.x, y], [b.x, y], [b.x, b.top + 14]];
}

function send(from, to, label, done) {
  if (reduced.matches || !from || !to) return done?.();
  const parcel = document.createElement("span");
  parcel.className = "parcel";
  parcel.textContent = label;
  el("parcels").append(parcel);
  const points = route(from, to);
  const lengths = points.slice(1).map(([x, y], i) => Math.hypot(x - points[i][0], y - points[i][1]));
  const whole = lengths.reduce((a, b) => a + b, 0) || 1;
  let walked = 0;
  const frames = points.map(([x, y], i) => {
    walked += i ? lengths[i - 1] : 0;
    return { offset: Math.min(1, walked / whole), transform: `translate(${x}px, ${y}px) translate(-50%, -50%)` };
  });
  parcel.animate(frames, { duration: 680, fill: "forwards" }).onfinish = () => {
    parcel.remove();
    done?.();
  };
}

/* ----- the dial ----- */

const turn = (hash) => (hash / 2 ** 32) * 360; // degrees clockwise from 12 o'clock
const spot = (deg, r) => {
  const rad = ((deg - 90) * Math.PI) / 180;
  return `${200 + r * Math.cos(rad)} ${200 + r * Math.sin(rad)}`;
};
const arc = (from, sweep, r) => `M ${spot(from, r)} A ${r} ${r} 0 ${sweep > 180 ? 1 : 0} 1 ${spot(from + sweep, r)}`;
const band = (from, sweep, r, width, colour, cls = "") =>
  `<path class="${cls}" d="${arc(from, sweep, r)}" fill="none" stroke="${colour}" stroke-width="${width}"/>`;

async function loadRing() {
  try {
    ring = await api("/api/ring");
    drawDial();
  } catch (e) {
    fail(e.message);
  }
}

function drawDial() {
  if (!ring) return;
  const nodes = ring.vnodes;
  // Each virtual node owns the arc that ends at it, starting at the one before.
  const spans = nodes.map((v, i) => {
    const prev = turn(nodes.at(i - 1).hash);
    return { ...v, start: prev, sweep: (turn(v.hash) - prev + 360) % 360 };
  });
  let svg = spans.map((s) => band(s.start, s.sweep, 150, 52, paint(s.shard_id)[0], "dial-arc")).join("");
  svg += `<circle class="dial-face" cx="200" cy="200" r="121"/><circle class="dial-face" cx="200" cy="200" r="179"/>`;
  svg += [["0", 0], ["¼", 90], ["½", 180], ["¾", 270]].map(([text, deg]) => {
    const [x, y] = spot(deg, 104).split(" ");
    return `<text class="dial-mark" x="${x}" y="${y}">${text}</text>`;
  }).join("");

  const owner = lastKey && spans.find((s) => `shard-${s.shard_id}#${s.v}` === lastKey.vnode);
  if (owner) {
    const key = turn(lastKey.hash);
    const end = turn(owner.hash);
    // Most arcs are a degree or two wide, so the owner is drawn at least 3 degrees wide to be seen.
    const sweep = Math.max(owner.sweep, 3);
    svg += band(end - sweep - 0.8, sweep + 1.6, 154, 76, "#1d2733") + band(end - sweep, sweep, 154, 68, paint(owner.shard_id)[0]);
    svg += `<path class="dial-walk" d="${arc(key, (end - key + 360) % 360, 195)}"/>`;
    svg += `<line class="dial-needle" x1="${spot(key, 116).replace(" ", '" y1="')}" x2="${spot(key, 197).replace(" ", '" y2="')}"/>`;
    svg += `<text class="dial-shard" x="200" y="210">shard ${Number(owner.shard_id)}</text>`;
  }
  el("dialSvg").innerHTML = svg;
  el("dialSvg").classList.toggle("has-key", Boolean(owner));
  el("dialKey").textContent = lastKey ? `Last key 0x${lastKey.hash.toString(16).padStart(8, "0")} → ${lastKey.vnode}` : "No key yet";
  el("dialNote").textContent = `${nodes.length} virtual nodes. A key walks clockwise to the next one.`;
  el("dialLegend").innerHTML = Array.from({ length: ring.shard_count }, (_, i) => `<li style="--bin:${paint(i + 1)[0]}">Shard ${i + 1}</li>`).join("");
}

/* ----- server events ----- */

const events = {
  status: showStatus,
  shards_snapshot: ({ shards }) => {
    bins = shards;
    drawBins();
  },
  user_inserted: (e) => {
    note("insert", "INSERT", `user ${e.user_id} to shard ${e.shard_id} · ${e.calculation.text}`);
    send(el("desk"), binNode(e.shard_id), "INSERT");
    explain({ ...e, type: "insert" });
    hit(e.shard_id);
  },
  query_routed: (e) => {
    const job = e.type.toUpperCase();
    send(el("desk"), binNode(e.shard_id), job);
    hit(e.shard_id);
    if (e.user_id == null) {
      // A fan-out has no key to sort by.
      note("select", job, `shard ${e.shard_id}`);
      slip(`Job: ${e.type}`, "No key to sort by, so every open bin is asked.");
    } else {
      note("select", job, `user ${e.user_id} at shard ${e.shard_id} · ${e.calculation.text}`);
      explain(e);
    }
  },
  bulk_progress: (e) => {
    bulkRunning = true;
    lockButtons();
    el("bulkBox").hidden = false;
    el("bulkMeter").value = e.percent;
    el("bulkCount").textContent = `${num(e.inserted)} / ${num(e.target)}`;
    el("bulkRate").textContent = `${num(e.users_per_sec)} users/sec`;
    receipt(`<p>Bulk post ${e.percent}%\n${num(e.inserted)} of ${num(e.target)} inserted</p>`);
    note("insert", "BULK", `${num(e.inserted)} / ${num(e.target)}`, "bulk");
  },
  bulk_completed: ({ inserted }) => {
    endBulk();
    receipt(`<p>Bulk post finished\n${num(inserted)} users added</p>`);
    note("insert", "BULK", `done: ${num(inserted)} users`);
  },
  migration_started: (e) => {
    move = e;
    office = { ...office, migrating: true, writes_paused: true };
    lockButtons();
    verdict(0, `Moving 0 / ${num(e.moving)} rows`, 0);
    slip(`Old rule: ${e.old_formula}`, `New rule: ${e.new_formula}`, `To move: ${num(e.moving)} of ${num(e.total)} rows`);
    receipt(`<p>Re-sort started\n${num(e.moving)} of ${num(e.total)} rows must change bins</p>`);
    note("move", "MIGRATION", `start: ${e.old_formula} → ${e.new_formula}`);
  },
  migration_progress: (e) => {
    verdict(e.moved, `Moving ${num(e.moved)} / ${num(e.moving)} rows`, e.percent);
    note("move", "MIGRATE", `${num(e.moved)} / ${num(e.moving)} (shard ${e.from_shard} to ${e.to_shard})`, "move");
    for (const node of el("bins").children) node.classList.remove("is-source", "is-target");
    mark(e.from_shard, "is-source");
    mark(e.to_shard, "is-target");
    if (flying >= 8) return;
    flying++;
    send(binNode(e.from_shard), binNode(e.to_shard), "", () => flying--);
  },
  migration_completed: ({ moved, total, verified }) => {
    const share = total ? (moved / total) * 100 : 0;
    const summary = `Moved ${num(moved)} of ${num(total)} rows (${share.toFixed(1)}%)`;
    verdict(moved, summary, share, verified);
    const rules = move ? [`Old rule: ${move.old_formula}`, `New rule: ${move.new_formula}`] : [];
    slip(...rules, summary, `Verified: ${verified ? "yes" : "NO"}`);
    receipt(`<h3>Migration ${verified ? "verified" : "FAILED verification"}</h3><p class="big">${summary}</p>`);
    note(verified ? "move" : "fail", "MIGRATION", `done: ${summary}, verified=${verified}`);
    move = null;
    office = { ...office, migrating: false, writes_paused: false };
    for (const node of el("bins").children) node.classList.remove("is-source", "is-target");
    lockButtons();
  },
  reset_completed: () => {
    entries = [];
    lastKey = null;
    endBulk();
    clearVerdict();
    slip(IDLE_SLIP);
    receipt("<p>All bins emptied\n3 shards · 0 users</p>");
    note("", "RESET", "complete");
    drawDial();
  },
  operation_error: ({ message }) => fail(message ?? "unknown error"),
};

function endBulk() {
  bulkRunning = false;
  el("bulkBox").hidden = true;
  lockButtons();
}

function listen() {
  const url = new URL("/ws", location.href);
  url.protocol = url.protocol.replace("http", "ws");
  const socket = new WebSocket(url);
  const badge = (up) => {
    online = up;
    el("conn").textContent = up ? "LIVE" : "OFFLINE";
    el("conn").classList.toggle("is-down", !up);
  };
  socket.addEventListener("open", () => {
    badge(true);
    note("", "WIRE", "connected"); // the server now sends status and shards_snapshot
  });
  socket.addEventListener("close", () => {
    badge(false);
    setTimeout(listen, 1500);
  });
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    events[message.event]?.(message);
  });
}

/* ----- requests ----- */

async function api(path, body) {
  const response = await fetch(path, body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const answer = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(answer.error ?? response.statusText), { status: response.status });
  return answer;
}

async function reload() {
  const [status, shards] = await Promise.all([api("/api/status"), api("/api/shards")]);
  showStatus(status);
  events.shards_snapshot({ shards });
}

// Every click goes through here so a failed request always reaches the page.
const on = (id, action, type = "click") =>
  el(id).addEventListener(type, async (event) => {
    event.preventDefault();
    try {
      await action();
    } catch (e) {
      fail(e.message);
    }
  });

on("btnPostOne", async () => {
  const user = await api("/api/users", {});
  if (online) return;
  explain({ ...user, user_id: user.id, type: "insert" });
  await reload();
});

on("btnPostBulk", async () => {
  bulkRunning = true; // locked before the request, so a double click cannot start two runs
  lockButtons();
  try {
    await api("/api/users/generate", { count: 10000 });
    if (!online) await reload();
  } finally {
    endBulk();
  }
});

async function changeRule(strategy) {
  if (strategy === office.strategy) return;
  const button = el(strategy === "ring" ? "btnByRing" : "btnByModulo");
  const label = button.textContent;
  switchingTo = strategy;
  button.textContent = "Switching…";
  button.classList.add("is-busy");
  lockButtons();
  try {
    showStatus(await api("/api/strategy", { strategy }));
    note("move", "RULE", `now ${strategy}`);
  } finally {
    switchingTo = null;
    button.textContent = label;
    button.classList.remove("is-busy");
    lockButtons();
  }
}
on("btnByModulo", () => changeRule("modulo"));
on("btnByRing", () => changeRule("ring"));

on("findForm", async () => {
  const id = Number(el("findId").value);
  if (!Number.isInteger(id) || id < 1) return fail("Enter a positive user id");
  try {
    userLabels("Found", [await api(`/api/users/${id}`)]);
  } catch (e) {
    if (e.status !== 404) throw e;
    receipt('<p class="fail-note">User not found</p>');
    note("fail", "MISSING", `user ${id} is in no bin`);
  }
}, "submit");

on("btnShowTen", async () => {
  const { users } = await api("/api/users/sample?limit=10");
  userLabels(`First ${users.length} users (limit 10)`, users);
});

on("btnTally", async () => {
  const { total, per_shard } = await api("/api/users/count");
  const lines = per_shard.map((s) => `Shard ${s.shard_id}: ${num(s.count)}`);
  receipt(`<h3>Tally of every bin</h3><p class="big">${num(total)} users</p><p>${lines.join("\n")}</p>`);
});

on("btnOpenBin", async () => {
  await api("/api/shards/add", {});
  if (!online) await reload();
});

const askToEmpty = (asking) => {
  el("emptyAsk").hidden = !asking;
  el(asking ? "btnEmptyYes" : "btnEmpty").focus();
};
on("btnEmpty", () => askToEmpty(true));
on("btnEmptyNo", () => askToEmpty(false));
el("emptyAsk").addEventListener("keydown", (e) => { if (e.key === "Escape") askToEmpty(false); });
on("btnEmptyYes", async () => {
  askToEmpty(false);
  showStatus(await api("/api/reset", {}));
  if (!online) await reload();
});

lockButtons();
listen();
reload().catch((e) => fail(`could not load the office: ${e.message}`));
