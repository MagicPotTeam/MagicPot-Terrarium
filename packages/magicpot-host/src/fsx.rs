//! File operations that do what Node's `fs.promises` does on Windows, and fail the
//! way it does: the same calls in the same order, the same retries for read-only files
//! and directories, and an error carrying Node's own names (`code`, `syscall`, `path`,
//! `dest`) for the application to rebuild the error the legacy code would have thrown.
//!
//! Paths are always handed to the system in the `\\?\` spelling Node uses (see
//! `npath::namespaced`); errors name the path as the caller did.

use std::fs::{self, File, Metadata};
use std::io::{Read, Write};
use std::os::windows::fs::MetadataExt;

use crate::npath;

/// A failed operation as Node reports it. `dest` is set for rename and copy only.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IoError {
    pub code: &'static str,
    pub syscall: &'static str,
    pub path: String,
    pub dest: Option<String>,
}

pub type Result<T> = std::result::Result<T, IoError>;

impl IoError {
    fn at(syscall: &'static str, raw: Option<i32>, path: impl Into<String>) -> IoError {
        IoError {
            code: uv_code(raw),
            syscall,
            path: path.into(),
            dest: None,
        }
    }

    /// A failure of the handle after the open, which Node reports without a path.
    pub(crate) fn bare(syscall: &'static str, raw: Option<i32>) -> IoError {
        IoError {
            code: uv_code(raw),
            syscall,
            path: String::new(),
            dest: None,
        }
    }

    fn from_to(
        syscall: &'static str,
        raw: Option<i32>,
        path: impl Into<String>,
        dest: impl Into<String>,
    ) -> IoError {
        IoError {
            code: uv_code(raw),
            syscall,
            path: path.into(),
            dest: Some(dest.into()),
        }
    }

    fn with_code(mut self, code: &'static str) -> IoError {
        self.code = code;
        self
    }
}

impl std::fmt::Display for IoError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match &self.dest {
            Some(dest) => write!(
                f,
                "{}: {} '{}' -> '{}'",
                self.code, self.syscall, self.path, dest
            ),
            None if self.path.is_empty() => write!(f, "{}: {}", self.code, self.syscall),
            None => write!(f, "{}: {} '{}'", self.code, self.syscall, self.path),
        }
    }
}

// Called directly where the standard library does something else than Node's
// library (libuv) does: opening for writing and renaming.
#[link(name = "kernel32")]
extern "system" {
    fn CreateFileW(
        name: *const u16,
        access: u32,
        share: u32,
        security: *mut std::ffi::c_void,
        disposition: u32,
        flags: u32,
        template: *mut std::ffi::c_void,
    ) -> *mut std::ffi::c_void;
    fn MoveFileExW(existing: *const u16, new: *const u16, flags: u32) -> i32;
    fn GetLastError() -> u32;
}
#[repr(C)]
struct FileTime {
    low: u32,
    high: u32,
}

impl FileTime {
    fn as_u64(&self) -> u64 {
        (u64::from(self.high) << 32) | u64::from(self.low)
    }
}

/// `BY_HANDLE_FILE_INFORMATION`: what libuv fills Node's `stat` and `lstat` from.
#[repr(C)]
struct HandleInformation {
    attributes: u32,
    creation_time: FileTime,
    last_access_time: FileTime,
    last_write_time: FileTime,
    volume: u32,
    size_high: u32,
    size_low: u32,
    links: u32,
    index_high: u32,
    index_low: u32,
}

/// `FILE_ATTRIBUTE_TAG_INFO`: the attributes and the reparse tag of an opened entry.
#[repr(C)]
struct AttributeTagInformation {
    attributes: u32,
    reparse_tag: u32,
}

/// `FILE_BASIC_INFORMATION`: the four times and the attributes, as `FileBasicInfo`
/// gives them. `ChangeTime` is what Node's `lstat` and `stat` report as `ctimeMs`;
/// `CreationTime` is `birthtimeMs`.
#[repr(C)]
struct BasicInformation {
    creation: i64,
    access: i64,
    write: i64,
    change: i64,
    attributes: u32,
}

#[link(name = "kernel32")]
extern "system" {
    fn GetFileInformationByHandle(
        file: *mut std::ffi::c_void,
        information: *mut std::ffi::c_void,
    ) -> i32;
    fn GetFileInformationByHandleEx(
        file: *mut std::ffi::c_void,
        class: i32,
        information: *mut std::ffi::c_void,
        size: u32,
    ) -> i32;
}

const FILE_BASIC_INFO: i32 = 0;
const FILE_ATTRIBUTE_TAG_INFO: i32 = 9;
const FILE_READ_ATTRIBUTES: u32 = 0x80;
const OPEN_EXISTING: u32 = 3;
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
/// The bit of a reparse tag that says it stands for another name: a symbolic link
/// or a directory junction, the two libuv reports as links.
const REPARSE_TAG_NAME_SURROGATE: u32 = 0x2000_0000;

