import * as vscode from 'vscode';
import { tryAcquirePositronApi } from '@posit-dev/positron';
import type { BaseLanguageRuntimeSession, RuntimeCodeExecutionMode } from '@posit-dev/positron';

type PositronApi = NonNullable<ReturnType<typeof tryAcquirePositronApi>>;

/** The kernel's current backend. `name` is lowercase, and empty when matplotlib isn't imported yet. */
interface BackendState {
	name: string;
	plotsPane: boolean;
}

/** What the kernel reports about the backends it could use. */
interface BackendInventory {
	backends: string[];
	modules: string[];
	platform: string;
}

/** Python modules a backend needs; any one of `modules` satisfies the group. */
interface Requirement {
	modules: string[];
	install?: string;
	note?: string;
}

interface BackendPickItem extends vscode.QuickPickItem {
	backend?: string;
	missing?: Requirement[];
}

// Each snippet is a single expression: evaluateCode returns the value of an expression.
// Checking sys.modules avoids importing matplotlib just to read the backend.
const GET_BACKEND = `__import__('sys').modules['matplotlib'].get_backend() if 'matplotlib' in __import__('sys').modules else None`;
const IS_MATPLOTLIB_INSTALLED = `__import__('importlib.util').util.find_spec('matplotlib') is not None`;
const OPEN_FIGURE_COUNT = `len(__import__('sys').modules['matplotlib.pyplot'].get_fignums()) if 'matplotlib.pyplot' in __import__('sys').modules else 0`;

const GUI_MODULES = ['PyQt6', 'PySide6', 'PyQt5', 'PySide2', 'tkinter', 'wx', 'gi', 'tornado', 'cairo', 'cairocffi'];
const GET_ENVIRONMENT = `{'modules': [m for m in ${JSON.stringify(GUI_MODULES)} if __import__('importlib.util').util.find_spec(m) is not None], 'platform': __import__('sys').platform}`;

// Lists matplotlib's interactive backends (the registry on matplotlib 3.9+, rcsetup before that)
// and which GUI toolkits are importable. None when matplotlib isn't installed.
const GET_INVENTORY = `(lambda sys, find: None if find('matplotlib') is None else {
	'backends': (lambda mpl: [b.lower() for b in (
		mpl.backends.backend_registry.list_builtin(mpl.backends.BackendFilter.INTERACTIVE)
		if hasattr(mpl.backends, 'backend_registry') else mpl.rcsetup.interactive_bk
	)])(__import__('matplotlib.backends')),
	'modules': [m for m in ${JSON.stringify(GUI_MODULES)} if find(m) is not None],
	'platform': sys.platform,
})(__import__('sys'), __import__('importlib.util').util.find_spec)`;

// Notebook-only backends don't render from a console.
const NOTEBOOK_BACKENDS = new Set(['nbagg', 'notebook', 'ipympl', 'widget']);

