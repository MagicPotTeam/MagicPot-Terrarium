//! `magicpot-host`: the resident process of MagicPot that does the disk work of
//! the target scheme, custom skill and quick application services the way the
//! legacy TypeScript did it, behind a frame protocol on stdin and stdout.
//!
//! - [`frame`]: the wire format and what makes a frame bad.
//! - [`server`]: the threads, the order of answers, and how the process ends.
//! - [`fsx`]: file operations with Node's behavior and errors.
//! - [`target`], [`skill`], [`qapp`], [`figplugin`]: the methods, one module per service.

#[cfg(not(windows))]
compile_error!("magicpot-host does the disk work of MagicPot for Windows only; on other systems the services stay on the TypeScript implementation");

pub mod figplugin;
pub mod frame;
pub mod fsx;
pub mod js;
pub mod npath;
pub mod params;
pub mod qapp;
pub mod server;
pub mod skill;
pub mod target;

pub const PROTOCOL: &str = "magicpot-host/v1";
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Every method, in alphabetical order as the hello names them.
pub const METHODS: &[&str] = &[
    "customSkill.batchSave",
    "customSkill.deleteFile",
    "customSkill.list",
    "customSkill.save",
    "figplugin.listRecords",
    "figplugin.readRecord",
    "figplugin.scan",
    "figplugin.verifyOwned",
    "qapp.delete",
    "qapp.get",
    "qapp.list",
    "qapp.readManifest",
    "qapp.rename",
    "qapp.write",
    "qapp.writeManifest",
    "targetHistory.delete",
    "targetHistory.list",
    "targetHistory.save",
    "targetScheme.delete",
    "targetScheme.list",
    "targetScheme.save",
];

/// The exit code of a panic.
pub const EXIT_PANIC: i32 = 101;

/// Exit rule 4: any panic ends the whole process at once, with nothing written,
/// in a debug build as in a release one. `main` installs this before anything
/// else, so a thread that panics can never leave another one waiting.
pub fn exit_on_panic() {
    std::panic::set_hook(Box::new(|_| std::process::exit(EXIT_PANIC)));
}

/// The process, once `exit_on_panic` is installed: no arguments, stdin to
/// stdout, exit code 0, 2 or 4.
pub fn run_process(mut args: impl Iterator<Item = std::ffi::OsString>) -> ! {
    if args.next().is_some() {
        std::process::exit(server::EXIT_BAD_FRAME);
    }
    server::run(Box::new(std::io::stdin()), Box::new(std::io::stdout()))
}

/// A fresh folder under the temp directory for the unit tests that need files,
/// removed when dropped.
#[cfg(test)]
pub(crate) mod scratch {
    pub struct Scratch(pub String);

    impl Scratch {
        pub fn new() -> Scratch {
            static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let path = std::env::temp_dir().join(format!(
                "magicpot-host-unit-{}-{}",
                std::process::id(),
                COUNTER.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            ));
            std::fs::create_dir_all(&path).unwrap();
            Scratch(path.to_string_lossy().into_owned())
        }

        pub fn file(&self, name: &str, text: &str) -> String {
            let path = format!("{}\\{name}", self.0);
            std::fs::write(&path, text).unwrap();
            path
        }

        pub fn names(&self) -> Vec<String> {
            let mut names: Vec<String> = std::fs::read_dir(&self.0)
                .unwrap()
                .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
                .collect();
            names.sort();
            names
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    use super::*;

    /// Set in the child the test below starts, which then only takes the branch
    /// that panics.
    const PROBE: &str = "MAGICPOT_HOST_PANIC_PROBE";

    /// A thread panics while another one waits, as the reader thread did: the
    /// process must end at once instead of waiting forever, and say nothing.
    #[test]
    fn a_panic_ends_the_whole_process_at_once_with_nothing_on_stderr() {
        const NAME: &str = "tests::a_panic_ends_the_whole_process_at_once_with_nothing_on_stderr";
        if std::env::var_os(PROBE).is_some() {
            exit_on_panic();
            std::thread::spawn(|| panic!("a thread gives up"));
            loop {
                std::thread::sleep(Duration::from_secs(60));
            }
        }
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", NAME])
            .env(PROBE, "1")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        // A process that waits forever is killed when the limit is over.
        let deadline = Instant::now() + Duration::from_secs(60);
        while matches!(child.try_wait(), Ok(None)) {
            assert!(
                Instant::now() < deadline,
                "the process with a panicking thread is still running"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        let output = child.wait_with_output().unwrap();
        assert_eq!(output.status.code(), Some(EXIT_PANIC));
        assert!(
            output.stderr.is_empty(),
            "stderr: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}