/// The path for the system, in the spelling Node uses, ended as the system wants it.
fn wide_path(path: &str) -> Vec<u16> {
    ns(path).encode_utf16().chain(std::iter::once(0)).collect()
}

// Windows error numbers the operations look at themselves.
const INVALID_FUNCTION: i32 = 1;
const FILE_NOT_FOUND: i32 = 2;
const PATH_NOT_FOUND: i32 = 3;
const ACCESS_DENIED: i32 = 5;
const INVALID_HANDLE: i32 = 6;
const INVALID_NAME: i32 = 123;
const FILE_EXISTS: i32 = 80;
const ALREADY_EXISTS: i32 = 183;
const ERROR_DIRECTORY: i32 = 267;
const DIR_NOT_EMPTY: i32 = 145;
const SHARING_VIOLATION: i32 = 32;

const FILE_ATTRIBUTE_READONLY: u32 = 0x1;
const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x10;
const FILE_ATTRIBUTE_DEVICE: u32 = 0x40;
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
const FILE_ATTRIBUTE_NORMAL: u32 = 0x80;
const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
const FILE_SHARE_READ: u32 = 0x1;
const FILE_SHARE_WRITE: u32 = 0x2;
const FILE_SHARE_DELETE: u32 = 0x4;

const ENOENT: &str = "ENOENT";
const EEXIST: &str = "EEXIST";
const EPERM: &str = "EPERM";
const ENOTDIR: &str = "ENOTDIR";
const EISDIR: &str = "EISDIR";
const EINVAL: &str = "EINVAL";
const EACCES: &str = "EACCES";
const ENOSPC: &str = "ENOSPC";
const ENOTEMPTY: &str = "ENOTEMPTY";

/// libuv's `uv_translate_sys_error`: a Windows error number to the errno name Node
/// puts in `code`. What the table does not know is `UNKNOWN`, as in Node.
pub(crate) fn uv_code(raw: Option<i32>) -> &'static str {
    let code = match raw {
        Some(code) => code,
        None => return "UNKNOWN",
    };
    match code {
        10013 | 740 | 1920 => "EACCES",
        1227 | 10048 => "EADDRINUSE",
        10049 => "EADDRNOTAVAIL",
        10050 | 10093 => "ENETDOWN",
        10047 => "EAFNOSUPPORT",
        10035 | 232 => "EAGAIN",
        10037 => "EALREADY",
        1004 | INVALID_HANDLE => "EBADF",
        33 | 231 | SHARING_VIOLATION => "EBUSY",
        995 | 10004 => "ECANCELED",
        1113 => "ECHARSET",
        1236 | 10053 => "ECONNABORTED",
        1225 | 10061 => "ECONNREFUSED",
        64 | 10054 => "ECONNRESET",
        ALREADY_EXISTS | FILE_EXISTS => "EEXIST",
        998 | 10014 => "EFAULT",
        1232 | 10065 => "EHOSTUNREACH",
        122 | 13 | 87 | 1464 | 10022 | 10046 => "EINVAL",
        1102 | 1111 | 23 | 1166 | 1165 | 1393 | 1129 | 1101 | 31 | 1106 | 1117 | 1104 | 205
        | 110 | 1103 | 156 => "EIO",
        10056 => "EISCONN",
        1921 => "ELOOP",
        4 | 10024 => "EMFILE",
        10040 => "EMSGSIZE",
        111 | 206 => "ENAMETOOLONG",
        1231 | 10051 => "ENETUNREACH",
        10055 => "ENOBUFS",
        161 | ERROR_DIRECTORY | 203 | FILE_NOT_FOUND | INVALID_NAME | 15 | 4392 | 126
        | PATH_NOT_FOUND | 11001 | 11004 => "ENOENT",
        8 | 14 => "ENOMEM",
        82 | 112 | 277 | 1100 | 39 => "ENOSPC",
        2250 | 10057 => "ENOTCONN",
        DIR_NOT_EMPTY => "ENOTEMPTY",
        10038 => "ENOTSOCK",
        50 => "ENOTSUP",
        109 => "EOF",
        ACCESS_DENIED | 1314 => "EPERM",
        230 | 233 | 10058 => "EPIPE",
        10043 => "EPROTONOSUPPORT",
        19 => "EROFS",
        121 | 10060 => "ETIMEDOUT",
        17 => "EXDEV",
        INVALID_FUNCTION => "EISDIR",
        208 => "E2BIG",
        10044 => "ESOCKTNOSUPPORT",
        193 => "EFTYPE",
        _ => "UNKNOWN",
    }
}

/// The Windows error number of an error of the standard library, when it has one.
pub(crate) fn raw_of(error: &std::io::Error) -> Option<i32> {
    error.raw_os_error()
}

