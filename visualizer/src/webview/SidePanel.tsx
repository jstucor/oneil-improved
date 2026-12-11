/**
 * Right-hand panel: what-if changes, watched parameters, and details of the
 * selected file or line. Values written directly in a model can be slid
 * within their Oneil limits; changed values are highlighted, and hovering
 * one shows how much it moved.
 */
import { useEffect, useState } from "react"
import type { SystemEdge, SystemGraph, SystemNode, SystemParameter } from "oneil-ts-interfaces"
import type { WhatIf } from "./App"
import { PYTHON_ID_PREFIX } from "./layout"
import type { Selection } from "./SystemView"
import {
    changeText,
    fmtNum,
    limitViolation,
    paramKey,
    scalarOf,
    sliderSpec,
    unitOf,
    valueText,
    type SliderSpec,
} from "./values"
import { post } from "./vscode"

interface Props {
    graph: SystemGraph
    baseline: SystemGraph
    selection: Selection
    whatIf: WhatIf
    pinned: Set<string>
    togglePin(key: string): void
    loadError: string | null
}

export function SidePanel(props: Props) {
    const { graph, selection, whatIf, loadError } = props
    return (
        <aside className="side">
            {loadError && (
                <div className="banner error">
                    <strong>The model has errors on disk.</strong> Showing the last good result.
                    <pre>{loadError}</pre>
                </div>
            )}
            <WhatIfBox {...props} />
            <Watched {...props} />
            {selection?.type === "edge" ? (
                <EdgeDetails {...props} edge={graph.edges.find((e) => e.parent === selection.parent && e.child === selection.child)} />
            ) : selection?.type === "node" ? (
                <NodeOrPython {...props} id={selection.id} />
            ) : (
                <Overview {...props} />
            )}
            {whatIf.overrides.size === 0 && (
                <p className="muted small">
                    Click a value marked <span className="tag">input</span> to slide it within its Oneil limits.
                    What-if values are never written to your files.
                </p>
            )}
        </aside>
    )
}

// ── What-if summary ──────────────────────────────────────────────────────────

function WhatIfBox({ baseline, whatIf }: Props) {
    if (whatIf.overrides.size === 0) return null
    return (
        <section className="whatif">
            <h4>
                What-if values ({whatIf.overrides.size})
                {whatIf.pending && <span className="muted"> · evaluating…</span>}
                <button className="link" onClick={whatIf.resetAll}>Reset all</button>
            </h4>
            {whatIf.error && <pre className="error">{whatIf.error}</pre>}
            <table>
                <tbody>
                    {[...whatIf.overrides.values()].map((o) => {
                        const node = baseline.nodes.find((n) => n.id === o.file)
                        const p = node?.parameters.find((q) => q.name === o.parameter)
                        return (
                            <tr key={paramKey(o.file, o.parameter)}>
                                <td>
                                    {p?.label ?? o.parameter} <code>{o.parameter}</code>
                                    <span className="muted"> in {node?.name ?? o.file}</span>
                                </td>
                                <td className="v">
                                    {p ? valueText(p.value) : ""} → {fmtNum(o.value)} {p ? unitOf(p.value) : ""}
                                </td>
                                <td>
                                    <button className="link" title="Back to the model's value" onClick={() => whatIf.setOverride(o.file, o.parameter, null)}>×</button>
                                </td>
                            </tr>
                        )
                    })}
                </tbody>
            </table>
            <p className="muted small">
                {whatIf.changes.size} value{whatIf.changes.size === 1 ? "" : "s"} changed across{" "}
                {new Set([...whatIf.changes.keys()].map((k) => k.split("::")[0])).size} files.
            </p>
        </section>
    )
}

// ── Watched parameters ───────────────────────────────────────────────────────

function Watched({ graph, pinned, togglePin, whatIf }: Props) {
    if (pinned.size === 0) return null
    const rows: { key: string; node: SystemNode; p: SystemParameter }[] = []
    for (const key of pinned) {
        const [file, name] = key.split("::")
        const node = graph.nodes.find((n) => n.id === file)
        const p = node?.parameters.find((q) => q.name === name)
        if (node && p) rows.push({ key, node, p })
    }
    return (
        <section>
            <h4>Watched</h4>
            <table>
                <tbody>
                    {rows.map(({ key, node, p }) => {
                        const change = whatIf.changes.get(key)
                        return (
                            <tr key={key}>
                                <td>
                                    {p.label} <span className="muted">in {node.name}</span>
                                </td>
                                <td className={change ? "v changed" : "v"} title={change ? changeText(change) : undefined}>
                                    {valueText(p.value)}
                                    {change && <div className="delta">{deltaText(change)}</div>}
                                </td>
                                <td><button className="link" title="Stop watching" onClick={() => togglePin(key)}>×</button></td>
                            </tr>
                        )
                    })}
                </tbody>
            </table>
        </section>
    )
}

