import { PageRecordType, b64Vecs } from '@tldraw/tlschema'
import { getIndices, sortByIndex } from '@tldraw/utils'
import {
	AssetRecordType,
	Editor,
	FileHelpers,
	Result,
	TLRecord,
	TLSchema,
	TLStore,
	createTLStore,
	toRichText,
	transact,
} from 'tldraw'

// ---------------------------------------------------------------------------
// Rich-text helpers
// ---------------------------------------------------------------------------

/**
 * Extract plain text from a tldraw rich text (TipTap / ProseMirror JSON) object.
 * Each text block (paragraph, heading, list item, …) becomes a line, hard
 * breaks become newlines, and list items get a `- ` / `1. ` marker.
 *
 * We keep our own lightweight implementation so that we don't depend on
 * internal tldraw utilities that may not be exported from the public API.
 */
function renderPlaintextFromRichText(richText: any): string {
	if (!richText) return ''
	const lines: string[] = []

	const inline = (node: any): string => {
		if (!node) return ''
		if (typeof node.text === 'string') return node.text
		if (node.type === 'hardBreak') return '\n'
		return Array.isArray(node.content) ? node.content.map(inline).join('') : ''
	}

	const block = (node: any, prefix = '') => {
		if (!node) return
		const children: any[] = Array.isArray(node.content) ? node.content : []
		const isTextBlock =
			typeof node.text === 'string' ||
			node.type === 'hardBreak' ||
			(children.length > 0 && children.every((c) => typeof c.text === 'string' || c.type === 'hardBreak')) ||
			(children.length === 0 && node.type !== 'doc' && !/List$/.test(node.type ?? ''))
		if (isTextBlock) {
			lines.push(prefix + inline(node))
			return
		}
		if (node.type === 'bulletList' || node.type === 'orderedList' || node.type === 'taskList') {
			const start = typeof node.attrs?.start === 'number' ? node.attrs.start : 1
			children.forEach((item, i) =>
				block(item, node.type === 'orderedList' ? `${start + i}. ` : '- ')
			)
			return
		}
		// Containers (doc, list items, blockquotes): the prefix marks only the
		// first line of a list item.
		children.forEach((child, i) => block(child, i === 0 ? prefix : prefix ? ' '.repeat(prefix.length) : ''))
	}

	block(richText)
	return lines.join('\n')
}

/** Rich text for plain text, with `@ocif/textstyle`'s bold/italic applied to all of it. */
function styledRichText(text: string, style: Record<string, any> = {}): any {
	const richText: any = toRichText(text)
	const marks = [
		...(style.bold === true ? [{ type: 'bold' }] : []),
		...(style.italic === true ? [{ type: 'italic' }] : []),
	]
	if (marks.length === 0) return richText
	const walk = (node: any) => {
		if (typeof node?.text === 'string') node.marks = [...(node.marks ?? []), ...marks]
		if (Array.isArray(node?.content)) node.content.forEach(walk)
	}
	walk(richText)
	return richText
}

/** Whether any text node in the rich text carries the given mark (e.g. 'bold', 'italic'). */
function richTextHasMark(richText: any, markType: string): boolean {
	if (!richText) return false

	function walk(node: any): boolean {
		if (!node) return false
		if (Array.isArray(node.marks) && node.marks.some((m: any) => m?.type === markType)) {
			return true
		}
		if (Array.isArray(node.content)) return node.content.some(walk)
		return false
	}

	return walk(richText)
}

// ---------------------------------------------------------------------------
// Angle helpers — OCIF stores rotation in degrees, tldraw in radians
// ---------------------------------------------------------------------------

function radiansToDegrees(radians: number): number {
	return (radians * 180) / Math.PI
}

