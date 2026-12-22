import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { invoke, view } from "@forge/bridge";
import Papa from "papaparse";
import "./App.css";
import enreapLogo from "./enreap-logo.png";

/* =====================================================================
   Rovo usage dashboard (v1, CSV only) — Forge Custom UI front end
   ---------------------------------------------------------------------
   Resolvers: getStatus, getRangeData, saveCsvPart, finishCsvUpload,
   getUsagePersonIds, saveNames, saveSettings, deleteAllData.
   Names come from the users export uploaded in Admin. Emails are read in
   the browser to spot agent accounts and are never sent to the app.

   Page structure (top to bottom):
     1. Header ............ title, period dates, copy summary, refresh
     2. Period switch ..... last 30 / 60 / 90 days
     3. Usage card ........ total, billing cycles, key figures
     4. Highlights ........ top person, agent, feature, busiest weekday
     5. Tabs .............. Overview | People | Agents | Features | Admin
     6. "About these numbers" glossary
   ===================================================================== */

const DAY = 86400000;
const PAGE_SIZE = 20;

const num = new Intl.NumberFormat("en-US");
const compact = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
});

/* =====================================================================
   Helpers
   ===================================================================== */

// ISO date (YYYY-MM-DD) that an event's billing cycle started on.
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

// Percentage of allowance -> colour family.
function tone(pct) {
  if (pct >= 100) return "danger";
  if (pct >= 80) return "warning";
  return "ok";
}

// Round a chart maximum up to a "nice" number (1, 2, 5 × 10^n).
function niceMax(v) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  const n = v / p;
  const m = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((step) => n <= step);
  return m * p;
}

function shortDate(iso) {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

function dayName(iso) {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

// Accepts a Date or a "YYYY-MM-DD" string (the backend sends strings).
function toDate(d) {
  if (d instanceof Date) return d;
  return new Date(/^\d{4}-\d{2}-\d{2}$/.test(String(d)) ? `${d}T00:00:00Z` : d);
}

function longDate(d) {
  return toDate(d).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

function monthDay(d) {
  return toDate(d).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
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

// "just now", "4 min ago", "2 hours ago"
function ago(d, now) {
  if (!d) return "—";
  const s = Math.max(0, (now - new Date(d)) / 1000);
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) {
    const h = Math.round(s / 3600);
    return `${h} ${h === 1 ? "hour" : "hours"} ago`;
  }
  return dateTimeOf(d);
}

function plural(n, one, many) {
  return `${num.format(n)} ${n === 1 ? one : many}`;
}

function exportLabel(ad) {
  if (!ad || ad.empty) return "";
  const latest = /^\d{4}-\d{2}-\d{2}/.test(ad.latestDate || "")
    ? shortDate(ad.latestDate.slice(0, 10))
    : "—";
  return `From the usage export for the cycle starting ${shortDate(ad.cycle)}${
    ad.isCurrent ? "" : " (not the current cycle)"
  }. Latest event ${latest}, uploaded ${dateTimeOf(ad.uploadedAt)}.`;
}

// Stable, well-spread hue for avatar colours.
function hueOf(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.round(((h >>> 0) * 137.508) % 360);
}

function initialsOf(name) {
  const parts = String(name || "?")
    .replace(/\(.*?\)/g, "")
    .trim()
    .split(/\s+/);
  const a = parts[0]?.[0] || "?";
  const b = parts.length > 1 ? parts[parts.length - 1][0] : "";
  return (a + b).toUpperCase();
}

function prefersReducedMotion() {
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch (e) {
    return false;
  }
}

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const WEEKDAYS_LONG = [
  "Mondays",
  "Tuesdays",
  "Wednesdays",
  "Thursdays",
  "Fridays",
  "Saturdays",
  "Sundays",
];

/*
 * Copies text to the clipboard. Forge pages run in an iframe where the
 * modern clipboard API can be blocked, so the older textarea method is
 * tried first. Returns true when the copy worked.
 */
async function copyText(text) {
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    if (ok) return true;
  } catch (e) {
    /* fall through to the clipboard API */
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    return false;
  }
}

/* =====================================================================
   Hooks
   ===================================================================== */

// Counts a number up once on load (skipped for reduced motion).
function useCountUp(target, duration = 900) {
  const [value, setValue] = useState(prefersReducedMotion() ? target : 0);
  const fromRef = useRef(0);
  useEffect(() => {
    if (prefersReducedMotion()) {
      setValue(target);
      return undefined;
    }
    const from = fromRef.current;
    let raf;
    const t0 = performance.now();
    const step = (t) => {
      const k = Math.min(1, (t - t0) / duration);
      setValue(from + (target - from) * (1 - (1 - k) ** 3));
      if (k < 1) raf = requestAnimationFrame(step);
      else fromRef.current = target;
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target, duration]);
  return value;
}

// Re-renders every 30s so "updated x min ago" stays correct.
function useNow(interval = 30000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), interval);
    return () => clearInterval(id);
  }, [interval]);
  return now;
}

// Client-side table sorting.
function useSort(rows, initialKey, initialDir = "desc") {
  const [sort, setSort] = useState({ key: initialKey, dir: initialDir });
  const sorted = useMemo(() => {
    const out = [...rows];
    out.sort((a, b) => {
      const av = a[sort.key];
      const bv = b[sort.key];
      let c;
      if (typeof av === "string" || typeof bv === "string")
        c = String(av ?? "").localeCompare(String(bv ?? ""));
      else c = (av ?? -Infinity) - (bv ?? -Infinity);
      return sort.dir === "asc" ? c : -c;
    });
    return out;
  }, [rows, sort]);
  const toggle = (key) =>
    setSort((s) =>
      s.key === key
        ? { key, dir: s.dir === "asc" ? "desc" : "asc" }
        : { key, dir: typeof rows[0]?.[key] === "string" ? "asc" : "desc" },
    );
  return [sorted, sort, toggle];
}

let uid = 0;
function useId(prefix) {
  const ref = useRef(null);
  if (ref.current == null) {
    uid += 1;
    ref.current = `${prefix}-${uid}`;
  }
  return ref.current;
}

/* =====================================================================
   Icons — drawn inline (no external requests, Forge CSP safe),
   shaped after Atlassian's 24px glyph set.
   ===================================================================== */

function Icon({ name, size = 16 }) {
  const p = {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 2,
    strokeLinecap: "round",
    strokeLinejoin: "round",
    "aria-hidden": true,
    focusable: "false",
  };
  switch (name) {
    case "refresh":
      return (
        <svg {...p}>
          <path d="M21 12a9 9 0 1 1-2.64-6.36" />
          <path d="M21 3v6h-6" />
        </svg>
      );
    case "search":
      return (
        <svg {...p}>
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </svg>
      );
    case "chevron":
      return (
        <svg {...p}>
          <path d="m9 6 6 6-6 6" />
        </svg>
      );
    case "chevron-left":
      return (
        <svg {...p}>
          <path d="m15 6-6 6 6 6" />
        </svg>
      );
    case "upload":
      return (
        <svg {...p}>
          <path d="M12 16V4" />
          <path d="m6 10 6-6 6 6" />
          <path d="M4 20h16" />
        </svg>
      );
    case "check":
      return (
        <svg {...p}>
          <circle cx="12" cy="12" r="10" fill="currentColor" stroke="none" />
          <path d="m7.5 12.5 3 3 6-6.5" stroke="var(--icon-on, #fff)" />
        </svg>
      );
    case "warning":
      return (
        <svg {...p}>
          <path
            d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"
            fill="currentColor"
            stroke="none"
          />
          <path d="M12 9v4M12 17h.01" stroke="var(--icon-on, #fff)" />
        </svg>
      );
    case "error":
      return (
        <svg {...p}>
          <circle cx="12" cy="12" r="10" fill="currentColor" stroke="none" />
          <path d="M12 7v6M12 16.5h.01" stroke="var(--icon-on, #fff)" />
        </svg>
      );
    case "info":
      return (
        <svg {...p}>
          <circle cx="12" cy="12" r="10" fill="currentColor" stroke="none" />
          <path d="M12 11v6M12 7.5h.01" stroke="var(--icon-on, #fff)" />
        </svg>
      );
    case "help":
      return (
        <svg {...p}>
          <circle cx="12" cy="12" r="9" />
          <path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.4" />
          <path d="M12 17h.01" />
        </svg>
      );
    case "lock":
      return (
        <svg {...p}>
          <rect x="4" y="11" width="16" height="10" rx="2" />
          <path d="M8 11V7a4 4 0 0 1 8 0v4" />
        </svg>
      );
    case "sort":
      return (
        <svg {...p} strokeWidth={2.2}>
          <path d="m8 9 4-4 4 4" />
          <path d="m8 15 4 4 4-4" />
        </svg>
      );
    case "up":
      return (
        <svg {...p} strokeWidth={2.2}>
          <path d="m8 14 4-4 4 4" />
        </svg>
      );
    case "down":
      return (
        <svg {...p} strokeWidth={2.2}>
          <path d="m8 10 4 4 4-4" />
        </svg>
      );
    case "file":
      return (
        <svg {...p}>
          <path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Z" />
          <path d="M14 3v6h6" />
        </svg>
      );
    case "calendar":
      return (
        <svg {...p}>
          <rect x="3" y="5" width="18" height="16" rx="2" />
          <path d="M3 10h18M8 3v4M16 3v4" />
        </svg>
      );
    case "trend":
      return (
        <svg {...p}>
          <path d="m3 17 6-6 4 4 8-8" />
          <path d="M15 7h6v6" />
        </svg>
      );
    case "person":
      return (
        <svg {...p}>
          <circle cx="12" cy="8" r="4" />
          <path d="M4 21a8 8 0 0 1 16 0" />
        </svg>
      );
    case "agent":
      return (
        <svg {...p}>
          <rect x="4" y="7" width="16" height="12" rx="3" />
          <path d="M12 3v4M9 12h.01M15 12h.01M9 16h6" />
        </svg>
      );
    case "copy":
      return (
        <svg {...p}>
          <rect x="9" y="9" width="12" height="12" rx="2" />
          <path d="M5 15V5a2 2 0 0 1 2-2h10" />
        </svg>
      );
    case "bell":
      return (
        <svg {...p}>
          <path d="M6 9a6 6 0 0 1 12 0c0 5 2 6.5 2 6.5H4S6 14 6 9" />
          <path d="M10 19a2 2 0 0 0 4 0" />
        </svg>
      );
    case "sliders":
      return (
        <svg {...p}>
          <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
          <circle cx="16" cy="7" r="2" />
          <circle cx="10" cy="17" r="2" />
        </svg>
      );
    case "layers":
      return (
        <svg {...p}>
          <path d="m12 3 9 5-9 5-9-5 9-5Z" />
          <path d="m3 13 9 5 9-5" />
        </svg>
      );
    case "close":
      return (
        <svg {...p}>
          <path d="M6 6l12 12M18 6 6 18" />
        </svg>
      );
    case "tick":
      return (
        <svg {...p}>
          <path d="m5 12.5 4.5 4.5L19 7" />
        </svg>
      );
    case "bars":
      return (
        <svg {...p}>
          <path d="M5 20V10M12 20V4M19 20v-7" />
        </svg>
      );
    default:
      return null;
  }
}

