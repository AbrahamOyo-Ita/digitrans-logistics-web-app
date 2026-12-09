import React, {
  Children,
  isValidElement,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import Icon from "./Icon";
import EmptyIllustration from "./EmptyIllustration";
import { statusLabel } from "../lib/api";

export function Button({
  children,
  variant = "primary",
  size = "md",
  icon,
  iconRight,
  loading = false,
  className = "",
  type = "button",
  ...props
}) {
  const variants = {
    primary: "bg-cyan text-white hover:bg-cyan-600 shadow-sm hover:shadow-md",
    dark: "bg-navy text-white hover:bg-navy-600 shadow-sm hover:shadow-md",
    soft: "bg-cyan/5 text-cyan hover:bg-cyan/10 border border-cyan/15",
    outline:
      "border border-line-strong bg-white text-navy hover:border-cyan hover:bg-cyan/5",
    gold: "bg-cyan text-white hover:bg-cyan-600 shadow-sm hover:shadow-md",
    ghost: "text-ink-slate hover:bg-paper",
    danger: "bg-rose-600 text-white hover:bg-rose-700 shadow-sm",
    white: "bg-white text-navy hover:bg-paper shadow-sm",
  };
  const sizes = {
    sm: "px-3.5 py-2 text-xs",
    md: "px-5 py-2.5 text-sm",
    lg: "px-6 py-3 text-sm",
  };
  return (
    <button
      type={type}
      className={`inline-flex items-center justify-center gap-2 rounded-xl font-semibold transition-all duration-200 disabled:cursor-not-allowed disabled:opacity-50 active:scale-[.98] ${variants[variant] || variants.primary} ${sizes[size] || sizes.md} ${className}`}
      disabled={loading || props.disabled}
      {...props}
    >
      {loading ? (
        <span className="h-4 w-4 animate-spin rounded-full border-2 border-current border-r-transparent" />
      ) : (
        icon && <Icon name={icon} size={17} />
      )}
      {children}
      {iconRight && <Icon name={iconRight} size={16} />}
    </button>
  );
}
export function Card({
  children,
  className = "",
  padding = "p-5 sm:p-6",
  ...props
}) {
  return (
    <section
      className={`rounded-2xl border border-slate-200/80 bg-white shadow-soft ${padding} ${className}`}
      {...props}
    >
      {children}
    </section>
  );
}
export function PageTitle({ eyebrow, title, description, action, children }) {
  return (
    <div className="mb-7 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
      <div>
        {eyebrow && (
          <p className="mb-2 text-[11px] font-bold uppercase tracking-[.16em] text-brand-600">
            {eyebrow}
          </p>
        )}
        <h1 className="font-display text-2xl font-bold tracking-tight text-ink sm:text-[28px]">
          {title}
        </h1>
        {description && (
          <p className="mt-1.5 max-w-2xl text-sm leading-6 text-slate-500">
            {description}
          </p>
        )}
      </div>
      {action || children}
    </div>
  );
}
export function Field({
  label,
  hint,
  error,
  required,
  children,
  className = "",
}) {
  return (
    <label className={`block ${className}`}>
      <span className="mb-1.5 flex items-center gap-1 text-[13px] font-semibold text-slate-700">
        {label}
        {required && <span className="text-rose-500">*</span>}
      </span>
      {children}
      {hint && (
        <span className="mt-1.5 block text-xs text-slate-400">{hint}</span>
      )}
      {error && (
        <span className="mt-1 block text-xs font-medium text-rose-600">
          {error}
        </span>
      )}
    </label>
  );
}
const inputBase =
  "w-full min-h-12 rounded-xl border border-line-strong bg-white px-4 py-2.5 text-[.9375rem] text-navy outline-none transition-all placeholder:text-[#98a4b0] hover:border-[#b6c0c8] focus:border-cyan focus:ring-[3px] focus:ring-cyan/15";
export const inputClass = inputBase;
const eventFor = (name, value, checked) => ({
  target: { name, value, checked },
  currentTarget: { name, value, checked },
});
function useOutsideClose(ref, onClose) {
  useEffect(() => {
    const handle = (e) => {
      if (ref.current && !ref.current.contains(e.target)) onClose();
    };
    document.addEventListener("mousedown", handle);
    return () => document.removeEventListener("mousedown", handle);
  }, [ref, onClose]);
}
function parseDateValue(value, type) {
  if (!value) return new Date();
  const date = new Date(type === "time" ? `1970-01-01T${value}` : value);
  return Number.isNaN(date.getTime()) ? new Date() : date;
}
function dateValue(date, type) {
  const yyyy = date.getFullYear(),
    mm = String(date.getMonth() + 1).padStart(2, "0"),
    dd = String(date.getDate()).padStart(2, "0"),
    hh = String(date.getHours()).padStart(2, "0"),
    min = String(date.getMinutes()).padStart(2, "0");
  return type === "time"
    ? `${hh}:${min}`
    : type === "datetime-local"
      ? `${yyyy}-${mm}-${dd}T${hh}:${min}`
      : `${yyyy}-${mm}-${dd}`;
}
function formatDateValue(value, type) {
  if (!value) return type === "time" ? "Choose a time" : "Choose a date";
  const date = parseDateValue(value, type);
  return type === "time"
    ? date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : type === "datetime-local"
      ? date.toLocaleString([], {
          month: "short",
          day: "numeric",
          year: "numeric",
          hour: "numeric",
          minute: "2-digit",
        })
      : date.toLocaleDateString([], {
          month: "short",
          day: "numeric",
          year: "numeric",
        });
}
function DateTimeInput({
  className = "",
  type = "date",
  name,
  value,
  defaultValue,
  onChange,
  min,
  max,
  disabled,
  required,
  placeholder,
  ...props
}) {
  const initial = value ?? defaultValue ?? "";
  const [internal, setInternal] = useState(initial);
  const current = value !== undefined ? value : internal;
  const [open, setOpen] = useState(false);
  const [month, setMonth] = useState(() => parseDateValue(current, type));
  const ref = useRef(null);
  const popoverId = useId();
  useOutsideClose(ref, () => setOpen(false));
  const selected = parseDateValue(current, type);
  const commit = (next) => {
    if (value === undefined) setInternal(next);
    onChange?.(eventFor(name, next, false));
    if (type === "time") setOpen(false);
  };
  const days = useMemo(() => {
    if (type === "time") return [];
    const first = new Date(month.getFullYear(), month.getMonth(), 1);
    const start = first.getDay();
    const last = new Date(
      month.getFullYear(),
      month.getMonth() + 1,
      0,
    ).getDate();
    return Array.from({ length: start + last }, (_, i) =>
      i < start
        ? null
        : new Date(month.getFullYear(), month.getMonth(), i - start + 1),
    );
  }, [month, type]);
  const chooseDay = (day) => {
    const next = new Date(selected);
    next.setFullYear(day.getFullYear(), day.getMonth(), day.getDate());
    if (!current) next.setHours(9, 0, 0, 0);
    commit(dateValue(next, type));
  };
  const updateTime = (part, next) => {
    const date = parseDateValue(current, type);
    if (part === "hour") date.setHours(Number(next));
    else date.setMinutes(Number(next));
    commit(dateValue(date, type));
  };
  const minDate = min ? parseDateValue(min, type) : null,
    maxDate = max ? parseDateValue(max, type) : null;
  return (
    <div ref={ref} className="relative">
      <input
        type="hidden"
        name={name}
        value={current || ""}
        {...(required ? { "data-required": "true" } : {})}
      />
      <button
        type="button"
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={popoverId}
        onClick={() => {
          setMonth(selected);
          setOpen((v) => !v);
        }}
        className={`${inputBase} flex items-center justify-between gap-3 text-left disabled:cursor-not-allowed disabled:opacity-50 ${!current ? "text-slate-400" : ""} ${className}`}
        {...props}
      >
        <span className="truncate">
          {formatDateValue(current, type) || placeholder}
        </span>
        <Icon
          name={type === "time" ? "clock" : "calendar"}
          size={17}
          className="shrink-0 text-cyan"
        />
      </button>
      {open && (
        <div
          id={popoverId}
          role="dialog"
          aria-label={type === "time" ? "Choose time" : "Choose date"}
          className="absolute left-0 top-[calc(100%+8px)] z-50 w-[min(20rem,calc(100vw-2rem))] rounded-2xl border border-slate-200 bg-white p-4 shadow-lift"
        >
          {type === "time" ? (
            <div className="space-y-4">
              <div>
                <p className="text-xs font-bold text-ink">Choose a time</p>
                <p className="mt-1 text-[11px] text-slate-400">
                  Use the custom controls below.
                </p>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <Select
                  value={String(selected.getHours()).padStart(2, "0")}
                  onChange={(e) => updateTime("hour", e.target.value)}
                  aria-label="Hour"
                  className="min-h-11"
                >
                  <option value="">Hour</option>
                  {Array.from({ length: 24 }, (_, i) => (
                    <option key={i} value={String(i).padStart(2, "0")}>
                      {String(i).padStart(2, "0")}
                    </option>
                  ))}
                </Select>
                <Select
                  value={String(selected.getMinutes()).padStart(2, "0")}
                  onChange={(e) => updateTime("minute", e.target.value)}
                  aria-label="Minute"
                  className="min-h-11"
                >
                  <option value="">Minute</option>
                  {[0, 15, 30, 45].map((i) => (
                    <option key={i} value={String(i).padStart(2, "0")}>
                      {String(i).padStart(2, "0")}
                    </option>
                  ))}
                </Select>
              </div>
            </div>
          ) : (
            <>
              <div className="flex items-center justify-between">
                <button
                  type="button"
                  className="grid h-8 w-8 place-items-center rounded-lg text-slate-500 hover:bg-slate-100"
                  onClick={() =>
                    setMonth(
                      new Date(month.getFullYear(), month.getMonth() - 1, 1),
                    )
                  }
                  aria-label="Previous month"
                >
                  <Icon name="chevron" size={14} className="rotate-90" />
                </button>
                <p className="text-sm font-bold text-ink">
                  {month.toLocaleDateString([], {
                    month: "long",
                    year: "numeric",
                  })}
                </p>
                <button
                  type="button"
                  className="grid h-8 w-8 place-items-center rounded-lg text-slate-500 hover:bg-slate-100"
                  onClick={() =>
                    setMonth(
                      new Date(month.getFullYear(), month.getMonth() + 1, 1),
                    )
                  }
                  aria-label="Next month"
                >
                  <Icon name="chevron" size={14} className="-rotate-90" />
                </button>
              </div>
              <div className="mt-3 grid grid-cols-7 gap-1 text-center text-[10px] font-bold uppercase text-slate-400">
                {["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"].map((day) => (
                  <span key={day} className="py-1">
                    {day}
                  </span>
                ))}
                {days.map((day, index) => {
                  const key = day?.toISOString() || `empty-${index}`;
                  const active =
                    day && day.toDateString() === selected.toDateString();
                  const blocked =
                    day &&
                    ((minDate &&
                      day <
                        new Date(
                          minDate.getFullYear(),
                          minDate.getMonth(),
                          minDate.getDate(),
                        )) ||
                      (maxDate &&
                        day >
                          new Date(
                            maxDate.getFullYear(),
                            maxDate.getMonth(),
                            maxDate.getDate(),
                          )));
                  return day ? (
                    <button
                      key={key}
                      type="button"
                      disabled={blocked}
                      onClick={() => chooseDay(day)}
                      className={`grid aspect-square place-items-center rounded-lg text-xs transition ${active ? "bg-cyan font-bold text-white" : "text-slate-700 hover:bg-cyan/10"} disabled:cursor-not-allowed disabled:opacity-25`}
                    >
                      {day.getDate()}
                    </button>
                  ) : (
                    <span key={key} />
                  );
                })}
              </div>
              {type === "datetime-local" && (
                <div className="mt-4 border-t border-slate-100 pt-3">
                  <p className="mb-2 text-[11px] font-bold text-slate-500">
                    Time
                  </p>
                  <div className="grid grid-cols-2 gap-3">
                    <Select
                      value={String(selected.getHours()).padStart(2, "0")}
                      onChange={(e) => updateTime("hour", e.target.value)}
                      aria-label="Hour"
                      className="min-h-10 text-sm"
                    >
                      <option value="">Hour</option>
                      {Array.from({ length: 24 }, (_, i) => (
                        <option key={i} value={String(i).padStart(2, "0")}>
                          {String(i).padStart(2, "0")}
                        </option>
                      ))}
                    </Select>
                    <Select
                      value={String(selected.getMinutes()).padStart(2, "0")}
                      onChange={(e) => updateTime("minute", e.target.value)}
                      aria-label="Minute"
                      className="min-h-10 text-sm"
                    >
                      <option value="">Minute</option>
                      {[0, 15, 30, 45].map((i) => (
                        <option key={i} value={String(i).padStart(2, "0")}>
                          {String(i).padStart(2, "0")}
                        </option>
                      ))}
                    </Select>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
export function Input({ className = "", type, ...props }) {
  return ["date", "time", "datetime-local"].includes(type) ? (
    <DateTimeInput className={className} type={type} {...props} />
  ) : (
    <input
      type={type}
      className={`${inputBase} ${type === "checkbox" ? "custom-checkbox" : ""} ${className}`}
      {...props}
    />
  );
}
export function Textarea({ className = "", ...props }) {
  return (
    <textarea
      className={`${inputBase} min-h-[100px] resize-y ${className}`}
      {...props}
    />
  );
}
export function Select({
  className = "",
  children,
  name,
  value,
  defaultValue,
  onChange,
  disabled,
  required,
  placeholder = "Choose an option…",
  ...props
}) {
  const options = Children.toArray(children).filter(
    (child) => isValidElement(child) && child.type === "option",
  );
  const first = options.find((option) => !option.props.disabled);
  const initial = value ?? defaultValue ?? first?.props.value ?? "";
  const [internal, setInternal] = useState(initial);
  const current = value !== undefined ? value : internal;
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  const listId = useId();
  useOutsideClose(ref, () => setOpen(false));
  const selected = options.find(
    (option) =>
      String(option.props.value ?? option.props.children) === String(current),
  );
  const choose = (next) => {
    if (value === undefined) setInternal(next);
    onChange?.(eventFor(name, next, false));
    setOpen(false);
  };
  return (
    <div ref={ref} className="relative w-full">
      <input type="hidden" name={name} value={current ?? ""} />
      <button
        type="button"
        disabled={disabled}
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-haspopup="listbox"
        aria-required={required}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === "Escape") setOpen(false);
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setOpen(true);
          }
        }}
        className={`${inputBase} flex items-center justify-between gap-3 text-left disabled:cursor-not-allowed disabled:opacity-50 ${!selected ? "text-slate-400" : ""} ${className}`}
        {...props}
      >
        <span className="truncate">
          {selected?.props.children || placeholder}
        </span>
        <Icon
          name="chevron"
          size={15}
          className={`shrink-0 text-slate-400 transition-transform ${open ? "rotate-180" : ""}`}
        />
      </button>
      {open && (
        <div
          id={listId}
          role="listbox"
          className="absolute left-0 top-[calc(100%+8px)] z-50 max-h-64 w-full overflow-auto rounded-2xl border border-slate-200 bg-white p-1.5 shadow-lift"
        >
          {options.map((option, index) => {
            const optionValue = String(
              option.props.value ?? option.props.children,
            );
            const active = String(current) === optionValue;
            return (
              <button
                key={option.key ?? `${optionValue}-${index}`}
                type="button"
                role="option"
                aria-selected={active}
                disabled={option.props.disabled}
                onClick={() => choose(optionValue)}
                className={`flex w-full items-center justify-between rounded-xl px-3 py-2.5 text-left text-sm transition ${active ? "bg-cyan/10 font-semibold text-cyan" : "text-slate-700 hover:bg-slate-50"} disabled:cursor-not-allowed disabled:opacity-40`}
              >
                {option.props.children}
                {active && <Icon name="check" size={15} />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
export function Toggle({
  checked = false,
  onChange,
  name,
  className = "",
  label,
  ...props
}) {
  return (
    <label
      className={`inline-flex cursor-pointer items-center gap-2.5 ${className}`}
    >
      <input
        type="checkbox"
        name={name}
        checked={checked}
        onChange={(e) => onChange?.(e)}
        className="peer sr-only"
        {...props}
      />
      <span
        aria-hidden="true"
        className="relative h-5 w-9 rounded-full bg-slate-200 transition peer-checked:bg-cyan peer-focus-visible:ring-4 peer-focus-visible:ring-cyan/20 after:absolute after:left-1 after:top-1 after:h-3 after:w-3 after:rounded-full after:bg-white after:shadow-sm after:transition-transform peer-checked:after:translate-x-4"
      />
      {label && <span>{label}</span>}
    </label>
  );
}
export function Badge({ status, children, className = "" }) {
  const key = String(status || "").toLowerCase();
  const tone =
    key.includes("delivered") ||
    key.includes("approved") ||
    key.includes("paid") ||
    key === "active" ||
    key === "available" ||
    key === "resolved" ||
    key === "completed" ||
    key === "successful" ||
    key === "published" ||
    key === "funded" ||
    key === "balanced"
      ? "bg-emerald-50 text-emerald-700 ring-emerald-600/10"
      : key.includes("fail") ||
          key === "unbalanced" ||
          key.includes("reject") ||
          key.includes("cancel") ||
          key === "suspended" ||
          key === "rejected" ||
          key === "failed"
        ? "bg-rose-50 text-rose-700 ring-rose-600/10"
        : key.includes("transit") ||
            key.includes("assign") ||
            key.includes("progress") ||
            key.includes("processing") ||
            key.includes("review") ||
            key === "in_progress" ||
            key === "active"
          ? "bg-blue-50 text-blue-700 ring-blue-600/10"
          : "bg-amber-50 text-amber-700 ring-amber-600/10";
  return (
    <span
      className={`inline-flex items-center whitespace-nowrap rounded-full px-2.5 py-1 text-[10px] font-bold capitalize tracking-wide ring-1 ring-inset ${tone} ${className}`}
    >
      {children || statusLabel(status || "pending")}
    </span>
  );
}
export function StatCard({
  label,
  value,
  change,
  icon = "chart",
  tone = "green",
  onClick,
}) {
  const tones = {
    green: "bg-brand-50 text-brand-700",
    gold: "bg-gold-50 text-gold-700",
    blue: "bg-blue-50 text-blue-700",
    rose: "bg-rose-50 text-rose-700",
    purple: "bg-violet-50 text-violet-700",
  };
  return (
    <button
      onClick={onClick}
      className={`w-full rounded-2xl border border-slate-200/80 bg-white p-5 text-left shadow-soft transition hover:-translate-y-0.5 hover:shadow-lift ${onClick ? "cursor-pointer" : "cursor-default"}`}
    >
      <div className="flex items-start justify-between">
        <span className="text-[11px] font-bold uppercase tracking-[.12em] text-slate-400">
          {label}
        </span>
        <span
          className={`grid h-10 w-10 place-items-center rounded-xl ${tones[tone] || tones.green}`}
        >
          <Icon name={icon} />
        </span>
      </div>
      <div className="mt-3 text-[26px] font-bold tracking-tight text-ink">
        {value ?? "-"}
      </div>
      {change && <div className="mt-1 text-xs text-slate-400">{change}</div>}
    </button>
  );
}
const emptyVariantByIcon = {
  truck: "delivery",
  box: "parcel",
  bike: "rider",
  bag: "market",
  wallet: "earnings",
  bell: "updates",
  chart: "insights",
  file: "documents",
  users: "people",
  shield: "documents",
  search: "search",
  support: "support",
  mail: "messages",
  clock: "schedule",
  pin: "search",
};
const emptyVariantByTitle = [
  [/waybill|parcel/i, "parcel"],
  [/audit/i, "activity"],
  [/application|applicant/i, "documents"],
  [/earning|withdrawal|settlement|payout/i, "earnings"],
  [/maturity/i, "schedule"],
  [/account/i, "people"],
  [/page not found|not found/i, "search"],
];
const emptyKicker = {
  delivery: "READY WHEN YOU ARE",
  market: "MADE FOR YOUR DAY",
  earnings: "YOUR NEXT MILE",
  updates: "ALL CAUGHT UP",
  insights: "ROOM TO GROW",
  documents: "SAFE & SECURE",
  people: "YOUR LOCAL NETWORK",
  search: "NOTHING MATCHED",
  support: "HERE TO HELP",
  messages: "INBOX CLEAR",
  schedule: "TIME TO PLAN",
  offline: "CONNECTION CHECK",
  parcel: "A LITTLE ROOM TO MOVE",
  rider: "READY FOR THE NEXT ROUTE",
  activity: "A CLEAR PAPER TRAIL",
};
export function Empty({
  icon = "box",
  title = "Nothing here yet",
  description = "Your activity will appear here when it is available.",
  action,
  variant,
  compact = false,
  className = "",
}) {
  const titleVariant = emptyVariantByTitle.find(([pattern]) =>
    pattern.test(title || ""),
  )?.[1];
  const illustration =
    variant || titleVariant || emptyVariantByIcon[icon] || "parcel";
  return (
    <div
      className={`empty-state ${compact ? "is-compact" : ""} ${className}`}
      role="status"
    >
      <div className="empty-state-art">
        <EmptyIllustration variant={illustration} />
      </div>
      <div className="empty-state-copy">
        <p className="empty-state-kicker">
          {emptyKicker[illustration] || emptyKicker.parcel}
        </p>
        <h3>{title}</h3>
        <p>{description}</p>
      </div>
      {action && <div className="empty-state-action">{action}</div>}
    </div>
  );
}

export function ConnectionNotice() {
  const [isOnline, setIsOnline] = useState(
    () => typeof navigator === "undefined" || navigator.onLine,
  );
  const [requestFailed, setRequestFailed] = useState(false),
    [dismissed, setDismissed] = useState(false);
  useEffect(() => {
    const updateOnline = () => {
      const online = typeof navigator === "undefined" || navigator.onLine;
      setIsOnline(online);
      if (online) {
        setRequestFailed(false);
        setDismissed(false);
      }
    };
    const connectionFailed = () => {
      setRequestFailed(true);
      setDismissed(false);
    };
    const connectionRestored = () => {
      setRequestFailed(false);
      setDismissed(false);
    };
    window.addEventListener("online", updateOnline);
    window.addEventListener("offline", updateOnline);
    window.addEventListener("digitrans:network-error", connectionFailed);
    window.addEventListener("digitrans:network-restored", connectionRestored);
    return () => {
      window.removeEventListener("online", updateOnline);
      window.removeEventListener("offline", updateOnline);
      window.removeEventListener("digitrans:network-error", connectionFailed);
      window.removeEventListener(
        "digitrans:network-restored",
        connectionRestored,
      );
    };
  }, []);
  if ((isOnline && !requestFailed) || dismissed) return null;
  const offline = !isOnline;
  return (
    <aside className="connection-notice" role="status" aria-live="polite">
      <div className="connection-notice-art">
        <EmptyIllustration variant="offline" />
      </div>
      <div className="connection-notice-copy">
        <p>{offline ? "CONNECTION LOST" : "SERVICE CONNECTION"}</p>
        <h2>{offline ? "You’re offline." : "Can’t reach dispatch."}</h2>
        <span>
          {offline
            ? "Check your internet connection, then retry to load live DigiTrans updates."
            : "We can’t reach DigiTrans right now. Check your connection, then try again."}
        </span>
      </div>
      <button
        type="button"
        className="connection-notice-retry"
        onClick={() => window.location.reload()}
      >
        Try again
        <Icon name="refresh" size={14} />
      </button>
      <button
        type="button"
        className="connection-notice-close"
        onClick={() => setDismissed(true)}
        aria-label="Dismiss connection notice"
      >
        <Icon name="close" size={15} />
      </button>
    </aside>
  );
}
export function Loading({ label = "Loading your workspace…" }) {
  return (
    <div className="flex min-h-[280px] flex-col items-center justify-center gap-3 text-slate-500">
      <span className="h-8 w-8 animate-spin rounded-full border-[3px] border-brand-200 border-t-brand-700" />
      <span className="text-xs font-medium">{label}</span>
    </div>
  );
}
export function Toast({ toast, onClose }) {
  if (!toast) return null;
  const success = toast.type !== "error";
  return (
    <div
      className={`fixed bottom-5 right-5 z-[100] flex max-w-sm items-start gap-3 rounded-2xl border px-4 py-3.5 shadow-lift animate-float-in ${success ? "border-emerald-200 bg-white" : "border-rose-200 bg-white"}`}
      role="status"
    >
      <span
        className={`mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-full ${success ? "bg-emerald-50 text-emerald-700" : "bg-rose-50 text-rose-700"}`}
      >
        <Icon name={success ? "check" : "alert"} size={16} />
      </span>
      <div className="flex-1">
        <p className="text-sm font-semibold text-ink">
          {toast.title || (success ? "All set" : "Something went wrong")}
        </p>
        <p className="mt-0.5 text-xs leading-5 text-slate-500">
          {toast.message}
        </p>
      </div>
      <button
        className="text-slate-400 hover:text-slate-700"
        onClick={onClose}
        aria-label="Close notification"
      >
        <Icon name="close" size={16} />
      </button>
    </div>
  );
}
export function Modal({ title, description, onClose, children, wide = false }) {
  const dialogRef = useRef(null);
  const titleId = useId();
  // Parents usually pass an inline onClose, which is a new function on every
  // render. Read it through a ref so typing in a field never re-runs the
  // mount effect (which would steal focus back to the first control).
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const previous = document.activeElement;
    const dialog = dialogRef.current;
    const focusable = () => [
      ...(dialog?.querySelectorAll(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ) || []),
    ];
    const firstField = dialog?.querySelector(
      'input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled])',
    );
    (firstField || focusable()[0])?.focus();
    const keydown = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current?.();
      }
      if (event.key !== "Tab") return;
      const controls = focusable();
      if (!controls.length) return;
      const first = controls[0],
        last = controls.at(-1);
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", keydown);
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", keydown);
      document.body.style.overflow = "";
      previous?.focus?.();
    };
  }, []);
  return (
    <div
      className="fixed inset-0 z-[90] flex items-end justify-center bg-ink/45 p-0 backdrop-blur-sm sm:items-center sm:p-5"
      onMouseDown={(e) => e.target === e.currentTarget && onClose?.()}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={`max-h-[92vh] w-full overflow-auto rounded-t-3xl bg-white shadow-lift sm:rounded-3xl ${wide ? "max-w-2xl" : "max-w-lg"}`}
      >
        <div className="sticky top-0 z-10 flex items-start justify-between border-b border-slate-100 bg-white/95 px-5 py-4 backdrop-blur sm:px-7">
          <div>
            <h2 id={titleId} className="text-lg font-bold text-ink">
              {title}
            </h2>
            {description && (
              <p className="mt-1 text-xs text-slate-500">{description}</p>
            )}
          </div>
          <button
            className="grid h-9 w-9 place-items-center rounded-xl text-slate-400 hover:bg-slate-100 hover:text-ink"
            onClick={onClose}
            aria-label="Close"
          >
            <Icon name="close" />
          </button>
        </div>
        <div className="p-5 sm:p-7">{children}</div>
      </div>
    </div>
  );
}
export function Divider({ children }) {
  return (
    <div className="relative my-5 text-center">
      <span className="relative z-10 bg-white px-3 text-[10px] font-bold uppercase tracking-widest text-slate-400">
        {children}
      </span>
      <span className="absolute left-0 right-0 top-1/2 h-px bg-slate-100" />
    </div>
  );
}
export function PwaInstallPrompt({ active = false }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!active) {
      setOpen(false);
      return undefined;
    }
    const isIphone = /iPhone/i.test(
      typeof navigator === "undefined" ? "" : navigator.userAgent,
    );
    const isInstalled =
      typeof window !== "undefined" &&
      (window.navigator.standalone === true ||
        window.matchMedia?.("(display-mode: standalone)").matches);
    if (!isIphone || isInstalled) return undefined;
    let dismissed = false;
    try {
      dismissed =
        window.sessionStorage.getItem("digitrans:pwa-prompt-dismissed") === "1";
    } catch {}
    if (dismissed) return undefined;
    const timer = window.setTimeout(() => setOpen(true), 5000);
    return () => window.clearTimeout(timer);
  }, [active]);
  const dismiss = () => {
    try {
      window.sessionStorage.setItem("digitrans:pwa-prompt-dismissed", "1");
    } catch {}
    setOpen(false);
  };
  if (!open) return null;
  return (
    <Modal
      title="Install DigiTrans"
      description="Keep your logistics workspace one tap away on your iPhone."
      onClose={dismiss}
    >
      <div className="space-y-5">
        <p className="text-sm leading-6 text-slate-600">
          Add DigiTrans to your Home Screen for a faster, app-like experience
          and easy access to your dashboard.
        </p>
        <ol className="space-y-3.5">
          {[
            [
              "Tap the Share button",
              "It is the square with an upward arrow at the bottom of Safari.",
            ],
            [
              "Choose “Add to Home Screen”",
              "Scroll through the share options if you do not see it immediately.",
            ],
            [
              "Tap Add",
              "DigiTrans will appear on your Home Screen like an app.",
            ],
          ].map(([title, description], index) => (
            <li key={title} className="flex gap-3">
              <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-cyan/10 text-xs font-bold text-cyan">
                {index + 1}
              </span>
              <div>
                <p className="text-sm font-semibold text-ink">{title}</p>
                <p className="mt-0.5 text-xs leading-5 text-slate-500">
                  {description}
                </p>
              </div>
            </li>
          ))}
        </ol>
        <button
          type="button"
          onClick={dismiss}
          className="w-full rounded-xl bg-cyan px-5 py-3 text-sm font-semibold text-white shadow-sm transition hover:bg-cyan-600"
        >
          Got it
        </button>
      </div>
    </Modal>
  );
}
