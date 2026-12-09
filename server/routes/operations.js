import { asyncRouter } from "../async-router.js";
import crypto from "crypto";
import db from "../db.js";
import {
  requireAuth,
  requireRole,
  requirePermission,
  requireAnyPermission,
  userHasPermission,
  notify,
  audit,
  revokeAllSessions,
  createSupabasePendingAdmin,
  reprovisionSupabasePendingAdmin,
  markSupabaseAdminInviteRevoked,
  sendSupabaseRecovery,
} from "../auth.js";
import { getSupabaseAdmin } from "../supabase.js";
import { isEmailConfigured, sendEmail } from "../email.js";
import { createAdminInviteEmailTemplate } from "../email-templates.js";
import { sanitizeAuditRecord, verifyAuditHistory } from "../audit.js";
import { ADMIN_ROLE_IDS, ADMIN_ROLE_LABELS } from "../../shared/roles.js";
import {
  MARKET_RUN_ESTIMATE_STATUSES,
  MARKET_RUN_REQUIRES_PAYMENT,
  MARKET_RUN_EXPENSE_STATUSES,
  canMoveMarketRun,
} from "../../shared/market-run-flow.js";
import { reconcileAndLockMarketRun } from "../market-runs.js";
import {
  ASSIGNMENT_RESPONSE_SECONDS,
  expireStaleAssignments,
} from "../rider-operations.js";
import { recordCashCollection } from "./rider.js";
import { missingPermissionDependencies } from "../../shared/permissions.js";
import { workspacePath } from "../../shared/workspace-links.js";
import {
  parseDateRange,
  parsePagination,
  parseSearchQuery,
} from "../query-filters.js";
import { createDelivery } from "./customer.js";
import { flushTransactionalEmailOutboxBestEffort } from "../email-outbox.js";
import { logger } from "../logger.js";
import { formatKobo, nairaToKobo } from "../../shared/money.js";

const router = asyncRouter();
const id = () => crypto.randomUUID();
const ref = (p) =>
  `${p}-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}-${crypto.randomBytes(8).toString("hex").toUpperCase()}`;
const adminRoleSlots = ADMIN_ROLE_IDS.map(() => "?").join(",");
function adminInvitationOrigin() {
  let url;
  try {
    url = new URL(String(process.env.APP_URL || ""));
  } catch {
    throw new Error(
      "A valid APP_URL is required for administrator invitations.",
    );
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    (process.env.NODE_ENV === "production" && url.protocol !== "https:")
  ) {
    throw new Error(
      "APP_URL must be a public HTTP(S) origin for administrator invitations.",
    );
  }
  return url.origin;
}
function adminInvitationUrl(origin, { id: inviteId, email, role, token }) {
  const url = new URL("/admin/invite", origin);
  url.hash = new URLSearchParams({
    invite: inviteId,
    email,
    role,
    token,
  }).toString();
  return url.href;
}
function auditDateFilter(value, end = false) {
  const date = String(value || "").trim();
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(date)) return null;
  const parsed = new Date(`${date}T${end ? "23:59:59.999" : "00:00:00.000"}Z`);
  return Number.isNaN(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== date
    ? null
    : parsed.toISOString();
}

router.get(
  "/ops/dashboard",
  requireAuth,
  requirePermission("deliveries.read"),
  async (req, res) => {
    const count = async (sql, ...args) =>
      (await db.prepare(sql).get(...args))?.n || 0;
    const sum = async (sql, ...args) =>
      (await db.prepare(sql).get(...args))?.n || 0;
    const [
      users,
      riders,
      vendors,
      marketRuns,
      waybills,
      finance,
      investments,
      studentReview,
      supportManage,
    ] = await Promise.all([
      userHasPermission(req.user, "users.read"),
      userHasPermission(req.user, "riders.review"),
      userHasPermission(req.user, "vendors.review"),
      userHasPermission(req.user, "market_runs.manage"),
      userHasPermission(req.user, "waybills.manage"),
      userHasPermission(req.user, "finance.read"),
      userHasPermission(req.user, "investments.read"),
      userHasPermission(req.user, "students.review"),
      userHasPermission(req.user, "support.manage"),
    ]);
    const stats = {
      activeDeliveries: await count(
        "SELECT COUNT(*) n FROM deliveries WHERE status IN ('assigned','rider_accepted','rider_en_route_to_pickup','arrived_at_pickup','package_collected','in_transit','arrived_at_destination','out_for_delivery')",
      ),
      pendingDeliveries: await count(
        "SELECT COUNT(*) n FROM deliveries WHERE status IN ('pending_confirmation','awaiting_assignment')",
      ),
      completedDeliveries: await count(
        "SELECT COUNT(*) n FROM deliveries WHERE status='delivered'",
      ),
      failedDeliveries: await count(
        "SELECT COUNT(*) n FROM deliveries WHERE status='delivery_failed'",
      ),
      scheduledDeliveries: await count(
        "SELECT COUNT(*) n FROM deliveries WHERE timing='scheduled' AND status NOT IN ('delivered','cancelled','returned')",
      ),
    };
    if (users) {
      stats.customers = await count(
        "SELECT COUNT(*) n FROM users WHERE role IN ('customer','student')",
      );
      stats.activeCustomers = await count(
        "SELECT COUNT(*) n FROM users WHERE role IN ('customer','student') AND status='active'",
      );
    }
    if (riders) {
      stats.riders = await count("SELECT COUNT(*) n FROM riders");
      stats.approvedRiders = await count(
        "SELECT COUNT(*) n FROM riders WHERE approval_status='approved'",
      );
      stats.pendingRiders = await count(
        "SELECT COUNT(*) n FROM riders WHERE approval_status='pending'",
      );
    }
    if (vendors) {
      stats.vendors = await count("SELECT COUNT(*) n FROM vendors");
      stats.pendingVendors = await count(
        "SELECT COUNT(*) n FROM vendors WHERE approval_status='pending'",
      );
    }
    if (marketRuns) {
      stats.pendingMarketRuns = await count(
        "SELECT COUNT(*) n FROM market_runs WHERE status IN ('submitted','under_review','awaiting_customer_approval')",
      );
      stats.activeMarketRuns = await count(
        "SELECT COUNT(*) n FROM market_runs WHERE status NOT IN ('delivered','cancelled','rejected')",
      );
    }
    if (waybills) {
      stats.pendingWaybills = await count(
        "SELECT COUNT(*) n FROM waybills WHERE status IN ('submitted','under_review','awaiting_parcel_dropoff')",
      );
      stats.dispatchedWaybills = await count(
        "SELECT COUNT(*) n FROM waybills WHERE status IN ('dispatched','in_transit')",
      );
    }
    if (finance) {
      stats.riderEarnings = await sum(
        "SELECT COALESCE(SUM(rider_earnings),0) n FROM rider_earnings",
      );
      stats.outstandingSettlements = await sum(
        "SELECT COALESCE(SUM(rider_earnings),0) n FROM rider_earnings WHERE settlement_status='pending'",
      );
      stats.pendingWithdrawals = await count(
        "SELECT COUNT(*) n FROM withdrawal_requests WHERE status IN ('requested','under_review')",
      );
    }
    if (investments) {
      stats.investors = await count("SELECT COUNT(*) n FROM investors");
      stats.activeOpportunities = await count(
        "SELECT COUNT(*) n FROM opportunities WHERE status='published'",
      );
    }
    if (studentReview)
      stats.pendingStudents = await count(
        "SELECT COUNT(*) n FROM student_profiles WHERE verification_status='pending'",
      );
    if (supportManage) {
      stats.newEnquiries = await count(
        "SELECT COUNT(*) n FROM contact_messages WHERE status='new'",
      );
      stats.openSupport = await count(
        "SELECT COUNT(*) n FROM support_tickets WHERE status IN ('open','assigned')",
      );
    }
    const recent = await db
      .prepare(
        "SELECT id,reference,manual_customer_name,recipient_name,status,fee,created_at FROM deliveries ORDER BY created_at DESC LIMIT 6",
      )
      .all();
    res.json({ stats, recent });
  },
);

function ageMinutesFrom(timestamp) {
  const ms = timestamp ? Date.parse(timestamp) : NaN;
  if (!Number.isFinite(ms)) return 0;
  return Math.max(0, Math.round((Date.now() - ms) / 60000));
}