fn ns(path: &str) -> String {
    npath::namespaced(path)
}

/// One entry of a directory, typed as Node's `Dirent` types it from the directory
/// listing alone: a reparse point of any kind is a link, neither file nor directory.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Dirent {
    pub name: String,
    kind: Kind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    File,
    Dir,
    Link,
    Other,
}

impl Dirent {
    pub fn is_file(&self) -> bool {
        self.kind == Kind::File
    }

    pub fn is_dir(&self) -> bool {
        self.kind == Kind::Dir
    }

    pub fn is_link(&self) -> bool {
        self.kind == Kind::Link
    }
}

fn kind_of(attributes: u32) -> Kind {
    if attributes & FILE_ATTRIBUTE_DEVICE != 0 {
        Kind::Other
    } else if attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        Kind::Link
    } else if attributes & FILE_ATTRIBUTE_DIRECTORY != 0 {
        Kind::Dir
    } else {
        Kind::File
    }
}

/// The legacy `exists`: `stat` following links succeeds for any kind of entry.
pub fn exists(path: &str) -> bool {
    fs::metadata(ns(path)).is_ok()
}

/// `stat(path).then((stat) => stat.isDirectory())`: following links.
pub fn stat_is_dir(path: &str) -> Option<bool> {
    fs::metadata(ns(path)).ok().map(|meta| meta.is_dir())
}

/// `lstat(path).isDirectory()`: the entry itself, a link is not a directory.
pub fn lstat(path: &str) -> Result<Metadata> {
    fs::symlink_metadata(ns(path)).map_err(|error| IoError::at("lstat", raw_of(&error), path))
}

/// `fs.stat(path)`: following links.
pub fn stat(path: &str) -> Result<Metadata> {
    fs::metadata(ns(path)).map_err(|error| IoError::at("stat", raw_of(&error), path))
}

/// `fs.readdir(path, { withFileTypes: true })` in the order the system lists.
pub fn read_dir(path: &str) -> Result<Vec<Dirent>> {
    let entries = fs::read_dir(ns(path)).map_err(|error| {
        let raw = raw_of(&error);
        IoError::at("scandir", raw, path).with_code(if raw == Some(ERROR_DIRECTORY) {
            ENOTDIR
        } else {
            uv_code(raw)
        })
    })?;
    let mut dirents = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| IoError::at("scandir", raw_of(&error), path))?;
        let attributes = entry
            .metadata()
            .map_err(|error| IoError::at("scandir", raw_of(&error), path))?
            .file_attributes();
        dirents.push(Dirent {
            name: entry.file_name().to_string_lossy().into_owned(),
            kind: kind_of(attributes),
        });
    }
    Ok(dirents)
}

/// `fs.readdir(path)` in the order the system lists.
pub fn read_dir_names(path: &str) -> Result<Vec<String>> {
    Ok(read_dir(path)?
        .into_iter()
        .map(|dirent| dirent.name)
        .collect())
}

/// `fs.opendir(dir, { bufferSize: 1 })` read up to `limit` names: the names in the
/// order the system lists them, and whether more were left.
pub fn opendir_names(path: &str, limit: usize) -> Result<(Vec<String>, bool)> {
    let entries = fs::read_dir(ns(path)).map_err(|error| {
        let raw = raw_of(&error);
        IoError::at("opendir", raw, path).with_code(if raw == Some(ERROR_DIRECTORY) {
            ENOTDIR
        } else {
            uv_code(raw)
        })
    })?;
    let mut names = Vec::new();
    for entry in entries {
        if names.len() >= limit {
            return Ok((names, true));
        }
        let entry = entry.map_err(|error| IoError::at("opendir", raw_of(&error), path))?;
        names.push(entry.file_name().to_string_lossy().into_owned());
    }
    Ok((names, false))
}

/// What Node's `lstat` and `handle.stat()` are made of on Windows, where libuv fills
/// both from the handle: the attributes and the reparse tag (what `isFile`,
/// `isDirectory` and `isSymbolicLink` read), the number of links, the file index and
/// volume (`ino`, `dev`), the size, and three times as FILETIME (100 ns since 1601):
/// the write time (`mtimeMs`), the change time (`ctimeMs`: any change to the file or
/// its metadata, so a rewrite with the clock turned back still shows), and the
/// creation time (`birthtimeMs`, which is not `ctimeMs`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Info {
    pub attributes: u32,
    pub reparse_tag: u32,
    pub links: u32,
    pub index: u64,
    pub volume: u32,
    pub size: u64,
    pub write_time: u64,
    pub change_time: u64,
    pub create_time: u64,
}

impl Info {
    /// A reparse point whose tag says it stands for another name: what `lstat`
    /// reports as a symbolic link, neither a file nor a directory.
    pub fn is_link(&self) -> bool {
        self.attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
            && self.reparse_tag & REPARSE_TAG_NAME_SURROGATE != 0
    }

