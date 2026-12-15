'use strict';
// Standalone Node tests for the editor-context reply and the structure
// fallback. The handlers run unchanged against a minimal VS Code double and a
// real temporary workspace folder; only the editor, document and selection are
// faked.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { createHandlers } = require('../handlers.cjs');
const { outlineCode } = require('../outline.cjs');

const CODE_BUDGET = 6000;

function fakeDocument(root, rel, text, languageId = 'typescript') {
  const lines = text.split('\n');
  return {
    uri: { scheme: 'file', fsPath: path.join(root, rel), authority: '' },
    languageId,
    lineCount: lines.length,
    getText(range) {
      if (!range) return text;
      return lines.slice(range.start.line, range.end.line + 1).join('\n');
    },
  };
}

function fakeHost(root, editor) {
  return {
    UIKind: { Desktop: 1 },
    env: { uiKind: 1, remoteName: undefined },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ name: path.basename(root), uri: { scheme: 'file', fsPath: root, authority: '' } }],
      textDocuments: [],
    },
    window: { activeTextEditor: editor },
    Uri: { file: full => ({ scheme: 'file', fsPath: full, authority: '' }) },
    Position: class { constructor(line, character) { this.line = line; this.character = character; } },
    Range: class { constructor(start, end) { this.start = start; this.end = end; } },
    languages: { getDiagnostics: () => [] },
    DiagnosticSeverity: {},
    extensions: { getExtension: () => undefined },
  };
}

async function withHost(host, run) {
  const original = Module._load;
  try {
    Module._load = function (id, ...args) { return id === 'vscode' ? host : original.call(this, id, ...args); };
    return await run(createHandlers());
  } finally {
    Module._load = original;
  }
}

