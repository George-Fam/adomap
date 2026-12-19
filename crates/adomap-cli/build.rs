// Embeds the app's icon and version info in adomap-cli.exe, as tauri-build does in adomap.exe.
// The target OS, not `cfg!(windows)`: build scripts run on the host.
fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    let icon = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../src-tauri/icons/icon.ico"
    );
    println!("cargo:rerun-if-changed={icon}");
    // FileVersion and ProductVersion default to CARGO_PKG_VERSION.
    tauri_winres::WindowsResource::new()
        .set_icon(icon)
        .set("ProductName", "adomap")
        .set("FileDescription", "adomap command-line tool")
        .compile()
        .expect("embed the Windows resources");
}
