use std::{env, path::Path};

fn main() {
    assert_eq!(
        env::var("TARGET").as_deref(),
        Ok("aarch64-apple-darwin"),
        "桌面运行时只支持 Apple Silicon macOS"
    );
    let commands = &[
        "desktop_info",
        "desktop_service_status",
        "desktop_retry_service",
        "desktop_relaunch_session",
        "desktop_open_logs",
        "desktop_quit",
        "desktop_set_menu_state",
        "desktop_pick_directory",
        "desktop_pick_files",
    ];
    println!("cargo:rerun-if-changed=../frontend/dist-shell");
    // A source-only checkout can run Rust tests before the second Vite entry is built.
    // Release packaging requires the real shell and never substitutes this page.
    if !Path::new("../frontend/dist-shell/shell.html").is_file()
        && env::var("PROFILE").as_deref() == Ok("debug")
    {
        let mut config: serde_json::Value =
            serde_json::from_str(&env::var("TAURI_CONFIG").unwrap_or_else(|_| "{}".into()))
                .unwrap();
        config["build"]["frontendDist"] = "fallback".into();
        println!("cargo:rustc-env=TAURI_CONFIG={config}");
        env::set_var("TAURI_CONFIG", config.to_string());
    }
    println!("cargo:rerun-if-changed=src/macos.m");
    cc::Build::new()
        .file("src/macos.m")
        .flag("-fobjc-arc")
        .compile("desktop_macos");
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(commands)),
    )
    .expect("build desktop permissions and assets");
}
