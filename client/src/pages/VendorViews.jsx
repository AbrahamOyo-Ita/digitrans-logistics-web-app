import React, { useEffect, useState } from "react";
import { api, money, date, statusLabel } from "../lib/api";
import { useApiData } from "../lib/hooks";
import Icon from "../components/Icon";
import {
  Badge,
  Button,
  Card,
  Empty,
  Field,
  Input,
  Loading,
  PageTitle,
  Select,
  Textarea,
  StatCard,
} from "../components/UI";
import { downloadCsv } from "../lib/csv";
import { DeliveryList } from "./CustomerViews";
import { koboToNaira } from "../../../shared/money.js";

export function VendorOverview({ navigate, showToast }) {
  const { data, loading, error, reload } = useApiData("/vendor/dashboard");
  if (loading) return <Loading />;
  if (error)
    return (
      <Card>
        <p className="text-sm text-rose-600">{error}</p>
      </Card>
    );
  const c = data?.counts || {},
    v = data?.vendor || {};
  return (
    <>
      <PageTitle
        eyebrow="Business workspace"
        title={`Welcome, ${v.business_name || "business partner"}.`}
        description="Your delivery requests, fulfilment and service history stay attached to your business."
        action={
          <Button onClick={() => navigate("/vendor/booking")} icon="plus">
            New delivery
          </Button>
        }
      />
      <Card className="mb-5 flex flex-col gap-4 bg-brand-950 text-white sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-3">
          <span className="grid h-12 w-12 place-items-center rounded-2xl bg-white/10 text-gold-300">
            <Icon name="chart" />
          </span>
          <div>
            <p className="text-[9px] font-bold uppercase tracking-widest text-white/45">
              Business verification
            </p>
            <div className="mt-1 flex items-center gap-2">
              <p className="text-sm font-bold">{v.business_name}</p>
              <Badge status={v.approval_status} />
            </div>
          </div>
        </div>
        {v.approval_status !== "approved" && (
          <div className="flex flex-wrap items-center gap-3">
            <p className="max-w-lg text-xs leading-5 text-white/60">
              Delivery requests become available after operations approves the
              business profile and required documents.
            </p>
            <Button
              size="sm"
              variant="gold"
              onClick={() => navigate("/vendor/documents")}
            >
              Business documents
            </Button>
          </div>
        )}
      </Card>
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        <StatCard
          label="Active deliveries"
          value={c.active || 0}
          icon="truck"
          tone="blue"
        />
        <StatCard
          label="Awaiting assignment"
          value={c.awaiting || 0}
          icon="clock"
          tone="gold"
        />
        <StatCard
          label="Completed deliveries"
          value={c.completed || 0}
          icon="check"
        />
      </div>
      <Card className="mt-6">
        <div className="mb-4 flex items-center justify-between">
          <div>
            <h2 className="text-sm font-bold text-ink">Recent activity</h2>
            <p className="mt-1 text-[10px] text-slate-400">
              Only records linked to your business.
            </p>
          </div>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => navigate("/vendor/deliveries")}
          >
            View all
          </Button>
        </div>
        {data?.recent?.length ? (
          <div className="space-y-2">
            {data.recent.map((d) => (
              <button
                key={d.id}
                type="button"
                onClick={() =>
                  navigate(
                    `/vendor/deliveries?focus=${encodeURIComponent(d.id)}`,
                  )
                }
                className="flex w-full items-center justify-between gap-3 rounded-xl bg-slate-50 p-3 text-left transition hover:bg-slate-100"
              >
                <div>
                  <p className="text-xs font-bold text-ink">{d.reference}</p>
                  <p className="mt-1 truncate text-[10px] text-slate-500">
                    {d.pickup_address} → {d.dropoff_address}
                  </p>
                </div>
                <div className="flex items-center gap-3">
                  <Badge status={d.status} />
                  <span className="text-xs font-bold text-ink">
                    {money(d.fee)}
                  </span>
                </div>
              </button>
            ))}
          </div>
        ) : (
          <Empty
            icon="truck"
            title="No deliveries yet"
            description="Create your first business delivery request."
            action={
              <Button size="sm" onClick={() => navigate("/vendor/booking")}>
                Create request
              </Button>
            }
          />
        )}
      </Card>
    </>
  );
}
export function VendorProfile({ showToast }) {
  const [data, setData] = useState(null),
    [loading, setLoading] = useState(true),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  useEffect(() => {
    api("/vendor/profile")
      .then((d) => setData(d.profile))
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, []);
  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    const f = Object.fromEntries(new FormData(e.currentTarget));
    try {
      await api("/vendor/profile", { method: "PATCH", body: f });
      showToast?.({
        title: "Business profile saved",
        message: "Your information is ready for review.",
      });
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  if (loading) return <Loading />;
  const p = data || {};
  return (
    <>
      <PageTitle
        eyebrow="Business profile"
        title="Your business details"
        description="Keep the profile information that operations and delivery teams use up to date."
      />
      <div className="grid max-w-4xl gap-5 lg:grid-cols-[.7fr_1.3fr]">
        <Card className="bg-brand-950 text-white">
          <span className="grid h-12 w-12 place-items-center rounded-2xl bg-white/10 text-gold-300">
            <Icon name="chart" />
          </span>
          <p className="mt-5 text-lg font-bold">{p.business_name}</p>
          <p className="mt-1 text-xs text-white/55">
            {p.category || "Business account"}
          </p>
          <div className="mt-5 border-t border-white/10 pt-4">
            <p className="text-[9px] uppercase tracking-widest text-white/45">
              Verification
            </p>
            <div className="mt-2">
              <Badge status={p.approval_status} />
            </div>
            <p className="mt-3 text-[10px] leading-5 text-white/55">
              Upload business records in the Business documents section.
            </p>
          </div>
        </Card>
        <Card>
          <form onSubmit={save} className="space-y-4">
            <Field label="Business name" required>
              <Input
                name="businessName"
                defaultValue={p.business_name}
                required
              />
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Business category">
                <Select name="category" defaultValue={p.category}>
                  <option>Restaurant</option>
                  <option>Eatery</option>
                  <option>Snack shop</option>
                  <option>Laundry</option>
                  <option>Pharmacy</option>
                  <option>Grocery store</option>
                  <option>Approved retailer</option>
                  <option>Other</option>
                </Select>
              </Field>
              <Field label="Contact person" required>
                <Input
                  name="contactPerson"
                  defaultValue={p.contact_person}
                  required
                />
              </Field>
            </div>
            <Field label="Business address" required>
              <Input
                name="businessAddress"
                defaultValue={p.business_address}
                required
              />
            </Field>
            <Field label="Service location">
              <Input
                name="serviceLocation"
                defaultValue={p.service_location}
                placeholder="Areas you serve"
              />
            </Field>
            <Field label="Business description">
              <Textarea
                name="description"
                defaultValue={p.description}
                maxLength={1000}
              />
            </Field>
            <Field label="Operating hours">
              <Input
                name="operatingHours"
                defaultValue={p.operating_hours}
                placeholder="e.g. Mon–Sat, 8am–8pm"
              />
            </Field>
            {error && <p className="text-xs text-rose-600">{error}</p>}
            <Button type="submit" loading={busy}>
              Save business profile
            </Button>
          </form>
        </Card>
      </div>
    </>
  );
}

const parseBulkRows = (value) => {
  const lines = String(value || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.map((line, index) => {
    const [
      pickupAddress,
      dropoffAddress,
      pickupZone,
      dropoffZone,
      recipientName,
      recipientPhone,
      packageDescription,
    ] = line.split(",").map((cell) => cell.trim());
    if (
      [
        pickupAddress,
        dropoffAddress,
        pickupZone,
        dropoffZone,
        recipientName,
        recipientPhone,
        packageDescription,
      ].some((cell) => !cell)
    )
      throw new Error(
        `Row ${index + 1} needs all seven comma-separated fields.`,
      );
    return {
      pickupAddress,
      dropoffAddress,
      pickupZone,
      dropoffZone,
      recipientName,
      recipientPhone,
      packageDescription,
      packageCategory: "Business parcel",
      deliveryMethod: "motorcycle",
      timing: "now",
      declaredValue: 0,
      instructions: "Vendor bulk dispatch",
    };
  });
};
export function VendorBulk({ showToast }) {
  const [rows, setRows] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [result, setResult] = useState(null),
    [month, setMonth] = useState(new Date().toISOString().slice(0, 7));
  const submit = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const deliveries = parseBulkRows(rows);
      const response = await api("/vendor/bulk-deliveries", {
        method: "POST",
        body: { idempotencyKey: crypto.randomUUID(), deliveries },
      });
      setResult(response);
      setRows("");
      showToast?.({
        title: "Bulk dispatch created",
        message: `${response.batch.deliveryCount} deliveries · ${response.batch.reference}`,
      });
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  const statement = async () => {
    setBusy(true);
    setError("");
    try {
      const response = await api(`/vendor/statements/${month}`);
      const statementRows = response.deliveries.map((delivery) => ({
        ...delivery,
        feeNaira: koboToNaira(delivery.fee),
      }));
      downloadCsv(`digitrans-vendor-statement-${month}.csv`, statementRows, [
        { key: "reference", label: "Reference" },
        { key: "recipient_name", label: "Recipient" },
        { key: "pickup_address", label: "Pickup" },
        { key: "dropoff_address", label: "Destination" },
        { key: "status", label: "Status" },
        { key: "feeNaira", label: "Fee (NGN)" },
        { key: "payment_status", label: "Payment status" },
        { key: "created_at", label: "Created" },
      ]);
      showToast?.({
        title: "Statement downloaded",
        message: `${response.statement.deliveryCount} deliveries · ${response.statement.totalLabel}`,
      });
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <PageTitle
        eyebrow="Business operations"
        title="Bulk deliveries & monthly billing"
        description="Create up to 50 dispatches atomically, or export a month-end billing statement."
      />
      <div className="grid gap-5 xl:grid-cols-[1.2fr_.8fr]">
        <Card>
          <h2 className="text-sm font-bold text-ink">
            Create a delivery batch
          </h2>
          <p className="mt-1 text-xs leading-5 text-slate-500">
            One delivery per line: pickup address, destination address, pickup
            service area, destination service area, recipient name, recipient
            phone, parcel description.
          </p>
          <form onSubmit={submit} className="mt-4 space-y-4">
            <Field label="Comma-separated deliveries" required>
              <Textarea
                value={rows}
                onChange={(e) => setRows(e.target.value)}
                required
                rows={10}
                placeholder="14 Marian Road, UNICAL Gate, Marian, UNICAL, Ada Edem, +2348012345678, 2 sealed food packs"
              />
            </Field>
            {error && <p className="text-xs text-rose-600">{error}</p>}
            <Button type="submit" loading={busy} disabled={!rows.trim()}>
              Validate and create batch
            </Button>
          </form>
          {result && (
            <p className="mt-4 rounded-xl bg-emerald-50 p-3 text-xs font-semibold text-emerald-800">
              Batch {result.batch.reference} created with{" "}
              {result.batch.deliveryCount} deliveries.
            </p>
          )}
        </Card>
        <Card>
          <h2 className="text-sm font-bold text-ink">Monthly statement</h2>
          <p className="mt-1 text-xs leading-5 text-slate-500">
            Download a scoped statement containing only this business account’s
            deliveries.
          </p>
          <div className="mt-4 space-y-3">
            <Field label="Statement month">
              <Input
                type="month"
                value={month}
                onChange={(e) => setMonth(e.target.value)}
              />
            </Field>
            <Button
              variant="outline"
              className="w-full"
              loading={busy}
              onClick={statement}
            >
              Download billing statement
            </Button>
          </div>
        </Card>
      </div>
    </>
  );
}

const STAFF_ROLE_LABELS = {
  manager: "Manager",
  dispatcher: "Dispatcher",
  viewer: "Viewer",
};

export function VendorTeam({ showToast }) {
  const { data, loading, error, reload } = useApiData("/vendor/staff");
  const [form, setForm] = useState({ fullName: "", email: "", role: "dispatcher" });
  const [busy, setBusy] = useState("");
  const staff = data?.staff || [],
    roles = data?.roles || {};
  const send = async (body, key = "invite") => {
    setBusy(key);
    try {
      const out = await api("/vendor/staff", { method: "POST", body });
      showToast?.({
        type: out.emailSent ? undefined : "error",
        title: out.emailSent ? "Invitation sent" : "Invitation saved",
        message:
          out.message ||
          (out.debugInviteUrl ? `Dev link: ${out.debugInviteUrl}` : body.email),
      });
      if (key === "invite") setForm({ fullName: "", email: "", role: "dispatcher" });
      reload();
    } catch (e) {
      showToast?.({ type: "error", message: e.message });
    } finally {
      setBusy("");
    }
  };
  const update = async (member, body) => {
    if (
      body.status === "revoked" &&
      !window.confirm(`Remove ${member.full_name}'s access to this business account?`)
    )
      return;
    setBusy(member.id);
    try {
      await api(`/vendor/staff/${member.id}`, { method: "PATCH", body });
      showToast?.({
        title: body.status === "revoked" ? "Access removed" : "Role updated",
        message: member.email,
      });
      reload();
    } catch (e) {
      showToast?.({ type: "error", message: e.message });
    } finally {
      setBusy("");
    }
  };
  return (
    <>
      <PageTitle
        eyebrow="Team"
        title="Staff logins"
        description="Give your staff their own sign-in. Everyone works inside this business account; every action is recorded under the person who did it."
      />
      <Card className="mb-4">
        <form
          className="grid gap-3 sm:grid-cols-2 xl:grid-cols-[1fr_1fr_14rem_auto] xl:items-end"
          onSubmit={(e) => {
            e.preventDefault();
            send(form);
          }}
        >
          <Field label="Full name" required>
            <Input
              value={form.fullName}
              onChange={(e) => setForm({ ...form, fullName: e.target.value })}
              minLength={2}
              maxLength={100}
              required
            />
          </Field>
          <Field label="Work email" required>
            <Input
              type="email"
              value={form.email}
              onChange={(e) => setForm({ ...form, email: e.target.value })}
              required
            />
          </Field>
          <Field label="Role">
            <Select
              value={form.role}
              onChange={(e) => setForm({ ...form, role: e.target.value })}
            >
              {Object.keys(STAFF_ROLE_LABELS).map((r) => (
                <option key={r} value={r}>
                  {STAFF_ROLE_LABELS[r]}
                </option>
              ))}
            </Select>
          </Field>
          <Button type="submit" icon="plus" loading={busy === "invite"}>
            Send invite
          </Button>
        </form>
        {roles[form.role] && (
          <p className="mt-2 text-[10px] text-slate-400">{roles[form.role]}</p>
        )}
      </Card>
      {loading ? (
        <Loading />
      ) : error ? (
        <p className="text-sm text-rose-600">{error}</p>
      ) : !staff.length ? (
        <Empty icon="user" title="No staff yet" description="Invite a dispatcher or manager to share the work." />
      ) : (
        <div className="space-y-3">
          {staff.map((m) => (
            <Card key={m.id} padding="p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <p className="text-sm font-bold text-ink">{m.full_name}</p>
                  <p className="mt-1 text-[10px] text-slate-400">
                    {m.email} ·{" "}
                    {m.status === "active"
                      ? `joined ${date(m.accepted_at)}`
                      : m.status === "invited"
                        ? `invited ${date(m.created_at)}`
                        : "access removed"}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge status={m.status} />
                  {m.status !== "revoked" ? (
                    <Select
                      aria-label={`Role for ${m.full_name}`}
                      value={m.role}
                      disabled={busy === m.id}
                      onChange={(e) => update(m, { role: e.target.value })}
                    >
                      {Object.keys(STAFF_ROLE_LABELS).map((r) => (
                        <option key={r} value={r}>
                          {STAFF_ROLE_LABELS[r]}
                        </option>
                      ))}
                    </Select>
                  ) : (
                    <span className="text-xs text-slate-500">{STAFF_ROLE_LABELS[m.role]}</span>
                  )}
                  {m.status !== "active" && (
                    <Button
                      size="sm"
                      variant="outline"
                      loading={busy === `resend-${m.id}`}
                      onClick={() =>
                        send({ fullName: m.full_name, email: m.email, role: m.role }, `resend-${m.id}`)
                      }
                    >
                      {m.status === "revoked" ? "Invite again" : "Resend"}
                    </Button>
                  )}
                  {m.status !== "revoked" && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy === m.id}
                      onClick={() => update(m, { status: "revoked" })}
                    >
                      Remove
                    </Button>
                  )}
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}
    </>
  );
}
