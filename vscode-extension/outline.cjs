'use strict';
/**
 * Structure-only view of a block of code: ONE line per declaration, never a
 * body, never a partial line.
 *
 * This is what Sentinel sends when the real code is too large to send in one
 * go. Slicing a huge file would hand the model a body cut off mid-function and
 * invite it to guess the rest; a declaration map is honest about what was not
 * shown.
 *
 * "Structure" means top-level declarations and the members of a type — not the
 * statements inside a function body. Scope is tracked with braces (C-family,
 * JS/TS, Go, Rust, Java, C#…) and with indentation for brace-less languages, so
 * a `const` inside a function is not mistaken for the file's shape.
 */

const MAX_ENTRIES = 200;
const MAX_CHARS = 6000;
/**
 * A single source line longer than this is omitted rather than cut: a partial
 * line can be a function body cut in half, which is exactly what this exists
 * to avoid.
 */
const MAX_LINE = 400;
/** One indentation step, in spaces (a tab counts as this many). */
const INDENT_STEP = 4;

/** Lines that look like a declaration but are control flow, not structure. */
const CONTROL_FLOW = /^\s*(?:if|else|for|while|switch|catch|return|do|try|case|default|await|throw)\b/;

const IMPORT_RE =
  /^\s*(?:import\b.*|from\s+[\w.]+\s+import\b.*|#include\b.*|use\s+[\w:{}, *]+;.*|require\s*\(.*|@import\b.*|using\s+namespace\b.*|package\s+[\w.]+;?.*|export\s+\{[^}]*\}.*)$/;

const DECLARATIONS = [
  // JavaScript / TypeScript / JSX and friends
  /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*=/,
  /^\s*(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:declare\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:declare\s+)?(?:namespace|module)\s+([A-Za-z_$][\w$]*)/,
  // Python
  /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/,
  /^\s*class\s+([A-Za-z_]\w*)/,
  // Go
  /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/,
  /^\s*type\s+([A-Za-z_]\w*)/,
  // Rust
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)/,
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|impl|mod)\s+([A-Za-z_]\w*)/,
  // Java / C# / C / C++ / Kotlin / Swift style declarations
  /^\s*(?:public\s+|private\s+|internal\s+|protected\s+|static\s+|final\s+|sealed\s+|abstract\s+|partial\s+|open\s+|data\s+)*(?:class|interface|struct|enum|record|object|protocol)\s+([A-Za-z_]\w*)/,
  /^\s*(?:[A-Za-z_][\w:<>,\[\].*\s&]*\s+)+([A-Za-z_]\w*)\s*\([^;{}]*\)\s*(?:const\s*)?(?:\{|$)/,
];

/** Declarations that open a block whose members are themselves structure. */
const TYPE_DECLARATION =
  /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:public\s+|private\s+|internal\s+|protected\s+|static\s+|final\s+|sealed\s+|abstract\s+|partial\s+|open\s+|data\s+)*(?:class|interface|struct|enum|record|object|protocol|namespace|module|trait|impl)\b/;

const isDeclaration = line => {
  if (CONTROL_FLOW.test(line)) return false;
  return DECLARATIONS.some(pattern => pattern.test(line));
};

const indentOf = line => {
  const lead = /^[ \t]*/.exec(line)[0];
  let width = 0;
  for (const char of lead) width += char === '\t' ? INDENT_STEP : 1;
  return width;
};

/** Braces in textual order; strings and comments are removed first so quotes cannot drift the count. */
const braces = line =>
  line
    .replace(/\\./g, '')
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
    .replace(/'(?:[^'\\]|\\.)*'/g, "''")
    .replace(/`(?:[^`\\]|\\.)*`/g, '``')
    .replace(/\/\*.*?\*\//g, '')
    .replace(/\/\/.*$/, '')
    .replace(/[^{}]/g, '');

/**
 * @param {string} text   the code to summarise
 * @param {{ startLine?: number }} [options] 1-based line number of the first line of `text`
 * @returns {string} one `line: signature` entry per declaration, plus an honest
 *   note when declarations or very long lines were left out.
 */
function outlineCode(text, { startLine = 1 } = {}) {
  const lines = String(text).split(/\r\n|\r|\n/);
  const baseIndent = lines.reduce((least, line) => (line.trim() ? Math.min(least, indentOf(line)) : least), Infinity);
  const floor = Number.isFinite(baseIndent) ? baseIndent : 0;

  const entries = [];
  /** 'type' while inside a class/interface/struct body, 'other' inside a function body. */
  const scope = [];
  let total = 0;
  let skippedLong = 0;
  let truncated = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const sequence = braces(line);
    if (line.trim()) {
      const inBody = scope.length > 0 && scope[scope.length - 1] === 'other';
      const structural = IMPORT_RE.test(line) ||
        (!inBody && indentOf(line) <= floor + INDENT_STEP && isDeclaration(line));
      if (structural) {
        // Never emit part of a line: a cut line can be a body cut mid-function.
        if (line.length > MAX_LINE) {
          skippedLong++;
        } else {
          const entry = `${startLine + i}: ${line.trim().replace(/\s+/g, ' ')}`;
          if (entries.length >= MAX_ENTRIES || total + entry.length + 1 > MAX_CHARS) {
            truncated = true;
            break;
          }
          entries.push(entry);
          total += entry.length + 1;
        }
      }
    }
    const kind = TYPE_DECLARATION.test(line) ? 'type' : 'other';
    let opened = 0;
    for (const brace of sequence) {
      if (brace === '}') scope.pop();
      else scope.push(opened++ === 0 ? kind : 'other');
    }
  }

  if (entries.length === 0) {
    return `[No declaration lines recognised in ${lines.length} lines of code.]`;
  }
  const notes = [];
  if (truncated) notes.push('later declarations are not listed');
  if (skippedLong) notes.push(`${skippedLong} very long line${skippedLong === 1 ? '' : 's'} omitted`);
  return entries.join('\n') + (notes.length ? `\n[Structure truncated — ${notes.join('; ')}.]` : '');
}

module.exports = { outlineCode, MAX_CHARS, MAX_ENTRIES, MAX_LINE };
