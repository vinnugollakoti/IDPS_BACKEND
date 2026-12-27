BEGIN;
CREATE TABLE "ParentAlert" (
    "id" SERIAL PRIMARY KEY,
    "parentId" INTEGER NOT NULL,
    "studentId" INTEGER NOT NULL,
    "eventKey" TEXT NOT NULL,
    "examId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claimedAt" TIMESTAMP(3),
    "accepted" INTEGER NOT NULL DEFAULT 0,
    "failed" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "ParentAlert_parentId_studentId_fkey" FOREIGN KEY ("parentId", "studentId")
      REFERENCES "ParentStudent"("parentId", "studentId") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ParentAlert_examId_fkey" FOREIGN KEY ("examId")
      REFERENCES "Exam"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "ParentAlert_parentId_createdAt_idx" ON "ParentAlert"("parentId", "createdAt");
CREATE INDEX "ParentAlert_examId_idx" ON "ParentAlert"("examId");
CREATE INDEX "ParentAlert_claimedAt_createdAt_idx" ON "ParentAlert"("claimedAt", "createdAt");
CREATE UNIQUE INDEX "ParentAlert_parentId_studentId_eventKey_key" ON "ParentAlert"("parentId", "studentId", "eventKey");
COMMIT;
