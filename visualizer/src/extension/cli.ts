/**
 * Runs `oneil display FILE --json [--set FILE:PARAM=VALUE ...]` and parses the
 * system graph it prints. Every evaluation is a fresh process, so results
 * always reflect the files on disk and nothing is ever written back.
 */
import { spawn, type ChildProcess } from "child_process"
import * as path from "path"
import * as vscode from "vscode"
import type { SystemGraph } from "oneil-ts-interfaces"
import type { Override } from "../shared/messages"

/** Resolves the CLI: our setting, the official extension's, ONEIL_PATH, PATH. */
export function resolveCliPath(): string {
    const own = vscode.workspace.getConfiguration("oneilVisualizer").get<string>("cliPath")
    if (own) return own
    const official = vscode.workspace.getConfiguration("oneil").get<string>("serverPath")
    if (official) return official
    return process.env.ONEIL_PATH || "oneil"
}

export function displayArgs(file: string, overrides: Override[]): string[] {
    const args = ["display", file, "--json", "--no-colors"]
    for (const o of overrides) {
        args.push("--set", `${o.file}:${o.parameter}=${o.value}`)
    }
    return args
}

export interface RunHandle {
    result: Promise<SystemGraph>
    cancel(): void
}

/** Starts one evaluation. `cancel` kills the process and rejects quietly. */
export function runDisplay(file: string, overrides: Override[]): RunHandle {
    let child: ChildProcess | undefined
    let cancelled = false
    const result = new Promise<SystemGraph>((resolve, reject) => {
        const cli = resolveCliPath()
        child = spawn(cli, displayArgs(file, overrides), {
            cwd: path.dirname(file),
            env: { ...process.env, MPLBACKEND: process.env.MPLBACKEND ?? "Agg" },
        })
        let stdout = ""
        let stderr = ""
        child.stdout?.on("data", (d: Buffer) => { stdout += d.toString() })
        child.stderr?.on("data", (d: Buffer) => { stderr += d.toString() })
        child.on("error", (err) => {
            reject(new Error(
                `Could not run the Oneil CLI (${cli}): ${err.message}. ` +
                "Set oneilVisualizer.cliPath to an `oneil` build that supports `oneil display`.",
            ))
        })
        child.on("close", (code) => {
            if (cancelled) return reject(new CancelledError())
            if (code === 0) {
                try {
                    resolve(JSON.parse(stdout) as SystemGraph)
                } catch (err) {
                    reject(new Error(`Unexpected output from the Oneil CLI: ${String(err)}`))
                }
            } else {
                reject(new Error(cleanErrors(stderr) || `The Oneil CLI exited with code ${code}.`))
            }
        })
    })
    return {
        result,
        cancel() {
            cancelled = true
            child?.kill()
        },
    }
}

export class CancelledError extends Error {
    constructor() {
        super("cancelled")
    }
}

/** Drops the CLI's closing hint so only the diagnostics remain. */
export function cleanErrors(stderr: string): string {
    return stderr
        .split("\n")
        .filter((line) => !line.startsWith("oneil display: fix the errors above"))
        .join("\n")
        .trim()
}
