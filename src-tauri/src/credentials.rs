use keyring::{Entry, Error};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Action {
    Read,
    Write,
    Delete,
}

#[tauri::command]
pub(crate) async fn credential(
    id: String,
    action: Action,
    password: Option<String>,
) -> Result<Option<String>, String> {
    if matches!(action, Action::Write) && password.as_deref().unwrap_or_default().is_empty() {
        return Err("Missing credential".into());
    }
    let allow_missing = matches!(action, Action::Delete);
    tauri::async_runtime::spawn_blocking(move || {
        let entry = Entry::new("com.lightxterm.desktop.ssh", &id)?;
        match action {
            Action::Read => entry.get_password().map(Some),
            Action::Write => entry
                .set_password(password.as_deref().unwrap_or_default())
                .map(|_| None),
            Action::Delete => entry.delete_credential().map(|_| None),
        }
    })
    .await
    .map_err(|_| "Credential store unavailable")?
    .or_else(|err| match err {
        Error::NoEntry if allow_missing => Ok(None),
        _ => Err("Credential store unavailable".to_string()),
    })
}
