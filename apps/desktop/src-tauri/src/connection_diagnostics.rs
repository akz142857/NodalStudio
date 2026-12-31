//! Safe connection-test diagnostics: never echo driver messages or credentials.
use serde::Serialize;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionFailure {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<&'static str>,
    pub stage: &'static str,
    pub message: String,
    pub ssh_connected: bool,
}
impl ConnectionFailure {
    pub fn new(stage: &'static str, message: impl Into<String>) -> Self {
        Self {
            code: None,
            stage,
            message: message.into(),
            ssh_connected: false,
        }
    }
    pub fn with_code(mut self, code: &'static str) -> Self {
        self.code = Some(code);
        self
    }
    pub fn after_ssh(mut self, connected: bool) -> Self {
        self.ssh_connected = connected;
        self
    }
}
impl std::fmt::Display for ConnectionFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.stage, self.message)
    }
}
pub fn database(error: &sqlx::Error) -> ConnectionFailure {
    use sqlx::Error;
    let (code, stage, message) = match error {
        // A fresh MySQL 8 login can require a secure transport even when
        // a previous connection to this account succeeded without TLS.
        Error::Configuration(reason)
            if reason.to_string().starts_with("RSA auth backend disabled;") =>
        {
            (
                "mysqlLoginRequiresTls",
                "tls",
                "This MySQL login requires TLS. Choose Require or Verify full and test again.",
            )
        }
        Error::Tls(_) => (
            "tlsHandshake",
            "tls",
            "TLS handshake or certificate verification failed. Check the CA certificate, database hostname, and client certificate/key.",
        ),
        Error::Database(error) if rejected_unencrypted(error.as_ref()) => (
            "unencryptedConnectionRejected",
            "tls",
            "The database rejected the unencrypted connection. Choose Require or Verify full in the TLS tab and test again.",
        ),
        Error::Database(error) => match error.code().as_deref() {
            Some("28P01" | "28000" | "1045" | "1698") => (
                "authenticationRejected",
                "database",
                "Database authentication was rejected. Check the database username, password, and server access rules.",
            ),
            Some("3D000" | "1049") => (
                "databaseMissing",
                "database",
                "The database does not exist. Check its name.",
            ),
            Some("42501" | "1044" | "1142") => (
                "permissionDenied",
                "database",
                "The account does not have permission to access this database or read its metadata.",
            ),
            _ => (
                "requestRejected",
                "database",
                "The database rejected the connection or metadata request. Check database access rules and permissions.",
            ),
        },
        Error::Io(_) | Error::PoolTimedOut => (
            "unreachable",
            "database",
            "Could not reach the database or complete its handshake. Check its host, port, network, and server availability. With SSH enabled, the database must be reachable from the jump host.",
        ),
        _ => (
            "identityUnavailable",
            "database",
            "Could not read database identity. Check server compatibility and metadata permissions.",
        ),
    };
    ConnectionFailure::new(stage, message).with_code(code)
}

fn rejected_unencrypted(error: &dyn sqlx::error::DatabaseError) -> bool {
    const ER_SECURE_TRANSPORT_REQUIRED: u16 = 3159;
    error
        .try_downcast_ref::<sqlx::mysql::MySqlDatabaseError>()
        .is_some_and(|error| error.number() == ER_SECURE_TRANSPORT_REQUIRED)
        || (error.code().as_deref() == Some("28000")
            && postgres_hba_rejected_unencrypted(error.message()))
}

fn postgres_hba_rejected_unencrypted(message: &str) -> bool {
    (message.starts_with("no pg_hba.conf entry for host ")
        || message.starts_with("pg_hba.conf rejects connection for host "))
        && (message.ends_with(", no encryption") || message.ends_with(", SSL off"))
}

