use crate::os::OsError;
use crate::OsAdapter;

use std::sync::Arc;

/// Select the platform-appropriate [`OsAdapter`] at runtime.
///
/// This is the **single** entry point the rest of the engine (and the
/// Node host, via N-API or stdio JSON-RPC) should call. Internally it
/// `cfg!`-gates on the target.
pub async fn default_adapter() -> Result<Arc<dyn OsAdapter>, OsError> {
    #[cfg(windows)]
    {
        let a = crate::os::windows::WindowsAdapter::new()?;
        return Ok(Arc::new(a));
    }
    #[cfg(target_os = "macos")]
    {
        let a = crate::os::macos::MacosAdapter::new()?;
        return Ok(Arc::new(a));
    }
    #[cfg(target_os = "linux")]
    {
        let a = crate::os::linux::LinuxAdapter::new()?;
        return Ok(Arc::new(a));
    }
    #[allow(unreachable_code)]
    Err(OsError::UnsupportedPlatform {
        target: std::env::consts::OS.to_string(),
    })
}
