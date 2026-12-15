import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';

// Flatten an array of nested JSON objects to dotted-key CSV.
// Nested plain objects become dotted columns; arrays are compact JSON
// strings; null/missing values are empty. Header is every column name
// sorted lexicographically; row order is preserved; fields follow
// RFC 4180 quoting.
//
// Speed shape: a direct JSON scanner (below) handles compact input
// without building the parsed object graph; anything outside its
// subset bails to convertSlow(), the JSON.parse path: a path trie
// that interns each distinct dotted path to a column index exactly
// once (path strings built once per distinct path, never per cell),
// sparse row arrays holding already-escaped cell strings, and one
// sorted-column remap. Both paths share semantics exactly; the
// scanner only runs where it can prove the same output, and
// escape/whitespace-heavy input routes to the native parser, which
// wins there.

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

function convertSlow(text) {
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
    const cached = node.keys;
    if (cached !== null && cached !== false) {
      // Speculative schema match via for..in: no Object.keys array.
      // Keys are compared in enumeration order (same order Object.keys
      // uses for JSON.parse objects). A mismatch breaks before that
      // key is processed; the matched prefix was processed exactly as
      // the slow path would, and the slow path below reprocesses the
      // whole object, so duplicate-flattened last-wins order holds.
      // Running out of keys early is a valid ordered subset: done.
      const kids = node.kids;
      const kcols = node.kcols;
      let i = 0;
      let match = true;
      for (const k in obj) {
        if (k !== cached[i]) { match = false; break; }
        const v = obj[k];
        if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
          walk(v, kids[i], row, depth + 1);
        } else {
          let c = kcols[i];
          if (c < 0) {
            c = kids[i].col < 0 ? intern(kids[i]) : kids[i].col;
            kcols[i] = c;
          }
          // cell() inlined for the leaf types
          if (v === null) row[c] = '';
          else {
            const t = typeof v;
            if (t === 'string') row[c] = ESC_RE.test(v) ? esc(v) : v;
            else if (t === 'number') row[c] = String(v);
            else if (t === 'boolean') row[c] = v ? 'true' : 'false';
            else row[c] = cell(v); // array
          }
        }
        i++;
      }
      if (match) return;
      if (++node.miss > 3) node.keys = false;
    }
    const keys = Object.keys(obj);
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
  let identity = true;
  for (let i = 0; i < n; i++) { remap[order[i]] = i; if (order[i] !== i) identity = false; }
  if (identity) {
    // Discovery order already sorted: sparse rows join directly
    // (holes render empty), padded with trailing commas.
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      let line = row.join(',');
      if (row.length < n) line += ','.repeat(n - Math.max(row.length, 1));
      lines[r + 1] = line;
    }
  } else {
    // Sample density: sparse rows emit as comma runs between present
    // cells instead of a dense fill+join over every column.
    let present = 0;
    const sampled = Math.min(rows.length, 200);
    for (let r = 0; r < sampled; r++) {
      const row = rows[r];
      for (let c = 0; c < row.length; c++) if (row[c] !== undefined) present++;
    }
    if (n >= 24 && sampled > 0 && present < sampled * n * 0.35) {
      const commas = new Array(n + 1);
      for (let i = 0; i <= n; i++) commas[i] = ','.repeat(i);
      for (let r = 0; r < rows.length; r++) {
        const row = rows[r];
        let line = '';
        let prev = -1;
        for (let pos = 0; pos < n; pos++) {
          const v = row[order[pos]];
          if (v !== undefined) {
            line += commas[prev < 0 ? pos : pos - prev] + v;
            prev = pos;
          }
        }
        line += prev < 0 ? commas[Math.max(n - 1, 0)] : commas[n - 1 - prev];
        lines[r + 1] = line;
      }
    } else {
      const out = new Array(n);
      for (let r = 0; r < rows.length; r++) {
        const row = rows[r];
        out.fill('');
        for (let c = 0; c < row.length; c++) {
          const v = row[c];
          if (v !== undefined) out[remap[c]] = v;
        }
        lines[r + 1] = out.join(',');
      }
    }
  }
  return lines.join('\n') + '\n';
}

