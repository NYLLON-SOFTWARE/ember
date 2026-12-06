import { FILE_TOO_LARGE, MAX_FILE_SIZE, uploadCompletePath, uploadPartPath, uploadPreviewPath, uploadsPath, type Message } from "@ember/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { previewOf } from "./previews";
import { CONNECTION_LOST, UPLOAD_FAILED, UploadError, uploadFile } from "./uploads";
import { videoLengthOf } from "./video-length";
import { waveformOf } from "./waveform";

// jsdom makes no previews (previews.test.ts tests making them), so files have none unless a test gives one.
vi.mock("./previews", () => ({ previewOf: vi.fn(async () => null) }));
// Nor waveforms (waveform.test.ts tests working them out), or videos' lengths (video-length.test.ts).
vi.mock("./waveform", () => ({ waveformOf: vi.fn(async () => null) }));
vi.mock("./video-length", () => ({ videoLengthOf: vi.fn(async () => null) }));

/** Stands in for the browser's XMLHttpRequest, which tests answer as the Worker would. */
class FakeRequest {
  static all: FakeRequest[] = [];

  method = "";
  url = "";
  headers: Record<string, string> = {};
  responseHeaders: Record<string, string> = {};
  body: Blob | null = null;
  status = 0;
  responseText = "";
  readonly upload = new EventTarget();
  private readonly events = new EventTarget();

  constructor() {
    FakeRequest.all.push(this);
  }

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }

  getResponseHeader(name: string) {
    return this.responseHeaders[name.toLowerCase()] ?? null;
  }

  addEventListener(type: string, listener: EventListener) {
    this.events.addEventListener(type, listener);
  }

  send(body: Blob) {
    this.body = body;
  }

  /** Reports `loaded` of the part's bytes sent. */
  sent(loaded: number) {
    this.upload.dispatchEvent(new ProgressEvent("progress", { lengthComputable: true, loaded, total: this.body!.size }));
  }

  answer(status: number, text = "", headers: Record<string, string> = {}) {
    this.status = status;
    this.responseText = text;
    this.responseHeaders = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    this.events.dispatchEvent(new Event("load"));
  }

  drop() {
    this.events.dispatchEvent(new Event("error"));
  }
}

/** The `n`th part's request, once it's been sent. */
async function part(n: number): Promise<FakeRequest> {
  await vi.waitFor(() => expect(FakeRequest.all.length).toBeGreaterThanOrEqual(n));
  return FakeRequest.all[n - 1]!;
}

const started = (parts: number, partSize = 10) => Response.json({ id: "k1", partSize, parts }, { status: 201 });
const message = { id: "m1", clientMessageId: "c1", plainText: "notes.txt" } as Message;

beforeEach(() => {
  FakeRequest.all = [];
  vi.stubGlobal("XMLHttpRequest", FakeRequest);
});

afterEach(() => vi.unstubAllGlobals());

