export type NodeBodyInit = RequestInit["body"];
export type NodeRequestRedirect = NonNullable<RequestInit["redirect"]>;

export interface HttpRequestOptions {
  method?: string;
  /** Pass `undefined` as a value to explicitly omit a default header (e.g., negative CSRF tests). */
  headers?: Record<string, string | undefined>;
  body?: NodeBodyInit | Uint8Array;
  /** Auto-serializes as JSON and sets `Content-Type: application/json` if not already set. */
  json?: unknown;
  /** Defaults to `"manual"` so 301/302/307 redirects are directly inspectable. */
  redirect?: NodeRequestRedirect;
  /**
   * Defaults to `true` on non-GET/HEAD writes: attaches `Origin` and `Sec-Fetch-Site: same-origin`
   * unless overridden via `headers`. Set to `false` to suppress automatic same-origin headers.
   */
  sameOrigin?: boolean;
  /** Per-request timeout in milliseconds (default 15_000). */
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface HttpJsonResponse<T> {
  readonly status: number;
  readonly headers: Headers;
  readonly data: T;
}

export interface HttpClient {
  readonly baseUrl: string;
  readonly origin: string;
  cookieHeader(): string | undefined;
  getCookie(name: string): string | undefined;
  setCookie(name: string, value: string): void;
  clearCookies(): void;
  /** Creates an independent HttpClient pre-seeded with a copy of this client's cookies. */
  clone(baseUrlOrGetter?: string | (() => string)): HttpClient;

  request(pathOrUrl: string, options?: HttpRequestOptions): Promise<Response>;
  get(path: string, options?: Omit<HttpRequestOptions, "method">): Promise<Response>;
  head(path: string, options?: Omit<HttpRequestOptions, "method">): Promise<Response>;
  post(path: string, options?: Omit<HttpRequestOptions, "method">): Promise<Response>;
  put(path: string, options?: Omit<HttpRequestOptions, "method">): Promise<Response>;
  patch(path: string, options?: Omit<HttpRequestOptions, "method">): Promise<Response>;
  delete(path: string, options?: Omit<HttpRequestOptions, "method">): Promise<Response>;

