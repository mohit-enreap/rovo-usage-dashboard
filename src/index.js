import Resolver from "@forge/resolver";
import { asUser, route, privacy } from "@forge/api";
import { kvs, WhereConditions } from "@forge/kvs";
import { createHash, randomBytes } from "crypto";

// =====================================================================
// Rovo usage, v1 (CSV only)
// ---------------------------------------------------------------------
// Everything shown comes from two files an admin uploads:
//   1. the Rovo credits usage export (Atlassian Administration → Usage →
//      Meters → Rovo credits → Export data), parsed in the browser and
//      reduced to daily totals per person, agent and feature;
//   2. optionally, the users export, from which only agent names and the
//      names of people found in the usage data are kept.
// From the users export, the app keeps agent names and the display names
// of people who appear in the usage data. It never stores emails or API
// keys, and it makes no calls outside Atlassian.
// =====================================================================

const resolver = new Resolver();

// ---------- access: two groups, matched by exact name ----------
// rovo-usage-viewers -> dashboard
// rovo-usage-admins  -> dashboard + Admin tab
// No other group gives access, so an organization admin must create the
// groups in Atlassian Administration before anyone can use the app.
const ADMIN_GROUP = "rovo-usage-admins";
const VIEWER_GROUP = "rovo-usage-viewers";

// Reads the caller's own groups. Errors propagate (fail closed); Forge
// turns a missing user consent into its "Allow access" prompt.
async function rolesOfCaller() {
  const res = await asUser().requestJira(
    route`/rest/api/3/myself?expand=groups`,
    { headers: { Accept: "application/json" } },
  );
  if (!res.ok) {
    console.log(`role check failed: ${res.status}`);
    return { viewer: false, admin: false };
  }
  const me = await res.json();
  const names = (me?.groups?.items || []).map((g) => g.name);
  const admin = names.includes(ADMIN_GROUP);
  return { admin, viewer: admin || names.includes(VIEWER_GROUP) };
}

// ---------- settings ----------
const SETTINGS_KEY = "settings";
const VIEW_MODES = Object.freeze(["names", "pseudonyms", "totals"]);
const DEFAULT_SETTINGS = Object.freeze({
  viewerMode: "totals", // least revealing until an admin chooses otherwise
  allowance: null, // credits per cycle, optional
  cycleDay: 1, // day of the month the billing cycle starts (UTC)
  acknowledgedAt: null,
});

async function getSettings() {
  return { ...DEFAULT_SETTINGS, ...((await kvs.get(SETTINGS_KEY)) || {}) };
}

// Per-installation secret used to turn account IDs into stable pseudonyms.
async function pseudonymSalt() {
  let salt = await kvs.getSecret("pseudonym:salt");
  if (!salt) {
    salt = randomBytes(16).toString("hex");
    await kvs.setSecret("pseudonym:salt", salt);
  }
  return salt;
}

// ---------- validation ----------
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const ACCOUNT_ID_RE = /^[A-Za-z0-9:_-]{1,128}$/;
const AGENT_UUID_RE = /^[0-9a-f-]{36}$/;
const ORG_ID_RE = /^[0-9a-z][0-9a-z-]{7,63}$/i;
const MAX_PART = 500;
const MAX_PARTS = 200;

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
        ACCOUNT_ID_RE.test(e[0]) &&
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

// ---------- dates ----------
const DAY_MS = 86400000;
const today = () => new Date().toISOString().slice(0, 10);
const addDays = (day, n) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS)
    .toISOString()
    .slice(0, 10);

// ---------- labels ----------
const BUILT_IN_NAMES = Object.freeze({
  twg: "Teamwork Graph",
  rovo_expert_agent: "Rovo expert agent",
  ops_guide_agent: "Ops guide agent",
  content_reviewer_agent: "Content reviewer",
  transcript_insights_reporter_agent: "Transcript insights reporter",
  jira_intelligent_triage_agent: "Jira intelligent triage",
  team_recap_agent: "Team recap",
  jira_delivery_agent: "Jira delivery",
  "rovo-space-creation": "Rovo space creation",
  "in-product-user-triggered": "In-product (user triggered)",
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
      name: id.replace(/[_-]+/g, " ").replace(/^\w/, (c) => c.toUpperCase()),
      named: true,
    };
  }
  return { name: `Agent ${id.slice(0, 8)}…`, named: false };
}

