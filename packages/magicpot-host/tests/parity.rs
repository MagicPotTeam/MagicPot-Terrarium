//! The file operations against what Node did on this machine: every group of
//! `tools/node-fs-probe.mjs` (kept in `tests/data/node-fs-probe.json`) is replayed
//! with the crate's own functions, on the same layout, and the outcome and the tree
//! left behind must be the same, error for error. Run the probe again with
//! `node tools/node-fs-probe.mjs` when Node changes.

mod common;

use std::os::windows::fs::OpenOptionsExt;
use std::path::Path;

use common::TempDir;
use magicpot_host::fsx::{self, IoError};
use magicpot_host::npath;
use serde_json::Value;

fn probe(file: &str) -> Value {
    let path = format!("{}\\tests\\data\\{file}", env!("CARGO_MANIFEST_DIR"));
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

fn group<'a>(probe: &'a Value, name: &str) -> &'a Value {
    probe["results"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| group["group"] == name)
        .unwrap_or_else(|| panic!("no group {name}"))
}

fn entry<'a>(group: &'a Value, label: &str) -> &'a Value {
    group["entries"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["label"] == label)
        .unwrap_or_else(|| panic!("no entry {label}"))
}

fn strings(value: &Value) -> Vec<String> {
    value
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item.as_str().unwrap().to_string())
        .collect()
}

/// What an error looked like to Node, with the temp root replaced as in the probe.
#[derive(Debug, Clone, PartialEq)]
struct Shape {
    ok: bool,
    code: Option<String>,
    syscall: Option<String>,
    path: Option<String>,
    dest: Option<String>,
}

fn shape(result: &Result<impl std::fmt::Debug, IoError>, root: &str) -> Shape {
    let relative = |value: &str| value.replace(root, "<root>");
    match result {
        Ok(_) => Shape {
            ok: true,
            code: None,
            syscall: None,
            path: None,
            dest: None,
        },
        Err(error) => Shape {
            ok: false,
            code: Some(error.code.to_string()),
            syscall: Some(error.syscall.to_string()),
            // An empty path is Node's "no path" here.
            path: (!error.path.is_empty()).then(|| relative(&error.path)),
            dest: error.dest.as_deref().map(relative),
        },
    }
}

fn recorded(entry: &Value) -> Shape {
    Shape {
        ok: entry["ok"].as_bool().unwrap(),
        code: entry["error"]["code"].as_str().map(str::to_string),
        syscall: entry["error"]["syscall"].as_str().map(str::to_string),
        path: entry["error"]["path"].as_str().map(str::to_string),
        dest: entry["error"]["dest"].as_str().map(str::to_string),
    }
}

fn check(label: &str, result: &Result<impl std::fmt::Debug, IoError>, group: &Value, root: &str) {
    let got = shape(result, root);
    let want = recorded(entry(group, label));
    assert_eq!(got, want, "{label}: {result:?}");
}

/// Names and contents of everything under `dir`, relative to `base`, in listing
/// order, as the probe's `tree` wrote them.
fn tree(dir: &Path, base: &Path, out: &mut Vec<String>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries {
        let entry = entry.unwrap();
        let full = entry.path();
        let rel = full
            .strip_prefix(base)
            .unwrap()
            .to_string_lossy()
            .replace('/', "\\");
        let file_type = entry.file_type().unwrap();
        if file_type.is_dir() {
            out.push(format!("{rel}/"));
            tree(&full, base, out);
        } else {
            let prefix = if file_type.is_file() {
                ""
            } else if file_type.is_symlink() {
                "L"
            } else {
                "?"
            };
            // Spelled for the system as Node spells it, so that a trailing dot or space stays.
            let contents = std::fs::read_to_string(npath::namespaced(&full.to_string_lossy()))
                .unwrap_or_else(|_| "<unreadable>".to_string());
            out.push(format!("{rel}:{prefix}{contents}"));
        }
    }
}

fn check_tree(group: &Value, dir: &str) {
    let mut out = Vec::new();
    tree(Path::new(dir), Path::new(dir), &mut out);
    assert_eq!(
        out,
        strings(&group["entries"]["after"]),
        "the tree left behind"
    );
}

/// Whether a reader gets in beside the hold of a test, which opened the file without sharing. On
/// the Windows runner of CI one does: there reading does not fail as recorded, and what the probe
/// saw of reading is skipped, saying so.
fn readable_while_held(file: &str) -> bool {
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    let readable = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(file)
        .is_ok();
    if readable {
        eprintln!("skipped: the file held can be read on this machine, so reading it does not fail as recorded");
    }
    readable
}

/// `check_tree` while a file is held: where it can be read all the same, only its name counts.
fn check_tree_held(group: &Value, dir: &str, readable: bool) {
    let mut out = Vec::new();
    tree(Path::new(dir), Path::new(dir), &mut out);
    let want = strings(&group["entries"]["after"]);
    if readable {
        for (got, want) in out.iter_mut().zip(&want) {
            if want
                .strip_suffix("<unreadable>")
                .is_some_and(|name| got.starts_with(name))
            {
                got.clone_from(want);
            }
        }
    }
    assert_eq!(out, want, "the tree left behind");
}

