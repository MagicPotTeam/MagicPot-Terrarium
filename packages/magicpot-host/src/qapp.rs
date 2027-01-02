//! Quick applications: the disk work of `qApp/fs.ts`, step for step.

use std::collections::HashSet;

use serde_json::{json, Value};

use crate::fsx::{self, Dirent};
use crate::js::{self, WStr};
use crate::npath::{self, join, normalize};
use crate::params::{self, Params};
use crate::server::{Detail, Sink};

const BUNDLED_INDEX_MARKER: &str = ".qapps-bundled-index.json";
const CFG_SUFFIX: &str = ".qacfg.json";
const WORKFLOW_SUFFIX: &str = ".prompt.json";
const MANIFEST_SUFFIX: &str = ".manifest.json";

/// The two directories: the one the application ships and the one the user owns.
#[derive(Debug)]
pub struct Storage {
    builtin_dir: String,
    writable_dir: String,
}

fn storage_param(params: &Params) -> Result<Storage, String> {
    let storage = params
        .get("storage")
        .ok_or_else(|| "`storage` is required".to_string())?;
    let storage = storage
        .as_object()
        .ok_or_else(|| "`storage` must be an object".to_string())?;
    Ok(Storage {
        builtin_dir: params::path(storage, "builtinDir")?,
        writable_dir: params::path(storage, "writableDir")?,
    })
}

/// The two directories of a request that may copy a shipped bundle into the
/// writable directory, with that request's `stage`: the copy is made under the
/// final name plus `stage` and `.tmp`, then renamed onto the final name, so it
/// lands whole or not at all. The methods that never copy take `Storage` alone.
#[derive(Debug)]
pub struct Staged {
    dirs: Storage,
    stage: String,
}

fn staged_param(params: &Params) -> Result<Staged, String> {
    Ok(Staged {
        dirs: storage_param(params)?,
        stage: params::file_name_part(params, "stage")?,
    })
}

/// Where a bundle lives: the base path its three files are named after.
#[derive(Debug, Clone)]
struct Paths {
    base_path: String,
}

impl Paths {
    /// `resolveQAppStoragePath` as `getQAppPaths` uses it; an impossible key is
    /// the error the legacy code throws.
    fn resolve(base_dir: &str, key: &str) -> Result<Paths, Detail> {
        resolve(base_dir, key).map_err(|label| Detail::Message {
            message: format!("Invalid QApp {label}"),
        })
    }

    fn q_app(&self) -> String {
        format!("{}{CFG_SUFFIX}", self.base_path)
    }

    fn workflow(&self) -> String {
        format!("{}{WORKFLOW_SUFFIX}", self.base_path)
    }

    fn manifest(&self) -> String {
        format!("{}{MANIFEST_SUFFIX}", self.base_path)
    }
}

/// `resolveQAppStoragePath`'s rules: a key is `/`-separated segments, none of
/// them empty, `.` or `..`, holding a forbidden character or a control character,
/// or ending in a dot or a space; the whole value is not trimmed and not absolute.
/// Fails with the label of what was asked for.
fn check(value: &str) -> Result<(), &'static str> {
    let normalized = value.replace('\\', "/");
    let segments: Vec<&str> = normalized.split('/').collect();
    let invalid = |segment: &str| {
        segment.is_empty()
            || segment == "."
            || segment == ".."
            || segment.contains(['<', '>', ':', '"', '|', '?', '*'])
            || segment.chars().any(|c| (c as u32) < 32)
            || segment.ends_with('.')
            || segment.ends_with(' ')
    };
    if value != js::trim(value)
        || normalized.is_empty()
        || normalized.starts_with('/')
        || npath::is_absolute(value)
        || segments.iter().any(|segment| invalid(segment))
    {
        return Err("key");
    }
    Ok(())
}

/// `resolveQAppStoragePath`: the root with the checked segments joined on, which
/// stays under the root because no segment is empty, `.` or `..`.
fn resolve(base_dir: &str, key: &str) -> Result<Paths, &'static str> {
    check(key)?;
    let root = normalize(base_dir);
    let normalized = key.replace('\\', "/");
    let segments: Vec<&str> = normalized.split('/').collect();
    let base_path = join(&[&root, &segments.join("\\")]);
    // The root is absolute for every request; then the joined path is inside it. Checked in
    // every build: nothing may ever be written outside the root asked for.
    assert!(
        !npath::is_absolute(&root) || is_under(&base_path, &root),
        "{} is not under {root}",
        base_path
    );
    Ok(Paths { base_path })
}

