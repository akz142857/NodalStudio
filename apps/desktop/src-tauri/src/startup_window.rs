#[cfg(target_os = "macos")]
use macos_window::{FullscreenEvent, FullscreenObserver};
#[cfg(target_os = "macos")]
use objc2::{MainThreadMarker, rc::Retained};
#[cfg(target_os = "macos")]
use objc2_app_kit::{NSApplication, NSWindow};
use tauri::utils::config::WindowConfig;
use tauri::window::Color;
use tauri::{
    App, LogicalSize, Manager, PhysicalPosition, PhysicalRect, PhysicalSize, Theme, WebviewWindow,
};

#[cfg(target_os = "macos")]
thread_local! {
    static FULLSCREEN_OBSERVER: std::cell::RefCell<Option<FullscreenObserver>> = const {
        std::cell::RefCell::new(None)
    };
}

fn parse_window_theme(theme: &str) -> Option<Theme> {
    match theme {
        "light" => Some(Theme::Light),
        "dark" => Some(Theme::Dark),
        _ => None,
    }
}

fn theme_background_color(theme: Option<Theme>) -> Color {
    // Match the shared --ds-sidebar surface while the webview is loading.
    match theme {
        Some(Theme::Light) => Color(0xf7, 0xf7, 0xf7, 0xff),
        _ => Color(0x1d, 0x1d, 0x1d, 0xff),
    }
}

pub(crate) fn apply_window_background(window: &WebviewWindow, theme_override: Option<Theme>) {
    // Pass `None` when following the system so the native window clears any prior
    // explicit appearance override and lets AppKit / WKWebView track OS changes.
    let _ = window.set_theme(theme_override);
    let effective_theme = theme_override.or_else(|| window.theme().ok());
    let _ = window.set_background_color(Some(theme_background_color(effective_theme)));
}