fn readonly(file: &str) {
    let mut permissions = std::fs::metadata(file).unwrap().permissions();
    permissions.set_readonly(true);
    std::fs::set_permissions(file, permissions).unwrap();
}

fn is_readonly(file: &str) -> Option<bool> {
    std::fs::metadata(file)
        .ok()
        .map(|meta| meta.permissions().readonly())
}

/// Makes a junction with `mklink`, as the probe's `fs.symlink(…, 'junction')` does.
fn junction(link: &str, target: &str) {
    let mut command = std::process::Command::new("cmd.exe");
    command.args(["/c", "mklink", "/J", link, target]);
    let output = common::run_bounded(command, std::time::Duration::from_secs(30));
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn unlink_matches_node() {
    let probe = probe("node-fs-probe.json");
    let group = group(&probe, "unlink");
    let home = TempDir::new("parity-unlink");
    let dir = home.sub("unlink");
    let p = |name: &str| format!("{dir}\\{name}");
    std::fs::write(p("plain.txt"), "x").unwrap();
    std::fs::write(p("readonly.txt"), "x").unwrap();
    readonly(&p("readonly.txt"));
    std::fs::create_dir(p("adir")).unwrap();
    check("plain", &fsx::unlink(&p("plain.txt")), group, &home.path);
    check(
        "readonly",
        &fsx::unlink(&p("readonly.txt")),
        group,
        &home.path,
    );
    check("directory", &fsx::unlink(&p("adir")), group, &home.path);
    check(
        "missing",
        &fsx::unlink(&p("missing.txt")),
        group,
        &home.path,
    );
    check_tree(group, &dir);
}

#[test]
fn rename_matches_node() {
    let probe = probe("node-fs-probe.json");
    let group = group(&probe, "rename");
    let home = TempDir::new("parity-rename");
    let top = home.sub("rename");
    let dir = home.sub("rename\\sub");
    let p = |name: &str| format!("{dir}\\{name}");
    std::fs::write(p("src.txt"), "SRC").unwrap();
    std::fs::write(p("dst.txt"), "DST").unwrap();
    std::fs::write(p("ro.txt"), "RO").unwrap();
    readonly(&p("ro.txt"));
    std::fs::write(p("rodst.txt"), "RODST").unwrap();
    readonly(&p("rodst.txt"));
    std::fs::create_dir(p("emptydir")).unwrap();
    std::fs::create_dir(p("fulldir")).unwrap();
    std::fs::write(p("fulldir\\inside.txt"), "I").unwrap();
    check(
        "over existing file",
        &fsx::rename(&p("src.txt"), &p("dst.txt")),
        group,
        &home.path,
    );
    check(
        "over existing read-only file",
        &fsx::rename(&p("ro.txt"), &p("rodst.txt")),
        group,
        &home.path,
    );
    check(
        "source missing",
        &fsx::rename(&p("nope.txt"), &p("x.txt")),
        group,
        &home.path,
    );
    check(
        "dest is directory",
        &fsx::rename(&p("dst.txt"), &p("emptydir")),
        group,
        &home.path,
    );
    check(
        "dest parent missing",
        &fsx::rename(&p("dst.txt"), &p("nodir\\x.txt")),
        group,
        &home.path,
    );
    check(
        "dir onto empty dir",
        &fsx::rename(&p("fulldir"), &p("emptydir")),
        group,
        &home.path,
    );
    check(
        "dir onto dir with content",
        &fsx::rename(&p("emptydir"), &p("fulldir")),
        group,
        &home.path,
    );
    check_tree(group, &top);
    let rodst = &group["entries"]["rodst"];
    assert_eq!(
        is_readonly(&p("rodst.txt")),
        rodst["readonly"].as_bool(),
        "the read-only attribute survives being renamed over"
    );
    assert_eq!(
        std::fs::metadata(p("rodst.txt")).unwrap().len(),
        rodst["size"].as_u64().unwrap()
    );
    // Left as it was: Windows refuses to replace a read-only file.
    assert_eq!(std::fs::read_to_string(p("rodst.txt")).unwrap(), "RODST");
}

#[test]
fn copyfile_matches_node() {
    let probe = probe("node-fs-probe.json");
    let group = group(&probe, "copyfile");
    let home = TempDir::new("parity-copyfile");
    let top = home.sub("copyfile");
    let dir = home.sub("copyfile\\sub");
    let p = |name: &str| format!("{dir}\\{name}");
    std::fs::write(p("src.txt"), "SRC").unwrap();
    std::fs::write(p("ro.txt"), "RO").unwrap();
    readonly(&p("ro.txt"));
    std::fs::write(p("dst.txt"), "DST").unwrap();
    std::fs::write(p("rodst.txt"), "RODST").unwrap();
    readonly(&p("rodst.txt"));
    std::fs::create_dir(p("adir")).unwrap();
    check(
        "over existing file",
        &fsx::copy_file(&p("src.txt"), &p("dst.txt")),
        group,
        &home.path,
    );
    check(
        "read-only source to new name",
        &fsx::copy_file(&p("ro.txt"), &p("rocopy.txt")),
        group,
        &home.path,
    );
    check(
        "over existing read-only file",
        &fsx::copy_file(&p("src.txt"), &p("rodst.txt")),
        group,
        &home.path,
    );
    check(
        "source missing",
        &fsx::copy_file(&p("nope.txt"), &p("x.txt")),
        group,
        &home.path,
    );
    check(
        "dest is directory",
        &fsx::copy_file(&p("src.txt"), &p("adir")),
        group,
        &home.path,
    );
    check(
        "source is directory",
        &fsx::copy_file(&p("adir"), &p("x.txt")),
        group,
        &home.path,
    );
    check(
        "dest parent missing",
        &fsx::copy_file(&p("src.txt"), &p("nodir\\x.txt")),
        group,
        &home.path,
    );
    check_tree(group, &top);
    for (name, file) in [
        ("dst", "dst.txt"),
        ("rocopy", "rocopy.txt"),
        ("rodst", "rodst.txt"),
    ] {
        let want = &group["entries"][name];
        assert_eq!(
            is_readonly(&p(file)),
            want["readonly"].as_bool(),
            "{file}: read-only"
        );
        assert_eq!(
            std::fs::metadata(p(file)).unwrap().len(),
            want["size"].as_u64().unwrap(),
            "{file}: size"
        );
    }
}

#[test]
fn mkdir_matches_node() {
    let probe = probe("node-fs-probe.json");
    let group = group(&probe, "mkdir");
    let home = TempDir::new("parity-mkdir");
    let dir = home.sub("mkdir");
    let p = |name: &str| format!("{dir}\\{name}");
    std::fs::write(p("afile"), "x").unwrap();
    std::fs::create_dir(p("adir")).unwrap();
    check(
        "existing directory",
        &fsx::mkdir_recursive(&p("adir")),
        group,
        &home.path,
    );
    check(
        "existing file",
        &fsx::mkdir_recursive(&p("afile")),
        group,
        &home.path,
    );
    check(
        "file in the middle",
        &fsx::mkdir_recursive(&p("afile\\sub\\deeper")),
        group,
        &home.path,
    );
    check(
        "missing parents",
        &fsx::mkdir_recursive(&p("new\\deeper\\still")),
        group,
        &home.path,
    );
    let root = Path::new(&home.path)
        .ancestors()
        .last()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    check(
        "drive root",
        &fsx::mkdir_recursive(&root),
        group,
        &home.path,
    );
    check(
        "trailing separator",
        &fsx::mkdir_recursive(&format!("{}\\", p("slash"))),
        group,
        &home.path,
    );
    // A drive that is not there: Node resolved the path against its working folder,
    // so only the code is compared.
    assert_eq!(
        shape(&fsx::mkdir_recursive("ZZ:\\nope\\nope"), &home.path).code,
        entry(group, "missing drive")["error"]["code"]
            .as_str()
            .map(str::to_string)
    );
    check(
        "non recursive existing",
        &fsx::mkdir(&p("adir")),
        group,
        &home.path,
    );
    check_tree(group, &dir);
}

#[test]
fn readdir_matches_node() {
    let probe = probe("node-fs-probe.json");
    let group = group(&probe, "readdir");
    let home = TempDir::new("parity-readdir");
    let dir = home.sub("readdir");
    let p = |name: &str| format!("{dir}\\{name}");
    std::fs::write(p("afile"), "x").unwrap();
    std::fs::create_dir(p("order")).unwrap();
    for name in [
        "b.json", "A.json", "c", "a", "Z.txt", "_x", "1", "ünï", "😀", "中文",
    ] {
        std::fs::write(p(&format!("order\\{name}")), "").unwrap();
    }
    check("missing", &fsx::read_dir(&p("missing")), group, &home.path);
    check("file", &fsx::read_dir(&p("afile")), group, &home.path);
    let order: Vec<String> = fsx::read_dir(&p("order"))
        .unwrap()
        .iter()
        .map(|dirent| format!("{}={}", dirent.name, kind(dirent)))
        .collect();
    assert_eq!(order, strings(&entry(group, "order")["value"]));
    check_tree(group, &dir);
}

fn kind(dirent: &fsx::Dirent) -> &'static str {
    if dirent.is_file() {
        "f"
    } else if dirent.is_dir() {
        "d"
    } else if dirent.is_link() {
        "l"
    } else {
        "?"
    }
}