/// `resolveQAppStoragePath` for a key, as the parity tests compare it with the
/// legacy function: the key with `/` between its segments, and the base path.
pub fn resolve_key(base_dir: &str, value: &str) -> Result<(String, String), &'static str> {
    let Paths { base_path } = resolve(base_dir, value)?;
    Ok((value.replace('\\', "/"), base_path))
}

/// Whether `path` is `root` itself or inside it: the same spelling as the root,
/// then either nothing or a separator. A root spelled with a trailing separator
/// counts as such.
fn is_under(path: &str, root: &str) -> bool {
    match path.strip_prefix(root) {
        Some("") => true,
        Some(rest) => rest.starts_with('\\') || root.ends_with('\\'),
        None => false,
    }
}

fn ensure_dir(dir: &str) -> Result<(), Detail> {
    if !fsx::exists(dir) {
        fsx::mkdir_recursive(dir)?;
    }
    Ok(())
}

fn message(text: impl Into<String>) -> Detail {
    Detail::Message {
        message: text.into(),
    }
}

/// The bundles of a directory: the names that have both a workflow and a cfg
/// file, in the order the listing gives them, and the subdirectories to enter.
struct Scan {
    names: Vec<WStr>,
    directories: Vec<Dirent>,
}

fn scan(dir: &str) -> Result<Scan, Detail> {
    let dirents = fsx::read_dir(dir)?;
    let mut prompts: Vec<WStr> = Vec::new();
    let mut seen_prompts: HashSet<WStr> = HashSet::new();
    let mut qacfgs: HashSet<WStr> = HashSet::new();
    for dirent in &dirents {
        if !dirent.is_file() {
            continue;
        }
        if dirent.name.ends_with(WORKFLOW_SUFFIX) {
            let stem: WStr = js::replace_first(&dirent.name, WORKFLOW_SUFFIX, "")
                .encode_utf16()
                .collect();
            if seen_prompts.insert(stem.clone()) {
                prompts.push(stem);
            }
        }
        if dirent.name.ends_with(CFG_SUFFIX) {
            qacfgs.insert(
                js::replace_first(&dirent.name, CFG_SUFFIX, "")
                    .encode_utf16()
                    .collect(),
            );
        }
    }
    let mut directories = Vec::new();
    for dirent in dirents {
        let linked_directory =
            dirent.is_link() && fsx::stat_is_dir(&join(&[dir, &dirent.name])) == Some(true);
        if dirent.is_dir() || linked_directory {
            directories.push(dirent);
        }
    }
    Ok(Scan {
        names: prompts
            .into_iter()
            .filter(|name| qacfgs.contains(name))
            .collect(),
        directories,
    })
}

fn key_string(relative_dir: &str, name: &WStr) -> String {
    let name = String::from_utf16_lossy(name);
    if relative_dir.is_empty() {
        name
    } else {
        format!("{}/{}", relative_dir.replace('\\', "/"), name)
    }
}

/// `readManifest(..., { source: 'builtin' })` asked whether the source is
/// `builtin`: a missing or unreadable or unparsable manifest counts as `builtin`.
fn manifest_is_builtin(paths: &Paths) -> bool {
    let manifest_path = paths.manifest();
    if !fsx::exists(&manifest_path) {
        return true;
    }
    match fsx::read_file(&manifest_path) {
        Err(_) => true,
        Ok(text) => match js::json_parse(js::strip_bom(&text)) {
            None => true,
            Some(raw) => js::manifest_source_is_builtin(&raw),
        },
    }
}