    pub fn is_dir(&self) -> bool {
        !self.is_link() && self.attributes & FILE_ATTRIBUTE_DIRECTORY != 0
    }

    /// Not a link, not a directory, and not a device, which libuv types as a character
    /// special file.
    pub fn is_file(&self) -> bool {
        !self.is_link()
            && self.attributes & FILE_ATTRIBUTE_DIRECTORY == 0
            && self.attributes & FILE_ATTRIBUTE_DEVICE == 0
    }
}

/// The information of an opened entry, as libuv reads it for `stat`.
fn info_of(handle: std::os::windows::io::RawHandle, syscall: &'static str) -> Result<Info> {
    let mut information = HandleInformation {
        attributes: 0,
        creation_time: FileTime { low: 0, high: 0 },
        last_access_time: FileTime { low: 0, high: 0 },
        last_write_time: FileTime { low: 0, high: 0 },
        volume: 0,
        size_high: 0,
        size_low: 0,
        links: 0,
        index_high: 0,
        index_low: 0,
    };
    if unsafe {
        GetFileInformationByHandle(handle, (&mut information as *mut HandleInformation).cast())
    } == 0
    {
        let raw = unsafe { GetLastError() } as i32;
        return Err(IoError::bare(syscall, Some(raw)));
    }
    let mut basic = BasicInformation {
        creation: 0,
        access: 0,
        write: 0,
        change: 0,
        attributes: 0,
    };
    if unsafe {
        GetFileInformationByHandleEx(
            handle,
            FILE_BASIC_INFO,
            (&mut basic as *mut BasicInformation).cast(),
            std::mem::size_of::<BasicInformation>() as u32,
        )
    } == 0
    {
        let raw = unsafe { GetLastError() } as i32;
        return Err(IoError::bare(syscall, Some(raw)));
    }
    // Not a reparse point: there is no tag to read, and asking for one fails.
    let mut tag = AttributeTagInformation {
        attributes: information.attributes,
        reparse_tag: 0,
    };
    if information.attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
        && unsafe {
            GetFileInformationByHandleEx(
                handle,
                FILE_ATTRIBUTE_TAG_INFO,
                (&mut tag as *mut AttributeTagInformation).cast(),
                std::mem::size_of::<AttributeTagInformation>() as u32,
            )
        } == 0
    {
        let raw = unsafe { GetLastError() } as i32;
        return Err(IoError::bare(syscall, Some(raw)));
    }
    Ok(Info {
        attributes: information.attributes,
        reparse_tag: tag.reparse_tag,
        links: information.links,
        index: (u64::from(information.index_high) << 32) | u64::from(information.index_low),
        volume: information.volume,
        size: (u64::from(information.size_high) << 32) | u64::from(information.size_low),
        write_time: information.last_write_time.as_u64(),
        change_time: basic.change as u64,
        create_time: basic.creation as u64,
    })
}

/// `handle.stat()` of an entry opened for reading.
pub fn handle_info(file: &File) -> Result<Info> {
    use std::os::windows::io::AsRawHandle;
    info_of(file.as_raw_handle(), "fstat")
}

/// `fs.lstat(path)`: the entry itself, a link not followed, with Node's error.
pub fn lstat_info(path: &str) -> Result<Info> {
    use std::os::windows::io::FromRawHandle;
    use std::ptr;
    // Called directly, as libuv does: attributes only, without following a link.
    let wide = wide_path(path);
    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            ptr::null_mut(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            ptr::null_mut(),
        )
    };
    if handle == ptr::without_provenance_mut(usize::MAX) {
        let raw = unsafe { GetLastError() } as i32;
        return Err(IoError::at("lstat", Some(raw), path));
    }
    let _file = unsafe { File::from_raw_handle(handle) };
    info_of(handle, "lstat")
}

/// `fs.mkdir(path)`: one directory, which exists already or whose parent is missing.
pub fn mkdir(path: &str) -> Result<()> {
    let error = match fs::create_dir(ns(path)) {
        Ok(()) => return Ok(()),
        Err(error) => error,
    };
    let raw = raw_of(&error);
    let code = if raw == Some(INVALID_NAME) || raw == Some(ERROR_DIRECTORY) {
        EINVAL
    } else {
        uv_code(raw)
    };
    Err(IoError::at("mkdir", raw, path).with_code(code))
}

/// The parent a path gets its directories from, as Node's recursive `mkdir` walks up:
/// everything up to the last separator, a drive's root when that is all there is.
fn mkdir_parent(path: &str) -> Option<&str> {
    let index = path.rfind('\\')?;
    if index == 2 && path.as_bytes()[1] == b':' {
        return (path.len() > 3).then_some(&path[..3]);
    }
    Some(&path[..index])
}

