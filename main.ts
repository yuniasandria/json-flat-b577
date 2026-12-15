import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';

// Flatten an array of nested JSON objects to dotted-key CSV.
// Nested plain objects become dotted columns; arrays are compact JSON
// strings; null/missing values are empty. Header is every column name
// sorted lexicographically; row order is preserved; fields follow
// RFC 4180 quoting.
//
// Speed shape: one JSON.parse, a path trie that interns each distinct
// dotted path to a column index exactly once (path strings are built
// once per distinct path, never per cell), sparse row arrays holding
// already-escaped cell strings, one sorted-column remap, and a single
// join for the whole output.

// One regex scan beats four indexOf scans on the benchmark shapes.
const ESC_RE = /[",\n\r]/;
function esc(s) {
  return ESC_RE.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s;
}

// Strings that are safe to embed verbatim in both JSON and CSV form:
// no quote, backslash, comma, newline, or control characters. A lone
// surrogate also disqualifies: JSON.stringify escapes it as \ud800
// (a verbatim embed would be mangled to U+FFFD on UTF-8 write).
// Valid surrogate pairs (emoji) stay on the fast path.
const UNSAFE_STR = /["\\,\n\r\u0000-\u001f]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

// Compact JSON for pathologically deep arrays, where JSON.stringify
// itself overflows the stack. Only reached via the RangeError catch
// in cell(), so common paths pay nothing. Same output as
// JSON.stringify for JSON.parse-produced values (non-finite numbers
// become null, strings escaped by JSON.stringify per string).
function stringifyDeep(root) {
  const out = [];
  const stack = [{ v: root }];
  while (stack.length > 0) {
    const item = stack.pop();
    if (item.s !== undefined) { out.push(item.s); continue; }
    const v = item.v;
    if (v === null) out.push('null');
    else if (typeof v === 'string') out.push(JSON.stringify(v));
    else if (typeof v === 'number') out.push(Number.isFinite(v) ? String(v) : 'null');
    else if (typeof v === 'boolean') out.push(v ? 'true' : 'false');
    else if (Array.isArray(v)) {
      stack.push({ s: ']' });
      for (let i = v.length - 1; i >= 0; i--) {
        stack.push({ v: v[i] });
        if (i > 0) stack.push({ s: ',' });
      }
      stack.push({ s: '[' });
    } else {
      const keys = Object.keys(v);
      stack.push({ s: '}' });
      for (let i = keys.length - 1; i >= 0; i--) {
        stack.push({ v: v[keys[i]] });
        stack.push({ s: JSON.stringify(keys[i]) + ':' });
        if (i > 0) stack.push({ s: ',' });
      }
      stack.push({ s: '{' });
    }
  }
  return out.join('');
}

// Format one leaf value as an already-escaped CSV cell.
function cell(v) {
  if (v === null) return '';
  const t = typeof v;
  if (t === 'string') return esc(v);
  if (t === 'object') {
    // Arrays: compact JSON string, then CSV-escaped. Fast paths build
    // the final escaped form directly for the common homogeneous
    // cases (all-safe-strings, all number/boolean); anything else
    // falls back to JSON.stringify + esc.
    const len = v.length;
    if (len === 0) return '[]';
    let allStr = true;
    let allPrim = true;
    for (let i = 0; i < len; i++) {
      const e = v[i];
      const et = typeof e;
      if (et === 'string') {
        allPrim = false;
        if (UNSAFE_STR.test(e)) { allStr = false; break; }
      } else if (et === 'boolean') {
        allStr = false;
      } else if (et === 'number') {
        // Non-finite (1e999 parses to Infinity) must fall back:
        // compact JSON renders it as null, join would print Infinity.
        if (e === Infinity || e === -Infinity) { allStr = false; allPrim = false; break; }
        allStr = false;
      } else {
        allStr = false;
        allPrim = false;
        break;
      }
    }
    if (allStr) {
      // JSON ["a","b"] CSV-escaped is "[""a"",""b""]" (with outer quotes)
      return '"[""' + v.join('""' + ',' + '""') + '""]"';
    }
    if (allPrim) {
      // JSON [1,true] contains a comma iff len > 1, never a quote.
      return len === 1 ? '[' + v[0] + ']' : '"[' + v.join(',') + ']"';
    }
    try {
      return esc(JSON.stringify(v));
    } catch (err) {
      if (!(err instanceof RangeError)) throw err;
      return esc(stringifyDeep(v));
    }
  }
  return String(v); // number / boolean, canonical form
}

function convert(text) {
  // Tolerate a BOM and empty/whitespace-only input (empty output);
  // both checks are O(1) on normal input, which starts with '['.
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (!/\S/.test(text)) return '';
  const data = JSON.parse(text);
  const rowsIn = Array.isArray(data) ? data : [data];
  // No early return for []: the header line is always emitted, so an
  // empty array yields just "\n", like [{}] yields "\n\n".

  const cols = []; // column index -> dotted path
  // Dotted path -> column index. Resolves duplicate flattened keys
  // ({"a":{"b":1},"a.b":2}) to one column, last value wins; the lookup
  // happens once per distinct trie node, never per cell.
  const colByPath = Object.create(null);
  // Trie node: { c: children (null-prototype map), col: index or -1,
  // path, keys/kids/kcols: cached schema of the last object seen at
  // this node, miss: schema mismatch count }
  // path is null only at the root: an empty-string key's path is ''
  // too, and its children are '.b' etc., not 'b'.
  const root = {
    c: Object.create(null), col: -1, path: null,
    keys: null, kids: null, kcols: null, miss: 0,
  };
  const rows = new Array(rowsIn.length);

  function intern(child) {
    const existing = colByPath[child.path];
    if (existing === undefined) {
      child.col = cols.length;
      colByPath[child.path] = child.col;
      cols.push(child.path);
    } else {
      child.col = existing;
    }
    return child.col;
  }

  // Recursive walk over one nested object. Depth is bounded by the
  // nesting depth of the input. Homogeneous inputs (the common case)
  // hit the cached schema: same keys in the same order reuse the
  // child nodes and their column indices with no trie lookups. A node
  // whose objects keep changing shape disables its schema cache after
  // a few misses so heterogeneous inputs pay no thrash cost.
  // Iterative twin of walk() for pathologically deep nesting (the
  // recursive walk overflows around depth 3-4k; JSON.parse itself
  // handles far deeper). Explicit frames preserve exact DFS order,
  // so duplicate-flattened-key last-wins semantics are unchanged.
  // No schema cache here: deep shapes are rare and trie lookups are
  // already O(depth).
  function walkDeep(obj, node, row) {
    const stack = [[obj, node, Object.keys(obj), 0]];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      const keys = frame[2];
      if (frame[3] >= keys.length) { stack.pop(); continue; }
      const k = keys[frame[3]++];
      const parent = frame[1];
      let child = parent.c[k];
      if (child === undefined) {
        child = {
          c: Object.create(null), col: -1,
          path: parent.path === null ? k : parent.path + '.' + k,
          keys: null, kids: null, kcols: null, miss: 0,
        };
        parent.c[k] = child;
      }
      const v = frame[0][k];
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
        stack.push([v, child, Object.keys(v), 0]);
      } else {
        row[child.col < 0 ? intern(child) : child.col] = cell(v);
      }
    }
  }

  function walk(obj, node, row, depth) {
    if (depth > 512) { walkDeep(obj, node, row); return; }
    const keys = Object.keys(obj);
    const cached = node.keys;
    if (cached !== null && cached !== false && cached.length !== keys.length) {
      if (++node.miss > 3) node.keys = false;
    }
    if (cached !== null && cached !== false && cached.length === keys.length) {
      let match = true;
      for (let i = 0; i < keys.length; i++) {
        if (keys[i] !== cached[i]) { match = false; break; }
      }
      if (match) {
        const kids = node.kids;
        const kcols = node.kcols;
        for (let i = 0; i < keys.length; i++) {
          const v = obj[keys[i]];
          if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
            walk(v, kids[i], row, depth + 1);
          } else {
            let c = kcols[i];
            if (c < 0) {
              c = kids[i].col < 0 ? intern(kids[i]) : kids[i].col;
              kcols[i] = c;
            }
            row[c] = cell(v);
          }
        }
        return;
      }
      if (++node.miss > 3) node.keys = false; // shape keeps changing
    }
    const cacheable = node.keys !== false;
    const children = node.c;
    const kids = cacheable ? new Array(keys.length) : null;
    const kcols = cacheable ? new Array(keys.length).fill(-1) : null;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      let child = children[k];
      if (child === undefined) {
        child = {
          c: Object.create(null), col: -1,
          path: node.path === null ? k : node.path + '.' + k,
          keys: null, kids: null, kcols: null, miss: 0,
        };
        children[k] = child;
      }
      if (cacheable) kids[i] = child;
      const v = obj[k];
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
        walk(v, child, row, depth + 1);
      } else {
        const c = child.col < 0 ? intern(child) : child.col;
        if (cacheable) kcols[i] = c;
        row[c] = cell(v);
      }
    }
    if (cacheable) {
      node.keys = keys;
      node.kids = kids;
      node.kcols = kcols;
    }
  }

  for (let r = 0; r < rowsIn.length; r++) {
    const row = [];
    const item = rowsIn[r];
    if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
      walk(item, root, row, 0);
    }
    // Non-object rows (outside the spec) become empty rows.
    rows[r] = row;
  }

  const n = cols.length;
  const order = new Array(n);
  for (let i = 0; i < n; i++) order[i] = i;
  order.sort((a, b) => (cols[a] < cols[b] ? -1 : cols[a] > cols[b] ? 1 : 0));

  const lines = new Array(rows.length + 1);
  const header = new Array(n);
  for (let i = 0; i < n; i++) header[i] = esc(cols[order[i]]);
  lines[0] = header.join(',');

  // Remap discovery-order columns to sorted positions once, then emit
  // each sparse row into a dense pre-filled array for one fast join.
  const remap = new Array(n);
  for (let i = 0; i < n; i++) remap[order[i]] = i;
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    const out = new Array(n).fill('');
    for (let c = 0; c < row.length; c++) {
      const v = row[c];
      if (v !== undefined) out[remap[c]] = v;
    }
    lines[r + 1] = out.join(',');
  }
  return lines.join('\n') + '\n';
}

if (existsSync('/input')) {
  mkdirSync('/output', { recursive: true });
  const names = readdirSync('/input').filter((name) => name.endsWith('.in'));
  names.sort();
  for (const name of names) {
    const text = readFileSync('/input/' + name, 'utf8');
    writeFileSync('/output/' + name.slice(0, -3) + '.out', convert(text));
  }
} else {
  process.stdout.write(convert(readFileSync(0, 'utf8')));
}
