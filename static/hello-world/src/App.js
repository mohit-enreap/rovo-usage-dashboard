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
   Rovo usage dashboard — Forge Custom UI front end
   ---------------------------------------------------------------------
   Only the presentation layer lives here. Every resolver call is the
   same as before: getRovoMeter, getHistory, getRole, getAgentData,
   getActors, saveCsvPart, finishCsvUpload, saveAgentNames.

   Page structure (top to bottom):
     1. Header ............ title, cycle dates, refresh
     2. Status banner ..... one plain-language answer: are we OK?
     3. Usage card ........ big number, credit meter, key figures
     4. Highlights ........ average/day, busiest day, top person, top agent
     5. Tabs .............. Overview chart | People | Agents | Admin
     6. "About these numbers" glossary
   ===================================================================== */

const PRICE_PER_CREDIT = 0.01;
const DAY = 86400000;
const PAGE_SIZE = 20;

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

/* =====================================================================
   Helpers
   ===================================================================== */

// Current billing cycle, worked out from the meter's reset date.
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

function longDate(d) {
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

function monthDay(d) {
  return d.toLocaleDateString("en-US", {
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

/*
 * Turns the hourly snapshots into one point per day of the cycle.
 * daily      = credits used that day (difference between snapshots)
 * cumulative = running total at the end of that day
 * Used by both the chart and the "Highlights" row.
 */
function buildPoints(history, resetDate) {
  const cyc = getCycle(resetDate);
  const byDay = new Map(
    history.filter((h) => h.resetDate === resetDate).map((h) => [h.day, h]),
  );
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
  return { cyc, days, points };
}

/*
 * Last cycle, from the same daily history. Last cycle's reset date is
 * this cycle's start date, so its snapshots carry that resetDate.
 * Returns buildPoints() output for last cycle, or null if there's none.
 */
function previousCycle(history, cyc) {
  const startIso = cyc.start.toISOString().slice(0, 10);
  const rec = history.find(
    (h) => String(h.resetDate || "").slice(0, 10) === startIso,
  );
  if (!rec) return null;
  const prev = buildPoints(history, rec.resetDate);
  return prev.points.some((p) => p.cumulative != null) ? prev : null;
}

/*
 * Last cycle's running total at the same point in its cycle
 * (`elapsed` days in), blending between two end-of-day snapshots.
 */
function prevValueAt(prev, elapsed) {
  const i = Math.floor(elapsed);
  const frac = elapsed - i;
  const end = prev.points[i]?.cumulative;
  const begin = i > 0 ? prev.points[i - 1]?.cumulative : 0;
  if (end != null && begin != null) return begin + (end - begin) * frac;
  if (end != null) return end;
  if (begin != null) return begin;
  return null;
}

/*
 * Average credits per weekday, from consecutive full days in the history
 * (today is skipped because it isn't finished). Index 0 = Monday.
 */
function weekdayPattern(history) {
  const todayIso = new Date().toISOString().slice(0, 10);
  const sorted = [...history].sort((a, b) => (a.day < b.day ? -1 : 1));
  const sums = Array(7).fill(0);
  const counts = Array(7).fill(0);
  for (let i = 1; i < sorted.length; i += 1) {
    const a = sorted[i - 1];
    const b = sorted[i];
    if (b.day === todayIso) continue;
    if (Date.parse(b.day) - Date.parse(a.day) !== DAY) continue;
    if (String(a.resetDate) !== String(b.resetDate) || b.used < a.used)
      continue;
    const wd = (new Date(`${b.day}T00:00:00Z`).getUTCDay() + 6) % 7;
    sums[wd] += b.used - a.used;
    counts[wd] += 1;
  }
  const avg = sums.map((v, i) => (counts[i] ? v / counts[i] : null));
  return { avg, counts, daysCounted: counts.reduce((x, y) => x + y, 0) };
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

/* =====================================================================
   1. Status banner — the plain-language answer
   ===================================================================== */

function StatusBanner({
  pct,
  used,
  allowance,
  perDay,
  forecast,
  forecastPct,
  cyc,
  payg,
}) {
  // Date the allowance runs out at the current average pace.
  const remaining = Math.max(0, allowance - used);
  const runOut =
    perDay > 0 ? new Date(Date.now() + (remaining / perDay) * DAY) : null;
  const daysEarly = runOut
    ? Math.max(0, Math.round((cyc.end - runOut) / DAY))
    : 0;
  const paygLine = payg.enabled
    ? "Pay-as-you-go is on, so usage after that is billed at $0.01 per credit."
    : "Pay-as-you-go is off.";

  if (pct >= 100) {
    return (
      <SectionMessage
        appearance="error"
        title="The allowance for this cycle is used up"
      >
        {num.format(used)} of {num.format(allowance)} credits have been used.{" "}
        {paygLine} The allowance resets on {monthDay(cyc.end)}.
      </SectionMessage>
    );
  }
  if (forecastPct >= 100 && runOut) {
    return (
      <SectionMessage
        appearance="warning"
        title={`At this pace, the allowance runs out around ${monthDay(runOut)}`}
      >
        That's {plural(daysEarly, "day", "days")} before the reset on{" "}
        {monthDay(cyc.end)}. The team is using about{" "}
        {num.format(Math.round(perDay))} credits a day; staying under{" "}
        {num.format(Math.round(remaining / Math.max(1, cyc.left)))} a day would
        make it last. {paygLine}
      </SectionMessage>
    );
  }
  if (pct >= 80) {
    return (
      <SectionMessage
        appearance="warning"
        title="Most of the allowance is used"
      >
        {Math.round(pct)}% is gone with {plural(cyc.left, "day", "days")} left.
        The current pace should still fit: about {num.format(forecast)} credits
        ({Math.round(forecastPct)}%) by {monthDay(cyc.end)}.
      </SectionMessage>
    );
  }
  return (
    <SectionMessage appearance="success" title="On track for this cycle">
      At about {num.format(Math.round(perDay))} credits a day, usage should
      reach {num.format(forecast)} ({Math.round(forecastPct)}% of the allowance)
      by the reset on {monthDay(cyc.end)}.
    </SectionMessage>
  );
}

/* =====================================================================
   2. Usage card — big number, credit meter, key figures
   ===================================================================== */

function CreditMeter({ pct, timePct, forecastPct, cyc, used, forecast }) {
  const shownUsed = Math.min(pct, 100);
  const shownProj = Math.min(forecastPct, 100);
  const over = forecastPct > 100;
  const ticks = [];
  for (let i = 0; i <= cyc.total; i += 1) ticks.push(i);

  return (
    <div className={`meter meter--${tone(pct)}`}>
      <div className="meter__body">
        <div
          className="meter__track"
          role="meter"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(pct)}
          aria-label={`${Math.round(pct)}% of allowance used with ${Math.round(
            timePct,
          )}% of the cycle gone`}
        >
          <span
            className={`meter__proj ${over ? "is-over" : ""}`}
            style={{ width: `${shownProj}%` }}
          />
          <span className="meter__fill" style={{ width: `${shownUsed}%` }} />
          <span className="meter__needle" style={{ left: `${timePct}%` }}>
            <span className="meter__needle-label">Today</span>
          </span>
        </div>
        <div className="meter__ticks" aria-hidden="true">
          {ticks.map((i) => (
            <span
              key={i}
              className={i % 7 === 0 ? "is-major" : ""}
              style={{ left: `${(i / cyc.total) * 100}%` }}
            />
          ))}
        </div>
        <div className="meter__ends">
          <span>{monthDay(cyc.start)}</span>
          <span>{monthDay(cyc.end)}</span>
        </div>
      </div>

      {/* Legend doubles as a readout, so colours and numbers are tied */}
      <dl className="meter__legend">
        <div>
          <dt>
            <i className="key key--used" /> Used so far
          </dt>
          <dd>{num.format(used)}</dd>
        </div>
        <div>
          <dt>
            <i className={`key key--proj ${over ? "is-over" : ""}`} /> Expected
            by reset
          </dt>
          <dd className={over ? "t-danger" : undefined}>
            {num.format(forecast)}
          </dd>
        </div>
        <div>
          <dt>
            <i className="key key--needle" /> Cycle progress
          </dt>
          <dd>
            Day {Math.max(1, Math.ceil(cyc.elapsed))} of {cyc.total}
          </dd>
        </div>
      </dl>
    </div>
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

function UsageCard({
  used,
  allowance,
  pct,
  cyc,
  timePct,
  perDay,
  forecast,
  forecastPct,
  overCredits,
  payg,
  compare,
}) {
  const animatedUsed = useCountUp(used);
  const remaining = Math.max(0, allowance - used);
  const t = tone(pct);

  return (
    <section className="usage card">
      <div className="usage__top">
        <div>
          <p className="usage__eyebrow">Credits used this cycle</p>
          <div className="big">
            <span className="big__num">
              {num.format(Math.round(animatedUsed))}
            </span>
            <span className="big__of">of {num.format(allowance)}</span>
          </div>
          {compare && <CompareTag compare={compare} />}
        </div>
        <div className="usage__pct">
          <span
            className={`ring ring--${t}`}
            style={{ "--p": Math.min(pct, 100) }}
          >
            <span className="ring__val">{Math.round(pct)}%</span>
          </span>
          <span className="subtle">of allowance</span>
        </div>
      </div>

      <CreditMeter
        pct={pct}
        timePct={timePct}
        forecastPct={forecastPct}
        cyc={cyc}
        used={used}
        forecast={forecast}
      />

      <div className="figures">
        <Figure
          icon="bars"
          label="Remaining"
          value={num.format(remaining)}
          hint="credits left this cycle"
          tip="Credits still available before the allowance is used up. It refills on the reset date."
        />
        <Figure
          icon="trend"
          label="Expected by reset"
          value={`${Math.round(forecastPct)}%`}
          hint={`${num.format(forecast)} credits at today's pace`}
          toneName={tone(forecastPct)}
          tip="An estimate: the average credits per day so far, multiplied by the days in the cycle. It changes as the pace changes."
        />
        <Figure
          icon="warning"
          label="Estimated extra cost"
          value={usd.format(overCredits * PRICE_PER_CREDIT)}
          hint={
            overCredits
              ? `${num.format(overCredits)} credits over × $0.01`
              : "Nothing expected over the allowance"
          }
          toneName={overCredits ? "danger" : "ok"}
          tip="Credits beyond the allowance cost $0.01 each when pay-as-you-go is on. This is a forecast, not a bill."
        />
        <Figure
          icon="calendar"
          label="Resets in"
          value={plural(cyc.left, "day", "days")}
          hint={`on ${longDate(cyc.end)}`}
          tip="The allowance refills on this date and a new cycle starts."
        />
      </div>

      <footer className="usage__foot">
        <Lozenge appearance={payg.enabled ? "moved" : "default"}>
          Pay-as-you-go {payg.enabled ? "on" : "off"}
        </Lozenge>
        <span>
          {payg.enabled
            ? "Credits beyond the allowance are billed at $0.01 each."
            : "Credits beyond the allowance aren't billed while this is off."}
          {payg.enabled && payg.limit != null
            ? ` Spending cap set by an admin: ${num.format(payg.limit)} credits.`
            : ""}
        </span>
      </footer>
    </section>
  );
}

/* =====================================================================
   3. Highlights — four quick facts, two of them jump to a tab
   ===================================================================== */

function Highlights({
  perDay,
  budgetPerDay,
  points,
  actors,
  agentData,
  onOpen,
}) {
  const busiest = points.reduce(
    (best, p) =>
      p.daily != null && (!best || p.daily > best.daily) ? p : best,
    null,
  );

  const rows = actors?.data && !actors.data.denied ? actors.data.rows : null;
  const topPerson =
    rows && rows.length
      ? rows.reduce((a, b) => (b.usage > a.usage ? b : a))
      : null;
  const orgTotal = actors?.data?.orgTotal || actors?.data?.sumUsers || 0;

  const agents =
    agentData && !agentData.empty && !agentData.denied
      ? agentData.agents.filter((a) => a.id)
      : null;
  const topAgent =
    agents && agents.length
      ? agents.reduce((a, b) => (b.credits > a.credits ? b : a))
      : null;

  const fasterThanBudget = perDay > budgetPerDay * 1.02;

  return (
    <div className="highlights">
      <div className="hl">
        <span className="hl__icon hl__icon--blue">
          <Icon name="trend" size={18} />
        </span>
        <div className="hl__body">
          <span className="hl__label">Average per day</span>
          <span className="hl__value">{num.format(Math.round(perDay))}</span>
          <span className={`hl__hint ${fasterThanBudget ? "t-warning" : ""}`}>
            {fasterThanBudget ? "Above" : "Within"} the{" "}
            {num.format(Math.round(budgetPerDay))}/day that fits the allowance
          </span>
        </div>
      </div>

      <div className="hl">
        <span className="hl__icon hl__icon--teal">
          <Icon name="calendar" size={18} />
        </span>
        <div className="hl__body">
          <span className="hl__label">Busiest day</span>
          <span className="hl__value">
            {busiest ? num.format(busiest.daily) : "—"}
          </span>
          <span className="hl__hint">
            {busiest
              ? `credits on ${dayName(busiest.day)}`
              : "Needs two days of history"}
          </span>
        </div>
      </div>

      <button
        type="button"
        className="hl hl--link"
        onClick={() => onOpen("people")}
        disabled={!topPerson}
      >
        {topPerson ? (
          <Avatar name={topPerson.name} id={topPerson.id} size="lg" />
        ) : (
          <span className="hl__icon hl__icon--purple">
            <Icon name="person" size={18} />
          </span>
        )}
        <div className="hl__body">
          <span className="hl__label">Top person</span>
          <span className="hl__value hl__value--name">
            {topPerson ? topPerson.name : actors?.loading ? "Loading…" : "—"}
          </span>
          <span className="hl__hint">
            {topPerson
              ? `${num.format(topPerson.usage)} credits${
                  orgTotal
                    ? `, ${Math.round((topPerson.usage / orgTotal) * 100)}% of the total`
                    : ""
                }`
              : "No usage yet"}
          </span>
        </div>
        <span className="hl__go" aria-hidden="true">
          <Icon name="chevron" size={16} />
        </span>
      </button>

      <button
        type="button"
        className="hl hl--link"
        onClick={() => onOpen("agents")}
        disabled={!agents}
      >
        <span className="hl__icon hl__icon--orange">
          <Icon name="agent" size={18} />
        </span>
        <div className="hl__body">
          <span className="hl__label">Top agent</span>
          <span className="hl__value hl__value--name">
            {topAgent ? topAgent.name : "—"}
          </span>
          <span className="hl__hint">
            {topAgent
              ? `${num.format(topAgent.credits)} credits in the export`
              : "An admin uploads the usage export to see this"}
          </span>
        </div>
        {agents && (
          <span className="hl__go" aria-hidden="true">
            <Icon name="chevron" size={16} />
          </span>
        )}
      </button>
    </div>
  );
}

/* =====================================================================
   4a. Overview chart — two simple views instead of one dual-axis chart
   ===================================================================== */

function UsageChart({
  points,
  days,
  cyc,
  allowance,
  forecast,
  perDay,
  budgetPerDay,
  prevPoints,
}) {
  const [mode, setMode] = useState("daily");
  const [hover, setHover] = useState(null);

  const todayIso = new Date().toISOString().slice(0, 10);
  const todayIdx = days.indexOf(todayIso);
  const recorded = points.filter((p) => p.cumulative != null);
  const firstRecorded = recorded[0]?.day;
  const lastIdx = (() => {
    for (let i = points.length - 1; i >= 0; i -= 1)
      if (points[i].cumulative != null) return i;
    return -1;
  })();

  // ---- geometry ----
  const W = 960;
  const H = 300;
  const L = 56;
  const R = 20;
  const T = 20;
  const B = 34;
  const iw = W - L - R;
  const ih = H - T - B;
  const bw = iw / days.length;
  const xMid = (i) => L + i * bw + bw / 2;
  const xEdge = (i) => L + i * bw;

  const maxDaily = Math.max(0, ...points.map((p) => p.daily || 0));
  const yMaxDaily = niceMax(Math.max(maxDaily, budgetPerDay, perDay) * 1.05);
  const yMaxTotal = niceMax(
    Math.max(
      allowance || 0,
      forecast || 0,
      ...points.map((p) => p.cumulative || 0),
      ...(prevPoints || []).map((p) => p.cumulative || 0),
    ),
  );
  const yMax = mode === "daily" ? yMaxDaily : yMaxTotal;
  const y = (v) => T + ih - (Math.min(v, yMax) / yMax) * ih;

  // ---- running-total path + area (breaks over gaps) ----
  let path = "";
  let area = "";
  let open = false;
  let segStartX = null;
  let lastX = null;
  points.forEach((p, i) => {
    if (p.cumulative == null) {
      if (open) area += `L${lastX},${T + ih} L${segStartX},${T + ih} Z `;
      open = false;
      return;
    }
    const x = xMid(i);
    const yy = y(p.cumulative);
    path += `${open ? "L" : "M"}${x},${yy} `;
    area += `${open ? "L" : "M"}${x},${yy} `;
    if (!open) segStartX = x;
    lastX = x;
    open = true;
  });
  if (open) area += `L${lastX},${T + ih} L${segStartX},${T + ih} Z`;

  // Last cycle's running total, drawn day-for-day under this cycle.
  let prevPath = "";
  if (prevPoints) {
    let on = false;
    days.forEach((d, i) => {
      const v = prevPoints[i]?.cumulative;
      if (v == null) {
        on = false;
        return;
      }
      prevPath += `${on ? "L" : "M"}${xMid(i)},${y(v)} `;
      on = true;
    });
  }

  const hp = hover != null ? points[hover] : null;
  const tipLeft = hover != null ? (xMid(hover) / W) * 100 : 0;
  const ticks = [0, 0.25, 0.5, 0.75, 1];

  const caption =
    mode === "daily"
      ? `Each bar is one day. Bars in orange went above ${num.format(
          Math.round(budgetPerDay),
        )} credits, the daily amount that makes the allowance last the whole cycle.`
      : "The green line is the total used so far and the dashed line shows where today's pace leads. The pale line is an even pace that uses exactly the allowance; the grey line is last cycle.";

  return (
    <Card
      title="Usage over time"
      description={caption}
      actions={
        <div className="segmented" role="radiogroup" aria-label="Chart view">
          {[
            ["daily", "Per day"],
            ["total", "Running total"],
          ].map(([k, label]) => (
            <button
              key={k}
              type="button"
              role="radio"
              aria-checked={mode === k}
              className={mode === k ? "is-selected" : ""}
              onClick={() => {
                setMode(k);
                setHover(null);
              }}
            >
              {label}
            </button>
          ))}
        </div>
      }
    >
      {recorded.length < 3 && (
        <SectionMessage appearance="information">
          History started {firstRecorded ? shortDate(firstRecorded) : "today"}.
          Atlassian doesn't provide past daily data, so the chart fills in one
          day at a time from now on.
        </SectionMessage>
      )}

      <div className="chart" onMouseLeave={() => setHover(null)}>
        <svg
          viewBox={`0 0 ${W} ${H}`}
          role="img"
          aria-label={
            mode === "daily"
              ? "Credits used per day this cycle"
              : "Running total of credits this cycle against the allowance"
          }
        >
          <defs>
            <linearGradient id="areaFill" x1="0" x2="0" y1="0" y2="1">
              <stop offset="0%" className="area-a" />
              <stop offset="100%" className="area-b" />
            </linearGradient>
            <clipPath id="plotClip">
              <rect x={L} y={T - 2} width={iw} height={ih + 2} />
            </clipPath>
          </defs>

          {/* gridlines + y labels */}
          {ticks.map((t) => (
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

          {/* future days are lightly shaded */}
          {todayIdx >= 0 && todayIdx < days.length - 1 && (
            <rect
              className="c-future"
              x={xEdge(todayIdx + 1)}
              y={T}
              width={L + iw - xEdge(todayIdx + 1)}
              height={ih}
            />
          )}

          {mode === "daily" && (
            <g>
              {points.map((p, i) =>
                p.daily != null ? (
                  <rect
                    key={p.day}
                    className={`c-bar ${p.daily > budgetPerDay ? "is-over" : ""} ${
                      hover === i ? "is-hover" : ""
                    }`}
                    x={L + i * bw + bw * 0.18}
                    width={bw * 0.64}
                    y={y(p.daily)}
                    height={Math.max(1, T + ih - y(p.daily))}
                    rx={Math.min(3, bw * 0.15)}
                  />
                ) : null,
              )}
              <line
                className="c-budget"
                x1={L}
                x2={L + iw}
                y1={y(budgetPerDay)}
                y2={y(budgetPerDay)}
              />
              <text
                className="c-label c-label--budget"
                x={L + iw - 6}
                y={y(budgetPerDay) - 7}
                textAnchor="end"
              >
                Fits the allowance: {compact.format(budgetPerDay)}/day
              </text>
            </g>
          )}

          {mode === "total" && (
            <g clipPath="url(#plotClip)">
              {/* even pace: 0 at start -> allowance at reset */}
              <line
                className="c-even"
                x1={L}
                y1={y(0)}
                x2={L + iw}
                y2={y(allowance)}
              />
              <line
                className="c-cap"
                x1={L}
                x2={L + iw}
                y1={y(allowance)}
                y2={y(allowance)}
              />
              <text
                className="c-label c-label--cap"
                x={L + 8}
                y={y(allowance) - 7}
              >
                Allowance {compact.format(allowance)}
              </text>
              {prevPath && <path className="c-prev" d={prevPath} />}
              {area && (
                <path className="c-area" d={area} fill="url(#areaFill)" />
              )}
              {lastIdx >= 0 && lastIdx < days.length - 1 && (
                <line
                  className={`c-proj ${forecast > allowance ? "is-over" : ""}`}
                  x1={xMid(lastIdx)}
                  y1={y(points[lastIdx].cumulative)}
                  x2={L + iw}
                  y2={y(forecast)}
                />
              )}
              {path && <path className="c-line" d={path} />}
              {lastIdx >= 0 && (
                <circle
                  className="c-dot"
                  cx={xMid(lastIdx)}
                  cy={y(points[lastIdx].cumulative)}
                  r="4.5"
                />
              )}
            </g>
          )}

          {todayIdx >= 0 && (
            <g>
              <line
                className="c-today"
                x1={xMid(todayIdx)}
                x2={xMid(todayIdx)}
                y1={T}
                y2={T + ih}
              />
              <text
                className="c-today-label"
                x={xMid(todayIdx)}
                y={T - 6}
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
                className="c-axis"
                x={xMid(i)}
                y={H - 10}
                textAnchor="middle"
              >
                {shortDate(d)}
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
          {hover != null && mode === "total" && hp?.cumulative != null && (
            <circle
              className="c-dot"
              cx={xMid(hover)}
              cy={y(hp.cumulative)}
              r="5.5"
            />
          )}

          {days.map((d, i) => (
            <rect
              key={`h${d}`}
              x={xEdge(i)}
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
            {hp.cumulative == null ? (
              <span className="tip__muted">
                {hp.day > todayIso
                  ? "Hasn't happened yet"
                  : "No snapshot for this day"}
              </span>
            ) : (
              <>
                <span>
                  Used that day
                  <b>{hp.daily != null ? num.format(hp.daily) : "—"}</b>
                </span>
                <span>
                  Total so far
                  <b>{num.format(hp.cumulative)}</b>
                </span>
                {prevPoints && prevPoints[hover]?.cumulative != null && (
                  <span>
                    Last cycle, same day
                    <b>{num.format(prevPoints[hover].cumulative)}</b>
                  </span>
                )}
                {allowance > 0 && (
                  <span className="tip__muted">
                    {Math.round((hp.cumulative / allowance) * 100)}% of the
                    allowance
                  </span>
                )}
              </>
            )}
          </div>
        )}
      </div>

      <div className="chart-legend">
        {mode === "daily" ? (
          <>
            <span>
              <i className="sw sw--bar" /> Within daily budget
            </span>
            <span>
              <i className="sw sw--bar-over" /> Above daily budget
            </span>
            <span>
              <i className="sw sw--budget" /> Daily budget
            </span>
          </>
        ) : (
          <>
            <span>
              <i className="sw sw--line" /> Used so far
            </span>
            <span>
              <i className="sw sw--proj" /> Today's pace
            </span>
            <span>
              <i className="sw sw--even" /> Even pace
            </span>
            {prevPath && (
              <span>
                <i className="sw sw--prev" /> Last cycle
              </span>
            )}
            <span>
              <i className="sw sw--cap" /> Allowance
            </span>
          </>
        )}
        <span className="chart-legend__note">
          Days in UTC. Today's figure grows during the day.
        </span>
      </div>
    </Card>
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

function PeopleTab({ actors, agentData, onRetry }) {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(null);
  const [page, setPage] = useState(0);
  const now = useNow();

  const d = actors.data;
  const total = d ? d.orgTotal || d.sumUsers || 1 : 1;

  const enriched = useMemo(
    () =>
      d && d.rows
        ? d.rows.map((r) => ({
            ...r,
            share: (r.usage / total) * 100,
            limitSort: r.limit ?? -1,
            stateSort: r.state === "LIMIT_REACHED" ? 1 : 0,
          }))
        : [],
    [d, total],
  );
  const [sorted, sort, onSort] = useSort(enriched, "usage");

  // Back to page 1 whenever the search or sort changes.
  useEffect(() => setPage(0), [q, sort]);

  if (actors.loading && !d)
    return (
      <Card title="People">
        <div className="rows-skeleton">
          {[0, 1, 2, 3, 4].map((i) => (
            <span key={i} />
          ))}
        </div>
      </Card>
    );
  if (actors.error && !d) {
    return (
      <Card title="People">
        <SectionMessage
          appearance="error"
          title="Couldn't load people"
          actions={
            <button type="button" className="btn" onClick={onRetry}>
              Try again
            </button>
          }
        >
          {actors.error}
        </SectionMessage>
      </Card>
    );
  }
  if (!d || d.denied) return null;

  const term = q.trim().toLowerCase();
  const rows = sorted.filter(
    (r) =>
      !term ||
      r.name.toLowerCase().includes(term) ||
      (r.email || "").toLowerCase().includes(term),
  );
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const pageRows = rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  const limited = d.rows.filter((r) => r.state === "LIMIT_REACHED").length;
  const isLastPage = page >= pages - 1;

  return (
    <Card
      title="People"
      description={`${plural(d.rows.length, "person has", "people have")} used credits this cycle and ${num.format(
        d.zeroUsers,
      )} haven't. Updated ${ago(d.at, now)}. Select a name to see which agents they used.`}
      actions={
        <label className="search">
          <Icon name="search" size={16} />
          <input
            type="search"
            placeholder="Search by name or email"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            aria-label="Search people by name or email"
          />
        </label>
      }
    >
      {limited > 0 && (
        <SectionMessage appearance="warning">
          {plural(limited, "person has", "people have")} hit their personal
          credit limit. They can't use Rovo until the limit is raised or the
          cycle resets.
        </SectionMessage>
      )}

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
              <th className="trend-th">Last 14 days</th>
              <SortTh
                label="Personal limit"
                k="limitSort"
                sort={sort}
                onSort={onSort}
                numeric
              />
              <SortTh
                label="Status"
                k="stateSort"
                sort={sort}
                onSort={onSort}
              />
            </tr>
          </thead>
          <tbody>
            {pageRows.map((r) => {
              const deactivated =
                r.status === "inactive" || r.status === "closed";
              const isOpen = open === r.id;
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
                          {r.email && (
                            <span className="who__sub">{r.email}</span>
                          )}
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
                      <Sparkline values={r.trend} />
                    </td>
                    <td className="num subtle-cell">
                      {r.limit != null ? num.format(r.limit) : "No limit"}
                    </td>
                    <td>
                      {r.state === "LIMIT_REACHED" ? (
                        <Lozenge appearance="removed">Limit reached</Lozenge>
                      ) : (
                        <Lozenge appearance="success">OK</Lozenge>
                      )}
                    </td>
                  </tr>
                  {isOpen && (
                    <tr className="drill">
                      <td colSpan="6">
                        <PersonAgents
                          list={agentData?.userAgents?.[r.id]}
                          agentData={agentData}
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
                  No one matches “{q}”. Try part of a name or an email.
                </td>
              </tr>
            )}
            {d.other > 0 && !term && isLastPage && (
              <tr className="row--other">
                <td>
                  <span className="who who--static">
                    <span className="chev" />
                    <span
                      className="avatar avatar--md avatar--ghost"
                      aria-hidden="true"
                    >
                      ?
                    </span>
                    <span className="who__text">
                      <span className="who__name">Not in the directory</span>
                      <span className="who__sub">
                        Service accounts and external users
                      </span>
                    </span>
                  </span>
                </td>
                <td className="num">{num.format(d.other)}</td>
                <td className="num">{((d.other / total) * 100).toFixed(1)}%</td>
                <td />
                <td className="num subtle-cell">—</td>
                <td />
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

function UsageUpload({ resetDate, liveUsed, onDone }) {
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
      description="Adds credits per agent and per person. The file is read in your browser; only totals are saved."
    >
      <ol className="steps">
        <li>
          <span>
            In <b>Atlassian Administration</b>, go to <b>Usage</b> →{" "}
            <b>Meters</b>.
          </span>
        </li>
        <li>
          <span>
            Open <b>Rovo credits</b> and select <b>Export data</b>.
          </span>
        </li>
        <li>
          <span>Drop the downloaded CSV below.</span>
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
          <p className="subtle small">
            This cycle: {num.format(st.currentTotal)} in the CSV vs{" "}
            {num.format(liveUsed)} live. A gap is normal when the export is
            older than now.
          </p>
        </div>
      )}
    </Card>
  );
}

const AGENT_ID_RE = /^[0-9a-f-]{36}$/;
const AGENT_DOMAIN = "@connect.atlassian.com";

function AgentNamesUpload({ namesAt, namesCount, onDone }) {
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
    <Card
      title="Agent names"
      description="Atlassian's APIs don't return agent names. Upload the user export and only the agent rows are kept; people's rows never leave your browser."
    >
      <div className="status-line">
        {namesAt ? (
          <Lozenge appearance="success">
            {num.format(namesCount)} names saved
          </Lozenge>
        ) : (
          <Lozenge>Not uploaded</Lozenge>
        )}
        <span className="subtle">
          {namesAt
            ? `Last upload ${dateTimeOf(namesAt)}. Upload again after creating new agents.`
            : "Agents show as IDs until this is uploaded."}
        </span>
      </div>
      <DropZone
        busy={busy}
        label="Drop the user export CSV here"
        hint="Needs User name and email columns"
        onFile={onFile}
      />
      {st.phase === "reading" && (
        <SectionMessage appearance="information">
          Reading {st.name}…
        </SectionMessage>
      )}
      {st.phase === "saving" && (
        <SectionMessage appearance="information">
          Saving agent names…
        </SectionMessage>
      )}
      {st.phase === "error" && (
        <SectionMessage appearance="error" title="Upload failed">
          {st.msg}
        </SectionMessage>
      )}
      {st.phase === "done" && (
        <SectionMessage appearance="success" title="Agent names saved">
          {plural(st.count, "agent name was", "agent names were")} saved.
        </SectionMessage>
      )}
    </Card>
  );
}

/* =====================================================================
   Comparison with last cycle (tag under the big number)
   ===================================================================== */

function CompareTag({ compare }) {
  const { diffPct, prevValue, prevFinal, day } = compare;
  const same = Math.abs(diffPct) < 3;
  const more = diffPct > 0;
  const text = same
    ? "About the same as this point last cycle"
    : `${Math.abs(Math.round(diffPct))}% ${more ? "more" : "less"} than this point last cycle`;
  return (
    <div className="compare">
      <Lozenge appearance={same ? "default" : more ? "moved" : "success"}>
        {same ? "≈" : more ? "▲" : "▼"} {text}
      </Lozenge>
      <InfoTip label="About the comparison with last cycle">
        By day {day} of last cycle, {num.format(Math.round(prevValue))} credits
        were used.
        {prevFinal != null
          ? ` Last cycle ended at ${num.format(prevFinal)}.`
          : ""}
      </InfoTip>
    </div>
  );
}

/* =====================================================================
   "What if" planner
   ===================================================================== */

const WHATIF_PRESETS = [-25, -10, 0, 10, 25];

function WhatIfPlanner({ used, allowance, cyc, perDay, payg }) {
  const [change, setChange] = useState(0);
  const remainingDays = Math.max(0, cyc.total - cyc.elapsed);
  const newPerDay = Math.max(0, perDay * (1 + change / 100));
  const projected = Math.round(used + newPerDay * remainingDays);
  const projPct = allowance ? (projected / allowance) * 100 : 0;
  const over = Math.max(0, projected - allowance);
  const spare = Math.max(0, allowance - projected);
  const runOut =
    newPerDay > 0 && used < allowance && projected > allowance
      ? new Date(Date.now() + ((allowance - used) / newPerDay) * DAY)
      : null;
  const fitPerDay =
    remainingDays > 0 ? Math.max(0, (allowance - used) / remainingDays) : 0;
  const fitChange = perDay > 0 ? Math.round((fitPerDay / perDay - 1) * 100) : 0;
  const todayProjected = Math.round(used + perDay * remainingDays);
  const scaleMax = Math.max(allowance, projected, todayProjected) || 1;
  const fits = projected <= allowance;
  const sign = change > 0 ? "+" : change < 0 ? "−" : "";

  return (
    <Card
      className="whatif"
      title="Plan ahead"
      description="Try a different daily pace for the rest of the cycle and see where usage lands."
    >
      <div className="whatif__control">
        <label htmlFor="whatif-range" className="whatif__label">
          Change in daily usage
          <span className="whatif__value">
            {change === 0 ? "Today's pace" : `${sign}${Math.abs(change)}%`}
          </span>
        </label>
        <input
          id="whatif-range"
          type="range"
          min={-90}
          max={100}
          step={1}
          value={change}
          onChange={(e) => setChange(Number(e.target.value))}
          style={{ "--fill": `${((change + 90) / 190) * 100}%` }}
          aria-valuetext={
            change === 0 ? "Today's pace" : `${sign}${Math.abs(change)} percent`
          }
        />
        <div className="chips" role="group" aria-label="Quick choices">
          {WHATIF_PRESETS.map((v) => (
            <button
              key={v}
              type="button"
              className={`chip ${change === v ? "is-on" : ""}`}
              aria-pressed={change === v}
              onClick={() => setChange(v)}
            >
              {v === 0 ? "Today's pace" : `${v > 0 ? "+" : "−"}${Math.abs(v)}%`}
            </button>
          ))}
          {fitChange < 0 && fitChange >= -90 && (
            <button
              type="button"
              className={`chip chip--fit ${change === fitChange ? "is-on" : ""}`}
              aria-pressed={change === fitChange}
              onClick={() => setChange(fitChange)}
            >
              Just fit the allowance ({fitChange}%)
            </button>
          )}
        </div>
      </div>

      <div className="whatif__bars" aria-hidden="true">
        {[
          ["Today's pace", todayProjected, "is-base"],
          ["With this change", projected, "is-new"],
        ].map(([label, v, cls]) => (
          <div className="wbar" key={label}>
            <span className="wbar__label">{label}</span>
            <span className="wbar__track">
              <span
                className={`wbar__fill ${cls} ${v > allowance ? "is-over" : ""}`}
                style={{ width: `${(v / scaleMax) * 100}%` }}
              />
              <span
                className="wbar__cap"
                style={{ left: `${(allowance / scaleMax) * 100}%` }}
              />
            </span>
            <span className="wbar__val">{compact.format(v)}</span>
          </div>
        ))}
        <span className="wbar__caption">
          The line marks the allowance of {num.format(allowance)}.
        </span>
      </div>

      <div className={`whatif__result ${fits ? "is-fit" : "is-over"}`}>
        <div>
          <span className="whatif__result-label">Expected by reset</span>
          <span className="whatif__result-big">{num.format(projected)}</span>
          <span className="whatif__result-sub">
            {Math.round(projPct)}% of the allowance at{" "}
            {num.format(Math.round(newPerDay))} a day
          </span>
        </div>
        <p>
          {fits
            ? `Fits, with about ${num.format(spare)} credits to spare at the reset on ${monthDay(cyc.end)}.`
            : `Runs out around ${runOut ? monthDay(runOut) : "now"} and goes ${num.format(over)} over, about ${usd.format(over * PRICE_PER_CREDIT)}${payg.enabled ? "" : " if pay-as-you-go were on"}.`}
        </p>
      </div>
      <p className="subtle small">
        To use exactly the allowance, keep the rest of the cycle at or below{" "}
        {num.format(Math.round(fitPerDay))} credits a day.
      </p>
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
   People close to their personal limit
   ===================================================================== */

function NearLimit({ rows }) {
  const withLimit = rows.filter((r) => r.limit != null && r.limit > 0);
  const near = withLimit
    .map((r) => ({ ...r, ratio: r.usage / r.limit }))
    .filter((r) => r.ratio >= 0.8)
    .sort((a, b) => b.ratio - a.ratio);
  const shown = near.slice(0, 8);

  return (
    <Card
      className="nearlimit"
      title="Close to their limit"
      description="People at 80% or more of their personal credit limit. Rovo stops for them at 100% until the limit is raised or the cycle resets."
    >
      {!withLimit.length ? (
        <SectionMessage appearance="information">
          No one has a personal credit limit, so no one can be blocked by one.
        </SectionMessage>
      ) : !near.length ? (
        <SectionMessage
          appearance="success"
          title="Everyone is well within their limit"
        >
          All {plural(withLimit.length, "person", "people")} with a limit are
          below 80% of it.
        </SectionMessage>
      ) : (
        <ul className="nl">
          {shown.map((r) => {
            const pct = Math.round(r.ratio * 100);
            const reached = r.state === "LIMIT_REACHED" || pct >= 100;
            return (
              <li key={r.id} className={reached ? "is-reached" : ""}>
                <span className="nl__who">
                  <Avatar name={r.name} id={r.id} />
                  <span className="who__text">
                    <span className="who__name">{r.name}</span>
                    <span className="who__sub">
                      {num.format(r.usage)} of {num.format(r.limit)} credits
                    </span>
                  </span>
                </span>
                <span className="nl__bar" aria-hidden="true">
                  <span style={{ width: `${Math.min(100, pct)}%` }} />
                </span>
                {reached ? (
                  <Lozenge appearance="removed">Limit reached</Lozenge>
                ) : (
                  <Lozenge appearance="moved">{pct}%</Lozenge>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {near.length > shown.length && (
        <p className="subtle small">
          And {plural(near.length - shown.length, "more person", "more people")}
          . Sort the table below by personal limit to see everyone.
        </p>
      )}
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
   Usage alerts (Admin)
   ===================================================================== */

function Switch({ checked, onChange, label, id }) {
  return (
    <button
      type="button"
      role="switch"
      id={id}
      aria-checked={checked}
      aria-label={label}
      className={`toggle ${checked ? "is-on" : ""}`}
      onClick={() => onChange(!checked)}
    >
      <span />
    </button>
  );
}

function AlertsCard() {
  const [st, setSt] = useState({ loading: true });
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(null);
  const [msg, setMsg] = useState(null);

  const load = useCallback(() => {
    invoke("getAlertSettings")
      .then((d) => {
        if (d?.denied) return setSt({ denied: true });
        // Form first: React 16 renders after each update inside a promise,
        // so the form must exist before the settings are marked as loaded.
        setForm(d.config);
        setSt({ data: d });
        return null;
      })
      .catch((e) => setSt({ error: e.message }));
  }, []);
  useEffect(load, [load]);

  if (st.denied) return null;
  if (st.loading || (st.data && !form))
    return (
      <Card className="alerts" title="Usage alerts">
        <div className="rows-skeleton">
          <span />
          <span />
        </div>
      </Card>
    );
  if (st.error)
    return (
      <Card className="alerts" title="Usage alerts">
        <SectionMessage appearance="error" title="Couldn't load alert settings">
          {st.error}. If you've just updated the app, deploy the backend changes
          and upgrade the installation.
        </SectionMessage>
      </Card>
    );

  const { state, groups, thresholdOptions } = st.data;
  const set = (patch) => setForm((f) => ({ ...f, ...patch }));
  const setRecipient = (k, v) =>
    setForm((f) => ({ ...f, recipients: { ...f.recipients, [k]: v } }));
  const toggleThreshold = (t) =>
    set({
      thresholds: form.thresholds.includes(t)
        ? form.thresholds.filter((x) => x !== t)
        : [...form.thresholds, t].sort((a, b) => a - b),
    });

  const save = async () => {
    setBusy("save");
    setMsg(null);
    try {
      const r = await invoke("saveAlertSettings", form);
      if (r?.denied) throw new Error("You are not in the admin group");
      setForm(r.config);
      setMsg({
        appearance: "success",
        title: "Alert settings saved",
        text: r.config.enabled
          ? "Alerts are on. The app checks usage every hour."
          : "Alerts are off. Nothing will be sent until you turn them on.",
      });
      load();
    } catch (e) {
      setMsg({ appearance: "error", title: "Couldn't save", text: e.message });
    }
    setBusy(null);
  };

  const test = async () => {
    setBusy("test");
    setMsg(null);
    try {
      const r = await invoke("sendTestAlert", form);
      setMsg(
        r?.ok
          ? {
              appearance: "success",
              title: "Test email sent",
              text: `Jira is sending it about ${form.issueKey}. It can take a few minutes to arrive.`,
            }
          : {
              appearance: "error",
              title: "Test email failed",
              text: r?.error || "Unknown error",
            },
      );
      load();
    } catch (e) {
      setMsg({
        appearance: "error",
        title: "Test email failed",
        text: e.message,
      });
    }
    setBusy(null);
  };

  const sentNow = Object.keys(state.sent || {});
  const issueLabel = form.issueKey || "the issue";

  return (
    <Card
      className="alerts"
      title="Usage alerts"
      description="Email people when usage crosses a level you choose. Jira sends the emails as notifications about one issue, so anyone can opt in by watching that issue."
      actions={
        <span className="alerts__state">
          <Switch
            id="alerts-enabled"
            checked={form.enabled}
            onChange={(v) => set({ enabled: v })}
            label="Send alert emails"
          />
          <label htmlFor="alerts-enabled">
            {form.enabled ? "Alerts on" : "Alerts off"}
          </label>
        </span>
      }
    >
      <div className="alerts__grid">
        <div className="alerts__form">
          <div className="field">
            <label htmlFor="alerts-issue" className="field__label">
              Jira issue the emails are about
            </label>
            <input
              id="alerts-issue"
              className="input"
              placeholder="For example OPS-12"
              value={form.issueKey}
              onChange={(e) => set({ issueKey: e.target.value.toUpperCase() })}
              maxLength={60}
            />
            <span className="field__help">
              Create an issue such as “Rovo usage alerts” in any project the app
              can see, then enter its key.
            </span>
          </div>

          <fieldset className="field">
            <legend className="field__label">
              Send an alert when usage reaches
            </legend>
            <div className="chips">
              {thresholdOptions.map((t) => (
                <button
                  key={t}
                  type="button"
                  className={`chip ${form.thresholds.includes(t) ? "is-on" : ""}`}
                  aria-pressed={form.thresholds.includes(t)}
                  onClick={() => toggleThreshold(t)}
                >
                  {form.thresholds.includes(t) && (
                    <Icon name="tick" size={14} />
                  )}
                  {t}%
                </button>
              ))}
            </div>
            <label className="check">
              <input
                type="checkbox"
                checked={form.forecast}
                onChange={(e) => set({ forecast: e.target.checked })}
              />
              <span>
                Also warn early when the pace means the allowance will run out
                before the reset
              </span>
            </label>
          </fieldset>

          <fieldset className="field">
            <legend className="field__label">Who gets the emails</legend>
            <label className="check">
              <input
                type="checkbox"
                checked={form.recipients.admins}
                onChange={(e) => setRecipient("admins", e.target.checked)}
              />
              <span>
                Members of <b>{groups.admins}</b>
              </span>
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={form.recipients.viewers}
                onChange={(e) => setRecipient("viewers", e.target.checked)}
              />
              <span>
                Members of <b>{groups.viewers}</b>
              </span>
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={form.recipients.watchers}
                onChange={(e) => setRecipient("watchers", e.target.checked)}
              />
              <span>
                People watching <b>{issueLabel}</b>
              </span>
            </label>
          </fieldset>

          <div className="alerts__actions">
            <button
              type="button"
              className="btn btn--primary"
              onClick={save}
              disabled={!!busy}
            >
              {busy === "save" ? "Saving…" : "Save settings"}
            </button>
            <button
              type="button"
              className="btn"
              onClick={test}
              disabled={!!busy || !form.issueKey}
            >
              <Icon name="bell" size={16} />
              {busy === "test" ? "Sending…" : "Send test email"}
            </button>
          </div>
          {msg && (
            <SectionMessage appearance={msg.appearance} title={msg.title}>
              {msg.text}
            </SectionMessage>
          )}
        </div>

        <div className="alerts__side">
          <h3>This cycle</h3>
          {sentNow.length ? (
            <div className="chips chips--static">
              {sentNow.map((k) => (
                <Lozenge key={k} appearance="success">
                  {k === "forecast" ? "Early warning sent" : `${k}% sent`}
                </Lozenge>
              ))}
            </div>
          ) : (
            <p className="subtle">No alerts sent yet this cycle.</p>
          )}
          <h3>Recent emails</h3>
          {state.log?.length ? (
            <ul className="alog">
              {state.log.slice(0, 6).map((l) => (
                <li key={`${l.at}-${l.subject}`}>
                  <span
                    className={`alog__dot ${l.ok ? "is-ok" : "is-bad"}`}
                    aria-hidden="true"
                  />
                  <span className="alog__text">
                    <span className="alog__subject">{l.subject}</span>
                    <span className="alog__meta">
                      {dateTimeOf(l.at)}
                      {l.ok ? "" : `. ${l.error}`}
                    </span>
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="subtle">Nothing sent yet. Try “Send test email”.</p>
          )}
        </div>
      </div>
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
          Paste this into Slack, Teams or an email. The numbers are as of now.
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
   Period switch: this cycle (live) or the last 60 / 90 days (exports)
   ===================================================================== */

const PERIODS = [
  { id: "cycle", label: "This cycle" },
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
      These numbers come from the usage exports uploaded in Admin, because the
      live Meters API only covers the current cycle. Switch to “This cycle” for
      live numbers. The exports cover {shortDate(coverage.from)} –{" "}
      {shortDate(coverage.to)}.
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
    (r) =>
      !term ||
      r.name.toLowerCase().includes(term) ||
      (r.email || "").toLowerCase().includes(term),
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
            placeholder="Search by name or email"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            aria-label="Search people by name or email"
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
                          {r.email && (
                            <span className="who__sub">{r.email}</span>
                          )}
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
                  No one matches “{q}”. Try part of a name or an email.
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

function RangeUsageCard({ range, allowance }) {
  const { days, from, to, total, daily, rows, cycles = [] } = range;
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
      </div>

      <div className="cycles">
        <h3 className="cycles__title">
          By billing cycle
          <InfoTip label="About the billing cycle bars">
            Each bar is one billing cycle, measured against the current
            allowance of {num.format(allowance)} credits. Only the days inside
            the chosen period are counted.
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
                  <span
                    className="cycles__cap"
                    style={{ left: `${(allowance / scale) * 100}%` }}
                  />
                </span>
                <span className="cycles__val">
                  {num.format(c.credits)}
                  <small>{Math.round(pct)}% of allowance</small>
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
          hint={`${Math.round(monthlyPct)}% of the ${compact.format(allowance)} allowance`}
          toneName={tone(monthlyPct)}
          tip="The average per day multiplied by 30, compared with the current allowance per cycle."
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
          value={num.format(rows.length)}
          hint={`used credits in these ${days} days`}
        />
      </div>

      <footer className="usage__foot">
        <Lozenge>From exports</Lozenge>
        <span>
          Built from the usage exports uploaded in Admin. Live numbers for the
          current cycle are under “This cycle”.
        </span>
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
            The credits included in your plan for one cycle. It refills on the
            reset date.
          </dd>
        </div>
        <div>
          <dt>Cycle</dt>
          <dd>The month-long billing period between two reset dates.</dd>
        </div>
        <div>
          <dt>Expected by reset</dt>
          <dd>
            The average credits per day so far, multiplied by the days in the
            cycle. It's an estimate and moves as the pace changes.
          </dd>
        </div>
        <div>
          <dt>Last 60 / 90 days</dt>
          <dd>
            Built from the usage exports uploaded in Admin, because the live
            Meters API only covers the current cycle. Days the exports don't
            reach are shown as “No export data”.
          </dd>
        </div>
        <div>
          <dt>Compared with last cycle</dt>
          <dd>
            This cycle's total so far against last cycle's total on the same day
            of its cycle. It appears once the app has a cycle of history.
          </dd>
        </div>
        <div>
          <dt>Usage alerts</dt>
          <dd>
            Emails Jira sends when usage passes the levels an admin chose in the
            Admin tab. Watch the alerts issue to receive them.
          </dd>
        </div>
        <div>
          <dt>Pay-as-you-go</dt>
          <dd>
            When on, credits beyond the allowance are billed at $0.01 each.
          </dd>
        </div>
        <div>
          <dt>Where the data comes from</dt>
          <dd>
            Totals come live from the Atlassian Meters API, with a snapshot
            taken every hour for the chart. Agent details come from CSV exports
            uploaded by an admin, so they can lag behind.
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
   Setup — connect this site's own Atlassian organization
   ---------------------------------------------------------------------
   Each site that installs the app enters ITS OWN organization ID and
   organization API key here. The backend tests them with one read-only
   call before saving, stores the key encrypted for this installation
   only, and never sends it back to the browser.
   ===================================================================== */

// One row of the group checklist: found / missing / couldn't check.
function GroupRow({ g }) {
  const state =
    g.exists === true ? "found" : g.exists === false ? "missing" : "unknown";
  return (
    <li className={`setup-group setup-group--${state}`}>
      <span className="setup-group__icon" aria-hidden="true">
        <Icon
          name={
            state === "found" ? "check" : state === "missing" ? "error" : "info"
          }
          size={18}
        />
      </span>
      <span className="setup-group__text">
        <b className="mono-name">{g.name}</b>
        <span className="subtle">
          {state === "found"
            ? "Found. Add or remove people in Atlassian Administration → Directory → Groups"
            : state === "missing"
              ? "Missing: create it in Atlassian Administration → Directory → Groups"
              : "Couldn't check this group"}
        </span>
      </span>
    </li>
  );
}

function GroupChecklist({ groups, onRecheck, busy }) {
  return (
    <div className="setup-block">
      <h3>Access groups</h3>
      <p className="subtle">
        <b>rovo-usage-viewers</b> can see the dashboard.{" "}
        <b>rovo-usage-admins</b> can also upload exports, manage alerts and this
        connection. Add or remove people in these groups any time.
      </p>
      <ul className="setup-groups">
        {(groups || []).map((g) => (
          <GroupRow key={g.name} g={g} />
        ))}
      </ul>
      <button
        type="button"
        className="btn btn--subtle"
        onClick={onRecheck}
        disabled={busy}
      >
        <Icon name="refresh" size={16} /> Check again
      </button>
    </div>
  );
}

// The org ID + API key form. Used on first setup and to replace the key.
function ConnectionForm({ initialOrgId, onSaved, onCancel }) {
  const [orgId, setOrgId] = useState(initialOrgId || "");
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);

  const save = async () => {
    setErr(null);
    if (!orgId.trim() || !apiKey.trim()) {
      setErr("Enter both the organization ID and the API key.");
      return;
    }
    setBusy(true);
    try {
      const r = await invoke("saveOrgConnection", { orgId, apiKey });
      if (r?.denied)
        throw new Error("Only Jira admins and rovo-usage-admins can do this.");
      if (!r?.ok) throw new Error(r?.error || "Couldn't connect.");
      setApiKey("");
      if (onSaved) onSaved();
    } catch (e) {
      setErr(e.message);
    }
    setBusy(false);
  };

  return (
    <div className="setup-block">
      <h3>Connect your organization</h3>
      <ol className="steps">
        <li>
          <span>
            In <b>Atlassian Administration</b>, open <b>Settings → API keys</b>.
          </span>
        </li>
        <li>
          <span>
            Select <b>Create API key</b> and leave <b>scopes off</b> (usage data
            needs a key without scopes).
          </span>
        </li>
        <li>
          <span>
            Copy the organization ID and the key into the fields below.
          </span>
        </li>
      </ol>
      <div className="setup-form">
        <div className="field">
          <label htmlFor="setup-org" className="field__label">
            Organization ID
          </label>
          <input
            id="setup-org"
            className="input input--wide"
            value={orgId}
            onChange={(e) => setOrgId(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            maxLength={64}
          />
        </div>
        <div className="field">
          <label htmlFor="setup-key" className="field__label">
            Organization API key
          </label>
          <input
            id="setup-key"
            className="input input--wide"
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            autoComplete="new-password"
            spellCheck={false}
          />
          <span className="field__help">
            Stored encrypted for this site only and never shown again. The app
            only reads usage: it can't change limits, users or settings.
          </span>
        </div>
      </div>
      {err && (
        <SectionMessage appearance="error" title="Couldn't connect">
          {err}
        </SectionMessage>
      )}
      <div className="alerts__actions setup-actions">
        <button
          type="button"
          className="btn btn--primary"
          onClick={save}
          disabled={busy}
        >
          {busy ? "Testing the key…" : "Test and save"}
        </button>
        {onCancel && (
          <button
            type="button"
            className="btn btn--subtle"
            onClick={onCancel}
            disabled={busy}
          >
            Cancel
          </button>
        )}
      </div>
    </div>
  );
}

// Loads getConnectionStatus; shared by the Setup page and the Admin card.
function useConnectionStatus() {
  const [st, setSt] = useState({ loading: true });
  const load = useCallback(() => {
    setSt((s) => ({ ...s, loading: true, error: null }));
    invoke("getConnectionStatus")
      .then((d) => setSt({ loading: false, data: d }))
      .catch((e) => setSt({ loading: false, error: e.message }));
  }, []);
  useEffect(load, [load]);
  return [st, load];
}

// Full-page setup, shown before the organization is connected (or to a
// Jira admin who isn't in either group yet).
function SetupPage({ onDone }) {
  const [st, reload] = useConnectionStatus();
  const d = st.data;

  if (st.loading && !d) return <LoadingPage />;
  if (st.error || d?.denied) {
    return (
      <MessagePage icon="lock" title="Rovo usage isn't set up yet">
        {st.error ||
          "A Jira admin or a member of rovo-usage-admins needs to open this page once to connect your organization."}
      </MessagePage>
    );
  }

  const viewerReady = d.groups?.some(
    (g) => g.name === "rovo-usage-viewers" && g.exists,
  );

  return (
    <div className="page">
      <header className="header">
        <div className="header__title">
          <div>
            <h1>Set up Rovo usage</h1>
            <p className="subtle">
              Two short steps. You only do this once for this site.
            </p>
          </div>
        </div>
      </header>

      <section className="card setup">
        <GroupChecklist
          groups={d.groups}
          onRecheck={reload}
          busy={st.loading}
        />
        <hr className="setup-sep" />
        {d.configured ? (
          <div className="setup-block">
            <h3>Organization connected</h3>
            <SectionMessage appearance="success" title="Connected">
              Organization <span className="mono">{d.orgId}</span> was connected{" "}
              {dateTimeOf(d.connectedAt)}.
              {!d.you?.viewer &&
                " To see the dashboard yourself, add your account to rovo-usage-viewers or rovo-usage-admins, then reload."}
            </SectionMessage>
            <div className="alerts__actions setup-actions">
              <button
                type="button"
                className="btn btn--primary"
                onClick={onDone}
              >
                Open the dashboard
              </button>
            </div>
          </div>
        ) : (
          <ConnectionForm onSaved={onDone} />
        )}
        {!viewerReady && d.configured && (
          <p className="subtle small">
            Nobody can see the dashboard until rovo-usage-viewers or
            rovo-usage-admins has members.
          </p>
        )}
      </section>
    </div>
  );
}

// Admin tab card: connection status, replace the key, disconnect.
function ConnectionCard({ onChanged }) {
  const [st, reload] = useConnectionStatus();
  const [mode, setMode] = useState("view"); // view | replace | disconnect
  const [wipe, setWipe] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const d = st.data;

  if (d?.denied) return null;
  if (st.loading && !d)
    return (
      <Card title="Organization connection">
        <div className="rows-skeleton">
          <span />
        </div>
      </Card>
    );
  if (st.error)
    return (
      <Card title="Organization connection">
        <SectionMessage appearance="error" title="Couldn't load the connection">
          {st.error}
        </SectionMessage>
      </Card>
    );

  const disconnect = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await invoke("removeOrgConnection", { deleteData: wipe });
      if (r?.denied) throw new Error("You don't have permission to do this.");
      if (onChanged) onChanged();
    } catch (e) {
      setErr(e.message);
      setBusy(false);
    }
  };

  return (
    <Card
      title="Organization connection"
      description="The Atlassian organization this site reads usage from. Only this site can use the key."
    >
      <dl className="conn">
        <div>
          <dt>Status</dt>
          <dd>
            {d.configured ? (
              <Lozenge appearance="success">Connected</Lozenge>
            ) : (
              <Lozenge appearance="removed">Not connected</Lozenge>
            )}
          </dd>
        </div>
        <div>
          <dt>Organization ID</dt>
          <dd className="mono">{d.orgId || "—"}</dd>
        </div>
        <div>
          <dt>Connected</dt>
          <dd>{dateTimeOf(d.connectedAt)}</dd>
        </div>
        <div>
          <dt>Last usage sync</dt>
          <dd>{dateTimeOf(d.lastUsageSync)}</dd>
        </div>
        <div>
          <dt>People in directory</dt>
          <dd>{d.people != null ? num.format(d.people) : "—"}</dd>
        </div>
      </dl>

      <ul className="setup-groups">
        {(d.groups || []).map((g) => (
          <GroupRow key={g.name} g={g} />
        ))}
      </ul>

      {mode === "view" && (
        <div className="alerts__actions setup-actions">
          <button
            type="button"
            className="btn"
            onClick={() => setMode("replace")}
          >
            Replace key
          </button>
          <button
            type="button"
            className="btn btn--subtle"
            onClick={() => setMode("disconnect")}
          >
            Disconnect
          </button>
          <button type="button" className="btn btn--subtle" onClick={reload}>
            <Icon name="refresh" size={16} /> Refresh
          </button>
        </div>
      )}

      {mode === "replace" && (
        <ConnectionForm
          initialOrgId={d.orgId}
          onCancel={() => setMode("view")}
          onSaved={() => {
            setMode("view");
            reload();
            if (onChanged) onChanged();
          }}
        />
      )}

      {mode === "disconnect" && (
        <SectionMessage
          appearance="warning"
          title="Disconnect this organization?"
        >
          The app stops reading usage until someone connects again. Also revoke
          the key in Atlassian Administration if you no longer need it.
          <label className="check setup-wipe">
            <input
              type="checkbox"
              checked={wipe}
              onChange={(e) => setWipe(e.target.checked)}
            />
            <span>
              Also delete stored usage, history, uploaded exports and agent
              names
            </span>
          </label>
          {err && <p className="t-danger">{err}</p>}
          <div className="alerts__actions setup-actions">
            <button
              type="button"
              className="btn btn--primary"
              onClick={disconnect}
              disabled={busy}
            >
              {busy ? "Disconnecting…" : "Disconnect"}
            </button>
            <button
              type="button"
              className="btn btn--subtle"
              onClick={() => setMode("view")}
              disabled={busy}
            >
              Cancel
            </button>
          </div>
        </SectionMessage>
      )}
    </Card>
  );
}

/* =====================================================================
   App
   ===================================================================== */

export default function App() {
  const [state, setState] = useState({ loading: true });
  const [actors, setActors] = useState({ loading: true });
  const [tab, setTab] = useState("overview");
  const [showSummary, setShowSummary] = useState(false);
  // "cycle" = live Meters API; 60 / 90 = uploaded exports (loaded on first use).
  const [period, setPeriod] = useState("cycle");
  const [ranges, setRanges] = useState({});
  const [toast, setToast] = useState(null);
  const now = useNow();

  // Short confirmation message at the bottom of the page.
  const toastTimer = useRef(null);
  const flash = useCallback((text) => {
    setToast(text);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 2600);
  }, []);

  // People list: loaded alongside the page, refreshed with it.
  const loadActors = useCallback(() => {
    setActors((a) => ({ ...a, loading: true, error: null }));
    invoke("getActors")
      .then((d) => setActors({ loading: false, data: d }))
      .catch((e) =>
        setActors((a) => ({ ...a, loading: false, error: e.message })),
      );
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

  // Fetch a 60/90-day period the first time it's chosen (and after a refresh).
  useEffect(() => {
    if (period !== "cycle" && !ranges[period]) loadRange(period);
  }, [period, ranges, loadRange]);

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: null }));
    setRanges({});
    try {
      // 1. Who is this, and is the organization connected yet?
      const role = await invoke("getRole");
      if (!role?.configured || (!role?.viewer && role?.setup)) {
        // Not connected yet, or a Jira admin who isn't in either group:
        // admins get the Setup page, everyone else a short message.
        setState({
          loading: false,
          role,
          setup: !!role?.setup,
          notConfigured: !role?.configured,
        });
        return;
      }
      // 2. Live numbers for the dashboard.
      const data = await invoke("getRovoMeter");
      if (data?.denied) {
        setState({ loading: false, denied: true });
        return;
      }
      if (data?.notConfigured) {
        setState({
          loading: false,
          role,
          setup: !!role?.setup,
          notConfigured: true,
        });
        return;
      }
      loadActors();
      const [history, agentData] = await Promise.all([
        invoke("getHistory"),
        invoke("getAgentData"),
      ]);
      setState({
        loading: false,
        data,
        role,
        agentData,
        history: Array.isArray(history) ? history : [],
        at: new Date(),
      });
    } catch (e) {
      setState((s) => ({ ...s, loading: false, error: e.message }));
    }
  }, [loadActors]);

  const reloadAgents = useCallback(async () => {
    setRanges({}); // a new upload changes the 60/90-day numbers too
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

  // Derived data for the chart and highlights (safe before data loads).
  const meter = state.data?.meter;
  const series = useMemo(
    () => (meter ? buildPoints(state.history || [], meter.resetDate) : null),
    [meter, state.history],
  );
  const prevSeries = useMemo(
    () => (series ? previousCycle(state.history || [], series.cyc) : null),
    [series, state.history],
  );
  const weekly = useMemo(
    () => weekdayPattern(state.history || []),
    [state.history],
  );

  if (state.setup) return <SetupPage onDone={load} />;
  if (state.notConfigured) {
    return (
      <MessagePage icon="lock" title="Rovo usage isn't set up yet">
        A Jira admin needs to open this page once to connect your organization.
        Then ask them to add you to the <b>rovo-usage-viewers</b> group.
      </MessagePage>
    );
  }
  if (state.denied) {
    return (
      <MessagePage icon="lock" title="You don't have access to Rovo usage">
        Ask your Jira admin to add you to the <b>rovo-usage-viewers</b> group,
        then reload this page.
      </MessagePage>
    );
  }
  if (state.error && !state.data) {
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
  if (!state.data || !series) return <LoadingPage />;

  const { summary } = state.data;
  const s = summary?.data ?? summary ?? {};
  const allowance = s.allowance?.total ?? 0;
  const used = s.usage?.total ?? 0;
  const pct = allowance > 0 ? (used / allowance) * 100 : 0;
  const cyc = series.cyc;
  const timePct = (cyc.elapsed / cyc.total) * 100;
  const perDay = cyc.elapsed > 0.5 ? used / cyc.elapsed : used;
  const forecast = Math.round(perDay * cyc.total);
  const forecastPct = allowance ? (forecast / allowance) * 100 : 0;
  const overCredits = Math.max(0, forecast - allowance);
  const budgetPerDay = allowance / cyc.total;
  const payg = meter.payAsYouGo || {};
  const isAdmin = !!state.role?.admin;

  // "vs last cycle": last cycle's total at the same point in its cycle.
  let compare = null;
  if (prevSeries) {
    const prevValue = prevValueAt(prevSeries, cyc.elapsed);
    const finals = prevSeries.points.filter((p) => p.cumulative != null);
    if (prevValue > 0) {
      compare = {
        diffPct: ((used - prevValue) / prevValue) * 100,
        prevValue,
        prevFinal: finals.length ? finals[finals.length - 1].cumulative : null,
        day: Math.max(1, Math.ceil(cyc.elapsed)),
      };
    }
  }

  const showAgents = state.agentData && !state.agentData.denied;

  // 60/90-day view: what the People/Agents/Features tabs and the chart show.
  const isRange = period !== "cycle";
  const rangeState = isRange ? ranges[period] || { loading: true } : null;
  const range =
    rangeState?.data && !rangeState.data.empty ? rangeState.data : null;
  const rangeLabel = range
    ? `From uploaded usage exports, ${shortDate(range.from)} – ${shortDate(range.to)}.`
    : "";
  const tabData = isRange ? range : state.agentData;

  const peopleCount = isRange
    ? (range?.rows.length ?? null)
    : actors.data && !actors.data.denied
      ? actors.data.rows.length
      : null;
  const tabs = [
    { id: "overview", label: "Overview" },
    { id: "people", label: "People", count: peopleCount },
    showAgents && {
      id: "agents",
      label: "Agents",
      count: tabData?.agents ? tabData.agents.filter((a) => a.id).length : null,
    },
    showAgents && {
      id: "features",
      label: "Features",
      count: tabData?.features?.length || null,
    },
    isAdmin && { id: "admin", label: "Admin" },
  ].filter(Boolean);

  // Plain-text summary for Slack, Teams or email ("Copy summary").
  const actorRows = actors.data && !actors.data.denied ? actors.data.rows : [];
  const topPerson = actorRows.length
    ? actorRows.reduce((a, b) => (b.usage > a.usage ? b : a))
    : null;
  const namedAgents = (state.agentData?.agents || []).filter((a) => a.id);
  const topAgent = namedAgents.length ? namedAgents[0] : null;
  const runOut =
    perDay > 0 && used < allowance && forecast > allowance
      ? new Date(Date.now() + ((allowance - used) / perDay) * DAY)
      : null;
  const summaryText = [
    `Rovo credit usage, ${longDate(cyc.start)} to ${longDate(cyc.end)}`,
    `• Used: ${num.format(used)} of ${num.format(allowance)} credits (${Math.round(pct)}%), day ${Math.max(1, Math.ceil(cyc.elapsed))} of ${cyc.total}`,
    `• Expected by reset: ${num.format(forecast)} (${Math.round(forecastPct)}%) at about ${num.format(Math.round(perDay))} a day`,
    pct >= 100
      ? "• The allowance is used up for this cycle"
      : runOut
        ? `• At this pace the allowance runs out around ${monthDay(runOut)}`
        : "• On track to stay within the allowance",
    overCredits > 0
      ? `• Estimated extra cost: ${usd.format(overCredits * PRICE_PER_CREDIT)}`
      : null,
    compare
      ? `• Compared with this point last cycle: ${compare.diffPct >= 0 ? "+" : "−"}${Math.abs(Math.round(compare.diffPct))}%`
      : null,
    topPerson
      ? `• Top person: ${topPerson.name} (${num.format(topPerson.usage)} credits)`
      : null,
    topAgent
      ? `• Top agent: ${topAgent.name} (${num.format(topAgent.credits)} credits in the export)`
      : null,
    `• Resets on ${longDate(cyc.end)}`,
  ]
    .filter(Boolean)
    .join("\n");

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
              {longDate(cyc.start)} – {longDate(cyc.end)}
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

      {/* Period: this cycle (live) or the last 30/60/90 days (uploaded exports).
          Everything below follows it except the Admin tab. */}
      <div className="period-bar">
        <span className="period-bar__label">Showing</span>
        <PeriodSwitch period={period} onChange={setPeriod} />
      </div>

      {!isRange && (
        <>
          <StatusBanner
            pct={pct}
            used={used}
            allowance={allowance}
            perDay={perDay}
            forecast={forecast}
            forecastPct={forecastPct}
            cyc={cyc}
            payg={payg}
          />

          <UsageCard
            used={used}
            allowance={allowance}
            pct={pct}
            cyc={cyc}
            timePct={timePct}
            perDay={perDay}
            forecast={forecast}
            forecastPct={forecastPct}
            overCredits={overCredits}
            payg={payg}
            compare={compare}
          />

          <Highlights
            perDay={perDay}
            budgetPerDay={budgetPerDay}
            points={series.points}
            actors={actors}
            agentData={showAgents ? state.agentData : null}
            onOpen={setTab}
          />
        </>
      )}

      {/* 30/60/90-day view: loading, error, "no exports", or the summary. */}
      {isRange && (
        <>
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
              {rangeState.error}. If you've just updated the app, deploy the
              backend changes too.
            </SectionMessage>
          )}
          {rangeState.data?.empty && (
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
              <RangeUsageCard range={range} allowance={allowance} />
              <RangeHighlights range={range} onOpen={setTab} />
            </>
          )}
        </>
      )}

      <div className="tabs-row">
        <Tabs tabs={tabs} active={tab} onChange={setTab} />
      </div>

      {/* 60/90-day panels */}
      {range && (
        <>
          <div
            role="tabpanel"
            id="panel-overview"
            aria-labelledby="tab-overview"
            hidden={tab !== "overview"}
          >
            <RangeChart range={range} />
            <WeeklyPattern pattern={weekdayFromDaily(range.daily)} />
          </div>
          <div
            role="tabpanel"
            id="panel-people"
            aria-labelledby="tab-people"
            hidden={tab !== "people"}
          >
            <RangePeopleTab key={range.days} range={range} />
          </div>
          {showAgents && (
            <div
              role="tabpanel"
              id="panel-agents"
              aria-labelledby="tab-agents"
              hidden={tab !== "agents"}
            >
              <AgentsTab
                key={range.days}
                agentData={range}
                sourceLabel={rangeLabel}
                isAdmin={isAdmin}
                onOpenAdmin={() => setTab("admin")}
              />
            </div>
          )}
          {showAgents && (
            <div
              role="tabpanel"
              id="panel-features"
              aria-labelledby="tab-features"
              hidden={tab !== "features"}
            >
              <FeaturesTab
                agentData={range}
                sourceLabel={rangeLabel}
                isAdmin={isAdmin}
                onOpenAdmin={() => setTab("admin")}
              />
            </div>
          )}
        </>
      )}

      {/* This-cycle panels. They stay mounted (hidden) so search, sort and
          open rows survive tab and period switches. */}
      <div className={isRange ? "is-parked" : undefined}>
        <div
          role="tabpanel"
          id={isRange ? undefined : "panel-overview"}
          aria-labelledby="tab-overview"
          hidden={isRange || tab !== "overview"}
        >
          <UsageChart
            points={series.points}
            days={series.days}
            cyc={cyc}
            allowance={allowance}
            forecast={forecast}
            perDay={perDay}
            budgetPerDay={budgetPerDay}
            prevPoints={prevSeries ? prevSeries.points : null}
          />
          <div className="overview-grid">
            <WhatIfPlanner
              used={used}
              allowance={allowance}
              cyc={cyc}
              perDay={perDay}
              payg={payg}
            />
            <WeeklyPattern pattern={weekly} />
          </div>
        </div>

        <div
          role="tabpanel"
          id={isRange ? undefined : "panel-people"}
          aria-labelledby="tab-people"
          hidden={isRange || tab !== "people"}
        >
          {actorRows.length > 0 && <NearLimit rows={actorRows} />}
          <PeopleTab
            actors={actors}
            agentData={state.agentData}
            onRetry={loadActors}
          />
        </div>

        {showAgents && (
          <div
            role="tabpanel"
            id={isRange ? undefined : "panel-agents"}
            aria-labelledby="tab-agents"
            hidden={isRange || tab !== "agents"}
          >
            <AgentsTab
              agentData={state.agentData}
              isAdmin={isAdmin}
              onOpenAdmin={() => setTab("admin")}
            />
          </div>
        )}

        {showAgents && (
          <div
            role="tabpanel"
            id={isRange ? undefined : "panel-features"}
            aria-labelledby="tab-features"
            hidden={isRange || tab !== "features"}
          >
            <FeaturesTab
              agentData={state.agentData}
              isAdmin={isAdmin}
              onOpenAdmin={() => setTab("admin")}
            />
          </div>
        )}
      </div>

      {isAdmin && (
        <div
          role="tabpanel"
          id="panel-admin"
          aria-labelledby="tab-admin"
          hidden={tab !== "admin"}
          className="admin-grid"
        >
          <ConnectionCard onChanged={load} />
          <AlertsCard />
          <UsageUpload
            resetDate={meter.resetDate}
            liveUsed={used}
            onDone={reloadAgents}
          />
          <AgentNamesUpload
            namesAt={state.agentData?.namesAt}
            namesCount={state.agentData?.namesCount}
            onDone={reloadAgents}
          />
        </div>
      )}

      <Glossary />

      <footer className="foot">
        Totals from the Atlassian Meters API; agent and feature details from
        uploaded CSV exports. Forecasts are estimates.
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
