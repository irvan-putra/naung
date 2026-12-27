# Why a try/catch/finally costs branch coverage under Node's reporter

The gate runs `node --test --experimental-test-coverage` and asks for 100 on statements, branches,
functions and lines. Node's branch figure is derived from V8 block ranges, not from a branch map,
and one V8 shape is reported as an uncovered range no test can reach: the `finally` clause of a
`try`/`catch`/`finally`.

## The measurement

A four-line function, every line of it executed by its test:

```js
function reply(ok) {
  const ctrl = { cleared: false };
  try {
    if (!ok) throw new Error('boom');
    return 'done';
  } catch (err) {
    return 'failed';
  } finally {
    ctrl.cleared = true;
  }
}
```

with a test that calls `reply(true)` and `reply(false)`, reports:

```
file      | line % | branch % | funcs %
shapes2.js | 100.00 |    75.00 |  100.00
```

V8 emits four ranges for that function. Three carry a count; the range for the `finally` clause
carries zero even though the clause ran on both calls. Node counts that range as a branch, so the
file cannot reach 100 branches however many tests are written.

## The control shapes

| shape | line % | branch % | funcs % |
| --- | --- | --- | --- |
| `try` / `finally` | 100.00 | 100.00 | 100.00 |
| `try` / `catch` | 100.00 | 100.00 | 100.00 |
| `try` / `catch` / `finally` | 100.00 | 75.00 | 100.00 |

So the cost belongs to the three-clause shape alone.

## Reproducing it

```sh
node --test --experimental-test-coverage --test-coverage-exclude='*.test.cjs' shapes2.test.cjs
```

and, to see which range is counted as uncovered, run the same test with `NODE_V8_COVERAGE` set and
merge each function's ranges by offset across the coverage files: the `finally` range is the one
with count 0.

## What it means for this repository

`dc.js` sits below 100 branches for this reason and no other: its Fenrir reply function is the
three-clause shape, and every line of it runs under `dc-fenrir.test.cjs`. The gate reports the
measured figure. Nothing is waived, no file is excluded for it, and the threshold is unchanged.

If a future file needs to reach 100 branches and uses that shape, restructure it into `try`/`catch`
with the cleanup on both paths, or `try`/`finally` without a catch. Do not exclude the file.
