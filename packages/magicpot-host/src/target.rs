//! Target schemes and target history: the disk work of `targetScheme/fs.ts` and
//! `targetHistory`, step for step.

use serde_json::{json, Value};

use crate::fsx::{self, Dirent};
use crate::npath::{join, safe_name};
use crate::params::{self, Params};
use crate::server::{Detail, Sink};

const TARGET_SUFFIX: &str = ".target.json";
const LEGACY_SUFFIXES: [&str; 2] = [".automation.json", ".check.json"];
const SUPPORTED_SUFFIXES: [&str; 3] = [TARGET_SUFFIX, ".automation.json", ".check.json"];
const HISTORY_SUFFIX: &str = ".target-history.json";

/// A directory of legacy schemes to take files from, and whether the copy takes
/// the source away.
#[derive(Debug)]
pub struct LegacyDir {
    path: String,
    remove_source: bool,
}

/// `getTargetSchemeDir`: the working directory, made when missing, and the legacy
/// directories merged and renamed into it, every time it is asked for. The merge
/// copies each file by its stage name first, so that it lands whole or not at all.
#[derive(Debug)]
pub struct SchemeDir {
    dir: String,
    legacy: Vec<LegacyDir>,
    stage: String,
}

impl SchemeDir {
    fn parse(params: &Params) -> Result<SchemeDir, String> {
        let mut legacy = Vec::new();
        for (index, item) in params::object_list(params, "legacyDirs")?
            .iter()
            .enumerate()
        {
            let prefix = format!("legacyDirs[{index}]: ");
            legacy.push(LegacyDir {
                path: params::path(item, "path").map_err(|error| format!("{prefix}{error}"))?,
                remove_source: params::boolean(item, "removeSource")
                    .map_err(|error| format!("{prefix}{error}"))?,
            });
        }
        Ok(SchemeDir {
            dir: params::path(params, "dir")?,
            legacy,
            stage: params::file_name_part(params, "stage")?,
        })
    }

    fn prepare(&self) -> Result<(), Detail> {
        if !fsx::exists(&self.dir) {
            fsx::mkdir_recursive(&self.dir)?;
        }
        self.merge_legacy()?;
        migrate_file_names(&self.dir)
    }

    /// Every legacy scheme whose name is not taken in `dir` is copied in, and
    /// removed from the legacy directory when the entry says so.
    fn merge_legacy(&self) -> Result<(), Detail> {
        for entry in &self.legacy {
            if !fsx::exists(&entry.path) {
                continue;
            }
            for dirent in fsx::read_dir(&entry.path)? {
                if !dirent.is_file()
                    || !SUPPORTED_SUFFIXES
                        .iter()
                        .any(|suffix| dirent.name.ends_with(suffix))
                {
                    continue;
                }
                let source = join(&[&entry.path, &dirent.name]);
                let taken = target_paths_for(&self.dir, &dirent.name)
                    .iter()
                    .any(|path| fsx::exists(path));
                if taken {
                    if entry.remove_source {
                        fsx::unlink(&source)?;
                    }
                    continue;
                }
                fsx::copy_file_staged(&source, &join(&[&self.dir, &dirent.name]), &self.stage)?;
                if entry.remove_source {
                    fsx::unlink(&source)?;
                }
            }
        }
        Ok(())
    }
}

/// The three spellings a scheme can be stored under.
fn target_paths_for(dir: &str, name: &str) -> Vec<String> {
    match SUPPORTED_SUFFIXES
        .iter()
        .find(|suffix| name.ends_with(*suffix))
    {
        Some(suffix) => {
            let stem = &name[..name.len() - suffix.len()];
            [TARGET_SUFFIX, ".automation.json", ".check.json"]
                .iter()
                .map(|candidate| join(&[dir, &format!("{stem}{candidate}")]))
                .collect()
        }
        None => Vec::new(),
    }
}

/// `migrateTargetSchemeFileNames`: a legacy-named file is renamed to the current
/// spelling unless the current one is already there, in which case it is removed.
fn migrate_file_names(dir: &str) -> Result<(), Detail> {
    for dirent in fsx::read_dir(dir)? {
        let suffix = match LEGACY_SUFFIXES
            .iter()
            .find(|suffix| dirent.name.ends_with(*suffix))
        {
            Some(suffix) if dirent.is_file() => *suffix,
            _ => continue,
        };
        let legacy_path = join(&[dir, &dirent.name]);
        let next_path = join(&[
            dir,
            &crate::js::replace_first(&dirent.name, suffix, TARGET_SUFFIX),
        ]);
        if fsx::exists(&next_path) {
            fsx::unlink(&legacy_path)?;
        } else {
            fsx::rename(&legacy_path, &next_path)?;
        }
    }
    Ok(())
}

fn ensure_dir(dir: &str) -> Result<(), Detail> {
    if !fsx::exists(dir) {
        fsx::mkdir_recursive(dir)?;
    }
    Ok(())
}

fn file_part(dirent: &Dirent, dir: &str) -> Value {
    let path = join(&[dir, &dirent.name]);
    match fsx::read_file(&path) {
        Ok(text) => json!({ "name": dirent.name, "text": text }),
        Err(error) => json!({ "name": dirent.name, "error": Detail::from(error) }),
    }
}

#[derive(Debug)]
pub struct ListParams {
    scheme_dir: SchemeDir,
}

