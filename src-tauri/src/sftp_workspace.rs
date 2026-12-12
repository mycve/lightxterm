use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};
use tauri::State;

use super::{create_session, error_with_log, home_dir, session_auth, AppState};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalDirectory {
    path: String,
    parent: Option<String>,
    entries: Vec<LocalEntry>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalEntry {
    name: String,
    path: String,
    directory: bool,
    transferable: bool,
    size: Option<u64>,
}

fn display_path(path: PathBuf) -> String {
    let path = path.to_string_lossy();
    #[cfg(windows)]
    {
        if let Some(network) = path.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{network}");
        }
        if let Some(drive) = path
            .strip_prefix(r"\\?\")
            .filter(|part| part.as_bytes().get(1) == Some(&b':'))
        {
            return drive.to_owned();
        }
    }
    path.into_owned()
}

#[tauri::command]
pub async fn sftp_list_local(path: Option<String>) -> Result<LocalDirectory, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let requested = path
            .map(PathBuf::from)
            .or_else(home_dir)
            .or_else(|| std::env::current_dir().ok())
            .ok_or("Local home directory is unavailable")?;
        if !requested.is_absolute() {
            return Err("Local directory must be an absolute path".into());
        }
        let path = fs::canonicalize(&requested)
            .map_err(|err| error_with_log("Failed to open local folder", err))?;
        let listing = fs::read_dir(&path)
            .map_err(|err| error_with_log("Failed to read local folder", err))?;
        let mut entries = Vec::new();
        for entry in listing {
            let entry = entry.map_err(|err| error_with_log("Failed to list local folder", err))?;
            let kind = entry.file_type().ok();
            let directory = kind.is_some_and(|kind| kind.is_dir());
            let regular = kind.is_some_and(|kind| kind.is_file());
            entries.push(LocalEntry {
                name: entry.file_name().to_string_lossy().into_owned(),
                path: display_path(entry.path()),
                directory,
                transferable: regular || directory,
                size: if regular {
                    entry.metadata().ok().map(|metadata| metadata.len())
                } else {
                    None
                },
            });
        }
        Ok(LocalDirectory {
            parent: path.parent().map(|parent| display_path(parent.to_owned())),
            path: display_path(path),
            entries,
        })
    })
    .await
    .map_err(|err| error_with_log("Failed to list local folder", err))?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPreviewRequest {
    id: String,
    local_path: String,
    remote_path: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPreview {
    differences: Vec<SyncDifference>,
    matching: usize,
    ignored: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SyncDifference {
    path: String,
    change: SyncChange,
    local: Option<SyncEntry>,
    remote: Option<SyncEntry>,
}

#[derive(Clone, Copy, Serialize)]
struct SyncEntry {
    directory: bool,
    size: Option<u64>,
    modified: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum SyncChange {
    LocalOnly,
    RemoteOnly,
    TypeMismatch,
    SizeMismatch,
    LocalNewer,
    RemoteNewer,
    MetadataUnavailable,
}

#[derive(Default)]
struct FolderTree {
    entries: BTreeMap<String, SyncEntry>,
    ignored: usize,
}

fn is_transfer_part(name: &str) -> bool {
    name.strip_prefix(".lightxterm-")
        .and_then(|suffix| suffix.split_once('.'))
        .is_some_and(|(digest, extension)| {
            digest.len() == 32
                && digest.bytes().all(|byte| byte.is_ascii_hexdigit())
                && matches!(extension, "upload" | "download")
        })
}

fn child_relative(parent: &str, name: &str) -> String {
    if parent.is_empty() {
        name.to_owned()
    } else {
        format!("{parent}/{name}")
    }
}

fn scan_local(root: &Path) -> Result<FolderTree, String> {
    let mut tree = FolderTree::default();
    let mut folders = vec![(root.to_owned(), String::new())];
    while let Some((folder, relative)) = folders.pop() {
        let listing = fs::read_dir(&folder)
            .map_err(|err| error_with_log("Failed to scan local directory", err))?;
        for entry in listing {
            let entry = entry.map_err(|err| error_with_log("Failed to scan local entry", err))?;
            let name = entry.file_name();
            let kind = entry
                .file_type()
                .map_err(|err| error_with_log("Failed to inspect local entry", err))?;
            let Some(name) = name.to_str().filter(|name| !is_transfer_part(name)) else {
                tree.ignored += 1;
                continue;
            };
            if !kind.is_dir() && !kind.is_file() {
                tree.ignored += 1;
                continue;
            }
            let path = child_relative(&relative, name);
            let mut attributes = SyncEntry {
                directory: kind.is_dir(),
                size: None,
                modified: None,
            };
            if kind.is_dir() {
                folders.push((entry.path(), path.clone()));
            } else {
                let metadata = fs::symlink_metadata(entry.path())
                    .map_err(|err| error_with_log("Failed to inspect local entry", err))?;
                if !metadata.is_file() {
                    tree.ignored += 1;
                    continue;
                }
                attributes.size = Some(metadata.len());
                attributes.modified = metadata
                    .modified()
                    .ok()
                    .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                    .map(|time| time.as_secs());
            }
            tree.entries.insert(path, attributes);
        }
    }
    Ok(tree)
}

fn scan_remote(sftp: &ssh2::Sftp, root: &Path) -> Result<FolderTree, String> {
    let mut tree = FolderTree::default();
    let mut folders = vec![(root.to_owned(), String::new())];
    while let Some((folder, relative)) = folders.pop() {
        let listing = sftp
            .readdir(&folder)
            .map_err(|err| error_with_log("Failed to scan remote directory", err))?;
        for (entry, attributes) in listing {
            let Some(name) = entry.file_name().and_then(|name| name.to_str()) else {
                tree.ignored += 1;
                continue;
            };
            if is_transfer_part(name) || (!attributes.is_dir() && !attributes.is_file()) {
                tree.ignored += 1;
                continue;
            }
            let path = child_relative(&relative, name);
            if attributes.is_dir() {
                folders.push((entry, path.clone()));
            }
            tree.entries.insert(
                path,
                SyncEntry {
                    directory: attributes.is_dir(),
                    size: attributes.size,
                    modified: attributes.mtime,
                },
            );
        }
    }
    Ok(tree)
}

fn compare_entries(local: SyncEntry, remote: SyncEntry) -> Option<SyncChange> {
    if local.directory != remote.directory {
        return Some(SyncChange::TypeMismatch);
    }
    if local.directory {
        return None;
    }
    match (local.size, remote.size, local.modified, remote.modified) {
        (Some(a), Some(b), _, _) if a != b => Some(SyncChange::SizeMismatch),
        (Some(_), Some(_), Some(a), Some(b)) if a.abs_diff(b) <= 2 => None,
        (Some(_), Some(_), Some(a), Some(b)) if a > b => Some(SyncChange::LocalNewer),
        (Some(_), Some(_), Some(_), Some(_)) => Some(SyncChange::RemoteNewer),
        _ => Some(SyncChange::MetadataUnavailable),
    }
}

fn compare_folders(local: FolderTree, remote: FolderTree) -> SyncPreview {
    let mut result = SyncPreview {
        differences: Vec::new(),
        matching: 0,
        ignored: local.ignored + remote.ignored,
    };
    let paths: BTreeSet<_> = local.entries.keys().chain(remote.entries.keys()).collect();
    for path in paths {
        let left = local.entries.get(path).copied();
        let right = remote.entries.get(path).copied();
        let change = match (left, right) {
            (Some(local), Some(remote)) => compare_entries(local, remote),
            (Some(_), None) => Some(SyncChange::LocalOnly),
            (None, Some(_)) => Some(SyncChange::RemoteOnly),
            (None, None) => unreachable!(),
        };
        if let Some(change) = change {
            result.differences.push(SyncDifference {
                path: path.clone(),
                change,
                local: left,
                remote: right,
            });
        } else {
            result.matching += 1;
        }
    }
    result
}

#[tauri::command]
pub async fn sftp_sync_preview(
    state: State<'_, AppState>,
    payload: SyncPreviewRequest,
) -> Result<SyncPreview, String> {
    let auth = session_auth(&state, &payload.id, "SFTP sync preview failed")?;
    tauri::async_runtime::spawn_blocking(move || {
        let local = Path::new(&payload.local_path);
        if !local.is_absolute() || !payload.remote_path.starts_with('/') {
            return Err("Sync preview requires absolute local and remote paths".into());
        }
        let local = scan_local(local)?;
        let session = create_session(&auth)?;
        let sftp = session
            .sftp()
            .map_err(|err| error_with_log("Failed to create SFTP session", err))?;
        let remote = scan_remote(&sftp, Path::new(&payload.remote_path))?;
        Ok(compare_folders(local, remote))
    })
    .await
    .map_err(|err| error_with_log("SFTP sync preview failed", err))?
}