  json<T = unknown>(
    path: string,
    options?: HttpRequestOptions & { expectedStatus?: number | readonly number[] },
  ): Promise<HttpJsonResponse<T>>;
  postForm(
    path: string,
    form: FormData,
    options?: Omit<HttpRequestOptions, "method" | "body" | "json">,
  ): Promise<Response>;
  getRange(
    path: string,
    range: string,
    options?: Omit<HttpRequestOptions, "method">,
  ): Promise<Response>;
  putBytes(
    path: string,
    bytes: Uint8Array,
    options?: Omit<HttpRequestOptions, "method" | "body" | "json">,
  ): Promise<Response>;
}

export interface HttpClientOptions {
  fetchImpl?: (input: Request | URL | string, init?: RequestInit) => Promise<Response>;
  defaultHeaders?: Record<string, string>;
  defaultRedirect?: NodeRequestRedirect;
}

function getSetCookieLines(headers: Headers): string[] {
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

function updateCookieJar(jar: Map<string, string>, headers: Headers): void {
  for (const line of getSetCookieLines(headers)) {
    const parts = line.split(";");
    const first = parts[0]?.trim();
    if (!first) {
      continue;
    }
    const eq = first.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();

    let expired = value.length === 0;
    for (let i = 1; i < parts.length; i += 1) {
      const attr = parts[i]?.trim();
      if (!attr) {
        continue;
      }
      const attrEq = attr.indexOf("=");
      if (attrEq <= 0) {
        continue;
      }
      const attrName = attr.slice(0, attrEq).trim().toLowerCase();
      const attrValue = attr.slice(attrEq + 1).trim();
      if (attrName === "max-age") {
        const seconds = Number(attrValue);
        if (!Number.isNaN(seconds) && seconds <= 0) {
          expired = true;
        }
      } else if (attrName === "expires") {
        const parsed = Date.parse(attrValue);
        if (!Number.isNaN(parsed) && parsed <= Date.now()) {
          expired = true;
        }
      }
    }

    if (expired) {
      jar.delete(name);
    } else {
      jar.set(name, value);
    }
  }
}

function normalizeBody(
  body: NodeBodyInit | Uint8Array,
): { body: NodeBodyInit; needsDuplex: boolean } {
  if (body === undefined || body === null) {
    return { body, needsDuplex: false };
  }
  if (body instanceof Uint8Array) {
    return {
      body: Buffer.from(body.buffer, body.byteOffset, body.byteLength),
      needsDuplex: false,
    };
  }
  if (body instanceof ReadableStream) {
    return { body, needsDuplex: true };
  }
  return { body, needsDuplex: false };
}

export function createHttpClient(
  baseUrlOrGetter: string | (() => string),
  options?: HttpClientOptions,
): HttpClient {
  const resolveBaseUrl =
    typeof baseUrlOrGetter === "function" ? baseUrlOrGetter : () => baseUrlOrGetter;
  const fetchImpl = options?.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const defaultHeaders = { ...(options?.defaultHeaders ?? {}) };
  const defaultRedirect: NodeRequestRedirect = options?.defaultRedirect ?? "manual";
  const jar = new Map<string, string>();

  function buildCookieHeader(): string | undefined {
    if (jar.size === 0) {
      return undefined;
    }
    return Array.from(jar.entries())
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");
  }

  async function request(pathOrUrl: string, reqOptions?: HttpRequestOptions): Promise<Response> {
    const base = resolveBaseUrl();
    const targetUrl = /^https?:\/\//i.test(pathOrUrl)
      ? new URL(pathOrUrl)
      : new URL(pathOrUrl, base.endsWith("/") ? base : `${base}/`);
    const method = (reqOptions?.method ?? "GET").toUpperCase();
    const isWrite = method !== "GET" && method !== "HEAD";

    const headers = new Headers();
    for (const [k, v] of Object.entries(defaultHeaders)) {
      headers.set(k, v);
    }

    if (isWrite && reqOptions?.sameOrigin !== false) {
      headers.set("Origin", targetUrl.origin);
      headers.set("Sec-Fetch-Site", "same-origin");
    }

    let rawBody: NodeBodyInit | Uint8Array = reqOptions?.body;
    if (reqOptions?.json !== undefined) {
      rawBody = JSON.stringify(reqOptions.json);
      if (!headers.has("content-type")) {
        headers.set("Content-Type", "application/json");
      }
    }

    let callerSpecifiedCookie = false;
    if (reqOptions?.headers) {
      for (const [k, v] of Object.entries(reqOptions.headers)) {
        if (k.toLowerCase() === "cookie") {
          callerSpecifiedCookie = true;
        }
        if (v === undefined) {
          headers.delete(k);
        } else {
          headers.set(k, v);
        }
      }
    }

    if (!callerSpecifiedCookie) {
      const cookie = buildCookieHeader();
      if (cookie) {
        headers.set("Cookie", cookie);
      }
    }

    const { body, needsDuplex } = normalizeBody(rawBody);
    if (body instanceof FormData) {
      headers.delete("content-type");
    }

    const timeoutMs = reqOptions?.timeoutMs ?? 15_000;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = reqOptions?.signal
      ? AbortSignal.any([reqOptions.signal, timeoutSignal])
      : timeoutSignal;

    const init: RequestInit & { duplex?: "half" } = {
      method,
      headers,
      redirect: reqOptions?.redirect ?? defaultRedirect,
      signal,
    };
    if (body !== undefined) {
      init.body = body;
    }
    if (needsDuplex) {
      init.duplex = "half";
    }

    const response = await fetchImpl(targetUrl.toString(), init);
    updateCookieJar(jar, response.headers);
    return response;
  }

  const client: HttpClient = {
    get baseUrl(): string {
      return resolveBaseUrl();
    },
    get origin(): string {
      return new URL(resolveBaseUrl()).origin;
    },
    cookieHeader(): string | undefined {
      return buildCookieHeader();
    },
    getCookie(name: string): string | undefined {
      return jar.get(name);
    },
    setCookie(name: string, value: string): void {
      jar.set(name, value);
    },
    clearCookies(): void {
      jar.clear();
    },
    clone(overrideBase?: string | (() => string)): HttpClient {
      const copy = createHttpClient(overrideBase ?? baseUrlOrGetter, {
        fetchImpl,
        defaultHeaders,
        defaultRedirect,
      });
      for (const [name, value] of jar.entries()) {
        copy.setCookie(name, value);
      }
      return copy;
    },

    request,
    get(path, opts) {
      return request(path, { ...opts, method: "GET" });
    },
    head(path, opts) {
      return request(path, { ...opts, method: "HEAD" });
    },
    post(path, opts) {
      return request(path, { ...opts, method: "POST" });
    },
    put(path, opts) {
      return request(path, { ...opts, method: "PUT" });
    },
    patch(path, opts) {
      return request(path, { ...opts, method: "PATCH" });
    },
    delete(path, opts) {
      return request(path, { ...opts, method: "DELETE" });
    },

    async json<T = unknown>(
      path: string,
      opts?: HttpRequestOptions & { expectedStatus?: number | readonly number[] },
    ): Promise<HttpJsonResponse<T>> {
      const res = await request(path, opts);
      const expected = opts?.expectedStatus;
      if (expected !== undefined) {
        const allowed = typeof expected === "number" ? [expected] : expected;
        if (!allowed.includes(res.status)) {
          const text = await res.text().catch(() => "<unreadable body>");
          throw new Error(
            `HTTP ${opts?.method ?? "GET"} ${path} returned ${res.status}, expected ${allowed.join(" or ")}. Body: ${text}`,
          );
        }
      }
      const data = (await res.json()) as T;
      return { status: res.status, headers: res.headers, data };
    },

    postForm(path, form, opts) {
      return request(path, { ...opts, method: "POST", body: form });
    },

    getRange(path, range, opts) {
      return request(path, {
        ...opts,
        method: "GET",
        headers: {
          ...opts?.headers,
          Range: range,
        },
      });
    },

    putBytes(path, bytes, opts) {
      return request(path, {
        ...opts,
        method: "PUT",
        body: bytes,
        headers: {
          "Content-Length": String(bytes.byteLength),
          ...opts?.headers,
        },
      });
    },
  };

  return client;
}
