//! File-level system graph for the Oneil visualizer (`oneil display`).
//!
//! Implements `oneil/systemGraph` (via `workspace/executeCommand`) and is also
//! used directly by the CLI's `display` command.
//!
//! Where `oneil/instanceTree` returns one node per evaluated *instance*, this
//! graph collapses instances to one node per *file*, and links files with one
//! edge per (parent file, child file) pair. Each edge lists every import
//! statement behind it (`submodel`, `reference`, or extraction alias) and the
//! parameters that actually flow across it, so the UI can answer "which values
//! does this file pull from that one?".
//!
//! Oneil forbids import cycles (a compile error), so the result is a DAG rooted
//! at the evaluated model. A file shared by several parents (typically a
//! `reference`d constants file) appears once, with one edge per parent.

use std::collections::HashSet;

use indexmap::{IndexMap, IndexSet};
use oneil_frontend::{InstanceGraph, InstancedModel};
use oneil_runtime::{ParameterOverride, Runtime, output, output::error::RuntimeErrors};
use oneil_shared::paths::ModelPath;
use serde::Serialize;

// ── Response types ───────────────────────────────────────────────────────────

/// The file-level system graph of an evaluated model.
#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ts-bindings", derive(ts_rs::TS))]
pub struct SystemGraph {
    /// Absolute path of the root model file (the model that was evaluated).
    pub root: String,
    /// One node per model file, root first, then in discovery order.
    pub nodes: Vec<SystemNode>,
    /// One edge per (parent file, child file) pair.
    pub edges: Vec<SystemEdge>,
    /// Python files imported anywhere in the system (`import foo`).
    pub python_files: Vec<SystemPythonFile>,
}

/// One model file in the system.
#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ts-bindings", derive(ts_rs::TS))]
pub struct SystemNode {
    /// Absolute file path; also the node's unique id.
    pub id: String,
    /// File stem (e.g. `rover` for `rover.on`).
    pub name: String,
    /// Shortest number of import hops from the root (root is 0).
    pub depth: usize,
    /// Number of evaluated instances of this file in the system (a file used
    /// as a submodel twice, or with different designs, has several).
    pub instance_count: usize,
    /// Model-level note, if present.
    pub note: Option<String>,
    /// Parameters of the first evaluated instance of this file, in source order.
    pub parameters: Vec<SystemParameter>,
    /// Number of tests in the file.
    pub tests_total: usize,
    /// Number of tests that passed.
    pub tests_passed: usize,
}

/// One parameter of a file node.
#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ts-bindings", derive(ts_rs::TS))]
pub struct SystemParameter {
    /// Identifier (e.g. `m_p`).
    pub name: String,
    /// Human-readable label (e.g. `"Probe mass"`).
    pub label: String,
    /// Evaluated value.
    pub value: output::EvaluatedValue,
    /// Print level: `"none"`, `"trace"`, or `"performance"`.
    #[cfg_attr(
        feature = "ts-bindings",
        ts(type = "\"none\" | \"trace\" | \"performance\"")
    )]
    pub print_level: &'static str,
    /// `true` when the value depends on no other parameter (a value written
    /// directly, such as `m = 500 :kg`). These are the slider candidates.
    pub is_independent: bool,
    /// `true` when some parent file reads this parameter.
    pub is_exported: bool,
    /// `true` when this parameter reads a parameter from another file.
    pub is_imported: bool,
    /// The parameter's limits in its own unit (slider range).
    pub limits: SystemLimits,
}

/// Evaluated limits of a parameter, in the parameter's own unit.
#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ts-bindings", derive(ts_rs::TS))]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SystemLimits {
    /// No limits declared: numbers must be non-negative, `(0, inf)`.
    Default,
    /// Continuous `(min, max)` limits.
    Range {
        /// Lower bound.
        min: output::EvaluatedValue,
        /// Upper bound.
        max: output::EvaluatedValue,
    },
    /// Discrete `[a, b, ...]` limits.
    Discrete {
        /// The allowed values.
        values: Vec<output::EvaluatedValue>,
    },
}

