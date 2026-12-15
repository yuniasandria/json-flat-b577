# Fastest Nested JSON Flattener to Dotted CSV

Flattens a JSON array of nested objects into CSV with dotted column names.

- Nested plain objects become dotted columns (`user.name`).
- Arrays are kept as compact JSON strings.
- `null` and missing values are empty fields.
- The header lists every column name sorted lexicographically.
- Row order is preserved; fields use RFC 4180 quoting.

## Usage

Reads a JSON array from stdin and writes CSV to stdout:

```sh
node main.ts < input.json > output.csv
```

If an `/input` directory exists, every `/input/<id>.in` file is converted
to `/output/<id>.out` instead.

Example input:

```json
[{"id":1,"user":{"name":"Ada","age":30}},{"id":2,"user":{"name":"Bob, Jr."},"active":true}]
```

Output:

```csv
active,id,user.age,user.name
,1,30,Ada
true,2,,"Bob, Jr."
```

## How it stays fast

One `JSON.parse`, a path trie that interns each distinct dotted path to a
column index exactly once (path strings are built once per distinct path,
never per cell), sparse row arrays of already-escaped cells, one
sorted-column remap, and a single join for the whole output.
