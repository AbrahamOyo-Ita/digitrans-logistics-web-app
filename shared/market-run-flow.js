// Single source of truth for the Market Run lifecycle, shared by the API and
// the workspace UI so the screen only ever offers moves the server accepts.
//
// submitted ─▶ under_review ─▶ (estimate) awaiting_customer_approval
//   customer: approve ─▶ approved | request change ─▶ customer_countered | cancel
//   ops on counter: accept ─▶ approved | send revised estimate ─▶ awaiting_customer_approval
// approved ─▶ agent_assigned ─▶ [payment verified] shopping_in_progress
//   ─▶ awaiting_expense_review ─▶ expense_approved ─▶ awaiting_delivery_assignment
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
