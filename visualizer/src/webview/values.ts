/**
 * Pure helpers for values, slider ranges and what-if differences.
 * No React here, so these are unit-tested in Node.
 */
import type { EvaluatedValue, SystemGraph, SystemParameter } from "oneil-ts-interfaces"

type Float = number | { float_special: "NAN" | "INFINITY" | "NEGATIVE_INFINITY" }

/** Converts the wire float format to a JS number. */
export function toNumber(f: Float): number {
    if (typeof f === "number") return f
    switch (f.float_special) {
        case "INFINITY":
            return Infinity
        case "NEGATIVE_INFINITY":
            return -Infinity
        case "NAN":
            return NaN
    }
}

/** Formats to 4 significant figures, trimming trailing zeros. */
export function fmtNum(n: number): string {
    if (!Number.isFinite(n)) return Number.isNaN(n) ? "NaN" : n > 0 ? "∞" : "−∞"
    if (n === 0) return "0"
    const abs = Math.abs(n)
    if (abs >= 1e6 || abs < 1e-3) return n.toExponential(3).replace(/\.?0+e/, "e")
    return String(Number(n.toPrecision(4)))
}

export function valueText(v: EvaluatedValue): string {
    switch (v.type) {
        case "boolean":
            return String(v.value)
        case "string":
            return `“${v.value}”`
        case "number":
        case "measured_number": {
            const unit = v.type === "measured_number" && v.unit !== "1" ? ` ${v.unit}` : ""
            const lo = fmtNum(toNumber(v.value))
            return v.max !== null ? `[${lo}, ${fmtNum(toNumber(v.max))}]${unit}` : `${lo}${unit}`
        }
    }
}

export function unitOf(v: EvaluatedValue): string {
    return v.type === "measured_number" && v.unit !== "1" ? v.unit : ""
}

/** The value as one number, or null for booleans, strings and ranges. */
export function scalarOf(v: EvaluatedValue): number | null {
    if (v.type !== "number" && v.type !== "measured_number") return null
    if (v.max !== null) return null
    return toNumber(v.value)
}

export type SliderSpec =
    | { kind: "range"; min: number; max: number; openEnded: boolean }
    | { kind: "discrete"; values: number[] }

/**
 * Slider span for a value written directly in the model, from its Oneil
 * limits. `null` when the parameter cannot be slid (calculated, not a
 * number, or a min–max range value).
 *
 * Parameters without declared limits are limited to (0, inf) by Oneil. The
 * slider then spans 0 to ten times the current value; any non-negative
 * number can still be typed.
 */
export function sliderSpec(p: SystemParameter): SliderSpec | null {
    if (!p.is_independent) return null
    const current = scalarOf(p.value)
    if (current === null) return null
    switch (p.limits.type) {
        case "range": {
            const min = scalarOf(p.limits.min)
            const max = scalarOf(p.limits.max)
            if (min === null || max === null) return null
            if (Number.isFinite(min) && Number.isFinite(max)) {
                return { kind: "range", min, max, openEnded: false }
            }
            const lo = Number.isFinite(min) ? min : Math.min(0, current) - Math.abs(current) * 10 - 1
            const hi = Number.isFinite(max) ? max : Math.max(Math.abs(current) * 10, lo + 1)
            return { kind: "range", min: lo, max: hi, openEnded: true }
        }
        case "discrete": {
            const values = p.limits.values.map(scalarOf)
            if (values.some((v) => v === null)) return null
            return { kind: "discrete", values: values as number[] }
        }
        case "default":
            return { kind: "range", min: 0, max: current > 0 ? current * 10 : 1, openEnded: true }
    }
}

/** Why `value` is not allowed for `p`, or null when it is allowed. */
export function limitViolation(p: SystemParameter, value: number): string | null {
    if (!Number.isFinite(value)) return "Enter a finite number."
    switch (p.limits.type) {
        case "default":
            return value < 0 ? "Must be 0 or more (Oneil's default limits are 0 to ∞)." : null
        case "range": {
            const min = scalarOf(p.limits.min) ?? -Infinity
            const max = scalarOf(p.limits.max) ?? Infinity
            if (value < min) return `Below the minimum of ${fmtNum(min)}.`
            if (value > max) return `Above the maximum of ${fmtNum(max)}.`
            return null
        }
        case "discrete": {
            const allowed = p.limits.values.map(scalarOf)
            return allowed.includes(value) ? null : `Must be one of ${allowed.map((v) => fmtNum(v ?? NaN)).join(", ")}.`
        }
    }
}

export function paramKey(file: string, name: string): string {
    return `${file}::${name}`
}

export interface Change {
    before: EvaluatedValue
    after: EvaluatedValue
}

/** Every parameter whose value differs between the two graphs. */
export function diffGraphs(baseline: SystemGraph, current: SystemGraph): Map<string, Change> {
    const before = new Map<string, EvaluatedValue>()
    for (const n of baseline.nodes) {
        for (const p of n.parameters) before.set(paramKey(n.id, p.name), p.value)
    }
    const changes = new Map<string, Change>()
    for (const n of current.nodes) {
        for (const p of n.parameters) {
            const key = paramKey(n.id, p.name)
            const old = before.get(key)
            if (old && !sameValue(old, p.value)) changes.set(key, { before: old, after: p.value })
        }
    }
    return changes
}

function sameValue(a: EvaluatedValue, b: EvaluatedValue): boolean {
    return JSON.stringify(a) === JSON.stringify(b)
}

/** "300 W → 391.6 W (+30.5%)" */
export function changeText(change: Change): string {
    const a = scalarOf(change.before)
    const b = scalarOf(change.after)
    const pct = a !== null && b !== null && a !== 0 ? ` (${b >= a ? "+" : ""}${fmtNum(((b - a) / Math.abs(a)) * 100)}%)` : ""
    return `${valueText(change.before)} → ${valueText(change.after)}${pct}`
}
