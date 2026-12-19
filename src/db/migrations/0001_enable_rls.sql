ALTER TABLE "runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "test_cases" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "test_details" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "attachments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY "runs_tenant_isolation" ON "runs"
  FOR SELECT
  USING (
    COALESCE(current_setting('app.tenant_id', true), '') = ''
    OR (
      "tenant_id" = current_setting('app.tenant_id', true)
      AND (
        COALESCE(current_setting('app.project_id', true), '') = ''
        OR "project_id" = current_setting('app.project_id', true)
      )
    )
  );--> statement-breakpoint

CREATE POLICY "test_cases_tenant_isolation" ON "test_cases"
  FOR SELECT
  USING (
    COALESCE(current_setting('app.tenant_id', true), '') = ''
    OR EXISTS (
      SELECT 1 FROM "runs" r
      WHERE r."id" = "run_id"
        AND r."tenant_id" = current_setting('app.tenant_id', true)
        AND (
          COALESCE(current_setting('app.project_id', true), '') = ''
          OR r."project_id" = current_setting('app.project_id', true)
        )
    )
  );--> statement-breakpoint

CREATE POLICY "test_details_tenant_isolation" ON "test_details"
  FOR SELECT
  USING (
    COALESCE(current_setting('app.tenant_id', true), '') = ''
    OR EXISTS (
      SELECT 1 FROM "test_cases" tc
      JOIN "runs" r ON r."id" = tc."run_id"
      WHERE tc."id" = "test_id"
        AND r."tenant_id" = current_setting('app.tenant_id', true)
        AND (
          COALESCE(current_setting('app.project_id', true), '') = ''
          OR r."project_id" = current_setting('app.project_id', true)
        )
    )
  );--> statement-breakpoint

CREATE POLICY "attachments_tenant_isolation" ON "attachments"
  FOR SELECT
  USING (
    COALESCE(current_setting('app.tenant_id', true), '') = ''
    OR EXISTS (
      SELECT 1 FROM "runs" r
      WHERE r."id" = "run_id"
        AND r."tenant_id" = current_setting('app.tenant_id', true)
        AND (
          COALESCE(current_setting('app.project_id', true), '') = ''
          OR r."project_id" = current_setting('app.project_id', true)
        )
    )
  );