#[test]
fn readfile_matches_node() {
    let probe = probe("node-fs-probe.json");
    let group = group(&probe, "readfile");
    let home = TempDir::new("parity-readfile");
    let dir = home.sub("readfile");
    let p = |name: &str| format!("{dir}\\{name}");
    std::fs::write(p("ok.txt"), "hello").unwrap();
    std::fs::write(p("ro.txt"), "ro").unwrap();
    readonly(&p("ro.txt"));
    std::fs::create_dir(p("adir")).unwrap();
    std::fs::create_dir(p("emptydir")).unwrap();
    check("plain", &fsx::read_file(&p("ok.txt")), group, &home.path);
    check(
        "read-only",
        &fsx::read_file(&p("ro.txt")),
        group,
        &home.path,
    );
    check("directory", &fsx::read_file(&p("adir")), group, &home.path);
    check(
        "empty directory",
        &fsx::read_file(&p("emptydir")),
        group,
        &home.path,
    );
    check(
        "missing",
        &fsx::read_file(&p("missing.txt")),
        group,
        &home.path,
    );
    assert_eq!(
        fsx::read_file(&p("ok.txt")).unwrap(),
        entry(group, "plain")["value"].as_str().unwrap()
    );
}

#[test]
fn writefile_matches_node() {
    let probe = probe("node-fs-probe.json");
    let group = group(&probe, "writefile");
    let home = TempDir::new("parity-writefile");
    let dir = home.sub("writefile");
    let p = |name: &str| format!("{dir}\\{name}");
    std::fs::write(p("ro.txt"), "RO").unwrap();
    readonly(&p("ro.txt"));
    std::fs::create_dir(p("adir")).unwrap();
    std::fs::write(p("hidden.txt"), "H").unwrap();
    check(
        "plain",
        &fsx::write_file(&p("new.txt"), "NEW"),
        group,
        &home.path,
    );
    check(
        "directory",
        &fsx::write_file(&p("adir"), "NEW"),
        group,
        &home.path,
    );
    check(
        "parent missing",
        &fsx::write_file(&p("nodir\\new.txt"), "NEW"),
        group,
        &home.path,
    );
    check(
        "read-only file",
        &fsx::write_file(&p("ro.txt"), "NEW"),
        group,
        &home.path,
    );
    check(
        "wx existing",
        &fsx::write_file_exclusive(&p("new.txt"), "NEW"),
        group,
        &home.path,
    );
    check(
        "wx in missing dir",
        &fsx::write_file_exclusive(&p("nodir\\n.txt"), "NEW"),
        group,
        &home.path,
    );
    check_tree(group, &dir);
    let ro = &group["entries"]["ro"];
    assert_eq!(is_readonly(&p("ro.txt")), ro["readonly"].as_bool());
    assert_eq!(
        std::fs::metadata(p("ro.txt")).unwrap().len(),
        ro["size"].as_u64().unwrap()
    );
}

