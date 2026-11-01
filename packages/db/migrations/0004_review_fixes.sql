ALTER TABLE "allocation_exceptions" DROP CONSTRAINT "exceptions_kind_ck";--> statement-breakpoint
ALTER TABLE "expenses" ADD COLUMN "shift_id" uuid;--> statement-breakpoint
ALTER TABLE "bill_payments" ADD COLUMN "shift_id" uuid;--> statement-breakpoint
ALTER TABLE "allocation_exceptions" ADD CONSTRAINT "exceptions_kind_ck" CHECK ("allocation_exceptions"."kind" in ('oversale', 'fragmentation', 'amendment_conflict', 'paid_unallocated', 'intake_failed'));