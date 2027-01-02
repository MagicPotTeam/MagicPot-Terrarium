//! Quick applications: get, manifest, write, delete and rename through the real
//! program.

mod common;

use std::time::Duration;

use common::{error_parts, Host, TempDir};
use serde_json::{json, Value};

const WAIT: Duration = Duration::from_secs(20);
/// A `stage` as the application makes one: the shape of a `suffix`.
const STAGE: &str = ".magicpot-1-1700000000000-1";

fn run(host: &mut Host, id: u64, method: &str, params: Value) -> (Vec<Value>, Value) {
    host.request(id, method, params);
    let (parts, kind, value) = host.take_parts(WAIT, id);
    assert_eq!(kind, "done", "value: {value}");
    (parts, value)
}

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

fn bundle(dir: &TempDir, base: &str, cfg: &str, workflow: &str, manifest: Option<&str>) {
    dir.file(&format!("{base}.qacfg.json"), cfg);
    dir.file(&format!("{base}.prompt.json"), workflow);
    if let Some(manifest) = manifest {
        dir.file(&format!("{base}.manifest.json"), manifest);
    }
}

#[test]
fn qapp_get_reads_the_bundle_or_says_not_found() {
    let dir = TempDir::new("qa-get");
    bundle(
        &dir,
        "writable/app",
        "cfg",
        "wf",
        Some("{\"name\":\"App\"}"),
    );
    let mut host = Host::start();
    host.expect_hello();
    let value = fail(
        &mut host,
        1,
        "qapp.get",
        json!({ "storage": storage(&dir), "stage": STAGE, "key": "missing" }),
    );
    assert_eq!(
        error_parts(&value),
        (
            "message".to_string(),
            String::new(),
            String::new(),
            String::new(),
            "QApp missing not found".to_string()
        )
    );
    let (_, value) = run(
        &mut host,
        2,
        "qapp.get",
        json!({ "storage": storage(&dir), "stage": STAGE, "key": "app" }),
    );
    let writable = dir.sub("writable");
    assert_eq!(
        value,
        json!({ "workflowPath": format!("{writable}\\app.prompt.json"), "cfg": "cfg", "workflow": "wf", "manifest": "{\"name\":\"App\"}" })
    );
    // Without a manifest file the manifest is null.
    std::fs::remove_file(format!("{writable}\\app.manifest.json")).unwrap();
    let (_, value) = run(
        &mut host,
        3,
        "qapp.get",
        json!({ "storage": storage(&dir), "stage": STAGE, "key": "app" }),
    );
    assert_eq!(value["manifest"], Value::Null);
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn qapp_read_manifest_prepares_and_makes_the_folder() {
    let dir = TempDir::new("qa-manifest");
    let mut host = Host::start();
    host.expect_hello();
    let (_, value) = run(
        &mut host,
        1,
        "qapp.readManifest",
        json!({ "storage": storage(&dir), "stage": STAGE, "key": "a/b" }),
    );
    assert_eq!(value, json!({ "manifest": null }));
    assert!(std::path::Path::new(&format!("{}\\writable\\a", dir.path)).is_dir());
    bundle(&dir, "writable/a/b", "{}", "wf", Some("{\"name\":\"B\"}"));
    let (_, value) = run(
        &mut host,
        2,
        "qapp.readManifest",
        json!({ "storage": storage(&dir), "stage": STAGE, "key": "a/b" }),
    );
    assert_eq!(value, json!({ "manifest": "{\"name\":\"B\"}" }));
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn qapp_write_replaces_the_three_files_and_leaves_no_temporary_files() {
    let dir = TempDir::new("qa-write");
    let writable = dir.sub("writable");
    bundle(
        &dir,
        "writable/app",
        "old cfg",
        "old wf",
        Some("old manifest"),
    );
    let mut host = Host::start();
    host.expect_hello();
    let (_, value) = run(
        &mut host,
        1,
        "qapp.write",
        json!({ "storage": storage(&dir), "key": "app", "files": { "cfg": "new cfg", "workflow": "new wf", "manifest": "new manifest" }, "suffix": ".magicpot-1-1-1" }),
    );
    assert_eq!(value, json!({}));
    assert_eq!(
        names(&writable),
        vec!["app.manifest.json", "app.prompt.json", "app.qacfg.json"]
    );
    assert_eq!(dir.read("writable/app.qacfg.json"), "new cfg");
    assert_eq!(dir.read("writable/app.prompt.json"), "new wf");
    assert_eq!(dir.read("writable/app.manifest.json"), "new manifest");
    // A bundle without a manifest before: no backup is needed for it.
    std::fs::remove_file(format!("{writable}\\app.manifest.json")).unwrap();
    let (_, value) = run(
        &mut host,
        2,
        "qapp.write",
        json!({ "storage": storage(&dir), "key": "app", "files": { "cfg": "c2", "workflow": "w2", "manifest": "m2" }, "suffix": ".magicpot-1-1-2" }),
    );
    assert_eq!(value, json!({}));
    assert_eq!(dir.read("writable/app.manifest.json"), "m2");
    assert_eq!(names(&writable).len(), 3);
    // The manifest alone.
    let (_, value) = run(
        &mut host,
        3,
        "qapp.writeManifest",
        json!({ "storage": storage(&dir), "key": "app", "text": "m3", "suffix": ".magicpot-1-1-3" }),
    );
    assert_eq!(value, json!({}));
    assert_eq!(dir.read("writable/app.manifest.json"), "m3");
    assert_eq!(dir.read("writable/app.qacfg.json"), "c2");
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn qapp_write_rolls_back_when_a_staged_file_already_exists() {
    let dir = TempDir::new("qa-rollback");
    let writable = dir.sub("writable");
    bundle(
        &dir,
        "writable/app",
        "old cfg",
        "old wf",
        Some("old manifest"),
    );
    // A staged file left behind by an earlier transaction with the same suffix.
    dir.file("writable/app.qacfg.json.magicpot-1-1-1.tmp", "stale");
    let mut host = Host::start();
    host.expect_hello();
    let error = fail(
        &mut host,
        1,
        "qapp.write",
        json!({ "storage": storage(&dir), "key": "app", "files": { "cfg": "new cfg", "workflow": "new wf", "manifest": "new manifest" }, "suffix": ".magicpot-1-1-1" }),
    );
    assert_eq!(
        error_parts(&error),
        (
            "io".to_string(),
            "EEXIST".to_string(),
            "open".to_string(),
            format!("{writable}\\app.qacfg.json.magicpot-1-1-1.tmp"),
            String::new()
        )
    );
    assert_eq!(dir.read("writable/app.qacfg.json"), "old cfg");
    assert_eq!(dir.read("writable/app.prompt.json"), "old wf");
    assert_eq!(dir.read("writable/app.manifest.json"), "old manifest");
    // Everything staged or backed up is removed, including the stale file.
    assert_eq!(
        names(&writable),
        vec!["app.manifest.json", "app.prompt.json", "app.qacfg.json"]
    );
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn qapp_delete_removes_from_the_writable_directory_then_the_builtin_one() {
    let dir = TempDir::new("qa-delete");
    bundle(&dir, "writable/here", "{}", "wf", None);
    bundle(&dir, "builtin/there", "{}", "wf", None);
    dir.file("builtin/there.manifest.json", "{}");
    // The index says the shipped bundle was materialized already, so it is not copied again.
    dir.file(
        ".qapps-bundled-index.json",
        "{\n  \"keys\": [\n    \"there\"\n  ]\n}",
    );
    dir.file("writable/dir/app.qacfg.json", "{}");
    let mut host = Host::start();
    host.expect_hello();
    let (_, value) = run(
        &mut host,
        1,
        "qapp.delete",
        json!({ "storage": storage(&dir), "stage": STAGE, "key": "here" }),
    );
    assert_eq!(value, json!({}));
    assert_eq!(
        names(&dir.sub("writable"))
            .iter()
            .filter(|name| name.starts_with("here"))
            .count(),
        0
    );
    let (_, value) = run(
        &mut host,
        2,
        "qapp.delete",
        json!({ "storage": storage(&dir), "stage": STAGE, "key": "there" }),
    );
    assert_eq!(value, json!({}));
    assert_eq!(names(&dir.sub("builtin")).len(), 0);
    let error = fail(
        &mut host,
        3,
        "qapp.delete",
        json!({ "storage": storage(&dir), "stage": STAGE, "key": "nowhere" }),
    );
    assert_eq!(error_parts(&error).4, "QApp nowhere not found");
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn qapp_delete_of_a_shipped_bundle_that_was_just_materialized_leaves_the_shipped_copy() {
    let dir = TempDir::new("qa-delete-shipped");
    bundle(&dir, "builtin/there", "{}", "wf", None);
    let mut host = Host::start();
    host.expect_hello();
    let (_, value) = run(
        &mut host,
        1,
        "qapp.delete",
        json!({ "storage": storage(&dir), "stage": STAGE, "key": "there" }),
    );
    assert_eq!(value, json!({}));
    assert_eq!(names(&dir.sub("writable")).len(), 0);
    assert_eq!(names(&dir.sub("builtin")).len(), 2);
    assert_eq!(
        dir.read(".qapps-bundled-index.json"),
        "{\n  \"keys\": [\n    \"there\"\n  ]\n}"
    );
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn qapp_delete_removes_a_bundled_directory_whole() {
    let dir = TempDir::new("qa-delete-dir");
    dir.file("writable/bundle/inner.txt", "x");
    dir.file("writable/bundle/app.qacfg.json", "{}");
    let mut host = Host::start();
    host.expect_hello();
    let (_, value) = run(
        &mut host,
        1,
        "qapp.delete",
        json!({ "storage": storage(&dir), "stage": STAGE, "key": "bundle" }),
    );
    assert_eq!(value, json!({}));
    assert!(!dir.exists("writable/bundle"));
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn qapp_rename_bundle_directory_and_case_only() {
    let dir = TempDir::new("qa-rename");
    bundle(&dir, "writable/app", "{}", "wf", Some("{\"name\":\"App\"}"));
    dir.file("writable/folder/inner.txt", "x");
    dir.file("writable/taken.qacfg.json", "{}");
    dir.file("writable/taken.prompt.json", "{}");
    let mut host = Host::start();
    host.expect_hello();
    let (_, value) = run(
        &mut host,
        1,
        "qapp.rename",
        json!({ "storage": storage(&dir), "stage": STAGE, "key": "app", "newKey": "renamed", "caseOnly": false }),
    );
    assert_eq!(
        value,
        json!({ "directory": false, "manifest": "{\"name\":\"App\"}" })
    );
    assert!(dir.exists("writable/renamed.qacfg.json") && !dir.exists("writable/app.qacfg.json"));
    // A directory goes whole; no manifest is rewritten.
    let (_, value) = run(
        &mut host,
        2,
        "qapp.rename",
        json!({ "storage": storage(&dir), "stage": STAGE, "key": "folder", "newKey": "folder2", "caseOnly": false }),
    );
    assert_eq!(value, json!({ "directory": true, "manifest": null }));
    assert!(dir.exists("writable/folder2/inner.txt") && !dir.exists("writable/folder"));
    // The new name is taken by another bundle.
    let error = fail(
        &mut host,
        3,
        "qapp.rename",
        json!({ "storage": storage(&dir), "stage": STAGE, "key": "renamed", "newKey": "taken", "caseOnly": false }),
    );
    assert_eq!(error_parts(&error).4, "QApp taken already exists");
    // Only the case changes: the targets are the sources themselves.
    let (_, value) = run(
        &mut host,
        4,
        "qapp.rename",
        json!({ "storage": storage(&dir), "stage": STAGE, "key": "renamed", "newKey": "RENAMED", "caseOnly": true }),
    );
    assert_eq!(
        value,
        json!({ "directory": false, "manifest": "{\"name\":\"App\"}" })
    );
    assert!(dir.exists("writable/RENAMED.qacfg.json"));
    // Without the flag the same rename is refused.
    let error = fail(
        &mut host,
        5,
        "qapp.rename",
        json!({ "storage": storage(&dir), "stage": STAGE, "key": "RENAMED", "newKey": "renamed", "caseOnly": false }),
    );
    assert_eq!(error_parts(&error).4, "QApp renamed already exists");
    // Nothing there to rename.
    let error = fail(
        &mut host,
        6,
        "qapp.rename",
        json!({ "storage": storage(&dir), "stage": STAGE, "key": "ghost", "newKey": "ghost2", "caseOnly": false }),
    );
    assert_eq!(error_parts(&error).4, "QApp ghost is read-only");
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn qapp_keys_are_checked_before_anything_is_done() {
    let dir = TempDir::new("qa-keys");
    let mut host = Host::start();
    host.expect_hello();
    for (index, key) in [
        "", " ", " a", "a ", "/a", "a/", "a//b", "./a", "a/..", "a.", "a. ", "C:\\a", "a:b", "a?b",
        "a*b", "a\"b", "a<b", "a>b", "a|b", "a\u{1}b",
    ]
    .iter()
    .enumerate()
    {
        let id = index as u64 + 1;
        let error = fail(
            &mut host,
            id,
            "qapp.get",
            json!({ "storage": storage(&dir), "stage": STAGE, "key": key }),
        );
        assert_eq!(error_parts(&error).0, "bad-request", "key {key:?}");
    }
    // A space inside a segment is allowed, and a backslash is a separator like the legacy code treats it.
    let error = fail(
        &mut host,
        88,
        "qapp.get",
        json!({ "storage": storage(&dir), "stage": STAGE, "key": "a\\b" }),
    );
    assert_eq!(error_parts(&error).4, "QApp a\\b not found");
    let error = fail(
        &mut host,
        89,
        "qapp.get",
        json!({ "storage": storage(&dir), "stage": STAGE, "key": "a b" }),
    );
    assert_eq!(error_parts(&error).4, "QApp a b not found");
    let error = fail(
        &mut host,
        90,
        "qapp.get",
        json!({ "storage": storage(&dir), "stage": STAGE, "key": "~builtin" }),
    );
    assert_eq!(error_parts(&error).4, "QApp ~builtin not found");
    let error = fail(
        &mut host,
        91,
        "qapp.rename",
        json!({ "storage": storage(&dir), "stage": STAGE, "key": "a", "newKey": "../b", "caseOnly": false }),
    );
    assert_eq!(error_parts(&error).0, "bad-request");
    let error = fail(
        &mut host,
        92,
        "qapp.rename",
        json!({ "storage": storage(&dir), "stage": STAGE, "key": "a", "newKey": "~b", "caseOnly": false }),
    );
    assert_eq!(
        error_parts(&error).4,
        "Names starting with ~ are reserved for built-in apps"
    );
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

/// A shipped bundle is copied file by file, each by a staged name. Staged files of
/// someone else's are never touched and never count as a bundle; a copy that
/// cannot be made is the copy's failure, with the final name as `dest`, and
/// nothing else is done.
#[test]
fn qapp_list_copies_shipped_bundles_by_a_staged_name_and_leaves_other_tmp_files_alone() {
    let dir = TempDir::new("qa-stage");
    bundle(
        &dir,
        "builtin/shipped",
        "{}",
        "wf",
        Some("{\"source\":\"builtin\"}"),
    );
    let writable = dir.sub("writable");
    dir.file(
        "writable/shipped.prompt.json.magicpot-9-9-9.tmp",
        "someone else's",
    );
    dir.file(
        "writable/notes.qacfg.json.magicpot-9-9-9.tmp",
        "someone else's",
    );
    // A folder where this request's staged copy of the first file would go.
    let obstacle = format!("{writable}\\shipped.qacfg.json{STAGE}.tmp");
    std::fs::create_dir(&obstacle).unwrap();
    let mut host = Host::start();
    host.expect_hello();
    let params = json!({ "storage": storage(&dir), "stage": STAGE });
    let error = fail(&mut host, 1, "qapp.list", params.clone());
    assert_eq!(
        error_parts(&error),
        (
            "io".to_string(),
            "EPERM".to_string(),
            "copyfile".to_string(),
            format!("{}\\builtin\\shipped.qacfg.json", dir.path),
            String::new()
        )
    );
    assert_eq!(error["dest"], format!("{writable}\\shipped.qacfg.json"));
    // Stopped there: nothing of the bundle is in the writable directory and no
    // index was written; the folder in the way and the other staged files stay.
    assert_eq!(
        names(&writable),
        vec![
            "notes.qacfg.json.magicpot-9-9-9.tmp".to_string(),
            "shipped.prompt.json.magicpot-9-9-9.tmp".to_string(),
            format!("shipped.qacfg.json{STAGE}.tmp")
        ]
    );
    assert!(!dir.exists(".qapps-bundled-index.json"));
    std::fs::remove_dir(&obstacle).unwrap();
    let (parts, value) = run(&mut host, 2, "qapp.list", params);
    assert_eq!((parts.len(), value), (1, json!({})));
    assert_eq!(parts[0]["key"], "shipped");
    assert_eq!(
        names(&writable),
        vec![
            "notes.qacfg.json.magicpot-9-9-9.tmp",
            "shipped.manifest.json",
            "shipped.prompt.json",
            "shipped.prompt.json.magicpot-9-9-9.tmp",
            "shipped.qacfg.json"
        ]
    );
    assert_eq!(
        dir.read("writable/shipped.prompt.json.magicpot-9-9-9.tmp"),
        "someone else's"
    );
    assert_eq!(
        dir.read(".qapps-bundled-index.json"),
        "{\n  \"keys\": [\n    \"shipped\"\n  ]\n}"
    );
    // Later requests go on numbering their stages; the leftover of another one is still there.
    let (_, value) = run(
        &mut host,
        3,
        "qapp.get",
        json!({ "storage": storage(&dir), "stage": ".magicpot-1-1700000000000-2", "key": "shipped" }),
    );
    assert_eq!(value["cfg"], "{}");
    assert!(dir.exists("writable/shipped.prompt.json.magicpot-9-9-9.tmp"));
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

/// `stage` is checked like `suffix` on every method that may copy.
#[test]
fn qapp_stage_is_checked_before_anything_is_done() {
    let dir = TempDir::new("qa-stage-check");
    let mut host = Host::start();
    host.expect_hello();
    let mut id = 0;
    for (stage, message) in [
        (json!(""), "`stage` must be a non-empty file name part"),
        (json!("a/b"), "`stage` must be a non-empty file name part"),
        (json!(null), "`stage` must be a string"),
    ] {
        id += 1;
        let error = fail(
            &mut host,
            id,
            "qapp.list",
            json!({ "storage": storage(&dir), "stage": stage }),
        );
        assert_eq!(
            (error_parts(&error).0, error_parts(&error).4),
            ("bad-request".to_string(), message.to_string())
        );
    }
    // Nothing was made beyond the two folders the test named.
    assert!(names(&dir.sub("writable")).is_empty());
    assert!(!dir.exists(".qapps-bundled-index.json"));
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

/// "Preparation" moves a shipped bundle whose manifest does not say `builtin` to
/// the writable directory, as the legacy class does: the manifest's `source` is
/// read as the legacy functions read it, and only a file that is missing or does
/// not parse, or a `source` that comes out as `builtin`, leaves the bundle where
/// it is, to be materialized and indexed.
#[test]
fn qapp_prepare_moves_shipped_bundles_whose_manifest_is_not_builtin() {
    let dir = TempDir::new("qa-migrate");
    let shipped: [(&str, Option<String>, bool); 12] = [
        ("plain", Some("{\"name\":\"plain\"}".to_string()), true),
        ("empty", Some("{\"source\":\"\"}".to_string()), true),
        ("array", Some("[]".to_string()), true),
        ("number", Some("{\"source\":5}".to_string()), true),
        (
            "list",
            Some("{\"source\":[\"builtin\"]}".to_string()),
            false,
        ),
        (
            "builtin",
            Some("{\"source\":\" builtin \"}".to_string()),
            false,
        ),
        ("broken", Some("{bad".to_string()), false),
        ("none", None, false),
        (
            "lastwins",
            Some("{\"source\":\"builtin\",\"source\":\"local\"}".to_string()),
            true,
        ),
        (
            "bom",
            Some("\u{FEFF}{\"source\":\"local\"}".to_string()),
            true,
        ),
        ("spaces", Some("{\"source\":\"  \"}".to_string()), true),
        ("nested/deep", Some("{}".to_string()), true),
    ];
    for (key, manifest, _) in &shipped {
        bundle(
            &dir,
            &format!("builtin/{key}"),
            "{}",
            "wf",
            manifest.as_deref(),
        );
    }
    dir.file(".qapps-bundled-index.json", "{\n  \"keys\": []\n}");
    let mut host = Host::start();
    host.expect_hello();
    let (parts, value) = run(
        &mut host,
        1,
        "qapp.list",
        json!({ "storage": storage(&dir), "stage": STAGE }),
    );
    // A folder of the tree adds an `enter` and a `leave` around its bundles.
    assert_eq!(
        parts.iter().filter(|part| part["kind"] == "app").count(),
        shipped.len()
    );
    assert_eq!(value, json!({}));
    for (key, _, moved) in &shipped {
        let in_writable = dir.exists(&format!("writable/{key}.qacfg.json"))
            && dir.exists(&format!("writable/{key}.prompt.json"));
        let in_builtin = dir.exists(&format!("builtin/{key}.qacfg.json"));
        assert!(in_writable, "{key} is in the writable directory");
        assert_eq!(in_builtin, !*moved, "{key} in the shipped directory");
    }
    assert_eq!(
        dir.read("writable/plain.manifest.json"),
        "{\"name\":\"plain\"}"
    );
    assert!(
        !dir.exists("writable/none.manifest.json"),
        "a bundle without a manifest is copied without one"
    );
    // Only the bundles that stayed were materialized, and only they are indexed.
    assert_eq!(
        dir.read(".qapps-bundled-index.json"),
        "{\n  \"keys\": [\n    \"broken\",\n    \"builtin\",\n    \"list\",\n    \"none\"\n  ]\n}"
    );
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

const OLD_INDEX: &str = "{\n  \"keys\": []\n}";
const NEW_INDEX: &str = "{\n  \"keys\": [\n    \"shipped\"\n  ]\n}";

/// The index of the materialized bundles is written whole: the new one is
/// written next to the old one under this request's `stage` and renamed over
/// it, and nothing stays beside it.
#[test]
fn qapp_index_is_written_whole_and_leaves_nothing_beside_it() {
    let dir = TempDir::new("qa-index");
    bundle(
        &dir,
        "builtin/shipped",
        "{}",
        "wf",
        Some("{\"source\":\"builtin\"}"),
    );
    dir.file(".qapps-bundled-index.json", OLD_INDEX);
    let mut host = Host::start();
    host.expect_hello();
    let (_, value) = run(
        &mut host,
        1,
        "qapp.list",
        json!({ "storage": storage(&dir), "stage": STAGE }),
    );
    assert_eq!(value, json!({}));
    assert_eq!(dir.read(".qapps-bundled-index.json"), NEW_INDEX);
    assert_eq!(
        names(&dir.path),
        [".qapps-bundled-index.json", "builtin", "writable"]
    );
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

/// The new index cannot be written: the request fails and the old one is as it
/// was, byte for byte.
#[test]
fn qapp_index_stays_whole_when_the_new_one_cannot_be_written() {
    let dir = TempDir::new("qa-index-unwritable");
    bundle(
        &dir,
        "builtin/shipped",
        "{}",
        "wf",
        Some("{\"source\":\"builtin\"}"),
    );
    dir.file(".qapps-bundled-index.json", OLD_INDEX);
    // A folder where this request's staged copy of the index would go.
    let obstacle = format!("{}\\.qapps-bundled-index.json{STAGE}.tmp", dir.path);
    std::fs::create_dir(&obstacle).unwrap();
    let mut host = Host::start();
    host.expect_hello();
    let error = fail(
        &mut host,
        1,
        "qapp.list",
        json!({ "storage": storage(&dir), "stage": STAGE }),
    );
    assert_eq!(error["kind"], "io");
    assert_eq!(dir.read(".qapps-bundled-index.json"), OLD_INDEX);
    let beside = format!(".qapps-bundled-index.json{STAGE}.tmp");
    assert_eq!(
        names(&dir.path),
        [
            ".qapps-bundled-index.json",
            beside.as_str(),
            "builtin",
            "writable"
        ]
    );
    // The way free, the next request writes it.
    std::fs::remove_dir(&obstacle).unwrap();
    let (_, value) = run(
        &mut host,
        2,
        "qapp.list",
        json!({ "storage": storage(&dir), "stage": STAGE }),
    );
    assert_eq!(value, json!({}));
    assert_eq!(dir.read(".qapps-bundled-index.json"), NEW_INDEX);
    assert_eq!(
        names(&dir.path),
        [".qapps-bundled-index.json", "builtin", "writable"]
    );
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

/// A folder is in the place of the index: the request stops with the error the
/// legacy `writeFile` gave, before anything is written, and nothing changes.
#[test]
fn qapp_index_stays_whole_when_it_cannot_be_replaced() {
    let dir = TempDir::new("qa-index-replace");
    bundle(
        &dir,
        "builtin/shipped",
        "{}",
        "wf",
        Some("{\"source\":\"builtin\"}"),
    );
    // The place of the index is taken by a folder.
    let index = dir.sub(".qapps-bundled-index.json");
    let mut host = Host::start();
    host.expect_hello();
    let error = fail(
        &mut host,
        1,
        "qapp.list",
        json!({ "storage": storage(&dir), "stage": STAGE }),
    );
    let (kind, code, syscall, path, _) = error_parts(&error);
    // The error of the legacy `writeFile`, which opened the index first.
    assert_eq!(
        (
            kind.as_str(),
            code.as_str(),
            syscall.as_str(),
            path.as_str()
        ),
        ("io", "EISDIR", "open", index.as_str())
    );
    assert_eq!(
        names(&dir.path),
        [".qapps-bundled-index.json", "builtin", "writable"]
    );
    // The place free, the next request writes it.
    std::fs::remove_dir(dir.sub(".qapps-bundled-index.json")).unwrap();
    let (_, value) = run(
        &mut host,
        2,
        "qapp.list",
        json!({ "storage": storage(&dir), "stage": STAGE }),
    );
    assert_eq!(value, json!({}));
    assert_eq!(dir.read(".qapps-bundled-index.json"), NEW_INDEX);
    assert_eq!(
        names(&dir.path),
        [".qapps-bundled-index.json", "builtin", "writable"]
    );
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

/// Marks a file read-only and takes that back when dropped, so the folder can go.
struct ReadOnly(String);

impl ReadOnly {
    fn new(path: &str) -> Self {
        let mut permissions = std::fs::metadata(path).unwrap().permissions();
        permissions.set_readonly(true);
        std::fs::set_permissions(path, permissions).unwrap();
        Self(path.to_string())
    }
}

// Windows only: taking the attribute back says nothing about other users.
#[allow(clippy::permissions_set_readonly_false)]
impl Drop for ReadOnly {
    fn drop(&mut self) {
        if let Ok(meta) = std::fs::metadata(&self.0) {
            let mut permissions = meta.permissions();
            permissions.set_readonly(false);
            let _ = std::fs::set_permissions(&self.0, permissions);
        }
    }
}

/// The old index is read-only: the rename over it is refused, the staged file
/// goes, and the old one is as it was. (The legacy code, writing in place, was
/// refused at `open` instead: same disk, a different error.)
#[test]
fn qapp_index_read_only_stays_as_it_was() {
    let dir = TempDir::new("qa-index-readonly");
    bundle(
        &dir,
        "builtin/shipped",
        "{}",
        "wf",
        Some("{\"source\":\"builtin\"}"),
    );
    dir.file(".qapps-bundled-index.json", OLD_INDEX);
    let _read_only = ReadOnly::new(&dir.file(".qapps-bundled-index.json", OLD_INDEX));
    let mut host = Host::start();
    host.expect_hello();
    let error = fail(
        &mut host,
        1,
        "qapp.list",
        json!({ "storage": storage(&dir), "stage": STAGE }),
    );
    assert_eq!(error_parts(&error).0, "io");
    assert_eq!(dir.read(".qapps-bundled-index.json"), OLD_INDEX);
    assert!(
        std::fs::metadata(format!("{}\\.qapps-bundled-index.json", dir.path))
            .unwrap()
            .permissions()
            .readonly()
    );
    // The shipped bundle was materialized before that, as the legacy code does.
    assert!(dir.exists("writable/shipped.qacfg.json"));
    assert_eq!(
        names(&dir.path),
        [".qapps-bundled-index.json", "builtin", "writable"]
    );
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

/// Folders in Chinese with a space and an emoji beside, and a key mixing Chinese and
/// English: the paths are cut nowhere and everything comes back by its name.
#[test]
fn qapp_chinese_names_round_trip() {
    let dir = TempDir::new("qa-chinese");
    let storage = json!({ "builtinDir": dir.sub("随包"), "writableDir": dir.sub("可写 目录") });
    bundle(
        &dir,
        "随包/中文😀",
        "cfg",
        "wf",
        Some("{\"source\":\"builtin\"}"),
    );
    let mut host = Host::start();
    host.expect_hello();
    let (parts, value) = run(
        &mut host,
        1,
        "qapp.list",
        json!({ "storage": storage, "stage": STAGE }),
    );
    assert_eq!(value, json!({}));
    let listed: Vec<&str> = parts
        .iter()
        .map(|part| part["name"].as_str().unwrap())
        .collect();
    assert_eq!(listed, ["中文😀"]);
    let (_, value) = run(
        &mut host,
        2,
        "qapp.get",
        json!({ "storage": storage, "stage": STAGE, "key": "中文😀" }),
    );
    assert_eq!(value["cfg"], "cfg");
    assert_eq!(value["workflow"], "wf");
    assert!(dir.exists("可写 目录/中文😀.qacfg.json"));
    // As the application does before a save: the target folder is made here, not by the write.
    let (_, value) = run(
        &mut host,
        3,
        "qapp.readManifest",
        json!({ "storage": storage, "stage": STAGE, "key": "中英 mixed/子" }),
    );
    assert_eq!(value, json!({ "manifest": null }));
    let (_, value) = run(
        &mut host,
        4,
        "qapp.write",
        json!({ "storage": storage, "key": "中英 mixed/子", "files": { "cfg": "配置 cfg", "workflow": "wf", "manifest": "m" }, "suffix": ".magicpot-1-1-1" }),
    );
    assert_eq!(value, json!({}));
    assert_eq!(dir.read("可写 目录/中英 mixed/子.qacfg.json"), "配置 cfg");
    let (_, value) = run(
        &mut host,
        5,
        "qapp.delete",
        json!({ "storage": storage, "stage": STAGE, "key": "中英 mixed/子" }),
    );
    assert_eq!(value, json!({}));
    assert!(!dir.exists("可写 目录/中英 mixed/子.qacfg.json"));
    // The folder of the deleted one stays, as the legacy code leaves it.
    assert_eq!(
        names(&dir.sub("可写 目录")),
        [
            "中文😀.manifest.json",
            "中文😀.prompt.json",
            "中文😀.qacfg.json",
            "中英 mixed"
        ]
    );
    host.close_stdin();
    assert_eq!(host.end(), 0);
}
