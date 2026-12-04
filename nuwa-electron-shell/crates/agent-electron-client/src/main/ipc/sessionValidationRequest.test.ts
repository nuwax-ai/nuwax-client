import { afterEach, describe, expect, it, vi } from "vitest";
import { requestSessionValidation } from "./sessionValidationRequest";

afterEach(() => vi.useRealTimers());

describe("session validation recovery", () => {
  it("retries a gateway failure and an HTML response until the session is valid", async () => {
    vi.useFakeTimers();
    const fetchResponse = vi.fn()
      .mockResolvedValueOnce(new Response("bad gateway", { status: 502 }))
      .mockResolvedValueOnce(new Response("<!DOCTYPE html>"))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: "0000", data: { userName: "alice" } })));
    const onRetry = vi.fn();
    const result = requestSessionValidation(fetchResponse, () => true, onRetry);
    await vi.advanceTimersByTimeAsync(1_500);
    expect((await result)?.payload).toEqual({ code: "0000", data: { userName: "alice" } });
    expect(fetchResponse).toHaveBeenCalledTimes(3);
    expect(fetchResponse.mock.calls[0][0]).toBeInstanceOf(AbortSignal);
    expect(onRetry.mock.calls.map(([details]) => details.status)).toEqual([502, 200]);
  });

  it("keeps retrying through a prolonged temporary outage, then stops after the bounded budget", async () => {
    vi.useFakeTimers();
    const fetchResponse = vi.fn().mockRejectedValue(new TypeError("offline"));
    const result = requestSessionValidation(fetchResponse, () => true);
    const assertion = expect(result).rejects.toThrow("offline");
    await vi.advanceTimersByTimeAsync(120_500);
    await assertion;
    expect(fetchResponse).toHaveBeenCalledTimes(10);
  });

  it.each([401, 403])("does not retry a definitive HTTP %i response", async (status) => {
    const fetchResponse = vi.fn().mockResolvedValue(new Response("", { status }));
    expect((await requestSessionValidation(fetchResponse, () => true))?.response.status).toBe(status);
    expect(fetchResponse).toHaveBeenCalledTimes(1);
  });

  it.each([403, 503])("preserves an explicit expired-session business code on HTTP %i", async (status) => {
    const fetchResponse = vi.fn().mockResolvedValue(new Response(JSON.stringify({ code: "4010" }), { status }));
    expect((await requestSessionValidation(fetchResponse, () => true))?.payload).toEqual({ code: "4010" });
    expect(fetchResponse).toHaveBeenCalledTimes(1);
  });

  it("stops when the originating session changes while waiting", async () => {
    vi.useFakeTimers();
    let current = true;
    const fetchResponse = vi.fn().mockResolvedValue(new Response("bad gateway", { status: 502 }));
    const result = requestSessionValidation(fetchResponse, () => current);
    await vi.advanceTimersByTimeAsync(1);
    current = false;
    await vi.advanceTimersByTimeAsync(500);
    expect(await result).toBeNull();
    expect(fetchResponse).toHaveBeenCalledTimes(1);
  });
});
