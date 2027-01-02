//! Custom skills: the disk work of `customSkill/fs.ts`, step for step.

use std::collections::HashMap;

use serde_json::{json, Value};

use crate::fsx::{self, Dirent};
use crate::js;
use crate::npath::{self, join, safe_name};
use crate::params::{self, Params};
use crate::server::{Detail, Sink};

const SKILL_SUFFIX: &str = ".skill.json";
const CATEGORIES_FILE: &str = "_categories.json";

/// `getSkillDir` as far as this process goes: the working directory, made when
/// missing. Moving a whole legacy directory into an empty one is the legacy
/// implementation's job; while that is due, every method answers `unsupported`.
#[derive(Debug)]
pub struct SkillDir {
    dir: String,
    legacy: Vec<String>,
}

impl SkillDir {
    fn parse(params: &Params) -> Result<SkillDir, String> {
        let mut legacy = Vec::new();
        for item in params::string_list(params, "legacyDirs")? {
            legacy.push(params::validate_path(&item, "legacyDirs")?);
        }
        Ok(SkillDir {
            dir: params::path(params, "dir")?,
            legacy,
        })
    }

    /// `getSkillDir`, which every method starts with. A folder that holds no
    /// entry while a legacy folder exists is the legacy implementation's case:
    /// `unsupported`, and nothing was made or written.
    fn prepare(&self) -> Result<(), Detail> {
        if self.legacy_move_is_due()? {
            return Err(Detail::Unsupported { message: format!("Custom skill folder {} holds no entry and a legacy folder exists; the legacy implementation moves it", self.dir) });
        }
        if !fsx::exists(&self.dir) {
            fsx::mkdir_recursive(&self.dir)?;
        }
        Ok(())
    }

    /// What `migrateLegacySkillDirIfNeeded` goes by: the folder holds no entry (or
    /// is not there), and a legacy folder other than this one exists.
    fn legacy_move_is_due(&self) -> Result<bool, Detail> {
        let has_entries = fsx::exists(&self.dir) && !fsx::read_dir_names(&self.dir)?.is_empty();
        Ok(!has_entries && self.legacy_exists())
    }

    /// Whether a legacy folder other than this one exists, as
    /// `migrateLegacySkillDirIfNeeded` finds one to copy.
    fn legacy_exists(&self) -> bool {
        let key = |path: &str| npath::normalize(path).to_lowercase();
        self.legacy
            .iter()
            .any(|legacy| key(legacy) != key(&self.dir) && fsx::exists(legacy))
    }
}

