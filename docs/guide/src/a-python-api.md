# Appendix A: Python library (`import oneil`)

The `oneil` Python package lets other code load Oneil models, evaluate them with different inputs, and read the results with units. It is how simulation tools, notebooks and scripts use an Oneil model as their source of truth instead of copying numbers by hand. See [Using models from Python](#using-models-from-python).

The package also exposes builtin values, units, and functions, plus Python classes for **Interval**, **MeasuredNumber**, and **Unit**. These come from the `python-lib` Cargo feature (`oneil_python::py_compat`).

The Rust CLI enables `python-lib` by default. When a model [`import`](./11-importing-python.md)s a `.py` file, the CLI injects this same module into the machine’s installed Python 3.12, so helpers can `import oneil` without a pip package.

You can also install the module for a standalone Python process (`pip install` / maturin) when you want those types outside the CLI. Oneil’s primary interface is still the **Rust CLI** — see [Installation](./02-installation.md).

## Installation

The Python package is built with [maturin](https://www.maturin.rs/) and the
`python-lib` feature. From the repository root:

```sh
pip install -e .
```

Or build a wheel:

```sh
maturin build --release -f
pip install target/wheels/oneil-*.whl
```

Version tags may also attach pre-built wheels on the [GitHub Releases](https://github.com/careweather/oneil/releases) page.

Requires **Python 3.10+**.

## Module layout

The package is named `oneil`. It exposes:

| Submodule / class      | Description                                                                             |
|------------------------|-----------------------------------------------------------------------------------------|
| `oneil.values`         | Builtin constants (e.g. `pi`, `e`) as Python objects                                    |
| `oneil.functions`      | Builtin functions (e.g. `min`, `max`, `sqrt`, `sin`) as callables                       |
| `oneil.units`          | Builtin units (e.g. `m`, `kg`, `s`) as `Unit` instances, including SI-prefixed variants |
| `oneil.Interval`       | Class for closed numeric intervals                                                      |
| `oneil.MeasuredNumber` | Class for a number (scalar or interval) with a unit                                     |
| `oneil.Unit`           | Class for dimensional units                                                             |
| `oneil.load`           | Loads a model; returns an `oneil.Model` (see below)                                     |
| `oneil.Model`, `oneil.Result`, `oneil.ParameterInfo` | Model evaluation API (see below)                          |
| `oneil.parse_unit`, `oneil.convert` | Unit strings such as `"m/s^2"`, and conversion of values to plain numbers  |
| `oneil.OneilError`, `oneil.LimitError`, `oneil.UnitError`, `oneil.UnknownParameterError` | Errors |

---

## Using models from Python

```python
import oneil

model = oneil.load("antenna.on")         # .on model or .one design

model.inputs()                           # parameters written as values
model.outputs()                          # calculated parameters
model.performance()                      # parameters marked with $

result = model.eval({"eps_r": 3.38, "h": "1.524 :mm"})
result["W"]                              # MeasuredNumber(42.2, mm)
result.get("W", "mm")                    # 42.2, a plain float in mm
```

**Nothing is ever written to your model files.** Overrides are applied to an
in-memory copy of the model for one evaluation, using the same mechanism as a
[design file](./10-designs.md).

### Parameter names

Parameters are named the way Oneil writes them, the same as
`oneil eval --params`:

- `r` is `r` on the model you loaded.
- `thrust.main_engine` is `thrust` on the instance `main_engine`.
- `p.leaf.arm` is `p` on `leaf`, which is inside `arm` (innermost first).

`model.parameters` maps every name to a `ParameterInfo` with its `label`,
`unit`, baseline `value`, `expression`, `performance` flag, `is_input`,
`depends_on`, `instance` and `file`. `model.dependencies(name)` and
`model.dependents(name)` walk the dependency graph across files.

### Overrides

`model.eval(overrides)` takes a dict of name to value (keyword arguments work
for root-model parameters: `model.eval(r=3000)`). A value can be:

- **a plain number**, read in the parameter's own unit: `3000` for a parameter
  declared `:m` means 3000 m;
- **a `MeasuredNumber`**, converted to the parameter's unit;
- **an `Interval`**, or a `bool`;
- **a string** holding any Oneil expression, such as `"3 :km"` or
  `"r_base * 1.1"`, evaluated in the scope of that parameter's model.

The parameter's limits always apply. A value outside them raises
`oneil.LimitError`; to explore a wider range, change the limits in the model.
A value with the wrong dimensions raises `oneil.UnitError`, and a name the
model does not have raises `oneil.UnknownParameterError`. Other problems raise
`oneil.OneilError`, whose message matches the CLI and whose `diagnostics`
attribute lists every message. Errors in an override report `<overrides>` as
their file.

Overrides last for one evaluation. Loading a `.one` design applies the design
first and the overrides on top.

### Results

A `Result` is indexed by parameter name. Values are `MeasuredNumber` for
quantities with units, `float` or `Interval` for plain numbers, and `bool` or
`str` otherwise.

- `result.get(name, "mm")` returns a plain number in the unit you ask for.
- `result.magnitude(name)` returns a plain number in the parameter's own unit,
  `result.unit(name)` that unit.
- `result.child("main_engine")` gives the results of one instance.
- `result.tests` and `result.all_tests_passed` report the model's tests. A
  failing test does not raise.
- `result.warnings` lists warnings, such as a Python function falling back.
- `result.to_dict()`, and `result.to_series()` with pandas installed.

Oneil defines `1 Hz` as `2*pi rad/s` (see [Units](./05-units.md)). Asking for
`result.get("f", "Hz")` gives the familiar number; be careful when converting
frequencies to `rad/s` or dividing them into lengths.

### Sweeps and batches

```python
rows = model.sweep("eps_r", [2.2, 3.38, 4.3], outputs=["W", "L"])
# [{"eps_r": 2.2, "W": 49.4, "L": 41.3}, ...]  plain numbers in each output's unit

frame = model.eval_many(
    [{"eps_r": e, "h": h} for e in (3.0, 4.3) for h in (0.8, 1.6)],
    as_frame=True,                       # pandas DataFrame
    errors="record",                     # keep going, put failures in an "error" column
)
```

`outputs` defaults to the performance (`$`) parameters, or every output when
the model marks none.

### Python imports and caching

A model's [`import`](./11-importing-python.md)ed `.py` files run in the
calling Python process, with its packages, so any Python 3.10+ environment
works (the CLI itself needs Python 3.12). Cached Python results in
`__oncache__` are read; they are written only with
`oneil.load(path, write_python_cache=True)`.

### Example: OpenEMS

[`examples/python/patch_antenna`](https://github.com/careweather/oneil/tree/main/examples/python/patch_antenna)
defines a microstrip patch antenna in Oneil and simulates it in
[OpenEMS](https://www.openems.de/). The script reads every dimension and
material property from the model:

```python
result = oneil.load("patch_antenna.on").eval(overrides)
patch.AddBox(start=[-result.get("L", "mm") / 2, ...], ...)
```

---

## `oneil.values`

Constants matching Oneil’s builtin values. Each is converted to a Python object (float, or other value type as in Oneil).

- **`pi`** — π
- **`e`** — Euler’s number

Example:

```python
import oneil

# for now, Oneil doesn't support direct imports like the following,
# but it may in the future
#from oneil.values import pi as on_pi, e as on_e

on_pi = oneil.values.pi
on_e = oneil.values.e

print(on_pi, on_e)
```

---

## `oneil.functions`

Oneil’s builtin functions as callables. They accept the same conceptual argument types as in Oneil: Python `float`, `oneil.Interval`, and `oneil.MeasuredNumber`. Arguments are converted to Oneil values; on type or unit mismatch they raise `TypeError` or `ValueError`.

Supported functions:

- **`min`**, **`max`** — minimum/maximum of numbers (scalars or intervals).
- **`sin`**, **`cos`**, **`tan`** — trig (radians).
- **`asin`**, **`acos`**, **`atan`** — inverse trig (result in radians).
- **`sqrt`** — square root.
- **`ln`**, **`log2`**, **`log10`** — natural, base-2, and base-10 logarithms.
- **`floor`**, **`ceiling`** — round down/up to nearest integer.
- **`range`** — with one argument (an interval): max − min; with two arguments: their difference.
- **`abs`**, **`sign`** — absolute value and sign.
- **`mid`** — with one argument (an interval): midpoint; with two arguments: midpoint between them.
- **`strip`** — strip units from a measured number, returning the numeric value.
- **`mnmx`** — return both the minimum and maximum of the given values.

Call with positional arguments:

```python
import oneil

# for now, Oneil doesn't support direct imports like the following,
# but it may in the future
#from oneil.functions import sqrt as on_sqrt, min as on_min

on_sqrt = oneil.functions.sqrt
on_min = oneil.functions.min

print(on_sqrt(2.0))
print(on_min(1.0, 2.0, 3.0))
```

---

## `oneil.units`

Builtin units as `oneil.Unit` instances. Names match Oneil’s unit aliases, with two substitutions for valid Python identifiers:

- `%` → **`percent`**
- `$` → **`dollar`**

Units that support SI prefixes (e.g. `m`, `g`, `s`) also have prefixed names (e.g. `km`, `mm`, `kg`, `mg`, `ms`).

Examples:

```python
import oneil
from oneil.units import m, kg, seconds, dollar, percent
# prefixed
from oneil.units import km, mm, kg, mg
```

---

## `oneil.Interval`

Closed interval of real numbers with a minimum and maximum. Wraps Oneil’s interval type; supports arithmetic and comparison with other `Interval` instances or with Python scalars (a scalar is treated as a point interval).

### `oneil.Interval` constructor

- **`Interval(min, max)`** — `min` and `max` must not be NaN, and `min` ≤ `max`; otherwise `ValueError` is raised.

### `oneil.Interval` class methods

- **`Interval.empty()`** — empty interval.
- **`Interval.zero()`** — [0, 0].

### `oneil.Interval` instance methods and properties

- **`min`**, **`max`** — bounds (read-only).
- **`is_empty()`**, **`is_valid()`** — emptiness and validity checks.
- **`intersection(other)`** — intersection with another `Interval`.
- **`tightest_enclosing_interval(other)`** — smallest interval containing both.
- **`contains(other)`** — whether this interval contains the other.

Arithmetic and comparison: `+`, `-`, `*`, `/`, `%`, `**`, unary `+`/`-`, and `==`, `!=`, `<`, `<=`, `>`, `>=`. The other operand may be an `Interval` or a scalar (`float`).

Math methods (return new `Interval`): **`sqrt`**, **`ln`**, **`log10`**, **`log2`**, **`abs`**, **`sign`**, **`sin`**, **`cos`**, **`tan`**, **`asin`**, **`acos`**, **`atan`**, **`floor`**, **`ceiling`**, **`pow(exponent)`** (exponent is an `Interval`).

Specialized (interval) operations:

- **`escaped_sub(other)`** — subtract using (min−min, max−max).
- **`escaped_div(other)`** — divide using (min/min, max/max).

---

## `oneil.MeasuredNumber`

A number (scalar or interval) with a unit. Wraps Oneil’s measured number type; arithmetic and comparison enforce dimensional consistency where required.

### `oneil.MeasuredNumber` constructor

- **`MeasuredNumber(value, unit)`** — `value` is a `float`, an `Interval`, or a `MeasuredNumber`; `unit` is a `Unit`. Builds a measured number from that value and unit.

### `oneil.MeasuredNumber` instance methods

- **`unit()`** — returns the `Unit` of this measured number.
- **`into_number_and_unit()`** — returns a tuple `(number, unit)` where `number` is the numeric part (float or `Interval`) in this object’s unit.
- **`into_number_using_unit(unit)`** — converts to a number (float or `Interval`) in the given `Unit`; raises if dimensions don’t match.
- **`into_unitless_number()`** — same as converting to a dimensionless unit; raises if not dimensionless.
- **`with_unit(unit)`** — returns a copy with the given unit; raises if not dimensionally equivalent.

Arithmetic: `+`, `-`, `*`, `/`, `%`, `**` with other `MeasuredNumber` or, when the measured number is effectively unitless, with plain numbers. Unit mismatches raise `ValueError`.

Comparison: `==`, `!=`, `<`, `<=`, `>`, `>=` (with same conversion rules as arithmetic).

Math (return `MeasuredNumber`): **`sqrt`**, **`ln`**, **`log10`**, **`log2`**, **`abs`**, **`floor`**, **`ceiling`**.

Other:

- **`min()`**, **`max()`** — minimum/maximum as measured numbers.
- **`min_max(other)`** — tightest enclosing measured number of this and `other`.
- **`escaped_sub(other)`**, **`escaped_div(other)`** — escaped subtraction and division (units must match).

---

## `oneil.Unit`

Represents a dimensional unit (dimensions, magnitude, optional decibel flag, and display info).

### `oneil.Unit` constructor

- **`Unit(*, dimensions=None, magnitude=None, is_db=None, display_unit)`**  
  - **`dimensions`** — optional dict mapping dimension keys to exponents (e.g. `{"m": 1, "s": -1}`). Valid keys: `"kg"`, `"m"`, `"s"`, `"K"`, `"A"`, `"b"`, `"$"`, `"mol"`, `"cd"`.
  - **`magnitude`** — optional scale (default 1.0).
  - **`is_db`** — optional decibel flag (default `False`).
  - **`display_unit`** — required string used as the display name (single unit, exponent 1).

### `oneil.Unit` class methods

- **`Unit.one()`** — dimensionless unit 1.

### `oneil.Unit` properties and methods

- **`magnitude`**, **`is_db`**, **`display_string`** — magnitude, decibel flag, and display string.
- **`get_dimensions()`** — dict of dimension key → exponent.
- **`is_dimensionless()`** — whether the unit is dimensionless.
- **`dimensionally_eq(other)`** — same dimensions as another `Unit`.
- **`dimensions_match(dimensions)`** — dimensions match the given dict.
- **`numerically_eq(other)`** — same dimensions, magnitude, and `is_db`.

Arithmetic: `*`, `/`, `**` (exponent as float) with other `Unit` instances.

- **`with_is_db_as(is_db)`** — copy with decibel flag set.
- **`mul_magnitude(factor)`** — copy with magnitude multiplied.
- **`pow(exponent)`** — unit raised to a power.

---

## Value conversion (Python ↔ Oneil)

From Python into Oneil’s value type:

- **`bool`** → boolean  
- **`str`** → string  
- **`float`** → scalar number  
- **`oneil.Interval`** → interval number  
- **`oneil.MeasuredNumber`** → measured number  

From Oneil to Python:

- Boolean → **`bool`**  
- String → **`str`**  
- Scalar number → **`float`**  
- Interval number → **`oneil.Interval`**  
- Measured number → **`oneil.MeasuredNumber`**  

The builtin functions in `oneil.functions` use this mapping for their arguments and return values. Passing an unsupported type raises `TypeError` with a message that includes the received type.
