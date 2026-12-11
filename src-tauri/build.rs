fn main() {
    // Exposed to the app as env!("TARGET_TRIPLE"), so the dev build can find
    // src-tauri/binaries/instbyte-server-<triple>.
    println!(
        "cargo:rustc-env=TARGET_TRIPLE={}",
        std::env::var("TARGET").unwrap_or_else(|_| "aarch64-apple-darwin".into())
    );
    tauri_build::build()
}