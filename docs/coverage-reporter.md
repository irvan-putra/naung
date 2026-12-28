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

That boundary is narrow, and it is the only shape in this repository that may be cited as a
reporter artifact. Every other shape below was measured with all of its paths exercised and clears
100 on lines, branches and functions:

| shape | line % | branch % | funcs % |
| --- | --- | --- | --- |
| async function with `try`/`catch` and early returns before it | 100.00 | 100.00 | 100.00 |
| sync function with `try`/`catch` and an early return before it | 100.00 | 100.00 | 100.00 |
| `for (const x of map.values())` with `continue`, an awaited call and a `try`/`finally` | 100.00 | 100.00 | 100.00 |
| compound conditions (`if (!a.length && !(b.size && c.length))`, `if (!String(h || '').startsWith(..))`) | 100.00 | 100.00 | 100.00 |

A low branch figure is therefore never explained by "the reporter" until the shape is checked
against this table. If the file does not contain a three-clause `try`/`catch`/`finally`, the gap is
real and the tests are what is missing.

## Reproducing it

```sh
node --test --experimental-test-coverage --test-coverage-exclude='*.test.cjs' shapes2.test.cjs
```

and, to see which range is counted as uncovered, run the same test with `NODE_V8_COVERAGE` set and
merge each function's ranges by offset across the coverage files: the `finally` range is the one
with count 0.

## What it means for this repository

`dc.js` used to sit below 100 branches for this reason and no other: its Fenrir reply function was
the three-clause shape, and every line of it ran under `dc-fenrir.test.cjs`. On 2026-12-28 it was
reshaped into `try`/`catch` with the timer cleared on both paths, and the suite reports 100.
Nothing was waived, no file was excluded, and the threshold never moved.

`pay.js` was short at the same time and not for this reason. Every shape in the table above was
measured clean there; the arms that were missing were sub-expressions - the `|| 0` fallbacks in the
sort comparator that orders pending orders, the `null` arm of `Number.isInteger(res.status) ? ... :
null` on the invalid-response path, and the `|| 'Naung'` speaker fallback for a bot line with no
actor. Each is now driven by a test that reaches it. A low figure is a hypothesis until the
uncovered arm is named; the probe below is how it was named.

If a future file needs to reach 100 branches and uses that shape, restructure it into `try`/`catch`
with the cleanup on both paths, or `try`/`finally` without a catch. Do not exclude the file.

# Two things that cost a day before they were written down

## A child process killed by a signal writes no coverage file

`server.js` starts the service only when the file is the process entry, which a test process can
never be. Running the entry in a child and killing it afterwards measures nothing: V8 writes its
coverage file on a normal exit only, so a `SIGTERM` or `SIGINT` leaves no file behind and the
reporter never sees the child's work. That makes a reachable line look unreachable.

The way that works is to let the child exit by itself:

```js
// the preload the test writes, then: node -r <preload> server.js
setTimeout(() => process.exit(0), 1500);
```

The child starts listening, exits normally, writes its coverage, and the reporter merges it. That is
how `app.start()` is measured, with the guard and the deployment left exactly as they were.

## A probe beats the range merge for finding unvisited statements

Merging V8 ranges by offset (the method above) is good for naming one specific range and bad for
steering: on a file with several `createDc`/`createServer` instances it reports many zero ranges
whose code demonstrably runs.

For "which statements never execute", a temporary probe is reliable. On a scratch copy of the file:

1. rewrite each candidate `if (condition) statement;` as `if (condition) { global.__cov(LINE); statement; }`
2. add a counter and an `exit` handler that writes the counts to a file
3. run the whole suite, then read which lines never incremented
4. restore the file from the backup and confirm with `git status` that nothing is left behind

The same trick works for block `if`s (insert the marker after the opening brace), for `||` literal
fallbacks and for `&&` right-hand sides. In `pay.js` it cleared every one of those categories, which
is what moved the search to sub-expression arms instead of guessing.
