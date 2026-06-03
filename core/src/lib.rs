//! `opencodex-core` — cross-platform OS adapter layer.
//!
//! See `os/mod.rs` for the trait and the IPC design notes.

pub mod os;
pub mod adapter;

// Re-export the platform-selected adapter factory.
pub use crate::adapter::default_adapter;

// Re-export the trait so callers can write `use opencodex_core::OsAdapter;`.
pub use os::OsAdapter;
