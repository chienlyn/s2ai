# Hermes startup recovery

Approved 2026-10-21: keep the existing Windows SSH tunnel available and allow
the app to recover when that tunnel becomes ready after application startup.

## Boundaries

- Keep the existing user logon tunnel task and add a one-minute repeating
  trigger. Preserve its identity, action and ignore-new-instance policy.
- The maintenance script owns SSH retry; the task trigger recovers a stopped
  script. No machine-specific task name, SSH target or credential enters the app.
- Saved, valid Hermes connections use the existing bounded reconnect loop on
  startup: 30 attempts, 500 ms initial backoff, 15 s maximum backoff, existing
  dial/readiness deadlines and generation cancellation.
- Missing credentials remain setup-required. Authentication/peer rejection
  stops automatic retry. Reconnect never automatically resends user messages.
- Offline service is a visible failure, not an assurance of perpetual uptime.
  Preserve the published alpha.26 tag and assets. Implemented locally as
  alpha.27 (`ef0d348`); not tagged or published.

## Verification

- Reproduce the startup failure with an initially unavailable fixture, then
  require automatic Ready and no prompt submission after it becomes reachable.
- Verify startup authentication rejection does not redial, and run the existing
  missing-credential, manual-reconnect and unknown-send regressions.
- Exercise the release EXE through WebView2 IPC with delayed fixture startup.
- Verify the scheduled task restarts after an intentional stop, restores the
  loopback listener and accepts authenticated read-only Hermes RPC.
