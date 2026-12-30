//! Keep macOS menu shortcuts native while routing workspace actions to the webview.
use tauri::{
    AppHandle, Emitter, Manager, Wry,
    menu::{
        CheckMenuItem, IsMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu,
        WINDOW_SUBMENU_ID,
    },
};

const CLOSE: &str = "workspace-close";
const CLOSE_EVENT: &str = "nodalstudio-native-close";
const CLOSE_WINDOW: &str = "workspace-close-window";
const NEW_TAB: &str = "workspace-new-tab";
const NEW_TAB_EVENT: &str = "nodalstudio-native-new-tab";
const NEW_TAB_LABEL: &str = "New Tab";
const TOGGLE_INSPECTOR: &str = "workspace-toggle-inspector";
const TOGGLE_INSPECTOR_EVENT: &str = "nodalstudio-native-toggle-inspector";
const SELECT_ALL: &str = "workspace-select-all";
const SELECT_ALL_EVENT: &str = "nodalstudio-native-select-all";
const QUIT: &str = "application-quit";
const QUIT_EVENT: &str = "nodalstudio-native-quit";
const CODE_VIEW_EVENT: &str = "nodalstudio-native-code-view";
const PALETTE: &str = "code-command-palette";
const FILES: &str = "code-files";
const SEARCH: &str = "code-project-search";
const CHANGES: &str = "code-changes";
const WRAP: &str = "code-word-wrap";

// Detach Code accelerators when leaving the workspace so other modes keep
// their own shortcuts. Keep Tauri's fullscreen and inspector items intact.
pub(crate) struct CodeViewMenu {
    view: Submenu<Wry>,
    palette: MenuItem<Wry>,
    files: MenuItem<Wry>,
    search: MenuItem<Wry>,
    changes: MenuItem<Wry>,
    wrap: CheckMenuItem<Wry>,
    separators: [PredefinedMenuItem<Wry>; 3],
}

impl CodeViewMenu {
    fn new(app: &AppHandle, view: &Submenu<Wry>) -> tauri::Result<Self> {
        let item = |id, text, shortcut| MenuItem::with_id(app, id, text, true, Some(shortcut));
        Ok(Self {
            view: view.clone(),
            palette: item(PALETTE, "Command Palette…", "Cmd+Shift+P")?,
            files: item(FILES, "Explorer", "Cmd+Shift+E")?,
            search: item(SEARCH, "Search", "Cmd+Shift+F")?,
            changes: item(CHANGES, "Source Control", "Ctrl+Shift+G")?,
            wrap: CheckMenuItem::with_id(app, WRAP, "Word Wrap", true, false, Some("Alt+Z"))?,
            separators: [
                PredefinedMenuItem::separator(app)?,
                PredefinedMenuItem::separator(app)?,
                PredefinedMenuItem::separator(app)?,
            ],
        })
    }

