import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  createLinearLimitGate,
  DEFAULT_LINEAR_REQUEST_BUDGET,
  LIMIT_BACKOFF_MAX_MS,
  LIMIT_BACKOFF_MS,
  parseResetEpoch,
  readLimitHeaders,
  sharedLinearLimitGate,
} from "./limit-gate.ts";

function recorded(): { status: number; headers: Record<string, string> } {
  return JSON.parse(
    readFileSync(new URL("./fixtures/ratelimit-headers.json", import.meta.url), "utf8"),
  ) as { status: number; headers: Record<string, string> };
}

const NOW = Date.parse("2026-12-06T10:00:00.000Z");

test("the recorded answer pins every rate-limit header name", () => {
  const { headers } = recorded();
  const read = readLimitHeaders(headers);
  assert.deepEqual(read.requests, {
    limit: 5000,
    remaining: 4382,
    resetAt: 1796282400000,
  });
  assert.deepEqual(read.complexity, {
    limit: 3_000_000,
    remaining: 2_954_120,
    resetAt: 1796282400000,
  });
  assert.equal(read.complexityUsed, 37);
});

test("a Reset below 1e12 counts as seconds", () => {
  assert.equal(parseResetEpoch("1796282400"), 1_796_282_400_000);
  assert.equal(parseResetEpoch("1796282400000"), 1_796_282_400_000);
  assert.equal(parseResetEpoch("soon"), undefined);
});

test("with no headers the gate reports Linear's 5,000 request budget", () => {
  const gate = createLinearLimitGate();
  assert.equal(gate.budget(), DEFAULT_LINEAR_REQUEST_BUDGET);
});

test("a 429 closes the gate until the latest exhausted Reset, plus jitter", () => {
  const gate = createLinearLimitGate({ now: () => NOW, random: () => 0 });
  const resetAt = NOW + 90_000;
  gate.observe({
    status: 429,
    rateLimited: true,
    headers: {
      "x-ratelimit-requests-remaining": "0",
      "x-ratelimit-requests-reset": String(resetAt),
      "x-ratelimit-complexity-remaining": "0",
      "x-ratelimit-complexity-reset": String(resetAt + 30_000),
    },
    now: NOW,
  });
  assert.equal(gate.limitedUntil(NOW), new Date(resetAt + 30_000).toISOString());
  assert.equal(gate.state(NOW).limitedUntil, new Date(resetAt + 30_000).toISOString());
  // The first call after the reset goes out as normal.
  assert.equal(gate.limitedUntil(resetAt + 30_001), undefined);
});

test("jitter is 0 to 30 s on a Reset, and is added to the end", () => {
  const gate = createLinearLimitGate({ now: () => NOW, random: () => 1 });
  const resetAt = NOW + 60_000;
  gate.observe({
    status: 429,
    rateLimited: true,
    headers: { "x-ratelimit-requests-reset": String(resetAt) },
    now: NOW,
  });
  assert.equal(gate.limitedUntil(NOW), new Date(resetAt + 30_000).toISOString());
});

test("a successful answer with Remaining 0 closes the gate before the next call", () => {
  const gate = createLinearLimitGate({ now: () => NOW, random: () => 0 });
  const resetAt = NOW + 45_000;
  gate.observe({
    status: 200,
    rateLimited: false,
    headers: {
      "x-ratelimit-requests-limit": "5000",
      "x-ratelimit-requests-remaining": "0",
      "x-ratelimit-requests-reset": String(resetAt),
    },
    now: NOW,
  });
  assert.deepEqual(gate.state(NOW), {
    limitedUntil: new Date(resetAt).toISOString(),
    remaining: 0,
    limit: 5000,
    resetAt: new Date(resetAt).toISOString(),
  });
});

test("with no Reset the gate uses Retry-After, then a 15-minute backoff capped at an hour", () => {
  const gate = createLinearLimitGate({ now: () => NOW, random: () => 0 });
  gate.observe({ status: 429, rateLimited: true, retryAfterMs: 20_000, now: NOW });
  assert.equal(gate.limitedUntil(NOW), new Date(NOW + 20_000).toISOString());

  // A second answer without a Retry-After doubles from 15 minutes.
  gate.observe({ status: 429, rateLimited: true, now: NOW });
  assert.equal(gate.limitedUntil(NOW), new Date(NOW + LIMIT_BACKOFF_MS * 2).toISOString());
  gate.observe({ status: 429, rateLimited: true, now: NOW });
  assert.equal(gate.limitedUntil(NOW), new Date(NOW + LIMIT_BACKOFF_MS * 4).toISOString());
  gate.observe({ status: 429, rateLimited: true, now: NOW });
  assert.equal(gate.limitedUntil(NOW), new Date(NOW + LIMIT_BACKOFF_MAX_MS).toISOString());
  gate.observe({ status: 429, rateLimited: true, now: NOW });
  assert.equal(gate.limitedUntil(NOW), new Date(NOW + LIMIT_BACKOFF_MAX_MS).toISOString());
});

test("a clean answer with budget left resets the doubling", () => {
  const gate = createLinearLimitGate({ now: () => NOW, random: () => 0 });
  gate.observe({ status: 429, rateLimited: true, now: NOW });
  gate.observe({
    status: 200,
    rateLimited: false,
    headers: { "x-ratelimit-requests-remaining": "100" },
    now: NOW,
  });
  gate.observe({ status: 429, rateLimited: true, now: NOW });
  assert.equal(gate.limitedUntil(NOW), new Date(NOW + LIMIT_BACKOFF_MS).toISOString());
});

test("one gate is shared per API key, and another key gets another gate", () => {
  const a = sharedLinearLimitGate("lin_api_a");
  const again = sharedLinearLimitGate("lin_api_a");
  const b = sharedLinearLimitGate("lin_api_b");
  assert.equal(a, again);
  assert.notEqual(a, b);
});
