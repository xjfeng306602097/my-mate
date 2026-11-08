# Execution runtime

Shared process-output storage and native sandbox admission for Control Plane and Runtime Worker. The package uses Node built-ins and adds no runtime dependencies.

`ProcessOutputCapture` keeps small output inline and streams larger output to private files. References carry the byte count and SHA-256. `readOutputPage` verifies the bytes before returning a bounded UTF-8 page; callers must first authorize the owning Session or artifact. Output has a disk limit as well as an inline limit. A limit or I/O failure remains an execution failure.

## Known Limitations and Deferred Work

Output references are storage locators, not authorization. The owning service supplies the trusted directory and authorizes access. Existing historical output references retain their original protocol. Native sandbox support and actual kernel availability are reported separately; Docker remains the production execution boundary. Windows and macOS do not gain a native sandbox merely by importing this package.

The production Linux image installs the statically linked `native/landlock-run.c` helper. Landlock ABI 3 or newer is mandatory (older ABIs cannot restrict truncate). Workspace writes and a private temporary directory are allowed; runtime files are read-only. Descendants inherit the policy. Missing support fails execution. See [security and execution boundaries](../../SECURITY.md#execution-and-service-boundaries).
