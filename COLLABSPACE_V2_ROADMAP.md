# COLLABSPACE v2 status and next steps

COLLABSPACE combines the SyncSpace whiteboard with authenticated workspaces, a focused collaborative sheet, a versioned file vault, and a workspace dashboard. The current repository is a tested local prototype. Its implemented access controls and file encryption are not a security certification or a production-readiness claim.

## Current implementation

| Area | Implemented behavior | Current boundary |
|---|---|---|
| Authentication | Password hashes use scrypt. Sessions use opaque HttpOnly cookies. The first account can bootstrap the system; later registrations require workspace invitations. | No MFA, SSO, email verification, password reset, central identity provider, or persistent distributed session store. |
| Workspace access | Invite tokens are hashed at rest, expire, are single-use, and can be revoked. Owner, Editor, and Viewer roles are enforced in the API and both WebSocket paths. | Invitation links are bearer secrets until redeemed. Do not post them publicly. |
| Whiteboard | Existing PixiJS drawing tools, Yjs collaboration, PNG export, direct one-page rasterized PDF download, and browser Print / Save as PDF. Server derives edit identity from the authenticated session. SQLite stores board state and edit history. | Local input is responsive; remote delivery still depends on the network and server. No promise of zero latency or zero loss. Board state is not encrypted at rest. |
| Sheets | Shared Yjs cell map, IndexedDB persistence, fixed 50-by-20 grid (A1:T50), copy/paste, undo/redo, five range formulas, CSV export/import, one-tab XLSX export, and downloadable A3 landscape PDF. Latest authenticated editor markers appear across the grid; selected-cell attribution includes editor and time. Batched audit records retain cell references without values. | CSV import is limited to 1 MB and the fixed grid. XLSX is export-only. No multiple tabs, formatting, comments, or full revision history. Sheet state is not encrypted at rest. |
| Files Vault | AES-256-GCM encrypts each file version with a random data key. The master key wraps version keys. Ciphertext hashes and GCM tags are checked before downloads. Successful downloads are logged. | Server can decrypt files. This is encryption at rest, not end-to-end encryption. Names and metadata remain in SQLite. Viewers can download but cannot upload, delete, or restore. Limit: 10 MB per upload; files remain in their original format. No folders, preview, per-file access controls, sharing links, or confidentiality labels. |
| Dashboard | Workspace selector, member roles, invite controls, activity feed, online presence, audit-based activity counts, and PDF export of up to 200 recent audit events. | Audit coverage is not a tamper-proof compliance log. Filters are not implemented. |
| Local-first sync | Yjs applies local edits before remote acknowledgement. IndexedDB retains local replicas. Backend has SQLite persistence and recovery diagnostics. | Browser storage is unencrypted and is not a backup. No multi-node replication or high-availability setup is included. |

## Verification in this source package

The backend suite currently contains 24 tests. It covers legacy board and Yjs behavior, presence and recovery, secure account and workspace paths, invite-only membership, role checks, client-ID spoof resistance, WebSocket attribution and revocation, sheet-cell attribution, file-download audit entries, encrypted file versioning, and ciphertext tamper detection. Frontend unit tests cover CSV parsing, XLSX package structure, and generated Sheet PDF bytes; Vite builds the production frontend. It does not yet have an end-to-end browser suite for every Sheets, Files, and dashboard interaction.

For setup and same-network testing steps, see the root [README](README.md).

## Recommended next work before a real deployment

1. **Security review:** threat-model cookies and invitations, add stronger abuse and login rate controls, review CSRF/XSS and upload handling, run dependency and static analysis, and arrange an independent penetration test.
2. **Identity and administration:** integrate an established identity provider, add MFA and account recovery, bind invitations to intended users when required, and define organization-level policy and offboarding flows.
3. **Key management:** replace the development-key file and environment-only production key with a managed KMS, test key rotation and recovery, and document key custody. Preserve the distinction between server-side encryption and E2EE.
4. **Storage and recovery:** add encrypted backups, restore drills, retention policies, durable private object storage, upload scanning, and monitoring for storage/integrity failures.
5. **Operational scaling:** add a deployment architecture for TLS termination, secrets, observability, database migrations, multi-instance WebSocket fan-out, and tested availability targets.
6. **Product verification:** add browser-level concurrent user tests for Sheets formulas, offline reconciliation, permission changes during active sessions, board history, and file restore. Add accessibility and performance tests on realistic devices and networks.

## Phase B and C feature backlog

Phase B still includes multiple sheet tabs and basic formatting, folders and in-app file previews, per-file permissions, share links, confidentiality labels, and broader browser-level tests. Uploaded files still download in their original format; arbitrary file-to-PDF conversion is not available.

Phase C still includes two-factor sign-in, a sign-out-other-devices view, at-rest encryption for board and Sheets data, audit filters, automatic backups, and a tested restore guide. Only uploaded file bytes receive server-side at-rest encryption today. Board and Sheets content is stored without at-rest encryption, and no end-to-end encryption is provided.

## Product principle

Keep edits local-first for a responsive interface, show local-save and server-sync states separately, and make acknowledgement and recovery visible. Measure user-perceived behavior under real conditions. Do not present a “zero latency” or “zero errors” guarantee.