pub(crate) fn sync_window_background_for_theme(window: &tauri::Window, theme: Theme) {
    let _ = window.set_background_color(Some(theme_background_color(Some(theme))));
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn set_window_theme_background(window: WebviewWindow, theme: String) {
    apply_window_background(&window, parse_window_theme(&theme));
    #[cfg(target_os = "macos")]
    restore_titlebar_controls(&window.as_ref().window());
}

pub(super) fn show_main_window(app: &App) -> tauri::Result<()> {
    let Some(window) = app.get_webview_window("main") else {
        return Ok(());
    };
    // Match the current OS appearance for the initial backing color without
    // overriding `window.set_theme`, so "Follow system" keeps working.
    let _ = window.set_background_color(Some(theme_background_color(window.theme().ok())));
    if let Some(config) = app
        .config()
        .app
        .windows
        .iter()
        .find(|config| config.label == window.label())
        && config.resizable
        && !config.fullscreen
        && !config.maximized
        && let Err(error) = fit_to_monitor(&window, config)
    {
        eprintln!("Unable to fit the main window to the display: {error}");
    }
    window.show()?;
    #[cfg(target_os = "macos")]
    {
        observe_fullscreen(&window);
        restore_titlebar_controls(&window.as_ref().window());
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn native_window(
    window: &tauri::Window,
    main_thread: MainThreadMarker,
) -> Option<Retained<NSWindow>> {
    let pointer = window.ns_window().ok()?;
    NSApplication::sharedApplication(main_thread)
        .windows()
        .iter()
        .find(|candidate| {
            Retained::as_ptr(candidate).cast::<std::ffi::c_void>() == pointer.cast_const()
        })
}

#[cfg(target_os = "macos")]
fn observe_fullscreen(window: &WebviewWindow) {
    use tauri::Emitter;

    let Some(native) = MainThreadMarker::new()
        .and_then(|main_thread| native_window(&window.as_ref().window(), main_thread))
    else {
        return;
    };
    // Reserve the inset as the exit animation starts. A window resize can arrive after
    // AppKit has already put the traffic lights back on screen.
    let app = window.app_handle().clone();
    let label = window.label().to_owned();
    let observer = FullscreenObserver::new(native, move |event| {
        let fullscreen = matches!(event, FullscreenEvent::Entered);
        let _ = app.emit_to(label.as_str(), "nodalstudio-window-fullscreen", fullscreen);
        if matches!(event, FullscreenEvent::Exited)
            && let Some(window) = app.get_webview_window(&label)
        {
            restore_titlebar_controls(&window.as_ref().window());
        }
    });
    FULLSCREEN_OBSERVER.set(Some(observer));
}

#[cfg(target_os = "macos")]
pub(super) fn remove_fullscreen_observer() {
    FULLSCREEN_OBSERVER.set(None);
}

#[cfg(target_os = "macos")]
pub(super) fn restore_titlebar_controls(window: &tauri::Window) {
    use std::collections::HashSet;
    use std::sync::{Mutex, OnceLock};
    use tauri::utils::TitleBarStyle;

    static PENDING_WINDOWS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

    if !window
        .app_handle()
        .config()
        .app
        .windows
        .iter()
        .any(|config| {
            config.label == window.label()
                && config.decorations
                && config.title_bar_style == TitleBarStyle::Overlay
        })
    {
        return;
    }
    let label = window.label().to_owned();
    let pending = PENDING_WINDOWS.get_or_init(|| Mutex::new(HashSet::new()));
    if let Ok(mut guard) = pending.lock()
        && !guard.insert(label.clone())
    {
        return;
    }
    let window = window.clone();
    // Tao can run Tauri's main-thread task inline inside a window event. Queue
    // it from the runtime so AppKit finishes that layout pass first.
    tauri::async_runtime::spawn(async move {
        let dispatcher = window.clone();
        let label_for_clear = label.clone();
        let scheduled = dispatcher.run_on_main_thread(move || {
            if let Ok(mut guard) = PENDING_WINDOWS
                .get_or_init(|| Mutex::new(HashSet::new()))
                .lock()
            {
                guard.remove(&label_for_clear);
            }
            align_titlebar_controls(&window);
        });
        if scheduled.is_err()
            && let Ok(mut guard) = PENDING_WINDOWS
                .get_or_init(|| Mutex::new(HashSet::new()))
                .lock()
        {
            guard.remove(&label);
        }
    });
}

#[cfg(target_os = "macos")]
fn align_titlebar_controls(window: &tauri::Window) {
    use objc2_app_kit::{NSWindowButton, NSWindowStyleMask};

    // Match the 44-point overlay in app-shell.css. Keep the native spacing
    // between the three buttons and use their actual window coordinates.
    const LEFT_INSET: f64 = 16.0;
    const TOPBAR_CENTER: f64 = 22.0;

    let Some(native) =
        MainThreadMarker::new().and_then(|main_thread| native_window(window, main_thread))
    else {
        return;
    };
    if native.styleMask().contains(NSWindowStyleMask::FullScreen) || native.isMiniaturized() {
        return;
    }
    let (Some(close), Some(minimize), Some(zoom)) = (
        native.standardWindowButton(NSWindowButton::CloseButton),
        native.standardWindowButton(NSWindowButton::MiniaturizeButton),
        native.standardWindowButton(NSWindowButton::ZoomButton),
    ) else {
        return;
    };

    let close_rect = close.convertRect_toView(close.bounds(), None);
    let shift_x = LEFT_INSET - close_rect.origin.x;
    let shift_y = native.frame().size.height
        - TOPBAR_CENTER
        - (close_rect.origin.y + close_rect.size.height / 2.0);
    if shift_x.abs() < 0.01 && shift_y.abs() < 0.01 {
        return;
    }
    let close_origin = close.frame().origin;
    let mut next_close_origin = close_origin;
    next_close_origin.x += shift_x;
    next_close_origin.y += shift_y;
    close.setFrameOrigin(next_close_origin);

    let y_sign = if shift_y.abs() >= 0.5 {
        let moved_rect = close.convertRect_toView(close.bounds(), None);
        let expected_y = close_rect.origin.y + shift_y;
        if (moved_rect.origin.y - expected_y).abs() > 0.5 {
            next_close_origin.y = close_origin.y - shift_y;
            close.setFrameOrigin(next_close_origin);
            -1.0
        } else {
            1.0
        }
    } else {
        1.0
    };

    for button in [minimize, zoom] {
        let mut origin = button.frame().origin;
        origin.x += shift_x;
        origin.y += shift_y * y_sign;
        button.setFrameOrigin(origin);
    }
}

fn fit_to_monitor(window: &WebviewWindow, config: &WindowConfig) -> tauri::Result<()> {
    let Some(monitor) = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten())
    else {
        return Ok(());
    };
    let area = monitor.work_area();
    if area.size.width == 0 || area.size.height == 0 {
        return Ok(());
    }
    let outer = window.outer_size()?;
    let inner = window.inner_size()?;
    let frame = PhysicalSize::new(
        outer.width.saturating_sub(inner.width),
        outer.height.saturating_sub(inner.height),
    );
    let scale = monitor.scale_factor();
    let preferred = LogicalSize::new(config.width, config.height).to_physical(scale);
    let (size, position) = launch_layout(area, frame, preferred);
    let minimum = LogicalSize::new(
        config.min_width.unwrap_or_default(),
        config.min_height.unwrap_or_default(),
    )
    .to_physical::<u32>(scale);
    if minimum.width > size.width || minimum.height > size.height {
        window.set_min_size(Some(PhysicalSize::new(
            minimum.width.min(size.width),
            minimum.height.min(size.height),
        )))?;
    }
    window.set_size(size)?;
    window.set_position(position)
}

fn launch_layout(
    area: &PhysicalRect<i32, u32>,
    frame: PhysicalSize<u32>,
    preferred: PhysicalSize<u32>,
) -> (PhysicalSize<u32>, PhysicalPosition<i32>) {
    // Keep the configured workspace size where possible, with margins on larger displays.
    let fit = |available: u32, frame: u32, preferred: u32| {
        (available - available / 10)
            .max(preferred.saturating_add(frame))
            .min(available)
    };
    let width = fit(area.size.width, frame.width, preferred.width);
    let height = fit(area.size.height, frame.height, preferred.height);
    (
        PhysicalSize::new(
            width.saturating_sub(frame.width).max(1),
            height.saturating_sub(frame.height).max(1),
        ),
        PhysicalPosition::new(
            area.position
                .x
                .saturating_add_unsigned((area.size.width - width) / 2),
            area.position
                .y
                .saturating_add_unsigned((area.size.height - height) / 2),
        ),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fills_a_small_display_without_covering_system_chrome() {
        let area = PhysicalRect {
            position: PhysicalPosition::new(-1280, 24),
            size: PhysicalSize::new(1280, 720),
        };
        let (size, position) = launch_layout(
            &area,
            PhysicalSize::new(0, 28),
            PhysicalSize::new(1440, 920),
        );
        assert_eq!(size, PhysicalSize::new(1280, 692));
        assert_eq!(position, area.position);
    }

    #[test]
    fn centers_an_expanded_window_in_the_scaled_work_area() {
        let area = PhysicalRect {
            position: PhysicalPosition::new(0, 64),
            size: PhysicalSize::new(3840, 2080),
        };
        let preferred = LogicalSize::new(1440., 920.).to_physical(2.);
        let (size, position) = launch_layout(&area, PhysicalSize::new(0, 56), preferred);
        assert_eq!(size, PhysicalSize::new(3456, 1840));
        assert_eq!(position, PhysicalPosition::new(192, 156));
    }

    #[test]
    fn parses_system_theme_as_unpinned_window_override() {
        assert_eq!(parse_window_theme("light"), Some(Theme::Light));
        assert_eq!(parse_window_theme("dark"), Some(Theme::Dark));
        assert_eq!(parse_window_theme("system"), None);
        assert_eq!(parse_window_theme("unknown"), None);
    }
}
