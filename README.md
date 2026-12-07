# Matplotlib Backend Toggle for Positron

Adds a matplotlib backend picker to desktop Positron, in the Console toolbar and the status bar.

- Click the graph button in the Console toolbar or `Matplotlib: ...` in the status bar to list the backends that work in the current console: the Plots pane, plus every interactive matplotlib backend whose GUI toolkit is installed and doesn't clash with one already running. You can also run **Matplotlib: Select Backend...**, **Matplotlib: Use Qt Backend**, or **Matplotlib: Use Plots Pane Backend** from the Command Palette.
- The switch runs `%matplotlib <backend>` in the console, so you can see what changed.
- The status bar shows the backend of the console in front, read from its kernel, so it stays correct after you run `%matplotlib` yourself.
- If no Qt bindings are installed, it offers to run `%pip install PyQt6` in the console.
- The backend you pick applies to every Python console: open ones switch right away, and new or restarted ones start with it. It's saved in the `matplotlibToggle.backend` setting. A console whose Python lacks the needed toolkit keeps its current backend, and you get a warning naming it.

The toggle appears only for Python consoles in desktop Positron. It is hidden for notebooks, in Positron Server and Posit Workbench, and in VS Code.

## Development

- `npm test` compiles and runs the tests. The tests that run the extension's Python snippets need a Python with matplotlib; set `PYTHON` to choose it (they skip otherwise).
- Press F5 to run the extension in an Extension Development Host.

## Releasing

Publish a GitHub release with a tag like `v0.2.0`. The release workflow sets that version, runs the tests, publishes to Open VSX, and attaches the `.vsix` to the release. It needs an Open VSX access token in the `OVSX_PAT` repository secret, and the `isabelizimm` namespace must exist on Open VSX (`npx ovsx create-namespace isabelizimm -p <token>`).
