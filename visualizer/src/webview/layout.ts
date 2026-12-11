/**
 * Pure layout for the System view: positions one box per model file (and,
 * optionally, per imported Python file) in a layered tree with the root model
 * at the chosen side of the screen.
 *
 * No React or ReactFlow rendering here so it can be unit-tested in Node.
 */
import dagre from "@dagrejs/dagre"
import type { LinkKind, SystemGraph } from "oneil-ts-interfaces"

/** Where the root model sits: top, bottom, left, or right of the screen. */
export type SystemOrientation = "TB" | "BT" | "LR" | "RL"

export const SYSTEM_NODE_W = 240
export const SYSTEM_NODE_H = 58
export const PYTHON_NODE_W = 160
export const PYTHON_NODE_H = 40

/** Node id prefix for Python files, so they can never collide with models. */
export const PYTHON_ID_PREFIX = "py:"

export interface LayoutNode {
    id: string
    kind: "model" | "python"
    x: number
    y: number
    width: number
    height: number
}

export interface LayoutEdge {
    id: string
    /** Importing file (closer to the root). */
    parent: string
    /** Imported file. */
    child: string
    kind: LinkKind | "python"
    /** Number of distinct values read across this edge. */
    valueCount: number
    /** Aliases behind this edge, e.g. `["rover_a", "rover_b"]`. */
    aliases: string[]
}

export interface SystemLayout {
    nodes: LayoutNode[]
    edges: LayoutEdge[]
}

export function edgeId(parent: string, child: string): string {
    return `${parent}=>${child}`
}

/** Lays out the graph. Positions are top-left corners, as ReactFlow expects. */
export function layoutSystem(
    graph: SystemGraph,
    orientation: SystemOrientation,
    showPython: boolean,
): SystemLayout {
    const g = new dagre.graphlib.Graph()
    g.setGraph({ rankdir: orientation, nodesep: 40, ranksep: 90, marginx: 20, marginy: 20 })
    g.setDefaultEdgeLabel(() => ({}))

    const nodes: Omit<LayoutNode, "x" | "y">[] = graph.nodes.map((n) => ({
        id: n.id,
        kind: "model",
        width: SYSTEM_NODE_W,
        height: SYSTEM_NODE_H,
    }))

    const edges: LayoutEdge[] = graph.edges.map((e) => ({
        id: edgeId(e.parent, e.child),
        parent: e.parent,
        child: e.child,
        kind: e.kind,
        valueCount: new Set(e.links.flatMap((l) => l.values.map((v) => v.name))).size,
        aliases: e.links.map((l) => l.alias),
    }))

    if (showPython) {
        for (const py of graph.python_files) {
            const id = PYTHON_ID_PREFIX + py.id
            nodes.push({ id, kind: "python", width: PYTHON_NODE_W, height: PYTHON_NODE_H })
            for (const parent of py.imported_by) {
                edges.push({
                    id: edgeId(parent, id),
                    parent,
                    child: id,
                    kind: "python",
                    valueCount: 0,
                    aliases: [],
                })
            }
        }
    }

    for (const n of nodes) g.setNode(n.id, { width: n.width, height: n.height })
    for (const e of edges) g.setEdge(e.parent, e.child)

    dagre.layout(g)

    return {
        nodes: nodes.map((n) => {
            const pos = g.node(n.id)
            return { ...n, x: pos.x - n.width / 2, y: pos.y - n.height / 2 }
        }),
        edges,
    }
}

/** Which side of a box edges leave from (toward children) and arrive at. */
export function handleSides(orientation: SystemOrientation): {
    toChildren: "top" | "bottom" | "left" | "right"
    fromParent: "top" | "bottom" | "left" | "right"
} {
    switch (orientation) {
        case "TB":
            return { toChildren: "bottom", fromParent: "top" }
        case "BT":
            return { toChildren: "top", fromParent: "bottom" }
        case "LR":
            return { toChildren: "right", fromParent: "left" }
        case "RL":
            return { toChildren: "left", fromParent: "right" }
    }
}
