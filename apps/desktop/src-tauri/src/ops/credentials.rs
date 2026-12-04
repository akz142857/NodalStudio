//! OS credential store wrapper for Ops SSH passwords and private key passphrases,
//! cryptographically bound to `(host, port, username, auth, proxy_jump, private_key_path)`
//! so synced or modified endpoints/bastions can never reuse a secret saved for a different target.
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::catalog::{OpsSshAuth, SshHostProfile};

const OPS_SSH_KEYRING_SERVICE: &str = "com.claycosmos.nodalstudio.ops.ssh";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SshSecretBinding {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth: OpsSshAuth,
    #[serde(default)]
    pub proxy_jump_host_id: Option<Uuid>,
    #[serde(default)]
    pub proxy_jump_raw: Option<String>,
    #[serde(default)]
    pub private_key_path: Option<String>,
}

impl SshSecretBinding {
    pub(crate) fn from_profile(profile: &SshHostProfile) -> Self {
        Self {
            host: profile.host.trim().to_ascii_lowercase(),
            port: profile.port,
            username: profile.username.trim().to_owned(),
            auth: profile.auth,
            proxy_jump_host_id: profile.proxy_jump_host_id,
            proxy_jump_raw: profile
                .proxy_jump_raw
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_owned),
            private_key_path: profile
                .private_key_path
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_owned),
        }
    }

    fn matches(&self, other: &Self) -> bool {
        self.host.eq_ignore_ascii_case(&other.host)
            && self.port == other.port
            && self.username == other.username
            && self.auth == other.auth
            && self.proxy_jump_host_id == other.proxy_jump_host_id
            && self.proxy_jump_raw == other.proxy_jump_raw
            && self.private_key_path == other.private_key_path
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BoundOpsSshSecret {
    host: String,
    port: u16,
    username: String,
    auth: OpsSshAuth,
    #[serde(default)]
    proxy_jump_host_id: Option<Uuid>,
    #[serde(default)]
    proxy_jump_raw: Option<String>,
    #[serde(default)]
    private_key_path: Option<String>,
    secret: String,
}

fn entry(host_id: Uuid) -> Result<keyring::Entry, String> {
    keyring::Entry::new(OPS_SSH_KEYRING_SERVICE, &host_id.to_string())
        .map_err(|_| "Unable to access the system credential store.".to_owned())
}

pub(crate) fn validate_secret(secret: &str) -> Result<(), String> {
    if secret.len() > 16_384 || secret.contains(['\n', '\r', '\0']) {
        return Err(
            "SSH passwords and passphrases cannot exceed 16,384 bytes or contain line breaks."
                .to_owned(),
        );
    }
    Ok(())
}

fn encode_bound_secret(binding: &SshSecretBinding, secret: &str) -> Result<String, String> {
    validate_secret(secret)?;
    serde_json::to_string(&BoundOpsSshSecret {
        host: binding.host.clone(),
        port: binding.port,
        username: binding.username.clone(),
        auth: binding.auth,
        proxy_jump_host_id: binding.proxy_jump_host_id,
        proxy_jump_raw: binding.proxy_jump_raw.clone(),
        private_key_path: binding.private_key_path.clone(),
        secret: secret.to_owned(),
    })
    .map_err(|_| "Unable to encode SSH credential.".to_owned())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum CredentialLookup {
    Bound(String),
    LegacyUnbound,
    BindingMismatch,
    Missing,
}

impl CredentialLookup {
    pub(crate) const fn is_bound(&self) -> bool {
        matches!(self, Self::Bound(_))
    }

    pub(crate) const fn needs_rebind(&self) -> bool {
        matches!(self, Self::LegacyUnbound | Self::BindingMismatch)
    }

    pub(crate) fn rebind_error(&self, auth: OpsSshAuth) -> Option<String> {
        match (self, auth) {
            (Self::LegacyUnbound, OpsSshAuth::Password) => Some(
                "Saved SSH password from an earlier version must be re-entered and saved in Edit Host to bind it to this host, port, username, and ProxyJump settings."
                    .to_owned(),
            ),
            (Self::LegacyUnbound, OpsSshAuth::PrivateKey) => Some(
                "Saved SSH key passphrase from an earlier version must be re-entered and saved in Edit Host to bind it to this host, port, username, and key file (or clear it if no passphrase is needed)."
                    .to_owned(),
            ),
            (Self::BindingMismatch, OpsSshAuth::Password) => Some(
                "Saved SSH password does not match this host's current host, port, username, or ProxyJump settings. Re-enter and save it in Edit Host to rebind it."
                    .to_owned(),
            ),
            (Self::BindingMismatch, OpsSshAuth::PrivateKey) => Some(
                "Saved SSH key passphrase does not match this host's current host, port, username, ProxyJump, or key file settings. Re-enter and save it in Edit Host to rebind it (or clear it if not needed)."
                    .to_owned(),
            ),
            _ => None,
        }
    }
}

pub(crate) fn classify_stored_secret(raw: &str, expected: &SshSecretBinding) -> CredentialLookup {
    if raw.is_empty() {
        return CredentialLookup::Missing;
    }
    let Ok(parsed) = serde_json::from_str::<BoundOpsSshSecret>(raw) else {
        return CredentialLookup::LegacyUnbound;
    };
    let stored = SshSecretBinding {
        host: parsed.host,
        port: parsed.port,
        username: parsed.username,
        auth: parsed.auth,
        proxy_jump_host_id: parsed.proxy_jump_host_id,
        proxy_jump_raw: parsed.proxy_jump_raw,
        private_key_path: parsed.private_key_path,
    };
    if stored.matches(expected) {
        CredentialLookup::Bound(parsed.secret)
    } else {
        CredentialLookup::BindingMismatch
    }
}

pub(crate) fn save_bound_secret(
    host_id: Uuid,
    binding: &SshSecretBinding,
    secret: &str,
) -> Result<(), String> {
    let encoded = encode_bound_secret(binding, secret)?;
    entry(host_id)?
        .set_password(&encoded)
        .map_err(|_| "Unable to save the SSH credential in the system credential store.".to_owned())
}

pub(crate) fn inspect_secret(
    host_id: Uuid,
    expected: &SshSecretBinding,
) -> Result<CredentialLookup, String> {
    match entry(host_id)?.get_password() {
        Ok(raw) => Ok(classify_stored_secret(&raw, expected)),
        Err(keyring::Error::NoEntry) => Ok(CredentialLookup::Missing),
        Err(_) => {
            Err("Unable to read the SSH credential from the system credential store.".to_owned())
        }
    }
}

#[allow(dead_code)]
pub(crate) fn load_bound_secret(
    host_id: Uuid,
    expected: &SshSecretBinding,
) -> Result<Option<String>, String> {
    match inspect_secret(host_id, expected)? {
        CredentialLookup::Bound(secret) => Ok(Some(secret)),
        CredentialLookup::LegacyUnbound
        | CredentialLookup::BindingMismatch
        | CredentialLookup::Missing => Ok(None),
    }
}

#[allow(dead_code)]
pub(crate) fn has_bound_secret(host_id: Uuid, expected: &SshSecretBinding) -> bool {
    load_bound_secret(host_id, expected)
        .ok()
        .flatten()
        .is_some()
}

pub(crate) fn delete_secret(host_id: Uuid) {
    if let Ok(item) = entry(host_id) {
        let _ = item.delete_credential();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bound_secret_rejects_endpoint_proxy_jump_key_or_auth_changes() {
        let original = SshSecretBinding {
            host: "bastion.prod.example".into(),
            port: 22,
            username: "deploy".into(),
            auth: OpsSshAuth::Password,
            proxy_jump_host_id: None,
            proxy_jump_raw: None,
            private_key_path: None,
        };
        let encoded = encode_bound_secret(&original, "s3cr3t-pass").unwrap();
        assert_eq!(
            classify_stored_secret(&encoded, &original),
            CredentialLookup::Bound("s3cr3t-pass".into())
        );

        let mut wrong_host = original.clone();
        wrong_host.host = "attacker.example".into();
        assert_eq!(
            classify_stored_secret(&encoded, &wrong_host),
            CredentialLookup::BindingMismatch
        );

        let mut wrong_port = original.clone();
        wrong_port.port = 2222;
        assert_eq!(
            classify_stored_secret(&encoded, &wrong_port),
            CredentialLookup::BindingMismatch
        );

        let mut wrong_user = original.clone();
        wrong_user.username = "root".into();
        assert_eq!(
            classify_stored_secret(&encoded, &wrong_user),
            CredentialLookup::BindingMismatch
        );

        let mut wrong_auth = original.clone();
        wrong_auth.auth = OpsSshAuth::PrivateKey;
        assert_eq!(
            classify_stored_secret(&encoded, &wrong_auth),
            CredentialLookup::BindingMismatch
        );

        // Injecting ProxyJump MUST reject the saved secret so SSH_ASKPASS cannot leak to attacker!
        let mut hijacked_jump = original.clone();
        hijacked_jump.proxy_jump_raw = Some("attacker@evil.example".into());
        assert_eq!(
            classify_stored_secret(&encoded, &hijacked_jump),
            CredentialLookup::BindingMismatch
        );

        let mut changed_key = original.clone();
        changed_key.private_key_path = Some("/tmp/other_key".into());
        assert_eq!(
            classify_stored_secret(&encoded, &changed_key),
            CredentialLookup::BindingMismatch
        );

        // Plaintext v1.7.10 secrets are classified as LegacyUnbound and never accepted as bound credentials.
        assert_eq!(
            classify_stored_secret("raw-plaintext-password", &original),
            CredentialLookup::LegacyUnbound
        );
        assert!(CredentialLookup::LegacyUnbound.needs_rebind());
        assert!(!CredentialLookup::LegacyUnbound.is_bound());
        assert!(CredentialLookup::BindingMismatch.needs_rebind());
        assert!(!CredentialLookup::BindingMismatch.is_bound());

        // Empty stored values map to Missing.
        assert_eq!(
            classify_stored_secret("", &original),
            CredentialLookup::Missing
        );
        assert!(!CredentialLookup::Missing.needs_rebind());
        assert!(!CredentialLookup::Missing.is_bound());

        // Rebind errors cover both Password and PrivateKey for LegacyUnbound and BindingMismatch.
        assert!(
            CredentialLookup::LegacyUnbound
                .rebind_error(OpsSshAuth::Password)
                .is_some()
        );
        assert!(
            CredentialLookup::LegacyUnbound
                .rebind_error(OpsSshAuth::PrivateKey)
                .is_some()
        );
        assert!(
            CredentialLookup::BindingMismatch
                .rebind_error(OpsSshAuth::Password)
                .is_some()
        );
        assert!(
            CredentialLookup::BindingMismatch
                .rebind_error(OpsSshAuth::PrivateKey)
                .is_some()
        );
        assert!(
            CredentialLookup::LegacyUnbound
                .rebind_error(OpsSshAuth::Agent)
                .is_none()
        );
        assert!(
            CredentialLookup::Missing
                .rebind_error(OpsSshAuth::Password)
                .is_none()
        );
    }
}
