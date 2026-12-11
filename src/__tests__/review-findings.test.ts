/**
 * Regression tests for the repo-wide review (one test per finding): files that
 * failed to open, data lost on a round trip, and wrong geometry or styling.
 */
import { createTLSchema, toRichText } from 'tldraw'
import { describe, expect, it } from 'vitest'
import {
	inlineAssetSrc,
	parseOcifFile,
	serializeTldrawRecordsToOcif,
	type OcifFile,
	type OcifNode,
} from '../ocif'

const schema = createTLSchema()
const V = 'https://canvasprotocol.org/ocif/v0.7.0'

function parse(ocif: object) {
	return parseOcifFile({ json: JSON.stringify(ocif), schema })
}

function importRecords(ocif: object): any[] {
	const result = parse(ocif)
	if (!result.ok) throw new Error(`parse failed: ${JSON.stringify(result.error)}`)
	return JSON.parse(JSON.stringify(Array.from(result.value.allRecords())))
}

const exportRecords = async (records: any[]): Promise<OcifFile> =>
	JSON.parse(await serializeTldrawRecordsToOcif(records))
const roundTrip = async (ocif: object) => exportRecords(importRecords(ocif))

const shapes = (records: any[]) => records.filter((r) => r.typeName === 'shape')
const shape = (records: any[], id: string) => records.find((r) => r.id === `shape:${id}`)
const node = (file: OcifFile, id: string) => file.nodes!.find((n) => n.id === id)!
const ext = (n: OcifNode, type: string) => n.data?.find((d) => d.type === type)
const textOf = (file: OcifFile, n: OcifNode) =>
	file.resources?.find((r) => r.id === n.resource)?.representations?.[0]?.content

const rect = (id: string, x: number, extra: Partial<OcifNode> = {}): OcifNode => ({
	id,
	position: [x, 0],
	size: [50, 50],
	data: [{ type: '@ocif/rect', strokeColor: '#000000' }],
	...extra,
})