impl From<&output::ParameterLimits> for SystemLimits {
    fn from(limits: &output::ParameterLimits) -> Self {
        match limits {
            output::ParameterLimits::Default => Self::Default,
            output::ParameterLimits::Range { min, max } => Self::Range {
                min: output::EvaluatedValue::from(min),
                max: output::EvaluatedValue::from(max),
            },
            output::ParameterLimits::Discrete { values } => Self::Discrete {
                values: values.iter().map(output::EvaluatedValue::from).collect(),
            },
        }
    }
}

/// How a parent file links to a child file.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts-bindings", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum LinkKind {
    /// `submodel child as alias`: the child is a part of the parent.
    Submodel,
    /// `reference child as alias`: shared data such as constants.
    Reference,
    /// `submodel x [nested as alias]`: a local name for a nested submodel.
    Alias,
}

/// All links from one parent file to one child file.
#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ts-bindings", derive(ts_rs::TS))]
pub struct SystemEdge {
    /// Parent (importing) file id.
    pub parent: String,
    /// Child (imported) file id.
    pub child: String,
    /// Strongest link kind across `links`: submodel, then reference, then alias.
    pub kind: LinkKind,
    /// Every import statement behind this edge, in discovery order.
    pub links: Vec<SystemLink>,
}

/// One import statement (one alias) from a parent file to a child file.
#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ts-bindings", derive(ts_rs::TS))]
pub struct SystemLink {
    /// The alias in the parent (e.g. `earth` in `submodel planet as earth`).
    pub alias: String,
    /// Kind of import.
    pub kind: LinkKind,
    /// Child parameters the parent reads through this alias.
    pub values: Vec<SystemFlow>,
}

/// One child parameter read by the parent through a link.
#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ts-bindings", derive(ts_rs::TS))]
pub struct SystemFlow {
    /// Child parameter identifier.
    pub name: String,
    /// Child parameter label.
    pub label: String,
    /// Child parameter value, as seen through this alias.
    pub value: output::EvaluatedValue,
    /// Parent parameters that read it.
    pub used_by: Vec<String>,
}

/// A Python file imported by one or more model files.
#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ts-bindings", derive(ts_rs::TS))]
pub struct SystemPythonFile {
    /// Absolute path of the `.py` file.
    pub id: String,
    /// File stem.
    pub name: String,
    /// Model files that import it.
    pub imported_by: Vec<String>,
}

// ── Entry point ──────────────────────────────────────────────────────────────

/// Evaluates `model_path` and builds its file-level [`SystemGraph`].
///
/// Design files (`.one`) are evaluated against their target model, as with
/// `oneil eval`.
///
/// # Errors
///
/// Returns the evaluation's diagnostics as a single string when the model
/// could not be evaluated (including import cycles).
pub fn build_system_graph(
    runtime: &mut Runtime,
    model_path: &ModelPath,
) -> Result<SystemGraph, String> {
    let (graph, errors) = build_system_graph_with_errors(runtime, model_path, &[]);
    graph.ok_or_else(|| {
        let messages: Vec<String> = errors
            .to_vec()
            .iter()
            .map(|e| e.message().to_string())
            .collect();
        if messages.is_empty() {
            "evaluation produced no result".to_string()
        } else {
            messages.join("\n")
        }
    })
}

