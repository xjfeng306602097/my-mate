import type { ExecutionAdapter } from "../execution-adapter.js";
import type { RuntimeDispatcher } from "../runtime-dispatcher.js";
import type { AgentDagExecutionBoundary } from "../config.js";
import type { NodeProvisioner } from "../node-provisioner.js";
import { RuntimeEngine } from "../runtime/runtime-engine.js";
import type { DoctorServiceOptions } from "../diagnostics/doctor-service.js";
import type { SecurityOptions } from "../request-security.js";
import { executeConversationTool } from "../conversation-tools.js";
import { checkArtifactWorkerAvailability, runArtifactWorker } from "../artifact-worker-runner.js";
import type { RuntimeMemoryMonitor } from "../runtime-memory-monitor.js";
import type { WorkflowLifecycleAuditReport } from "../workflow-lifecycle-audit.js";
import { getMemoryCandidate, rejectMemoryCandidate } from "../memory-store.js";
import { isPlainObject } from "../utils.js";
import { getSingleParam, sendMemoryStoreError } from "../app-helpers/request-helpers.js";
import { registerMemoryToolRoutes } from "./memory-tool-routes.js";
import { isMemoryKind, listMemoryPage, type MemoryListFilters, listMemories, createMemory, getMemory, updateMemory, deleteMemory, restoreMemory, listMemoryCandidates, createMemoryCandidate, approveMemoryCandidate } from "../memory-store.js";
import { getMemorySettings, updateMemorySettings, MemorySettingsError } from "../memory-settings-store.js";
import { getMemoryObservability } from "../memory-observability.js";
import { getMemoryReviewQueueStatus } from "../memory-review-queue.js";
import { evaluateConversationIntentRouter } from "../memory-intelligence-evaluation.js";
import { registerMemoryMaintenanceRoutes } from "./memory-maintenance-routes.js";
import { getMemoryOperationsStatus, rotateMemoryEncryptionKey, scanMemoryIntegrity, runMemoryRetention, listMemoryBackups, createEncryptedMemoryBackup, restoreEncryptedMemoryBackup, hardPurgeMemory } from "../memory-operations.js";
import { exportMemories, serializeMemoryExport, importMemories } from "../memory-transfer.js";
import { searchMemoryRetrieval } from "../memory-retrieval-index.js";
import { getMemoryKnowledgeProviderStatus, queryMemoryKnowledgeGraph, rebuildMemoryKnowledgeGraph } from "../memory-knowledge-provider.js";
import { listMemoryCollections, createMemoryCollection, updateMemoryCollection, listMemoryShares, listSharedMemoryViews, createMemoryShare, revokeMemoryShare, suggestSharedMemoryChange, listMemoryConflicts, resolveMemoryConflict } from "../memory-sharing-store.js";
import { acknowledgeExternalConflict, listMemoryExternalSources, listMemorySyncRuns, createMemoryExternalSource, ingestExternalMemoryBatch, syncExternalMemorySource } from "../memory-external-sync.js";
import { getSession } from "../session-store.js";
import { listSessionMemoryReviewFunnels, runBackgroundMemoryReview } from "../memory-background-review.js";
import { requestActor } from "../app-helpers/request-helpers.js";
import type { Express, Request, Response } from "express";

export interface MemoryApiRoutesDependencies {
  options: { executionAdapter?: ExecutionAdapter; dispatcher?: RuntimeDispatcher; agentDagExecutionBoundary?: AgentDagExecutionBoundary; provisioner?: NodeProvisioner | null; onRuntimeEngine?: (runtimeEngine: RuntimeEngine) => void; doctor?: Omit<DoctorServiceOptions, "runtimeStatus" | "executionAdapterKind">; security?: SecurityOptions; desktopBridgeToken?: string; productIntelligenceWatchdog?: boolean; conversation?: { fetchImpl?: typeof fetch; firstResponseTimeoutMs?: number; toolExecutor?: typeof executeConversationTool; }; artifactWorker?: { preflight?: typeof checkArtifactWorkerAvailability; run?: typeof runArtifactWorker; }; runtimeMemoryMonitor?: RuntimeMemoryMonitor; sessionWorkspaceProjectionTuning?: { activeCacheTtlMs?: number; quiescentCacheTtlMs?: number; streamBackstopIntervalMs?: number; streamPollIntervalMs?: number; streamBackstopJitterMs?: number; }; onSessionWorkspaceProjectionBuild?: (event: { sessionId: string; quiescent: boolean; }) => void; onWorkflowLifecycleAudit?: (report: WorkflowLifecycleAuditReport) => void; } | undefined;
}

