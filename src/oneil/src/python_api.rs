//! Native half of the `oneil` Python package (`oneil._native`).
//!
//! This module stays deliberately small: it loads and evaluates models and
//! hands the evaluated instance tree to Python as plain dictionaries. The
//! user-facing API (`oneil.load`, `Model`, `Result`, sweeps, unit handling)
//! is written in Python on top of it, in `python/oneil/`.
//!
//! Nothing here writes to model files. Overrides are applied through an
//! in-memory design (see [`Runtime::eval_model_with_overrides`]).

use std::path::{Path, PathBuf};

use oneil_output::{PrintLevel, Value};
use oneil_runtime::{
    CacheReadPolicy, CacheWritePolicy, ParameterOverride, Runtime,
    output::reference::ModelReference,
};
use oneil_shared::{
    error::{DiagnosticKind, OneilDiagnostic},
    paths::ModelPath,
    span::Span,
};
use pyo3::{
    create_exception,
    exceptions::{PyException, PyFileNotFoundError, PyValueError},
    prelude::*,
    types::{PyDict, PyList},
};

create_exception!(
    _native,
    OneilError,
    PyException,
    "Raised when an Oneil model fails to load or evaluate."
);

/// Text used in place of the generated override design's path in messages.
const OVERRIDES_LABEL: &str = "<overrides>";

/// What is needed to attribute diagnostics to the generated override designs.
struct OverrideContext {
    /// Generated design files and their content.
    designs: Vec<(PathBuf, String)>,
}

impl OverrideContext {
    /// Returns the path to show for a diagnostic.
    ///
    /// Errors in an override expression are sometimes reported against the
    /// target model's path while pointing at a line of the generated design,
    /// so a location that matches the generated design is attributed to it.
    fn display_path(&self, diagnostic: &OneilDiagnostic) -> String {
        let path = diagnostic.path();
        let in_overrides = self.is_generated(path)
            || diagnostic.location().is_some_and(|location| {
                self.designs.iter().any(|(_, source)| {
                    source.lines().nth(location.line().saturating_sub(1))
                        == Some(location.line_source())
                })
            });
        if in_overrides {
            OVERRIDES_LABEL.to_string()
        } else {
            path.display().to_string()
        }
    }

    fn is_generated(&self, path: &Path) -> bool {
        self.designs.iter().any(|(generated, _)| generated == path)
    }

    fn model_path(&self, path: &Path) -> String {
        if self.is_generated(path) {
            OVERRIDES_LABEL.to_string()
        } else {
            path.display().to_string()
        }
    }
}

/// A loaded Oneil model that can be evaluated repeatedly.
///
/// Holds an Oneil runtime, so repeated evaluations reuse parsed files.
#[pyclass(unsendable, module = "oneil._native")]
pub struct Engine {
    runtime: Runtime,
    path: ModelPath,
}

