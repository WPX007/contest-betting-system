import type { Prisma } from "@/generated/prisma/client";
import { z } from "zod";

const percentage = z.number().min(0).max(100);
export const ratioSettings = z.object({
  returnPercent: percentage,
  prizePercent: percentage,
  recoveryPercent: percentage,
});

export function ratioBasisPoints(ratios: z.infer<typeof ratioSettings>) {
  const result = {
    returnRatioBps: Math.round(ratios.returnPercent * 100),
    prizeRatioBps: Math.round(ratios.prizePercent * 100),
    recoveryRatioBps: Math.round(ratios.recoveryPercent * 100),
  };
  if (result.returnRatioBps + result.prizeRatioBps + result.recoveryRatioBps !== 10_000) {
    throw new Error("结算比例合计必须为 100%");
  }
  return result;
}

// Settings are saved as partial patches. New markets may still carry the schema defaults.
export async function latestRatioSettings(db: Pick<Prisma.TransactionClient, "auditLog">) {
  const setting = await db.auditLog.findFirst({
    where: { action: "SYSTEM_SETTINGS", target: "default", after: { contains: '"ratios":' } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { after: true },
  });
  if (!setting?.after) return null;
  return ratioBasisPoints(ratioSettings.parse(JSON.parse(setting.after).ratios));
}