router.get(
  "/ops/attention",
  requireAuth,
  requireAnyPermission(
    "deliveries.read",
    "riders.review",
    "vendors.review",
    "students.review",
    "market_runs.manage",
    "waybills.manage",
    "finance.read",
    "investments.read",
    "support.manage",
  ),
  async (req, res) => {
    await expireStaleAssignments().catch((error) =>
      logger.warn("dispatch.expiry_sweep_failed", { error }),
    );
    const [
      canDeliveries,
      canRiders,
      canVendors,
      canStudents,
      canMarketRuns,
      canWaybills,
      canFinance,
      canInvestments,
      canSupport,
    ] = await Promise.all([
      userHasPermission(req.user, "deliveries.read"),
      userHasPermission(req.user, "riders.review"),
      userHasPermission(req.user, "vendors.review"),
      userHasPermission(req.user, "students.review"),
      userHasPermission(req.user, "market_runs.manage"),
      userHasPermission(req.user, "waybills.manage"),
      userHasPermission(req.user, "finance.read"),
      userHasPermission(req.user, "investments.read"),
      userHasPermission(req.user, "support.manage"),
    ]);
    const role = req.user.role,
      items = [];
    const summary = {
      total: 0,
      urgent: 0,
      deliveries: 0,
      marketRuns: 0,
      waybills: 0,
      verifications: 0,
      finance: 0,
      investments: 0,
      support: 0,
    };

    if (canDeliveries) {
      const deliveryRows = await db
        .prepare(
          `SELECT id,reference,status,timing,scheduled_at,pickup_address,dropoff_address,recipient_name,manual_customer_name,fee,created_at,updated_at
      FROM public.deliveries
      WHERE status='delivery_failed'
         OR status='awaiting_assignment'
         OR (status='assigned' AND updated_at <= now() - interval '20 minutes')
         OR (timing='scheduled' AND status='pending_confirmation' AND scheduled_at IS NOT NULL AND scheduled_at <= now() + interval '30 minutes')
      ORDER BY created_at ASC LIMIT 100`,
        )
        .all();
      for (const row of deliveryRows) {
        const age = ageMinutesFrom(
          row.status === "assigned" ? row.updated_at : row.created_at,
        );
        const isFailed = row.status === "delivery_failed";
        const isDueScheduled =
          row.timing === "scheduled" && row.status === "pending_confirmation";
        const severity =
          isFailed ||
          isDueScheduled ||
          (row.status === "awaiting_assignment" && age >= 20)
            ? "high"
            : "medium";
        const title = isFailed
          ? `Failed delivery · ${row.reference}`
          : isDueScheduled
            ? `Scheduled dispatch window due · ${row.reference}`
            : row.status === "assigned"
              ? `Rider acceptance overdue · ${row.reference}`
              : `Awaiting rider assignment · ${row.reference}`;
        items.push({
          key: `delivery:${row.id}`,
          id: row.id,
          category: "deliveries",
          severity,
          title,
          subtitle: `${row.pickup_address} → ${row.dropoff_address} · ${row.manual_customer_name || row.recipient_name || "Recipient"} · ${formatKobo(row.fee)}`,
          status: row.status,
          createdAt: row.updated_at || row.created_at,
          ageMinutes: age,
          href: workspacePath(role, "deliveries", { focus: row.id }),
          actionLabel: isFailed ? "Review failure" : "Assign / open",
        });
        summary.deliveries++;
      }
    }

    if (canMarketRuns) {
      const runRows = await db
        .prepare(
          `SELECT id,reference,status,contact_name,delivery_location,final_total,budget_estimate,created_at,updated_at
      FROM public.market_runs
      WHERE status IN ('submitted','under_review','awaiting_expense_review','awaiting_delivery_assignment')
      ORDER BY created_at ASC LIMIT 100`,
        )
        .all();
      for (const row of runRows) {
        const age = ageMinutesFrom(row.updated_at || row.created_at);
        const severity =
          ["awaiting_expense_review", "awaiting_delivery_assignment"].includes(
            row.status,
          ) || age >= 60
            ? "high"
            : "medium";
        items.push({
          key: `market_run:${row.id}`,
          id: row.id,
          category: "marketRuns",
          severity,
          title: `Market Run ${row.status.replaceAll("_", " ")} · ${row.reference}`,
          subtitle: `${row.contact_name} · ${row.delivery_location} · ${formatKobo(row.final_total || row.budget_estimate)}`,
          status: row.status,
          createdAt: row.updated_at || row.created_at,
          ageMinutes: age,
          href: workspacePath(role, "market", { focus: row.id }),
          actionLabel: "Review Market Run",
        });
        summary.marketRuns++;
      }
    }

    if (canWaybills) {
      const waybillRows = await db
        .prepare(
          `SELECT id,reference,waybill_number,status,payment_status,origin,destination_city,sender_name,fee,created_at,updated_at
      FROM public.waybills
      WHERE status IN ('submitted','under_review','parcel_received','paid','ready_for_dispatch','delivery_failed')
      ORDER BY created_at ASC LIMIT 100`,
        )
        .all();
      for (const row of waybillRows) {
        const age = ageMinutesFrom(row.updated_at || row.created_at);
        const severity =
          ["delivery_failed", "paid", "ready_for_dispatch"].includes(
            row.status,
          ) || age >= 120
            ? "high"
            : "medium";
        items.push({
          key: `waybill:${row.id}`,
          id: row.id,
          category: "waybills",
          severity,
          title: `Waybill ${row.status.replaceAll("_", " ")} · ${row.waybill_number || row.reference}`,
          subtitle: `${row.origin} → ${row.destination_city} · ${row.sender_name} · Payment ${row.payment_status || "pending"}`,
          status: row.status,
          createdAt: row.updated_at || row.created_at,
          ageMinutes: age,
          href: workspacePath(role, "waybills", { focus: row.id }),
          actionLabel: "Open waybill",
        });
        summary.waybills++;
      }
    }

    if (canFinance) {
      const reviewPayments = await db
        .prepare(
          `SELECT id,reference,amount,provider,status,created_at,updated_at
      FROM public.payments WHERE status='under_review' ORDER BY created_at ASC LIMIT 50`,
        )
        .all();
      for (const row of reviewPayments) {
        const age = ageMinutesFrom(row.updated_at || row.created_at);
        items.push({
          key: `payment:${row.id}`,
          id: row.id,
          category: "finance",
          severity: "high",
          title: `Payment under review · ${row.reference}`,
          subtitle: `${formatKobo(row.amount)} · ${row.provider || "paystack"} reconciliation needed`,
          status: row.status,
          createdAt: row.updated_at || row.created_at,
          ageMinutes: age,
          href: workspacePath(role, "payments", { focus: row.id }),
          actionLabel: "Inspect payment",
        });
        summary.finance++;
      }
      const withdrawalRows = await db
        .prepare(
          `SELECT w.id,w.reference,w.amount,w.status,w.created_at,p.full_name rider_name
      FROM public.withdrawal_requests w JOIN public.profiles p ON p.user_id=w.rider_id
      WHERE w.status IN ('requested','under_review','approved','processing')
      ORDER BY w.created_at ASC LIMIT 50`,
        )
        .all();
      for (const row of withdrawalRows) {
        const age = ageMinutesFrom(row.created_at);
        const severity =
          row.status === "processing" || age >= 1440 ? "high" : "medium";
        items.push({
          key: `withdrawal:${row.id}`,
          id: row.id,
          category: "finance",
          severity,
          title: `Rider withdrawal ${row.status.replaceAll("_", " ")} · ${row.reference}`,
          subtitle: `${row.rider_name} · ${formatKobo(row.amount)}`,
          status: row.status,
          createdAt: row.created_at,
          ageMinutes: age,
          href: workspacePath(role, "withdrawals", { focus: row.id }),
          actionLabel: "Review payout",
        });
        summary.finance++;
      }
      const settlementRows = await db
        .prepare(
          `SELECT s.id,s.settlement_date,s.total_payable,s.status,s.created_at,p.full_name rider_name
      FROM public.rider_settlements s JOIN public.rider_settlement_items si ON si.settlement_id=s.id JOIN public.profiles p ON p.user_id=si.rider_id
      WHERE s.status IN ('pending','approved')
      GROUP BY s.id,si.rider_id,p.full_name
      ORDER BY s.created_at ASC LIMIT 50`,
        )
        .all();
      for (const row of settlementRows) {
        const age = ageMinutesFrom(row.created_at);
        items.push({
          key: `settlement:${row.id}:${row.rider_name}`,
          id: row.id,
          category: "finance",
          severity: row.status === "approved" ? "high" : "medium",
          title: `Settlement ${row.status} · ${row.rider_name}`,
          subtitle: `Cutoff ${row.settlement_date} · ${formatKobo(row.total_payable)}`,
          status: row.status,
          createdAt: row.created_at,
          ageMinutes: age,
          href: workspacePath(role, "finance", { focus: row.id }),
          actionLabel:
            row.status === "approved" ? "Verify payout" : "Approve batch",
        });
        summary.finance++;
      }
    }

    if (canRiders) {
      const riderRows = await db
        .prepare(
          `SELECT u.id,u.created_at,p.full_name,r.vehicle_type,r.approval_status
      FROM public.riders r JOIN public.users u ON u.id=r.user_id JOIN public.profiles p ON p.user_id=u.id
      WHERE r.approval_status='pending' ORDER BY u.created_at ASC LIMIT 50`,
        )
        .all();
      for (const row of riderRows) {
        const age = ageMinutesFrom(row.created_at);
        items.push({
          key: `rider:${row.id}`,
          id: row.id,
          category: "verifications",
          severity: age >= 1440 ? "high" : "medium",
          title: `Rider verification pending · ${row.full_name}`,
          subtitle: `Vehicle: ${row.vehicle_type || "not provided"}`,
          status: row.approval_status,
          createdAt: row.created_at,
          ageMinutes: age,
          href: workspacePath(role, "riders", { focus: row.id }),
          actionLabel: "Review rider",
        });
        summary.verifications++;
      }
    }

    if (canVendors) {
      const vendorRows = await db
        .prepare(
          `SELECT v.user_id,v.business_name,v.category,v.approval_status,v.created_at
      FROM public.vendors v WHERE v.approval_status='pending' ORDER BY v.created_at ASC LIMIT 50`,
        )
        .all();
      for (const row of vendorRows) {
        const age = ageMinutesFrom(row.created_at);
        items.push({
          key: `vendor:${row.user_id}`,
          id: row.user_id,
          category: "verifications",
          severity: age >= 1440 ? "high" : "medium",
          title: `Vendor verification pending · ${row.business_name}`,
          subtitle: `Category: ${row.category || "Business account"}`,
          status: row.approval_status,
          createdAt: row.created_at,
          ageMinutes: age,
          href: workspacePath(role, "vendors", { focus: row.user_id }),
          actionLabel: "Review vendor",
        });
        summary.verifications++;
      }
    }

    if (canStudents) {
      const studentRows = await db
        .prepare(
          `SELECT sp.user_id,sp.institution,sp.verification_status,sp.created_at,p.full_name
      FROM public.student_profiles sp JOIN public.users u ON u.id=sp.user_id JOIN public.profiles p ON p.user_id=u.id
      WHERE u.role='student' AND sp.verification_status='pending' ORDER BY sp.created_at ASC LIMIT 50`,
        )
        .all();
      for (const row of studentRows) {
        const age = ageMinutesFrom(row.created_at);
        items.push({
          key: `student:${row.user_id}`,
          id: row.user_id,
          category: "verifications",
          severity: age >= 1440 ? "high" : "medium",
          title: `Student ID verification pending · ${row.full_name}`,
          subtitle: row.institution || "Student account",
          status: row.verification_status,
          createdAt: row.created_at,
          ageMinutes: age,
          href: workspacePath(role, "students", { focus: row.user_id }),
          actionLabel: "Review student",
        });
        summary.verifications++;
      }
    }

    if (canInvestments) {
      const appRows = await db
        .prepare(
          `SELECT a.id,a.reference,a.amount,a.status,a.created_at,o.title opportunity_title,p.full_name investor_name
      FROM public.investment_applications a JOIN public.opportunities o ON o.id=a.opportunity_id JOIN public.profiles p ON p.user_id=a.investor_id
      WHERE a.status IN ('submitted','under_review') ORDER BY a.created_at ASC LIMIT 50`,
        )
        .all();
      for (const row of appRows) {
        const age = ageMinutesFrom(row.created_at);
        items.push({
          key: `inv_app:${row.id}`,
          id: row.id,
          category: "investments",
          severity:
            row.status === "under_review" || age >= 1440 ? "high" : "medium",
          title: `Investment application ${row.status.replaceAll("_", " ")} · ${row.reference}`,
          subtitle: `${row.investor_name} · ${row.opportunity_title} · ${formatKobo(row.amount)}`,
          status: row.status,
          createdAt: row.created_at,
          ageMinutes: age,
          href: workspacePath(role, "investments", {
            tab: "applications",
            focus: row.id,
          }),
          actionLabel: "Review application",
        });
        summary.investments++;
      }
      const iwRows = await db
        .prepare(
          `SELECT w.id,w.reference,w.amount,w.status,w.created_at,p.full_name investor_name
      FROM public.investment_withdrawals w JOIN public.profiles p ON p.user_id=w.investor_id
      WHERE w.status IN ('requested','under_review','approved','processing') ORDER BY w.created_at ASC LIMIT 50`,
        )
        .all();
      for (const row of iwRows) {
        const age = ageMinutesFrom(row.created_at);
        items.push({
          key: `inv_wd:${row.id}`,
          id: row.id,
          category: "investments",
          severity:
            row.status === "processing" || age >= 1440 ? "high" : "medium",
          title: `Investor withdrawal ${row.status.replaceAll("_", " ")} · ${row.reference}`,
          subtitle: `${row.investor_name} · ${formatKobo(row.amount)}`,
          status: row.status,
          createdAt: row.created_at,
          ageMinutes: age,
          href: workspacePath(role, "investments", {
            tab: "withdrawals",
            focus: row.id,
          }),
          actionLabel: "Review withdrawal",
        });
        summary.investments++;
      }
    }

    if (canSupport) {
      const ticketRows = await db
        .prepare(
          `SELECT t.id,t.reference,t.category,t.status,t.description,t.created_at,t.updated_at,p.full_name requester_name
      FROM public.support_tickets t JOIN public.profiles p ON p.user_id=t.requester_id
      WHERE t.status IN ('open','assigned') ORDER BY t.created_at ASC LIMIT 50`,
        )
        .all();
      for (const row of ticketRows) {
        const age = ageMinutesFrom(row.updated_at || row.created_at);
        items.push({
          key: `support:${row.id}`,
          id: row.id,
          category: "support",
          severity: row.status === "open" && age >= 60 ? "high" : "medium",
          title: `Support ${row.status} · ${row.reference}`,
          subtitle: `${row.requester_name} · ${row.category || "general"} · ${String(row.description || "").slice(0, 80)}`,
          status: row.status,
          createdAt: row.updated_at || row.created_at,
          ageMinutes: age,
          href: workspacePath(role, "support", { ticket: row.id }),
          actionLabel: "Open conversation",
        });
        summary.support++;
      }
      const enquiryRows = await db
        .prepare(
          `SELECT id,name,email,category,message,created_at
      FROM public.contact_messages
      WHERE status='new' ORDER BY created_at ASC LIMIT 50`,
        )
        .all();
      for (const row of enquiryRows) {
        const age = ageMinutesFrom(row.created_at);
        items.push({
          key: `contact:${row.id}`,
          id: row.id,
          category: "support",
          severity: age >= 120 ? "high" : "medium",
          title: `Website enquiry · ${row.name}`,
          subtitle: `${row.category || "general"} · ${row.email} · ${String(row.message || "").slice(0, 80)}`,
          status: "new",
          createdAt: row.created_at,
          ageMinutes: age,
          href: workspacePath(role, "contact", { focus: row.id }),
          actionLabel: "Review enquiry",
        });
        summary.support++;
      }
    }

    items.sort((a, b) => {
      if (a.severity !== b.severity) return a.severity === "high" ? -1 : 1;
      return b.ageMinutes - a.ageMinutes;
    });
    summary.total = items.length;
    summary.urgent = items.filter((item) => item.severity === "high").length;
    res.json({ summary, items });
  },
);

router.post(
  "/ops/bookings",
  requireAuth,
  requirePermission("deliveries.create"),
  async (req, res) => {
    try {
      const channel = ["phone", "whatsapp", "walk_in", "manual"].includes(
        req.body?.channel,
      )
        ? req.body.channel
        : "manual";
      const result = await createDelivery({
        userId: null,
        role: req.user.role,
        body: req.body,
        actor: req.user,
        channel,
      });
      res.status(201).json({ ...result, message: "Manual booking created." });
    } catch (e) {
      res.status(e.status || 400).json({ error: e.message });
    }
  },
);

router.get(
  "/ops/users",
  requireAuth,
  requirePermission("users.read"),
  async (req, res) => {
    const role = req.query.role ? String(req.query.role) : null,
      status = req.query.status ? String(req.query.status) : null;
    const search = req.query.search
      ? `%${String(req.query.search).slice(0, 80)}%`
      : null;
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const rows = await db
      .prepare(
        `SELECT u.id,u.email,u.phone,u.role,u.status,u.created_at,p.full_name,
    r.approval_status rider_status,v.approval_status vendor_status,i.verification_status investor_status,
    r.vehicle_type,v.business_name FROM users u LEFT JOIN profiles p ON p.user_id=u.id LEFT JOIN riders r ON r.user_id=u.id LEFT JOIN vendors v ON v.user_id=u.id LEFT JOIN investors i ON i.user_id=u.id
    WHERE (CAST(? AS text) IS NULL OR u.role=?) AND (CAST(? AS text) IS NULL OR u.status=?) AND (CAST(? AS text) IS NULL OR u.email LIKE ? OR u.phone LIKE ? OR p.full_name LIKE ? OR v.business_name LIKE ?)
    ORDER BY u.created_at DESC LIMIT ?`,
      )
      .all(
        role,
        role,
        status,
        status,
        search,
        search,
        search,
        search,
        search,
        limit,
      );
    res.json({ users: rows });
  },
);

