ALTER TABLE "action_auto_review_preferences" ADD COLUMN "spokenApprovals" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "user_action_auto_review_preferences" ADD COLUMN "spokenApprovals" BOOLEAN NOT NULL DEFAULT false;
