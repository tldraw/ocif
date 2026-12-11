/**
 * Conformance with the OCIF v0.7.0 spec (https://spec.canvasprotocol.org/v0.7.0):
 * examples from the spec text import as intended, and data tldraw cannot
 * represent survives an import → export round trip, as the spec requires
 * ("Handling Extension Data").
 */
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import Ajv2020 from 'ajv/dist/2020'
import { createTLSchema, parseTldrawJsonFile } from 'tldraw'
import { describe, expect, it } from 'vitest'
import { parseOcifFile, serializeTldrawRecordsToOcif, type OcifFile, type OcifNode } from '../ocif'

const schema = createTLSchema()
const V = 'https://canvasprotocol.org/ocif/v0.7.0'

function importRecords(ocif: object): any[] {
	const result = parseOcifFile({ json: JSON.stringify(ocif), schema })
	if (!result.ok) throw new Error(`parse failed: ${JSON.stringify(result.error)}`)
	// Plain copies: store records are frozen, and tests edit them to simulate user changes.
	return JSON.parse(JSON.stringify(Array.from(result.value.allRecords())))
}

const shapesOf = (records: any[]) => records.filter((r) => r.typeName === 'shape')
const shape = (records: any[], ocifId: string) => records.find((r) => r.id === `shape:${ocifId}`)

async function exportRecords(records: any[]): Promise<OcifFile> {
	return JSON.parse(await serializeTldrawRecordsToOcif(records))
}

const roundTrip = async (ocif: object) => exportRecords(importRecords(ocif))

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

// ---------------------------------------------------------------------------
// Official JSON schemas
// ---------------------------------------------------------------------------

const fixtures = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures/ocif-v0.7.0')
const ajv = new Ajv2020({ strict: false, allErrors: true })
const validateCore = ajv.compile(JSON.parse(readFileSync(resolve(fixtures, 'schema.json'), 'utf8')))
const validateExtension = new Map(
	readdirSync(resolve(fixtures, 'extensions')).map((file) => {
		const extSchema = JSON.parse(readFileSync(resolve(fixtures, 'extensions', file), 'utf8'))
		delete extSchema.$id
		return [`@ocif/${file.replace(/\.json$/, '')}`, ajv.compile(extSchema)] as const
	})
)

/** Validate a file against the core schema and every built-in extension schema. */
function schemaErrors(file: OcifFile): string[] {
	const errors: string[] = []
	if (!validateCore(file)) {
		for (const e of validateCore.errors!) errors.push(`core ${e.instancePath} ${e.message}`)
	}
	const check = (where: string, data: unknown) => {
		if (!Array.isArray(data)) return
		for (const d of data) {
			const validate = validateExtension.get(d.type)
			if (validate && !validate(d)) {
				for (const e of validate.errors!) errors.push(`${where} ${d.type}${e.instancePath} ${e.message}`)
			}
		}
	}
	check('canvas', file.data)
	for (const n of file.nodes ?? []) check(n.id, n.data)
	for (const r of file.resources ?? []) {
		check(r.id, r.data)
		for (const rep of r.representations ?? []) check(r.id, rep.data)
	}
	// IDs are unique across nodes and resources, and references resolve.
	const ids = [...(file.nodes ?? []), ...(file.resources ?? [])].map((x) => x.id)
	if (new Set(ids).size !== ids.length) errors.push('duplicate IDs')
	const nodeIds = new Set((file.nodes ?? []).map((n) => n.id))
	const resourceIds = new Set((file.resources ?? []).map((r) => r.id))
	for (const n of file.nodes ?? []) {
		if (n.parent && !nodeIds.has(n.parent)) errors.push(`${n.id} dangling parent`)
		if (n.resource && !resourceIds.has(n.resource)) errors.push(`${n.id} dangling resource`)
		for (const e of n.data?.filter((d) => d.type === '@ocif/edge') ?? []) {
			if (!nodeIds.has(e.start) || !nodeIds.has(e.end)) errors.push(`${n.id} dangling edge`)
		}
	}
	if (file.rootNode && !nodeIds.has(file.rootNode)) errors.push('dangling rootNode')
	return errors
}