router.post(
  "/ops/users/:userId/status",
  requireAuth,
  requireAnyPermission("accounts.suspend", "users.manage"),
  async (req, res) => {
    const status = String(req.body?.status || ""),
      reason = String(req.body?.reason || "").trim();
    if (
      !["active", "suspended", "rejected", "deactivated", "archived"].includes(
        status,
      )
    )
      return res.status(400).json({ error: "Unsupported account status." });
    const u = await db
      .prepare("SELECT id,role,status FROM users WHERE id=?")
      .get(req.params.userId);
    if (!u) return res.status(404).json({ error: "Account not found." });
    if (u.role === "super_admin" && req.user.role !== "super_admin")
      return res
        .status(403)
        .json({
          error:
            "Only the Super Administrator can manage another Super Administrator.",
        });
    if (u.id === req.user.id)
      return res
        .status(400)
        .json({ error: "You cannot suspend your own account." });
    const update = db.transaction(async () => {
      if (u.role === "super_admin" && status !== "active") {
        const activeSuperAdmins = await db
          .prepare(
            "SELECT id FROM public.users WHERE role='super_admin' AND status='active' ORDER BY id FOR UPDATE",
          )
          .all();
        if (activeSuperAdmins.length <= 1)
          throw Object.assign(
            new Error("At least one active Super Administrator must remain."),
            { status: 409 },
          );
      }
      const locked = await db
        .prepare(
          "SELECT id,role,status FROM public.users WHERE id=? FOR UPDATE",
        )
        .get(u.id);
      if (!locked || locked.role !== u.role || locked.status !== u.status)
        throw Object.assign(
          new Error(
            "The account changed while this update was in progress. Refresh and retry.",
          ),
          { status: 409 },
        );
      await db
        .prepare("UPDATE users SET status=?,updated_at=now() WHERE id=?")
        .run(status, u.id);
      if (status !== "active") await revokeAllSessions(u.id);
      if (u.role === "rider" && status === "suspended")
        await db
          .prepare(
            "UPDATE riders SET approval_status='suspended',availability='suspended',rejection_reason=? WHERE user_id=?",
          )
          .run(reason, u.id);
      if (u.role === "vendor" && status === "suspended")
        await db
          .prepare(
            "UPDATE vendors SET approval_status='suspended',rejection_reason=? WHERE user_id=?",
          )
          .run(reason, u.id);
    });
    try {
      await update();
    } catch (error) {
      if (error?.status)
        return res.status(error.status).json({ error: error.message });
      throw error;
    }
    await notify(
      u.id,
      "Account status updated",
      reason || `Your account status is now ${status.replaceAll("_", " ")}.`,
      "account",
    );
    await audit(
      req.user,
      "user.status_changed",
      "user",
      u.id,
      { status: u.status },
      { status },
      reason,
      req.ip,
    );
    res.json({ id: u.id, status });
  },
);

router.get(
  "/ops/vendors",
  requireAuth,
  requirePermission("vendors.review"),
  async (req, res) => {
    const status = req.query.status ? String(req.query.status) : null;
    const rows = await db
      .prepare(
        `SELECT v.*,u.email,u.phone,u.status account_status,p.full_name FROM vendors v JOIN users u ON u.id=v.user_id JOIN profiles p ON p.user_id=u.id WHERE (CAST(? AS text) IS NULL OR v.approval_status=?) ORDER BY v.created_at DESC`,
      )
      .all(status, status);
    res.json({ vendors: rows });
  },
);
router.get(
  "/ops/vendors/:id/documents",
  requireAuth,
  requirePermission("vendors.review"),
  async (req, res) => {
    const v = await db
      .prepare("SELECT user_id FROM vendors WHERE user_id=?")
      .get(req.params.id);
    if (!v) return res.status(404).json({ error: "Vendor not found." });
    res.json({
      documents: await db
        .prepare(
          "SELECT id,doc_type,status,created_at FROM vendor_documents WHERE vendor_id=? ORDER BY created_at DESC",
        )
        .all(v.user_id),
    });
  },
);
router.post(
  "/ops/vendors/:id/documents/:docId/status",
  requireAuth,
  requirePermission("vendors.review"),
  async (req, res) => {
    const status = String(req.body?.status || "");
    if (!["approved", "rejected"].includes(status))
      return res.status(400).json({ error: "Choose approved or rejected." });
    const doc = await db
      .prepare("SELECT * FROM vendor_documents WHERE id=? AND vendor_id=?")
      .get(req.params.docId, req.params.id);
    if (!doc) return res.status(404).json({ error: "Document not found." });
    await db
      .prepare("UPDATE vendor_documents SET status=? WHERE id=?")
      .run(status, doc.id);
    await audit(
      req.user,
      `vendor.document_${status}`,
      "vendor_document",
      doc.id,
      { status: doc.status },
      { status },
      String(req.body?.reason || ""),
      req.ip,
    );
    res.json({ status });
  },
);
router.post(
  "/ops/vendors/:id/decision",
  requireAuth,
  requirePermission("vendors.review"),
  async (req, res) => {
    const status = String(req.body?.status || ""),
      reason = String(req.body?.reason || "").trim();
    if (!["approved", "rejected", "suspended"].includes(status))
      return res.status(400).json({ error: "Invalid vendor decision." });
    const v = await db
      .prepare("SELECT * FROM vendors WHERE user_id=?")
      .get(req.params.id);
    if (!v) return res.status(404).json({ error: "Vendor not found." });
    if (
      status === "approved" &&
      (await db
        .prepare(
          "SELECT id FROM vendor_documents WHERE vendor_id=? AND status='approved' LIMIT 1",
        )
        .get(v.user_id)) == null
    )
      return res
        .status(409)
        .json({
          error:
            "Review and approve at least one business document before approving this vendor.",
        });
    const accountStatus =
      status === "approved"
        ? "active"
        : status === "suspended"
          ? "suspended"
          : "rejected";
    const update = db.transaction(async () => {
      await db
        .prepare(
          "UPDATE vendors SET approval_status=?,rejection_reason=? WHERE user_id=?",
        )
        .run(status, reason || null, v.user_id);
      await db
        .prepare("UPDATE users SET status=?,updated_at=now() WHERE id=?")
        .run(accountStatus, v.user_id);
      if (accountStatus !== "active") await revokeAllSessions(v.user_id);
    });
    await update();
    await notify(
      v.user_id,
      `Vendor application ${status}`,
      reason || `Your business account is ${status}.`,
      "account",
    );
    await audit(
      req.user,
      `vendor.application_${status}`,
      "vendor",
      v.user_id,
      { approval_status: v.approval_status },
      { approval_status: status },
      reason,
      req.ip,
    );
    res.json({ status });
  },
);

router.get(
  "/ops/students",
  requireAuth,
  requirePermission("students.review"),
  async (req, res) => {
    const rows = await db
      .prepare(
        `SELECT sp.*,u.email,u.phone,p.full_name FROM student_profiles sp JOIN users u ON u.id=sp.user_id JOIN profiles p ON p.user_id=u.id WHERE u.role='student' AND sp.verification_status IN ('pending','rejected') ORDER BY u.created_at`,
      )
      .all();
    res.json({ students: rows });
  },
);
router.get(
  "/ops/students/:id/documents",
  requireAuth,
  requirePermission("students.review"),
  async (req, res) => {
    const s = await db
      .prepare("SELECT user_id FROM student_profiles WHERE user_id=?")
      .get(req.params.id);
    if (!s) return res.status(404).json({ error: "Student record not found." });
    res.json({
      documents: await db
        .prepare(
          "SELECT id,doc_type,status,created_at FROM student_documents WHERE user_id=? ORDER BY created_at DESC",
        )
        .all(s.user_id),
    });
  },
);
router.post(
  "/ops/students/:id/documents/:docId/status",
  requireAuth,
  requirePermission("students.review"),
  async (req, res) => {
    const status = String(req.body?.status || "");
    if (!["approved", "rejected"].includes(status))
      return res.status(400).json({ error: "Choose approved or rejected." });
    const doc = await db
      .prepare("SELECT * FROM student_documents WHERE id=? AND user_id=?")
      .get(req.params.docId, req.params.id);
    if (!doc) return res.status(404).json({ error: "Document not found." });
    await db
      .prepare("UPDATE student_documents SET status=? WHERE id=?")
      .run(status, doc.id);
    await audit(
      req.user,
      `student.document_${status}`,
      "student_document",
      doc.id,
      { status: doc.status },
      { status },
      String(req.body?.reason || ""),
      req.ip,
    );
    res.json({ status });
  },
);
router.post(
  "/ops/students/:id/decision",
  requireAuth,
  requirePermission("students.review"),
  async (req, res) => {
    const status = String(req.body?.status || ""),
      expiresAt = req.body?.expiresAt || null,
      reason = String(req.body?.reason || "").trim();
    if (!["approved", "rejected"].includes(status))
      return res
        .status(400)
        .json({ error: "Invalid student verification decision." });
    const s = await db
      .prepare("SELECT * FROM student_profiles WHERE user_id=?")
      .get(req.params.id);
    if (!s) return res.status(404).json({ error: "Student record not found." });
    if (
      status === "approved" &&
      !(await db
        .prepare(
          "SELECT id FROM student_documents WHERE user_id=? AND status='approved' LIMIT 1",
        )
        .get(req.params.id))
    )
      return res
        .status(409)
        .json({
          error: "Review and approve a current student ID document first.",
        });
    await db
      .prepare(
        "UPDATE student_profiles SET verification_status=?,expires_at=? WHERE user_id=?",
      )
      .run(
        status === "approved" ? "approved" : "rejected",
        status === "approved"
          ? expiresAt ||
              new Date(Date.now() + 365 * 86400000).toISOString().slice(0, 10)
          : null,
        req.params.id,
      );
    await notify(
      req.params.id,
      `Student verification ${status}`,
      reason || `Your student verification is ${status}.`,
      "account",
    );
    await audit(
      req.user,
      `student.verification_${status}`,
      "student",
      req.params.id,
      { status: s.verification_status },
      { status },
      reason,
      req.ip,
    );
    res.json({ status });
  },
);

router.post(
  "/ops/deliveries/:id/assign",
  requireAuth,
  requirePermission("deliveries.assign"),
  async (req, res) => {
    const delivery = await db
      .prepare("SELECT * FROM deliveries WHERE id=? OR reference=?")
      .get(req.params.id, req.params.id);
    if (!delivery)
      return res.status(404).json({ error: "Delivery not found." });
    if (
      ["delivered", "cancelled", "returned", "delivery_failed"].includes(
        delivery.status,
      )
    )
      return res
        .status(409)
        .json({ error: "This delivery is no longer assignable." });
    if (
      delivery.timing === "scheduled" &&
      delivery.scheduled_at &&
      new Date(delivery.scheduled_at) > new Date()
    )
      return res
        .status(409)
        .json({
          error:
            "This scheduled delivery cannot be dispatched before its booking window.",
        });
    const riderId = String(req.body?.riderId || "");
    const rider = await db
      .prepare(
        `SELECT r.*,u.status user_status FROM riders r JOIN users u ON u.id=r.user_id WHERE r.user_id=?`,
      )
      .get(riderId);
    if (
      !rider ||
      rider.approval_status !== "approved" ||
      rider.user_status !== "active" ||
      rider.availability === "suspended"
    )
      return res
        .status(400)
        .json({ error: "Select an approved, active rider." });
    const current = await db
      .prepare(
        "SELECT id,rider_id FROM delivery_assignments WHERE delivery_id=? AND status IN ('assigned','accepted')",
      )
      .get(delivery.id);
    if (current) {
      if (current.rider_id === riderId)
        return res
          .status(409)
          .json({ error: "This rider is already assigned." });
      if (!req.body?.reassign)
        return res
          .status(409)
          .json({
            error:
              "A rider is already assigned. Confirm reassignment to continue.",
          });
    }
    const conflict = await db
      .prepare(
        `SELECT d.reference FROM delivery_assignments da JOIN deliveries d ON d.id=da.delivery_id WHERE da.rider_id=? AND da.status IN ('assigned','accepted') AND d.id<>? AND d.status NOT IN ('delivered','cancelled','returned','delivery_failed') LIMIT 1`,
      )
      .get(riderId, delivery.id);
    if (conflict)
      return res
        .status(409)
        .json({
          error: `This rider already has an active delivery (${conflict.reference}).`,
        });
    const agreementVersion =
      (
        await db
          .prepare(
            "SELECT value FROM system_settings WHERE key='current_rider_agreement_version'",
          )
          .get()
      )?.value || "";
    if (
      !agreementVersion ||
      !(await db
        .prepare(
          "SELECT id FROM rider_agreements WHERE rider_id=? AND version=?",
        )
        .get(riderId, agreementVersion))
    )
      return res
        .status(409)
        .json({
          error:
            "The current rider agreement must be configured and accepted before assignment.",
        });
    const assignmentId = id(),
      assignmentRef = ref("ASG"),
      reason = String(req.body?.reason || "").trim();
    const assign = db.transaction(async () => {
      if (current)
        await db
          .prepare(
            "UPDATE delivery_assignments SET status='reassigned',reason=? WHERE id=?",
          )
          .run(reason || "Reassigned by operations", current.id);
      await db
        .prepare(
          "INSERT INTO delivery_assignments (id,delivery_id,rider_id,status,reference,assigned_by,reason) VALUES (?,?,?,?,?,?,?)",
        )
        .run(
          assignmentId,
          delivery.id,
          riderId,
          "assigned",
          assignmentRef,
          req.user.id,
          reason || null,
        );
      const previous = delivery.status;
      await db
        .prepare(
          "UPDATE deliveries SET status='assigned',updated_at=now() WHERE id=?",
        )
        .run(delivery.id);
      await db
        .prepare(
          "INSERT INTO delivery_status_history (id,delivery_id,prev_status,new_status,actor_id,actor_role,notes) VALUES (?,?,?,?,?,?,?)",
        )
        .run(
          id(),
          delivery.id,
          previous,
          "assigned",
          req.user.id,
          req.user.role,
          current ? "Rider reassigned" : "Rider assigned",
        );
      await db
        .prepare("UPDATE riders SET availability='on_delivery' WHERE user_id=?")
        .run(riderId);
    });
    try {
      await assign();
    } catch (error) {
      logger.error("delivery.assignment_failed", {
        requestId: req.requestId,
        deliveryId: delivery.id,
        riderId,
        error,
      });
      return res
        .status(409)
        .json({ error: "Unable to create rider assignment." });
    }
    await notify(
      riderId,
      "New delivery assignment",
      `You have been assigned delivery ${delivery.reference}. Accept or decline within ${ASSIGNMENT_RESPONSE_SECONDS / 60} minutes.`,
      "assignment",
      delivery.id,
    );
    const notifyRecipientId = delivery.customer_id || delivery.vendor_id;
    if (notifyRecipientId)
      await notify(
        notifyRecipientId,
        "Rider assigned",
        `A rider has been assigned to ${delivery.reference}.`,
        "delivery",
        delivery.id,
      );
    await audit(
      req.user,
      current ? "delivery.reassigned" : "delivery.assigned",
      "delivery",
      delivery.id,
      { status: delivery.status, riderId: current?.rider_id || null },
      { status: "assigned", riderId, assignmentRef },
      reason,
      req.ip,
    );
    await flushTransactionalEmailOutboxBestEffort();
    res.status(201).json({ assignmentId, assignmentRef, status: "assigned" });
  },
);

