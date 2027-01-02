//! Windows paths as Node's `path.win32` and its `fs` bindings treat them.
//!
//! Every path the application sends is absolute and already normalized; what the
//! services do with it is join names onto it, take its directory, and hand it to the
//! file system. Node's `fs` turns every path into a `\\?\` path first, which is why
//! Node keeps a trailing dot in a file name and reaches paths longer than MAX_PATH:
//! [`namespaced`] does the same before a path reaches the system.
//!
//! The functions follow `lib/internal/path/win32.js` of Node 24 step by step, so
//! they agree with it on the odd spellings too (a bare `C:`, a share root, a
//! `\\?\` prefix). What they leave out cannot be an input here: reserved device
//! names such as `COM1`, a relative path that contains a colon, and suffixes of
//! `basename`.

#[cfg(not(windows))]
compile_error!("magicpot-host mirrors Node's file system behavior on Windows only");

/// A path is absolute as the application produces paths: a drive or share root with its
/// root separator, in the plain or the `\\?\` spelling. `C:dir` and `\dir` are not.
pub fn is_absolute(path: &str) -> bool {
    std::path::Path::new(path).is_absolute()
}

fn is_separator(byte: u8) -> bool {
    byte == b'\\' || byte == b'/'
}

fn is_device_root(byte: u8) -> bool {
    byte.is_ascii_alphabetic()
}

/// The head of a path, as `path.win32` finds it: the device (`C:`, `\\server\share`,
/// `\\?` or `\\.\`) and everything after the root separator. `absolute` is set when
/// that separator is there, or when the path starts with separators that turned out
/// not to be a share's. A share root with nothing after it is a case apart, and
/// `split_head` answers `None` for it.
struct Head<'a> {
    device: &'a str,
    rest: &'a str,
    absolute: bool,
}

/// `\\server\share` and nothing else, in any spelling of the separators.
fn unc_root(server: &str, share: &str) -> String {
    format!("\\\\{server}\\{share}\\")
}

fn split_head(path: &str) -> Option<Head<'_>> {
    let bytes = path.as_bytes();
    if bytes.len() < 2 {
        return Some(Head {
            device: "",
            rest: path,
            absolute: false,
        });
    }
    if is_separator(bytes[0]) {
        if !is_separator(bytes[1]) {
            // A root separator that is not a share's: the path is absolute and the
            // separator itself is dropped, as `normalize` and `resolve` both do.
            return Some(Head {
                device: "",
                rest: &path[1..],
                absolute: true,
            });
        }
        // Two separators: a share, a `\\?\` or `\\.\` device, or nothing that matches.
        let after_prefix = &path[2..];
        let Some(server_end) = after_prefix.find(['\\', '/']) else {
            return Some(Head {
                device: "",
                rest: path,
                absolute: true,
            });
        };
        let server = &after_prefix[..server_end];
        let after_server = &after_prefix[server_end + 1..];
        let separators = after_server.len() - after_server.trim_start_matches(['\\', '/']).len();
        let share_text = &after_server[separators..];
        if server.is_empty() || share_text.is_empty() {
            return Some(Head {
                device: "",
                rest: path,
                absolute: true,
            });
        }
        let share_end = share_text.find(['\\', '/']).unwrap_or(share_text.len());
        let share = &share_text[..share_end];
        if server == "." || server == "?" {
            // `\\?` and `\\.\`: a device of three characters, the root separator after it.
            return Some(Head {
                device: &path[..3],
                rest: &path[4..],
                absolute: true,
            });
        }
        if share_end == share_text.len() {
            // The share root and nothing more.
            return None;
        }
        let device_end = 2 + server.len() + 1 + separators + share.len();
        return Some(Head {
            device: &path[..device_end],
            rest: &path[device_end..],
            absolute: true,
        });
    }
    if is_device_root(bytes[0]) && bytes[1] == b':' {
        let absolute = bytes.len() > 2 && is_separator(bytes[2]);
        return Some(Head {
            device: &path[..2],
            rest: if absolute { &path[3..] } else { &path[2..] },
            absolute,
        });
    }
    Some(Head {
        device: "",
        rest: path,
        absolute: false,
    })
}

