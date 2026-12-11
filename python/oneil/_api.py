"""Load, evaluate and override Oneil models from Python.

Nothing in this module writes to ``.on`` or ``.one`` files. Overrides are
applied to an in-memory copy of the model for one evaluation only.
"""

from __future__ import annotations

import math
import os
from dataclasses import dataclass, field
from typing import Any, Iterable, Iterator, Mapping, Sequence

from . import _native
from ._units import convert

__all__ = [
    "load",
    "Model",
    "Result",
    "ParameterInfo",
    "OneilError",
    "LimitError",
    "UnitError",
    "UnknownParameterError",
]


class OneilError(Exception):
    """A model failed to load or evaluate.

    ``diagnostics`` holds one dict per message, with ``kind``, ``path``,
    ``line``, ``column``, ``message`` and ``text`` (formatted like the CLI).
    Errors caused by an override report ``"<overrides>"`` as their path.
    """

    def __init__(self, message: str, diagnostics: Sequence[Mapping[str, Any]] = ()):
        super().__init__(message)
        self.diagnostics = list(diagnostics)


class LimitError(OneilError):
    """A value, usually an override, is outside the parameter's limits."""


class UnitError(OneilError, ValueError):
    """A value has the wrong unit or dimensions."""


class UnknownParameterError(OneilError, KeyError):
    """An override or lookup names a parameter that the model does not have."""

    def __str__(self) -> str:  # KeyError would otherwise repr() the message
        return str(self.args[0]) if self.args else ""


def _translate_native_error(error: _native.OneilError) -> OneilError:
    message, diagnostics = error.args if len(error.args) == 2 else (str(error), [])
    errors = [d for d in diagnostics if d.get("kind") == "error" and not d.get("cascade")]
    if errors and all("limit" in d.get("message", "") for d in errors):
        return LimitError(message, diagnostics)
    if errors and all("unit" in d.get("message", "") for d in errors):
        return UnitError(message, diagnostics)
    return OneilError(message, diagnostics)


@dataclass(frozen=True)
class ParameterInfo:
    """Description of one parameter of a loaded model.

    ``name`` is the scoped name used for overrides and lookups, written the
    way Oneil writes it: ``"r"`` on the root model, ``"thrust.main_engine"``
    for ``thrust`` on the instance ``main_engine``, and ``"p.leaf.arm"`` for
    ``p`` on ``leaf``, which is inside ``arm`` (innermost instance first, as in
    ``oneil eval --params``).

    ``instance`` is the path from the root model to the parameter's instance,
    outermost first: ``("arm", "leaf")``.
    """

    name: str
    label: str
    unit: str | None
    value: Any
    expression: str | None
    performance: bool
    is_input: bool
    depends_on: tuple[str, ...]
    instance: tuple[str, ...]
    file: str

    @property
    def local_name(self) -> str:
        """The parameter's name inside its own file."""
        return self.name.split(".", 1)[0]


def _scoped(name: str, instance: tuple[str, ...]) -> str:
    # Oneil writes the innermost instance first: `p.leaf.arm`.
    return ".".join((name, *reversed(instance)))


def _instance_path(text: str) -> tuple[str, ...]:
    # "leaf.arm" (innermost first, as Oneil writes it) -> ("arm", "leaf").
    return tuple(reversed(text.split("."))) if text else ()


def _walk(tree: Mapping[str, Any], instance: tuple[str, ...] = ()) -> Iterator[tuple[tuple[str, ...], Mapping[str, Any]]]:
    yield instance, tree
    for alias, child in tree["children"].items():
        yield from _walk(child, (*instance, alias))


def _is_input(raw: Mapping[str, Any]) -> bool:
    # An input is written as a value rather than computed from other
    # parameters (builtin constants such as pi are allowed).
    return not raw["depends_on"]


def _qualify_dependency(dependency: str, instance: tuple[str, ...]) -> str:
    # The native layer reports a local dependency as "name" and one on a
    # child instance as "name.alias"; both are relative to `instance`.
    head, _, rest = dependency.partition(".")
    return _scoped(head, (*instance, *_instance_path(rest)))