function workspace() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-editor-context-')));
  return { root, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const SMALL = [
  'import { readFile } from "node:fs";',
  'export function run(input) {',
  '  return readFile(input);',
  '}',
  '',
].join('\n');

const HUGE = [
  'import { readFile } from "node:fs";',
  'export function first() {',
  ...Array.from({ length: 400 }, (_, i) => `  const step${i} = ${i} + 1;`),
  '}',
  'export async function second(input) {',
  '  const secret = "PRIVATE_BODY";',
  ...Array.from({ length: 400 }, (_, i) => `  const tail${i} = ${i} * 2;`),
  '  return input;',
  '}',
  '',
].join('\n');

test('get_editor_context returns the real selection when code is selected', async t => {
  const { root, cleanup } = workspace();
  t.after(cleanup);
  fs.writeFileSync(path.join(root, 'app.js'), SMALL);
  const document = fakeDocument(root, 'app.js', SMALL, 'javascript');
  const editor = { document, selection: { isEmpty: false, start: { line: 1 }, end: { line: 3 } } };

  const text = await withHost(fakeHost(root, editor), dispatch => dispatch('get_editor_context', {}, {}));
  const payload = JSON.parse(text);

  assert.equal(payload.v, 1);
  assert.equal(payload.scope, 'selection');
  assert.equal(payload.path, 'app.js');
  assert.equal(payload.languageId, 'javascript');
  assert.equal(payload.startLine, 2);
  assert.equal(payload.endLine, 4);
  assert.equal(payload.chars, 'export function run(input) {\n  return readFile(input);\n}'.length);
  assert.equal(payload.code, 'export function run(input) {\n  return readFile(input);\n}');
  assert.equal(payload.outline, undefined);
});

test('get_editor_context returns the whole open file when nothing is selected', async t => {
  const { root, cleanup } = workspace();
  t.after(cleanup);
  fs.writeFileSync(path.join(root, 'app.js'), SMALL);
  const document = fakeDocument(root, 'app.js', SMALL, 'javascript');
  const editor = { document, selection: { isEmpty: true, start: { line: 0 }, end: { line: 0 } } };

  const payload = JSON.parse(await withHost(fakeHost(root, editor), dispatch => dispatch('get_editor_context', {}, {})));

  assert.equal(payload.scope, 'file');
  assert.equal(payload.startLine, 1);
  assert.equal(payload.endLine, 5);
  assert.equal(payload.code, SMALL);
});

test('an oversized file is answered with structure, never with a slice of the code', async t => {
  const { root, cleanup } = workspace();
  t.after(cleanup);
  fs.writeFileSync(path.join(root, 'big.js'), HUGE);
  assert.ok(HUGE.length > CODE_BUDGET);
  const document = fakeDocument(root, 'big.js', HUGE, 'javascript');
  const editor = { document, selection: { isEmpty: true, start: { line: 0 }, end: { line: 0 } } };

  const payload = JSON.parse(await withHost(fakeHost(root, editor), dispatch => dispatch('get_editor_context', {}, {})));

  assert.equal(payload.code, undefined, 'no partial code may be sent');
  assert.equal(payload.chars, HUGE.length);
  assert.ok(payload.outline.includes('1: import { readFile } from "node:fs";'));
  assert.ok(payload.outline.includes('2: export function first() {'));
  assert.ok(payload.outline.includes('404: export async function second(input) {'));
  // No body line survives into the structure.
  assert.ok(!payload.outline.includes('PRIVATE_BODY'));
  assert.ok(!payload.outline.includes('const step0'));
  assert.ok(!payload.outline.includes('const tail0'));
  assert.ok(text(payload).length <= 16000, 'the reply must fit the bridge text limit');
});

function text(payload) {
  return JSON.stringify(payload);
}

test('nothing open in the editor is reported as a coded, plain failure', async t => {
  const { root, cleanup } = workspace();
  t.after(cleanup);

  await assert.rejects(
    withHost(fakeHost(root, undefined), dispatch => dispatch('get_editor_context', {}, {})),
    /editor-context:no-editor/,
  );
});

test('an editor outside the workspace is refused, not read', async t => {
  const { root, cleanup } = workspace();
  t.after(cleanup);
  const outside = fakeDocument(path.dirname(root), 'outside.js', SMALL);
  outside.uri.fsPath = path.join(path.dirname(root), 'outside.js');

  await assert.rejects(
    withHost(fakeHost(root, { document: outside, selection: { isEmpty: true } }), dispatch => dispatch('get_editor_context', {}, {})),
    /editor-context:no-editor/,
  );
});

test('unexpected arguments are refused', async t => {
  const { root, cleanup } = workspace();
  t.after(cleanup);
  fs.writeFileSync(path.join(root, 'app.js'), SMALL);
  const editor = { document: fakeDocument(root, 'app.js', SMALL), selection: { isEmpty: true } };

  await assert.rejects(
    withHost(fakeHost(root, editor), dispatch => dispatch('get_editor_context', { path: 'app.js' }, {})),
    /Unexpected command arguments/,
  );
});

test('outlineCode lists declarations only and never emits a partial line', () => {
  const source = [
    'const helper = () => {',
    '  return 1',
    '}',
    'function second() {',
    '  if (true) { return 2 }',
    '}',
    `const minified = "${'y'.repeat(600)}";`,
  ].join('\n');

  const outline = outlineCode(source, { startLine: 10 });

  assert.ok(outline.includes('10: const helper = () => {'));
  assert.ok(outline.includes('13: function second() {'));
  // Control flow is not structure, and a very long line is omitted rather than cut.
  assert.ok(!outline.includes('if (true)'));
  assert.ok(!outline.includes('y'.repeat(100)));
  assert.ok(outline.includes('1 very long line omitted'));
  for (const entry of outline.split('\n')) {
    if (entry.startsWith('[')) continue;
    assert.match(entry, /^\d+: /);
  }
});

test('outlineCode says so when it recognises no declarations at all', () => {
  assert.match(outlineCode('   \n\n  \n'), /No declaration lines recognised/);
});
