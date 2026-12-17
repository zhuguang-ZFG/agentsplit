# Herdr agent-detection manifests

The `*.toml` files in this directory are copied unmodified from herdr
(https://github.com/herdrdev/herdr), path `distribution/agent-detection/`,
at commit `47171967debcccb0d1997e645df6247261b3cbaa` (2026-12-05).

Copyright the herdr authors. Licensed under the Apache License, Version 2.0
(see `LICENSE-APACHE` in this directory).

AgentSplit's manifest evaluator in `src/manifest.js` reimplements the subset of
herdr's rule semantics needed by these files (gates, priority, screen/title/
progress regions), with inspiration from herdr's own engine and from Hive's
reimplementation (https://github.com/JRH89/hive).