describe('Spec conformance (OCIF v0.7.0)', () => {
	describe('Text nodes ("Text is a kind of resource")', () => {
		const helloWorld = {
			ocif: V,
			nodes: [{ id: 'n1', position: [300, 200], resource: 'r1' }],
			resources: [
				{ id: 'r1', representations: [{ mimeType: 'text/plain', content: 'Hello, World!' }] },
			],
		}

		it('imports the spec example as a text shape', () => {
			const text = shape(importRecords(helloWorld), 'n1')
			expect(text.type).toBe('text')
			expect(text.x).toBe(300)
			expect(text.props.richText.content[0].content[0].text).toBe('Hello, World!')
		})

		it('exports text as a node showing the original text resource', async () => {
			const out = await roundTrip(helloWorld)
			const n1 = node(out, 'n1')
			expect(n1.resource).toBe('r1')
			expect(out.resources).toEqual([
				{ id: 'r1', representations: [{ mimeType: 'text/plain', content: 'Hello, World!' }] },
			])
		})

		it('imports a styled text node (rect + text resource) as a labelled shape', () => {
			// The spec's sticky-note recipe; the cookbook still uses the
			// pre-v0.7 name `@ocif/node/rect`, which is accepted too.
			const records = importRecords({
				ocif: V,
				nodes: [
					{
						id: 'sticky',
						position: [100, 100],
						size: [150, 75],
						resource: 'milk',
						data: [{ type: '@ocif/node/rect', fillColor: '#FFFF00' }],
					},
				],
				resources: [
					{ id: 'milk', representations: [{ mimeType: 'text/plain', content: 'Buy milk' }] },
				],
			})
			const sticky = shape(records, 'sticky')
			expect(sticky.type).toBe('geo')
			expect(sticky.props.fill).toBe('solid')
			expect(sticky.props.color).toBe('yellow')
			expect(sticky.props.richText.content[0].content[0].text).toBe('Buy milk')
		})

		it('applies @ocif/textstyle to text nodes', () => {
			const records = importRecords({
				ocif: V,
				nodes: [
					{
						id: 't',
						position: [0, 0],
						size: [200, 40],
						resource: 'r',
						data: [{ type: '@ocif/textstyle', fontSizePx: 32, color: '#FF0000', align: 'right' }],
					},
				],
				resources: [{ id: 'r', representations: [{ mimeType: 'text/plain', content: 'Hi' }] }],
			})
			const t = shape(records, 't')
			expect(t.props.color).toBe('red')
			expect(t.props.size).toBe('l')
			expect(t.props.textAlign).toBe('end')
		})

		it('keeps empty text shapes and notes', async () => {
			const records = importRecords(helloWorld)
			const empty = { type: 'doc', content: [{ type: 'paragraph' }] }
			shape(records, 'n1').props.richText = empty
			const out = await exportRecords(records)
			expect(textOf(out, node(out, 'n1'))).toBe('')
			const again = shape(importRecords(out), 'n1')
			expect(again.type).toBe('text')
		})

		it('writes a new resource when the text was edited', async () => {
			const records = importRecords(helloWorld)
			const text = shape(records, 'n1')
			text.props.richText = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Bye' }] }] }
			const out = await exportRecords(records)
			const n1 = node(out, 'n1')
			expect(n1.resource).not.toBe('r1')
			expect(textOf(out, n1)).toBe('Bye')
			// The old resource was only used by this node, so it is gone.
			expect(out.resources!.map((r) => r.id)).not.toContain('r1')
		})
	})

	describe('Edges', () => {
		it('keeps directed: false and rel through a round trip', async () => {
			const source = {
				ocif: V,
				nodes: [
					rect('a', 0),
					rect('b', 200),
					{ id: 'e', data: [{ type: '@ocif/edge', start: 'a', end: 'b', directed: false, rel: 'knows' }] },
				],
			}
			const records = importRecords(source)
			const arrow = shape(records, 'e')
			expect(arrow.props.arrowheadStart).toBe('none')
			expect(arrow.props.arrowheadEnd).toBe('none')

			const edge = ext(node(await exportRecords(records), 'e'), '@ocif/edge')!
			expect(edge).toMatchObject({ start: 'a', end: 'b', directed: false, rel: 'knows' })
		})

		it('exports a native arrow without arrowheads as an undirected edge', async () => {
			const records = importRecords({
				ocif: V,
				nodes: [
					rect('a', 0),
					rect('b', 200),
					{ id: 'e', data: [{ type: '@ocif/edge', start: 'a', end: 'b' }] },
				],
			})
			const arrow = shape(records, 'e')
			delete arrow.meta.ocifEdge // as if drawn in tldraw
			arrow.props.arrowheadEnd = 'none'
			const edge = ext(node(await exportRecords(records), 'e'), '@ocif/edge')!
			expect(edge.directed).toBe(false)
		})

		it('only writes spec arrow markers, keeping tldraw arrowhead styles alongside', async () => {
			const records = importRecords({
				ocif: V,
				nodes: [
					{
						id: 'arr',
						position: [0, 0],
						data: [{ type: '@ocif/arrow', start: [0, 0], end: [100, 0], endMarker: 'arrowhead' }],
					},
				],
			})
			shape(records, 'arr').props.arrowheadStart = 'diamond'
			const out = await exportRecords(records)
			const arrow = ext(node(out, 'arr'), '@ocif/arrow')!
			expect(arrow.startMarker).toBe('arrowhead')
			expect(arrow.endMarker).toBe('arrowhead')
			expect(arrow.tldrawArrowheadStart).toBe('diamond')
			expect(shape(importRecords(out), 'arr').props.arrowheadStart).toBe('diamond')
		})

		it('keeps an edge to a node tldraw does not render', async () => {
			// Edge to a port: port nodes are plain (transform-only) nodes.
			const out = await roundTrip({
				ocif: V,
				nodes: [
					rect('a', 0, { data: [{ type: '@ocif/rect' }, { type: '@ocif/ports', ports: ['p1'] }] }),
					{ id: 'p1', position: [50, 25] },
					rect('b', 200),
					{ id: 'e', data: [{ type: '@ocif/edge', start: 'p1', end: 'b' }] },
				],
			})
			expect(ext(node(out, 'a'), '@ocif/ports')).toEqual({ type: '@ocif/ports', ports: ['p1'] })
			expect(node(out, 'p1')).toEqual({ id: 'p1', position: [50, 25] })
			expect(ext(node(out, 'e'), '@ocif/edge')).toEqual({ type: '@ocif/edge', start: 'p1', end: 'b' })
		})
	})

	describe('Hyperedges', () => {
		const source = {
			ocif: V,
			nodes: [
				rect('a', 0),
				rect('b', 200),
				rect('c', 400),
				{
					id: 'h',
					data: [
						{
							type: '@ocif/hyperedge',
							// No direction: the spec default is `undir`.
							endpoints: [{ id: 'a' }, { id: 'b' }, { id: 'c', weight: 2 }],
							weight: 0.5,
							rel: 'related',
						},
					],
				},
			],
		}

		it('draws endpoints without a direction as undirected', () => {
			const arrows = shapesOf(importRecords(source)).filter((s) => s.type === 'arrow')
			expect(arrows).toHaveLength(2)
			for (const arrow of arrows) expect(arrow.props.arrowheadEnd).toBe('none')
		})

		it('round-trips the hyperedge itself, not the arrows drawn for it', async () => {
			const out = await roundTrip(source)
			expect(node(out, 'h')).toEqual(source.nodes[3])
			expect(out.nodes!.filter((n) => ext(n, '@ocif/arrow'))).toHaveLength(0)
		})

		it('drops the hyperedge once all its arrows are deleted, and deleted endpoints', async () => {
			const records = importRecords(source)
			const withoutArrows = records.filter((r) => !(r.typeName === 'shape' && r.type === 'arrow'))
			expect((await exportRecords(withoutArrows)).nodes!.map((n) => n.id)).toEqual(['a', 'b', 'c'])

			const withoutC = records.filter((r) => r.id !== 'shape:c')
			const h = node(await exportRecords(withoutC), 'h')
			expect(ext(h, '@ocif/hyperedge')!.endpoints).toEqual([{ id: 'a' }, { id: 'b' }])
		})
	})

	describe('Groups', () => {
		it('keeps cascadeDelete and other group properties', async () => {
			const out = await roundTrip({
				ocif: V,
				nodes: [
					rect('a', 0),
					rect('b', 200),
					{ id: 'g', data: [{ type: '@ocif/group', members: ['a', 'b'], cascadeDelete: false }] },
				],
			})
			expect(ext(node(out, 'g'), '@ocif/group')).toEqual({
				type: '@ocif/group',
				members: ['a', 'b'],
				cascadeDelete: false,
			})
		})

		it('removes deleted members from the group', async () => {
			const records = importRecords({
				ocif: V,
				nodes: [
					rect('a', 0),
					rect('b', 200),
					rect('c', 400),
					{ id: 'g', data: [{ type: '@ocif/group', members: ['a', 'b', 'c'] }] },
				],
			})
			const out = await exportRecords(records.filter((r) => r.id !== 'shape:c'))
			expect(ext(node(out, 'g'), '@ocif/group')!.members).toEqual(['a', 'b'])
		})
	})

	describe('Nodes tldraw does not render', () => {
		it('keeps transform-only nodes and positions children relative to them', async () => {
			const source = {
				ocif: V,
				nodes: [
					{ id: 'container', position: [1000, 500] },
					rect('child', 10, { parent: 'container' }),
				],
			}
			const records = importRecords(source)
			expect(shapesOf(records)).toHaveLength(1)
			expect(shape(records, 'child').x).toBe(1010)
			expect(shape(records, 'child').y).toBe(500)

			const out = await exportRecords(records)
			expect(node(out, 'container')).toEqual({ id: 'container', position: [1000, 500] })
			expect(node(out, 'child').parent).toBe('container')
			expect(node(out, 'child').position).toEqual([10, 0])
		})

		it('keeps inherit-only nodes, and renders nodes that inherit a look', async () => {
			const source = {
				ocif: V,
				nodes: [
					rect('base', 0, { data: [{ type: '@ocif/oval', fillColor: '#FF0000' }] }),
					{ id: 'copy', position: [200, 0], data: [{ type: '@ocif/inherit', inheritFrom: 'base' }] },
					{ id: 'meta', data: [{ type: '@ocif/inherit', inheritFrom: 'missing' }] },
				],
			}
			const records = importRecords(source)
			const copy = shape(records, 'copy')
			expect(copy.props.geo).toBe('ellipse')
			expect(copy.props.fill).toBe('solid')
			expect(copy.props.w).toBe(50) // size inherited from the source

			const out = await exportRecords(records)
			expect(node(out, 'meta')).toEqual(source.nodes[2])
			expect(ext(node(out, 'copy'), '@ocif/inherit')).toEqual({
				type: '@ocif/inherit',
				inheritFrom: 'base',
			})
		})

		it('does not render the root node and keeps rootNode', async () => {
			const source = {
				ocif: V,
				rootNode: 'root',
				nodes: [
					{
						id: 'root',
						size: [1920, 1080],
						data: [{ type: '@ocif/rect', fillColor: '#FFFFFF' }, { type: '@ocif/textstyle', color: '#FF0000' }],
					},
					{ id: 't', position: [10, 10], size: [100, 20], resource: 'r', parent: 'root' },
				],
				resources: [{ id: 'r', representations: [{ mimeType: 'text/plain', content: 'x' }] }],
			}
			const records = importRecords(source)
			expect(shapesOf(records).map((s) => s.id)).toEqual(['shape:t'])
			// The root's text style is the canvas default.
			expect(shape(records, 't').props.color).toBe('red')

			const out = await exportRecords(records)
			expect(out.rootNode).toBe('root')
			expect(node(out, 'root')).toEqual(source.nodes[0])
			expect(node(out, 't').parent).toBe('root')
			expect(node(out, 't').position).toEqual([10, 10])
		})

		it('keeps nodes showing a resource tldraw cannot display', async () => {
			const source = {
				ocif: V,
				nodes: [{ id: 'audio', position: [0, 0], size: [100, 40], resource: 'clip' }],
				resources: [
					{ id: 'clip', representations: [{ mimeType: 'audio/mpeg', location: 'https://example.com/a.mp3' }] },
				],
			}
			const out = await roundTrip(source)
			expect(out.nodes).toEqual(source.nodes)
			expect(out.resources).toEqual(source.resources)
		})
	})

	describe('Canvas-level data and schemas', () => {
		it('keeps canvas extensions and custom schema entries in use', async () => {
			const widget = { type: '@acme/widget', foo: 1 }
			const out = await roundTrip({
				ocif: V,
				data: [{ type: '@ocif/canvas-viewport', position: [0, 0], size: [800, 600] }],
				nodes: [rect('n', 0, { data: [{ type: '@ocif/rect' }, widget] })],
				schemas: [
					{ name: '@acme/widget', uri: 'https://acme.example/widget/1.0.json' },
					{ name: '@acme/unused', uri: 'https://acme.example/unused/1.0.json' },
				],
			})
			expect(out.data).toEqual([{ type: '@ocif/canvas-viewport', position: [0, 0], size: [800, 600] }])
			expect(ext(node(out, 'n'), '@acme/widget')).toEqual(widget)
			expect(out.schemas).toEqual([{ name: '@acme/widget', uri: 'https://acme.example/widget/1.0.json' }])
		})

		it('lists no schema entries for built-in @ocif extensions', async () => {
			const out = await roundTrip({ ocif: V, nodes: [rect('n', 0)] })
			expect(out.schemas).toBeUndefined()
		})
	})

	describe('Node and resource properties', () => {
		it('keeps core properties tldraw does not model', async () => {
			const source = {
				ocif: V,
				nodes: [
					rect('n', 0, {
						position: [5, 6, 7],
						comment: 'hello',
						deleteWithParent: false,
						rotationAxis: [1, 0, 0],
						scale: [2, 3],
						custom: { anything: true },
					}),
				],
			}
			const n = node(await roundTrip(source), 'n')
			expect(n.position).toEqual([5, 6, 7])
			expect(n.comment).toBe('hello')
			expect(n.deleteWithParent).toBe(false)
			expect(n.rotationAxis).toEqual([1, 0, 0])
			expect(n.scale).toEqual([2, 3])
			expect(n.custom).toEqual({ anything: true })
		})

		it('recomputes cached global positions', async () => {
			const records = importRecords({
				ocif: V,
				nodes: [
					rect('n', 0, {
						data: [
							{ type: '@ocif/rect' },
							{ type: '@ocif/global-positions', globalPosition: [0, 0], globalSize: [50, 50], globalRotation: 0 },
						],
					}),
				],
			})
			shape(records, 'n').x = 300
			const gp = ext(node(await exportRecords(records), 'n'), '@ocif/global-positions')!
			expect(gp.globalPosition).toEqual([300, 0])
		})

		it('keeps fallback representations and extension data on resources', async () => {
			const source = {
				ocif: V,
				nodes: [{ id: 'img', position: [0, 0], size: [10, 10], resource: 'pic' }],
				resources: [
					{
						id: 'pic',
						data: [{ type: '@acme/license', spdx: 'CC0-1.0' }],
						representations: [
							{ mimeType: 'image/png', location: 'https://example.com/a.png' },
							{ mimeType: 'text/plain', content: 'A picture', data: [{ type: '@acme/lang', lang: 'en' }] },
						],
					},
				],
			}
			const out = await roundTrip(source)
			expect(out.resources).toEqual(source.resources)
		})
	})

	describe('Defaults', () => {
		it('uses the spec defaults for shape extensions', () => {
			const s = shape(importRecords({ ocif: V, nodes: [rect('n', 0, { data: [{ type: '@ocif/rect' }] })] }), 'n')
			expect(s.props.size).toBe('s') // strokeWidth 1
			expect(s.props.color).toBe('white') // strokeColor #FFFFFF
			expect(s.props.fill).toBe('none') // no fillColor
		})

		it('omits fillColor for unfilled shapes instead of writing "transparent"', async () => {
			const out = await roundTrip({
				ocif: V,
				nodes: [rect('n', 0, { data: [{ type: '@ocif/rect', strokeColor: '#000000' }] })],
			})
			expect(JSON.stringify(out)).not.toContain('transparent')
			expect(ext(node(out, 'n'), '@ocif/rect')!.fillColor).toBeUndefined()
		})
	})

	describe('IDs', () => {
		it('exports tldraw records without their shape:/asset: prefix', async () => {
			const fixture = resolve(dirname(fileURLToPath(import.meta.url)), 'smoke-test/QA pruned.tldr')
			const parsed = parseTldrawJsonFile({ json: readFileSync(fixture, 'utf8'), schema })
			if (!parsed.ok) throw new Error('bad fixture')
			const out = await exportRecords(Array.from(parsed.value.allRecords()))
			for (const x of [...out.nodes!, ...(out.resources ?? [])]) {
				expect(x.id).not.toMatch(/^(shape|asset):/)
			}
		})
	})

	describe('Official JSON schemas', () => {
		const cases: Array<[string, () => Promise<OcifFile>]> = [
			[
				'tldraw document (QA fixture)',
				async () => {
					const fixture = resolve(dirname(fileURLToPath(import.meta.url)), 'smoke-test/QA pruned.tldr')
					const parsed = parseTldrawJsonFile({ json: readFileSync(fixture, 'utf8'), schema })
					if (!parsed.ok) throw new Error('bad fixture')
					return exportRecords(Array.from(parsed.value.allRecords()))
				},
			],
			[
				'OCIF fixture round trip',
				async () => {
					const fixture = resolve(dirname(fileURLToPath(import.meta.url)), 'smoke-test/QA pruned.ocif.json')
					return roundTrip(JSON.parse(readFileSync(fixture, 'utf8')))
				},
			],
			[
				'structural round trip',
				() =>
					roundTrip({
						ocif: V,
						rootNode: 'root',
						data: [{ type: '@ocif/canvas-viewport', position: [0, 0], size: [800, 600] }],
						nodes: [
							{ id: 'root' },
							rect('a', 0, { parent: 'root' }),
							rect('b', 200),
							{ id: 'e', data: [{ type: '@ocif/edge', start: 'a', end: 'b', directed: false }] },
							{ id: 'h', data: [{ type: '@ocif/hyperedge', endpoints: [{ id: 'a' }, { id: 'b' }] }] },
							{ id: 'g', data: [{ type: '@ocif/group', members: ['a', 'b'], cascadeDelete: false }] },
							{ id: 't', position: [0, 300], size: [100, 20], resource: 'r' },
						],
						resources: [{ id: 'r', representations: [{ mimeType: 'text/plain', content: 'hi' }] }],
					}),
			],
		]

		it.each(cases)('%s validates', async (_name, make) => {
			expect(schemaErrors(await make())).toEqual([])
		})
	})

	describe('Transforms (spec: Layout Properties)', () => {
		it("applies a node's own scale to its size, and restores it on export", async () => {
			const source = { ocif: V, nodes: [rect('n', 0, { size: [50, 30], scale: 2 })] }
			const s = shape(importRecords(source), 'n')
			expect([s.props.w, s.props.h, s.props.scale]).toEqual([100, 60, 2])
			const n = node(await roundTrip(source), 'n')
			expect(n.size).toEqual([50, 30])
			expect(n.scale).toBe(2)
		})

		it('applies the full transform of parents tldraw does not render', async () => {
			const source = {
				ocif: V,
				nodes: [
					{ id: 'hidden', position: [100, 200], scale: 2 },
					rect('child', 0, { position: [10, 20], parent: 'hidden' }),
				],
			}
			const child = shape(importRecords(source), 'child')
			expect([child.x, child.y]).toEqual([120, 240])
			expect([child.props.w, child.props.h]).toEqual([100, 100])

			const n = node(await roundTrip(source), 'child')
			expect(n).toMatchObject({ parent: 'hidden', position: [10, 20], size: [50, 50] })
			expect(n.scale).toBeUndefined()
		})

		it('rotates children of rotated hidden parents', () => {
			const child = shape(
				importRecords({
					ocif: V,
					nodes: [
						{ id: 'hidden', position: [100, 200], rotation: 90 },
						rect('child', 0, { position: [10, 0], parent: 'hidden' }),
					],
				}),
				'child'
			)
			expect(child.x).toBeCloseTo(100)
			expect(child.y).toBeCloseTo(210)
			expect(child.rotation).toBeCloseTo(Math.PI / 2)
		})

		it("applies a rendered parent's scale to its children (tldraw does not)", async () => {
			const source = {
				ocif: V,
				nodes: [
					rect('parent', 0, { position: [100, 100], scale: 2 }),
					rect('child', 0, { position: [10, 10], parent: 'parent' }),
				],
			}
			const records = importRecords(source)
			const child = shape(records, 'child')
			expect(child.parentId).toBe('shape:parent')
			expect([child.x, child.y, child.props.w]).toEqual([20, 20, 100])
			const n = node(await exportRecords(records), 'child')
			expect(n).toMatchObject({ parent: 'parent', position: [10, 10], size: [50, 50] })
		})

		it('uses an inherited parent', () => {
			const records = importRecords({
				ocif: V,
				nodes: [
					rect('p', 0, { position: [100, 200] }),
					rect('source', 0, { position: [10, 20], parent: 'p' }),
					{ id: 'copy', data: [{ type: '@ocif/inherit', inheritFrom: 'source' }] },
				],
			})
			const copy = shape(records, 'copy')
			expect(copy.parentId).toBe('shape:p')
			expect([copy.x, copy.y]).toEqual([10, 20])
		})

		it('computes global positions through rotated and scaled parents', async () => {
			const records = importRecords({
				ocif: V,
				nodes: [
					{ id: 'hidden', position: [100, 200], scale: 2 },
					rect('frame', 0, {
						position: [0, 0],
						size: [300, 300],
						rotation: 90,
						parent: 'hidden',
						data: [{ type: '@ocif/rect', isFrame: true }],
					}),
					rect('child', 0, {
						position: [10, 0],
						parent: 'frame',
						data: [
							{ type: '@ocif/rect' },
							{ type: '@ocif/global-positions', globalPosition: [0, 0], globalSize: [0, 0], globalRotation: 0 },
						],
					}),
				],
			})
			const out = await exportRecords(records)
			const gp = ext(node(out, 'child'), '@ocif/global-positions')!
			// hidden: translate (100,200), scale 2; frame: rotate 90°; child at (10,0)
			expect(gp.globalPosition[0]).toBeCloseTo(100)
			expect(gp.globalPosition[1]).toBeCloseTo(220)
			expect(gp.globalSize).toEqual([100, 100])
			expect(gp.globalRotation).toBeCloseTo(90)
			// …and the local values survive.
			expect(node(out, 'child')).toMatchObject({ parent: 'frame', position: [10, 0], size: [50, 50] })
		})
	})

	describe('References tldraw cannot bind', () => {
		it('keeps the edge of a visual arrow whose end is a node tldraw does not render', async () => {
			const out = await roundTrip({
				ocif: V,
				nodes: [
					rect('a', 0),
					{ id: 'port', position: [300, 25] },
					{
						id: 'arr',
						position: [50, 25],
						data: [
							{ type: '@ocif/arrow', start: [0, 0], end: [250, 0], endMarker: 'arrowhead' },
							{ type: '@ocif/edge', start: 'a', end: 'port', rel: 'feeds' },
						],
					},
				],
			})
			expect(ext(node(out, 'arr'), '@ocif/edge')).toEqual({
				type: '@ocif/edge',
				start: 'a',
				end: 'port',
				rel: 'feeds',
			})
		})

		it('keeps IDs that already carry a shape:/asset: prefix, so references still match', async () => {
			// Files written by earlier versions of this plugin used prefixed IDs.
			const source = {
				ocif: V,
				nodes: [
					rect('shape:a', 0),
					{ id: 'shape:port', position: [300, 0] },
					{ id: 'shape:e', data: [{ type: '@ocif/edge', start: 'shape:port', end: 'shape:a' }] },
					{ id: 'shape:img', position: [0, 100], size: [10, 10], resource: 'asset:pic' },
				],
				resources: [
					{ id: 'asset:pic', representations: [{ mimeType: 'image/png', location: 'https://example.com/a.png' }] },
				],
			}
			const out = await roundTrip(source)
			expect(out.nodes!.map((n) => n.id).sort()).toEqual(['shape:a', 'shape:e', 'shape:img', 'shape:port'])
			expect(ext(node(out, 'shape:e'), '@ocif/edge')).toMatchObject({ start: 'shape:port', end: 'shape:a' })
			expect(node(out, 'shape:img').resource).toBe('asset:pic')
			expect(out.resources!.map((r) => r.id)).toEqual(['asset:pic'])
			expect(schemaErrors(out)).toEqual([])
		})
	})

	describe('Stability', () => {
		it('exports the same file after a second import/export cycle', async () => {
			const mixed = {
				ocif: V,
				rootNode: 'root',
				nodes: [
					{ id: 'root', data: [{ type: '@ocif/textstyle', color: '#FF0000' }] },
					rect('a', 0, { parent: 'root', data: [{ type: '@ocif/rect' }, { type: '@ocif/ports', ports: ['p'] }] }),
					{ id: 'p', position: [50, 25] },
					rect('b', 200, { resource: 'txt', data: [{ type: '@ocif/oval', fillColor: '#00FF0080' }] }),
					rect('c', 400, { resource: 'img' }),
					{ id: 'e', data: [{ type: '@ocif/edge', start: 'a', end: 'b', directed: false }] },
					{ id: 'e2', data: [{ type: '@ocif/edge', start: 'p', end: 'b' }] },
					{
						id: 'h',
						data: [
							{
								type: '@ocif/hyperedge',
								endpoints: [{ id: 'a', direction: 'in' }, { id: 'b', direction: 'out' }, { id: 'c' }],
							},
						],
					},
					{ id: 'g', data: [{ type: '@ocif/group', members: ['b', 'c'] }] },
					{ id: 'g2', data: [{ type: '@ocif/group', members: ['g', 'a'] }] },
					{ id: 'i', position: [0, 300], data: [{ type: '@ocif/inherit', inheritFrom: 'b' }] },
					{
						id: 'arr',
						position: [0, 400],
						resource: 'txt',
						data: [{ type: '@ocif/arrow', start: [0, 0], end: [100, 0], endMarker: 'arrowhead' }],
					},
					{ id: 't', position: [0, 600], resource: 'txt' },
					{ id: 'u', position: [0, 700], data: [{ type: '@zz/unknown' }] },
				],
				resources: [
					{ id: 'txt', representations: [{ mimeType: 'text/plain', content: 'hello\nworld' }] },
					{ id: 'img', representations: [{ mimeType: 'image/png', location: 'https://example.com/a.png' }] },
				],
			}
			const once = await roundTrip(mixed)
			expect(schemaErrors(once)).toEqual([])
			expect(await roundTrip(once)).toEqual(once)
		})
	})
})
