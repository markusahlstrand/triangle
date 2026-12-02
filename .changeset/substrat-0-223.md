---
"triangle": patch
---

Substrat 0.197 → 0.223 (kernel, adapters, vertical-host; contracts 0.220, vertical-auth 0.40,
boundary-lint 0.10, model-emit 0.14). No app code changes.

- A scope now hands its intents and events to the delivery broker while the tenant is in
  shadow or live mode. 0.197 had no handoff.
- `PERMISSIONS.md` is emitted and checked in beside `model.json` and `openapi.json`. The
  platform build refuses a release whose committed surface differs from what its source
  emits (D-76). The permission surface is unchanged: 2 keys, 2 roles.
- `openapi.json` picks up the platform's newer schemas.
- `better-sqlite3` ^13.2.0, the version adapter-sqlite needs, so the test suite's LIKE/GLOB
  limit patches the one copy that is installed.
- The assistant test's model stub implements `transcribe`, which `ModelHost` now requires.