/// `normalizeString`: `.` and `..` resolved (a `..` with nothing above it is kept or
/// dropped as `allowAboveRoot` says), repeated separators collapsed, a trailing
/// separator dropped. Lengths are counted in UTF-16 units as in Node, which only
/// matters for where a `..` cuts.
fn normalize_string(path: &str, allow_above_root: bool) -> String {
    let mut res = String::new();
    let mut res_units = 0usize;
    let mut last_segment_units = 0usize;
    let mut last_slash: isize = -1;
    let mut dots: isize = 0;
    let bytes = path.as_bytes();
    let mut code = 0u8;
    let mut index = 0usize;
    while index <= bytes.len() {
        if index < bytes.len() {
            code = bytes[index];
        } else if is_separator(code) {
            break;
        } else {
            code = b'/';
        }
        if is_separator(code) {
            if last_slash == index as isize - 1 || dots == 1 {
                // Nothing to do.
            } else if dots == 2 {
                let is_double_dot =
                    res_units >= 2 && last_segment_units == 2 && res.ends_with("..");
                if !is_double_dot {
                    if res_units > 2 {
                        let cut = res_units as isize - last_segment_units as isize - 1;
                        if cut == -1 {
                            res.clear();
                            res_units = 0;
                            last_segment_units = 0;
                        } else {
                            res.truncate(char_boundary_before(&res, cut as usize));
                            res_units = res.encode_utf16().count();
                            let last_separator =
                                res.rfind('\\').map_or(-1, |position| position as isize);
                            last_segment_units = (res_units as isize - 1 - last_separator) as usize;
                        }
                        last_slash = index as isize;
                        dots = 0;
                        index += 1;
                        continue;
                    } else if !res.is_empty() {
                        res.clear();
                        res_units = 0;
                        last_segment_units = 0;
                        last_slash = index as isize;
                        dots = 0;
                        index += 1;
                        continue;
                    }
                }
                if allow_above_root {
                    if res_units > 0 {
                        res.push('\\');
                    }
                    res.push_str("..");
                    last_segment_units = 2;
                    res_units = res.encode_utf16().count();
                }
            } else {
                let segment = &path[(last_slash + 1) as usize..index];
                if res_units > 0 {
                    res.push('\\');
                }
                res.push_str(segment);
                last_segment_units = segment.encode_utf16().count();
                res_units = res.encode_utf16().count();
            }
            last_slash = index as isize;
            dots = 0;
        } else if code == b'.' && dots != -1 {
            dots += 1;
        } else {
            dots = -1;
        }
        index += 1;
    }
    res
}

/// The byte index in `text` of the UTF-16 unit with the number `units`.
fn char_boundary_before(text: &str, units: usize) -> usize {
    let mut seen = 0;
    for (index, character) in text.char_indices() {
        if seen >= units {
            return index;
        }
        seen += character.len_utf16();
    }
    text.len()
}

/// `path.win32.normalize`: the device as it was spelled, then the rest with `.` and
/// `..` resolved and separators made `\`. A trailing separator stays; a share root
/// gets one; a path that comes out empty is `.`.
pub fn normalize(path: &str) -> String {
    if path.is_empty() {
        return ".".to_string();
    }
    let bytes = path.as_bytes();
    if bytes.len() == 1 {
        return if is_separator(bytes[0]) {
            "\\".to_string()
        } else {
            path.to_string()
        };
    }
    let Some(head) = split_head(path) else {
        // A share root: given back with a separator behind it.
        let trimmed = path.trim_start_matches(['\\', '/']);
        let server_end = trimmed.find(['\\', '/']).unwrap_or(trimmed.len());
        return unc_root(
            &trimmed[..server_end],
            trimmed[server_end..].trim_start_matches(['\\', '/']),
        );
    };
    let mut tail = if head.rest.is_empty() {
        String::new()
    } else {
        normalize_string(head.rest, !head.absolute)
    };
    if tail.is_empty() && !head.absolute {
        tail.push('.');
    }
    if !tail.is_empty() && is_separator(bytes[bytes.len() - 1]) {
        tail.push('\\');
    }
    assembled(head, tail)
}

/// How `normalize` and `resolve` put a path back together: the root separator
/// stands between the device and the rest whenever the path is absolute, and
/// alone in front when there is no device.
fn assembled(head: Head<'_>, tail: String) -> String {
    if head.device.is_empty() {
        if head.absolute {
            format!("\\{tail}")
        } else {
            tail
        }
    } else if head.absolute {
        format!("{}\\{tail}", head.device)
    } else {
        format!("{}{tail}", head.device)
    }
}

/// `path.win32.resolve` of a path that is already absolute: as `normalize`, with
/// the root separator behind the device and without a trailing one.
pub fn resolve(path: &str) -> String {
    let Some(head) = split_head(path) else {
        return normalize(path);
    };
    let tail = if head.rest.is_empty() {
        String::new()
    } else {
        normalize_string(head.rest, false)
    };
    assembled(head, tail)
}

/// `path.win32.join`: the parts that are not empty joined with `\`, then normalized.
pub fn join(parts: &[&str]) -> String {
    normalize(
        &parts
            .iter()
            .filter(|part| !part.is_empty())
            .cloned()
            .collect::<Vec<_>>()
            .join("\\"),
    )
}