pub fn postgres(error: postgres_adapter::PostgresAdapterError) -> ConnectionFailure {
    match error {
        postgres_adapter::PostgresAdapterError::Database(error) => database(&error),
        _ => ConnectionFailure::new("database", "Could not read PostgreSQL metadata."),
    }
}
pub fn mysql(error: mysql_adapter::MySqlAdapterError) -> ConnectionFailure {
    match error {
        mysql_adapter::MySqlAdapterError::Database(error)
        | mysql_adapter::MySqlAdapterError::Metadata { source: error, .. } => database(&error),
        _ => ConnectionFailure::new("database", "Could not read MySQL metadata."),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn mysql_full_auth_reports_a_tls_action_without_exposing_driver_details() {
        let failure = database(&sqlx::Error::Configuration(
            "RSA auth backend disabled; internal driver details".into(),
        ));
        assert_eq!(failure.stage, "tls");
        assert_eq!(failure.code, Some("mysqlLoginRequiresTls"));
        assert!(!failure.message.contains("internal"));
        assert_eq!(
            database(&sqlx::Error::Configuration("unrelated option".into())).code,
            Some("identityUnavailable")
        );
    }
    #[test]
    fn identifies_tls_without_exposing_driver_secrets() {
        let failure = database(&sqlx::Error::Tls(
            std::io::Error::other("private-key-material").into(),
        ));
        assert_eq!(failure.stage, "tls");
        assert_eq!(failure.code, Some("tlsHandshake"));
        assert!(!failure.message.contains("private-key-material"));
        assert!(!failure.ssh_connected);
    }
    #[test]
    fn recognizes_plaintext_postgres_access_errors_without_mislabeling_other_rejections() {
        let no_rule =
            "no pg_hba.conf entry for host \"192.0.2.1\", user \"fixture\", database \"postgres\"";
        assert!(postgres_hba_rejected_unencrypted(&format!(
            "{no_rule}, no encryption"
        )));
        assert!(postgres_hba_rejected_unencrypted(&format!(
            "{no_rule}, SSL off"
        )));
        assert!(!postgres_hba_rejected_unencrypted(&format!(
            "{no_rule}, SSL encryption"
        )));
        assert!(!postgres_hba_rejected_unencrypted(
            "password authentication failed for user \"fixture\""
        ));
    }
    #[test]
    fn database_timeout_does_not_claim_tls_or_ssh_failed() {
        let failure = database(&sqlx::Error::PoolTimedOut).after_ssh(true);
        assert_eq!(failure.stage, "database");
        assert!(failure.ssh_connected);
        assert_eq!(
            serde_json::to_value(&failure).unwrap()["code"],
            "unreachable"
        );
        assert!(failure.message.contains("jump host"));
    }
    #[tokio::test]
    async fn preflight_reports_tls_and_ssh_configuration_separately() {
        let base = serde_json::json!({
            "displayName": "Test", "host": "localhost", "port": 5432,
            "database": "postgres", "username": "postgres", "password": "test-only",
            "databaseType": "postgreSql", "sslMode": "verifyFull",
            "security": { "tls": { "caCertificate": "/nonexistent/nodal-test-ca.pem" } }
        });
        let error = crate::prepare_connection_test(serde_json::from_value(base.clone()).unwrap())
            .err()
            .unwrap();
        assert_eq!(error.stage, "tls");
        assert!(!error.ssh_connected);
        let mut ssh = base;
        ssh["security"] = serde_json::json!({ "tls": {}, "ssh": {
            "host": "jump.example", "port": 22, "username": "test", "authentication": "password"
        }});
        let error = crate::prepare_connection_test(serde_json::from_value(ssh).unwrap())
            .err()
            .unwrap();
        if crate::purchase::IS_MAS {
            assert_eq!(error.stage, "configuration");
            assert_eq!(error.code, Some("sshKnownHostsRequired"));
            assert!(error.message.contains("known_hosts"));
        } else {
            assert_eq!(error.stage, "ssh");
            assert!(error.message.contains("password"));
        }
        assert!(!error.ssh_connected);
    }
}
