//! In-memory parameter overrides for the runtime.
//!
//! Overrides are applied by generating design files in memory and evaluating
//! them like any other `.one` file. Nothing is written to disk: the generated
//! designs live only in the runtime's virtual source table.

use std::fmt::Write as _;
use std::path::{Component, Path, PathBuf};

use indexmap::IndexMap;
use oneil_shared::paths::{ModelPath, SourcePath};

use super::Runtime;
use crate::output::{self, error::RuntimeErrors};

/// File name used for the generated root override design.
///
/// The design is placed next to the model it targets so that relative paths
/// resolve exactly as they would for a hand-written design file. It never
/// exists on disk.
const OVERRIDE_DESIGN_FILE_NAME: &str = "__oneil_overrides__.one";

/// Stem used for generated designs that target nested instances. It must be
/// a valid Oneil identifier because it appears in an `apply` line.
const NESTED_OVERRIDE_DESIGN_STEM: &str = "oneil_api_overrides";

/// A single parameter override.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParameterOverride {
    /// The parameter to override, written as Oneil writes it: `name` for the
    /// root model, `name.ref` for a parameter on a direct reference, and
    /// `name.inner.outer` (innermost reference first, any depth) for deeper
    /// instances, as in `oneil eval --params`.
    pub target: String,
    /// The new value as an Oneil expression, for example `3 :km` or
    /// `r_base * 1.1`. It is evaluated in the scope of the target instance.
    pub expression: String,
    /// The model file of the target instance. Required when the target is two
    /// or more references deep (`name.inner.outer`), ignored otherwise.
    pub instance_model: Option<ModelPath>,
}

impl ParameterOverride {
    /// Creates a new override of a root-model or direct-reference parameter.
    #[must_use]
    pub fn new(target: impl Into<String>, expression: impl Into<String>) -> Self {
        Self {
            target: target.into(),
            expression: expression.into(),
            instance_model: None,
        }
    }

    /// Sets the model file of the target instance (needed for deep targets).
    #[must_use]
    pub fn with_instance_model(mut self, instance_model: ModelPath) -> Self {
        self.instance_model = Some(instance_model);
        self
    }

    /// Splits the target into the parameter name and the instance path from
    /// the root, outermost reference first.
    fn split_target(&self) -> (&str, Vec<&str>) {
        let mut parts = self.target.trim().split('.');
        let name = parts.next().unwrap_or_default();
        let mut instance: Vec<&str> = parts.collect();
        instance.reverse();
        (name, instance)
    }
}

/// The generated design files for one evaluation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OverrideDesigns {
    /// The root design, evaluated in place of the model.
    pub root: (SourcePath, String),
    /// Designs applied to instances two or more references deep.
    pub nested: Vec<(SourcePath, String)>,
}

