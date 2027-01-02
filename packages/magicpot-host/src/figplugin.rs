//! The Figma plugin center's reads: the disk mechanisms behind `load`, `scan`,
//! `verifyOwned` and `listManaged` of `figplugin/centerStore.ts`, step for step.
//! Every method here only reads. The policy (schemas, digests of small values,
//! identities, what counts) stays in the application, which is also why a budget or a
//! deadline that the legacy code raised an error class for comes back as a value.

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::time::Instant;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::fsx;
use crate::npath;
use crate::params::{self, Params};
use crate::server::{Detail, Sink};

const MAX_STORE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_SCAN: usize = 512;

/// `figplugin.readRecord {path, maxBytes, remainingBytes?, remainingMs?}`:
/// `readRegular` of one file. Done `{"text", "charged"}` (the text as Node's
/// `toString('utf8')` gives it, and the bytes read, growth probe included); with a
/// budget, `{"budget": true}` where the legacy code raised `ReadBudgetExceeded` and
/// `{"timeout": true}` where it raised `FigPluginManagementError('TIMEOUT')`.
#[derive(Debug)]
pub struct ReadParams {
    path: String,
    max_bytes: u64,
    remaining_bytes: Option<u64>,
    remaining_ms: Option<u64>,
    /// When the frame came in: the remaining time counts from here, so the wait in
    /// the host's queue is part of it, as the wait for the root lock is in the legacy code.
    received: Instant,
}

/// `figplugin.scan {dir, limit}`: `scan` without a deadline (the application checks
/// its own around the request). Done `{"names", "truncated"}`.
#[derive(Debug)]
pub struct ScanParams {
    dir: String,
    limit: usize,
}

/// `figplugin.verifyOwned {directory, inventory, allowMissing, remainingMs?}`: every
/// file of the inventory read and hashed, the directories around it checked. Done
/// `{"ok": true}`, or `{"timeout": true}`; a refusal is an error as the legacy code
/// threw it (`io`, or a plain `Error` text).
#[derive(Debug)]
pub struct VerifyParams {
    directory: String,
    inventory: Vec<FileEntry>,
    allow_missing: bool,
    received: Instant,
    remaining_ms: Option<u64>,
}

#[derive(Debug)]
struct FileEntry {
    path: String,
    bytes: u64,
    sha256: String,
}

/// `figplugin.listRecords {root, limit, maxBytes, remainingMs}`: `scan` of the root,
/// then every record name in that order read with the budget, one part each:
/// `{"name", "text", "charged"}` or `{"name", "error", "charged"}`. Done
/// `{"truncated", "stopped"}`: whether the scan left names out, and `null`, `"budget"`
/// or `"deadline"` for where the reads stopped.
#[derive(Debug)]
pub struct ListParams {
    root: String,
    limit: usize,
    max_bytes: u64,
    remaining_ms: u64,
    /// When the frame came in; see `ReadParams::received`.
    received: Instant,
}

fn number(params: &Params, key: &str) -> Result<u64, String> {
    match params.get(key) {
        Some(Value::Number(number)) => number
            .as_u64()
            .ok_or_else(|| format!("`{key}` must be a non-negative integer")),
        _ => Err(format!("`{key}` is required")),
    }
}

fn opt_number(params: &Params, key: &str) -> Result<Option<u64>, String> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(number)) => number
            .as_u64()
            .map(Some)
            .ok_or_else(|| format!("`{key}` must be a non-negative integer")),
        _ => Err(format!("`{key}` must be a number")),
    }
}

impl ReadParams {
    pub fn parse(params: &Params) -> Result<Self, String> {
        Ok(Self {
            path: params::path(params, "path")?,
            max_bytes: number(params, "maxBytes")?,
            remaining_bytes: opt_number(params, "remainingBytes")?,
            remaining_ms: opt_number(params, "remainingMs")?,
            received: Instant::now(),
        })
    }
}

