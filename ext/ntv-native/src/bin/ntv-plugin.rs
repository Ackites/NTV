//! The command line plugin runner: `cargo run --features cli --bin ntv-plugin -- --help` (see ntv_native::cli).

fn main() {
    // The CLI speaks English, so the host's and the plugins' texts it prints do too
    ntv_i18n::set_language(ntv_i18n::Language::En);
    std::process::exit(ntv_native::cli::run(std::env::args().skip(1)));
}
