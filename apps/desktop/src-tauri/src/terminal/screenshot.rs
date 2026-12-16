//! Upload clipboard images on a second channel of the selected terminal's SSH connection.
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::ipc::{InvokeBody, Request};
use tauri::{AppHandle, Manager, State};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::TerminalState;
use super::ssh_channel::{command, while_online};

const MAX_BYTES: usize = 16 * 1024 * 1024;
const OFFLINE: &str = "[NODAL_TERM_ERR:OFFLINE] Offline mode stopped the screenshot upload.";
// sshd passes the command through the account's login shell first. Keep the
// outer command on one line, including for csh/tcsh single-quoted arguments.
const RECEIVER: &str = concat!(
    "set -eu; umask 077; ",
    r#"dir="/tmp/nodalstudio-$1"; file="$dir/screenshot.$2"; "#,
    r#"mkdir "$dir" || exit 1; "#,
    r#"cleanup() { rm -f "$file"; rmdir "$dir"; }; "#,
    r#"trap cleanup 0; trap "exit 1" HUP INT TERM; "#,
    r#"cat > "$file"; test "$(wc -c < "$file")" -eq "$3"; "#,
    r#"printf "%s\n" "$1"; trap - 0 HUP INT TERM"#,
);
static UPLOADS: Semaphore = Semaphore::const_new(3);

#[derive(Default)]
pub(super) struct ScreenshotUploadSlot(Mutex<Option<UploadTicket>>);

struct UploadTicket {
    id: Uuid,
    created: Instant,
    started: bool,
    cancel: CancellationToken,
}

struct UploadJob<'a> {
    slot: &'a ScreenshotUploadSlot,
    id: Uuid,
    cancel: CancellationToken,
}

impl ScreenshotUploadSlot {
    fn reserve(&self) -> Result<Uuid, String> {
        let mut slot = self
            .0
            .lock()
            .map_err(|_| "Could not prepare screenshot upload.")?;
        if slot.as_ref().is_some_and(|ticket| {
            ticket.started || ticket.created.elapsed() < Duration::from_mins(1)
        }) {
            return Err("A screenshot upload is already pending in this session.".into());
        }
        let id = Uuid::new_v4();
        *slot = Some(UploadTicket {
            id,
            created: Instant::now(),
            started: false,
            cancel: CancellationToken::new(),
        });
        Ok(id)
    }

    fn start(&self, id: Uuid) -> Result<UploadJob<'_>, String> {
        let mut slot = self
            .0
            .lock()
            .map_err(|_| "Could not start screenshot upload.")?;
        let ticket = slot
            .as_mut()
            .filter(|ticket| {
                ticket.id == id
                    && !ticket.started
                    && ticket.created.elapsed() < Duration::from_mins(1)
            })
            .ok_or("Screenshot upload was cancelled or expired.")?;
        ticket.started = true;
        Ok(UploadJob {
            slot: self,
            id,
            cancel: ticket.cancel.clone(),
        })
    }

    fn cancel(&self, id: Uuid) {
        if let Ok(mut slot) = self.0.lock()
            && let Some(ticket) = slot.as_ref().filter(|ticket| ticket.id == id)
        {
            ticket.cancel.cancel();
            if !ticket.started {
                *slot = None;
            }
        }
    }
}

impl Drop for UploadJob<'_> {
    fn drop(&mut self) {
        if let Ok(mut slot) = self.slot.0.lock()
            && slot.as_ref().is_some_and(|ticket| ticket.id == self.id)
        {
            *slot = None;
        }
    }
}

fn image_extension(bytes: &[u8]) -> Result<&'static str, String> {
    if bytes.len() > MAX_BYTES {
        return Err("Screenshots must be 16 MiB or smaller.".into());
    }
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Ok("png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Ok("jpg")
    } else {
        Err("Paste a PNG or JPEG screenshot.".into())
    }
}

fn receiver_command(id: Uuid, extension: &str, size: usize) -> String {
    format!("sh -c '{RECEIVER}' sh {id} {extension} {size}")
}

