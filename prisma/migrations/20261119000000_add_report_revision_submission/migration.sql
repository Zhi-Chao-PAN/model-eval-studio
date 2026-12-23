CREATE TABLE "ReportRevisionSubmission" (
    "id" TEXT NOT NULL,
    "payloadHash" TEXT NOT NULL,
    "reportId" TEXT NOT NULL,
    CONSTRAINT "ReportRevisionSubmission_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ReportRevisionSubmission_reportId_key" UNIQUE ("reportId"),
    CONSTRAINT "ReportRevisionSubmission_reportId_fkey"
        FOREIGN KEY ("reportId") REFERENCES "ModelReport"("id")
        ON DELETE CASCADE ON UPDATE CASCADE
);
