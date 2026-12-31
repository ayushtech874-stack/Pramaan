import {
  CreateBucketCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

export interface StoredObjectInfo {
  key: string;
  lastModified: Date;
}

export interface SignedReadUrlOptions {
  contentType?: string;
  disposition?: "inline" | "attachment";
  filename?: string;
}

const SAFE_SIGNED_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "application/pdf",
]);

function sanitizeSignedFilename(filename: string | undefined): string {
  const cleaned = (filename ?? "file").replace(/[^a-zA-Z0-9._-]/g, "_");
  return cleaned || "file";
}

export interface StorageProvider {
  ensureBucket(): Promise<void>;
  putObject(key: string, body: Buffer, contentType: string): Promise<void>;
  getObject(key: string): Promise<Buffer>;
  getSignedReadUrl(
    key: string,
    expiresInSeconds: number,
    options?: SignedReadUrlOptions
  ): Promise<string>;
  listObjects(prefix: string): Promise<StoredObjectInfo[]>;
  deleteObjects(keys: string[]): Promise<void>;
  close(): Promise<void>;
}

export interface S3StorageConfig {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

/**
 * S3-compatible private object storage provider (works with RustFS locally and AWS S3 / R2 in prod).
 */
export class S3StorageProvider implements StorageProvider {
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(config: S3StorageConfig) {
    this.bucket = config.bucket;
    this.client = new S3Client({
      endpoint: config.endpoint,
      region: config.region,
      forcePathStyle: true,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
    });
  }

  async ensureBucket(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch {
      await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
    }
  }

  async putObject(key: string, body: Buffer, contentType: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      })
    );
  }

  async getObject(key: string): Promise<Buffer> {
    const res = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
      })
    );
    const bytes = await res.Body?.transformToByteArray();
    if (!bytes) {
      throw new Error(`Empty object body for key ${key}`);
    }
    return Buffer.from(bytes);
  }

  async getSignedReadUrl(
    key: string,
    expiresInSeconds: number,
    options?: SignedReadUrlOptions
  ): Promise<string> {
    const safeMime =
      options?.contentType && SAFE_SIGNED_MIME_TYPES.has(options.contentType)
        ? options.contentType
        : options?.contentType
          ? "application/octet-stream"
          : undefined;
    const disposition = options?.disposition
      ? options.filename
        ? `${options.disposition}; filename="${sanitizeSignedFilename(options.filename)}"`
        : options.disposition
      : undefined;

    const cmd = new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ...(safeMime ? { ResponseContentType: safeMime } : {}),
      ...(disposition ? { ResponseContentDisposition: disposition } : {}),
    });
    return getSignedUrl(this.client, cmd, { expiresIn: expiresInSeconds });
  }

  async listObjects(prefix: string): Promise<StoredObjectInfo[]> {
    const results: StoredObjectInfo[] = [];
    let continuationToken: string | undefined;

    do {
      const res = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        })
      );
      for (const item of res.Contents ?? []) {
        if (item.Key) {
          results.push({
            key: item.Key,
            lastModified: item.LastModified ?? new Date(0),
          });
        }
      }
      continuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (continuationToken);

    return results;
  }

  async deleteObjects(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    const BATCH_SIZE = 1000;
    for (let i = 0; i < keys.length; i += BATCH_SIZE) {
      const batch = keys.slice(i, i + BATCH_SIZE);
      const res = await this.client.send(
        new DeleteObjectsCommand({
          Bucket: this.bucket,
          Delete: {
            Objects: batch.map((Key) => ({ Key })),
            Quiet: true,
          },
        })
      );
      if (res.Errors && res.Errors.length > 0) {
        const detail = res.Errors.map(
          (e) => `${e.Key ?? "unknown"}:${e.Code ?? "Error"}`
        ).join(", ");
        throw new Error(`Failed to delete ${res.Errors.length} object(s): ${detail}`);
      }
    }
  }

  async close(): Promise<void> {
    this.client.destroy();
  }
}