impl ScanParams {
    pub fn parse(params: &Params) -> Result<Self, String> {
        Ok(Self {
            dir: params::path(params, "dir")?,
            limit: usize::try_from(number(params, "limit")?)
                .map_err(|_| "`limit` is too large".to_string())?,
        })
    }
}

impl VerifyParams {
    pub fn parse(params: &Params) -> Result<Self, String> {
        let mut inventory = Vec::new();
        for file in params::object_list(params, "inventory")? {
            inventory.push(FileEntry {
                path: params::name(&file, "path")?,
                bytes: number(&file, "bytes")?,
                sha256: params::name(&file, "sha256")?,
            });
        }
        Ok(Self {
            directory: params::path(params, "directory")?,
            inventory,
            allow_missing: params::boolean(params, "allowMissing")?,
            remaining_ms: opt_number(params, "remainingMs")?,
            received: Instant::now(),
        })
    }
}

impl ListParams {
    pub fn parse(params: &Params) -> Result<Self, String> {
        Ok(Self {
            root: params::path(params, "root")?,
            limit: usize::try_from(number(params, "limit")?)
                .map_err(|_| "`limit` is too large".to_string())?,
            max_bytes: number(params, "maxBytes")?,
            remaining_ms: number(params, "remainingMs")?,
            received: Instant::now(),
        })
    }
}

/// The error the legacy code threw as a plain `Error`.
fn refused(text: &str) -> Detail {
    Detail::Message {
        message: text.to_string(),
    }
}

/// A budget as `readRegular` takes it: the bytes left and the moment the call is over,
/// both looked at only where the legacy code looks at them, which is when there is one.
struct Budget {
    remaining_bytes: u64,
    over: Option<Instant>,
}

impl Budget {
    fn deadline(&self) -> Result<(), Stopped> {
        if self.over.is_some_and(|over| Instant::now() >= over) {
            return Err(Stopped::Deadline);
        }
        Ok(())
    }
}

/// How `readRegular` stops: with an error to answer, or on the budget or the deadline
/// (values the application turns into its own error classes).
enum Stopped {
    Error(Detail),
    Budget,
    Deadline,
}

impl From<fsx::IoError> for Stopped {
    fn from(error: fsx::IoError) -> Self {
        Stopped::Error(error.into())
    }
}

impl From<Detail> for Stopped {
    fn from(detail: Detail) -> Self {
        Stopped::Error(detail)
    }
}

type Reading<T> = Result<T, Stopped>;

fn missing(detail: &Detail) -> bool {
    matches!(detail, Detail::Io { code, .. } if code == "ENOENT")
}

/// `safeDirectory(directory, create = false)`: from the root down, every part must be
/// there, be a directory and not be a link; with `create`, a missing one is made first.
fn safe_directory(directory: &str, create: bool) -> Reading<()> {
    let resolved = npath::resolve(directory);
    let mut chain = vec![resolved.clone()];
    let mut current = resolved.as_str();
    loop {
        let parent = npath::dirname(current);
        if parent == current {
            break;
        }
        chain.push(parent.clone());
        current = chain.last().map(String::as_str).unwrap_or_default();
    }
    for part in chain.iter().rev() {
        let info = match fsx::lstat_info(part) {
            Ok(info) => info,
            Err(error) if create && error.code == "ENOENT" => {
                // Made as `fs.mkdir` does; one that came to be meanwhile is fine.
                if let Err(made) = fsx::mkdir(part) {
                    if made.code != "EEXIST" {
                        return Err(made.into());
                    }
                }
                fsx::lstat_info(part)?
            }
            Err(error) => return Err(error.into()),
        };
        if !info.is_dir() || info.is_link() {
            return Err(refused("Unsafe directory").into());
        }
    }
    Ok(())
}

