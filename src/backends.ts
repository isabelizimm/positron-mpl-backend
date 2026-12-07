/** Pure matplotlib backend logic, kept apart from the vscode and Positron APIs so it can be tested. */

/** The kernel's current backend. `name` is lowercase, and empty when matplotlib isn't imported yet. */
export interface BackendState {
	name: string;
	plotsPane: boolean;
}

/** What the kernel reports about the backends it could use. */
export interface BackendInventory {
	backends: string[];
	/** GUI modules that are installed. */
	modules: string[];
	/** GUI modules that are already imported. */
	loaded: string[];
	/** matplotlib's name for the GUI event loop already running, if any. */
	running: string | null;
	/** The GUI toolkit IPython locked this session to with its first %matplotlib, if any. */
	guiLock: string | null;
	/** Whether the kernel can start the macOS event loop when matplotlib asks for it. */
	macosxSupported: boolean;
	platform: string;
}

/** Why a backend can't be used in a console right now. */
export interface Compatibility {
	missing: Requirement[];
	conflict?: string;
}

/** Python modules a backend needs; any one of `modules` satisfies the group. */
export interface Requirement {
	modules: string[];
	install?: string;
	note?: string;
}

// Each snippet is a single expression: evaluateCode returns the value of an expression.
// Checking sys.modules avoids importing matplotlib just to read the backend.
export const GET_BACKEND = `__import__('sys').modules['matplotlib'].get_backend() if 'matplotlib' in __import__('sys').modules else None`;
export const IS_MATPLOTLIB_INSTALLED = `__import__('importlib.util').util.find_spec('matplotlib') is not None`;
export const OPEN_FIGURE_COUNT = `len(__import__('sys').modules['matplotlib.pyplot'].get_fignums()) if 'matplotlib.pyplot' in __import__('sys').modules else 0`;

const GUI_MODULES = ['PyQt6', 'PySide6', 'PyQt5', 'PySide2', 'tkinter', 'wx', 'gi', 'tornado', 'cairo', 'cairocffi'];
// Once one Qt binding is imported, IPython's import hook raises for the others, even from
// importlib.util.find_spec. PathFinder searches sys.path directly, past that hook.
const INSTALLED_GUI_MODULES = `[m for m in ${JSON.stringify(GUI_MODULES)} if m in __import__('sys').modules or __import__('importlib.machinery').machinery.PathFinder.find_spec(m) is not None]`;
const LOADED_GUI_MODULES = `[m for m in ${JSON.stringify(GUI_MODULES)} if m in __import__('sys').modules]`;
// matplotlib refuses to switch to a backend whose GUI toolkit differs from the one already running.
const RUNNING_FRAMEWORK = `__import__('sys').modules['matplotlib.cbook']._get_running_interactive_framework() if 'matplotlib.cbook' in __import__('sys').modules else None`;
// IPython stores the first GUI toolkit a session selects and won't change to another one.
const GUI_LOCK = `getattr(__import__('sys').modules['IPython'].get_ipython(), 'pylab_gui_select', None) if 'IPython' in __import__('sys').modules else None`;
// With IPython 8.24+, matplotlib asks the kernel for the "macosx" event loop, which ipykernel
// only knows as "osx", so switching to the macOS backend fails.
const MACOSX_SUPPORTED = `'IPython' not in __import__('sys').modules or __import__('sys').modules['IPython'].version_info[:2] < (8, 24) or __import__('importlib.util').util.find_spec('ipykernel') is None or 'macosx' in __import__('ipykernel.eventloops').eventloops.loop_map`;
const ENVIRONMENT_FIELDS = `'modules': ${INSTALLED_GUI_MODULES}, 'loaded': ${LOADED_GUI_MODULES}, 'running': ${RUNNING_FRAMEWORK}, 'guiLock': ${GUI_LOCK}, 'macosxSupported': ${MACOSX_SUPPORTED}, 'platform': __import__('sys').platform`;
export const GET_ENVIRONMENT = `{${ENVIRONMENT_FIELDS}}`;

// Lists matplotlib's interactive backends (the registry on matplotlib 3.9+, rcsetup before that)
// and the state of the GUI toolkits. None when matplotlib isn't installed.
export const GET_INVENTORY = `(lambda sys, find: None if find('matplotlib') is None else {
	'backends': (lambda mpl: [b.lower() for b in (
		mpl.backends.backend_registry.list_builtin(mpl.backends.BackendFilter.INTERACTIVE)
		if hasattr(mpl.backends, 'backend_registry') else mpl.rcsetup.interactive_bk
	)])(__import__('matplotlib.backends')),
	${ENVIRONMENT_FIELDS},
})(__import__('sys'), __import__('importlib.util').util.find_spec)`;

