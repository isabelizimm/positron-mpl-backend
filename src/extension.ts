import * as vscode from 'vscode';
import { tryAcquirePositronApi } from '@posit-dev/positron';
import type { BaseLanguageRuntimeSession, RuntimeCodeExecutionMode } from '@posit-dev/positron';

import {
	BackendInventory, BackendState, Compatibility, GET_BACKEND, GET_ENVIRONMENT, GET_INVENTORY, IS_MATPLOTLIB_INSTALLED,
	OPEN_FIGURE_COUNT, PLOTS_PANE, Requirement, backendLabel, compatibility, compatibleBackends, describeBackend, isCompatible,
	isOn, switchCode,
} from './backends';

type PositronApi = NonNullable<ReturnType<typeof tryAcquirePositronApi>>;

interface BackendPickItem extends vscode.QuickPickItem {
	backend?: string;
}

// Code that might change the backend: %matplotlib, matplotlib.use(), plt.switch_backend().
const BACKEND_CODE_PATTERN = /matplotlib|switch_backend|\.use\s*\(/;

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
		await this.choose(picked.backend);
	}

	/** Makes `target` the backend for every Python console. */
	private async choose(target: string): Promise<void> {
		// Offer to install what the foreground console is missing rather than switching without it.
		const session = this.session;
		if (session && target !== PLOTS_PANE) {
			const { missing, conflict } = await this.compatibilityFor(session, target);
			if (missing.length) {
				await this.offerInstall(session, target, missing);
				return;
			}
			if (conflict) {
				void vscode.window.showWarningMessage(`${describeBackend(target).name} can't be used in this console: ${conflict}. Restart the console first.`);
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
			if (target !== PLOTS_PANE && !isCompatible(await this.compatibilityFor(session, target))) {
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
			if (!isCompatible(await this.compatibilityFor(session, target))) {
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

	/** Whether `backend` can load in `session` right now, and why not. */
	private async compatibilityFor(session: BaseLanguageRuntimeSession, backend: string): Promise<Compatibility> {
		const environment = await this.evaluate<Omit<BackendInventory, 'backends'>>(session, GET_ENVIRONMENT)
			.catch(() => ({ modules: [], loaded: [], running: null, guiLock: null, macosxSupported: true, platform: '' }));
		return compatibility(backend, { backends: [], ...environment });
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

/** Lists the Plots pane first, then the backends that open a separate window. */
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
	for (const backend of compatibleBackends(inventory)) {
		const selected = current?.name === backend;
		const { name, subtitle } = describeBackend(backend);
		available.push({
			label: `${selected ? '$(check)' : '$(blank)'} ${name}`,
			description: selected ? `${backend} - current` : backend,
			detail: subtitle,
			backend,
		});
	}

	if (available.length) {
		items.push({ label: 'Separate Window', kind: vscode.QuickPickItemKind.Separator }, ...available);
	}
	return items;
}
