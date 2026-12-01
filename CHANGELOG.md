# Changelog

All notable changes to the **Antigravity Model Quota Indicator** extension will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [1.2.2] - 2026-11-30

### Fixed
- **Antigravity IDE Standalone `language_server` Discovery**: Added cross-platform discovery via `~/.gemini/antigravity/daemon/*.json` (`hub_<port>.json`) for newer Antigravity IDE builds (v2.36+) that no longer expose `--csrf_token` in process command-line arguments, while preserving automatic fallback to CLI process scanning.
- **Faster & Subprocess-Free Connection Discovery**: Reads live daemon `httpPort` / `httpsPort` and prefers the matching protocol directly without spawning shell commands on Windows, Linux, or macOS.

---

## [1.2.1] - 2026-11-03

### Changed
- Refined changelog documentation and updated packaging metadata.

---

## [1.2.0] - 2026-11-03

### Added
- **Hybrid Process Discovery (`agy` & `language_server`)**: Added full support for the newer Antigravity IDE CLI backend (`agy` / `agy.exe --hub`) alongside legacy `language_server` processes on Windows, Linux, and macOS.
- **Automatic Local Quota Fallback (`GetUserStatus`)**: Automatically reconstructs **Gemini** and **Claude / GPT** quota buckets from the local Language Server cache (`cascadeModelConfigData.clientModelConfigs`) whenever the cloud-backed `RetrieveUserQuotaSummary` endpoint experiences high latency, `HTTP 503` service outages, or returns empty quota groups.
- **Stale-While-Error Protection**: Preserves the last known valid quota percentages in the status bar across transient polling failures (up to 3 consecutive attempts), displaying a subtle history indicator and detailed warning banner in the hover tooltip instead of immediately wiping out the status bar.
- **Fast Cold-Start Retries**: Added non-blocking startup retries (`3s`, `7s`, `15s`) with a `Quota: Connecting...` indicator while the Antigravity backend initializes on IDE launch.
- **HTTP & HTTPS Loopback Support**: Probes local RPC ports across both `http` and `https` (self-signed loopback) protocols and inspects child process listening ports.
- **In-Flight Request Deduplication & Unit Tests**: Prevented overlapping poll requests and added an automated `node:test` test suite (`test/quotaService.test.js`).

### Fixed
- **CLI Flag Parsing**: Updated `--csrf_token` and port extraction regexes to support both `=` assignment (`--csrf_token=<uuid>`, `--hub-port=<port>`, `--add-dir=<path>`) and space-separated arguments, plus fixed hexadecimal (`_3A`) path decoding for `--workspace_id`.
- **Decoupled Connection Probing & Reduced RPC Load**: Stopped using the upstream-dependent `RetrieveUserQuotaSummary` endpoint (with a rigid `3s` timeout) as a local port healthcheck. This eliminates triple redundant `RetrieveUserQuotaSummary` calls per 60-second poll cycle and prevents upstream cloud hiccups from invalidating the cached local port.
- **Timestamp & `wmic` Parsing Edge Cases**: Guarded countdown formatting against zero/epoch Protobuf timestamps (`0001-01-01T00:00:00Z`) and fixed potential index misalignment in the Windows `wmic` fallback when processes have empty command lines.

---

## [1.1.0] - 2026-09-16

### Added
- **Multi-Window Workspace Disambiguation**: Matches candidate `language_server` processes against the active VS Code workspace folder (`--workspace_id`) when multiple IDE windows are open.
- **Restrictive Quota Tracking**: Compares 5-hour rolling windows and weekly quota buckets within each model family and displays the most restrictive remaining percentage and countdown in the status bar.
- **Contextual Per-Group Status Icons**: Displays dynamic status icons (`$(shield)`, `$(pulse)`, `$(warning)`) per model group based on remaining quota thresholds.

### Changed
- **Cross-Platform Process Discovery**: Filtered process queries directly by name (`Get-CimInstance` / `wmic` on Windows and `ps -eo` on Linux/macOS) for faster and more reliable PID and CSRF token discovery.

---

## [1.0.2] - 2026-08-11

### Changed
- Updated extension marketplace metadata and documentation links.

---

## [1.0.1] - 2026-08-11

### Added
- Packaged cross-platform `.vsix` bundle and added installation and marketplace documentation.
- Improved status bar error feedback when Language Server connection fails.

---

## [1.0.0] - 2026-08-11

### Added
- Initial release of **Antigravity Model Quota Indicator** for Windows, Linux, and macOS.
- Real-time status bar indicator for **Gemini Models** and **Claude / GPT Models** remaining quota percentages and reset countdown timers.
- Zero-configuration auto-discovery of the local Antigravity `language_server` process, active Connect RPC port, and `x-codeium-csrf-token`.
- Rich Markdown hover tooltip with account email and tabular bucket breakdown.
- Interactive QuickPick menu (`antigravityQuota.showDetails`) and manual refresh command (`antigravityQuota.refresh`).
