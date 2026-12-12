use base64::{engine::general_purpose::STANDARD, Engine};
use ssh2::{Error, ErrorCode, Session};
use std::{
    ffi::OsString,
    fs::File,
    io::Read,
    path::{Path, PathBuf},
};
use zeroize::Zeroizing;

use super::{error_with_log, expand_home, AuthInfo};

fn read_key_file(path: &Path, error_code: &str) -> Result<Zeroizing<String>, String> {
    const MAX_KEY_BYTES: u64 = 1024 * 1024;
    let mut content = Zeroizing::new(String::new());
    File::open(path)
        .and_then(|file| file.take(MAX_KEY_BYTES + 1).read_to_string(&mut content))
        .map_err(|err| error_with_log(error_code, err))?;
    if content.len() as u64 > MAX_KEY_BYTES {
        return Err(error_with_log(error_code, "SSH key file exceeds 1 MiB"));
    }
    Ok(content)
}

fn is_user_certificate(content: &str) -> bool {
    content
        .split_whitespace()
        .next()
        .is_some_and(|kind| kind.ends_with("-cert-v01@openssh.com"))
}

fn sibling_certificate(private_path: &Path) -> PathBuf {
    let mut name = OsString::from(private_path.as_os_str());
    name.push("-cert.pub");
    PathBuf::from(name)
}

fn paired_private_key(certificate: &Path) -> Option<PathBuf> {
    let filename = certificate
        .file_name()?
        .to_str()?
        .strip_suffix("-cert.pub")?;
    (!filename.is_empty()).then(|| certificate.with_file_name(filename))
}

fn key_is_encrypted(content: &str) -> bool {
    if content.starts_with("-----BEGIN ENCRYPTED PRIVATE KEY-----")
        || content
            .lines()
            .any(|line| line.trim().eq_ignore_ascii_case("Proc-Type: 4,ENCRYPTED"))
    {
        return true;
    }
    let Some(body) = content.strip_prefix("-----BEGIN OPENSSH PRIVATE KEY-----") else {
        return false;
    };
    let encoded = Zeroizing::new(
        body.lines()
            .map(str::trim)
            .take_while(|line| !line.starts_with("-----"))
            .collect::<String>(),
    );
    let Ok(decoded) = STANDARD.decode(encoded.as_bytes()) else {
        return false;
    };
    let decoded = Zeroizing::new(decoded);
    let Some(rest) = decoded.strip_prefix(b"openssh-key-v1\0") else {
        return false;
    };
    let Some(length) = rest.get(..4).and_then(|bytes| bytes.try_into().ok()) else {
        return false;
    };
    rest.get(4..)
        .and_then(|bytes| bytes.get(..u32::from_be_bytes(length) as usize))
        .is_some_and(|cipher| cipher != b"none")
}

fn key_load_failed(err: &Error) -> bool {
    let message = err.message().to_ascii_lowercase();
    message.contains("private key")
        || message.contains("decrypt")
        || message.contains("passphrase")
        // With a certificate, libssh2 reports a key-loading failure during signing.
        || message == "callback returned error"
}

