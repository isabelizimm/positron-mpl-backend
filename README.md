# Matplotlib Backend Toggle for Positron

Adds a matplotlib backend picker to desktop Positron, in the Console toolbar and the status bar.

- Click the graph button in the Console toolbar or `Matplotlib: Plots Pane` in the status bar to list every interactive backend matplotlib reports. Backends that need a missing GUI toolkit are listed as not installed, and picking one offers to install it. You can also run **Matplotlib: Select Backend...**, **Matplotlib: Use Qt Backend**, or **Matplotlib: Use Plots Pane Backend** from the Command Palette.
- The switch runs `%matplotlib <backend>` in the console, so you can see what changed.
- The status bar shows the backend of the console in front, read from its kernel, so it stays correct after you run `%matplotlib` yourself.
- If no Qt bindings are installed, it offers to run `%pip install PyQt6` in the console.
- The backend you pick applies to every Python console: open ones switch right away, and new or restarted ones start with it. It's saved in the `matplotlibToggle.backend` setting. A console whose Python lacks the needed toolkit keeps its current backend, and you get a warning naming it.

The toggle appears only for Python consoles in desktop Positron. It is hidden for notebooks, in Positron Server and Posit Workbench, and in VS Code.
