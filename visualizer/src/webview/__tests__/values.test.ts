import { describe, it, expect } from "vitest"
import type { SystemGraph, SystemParameter } from "oneil-ts-interfaces"
import { changeText, diffGraphs, fmtNum, limitViolation, sliderSpec } from "../values"

const num = (value: number) => ({ type: "number" as const, value, max: null })
const watts = (value: number) => ({ type: "measured_number" as const, value, max: null, unit: "W" })

function param(over: Partial<SystemParameter>): SystemParameter {
    return {
        name: "x",
        label: "X",
        value: num(1),
        print_level: "none",
        is_independent: true,
        is_exported: false,
        is_imported: false,
        limits: { type: "default" },
        ...over,
    }
}

describe("sliderSpec", () => {
    it("spans the declared min to max", () => {
        const p = param({ value: num(0.3), limits: { type: "range", min: num(0), max: num(1) } })
        expect(sliderSpec(p)).toEqual({ kind: "range", min: 0, max: 1, openEnded: false })
    })
    it("uses 0 to ten times the value when no limits are declared", () => {
        expect(sliderSpec(param({ value: watts(180) }))).toEqual({ kind: "range", min: 0, max: 1800, openEnded: true })
    })
    it("lists discrete values", () => {
        const p = param({ value: num(2), limits: { type: "discrete", values: [num(1), num(2), num(4)] } })
        expect(sliderSpec(p)).toEqual({ kind: "discrete", values: [1, 2, 4] })
    })
    it("refuses calculated values and ranges", () => {
        expect(sliderSpec(param({ is_independent: false }))).toBeNull()
        expect(sliderSpec(param({ value: { type: "number", value: 1, max: 2 } }))).toBeNull()
    })
})

describe("limitViolation", () => {
    const p = param({ value: num(0.3), limits: { type: "range", min: num(0), max: num(1) } })
    it("rejects values outside the limits", () => {
        expect(limitViolation(p, 1.5)).toMatch(/maximum/)
        expect(limitViolation(p, -0.1)).toMatch(/minimum/)
        expect(limitViolation(p, 0.5)).toBeNull()
    })
    it("applies Oneil's default (0, inf)", () => {
        expect(limitViolation(param({}), -1)).toMatch(/0 or more/)
        expect(limitViolation(param({}), 1e9)).toBeNull()
    })
})

describe("diffGraphs", () => {
    const graph = (p: number, q: number): SystemGraph => ({
        root: "/a.on",
        nodes: [{
            id: "/a.on", name: "a", depth: 0, instance_count: 1, note: null, tests_total: 0, tests_passed: 0,
            parameters: [param({ name: "p", value: watts(p) }), param({ name: "q", value: watts(q) })],
        }],
        edges: [],
        python_files: [],
    })
    it("reports only changed values", () => {
        const changes = diffGraphs(graph(300, 5), graph(391.62, 5))
        expect([...changes.keys()]).toEqual(["/a.on::p"])
        expect(changeText(changes.get("/a.on::p")!)).toBe("300 W → 391.6 W (+30.54%)")
    })
})

describe("fmtNum", () => {
    it("keeps 4 significant figures", () => {
        expect(fmtNum(391.62)).toBe("391.6")
        expect(fmtNum(1.380649e-23)).toBe("1.381e-23")
        expect(fmtNum(Infinity)).toBe("∞")
    })
})
