/**
 * Two small extensions of the OTel context, used to tag and stitch agent work
 * (src/lib/agent-telemetry-runtime.ts):
 *
 *  - ambient attributes: values put on the context are stamped on every span started under it
 *    (by `ambientSpanProcessor`), so deep call sites (tool spans, model calls, HTTP) need no
 *    extra parameters;
 *  - spans with ids chosen up front (`startSpanWithIds()`), so children can be parented on a
 *    span that is only emitted later, possibly by another process.
 *
 * Imports only the OTel API (SDK types aside), so the providers can use it.
 */
import { randomBytes } from "node:crypto";
import { context, createContextKey, type Attributes, type Context, type Span } from "@opentelemetry/api";
import type { IdGenerator, SpanProcessor } from "@opentelemetry/sdk-trace-base";

export interface SpanIds { traceId: string; spanId: string }

interface Ambient { span: Attributes; metric: Attributes }

const AMBIENT_KEY = createContextKey("ctm.ambient_attributes");

/** `span` goes on every span started under the returned context; `metric` is its low-cardinality part. */
export function withAmbientAttributes(ctx: Context, span: Attributes, metric: Attributes = {}): Context {
  return ctx.setValue(AMBIENT_KEY, { span, metric } satisfies Ambient);
}

export function ambientSpanAttributes(ctx: Context = context.active()): Attributes {
  return (ctx.getValue(AMBIENT_KEY) as Ambient | undefined)?.span ?? {};
}

export function ambientMetricAttributes(ctx: Context = context.active()): Attributes {
  return (ctx.getValue(AMBIENT_KEY) as Ambient | undefined)?.metric ?? {};
}

/** The ambient span attributes as strings, for a spawned CLI's OTEL_RESOURCE_ATTRIBUTES. */
export function ambientResourceAttributes(): Record<string, string> {
  return Object.fromEntries(Object.entries(ambientSpanAttributes()).map(([k, v]) => [k, String(v)]));
}

/** Stamps the ambient attributes on each span as it starts. Exports nothing itself. */
export const ambientSpanProcessor: SpanProcessor = {
  onStart(span, parentContext) { span.setAttributes(ambientSpanAttributes(parentContext)); },
  onEnd() {},
  forceFlush: async () => {},
  shutdown: async () => {},
};

// On globalThis because Next bundles this module more than once (instrumentation vs. routes).
const reserved = globalThis as unknown as { __ctmReservedSpanIds?: SpanIds };

function randomId(bytes: number): string {
  const id = randomBytes(bytes).toString("hex");
  return /^0+$/.test(id) ? randomId(bytes) : id;
}

/** Random ids, except inside `startSpanWithIds()`. */
export const spanIdGenerator: IdGenerator = {
  generateTraceId: () => reserved.__ctmReservedSpanIds?.traceId ?? randomId(16),
  generateSpanId: () => reserved.__ctmReservedSpanIds?.spanId ?? randomId(8),
};

/** `start` must synchronously start exactly one root span; it gets `ids`. */
export function startSpanWithIds(ids: SpanIds, start: () => Span): Span {
  reserved.__ctmReservedSpanIds = ids;
  try {
    return start();
  } finally {
    reserved.__ctmReservedSpanIds = undefined;
  }
}