/* =====================================================================
   Atlassian-style building blocks
   ===================================================================== */

// Lozenge — Atlassian's small uppercase status label.
function Lozenge({ appearance = "default", bold, children }) {
  return (
    <span
      className={`lozenge lozenge--${appearance} ${bold ? "lozenge--bold" : ""}`}
    >
      {children}
    </span>
  );
}

function KindLozenge({ kind }) {
  if (!kind || kind === "None") return null;
  const k = kind.replace(/\W/g, "").toLowerCase();
  const map = { studio: "new", builtin: "inprogress", app: "moved" };
  return <Lozenge appearance={map[k] || "default"}>{kind}</Lozenge>;
}

// Section message — Atlassian's inline banner with an icon.
function SectionMessage({
  appearance = "information",
  title,
  children,
  actions,
}) {
  const icon = {
    information: "info",
    success: "check",
    warning: "warning",
    error: "error",
    discovery: "info",
  }[appearance];
  return (
    <div className={`smsg smsg--${appearance}`} role="status">
      <span className="smsg__icon">
        <Icon name={icon} size={20} />
      </span>
      <div className="smsg__body">
        {title && <h3 className="smsg__title">{title}</h3>}
        {children && <div className="smsg__text">{children}</div>}
        {actions && <div className="smsg__actions">{actions}</div>}
      </div>
    </div>
  );
}

// Small "?" that explains a figure in plain words (hover or focus).
function InfoTip({ children, label = "What does this mean?" }) {
  const id = useId("tip");
  return (
    <span className="infotip">
      <button
        type="button"
        className="infotip__btn"
        aria-label={label}
        aria-describedby={id}
      >
        <Icon name="help" size={14} />
      </button>
      <span role="tooltip" id={id} className="infotip__bubble">
        {children}
      </span>
    </span>
  );
}

function Avatar({ name, id, size = "md" }) {
  return (
    <span
      className={`avatar avatar--${size}`}
      style={{ "--h": hueOf(id || name || "") }}
      aria-hidden="true"
    >
      {initialsOf(name)}
    </span>
  );
}

function ShareBar({ pct }) {
  return (
    <span className="share" aria-hidden="true">
      <span style={{ width: `${Math.max(2, Math.min(pct, 100))}%` }} />
    </span>
  );
}

// Column header that sorts its table when clicked.
function SortTh({ label, k, sort, onSort, numeric }) {
  const active = sort.key === k;
  return (
    <th
      className={numeric ? "num" : undefined}
      aria-sort={
        active ? (sort.dir === "asc" ? "ascending" : "descending") : "none"
      }
    >
      <button
        type="button"
        className={`th-btn ${active ? "is-active" : ""}`}
        onClick={() => onSort(k)}
      >
        {label}
        <Icon
          name={active ? (sort.dir === "asc" ? "up" : "down") : "sort"}
          size={12}
        />
      </button>
    </th>
  );
}

function Card({ title, description, actions, children, className = "" }) {
  return (
    <section className={`card ${className}`}>
      {(title || actions) && (
        <header className="card__head">
          <div className="card__heading">
            {title && <h2>{title}</h2>}
            {description && <p className="subtle">{description}</p>}
          </div>
          {actions && <div className="card__actions">{actions}</div>}
        </header>
      )}
      {children}
    </section>
  );
}

function Pagination({ page, pages, onChange, total, from, to }) {
  if (pages <= 1) return null;
  const list = [];
  for (let i = 0; i < pages; i += 1) {
    if (i === 0 || i === pages - 1 || Math.abs(i - page) <= 1) list.push(i);
    else if (list[list.length - 1] !== "…") list.push("…");
  }
  return (
    <nav className="pager" aria-label="Table pages">
      <span className="subtle">
        Showing {num.format(from)}–{num.format(to)} of {num.format(total)}
      </span>
      <div className="pager__btns">
        <button
          type="button"
          className="btn btn--subtle btn--icon"
          onClick={() => onChange(page - 1)}
          disabled={page === 0}
          aria-label="Previous page"
        >
          <Icon name="chevron-left" size={16} />
        </button>
        {list.map((p, i) =>
          p === "…" ? (
            <span key={`e${i}`} className="pager__gap">
              …
            </span>
          ) : (
            <button
              key={p}
              type="button"
              className={`btn btn--subtle pager__num ${p === page ? "is-current" : ""}`}
              aria-current={p === page ? "page" : undefined}
              onClick={() => onChange(p)}
            >
              {p + 1}
            </button>
          ),
        )}
        <button
          type="button"
          className="btn btn--subtle btn--icon"
          onClick={() => onChange(page + 1)}
          disabled={page >= pages - 1}
          aria-label="Next page"
        >
          <Icon name="chevron" size={16} />
        </button>
      </div>
    </nav>
  );
}

function Figure({ label, value, hint, tip, toneName, icon }) {
  return (
    <div className="figure">
      <span className="figure__label">
        {icon && (
          <span className="figure__icon">
            <Icon name={icon} size={14} />
          </span>
        )}
        {label}
        {tip && <InfoTip label={`About ${label}`}>{tip}</InfoTip>}
      </span>
      <span className={`figure__value ${toneName ? `t-${toneName}` : ""}`}>
        {value}
      </span>
      {hint && <span className="figure__hint">{hint}</span>}
    </div>
  );
}

/* =====================================================================
   4b. People
   ===================================================================== */