@dataclass
class Result:
    """The evaluated values of a model.

    Index with a scoped parameter name: ``result["r"]``,
    ``result["thrust.main_engine"]``. Values are :class:`oneil.MeasuredNumber`
    for quantities with units, ``float`` or :class:`oneil.Interval` for plain
    numbers, and ``bool`` or ``str`` otherwise.
    """

    overrides: dict[str, Any]
    _tree: Mapping[str, Any] = field(repr=False)
    _values: dict[str, Any] = field(init=False, repr=False)
    _units: dict[str, str | None] = field(init=False, repr=False)

    def __post_init__(self) -> None:
        self._values = {}
        self._units = {}
        for instance, node in _walk(self._tree):
            for name, raw in node["parameters"].items():
                key = _scoped(name, instance)
                self._values[key] = raw["value"]
                self._units[key] = raw["unit"]

    def __getitem__(self, name: str) -> Any:
        try:
            return self._values[name]
        except KeyError:
            raise UnknownParameterError(f"no parameter named {name!r}") from None

    def __contains__(self, name: object) -> bool:
        return name in self._values

    def __iter__(self) -> Iterator[str]:
        return iter(self._values)

    def __len__(self) -> int:
        return len(self._values)

    def keys(self):
        return self._values.keys()

    def items(self):
        return self._values.items()

    def get(self, name: str, unit: str | None = None) -> Any:
        """Returns a value, as a plain number in ``unit`` when one is given.

        ``result.get("r", "mm")`` returns a ``float`` (or ``Interval``) in
        millimetres. Without ``unit`` this is the same as ``result[name]``.
        """
        value = self[name]
        return value if unit is None else convert(value, unit)

    def unit(self, name: str) -> str | None:
        """The unit a parameter is reported in, or ``None`` if it has none."""
        self[name]
        return self._units[name]

    def magnitude(self, name: str) -> Any:
        """A value as a plain number in its own unit (see :meth:`unit`)."""
        unit = self.unit(name)
        value = self[name]
        return value if unit is None else convert(value, unit)

    def child(self, alias: str) -> "Result":
        """The results of a submodel or reference instance, keyed by local names.

        ``alias`` is a reference name, or a dotted path written innermost first
        like Oneil does (``"leaf.arm"`` is ``leaf`` inside ``arm``).
        """
        node = self._tree
        for part in _instance_path(alias):
            try:
                node = node["children"][part]
            except KeyError:
                raise UnknownParameterError(f"no instance named {alias!r}") from None
        return Result(overrides={}, _tree=node)

    @property
    def tests(self) -> list[dict[str, Any]]:
        """Test results: dicts with ``passed``, ``expression``, ``line`` and ``instance``."""
        out = []
        for instance, node in _walk(self._tree):
            for test in node["tests"]:
                out.append({**test, "instance": ".".join(reversed(instance))})
        return out

    @property
    def all_tests_passed(self) -> bool:
        return all(test["passed"] for test in self.tests)

    @property
    def warnings(self) -> list[str]:
        """Warnings from evaluation, such as a Python function falling back."""
        out = [d["text"] for d in self._tree.get("diagnostics", [])]
        for instance, node in _walk(self._tree):
            for name, raw in node["parameters"].items():
                out.extend(f"{_scoped(name, instance)}: {w}" for w in raw["warnings"])
        return out

    def to_dict(self, names: Iterable[str] | None = None, *, magnitudes: bool = False) -> dict[str, Any]:
        """Values as a dict. With ``magnitudes=True`` values are plain numbers in their own units."""
        keys = list(self._values) if names is None else list(names)
        if magnitudes:
            return {key: self.magnitude(key) for key in keys}
        return {key: self[key] for key in keys}

    def to_series(self, names: Iterable[str] | None = None):
        """Plain-number values as a ``pandas.Series`` (requires pandas)."""
        import pandas as pd

        return pd.Series(self.to_dict(names, magnitudes=True))