#[test]
fn rmdir_matches_node() {
    let probe = probe("node-fs-probe.json");
    let group = group(&probe, "rmdir");
    let home = TempDir::new("parity-rmdir");
    let dir = home.sub("rm");
    std::fs::create_dir(format!("{dir}\\full")).unwrap();
    std::fs::write(format!("{dir}\\full\\x"), "").unwrap();
    check(
        "rmdir non-empty",
        &fsx::rmdir(&format!("{dir}\\full")),
        group,
        &home.path,
    );
    check_tree(group, &dir);
}

#[test]
fn rm_with_read_only_entries_matches_node() {
    let probe = probe("node-fs-probe.json");
    let home = TempDir::new("parity-rm-readonly");
    let dir = home.sub("rm-readonly");
    let d = format!("{dir}\\d");
    std::fs::create_dir(&d).unwrap();
    std::fs::write(format!("{d}\\a.txt"), "a").unwrap();
    std::fs::write(format!("{d}\\b.txt"), "b").unwrap();
    readonly(&format!("{d}\\b.txt"));
    std::fs::write(format!("{d}\\c.txt"), "c").unwrap();
    check(
        "dir with a read-only file",
        &fsx::rm_recursive(&d),
        group(&probe, "rm-readonly"),
        &home.path,
    );
    check_tree(group(&probe, "rm-readonly"), &dir);

    let home = TempDir::new("parity-rm-readonly-dir");
    let dir = home.sub("rm-readonly-dir");
    std::fs::create_dir_all(format!("{dir}\\d\\inner")).unwrap();
    readonly(&format!("{dir}\\d\\inner"));
    check(
        "dir with a read-only empty directory",
        &fsx::rm_recursive(&format!("{dir}\\d")),
        group(&probe, "rm-readonly-dir"),
        &home.path,
    );
    check_tree(group(&probe, "rm-readonly-dir"), &dir);

    let home = TempDir::new("parity-rm-readonly-top");
    let dir = home.sub("rm-readonly-top");
    let d = format!("{dir}\\d");
    std::fs::create_dir_all(format!("{d}\\inner")).unwrap();
    std::fs::write(format!("{d}\\a.txt"), "a").unwrap();
    readonly(&d);
    check(
        "rmdir read-only empty dir",
        &fsx::rmdir(&format!("{d}\\inner")),
        group(&probe, "rm-readonly-top"),
        &home.path,
    );
    readonly(&d);
    check(
        "rm read-only top dir",
        &fsx::rm_recursive(&d),
        group(&probe, "rm-readonly-top"),
        &home.path,
    );
    check_tree(group(&probe, "rm-readonly-top"), &dir);
}

