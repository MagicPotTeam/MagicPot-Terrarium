//! The program: the panic hook comes first, then the process.

fn main() {
    magicpot_host::exit_on_panic();
    magicpot_host::run_process(std::env::args_os().skip(1));
}
