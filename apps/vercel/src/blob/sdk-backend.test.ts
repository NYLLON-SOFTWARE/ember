import { describe, expect, it, vi } from "vitest";

const getMock = vi.fn();

vi.mock("@vercel/blob", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@vercel/blob")>();
  return {
    ...actual,
    get: getMock,
  };
});

describe("createSdkBlobBackend openStream() via @vercel/blob get()", () => {
  it("delegates private blob downloads to @vercel/blob get() with Range, abortSignal, and OIDC auth", async () => {
    const { createSdkBlobBackend } = await import("./file-store.ts");
    const prevToken = process.env.BLOB_READ_WRITE_TOKEN;
    delete process.env.BLOB_READ_WRITE_TOKEN;

    const ac = new AbortController();
    const expectedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("oidc-stream-body"));
        controller.close();
      },
    });
    getMock.mockResolvedValueOnce({
      statusCode: 200,
      stream: expectedStream,
      headers: new Headers(),
      blob: {
        url: "https://store_abc.private.blob.vercel-storage.com/files/x.txt",
        downloadUrl: "https://store_abc.private.blob.vercel-storage.com/files/x.txt?download=1",
        pathname: "files/x.txt",
        contentType: "text/plain",
        contentDisposition: "inline",
        cacheControl: "private",
        size: 16,
        uploadedAt: new Date(),
        etag: "etag-1",
      },
    });

    try {
      const sdk = createSdkBlobBackend({ storeId: "store_abc", oidcToken: "oidc-tok" });
      const stream = await sdk.openStream(
        "https://store_abc.private.blob.vercel-storage.com/files/x.txt",
        "bytes=0-15",
        ac.signal,
      );
      expect(await new Response(stream).text()).toBe("oidc-stream-body");
      expect(getMock).toHaveBeenCalledWith(
        "https://store_abc.private.blob.vercel-storage.com/files/x.txt",
        {
          access: "private",
          headers: { Range: "bytes=0-15" },
          abortSignal: ac.signal,
          storeId: "store_abc",
          oidcToken: "oidc-tok",
        },
      );
    } finally {
      if (prevToken === undefined) delete process.env.BLOB_READ_WRITE_TOKEN;
      else process.env.BLOB_READ_WRITE_TOKEN = prevToken;
    }
  });
});
