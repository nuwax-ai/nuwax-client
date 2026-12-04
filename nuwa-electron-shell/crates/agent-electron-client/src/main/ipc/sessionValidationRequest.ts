// Keep a transient gateway failure from immediately turning startup into an error page.
const RETRY_DELAYS_MS = [500, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 30_000, 30_000];
const REQUEST_TIMEOUT_MS = 8_000;

export async function requestSessionValidation(
  fetchResponse: (signal: AbortSignal) => Promise<Response>,
  isCurrent: () => boolean,
  onRetry?: (details: { attempt: number; status?: number; delayMs: number }) => void,
): Promise<{ response: Response; payload: unknown } | null> {
  for (let attempt = 0; ; attempt++) {
    if (!isCurrent()) return null;
    let status: number | undefined;
    try {
      const response = await fetchResponse(AbortSignal.timeout(REQUEST_TIMEOUT_MS));
      status = response.status;
      if (!isCurrent()) return null;
      if (response.status === 401) return { response, payload: null };
      const transient = response.status === 408 || response.status === 429 || response.status >= 500;
      let payload: unknown;
      try { payload = await response.json(); }
      catch (error) {
        if (!response.ok && !transient) return { response, payload: null };
        throw error;
      }
      if (!isCurrent()) return null;
      const code = (payload && typeof payload === "object" && "code" in payload) ? payload.code : undefined;
      if (code === "4010" || code === "4011") return { response, payload };
      if (transient) throw new Error(`Session validation HTTP ${response.status}`);
      return { response, payload };
    } catch (error) {
      if (!isCurrent()) return null;
      if (attempt >= RETRY_DELAYS_MS.length) throw error;
      onRetry?.({ attempt: attempt + 1, status, delayMs: RETRY_DELAYS_MS[attempt] });
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]));
    }
  }
}
