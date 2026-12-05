use std::{fs, sync::Barrier, thread};

use super::*;

fn store(directory: &tempfile::TempDir) -> CelebrationStore {
    CelebrationStore {
        directory: directory.path().to_owned(),
        namespace: "upgrade-celebration-test",
    }
}

fn version(text: &str) -> Version {
    Version::parse(text).unwrap()
}

fn avatars(ids: &[&str]) -> Vec<String> {
    ids.iter().map(|id| (*id).to_owned()).collect()
}

fn notice(version: &str, portrait_id: &str) -> UpgradeCelebration {
    UpgradeCelebration {
        version: version.into(),
        portrait_id: portrait_id.into(),
    }
}

#[test]
fn first_launch_and_same_version_rebuild_show_nothing() {
    let directory = tempfile::tempdir().unwrap();
    let store = store(&directory);
    let ids = avatars(&["tesla"]);
    assert_eq!(store.prepare(&version("1.7.0+old"), &ids).unwrap(), None);
    assert_eq!(store.prepare(&version("1.7.0+new"), &ids).unwrap(), None);
    assert_eq!(
        store.prepare(&version("1.7.1"), &ids).unwrap(),
        Some(notice("1.7.1", "tesla"))
    );
}

#[test]
fn retry_keeps_pending_portrait_until_exact_claim() {
    let directory = tempfile::tempdir().unwrap();
    let initial = store(&directory);
    let initial_ids = avatars(&["tesla"]);
    let target = version("1.7.1");
    initial.prepare(&version("1.7.0"), &initial_ids).unwrap();
    initial.prepare(&target, &initial_ids).unwrap();

    let restarted = store(&directory);
    let ids = avatars(&["tesla", "picasso"]);
    assert_eq!(
        restarted.prepare(&target, &ids).unwrap(),
        Some(notice("1.7.1", "tesla"))
    );
    assert!(
        !restarted
            .claim(&target, &notice("1.7.1", "picasso"))
            .unwrap()
    );
    assert!(!restarted.claim(&target, &notice("1.7.0", "tesla")).unwrap());
    assert!(restarted.claim(&target, &notice("1.7.1", "tesla")).unwrap());
    assert!(!initial.claim(&target, &notice("1.7.1", "tesla")).unwrap());
    assert_eq!(restarted.prepare(&target, &ids).unwrap(), None);
    assert_eq!(
        restarted.prepare(&version("1.8.0"), &ids).unwrap(),
        Some(notice("1.8.0", "picasso"))
    );
}

#[test]
fn newer_version_supersedes_pending_notice_and_rollbacks_do_not_replay() {
    let directory = tempfile::tempdir().unwrap();
    let store = store(&directory);
    let ids = avatars(&["tesla"]);
    let intermediate = version("1.7.1");
    let target = version("1.9.0-beta.1");
    store.prepare(&version("1.7.0"), &ids).unwrap();
    store.prepare(&intermediate, &ids).unwrap();
    assert_eq!(
        store.prepare(&target, &ids).unwrap(),
        Some(notice("1.9.0-beta.1", "tesla"))
    );
    assert!(
        !store
            .claim(&intermediate, &notice("1.7.1", "tesla"))
            .unwrap()
    );
    assert_eq!(store.prepare(&intermediate, &ids).unwrap(), None);
    assert!(
        store
            .claim(&target, &notice("1.9.0-beta.1", "tesla"))
            .unwrap()
    );
    assert_eq!(store.prepare(&intermediate, &ids).unwrap(), None);
    assert_eq!(store.prepare(&target, &ids).unwrap(), None);
    assert_eq!(
        store.prepare(&version("1.9.0"), &ids).unwrap(),
        Some(notice("1.9.0", "tesla"))
    );
}

#[test]
fn damaged_version_state_seeds_a_new_baseline() {
    let directory = tempfile::tempdir().unwrap();
    let store = store(&directory);
    let ids = avatars(&["tesla"]);
    fs::write(
        store.path("json"),
        r#"{"highest_version":"corrupted","pending_portrait_id":"tesla"}"#,
    )
    .unwrap();
    assert_eq!(store.prepare(&version("1.7.0"), &ids).unwrap(), None);
    assert_eq!(
        store.prepare(&version("1.7.1"), &ids).unwrap(),
        Some(notice("1.7.1", "tesla"))
    );
}

#[test]
fn separate_instances_can_only_claim_once() {
    let directory = tempfile::tempdir().unwrap();
    let ids = avatars(&["tesla"]);
    let base = store(&directory);
    base.prepare(&version("1.7.0"), &ids).unwrap();
    base.prepare(&version("1.7.1"), &ids).unwrap();

    let barrier = Barrier::new(2);
    thread::scope(|scope| {
        let claim = || {
            let instance = store(&directory);
            barrier.wait();
            instance
                .claim(&version("1.7.1"), &notice("1.7.1", "tesla"))
                .unwrap()
        };
        let first = scope.spawn(claim);
        let second = scope.spawn(claim);
        assert_ne!(first.join().unwrap(), second.join().unwrap());
    });
}
