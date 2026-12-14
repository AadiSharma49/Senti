BEGIN;

-- Legacy transport rows contain no trustworthy requester identity. Drop all
-- pending jobs and cached results rather than guessing or carrying them forward.
-- Hold the lock across the purge and ALTER so legacy writers cannot refill it.
LOCK TABLE "FileRequest" IN ACCESS EXCLUSIVE MODE;
DELETE FROM "FileRequest";

ALTER TABLE "FileRequest"
    ADD COLUMN "requesterDeviceId" TEXT NOT NULL,
    ADD COLUMN "expiresAt" TIMESTAMP(3) NOT NULL;

ALTER TABLE "FileRequest" ADD CONSTRAINT "FileRequest_requesterDeviceId_fkey"
    FOREIGN KEY ("requesterDeviceId") REFERENCES "Device"("id") ON DELETE CASCADE ON UPDATE CASCADE;

DROP INDEX "FileRequest_deviceId_state_idx";
CREATE INDEX "FileRequest_deviceId_state_createdAt_idx" ON "FileRequest"("deviceId", "state", "createdAt");
CREATE INDEX "FileRequest_requesterDeviceId_idx" ON "FileRequest"("requesterDeviceId");
CREATE INDEX "FileRequest_expiresAt_idx" ON "FileRequest"("expiresAt");

COMMIT;
