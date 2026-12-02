ALTER TABLE "StudentFeedback" ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
CREATE UNIQUE INDEX "StudentFeedback_studentId_key" ON "StudentFeedback"("studentId");