#[test]
fn rm_order_matches_node() {
    let probe = probe("node-fs-probe.json");
    let group = group(&probe, "rm-order");
    let home = TempDir::new("parity-rm-order");
    let dir = home.sub("rm-order");
    let d = home.sub("rm-order\\d\\sub");
    std::fs::create_dir_all(&d).unwrap();
    std::fs::write(format!("{dir}\\d\\a.txt"), "a").unwrap();
    std::fs::write(format!("{d}\\s.txt"), "s").unwrap();
    std::fs::write(format!("{dir}\\d\\z.txt"), "z").unwrap();
    readonly(&format!("{d}\\s.txt"));
    check(
        "plain",
        &fsx::rm_recursive(&format!("{dir}\\d")),
        group,
        &home.path,
    );
    check_tree(group, &dir);
}

#[test]
fn rm_stops_at_a_locked_file_and_leaves_the_rest_matches_node() {
    let probe = probe("node-fs-probe.json");
    let group = group(&probe, "rm-fail-order");
    let home = TempDir::new("parity-rm-fail-order");
    let dir = home.sub("rm-fail-order");
    let d = home.sub("rm-fail-order\\d\\sub");
    std::fs::create_dir_all(&d).unwrap();
    std::fs::write(format!("{dir}\\d\\a.txt"), "a").unwrap();
    std::fs::write(format!("{d}\\b.txt"), "b").unwrap();
    std::fs::write(format!("{dir}\\d\\z.txt"), "z").unwrap();
    // Held without sharing, as the probe's PowerShell held it.
    let hold = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(format!("{d}\\b.txt"))
        .unwrap();
    let readable = readable_while_held(&format!("{d}\\b.txt"));
    check(
        "rm with a locked file in a sub directory",
        &fsx::rm_recursive(&format!("{dir}\\d")),
        group,
        &home.path,
    );
    check_tree_held(group, &dir, readable);
    drop(hold);
}

#[test]
fn rm_misc_matches_node() {
    let probe = probe("node-fs-probe.json");
    let group = group(&probe, "rm-misc");
    let home = TempDir::new("parity-rm-misc");
    let dir = home.sub("rm-misc");
    let p = |name: &str| format!("{dir}\\{name}");
    std::fs::write(p("file.txt"), "f").unwrap();
    std::fs::create_dir(p("d")).unwrap();
    std::fs::write(p("d\\x"), "x").unwrap();
    check(
        "missing with force",
        &fsx::rm_recursive(&p("missing")),
        group,
        &home.path,
    );
    check(
        "file with recursive",
        &fsx::rm_recursive(&p("file.txt")),
        group,
        &home.path,
    );
    // Without `force` the legacy code never calls it; Node's answer comes from the
    // `lstat` it does first, which is compared on its own.
    assert_eq!(
        fsx::lstat(&p("missing")).unwrap_err().code,
        entry(group, "file without force")["error"]["code"]
            .as_str()
            .unwrap()
    );
    check_tree(group, &dir);
}

#[test]
fn links_match_node() {
    let probe = probe("node-fs-probe.json");
    let group = group(&probe, "links");
    let home = TempDir::new("parity-links");
    let dir = home.sub("links");
    let p = |name: &str| format!("{dir}\\{name}");
    std::fs::create_dir(p("target")).unwrap();
    std::fs::write(p("target\\t.txt"), "T").unwrap();
    junction(&p("junction"), &p("target"));
    // On this machine a junction cannot be entered. Where it can, following it does
    // not fail as recorded, and those entries are skipped, saying so.
    let enterable = std::fs::read_dir(p("junction")).is_ok();
    let dirents = fsx::read_dir(&dir).unwrap();
    for want in group["entries"]["dirents"].as_array().unwrap() {
        let Some(got) = dirents
            .iter()
            .find(|dirent| dirent.name == want["name"].as_str().unwrap())
        else {
            continue;
        };
        assert_eq!(
            (got.is_file(), got.is_dir(), got.is_link()),
            (
                want["file"].as_bool().unwrap(),
                want["dir"].as_bool().unwrap(),
                want["link"].as_bool().unwrap()
            ),
            "{}",
            want["name"]
        );
    }
    let lstat = fsx::lstat(&p("junction")).unwrap();
    let want = &entry(group, "lstat junction")["value"];
    assert_eq!(
        (
            lstat.is_dir(),
            lstat.file_type().is_symlink(),
            lstat.is_file()
        ),
        (
            want["dir"].as_bool().unwrap(),
            want["link"].as_bool().unwrap(),
            want["file"].as_bool().unwrap()
        )
    );
    if enterable {
        eprintln!("skipped: the junction can be entered on this machine, so following it does not fail as recorded");
    } else {
        check(
            "stat junction",
            &fsx::stat(&p("junction")).map(|_| ()),
            group,
            &home.path,
        );
        check(
            "readFile junction dir",
            &fsx::read_file(&p("junction")),
            group,
            &home.path,
        );
        assert_eq!(
            shape(
                &fsx::realpath(&p("junction")).map(|_| String::new()),
                &home.path
            )
            .code,
            entry(group, "realpath junction")["error"]["code"]
                .as_str()
                .map(str::to_string)
        );
    }
    assert_eq!(
        fsx::realpath(&p("TARGET")).unwrap(),
        fsx::realpath(&p("target")).unwrap(),
        "realpath case"
    );
    check(
        "realpath missing",
        &fsx::realpath(&p("missing")),
        group,
        &home.path,
    );
    check(
        "unlink junction",
        &fsx::unlink(&p("junction")),
        group,
        &home.path,
    );
    check(
        "rmdir junction",
        &fsx::rmdir(&p("junction")),
        group,
        &home.path,
    );
    let mut out = Vec::new();
    tree(Path::new(&dir), Path::new(&dir), &mut out);
    // The probe also made a file link and a directory link, which need a right this
    // machine does not give; everything else must be as recorded.
    let want: Vec<String> = strings(&group["entries"]["after"])
        .into_iter()
        .filter(|item| !item.starts_with("dlink") && !item.starts_with("flink"))
        .collect();
    assert_eq!(out, want);
}

