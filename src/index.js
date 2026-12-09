import Resolver from "@forge/resolver";
import { fetch, asApp, route } from "@forge/api";
import { kvs } from "@forge/kvs";

const resolver = new Resolver();
const UUID = "[0-9a-f-]{36}";
const orgBase = () =>
  `https://api.atlassian.com/admin/v1/orgs/${process.env.ORG_ID}`;

// The only non-GET method in this app, used for ONE read-only lookup: usage/search.
const READ_ONLY_SEARCH_METHOD = "POST";

// STRICT ALLOWLIST. Any request to the org not matching one of these four lines is blocked before it leaves the app.
const ALLOWED = Object.freeze([
  { method: "GET", re: /^\/meters\?key=rovo-credits$/ },
  { method: "GET", re: new RegExp(`^/meters/${UUID}/summary$`) },
  { method: "GET", re: /^\/users(\?[A-Za-z0-9_\-.~%=&]+)?$/ },
  {
    method: READ_ONLY_SEARCH_METHOD,
    re: new RegExp(`^/meters/${UUID}/usage/search$`),
  },
]);

async function orgRequest(method, path, body) {
  if (!ALLOWED.some((r) => r.method === method && r.re.test(path))) {
    throw new Error("Blocked: request is not on the read-only allowlist");
  }
  const res = await fetch(`${orgBase()}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.ORG_API_KEY}`,
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) throw new Error(`Org API returned ${res.status}`);
  return res.json();
}

const get = (path) => orgRequest("GET", path);

// Builds the ONLY request body this app ever sends to the org: a list of account IDs to look up.
async function usageSearch(meterId, ids) {
  const valid =
    Array.isArray(ids) &&
    ids.length >= 1 &&
    ids.length <= 100 &&
    ids.every((i) => typeof i === "string" && i.length > 0 && i.length < 200);
  if (!valid) throw new Error("Invalid account ID batch");
  return orgRequest(
    READ_ONLY_SEARCH_METHOD,
    `/meters/${meterId}/usage/search`,
    { filters: { accountIds: ids } },
  );
}

// Turns Atlassian's full "next page" URL into an allowlisted path, after checking it's the same org's /users.
function nextUsersPath(next) {
  if (!next) return null;
  const u = new URL(next);
  if (
    u.hostname !== "api.atlassian.com" ||
    u.pathname !== `/admin/v1/orgs/${process.env.ORG_ID}/users`
  ) {
    throw new Error("Unexpected next-page link");
  }
  return `/users${u.search}`;
}

// ---------- access groups: fail closed ----------
async function inGroup(accountId, group) {
  if (!accountId) return false;
  try {
    const res = await asApp().requestJira(
      route`/rest/api/3/user/groups?accountId=${accountId}`,
      { headers: { Accept: "application/json" } },
    );
    if (!res.ok) {
      console.log(`group check failed: ${res.status}`);
      return false;
    }
    const groups = await res.json();
    return Array.isArray(groups) && groups.some((g) => g.name === group);
  } catch (e) {
    console.log("group check error");
    return false;
  }
}
const canView = (id) =>
  inGroup(id, process.env.VIEWER_GROUP || "rovo-usage-viewers");
const canAdmin = (id) =>
  inGroup(id, process.env.ADMIN_GROUP || "rovo-usage-admins");

// ---------- agent accounts: email = <agentId>@connect.atlassian.com, name = agent name ----------
const AGENT_UUID_RE = /^[0-9a-f-]{36}$/;
const AGENT_EMAIL_DOMAIN = "@connect.atlassian.com";

function isAgentAccount(u) {
  return (u?.email || "").toLowerCase().endsWith(AGENT_EMAIL_DOMAIN);
}

function agentNamesFromDirectory(dir) {
  const names = {};
  for (const u of dir) {
    if (!isAgentAccount(u) || !u.name) continue;
    const id = u.email.toLowerCase().split("@")[0];
    if (AGENT_UUID_RE.test(id)) names[id] = u.name;
  }
  return names;
}

// ---------- meter + daily history ----------
async function fetchMeter() {
  const meters = await get("/meters?key=rovo-credits");
  const meter = meters?.data?.[0];
  if (!meter?.id) throw new Error("Rovo credits meter not found");
  const summary = await get(`/meters/${meter.id}/summary`);
  return { meter, summary };
}

async function saveSnapshot({ meter, summary }) {
  const s = summary?.data ?? summary ?? {};
  const day = new Date().toISOString().slice(0, 10);
  await kvs.set(`day:${day}`, {
    used: s.usage?.total ?? 0,
    allowance: s.allowance?.total ?? 0,
    resetDate: meter.resetDate,
    at: new Date().toISOString(),
  });
  console.log(`snapshot saved for ${day}`);
}

