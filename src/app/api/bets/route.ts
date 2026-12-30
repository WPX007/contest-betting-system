import { NextRequest, NextResponse } from "next/server";
import { authErrorResponse, requireUser } from "@/lib/auth/session";
import { betReceipt, placeBet } from "@/lib/services/bet-service";

export async function POST(request: NextRequest) {
  try {
    const user = await requireUser();
    const result = await placeBet(user.id, await request.json());
    return NextResponse.json({ data: betReceipt(result) }, { status: result.duplicate ? 200 : 201 });
  } catch (error) {
    const authError = authErrorResponse(error);
    if (authError) return NextResponse.json({ error: authError.message }, { status: authError.status });
    const message = error instanceof Error ? error.message : "请求无效";
    const status = message.includes("余额已发生变化") || message.includes("结算比例已更新") ? 409 : 400;
    return NextResponse.json({ error: message }, { status });
  }
}
