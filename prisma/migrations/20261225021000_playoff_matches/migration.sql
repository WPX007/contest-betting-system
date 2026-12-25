-- AlterTable
ALTER TABLE "Match" ADD COLUMN "isPlayoff" BOOLEAN NOT NULL DEFAULT false;

-- Existing weeks after the regular season were admin-created extra matches.
UPDATE "Match"
SET "isPlayoff" = true,
    "bestOf" = 1
WHERE "weekNumber" > 11;
