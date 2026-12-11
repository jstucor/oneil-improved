"""Tests for the Oneil Python API (`oneil.load`, `Model`, `Result`).

Run with `pytest python/tests` after `maturin develop`.
"""

from __future__ import annotations

import hashlib
import math
from pathlib import Path

import pytest

import oneil

HERE = Path(__file__).parent
MODELS = HERE / "models"
EXAMPLES = HERE.parent.parent / "examples"


def _digest(directory: Path) -> dict[str, str]:
    return {
        str(path.relative_to(directory)): hashlib.sha256(path.read_bytes()).hexdigest()
        for path in sorted(directory.rglob("*"))
        if path.is_file() and "__pycache__" not in path.parts and "__oncache__" not in path.parts
    }


@pytest.fixture
def top():
    return oneil.load(MODELS / "top.on")


@pytest.fixture
def cylinder():
    return oneil.load(EXAMPLES / "oneil_cylinder.on")


# ----- loading and inspection ----------------------------------------------


def test_load_reports_parameters_with_oneil_scoped_names(top):
    assert list(top.parameters) == ["f", "total", "doubled", "k.x", "area.x", "p.y.x", "area.y.x"]
    p = top.parameters["p.y.x"]
    assert p.unit == "m"
    assert p.instance == ("x", "y")
    assert p.local_name == "p"
    assert p.file.endswith("leaf.on")


def test_inputs_outputs_and_performance(top):
    assert set(top.inputs()) == {"f", "k.x", "p.y.x"}
    assert set(top.outputs()) == {"total", "doubled", "area.x", "area.y.x"}
    assert set(top.performance()) == {"total", "doubled"}
    assert set(top.inputs("y.x")) == {"p.y.x"}


def test_dependencies_cross_files(top):
    assert top.dependencies("total") == ["f", "area.x"]
    assert top.dependents("p.y.x") == ["area.y.x", "area.x", "total", "doubled"]


def test_missing_file_raises():
    with pytest.raises(FileNotFoundError):
        oneil.load(MODELS / "nope.on")


def test_broken_model_raises_oneil_error(tmp_path):
    bad = tmp_path / "bad.on"
    bad.write_text("Broken: x = 1 +\n")
    with pytest.raises(oneil.OneilError) as info:
        oneil.load(bad)
    assert info.value.diagnostics
    assert "bad.on" in str(info.value)


# ----- evaluation and overrides --------------------------------------------


def test_baseline(top):
    assert top.baseline.get("total", "m^2") == pytest.approx(6.0)
    assert top.baseline.get("doubled", "m^2") == pytest.approx(12.0)  # Python helper


def test_bare_number_uses_parameter_unit(cylinder):
    result = cylinder.eval({"r": 3000})
    assert result.get("r", "m") == pytest.approx(3000)
    assert result.get("A", "km^2") == pytest.approx(2 * math.pi * 3 * 32)


def test_string_expression_and_keyword_override(cylinder):
    assert cylinder.eval(r="3 :km").get("r", "m") == pytest.approx(3000)


def test_measured_number_override_is_converted(cylinder):
    three_km = oneil.MeasuredNumber(3.0, oneil.units.km)
    assert cylinder.eval({"r": three_km}).get("r", "m") == pytest.approx(3000)


def test_overrides_do_not_stick(cylinder):
    cylinder.eval({"r": 3000})
    assert cylinder.eval({"L": 1000}).get("r", "m") == pytest.approx(4000)


def test_nested_overrides_one_and_two_levels_deep(top):
    result = top.eval({"p.y.x": 2, "k.x": 3, "f": 1})
    # total = f * k * p^2
    assert result.get("total", "m^2") == pytest.approx(12.0)
    assert result.child("y.x")["p"] == result["p.y.x"]
    # a following evaluation without the nested override is back to baseline
    assert top.eval({"f": 1}).get("total", "m^2") == pytest.approx(2.0)


def test_design_file_with_overrides_stacks():
    model = oneil.load(EXAMPLES / "heavy_rover_mission.one")
    assert model.baseline.get("m_c.rover_a", "kg") == pytest.approx(420)
    assert model.eval({"m_c.rover_a": 400}).get("m_c.rover_a", "kg") == pytest.approx(400)


def test_out_of_limits_is_always_rejected(top, cylinder):
    with pytest.raises(oneil.LimitError):
        cylinder.eval({"r": -5})
    with pytest.raises(oneil.LimitError, match="<overrides>"):
        top.eval({"p.y.x": 20})


def test_wrong_unit_is_rejected(cylinder):
    with pytest.raises(oneil.UnitError):
        cylinder.eval({"r": "3 :kg"})
    with pytest.raises(oneil.UnitError):
        cylinder.eval({"r": oneil.MeasuredNumber(3.0, oneil.units.kg)})


def test_unknown_parameter_is_rejected_with_suggestion(cylinder):
    with pytest.raises(oneil.UnknownParameterError, match="did you mean 'r'"):
        cylinder.eval({"rr": 1})


def test_tests_and_warnings(top):
    result = top.eval({"f": 2})
    assert result.all_tests_passed
    assert result.tests[0]["expression"] == "total > (0 :m^2)"
    assert result.warnings == []


def test_model_files_are_never_written(top):
    before = _digest(MODELS)
    top.eval({"p.y.x": 2, "f": 1})
    top.sweep("f", [1, 2, 3])
    assert _digest(MODELS) == before


# ----- batch runs -----------------------------------------------------------


def test_sweep_returns_rows_in_plain_units(top):
    rows = top.sweep("f", [1, 2], outputs=["total"])
    assert rows == [{"f": 1, "total": pytest.approx(2.0)}, {"f": 2, "total": pytest.approx(4.0)}]


def test_eval_many_records_errors(top):
    rows = top.eval_many([{"p.y.x": 1}, {"p.y.x": 50}], outputs=["total"], errors="record")
    assert rows[0]["error"] is None
    assert "limit" in rows[1]["error"]
    assert math.isnan(rows[1]["total"])


def test_eval_many_as_frame(top):
    pd = pytest.importorskip("pandas")
    frame = top.eval_many([{"f": 1}, {"f": 2}], as_frame=True)
    assert isinstance(frame, pd.DataFrame)
    assert list(frame.columns) == ["f", "total", "doubled"]


def test_numpy_values_are_accepted(top):
    np = pytest.importorskip("numpy")
    rows = top.sweep("f", np.linspace(1, 2, 3), outputs=["total"])
    assert [row["total"] for row in rows] == pytest.approx([2.0, 3.0, 4.0])


# ----- units ----------------------------------------------------------------


def test_parse_and_convert_units():
    assert oneil.parse_unit("m/s^2").display_string
    speed = oneil.MeasuredNumber(1.0, oneil.parse_unit("km/s"))
    assert oneil.convert(speed, "m/s") == pytest.approx(1000)
    with pytest.raises(oneil.UnitError):
        oneil.convert(speed, "kg")
    with pytest.raises(ValueError):
        oneil.parse_unit("not_a_unit")
