import React, { useCallback, useEffect, useState } from "react";
import { invoke, view } from "@forge/bridge";
import Papa from "papaparse";
import "./App.css";

const PRICE_PER_CREDIT = 0.01;
const DAY = 86400000;
const num = new Intl.NumberFormat("en-US");
const compact = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
});
const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 0,
});

/* ---------------- helpers ---------------- */

function getCycle(resetIso) {
  const end = new Date(resetIso);
  const start = new Date(end);
  start.setUTCMonth(start.getUTCMonth() - 1);
  const now = new Date();
  const total = Math.round((end - start) / DAY);
  const elapsed = Math.min(total, Math.max(0, (now - start) / DAY));
  const left = Math.max(0, Math.ceil((end - now) / DAY));
  return { start, end, total, elapsed, left };
}

function cycleStartFor(iso, anchorDay) {
  const d = new Date(iso);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const dim = (yy, mm) => new Date(Date.UTC(yy, mm + 1, 0)).getUTCDate();
  let start = Date.UTC(y, m, Math.min(anchorDay, dim(y, m)));
  if (start > d.getTime())
    start = Date.UTC(y, m - 1, Math.min(anchorDay, dim(y, m - 1)));
  return new Date(start).toISOString().slice(0, 10);
}

function tone(pct) {
  if (pct >= 100) return "danger";
  if (pct >= 80) return "warning";
  return "ok";
}

function niceMax(v) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  const n = v / p;
  const m = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
  return m * p;
}

