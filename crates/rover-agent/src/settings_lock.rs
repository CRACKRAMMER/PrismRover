//! A host settings transaction owns its lock only until the operation ends.
use rover_crypto::atomic;
use std::fs::{File, TryLockError};
use std::path::Path;

#[must_use = "keep this guard until the settings operation finishes"]
pub(crate) struct SettingsLock(File);

impl SettingsLock {
    pub(crate) fn acquire(path: &Path) -> Result<Self, TryLockError> {
        let file = atomic::open_private_lock(path).map_err(TryLockError::Error)?;
        file.try_lock()?;
        Ok(Self(file))
    }

    #[cfg(all(test, unix))]
    pub(crate) fn duplicate_descriptor(&self) -> std::io::Result<File> {
        self.0.try_clone()
    }
}

impl Drop for SettingsLock {
    fn drop(&mut self) {
        // A concurrent fork can temporarily retain another descriptor until
        // exec. Closing just our copy could leave the next transaction busy.
        let _ = self.0.unlock();
    }
}
