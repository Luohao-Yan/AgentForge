ALTER TABLE "chat_groups" ADD COLUMN "participationMode" TEXT NOT NULL DEFAULT 'everyone';
ALTER TABLE "chat_groups" ADD COLUMN "coordinatorBotId" TEXT;
ALTER TABLE "chat_groups" ADD COLUMN "routingPolicy" JSONB;
ALTER TABLE "messages" ADD COLUMN "routing" JSONB;
