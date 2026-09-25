# Docker Acceptance Blocker - 2026-09-17

Update 2026-09-18: Docker Desktop was upgraded to 4.91.0 and the engine was temporarily recovered; real DOCX/XLSX container write/read checks passed and original images were preserved. A normal restart still reproduces a path-dependent Windows AF_UNIX error. The persistent-startup gate is therefore still open. See [current recovery evidence](docker-engine-recovery-20260918.md); the notes below describe the earlier investigation.

Container Skill/Worker acceptance is blocked by the local Docker Desktop environment. No Docker data, WSL data, ACLs, or Windows security settings were changed.

## Recheck during production closure

On 2026-09-17, the existing Docker Desktop was started once with normal local permissions via `docker desktop start --timeout 25`. The fresh backend log at `2026-09-17T12:56:17Z` reproduces the same startup failure while removing `sailor-ingest.sock`. A subsequent `docker version` still has no server section: `dockerDesktopLinuxEngine` does not exist. This is a current reproduction, rather than only the older 2026-09-16 log.

The earlier sandbox-only `docker desktop status` also encountered log-directory write denial; that observation is distinct from the normal-permission backend crash. No factory reset or filesystem repair was attempted in this recheck. The container lane remains blocked, while the separate non-container process-restart smoke passed (`output/runtime-worker-process-restart-20260917-final.log`).

## Evidence

- `C:\Users\shaw3\AppData\Local\Docker\log\host\com.docker.backend.exe.log` records the latest backend failure at `2026-09-16T16:49:39Z`: startup of the Ingest server calls `remove` on `C:\Users\shaw3\AppData\Local\Docker\run\sailor-ingest.sock` and receives Win32 error `1920`, “The file cannot be accessed by the system.” The backend then crashes at `16:50:10Z`.
- The active endpoint is a zero-byte `Archive, ReparsePoint` with no reported link target. `Get-Acl`, `fsutil reparsepoint query`, and alternate-data-stream inspection all return the same error 1920.
- The parent `run` directory is a normal directory. Its ACL grants the current user and `CodexSandboxUsers` Modify, with SYSTEM and Administrators FullControl. This does not indicate a parent-directory access problem.
- Two preserved directories, `run.stale-20260905` and `run.stale-20260905-2`, contain the same unreadable reparse-point endpoint. This points to a recurring stale/corrupt endpoint state rather than a live daemon socket.
- No `Docker Desktop`, `com.docker.backend`, `dockerd`, or proxy process was present; `com.docker.service` was stopped and the Docker engine named pipes were absent. A full command-line process inventory was denied by Windows, so a protected-process handle cannot be ruled out from user space, but the observed error is not a normal sharing violation.

## Recovery Attempt And Decision

With Docker fully stopped, the minimal reversible action was attempted: rename only the active `sailor-ingest.sock` to a timestamped preservation name. Windows returned the same error 1920. Nothing was deleted, reset, cleaned, or permission-modified.

Docker startup and socket repair attempts are stopped. Container E2E remains an environment-blocked acceptance lane until the host endpoint can be repaired through an operator-approved Docker or Windows recovery process.