#[pymethods]
impl Engine {
    /// Loads the model or design file at `path`.
    ///
    /// The Python result cache (`__oncache__`) is read when present. It is
    /// written only when `write_python_cache` is true.
    #[new]
    #[pyo3(signature = (path, write_python_cache = false))]
    #[expect(
        clippy::needless_pass_by_value,
        reason = "pyo3 extracts arguments by value"
    )]
    fn new(path: PathBuf, write_python_cache: bool) -> PyResult<Self> {
        let path = path
            .canonicalize()
            .map_err(|e| PyFileNotFoundError::new_err(format!("{}: {e}", path.display())))?;
        let path = ModelPath::try_from(path.as_path()).map_err(|()| {
            PyValueError::new_err(format!(
                "{} is not an Oneil file (expected a .on model or a .one design)",
                path.display()
            ))
        })?;

        let write_policy = if write_python_cache {
            CacheWritePolicy::Always
        } else {
            CacheWritePolicy::Never
        };
        let runtime = Runtime::new(CacheReadPolicy::Always, write_policy);

        Ok(Self { runtime, path })
    }

    /// The absolute path of the loaded file.
    #[getter]
    fn path(&self) -> PathBuf {
        self.path.as_path().to_path_buf()
    }

    /// Evaluates the model, with optional overrides.
    ///
    /// `overrides` is a list of `(target, expression, instance_file)` tuples.
    /// `target` and `expression` are written as in a design file, e.g.
    /// `("r", "3 :km", None)` or `("thrust.main_engine", "500 :N", None)`.
    /// `instance_file` is the model file of the target instance; it is
    /// required for targets two or more references deep (`"p.inner.outer"`).
    ///
    /// Returns the evaluated instance tree as nested dictionaries. Raises
    /// `OneilError` if anything fails to load or evaluate.
    #[pyo3(signature = (overrides = Vec::new()))]
    fn evaluate<'py>(
        &mut self,
        py: Python<'py>,
        overrides: Vec<(String, String, Option<PathBuf>)>,
    ) -> PyResult<Bound<'py, PyDict>> {
        let mut parsed = Vec::with_capacity(overrides.len());
        for (target, expression, instance_file) in overrides {
            let mut item = ParameterOverride::new(target, expression);
            if let Some(file) = instance_file {
                let model = ModelPath::try_from(file.as_path()).map_err(|()| {
                    PyValueError::new_err(format!("{} is not an Oneil model", file.display()))
                })?;
                item = item.with_instance_model(model);
            }
            parsed.push(item);
        }
        let overrides = parsed;

        let context = if overrides.is_empty() {
            OverrideContext {
                designs: Vec::new(),
            }
        } else {
            let designs = self.runtime.override_designs(&self.path, &overrides);
            let mut all = vec![(designs.root.0.into_path_buf(), designs.root.1)];
            all.extend(
                designs
                    .nested
                    .into_iter()
                    .map(|(path, source)| (path.into_path_buf(), source)),
            );
            OverrideContext { designs: all }
        };
        let (model, errors) = self
            .runtime
            .eval_model_with_overrides(&self.path, &overrides);

        let diagnostics = errors.to_vec();
        let has_errors = diagnostics
            .iter()
            .any(|d| d.kind() == DiagnosticKind::Error);

        let Some(model) = model.filter(|_| !has_errors) else {
            return Err(make_error(py, &diagnostics, &context));
        };

        let tree = instance_to_dict(py, &model, &context)?;
        let warnings = PyList::empty(py);
        for diagnostic in diagnostics {
            warnings.append(diagnostic_to_dict(py, diagnostic, &context)?)?;
        }
        tree.set_item("diagnostics", warnings)?;
        Ok(tree)
    }
}

/// Builds an `OneilError` carrying every diagnostic.
fn make_error(
    py: Python<'_>,
    diagnostics: &[&OneilDiagnostic],
    context: &OverrideContext,
) -> PyErr {
    let all_errors: Vec<&&OneilDiagnostic> = diagnostics
        .iter()
        .filter(|d| d.kind() == DiagnosticKind::Error)
        .collect();
    // "parameter `x` ... has errors" messages repeat an error reported
    // elsewhere for every dependent parameter. Leave them out of the summary
    // when the original error is present.
    let root_errors: Vec<&&OneilDiagnostic> = all_errors
        .iter()
        .copied()
        .filter(|d| !is_cascade(d))
        .collect();
    let errors = if root_errors.is_empty() {
        all_errors
    } else {
        root_errors
    };

    let message = if errors.is_empty() {
        "the model could not be evaluated".to_string()
    } else {
        errors
            .iter()
            .map(|d| format_diagnostic(d, context))
            .collect::<Vec<_>>()
            .join("\n")
    };

    let list = PyList::empty(py);
    for diagnostic in diagnostics {
        if let Ok(item) = diagnostic_to_dict(py, diagnostic, context) {
            let _ = list.append(item);
        }
    }

    OneilError::new_err((message, list.unbind()))
}

/// Whether a diagnostic only reports that a dependency failed.
fn is_cascade(diagnostic: &OneilDiagnostic) -> bool {
    diagnostic.message().ends_with(" has errors")
}

fn format_diagnostic(diagnostic: &OneilDiagnostic, context: &OverrideContext) -> String {
    let path = context.display_path(diagnostic);
    diagnostic.location().map_or_else(
        || format!("{path}: {}", diagnostic.message()),
        |location| {
            format!(
                "{path}:{}:{}: {}\n    {}",
                location.line(),
                location.column(),
                diagnostic.message(),
                location.line_source().trim_end()
            )
        },
    )
}

