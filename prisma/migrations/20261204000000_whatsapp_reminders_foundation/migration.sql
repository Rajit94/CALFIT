-- AlterEnum
ALTER TYPE "WhatsAppMessageStatus" ADD VALUE 'SENDING';

-- AlterTable
ALTER TABLE "gym_reminder_settings" ALTER COLUMN "whatsappEnabled" SET DEFAULT false;

-- AlterTable
ALTER TABLE "whatsapp_message_logs" ADD COLUMN     "reminderDate" DATE;

-- CreateTable
CREATE TABLE "job_locks" (
    "name" TEXT NOT NULL,
    "holder" TEXT,
    "fenceToken" INTEGER NOT NULL DEFAULT 0,
    "lockedUntil" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "job_locks_pkey" PRIMARY KEY ("name")
);

-- CreateIndex
CREATE UNIQUE INDEX "whatsapp_message_logs_gymMemberId_reminderDate_key" ON "whatsapp_message_logs"("gymMemberId", "reminderDate");

-- =============================================================================
-- Hand-added below: data change and rules Prisma cannot express in schema.prisma.
-- =============================================================================

-- No gym may send WhatsApp reminders until its owner explicitly enables them.
UPDATE "gym_reminder_settings" SET "whatsappEnabled" = false WHERE "whatsappEnabled" = true;

-- Usage counters are only changed together with a conditional message status change; a double release
-- would push them below zero, so refuse that outright.
ALTER TABLE "gym_message_usage"
  ADD CONSTRAINT "gym_message_usage_counts_non_negative" CHECK ("sentCount" >= 0 AND "failedCount" >= 0);

-- Every fee reminder occupies its membership's slot for the day (unique gymMemberId + reminderDate).
-- Both columns are required: unique indexes allow any number of NULLs, so a NULL in either would escape the slot.
ALTER TABLE "whatsapp_message_logs"
  ADD CONSTRAINT "whatsapp_message_logs_fee_reminder_has_member_and_date"
  CHECK (
    "type" NOT IN ('FEE_REMINDER_BEFORE', 'FEE_REMINDER_DUE', 'FEE_REMINDER_OVERDUE')
    OR ("gymMemberId" IS NOT NULL AND "reminderDate" IS NOT NULL)
  );

ALTER TABLE "job_locks"
  ADD CONSTRAINT "job_locks_fence_token_non_negative" CHECK ("fenceToken" >= 0);
