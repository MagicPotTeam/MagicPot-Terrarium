//! Every method through the real program, on real folders, as the legacy code
//! would leave them.

mod common;

use std::time::Duration;

use common::{error_parts, Host, TempDir};
use serde_json::{json, Value};

const WAIT: Duration = Duration::from_secs(20);
/// A `stage` as the application makes one: the shape of a `suffix`.
const STAGE: &str = ".magicpot-1-1700000000000-1";

/// One request; its parts, and its done value.
fn run(host: &mut Host, id: u64, method: &str, params: Value) -> (Vec<Value>, Value) {
    host.request(id, method, params);
    let (parts, kind, value) = host.take_parts(WAIT, id);
    assert_eq!(kind, "done", "value: {value}");
    (parts, value)
}

/// One request that must fail; the error.
fn fail(host: &mut Host, id: u64, method: &str, params: Value) -> Value {
    host.request(id, method, params);
    let (parts, kind, value) = host.take_parts(WAIT, id);
    assert!(parts.is_empty(), "parts before an error: {parts:?}");
    assert_eq!(kind, "error");
    value
}

fn storage(dir: &TempDir) -> Value {
    json!({ "builtinDir": dir.sub("builtin"), "writableDir": dir.sub("writable") })
}

fn names(path: &str) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(path)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

// ---------- target scheme ----------