// PRD 15.2: a dispatcher records cash the assigned rider collected (e.g. manual bookings).
router.post(
  "/ops/deliveries/:id/cash-collected",
  requireAuth,
  requirePermission("deliveries.update"),
  async (req, res) => {
    const d = await db
      .prepare("SELECT * FROM deliveries WHERE id=? OR reference=?")
      .get(req.params.id, req.params.id);
    if (!d) return res.status(404).json({ error: "Delivery not found." });
    const assignment = await db
      .prepare(
        "SELECT rider_id FROM delivery_assignments WHERE delivery_id=? AND status IN ('accepted','completed') ORDER BY created_at DESC LIMIT 1",
      )
      .get(d.id);
    if (!assignment)
      return res
        .status(409)
        .json({ error: "Only a delivery with an assigned rider can record cash." });
    try {
      res.status(201).json(
        await recordCashCollection(d, {
          riderId: assignment.rider_id,
          actor: req.user,
          ip: req.ip,
        }),
      );
    } catch (error) {
      if (error?.status)
        return res.status(error.status).json({ error: error.message });
      throw error;
    }
  },
);

router.post(
  "/ops/deliveries/:id/status",
  requireAuth,
  requirePermission("deliveries.update"),
  async (req, res) => {
    const d = await db
      .prepare("SELECT * FROM deliveries WHERE id=? OR reference=?")
      .get(req.params.id, req.params.id);
    if (!d) return res.status(404).json({ error: "Delivery not found." });
    const next = String(req.body?.status || ""),
      reason = String(req.body?.reason || "").trim();
    const allowed = {
      pending_confirmation: ["cancelled", "awaiting_assignment"],
      awaiting_assignment: ["cancelled"],
      assigned: ["awaiting_assignment", "cancelled"],
      rider_accepted: ["awaiting_assignment", "cancelled"],
      rider_en_route_to_pickup: ["delivery_failed", "cancelled"],
      arrived_at_pickup: ["delivery_failed", "cancelled"],
      package_collected: ["delivery_failed", "returned"],
      in_transit: ["delivery_failed", "returned"],
      arrived_at_destination: ["delivery_failed", "returned"],
      delivery_failed: ["awaiting_assignment", "returned"],
      cancelled: ["awaiting_assignment"],
    };
    if (!(allowed[d.status] || []).includes(next))
      return res
        .status(409)
        .json({
          error: `This status change is not allowed (${d.status} → ${next}).`,
        });
    if (reason.length < 3)
      return res
        .status(400)
        .json({ error: "Add an operational reason for this status change." });
    const run = db.transaction(async () => {
      await db
        .prepare("UPDATE deliveries SET status=?,updated_at=now() WHERE id=?")
        .run(next, d.id);
      await db
        .prepare(
          "INSERT INTO delivery_status_history (id,delivery_id,prev_status,new_status,actor_id,actor_role,notes) VALUES (?,?,?,?,?,?,?)",
        )
        .run(id(), d.id, d.status, next, req.user.id, req.user.role, reason);
      if (next === "awaiting_assignment")
        await db
          .prepare(
            "UPDATE delivery_assignments SET status='reassigned',reason=? WHERE delivery_id=? AND status IN ('assigned','accepted')",
          )
          .run(reason, d.id);
    });
    await run();
    const notifyRecipientId = d.customer_id || d.vendor_id;
    if (notifyRecipientId)
      await notify(
        notifyRecipientId,
        "Delivery updated",
        `Delivery ${d.reference}: ${next.replaceAll("_", " ")}.`,
        "delivery",
        d.id,
      );
    await audit(
      req.user,
      "delivery.status_changed",
      "delivery",
      d.id,
      { status: d.status },
      { status: next },
      reason,
      req.ip,
    );
    await flushTransactionalEmailOutboxBestEffort();
    res.json({ status: next });
  },
);

router.get(
  "/ops/pricing",
  requireAuth,
  requirePermission("pricing.read"),
  async (_req, res) => {
    res.json({
      versions: await db
        .prepare("SELECT * FROM pricing_versions ORDER BY created_at DESC")
        .all(),
      waybillRates: await db
        .prepare(
          "SELECT * FROM waybill_pricing ORDER BY origin,destination,weight_band",
        )
        .all(),
      zones: await db
        .prepare("SELECT * FROM service_zones ORDER BY name")
        .all(),
      zoneRates: await db
        .prepare(
          `SELECT zr.*,oz.name origin_name,dz.name destination_name FROM zone_route_rates zr JOIN service_zones oz ON oz.id=zr.origin_zone_id JOIN service_zones dz ON dz.id=zr.destination_zone_id ORDER BY oz.name,dz.name`,
        )
        .all(),
    });
  },
);
router.post(
  "/ops/pricing",
  requireAuth,
  requirePermission("pricing.manage"),
  async (req, res) => {
    const d = req.body || {};
    const numbers = [
      "baseFee",
      "perKm",
      "minFee",
      "studentFlat",
      "vendorDiscountPct",
      "scheduledSurcharge",
      "specialCharge",
      "riderCommissionPct",
      "marketRunsFee",
    ];
    for (const key of numbers) {
      const n = Number(d[key] ?? 0);
      if (!Number.isFinite(n) || n < 0)
        return res
          .status(400)
          .json({ error: `${key} must be zero or greater.` });
    }
    if (Number(d.riderCommissionPct) > 100 || Number(d.vendorDiscountPct) > 100)
      return res.status(400).json({ error: "Percentages cannot exceed 100." });
    if (
      Number(d.baseFee) > 10000000 ||
      Number(d.perKm) > 1000000 ||
      Number(d.minFee) > 10000000
    )
      return res
        .status(400)
        .json({ error: "Pricing values exceed the allowed limit." });
    const versionId = id(),
      version = `Calabar v${Date.now()}`;
    await db
      .prepare(
        `INSERT INTO pricing_versions (id,version,base_fee,per_km,min_fee,student_flat,vendor_discount_pct,scheduled_surcharge,special_charge,rider_commission_pct,market_runs_fee,created_by)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        versionId,
        version,
        nairaToKobo(d.baseFee),
        nairaToKobo(d.perKm),
        nairaToKobo(d.minFee),
        Number(d.studentFlat || 0) ? nairaToKobo(d.studentFlat) : null,
        Number(d.vendorDiscountPct),
        nairaToKobo(d.scheduledSurcharge || 0, { allowZero: true }),
        nairaToKobo(d.specialCharge || 0, { allowZero: true }),
        Number(d.riderCommissionPct),
        nairaToKobo(d.marketRunsFee || 0, { allowZero: true }),
        req.user.id,
      );
    await audit(
      req.user,
      "pricing.version_created",
      "pricing",
      versionId,
      null,
      d,
      "New pricing version",
      req.ip,
    );
    res.status(201).json({ id: versionId, version });
  },
);
router.post(
  "/ops/waybill-rates",
  requireAuth,
  requirePermission("pricing.manage"),
  async (req, res) => {
    const d = req.body || {},
      origin = String(d.origin || "").trim(),
      destination = String(d.destination || "").trim(),
      weightBand = String(d.weightBand || "");
    let price;
    try {
      price = nairaToKobo(d.price, { allowZero: true });
    } catch {
      price = NaN;
    }
    if (
      !origin ||
      !destination ||
      !["below_5kg", "5_10kg", "above_10kg"].includes(weightBand) ||
      !Number.isSafeInteger(price) ||
      price < 0
    )
      return res
        .status(400)
        .json({ error: "Provide a valid route, weight band and price." });
    const prior = await db
      .prepare(
        "SELECT * FROM waybill_pricing WHERE origin=? AND destination=? AND weight_band=?",
      )
      .get(origin, destination, weightBand);
    if (prior)
      await db
        .prepare("UPDATE waybill_pricing SET price=? WHERE id=?")
        .run(price, prior.id);
    else
      await db
        .prepare(
          "INSERT INTO waybill_pricing (id,origin,destination,weight_band,price,category) VALUES (?,?,?,?,?,?)",
        )
        .run(
          id(),
          origin,
          destination,
          weightBand,
          price,
          String(d.category || "general"),
        );
    await audit(
      req.user,
      "waybill.pricing_changed",
      "waybill_pricing",
      `${origin}:${destination}:${weightBand}`,
      prior,
      { price },
      "Waybill price updated",
      req.ip,
    );
    res.json({ ok: true });
  },
);
router.post(
  "/ops/zones",
  requireAuth,
  requirePermission("pricing.manage"),
  async (req, res) => {
    const name = String(req.body?.name || "").trim(),
      description = String(req.body?.description || "").trim();
    if (name.length < 2 || name.length > 80)
      return res.status(400).json({ error: "Enter a service area name." });
    const zoneId = id();
    try {
      await db
        .prepare(
          "INSERT INTO service_zones (id,name,description,active,supported_services) VALUES (?,?,?,?,?)",
        )
        .run(
          zoneId,
          name,
          description,
          req.body?.active === false ? 0 : 1,
          String(req.body?.services || "local,market_runs"),
        );
    } catch {
      return res
        .status(409)
        .json({ error: "That service area already exists." });
    }
    await audit(
      req.user,
      "service_zone.created",
      "service_zone",
      zoneId,
      null,
      { name, active: req.body?.active !== false },
      null,
      req.ip,
    );
    res.status(201).json({ id: zoneId, name });
  },
);
router.patch(
  "/ops/zones/:id",
  requireAuth,
  requirePermission("pricing.manage"),
  async (req, res) => {
    const z = await db
      .prepare("SELECT * FROM service_zones WHERE id=?")
      .get(req.params.id);
    if (!z) return res.status(404).json({ error: "Zone not found." });
    await db
      .prepare(
        "UPDATE service_zones SET name=?,description=?,active=?,supported_services=? WHERE id=?",
      )
      .run(
        String(req.body?.name || z.name),
        String(req.body?.description ?? z.description ?? ""),
        req.body?.active === undefined ? z.active : req.body.active ? 1 : 0,
        String(req.body?.services || z.supported_services),
        z.id,
      );
    await audit(
      req.user,
      "service_zone.updated",
      "service_zone",
      z.id,
      z,
      req.body,
      null,
      req.ip,
    );
    res.json({ ok: true });
  },
);

router.post(
  "/ops/zone-rates",
  requireAuth,
  requirePermission("pricing.manage"),
  async (req, res) => {
    const originZoneId = String(req.body?.originZoneId || ""),
      destinationZoneId = String(req.body?.destinationZoneId || ""),
      distanceKm = Number(req.body?.distanceKm),
      active = req.body?.active === false ? 0 : 1;
    if (
      !originZoneId ||
      !destinationZoneId ||
      !Number.isFinite(distanceKm) ||
      distanceKm <= 0 ||
      distanceKm > 250
    )
      return res
        .status(400)
        .json({
          error:
            "Choose both service zones and enter a distance from 0.01 to 250 km.",
        });
    const zones = await db
      .prepare("SELECT id FROM service_zones WHERE id IN (?,?)")
      .all(originZoneId, destinationZoneId);
    if (
      new Set(zones.map((zone) => zone.id)).size !==
      (originZoneId === destinationZoneId ? 1 : 2)
    )
      return res
        .status(400)
        .json({ error: "One or both service zones do not exist." });
    const prior = await db
      .prepare(
        "SELECT * FROM zone_route_rates WHERE origin_zone_id=? AND destination_zone_id=?",
      )
      .get(originZoneId, destinationZoneId);
    if (prior)
      await db
        .prepare(
          "UPDATE zone_route_rates SET distance_km=?,active=?,updated_at=now(),created_by=? WHERE id=?",
        )
        .run(distanceKm, active, req.user.id, prior.id);
    else
      await db
        .prepare(
          "INSERT INTO zone_route_rates (id,origin_zone_id,destination_zone_id,distance_km,active,created_by) VALUES (?,?,?,?,?,?)",
        )
        .run(
          id(),
          originZoneId,
          destinationZoneId,
          distanceKm,
          active,
          req.user.id,
        );
    await audit(
      req.user,
      "zone_route_rate.updated",
      "zone_route_rate",
      `${originZoneId}:${destinationZoneId}`,
      prior,
      { distanceKm, active },
      null,
      req.ip,
    );
    res.json({ ok: true });
  },
);

router.get(
  "/ops/audit",
  requireAuth,
  requirePermission("audit.read"),
  async (req, res) => {
    const page = Math.min(
      10000,
      Math.max(1, Number.parseInt(req.query.page, 10) || 1),
    );
    const limit = Math.min(
      100,
      Math.max(1, Number.parseInt(req.query.limit, 10) || 50),
    );
    const search = String(req.query.search || "")
        .trim()
        .slice(0, 100),
      action = String(req.query.action || "")
        .trim()
        .slice(0, 100);
    const actorRole = String(req.query.actorRole || "")
        .trim()
        .slice(0, 80),
      recordType = String(req.query.recordType || "")
        .trim()
        .slice(0, 100);
    const from = auditDateFilter(req.query.from),
      to = auditDateFilter(req.query.to, true);
    if ((req.query.from && !from) || (req.query.to && !to))
      return res
        .status(400)
        .json({ error: "Use valid dates for the audit filter." });
    const clauses = [],
      params = [];
    if (search) {
      clauses.push(
        `(a.action ILIKE ? OR a.record_type ILIKE ? OR a.record_id ILIKE ? OR a.actor_name ILIKE ? OR a.actor_email ILIKE ? OR a.reason ILIKE ? OR a.request_id ILIKE ?)`,
      );
      for (let i = 0; i < 7; i++) params.push(`%${search}%`);
    }
    if (action) {
      clauses.push("a.action ILIKE ?");
      params.push(`%${action}%`);
    }
    if (actorRole) {
      clauses.push("a.actor_role=?");
      params.push(actorRole);
    }
    if (recordType) {
      clauses.push("a.record_type ILIKE ?");
      params.push(`%${recordType}%`);
    }
    if (from) {
      clauses.push("a.created_at>=CAST(? AS timestamptz)");
      params.push(from);
    }
    if (to) {
      clauses.push("a.created_at<=CAST(? AS timestamptz)");
      params.push(to);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const total = Number(
      (
        await db
          .prepare(`SELECT COUNT(*) total FROM public.audit_logs a ${where}`)
          .get(...params)
      )?.total || 0,
    );
    const offset = (page - 1) * limit;
    const rows = await db
      .prepare(
        `SELECT a.*,COALESCE(NULLIF(a.actor_name,''),p.full_name) actor_name
    FROM public.audit_logs a LEFT JOIN public.profiles p ON p.user_id=a.actor_id ${where}
    ORDER BY a.chain_sequence DESC NULLS LAST,a.created_at DESC,a.id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset);
    res.json({
      logs: rows.map(sanitizeAuditRecord),
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    });
  },
);