/// `copyQAppBundleToWritableDir`: each of the three files that exists there and
/// not here is copied, staged next to its final name first; whether the copy
/// makes a bundle.
fn copy_bundle_to_writable(staged: &Staged, key: &str) -> Result<bool, Detail> {
    let source = Paths::resolve(&staged.dirs.builtin_dir, key)?;
    let target = Paths::resolve(&staged.dirs.writable_dir, key)?;
    fsx::mkdir_recursive(&npath::dirname(&target.q_app()))?;
    for (from, to) in [
        (source.q_app(), target.q_app()),
        (source.workflow(), target.workflow()),
        (source.manifest(), target.manifest()),
    ] {
        if fsx::exists(&from) && !fsx::exists(&to) {
            fsx::copy_file_staged(&from, &to, &staged.stage)?;
        }
    }
    Ok(fsx::exists(&target.q_app()) && fsx::exists(&target.workflow()))
}

/// `removeQAppBundle`: the three files, each when present.
fn remove_bundle(dir: &str, key: &str) -> Result<(), Detail> {
    let paths = Paths::resolve(dir, key)?;
    for path in [paths.q_app(), paths.workflow(), paths.manifest()] {
        if fsx::exists(&path) {
            fsx::unlink(&path)?;
        }
    }
    Ok(())
}

/// `migrateLegacyQApps`: a bundle in the shipped directory whose manifest says it
/// is not builtin is copied to the writable one and removed there.
fn migrate_legacy(staged: &Staged, relative_dir: &str) -> Result<(), Detail> {
    let builtin_dir = &staged.dirs.builtin_dir;
    let current = if relative_dir.is_empty() {
        builtin_dir.clone()
    } else {
        join(&[builtin_dir, relative_dir])
    };
    let scan = scan(&current)?;
    for name in &scan.names {
        let key = key_string(relative_dir, name);
        if manifest_is_builtin(&Paths::resolve(builtin_dir, &key)?) {
            continue;
        }
        if copy_bundle_to_writable(staged, &key)? {
            // A failure to remove is only logged by the legacy code.
            let _ = remove_bundle(builtin_dir, &key);
        }
    }
    for dirent in scan.directories {
        let sub = if relative_dir.is_empty() {
            dirent.name
        } else {
            join(&[relative_dir, &dirent.name])
        };
        migrate_legacy(staged, &sub)?;
    }
    Ok(())
}

/// The keys of `.qapps-bundled-index.json` as a set that remembers its order.
struct MaterializedKeys {
    order: Vec<WStr>,
    set: HashSet<WStr>,
}

fn marker_path(writable_dir: &str) -> String {
    join(&[&npath::dirname(writable_dir), BUNDLED_INDEX_MARKER])
}

/// `readBundledQAppMaterializationKeys`: anything wrong with the file is an empty set.
fn read_keys(writable_dir: &str) -> MaterializedKeys {
    let mut keys = MaterializedKeys {
        order: Vec::new(),
        set: HashSet::new(),
    };
    let Ok(text) = fsx::read_file(&marker_path(writable_dir)) else {
        return keys;
    };
    for units in js::marker_keys(&text) {
        if keys.set.insert(units.clone()) {
            keys.order.push(units);
        }
    }
    keys
}

/// `materializeBundledQApps`: every shipped bundle not yet in the index is copied
/// to the writable directory and added.
fn materialize(
    staged: &Staged,
    relative_dir: &str,
    keys: &mut MaterializedKeys,
) -> Result<(), Detail> {
    let builtin_dir = &staged.dirs.builtin_dir;
    let current = if relative_dir.is_empty() {
        builtin_dir.clone()
    } else {
        join(&[builtin_dir, relative_dir])
    };
    let scan = scan(&current)?;
    for name in &scan.names {
        let key = key_string(relative_dir, name);
        let key_units: WStr = key.encode_utf16().collect();
        if keys.set.contains(&key_units) {
            continue;
        }
        if copy_bundle_to_writable(staged, &key)? {
            keys.set.insert(key_units.clone());
            keys.order.push(key_units);
        }
    }
    for dirent in scan.directories {
        let sub = if relative_dir.is_empty() {
            dirent.name
        } else {
            join(&[relative_dir, &dirent.name])
        };
        materialize(staged, &sub, keys)?;
    }
    Ok(())
}

/** One file replaced whole, for a file that is overwritten rather than rolled
 * back: the new text goes to `<path><stage>.tmp` first and is renamed over the old
 * one. When that fails the staged file goes and the error is the rename's; no
 * `.bak` is made, so at no moment is the file missing. */
