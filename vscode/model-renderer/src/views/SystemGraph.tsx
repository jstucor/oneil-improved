/**
 * System view: one box per model file, linked into a tree that ends at the
 * root model. Shown by `oneil display model.on` and the "System" tab.
 *
 * - Solid lines: `submodel` (a part of the parent).
 * - Dashed lines: `reference` (shared data such as constants).
 * - Dotted lines: extraction aliases and, optionally, Python imports.
 * - Arrows point toward the importing file, the way data flows.
 *
 * Click a box to list its parameters (exported and imported values first);
 * click a line to see exactly which values cross it. Double-click a box to
 * open the file.
 */
import { useAtom, useAtomValue } from "jotai"
import { memo, useCallback, useMemo, useState } from "react"
import ReactFlow, {
    Background,
    BackgroundVariant,
    Controls,
    Handle,
    MarkerType,
    MiniMap,
    Position,
    type Edge,
    type Node,
    type NodeProps,
} from "reactflow"
import "reactflow/dist/style.css"
import styled from "styled-components"
import {
    showPythonFilesAtom,
    systemOrientationAtom,
    systemSelectionAtom,
    type SystemOrientation,
} from "../store/atoms"
import type { SystemEdge, SystemGraph, SystemNode, SystemParameter } from "../types/system"
import { ValueDisplay } from "../components/ParameterRow"
import { handleSides, layoutSystem, PYTHON_ID_PREFIX, type LayoutEdge } from "../utils/systemLayout"
import { getVsCodeApi } from "../vscode"

// ── Styles ───────────────────────────────────────────────────────────────────

const Shell = styled.div`
    display: flex;
    flex: 1;
    min-height: 0;
`

const Canvas = styled.div`
    flex: 1;
    min-width: 0;
    position: relative;
`

const Bar = styled.div`
    position: absolute;
    top: var(--space-sm);
    left: var(--space-sm);
    z-index: 5;
    display: flex;
    gap: var(--space-sm);
    align-items: center;
    padding: var(--space-xs) var(--space-sm);
    background: var(--color-bg);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-md);
    font-size: var(--font-size-sm);

    select, input[type="search"] {
        background: var(--color-bg);
        color: var(--color-fg);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
        font-size: inherit;
        padding: 1px var(--space-xs);
    }
    label {
        display: flex;
        gap: var(--space-xs);
        align-items: center;
        color: var(--color-fg-muted);
        cursor: pointer;
    }
`

const Legend = styled.div`
    display: flex;
    gap: var(--space-sm);
    color: var(--color-fg-muted);
    font-size: var(--font-size-xs);

    span::before {
        content: "";
        display: inline-block;
        width: 18px;
        margin-right: 4px;
        vertical-align: middle;
        border-top: 2px var(--line-style, solid) var(--color-fg-muted);
    }
`

const Box = styled.div<{ $root: boolean; $selected: boolean; $dim: boolean; $match: boolean }>`
    width: 100%;
    height: 100%;
    box-sizing: border-box;
    padding: var(--space-xs) var(--space-sm);
    border-radius: var(--radius-md);
    background: var(--color-bg);
    border: ${({ $root, $selected, $match }) =>
        $selected || $match ? "2px solid var(--color-focus-border)"
        : $root ? "2px solid var(--color-fg-muted)"
        : "1px solid var(--color-border)"};
    opacity: ${({ $dim }) => ($dim ? 0.35 : 1)};
    cursor: pointer;
    font-size: 14px;
    overflow: hidden;
`

const BoxTitle = styled.div`
    font-weight: var(--font-weight-bold);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
`

const BoxMeta = styled.div`
    color: var(--color-fg-muted);
    font-size: 12px;
    margin-top: 4px;
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
`

const PyBox = styled(Box)`
    border-style: dotted;
    font-family: var(--font-mono);
    font-size: 12px;
    display: flex;
    align-items: center;
`

