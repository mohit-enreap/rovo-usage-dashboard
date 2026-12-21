import Resolver from "@forge/resolver";
import { fetch, asApp, route } from "@forge/api";
import { kvs, WhereConditions } from "@forge/kvs";

const resolver = new Resolver();
const UUID = "[0-9a-f-]{36}";

// =====================================================================
// Organization connection (one per installation)
// ---------------------------------------------------------------------
// Every site that installs this app connects ITS OWN Atlassian
// organization: an admin enters the org ID and an organization API key
// on the Setup screen. Forge keeps app storage separate for each
// installation, so one customer can never read another customer's key
// or data.
//   "org:id"      -> the organization ID (plain storage)
//   "org:apiKey"  -> the API key (kvs.setSecret: encrypted, never sent
//                    back to the browser, never written to logs)
//   "org:meta"    -> who connected it and when
// =====================================================================
const ORG_ID_KEY = "org:id";
const ORG_SECRET_KEY = "org:apiKey";
const ORG_META_KEY = "org:meta";
const NOT_CONFIGURED = "NOT_CONFIGURED";
// Org IDs look like "0194082j-8bcd-18d6-...": letters, digits and dashes.
const ORG_ID_RE = /^[0-9a-z][0-9a-z-]{19,63}$/i;
// Organization API keys are long tokens without spaces.
const API_KEY_RE = /^[A-Za-z0-9_\-=.+/]{20,1024}$/;

// Returns { orgId, apiKey } for THIS installation, or null before setup.
async function getOrgConfig() {
  const orgId = await kvs.get(ORG_ID_KEY);
  if (!orgId) return null;
  const apiKey = await kvs.getSecret(ORG_SECRET_KEY);
  return apiKey ? { orgId, apiKey } : null;
}

async function requireOrgConfig() {
  const cfg = await getOrgConfig();
  if (!cfg) throw new Error(NOT_CONFIGURED);
  return cfg;
}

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

// The single place this app talks to the Atlassian organization API.
// `cfg` is the installation's own { orgId, apiKey }.
async function orgRequest(cfg, method, path, body) {
  if (!ALLOWED.some((r) => r.method === method && r.re.test(path))) {
    throw new Error("Blocked: request is not on the read-only allowlist");
  }
  const url = `https://api.atlassian.com/admin/v1/orgs/${encodeURIComponent(cfg.orgId)}${path}`;
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${cfg.apiKey}`,
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) throw new Error(`Org API returned ${res.status}`);
  return res.json();
}

const get = (cfg, path) => orgRequest(cfg, "GET", path);

// Builds the ONLY request body this app ever sends to the org: a list of account IDs to look up.
async function usageSearch(cfg, meterId, ids) {
  const valid =
    Array.isArray(ids) &&
    ids.length >= 1 &&
    ids.length <= 100 &&
    ids.every((i) => typeof i === "string" && i.length > 0 && i.length < 200);
  if (!valid) throw new Error("Invalid account ID batch");
  return orgRequest(
    cfg,
    READ_ONLY_SEARCH_METHOD,
    `/meters/${meterId}/usage/search`,
    { filters: { accountIds: ids } },
  );
}

// Turns Atlassian's full "next page" URL into an allowlisted path, after checking it's the same org's /users.
function nextUsersPath(cfg, next) {
  if (!next) return null;
  const u = new URL(next);
  if (
    u.hostname !== "api.atlassian.com" ||
    u.pathname !== `/admin/v1/orgs/${cfg.orgId}/users`
  ) {
    throw new Error("Unexpected next-page link");
  }
  return `/users${u.search}`;
}

// Turns an org API error into advice an admin can act on.
function connectionHint(message) {
  const status = Number(String(message).match(/\d{3}/)?.[0]);
  if (status === 401)
    return "The API key was rejected. Use an organization API key from Atlassian Administration, not a personal API token.";
  if (status === 403)
    return "The key isn't allowed to read usage. Create an organization API key WITHOUT scopes.";
  if (status === 404)
    return "Organization not found. Check the organization ID.";
  if (status === 429)
    return "Atlassian is rate-limiting requests. Wait a minute and try again.";
  return `Couldn't reach the organization API (${message}).`;
}

// =====================================================================
// Access groups: fail closed
// ---------------------------------------------------------------------
//   rovo-usage-viewers -> see the dashboard
//   rovo-usage-admins  -> see the dashboard + Admin tab (setup, uploads, alerts)
//   Jira site admins   -> can always open Setup, so a fresh install with
//                         no groups yet never gets stuck. They see the
//                         data only if they are also in one of the groups.
// Customers create the two groups themselves after installing.
// =====================================================================
const ADMIN_GROUP = "rovo-usage-admins";
const VIEWER_GROUP = "rovo-usage-viewers";
// Default admin group names on Atlassian sites. A Jira site admin is in at least one.
const SITE_ADMIN_GROUP_RE =
  /^(site-admins|administrators|jira-administrators|jira-admins(-.+)?|org-admins)$/i;

