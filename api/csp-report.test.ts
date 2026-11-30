import { afterEach, describe, expect, it, vi } from "vitest";
import type { VercelRequest, VercelResponse } from "../server/_lib/types/vercel.js";

function makeResponse() {
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
    end: vi.fn().mockReturnThis(),
  };
  return res as unknown as VercelResponse & { status: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
}

function makeReportRequest(lineNumber: number): VercelRequest {
  return {
    method: "POST",
    headers: {},
    body: {
      "csp-report": {
        "document-uri": "https://example.test/page",
        "effective-directive": "script-src",
        "blocked-uri": "https://blocked.example.test/script.js",
        "source-file": "https://example.test/assets/app.js",
        "line-number": lineNumber,
      },
    },
  } as unknown as VercelRequest;
}

describe("api/csp-report", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("bounds reportDedupe at 2_000 entries by evicting oldest signatures", async () => {
    const { default: handler } = await import("./csp-report.js");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    // Insert signature #0 and verify it is deduplicated while within the cap.
    await handler(makeReportRequest(0), makeResponse());
    expect(warn).toHaveBeenCalledTimes(1);

    await handler(makeReportRequest(0), makeResponse());
    expect(warn).toHaveBeenCalledTimes(1);

    // Fill up to exactly 2,000 distinct entries (#0 .. #1999).
    for (let i = 1; i < 2_000; i += 1) {
      await handler(makeReportRequest(i), makeResponse());
    }
    expect(warn).toHaveBeenCalledTimes(2_000);

    // #0 is still within the 2,000-entry window, so a duplicate is still suppressed.
    await handler(makeReportRequest(0), makeResponse());
    expect(warn).toHaveBeenCalledTimes(2_000);

    // Inserting entry #2000 pushes the map past 2,000 and evicts the oldest entry (#0).
    await handler(makeReportRequest(2_000), makeResponse());
    expect(warn).toHaveBeenCalledTimes(2_001);

    // #0 was evicted, so re-sending it logs again; #2000 is retained, so re-sending it is suppressed.
    await handler(makeReportRequest(0), makeResponse());
    expect(warn).toHaveBeenCalledTimes(2_002);

    await handler(makeReportRequest(2_000), makeResponse());
    expect(warn).toHaveBeenCalledTimes(2_002);
  });
});