function shortDate(iso) {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

function timeOf(d) {
  return d
    ? new Date(d).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : "—";
}

function dateTimeOf(d) {
  return d
    ? new Date(d).toLocaleString([], {
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "—";
}

function KindPill({ kind }) {
  if (!kind || kind === "None") return null;
  return (
    <span className={`kind kind--${kind.replace(/\W/g, "").toLowerCase()}`}>
      {kind}
    </span>
  );
}

function exportLabel(ad) {
  if (!ad || ad.empty) return "";
  return `From CSV export · cycle from ${ad.cycle}${ad.isCurrent ? "" : " (not the current cycle)"} · latest event ${ad.latestDate || "—"} · uploaded ${dateTimeOf(ad.uploadedAt)}`;
}

/* ---------------- overview pieces ---------------- */

function Gauge({ pct, used, allowance }) {
  const r = 78;
  const c = 2 * Math.PI * r;
  const shown = Math.min(pct, 100);
  return (
    <div className={`gauge gauge--${tone(pct)}`}>
      <svg
        viewBox="0 0 200 200"
        role="img"
        aria-label={`${Math.round(pct)}% of allowance used`}
      >
        <circle className="gauge__track" cx="100" cy="100" r={r} />
        <circle
          className="gauge__value"
          cx="100"
          cy="100"
          r={r}
          strokeDasharray={`${(shown / 100) * c} ${c}`}
          transform="rotate(-90 100 100)"
        />
      </svg>
      <div className="gauge__label">
        <span className="gauge__pct">{Math.round(pct)}%</span>
        <span className="gauge__sub">
          {num.format(used)} of {num.format(allowance)}
        </span>
      </div>
    </div>
  );
}

function Stat({ label, value, hint, toneClass }) {
  return (
    <div className="stat">
      <span className="stat__label">{label}</span>
      <span className={`stat__value ${toneClass || ""}`}>{value}</span>
      {hint && <span className="stat__hint">{hint}</span>}
    </div>
  );
}

function HistoryChart({ history, resetDate }) {
  const [hover, setHover] = useState(null);
  const cyc = getCycle(resetDate);
  const byDay = new Map(
    history.filter((h) => h.resetDate === resetDate).map((h) => [h.day, h]),
  );
  const todayIso = new Date().toISOString().slice(0, 10);

  const days = [];
  for (let t = cyc.start.getTime(); t < cyc.end.getTime(); t += DAY)
    days.push(new Date(t).toISOString().slice(0, 10));

  let prev = null;
  const points = days.map((d) => {
    const rec = byDay.get(d);
    if (!rec) {
      prev = null;
      return { day: d, cumulative: null, daily: null };
    }
    const daily = prev != null && rec.used >= prev ? rec.used - prev : null;
    prev = rec.used;
    return { day: d, cumulative: rec.used, daily };
  });

  const recorded = points.filter((p) => p.cumulative != null);
  const firstRecorded = recorded[0]?.day;
  const yD = niceMax(Math.max(0, ...points.map((p) => p.daily || 0)));
  const yC = niceMax(Math.max(0, ...points.map((p) => p.cumulative || 0)));

  const W = 960;
  const H = 280;
  const L = 56;
  const R = 64;
  const T = 16;
  const B = 32;
  const iw = W - L - R;
  const ih = H - T - B;
  const bw = iw / days.length;
  const xMid = (i) => L + i * bw + bw / 2;
  const yDaily = (v) => T + ih - (v / yD) * ih;
  const yCum = (v) => T + ih - (v / yC) * ih;

  let path = "";
  let open = false;
  points.forEach((p, i) => {
    if (p.cumulative == null) {
      open = false;
      return;
    }
    path += `${open ? "L" : "M"}${xMid(i)},${yCum(p.cumulative)} `;
    open = true;
  });

  const todayIdx = days.indexOf(todayIso);
  const hp = hover != null ? points[hover] : null;

  return (
    <section className="card">
      <div className="row">
        <h2>Credits this cycle</h2>
        <div className="legend">
          <span>
            <i className="sw sw--bar" />
            Daily credits
          </span>
          <span>
            <i className="sw sw--line" />
            Cumulative
          </span>
        </div>
      </div>
      {recorded.length < 3 && (
        <p className="note">
          History started {firstRecorded ? shortDate(firstRecorded) : "today"}.
          The Meters API has no past daily data, so a bar is added each day from
          now on.
        </p>
      )}
      <div className="chart">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          role="img"
          aria-label="Daily and cumulative Rovo credits this cycle"
        >
          {[0, 0.5, 1].map((t) => (
            <g key={t}>
              <line
                className="grid"
                x1={L}
                x2={W - R}
                y1={T + ih - t * ih}
                y2={T + ih - t * ih}
              />
              <text
                className="axis"
                x={L - 8}
                y={T + ih - t * ih + 4}
                textAnchor="end"
              >
                {compact.format(yD * t)}
              </text>
              <text
                className="axis axis--cum"
                x={W - R + 8}
                y={T + ih - t * ih + 4}
              >
                {compact.format(yC * t)}
              </text>
            </g>
          ))}
          {points.map((p, i) =>
            p.daily != null ? (
              <rect
                key={p.day}
                className={`bar ${hover === i ? "bar--hover" : ""}`}
                x={L + i * bw + bw * 0.18}
                width={bw * 0.64}
                y={yDaily(p.daily)}
                height={Math.max(1, T + ih - yDaily(p.daily))}
                rx="2"
              />
            ) : null,
          )}
          {path && <path className="cum" d={path} />}
          {points.map((p, i) =>
            p.cumulative != null ? (
              <circle
                key={`c${p.day}`}
                className="cum-dot"
                cx={xMid(i)}
                cy={yCum(p.cumulative)}
                r={hover === i ? 5 : 3}
              />
            ) : null,
          )}
          {todayIdx >= 0 && (
            <g>
              <line
                className="today"
                x1={xMid(todayIdx)}
                x2={xMid(todayIdx)}
                y1={T}
                y2={T + ih}
              />
              <text
                className="axis"
                x={xMid(todayIdx)}
                y={T - 4}
                textAnchor="middle"
              >
                Today
              </text>
            </g>
          )}
          {days.map((d, i) =>
            i % 5 === 0 ? (
              <text
                key={`x${d}`}
                className="axis"
                x={xMid(i)}
                y={H - 8}
                textAnchor="middle"
              >
                {shortDate(d)}
              </text>
            ) : null,
          )}
          {days.map((d, i) => (
            <rect
              key={`h${d}`}
              x={L + i * bw}
              y={T}
              width={bw}
              height={ih}
              fill="transparent"
              onMouseEnter={() => setHover(i)}
              onMouseLeave={() => setHover(null)}
            />
          ))}
        </svg>
        {hp && (
          <div className="tip" style={{ left: `${(xMid(hover) / W) * 100}%` }}>
            <strong>{shortDate(hp.day)}</strong>
            <span>Daily: {hp.daily != null ? num.format(hp.daily) : "—"}</span>
            <span>
              Cumulative:{" "}
              {hp.cumulative != null ? num.format(hp.cumulative) : "—"}
            </span>
          </div>
        )}
      </div>
      <p className="muted small">
        Days run in UTC. Today's bar grows during the day as hourly snapshots
        update.
      </p>
    </section>
  );
}

/* ---------------- agent pieces ---------------- */

function UserAgentBreakdown({ list, agentData, liveUsage }) {
  if (!agentData || agentData.empty) {
    return (
      <p className="muted">
        No agent data yet. An admin uploads the Rovo credits CSV export.
      </p>
    );
  }
  if (!list || !list.length)
    return (
      <p className="muted">No usage for this person in the uploaded export.</p>
    );
  const exportTotal = list.reduce((t, a) => t + a.credits, 0);
  return (
    <div className="drill__box">
      <table className="mini">
        <thead>
          <tr>
            <th>Agent</th>
            <th className="num">Credits</th>
            <th className="num">Runs</th>
          </tr>
        </thead>
        <tbody>
          {list.map((a) => (
            <tr key={a.id || "none"}>
              <td>
                {a.name} <KindPill kind={a.kind} />
              </td>
              <td className="num">{num.format(a.credits)}</td>
              <td className="num">{num.format(a.runs)}</td>
            </tr>
          ))}
          <tr className="mini__total">
            <td>Total from export</td>
            <td className="num">{num.format(exportTotal)}</td>
            <td />
          </tr>
        </tbody>
      </table>
      <p className="muted small">
        {exportLabel(agentData)}. Live total this cycle: {num.format(liveUsage)}
        . A gap is normal if the export is older than now.
      </p>
    </div>
  );
}

function AgentsSection({ agentData }) {
  const [open, setOpen] = useState(null);
  if (!agentData || agentData.denied) return null;
  if (agentData.empty) {
    return (
      <section className="card">
        <h2>Agents</h2>
        <p className="note">
          No agent data yet. An admin uploads the Rovo credits CSV export to
          show credits per agent.
        </p>
      </section>
    );
  }

  const direct = agentData.agents.find((a) => !a.id);
  const agents = agentData.agents.filter((a) => a.id);
  const total = agentData.total || 1;

  return (
    <section className="card">
      <h2>Agents</h2>
      <p className="muted">{exportLabel(agentData)}</p>
      {agents.some((a) => !a.named) && (
        <p className="note">
          Some agents show only an ID. An admin can upload the agent export
          below to add names; agents deleted since then stay as IDs.
        </p>
      )}
      {agentData.partial && (
        <p className="note">
          This cycle may be partial: the export window starts mid-cycle.
        </p>
      )}
      <table className="tbl">
        <thead>
          <tr>
            <th>Agent</th>
            <th className="num">Credits</th>
            <th className="num">% of export</th>
            <th className="num">Runs</th>
            <th className="num">People</th>
            <th className="num">Avg / run</th>
            <th>Top user</th>
          </tr>
        </thead>
        <tbody>
          {agents.map((a) => (
            <React.Fragment key={a.id}>
              <tr
                className="clickable"
                onClick={() => setOpen(open === a.id ? null : a.id)}
              >
                <td>
                  <div className="who">
                    <span className="who__name">
                      {open === a.id ? "▾ " : "▸ "}
                      {a.name} <KindPill kind={a.kind} />
                    </span>
                    {!a.named && <span className="who__mail mono">{a.id}</span>}
                  </div>
                </td>
                <td className="num">{num.format(a.credits)}</td>
                <td className="num">
                  {((a.credits / total) * 100).toFixed(1)}%
                </td>
                <td className="num">{num.format(a.runs)}</td>
                <td className="num">{num.format(a.people)}</td>
                <td className="num">
                  {a.runs ? (a.credits / a.runs).toFixed(1) : "—"}
                </td>
                <td>{a.users[0]?.name || "—"}</td>
              </tr>
              {open === a.id && (
                <tr className="drill">
                  <td colSpan="7">
                    <div className="drill__box">
                      <table className="mini">
                        <thead>
                          <tr>
                            <th>Person</th>
                            <th className="num">Credits</th>
                            <th className="num">Runs</th>
                          </tr>
                        </thead>
                        <tbody>
                          {a.users.map((u) => (
                            <tr key={u.id}>
                              <td>{u.name}</td>
                              <td className="num">{num.format(u.credits)}</td>
                              <td className="num">{num.format(u.runs)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </td>
                </tr>
              )}
            </React.Fragment>
          ))}
          {agents.length === 0 && (
            <tr>
              <td colSpan="7" className="muted">
                No agent usage in this cycle.
              </td>
            </tr>
          )}
          {direct && (
            <tr className="tbl__other">
              <td>No agent (Rovo Chat, Think Deeper, Slides…)</td>
              <td className="num">{num.format(direct.credits)}</td>
              <td className="num">
                {((direct.credits / total) * 100).toFixed(1)}%
              </td>
              <td className="num">{num.format(direct.runs)}</td>
              <td className="num">{num.format(direct.people)}</td>
              <td className="num">
                {direct.runs ? (direct.credits / direct.runs).toFixed(1) : "—"}
              </td>
              <td>{direct.users[0]?.name || "—"}</td>
            </tr>
          )}
        </tbody>
      </table>
    </section>
  );
}

/* ---------------- users table (with agent drill-down) ---------------- */

function ActorsTable({ agentData }) {
  const [state, setState] = useState({ loading: true });
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(null);

  useEffect(() => {
    invoke("getActors")
      .then((d) => setState({ loading: false, data: d }))
      .catch((e) => setState({ loading: false, error: e.message }));
  }, []);

  if (state.loading)
    return (
      <section className="card">
        <h2>Users</h2>
        <p className="muted">Loading users…</p>
      </section>
    );
  if (state.error) {
    return (
      <section className="card">
        <h2>Users</h2>
        <div className="banner banner--danger">
          Couldn't load users: {state.error}
        </div>
      </section>
    );
  }
  const d = state.data;
  if (!d || d.denied) return null;

  const total = d.orgTotal || d.sumUsers || 1;
  const term = q.trim().toLowerCase();
  const rows = d.rows.filter(
    (r) =>
      !term ||
      r.name.toLowerCase().includes(term) ||
      r.email.toLowerCase().includes(term),
  );

  return (
    <section className="card">
      <div className="row">
        <div>
          <h2>Users</h2>
          <p className="muted">
            {d.rows.length} users used credits · {d.zeroUsers} with none ·
            updated {timeOf(d.at)} · click a person to see their agents
          </p>
        </div>
        <input
          className="search"
          placeholder="Search name or email"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
      </div>
      <table className="tbl">
        <thead>
          <tr>
            <th>User</th>
            <th className="num">Credits</th>
            <th className="num">% of org</th>
            <th className="num">Limit</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const share = (r.usage / total) * 100;
            const deactivated =
              r.status === "inactive" || r.status === "closed";
            return (
              <React.Fragment key={r.id}>
                <tr
                  className="clickable"
                  onClick={() => setOpen(open === r.id ? null : r.id)}
                >
                  <td>
                    <div className="who">
                      <span className="who__name">
                        {open === r.id ? "▾ " : "▸ "}
                        {r.name}
                        {deactivated ? " (deactivated)" : ""}
                      </span>
                      {r.email && <span className="who__mail">{r.email}</span>}
                    </div>
                  </td>
                  <td className="num">{num.format(r.usage)}</td>
                  <td className="num">
                    <div className="share">
                      <span style={{ width: `${Math.min(share, 100)}%` }} />
                    </div>
                    {share.toFixed(1)}%
                  </td>
                  <td className="num">
                    {r.limit != null ? num.format(r.limit) : "—"}
                  </td>
                  <td>
                    <span
                      className={`pill pill--${r.state === "LIMIT_REACHED" ? "warning" : "ok"}`}
                    >
                      {r.state === "LIMIT_REACHED"
                        ? "Limit reached"
                        : "Within limit"}
                    </span>
                  </td>
                </tr>
                {open === r.id && (
                  <tr className="drill">
                    <td colSpan="5">
                      <UserAgentBreakdown
                        list={agentData?.userAgents?.[r.id]}
                        agentData={agentData}
                        liveUsage={r.usage}
                      />
                    </td>
                  </tr>
                )}
              </React.Fragment>
            );
          })}
          {rows.length === 0 && (
            <tr>
              <td colSpan="5" className="muted">
                No users match your search.
              </td>
            </tr>
          )}
          {d.other > 0 && !term && (
            <tr className="tbl__other">
              <td>Other / not in directory</td>
              <td className="num">{num.format(d.other)}</td>
              <td className="num">{((d.other / total) * 100).toFixed(1)}%</td>
              <td className="num">—</td>
              <td>
                <span className="muted">Service accounts, external users</span>
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </section>
  );
}

/* ---------------- admin: CSV upload ---------------- */

function AdminCsvPanel({ resetDate, liveUsed, onDone }) {
  const [st, setSt] = useState({ phase: "idle" });

  const processRows = async (rows, fields) => {
    const need = [
      "Usage Count",
      "Date",
      "Org ID",
      "Actor ID",
      "Agent",
      "Feature",
    ];
    const missing = need.filter((f) => !fields.includes(f));
    if (missing.length)
      throw new Error(`Missing columns: ${missing.join(", ")}`);

    const anchorDay = new Date(resetDate).getUTCDate();
    const orgIds = new Set();
    const people = new Set();
    const cycles = new Map();
    const agents = new Map();
    let total = 0;
    let count = 0;
    let skipped = 0;
    let latest = "";

    for (const r of rows) {
      const credits = Number(r["Usage Count"]);
      const date = String(r["Date"] || "").trim();
      const actor = String(r["Actor ID"] || "").trim();
      if (
        !actor ||
        !date ||
        !Number.isFinite(credits) ||
        Number.isNaN(Date.parse(date))
      ) {
        skipped += 1;
        continue;
      }
      orgIds.add(
        String(r["Org ID"] || "")
          .split("org/")
          .pop()
          .trim(),
      );
      const person = String(r["Actor On Behalf Of"] || "").trim() || actor;
      const agent = String(r["Agent"] || "").trim();
      const feature = String(r["Feature"] || "").trim() || "Unknown";
      const day = new Date(date).toISOString().slice(0, 10);
      const cycle = cycleStartFor(date, anchorDay);

      if (agent && !agents.has(agent))
        agents.set(agent, {
          id: agent,
          forgeApp: !!String(r["Forge App ID"] || "").trim(),
        });
      if (!cycles.has(cycle))
        cycles.set(cycle, { map: new Map(), total: 0, rows: 0, first: date });
      const c = cycles.get(cycle);
      const key = `${person}|${agent}|${feature}|${day}`;
      const e = c.map.get(key) || [person, agent, feature, day, 0, 0];
      e[4] += credits;
      e[5] += 1;
      c.map.set(key, e);
      c.total += credits;
      c.rows += 1;
      if (date < c.first) c.first = date;

      people.add(person);
      total += credits;
      count += 1;
      if (date > latest) latest = date;
    }

    if (!count) throw new Error("No usage rows found in this file");
    if (orgIds.size !== 1)
      throw new Error("The file contains more than one organization");

    setSt((s) => ({ ...s, phase: "saving" }));
    const summary = [];
    for (const [cycle, c] of [...cycles.entries()].sort()) {
      const entries = [...c.map.values()];
      const parts = Math.ceil(entries.length / 500);
      for (let i = 0; i < parts; i += 1) {
        const r = await invoke("saveCsvPart", {
          cycle,
          part: i,
          entries: entries.slice(i * 500, (i + 1) * 500),
        });
        if (r?.denied)
          throw new Error("You are not in the rovo-usage-admins group");
      }
      const partial =
        Date.parse(c.first) - Date.parse(`${cycle}T00:00:00Z`) > DAY;
      summary.push({ cycle, parts, total: c.total, rows: c.rows, partial });
    }

    const fin = await invoke("finishCsvUpload", {
      orgId: [...orgIds][0],
      cycles: summary,
      latestDate: latest,
      rowCount: count,
      total,
      agents: [...agents.values()],
    });
    if (fin?.denied)
      throw new Error("You are not in the rovo-usage-admins group");

    const current = cycleStartFor(new Date().toISOString(), anchorDay);
    setSt((s) => ({
      ...s,
      phase: "done",
      summary,
      total,
      count,
      skipped,
      latest,
      agents: agents.size,
      people: people.size,
      currentTotal: summary.find((x) => x.cycle === current)?.total ?? 0,
    }));
    if (onDone) onDone();
  };

  const onFile = (file) => {
    if (!file) return;
    setSt({ phase: "reading", name: file.name });
    Papa.parse(file, {
      header: true,
      skipEmptyLines: true,
      transformHeader: (h) => h.trim(),
      complete: (res) => {
        processRows(res.data, res.meta.fields || []).catch((e) =>
          setSt((s) => ({ ...s, phase: "error", msg: e.message })),
        );
      },
      error: (e) => setSt((s) => ({ ...s, phase: "error", msg: e.message })),
    });
  };

  return (
    <section className="card">
      <div className="row">
        <div>
          <h2>Agent data: CSV upload (admins)</h2>
          <p className="muted">
            Export it from Atlassian Administration → Usage → Meters → Rovo
            credits → Export data. The file is read in your browser; only totals
            are saved.
          </p>
        </div>
        <label className="btn">
          {st.phase === "reading" || st.phase === "saving"
            ? "Working…"
            : "Choose usage CSV"}
          <input
            type="file"
            accept=".csv,text/csv"
            hidden
            onChange={(e) => onFile(e.target.files?.[0])}
          />
        </label>
      </div>
      {st.phase === "reading" && <p className="note">Reading {st.name}…</p>}
      {st.phase === "saving" && <p className="note">Saving totals…</p>}
      {st.phase === "error" && (
        <div className="banner banner--danger" style={{ marginTop: 12 }}>
          Upload failed: {st.msg}
        </div>
      )}
      {st.phase === "done" && (
        <div style={{ marginTop: 12 }}>
          <p className="note">
            Saved {num.format(st.count)} rows · {num.format(st.people)} people ·{" "}
            {num.format(st.agents)} agents · {num.format(st.total)} credits ·
            latest event {st.latest}
            {st.skipped ? ` · ${st.skipped} rows skipped` : ""}
          </p>
          <table className="tbl">
            <thead>
              <tr>
                <th>Cycle start</th>
                <th className="num">Rows</th>
                <th className="num">Credits</th>
                <th>Note</th>
              </tr>
            </thead>
            <tbody>
              {st.summary.map((c) => (
                <tr key={c.cycle}>
                  <td>{c.cycle}</td>
                  <td className="num">{num.format(c.rows)}</td>
                  <td className="num">{num.format(c.total)}</td>
                  <td className="muted">
                    {c.partial
                      ? "May be partial (export window starts mid-cycle)"
                      : ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted small">
            This cycle: CSV {num.format(st.currentTotal)} vs live API{" "}
            {num.format(liveUsed)}. A gap is normal if the export is older than
            now.
          </p>
        </div>
      )}
    </section>
  );
}

/* ---------------- admin: agent names upload ---------------- */

const AGENT_ID_RE = /^[0-9a-f-]{36}$/;
const AGENT_DOMAIN = "@connect.atlassian.com";

function AgentNamesPanel({ namesAt, namesCount, onDone }) {
  const [st, setSt] = useState({ phase: "idle" });

  const onFile = (file, input) => {
    if (!file) return;
    setSt({ phase: "reading", name: file.name });
    Papa.parse(file, {
      header: true,
      skipEmptyLines: true,
      transformHeader: (h) => h.trim(),
      complete: async (res) => {
        try {
          const cols = res.meta.fields || [];
          const emailKey = cols.find((f) => f.toLowerCase() === "email");
          const nameKey = cols.find((f) => f.toLowerCase() === "user name");
          if (!emailKey || !nameKey)
            throw new Error(
              "This file needs 'User name' and 'email' columns (the agent export).",
            );
          const agents = [];
          for (const row of res.data) {
            const email = String(row[emailKey] || "")
              .trim()
              .toLowerCase();
            // People rows are dropped here in the browser and never sent.
            if (!email.endsWith(AGENT_DOMAIN)) continue;
            const id = email.split("@")[0];
            const name = String(row[nameKey] || "").trim();
            if (AGENT_ID_RE.test(id) && name) agents.push({ id, name });
          }
          if (!agents.length)
            throw new Error("No agent accounts found in this file.");
          setSt((s) => ({ ...s, phase: "saving" }));
          const r = await invoke("saveAgentNames", { agents });
          if (r?.denied)
            throw new Error("You are not in the rovo-usage-admins group");
          setSt({ phase: "done", count: r.count });
          if (onDone) onDone();
        } catch (e) {
          setSt({ phase: "error", msg: e.message || "Upload failed" });
        }
        if (input) input.value = "";
      },
      error: (e) => setSt({ phase: "error", msg: e.message }),
    });
  };

  const busy = st.phase === "reading" || st.phase === "saving";

  return (
    <section className="card">
      <div className="row">
        <div>
          <h2>Agent names: export upload (admins)</h2>
          <p className="muted">
            Atlassian's APIs don't return agent names, so upload the agent
            export (CSV with <b>User name</b> and <b>email</b>). Only agent rows
            are kept; people's rows are dropped in your browser. Re-upload when
            new agents are created.
          </p>
          <p className="muted small">
            {namesAt
              ? `${num.format(namesCount)} agent names saved · last upload ${dateTimeOf(namesAt)}`
              : "No agent names uploaded yet."}
          </p>
        </div>
        <label className="btn">
          {busy ? "Working…" : "Choose agent export CSV"}
          <input
            type="file"
            accept=".csv,text/csv"
            hidden
            disabled={busy}
            onChange={(e) => onFile(e.target.files?.[0], e.target)}
          />
        </label>
      </div>
      {st.phase === "reading" && <p className="note">Reading {st.name}…</p>}
      {st.phase === "saving" && <p className="note">Saving agent names…</p>}
      {st.phase === "error" && (
        <div className="banner banner--danger" style={{ marginTop: 12 }}>
          Upload failed: {st.msg}
        </div>
      )}
      {st.phase === "done" && (
        <p className="note">Saved {num.format(st.count)} agent names.</p>
      )}
    </section>
  );
}

/* ---------------- page ---------------- */

export default function App() {
  const [state, setState] = useState({ loading: true });

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const data = await invoke("getRovoMeter");
      if (data?.denied) {
        setState({ loading: false, denied: true });
        return;
      }
      const history = await invoke("getHistory");
      const role = await invoke("getRole");
      const agentData = await invoke("getAgentData");
      setState({
        loading: false,
        data,
        role,
        agentData,
        history: Array.isArray(history) ? history : [],
        at: new Date(),
      });
    } catch (e) {
      setState({ loading: false, error: e.message });
    }
  }, []);

  const reloadAgents = useCallback(async () => {
    try {
      const agentData = await invoke("getAgentData");
      setState((s) => ({ ...s, agentData }));
    } catch (e) {
      /* keep previous agent data */
    }
  }, []);

  useEffect(() => {
    try {
      view?.theme?.enable?.();
    } catch (e) {
      /* theme is optional */
    }
    load();
  }, [load]);

  if (state.denied) {
    return (
      <div className="page">
        <div className="card">
          <h2>You don't have access to Rovo usage</h2>
          <p className="muted">
            Ask your Jira admin to add you to the rovo-usage-viewers group.
          </p>
        </div>
      </div>
    );
  }
  if (state.error) {
    return (
      <div className="page">
        <div className="banner banner--danger">
          Couldn't load Rovo usage: {state.error}
        </div>
        <button className="btn" onClick={load}>
          Try again
        </button>
      </div>
    );
  }
  if (!state.data)
    return (
      <div className="page">
        <div className="skeleton" />
      </div>
    );

  const { meter, summary } = state.data;
  const s = summary?.data ?? summary ?? {};
  const allowance = s.allowance?.total ?? 0;
  const used = s.usage?.total ?? 0;
  const pct = allowance > 0 ? (used / allowance) * 100 : 0;
  const cyc = getCycle(meter.resetDate);
  const timePct = (cyc.elapsed / cyc.total) * 100;
  const perDay = cyc.elapsed > 0.5 ? used / cyc.elapsed : used;
  const forecast = Math.round(perDay * cyc.total);
  const forecastPct = allowance ? (forecast / allowance) * 100 : 0;
  const overCredits = Math.max(0, forecast - allowance);
  const payg = meter.payAsYouGo || {};
  const ahead = pct - timePct;

  return (
    <div className="page">
      <header className="head">
        <div>
          <h1>Rovo credits</h1>
          <p className="muted">
            Cycle {cyc.start.toLocaleDateString()} –{" "}
            {cyc.end.toLocaleDateString()} · updated {timeOf(state.at)}
          </p>
        </div>
        <button className="btn" onClick={load} disabled={state.loading}>
          {state.loading ? "Refreshing…" : "Refresh"}
        </button>
      </header>

      <section className="hero card">
        <Gauge pct={pct} used={used} allowance={allowance} />
        <div className="stats">
          <Stat
            label="Remaining"
            value={num.format(Math.max(0, allowance - used))}
            hint="credits this cycle"
          />
          <Stat
            label="Projected by reset"
            value={num.format(forecast)}
            hint={`at current pace (~${num.format(Math.round(perDay))}/day) · ${Math.round(forecastPct)}% of allowance`}
            toneClass={`t-${tone(forecastPct)}`}
          />
          <Stat
            label="Projected overage"
            value={usd.format(overCredits * PRICE_PER_CREDIT)}
            hint={
              overCredits
                ? `${num.format(overCredits)} credits × $0.01`
                : "within allowance"
            }
            toneClass={overCredits ? "t-danger" : "t-ok"}
          />
          <Stat
            label="Resets in"
            value={`${cyc.left} days`}
            hint={cyc.end.toDateString()}
          />
        </div>
      </section>

      <HistoryChart history={state.history || []} resetDate={meter.resetDate} />

      <ActorsTable agentData={state.agentData} />

      <AgentsSection agentData={state.agentData} />

      <section className="card">
        <div className="row">
          <h2>Pace</h2>
          <span className={`pill pill--${ahead > 5 ? "warning" : "ok"}`}>
            {ahead > 5
              ? "Using credits faster than the month is passing"
              : "On pace"}
          </span>
        </div>
        <div className="pace">
          <div className="pace__line">
            <span>Month elapsed</span>
            <span>{Math.round(timePct)}%</span>
          </div>
          <div className="bar-track">
            <span
              className="bar__fill bar__fill--time"
              style={{ width: `${timePct}%` }}
            />
          </div>
          <div className="pace__line">
            <span>Credits used</span>
            <span>{Math.round(pct)}%</span>
          </div>
          <div className="bar-track">
            <span
              className={`bar__fill bar__fill--${tone(pct)}`}
              style={{ width: `${Math.min(pct, 100)}%` }}
            />
          </div>
        </div>
      </section>

      <section className="card row">
        <div>
          <h2>Pay-as-you-go</h2>
          <p className="muted">
            Usage beyond the allowance is billed at $0.01 per credit.
          </p>
        </div>
        <div className="payg">
          <span className={`pill pill--${payg.enabled ? "warning" : "ok"}`}>
            {payg.enabled ? "On" : "Off"}
          </span>
          {payg.enabled && payg.limit != null && (
            <span className="muted">
              Cap set by admin: {num.format(payg.limit)}
            </span>
          )}
        </div>
      </section>

      {state.role?.admin && (
        <AdminCsvPanel
          resetDate={meter.resetDate}
          liveUsed={used}
          onDone={reloadAgents}
        />
      )}

      {state.role?.admin && (
        <AgentNamesPanel
          namesAt={state.agentData?.namesAt}
          namesCount={state.agentData?.namesCount}
          onDone={reloadAgents}
        />
      )}

      <footer className="muted foot">
        Read-only · source: Atlassian Meters API + uploaded CSV exports ·
        forecasts are estimates
      </footer>
    </div>
  );
}