// Names of the groups a user belongs to ([] on any error).
async function groupsOf(accountId) {
  if (!accountId) return [];
  try {
    const res = await asApp().requestJira(
      route`/rest/api/3/user/groups?accountId=${accountId}`,
      { headers: { Accept: "application/json" } },
    );
    if (!res.ok) {
      console.log(`group check failed: ${res.status}`);
      return [];
    }
    const groups = await res.json();
    return Array.isArray(groups) ? groups.map((g) => g.name) : [];
  } catch (e) {
    console.log("group check error");
    return [];
  }
}

async function rolesOf(accountId) {
  const names = await groupsOf(accountId);
  const admin = names.includes(ADMIN_GROUP);
  const viewer = admin || names.includes(VIEWER_GROUP);
  const siteAdmin = names.some((n) => SITE_ADMIN_GROUP_RE.test(n));
  return { viewer, admin, siteAdmin, setup: admin || siteAdmin };
}
const canView = async (id) => (await rolesOf(id)).viewer;
const canAdmin = async (id) => (await rolesOf(id)).admin;
const canSetup = async (id) => (await rolesOf(id)).setup;

// For the Setup checklist: does a group exist on this site?
// Uses Jira's group picker (covered by the read:jira-user scope we already
// have). Member counts would need the admin-level "manage:jira-configuration"
// scope, so the app deliberately doesn't show them.
async function groupStatus(name) {
  try {
    const res = await asApp().requestJira(
      route`/rest/api/3/groups/picker?query=${name}&maxResults=50`,
      { headers: { Accept: "application/json" } },
    );
    if (!res.ok) return { name, exists: null };
    const body = await res.json();
    const found = (body.groups || []).some(
      (g) => String(g.name).toLowerCase() === name.toLowerCase(),
    );
    return { name, exists: found };
  } catch (e) {
    return { name, exists: null };
  }
}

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

// ---------- date helpers ----------
const DAY_MS = 86400000;

// "YYYY-MM-DD" (UTC) for today plus `offset` days, e.g. dayKey(-1) = yesterday.
function dayKey(offset = 0) {
  return new Date(Date.now() + offset * DAY_MS).toISOString().slice(0, 10);
}

