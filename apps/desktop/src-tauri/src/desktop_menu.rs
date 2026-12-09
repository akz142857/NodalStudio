//! Keep macOS menu shortcuts native while routing workspace actions to the webview.
use tauri::{
    AppHandle, Emitter, Manager, Wry,
    menu::{Menu, MenuEvent, MenuItem, Submenu, WINDOW_SUBMENU_ID},
};

const CLOSE: &str = "workspace-close";
const CLOSE_EVENT: &str = "nodalstudio-native-close";
const CLOSE_WINDOW: &str = "workspace-close-window";
const NEW_TAB: &str = "workspace-new-tab";
const NEW_TAB_EVENT: &str = "nodalstudio-native-new-tab";
const NEW_TAB_LABEL: &str = "New Tab";
const TOGGLE_INSPECTOR: &str = "workspace-toggle-inspector";
const TOGGLE_INSPECTOR_EVENT: &str = "nodalstudio-native-toggle-inspector";
const QUIT: &str = "application-quit";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MenuAction {
    EmitToMain(&'static str),
    CloseWindow,
    Quit,
}

fn menu_action_for_id(id: &str) -> Option<MenuAction> {
    match id {
        NEW_TAB => Some(MenuAction::EmitToMain(NEW_TAB_EVENT)),
        TOGGLE_INSPECTOR => Some(MenuAction::EmitToMain(TOGGLE_INSPECTOR_EVENT)),
        CLOSE => Some(MenuAction::EmitToMain(CLOSE_EVENT)),
        CLOSE_WINDOW => Some(MenuAction::CloseWindow),
        QUIT => Some(MenuAction::Quit),
        _ => None,
    }
}

fn remove_close_window_item(submenu: &Submenu<Wry>) -> tauri::Result<()> {
    for item in submenu.items()? {
        let is_close = item
            .as_predefined_menuitem()
            .and_then(|predefined| predefined.text().ok())
            .or_else(|| {
                item.as_menuitem()
                    .and_then(|menu_item| menu_item.text().ok())
            })
            .is_some_and(|text| text.eq_ignore_ascii_case("Close Window"));
        if is_close {
            submenu.remove(&item)?;
            return Ok(());
        }
    }
    Ok(())
}

pub(super) fn menu(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let menu = Menu::default(app)?;
    // Tauri builds the application submenu first and puts the native, immediate
    // Cmd+Q action last. Keep the menu action and let the main window handle the chord.
    if let Some(submenu) = menu.items()?.first().and_then(|item| item.as_submenu())
        && let Some(quit) = submenu.items()?.last()
    {
        let title = quit
            .as_predefined_menuitem()
            .and_then(|item| item.text().ok())
            .unwrap_or_else(|| format!("Quit {}", app.package_info().name));
        submenu.remove(quit)?;
        submenu.append(&MenuItem::with_id(app, QUIT, title, true, None::<&str>)?)?;
    }
    for item in menu.items()? {
        let Some(submenu) = item.as_submenu() else {
            continue;
        };
        if submenu.text()? == "File" {
            // Tauri's default Mac File menu contains Close Window.
            remove_close_window_item(submenu)?;
            submenu.prepend(&MenuItem::with_id(
                app,
                NEW_TAB,
                NEW_TAB_LABEL,
                true,
                Some("Cmd+T"),
            )?)?;
            submenu.append(&MenuItem::with_id(
                app,
                CLOSE,
                "Close",
                true,
                Some("Cmd+W"),
            )?)?;
        } else if submenu.text()? == "View" {
            submenu.append(&MenuItem::with_id(
                app,
                TOGGLE_INSPECTOR,
                "Toggle Right Inspector",
                true,
                None::<&str>,
            )?)?;
        } else if submenu.id().as_ref() == WINDOW_SUBMENU_ID {
            // Remove the second default Cmd+W accelerator from the Window menu.
            remove_close_window_item(submenu)?;
            submenu.append(&MenuItem::with_id(
                app,
                CLOSE_WINDOW,
                "Close Window",
                true,
                Some("Cmd+Shift+W"),
            )?)?;
        }
    }
    Ok(menu)
}

pub(super) fn on_menu_event(app: &AppHandle, event: &MenuEvent) {
    match menu_action_for_id(event.id().as_ref()) {
        Some(MenuAction::EmitToMain(event_name)) => {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.emit_to("main", event_name, ());
            }
        }
        Some(MenuAction::CloseWindow) => {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.close();
            }
        }
        Some(MenuAction::Quit) => app.exit(0),
        None => {}
    }
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)] // Tauri supplies the command argument by value.
pub(crate) fn quit_from_keyboard(app: AppHandle) {
    app.exit(0);
}

#[cfg(test)]
mod tests {
    use super::{
        CLOSE, CLOSE_EVENT, CLOSE_WINDOW, MenuAction, NEW_TAB, NEW_TAB_EVENT, NEW_TAB_LABEL, QUIT,
        TOGGLE_INSPECTOR, TOGGLE_INSPECTOR_EVENT, menu_action_for_id,
    };

    #[test]
    fn new_tab_menu_item_uses_workspace_new_tab_contract() {
        assert_eq!(NEW_TAB, "workspace-new-tab");
        assert_eq!(NEW_TAB_LABEL, "New Tab");
        assert_eq!(
            menu_action_for_id(NEW_TAB),
            Some(MenuAction::EmitToMain(NEW_TAB_EVENT))
        );
        assert_eq!(NEW_TAB_EVENT, "nodalstudio-native-new-tab");
    }

    #[test]
    fn close_and_unknown_menu_actions_map_expectedly() {
        assert_eq!(
            menu_action_for_id(CLOSE),
            Some(MenuAction::EmitToMain(CLOSE_EVENT))
        );
        assert_eq!(
            menu_action_for_id(CLOSE_WINDOW),
            Some(MenuAction::CloseWindow)
        );
        assert_eq!(menu_action_for_id("workspace-new-terminal-tab"), None);
        assert_eq!(menu_action_for_id("unknown"), None);
        assert_eq!(menu_action_for_id(QUIT), Some(MenuAction::Quit));
        assert_eq!(
            menu_action_for_id(TOGGLE_INSPECTOR),
            Some(MenuAction::EmitToMain(TOGGLE_INSPECTOR_EVENT))
        );
        assert_eq!(
            TOGGLE_INSPECTOR_EVENT,
            "nodalstudio-native-toggle-inspector"
        );
    }
}
