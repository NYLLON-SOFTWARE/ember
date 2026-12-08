export interface PollOptions {
  /** Polling interval in milliseconds. Default: 50. */
  intervalMs?: number;
  /** Maximum time to wait before rejecting, in milliseconds. Default: 5_000. */
  timeoutMs?: number;
  /** Diagnostic message included if polling times out. */
  message?: string;
  /** When true, transient errors thrown by `fn` are caught and retried until timeout. Default: false. */
  ignoreErrors?: boolean;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Repeatedly evaluates `fn` until it returns a truthy value (not `false`, `null`, or `undefined`),
 * or rejects with a diagnostic error when `timeoutMs` expires.
 */
export async function pollUntil<T>(
  fn: () => T | null | undefined | false | Promise<T | null | undefined | false>,
  options?: PollOptions,
): Promise<T> {
  const intervalMs = options?.intervalMs ?? 50;
  const timeoutMs = options?.timeoutMs ?? 5_000;
  const ignoreErrors = options?.ignoreErrors ?? false;
  const deadline = performance.now() + timeoutMs;

  let attempts = 0;
  let lastError: unknown;

  while (true) {
    attempts += 1;
    try {
      const value = await fn();
      if (value !== false && value !== null && value !== undefined) {
        return value;
      }
      lastError = undefined;
    } catch (error) {
      if (!ignoreErrors) {
        throw error;
      }
      lastError = error;
    }

    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      const base = options?.message ?? `Condition was not satisfied within ${timeoutMs}ms`;
      const detail =
        lastError instanceof Error
          ? ` (last error after ${attempts} attempts: ${lastError.message})`
          : lastError !== undefined
            ? ` (last error after ${attempts} attempts: ${String(lastError)})`
            : ` (after ${attempts} attempts)`;
      throw new Error(`${base}${detail}`);
    }

    await sleep(Math.min(intervalMs, Math.max(1, Math.floor(remaining))));
  }
}
