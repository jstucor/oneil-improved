# Oneil Visualizer

A VS Code extension that adds a **system tree** and **what-if sliders** for
[Oneil](https://github.com/careweather/oneil) models. It is a supplement: it
installs next to the official Oneil extension and never replaces or changes it.

## What it does

- **System tree.** One box per model file, with lines to the files it uses.
  Solid lines are `submodel`, dashed are `reference`, dotted are extraction
  aliases and (optionally) imported Python files. Arrows point the way data
  flows, toward the root model. Put the root at the top, bottom, left or right.
- **Values on lines.** Click a line to see exactly which values one file reads
  from another. Click a box to see its parameters, with exported and imported
  values first. Double-click a box to open the file.
- **What-if sliders.** Click a value written directly in a model (marked
  `input`) to slide it between its Oneil limits, or type a number. Values
  outside the limits are rejected. Every value that changes as a result is
  highlighted in the tree and the panel; hover one to see old → new and the
  percent change.
- **Watch list.** Star any value to keep it at the top of the panel while you
  slide other values.
- **Never writes to your files.** What-if values live only in the panel.

## Use

- From a terminal: `oneil display model.on` (or a `.one` design file).
- In VS Code: the **Oneil Visualizer: Display System** button in the editor
  title bar of an `.on`/`.one` file, or the same command from the palette or
  the Explorer context menu.

The extension runs `oneil display FILE --json [--set FILE:PARAM=VALUE ...]`
for each evaluation. It uses, in order: the `oneilVisualizer.cliPath`
setting, the official extension's `oneil.serverPath`, `ONEIL_PATH`, then
`oneil` on `PATH`. The CLI must include the `display` command.

Evaluations are headless: matplotlib uses the `Agg` backend so Python helpers
cannot open windows, and the Python call cache is never written.

## Limits and slider range

The slider spans the parameter's declared `(min, max)` limits, in the
parameter's own unit. For a parameter without declared limits Oneil allows
0 to ∞; the slider then spans 0 to ten times the current value, and any
non-negative number can be typed. Discrete limits `[a, b, c]` show a list.
Values that are themselves ranges (`min | max`) cannot be slid yet.

A what-if value applies to every use of that file in the system.

## Build and install

```sh
cd visualizer
npm install
npm run build
npm run package   # produces oneil-visualizer-<version>.vsix
code --install-extension oneil-visualizer-*.vsix
```

Run `npm test` for the unit tests and `npm run typecheck` for type checks.
