/**
 * Messages between the extension host and the visualizer webview.
 */
import type { SystemGraph } from "oneil-ts-interfaces"

/** A what-if value for one parameter of one file, in the parameter's unit. */
export interface Override {
    /** Absolute path of the model file that declares the parameter. */
    file: string
    /** Parameter identifier. */
    parameter: string
    /** New value, in the parameter's own unit. */
    value: number
}

export type ToWebview =
    | { type: "loading" }
    /** The model as written, with no what-if changes. */
    | { type: "baseline"; file: string; data: SystemGraph }
    | { type: "baselineError"; file: string; message: string }
    /** Result of an `evaluate` request. */
    | { type: "evaluated"; requestId: number; data: SystemGraph | null; error: string | null }

export type FromWebview =
    | { type: "ready" }
    | { type: "refresh" }
    | { type: "evaluate"; requestId: number; overrides: Override[] }
    | { type: "openFile"; path: string }