impl ListParams {
    pub fn parse(params: &Params) -> Result<ListParams, String> {
        Ok(ListParams {
            scheme_dir: SchemeDir::parse(params)?,
        })
    }
}

/// Every scheme file, each as one part; a file that cannot be read is a part with
/// its error instead of its text.
pub fn list(p: &ListParams, sink: &mut Sink) -> Result<Value, Detail> {
    p.scheme_dir.prepare()?;
    for dirent in fsx::read_dir(&p.scheme_dir.dir)? {
        if dirent.is_file()
            && SUPPORTED_SUFFIXES
                .iter()
                .any(|suffix| dirent.name.ends_with(suffix))
        {
            sink.part(file_part(&dirent, &p.scheme_dir.dir))?;
        }
    }
    Ok(json!({}))
}

#[derive(Debug)]
pub struct SaveParams {
    scheme_dir: SchemeDir,
    id: String,
    text: String,
}

impl SaveParams {
    pub fn parse(params: &Params) -> Result<SaveParams, String> {
        Ok(SaveParams {
            scheme_dir: SchemeDir::parse(params)?,
            id: params::name(params, "id")?,
            text: params::text(params, "text")?,
        })
    }
}

/// Written as `{id}.target.json`; a file left under the old automation spelling
/// is removed, the check spelling is left alone.
pub fn save(p: &SaveParams, _sink: &mut Sink) -> Result<Value, Detail> {
    p.scheme_dir.prepare()?;
    let safe = safe_name(&p.id);
    fsx::write_file(
        &join(&[&p.scheme_dir.dir, &format!("{safe}{TARGET_SUFFIX}")]),
        &p.text,
    )?;
    let legacy = join(&[&p.scheme_dir.dir, &format!("{safe}.automation.json")]);
    if fsx::exists(&legacy) {
        fsx::unlink(&legacy)?;
    }
    Ok(json!({}))
}

#[derive(Debug)]
pub struct DeleteParams {
    scheme_dir: SchemeDir,
    id: String,
}

impl DeleteParams {
    pub fn parse(params: &Params) -> Result<DeleteParams, String> {
        Ok(DeleteParams {
            scheme_dir: SchemeDir::parse(params)?,
            id: params::name(params, "id")?,
        })
    }
}

/// Every spelling of the scheme is removed when present.
pub fn delete(p: &DeleteParams, _sink: &mut Sink) -> Result<Value, Detail> {
    p.scheme_dir.prepare()?;
    let safe = safe_name(&p.id);
    for suffix in SUPPORTED_SUFFIXES {
        let path = join(&[&p.scheme_dir.dir, &format!("{safe}{suffix}")]);
        if fsx::exists(&path) {
            fsx::unlink(&path)?;
        }
    }
    Ok(json!({}))
}

pub struct HistoryDir {
    dir: String,
}

impl HistoryDir {
    fn parse(params: &Params) -> Result<HistoryDir, String> {
        Ok(HistoryDir {
            dir: params::path(params, "dir")?,
        })
    }
}

pub struct HistoryListParams {
    history_dir: HistoryDir,
}

impl HistoryListParams {
    pub fn parse(params: &Params) -> Result<HistoryListParams, String> {
        Ok(HistoryListParams {
            history_dir: HistoryDir::parse(params)?,
        })
    }
}

pub struct HistorySaveParams {
    history_dir: HistoryDir,
    id: String,
    text: String,
}

impl HistorySaveParams {
    pub fn parse(params: &Params) -> Result<HistorySaveParams, String> {
        Ok(HistorySaveParams {
            history_dir: HistoryDir::parse(params)?,
            id: params::name(params, "id")?,
            text: params::text(params, "text")?,
        })
    }
}

pub struct HistoryDeleteParams {
    history_dir: HistoryDir,
    id: String,
}

impl HistoryDeleteParams {
    pub fn parse(params: &Params) -> Result<HistoryDeleteParams, String> {
        Ok(HistoryDeleteParams {
            history_dir: HistoryDir::parse(params)?,
            id: params::name(params, "id")?,
        })
    }
}

pub fn history_list(p: &HistoryListParams, sink: &mut Sink) -> Result<Value, Detail> {
    ensure_dir(&p.history_dir.dir)?;
    for dirent in fsx::read_dir(&p.history_dir.dir)? {
        if dirent.is_file() && dirent.name.ends_with(HISTORY_SUFFIX) {
            sink.part(file_part(&dirent, &p.history_dir.dir))?;
        }
    }
    Ok(json!({}))
}

pub fn history_save(p: &HistorySaveParams, _sink: &mut Sink) -> Result<Value, Detail> {
    ensure_dir(&p.history_dir.dir)?;
    let safe = safe_name(&p.id);
    fsx::write_file(
        &join(&[&p.history_dir.dir, &format!("{safe}{HISTORY_SUFFIX}")]),
        &p.text,
    )?;
    Ok(json!({}))
}

pub fn history_delete(p: &HistoryDeleteParams, _sink: &mut Sink) -> Result<Value, Detail> {
    ensure_dir(&p.history_dir.dir)?;
    let safe = safe_name(&p.id);
    let path = join(&[&p.history_dir.dir, &format!("{safe}{HISTORY_SUFFIX}")]);
    if fsx::exists(&path) {
        fsx::unlink(&path)?;
    }
    Ok(json!({}))
}