function featureLabel(id) {
  const s = String(id || "Unknown").trim();
  if (/[_-]/.test(s) && !/\s/.test(s)) {
    return s.replace(/[_-]+/g, " ").replace(/^\w/, (c) => c.toUpperCase());
  }
  return s;
}

// ---------- stored exports ----------
// "csv:meta"            -> { orgId, cycles: { [start]: { parts, total, rows, partial, uploadedAt } }, lastUpload }
// "csv:{start}:{part}"  -> [[personId, agentId, feature, day, credits, runs], ...]
async function loadEntries(meta, cycles) {
  const keys = [];
  for (const c of cycles)
    for (let i = 0; i < meta.cycles[c].parts; i += 1)
      keys.push({ cycle: c, key: `csv:${c}:${i}` });
  const parts = await Promise.all(keys.map((k) => kvs.get(k.key)));
  return keys.map((k, i) => ({ ...k, entries: parts[i] || [] }));
}

// Totals per agent (with who ran it), per person and per feature.
function aggregateEntries(entries, { agentNames, seen }) {
  const agents = new Map();
  const users = {};
  const features = new Map();
  for (const [person, agent, feature, , credits, runs] of entries) {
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
        .map(([pid, v]) => ({ id: pid, credits: v.credits, runs: v.runs }))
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

// ---------- names from the users export ----------
// "agents:names"     -> { at, count, names: { agentId: name } }
// "names:meta"       -> { at, count, parts }
// "names:people:{n}" -> { accountId: displayName }
const PEOPLE_PART = 1500;
const MAX_PEOPLE = 30000;

async function loadPeopleNames() {
  const meta = await kvs.get("names:meta");
  if (!meta?.parts) return {};
  const parts = await Promise.all(
    Array.from({ length: meta.parts }, (_, i) => kvs.get(`names:people:${i}`)),
  );
  return Object.assign({}, ...parts.map((p) => p || {}));
}

async function savePeopleNames(names) {
  const ids = Object.keys(names);
  const old = (await kvs.get("names:meta"))?.parts || 0;
  const parts = Math.ceil(ids.length / PEOPLE_PART);
  for (let i = 0; i < parts; i += 1) {
    const chunk = {};
    for (const id of ids.slice(i * PEOPLE_PART, (i + 1) * PEOPLE_PART))
      chunk[id] = names[id];
    await kvs.set(`names:people:${i}`, chunk);
  }
  for (let i = parts; i < old; i += 1) await kvs.delete(`names:people:${i}`);
  await kvs.set("names:meta", {
    at: new Date().toISOString(),
    count: ids.length,
    parts,
  });
  return ids.length;
}

async function usagePersonIds() {
  const meta = await kvs.get("csv:meta");
  const cycles = Object.keys(meta?.cycles || {});
  if (!cycles.length) return [];
  const ids = new Set();
  for (const part of await loadEntries(meta, cycles))
    for (const e of part.entries) ids.add(e[0]);
  return [...ids];
}

// Hides people according to the admin's "Viewers see" setting.
// Names are only attached for admins and in "names" mode (see getRangeData).
async function applyViewerMode(data, mode, isAdmin) {
  if (isAdmin || mode === "names") return { ...data, people: "names" };
  if (mode === "totals") {
    return {
      ...data,
      people: "hidden",
      rows: [],
      userAgents: {},
      agents: data.agents.map((a) => ({ ...a, users: [] })),
    };
  }
  const salt = await pseudonymSalt();
  const alias = (id) =>
    `p-${createHash("sha256").update(`${salt}:${id}`).digest("hex").slice(0, 10)}`;
  const userAgents = {};
  for (const [id, list] of Object.entries(data.userAgents))
    userAgents[alias(id)] = list;
  return {
    ...data,
    people: "pseudonyms",
    rows: data.rows.map((r) => ({ ...r, id: alias(r.id) })),
    userAgents,
    agents: data.agents.map((a) => ({
      ...a,
      users: a.users.map((u) => ({ ...u, id: alias(u.id) })),
    })),
  };
}

// ---------- resolvers ----------
resolver.define("getRole", async () => rolesOfCaller());

// Settings, upload status and agent-name status for the page.
resolver.define("getStatus", async () => {
  const role = await rolesOfCaller();
  if (!role.viewer) return { denied: true };
  const [settings, meta, names, people, savedSettings] = await Promise.all([
    getSettings(),
    kvs.get("csv:meta"),
    kvs.get("agents:names"),
    kvs.get("names:meta"),
    kvs.get(SETTINGS_KEY),
  ]);
  return {
    role,
    settings: {
      viewerMode: settings.viewerMode,
      allowance: settings.allowance,
      cycleDay: settings.cycleDay,
      acknowledged: !!settings.acknowledgedAt,
      saved: !!savedSettings,
    },
    exports: meta
      ? {
          cycles: Object.keys(meta.cycles || {}).length,
          lastUpload: meta.lastUpload || null,
        }
      : null,
    agentNames: names ? { at: names.at, count: names.count } : null,
    peopleNames: people ? { at: people.at, count: people.count } : null,
  };
});

resolver.define("saveSettings", async ({ payload }) => {
  const role = await rolesOfCaller();
  if (!role.admin) return { denied: true };
  const p = payload || {};
  const current = await getSettings();
  const next = { ...current };

  if (p.viewerMode !== undefined) {
    if (!VIEW_MODES.includes(p.viewerMode))
      throw new Error("Invalid viewer setting");
    if (p.viewerMode === "names" && !p.acknowledge && !current.acknowledgedAt)
      throw new Error(
        "Confirm that people in the viewer group may see each person's usage",
      );
    next.viewerMode = p.viewerMode;
    if (p.viewerMode === "names" && p.acknowledge) {
      next.acknowledgedAt = new Date().toISOString();
    }
  }
  if (p.allowance !== undefined) {
    const a =
      p.allowance === null || p.allowance === "" ? null : Number(p.allowance);
    if (a !== null && (!Number.isInteger(a) || a < 0 || a > 1e9))
      throw new Error("Allowance must be a whole number of credits");
    next.allowance = a;
  }
  if (p.cycleDay !== undefined) {
    const d = Number(p.cycleDay);
    if (!Number.isInteger(d) || d < 1 || d > 28)
      throw new Error("Cycle start day must be between 1 and 28");
    next.cycleDay = d;
  }
  await kvs.set(SETTINGS_KEY, next);
  console.log(`settings saved (viewers see: ${next.viewerMode})`);
  return { ok: true };
});

// Checked before any part is saved, so a file from a different organization
// than the saved data never touches it.
resolver.define("checkUsageFile", async ({ payload }) => {
  const role = await rolesOfCaller();
  if (!role.admin) return { denied: true };
  if (!ORG_ID_RE.test(String(payload?.orgId || "")))
    throw new Error("The export has no valid organization ID");
  const meta = await kvs.get("csv:meta");
  if (meta?.orgId && meta.orgId !== payload?.orgId)
    throw new Error(
      "This export is from a different organization than the data already saved. Delete all data in Admin first.",
    );
  return { ok: true };
});

resolver.define("saveCsvPart", async ({ payload }) => {
  const role = await rolesOfCaller();
  if (!role.admin) return { denied: true };
  const { cycle, part, entries } = payload || {};
  if (
    !DAY_RE.test(cycle) ||
    !Number.isInteger(part) ||
    part < 0 ||
    part >= MAX_PARTS ||
    !validEntries(entries)
  ) {
    throw new Error("Invalid upload part");
  }
  await kvs.set(`csv:${cycle}:${part}`, entries);
  return { ok: true };
});

resolver.define("finishCsvUpload", async ({ payload }) => {
  const role = await rolesOfCaller();
  if (!role.admin) return { denied: true };
  const p = payload || {};
  if (!ORG_ID_RE.test(String(p.orgId || "")))
    throw new Error("The export has no valid organization ID");
  if (!Array.isArray(p.cycles) || !p.cycles.length || p.cycles.length > 12)
    throw new Error("Invalid cycles");

  const meta = (await kvs.get("csv:meta")) || { cycles: {} };
  // All exports must come from the same organization, so numbers never mix.
  if (meta.orgId && meta.orgId !== p.orgId)
    throw new Error(
      "This export is from a different organization. Delete all data in Admin first.",
    );
  meta.orgId = p.orgId;

  for (const c of p.cycles) {
    if (
      !DAY_RE.test(c.cycle) ||
      !Number.isInteger(c.parts) ||
      c.parts < 1 ||
      c.parts > MAX_PARTS
    ) {
      throw new Error("Invalid cycle");
    }
    // Remove leftover parts from an earlier, larger upload of this cycle.
    const old = meta.cycles[c.cycle]?.parts || 0;
    for (let i = c.parts; i < old; i += 1)
      await kvs.delete(`csv:${c.cycle}:${i}`);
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
    `usage export saved: ${p.cycles.length} cycles, ${meta.lastUpload.rowCount} rows`,
  );
  return { ok: true };
});

// Account IDs in the stored usage data, so the admin's browser can keep only
// those people from the users export (everyone else never leaves the browser).
resolver.define("getUsagePersonIds", async () => {
  const role = await rolesOfCaller();
  if (!role.admin) return { denied: true };
  return { ids: await usagePersonIds() };
});

// Agent names and people's display names from the users export. Emails are
// never sent here. People not in the usage data are dropped.
resolver.define("saveNames", async ({ payload }) => {
  const role = await rolesOfCaller();
  if (!role.admin) return { denied: true };
  const agents = Array.isArray(payload?.agents) ? payload.agents : [];
  const people = Array.isArray(payload?.people) ? payload.people : [];
  if (agents.length > 2000 || people.length > MAX_PEOPLE)
    throw new Error("The users export is too large");
  if (!agents.length && !people.length)
    throw new Error("No agents or people found in this file");

  const cleanName = (n) =>
    typeof n === "string" && n.trim() && n.length <= 200 ? n.trim() : null;
  const result = { ok: true };

  // Each upload adds to the names already saved, so the users export and the
  // agents export can be uploaded separately, in any order.
  if (agents.length) {
    const names = { ...((await kvs.get("agents:names"))?.names || {}) };
    for (const a of agents) {
      const name = cleanName(a?.name);
      if (typeof a?.id === "string" && AGENT_UUID_RE.test(a.id) && name)
        names[a.id] = name;
    }
    result.agents = Object.keys(names).length;
    result.agentsAdded = agents.length;
    await kvs.set("agents:names", {
      at: new Date().toISOString(),
      count: result.agents,
      names,
    });
  }

  if (people.length) {
    const inUsage = new Set(await usagePersonIds());
    const names = {};
    // Keep earlier names, but only for people still in the usage data.
    for (const [id, name] of Object.entries(await loadPeopleNames()))
      if (inUsage.has(id)) names[id] = name;
    for (const p of people) {
      const name = cleanName(p?.name);
      if (
        typeof p?.id === "string" &&
        ACCOUNT_ID_RE.test(p.id) &&
        inUsage.has(p.id) &&
        name
      )
        names[p.id] = name;
    }
    result.people = await savePeopleNames(names);
  }
  console.log(
    `names saved: ${result.agents ?? 0} agents, ${result.people ?? 0} people`,
  );
  return result;
});

// The last 30 / 60 / 90 days covered by the uploaded exports. The window
// ends on the latest day in the exports (or today, if that is earlier).
const RANGE_DAYS = Object.freeze([30, 60, 90]);

resolver.define("getRangeData", async ({ payload }) => {
  const role = await rolesOfCaller();
  if (!role.viewer) return { denied: true };
  const days = Number(payload?.days);
  if (!RANGE_DAYS.includes(days)) throw new Error("Choose 30, 60 or 90 days");

  const meta = await kvs.get("csv:meta");
  const latest = String(meta?.lastUpload?.latestDate || "").slice(0, 10);
  const to = DAY_RE.test(latest) && latest < today() ? latest : today();
  const from = addDays(to, -(days - 1));
  const earliestCycle = addDays(from, -31);
  const cycles = Object.keys(meta?.cycles || {})
    .filter((c) => c >= earliestCycle && c <= to)
    .sort();
  if (!cycles.length) return { empty: true, days, from, to };

  const loaded = await loadEntries(meta, cycles);
  const entries = [];
  const perCycle = new Map();
  for (const part of loaded) {
    for (const e of part.entries) {
      if (e[3] < from || e[3] > to) continue;
      entries.push(e);
      perCycle.set(part.cycle, (perCycle.get(part.cycle) || 0) + e[4]);
    }
  }
  if (!entries.length) return { empty: true, days, from, to };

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

  const [seen, uploadedNames, settings] = await Promise.all([
    kvs.get("agents:seen"),
    kvs.get("agents:names"),
    getSettings(),
  ]);
  const { agentRows, userAgents, featureRows } = aggregateEntries(entries, {
    agentNames: uploadedNames?.names || {},
    seen: seen || {},
  });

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
    const d = addDays(to, -i);
    const covered = d >= firstDay && d <= lastDay;
    dailyRows.push({ day: d, credits: covered ? daily.get(d) || 0 : null });
  }

  const rows = [...people.entries()]
    .map(([id, p]) => ({
      id,
      usage: p.credits,
      runs: p.runs,
      agents: p.agents.size,
      trend: p.weekly,
    }))
    .sort((a, b) => b.usage - a.usage);

  // Names go to admins, and to viewers only when the admin chose "Names".
  if (role.admin || settings.viewerMode === "names") {
    const people = await loadPeopleNames();
    for (const r of rows) if (people[r.id]) r.name = people[r.id];
    for (const a of agentRows)
      for (const u of a.users) if (people[u.id]) u.name = people[u.id];
  }

  const data = {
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
    peopleCount: rows.length,
    allowance: settings.allowance,
    cycles: cycleRows,
    daily: dailyRows,
    rows,
    agents: agentRows,
    userAgents,
    features: featureRows,
    uploadedAt: meta.lastUpload?.at,
    latestDate: meta.lastUpload?.latestDate,
  };
  return applyViewerMode(data, settings.viewerMode, role.admin);
});

// ---------- deleting data ----------
const DATA_PREFIXES = Object.freeze(["csv:", "agents:", "names:"]);

async function deleteByPrefixes(prefixes) {
  let deleted = 0;
  for (const prefix of prefixes) {
    for (let round = 0; round < 500; round += 1) {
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
  return deleted;
}

resolver.define("deleteAllData", async () => {
  const role = await rolesOfCaller();
  if (!role.admin) return { denied: true };
  const deleted = await deleteByPrefixes(DATA_PREFIXES);
  console.log(`all usage data deleted: ${deleted} keys`);
  return { ok: true };
});

export const handler = resolver.getDefinitions();

// ---------- personal data reporting (weekly) ----------
// Reports every stored account ID to Atlassian. For accounts reported as
// closed, that person's usage rows are removed from every stored export.
export const reportPersonalData = async () => {
  const meta = await kvs.get("csv:meta");
  const cycles = Object.keys(meta?.cycles || {});
  if (!cycles.length) return;

  const loaded = await loadEntries(meta, cycles);
  const lastSeen = new Map();
  for (const part of loaded) {
    const at = meta.cycles[part.cycle].uploadedAt;
    for (const e of part.entries) {
      const prev = lastSeen.get(e[0]);
      if (!prev || at > prev) lastSeen.set(e[0], at);
    }
  }
  const accounts = [...lastSeen.entries()]
    .filter(([id]) => !id.startsWith("ari:") && id.length >= 10)
    .map(([accountId, updatedAt]) => ({ accountId, updatedAt }));
  if (!accounts.length) return;

  const updates = await privacy.reportPersonalData(accounts);
  const closed = new Set(
    (updates || [])
      .filter((u) => u.status === "closed")
      .map((u) => u.accountId),
  );
  console.log(
    `personal data reported: ${accounts.length} accounts, ${closed.size} closed`,
  );
  if (!closed.size) return;

  const touched = new Set();
  for (const part of loaded) {
    const kept = part.entries.filter((e) => !closed.has(e[0]));
    if (kept.length === part.entries.length) continue;
    touched.add(part.cycle);
    await kvs.set(part.key, kept);
  }
  for (const cycle of touched) {
    const parts = loaded.filter((p) => p.cycle === cycle);
    const all = (await Promise.all(parts.map((p) => kvs.get(p.key)))).flat();
    meta.cycles[cycle].total = all.reduce((t, e) => t + (e?.[4] || 0), 0);
    meta.cycles[cycle].rows = all.length;
  }
  await kvs.set("csv:meta", meta);

  const names = await loadPeopleNames();
  if ([...closed].some((id) => names[id])) {
    for (const id of closed) delete names[id];
    await savePeopleNames(names);
  }
  console.log(`closed accounts removed from ${touched.size} cycles`);
};
