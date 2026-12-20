import { NextResponse } from "next/server";
import { normalizeOtlpTraces } from "../../../../../lib/otlp";
import { saveTelemetry, verifyIngestionKey } from "../../../../../lib/telemetry";

export const runtime = "nodejs";

export async function POST(request: Request) {
  if (!verifyIngestionKey(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const payload = await request.json();
    const records = normalizeOtlpTraces(payload);
    const result = await saveTelemetry(records);
    return NextResponse.json(result, { status: 202 });
  } catch {
    return NextResponse.json({ error: "Invalid OTLP traces" }, { status: 400 });
  }
}