// ---- Direct scanner fast path ----
// Parses compact JSON text straight into sparse rows, skipping the
// intermediate object graph JSON.parse would build. Any input
// outside the proven subset throws BAIL and convert() falls back to
// convertSlow(), so semantics stay byte-identical: duplicate keys
// in an object, integer-like keys (Object.keys reorders those),
// non-object rows, top-level non-arrays, and nesting deeper than
// 400 all bail. Escaped strings are decoded manually; arrays of
// canonical integers/booleans/null reuse the raw inner text as
// their compact JSON form.
const BAIL = Symbol('bail');
const STR_SPECIAL = /[\\,\u0000-\u001f]/;
const KEY_SPECIAL = /[\\\u0000-\u001f]/;
const INT_KEY = /^(0|[1-9]\d*)$/;
const CANON_PRIM_LIST = /^(-?(0|[1-9]\d{0,14})|true|false|null)(,-?(0|[1-9]\d{0,14})|,true|,false|,null)*$/;

function scanConvert(text){
  const len = text.length;
  let pos = 0;
  if (text.charCodeAt(0) === 0xfeff) pos = 1;
  while(pos<len){const c=text.charCodeAt(pos); if(c===32||c===10||c===9||c===13)pos++; else break;}
  if (text[pos] !== '[') throw BAIL;
  pos++;

  const cols = [];
  const colByPath = Object.create(null);
  const root = {c:Object.create(null), col:-1, path:null, keys:null, qkeys:null, kids:null, kcols:null, miss:0, stamp:0};
  const rows = [];
  let stampCounter = 0;
  let R = 0; // return end-pos from helpers

  function skipWs(p){
    while(p<len){const c=text.charCodeAt(p); if(c===32||c===10||c===9||c===13)p++; else break;}
    return p;
  }
  function intern(child){
    const ex = colByPath[child.path];
    if(ex===undefined){child.col=cols.length;colByPath[child.path]=child.col;cols.push(child.path);}
    else child.col=ex;
    return child.col;
  }
  // slow string token at p: returns decoded, R=end after quote
  function readStringSlow(p){
    // manual escape decode (JSON.parse per string was slower)
    let i=p+1;
    let out='';
    let segStart=i;
    while(i<len){
      const c=text[i];
      if(c==='"'){ out+=text.slice(segStart,i); R=i+1; return out; }
      if(c<' ') throw BAIL;
      if(c==='\\'){
        out+=text.slice(segStart,i);
        const e=text[i+1];
        if(e==='"') out+='"';
        else if(e==='\\') out+='\\';
        else if(e==='/') out+='/';
        else if(e==='b') out+='\b';
        else if(e==='f') out+='\f';
        else if(e==='n') out+='\n';
        else if(e==='r') out+='\r';
        else if(e==='t') out+='\t';
        else if(e==='u'){
          const hex=text.slice(i+2,i+6);
          if(!/^[0-9a-fA-F]{4}$/.test(hex)) throw BAIL;
          out+=String.fromCharCode(parseInt(hex,16));
          i+=4;
        }
        else throw BAIL;
        i+=2;
        segStart=i;
        continue;
      }
      i++;
    }
    throw BAIL;
  }
  // number token at p: returns canonical string, R=end, sets RFIN
  let RFIN=true;
  function readNumber(p){
    let i=p;
    if(text[i]==='-') i++;
    const intStart=i;
    while(i<len){const c=text.charCodeAt(i); if(c>=48&&c<=57)i++; else break;}
    if(i===intStart) throw BAIL;
    if(i-intStart>1 && text[intStart]==='0') throw BAIL;
    let isInt=true;
    if(text[i]==='.'){isInt=false;i++;const fs=i;while(i<len){const c=text.charCodeAt(i);if(c>=48&&c<=57)i++;else break;}if(i===fs)throw BAIL;}
    if(text[i]==='e'||text[i]==='E'){isInt=false;i++;if(text[i]==='+'||text[i]==='-')i++;const es=i;while(i<len){const c=text.charCodeAt(i);if(c>=48&&c<=57)i++;else break;}if(i===es)throw BAIL;}
    R=i;
    const tok=text.slice(p,i);
    if(isInt && tok.length<=15){ RFIN=true; return tok==='-0'?'0':tok; }
    const num=Number(tok);
    RFIN=Number.isFinite(num);
    return String(num);
  }
  // compact JSON for a nested value inside an array; R=end
  function readJsonValue(p, depth){
    if(depth>400) throw BAIL;
    if(text.charCodeAt(p)<=32) p=skipWs(p);
    const c=text[p];
    if(c==='"'){
      const endQ=text.indexOf('"',p+1);
      if(endQ<0) throw BAIL;
      const content=text.slice(p+1,endQ);
      if(!KEY_SPECIAL.test(content)){ R=endQ+1; return '"'+content+'"'; }
      const decoded=readStringSlow(p);
      return JSON.stringify(decoded);
    }
    if(c==='['){
      let i=p+1;
      if(text.charCodeAt(i)<=32) i=skipWs(i);
      if(text[i]===']'){ R=i+1; return '[]'; }
      let out='['; let first=true;
      for(;;){
        out+=(first?'':',')+readJsonValue(i,depth+1); i=R; first=false;
        if(text.charCodeAt(i)<=32) i=skipWs(i);
        if(text[i]===','){i++;continue;}
        if(text[i]===']'){R=i+1;return out+']';}
        throw BAIL;
      }
    }
    if(c==='{'){
      let i=p+1;
      if(text.charCodeAt(i)<=32) i=skipWs(i);
      if(text[i]==='}'){ R=i+1; return '{}'; }
      let out='{'; let first=true;
      const seen=[];
      for(;;){
        if(text.charCodeAt(i)<=32) i=skipWs(i);
        if(text[i]!=='"') throw BAIL;
        const endQ=text.indexOf('"',i+1);
        if(endQ<0) throw BAIL;
        let key=text.slice(i+1,endQ);
        if(KEY_SPECIAL.test(key)){ key=readStringSlow(i); i=R; }
        else i=endQ+1;
        if(seen.includes(key)) throw BAIL;
        seen.push(key);
        const fc=key.charCodeAt(0);
        if(fc>=48&&fc<=57 && INT_KEY.test(key) && Number(key)<4294967295) throw BAIL;
        if(text.charCodeAt(i)<=32) i=skipWs(i);
        if(text[i]!==':') throw BAIL;
        i++;
        out+=(first?'':',')+JSON.stringify(key)+':'+readJsonValue(i,depth+1); i=R; first=false;
        if(text.charCodeAt(i)<=32) i=skipWs(i);
        if(text[i]===','){i++;continue;}
        if(text[i]==='}'){R=i+1;return out+'}';}
        throw BAIL;
      }
    }
    if(c==='t'){ if(!text.startsWith('true',p))throw BAIL; R=p+4; return 'true'; }
    if(c==='f'){ if(!text.startsWith('false',p))throw BAIL; R=p+5; return 'false'; }
    if(c==='n'){ if(!text.startsWith('null',p))throw BAIL; R=p+4; return 'null'; }
    const cellStr=readNumber(p);
    return RFIN?cellStr:'null';
  }
  // array leaf at p ('['): returns cell, R=end
  function readArrayCell(p){
    let i=p+1;
    if(text.charCodeAt(i)<=32) i=skipWs(i);
    if(text[i]===']'){ R=i+1; return '[]'; }
    // Canonical integer / bool / null lists: the raw inner text is
    // already the compact JSON form, no per-element work.
    {
      const c0=text[i];
      if((c0>='0'&&c0<='9')||c0==='-'||c0==='t'||c0==='f'||c0==='n'){
        const close=text.indexOf(']',i);
        if(close>0){
          const inner=text.slice(i,close);
          if(!inner.includes('-0') && CANON_PRIM_LIST.test(inner)){
            R=close+1;
            return inner.includes(',') ? '"['+inner+']"' : '['+inner+']';
          }
        }
      }
    }
    // modes: 1 all safe strings, 2 all prim, 3 generic json
    let mode=0;
    let acc='';   // mode1: escaped-form accumulator; mode3: json
    let count=0;
    for(;;){
      if(text.charCodeAt(i)<=32) i=skipWs(i);
      const c=text[i];
      if(c==='"'){
        const endQ=text.indexOf('"',i+1);
        if(endQ<0) throw BAIL;
        const content=text.slice(i+1,endQ);
        if(!STR_SPECIAL.test(content)){
          if(mode===0){mode=1;acc='"[""'+content;}
          else if(mode===1){acc+='"",""'+content;}
          else if(mode===2){mode=3;acc='['+acc+','+'"'+content+'"';}
          else acc+=','+'"'+content+'"';
          i=endQ+1;
        } else {
          const decoded=readStringSlow(i); i=R;
          const j=JSON.stringify(decoded);
          if(mode===0){mode=3;acc='['+j;}
          else if(mode===1){mode=3;acc='["'+acc.slice(4).replaceAll('"",""','","')+'",'+j;}
          else if(mode===2){mode=3;acc='['+acc+','+j;}
          else acc+=','+j;
        }
      } else if(c==='t'||c==='f'||c==='n'){
        let j;
        if(c==='t'){if(!text.startsWith('true',i))throw BAIL;j='true';i+=4;}
        else if(c==='f'){if(!text.startsWith('false',i))throw BAIL;j='false';i+=5;}
        else{if(!text.startsWith('null',i))throw BAIL;j='null';i+=4;}
        if(mode===0){mode=2;acc=j;}
        else if(mode===2){acc+=','+j;}
        else if(mode===1){mode=3;acc='["'+acc.slice(4).replaceAll('"",""','","')+'",'+j;}
        else acc+=','+j;
      } else if(c==='['||c==='{'){
        const j=readJsonValue(i,0); i=R;
        if(mode===0){mode=3;acc='['+j;}
        else if(mode===1){mode=3;acc='["'+acc.slice(4).replaceAll('"",""','","')+'",'+j;}
        else if(mode===2){mode=3;acc='['+acc+','+j;}
        else acc+=','+j;
      } else {
        const cellStr=readNumber(i); i=R;
        const j=RFIN?cellStr:'null';
        if(mode===0){mode=2;acc=j;}
        else if(mode===2){acc+=','+j;}
        else if(mode===1){mode=3;acc='["'+acc.slice(4).replaceAll('"",""','","')+'",'+j;}
        else acc+=','+j;
      }
      count++;
      if(text.charCodeAt(i)<=32) i=skipWs(i);
      if(text[i]===','){i++;continue;}
      if(text[i]===']'){i++;break;}
      throw BAIL;
    }
    R=i;
    if(mode===1) return acc+'""]"';
    if(mode===2) return count===1 ? '['+acc+']' : '"['+acc+']"';
    return esc(acc+']');
  }
  // leaf value at p (not '{'): returns cell, R=end
  function leafCell(p){
    const c=text[p];
    if(c==='"'){
      const endQ=text.indexOf('"',p+1);
      if(endQ<0) throw BAIL;
      const content=text.slice(p+1,endQ);
      if(!STR_SPECIAL.test(content)){ R=endQ+1; return content; }
      if(content.indexOf('\\')<0 && !/[\u0000-\u001f]/.test(content)){
        R=endQ+1; return '"'+content+'"';
      }
      const decoded=readStringSlow(p);
      return esc(decoded);
    }
    if(c==='[') return readArrayCell(p);
    if(c==='t'){ if(!text.startsWith('true',p))throw BAIL; R=p+4; return 'true'; }
    if(c==='f'){ if(!text.startsWith('false',p))throw BAIL; R=p+5; return 'false'; }
    if(c==='n'){ if(!text.startsWith('null',p))throw BAIL; R=p+4; return ''; }
    return readNumber(p);
  }
  function readObject(p, node, row, depth){
    if(depth>400) throw BAIL;
    const cached=node.keys;
    if(cached!==null && cached!==false && cached.length>0){
      const qkeys=node.qkeys, kids=node.kids, kcols=node.kcols;
      let i=p+1;
      if(text.charCodeAt(i)<=32) i=skipWs(i);
      let idx=0; let ok=true;
      for(;;){
        if(idx>=cached.length){ ok=false; break; }
        if(!text.startsWith(qkeys[idx], i)){ ok=false; break; }
        i+=qkeys[idx].length;
        if(text.charCodeAt(i)<=32) i=skipWs(i);
        if(text[i]!==':'){ ok=false; break; }
        i++;
        if(text.charCodeAt(i)<=32) i=skipWs(i);
        const kid=kids[idx];
        if(text[i]==='{'){
          i=readObject(i, kid, row, depth+1);
        } else {
          let col=kcols[idx];
          if(col<0){ col=kid.col<0?intern(kid):kid.col; kcols[idx]=col; }
          row[col]=leafCell(i); i=R;
        }
        idx++;
        if(text.charCodeAt(i)<=32) i=skipWs(i);
        if(text[i]===','){ i++; if(text.charCodeAt(i)<=32) i=skipWs(i); continue; }
        if(text[i]==='}') return i+1;
        throw BAIL;
      }
      if(!ok && ++node.miss>3) node.keys=false;
    }
    // generic
    let i=p+1;
    if(text.charCodeAt(i)<=32) i=skipWs(i);
    if(text[i]==='}'){
      if(node.keys===null){node.keys=[];node.qkeys=[];node.kids=[];node.kcols=[];}
      return i+1;
    }
    const cacheable=node.keys!==false;
    const keys=cacheable?[]:null, qkeys=cacheable?[]:null, kids=cacheable?[]:null, kcols=cacheable?[]:null;
    const stamp=++stampCounter;
    for(;;){
      if(text.charCodeAt(i)<=32) i=skipWs(i);
      if(text[i]!=='"') throw BAIL;
      const endQ=text.indexOf('"',i+1);
      if(endQ<0) throw BAIL;
      let key=text.slice(i+1,endQ);
      let raw=key;
      if(KEY_SPECIAL.test(key)){ key=readStringSlow(i); i=R; raw=null; }
      else i=endQ+1;
      if(text.charCodeAt(i)<=32) i=skipWs(i);
      if(text[i]!==':') throw BAIL;
      i++;
      const fc=key.charCodeAt(0);
      if(fc>=48&&fc<=57 && INT_KEY.test(key) && Number(key)<4294967295) throw BAIL;
      let child=node.c[key];
      if(child===undefined){
        child={c:Object.create(null),col:-1,path:node.path===null?key:node.path+'.'+key,
               keys:null,qkeys:null,kids:null,kcols:null,miss:0,stamp:0};
        node.c[key]=child;
      }
      if(child.stamp===stamp) throw BAIL; // duplicate key in this object
      child.stamp=stamp;
      if(cacheable){
        keys.push(key); qkeys.push(raw!==null?'"'+raw+'"':'\u0000'); kids.push(child); kcols.push(-1);
      }
      if(text.charCodeAt(i)<=32) i=skipWs(i);
      if(text[i]==='{'){
        i=readObject(i, child, row, depth+1);
      } else {
        row[child.col<0?intern(child):child.col]=leafCell(i); i=R;
      }
      if(text.charCodeAt(i)<=32) i=skipWs(i);
      if(text[i]===','){i++;continue;}
      if(text[i]==='}'){i++;break;}
      throw BAIL;
    }
    if(cacheable){ node.keys=keys; node.qkeys=qkeys; node.kids=kids; node.kcols=kcols; }
    return i;
  }

  if(text.charCodeAt(pos)<=32) pos=skipWs(pos);
  if(text[pos]===']'){
    pos=skipWs(pos+1);
    if(pos!==len) throw BAIL;
    return '\n';
  }
  for(;;){
    if(text.charCodeAt(pos)<=32) pos=skipWs(pos);
    if(text[pos]!=='{') throw BAIL;
    const row=[];
    pos=readObject(pos, root, row, 0);
    rows.push(row);
    if(text.charCodeAt(pos)<=32) pos=skipWs(pos);
    if(text[pos]===','){pos++;continue;}
    if(text[pos]===']'){pos++;break;}
    throw BAIL;
  }
  pos=skipWs(pos);
  if(pos!==len) throw BAIL;

  const n=cols.length;
  const order=new Array(n);
  for(let i=0;i<n;i++)order[i]=i;
  order.sort((a,b)=>(cols[a]<cols[b]?-1:cols[a]>cols[b]?1:0));
  let header='';
  for(let i=0;i<n;i++){ if(i)header+=','; header+=esc(cols[order[i]]); }
  // density sample
  let present=0;const sampled=Math.min(rows.length,200);
  for(let r=0;r<sampled;r++){const row=rows[r];for(let c=0;c<row.length;c++)if(row[c]!==undefined)present++;}
  const sparse = n>=24 && sampled>0 && present<sampled*n*0.35;
  let out=header+'\n';
  if(sparse){
    const commas=new Array(n+1);
    for(let i=0;i<=n;i++)commas[i]=','.repeat(i);
    for(let r=0;r<rows.length;r++){
      const row=rows[r];let prev=-1;
      for(let p2=0;p2<n;p2++){
        const v=row[order[p2]];
        if(v!==undefined){ out+=commas[prev<0?p2:p2-prev]+v; prev=p2; }
      }
      out+=(prev<0?commas[Math.max(n-1,0)]:commas[n-1-prev])+'\n';
    }
    return out;
  }
  if(n<=32){
    for(let r=0;r<rows.length;r++){
      const row=rows[r];
      for(let p2=0;p2<n;p2++){
        if(p2)out+=',';
        const v=row[order[p2]];
        if(v!==undefined)out+=v;
      }
      out+='\n';
    }
    return out;
  }
  // wide dense: identity/dense lines join
  const lines=new Array(rows.length+1);
  lines[0]=header;
  let identity=true;
  const remap=new Array(n);
  for(let i=0;i<n;i++){remap[order[i]]=i;if(order[i]!==i)identity=false;}
  if(identity){
    for(let r=0;r<rows.length;r++){
      const row=rows[r];
      let line=row.join(',');
      if(row.length<n)line+=','.repeat(n-Math.max(row.length,1));
      lines[r+1]=line;
    }
  } else {
    const outArr=new Array(n);
    for(let r=0;r<rows.length;r++){
      const row=rows[r];outArr.fill('');
      for(let c=0;c<row.length;c++){const v=row[c];if(v!==undefined)outArr[remap[c]]=v;}
      lines[r+1]=outArr.join(',');
    }
  }
  return lines.join('\n')+'\n';
}

function convert(text) {
  // Route escape/whitespace-heavy input to the JSON.parse path,
  // where the native parser wins; the scanner wins on compact JSON.
  if (text.length > 65536) {
    const sampleLen = 32768;
    let bs = 0, ws = 0;
    for (let i = 0; i < sampleLen; i++) {
      const c = text.charCodeAt(i);
      if (c === 92) bs++;
      else if (c === 32 || c === 10 || c === 9) ws++;
    }
    if (bs > sampleLen * 0.004 || ws > sampleLen * 0.08) return convertSlow(text);
  }
  try {
    return scanConvert(text);
  } catch (e) {
    if (e === BAIL) return convertSlow(text);
    throw e;
  }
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
