/**
 * The zoomable system tree: one box per model file, one line per pair of
 * files. Solid lines are `submodel`, dashed are `reference`, dotted are
 * extraction aliases and Python imports. Arrows point the way data flows,
 * toward the importing file.
 */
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
import type { SystemGraph, SystemNode } from "oneil-ts-interfaces"
import { handleSides, layoutSystem, PYTHON_ID_PREFIX, type LayoutEdge, type SystemOrientation } from "./layout"
import { paramKey, type Change } from "./values"
import { post } from "./vscode"

export type Selection =
    | { type: "node"; id: string }
    | { type: "edge"; parent: string; child: string }
    | null

interface Props {
    graph: SystemGraph
    changes: Map<string, Change>
    selection: Selection
    setSelection(s: Selection): void
    orientation: SystemOrientation
    setOrientation(o: SystemOrientation): void
    showPython: boolean
    setShowPython(v: boolean): void
    onRefresh(): void
}

interface ModelData {
    node: SystemNode
    isRoot: boolean
    selected: boolean
    dim: boolean
    match: boolean
    changed: number
    toChildren: Position
    fromParent: Position
}

interface PythonData {
    name: string
    selected: boolean
    dim: boolean
    fromParent: Position
}

const toPosition = { top: Position.Top, bottom: Position.Bottom, left: Position.Left, right: Position.Right }
const hiddenHandle = { opacity: 0, pointerEvents: "none" as const }

const ModelBox = memo(function ModelBox({ data }: NodeProps<ModelData>) {
    const { node } = data
    const exported = node.parameters.filter((p) => p.is_exported).length
    const imported = node.parameters.filter((p) => p.is_imported).length
    const failed = node.tests_total - node.tests_passed
    const cls = ["box", data.isRoot && "root", data.selected && "selected", data.match && "match", data.dim && "dim", data.changed > 0 && "changed"]
        .filter(Boolean)
        .join(" ")
    return (
        <div className={cls} title={node.id}>
            {!data.isRoot && <Handle type="target" position={data.fromParent} style={hiddenHandle} />}
            <div className="box-title">
                {node.name}
                {data.isRoot && <span className="tag">root</span>}
                {data.changed > 0 && <span className="tag changed-tag">{data.changed} changed</span>}
            </div>
            <div className="box-meta">
                <span>{node.parameters.length} params</span>
                {exported > 0 && <span>{exported} out</span>}
                {imported > 0 && <span>{imported} in</span>}
                {node.instance_count > 1 && <span>×{node.instance_count}</span>}
                {node.tests_total > 0 && (
                    <span className={failed > 0 ? "failed" : undefined}>
                        {node.tests_passed}/{node.tests_total} tests
                    </span>
                )}
            </div>
            <Handle type="source" position={data.toChildren} style={hiddenHandle} />
        </div>
    )
})

const PythonBox = memo(function PythonBox({ data }: NodeProps<PythonData>) {
    const cls = ["box", "python", data.selected && "selected", data.dim && "dim"].filter(Boolean).join(" ")
    return (
        <div className={cls}>
            <Handle type="target" position={data.fromParent} style={hiddenHandle} />
            {data.name}.py
        </div>
    )
})

const nodeTypes = { model: ModelBox, python: PythonBox }

function edgeStyle(kind: LayoutEdge["kind"], active: boolean, changed: boolean, dim: boolean): React.CSSProperties {
    const dash = kind === "submodel" ? undefined : kind === "reference" ? "8 5" : "2 4"
    const color = active ? "var(--accent)" : changed ? "var(--changed)" : "var(--muted)"
    return {
        stroke: color,
        strokeWidth: active || changed ? 3 : kind === "submodel" ? 2 : 1.5,
        strokeDasharray: dash,
        opacity: dim ? 0.25 : 1,
    }
}

function edgeLabel(e: LayoutEdge): string | undefined {
    if (e.kind === "python") return undefined
    const values = e.valueCount === 1 ? "1 value" : `${e.valueCount} values`
    return e.aliases.length > 1 ? `${values} · ${e.aliases.length} aliases` : values
}

