# Paystack go-live checklist

## Payment states

`pending` is the created intent; `initiated` has a hosted checkout link; `successful` means Paystack success was authenticated and the expected reference, NGN currency, and Kobo amount matched; `failed` is a provider failure; `under_review` is verified investment funding needing capacity review; `refunded` means the full Kobo amount has been processed as refunds. The database guard permits only the supported transitions, including `failed` to `successful` when a later verified success corrects an earlier failure. Partial refunds leave the payment `successful` and are tracked in `refunds`.

## Before enabling checkout

1. Apply all Supabase migrations through `202612050001_payment_reliability.sql` in the test environment. Confirm that `payments.amount`, `refunds.amount`, and order prices are integer Kobo. Do not run a live transaction during this review.
2. Set `PAYSTACK_MODE=test`, `PAYMENTS_ENABLED=true`, and a server-only `PAYSTACK_SECRET_KEY=sk_test_...`. Set `PAYSTACK_WEBHOOK_SECRET=whsec_...` for the test-mode signing secret. Hosted checkout does not require a public key in the browser.
3. Set `APP_URL`, `PAYMENT_CALLBACK_URL`, and `PAYSTACK_WEBHOOK_URL` to the actual test deployment origin. Register the webhook URL in Paystack Developers > API configuration. Confirm it delivers `Paystack-Signature`; the deprecated `X-Paystack-Signature` is supported only as a fallback.
4. Enable `charge.success`, `refund.pending`, `refund.processing`, `refund.processed`, and `refund.failed`. Paystack Transfers are not implemented, so transfer events are not used by this app.
5. In test mode, complete one delivery, waybill, Market Run, and investment checkout. Compare the displayed NGN total with Paystack's Kobo amount and the database payment/ledger rows. Run failure, abandonment, duplicate webhook, refresh, and webhook-before-return cases. Test a partial and a full refund, including duplicate refund webhooks. Check the payment confirmation email if Resend is configured.
6. Confirm in the Paystack dashboard whether DigiTrans absorbs Paystack processing fees and whether your published prices include any applicable VAT. The application sends the exact stored service price as the customer charge; it does not add Paystack fees or VAT at checkout. Confirm this policy with Finance before launch.
7. Confirm the Paystack webhook source IP allowlist in the current docs and, if your Vercel firewall setup supports reliable source-IP rules behind its proxy, restrict the endpoint there. Signature verification remains mandatory.

## Switching to live after account verification

1. Change environment variables only: `PAYSTACK_MODE=live`, `PAYSTACK_SECRET_KEY=sk_live_...`, `PAYSTACK_WEBHOOK_SECRET` to the live signing secret, `PAYMENTS_ENABLED=true`, and environment-specific callback/webhook URLs. `PAYSTACK_PUBLIC_KEY` is optional and unused by hosted checkout.
2. Register and verify the live webhook URL and events in the Paystack dashboard. Verify the public URL reaches the Vercel Function and the callback returns to the correct origin.
3. Make a separately approved small live transaction, then confirm the payment, related order, ledger, receipt page, email, and Paystack dashboard agree. This checklist does not authorize a live charge.

## First 48 hours

- Review failed webhook deliveries, `pending`/`initiated` payments older than 15 minutes, `under_review` investment payments, and `requested`/`pending` refunds. Use Finance → Payments → **Check pending** to reverify old payment attempts and refunds with a provider ID.
- Compare Paystack transaction and refund exports with DigiTrans payments, refunds, and ledger totals daily. For a `requested` refund without a provider ID, find its Paystack refund ID in the dashboard and call the finance-only `POST /api/payments/refunds/:id/reconcile` endpoint with `{ "providerId": 12345 }`. This verifies the refund with Paystack before updating DigiTrans. Do not create another refund until the first is resolved.
- Watch API 401/429/503 rates, reconciliation errors, Paystack webhook retries, and notification/email outbox failures. Keep `PAYMENTS_ENABLED=false` available as the emergency checkout switch.

## Local signed webhook test

Use a disposable local database and a pending test payment. The script sends only to localhost and does not call Paystack:

```sh
node --env-file=.env scripts/simulate-paystack-webhook.mjs http://127.0.0.1:3000/api/payments/paystack/webhook PAY-TEST-REFERENCE 250000 success
```

Do not use a live key with this script. Verify that sending the same event twice creates one ledger entry.