/// `path.win32.dirname` of a path: everything up to the last separator, the root
/// alone when nothing is above it, `.` when there is neither.
pub fn dirname(path: &str) -> String {
    let bytes = path.as_bytes();
    let len = bytes.len();
    if len == 0 {
        return ".".to_string();
    }
    if len == 1 {
        return if is_separator(bytes[0]) {
            path.to_string()
        } else {
            ".".to_string()
        };
    }
    let mut root_end: isize = -1;
    let mut offset = 0;
    if is_separator(bytes[0]) {
        root_end = 1;
        offset = 1;
        if is_separator(bytes[1]) {
            // Match `\\server\share\` as the root.
            let mut j = 2;
            let server_start = j;
            while j < len && !is_separator(bytes[j]) {
                j += 1;
            }
            if j < len && j != server_start {
                let share_start = j;
                while j < len && is_separator(bytes[j]) {
                    j += 1;
                }
                if j < len && j != share_start {
                    let share_text = j;
                    while j < len && !is_separator(bytes[j]) {
                        j += 1;
                    }
                    if j == len {
                        return path.to_string();
                    }
                    if j != share_text {
                        root_end = j as isize + 1;
                        offset = j + 1;
                    }
                }
            }
        }
    } else if is_device_root(bytes[0]) && bytes[1] == b':' {
        root_end = if len > 2 && is_separator(bytes[2]) {
            3
        } else {
            2
        };
        offset = root_end as usize;
    }
    let mut end: isize = -1;
    let mut matched_slash = true;
    let mut index = len;
    while index > offset {
        index -= 1;
        if is_separator(bytes[index]) {
            if !matched_slash {
                end = index as isize;
                break;
            }
        } else {
            matched_slash = false;
        }
    }
    if end == -1 {
        if root_end == -1 {
            return ".".to_string();
        }
        end = root_end;
    }
    path[..end as usize].to_string()
}

/// `path.win32.basename` of a path: the last segment, or nothing when there is none.
pub fn basename(path: &str) -> String {
    let bytes = path.as_bytes();
    let len = bytes.len();
    let mut start = 0;
    if len >= 2 && is_device_root(bytes[0]) && bytes[1] == b':' {
        start = 2;
    }
    let mut end: isize = -1;
    let mut matched_slash = true;
    let mut index = len;
    while index > start {
        index -= 1;
        if is_separator(bytes[index]) {
            if !matched_slash {
                start = index + 1;
                break;
            }
        } else if end == -1 {
            matched_slash = false;
            end = index as isize + 1;
        }
    }
    if end == -1 {
        return String::new();
    }
    path[start..end as usize].to_string()
}

/// `path.win32.toNamespacedPath` of an absolute path: `\\?\C:\dir` or
/// `\\?\UNC\server\share\dir`, without a trailing separator. The spelling every Node
/// `fs` call hands to the system, where Win32 neither strips trailing dots and spaces
/// nor resolves `.` and `..`, and where paths have no length limit.
pub fn namespaced(path: &str) -> String {
    if path.is_empty() {
        return String::new();
    }
    let resolved = resolve(path);
    let bytes = resolved.as_bytes();
    if bytes.len() <= 2 {
        return path.to_string();
    }
    if bytes[0] == b'\\' && bytes[1] == b'\\' {
        if bytes[2] != b'?' && bytes[2] != b'.' {
            return format!("\\\\?\\UNC\\{}", &resolved[2..]);
        }
    } else if is_device_root(bytes[0]) && bytes[1] == b':' && bytes[2] == b'\\' {
        return format!("\\\\?\\{resolved}");
    }
    resolved
}

