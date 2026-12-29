import type { Queue } from "bullmq";
import type pg from "pg";
import type { ExtractBillJobData } from "./processor.js";

/**
 * Enqueues an extraction job with a deterministic jobId while removing any prior
 * completed or failed job with the same ID so retries and stuck-job recovery always run.
 */
export async function enqueueExtractBillIdempotent(
  queue: Queue<ExtractBillJobData>,
  data: ExtractBillJobData
): Promise<void> {
  const jobId = `extract-${data.shopId}-${data.billId}`;
  const existing = await queue.getJob(jobId);
  if (existing && ((await existing.isCompleted()) || (await existing.isFailed()))) {
    await existing.remove();
  }
  await queue.add("extract-bill", data, {
    jobId,
    attempts: 3,
    backoff: { type: "exponential", delay: 2000 },
    removeOnComplete: 100,
    removeOnFail: 200,
  });
}

/**
 * Finds bills stuck in `uploaded` or `processing` longer than `staleSeconds`
 * using the narrow `worker_list_stuck_bills` SECURITY DEFINER function and re-enqueues them.
 */
export async function recoverStuckBills(
  appPool: pg.Pool,
  enqueueFn: (data: ExtractBillJobData) => Promise<void>,
  staleSeconds = 300
): Promise<number> {
  const res = await appPool.query<{ shop_id: string; bill_id: string }>(
    "SELECT shop_id, bill_id FROM worker_list_stuck_bills($1)",
    [staleSeconds]
  );

  for (const row of res.rows) {
    await enqueueFn({ shopId: row.shop_id, billId: row.bill_id });
  }
  return res.rowCount ?? res.rows.length;
}
