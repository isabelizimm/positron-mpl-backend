import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
	BackendInventory, compatibility, compatibleBackends, describeBackend, isOn, switchCode,
} from '../backends';

// What matplotlib 3.9+ reports for its interactive backends.
const REGISTRY = [
	'gtk3agg', 'gtk3cairo', 'gtk4agg', 'gtk4cairo', 'macosx', 'nbagg', 'notebook', 'qtagg', 'qtcairo',
	'qt5agg', 'qt5cairo', 'tkagg', 'tkcairo', 'webagg', 'wx', 'wxagg', 'wxcairo',
];

function inventory(overrides: Partial<BackendInventory>): BackendInventory {
	return { backends: REGISTRY, modules: [], loaded: [], running: null, guiLock: null, macosxSupported: true, platform: 'darwin', ...overrides };
}

test('names backends by toolkit and lists Qt first', () => {
	assert.deepEqual(
		['qtagg', 'qtcairo', 'qt5agg', 'macosx', 'wx', 'webagg'].map(b => describeBackend(b).name),
		['Qt', 'Qt (Cairo)', 'Qt 5', 'macOS', 'wxPython (Native)', 'Web Browser'],
	);
	assert.deepEqual(
		compatibleBackends(inventory({ modules: ['PyQt6', 'PyQt5', 'tkinter', 'cairo'] })),
		['qtagg', 'qtcairo', 'qt5agg', 'qt5cairo', 'tkagg', 'tkcairo', 'macosx'],
	);
});

test('subtitles say where plots open', () => {
	assert.equal(describeBackend('qtagg').subtitle, 'Opens plots in a separate Qt window');
	assert.equal(describeBackend('qtcairo').subtitle, 'Opens plots in a separate Qt window, drawn with Cairo');
	assert.equal(describeBackend('webagg').subtitle, 'Opens plots in your web browser');
});

test('switch code uses toolkit names that older IPython accepts', () => {
	assert.deepEqual(
		['inline', 'qt', 'qtagg', 'macosx', 'qt5agg', 'qtcairo'].map(switchCode),
		[
			'%matplotlib inline',
			'%matplotlib qt',
			'%matplotlib qt',
			'%matplotlib osx',
			'%matplotlib qt5',
			`%matplotlib qt\nimport matplotlib; matplotlib.use('qtcairo')`,
		],
	);
});

test('lists only backends whose toolkit is installed', () => {
	assert.deepEqual(compatibleBackends(inventory({ modules: ['tkinter'] })), ['tkagg', 'macosx']);
	assert.deepEqual(compatibleBackends(inventory({ modules: ['tkinter'], platform: 'linux' })), ['tkagg']);
});

test('drops Qt 5 once a Qt 6 binding is imported', () => {
	const env = inventory({ modules: ['PyQt6', 'PyQt5', 'tkinter'], loaded: ['PyQt6'] });
	assert.deepEqual(compatibleBackends(env), ['qtagg', 'tkagg', 'macosx']);
	assert.equal(compatibility('qt5agg', env).conflict, 'PyQt6 is already imported');
});

test('lists only the running toolkit once its event loop is running', () => {
	const env = inventory({ modules: ['PyQt6', 'tkinter'], loaded: ['PyQt6'], running: 'qt' });
	assert.deepEqual(compatibleBackends(env), ['qtagg']);
	assert.equal(compatibility('tkagg', env).conflict, 'qt windows are already running');
	// A headless session can still start any toolkit.
	assert.deepEqual(compatibleBackends(inventory({ modules: ['tkinter'], running: 'headless' })), ['tkagg', 'macosx']);
});

test('Use Qt Backend counts the default Qt renderer as Qt', () => {
	assert.equal(isOn({ name: 'qtagg', plotsPane: false }, 'qt'), true);
	assert.equal(isOn({ name: 'qtcairo', plotsPane: false }, 'qt'), false);
	assert.equal(isOn({ name: '', plotsPane: true }, 'inline'), true);
});

test('lists only the toolkit IPython locked the console to', () => {
	const env = inventory({ modules: ['PyQt6', 'PyQt5', 'tkinter'], guiLock: 'qt' });
	assert.deepEqual(compatibleBackends(env), ['qtagg']);
	assert.deepEqual(compatibleBackends(inventory({ modules: ['PyQt6', 'tkinter'], guiLock: 'osx' })), ['macosx']);
	assert.match(compatibility('tkagg', env).conflict ?? '', /already uses qt windows/);
});

test('hides macOS when the kernel can\'t start its event loop', () => {
	assert.deepEqual(compatibleBackends(inventory({ modules: ['tkinter'], macosxSupported: false })), ['tkagg']);
});
