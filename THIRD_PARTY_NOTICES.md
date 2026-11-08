# Third-party components

The root [MIT License](LICENSE) covers original My Mate code. Dependencies and bundled runtimes retain their own copyright notices, licenses, and terms. This repository does not relicense those components under MIT.

Package manifests and lockfiles identify JavaScript dependencies. Their distributed license files remain with the packages in built images. The Runtime Worker image also contains Node.js, Python, iptables, and their operating-system dependencies. Generate the version-specific component inventory with `node scripts/generate-runtime-worker-sbom.mjs`; preserve the inventory and the image content ID with release evidence.

## Selected component licenses

These entries describe upstream components, not additional MIT grants from
My Mate. Exact versions are pinned in package lockfiles. This table is not a
complete inventory of transitive or operating-system components.

| Component | Upstream license or terms |
| --- | --- |
| Electron | MIT, with separate notices for embedded Chromium/Node components |
| electron-updater, ws, Express, Ajv, ajv-formats | MIT |
| qrcode-generator | MIT |
| jsQR | Apache-2.0 |
| marked, Mermaid, cron-parser, fflate, Undici | MIT |
| @highlightjs/cdn-assets | BSD-3-Clause |
| DOMPurify | MPL-2.0 OR Apache-2.0 |
| linkedom | ISC |
| pdfjs-dist | Apache-2.0 |
| @anthropic-ai/sdk, @modelcontextprotocol/sdk | MIT |
| @openai/codex | Apache-2.0 |
| @anthropic-ai/claude-agent-sdk | Its own Anthropic license and legal agreements; not MIT |

The installed Claude Agent SDK 0.1.77 manifest declares `SEE LICENSE IN README.md`;
its `LICENSE.md` reserves Anthropic's rights and points to the applicable
[Anthropic legal agreements](https://code.claude.com/docs/en/legal-and-compliance).
Redistribution and operation of that component must follow those terms,
including its authentication and end-user usage conditions. The My Mate MIT
license does not replace them. Provider account and API-service terms also
remain separate from source-code licenses.

## Distribution

Source archives include original source and dependency declarations, not
installed third-party packages. Preserve applicable upstream licenses,
copyright notices and NOTICE files when distributing packages, Desktop runtimes
or container images. Keep required notices with the exact shipped component
versions; the generated SBOM complements those files and does not replace them.

The root `LICENSE` and this file are included by the Desktop runtime preparation
script and the Runtime Worker Dockerfile. Other component notices must remain
with their upstream packages.

Local upstream research checkouts are excluded from maintained source and source archives. If a third-party snapshot is deliberately redistributed later, preserve its upstream license and notice files. Installer redistribution remains outside the current acceptance scope.