/// `readRegular(filename, maximum, budget?)`: the entry must be a file nobody else
/// links to, no larger than the maximum; it is read through one handle, which must be
/// the entry `lstat` saw, and the entry must not have changed under the read. Gives
/// the bytes; `charged` receives how many were read, the growth probe included, also
/// when the read fails after reading, as the legacy budget is charged.
fn read_regular(
    filename: &str,
    maximum: u64,
    mut budget: Option<&mut Budget>,
    charged: &mut u64,
) -> Reading<Vec<u8>> {
    if let Some(budget) = budget.as_mut() {
        budget.deadline()?;
    }
    safe_directory(&npath::dirname(filename), false)?;
    let info = fsx::lstat_info(filename)?;
    if !info.is_file() || info.is_link() || info.links != 1 || info.size > maximum {
        return Err(refused("Unsafe file").into());
    }
    if let Some(budget) = budget.as_mut() {
        budget.deadline()?;
        // Charge the probe too, as the allocation did.
        if info.size > budget.remaining_bytes {
            return Err(Stopped::Budget);
        }
    }
    let mut file = fsx::open_read(filename)?;
    let opened = fsx::handle_info(&file)?;
    if !opened.is_file()
        || opened.links != 1
        || opened.index != info.index
        || opened.volume != info.volume
        || opened.size != info.size
    {
        return Err(refused("File changed").into());
    }
    let allowed = budget
        .as_ref()
        .map_or(u64::MAX, |budget| budget.remaining_bytes);
    let wanted = info.size.saturating_add(1).min(allowed) as usize;
    let mut buffer = vec![0u8; wanted];
    let mut offset = 0usize;
    while offset < buffer.len() {
        if let Some(budget) = budget.as_mut() {
            budget.deadline()?;
        }
        match file.read(&mut buffer[offset..]) {
            Ok(0) => break,
            Ok(count) => {
                offset += count;
                *charged = offset as u64;
                if let Some(budget) = budget.as_mut() {
                    budget.remaining_bytes -= count as u64;
                }
            }
            Err(error) => {
                let raw = fsx::raw_of(&error);
                return Err(fsx::IoError::bare("read", raw).into());
            }
        }
    }
    let after = fsx::handle_info(&file)?;
    let current = fsx::lstat_info(filename)?;
    if offset as u64 != info.size
        || after.size != info.size
        || after.links != 1
        || after.write_time != opened.write_time
        || after.change_time != opened.change_time
        || current.is_link()
        || current.links != 1
        || current.index != info.index
        || current.volume != info.volume
    {
        return Err(refused("File changed").into());
    }
    safe_directory(&npath::dirname(filename), false)?;
    if let Some(budget) = budget.as_mut() {
        budget.deadline()?;
    }
    buffer.truncate(offset);
    Ok(buffer)
}

/// The budget of a request: given when the request carries a byte limit.
fn budget_of(p: &ReadParams) -> Option<Budget> {
    p.remaining_bytes.map(|remaining_bytes| Budget {
        remaining_bytes,
        over: deadline_of(p.remaining_ms, p.received),
    })
}

fn deadline_of(remaining_ms: Option<u64>, received: Instant) -> Option<Instant> {
    remaining_ms.map(|ms| received + std::time::Duration::from_millis(ms))
}

/// Text as Node's `Buffer.toString('utf8')` gives it: what is not UTF-8 becomes U+FFFD.
fn utf8_text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

/// The answer of a read that stopped on the budget or the deadline.
fn stopped_value(stopped: &Stopped) -> Value {
    match stopped {
        Stopped::Budget => json!({ "budget": true }),
        _ => json!({ "timeout": true }),
    }
}

pub fn read_record(p: &ReadParams, _sink: &mut Sink) -> Result<Value, Detail> {
    let mut budget = budget_of(p);
    let mut charged = 0;
    match read_regular(&p.path, p.max_bytes, budget.as_mut(), &mut charged) {
        Ok(bytes) => Ok(json!({ "text": utf8_text(&bytes), "charged": charged })),
        Err(Stopped::Error(detail)) => Err(detail),
        Err(stopped) => Ok(stopped_value(&stopped)),
    }
}

