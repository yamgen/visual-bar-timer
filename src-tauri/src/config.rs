use std::fs;
use std::path::{Path, PathBuf};

use crate::types::FullAppConfig;

const CONFIG_FILENAME: &str = "vbt20-config.json";

pub fn resolve_config_path(app_config_dir: &Path) -> PathBuf {
    app_config_dir.join(CONFIG_FILENAME)
}

/// Legacy Electron config path (%APPDATA%/visual-bar-timer-plus/vbt20-config.json)
/// so users upgrading from v2.2.0 seamlessly keep their settings.
fn legacy_electron_config_path() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("APPDATA")
            .map(|dir| PathBuf::from(dir).join("visual-bar-timer-plus").join(CONFIG_FILENAME))
    }
    #[cfg(not(windows))]
    {
        None
    }
}

pub fn load_config(app_config_dir: &Path) -> FullAppConfig {
    let primary_path = resolve_config_path(app_config_dir);
    let candidate = if primary_path.exists() {
        Some(primary_path)
    } else {
        legacy_electron_config_path().filter(|p| p.exists())
    };

    if let Some(path) = candidate {
        if let Ok(raw) = fs::read_to_string(path) {
            if let Ok(mut parsed) = serde_json::from_str::<FullAppConfig>(&raw) {
                parsed.desktop.sanitize();
                return parsed;
            }
        }
    }

    FullAppConfig::default()
}

pub fn save_config(app_config_dir: &Path, config: &FullAppConfig) {
    let path = resolve_config_path(app_config_dir);
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(config) {
        let _ = fs::write(path, json);
    }
}
