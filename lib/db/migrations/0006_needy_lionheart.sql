CREATE TABLE IF NOT EXISTS "ChatRequestBudget" (
	"key" varchar(64) NOT NULL,
	"day" date NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "ChatRequestBudget_key_day_pk" PRIMARY KEY("key","day")
);
