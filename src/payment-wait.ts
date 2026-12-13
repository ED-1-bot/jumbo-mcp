import type { PaymentLinkEnvelope } from "./payment.js";

/**
 * Bounded settlement wait.
 *
 * `jumbo_payment_status` is a single read: the caller has to come back after
 * `poll_after_seconds` for as long as the payment is in flight, which for a
 * 30-attempt ladder means dozens of model turns watching one payment. This
 * module long-polls inside a single call instead, with a hard ceiling so no MCP
 * request can hang indefinitely.
 *
 * Pure with respect to the clock: `now` and `sleep` are injected, so the tests
 * run instantly and deterministically.
 */

/** No single wait call may block longer than this, regardless of what was asked. */
export const MAX_WAIT_SECONDS = 120;

/** States where the wait is over because there is nothing left to watch. */
const DONE_STATES = new Set(["PAID", "FAILED", "EXPIRED"]);

export interface WaitForSettlementInput {
  /** One status read; usually `resolvePaymentEnvelope`. */
  readEnvelope: () => Promise<PaymentLinkEnvelope>;
  /** Requested ceiling; clamped to [1, MAX_WAIT_SECONDS]. Default 60. */
  maxWaitSeconds?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface WaitForSettlementResult {
  envelope: PaymentLinkEnvelope;
  /** Completed status reads, including the first. */
  attempts: number;
  waited_seconds: number;
  /** True when the state left AWAITING_PAYMENT/PROCESSING. */
  changed: boolean;
  /** True when the ceiling was reached while the payment was still in flight. */
  exhausted: boolean;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Clamp a requested wait to something a single tool call can survive. */
export function clampWaitSeconds(value: number | null | undefined): number {
  const requested = Number.isFinite(value as number) ? Number(value) : 60;
  return Math.min(MAX_WAIT_SECONDS, Math.max(1, Math.trunc(requested)));
}

export async function waitForSettlement(
  input: WaitForSettlementInput
): Promise<WaitForSettlementResult> {
  const sleep = input.sleep ?? defaultSleep;
  const now = input.now ?? (() => Date.now());
  const budgetSeconds = clampWaitSeconds(input.maxWaitSeconds);

  const startedAt = now();
  let attempts = 0;
  let envelope = await input.readEnvelope();
  attempts += 1;

  const inFlight = () => envelope.state === "AWAITING_PAYMENT" || envelope.state === "PROCESSING";

  while (inFlight()) {
    const elapsedSeconds = Math.max(0, (now() - startedAt) / 1000);
    const nextPoll = envelope.poll_after_seconds > 0 ? envelope.poll_after_seconds : 30;
    if (elapsedSeconds + nextPoll > budgetSeconds) {
      return {
        envelope,
        attempts,
        waited_seconds: Math.round(elapsedSeconds),
        changed: false,
        exhausted: true,
      };
    }
    await sleep(nextPoll * 1000);
    envelope = await input.readEnvelope();
    attempts += 1;
  }

  return {
    envelope,
    attempts,
    waited_seconds: Math.round(Math.max(0, (now() - startedAt) / 1000)),
    changed: DONE_STATES.has(envelope.state),
    exhausted: false,
  };
}