function PersonAgents({ list, agentData }) {
  if (!agentData || agentData.empty) {
    return (
      <p className="subtle drill__empty">
        Agent details appear after an admin uploads the usage export in the
        Admin tab.
      </p>
    );
  }
  if (!list || !list.length)
    return (
      <p className="subtle drill__empty">
        This person has no usage in the uploaded export.
      </p>
    );
  const max = Math.max(...list.map((a) => a.credits), 1);
  return (
    <div className="drill__box">
      <h4 className="drill__title">Where their credits went</h4>
      <ul className="hbars">
        {list.map((a) => (
          <li key={a.id || "none"}>
            <span className="hbars__name">
              <span className="truncate">{a.name}</span>{" "}
              <KindLozenge kind={a.kind} />
            </span>
            <span className="hbars__bar">
              <span style={{ width: `${(a.credits / max) * 100}%` }} />
            </span>
            <span className="hbars__val">
              {num.format(a.credits)}
              <small>{plural(a.runs, "run", "runs")}</small>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/* =====================================================================
   4c. Agents
   ===================================================================== */

function AgentsTab({ agentData, onOpenAdmin, isAdmin, sourceLabel }) {
  const [open, setOpen] = useState(null);
  const agents = useMemo(
    () =>
      agentData && agentData.agents
        ? agentData.agents
            .filter((a) => a.id)
            .map((a) => ({
              ...a,
              avg: a.runs ? a.credits / a.runs : 0,
              share: (a.credits / (agentData.total || 1)) * 100,
            }))
        : [],
    [agentData],
  );
  const [sorted, sort, onSort] = useSort(agents, "credits");

  if (!agentData || agentData.denied) return null;
  if (agentData.empty) {
    return (
      <Card title="Agents">
        <div className="empty-state">
          <span className="empty-state__art" aria-hidden="true">
            <Icon name="agent" size={28} />
          </span>
          <h3>No agent data yet</h3>
          <p className="subtle">
            Rovo doesn't report credits per agent directly. An admin uploads the
            usage export from Atlassian Administration to fill this in.
          </p>
          {isAdmin && (
            <button
              type="button"
              className="btn btn--primary"
              onClick={onOpenAdmin}
            >
              Go to Admin
            </button>
          )}
        </div>
      </Card>
    );
  }

  const direct = agentData.agents.find((a) => !a.id);
  const total = agentData.total || 1;

  return (
    <Card
      title="Agents"
      description={`Which Rovo agents used credits, and who ran them. ${sourceLabel || exportLabel(agentData)}`}
    >
      {agents.some((a) => !a.named) && (
        <SectionMessage appearance="information">
          Some agents show only an ID because Atlassian doesn't share agent
          names.{" "}
          {isAdmin
            ? "Upload the user export in the Admin tab"
            : "An admin can upload the user export"}{" "}
          to add them. Agents deleted since then stay as IDs.
        </SectionMessage>
      )}
      {agentData.partial && (
        <SectionMessage appearance="warning">
          This export starts partway through the cycle, so totals may be low.
        </SectionMessage>
      )}

      <div className="tbl-wrap">
        <table className="tbl">
          <thead>
            <tr>
              <SortTh label="Agent" k="name" sort={sort} onSort={onSort} />
              <SortTh
                label="Credits"
                k="credits"
                sort={sort}
                onSort={onSort}
                numeric
              />
              <SortTh
                label="Share"
                k="share"
                sort={sort}
                onSort={onSort}
                numeric
              />
              <SortTh
                label="Runs"
                k="runs"
                sort={sort}
                onSort={onSort}
                numeric
              />
              <SortTh
                label="People"
                k="people"
                sort={sort}
                onSort={onSort}
                numeric
              />
              <SortTh
                label="Credits per run"
                k="avg"
                sort={sort}
                onSort={onSort}
                numeric
              />
            </tr>
          </thead>
          <tbody>
            {sorted.map((a) => {
              const isOpen = open === a.id;
              return (
                <React.Fragment key={a.id}>
                  <tr className={`row ${isOpen ? "is-open" : ""}`}>
                    <td>
                      <button
                        type="button"
                        className="who"
                        aria-expanded={isOpen}
                        onClick={() => setOpen(isOpen ? null : a.id)}
                      >
                        <span className="chev">
                          <Icon name="chevron" size={14} />
                        </span>
                        <span className="agent-badge" aria-hidden="true">
                          <Icon name="agent" size={16} />
                        </span>
                        <span className="who__text">
                          <span className="who__name">
                            {a.name} <KindLozenge kind={a.kind} />
                          </span>
                          <span className={`who__sub ${a.named ? "" : "mono"}`}>
                            {a.named
                              ? `Top user: ${a.users[0]?.name || "—"}`
                              : a.id}
                          </span>
                        </span>
                      </button>
                    </td>
                    <td className="num strong">{num.format(a.credits)}</td>
                    <td className="num">
                      <span className="share-cell">
                        <ShareBar pct={a.share} />
                        <span className="share-cell__pct">
                          {a.share.toFixed(1)}%
                        </span>
                      </span>
                    </td>
                    <td className="num">{num.format(a.runs)}</td>
                    <td className="num">{num.format(a.people)}</td>
                    <td className="num">{a.runs ? a.avg.toFixed(1) : "—"}</td>
                  </tr>
                  {isOpen && (
                    <tr className="drill">
                      <td colSpan="6">
                        <div className="drill__box">
                          <h4 className="drill__title">Who ran it</h4>
                          <ul className="hbars">
                            {a.users.map((u) => (
                              <li key={u.id}>
                                <span className="hbars__name">
                                  <Avatar name={u.name} id={u.id} size="sm" />
                                  <span className="truncate">{u.name}</span>
                                </span>
                                <span className="hbars__bar">
                                  <span
                                    style={{
                                      width: `${
                                        (u.credits /
                                          Math.max(
                                            a.users[0]?.credits || 1,
                                            1,
                                          )) *
                                        100
                                      }%`,
                                    }}
                                  />
                                </span>
                                <span className="hbars__val">
                                  {num.format(u.credits)}
                                  <small>{plural(u.runs, "run", "runs")}</small>
                                </span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              );
            })}
            {agents.length === 0 && (
              <tr>
                <td colSpan="6" className="empty">
                  No agents used credits in this cycle.
                </td>
              </tr>
            )}
            {direct && (
              <tr className="row--other">
                <td>
                  <span className="who who--static">
                    <span className="chev" />
                    <span
                      className="agent-badge agent-badge--ghost"
                      aria-hidden="true"
                    >
                      <Icon name="agent" size={16} />
                    </span>
                    <span className="who__text">
                      <span className="who__name">Rovo without an agent</span>
                      <span className="who__sub">
                        Rovo Chat, Think Deeper, Slides and similar
                      </span>
                    </span>
                  </span>
                </td>
                <td className="num">{num.format(direct.credits)}</td>
                <td className="num">
                  {((direct.credits / total) * 100).toFixed(1)}%
                </td>
                <td className="num">{num.format(direct.runs)}</td>
                <td className="num">{num.format(direct.people)}</td>
                <td className="num">
                  {direct.runs
                    ? (direct.credits / direct.runs).toFixed(1)
                    : "—"}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

/* =====================================================================
   4d. Admin — drag-and-drop uploads (processing logic unchanged)
   ===================================================================== */

function DropZone({ busy, label, hint, onFile }) {
  const [drag, setDrag] = useState(false);
  const inputRef = useRef(null);
  return (
    <label
      className={`drop ${drag ? "is-drag" : ""} ${busy ? "is-busy" : ""}`}
      onDragOver={(e) => {
        e.preventDefault();
        if (!busy) setDrag(true);
      }}
      onDragLeave={() => setDrag(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDrag(false);
        if (busy) return;
        const f = e.dataTransfer?.files?.[0];
        if (f) onFile(f, inputRef.current);
      }}
    >
      <span className="drop__icon">
        {busy ? <span className="spinner" /> : <Icon name="upload" size={20} />}
      </span>
      <span className="drop__text">
        <strong>{busy ? "Working…" : label}</strong>
        <span>{hint}</span>
      </span>
      <span className="btn drop__btn" aria-hidden="true">
        Browse
      </span>
      <input
        ref={inputRef}
        type="file"
        accept=".csv,text/csv"
        className="visually-hidden"
        disabled={busy}
        onChange={(e) => onFile(e.target.files?.[0], e.target)}
      />
    </label>
  );
}

function UsageUpload({ cycleDay, onDone }) {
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

    const anchorDay = cycleDay || 1;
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

    // Refuse a file from a different organization than the saved data
    // before anything is saved.
    const check = await invoke("checkUsageFile", {
      orgId: [...orgIds][0],
    });
    if (check?.denied)
      throw new Error("You are not in the rovo-usage-admins group");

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

  const onFile = (file, input) => {
    if (!file) return;
    setSt({ phase: "reading", name: file.name });
    Papa.parse(file, {
      header: true,
      skipEmptyLines: true,
      transformHeader: (h) => h.trim(),
      complete: (res) => {
        processRows(res.data, res.meta.fields || [])
          .catch((e) =>
            setSt((s) => ({ ...s, phase: "error", msg: e.message })),
          )
          .finally(() => {
            if (input) input.value = "";
          });
      },
      error: (e) => setSt((s) => ({ ...s, phase: "error", msg: e.message })),
    });
  };

  const busy = st.phase === "reading" || st.phase === "saving";

  return (
    <Card
      title="Usage export"
      description="Step 1 of 2. The file is read in your browser; only daily totals per person, agent and feature are saved."
    >
      <ol className="steps">
        <li>
          <span>
            Go to <Path steps={PATHS.usage} />.
          </span>
        </li>
        <li>
          <span>
            Choose up to the <b>last 90 days</b>. Atlassian emails you a
            download link (it expires after 24 hours).
          </span>
        </li>
        <li>
          <span>Drop the file below.</span>
        </li>
        <li>
          <span>
            Repeat <b>every week</b>. A new upload replaces the billing cycles
            it covers, so overlaps are fine.
          </span>
        </li>
      </ol>
      <DropZone
        busy={busy}
        label="Drop the usage CSV here"
        hint="Or browse for the file on your computer"
        onFile={onFile}
      />
      {st.phase === "reading" && (
        <SectionMessage appearance="information">
          Reading {st.name}…
        </SectionMessage>
      )}
      {st.phase === "saving" && (
        <SectionMessage appearance="information">Saving totals…</SectionMessage>
      )}
      {st.phase === "error" && (
        <SectionMessage appearance="error" title="Upload failed">
          {st.msg}
        </SectionMessage>
      )}
      {st.phase === "done" && (
        <div className="upload-result">
          <SectionMessage appearance="success" title="Usage export saved">
            {num.format(st.count)} rows from{" "}
            {plural(st.people, "person", "people")} and{" "}
            {plural(st.agents, "agent", "agents")}, {num.format(st.total)}{" "}
            credits in total. Latest event {st.latest}.
            {st.skipped
              ? ` ${plural(st.skipped, "row was", "rows were")} skipped.`
              : ""}
          </SectionMessage>
          <div className="tbl-wrap">
            <table className="tbl tbl--compact">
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
                    <td className="subtle-cell">
                      {c.partial
                        ? "May be partial: export starts mid-cycle"
                        : ""}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </Card>
  );
}

const AGENT_ID_RE = /^[0-9a-f-]{36}$/;
const AGENT_DOMAIN = "@connect.atlassian.com";

function NamesUpload({ agentNames, peopleNames, onDone }) {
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
          const col = (name) => cols.find((f) => f.toLowerCase() === name);
          const pick = (...names) => names.map(col).find(Boolean);
          const idKey = pick("user id", "agent id", "account id", "id");
          const nameKey = pick("user name", "agent name", "name");
          const emailKey = pick("email", "email address");
          if (!idKey || !nameKey)
            throw new Error(
              "This file needs an ID column (User id) and a name column (User name). Use the users export or the agents export.",
            );

          // Only account IDs that appear in the usage data are kept.
          const usage = await invoke("getUsagePersonIds");
          if (usage?.denied)
            throw new Error("You are not in the rovo-usage-admins group");
          const inUsage = new Set(usage?.ids || []);
          if (!inUsage.size)
            throw new Error(
              "Upload the usage export first (Step 1). Names are matched against the people in it.",
            );

          const agents = [];
          const people = [];
          for (const row of res.data) {
            const name = String(row[nameKey] || "").trim();
            if (!name) continue;
            const email = emailKey
              ? String(row[emailKey] || "")
                  .trim()
                  .toLowerCase()
              : "";
            const id = String(row[idKey] || "").trim();
            // Agents: the usage export's agent ID is the part of the agent's
            // email before @connect.atlassian.com (or the ID itself when the
            // file has no email column). Other @connect accounts are apps.
            if (
              email.endsWith(AGENT_DOMAIN) ||
              (!email && AGENT_ID_RE.test(id))
            ) {
              const agentId = email ? email.split("@")[0] : id;
              if (AGENT_ID_RE.test(agentId)) agents.push({ id: agentId, name });
              continue;
            }
            if (inUsage.has(id)) people.push({ id, name });
          }
          if (!agents.length && !people.length)
            throw new Error(
              "No agents or people from the usage data were found in this file. Check it's from the same organization.",
            );
          setSt((s) => ({ ...s, phase: "saving" }));
          const r = await invoke("saveNames", { agents, people });
          if (r?.denied)
            throw new Error("You are not in the rovo-usage-admins group");
          setSt({
            phase: "done",
            agents: r.agents ?? 0,
            people: r.people ?? 0,
            missing: inUsage.size - (r.people ?? 0),
          });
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
    <Card
      title="Names"
      description="Step 2 of 2. Turns IDs into names. Only names are saved; emails and people who didn't use Rovo stay in your browser."
    >
      <ol className="steps">
        <li>
          <span>Upload the usage export first (Step 1).</span>
        </li>
        <li>
          <span>
            People: <Path steps={PATHS.users} />. Open the emailed link,
            download the CSV and drop it below.
          </span>
        </li>
        <li>
          <span>
            Agents (optional): <Path steps={PATHS.agents} />. Older menus show{" "}
            <b>Rovo → Agents</b>. Drop that CSV below too. This page needs an
            organization admin and Atlassian Guard Premium; without it, agents
            show as short IDs.
          </span>
        </li>
        <li>
          <span>
            Upload both again after each usage export. New names are added;
            nothing is lost.
          </span>
        </li>
      </ol>
      <div className="status-line">
        {peopleNames || agentNames ? (
          <Lozenge appearance="success">
            {num.format(peopleNames?.count || 0)} people,{" "}
            {num.format(agentNames?.count || 0)} agents
          </Lozenge>
        ) : (
          <Lozenge>Not uploaded</Lozenge>
        )}
        <span className="subtle">
          {peopleNames?.at || agentNames?.at
            ? `People updated ${peopleNames?.at ? dateTimeOf(peopleNames.at) : "never"}, agents ${agentNames?.at ? dateTimeOf(agentNames.at) : "never"}.`
            : "Upload the usage export first, then the users and agents exports."}
        </span>
      </div>
      <DropZone
        busy={busy}
        label="Drop the users or agents export CSV here"
        hint="The users export or the agents export"
        onFile={onFile}
      />
      {st.phase === "reading" && (
        <SectionMessage appearance="information">
          Reading {st.name}…
        </SectionMessage>
      )}
      {st.phase === "saving" && (
        <SectionMessage appearance="information">Saving names…</SectionMessage>
      )}
      {st.phase === "done" && (
        <SectionMessage appearance="success" title="Names saved">
          Now {plural(st.people, "person", "people")} and{" "}
          {plural(st.agents, "agent", "agents")} in total.
          {st.missing > 0
            ? ` ${plural(st.missing, "person", "people")} in the usage data weren't in this file.`
            : ""}
        </SectionMessage>
      )}
      {st.phase === "error" && (
        <SectionMessage appearance="error" title="Upload failed">
          {st.msg}
        </SectionMessage>
      )}
    </Card>
  );
}

/* =====================================================================
   Weekly pattern
   ===================================================================== */

function WeeklyPattern({ pattern }) {
  const { avg, daysCounted } = pattern;
  const known = avg.filter((v) => v != null);
  const max = Math.max(1, ...known);
  if (daysCounted < 7) {
    return (
      <Card
        className="weekly"
        title="Weekly pattern"
        description="Average credits for each day of the week."
      >
        <div className="weekly__empty">
          <Icon name="calendar" size={22} />
          <p className="subtle">
            Needs at least a week of daily history ({daysCounted} of 7 days so
            far). It fills in automatically.
          </p>
        </div>
      </Card>
    );
  }
  const busiest = avg.indexOf(Math.max(...known));
  const weekday = avg.slice(0, 5).filter((v) => v != null);
  const weekend = avg.slice(5).filter((v) => v != null);
  const wdAvg = weekday.length
    ? weekday.reduce((a, b) => a + b, 0) / weekday.length
    : null;
  const weAvg = weekend.length
    ? weekend.reduce((a, b) => a + b, 0) / weekend.length
    : null;
  const weekendLine =
    wdAvg && weAvg != null
      ? ` Weekends average ${Math.round(Math.abs(1 - weAvg / wdAvg) * 100)}% ${
          weAvg < wdAvg ? "less" : "more"
        } than weekdays.`
      : "";

  return (
    <Card
      className="weekly"
      title="Weekly pattern"
      description="Average credits for each day of the week."
    >
      <div className="weekly__grid" role="list">
        {avg.map((v, i) => {
          const level = v == null ? 0 : v / max;
          return (
            <div
              key={WEEKDAYS[i]}
              role="listitem"
              className={`wday ${i === busiest ? "is-top" : ""}`}
              aria-label={`${WEEKDAYS_LONG[i]}: ${v == null ? "no data" : `${num.format(Math.round(v))} credits on average`}`}
            >
              <span className="wday__col">
                <span
                  className={`wday__fill ${level > 0.55 ? "is-strong" : ""}`}
                  style={{
                    height: `${Math.max(6, level * 100)}%`,
                    "--i": level,
                  }}
                />
              </span>
              <span className="wday__name">{WEEKDAYS[i]}</span>
              <span className="wday__val">
                {v == null ? "—" : compact.format(v)}
              </span>
            </div>
          );
        })}
      </div>
      <p className="weekly__note">
        <b>{WEEKDAYS_LONG[busiest]}</b> are the busiest, at about{" "}
        {num.format(Math.round(avg[busiest]))} credits.{weekendLine}
      </p>
      <p className="subtle small">
        Based on {plural(daysCounted, "full day", "full days")} of history.
      </p>
    </Card>
  );
}

/* =====================================================================
   Trend line per person (People table)
   ===================================================================== */

function Sparkline({ values, unit = "days" }) {
  if (!values || !values.some((v) => v != null && v > 0)) {
    return <span className="spark-empty">Not enough data yet</span>;
  }
  const W = 104;
  const H = 28;
  const P = 3;
  const max = Math.max(1, ...values.map((v) => v || 0));
  const step = (W - 2 * P) / Math.max(1, values.length - 1);
  const pts = values.map((v, i) =>
    v == null ? null : [P + i * step, H - P - (v / max) * (H - 2 * P)],
  );
  let line = "";
  let area = "";
  let on = false;
  let segStart = null;
  let lastX = null;
  pts.forEach((pt) => {
    if (!pt) {
      if (on) area += `L${lastX},${H - P} L${segStart},${H - P} Z `;
      on = false;
      return;
    }
    line += `${on ? "L" : "M"}${pt[0]},${pt[1]} `;
    area += `${on ? "L" : "M"}${pt[0]},${pt[1]} `;
    if (!on) segStart = pt[0];
    lastX = pt[0];
    on = true;
  });
  if (on) area += `L${lastX},${H - P} L${segStart},${H - P} Z`;
  const last = [...pts].reverse().find(Boolean);
  const total = values.reduce((t, v) => t + (v || 0), 0);
  const label = `${num.format(total)} credits in the last ${values.length} ${unit}`;
  return (
    <span className="spark" title={label}>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        width={W}
        height={H}
        role="img"
        aria-label={label}
      >
        <path className="spark__area" d={area} />
        <path className="spark__line" d={line} />
        {last && (
          <circle className="spark__dot" cx={last[0]} cy={last[1]} r="2.5" />
        )}
      </svg>
    </span>
  );
}

/* =====================================================================
   Credits by feature
   ===================================================================== */

function FeaturesTab({ agentData, isAdmin, onOpenAdmin, sourceLabel }) {
  if (!agentData || agentData.denied) return null;
  const features = agentData.features || [];
  if (agentData.empty || !features.length) {
    return (
      <Card title="Credits by feature">
        <div className="empty-state">
          <span className="empty-state__art" aria-hidden="true">
            <Icon name="layers" size={28} />
          </span>
          <h3>No feature data yet</h3>
          <p className="subtle">
            Feature totals come from the usage export. An admin uploads it in
            the Admin tab
            {agentData.empty ? "" : ", or uploads it again to add features"}.
          </p>
          {isAdmin && (
            <button
              type="button"
              className="btn btn--primary"
              onClick={onOpenAdmin}
            >
              Go to Admin
            </button>
          )}
        </div>
      </Card>
    );
  }

  const total = features.reduce((t, f) => t + f.credits, 0) || 1;
  const top = features.slice(0, 5);
  const rest = features.slice(5).reduce((t, f) => t + f.credits, 0);
  const strip =
    rest > 0
      ? [...top, { id: "__other", name: "Everything else", credits: rest }]
      : top;
  const max = Math.max(...features.map((f) => f.credits), 1);

  return (
    <Card
      title="Credits by feature"
      description={`Which parts of Rovo used credits. ${sourceLabel || exportLabel(agentData)}`}
    >
      <div
        className="fstrip"
        role="img"
        aria-label="Share of credits by feature"
      >
        {strip.map((f, i) => (
          <span
            key={f.id}
            className={`fseg fseg--${i}`}
            style={{ width: `${(f.credits / total) * 100}%` }}
            title={`${f.name}: ${((f.credits / total) * 100).toFixed(1)}%`}
          />
        ))}
      </div>
      <ul className="flegend">
        {strip.map((f, i) => (
          <li key={f.id}>
            <i className={`fseg fseg--${i}`} />
            {f.name}
            <b>{((f.credits / total) * 100).toFixed(0)}%</b>
          </li>
        ))}
      </ul>

      <ul className="flist">
        {features.map((f) => (
          <li key={f.id}>
            <div className="flist__head">
              <span className="flist__name">{f.name}</span>
              <span className="flist__val">
                {num.format(f.credits)}
                <small>{((f.credits / total) * 100).toFixed(1)}%</small>
              </span>
            </div>
            <span className="flist__bar" aria-hidden="true">
              <span style={{ width: `${(f.credits / max) * 100}%` }} />
            </span>
            <p className="flist__meta">
              {plural(f.runs, "run", "runs")} by{" "}
              {plural(f.people, "person", "people")}
              {f.topAgents?.length
                ? `. Top sources: ${f.topAgents
                    .slice(0, 2)
                    .map((a) =>
                      /^No agent/.test(a.name) ? "Rovo directly" : a.name,
                    )
                    .join(", ")}.`
                : "."}
            </p>
          </li>
        ))}
      </ul>
    </Card>
  );
}

/* =====================================================================
   Copy summary (header button + dialog)
   ===================================================================== */

function SummaryDialog({ text, onClose, onCopied }) {
  const ref = useRef(null);
  const [status, setStatus] = useState(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
    const onKey = (e) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const copy = async () => {
    const ok = await copyText(text);
    setStatus(ok ? "copied" : "manual");
    if (ok) onCopied();
    else ref.current?.select();
  };

  return (
    <div
      className="overlay"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="summary-title"
      >
        <header className="dialog__head">
          <h2 id="summary-title">Share a summary</h2>
          <button
            type="button"
            className="btn btn--subtle btn--icon"
            onClick={onClose}
            aria-label="Close"
          >
            <Icon name="close" size={16} />
          </button>
        </header>
        <p className="subtle">
          Paste this into Slack, Teams or an email. The numbers are as of the
          latest upload.
        </p>
        <textarea
          ref={ref}
          className="dialog__text"
          readOnly
          value={text}
          rows={9}
        />
        {status === "manual" && (
          <SectionMessage appearance="information">
            Your browser blocked copying from this page. The text is selected:
            press Ctrl+C (or ⌘C) to copy it.
          </SectionMessage>
        )}
        <footer className="dialog__foot">
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
          <button type="button" className="btn btn--primary" onClick={copy}>
            <Icon name={status === "copied" ? "tick" : "copy"} size={16} />
            {status === "copied" ? "Copied" : "Copy summary"}
          </button>
        </footer>
      </div>
    </div>
  );
}

function Toast({ text }) {
  if (!text) return null;
  return (
    <div className="toast" role="status">
      <Icon name="tick" size={16} />
      {text}
    </div>
  );
}

/* =====================================================================
   Period switch: the last 30 / 60 / 90 days covered by the exports
   ===================================================================== */

const PERIODS = [
  { id: 30, label: "Last 30 days" },
  { id: 60, label: "Last 60 days" },
  { id: 90, label: "Last 90 days" },
];

function PeriodSwitch({ period, onChange }) {
  return (
    <div
      className="segmented period"
      role="radiogroup"
      aria-label="Time period"
    >
      {PERIODS.map((p) => (
        <button
          key={p.id}
          type="button"
          role="radio"
          aria-checked={period === p.id}
          className={period === p.id ? "is-selected" : ""}
          onClick={() => onChange(p.id)}
        >
          {p.label}
        </button>
      ))}
    </div>
  );
}

// Average credits per weekday from a list of { day, credits } (Mon = 0).
// Days without export data (null) and today (unfinished) are skipped.
function weekdayFromDaily(daily) {
  const todayIso = new Date().toISOString().slice(0, 10);
  const sums = Array(7).fill(0);
  const counts = Array(7).fill(0);
  for (const d of daily) {
    if (d.credits == null || d.day === todayIso) continue;
    const wd = (new Date(`${d.day}T00:00:00Z`).getUTCDay() + 6) % 7;
    sums[wd] += d.credits;
    counts[wd] += 1;
  }
  const avg = sums.map((v, i) => (counts[i] ? v / counts[i] : null));
  return { avg, counts, daysCounted: counts.reduce((x, y) => x + y, 0) };
}

// One line under the tabs saying where the 60/90-day numbers come from
// and whether the uploaded exports cover the whole period.
function RangeNotice({ range, isAdmin, onOpenAdmin }) {
  const { days, from, to, coverage } = range;
  const missingStart = Math.round(
    (Date.parse(coverage.from) - Date.parse(from)) / DAY,
  );
  const missingEnd = Math.round(
    (Date.parse(to) - Date.parse(coverage.to)) / DAY,
  );
  const gaps = missingStart > 0;
  return (
    <SectionMessage
      appearance={gaps ? "warning" : "information"}
      title={`Last ${days} days: ${shortDate(from)} – ${shortDate(to)}`}
      actions={
        gaps && isAdmin ? (
          <button type="button" className="btn" onClick={onOpenAdmin}>
            Upload an older export
          </button>
        ) : null
      }
    >
      These numbers come from the usage exports uploaded in Admin. The exports
      cover {shortDate(coverage.from)} – {shortDate(coverage.to)}.
      {gaps
        ? ` The first ${plural(missingStart, "day has", "days have")} no data yet.`
        : ""}
      {missingEnd > 1
        ? ` The last ${plural(missingEnd, "day", "days")} appear after a newer export is uploaded.`
        : ""}
    </SectionMessage>
  );
}

function RangeEmpty({ days, isAdmin, onOpenAdmin }) {
  return (
    <Card title={`Last ${days} days`}>
      <div className="empty-state">
        <span className="empty-state__art" aria-hidden="true">
          <Icon name="calendar" size={28} />
        </span>
        <h3>No exports cover the last {days} days</h3>
        <p className="subtle">
          Longer periods are built from the usage exports uploaded in Admin.
          Export at least the last {days} days from Atlassian Administration
          (Usage → Meters → Rovo credits → Export data) and upload it.
        </p>
        {isAdmin && (
          <button
            type="button"
            className="btn btn--primary"
            onClick={onOpenAdmin}
          >
            Go to Admin
          </button>
        )}
      </div>
    </Card>
  );
}

/* =====================================================================
   60 / 90-day chart: credits per day with a 7-day average line
   ===================================================================== */

function RangeChart({ range }) {
  const [hover, setHover] = useState(null);
  const { daily, days } = range;

  // 7-day rolling average over days that have data (needs 3+ days).
  const avg = daily.map((d, i) => {
    const win = daily
      .slice(Math.max(0, i - 6), i + 1)
      .filter((x) => x.credits != null);
    return d.credits == null || win.length < 3
      ? null
      : win.reduce((t, x) => t + x.credits, 0) / win.length;
  });
  const covered = daily.filter((d) => d.credits != null);

  const W = 960;
  const H = 280;
  const L = 56;
  const R = 20;
  const T = 16;
  const B = 34;
  const iw = W - L - R;
  const ih = H - T - B;
  const bw = iw / daily.length;
  const yMax = niceMax(Math.max(1, ...covered.map((d) => d.credits)));
  const y = (v) => T + ih - (Math.min(v, yMax) / yMax) * ih;
  const xMid = (i) => L + i * bw + bw / 2;

  let line = "";
  let on = false;
  avg.forEach((v, i) => {
    if (v == null) {
      on = false;
      return;
    }
    line += `${on ? "L" : "M"}${xMid(i)},${y(v)} `;
    on = true;
  });

  // Shade runs of days the exports don't reach.
  const gaps = [];
  let gapStart = null;
  daily.forEach((d, i) => {
    if (d.credits == null && gapStart == null) gapStart = i;
    if ((d.credits != null || i === daily.length - 1) && gapStart != null) {
      const end = d.credits == null ? i + 1 : i;
      gaps.push([gapStart, end]);
      gapStart = null;
    }
  });

  const hp = hover != null ? daily[hover] : null;
  const tipLeft = hover != null ? (xMid(hover) / W) * 100 : 0;
  const labelEvery = days > 60 ? 10 : 7;

  return (
    <Card
      title={`Usage over the last ${days} days`}
      description="Credits per day from the uploaded exports. The line is the 7-day average, which smooths out weekends."
    >
      <div className="chart" onMouseLeave={() => setHover(null)}>
        <svg
          viewBox={`0 0 ${W} ${H}`}
          role="img"
          aria-label={`Credits per day over the last ${days} days`}
        >
          {gaps.map(([a, b]) => (
            <g key={`g${a}`}>
              <rect
                className="c-nodata"
                x={L + a * bw}
                y={T}
                width={(b - a) * bw}
                height={ih}
              />
              {(b - a) * bw > 70 && (
                <text
                  className="c-axis"
                  x={L + ((a + b) / 2) * bw}
                  y={T + ih / 2}
                  textAnchor="middle"
                >
                  No export data
                </text>
              )}
            </g>
          ))}
          {[0, 0.25, 0.5, 0.75, 1].map((t) => (
            <g key={t}>
              <line
                className={t === 0 ? "c-base" : "c-grid"}
                x1={L}
                x2={W - R}
                y1={T + ih - t * ih}
                y2={T + ih - t * ih}
              />
              <text
                className="c-axis"
                x={L - 10}
                y={T + ih - t * ih + 4}
                textAnchor="end"
              >
                {compact.format(yMax * t)}
              </text>
            </g>
          ))}
          {daily.map((d, i) =>
            d.credits ? (
              <rect
                key={d.day}
                className={`c-bar ${hover === i ? "is-hover" : ""}`}
                x={L + i * bw + bw * 0.15}
                width={bw * 0.7}
                y={y(d.credits)}
                height={Math.max(1, T + ih - y(d.credits))}
                rx={Math.min(2, bw * 0.2)}
              />
            ) : null,
          )}
          {line && <path className="c-avg" d={line} />}
          {daily.map((d, i) =>
            i % labelEvery === 0 ? (
              <text
                key={`x${d.day}`}
                className="c-axis"
                x={xMid(i)}
                y={H - 10}
                textAnchor="middle"
              >
                {shortDate(d.day)}
              </text>
            ) : null,
          )}
          {hover != null && (
            <line
              className="c-hover"
              x1={xMid(hover)}
              x2={xMid(hover)}
              y1={T}
              y2={T + ih}
            />
          )}
          {daily.map((d, i) => (
            <rect
              key={`h${d.day}`}
              x={L + i * bw}
              y={T}
              width={bw}
              height={ih}
              fill="transparent"
              onMouseEnter={() => setHover(i)}
              onClick={() => setHover(i)}
            />
          ))}
        </svg>
        {hp && (
          <div
            className={`tip ${tipLeft > 70 ? "tip--left" : ""}`}
            style={{ left: `${tipLeft}%` }}
          >
            <strong>{dayName(hp.day)}</strong>
            {hp.credits == null ? (
              <span className="tip__muted">
                Not covered by the uploaded exports
              </span>
            ) : (
              <>
                <span>
                  Credits
                  <b>{num.format(hp.credits)}</b>
                </span>
                {avg[hover] != null && (
                  <span>
                    7-day average
                    <b>{num.format(Math.round(avg[hover]))}</b>
                  </span>
                )}
              </>
            )}
          </div>
        )}
      </div>
      <div className="chart-legend">
        <span>
          <i className="sw sw--bar" /> Credits per day
        </span>
        <span>
          <i className="sw sw--avg" /> 7-day average
        </span>
        <span>
          <i className="sw sw--nodata" /> No export data
        </span>
        <span className="chart-legend__note">Days in UTC.</span>
      </div>
    </Card>
  );
}

/* =====================================================================
   60 / 90-day People table (from exports)
   ===================================================================== */

function RangePeopleTab({ range }) {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(null);
  const [page, setPage] = useState(0);
  const total = range.total || 1;
  const enriched = useMemo(
    () => range.rows.map((r) => ({ ...r, share: (r.usage / total) * 100 })),
    [range.rows, total],
  );
  const [sorted, sort, onSort] = useSort(enriched, "usage");
  useEffect(() => setPage(0), [q, sort]);

  const term = q.trim().toLowerCase();
  const rows = sorted.filter(
    (r) => !term || r.name.toLowerCase().includes(term),
  );
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const pageRows = rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  const weeks = range.rows[0]?.trend?.length || Math.ceil(range.days / 7);

  return (
    <Card
      title="People"
      description={`${plural(range.rows.length, "person", "people")} used credits in the last ${range.days} days. Select a name to see which agents they used.`}
      actions={
        <label className="search">
          <Icon name="search" size={16} />
          <input
            type="search"
            placeholder="Search by name"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            aria-label="Search people by name"
          />
        </label>
      }
    >
      <div className="tbl-wrap">
        <table className="tbl">
          <thead>
            <tr>
              <SortTh label="Name" k="name" sort={sort} onSort={onSort} />
              <SortTh
                label="Credits"
                k="usage"
                sort={sort}
                onSort={onSort}
                numeric
              />
              <SortTh
                label="Share of total"
                k="share"
                sort={sort}
                onSort={onSort}
                numeric
              />
              <th className="trend-th">Per week ({weeks} weeks)</th>
              <SortTh
                label="Runs"
                k="runs"
                sort={sort}
                onSort={onSort}
                numeric
              />
              <SortTh
                label="Agents used"
                k="agents"
                sort={sort}
                onSort={onSort}
                numeric
              />
            </tr>
          </thead>
          <tbody>
            {pageRows.map((r) => {
              const isOpen = open === r.id;
              const deactivated =
                r.status === "inactive" || r.status === "closed";
              return (
                <React.Fragment key={r.id}>
                  <tr className={`row ${isOpen ? "is-open" : ""}`}>
                    <td>
                      <button
                        type="button"
                        className="who"
                        aria-expanded={isOpen}
                        onClick={() => setOpen(isOpen ? null : r.id)}
                      >
                        <span className="chev">
                          <Icon name="chevron" size={14} />
                        </span>
                        <Avatar name={r.name} id={r.id} />
                        <span className="who__text">
                          <span className="who__name">
                            {r.name}
                            {deactivated && <Lozenge>Deactivated</Lozenge>}
                          </span>
                        </span>
                      </button>
                    </td>
                    <td className="num strong">{num.format(r.usage)}</td>
                    <td className="num">
                      <span className="share-cell">
                        <ShareBar pct={r.share} />
                        <span className="share-cell__pct">
                          {r.share.toFixed(1)}%
                        </span>
                      </span>
                    </td>
                    <td className="trend-cell">
                      <Sparkline values={r.trend} unit="weeks" />
                    </td>
                    <td className="num">{num.format(r.runs)}</td>
                    <td className="num">{num.format(r.agents)}</td>
                  </tr>
                  {isOpen && (
                    <tr className="drill">
                      <td colSpan="6">
                        <PersonAgents
                          list={range.userAgents?.[r.id]}
                          agentData={range}
                        />
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              );
            })}
            {rows.length === 0 && (
              <tr>
                <td colSpan="6" className="empty">
                  No one matches “{q}”. Try part of a name.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <Pagination
        page={page}
        pages={pages}
        onChange={setPage}
        total={rows.length}
        from={rows.length ? page * PAGE_SIZE + 1 : 0}
        to={Math.min(rows.length, (page + 1) * PAGE_SIZE)}
      />
    </Card>
  );
}

/* =====================================================================
   30/60/90-day usage card: the period's total, each billing cycle
   against the allowance, and what a 30-day month uses at this rate.
   ===================================================================== */

function RangeUsageCard({ range }) {
  const { days, from, to, total, daily, peopleCount, cycles = [] } = range;
  const allowance = range.allowance || 0;
  const animated = useCountUp(total);
  const covered = daily.filter((d) => d.credits != null);
  const perDay = covered.length ? total / covered.length : 0;
  const monthly = Math.round(perDay * 30);
  const monthlyPct = allowance ? (monthly / allowance) * 100 : 0;
  const busiest = covered.reduce(
    (b, d) => (!b || d.credits > b.credits ? d : b),
    null,
  );
  const scale = Math.max(allowance, ...cycles.map((c) => c.credits)) || 1;

  return (
    <section className="usage card">
      <div className="usage__top">
        <div>
          <p className="usage__eyebrow">Credits used in the last {days} days</p>
          <div className="big">
            <span className="big__num">{num.format(Math.round(animated))}</span>
            <span className="big__of">
              {shortDate(from)} – {shortDate(to)}
            </span>
          </div>
        </div>
        {allowance > 0 && (
          <div className="usage__pct">
            <span
              className={`ring ring--${tone(monthlyPct)}`}
              style={{ "--p": Math.min(monthlyPct, 100) }}
            >
              <span className="ring__val">{Math.round(monthlyPct)}%</span>
            </span>
            <span className="subtle usage__pct-label">
              of the allowance per 30 days
            </span>
          </div>
        )}
      </div>

      <div className="cycles">
        <h3 className="cycles__title">
          By billing cycle
          <InfoTip label="About the billing cycle bars">
            Each bar is one billing cycle
            {allowance > 0
              ? `, measured against the allowance of ${num.format(allowance)} credits`
              : ""}
            . Only the days inside the chosen period are counted.
          </InfoTip>
        </h3>
        <ul className="cycles__list">
          {cycles.map((c) => {
            const pct = allowance ? (c.credits / allowance) * 100 : 0;
            const endShown = new Date(`${c.end}T00:00:00Z`);
            return (
              <li key={c.start}>
                <span className="cycles__label">
                  {shortDate(c.start)} – {monthDay(endShown)}
                  {c.current ? (
                    <Lozenge appearance="inprogress">This cycle</Lozenge>
                  ) : !c.inWindow ? (
                    <Lozenge>Partly in period</Lozenge>
                  ) : null}
                </span>
                <span className="cycles__track" aria-hidden="true">
                  <span
                    className={`cycles__fill ${pct >= 100 ? "is-over" : pct >= 80 ? "is-high" : ""}`}
                    style={{ width: `${(c.credits / scale) * 100}%` }}
                  />
                  {allowance > 0 && (
                    <span
                      className="cycles__cap"
                      style={{ left: `${(allowance / scale) * 100}%` }}
                    />
                  )}
                </span>
                <span className="cycles__val">
                  {num.format(c.credits)}
                  {allowance > 0 && (
                    <small>{Math.round(pct)}% of allowance</small>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      </div>

      <div className="figures">
        <Figure
          icon="trend"
          label="Average per day"
          value={num.format(Math.round(perDay))}
          hint={`over ${plural(covered.length, "day", "days")} with export data`}
          tip="Total credits divided by the days the uploaded exports cover."
        />
        <Figure
          icon="calendar"
          label="A 30-day month at this rate"
          value={num.format(monthly)}
          hint={
            allowance > 0
              ? `${Math.round(monthlyPct)}% of the ${compact.format(allowance)} allowance`
              : "Set the allowance in Admin to compare"
          }
          toneName={allowance > 0 ? tone(monthlyPct) : undefined}
          tip="The average per day multiplied by 30."
        />
        <Figure
          icon="bars"
          label="Busiest day"
          value={busiest ? num.format(busiest.credits) : "—"}
          hint={busiest ? dayName(busiest.day) : "No data"}
        />
        <Figure
          icon="person"
          label="People"
          value={num.format(peopleCount)}
          hint={`used credits in these ${days} days`}
        />
      </div>

      <footer className="usage__foot">
        <Lozenge>From exports</Lozenge>
        <span>Built from the usage exports uploaded in Admin.</span>
      </footer>
    </section>
  );
}

function RangeHighlights({ range, onOpen }) {
  const topPerson = range.rows[0] || null;
  const topAgent = (range.agents || []).find((a) => a.id) || null;
  const topFeature = (range.features || [])[0] || null;
  const week = weekdayFromDaily(range.daily);
  const known = week.avg.filter((v) => v != null);
  const busiestDay = known.length ? week.avg.indexOf(Math.max(...known)) : -1;
  const total = range.total || 1;

  const tiles = [
    {
      key: "person",
      tab: "people",
      label: "Top person",
      value: topPerson?.name,
      hint: topPerson
        ? `${num.format(topPerson.usage)} credits, ${Math.round((topPerson.usage / total) * 100)}% of the total`
        : "No usage",
      icon: topPerson ? (
        <Avatar name={topPerson.name} id={topPerson.id} size="lg" />
      ) : null,
      iconName: "person",
    },
    {
      key: "agent",
      tab: "agents",
      label: "Top agent",
      value: topAgent?.name,
      hint: topAgent
        ? `${num.format(topAgent.credits)} credits`
        : "No agent usage",
      iconName: "agent",
    },
    {
      key: "feature",
      tab: "features",
      label: "Top feature",
      value: topFeature?.name,
      hint: topFeature
        ? `${num.format(topFeature.credits)} credits, ${Math.round((topFeature.credits / total) * 100)}% of the total`
        : "No feature data",
      iconName: "layers",
    },
    {
      key: "weekday",
      tab: "overview",
      label: "Busiest weekday",
      value: busiestDay >= 0 ? WEEKDAYS_LONG[busiestDay] : null,
      hint:
        busiestDay >= 0
          ? `about ${num.format(Math.round(week.avg[busiestDay]))} credits on average`
          : "Needs a week of data",
      iconName: "calendar",
    },
  ];

  return (
    <div className="highlights">
      {tiles.map((t) => (
        <button
          key={t.key}
          type="button"
          className="hl hl--link"
          onClick={() => onOpen(t.tab)}
          disabled={!t.value}
        >
          {t.icon || (
            <span className="hl__icon">
              <Icon name={t.iconName} size={18} />
            </span>
          )}
          <div className="hl__body">
            <span className="hl__label">{t.label}</span>
            <span className="hl__value hl__value--name">{t.value || "—"}</span>
            <span className="hl__hint">{t.hint}</span>
          </div>
          {t.value && (
            <span className="hl__go" aria-hidden="true">
              <Icon name="chevron" size={16} />
            </span>
          )}
        </button>
      ))}
    </div>
  );
}

/* =====================================================================
   Tabs — Atlassian style, arrow keys move between tabs
   ===================================================================== */

function Tabs({ tabs, active, onChange }) {
  const refs = useRef({});
  const onKey = (e, i) => {
    let next = null;
    if (e.key === "ArrowRight") next = (i + 1) % tabs.length;
    if (e.key === "ArrowLeft") next = (i - 1 + tabs.length) % tabs.length;
    if (e.key === "Home") next = 0;
    if (e.key === "End") next = tabs.length - 1;
    if (next != null) {
      e.preventDefault();
      onChange(tabs[next].id);
      refs.current[tabs[next].id]?.focus();
    }
  };
  return (
    <div className="tabs" role="tablist" aria-label="Dashboard sections">
      {tabs.map((t, i) => (
        <button
          key={t.id}
          ref={(el) => {
            refs.current[t.id] = el;
          }}
          type="button"
          role="tab"
          id={`tab-${t.id}`}
          aria-selected={active === t.id}
          aria-controls={`panel-${t.id}`}
          tabIndex={active === t.id ? 0 : -1}
          className={`tab ${active === t.id ? "is-active" : ""}`}
          onClick={() => onChange(t.id)}
          onKeyDown={(e) => onKey(e, i)}
        >
          {t.label}
          {t.count != null && (
            <span className="tab__count">{num.format(t.count)}</span>
          )}
        </button>
      ))}
    </div>
  );
}

/* =====================================================================
   Glossary — "About these numbers"
   ===================================================================== */

function Glossary() {
  return (
    <details className="glossary">
      <summary>
        <Icon name="help" size={16} />
        About these numbers
        <span className="glossary__chev">
          <Icon name="chevron" size={14} />
        </span>
      </summary>
      <dl>
        <div>
          <dt>Credit</dt>
          <dd>
            The unit Rovo uses to measure AI work. Bigger tasks use more
            credits.
          </dd>
        </div>
        <div>
          <dt>Allowance</dt>
          <dd>
            The credits included in your plan for one cycle. An admin can enter
            it in Admin to compare usage against it.
          </dd>
        </div>
        <div>
          <dt>Cycle</dt>
          <dd>
            The month-long billing period. It starts on the day of the month set
            in Admin.
          </dd>
        </div>
        <div>
          <dt>Last 30 / 60 / 90 days</dt>
          <dd>
            Counted back from the latest day in the uploaded exports. Days the
            exports don't reach are shown as “No export data”.
          </dd>
        </div>
        <div>
          <dt>Where the data comes from</dt>
          <dd>
            Usage and users exports from Atlassian Administration, uploaded by
            an admin. The app keeps display names but never emails.
          </dd>
        </div>
      </dl>
    </details>
  );
}

/* =====================================================================
   Page states
   ===================================================================== */

function LoadingPage() {
  return (
    <div className="page" aria-busy="true">
      <div className="header">
        <div>
          <span className="sk sk--title" />
          <span className="sk sk--line" />
        </div>
      </div>
      <span className="sk sk--banner" />
      <div className="card">
        <span className="sk sk--big" />
        <span className="sk sk--meter" />
        <div className="figures">
          {[0, 1, 2, 3].map((i) => (
            <span key={i} className="sk sk--fig" />
          ))}
        </div>
      </div>
      <span className="visually-hidden">Loading Rovo usage…</span>
    </div>
  );
}

function MessagePage({ icon, title, children, action }) {
  return (
    <div className="page">
      <div className="message">
        <span className="message__art">
          <Icon name={icon} size={28} />
        </span>
        <h2>{title}</h2>
        <div className="subtle">{children}</div>
        {action}
      </div>
    </div>
  );
}

/* =====================================================================
   Where things are in Atlassian Administration (admin.atlassian.com).
   Kept in one place so the wording is easy to update.
   ===================================================================== */

// Menu names as of December 2026. Atlassian emails a download link for
// every export; the usage export link expires after 24 hours.
const PATHS = {
  groups: ["Directory", "Groups", "Create group"],
  usage: ["Usage", "Meters", "Rovo credits", "Export data"],
  users: ["Directory", "Users", "••• More", "Export users"],
  agents: ["AI and Rovo", "Agents", "Export agents"],
};

function Path({ steps }) {
  return (
    <span className="path">
      <b>Atlassian Administration</b>
      {steps.map((x) => (
        <React.Fragment key={x}>
          {" → "}
          <b>{x}</b>
        </React.Fragment>
      ))}
    </span>
  );
}

/* =====================================================================
   Setup guide: shown on the home page until setup is done, and at the
   top of the Admin tab.
   ===================================================================== */

function setupSteps(status) {
  const { role, exports, peopleNames, settings } = status;
  return [
    {
      key: "groups",
      title: "Create two groups",
      done: !!role?.admin,
      body: (
        <>
          In <Path steps={PATHS.groups} />, create these two groups with exactly
          these names:
          <table className="tbl tbl--compact guide__roles">
            <thead>
              <tr>
                <th>Group</th>
                <th>Who to add</th>
                <th>What they can do</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>
                  <code>rovo-usage-admins</code>
                </td>
                <td>People who upload the exports (usually org admins)</td>
                <td>See everything, upload CSVs, change settings</td>
              </tr>
              <tr>
                <td>
                  <code>rovo-usage-viewers</code>
                </td>
                <td>Managers, team leads, finance</td>
                <td>See the dashboard only, as set in Admin</td>
              </tr>
            </tbody>
          </table>
        </>
      ),
    },
    {
      key: "members",
      title: "Add people to the groups",
      done: !!role?.admin,
      body: (
        <>
          Open each group and select <b>Add group members</b>. Only members of
          these two groups can open this page; being a Jira or site admin isn't
          enough. To give someone access later, add them to the right group.
        </>
      ),
    },
    {
      key: "usage",
      title: "Upload the usage export",
      done: !!exports,
      admin: true,
      body: (
        <>
          In <Path steps={PATHS.usage} />, export up to the last 90 days.
          Download the CSV from the emailed link (it expires after 24 hours) and
          drop it on the <b>Usage export</b> card in the Admin tab.
        </>
      ),
    },
    {
      key: "names",
      title: "Upload the users export (and agents, if you can)",
      done: !!peopleNames,
      admin: true,
      body: (
        <>
          Export people from <Path steps={PATHS.users} /> and, optionally,
          agents from <Path steps={PATHS.agents} /> (older menus:{" "}
          <b>Rovo → Agents</b>; needs Atlassian Guard Premium). Atlassian emails
          a link for each. Drop both CSVs on the <b>Names</b> card. Without
          them, people and agents show as short IDs.
        </>
      ),
    },
    {
      key: "settings",
      title: "Choose what viewers see",
      done: !!settings?.saved,
      admin: true,
      body: (
        <>
          In the <b>Settings</b> card, pick <b>Totals only</b>,{" "}
          <b>Anonymous people</b> or <b>Names</b>, and add your allowance and
          the day your cycle starts. Then select <b>Save settings</b>.
        </>
      ),
    },
  ];
}

function SetupGuide({ status, onOpenAdmin, inAdmin = false }) {
  const steps = setupSteps(status);
  const done = steps.filter((x) => x.done).length;
  const complete = done === steps.length;
  const next = steps.find((x) => !x.done);

  return (
    <details className="card guide" open={!complete}>
      <summary className="guide__head">
        <span className="guide__title">
          <Icon name={complete ? "check" : "info"} size={20} />
          <span>
            <b>{complete ? "Setup complete" : "Set up Rovo usage"}</b>
            <span className="subtle">
              {" "}
              {done} of {steps.length} steps done
            </span>
          </span>
        </span>
        <span className="guide__chev">
          <Icon name="chevron" size={14} />
        </span>
      </summary>
      <ol className="guide__steps">
        {steps.map((x) => (
          <li
            key={x.key}
            className={`guide__step ${x.done ? "is-done" : ""} ${next === x ? "is-next" : ""}`}
          >
            <span className="guide__mark" aria-hidden="true">
              {x.done ? <Icon name="tick" size={14} /> : null}
            </span>
            <div>
              <h3>
                {x.title}
                {x.done && <span className="visually-hidden"> (done)</span>}
              </h3>
              <div className="subtle">{x.body}</div>
            </div>
          </li>
        ))}
      </ol>
      {!inAdmin && next?.admin && (
        <div className="guide__actions">
          <button
            type="button"
            className="btn btn--primary"
            onClick={onOpenAdmin}
          >
            Go to Admin
          </button>
        </div>
      )}
    </details>
  );
}

// What a viewer sees before an admin has uploaded anything.
function NoDataYet() {
  return (
    <Card title="No usage data yet">
      <div className="empty-state">
        <span className="empty-state__art" aria-hidden="true">
          <Icon name="file" size={28} />
        </span>
        <h3>Your admin hasn't uploaded any exports yet</h3>
        <p className="subtle">
          The numbers here come from CSV exports that someone in{" "}
          <b>rovo-usage-admins</b> uploads. Check back later, or ask them to
          upload the latest Rovo credits export.
        </p>
      </div>
    </Card>
  );
}

/* =====================================================================
   People's names come from the users export (stored by the backend).
   Anyone without a stored name shows as a short ID.
   ===================================================================== */

function fallbackName(id) {
  if (id.startsWith("p-")) return `Person ${id.slice(2, 6).toUpperCase()}`;
  return `Unknown user (…${id.slice(-6)})`;
}

// Puts display names into a range result (people rows and agent users).
function withNames(range) {
  if (!range) return range;
  return {
    ...range,
    rows: range.rows.map((r) => ({ ...r, name: r.name || fallbackName(r.id) })),
    agents: range.agents.map((a) => ({
      ...a,
      users: (a.users || []).map((u) => ({
        ...u,
        name: u.name || fallbackName(u.id),
      })),
    })),
  };
}

/* =====================================================================
   Settings (Admin): allowance, cycle start, what viewers see, delete
   ===================================================================== */

const VIEWER_OPTIONS = [
  {
    id: "totals",
    label: "Totals only",
    help: "Viewers see overall, agent and feature totals. No per-person data.",
  },
  {
    id: "pseudonyms",
    label: "Anonymous people",
    help: "Viewers see per-person usage under labels like “Person 3F2A”.",
  },
  {
    id: "names",
    label: "Names",
    help: "Viewers see each person's name and usage.",
  },
];

function SettingsCard({ settings, onSaved, onDeleted }) {
  const [allowance, setAllowance] = useState(
    settings.allowance == null ? "" : String(settings.allowance),
  );
  const [cycleDay, setCycleDay] = useState(String(settings.cycleDay || 1));
  const [mode, setMode] = useState(settings.viewerMode);
  const [ack, setAck] = useState(!!settings.acknowledged);
  const [st, setSt] = useState({ phase: "idle" });
  const [confirmDelete, setConfirmDelete] = useState(false);

  const needsAck = mode === "names" && !settings.acknowledged;

  const save = async () => {
    setSt({ phase: "saving" });
    try {
      const res = await invoke("saveSettings", {
        allowance: allowance.trim() === "" ? null : Number(allowance),
        cycleDay: Number(cycleDay),
        viewerMode: mode,
        acknowledge: mode === "names" && ack,
      });
      if (res?.denied) throw new Error("Only app admins can change settings");
      setSt({ phase: "idle" });
      onSaved();
    } catch (e) {
      setSt({ phase: "error", message: e.message });
    }
  };

  const wipe = async () => {
    setSt({ phase: "deleting" });
    try {
      const res = await invoke("deleteAllData");
      if (res?.denied) throw new Error("Only app admins can delete data");
      setConfirmDelete(false);
      setSt({ phase: "idle" });
      onDeleted();
    } catch (e) {
      setSt({ phase: "error", message: e.message });
    }
  };

  const busy = st.phase === "saving" || st.phase === "deleting";

  return (
    <Card
      title="Settings"
      description="Applies to everyone who opens this page."
      className="settings"
    >
      {st.phase === "error" && (
        <SectionMessage appearance="error" title="Couldn't save">
          {st.message}
        </SectionMessage>
      )}

      <div className="settings__row">
        <label className="field">
          <span className="field__label">Allowance per cycle (credits)</span>
          <input
            className="input"
            inputMode="numeric"
            value={allowance}
            onChange={(e) => setAllowance(e.target.value.replace(/[^\d]/g, ""))}
            placeholder="Optional"
          />
          <span className="field__help">
            Shown as a percentage. Leave empty to hide it.
          </span>
        </label>
        <label className="field">
          <span className="field__label">Cycle starts on day</span>
          <select
            className="input"
            value={cycleDay}
            onChange={(e) => setCycleDay(e.target.value)}
          >
            {Array.from({ length: 28 }, (_, i) => (
              <option key={i + 1} value={i + 1}>
                {i + 1}
              </option>
            ))}
          </select>
          <span className="field__help">
            The day of the month your Rovo credits reset.
          </span>
        </label>
      </div>

      <fieldset className="field">
        <legend className="field__label">
          What people in rovo-usage-viewers see
        </legend>
        {VIEWER_OPTIONS.map((o) => (
          <label key={o.id} className="check">
            <input
              type="radio"
              name="viewer-mode"
              checked={mode === o.id}
              onChange={() => setMode(o.id)}
            />
            <span>
              <b>{o.label}</b>
              <span className="field__help settings__help">{o.help}</span>
            </span>
          </label>
        ))}
        {needsAck && (
          <label className="check settings__ack">
            <input
              type="checkbox"
              checked={ack}
              onChange={(e) => setAck(e.target.checked)}
            />
            <span>
              I confirm my organization allows the people in this group to see
              each person's Rovo usage.
            </span>
          </label>
        )}
        <span className="field__help">
          Admins always see names. Names come from the users export; emails are
          never stored.
        </span>
      </fieldset>

      <div className="settings__actions">
        <button
          type="button"
          className="btn btn--primary"
          onClick={save}
          disabled={busy || (needsAck && !ack)}
        >
          {st.phase === "saving" ? "Saving…" : "Save settings"}
        </button>
      </div>

      <div className="settings__danger">
        <div>
          <h3>Delete all data</h3>
          <p className="subtle">
            Removes every uploaded export and agent name. Settings stay.
          </p>
        </div>
        {confirmDelete ? (
          <div className="settings__actions">
            <button
              type="button"
              className="btn btn--danger"
              onClick={wipe}
              disabled={busy}
            >
              {st.phase === "deleting" ? "Deleting…" : "Yes, delete everything"}
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => setConfirmDelete(false)}
              disabled={busy}
            >
              Cancel
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="btn"
            onClick={() => setConfirmDelete(true)}
          >
            Delete all data
          </button>
        )}
      </div>
    </Card>
  );
}

/* =====================================================================
   App
   ===================================================================== */

export default function App() {
  const [state, setState] = useState({ loading: true });
  const [tab, setTab] = useState("overview");
  const [showSummary, setShowSummary] = useState(false);
  const [period, setPeriod] = useState(30);
  const [ranges, setRanges] = useState({});
  const [toast, setToast] = useState(null);
  const now = useNow();

  const toastTimer = useRef(null);
  const flash = useCallback((text) => {
    setToast(text);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 2600);
  }, []);

  const loadRange = useCallback((days) => {
    setRanges((r) => ({
      ...r,
      [days]: { ...(r[days] || {}), loading: true, error: null },
    }));
    invoke("getRangeData", { days })
      .then((d) =>
        setRanges((r) => ({
          ...r,
          [days]: d?.denied
            ? { loading: false, error: "You don't have access to this data" }
            : { loading: false, data: d },
        })),
      )
      .catch((e) =>
        setRanges((r) => ({
          ...r,
          [days]: { ...(r[days] || {}), loading: false, error: e.message },
        })),
      );
  }, []);

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: null }));
    setRanges({});
    try {
      const status = await invoke("getStatus");
      if (status?.denied) {
        setState({ loading: false, denied: true });
        return;
      }
      setState({ loading: false, status, at: new Date() });
    } catch (e) {
      setState((s) => ({ ...s, loading: false, error: e.message }));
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

  useEffect(() => {
    if (state.status && !ranges[period]) loadRange(period);
  }, [state.status, period, ranges, loadRange]);

  const rangeState = ranges[period] || { loading: true };
  const rawRange =
    rangeState.data && !rangeState.data.empty ? rangeState.data : null;

  const range = useMemo(() => withNames(rawRange), [rawRange]);

  if (state.denied) {
    return (
      <MessagePage icon="lock" title="You don't have access to Rovo usage">
        <p>
          This page is only for members of two groups. Ask your Atlassian
          organization admin to add you to one of them in{" "}
          <Path steps={["Directory", "Groups"]} />:
        </p>
        <ul className="deny-list">
          <li>
            <code>rovo-usage-viewers</code> to see the dashboard
          </li>
          <li>
            <code>rovo-usage-admins</code> to upload exports and change settings
          </li>
        </ul>
        <p>
          <b>Setting up the app for the first time?</b> Being a Jira admin
          doesn't give access. An organization admin creates both groups in{" "}
          <Path steps={PATHS.groups} /> (names exactly as above), adds
          themselves to <code>rovo-usage-admins</code>, then reloads this page.
        </p>
      </MessagePage>
    );
  }
  if (state.error && !state.status) {
    return (
      <MessagePage
        icon="error"
        title="Couldn't load Rovo usage"
        action={
          <button type="button" className="btn btn--primary" onClick={load}>
            Try again
          </button>
        }
      >
        {state.error}
      </MessagePage>
    );
  }
  if (!state.status) return <LoadingPage />;

  const { role, settings, agentNames, peopleNames, exports } = state.status;
  const setupDone = setupSteps(state.status).every((x) => x.done);
  const isAdmin = !!role?.admin;
  const peopleVisible = range ? range.people !== "hidden" : true;
  const rangeLabel = range
    ? `From uploaded usage exports, ${shortDate(range.from)} – ${shortDate(range.to)}.`
    : "";
  const afterUpload = () => {
    setRanges({});
    load();
  };

  const tabs = [
    { id: "overview", label: "Overview" },
    peopleVisible && {
      id: "people",
      label: "People",
      count: range ? range.rows.length : null,
    },
    {
      id: "agents",
      label: "Agents",
      count: range ? range.agents.filter((a) => a.id).length : null,
    },
    {
      id: "features",
      label: "Features",
      count: range ? range.features.length : null,
    },
    isAdmin && { id: "admin", label: "Admin" },
  ].filter(Boolean);
  const activeTab = tabs.some((t) => t.id === tab) ? tab : "overview";

  const topPerson = range && peopleVisible ? range.rows[0] : null;
  const unnamed =
    range && range.people === "names"
      ? rawRange.rows.filter((r) => !r.name).length
      : 0;
  const topAgent = range ? range.agents.find((a) => a.id) : null;
  const summaryText = range
    ? [
        `Rovo credit usage, last ${range.days} days (${shortDate(range.from)} – ${shortDate(range.to)})`,
        `• Used: ${num.format(range.total)} credits by ${plural(range.peopleCount, "person", "people")}`,
        range.allowance
          ? `• About ${num.format(Math.round((range.total / range.days) * 30))} credits per 30 days against an allowance of ${num.format(range.allowance)}`
          : null,
        topPerson
          ? `• Top person: ${topPerson.name} (${num.format(topPerson.usage)} credits)`
          : null,
        topAgent
          ? `• Top agent: ${topAgent.name} (${num.format(topAgent.credits)} credits)`
          : null,
        `• Source: usage exports uploaded ${range.uploadedAt ? dateTimeOf(range.uploadedAt) : ""}`,
      ]
        .filter(Boolean)
        .join("\n")
    : "";

  return (
    <div className="page">
      <header className="header">
        <div className="header__title">
          <span className="brand">
            <img className="brand__logo" src={enreapLogo} alt="Enreap" />
          </span>
          <span className="brand__divider" aria-hidden="true" />
          <div>
            <h1>Rovo credit usage</h1>
            <p className="subtle">
              {range
                ? `${longDate(range.from)} – ${longDate(range.to)}`
                : "From uploaded usage exports"}
            </p>
          </div>
        </div>
        <div className="header__actions">
          <span className="subtle header__updated">
            Updated {ago(state.at, now)}
          </span>
          <button
            type="button"
            className="btn"
            onClick={() => setShowSummary(true)}
            disabled={!range}
          >
            <Icon name="copy" size={16} />
            Copy summary
          </button>
          <button
            type="button"
            className={`btn ${state.loading ? "is-loading" : ""}`}
            onClick={load}
            disabled={state.loading}
          >
            <Icon name="refresh" size={16} />
            {state.loading ? "Refreshing" : "Refresh"}
          </button>
        </div>
      </header>

      {state.error && (
        <SectionMessage appearance="error" title="Refresh failed">
          {state.error}. Showing the data from the last successful load.
        </SectionMessage>
      )}

      <div className="period-bar">
        <span className="period-bar__label">Showing</span>
        <PeriodSwitch period={period} onChange={setPeriod} />
      </div>

      {rangeState.loading && !rangeState.data && (
        <>
          <span className="sk sk--banner" />
          <div className="card">
            <span className="sk sk--big" />
            <span className="sk sk--meter" />
          </div>
        </>
      )}
      {rangeState.error && (
        <SectionMessage
          appearance="error"
          title={`Couldn't load the last ${period} days`}
          actions={
            <button
              type="button"
              className="btn"
              onClick={() => loadRange(period)}
            >
              Try again
            </button>
          }
        >
          {rangeState.error}
        </SectionMessage>
      )}
      {isAdmin && activeTab !== "admin" && !setupDone && (
        <SetupGuide status={state.status} onOpenAdmin={() => setTab("admin")} />
      )}
      {!isAdmin && !exports && <NoDataYet />}
      {rangeState.data?.empty && exports && activeTab !== "admin" && (
        <RangeEmpty
          days={period}
          isAdmin={isAdmin}
          onOpenAdmin={() => setTab("admin")}
        />
      )}
      {range && (
        <>
          <RangeNotice
            range={range}
            isAdmin={isAdmin}
            onOpenAdmin={() => setTab("admin")}
          />
          <RangeUsageCard range={range} />
          {peopleVisible && <RangeHighlights range={range} onOpen={setTab} />}
        </>
      )}

      <div className="tabs-row">
        <Tabs tabs={tabs} active={activeTab} onChange={setTab} />
      </div>

      {range && (
        <>
          <div
            role="tabpanel"
            id="panel-overview"
            aria-labelledby="tab-overview"
            hidden={activeTab !== "overview"}
          >
            <RangeChart range={range} />
            <WeeklyPattern pattern={weekdayFromDaily(range.daily)} />
          </div>
          {peopleVisible && (
            <div
              role="tabpanel"
              id="panel-people"
              aria-labelledby="tab-people"
              hidden={activeTab !== "people"}
            >
              {isAdmin && unnamed > 0 && (
                <SectionMessage
                  appearance="warning"
                  title={`${plural(unnamed, "person has", "people have")} no name`}
                  actions={
                    <button
                      type="button"
                      className="btn"
                      onClick={() => setTab("admin")}
                    >
                      Upload the users export
                    </button>
                  }
                >
                  Names come from the users export in Admin. Upload it again
                  after each usage export, from the same organization.
                </SectionMessage>
              )}
              <RangePeopleTab key={range.days} range={range} />
            </div>
          )}
          <div
            role="tabpanel"
            id="panel-agents"
            aria-labelledby="tab-agents"
            hidden={activeTab !== "agents"}
          >
            <AgentsTab
              key={range.days}
              agentData={range}
              sourceLabel={rangeLabel}
              isAdmin={isAdmin}
              onOpenAdmin={() => setTab("admin")}
            />
          </div>
          <div
            role="tabpanel"
            id="panel-features"
            aria-labelledby="tab-features"
            hidden={activeTab !== "features"}
          >
            <FeaturesTab
              agentData={range}
              sourceLabel={rangeLabel}
              isAdmin={isAdmin}
              onOpenAdmin={() => setTab("admin")}
            />
          </div>
        </>
      )}

      {isAdmin && (
        <div
          role="tabpanel"
          id="panel-admin"
          aria-labelledby="tab-admin"
          hidden={activeTab !== "admin"}
          className="admin-grid"
        >
          <div className="admin-grid__full">
            <SetupGuide status={state.status} inAdmin />
          </div>
          <UsageUpload cycleDay={settings.cycleDay} onDone={afterUpload} />
          <NamesUpload
            agentNames={agentNames}
            peopleNames={peopleNames}
            onDone={afterUpload}
          />
          <SettingsCard
            key={state.at?.getTime()}
            settings={settings}
            onSaved={() => {
              flash("Settings saved");
              afterUpload();
            }}
            onDeleted={() => {
              flash("All data deleted");
              afterUpload();
            }}
          />
        </div>
      )}

      <Glossary />

      <footer className="foot">
        All numbers and names come from exports uploaded by an admin.
      </footer>

      {showSummary && (
        <SummaryDialog
          text={summaryText}
          onClose={() => setShowSummary(false)}
          onCopied={() => flash("Summary copied")}
        />
      )}
      <Toast text={toast} />
    </div>
  );
}