pub(super) fn authenticate(session: &Session, auth: &AuthInfo) -> Result<(), String> {
    let key_path = auth
        .private_key_path
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty())
        .ok_or_else(|| error_with_log("ssh_key_missing", "Private key path is empty"))?;
    let mut key_path = PathBuf::from(expand_home(key_path));
    let mut key = read_key_file(&key_path, "ssh_key_read_failed")?;
    let mut certificate = None;
    let mut explicit_certificate = false;

    if is_user_certificate(key.trim_start_matches('\u{feff}')) {
        let paired = paired_private_key(&key_path)
            .filter(|path| path.is_file())
            .ok_or_else(|| {
                error_with_log(
                    "ssh_key_certificate_needs_private_key",
                    "No matching private key beside the certificate",
                )
            })?;
        certificate = Some(key);
        explicit_certificate = true;
        key = read_key_file(&paired, "ssh_key_read_failed")?;
        key_path = paired;
    }

    let private_key = key.trim_start_matches('\u{feff}').trim_start();
    if private_key.starts_with("PuTTY-User-Key-File-") {
        return Err(error_with_log(
            "ssh_key_putty_format",
            "Use a private key exported in OpenSSH format",
        ));
    }
    if !private_key
        .lines()
        .next()
        .is_some_and(|line| line.starts_with("-----BEGIN ") && line.ends_with("PRIVATE KEY-----"))
    {
        return Err(error_with_log(
            "ssh_key_not_private",
            "Select an OpenSSH or PEM private key",
        ));
    }

    let passphrase = auth.password.as_deref().filter(|value| !value.is_empty());
    let encrypted = key_is_encrypted(private_key);
    if encrypted && passphrase.is_none() {
        return Err("ssh_key_passphrase_required".into());
    }
    if let Some(path) = auth
        .certificate_path
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty())
    {
        certificate = Some(read_key_file(
            Path::new(&expand_home(path)),
            "ssh_certificate_read_failed",
        )?);
        explicit_certificate = true;
    } else if certificate.is_none() {
        let path = sibling_certificate(&key_path);
        if path.is_file() {
            certificate = Some(read_key_file(&path, "ssh_certificate_read_failed")?);
        }
    }

    let cert = certificate
        .as_ref()
        .map(|data| data.trim_start_matches('\u{feff}').trim());
    if cert.is_some_and(|data| !is_user_certificate(data)) {
        return Err(error_with_log(
            "ssh_certificate_invalid",
            "Expected an OpenSSH user certificate",
        ));
    }

    let mut result = session.userauth_pubkey_memory(&auth.user, cert, private_key, passphrase);
    // A certificate discovered beside a key may be expired while the raw public key is still authorized.
    if cert.is_some()
        && !explicit_certificate
        && result.as_ref().is_err_and(|err| {
            matches!(err.code(), ErrorCode::Session(-18 | -19)) && !key_load_failed(err)
        })
    {
        result = session.userauth_pubkey_memory(&auth.user, None, private_key, passphrase);
    }

    result.map_err(|err| {
        if encrypted && key_load_failed(&err) {
            "ssh_key_passphrase_invalid".into()
        } else {
            error_with_log("Key authentication failed", err)
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_openssh_and_pem_encryption() {
        let openssh = |cipher: &[u8]| {
            let mut header = b"openssh-key-v1\0".to_vec();
            header.extend_from_slice(&(cipher.len() as u32).to_be_bytes());
            header.extend_from_slice(cipher);
            format!(
                "-----BEGIN OPENSSH PRIVATE KEY-----\n{}\n-----END OPENSSH PRIVATE KEY-----",
                STANDARD.encode(header)
            )
        };
        assert!(key_is_encrypted(&openssh(b"aes256-ctr")));
        assert!(!key_is_encrypted(&openssh(b"none")));
        assert!(key_is_encrypted("-----BEGIN ENCRYPTED PRIVATE KEY-----"));
        assert!(key_is_encrypted(
            "-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED"
        ));
        assert!(!key_is_encrypted(
            "-----BEGIN OPENSSH PRIVATE KEY-----\ninvalid"
        ));
    }

    #[test]
    fn distinguishes_plain_public_keys_from_certificates() {
        assert!(is_user_certificate(
            "ssh-ed25519-cert-v01@openssh.com abc fixture"
        ));
        assert!(!is_user_certificate("ssh-ed25519 abc fixture"));
        assert_eq!(
            paired_private_key(Path::new("id_ed25519-cert.pub")),
            Some(PathBuf::from("id_ed25519"))
        );
        assert_eq!(
            sibling_certificate(Path::new("id_ed25519")),
            PathBuf::from("id_ed25519-cert.pub")
        );
    }
}