const Side = styled.aside`
    width: 360px;
    flex-shrink: 0;
    border-left: 1px solid var(--color-border);
    overflow-y: auto;
    padding: var(--space-sm) var(--space-md);
    font-size: var(--font-size-sm);

    h3 { margin: var(--space-sm) 0 var(--space-xs); font-size: 1.05em; }
    h4 {
        margin: var(--space-md) 0 var(--space-xs);
        code { text-transform: none; letter-spacing: normal; color: var(--color-fg); }
        font-size: var(--font-size-xs);
        text-transform: uppercase;
        letter-spacing: var(--letter-spacing-caps);
        color: var(--color-fg-muted);
    }
    table { width: 100%; border-collapse: collapse; }
    td { padding: 3px 4px; vertical-align: top; border-bottom: 1px solid var(--color-divider-subtle); }
    td.v { text-align: right; white-space: nowrap; font-family: var(--font-mono); }
    code { font-family: var(--font-mono); color: var(--color-fg-muted); }
    button {
        background: transparent;
        color: var(--color-fg);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
        cursor: pointer;
        padding: 2px 8px;
        font-size: inherit;
    }
`

const Muted = styled.p`
    color: var(--color-fg-muted);
`

const Tag = styled.span`
    font-size: 10px;
    border: 1px solid var(--color-border);
    border-radius: var(--radius-sm);
    padding: 0 4px;
    margin-left: 4px;
    color: var(--color-fg-muted);
`

// ── Node components ──────────────────────────────────────────────────────────

interface ModelNodeData {
    node: SystemNode
    isRoot: boolean
    selected: boolean
    dim: boolean
    match: boolean
    toChildren: Position
    fromParent: Position
}

interface PythonNodeData {
    name: string
    selected: boolean
    dim: boolean
    fromParent: Position
}

const toPosition: Record<"top" | "bottom" | "left" | "right", Position> = {
    top: Position.Top,
    bottom: Position.Bottom,
    left: Position.Left,
    right: Position.Right,
}

const hiddenHandle = { opacity: 0, pointerEvents: "none" as const }

const ModelBox = memo(function ModelBox({ data }: NodeProps<ModelNodeData>) {
    const { node, isRoot } = data
    const exported = node.parameters.filter((p) => p.is_exported).length
    const imported = node.parameters.filter((p) => p.is_imported).length
    const testsFailed = node.tests_total - node.tests_passed
    return (
        <Box $root={isRoot} $selected={data.selected} $dim={data.dim} $match={data.match} title={node.id}>
            {!isRoot && <Handle type="target" position={data.fromParent} style={hiddenHandle} />}
            <BoxTitle>{node.name}{isRoot && <Tag>root</Tag>}</BoxTitle>
            <BoxMeta>
                <span>{node.parameters.length} params</span>
                {exported > 0 && <span>{exported} out</span>}
                {imported > 0 && <span>{imported} in</span>}
                {node.instance_count > 1 && <span>×{node.instance_count}</span>}
                {node.tests_total > 0 && (
                    <span style={{ color: testsFailed > 0 ? "var(--color-testing-failed)" : undefined }}>
                        {node.tests_passed}/{node.tests_total} tests
                    </span>
                )}
            </BoxMeta>
            <Handle type="source" position={data.toChildren} style={hiddenHandle} />
        </Box>
    )
})

const PythonBox = memo(function PythonBox({ data }: NodeProps<PythonNodeData>) {
    return (
        <PyBox $root={false} $selected={data.selected} $dim={data.dim} $match={false}>
            <Handle type="target" position={data.fromParent} style={hiddenHandle} />
            {data.name}.py
        </PyBox>
    )
})

const nodeTypes = { model: ModelBox, python: PythonBox }

// ── Edge styling ─────────────────────────────────────────────────────────────

function edgeStyle(kind: LayoutEdge["kind"], active: boolean, dim: boolean): React.CSSProperties {
    const dash = kind === "submodel" ? undefined : kind === "reference" ? "8 5" : "2 4"
    return {
        stroke: active ? "var(--color-focus-border)" : "var(--color-fg-muted)",
        strokeWidth: active ? 3 : kind === "submodel" ? 2 : 1.5,
        strokeDasharray: dash,
        opacity: dim ? 0.25 : 1,
    }
}

function edgeLabel(e: LayoutEdge): string | undefined {
    if (e.kind === "python") return undefined
    const values = e.valueCount === 1 ? "1 value" : `${e.valueCount} values`
    return e.aliases.length > 1 ? `${values} · ${e.aliases.length} aliases` : values
}

