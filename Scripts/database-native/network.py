"""Run one isolated desktop write test against a disposable loopback database."""
import argparse
import os
from pathlib import Path
import secrets
import subprocess
import sys
import time

RUNNER = Path(__file__).with_name("run.py")


def run():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--engine", choices=["postgres", "mysql"], required=True)
    parser.add_argument("--delayed-commit", action="store_true",
                        help="Delay the PostgreSQL commit acknowledgement past the client deadline")
    parser.add_argument("--dist", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    postgres = args.engine == "postgres"
    if args.delayed_commit and not postgres:
        parser.error("--delayed-commit requires PostgreSQL")
    image, port = ("postgres:17-alpine", 5432) if postgres else ("mysql:8.4", 3306)
    password = secrets.token_urlsafe(24)
    database, user = "nodal_qa", "nodalqa"
    if postgres:
        config = dict(POSTGRES_DB=database, POSTGRES_USER=user, POSTGRES_PASSWORD=password)
        client_secret = "PGPASSWORD"
        client = ["psql", "-XAt", "-F", "\t", "-v", "ON_ERROR_STOP=1", "-h", "127.0.0.1",
                  "-U", user, "-d", database]
    else:
        config = dict(MYSQL_DATABASE=database, MYSQL_USER=user, MYSQL_PASSWORD=password,
                      MYSQL_ROOT_PASSWORD=secrets.token_urlsafe(24))
        client_secret = "MYSQL_PWD"
        client = ["mysql", "--protocol=TCP", "--connect-timeout=2", "-h", "127.0.0.1",
                  "-u", user, "-D", database, "--batch", "--skip-column-names"]
    name = "nodal-qa-" + secrets.token_hex(12)
    start = ["docker", "run", "--rm", "--detach", "--name", name, "--publish", f"127.0.0.1::{port}"]
    for key in config:
        start.extend(["--env", key])

    def query(sql, check=True):
        return subprocess.run(["docker", "exec", "-i", "--env", client_secret, name, *client],
                              input=sql, capture_output=True, text=True, timeout=10, check=check,
                              env={**os.environ, client_secret: password})

    try:
        subprocess.run([*start, image], check=True, env={**os.environ, **config})
        endpoint = subprocess.check_output(["docker", "port", name, f"{port}/tcp"], text=True).strip()
        host, published = endpoint.rsplit(":", 1)
        if host != "127.0.0.1" or not published.isdecimal():
            raise RuntimeError("Unexpected database port binding")
        # Both images run a temporary socket-only server during initialization.
        until = time.monotonic() + 100
        while query("SELECT 1;", check=False).returncode:
            if time.monotonic() > until:
                raise TimeoutError(f"{image} did not become ready on TCP")
            time.sleep(1)
        query("CREATE TABLE orders (id INT PRIMARY KEY, note VARCHAR(80) NOT NULL);"
              "INSERT INTO orders VALUES (1, 'qa-original'), (2, 'qa-unchanged');"
              "CREATE VIEW qa_rollup AS SELECT id, note FROM orders;")
        if args.delayed_commit:
            query("""
                CREATE TABLE qa_receipts (order_id INT NOT NULL);
                CREATE FUNCTION qa_late_ack() RETURNS TRIGGER LANGUAGE plpgsql AS $$
                BEGIN
                    INSERT INTO qa_receipts VALUES (NEW.id);
                    PERFORM pg_sleep(6);
                    RETURN NEW;
                END $$;
                CREATE CONSTRAINT TRIGGER qa_commit AFTER UPDATE ON orders
                    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION qa_late_ack();
            """)
        command = [sys.executable, str(RUNNER), "--network-engine", args.engine,
                   "--network-port", published, "--output", str(args.output)]
        if args.delayed_commit:
            command.append("--delayed-commit")
        if args.dist:
            command.extend(["--dist", str(args.dist)])
        subprocess.run(command, check=True, env={**os.environ, "NODAL_QA_NETWORK_PASSWORD": password})
        rows = query("SELECT id, note FROM orders ORDER BY id;").stdout.splitlines()
        if rows != ["1\tqa-committed-ui", "2\tqa-unchanged"]:
            raise RuntimeError("Independent database readback did not match the UI write")
        if query("SELECT id, note FROM qa_rollup ORDER BY id;").stdout.splitlines() != rows:
            raise RuntimeError("Published data diverged after editing a local draft")
        if args.delayed_commit and query("SELECT order_id FROM qa_receipts;").stdout.splitlines() != ["1"]:
            raise RuntimeError("Delayed update did not commit exactly once")
        print(f"Verified {image} committed row and untouched control row", flush=True)
    finally:
        # The --rm container may already be gone if startup failed.
        cleanup = subprocess.run(["docker", "rm", "--force", name], capture_output=True, text=True)
        if cleanup.returncode and "No such container" not in cleanup.stderr:
            cleanup.check_returncode()


if __name__ == "__main__":
    run()
