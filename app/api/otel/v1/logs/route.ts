import { NextResponse } from "next/server";
import { normalizeOtlpLogs } from "../../../../../lib/otlp";
import { saveTelemetry, verifyIngestionKey } from "../../../../../lib/telemetry";

export const runtime = "nodejs";

export async function POST(request: Request) {
  if (!verifyIngestionKey(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const records = normalizeOtlpLogs(await request.json());
    const result = await saveTelemetry(records);
    return NextResponse.json(result, { status: 202 });
  } catch {
    return NextResponse.json({ error: "Invalid OTLP logs" }, { status: 400 });
  }
}
