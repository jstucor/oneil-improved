"""Oneil: a design specification language for system modeling.

Use Oneil models from Python::

    import oneil

    model = oneil.load("antenna.on")
    result = model.eval({"n_elements": 8})
    width_mm = result.get("patch_width", "mm")

See ``docs/guide/src/a-python-api.md`` for the full guide.
"""

from . import _native
from ._native import Interval, MeasuredNumber, Unit, functions, units, values
from ._api import (
    LimitError,
    Model,
    OneilError,
    ParameterInfo,
    Result,
    UnitError,
    UnknownParameterError,
    load,
)
from ._units import convert, parse_unit

__all__ = [
    "Interval",
    "LimitError",
    "MeasuredNumber",
    "Model",
    "OneilError",
    "ParameterInfo",
    "Result",
    "Unit",
    "UnitError",
    "UnknownParameterError",
    "convert",
    "functions",
    "load",
    "parse_unit",
    "units",
    "values",
]