fn replace_file(path: &str, text: &str, stage: &str) -> Result<(), Detail> {
    // The legacy code opened the index for writing first and stopped there when a
    // folder is in its place: the same error, before anything is written. A rename
    // over a folder fails differently.
    if let Some(error) = fsx::folder_in_the_way_of_write(path) {
        return Err(error.into());
    }
    let staged = format!("{path}{stage}.tmp");
    fsx::write_file_exclusive(&staged, text)?;
    if let Err(error) = fsx::rename(&staged, path) {
        let _ = fsx::unlink(&staged);
        return Err(error.into());
    }
    Ok(())
}

/// `prepareQAppStorage`: both directories, the migration of legacy bundles, and
/// the materialization of shipped ones, with the index rewritten when it changed.
fn prepare(staged: &Staged) -> Result<(), Detail> {
    ensure_dir(&staged.dirs.builtin_dir)?;
    ensure_dir(&staged.dirs.writable_dir)?;
    migrate_legacy(staged, "")?;
    let mut keys = read_keys(&staged.dirs.writable_dir);
    let previous = keys.order.len();
    materialize(staged, "", &mut keys)?;
    if keys.order.len() != previous || previous == 0 {
        // Unlike the legacy code, which overwrites the file in place: the new index
        // is written beside the old one under this request's `stage` and renamed
        // over it in one step, so the file is always the whole old one or the whole
        // new one, whatever moment the process is lost at.
        replace_file(
            &marker_path(&staged.dirs.writable_dir),
            &js::stringify_keys(&keys.order),
            &staged.stage,
        )?;
    }
    Ok(())
}

fn text_or_null(path: &str) -> Value {
    match fsx::read_file(path) {
        Ok(text) => Value::String(text),
        Err(_) => Value::Null,
    }
}

/// `buildTree` over the writable directory: an app part for each bundle, and an
/// enter and a leave around every subdirectory, empty or not.
fn build_tree(storage: &Storage, relative_dir: &str, sink: &mut Sink) -> Result<(), Detail> {
    let current = if relative_dir.is_empty() {
        storage.writable_dir.clone()
    } else {
        join(&[&storage.writable_dir, relative_dir])
    };
    let scan = scan(&current)?;
    for name in &scan.names {
        let key = key_string(relative_dir, name);
        let manifest_path = Paths::resolve(&storage.writable_dir, &key)?.manifest();
        let manifest = if fsx::exists(&manifest_path) {
            fsx::read_file(&manifest_path)
                .map(Value::String)
                .unwrap_or(Value::Null)
        } else {
            Value::Null
        };
        let name = String::from_utf16_lossy(name);
        sink.part(json!({
            "kind": "app",
            "key": key,
            "name": name,
            "cfg": text_or_null(&join(&[&current, &format!("{name}{CFG_SUFFIX}")])),
            "workflow": text_or_null(&join(&[&current, &format!("{name}{WORKFLOW_SUFFIX}")])),
            "manifest": manifest,
        }))?;
    }
    for dirent in scan.directories {
        let sub = if relative_dir.is_empty() {
            dirent.name.clone()
        } else {
            join(&[relative_dir, &dirent.name])
        };
        sink.part(json!({ "kind": "enter", "key": sub.replace('\\', "/"), "name": dirent.name }))?;
        build_tree(storage, &sub, sink)?;
        sink.part(json!({ "kind": "leave" }))?;
    }
    Ok(())
}

#[derive(Debug)]
pub struct StorageParams {
    staged: Staged,
}

impl StorageParams {
    pub fn parse(params: &Params) -> Result<StorageParams, String> {
        Ok(StorageParams {
            staged: staged_param(params)?,
        })
    }
}

pub fn list(p: &StorageParams, sink: &mut Sink) -> Result<Value, Detail> {
    prepare(&p.staged)?;
    build_tree(&p.staged.dirs, "", sink)?;
    Ok(json!({}))
}

fn key_param(params: &Params) -> Result<String, String> {
    let key = params::name(params, "key")?;
    check(&key).map_err(|label| format!("`key` is not a valid QApp {label}"))?;
    Ok(key)
}