describe('One bad node does not stop the file from opening', () => {
	it('draws a zero-size node at the minimum size, and writes the original size back', async () => {
		const source = {
			ocif: V,
			nodes: [rect('divider', 0, { size: [0, 200] }), rect('ok', 100, { size: [-5, 10] })],
		}
		const records = importRecords(source)
		expect([shape(records, 'divider').props.w, shape(records, 'divider').props.h]).toEqual([1, 200])
		const out = await exportRecords(records)
		expect(node(out, 'divider').size).toEqual([0, 200])
		expect(node(out, 'ok').size).toEqual([-5, 10])
	})

	it('keeps a resource with a location tldraw cannot load as data', async () => {
		const source = {
			ocif: V,
			nodes: [{ id: 'img', position: [0, 0], size: [10, 10], resource: 'photo' }, rect('ok', 50)],
			resources: [
				{ id: 'photo', representations: [{ mimeType: 'image/png', location: 'images/photo.png' }] },
			],
		}
		const out = await roundTrip(source)
		expect(out.resources).toEqual(source.resources)
		expect(node(out, 'img').resource).toBe('photo')
		expect(node(out, 'ok')).toBeDefined()
	})

	it('shows inline SVG content as an image', () => {
		const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>'
		const records = importRecords({
			ocif: V,
			nodes: [{ id: 'img', position: [0, 0], size: [10, 10], resource: 'svg' }, rect('ok', 50)],
			resources: [{ id: 'svg', representations: [{ mimeType: 'image/svg+xml', content: svg }] }],
		})
		const asset = records.find((r) => r.typeName === 'asset')
		expect(asset.props.src).toBe(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`)
		expect(shape(records, 'img').props.assetId).toBe(asset.id)
	})

	it('turns inline base64 content into a data: URL', () => {
		const records = importRecords({
			ocif: V,
			nodes: [{ id: 'img', position: [0, 0], size: [10, 10], resource: 'png' }],
			resources: [{ id: 'png', representations: [{ mimeType: 'image/png', content: 'iVBORw0KGgo=' }] }],
		})
		expect(records.find((r) => r.typeName === 'asset').props.src).toBe(
			'data:image/png;base64,iVBORw0KGgo='
		)
	})
})

describe('Nothing is lost on a round trip', () => {
	it('keeps distinct IDs that map to the same tldraw ID', async () => {
		const out = await roundTrip({
			ocif: V,
			nodes: [
				rect('a', 0),
				rect('shape:a', 100),
				{ id: 'e', data: [{ type: '@ocif/edge', start: 'a', end: 'shape:a' }] },
				{ id: 'i1', position: [0, 100], size: [10, 10], resource: 'pic' },
				{ id: 'i2', position: [50, 100], size: [10, 10], resource: 'asset:pic' },
			],
			resources: [
				{ id: 'pic', representations: [{ mimeType: 'image/png', location: 'https://example.com/1.png' }] },
				{ id: 'asset:pic', representations: [{ mimeType: 'image/png', location: 'https://example.com/2.png' }] },
			],
		})
		expect(out.nodes!.map((n) => n.id).sort()).toEqual(['a', 'e', 'i1', 'i2', 'shape:a'])
		expect(node(out, 'a').position).toEqual([0, 0])
		expect(node(out, 'shape:a').position).toEqual([100, 0])
		expect(ext(node(out, 'e'), '@ocif/edge')).toMatchObject({ start: 'a', end: 'shape:a' })
		expect(node(out, 'i1').resource).toBe('pic')
		expect(node(out, 'i2').resource).toBe('asset:pic')
		expect(out.resources!.find((r) => r.id === 'asset:pic')!.representations![0].location).toBe(
			'https://example.com/2.png'
		)
	})

	it("keeps a child's parent when the parent is the root node (store records, not copies)", async () => {
		const result = parse({
			ocif: V,
			rootNode: 'root',
			nodes: [{ id: 'root' }, rect('t', 0, { parent: 'root' })],
		})
		if (!result.ok) throw new Error('parse failed')
		const out = await exportRecords(Array.from(result.value.allRecords()))
		expect(node(out, 't').parent).toBe('root')
	})

	it('keeps IDs that start with #, and the edges between them', async () => {
		const out = await roundTrip({
			ocif: V,
			nodes: [
				rect('#a', 0),
				rect('#b', 100),
				{ id: '#e', data: [{ type: '@ocif/edge', start: '#a', end: '#b' }] },
			],
		})
		expect(out.nodes!.map((n) => n.id).sort()).toEqual(['#a', '#b', '#e'])
		expect(ext(node(out, '#e'), '@ocif/edge')).toMatchObject({ start: '#a', end: '#b' })
	})

	it('keeps the parent of edge-only and group nodes', async () => {
		const out = await roundTrip({
			ocif: V,
			rootNode: 'root',
			nodes: [
				{ id: 'root' },
				rect('a', 0, { parent: 'root' }),
				rect('b', 100, { parent: 'root' }),
				{ id: 'e', parent: 'root', data: [{ type: '@ocif/edge', start: 'a', end: 'b' }] },
				{ id: 'g', parent: 'root', data: [{ type: '@ocif/group', members: ['a', 'b'] }] },
			],
		})
		expect(node(out, 'e').parent).toBe('root')
		expect(node(out, 'g').parent).toBe('root')
	})

	it('falls back to a later representation when the first is one tldraw cannot show', () => {
		const records = importRecords({
			ocif: V,
			nodes: [{ id: 'doc', position: [0, 0], size: [10, 10], resource: 'r' }],
			resources: [
				{
					id: 'r',
					representations: [
						{ mimeType: 'application/pdf', location: 'https://example.com/a.pdf' },
						{ mimeType: 'image/png', location: 'https://example.com/a.png' },
					],
				},
			],
		})
		expect(shapes(records)).toHaveLength(1)
		expect(records.find((r) => r.typeName === 'asset').props.src).toBe('https://example.com/a.png')
	})

	it('keeps the fallback representations of a pdf-then-png resource on export', async () => {
		const resources = [
			{
				id: 'r',
				representations: [
					{ mimeType: 'application/pdf', location: 'https://example.com/a.pdf' },
					{ mimeType: 'image/png', location: 'https://example.com/a.png' },
				],
			},
		]
		const out = await roundTrip({
			ocif: V,
			nodes: [{ id: 'doc', position: [0, 0], size: [10, 10], resource: 'r' }],
			resources,
		})
		expect(out.resources).toEqual(resources)
	})

	it("reads a file's own name for a built-in schema as that built-in", async () => {
		const source = {
			ocif: V,
			nodes: [{ id: 'e', position: [0, 0], size: [10, 10], data: [{ type: '@example/ellipse' }] }],
			schemas: [
				{ name: '@example/ellipse', uri: 'https://spec.canvasprotocol.org/v0.7.0/extensions/oval.json' },
			],
		}
		const s = shape(importRecords(source), 'e')
		expect(s.props.geo).toBe('ellipse')
		expect(s.meta.ocifUnknownPrimary).toBeUndefined()
		const out = await roundTrip(source)
		expect(ext(node(out, 'e'), '@ocif/oval')).toBeDefined()
	})

	it('keeps an alias schema while data tldraw passes through still uses it', async () => {
		const source = {
			ocif: V,
			nodes: [rect('a', 0)],
			data: [{ type: '@example/view', zoom: 2 }],
			schemas: [
				{ name: '@example/view', uri: 'https://spec.canvasprotocol.org/v0.7.0/extensions/canvas-viewport.json' },
			],
		}
		const out = await roundTrip(source)
		expect(out.data).toEqual(source.data)
		expect(out.schemas).toEqual(source.schemas)
	})
})

describe('Geometry', () => {
	const grouped = {
		ocif: V,
		nodes: [
			rect('child', 110, { position: [110, 200] }),
			rect('other', 200, { position: [200, 200] }),
			{ id: 'g', position: [100, 200], data: [{ type: '@ocif/group', members: ['child', 'other'] }] },
		],
	}

	it('exports the members of a group rotated in tldraw where they are drawn', async () => {
		const records = importRecords(grouped)
		const group = shape(records, 'g')
		expect([shape(records, 'child').x, shape(records, 'child').y]).toEqual([10, 0])
		group.rotation = Math.PI / 2
		const out = await exportRecords(records)
		const child = node(out, 'child')
		expect(child.position![0]).toBeCloseTo(100)
		expect(child.position![1]).toBeCloseTo(210)
		expect(child.rotation).toBeCloseTo(90)
		expect(node(out, 'g').rotation).toBeCloseTo(90)
	})

	it("does not move a group's members by the group node's rotation", async () => {
		const source = { ...grouped, nodes: grouped.nodes.map((n) => (n.id === 'g' ? { ...n, rotation: 45 } : n)) }
		const records = importRecords(source)
		expect(shape(records, 'g').rotation).toBe(0)
		const out = await exportRecords(records)
		expect(node(out, 'child')).toMatchObject({ position: [110, 200], rotation: 0 })
		expect(node(out, 'g').rotation).toBe(45)
	})

	it('exports notes, text and lines at the size they are drawn', async () => {
		const out = await exportRecords([
			{
				id: 'shape:note',
				typeName: 'shape',
				type: 'note',
				x: 0,
				y: 0,
				rotation: 0,
				index: 'a1',
				parentId: 'page:page',
				isLocked: false,
				opacity: 1,
				meta: {},
				props: { richText: toRichText('hi'), color: 'yellow', size: 'm', growY: 40, scale: 1 },
			},
			{
				id: 'shape:text',
				typeName: 'shape',
				type: 'text',
				x: 0,
				y: 300,
				rotation: 0,
				index: 'a2',
				parentId: 'page:page',
				isLocked: false,
				opacity: 1,
				meta: {},
				props: { richText: toRichText('one\ntwo'), color: 'black', size: 'm', w: 120, scale: 1 },
			},
			{
				id: 'shape:line',
				typeName: 'shape',
				type: 'line',
				x: 0,
				y: 400,
				rotation: 0,
				index: 'a3',
				parentId: 'page:page',
				isLocked: false,
				opacity: 1,
				meta: {},
				props: {
					color: 'black',
					dash: 'draw',
					size: 'm',
					spline: 'line',
					scale: 1,
					points: { a: { id: 'a', index: 'a1', x: 0, y: 0 }, b: { id: 'b', index: 'a2', x: 300, y: 40 } },
				},
			},
		] as any)
		expect(node(out, 'note').size).toEqual([200, 240])
		expect(node(out, 'text').size![0]).toBe(120)
		expect(node(out, 'text').size![1]).toBeCloseTo(2 * 24 * 1.35)
		expect(node(out, 'line').size).toEqual([300, 40])
	})

	it('samples curves instead of flattening them, and keeps the original path', async () => {
		const source = {
			ocif: V,
			nodes: [
				{
					id: 'p',
					position: [0, 0],
					size: [100, 100],
					data: [{ type: '@ocif/path', path: 'M0,0 C0,100 100,100 100,0 A50,50 0 0 1 200,0' }],
				},
			],
		}
		const records = importRecords(source)
		const out = await exportRecords(records)
		expect(ext(node(out, 'p'), '@ocif/path')!.path).toBe('M0,0 C0,100 100,100 100,0 A50,50 0 0 1 200,0')
		// The drawn polyline follows the curve (lowest point y = 75) and the
		// arc (highest point y = -50).
		const edited = JSON.parse(JSON.stringify(records))
		const drawing = shape(edited, 'p')
		drawing.props.isPen = true // any edit
		drawing.props.segments = [...drawing.props.segments]
		drawing.meta.ocifPathKey = 'edited'
		const sampled = ext(node(await exportRecords(edited), 'p'), '@ocif/path')!.path as string
		const ys = [...sampled.matchAll(/[ML]([-\d.]+),([-\d.]+)/g)].map((m) => Number(m[2]))
		expect(Math.max(...ys)).toBeCloseTo(75, 0)
		expect(Math.min(...ys)).toBeCloseTo(-50, 0)
	})

	it('exports an arrow whose only head is at its start as an edge pointing at its start', async () => {
		const source = {
			ocif: V,
			nodes: [
				rect('a', 0),
				rect('b', 200),
				{ id: 'e', data: [{ type: '@ocif/edge', start: 'a', end: 'b' }] },
			],
		}
		const records = importRecords(source)
		const arrow = shape(records, 'e')
		arrow.props.arrowheadStart = 'arrow'
		arrow.props.arrowheadEnd = 'none'
		const out = await exportRecords(records)
		expect(ext(node(out, 'e'), '@ocif/edge')).toMatchObject({ start: 'b', end: 'a' })

		// …and importing that binds the same terminals again.
		const again = importRecords(out)
		const bindings = again.filter((r) => r.typeName === 'binding' && r.fromId === 'shape:e')
		const at = (terminal: string) => bindings.find((b) => b.props.terminal === terminal)?.toId
		expect([at('start'), at('end')]).toEqual(['shape:a', 'shape:b'])
	})
})

describe('Styling and content', () => {
	it("round-trips a sticky note's font size", async () => {
		const records = importRecords({
			ocif: V,
			nodes: [{ id: 'n', position: [0, 0], data: [{ type: '@tldraw/node/note', color: '#FFDD00', fontSizePx: 16 }] }],
		})
		const note = shape(records, 'n')
		expect(note.props.size).toBe('m')
		expect(note.props.fontSizeAdjustment).toBe(1)
		note.props.fontSizeAdjustment = 0.8 // tldraw shrank the text to fit
		const out = await exportRecords(records)
		expect(ext(node(out, 'n'), '@tldraw/node/note')!.fontSizePx).toBe(16)
	})

	it('keeps bold and italic', async () => {
		const source = {
			ocif: V,
			nodes: [
				{
					id: 't',
					position: [0, 0],
					size: [100, 20],
					resource: 'r',
					data: [{ type: '@ocif/textstyle', bold: true, italic: true }],
				},
			],
			resources: [{ id: 'r', representations: [{ mimeType: 'text/plain', content: 'hi' }] }],
		}
		const marks = shape(importRecords(source), 't').props.richText.content[0].content[0].marks
		expect(marks.map((m: any) => m.type).sort()).toEqual(['bold', 'italic'])
		const style = ext(node(await roundTrip(source), 't'), '@ocif/textstyle')!
		expect([style.bold, style.italic]).toEqual([true, true])
	})

	it('keeps line breaks in lists, after headings and at hard breaks', async () => {
		const richText = {
			type: 'doc',
			content: [
				{ type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Todo:' }] },
				{
					type: 'bulletList',
					content: [
						{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'a' }] }] },
						{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'b' }] }] },
					],
				},
				{
					type: 'orderedList',
					attrs: { start: 1 },
					content: [
						{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'c' }] }] },
					],
				},
				{
					type: 'paragraph',
					content: [{ type: 'text', text: 'x' }, { type: 'hardBreak' }, { type: 'text', text: 'y' }],
				},
				{ type: 'paragraph' },
				{ type: 'paragraph', content: [{ type: 'text', text: 'z' }] },
			],
		}
		const out = await exportRecords([
			{
				id: 'shape:t',
				typeName: 'shape',
				type: 'text',
				x: 0,
				y: 0,
				rotation: 0,
				index: 'a1',
				parentId: 'page:page',
				isLocked: false,
				opacity: 1,
				meta: {},
				props: { richText, color: 'black', size: 'm', w: 100, scale: 1 },
			},
		] as any)
		expect(textOf(out, node(out, 't'))).toBe('Todo:\n- a\n- b\n1. c\nx\ny\n\nz')
	})

	it('round-trips line shapes as lines', async () => {
		const line = {
			id: 'shape:l',
			typeName: 'shape',
			type: 'line',
			x: 10,
			y: 20,
			rotation: 0,
			index: 'a1',
			parentId: 'page:page',
			isLocked: false,
			opacity: 1,
			meta: {},
			props: {
				color: 'red',
				dash: 'dashed',
				size: 'l',
				spline: 'cubic',
				scale: 1,
				points: {
					a: { id: 'a', index: 'a1', x: 0, y: 0 },
					b: { id: 'b', index: 'a2', x: 50, y: 80 },
					c: { id: 'c', index: 'a3', x: 100, y: 0 },
				},
			},
		}
		const out = await exportRecords([line] as any)
		expect(ext(node(out, 'l'), '@ocif/path')!.path).toBe('M0,0 L50,80 L100,0')
		const back = shape(importRecords(out), 'l')
		expect(back.type).toBe('line')
		expect(back.props).toMatchObject({ color: 'red', dash: 'dashed', spline: 'cubic' })
		const pts = Object.values(back.props.points)
			.sort((p: any, q: any) => (p.index < q.index ? -1 : 1))
			.map((p: any) => [p.x, p.y])
		expect(pts).toEqual([
			[0, 0],
			[50, 80],
			[100, 0],
		])
	})

	it('keeps the fallback representations of a bookmark resource', async () => {
		const resources = [
			{
				id: 'bm',
				representations: [
					{ mimeType: 'text/html', location: 'https://example.com' },
					{ mimeType: 'application/json', content: JSON.stringify({ title: 'Example', description: '', image: '', favicon: '' }) },
					{ mimeType: 'image/png', location: 'https://example.com/thumb.png' },
				],
			},
		]
		const out = await roundTrip({
			ocif: V,
			nodes: [
				{
					id: 'b',
					position: [0, 0],
					size: [300, 320],
					data: [{ type: '@tldraw/node/bookmark', assetId: 'bm', url: 'https://example.com' }],
				},
			],
			resources,
		})
		const bm = out.resources!.find((r) => r.id === 'bm')!
		expect(bm.representations!.map((r) => r.mimeType)).toEqual(['text/html', 'application/json', 'image/png'])
		expect(bm.representations![2].location).toBe('https://example.com/thumb.png')
	})
})

describe('Versions and assets', () => {
	it('accepts only v0.7 files', () => {
		const bad = parse({ ocif: 'https://canvasprotocol.org/ocif/v0.6', nodes: [] })
		expect(bad.ok).toBe(false)
		expect(parse({ ocif: V, nodes: [] }).ok).toBe(true)
	})

	describe('inlining asset data on export', () => {
		const asset = (src: string) => ({ id: 'asset:a', type: 'image', props: { src } })
		const respond = (body: string, init: ResponseInit & { type?: string } = {}) =>
			(async () =>
				new Response(new Blob([body], { type: init.type ?? 'image/png' }), init)) as unknown as typeof fetch

		it('does not fetch the host page when the asset URL does not resolve', async () => {
			let fetched = false
			const fetchImpl = (async () => {
				fetched = true
				return new Response('<html/>', { headers: { 'content-type': 'text/html' } })
			}) as unknown as typeof fetch
			expect(await inlineAssetSrc(asset('asset:local'), async () => null, fetchImpl)).toBe('asset:local')
			expect(fetched).toBe(false)
		})

		it('keeps the URL when the server returns an error', async () => {
			const src = 'https://example.com/missing.png'
			expect(await inlineAssetSrc(asset(src), async () => src, respond('nope', { status: 404 }))).toBe(src)
		})

		it('keeps the URL when the response is not an image', async () => {
			const src = 'https://example.com/a.png'
			expect(
				await inlineAssetSrc(asset(src), async () => src, respond('<html/>', { type: 'text/html' }))
			).toBe(src)
		})

		it('inlines a fetched image', async () => {
			// Node has no FileReader, which tldraw's blobToDataUrl uses.
			class FakeFileReader {
				result: string | null = null
				onload: (() => void) | null = null
				onerror: (() => void) | null = null
				readAsDataURL(blob: Blob) {
					blob.arrayBuffer().then((buf) => {
						this.result = `data:${blob.type};base64,${Buffer.from(buf).toString('base64')}`
						this.onload?.()
					})
				}
			}
			const g = globalThis as any
			const original = g.FileReader
			g.FileReader = FakeFileReader
			try {
				const src = 'https://example.com/a.png'
				const out = await inlineAssetSrc(asset(src), async () => src, respond('PNG'))
				expect(out).toBe(`data:image/png;base64,${Buffer.from('PNG').toString('base64')}`)
			} finally {
				g.FileReader = original
			}
		})
	})
})

describe('PR #4 review follow-ups', () => {
	const edgeUnder = (parent: OcifNode) => ({
		ocif: V,
		nodes: [
			parent,
			rect('a', 0, { position: [0, 0], parent: 'P' }),
			rect('b', 0, { position: [100, 100], parent: 'P' }),
			{ id: 'e', parent: 'P', data: [{ type: '@ocif/edge', start: 'a', end: 'b' }] },
		],
	})
	const pagePosition = (records: any[], id: string) => {
		const s = shape(records, id)
		return [s.x, s.y]
	}

	it("writes an edge arrow back in its parent's coordinates", async () => {
		const source = edgeUnder({ id: 'P', position: [100, 200] })
		const records = importRecords(source)
		const out = await exportRecords(records)
		expect(node(out, 'e')).toMatchObject({ parent: 'P', position: [25, 25] })
		// Re-importing puts the arrow where it was.
		expect(pagePosition(importRecords(out), 'e')).toEqual(pagePosition(records, 'e'))
	})

	it("uses the current position of a parent tldraw draws, and the parent's rotation", async () => {
		const source = edgeUnder(rect('P', 0, { position: [100, 200], rotation: 90, size: [300, 300] }))
		const records = importRecords(source)
		const before = node(await exportRecords(records), 'e').position!
		shape(records, 'P').x += 50 // the user moves the parent, and the arrow follows its ends
		shape(records, 'e').x += 50
		const after = node(await exportRecords(records), 'e')
		expect(after.parent).toBe('P')
		expect(after.position![0]).toBeCloseTo(before[0])
		expect(after.position![1]).toBeCloseTo(before[1])
		expect(after.rotation).toBeCloseTo(-90)
	})

	it('keeps the relations of a node tldraw rejects', async () => {
		const bad = rect('x', 0, { data: [{ type: '@ocif/rect', geoType: 'bogus' }] })
		const out = await roundTrip({
			ocif: V,
			nodes: [
				bad,
				rect('kid', 0, { position: [5, 5], parent: 'x' }),
				rect('y', 200),
				{
					id: 'arr',
					position: [50, 25],
					data: [
						{ type: '@ocif/arrow', start: [0, 0], end: [150, 0] },
						{ type: '@ocif/edge', start: 'x', end: 'y' },
					],
				},
			],
		})
		expect(node(out, 'x')).toEqual(bad)
		expect(node(out, 'kid')).toMatchObject({ parent: 'x', position: [5, 5] })
		expect(ext(node(out, 'arr'), '@ocif/edge')).toEqual({ type: '@ocif/edge', start: 'x', end: 'y' })
	})

	it('closes and fills a path closed with Z', () => {
		const s = shape(
			importRecords({
				ocif: V,
				nodes: [
					{
						id: 'p',
						position: [0, 0],
						size: [100, 100],
						data: [{ type: '@ocif/path', path: 'M0,0 L100,0 L100,100 Z', fillColor: '#FF0000' }],
					},
				],
			}),
			'p'
		)
		expect(s.props.isClosed).toBe(true)
		expect(s.props.fill).toBe('solid')
	})
})