export function registerMemoryApiRoutes(app: Express, dependencies: MemoryApiRoutesDependencies): void {
  const {
    options,
  } = dependencies;

  registerMemoryToolRoutes(app);

  app.get("/api/memories", (req: Request, res: Response) => {
    const status = getSingleParam(req.query.status) || undefined;
    const scopeKind = getSingleParam(req.query.scope_kind) || undefined;
    const kind = getSingleParam(req.query.kind) || undefined;
    const limit = Number(getSingleParam(req.query.limit) || 100);
    const offset = Number(getSingleParam(req.query.offset) || 0);
    if (
      (status && !["active", "superseded", "expired", "deleted", "all"].includes(status)) ||
      (scopeKind && !["user", "workspace", "project", "agent"].includes(scopeKind)) ||
      (kind && !isMemoryKind(kind)) ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 500 || !Number.isSafeInteger(offset) || offset < 0
    ) {
      return res.status(400).json({ code: "invalid_request", message: "Memory filters are invalid." });
    }
    return res.json(listMemoryPage({
        status: status as MemoryListFilters["status"],
        scopeKind: scopeKind as MemoryListFilters["scopeKind"],
        scopeId: getSingleParam(req.query.scope_id) || undefined,
        kind: kind as MemoryListFilters["kind"],
        query: getSingleParam(req.query.query) || undefined,
        limit,
      }, offset));
  });

  app.get("/api/memory-settings", (_req: Request, res: Response) => {
    return res.json(getMemorySettings());
  });

  app.put("/api/memory-settings", (req: Request, res: Response) => {
    try {
      return res.json(updateMemorySettings(isPlainObject(req.body) ? req.body : {}));
    } catch (error) {
      if (error instanceof MemorySettingsError) {
        return res.status(400).json({ code: error.code, message: error.message });
      }
      throw error;
    }
  });

  app.get("/api/memory-observability", (_req: Request, res: Response) => {
    return res.json({ ...getMemoryObservability(), review_queue: getMemoryReviewQueueStatus() });
  });

  app.get("/api/memory-intelligence/evaluation", (_req: Request, res: Response) => {
    return res.json(evaluateConversationIntentRouter());
  });

  registerMemoryMaintenanceRoutes(app);

  app.get("/api/memory-operations", (_req: Request, res: Response) => {
    try {
      return res.json(getMemoryOperationsStatus());
    } catch (error) {
      return res.status(503).json({
        code: "memory_operations_unavailable",
        message: error instanceof Error ? error.message : "Memory operations are unavailable.",
      });
    }
  });

  app.post("/api/memory-keys/rotate", (_req: Request, res: Response) => {
    try {
      return res.json(rotateMemoryEncryptionKey());
    } catch (error) {
      return res.status(503).json({
        code: "memory_key_rotation_failed",
        message: error instanceof Error ? error.message : "Memory key rotation failed.",
      });
    }
  });

  app.post("/api/memory-integrity/scan", (_req: Request, res: Response) => {
    return res.json(scanMemoryIntegrity());
  });

  app.post("/api/memory-retention/run", (_req: Request, res: Response) => {
    try {
      return res.json(runMemoryRetention());
    } catch (error) {
      return sendMemoryStoreError(res, error);
    }
  });

  app.get("/api/memory-backups", (_req: Request, res: Response) => {
    return res.json({ items: listMemoryBackups() });
  });

  app.post("/api/memory-backups", (req: Request, res: Response) => {
    try {
      return res.status(201).json(createEncryptedMemoryBackup({ passphrase: req.body?.passphrase }));
    } catch (error) {
      return sendMemoryStoreError(res, error);
    }
  });

  app.post("/api/memory-backups/:backupId/restore", (req: Request, res: Response) => {
    const backupId = getSingleParam(req.params.backupId);
    if (!backupId) return res.status(400).json({ code: "invalid_request", message: "backupId is required." });
    try {
      return res.json(restoreEncryptedMemoryBackup({
        backupId,
        passphrase: req.body?.passphrase,
        dryRun: req.body?.dry_run === true,
      }));
    } catch (error) {
      return sendMemoryStoreError(res, error);
    }
  });

  app.get("/api/memories/export", (req: Request, res: Response) => {
    const format = getSingleParam(req.query.format) === "jsonl" ? "jsonl" : "json";
    const requestedStatus = getSingleParam(req.query.status) || "all";
    if (!new Set(["active", "superseded", "expired", "deleted", "all"]).has(requestedStatus)) {
      return res.status(400).json({ code: "invalid_request", message: "Export status is invalid." });
    }
    const bundle = exportMemories(requestedStatus as Parameters<typeof exportMemories>[0]);
    res.setHeader("content-type", format === "jsonl" ? "application/x-ndjson; charset=utf-8" : "application/json; charset=utf-8");
    res.setHeader("content-disposition", `attachment; filename=memory-export.${format}`);
    return res.send(serializeMemoryExport(bundle, format));
  });

  app.post("/api/memories/import", (req: Request, res: Response) => {
    const body = isPlainObject(req.body) ? req.body : {};
    try {
      return res.json(importMemories(body.payload ?? body.memories ?? req.body, {
        dryRun: body.dry_run === true,
        strategy: typeof body.strategy === "string" ? body.strategy as "skip" | "merge" | "replace" : "skip",
      }));
    } catch (error) {
      return sendMemoryStoreError(res, error);
    }
  });

  app.post("/api/memory-retrieval/search", async (req: Request, res: Response) => {
    const query = typeof req.body?.query === "string" ? req.body.query : "";
    const limit = Number(req.body?.limit || 8);
    if (!query.trim() || !Number.isFinite(limit) || limit < 1 || limit > 20) {
      return res.status(400).json({
        code: "invalid_request",
        message: "query is required and limit must be between 1 and 20.",
      });
    }
    try {
      return res.json(await searchMemoryRetrieval({
        query,
        scopeKind: typeof req.body?.scope_kind === "string" ? req.body.scope_kind : undefined,
        scopeId: typeof req.body?.scope_id === "string" ? req.body.scope_id : undefined,
        kind: typeof req.body?.kind === "string" ? req.body.kind : undefined,
        limit,
      }));
    } catch (error) {
      return res.status(503).json({
        code: "memory_retrieval_unavailable",
        message: error instanceof Error ? error.message : "Memory retrieval is unavailable.",
      });
    }
  });


  app.get("/api/memory-knowledge/status", (_req: Request, res: Response) => {
    return res.json(getMemoryKnowledgeProviderStatus());
  });

  app.post("/api/memory-knowledge/query", (req: Request, res: Response) => {
    const entity = typeof req.body?.entity === "string" ? req.body.entity.trim() : "";
    const limit = Number(req.body?.limit || 25);
    if (!entity || !Number.isFinite(limit) || limit < 1 || limit > 100) {
      return res.status(400).json({
        code: "invalid_request",
        message: "entity is required and limit must be between 1 and 100.",
      });
    }
    return res.json(queryMemoryKnowledgeGraph({
      entity,
      asOf: typeof req.body?.as_of === "string" ? req.body.as_of : null,
      limit,
    }));
  });

  app.post("/api/memory-knowledge/rebuild", (_req: Request, res: Response) => {
    return res.json(rebuildMemoryKnowledgeGraph(listMemories({ status: "all", limit: 500 })));
  });

  app.post("/api/memories", (req: Request, res: Response) => {
    try {
      return res.status(201).json(createMemory(isPlainObject(req.body) ? req.body : {}));
    } catch (error) {
      return sendMemoryStoreError(res, error);
    }
  });

  app.get("/api/memories/:memoryId", (req: Request, res: Response) => {
    const memoryId = getSingleParam(req.params.memoryId);
    const memory = memoryId ? getMemory(memoryId) : null;
    return memory
      ? res.json(memory)
      : res.status(404).json({ code: "not_found", message: "Memory not found." });
  });

  app.patch("/api/memories/:memoryId", (req: Request, res: Response) => {
    const memoryId = getSingleParam(req.params.memoryId);
    if (!memoryId) return res.status(400).json({ code: "invalid_request", message: "memoryId is required." });
    try {
      const memory = updateMemory(memoryId, isPlainObject(req.body) ? req.body : {});
      return memory
        ? res.json(memory)
        : res.status(404).json({ code: "not_found", message: "Memory not found." });
    } catch (error) {
      return sendMemoryStoreError(res, error);
    }
  });

  app.delete("/api/memories/:memoryId", (req: Request, res: Response) => {
    const memoryId = getSingleParam(req.params.memoryId);
    try {
      const memory = memoryId ? deleteMemory(memoryId, requestActor(req), req.body?.expected_version) : null;
      return memory
        ? res.json(memory)
        : res.status(404).json({ code: "not_found", message: "Memory not found." });
    } catch (error) {
      return sendMemoryStoreError(res, error);
    }
  });

  app.post("/api/memories/:memoryId/restore", (req: Request, res: Response) => {
    const memoryId = getSingleParam(req.params.memoryId);
    try {
      const memory = memoryId ? restoreMemory(memoryId, requestActor(req), req.body?.expected_version) : null;
      return memory
        ? res.json(memory)
        : res.status(404).json({ code: "not_found", message: "Memory not found." });
    } catch (error) {
      return sendMemoryStoreError(res, error);
    }
  });

  app.post("/api/memories/:memoryId/purge", (req: Request, res: Response) => {
    const memoryId = getSingleParam(req.params.memoryId);
    if (!memoryId || req.body?.confirm_memory_id !== memoryId) {
      return res.status(400).json({
        code: "memory_purge_confirmation_required",
        message: "confirm_memory_id must exactly match the Memory id.",
      });
    }
    try {
      return res.json(hardPurgeMemory(memoryId));
    } catch (error) {
      return sendMemoryStoreError(res, error);
    }
  });

  app.get("/api/memory-collections", (_req: Request, res: Response) => {
    return res.json({ items: listMemoryCollections() });
  });

  app.post("/api/memory-collections", (req: Request, res: Response) => {
    try {
      return res.status(201).json(createMemoryCollection(isPlainObject(req.body) ? req.body : {}));
    } catch (error) {
      return sendMemoryStoreError(res, error);
    }
  });

  app.patch("/api/memory-collections/:collectionId", (req: Request, res: Response) => {
    const collectionId = getSingleParam(req.params.collectionId);
    if (!collectionId) return res.status(400).json({ code: "invalid_request", message: "collectionId is required." });
    try {
      const collection = updateMemoryCollection(collectionId, isPlainObject(req.body) ? req.body : {});
      return collection ? res.json(collection) : res.status(404).json({ code: "not_found", message: "Memory collection not found." });
    } catch (error) {
      return sendMemoryStoreError(res, error);
    }
  });

  app.get("/api/memory-shares", (_req: Request, res: Response) => {
    return res.json({ items: listMemoryShares(), views: listSharedMemoryViews() });
  });

  app.post("/api/memory-shares", (req: Request, res: Response) => {
    try {
      return res.status(201).json(createMemoryShare(isPlainObject(req.body) ? req.body : {}));
    } catch (error) {
      return sendMemoryStoreError(res, error);
    }
  });

  app.post("/api/memory-shares/:shareId/revoke", (req: Request, res: Response) => {
    const shareId = getSingleParam(req.params.shareId);
    try {
      const share = shareId ? revokeMemoryShare(shareId) : null;
      return share ? res.json(share) : res.status(404).json({ code: "not_found", message: "Memory share not found." });
    } catch (error) {
      return sendMemoryStoreError(res, error);
    }
  });

  app.post("/api/memory-shares/:shareId/suggest", (req: Request, res: Response) => {
    const shareId = getSingleParam(req.params.shareId);
    if (!shareId) return res.status(400).json({ code: "invalid_request", message: "shareId is required." });
    try {
      return res.status(201).json(suggestSharedMemoryChange(shareId, req.body?.proposed_content));
    } catch (error) {
      return sendMemoryStoreError(res, error);
    }
  });

  app.get("/api/memory-conflicts", (req: Request, res: Response) => {
    const status = getSingleParam(req.query.status) || "pending";
    const items = listMemoryConflicts().filter((item) => status === "all" || item.status === status);
    return res.json({ items });
  });

  app.post("/api/memory-conflicts/:conflictId/resolve", (req: Request, res: Response) => {
    const conflictId = getSingleParam(req.params.conflictId);
    if (!conflictId) return res.status(400).json({ code: "invalid_request", message: "conflictId is required." });
    try {
      const result = resolveMemoryConflict(conflictId, isPlainObject(req.body) ? req.body : {});
      if (!result) return res.status(404).json({ code: "not_found", message: "Memory conflict not found." });
      acknowledgeExternalConflict(result.conflict, result.memory);
      return res.json(result);
    } catch (error) {
      return sendMemoryStoreError(res, error);
    }
  });

  app.get("/api/memory-external-sources", (_req: Request, res: Response) => {
    return res.json({ items: listMemoryExternalSources(), runs: listMemorySyncRuns() });
  });

  app.post("/api/memory-external-sources", (req: Request, res: Response) => {
    try {
      return res.status(201).json(createMemoryExternalSource(isPlainObject(req.body) ? req.body : {}));
    } catch (error) {
      return sendMemoryStoreError(res, error);
    }
  });

  app.post("/api/memory-external-sources/:sourceId/ingest", (req: Request, res: Response) => {
    const sourceId = getSingleParam(req.params.sourceId);
    if (!sourceId) return res.status(400).json({ code: "invalid_request", message: "sourceId is required." });
    try {
      return res.json(ingestExternalMemoryBatch({ sourceId, items: req.body?.items, cursor: req.body?.cursor }));
    } catch (error) {
      return sendMemoryStoreError(res, error);
    }
  });

  app.post("/api/memory-external-sources/:sourceId/sync", async (req: Request, res: Response) => {
    const sourceId = getSingleParam(req.params.sourceId);
    if (!sourceId) return res.status(400).json({ code: "invalid_request", message: "sourceId is required." });
    try {
      return res.json(await syncExternalMemorySource(sourceId));
    } catch (error) {
      return sendMemoryStoreError(res, error);
    }
  });

  app.get("/api/memory-candidates", (req: Request, res: Response) => {
    const status = getSingleParam(req.query.status) || "pending";
    if (!["pending", "approved", "rejected", "all"].includes(status)) {
      return res.status(400).json({ code: "invalid_request", message: "Candidate status is invalid." });
    }
    return res.json({
      items: listMemoryCandidates(status as Parameters<typeof listMemoryCandidates>[0]),
    });
  });

  app.get("/api/memory-candidates/:candidateId", (req: Request, res: Response) => {
    const candidateId = getSingleParam(req.params.candidateId);
    const candidate = candidateId ? getMemoryCandidate(candidateId) : null;
    return candidate
      ? res.json(candidate)
      : res.status(404).json({ code: "not_found", message: "Memory candidate not found." });
  });

  app.get("/api/sessions/:sessionId/memory-reviews", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    const session = sessionId ? getSession(sessionId) : null;
    if (!session) return res.status(404).json({ code: "not_found", message: "Session not found." });
    return res.json({ items: listSessionMemoryReviewFunnels(session.session_id, session.workspace_id || "default") });
  });

  app.post("/api/sessions/:sessionId/memory-review", async (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    if (!sessionId || !getSession(sessionId)) {
      return res.status(404).json({ code: "not_found", message: "Session not found." });
    }
    return res.json(await runBackgroundMemoryReview(sessionId, {
      fetchImpl: options?.conversation?.fetchImpl,
    }));
  });

  app.post("/api/memory-candidates", (req: Request, res: Response) => {
    const body = isPlainObject(req.body) ? req.body : {};
    if (!isPlainObject(body.proposed_memory)) {
      return res.status(400).json({ code: "invalid_request", message: "proposed_memory is required." });
    }
    try {
      return res.status(201).json(createMemoryCandidate({
        proposed_memory: body.proposed_memory,
        rationale: body.rationale,
        risk: body.risk,
        autonomy_mode: body.autonomy_mode,
      }));
    } catch (error) {
      return sendMemoryStoreError(res, error);
    }
  });

  app.post("/api/memory-candidates/:candidateId/approve", (req: Request, res: Response) => {
    const candidateId = getSingleParam(req.params.candidateId);
    if (!candidateId || !getMemoryCandidate(candidateId)) {
      return res.status(404).json({ code: "not_found", message: "Memory candidate not found." });
    }
    try {
      return res.json(approveMemoryCandidate(candidateId, {
        note: isPlainObject(req.body) ? req.body.note : undefined,
      }));
    } catch (error) {
      return sendMemoryStoreError(res, error);
    }
  });

  app.post("/api/memory-candidates/:candidateId/reject", (req: Request, res: Response) => {
    const candidateId = getSingleParam(req.params.candidateId);
    if (!candidateId || !getMemoryCandidate(candidateId)) {
      return res.status(404).json({ code: "not_found", message: "Memory candidate not found." });
    }
    try {
      return res.json(rejectMemoryCandidate(candidateId, {
        note: isPlainObject(req.body) ? req.body.note : undefined,
      }));
    } catch (error) {
      return sendMemoryStoreError(res, error);
    }
  });
}