/// `fs.mkdir(path, { recursive: true })`: Node's own walk, which tries the whole path
/// first, then its parents, and names the entry that stopped it in the error.
pub fn mkdir_recursive(path: &str) -> Result<()> {
    let mut pending: Vec<&str> = vec![path];
    while let Some(next) = pending.pop() {
        let failure = match mkdir(next) {
            Ok(()) => continue,
            Err(failure) => failure,
        };
        match failure.code {
            EACCES | ENOSPC | ENOTDIR | EPERM => return Err(failure),
            ENOENT => match mkdir_parent(next) {
                Some(parent) if parent != next => {
                    pending.push(next);
                    pending.push(parent);
                    continue;
                }
                _ if pending.is_empty() => {}
                _ => continue,
            },
            _ => {}
        }
        // Exists or is unusable: it goes on only if it is a directory.
        match fs::metadata(ns(next)) {
            Ok(meta) if meta.is_dir() => continue,
            Ok(_) => {
                return Err(if failure.code == EEXIST && !pending.is_empty() {
                    IoError::at("mkdir", Some(ERROR_DIRECTORY), next).with_code(ENOTDIR)
                } else {
                    IoError::at("mkdir", Some(FILE_EXISTS), next)
                });
            }
            Err(error) => return Err(IoError::at("mkdir", raw_of(&error), next)),
        }
    }
    Ok(())
}

// On Windows this clears FILE_ATTRIBUTE_READONLY and nothing else; the lint is about Unix.
#[expect(
    clippy::permissions_set_readonly_false,
    reason = "Windows only: the attribute is the read-only bit"
)]
fn clear_readonly(namespaced: &str, meta: &Metadata) -> std::io::Result<()> {
    let mut permissions = meta.permissions();
    permissions.set_readonly(false);
    fs::set_permissions(namespaced, permissions)
}

/// `fs.unlink`: a file, or a link to a directory (the link goes, not its target). A
/// read-only file loses that attribute first; a directory that is not a link is
/// refused with `EPERM`.
pub fn unlink(path: &str) -> Result<()> {
    let namespaced = ns(path);
    let failure = match fs::remove_file(&namespaced) {
        Ok(()) => return Ok(()),
        Err(error) => error,
    };
    if raw_of(&failure) != Some(ACCESS_DENIED) {
        return Err(IoError::at("unlink", raw_of(&failure), path));
    }
    let meta = match fs::symlink_metadata(&namespaced) {
        Ok(meta) => meta,
        Err(_) => return Err(IoError::at("unlink", raw_of(&failure), path)),
    };
    let attributes = meta.file_attributes();
    if attributes & FILE_ATTRIBUTE_DIRECTORY != 0 {
        if attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 && meta.file_type().is_symlink() {
            return fs::remove_dir(&namespaced)
                .map_err(|error| IoError::at("unlink", raw_of(&error), path));
        }
        return Err(IoError::at("unlink", raw_of(&failure), path));
    }
    if attributes & FILE_ATTRIBUTE_READONLY != 0
        && clear_readonly(&namespaced, &meta).is_ok()
        && fs::remove_file(&namespaced).is_ok()
    {
        return Ok(());
    }
    Err(IoError::at("unlink", raw_of(&failure), path))
}

/// `fs.rmdir`: an empty directory, which loses a read-only attribute first.
pub fn rmdir(path: &str) -> Result<()> {
    let namespaced = ns(path);
    let failure = match fs::remove_dir(&namespaced) {
        Ok(()) => return Ok(()),
        Err(error) => error,
    };
    if raw_of(&failure) == Some(ACCESS_DENIED) {
        if let Ok(meta) = fs::symlink_metadata(&namespaced) {
            if meta.file_attributes() & FILE_ATTRIBUTE_READONLY != 0
                && clear_readonly(&namespaced, &meta).is_ok()
                && fs::remove_dir(&namespaced).is_ok()
            {
                return Ok(());
            }
        }
    }
    // A file where a directory was asked for is `ENOENT` in libuv, not the table's name.
    let raw = raw_of(&failure);
    Err(
        IoError::at("rmdir", raw, path).with_code(if raw == Some(ERROR_DIRECTORY) {
            ENOENT
        } else {
            uv_code(raw)
        }),
    )
}

/// `fs.rename`: `MoveFileEx` with replacement, over an existing file but never over a
/// directory.
pub fn rename(from: &str, to: &str) -> Result<()> {
    const MOVEFILE_REPLACE_EXISTING: u32 = 1;
    let from_wide = wide_path(from);
    let to_wide = wide_path(to);
    let moved = unsafe {
        MoveFileExW(
            from_wide.as_ptr(),
            to_wide.as_ptr(),
            MOVEFILE_REPLACE_EXISTING,
        )
    };
    // Read at once: anything released before may change the number.
    let failure = (moved == 0).then(|| unsafe { GetLastError() } as i32);
    match failure {
        Some(raw) => Err(IoError::from_to("rename", Some(raw), from, to)),
        None => Ok(()),
    }
}