/// `scan(directory, limit, deadlineAt?)`: the chain of the directory checked, then at
/// most `limit` names in the order the system lists them.
fn scan(directory: &str, limit: usize, deadline: Option<Instant>) -> Reading<(Vec<String>, bool)> {
    if deadline.is_some_and(|over| Instant::now() >= over) {
        return Err(Stopped::Deadline);
    }
    safe_directory(directory, false)?;
    if deadline.is_some_and(|over| Instant::now() >= over) {
        return Err(Stopped::Deadline);
    }
    let (names, truncated) = fsx::opendir_names(directory, limit)?;
    if deadline.is_some_and(|over| Instant::now() >= over) {
        return Err(Stopped::Deadline);
    }
    Ok((names, truncated))
}

pub fn scan_dir(p: &ScanParams, _sink: &mut Sink) -> Result<Value, Detail> {
    match scan(&p.dir, p.limit, None) {
        Ok((names, truncated)) => Ok(json!({ "names": names, "truncated": truncated })),
        Err(Stopped::Error(detail)) => Err(detail),
        Err(stopped) => Ok(stopped_value(&stopped)),
    }
}

/// The one the legacy `digest` of a buffer is: sha256, lowercase hex.
fn digest(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    let sum = hasher.finalize();
    let mut text = String::with_capacity(64);
    for byte in sum {
        use std::fmt::Write as _;
        let _ = write!(text, "{byte:02x}");
    }
    text
}