class Model:
    """A loaded Oneil model.

    Create one with :func:`oneil.load`. The model file is read when loaded and
    on :meth:`reload`; evaluations never write to it.
    """

    def __init__(self, path: str | os.PathLike[str], *, write_python_cache: bool = False):
        self._write_python_cache = write_python_cache
        try:
            self._engine = _native.Engine(os.fspath(path), write_python_cache)
            base_tree = self._engine.evaluate([])
        except _native.OneilError as error:
            raise _translate_native_error(error) from None
        self._set_base(base_tree)

    def _set_base(self, tree: Mapping[str, Any]) -> None:
        self._base = Result(overrides={}, _tree=tree)
        params: dict[str, ParameterInfo] = {}
        for instance, node in _walk(tree):
            for name, raw in node["parameters"].items():
                key = _scoped(name, instance)
                params[key] = ParameterInfo(
                    name=key,
                    label=raw["label"],
                    unit=raw["unit"],
                    value=raw["value"],
                    expression=raw["expression"],
                    performance=raw["performance"],
                    is_input=_is_input(raw),
                    depends_on=tuple(_qualify_dependency(d, instance) for d in raw["depends_on"]),
                    instance=instance,
                    file=node["path"],
                )
        self._params = params

    # ----- inspection -------------------------------------------------

    @property
    def path(self) -> str:
        """Absolute path of the loaded ``.on`` or ``.one`` file."""
        return os.fspath(self._engine.path)

    @property
    def parameters(self) -> dict[str, ParameterInfo]:
        """Every parameter of every instance, keyed by scoped name."""
        return dict(self._params)

    def inputs(self, instance: str | None = None) -> dict[str, ParameterInfo]:
        """Parameters written as values (the ones you would normally override)."""
        return {k: p for k, p in self._params.items() if p.is_input and _in_instance(p, instance)}

    def outputs(self, instance: str | None = None) -> dict[str, ParameterInfo]:
        """Parameters calculated from other parameters."""
        return {k: p for k, p in self._params.items() if not p.is_input and _in_instance(p, instance)}

    def performance(self) -> dict[str, ParameterInfo]:
        """Parameters marked as performance parameters (``$``) in the model."""
        return {k: p for k, p in self._params.items() if p.performance}

    def dependencies(self, name: str) -> list[str]:
        """Parameters that ``name`` is calculated from directly."""
        return list(self._info(name).depends_on)

    def dependents(self, name: str, *, recursive: bool = True) -> list[str]:
        """Parameters affected by a change to ``name``."""
        self._info(name)
        direct: dict[str, list[str]] = {}
        for key, info in self._params.items():
            for dep in info.depends_on:
                direct.setdefault(dep, []).append(key)
        found: list[str] = []
        queue = list(direct.get(name, []))
        while queue:
            key = queue.pop(0)
            if key in found:
                continue
            found.append(key)
            if recursive:
                queue.extend(direct.get(key, []))
        return found

    @property
    def baseline(self) -> Result:
        """Results with no overrides, computed when the model was loaded."""
        return self._base

    def _info(self, name: str) -> ParameterInfo:
        try:
            return self._params[name]
        except KeyError:
            raise UnknownParameterError(_unknown_message(name, self._params)) from None

    # ----- evaluation -------------------------------------------------

    def eval(self, overrides: Mapping[str, Any] | None = None, /, **kwargs: Any) -> Result:
        """Evaluates the model with ``overrides`` applied in memory.

        Keys are scoped parameter names (see :class:`ParameterInfo`); keyword
        arguments work for root-model parameters: ``model.eval(r=3000)``.

        Values may be:

        - a plain number, read in the parameter's own unit (``3000`` for a
          parameter in ``m`` means 3000 m),
        - an :class:`oneil.MeasuredNumber`, converted to the parameter's unit,
        - an :class:`oneil.Interval`,
        - a ``bool``,
        - a string holding any Oneil expression, e.g. ``"3 :km"`` or
          ``"r_base * 1.1"`` (evaluated in the scope of the parameter's model).

        Values outside the parameter's limits always raise :class:`LimitError`.
        Overrides last for this one evaluation only.
        """
        merged = dict(overrides or {})
        merged.update(kwargs)
        pairs = [
            (name, self._override_expression(name, value), self._params[name].file)
            for name, value in merged.items()
        ]
        if not pairs:
            return self._base
        try:
            tree = self._engine.evaluate(pairs)
        except _native.OneilError as error:
            raise _translate_native_error(error) from None
        return Result(overrides=merged, _tree=tree)

    def _override_expression(self, name: str, value: Any) -> str:
        info = self._info(name)
        if isinstance(value, str):
            return value
        if isinstance(value, bool):
            return "true" if value else "false"
        if isinstance(value, _native.MeasuredNumber):
            if info.unit is None:
                value = convert(value, "1")
            else:
                value = convert(value, info.unit)
        if isinstance(value, _native.Interval):
            text = f"({_number(value.min())} | {_number(value.max())})"
        elif isinstance(value, (int, float)) or _is_numpy_number(value):
            text = _number(float(value))
        else:
            raise TypeError(
                f"cannot use {type(value).__name__} as a value for {name!r}; "
                "use a number, MeasuredNumber, Interval, bool or an Oneil expression string"
            )
        return f"{text} :{info.unit}" if info.unit else text

    def sweep(
        self,
        name: str,
        values: Iterable[Any],
        outputs: Iterable[str] | None = None,
        *,
        overrides: Mapping[str, Any] | None = None,
        as_frame: bool = False,
        errors: str = "raise",
    ):
        """Evaluates the model once per value of ``name``.

        ``overrides`` are applied to every run. See :meth:`eval_many` for
        ``outputs``, ``as_frame`` and ``errors``.
        """
        base = dict(overrides or {})
        runs = [{**base, name: value} for value in values]
        return self.eval_many(runs, outputs, as_frame=as_frame, errors=errors)

    def eval_many(
        self,
        runs: Iterable[Mapping[str, Any]],
        outputs: Iterable[str] | None = None,
        *,
        as_frame: bool = False,
        errors: str = "raise",
    ):
        """Evaluates the model once per override dict in ``runs``.

        Returns one row per run: a dict holding the run's overrides plus the
        requested ``outputs`` (default: performance parameters, or every
        output if the model marks none) as plain numbers in their own units.
        With ``as_frame=True`` the rows come back as a ``pandas.DataFrame``.

        ``errors="raise"`` stops at the first failing run. ``errors="record"``
        keeps going and puts the message in an ``"error"`` column instead.
        """
        if errors not in ("raise", "record"):
            raise ValueError("errors must be 'raise' or 'record'")
        if outputs is None:
            outputs = list(self.performance()) or list(self.outputs())
        else:
            outputs = list(outputs)
            for name in outputs:
                self._info(name)

        rows = []
        for run in runs:
            row: dict[str, Any] = {k: _plain(v) for k, v in run.items()}
            try:
                result = self.eval(run)
            except OneilError as error:
                if errors == "raise":
                    raise
                row.update({name: math.nan for name in outputs})
                row["error"] = str(error)
            else:
                row.update(result.to_dict(outputs, magnitudes=True))
                if errors == "record":
                    row["error"] = None
            rows.append(row)

        if as_frame:
            import pandas as pd

            return pd.DataFrame(rows)
        return rows

    def reload(self) -> None:
        """Re-reads the model files from disk."""
        self.__init__(self.path, write_python_cache=self._write_python_cache)

    def __repr__(self) -> str:
        return f"oneil.Model({self.path!r})"


