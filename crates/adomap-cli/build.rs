// The target OS, not `cfg!(windows)`: build scripts run on the host.
fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    match std::env::var("CARGO_CFG_TARGET_OS").as_deref() {
        Ok("windows") => windows(),
        Ok("macos") => macos(),
        _ => {}
    }
}

// A macOS keychain entry remembers which program saved it by the identifier in its signature and the
// signing team. The app and adomap-cli share a team, but a bare program's identifier is its file
// name, so each was a stranger to the other's entries and macOS asked for the keychain password.
// codesign reads the identifier from an embedded Info.plist, so this one gives adomap-cli the app's.
fn macos() {
    let plist = concat!(env!("CARGO_MANIFEST_DIR"), "/Info.plist");
    println!("cargo:rerun-if-changed={plist}");
    println!("cargo:rustc-link-arg-bins=-Wl,-sectcreate,__TEXT,__info_plist,{plist}");
}

fn windows() {
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        static_vc_runtime();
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

// Link the Visual C++ runtime statically (matching tauri-build's default via static_vcruntime) so
// adomap-cli.exe runs without the Visual C++ Redistributable. The Universal CRT stays dynamic, and
// the linker flags are written out here to avoid adding a crate dependency.
fn static_vc_runtime() {
    for lib in [
        "libvcruntimed",
        "vcruntime",
        "vcruntimed",
        "libcmtd",
        "msvcrt",
        "msvcrtd",
        "libucrt",
        "libucrtd",
    ] {
        println!("cargo:rustc-link-arg=/NODEFAULTLIB:{lib}.lib");
    }
    for lib in ["libcmt", "libvcruntime", "ucrt"] {
        println!("cargo:rustc-link-arg=/DEFAULTLIB:{lib}.lib");
    }
}