impl Runtime {
    /// Registers an in-memory source file.
    ///
    /// Reads of `path` are served from `source` instead of the file system
    /// until [`Self::remove_virtual_source`] is called. Derived caches are
    /// cleared if the content changed.
    #[expect(
        clippy::needless_pass_by_value,
        reason = "the runtime takes ownership of the path and source"
    )]
    pub fn set_virtual_source(&mut self, path: SourcePath, source: String) {
        let _ = self.virtual_sources.insert(path.clone(), source);
        // Errors cannot occur for a virtual source, and the content is not needed here.
        let _ = self.load_source(&path);
    }

    /// Returns the content of an in-memory source file, if one is registered for `path`.
    #[must_use]
    pub fn virtual_source(&self, path: &SourcePath) -> Option<&str> {
        self.virtual_sources.get(path).map(String::as_str)
    }

    /// Removes an in-memory source file registered with
    /// [`Self::set_virtual_source`].
    pub fn remove_virtual_source(&mut self, path: &SourcePath) {
        if self.virtual_sources.shift_remove(path).is_some() {
            self.clear_non_source_caches(path);
        }
    }

    /// Evaluates a model or design file with parameter overrides applied in memory.
    ///
    /// The overrides behave exactly like lines of a design file: each value
    /// replaces the parameter's expression, the parameter's declared unit
    /// and limits still apply, and later overrides of the same parameter win.
    /// If `path` is itself a design file, the overrides are applied on top of
    /// it.
    ///
    /// No file is written. With no overrides this is the same as
    /// [`Self::eval_model`].
    ///
    /// Callers should check that every override target exists before calling
    /// this. As in design files, an unknown root parameter name is treated as
    /// a new parameter rather than an error.
    ///
    /// # Errors
    ///
    /// Returns [`RuntimeErrors`] if the model, the overrides, or the
    /// evaluation fail. Errors in an override point at a generated design
    /// file (see [`Self::override_designs`]).
    pub fn eval_model_with_overrides(
        &mut self,
        path: &ModelPath,
        overrides: &[ParameterOverride],
    ) -> (Option<output::reference::ModelReference<'_>>, RuntimeErrors) {
        if overrides.is_empty() {
            return self.eval_model(path);
        }

        let designs = self.override_designs(path, overrides);

        // Drop generated designs from earlier evaluations that are not used now.
        let stale: Vec<SourcePath> = self
            .virtual_sources
            .keys()
            .filter(|existing| {
                is_generated_design(existing)
                    && *existing != &designs.root.0
                    && !designs.nested.iter().any(|(p, _)| p == *existing)
            })
            .cloned()
            .collect();
        for path in &stale {
            self.remove_virtual_source(path);
        }

        for (nested_path, source) in designs.nested {
            self.set_virtual_source(nested_path, source);
        }
        let (root_path, root_source) = designs.root;
        self.set_virtual_source(root_path.clone(), root_source);

        let model_path = ModelPath::from_path_with_ext(root_path.as_path());
        self.eval_model(&model_path)
    }

    /// Returns the path of the generated root design used for overrides of `path`.
    #[must_use]
    pub fn override_design_path(path: &ModelPath) -> SourcePath {
        SourcePath::new(parent_dir(path.as_path()).join(OVERRIDE_DESIGN_FILE_NAME))
    }

    /// Builds the generated design files used by [`Self::eval_model_with_overrides`].
    pub fn override_designs(
        &mut self,
        path: &ModelPath,
        overrides: &[ParameterOverride],
    ) -> OverrideDesigns {
        let mut root = if path.is_design_file() {
            // Start from the user's design, so the overrides stack on top of
            // it (later assignments win in a design file).
            let user_design = SourcePath::from(path);
            self.load_source(&user_design).map_or_else(
                |_| format!("design {}\n", file_stem(path.as_path())),
                str::to_string,
            )
        } else {
            format!("design {}\n", file_stem(path.as_path()))
        };
        if !root.ends_with('\n') {
            root.push('\n');
        }
        root.push('\n');

        let root_dir = parent_dir(path.as_path());

        // Overrides two or more references deep get their own design, applied
        // to the instance with `apply <design> to outer.inner`.
        let mut nested: IndexMap<String, (ModelPath, String)> = IndexMap::new();

        for item in overrides {
            let (name, instance) = item.split_target();
            match (&item.instance_model, instance.len()) {
                (Some(instance_model), 2..) => {
                    let instance_key = instance.join(".");
                    let entry = nested.entry(instance_key).or_insert_with(|| {
                        (
                            instance_model.clone(),
                            format!("design {}\n", file_stem(instance_model.as_path())),
                        )
                    });
                    push_assignment(&mut entry.1, name, &item.expression);
                }
                _ => push_assignment(&mut root, item.target.trim(), &item.expression),
            }
        }

        let mut nested_designs = Vec::new();
        for (index, (instance_key, (instance_model, source))) in nested.into_iter().enumerate() {
            let stem = format!("{NESTED_OVERRIDE_DESIGN_STEM}_{index}");
            let dir = parent_dir(instance_model.as_path());
            let design_path = SourcePath::new(dir.join(format!("{stem}.one")));
            let relative = relative_path(&root_dir, &dir).join(&stem);
            let _ = writeln!(
                root,
                "apply {} to {instance_key}",
                relative.to_string_lossy().replace('\\', "/")
            );
            nested_designs.push((design_path, source));
        }

        OverrideDesigns {
            root: (Self::override_design_path(path), root),
            nested: nested_designs,
        }
    }
}

