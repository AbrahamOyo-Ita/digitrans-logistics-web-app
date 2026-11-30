import crypto from "node:crypto";
import db from "./db.js";
import { logger } from "./logger.js";

const configured = () =>
  Boolean(
    String(process.env.NOTIFICATION_WEBHOOK_URL || "").trim() &&
    String(process.env.NOTIFICATION_WEBHOOK_SECRET || "").trim(),
  );
export async function processMultichannelNotifications({ limit = 50 } = {}) {
  if (!configured())
    return { processed: 0, delivered: 0, failed: 0, configured: false };
  const claim = db.transaction(async () => {
    const pending = await db
      .prepare(
        `SELECT id FROM public.multichannel_notification_outbox WHERE status IN ('pending','failed') AND next_attempt_at<=now() ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT ?`,
      )
      .all(Math.min(100, Math.max(1, limit)));
    const rows = [];
    for (const item of pending) {
      const row = await db
        .prepare(
          "UPDATE public.multichannel_notification_outbox SET status='processing',attempts=attempts+1 WHERE id=? RETURNING *",
        )
        .get(item.id);
      if (row) rows.push(row);
    }
    return rows;
  });
  const rows = await claim();
  let delivered = 0,
    failed = 0;
  for (const row of rows) {
    const body = JSON.stringify({
      id: row.id,
      userId: row.user_id,
      channels: row.channels,
      payload: row.payload,
    });
    const signature = crypto
      .createHmac("sha256", process.env.NOTIFICATION_WEBHOOK_SECRET)
      .update(body)
      .digest("hex");
    try {
      const response = await fetch(process.env.NOTIFICATION_WEBHOOK_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-DigiTrans-Signature": signature,
          "Idempotency-Key": row.id,
        },
        body,
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok)
        throw new Error(`Notification gateway returned ${response.status}`);
      const result = await response.json().catch(() => ({}));
      await db
        .prepare(
          "UPDATE public.multichannel_notification_outbox SET status='delivered',provider_reference=?,delivered_at=now(),last_error=NULL WHERE id=?",
        )
        .run(
          String(result.reference || result.id || "").slice(0, 200) || null,
          row.id,
        );
      delivered++;
    } catch (error) {
      const delay = Math.min(
        3600,
        30 * 2 ** Math.min(6, Number(row.attempts || 0)),
      );
      await db
        .prepare(
          "UPDATE public.multichannel_notification_outbox SET status='failed',last_error=?,next_attempt_at=now()+make_interval(secs=>?) WHERE id=?",
        )
        .run(
          String(error.message || "Gateway failure").slice(0, 300),
          delay,
          row.id,
        );
      logger.warn("notification.gateway_failed", { outboxId: row.id, error });
      failed++;
    }
  }
  return { processed: rows.length, delivered, failed, configured: true };
}
