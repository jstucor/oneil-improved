/**
 * One webview panel per root model, showing its system tree and sliders.
 */
import * as path from "path"
import * as vscode from "vscode"
import type { FromWebview, ToWebview } from "../shared/messages"
import { CancelledError, runDisplay, type RunHandle } from "./cli"

const panels = new Map<string, SystemPanel>()

export function showSystemPanel(file: string, context: vscode.ExtensionContext): void {
    const existing = panels.get(file)
    if (existing) {
        existing.reveal()
        return
    }
    const panel = new SystemPanel(file, context)
    panels.set(file, panel)
    panel.onDispose(() => panels.delete(file))
}

/** Re-evaluates every open panel, e.g. after an Oneil file was saved. */
export function refreshAllPanels(): void {
    for (const panel of panels.values()) void panel.refreshBaseline()
}

class SystemPanel {
    private readonly panel: vscode.WebviewPanel
    private readonly disposables: vscode.Disposable[] = []
    private baselineRun: RunHandle | undefined
    private evalRun: RunHandle | undefined
    private disposed = false

    constructor(private readonly file: string, context: vscode.ExtensionContext) {
        const webviewRoot = vscode.Uri.joinPath(context.extensionUri, "out", "webview")
        this.panel = vscode.window.createWebviewPanel(
            "oneilVisualizer.system",
            `System: ${path.basename(file)}`,
            vscode.window.activeTextEditor ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active,
            { enableScripts: true, localResourceRoots: [webviewRoot], retainContextWhenHidden: true },
        )
        this.panel.iconPath = vscode.Uri.joinPath(context.extensionUri, "media", "icon.png")
        this.panel.webview.html = html(this.panel.webview, webviewRoot)
        this.panel.webview.onDidReceiveMessage((m: FromWebview) => this.onMessage(m), undefined, this.disposables)
        this.panel.onDidDispose(() => this.dispose(), undefined, this.disposables)
    }

    reveal(): void {
        this.panel.reveal()
    }

    onDispose(cb: () => void): void {
        this.panel.onDidDispose(cb, undefined, this.disposables)
    }

    async refreshBaseline(): Promise<void> {
        this.baselineRun?.cancel()
        this.post({ type: "loading" })
        const run = runDisplay(this.file, [])
        this.baselineRun = run
        try {
            const data = await run.result
            this.post({ type: "baseline", file: this.file, data })
        } catch (err) {
            if (err instanceof CancelledError) return
            this.post({ type: "baselineError", file: this.file, message: messageOf(err) })
        }
    }

    private async onMessage(msg: FromWebview): Promise<void> {
        switch (msg.type) {
            case "ready":
            case "refresh":
                await this.refreshBaseline()
                return
            case "openFile":
                await vscode.window.showTextDocument(vscode.Uri.file(msg.path), {
                    viewColumn: vscode.ViewColumn.One,
                    preview: false,
                })
                return
            case "evaluate": {
                // Latest request wins: a slider drag supersedes older values.
                this.evalRun?.cancel()
                const run = runDisplay(this.file, msg.overrides)
                this.evalRun = run
                try {
                    const data = await run.result
                    this.post({ type: "evaluated", requestId: msg.requestId, data, error: null })
                } catch (err) {
                    if (err instanceof CancelledError) return
                    this.post({ type: "evaluated", requestId: msg.requestId, data: null, error: messageOf(err) })
                }
                return
            }
        }
    }

    private post(message: ToWebview): void {
        if (!this.disposed) void this.panel.webview.postMessage(message)
    }

    private dispose(): void {
        this.disposed = true
        this.baselineRun?.cancel()
        this.evalRun?.cancel()
        for (const d of this.disposables) d.dispose()
    }
}

function messageOf(err: unknown): string {
    return err instanceof Error ? err.message : String(err)
}

function html(webview: vscode.Webview, root: vscode.Uri): string {
    const script = webview.asWebviewUri(vscode.Uri.joinPath(root, "index.js"))
    const style = webview.asWebviewUri(vscode.Uri.joinPath(root, "index.css"))
    const nonce = Array.from({ length: 32 }, () => Math.floor(Math.random() * 36).toString(36)).join("")
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy"
        content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:;" />
  <link rel="stylesheet" href="${style}" />
  <title>Oneil Visualizer</title>
</head>
<body>
  <div id="root"></div>
  <script type="module" nonce="${nonce}" src="${script}"></script>
</body>
</html>`
}