// ── Main view ────────────────────────────────────────────────────────────────

export function SystemGraphView({ graph }: { graph: SystemGraph }) {
    const [orientation, setOrientation] = useAtom(systemOrientationAtom)
    const [showPython, setShowPython] = useAtom(showPythonFilesAtom)
    const [selection, setSelection] = useAtom(systemSelectionAtom)
    const [search, setSearch] = useState("")
    const [zoom, setZoom] = useState(1)

    const layout = useMemo(
        () => layoutSystem(graph, orientation, showPython),
        [graph, orientation, showPython],
    )
    const sides = handleSides(orientation)
    const byId = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n])), [graph])
    const pyNames = useMemo(
        () => new Map(graph.python_files.map((p) => [PYTHON_ID_PREFIX + p.id, p.name])),
        [graph],
    )

    // Files connected to the selection stay bright; everything else dims.
    const focus = useMemo(() => {
        if (!selection) return null
        if (selection.type === "edge") return new Set([selection.parent, selection.child])
        const ids = new Set([selection.id])
        for (const e of layout.edges) {
            if (e.parent === selection.id) ids.add(e.child)
            if (e.child === selection.id) ids.add(e.parent)
        }
        return ids
    }, [selection, layout.edges])

    const query = search.trim().toLowerCase()

    const nodes: Node[] = useMemo(
        () =>
            layout.nodes.map((n) => {
                const selected = selection?.type === "node" && selection.id === n.id
                const dim = focus !== null && !focus.has(n.id)
                if (n.kind === "python") {
                    const data: PythonNodeData = {
                        name: pyNames.get(n.id) ?? n.id,
                        selected,
                        dim,
                        fromParent: toPosition[sides.fromParent],
                    }
                    return { id: n.id, type: "python", position: { x: n.x, y: n.y }, data, style: { width: n.width, height: n.height } }
                }
                const node = byId.get(n.id) as SystemNode
                const match = query !== "" && (
                    node.name.toLowerCase().includes(query)
                    || node.parameters.some((p) => p.name.toLowerCase() === query || p.label.toLowerCase().includes(query))
                )
                const data: ModelNodeData = {
                    node,
                    isRoot: n.id === graph.root,
                    selected,
                    dim,
                    match,
                    toChildren: toPosition[sides.toChildren],
                    fromParent: toPosition[sides.fromParent],
                }
                return { id: n.id, type: "model", position: { x: n.x, y: n.y }, data, style: { width: n.width, height: n.height } }
            }),
        [layout.nodes, selection, focus, byId, pyNames, sides.toChildren, sides.fromParent, graph.root, query],
    )

    const showLabels = zoom >= 0.6
    const edges: Edge[] = useMemo(
        () =>
            layout.edges.map((e) => {
                const active =
                    (selection?.type === "edge" && selection.parent === e.parent && selection.child === e.child)
                    || (selection?.type === "node" && (selection.id === e.parent || selection.id === e.child))
                const dim = focus !== null && !active
                return {
                    id: e.id,
                    source: e.parent,
                    target: e.child,
                    // Data flows from the imported file up to the importer.
                    markerStart: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
                    style: edgeStyle(e.kind, active, dim),
                    label: showLabels ? edgeLabel(e) : undefined,
                    labelStyle: { fill: "var(--color-fg-muted)", fontSize: 11, opacity: dim ? 0.25 : 1 },
                    labelBgStyle: { fill: "var(--color-bg)", opacity: dim ? 0.25 : 1 },
                    interactionWidth: 24,
                    data: e,
                }
            }),
        [layout.edges, selection, focus, showLabels],
    )

    const onNodeClick = useCallback(
        (_: React.MouseEvent, n: Node) => setSelection({ type: "node", id: n.id }),
        [setSelection],
    )
    const onNodeDoubleClick = useCallback((_: React.MouseEvent, n: Node) => {
        const path = n.id.startsWith(PYTHON_ID_PREFIX) ? n.id.slice(PYTHON_ID_PREFIX.length) : n.id
        getVsCodeApi().postMessage({ type: "openFile", path })
    }, [])
    const onEdgeClick = useCallback(
        (_: React.MouseEvent, e: Edge) => setSelection({ type: "edge", parent: e.source, child: e.target }),
        [setSelection],
    )

    return (
        <Shell>
            <Canvas>
                <Bar>
                    <label title="Where the root model sits">
                        Root
                        <select
                            value={orientation}
                            onChange={(ev) => setOrientation(ev.target.value as SystemOrientation)}
                        >
                            <option value="TB">top</option>
                            <option value="BT">bottom</option>
                            <option value="LR">left</option>
                            <option value="RL">right</option>
                        </select>
                    </label>
                    <label>
                        <input
                            type="checkbox"
                            checked={showPython}
                            onChange={(ev) => setShowPython(ev.target.checked)}
                            disabled={graph.python_files.length === 0}
                        />
                        Python files
                    </label>
                    <input
                        type="search"
                        placeholder="Find file or parameter"
                        value={search}
                        onChange={(ev) => setSearch(ev.target.value)}
                    />
                    <Legend>
                        <span>submodel</span>
                        <span style={{ "--line-style": "dashed" } as React.CSSProperties}>reference</span>
                        <span style={{ "--line-style": "dotted" } as React.CSSProperties}>alias / python</span>
                    </Legend>
                </Bar>
                <ReactFlow
                    nodes={nodes}
                    edges={edges}
                    nodeTypes={nodeTypes}
                    onNodeClick={onNodeClick}
                    onNodeDoubleClick={onNodeDoubleClick}
                    onEdgeClick={onEdgeClick}
                    onPaneClick={() => setSelection(null)}
                    onMove={(_, viewport) => setZoom(viewport.zoom)}
                    nodesDraggable={false}
                    nodesConnectable={false}
                    elementsSelectable={false}
                    fitView
                    minZoom={0.1}
                    maxZoom={3}
                    proOptions={{ hideAttribution: true }}
                >
                    <Background variant={BackgroundVariant.Dots} gap={20} size={1} />
                    <Controls showInteractive={false} />
                    <MiniMap
                        pannable
                        zoomable
                        style={{ background: "var(--color-bg)", border: "1px solid var(--color-border)" }}
                        nodeColor="var(--color-fg-faint, #888)"
                        maskColor="rgba(128, 128, 128, 0.15)"
                    />
                </ReactFlow>
            </Canvas>
            <Side>
                <SidePanel graph={graph} />
            </Side>
        </Shell>
    )
}

