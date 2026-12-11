# OCIF v0.7.0 JSON schemas (test fixtures)

Copied from the Open Canvas Working Group spec repository,
https://github.com/ocwg/spec, directory `spec/v0.7.0/` at commit
`8a980dcce14fd2458ceab792a0ba30b803910a45`.

Open Canvas Interchange Format (OCIF) v0.7.0 © 2025-2026 by Open Canvas Working
Group is licensed under CC BY-SA 4.0
(https://creativecommons.org/licenses/by-sa/4.0/). These files keep that license;
they are used only by the test suite and are not part of the published package.

Three upstream files were patched:

- `extensions/path.json`: `"required": ["type",,"path"]` is not valid JSON
  (extra comma) → `["type", "path"]`.
- `extensions/canvas-viewport.json`: `properties.position.type` held the
  `@ocif/canvas-viewport` type constant instead of `"array"`; the constant was
  moved to `properties.type`.
- `extensions/inherit.json`: still describes the older parent-child relation
  (`child`, `inherit`, `cascadeDelete`, with `child` required), which
  contradicts the v0.7.0 spec text (`inheritFrom`, `include`, `exclude`, all
  optional). Rewritten to match the spec text.