/// Builds the graph with "what-if" `overrides`, returning diagnostics too.
///
/// Unlike [`build_system_graph`], the evaluation diagnostics are returned in
/// full so a caller can print them. The graph is `None` when the model could
/// not be evaluated.
pub fn build_system_graph_with_errors(
    runtime: &mut Runtime,
    model_path: &ModelPath,
    overrides: &[ParameterOverride],
) -> (Option<SystemGraph>, RuntimeErrors) {
    let mut builder = Builder::default();
    let errors = {
        let (model_opt, errors) = runtime.eval_model_with_overrides(model_path, overrides);
        let Some(model) = model_opt else {
            return (None, errors);
        };
        builder.root = model.path().as_path().display().to_string();
        builder.visit(model, 0, true);
        errors
    };

    let ir = IrInfo::from_graph(runtime.composed_graph());
    (Some(builder.finish(&ir)), errors)
}

// ── IR side info (aliases, notes, Python imports) ────────────────────────────

#[derive(Default)]
struct IrInfo {
    /// Extraction aliases declared in each file.
    aliases: IndexMap<String, HashSet<String>>,
    /// Model note of each file.
    notes: IndexMap<String, String>,
    /// Python files imported by each model file.
    python: IndexMap<String, Vec<String>>,
    /// For each file, each parameter's cross-file reads as (alias, parameter).
    external: IndexMap<String, IndexMap<String, Vec<(String, String)>>>,
}

impl IrInfo {
    fn external_reads(&self, file: &str, param: &str) -> &[(String, String)] {
        self.external
            .get(file)
            .and_then(|params| params.get(param))
            .map_or(&[], Vec::as_slice)
    }

    fn from_graph(graph: Option<&InstanceGraph>) -> Self {
        let mut info = Self::default();
        if let Some(graph) = graph {
            info.collect(&graph.root);
            for model in graph.reference_pool.values() {
                info.collect(model);
            }
        }
        info
    }

    fn collect(&mut self, model: &InstancedModel) {
        let id = model.path().as_path().display().to_string();
        if !self.aliases.contains_key(&id) {
            self.aliases.insert(
                id.clone(),
                model
                    .aliases()
                    .keys()
                    .map(|a| a.as_str().to_string())
                    .collect(),
            );
            if let Some(note) = model.note() {
                self.notes.insert(id.clone(), note.content().to_string());
            }
            let python_paths: Vec<String> = model
                .python_imports()
                .keys()
                .map(|p| p.as_path().display().to_string())
                .collect();
            if !python_paths.is_empty() {
                self.python.insert(id.clone(), python_paths);
            }
            let external = model
                .parameters()
                .iter()
                .map(|(name, param)| {
                    let reads = param
                        .dependencies()
                        .external()
                        .keys()
                        .map(|(alias, child_param)| {
                            (alias.as_str().to_string(), child_param.as_str().to_string())
                        })
                        .collect();
                    (name.as_str().to_string(), reads)
                })
                .collect();
            self.external.insert(id, external);
        }
        for submodel in model.submodels().values() {
            self.collect(&submodel.instance);
        }
    }
}

// ── Builder ──────────────────────────────────────────────────────────────────

struct NodeAcc {
    depth: usize,
    instance_count: usize,
    parameters: Vec<SystemParameter>,
    tests_total: usize,
    tests_passed: usize,
}

struct EdgeAcc {
    links: IndexMap<String, LinkAcc>,
}

struct LinkAcc {
    is_submodel: bool,
    /// Child parameters as seen through this alias: name -> (label, value).
    child_params: IndexMap<String, (String, output::EvaluatedValue)>,
}

#[derive(Default)]
struct Builder {
    root: String,
    nodes: IndexMap<String, NodeAcc>,
    edges: IndexMap<(String, String), EdgeAcc>,
    /// Parameter names that read another parameter of the same file, per file.
    has_local_deps: HashSet<(String, String)>,
}

