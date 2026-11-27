-- Additive: the previous release never reads these tables.
CREATE TABLE "sops" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "groupId" TEXT,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "definition" JSONB NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "createdByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "sops_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "sops_spaceId_groupId_status_idx" ON "sops"("spaceId", "groupId", "status");

ALTER TABLE "sops" ADD CONSTRAINT "sops_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "sops" ADD CONSTRAINT "sops_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "chat_groups"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "sop_runs" (
    "id" TEXT NOT NULL,
    "sopId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,
    "threadId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'running',
    "currentStepId" TEXT,
    "definition" JSONB NOT NULL,
    "path" JSONB NOT NULL DEFAULT '[]',
    "context" JSONB NOT NULL DEFAULT '{}',
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "sop_runs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "sop_runs_threadId_status_idx" ON "sop_runs"("threadId", "status");
CREATE INDEX "sop_runs_spaceId_status_idx" ON "sop_runs"("spaceId", "status");

ALTER TABLE "sop_runs" ADD CONSTRAINT "sop_runs_sopId_fkey" FOREIGN KEY ("sopId") REFERENCES "sops"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "sop_runs" ADD CONSTRAINT "sop_runs_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "sop_runs" ADD CONSTRAINT "sop_runs_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "chat_groups"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "sop_runs" ADD CONSTRAINT "sop_runs_threadId_fkey" FOREIGN KEY ("threadId") REFERENCES "threads"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "sop_runs" ADD CONSTRAINT "sop_runs_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "sop_step_runs" (
    "id" TEXT NOT NULL,
    "sopRunId" TEXT NOT NULL,
    "stepId" TEXT NOT NULL,
    "branchId" TEXT,
    "botId" TEXT,
    "runId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "input" JSONB NOT NULL DEFAULT '{}',
    "output" JSONB NOT NULL DEFAULT '{}',
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "sop_step_runs_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "sop_step_runs_sopRunId_stepId_key" ON "sop_step_runs"("sopRunId", "stepId");
CREATE UNIQUE INDEX "sop_step_runs_runId_key" ON "sop_step_runs"("runId");
CREATE INDEX "sop_step_runs_botId_status_idx" ON "sop_step_runs"("botId", "status");

ALTER TABLE "sop_step_runs" ADD CONSTRAINT "sop_step_runs_sopRunId_fkey" FOREIGN KEY ("sopRunId") REFERENCES "sop_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "sop_step_runs" ADD CONSTRAINT "sop_step_runs_botId_fkey" FOREIGN KEY ("botId") REFERENCES "bots"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "sop_step_runs" ADD CONSTRAINT "sop_step_runs_runId_fkey" FOREIGN KEY ("runId") REFERENCES "runs"("id") ON DELETE SET NULL ON UPDATE CASCADE;
