# Security Policy

Vis-ML is designed for local, single-user ML experimentation—not as a public multi-tenant service.

- **Network boundary**: `vis serve` binds to loopback (`127.0.0.1`) by default and enforces a strict `Host` / `Origin` allowlist (`localhost`, `127.0.0.1`, `::1`) on all HTTP and WebSocket requests (no local bearer token). Never expose `vis serve` directly to untrusted networks; use an SSH tunnel or an authenticated reverse proxy for remote viewing.
- **Filesystem & payload guards**: Media (`/projects/{p}/media`) and resource downloads enforce root confinement, symlink rejection (`O_NOFOLLOW`), extension allowlists, and `X-Content-Type-Options: nosniff`. HTTP JSON request bodies are capped at 2 MB.
- **Secrets hygiene**: Never commit API keys, credentials, real experiment databases, or private rollout transcripts. Git hooks provide a basic pre-commit deny-list, not a complete secret scanner.
- **External coding agents**: Agents invoke `vis` via CLI or `--offline`; command/filesystem sandboxing is owned by the external agent CLI, not by Vis-ML.
- **Reporting vulnerabilities**: Please report security issues privately to the repository maintainers rather than posting secrets or private data in public issues. Vis-ML is built on a fork of Trackio; issues specific to this fork should be reported here rather than upstream.
