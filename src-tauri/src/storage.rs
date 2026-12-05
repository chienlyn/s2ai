//! Resolve application storage once, before SQLite or any WebView is opened.
use std::{io, path::{Path, PathBuf}, sync::OnceLock};

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Storage {
    pub portable: bool,
    pub data_directory: PathBuf,
    pub webview_directory: PathBuf,
}

static STORAGE: OnceLock<Storage> = OnceLock::new();

impl Storage {
    fn resolve(exe: &Path, roaming: &Path, local: &Path, identifier: &str) -> io::Result<Self> {
        let directory = exe.parent().ok_or_else(|| io::Error::other("无法确定 EXE 目录"))?;
        let portable = match directory.join("portable.ini").metadata() {
            Ok(metadata) if metadata.is_file() => true,
            Ok(_) => return Err(io::Error::other("portable.ini 必须是文件，而不是目录")),
            Err(error) if error.kind() == io::ErrorKind::NotFound => false,
            Err(error) => return Err(error),
        };
        Ok(Self {
            portable,
            data_directory: if portable { directory.join("data").join("Select2AI") } else { roaming.join("Select2AI") },
            webview_directory: if portable { directory.join("data").join("webview") } else { local.join(identifier) },
        })
    }

    fn prepare(&self) -> io::Result<()> {
        for directory in [&self.data_directory, &self.webview_directory] {
            std::fs::create_dir_all(directory)?;
            let probe = directory.join(format!(".select2ai-write-check-{}", std::process::id()));
            let file = std::fs::OpenOptions::new().write(true).create_new(true).open(&probe)?;
            drop(file);
            std::fs::remove_file(probe)?;
        }
        Ok(())
    }
}

pub fn initialize(identifier: &str) -> Result<(), String> {
    let env_path = |key| std::env::var_os(key).map(PathBuf::from)
        .ok_or_else(|| format!("缺少 Windows 环境变量 {key}"));
    let exe = std::env::current_exe().map_err(|error| error.to_string())?;
    let mut storage = Storage::resolve(&exe, &env_path("APPDATA")?, &env_path("LOCALAPPDATA")?, identifier)
        .map_err(|error| error.to_string())?;
    if let Some(override_path) = std::env::var_os("WEBVIEW2_USER_DATA_FOLDER") {
        let override_path = PathBuf::from(override_path);
        if storage.portable && override_path != storage.webview_directory {
            return Err("WEBVIEW2_USER_DATA_FOLDER 覆盖了便携目录。请移除该环境变量后重新启动；未切换到普通模式。".into());
        }
        storage.webview_directory = override_path;
    }
    storage.prepare().map_err(|error| format!(
        "无法写入数据目录。请将程序解压到可写位置后重新启动。\n{}\n{}\n{error}\n未切换到其他数据目录。",
        storage.data_directory.display(), storage.webview_directory.display()))?;
    STORAGE.set(storage).expect("storage initialized once before app startup");
    Ok(())
}

pub fn current() -> &'static Storage {
    STORAGE.get().expect("storage initialized before app startup")
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marker_selects_exe_relative_storage_without_fallback() {
        let root = std::env::temp_dir().join(format!("select2ai-storage-{}", std::process::id()));
        let exe = root.join("package/Select2AI.exe");
        let roaming = root.join("roaming");
        let local = root.join("local");
        std::fs::create_dir_all(root.join("package/data")).unwrap();
        let normal = Storage::resolve(&exe, &roaming, &local, "com.select2ai.app").unwrap();
        assert!(!normal.portable, "a data folder alone must not silently change modes");
        assert_eq!(normal.data_directory, roaming.join("Select2AI"));
        assert_eq!(normal.webview_directory, local.join("com.select2ai.app"));
        let marker = root.join("package/portable.ini");
        std::fs::write(&marker, "").unwrap();
        let portable = Storage::resolve(&exe, &roaming, &local, "com.select2ai.app").unwrap();
        assert!(portable.portable);
        assert_eq!(portable.data_directory, root.join("package/data/Select2AI"));
        assert_eq!(portable.webview_directory, root.join("package/data/webview"));
        // An unusable selected root must fail, never create roaming storage.
        std::fs::write(&portable.data_directory, "not a directory").unwrap();
        assert!(portable.prepare().is_err());
        assert!(!roaming.exists());
        std::fs::remove_file(marker.clone()).unwrap();
        std::fs::create_dir(marker).unwrap();
        assert!(Storage::resolve(&exe, &roaming, &local, "com.select2ai.app").is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

}