function deltaText(change: { before: SystemParameter["value"]; after: SystemParameter["value"] }): string {
    const a = scalarOf(change.before)
    const b = scalarOf(change.after)
    if (a === null || b === null) return `was ${valueText(change.before)}`
    const pct = a !== 0 ? ` (${b >= a ? "+" : ""}${fmtNum(((b - a) / Math.abs(a)) * 100)}%)` : ""
    return `was ${valueText(change.before)}${pct}`
}

// ── Details ──────────────────────────────────────────────────────────────────

function nameOf(graph: SystemGraph, id: string): string {
    return graph.nodes.find((n) => n.id === id)?.name ?? id
}

function Overview(props: Props) {
    const { graph } = props
    const root = graph.nodes.find((n) => n.id === graph.root)
    return (
        <>
            <h3>{root?.name ?? "System"}</h3>
            <p className="muted">
                {graph.nodes.length} files, {graph.edges.length} links
                {graph.python_files.length > 0 && `, ${graph.python_files.length} Python files`}. Click a box to see
                its parameters, or a line to see which values flow across it. Double-click a box to open the file.
            </p>
            {root && <ParamGroups {...props} node={root} />}
        </>
    )
}

function NodeOrPython(props: Props & { id: string }) {
    const { graph, id } = props
    const node = graph.nodes.find((n) => n.id === id)
    if (node) return <NodeDetails {...props} node={node} />
    const py = graph.python_files.find((p) => PYTHON_ID_PREFIX + p.id === id)
    if (!py) return null
    return (
        <>
            <h3>{py.name}.py</h3>
            <p className="muted"><code>{py.id}</code></p>
            <h4>Imported by</h4>
            <ul>{py.imported_by.map((m) => <li key={m}>{nameOf(graph, m)}</li>)}</ul>
        </>
    )
}

function NodeDetails(props: Props & { node: SystemNode }) {
    const { graph, node } = props
    const parents = graph.edges.filter((e) => e.child === node.id)
    const children = graph.edges.filter((e) => e.parent === node.id)
    return (
        <>
            <h3>
                {node.name} <button onClick={() => post({ type: "openFile", path: node.id })}>Open file</button>
            </h3>
            <p className="muted"><code>{node.id}</code></p>
            {node.instance_count > 1 && (
                <p className="muted">
                    Used {node.instance_count} times in this system. Values are from the first use; a what-if value
                    applies to every use.
                </p>
            )}
            {node.tests_total > 0 && <p className="muted">{node.tests_passed} of {node.tests_total} tests pass.</p>}
            {parents.length > 0 && (
                <>
                    <h4>Used by</h4>
                    <ul>
                        {parents.map((e) => (
                            <li key={e.parent}>{nameOf(graph, e.parent)} <code>({e.links.map((l) => l.alias).join(", ")})</code></li>
                        ))}
                    </ul>
                </>
            )}
            {children.length > 0 && (
                <>
                    <h4>Uses</h4>
                    <ul>{children.map((e) => <li key={e.child}>{nameOf(graph, e.child)} <span className="tag">{e.kind}</span></li>)}</ul>
                </>
            )}
            <ParamGroups {...props} node={node} />
        </>
    )
}

function ParamGroups(props: Props & { node: SystemNode }) {
    const { node } = props
    const exported = node.parameters.filter((p) => p.is_exported)
    const imported = node.parameters.filter((p) => p.is_imported && !p.is_exported)
    const rest = node.parameters.filter((p) => !p.is_exported && !p.is_imported)
    return (
        <>
            {exported.length > 0 && <ParamTable {...props} title="Exported (read by parent files)" params={exported} />}
            {imported.length > 0 && <ParamTable {...props} title="Imported (computed from other files)" params={imported} />}
            {rest.length > 0 && <ParamTable {...props} title="Other parameters" params={rest} />}
        </>
    )
}

function ParamTable(props: Props & { node: SystemNode; title: string; params: SystemParameter[] }) {
    return (
        <>
            <h4>{props.title}</h4>
            <table>
                <tbody>
                    {props.params.map((p) => <ParamRow key={p.name} {...props} p={p} />)}
                </tbody>
            </table>
        </>
    )
}