fn diagnostic_to_dict<'py>(
    py: Python<'py>,
    diagnostic: &OneilDiagnostic,
    context: &OverrideContext,
) -> PyResult<Bound<'py, PyDict>> {
    let dict = PyDict::new(py);
    let kind = match diagnostic.kind() {
        DiagnosticKind::Error => "error",
        DiagnosticKind::Warning => "warning",
    };
    dict.set_item("kind", kind)?;
    dict.set_item("cascade", is_cascade(diagnostic))?;
    dict.set_item("path", context.display_path(diagnostic))?;
    dict.set_item("message", diagnostic.message())?;
    dict.set_item("text", format_diagnostic(diagnostic, context))?;
    if let Some(location) = diagnostic.location() {
        dict.set_item("line", location.line())?;
        dict.set_item("column", location.column())?;
    } else {
        dict.set_item("line", py.None())?;
        dict.set_item("column", py.None())?;
    }
    Ok(dict)
}

/// Returns the source text a span covers, or `None` for synthetic spans.
fn span_text(span: &Span) -> Option<String> {
    let source = span.source();
    let start = span.start().offset;
    let end = span.end().offset;
    (start < end && end <= source.len()).then(|| source[start..end].trim().to_string())
}

fn unit_string(value: &Value) -> Option<String> {
    match value {
        Value::MeasuredNumber(number) => {
            let unit = number.unit();
            if unit.is_effectively_unitless() {
                None
            } else {
                Some(unit.display_unit.to_string())
            }
        }
        Value::Boolean(_) | Value::String(_) | Value::Number(_) => None,
    }
}

fn instance_to_dict<'py>(
    py: Python<'py>,
    model: &ModelReference<'_>,
    context: &OverrideContext,
) -> PyResult<Bound<'py, PyDict>> {
    let dict = PyDict::new(py);
    dict.set_item("path", context.model_path(model.path().as_path()))?;

    let submodels = PyList::empty(py);
    for name in model.submodels() {
        submodels.append(name.as_str())?;
    }
    dict.set_item("submodels", submodels)?;

    let parameters = PyDict::new(py);
    for (name, parameter) in model.parameters() {
        let item = PyDict::new(py);
        item.set_item("label", parameter.label.as_str())?;
        item.set_item(
            "value",
            oneil_python::value_to_py_any(parameter.value.clone(), py),
        )?;
        item.set_item("unit", unit_string(&parameter.value))?;
        item.set_item(
            "performance",
            parameter.print_level == PrintLevel::Performance,
        )?;
        item.set_item("expression", span_text(&parameter.expr_span))?;

        let depends_on = PyList::empty(py);
        for dependency in &parameter.dependencies.parameter_dependencies {
            depends_on.append(dependency.parameter_name.as_str())?;
        }
        for dependency in &parameter.dependencies.external_dependencies {
            depends_on.append(format!(
                "{}.{}",
                dependency.parameter_name.as_str(),
                dependency.reference_name.as_str()
            ))?;
        }
        item.set_item("depends_on", depends_on)?;

        let warnings = PyList::empty(py);
        for warning in &parameter.warnings {
            warnings.append(warning.to_string())?;
        }
        item.set_item("warnings", warnings)?;

        parameters.set_item(name, item)?;
    }
    dict.set_item("parameters", parameters)?;

    let tests = PyList::empty(py);
    for test in model.tests().values() {
        let item = PyDict::new(py);
        item.set_item("passed", test.passed())?;
        item.set_item("expression", span_text(&test.expr_span))?;
        item.set_item("line", test.expr_span.start().line)?;
        tests.append(item)?;
    }
    dict.set_item("tests", tests)?;

    let children = PyDict::new(py);
    for (name, child) in model.references() {
        children.set_item(name.as_str(), instance_to_dict(py, &child, context)?)?;
    }
    dict.set_item("children", children)?;

    Ok(dict)
}

/// The `oneil._native` extension module.
///
/// Holds the value types (`MeasuredNumber`, `Interval`, `Unit`), the builtin
/// `values`, `units` and `functions` submodules, and the model `Engine`.
///
/// # Errors
///
/// Returns an error if a member cannot be added to the module.
#[pymodule]
#[pyo3(name = "_native")]
pub fn native_module(m: &Bound<'_, PyModule>) -> PyResult<()> {
    let py = m.py();

    // Re-export everything from the existing `oneil` value-type module.
    let types_module = pyo3::wrap_pymodule!(oneil_python::oneil_python_module)(py);
    let types_module = types_module.bind(py);
    for (name, value) in types_module.dict().iter() {
        let name: String = name.extract()?;
        if !name.starts_with("__") {
            m.add(name.as_str(), value)?;
        }
    }

    m.add_class::<Engine>()?;
    m.add("OneilError", py.get_type::<OneilError>())?;
    Ok(())
}