#[derive(Debug)]
pub struct KeyParams {
    staged: Staged,
    key: String,
}

impl KeyParams {
    pub fn parse(params: &Params) -> Result<KeyParams, String> {
        Ok(KeyParams {
            staged: staged_param(params)?,
            key: key_param(params)?,
        })
    }
}

pub fn get(p: &KeyParams, _sink: &mut Sink) -> Result<Value, Detail> {
    prepare(&p.staged)?;
    ensure_dir(&p.staged.dirs.writable_dir)?;
    let paths = Paths::resolve(&p.staged.dirs.writable_dir, &p.key)?;
    if !fsx::exists(&paths.workflow()) || !fsx::exists(&paths.q_app()) {
        return Err(message(format!("QApp {} not found", p.key)));
    }
    let cfg = fsx::read_file(&paths.q_app())?;
    let workflow = fsx::read_file(&paths.workflow())?;
    let manifest = if fsx::exists(&paths.manifest()) {
        fsx::read_file(&paths.manifest())
            .map(Value::String)
            .unwrap_or(Value::Null)
    } else {
        Value::Null
    };
    Ok(
        json!({ "workflowPath": paths.workflow(), "cfg": cfg, "workflow": workflow, "manifest": manifest }),
    )
}

/// What `saveQApp` does before the transaction: prepare, make the folder, read
/// the manifest that is there.
pub fn read_manifest(p: &KeyParams, _sink: &mut Sink) -> Result<Value, Detail> {
    prepare(&p.staged)?;
    ensure_dir(&p.staged.dirs.writable_dir)?;
    let paths = Paths::resolve(&p.staged.dirs.writable_dir, &p.key)?;
    fsx::mkdir_recursive(&npath::dirname(&paths.q_app()))?;
    Ok(json!({ "manifest": text_or_null(&paths.manifest()) }))
}

#[derive(Debug)]
pub struct WriteParams {
    storage: Storage,
    key: String,
    files: [String; 3],
    suffix: String,
}

fn suffix_param(params: &Params) -> Result<String, String> {
    params::file_name_part(params, "suffix")
}

impl WriteParams {
    pub fn parse(params: &Params) -> Result<WriteParams, String> {
        let files = params
            .get("files")
            .ok_or_else(|| "`files` is required".to_string())?;
        let files = files
            .as_object()
            .ok_or_else(|| "`files` must be an object".to_string())?;
        Ok(WriteParams {
            storage: storage_param(params)?,
            key: key_param(params)?,
            files: [
                params::text(files, "cfg")?,
                params::text(files, "workflow")?,
                params::text(files, "manifest")?,
            ],
            suffix: suffix_param(params)?,
        })
    }
}

struct AtomicFile {
    target: String,
    staged: String,
    backup: String,
    backed_up: bool,
    committed: bool,
    /// Set when the file could not be put back: its backup is then the only copy
    /// of what was there, and is left where it is.
    backup_kept: bool,
}

impl AtomicFile {
    fn new(target: &str, suffix: &str) -> AtomicFile {
        AtomicFile {
            target: target.to_string(),
            staged: format!("{target}{suffix}.tmp"),
            backup: format!("{target}{suffix}.bak"),
            backed_up: false,
            committed: false,
            backup_kept: false,
        }
    }
}

/// `replaceFilesAtomically`: every file is staged next to its target, the targets
/// are moved aside, the staged files take their place; a failure anywhere undoes
/// what was done, and the leftovers go. An undo that fails is its own error.
///
/// Unlike the legacy code, the backup of a file that could not be put back is not
/// removed with the other leftovers: it is the only copy of the user's old
/// contents.
fn replace_atomically(entries: &[(String, String)], suffix: &str) -> Result<(), Detail> {
    let mut files: Vec<AtomicFile> = entries
        .iter()
        .map(|(target, _)| AtomicFile::new(target, suffix))
        .collect();
    let mut attempt = || -> Result<(), Detail> {
        for (file, (_, contents)) in files.iter().zip(entries) {
            fsx::write_file_exclusive(&file.staged, contents)?;
        }
        for file in &mut files {
            match fsx::rename(&file.target, &file.backup) {
                Ok(()) => file.backed_up = true,
                Err(error) if error.code == "ENOENT" => {}
                Err(error) => return Err(error.into()),
            }
        }
        for file in &mut files {
            fsx::rename(&file.staged, &file.target)?;
            file.committed = true;
        }
        Ok(())
    };
    match attempt() {
        Ok(()) => {
            for file in &files {
                let _ = fsx::unlink(&file.backup);
            }
            Ok(())
        }
        Err(failure) => {
            let undo_failed = roll_back(&mut files);
            remove_leftovers(&files);
            if undo_failed {
                return Err(message("QApp transaction and rollback failed"));
            }
            Err(failure)
        }
    }
}

