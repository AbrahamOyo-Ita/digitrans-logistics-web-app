// Single source of truth for the Market Run lifecycle, shared by the API and
// the workspace UI so the screen only ever offers moves the server accepts.
//
// submitted ─▶ under_review ─▶ (estimate) awaiting_customer_approval
//   customer: approve ─▶ approved | request change ─▶ customer_countered | cancel
//   ops on counter: accept ─▶ approved | send revised estimate ─▶ awaiting_customer_approval
// approved ─▶ agent_assigned ─▶ [payment verified] shopping_in_progress
//   ─▶ awaiting_expense_review ─▶ expense_approved ─▶ awaiting_delivery_assignment
//   (spend more than 5% over the paid shopping estimate ─▶ awaiting_overage_approval,
//    where the customer approves ─▶ expense_approved or declines ─▶ awaiting_expense_review)
//   ─▶ assigned_to_rider ─▶ in_transit ─▶ delivered

export const MARKET_RUN_TRANSITIONS = Object.freeze({
  submitted: ['under_review', 'rejected', 'cancelled'],
  under_review: ['rejected', 'cancelled'],
  awaiting_customer_approval: ['cancelled'],
  customer_countered: ['cancelled'],
  approved: ['agent_assigned', 'cancelled'],
  agent_assigned: ['shopping_in_progress', 'cancelled'],
  shopping_in_progress: ['awaiting_expense_review'],
  awaiting_expense_review: ['expense_approved', 'shopping_in_progress'],
  awaiting_overage_approval: [],
  expense_approved: ['awaiting_delivery_assignment'],
  awaiting_delivery_assignment: ['assigned_to_rider'],
  assigned_to_rider: ['in_transit'],
  in_transit: ['delivered'],
  delivered: [],
  cancelled: [],
  rejected: [],
});

// Statuses in which operations may (re)send an estimate. Once the customer has
// approved, the price is locked so it can never change under a payment.
export const MARKET_RUN_ESTIMATE_STATUSES = Object.freeze([
  'submitted',
  'under_review',
  'awaiting_customer_approval',
  'customer_countered',
]);

// Procurement spends money, so it only starts after the payment is verified.
export const MARKET_RUN_REQUIRES_PAYMENT = Object.freeze([
  'shopping_in_progress',
  'awaiting_expense_review',
  'awaiting_overage_approval',
  'expense_approved',
  'awaiting_delivery_assignment',
  'assigned_to_rider',
  'in_transit',
  'delivered',
]);

export const MARKET_RUN_PAYABLE_STATUSES = Object.freeze(['approved', 'agent_assigned']);

export function nextMarketRunStatuses(status) {
  return MARKET_RUN_TRANSITIONS[status] || [];
}

export function canMoveMarketRun(from, to) {
  return nextMarketRunStatuses(from).includes(to);
}

// Expenses can be logged only while the agent is shopping or under review.
export const MARKET_RUN_EXPENSE_STATUSES = Object.freeze(['shopping_in_progress', 'awaiting_expense_review']);

// PRD 6.4: actual spend more than 5% above the paid shopping estimate needs the customer's approval.
export const MARKET_RUN_OVERAGE_TOLERANCE_PCT = 5;

/** Integer-kobo reconciliation of actual spend against the paid shopping estimate. */
export function reconcileMarketRunSpend(paidItemsKobo, actualKobo) {
  const paid = Math.max(0, Math.round(Number(paidItemsKobo) || 0));
  const actual = Math.max(0, Math.round(Number(actualKobo) || 0));
  const difference = actual - paid;
  // actual > paid * 1.05, kept in integers: actual * 100 > paid * 105.
  const needsApproval = actual * 100 > paid * (100 + MARKET_RUN_OVERAGE_TOLERANCE_PCT);
  return { paid, actual, difference, needsApproval };
}