// ---------- meter + daily history ----------
async function fetchMeter(cfgIn) {
  const cfg = cfgIn || (await requireOrgConfig());
  const meters = await get(cfg, "/meters?key=rovo-credits");
  const meter = meters?.data?.[0];
  if (!meter?.id) throw new Error("Rovo credits meter not found");
  const summary = await get(cfg, `/meters/${meter.id}/summary`);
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

async function syncDirectory(cfgIn) {
  const cfg = cfgIn || (await requireOrgConfig());
  const users = [];
  let path = "/users";
  let pages = 0;
  while (path && pages < 100) {
    const page = await get(cfg, path);
    for (const u of page.data || []) {
      users.push({
        id: u.account_id,
        name: u.name || "",
        email: u.email || "",
        status: u.account_status || "",
        type: u.account_type || "",
      });
    }
    path = nextUsersPath(cfg, page.links?.next);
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
async function syncUsage(meter, cfgIn) {
  const cfg = cfgIn || (await requireOrgConfig());
  let dir = await loadDirectory();
  if (!dir.length) dir = await syncDirectory(cfg);
  const ids = [...new Set(dir.map((u) => u.id).filter(Boolean))];
  const rows = [];
  for (let i = 0; i < ids.length; i += 100) {
    const res = await usageSearch(cfg, meter.id, ids.slice(i, i + 100));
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
  await savePersonDay(rows, meter.resetDate);
  console.log(`usage synced: ${rows.length} accounts`); // count only
}

// ---------- per-person daily snapshots (for the trend line per person) ----------
// Every hourly run overwrites TODAY's snapshot, so the last run of the day
// becomes that day's end-of-day value. Each snapshot is a list of
// [accountId, usageSoFarThisCycle] pairs for people with usage > 0, split
// into chunks so no single storage value gets too large.
// Keys: "uday:<YYYY-MM-DD>:meta" and "uday:<YYYY-MM-DD>:<chunk>".
const PERSON_DAY_CHUNK = 2000; // pairs per stored value (~70 KB)
const PERSON_DAY_KEEP = 40; // days of per-person history to keep
const TREND_DAYS = 14; // days shown in the People table

async function savePersonDay(rows, resetDate) {
  const day = dayKey(0);
  const pairs = rows.filter((r) => r.usage > 0).map((r) => [r.id, r.usage]);
  const chunks = Math.max(1, Math.ceil(pairs.length / PERSON_DAY_CHUNK));
  for (let i = 0; i < chunks; i += 1) {
    await kvs.set(
      `uday:${day}:${i}`,
      pairs.slice(i * PERSON_DAY_CHUNK, (i + 1) * PERSON_DAY_CHUNK),
    );
  }
  await kvs.set(`uday:${day}:meta`, {
    chunks,
    resetDate,
    at: new Date().toISOString(),
  });

  // Housekeeping: remove snapshots that have aged out. We sweep a few days
  // past the limit in case an hourly run was missed.
  for (let back = PERSON_DAY_KEEP; back < PERSON_DAY_KEEP + 5; back += 1) {
    const old = dayKey(-back);
    const meta = await kvs.get(`uday:${old}:meta`);
    if (!meta) continue;
    for (let i = 0; i < meta.chunks; i += 1)
      await kvs.delete(`uday:${old}:${i}`);
    await kvs.delete(`uday:${old}:meta`);
  }
}

// Loads one day's snapshot as { resetDate, usage: Map(accountId -> usage) },
// or null when there is no snapshot for that day.
async function loadPersonDay(day) {
  const meta = await kvs.get(`uday:${day}:meta`);
  if (!meta) return null;
  const parts = await Promise.all(
    Array.from({ length: meta.chunks }, (_, i) => kvs.get(`uday:${day}:${i}`)),
  );
  const usage = new Map();
  for (const part of parts) for (const [id, u] of part || []) usage.set(id, u);
  return { resetDate: meta.resetDate, usage };
}

/*
 * Builds a per-person list of daily credits for the last TREND_DAYS days.
 * Daily credits = today's running total minus yesterday's running total.
 * When the cycle resets between two days, the running total starts again
 * from zero, so that day's credits are simply the new running total.
 * Days without a snapshot are null (drawn as a gap).
 */
async function buildTrends(ids) {
  const days = [];
  for (let i = TREND_DAYS; i >= 0; i -= 1) days.push(dayKey(-i)); // +1 day for the first diff
  const snaps = await Promise.all(days.map((d) => loadPersonDay(d)));

  const trends = {};
  for (const id of ids) {
    const series = [];
    for (let i = 1; i < snaps.length; i += 1) {
      const prev = snaps[i - 1];
      const cur = snaps[i];
      if (!cur) {
        series.push(null);
        continue;
      }
      const now = cur.usage.get(id) || 0;
      if (!prev) {
        series.push(null);
        continue;
      }
      const sameCycle = String(prev.resetDate) === String(cur.resetDate);
      const before = sameCycle ? prev.usage.get(id) || 0 : 0;
      series.push(Math.max(0, now - before));
    }
    trends[id] = series;
  }
  return { days: days.slice(1), trends };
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

// Feature names arrive as written in the CSV export ("Unknown" when blank).
// Machine-style names such as "rovo_chat" are turned into "Rovo chat".
function featureLabel(id) {
  const s = String(id || "Unknown").trim();
  if (/[_-]/.test(s) && !/\s/.test(s)) {
    return s.replace(/[_-]+/g, " ").replace(/^\w/, (c) => c.toUpperCase());
  }
  return s;
}

function cycleStartFromReset(resetDate) {
  const d = new Date(resetDate);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return d.toISOString().slice(0, 10);
}

// ---------- resolvers (all gated) ----------
resolver.define("getRole", async ({ context }) => {
  const roles = await rolesOf(context.accountId);
  return { ...roles, configured: !!(await kvs.get(ORG_ID_KEY)) };
});

resolver.define("getRovoMeter", async ({ context }) => {
  if (!(await canView(context.accountId))) return { denied: true };
  const cfg = await getOrgConfig();
  if (!cfg) return { notConfigured: true };
  const data = await fetchMeter(cfg);
  await saveSnapshot(data);
  return data;
});

// Returns one end-of-day snapshot per day for the last HISTORY_DAYS days.
// 70 days covers the current cycle AND the previous one, which the page
// uses for "vs last cycle" and the weekly pattern. The reads run in
// parallel so the extra days don't slow the page down.
const HISTORY_DAYS = 70;

resolver.define("getHistory", async ({ context }) => {
  if (!(await canView(context.accountId))) return { denied: true };
  const dates = [];
  for (let i = HISTORY_DAYS - 1; i >= 0; i -= 1) {
    dates.push(dayKey(-i));
  }
  const records = await Promise.all(dates.map((d) => kvs.get(`day:${d}`)));
  const days = [];
  records.forEach((rec, i) => {
    if (rec) days.push({ day: dates[i], ...rec });
  });
  return days;
});

resolver.define("getActors", async ({ context }) => {
  if (!(await canView(context.accountId))) return { denied: true };
  let usage = await kvs.get("usage:latest");
  if (!usage) {
    const cfg = await getOrgConfig();
    if (!cfg) return { notConfigured: true };
    const { meter } = await fetchMeter(cfg);
    await syncUsage(meter, cfg);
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

  // Daily credits per person for the trend line in the People table.
  // Each row gets `trend`: TREND_DAYS numbers (or null for missing days).
  const { days: trendDays, trends } = await buildTrends(rows.map((r) => r.id));
  for (const r of rows) r.trend = trends[r.id];

  const sumUsers = rows.reduce((t, r) => t + r.usage, 0);
  const orgTotal = today?.used ?? null;
  return {
    at: usage?.at,
    trendDays,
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
  const cfg = await getOrgConfig();
  if (!cfg) throw new Error("Connect your organization in Setup first");
  if (p.orgId !== cfg.orgId)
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

/*
 * Groups export rows ([person, agent, feature, day, credits, runs]) into
 * the totals the page shows: per agent (with who ran it), per person
 * (which agents they used) and per Rovo feature. Shared by the
 * "this cycle" view (getAgentData) and the 60/90-day view (getRangeData).
 */
function aggregateEntries(entries, { agentNames, seen, personName }) {
  const agents = new Map();
  const users = {};
  // Feature totals: feature -> { credits, runs, people:Set, byAgent:Map }
  const features = new Map();
  for (const e of entries) {
    const [person, agent, feature, , credits, runs] = e;

    const f = features.get(feature) || {
      credits: 0,
      runs: 0,
      people: new Set(),
      byAgent: new Map(),
    };
    f.credits += credits;
    f.runs += runs;
    f.people.add(person);
    f.byAgent.set(agent, (f.byAgent.get(agent) || 0) + credits);
    features.set(feature, f);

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

  // Credits by Rovo feature (Chat, Search, agents, ...), with the top
  // three agents that used each feature.
  const featureRows = [...features.entries()]
    .map(([id, f]) => ({
      id,
      name: featureLabel(id),
      credits: f.credits,
      runs: f.runs,
      people: f.people.size,
      topAgents: [...f.byAgent.entries()]
        .sort((x, y) => y[1] - x[1])
        .slice(0, 3)
        .map(([aid, credits]) => ({
          id: aid,
          name: agentLabel(aid, agentNames).name,
          credits,
        })),
    }))
    .sort((x, y) => y.credits - x.credits);

  return { agentRows, userAgents, featureRows };
}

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

  const { agentRows, userAgents, featureRows } = aggregateEntries(entries, {
    agentNames,
    seen,
    personName,
  });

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
    features: featureRows,
  };
});

// =====================================================================
// Last 60 / 90 days, from uploaded usage exports
// ---------------------------------------------------------------------
// The Meters API only knows the current cycle, so the last 60 or 90
// days come
// from the CSV exports admins upload. Exports are stored per billing
// cycle; this loads every stored cycle that overlaps the window, keeps
// the rows whose day falls inside it, and returns people, agents,
// features and daily totals for that window, plus which days the
// exports actually cover (so the page can say when data is missing).
// =====================================================================
const RANGE_DAYS = Object.freeze([60, 90]);

resolver.define("getRangeData", async ({ payload, context }) => {
  if (!(await canView(context.accountId))) return { denied: true };
  const days = Number(payload?.days);
  if (!RANGE_DAYS.includes(days)) throw new Error("Choose 60 or 90 days");

  const from = dayKey(-(days - 1));
  const to = dayKey(0);
  const meta = await kvs.get("csv:meta");
  // A cycle that started up to ~31 days before `from` can still hold days in the window.
  const earliestCycle = dayKey(-(days + 31));
  const cycles = Object.keys(meta?.cycles || {})
    .filter((c) => c >= earliestCycle && c <= to)
    .sort();
  if (!cycles.length) return { empty: true, days, from, to };

  // Load all parts of all overlapping cycles in parallel.
  const keys = [];
  for (const c of cycles)
    for (let i = 0; i < meta.cycles[c].parts; i += 1)
      keys.push({ cycle: c, key: `csv:${c}:${i}` });
  const parts = await Promise.all(keys.map((k) => kvs.get(k.key)));
  const entries = [];
  const perCycle = new Map(); // cycle start -> credits inside the window
  parts.forEach((part, i) => {
    for (const e of part || []) {
      if (e[3] < from || e[3] > to) continue;
      entries.push(e);
      perCycle.set(keys[i].cycle, (perCycle.get(keys[i].cycle) || 0) + e[4]);
    }
  });
  if (!entries.length) return { empty: true, days, from, to };

  // One row per billing cycle that has data in the window. A cycle runs
  // from its start date to the same day next month. `inWindow` is false
  // when part of the cycle falls outside the chosen period.
  const cycleRows = [...perCycle.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([start, credits]) => {
      const end = new Date(`${start}T00:00:00Z`);
      end.setUTCMonth(end.getUTCMonth() + 1);
      const endDay = end.toISOString().slice(0, 10);
      return {
        start,
        end: endDay,
        credits,
        current: start <= to && endDay > to,
        inWindow: start >= from && endDay <= to,
      };
    });

  const seen = (await kvs.get("agents:seen")) || {};
  const dir = await loadDirectory();
  const uploadedNames = await kvs.get("agents:names");
  const agentNames = {
    ...(uploadedNames?.names || {}),
    ...agentNamesFromDirectory(dir),
  };
  const byId = new Map(dir.map((u) => [u.id, u]));
  const personName = (id) =>
    byId.get(id)?.name || `Unknown user (${id.slice(0, 12)}…)`;

  const { agentRows, userAgents, featureRows } = aggregateEntries(entries, {
    agentNames,
    seen,
    personName,
  });

  // Daily totals for the chart, and per-person totals with a weekly trend.
  const weeks = Math.ceil(days / 7);
  const fromMs = Date.parse(`${from}T00:00:00Z`);
  const weekOf = (day) =>
    Math.floor((Date.parse(`${day}T00:00:00Z`) - fromMs) / (7 * DAY_MS));
  const daily = new Map();
  const people = new Map();
  let firstDay = to;
  let lastDay = from;
  let total = 0;
  let runs = 0;
  for (const [person, agent, , day, credits, r] of entries) {
    daily.set(day, (daily.get(day) || 0) + credits);
    const p = people.get(person) || {
      credits: 0,
      runs: 0,
      agents: new Set(),
      weekly: Array(weeks).fill(0),
    };
    p.credits += credits;
    p.runs += r;
    p.agents.add(agent);
    p.weekly[Math.min(weeks - 1, weekOf(day))] += credits;
    people.set(person, p);
    total += credits;
    runs += r;
    if (day < firstDay) firstDay = day;
    if (day > lastDay) lastDay = day;
  }

  const dailyRows = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    const d = dayKey(-i);
    // Inside the covered span a missing day means zero usage;
    // outside it, the exports simply don't reach that day (null).
    const covered = d >= firstDay && d <= lastDay;
    dailyRows.push({ day: d, credits: covered ? daily.get(d) || 0 : null });
  }

  const rows = [...people.entries()]
    .map(([id, p]) => {
      const u = byId.get(id);
      return {
        id,
        name: u?.name || `Unknown user (${id.slice(0, 12)}…)`,
        email: u?.email || "",
        status: u?.status || "unknown",
        usage: p.credits,
        runs: p.runs,
        agents: p.agents.size,
        trend: p.weekly,
      };
    })
    .sort((a, b) => b.usage - a.usage);

  return {
    days,
    from,
    to,
    coverage: {
      from: firstDay,
      to: lastDay,
      days:
        Math.round((Date.parse(lastDay) - Date.parse(firstDay)) / DAY_MS) + 1,
    },
    total,
    runs,
    cycles: cycleRows,
    daily: dailyRows,
    rows,
    agents: agentRows,
    userAgents,
    features: featureRows,
    uploadedAt: meta.lastUpload?.at,
    latestDate: meta.lastUpload?.latestDate,
  };
});

// =====================================================================
// Usage alerts (email through Jira's own notification email)
// ---------------------------------------------------------------------
// Forge apps can't send email directly. Jira's "Send notification for
// issue" API (POST /rest/api/3/issue/{key}/notify) emails a message
// ABOUT an issue to chosen recipients. An admin picks one issue
// (for example "OPS-12 Rovo usage alerts") and the app sends alerts
// about it to:
//   - the admin group (rovo-usage-admins), and/or
//   - the viewer group (rovo-usage-viewers), and/or
//   - anyone watching that issue (so people can opt in by watching).
// Needs the "send:notification:jira" scope in manifest.yml.
//
// Storage:
//   "alerts:config" -> settings chosen in the Admin tab
//   "alerts:state"  -> which alerts were already sent this cycle + a log
// Each alert is sent at most once per billing cycle.
// =====================================================================
const ALERT_THRESHOLDS = Object.freeze([50, 80, 90, 100]);
const ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]{0,49}-\d{1,9}$/;
const ALERT_LOG_SIZE = 20;
const FORECAST_MIN_DAYS = 3; // don't forecast-alert in the first days of a cycle

const DEFAULT_ALERT_CONFIG = Object.freeze({
  enabled: false,
  issueKey: "",
  thresholds: [80, 100],
  forecast: true,
  recipients: { admins: true, viewers: false, watchers: true },
});

const adminGroup = () => ADMIN_GROUP;
const viewerGroup = () => VIEWER_GROUP;

async function loadAlertConfig() {
  const saved = (await kvs.get("alerts:config")) || {};
  return {
    ...DEFAULT_ALERT_CONFIG,
    ...saved,
    recipients: {
      ...DEFAULT_ALERT_CONFIG.recipients,
      ...(saved.recipients || {}),
    },
  };
}

// Checks and cleans settings sent from the Admin tab. Throws on bad input.
function cleanAlertConfig(p) {
  const issueKey = String(p?.issueKey || "")
    .trim()
    .toUpperCase();
  if (issueKey && !ISSUE_KEY_RE.test(issueKey))
    throw new Error("Enter an issue key such as OPS-12");
  const thresholds = [...new Set((p?.thresholds || []).map(Number))]
    .filter((t) => ALERT_THRESHOLDS.includes(t))
    .sort((a, b) => a - b);
  const recipients = {
    admins: !!p?.recipients?.admins,
    viewers: !!p?.recipients?.viewers,
    watchers: !!p?.recipients?.watchers,
  };
  const enabled = !!p?.enabled;
  if (enabled && !issueKey)
    throw new Error("Add a Jira issue key before turning alerts on");
  if (
    enabled &&
    !recipients.admins &&
    !recipients.viewers &&
    !recipients.watchers
  )
    throw new Error("Choose at least one group of people to email");
  return { enabled, issueKey, thresholds, forecast: !!p?.forecast, recipients };
}

// Escapes text placed inside the HTML version of the email.
function escapeHtml(s) {
  return String(s).replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
}

// Sends one email through Jira. Returns { ok } or { ok:false, error }.
async function sendAlertEmail(config, subject, lines) {
  const groups = [];
  if (config.recipients.admins) groups.push({ name: adminGroup() });
  if (config.recipients.viewers) groups.push({ name: viewerGroup() });
  const body = {
    subject,
    textBody: lines.join("\n\n"),
    htmlBody: lines.map((l) => `<p>${escapeHtml(l)}</p>`).join(""),
    to: {
      reporter: false,
      assignee: false,
      voters: false,
      watchers: !!config.recipients.watchers,
      groups,
    },
  };
  const res = await asApp().requestJira(
    route`/rest/api/3/issue/${config.issueKey}/notify`,
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    },
  );
  if (res.ok) return { ok: true };
  // Turn Jira's status into advice an admin can act on.
  const hint =
    res.status === 404
      ? `Issue ${config.issueKey} wasn't found, or the app can't see its project.`
      : res.status === 403
        ? "Jira refused the email. Check that the app can browse the issue's project and that Jira email notifications are on."
        : res.status === 429
          ? "Jira is rate-limiting requests. The app will try again next hour."
          : `Jira returned ${res.status}.`;
  return { ok: false, error: hint };
}

// Works out the numbers every alert email needs, from the live meter.
function alertNumbers({ meter, summary }) {
  const s = summary?.data ?? summary ?? {};
  const used = s.usage?.total ?? 0;
  const allowance = s.allowance?.total ?? 0;
  const end = new Date(meter.resetDate);
  const start = new Date(end);
  start.setUTCMonth(start.getUTCMonth() - 1);
  const total = Math.max(1, Math.round((end - start) / DAY_MS));
  const elapsed = Math.min(total, Math.max(0, (Date.now() - start) / DAY_MS));
  const perDay = elapsed > 0.5 ? used / elapsed : used;
  const forecast = Math.round(perDay * total);
  const runOut =
    perDay > 0 && used < allowance
      ? new Date(Date.now() + ((allowance - used) / perDay) * DAY_MS)
      : null;
  return {
    used,
    allowance,
    pct: allowance > 0 ? (used / allowance) * 100 : 0,
    forecast,
    forecastPct: allowance > 0 ? (forecast / allowance) * 100 : 0,
    perDay,
    elapsed,
    resetDate: meter.resetDate,
    reset: end,
    runOut,
  };
}

const fmt = (n) => Math.round(n).toLocaleString("en-US");
const fmtDate = (d) =>
  d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });

function thresholdEmail(t, n) {
  const subject =
    t >= 100
      ? "Rovo credits: this cycle's allowance is used up"
      : `Rovo credits: ${t}% of this cycle's allowance used`;
  const lines = [
    `${fmt(n.used)} of ${fmt(n.allowance)} Rovo credits are used (${Math.round(n.pct)}%). The allowance resets on ${fmtDate(n.reset)}.`,
    t >= 100
      ? "Usage beyond the allowance is billed at $0.01 per credit when pay-as-you-go is on."
      : `At the current pace of about ${fmt(n.perDay)} credits a day, usage should reach ${fmt(n.forecast)} (${Math.round(n.forecastPct)}%) by the reset.`,
    "Open the Rovo usage page in Jira (Apps menu) for details by person and agent.",
  ];
  return { subject, lines };
}

function forecastEmail(n) {
  return {
    subject: `Rovo credits: allowance likely to run out around ${fmtDate(n.runOut)}`,
    lines: [
      `At about ${fmt(n.perDay)} credits a day, the allowance of ${fmt(n.allowance)} runs out around ${fmtDate(n.runOut)}, before the reset on ${fmtDate(n.reset)}.`,
      `${fmt(n.used)} credits (${Math.round(n.pct)}%) are used so far. Expected by the reset: ${fmt(n.forecast)} (${Math.round(n.forecastPct)}%).`,
      "Open the Rovo usage page in Jira (Apps menu) to see who and which agents are using the most.",
    ],
  };
}

/*
 * Runs every hour from the snapshot trigger. Sends any alert whose
 * condition is now true and that hasn't been sent this cycle. If usage
 * jumps past several thresholds at once, only the highest is emailed,
 * and the lower ones are marked as sent so they don't follow later.
 */
async function checkAlerts(meterData) {
  const config = await loadAlertConfig();
  if (!config.enabled || !config.issueKey) return;
  const n = alertNumbers(meterData);
  let state = (await kvs.get("alerts:state")) || { sent: {}, log: [] };
  if (String(state.resetDate) !== String(n.resetDate)) {
    state = { resetDate: n.resetDate, sent: {}, log: state.log || [] };
  }

  const due = config.thresholds.filter((t) => n.pct >= t && !state.sent[t]);
  const toSend = [];
  if (due.length) {
    const top = Math.max(...due);
    toSend.push({
      key: String(top),
      type: "threshold",
      ...thresholdEmail(top, n),
    });
    for (const t of due) state.sent[t] = new Date().toISOString();
  }
  if (
    config.forecast &&
    !state.sent.forecast &&
    n.forecastPct >= 100 &&
    n.pct < 100 &&
    n.runOut &&
    n.elapsed >= FORECAST_MIN_DAYS
  ) {
    toSend.push({ key: "forecast", type: "forecast", ...forecastEmail(n) });
  }

  for (const a of toSend) {
    const r = await sendAlertEmail(config, a.subject, a.lines);
    if (a.type === "forecast" && r.ok)
      state.sent.forecast = new Date().toISOString();
    if (!r.ok && a.type === "threshold") {
      // Let the threshold alert try again next hour.
      for (const t of due) delete state.sent[t];
    }
    state.log = [
      {
        at: new Date().toISOString(),
        subject: a.subject,
        ok: r.ok,
        error: r.error || null,
      },
      ...(state.log || []),
    ].slice(0, ALERT_LOG_SIZE);
    console.log(`alert ${a.key}: ${r.ok ? "sent" : "failed"}`);
  }
  await kvs.set("alerts:state", state);
}

resolver.define("getAlertSettings", async ({ context }) => {
  if (!(await canAdmin(context.accountId))) return { denied: true };
  return {
    config: await loadAlertConfig(),
    state: (await kvs.get("alerts:state")) || { sent: {}, log: [] },
    groups: { admins: adminGroup(), viewers: viewerGroup() },
    thresholdOptions: ALERT_THRESHOLDS,
  };
});

resolver.define("saveAlertSettings", async ({ payload, context }) => {
  if (!(await canAdmin(context.accountId))) return { denied: true };
  const config = cleanAlertConfig(payload);
  await kvs.set("alerts:config", config);
  console.log(`alert settings saved (enabled: ${config.enabled})`);
  return { ok: true, config };
});

resolver.define("sendTestAlert", async ({ payload, context }) => {
  if (!(await canAdmin(context.accountId))) return { denied: true };
  // Test with the settings on screen, even if they aren't saved yet.
  const config = cleanAlertConfig({ ...payload, enabled: false });
  if (!config.issueKey)
    return { ok: false, error: "Add a Jira issue key first." };
  if (
    !config.recipients.admins &&
    !config.recipients.viewers &&
    !config.recipients.watchers
  )
    return {
      ok: false,
      error: "Choose at least one group of people to email.",
    };
  const cfg = await getOrgConfig();
  if (!cfg)
    return { ok: false, error: "Connect your organization in Setup first." };
  const n = alertNumbers(await fetchMeter(cfg));
  const r = await sendAlertEmail(config, "Rovo credits: test alert", [
    "This is a test of Rovo usage alerts. If you can read this, alerts will reach you.",
    `Right now ${fmt(n.used)} of ${fmt(n.allowance)} credits are used (${Math.round(n.pct)}%).`,
  ]);
  const state = (await kvs.get("alerts:state")) || { sent: {}, log: [] };
  state.log = [
    {
      at: new Date().toISOString(),
      subject: "Test alert",
      ok: r.ok,
      error: r.error || null,
    },
    ...(state.log || []),
  ].slice(0, ALERT_LOG_SIZE);
  await kvs.set("alerts:state", state);
  return r;
});

// =====================================================================
// Setup: connect / check / disconnect the organization
// =====================================================================

// Every key this app stores about an organization's usage. Cleared when
// the installation switches to a different organization or disconnects
// with "also delete data", so numbers from two orgs never mix.
const ORG_DATA_PREFIXES = Object.freeze([
  "day:",
  "uday:",
  "dir:",
  "usage:",
  "csv:",
  "agents:",
  "alerts:state",
]);

async function wipeOrgData() {
  let deleted = 0;
  for (const prefix of ORG_DATA_PREFIXES) {
    // Delete page by page; deleted keys drop out of the next query.
    for (let round = 0; round < 200; round += 1) {
      const page = await kvs
        .query()
        .where("key", WhereConditions.beginsWith(prefix))
        .limit(100)
        .getMany();
      if (!page.results.length) break;
      await Promise.all(page.results.map((r) => kvs.delete(r.key)));
      deleted += page.results.length;
    }
  }
  console.log(`org data cleared: ${deleted} keys`); // count only
}

resolver.define("getConnectionStatus", async ({ context }) => {
  const roles = await rolesOf(context.accountId);
  if (!roles.setup) return { denied: true };
  const meta = (await kvs.get(ORG_META_KEY)) || null;
  const configured = !!(await getOrgConfig());
  const [usage, dirMeta, groups] = await Promise.all([
    kvs.get("usage:latest"),
    kvs.get("dir:meta"),
    Promise.all([groupStatus(ADMIN_GROUP), groupStatus(VIEWER_GROUP)]),
  ]);
  return {
    configured,
    orgId: configured ? meta?.orgId || (await kvs.get(ORG_ID_KEY)) : null,
    connectedAt: meta?.connectedAt || null,
    lastUsageSync: usage?.at || null,
    lastDirectorySync: dirMeta?.at || null,
    people: dirMeta?.count ?? null,
    groups,
    you: roles,
  };
});

// Tests the org ID + key with ONE read-only call, and saves them only if it works.
resolver.define("saveOrgConnection", async ({ payload, context }) => {
  if (!(await canSetup(context.accountId))) return { denied: true };
  const orgId = String(payload?.orgId || "").trim();
  const apiKey = String(payload?.apiKey || "").trim();
  if (!ORG_ID_RE.test(orgId))
    return {
      ok: false,
      error:
        "That doesn't look like an organization ID. Copy it from Atlassian Administration → Settings → API keys.",
    };
  if (!API_KEY_RE.test(apiKey))
    return {
      ok: false,
      error: "That doesn't look like an organization API key.",
    };

  const cfg = { orgId, apiKey };
  let meter;
  try {
    const meters = await get(cfg, "/meters?key=rovo-credits");
    meter = meters?.data?.[0];
  } catch (e) {
    return { ok: false, error: connectionHint(e.message) };
  }
  if (!meter?.id)
    return {
      ok: false,
      error:
        "The key works, but this organization has no Rovo credits meter yet.",
    };

  // Switching to a different organization: clear the old org's numbers first.
  const previous = await kvs.get(ORG_META_KEY);
  if (previous?.orgId && previous.orgId !== orgId) await wipeOrgData();

  await kvs.set(ORG_ID_KEY, orgId);
  await kvs.setSecret(ORG_SECRET_KEY, apiKey);
  await kvs.set(ORG_META_KEY, {
    orgId,
    connectedAt: new Date().toISOString(),
    connectedBy: context.accountId,
  });
  console.log("organization connected"); // never log the ID or key

  // Save today's totals right away so the dashboard isn't empty.
  // People and history fill in on the first page load / hourly run.
  try {
    const summary = await get(cfg, `/meters/${meter.id}/summary`);
    await saveSnapshot({ meter, summary });
  } catch (e) {
    console.log("first snapshot failed; the hourly run will retry");
  }
  return { ok: true };
});

// Removes the key. With { deleteData: true } also clears all stored usage.
resolver.define("removeOrgConnection", async ({ payload, context }) => {
  if (!(await canSetup(context.accountId))) return { denied: true };
  await kvs.deleteSecret(ORG_SECRET_KEY);
  await kvs.delete(ORG_ID_KEY);
  await kvs.delete(ORG_META_KEY);
  if (payload?.deleteData) await wipeOrgData();
  console.log("organization disconnected");
  return { ok: true };
});

export const handler = resolver.getDefinitions();

// Hourly: org total + per-user usage. Runs as the app; returns nothing to anyone.
export const snapshot = async () => {
  const cfg = await getOrgConfig();
  if (!cfg) {
    console.log("snapshot skipped: organization not connected yet");
    return;
  }
  const data = await fetchMeter(cfg);
  await saveSnapshot(data);
  await syncUsage(data.meter, cfg);
  // Alerts must never break the snapshot, so errors are only logged.
  try {
    await checkAlerts(data);
  } catch (e) {
    console.log(`alert check failed: ${e.message}`);
  }
};

// Daily: refresh people from the org directory.
export const directory = async () => {
  const cfg = await getOrgConfig();
  if (!cfg) {
    console.log("directory sync skipped: organization not connected yet");
    return;
  }
  await syncDirectory(cfg);
};