#[test]
fn rm_removes_a_junction_without_touching_its_target() {
    let probe = probe("node-fs-probe.json");
    let group = group(&probe, "rm-links");
    let home = TempDir::new("parity-rm-links");
    let dir = home.sub("rm-links");
    let p = |name: &str| format!("{dir}\\{name}");
    std::fs::create_dir(p("outside")).unwrap();
    std::fs::write(p("outside\\keep.txt"), "KEEP").unwrap();
    std::fs::create_dir(p("d")).unwrap();
    std::fs::write(p("d\\a.txt"), "a").unwrap();
    junction(&p("d\\junction"), &p("outside"));
    check(
        "rm dir with junction",
        &fsx::rm_recursive(&p("d")),
        group,
        &home.path,
    );
    let mut out = Vec::new();
    tree(Path::new(&dir), Path::new(&dir), &mut out);
    let want: Vec<String> = strings(&group["entries"]["after"])
        .into_iter()
        .filter(|item| !item.starts_with("d\\flink"))
        .collect();
    assert_eq!(out, want);
    assert_eq!(
        std::fs::read_to_string(p("outside\\keep.txt")).unwrap(),
        "KEEP"
    );
}

#[test]
fn long_paths_match_node() {
    let probe = probe("node-fs-probe.json");
    let group = group(&probe, "long");
    let home = TempDir::new("parity-long");
    let mut deep = home.sub("long");
    for level in 0..48 {
        deep = format!("{deep}\\level-{level}-padding-padding");
    }
    let file = format!("{deep}\\leaf.txt");
    assert!(
        file.len() as u64 >= entry(group, "path length")["value"].as_u64().unwrap(),
        "past MAX_PATH"
    );
    fsx::mkdir_recursive(&deep).unwrap();
    fsx::write_file(&file, "LONG").unwrap();
    // Created exclusively, as a staged file is: past MAX_PATH too.
    let exists = fsx::write_file_exclusive(&file, "OTHER").unwrap_err();
    assert_eq!((exists.code, exists.syscall), ("EEXIST", "open"));
    fsx::unlink(&file).unwrap();
    fsx::write_file_exclusive(&file, "NEW").unwrap();
    fsx::write_file(&file, "LONG").unwrap();
    assert_eq!(fsx::read_file(&file).unwrap(), "LONG");
    assert_eq!(fsx::stat(&file).unwrap().len(), 4);
    fsx::unlink(&file).unwrap();
    let mut current = deep.as_str();
    for _ in 0..48 {
        fsx::rmdir(current).unwrap();
        current = &current[..current.rfind('\\').unwrap()];
    }
    check_tree(group, &home.sub("long"));
}

#[test]
fn names_with_a_trailing_dot_or_space_match_node() {
    let probe = probe("node-fs-probe.json");
    let group = group(&probe, "names");
    let home = TempDir::new("parity-names");
    let dir = home.sub("names");
    let p = |name: &str| format!("{dir}\\{name}");
    // Written through the crate, which spells the path for the system as Node does,
    // so that the dot and the space stay part of the name.
    let names = || fsx::read_dir_names(&dir).unwrap();
    fsx::write_file(&p("dot."), "D").unwrap();
    assert_eq!(names(), strings(&entry(group, "trailing dot")["value"]));
    fsx::write_file(&p("space "), "S").unwrap();
    assert_eq!(names(), strings(&entry(group, "trailing space")["value"]));
    fsx::write_file(&p("plain"), "P").unwrap();
    assert_eq!(
        fsx::exists(&p("plain.")),
        entry(group, "stat with trailing dot")["value"]
            .as_bool()
            .unwrap()
    );
    fsx::write_file(&p("😀 中文.txt"), "U").unwrap();
    assert_eq!(
        names(),
        strings(&entry(group, "emoji and chinese")["value"])
    );
    fsx::rename(&p("😀 中文.txt"), &p("renamed.")).unwrap();
    assert_eq!(
        names(),
        strings(&entry(group, "rename onto trailing dot")["value"])
    );
    check_tree(group, &dir);
}