// ── Side panel ───────────────────────────────────────────────────────────────

function SidePanel({ graph }: { graph: SystemGraph }) {
    const selection = useAtomValue(systemSelectionAtom)
    if (selection?.type === "edge") {
        const edge = graph.edges.find((e) => e.parent === selection.parent && e.child === selection.child)
        if (edge) return <EdgeDetails graph={graph} edge={edge} />
        return <PythonEdgeDetails graph={graph} parent={selection.parent} child={selection.child} />
    }
    if (selection?.type === "node") {
        const node = graph.nodes.find((n) => n.id === selection.id)
        if (node) return <NodeDetails graph={graph} node={node} />
        const py = graph.python_files.find((p) => PYTHON_ID_PREFIX + p.id === selection.id)
        if (py) {
            return (
                <>
                    <h3>{py.name}.py</h3>
                    <Muted><code>{py.id}</code></Muted>
                    <h4>Imported by</h4>
                    <ul>{py.imported_by.map((m) => <li key={m}>{nameOf(graph, m)}</li>)}</ul>
                </>
            )
        }
    }
    return <Overview graph={graph} />
}

function nameOf(graph: SystemGraph, id: string): string {
    return graph.nodes.find((n) => n.id === id)?.name ?? id
}

function openFile(path: string) {
    getVsCodeApi().postMessage({ type: "openFile", path })
}

function Overview({ graph }: { graph: SystemGraph }) {
    const root = graph.nodes.find((n) => n.id === graph.root)
    return (
        <>
            <h3>{root?.name ?? "System"}</h3>
            <Muted>
                {graph.nodes.length} files, {graph.edges.length} links
                {graph.python_files.length > 0 && `, ${graph.python_files.length} Python files`}.
            </Muted>
            <Muted>
                Click a box to see its parameters, or a line to see which values flow across it.
                Double-click a box to open the file.
            </Muted>
            {root && <ParamGroups node={root} />}
        </>
    )
}

