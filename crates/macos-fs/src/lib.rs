//! Safe access to the macOS volume UUID of an open file descriptor.
#![cfg(target_os = "macos")]

use std::os::fd::{AsRawFd, BorrowedFd};

#[repr(C)]
struct VolumeUuid {
    length: u32,
    uuid: [u8; 16],
}

/// Reads the volume UUID from the open descriptor without resolving the path
/// again. Returns `None` if the filesystem does not provide a UUID.
pub fn volume_uuid(file: BorrowedFd<'_>) -> Option<[u8; 16]> {
    let mut attributes = libc::attrlist {
        bitmapcount: libc::ATTR_BIT_MAP_COUNT,
        reserved: 0,
        commonattr: 0,
        volattr: libc::ATTR_VOL_INFO | libc::ATTR_VOL_UUID,
        dirattr: 0,
        fileattr: 0,
        forkattr: 0,
    };
    let mut data = VolumeUuid {
        length: 0,
        uuid: [0; 16],
    };
    let size = std::mem::size_of_val(&data);
    // SAFETY: The borrowed descriptor remains open for the call. Darwin writes
    // a 32-bit byte length and a 16-byte UUID for the requested volume attribute.
    let result = unsafe {
        libc::fgetattrlist(
            file.as_raw_fd(),
            (&raw mut attributes).cast(),
            (&raw mut data).cast(),
            size,
            0,
        )
    };
    (result == 0 && data.length as usize == size && data.uuid != [0; 16]).then_some(data.uuid)
}