/// `rollbackAtomicFiles`: every file is put back, the last one first. Whether
/// one of them could not be.
fn roll_back(files: &mut [AtomicFile]) -> bool {
    let mut failed = false;
    for file in files.iter_mut().rev() {
        if put_back(file).is_err() {
            file.backup_kept = true;
            failed = true;
        }
    }
    failed
}

fn put_back(file: &mut AtomicFile) -> Result<(), Detail> {
    if file.committed {
        fsx::unlink(&file.target)?;
    }
    if file.backed_up {
        fsx::rename(&file.backup, &file.target)?;
        file.backed_up = false;
    }
    Ok(())
}

/// The staged files, and the backups of the files that are back in place.
fn remove_leftovers(files: &[AtomicFile]) {
    for file in files {
        let _ = fsx::unlink(&file.staged);
        if !file.backup_kept {
            let _ = fsx::unlink(&file.backup);
        }
    }
}

pub fn write(p: &WriteParams, _sink: &mut Sink) -> Result<Value, Detail> {
    let paths = Paths::resolve(&p.storage.writable_dir, &p.key)?;
    let [cfg, workflow, manifest] = &p.files;
    replace_atomically(
        &[
            (paths.q_app(), cfg.clone()),
            (paths.workflow(), workflow.clone()),
            (paths.manifest(), manifest.clone()),
        ],
        &p.suffix,
    )?;
    Ok(json!({}))
}

#[derive(Debug)]
pub struct WriteManifestParams {
    storage: Storage,
    key: String,
    text: String,
    suffix: String,
}

impl WriteManifestParams {
    pub fn parse(params: &Params) -> Result<WriteManifestParams, String> {
        Ok(WriteManifestParams {
            storage: storage_param(params)?,
            key: key_param(params)?,
            text: params::text(params, "text")?,
            suffix: suffix_param(params)?,
        })
    }
}

pub fn write_manifest(p: &WriteManifestParams, _sink: &mut Sink) -> Result<Value, Detail> {
    let paths = Paths::resolve(&p.storage.writable_dir, &p.key)?;
    replace_atomically(&[(paths.manifest(), p.text.clone())], &p.suffix)?;
    Ok(json!({}))
}

#[derive(Debug)]
pub struct DeleteParams {
    staged: Staged,
    key: String,
}

impl DeleteParams {
    pub fn parse(params: &Params) -> Result<DeleteParams, String> {
        Ok(DeleteParams {
            staged: staged_param(params)?,
            key: key_param(params)?,
        })
    }
}

/// `deleteFromDir`: a directory is removed whole; otherwise the three files.
/// Nothing there is `false`.
fn delete_from(dir: &str, key: &str) -> Result<bool, Detail> {
    let paths = Paths::resolve(dir, key)?;
    let has_directory = fsx::exists(&paths.base_path);
    let has_bundle = fsx::exists(&paths.q_app()) || fsx::exists(&paths.workflow());
    if !has_directory && !has_bundle {
        return Ok(false);
    }
    if has_directory && fsx::stat(&paths.base_path)?.is_dir() {
        fsx::rm_recursive(&paths.base_path)?;
        return Ok(true);
    }
    for path in [paths.q_app(), paths.workflow(), paths.manifest()] {
        if fsx::exists(&path) {
            fsx::unlink(&path)?;
        }
    }
    Ok(true)
}

