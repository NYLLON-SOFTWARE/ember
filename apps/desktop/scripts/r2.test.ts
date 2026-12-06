import { afterEach, describe, expect, it, vi } from "vitest";
import { Bucket, signedHeaders } from "./r2.ts";

/** The keys AWS's documentation signs its examples with. */
const ACCESS = { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" };
const AT = new Date("2013-05-24T00:00:00Z");
const R2 = "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/nyllon-downloads";
const EMPTY = new Uint8Array();

describe("signedHeaders", () => {
  it("signs AWS's example of a GET with Signature Version 4 as AWS does", () => {
    const signed = signedHeaders({ method: "GET", url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"), headers: { Range: "bytes=0-9" }, body: EMPTY, region: "us-east-1", access: ACCESS, at: AT });
    expect(signed).toEqual({
      range: "bytes=0-9",
      "x-amz-content-sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "x-amz-date": "20130524T000000Z",
      authorization:
        "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    });
  });

  // The signatures botocore, AWS's own Python library, makes of the same requests.
  it("signs putting a file in an R2 bucket, with the headers it's served with", () => {
    const signed = signedHeaders({
      method: "PUT",
      url: new URL(`${R2}/ember/mac/Ember-0.2.0-mac-arm64.zip`),
      headers: { "cache-control": "public, max-age=31536000, immutable", "content-type": "application/zip" },
      body: new TextEncoder().encode("zip"),
      region: "auto",
      access: ACCESS,
      at: AT,
    });
    expect(signed.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/auto/s3/aws4_request, SignedHeaders=cache-control;content-type;host;x-amz-content-sha256;x-amz-date, Signature=5a70e92011e95f8fd976f2a700fc8c9aa07f5c8c29df52d4482aece1a9154475",
    );
    expect(signed["cache-control"]).toBe("public, max-age=31536000, immutable");
  });

  it("signs reading a file from an R2 bucket", () => {
    const signed = signedHeaders({ method: "GET", url: new URL(`${R2}/ember/mac/latest-mac.yml`), headers: {}, body: EMPTY, region: "auto", access: ACCESS, at: AT });
    expect(signed.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/auto/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=b02910e2dc9b1ea7fe4a8a481073885484e934857545470ab158ccbbbfdad044",
    );
  });

  it("signs a different request differently", () => {
    const sign = (key: string) => signedHeaders({ method: "GET", url: new URL(`${R2}/${key}`), headers: {}, body: EMPTY, region: "auto", access: ACCESS, at: AT }).authorization;
    expect(sign("ember/mac/latest-mac.yml")).not.toBe(sign("ember/mac/latest-mac.yaml"));
  });
});

describe("Bucket", () => {
  const ENDPOINT = "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com";
  const bucket = new Bucket({ endpoint: ENDPOINT, bucket: "nyllon-downloads", ...ACCESS });
  const SERVED_AS = { "cache-control": "no-cache", "content-type": "text/yaml; charset=utf-8" };
  const fetched = vi.fn<typeof fetch>();

  function stubFetch(...answers: (Response | Error)[]): void {
    for (const answer of answers) {
      if (answer instanceof Error) fetched.mockRejectedValueOnce(answer);
      else fetched.mockResolvedValueOnce(answer);
    }
    vi.stubGlobal("fetch", fetched);
  }

  afterEach(() => {
    fetched.mockReset();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("puts a file in the bucket at its key, signed, with the headers it's served with", async () => {
    stubFetch(new Response(null, { status: 200 }));
    const body = new TextEncoder().encode("version: 0.2.0\n");
    await bucket.put("ember/mac/latest-mac.yml", body, SERVED_AS);
    const [url, init] = fetched.mock.calls[0]!;
    expect(String(url)).toBe(`${ENDPOINT}/nyllon-downloads/ember/mac/latest-mac.yml`);
    expect(init?.method).toBe("PUT");
    expect(init?.body).toBe(body);
    expect(init?.headers).toMatchObject({ ...SERVED_AS, authorization: expect.stringMatching(/^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=cache-control;content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/) });
  });

  it("reads a file back as text", async () => {
    stubFetch(new Response("version: 0.1.0\n", { status: 200 }));
    expect(await bucket.get("ember/mac/latest-mac.yml")).toBe("version: 0.1.0\n");
    expect(fetched.mock.calls[0]![1]?.method).toBe("GET");
  });

  it("says whether the bucket has a file, asking only for its headers", async () => {
    stubFetch(new Response(null, { status: 200 }), new Response(null, { status: 404 }), new Response(null, { status: 403 }));
    expect(await bucket.has("ember/mac/Ember-0.2.0-mac-arm64.zip")).toBe(true);
    expect(fetched.mock.calls[0]![1]?.method).toBe("HEAD");
    expect(await bucket.has("ember/mac/Ember-0.2.0-mac-x64.zip")).toBe(false);
    await expect(bucket.has("ember/mac/latest-mac.yml")).rejects.toThrow("Looking for ember/mac/latest-mac.yml in nyllon-downloads failed: 403");
  });

  it("reads nothing where the bucket has no such file", async () => {
    stubFetch(new Response('<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message></Error>', { status: 404 }));
    expect(await bucket.get("ember/mac/latest-mac.yml")).toBeNull();
  });

  it("fails where there's no such bucket", async () => {
    stubFetch(new Response('<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchBucket</Code><Message>The specified bucket does not exist.</Message></Error>', { status: 404 }));
    await expect(bucket.get("ember/mac/latest-mac.yml")).rejects.toThrow("Reading ember/mac/latest-mac.yml from nyllon-downloads failed: 404");
  });

  it("fails at once where R2 refuses the token", async () => {
    stubFetch(new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 }));
    await expect(bucket.put("ember/mac/latest-mac.yml", EMPTY, SERVED_AS)).rejects.toThrow("Putting ember/mac/latest-mac.yml in nyllon-downloads failed: 403 <Error><Code>AccessDenied</Code></Error>");
    expect(fetched).toHaveBeenCalledTimes(1);
  });

  it("tries again a little later where R2 fails or asks it to slow down", async () => {
    vi.useFakeTimers();
    stubFetch(new Response(null, { status: 503 }), new Response(null, { status: 429 }), new Response(null, { status: 200 }));
    const putting = bucket.put("ember/mac/latest-mac.yml", EMPTY, SERVED_AS);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(fetched).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetched).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10_000);
    await putting;
    expect(fetched).toHaveBeenCalledTimes(3);
  });

  it("gives up once the network has failed it three times", async () => {
    vi.useFakeTimers();
    stubFetch(new TypeError("fetch failed"), new TypeError("fetch failed"), new TypeError("fetch failed"));
    const putting = expect(bucket.put("ember/mac/latest-mac.yml", EMPTY, SERVED_AS)).rejects.toThrow("fetch failed");
    await vi.runAllTimersAsync();
    await putting;
    expect(fetched).toHaveBeenCalledTimes(3);
  });

  it("refuses a key that isn't named as the app's files are", async () => {
    stubFetch();
    await expect(bucket.get("ember/mac/../latest-mac.yml")).rejects.toThrow("isn't named as the app's files are");
    await expect(bucket.put("ember/mac/Ember 0.2.0.zip", EMPTY, SERVED_AS)).rejects.toThrow("isn't named as the app's files are");
    expect(fetched).not.toHaveBeenCalled();
  });
});