fn push_assignment(source: &mut String, target: &str, expression: &str) {
    source.push_str(target);
    source.push_str(" = ");
    source.push_str(expression.trim());
    source.push('\n');
}

fn is_generated_design(path: &SourcePath) -> bool {
    path.as_path()
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| {
            name == OVERRIDE_DESIGN_FILE_NAME || name.starts_with(NESTED_OVERRIDE_DESIGN_STEM)
        })
}

fn parent_dir(path: &Path) -> PathBuf {
    path.parent().map(Path::to_path_buf).unwrap_or_default()
}

/// Returns the file name without extension, used after `design`.
fn file_stem(path: &Path) -> String {
    path.file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// Returns `to` relative to `from` (both directories).
fn relative_path(from: &Path, to: &Path) -> PathBuf {
    let from: Vec<Component<'_>> = from.components().collect();
    let to: Vec<Component<'_>> = to.components().collect();
    let common = from.iter().zip(&to).take_while(|(a, b)| a == b).count();

    let mut result = PathBuf::new();
    for _ in common..from.len() {
        result.push("..");
    }
    for component in &to[common..] {
        result.push(component.as_os_str());
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relative_path_same_dir_is_empty() {
        assert_eq!(
            relative_path(Path::new("/a/b"), Path::new("/a/b")),
            PathBuf::new()
        );
    }

    #[test]
    fn relative_path_child_and_sibling() {
        assert_eq!(
            relative_path(Path::new("/a/b"), Path::new("/a/b/c")),
            PathBuf::from("c")
        );
        assert_eq!(
            relative_path(Path::new("/a/b"), Path::new("/a/d/e")),
            PathBuf::from("../d/e")
        );
    }

    #[test]
    fn root_and_one_level_overrides_are_inline() {
        let mut runtime = Runtime::new(
            crate::CacheReadPolicy::Never,
            crate::CacheWritePolicy::Never,
        );
        let path = ModelPath::from_str_with_ext("/models/top.on");
        let designs = runtime.override_designs(
            &path,
            &[
                ParameterOverride::new("r", "3 :km"),
                ParameterOverride::new("thrust.engine", "500 :N"),
            ],
        );

        assert_eq!(
            designs.root.0,
            SourcePath::new(PathBuf::from("/models/__oneil_overrides__.one"))
        );
        assert_eq!(
            designs.root.1,
            "design top\n\nr = 3 :km\nthrust.engine = 500 :N\n"
        );
        assert_eq!(designs.nested, Vec::new());
    }

    #[test]
    fn deep_overrides_use_an_applied_design() {
        let mut runtime = Runtime::new(
            crate::CacheReadPolicy::Never,
            crate::CacheWritePolicy::Never,
        );
        let path = ModelPath::from_str_with_ext("/models/top.on");
        let leaf = ModelPath::from_str_with_ext("/models/parts/leaf.on");
        let designs = runtime.override_designs(
            &path,
            &[ParameterOverride::new("p.y.x", "2 :m").with_instance_model(leaf)],
        );

        assert_eq!(
            designs.root.1,
            "design top\n\napply parts/oneil_api_overrides_0 to x.y\n"
        );
        assert_eq!(
            designs.nested,
            vec![(
                SourcePath::new(PathBuf::from("/models/parts/oneil_api_overrides_0.one")),
                "design leaf\np = 2 :m\n".to_string()
            )]
        );
    }
}
