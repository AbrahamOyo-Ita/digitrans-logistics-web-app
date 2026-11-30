import React, { useEffect, useState } from "react";
import { api, money, date, statusLabel } from "../lib/api";
import { useApiData } from "../lib/hooks";
import { downloadCsv } from "../lib/csv";
import { focusRecordElement } from "../lib/focus-record";
import { workspacePath } from "../../../shared/workspace-links.js";
import Icon from "../components/Icon";
import {
  Badge,
  Button,
  Card,
  Empty,
  Field,
  Input,
  Loading,
  Modal,
  PageTitle,
  Select,
  Textarea,
  StatCard,
} from "../components/UI";
import { koboToNaira } from "../../../shared/money.js";

const applicationColumns = [
  { key: "reference", label: "Reference" },
  { key: "opportunity_title", label: "Opportunity" },
  { key: "amount", label: "Amount (NGN)" },
  { key: "duration_months", label: "Duration (months)" },
  { key: "status", label: "Status" },
  { key: "created_at", label: "Applied at" },
];

function ApplyModal({ opportunity, onClose, showToast }) {
  const [amount, setAmount] = useState(""),
    [terms, setTerms] = useState(false),
    [risk, setRisk] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const minimum = koboToNaira(opportunity.min_investment);
  const maximum = opportunity.max_investment
    ? koboToNaira(opportunity.max_investment)
    : "";
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const out = await api("/investor/applications", {
        method: "POST",
        body: {
          opportunityId: opportunity.id,
          amount: Number(amount),
          acceptedTerms: terms,
          acceptedRisk: risk,
        },
      });
      showToast?.({
        title: "Application submitted",
        message: `Reference ${out.reference}`,
      });
      onClose();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title="Apply to this opportunity"
      description="Review the approved terms and disclosure. Application and funding are separate steps."
      onClose={onClose}
      wide
    >
      <div className="rounded-xl bg-brand-50 p-4">
        <p className="text-sm font-bold text-ink">{opportunity.title}</p>
        <p className="mt-1 text-xs leading-5 text-slate-600">
          {opportunity.description}
        </p>
        <p className="mt-3 text-[10px] text-slate-500">
          Minimum {money(opportunity.min_investment)} ·{" "}
          {opportunity.duration_months} months · Capacity subject to
          availability
        </p>
      </div>
      <form onSubmit={submit} className="mt-4 space-y-4">
        <Field label="Investment amount (₦)" required>
          <Input
            type="number"
            required
            min={minimum}
            max={maximum}
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder={`${minimum}`}
          />
        </Field>
        {opportunity.projected_return_pct != null && (
          <div className="rounded-xl border border-gold-100 bg-gold-50 p-3 text-xs leading-5 text-slate-600">
            Projected figures are estimates only. The opportunity lists a
            projected rate of{" "}
            <strong>{opportunity.projected_return_pct}%</strong>; it is not a
            guarantee of earnings or payout.
          </div>
        )}
        <div className="max-h-32 overflow-auto rounded-xl border border-slate-200 bg-slate-50 p-3 text-[10px] leading-5 text-slate-600">
          <p className="font-bold text-ink">Risk disclosure</p>
          <p className="mt-1">
            {opportunity.risk_disclosure ||
              "Review the opportunity agreement and all associated risks."}
          </p>
          <p className="mt-2">{opportunity.return_structure}</p>
        </div>
        <label className="flex items-start gap-2 text-xs leading-5 text-slate-600">
          <input
            type="checkbox"
            checked={terms}
            onChange={(e) => setTerms(e.target.checked)}
            className="mt-1 accent-[#214c32]"
          />
          I have reviewed the opportunity agreement (
          {opportunity.agreement_doc || "current terms"}) and accept it for this
          application.
        </label>
        <label className="flex items-start gap-2 text-xs leading-5 text-slate-600">
          <input
            type="checkbox"
            checked={risk}
            onChange={(e) => setRisk(e.target.checked)}
            className="mt-1 accent-[#214c32]"
          />
          I understand the investment risk disclosure and that projected
          earnings are not guaranteed.
        </label>
        {error && <p className="text-xs text-rose-600">{error}</p>}
        <Button
          type="submit"
          disabled={!terms || !risk}
          loading={busy}
          className="w-full"
        >
          Submit application
        </Button>
      </form>
    </Modal>
  );
}

