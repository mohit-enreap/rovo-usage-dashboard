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
  return `From the CSV export for the cycle starting ${ad.cycle}${
    ad.isCurrent ? "" : " (not the current cycle)"
  }. Latest event ${ad.latestDate || "—"}, uploaded ${dateTimeOf(
    ad.uploadedAt,
  )}.`;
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

  const hp = hover != null ? points[hover] : null;
  const tipLeft = hover != null ? (xMid(hover) / W) * 100 : 0;
  const ticks = [0, 0.25, 0.5, 0.75, 1];

  const caption =
    mode === "daily"
      ? `Each bar is one day. Bars in orange went above ${num.format(
          Math.round(budgetPerDay),
        )} credits, the daily amount that makes the allowance last the whole cycle.`
      : "The line is the total used so far. The dashed line shows where today's pace leads; the grey line is an even pace that uses exactly the allowance.";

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

function PersonAgents({ list, agentData, liveUsage }) {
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
  const exportTotal = list.reduce((t, a) => t + a.credits, 0);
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
      <p className="subtle small">
        {num.format(exportTotal)} credits in the export vs{" "}
        {num.format(liveUsage)} live this cycle. The live figure is newer, so a
        gap is normal.
      </p>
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
                      <td colSpan="5">
                        <PersonAgents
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
                <td colSpan="5" className="empty">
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

function AgentsTab({ agentData, onOpenAdmin, isAdmin }) {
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
      description={`Which Rovo agents used credits, and who ran them. ${exportLabel(agentData)}`}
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
   App
   ===================================================================== */

export default function App() {
  const [state, setState] = useState({ loading: true });
  const [actors, setActors] = useState({ loading: true });
  const [tab, setTab] = useState("overview");
  const now = useNow();

  // People list: loaded alongside the page, refreshed with it.
  const loadActors = useCallback(() => {
    setActors((a) => ({ ...a, loading: true, error: null }));
    invoke("getActors")
      .then((d) => setActors({ loading: false, data: d }))
      .catch((e) =>
        setActors((a) => ({ ...a, loading: false, error: e.message })),
      );
  }, []);

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const data = await invoke("getRovoMeter");
      if (data?.denied) {
        setState({ loading: false, denied: true });
        return;
      }
      loadActors();
      const [history, role, agentData] = await Promise.all([
        invoke("getHistory"),
        invoke("getRole"),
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

  const showAgents = state.agentData && !state.agentData.denied;
  const peopleCount =
    actors.data && !actors.data.denied ? actors.data.rows.length : null;
  const tabs = [
    { id: "overview", label: "Overview" },
    { id: "people", label: "People", count: peopleCount },
    showAgents && {
      id: "agents",
      label: "Agents",
      count: state.agentData?.agents
        ? state.agentData.agents.filter((a) => a.id).length
        : null,
    },
    isAdmin && { id: "admin", label: "Admin" },
  ].filter(Boolean);

  return (
    <div className="page">
      <header className="header">
        <div className="header__title">
          <span className="app-icon" aria-hidden="true">
            <svg viewBox="0 0 32 32">
              <circle cx="16" cy="16" r="11" className="app-icon__ring" />
              <path d="M16 5a11 11 0 0 1 11 11" className="app-icon__arc" />
              <circle cx="16" cy="16" r="3" className="app-icon__dot" />
            </svg>
          </span>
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
      />

      <Highlights
        perDay={perDay}
        budgetPerDay={budgetPerDay}
        points={series.points}
        actors={actors}
        agentData={showAgents ? state.agentData : null}
        onOpen={setTab}
      />

      <Tabs tabs={tabs} active={tab} onChange={setTab} />

      {/* Panels stay mounted so search, sort and open rows survive tab switches. */}
      <div
        role="tabpanel"
        id="panel-overview"
        aria-labelledby="tab-overview"
        hidden={tab !== "overview"}
      >
        <UsageChart
          points={series.points}
          days={series.days}
          cyc={cyc}
          allowance={allowance}
          forecast={forecast}
          perDay={perDay}
          budgetPerDay={budgetPerDay}
        />
      </div>

      <div
        role="tabpanel"
        id="panel-people"
        aria-labelledby="tab-people"
        hidden={tab !== "people"}
      >
        <PeopleTab
          actors={actors}
          agentData={state.agentData}
          onRetry={loadActors}
        />
      </div>

      {showAgents && (
        <div
          role="tabpanel"
          id="panel-agents"
          aria-labelledby="tab-agents"
          hidden={tab !== "agents"}
        >
          <AgentsTab
            agentData={state.agentData}
            isAdmin={isAdmin}
            onOpenAdmin={() => setTab("admin")}
          />
        </div>
      )}

      {isAdmin && (
        <div
          role="tabpanel"
          id="panel-admin"
          aria-labelledby="tab-admin"
          hidden={tab !== "admin"}
          className="admin-grid"
        >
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
        Read-only. Totals from the Atlassian Meters API; agent details from
        uploaded CSV exports. Forecasts are estimates.
      </footer>
    </div>
  );
}