#[test]
fn target_scheme_list_reads_plain_files_with_a_supported_suffix() {
    let dir = TempDir::new("ts-list");
    dir.file("a.target.json", "{\"id\":\"a\"}");
    dir.file("B.automation.json", "{\"id\":\"B\"}");
    dir.file("c.check.json", "{\"id\":\"c\"}");
    dir.file("d.txt", "no");
    dir.file("e.target.json.bak", "no");
    dir.sub("f.target.json");
    let mut host = Host::start();
    host.expect_hello();
    let (parts, value) = run(
        &mut host,
        1,
        "targetScheme.list",
        json!({ "dir": dir.path, "legacyDirs": [], "stage": STAGE }),
    );
    assert_eq!(value, json!({}));
    let mut listed: Vec<(String, String)> = parts
        .iter()
        .map(|part| {
            (
                part["name"].as_str().unwrap().to_string(),
                part["text"].as_str().unwrap().to_string(),
            )
        })
        .collect();
    listed.sort();
    // The directory preparation renamed the legacy spellings before the listing.
    assert_eq!(
        listed,
        vec![
            ("B.target.json", "{\"id\":\"B\"}"),
            ("a.target.json", "{\"id\":\"a\"}"),
            ("c.target.json", "{\"id\":\"c\"}")
        ]
        .into_iter()
        .map(|(name, text)| (name.to_string(), text.to_string()))
        .collect::<Vec<(String, String)>>()
    );
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn target_scheme_list_makes_a_missing_directory_and_migrates_old_names() {
    let dir = TempDir::new("ts-prepare");
    let scheme = format!("{}\\scheme", dir.path);
    std::fs::create_dir(&scheme).unwrap();
    std::fs::write(format!("{scheme}\\old.automation.json"), "{}").unwrap();
    std::fs::write(format!("{scheme}\\both.automation.json"), "{}").unwrap();
    std::fs::write(format!("{scheme}\\both.target.json"), "{}").unwrap();
    let mut host = Host::start();
    host.expect_hello();
    let (parts, value) = run(
        &mut host,
        1,
        "targetScheme.list",
        json!({ "dir": scheme, "legacyDirs": [], "stage": STAGE }),
    );
    assert_eq!((parts.len(), value), (2, json!({})));
    assert_eq!(names(&scheme), vec!["both.target.json", "old.target.json"]);
    // A missing directory is made by the first call.
    let missing = format!("{}\\missing", dir.path);
    run(
        &mut host,
        2,
        "targetScheme.list",
        json!({ "dir": missing, "legacyDirs": [], "stage": STAGE }),
    );
    assert!(std::path::Path::new(&missing).is_dir());
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn target_scheme_list_reports_a_file_it_cannot_read() {
    let dir = TempDir::new("ts-unreadable");
    let locked = dir.file("locked.target.json", "text");
    let mut host = Host::start();
    host.expect_hello();
    // The part carries the error. The file is locked, not only opened without sharing: on the
    // Windows runner of CI a reader got in beside a hold of that kind.
    let hold = std::fs::File::open(&locked).unwrap();
    hold.lock().unwrap();
    let (parts, value) = run(
        &mut host,
        1,
        "targetScheme.list",
        json!({ "dir": dir.path, "legacyDirs": [], "stage": STAGE }),
    );
    drop(hold);
    assert_eq!(value, json!({}));
    assert_eq!(parts.len(), 1);
    assert_eq!(parts[0]["name"], "locked.target.json");
    assert_eq!(parts[0]["error"]["kind"], "io");
    assert_eq!(parts[0]["error"]["code"], "EBUSY");
    // A failed read names no path in Node; the host sends an empty one for it.
    assert_eq!(parts[0]["error"]["syscall"], "read");
    assert_eq!(parts[0]["error"]["path"], "");
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn target_scheme_legacy_directories_are_merged_or_moved_on_every_call() {
    let dir = TempDir::new("ts-legacy");
    let scheme = dir.sub("scheme");
    dir.file("scheme/taken.target.json", "{}");
    dir.file("legacy/a.target.json", "{\"id\":\"a\"}");
    dir.file("legacy/taken.automation.json", "{}");
    dir.file("legacy/other.txt", "o");
    dir.sub("legacy/sub");
    let legacy = format!("{}\\legacy", dir.path);
    let mut host = Host::start();
    host.expect_hello();
    let (_, value) = run(
        &mut host,
        1,
        "targetScheme.list",
        json!({ "dir": scheme, "legacyDirs": [{ "path": legacy, "removeSource": false }], "stage": STAGE }),
    );
    assert_eq!(value, json!({}));
    // Copied in; a taken name leaves the source alone when the source is kept.
    assert_eq!(names(&scheme), vec!["a.target.json", "taken.target.json"]);
    assert_eq!(names(&legacy).len(), 4);
    run(
        &mut host,
        2,
        "targetScheme.list",
        json!({ "dir": scheme, "legacyDirs": [{ "path": legacy, "removeSource": true }], "stage": STAGE }),
    );
    // Now the taken one is removed from the legacy folder; the copied one is too.
    assert_eq!(names(&legacy), vec!["other.txt", "sub"]);
    assert_eq!(names(&scheme), vec!["a.target.json", "taken.target.json"]);
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn target_scheme_save_writes_the_file_and_removes_the_old_automation_spelling() {
    let dir = TempDir::new("ts-save");
    let scheme = dir.sub("scheme");
    dir.file("scheme/a_b.automation.json", "old");
    dir.file("scheme/a_b.check.json", "older");
    let mut host = Host::start();
    host.expect_hello();
    let (_, value) = run(
        &mut host,
        1,
        "targetScheme.save",
        json!({ "dir": scheme, "legacyDirs": [], "stage": STAGE, "id": "a:b", "text": "{\n  \"id\": \"a:b\"\n}" }),
    );
    assert_eq!(value, json!({}));
    assert_eq!(
        dir.read("scheme/a_b.target.json"),
        "{\n  \"id\": \"a:b\"\n}"
    );
    assert!(!dir.exists("scheme/a_b.automation.json"));
    assert!(
        !dir.exists("scheme/a_b.check.json"),
        "the check spelling was renamed by the directory preparation"
    );
    assert_eq!(
        dir.read("scheme/a_b.target.json"),
        "{
  \"id\": \"a:b\"
}"
    );
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn target_scheme_delete_removes_every_spelling() {
    let dir = TempDir::new("ts-delete");
    let scheme = dir.sub("scheme");
    dir.file("scheme/x.target.json", "{}");
    dir.file("scheme/x.automation.json", "{}");
    dir.file("scheme/x.check.json", "{}");
    dir.file("scheme/y.target.json", "{}");
    let mut host = Host::start();
    host.expect_hello();
    let (_, value) = run(
        &mut host,
        1,
        "targetScheme.delete",
        json!({ "dir": scheme, "legacyDirs": [], "stage": STAGE, "id": "x" }),
    );
    assert_eq!(value, json!({}));
    assert_eq!(names(&scheme), vec!["y.target.json"]);
    // Deleting what is not there is fine.
    let (_, value) = run(
        &mut host,
        2,
        "targetScheme.delete",
        json!({ "dir": scheme, "legacyDirs": [], "stage": STAGE, "id": "x" }),
    );
    assert_eq!(value, json!({}));
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

// ---------- target history ----------

#[test]
fn target_history_list_save_delete() {
    let dir = TempDir::new("th");
    let history = dir.sub("history");
    dir.file("history/a.target-history.json", "{\"id\":\"a\"}");
    dir.file("history/b.json", "no");
    dir.sub("history/c.target-history.json");
    let mut host = Host::start();
    host.expect_hello();
    let (parts, value) = run(
        &mut host,
        1,
        "targetHistory.list",
        json!({ "dir": history }),
    );
    assert_eq!((parts.len(), value), (1, json!({})));
    assert_eq!(
        parts[0],
        json!({ "name": "a.target-history.json", "text": "{\"id\":\"a\"}" })
    );
    run(
        &mut host,
        2,
        "targetHistory.save",
        json!({ "dir": history, "id": "b/c", "text": "{}" }),
    );
    assert!(dir.exists("history/b_c.target-history.json"));
    let missing = format!("{}\\missing", dir.path);
    run(
        &mut host,
        3,
        "targetHistory.save",
        json!({ "dir": missing, "id": "b", "text": "{}" }),
    );
    assert_eq!(names(&missing), vec!["b.target-history.json"]);
    run(
        &mut host,
        4,
        "targetHistory.delete",
        json!({ "dir": history, "id": "a" }),
    );
    assert!(!dir.exists("history/a.target-history.json"));
    run(
        &mut host,
        5,
        "targetHistory.delete",
        json!({ "dir": history, "id": "a" }),
    );
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

// ---------- custom skills ----------

#[test]
fn custom_skill_list_reads_the_directory_and_its_subdirectories() {
    let dir = TempDir::new("cs-list");
    dir.file("skills/a.skill.json", "{\"id\":\"a\"}");
    dir.file("skills/b.txt", "no");
    dir.file("skills/cat/c.skill.json", "{\"id\":\"c\"}");
    dir.file("skills/cat/d.txt", "no");
    dir.file("skills/deep/e.skill.json", "no");
    dir.file("skills/deep/sub/f.skill.json", "deeper is not read");
    dir.file("skills/_categories.json", "[\"Cat\"]");
    let skills = format!("{}\\skills", dir.path);
    let mut host = Host::start();
    host.expect_hello();
    let (parts, value) = run(
        &mut host,
        1,
        "customSkill.list",
        json!({ "dir": skills, "legacyDirs": [], "stage": STAGE }),
    );
    assert_eq!(value, json!({ "categories": "[\"Cat\"]" }));
    let mut listed: Vec<(Value, String, String)> = parts
        .iter()
        .map(|part| {
            (
                part["sub"].clone(),
                part["name"].as_str().unwrap().to_string(),
                part["text"].as_str().unwrap().to_string(),
            )
        })
        .collect();
    listed.sort_by_key(|item| item.1.clone());
    assert_eq!(
        listed,
        vec![
            (
                Value::Null,
                "a.skill.json".to_string(),
                "{\"id\":\"a\"}".to_string()
            ),
            (
                json!("cat"),
                "c.skill.json".to_string(),
                "{\"id\":\"c\"}".to_string()
            ),
            (json!("deep"), "e.skill.json".to_string(), "no".to_string())
        ]
    );
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

/// A folder that holds no entry while a legacy folder exists is the legacy
/// implementation's to move: every method answers `unsupported`, and the disk is
/// as it was — the folder is not even made.
#[test]
fn custom_skill_answers_unsupported_while_a_legacy_folder_is_to_be_moved() {
    let dir = TempDir::new("cs-unsupported");
    let skills = format!("{}\\skills", dir.path);
    let legacy = dir.sub("legacy");
    dir.file("legacy/old.skill.json", "{}");
    let before = dir.tree();
    let mut host = Host::start();
    host.expect_hello();
    let requests: [(&str, Value); 4] = [
        (
            "customSkill.list",
            json!({ "dir": skills, "legacyDirs": [legacy] }),
        ),
        (
            "customSkill.save",
            json!({ "dir": skills, "legacyDirs": [legacy], "category": null, "skillName": "a", "id": "1", "text": "{}" }),
        ),
        (
            "customSkill.deleteFile",
            json!({ "dir": skills, "legacyDirs": [legacy], "category": null, "skillName": "a", "id": "1" }),
        ),
        (
            "customSkill.batchSave",
            json!({ "dir": skills, "legacyDirs": [legacy], "skills": [{ "category": null, "skillName": "a", "id": "1", "text": "{}" }], "categories": ["Cat"], "categoriesText": "[\"Cat\"]" }),
        ),
    ];
    for (index, (method, params)) in requests.into_iter().enumerate() {
        let error = fail(&mut host, index as u64 + 1, method, params);
        assert_eq!(error["kind"], "unsupported", "{method}: {error}");
        assert_eq!(error["message"], format!("Custom skill folder {skills} holds no entry and a legacy folder exists; the legacy implementation moves it"));
    }
    assert!(
        !std::path::Path::new(&skills).exists(),
        "the folder is not made"
    );
    assert_eq!(dir.tree(), before, "the disk is as it was");
    // A folder that is there but holds nothing is the same case.
    std::fs::create_dir(&skills).unwrap();
    let before = dir.tree();
    let error = fail(
        &mut host,
        5,
        "customSkill.list",
        json!({ "dir": skills, "legacyDirs": [legacy] }),
    );
    assert_eq!(error["kind"], "unsupported");
    assert_eq!(dir.tree(), before);
    // One entry of any kind is enough: the legacy folder is left alone and the method goes on.
    dir.file("skills/_categories.json", "[]");
    let (parts, value) = run(
        &mut host,
        6,
        "customSkill.list",
        json!({ "dir": skills, "legacyDirs": [legacy] }),
    );
    assert_eq!((parts.len(), value), (0, json!({ "categories": "[]" })));
    assert!(dir.exists("legacy/old.skill.json"));
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

/// With no legacy folder to move, the folder is simply made — also when a legacy
/// folder is named that is not there, or is this very folder spelled differently.
#[test]
fn custom_skill_makes_the_folder_when_no_legacy_folder_is_to_be_moved() {
    let dir = TempDir::new("cs-no-legacy");
    let skills = format!("{}\\skills", dir.path);
    let gone = format!("{}\\gone", dir.path);
    let itself = format!("{skills}\\");
    let itself_upper = skills.to_uppercase();
    let mut host = Host::start();
    host.expect_hello();
    let (_, value) = run(
        &mut host,
        1,
        "customSkill.list",
        json!({ "dir": skills, "legacyDirs": [gone, itself, itself_upper] }),
    );
    assert_eq!(value, json!({ "categories": null }));
    assert!(std::path::Path::new(&skills).is_dir());
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn custom_skill_save_puts_the_file_under_its_category() {
    let dir = TempDir::new("cs-save");
    let skills = format!("{}\\skills", dir.path);
    let mut host = Host::start();
    host.expect_hello();
    let (_, value) = run(
        &mut host,
        1,
        "customSkill.save",
        json!({ "dir": skills, "legacyDirs": [], "stage": STAGE, "category": " Cat* ", "skillName": " Name/1 ", "id": "id1", "text": "{}" }),
    );
    assert_eq!(value, json!({}));
    assert!(dir.exists("skills/Cat_/Name_1.skill.json"));
    run(
        &mut host,
        2,
        "customSkill.save",
        json!({ "dir": skills, "legacyDirs": [], "stage": STAGE, "category": null, "skillName": "  ", "id": "id2", "text": "{}" }),
    );
    assert!(
        dir.exists("skills/id2.skill.json"),
        "an empty name falls back to the id"
    );
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn custom_skill_delete_file_removes_it_when_there() {
    let dir = TempDir::new("cs-delete");
    let skills = format!("{}\\skills", dir.path);
    let mut host = Host::start();
    host.expect_hello();
    let (_, value) = run(
        &mut host,
        1,
        "customSkill.deleteFile",
        json!({ "dir": skills, "legacyDirs": [], "stage": STAGE, "category": "cat", "skillName": "gone", "id": "x" }),
    );
    assert_eq!(value, json!({}));
    assert!(
        std::path::Path::new(&skills).is_dir(),
        "the directory is made first"
    );
    run(
        &mut host,
        2,
        "customSkill.save",
        json!({ "dir": skills, "legacyDirs": [], "stage": STAGE, "category": "cat", "skillName": "gone", "id": "x", "text": "{}" }),
    );
    run(
        &mut host,
        3,
        "customSkill.deleteFile",
        json!({ "dir": skills, "legacyDirs": [], "stage": STAGE, "category": "cat", "skillName": "gone", "id": "x" }),
    );
    assert!(names(&format!("{skills}\\cat")).is_empty());
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn custom_skill_batch_save_runs_its_six_steps_in_order() {
    let dir = TempDir::new("cs-batch");
    let skills = format!("{}\\skills", dir.path);
    dir.file("skills/keep.skill.json", "old");
    dir.file("skills/stale.skill.json", "old");
    dir.file("skills/other.txt", "o");
    dir.file("skills/cat/old.skill.json", "old");
    dir.sub("skills/empty");
    dir.file("skills/full/keep.txt", "o");
    dir.file("skills/_categories.json", "[\"Old\"]");
    let mut host = Host::start();
    host.expect_hello();
    let (parts, value) = run(
        &mut host,
        1,
        "customSkill.batchSave",
        json!({
            "dir": skills,
            "legacyDirs": [], "stage": STAGE,
            "skills": [
                { "category": "Cat", "skillName": "one", "id": "1", "text": "{\"id\":\"1\"}" },
                { "category": null, "skillName": "keep", "id": "2", "text": "new" },
                { "category": "Two", "skillName": "x", "id": "3", "text": "{}" }
            ],
            "categories": ["Cat", "  ", "Two"],
            "categoriesText": "[\"Cat\",\"Two\"]"
        }),
    );
    assert_eq!((parts, value), (vec![], json!({})));
    // Written; the stale files are gone; category folders made; the unmanaged empty folder removed.
    assert_eq!(dir.read("skills/cat/one.skill.json"), "{\"id\":\"1\"}");
    assert_eq!(dir.read("skills/keep.skill.json"), "new");
    assert!(dir.exists("skills/Two/x.skill.json"));
    assert!(
        !dir.exists("skills/stale.skill.json"),
        "not in the list anymore"
    );
    assert!(!dir.exists("skills/cat/old.skill.json"));
    assert!(dir.exists("skills/other.txt"), "not a skill file");
    assert!(!dir.exists("skills/empty"), "empty and not a category");
    assert!(
        dir.exists("skills/full/keep.txt"),
        "a folder with a file is left alone"
    );
    assert_eq!(dir.read("skills/_categories.json"), "[\"Cat\",\"Two\"]");
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

/// The last step of `batchSave` asks for the folder once more, as the legacy code
/// does: empty again with a legacy folder present, the categories are left to the
/// legacy implementation and the done value says so.
#[test]
fn custom_skill_batch_save_leaves_the_categories_to_the_legacy_code_when_the_folder_is_empty_again()
{
    let dir = TempDir::new("cs-migrate");
    let skills = dir.sub("skills");
    let legacy = dir.sub("legacy");
    dir.file("legacy/old.skill.json", "{}");
    let mut host = Host::start();
    host.expect_hello();
    // The folder holds a file to begin with, so nothing is moved; the batch then
    // removes it and makes nothing.
    dir.file("skills/last.skill.json", "{}");
    let (parts, value) = run(
        &mut host,
        1,
        "customSkill.batchSave",
        json!({ "dir": skills, "legacyDirs": [legacy], "skills": [], "categories": [], "categoriesText": "[\"Cat\"]" }),
    );
    assert_eq!((parts, value.clone()), (vec![], json!({ "migrate": true })));
    assert!(!dir.exists("skills/last.skill.json"));
    assert!(
        !dir.exists("skills/_categories.json"),
        "the categories are not written"
    );
    assert_eq!(
        dir.read("legacy/old.skill.json"),
        "{}",
        "and the legacy folder is not moved"
    );
    // The next request finds the folder empty with the legacy folder there: that
    // is the legacy implementation's to move, like any such folder.
    let error = fail(
        &mut host,
        2,
        "customSkill.list",
        json!({ "dir": skills, "legacyDirs": [legacy] }),
    );
    assert_eq!(error["kind"], "unsupported");
    assert_eq!(
        names(&skills),
        vec![] as Vec<String>,
        "still nothing was moved"
    );
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn custom_skill_list_categories_null_missing_or_error() {
    let dir = TempDir::new("cs-cat");
    let skills = dir.sub("skills");
    let mut host = Host::start();
    host.expect_hello();
    let (_, value) = run(
        &mut host,
        1,
        "customSkill.list",
        json!({ "dir": skills, "legacyDirs": [], "stage": STAGE }),
    );
    assert_eq!(value, json!({ "categories": null }));
    dir.file("skills/_categories.json", "[]");
    let (_, value) = run(
        &mut host,
        2,
        "customSkill.list",
        json!({ "dir": skills, "legacyDirs": [], "stage": STAGE }),
    );
    assert_eq!(value, json!({ "categories": "[]" }));
    let categories = format!("{skills}\\_categories.json");
    // Locked, not only opened without sharing: see the unreadable target scheme above.
    let hold = std::fs::File::open(&categories).unwrap();
    hold.lock().unwrap();
    let (_, value) = run(
        &mut host,
        3,
        "customSkill.list",
        json!({ "dir": skills, "legacyDirs": [], "stage": STAGE }),
    );
    drop(hold);
    assert_eq!(value["categories"]["error"]["code"], "EBUSY");
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

// ---------- quick applications ----------

#[test]
fn qapp_list_prepares_the_storage_and_walks_the_writable_tree() {
    let dir = TempDir::new("qa-list");
    dir.sub("writable");
    dir.sub("builtin");
    // A shipped bundle, a legacy one whose manifest says local, and what is in the writable directory.
    dir.file("builtin/shipped.qacfg.json", "{}");
    dir.file("builtin/shipped.prompt.json", "{}");
    dir.file("builtin/shipped.manifest.json", "{\"source\":\"builtin\"}");
    dir.file("builtin/legacy.qacfg.json", "{}");
    dir.file("builtin/legacy.prompt.json", "{}");
    dir.file("builtin/legacy.manifest.json", "{\"source\":\"local\"}");
    dir.file("builtin/notes.txt", "no");
    dir.file("writable/local.qacfg.json", "{}");
    dir.file("writable/local.prompt.json", "{}");
    dir.file("writable/local.manifest.json", "{\"source\":\"local\"}");
    dir.file("writable/sub/deep.qacfg.json", "{}");
    dir.file("writable/sub/deep.prompt.json", "{}");
    dir.file("writable/sub/empty/keep.txt", "o");
    dir.file("writable/sub/only-cfg.qacfg.json", "{}");
    dir.sub("writable/empty");
    let mut host = Host::start();
    host.expect_hello();
    let (parts, value) = run(
        &mut host,
        1,
        "qapp.list",
        json!({ "storage": storage(&dir), "stage": STAGE }),
    );
    assert_eq!(value, json!({}));
    let kinds: Vec<String> = parts
        .iter()
        .map(|part| part["kind"].as_str().unwrap().to_string())
        .collect();
    assert!(
        kinds.contains(&"app".to_string())
            && kinds.contains(&"enter".to_string())
            && kinds.contains(&"leave".to_string())
    );
    let apps: Vec<&Value> = parts.iter().filter(|part| part["kind"] == "app").collect();
    let keys: Vec<&str> = apps
        .iter()
        .map(|app| app["key"].as_str().unwrap())
        .collect();
    let mut sorted_keys = keys.clone();
    sorted_keys.sort();
    assert_eq!(sorted_keys, vec!["legacy", "local", "shipped", "sub/deep"]);
    for app in &apps {
        assert_eq!(app["cfg"], "{}");
        assert_eq!(app["workflow"], "{}");
        match app["key"].as_str().unwrap() {
            "shipped" => assert_eq!(app["manifest"], "{\"source\":\"builtin\"}"),
            "sub/deep" => assert_eq!(app["manifest"], Value::Null),
            _ => assert_eq!(app["manifest"], "{\"source\":\"local\"}"),
        }
    }
    // A subdirectory is entered and left; an empty one too.
    let sub_enter = parts
        .iter()
        .position(|p| p["kind"] == "enter" && p["name"] == "sub")
        .unwrap();
    let deep_at = parts
        .iter()
        .position(|p| p["kind"] == "app" && p["key"] == "sub/deep")
        .unwrap();
    let sub_leave = parts[sub_enter..]
        .iter()
        .position(|p| p["kind"] == "leave")
        .unwrap()
        + sub_enter;
    assert!(
        sub_enter < deep_at && deep_at < sub_leave,
        "the app of the folder is listed between its enter and leave"
    );
    assert_eq!(parts[sub_enter]["key"], "sub");
    // The empty folder inside is entered and left too, before the leave of sub.
    let empty_enter = parts[sub_enter..sub_leave]
        .iter()
        .position(|p| p["kind"] == "enter" && p["name"] == "empty")
        .unwrap()
        + sub_enter;
    assert!(parts[empty_enter + 1]["kind"] == "leave");
    // The legacy bundle moved to the writable directory; the shipped one was copied.
    assert!(dir.exists("writable/legacy.qacfg.json") && !dir.exists("builtin/legacy.qacfg.json"));
    assert!(dir.exists("writable/shipped.qacfg.json") && dir.exists("builtin/shipped.qacfg.json"));
    // The index of materialized bundles sits next to the writable directory.
    assert_eq!(
        dir.read(".qapps-bundled-index.json"),
        "{\n  \"keys\": [\n    \"shipped\"\n  ]\n}"
    );
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

// ---------- stage ----------

/// Every method that may copy a shipped or legacy file asks for `stage`, checked
/// like `suffix`, before anything is done.
#[test]
fn stage_is_required_and_checked_before_anything_is_done() {
    let dir = TempDir::new("stage");
    let scheme = format!("{}\\scheme", dir.path);
    let mut host = Host::start();
    host.expect_hello();
    let bad: [(Option<Value>, &str); 6] = [
        (None, "`stage` is required"),
        (
            Some(json!("")),
            "`stage` must be a non-empty file name part",
        ),
        (
            Some(json!("a/b")),
            "`stage` must be a non-empty file name part",
        ),
        (
            Some(json!("a\\b")),
            "`stage` must be a non-empty file name part",
        ),
        (Some(json!(5)), "`stage` must be a string"),
        (Some(json!("a\u{0}b")), "`stage` must not contain NUL"),
    ];
    let mut id = 0;
    for (stage, message) in bad {
        let mut params = json!({ "dir": scheme, "legacyDirs": [] });
        if let Some(stage) = stage.as_ref() {
            params["stage"] = stage.clone();
        }
        id += 1;
        let error = fail(&mut host, id, "targetScheme.list", params);
        assert_eq!(
            error_parts(&error),
            (
                "bad-request".to_string(),
                String::new(),
                String::new(),
                String::new(),
                message.to_string()
            ),
            "stage {stage:?}"
        );
    }
    assert!(!std::path::Path::new(&scheme).exists(), "nothing was done");
    let without: [(&str, Value); 7] = [
        (
            "targetScheme.save",
            json!({ "dir": scheme, "legacyDirs": [], "id": "a", "text": "{}" }),
        ),
        (
            "targetScheme.delete",
            json!({ "dir": scheme, "legacyDirs": [], "id": "a" }),
        ),
        ("qapp.list", json!({ "storage": storage(&dir) })),
        ("qapp.get", json!({ "storage": storage(&dir), "key": "a" })),
        (
            "qapp.readManifest",
            json!({ "storage": storage(&dir), "key": "a" }),
        ),
        (
            "qapp.delete",
            json!({ "storage": storage(&dir), "key": "a" }),
        ),
        (
            "qapp.rename",
            json!({ "storage": storage(&dir), "key": "a", "newKey": "b", "caseOnly": false }),
        ),
    ];
    for (method, params) in without {
        id += 1;
        let error = fail(&mut host, id, method, params);
        assert_eq!(error_parts(&error).4, "`stage` is required", "{method}");
    }
    assert!(!std::path::Path::new(&scheme).exists());
    assert!(
        dir.tree().iter().all(|(_, contents)| contents.is_none()),
        "no file was made"
    );
    // The two that never copy a shipped file take `suffix` alone.
    id += 1;
    let error = fail(
        &mut host,
        id,
        "qapp.write",
        json!({ "storage": storage(&dir), "key": "a", "files": { "cfg": "{}", "workflow": "{}", "manifest": "{}" } }),
    );
    assert_eq!(error_parts(&error).4, "`suffix` is required");
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

/// The merge copies each file by a staged name. A copy that cannot be made is the
/// copy's failure, with the final name as `dest`, and nothing else is done; a
/// staged file of someone else's is never touched.
#[test]
fn target_scheme_merge_copies_by_a_staged_name_and_leaves_other_tmp_files_alone() {
    let dir = TempDir::new("ts-stage");
    let scheme = dir.sub("scheme");
    let legacy = format!("{}\\legacy", dir.path);
    dir.file("legacy/a.target.json", "A");
    dir.file("legacy/b.target.json", "B");
    dir.file(
        "scheme/other.target.json.magicpot-9-9-9.tmp",
        "someone else's",
    );
    dir.file("legacy/b.target.json.magicpot-9-9-9.tmp", "someone else's");
    // A folder where this request's staged copy of the first file would go.
    let obstacle = format!("{scheme}\\a.target.json{STAGE}.tmp");
    std::fs::create_dir(&obstacle).unwrap();
    let mut host = Host::start();
    host.expect_hello();
    let params = json!({ "dir": scheme, "legacyDirs": [{ "path": legacy, "removeSource": true }], "stage": STAGE });
    let error = fail(&mut host, 1, "targetScheme.list", params.clone());
    assert_eq!(
        error_parts(&error),
        (
            "io".to_string(),
            "EPERM".to_string(),
            "copyfile".to_string(),
            format!("{legacy}\\a.target.json"),
            String::new()
        )
    );
    assert_eq!(error["dest"], format!("{scheme}\\a.target.json"));
    // Stopped there: the second file was not copied, nothing was removed from the
    // legacy folder, and the folder in the way is not removed either.
    assert_eq!(
        names(&scheme),
        vec![
            format!("a.target.json{STAGE}.tmp"),
            "other.target.json.magicpot-9-9-9.tmp".to_string()
        ]
    );
    assert_eq!(
        names(&legacy),
        vec![
            "a.target.json",
            "b.target.json",
            "b.target.json.magicpot-9-9-9.tmp"
        ]
    );
    assert_eq!(
        dir.read("scheme/other.target.json.magicpot-9-9-9.tmp"),
        "someone else's"
    );
    std::fs::remove_dir(&obstacle).unwrap();
    let (parts, value) = run(&mut host, 2, "targetScheme.list", params);
    assert_eq!((parts.len(), value), (2, json!({})));
    assert_eq!(
        names(&scheme),
        vec![
            "a.target.json",
            "b.target.json",
            "other.target.json.magicpot-9-9-9.tmp"
        ]
    );
    assert_eq!(names(&legacy), vec!["b.target.json.magicpot-9-9-9.tmp"]);
    assert_eq!(dir.read("scheme/a.target.json"), "A");
    assert_eq!(
        dir.read("scheme/other.target.json.magicpot-9-9-9.tmp"),
        "someone else's"
    );
    host.close_stdin();
    assert_eq!(host.end(), 0);
}
