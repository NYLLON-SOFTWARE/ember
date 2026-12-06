import {
  FILE_TOO_LARGE,
  MAX_FILE_SIZE,
  uploadCompletePath,
  uploadPartPath,
  uploadPreviewPath,
  uploadsPath,
  type DirectUpload,
  type DirectUploadPartReceipt,
  type DirectUploadTarget,
  type Message,
  type RoomId,
  type Upload,
} from "@ember/protocol";
import { previewOf } from "./previews";
import { videoLengthOf } from "./video-length";
import { waveformOf } from "./waveform";

// Uploading a file as a message of its own, as Campfire's FileUploader does, but in parts that R2 puts
// back together, since a Worker takes at most 100 MB a request: the app starts the upload, sends its
// parts one after another, and the room posts the file as a message once it has the last. A sound's
// waveform, which the browser works out first (waveform.ts), goes as the upload starts, and a picture's
// thumbnail or a video's poster, which it makes meanwhile (previews.ts), just before the last part.
// When the host returns a `direct` plan, the browser uploads straight to storage and calls `/complete`
// for server-side verification and posting.

/** What a failed upload says, unless the file is too large. */
export const UPLOAD_FAILED = "Upload failed. Please attach the file and try again.";

/** What an upload says when the connection drops. */
export const CONNECTION_LOST = "Connection lost. Please attach the file and try again.";

/** Why the composer leaves out a file picked to send, before any of it goes. */
export const tooLargeToAttach = (name: string) => `${name} is too large. Choose a file that’s 250 MB or smaller.`;

/** Why an upload failed, as its card says it. */
export class UploadError extends Error {}

/**
 * Why an answer with `status` and `text` failed an upload: a 413, a 422 that says why, as one does when the
 * thread the file was to go in is gone, or any other.
 */
function refused(status: number, text = ""): UploadError {
  if (status === 413) return new UploadError(FILE_TOO_LARGE);
  return new UploadError((status === 422 && reasonIn(text)) || UPLOAD_FAILED);
}

/** What an answer's `{ error }` says, if it's that. */
function reasonIn(text: string): string | undefined {
  try {
    const { error } = JSON.parse(text) as { error?: unknown };
    return typeof error === "string" ? error : undefined;
  } catch {
    return undefined;
  }
}

/** How much of `total` bytes `sent` is, as a percentage rounded down. */
const percentOf = (sent: number, total: number) => (total === 0 ? 100 : Math.min(100, Math.floor((sent / total) * 100)));

/** The message the part that finished an upload answers with, or an UploadError for anything else, such as a sign-in page. */
function messageIn(text: string): Message {
  try {
    const message = JSON.parse(text) as Message;
    if (typeof message?.id === "string") return message;
  } catch {
    // Not the message, then.
  }
  throw new UploadError(UPLOAD_FAILED);
}

/**
 * Sends `part` to `url` with an XMLHttpRequest, whose upload reports its progress, as fetch's can't,
 * telling `onSent` how many of its bytes have gone, and answers the response's status, text, and ETag.
 */
function sendPart(
  url: string,
  part: Blob,
  onSent: (bytes: number) => void,
  options?: Pick<DirectUploadTarget, "method" | "headers">,
): Promise<{ status: number; text: string; etag: string | null }> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open(options?.method ?? "PUT", url);
    if (options?.headers) {
      for (const [name, value] of Object.entries(options.headers)) request.setRequestHeader(name, value);
    }
    request.upload.addEventListener("progress", (event) => event.lengthComputable && onSent(event.loaded));
    request.addEventListener("load", () =>
      resolve({ status: request.status, text: request.responseText, etag: request.getResponseHeader?.("ETag") ?? null }),
    );
    request.addEventListener("error", () => reject(new UploadError(CONNECTION_LOST)));
    request.send(part);
  });
}

/** Sends `preview` as upload `id`'s in `roomId`, or straight to `directPreview` when given. One that fails is left out. */
async function sendPreview(roomId: RoomId, id: string, preview: Blob | null, directPreview?: DirectUploadTarget) {
  if (!preview) return;
  if (directPreview) {
    await fetch(directPreview.url, { method: directPreview.method ?? "PUT", headers: directPreview.headers, body: preview }).catch(() => {});
    return;
  }
  await fetch(uploadPreviewPath(roomId, id), { method: "PUT", body: preview }).catch(() => {});
}