def _in_instance(info: ParameterInfo, instance: str | None) -> bool:
    if instance is None:
        return True
    return info.instance == _instance_path(instance)


def _number(value: float) -> str:
    if math.isinf(value):
        return "inf" if value > 0 else "-inf"
    if math.isnan(value):
        raise ValueError("NaN cannot be used as an Oneil value")
    return repr(float(value))


def _is_numpy_number(value: Any) -> bool:
    return type(value).__module__ == "numpy" and hasattr(value, "item") and isinstance(value.item(), (int, float))


def _plain(value: Any) -> Any:
    if isinstance(value, _native.MeasuredNumber):
        return repr(value)
    return value


def _unknown_message(name: str, params: Mapping[str, ParameterInfo]) -> str:
    import difflib

    close = difflib.get_close_matches(name, list(params), n=3)
    hint = f" (did you mean {', '.join(repr(c) for c in close)}?)" if close else ""
    return f"the model has no parameter named {name!r}{hint}"


def load(path: str | os.PathLike[str], *, write_python_cache: bool = False) -> Model:
    """Loads an Oneil model (``.on``) or design (``.one``) file.

    The model is evaluated once on load so problems surface immediately; a
    model that does not compile or evaluate raises :class:`OneilError`.

    Python functions the model imports run in this Python process. Their
    cached results (``__oncache__``) are read, and written only if
    ``write_python_cache`` is true.
    """
    return Model(path, write_python_cache=write_python_cache)
