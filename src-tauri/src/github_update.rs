use crate::error_with_log;
use semver::Version;
use serde::{Deserialize, Serialize};
use std::{env, time::Duration};

const REPOSITORY: &str = "mycve/lightxterm";
const UPDATE_MANIFEST: &str = "lightxterm-update.json";

#[derive(Deserialize)]
pub(super) struct Release {
    tag_name: String,
    pub(super) body: Option<String>,
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
pub(super) struct Asset {
    pub(super) name: String,
    pub(super) browser_download_url: String,
    pub(super) size: u64,
    digest: Option<String>,
}

impl Asset {
    pub(super) fn sha256(&self) -> Option<&str> {
        self.digest
            .as_deref()?
            .strip_prefix("sha256:")
            .filter(|digest| {
                digest.len() == 64 && digest.bytes().all(|byte| byte.is_ascii_hexdigit())
            })
    }
}

impl Release {
    pub(super) fn version(&self) -> Result<Version, String> {
        Version::parse(self.tag_name.strip_prefix('v').unwrap_or(&self.tag_name))
            .map_err(|err| error_with_log("Invalid GitHub release version", err))
    }

    pub(super) fn installer(&self) -> Option<&Asset> {
        self.installer_for(env::consts::OS, env::consts::ARCH)
    }

    fn installer_for(&self, os: &str, arch: &str) -> Option<&Asset> {
        let suffixes: &[&str] = match (os, arch) {
            ("windows", "x86_64") => &["_x64-setup.exe"],
            ("windows", "aarch64") => &["_arm64-setup.exe", "_aarch64-setup.exe"],
            ("macos", "x86_64") => &["_universal.dmg", "_x64.dmg"],
            ("macos", "aarch64") => &["_universal.dmg", "_aarch64.dmg"],
            ("linux", "x86_64") => &["_amd64.deb"],
            ("linux", "aarch64") => &["_arm64.deb", "_aarch64.deb"],
            _ => return None,
        };
        suffixes.iter().find_map(|suffix| {
            self.assets.iter().find(|asset| {
                asset.name.to_ascii_lowercase().starts_with("lightxterm_")
                    && asset.name.to_ascii_lowercase().ends_with(suffix)
                    && asset
                        .name
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
                    && asset.browser_download_url
                        == format!(
                            "https://github.com/{REPOSITORY}/releases/download/{}/{}",
                            self.tag_name, asset.name
                        )
                    && asset.sha256().is_some()
                    && asset.size > 0
            })
        })
    }
}

pub(super) fn latest_release() -> Result<Release, String> {
    let client = reqwest::blocking::Client::builder()
        .https_only(true)
        .timeout(Duration::from_secs(15))
        .user_agent(concat!("LightXTerm/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|err| error_with_log("GitHub update check failed", err))?;
    // Release downloads do not consume the anonymous REST API quota.
    if let Ok(response) = client
        .get(format!(
            "https://github.com/{REPOSITORY}/releases/latest/download/{UPDATE_MANIFEST}"
        ))
        .send()
        .and_then(reqwest::blocking::Response::error_for_status)
    {
        return serde_json::from_reader(response)
            .map_err(|err| error_with_log("Invalid GitHub update manifest", err));
    }
    let response = client
        .get(format!(
            "https://api.github.com/repos/{REPOSITORY}/releases/latest"
        ))
        .header("Accept", "application/vnd.github+json")
        .send()
        .and_then(reqwest::blocking::Response::error_for_status)
        .map_err(|err| error_with_log("GitHub update check failed", err))?;
    serde_json::from_reader(response)
        .map_err(|err| error_with_log("Invalid GitHub Releases response", err))
}

pub(super) fn newer_release(release: Release) -> Result<Option<Release>, String> {
    let current = Version::parse(env!("CARGO_PKG_VERSION"))
        .map_err(|err| error_with_log("Invalid app version", err))?;
    let version = release.version()?;
    Ok((version.pre.is_empty() && version.cmp_precedence(&current).is_gt()).then_some(release))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Update {
    version: String,
    changelog: Option<String>,
    download_available: bool,
}

#[tauri::command]
pub(super) async fn check_github_update() -> Result<Option<Update>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let release = latest_release()?;
        let Some(release) = newer_release(release)? else {
            return Ok(None);
        };
        Ok(Some(Update {
            version: release.version()?.to_string(),
            download_available: release.installer().is_some(),
            changelog: release.body,
        }))
    })
    .await
    .map_err(|err| error_with_log("GitHub update check failed", err))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asset(name: &str, repo: &str, hashed: bool) -> Asset {
        Asset {
            name: name.into(),
            browser_download_url: format!(
                "https://github.com/{repo}/releases/download/v999.0.0/{name}"
            ),
            size: 32,
            digest: hashed.then(|| format!("sha256:{}", "a".repeat(64))),
        }
    }

    #[test]
    fn selects_verified_installers_for_the_current_platform() {
        let release = Release {
            tag_name: "v999.0.0".into(),
            body: None,
            assets: vec![
                asset("LightXTerm_999.0.0_x64-setup.exe", "other/repo", true),
                asset("LightXTerm_999.0.0_x64-setup.exe", REPOSITORY, true),
                asset("LightXTerm_999.0.0_universal.dmg", REPOSITORY, true),
                asset("LightXTerm_999.0.0_amd64.deb", REPOSITORY, true),
                asset("LightXTerm_999.0.0_arm64.deb", REPOSITORY, false),
            ],
        };
        assert!(release
            .installer_for("windows", "x86_64")
            .unwrap()
            .browser_download_url
            .contains(REPOSITORY));
        assert!(release
            .installer_for("macos", "aarch64")
            .unwrap()
            .name
            .ends_with("universal.dmg"));
        assert!(release
            .installer_for("linux", "x86_64")
            .unwrap()
            .name
            .ends_with("amd64.deb"));
        assert!(release.installer_for("linux", "aarch64").is_none());
        assert!(newer_release(release).unwrap().is_some());
    }
}
