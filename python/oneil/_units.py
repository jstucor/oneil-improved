"""Parsing unit strings such as ``"m/s^2"`` into :class:`oneil.Unit` objects."""

from __future__ import annotations

import ast
import functools

from . import _native

__all__ = ["parse_unit", "convert"]

_ALIASES = {"%": "percent", "$": "dollar"}


def _lookup(name: str):
    attr = _ALIASES.get(name, name).replace("$", "dollar").replace("%", "percent")
    try:
        return getattr(_native.units, attr)
    except AttributeError:
        raise ValueError(f"unknown unit {name!r}") from None


def _eval(node: ast.AST):
    if isinstance(node, ast.Expression):
        return _eval(node.body)
    if isinstance(node, ast.Name):
        return _lookup(node.id)
    if isinstance(node, ast.BinOp):
        if isinstance(node.op, ast.Pow):
            exponent = node.right
            sign = 1.0
            if isinstance(exponent, ast.UnaryOp) and isinstance(exponent.op, ast.USub):
                sign, exponent = -1.0, exponent.operand
            if not (isinstance(exponent, ast.Constant) and isinstance(exponent.value, (int, float))):
                raise ValueError("unit exponents must be numbers")
            return _eval(node.left).pow(sign * float(exponent.value))
        left, right = _eval(node.left), _eval(node.right)
        if isinstance(node.op, ast.Mult):
            return left * right
        if isinstance(node.op, ast.Div):
            return left / right
    if isinstance(node, ast.Constant) and node.value == 1:
        return _native.Unit.one()
    raise ValueError("unsupported unit syntax")


@functools.lru_cache(maxsize=256)
def parse_unit(text: str):
    """Parses an Oneil unit expression, e.g. ``"km"``, ``"m/s^2"`` or ``"kg*m^2"``.

    Returns an :class:`oneil.Unit`. Raises ``ValueError`` for unknown units.
    """
    source = text.strip().lstrip(":").strip()
    # Oneil writes powers as ^ and allows $ / % in unit names.
    source = source.replace("^", "**")
    for symbol, name in (("%", "percent"), ("$", "dollar")):
        source = source.replace(symbol, name)
    try:
        tree = ast.parse(source, mode="eval")
    except SyntaxError:
        raise ValueError(f"invalid unit {text!r}") from None
    try:
        return _eval(tree)
    except ValueError as error:
        raise ValueError(f"invalid unit {text!r}: {error}") from None


def convert(value, unit):
    """Returns ``value`` as a plain number (``float`` or ``Interval``) in ``unit``.

    ``value`` is an :class:`oneil.MeasuredNumber`; ``unit`` is a unit string
    such as ``"mm"`` or an :class:`oneil.Unit`. Raises ``oneil.UnitError`` if
    the dimensions do not match.
    """
    from ._api import UnitError  # local import to avoid a cycle

    if isinstance(unit, str):
        unit = parse_unit(unit)
    if not isinstance(value, _native.MeasuredNumber):
        if unit.is_dimensionless():
            return value
        raise UnitError(f"value {value!r} has no unit, cannot convert to {unit.display_string}")
    try:
        return value.into_number_using_unit(unit)
    except (TypeError, ValueError) as error:
        raise UnitError(str(error)) from None