impl Builder {
    /// Walks one evaluated instance.
    ///
    /// `owned` is true for the root and for `submodel` children: each such
    /// arrival is a distinct instance of the file. `reference` targets are
    /// shared single instances, and extraction aliases point at an instance
    /// that is also reached through its `submodel` chain, so neither counts
    /// as a new instance, and an already-seen shared file is not re-walked.
    fn visit(&mut self, model: output::reference::ModelReference<'_>, depth: usize, owned: bool) {
        let id = model.path().as_path().display().to_string();

        if let Some(node) = self.nodes.get_mut(&id) {
            node.depth = node.depth.min(depth);
            if !owned {
                return;
            }
            node.instance_count += 1;
        } else {
            let tests = model.tests();
            self.nodes.insert(
                id.clone(),
                NodeAcc {
                    depth,
                    instance_count: usize::from(owned),
                    parameters: model.parameters().values().map(|p| to_param(p)).collect(),
                    tests_total: tests.len(),
                    tests_passed: tests.values().filter(|t| t.passed()).count(),
                },
            );
        }

        let submodels = model.submodels();
        for (name, param) in model.parameters() {
            if !param.dependencies.parameter_dependencies.is_empty() {
                self.has_local_deps.insert((id.clone(), name.to_string()));
            }
        }

        for (alias, child) in model.references() {
            let child_id = child.path().as_path().display().to_string();

            let edge = self
                .edges
                .entry((id.clone(), child_id))
                .or_insert_with(|| EdgeAcc {
                    links: IndexMap::new(),
                });
            edge.links
                .entry(alias.as_str().to_string())
                .or_insert_with(|| LinkAcc {
                    is_submodel: submodels.contains(alias),
                    child_params: child
                        .parameters()
                        .into_iter()
                        .map(|(name, p)| {
                            (
                                name.to_string(),
                                (
                                    p.label.as_str().to_string(),
                                    output::EvaluatedValue::from(&p.value),
                                ),
                            )
                        })
                        .collect(),
                });

            self.visit(child, depth + 1, submodels.contains(alias));
        }
    }

    fn finish(self, ir: &IrInfo) -> SystemGraph {
        let Self {
            root,
            nodes,
            edges,
            has_local_deps,
        } = self;

        let mut exported: HashSet<(String, String)> = HashSet::new();
        let edges = edges
            .into_iter()
            .map(|((parent, child), acc)| build_edge(parent, child, acc, &nodes, ir, &mut exported))
            .collect();

        let mut nodes: Vec<(String, NodeAcc)> = nodes.into_iter().collect();
        // Root first, then by depth, keeping discovery order within a level.
        nodes.sort_by_key(|(_, n)| n.depth);
        let nodes = nodes
            .into_iter()
            .map(|(id, acc)| build_node(id, acc, ir, &exported, &has_local_deps))
            .collect();

        SystemGraph {
            root,
            nodes,
            edges,
            python_files: build_python_files(ir),
        }
    }
}

/// Builds one edge, resolving which child parameters each link carries from
/// the IR's record of `param.alias` reads in the parent file. Records every
/// child parameter read into `exported`.
fn build_edge(
    parent: String,
    child: String,
    acc: EdgeAcc,
    nodes: &IndexMap<String, NodeAcc>,
    ir: &IrInfo,
    exported: &mut HashSet<(String, String)>,
) -> SystemEdge {
    let parent_params: Vec<&String> = nodes
        .get(&parent)
        .map(|n| n.parameters.iter().map(|p| &p.name).collect())
        .unwrap_or_default();
    let parent_aliases = ir.aliases.get(&parent);

    let links: Vec<SystemLink> = acc
        .links
        .into_iter()
        .map(|(alias, link)| {
            let mut flows: IndexMap<String, IndexSet<String>> = IndexMap::new();
            for parent_param in &parent_params {
                for (read_alias, child_param) in ir.external_reads(&parent, parent_param) {
                    if *read_alias == alias {
                        flows
                            .entry(child_param.clone())
                            .or_default()
                            .insert((*parent_param).clone());
                    }
                }
            }
            let values = flows
                .into_iter()
                .filter_map(|(name, used_by)| {
                    let (label, value) = link.child_params.get(&name)?.clone();
                    exported.insert((child.clone(), name.clone()));
                    Some(SystemFlow {
                        name,
                        label,
                        value,
                        used_by: used_by.into_iter().collect(),
                    })
                })
                .collect();
            let kind = if link.is_submodel {
                LinkKind::Submodel
            } else if parent_aliases.is_some_and(|a| a.contains(&alias)) {
                LinkKind::Alias
            } else {
                LinkKind::Reference
            };
            SystemLink {
                alias,
                kind,
                values,
            }
        })
        .collect();

    SystemEdge {
        kind: strongest_kind(&links),
        parent,
        child,
        links,
    }
}