describe("Attach files", () => {
  it("starts the upload with the file's name, type and size and its message's id, then sends its parts one after another", async () => {
    const fetch = vi.fn(async () => started(3));
    vi.stubGlobal("fetch", fetch);
    const file = new File(["abcdefghij", "klmnopqrst", "uvwxy"], "notes.txt", { type: "text/plain" });
    const uploading = uploadFile("r1", file, "c1", () => {});

    await vi.waitFor(() =>
      expect(fetch).toHaveBeenCalledExactlyOnceWith(uploadsPath("r1"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "notes.txt", type: "text/plain", size: 25, clientMessageId: "c1" }),
      }),
    );
    for (const [n, text] of ["abcdefghij", "klmnopqrst"].entries()) {
      const request = await part(n + 1);
      expect([request.method, request.url, await request.body!.text()]).toEqual(["PUT", uploadPartPath("r1", "k1", n + 1), text]);
      // The next part waits for this one's answer.
      expect(FakeRequest.all).toHaveLength(n + 1);
      request.answer(204);
    }
    const last = await part(3);
    expect(await last.body!.text()).toBe("uvwxy");
    last.answer(201, JSON.stringify(message));
    expect(await uploading).toEqual(message);
  });

  it("starts a sound's upload with its waveform, once the browser has worked it out", async () => {
    const levels = Array.from({ length: 100 }, (_, n) => n);
    let heard!: (waveform: number[]) => void;
    vi.mocked(waveformOf).mockReturnValueOnce(new Promise((resolve) => (heard = resolve)));
    const fetch = vi.fn(async () => started(1));
    vi.stubGlobal("fetch", fetch);
    const clip = new File(["sound"], "Audio clip 2026-11-23 at 9.42.10 AM.m4a", { type: "audio/mp4" });
    const uploading = uploadFile("r1", clip, "c1", () => {});

    await vi.waitFor(() => expect(waveformOf).toHaveBeenCalledWith(clip));
    expect(fetch).not.toHaveBeenCalled();
    heard(levels);
    await vi.waitFor(() =>
      expect(fetch).toHaveBeenCalledExactlyOnceWith(uploadsPath("r1"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: clip.name, type: "audio/mp4", size: 5, clientMessageId: "c1", waveform: levels }),
      }),
    );
    (await part(1)).answer(201, JSON.stringify(message));
    expect(await uploading).toEqual(message);
  });

  it("starts a video's upload with its length, once the browser has read it", async () => {
    let read!: (seconds: number) => void;
    vi.mocked(videoLengthOf).mockReturnValueOnce(new Promise((resolve) => (read = resolve)));
    const fetch = vi.fn(async () => started(1));
    vi.stubGlobal("fetch", fetch);
    const clip = new File(["video"], "Video clip 2026-11-23 at 10.43.12 AM.mp4", { type: "video/mp4" });
    const uploading = uploadFile("r1", clip, "c1", () => {});

    await vi.waitFor(() => expect(videoLengthOf).toHaveBeenCalledWith(clip));
    expect(fetch).not.toHaveBeenCalled();
    read(15.023);
    await vi.waitFor(() =>
      expect(fetch).toHaveBeenCalledExactlyOnceWith(uploadsPath("r1"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: clip.name, type: "video/mp4", size: 5, clientMessageId: "c1", duration: 15.023 }),
      }),
    );
    (await part(1)).answer(201, JSON.stringify(message));
    expect(await uploading).toEqual(message);
  });

  it("answers the message a part sent again answers with", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => started(1)));
    const uploading = uploadFile("r1", new File(["hi"], "notes.txt"), "c1", () => {});
    (await part(1)).answer(200, JSON.stringify(message));
    expect(await uploading).toEqual(message);
  });
});

describe("Threads", () => {
  it("starts a reply's upload with its thread, and whether it goes to the room too", async () => {
    const fetch = vi.fn(async () => started(1));
    vi.stubGlobal("fetch", fetch);
    const uploading = uploadFile("r1", new File(["hi"], "notes.txt", { type: "text/plain" }), "c1", () => {}, { parentId: "m0", alsoSend: true });
    await vi.waitFor(() =>
      expect(fetch).toHaveBeenCalledExactlyOnceWith(uploadsPath("r1"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "notes.txt", type: "text/plain", size: 2, clientMessageId: "c1", parentId: "m0", alsoSend: true }),
      }),
    );
    (await part(1)).answer(201, JSON.stringify(message));
    expect(await uploading).toEqual(message);
  });

  it("fails as the room says for a reply whose thread is gone, as it starts or as its last part goes", async () => {
    const gone = JSON.stringify({ error: "That message no longer exists" });
    const failure = (upload: Promise<Message>) => upload.then(() => null, (error: unknown) => (error instanceof UploadError ? error.message : error));
    const reply = () => uploadFile("r1", new File(["hi"], "notes.txt"), "c1", () => {}, { parentId: "m0", alsoSend: false });

    vi.stubGlobal("fetch", vi.fn(async () => new Response(gone, { status: 422 })));
    expect(await failure(reply())).toBe("That message no longer exists");

    vi.stubGlobal("fetch", vi.fn(async () => started(1)));
    const uploading = failure(reply());
    (await part(1)).answer(422, gone);
    expect(await uploading).toBe("That message no longer exists");

    // A 422 that doesn't say why fails as any other answer does.
    FakeRequest.all = [];
    const unsaid = failure(reply());
    (await part(1)).answer(422, "<!DOCTYPE html>");
    expect(await unsaid).toBe(UPLOAD_FAILED);
  });
});

