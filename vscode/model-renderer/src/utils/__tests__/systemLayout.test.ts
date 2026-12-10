import { describe, it, expect } from "vitest"
import { edgeId, handleSides, layoutSystem, PYTHON_ID_PREFIX } from "../systemLayout"
import type { SystemGraph, SystemNode } from "../../types/system"

function node(id: string, depth: number): SystemNode {
    return {
        id,
        name: id,
        depth,
        instance_count: 1,
        note: null,
        parameters: [],
        tests_total: 0,
        tests_passed: 0,
    }
}

const value = { type: "number" as const, value: 1, max: null }

const graph: SystemGraph = {
    root: "mission",
    nodes: [node("mission", 0), node("rover", 1), node("constants", 1)],
    edges: [
        {
            parent: "mission",
            child: "rover",
            kind: "submodel",
            links: [
                { alias: "rover_a", kind: "submodel", values: [{ name: "m", label: "Mass", value, used_by: ["m_pl"] }] },
                { alias: "rover_b", kind: "submodel", values: [{ name: "m", label: "Mass", value, used_by: ["m_pl"] }] },
            ],
        },
        {
            parent: "mission",
            child: "constants",
            kind: "reference",
            links: [{ alias: "c", kind: "reference", values: [] }],
        },
    ],
    python_files: [{ id: "/x/helpers.py", name: "helpers", imported_by: ["rover"] }],
}

describe("layoutSystem", () => {
    it("draws one edge per file pair and counts distinct values", () => {
        const { edges } = layoutSystem(graph, "TB", false)
        expect(edges).toHaveLength(2)
        const rover = edges.find((e) => e.id === edgeId("mission", "rover"))
        expect(rover?.valueCount).toBe(1)
        expect(rover?.aliases).toEqual(["rover_a", "rover_b"])
    })

    it("puts the root above its children top-down and below them bottom-up", () => {
        const y = (o: "TB" | "BT", id: string) =>
            layoutSystem(graph, o, false).nodes.find((n) => n.id === id)?.y ?? NaN
        expect(y("TB", "mission")).toBeLessThan(y("TB", "rover"))
        expect(y("BT", "mission")).toBeGreaterThan(y("BT", "rover"))
    })

    it("puts the root left of its children left-to-right and right of them right-to-left", () => {
        const x = (o: "LR" | "RL", id: string) =>
            layoutSystem(graph, o, false).nodes.find((n) => n.id === id)?.x ?? NaN
        expect(x("LR", "mission")).toBeLessThan(x("LR", "rover"))
        expect(x("RL", "mission")).toBeGreaterThan(x("RL", "rover"))
    })

    it("adds Python files only when asked", () => {
        expect(layoutSystem(graph, "TB", false).nodes).toHaveLength(3)
        const withPy = layoutSystem(graph, "TB", true)
        expect(withPy.nodes.map((n) => n.id)).toContain(PYTHON_ID_PREFIX + "/x/helpers.py")
        expect(withPy.edges.filter((e) => e.kind === "python")).toHaveLength(1)
    })
})

describe("handleSides", () => {
    it("leaves toward children on the far side from the root", () => {
        expect(handleSides("TB")).toEqual({ toChildren: "bottom", fromParent: "top" })
        expect(handleSides("RL")).toEqual({ toChildren: "left", fromParent: "right" })
    })
})
