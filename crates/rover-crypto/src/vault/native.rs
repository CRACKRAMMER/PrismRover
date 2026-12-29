//! OS credential backends. No key material is passed to another process on
//! the command line. The caller holds the vault lock for the entire operation.
use base64::Engine;
use rand::{rngs::OsRng, RngCore};

#[cfg(target_os = "macos")]
pub(super) fn keychain(service: &str, account: &str, create: bool) -> Option<[u8; 32]> {
    use security_framework::os::macos::{keychain::SecKeychain, passwords::find_generic_password};
    use security_framework_sys::base::errSecItemNotFound;
    // Keep the service, account and encoding from the older CLI backend.
    // Only an explicit "not found" may create an item. Never update one.
    match find_generic_password(None, service, account) {
        Ok((password, _)) => {
            super::decode_kek_b64(std::str::from_utf8(password.as_ref()).ok()?.trim())
        }
        Err(error) if create && error.code() == errSecItemNotFound => {
            let mut key = [0; 32];
            OsRng.fill_bytes(&mut key);
            let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(key);
            SecKeychain::default()
                .ok()?
                .add_generic_password(service, account, encoded.as_bytes())
                .ok()?;
            Some(key)
        }
        Err(_) => None,
    }
}

#[cfg(any(test, target_os = "windows"))]
fn wrapped_file(
    path: &std::path::Path,
    create: bool,
    protect: impl FnOnce(&[u8; 32]) -> Option<Vec<u8>>,
    open: impl FnOnce(&[u8]) -> Option<[u8; 32]>,
) -> Option<[u8; 32]> {
    use base64::engine::general_purpose::STANDARD;
    use std::{
        fs,
        io::{ErrorKind, Write},
    };
    // An inaccessible, truncated or unopenable file is not permission to
    // replace it. Preserve the only copy for recovery under the original user.
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if !meta.is_file() || meta.len() > 64 * 1024 {
                return None;
            }
            let wrapped = STANDARD
                .decode(crate::atomic::read_private(path, 64 * 1024).ok()?.trim())
                .ok()?;
            if wrapped.is_empty() {
                return None;
            }
            return open(&wrapped);
        }
        Err(e) if create && e.kind() == ErrorKind::NotFound => {}
        Err(_) => return None,
    }
    let mut key = [0; 32];
    OsRng.fill_bytes(&mut key);
    let wrapped = protect(&key)?;
    if wrapped.is_empty() {
        return None;
    }
    let mut file = tempfile::NamedTempFile::new_in(path.parent()?).ok()?;
    writeln!(file, "{}", STANDARD.encode(wrapped)).ok()?;
    file.as_file().sync_all().ok()?;
    file.persist_noclobber(path).ok()?;
    Some(key)
}

#[cfg(target_os = "windows")]
pub(super) fn dpapi(path: &std::path::Path, create: bool) -> Option<[u8; 32]> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{
            CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        },
    };
    use zeroize::Zeroize;

    fn call<T>(bytes: &[u8], protect: bool, read: impl FnOnce(&[u8]) -> Option<T>) -> Option<T> {
        let input = CRYPT_INTEGER_BLOB {
            cbData: bytes.len().try_into().ok()?,
            pbData: bytes.as_ptr().cast_mut(),
        };
        let mut output = CRYPT_INTEGER_BLOB::default();
        // SAFETY: DPAPI borrows the input only during the synchronous call.
        // Both modes use the current user's scope and forbid prompting.
        let ok = unsafe {
            if protect {
                CryptProtectData(
                    &input,
                    null(),
                    null(),
                    null(),
                    null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut output,
                )
            } else {
                CryptUnprotectData(
                    &input,
                    null_mut(),
                    null(),
                    null(),
                    null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut output,
                )
            }
        };
        if ok == 0 || output.pbData.is_null() {
            return None;
        }
        // SAFETY: a successful DPAPI call returned a LocalAlloc buffer with
        // cbData initialized bytes. Copy out before wiping and freeing it once.
        unsafe {
            let buffer = std::slice::from_raw_parts_mut(output.pbData, output.cbData as usize);
            let value = read(buffer);
            buffer.zeroize();
            LocalFree(output.pbData.cast());
            value
        }
    }
    wrapped_file(
        path,
        create,
        |k| call(k, true, |b| Some(b.to_vec())),
        |b| call(b, false, |k| k.try_into().ok()),
    )
}

#[cfg(test)]
mod tests {
    use super::wrapped_file;
    #[test]
    fn os_failure_or_missing_key_never_overwrites_an_existing_vault() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("temporary");
        let no_create = |_: &[u8; 32]| -> Option<Vec<u8>> { panic!("unexpected creation") };
        assert!(wrapped_file(&path, false, no_create, |_| None).is_none());
        assert!(!path.exists());
        assert!(wrapped_file(&path, true, |_| None, |_| None).is_none());
        assert!(!path.exists());
        let blob = b"fixture: protected value";
        assert!(wrapped_file(&path, true, |_| Some(blob.to_vec()), |_| None).is_some());
        let saved = std::fs::read(&path).unwrap();
        assert!(wrapped_file(&path, true, no_create, |_| None).is_none());
        assert_eq!(std::fs::read(&path).unwrap(), saved);
        assert_eq!(
            wrapped_file(&path, false, no_create, |value| (value == blob)
                .then_some([7; 32])),
            Some([7; 32])
        );
        std::fs::write(&path, "damaged!").unwrap();
        assert!(wrapped_file(&path, true, no_create, |_| None).is_none());
        assert_eq!(std::fs::read(&path).unwrap(), b"damaged!");
    }
}
