import type { Express, Request, Response } from "express";
import type { ExecutionAdapter } from "../execution-adapter.js";

/**
 * Internal operational endpoints.
 *
 * Authentication is intentionally composed by app.ts before this registrar is
 * called, alongside the other `/api/internal/*` routes.  Keeping the handler
 * here leaves the security boundary in one place while removing operational
 * concerns from the application composition root.
 */
export function registerInternalOpsRoutes(app: Express, executionAdapter: ExecutionAdapter): void {
  app.post("/api/internal/ops/execution/dispatch-sweep", (_req: Request, res: Response) => {
    void executionAdapter
      .runMaintenance("dispatch_sweep")
      .then((result) => {
        if (!result.supported) {
          return res.status(409).json({
            code: "maintenance_unsupported",
            message: result.message || "Execution maintenance is not supported.",
            adapter_kind: result.adapter_kind,
          });
        }

        return res.status(202).json(result);
      })
      .catch((error) => {
        return res.status(500).json({
          code: "maintenance_failed",
          message: error instanceof Error ? error.message : "Execution maintenance failed.",
          adapter_kind: executionAdapter.kind,
        });
      });
  });
}