/// `fs.copyFile`: `CopyFile`, which keeps the source's attributes and overwrites.
pub fn copy_file(from: &str, to: &str) -> Result<()> {
    fs::copy(ns(from), ns(to))
        .map(|_| ())
        .map_err(|error| IoError::from_to("copyfile", raw_of(&error), from, to))
}

/// A copy that lands whole or not at all, for the two places where the legacy code
/// copies only what is not there yet: the file is copied next to its final name,
/// as `<final><stage>.tmp`, and then renamed onto it. A failure of either step
/// removes the staged copy and is reported as the copy's failure, with the final
/// name as `dest`. Nothing else that ends in `.tmp` is looked at or removed.
pub fn copy_file_staged(from: &str, to: &str, stage: &str) -> Result<()> {
    let staged = format!("{to}{stage}.tmp");
    let outcome = copy_file(from, &staged)
        .map_err(|mut error| {
            error.dest = Some(to.to_string());
            error
        })
        .and_then(|()| {
            rename(&staged, to).map_err(|error| IoError {
                code: error.code,
                syscall: "copyfile",
                path: from.to_string(),
                dest: Some(to.to_string()),
            })
        });
    if outcome.is_err() {
        let _ = unlink(&staged);
    }
    outcome
}

/// `fs.readFile(path, 'utf8')`: invalid UTF-8 becomes U+FFFD as in WHATWG's decoder.
pub fn read_file(path: &str) -> Result<String> {
    let bytes = read_bytes(path)?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

pub fn read_bytes(path: &str) -> Result<Vec<u8>> {
    let mut file = open_read(path)?;
    let mut bytes = Vec::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        match file.read(&mut buffer) {
            Ok(0) => return Ok(bytes),
            Ok(count) => bytes.extend_from_slice(&buffer[..count]),
            // A refused `ReadFile` is a directory: Node answers `EISDIR` for it,
            // with no path.
            Err(error) if raw_of(&error) == Some(ACCESS_DENIED) => {
                return Err(IoError::bare("read", Some(INVALID_FUNCTION)))
            }
            Err(error) => return Err(IoError::bare("read", raw_of(&error))),
        }
    }
}

/// Opens for reading as libuv does, with `FILE_FLAG_BACKUP_SEMANTICS`: a directory
/// opens, and reading it is what fails.
pub(crate) fn open_read(path: &str) -> Result<File> {
    use std::os::windows::fs::OpenOptionsExt;
    File::options()
        .read(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(ns(path))
        .map_err(|error| IoError::at("open", raw_of(&error), path))
}

fn open_write(path: &str, exclusive: bool) -> Result<File> {
    use std::os::windows::io::FromRawHandle;
    use std::ptr;
    const GENERIC_WRITE: u32 = 0x4000_0000;
    const CREATE_NEW: u32 = 1;
    const CREATE_ALWAYS: u32 = 2;
    // Called directly: the standard library answers a directory with its own
    // `EINVAL` before the system is asked.
    let wide = wide_path(path);
    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            ptr::null_mut(),
            if exclusive { CREATE_NEW } else { CREATE_ALWAYS },
            FILE_ATTRIBUTE_NORMAL | FILE_FLAG_BACKUP_SEMANTICS,
            ptr::null_mut(),
        )
    };
    let invalid = handle == ptr::without_provenance_mut(usize::MAX);
    // Taken at once: releasing anything before may change the number.
    let raw = if invalid {
        Some(unsafe { GetLastError() } as i32)
    } else {
        None
    };
    if let Some(raw) = raw {
        // Creating over an existing directory is how Windows says `EISDIR` for `open`.
        return Err(if !exclusive && raw == FILE_EXISTS {
            IoError::at("open", Some(raw), path).with_code(EISDIR)
        } else {
            IoError::at("open", Some(raw), path)
        });
    }
    Ok(unsafe { File::from_raw_handle(handle) })
}

/// The error `fs.writeFile(path)` gives when `path` leads to a directory (links
/// followed, as `open` does): for a caller that writes beside the target first
/// and must stop as the legacy code did, before anything is written.
pub(crate) fn folder_in_the_way_of_write(path: &str) -> Option<IoError> {
    stat_is_dir(path)?.then(|| IoError::at("open", Some(FILE_EXISTS), path).with_code(EISDIR))
}

/// `fs.writeFile(path, text, 'utf8')`: created or truncated, then written.
pub fn write_file(path: &str, text: &str) -> Result<()> {
    write_bytes(path, text.as_bytes(), false)
}

