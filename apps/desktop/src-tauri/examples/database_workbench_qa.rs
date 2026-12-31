//! Local acceptance only. Use Scripts/database-native/run.py to build and launch.
#[cfg(debug_assertions)]
fn main() -> Result<(), &'static str> {
    let raw_config = option_env!("TAURI_CONFIG").ok_or("run the Database QA runner")?;
    let config: serde_json::Value = serde_json::from_str(raw_config).expect("QA configuration");
    assert_eq!(
        config["identifier"],
        "com.claycosmos.nodalstudio.database-qa"
    );
    assert_eq!(config["build"]["devUrl"], "http://127.0.0.1:16847");
    assert_eq!(std::env::var("NODAL_DATABASE_QA").as_deref(), Ok("1"));
    keyring::set_default_credential_builder(Box::<memory::TestKeyring>::default());
    nodalstudio_desktop_lib::run();
    Ok(())
}

// A profile is reopened through a fresh Entry on every query. Keep the mock
// shared by key within this process, without touching the operating system vault.
#[cfg(debug_assertions)]
mod memory {
    use keyring::credential::{Credential, CredentialApi, CredentialBuilderApi};
    use keyring::mock::MockCredential;
    use std::{
        any::Any,
        collections::HashMap,
        sync::{Arc, Mutex},
    };

    type Slot = (Option<String>, String, String);
    #[derive(Default)]
    pub struct TestKeyring(Mutex<HashMap<Slot, Arc<MockCredential>>>);
    struct Entry(Arc<MockCredential>);

    impl CredentialBuilderApi for TestKeyring {
        fn build(
            &self,
            target: Option<&str>,
            service: &str,
            user: &str,
        ) -> keyring::Result<Box<Credential>> {
            let slot = (
                target.map(str::to_owned),
                service.to_owned(),
                user.to_owned(),
            );
            let mut slots = self.0.lock().expect("test credentials");
            Ok(Box::new(Entry(slots.entry(slot).or_default().clone())))
        }
        fn as_any(&self) -> &dyn Any {
            self
        }
    }

    impl CredentialApi for Entry {
        fn get_secret(&self) -> keyring::Result<Vec<u8>> {
            self.0.get_secret()
        }
        fn set_secret(&self, secret: &[u8]) -> keyring::Result<()> {
            self.0.set_secret(secret)
        }
        fn delete_credential(&self) -> keyring::Result<()> {
            self.0.delete_credential()
        }
        fn as_any(&self) -> &dyn Any {
            self
        }
    }
}

#[cfg(not(debug_assertions))]
fn main() {
    panic!("The database QA host is for debug builds only.");
}
