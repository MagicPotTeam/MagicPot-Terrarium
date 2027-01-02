//! `figplugin.*` through the real program: every read of the legacy store, each
//! refusal, the budget and the deadline, and that nothing on disk changes.

mod common;

use std::time::Duration;

use common::{error_parts, Host, TempDir};
use serde_json::{json, Value};

const WAIT: Duration = Duration::from_secs(20);
const MIB: u64 = 1024 * 1024;

fn record_name(digit: char) -> String {
    format!("{}.json", digit.to_string().repeat(64))
}

/// The legacy `digest` of a buffer: sha256, lowercase hex.
fn sha256_of(text: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(text);
    hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// The inventory of a package directory as the legacy record keeps it.
fn inventory(files: &[(&str, &str)]) -> Value {
    json!(files
        .iter()
        .map(|(path, text)| json!({
            "path": path,
            "bytes": text.len(),
            "sha256": sha256_of(text.as_bytes()),
        }))
        .collect::<Vec<_>>())
}

fn verify_params(root: &str, files: &[(&str, &str)], allow_missing: bool) -> Value {
    json!({
        "directory": root,
        "inventory": inventory(files),
        "allowMissing": allow_missing,
    })
}

/// A path under the folder that is not made: for entries that are not there.
fn at(dir: &TempDir, relative: &str) -> String {
    format!("{}\\{relative}", dir.path)
}

/// The names of a directory in the order the system lists them (what `opendir` gives).
fn listed(dir: &str) -> Vec<String> {
    std::fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect()
}

fn part_names(parts: &[Value]) -> Vec<String> {
    parts
        .iter()
        .map(|part| part["name"].as_str().unwrap_or_default().to_string())
        .collect()
}

/// One request and its answer: the parts and the done value, or the error.
enum Answer {
    Done(Vec<Value>, Value),
    Error(Value),
}

fn ask(host: &mut Host, id: u64, method: &str, params: Value) -> Answer {
    host.request(id, method, params);
    let (parts, kind, value) = host.take_parts(WAIT, id);
    if kind == "error" {
        Answer::Error(value)
    } else {
        Answer::Done(parts, value)
    }
}

fn done(answer: Answer, what: &str) -> (Vec<Value>, Value) {
    match answer {
        Answer::Done(parts, value) => (parts, value),
        Answer::Error(error) => panic!("{what}: answered with an error: {error}"),
    }
}

fn refused(answer: Answer, what: &str) -> Value {
    match answer {
        Answer::Error(error) => error,
        Answer::Done(_, value) => panic!("{what}: answered with a value: {value}"),
    }
}

#[test]
fn read_record_gives_the_text_and_charges_what_it_read() {
    let dir = TempDir::new("fp-read");
    let text = "{ \"a\": 1 }\n中文";
    let path = dir.file("a.json", text);
    let mut host = Host::start();
    host.expect_hello();
    let (parts, value) = done(
        ask(
            &mut host,
            1,
            "figplugin.readRecord",
            json!({ "path": path, "maxBytes": 8 * MIB }),
        ),
        "a regular file",
    );
    assert!(parts.is_empty());
    assert_eq!(value, json!({ "text": text, "charged": text.len() }));
    assert!(dir.exists("a.json"));
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn read_record_turns_bytes_that_are_not_utf8_into_replacement_characters() {
    let dir = TempDir::new("fp-utf8");
    let path = at(&dir, "raw.bin");
    std::fs::write(&path, [0xFF, b'a', 0xC3]).unwrap();
    let mut host = Host::start();
    host.expect_hello();
    let (_, value) = done(
        ask(
            &mut host,
            1,
            "figplugin.readRecord",
            json!({ "path": path, "maxBytes": 100 }),
        ),
        "bytes that are not UTF-8",
    );
    assert_eq!(value, json!({ "text": "\u{FFFD}a\u{FFFD}", "charged": 3 }));
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn read_record_refuses_what_the_legacy_code_refuses() {
    let dir = TempDir::new("fp-refuse");
    let file = dir.file("file.json", "x");
    let link = format!("{}\\link.json", dir.path);
    std::fs::hard_link(&file, &link).unwrap();
    let mut host = Host::start();
    host.expect_hello();
    // A directory where a file should be, a missing file, a missing file in a folder
    // that is there (the error names the file as it was given), too large, a second
    // hard link, a negative maximum.
    let cases: Vec<(Value, &str, String, &'static str, String)> = vec![
        (
            json!({ "path": dir.sub("sub"), "maxBytes": 100 }),
            "message",
            "Unsafe file".to_string(),
            "",
            String::new(),
        ),
        (
            json!({ "path": at(&dir, "missing.json"), "maxBytes": 100 }),
            "io",
            "ENOENT".to_string(),
            "lstat",
            at(&dir, "missing.json"),
        ),
        (
            json!({ "path": at(&dir, "sub/missing.json"), "maxBytes": 100 }),
            "io",
            "ENOENT".to_string(),
            "lstat",
            at(&dir, "sub/missing.json"),
        ),
        (
            json!({ "path": file, "maxBytes": 0 }),
            "message",
            "Unsafe file".to_string(),
            "",
            String::new(),
        ),
        (
            json!({ "path": link, "maxBytes": 100 }),
            "message",
            "Unsafe file".to_string(),
            "",
            String::new(),
        ),
        (
            json!({ "path": file, "maxBytes": -1 }),
            "bad-request",
            String::new(),
            "",
            String::new(),
        ),
    ];
    for (id, (params, kind, code_or_text, syscall, path)) in (1u64..).zip(cases) {
        let error = refused(
            ask(&mut host, id, "figplugin.readRecord", params.clone()),
            &params.to_string(),
        );
        let (got_kind, code, got_syscall, got_path, message) = error_parts(&error);
        assert_eq!(got_kind, kind, "{params}");
        if kind == "message" {
            assert_eq!(message, code_or_text, "{params}");
        } else if kind == "io" {
            assert_eq!(code, code_or_text, "{params}");
            assert_eq!(got_syscall, syscall, "{params}");
            assert_eq!(got_path, path, "{params}");
        }
    }
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn read_record_budget_and_deadline_are_values_not_errors() {
    let dir = TempDir::new("fp-budget");
    let path = dir.file("r.json", "0123456789");
    let mut host = Host::start();
    host.expect_hello();
    let (_, value) = done(
        ask(
            &mut host,
            1,
            "figplugin.readRecord",
            json!({ "path": path, "maxBytes": 100, "remainingBytes": 9, "remainingMs": 60000 }),
        ),
        "the budget",
    );
    assert_eq!(value, json!({ "budget": true }));
    let (_, value) = done(
        ask(
            &mut host,
            2,
            "figplugin.readRecord",
            json!({ "path": path, "maxBytes": 100, "remainingBytes": 10, "remainingMs": 60000 }),
        ),
        "it fits",
    );
    assert_eq!(value, json!({ "text": "0123456789", "charged": 10 }));
    // The deadline is looked at only when there is a budget, as in the legacy code.
    let (_, value) = done(
        ask(
            &mut host,
            3,
            "figplugin.readRecord",
            json!({ "path": path, "maxBytes": 100, "remainingBytes": 100, "remainingMs": 0 }),
        ),
        "the deadline",
    );
    assert_eq!(value, json!({ "timeout": true }));
    let (_, value) = done(
        ask(
            &mut host,
            4,
            "figplugin.readRecord",
            json!({ "path": path, "maxBytes": 100, "remainingMs": 0 }),
        ),
        "no budget, no deadline",
    );
    assert_eq!(value, json!({ "text": "0123456789", "charged": 10 }));
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn scan_lists_names_in_the_system_order_and_says_when_it_left_some_out() {
    let dir = TempDir::new("fp-scan");
    let root = dir.sub("list");
    for name in ["b.json", "A.json", "Z.txt", "_x", "1", "中文.json", "c"] {
        dir.file(&format!("list/{name}"), "x");
    }
    let order = listed(&root);
    assert_eq!(order.len(), 7);
    let mut host = Host::start();
    host.expect_hello();
    let (parts, value) = done(
        ask(
            &mut host,
            1,
            "figplugin.scan",
            json!({ "dir": root, "limit": 512 }),
        ),
        "the directory",
    );
    assert!(parts.is_empty());
    assert_eq!(value, json!({ "names": order, "truncated": false }));

    let (_, value) = done(
        ask(
            &mut host,
            2,
            "figplugin.scan",
            json!({ "dir": root, "limit": 3 }),
        ),
        "three names",
    );
    assert_eq!(
        value,
        json!({ "names": [&order[0], &order[1], &order[2]], "truncated": true })
    );

    // Zero asks for none, and says so.
    let (_, value) = done(
        ask(
            &mut host,
            3,
            "figplugin.scan",
            json!({ "dir": root, "limit": 0 }),
        ),
        "no names",
    );
    assert_eq!(value, json!({ "names": [], "truncated": true }));

    // A missing directory is noticed by the walk down from the root, as the legacy
    // code does before it opens anything; a file is not a directory.
    let error = refused(
        ask(
            &mut host,
            4,
            "figplugin.scan",
            json!({ "dir": at(&dir, "missing"), "limit": 512 }),
        ),
        "missing",
    );
    assert_eq!(error_parts(&error).1, "ENOENT");
    assert_eq!(error_parts(&error).2, "lstat");
    assert_eq!(error_parts(&error).3, at(&dir, "missing"));
    let error = refused(
        ask(
            &mut host,
            5,
            "figplugin.scan",
            json!({ "dir": at(&dir, "list/b.json"), "limit": 512 }),
        ),
        "a file",
    );
    assert_eq!(
        error_parts(&error),
        (
            "message".into(),
            "".into(),
            "".into(),
            "".into(),
            "Unsafe directory".into()
        )
    );
    let error = refused(
        ask(
            &mut host,
            6,
            "figplugin.scan",
            json!({ "dir": "relative", "limit": 512 }),
        ),
        "relative",
    );
    assert_eq!(error_parts(&error).0, "bad-request");
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn verify_owned_accepts_the_package_as_recorded_and_refuses_each_change() {
    let dir = TempDir::new("fp-verify");
    let root = dir.sub("pkg");
    dir.file("pkg/manifest.json", "{\"name\":\"p\"}");
    dir.file("pkg/ui/index.html", "<html></html>");
    let files = [
        ("manifest.json", "{\"name\":\"p\"}"),
        ("ui/index.html", "<html></html>"),
    ];
    let mut host = Host::start();
    host.expect_hello();

    let (parts, value) = done(
        ask(
            &mut host,
            1,
            "figplugin.verifyOwned",
            verify_params(&root, &files, false),
        ),
        "as recorded",
    );
    assert!(parts.is_empty());
    assert_eq!(value, json!({ "ok": true }));

    // A deadline that is already over: a value, not an error.
    let (_, value) = done(
        ask(
            &mut host,
            2,
            "figplugin.verifyOwned",
            json!({ "directory": root, "inventory": inventory(&files), "allowMissing": false, "remainingMs": 0 }),
        ),
        "the deadline",
    );
    assert_eq!(value, json!({ "timeout": true }));

    // A changed file.
    dir.file("pkg/ui/index.html", "<html>x</html>");
    let error = refused(
        ask(
            &mut host,
            3,
            "figplugin.verifyOwned",
            verify_params(&root, &files, false),
        ),
        "changed",
    );
    assert_eq!(error_parts(&error).0, "message");
    assert_eq!(error_parts(&error).4, "Package content changed");

    // An extra entry is refused, with or without allowMissing.
    dir.file("pkg/ui/index.html", "<html></html>");
    dir.file("pkg/ui/extra.txt", "x");
    let error = refused(
        ask(
            &mut host,
            4,
            "figplugin.verifyOwned",
            verify_params(&root, &files, false),
        ),
        "extra",
    );
    assert_eq!(error_parts(&error).4, "Unexpected package entries");
    let error = refused(
        ask(
            &mut host,
            5,
            "figplugin.verifyOwned",
            verify_params(&root, &files, true),
        ),
        "extra, allowed",
    );
    assert_eq!(error_parts(&error).4, "Unexpected package entries");

    // A missing file is noticed by the listing of its folder first, a missing folder
    // by the listing of its own: refused, or allowed to be missing.
    std::fs::remove_file(at(&dir, "pkg/ui/extra.txt")).unwrap();
    std::fs::remove_file(at(&dir, "pkg/ui/index.html")).unwrap();
    let error = refused(
        ask(
            &mut host,
            6,
            "figplugin.verifyOwned",
            verify_params(&root, &files, false),
        ),
        "missing file",
    );
    assert_eq!(error_parts(&error).4, "Unexpected package entries");
    let (_, value) = done(
        ask(
            &mut host,
            7,
            "figplugin.verifyOwned",
            verify_params(&root, &files, true),
        ),
        "missing file, allowed",
    );
    assert_eq!(value, json!({ "ok": true }));
    std::fs::remove_dir(at(&dir, "pkg/ui")).unwrap();
    let error = refused(
        ask(
            &mut host,
            8,
            "figplugin.verifyOwned",
            verify_params(&root, &files, false),
        ),
        "missing folder",
    );
    assert_eq!(error_parts(&error).4, "Unexpected package entries");
    let (_, value) = done(
        ask(
            &mut host,
            9,
            "figplugin.verifyOwned",
            verify_params(&root, &files, true),
        ),
        "missing folder, allowed",
    );
    assert_eq!(value, json!({ "ok": true }));
    // A file where a folder should be: the listing of the root still holds the name,
    // the walk down refuses it.
    dir.file("pkg/ui", "x");
    let error = refused(
        ask(
            &mut host,
            10,
            "figplugin.verifyOwned",
            verify_params(&root, &files, false),
        ),
        "a file where a folder is",
    );
    assert_eq!(error_parts(&error).4, "Unsafe directory");
    std::fs::remove_file(at(&dir, "pkg/ui")).unwrap();

    // Two paths that differ only by case, and a file where a directory is.
    for (offset, (label, entries)) in [
        ("case", vec![("A/x.txt", "x"), ("a/y.txt", "y")]),
        (
            "file where a directory is",
            vec![("d", "x"), ("d/f.txt", "y")],
        ),
    ]
    .into_iter()
    .enumerate()
    {
        let error = refused(
            ask(
                &mut host,
                11 + offset as u64,
                "figplugin.verifyOwned",
                verify_params(&root, &entries, false),
            ),
            label,
        );
        assert_eq!(error_parts(&error).4, "Path collision", "{label}");
    }

    // Too many entries.
    let many: Vec<(String, String)> = (0..512)
        .map(|index| (format!("f{index:04}.txt"), "x".to_string()))
        .collect();
    let many_refs: Vec<(&str, &str)> = many
        .iter()
        .map(|(path, text)| (path.as_str(), text.as_str()))
        .collect();
    let error = refused(
        ask(
            &mut host,
            13,
            "figplugin.verifyOwned",
            verify_params(&root, &many_refs, false),
        ),
        "too many",
    );
    assert_eq!(error_parts(&error).4, "Inventory tree is full");

    // The package directory itself gone: allowed to miss its files, but the last
    // look at the directory is not allowed to miss it.
    std::fs::remove_dir_all(&root).unwrap();
    let error = refused(
        ask(
            &mut host,
            14,
            "figplugin.verifyOwned",
            verify_params(&root, &files, true),
        ),
        "no package",
    );
    assert_eq!(error_parts(&error).1, "ENOENT");
    assert_eq!(error_parts(&error).2, "lstat");
    assert_eq!(error_parts(&error).3, root);
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn list_records_reads_every_record_in_order_and_stops_on_the_budget_or_the_deadline() {
    let dir = TempDir::new("fp-list");
    let root = dir.sub("root");
    let first = record_name('a');
    let second = record_name('b');
    let third = record_name('0');
    dir.file(
        &format!("root/{first}"),
        "{\"schemaVersion\":2,\"pluginId\":\"a\"}",
    );
    dir.file(
        &format!("root/{second}"),
        "{\"schemaVersion\":2,\"pluginId\":\"b\"}",
    );
    dir.file(
        &format!("root/{third}"),
        "{\"schemaVersion\":2,\"pluginId\":\"0\"}",
    );
    dir.file("root/not-a-record.json", "{}");
    dir.file("root/.abc.tmp", "{}");
    let expected: Vec<String> = listed(&root)
        .into_iter()
        .filter(|name| is_record_name(name))
        .collect();
    assert_eq!(expected.len(), 3);

    let mut host = Host::start();
    host.expect_hello();
    let (parts, value) = done(
        ask(
            &mut host,
            1,
            "figplugin.listRecords",
            json!({ "root": root, "limit": 512, "maxBytes": 16 * MIB, "remainingMs": 60000 }),
        ),
        "the records",
    );
    assert_eq!(part_names(&parts), expected);
    for part in &parts {
        let text = dir.read(&format!("root/{}", part["name"].as_str().unwrap()));
        assert_eq!(part["text"], text);
        assert_eq!(part["charged"], text.len());
    }
    assert_eq!(value, json!({ "truncated": false, "stopped": null }));

    // The budget runs out after the first record.
    let first_size = dir.read(&format!("root/{first}")).len();
    let (parts, value) = done(
        ask(
            &mut host,
            2,
            "figplugin.listRecords",
            json!({ "root": root, "limit": 512, "maxBytes": first_size, "remainingMs": 60000 }),
        ),
        "the budget",
    );
    assert_eq!(part_names(&parts), vec![expected[0].clone()]);
    assert_eq!(value, json!({ "truncated": false, "stopped": "budget" }));

    // Fewer names than there are: said so.
    let (parts, value) = done(
        ask(
            &mut host,
            3,
            "figplugin.listRecords",
            json!({ "root": root, "limit": 4, "maxBytes": 16 * MIB, "remainingMs": 60000 }),
        ),
        "a limit",
    );
    assert_eq!(value, json!({ "truncated": true, "stopped": null }));
    assert!(parts.len() <= 4);

    // A deadline that is already over stops before anything is read: the legacy
    // list is then empty and truncated.
    let (parts, value) = done(
        ask(
            &mut host,
            4,
            "figplugin.listRecords",
            json!({ "root": root, "limit": 512, "maxBytes": 16 * MIB, "remainingMs": 0 }),
        ),
        "the deadline",
    );
    assert!(parts.is_empty());
    assert_eq!(value, json!({ "truncated": true, "stopped": "deadline" }));
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

/// The name filter of the legacy list, as it is written there.
fn is_record_name(name: &str) -> bool {
    let stem = name.strip_suffix(".json").unwrap_or_default();
    stem.len() == 64
        && stem
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

#[test]
fn list_records_gives_a_record_that_is_not_a_file_as_an_error_part_and_goes_on() {
    let dir = TempDir::new("fp-list-bad");
    let root = dir.sub("root");
    let folder = record_name('c');
    dir.sub(&format!("root/{folder}"));
    let good = record_name('d');
    dir.file(&format!("root/{good}"), "{\"schemaVersion\":2}");
    let expected: Vec<String> = listed(&root)
        .into_iter()
        .filter(|name| is_record_name(name))
        .collect();
    let mut host = Host::start();
    host.expect_hello();
    let (parts, value) = done(
        ask(
            &mut host,
            1,
            "figplugin.listRecords",
            json!({ "root": root, "limit": 512, "maxBytes": 16 * MIB, "remainingMs": 60000 }),
        ),
        "one folder among the records",
    );
    assert_eq!(part_names(&parts), expected);
    for part in &parts {
        if part["name"] == folder {
            assert_eq!(
                part["error"],
                json!({ "kind": "message", "message": "Unsafe file" })
            );
            assert_eq!(part["charged"], 0);
        } else {
            assert_eq!(part["text"], "{\"schemaVersion\":2}");
        }
    }
    assert_eq!(value, json!({ "truncated": false, "stopped": null }));
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn figplugin_reads_leave_the_tree_as_it_was() {
    let dir = TempDir::new("fp-readonly");
    let root = dir.sub("root");
    let name = record_name('e');
    dir.file(&format!("root/{name}"), "{\"schemaVersion\":2}");
    dir.file("root/.abc.tmp", "{}");
    let pkg = dir.sub("pkg");
    dir.file("pkg/manifest.json", "{\"name\":\"p\"}");
    let files = [("manifest.json", "{\"name\":\"p\"}")];
    let before = dir.tree();
    let mut host = Host::start();
    host.expect_hello();
    let requests: [(u64, &str, Value); 4] = [
        (
            1,
            "figplugin.readRecord",
            json!({ "path": at(&dir, &format!("root/{name}")), "maxBytes": 8 * MIB }),
        ),
        (2, "figplugin.scan", json!({ "dir": root, "limit": 512 })),
        (
            3,
            "figplugin.verifyOwned",
            verify_params(&pkg, &files, false),
        ),
        (
            4,
            "figplugin.listRecords",
            json!({ "root": root, "limit": 512, "maxBytes": 16 * MIB, "remainingMs": 60000 }),
        ),
    ];
    for (id, method, params) in requests {
        let (_, _, _) = {
            host.request(id, method, params);
            host.take_parts(WAIT, id)
        };
    }
    host.close_stdin();
    assert_eq!(host.end(), 0);
    assert_eq!(dir.tree(), before);
}

#[test]
fn figplugin_answers_bad_request_for_what_it_does_not_know() {
    let dir = TempDir::new("fp-bad");
    let mut host = Host::start();
    host.expect_hello();
    let cases: [(u64, &str, Value); 5] = [
        (1, "figplugin.stage", json!({ "root": dir.path })),
        (2, "figplugin.readRecord", json!({ "maxBytes": 10 })),
        (
            3,
            "figplugin.readRecord",
            json!({ "path": "relative", "maxBytes": 10 }),
        ),
        (4, "figplugin.scan", json!({ "dir": dir.path, "limit": -1 })),
        (
            5,
            "figplugin.listRecords",
            json!({ "root": dir.path, "limit": 512, "maxBytes": 16 * MIB }),
        ),
    ];
    for (id, method, params) in cases {
        let error = refused(
            ask(&mut host, id, method, params.clone()),
            &format!("{method} {params}"),
        );
        assert_eq!(error_parts(&error).0, "bad-request", "{method} {params}");
    }
    assert!(host.is_running());
    host.close_stdin();
    assert_eq!(host.end(), 0);
}
