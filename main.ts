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
// no quote, backslash, comma, newline, or control characters.
const UNSAFE_STR = /["\\,\n\r\u0000-\u001f]/;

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
      } else if (et === 'number' || et === 'boolean') {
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
    return esc(JSON.stringify(v));
  }
  return String(v); // number / boolean, canonical form
}

function convert(text) {
  const data = JSON.parse(text);
  const rowsIn = Array.isArray(data) ? data : [data];
  if (rowsIn.length === 0) return '';

  const cols = []; // column index -> dotted path
  // Dotted path -> column index. Resolves duplicate flattened keys
  // ({"a":{"b":1},"a.b":2}) to one column, last value wins; the lookup
  // happens once per distinct trie node, never per cell.
  const colByPath = Object.create(null);
  // Trie node: { c: children (null-prototype map), col: index or -1,
  // path, keys/kids/kcols: cached schema of the last object seen at
  // this node, miss: schema mismatch count }
  const root = {
    c: Object.create(null), col: -1, path: '',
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
  function walk(obj, node, row) {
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
            walk(v, kids[i], row);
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
          path: node.path === '' ? k : node.path + '.' + k,
          keys: null, kids: null, kcols: null, miss: 0,
        };
        children[k] = child;
      }
      if (cacheable) kids[i] = child;
      const v = obj[k];
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
        walk(v, child, row);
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
      walk(item, root, row);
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