#[test]
fn invalid_utf8_is_decoded_as_node_decodes_it() {
    let probe = probe("node-fs-probe.json");
    let group = group(&probe, "utf8");
    let home = TempDir::new("parity-utf8");
    for item in group["entries"]["entries"].as_array().unwrap() {
        let seq: Vec<u8> = item["seq"]
            .as_array()
            .unwrap()
            .iter()
            .map(|byte| byte.as_u64().unwrap() as u8)
            .collect();
        let file = format!("{}\\bytes.bin", home.path);
        std::fs::write(&file, &seq).unwrap();
        let text = fsx::read_file(&file).unwrap();
        assert_eq!(text, item["text"].as_str().unwrap(), "bytes {seq:?}");
        assert_eq!(
            text.encode_utf16().count() as u64,
            item["length"].as_u64().unwrap(),
            "bytes {seq:?}"
        );
    }
}

#[test]
fn locked_files_fail_like_node() {
    let probe = probe("node-fs-probe.json");
    let group = group(&probe, "locked");
    let home = TempDir::new("parity-locked");
    let dir = home.sub("locked");
    let file = format!("{dir}\\locked.txt");
    std::fs::write(&file, "LOCKED").unwrap();
    // Held without sharing, as the probe's PowerShell held it.
    let hold = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&file)
        .unwrap();
    let readable = readable_while_held(&file);
    if readable {
        assert_eq!(fsx::read_file(&file).unwrap(), "LOCKED");
    } else {
        check("readFile", &fsx::read_file(&file), group, &home.path);
        check(
            "copyFile from locked",
            &fsx::copy_file(&file, &format!("{dir}\\copy.txt")),
            group,
            &home.path,
        );
    }
    check(
        "writeFile",
        &fsx::write_file(&file, "NEW"),
        group,
        &home.path,
    );
    check("unlink", &fsx::unlink(&file), group, &home.path);
    check(
        "rename away",
        &fsx::rename(&file, &format!("{dir}\\moved.txt")),
        group,
        &home.path,
    );
    assert_eq!(
        fsx::stat(&file).unwrap().len(),
        entry(group, "stat locked")["value"].as_u64().unwrap()
    );
    check("rm dir", &fsx::rm_recursive(&dir), group, &home.path);
    check_tree_held(group, &dir, readable);
    drop(hold);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "LOCKED");
}

#[test]
fn copyfile_keeps_the_modification_time_like_node() {
    use std::time::{Duration, SystemTime};
    let probe = probe("node-fs-probe.json");
    let group = group(&probe, "copy-time");
    let home = TempDir::new("parity-copy-time");
    let source = format!("{}\\src.txt", home.path);
    let target = format!("{}\\dst.txt", home.path);
    fsx::write_file(&source, "X").unwrap();
    let past = SystemTime::now() - Duration::from_secs(3 * 24 * 3600);
    let file = std::fs::File::options().write(true).open(&source).unwrap();
    file.set_times(
        std::fs::FileTimes::new()
            .set_accessed(past)
            .set_modified(past),
    )
    .unwrap();
    drop(file);
    fsx::copy_file(&source, &target).unwrap();
    let same = fsx::stat(&source).unwrap().modified().unwrap()
        == fsx::stat(&target).unwrap().modified().unwrap();
    assert_eq!(same, entry(group, "mtime copied")["value"] == "same");
}

#[test]
fn trim_matches_javascript() {
    let probe = probe("node-fs-probe.json");
    for item in group(&probe, "trim")["entries"]["entries"]
        .as_array()
        .unwrap()
    {
        let point = u32::from_str_radix(item["cp"].as_str().unwrap(), 16).unwrap();
        let character = char::from_u32(point).unwrap();
        let text = format!("{character}x{character}");
        assert_eq!(
            magicpot_host::js::trim(&text) == "x",
            item["trimmed"].as_bool().unwrap(),
            "U+{:04X}",
            point
        );
    }
}

#[test]
fn sort_and_stringify_match_javascript() {
    use magicpot_host::js::WStr;
    let probe = probe("node-fs-probe.json");
    let sorted: Vec<WStr> = group(&probe, "sort")["entries"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| {
            char::from_u32(u32::from_str_radix(item.as_str().unwrap(), 16).unwrap())
                .unwrap()
                .encode_utf16(&mut [0u16; 2])
                .to_vec()
        })
        .collect();
    let mut shuffled = sorted.clone();
    shuffled.reverse();
    magicpot_host::js::sort_utf16(&mut shuffled);
    assert_eq!(shuffled, sorted, "sorted by UTF-16 code unit");
    // The keys the probe stringified, in its order: quotes, a backslash, control
    // characters, DEL, a line separator, an emoji and non-ASCII letters.
    // Quotes, a backslash, control characters, DEL, a line separator, an emoji and
    // non-ASCII letters, spelled as `JSON.stringify` spells them; and the index,
    // which sorts them.
    let outputs = strings(&group(&probe, "stringify")["entries"]["entries"]);
    let recorded: Value = serde_json::from_str(&outputs[0]).unwrap();
    let keys: Vec<WStr> = strings(&recorded["keys"])
        .iter()
        .map(|key| key.encode_utf16().collect())
        .collect();
    assert_eq!(
        magicpot_host::js::stringify_keys_in_order(&keys),
        outputs[0]
    );
    assert_eq!(magicpot_host::js::stringify_keys_in_order(&[]), outputs[1]);
    let mut sorted = keys.clone();
    magicpot_host::js::sort_utf16(&mut sorted);
    let expected = magicpot_host::js::stringify_keys_in_order(&sorted);
    let mut reversed = keys;
    reversed.reverse();
    assert_eq!(magicpot_host::js::stringify_keys(&reversed), expected);
}