/// Replaces every one of `chars` with `_`: the "safe name" of an id, category or name.
pub fn safe_name(value: &str) -> String {
    value
        .chars()
        .map(|c| {
            if matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '_'
            } else {
                c
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_like_node() {
        assert_eq!(normalize(r"C:\a\b"), r"C:\a\b");
        assert_eq!(normalize(r"C:\a\..\b"), r"C:\b");
        assert_eq!(normalize(r"C:\a\.\\b\"), r"C:\a\b\");
        assert_eq!(normalize(r"C:\..\x"), r"C:\x");
        assert_eq!(normalize("C:/a/b"), r"C:\a\b");
        assert_eq!(normalize(r"C:\"), r"C:\");
        assert_eq!(normalize(r"\\srv\share\a\..\b\"), r"\\srv\share\b\");
        assert_eq!(normalize(r"\\srv\share"), r"\\srv\share\");
        assert_eq!(normalize(r"\\srv/share"), r"\\srv\share\");
        assert_eq!(normalize(r"C:"), r"C:.");
        assert_eq!(normalize(r"\\?\C:\a\..\b"), r"\\?\C:\b");
        assert_eq!(normalize(r"\\.\C:\a\..\b\"), r"\\.\C:\b\");
        assert_eq!(normalize(r"\\srv\share\a\.."), r"\\srv\share\");
        assert_eq!(normalize(""), ".");
        assert_eq!(normalize("a\\.."), ".");
        assert_eq!(normalize("a\\b\\..\\..\\.."), "..");
    }

    #[test]
    fn resolves_joins_and_namespaces_like_node() {
        assert_eq!(resolve(r"C:\a\b\"), r"C:\a\b");
        assert_eq!(resolve(r"C:\a\..\b\"), r"C:\b");
        assert_eq!(resolve(r"\\srv\share"), r"\\srv\share\");
        assert_eq!(resolve(r"\\srv\share\a\.."), r"\\srv\share\");
        assert_eq!(resolve(r"\\?\C:\"), r"\\?\C:");
        assert_eq!(resolve(r"C:/a/b"), r"C:\a\b");
        assert_eq!(normalize(r"\a\b"), r"\a\b");
        assert_eq!(
            join(&[r"C:\a\skills", "..", "x.skill.json"]),
            r"C:\a\x.skill.json"
        );
        assert_eq!(join(&[r"C:\a\", r"\x"]), r"C:\a\x");
        assert_eq!(join(&[r"C:\a\", ""]), r"C:\a\");
        assert_eq!(namespaced(r"C:\a\b\"), r"\\?\C:\a\b");
        assert_eq!(namespaced(r"C:\"), r"\\?\C:\");
        assert_eq!(namespaced(r"\\srv\share\a\.."), r"\\?\UNC\srv\share\");
        assert_eq!(namespaced(r"\\srv\share\"), r"\\?\UNC\srv\share\");
        assert_eq!(namespaced(r"\\?\C:\a\.."), r"\\?\C:");
        assert_eq!(namespaced(r"\\?\C:\"), r"\\?\C:");
        assert_eq!(namespaced(r"C:\a\b"), r"\\?\C:\a\b");
    }

    #[test]
    fn takes_directory_and_base_name_like_node() {
        assert_eq!(dirname(r"C:\a\b"), r"C:\a");
        assert_eq!(dirname(r"C:\a"), r"C:\");
        assert_eq!(dirname(r"C:\"), r"C:\");
        assert_eq!(dirname(r"\\srv\share\a"), r"\\srv\share\");
        assert_eq!(dirname(r"\\srv\share"), r"\\srv\share");
        assert_eq!(dirname(r"\\srv\share\"), r"\\srv\share\");
        assert_eq!(dirname(r"\\?\C:\a\b"), r"\\?\C:\a");
        assert_eq!(dirname(r"\\?\C:\"), r"\\?\C:\");
        assert_eq!(dirname(r"C:"), r"C:");
        assert_eq!(dirname(""), ".");
        assert_eq!(dirname(r"C:\a\b\"), r"C:\a");
        assert_eq!(basename(r"C:\a\b.json"), "b.json");
        assert_eq!(basename(r"C:\a\"), "a");
        assert_eq!(basename(r"C:\"), "");
        assert_eq!(basename(r"C:"), "");
        assert_eq!(basename(r"\\srv\share"), "share");
        assert_eq!(basename(r"\\srv\share\"), "share");
        assert_eq!(basename(r"\\?\C:\a\b"), "b");
        assert_eq!(basename(r"\\?\C:\"), "C:");
        assert_eq!(basename(r"C:\a\b\"), "b");
        assert_eq!(basename(r"C:\ünï\😀.json"), "😀.json");
    }

    /// Folders in Chinese right under the drive root, with a space and an emoji beside:
    /// every cut is at a separator or after an ASCII prefix, never inside a character.
    #[test]
    fn chinese_folders_right_under_the_drive_root() {
        assert_eq!(
            normalize(r"C:\中文 目录\子目录\..\中😀.json"),
            r"C:\中文 目录\中😀.json"
        );
        assert_eq!(dirname(r"C:\中文 目录\中😀.json"), r"C:\中文 目录");
        assert_eq!(dirname(r"C:\中文"), r"C:\");
        assert_eq!(basename(r"C:\中文 目录\中😀.json"), "中😀.json");
        assert_eq!(basename(r"C:\中文"), "中文");
        assert_eq!(join(&[r"C:\中文", "中英 mixed"]), r"C:\中文\中英 mixed");
        assert_eq!(namespaced(r"C:\中文\中😀.json"), r"\\?\C:\中文\中😀.json");
        assert_eq!(namespaced(r"\\srv\共享\中文"), r"\\?\UNC\srv\共享\中文");
        assert_eq!(safe_name("中文名:bad?*"), "中文名_bad__");
        assert!(is_absolute(r"C:\中文"));
        assert!(!is_absolute(r"中文\a"));
    }
}