/// `fs.writeFile(path, text, { flag: 'wx' })`: fails with `EEXIST` when it exists.
pub fn write_file_exclusive(path: &str, text: &str) -> Result<()> {
    write_bytes(path, text.as_bytes(), true)
}

fn write_bytes(path: &str, bytes: &[u8], exclusive: bool) -> Result<()> {
    let mut file = open_write(path, exclusive)?;
    file.write_all(bytes)
        .map_err(|error| IoError::bare("write", raw_of(&error)))?;
    file.flush()
        .map_err(|error| IoError::bare("write", raw_of(&error)))
}

/// `fs.realpath(path)`: the final path of the entry a path leads to, following links.
/// Only ever compared with another answer, so its spelling (`\\?\C:\…`) is its own.
pub fn realpath(path: &str) -> Result<String> {
    fs::canonicalize(ns(path))
        .map(|resolved| resolved.to_string_lossy().into_owned())
        .map_err(|error| IoError::at("realpath", raw_of(&error), path))
}

/// Whether two paths lead to the same entry, as two spellings that differ in case do
/// on Windows; `false` when either cannot be resolved.
pub fn is_same_file(first: &str, second: &str) -> bool {
    match (realpath(first), realpath(second)) {
        (Ok(first), Ok(second)) => first == second,
        _ => false,
    }
}

/// `fs.chmod(path, 0o666)` on Windows: the entry becomes writable.
fn chmod_writable(path: &str) -> Result<()> {
    let namespaced = ns(path);
    let meta = fs::symlink_metadata(&namespaced)
        .map_err(|error| IoError::at("chmod", raw_of(&error), path))?;
    clear_readonly(&namespaced, &meta).map_err(|error| IoError::at("chmod", raw_of(&error), path))
}

/// `fs.rm(path, { recursive: true, force: true })`: Node's `rimraf`. Every child of a
/// directory is attempted, the first failure among them is the answer, and the
/// directory itself stays when one failed. A path that is already gone is fine.
pub fn rm_recursive(path: &str) -> Result<()> {
    match lstat(path) {
        Err(error) if error.code == ENOENT => return Ok(()),
        Err(error) if error.code == EPERM => return fix_win_eperm(path, Some(error)),
        Err(error) => return Err(error),
        Ok(meta) if meta.is_dir() => return rm_dir(path, None),
        Ok(_) => {}
    }
    match unlink(path) {
        Ok(()) => Ok(()),
        Err(error) if error.code == ENOENT => Ok(()),
        Err(error) if error.code == EISDIR => rm_dir(path, Some(error)),
        Err(error) if error.code == EPERM => fix_win_eperm(path, Some(error)),
        Err(error) => Err(error),
    }
}

/// `rimraf`'s way around a Windows `EPERM`: make it writable, look again, and take
/// it as what it is now. The error that led here is the answer when that fails.
fn fix_win_eperm(path: &str, original: Option<IoError>) -> Result<()> {
    match chmod_writable(path) {
        Err(error) if error.code == ENOENT => return Ok(()),
        Err(_) => {
            return Err(original.unwrap_or_else(|| IoError::at("chmod", Some(ACCESS_DENIED), path)))
        }
        Ok(()) => {}
    }
    match fs::metadata(ns(path)) {
        Err(error) if raw_of(&error) == Some(FILE_NOT_FOUND) => Ok(()),
        Err(_) => Err(original.unwrap_or_else(|| IoError::at("stat", Some(FILE_NOT_FOUND), path))),
        Ok(meta) if meta.is_dir() => rm_dir(path, original),
        Ok(_) => unlink(path),
    }
}