    fn sync(&self, state: Option<CodeViewState>) -> tauri::Result<()> {
        let items: [&dyn IsMenuItem<Wry>; 8] = [
            &self.palette,
            &self.separators[0],
            &self.files,
            &self.search,
            &self.changes,
            &self.separators[1],
            &self.wrap,
            &self.separators[2],
        ];
        let attached = self.view.get(PALETTE).is_some();
        if let Some(state) = state {
            self.files.set_enabled(state.project)?;
            self.search.set_enabled(state.search)?;
            self.changes.set_enabled(state.git)?;
            self.wrap.set_checked(state.word_wrap)?;
            if !attached {
                self.view.insert_items(&items, 0)?;
            }
        } else if attached {
            for item in items {
                self.view.remove(item)?;
            }
        }
        Ok(())
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(clippy::struct_excessive_bools)] // Independent menu check marks from the UI.
pub(crate) struct CodeViewState {
    project: bool,
    search: bool,
    git: bool,
    word_wrap: bool,
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)] // Tauri injects State by value.
pub(crate) fn sync_code_view_menu(
    menu: tauri::State<'_, CodeViewMenu>,
    state: Option<CodeViewState>,
) -> Result<(), String> {
    menu.sync(state).map_err(|error| error.to_string())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MenuAction {
    EmitToMain(&'static str),
    CodeView(&'static str),
    CloseWindow,
}

fn menu_action_for_id(id: &str) -> Option<MenuAction> {
    match id {
        PALETTE => Some(MenuAction::CodeView("command-palette")),
        FILES => Some(MenuAction::CodeView("files")),
        SEARCH => Some(MenuAction::CodeView("project-search")),
        CHANGES => Some(MenuAction::CodeView("changes")),
        WRAP => Some(MenuAction::CodeView("word-wrap")),
        NEW_TAB => Some(MenuAction::EmitToMain(NEW_TAB_EVENT)),
        TOGGLE_INSPECTOR => Some(MenuAction::EmitToMain(TOGGLE_INSPECTOR_EVENT)),
        SELECT_ALL => Some(MenuAction::EmitToMain(SELECT_ALL_EVENT)),
        CLOSE => Some(MenuAction::EmitToMain(CLOSE_EVENT)),
        CLOSE_WINDOW => Some(MenuAction::CloseWindow),
        QUIT => Some(MenuAction::EmitToMain(QUIT_EVENT)),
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

fn replace_select_all_item(app: &AppHandle, submenu: &Submenu<Wry>) -> tauri::Result<()> {
    for (index, item) in submenu.items()?.into_iter().enumerate() {
        let title = item
            .as_predefined_menuitem()
            .and_then(|predefined| predefined.text().ok())
            .or_else(|| {
                item.as_menuitem()
                    .and_then(|menu_item| menu_item.text().ok())
            });
        if let Some(title) = title
            && title.eq_ignore_ascii_case("Select All")
        {
            submenu.remove(&item)?;
            submenu.insert(
                &MenuItem::with_id(app, SELECT_ALL, title, true, Some("Cmd+A"))?,
                index,
            )?;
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
        } else if submenu.text()? == "Edit" {
            // Route Cmd+A through the webview so virtualized editors and scoped previews select cleanly.
            replace_select_all_item(app, submenu)?;
        } else if submenu.text()? == "View" {
            app.manage(CodeViewMenu::new(app, submenu)?);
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
            } else if event_name == QUIT_EVENT {
                // No main WebView remains to own unsaved documents or handle the request.
                app.exit(0);
            }
        }
        Some(MenuAction::CodeView(action)) => {
            let _ = app.emit_to("main", CODE_VIEW_EVENT, action);
        }
        Some(MenuAction::CloseWindow) => {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.close();
            }
        }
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
        QUIT_EVENT, SELECT_ALL, SELECT_ALL_EVENT, TOGGLE_INSPECTOR, TOGGLE_INSPECTOR_EVENT,
        menu_action_for_id,
    };

    #[test]
    fn code_view_menu_routes_to_existing_workspace_actions() {
        for action in [
            "command-palette",
            "files",
            "project-search",
            "changes",
            "word-wrap",
        ] {
            assert_eq!(
                menu_action_for_id(&format!("code-{action}")),
                Some(MenuAction::CodeView(action))
            );
        }
        assert_eq!(menu_action_for_id("code-unknown"), None);
    }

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
        assert_eq!(
            menu_action_for_id(QUIT),
            Some(MenuAction::EmitToMain(QUIT_EVENT))
        );
        assert_eq!(QUIT_EVENT, "nodalstudio-native-quit");
        assert_eq!(
            menu_action_for_id(TOGGLE_INSPECTOR),
            Some(MenuAction::EmitToMain(TOGGLE_INSPECTOR_EVENT))
        );
        assert_eq!(
            TOGGLE_INSPECTOR_EVENT,
            "nodalstudio-native-toggle-inspector"
        );
        assert_eq!(
            menu_action_for_id(SELECT_ALL),
            Some(MenuAction::EmitToMain(SELECT_ALL_EVENT))
        );
        assert_eq!(SELECT_ALL_EVENT, "nodalstudio-native-select-all");
    }
}
