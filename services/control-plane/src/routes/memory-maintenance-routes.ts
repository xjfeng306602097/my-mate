import type { Express } from "express";
import { getLastMemoryMaintenance, runMemoryMaintenance, runMemoryMaintenanceSweep } from "../memory-lifecycle.js";
import { getMemoryRetrievalIndexStatus, rebuildMemoryRetrievalIndex } from "../memory-retrieval-index.js";

export function registerMemoryMaintenanceRoutes(app: Express): void {
  app.get("/api/memory-maintenance", (_req, res) => res.json({ last_run: getLastMemoryMaintenance() }));
  app.post("/api/memory-maintenance", async (_req, res) => {
    try { return res.json(await runMemoryMaintenance()); }
    catch (error) {
      return res.status(503).json({ code: "memory_maintenance_failed", message: error instanceof Error ? error.message : "Memory maintenance failed." });
    }
  });
  app.post("/api/memory-maintenance/sweep", async (_req, res) => {
    try {
      const result = await runMemoryMaintenanceSweep({ dueOnly: false });
      return res.status(result.failed_workspaces.length ? 207 : 200).json(result);
    } catch (error) {
      return res.status(503).json({ code: "memory_maintenance_failed", message: error instanceof Error ? error.message : "Memory maintenance failed." });
    }
  });
  app.get("/api/memory-retrieval/status", async (_req, res) => {
    try { return res.json(await getMemoryRetrievalIndexStatus()); }
    catch (error) {
      return res.status(503).json({ code: "memory_retrieval_unavailable", message: error instanceof Error ? error.message : "Memory retrieval is unavailable." });
    }
  });
  app.post("/api/memory-retrieval/rebuild", async (_req, res) => {
    try {
      const records = rebuildMemoryRetrievalIndex();
      return res.json({ records, status: await getMemoryRetrievalIndexStatus() });
    } catch (error) {
      return res.status(503).json({ code: "memory_retrieval_rebuild_failed", message: error instanceof Error ? error.message : "Memory retrieval rebuild failed." });
    }
  });
}