/// The record file name of a plugin: 64 lowercase hex digits and `.json`.
fn is_record_name(name: &str) -> bool {
    let stem = name.strip_suffix(".json").unwrap_or_default();
    stem.len() == 64
        && stem
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// One directory of the inventory tree: its path from the package root (`""` for the
/// root) and the names it must hold, in the order the legacy `Set` keeps them.
struct TreeDir {
    relative: String,
    expected: Vec<String>,
}

/// `inventoryTree`: the directories the inventory paths name, in the order the legacy
/// `Map` keeps them (the root first, then each as first named), with the names each
/// holds; two paths that differ only by case, or a file where a directory is, are
/// refused.
fn inventory_tree(inventory: &[FileEntry]) -> Result<Vec<TreeDir>, Detail> {
    let mut tree: Vec<TreeDir> = vec![TreeDir {
        relative: String::new(),
        expected: Vec::new(),
    }];
    let mut index_of: HashMap<String, usize> = HashMap::new();
    index_of.insert(String::new(), 0);
    let mut files: HashSet<String> = HashSet::new();
    let mut entries: HashMap<String, String> = HashMap::new();
    for file in inventory {
        let parts: Vec<&str> = file.path.split('/').collect();
        let mut parent = String::new();
        for (index, segment) in parts.iter().enumerate() {
            let segment = *segment;
            let relative = if parent.is_empty() {
                segment.to_string()
            } else {
                format!("{parent}/{segment}")
            };
            let canonical = relative.to_lowercase();
            if let Some(previous) = entries.get(&canonical) {
                if *previous != relative {
                    return Err(refused("Path collision"));
                }
            }
            if index < parts.len() - 1 && files.contains(&canonical) {
                return Err(refused("Path collision"));
            }
            entries.insert(canonical.clone(), relative.clone());
            let at = *index_of
                .get(&parent)
                .ok_or_else(|| refused("Path collision"))?;
            if !tree[at].expected.iter().any(|known| known == segment) {
                tree[at].expected.push(segment.to_string());
            }
            if index < parts.len() - 1 {
                if !index_of.contains_key(&relative) {
                    index_of.insert(relative.clone(), tree.len());
                    tree.push(TreeDir {
                        relative: relative.clone(),
                        expected: Vec::new(),
                    });
                }
            } else if files.contains(&canonical) || index_of.contains_key(&relative) {
                return Err(refused("Path collision"));
            } else {
                files.insert(canonical);
            }
            parent = relative;
        }
    }
    if entries.len() >= MAX_SCAN {
        return Err(refused("Inventory tree is full"));
    }
    Ok(tree)
}

pub fn verify_owned(p: &VerifyParams, _sink: &mut Sink) -> Result<Value, Detail> {
    let deadline = deadline_of(p.remaining_ms, p.received);
    let over = || deadline.is_some_and(|over| Instant::now() >= over);
    let tree = inventory_tree(&p.inventory)?;
    let mut scanned = 0usize;
    for dir in &tree {
        if over() {
            return Ok(json!({ "timeout": true }));
        }
        let path = if dir.relative.is_empty() {
            p.directory.clone()
        } else {
            npath::join(&[&p.directory, &dir.relative])
        };
        let limit = MAX_SCAN.saturating_sub(scanned);
        match scan(&path, limit, None) {
            Ok((names, truncated)) => {
                scanned += names.len();
                if truncated
                    || (!p.allow_missing && names.len() != dir.expected.len())
                    || names.iter().any(|name| !dir.expected.contains(name))
                {
                    return Err(refused("Unexpected package entries"));
                }
            }
            Err(Stopped::Error(detail)) if p.allow_missing && missing(&detail) => {}
            Err(Stopped::Error(detail)) => return Err(detail),
            Err(_) => return Ok(json!({ "timeout": true })),
        }
    }
    for file in &p.inventory {
        if over() {
            return Ok(json!({ "timeout": true }));
        }
        let path = npath::join(&[&p.directory, &file.path]);
        let mut charged = 0;
        match read_regular(&path, MAX_FILE_BYTES, None, &mut charged) {
            Ok(data) => {
                if data.len() as u64 != file.bytes || digest(&data) != file.sha256 {
                    return Err(refused("Package content changed"));
                }
            }
            Err(Stopped::Error(detail)) if p.allow_missing && missing(&detail) => {}
            Err(Stopped::Error(detail)) => return Err(detail),
            Err(_) => return Ok(json!({ "timeout": true })),
        }
    }
    match safe_directory(&p.directory, false) {
        Ok(()) => {}
        Err(Stopped::Error(detail)) => return Err(detail),
        Err(_) => return Ok(json!({ "timeout": true })),
    }
    Ok(json!({ "ok": true }))
}

pub fn list_records(p: &ListParams, sink: &mut Sink) -> Result<Value, Detail> {
    let deadline = deadline_of(Some(p.remaining_ms), p.received);
    let mut budget = Budget {
        remaining_bytes: p.max_bytes,
        over: deadline,
    };
    let (names, scan_truncated) = match scan(&p.root, p.limit, deadline) {
        Ok(found) => found,
        Err(Stopped::Error(detail)) => return Err(detail),
        // The legacy code had read nothing yet: the list is empty and truncated.
        Err(_) => return Ok(json!({ "truncated": true, "stopped": "deadline" })),
    };
    let mut stopped = Value::Null;
    for name in names.iter().filter(|name| is_record_name(name)) {
        if budget.deadline().is_err() {
            stopped = json!("deadline");
            break;
        }
        let path = npath::join(&[&p.root, name]);
        let mut charged = 0;
        match read_regular(&path, MAX_STORE_BYTES, Some(&mut budget), &mut charged) {
            Ok(bytes) => {
                sink.part(json!({ "name": name, "text": utf8_text(&bytes), "charged": charged }))?
            }
            Err(Stopped::Budget) => {
                stopped = json!("budget");
                break;
            }
            Err(Stopped::Deadline) => {
                stopped = json!("deadline");
                break;
            }
            Err(Stopped::Error(detail)) => sink.part(
                json!({ "name": name, "error": detail_value(&detail), "charged": charged }),
            )?,
        }
    }
    Ok(json!({ "truncated": scan_truncated, "stopped": stopped }))
}

/// The detail as the application gets it in an `error` frame.
fn detail_value(detail: &Detail) -> Value {
    match detail {
        Detail::Io {
            code,
            syscall,
            path,
            dest,
        } => match dest {
            Some(dest) => {
                json!({ "kind": "io", "code": code, "syscall": syscall, "path": path, "dest": dest })
            }
            None => json!({ "kind": "io", "code": code, "syscall": syscall, "path": path }),
        },
        Detail::Message { message } => json!({ "kind": "message", "message": message }),
        other => serde_json::to_value(other).unwrap_or(Value::Null),
    }
}