async fn verify_receipt(
    mut output: impl AsyncRead + Unpin,
    expected: &[u8],
) -> std::io::Result<bool> {
    let mut chunk = [0; 4096];
    let mut tail = Vec::with_capacity(chunk.len() + expected.len());
    loop {
        let count = output.read(&mut chunk).await?;
        if count == 0 {
            return Ok(tail == expected);
        }
        tail.extend_from_slice(&chunk[..count]);
        tail.drain(..tail.len().saturating_sub(expected.len()));
    }
}

async fn upload(socket: &Path, id: Uuid, bytes: &[u8], extension: &str) -> Result<String, String> {
    let mut child = command(socket)
        .arg(receiver_command(id, extension, bytes.len()))
        .spawn()
        .map_err(|_| "Could not open the SSH upload channel.")?;
    let mut input = child.stdin.take().ok_or("SSH upload input unavailable.")?;
    let output = child
        .stdout
        .take()
        .ok_or("SSH upload receipt unavailable.")?;
    let transfer = async {
        let send = async move {
            input.write_all(bytes).await?;
            drop(input); // EOF lets the receiver verify the exact byte count.
            Ok::<_, std::io::Error>(())
        };
        let receipt = format!("{id}\n");
        let ((), confirmed) = tokio::try_join!(send, verify_receipt(output, receipt.as_bytes()))?;
        Ok::<_, std::io::Error>(child.wait().await?.success() && confirmed)
    };
    let success = tokio::time::timeout(Duration::from_mins(1), transfer)
        .await
        .map_err(|_| "Screenshot upload timed out.")?
        .map_err(|_| "SSH screenshot transfer was interrupted.")?;
    if !success {
        return Err(
            "SSH upload failed. Check the connection, remote shell and write access to /tmp."
                .into(),
        );
    }
    Ok(format!("/tmp/nodalstudio-{id}/screenshot.{extension}"))
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn terminal_prepare_screenshot_upload(
    state: State<'_, TerminalState>,
    session_id: Uuid,
) -> Result<Uuid, String> {
    let session = state.get(session_id)?;
    session.ssh_transport()?;
    session.screenshot_upload.reserve()
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn terminal_cancel_screenshot_upload(
    state: State<'_, TerminalState>,
    session_id: Uuid,
    upload_id: Uuid,
) {
    if let Ok(session) = state.get(session_id) {
        session.screenshot_upload.cancel(upload_id);
    }
}

#[tauri::command]
pub(crate) async fn terminal_upload_screenshot(
    app: AppHandle,
    state: State<'_, TerminalState>,
    request: Request<'_>,
) -> Result<String, String> {
    let header_id = |name: &str| {
        request
            .headers()
            .get(name)
            .and_then(|id| id.to_str().ok())
            .and_then(|id| id.parse::<Uuid>().ok())
    };
    let session_id = header_id("x-nodal-session-id").ok_or("Missing SSH session ID.")?;
    let id = header_id("x-nodal-upload-id").ok_or("Missing screenshot upload ID.")?;
    let session = state.get(session_id)?;
    let job = session.screenshot_upload.start(id)?;
    let transport = session.ssh_transport()?;
    let cancelled = transport.cancellation();
    let _permit = UPLOADS
        .try_acquire()
        .map_err(|_| "Another screenshot upload is in progress. Try again shortly.")?;
    let bytes = match request.body() {
        InvokeBody::Raw(bytes) => std::borrow::Cow::Borrowed(bytes.as_slice()),
        // Tauri uses JSON arrays when the binary transport is unavailable.
        InvokeBody::Json(serde_json::Value::Array(values)) if values.len() <= MAX_BYTES => {
            let bytes: Option<Vec<u8>> = values
                .iter()
                .map(|v| u8::try_from(v.as_u64()?).ok())
                .collect();
            std::borrow::Cow::Owned(bytes.ok_or("Invalid image data.")?)
        }
        InvokeBody::Json(_) => return Err("Expected image data of 16 MiB or less.".into()),
    };
    let extension = image_extension(&bytes)?;
    let offline = app.state::<crate::AppState>().subscribe_offline();
    if crate::ops::is_offline_mode(&app).await? {
        return Err(OFFLINE.into());
    }
    tokio::select! {
        biased;
        () = cancelled.cancelled() => Err("The SSH session has ended.".into()),
        () = job.cancel.cancelled() => Err("Screenshot upload was cancelled.".into()),
        result = while_online(offline, OFFLINE.to_owned(), upload(transport.socket_path(), Uuid::new_v4(), &bytes, extension)) => result,
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::{PermissionsExt, symlink};
    use std::process::Stdio;
    use std::process::{Command as LocalCommand, Output};
    use tokio::sync::watch;

    const SAMPLE: &[u8] = b"\x89PNG\r\n\x1a\n\x00\xff\n$(false)";

    #[test]
    fn screenshot_cancellation_is_scoped_to_the_reserved_upload() {
        let slot = ScreenshotUploadSlot::default();
        let pending = slot.reserve().unwrap();
        slot.cancel(pending);
        assert!(slot.start(pending).is_err());

        let active = slot.reserve().unwrap();
        let job = slot.start(active).unwrap();
        slot.cancel(pending);
        assert!(!job.cancel.is_cancelled());
        slot.cancel(active);
        assert!(job.cancel.is_cancelled());
        assert!(slot.reserve().is_err());
        drop(job);
        assert!(slot.reserve().is_ok());
    }

    fn receive_with_shell(shell: &str, id: Uuid, expected: usize) -> Output {
        use std::io::Write;
        let mut child = LocalCommand::new(shell)
            .arg("-c")
            .arg(receiver_command(id, "png", expected))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(SAMPLE).ok();
        child.wait_with_output().unwrap()
    }

    fn receive(id: Uuid, expected: usize) -> Output {
        receive_with_shell("sh", id, expected)
    }

    #[test]
    fn receiver_runs_through_tcsh_login_shell() {
        assert!(!RECEIVER.contains(['\n', '\'']));
        if !Path::new("/bin/tcsh").exists() {
            return;
        }
        let id = Uuid::new_v4();
        let output = receive_with_shell("/bin/tcsh", id, SAMPLE.len());
        assert!(output.status.success());
        assert_eq!(output.stdout, format!("{id}\n").as_bytes());
        let dir = std::path::PathBuf::from(format!("/tmp/nodalstudio-{id}"));
        assert_eq!(fs::read(dir.join("screenshot.png")).unwrap(), SAMPLE);
        fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn validates_only_the_final_receipt_after_a_long_banner() {
        let expected = format!("{}\n", Uuid::new_v4());
        let mut output = vec![b'x'; 64 * 1024 - 8];
        output.extend_from_slice(expected.as_bytes());
        assert!(
            verify_receipt(output.as_slice(), expected.as_bytes())
                .await
                .unwrap()
        );
        output.push(b'x');
        assert!(
            !verify_receipt(output.as_slice(), expected.as_bytes())
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn offline_transition_cancels_in_flight_upload_and_prevents_resuming_it() {
        let (sender, offline) = watch::channel(false);
        let (started, wait_started) = tokio::sync::oneshot::channel();
        let (mut in_flight, stopped) = tokio::sync::oneshot::channel::<()>();
        let running = tokio::spawn(while_online(offline, OFFLINE.to_owned(), async {
            started.send(()).unwrap();
            stopped.await.map_err(|err| err.to_string())
        }));
        wait_started.await.unwrap();
        let queued = sender.subscribe();
        sender.send(true).unwrap();
        assert!(running.await.unwrap().unwrap_err().contains("Offline"));
        in_flight.closed().await;
        assert!(
            while_online(
                sender.subscribe(),
                OFFLINE.to_owned(),
                std::future::ready(Ok(()))
            )
            .await
            .is_err()
        );
        sender.send(false).unwrap();
        assert!(
            while_online(queued, OFFLINE.to_owned(), std::future::ready(Ok(())))
                .await
                .is_err()
        );
    }
    #[test]
    fn rejects_non_images_and_oversize_input() {
        assert_eq!(image_extension(SAMPLE).unwrap(), "png");
        assert_eq!(image_extension(&[0xff, 0xd8, 0xff, 0]).unwrap(), "jpg");
        assert!(image_extension(b"<svg/>").is_err());
        assert!(image_extension(&[]).is_err());
        let mut large = vec![0; MAX_BYTES + 1];
        large[..SAMPLE.len()].copy_from_slice(SAMPLE);
        assert!(image_extension(&large).is_err());
    }

    #[test]
    fn receiver_creates_private_files_and_removes_partial_transfers() {
        let id = Uuid::new_v4();
        let dir = std::path::PathBuf::from(format!("/tmp/nodalstudio-{id}"));
        assert!(!receive(id, SAMPLE.len() + 1).status.success());
        assert!(!dir.exists());
        let reply = receive(id, SAMPLE.len());
        let file = dir.join("screenshot.png");
        assert!(reply.status.success());
        assert_eq!(reply.stdout, format!("{id}\n").as_bytes());
        assert_eq!(fs::read(&file).unwrap(), SAMPLE);
        for (path, mode) in [(&dir, 0o700), (&file, 0o600)] {
            assert_eq!(
                fs::metadata(path).unwrap().permissions().mode() & 0o777,
                mode
            );
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn receiver_rejects_a_preexisting_symlink_without_touching_its_target() {
        let target = tempfile::tempdir().unwrap();
        let id = Uuid::new_v4();
        let link = format!("/tmp/nodalstudio-{id}");
        symlink(target.path(), &link).unwrap();
        assert!(!receive(id, SAMPLE.len()).status.success());
        assert!(fs::symlink_metadata(&link).unwrap().is_symlink());
        assert!(fs::read_dir(target.path()).unwrap().next().is_none());
        fs::remove_file(link).unwrap();
    }

    #[tokio::test]
    async fn missing_master_fails_without_authenticating_again() {
        let directory = tempfile::tempdir().unwrap();
        assert!(
            upload(
                &directory.path().join("missing"),
                Uuid::new_v4(),
                SAMPLE,
                "png"
            )
            .await
            .is_err()
        );
    }

    #[tokio::test]
    #[ignore = "run python3 Scripts/fixtures/ssh-screenshot/check.py"]
    async fn real_ssh_upload_and_offline_cleanup() {
        let fixture =
            std::path::PathBuf::from(std::env::var_os("NODAL_TEST_SCREENSHOT_FIXTURE").unwrap());
        let socket = fixture.join("master");
        let image = include_bytes!("../../icons/icon.png");
        let id = Uuid::new_v4();
        let result = upload(&socket, id, image, image_extension(image).unwrap())
            .await
            .unwrap();
        let dir = std::path::PathBuf::from(format!("/tmp/nodalstudio-{id}"));
        let file = dir.join("screenshot.png");
        assert_eq!(Path::new(&result), file);
        assert_eq!(fs::read(&file).unwrap(), image.as_slice());
        assert_eq!(
            fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
            0o700
        );
        fs::remove_dir_all(dir).unwrap();

        // Pause the remote reader after its first bytes, while the SSH channel
        // is backpressured, then toggle the same watch used by the desktop app.
        fs::write(fixture.join("slow"), []).unwrap();
        let id = Uuid::new_v4();
        let partial_dir = std::path::PathBuf::from(format!("/tmp/nodalstudio-{id}"));
        let (sender, offline) = watch::channel(false);
        let bytes = fs::read(fixture.join("large.png")).unwrap();
        let extension = image_extension(&bytes).unwrap();
        let stop = async {
            tokio::time::timeout(Duration::from_secs(10), async {
                while !fixture.join("reading").exists() {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
            .await
            .unwrap();
            let len = fs::metadata(partial_dir.join("screenshot.png"))
                .unwrap()
                .len();
            assert!(len > 0 && len < bytes.len() as u64);
            sender.send(true).unwrap();
        };
        let (result, ()) = tokio::join!(
            while_online(
                offline,
                OFFLINE.to_owned(),
                upload(&socket, id, &bytes, extension)
            ),
            stop
        );
        fs::write(fixture.join("resume"), []).unwrap();
        assert!(result.unwrap_err().contains("Offline"));
        tokio::time::timeout(Duration::from_secs(10), async {
            while partial_dir.exists() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the remote receiver should remove the partial upload");
    }
}
