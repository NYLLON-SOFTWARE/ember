import { MAX_PREVIEW_SIZE } from "@ember/protocol";
import type { DirectUploadPlan, DirectUploadPlanner } from "@ember/node-host";
import { isReservedSystemKey, type VercelBlobFileStore } from "./file-store.ts";

export const DEFAULT_PRESIGN_TTL_MS = 5 * 60 * 1_000;

export interface VercelBlobDirectUploadPlannerOptions {
  readonly fileStore: VercelBlobFileStore;
  /** Validity window for browser presigned PUT URLs (default 5 minutes). */
  readonly presignTtlMs?: number;
  readonly now?: () => number;
}

/**
 * Ember `DirectUploadPlanner` for Private Vercel Blob.
 *
 * Mints short-lived single-PUT presigned URLs (`allowOverwrite: false`,
 * `addRandomSuffix: false`) for both the file (`objectKey`, up to 250 MB — well
 * inside Vercel Blob's 500 MB single-PUT limit) and its optional preview
 * (`previewKey`, up to `MAX_PREVIEW_SIZE`), bypassing Vercel's 4.5 MB Function
 * request-body cap completely.
 *
 * On `finalize()`, persists server-verified `contentType` and `filename` in
 * `ember_vercel_blob_meta` and inserts a tombstone for `previewKey` if no valid
 * preview was verified, satisfying Ember's post-completion immutability contract.
 */
export class VercelBlobDirectUploadPlanner implements DirectUploadPlanner {
  readonly #fileStore: VercelBlobFileStore;
  readonly #presignTtlMs: number;
  readonly #now: () => number;
  readonly #plannedPreviews = new Map<string, string>();

  constructor(options: VercelBlobDirectUploadPlannerOptions) {
    this.#fileStore = options.fileStore;
    this.#presignTtlMs = options.presignTtlMs ?? DEFAULT_PRESIGN_TTL_MS;
    this.#now = options.now ?? (() => Date.now());
  }

  get connectOrigins(): readonly string[] {
    return this.#fileStore.backend.connectOrigins;
  }

  async plan(input: {
    key: string;
    objectKey: string;
    previewKey: string;
    filename: string;
    contentType: string;
    byteSize: number;
  }): Promise<DirectUploadPlan | null> {
    if (isReservedSystemKey(input.objectKey) || isReservedSystemKey(input.previewKey)) {
      throw new Error("Access to reserved system blob key is forbidden.");
    }

    // Fall back to the tiny server-proxied path for 0-byte files so empty uploads work uniformly.
    if (input.byteSize <= 0) {
      return null;
    }

    // Verify single-writer lease ownership before minting new presigned upload grants.
    await this.#fileStore.assertWritable();

    const validUntil = this.#now() + this.#presignTtlMs;
    const [targetSigned, previewSigned] = await Promise.all([
      this.#fileStore.backend.presignPut({
        pathname: input.objectKey,
        validUntil,
        maximumSizeInBytes: input.byteSize,
      }),
      this.#fileStore.backend.presignPut({
        pathname: input.previewKey,
        validUntil,
        maximumSizeInBytes: MAX_PREVIEW_SIZE,
      }),
    ]);

    this.#plannedPreviews.set(input.key, input.previewKey);
    // Bound in-memory tracking map for abandoned uploads.
    if (this.#plannedPreviews.size > 10_000) {
      const oldest = this.#plannedPreviews.keys().next().value;
      if (oldest !== undefined) {
        this.#plannedPreviews.delete(oldest);
      }
    }

    return {
      partSize: input.byteSize,
      parts: 1,
      direct: {
        target: { url: targetSigned.presignedUrl, method: "PUT" },
        preview: { url: previewSigned.presignedUrl, method: "PUT" },
      },
    };
  }

  async finalize(input: {
    key: string;
    objectKey: string;
    contentType: string;
    filename: string;
    byteSize: number;
  }): Promise<void> {
    if (isReservedSystemKey(input.objectKey)) {
      throw new Error("Access to reserved system blob key is forbidden.");
    }

    const headInfo = await this.#fileStore.backend.head(input.objectKey);
    if (!headInfo) {
      throw new Error(`Direct upload object "${input.objectKey}" is missing from blob storage.`);
    }

    const previewKey = this.#plannedPreviews.get(input.key) ?? `previews/${input.key}`;
    this.#plannedPreviews.delete(input.key);

    await this.#fileStore.finalizeDirectUpload({
      objectKey: input.objectKey,
      previewKey,
      url: headInfo.url,
      contentType: input.contentType,
      filename: input.filename,
      size: input.byteSize,
      uploadedAt: headInfo.uploadedAt,
    });
  }
}