// ---------- directory (people), stored in app storage only ----------
// Note: tested Dec 2026, Atlassian's org user APIs do not return Rovo agent accounts.
const CHUNK = 400;

async function syncDirectory() {
  const users = [];
  let path = "/users";
  let pages = 0;
  while (path && pages < 100) {
    const page = await get(path);
    for (const u of page.data || []) {
      users.push({
        id: u.account_id,
        name: u.name || "",
        email: u.email || "",
        status: u.account_status || "",
        type: u.account_type || "",
      });
    }
    path = nextUsersPath(page.links?.next);
    pages += 1;
  }
  const chunks = Math.ceil(users.length / CHUNK);
  for (let i = 0; i < chunks; i += 1) {
    await kvs.set(`dir:${i}`, users.slice(i * CHUNK, (i + 1) * CHUNK));
  }
  await kvs.set("dir:meta", {
    chunks,
    count: users.length,
    at: new Date().toISOString(),
  });
  const agents = users.filter((u) => isAgentAccount(u)).length;
  console.log(
    `directory synced: ${users.length} accounts (${agents} agent accounts)`,
  ); // counts only
  return users;
}

async function loadDirectory() {
  const meta = await kvs.get("dir:meta");
  if (!meta) return [];
  const all = [];
  for (let i = 0; i < meta.chunks; i += 1)
    all.push(...((await kvs.get(`dir:${i}`)) || []));
  return all;
}

// ---------- per-user usage (live), read-only lookup ----------
async function syncUsage(meter) {
  let dir = await loadDirectory();
  if (!dir.length) dir = await syncDirectory();
  const ids = [...new Set(dir.map((u) => u.id).filter(Boolean))];
  const rows = [];
  for (let i = 0; i < ids.length; i += 100) {
    const res = await usageSearch(meter.id, ids.slice(i, i + 100));
    for (const r of res.data || []) {
      rows.push({
        id: r.accountId,
        usage: r.usage ?? 0,
        limit: r.limit ?? null,
        balance: r.balance ?? null,
        state: r.usageState || "",
      });
    }
  }
  await kvs.set("usage:latest", {
    at: new Date().toISOString(),
    resetDate: meter.resetDate,
    rows,
  });
  console.log(`usage synced: ${rows.length} accounts`); // count only
}

// ---------- CSV upload (agent credits): app storage only, no org calls ----------
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_PART = 500;

function validEntries(entries) {
  return (
    Array.isArray(entries) &&
    entries.length > 0 &&
    entries.length <= MAX_PART &&
    entries.every(
      (e) =>
        Array.isArray(e) &&
        e.length === 6 &&
        typeof e[0] === "string" &&
        e[0].length > 0 &&
        e[0].length < 200 &&
        typeof e[1] === "string" &&
        e[1].length < 200 &&
        typeof e[2] === "string" &&
        e[2].length < 200 &&
        typeof e[3] === "string" &&
        DAY_RE.test(e[3]) &&
        Number.isFinite(e[4]) &&
        e[4] >= 0 &&
        Number.isInteger(e[5]) &&
        e[5] >= 0,
    )
  );
}

// ---------- agent labels ----------
const BUILT_IN_NAMES = Object.freeze({
  twg: "Teamwork Graph",
  rovo_expert_agent: "Rovo expert agent",
  ops_guide_agent: "Ops guide agent",
});

function agentKind(id, seen) {
  if (!id) return "None";
  if (seen[id]?.forgeApp) return "App";
  if (AGENT_UUID_RE.test(id)) return "Studio";
  return "Built-in";
}

function agentLabel(id, names = {}) {
  if (!id) return { name: "No agent (Rovo directly)", named: true };
  if (names[id]) return { name: names[id], named: true };
  if (BUILT_IN_NAMES[id]) return { name: BUILT_IN_NAMES[id], named: true };
  if (!AGENT_UUID_RE.test(id)) {
    return {
      name: id.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase()),
      named: true,
    };
  }
  return { name: `Agent ${id.slice(0, 8)}…`, named: false };
}

function cycleStartFromReset(resetDate) {
  const d = new Date(resetDate);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return d.toISOString().slice(0, 10);
}

// ---------- resolvers (all gated) ----------
resolver.define("getRole", async ({ context }) => ({
  viewer: await canView(context.accountId),
  admin: await canAdmin(context.accountId),
}));

