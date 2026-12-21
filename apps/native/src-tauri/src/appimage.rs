// A portable AppImage's .desktop and icons live inside its private mount.
// Wayland compositors look up the GTK program name in the host XDG data dirs.
use std::{fs, io, path::Path};

const ID: &str = concat!(env!("PRODUCT_ID"), "-native");
const MARKER: &str = concat!("X-", env!("PRODUCT_MARKER"), "-AppImage=true");
const ICON: &[u8] = include_bytes!("../icons/icon.png");

pub fn register_icon() -> io::Result<()> {
    let (Some(image), Some(dirs)) = (std::env::var_os("APPIMAGE"), directories::BaseDirs::new())
    else {
        return Ok(());
    };
    let path = Path::new(&image);
    if path.is_absolute() && path.is_file() {
        register(dirs.data_dir(), path)?;
    }
    Ok(())
}

fn register(data: &Path, image: &Path) -> io::Result<()> {
    let Some(path) = image.to_str().filter(|s| !s.contains(char::is_control)) else {
        return Ok(());
    };
    // Escape desktop string values and Exec's double-quoted argument separately.
    let mut exec = String::new();
    for c in path.chars() {
        match c {
            '\\' => exec.push_str(r"\\\\"),
            '"' | '`' | '$' => {
                exec.push_str(r"\\");
                exec.push(c);
            }
            '%' => exec.push_str("%%"),
            _ => exec.push(c),
        }
    }
    let apps = data.join("applications");
    let desktop = apps.join(format!("{ID}.desktop"));
    let previous = match fs::read_to_string(&desktop) {
        Ok(s) if s.lines().any(|l| l == MARKER) => s,
        Ok(_) => return Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e),
    };
    let icons = data.join("icons/hicolor/512x512/apps");
    let icon = icons.join(format!("{ID}.png"));
    if icon.try_exists()? && previous.is_empty() && fs::read(&icon)? != ICON {
        return Ok(());
    }
    if !icon.try_exists()? || fs::read(&icon)? != ICON {
        fs::create_dir_all(&icons)?;
        crate::atomic_file::replace(&icon, ICON)?;
    }
    // Metadata only. Leave application menu entries to the user's AppImage manager.
    let name = env!("PRODUCT_NAME");
    let entry = format!("[Desktop Entry]\nType=Application\nName={name}\nNoDisplay=true\nExec=\"{exec}\"\nIcon={ID}\nStartupWMClass={ID}\n{MARKER}\n");
    if previous != entry {
        fs::create_dir_all(&apps)?;
        crate::atomic_file::replace(&desktop, entry.as_bytes())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relocates_only_managed_entries() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        register(root, Path::new("/home/名字/My 100%.AppImage")).unwrap();
        let desktop = root.join("applications/prism-rover-native.desktop");
        assert!(fs::read_to_string(&desktop)
            .unwrap()
            .contains("My 100%%.AppImage"));
        assert_eq!(
            fs::read(root.join("icons/hicolor/512x512/apps/prism-rover-native.png")).unwrap(),
            ICON
        );
        register(root, Path::new("/tmp/new.AppImage")).unwrap();
        assert!(fs::read_to_string(&desktop)
            .unwrap()
            .contains("/tmp/new.AppImage"));
        fs::write(&desktop, "custom").unwrap();
        register(root, Path::new("/tmp/other.AppImage")).unwrap();
        assert_eq!(fs::read_to_string(desktop).unwrap(), "custom");
    }
}