function ParamRow(props: Props & { node: SystemNode; p: SystemParameter }) {
    const { node, p, whatIf, baseline, pinned, togglePin } = props
    const key = paramKey(node.id, p.name)
    const change = whatIf.changes.get(key)
    const override = whatIf.overrides.get(key)
    // Slider range and limits come from the model as written.
    const baseParam = baseline.nodes.find((n) => n.id === node.id)?.parameters.find((q) => q.name === p.name) ?? p
    const spec = sliderSpec(baseParam)
    const [open, setOpen] = useState(false)
    return (
        <>
            <tr className={spec ? "slidable" : undefined} onClick={spec ? () => setOpen((o) => !o) : undefined}>
                <td>
                    {p.label} <code>{p.name}</code>
                    {p.print_level === "performance" && <span className="tag">$</span>}
                    {spec && <span className="tag input" title="Written directly in the model: click to slide">input</span>}
                    {override && <span className="tag whatif-tag">what-if</span>}
                </td>
                <td className={change ? "v changed" : "v"} title={change ? changeText(change) : undefined}>
                    {valueText(p.value)}
                </td>
                <td>
                    <button
                        className={pinned.has(key) ? "link pinned" : "link"}
                        title={pinned.has(key) ? "Stop watching" : "Watch this value"}
                        onClick={(ev) => { ev.stopPropagation(); togglePin(key) }}
                    >
                        {pinned.has(key) ? "★" : "☆"}
                    </button>
                </td>
            </tr>
            {spec && open && (
                <tr>
                    <td colSpan={3}>
                        <SliderEditor
                            param={baseParam}
                            spec={spec}
                            value={override?.value ?? (scalarOf(baseParam.value) as number)}
                            isOverridden={override !== undefined}
                            onChange={(v) => whatIf.setOverride(node.id, p.name, v)}
                        />
                    </td>
                </tr>
            )}
        </>
    )
}

const SLIDER_STEPS = 1000

function SliderEditor(props: {
    param: SystemParameter
    spec: SliderSpec
    value: number
    isOverridden: boolean
    onChange(value: number | null): void
}) {
    const { param, spec, value, isOverridden, onChange } = props
    const unit = unitOf(param.value)
    const [text, setText] = useState(fmtNum(value))
    const [error, setError] = useState<string | null>(null)
    useEffect(() => { setText(fmtNum(value)) }, [value])

    const commitText = () => {
        const parsed = Number(text.trim())
        const problem = text.trim() === "" || Number.isNaN(parsed) ? "Enter a number." : limitViolation(param, parsed)
        setError(problem)
        if (!problem && parsed !== value) onChange(parsed)
    }

    return (
        <div className="slider" onClick={(ev) => ev.stopPropagation()}>
            {spec.kind === "range" ? (
                <>
                    <input
                        type="range"
                        min={0}
                        max={SLIDER_STEPS}
                        value={Math.round(((Math.min(Math.max(value, spec.min), spec.max) - spec.min) / (spec.max - spec.min)) * SLIDER_STEPS)}
                        onChange={(ev) => {
                            const v = spec.min + (Number(ev.target.value) / SLIDER_STEPS) * (spec.max - spec.min)
                            setError(null)
                            onChange(Number(v.toPrecision(6)))
                        }}
                    />
                    <div className="slider-scale muted small">
                        <span>{fmtNum(spec.min)}</span>
                        <span>{spec.openEnded ? `${fmtNum(spec.max)}+ (no upper limit)` : fmtNum(spec.max)}</span>
                    </div>
                </>
            ) : (
                <select value={value} onChange={(ev) => onChange(Number(ev.target.value))}>
                    {spec.values.map((v) => <option key={v} value={v}>{fmtNum(v)}</option>)}
                </select>
            )}
            <div className="slider-row">
                <input
                    className={error ? "num invalid" : "num"}
                    value={text}
                    onChange={(ev) => setText(ev.target.value)}
                    onKeyDown={(ev) => { if (ev.key === "Enter") commitText() }}
                    onBlur={commitText}
                    aria-label={`${param.label} value`}
                />
                <span className="muted">{unit}</span>
                {isOverridden && <button onClick={() => { setError(null); onChange(null) }}>Reset</button>}
            </div>
            {error && <div className="error small">{error}</div>}
        </div>
    )
}

// ── Edge details ─────────────────────────────────────────────────────────────

function EdgeDetails(props: Props & { edge: SystemEdge | undefined }) {
    const { graph, edge, whatIf } = props
    if (!edge) return null
    return (
        <>
            <h3>{nameOf(graph, edge.child)} → {nameOf(graph, edge.parent)}</h3>
            <p className="muted">Values that {nameOf(graph, edge.parent)} reads from {nameOf(graph, edge.child)}.</p>
            {edge.links.map((link) => (
                <div key={link.alias}>
                    <h4><code className="plain">{link.kind} {nameOf(graph, edge.child)} as {link.alias}</code></h4>
                    {link.values.length === 0 ? (
                        <p className="muted">No values are read directly through this alias.</p>
                    ) : (
                        <table>
                            <tbody>
                                {link.values.map((v) => {
                                    const change = whatIf.changes.get(paramKey(edge.child, v.name))
                                    return (
                                        <tr key={v.name}>
                                            <td>
                                                {v.label} <code>{v.name}.{link.alias}</code>
                                                <div className="muted small">used by {v.used_by.join(", ")}</div>
                                            </td>
                                            <td className={change ? "v changed" : "v"} title={change ? changeText(change) : undefined}>
                                                {valueText(v.value)}
                                            </td>
                                        </tr>
                                    )
                                })}
                            </tbody>
                        </table>
                    )}
                </div>
            ))}
        </>
    )
}