/// `getSkillFilePath`: the trimmed, sanitized category as a folder when there is
/// one, and the trimmed skill name — or the id when the name is empty — as the
/// file stem.
fn skill_file_path(
    dir: &str,
    category: Option<&str>,
    skill_name: Option<&str>,
    id: &str,
) -> String {
    let sanitized_category = safe_name(category.map(js::trim).unwrap_or(""));
    let skill_name = skill_name
        .map(js::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or(id);
    let file_name = format!("{}{SKILL_SUFFIX}", safe_name(skill_name));
    if !sanitized_category.is_empty() {
        join(&[dir, &sanitized_category, &file_name])
    } else {
        join(&[dir, &file_name])
    }
}

fn file_part(sub: Option<&str>, dirent: &Dirent, dir: &str) -> Value {
    let path = join(&[dir, &dirent.name]);
    match fsx::read_file(&path) {
        Ok(text) => json!({ "sub": sub, "name": dirent.name, "text": text }),
        Err(error) => json!({ "sub": sub, "name": dirent.name, "error": Detail::from(error) }),
    }
}

fn is_skill_file(dirent: &Dirent) -> bool {
    dirent.is_file() && dirent.name.ends_with(SKILL_SUFFIX)
}

/// The skill files of a directory and of its subdirectories, as `listSkills`
/// reads them: each top-level entry in turn, a directory's files right after it.
fn skill_parts(dir: &str, mut emit: impl FnMut(Value) -> Result<(), Detail>) -> Result<(), Detail> {
    for dirent in fsx::read_dir(dir)? {
        if is_skill_file(&dirent) {
            emit(file_part(None, &dirent, dir))?;
        } else if dirent.is_dir() {
            let sub_dir = join(&[dir, &dirent.name]);
            for sub_dirent in fsx::read_dir(&sub_dir)? {
                if is_skill_file(&sub_dirent) {
                    emit(file_part(Some(&dirent.name), &sub_dirent, &sub_dir))?;
                }
            }
        }
    }
    Ok(())
}

fn skill_dir_param(params: &Params) -> Result<SkillDir, String> {
    SkillDir::parse(params)
}

#[derive(Debug)]
pub struct ListParams {
    dir: SkillDir,
}

impl ListParams {
    pub fn parse(params: &Params) -> Result<ListParams, String> {
        Ok(ListParams {
            dir: skill_dir_param(params)?,
        })
    }
}

/// Every skill file as one part, then the categories file's text (or `null`, or
/// its read error) as the done value.
pub fn list(p: &ListParams, sink: &mut Sink) -> Result<Value, Detail> {
    p.dir.prepare()?;
    skill_parts(&p.dir.dir, |part| sink.part(part))?;
    let categories = if fsx::exists(&join(&[&p.dir.dir, CATEGORIES_FILE])) {
        match fsx::read_file(&join(&[&p.dir.dir, CATEGORIES_FILE])) {
            Ok(text) => Value::String(text),
            Err(error) => json!({ "error": Detail::from(error) }),
        }
    } else {
        Value::Null
    };
    Ok(json!({ "categories": categories }))
}

#[derive(Debug)]
pub struct SaveParams {
    dir: SkillDir,
    category: Option<String>,
    skill_name: Option<String>,
    id: String,
    text: String,
}

impl SaveParams {
    pub fn parse(params: &Params) -> Result<SaveParams, String> {
        Ok(SaveParams {
            dir: skill_dir_param(params)?,
            category: params::opt_name(params, "category")?,
            skill_name: params::opt_name(params, "skillName")?,
            id: params::name(params, "id")?,
            text: params::text(params, "text")?,
        })
    }
}

fn skill_location(params: &Params) -> Result<(Option<String>, Option<String>, String), String> {
    Ok((
        params::opt_name(params, "category")?,
        params::opt_name(params, "skillName")?,
        params::name(params, "id")?,
    ))
}

/// Written under its folder, which is made when missing.
pub fn save(p: &SaveParams, _sink: &mut Sink) -> Result<Value, Detail> {
    p.dir.prepare()?;
    let file_path = skill_file_path(
        &p.dir.dir,
        p.category.as_deref(),
        p.skill_name.as_deref(),
        &p.id,
    );
    fsx::mkdir_recursive(&npath::dirname(&file_path))?;
    fsx::write_file(&file_path, &p.text)?;
    Ok(json!({}))
}

#[derive(Debug)]
pub struct DeleteParams {
    dir: SkillDir,
    category: Option<String>,
    skill_name: Option<String>,
    id: String,
}

impl DeleteParams {
    pub fn parse(params: &Params) -> Result<DeleteParams, String> {
        let (category, skill_name, id) = skill_location(params)?;
        Ok(DeleteParams {
            dir: skill_dir_param(params)?,
            category,
            skill_name,
            id,
        })
    }
}

/// `deleteSkill` once the skill is found: its file is removed when present.
pub fn delete_file(p: &DeleteParams, _sink: &mut Sink) -> Result<Value, Detail> {
    p.dir.prepare()?;
    let file_path = skill_file_path(
        &p.dir.dir,
        p.category.as_deref(),
        p.skill_name.as_deref(),
        &p.id,
    );
    if fsx::exists(&file_path) {
        fsx::unlink(&file_path)?;
    }
    Ok(json!({}))
}

#[derive(Debug)]
pub struct SkillFile {
    category: Option<String>,
    skill_name: Option<String>,
    id: String,
    text: String,
}

#[derive(Debug)]
pub struct BatchSaveParams {
    dir: SkillDir,
    skills: Vec<SkillFile>,
    categories: Vec<String>,
    categories_text: String,
}

impl BatchSaveParams {
    pub fn parse(params: &Params) -> Result<BatchSaveParams, String> {
        let mut skills = Vec::new();
        for (index, item) in params::object_list(params, "skills")?.iter().enumerate() {
            let key = format!("skills[{index}]");
            skills.push(SkillFile {
                category: params::opt_name(item, "category").map_err(|e| format!("{key}: {e}"))?,
                skill_name: params::opt_name(item, "skillName")
                    .map_err(|e| format!("{key}: {e}"))?,
                id: params::name(item, "id").map_err(|e| format!("{key}: {e}"))?,
                text: params::text(item, "text").map_err(|e| format!("{key}: {e}"))?,
            });
        }
        Ok(BatchSaveParams {
            dir: skill_dir_param(params)?,
            skills,
            categories: params::string_list(params, "categories")?,
            categories_text: params::text(params, "categoriesText")?,
        })
    }
}

/// A set that keeps its insertion order, as a JavaScript `Set` iterates.
struct OrderedSet {
    items: Vec<Option<String>>,
    index: HashMap<String, usize>,
}

impl OrderedSet {
    fn new() -> OrderedSet {
        OrderedSet {
            items: Vec::new(),
            index: HashMap::new(),
        }
    }

    fn insert(&mut self, value: String) {
        if !self.index.contains_key(&value) {
            self.index.insert(value.clone(), self.items.len());
            self.items.push(Some(value));
        }
    }

    fn remove(&mut self, value: &str) {
        if let Some(position) = self.index.remove(value) {
            self.items[position] = None;
        }
    }

    fn iter(&self) -> impl Iterator<Item = &str> {
        self.items.iter().filter_map(Option::as_deref)
    }
}

/// `batchSave`: gather, write, delete the leftovers, make the category folders,
/// remove the empty unmanaged ones, save the categories — in that order. The done
/// value is `{}`, or `{"migrate": true}` when the last step was left to the legacy
/// implementation.
pub fn batch_save(p: &BatchSaveParams, _sink: &mut Sink) -> Result<Value, Detail> {
    let dir = &p.dir.dir;
    p.dir.prepare()?;
    let mut existing = OrderedSet::new();
    for dirent in fsx::read_dir(dir)? {
        if is_skill_file(&dirent) {
            existing.insert(join(&[dir, &dirent.name]));
        } else if dirent.is_dir() {
            let sub_dir = join(&[dir, &dirent.name]);
            for sub_dirent in fsx::read_dir(&sub_dir)? {
                if is_skill_file(&sub_dirent) {
                    existing.insert(join(&[&sub_dir, &sub_dirent.name]));
                }
            }
        }
    }
    for skill in &p.skills {
        if skill.id.is_empty() {
            continue;
        }
        let file_path = skill_file_path(
            dir,
            skill.category.as_deref(),
            skill.skill_name.as_deref(),
            &skill.id,
        );
        fsx::mkdir_recursive(&npath::dirname(&file_path))?;
        fsx::write_file(&file_path, &skill.text)?;
        existing.remove(&file_path);
    }
    for old_file in existing.iter() {
        if fsx::exists(old_file) {
            fsx::unlink(old_file)?;
        }
    }
    for category in &p.categories {
        let category = js::trim(category);
        if !category.is_empty() {
            fsx::mkdir_recursive(&join(&[dir, &safe_name(category)]))?;
        }
    }
    for dirent in fsx::read_dir(dir)? {
        if !dirent.is_dir() {
            continue;
        }
        let d_path = join(&[dir, &dirent.name]);
        if !fsx::read_dir_names(&d_path)?.is_empty() {
            continue;
        }
        let is_managed = p
            .categories
            .iter()
            .any(|category| safe_name(js::trim(category)) == dirent.name);
        if !is_managed {
            fsx::rmdir(&d_path)?;
        }
    }
    // 6. Save categories registry, which asks for the skill folder once more. Empty
    //    again with a legacy folder present, the legacy implementation takes over
    //    from here and the categories are not written.
    if p.dir.legacy_move_is_due()? {
        return Ok(json!({ "migrate": true }));
    }
    fsx::write_file(&join(&[dir, CATEGORIES_FILE]), &p.categories_text)?;
    Ok(json!({}))
}