/** Uploads `file` directly to storage according to `direct`, then completes the upload with the server. */
async function uploadDirect(
  roomId: RoomId,
  id: string,
  file: File,
  partSize: number,
  parts: number,
  direct: DirectUpload,
  preview: Promise<Blob | null>,
  progress: (sent: number) => void,
): Promise<Message> {
  let receipts: DirectUploadPartReceipt[] | undefined;
  if (direct.target) {
    const { status, text } = await sendPart(direct.target.url, file, (bytes) => progress(bytes), direct.target);
    if (status < 200 || status >= 300) throw refused(status, text);
  } else if (direct.parts && direct.parts.length === parts) {
    receipts = [];
    for (let n = 1; n <= parts; n++) {
      const start = (n - 1) * partSize;
      const slice = n < parts ? file.slice(start, start + partSize) : file.slice(start);
      const target = direct.parts[n - 1]!;
      const { status, text, etag } = await sendPart(target.url, slice, (bytes) => progress(start + bytes), target);
      if (status < 200 || status >= 300 || !etag) throw refused(status, text);
      receipts.push({ partNumber: n, etag });
    }
  } else {
    throw new UploadError(UPLOAD_FAILED);
  }

  await sendPreview(roomId, id, await preview, direct.preview);

  const completed = await fetch(uploadCompletePath(roomId, id), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(receipts ? { parts: receipts } : {}),
  }).catch(() => {
    throw new UploadError(CONNECTION_LOST);
  });
  const text = await completed.text().catch(() => "");
  if (completed.status !== 201 && completed.status !== 200) throw refused(completed.status, text);
  progress(file.size);
  return messageIn(text);
}

/** The thread a file goes in as a reply, which `alsoSend` sends to the room too. */
export interface UploadThread {
  parentId: string;
  alsoSend: boolean;
}

/**
 * Uploads `file` to `roomId` as the message `clientMessageId` names, or as a reply in `thread`, telling
 * `onProgress` how much of it has gone, as a percentage rounded down, each time that changes, and answers
 * the message the room posts it as. It fails with an UploadError saying why, as the file's card says it.
 */
export async function uploadFile(roomId: RoomId, file: File, clientMessageId: string, onProgress: (percent: number) => void, thread?: UploadThread): Promise<Message> {
  if (file.size > MAX_FILE_SIZE) throw new UploadError(FILE_TOO_LARGE);
  const [waveform, duration] = await Promise.all([waveformOf(file), videoLengthOf(file)]);
  const started = await fetch(uploadsPath(roomId), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: file.name, type: file.type, size: file.size, clientMessageId, ...thread, ...(waveform && { waveform }), ...(duration && { duration }) }),
  }).catch(() => {
    throw new UploadError(CONNECTION_LOST);
  });
  if (started.status !== 201) throw refused(started.status, await started.text().catch(() => ""));
  const { id, partSize, parts, direct } = (await started.json()) as Upload;
  const preview = previewOf(file);

  let shown = 0;
  const progress = (sent: number) => {
    const percent = percentOf(sent, file.size);
    if (percent !== shown) onProgress((shown = percent));
  };
  if (direct) return uploadDirect(roomId, id, file, partSize, parts, direct, preview, progress);

  for (let n = 1; n < parts; n++) {
    const start = (n - 1) * partSize;
    const { status } = await sendPart(uploadPartPath(roomId, id, n), file.slice(start, start + partSize), (bytes) => progress(start + bytes));
    if (status !== 204) throw refused(status);
  }
  await sendPreview(roomId, id, await preview);
  const start = (parts - 1) * partSize;
  const { status, text } = await sendPart(uploadPartPath(roomId, id, parts), file.slice(start), (bytes) => progress(start + bytes));
  if (status !== 201 && status !== 200) throw refused(status, text);
  progress(file.size);
  return messageIn(text);
}