fn build_node(
    id: String,
    acc: NodeAcc,
    ir: &IrInfo,
    exported: &HashSet<(String, String)>,
    has_local_deps: &HashSet<(String, String)>,
) -> SystemNode {
    let parameters = acc
        .parameters
        .into_iter()
        .map(|mut p| {
            let key = (id.clone(), p.name.clone());
            p.is_exported = exported.contains(&key);
            p.is_imported = !ir.external_reads(&id, &p.name).is_empty();
            p.is_independent = !p.is_imported && !has_local_deps.contains(&key);
            p
        })
        .collect();
    SystemNode {
        name: file_stem(&id),
        note: ir.notes.get(&id).cloned(),
        depth: acc.depth,
        instance_count: acc.instance_count.max(1),
        parameters,
        tests_total: acc.tests_total,
        tests_passed: acc.tests_passed,
        id,
    }
}

fn build_python_files(ir: &IrInfo) -> Vec<SystemPythonFile> {
    let mut python_files: IndexMap<String, Vec<String>> = IndexMap::new();
    for (model_id, py_paths) in &ir.python {
        for py in py_paths {
            python_files
                .entry(py.clone())
                .or_default()
                .push(model_id.clone());
        }
    }
    python_files
        .into_iter()
        .map(|(id, imported_by)| SystemPythonFile {
            name: file_stem(&id),
            id,
            imported_by,
        })
        .collect()
}

fn strongest_kind(links: &[SystemLink]) -> LinkKind {
    if links.iter().any(|l| l.kind == LinkKind::Submodel) {
        LinkKind::Submodel
    } else if links.iter().any(|l| l.kind == LinkKind::Reference) {
        LinkKind::Reference
    } else {
        LinkKind::Alias
    }
}

fn to_param(param: &output::Parameter) -> SystemParameter {
    SystemParameter {
        name: param.ident.as_str().to_string(),
        label: param.label.as_str().to_string(),
        value: output::EvaluatedValue::from(&param.value),
        print_level: match param.print_level {
            output::PrintLevel::None => "none",
            output::PrintLevel::Trace => "trace",
            output::PrintLevel::Performance => "performance",
        },
        limits: SystemLimits::from(&param.limits),
        // Filled in by `Builder::finish`, which has the IR's dependency data.
        is_independent: false,
        is_exported: false,
        is_imported: false,
    }
}

fn file_stem(path: &str) -> String {
    std::path::Path::new(path)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(path)
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn link(kind: LinkKind) -> SystemLink {
        SystemLink {
            alias: "a".to_string(),
            kind,
            values: Vec::new(),
        }
    }

    #[test]
    fn strongest_kind_prefers_submodel_then_reference() {
        assert_eq!(
            strongest_kind(&[link(LinkKind::Alias), link(LinkKind::Submodel)]),
            LinkKind::Submodel
        );
        assert_eq!(
            strongest_kind(&[link(LinkKind::Alias), link(LinkKind::Reference)]),
            LinkKind::Reference
        );
        assert_eq!(strongest_kind(&[link(LinkKind::Alias)]), LinkKind::Alias);
    }

    #[test]
    fn file_stem_strips_dir_and_extension() {
        assert_eq!(file_stem("/a/b/rover.on"), "rover");
        assert_eq!(file_stem("/a/b/high_dv.one"), "high_dv");
    }
}
