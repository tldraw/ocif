# tldraw-ocif

[OCIF (Open Canvas Interchange Format)](https://github.com/ocwg/spec) plugin for [tldraw](https://tldraw.dev) — import and export canvases using the OCWG specification.

> **Status**: Implements OCIF v0.7.0 · Requires tldraw v5.3+

## Install

```bash
npm install tldraw-ocif tldraw
```

`tldraw` (v5.3 or later) is a **peer dependency** — make sure it's installed in your project. The `@tldraw/tlschema` and `@tldraw/utils` packages are also peer dependencies, but they ship with `tldraw`, so package managers resolve them automatically.

## Quick start

### Export a tldraw canvas to OCIF

```ts
import { serializeTldrawToOcif } from 'tldraw-ocif'

// `editor` is a tldraw Editor instance
const ocifJson = await serializeTldrawToOcif(editor)

// Download as file
const blob = new Blob([ocifJson], { type: 'application/vnd.ocif+json' })
const url = URL.createObjectURL(blob)
const a = document.createElement('a')
a.href = url
a.download = 'canvas.ocif.json'
a.click()
```

### Import an OCIF file into tldraw

```ts
import { parseAndLoadOcifFile } from 'tldraw-ocif'

const ocifContent = await file.text()
await parseAndLoadOcifFile(editor, ocifContent)

// Optionally pass an i18n lookup and a toast handler for error reporting:
await parseAndLoadOcifFile(editor, ocifContent, msg, addToast)
```

### Parse an OCIF file without loading (headless)

```ts
import { parseOcifFile } from 'tldraw-ocif'
import { createTLSchema } from 'tldraw'

const schema = createTLSchema()
const result = parseOcifFile({ json: ocifContent, schema })

if (result.ok) {
  const store = result.value
  const records = store.allRecords()
  // work with records...
}
```

## API

| Export | Description |
| --- | --- |
| `serializeTldrawToOcif(editor)` | Export the current page to an OCIF v0.7.0 JSON string |
| `serializeTldrawToOcifBlob(editor)` | Export to a `Blob` with the correct MIME type |
| `serializeTldrawRecordsToOcif(records, opts?)` | Export tldraw records headlessly (no `Editor` needed) |
| `parseOcifFile({ json, schema })` | Parse OCIF JSON → `Result<TLStore, OcifFileParseError>` |
| `parseAndLoadOcifFile(editor, json, msg?, addToast?)` | Parse and load OCIF directly into a tldraw editor |
| `OCIF_FILE_MIMETYPE` | `'application/vnd.ocif+json'` |
| `OCIF_FILE_EXTENSION` | `'.ocif.json'` |

### Types

```ts
OcifFile
OcifNode
OcifResource
OcifRepresentation
OcifSchema
OcifExtension
OcifFileParseError
```

## Supported OCIF features

### Shapes (OCIF v0.7.0)

- `@ocif/rect` — rectangles (and geo variants like diamond, star, triangle, etc.)
- `@ocif/oval` — ellipses / circles
- `@ocif/path` — SVG paths / freehand drawing. tldraw draws polylines, so curves and arcs are sampled into points; an unedited drawing exports its original path, curves included.
- `@ocif/arrow` — arrows with markers (`none` / `arrowhead`; tldraw's other arrowhead styles are kept alongside)
- Missing properties take the spec defaults (stroke width 1, stroke `#FFFFFF`, no fill). tldraw has one color per shape, so a shape with only a `fillColor` takes its color from the fill.

### Text

- Text is a resource, as the spec defines it: a node showing a `text/plain` resource imports as a text shape, or as the label of its rect, oval, or arrow.
- tldraw text, geo labels, arrow labels, and sticky notes export the same way: a `text/plain` resource plus `@ocif/textstyle`.
- `@ocif/textstyle` sets font size, family, color, alignment, and bold/italic (applied to the whole text). A root node's text style is the default for the whole canvas.
- Text exports one line per paragraph, heading, or list item (`- ` / `1. ` markers), with line breaks kept.

### Structural extensions

- `@ocif/edge` — an edge points from `start` to `end`; a tldraw arrow whose only arrowhead is at its start exports with `start` and `end` swapped. `directed: false` imports as an arrow without arrowheads. `rel` and the other edge properties survive a round trip, as do edge ends tldraw can't bind (nodes it doesn't render, such as ports).
- `@ocif/group` — grouping nodes together, including nested groups; `cascadeDelete` is kept. A group is membership only, so a group node's `rotation` doesn't move its members (it's kept for export). Rotating a group in tldraw rotates its members, and their exported positions and rotations include it.
- `@ocif/hyperedge` — drawn as arrows (every `in` endpoint to every `out` endpoint, and a chain through undirected ones; a missing `direction` means `undir`). The hyperedge itself is exported unchanged, without the drawn arrows. Deleting all of its arrows deletes it.
- `@ocif/inherit` — properties a node leaves undefined are taken from its source node (honouring `include` / `exclude`).
- Node `parent` property (including an inherited one): positions are local to the parent. Frames and other rendered parents become tldraw parents. Nodes that render nothing, such as transform-only nodes and the root node, transform their children and are kept for export.
- `rootNode` — the root node is not rendered (per the spec) and is kept on export.

### Layout

- Node `rotation` property — degrees per the spec, converted to/from tldraw's radians
- Node `scale` property — scales the node's local coordinate system, so it renders at `size × scale` and its children are scaled too (tldraw doesn't scale a parent's children, so this is applied on import and undone on export). Non-uniform scales are supported for sizes; text and stroke widths use the x component.
- Parents tldraw doesn't render apply their full transform (position, rotation, scale) to their children.
- `@ocif/global-positions` — recomputed on export through all parent transforms, since nodes may have moved

### Resources

- Image, video, and bookmark assets with representations. The first representation tldraw can show is used: the spec makes the first the default and later ones fallbacks, so a PDF followed by a PNG shows the PNG. Inline `content` (base64, or text such as SVG) becomes a `data:` URL. Locations tldraw can't load (relative paths, `file:` URLs) are kept as data, not shown. Fallback representations and resource extension data survive a round trip.

### Interoperability

OCIF requires apps to keep content they don't support. These all survive an import/export round trip unchanged:

- unknown node extensions, and other node properties (`comment`, `deleteWithParent`, `rotationAxis`, a z coordinate, …)
- nodes tldraw does not render, such as transform-only nodes, port targets, the root node, and relations between them
- resources tldraw cannot show (audio, nested canvases, …)
- canvas-level extensions (e.g. `@ocif/canvas-viewport`)
- `schemas` entries for custom extensions that are still used

IDs are kept: tldraw's `shape:` / `asset:` prefixes are not written to OCIF files, and IDs that already had such a prefix (files from older versions of this plugin) come back unchanged. References to deleted nodes are removed on export, so deleted members leave their group and edges to deleted nodes are dropped.

Built-in `@ocif/*` extensions get no `schemas` entry (the spec maps them automatically). A file's own name for a built-in schema (for example `@example/ellipse` mapped to the `oval.json` URI) is read as that built-in, and written back under the built-in name.

Only OCIF v0.7 files are accepted (`ocif` must name v0.7 or a v0.7.x release). Within a v0.7 file, older type names such as `@ocif/node/rect` are read as their current names (`@ocif/rect`).

### Not yet implemented

These are kept unchanged on export, but tldraw doesn't act on them:

- `@ocif/ports` anchor points (arrow bindings use center anchors)
- `@ocif/page`, `@ocif/anchored-node`, `@ocif/theme-define` / `@ocif/theme-use`
- `@ocif/canvas-viewport` (not applied to the camera)
- `rotationAxis` (3D rotation), and the skew that results from a non-uniform scale combined with a rotation

### tldraw-specific extensions

- `@tldraw/node/note` — sticky notes (also written as a filled `@ocif/rect` with a text resource, so other apps show them)
- `@tldraw/node/text` — text auto-sizing
- `@tldraw/node/embed` — embedded content (YouTube, etc.)
- `@tldraw/node/bookmark` — bookmarks with metadata
- `@tldraw/node/highlight` — highlighter strokes
- `@tldraw/node/line` — line shapes (points and spline style; also written as an `@ocif/path`)

## Development

```bash
npm install
npm run build    # Build with tsup
npm test         # Run tests with vitest
npm run dev      # Watch mode
```

## License

MIT
