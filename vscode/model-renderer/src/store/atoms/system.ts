/**
 * System view state: the file-level system graph, layout orientation, and
 * the current selection (a file node or an edge between two files).
 */

import { atom } from "jotai"
import { atomWithStorage } from "jotai/utils"
import type { SystemGraph } from "../../types/system"

/** Where the root model sits: top, bottom, left, or right of the screen. */
export type SystemOrientation = "TB" | "BT" | "LR" | "RL"

export type SystemGraphState =
    | { status: "empty" }
    | { status: "ready"; data: SystemGraph }
    | { status: "error"; message: string }

/** Latest system graph from the language server. */
export const systemGraphAtom = atom<SystemGraphState>({ status: "empty" })

/** Layout direction, persisted across sessions. */
export const systemOrientationAtom = atomWithStorage<SystemOrientation>(
    "oneil.systemOrientation",
    "TB",
)

/** Whether imported Python files are drawn as nodes. */
export const showPythonFilesAtom = atomWithStorage("oneil.systemShowPython", false)

export type SystemSelection =
    | { type: "node"; id: string }
    | { type: "edge"; parent: string; child: string }
    | null

/** The node or edge whose details are shown in the side panel. */
export const systemSelectionAtom = atom<SystemSelection>(null)