router.get(
  "/ops/audit/integrity",
  requireAuth,
  requirePermission("audit.read"),
  async (_req, res) => {
    res.json(await verifyAuditHistory(db));
  },
);

router.get(
  "/ops/overview/reports",
  requireAuth,
  requirePermission("deliveries.read"),
  async (_req, res) => {
    const daily = await db
      .prepare(
        `SELECT created_at::date date,COUNT(*) bookings,SUM(fee) fees FROM deliveries WHERE created_at>=(current_date - interval '13 days')::date GROUP BY created_at::date ORDER BY date`,
      )
      .all();
    const serviceMix = await db
      .prepare(
        `SELECT 'Local delivery' service,COUNT(*) count FROM deliveries UNION ALL SELECT 'Market Runs',COUNT(*) FROM market_runs UNION ALL SELECT 'Waybills',COUNT(*) FROM waybills`,
      )
      .all();
    res.json({ daily, serviceMix });
  },
);

router.get(
  "/ops/market-runs",
  requireAuth,
  requirePermission("market_runs.manage"),
  async (req, res) => {
    const status = String(req.query.status || "").trim() || null,
      search = parseSearchQuery(req.query.search);
    let from = null,
      to = null;
    try {
      ({ from, to } = parseDateRange(req.query));
    } catch (error) {
      return res.status(error.status || 400).json({ error: error.message });
    }
    const { page, limit, offset } = parsePagination(req.query, {
      defaultLimit: 100,
      maxLimit: 100,
    });
    const total = Number(
      (
        await db
          .prepare(
            `SELECT COUNT(*) total FROM market_runs m LEFT JOIN profiles p ON p.user_id=m.customer_id
    WHERE (CAST(? AS text) IS NULL OR m.status=?)
      AND (CAST(? AS text) IS NULL OR m.reference ILIKE ? OR m.contact_name ILIKE ? OR m.delivery_location ILIKE ? OR COALESCE(p.full_name,'') ILIKE ? OR EXISTS(SELECT 1 FROM market_run_items mri WHERE mri.market_run_id=m.id AND mri.item_name ILIKE ?))
      AND (CAST(? AS date) IS NULL OR m.created_at >= CAST(? AS date))
      AND (CAST(? AS date) IS NULL OR m.created_at < (CAST(? AS date) + INTERVAL '1 day'))`,
          )
          .get(
            status,
            status,
            search,
            search,
            search,
            search,
            search,
            search,
            from,
            from,
            to,
            to,
          )
      )?.total || 0,
    );
    const rows = await db
      .prepare(
        `SELECT m.*,p.full_name customer_name,COALESCE((SELECT pay.status FROM payments pay WHERE pay.market_run_id=m.id ORDER BY pay.created_at DESC LIMIT 1),'pending') payment_status,
      COALESCE((SELECT json_agg(json_build_object('id',i.id,'name',i.item_name,'quantity',i.quantity,'unit',i.unit,'brand',i.brand,'description',i.description) ORDER BY i.id) FROM market_run_items i WHERE i.market_run_id=m.id),'[]'::json) items,
      COALESCE((SELECT json_agg(json_build_object('id',e.id,'item_name',e.item_name,'amount',e.amount,'receipt_path',e.receipt_path,'status',e.status,'created_at',e.created_at) ORDER BY e.created_at DESC) FROM market_run_expenses e WHERE e.market_run_id=m.id),'[]'::json) expenses
    FROM market_runs m LEFT JOIN profiles p ON p.user_id=m.customer_id
    WHERE (CAST(? AS text) IS NULL OR m.status=?)
      AND (CAST(? AS text) IS NULL OR m.reference ILIKE ? OR m.contact_name ILIKE ? OR m.delivery_location ILIKE ? OR COALESCE(p.full_name,'') ILIKE ? OR EXISTS(SELECT 1 FROM market_run_items mri WHERE mri.market_run_id=m.id AND mri.item_name ILIKE ?))
      AND (CAST(? AS date) IS NULL OR m.created_at >= CAST(? AS date))
      AND (CAST(? AS date) IS NULL OR m.created_at < (CAST(? AS date) + INTERVAL '1 day'))
    ORDER BY m.created_at DESC LIMIT ? OFFSET ?`,
      )
      .all(
        status,
        status,
        search,
        search,
        search,
        search,
        search,
        search,
        from,
        from,
        to,
        to,
        limit,
        offset,
      );
    const parseJson = (value) =>
      typeof value === "string" ? JSON.parse(value) : value || [];
    const marketRuns = rows.map((m) => ({
      ...m,
      items: parseJson(m.items),
      expenses: parseJson(m.expenses),
    }));
    res.json({
      marketRuns,
      page,
      pages: Math.ceil(total / limit),
      total,
      countOnPage: marketRuns.length,
    });
  },
);
router.post(
  "/ops/market-runs/:id/estimate",
  requireAuth,
  requirePermission("market_runs.manage"),
  async (req, res) => {
    const m = await db
      .prepare("SELECT * FROM market_runs WHERE id=?")
      .get(req.params.id);
    if (!m) return res.status(404).json({ error: "Market Run not found." });
    if (!MARKET_RUN_ESTIMATE_STATUSES.includes(m.status))
      return res.status(409).json({
        error:
          "The customer has already agreed a price for this Market Run, so the estimate is locked.",
      });
    let items, fee;
    try {
      items = nairaToKobo(req.body?.estimatedItemsCost);
      fee =
        req.body?.serviceFee === undefined
          ? Number(m.service_fee)
          : nairaToKobo(req.body.serviceFee, { allowZero: true });
    } catch {
      return res
        .status(400)
        .json({ error: "Enter valid estimate amounts in Naira." });
    }
    if (
      !Number.isSafeInteger(items) ||
      items < 0 ||
      items > 100000000 ||
      !Number.isSafeInteger(fee) ||
      fee < 0
    )
      return res
        .status(400)
        .json({ error: "Enter valid cost and service fee values." });
    const total = items + fee;
    await db
      .prepare(
        `UPDATE market_runs SET estimated_items_cost=?,service_fee=?,final_total=?,status='awaiting_customer_approval',
          customer_counter_amount=NULL,customer_counter_reason=NULL,customer_counter_at=NULL,updated_at=now()
          WHERE id=? AND status IN ('submitted','under_review','awaiting_customer_approval','customer_countered')`,
      )
      .run(items, fee, total, m.id);
    if (m.customer_id)
      await notify(
        m.customer_id,
        m.status === "customer_countered"
          ? "Revised Market Run estimate"
          : "Market Run estimate ready",
        `Review the ${m.status === "customer_countered" ? "revised " : ""}estimate for ${m.reference}: ${formatKobo(total)} (items ${formatKobo(items)} + service fee ${formatKobo(fee)}).`,
        "market_run",
        m.id,
      );
    await audit(
      req.user,
      "market_run.estimate_created",
      "market_run",
      m.id,
      { total: m.final_total },
      { items, fee, total },
      String(req.body?.reason || ""),
      req.ip,
    );
    await flushTransactionalEmailOutboxBestEffort();
    res.json({
      status: "awaiting_customer_approval",
      estimatedItemsCost: items,
      serviceFee: fee,
      total,
    });
  },
);
router.post(
  "/ops/market-runs/:id/agent",
  requireAuth,
  requirePermission("market_runs.manage"),
  async (req, res) => {
    const m = await db
        .prepare("SELECT * FROM market_runs WHERE id=?")
        .get(req.params.id),
      agentId = String(req.body?.agentId || "");
    if (!m) return res.status(404).json({ error: "Market Run not found." });
    const agent = await db
      .prepare("SELECT role FROM users WHERE id=? AND status='active'")
      .get(agentId);
    if (!agent || !(await userHasPermission(agent, "market_runs.manage")))
      return res
        .status(400)
        .json({
          error:
            "Choose an active operations agent with Market Run management access.",
        });
    await db
      .prepare(
        "UPDATE market_runs SET agent_id=?,status='agent_assigned',updated_at=now() WHERE id=?",
      )
      .run(agentId, m.id);
    await audit(
      req.user,
      "market_run.agent_assigned",
      "market_run",
      m.id,
      { agent_id: m.agent_id },
      { agent_id: agentId },
      String(req.body?.reason || ""),
      req.ip,
    );
    res.json({ status: "agent_assigned" });
  },
);
router.post(
  "/ops/market-runs/:id/expenses",
  requireAuth,
  requirePermission("market_runs.manage"),
  async (req, res) => {
    const m = await db
      .prepare("SELECT * FROM market_runs WHERE id=?")
      .get(req.params.id);
    if (!m) return res.status(404).json({ error: "Market Run not found." });
    const item = String(req.body?.itemName || "").trim();
    let amount;
    try {
      amount = nairaToKobo(req.body?.amount || 0);
    } catch {
      amount = NaN;
    }
    if (
      item.length < 2 ||
      !Number.isSafeInteger(amount) ||
      amount <= 0 ||
      amount > 100000000
    )
      return res
        .status(400)
        .json({ error: "Enter an expense description and valid amount." });
    // Expenses belong to an active, paid shopping trip and never reopen a locked total.
    if (!MARKET_RUN_EXPENSE_STATUSES.includes(m.status) || m.actual_locked_at)
      return res.status(409).json({
        error:
          "Expenses can be recorded only while shopping is in progress or under review.",
      });
    const expenseId = id();
    // Receipt images are attached through the authenticated upload route, never a client path.
    await db
      .prepare(
        "INSERT INTO market_run_expenses (id,market_run_id,item_name,amount,receipt_path,status) VALUES (?,?,?,?,NULL,'pending')",
      )
      .run(expenseId, m.id, item.slice(0, 120), amount);
    await db
      .prepare(
        "UPDATE market_runs SET status='awaiting_expense_review',updated_at=now() WHERE id=? AND status='shopping_in_progress'",
      )
      .run(m.id);
    await audit(
      req.user,
      "market_run.expense_recorded",
      "market_run_expense",
      expenseId,
      null,
      { amount, item },
      null,
      req.ip,
    );
    res.status(201).json({ id: expenseId, status: "pending" });
  },
);
router.post(
  "/ops/market-runs/:id/accept-counter",
  requireAuth,
  requirePermission("market_runs.manage"),
  async (req, res) => {
    const m = await db
      .prepare("SELECT * FROM market_runs WHERE id=?")
      .get(req.params.id);
    if (!m) return res.status(404).json({ error: "Market Run not found." });
    if (m.status !== "customer_countered" || !m.customer_counter_amount)
      return res.status(409).json({
        error: "There is no customer price proposal to accept on this Market Run.",
      });
    const total = Number(m.customer_counter_amount),
      items = Math.min(Number(m.estimated_items_cost || 0), total),
      fee = total - items;
    const changed = await db
      .prepare(
        `UPDATE market_runs SET estimated_items_cost=?,service_fee=?,final_total=?,status='approved',updated_at=now()
         WHERE id=? AND status='customer_countered' AND customer_counter_amount=?`,
      )
      .run(items, fee, total, m.id, total);
    if (!changed.changes)
      return res
        .status(409)
        .json({ error: "This Market Run was just updated. Refresh and try again." });
    if (m.customer_id)
      await notify(
        m.customer_id,
        "Your price was accepted",
        `We accepted ${formatKobo(total)} for ${m.reference}. You can now complete payment so shopping can begin.`,
        "market_run",
        m.id,
      );
    await audit(
      req.user,
      "market_run.counter_accepted",
      "market_run",
      m.id,
      { status: m.status, total: m.final_total },
      { status: "approved", total },
      String(req.body?.reason || ""),
      req.ip,
    );
    await flushTransactionalEmailOutboxBestEffort();
    res.json({ status: "approved", total });
  },
);
router.post(
  "/ops/market-runs/:id/status",
  requireAuth,
  requirePermission("market_runs.manage"),
  async (req, res) => {
    const m = await db
      .prepare("SELECT * FROM market_runs WHERE id=?")
      .get(req.params.id);
    if (!m) return res.status(404).json({ error: "Market Run not found." });
    const next = String(req.body?.status || ""),
      reason = String(req.body?.reason || "").trim();
    const statuses = [
      "submitted",
      "under_review",
      "awaiting_customer_approval",
      "customer_countered",
      "approved",
      "agent_assigned",
      "shopping_in_progress",
      "awaiting_expense_review",
      "awaiting_overage_approval",
      "expense_approved",
      "awaiting_delivery_assignment",
      "assigned_to_rider",
      "in_transit",
      "delivered",
      "cancelled",
      "rejected",
    ];
    if (!statuses.includes(next) || !canMoveMarketRun(m.status, next))
      return res.status(409).json({
        error: `A Market Run cannot move from ${m.status.replaceAll("_", " ")} to ${next.replaceAll("_", " ")}.`,
      });
    const paymentStatus =
      (
        await db
          .prepare(
            "SELECT status FROM payments WHERE market_run_id=? ORDER BY created_at DESC LIMIT 1",
          )
          .get(m.id)
      )?.status || "pending";
    if (MARKET_RUN_REQUIRES_PAYMENT.includes(next) && paymentStatus !== "successful")
      return res.status(409).json({
        error:
          "Procurement starts only after the customer's payment is verified.",
      });
    if (next === "cancelled" && ["successful", "under_review"].includes(paymentStatus))
      return res.status(409).json({
        error:
          "This Market Run has a verified payment. Refund it from Payments before cancelling.",
      });
    if (["rejected", "cancelled"].includes(next) && reason.length < 3)
      return res
        .status(400)
        .json({ error: "Add a reason for cancellation or rejection." });
    if (next === "expense_approved") {
      // Locks the actual shopping total, or asks the customer to approve an overage above 5%.
      try {
        const outcome = await reconcileAndLockMarketRun(m, {
          actor: req.user,
          ip: req.ip,
        });
        await flushTransactionalEmailOutboxBestEffort();
        return res.status(outcome.locked ? 200 : 202).json({
          ...outcome,
          message: outcome.locked
            ? "Actual shopping total locked."
            : "Spend is more than 5% above the paid estimate. The customer has been asked to approve it.",
        });
      } catch (error) {
        if (error?.status)
          return res.status(error.status).json({ error: error.message });
        throw error;
      }
    }
    if (next === "delivered" && !req.body?.deliveryReference)
      return res
        .status(400)
        .json({
          error:
            "Link the completed delivery reference before closing this Market Run.",
        });
    const moved = await db
      .prepare(
        "UPDATE market_runs SET status=?,updated_at=now() WHERE id=? AND status=?",
      )
      .run(next, m.id, m.status);
    if (!moved.changes)
      return res
        .status(409)
        .json({ error: "This Market Run was just updated. Refresh and try again." });
    if (m.customer_id)
      await notify(
        m.customer_id,
        "Market Run update",
        `Request ${m.reference}: ${next.replaceAll("_", " ")}${reason ? `. ${reason}` : ""}`,
        "market_run",
        m.id,
      );
    await audit(
      req.user,
      "market_run.status_changed",
      "market_run",
      m.id,
      { status: m.status },
      { status: next },
      reason,
      req.ip,
    );
    await flushTransactionalEmailOutboxBestEffort();
    res.json({ status: next });
  },
);

