//! Safe access to macOS filesystem primitives without leaking `unsafe` into callers.
#![cfg(target_os = "macos")]

mod private_file;

pub use private_file::{
    MAX_PRIVATE_FILE_BYTES, darwin_user_temp_dir, pty_slave_name, remove_private_file,
    write_private_file_atomic,
};

use std::os::fd::{AsRawFd, BorrowedFd};

#[repr(C)]
struct VolumeUuid {
    length: u32,
    returned: libc::attribute_set_t,
    uuid: [u8; 16],
}

/// Reads the volume UUID from the open descriptor without resolving the path
/// again. Returns `None` if the filesystem does not provide a UUID.
pub fn volume_uuid(file: BorrowedFd<'_>) -> Option<[u8; 16]> {
    let mut attributes = libc::attrlist {
        bitmapcount: libc::ATTR_BIT_MAP_COUNT,
        reserved: 0,
        commonattr: libc::ATTR_CMN_RETURNED_ATTRS,
        volattr: libc::ATTR_VOL_INFO | libc::ATTR_VOL_UUID,
        dirattr: 0,
        fileattr: 0,
        forkattr: 0,
    };
    let mut data = VolumeUuid {
        length: 0,
        returned: libc::attribute_set_t {
            commonattr: 0,
            volattr: 0,
            dirattr: 0,
            fileattr: 0,
            forkattr: 0,
        },
        uuid: [0; 16],
    };
    let size = std::mem::size_of_val(&data);
    // SAFETY: The borrowed descriptor remains open for the call. Darwin writes
    // a 32-bit byte length, the returned attribute bitmap, and the 16-byte UUID
    // for the requested volume attribute.
    let result = unsafe {
        libc::fgetattrlist(
            file.as_raw_fd(),
            (&raw mut attributes).cast(),
            (&raw mut data).cast(),
            size,
            0,
        )
    };
    let returned_uuid = data.returned.volattr & libc::ATTR_VOL_UUID != 0;
    (result == 0 && returned_uuid && data.length as usize == size && data.uuid != [0; 16])
        .then_some(data.uuid)
}

#[cfg(test)]
mod tests {
    use std::fs::File;
    use std::os::fd::AsFd;

    use super::volume_uuid;

    #[test]
    fn reads_a_stable_non_zero_volume_uuid_for_paths_on_the_same_volume() {
        let temp_dir = std::env::temp_dir();
        let first = File::open(&temp_dir).unwrap();
        let second = File::open(&temp_dir).unwrap();
        let first_uuid = volume_uuid(first.as_fd()).expect("temp volume should expose a UUID");
        let second_uuid = volume_uuid(second.as_fd()).expect("temp volume should expose a UUID");
        assert_ne!(first_uuid, [0; 16]);
        assert_eq!(first_uuid, second_uuid);
    }
}
