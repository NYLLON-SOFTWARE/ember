import { beforeEach, describe, expect, it } from "vitest";
import { byteStream, clientIpOf, timingSafeEqual } from "../src/runtime";
import { api, apiWith, freshDeploy } from "./support";

describe("runtime", () => {
  describe("clientIpOf", () => {
    it("reads CF-Connecting-IP by default", () => {
      const request = new Request("https://ember.test/", {
        headers: { "CF-Connecting-IP": "203.0.113.10", "X-Forwarded-For": "198.51.100.2" },
      });
      expect(clientIpOf(request)).toBe("203.0.113.10");
      expect(clientIpOf(request, {})).toBe("203.0.113.10");
      expect(clientIpOf(request, { CLIENT_IP_HEADER: "   " })).toBe("203.0.113.10");
    });

    it("reads the first address from the header named by CLIENT_IP_HEADER", () => {
      const request = new Request("https://ember.test/", {
        headers: {
          "CF-Connecting-IP": "203.0.113.10",
          "X-Forwarded-For": " 198.51.100.7 , 10.0.0.1 ",
        },
      });
      expect(clientIpOf(request, { CLIENT_IP_HEADER: "X-Forwarded-For" })).toBe("198.51.100.7");
    });

    it("returns null when the configured header is absent or blank", () => {
      const missing = new Request("https://ember.test/", { headers: { "CF-Connecting-IP": "203.0.113.10" } });
      expect(clientIpOf(missing, { CLIENT_IP_HEADER: "X-Real-IP" })).toBeNull();
      const blank = new Request("https://ember.test/", { headers: { "X-Real-IP": " , 10.0.0.1" } });
      expect(clientIpOf(blank, { CLIENT_IP_HEADER: "X-Real-IP" })).toBeNull();
    });
  });

  describe("timingSafeEqual", () => {
    const bytes = (text: string) => new TextEncoder().encode(text);

    it("matches equal buffers and rejects different content or lengths", () => {
      expect(timingSafeEqual(bytes("secret"), bytes("secret"))).toBe(true);
      expect(timingSafeEqual(bytes("secret").buffer as ArrayBuffer, bytes("secret"))).toBe(true);
      expect(timingSafeEqual(bytes("secret"), bytes("Secret"))).toBe(false);
      expect(timingSafeEqual(bytes("secret"), bytes("secret!"))).toBe(false);
      expect(timingSafeEqual(bytes(""), bytes(""))).toBe(true);
    });

    it("respects byteOffset and byteLength on subarrays", () => {
      const full = bytes("xx-token-yy");
      const view = full.subarray(3, 8);
      expect(timingSafeEqual(view, bytes("token"))).toBe(true);
      expect(timingSafeEqual(view, bytes("tokex"))).toBe(false);
    });

    it("falls back cleanly when crypto.subtle.timingSafeEqual is unavailable", () => {
      const subtle = crypto.subtle as unknown as { timingSafeEqual?: unknown };
      const descriptor = Object.getOwnPropertyDescriptor(subtle, "timingSafeEqual");
      Object.defineProperty(subtle, "timingSafeEqual", { value: undefined, configurable: true, writable: true });
      try {
        expect(timingSafeEqual(bytes("abc"), bytes("abc"))).toBe(true);
        expect(timingSafeEqual(bytes("abc"), bytes("abd"))).toBe(false);
        expect(timingSafeEqual(bytes("abc"), bytes("ab"))).toBe(false);
      } finally {
        if (descriptor) Object.defineProperty(subtle, "timingSafeEqual", descriptor);
        else delete subtle.timingSafeEqual;
      }
    });
  });

  describe("byteStream", () => {
    it("streams an exact byte payload through readable and writable ends", async () => {
      const payload = new TextEncoder().encode("hello ember");
      const stream = byteStream(payload.byteLength);
      const writing = (async () => {
        const writer = stream.writable.getWriter();
        await writer.write(payload);
        await writer.close();
      })();
      const received = new Uint8Array(await new Response(stream.readable).arrayBuffer());
      await writing;
      expect(received).toEqual(payload);
    });

    it("falls back to TransformStream when FixedLengthStream is unavailable", async () => {
      const globals = globalThis as unknown as { FixedLengthStream?: unknown };
      const descriptor = Object.getOwnPropertyDescriptor(globals, "FixedLengthStream");
      Object.defineProperty(globals, "FixedLengthStream", { value: undefined, configurable: true, writable: true });
      try {
        const payload = new TextEncoder().encode("fallback stream");
        const stream = byteStream(payload.byteLength);
        expect(stream).toBeInstanceOf(TransformStream);
        const writing = (async () => {
          const writer = stream.writable.getWriter();
          await writer.write(payload);
          await writer.close();
        })();
        const received = new Uint8Array(await new Response(stream.readable).arrayBuffer());
        await writing;
        expect(received).toEqual(payload);
      } finally {
        if (descriptor) Object.defineProperty(globals, "FixedLengthStream", descriptor);
        else delete globals.FixedLengthStream;
      }
    });
  });

  describe("CLIENT_IP_HEADER integration", () => {
    beforeEach(freshDeploy);

    it("rate-limits sign-in attempts per CLIENT_IP_HEADER when set", async () => {
      const setup = await api("/api/first_run", {
        method: "POST",
        body: JSON.stringify({ name: "Ada Lovelace", emailAddress: "ada@example.com", password: "analytical engine" }),
      });
      expect(setup.status).toBe(201);

      const attempt = (forwardedFor: string) =>
        apiWith({ CLIENT_IP_HEADER: "X-Forwarded-For" }, "/api/session", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "203.0.113.1",
            "X-Forwarded-For": forwardedFor,
          },
          body: JSON.stringify({ emailAddress: "ada@example.com", password: "wrong-password" }),
        });

      for (let i = 0; i < 10; i++) expect((await attempt("198.51.100.1, 10.0.0.1")).status).toBe(401);
      expect((await attempt("198.51.100.1, 10.0.0.1")).status).toBe(429);
      // A second client behind the same CF-Connecting-IP is tracked under its own forwarded address.
      expect((await attempt("198.51.100.2, 10.0.0.1")).status).toBe(401);
    });
  });
});
