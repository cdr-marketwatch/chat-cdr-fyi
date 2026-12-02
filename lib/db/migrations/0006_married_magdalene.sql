CREATE TABLE IF NOT EXISTS "AuthAttempt" (
	"key" varchar(64) PRIMARY KEY NOT NULL,
	"windowId" uuid NOT NULL,
	"count" integer NOT NULL,
	"resetAt" timestamp NOT NULL
);
