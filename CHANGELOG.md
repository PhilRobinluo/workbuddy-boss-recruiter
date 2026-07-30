# Changelog

## Unreleased

- Changed `real-login` to launch or reuse the dedicated Chrome directly through its CDP port.
- Avoided treating a successful BOSS login redirect as a browser startup failure.
- Added launch-argument coverage for the fixed port and persistent profile.

## 0.1.0 - 2026-07-30

- Added a portable WorkBuddy Skill with a self-contained Node runtime.
- Added a dedicated persistent Chrome profile and fixed CDP port.
- Added cold-start main-frame readiness and reconnect handling.
- Added read-only real inbox parsing and workflow-priority output.
- Added explicit empty-state handling without demo fallback.
- Added local privacy verification, CI, GPL-3.0 notices and release packaging.
