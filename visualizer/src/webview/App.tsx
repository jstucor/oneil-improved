/**
 * Root of the visualizer webview: holds the model as written (baseline),
 * the what-if overrides, and the re-evaluated model, and wires the tree view
 * to the side panel.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { SystemGraph } from "oneil-ts-interfaces"
import type { Override, ToWebview } from "../shared/messages"
import type { SystemOrientation } from "./layout"
import { SidePanel } from "./SidePanel"
import { SystemView, type Selection } from "./SystemView"
import { diffGraphs, paramKey, type Change } from "./values"
import { post, vscodeApi } from "./vscode"

interface Persisted {
    orientation: SystemOrientation
    showPython: boolean
    pinned: string[]
}

const EVAL_DEBOUNCE_MS = 150

export interface WhatIf {
    overrides: Map<string, Override>
    changes: Map<string, Change>
    pending: boolean
    error: string | null
    setOverride(file: string, parameter: string, value: number | null): void
    resetAll(): void
}

export function App() {
    const saved = (vscodeApi().getState() ?? {}) as Partial<Persisted>
    const [orientation, setOrientation] = useState<SystemOrientation>(saved.orientation ?? "TB")
    const [showPython, setShowPython] = useState(saved.showPython ?? false)
    const [pinned, setPinned] = useState<Set<string>>(new Set(saved.pinned ?? []))

    const [baseline, setBaseline] = useState<SystemGraph | null>(null)
    const [loadError, setLoadError] = useState<string | null>(null)
    const [loading, setLoading] = useState(true)
    const [current, setCurrent] = useState<SystemGraph | null>(null)
    const [overrides, setOverrides] = useState<Map<string, Override>>(new Map())
    const [pending, setPending] = useState(false)
    const [evalError, setEvalError] = useState<string | null>(null)
    const [selection, setSelection] = useState<Selection>(null)

    const requestId = useRef(0)
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
    const overridesRef = useRef(overrides)
    overridesRef.current = overrides

    useEffect(() => {
        vscodeApi().setState({ orientation, showPython, pinned: [...pinned] } satisfies Persisted)
    }, [orientation, showPython, pinned])

    const evaluate = useCallback((next: Map<string, Override>) => {
        clearTimeout(timer.current)
        if (next.size === 0) {
            requestId.current += 1
            setCurrent(null)
            setPending(false)
            setEvalError(null)
            return
        }
        setPending(true)
        timer.current = setTimeout(() => {
            requestId.current += 1
            post({ type: "evaluate", requestId: requestId.current, overrides: [...next.values()] })
        }, EVAL_DEBOUNCE_MS)
    }, [])

    useEffect(() => {
        const onMessage = (event: MessageEvent<ToWebview>) => {
            const msg = event.data
            switch (msg.type) {
                case "loading":
                    setLoading(true)
                    break
                case "baseline":
                    setLoading(false)
                    setLoadError(null)
                    setBaseline(msg.data)
                    // Files changed on disk: re-apply the what-if values.
                    evaluate(overridesRef.current)
                    break
                case "baselineError":
                    setLoading(false)
                    setLoadError(msg.message)
                    break
                case "evaluated":
                    if (msg.requestId !== requestId.current) break
                    setPending(false)
                    setEvalError(msg.error)
                    if (msg.data) setCurrent(msg.data)
                    break
            }
        }
        window.addEventListener("message", onMessage)
        post({ type: "ready" })
        return () => window.removeEventListener("message", onMessage)
    }, [evaluate])

    const whatIf: WhatIf = useMemo(() => {
        const changes = baseline && current && overrides.size > 0 ? diffGraphs(baseline, current) : new Map<string, Change>()
        return {
            overrides,
            changes,
            pending,
            error: evalError,
            setOverride(file, parameter, value) {
                const next = new Map(overrides)
                const key = paramKey(file, parameter)
                if (value === null) next.delete(key)
                else next.set(key, { file, parameter, value })
                setOverrides(next)
                evaluate(next)
            },
            resetAll() {
                setOverrides(new Map())
                evaluate(new Map())
            },
        }
    }, [baseline, current, overrides, pending, evalError, evaluate])

    const togglePin = useCallback((key: string) => {
        setPinned((old) => {
            const next = new Set(old)
            if (next.has(key)) next.delete(key)
            else next.add(key)
            return next
        })
    }, [])

    if (!baseline) {
        return (
            <div className="status">
                {loadError ? <pre className="error">{loadError}</pre> : loading ? "Evaluating the model…" : "No model loaded."}
            </div>
        )
    }

    // Keep showing the last good what-if result while a new one is computed.
    const shown = overrides.size > 0 && current ? current : baseline

    return (
        <div className="app">
            <SystemView
                graph={shown}
                changes={whatIf.changes}
                selection={selection}
                setSelection={setSelection}
                orientation={orientation}
                setOrientation={setOrientation}
                showPython={showPython}
                setShowPython={setShowPython}
                onRefresh={() => post({ type: "refresh" })}
            />
            <SidePanel
                graph={shown}
                baseline={baseline}
                selection={selection}
                whatIf={whatIf}
                pinned={pinned}
                togglePin={togglePin}
                loadError={loadError}
            />
        </div>
    )
}