resolver.define("getRovoMeter", async ({ context }) => {
  if (!(await canView(context.accountId))) return { denied: true };
  const data = await fetchMeter();
  await saveSnapshot(data);
  return data;
});

resolver.define("getHistory", async ({ context }) => {
  if (!(await canView(context.accountId))) return { denied: true };
  const days = [];
  for (let i = 34; i >= 0; i -= 1) {
    const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
    const rec = await kvs.get(`day:${d}`);
    if (rec) days.push({ day: d, ...rec });
  }
  return days;
});

resolver.define("getActors", async ({ context }) => {
  if (!(await canView(context.accountId))) return { denied: true };
  let usage = await kvs.get("usage:latest");
  if (!usage) {
    const { meter } = await fetchMeter();
    await syncUsage(meter);
    usage = await kvs.get("usage:latest");
  }
  const dir = await loadDirectory();
  const byId = new Map(dir.map((u) => [u.id, u]));
  const today = await kvs.get(`day:${new Date().toISOString().slice(0, 10)}`);

  const rows = (usage?.rows || [])
    .filter((r) => r.usage > 0)
    .map((r) => {
      const u = byId.get(r.id);
      return {
        id: r.id,
        name: u?.name || `Unknown user (${r.id.slice(0, 12)}…)`,
        email: u?.email || "",
        status: u?.status || "unknown",
        type: u?.type || "",
        usage: r.usage,
        limit: r.limit,
        balance: r.balance,
        state: r.state,
      };
    })
    .sort((a, b) => b.usage - a.usage);

  const sumUsers = rows.reduce((t, r) => t + r.usage, 0);
  const orgTotal = today?.used ?? null;
  return {
    at: usage?.at,
    rows,
    // People with no usage this cycle; agent accounts are not people, so they are left out.
    zeroUsers: (usage?.rows || []).filter(
      (r) => !r.usage && !isAgentAccount(byId.get(r.id)),
    ).length,
    sumUsers,
    orgTotal,
    other: orgTotal != null ? Math.max(0, orgTotal - sumUsers) : null,
  };
});

resolver.define("saveCsvPart", async ({ payload, context }) => {
  if (!(await canAdmin(context.accountId))) return { denied: true };
  const { cycle, part, entries } = payload || {};
  if (
    !DAY_RE.test(cycle) ||
    !Number.isInteger(part) ||
    part < 0 ||
    part > 200 ||
    !validEntries(entries)
  ) {
    throw new Error("Invalid upload part");
  }
  await kvs.set(`csv:${cycle}:${part}`, entries);
  return { ok: true };
});

resolver.define("finishCsvUpload", async ({ payload, context }) => {
  if (!(await canAdmin(context.accountId))) return { denied: true };
  const p = payload || {};
  if (p.orgId !== process.env.ORG_ID)
    throw new Error("This export belongs to a different organization");
  if (!Array.isArray(p.cycles) || !p.cycles.length || p.cycles.length > 12)
    throw new Error("Invalid cycles");

  const meta = (await kvs.get("csv:meta")) || { cycles: {} };
  for (const c of p.cycles) {
    if (
      !DAY_RE.test(c.cycle) ||
      !Number.isInteger(c.parts) ||
      c.parts < 1 ||
      c.parts > 200
    ) {
      throw new Error("Invalid cycle");
    }
    meta.cycles[c.cycle] = {
      parts: c.parts,
      total: Number(c.total) || 0,
      rows: Number(c.rows) || 0,
      partial: !!c.partial,
      uploadedAt: new Date().toISOString(),
    };
  }
  meta.lastUpload = {
    at: new Date().toISOString(),
    latestDate: String(p.latestDate || "").slice(0, 17),
    rowCount: Number(p.rowCount) || 0,
    total: Number(p.total) || 0,
  };
  await kvs.set("csv:meta", meta);

  const seen = (await kvs.get("agents:seen")) || {};
  for (const a of (Array.isArray(p.agents) ? p.agents : []).slice(0, 2000)) {
    if (typeof a?.id === "string" && a.id.length > 0 && a.id.length < 200)
      seen[a.id] = { forgeApp: !!a.forgeApp };
  }
  await kvs.set("agents:seen", seen);
  console.log(
    `csv upload saved: ${p.cycles.length} cycles, ${meta.lastUpload.rowCount} rows`,
  );
  return { ok: true, cycles: Object.keys(meta.cycles).sort() };
});

resolver.define("getCsvStatus", async ({ context }) => {
  if (!(await canView(context.accountId))) return { denied: true };
  return (await kvs.get("csv:meta")) || null;
});

