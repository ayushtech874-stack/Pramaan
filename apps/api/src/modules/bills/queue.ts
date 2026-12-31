import { Queue } from "bullmq";
import { Redis } from "ioredis";

export const EXTRACT_BILL_QUEUE_NAME = "extract-bill";

export interface ExtractBillJobData {
  shopId: string;
  billId: string;
}

export interface BillJobQueue {
  enqueueExtractBill(data: ExtractBillJobData): Promise<void>;
  close(): Promise<void>;
}

/**
 * BullMQ-backed queue for asynchronous bill extraction jobs.
 * Uses deterministic jobId `<shopId>-<billId>` so duplicate enqueues are idempotent.
 */
export class BullMqBillJobQueue implements BillJobQueue {
  readonly queueName: string;
  private readonly connection: Redis;
  private readonly queue: Queue<ExtractBillJobData>;

  constructor(
    redisUrl: string,
    queueName: string = process.env.EXTRACT_BILL_QUEUE_NAME || EXTRACT_BILL_QUEUE_NAME
  ) {
    this.queueName = queueName;
    this.connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
    this.queue = new Queue<ExtractBillJobData>(this.queueName, {
      connection: this.connection,
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: "exponential", delay: 2000 },
        removeOnComplete: 100,
        removeOnFail: 200,
      },
    });
  }

  async enqueueExtractBill(data: ExtractBillJobData): Promise<void> {
    const jobId = `extract-${data.shopId}-${data.billId}`;
    const existing = await this.queue.getJob(jobId);
    if (existing && ((await existing.isCompleted()) || (await existing.isFailed()))) {
      await existing.remove();
    }
    await this.queue.add("extract-bill", data, { jobId });
  }

  async close(): Promise<void> {
    await this.queue.close();
    await this.connection.quit();
  }
}