function degreesToRadians(degrees: number): number {
	return (degrees * Math.PI) / 180
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** @public */
export const OCIF_FILE_MIMETYPE = 'application/vnd.ocif+json' as const

/** @public */
export const OCIF_FILE_EXTENSION = '.ocif.json' as const

const OCIF_VERSION_URI = 'https://canvasprotocol.org/ocif/v0.7.0'

// ---------------------------------------------------------------------------
// OCIF types
// ---------------------------------------------------------------------------

/** An entry in a `data` extension array. @public */
export interface OcifExtension {
	type: string
	[key: string]: any
}

/** @public */
export interface OcifRepresentation {
	location?: string
	mimeType?: string
	content?: string
	data?: OcifExtension[]
	[key: string]: any
}

/** @public */
export interface OcifNode {
	id: string
	position?: [number, number] | [number, number, number]
	size?: [number, number] | [number, number, number]
	resource?: string
	resourceFit?: string
	rotation?: number
	rotationAxis?: [number, number, number]
	scale?: number | number[]
	parent?: string
	deleteWithParent?: boolean
	comment?: string
	data?: OcifExtension[]
	[key: string]: any
}

/** @public */
export interface OcifResource {
	id: string
	representations?: OcifRepresentation[]
	/** Extension data (v0.6+), or a legacy inline payload string. */
	data?: OcifExtension[] | string
	/** Legacy (pre-representations) MIME type. */
	mimeType?: string
	[key: string]: any
}

/** @public */
export interface OcifSchema {
	uri: string
	name?: string
	location?: string
	schema?: any
}

/** @public */
export interface OcifFile {
	ocif: string
	rootNode?: string
	data?: OcifExtension[]
	nodes?: OcifNode[]
	resources?: OcifResource[]
	schemas?: OcifSchema[]
}

/** @public */
export type OcifFileParseError =
	| { type: 'notAnOcifFile'; cause: unknown }
	| { type: 'ocifVersionNotSupported'; version: string }
	| { type: 'invalidOcifStructure'; cause: unknown }

/**
 * OCIF content that has no tldraw representation. It is kept in the page
 * record's `meta.ocif` on import and written back out unchanged on export, so
 * that features tldraw does not support survive a round trip (as the OCIF spec
 * requires).
 */
interface OcifPassthrough {
	/** Nodes that are not rendered: transform-only nodes, the root node, hyperedges, … */
	nodes: OcifNode[]
	/** Resources that did not become tldraw assets (text, audio, nested canvases, …). */
	resources: OcifResource[]
	/** IDs of resources referenced by some node's `resource` in the source file. */
	nodeResourceIds: string[]
	/** For passthrough nodes drawn as derived arrows: how many arrows were drawn. */
	derivedArrows: Record<string, number>
	/** Non-built-in schema entries from the source file. */
	schemas: OcifSchema[]
	rootNode?: string
	/** Canvas-level extensions. */
	data?: OcifExtension[]
}

/** Node properties this converter models directly; any other property is
 * preserved in `shape.meta.ocifNodeExtras` and re-emitted unchanged. */
const MODELED_NODE_KEYS = new Set([
	'id',
	'position',
	'size',
	'rotation',
	'scale',
	'parent',
	'resource',
	'data',
])

/** Extensions describing relations between nodes rather than their look. */
const STRUCTURAL_TYPES = new Set(['@ocif/group', '@ocif/edge', '@ocif/hyperedge'])

/** Built-in extensions that never render anything on their own. A node whose
 * only extensions are these (and that has no resource) is not drawn. */
const NON_VISUAL_OCIF_TYPES = new Set([
	'@ocif/textstyle',
	'@ocif/ports',
	'@ocif/inherit',
	'@ocif/global-positions',
	'@ocif/anchored-node',
	'@ocif/theme-define',
	'@ocif/theme-use',
	'@ocif/page',
	'@ocif/data',
	'@tldraw/node/text',
])

const VISUAL_OCIF_TYPES = new Set(['@ocif/rect', '@ocif/oval', '@ocif/path', '@ocif/arrow'])

const TLDRAW_ARROWHEADS = new Set([
	'arrow',
	'triangle',
	'square',
	'dot',
	'pipe',
	'diamond',
	'inverted',
	'bar',
	'none',
])

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

/** Deep-copy through JSON, dropping `undefined` values (tldraw meta must be JSON). */
function jsonClone<T>(value: T): T {
	return JSON.parse(JSON.stringify(value))
}

function isObject(value: unknown): value is Record<string, any> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function num(value: unknown, fallback: number): number {
	return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/** Map pre-v0.7 extension names (`@ocif/node/rect`, `@ocif/rel/edge`) to v0.7 names. */
function normalizeExtensionType(type: string): string {
	const match = /^@ocif\/(?:node|rel)\/(.+)$/.exec(type)
	return match ? `@ocif/${match[1]}` : type
}

/**
 * Schema names a file maps to a built-in schema URI (`@example/ellipse` →
 * `.../extensions/oval.json`), by the built-in name (`@ocif/oval`) they stand for.
 */
function builtinSchemaAliases(schemas: unknown): Map<string, string> {
	const aliases = new Map<string, string>()
	for (const schema of Array.isArray(schemas) ? schemas : []) {
		if (!isObject(schema) || typeof schema.name !== 'string' || typeof schema.uri !== 'string') continue
		const match = /^https:\/\/spec\.canvasprotocol\.org\/v0\.7(?:\.\d+)?\/extensions\/([a-z0-9-]+)\.json$/.exec(
			schema.uri
		)
		if (match && !schema.name.startsWith('@ocif/')) aliases.set(schema.name, `@ocif/${match[1]}`)
	}
	return aliases
}

function normalizeNode(node: OcifNode, aliases: Map<string, string> = new Map()): OcifNode {
	if (!Array.isArray(node.data)) return node.data === undefined ? node : { ...node, data: [] }
	return {
		...node,
		data: node.data
			.filter((d) => isObject(d) && typeof d.type === 'string')
			.map((d) => {
				const type = aliases.get(d.type) ?? normalizeExtensionType(d.type)
				return type === d.type ? d : { ...d, type }
			}),
	}
}

function findData(node: OcifNode, type: string): OcifExtension | undefined {
	return node.data?.find((d) => d.type === type)
}

function omitKeys(obj: Record<string, any>, keys: string[]): Record<string, any> {
	const out: Record<string, any> = {}
	for (const [k, v] of Object.entries(obj)) if (!keys.includes(k)) out[k] = v
	return out
}

/** Text content of a resource whose default (first usable) representation is plain text. */
function getTextResourceContent(resource: OcifResource): string | null {
	const rep = resource.representations?.find((r) => r && (r.content != null || r.location))
	if (!rep || typeof rep.content !== 'string') return null
	const mimeType = (rep.mimeType ?? '').toLowerCase()
	if (mimeType.startsWith('text/plain') || mimeType.startsWith('text/markdown')) return rep.content
	return null
}

/**
 * Resolve `@ocif/inherit`: properties the node leaves undefined are looked up
 * on the source node (recursively, cycle-safe), honouring include/exclude.
 * Extension entries are inherited per `type` the node does not define itself.
 */
function resolveInheritance(
	node: OcifNode,
	nodeById: Map<string, OcifNode>,
	rootId: string | undefined,
	seen: Set<string> = new Set()
): OcifNode {
	const inherit = findData(node, '@ocif/inherit')
	if (!inherit) return node
	seen.add(node.id)
	const sourceId =
		typeof inherit.inheritFrom === 'string' && inherit.inheritFrom ? inherit.inheritFrom : rootId
	if (!sourceId || seen.has(sourceId)) return node
	const rawSource = nodeById.get(sourceId)
	if (!rawSource) return node
	const source = resolveInheritance(rawSource, nodeById, rootId, seen)

	const include = Array.isArray(inherit.include) ? new Set<string>(inherit.include) : null
	const exclude = Array.isArray(inherit.exclude) ? new Set<string>(inherit.exclude) : null
	const inherits = (key: string) => (include ? include.has(key) : !exclude?.has(key))

	const out: OcifNode = { ...node }
	for (const [key, value] of Object.entries(source)) {
		if (key === 'id' || key === 'data') continue
		if (inherits(key) && out[key] === undefined) out[key] = value
	}
	if (inherits('data')) {
		const own = node.data ?? []
		const ownTypes = new Set(own.map((d) => d.type))
		const inherited = (source.data ?? []).filter(
			(d) => !ownTypes.has(d.type) && !STRUCTURAL_TYPES.has(d.type) && d.type !== '@ocif/inherit'
		)
		out.data = [...own, ...inherited]
	}
	return out
}

// ---------------------------------------------------------------------------
// 2D transforms (spec: Layout Properties — M = T * R * S)
// ---------------------------------------------------------------------------

/** A node's local coordinate system in its parent's: translate, rotate (radians), scale. */
interface Transform2D {
	x: number
	y: number
	rotation: number
	sx: number
	sy: number
}

const IDENTITY: Transform2D = { x: 0, y: 0, rotation: 0, sx: 1, sy: 1 }

function isIdentity(t: Transform2D): boolean {
	return t.x === 0 && t.y === 0 && t.rotation === 0 && t.sx === 1 && t.sy === 1
}

/** Map a point from a coordinate system into its parent's. */
function applyTransform(t: Transform2D, px: number, py: number): [number, number] {
	const ux = px * t.sx
	const uy = py * t.sy
	const c = Math.cos(t.rotation)
	const s = Math.sin(t.rotation)
	return [t.x + ux * c - uy * s, t.y + ux * s + uy * c]
}

/** Inverse of {@link applyTransform}. */
function invertTransform(t: Transform2D, gx: number, gy: number): [number, number] {
	const dx = gx - t.x
	const dy = gy - t.y
	const c = Math.cos(-t.rotation)
	const s = Math.sin(-t.rotation)
	return [(dx * c - dy * s) / t.sx, (dx * s + dy * c) / t.sy]
}

/** `outer ∘ inner`. Exact unless a non-uniform scale meets a rotation (a skew). */
function composeTransform(outer: Transform2D, inner: Transform2D): Transform2D {
	const [x, y] = applyTransform(outer, inner.x, inner.y)
	return {
		x,
		y,
		rotation: outer.rotation + inner.rotation,
		sx: outer.sx * inner.sx,
		sy: outer.sy * inner.sy,
	}
}

/** A node's `scale` as [sx, sy] (a number is uniform; 3D scales drop z). */
function nodeScale(scale: unknown): [number, number] {
	const valid = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v > 0
	if (valid(scale)) return [scale as number, scale as number]
	if (Array.isArray(scale) && valid(scale[0])) return [scale[0], valid(scale[1]) ? scale[1] : scale[0]]
	return [1, 1]
}

function nodeTransform(node: OcifNode): Transform2D {
	const [sx, sy] = nodeScale(node.scale)
	return {
		x: num(node.position?.[0], 0),
		y: num(node.position?.[1], 0),
		rotation: degreesToRadians(num(node.rotation, 0)),
		sx,
		sy,
	}
}

/**
 * Scale a tldraw shape in place. Shapes differ: geo/image/frame/… store their
 * rendered `w`/`h` (and `scale` only thickens strokes and text), while text,
 * notes and freehand strokes are multiplied by `scale` as a whole.
 */
function scaleShape(shape: any, sx: number, sy: number) {
	if (sx === 1 && sy === 1) return
	const p = shape.props
	const scaleProp = () => {
		if (typeof p.scale === 'number') p.scale *= sx
	}
	switch (shape.type) {
		case 'text':
		case 'note':
			scaleProp()
			break
		case 'draw':
		case 'highlight':
			scaleProp()
			if (sy !== sx && typeof p.scaleY === 'number') p.scaleY *= sy / sx
			break
		case 'arrow':
			p.start = { x: p.start.x * sx, y: p.start.y * sy }
			p.end = { x: p.end.x * sx, y: p.end.y * sy }
			scaleProp()
			break
		case 'line':
			for (const point of Object.values(p.points ?? {}) as any[]) {
				point.x *= sx
				point.y *= sy
			}
			scaleProp()
			break
		default:
			if (typeof p.w === 'number') p.w *= sx
			if (typeof p.h === 'number') p.h *= sy
			if (typeof p.growY === 'number') p.growY *= sy
			scaleProp()
	}
}

// ---------------------------------------------------------------------------
// Serialize (tldraw → OCIF)
// ---------------------------------------------------------------------------

/** @public */
export async function serializeTldrawToOcif(editor: Editor): Promise<string> {
	return serializeTldrawRecordsToOcif(editor.store.allRecords(), {
		pageId: editor.getCurrentPageId(),
		resolveAssetSrc: (asset) =>
			inlineAssetSrc(asset, () => editor.resolveAssetUrl(asset.id, { shouldResolveToOriginal: true })),
	})
}

/**
 * The asset's data as a `data:` URL, for a portable file, or its current
 * `src` when it can't be fetched. Never embeds an error page or the host page.
 *
 * @internal
 */
export async function inlineAssetSrc(
	asset: any,
	resolveUrl: () => Promise<string | null | undefined>,
	fetchImpl: typeof fetch = fetch
): Promise<string | undefined> {
	let src: string | undefined = asset.props.src
	if (!src || src.startsWith('data:')) return src
	try {
		if (!src.startsWith('http')) src = (await resolveUrl()) || ''
		// Without a URL, fetch('') would load the current page.
		if (!src) return asset.props.src
		const res = await fetchImpl(src)
		// Don't embed an error page as the image.
		if (!res.ok) return asset.props.src
		const blob = await res.blob()
		const kind = asset.type === 'video' ? 'video/' : 'image/'
		if (blob.type && !blob.type.startsWith(kind)) return asset.props.src
		// Convert to base64 data URL for portability (same as TLDR export)
		return await FileHelpers.blobToDataUrl(blob)
	} catch {
		// If conversion fails, keep the original src
		return asset.props.src
	}
}

interface OrderedShape {
	shape: any
	pageX: number
	pageY: number
	pageRotation: number
	/** Nearest non-group ancestor shape — the OCIF `parent`. */
	anchorId: string | null
	/** Position relative to the anchor (or the page). */
	localX: number
	localY: number
	/** Rotation relative to the anchor (or the page), in radians. */
	localRotation: number
}

/**
 * Serialize a set of tldraw records to an OCIF JSON string without needing an
 * `Editor` instance. Only shapes on `opts.pageId` (or the document's first
 * page) are exported, in z-order.
 *
 * @public
 */
export async function serializeTldrawRecordsToOcif(
	records: TLRecord[],
	opts: {
		pageId?: string
		resolveAssetSrc?: (asset: any) => Promise<string | undefined>
	} = {}
): Promise<string> {
	const shapesById = new Map<string, any>()
	const assetsById = new Map<string, any>()
	for (const record of records) {
		if (record.typeName === 'shape') shapesById.set(record.id, record)
		if (record.typeName === 'asset') assetsById.set(record.id, record)
	}

	// Determine the page to export: explicit, else the document's first page.
	const pages = (records.filter((r) => r.typeName === 'page') as any[]).sort(sortByIndex)
	const pageId: string = opts.pageId ?? pages[0]?.id ?? 'page:page'
	const pageRecord = pages.find((p) => p.id === pageId)
	const passthrough: Partial<OcifPassthrough> = isObject(pageRecord?.meta?.ocif)
		? pageRecord.meta.ocif
		: {}
	const passthroughNodes: OcifNode[] = Array.isArray(passthrough.nodes) ? passthrough.nodes : []
	const passthroughResources: OcifResource[] = Array.isArray(passthrough.resources)
		? passthrough.resources
		: []

	// Group shapes by parent so we can walk the current page's subtree in
	// z-order (siblings sorted by fractional index, parents before children).
	const childrenByParent = new Map<string, any[]>()
	for (const shape of shapesById.values()) {
		const parentId = shape.parentId ?? pageId
		if (!childrenByParent.has(parentId)) childrenByParent.set(parentId, [])
		childrenByParent.get(parentId)!.push(shape)
	}

	const ordered: OrderedShape[] = []
	const visit = (
		parentId: string,
		originX: number,
		originY: number,
		rotation: number,
		anchorId: string | null,
		accX: number,
		accY: number,
		accRotation: number
	) => {
		const children = childrenByParent.get(parentId)
		if (!children) return
		for (const shape of children.slice().sort(sortByIndex)) {
			// tldraw children are in their parent's (rotated) coordinate system.
			const [pageX, pageY] = applyTransform(
				{ x: originX, y: originY, rotation, sx: 1, sy: 1 },
				shape.x,
				shape.y
			)
			const entry: OrderedShape = {
				shape,
				pageX,
				pageY,
				pageRotation: rotation + (shape.rotation || 0),
				anchorId,
				localX: 0,
				localY: 0,
				localRotation: accRotation + (shape.rotation || 0),
			}
			// Groups between the shape and its anchor translate and rotate it.
			;[entry.localX, entry.localY] = applyTransform(
				{ x: accX, y: accY, rotation: accRotation, sx: 1, sy: 1 },
				shape.x,
				shape.y
			)
			ordered.push(entry)
			// Groups are not OCIF parents (group membership is a separate
			// relation), so their children keep the group's anchor.
			if (shape.type === 'group') {
				visit(
					shape.id,
					entry.pageX,
					entry.pageY,
					entry.pageRotation,
					anchorId,
					entry.localX,
					entry.localY,
					entry.localRotation
				)
			} else {
				visit(shape.id, entry.pageX, entry.pageY, entry.pageRotation, shape.id, 0, 0, 0)
			}
		}
	}
	visit(pageId, 0, 0, 0, null, 0, 0, 0)

	// --- IDs ---------------------------------------------------------------
	// Exported IDs are the record IDs without tldraw's `shape:`/`asset:`
	// prefix, so OCIF IDs survive an import/export round trip unchanged. An
	// imported ID that already had the prefix (files from older versions of
	// this plugin) is kept as is, so references to it in preserved data match.
	const usedIds = new Set<string>([
		...passthroughNodes.map((n) => n.id),
		...passthroughResources.map((r) => r.id),
	])
	const idMap = new Map<string, string>()
	const uniqueId = (candidate: string) => {
		let id = candidate
		for (let i = 1; usedIds.has(id); i++) id = `${candidate}-${i}`
		usedIds.add(id)
		return id
	}
	const assignId = (record: any, prefix: string) => {
		const tlId: string = record.id
		const imported = record.meta?.ocifId
		const stripped = tlId.startsWith(prefix) ? tlId.slice(prefix.length) : tlId
		const candidate =
			typeof imported === 'string' ? imported : stripped || tlId
		idMap.set(tlId, uniqueId(candidate))
	}
	const exportedShapes = ordered.filter(({ shape }) => !shape.meta?.ocifDerivedFrom)
	for (const { shape } of exportedShapes) assignId(shape, 'shape:')
	for (const asset of assetsById.values()) assignId(asset, 'asset:')
	const ocifId = (tlId: string) => idMap.get(tlId) ?? tlId

	// Collect arrow bindings per arrow shape, keeping which terminal each
	// binding attaches to so the edge direction survives the round trip.
	const arrowTerminals = new Map<string, { start?: string; end?: string }>()
	for (const record of records) {
		if (record.typeName === 'binding' && (record as any).type === 'arrow') {
			const binding = record as any
			if (!shapesById.has(binding.toId)) continue
			const entry = arrowTerminals.get(binding.fromId) ?? {}
			if (binding.props?.terminal === 'start') {
				entry.start = binding.toId
			} else {
				entry.end = binding.toId
			}
			arrowTerminals.set(binding.fromId, entry)
		}
	}

	// Text labels are exported as standard text/plain resources.
	const newResources: OcifResource[] = []
	const passthroughResourceById = new Map(passthroughResources.map((r) => [r.id, r]))
	const textResourceFor = (shape: any, nodeId: string, text: string): string => {
		const originalId = shape.meta?.ocifTextResource
		const original = originalId ? passthroughResourceById.get(originalId) : undefined
		if (original && getTextResourceContent(original) === text) return originalId
		const id = uniqueId(`${nodeId}-text`)
		newResources.push({ id, representations: [{ mimeType: 'text/plain', content: text }] })
		return id
	}

	const passthroughNodeIds = new Set(passthroughNodes.map((n) => n.id))
	const entryByOcifId = new Map(exportedShapes.map((e) => [ocifId(e.shape.id), e]))
	const nodes: OcifNode[] = []

	for (const entry of exportedShapes) {
		const { shape } = entry
		const meta = isObject(shape.meta) ? shape.meta : {}
		const id = ocifId(shape.id)
		let node: OcifNode

		// The OCIF parent's coordinate system relative to the shape's tldraw
		// anchor, recorded on import: scales tldraw doesn't apply to children,
		// and parents it doesn't render. Ignored once the shape is reparented.
		const recorded = isObject(meta.ocifParentTransform) ? meta.ocifParentTransform : null
		const stillApplies =
			!!recorded && (recorded.anchor ?? null) === entry.anchorId && isObject(recorded.t)
		let parentTransform: Transform2D = stillApplies ? (recorded!.t as Transform2D) : IDENTITY
		const hiddenParent: string | undefined =
			stillApplies && typeof recorded!.parent === 'string' && passthroughNodeIds.has(recorded!.parent)
				? recorded!.parent
				: undefined
		// Groups and edge arrows are drawn in page coordinates, outside their
		// OCIF parent: write them back in the parent's coordinates. A parent
		// tldraw draws may have moved since import, so use where it is now.
		let frameParent: string | undefined
		const frame = isObject(meta.ocifParentFrame) ? meta.ocifParentFrame : null
		if (!stillApplies && !entry.anchorId && frame && typeof frame.parent === 'string' && isObject(frame.t)) {
			const t = frame.t as Transform2D
			const live = frame.rendered ? entryByOcifId.get(frame.parent) : undefined
			if (frame.rendered && !live) {
				// The parent was deleted: the reference would dangle.
			} else {
				frameParent = frame.parent
				parentTransform = live
					? { x: live.pageX, y: live.pageY, rotation: live.pageRotation, sx: t.sx, sy: t.sy }
					: t
			}
		}

		if (shape.type === 'group') {
			const members = (childrenByParent.get(shape.id) ?? [])
				.filter((s) => !s.meta?.ocifDerivedFrom)
				.map((s) => ocifId(s.id))
			if (Array.isArray(meta.ocifGroupExtraMembers)) members.push(...meta.ocifGroupExtraMembers)
			if (members.length === 0) continue
			const groupExtras = isObject(meta.ocifGroup) ? meta.ocifGroup : {}
			node = {
				id,
				position: [entry.localX, entry.localY],
				data: [
					{
						type: '@ocif/group',
						...groupExtras,
						members,
						// A native tldraw group deletes its children with it.
						cascadeDelete: groupExtras.cascadeDelete ?? true,
					},
				],
			}
		} else {
			// Own scale: the part of the shape's size its OCIF parents don't explain.
			const [origSx, origSy] = nodeScale(meta.ocifScale)
			const ownSx =
				typeof shape.props.scale === 'number' ? shape.props.scale / parentTransform.sx : origSx
			const sameAsImported = Math.abs(ownSx - origSx) < 1e-9
			const ownSy = sameAsImported ? origSy : ownSx
			// Convert an unscaled copy: OCIF sizes are in the node's local units.
			const local = jsonClone(shape)
			scaleShape(local, 1 / (ownSx * parentTransform.sx), 1 / (ownSy * parentTransform.sy))
			const converted = convertTldrawShapeToOcifNode(local, assetsById, ocifId)
			if (!converted) continue
			node = converted.node
			node.id = id
			delete node.scale
			// A size too small for tldraw was drawn at the minimum: unless it
			// was resized, write the original back.
			if (Array.isArray(meta.ocifSize) && node.size) {
				const drawn = meta.ocifSize.map((v: unknown, i: number) =>
					i < 2 ? Math.max(MIN_SIZE, num(v, 100)) : v
				)
				if (node.size.every((v, i) => Math.abs(v - drawn[i]) < 1e-6)) node.size = meta.ocifSize
			}
			if (ownSx !== 1 || ownSy !== 1) {
				node.scale =
					sameAsImported && meta.ocifScale !== undefined
						? meta.ocifScale
						: ownSx === ownSy
							? ownSx
							: [ownSx, ownSy]
			}
			if (
				shape.type === 'draw' &&
				typeof meta.ocifPath === 'string' &&
				meta.ocifPathKey === segmentsKey(shape.props.segments)
			) {
				const pathExt = node.data!.find((d) => d.type === '@ocif/path')
				if (pathExt) pathExt.path = meta.ocifPath
			}
			if (converted.text !== undefined) node.resource = textResourceFor(shape, id, converted.text)
			if (meta.ocifUnknownPrimary) {
				// This shape was only ever a placeholder — restore the original
				// data instead of exporting the placeholder rect.
				node.data = []
			}

			// One edge extension per arrow, with start/end pointing at the nodes
			// bound at the arrow's start/end terminals — or, for ends tldraw
			// couldn't bind (nodes it doesn't render), the original targets.
			const terminals = arrowTerminals.get(shape.id) ?? {}
			const unbound = isObject(meta.ocifEdgeUnbound) ? meta.ocifEdgeUnbound : {}
			const atStart = terminals.start ? ocifId(terminals.start) : unbound.start
			const atEnd = terminals.end ? ocifId(terminals.end) : unbound.end
			// An edge points at its `end`: an arrow whose only head is at its
			// start terminal points from its end terminal to its start one.
			const reversed = shape.type === 'arrow' && isReversedArrow(shape.props)
			const edgeStart = reversed ? atEnd : atStart
			const edgeEnd = reversed ? atStart : atEnd
			if (shape.type === 'arrow' && (edgeStart || edgeEnd)) {
				const edge: OcifExtension = { type: '@ocif/edge' }
				if (edgeStart) edge.start = edgeStart
				if (edgeEnd) edge.end = edgeEnd
				if (isObject(meta.ocifEdge)) {
					Object.assign(edge, omitKeys(meta.ocifEdge, ['type', 'start', 'end']))
				} else if (shape.props.arrowheadStart === 'none' && shape.props.arrowheadEnd === 'none') {
					// A native arrow without arrowheads is an undirected edge.
					edge.directed = false
				}
				node.data!.push(edge)
			}
		}

		const [localX, localY] = invertTransform(parentTransform, entry.localX, entry.localY)
		node.position = [localX, localY]
		node.rotation = radiansToDegrees(entry.localRotation - parentTransform.rotation)
		if (typeof meta.ocifGroupRotation === 'number') node.rotation += meta.ocifGroupRotation

		// Re-emit extensions we don't understand, unchanged (OCIF requires
		// unknown extensions to survive the round trip). Cached global
		// positions are recomputed, since the node may have moved.
		if (Array.isArray(meta.ocifExtensions)) {
			for (const ext of meta.ocifExtensions) {
				if (ext?.type === '@ocif/global-positions') {
					const [sx, sy] = nodeScale(node.scale)
					const [w, h] = node.size ?? [100, 100]
					node.data!.push({
						...ext,
						globalPosition: [entry.pageX, entry.pageY],
						globalSize: [w * sx * parentTransform.sx, h * sy * parentTransform.sy],
						globalRotation: radiansToDegrees(entry.pageRotation) % 360,
					})
				} else {
					node.data!.push(ext)
				}
			}
		}

		if (entry.anchorId) node.parent = ocifId(entry.anchorId)
		if (hiddenParent) node.parent = hiddenParent
		// Groups and edges tldraw doesn't nest keep the parent they had.
		if (frameParent) node.parent = frameParent
		if (typeof meta.ocifZ === 'number') {
			node.position = [node.position![0], node.position![1], meta.ocifZ]
		}

		if (!node.resource && typeof meta.ocifResourceRef === 'string') {
			node.resource = meta.ocifResourceRef
		}
		if (isObject(meta.ocifNodeExtras)) {
			for (const [key, value] of Object.entries(meta.ocifNodeExtras)) {
				if (node[key] === undefined) node[key] = value
			}
		}
		if (!node.data!.length) delete node.data

		nodes.push(node)
	}

	// Passthrough nodes (not rendered by tldraw). A node that was drawn as
	// derived arrows is dropped once the user has deleted all of them.
	const survivingDerived = new Map<string, number>()
	for (const { shape } of ordered) {
		const from = shape.meta?.ocifDerivedFrom
		if (typeof from === 'string') survivingDerived.set(from, (survivingDerived.get(from) ?? 0) + 1)
	}
	const derivedCounts = isObject(passthrough.derivedArrows) ? passthrough.derivedArrows : {}
	const keptPassthrough = passthroughNodes.filter(
		(n) => !(derivedCounts[n.id] > 0) || survivingDerived.has(n.id)
	)
	const allNodes = [...keptPassthrough.map((n) => jsonClone(n)), ...nodes]

	// Drop references to nodes that no longer exist (deleting a member
	// removes it from its group, edges to deleted nodes go away, …).
	const nodeIds = new Set(allNodes.map((n) => n.id))
	const outputNodes: OcifNode[] = []
	for (const node of allNodes) {
		if (node.parent && !nodeIds.has(node.parent)) delete node.parent
		if (Array.isArray(node.data)) {
			const hadData = node.data.length > 0
			node.data = node.data.flatMap((d): OcifExtension[] => {
				switch (d.type) {
					case '@ocif/edge':
						return nodeIds.has(d.start) && nodeIds.has(d.end) ? [d] : []
					case '@ocif/hyperedge':
						return [
							{
								...d,
								endpoints: (Array.isArray(d.endpoints) ? d.endpoints : []).filter(
									(ep: any) => ep && nodeIds.has(ep.id)
								),
							},
						]
					case '@ocif/group': {
						const members = (Array.isArray(d.members) ? d.members : []).filter((m: string) =>
							nodeIds.has(m)
						)
						return members.length > 0 ? [{ ...d, members }] : []
					}
					case '@ocif/ports':
						return [
							{ ...d, ports: (Array.isArray(d.ports) ? d.ports : []).filter((p: string) => nodeIds.has(p)) },
						]
					default:
						return [d]
				}
			})
			// A purely relational node whose relations all went away is gone too.
			if (hadData && node.data.length === 0 && !node.resource) continue
			if (node.data.length === 0) delete node.data
		}
		outputNodes.push(node)
	}

	// --- Resources -----------------------------------------------------------
	const referencedResourceIds = new Set<string>()
	for (const node of outputNodes) {
		if (node.resource) referencedResourceIds.add(node.resource)
		for (const d of node.data ?? []) {
			if (d.type === '@tldraw/node/bookmark' && d.assetId) referencedResourceIds.add(d.assetId)
		}
	}

	const resources: OcifResource[] = []
	const emittedResourceIds = new Set<string>()
	for (const asset of assetsById.values()) {
		const id = ocifId(asset.id)
		if (!referencedResourceIds.has(id)) continue
		const resource = await convertTldrawAssetToOcifResource(asset, id, opts.resolveAssetSrc)
		if (resource) {
			resources.push(resource)
			emittedResourceIds.add(id)
		}
	}
	for (const resource of newResources) {
		resources.push(resource)
		emittedResourceIds.add(resource.id)
	}
	const nodeResourceIds = new Set(
		Array.isArray(passthrough.nodeResourceIds) ? passthrough.nodeResourceIds : []
	)
	for (const resource of passthroughResources) {
		if (emittedResourceIds.has(resource.id)) continue
		// Keep it if a node still uses it, or if no node ever did (it may be
		// referenced from an extension we don't understand).
		if (referencedResourceIds.has(resource.id) || !nodeResourceIds.has(resource.id)) {
			resources.push(jsonClone(resource))
			emittedResourceIds.add(resource.id)
		}
	}

	// --- Canvas -------------------------------------------------------------
	const canvasData = Array.isArray(passthrough.data) ? jsonClone(passthrough.data) : undefined

	// Built-in `@ocif/*` extensions need no schema entry; custom extensions
	// get one (ours, or the source file's for extensions we passed through).
	const usedTypes = new Set<string>()
	const addTypes = (data: unknown) => {
		if (Array.isArray(data)) for (const d of data) if (d?.type) usedTypes.add(d.type)
	}
	for (const node of outputNodes) addTypes(node.data)
	for (const resource of resources) {
		addTypes(resource.data)
		for (const rep of resource.representations ?? []) addTypes(rep.data)
	}
	addTypes(canvasData)
	const schemas: OcifSchema[] = getTldrawSchemas().filter((s) => usedTypes.has(s.name!))
	for (const schema of Array.isArray(passthrough.schemas) ? passthrough.schemas : []) {
		if (!schema.name || usedTypes.has(schema.name)) schemas.push(jsonClone(schema))
	}

	const ocifFile: OcifFile = {
		ocif: OCIF_VERSION_URI,
		...(typeof passthrough.rootNode === 'string' && nodeIds.has(passthrough.rootNode)
			? { rootNode: passthrough.rootNode }
			: {}),
		...(canvasData && canvasData.length > 0 ? { data: canvasData } : {}),
		nodes: outputNodes,
		resources: resources.length > 0 ? resources : undefined,
		schemas: schemas.length > 0 ? schemas : undefined,
	}

	return JSON.stringify(ocifFile, null, 2)
}

/** @public */
export async function serializeTldrawToOcifBlob(editor: Editor): Promise<Blob> {
	return new Blob([await serializeTldrawToOcif(editor)], { type: OCIF_FILE_MIMETYPE })
}

// ---------------------------------------------------------------------------
// Parse (OCIF → tldraw)
// ---------------------------------------------------------------------------

interface ImportContext {
	assetIds: Map<string, string>
	altText: Map<string, string>
	assetType: Map<string, string>
	text: Map<string, string>
	rootTextStyle?: OcifExtension
}

/** @public */
export function parseOcifFile({
	json,
	schema,
}: {
	schema: TLSchema
	json: string
}): Result<TLStore, OcifFileParseError> {
	let data: OcifFile
	try {
		data = JSON.parse(json)
		if (!data.ocif) {
			throw new Error('Invalid OCIF structure')
		}
	} catch (e) {
		return Result.err({ type: 'notAnOcifFile', cause: e })
	}

	// Accept v0.7 and v0.7.x only, anchored to the end of the version URI.
	if (!/(^|\/)v0\.7(\.\d+)?$/.test(data.ocif)) {
		return Result.err({ type: 'ocifVersionNotSupported', version: data.ocif })
	}

	try {
		const records: TLRecord[] = []
		// A record tldraw would reject fails the whole store, so each one is
		// checked as it's made: a node or resource tldraw can't hold is kept as
		// data instead, before anything (edges, children) refers to it.
		const validators = schema.types as Record<string, { validate: (r: unknown) => unknown }>
		const isValid = (record: any) => {
			try {
				validators[record.typeName]?.validate(record)
				return true
			} catch {
				return false
			}
		}
		const passthrough: OcifPassthrough = {
			nodes: [],
			resources: [],
			nodeResourceIds: [],
			derivedArrows: {},
			schemas: [],
		}

		// Normalize nodes; first occurrence wins on duplicate IDs.
		const nodes: OcifNode[] = []
		const nodeById = new Map<string, OcifNode>()
		// Extensions named by an alias of a built-in schema are read (and
		// written back) under the built-in name.
		const aliases = builtinSchemaAliases(data.schemas)
		for (const raw of Array.isArray(data.nodes) ? data.nodes : []) {
			if (!isObject(raw) || typeof raw.id !== 'string' || nodeById.has(raw.id)) continue
			const node = normalizeNode(raw as OcifNode, aliases)
			nodes.push(node)
			nodeById.set(node.id, node)
		}

		// The root node is not rendered, only its interior (spec: Root Node).
		const rootId =
			typeof data.rootNode === 'string' && nodeById.has(data.rootNode) ? data.rootNode : undefined
		if (rootId) passthrough.rootNode = rootId
		const rootTextStyle = rootId ? findData(nodeById.get(rootId)!, '@ocif/textstyle') : undefined

		passthrough.nodeResourceIds = [
			...new Set(nodes.map((n) => n.resource).filter((r): r is string => typeof r === 'string')),
		]

		// Resources: images, videos and bookmarks become tldraw assets; text
		// resources become shape text; anything else is passed through.
		const ctx: ImportContext = {
			assetIds: new Map(),
			altText: new Map(),
			assetType: new Map(),
			text: new Map(),
			rootTextStyle,
		}
		const resourceById = new Map<string, OcifResource>()
		const usedAssetIds = new Set<string>()
		for (const resource of Array.isArray(data.resources) ? data.resources : []) {
			if (!isObject(resource) || typeof resource.id !== 'string') continue
			if (resourceById.has(resource.id)) continue
			resourceById.set(resource.id, resource)

			const text = getTextResourceContent(resource)
			if (text !== null) {
				ctx.text.set(resource.id, text)
				passthrough.resources.push(resource)
				continue
			}
			const assetResult = convertOcifResourceToTldrawAsset(resource)
			if (assetResult && isValid(assetResult.asset)) {
				const asset: any = assetResult.asset
				// `pic` and `asset:pic` map to the same tldraw ID: give the later
				// one a free ID and record its OCIF ID.
				const base = asset.id
				for (let i = 1; usedAssetIds.has(asset.id); i++) asset.id = `${base}-${i}`
				if (asset.id !== base) asset.meta = { ...asset.meta, ocifId: resource.id }
				usedAssetIds.add(asset.id)
				records.push(asset)
				ctx.assetIds.set(resource.id, assetResult.asset.id)
				ctx.assetType.set(resource.id, (assetResult.asset as any).type)
				if (assetResult.altText) ctx.altText.set(resource.id, assetResult.altText)
			} else {
				passthrough.resources.push(resource)
			}
		}

		if (Array.isArray(data.data)) passthrough.data = data.data
		if (Array.isArray(data.schemas)) {
			// Built-in and tldraw schemas are implied; other names (custom
			// extensions, and aliases still used in data we pass through) are
			// kept, and written back while something uses them.
			passthrough.schemas = data.schemas.filter(
				(s) =>
					isObject(s) &&
					!(typeof s.name === 'string' && /^@(ocif|tldraw)\//.test(s.name)) &&
					!(typeof s.name !== 'string' && typeof s.uri === 'string' && s.uri.startsWith('https://spec.canvasprotocol.org/'))
			)
		}

		// --- Nodes → shapes ---------------------------------------------------
		const shapeByNodeId = new Map<string, any>()
		const shapeByTlId = new Map<string, any>()
		const nodeIdByTlId = new Map<string, string>()
		const addShape = (nodeId: string, shape: any) => {
			// Distinct OCIF IDs can map to the same tldraw ID (`a` and `shape:a`):
			// give the later one a free tldraw ID.
			const base = shape.id
			for (let i = 1; shapeByTlId.has(shape.id); i++) shape.id = `${base}-${i}`
			// Record the OCIF ID when export couldn't derive it from the tldraw
			// ID, so references to it still match.
			if (nodeById.has(nodeId) && (shape.id !== `shape:${nodeId}` || nodeId.startsWith('#'))) {
				shape.meta = { ...shape.meta, ocifId: nodeId }
			}
			records.push(shape)
			shapeByNodeId.set(nodeId, shape)
			shapeByTlId.set(shape.id, shape)
			nodeIdByTlId.set(shape.id, nodeId)
		}
		const groupNodes: OcifNode[] = []
		const edgeOnlyNodes: OcifNode[] = []
		const pendingRelations: Array<{ node: OcifNode; shape: any | null }> = []
		// Nodes with `@ocif/inherit` resolved: what is actually drawn.
		const effectiveById = new Map<string, OcifNode>()
		const effectiveOf = (id: string) => effectiveById.get(id) ?? nodeById.get(id)

		for (const node of nodes) {
			if (node.id === rootId) {
				passthrough.nodes.push(node)
				continue
			}
			const effective = resolveInheritance(node, nodeById, rootId)
			effectiveById.set(node.id, effective)
			const effectiveData = effective.data ?? []
			const hasVisual = effectiveData.some((d) => !STRUCTURAL_TYPES.has(d.type))

			if (!hasVisual && !effective.resource) {
				// Purely relational (or empty) node.
				if (findData(effective, '@ocif/group')) groupNodes.push(node)
				else if (findData(effective, '@ocif/edge')) edgeOnlyNodes.push(node)
				else {
					passthrough.nodes.push(node)
					if (findData(effective, '@ocif/hyperedge')) pendingRelations.push({ node, shape: null })
				}
				continue
			}

			const converted = convertOcifNodeToTldrawShape(effective, ctx)
			if (!converted) {
				passthrough.nodes.push(node)
				pendingRelations.push({ node, shape: null })
				continue
			}

			const { shape, consumed, consumedResource } = converted
			const edges = effectiveData.filter((d) => d.type === '@ocif/edge')
			if (shape.type === 'arrow' && edges.length > 0) {
				// The arrow's own edge becomes its bindings. Legacy tldraw exports
				// wrote one edge per binding, with `start` pointing at the arrow.
				const isLegacy = edges.every((e) => e.start === node.id)
				for (const e of isLegacy ? edges : edges.slice(0, 1)) consumed.add(e)
				if (!isLegacy) shape.meta.ocifEdge = omitKeys(edges[0], ['type', 'start', 'end'])
			}

			// Everything the shape does not represent is kept for re-export.
			const preserved = (node.data ?? []).filter((d) => !consumed.has(d))
			if (preserved.length > 0) shape.meta.ocifExtensions = preserved
			const extras = omitKeys(node, [...MODELED_NODE_KEYS])
			if (Object.keys(extras).length > 0) shape.meta.ocifNodeExtras = extras
			if (effective.scale !== undefined) shape.meta.ocifScale = effective.scale
			if (Array.isArray(effective.size) && effective.size.some((v) => typeof v === 'number' && v < MIN_SIZE)) {
				shape.meta.ocifSize = effective.size
			}
			// A path drawn as a polyline keeps its original SVG (curves, arcs)
			// for export, as long as the drawing isn't edited.
			const pathExt = [...consumed].find((d) => d.type === '@ocif/path')
			if (shape.type === 'draw' && typeof pathExt?.path === 'string') shape.meta.ocifPath = pathExt.path
			if (typeof node.position?.[2] === 'number') shape.meta.ocifZ = node.position[2]
			if (typeof effective.resource === 'string') {
				if (!consumedResource) shape.meta.ocifResourceRef = effective.resource
				else if (ctx.text.has(effective.resource)) shape.meta.ocifTextResource = effective.resource
			}
			shape.meta = jsonClone(shape.meta)
			if (!isValid(shape)) {
				passthrough.nodes.push(node)
				pendingRelations.push({ node, shape: null })
				continue
			}

			addShape(node.id, shape)
			pendingRelations.push({ node, shape })
		}

		// --- Parent-child (OCIF `parent`) ---------------------------------------
		// Positions, rotations and scales are local to the parent's coordinate
		// system. A parent tldraw renders becomes the shape's parent, and tldraw
		// applies its translation and rotation — but not its scale. Parents
		// tldraw doesn't render (transform-only nodes, the root) contribute
		// their whole transform. Whatever tldraw doesn't apply is applied here
		// and recorded, so export can restore the local values.
		type ParentInfo = { t: Transform2D; anchor: any | undefined; hidden: string | undefined }
		const parentInfoById = new Map<string, ParentInfo>()
		const resolving = new Set<string>()
		const parentInfoOf = (nodeId: string): ParentInfo => {
			const cached = parentInfoById.get(nodeId)
			if (cached) return cached
			if (resolving.has(nodeId)) return { t: IDENTITY, anchor: undefined, hidden: undefined }
			resolving.add(nodeId)
			let t = IDENTITY
			let anchor: any
			let hidden: string | undefined
			const seen = new Set([nodeId])
			let parentId = effectiveOf(nodeId)?.parent
			while (typeof parentId === 'string' && !seen.has(parentId)) {
				const parent = effectiveOf(parentId)
				if (!parent) break
				const rendered = shapeByNodeId.get(parentId)
				if (rendered) {
					anchor = rendered
					const [sx, sy] = coordinateScaleOf(parentId)
					t = composeTransform({ ...IDENTITY, sx, sy }, t)
					break
				}
				seen.add(parentId)
				hidden ??= parentId
				// The root has no transform (spec: Root Node).
				if (parentId !== rootId) t = composeTransform(nodeTransform(parent), t)
				parentId = parent.parent
			}
			resolving.delete(nodeId)
			const info = { t, anchor, hidden }
			parentInfoById.set(nodeId, info)
			return info
		}
		/** Scale of a rendered node's local coordinate system, in tldraw page units. */
		/**
		 * The page transform of a node's local coordinate system: its own
		 * transform and its ancestors' (the root has none). For shapes drawn
		 * in page coordinates whose OCIF parent tldraw doesn't nest them in.
		 */
		const parentFrame = (parentId: string) => {
			let t = IDENTITY
			const seen = new Set<string>()
			for (let id: unknown = parentId; typeof id === 'string' && !seen.has(id); ) {
				seen.add(id)
				const n = effectiveOf(id)
				if (!n) break
				if (id !== rootId) t = composeTransform(nodeTransform(n), t)
				id = n.parent
			}
			return { parent: parentId, t, rendered: shapeByNodeId.has(parentId) }
		}
		const coordinateScaleOf = (nodeId: string): [number, number] => {
			const [sx, sy] = nodeScale(effectiveOf(nodeId)?.scale)
			const { t } = parentInfoOf(nodeId)
			return [sx * t.sx, sy * t.sy]
		}
		for (const node of nodes) {
			const shape = shapeByNodeId.get(node.id)
			if (!shape) continue
			const { t, anchor, hidden } = parentInfoOf(node.id)
			const anchorId = anchor && anchor !== shape ? anchor.id : null
			if (anchorId) shape.parentId = anchorId
			if (isIdentity(t) && !hidden) continue
			;[shape.x, shape.y] = applyTransform(t, shape.x, shape.y)
			shape.rotation += t.rotation
			scaleShape(shape, t.sx, t.sy)
			shape.meta = { ...shape.meta, ocifParentTransform: { anchor: anchorId, parent: hidden ?? null, t } }
		}

		// --- Groups ---------------------------------------------------------------
		// Process inner groups before the groups that contain them.
		const pendingGroups = [...groupNodes]
		for (let progress = true; pendingGroups.length > 0 && progress; ) {
			progress = false
			for (let i = 0; i < pendingGroups.length; i++) {
				const groupNode = pendingGroups[i]
				const group = findData(groupNode, '@ocif/group')!
				const memberIds: string[] = Array.isArray(group.members) ? group.members : []
				if (memberIds.some((m) => pendingGroups.some((g) => g.id === m && g !== groupNode))) continue
				pendingGroups.splice(i--, 1)
				progress = true

				const members = memberIds.map((m) => shapeByNodeId.get(m)).filter(Boolean)
				const parentIds = new Set(members.map((s) => s.parentId))
				// tldraw groups need members that share a parent and aren't
				// grouped yet; otherwise keep the group as passthrough data.
				if (
					members.length === 0 ||
					parentIds.size > 1 ||
					members.some((s) => shapeByTlId.get(s.parentId)?.type === 'group')
				) {
					passthrough.nodes.push(groupNode)
					continue
				}
				const parentId = members[0].parentId
				let minX = Infinity
				let minY = Infinity
				for (const s of members) {
					minX = Math.min(minX, s.x)
					minY = Math.min(minY, s.y)
				}
				const onPage = parentId === 'page:page'
				const groupX = onPage ? num(groupNode.position?.[0], minX) : minX
				const groupY = onPage ? num(groupNode.position?.[1], minY) : minY

				const meta: Record<string, any> = {}
				const groupExtras = omitKeys(group, ['type', 'members'])
				if (Object.keys(groupExtras).length > 0) meta.ocifGroup = groupExtras
				const extraMembers = memberIds.filter((m) => !shapeByNodeId.has(m))
				if (extraMembers.length > 0) meta.ocifGroupExtraMembers = extraMembers
				const otherData = (groupNode.data ?? []).filter((d) => d !== group)
				if (otherData.length > 0) meta.ocifExtensions = otherData
				const extras = omitKeys(groupNode, [...MODELED_NODE_KEYS])
				if (Object.keys(extras).length > 0) meta.ocifNodeExtras = extras
				// An OCIF group is membership only: its rotation doesn't move its
				// members, but a tldraw group's would. Keep it aside.
				const groupRotation = num(effectiveOf(groupNode.id)?.rotation, 0)
				if (groupRotation !== 0) meta.ocifGroupRotation = groupRotation
				const groupParent = effectiveOf(groupNode.id)?.parent
				if (typeof groupParent === 'string') meta.ocifParentFrame = parentFrame(groupParent)

				const groupShape = {
					id: toShapeId(groupNode.id),
					typeName: 'shape' as const,
					type: 'group',
					x: groupX,
					y: groupY,
					rotation: 0,
					index: 'a1' as any,
					parentId,
					isLocked: false,
					opacity: 1,
					meta: jsonClone(meta),
					props: {},
				} as any
				addShape(groupNode.id, groupShape)

				// tldraw children are relative to their group parent.
				for (const shape of members) {
					shape.parentId = groupShape.id
					shape.x -= groupX
					shape.y -= groupY
				}
			}
		}
		// Groups left over form a membership cycle; keep them as data.
		passthrough.nodes.push(...pendingGroups)

		// --- Edges and hyperedges ------------------------------------------------
		// Page position of a point in a shape's local space (tldraw parents
		// translate and rotate their children).
		const toPage = (shape: any, px: number, py: number): { x: number; y: number } => {
			let [x, y] = [px, py]
			const seen = new Set<string>()
			for (let s = shape; s && !seen.has(s.id); s = shapeByTlId.get(s.parentId)) {
				seen.add(s.id)
				;[x, y] = applyTransform({ x: s.x, y: s.y, rotation: s.rotation || 0, sx: 1, sy: 1 }, x, y)
			}
			return { x, y }
		}
		const centerOf = (nodeId: string): { x: number; y: number } | null => {
			const shape = shapeByNodeId.get(nodeId)
			if (!shape) return null
			return toPage(shape, num(shape.props?.w, 100) / 2, num(shape.props?.h, 100) / 2)
		}

		const pushArrowBinding = (id: string, fromId: string, toId: string, terminal: 'start' | 'end') => {
			records.push({
				id,
				typeName: 'binding',
				type: 'arrow',
				fromId,
				toId,
				meta: {},
				props: {
					terminal,
					normalizedAnchor: { x: 0.5, y: 0.5 },
					isExact: false,
					isPrecise: false,
					snap: 'none',
				},
			} as any)
		}

		// Synthesize a visible arrow shape connecting two nodes, bound at both
		// terminals. Used for relations that have no visual of their own.
		const synthesizeArrow = (
			idBase: string,
			startId: unknown,
			endId: unknown,
			{ directed, meta }: { directed: boolean; meta: Record<string, any> }
		): boolean => {
			if (typeof startId !== 'string' || typeof endId !== 'string') return false
			const startCenter = centerOf(startId)
			const endCenter = centerOf(endId)
			if (!startCenter || !endCenter) return false

			const arrow: any = {
				id: toShapeId(idBase),
				typeName: 'shape' as const,
				type: 'arrow',
				x: startCenter.x,
				y: startCenter.y,
				rotation: 0,
				index: 'a1' as any,
				parentId: 'page:page' as any,
				isLocked: false,
				opacity: 1,
				meta: jsonClone(meta),
				props: {
					kind: 'arc',
					color: 'black',
					labelColor: 'black',
					fill: 'none',
					dash: 'draw',
					size: 'm',
					arrowheadStart: 'none',
					arrowheadEnd: directed ? 'arrow' : 'none',
					font: 'draw',
					start: { x: 0, y: 0 },
					end: { x: endCenter.x - startCenter.x, y: endCenter.y - startCenter.y },
					bend: 0,
					richText: toRichText(''),
					labelPosition: 0.5,
					scale: 1,
					elbowMidPoint: 0,
				},
			}
			addShape(idBase, arrow)

			pushArrowBinding(`binding:${idBase}-start`, arrow.id, shapeByNodeId.get(startId)!.id, 'start')
			pushArrowBinding(`binding:${idBase}-end`, arrow.id, shapeByNodeId.get(endId)!.id, 'end')
			return true
		}

		// Draw a hyperedge as arrows: every `in` endpoint to every `out`
		// endpoint, and a chain through the undirected ones. Returns the count.
		const drawHyperedge = (nodeId: string, hyperedge: OcifExtension, index: number): number => {
			const endpoints = (Array.isArray(hyperedge.endpoints) ? hyperedge.endpoints : []).filter(
				(ep: any) => isObject(ep) && typeof ep.id === 'string'
			)
			const direction = (ep: any) => (ep.direction === 'in' || ep.direction === 'out' ? ep.direction : 'undir')
			let ins = endpoints.filter((ep: any) => direction(ep) === 'in')
			let outs = endpoints.filter((ep: any) => direction(ep) === 'out')
			const undirected = endpoints.filter((ep: any) => direction(ep) === 'undir')
			if (ins.length === 0 || outs.length === 0) {
				undirected.push(...ins, ...outs)
				ins = []
				outs = []
			}
			const meta = { ocifDerivedFrom: nodeId }
			const prefix = `hyperedge-${nodeId}${index > 0 ? `-${index}` : ''}`
			let count = 0
			ins.forEach((a: any, i: number) =>
				outs.forEach((b: any, j: number) => {
					if (synthesizeArrow(`${prefix}-${i}-${j}`, a.id, b.id, { directed: true, meta })) count++
				})
			)
			for (let i = 0; i < undirected.length - 1; i++) {
				const ok = synthesizeArrow(`${prefix}-undir-${i}`, undirected[i].id, undirected[i + 1].id, {
					directed: false,
					meta,
				})
				if (ok) count++
			}
			return count
		}

		// Nodes that are only an edge: the edge becomes an arrow with the node's ID.
		for (const node of edgeOnlyNodes) {
			const edges = (node.data ?? []).filter((d) => d.type === '@ocif/edge')
			const others = (node.data ?? []).filter((d) => d.type !== '@ocif/edge')
			if (edges.length === 1) {
				const edge = edges[0]
				const meta: Record<string, any> = { ocifEdge: omitKeys(edge, ['type', 'start', 'end']) }
				if (others.length > 0) meta.ocifExtensions = others
				const edgeParent = effectiveOf(node.id)?.parent
				if (typeof edgeParent === 'string') meta.ocifParentFrame = parentFrame(edgeParent)
				const extras = omitKeys(node, [...MODELED_NODE_KEYS])
				if (Object.keys(extras).length > 0) meta.ocifNodeExtras = extras
				if (synthesizeArrow(node.id, edge.start, edge.end, { directed: edge.directed !== false, meta })) {
					continue
				}
			}
			// Several edges, or endpoints tldraw doesn't render: keep the node as
			// data and draw what we can.
			passthrough.nodes.push(node)
			pendingRelations.push({ node, shape: null })
		}

		for (const { node, shape } of pendingRelations) {
			const data = node.data ?? []
			const edges = data.filter((d) => d.type === '@ocif/edge')
			let derivedCount = 0

			if (shape?.type === 'arrow' && edges.length > 0) {
				const isLegacy = edges.every((e) => e.start === node.id)
				if (isLegacy) {
					edges.forEach((edge, i) => {
						const target = typeof edge.end === 'string' ? shapeByNodeId.get(edge.end) : undefined
						if (!target) return
						// With two legacy edges the terminals are unrecoverable —
						// assign start/end in order as a best effort.
						const terminal = edges.length >= 2 && i === 0 ? 'start' : 'end'
						pushArrowBinding(`binding:edge-${node.id}-${i}`, shape.id, target.id, terminal)
					})
					continue
				}
				const [own, ...rest] = edges
				const unbound: Record<string, string> = {}
				const reversed = isReversedArrow(shape.props)
				for (const terminal of ['start', 'end'] as const) {
					const targetId = own[reversed ? (terminal === 'start' ? 'end' : 'start') : terminal]
					if (typeof targetId !== 'string') continue
					const target = shapeByNodeId.get(targetId)
					if (target && target !== shape) {
						pushArrowBinding(`binding:edge-${node.id}-${terminal}`, shape.id, target.id, terminal)
					} else {
						// The end is a node tldraw doesn't draw (e.g. a port): keep
						// the reference for export.
						unbound[terminal] = targetId
					}
				}
				if (Object.keys(unbound).length > 0) {
					shape.meta = { ...shape.meta, ocifEdgeUnbound: unbound }
				}
				rest.forEach((edge, i) => {
					synthesizeArrow(`edge-${node.id}-${i + 1}`, edge.start, edge.end, {
						directed: edge.directed !== false,
						meta: { ocifDerivedFrom: node.id },
					})
				})
			} else {
				edges.forEach((edge, i) => {
					const ok = synthesizeArrow(`edge-${node.id}-${i}`, edge.start, edge.end, {
						directed: edge.directed !== false,
						meta: { ocifDerivedFrom: node.id },
					})
					if (ok) derivedCount++
				})
			}

			data
				.filter((d) => d.type === '@ocif/hyperedge')
				.forEach((hyperedge, i) => {
					derivedCount += drawHyperedge(node.id, hyperedge, i)
				})

			if (!shape && derivedCount > 0) {
				passthrough.derivedArrows[node.id] = (passthrough.derivedArrows[node.id] ?? 0) + derivedCount
			}
		}

		// Assign unique ascending fractional indexes per parent so z-order
		// follows the OCIF node order instead of colliding on 'a1'. Groups sit
		// at their own node's place; arrows drawn for relations go on top.
		const nodeOrder = new Map<string, number>()
		nodes.forEach((n, i) => {
			const shape = shapeByNodeId.get(n.id)
			if (shape) nodeOrder.set(shape.id, i)
		})
		const shapesByParent = new Map<string, any[]>()
		for (const r of records) {
			if (r.typeName !== 'shape') continue
			const parentId = (r as any).parentId ?? 'page:page'
			if (!shapesByParent.has(parentId)) shapesByParent.set(parentId, [])
			shapesByParent.get(parentId)!.push(r)
		}
		for (const unsorted of shapesByParent.values()) {
			const order = (s: any) =>
				s.meta?.ocifDerivedFrom ? Infinity : (nodeOrder.get(s.id) ?? Infinity)
			const siblings = unsorted
				.map((s, i) => [s, i] as const)
				.sort(([a, i], [b, j]) => order(a) - order(b) || i - j)
				.map(([s]) => s)
			const indices = getIndices(siblings.length)
			siblings.forEach((s, i) => {
				s.index = indices[i]
			})
		}

		// Last resort: a shape that became invalid after it was checked (while
		// placing it) would fail the whole store, so keep its node as data.
		for (const record of [...records] as any[]) {
			if (record.typeName !== 'shape' || isValid(record)) continue
			records.splice(records.indexOf(record), 1)
			const nodeId = nodeIdByTlId.get(record.id)
			const node = nodeId !== undefined ? nodeById.get(nodeId) : undefined
			if (node && !passthrough.nodes.includes(node)) passthrough.nodes.push(node)
			// Its children move to its parent, where they are on screen.
			for (const child of records as any[]) {
				if (child.typeName !== 'shape' || child.parentId !== record.id) continue
				;[child.x, child.y] = applyTransform(
					{ x: record.x, y: record.y, rotation: record.rotation || 0, sx: 1, sy: 1 },
					child.x,
					child.y
				)
				child.rotation = (child.rotation || 0) + (record.rotation || 0)
				child.parentId = record.parentId
			}
		}

		for (const record of records as any[]) {
			if (record.typeName === 'shape' && typeof record.meta?.ocifPath === 'string') {
				record.meta.ocifPathKey = segmentsKey(record.props.segments)
			}
		}

		// Filter out any records that might be invalid or have broken references
		const shapeIdSet = new Set(
			records.filter((r) => r.typeName === 'shape').map((r) => r.id as string)
		)
		const validRecords = records.filter((record) => {
			// Basic validation - ensure required properties exist
			if (!record.id || !record.typeName) {
				return false
			}

			// For shapes, ensure they have valid properties
			if (record.typeName === 'shape') {
				const shape = record as any
				return shape.type && typeof shape.x === 'number' && typeof shape.y === 'number'
			}

			// For bindings, ensure they reference valid shapes
			if (record.typeName === 'binding') {
				const binding = record as any
				return shapeIdSet.has(binding.fromId) && shapeIdSet.has(binding.toId)
			}

			// For assets, ensure they have valid properties
			if (record.typeName === 'asset') {
				const asset = record as any
				return asset.type && asset.props
			}

			return true
		})

		// Prune unused assets (same logic as TLDR files). Their resources are
		// still passed through: an extension we don't know may reference them.
		const usedAssets = new Set<string>()
		for (const record of validRecords) {
			if (
				record.typeName === 'shape' &&
				'assetId' in (record as any).props &&
				(record as any).props.assetId
			) {
				usedAssets.add((record as any).props.assetId)
			}
		}
		const prunedRecords = validRecords.filter((r) => r.typeName !== 'asset' || usedAssets.has(r.id))
		for (const [resourceId, assetId] of ctx.assetIds) {
			if (!usedAssets.has(assetId)) passthrough.resources.push(resourceById.get(resourceId)!)
		}

		prunedRecords.push(
			PageRecordType.create({
				id: 'page:page' as any,
				name: 'Page 1',
				index: 'a1' as any,
				meta: hasPassthroughContent(passthrough) ? { ocif: jsonClone(passthrough) as any } : {},
			})
		)

		// Create a store with the validated records
		const storeSnapshot = Object.fromEntries(prunedRecords.map((r) => [r.id, r]))
		return Result.ok(
			createTLStore({
				snapshot: { store: storeSnapshot, schema: schema.serialize() },
				schema,
			})
		)
	} catch (e) {
		return Result.err({ type: 'invalidOcifStructure', cause: e })
	}
}

function toShapeId(id: string): string {
	return id.startsWith('shape:') ? id : `shape:${id}`
}

function hasPassthroughContent(p: OcifPassthrough): boolean {
	return (
		p.nodes.length > 0 ||
		p.resources.length > 0 ||
		p.schemas.length > 0 ||
		p.rootNode !== undefined ||
		(p.data?.length ?? 0) > 0
	)
}

// ---------------------------------------------------------------------------
// Parse + load helper
// ---------------------------------------------------------------------------

const DEFAULT_ERROR_STRINGS = {
	title: 'Could not open file',
	notAnOcifFile: 'This is not a valid OCIF file.',
	versionNotSupported: 'This OCIF file uses an unsupported format version.',
	corrupted: 'This OCIF file could not be read. It may be corrupted.',
}

/** @public */
export async function parseAndLoadOcifFile(
	editor: Editor,
	document: string,
	msg?: (id: string) => string,
	addToast?: (toast: { title: string; description?: string; severity?: string }) => void,
	forceDarkMode?: boolean
) {
	const parseFileResult = parseOcifFile({
		schema: editor.store.schema,
		json: document,
	})
	if (!parseFileResult.ok) {
		let description
		switch (parseFileResult.error.type) {
			case 'notAnOcifFile':
				console.error('[tldraw-ocif] Not a valid OCIF file', parseFileResult.error.cause)
				description = msg
					? msg('file-system.file-open-error.not-a-tldraw-file')
					: DEFAULT_ERROR_STRINGS.notAnOcifFile
				break
			case 'ocifVersionNotSupported':
				description = msg
					? msg('file-system.file-open-error.file-format-version-too-new')
					: DEFAULT_ERROR_STRINGS.versionNotSupported
				break
			case 'invalidOcifStructure':
				console.error('[tldraw-ocif] Invalid OCIF structure', parseFileResult.error.cause)
				description = msg
					? msg('file-system.file-open-error.generic-corrupted-file')
					: DEFAULT_ERROR_STRINGS.corrupted
				break
			default:
				description = msg
					? msg('file-system.file-open-error.generic-corrupted-file')
					: DEFAULT_ERROR_STRINGS.corrupted
				break
		}
		addToast?.({
			title: msg ? msg('file-system.file-open-error.title') : DEFAULT_ERROR_STRINGS.title,
			description,
			severity: 'error',
		})

		return
	}

	// Import the OCIF data into the editor
	transact(() => {
		const snapshot = parseFileResult.value.getStoreSnapshot()
		editor.loadSnapshot(snapshot)
		editor.clearHistory()

		const bounds = editor.getCurrentPageBounds()
		if (bounds) {
			editor.zoomToBounds(bounds, { targetZoom: 1, immediate: true })
		}
	})

	if (forceDarkMode) editor.user.updateUserPreferences({ colorScheme: 'dark' })
}

// ---------------------------------------------------------------------------
// Internal helpers – tldraw shape → OCIF node
// ---------------------------------------------------------------------------

/**
 * Decode a tldraw 5.x draw segment into absolute points. Falls back to the
 * legacy `points` array shape for pre-compression data.
 */
function segmentToPoints(segment: any): Array<{ x: number; y: number; z?: number }> {
	if (!segment) return []
	if (Array.isArray(segment.points)) return segment.points
	if (typeof segment.path === 'string' && segment.path.length > 0) {
		try {
			return b64Vecs.decodePoints(segment.path)
		} catch {
			return []
		}
	}
	return []
}

function calculateDrawShapeSize(segments: any[]): [number, number] {
	if (!segments || segments.length === 0) {
		return [100, 100]
	}

	let minX = Infinity,
		minY = Infinity,
		maxX = -Infinity,
		maxY = -Infinity

	for (const segment of segments) {
		for (const point of segmentToPoints(segment)) {
			minX = Math.min(minX, point.x)
			minY = Math.min(minY, point.y)
			maxX = Math.max(maxX, point.x)
			maxY = Math.max(maxY, point.y)
		}
	}

	if (minX === Infinity || minY === Infinity || maxX === -Infinity || maxY === -Infinity) {
		return [100, 100]
	}

	return [Math.max(maxX - minX, 10), Math.max(maxY - minY, 10)]
}

/** `@ocif/textstyle` for a tldraw label or text shape. */
function textStyleFor(props: any, colorName: string, align: string): OcifExtension {
	return {
		type: '@ocif/textstyle',
		fontSizePx: convertTldrawSizeToPixels(props.size) * 4,
		fontFamily: convertTldrawFontToCSS(props.font || 'draw'),
		color: convertTldrawColorToHex(colorName),
		align: convertTldrawTextAlignToOcifStyle(align),
		bold: richTextHasMark(props.richText, 'bold'),
		italic: richTextHasMark(props.richText, 'italic'),
	}
}

// tldraw's note size and text metrics (NoteShapeUtil, TextShapeUtil, theme).
const NOTE_SIZE = 200
const TEXT_FONT_SIZES: Record<string, number> = { s: 18, m: 24, l: 36, xl: 44 }
const TEXT_LINE_HEIGHT = 1.35

/** The size a shape is drawn at, for shapes without `w`/`h` props too. */
function shapeSize(shape: any): [number, number] {
	const p = shape.props ?? {}
	const scale = typeof p.scale === 'number' ? p.scale : 1
	switch (shape.type) {
		case 'draw':
		case 'highlight':
			return calculateDrawShapeSize(p.segments)
		case 'note':
			return [NOTE_SIZE * scale, (NOTE_SIZE + (p.growY || 0)) * scale]
		case 'text': {
			// tldraw measures text in the DOM; estimate the height from the lines.
			const lines = Math.max(1, renderPlaintextFromRichText(p.richText).split('\n').length)
			const lineHeight = (TEXT_FONT_SIZES[p.size] ?? 24) * TEXT_LINE_HEIGHT
			return [(p.w || 100) * scale, lines * lineHeight * scale]
		}
		case 'line': {
			const points = Object.values(p.points ?? {}) as Array<{ x: number; y: number }>
			if (points.length === 0) return [1, 1]
			const xs = points.map((pt) => pt.x)
			const ys = points.map((pt) => pt.y)
			return [
				Math.max(1, Math.max(...xs) - Math.min(...xs)),
				Math.max(1, Math.max(...ys) - Math.min(...ys)),
			]
		}
		default:
			return [p.w || 100, p.h || 100]
	}
}

/**
 * Convert a shape to an OCIF node (without `id`/`position`, which the caller
 * fills in). Text is returned separately: the caller stores it as a standard
 * `text/plain` resource referenced by the node.
 */
function convertTldrawShapeToOcifNode(
	shape: any,
	assetsById: Map<string, any>,
	ocifId: (tlId: string) => string
): { node: OcifNode; text?: string } | null {
	const size = shapeSize(shape)

	const data: OcifExtension[] = []
	const node: OcifNode = { id: '', size, data }
	if (shape.props.scale && shape.props.scale !== 1) node.scale = shape.props.scale
	let text: string | undefined

	switch (shape.type) {
		case 'geo': {
			const isOval = shape.props.geo === 'ellipse' || shape.props.geo === 'oval'
			const geoData: OcifExtension = {
				type: isOval ? '@ocif/oval' : '@ocif/rect',
				strokeColor: convertTldrawColorToHex(shape.props.color),
				strokeWidth: convertTldrawSizeToPixels(shape.props.size),
			}
			const fillColor = convertTldrawFillToHex(shape.props.fill, shape.props.color)
			if (fillColor) geoData.fillColor = fillColor
			if (!isOval && shape.props.geo !== 'rectangle') geoData.geoType = shape.props.geo
			if (shape.props.flipX) geoData.flipX = true
			if (shape.props.flipY) geoData.flipY = true
			data.push(geoData)

			const label = renderPlaintextFromRichText(shape.props.richText)
			if (label.trim()) {
				text = label
				data.push(
					textStyleFor(
						shape.props,
						shape.props.labelColor || shape.props.color,
						shape.props.align || 'middle'
					)
				)
			}
			break
		}
		case 'text': {
			text = renderPlaintextFromRichText(shape.props.richText)
			data.push(textStyleFor(shape.props, shape.props.color, shape.props.textAlign || 'start'))
			data.push({ type: '@tldraw/node/text', autoSize: shape.props.autoSize !== false })
			break
		}
		case 'draw': {
			const pathData: OcifExtension = {
				type: '@ocif/path',
				strokeColor: convertTldrawColorToHex(shape.props.color),
				strokeWidth: convertTldrawSizeToPixels(shape.props.size),
				path: convertDrawSegmentsToSvgPath(shape.props.segments),
				closed: shape.props.isClosed || false,
			}
			const fillColor = shape.props.isClosed
				? convertTldrawFillToHex(shape.props.fill, shape.props.color)
				: null
			if (fillColor) pathData.fillColor = fillColor
			data.push(pathData)
			break
		}
		case 'arrow': {
			const arrowData: OcifExtension = {
				type: '@ocif/arrow',
				strokeColor: convertTldrawColorToHex(shape.props.color),
				strokeWidth: convertTldrawSizeToPixels(shape.props.size),
				start: [shape.props.start.x, shape.props.start.y],
				end: [shape.props.end.x, shape.props.end.y],
				startMarker: convertTldrawArrowheadToOcif(shape.props.arrowheadStart),
				endMarker: convertTldrawArrowheadToOcif(shape.props.arrowheadEnd),
			}
			// The spec only knows `none` and `arrowhead`; keep tldraw's exact style.
			if (!['none', 'arrow'].includes(shape.props.arrowheadStart)) {
				arrowData.tldrawArrowheadStart = shape.props.arrowheadStart
			}
			if (!['none', 'arrow'].includes(shape.props.arrowheadEnd)) {
				arrowData.tldrawArrowheadEnd = shape.props.arrowheadEnd
			}
			data.push(arrowData)

			const label = renderPlaintextFromRichText(shape.props.richText)
			if (label) {
				text = label
				arrowData.labelPosition = shape.props.labelPosition ?? 0.5
				data.push(textStyleFor(shape.props, shape.props.labelColor || 'black', 'middle'))
			}
			break
		}
		case 'frame': {
			data.push({
				type: '@ocif/rect',
				strokeColor: convertTldrawColorToHex(shape.props.color || 'black'),
				strokeWidth: 2,
				isFrame: true,
				frameName: shape.props.name || '',
			})
			break
		}
		case 'image':
		case 'video': {
			if (shape.props.assetId) {
				node.resource = ocifId(shape.props.assetId)
				if (!shape.meta?.ocifNodeExtras?.resourceFit) node.resourceFit = 'contain'
			}
			break
		}
		case 'note': {
			text = renderPlaintextFromRichText(shape.props.richText)
			const color = convertTldrawColorToHex(shape.props.color)
			// A sticky note is a filled rectangle with text to other OCIF apps
			// (the spec's own sticky-note recipe); tldraw details ride along.
			data.push({ type: '@ocif/rect', strokeColor: color, fillColor: color, strokeWidth: 1 })
			data.push(
				textStyleFor(shape.props, shape.props.labelColor || 'black', shape.props.align || 'middle')
			)
			data.push({
				type: '@tldraw/node/note',
				color,
				labelColor: convertTldrawColorToHex(shape.props.labelColor || shape.props.color),
				// `fontSizeAdjustment` is tldraw's auto-fit multiplier, recomputed
				// on load; the font size comes from `size`.
				fontSizePx: convertTldrawSizeToPixels(shape.props.size) * 4,
				fontFamily: convertTldrawFontToCSS(shape.props.font || 'draw'),
				align: shape.props.align || 'middle',
				verticalAlign: shape.props.verticalAlign || 'middle',
				growY: shape.props.growY || 0,
				url: shape.props.url || '',
			})
			break
		}
		case 'embed': {
			data.push({
				type: '@tldraw/node/embed',
				url: shape.props.url || '',
				w: shape.props.w || 100,
				h: shape.props.h || 100,
			})
			break
		}
		case 'bookmark': {
			let title = ''
			let description = ''
			let favicon = ''
			let image = ''

			if (shape.props.assetId) {
				const asset = assetsById.get(shape.props.assetId)
				if (asset && asset.type === 'bookmark') {
					title = asset.props.title || ''
					description = asset.props.description || ''
					favicon = asset.props.favicon || ''
					image = asset.props.image || ''
				}
			}

			data.push({
				type: '@tldraw/node/bookmark',
				assetId: shape.props.assetId ? ocifId(shape.props.assetId) : undefined,
				url: shape.props.url || '',
				title,
				description,
				favicon,
				image,
			})
			break
		}
		case 'highlight': {
			data.push({
				type: '@tldraw/node/highlight',
				path: convertDrawSegmentsToSvgPath(shape.props.segments),
				color: convertTldrawColorToHex(shape.props.color),
				size: convertTldrawSizeToPixels(shape.props.size),
				isComplete: shape.props.isComplete,
			})
			break
		}
		case 'line': {
			const points = Object.values(shape.props.points || {}).sort((a: any, b: any) =>
				a.index.localeCompare(b.index)
			)
			let path = ''
			if (points.length >= 2) {
				const firstPoint = points[0] as any
				path = `M${firstPoint.x},${firstPoint.y}`
				for (let i = 1; i < points.length; i++) {
					const point = points[i] as any
					path += ` L${point.x},${point.y}`
				}
			}

			data.push({
				type: '@ocif/path',
				strokeColor: convertTldrawColorToHex(shape.props.color),
				strokeWidth: convertTldrawSizeToPixels(shape.props.size),
				path,
				closed: false,
			})
			// What other apps see is the path; tldraw rebuilds the line (handles,
			// spline) from this.
			data.push({
				type: '@tldraw/node/line',
				spline: shape.props.spline || 'line',
				dash: shape.props.dash || 'draw',
				points: points.map((pt: any) => [pt.x, pt.y]),
			})
			break
		}
		case 'group':
			return null
		default:
			data.push({
				type: '@ocif/rect',
				strokeColor: convertTldrawColorToHex('black'),
				strokeWidth: 1,
			})
			break
	}

	return { node, text }
}

// ---------------------------------------------------------------------------
// Internal helpers – tldraw asset → OCIF resource
// ---------------------------------------------------------------------------

async function convertTldrawAssetToOcifResource(
	asset: any,
	id: string,
	resolveAssetSrc?: (asset: any) => Promise<string | undefined>
): Promise<OcifResource | null> {
	// An asset imported from OCIF keeps its original resource (fallback
	// representations, extension data): only the default representation's
	// payload is refreshed from the asset.
	const original: OcifResource | undefined = isObject(asset.meta?.ocifResource)
		? jsonClone(asset.meta.ocifResource)
		: undefined
	const sourceIndex: number = typeof asset.meta?.ocifSourceIndex === 'number' ? asset.meta.ocifSourceIndex : -1

	if (asset.type === 'image' || asset.type === 'video') {
		// Inline the data as base64 where possible for portability
		let src = asset.props.src
		if (resolveAssetSrc) src = (await resolveAssetSrc(asset)) ?? asset.props.src

		if (original?.representations?.[sourceIndex]) {
			const rep = original.representations[sourceIndex]
			delete rep.content
			if (src) rep.location = src
			if (asset.props.mimeType) rep.mimeType = asset.props.mimeType
			return { ...original, id }
		}

		// The src is a URI (data: or remote) — per the OCIF spec, URIs
		// belong in `location`; `content` is for raw/base64 payloads.
		const representations: OcifRepresentation[] = []
		if (src) representations.push({ location: src, mimeType: asset.props.mimeType })
		return { id, representations }
	} else if (asset.type === 'bookmark') {
		const representations: OcifRepresentation[] = []

		// Add the main bookmark URL
		if (asset.props.src) {
			representations.push({
				location: asset.props.src,
				mimeType: 'text/html',
			})
		}

		// Add metadata as JSON representation
		const metadata = {
			title: asset.props.title || '',
			description: asset.props.description || '',
			image: asset.props.image || '',
			favicon: asset.props.favicon || '',
		}

		const metadataRep = { content: JSON.stringify(metadata), mimeType: 'application/json' }

		// Keep the original's other representations (fallbacks, extension
		// data): only refresh the URL and the metadata.
		if (original?.representations?.[sourceIndex]) {
			const reps = original.representations
			const rep = reps[sourceIndex]
			delete rep.content
			if (asset.props.src) rep.location = asset.props.src
			const jsonIndex = reps.findIndex((r) => r?.mimeType === 'application/json')
			if (jsonIndex >= 0) reps[jsonIndex] = { ...reps[jsonIndex], ...metadataRep }
			else reps.push(metadataRep)
			return { ...original, id }
		}

		representations.push(metadataRep)
		return original ? { ...original, id, representations } : { id, representations }
	}

	return null
}

// ---------------------------------------------------------------------------
// Internal helpers – OCIF resource → tldraw asset
// ---------------------------------------------------------------------------

/** URLs tldraw can load as an asset `src`. Relative and `file:` URLs can't. */
function isLoadableUrl(url: string): boolean {
	return /^(https?:|data:|asset:)/i.test(url.trim())
}

/** A data: URL for inline resource content (base64, or text such as SVG). */
function contentToDataUrl(content: string, mimeType: string): string | undefined {
	const trimmed = content.trim()
	if (!trimmed) return undefined
	if (trimmed.startsWith('data:')) return trimmed
	if (/^[A-Za-z0-9+/=\s]+$/.test(trimmed) && !/^(<|\{)/.test(trimmed)) {
		return `data:${mimeType};base64,${trimmed.replace(/\s+/g, '')}`
	}
	return `data:${mimeType};charset=utf-8,${encodeURIComponent(content)}`
}

function convertOcifResourceToTldrawAsset(
	resource: OcifResource
): { asset: TLRecord; altText: string } | null {
	// Strip any existing 'asset:' prefix so tldraw exports round-trip with
	// their original record IDs instead of gaining a double prefix.
	const id = AssetRecordType.createId(
		resource.id.startsWith('asset:') ? resource.id.slice('asset:'.length) : resource.id
	)

	// Extract data and mimeType from either new representations format or legacy format
	let assetData: string | undefined
	let mimeType: string | undefined
	let altText = ''
	let bookmarkMetadata: any = null
	let sourceIndex = -1

	if (Array.isArray(resource.representations) && resource.representations.length > 0) {
		// Look for bookmark metadata (JSON representation)
		const jsonRep = resource.representations.find(
			(rep) => rep?.mimeType === 'application/json' && rep.content
		)
		if (jsonRep && jsonRep.content) {
			try {
				bookmarkMetadata = JSON.parse(jsonRep.content)
			} catch (_e) {
				// Ignore parsing errors
			}
		}

		// Per the OCIF spec, the first representation is the default and later
		// ones are fallbacks — use the first one tldraw can show.
		for (const [i, rep] of resource.representations.entries()) {
			if (!isObject(rep)) continue
			const location = typeof rep.location === 'string' ? rep.location : undefined
			let repMime = typeof rep.mimeType === 'string' ? rep.mimeType : undefined
			// A data: URI in `location` implicitly defines its own MIME type
			if (!repMime && location?.startsWith('data:')) {
				repMime = location.slice('data:'.length).split(/[;,]/)[0] || undefined
			}
			if (!repMime) continue
			const isMedia = repMime.startsWith('image/') || repMime.startsWith('video/')
			const isBookmark = repMime === 'text/html' && bookmarkMetadata
			if (!isMedia && !isBookmark) continue
			const src = location
				? isLoadableUrl(location)
					? location
					: undefined
				: typeof rep.content === 'string' && isMedia
					? contentToDataUrl(rep.content, repMime)
					: undefined
			if (!src) continue
			assetData = src
			mimeType = repMime
			sourceIndex = i
			break
		}

		// Look for plain text fallback for altText
		const textFallback = resource.representations.find(
			(rep) => rep?.mimeType === 'text/plain' && rep.content
		)
		if (textFallback && textFallback.content) {
			altText = textFallback.content
		}
	} else if (typeof resource.data === 'string' && typeof resource.mimeType === 'string') {
		// Fallback to legacy format
		assetData = isLoadableUrl(resource.data)
			? resource.data
			: contentToDataUrl(resource.data, resource.mimeType)
		mimeType = resource.mimeType
	}

	if (!assetData || !mimeType) {
		return null
	}

	// Keep the original resource for re-export, minus the (possibly large)
	// default payload, which lives in the asset's `src`.
	let meta: Record<string, any> = {}
	if (sourceIndex >= 0) {
		const ocifResource = jsonClone(resource)
		delete ocifResource.representations![sourceIndex].content
		delete ocifResource.representations![sourceIndex].location
		meta = { ocifResource, ocifSourceIndex: sourceIndex }
	}
	// Keep an ID that already had tldraw's prefix (older exports) unchanged.
	if (resource.id.startsWith('asset:')) meta.ocifId = resource.id

	if (mimeType.startsWith('image/')) {
		return {
			asset: AssetRecordType.create({
				id,
				type: 'image',
				meta,
				props: {
					name: `asset-${resource.id}`,
					src: assetData,
					w: 100,
					h: 100,
					mimeType: mimeType,
					isAnimated: false,
					fileSize: undefined,
				},
			}),
			altText,
		}
	} else if (mimeType.startsWith('video/')) {
		return {
			asset: AssetRecordType.create({
				id,
				type: 'video',
				meta,
				props: {
					name: `asset-${resource.id}`,
					src: assetData,
					w: 100,
					h: 100,
					mimeType: mimeType,
					isAnimated: true,
					fileSize: undefined,
				},
			}),
			altText,
		}
	} else if (mimeType === 'text/html' && bookmarkMetadata) {
		// This is a bookmark asset
		return {
			asset: AssetRecordType.create({
				id,
				type: 'bookmark',
				meta,
				props: {
					title: bookmarkMetadata.title || '',
					description: bookmarkMetadata.description || '',
					image: bookmarkMetadata.image || '',
					favicon: bookmarkMetadata.favicon || '',
					src: assetData,
				},
			}),
			altText,
		}
	}

	return null
}

// ---------------------------------------------------------------------------
// Internal helpers – OCIF node → tldraw shape
// ---------------------------------------------------------------------------

// Spec defaults for the shape extensions (rect, oval, path, arrow).
const DEFAULT_STROKE_COLOR = '#FFFFFF'
const DEFAULT_STROKE_WIDTH = 1

/**
 * tldraw has a single color for stroke and fill. Use the stroke color when
 * given; otherwise an explicit fill color beats the default stroke color
 * (a yellow sticky note with no stroke stays yellow).
 */
function shapeColor(ext: OcifExtension): string {
	if (typeof ext.strokeColor === 'string') return ext.strokeColor
	const fill = parseHexColor(ext.fillColor)
	return fill && fill.a > 0 ? ext.fillColor : DEFAULT_STROKE_COLOR
}

/** Label props for a geo shape: text from a resource (styled by `@ocif/textstyle`),
 * or the legacy custom fields older versions of this plugin wrote on `@ocif/rect`. */
function geoLabelProps(
	resourceText: string | undefined,
	textStyle: Record<string, any>,
	legacy: OcifExtension
): Record<string, any> {
	if (resourceText !== undefined) {
		return {
			richText: styledRichText(resourceText, textStyle),
			labelColor: convertHexToTldrawColor(textStyle.color ?? '#000000'),
			font: convertCSSFontToTldraw(textStyle.fontFamily ?? 'sans-serif'),
			align: convertOcifTextAlignToTldraw(textStyle.align ?? 'left'),
		}
	}
	return {
		richText: toRichText(typeof legacy.text === 'string' ? legacy.text : ''),
		labelColor: legacy.textColor ? convertHexToTldrawColor(legacy.textColor) : 'black',
		font: 'draw',
		align: legacy.textAlign || 'middle',
	}
}

const MIN_SIZE = 1

function convertOcifNodeToTldrawShape(
	node: OcifNode,
	ctx: ImportContext
): { shape: any; consumed: Set<OcifExtension>; consumedResource: boolean } | null {
	const x = num(node.position?.[0], 0)
	const y = num(node.position?.[1], 0)
	// tldraw sizes must be positive; a zero-width divider still draws.
	const w = Math.max(MIN_SIZE, num(node.size?.[0], 100))
	const h = Math.max(MIN_SIZE, num(node.size?.[1], 100))
	const nodeData = node.data ?? []
	const consumed = new Set<OcifExtension>()
	let consumedResource = false
	const find = (type: string) => nodeData.find((d) => d.type === type)

	const textStyleExt = find('@ocif/textstyle')
	const textStyle = { ...(ctx.rootTextStyle ?? {}), ...(textStyleExt ?? {}) }
	const resourceText = node.resource !== undefined ? ctx.text.get(node.resource) : undefined
	const assetId = node.resource !== undefined ? ctx.assetIds.get(node.resource) : undefined
	const assetType = node.resource !== undefined ? ctx.assetType.get(node.resource) : undefined
	const altText = (node.resource !== undefined && ctx.altText.get(node.resource)) || ''

	// Shapes are built at scale 1 from the node's local size, then scaled by
	// the node's own `scale` (its local coordinate system, per the spec).
	const scale = 1
	const [ownSx, ownSy] = nodeScale(node.scale)

	const baseShape = {
		id: toShapeId(node.id),
		typeName: 'shape' as const,
		x,
		y,
		rotation: degreesToRadians(num(node.rotation, 0)),
		index: 'a1',
		parentId: 'page:page',
		isLocked: false,
		opacity: 1,
		meta: {} as Record<string, any>,
	}
	const result = (shape: any) => {
		const built = { ...baseShape, ...shape }
		scaleShape(built, ownSx, ownSy)
		return { shape: built, consumed, consumedResource }
	}
	const useText = () => {
		consumedResource = true
		if (textStyleExt) consumed.add(textStyleExt)
	}

	const mediaShape = (type: string, crop: any = null) =>
		type === 'video'
			? {
					type: 'video',
					props: { assetId, w, h, time: 0, playing: false, autoplay: true, url: '', altText },
				}
			: {
					type: 'image',
					props: { assetId, w, h, playing: true, url: '', crop, flipX: false, flipY: false, altText },
				}

	// tldraw-specific node types win over the generic look they carry along.
	const note = find('@tldraw/node/note')
	if (note) {
		consumed.add(note)
		const rect = find('@ocif/rect')
		if (rect) consumed.add(rect)
		let text = typeof note.text === 'string' ? note.text : ''
		if (resourceText !== undefined) {
			text = resourceText
			useText()
		}
		return result({
			type: 'note',
			props: {
				richText: styledRichText(text, resourceText !== undefined ? textStyle : {}),
				color: convertHexToTldrawColor(note.color || '#000000'),
				labelColor: convertHexToTldrawColor(note.labelColor || note.color || '#000000'),
				size: convertPixelsToTldrawSize((note.fontSizePx || 16) / 4),
				font: convertCSSFontToTldraw(note.fontFamily || 'draw'),
				align: note.align || 'middle',
				verticalAlign: note.verticalAlign || 'middle',
				growY: note.growY || 0,
				url: note.url || '',
				// tldraw's auto-fit multiplier on the font size; it shrinks it
				// again if the text doesn't fit.
				fontSizeAdjustment: 1,
				scale,
				textLastEditedBy: null,
			},
		})
	}

	const embed = find('@tldraw/node/embed')
	if (embed) {
		consumed.add(embed)
		return result({
			type: 'embed',
			props: { w: embed.w || w, h: embed.h || h, url: embed.url || '' },
		})
	}

	const bookmark = find('@tldraw/node/bookmark')
	if (bookmark) {
		const bookmarkAssetId = bookmark.assetId ? ctx.assetIds.get(bookmark.assetId) : undefined
		if (bookmarkAssetId) {
			consumed.add(bookmark)
			return result({
				type: 'bookmark',
				props: { w, h, assetId: bookmarkAssetId, url: bookmark.url || '' },
			})
		}
	}

	const highlight = find('@tldraw/node/highlight')
	if (highlight) {
		consumed.add(highlight)
		return result({
			type: 'highlight',
			props: {
				segments: convertSvgPathToDrawSegments(highlight.path || ''),
				color: convertHexToTldrawColor(highlight.color || '#000000'),
				size: convertPixelsToTldrawSize(highlight.size || 4),
				isComplete: highlight.isComplete || false,
				isPen: false,
				scale,
				scaleX: 1,
				scaleY: 1,
			},
		})
	}

	const line = find('@tldraw/node/line')
	if (line && Array.isArray(line.points) && line.points.length >= 2) {
		consumed.add(line)
		const path = find('@ocif/path')
		if (path) consumed.add(path)
		const coords = (line.points as unknown[]).filter(
			(pt): pt is [number, number] =>
				Array.isArray(pt) && typeof pt[0] === 'number' && typeof pt[1] === 'number'
		)
		const indices = getIndices(coords.length)
		const points: Record<string, any> = {}
		coords.forEach(([px, py], i) => {
			const id = `p${i}`
			points[id] = { id, index: indices[i], x: px, y: py }
		})
		return result({
			type: 'line',
			props: {
				color: convertHexToTldrawColor(path ? shapeColor(path) : '#000000'),
				dash: ['draw', 'solid', 'dashed', 'dotted'].includes(line.dash) ? line.dash : 'draw',
				size: convertPixelsToTldrawSize(path?.strokeWidth ?? DEFAULT_STROKE_WIDTH),
				spline: line.spline === 'cubic' ? 'cubic' : 'line',
				points,
				scale,
			},
		})
	}

	// Legacy tldraw image/video nodes
	const legacyMedia = find('@tldraw/node/image') ?? find('@tldraw/node/video')
	if (legacyMedia && assetId) {
		consumed.add(legacyMedia)
		consumedResource = true
		const shape = mediaShape(legacyMedia.type === '@tldraw/node/video' ? 'video' : 'image', legacyMedia.crop || null)
		if (shape.type === 'video') (shape.props as any).playing = true
		return result(shape)
	}

	const primary = nodeData.find((d) => VISUAL_OCIF_TYPES.has(d.type))
	switch (primary?.type) {
		case '@ocif/rect': {
			if (primary.isFrame) {
				// Frame node — becomes a tldraw frame shape directly, so empty
				// frames survive the round trip too.
				consumed.add(primary)
				return result({
					type: 'frame',
					props: {
						w,
						h,
						name: primary.frameName || '',
						color: convertHexToTldrawColor(primary.strokeColor || '#000000'),
					},
				})
			}
			if (primary.text && primary.strokeColor === 'transparent' && primary.strokeWidth === 0) {
				// Legacy text node (older exports of this plugin: a transparent rect
				// with custom text fields).
				consumed.add(primary)
				if (textStyleExt) consumed.add(textStyleExt)
				const fontSize = textStyle.fontSizePx || primary.fontSize || 12
				return result({
					type: 'text',
					props: {
						color: convertHexToTldrawColor(textStyle.color || primary.textColor || '#000000'),
						size: convertPixelsToTldrawSize(fontSize / 4),
						font: convertCSSFontToTldraw(textStyle.fontFamily || primary.fontFamily || 'draw'),
						textAlign: convertOcifTextAlignToTldraw(textStyle.align || primary.textAlign || 'left'),
						w: Math.max(w, 8),
						autoSize: true,
						richText: styledRichText(primary.text || '', textStyle),
						scale,
					},
				})
			}
			if (resourceText === undefined && assetId) {
				// A rect around an image: show the image, keep the rect data.
				consumedResource = true
				return result(mediaShape(assetType === 'video' ? 'video' : 'image'))
			}
		}
		// falls through
		case '@ocif/oval': {
			const isOval = primary.type === '@ocif/oval'
			consumed.add(primary)
			if (resourceText !== undefined) useText()
			return result({
				type: 'geo',
				props: {
					geo: isOval ? 'ellipse' : primary.geoType || 'rectangle',
					color: convertHexToTldrawColor(shapeColor(primary)),
					fill: convertHexToTldrawFill(primary.fillColor),
					size: convertPixelsToTldrawSize(primary.strokeWidth ?? DEFAULT_STROKE_WIDTH),
					w,
					h,
					growY: 0,
					verticalAlign: 'middle',
					url: '',
					dash: 'draw',
					flipX: primary.flipX === true,
					flipY: primary.flipY === true,
					scale,
					...geoLabelProps(resourceText, textStyle, primary),
				},
			})
		}

		case '@ocif/path': {
			consumed.add(primary)
			// A path is closed by its own `Z` commands; `closed` is an older,
			// non-standard flag.
			const closed = primary.closed === true || /z/i.test(String(primary.path ?? ''))
			return result({
				type: 'draw',
				props: {
					segments: convertSvgPathToDrawSegments(primary.path || ''),
					color: convertHexToTldrawColor(shapeColor(primary)),
					fill: closed ? convertHexToTldrawFill(primary.fillColor) : 'none',
					dash: 'draw',
					size: convertPixelsToTldrawSize(primary.strokeWidth ?? DEFAULT_STROKE_WIDTH),
					isComplete: true,
					isClosed: closed,
					isPen: false,
					scale,
					scaleX: 1,
					scaleY: 1,
				},
			})
		}

		case '@ocif/arrow': {
			const start = Array.isArray(primary.start) ? primary.start : [0, 0]
			const end = Array.isArray(primary.end) ? primary.end : [w, h]
			consumed.add(primary)
			let label = typeof primary.text === 'string' ? primary.text : ''
			let labelColor = primary.labelColor ? convertHexToTldrawColor(primary.labelColor) : 'black'
			if (resourceText !== undefined) {
				label = resourceText
				labelColor = convertHexToTldrawColor(textStyle.color ?? '#000000')
				useText()
			}
			return result({
				type: 'arrow',
				props: {
					kind: 'arc',
					color: convertHexToTldrawColor(primary.strokeColor ?? DEFAULT_STROKE_COLOR),
					size: convertPixelsToTldrawSize(primary.strokeWidth ?? DEFAULT_STROKE_WIDTH),
					arrowheadStart: convertOcifArrowheadToTldraw(primary.startMarker, primary.tldrawArrowheadStart),
					arrowheadEnd: convertOcifArrowheadToTldraw(primary.endMarker, primary.tldrawArrowheadEnd),
					start: { x: num(start[0], 0), y: num(start[1], 0) },
					end: { x: num(end[0], 0), y: num(end[1], 0) },
					bend: 0,
					richText: styledRichText(label, resourceText !== undefined ? textStyle : {}),
					labelPosition: primary.labelPosition ?? 0.5,
					labelColor,
					fill: 'none',
					dash: 'draw',
					font: 'draw',
					scale,
					elbowMidPoint: 0,
				},
			})
		}
	}

	// No shape extension: a plain text node ("Text Nodes" in the spec)…
	if (resourceText !== undefined) {
		useText()
		const tldrawText = find('@tldraw/node/text')
		if (tldrawText) consumed.add(tldrawText)
		const autoSize =
			typeof tldrawText?.autoSize === 'boolean' ? tldrawText.autoSize : node.size === undefined
		return result({
			type: 'text',
			props: {
				color: convertHexToTldrawColor(textStyle.color ?? '#000000'),
				size: convertPixelsToTldrawSize(num(textStyle.fontSizePx, 12) / 4),
				font: convertCSSFontToTldraw(textStyle.fontFamily ?? 'sans-serif'),
				textAlign: convertOcifTextAlignToTldraw(textStyle.align ?? 'left'),
				w: Math.max(w, 8),
				autoSize,
				richText: styledRichText(resourceText, textStyle),
				scale,
			},
		})
	}

	// …or an image/video node ("Image Nodes")…
	if (assetId) {
		consumedResource = true
		return result(mediaShape(assetType === 'video' ? 'video' : 'image'))
	}

	// …or something we don't understand: show a placeholder. The original
	// data is preserved in meta and restored verbatim on export. Nodes with
	// only non-visual extensions aren't drawn at all.
	const hasUnknown = nodeData.some(
		(d) => !consumed.has(d) && !NON_VISUAL_OCIF_TYPES.has(d.type) && !STRUCTURAL_TYPES.has(d.type)
	)
	if (!hasUnknown) return null
	baseShape.meta.ocifUnknownPrimary = true
	return result({
		type: 'geo',
		props: {
			geo: 'rectangle',
			color: 'black',
			fill: 'none',
			size: 'm',
			w,
			h,
			growY: 0,
			font: 'draw',
			align: 'middle',
			verticalAlign: 'middle',
			url: '',
			dash: 'draw',
			labelColor: 'black',
			scale,
			richText: toRichText(''),
			flipX: false,
			flipY: false,
		},
	})
}

// ---------------------------------------------------------------------------
// Color conversion helpers
// ---------------------------------------------------------------------------

const TLDRAW_COLOR_HEX: Array<[string, string]> = [
	['black', '#000000'],
	['grey', '#808080'],
	['white', '#FFFFFF'],
	['blue', '#0066CC'],
	['green', '#00AA00'],
	['yellow', '#FFDD00'],
	['orange', '#FF8800'],
	['red', '#FF0000'],
	['violet', '#8800FF'],
	['light-blue', '#66CCFF'],
	['light-green', '#88FF88'],
	['light-red', '#FF8888'],
	['light-violet', '#CC88FF'],
]

function convertTldrawColorToHex(color: string): string {
	return TLDRAW_COLOR_HEX.find(([name]) => name === color)?.[1] || '#000000'
}

/** Parse #RGB, #RRGGBB, or #RRGGBBAA hex (case-insensitive). */
function parseHexColor(hex: string): { r: number; g: number; b: number; a: number } | null {
	if (typeof hex !== 'string') return null
	const match = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(hex.trim())
	if (!match) return null
	let digits = match[1]
	if (digits.length === 3) {
		digits = digits
			.split('')
			.map((c) => c + c)
			.join('')
	}
	const r = parseInt(digits.slice(0, 2), 16)
	const g = parseInt(digits.slice(2, 4), 16)
	const b = parseInt(digits.slice(4, 6), 16)
	const a = digits.length === 8 ? parseInt(digits.slice(6, 8), 16) / 255 : 1
	return { r, g, b, a }
}

function convertHexToTldrawColor(hex: string): string {
	const rgb = parseHexColor(hex)
	if (!rgb) return 'black'

	// Nearest palette color by squared RGB distance, so lowercase hex and
	// colors from other OCIF apps still map to something sensible.
	let bestName = 'black'
	let bestDistance = Infinity
	for (const [name, paletteHex] of TLDRAW_COLOR_HEX) {
		const p = parseHexColor(paletteHex)!
		const distance = (p.r - rgb.r) ** 2 + (p.g - rgb.g) ** 2 + (p.b - rgb.b) ** 2
		if (distance < bestDistance) {
			bestDistance = distance
			bestName = name
		}
	}
	return bestName
}

/** Fill as an OCIF color, or `null` for no fill (the spec default — omit the property). */
function convertTldrawFillToHex(fill: string, color: string): string | null {
	if (!fill || fill === 'none') return null
	if (fill === 'solid') return convertTldrawColorToHex(color)
	// For semi-fills, use a transparent version
	const baseColor = convertTldrawColorToHex(color)
	return baseColor + '80' // Add transparency
}

function convertHexToTldrawFill(hex: string): string {
	if (!hex || hex === 'transparent' || hex === 'none') return 'none'
	const rgb = parseHexColor(hex)
	if (rgb && rgb.a === 0) return 'none'
	if (rgb && rgb.a < 1) return 'semi'
	return 'solid'
}

function convertTldrawSizeToPixels(size: string): number {
	const sizeMap: { [key: string]: number } = {
		s: 2,
		m: 4,
		l: 8,
		xl: 12,
	}
	return sizeMap[size] || 2
}

/** An arrow with a head only at its start terminal points from end to start. */
function isReversedArrow(props: any): boolean {
	return (props?.arrowheadStart ?? 'none') !== 'none' && (props?.arrowheadEnd ?? 'none') === 'none'
}

/** The spec's marker enum is `none` | `arrowhead`; every tldraw arrowhead is an arrowhead. */
function convertTldrawArrowheadToOcif(arrowhead: string): 'none' | 'arrowhead' {
	return !arrowhead || arrowhead === 'none' ? 'none' : 'arrowhead'
}

function convertTldrawFontToCSS(font: string): string {
	const fontMap: { [key: string]: string } = {
		sans: 'sans-serif',
		serif: 'serif',
		mono: 'monospace',
		draw: 'draw',
	}
	return fontMap[font] || 'draw'
}

function convertTldrawTextAlignToOcif(align: string): string {
	const alignMap: { [key: string]: string } = {
		start: 'left',
		middle: 'middle',
		end: 'right',
		left: 'left',
		center: 'center',
		right: 'right',
	}
	return alignMap[align] || 'left'
}

function convertTldrawTextAlignToOcifStyle(align: string): string {
	const alignMap: { [key: string]: string } = {
		start: 'left',
		middle: 'center',
		end: 'right',
		'start-legacy': 'left',
		'middle-legacy': 'center',
		'end-legacy': 'right',
		left: 'left',
		center: 'center',
		right: 'right',
	}
	return alignMap[align] || 'left'
}

function convertPixelsToTldrawSize(pixels: number): string {
	if (typeof pixels !== 'number' || !Number.isFinite(pixels) || pixels <= 2) return 's'
	if (pixels <= 4) return 'm'
	if (pixels <= 8) return 'l'
	return 'xl'
}

/**
 * `tldrawStyle` is the exact tldraw arrowhead we stash next to the spec marker
 * on export. Older exports of this plugin wrote tldraw names into the marker
 * itself, so those are accepted too.
 */
function convertOcifArrowheadToTldraw(marker: unknown, tldrawStyle?: unknown): string {
	if (typeof tldrawStyle === 'string' && TLDRAW_ARROWHEADS.has(tldrawStyle)) return tldrawStyle
	if (marker === 'arrowhead') return 'arrow'
	if (typeof marker === 'string' && TLDRAW_ARROWHEADS.has(marker)) return marker
	return 'none'
}

function convertCSSFontToTldraw(font: string): string {
	const fontMap: { [key: string]: string } = {
		'sans-serif': 'sans',
		serif: 'serif',
		monospace: 'mono',
	}
	return fontMap[font] || 'draw'
}

function convertOcifTextAlignToTldraw(align: string): string {
	const alignMap: { [key: string]: string } = {
		start: 'start',
		middle: 'middle',
		end: 'end',
		left: 'start',
		center: 'middle',
		right: 'end',
	}
	return alignMap[align] || 'start'
}

// ---------------------------------------------------------------------------
// SVG path ↔ draw segments
// ---------------------------------------------------------------------------

function convertDrawSegmentsToSvgPath(segments: any[]): string {
	// Convert tldraw draw segments to SVG path string
	if (!segments || segments.length === 0) return ''

	let path = ''
	for (const segment of segments) {
		const points = segmentToPoints(segment)
		if (points.length === 0) continue

		const firstPoint = points[0]
		path += `M${round2(firstPoint.x)},${round2(firstPoint.y)}`

		for (let i = 1; i < points.length; i++) {
			const point = points[i]
			path += `L${round2(point.x)},${round2(point.y)}`
		}
	}

	return path
}

function round2(n: number): number {
	return Math.round(n * 100) / 100
}

/** A short fingerprint of a draw shape's segments, to tell whether it was edited. */
function segmentsKey(segments: unknown): string {
	const text = JSON.stringify(segments ?? null)
	let hash = 5381
	for (let i = 0; i < text.length; i++) hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0
	return `${text.length}:${(hash >>> 0).toString(36)}`
}

/** Points sampled along each curve or arc segment of an imported path. */
const CURVE_SAMPLES = 16

/**
 * Parse an SVG path string into subpaths of absolute points. Curves (C, S, Q,
 * T) and elliptical arcs (A) are sampled, since tldraw draw shapes are
 * polylines.
 */
function parseSvgPathToSubpaths(svgPath: string): Array<Array<{ x: number; y: number }>> {
	const subpaths: Array<Array<{ x: number; y: number }>> = []
	let current: Array<{ x: number; y: number }> = []
	let cx = 0
	let cy = 0
	let startX = 0
	let startY = 0
	// Last control point, for the reflected control point of S and T.
	let lastCubic: [number, number] | null = null
	let lastQuad: [number, number] | null = null

	const push = (x: number, y: number) => current.push({ x, y })
	const cubic = (x1: number, y1: number, x2: number, y2: number, x: number, y: number) => {
		for (let k = 1; k <= CURVE_SAMPLES; k++) {
			const t = k / CURVE_SAMPLES
			const u = 1 - t
			push(
				u * u * u * cx + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x,
				u * u * u * cy + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y
			)
		}
	}
	const quad = (x1: number, y1: number, x: number, y: number) => {
		for (let k = 1; k <= CURVE_SAMPLES; k++) {
			const t = k / CURVE_SAMPLES
			const u = 1 - t
			push(u * u * cx + 2 * u * t * x1 + t * t * x, u * u * cy + 2 * u * t * y1 + t * t * y)
		}
	}
	// SVG arc implementation notes, F.6.5: endpoint to center parameterization.
	const arc = (
		rxIn: number,
		ryIn: number,
		angleDeg: number,
		largeArc: boolean,
		sweep: boolean,
		x: number,
		y: number
	) => {
		let rx = Math.abs(rxIn)
		let ry = Math.abs(ryIn)
		if (rx === 0 || ry === 0 || (x === cx && y === cy)) {
			push(x, y)
			return
		}
		const phi = (angleDeg * Math.PI) / 180
		const cos = Math.cos(phi)
		const sin = Math.sin(phi)
		const dx = (cx - x) / 2
		const dy = (cy - y) / 2
		const x1p = cos * dx + sin * dy
		const y1p = -sin * dx + cos * dy
		const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry)
		if (lambda > 1) {
			rx *= Math.sqrt(lambda)
			ry *= Math.sqrt(lambda)
		}
		const num_ = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p
		const den = rx * rx * y1p * y1p + ry * ry * x1p * x1p
		const coef = (largeArc === sweep ? -1 : 1) * Math.sqrt(Math.max(0, num_ / den))
		const cxp = (coef * rx * y1p) / ry
		const cyp = (-coef * ry * x1p) / rx
		const centerX = cos * cxp - sin * cyp + (cx + x) / 2
		const centerY = sin * cxp + cos * cyp + (cy + y) / 2
		const angle = (ux: number, uy: number, vx: number, vy: number) =>
			Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy)
		const theta1 = angle(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry)
		let delta = angle((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry)
		if (!sweep && delta > 0) delta -= 2 * Math.PI
		if (sweep && delta < 0) delta += 2 * Math.PI
		for (let k = 1; k <= CURVE_SAMPLES; k++) {
			const th = theta1 + (delta * k) / CURVE_SAMPLES
			if (k === CURVE_SAMPLES) {
				push(x, y)
			} else {
				push(
					centerX + rx * Math.cos(th) * cos - ry * Math.sin(th) * sin,
					centerY + rx * Math.cos(th) * sin + ry * Math.sin(th) * cos
				)
			}
		}
	}

	const commandRe = /([MmLlHhVvCcSsQqTtAaZz])([^MmLlHhVvCcSsQqTtAaZz]*)/g
	let match: RegExpExecArray | null
	while ((match = commandRe.exec(svgPath)) !== null) {
		const command = match[1]
		const upper = command.toUpperCase()
		const args = (match[2].trim().match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) ?? []).map(Number)
		const rel = command !== upper
		const ax = (v: number) => (rel ? cx + v : v)
		const ay = (v: number) => (rel ? cy + v : v)
		let nextCubic: [number, number] | null = null
		let nextQuad: [number, number] | null = null

		switch (upper) {
			case 'M': {
				if (current.length > 0) subpaths.push(current)
				current = []
				for (let i = 0; i + 1 < args.length; i += 2) {
					cx = ax(args[i])
					cy = ay(args[i + 1])
					if (i === 0) {
						startX = cx
						startY = cy
					}
					push(cx, cy)
				}
				break
			}
			case 'L': {
				for (let i = 0; i + 1 < args.length; i += 2) {
					cx = ax(args[i])
					cy = ay(args[i + 1])
					push(cx, cy)
				}
				break
			}
			case 'H': {
				for (const arg of args) {
					cx = rel ? cx + arg : arg
					push(cx, cy)
				}
				break
			}
			case 'V': {
				for (const arg of args) {
					cy = rel ? cy + arg : arg
					push(cx, cy)
				}
				break
			}
			case 'C': {
				for (let i = 0; i + 5 < args.length; i += 6) {
					const [x1, y1, x2, y2, x, y] = [
						ax(args[i]), ay(args[i + 1]), ax(args[i + 2]), ay(args[i + 3]), ax(args[i + 4]), ay(args[i + 5]),
					]
					cubic(x1, y1, x2, y2, x, y)
					;[cx, cy] = [x, y]
					nextCubic = [x2, y2]
				}
				break
			}
			case 'S': {
				let prev: [number, number] | null = lastCubic
				for (let i = 0; i + 3 < args.length; i += 4) {
					const [x1, y1]: [number, number] = prev ? [2 * cx - prev[0], 2 * cy - prev[1]] : [cx, cy]
					const [x2, y2, x, y] = [ax(args[i]), ay(args[i + 1]), ax(args[i + 2]), ay(args[i + 3])]
					cubic(x1, y1, x2, y2, x, y)
					;[cx, cy] = [x, y]
					prev = nextCubic = [x2, y2]
				}
				break
			}
			case 'Q': {
				for (let i = 0; i + 3 < args.length; i += 4) {
					const [x1, y1, x, y] = [ax(args[i]), ay(args[i + 1]), ax(args[i + 2]), ay(args[i + 3])]
					quad(x1, y1, x, y)
					;[cx, cy] = [x, y]
					nextQuad = [x1, y1]
				}
				break
			}
			case 'T': {
				let prev: [number, number] | null = lastQuad
				for (let i = 0; i + 1 < args.length; i += 2) {
					const control: [number, number] = prev ? [2 * cx - prev[0], 2 * cy - prev[1]] : [cx, cy]
					const [x, y] = [ax(args[i]), ay(args[i + 1])]
					quad(control[0], control[1], x, y)
					;[cx, cy] = [x, y]
					prev = nextQuad = control
				}
				break
			}
			case 'A': {
				for (let i = 0; i + 6 < args.length; i += 7) {
					const [x, y] = [ax(args[i + 5]), ay(args[i + 6])]
					arc(args[i], args[i + 1], args[i + 2], args[i + 3] !== 0, args[i + 4] !== 0, x, y)
					;[cx, cy] = [x, y]
				}
				break
			}
			case 'Z': {
				// The closing segment back to the subpath's start.
				const last = current[current.length - 1]
				if (last && (last.x !== startX || last.y !== startY)) push(startX, startY)
				;[cx, cy] = [startX, startY]
				break
			}
		}
		lastCubic = nextCubic
		lastQuad = nextQuad
	}
	if (current.length > 0) subpaths.push(current)

	return subpaths
}

function convertSvgPathToDrawSegments(svgPath: string): any[] {
	// tldraw 5.x stores segment points as delta-encoded base64 (see b64Vecs).
	const subpaths = parseSvgPathToSubpaths(svgPath || '')
		// A draw segment needs at least two points to render a stroke.
		.map((points) => (points.length === 1 ? [points[0], points[0]] : points))
		.filter((points) => points.length >= 2)

	if (subpaths.length === 0) {
		return [
			{
				type: 'free',
				path: b64Vecs.encodePoints([
					{ x: 0, y: 0, z: 0.5 },
					{ x: 1, y: 1, z: 0.5 },
				]),
			},
		]
	}

	return subpaths.map((points) => ({
		type: 'free',
		path: b64Vecs.encodePoints(points.map((p) => ({ x: p.x, y: p.y, z: 0.5 }))),
	}))
}

// ---------------------------------------------------------------------------
// Schemas for tldraw's own extensions
// ---------------------------------------------------------------------------

// Built-in `@ocif/*` extensions map to the spec's schema URIs automatically
// ("Built-in Schema Mappings"), so only tldraw's custom extensions are listed.
function getTldrawSchemas(): OcifSchema[] {
	return [
		{
			name: '@tldraw/node/text',
			uri: 'https://tldraw.com/schemas/text-node.json',
			schema: {
				type: 'object',
				properties: {
					type: { const: '@tldraw/node/text' },
					autoSize: { type: 'boolean' },
				},
			},
		},
		{
			name: '@tldraw/node/note',
			uri: 'https://tldraw.com/schemas/note-node.json',
			schema: {
				type: 'object',
				properties: {
					type: { const: '@tldraw/node/note' },
					text: { type: 'string' },
					color: { type: 'string' },
					labelColor: { type: 'string' },
					fontSizePx: { type: 'number' },
					fontFamily: { type: 'string' },
					align: { type: 'string' },
					verticalAlign: { type: 'string' },
					growY: { type: 'number' },
					url: { type: 'string' },
				},
			},
		},
		{
			name: '@tldraw/node/embed',
			uri: 'https://tldraw.com/schemas/embed-node.json',
			schema: {
				type: 'object',
				properties: {
					type: { const: '@tldraw/node/embed' },
					url: { type: 'string' },
					w: { type: 'number' },
					h: { type: 'number' },
				},
			},
		},
		{
			name: '@tldraw/node/bookmark',
			uri: 'https://tldraw.com/schemas/bookmark-node.json',
			schema: {
				type: 'object',
				properties: {
					type: { const: '@tldraw/node/bookmark' },
					assetId: { type: 'string' },
					url: { type: 'string' },
					title: { type: 'string' },
					description: { type: 'string' },
					favicon: { type: 'string' },
					image: { type: 'string' },
				},
			},
		},
		{
			name: '@tldraw/node/line',
			uri: 'https://tldraw.com/schemas/line-node.json',
			schema: {
				type: 'object',
				properties: {
					type: { const: '@tldraw/node/line' },
					spline: { enum: ['line', 'cubic'] },
					dash: { type: 'string' },
					points: {
						type: 'array',
						items: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
					},
				},
			},
		},
		{
			name: '@tldraw/node/highlight',
			uri: 'https://tldraw.com/schemas/highlight-node.json',
			schema: {
				type: 'object',
				properties: {
					type: { const: '@tldraw/node/highlight' },
					path: { type: 'string' },
					color: { type: 'string' },
					size: { type: 'number' },
					isComplete: { type: 'boolean' },
				},
			},
		},
	]
}
