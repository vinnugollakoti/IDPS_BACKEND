BEGIN;
ALTER TYPE "FeeType" RENAME VALUE 'BUS' TO 'TRANSPORT';
-- Some existing installations already added the display-title column outside migration history.
ALTER TABLE "Fee" ADD COLUMN IF NOT EXISTS "title" TEXT;
ALTER TABLE "Fee" ADD COLUMN "categoryKey" TEXT NOT NULL DEFAULT '';
UPDATE "Fee"
SET "categoryKey" = coalesce(nullif(lower(btrim(regexp_replace("title", '[[:space:]]+', ' ', 'g'))), ''), 'other')
WHERE "type" = 'OTHER';
UPDATE "Fee" SET "title" = 'Transport Fee'
WHERE "type" = 'TRANSPORT' AND lower(btrim(coalesce("title", ''))) IN ('', 'bus', 'bus fee');
CREATE UNIQUE INDEX "Fee_studentId_type_academicYear_categoryKey_key" ON "Fee"("studentId", "type", "academicYear", "categoryKey");
DROP INDEX "Fee_studentId_type_academicYear_key";
COMMIT;