function NodeDetails({ graph, node }: { graph: SystemGraph; node: SystemNode }) {
    const parents = graph.edges.filter((e) => e.child === node.id)
    const children = graph.edges.filter((e) => e.parent === node.id)
    return (
        <>
            <h3>
                {node.name} <button onClick={() => openFile(node.id)}>Open file</button>
            </h3>
            <Muted><code>{node.id}</code></Muted>
            {node.instance_count > 1 && (
                <Muted>Used {node.instance_count} times in this system. Values shown are from the first instance.</Muted>
            )}
            {node.tests_total > 0 && <Muted>{node.tests_passed} of {node.tests_total} tests pass.</Muted>}
            {parents.length > 0 && (
                <>
                    <h4>Used by</h4>
                    <ul>{parents.map((e) => <li key={e.parent}>{nameOf(graph, e.parent)} <code>({e.links.map((l) => l.alias).join(", ")})</code></li>)}</ul>
                </>
            )}
            {children.length > 0 && (
                <>
                    <h4>Uses</h4>
                    <ul>{children.map((e) => <li key={e.child}>{nameOf(graph, e.child)} <Tag>{e.kind}</Tag></li>)}</ul>
                </>
            )}
            <ParamGroups node={node} />
        </>
    )
}

function ParamGroups({ node }: { node: SystemNode }) {
    const exported = node.parameters.filter((p) => p.is_exported)
    const imported = node.parameters.filter((p) => p.is_imported && !p.is_exported)
    const rest = node.parameters.filter((p) => !p.is_exported && !p.is_imported)
    return (
        <>
            {exported.length > 0 && <ParamTable title="Exported (read by parent files)" params={exported} />}
            {imported.length > 0 && <ParamTable title="Imported (computed from other files)" params={imported} />}
            {rest.length > 0 && <ParamTable title="Other parameters" params={rest} />}
        </>
    )
}

function ParamTable({ title, params }: { title: string; params: SystemParameter[] }) {
    return (
        <>
            <h4>{title}</h4>
            <table>
                <tbody>
                    {params.map((p) => (
                        <tr key={p.name}>
                            <td>
                                {p.label} <code>{p.name}</code>
                                {p.print_level === "performance" && <Tag>$</Tag>}
                                {p.is_independent && <Tag title="Written directly as a value">input</Tag>}
                            </td>
                            <td className="v"><ValueDisplay value={p.value} /></td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </>
    )
}

function EdgeDetails({ graph, edge }: { graph: SystemGraph; edge: SystemEdge }) {
    return (
        <>
            <h3>{nameOf(graph, edge.child)} → {nameOf(graph, edge.parent)}</h3>
            <Muted>Values that {nameOf(graph, edge.parent)} reads from {nameOf(graph, edge.child)}.</Muted>
            {edge.links.map((link) => (
                <div key={link.alias}>
                    <h4>
                        <code>{link.kind} {nameOf(graph, edge.child)} as {link.alias}</code>
                    </h4>
                    {link.values.length === 0 ? (
                        <Muted>No values are read directly through this alias.</Muted>
                    ) : (
                        <table>
                            <tbody>
                                {link.values.map((v) => (
                                    <tr key={v.name}>
                                        <td>
                                            {v.label} <code>{v.name}.{link.alias}</code>
                                            <br />
                                            <Muted as="span">used by {v.used_by.join(", ")}</Muted>
                                        </td>
                                        <td className="v"><ValueDisplay value={v.value} /></td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    )}
                </div>
            ))}
        </>
    )
}

function PythonEdgeDetails({ graph, parent, child }: { graph: SystemGraph; parent: string; child: string }) {
    const py = graph.python_files.find((p) => PYTHON_ID_PREFIX + p.id === child)
    return (
        <>
            <h3>{nameOf(graph, parent)} imports {py ? `${py.name}.py` : "a Python file"}</h3>
            <Muted>Python functions are called from parameter equations in {nameOf(graph, parent)}.</Muted>
        </>
    )
}