describe("Image, video and file previews", () => {
  it("sends the preview the browser makes of a file just before its last part, once the Worker has it", async () => {
    const thumbnail = new Blob(["thumbnail"], { type: "image/webp" });
    vi.mocked(previewOf).mockResolvedValueOnce(thumbnail);
    let answerPreview!: (response: Response) => void;
    const fetch = vi.fn(async (_path: string, init: RequestInit) => (init.method === "POST" ? started(2) : new Promise<Response>((resolve) => (answerPreview = resolve))));
    vi.stubGlobal("fetch", fetch);
    const file = new File(["abcdefghij", "klmno"], "moon.png", { type: "image/png" });
    const uploading = uploadFile("r1", file, "c1", () => {});

    (await part(1)).answer(204);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(previewOf).toHaveBeenCalledWith(file);
    expect(fetch).toHaveBeenLastCalledWith(uploadPreviewPath("r1", "k1"), { method: "PUT", body: thumbnail });
    // The last part waits for the preview's answer.
    await new Promise((resolve) => setTimeout(resolve));
    expect(FakeRequest.all).toHaveLength(1);
    answerPreview(new Response(null, { status: 204 }));
    const last = await part(2);
    expect(await last.body!.text()).toBe("klmno");
    last.answer(201, JSON.stringify(message));
    expect(await uploading).toEqual(message);
  });

  it("sends a file without a preview where the browser makes none, and when the Worker refuses it or the connection drops", async () => {
    const refused = async () => new Response(null, { status: 415 });
    const dropped = async () => Promise.reject(new TypeError("Failed to fetch"));
    for (const answer of [null, refused, dropped]) {
      FakeRequest.all = [];
      if (answer) vi.mocked(previewOf).mockResolvedValueOnce(new Blob(["thumbnail"], { type: "image/webp" }));
      const fetch = vi.fn(async (_path: string, init: RequestInit) => (init.method === "POST" ? started(1) : answer!()));
      vi.stubGlobal("fetch", fetch);
      const uploading = uploadFile("r1", new File(["hi"], "moon.png", { type: "image/png" }), "c1", () => {});
      (await part(1)).answer(201, JSON.stringify(message));
      expect(await uploading).toEqual(message);
      expect(fetch).toHaveBeenCalledTimes(answer ? 2 : 1);
    }
  });
});

