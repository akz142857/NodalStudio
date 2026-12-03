fn main() {
    if cfg!(feature = "mac-app-store") {
        // Static dependency link arguments do not propagate to this final binary.
        println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
        assert!(
            std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos"),
            "MAS requires macOS"
        );
        assert!(
            std::env::var_os("CARGO_FEATURE_UPDATER_SMOKE_TEST").is_none(),
            "MAS cannot contain updater test overrides"
        );
    }

    let is_windows_msvc = std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc");

    if is_windows_msvc {
        let manifest_path =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("windows-app-manifest.xml");
        println!("cargo:rerun-if-changed={}", manifest_path.display());
        // Embed Common Controls v6 manifest into both app binaries and unit-test harnesses
        // so Windows `cargo test --lib` does not fail with STATUS_ENTRYPOINT_NOT_FOUND (0xc0000139).
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!(
            "cargo:rustc-link-arg=/MANIFESTINPUT:{}",
            manifest_path.display()
        );
        let attributes = tauri_build::Attributes::new()
            .windows_attributes(tauri_build::WindowsAttributes::new_without_app_manifest());
        tauri_build::try_build(attributes).expect("failed to run tauri-build");
    } else {
        tauri_build::build();
    }
}
