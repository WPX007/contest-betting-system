-- Only fill in the missing format. Scheduling and opening funds stay untouched.
UPDATE "Match"
SET "bestOf" = 3, "updatedAt" = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE "weekNumber" > 11
  AND "isPlayoff" = false
  AND "bestOf" = 0
  AND "status" = 'SCHEDULED';