describe("Upload progress", () => {
  it("says how much of the file has gone, as a percentage rounded down, each time that changes", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => started(2, 100)));
    const progress: number[] = [];
    const uploading = uploadFile("r1", new File([new Uint8Array(300)], "moon.jpg"), "c1", (percent) => progress.push(percent));
    const first = await part(1);
    for (const loaded of [1, 2, 3, 50, 100]) first.sent(loaded);
    first.answer(204);
    const second = await part(2);
    second.sent(100);
    second.sent(199);
    second.answer(201, JSON.stringify(message));
    await uploading;
    expect(progress).toEqual([1, 16, 33, 66, 99, 100]);
  });

  it("fails as too large for a 413, connection lost when it drops, and failed for any other answer", async () => {
    const failure = (upload: Promise<Message>) =>
      upload.then(
        () => null,
        (error: unknown) => (error instanceof UploadError ? error.message : error),
      );
    const file = () => new File(["hi"], "notes.txt");

    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 413 })));
    expect(await failure(uploadFile("r1", file(), "c1", () => {}))).toBe(FILE_TOO_LARGE);
    // As from a room that's been deleted, or left.
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "Room not found or inaccessible" }, { status: 404 })));
    expect(await failure(uploadFile("r1", file(), "c1", () => {}))).toBe(UPLOAD_FAILED);
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
    expect(await failure(uploadFile("r1", file(), "c1", () => {}))).toBe(CONNECTION_LOST);

    vi.stubGlobal("fetch", vi.fn(async () => started(1)));
    for (const [answer, expected] of [
      [(request: FakeRequest) => request.answer(413), FILE_TOO_LARGE],
      [(request: FakeRequest) => request.answer(500), UPLOAD_FAILED],
      [(request: FakeRequest) => request.drop(), CONNECTION_LOST],
      // A success that isn't the message, such as a sign-in page.
      [(request: FakeRequest) => request.answer(200, "<!DOCTYPE html><html></html>"), UPLOAD_FAILED],
      [(request: FakeRequest) => request.answer(201, "{}"), UPLOAD_FAILED],
    ] as const) {
      FakeRequest.all = [];
      const uploading = failure(uploadFile("r1", file(), "c1", () => {}));
      answer(await part(1));
      expect(await uploading).toBe(expected);
    }
  });

  it("refuses a file over 250 MB before sending any of it", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const file = new File(["hi"], "huge.mov");
    Object.defineProperty(file, "size", { value: MAX_FILE_SIZE + 1 });
    await expect(uploadFile("r1", file, "c1", () => {})).rejects.toThrow(new UploadError(FILE_TOO_LARGE));
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("Direct-to-storage uploads", () => {
  it("uploads a file straight to direct.target with headers, sends direct.preview, and calls /complete", async () => {
    const thumbnail = new Blob(["thumb"], { type: "image/webp" });
    vi.mocked(previewOf).mockResolvedValueOnce(thumbnail);
    const fetch = vi.fn(async (url: string) => {
      if (url === uploadsPath("r1")) {
        return Response.json(
          {
            id: "k1",
            partSize: 10,
            parts: 1,
            direct: {
              target: { url: "https://storage.test/files/k1", headers: { "x-token": "abc" } },
              preview: { url: "https://storage.test/previews/k1", headers: { "x-preview": "1" } },
            },
          },
          { status: 201 },
        );
      }
      if (url === "https://storage.test/previews/k1") return new Response(null, { status: 200 });
      if (url === uploadCompletePath("r1", "k1")) return Response.json(message, { status: 201 });
      throw new Error(`Unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetch);

    const progress: number[] = [];
    const uploading = uploadFile("r1", new File(["hello!"], "notes.txt", { type: "text/plain" }), "c1", (p) => progress.push(p));

    const put = await part(1);
    expect([put.method, put.url, put.headers, await put.body!.text()]).toEqual(["PUT", "https://storage.test/files/k1", { "x-token": "abc" }, "hello!"]);
    put.sent(3);
    put.answer(200);

    expect(await uploading).toEqual(message);
    expect(progress).toEqual([50, 100]);
    expect(fetch).toHaveBeenCalledWith("https://storage.test/previews/k1", { method: "PUT", headers: { "x-preview": "1" }, body: thumbnail });
    expect(fetch).toHaveBeenLastCalledWith(uploadCompletePath("r1", "k1"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
  });

  it("uploads parts directly and posts their ETags to /complete for direct multipart uploads", async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url === uploadsPath("r1")) {
        return Response.json(
          {
            id: "k2",
            partSize: 5,
            parts: 2,
            direct: {
              parts: [{ url: "https://storage.test/p1" }, { url: "https://storage.test/p2" }],
            },
          },
          { status: 201 },
        );
      }
      if (url === uploadCompletePath("r1", "k2")) return Response.json(message, { status: 201 });
      throw new Error(`Unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetch);

    const progress: number[] = [];
    const uploading = uploadFile("r1", new File(["abcdefgh"], "big.bin"), "c1", (p) => progress.push(p));

    const p1 = await part(1);
    expect([p1.url, await p1.body!.text()]).toEqual(["https://storage.test/p1", "abcde"]);
    p1.sent(5);
    p1.answer(200, "", { ETag: '"e1"' });

    const p2 = await part(2);
    expect([p2.url, await p2.body!.text()]).toEqual(["https://storage.test/p2", "fgh"]);
    p2.sent(3);
    p2.answer(200, "", { ETag: '"e2"' });

    expect(await uploading).toEqual(message);
    expect(progress).toEqual([62, 100]);
    expect(fetch).toHaveBeenLastCalledWith(uploadCompletePath("r1", "k2"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        parts: [
          { partNumber: 1, etag: '"e1"' },
          { partNumber: 2, etag: '"e2"' },
        ],
      }),
    });
  });
});
