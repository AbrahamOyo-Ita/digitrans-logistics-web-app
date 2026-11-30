-- Convert every persisted monetary value from legacy whole-Naira units to Kobo.
-- The migration ledger guarantees this runs once. All application writes after
-- this migration use Kobo and payment providers receive the stored value as-is.

UPDATE public.pricing_versions SET
  base_fee=base_fee*100, per_km=per_km*100, min_fee=min_fee*100,
  student_flat=student_flat*100, scheduled_surcharge=scheduled_surcharge*100,
  special_charge=special_charge*100, market_runs_fee=market_runs_fee*100;
UPDATE public.waybill_pricing SET price=price*100;
UPDATE public.deliveries SET declared_value=declared_value*100, fee=fee*100;
UPDATE public.market_runs SET budget_estimate=budget_estimate*100, service_fee=service_fee*100,
  estimated_items_cost=estimated_items_cost*100, final_total=final_total*100;
UPDATE public.market_run_expenses SET amount=amount*100;
UPDATE public.waybills SET declared_value=declared_value*100, fee=fee*100;
UPDATE public.payments SET amount=amount*100;
UPDATE public.refunds SET amount=amount*100;
UPDATE public.rider_earnings SET eligible_fee=eligible_fee*100, rider_earnings=rider_earnings*100, digitrans_share=digitrans_share*100;
UPDATE public.rider_settlements SET total_payable=total_payable*100;
UPDATE public.rider_settlement_items SET amount=amount*100;
UPDATE public.withdrawal_requests SET amount=amount*100;
UPDATE public.rider_withdrawal_items SET amount=amount*100;
UPDATE public.financial_ledger SET amount=amount*100;
UPDATE public.opportunities SET min_investment=min_investment*100, max_investment=max_investment*100, capacity=capacity*100;
UPDATE public.investment_applications SET amount=amount*100;
UPDATE public.investments SET principal=principal*100;
UPDATE public.investment_earnings SET projected_amount=projected_amount*100, actual_amount=actual_amount*100;
UPDATE public.investment_withdrawals SET amount=amount*100;

COMMENT ON COLUMN public.deliveries.fee IS 'Integer Kobo. 100 Kobo = NGN 1.';
COMMENT ON COLUMN public.payments.amount IS 'Integer Kobo. Must match payment-provider amount exactly.';
COMMENT ON COLUMN public.financial_ledger.amount IS 'Signed integer Kobo.';
