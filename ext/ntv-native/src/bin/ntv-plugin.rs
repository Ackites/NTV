//! The command line plugin runner: `cargo run --features cli --bin ntv-plugin -- --help` (see ntv_native::cli).

fn main() {
    std::process::exit(ntv_native::cli::run(std::env::args().skip(1)));
}