#[test]
fn json_parse_accepts_what_javascript_accepts() {
    let probe = probe("node-fs-probe.json");
    for item in group(&probe, "json")["entries"]["entries"]
        .as_array()
        .unwrap()
    {
        // No file at all is not JSON either.
        let parsed = item["text"]
            .as_str()
            .and_then(magicpot_host::js::json_parse);
        assert_eq!(
            parsed.is_some(),
            item["ok"].as_bool().unwrap(),
            "json {:?}",
            item["text"]
        );
    }
}

/// `readBundledQAppMaterializationKeys` on a marker file with each of these texts,
/// or with no file: the legacy method was run on each of them.
#[test]
fn marker_keys_are_kept_like_the_legacy_code() {
    let probe = probe("node-fs-probe.json");
    for item in group(&probe, "json")["entries"]["entries"]
        .as_array()
        .unwrap()
    {
        let kept: Vec<String> = match item["text"].as_str() {
            None => Vec::new(),
            Some(text) => magicpot_host::js::marker_keys(text)
                .iter()
                .map(|units| String::from_utf16_lossy(units))
                .collect(),
        };
        assert_eq!(kept, strings(&item["keys"]), "keys of {:?}", item["text"]);
    }
}

/// `resolveQAppStoragePath` for a key under every spelling of the directory: the
/// key and the base path the legacy function answered, or its `Invalid QApp key`.
#[test]
fn qapp_keys_resolve_like_the_legacy_function() {
    let probe = probe("node-fs-probe.json");
    let entries = group(&probe, "qapp-key")["entries"]["entries"]
        .as_array()
        .unwrap();
    assert!(entries.len() > 500, "{} entries", entries.len());
    for item in entries {
        let base_dir = item["baseDir"].as_str().unwrap();
        let value = item["value"].as_str().unwrap();
        let legacy = item["ok"].as_bool().unwrap();
        let named = format!("{value:?} under {base_dir:?}");
        match (magicpot_host::qapp::resolve_key(base_dir, value), legacy) {
            (Ok((key, base_path)), true) => {
                assert_eq!(key, item["key"].as_str().unwrap(), "key of {named}");
                assert_eq!(
                    base_path,
                    item["basePath"].as_str().unwrap(),
                    "base path of {named}"
                );
            }
            (Err(_), false) => {}
            (got, wanted) => panic!("{named}: valid {wanted}, got {got:?}"),
        }
    }
}

#[test]
fn manifest_source_is_read_like_the_legacy_code() {
    let probe = probe("node-fs-probe.json");
    for item in group(&probe, "source")["entries"]["entries"]
        .as_array()
        .unwrap()
    {
        // As `qapp` asks it for a shipped bundle: the text of its manifest file,
        // or no file.
        let parsed = item["text"]
            .as_str()
            .and_then(|text| magicpot_host::js::json_parse(magicpot_host::js::strip_bom(text)));
        let builtin = match parsed {
            // A file that is missing or does not parse is `builtin`.
            None => true,
            Some(raw) => magicpot_host::js::manifest_source_is_builtin(&raw),
        };
        assert_eq!(
            builtin,
            item["source"] == "builtin",
            "manifest {:?}",
            item["text"]
        );
    }
}

#[test]
fn paths_match_node() {
    let probe = probe("node-path-probe.json");
    for item in probe["results"]["single"].as_array().unwrap() {
        let input = item["input"].as_str().unwrap();
        assert_eq!(
            npath::dirname(input),
            item["dirname"].as_str().unwrap(),
            "dirname of {input:?}"
        );
        assert_eq!(
            npath::basename(input),
            item["basename"].as_str().unwrap(),
            "basename of {input:?}"
        );
        assert_eq!(
            npath::normalize(input),
            item["normalize"].as_str().unwrap(),
            "normalize of {input:?}"
        );
        // `resolve` of a bare drive letter is the working folder on it in Node.
        if input != "C:" {
            assert_eq!(
                npath::resolve(input),
                item["resolve"].as_str().unwrap(),
                "resolve of {input:?}"
            );
            assert_eq!(
                npath::namespaced(input),
                item["namespaced"].as_str().unwrap(),
                "namespaced of {input:?}"
            );
        }
        assert_eq!(
            npath::is_absolute(input),
            item["isAbsolute"].as_bool().unwrap(),
            "absolute {input:?}"
        );
    }
}
