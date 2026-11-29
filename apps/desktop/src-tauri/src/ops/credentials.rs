//! OS credential store wrapper for Ops SSH passwords and private key passphrases.
use uuid::Uuid;

const OPS_SSH_KEYRING_SERVICE: &str = "com.claycosmos.nodalstudio.ops.ssh";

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

pub(crate) fn save_secret(host_id: Uuid, secret: &str) -> Result<(), String> {
    validate_secret(secret)?;
    entry(host_id)?
        .set_password(secret)
        .map_err(|_| "Unable to save the SSH credential in the system credential store.".to_owned())
}

pub(crate) fn load_secret(host_id: Uuid) -> Result<Option<String>, String> {
    match entry(host_id)?.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => {
            Err("Unable to read the SSH credential from the system credential store.".to_owned())
        }
    }
}

pub(crate) fn has_secret(host_id: Uuid) -> bool {
    load_secret(host_id).ok().flatten().is_some()
}

pub(crate) fn delete_secret(host_id: Uuid) {
    if let Ok(item) = entry(host_id) {
        let _ = item.delete_credential();
    }
}