export function SystemView(props: Props) {
    const { graph, changes, selection, setSelection, orientation, showPython } = props
    const [search, setSearch] = useState("")
    const [zoom, setZoom] = useState(1)

    const layout = useMemo(() => layoutSystem(graph, orientation, showPython), [graph, orientation, showPython])
    const sides = handleSides(orientation)
    const byId = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n])), [graph])
    const pyNames = useMemo(() => new Map(graph.python_files.map((p) => [PYTHON_ID_PREFIX + p.id, p.name])), [graph])

    // Edges whose values changed in the what-if, so the change can be traced.
    const changedEdges = useMemo(() => {
        const ids = new Set<string>()
        for (const e of graph.edges) {
            if (e.links.some((l) => l.values.some((v) => changes.has(paramKey(e.child, v.name))))) {
                ids.add(`${e.parent}=>${e.child}`)
            }
        }
        return ids
    }, [graph, changes])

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
                const style = { width: n.width, height: n.height }
                if (n.kind === "python") {
                    const data: PythonData = { name: pyNames.get(n.id) ?? n.id, selected, dim, fromParent: toPosition[sides.fromParent] }
                    return { id: n.id, type: "python", position: { x: n.x, y: n.y }, data, style }
                }
                const node = byId.get(n.id) as SystemNode
                const match = query !== "" && (
                    node.name.toLowerCase().includes(query)
                    || node.parameters.some((p) => p.name.toLowerCase() === query || p.label.toLowerCase().includes(query))
                )
                const changed = node.parameters.filter((p) => changes.has(paramKey(node.id, p.name))).length
                const data: ModelData = {
                    node,
                    isRoot: n.id === graph.root,
                    selected,
                    dim,
                    match,
                    changed,
                    toChildren: toPosition[sides.toChildren],
                    fromParent: toPosition[sides.fromParent],
                }
                return { id: n.id, type: "model", position: { x: n.x, y: n.y }, data, style }
            }),
        [layout.nodes, selection, focus, byId, pyNames, sides.toChildren, sides.fromParent, graph.root, query, changes],
    )

    const showLabels = zoom >= 0.6
    const edges: Edge[] = useMemo(
        () =>
            layout.edges.map((e) => {
                const active =
                    (selection?.type === "edge" && selection.parent === e.parent && selection.child === e.child)
                    || (selection?.type === "node" && (selection.id === e.parent || selection.id === e.child))
                const changed = changedEdges.has(e.id)
                const dim = focus !== null && !active
                return {
                    id: e.id,
                    source: e.parent,
                    target: e.child,
                    markerStart: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
                    style: edgeStyle(e.kind, active, changed, dim),
                    label: showLabels ? edgeLabel(e) : undefined,
                    labelStyle: { fill: "var(--muted)", fontSize: 11, opacity: dim ? 0.25 : 1 },
                    labelBgStyle: { fill: "var(--bg)", opacity: dim ? 0.25 : 1 },
                    interactionWidth: 24,
                }
            }),
        [layout.edges, selection, focus, showLabels, changedEdges],
    )

    const onNodeClick = useCallback((_: React.MouseEvent, n: Node) => setSelection({ type: "node", id: n.id }), [setSelection])
    const onNodeDoubleClick = useCallback((_: React.MouseEvent, n: Node) => {
        const path = n.id.startsWith(PYTHON_ID_PREFIX) ? n.id.slice(PYTHON_ID_PREFIX.length) : n.id
        post({ type: "openFile", path })
    }, [])
    const onEdgeClick = useCallback(
        (_: React.MouseEvent, e: Edge) => setSelection({ type: "edge", parent: e.source, child: e.target }),
        [setSelection],
    )

    return (
        <div className="canvas">
            <div className="toolbar">
                <label title="Where the root model sits">
                    Root
                    <select value={orientation} onChange={(ev) => props.setOrientation(ev.target.value as SystemOrientation)}>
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
                        onChange={(ev) => props.setShowPython(ev.target.checked)}
                        disabled={graph.python_files.length === 0}
                    />
                    Python files
                </label>
                <input type="search" placeholder="Find file or parameter" value={search} onChange={(ev) => setSearch(ev.target.value)} />
                <button onClick={props.onRefresh} title="Re-evaluate the model from disk">↻</button>
                <span className="legend">
                    <span>submodel</span>
                    <span className="dashed">reference</span>
                    <span className="dotted">alias / python</span>
                </span>
            </div>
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
                <MiniMap pannable zoomable nodeColor="var(--muted)" maskColor="rgba(128, 128, 128, 0.15)" />
            </ReactFlow>
        </div>
    )
}