// Code that might change the backend: %matplotlib, matplotlib.use(), plt.switch_backend().
const BACKEND_CODE_PATTERN = /matplotlib|switch_backend|\.use\s*\(/;

const PLOTS_PANE = 'inline';
const BACKEND_SETTING = 'matplotlibToggle.backend';
const INTERACTIVE = 'interactive' as RuntimeCodeExecutionMode;

export function activate(context: vscode.ExtensionContext): void {
	// GUI backends need a local display, so do nothing in Workbench, Positron Server, or remotes.
	if (vscode.env.remoteName || vscode.env.uiKind === vscode.UIKind.Web) {
		return;
	}
	const positron = tryAcquirePositronApi();
	if (!positron) {
		return;
	}
	context.subscriptions.push(new BackendSwitcher(positron));
}

export function deactivate(): void { }

class BackendSwitcher implements vscode.Disposable {
	private readonly disposables: vscode.Disposable[] = [];
	private readonly statusBarItem: vscode.StatusBarItem;

	/** The foreground session, when it is a Python console. */
	private session: BaseLanguageRuntimeSession | undefined;
	private backend: BackendState | undefined;

	/** Restart listeners for every open Python console, by session ID. */
	private readonly watchedSessions = new Map<string, vscode.Disposable>();

	/** Sessions the configured backend is being applied to right now. */
	private readonly applying = new Set<string>();

	/** Bumped on every refresh so a slow, stale read never overwrites a newer one. */
	private refreshGeneration = 0;

	constructor(private readonly positron: PositronApi) {
		this.statusBarItem = vscode.window.createStatusBarItem('matplotlibToggle.status', vscode.StatusBarAlignment.Left, 1000);
		this.statusBarItem.name = 'Matplotlib Backend';
		this.statusBarItem.command = 'matplotlibToggle.selectBackend';
		this.disposables.push(this.statusBarItem);

		this.disposables.push(
			vscode.commands.registerCommand('matplotlibToggle.selectBackend', () => this.selectBackend()),
			vscode.commands.registerCommand('matplotlibToggle.useQt', () => this.choose('qt')),
			vscode.commands.registerCommand('matplotlibToggle.useInline', () => this.choose(PLOTS_PANE)),
			vscode.workspace.onDidChangeConfiguration(event => {
				if (event.affectsConfiguration(BACKEND_SETTING)) {
					void this.applyToAll(configuredBackend());
				}
			}),
			positron.runtime.onDidChangeForegroundSession(sessionId => {
				void this.setForegroundSession(sessionId);
				// A new console comes to the front when it starts, so look for unwatched ones.
				void this.watchSessions();
			}),
			positron.runtime.onDidExecuteCode(event => {
				if (event.sessionId === this.session?.metadata.sessionId && BACKEND_CODE_PATTERN.test(event.code)) {
					void this.refresh();
				}
			}),
		);

		void positron.runtime.getForegroundSession().then(session => this.setSession(session));
		void this.watchSessions();
	}

	private async setForegroundSession(sessionId: string | undefined): Promise<void> {
		const session = sessionId ? await this.positron.runtime.getSession(sessionId) : undefined;
		this.setSession(session);
	}

	private setSession(session: BaseLanguageRuntimeSession | undefined): void {
		this.session = session && isPythonConsole(session) ? session : undefined;
		this.backend = undefined;
		void vscode.commands.executeCommand('setContext', 'matplotlibToggle.available', !!this.session);

		if (!this.session) {
			this.statusBarItem.hide();
			return;
		}
		this.render();
		void this.refresh();
	}

	/** Watches every open Python console for restarts, and applies the backend to new ones. */
	private async watchSessions(): Promise<void> {
		const sessions = (await this.positron.runtime.getActiveSessions()).filter(isPythonConsole);
		const activeIds = new Set(sessions.map(s => s.metadata.sessionId));
		for (const [sessionId, listener] of this.watchedSessions) {
			if (!activeIds.has(sessionId)) {
				listener.dispose();
				this.watchedSessions.delete(sessionId);
			}
		}
		for (const session of sessions) {
			const sessionId = session.metadata.sessionId;
			if (this.watchedSessions.has(sessionId)) {
				continue;
			}
			// A restart resets the backend, so apply the configured one again.
			this.watchedSessions.set(sessionId, session.onDidChangeRuntimeState?.(state => {
				if (state === 'ready') {
					void this.applyToStartedSession(session);
				}
			}) ?? new vscode.Disposable(() => { }));
			const state = session.getRuntimeState?.();
			if (state === 'ready' || state === 'idle') {
				void this.applyToStartedSession(session);
			}
		}
	}

	/** Asks the kernel for the foreground console's backend and updates the status bar. */
	private async refresh(): Promise<BackendState | undefined> {
		const session = this.session;
		if (!session) {
			return undefined;
		}
		const generation = ++this.refreshGeneration;
		const backend = await this.readBackend(session);
		if (generation === this.refreshGeneration && session === this.session) {
			this.backend = backend;
			this.render();
		}
		return backend;
	}

	private render(): void {
		const label = this.backend ? backendLabel(this.backend) : 'Unknown';
		this.statusBarItem.text = `$(graph) Matplotlib: ${label}`;
		this.statusBarItem.tooltip = `Matplotlib backend for this console: ${label}. Click to choose the backend for all Python consoles.`;
		this.statusBarItem.accessibilityInformation = { label: `Matplotlib backend: ${label}. Choose the backend for all Python consoles.` };
		this.statusBarItem.show();
	}

	/** Shows every interactive backend matplotlib reports, marking the ones that can't be used yet. */
	private async selectBackend(): Promise<void> {
		const session = this.session;
		if (!session) {
			return;
		}

		const quickPick = vscode.window.createQuickPick<BackendPickItem>();
		quickPick.title = 'Matplotlib Backend for All Python Consoles';
		quickPick.placeholder = 'Loading backends...';
		quickPick.busy = true;
		quickPick.show();

		try {
			const current = await this.refresh();
			if (current?.name === '') {
				if (!(await this.evaluate<boolean>(session, IS_MATPLOTLIB_INSTALLED))) {
					quickPick.hide();
					void vscode.window.showInformationMessage(`matplotlib isn't installed for ${session.runtimeMetadata.runtimeName}.`);
					return;
				}
				// The first import can outlast the time limit on silent evaluation (it may build
				// the font cache), so import in the console, which has no limit.
				quickPick.placeholder = 'Importing matplotlib...';
				await this.execute(session, 'import matplotlib');
			}
			const inventory = await this.evaluate<BackendInventory | null>(session, GET_INVENTORY);
			if (!inventory) {
				quickPick.hide();
				void vscode.window.showInformationMessage(`matplotlib isn't installed for ${session.runtimeMetadata.runtimeName}.`);
				return;
			}
			quickPick.items = buildPickItems(inventory, current);
			quickPick.placeholder = 'Choose where matplotlib shows plots in every Python console';
			quickPick.busy = false;
		} catch (err) {
			quickPick.hide();
			void vscode.window.showErrorMessage(`Couldn't list matplotlib backends: ${errorMessage(err)}`);
			return;
		}

		const picked = await new Promise<BackendPickItem | undefined>(resolve => {
			quickPick.onDidAccept(() => resolve(quickPick.selectedItems[0]));
			quickPick.onDidHide(() => resolve(undefined));
		});
		quickPick.dispose();

		if (!picked?.backend) {
			return;
		}
		if (picked.missing?.length) {
			await this.offerInstall(session, picked.backend, picked.missing);
			return;
		}
		await this.choose(picked.backend);
	}

	/** Makes `target` the backend for every Python console. */
	private async choose(target: string): Promise<void> {
		// Offer to install what the foreground console is missing rather than switching without it.
		const session = this.session;
		if (session && target !== PLOTS_PANE) {
			const missing = await this.missingFor(session, target);
			if (missing.length) {
				await this.offerInstall(session, target, missing);
				return;
			}
		}
		if (configuredBackend() === target) {
			// The setting won't change, so no change event will apply it.
			await this.applyToAll(target);
		} else {
			// The configuration listener applies it.
			await vscode.workspace.getConfiguration().update(BACKEND_SETTING, target, vscode.ConfigurationTarget.Global);
		}
	}

	/** Switches every open Python console that isn't already on `target`. */
	private async applyToAll(target: string): Promise<void> {
		const sessions = (await this.positron.runtime.getActiveSessions()).filter(isPythonConsole);
		const toSwitch: BaseLanguageRuntimeSession[] = [];
		const skipped: string[] = [];
		let openFigures = 0;

		for (const session of sessions) {
			const current = await this.readBackend(session);
			if (current && isOn(current, target)) {
				continue;
			}
			if (target !== PLOTS_PANE && (await this.missingFor(session, target)).length) {
				skipped.push(session.runtimeMetadata.runtimeName);
				continue;
			}
			// Switching closes every figure; that loses work only when figures live in their own windows.
			if (current && !current.plotsPane) {
				openFigures += await this.evaluate<number>(session, OPEN_FIGURE_COUNT).catch(() => 0);
			}
			toSwitch.push(session);
		}

		if (openFigures > 0) {
			const message = openFigures === 1
				? 'Switching backends closes the open figure window.'
				: `Switching backends closes ${openFigures} open figure windows.`;
			const choice = await vscode.window.showWarningMessage(message, { modal: true }, 'Switch Backend');
			if (choice !== 'Switch Backend') {
				return;
			}
		}

		// Run the magic visibly so users can see (and learn) what switched the backend.
		await Promise.all(toSwitch.map(session => this.execute(session, switchCode(target))));
		if (skipped.length) {
			void vscode.window.showWarningMessage(
				`Kept the current matplotlib backend in ${skipped.join(', ')}, which can't use ${describeBackend(target).name}.`);
		}
		await this.refresh();
	}

	/** Applies the configured backend to a console that just started or restarted. */
	private async applyToStartedSession(session: BaseLanguageRuntimeSession): Promise<void> {
		const target = configuredBackend();
		const sessionId = session.metadata.sessionId;
		if (target === PLOTS_PANE || this.applying.has(sessionId)) {
			return;
		}
		this.applying.add(sessionId);
		try {
			// Leave a backend the user (or their startup code) already chose.
			const current = await this.readBackend(session);
			if (current?.name !== '') {
				return;
			}
			if ((await this.missingFor(session, target)).length) {
				void vscode.window.showWarningMessage(
					`${session.runtimeMetadata.runtimeName} can't use ${describeBackend(target).name}, so its plots stay in the Plots pane.`);
				return;
			}
			await this.execute(session, switchCode(target));
		} finally {
			this.applying.delete(sessionId);
		}
		if (session === this.session) {
			await this.refresh();
		}
	}

	private async readBackend(session: BaseLanguageRuntimeSession): Promise<BackendState | undefined> {
		try {
			const name = (await this.evaluate<string | null>(session, GET_BACKEND) ?? '').toLowerCase();
			return { name, plotsPane: !name || name.includes('positron') || name.includes('inline') };
		} catch {
			return undefined;
		}
	}

	/** The requirements of `backend` that `session`'s Python doesn't meet. */
	private async missingFor(session: BaseLanguageRuntimeSession, backend: string): Promise<Requirement[]> {
		const environment = await this.evaluate<{ modules: string[]; platform: string }>(session, GET_ENVIRONMENT)
			.catch(() => ({ modules: [], platform: '' }));
		return missingRequirements(backend, { backends: [], ...environment });
	}

	private async offerInstall(session: BaseLanguageRuntimeSession, backend: string, missing: Requirement[]): Promise<void> {
		const packages = missing.map(r => r.install).filter((p): p is string => !!p);
		const notes = missing.map(r => r.note).filter((n): n is string => !!n);
		const runtimeName = session.runtimeMetadata.runtimeName;
		const name = describeBackend(backend).name;
		if (notes.length) {
			void vscode.window.showWarningMessage(`${name} can't be used with ${runtimeName}: ${notes.join(' ')}`);
			return;
		}
		const install = `Install ${packages.join(', ')}`;
		const choice = await vscode.window.showWarningMessage(
			`${name} needs ${packages.join(' and ')}, which isn't installed for ${runtimeName}.`,
			install,
		);
		if (choice === install) {
			await this.execute(session, `%pip install ${packages.join(' ')}`);
		}
	}

	private async evaluate<T>(session: BaseLanguageRuntimeSession, code: string): Promise<T> {
		const { result } = await this.positron.runtime.evaluateCode('python', code, undefined, session.metadata.sessionId);
		return result as T;
	}

	private async execute(session: BaseLanguageRuntimeSession, code: string): Promise<void> {
		await this.positron.runtime.executeCode('python', code, false, false, INTERACTIVE, undefined, undefined, session.metadata.sessionId);
	}

	dispose(): void {
		this.watchedSessions.forEach(listener => listener.dispose());
		this.disposables.forEach(d => d.dispose());
	}
}

function isPythonConsole(session: BaseLanguageRuntimeSession): boolean {
	return session.runtimeMetadata.languageId === 'python' && session.metadata.sessionMode === 'console';
}

function configuredBackend(): string {
	return vscode.workspace.getConfiguration().get<string>(BACKEND_SETTING, PLOTS_PANE).toLowerCase();
}

function isOn(current: BackendState, target: string): boolean {
	if (target === PLOTS_PANE) {
		return current.plotsPane;
	}
	// `qt` (from Use Qt Backend) means Qt's default renderer.
	return current.name === target || (target === 'qt' && current.name === 'qtagg');
}

function backendLabel(backend: BackendState): string {
	return backend.plotsPane ? 'Plots Pane' : describeBackend(backend.name).name;
}

/** Positron rejects with plain `{ message }` objects as well as Errors. */
function errorMessage(err: unknown): string {
	if (err instanceof Error) {
		return err.message;
	}
	if (typeof err === 'object' && err !== null && typeof (err as { message?: unknown }).message === 'string') {
		return (err as { message: string }).message;
	}
	return JSON.stringify(err);
}

/** Lists the Plots pane first, then usable backends, then ones that need something installed. */
function buildPickItems(inventory: BackendInventory, current: BackendState | undefined): BackendPickItem[] {
	const currentDescription = (selected: boolean) => selected ? 'current' : undefined;
	const items: BackendPickItem[] = [
		{ label: 'Positron', kind: vscode.QuickPickItemKind.Separator },
		{
			label: `${current?.plotsPane ? '$(check)' : '$(blank)'} Plots Pane`,
			description: currentDescription(!!current?.plotsPane),
			detail: 'Show plots in the Plots pane',
			backend: PLOTS_PANE,
		},
	];

	const available: BackendPickItem[] = [];
	const unavailable: BackendPickItem[] = [];
	const backends = inventory.backends
		.filter(backend => !NOTEBOOK_BACKENDS.has(backend))
		.sort((a, b) => describeBackend(a).order - describeBackend(b).order);
	for (const backend of backends) {
		const selected = current?.name === backend;
		const missing = missingRequirements(backend, inventory);
		const { name } = describeBackend(backend);
		if (missing.length) {
			unavailable.push({
				label: `$(blank) ${name}`,
				description: `${backend} - not installed`,
				detail: missing.map(r => r.note ?? `Needs ${r.install}`).join('; '),
				backend,
				missing,
			});
		} else {
			available.push({
				label: `${selected ? '$(check)' : '$(blank)'} ${name}`,
				description: selected ? `${backend} - current` : backend,
				backend,
			});
		}
	}

	if (available.length) {
		items.push({ label: 'Separate Window', kind: vscode.QuickPickItemKind.Separator }, ...available);
	}
	if (unavailable.length) {
		items.push({ label: 'Not Installed', kind: vscode.QuickPickItemKind.Separator }, ...unavailable);
	}
	return items;
}

// GUI toolkits by backend-name prefix, with the name IPython's %matplotlib accepts for each.
// Longer prefixes come before their shorter matches.
const TOOLKITS: [prefix: string, name: string, gui: string][] = [
	['qt5', 'Qt 5', 'qt5'],
	['qt', 'Qt', 'qt'],
	['tk', 'Tk', 'tk'],
	['macosx', 'macOS', 'osx'],
	['gtk4', 'GTK 4', 'gtk4'],
	['gtk3', 'GTK 3', 'gtk3'],
	['wx', 'wxPython', 'wx'],
	['webagg', 'Web Browser', 'webagg'],
];
const TOOLKIT_ORDER = ['qt', 'qt5', 'tk', 'macosx', 'gtk4', 'gtk3', 'wx', 'webagg'];

/** A readable name for a backend (`qtcairo` is "Qt (Cairo)") and its place in the list. */
function describeBackend(backend: string): { name: string; order: number; gui?: string; altRenderer: boolean } {
	const toolkit = TOOLKITS.find(([prefix]) => backend.startsWith(prefix));
	if (!toolkit) {
		return { name: backend, order: Number.MAX_SAFE_INTEGER, altRenderer: false };
	}
	const [prefix, toolkitName, gui] = toolkit;
	// Agg is matplotlib's default renderer, so only the alternatives are named.
	const renderer = backend.endsWith('cairo') ? ' (Cairo)' : backend === 'wx' ? ' (Native)' : '';
	return { name: toolkitName + renderer, order: TOOLKIT_ORDER.indexOf(prefix) * 2 + (renderer ? 1 : 0), gui, altRenderer: !!renderer };
}

/**
 * The console code that switches to `backend`. IPython before 8.24 accepts only toolkit names
 * in %matplotlib (`osx`, not `macosx`), and the toolkit name also starts its event loop.
 * A non-Agg renderer is then selected with matplotlib.use().
 */
function switchCode(backend: string): string {
	// %matplotlib inline is routed to Positron's own Plots pane backend.
	if (backend === PLOTS_PANE) {
		return '%matplotlib inline';
	}
	const { gui, altRenderer } = describeBackend(backend);
	if (!gui) {
		return `%matplotlib ${backend}`;
	}
	return altRenderer
		? `%matplotlib ${gui}\nimport matplotlib; matplotlib.use('${backend}')`
		: `%matplotlib ${gui}`;
}

/** Returns the requirements of `backend` that this environment doesn't meet. */
function missingRequirements(backend: string, inventory: BackendInventory): Requirement[] {
	const requirements: Requirement[] = [];
	if (backend.startsWith('qt5')) {
		requirements.push({ modules: ['PyQt5', 'PySide2'], install: 'PyQt5' });
	} else if (backend.startsWith('qt')) {
		requirements.push({ modules: ['PyQt6', 'PySide6', 'PyQt5', 'PySide2'], install: 'PyQt6' });
	} else if (backend.startsWith('tk')) {
		requirements.push({ modules: ['tkinter'], note: 'This Python was built without Tk support.' });
	} else if (backend.startsWith('gtk')) {
		requirements.push({ modules: ['gi'], install: 'PyGObject' });
	} else if (backend.startsWith('wx')) {
		requirements.push({ modules: ['wx'], install: 'wxPython' });
	} else if (backend === 'webagg') {
		requirements.push({ modules: ['tornado'], install: 'tornado' });
	} else if (backend === 'macosx' && inventory.platform !== 'darwin') {
		requirements.push({ modules: [], note: 'The macosx backend only runs on macOS.' });
	}
	if (backend.endsWith('cairo')) {
		requirements.push({ modules: ['cairo', 'cairocffi'], install: 'pycairo' });
	}
	return requirements.filter(r => !r.modules.some(m => inventory.modules.includes(m)));
}
