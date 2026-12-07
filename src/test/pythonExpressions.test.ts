import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { GET_BACKEND, GET_ENVIRONMENT, GET_INVENTORY } from '../backends';

// Runs the snippets the extension sends to the kernel in a real Python. Set PYTHON to choose
// the interpreter; tests skip when it has no matplotlib.
const PYTHON = process.env.PYTHON ?? 'python3';

// Stands in for the hook IPython installs after one Qt binding is imported, which raises
// ImportError for the others (even from importlib.util.find_spec).
const HARNESS = `
import json, sys
class ImportDenier:
    def find_spec(self, name, path=None, target=None):
        if name in ('PySide6', 'tkinter'):
            raise ImportError(f'Importing {name} disabled by IPython')
if '--deny' in sys.argv:
    sys.meta_path.insert(0, ImportDenier())
if '--import-matplotlib' in sys.argv:
    import matplotlib
if '--ipython-osx' in sys.argv:
    # An IPython session whose first %matplotlib picked the macOS toolkit.
    from IPython.core.interactiveshell import InteractiveShell
    InteractiveShell.instance().pylab_gui_select = 'osx'
print(json.dumps(eval(sys.stdin.read())))
`;

function evaluate(expression: string, ...flags: string[]): unknown {
	const result = spawnSync(PYTHON, ['-I', '-c', HARNESS, ...flags], { input: expression, encoding: 'utf8' });
	assert.equal(result.status, 0, result.stderr);
	return JSON.parse(result.stdout);
}

const hasMatplotlib = spawnSync(PYTHON, ['-I', '-c', 'import matplotlib']).status === 0;
const skip = hasMatplotlib ? false : `${PYTHON} has no matplotlib`;

test('reads no backend before matplotlib is imported', { skip }, () => {
	assert.equal(evaluate(GET_BACKEND), null);
});

test('reads the backend once matplotlib is imported', { skip }, () => {
	assert.equal(typeof evaluate(GET_BACKEND, '--import-matplotlib'), 'string');
});

test('lists interactive backends', { skip }, () => {
	const inventory = evaluate(GET_INVENTORY) as { backends: string[]; running: unknown };
	assert.ok(inventory.backends.includes('qtagg'), inventory.backends.join(', '));
	// No toolkit is running; on a machine without a display matplotlib says 'headless'.
	assert.ok(inventory.running === null || inventory.running === 'headless', String(inventory.running));
});

test('survives IPython blocking a Qt binding', { skip }, () => {
	const environment = evaluate(GET_ENVIRONMENT, '--deny') as { modules: string[] };
	const inventory = evaluate(GET_INVENTORY, '--deny') as { modules: string[] };
	assert.deepEqual(inventory.modules, environment.modules);
});

const hasIPython = hasMatplotlib && spawnSync(PYTHON, ['-I', '-c', 'import IPython, ipykernel']).status === 0;

test('reports the toolkit IPython locked and whether the kernel can start the macOS loop', { skip: hasIPython ? false : `${PYTHON} has no IPython or ipykernel` }, () => {
	const environment = evaluate(GET_ENVIRONMENT, '--ipython-osx') as { guiLock: string; macosxSupported: boolean };
	const loopMapHasMacosx = evaluate(`'macosx' in __import__('ipykernel.eventloops').eventloops.loop_map`);
	const ipythonBefore824 = evaluate(`__import__('IPython').version_info[:2] < (8, 24)`);
	assert.deepEqual(environment.guiLock, 'osx');
	assert.equal(environment.macosxSupported, loopMapHasMacosx || ipythonBefore824);
});