// Admin uploads the agent export; only agent ID + name pairs arrive here. App storage only, no org calls.
resolver.define("saveAgentNames", async ({ payload, context }) => {
  if (!(await canAdmin(context.accountId))) return { denied: true };
  const list = payload?.agents;
  if (!Array.isArray(list) || !list.length || list.length > 2000)
    throw new Error("Invalid agent list");
  const names = {};
  for (const a of list) {
    if (typeof a?.id !== "string" || !AGENT_UUID_RE.test(a.id)) continue;
    if (typeof a?.name !== "string" || !a.name.trim() || a.name.length > 200)
      continue;
    names[a.id] = a.name.trim();
  }
  const count = Object.keys(names).length;
  await kvs.set("agents:names", { at: new Date().toISOString(), count, names });
  console.log(`agent names saved: ${count}`); // count only
  return { ok: true, count };
});

resolver.define("getAgentData", async ({ context }) => {
  if (!(await canView(context.accountId))) return { denied: true };
  const meta = await kvs.get("csv:meta");
  const cycles = Object.keys(meta?.cycles || {}).sort();
  if (!cycles.length) return { empty: true };

  const usage = await kvs.get("usage:latest");
  const today = await kvs.get(`day:${new Date().toISOString().slice(0, 10)}`);
  const resetDate = usage?.resetDate || today?.resetDate;
  const current = resetDate ? cycleStartFromReset(resetDate) : null;
  const cycle = current && meta.cycles[current] ? current : cycles.at(-1);
  const info = meta.cycles[cycle];

  const entries = [];
  for (let i = 0; i < info.parts; i += 1)
    entries.push(...((await kvs.get(`csv:${cycle}:${i}`)) || []));

  const seen = (await kvs.get("agents:seen")) || {};
  const dir = await loadDirectory();
  const uploadedNames = await kvs.get("agents:names");
  // Uploaded export first; directory names win if Atlassian ever starts returning agent accounts.
  const agentNames = {
    ...(uploadedNames?.names || {}),
    ...agentNamesFromDirectory(dir),
  };

  const people = new Map(dir.map((u) => [u.id, u.name]));
  const personName = (id) =>
    people.get(id) || `Unknown user (${id.slice(0, 12)}…)`;

  const agents = new Map();
  const users = {};
  for (const e of entries) {
    const [person, agent, , , credits, runs] = e;
    const a = agents.get(agent) || { credits: 0, runs: 0, byUser: new Map() };
    a.credits += credits;
    a.runs += runs;
    const au = a.byUser.get(person) || { credits: 0, runs: 0 };
    au.credits += credits;
    au.runs += runs;
    a.byUser.set(person, au);
    agents.set(agent, a);

    const list = users[person] || (users[person] = {});
    const ua = list[agent] || (list[agent] = { credits: 0, runs: 0 });
    ua.credits += credits;
    ua.runs += runs;
  }

  const agentRows = [...agents.entries()]
    .map(([id, a]) => {
      const l = agentLabel(id, agentNames);
      const byUser = [...a.byUser.entries()]
        .map(([pid, v]) => ({
          id: pid,
          name: personName(pid),
          credits: v.credits,
          runs: v.runs,
        }))
        .sort((x, y) => y.credits - x.credits);
      return {
        id,
        name: l.name,
        named: l.named,
        kind: agentKind(id, seen),
        credits: a.credits,
        runs: a.runs,
        people: byUser.length,
        users: byUser,
      };
    })
    .sort((x, y) => y.credits - x.credits);

  const userAgents = {};
  for (const [pid, list] of Object.entries(users)) {
    userAgents[pid] = Object.entries(list)
      .map(([aid, v]) => ({
        id: aid,
        name: agentLabel(aid, agentNames).name,
        kind: agentKind(aid, seen),
        credits: v.credits,
        runs: v.runs,
      }))
      .sort((x, y) => y.credits - x.credits);
  }

  return {
    cycle,
    isCurrent: cycle === current,
    total: info.total,
    partial: info.partial,
    uploadedAt: meta.lastUpload?.at,
    latestDate: meta.lastUpload?.latestDate,
    namesAt: uploadedNames?.at || null,
    namesCount: uploadedNames?.count || 0,
    agents: agentRows,
    userAgents,
  };
});

export const handler = resolver.getDefinitions();

// Hourly: org total + per-user usage. Runs as the app; returns nothing to anyone.
export const snapshot = async () => {
  const data = await fetchMeter();
  await saveSnapshot(data);
  await syncUsage(data.meter);
};

// Daily: refresh people from the org directory.
export const directory = async () => {
  await syncDirectory();
};