router.get(
  "/ops/waybills",
  requireAuth,
  requirePermission("waybills.manage"),
  async (req, res) => {
    const status = String(req.query.status || "").trim() || null,
      paymentStatus = String(req.query.paymentStatus || "").trim() || null,
      search = parseSearchQuery(req.query.search);
    let from = null,
      to = null;
    try {
      ({ from, to } = parseDateRange(req.query));
    } catch (error) {
      return res.status(error.status || 400).json({ error: error.message });
    }
    const { page, limit, offset } = parsePagination(req.query, {
      defaultLimit: 100,
      maxLimit: 100,
    });
    const total = Number(
      (
        await db
          .prepare(
            `SELECT COUNT(*) total FROM waybills
    WHERE (CAST(? AS text) IS NULL OR status=?)
      AND (CAST(? AS text) IS NULL OR payment_status=?)
      AND (CAST(? AS text) IS NULL OR reference ILIKE ? OR COALESCE(waybill_number,'') ILIKE ? OR sender_name ILIKE ? OR recipient_name ILIKE ? OR destination_city ILIKE ?)
      AND (CAST(? AS date) IS NULL OR created_at >= CAST(? AS date))
      AND (CAST(? AS date) IS NULL OR created_at < (CAST(? AS date) + INTERVAL '1 day'))`,
          )
          .get(
            status,
            status,
            paymentStatus,
            paymentStatus,
            search,
            search,
            search,
            search,
            search,
            search,
            from,
            from,
            to,
            to,
          )
      )?.total || 0,
    );
    const rows = await db
      .prepare(
        `SELECT id,reference,waybill_number,customer_id,sender_name,sender_phone,recipient_name,recipient_phone,destination_city,origin,status,fee,payment_status,weight,created_at FROM waybills
    WHERE (CAST(? AS text) IS NULL OR status=?)
      AND (CAST(? AS text) IS NULL OR payment_status=?)
      AND (CAST(? AS text) IS NULL OR reference ILIKE ? OR COALESCE(waybill_number,'') ILIKE ? OR sender_name ILIKE ? OR recipient_name ILIKE ? OR destination_city ILIKE ?)
      AND (CAST(? AS date) IS NULL OR created_at >= CAST(? AS date))
      AND (CAST(? AS date) IS NULL OR created_at < (CAST(? AS date) + INTERVAL '1 day'))
    ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      )
      .all(
        status,
        status,
        paymentStatus,
        paymentStatus,
        search,
        search,
        search,
        search,
        search,
        search,
        from,
        from,
        to,
        to,
        limit,
        offset,
      );
    res.json({
      waybills: rows,
      page,
      pages: Math.ceil(total / limit),
      total,
      countOnPage: rows.length,
    });
  },
);
router.post(
  "/ops/waybills/:id/status",
  requireAuth,
  requirePermission("waybills.manage"),
  async (req, res) => {
    const w = await db
      .prepare("SELECT * FROM waybills WHERE id=? OR reference=?")
      .get(req.params.id, req.params.id);
    if (!w) return res.status(404).json({ error: "Waybill not found." });
    const next = String(req.body?.status || ""),
      location = String(req.body?.location || "").trim(),
      notes = String(req.body?.notes || "").trim();
    const transitions = {
      submitted: ["under_review", "cancelled", "rejected"],
      under_review: [
        "awaiting_parcel_dropoff",
        "parcel_received",
        "rejected",
        "cancelled",
      ],
      awaiting_parcel_dropoff: ["parcel_received", "cancelled"],
      parcel_received: ["awaiting_payment", "paid", "cancelled"],
      awaiting_payment: ["paid", "cancelled"],
      paid: ["processed"],
      processed: ["ready_for_dispatch"],
      ready_for_dispatch: ["dispatched"],
      dispatched: ["in_transit"],
      in_transit: ["arrived_at_destination", "delivery_failed"],
      arrived_at_destination: [
        "awaiting_collection",
        "out_for_final_delivery",
        "delivered",
      ],
      awaiting_collection: ["delivered", "returned"],
      out_for_final_delivery: ["delivered", "delivery_failed"],
      delivery_failed: ["returned", "out_for_final_delivery"],
    };
    if (!(transitions[w.status] || []).includes(next))
      return res
        .status(409)
        .json({ error: `Cannot move a waybill from ${w.status} to ${next}.` });
    if (
      ["rejected", "cancelled", "delivery_failed", "returned"].includes(next) &&
      notes.length < 3
    )
      return res
        .status(400)
        .json({ error: "Add an operational note for this update." });
    if (
      [
        "paid",
        "processed",
        "ready_for_dispatch",
        "dispatched",
        "in_transit",
      ].includes(next) &&
      w.payment_status !== "successful"
    )
      return res
        .status(409)
        .json({
          error: "Confirm verified payment before processing or dispatch.",
        });
    let number = w.waybill_number;
    if (next === "processed" && !number) number = ref("DWB");
    const change = db.transaction(async () => {
      await db
        .prepare(
          "UPDATE waybills SET status=?,waybill_number=COALESCE(waybill_number,?),updated_at=now() WHERE id=?",
        )
        .run(next, number, w.id);
      await db
        .prepare(
          "INSERT INTO waybill_tracking_events (id,waybill_id,status,location,notes) VALUES (?,?,?,?,?)",
        )
        .run(id(), w.id, next, location || w.destination_city, notes || null);
    });
    await change();
    if (w.customer_id)
      await notify(
        w.customer_id,
        "Waybill update",
        `Waybill ${w.reference}: ${next.replaceAll("_", " ")}.`,
        "waybill",
        w.id,
      );
    await audit(
      req.user,
      "waybill.status_changed",
      "waybill",
      w.id,
      { status: w.status },
      { status: next, waybillNumber: number },
      notes,
      req.ip,
    );
    await flushTransactionalEmailOutboxBestEffort();
    res.json({ status: next, waybillNumber: number });
  },
);
router.post(
  "/ops/waybills/:id/payment",
  requireAuth,
  requirePermission("finance.manage"),
  async (req, res) => {
    const w = await db
      .prepare("SELECT * FROM waybills WHERE id=?")
      .get(req.params.id);
    if (!w) return res.status(404).json({ error: "Waybill not found." });
    const providerRef = String(req.body?.providerReference || "").trim();
    const paymentMethod = String(req.body?.paymentMethod || "").trim();
    if (!['cash','bank_transfer'].includes(paymentMethod))
      return res.status(400).json({error:'Choose cash or bank transfer for manual reconciliation. Paystack payments must be verified automatically.'});
    if (w.payment_status === "successful")
      return res.status(409).json({ error: "Payment was already reconciled." });
    if (!providerRef || req.body?.verified !== true)
      return res
        .status(400)
        .json({
          error:
            "Verify the payment using the provider reference before confirming.",
        });
    const paymentId = id(),
      paymentRef = ref("PAY");
    const record = db.transaction(async () => {
      await db
        .prepare(
          "UPDATE waybills SET payment_status='successful',status=CASE WHEN status='awaiting_payment' THEN 'paid' ELSE status END,updated_at=now() WHERE id=?",
        )
        .run(w.id);
      await db
        .prepare(
          "INSERT INTO payments (id,reference,user_id,waybill_id,amount,provider,provider_ref,status) VALUES (?,?,?,?,?,? ,?,'successful')",
        )
        .run(
          paymentId,
          paymentRef,
          w.customer_id,
          w.id,
          w.fee,
          "manual_reconciliation",
          providerRef,
        );
      await db
        .prepare(
          "INSERT INTO financial_ledger (id,reference,type,amount,related_id,related_type,description) VALUES (?,?,?,?,?,?,?)",
        )
        .run(
          id(),
          `LED-${paymentRef}`,
          "waybill_payment",
          w.fee,
          w.id,
          "waybill",
          `Reconciled payment ${providerRef}`,
        );
      if (w.status === "awaiting_payment")
        await db
          .prepare(
            "INSERT INTO waybill_tracking_events (id,waybill_id,status,location,notes) VALUES (?,?,?,?,?)",
          )
          .run(
            id(),
            w.id,
            "paid",
            w.destination_city,
            `Offline ${paymentMethod} payment reconciled by finance`,
          );
    });
    await record();
    if (w.customer_id)
      await notify(
        w.customer_id,
        "Waybill payment confirmed",
        `Payment for ${w.reference} has been reconciled.`,
        "payment",
        w.id,
      );
    await audit(
      req.user,
      "waybill.payment_reconciled",
      "waybill",
      w.id,
      { payment_status: w.payment_status },
      { payment_status: "successful", providerRef },
      "Provider transaction verified",
      req.ip,
    );
    await flushTransactionalEmailOutboxBestEffort();
    res.json({ status: "successful", paymentReference: paymentRef });
  },
);
router.get(
  "/ops/waybills/:id/label",
  requireAuth,
  requirePermission("waybills.manage"),
  async (req, res) => {
    const w = await db
      .prepare(
        "SELECT reference,waybill_number,sender_name,sender_phone,recipient_name,recipient_phone,origin,destination,destination_city,item_desc,weight,status FROM waybills WHERE id=?",
      )
      .get(req.params.id);
    if (!w) return res.status(404).json({ error: "Waybill not found." });
    if (!w.waybill_number)
      return res
        .status(409)
        .json({
          error: "Process the waybill to create a waybill number first.",
        });
    res.json({
      label: w,
      trackingUrl: `/track?ref=${encodeURIComponent(w.waybill_number)}`,
      barcodeValue: w.waybill_number,
    });
  },
);

router.get(
  "/ops/investors",
  requireAuth,
  requirePermission("investments.read"),
  async (req, res) => {
    const rows = await db
      .prepare(
        `SELECT i.user_id,i.address,i.id_type,i.verification_status,u.email,u.phone,u.status account_status,p.full_name,
    (SELECT COUNT(*) FROM investor_documents d WHERE d.investor_id=i.user_id) document_count FROM investors i JOIN users u ON u.id=i.user_id JOIN profiles p ON p.user_id=u.id ORDER BY i.created_at DESC`,
      )
      .all();
    res.json({ investors: rows });
  },
);
router.get(
  "/ops/investors/:id/documents",
  requireAuth,
  requirePermission("investments.read"),
  async (req, res) => {
    const i = await db
      .prepare("SELECT user_id FROM investors WHERE user_id=?")
      .get(req.params.id);
    if (!i) return res.status(404).json({ error: "Investor not found." });
    res.json({
      documents: await db
        .prepare(
          "SELECT id,doc_type,status,created_at FROM investor_documents WHERE investor_id=? ORDER BY created_at DESC",
        )
        .all(i.user_id),
    });
  },
);
router.post(
  "/ops/investors/:id/documents/:docId/status",
  requireAuth,
  requirePermission("investments.manage"),
  async (req, res) => {
    const status = String(req.body?.status || "");
    if (!["approved", "rejected"].includes(status))
      return res.status(400).json({ error: "Choose approved or rejected." });
    const doc = await db
      .prepare("SELECT * FROM investor_documents WHERE id=? AND investor_id=?")
      .get(req.params.docId, req.params.id);
    if (!doc) return res.status(404).json({ error: "Document not found." });
    await db
      .prepare("UPDATE investor_documents SET status=? WHERE id=?")
      .run(status, doc.id);
    await audit(
      req.user,
      `investor.document_${status}`,
      "investor_document",
      doc.id,
      { status: doc.status },
      { status },
      String(req.body?.reason || ""),
      req.ip,
    );
    res.json({ status });
  },
);
router.post(
  "/ops/investors/:id/decision",
  requireAuth,
  requirePermission("investments.manage"),
  async (req, res) => {
    const status = String(req.body?.status || ""),
      reason = String(req.body?.reason || "").trim();
    if (!["approved", "rejected"].includes(status))
      return res.status(400).json({ error: "Choose approved or rejected." });
    const investor = await db
      .prepare("SELECT * FROM investors WHERE user_id=?")
      .get(req.params.id);
    if (!investor)
      return res.status(404).json({ error: "Investor not found." });
    if (
      status === "approved" &&
      !(await db
        .prepare(
          "SELECT id FROM investor_documents WHERE investor_id=? AND status='approved' LIMIT 1",
        )
        .get(req.params.id))
    )
      return res
        .status(409)
        .json({
          error:
            "Review and approve an identity document before approving this investor.",
        });
    const update = db.transaction(async () => {
      await db
        .prepare("UPDATE investors SET verification_status=? WHERE user_id=?")
        .run(status, investor.user_id);
      await db
        .prepare("UPDATE users SET status=?,updated_at=now() WHERE id=?")
        .run(status === "approved" ? "active" : "rejected", investor.user_id);
      if (status !== "approved") await revokeAllSessions(investor.user_id);
    });
    await update();
    await notify(
      investor.user_id,
      `Investor verification ${status}`,
      reason || `Your investor verification is ${status}.`,
      "account",
    );
    await audit(
      req.user,
      `investor.verification_${status}`,
      "investor",
      investor.user_id,
      { status: investor.verification_status },
      { status },
      reason,
      req.ip,
    );
    res.json({ status });
  },
);

router.get(
  "/ops/admin-users",
  requireAuth,
  requireRole("super_admin"),
  async (_req, res) => {
    const admins = await db
      .prepare(
        `SELECT u.id,u.email,u.phone,u.role,u.status,u.created_at,p.full_name,r.description role_label
    FROM public.users u LEFT JOIN public.profiles p ON p.user_id=u.id LEFT JOIN public.roles r ON r.id=u.role
    WHERE u.role IN (${adminRoleSlots}) AND u.status<>'pending_verification' ORDER BY u.created_at DESC LIMIT 200`,
      )
      .all(...ADMIN_ROLE_IDS);
    const invitations = await db
      .prepare(
        `SELECT i.id,i.email,i.full_name,i.role,i.status,i.created_at,i.updated_at,i.last_sent_at,
    (SELECT MAX(t.expires_at) FROM public.admin_invitation_tokens t WHERE t.invitation_id=i.id AND t.used_at IS NULL AND t.revoked_at IS NULL) expires_at,
    p.full_name invited_by_name
    FROM public.admin_invitations i LEFT JOIN public.profiles p ON p.user_id=i.invited_by
    WHERE i.status IN ('pending','delivery_failed') ORDER BY i.created_at DESC LIMIT 100`,
      )
      .all();
    res.json({ admins, invitations });
  },
);

router.get(
  "/ops/admin-roles",
  requireAuth,
  requireRole("super_admin"),
  async (_req, res) => {
    const [roles, permissions, grants] = await Promise.all([
      db
        .prepare(
          `SELECT id,name,description FROM public.roles WHERE id IN (${adminRoleSlots}) ORDER BY CASE id WHEN 'super_admin' THEN 0 ELSE 1 END,name`,
        )
        .all(...ADMIN_ROLE_IDS),
      db
        .prepare("SELECT key,description FROM public.permissions ORDER BY key")
        .all(),
      db
        .prepare(
          `SELECT rp.role_id,p.key FROM public.role_permissions rp JOIN public.permissions p ON p.id=rp.permission_id WHERE rp.role_id IN (${adminRoleSlots}) ORDER BY p.key`,
        )
        .all(...ADMIN_ROLE_IDS),
    ]);
    res.json({
      roles: roles.map((role) => ({
        ...role,
        permissions: grants
          .filter((grant) => grant.role_id === role.id)
          .map((grant) => grant.key),
      })),
      permissions,
    });
  },
);

router.put(
  "/ops/admin-roles/:role/permissions",
  requireAuth,
  requireRole("super_admin"),
  async (req, res) => {
    const role = String(req.params.role || ""),
      raw = req.body?.permissionKeys;
    if (!ADMIN_ROLE_IDS.includes(role) || role === "super_admin")
      return res
        .status(400)
        .json({
          error:
            "Choose an editable administrative position. Super Administrator access is fixed.",
        });
    if (!Array.isArray(raw) || raw.length > 100)
      return res
        .status(400)
        .json({ error: "Provide a valid permission list." });
    const permissionKeys = [
      ...new Set(
        raw.map((value) => String(value || "").trim()).filter(Boolean),
      ),
    ];
    if (permissionKeys.includes("admin.manage"))
      return res
        .status(400)
        .json({
          error:
            "Administrator and role management stays exclusive to Super Administrators.",
        });
    const missingDependency = missingPermissionDependencies(permissionKeys)[0];
    if (missingDependency)
      return res
        .status(400)
        .json({
          error: `${missingDependency.permission} requires ${missingDependency.dependency}.`,
        });
    const catalog = await db
        .prepare("SELECT id,key FROM public.permissions")
        .all(),
      catalogByKey = new Map(catalog.map((item) => [item.key, item.id]));
    if (permissionKeys.some((key) => !catalogByKey.has(key)))
      return res
        .status(400)
        .json({
          error: "The permission list contains an unsupported capability.",
        });
    const previous = (
      await db
        .prepare(
          `SELECT p.key FROM public.role_permissions rp JOIN public.permissions p ON p.id=rp.permission_id WHERE rp.role_id=? ORDER BY p.key`,
        )
        .all(role)
    ).map((row) => row.key);
    const savePermissions = db.transaction(async () => {
      await db
        .prepare("DELETE FROM public.role_permissions WHERE role_id=?")
        .run(role);
      for (const key of permissionKeys)
        await db
          .prepare(
            "INSERT INTO public.role_permissions(role_id,permission_id) VALUES (?,?)",
          )
          .run(role, catalogByKey.get(key));
      await audit(
        req.user,
        "admin.role_permissions_updated",
        "role",
        role,
        { permissions: previous },
        { permissions: [...permissionKeys].sort() },
        "Super Administrator updated the access matrix.",
        req.ip,
      );
    });
    await savePermissions();
    res.json({
      role,
      permissions: [...permissionKeys].sort(),
      message: "Role permissions updated.",
    });
  },
);

router.post(
  "/ops/admin-users",
  requireAuth,
  requireRole("super_admin"),
  async (req, res) => {
    const fullName = String(req.body?.fullName || "").trim(),
      email = String(req.body?.email || "")
        .trim()
        .toLowerCase(),
      role = String(req.body?.role || req.body?.position || "");
    if (
      fullName.length < 2 ||
      fullName.length > 100 ||
      !/^\S+@\S+\.\S+$/.test(email) ||
      email.length > 180
    )
      return res
        .status(400)
        .json({ error: "Enter a valid full name and email address." });
    if (!ADMIN_ROLE_IDS.includes(role))
      return res
        .status(400)
        .json({ error: "Choose a supported administrative position." });
    if (!isEmailConfigured())
      return res
        .status(503)
        .json({
          error:
            "Admin invitation email is not configured. Set RESEND_API_KEY, RESEND_FROM_EMAIL and APP_URL before inviting administrators.",
        });
    let inviteOrigin;
    try {
      inviteOrigin = adminInvitationOrigin();
    } catch {
      return res
        .status(503)
        .json({
          error:
            "APP_URL must be a valid public HTTPS origin before sending administrator invitations.",
        });
    }
    const existing = await db
      .prepare(
        `SELECT u.id,u.role,u.status,
      EXISTS (SELECT 1 FROM public.admin_invitations i WHERE i.auth_user_id=u.id AND i.status='revoked') revoked_invite,
      EXISTS (SELECT 1 FROM public.admin_invitations i WHERE i.auth_user_id=u.id AND i.status<>'revoked') live_invite
    FROM public.users u WHERE lower(u.email)=?`,
      )
      .get(email);
    // A cancelled invitation leaves a deactivated, never-activated account behind;
    // inviting the same address again reuses it instead of locking the email out.
    const reuse =
      existing &&
      ADMIN_ROLE_IDS.includes(existing.role) &&
      existing.status === "deactivated" &&
      existing.revoked_invite &&
      !existing.live_invite;
    if (existing && !reuse)
      return res
        .status(409)
        .json({ error: "An account already exists for this email address." });
    let provisioned;
    try {
      provisioned = reuse
        ? await reprovisionSupabasePendingAdmin({
            userId: existing.id,
            email,
            fullName,
            role,
          })
        : await createSupabasePendingAdmin({ email, fullName, role });
    } catch (error) {
      return res
        .status(error?.status || 409)
        .json({
          error: error?.status
            ? error.message
            : "Unable to prepare this invitation.",
        });
    }
    const invitationId = id(),
      tokenId = id(),
      expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const tokenDigest = crypto
      .createHash("sha256")
      .update(provisioned.token)
      .digest("hex");
    try {
      const saveInvitation = db.transaction(async () => {
        if (reuse) {
          const revived = await db
            .prepare(
              `UPDATE public.users SET role=?,status='pending_verification',email_verified=0,updated_at=now()
          WHERE id=? AND status='deactivated'`,
            )
            .run(role, provisioned.user.id);
          if (revived.changes !== 1)
            throw Object.assign(
              new Error(
                "This account changed while the invitation was prepared. Refresh and retry.",
              ),
              { status: 409 },
            );
          await db
            .prepare(
              `INSERT INTO public.profiles(user_id,full_name) VALUES (?,?)
          ON CONFLICT (user_id) DO UPDATE SET full_name=excluded.full_name`,
            )
            .run(provisioned.user.id, fullName);
        } else {
          await db
            .prepare(
              `INSERT INTO public.users(id,email,phone,role,status,email_verified) VALUES (?,?,NULL,?,'pending_verification',0)`,
            )
            .run(provisioned.user.id, email, role);
          await db
            .prepare(
              "INSERT INTO public.profiles(user_id,full_name) VALUES (?,?)",
            )
            .run(provisioned.user.id, fullName);
        }
        await db
          .prepare(
            `INSERT INTO public.admin_invitations(id,email,full_name,role,auth_user_id,invited_by,status)
        VALUES (?,?,?,?,?,?,'pending')`,
          )
          .run(
            invitationId,
            email,
            fullName,
            role,
            provisioned.user.id,
            req.user.id,
          );
        await db
          .prepare(
            "INSERT INTO public.admin_invitation_tokens(id,invitation_id,token_digest,expires_at) VALUES (?,?,?,?)",
          )
          .run(tokenId, invitationId, tokenDigest, expiresAt);
        await audit(
          req.user,
          "admin.invitation_created",
          "admin_invitation",
          invitationId,
          null,
          { email, fullName, role, status: "pending" },
          null,
          req.ip,
        );
      });
      await saveInvitation();
    } catch (error) {
      try {
        if (reuse) await markSupabaseAdminInviteRevoked(provisioned.user.id);
        else await getSupabaseAdmin().auth.admin.deleteUser(provisioned.user.id);
      } catch {}
      if (error?.status)
        return res.status(error.status).json({ error: error.message });
      return res
        .status(409)
        .json({ error: "The administrator invitation could not be saved." });
    }
    const inviteLink = adminInvitationUrl(inviteOrigin, {
      id: invitationId,
      email,
      role,
      token: provisioned.token,
    });
    try {
      await sendEmail({
        to: email,
        ...createAdminInviteEmailTemplate({
          name: fullName,
          email,
          role,
          actionUrl: inviteLink,
        }),
        idempotencyKey: `admin-invite-${invitationId}-${tokenDigest.slice(0, 16)}`,
      });
      await db
        .prepare(
          "UPDATE public.admin_invitations SET status='pending',last_sent_at=now(),updated_at=now() WHERE id=?",
        )
        .run(invitationId);
      await audit(
        req.user,
        "admin.invitation_sent",
        "admin_invitation",
        invitationId,
        { status: "pending" },
        { email, role, delivery: "sent" },
        null,
        req.ip,
      );
      res
        .status(201)
        .json({
          id: invitationId,
          email,
          role,
          status: "pending",
          emailSent: true,
          message: `Invitation sent to ${email}.`,
        });
    } catch (error) {
      await db
        .prepare(
          "UPDATE public.admin_invitations SET status='delivery_failed',updated_at=now() WHERE id=?",
        )
        .run(invitationId);
      await audit(
        req.user,
        "admin.invitation_delivery_failed",
        "admin_invitation",
        invitationId,
        { status: "pending" },
        { email, role, delivery: "failed" },
        "Email provider rejected or did not confirm delivery.",
        req.ip,
      );
      logger.warn("admin.invitation_email_failed", {
        requestId: req.requestId,
        invitationId,
        status: error?.status || 502,
      });
      res
        .status(202)
        .json({
          id: invitationId,
          email,
          role,
          status: "delivery_failed",
          emailSent: false,
          message:
            "The invitation is saved, but the email did not send. Use Resend invitation to try again.",
        });
    }
  },
);

router.post(
  "/ops/admin-invitations/:id/resend",
  requireAuth,
  requireRole("super_admin"),
  async (req, res) => {
    if (!isEmailConfigured())
      return res
        .status(503)
        .json({ error: "Admin invitation email is not configured." });
    let inviteOrigin;
    try {
      inviteOrigin = adminInvitationOrigin();
    } catch {
      return res
        .status(503)
        .json({
          error:
            "APP_URL must be a valid public HTTPS origin before sending administrator invitations.",
        });
    }
    const invite = await db
      .prepare(
        `SELECT id,email,full_name,role,status,auth_user_id FROM public.admin_invitations
    WHERE id=? AND status IN ('pending','delivery_failed')`,
      )
      .get(req.params.id);
    if (!invite)
      return res
        .status(404)
        .json({ error: "A pending invitation was not found." });
    const user = await db
      .prepare("SELECT status,role FROM public.users WHERE id=?")
      .get(invite.auth_user_id);
    if (
      !user ||
      user.status !== "pending_verification" ||
      user.role !== invite.role
    )
      return res
        .status(409)
        .json({ error: "This invitation is no longer available." });
    let token;
    try {
      token = await sendSupabaseRecovery(invite.email);
    } catch (error) {
      return res
        .status(error?.status || 503)
        .json({
          error:
            "A fresh secure invite could not be created. Try again shortly.",
        });
    }
    const tokenId = id(),
      tokenDigest = crypto.createHash("sha256").update(token).digest("hex"),
      expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const saveResentToken = db.transaction(async () => {
      await db
        .prepare(
          "UPDATE public.admin_invitation_tokens SET revoked_at=now() WHERE invitation_id=? AND used_at IS NULL AND revoked_at IS NULL",
        )
        .run(invite.id);
      await db
        .prepare(
          "INSERT INTO public.admin_invitation_tokens(id,invitation_id,token_digest,expires_at) VALUES (?,?,?,?)",
        )
        .run(tokenId, invite.id, tokenDigest, expiresAt);
      await audit(
        req.user,
        "admin.invitation_resent",
        "admin_invitation",
        invite.id,
        { status: invite.status },
        { email: invite.email, role: invite.role, delivery: "pending" },
        null,
        req.ip,
      );
    });
    await saveResentToken();
    try {
      await sendEmail({
        to: invite.email,
        ...createAdminInviteEmailTemplate({
          name: invite.full_name,
          email: invite.email,
          role: invite.role,
          actionUrl: adminInvitationUrl(inviteOrigin, {
            id: invite.id,
            email: invite.email,
            role: invite.role,
            token,
          }),
        }),
        idempotencyKey: `admin-invite-${invite.id}-${tokenDigest.slice(0, 16)}`,
      });
      await db
        .prepare(
          "UPDATE public.admin_invitations SET status='pending',last_sent_at=now(),updated_at=now() WHERE id=?",
        )
        .run(invite.id);
      await audit(
        req.user,
        "admin.invitation_sent",
        "admin_invitation",
        invite.id,
        { status: invite.status },
        { email: invite.email, role: invite.role, delivery: "sent" },
        null,
        req.ip,
      );
      res.json({
        id: invite.id,
        email: invite.email,
        status: "pending",
        message: `A fresh invitation was sent to ${invite.email}.`,
      });
    } catch (error) {
      await db
        .prepare(
          "UPDATE public.admin_invitations SET status='delivery_failed',updated_at=now() WHERE id=?",
        )
        .run(invite.id);
      await audit(
        req.user,
        "admin.invitation_delivery_failed",
        "admin_invitation",
        invite.id,
        { status: invite.status },
        { email: invite.email, role: invite.role, delivery: "failed" },
        "Email provider rejected or did not confirm delivery.",
        req.ip,
      );
      logger.warn("admin.invitation_resend_failed", {
        requestId: req.requestId,
        invitationId: invite.id,
        status: error?.status || 502,
      });
      res
        .status(202)
        .json({
          id: invite.id,
          email: invite.email,
          status: "delivery_failed",
          message:
            "The invitation remains pending, but email was not confirmed. Resend it again when ready.",
        });
    }
  },
);

router.post(
  "/ops/admin-invitations/:id/revoke",
  requireAuth,
  requireRole("super_admin"),
  async (req, res) => {
    const invite = await db
      .prepare(
        `SELECT id,email,full_name,role,status,auth_user_id FROM public.admin_invitations
    WHERE id=? AND status IN ('pending','delivery_failed')`,
      )
      .get(req.params.id);
    if (!invite)
      return res
        .status(404)
        .json({ error: "A pending invitation was not found." });
    try {
      const revoke = db.transaction(async () => {
        const updated = await db
          .prepare(
            `UPDATE public.admin_invitations SET status='revoked',revoked_at=now(),updated_at=now()
        WHERE id=? AND status IN ('pending','delivery_failed')`,
          )
          .run(invite.id);
        if (updated.changes !== 1)
          throw Object.assign(
            new Error("This invitation was already accepted or cancelled."),
            { status: 409 },
          );
        await db
          .prepare(
            "UPDATE public.admin_invitation_tokens SET revoked_at=now() WHERE invitation_id=? AND used_at IS NULL AND revoked_at IS NULL",
          )
          .run(invite.id);
        await db
          .prepare(
            "UPDATE public.users SET status='deactivated',updated_at=now() WHERE id=? AND status='pending_verification'",
          )
          .run(invite.auth_user_id);
        await audit(
          req.user,
          "admin.invitation_revoked",
          "admin_invitation",
          invite.id,
          { status: invite.status },
          { email: invite.email, role: invite.role, status: "revoked" },
          "Super Administrator cancelled the invitation.",
          req.ip,
        );
      });
      await revoke();
    } catch (error) {
      return res
        .status(error?.status || 409)
        .json({
          error: error?.status
            ? error.message
            : "The invitation could not be cancelled.",
        });
    }
    // The database already refuses this account; also void it in Supabase Auth.
    await markSupabaseAdminInviteRevoked(invite.auth_user_id).catch((error) =>
      logger.warn("admin.invitation_revoke_auth_sync_failed", {
        requestId: req.requestId,
        invitationId: invite.id,
        status: error?.status || 503,
      }),
    );
    res.json({
      id: invite.id,
      status: "revoked",
      message: `Invitation for ${invite.email} cancelled. You can invite this address again.`,
    });
  },
);

router.patch(
  "/ops/admin-users/:userId/role",
  requireAuth,
  requireRole("super_admin"),
  async (req, res) => {
    const role = String(req.body?.role || "");
    if (!ADMIN_ROLE_IDS.includes(role))
      return res
        .status(400)
        .json({ error: "Choose a supported administrative role." });
    const target = await db
      .prepare(
        "SELECT u.id,u.email,u.role,u.status,p.full_name FROM public.users u LEFT JOIN public.profiles p ON p.user_id=u.id WHERE u.id=? AND u.role IN (" +
          adminRoleSlots +
          ")",
      )
      .get(req.params.userId, ...ADMIN_ROLE_IDS);
    if (!target)
      return res.status(404).json({ error: "Administrator not found." });
    if (target.status !== "active")
      return res
        .status(409)
        .json({
          error:
            "Only active administrators can change roles. Resend or complete their invitation first.",
        });
    if (target.role === role)
      return res.json({
        id: target.id,
        role,
        message: "That administrator already has this position.",
      });
    if (target.id === req.user.id)
      return res
        .status(400)
        .json({ error: "You cannot change your own administrator role." });
    if (target.role === "super_admin" && role !== "super_admin") {
      const activeCount = Number(
        (
          await db
            .prepare(
              "SELECT COUNT(*) total FROM public.users WHERE role='super_admin' AND status='active'",
            )
            .get()
        )?.total || 0,
      );
      if (activeCount <= 1)
        return res
          .status(409)
          .json({
            error: "At least one active Super Administrator must remain.",
          });
    }
    const admin = getSupabaseAdmin(),
      authResult = await admin.auth.admin.getUserById(target.id);
    if (authResult.error || !authResult.data?.user)
      return res
        .status(503)
        .json({
          error:
            "The administrator identity service is temporarily unavailable.",
        });
    const oldMetadata = authResult.data.user.app_metadata || {},
      newMetadata = {
        ...oldMetadata,
        role,
        status: target.status,
        session_version: crypto.randomUUID(),
      };
    const { error: updateError } = await admin.auth.admin.updateUserById(
      target.id,
      { app_metadata: newMetadata },
    );
    if (updateError)
      return res
        .status(503)
        .json({
          error:
            "The administrator role could not be synchronized with sign-in.",
        });
    try {
      const updateRole = db.transaction(async () => {
        if (target.role === "super_admin" || role === "super_admin") {
          const activeSuperAdmins = await db
            .prepare(
              "SELECT id FROM public.users WHERE role='super_admin' AND status='active' ORDER BY id FOR UPDATE",
            )
            .all();
          if (
            target.role === "super_admin" &&
            role !== "super_admin" &&
            activeSuperAdmins.length <= 1
          )
            throw Object.assign(
              new Error("At least one active Super Administrator must remain."),
              { status: 409 },
            );
        }
        const locked = await db
          .prepare("SELECT role,status FROM public.users WHERE id=? FOR UPDATE")
          .get(target.id);
        if (
          !locked ||
          locked.role !== target.role ||
          locked.status !== "active"
        )
          throw Object.assign(
            new Error(
              "The administrator changed while this update was in progress. Refresh and retry.",
            ),
            { status: 409 },
          );
        await db
          .prepare("UPDATE public.users SET role=?,updated_at=now() WHERE id=?")
          .run(role, target.id);
        await audit(
          req.user,
          "admin.role_changed",
          "user",
          target.id,
          { role: target.role },
          { role },
          "Administrator role updated by Super Administrator.",
          req.ip,
        );
      });
      await updateRole();
    } catch (error) {
      try {
        const current = await db
          .prepare("SELECT role,status FROM public.users WHERE id=?")
          .get(target.id);
        const latest = await admin.auth.admin.getUserById(target.id),
          latestMetadata = latest.data?.user?.app_metadata || {};
        if (
          !latest.error &&
          latestMetadata.session_version === newMetadata.session_version
        ) {
          await admin.auth.admin.updateUserById(target.id, {
            app_metadata: {
              ...latestMetadata,
              role: current?.role || target.role,
              status: current?.status || target.status,
              session_version: crypto.randomUUID(),
            },
          });
        }
      } catch {}
      return res
        .status(error?.status || 409)
        .json({
          error: error?.status
            ? error.message
            : "The administrator role could not be saved.",
        });
    }
    res.json({
      id: target.id,
      role,
      roleLabel: ADMIN_ROLE_LABELS[role],
      message:
        "Administrator role updated. Their active sessions were signed out.",
    });
  },
);

router.get(
  "/ops/rider-agreement",
  requireAuth,
  requirePermission("settings.manage"),
  async (_req, res) => {
    const version =
      (
        await db
          .prepare(
            "SELECT value FROM system_settings WHERE key='current_rider_agreement_version'",
          )
          .get()
      )?.value || "";
    const text =
      (
        await db
          .prepare(
            "SELECT value FROM system_settings WHERE key='current_rider_agreement_text'",
          )
          .get()
      )?.value || "";
    res.json({ version, text });
  },
);
router.post(
  "/ops/rider-agreement",
  requireAuth,
  requirePermission("settings.manage"),
  async (req, res) => {
    const version = String(req.body?.version || "").trim(),
      text = String(req.body?.text || "").trim();
    if (
      !/^[A-Za-z0-9._-]{1,40}$/.test(version) ||
      text.length < 100 ||
      text.length > 10000
    )
      return res
        .status(400)
        .json({
          error:
            "Provide a short agreement version and at least 100 characters of approved rider agreement text.",
        });
    const before =
      (
        await db
          .prepare(
            "SELECT value FROM system_settings WHERE key='current_rider_agreement_version'",
          )
          .get()
      )?.value || "";
    const save = db.transaction(async () => {
      await db
        .prepare(
          "INSERT INTO system_settings (key,value,updated_at) VALUES ('current_rider_agreement_version',?,now()) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
        )
        .run(version);
      await db
        .prepare(
          "INSERT INTO system_settings (key,value,updated_at) VALUES ('current_rider_agreement_text',?,now()) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
        )
        .run(text);
    });
    await save();
    if (before && before !== version) {
      for (const r of await db
        .prepare("SELECT user_id FROM riders WHERE approval_status='approved'")
        .all())
        await notify(
          r.user_id,
          "Rider agreement updated",
          "Review and accept the current agreement before going online or accepting new jobs.",
          "account",
        );
    }
    await audit(
      req.user,
      "rider_agreement.updated",
      "system_settings",
      "rider_agreement",
      { version: before },
      { version },
      "Current rider agreement published",
      req.ip,
    );
    res.json({ version });
  },
);

export default router;
