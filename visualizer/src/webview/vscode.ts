import type { FromWebview } from "../shared/messages"

interface VsCodeApi {
    postMessage(message: FromWebview): void
    getState(): unknown
    setState(state: unknown): void
}

declare function acquireVsCodeApi(): VsCodeApi

let api: VsCodeApi | undefined

export function vscodeApi(): VsCodeApi {
    api ??= acquireVsCodeApi()
    return api
}

export function post(message: FromWebview): void {
    vscodeApi().postMessage(message)
}
