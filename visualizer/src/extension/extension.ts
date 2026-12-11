/**
 * Oneil Visualizer: a supplement to the official Oneil extension. It adds a
 * system-tree view with what-if sliders and never replaces or changes the
 * official extension's features.
 */
import * as vscode from "vscode"
import { refreshAllPanels, showSystemPanel } from "./panel"

export function activate(context: vscode.ExtensionContext): void {
    context.subscriptions.push(
        vscode.commands.registerCommand("oneilVisualizer.display", (uri?: vscode.Uri) => {
            const target = uri ?? vscode.window.activeTextEditor?.document.uri
            if (!target || !isOneilFile(target)) {
                void vscode.window.showWarningMessage(
                    "Oneil Visualizer: open an Oneil file (.on or .one) first.",
                )
                return
            }
            showSystemPanel(target.fsPath, context)
        }),
        // `oneil display model.on` opens vscode://jstucor.oneil-visualizer/display?file=<path>
        vscode.window.registerUriHandler({
            handleUri(uri: vscode.Uri) {
                if (uri.path !== "/display") return
                const file = new URLSearchParams(uri.query).get("file")
                if (!file) {
                    void vscode.window.showErrorMessage("Oneil Visualizer: the display link has no file.")
                    return
                }
                showSystemPanel(vscode.Uri.file(file).fsPath, context)
            },
        }),
        vscode.workspace.onDidSaveTextDocument((doc) => {
            if (isOneilFile(doc.uri) || doc.uri.path.endsWith(".py")) refreshAllPanels()
        }),
    )
}

export function deactivate(): void {}

function isOneilFile(uri: vscode.Uri): boolean {
    return uri.path.endsWith(".on") || uri.path.endsWith(".one")
}