export function InvestorOverview({ navigate, locationSearch = "" }) {
  const focusId = new URLSearchParams(locationSearch).get("focus") || "";
  const { data, loading, error, reload } = useApiData("/investor/dashboard");
  useEffect(() => {
    if (focusId && !loading && data) focusRecordElement(focusId);
  }, [focusId, loading, data]);
  if (loading) return <Loading />;
  if (error)
    return (
      <Card>
        <p className="text-sm text-rose-600">{error}</p>
      </Card>
    );
  const s = data?.stats || {};
  return (
    <>
      <PageTitle
        eyebrow="Investor workspace"
        title="Your investment overview"
        description="Applications, approved opportunities and verified investment records in one place."
        action={
          <Button
            onClick={() => navigate("/investor/opportunities")}
            icon="arrow"
          >
            Explore opportunities
          </Button>
        }
      />
      {data.verificationStatus !== "approved" && (
        <Card className="mb-5 border-gold-200 bg-gold-50">
          <div className="flex items-start gap-3">
            <span className="grid h-9 w-9 place-items-center rounded-xl bg-gold-100 text-gold-700">
              <Icon name="shield" />
            </span>
            <div>
              <p className="text-sm font-bold text-ink">
                Investor verification {data.verificationStatus}
              </p>
              <p className="mt-1 text-xs leading-5 text-slate-600">
                Submit your profile and identity document before applying to
                opportunities.
              </p>
              <button
                onClick={() => navigate("/investor/profile")}
                className="mt-2 text-xs font-bold text-brand-700"
              >
                Complete verification →
              </button>
            </div>
          </div>
        </Card>
      )}
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard
          label="Invested capital"
          value={money(s.principal)}
          icon="wallet"
        />
        <StatCard
          label="Active investments"
          value={s.active || 0}
          icon="chart"
          tone="blue"
        />
        <StatCard
          label="Projected earnings"
          value={money(s.projected)}
          icon="spark"
          tone="gold"
          change="Estimates only - not actual earnings"
        />
        <StatCard
          label="Verified actual earnings"
          value={money(s.actual)}
          icon="check"
          tone="green"
        />
      </div>
      <div className="mt-6 grid gap-5 lg:grid-cols-[1.1fr_.9fr]">
        <Card>
          <div className="mb-4 flex items-center justify-between">
            <div>
              <h2 className="text-sm font-bold text-ink">Investment history</h2>
              <p className="mt-1 text-[10px] text-slate-400">
                Projected and actual figures stay separate.
              </p>
            </div>
            <Button variant="ghost" size="sm" icon="refresh" onClick={reload}>
              Refresh
            </Button>
          </div>
          {data.investments?.length ? (
            <div className="space-y-3">
              {data.investments.map((i) => (
                <div
                  key={i.id}
                  data-record-id={i.id}
                  className="rounded-xl border border-slate-200 p-4"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <p className="text-sm font-bold text-ink">
                        {i.opportunity_title}
                      </p>
                      <p className="mt-1 text-[10px] text-slate-400">
                        Started {date(i.start_date)} · Matures{" "}
                        {date(i.maturity_date)}
                      </p>
                    </div>
                    <Badge status={i.status} />
                  </div>
                  <div className="mt-3 grid grid-cols-3 gap-2">
                    <div>
                      <p className="text-[9px] text-slate-400">Principal</p>
                      <p className="mt-1 text-xs font-bold text-ink">
                        {money(i.principal)}
                      </p>
                    </div>
                    <div>
                      <p className="text-[9px] text-slate-400">Projected</p>
                      <p className="mt-1 text-xs font-bold text-gold-700">
                        {money(i.projected_earnings)}
                      </p>
                    </div>
                    <div>
                      <p className="text-[9px] text-slate-400">Actual</p>
                      <p className="mt-1 text-xs font-bold text-emerald-700">
                        {money(i.actual_earnings)}
                      </p>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <Empty
              icon="chart"
              title="No active investments"
              description="When an approved application is funded, investment details will appear here."
            />
          )}
        </Card>
        <Card>
          <h2 className="text-sm font-bold text-ink">Recent applications</h2>
          <div className="mt-4 space-y-3">
            {data.applications?.length ? (
              data.applications.map((a) => (
                <div
                  key={a.id}
                  data-record-id={a.id}
                  className="flex items-center justify-between gap-3 rounded-xl bg-slate-50 p-3"
                >
                  <div>
                    <p className="text-xs font-bold text-ink">
                      {a.opportunity_title}
                    </p>
                    <p className="mt-1 text-[10px] text-slate-400">
                      {a.reference} · {money(a.amount)}
                    </p>
                  </div>
                  <div className="flex flex-col items-end gap-2">
                    <Badge status={a.status} />
                    {a.status === "approved" && (
                      <button
                        onClick={async () => {
                          try {
                            const d = await api("/payments/initiate", {
                              method: "POST",
                              body: {
                                serviceType: "investment",
                                recordId: a.id,
                              },
                            });
                            window.location.href = d.authorizationUrl;
                          } catch (e) {
                            alert(e.message);
                          }
                        }}
                        className="text-[10px] font-bold text-brand-700"
                      >
                        Fund application →
                      </button>
                    )}
                  </div>
                </div>
              ))
            ) : (
              <p className="text-xs text-slate-400">
                Your applications will be listed here.
              </p>
            )}
          </div>
          <Button
            variant="outline"
            size="sm"
            className="mt-5 w-full"
            onClick={() => navigate("/investor/applications")}
          >
            View all applications
          </Button>
        </Card>
      </div>
    </>
  );
}

export function OpportunitiesView({ showToast }) {
  const { data, loading, error, reload } = useApiData("/opportunities");
  const [selected, setSelected] = useState(null),
    [profile, setProfile] = useState(null);
  useEffect(() => {
    api("/investor/profile")
      .then((d) => setProfile(d.profile))
      .catch(() => {});
  }, []);
  const [opsData, setOpsData] = useState(null);
  const [isManager, setIsManager] = useState(false);
  useEffect(() => {
    api("/ops/opportunities")
      .then((d) => {
        setOpsData(d.opportunities);
        setIsManager(true);
      })
      .catch(() => {});
  }, []);
  return (
    <>
      <PageTitle
        eyebrow="Opportunities"
        title={isManager ? "Investment opportunities" : "Explore opportunities"}
        description={
          isManager
            ? "Draft opportunities are visible only to authorised investment staff. Publishing requires the separate Super Administrator approval."
            : "Only approved opportunities are shown. Read the risk disclosures and agreement before applying."
        }
        action={
          isManager && (
            <Button
              onClick={() =>
                window.dispatchEvent(new Event("create-opportunity"))
              }
              icon="plus"
            >
              New opportunity
            </Button>
          )
        }
      />
      {loading ? (
        <Loading />
      ) : error ? (
        <Card>
          <p className="text-sm text-rose-600">{error}</p>
        </Card>
      ) : !data?.opportunities?.length ? (
        <Empty
          icon="chart"
          title="No published opportunities"
          description="Approved investment opportunities will appear here when available."
        />
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          {data.opportunities.map((o) => (
            <Card key={o.id} className="relative overflow-hidden">
              <div className="absolute -right-12 -top-12 h-36 w-36 rounded-full bg-brand-50" />
              <div className="relative flex items-start justify-between gap-4">
                <span className="grid h-12 w-12 place-items-center rounded-2xl bg-brand-50 text-brand-700">
                  <Icon name="chart" />
                </span>
                <Badge status={o.status} />
              </div>
              <p className="relative mt-4 text-[9px] font-bold uppercase tracking-widest text-brand-700">
                {o.category} · {o.duration_months} months
              </p>
              <h2 className="relative mt-1 text-lg font-bold text-ink">
                {o.title}
              </h2>
              <p className="relative mt-2 line-clamp-3 text-xs leading-6 text-slate-500">
                {o.description}
              </p>
              <div className="relative mt-5 grid grid-cols-3 gap-2 rounded-xl bg-slate-50 p-3">
                <div>
                  <p className="text-[9px] text-slate-400">Minimum</p>
                  <p className="mt-1 text-xs font-bold text-ink">
                    {money(o.min_investment)}
                  </p>
                </div>
                <div>
                  <p className="text-[9px] text-slate-400">Term</p>
                  <p className="mt-1 text-xs font-bold text-ink">
                    {o.duration_months} mo.
                  </p>
                </div>
                <div>
                  <p className="text-[9px] text-slate-400">Closing</p>
                  <p className="mt-1 text-xs font-bold text-ink">
                    {date(o.closing_date)}
                  </p>
                </div>
              </div>
              <div className="relative mt-4 flex flex-col gap-3 border-t border-slate-100 pt-4 sm:flex-row sm:items-center sm:justify-between">
                <p className="max-w-xs text-[10px] leading-4 text-slate-400">
                  Projected outcomes are illustrative. Investment involves risk.
                </p>
                <Button size="sm" onClick={() => setSelected(o)}>
                  Review & apply
                </Button>
              </div>
            </Card>
          ))}
        </div>
      )}
      {selected && (
        <ApplyModal
          opportunity={selected}
          onClose={() => setSelected(null)}
          showToast={showToast}
        />
      )}
    </>
  );
}

export function InvestorApplications({
  showToast,
  navigate,
  locationSearch = "",
}) {
  const focusId = new URLSearchParams(locationSearch).get("focus") || "";
  const { data, loading, error, reload } = useApiData("/investor/dashboard");
  const applications = data?.applications || [];
  useEffect(() => {
    if (focusId && !loading && applications.some((a) => a.id === focusId))
      focusRecordElement(focusId);
  }, [focusId, loading, applications]);
  const fund = async (a) => {
    try {
      const d = await api("/payments/initiate", {
        method: "POST",
        body: { serviceType: "investment", recordId: a.id },
      });
      window.location.href = d.authorizationUrl;
    } catch (e) {
      showToast?.({ type: "error", message: e.message });
    }
  };
  return (
    <>
      <PageTitle
        eyebrow="Your applications"
        title="Investment applications"
        description="Track review status, agreement acceptance and funding confirmation."
        action={
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              icon="download"
              disabled={loading || !applications.length}
              onClick={() =>
                downloadCsv(
                  "digitrans-investment-applications.csv",
                  applications,
                  applicationColumns,
                )
              }
            >
              Download CSV
            </Button>
            <Button variant="outline" icon="refresh" onClick={reload}>
              Refresh
            </Button>
          </div>
        }
      />
      {loading ? (
        <Loading />
      ) : error ? (
        <p className="text-sm text-rose-600">{error}</p>
      ) : !applications.length ? (
        <Empty
          icon="file"
          title="No applications yet"
          description="Approved opportunities will appear in the portal when they are available."
        />
      ) : (
        <div className="space-y-3">
          {applications.map((a) => (
            <Card key={a.id} data-record-id={a.id} padding="p-4 sm:p-5">
              <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-sm font-bold text-ink">
                      {a.opportunity_title}
                    </p>
                    <Badge status={a.status} />
                  </div>
                  <p className="mt-1 text-[10px] text-slate-400">
                    {a.reference} · Applied {date(a.created_at)} ·{" "}
                    {a.duration_months} months
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <p className="text-sm font-bold text-ink">
                    {money(a.amount)}
                  </p>
                  {a.status === "approved" && (
                    <Button size="sm" onClick={() => fund(a)}>
                      Continue to funding
                    </Button>
                  )}
                  {navigate && (
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="support"
                      onClick={() =>
                        navigate(
                          workspacePath("investor", "support", {
                            relatedId: a.reference || a.id,
                            category: "investment",
                          }),
                        )
                      }
                    >
                      Get help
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

export function InvestorProfile({ user, showToast }) {
  const [data, setData] = useState(null),
    [loading, setLoading] = useState(true),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  useEffect(() => {
    api("/investor/profile")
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
      await api("/investor/profile", { method: "PATCH", body: f });
      showToast?.({
        title: "Verification details saved",
        message: "Upload an identity document for review.",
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
        eyebrow="Investor verification"
        title="Investor profile"
        description="Keep your identity and address details accurate. Your document files are restricted to authorised reviewers."
      />
      <Card className="max-w-3xl">
        <div className="mb-5 flex items-center justify-between">
          <div>
            <p className="text-sm font-bold text-ink">Verification status</p>
            <p className="mt-1 text-xs text-slate-500">
              {statusLabel(p.verification_status || "pending")}
            </p>
          </div>
          <Badge status={p.verification_status} />
        </div>
        <form onSubmit={save} className="space-y-4">
          <Field label="Residential address" required>
            <Textarea name="address" required defaultValue={p.address || ""} />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Identity document type" required>
              <Select name="idType" required defaultValue={p.id_type || ""}>
                <option value="">Choose…</option>
                <option value="national_id">National ID</option>
                <option value="passport">International passport</option>
                <option value="drivers_license">Driver’s licence</option>
                <option value="voter_id">Voter ID</option>
              </Select>
            </Field>
            <Field
              label="Document number"
              hint={
                p.id_number
                  ? "A document number is already saved. Leave blank to keep it unchanged."
                  : "Stored privately; only the final four digits are displayed in your profile."
              }
              required={!p.id_number}
            >
              <Input
                name="idNumber"
                required={!p.id_number}
                minLength={p.id_number ? 0 : 5}
                maxLength={40}
                placeholder={p.id_number || "ID number"}
              />
            </Field>
          </div>
          <p className="rounded-xl bg-amber-50 p-3 text-[10px] leading-5 text-amber-900">
            Investment eligibility and opportunity availability are subject to
            applicable legal and regulatory review. This workspace does not
            guarantee returns.
          </p>
          {error && <p className="text-xs text-rose-600">{error}</p>}
          <div className="flex justify-end">
            <Button type="submit" loading={busy}>
              Save verification details
            </Button>
          </div>
        </form>
      </Card>
    </>
  );
}

export function InvestorWithdrawals({
  showToast,
  navigate,
  locationSearch = "",
}) {
  const focusId = new URLSearchParams(locationSearch).get("focus") || "";
  const { data, loading, error, reload } = useApiData("/investor/dashboard");
  const [busy, setBusy] = useState(false),
    [err, setErr] = useState(""),
    [amounts, setAmounts] = useState({}),
    [investment, setInvestment] = useState("");
  useEffect(() => {
    if (focusId && !loading && data) focusRecordElement(focusId);
  }, [focusId, loading, data]);
  const eligible = (data?.investments || []).filter(
    (i) =>
      i.maturity_date &&
      new Date(i.maturity_date) <= new Date() &&
      ![
        "closed",
        "paid",
        "under_withdrawal_review",
        "withdrawal_processing",
      ].includes(i.status),
  );
  const withdrawals = data?.withdrawals || [];
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setErr("");
    try {
      const out = await api("/investor/withdrawals", {
        method: "POST",
        body: { investmentId: investment, amount: Number(amounts[investment]) },
      });
      showToast?.({ title: "Withdrawal submitted", message: out.reference });
      setInvestment("");
      reload();
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <PageTitle
        eyebrow="Investment activity"
        title="Withdrawals & maturity"
        description="Maturity eligibility depends on the approved agreement. A request is reviewed and reconciled before payment."
      />
      {loading ? (
        <Loading />
      ) : error ? (
        <p className="text-sm text-rose-600">{error}</p>
      ) : (
        <div className="grid gap-5 lg:grid-cols-[1.1fr_.9fr]">
          <div className="space-y-5">
            <Card>
              <h2 className="text-sm font-bold text-ink">
                Investment maturity
              </h2>
              <div className="mt-4 space-y-3">
                {data?.investments?.length ? (
                  data.investments.map((i) => (
                    <div
                      key={i.id}
                      data-record-id={i.id}
                      className="rounded-xl border border-slate-200 p-4"
                    >
                      <div className="flex items-start justify-between">
                        <div>
                          <p className="text-sm font-bold text-ink">
                            {i.opportunity_title}
                          </p>
                          <p className="mt-1 text-[10px] text-slate-400">
                            Maturity date · {date(i.maturity_date)}
                          </p>
                        </div>
                        <Badge
                          status={
                            new Date(i.maturity_date) <= new Date()
                              ? "matured"
                              : i.status
                          }
                        />
                      </div>
                      <div className="mt-3 flex items-center justify-between text-xs">
                        <span className="text-slate-500">
                          Principal ·{" "}
                          <strong className="text-ink">
                            {money(i.principal)}
                          </strong>
                        </span>
                        {navigate && (
                          <Button
                            size="sm"
                            variant="ghost"
                            icon="support"
                            onClick={() =>
                              navigate(
                                workspacePath("investor", "support", {
                                  relatedId: i.id,
                                  category: "investment",
                                }),
                              )
                            }
                          >
                            Get help
                          </Button>
                        )}
                      </div>
                    </div>
                  ))
                ) : (
                  <Empty
                    icon="clock"
                    title="No investment maturity records"
                    description="Funded investments will appear here."
                  />
                )}
              </div>
            </Card>
            <Card>
              <h2 className="text-sm font-bold text-ink">
                Withdrawal requests
              </h2>
              <div className="mt-4 space-y-3">
                {withdrawals.length ? (
                  withdrawals.map((w) => (
                    <div
                      key={w.id}
                      data-record-id={w.id}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-slate-50 p-3"
                    >
                      <div>
                        <p className="text-xs font-bold text-ink">
                          {w.opportunity_title} · {money(w.amount)}
                        </p>
                        <p className="mt-1 text-[10px] text-slate-400">
                          {w.reference} · Requested {date(w.created_at)}
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        <Badge status={w.status} />
                        {navigate && (
                          <Button
                            size="sm"
                            variant="ghost"
                            icon="support"
                            onClick={() =>
                              navigate(
                                workspacePath("investor", "support", {
                                  relatedId: w.reference || w.id,
                                  category: "investment",
                                }),
                              )
                            }
                          >
                            Help
                          </Button>
                        )}
                      </div>
                    </div>
                  ))
                ) : (
                  <p className="text-xs text-slate-400">
                    No withdrawal requests submitted yet.
                  </p>
                )}
              </div>
            </Card>
          </div>
          <Card>
            <h2 className="text-sm font-bold text-ink">Request a withdrawal</h2>
            <p className="mt-1 text-xs leading-5 text-slate-500">
              Only eligible matured balances can be requested. Approved
              withdrawals are paid after finance verification.
            </p>
            {eligible.length ? (
              <form onSubmit={submit} className="mt-5 space-y-4">
                <Field label="Matured investment" required>
                  <Select
                    value={investment}
                    required
                    onChange={(e) => setInvestment(e.target.value)}
                  >
                    <option value="">Choose an investment…</option>
                    {eligible.map((i) => (
                      <option key={i.id} value={i.id}>
                        {i.opportunity_title} · {money(i.principal)}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="Withdrawal amount (₦)" required>
                  <Input
                    type="number"
                    min="1"
                    required
                    value={amounts[investment] || ""}
                    onChange={(e) =>
                      setAmounts({ ...amounts, [investment]: e.target.value })
                    }
                  />
                </Field>
                {err && <p className="text-xs text-rose-600">{err}</p>}
                <Button type="submit" className="w-full" loading={busy}>
                  Submit withdrawal request
                </Button>
              </form>
            ) : (
              <div className="mt-5 rounded-xl bg-slate-50 p-4 text-xs leading-5 text-slate-500">
                No matured investments are currently eligible for withdrawal.
              </div>
            )}
          </Card>
        </div>
      )}
    </>
  );
}