/// `deleteQApp`: the writable directory first, then the shipped one.
pub fn delete(p: &DeleteParams, _sink: &mut Sink) -> Result<Value, Detail> {
    prepare(&p.staged)?;
    if delete_from(&p.staged.dirs.writable_dir, &p.key)? {
        return Ok(json!({}));
    }
    ensure_dir(&p.staged.dirs.builtin_dir)?;
    if delete_from(&p.staged.dirs.builtin_dir, &p.key)? {
        return Ok(json!({}));
    }
    Err(message(format!("QApp {} not found", p.key)))
}

#[derive(Debug)]
pub struct RenameParams {
    staged: Staged,
    key: String,
    new_key: String,
    case_only: bool,
}

impl RenameParams {
    pub fn parse(params: &Params) -> Result<RenameParams, String> {
        let new_key = params::name(params, "newKey")?;
        if let Err(label) = check(&new_key) {
            return Err(format!("`newKey` is not a valid QApp {label}"));
        }
        Ok(RenameParams {
            staged: staged_param(params)?,
            key: key_param(params)?,
            new_key,
            case_only: params::boolean(params, "caseOnly")?,
        })
    }
}

/// `renameQApp`: a directory is renamed whole; a bundle file by file, undone file
/// by file when one fails. The text of the renamed manifest goes back for the
/// application to rewrite, as the legacy code does.
pub fn rename(p: &RenameParams, _sink: &mut Sink) -> Result<Value, Detail> {
    ensure_dir(&p.staged.dirs.writable_dir)?;
    if p.key.starts_with('~') || p.new_key.starts_with('~') {
        return Err(message(
            "Names starting with ~ are reserved for built-in apps",
        ));
    }
    prepare(&p.staged)?;
    let paths = Paths::resolve(&p.staged.dirs.writable_dir, &p.key)?;
    let new_paths = Paths::resolve(&p.staged.dirs.writable_dir, &p.new_key)?;
    let is_directory = fsx::stat(&paths.base_path)
        .map(|meta| meta.is_dir())
        .unwrap_or(false);
    let has_bundle = fsx::exists(&paths.q_app()) && fsx::exists(&paths.workflow());
    if !is_directory && !has_bundle {
        return Err(message(format!("QApp {} is read-only", p.key)));
    }
    // The new name may be the old one in another case: then a target that exists
    // is the source itself, and not taken.
    let own = p.case_only && p.new_key != p.key && p.new_key.to_lowercase() == p.key.to_lowercase();
    let is_taken = |source: &str, target: &str| {
        fsx::exists(target) && !(own && fsx::is_same_file(source, target))
    };
    if is_taken(&paths.q_app(), &new_paths.q_app())
        || is_taken(&paths.workflow(), &new_paths.workflow())
        || is_taken(&paths.manifest(), &new_paths.manifest())
    {
        return Err(message(format!("QApp {} already exists", p.new_key)));
    }
    if is_directory {
        fsx::rename(&paths.base_path, &new_paths.base_path)?;
        return Ok(json!({ "directory": true, "manifest": null }));
    }
    let mut renames = vec![
        (paths.q_app(), new_paths.q_app()),
        (paths.workflow(), new_paths.workflow()),
    ];
    let renames_manifest = fsx::exists(&paths.manifest());
    if renames_manifest {
        renames.push((paths.manifest(), new_paths.manifest()));
    }
    let mut completed = 0;
    let failure = renames
        .iter()
        .find_map(|(source, target)| match fsx::rename(source, target) {
            Ok(()) => {
                completed += 1;
                None
            }
            Err(error) => Some(error),
        });
    if let Some(error) = failure {
        let mut undo_failed = false;
        for (source, target) in renames[..completed].iter().rev() {
            undo_failed |= fsx::rename(target, source).is_err();
        }
        return if undo_failed {
            Err(message("QApp rename and rollback failed"))
        } else {
            Err(error.into())
        };
    }
    let manifest = if renames_manifest {
        fsx::read_file(&new_paths.manifest())
            .map(Value::String)
            .unwrap_or(Value::Null)
    } else {
        Value::Null
    };
    Ok(json!({ "directory": false, "manifest": manifest }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_follow_the_legacy_rules() {
        for key in [
            "a",
            "a/b",
            "a\\b",
            "a b",
            "a.b/c",
            "~builtin",
            "ünï/😀",
            "a.b",
        ] {
            assert_eq!(check(key), Ok(()), "{key:?}");
        }
        for key in [
            "", " ", " a", "a ", "/a", "a/", "a//b", "./a", "a/..", "a.", "a. ", "C:\\a", "a:b",
            "a?b", "a*b", "a\"b", "a<b", "a>b", "a|b", "a\u{1}b",
        ] {
            assert_eq!(check(key), Err("key"), "{key:?}");
        }
    }

    #[test]
    fn resolved_paths_stay_under_their_root_however_the_root_is_spelled() {
        for root in [
            r"C:\x",
            r"C:\",
            r"C:\x\",
            r"\\srv\share",
            r"\\srv\share\",
            r"\\?\C:\x",
        ] {
            for key in ["a", "a/b", "a\\b", "ünï"] {
                let paths =
                    resolve(root, key).unwrap_or_else(|label| panic!("{root:?} {key:?}: {label}"));
                assert!(
                    is_under(&paths.base_path, &normalize(root)),
                    "{} under {root:?}",
                    paths.base_path
                );
            }
        }
        assert_eq!(resolve(r"C:\x", "a/b").unwrap().base_path, r"C:\x\a\b");
        assert_eq!(resolve(r"C:\", "a").unwrap().base_path, r"C:\a");
        assert_eq!(
            resolve(r"\\srv\share", "a").unwrap().base_path,
            r"\\srv\share\a"
        );
        // A root that is not absolute cannot contain anything; the result is relative.
        assert_eq!(resolve("", "a/b").unwrap().base_path, r"a\b");
    }

    #[test]
    fn is_under_sees_the_separator_and_not_a_longer_name() {
        assert!(is_under(r"C:\x\a", r"C:\x"));
        assert!(is_under(r"C:\x\a\b", r"C:\x"));
        assert!(is_under(r"C:\x", r"C:\x"));
        assert!(is_under(r"C:\a", r"C:\"));
        assert!(is_under(r"\\srv\share\a", r"\\srv\share\"));
        assert!(!is_under(r"C:\xy", r"C:\x"));
        assert!(!is_under(r"C:\x", r"C:\x\a"));
        assert!(!is_under(r"D:\x\a", r"C:\x"));
    }

    /// After the backups were made and the staged files took their place, another
    /// program holds one of the new files when the transaction has to be undone:
    /// the backup of that file stays, with the old contents; the others are put
    /// back and cleaned as always.
    #[test]
    fn a_backup_that_could_not_be_put_back_is_kept() {
        use std::os::windows::fs::OpenOptionsExt;

        use crate::scratch::Scratch;

        let scratch = Scratch::new();
        let suffix = ".magicpot-1-1-7";
        let mut files: Vec<AtomicFile> = ["app.qacfg.json", "app.prompt.json", "app.manifest.json"]
            .iter()
            .map(|name| AtomicFile::new(&format!("{}\\{name}", scratch.0), suffix))
            .collect();
        // The state after the last step that worked: the old contents in the
        // backups, the new ones in place.
        for (file, old) in files
            .iter_mut()
            .zip(["old cfg", "old workflow", "old manifest"])
        {
            std::fs::write(&file.target, format!("new {old}")).unwrap();
            std::fs::write(&file.backup, old).unwrap();
            file.backed_up = true;
            file.committed = true;
        }
        // Held without sharing, so that it cannot be deleted.
        let held = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&files[1].target)
            .unwrap();
        assert!(roll_back(&mut files));
        remove_leftovers(&files);
        drop(held);
        assert_eq!(
            std::fs::read_to_string(&files[0].target).unwrap(),
            "old cfg"
        );
        assert_eq!(
            std::fs::read_to_string(&files[2].target).unwrap(),
            "old manifest"
        );
        assert_eq!(
            std::fs::read_to_string(&files[1].backup).unwrap(),
            "old workflow",
            "the only copy of the old workflow"
        );
        assert_eq!(
            std::fs::read_to_string(&files[1].target).unwrap(),
            "new old workflow",
            "the new file could not go"
        );
        assert_eq!(
            scratch.names(),
            vec![
                "app.manifest.json".to_string(),
                "app.prompt.json".to_string(),
                format!("app.prompt.json{suffix}.bak"),
                "app.qacfg.json".to_string()
            ]
        );
    }
}