// Notebook-only backends don't render from a console.
const NOTEBOOK_BACKENDS = new Set(['nbagg', 'notebook', 'ipympl', 'widget']);

export const PLOTS_PANE = 'inline';

export function isOn(current: BackendState, target: string): boolean {
	if (target === PLOTS_PANE) {
		return current.plotsPane;
	}
	// `qt` (from Use Qt Backend) means Qt's default renderer.
	return current.name === target || (target === 'qt' && current.name === 'qtagg');
}

export function backendLabel(backend: BackendState): string {
	return backend.plotsPane ? 'Plots Pane' : describeBackend(backend.name).name;
}

/** The console backends that can load in this environment, in list order (Qt first). */
export function compatibleBackends(inventory: BackendInventory): string[] {
	return inventory.backends
		.filter(backend => !NOTEBOOK_BACKENDS.has(backend) && isCompatible(compatibility(backend, inventory)))
		.sort((a, b) => describeBackend(a).order - describeBackend(b).order);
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

/**
 * A readable name for a backend (`qtcairo` is "Qt (Cairo)"), a subtitle saying where its
 * plots open, and its place in the list.
 */
export function describeBackend(backend: string): { name: string; subtitle: string; order: number; gui?: string; altRenderer: boolean } {
	const toolkit = TOOLKITS.find(([prefix]) => backend.startsWith(prefix));
	if (!toolkit) {
		return { name: backend, subtitle: 'Opens plots in a separate window', order: Number.MAX_SAFE_INTEGER, altRenderer: false };
	}
	const [prefix, toolkitName, gui] = toolkit;
	// Agg is matplotlib's default renderer, so only the alternatives are named.
	const renderer = backend.endsWith('cairo') ? ' (Cairo)' : backend === 'wx' ? ' (Native)' : '';
	const where = backend === 'webagg' ? 'your web browser' : `a separate ${toolkitName} window`;
	const drawing = backend.endsWith('cairo') ? ', drawn with Cairo' : backend === 'wx' ? ', drawn with wxPython' : '';
	return {
		name: toolkitName + renderer,
		subtitle: `Opens plots in ${where}${drawing}`,
		order: TOOLKIT_ORDER.indexOf(prefix) * 2 + (renderer ? 1 : 0),
		gui,
		altRenderer: !!renderer,
	};
}

/**
 * The console code that switches to `backend`. IPython before 8.24 accepts only toolkit names
 * in %matplotlib (`osx`, not `macosx`), and the toolkit name also starts its event loop.
 * A non-Agg renderer is then selected with matplotlib.use().
 */
export function switchCode(backend: string): string {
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

const QT_BINDINGS = ['PyQt6', 'PySide6', 'PyQt5', 'PySide2'];

/** matplotlib's name for the GUI event loop a backend runs on. */
function frameworkOf(backend: string): string | undefined {
	if (backend.startsWith('qt')) {
		return 'qt';
	}
	if (backend.startsWith('tk')) {
		return 'tk';
	}
	if (backend.startsWith('gtk3') || backend.startsWith('gtk4')) {
		return backend.slice(0, 4);
	}
	if (backend.startsWith('wx')) {
		return 'wx';
	}
	return backend === 'macosx' ? 'macosx' : undefined;
}

/** Whether `backend` can load in this environment, and why not. */
export function compatibility(backend: string, inventory: BackendInventory): Compatibility {
	const missing = missingRequirements(backend, inventory);
	const framework = frameworkOf(backend);
	const running = inventory.running;
	if (framework && running && running !== 'headless' && running !== framework) {
		return { missing, conflict: `${running} windows are already running` };
	}
	const { gui } = describeBackend(backend);
	const lock = inventory.guiLock === 'macosx' ? 'osx' : inventory.guiLock;
	if (lock && gui !== lock) {
		return { missing, conflict: `this console already uses ${lock} windows, and IPython won't change toolkits` };
	}
	if (backend === 'macosx' && !inventory.macosxSupported) {
		return { missing, conflict: `this kernel can't start the macOS event loop` };
	}
	// After one Qt binding is imported, IPython blocks importing the others.
	const loadedQt = inventory.loaded.filter(m => QT_BINDINGS.includes(m));
	if (backend.startsWith('qt5') && loadedQt.length && !loadedQt.some(m => m === 'PyQt5' || m === 'PySide2')) {
		return { missing, conflict: `${loadedQt[0]} is already imported` };
	}
	return { missing };
}

export function isCompatible({ missing, conflict }: Compatibility): boolean {
	return !missing.length && !conflict;
}

/** Returns the requirements of `backend` that this environment doesn't meet. */
export function missingRequirements(backend: string, inventory: BackendInventory): Requirement[] {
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