fn rm_dir(path: &str, original: Option<IoError>) -> Result<()> {
    match rmdir(path) {
        Ok(()) => return Ok(()),
        Err(error) if matches!(error.code, ENOTEMPTY | EEXIST | EPERM) => {}
        Err(error) if error.code == ENOTDIR => return original.map_or(Ok(()), Err),
        Err(error) => return Err(error),
    }
    let names = read_dir_names(path)?;
    if names.is_empty() {
        return rmdir(path);
    }
    let mut first_failure: Option<IoError> = None;
    for name in &names {
        let child = format!("{path}\\{name}");
        if let Err(error) = rm_recursive(&child) {
            if first_failure.is_none() {
                first_failure = Some(error);
            }
        }
    }
    match first_failure {
        Some(error) => Err(error),
        None => rmdir(path),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scratch::Scratch;

    #[test]
    fn names_errors_like_libuv() {
        assert_eq!(uv_code(Some(5)), "EPERM");
        assert_eq!(uv_code(Some(2)), "ENOENT");
        assert_eq!(uv_code(Some(145)), "ENOTEMPTY");
        assert_eq!(uv_code(Some(32)), "EBUSY");
        assert_eq!(uv_code(Some(1)), "EISDIR");
        assert_eq!(uv_code(Some(448)), "UNKNOWN");
        assert_eq!(uv_code(None), "UNKNOWN");
        assert_eq!(uv_code(Some(267)), "ENOENT");
        assert_eq!(uv_code(Some(1920)), "EACCES");
    }

    #[test]
    fn walks_up_like_recursive_mkdir() {
        assert_eq!(mkdir_parent(r"C:\a\b\c"), Some(r"C:\a\b"));
        assert_eq!(mkdir_parent(r"C:\a"), Some(r"C:\"));
        assert_eq!(mkdir_parent(r"C:\中文"), Some(r"C:\"));
        assert_eq!(mkdir_parent(r"C:\中文\中😀.json"), Some(r"C:\中文"));
        assert_eq!(mkdir_parent(r"C:\"), None);
    }

    /// A file rewritten with the same length and its write time turned back: the write
    /// time is the same again, the change time is not. That is what lets a read notice
    /// a change made under it; the creation time never moves (and is not `ctimeMs`).
    #[test]
    fn a_rewrite_with_the_clock_turned_back_changes_the_change_time() {
        let folder =
            std::env::temp_dir().join(format!("magicpot-host-fsx-{}-ctime", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        let path = folder.join("file.txt");
        let path = path.to_string_lossy().into_owned();
        std::fs::write(&path, b"aa").unwrap();
        let before = lstat_info(&path).unwrap();
        // The times move with the system clock, which advances in ticks: give the rewrite
        // a later one, as any real change has.
        std::thread::sleep(std::time::Duration::from_millis(50));
        let mut writer = std::fs::OpenOptions::new()
            .write(true)
            .open(ns(&path))
            .unwrap();
        writer.write_all(b"bb").unwrap();
        // FILETIME counts 100 ns since 1601; the epoch is 116444736000000000 of them in.
        let write_time = std::time::SystemTime::UNIX_EPOCH
            + std::time::Duration::from_nanos(
                before.write_time.saturating_sub(116_444_736_000_000_000) * 100,
            );
        writer.set_modified(write_time).unwrap();
        drop(writer);
        let after = handle_info(&File::open(ns(&path)).unwrap()).unwrap();
        std::fs::remove_dir_all(&folder).unwrap();
        assert_eq!(after.size, before.size);
        assert_eq!(
            after.write_time, before.write_time,
            "the write time was turned back"
        );
        assert_eq!(
            after.create_time, before.create_time,
            "the creation time never moves"
        );
        assert_ne!(
            after.change_time, before.change_time,
            "the rewrite shows in the change time"
        );
    }

    #[test]
    fn staged_copy_lands_whole_and_leaves_nothing_behind() {
        let scratch = Scratch::new();
        let source = scratch.file("source.txt", "A");
        let target = format!("{}\\target.txt", scratch.0);
        copy_file_staged(&source, &target, ".magicpot-1-1-1").unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "A");
        assert_eq!(scratch.names(), vec!["source.txt", "target.txt"]);
    }

    #[test]
    fn staged_copy_that_cannot_be_renamed_is_undone_and_names_the_final_path() {
        let scratch = Scratch::new();
        let source = scratch.file("source.txt", "A");
        let target = format!("{}\\target.txt", scratch.0);
        std::fs::create_dir(&target).unwrap();
        let error = copy_file_staged(&source, &target, ".magicpot-1-1-2").unwrap_err();
        assert_eq!(
            (error.syscall, error.path.as_str(), error.dest.as_deref()),
            ("copyfile", source.as_str(), Some(target.as_str()))
        );
        assert_eq!(
            scratch.names(),
            vec!["source.txt", "target.txt"],
            "the staged copy is removed"
        );
        assert!(std::path::Path::new(&target).is_dir());
    }

    #[test]
    fn staged_copy_of_a_missing_file_names_the_final_path() {
        let scratch = Scratch::new();
        let source = format!("{}\\missing.txt", scratch.0);
        let target = format!("{}\\target.txt", scratch.0);
        let error = copy_file_staged(&source, &target, ".magicpot-1-1-3").unwrap_err();
        assert_eq!(
            error,
            IoError {
                code: ENOENT,
                syscall: "copyfile",
                path: source,
                dest: Some(target)
            }
        );
        assert!(scratch.names().is_empty());
    }

    #[test]
    fn staged_copy_leaves_other_tmp_files_alone() {
        let scratch = Scratch::new();
        let source = scratch.file("source.txt", "A");
        let target = format!("{}\\target.txt", scratch.0);
        // Someone else's leftover, from another stage name.
        std::fs::write(format!("{target}.magicpot-9-9-9.tmp"), "old").unwrap();
        copy_file_staged(&source, &target, ".magicpot-1-1-4").unwrap();
        assert_eq!(
            scratch.names(),
            vec!["source.txt", "target.txt", "target.txt.magicpot-9-9-9.tmp"]
        );
    }
}
